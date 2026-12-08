import "../src/scheduler-runners.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { createEmptyDataset } from "../src/store/empty-dataset.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import { mapReceiptRow } from "../src/supabase/repositories/receipts.js";
import { recomputeReceiptHash } from "../src/store/internal.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { resolveActorAccess } from "../src/access.js";
import { canReadResource } from "../src/sharing.js";
import { validateApprovalForTool } from "../src/approvals.js";
import type { ToolCatalogEntry } from "../src/types.js";
import { type RefreshableHydrationStore, cliDispatchHydrationOptions, GOVERNED_INVOCATION_PHASE_ONE_SECTIONS, hydrateGovernedInvocationPhaseTwo } from "../src/store/hydration.js";
import { invalidationSectionsForTables } from "../src/supabase/refresh-config.js";
import { FacetFreshnessTracker } from "../src/supabase/facet-freshness.js";
import { createBudgetStore, createDbRequestRecorder, DB_FIXTURE_URL, DB_FIXTURE_KEY, DB_NOW, DB_SCOPE, pinDbBudgetEnv, reportDbBaseline } from "./helpers/db-request-recorder.js";

const actorId = "10000000-0000-4000-8000-000000000010";
const ownerId = "10000000-0000-4000-8000-000000000003";
const actor = { id: actorId, workspace_id: DB_SCOPE.workspaceId, owner_id: ownerId, surface: "codex", label: "Fixture", display_name: "Fixture", runtime_family: "coding-agent", connection_mode: "local", capabilities: [] };
const note = { id: "10000000-0000-4000-8000-000000000020", workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId, scope: "project", actor_id: actorId, kind: "bug", status: "open", surface: "codex", body: "Fixture scratchpad finding", created_at: DB_NOW, updated_at: DB_NOW, metadata: {} };
const tool: ToolCatalogEntry = { ...DB_SCOPE, scope: "project", id: "fixture-tool", namespace: "fixture", description: "Fixture", inputSchema: {}, allowedSurfaces: ["codex"], name: "fixture.echo", provider: "mcp" as const, riskLevel: "read" as const, requiresApproval: false };
let restoreEnv: () => void;
beforeEach(() => { restoreEnv = pinDbBudgetEnv("schema-v2-off"); vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(DB_NOW); });
afterEach(() => { vi.useRealTimers(); restoreEnv(); });

