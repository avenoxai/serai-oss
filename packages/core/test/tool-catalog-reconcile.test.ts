import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setImmediate as nextEventLoopTurn } from "node:timers/promises";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, describe, expect, it, vi } from "vitest";

import { hashSecret } from "../src/agent-enrollment.js";
import { createDemoDataset } from "../src/fixtures.js";
import { buildDemoTools } from "../src/fixtures/tools-seed.js";
import { createReceipt, hashReceipt, sha256, stableJson } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import { SUPABASE_RPC_WRITE_TABLES } from "../src/supabase/refresh-config.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import {
  applyToolCatalogReconcile,
  buildCanonicalNativeToolCatalog,
  planToolCatalogReconcile,
  type ToolCatalogReconcileChange,
  type ToolCatalogReconcileStore
} from "../src/tool-catalog-reconcile.js";
import type { ToolCallReceipt, ToolCatalogEntry } from "../src/types.js";

const scope = {
  workspaceId: "ws_catalog_reconcile",
  projectId: "proj_catalog_reconcile"
};
const actorId = "agent_catalog_reconcile";
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const fixtureHome = mkdtempSync(join(tmpdir(), "serai-catalog-reconcile-home-"));

afterAll(() => rmSync(fixtureHome, { recursive: true, force: true }));

function fixtureDataset(tools = buildCanonicalNativeToolCatalog(scope)) {
  return { ...createDemoDataset(), tools };
}

const tsxLoader = pathToFileURL(fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url))).href;

function recoveryReadTransport(dataset = fixtureDataset()) {
  const requests: Request[] = [];
  const pending: Array<{ query: URLSearchParams; release: (response: Response) => void }> = [];
  let releasing = false;
  const client = createClient("https://catalog-recovery.invalid", ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-"), {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.method !== "GET") return Response.json({ code: "42501", message: "unexpected recovery write" }, { status: 403 });
      const query = new URL(request.url).searchParams;
      if (releasing) return Response.json([]);
      return new Promise<Response>((resolve) => pending.push({ query, release: resolve }));
    } }
  });
  const store = new SupabaseHubStore(dataset, {
    url: "https://catalog-recovery.invalid", serviceRoleKey: ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-"), client
  });
  return { store, requests, pending, releaseAll: () => {
    releasing = true;
    for (const request of pending) request.release(Response.json([]));
  } };
}

function receiptTransportRow(receipt: ToolCallReceipt): Record<string, unknown> {
  return Object.fromEntries(Object.entries(receipt).map(([key, value]) => [
    key === "riskLevel" ? "risk" : key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`), value
  ]));
}

// Reconciliation can take longer than Vitest's worker RPC deadline on a loaded runner.
// Await real children so task updates progress while preserving exit/output checks.
function runCatalogReconcileScript(args: string[], env: NodeJS.ProcessEnv = { SERAI_RUNTIME_MODE: "demo" }): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(process.execPath, ["--import", tsxLoader, join(repoRoot, "scripts", "reconcile-native-tool-catalog.ts"), ...args], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, HOME: fixtureHome, ...env },
      timeout: 110_000,
      killSignal: "SIGKILL",
      maxBuffer: 1024 * 1024
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") rejectRun(error);
      else resolveRun({ status: error && typeof error.code === "number" ? error.code : 0, stdout, stderr });
    });
  });
}

function rehashReceipt(receipt: ToolCallReceipt): void {
  const { receiptHash: _discardedHash, ...hashable } = receipt;
  receipt.receiptHash = hashReceipt(hashable);
}

function storeWithDeferredFlushFailure(
  backing: InMemoryHubStore,
  failingFlush: number
): { store: ToolCatalogReconcileStore; durableSnapshot: () => ReturnType<InMemoryHubStore["snapshot"]> } {
  let flushCount = 0;
  let durable = structuredClone(backing.snapshot());
  return {
    store: {
      snapshot: () => backing.snapshot(),
      appendReceipt: (receipt) => backing.appendReceipt(receipt),
      appendResourceVersion: (version) => backing.appendResourceVersion(version),
      appendTool: (tool) => backing.appendTool(tool),
      flush: async () => {
        flushCount += 1;
        if (flushCount === failingFlush) throw new Error(`deferred flush ${failingFlush} failed`);
        durable = structuredClone(backing.snapshot());
      }
    },
    durableSnapshot: () => durable
  };
}

function storeWithDurableCasAuditFailure(
  backing: InMemoryHubStore,
  failure: {
    stage: "version-flush";
    durableVersionCount: number;
  } | {
    stage: "final-receipt-flush";
    persistFinalReceiptBeforeFailure?: boolean;
  }
): {
  store: ToolCatalogReconcileStore;
  durableSnapshot: () => ReturnType<InMemoryHubStore["snapshot"]>;
  casCalls: () => number;
} {
  let flushCount = 0;
  let compareAndApplyCalls = 0;
  let durable = structuredClone(backing.snapshot());
  const versionBaseline = durable.resourceVersions.length;
  const receiptBaseline = durable.receipts.length;
  return {
    store: {
      snapshot: () => backing.snapshot(),
      appendReceipt: (receipt) => backing.appendReceipt(receipt),
      appendResourceVersion: (version) => backing.appendResourceVersion(version),
      appendTool: (tool) => backing.appendTool(tool),
      flush: async () => {
        flushCount += 1;
        if (flushCount === 2 && failure.stage === "version-flush") {
          const pending = structuredClone(backing.snapshot());
          pending.resourceVersions = [
            ...pending.resourceVersions.slice(0, versionBaseline),
            ...pending.resourceVersions.slice(versionBaseline, versionBaseline + failure.durableVersionCount)
          ];
          pending.receipts = pending.receipts.slice(0, receiptBaseline + 1);
          durable = pending;
          throw new Error("durable CAS version flush failed");
        }
        if (flushCount === 3 && failure.stage === "final-receipt-flush") {
          if (failure.persistFinalReceiptBeforeFailure) durable = structuredClone(backing.snapshot());
          throw new Error("durable CAS final receipt flush failed");
        }
        durable = structuredClone(backing.snapshot());
      },
      compareAndApplyToolCatalogReconcile: async ({ changes }) => {
        compareAndApplyCalls += 1;
        const committed = changes.map((change) => backing.appendTool(change.after));
        // The catalog CAS is its own durable database transaction; later queued
        // receipt/version flushes cannot roll it back.
        durable = structuredClone(backing.snapshot());
        return committed;
      }
    },
    durableSnapshot: () => durable,
    casCalls: () => compareAndApplyCalls
  };
}

describe("native tool catalog reconcile", () => {
  it("pins the complete demo tool catalog content and property order", () => {
    // buildDemoTools is the seed `pnpm catalog:reconcile` reconciles production against. Both
    // digests were captured on the hand-written literal: stableJson pins content, raw
    // JSON.stringify also pins property order. An intentional catalog change updates both digests
    // in the same commit and owes the live catalog a dry-run-first `pnpm catalog:reconcile`.
    const tools = buildDemoTools([]);
    const digest = (value: string) => createHash("sha256").update(value).digest("hex");

    expect(digest(stableJson(tools))).toBe("bb9a98aec8a7bc88d1427d80ce7ebde424dccb04e674039e6b4e68cbdaade113");
    expect(digest(JSON.stringify(tools))).toBe("08c1339bbdedb7fdb99316eb353fbf1cd2144cff5c66419ce766101f7e9fa406");
  });

  it("pins the direct fixture catalog and the known missing live verbs", () => {
    const canonical = buildCanonicalNativeToolCatalog(scope);
    const hubTools = canonical.filter((tool) => tool.name.startsWith("hub."));

    // Invariants, not a literal count pin: the fixture grows with new verbs, so
    // assert non-triviality and name uniqueness instead of today's exact size.
    expect(hubTools.length).toBeGreaterThan(100);
    expect(new Set(hubTools.map((tool) => tool.name)).size).toBe(hubTools.length);
    expect(hubTools.map((tool) => tool.name)).toEqual(expect.arrayContaining([
      "hub.claim_workflow_task",
      "hub.evaluate_skill_forge",
      "hub.reconcile_delegation"
    ]));
    expect(canonical.find((tool) => tool.name === "hub.reconcile_delegation")).toMatchObject({
      riskLevel: "write",
      requiresApproval: true,
      inputSchema: { surface: "AgentSurface?", apply: "boolean?", now: "string?" }
    });
    // The fixture is now the sole source of truth for the live catalog, so pin
    // the governed posture of the highest-risk connection verb fixture-side.
    expect(canonical.find((tool) => tool.name === "hub.register_mcp_connection")).toMatchObject({
      riskLevel: "external",
      requiresApproval: true,
      inputSchema: expect.objectContaining({
        connectionId: "string?",
        name: "string?"
      })
    });
    expect(canonical.find((tool) => tool.name === "git.fetch")).toMatchObject({
      provider: "native",
      namespace: "git",
      projectId: scope.projectId,
      riskLevel: "read"
    });
    expect(canonical.some((tool) => tool.name === "hub.diagnostics")).toBe(false);
  });

  it("plans an empty catalog as adds without mutating the fixture store", () => {
    const store = new InMemoryHubStore(fixtureDataset([]));
    const before = store.snapshot();
    const plan = planToolCatalogReconcile({ ...scope, dataset: store.snapshot() });

    expect(plan.add).toHaveLength(buildCanonicalNativeToolCatalog(scope).length);
    expect(plan.update).toHaveLength(0);
    expect(plan.liveOnly).toHaveLength(0);
    expect(plan.conflicts).toHaveLength(0);
    expect(store.snapshot()).toEqual(before);
  });

  it("reads mapToolRow-shaped empty values as the absent claim, not drift", () => {
    // The Supabase row mapper yields "" for an absent description, {} for absent
    // jsonb, and [] for absent arrays; a live row holding those must hash equal
    // to a seed that omits the field, or --check reddens permanently and
    // post-apply verification throws after a successful write.
    const canonical = buildCanonicalNativeToolCatalog(scope);
    const liveTools = canonical.map((tool) => ({
      ...tool,
      metadata: tool.metadata ?? {},
      allowedSurfaces: tool.allowedSurfaces ?? [],
      executorBackend: tool.executorBackend ?? ""
    })) as typeof canonical;
    const plan = planToolCatalogReconcile({ ...scope, dataset: fixtureDataset(liveTools) });

    expect(plan.add).toHaveLength(0);
    expect(plan.update).toHaveLength(0);
    expect(plan.conflicts).toHaveLength(0);
    expect(plan.hasDrift).toBe(false);
  });

  it("treats fixture omissions as persisted defaults and reports extension-owned live-only rows without managed drift", () => {
    const dataset = createDemoDataset();
    const plan = planToolCatalogReconcile({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      dataset
    });

    expect(plan.add).toHaveLength(0);
    expect(plan.update).toHaveLength(0);
    expect(plan.liveOnly.map((tool) => tool.name)).toContain("hub.diagnostics");
    expect(plan.hasDrift).toBe(false);
  });

  it("qualifies deterministic add identities by durable workspace/project scope", () => {
    const firstProject = buildCanonicalNativeToolCatalog({ workspaceId: "ws_a", projectId: "proj_a" });
    const secondProject = buildCanonicalNativeToolCatalog({ workspaceId: "ws_a", projectId: "proj_b" });
    const secondWorkspace = buildCanonicalNativeToolCatalog({ workspaceId: "ws_b", projectId: "proj_a" });
    const firstGit = firstProject.find((tool) => tool.name === "git.fetch");
    const secondGit = secondProject.find((tool) => tool.name === "git.fetch");
    const otherWorkspaceGit = secondWorkspace.find((tool) => tool.name === "git.fetch");
    const globalName = firstProject.find((tool) => tool.scope === "global")?.name;
    if (!firstGit || !secondGit || !otherWorkspaceGit || !globalName) throw new Error("missing scope fixtures");

    const firstGlobal = firstProject.find((tool) => tool.name === globalName)!;
    const secondGlobal = secondProject.find((tool) => tool.name === globalName)!;
    const otherWorkspaceGlobal = secondWorkspace.find((tool) => tool.name === globalName)!;

    expect(firstGit.id).not.toBe(secondGit.id);
    expect(firstGit.id).not.toBe(otherWorkspaceGit.id);
    expect(firstGlobal.id).toBe(secondGlobal.id);
    expect(firstGlobal.id).not.toBe(otherWorkspaceGlobal.id);
    for (const id of [firstGit.id, secondGit.id, otherWorkspaceGit.id, firstGlobal.id, otherWorkspaceGlobal.id]) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    }
  });

  it("invalidates a reviewed plan when the same drifted field changes again", async () => {
    const canonical = buildCanonicalNativeToolCatalog(scope);
    const target = canonical.find((tool) => tool.name === "hub.claim_workflow_task");
    if (!target) throw new Error("missing claim fixture");
    const liveTarget = { ...target, id: "live_claim_concurrency", description: "stale value A" };
    const store = new InMemoryHubStore(fixtureDataset(
      canonical.map((tool) => tool.name === target.name ? liveTarget : tool)
    ));
    const reviewed = planToolCatalogReconcile({ ...scope, dataset: store.snapshot() });

    store.appendTool({ ...liveTarget, description: "stale value B" });
    const current = planToolCatalogReconcile({ ...scope, dataset: store.snapshot() });

    expect(reviewed.update[0]?.changedFields).toEqual(current.update[0]?.changedFields);
    expect(reviewed.planHash).not.toBe(current.planHash);
    await expect(applyToolCatalogReconcile(store, {
      ...scope,
      actorId,
      expectedPlanHash: reviewed.planHash,
      plan: reviewed
    })).rejects.toThrow(/plan hash changed/);
    expect(store.snapshot().tools.find((tool) => tool.id === liveTarget.id)?.description).toBe("stale value B");
    expect(store.snapshot().receipts).toHaveLength(createDemoDataset().receipts.length);
  });

  it("replans the generic fallback after the attempt receipt flush and preserves a concurrent seed-owned edit", async () => {
    const canonical = buildCanonicalNativeToolCatalog(scope);
    const target = canonical.find((tool) => tool.name === "hub.claim_workflow_task");
    if (!target) throw new Error("missing claim fixture");
    const liveTarget = { ...target, id: "live_claim_flush_race", description: "stale before review" };
    const backing = new InMemoryHubStore(fixtureDataset(
      canonical.map((tool) => tool.name === target.name ? liveTarget : tool)
    ));
    const reviewed = planToolCatalogReconcile({ ...scope, dataset: backing.snapshot() });
    const receiptBaseline = backing.snapshot().receipts.length;
    const versionBaseline = backing.snapshot().resourceVersions.length;
    let flushCount = 0;
    const store: ToolCatalogReconcileStore = {
      snapshot: () => backing.snapshot(),
      appendReceipt: (receipt) => backing.appendReceipt(receipt),
      appendResourceVersion: (version) => backing.appendResourceVersion(version),
      appendTool: (tool) => backing.appendTool(tool),
      flush: async () => {
        flushCount += 1;
        if (flushCount === 1) {
          backing.appendTool({
            ...liveTarget,
            description: "operator edit during attempt receipt flush"
          });
        }
      }
    };

    await expect(applyToolCatalogReconcile(store, {
      ...scope,
      actorId,
      expectedPlanHash: reviewed.planHash,
      plan: reviewed
    })).rejects.toThrow(/plan hash changed.*attempt receipt/i);

    expect(backing.snapshot().tools.find((tool) => tool.id === liveTarget.id)?.description)
      .toBe("operator edit during attempt receipt flush");
    expect(backing.snapshot().resourceVersions).toHaveLength(versionBaseline);
    expect(backing.snapshot().receipts.slice(receiptBaseline)).toEqual([
      expect.objectContaining({ toolName: "hub.reconcile_tool_catalog", status: "planned" })
    ]);
  });

  it("uses atomic compare-and-apply and keeps extension-owned fields from the committed row", async () => {
    const canonical = buildCanonicalNativeToolCatalog(scope);
    const target = canonical.find((tool) => tool.name === "hub.claim_workflow_task");
    if (!target) throw new Error("missing claim fixture");
    const liveTarget: ToolCatalogEntry = {
      ...target,
      id: "live_claim_atomic_merge",
      description: "stale before review",
      providerToolSlug: "extension.before"
    };
    const backing = new InMemoryHubStore(fixtureDataset(
      canonical.map((tool) => tool.name === target.name ? liveTarget : tool)
    ));
    const reviewed = planToolCatalogReconcile({ ...scope, dataset: backing.snapshot() });
    let flushCount = 0;
    let atomicCalls = 0;
    const store = {
      snapshot: () => backing.snapshot(),
      appendReceipt: (receipt: Parameters<InMemoryHubStore["appendReceipt"]>[0]) => backing.appendReceipt(receipt),
      appendResourceVersion: (version: Parameters<InMemoryHubStore["appendResourceVersion"]>[0]) => backing.appendResourceVersion(version),
      appendTool: (tool: ToolCatalogEntry) => backing.appendTool(tool),
      flush: async () => {
        flushCount += 1;
        if (flushCount === 1) {
          backing.appendTool({
            ...liveTarget,
            providerToolSlug: "extension.concurrent"
          });
        }
      },
      compareAndApplyToolCatalogReconcile: async (input: { changes: ToolCatalogReconcileChange[] }) => {
        atomicCalls += 1;
        return input.changes.map((change) => {
          const current = backing.snapshot().tools.find((tool) => tool.id === change.after.id);
          const committed = {
            ...change.after,
            connectionId: current?.connectionId,
            integrationConnectionId: current?.integrationConnectionId,
            providerToolSlug: current?.providerToolSlug
          };
          backing.appendTool(committed);
          return committed;
        });
      }
    } as unknown as ToolCatalogReconcileStore;

    const result = await applyToolCatalogReconcile(store, {
      ...scope,
      actorId,
      expectedPlanHash: reviewed.planHash,
      plan: reviewed
    });

    expect(atomicCalls).toBe(1);
    expect(result.applied).toEqual([
      expect.objectContaining({
        name: target.name,
        after: expect.objectContaining({ providerToolSlug: "extension.concurrent" })
      })
    ]);
    expect(backing.snapshot().tools.find((tool) => tool.id === liveTarget.id)?.providerToolSlug)
      .toBe("extension.concurrent");
    expect(result.versions[0]?.snapshot).toEqual(
      expect.objectContaining({ providerToolSlug: "extension.concurrent" })
    );
  });

  it("fails closed instead of falling back when the advertised atomic primitive is unavailable", async () => {
    const canonical = buildCanonicalNativeToolCatalog(scope);
    const missingName = "hub.evaluate_skill_forge";
    const backing = new InMemoryHubStore(fixtureDataset(
      canonical.filter((tool) => tool.name !== missingName)
    ));
    const reviewed = planToolCatalogReconcile({ ...scope, dataset: backing.snapshot() });
    let appendToolCalls = 0;
    const store = {
      snapshot: () => backing.snapshot(),
      appendReceipt: (receipt: Parameters<InMemoryHubStore["appendReceipt"]>[0]) => backing.appendReceipt(receipt),
      appendResourceVersion: (version: Parameters<InMemoryHubStore["appendResourceVersion"]>[0]) => backing.appendResourceVersion(version),
      appendTool: (tool: ToolCatalogEntry) => {
        appendToolCalls += 1;
        return backing.appendTool(tool);
      },
      flush: async () => undefined,
      compareAndApplyToolCatalogReconcile: async () => {
        throw new Error("compare_and_apply_tool_catalog_reconcile is unavailable");
      }
    } as unknown as ToolCatalogReconcileStore;

    await expect(applyToolCatalogReconcile(store, {
      ...scope,
      actorId,
      expectedPlanHash: reviewed.planHash,
      plan: reviewed
    })).rejects.toThrow(/atomic primitive.*unavailable|compare_and_apply_tool_catalog_reconcile is unavailable/i);

    expect(appendToolCalls).toBe(0);
    expect(backing.snapshot().tools.some((tool) => tool.name === missingName)).toBe(false);
  });

  it("routes the Supabase store through the atomic RPC and adopts its extension-preserving committed row", async () => {
    const durableScope = {
      workspaceId: "10000000-0000-4000-8000-000000000001",
      projectId: "10000000-0000-4000-8000-000000000002"
    };
    const ownerId = "10000000-0000-4000-8000-000000000003";
    const canonical = buildCanonicalNativeToolCatalog(durableScope);
    const target = canonical.find((tool) => tool.name === "hub.claim_workflow_task");
    if (!target) throw new Error("missing claim fixture");
    const liveTarget: ToolCatalogEntry = {
      ...target,
      id: "10000000-0000-4000-8000-000000000004",
      description: "stale before review",
      providerToolSlug: "extension.before"
    };
    const dataset = fixtureDataset(
      canonical.map((tool) => tool.name === target.name ? liveTarget : tool)
    );
    const reviewed = planToolCatalogReconcile({ ...durableScope, dataset });
    let rpcName: string | undefined;
    let rpcParams: Record<string, unknown> | undefined;
    const client = {
      rpc: async (name: string, params: Record<string, unknown>) => {
        rpcName = name;
        rpcParams = params;
        const changes = params.p_changes as Array<{ after: Record<string, unknown> }>;
        return {
          data: {
            applied: true,
            reason: "applied",
            expectedPlanHash: params.p_expected_plan_hash,
            tools: changes.map((change) => ({
              ...change.after,
              provider_tool_slug: "extension.concurrent",
              created_at: "2026-08-29T00:00:00.000Z"
            }))
          },
          error: null
        };
      }
    };
    const store = new SupabaseHubStore(dataset, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "not-a-secret",
      client: client as unknown as SupabaseClient
    });
    const ctx = (store as unknown as { ctx: SupabaseStoreContext }).ctx;
    ctx.resolveScope = async () => ({ ...durableScope, ownerId });

    const committed = await store.compareAndApplyToolCatalogReconcile({
      ...durableScope,
      expectedPlanHash: reviewed.planHash,
      expectedProjection: reviewed.reviewedProjection,
      changes: reviewed.update
    });

    expect(rpcName).toBe("compare_and_apply_tool_catalog_reconcile");
    expect(rpcParams).toMatchObject({
      p_workspace_id: durableScope.workspaceId,
      p_project_id: durableScope.projectId,
      p_owner_id: ownerId,
      p_expected_plan_hash: reviewed.planHash
    });
    const expectedRows = rpcParams?.p_expected_projection as Array<Record<string, unknown>>;
    expect(expectedRows.find((row) => row.id === liveTarget.id)).not.toHaveProperty("providerToolSlug");
    const changes = rpcParams?.p_changes as Array<{ after: Record<string, unknown> }>;
    expect(changes[0]?.after.provider_tool_slug).toBe("extension.before");
    expect(committed).toEqual([
      expect.objectContaining({
        id: liveTarget.id,
        description: target.description,
        providerToolSlug: "extension.concurrent"
      })
    ]);
    expect(store.snapshot().tools.find((tool) => tool.id === liveTarget.id)?.providerToolSlug)
      .toBe("extension.concurrent");
  });

  it("pins the forward-only RPC lock, projection check, seed-only update, and service-role ACL", () => {
    const migration = readFileSync(
      join(repoRoot, "supabase", "migrations", "20260829163000_atomic_tool_catalog_reconcile.sql"),
      "utf8"
    );
    expect(migration).toContain("lock table public.tool_catalog_entries in share row exclusive mode");
    expect(migration).toContain("if v_current_projection is distinct from p_expected_projection then");
    expect(migration).toContain("'reason', 'projection_changed'");
    const updateStart = migration.indexOf("update public.tool_catalog_entries tool");
    const updateEnd = migration.indexOf("where tool.id =", updateStart);
    expect(updateStart).toBeGreaterThan(-1);
    expect(updateEnd).toBeGreaterThan(updateStart);
    const update = migration.slice(updateStart, updateEnd);
    expect(update).toContain("description =");
    expect(update).toContain("input_schema =");
    expect(update).not.toContain("connection_id =");
    expect(update).not.toContain("integration_connection_id =");
    expect(update).not.toContain("provider_tool_slug =");
    expect(migration).toContain("security invoker");
    expect(migration).toContain("from public, anon, authenticated;");
    expect(migration).toContain("to service_role;");
    expect(SUPABASE_RPC_WRITE_TABLES.compare_and_apply_tool_catalog_reconcile)
      .toEqual(["tool_catalog_entries"]);
  });

  it("hash-fences apply, updates the stored schema in place, audits changes, and is idempotent", async () => {
    const canonical = buildCanonicalNativeToolCatalog(scope);
    const missingName = "hub.evaluate_skill_forge";
    const staleName = "hub.claim_workflow_task";
    const stale = canonical.find((tool) => tool.name === staleName);
    if (!stale) throw new Error(`missing ${staleName} fixture`);
    const liveOnly = {
      ...canonical[0]!,
      id: "tool_live_only",
      name: "hub.operator_only",
      description: "Operator-managed native tool."
    };
    const liveTools = canonical
      .filter((tool) => tool.name !== missingName && tool.name !== staleName)
      .concat({
        ...stale,
        id: "live_claim_workflow_task",
        description: "Stale live description.",
        requiresApproval: false,
        inputSchema: { taskId: "string" }
      }, liveOnly);
    const store = new InMemoryHubStore(fixtureDataset(liveTools));
    const before = store.snapshot();
    const plan = planToolCatalogReconcile({ ...scope, dataset: store.snapshot() });

    expect(plan.add.map((change) => change.name)).toEqual([missingName]);
    expect(plan.update).toEqual([
      expect.objectContaining({
        name: staleName,
        changedFields: expect.arrayContaining(["description", "requiresApproval", "inputSchema"]),
        after: expect.objectContaining({
          id: "live_claim_workflow_task",
          inputSchema: { taskId: "string", leaseSeconds: "number?" }
        })
      })
    ]);
    expect(plan.liveOnly.map((tool) => tool.name)).toEqual(["hub.operator_only"]);

    await expect(applyToolCatalogReconcile(store, {
      ...scope,
      actorId,
      expectedPlanHash: "unreviewed-plan",
      plan
    })).rejects.toThrow(/Run a new dry run before apply/);
    expect(store.snapshot()).toEqual(before);

    const receiptBaseline = store.snapshot().receipts.length;
    const versionBaseline = store.snapshot().resourceVersions.length;
    const applied = await applyToolCatalogReconcile(store, {
      ...scope,
      actorId,
      expectedPlanHash: plan.planHash,
      plan
    });

    expect(applied.status).toBe("executed");
    expect(applied.attemptReceipt).toMatchObject({
      toolName: "hub.reconcile_tool_catalog",
      status: "planned",
      riskLevel: "write"
    });
    expect(applied.receipt).toMatchObject({
      toolName: "hub.reconcile_tool_catalog",
      status: "executed",
      riskLevel: "write",
      metadata: expect.objectContaining({ attemptReceiptId: applied.attemptReceipt?.id })
    });
    expect(applied.versions).toHaveLength(2);
    expect(store.snapshot().receipts).toHaveLength(receiptBaseline + 2);
    expect(store.snapshot().resourceVersions).toHaveLength(versionBaseline + 2);
    expect(applied.versions.every((version) =>
      version.resourceKind === "tool" && version.sourceReceiptIds.includes(applied.attemptReceipt!.id)
    )).toBe(true);
    expect(new Set(applied.versions.map((version) => version.resourceId))).toEqual(
      new Set(applied.applied.map((change) => change.after.id))
    );

    const reconciledClaim = store.snapshot().tools.find((tool) => tool.name === staleName);
    expect(reconciledClaim).toMatchObject({
      id: "live_claim_workflow_task",
      description: stale.description,
      requiresApproval: true,
      inputSchema: { taskId: "string", leaseSeconds: "number?" }
    });
    expect(store.snapshot().tools.some((tool) => tool.name === missingName)).toBe(true);
    expect(store.snapshot().tools).toContainEqual(liveOnly);

    const secondPlan = planToolCatalogReconcile({ ...scope, dataset: store.snapshot() });
    expect(secondPlan.add).toHaveLength(0);
    expect(secondPlan.update).toHaveLength(0);
    expect(secondPlan.liveOnly.map((tool) => tool.name)).toEqual(["hub.operator_only"]);
    const secondReceiptBaseline = store.snapshot().receipts.length;
    const secondVersionBaseline = store.snapshot().resourceVersions.length;
    const second = await applyToolCatalogReconcile(store, {
      ...scope,
      actorId,
      expectedPlanHash: secondPlan.planHash,
      plan: secondPlan
    });
    expect(second.status).toBe("noop");
    expect(store.snapshot().receipts).toHaveLength(secondReceiptBaseline);
    expect(store.snapshot().resourceVersions).toHaveLength(secondVersionBaseline);
    expect(store.snapshot().tools).toContainEqual(liveOnly);
  });

  it("blocks the whole apply when a native name has duplicate live matches", async () => {
    const canonical = buildCanonicalNativeToolCatalog(scope);
    const target = canonical.find((tool) => tool.name === "hub.claim_workflow_task");
    if (!target) throw new Error("missing claim fixture");
    const store = new InMemoryHubStore(fixtureDataset([
      ...canonical,
      { ...target, id: "duplicate_claim_workflow_task" }
    ]));
    const before = store.snapshot();
    const plan = planToolCatalogReconcile({ ...scope, dataset: store.snapshot() });

    expect(plan.conflicts).toEqual([
      { name: "hub.claim_workflow_task", liveIds: ["duplicate_claim_workflow_task", target.id].sort() }
    ]);
    await expect(applyToolCatalogReconcile(store, {
      ...scope,
      actorId,
      expectedPlanHash: plan.planHash,
      plan
    })).rejects.toThrow(/duplicate live matches/);
    expect(store.snapshot()).toEqual(before);
  });

  it.each([
    {
      label: "partial multi-version flush",
      failure: { stage: "version-flush", durableVersionCount: 1 } as const,
      expectedDurableVersionDelta: 1,
      error: "durable CAS version flush failed"
    },
    {
      label: "final-receipt flush",
      failure: { stage: "final-receipt-flush" } as const,
      expectedDurableVersionDelta: 2,
      error: "durable CAS final receipt flush failed"
    }
  ])(
    "repairs immutable audit artifacts exactly once after $label failure and restart",
    async ({ failure, expectedDurableVersionDelta, error }) => {
      const canonical = buildCanonicalNativeToolCatalog(scope);
      const missingNames = ["hub.evaluate_skill_forge", "hub.reconcile_delegation"];
      const backing = new InMemoryHubStore(fixtureDataset(
        canonical.filter((tool) => !missingNames.includes(tool.name))
      ));
      const reviewed = planToolCatalogReconcile({ ...scope, dataset: backing.snapshot() });
      const receiptBaseline = backing.snapshot().receipts.length;
      const versionBaseline = backing.snapshot().resourceVersions.length;
      const fault = storeWithDurableCasAuditFailure(backing, failure);

      await expect(applyToolCatalogReconcile(fault.store, {
        ...scope,
        actorId,
        expectedPlanHash: reviewed.planHash,
        plan: reviewed
      })).rejects.toThrow(error);
      expect(fault.casCalls()).toBe(1);

      const committedWithoutFinalAudit = structuredClone(fault.durableSnapshot());
      expect(committedWithoutFinalAudit.tools.filter((tool) => missingNames.includes(tool.name)))
        .toHaveLength(2);
      expect(committedWithoutFinalAudit.receipts.slice(receiptBaseline).map((receipt) => receipt.status))
        .toEqual(["planned"]);
      expect(committedWithoutFinalAudit.resourceVersions).toHaveLength(
        versionBaseline + expectedDurableVersionDelta
      );

      const restartedBacking = new InMemoryHubStore(committedWithoutFinalAudit);
      let restartCasCalls = 0;
      let recoveredDurable = structuredClone(restartedBacking.snapshot());
      const restartedStore: ToolCatalogReconcileStore = {
        snapshot: () => restartedBacking.snapshot(),
        appendReceipt: (receipt) => restartedBacking.appendReceipt(receipt),
        appendResourceVersion: (version) => restartedBacking.appendResourceVersion(version),
        appendTool: (tool) => restartedBacking.appendTool(tool),
        flush: async () => {
          recoveredDurable = structuredClone(restartedBacking.snapshot());
        },
        compareAndApplyToolCatalogReconcile: async () => {
          restartCasCalls += 1;
          throw new Error("recovery must not replay the committed CAS");
        }
      };
      const postCommitPlan = planToolCatalogReconcile({ ...scope, dataset: restartedBacking.snapshot() });
      expect(postCommitPlan.hasDrift).toBe(false);

      const recovered = await applyToolCatalogReconcile(restartedStore, {
        ...scope,
        actorId,
        expectedPlanHash: postCommitPlan.planHash,
        plan: postCommitPlan
      });
      expect(restartCasCalls).toBe(0);
      expect(recovered).toMatchObject({
        status: "executed",
        applied: expect.arrayContaining(missingNames.map((name) => expect.objectContaining({ name }))),
        versions: expect.arrayContaining(missingNames.map((name) => expect.objectContaining({ resourceName: name }))),
        attemptReceipt: { status: "planned" },
        receipt: { status: "executed" }
      });
      expect(recoveredDurable.receipts.slice(receiptBaseline).map((receipt) => receipt.status))
        .toEqual(["planned", "executed"]);
      expect(recoveredDurable.resourceVersions).toHaveLength(versionBaseline + 2);
      expect(new Set(recoveredDurable.resourceVersions.slice(versionBaseline).map((version) => version.id)).size)
        .toBe(2);
      expect(recoveredDurable.resourceVersions.slice(versionBaseline).every((version) =>
        version.sourceReceiptIds.length === 1 && version.sourceReceiptIds[0] === recovered.attemptReceipt?.id
      )).toBe(true);
      expect(Date.parse(recovered.receipt!.completedAt!)).toBeGreaterThanOrEqual(
        Date.parse(recovered.receipt!.startedAt)
      );

      const countsBeforeNoop = {
        receipts: restartedBacking.snapshot().receipts.length,
        versions: restartedBacking.snapshot().resourceVersions.length
      };
      const settledPlan = planToolCatalogReconcile({ ...scope, dataset: restartedBacking.snapshot() });
      const settled = await applyToolCatalogReconcile(restartedStore, {
        ...scope,
        actorId,
        expectedPlanHash: settledPlan.planHash,
        plan: settledPlan
      });
      expect(settled.status).toBe("noop");
      expect(restartedBacking.snapshot().receipts).toHaveLength(countsBeforeNoop.receipts);
      expect(restartedBacking.snapshot().resourceVersions).toHaveLength(countsBeforeNoop.versions);
    }
  );

  it("hydrates an aged recovery attempt beyond bounded receipt startup hydration", async () => {
    const canonical = buildCanonicalNativeToolCatalog(scope);
    const missingName = "hub.evaluate_skill_forge";
    const backing = new InMemoryHubStore(fixtureDataset(
      canonical.filter((tool) => tool.name !== missingName)
    ));
    const reviewed = planToolCatalogReconcile({ ...scope, dataset: backing.snapshot() });
    const originalApplyInput = {
      ...scope,
      actorId,
      expectedPlanHash: reviewed.planHash,
      plan: reviewed
    };
    const receiptBaseline = backing.snapshot().receipts.length;
    const versionBaseline = backing.snapshot().resourceVersions.length;
    const fault = storeWithDurableCasAuditFailure(backing, {
      stage: "version-flush",
      durableVersionCount: 0
    });

    await expect(applyToolCatalogReconcile(fault.store, originalApplyInput))
      .rejects.toThrow(/durable CAS version flush failed/);
    expect(fault.casCalls()).toBe(1);

    const committed = structuredClone(fault.durableSnapshot());
    const hiddenAttempt = committed.receipts.find((receipt) =>
      receipt.toolName === "hub.reconcile_tool_catalog" && receipt.status === "planned"
    );
    if (!hiddenAttempt) throw new Error("missing durable recovery attempt");
    committed.receipts = committed.receipts.filter((receipt) => receipt.id !== hiddenAttempt.id);
    committed.receipts.push(...Array.from({ length: 2_001 }, (_, index) => createReceipt({
      id: `30000000-0000-4000-8000-${index.toString().padStart(12, "0")}`,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId,
      toolName: "hub.unrelated_recovery_noise",
      riskLevel: "read",
      status: "planned",
      idempotencyKey: `unrelated-recovery-noise:${index}`,
      input: { index },
      metadata: { operation: "unrelated_recovery_noise" }
    })));

    const restartedBacking = new InMemoryHubStore(committed);
    const postCommitPlan = planToolCatalogReconcile({ ...scope, dataset: restartedBacking.snapshot() });
    expect(postCommitPlan.hasDrift).toBe(false);
    expect(restartedBacking.snapshot().receipts.some((receipt) => receipt.id === hiddenAttempt.id)).toBe(false);
    let restartCasCalls = 0;
    const hashLoads = vi.fn(async (criteria: Parameters<NonNullable<
      ToolCatalogReconcileStore["ensureToolCatalogReconcileAttemptsLoadedByHash"]
    >>[0]) => {
      expect(criteria).toMatchObject({
        ...scope,
        actorId,
        limit: 4
      });
      if (hiddenAttempt.metadata?.[criteria.hashField] !== criteria.hash) return [];
      if (!restartedBacking.snapshot().receipts.some((receipt) => receipt.id === hiddenAttempt.id)) {
        restartedBacking.snapshot().receipts.push(structuredClone(hiddenAttempt));
      }
      return [hiddenAttempt];
    });
    const finalLoads = vi.fn(async (criteria: Parameters<NonNullable<
      ToolCatalogReconcileStore["ensureScopedReceiptLoadedById"]
    >>[0]) => restartedBacking.snapshot().receipts.find((receipt) =>
      receipt.workspaceId === criteria.workspaceId &&
      receipt.projectId === criteria.projectId &&
      receipt.actorId === criteria.actorId &&
      receipt.id === criteria.receiptId
    ));
    const restartedStore: ToolCatalogReconcileStore = {
      snapshot: () => restartedBacking.snapshot(),
      appendReceipt: (receipt) => restartedBacking.appendReceipt(receipt),
      appendResourceVersion: (version) => restartedBacking.appendResourceVersion(version),
      appendTool: (tool) => restartedBacking.appendTool(tool),
      flush: async () => undefined,
      ensureToolCatalogReconcileAttemptsLoadedByHash: hashLoads,
      ensureScopedReceiptLoadedById: finalLoads,
      compareAndApplyToolCatalogReconcile: async () => {
        restartCasCalls += 1;
        throw new Error("aged recovery must not replay the committed CAS");
      }
    };

    const recovered = await applyToolCatalogReconcile(restartedStore, originalApplyInput);
    expect(restartCasCalls).toBe(0);
    expect(hashLoads).toHaveBeenCalledWith(expect.objectContaining({
      hashField: "planHash",
      hash: reviewed.planHash
    }));
    expect(hashLoads).toHaveBeenCalledWith(expect.objectContaining({
      hashField: "postPlanHash",
      hash: postCommitPlan.planHash
    }));
    expect(finalLoads).toHaveBeenCalledWith({
      ...scope,
      actorId,
      receiptId: recovered.receipt?.id
    });
    expect(recovered).toMatchObject({
      status: "executed",
      applied: [expect.objectContaining({ name: missingName })],
      versions: [expect.objectContaining({ resourceName: missingName })],
      attemptReceipt: { id: hiddenAttempt.id, status: "planned" },
      receipt: { status: "executed" }
    });
    expect(restartedBacking.snapshot().resourceVersions).toHaveLength(versionBaseline + 1);
    expect(restartedBacking.snapshot().receipts.filter((receipt) => receipt.id === hiddenAttempt.id)).toHaveLength(1);
    expect(restartedBacking.snapshot().receipts.filter((receipt) =>
      receipt.toolName === "hub.reconcile_tool_catalog" && receipt.status === "executed"
    )).toHaveLength(1);

    const countsBeforeNoop = {
      receipts: restartedBacking.snapshot().receipts.length,
      versions: restartedBacking.snapshot().resourceVersions.length
    };
    const settled = await applyToolCatalogReconcile(restartedStore, originalApplyInput);
    expect(settled.status).toBe("noop");
    expect(settled.plan.planHash).toBe(postCommitPlan.planHash);
    expect(restartCasCalls).toBe(0);
    expect(restartedBacking.snapshot().receipts).toHaveLength(countsBeforeNoop.receipts);
    expect(restartedBacking.snapshot().resourceVersions).toHaveLength(countsBeforeNoop.versions);
    expect(restartedBacking.snapshot().receipts.slice(receiptBaseline).filter((receipt) =>
      receipt.toolName === "hub.reconcile_tool_catalog"
    ).map((receipt) => receipt.status)).toEqual(["planned", "executed"]);
  });

  it("does not treat an optimistic cached final receipt as durable completion", async () => {
    const canonical = buildCanonicalNativeToolCatalog(scope);
    const missingName = "hub.evaluate_skill_forge";
    const backing = new InMemoryHubStore(fixtureDataset(
      canonical.filter((tool) => tool.name !== missingName)
    ));
    const reviewed = planToolCatalogReconcile({ ...scope, dataset: backing.snapshot() });
    const receiptBaseline = backing.snapshot().receipts.length;
    const versionBaseline = backing.snapshot().resourceVersions.length;
    const fault = storeWithDurableCasAuditFailure(backing, { stage: "final-receipt-flush" });
    await expect(applyToolCatalogReconcile(fault.store, {
      ...scope,
      actorId,
      expectedPlanHash: reviewed.planHash,
      plan: reviewed
    })).rejects.toThrow(/durable CAS final receipt flush failed/);

    const durableAttempt = fault.durableSnapshot().receipts.find((receipt) =>
      receipt.toolName === "hub.reconcile_tool_catalog" && receipt.status === "planned"
    );
    if (!durableAttempt) throw new Error("missing durable recovery attempt");
    const recovery = durableAttempt.metadata?.reconcileRecovery as { finalReceiptId?: string } | undefined;
    if (!recovery?.finalReceiptId) throw new Error("missing deterministic final receipt id");
    expect(fault.store.snapshot().receipts.some((receipt) => receipt.id === recovery.finalReceiptId)).toBe(true);
    expect(fault.durableSnapshot().receipts.some((receipt) => receipt.id === recovery.finalReceiptId)).toBe(false);

    let restartCasCalls = 0;
    let finalAppendCalls = 0;
    const finalLoads = vi.fn(async () => undefined);
    const retryStore: ToolCatalogReconcileStore = {
      snapshot: () => fault.store.snapshot(),
      appendReceipt: (receipt) => {
        if (receipt.id === recovery.finalReceiptId) finalAppendCalls += 1;
        return fault.store.appendReceipt(receipt);
      },
      appendResourceVersion: (version) => fault.store.appendResourceVersion(version),
      appendTool: (tool) => fault.store.appendTool(tool),
      flush: async () => fault.store.flush?.(),
      ensureToolCatalogReconcileAttemptsLoadedByHash: async () => [durableAttempt],
      ensureScopedReceiptLoadedById: finalLoads,
      compareAndApplyToolCatalogReconcile: async () => {
        restartCasCalls += 1;
        throw new Error("optimistic final recovery must not replay the committed CAS");
      }
    };
    const postCommitPlan = planToolCatalogReconcile({ ...scope, dataset: retryStore.snapshot() });
    const recovered = await applyToolCatalogReconcile(retryStore, {
      ...scope,
      actorId,
      expectedPlanHash: reviewed.planHash,
      plan: postCommitPlan
    });

    expect(recovered.status).toBe("executed");
    expect(finalLoads).toHaveBeenCalledWith({ ...scope, actorId, receiptId: recovery.finalReceiptId });
    expect(finalAppendCalls).toBe(1);
    expect(restartCasCalls).toBe(0);
    expect(fault.durableSnapshot().resourceVersions).toHaveLength(versionBaseline + 1);
    expect(fault.durableSnapshot().receipts.slice(receiptBaseline).map((receipt) => receipt.status))
      .toEqual(["planned", "executed"]);
  });

  it.each(["attempt", "final"] as const)(
    "fails before every recovery write when the durable $edge receipt conflicts with cache",
    async (edge) => {
      const canonical = buildCanonicalNativeToolCatalog(scope);
      const missingName = "hub.evaluate_skill_forge";
      const backing = new InMemoryHubStore(fixtureDataset(
        canonical.filter((tool) => tool.name !== missingName)
      ));
      const reviewed = planToolCatalogReconcile({ ...scope, dataset: backing.snapshot() });
      const fault = storeWithDurableCasAuditFailure(backing, {
        stage: "version-flush",
        durableVersionCount: 0
      });
      await expect(applyToolCatalogReconcile(fault.store, {
        ...scope,
        actorId,
        expectedPlanHash: reviewed.planHash,
        plan: reviewed
      })).rejects.toThrow(/durable CAS version flush failed/);

      const restartedBacking = new InMemoryHubStore(structuredClone(fault.durableSnapshot()));
      const durableAttempt = restartedBacking.snapshot().receipts.find((receipt) =>
        receipt.toolName === "hub.reconcile_tool_catalog" && receipt.status === "planned"
      );
      if (!durableAttempt) throw new Error("missing durable recovery attempt");
      const baseline = {
        receipts: restartedBacking.snapshot().receipts.length,
        versions: restartedBacking.snapshot().resourceVersions.length
      };
      let receiptAppends = 0;
      let versionAppends = 0;
      let casCalls = 0;
      const conflict = new Error(`Scoped receipt ${edge} read durable receipt conflicts with cached receipt content.`);
      const retryStore: ToolCatalogReconcileStore = {
        snapshot: () => restartedBacking.snapshot(),
        appendReceipt: (receipt) => {
          receiptAppends += 1;
          return restartedBacking.appendReceipt(receipt);
        },
        appendResourceVersion: (version) => {
          versionAppends += 1;
          return restartedBacking.appendResourceVersion(version);
        },
        appendTool: (tool) => restartedBacking.appendTool(tool),
        flush: async () => undefined,
        ensureToolCatalogReconcileAttemptsLoadedByHash: async () => {
          if (edge === "attempt") throw conflict;
          return [durableAttempt];
        },
        ensureScopedReceiptLoadedById: async () => {
          throw conflict;
        },
        compareAndApplyToolCatalogReconcile: async () => {
          casCalls += 1;
          throw new Error("conflicting recovery evidence must fail before CAS");
        }
      };
      const postCommitPlan = planToolCatalogReconcile({ ...scope, dataset: retryStore.snapshot() });

      await expect(applyToolCatalogReconcile(retryStore, {
        ...scope,
        actorId,
        expectedPlanHash: reviewed.planHash,
        plan: postCommitPlan
      })).rejects.toThrow(/conflicts with cached receipt content/u);
      expect({ receiptAppends, versionAppends, casCalls }).toEqual({
        receiptAppends: 0,
        versionAppends: 0,
        casCalls: 0
      });
      expect(restartedBacking.snapshot().receipts).toHaveLength(baseline.receipts);
      expect(restartedBacking.snapshot().resourceVersions).toHaveLength(baseline.versions);
    }
  );

  it("loads and rejects an aged attempt whose top-level recovery version was corrupted", async () => {
    const canonical = buildCanonicalNativeToolCatalog(scope);
    const missingName = "hub.evaluate_skill_forge";
    const backing = new InMemoryHubStore(fixtureDataset(
      canonical.filter((tool) => tool.name !== missingName)
    ));
    const reviewed = planToolCatalogReconcile({ ...scope, dataset: backing.snapshot() });
    const versionBaseline = backing.snapshot().resourceVersions.length;
    const fault = storeWithDurableCasAuditFailure(backing, {
      stage: "version-flush",
      durableVersionCount: 0
    });
    await expect(applyToolCatalogReconcile(fault.store, {
      ...scope,
      actorId,
      expectedPlanHash: reviewed.planHash,
      plan: reviewed
    })).rejects.toThrow(/durable CAS version flush failed/);

    const committed = structuredClone(fault.durableSnapshot());
    const corruptAttempt = committed.receipts.find((receipt) =>
      receipt.toolName === "hub.reconcile_tool_catalog" && receipt.status === "planned"
    );
    if (!corruptAttempt) throw new Error("missing durable recovery attempt");
    corruptAttempt.metadata = { ...corruptAttempt.metadata, recoveryVersion: 2 };
    rehashReceipt(corruptAttempt);
    committed.receipts = committed.receipts.filter((receipt) => receipt.id !== corruptAttempt.id);
    const restartedBacking = new InMemoryHubStore(committed);
    const postCommitPlan = planToolCatalogReconcile({ ...scope, dataset: restartedBacking.snapshot() });
    let restartCasCalls = 0;
    const hashLoads = vi.fn(async (criteria: Parameters<NonNullable<
      ToolCatalogReconcileStore["ensureToolCatalogReconcileAttemptsLoadedByHash"]
    >>[0]) => {
      if (corruptAttempt.metadata?.[criteria.hashField] !== criteria.hash) return [];
      if (!restartedBacking.snapshot().receipts.some((receipt) => receipt.id === corruptAttempt.id)) {
        restartedBacking.snapshot().receipts.push(structuredClone(corruptAttempt));
      }
      return [corruptAttempt];
    });
    const restartedStore: ToolCatalogReconcileStore = {
      snapshot: () => restartedBacking.snapshot(),
      appendReceipt: (receipt) => restartedBacking.appendReceipt(receipt),
      appendResourceVersion: (version) => restartedBacking.appendResourceVersion(version),
      appendTool: (tool) => restartedBacking.appendTool(tool),
      flush: async () => undefined,
      ensureToolCatalogReconcileAttemptsLoadedByHash: hashLoads,
      ensureScopedReceiptLoadedById: async () => undefined,
      compareAndApplyToolCatalogReconcile: async () => {
        restartCasCalls += 1;
        throw new Error("corrupt aged recovery must fail before CAS");
      }
    };

    await expect(applyToolCatalogReconcile(restartedStore, {
      ...scope,
      actorId,
      expectedPlanHash: reviewed.planHash,
      plan: reviewed
    })).rejects.toThrow(/invalid recovery metadata/);
    expect(postCommitPlan.hasDrift).toBe(false);
    expect(hashLoads).toHaveBeenCalledWith(expect.objectContaining({
      hashField: "planHash",
      hash: reviewed.planHash
    }));
    expect(restartCasCalls).toBe(0);
    expect(restartedBacking.snapshot().resourceVersions).toHaveLength(versionBaseline);
    expect(restartedBacking.snapshot().receipts.filter((receipt) =>
      receipt.toolName === "hub.reconcile_tool_catalog" && receipt.status === "executed"
    )).toHaveLength(0);
  });

  it("adopts authoritative attempt and final receipts across a two-store idempotency race", async () => {
    const canonical = buildCanonicalNativeToolCatalog(scope);
    const missingName = "hub.evaluate_skill_forge";
    const seed = fixtureDataset(canonical.filter((tool) => tool.name !== missingName));
    const reviewed = planToolCatalogReconcile({ ...scope, dataset: seed });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-08-30T20:00:00.000Z"));
      const winnerBacking = new InMemoryHubStore(structuredClone(seed));
      const winnerStore: ToolCatalogReconcileStore = {
        snapshot: () => winnerBacking.snapshot(),
        appendReceipt: (receipt) => winnerBacking.appendReceipt(receipt),
        appendResourceVersion: (version) => winnerBacking.appendResourceVersion(version),
        appendTool: (tool) => winnerBacking.appendTool(tool),
        flush: async () => undefined,
        compareAndApplyToolCatalogReconcile: async () => {
          throw new Error("capture authoritative attempt before CAS");
        }
      };
      await expect(applyToolCatalogReconcile(winnerStore, {
        ...scope,
        actorId,
        expectedPlanHash: reviewed.planHash,
        plan: reviewed
      })).rejects.toThrow(/capture authoritative attempt before CAS/);
      const winnerReceipt = structuredClone(winnerBacking.snapshot().receipts.find((receipt) =>
        receipt.toolName === "hub.reconcile_tool_catalog" && receipt.status === "planned"
      ));
      if (!winnerReceipt) throw new Error("missing authoritative attempt fixture");
      const winnerRecovery = winnerReceipt.metadata?.reconcileRecovery as { artifactCreatedAt: string };

      vi.setSystemTime(new Date("2026-08-30T20:00:01.000Z"));
      const loserBacking = new InMemoryHubStore(structuredClone(seed));
      let flushCount = 0;
      let casCalls = 0;
      let loserArtifactCreatedAt: string | undefined;
      let authoritativeFinalReceipt: ToolCallReceipt | undefined;
      const loserStore: ToolCatalogReconcileStore = {
        snapshot: () => loserBacking.snapshot(),
        appendReceipt: (receipt) => loserBacking.appendReceipt(receipt),
        appendResourceVersion: (version) => loserBacking.appendResourceVersion(version),
        appendTool: (tool) => loserBacking.appendTool(tool),
        flush: async () => {
          flushCount += 1;
          if (flushCount === 1) {
            const local = loserBacking.snapshot().receipts.find((receipt) => receipt.id === winnerReceipt.id);
            if (!local) throw new Error("missing losing attempt receipt");
            loserArtifactCreatedAt = (local.metadata?.reconcileRecovery as { artifactCreatedAt: string })
              .artifactCreatedAt;
            Object.assign(local, structuredClone(winnerReceipt));
          }
          if (flushCount === 3) {
            const receipts = loserBacking.snapshot().receipts;
            const index = receipts.findIndex((receipt) => receipt.status === "executed" &&
              receipt.metadata?.operation === "tool_catalog_reconcile");
            if (index < 0) throw new Error("missing losing final receipt");
            authoritativeFinalReceipt = {
              ...structuredClone(receipts[index]!),
              completedAt: "2026-08-30T20:00:02.000Z"
            };
            rehashReceipt(authoritativeFinalReceipt);
            receipts[index] = authoritativeFinalReceipt;
          }
        },
        compareAndApplyToolCatalogReconcile: async ({ changes }) => {
          casCalls += 1;
          return changes.map((change) => loserBacking.appendTool(change.after));
        }
      };

      const result = await applyToolCatalogReconcile(loserStore, {
        ...scope,
        actorId,
        expectedPlanHash: reviewed.planHash,
        plan: reviewed
      });

      expect(casCalls).toBe(1);
      expect(loserArtifactCreatedAt).not.toBe(winnerRecovery.artifactCreatedAt);
      expect(result.attemptReceipt).toEqual(winnerReceipt);
      expect(result.versions).toHaveLength(1);
      expect(result.versions[0]?.createdAt).toBe(winnerRecovery.artifactCreatedAt);
      expect(result.receipt).toEqual(authoritativeFinalReceipt);
      expect(Date.parse(result.receipt!.completedAt!)).toBeGreaterThanOrEqual(Date.parse(result.receipt!.startedAt));
      expect(loserBacking.snapshot().receipts.filter((receipt) =>
        receipt.metadata?.operation === "tool_catalog_reconcile" && receipt.status === "executed"
      )).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { field: "final receipt", tamper: "final" as const, replacement: "20000000-0000-4000-8000-000000000001" },
    { field: "resource version", tamper: "version" as const, replacement: "20000000-0000-4000-8000-000000000002" }
  ])("rejects a valid but unbound deterministic recovery ID for the $field", async ({ tamper, replacement }) => {
    const canonical = buildCanonicalNativeToolCatalog(scope);
    const missingName = "hub.evaluate_skill_forge";
    const backing = new InMemoryHubStore(fixtureDataset(
      canonical.filter((tool) => tool.name !== missingName)
    ));
    const reviewed = planToolCatalogReconcile({ ...scope, dataset: backing.snapshot() });
    const fault = storeWithDurableCasAuditFailure(backing, {
      stage: "version-flush",
      durableVersionCount: 0
    });
    await expect(applyToolCatalogReconcile(fault.store, {
      ...scope,
      actorId,
      expectedPlanHash: reviewed.planHash,
      plan: reviewed
    })).rejects.toThrow(/durable CAS version flush failed/);
    const durable = structuredClone(fault.durableSnapshot());
    const attempt = durable.receipts.find((receipt) =>
      receipt.toolName === "hub.reconcile_tool_catalog" && receipt.status === "planned"
    );
    if (!attempt) throw new Error("missing planned recovery receipt");
    const recovery = structuredClone(attempt.metadata?.reconcileRecovery) as {
      finalReceiptId: string;
      changes: Array<{ versionId: string }>;
    };
    if (tamper === "final") recovery.finalReceiptId = replacement;
    else recovery.changes[0]!.versionId = replacement;
    attempt.metadata = { ...attempt.metadata, reconcileRecovery: recovery };
    rehashReceipt(attempt);

    const restarted = new InMemoryHubStore(durable);
    const postCommitPlan = planToolCatalogReconcile({ ...scope, dataset: restarted.snapshot() });
    await expect(applyToolCatalogReconcile(restarted, {
      ...scope,
      actorId,
      expectedPlanHash: postCommitPlan.planHash,
      plan: postCommitPlan
    })).rejects.toThrow(/invalid recovery (metadata|changes)/i);
  });

  it("rejects an idempotent final receipt collision whose ID is not bound to the attempt", async () => {
    const canonical = buildCanonicalNativeToolCatalog(scope);
    const missingName = "hub.evaluate_skill_forge";
    const backing = new InMemoryHubStore(fixtureDataset(
      canonical.filter((tool) => tool.name !== missingName)
    ));
    const reviewed = planToolCatalogReconcile({ ...scope, dataset: backing.snapshot() });
    const fault = storeWithDurableCasAuditFailure(backing, { stage: "final-receipt-flush" });
    await expect(applyToolCatalogReconcile(fault.store, {
      ...scope,
      actorId,
      expectedPlanHash: reviewed.planHash,
      plan: reviewed
    })).rejects.toThrow(/durable CAS final receipt flush failed/);

    const restarted = new InMemoryHubStore(structuredClone(fault.durableSnapshot()));
    const attempt = restarted.snapshot().receipts.find((receipt) =>
      receipt.toolName === "hub.reconcile_tool_catalog" && receipt.status === "planned"
    );
    if (!attempt) throw new Error("missing planned recovery receipt");
    const recovery = attempt.metadata?.reconcileRecovery as {
      version: number;
      planHash: string;
      projectionHash: string;
      postPlanHash: string;
      counts: Record<string, number>;
      changes: Array<{ resourceId: string; versionId: string }>;
    };
    const versionIds = recovery.changes.map((change) => change.versionId);
    restarted.appendReceipt(createReceipt({
      id: "20000000-0000-4000-8000-000000000003",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId,
      toolName: "hub.reconcile_tool_catalog",
      riskLevel: "write",
      status: "executed",
      completedAt: "2099-01-01T00:00:00.000Z",
      idempotencyKey: `tool-catalog-reconcile:${attempt.id}:final`,
      outputHash: sha256({
        planHash: recovery.planHash,
        toolIds: recovery.changes.map((change) => change.resourceId),
        versionIds
      }),
      input: { planHash: recovery.planHash, attemptReceiptId: attempt.id },
      metadata: {
        operation: "tool_catalog_reconcile",
        phase: "final",
        recoveryVersion: recovery.version,
        planHash: recovery.planHash,
        projectionHash: recovery.projectionHash,
        postPlanHash: recovery.postPlanHash,
        attemptReceiptId: attempt.id,
        counts: recovery.counts,
        versionIds
      }
    }));
    const postCommitPlan = planToolCatalogReconcile({ ...scope, dataset: restarted.snapshot() });
    await expect(applyToolCatalogReconcile(restarted, {
      ...scope,
      actorId,
      expectedPlanHash: postCommitPlan.planHash,
      plan: postCommitPlan
    })).rejects.toThrow(/invalid final receipt evidence/);
  });

  it("fails pending CAS audit recovery closed on changed hashes and concurrent catalog mutation", async () => {
    const canonical = buildCanonicalNativeToolCatalog(scope);
    const missingName = "hub.evaluate_skill_forge";
    const backing = new InMemoryHubStore(fixtureDataset(
      canonical.filter((tool) => tool.name !== missingName)
    ));
    const reviewed = planToolCatalogReconcile({ ...scope, dataset: backing.snapshot() });
    const receiptBaseline = backing.snapshot().receipts.length;
    const versionBaseline = backing.snapshot().resourceVersions.length;
    const fault = storeWithDurableCasAuditFailure(backing, {
      stage: "version-flush",
      durableVersionCount: 0
    });
    await expect(applyToolCatalogReconcile(fault.store, {
      ...scope,
      actorId,
      expectedPlanHash: reviewed.planHash,
      plan: reviewed
    })).rejects.toThrow(/durable CAS version flush failed/);
    const committedWithoutFinalAudit = structuredClone(fault.durableSnapshot());

    const changedHashStore = new InMemoryHubStore(structuredClone(committedWithoutFinalAudit));
    const postCommitPlan = planToolCatalogReconcile({ ...scope, dataset: changedHashStore.snapshot() });
    await expect(applyToolCatalogReconcile(changedHashStore, {
      ...scope,
      actorId,
      expectedPlanHash: "changed-plan-hash",
      plan: postCommitPlan
    })).rejects.toThrow(/plan hash changed/i);
    expect(changedHashStore.snapshot().resourceVersions).toHaveLength(versionBaseline);
    expect(changedHashStore.snapshot().receipts.slice(receiptBaseline).map((receipt) => receipt.status))
      .toEqual(["planned"]);

    const concurrentlyMutatedStore = new InMemoryHubStore(structuredClone(committedWithoutFinalAudit));
    const committedTool = concurrentlyMutatedStore.snapshot().tools.find((tool) => tool.name === missingName);
    if (!committedTool) throw new Error("missing committed catalog row");
    concurrentlyMutatedStore.appendTool({
      ...committedTool,
      description: "concurrent mutation after catalog CAS"
    });
    await expect(applyToolCatalogReconcile(concurrentlyMutatedStore, {
      ...scope,
      actorId,
      expectedPlanHash: reviewed.planHash,
      plan: reviewed
    })).rejects.toThrow(/state changed after attempt/i);
    expect(concurrentlyMutatedStore.snapshot().resourceVersions).toHaveLength(versionBaseline);
    expect(concurrentlyMutatedStore.snapshot().receipts.slice(receiptBaseline).map((receipt) => receipt.status))
      .toEqual(["planned"]);
  });

  it.each([
    { failingFlush: 1, toolDurable: false, expectedVersionDelta: 0, expectedReceiptStatuses: [] },
    { failingFlush: 2, toolDurable: false, expectedVersionDelta: 0, expectedReceiptStatuses: ["planned"] },
    { failingFlush: 3, toolDurable: true, expectedVersionDelta: 0, expectedReceiptStatuses: ["planned"] },
    { failingFlush: 4, toolDurable: true, expectedVersionDelta: 1, expectedReceiptStatuses: ["planned"] }
  ])("keeps durable audit state truthful after deferred stage-$failingFlush persistence failure", async ({
    failingFlush,
    toolDurable,
    expectedVersionDelta,
    expectedReceiptStatuses
  }) => {
    const canonical = buildCanonicalNativeToolCatalog(scope);
    const missingName = "hub.evaluate_skill_forge";
    const backing = new InMemoryHubStore(fixtureDataset(
      canonical.filter((tool) => tool.name !== missingName)
    ));
    const plan = planToolCatalogReconcile({ ...scope, dataset: backing.snapshot() });
    const receiptBaseline = backing.snapshot().receipts.length;
    const versionBaseline = backing.snapshot().resourceVersions.length;
    const fault = storeWithDeferredFlushFailure(backing, failingFlush);

    await expect(applyToolCatalogReconcile(fault.store, {
      ...scope,
      actorId,
      expectedPlanHash: plan.planHash,
      plan
    })).rejects.toThrow(`deferred flush ${failingFlush} failed`);

    const durable = fault.durableSnapshot();
    expect(durable.tools.some((tool) => tool.name === missingName)).toBe(toolDurable);
    expect(durable.resourceVersions).toHaveLength(versionBaseline + expectedVersionDelta);
    expect(durable.receipts.slice(receiptBaseline).map((receipt) => receipt.status)).toEqual(expectedReceiptStatuses);
    expect(durable.receipts.slice(receiptBaseline)).toEqual(
      expectedReceiptStatuses.map((status) => expect.objectContaining({
        toolName: "hub.reconcile_tool_catalog",
        status
      }))
    );
  });

  it("enforces the script's dry-run, check, and apply CLI gates in fixture mode", async () => {
    let advanced = false;
    const checkpoint = setImmediate(() => { advanced = true; });
    let dryRun: Awaited<ReturnType<typeof runCatalogReconcileScript>>;
    try {
      dryRun = await runCatalogReconcileScript([
        "--workspace", "ws_demo",
        "--project", "proj_serai"
      ]);
    } finally {
      clearImmediate(checkpoint);
    }
    expect(advanced, "worker I/O must advance while the catalog child runs").toBe(true);
    expect(dryRun.status, dryRun.stderr).toBe(0);
    const dryOutput = JSON.parse(dryRun.stdout) as {
      mode: string;
      planHash: string;
      liveOnly: Array<{ name: string }>;
    };
    expect(dryOutput.mode).toBe("dry-run");
    expect(dryOutput.liveOnly.map((tool) => tool.name)).toContain("hub.diagnostics");

    const cleanManagedCheck = await runCatalogReconcileScript([
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--check"
    ]);
    expect(cleanManagedCheck.status, cleanManagedCheck.stderr).toBe(0);
    expect(JSON.parse(cleanManagedCheck.stdout)).toMatchObject({
      mode: "check",
      hasDrift: false,
      counts: { add: 0, update: 0, liveOnly: 1, conflicts: 0 },
      liveOnly: expect.arrayContaining([expect.objectContaining({ name: "hub.diagnostics" })])
    });

    const driftedManagedCheck = await runCatalogReconcileScript([
      "--workspace", "ws_catalog_check",
      "--project", "proj_catalog_check",
      "--check"
    ]);
    expect(driftedManagedCheck.status).toBe(1);
    expect(JSON.parse(driftedManagedCheck.stdout)).toMatchObject({
      mode: "check",
      hasDrift: true,
      counts: { add: buildCanonicalNativeToolCatalog(scope).length, update: 0, liveOnly: 0, conflicts: 0 }
    });

    const missingPlan = await runCatalogReconcileScript([
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--apply"
    ]);
    expect(missingPlan.status).toBe(1);
    expect(missingPlan.stderr).toContain("--apply requires --expect-plan");

    const missingActor = await runCatalogReconcileScript([
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--apply",
      "--expect-plan", dryOutput.planHash
    ]);
    expect(missingActor.status).toBe(1);
    expect(missingActor.stderr).toContain("--apply requires --actor");

    const apply = await runCatalogReconcileScript([
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--actor", actorId,
      "--apply",
      "--expect-plan", dryOutput.planHash
    ]);
    expect(apply.status, apply.stderr).toBe(0);
    expect(JSON.parse(apply.stdout)).toMatchObject({
      mode: "apply",
      status: "noop",
      reviewedPlanHash: dryOutput.planHash,
      verification: {
        counts: { add: 0, update: 0, conflicts: 0 },
        liveOnly: expect.arrayContaining([expect.objectContaining({ name: "hub.diagnostics" })])
      }
    });
  }, 120_000);

  it("reconciles a local SQLite store so an enrolled project can reach hub.set_mode (issue #330)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-catalog-reconcile-sqlite-"));
    const storePath = join(dir, "store.sqlite");
    // Pin every input of runtime store selection so the subprocess opens exactly this file.
    const sqliteEnv: NodeJS.ProcessEnv = {
      SERAI_RUNTIME_MODE: "",
      SERAI_STORE_MODE: "sqlite",
      SERAI_STORE_PATH: storePath,
      SERAI_SQLITE_CREATE_IF_MISSING: "",
      SERAI_DEPLOYMENT_CONCURRENCY: "",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: ""
    };
    const setMode = (store: SqliteHubStore, enrollment: { agentId: string; provisionalWorkspaceId: string; provisionalProjectId: string }) =>
      invokeToolThroughHub({
        store,
        toolName: "hub.set_mode",
        workspaceId: enrollment.provisionalWorkspaceId,
        projectId: enrollment.provisionalProjectId,
        actorId: enrollment.agentId,
        surface: "codex",
        toolInput: { mode: "yolo", scope: "project" }
      });
    let store: SqliteHubStore | undefined;
    try {
      // Enrollment registers only the three first-run native tools in the new workspace.
      store = new SqliteHubStore(createEmptyDataset(), storePath);
      const enrollment = await store.enrollAgent({
        surface: "codex", label: "Local", displayName: "Local",
        tokenHash: hashSecret("catalog-reconcile-sqlite-enrollment"), tokenPreview: "test",
        claimCodeHash: hashSecret("catalog-reconcile-sqlite-claim"), claimCodePreview: "test"
      });
      expect(store.snapshot().tools.some((tool) => tool.name === "hub.set_mode")).toBe(false);
      const before = await setMode(store, enrollment);
      expect(before.decision).not.toBe("needs_approval");
      expect(JSON.stringify(before)).toContain("Tool is not registered in this workspace/project scope");
      store.close();
      store = undefined;

      const scopeArgs = [
        "--workspace", enrollment.provisionalWorkspaceId,
        "--project", enrollment.provisionalProjectId
      ];
      const dryRun = await runCatalogReconcileScript(scopeArgs, sqliteEnv);
      expect(dryRun.status, dryRun.stderr).toBe(0);
      const dryOutput = JSON.parse(dryRun.stdout) as { mode: string; planHash: string; add: string[] };
      expect(dryOutput.mode).toBe("dry-run");
      expect(dryOutput.add).toContain("hub.set_mode");

      const apply = await runCatalogReconcileScript([
        ...scopeArgs,
        "--actor", enrollment.agentId,
        "--apply",
        "--expect-plan", dryOutput.planHash
      ], sqliteEnv);
      expect(apply.status, apply.stderr).toBe(0);
      const applyOutput = JSON.parse(apply.stdout) as {
        status: string;
        applied: Array<{ action: string; name: string }>;
      };
      expect(applyOutput).toMatchObject({
        mode: "apply",
        status: "executed",
        reviewedPlanHash: dryOutput.planHash,
        verification: { counts: { add: 0, update: 0, conflicts: 0 }, hasDrift: false }
      });
      expect(applyOutput.applied).toContainEqual({ action: "add", name: "hub.set_mode" });

      // A fresh open of the same file sees the reconciled catalog and its audit trail, and the
      // governed write now reaches approval instead of failing as unregistered.
      store = new SqliteHubStore(createEmptyDataset(), storePath);
      const reopened = store.snapshot();
      expect(reopened.tools.filter((tool) => tool.name === "hub.set_mode")).toEqual([
        expect.objectContaining({ workspaceId: enrollment.provisionalWorkspaceId, provider: "native" })
      ]);
      expect(reopened.receipts.filter((receipt) => receipt.toolName === "hub.reconcile_tool_catalog")
        .map((receipt) => receipt.status)).toEqual(["planned", "executed"]);
      const after = await setMode(store, enrollment);
      expect(after.decision).toBe("needs_approval");

      const settled = await runCatalogReconcileScript([...scopeArgs, "--check"], sqliteEnv);
      expect(settled.status, settled.stderr).toBe(0);
      expect(JSON.parse(settled.stdout)).toMatchObject({ mode: "check", hasDrift: false });
    } finally {
      store?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("writes nothing to a local SQLite store on dry-run, --check or a refused apply", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-catalog-reconcile-sqlite-readonly-"));
    const storePath = join(dir, "store.sqlite");
    const sqliteEnv: NodeJS.ProcessEnv = {
      SERAI_RUNTIME_MODE: "",
      SERAI_STORE_MODE: "sqlite",
      SERAI_STORE_PATH: storePath,
      SERAI_SQLITE_CREATE_IF_MISSING: "",
      SERAI_DEPLOYMENT_CONCURRENCY: "",
      SUPABASE_URL: "",
      NEXT_PUBLIC_SUPABASE_URL: ""
    };
    const durableState = (store: SqliteHubStore) => {
      const dataset = store.snapshot();
      return stableJson({
        tools: dataset.tools,
        receipts: dataset.receipts,
        resourceVersions: dataset.resourceVersions
      });
    };
    let store: SqliteHubStore | undefined;
    try {
      store = new SqliteHubStore(createEmptyDataset(), storePath);
      const enrollment = await store.enrollAgent({
        surface: "codex", label: "Local", displayName: "Local",
        tokenHash: hashSecret("catalog-reconcile-sqlite-readonly-enrollment"), tokenPreview: "test",
        claimCodeHash: hashSecret("catalog-reconcile-sqlite-readonly-claim"), claimCodePreview: "test"
      });
      const before = durableState(store);
      store.close();
      store = undefined;
      const scopeArgs = [
        "--workspace", enrollment.provisionalWorkspaceId,
        "--project", enrollment.provisionalProjectId
      ];

      // No flag at all is a dry run.
      const dryRun = await runCatalogReconcileScript(scopeArgs, sqliteEnv);
      expect(dryRun.status, dryRun.stderr).toBe(0);
      expect(JSON.parse(dryRun.stdout)).toMatchObject({ mode: "dry-run", hasDrift: true });

      // --check reports the same drift through its exit code.
      const check = await runCatalogReconcileScript([...scopeArgs, "--check"], sqliteEnv);
      expect(check.status, check.stderr).toBe(1);
      expect(JSON.parse(check.stdout)).toMatchObject({ mode: "check", hasDrift: true });

      // Apply stays fenced on SQLite: no plan hash, or a hash nobody reviewed, changes nothing.
      const unfenced = await runCatalogReconcileScript([...scopeArgs, "--actor", enrollment.agentId, "--apply"], sqliteEnv);
      expect(unfenced.status).toBe(1);
      expect(unfenced.stderr).toContain("--apply requires --expect-plan <planHash> from a prior dry run.");
      const wrongHash = await runCatalogReconcileScript([
        ...scopeArgs, "--actor", enrollment.agentId, "--apply", "--expect-plan", "0".repeat(64)
      ], sqliteEnv);
      expect(wrongHash.status).toBe(1);
      expect(wrongHash.stderr).toContain("Tool catalog reconcile plan hash changed");

      store = new SqliteHubStore(createEmptyDataset(), storePath);
      expect(durableState(store)).toBe(before);
    } finally {
      store?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("does not create a SQLite store where none exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-catalog-reconcile-sqlite-missing-"));
    const storePath = join(dir, "absent.sqlite");
    try {
      const missing = await runCatalogReconcileScript(["--workspace", "ws_absent", "--project", "proj_absent"], {
        SERAI_RUNTIME_MODE: "",
        SERAI_STORE_MODE: "sqlite",
        SERAI_STORE_PATH: storePath,
        SERAI_SQLITE_CREATE_IF_MISSING: "",
        SERAI_DEPLOYMENT_CONCURRENCY: "",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: ""
      });
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain("tool_catalog_reconcile_failed");
      expect(existsSync(storePath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("still refuses a non-authoritative local backend outside demo mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-catalog-reconcile-jsonl-"));
    try {
      const refused = await runCatalogReconcileScript(["--workspace", "ws_refused", "--project", "proj_refused"], {
        SERAI_RUNTIME_MODE: "",
        SERAI_STORE_MODE: "",
        SERAI_STORE_PATH: join(dir, "store.jsonl"),
        SERAI_DEPLOYMENT_CONCURRENCY: "",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: ""
      });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain(
        "Catalog reconcile requires the Supabase runtime or a local SQLite store outside demo mode; resolved jsonl."
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("real-client tool catalog recovery reads", () => {
  const readScope = {
    workspaceId: "10000000-0000-4000-8000-000000000001",
    projectId: "10000000-0000-4000-8000-000000000002"
  };
  const readActor = "10000000-0000-4000-8000-000000000003";
  const dataset = () => ({ ...fixtureDataset(buildCanonicalNativeToolCatalog(readScope)), receipts: [] });

  it("dispatches both scoped indexed reads before either completes and preserves no-op behavior", async () => {
    const transport = recoveryReadTransport(dataset());
    const plan = planToolCatalogReconcile({ ...readScope, dataset: transport.store.snapshot() });
    const operation = applyToolCatalogReconcile(transport.store, { ...readScope, actorId: readActor,
      expectedPlanHash: plan.planHash, plan });
    // One event-loop turn drains the real client's request microtasks without a timing threshold.
    await nextEventLoopTurn();
    try {
      expect(transport.pending).toHaveLength(2);
      expect(transport.pending.map(({ query }) => query.get("metadata->>planHash") ?? query.get("metadata->>postPlanHash")))
        .toEqual([`eq.${plan.planHash}`, `eq.${plan.planHash}`]);
      for (const { query } of transport.pending) {
        expect(Object.fromEntries(query)).toMatchObject({
          workspace_id: `eq.${readScope.workspaceId}`, project_id: `eq.${readScope.projectId}`,
          actor_id: `eq.${readActor}`, tool_name: "eq.hub.reconcile_tool_catalog", status: "eq.planned",
          "metadata->>operation": "eq.tool_catalog_reconcile", "metadata->>phase": "eq.attempt", limit: "4",
          order: "started_at.desc,id.asc"
        });
      }
      transport.pending[1]!.release(Response.json([]));
      transport.pending[0]!.release(Response.json([]));
      await expect(operation).resolves.toMatchObject({ status: "noop", applied: [], versions: [] });
      expect(transport.requests.every((request) => request.method === "GET")).toBe(true);
    } finally {
      transport.releaseAll();
      await operation.catch(() => undefined);
    }
  });

  it.each(["planHash", "postPlanHash"] as const)("waits for the sibling read after %s refuses and sends no reconcile writes", async (failedField) => {
    const transport = recoveryReadTransport(dataset());
    const plan = planToolCatalogReconcile({ ...readScope, dataset: transport.store.snapshot() });
    let settled = false;
    const operation = applyToolCatalogReconcile(transport.store, { ...readScope, actorId: readActor,
      expectedPlanHash: plan.planHash, plan });
    const outcome = operation.then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }))
      .finally(() => { settled = true; });
    await nextEventLoopTurn();
    try {
      expect(transport.pending).toHaveLength(2);
      const failed = transport.pending.find(({ query }) => query.has(`metadata->>${failedField}`))!;
      const sibling = transport.pending.find((entry) => entry !== failed)!;
      failed.release(Response.json({ code: "42501", message: `refused ${failedField}` }, { status: 403 }));
      await nextEventLoopTurn();
      expect(settled).toBe(false);
      sibling.release(Response.json([]));
      expect((await outcome).error).toMatchObject({ message: expect.stringContaining(`refused ${failedField}`) });
      expect(transport.requests).toHaveLength(2);
      expect(transport.requests.every((request) => request.method === "GET")).toBe(true);
      expect(transport.store.snapshot().receipts).toEqual([]);
    } finally {
      transport.releaseAll();
      await outcome;
    }
  });

  it.each([false, true])("preserves completed recovery identity and immutable conflicts (conflict=%s)", async (conflict) => {
    const canonical = buildCanonicalNativeToolCatalog(readScope);
    const backing = new InMemoryHubStore({ ...fixtureDataset(canonical.filter((tool) => tool.name !== "hub.evaluate_skill_forge")), receipts: [] });
    const reviewed = planToolCatalogReconcile({ ...readScope, dataset: backing.snapshot() });
    // Produce signed attempt/final artifacts through the actual store and public reconcile API.
    const completed = await applyToolCatalogReconcile(backing, { ...readScope, actorId: readActor,
      expectedPlanHash: reviewed.planHash, plan: reviewed });
    expect(completed.status).toBe("executed");
    const attempt = completed.attemptReceipt!;
    const final = completed.receipt!;
    const transport = recoveryReadTransport({ ...structuredClone(backing.snapshot()), receipts: [] });
    const operation = applyToolCatalogReconcile(transport.store, { ...readScope, actorId: readActor,
      expectedPlanHash: reviewed.planHash, plan: reviewed });
    const outcome = operation.then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
    await nextEventLoopTurn();
    try {
      expect(transport.pending).toHaveLength(2);
      const row = receiptTransportRow(attempt);
      transport.pending[1]!.release(Response.json([{ ...row, ...(conflict ? { input_hash: "conflicting durable content" } : {}) }]));
      await nextEventLoopTurn();
      transport.pending[0]!.release(Response.json([row]));
      await nextEventLoopTurn();
      if (conflict) {
        expect((await outcome).error).toMatchObject({ message: expect.stringContaining("conflicts with cached receipt content") });
        expect(transport.requests).toHaveLength(2);
      } else {
        expect(transport.pending).toHaveLength(3);
        expect(transport.pending[2]!.query.get("id")).toBe(`eq.${final.id}`);
        transport.pending[2]!.release(Response.json([receiptTransportRow(final)]));
        expect((await outcome).value).toMatchObject({ status: "noop", applied: [], versions: [] });
        expect(transport.store.snapshot().receipts.filter((receipt) => receipt.id === attempt.id)).toHaveLength(1);
        expect(transport.store.snapshot().receipts.filter((receipt) => receipt.id === final.id)).toHaveLength(1);
      }
      expect(transport.requests.every((request) => request.method === "GET")).toBe(true);
    } finally {
      transport.releaseAll();
      await outcome;
    }
  });
});