describe("DBPERF operation diets", () => {
  it.each(["mem0-status", "mem0-offload-plan", "recipes", "recipes-list", "recipes-show"])(
    "%s hydrates context sources without any document table reads", async (command) => {
      const { store, requests } = createBudgetStore();
      await store.refresh(DB_SCOPE, cliDispatchHydrationOptions(command));
      reportDbBaseline(`${command} source-only diet`, requests);
      expect(requests.some(request => request.table === "context_sources")).toBe(true);
      expect(requests.filter(request => ["documents", "document_revisions", "document_chunks", "document_index_jobs"].includes(request.table))).toEqual([]);
    }
  );

  it("contextSources refresh preserves unrelated documents and remains included by documents and knowledge", async () => {
    const source = { id: "source-fixture", workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId,
      scope: "project", source_type: "local-vault", name: "Fixture source", root_uri: "file:///fixture",
      index_strategy: "manual", enabled: true };
    const { store, requests, reset } = createBudgetStore(request => request.table === "context_sources" ? { body: [source] } : undefined);
    const documents = store.snapshot().documents;
    await store.refresh(DB_SCOPE, { sections: ["contextSources"] });
    expect(requests.some(request => request.table === "context_sources")).toBe(true);
    expect(store.snapshot().contextSources.map(row => row.id)).toEqual([source.id]);
    expect(store.snapshot().documents).toBe(documents);
    const request = requests.find(request => request.table === "context_sources")!;
    expect(request.filters).toContainEqual(["workspace_id", `eq.${DB_SCOPE.workspaceId}`]);
    expect(request.filters.some(([key, value]) => key === "or" && value.includes(DB_SCOPE.projectId))).toBe(true);
    for (const facet of ["documents", "knowledge"] as const) {
      reset();
      await store.refresh(DB_SCOPE, { sections: [facet] });
      expect(requests.some(request => request.table === "context_sources")).toBe(true);
      expect(store.snapshot().contextSources.map(row => row.id)).toEqual([source.id]);
    }
  });

  it("source writes invalidate narrow and legacy hydration freshness", () => {
    expect(invalidationSectionsForTables(["context_sources"]))
      .toEqual({ sections: ["documents", "contextSources"], clearAll: false });
  });

  it.each(["context_sources", "document_revisions"])(
    "legacy document refresh carries forward both projections if %s degrades", async table => {
      let fail = false;
      const source = { id: "source-carry", workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId,
        scope: "project", source_type: "local-vault", name: "Carry fixture", root_uri: "file:///fixture",
        index_strategy: "manual", enabled: true };
      const { store } = createBudgetStore(request => {
        if (fail && request.table === table) return { status: 400, body: { code: "57014", message: "canceling statement due to statement timeout" } };
        if (request.table === "context_sources") return { body: [source] };
        return undefined;
      });
      await store.refresh(DB_SCOPE, { sections: ["documents"] });
      const sources = store.snapshot().contextSources;
      const documents = store.snapshot().documents;
      expect(sources.map(row => row.id)).toEqual([source.id]);
      fail = true;
      await store.refresh(DB_SCOPE, { sections: ["documents"], degradeOnError: true, requiredSections: ["kernel"], quietDegrade: true });
      expect(store.snapshot().contextSources).toBe(sources);
      expect(store.snapshot().documents).toBe(documents);
      // Sources ride the documents read: the group degrades and reports as documents alone.
      expect(store.lastHydrationDegrade?.facets).toEqual(["documents"]);
    }
  );

  it("a source-only diet degrades contextSources under its own name and keeps the previous sources", async () => {
    let fail = false;
    const source = { id: "source-narrow", workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId,
      scope: "project", source_type: "local-vault", name: "Narrow fixture", root_uri: "file:///fixture",
      index_strategy: "manual", enabled: true };
    const { store } = createBudgetStore(request => {
      if (fail && request.table === "context_sources") return { status: 400, body: { code: "57014", message: "canceling statement due to statement timeout" } };
      if (request.table === "context_sources") return { body: [source] };
      return undefined;
    });
    await store.refresh(DB_SCOPE, { sections: ["contextSources"] });
    const sources = store.snapshot().contextSources;
    const documents = store.snapshot().documents;
    expect(sources.map(row => row.id)).toEqual([source.id]);
    fail = true;
    await store.refresh(DB_SCOPE, { sections: ["contextSources"], degradeOnError: true, requiredSections: ["kernel"], quietDegrade: true });
    expect(store.lastHydrationDegrade?.facets).toEqual(["contextSources"]);
    expect(store.snapshot().contextSources).toBe(sources);
    expect(store.snapshot().documents).toBe(documents);
  });

  it("a source-only diet reads audience markings and keeps the previous sources when they degrade", async () => {
    let fail = false;
    const source = { id: "source-gated", workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId,
      scope: "project", source_type: "local-vault", name: "Gated fixture", root_uri: "file:///fixture",
      index_strategy: "manual", enabled: true };
    const { store, requests } = createBudgetStore(request => {
      if (fail && request.table === "resource_scope_bindings") return { status: 400, body: { code: "57014", message: "canceling statement due to statement timeout" } };
      if (request.table === "context_sources") return { body: [source] };
      return undefined;
    });
    await store.refresh(DB_SCOPE, { sections: ["contextSources"] });
    expect(requests.some(request => request.table === "resource_scope_bindings")).toBe(true);
    const sources = store.snapshot().contextSources;
    expect(sources.map(row => row.id)).toEqual([source.id]);
    fail = true;
    await store.refresh(DB_SCOPE, { sections: ["contextSources"], degradeOnError: true, requiredSections: ["kernel"], quietDegrade: true });
    expect([...(store.lastHydrationDegrade?.facets ?? [])].sort()).toEqual(["contextSources", "resourceAudience"]);
    expect(store.snapshot().contextSources).toBe(sources);
  });

  it("never stamps sources fresh after the documents read they rode degraded", async () => {
    const plan = (failChunks: boolean) => {
      const fixture = createBudgetStore(request => failChunks && request.table === "document_chunks"
        ? { status: 400, body: { code: "57014", message: "canceling statement due to statement timeout" } }
        : undefined);
      fixture.store.setFreshnessPolicy({ ttlMs: 60_000, alwaysFresh: [] });
      return fixture;
    };
    // Control: a healthy documents refresh projects sources too, so a source-only diet inside the TTL
    // reuses them without a read.
    const healthy = plan(false);
    await healthy.store.refresh(DB_SCOPE, { sections: ["documents"], degradeOnError: true, requiredSections: ["kernel"], quietDegrade: true });
    healthy.reset();
    await healthy.store.refresh(DB_SCOPE, { sections: ["contextSources"] });
    expect(healthy.requests.some(request => request.table === "context_sources")).toBe(false);

    // A degraded documents refresh left sources unapplied: the next source-only diet must read them.
    const degraded = plan(true);
    await degraded.store.refresh(DB_SCOPE, { sections: ["documents"], degradeOnError: true, requiredSections: ["kernel"], quietDegrade: true });
    expect(degraded.store.lastHydrationDegrade?.facets).toEqual(["documents"]);
    degraded.reset();
    await degraded.store.refresh(DB_SCOPE, { sections: ["contextSources"] });
    expect(degraded.requests.some(request => request.table === "context_sources")).toBe(true);
  });

  it("does not read any scratchpad page for execution control, even with a warm scratchpad", async () => {
    const { store, requests, reset } = createBudgetStore((request) => request.table === "scratchpad_notes" ? { body: [note] } : undefined);
    await store.refresh(DB_SCOPE, { sections: ["scratchpad"] });
    reset();
    await store.refresh(DB_SCOPE, { sections: ["executionControl"] });
    reportDbBaseline("execution-control diet", requests);
    expect(requests.some((r) => r.table === "scratchpad_notes")).toBe(false);
    expect(store.snapshot().scratchpadNotes.map((row) => row.id)).toEqual([note.id]);
    expect(requests.length).toBeLessThanOrEqual(23);
  });

  it.each(["schedules-due", "schedules-run-now"])("%s preserves open-note metrics through the real schedule handler", async (command) => {
    const { store, requests } = createBudgetStore((request) => {
      if (request.table === "scratchpad_notes") return { body: [note] };
      if (request.table === "agent_identities") return { body: [actor] };
      return undefined;
    });
    await store.refresh(DB_SCOPE, cliDispatchHydrationOptions(command));
    const execution = new InMemoryHubStore(store.snapshot());
    const input = { ...DB_SCOPE, actorId, surface: "codex" as const, now: DB_NOW };
    const { schedule } = execution.createWorkflowSchedule({ ...input, name: "Fixture metrics", targetKind: "metric-snapshot", intervalMinutes: 60, nextRunAt: DB_NOW });
    execution.runWorkflowScheduleNow({ ...input, scheduleId: schedule.id, dueAt: DB_NOW, idempotencyKey: "fixture-metrics" });
    expect(execution.snapshot().metricSnapshots.find((row) => row.metricKey === "scratchpad.open" && row.dims.kind === "bug")?.value).toBe(1);
    expect(requests.filter((r) => r.table === "scratchpad_notes")).toHaveLength(1);
  });

  it("preserves the broad execution alias and scratchpad freshness", async () => {
    const { store, requests } = createBudgetStore((request) => request.table === "scratchpad_notes" ? { body: [note] } : undefined);
    await store.refresh(DB_SCOPE, { sections: ["execution"] });
    expect(store.snapshot().scratchpadNotes.map((row) => row.id)).toEqual([note.id]);
    expect(requests.filter((r) => r.table === "scratchpad_notes")).toHaveLength(1);
    const tracker = new FacetFreshnessTracker({ ttlMs: 60_000 });
    tracker.stampHydrated("scope", ["kernel", "scratchpad"], []);
    expect(tracker.plan({ scopeKey: "scope", sections: ["scratchpad"] })?.hydrate).toContain("scratchpad");
  });

  it("retains Supabase workspace presentation rows while rereading security facets in phase two", async () => {
    const registration = { id: "10000000-0000-4000-8000-000000000030", workspace_id: DB_SCOPE.workspaceId, actor_id: actorId, surface: "codex", bound_at: DB_NOW, status: "active" };
    const { store, requests, reset } = createBudgetStore((request) => request.table === "agent_registrations" ? { body: [registration] } : undefined);
    await store.refresh(DB_SCOPE, { sections: [...GOVERNED_INVOCATION_PHASE_ONE_SECTIONS] });
    const retained = structuredClone(store.snapshot().agentRegistrations);
    expect(retained).toHaveLength(1);
    reset();
    await hydrateGovernedInvocationPhaseTwo(store, DB_SCOPE, { tool, policyDecision: "allow", enrichment: false });
    reportDbBaseline("governed invoke phase two diet", requests);
    expect(store.snapshot().agentRegistrations).toEqual(retained);
    for (const table of ["agent_registrations", "soul_profiles", "soul_events", "seat_profiles", "seat_profile_events", "seat_templates"]) {
      expect(requests.filter((r) => r.table === table), table).toHaveLength(0);
    }
    for (const table of ["agent_identities", "workspace_members", "resource_share_grants", "resource_scope_bindings", "tool_call_receipts", "policy_rules", "project_tool_bindings"]) {
      expect(requests.some((r) => r.table === table), table).toBe(true);
    }
    expect(requests.length).toBeLessThanOrEqual(40);
  });

  it("memory and JSONL phase two preserve unselected data without a refresh method", async () => {
    const { store } = createBudgetStore((request) => request.table === "scratchpad_notes" ? { body: [note] } : undefined);
    await store.refresh(DB_SCOPE, { sections: ["scratchpad"] });
    const directory = mkdtempSync(join(tmpdir(), "operation-diets-"));
    try {
      for (const local of [new InMemoryHubStore(store.snapshot()), new JsonlHubStore(store.snapshot(), join(directory, "store.jsonl"))]) {
        expect("refresh" in local).toBe(false);
        const before = structuredClone(local.snapshot());
        await hydrateGovernedInvocationPhaseTwo(local as InMemoryHubStore & RefreshableHydrationStore, DB_SCOPE, { tool, policyDecision: "allow" });
        expect(local.snapshot()).toEqual(before);
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("observes membership revoked between phases without inheriting another actor's role", async () => {
    let active = true;
    const memberOwner = "10000000-0000-4000-8000-000000000040";
    const { store } = createBudgetStore((request) => {
      if (request.table === "agent_identities") return { body: [{ ...actor, owner_id: memberOwner }, { ...actor, id: "other-actor" }] };
      if (request.table === "workspace_members") return { body: [{ id: "fixture-member", workspace_id: DB_SCOPE.workspaceId, user_id: memberOwner, role: "editor", status: active ? "active" : "disabled", created_at: DB_NOW }] };
      return undefined;
    });
    await store.refresh(DB_SCOPE, { sections: [...GOVERNED_INVOCATION_PHASE_ONE_SECTIONS] });
    expect(resolveActorAccess(store.snapshot(), DB_SCOPE.workspaceId, actorId).role).toBe("editor");
    active = false;
    await hydrateGovernedInvocationPhaseTwo(store, DB_SCOPE, { tool, policyDecision: "allow" });
    expect(resolveActorAccess(store.snapshot(), DB_SCOPE.workspaceId, actorId).role).toBeUndefined();
    expect(resolveActorAccess(store.snapshot(), DB_SCOPE.workspaceId, "other-actor").role).toBe("owner");
  });

  it.each(["revoked", "expired"])("refreshes a share grant %s between phases", async (state) => {
    let afterPhaseOne = false;
    const resourceId = "10000000-0000-4000-8000-000000000070";
    const viewerWorkspace = "10000000-0000-4000-8000-000000000080";
    const { store } = createBudgetStore((request) => {
      if (request.table === "resource_scope_bindings") return { body: [{
        id: "fixture-marking", workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId,
        resource_kind: "memory", resource_id: resourceId, audience: "seat-private", created_at: DB_NOW, updated_at: DB_NOW
      }], headers: { "content-range": "0-0/1" } };
      if (request.table === "resource_share_grants") return { body: [{
        id: "fixture-grant", workspace_id: DB_SCOPE.workspaceId, resource_kind: "memory", resource_id: resourceId,
        grantee_workspace_id: viewerWorkspace, permission: "read", status: afterPhaseOne && state === "revoked" ? "revoked" : "active",
        granted_at: DB_NOW, expires_at: afterPhaseOne && state === "expired" ? "2026-09-27T00:00:00Z" : "2026-09-29T00:00:00Z"
      }] };
      return undefined;
    });
    await store.refresh(DB_SCOPE, { sections: [...GOVERNED_INVOCATION_PHASE_ONE_SECTIONS] });
    const readable = () => canReadResource({ marking: store.snapshot().resourceMarkings[0]!, viewer: { workspaceId: viewerWorkspace }, grants: store.snapshot().resourceShareGrants, now: new Date(DB_NOW) });
    expect(readable()).toBe(true);
    afterPhaseOne = true;
    await hydrateGovernedInvocationPhaseTwo(store, DB_SCOPE, { tool, policyDecision: "allow" });
    expect(readable()).toBe(false);
  });

  it.each(["granted", "expired"])("reads an approval %s between phases before validating it", async (state) => {
    const approvalId = "10000000-0000-4000-8000-000000000050";
    let afterPhaseOne = false;
    const { store } = createBudgetStore((request) => request.table === "approval_requests" ? { body: [{
      id: approvalId, workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId, actor_id: actorId,
      tool_name: tool.name, risk: "read", status: afterPhaseOne ? "approved" : "pending", reason: "fixture",
      requested_at: DB_NOW, expires_at: state === "expired" ? "2026-09-27T00:00:00Z" : "2026-09-29T00:00:00Z"
    }] } : undefined);
    await store.refresh(DB_SCOPE, { sections: [...GOVERNED_INVOCATION_PHASE_ONE_SECTIONS, "approvals"] });
    afterPhaseOne = true;
    await hydrateGovernedInvocationPhaseTwo(store, DB_SCOPE, { tool, policyDecision: "needs_approval", approvalId });
    expect(validateApprovalForTool({ dataset: store.snapshot(), ...DB_SCOPE, actorId, tool, approvalId, inputHash: "fixture-hash" }).valid).toBe(state === "granted");
  });

  it("measures a real governed invocation including its durable refusal receipts", async () => {
    // An inactive direct provider route exercises policy, phase two and receipt persistence
    // without opening a provider socket. The DB-J recorder owns every PostgREST count.
    const rpcBodies: Record<string, unknown>[] = [];
    const warRoomBodies: Record<string, unknown>[] = [];
    let receiptSequence = 0;
    let previousReceiptHash: string | null = null;
    const recorder = createDbRequestRecorder((request) => {
      if (request.table === "agent_identities") return { body: [actor] };
      if (request.table === "tool_catalog_entries") return { body: [{
        id: "10000000-0000-4000-8000-000000000060", workspace_id: DB_SCOPE.workspaceId,
        project_id: DB_SCOPE.projectId, scope: "project", name: tool.name, namespace: "fixture",
        provider: "mcp", risk: "read", requires_approval: false, status: "active",
        executor_backend: "direct", allowed_surfaces: ["codex"], input_schema: { type: "object" }, metadata: {}
      }] };
      if (request.method === "POST" && ["workflow_live_items", "tool_invocation_attempts"].includes(request.table)) return { body: [] };
      if (request.method === "POST" && request.table === "war_room_events") return { body: [{ ...warRoomBodies.shift(), sequence: 1 }] };
      if (request.table === "rpc/append_tool_call_receipt_atomic") {
        const body = rpcBodies.shift();
        if (!body) throw new Error("missing fixture receipt RPC input");
        const row = Object.fromEntries(Object.entries(body).filter(([key]) => key !== "p_receipt_hash_fields").map(([key, value]) => [key.replace(/^p_/, ""), value]));
        row.sequence = ++receiptSequence;
        row.previous_receipt_hash = previousReceiptHash;
        row.receipt_hash = recomputeReceiptHash(mapReceiptRow(row)).receiptHash;
        previousReceiptHash = String(row.receipt_hash);
        return { body: row };
      }
      return undefined;
    });
    const client = createClient(DB_FIXTURE_URL, DB_FIXTURE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.url.includes("/rpc/append_tool_call_receipt_atomic")) rpcBodies.push(await request.clone().json());
        if (request.method === "POST" && new URL(request.url).pathname.endsWith("/war_room_events")) warRoomBodies.push(await request.clone().json());
        return recorder.fetch(request);
      } }
    });
    const store = new SupabaseHubStore(createEmptyDataset(), { url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY, client });
    await store.refresh(DB_SCOPE, cliDispatchHydrationOptions("invoke-tool"));
    const result = await invokeToolThroughHub({ store, ...DB_SCOPE, actorId, surface: "codex", toolName: tool.name, toolInput: {}, enrichment: false });
    await store.flush();
    reportDbBaseline("governed invoke with durable refusal", recorder.requests);
    expect(result.decision).toBe("blocked");
    expect(result.reason).toBe("direct execution is not enabled in this Serai build.");
    expect(recorder.requests.filter((r) => r.table === "rpc/append_tool_call_receipt_atomic")).toHaveLength(2);
    expect(recorder.requests.filter((r) => r.table === "agent_registrations")).toHaveLength(1);
    expect(recorder.requests.length).toBeLessThanOrEqual(91);
  });

  it("measures the unchanged session-start diet", async () => {
    const { store, requests } = createBudgetStore();
    await store.refresh(DB_SCOPE, cliDispatchHydrationOptions("session-start"));
    expect(requests.filter((r) => r.table === "scratchpad_notes")).toHaveLength(1);
    reportDbBaseline("session-start diet", requests);
  });
});
