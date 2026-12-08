import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDemoDataset,
  InMemoryHubStore,
  resolveToolForScope,
  SqliteHubStore,
  type HubDataset,
  type ToolCatalogEntry
} from "@serai/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  findHarnessCatalogSnapshotTool,
  HARNESS_CATALOG_SNAPSHOT_SCHEMA_VERSION,
  harnessCatalogSnapshotPath,
  readHarnessCatalogSnapshot,
  writeHarnessCatalogSnapshot
} from "../src/harness-catalog-snapshot.js";
import { parseHarnessHookPayload } from "../src/harness-hook.js";
import { resolveHarnessHookOutput, type HookStore } from "../src/harness-hook-core.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
} as const;

const FLAGS = {
  surface: "codex",
  workspace: SCOPE.workspaceId,
  project: SCOPE.projectId,
  actor: SCOPE.actorId,
  enforcement: "advisory"
} as const;

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixtureCache(): { root: string; cacheDir: string } {
  const root = mkdtempSync(join(tmpdir(), "serai-outage-catalog-"));
  roots.push(root);
  return { root, cacheDir: join(root, "cache") };
}

function externalTool(dataset: HubDataset, name = "custom.sync"): ToolCatalogEntry {
  const template = dataset.tools.find((tool) => tool.workspaceId === SCOPE.workspaceId && tool.projectId === SCOPE.projectId);
  if (!template) throw new Error("demo catalog tool fixture missing");
  return {
    ...template,
    id: `tool_${name.replace(/[^a-z0-9]/gi, "_")}`,
    name,
    namespace: "custom",
    providerToolSlug: name.split(".").at(-1),
    riskLevel: "external",
    requiresApproval: true,
    inputSchema: { type: "object", properties: {} }
  };
}

async function pretool(input: {
  store: HookStore;
  cacheDir: string;
  toolName: string;
  sessionId?: string;
  hydrated: boolean;
  enforcement?: "advisory" | "binding";
}) {
  return resolveHarnessHookOutput(input.store, {
    command: "hook-pretool",
    surface: "codex",
    scope: { ...SCOPE, hydrated: input.hydrated },
    payload: parseHarnessHookPayload(JSON.stringify({
      ...(input.sessionId ? { session_id: input.sessionId } : {}),
      tool_name: input.toolName,
      tool_input: {}
    })),
    flags: { ...FLAGS, enforcement: input.enforcement ?? "advisory" },
    catalogSnapshotCacheDir: input.cacheDir
  });
}

describe("harness offline catalog snapshot", () => {
  it("writes a mode-0600 scoped projection, reads aliases, and expires by TTL", () => {
    const { cacheDir } = fixtureCache();
    const dataset = createDemoDataset();
    const tool = externalTool(dataset);
    const writtenAt = new Date("2026-08-21T12:00:00.000Z");

    const snapshot = writeHarnessCatalogSnapshot(cacheDir, {
      ...SCOPE,
      tools: [tool],
      now: writtenAt
    });

    expect(statSync(harnessCatalogSnapshotPath(cacheDir)).mode & 0o777).toBe(0o600);
    expect(snapshot.tools[0]).toMatchObject({
      canonicalName: "custom.sync",
      riskLevel: "external",
      requiresApproval: true,
      external: true,
      destructive: false
    });
    const hit = readHarnessCatalogSnapshot(cacheDir, SCOPE, {
      now: new Date(writtenAt.getTime() + 900),
      ttlMs: 1_000
    });
    expect(hit.status).toBe("hit");
    if (hit.status !== "hit") throw new Error("expected snapshot hit");
    expect(findHarnessCatalogSnapshotTool(hit.snapshot, "mcp__custom__sync")?.canonicalName).toBe("custom.sync");

    expect(readHarnessCatalogSnapshot(cacheDir, SCOPE, {
      now: new Date(writtenAt.getTime() + 1_001),
      ttlMs: 1_000
    })).toEqual({ status: "expired", ageMs: 1_001 });
    expect(readHarnessCatalogSnapshot(cacheDir, {
      workspaceId: "ws_other",
      projectId: SCOPE.projectId
    })).toEqual({ status: "scope-mismatch" });
  });

  it("rejects malformed snapshots instead of treating them as catalog authority", () => {
    const { cacheDir } = fixtureCache();
    mkdirSync(join(cacheDir, "harness"), { recursive: true });
    writeFileSync(harnessCatalogSnapshotPath(cacheDir), JSON.stringify({
      schemaVersion: HARNESS_CATALOG_SNAPSHOT_SCHEMA_VERSION,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      writtenAt: new Date().toISOString(),
      tools: [{
        canonicalName: "custom.sync",
        riskLevel: "read",
        requiresApproval: false,
        external: true,
        destructive: false,
        aliases: ["custom.sync"]
      }]
    }));

    expect(readHarnessCatalogSnapshot(cacheDir, SCOPE)).toEqual({ status: "invalid" });
  });

  it("preserves live exact/provider lookup and catalog-order alias collision semantics", () => {
    const exactFixture = fixtureCache();
    const exactDataset = createDemoDataset();
    const compactAliasRead = {
      ...externalTool(exactDataset, "custom-sync"),
      id: "tool_compact_alias_read",
      providerToolSlug: "local_read",
      riskLevel: "read" as const,
      requiresApproval: false
    };
    const providerExactExternal = {
      ...externalTool(exactDataset, "zzz.external"),
      id: "tool_provider_exact_external",
      providerToolSlug: "custom.sync"
    };
    exactDataset.tools.push(compactAliasRead, providerExactExternal);

    expect(resolveToolForScope(exactDataset, SCOPE.workspaceId, SCOPE.projectId, "custom.sync")?.id)
      .toBe(providerExactExternal.id);
    const exactSnapshot = writeHarnessCatalogSnapshot(exactFixture.cacheDir, {
      ...SCOPE,
      tools: [compactAliasRead, providerExactExternal]
    });
    expect(findHarnessCatalogSnapshotTool(exactSnapshot, "custom.sync")?.toolId)
      .toBe(providerExactExternal.id);

    const orderFixture = fixtureCache();
    const aliasFirstExternal = {
      ...externalTool(exactDataset, "zeta.external"),
      id: "tool_alias_first_external",
      providerToolSlug: "shared-sync"
    };
    const aliasSecondRead = {
      ...externalTool(exactDataset, "alpha.read"),
      id: "tool_alias_second_read",
      providerToolSlug: "shared_sync",
      riskLevel: "read" as const,
      requiresApproval: false
    };
    const orderDataset = createDemoDataset();
    orderDataset.tools.push(aliasFirstExternal, aliasSecondRead);
    expect(resolveToolForScope(orderDataset, SCOPE.workspaceId, SCOPE.projectId, "shared.sync")?.id)
      .toBe(aliasFirstExternal.id);
    const orderSnapshot = writeHarnessCatalogSnapshot(orderFixture.cacheDir, {
      ...SCOPE,
      tools: [aliasFirstExternal, aliasSecondRead]
    });
    expect(findHarnessCatalogSnapshotTool(orderSnapshot, "shared.sync")?.toolId)
      .toBe(aliasFirstExternal.id);
  });

  it("orders outage classification live, then snapshot, then the unchanged heuristic", async () => {
    const liveFixture = fixtureCache();
    const liveDataset = createDemoDataset();
    const liveTool = externalTool(liveDataset);
    liveDataset.tools.push(liveTool);
    const oldLiveSnapshot = writeHarnessCatalogSnapshot(liveFixture.cacheDir, {
      ...SCOPE,
      tools: [{ ...liveTool, riskLevel: "read", requiresApproval: false }],
      now: new Date(Date.now() - 60_000)
    });
    const liveStore = new InMemoryHubStore(liveDataset) as HookStore;
    liveStore.refresh = async () => undefined;
    const liveRefreshStartedAt = Date.now();
    const live = await pretool({
      store: liveStore,
      cacheDir: liveFixture.cacheDir,
      toolName: liveTool.name,
      sessionId: "sess_live_wins",
      hydrated: false
    });
    expect(live.exitCode).toBe(0);
    const liveReceipt = liveStore.snapshot().receipts.filter((receipt) => receipt.toolName === liveTool.name).at(-1);
    expect(liveReceipt?.metadata).toMatchObject({
      harnessDecisionCategory: "advisory-allow",
      recommendedCategory: "governed-needs-approval"
    });
    expect(liveReceipt?.metadata?.outageClassificationSource).toBeUndefined();
    const refreshedLiveSnapshot = readHarnessCatalogSnapshot(liveFixture.cacheDir, SCOPE);
    expect(refreshedLiveSnapshot.status).toBe("hit");
    if (refreshedLiveSnapshot.status !== "hit") throw new Error("expected refreshed live snapshot");
    expect(refreshedLiveSnapshot.snapshot.writtenAt).not.toBe(oldLiveSnapshot.writtenAt);
    expect(Date.parse(refreshedLiveSnapshot.snapshot.writtenAt)).toBeGreaterThanOrEqual(liveRefreshStartedAt);
    expect(findHarnessCatalogSnapshotTool(refreshedLiveSnapshot.snapshot, liveTool.name)).toMatchObject({
      toolId: liveTool.id,
      riskLevel: "external"
    });

    const snapshotFixture = fixtureCache();
    writeHarnessCatalogSnapshot(snapshotFixture.cacheDir, {
      ...SCOPE,
      tools: [liveTool],
      now: new Date(Date.now() - 2 * 60_000)
    });
    const outageSnapshotBefore = readFileSync(harnessCatalogSnapshotPath(snapshotFixture.cacheDir), "utf8");
    const snapshotStore = new InMemoryHubStore(createDemoDataset()) as HookStore;
    snapshotStore.refresh = async () => { throw new Error("synthetic hub outage"); };
    const snapshot = await pretool({
      store: snapshotStore,
      cacheDir: snapshotFixture.cacheDir,
      toolName: liveTool.name,
      sessionId: "sess_snapshot_wins",
      hydrated: false
    });
    expect(snapshot.exitCode).toBe(0);
    expect(snapshot.stderr).toMatch(/using catalog snapshot age 2m/i);
    const snapshotReceipt = snapshotStore.snapshot().receipts.filter((receipt) => receipt.toolName === liveTool.name).at(-1);
    expect(snapshotReceipt?.metadata).toMatchObject({
      outageAdvisoryAllow: true,
      outageClassificationSource: "snapshot",
      offlineCatalogRiskLevel: "external"
    });
    expect(readFileSync(harnessCatalogSnapshotPath(snapshotFixture.cacheDir), "utf8"))
      .toBe(outageSnapshotBefore);

    const mirrorFixture = fixtureCache();
    writeHarnessCatalogSnapshot(mirrorFixture.cacheDir, {
      ...SCOPE,
      tools: [{ ...liveTool, riskLevel: "read", requiresApproval: false }],
      now: new Date(Date.now() - 3 * 60_000)
    });
    const mirrorSnapshotBefore = readFileSync(harnessCatalogSnapshotPath(mirrorFixture.cacheDir), "utf8");
    const mirrorDataset = createDemoDataset();
    mirrorDataset.tools.push(liveTool);
    const mirrorStore = new InMemoryHubStore(mirrorDataset) as HookStore;
    Object.defineProperty(mirrorStore, "capabilities", {
      value: { ...mirrorStore.capabilities, backendKind: "mirror" }
    });
    const mirror = await pretool({
      store: mirrorStore,
      cacheDir: mirrorFixture.cacheDir,
      toolName: liveTool.name,
      sessionId: "sess_mirror_no_refresh",
      hydrated: true
    });
    expect(mirror.exitCode).toBe(0);
    expect(readFileSync(harnessCatalogSnapshotPath(mirrorFixture.cacheDir), "utf8"))
      .toBe(mirrorSnapshotBefore);

    const heuristicFixture = fixtureCache();
    const heuristicStore = new InMemoryHubStore(createDemoDataset()) as HookStore;
    heuristicStore.refresh = async () => { throw new Error("synthetic hub outage"); };
    const heuristic = await pretool({
      store: heuristicStore,
      cacheDir: heuristicFixture.cacheDir,
      toolName: "custom.sync",
      sessionId: "sess_heuristic_fallback",
      hydrated: false
    });
    expect(heuristic.exitCode).toBe(0);
    const heuristicReceipt = heuristicStore.snapshot().receipts.filter((receipt) => receipt.toolName === "custom.sync").at(-1);
    expect(heuristicReceipt?.metadata).toMatchObject({
      outageAdvisoryAllow: true,
      outageClassificationSource: "heuristic",
      offlineCatalogSnapshotStatus: "miss"
    });

    const expiredFixture = fixtureCache();
    writeHarnessCatalogSnapshot(expiredFixture.cacheDir, {
      ...SCOPE,
      tools: [liveTool],
      now: new Date(Date.now() - 25 * 60 * 60_000)
    });
    const expiredStore = new InMemoryHubStore(createDemoDataset()) as HookStore;
    expiredStore.refresh = async () => { throw new Error("synthetic hub outage"); };
    const expired = await pretool({
      store: expiredStore,
      cacheDir: expiredFixture.cacheDir,
      toolName: liveTool.name,
      sessionId: "sess_expired_fallback",
      hydrated: false
    });
    expect(expired.exitCode).toBe(0);
    expect(expired.stderr).toMatch(/snapshot expired at age 25h; opacity heuristic used/i);
    const expiredReceipt = expiredStore.snapshot().receipts.filter((receipt) => receipt.toolName === liveTool.name).at(-1);
    expect(expiredReceipt?.metadata).toMatchObject({
      outageClassificationSource: "heuristic",
      offlineCatalogSnapshotStatus: "expired"
    });

    const bindingFixture = fixtureCache();
    const bindingStore = new InMemoryHubStore(createDemoDataset()) as HookStore;
    bindingStore.refresh = async () => { throw new Error("synthetic hub outage"); };
    const binding = await pretool({
      store: bindingStore,
      cacheDir: bindingFixture.cacheDir,
      toolName: "custom.sync",
      sessionId: "sess_binding_fail_closed",
      hydrated: false,
      enforcement: "binding"
    });
    expect(binding.exitCode).toBe(2);
    expect(binding.stderr).toMatch(/hub unreachable/i);
  });
});

describe("outage advisory-allow recovery reconciliation", () => {
  it("reconciles sessionless advisory outage debt exactly once", async () => {
    const { cacheDir } = fixtureCache();
    const dataset = createDemoDataset();
    const tool = externalTool(dataset, "custom.sessionless_sync");
    dataset.tools.push(tool);
    const store = new InMemoryHubStore(dataset) as HookStore;
    store.refresh = async () => { throw new Error("synthetic hub outage"); };

    const outage = await pretool({
      store,
      cacheDir,
      toolName: tool.name,
      hydrated: false
    });
    expect(outage.exitCode).toBe(0);
    const original = store.snapshot().receipts.find((receipt) =>
      receipt.toolName === tool.name && receipt.metadata?.outageAdvisoryAllow === true
    );
    expect(original?.sessionId).toBeUndefined();
    if (!original) throw new Error("sessionless outage advisory receipt missing");

    store.refresh = async () => undefined;
    const recovery = await pretool({
      store,
      cacheDir,
      toolName: "Read",
      hydrated: false
    });
    expect(recovery.exitCode).toBe(0);
    expect(recovery.stderr ?? "").toContain("OUTAGE AUDIT DEBT");

    const reconciliations = store.snapshot().receipts.filter((receipt) =>
      receipt.metadata?.outageReconciliationForReceiptId === original.id
    );
    expect(reconciliations).toHaveLength(1);
    expect(reconciliations[0]).toMatchObject({
      toolName: "hub_reconcile_outage_advisory_allow",
      status: "executed",
      idempotencyKey: `harness:outage-reconciliation:${original.id}`,
      metadata: {
        retroFlagged: true,
        catalogMatched: true,
        catalogToolName: tool.name,
        catalogRiskLevel: "external"
      }
    });
    expect(reconciliations[0]?.sessionId).toBeUndefined();
    expect(reconciliations[0]?.metadata).not.toHaveProperty("outageOriginalSessionId");
    expect(reconciliations[0]?.metadata).not.toHaveProperty("outageRecoveredInSessionId");

    const replay = await pretool({
      store,
      cacheDir,
      toolName: "Read",
      hydrated: true
    });
    expect(replay.stderr ?? "").not.toContain("OUTAGE AUDIT DEBT");
    expect(store.snapshot().receipts.filter((receipt) =>
      receipt.metadata?.outageReconciliationForReceiptId === original.id
    )).toHaveLength(1);
  });

  it("appends an immutable retro-flag receipt and surfaces live-catalog debt once", async () => {
    const { cacheDir } = fixtureCache();
    const dataset = createDemoDataset();
    const tool = externalTool(dataset);
    dataset.tools.push(tool);
    const store = new InMemoryHubStore(dataset) as HookStore;
    store.refresh = async () => { throw new Error("synthetic hub outage"); };

    const outage = await pretool({
      store,
      cacheDir,
      toolName: tool.name,
      sessionId: "sess_outage_prior",
      hydrated: false
    });
    expect(outage.exitCode).toBe(0);
    const original = store.snapshot().receipts.filter((receipt) => receipt.toolName === tool.name).at(-1);
    expect(original).toMatchObject({
      status: "planned",
      metadata: {
        outageAdvisoryAllow: true,
        outageClassificationSource: "heuristic"
      }
    });
    if (!original) throw new Error("outage advisory receipt missing");
    const originalHash = original.receiptHash;

    store.refresh = async () => undefined;
    const recovery = await pretool({
      store,
      cacheDir,
      toolName: "Read",
      sessionId: "sess_reconcile",
      hydrated: false
    });
    expect(recovery.exitCode).toBe(0);
    expect(recovery.stderr).toContain("OUTAGE AUDIT DEBT");
    expect(recovery.stderr).toContain(`${tool.name} (external)`);
    expect(recovery.stderr).toContain(original.id);

    const reconciliation = store.snapshot().receipts.find((receipt) =>
      receipt.metadata?.outageReconciliationForReceiptId === original.id
    );
    expect(reconciliation).toMatchObject({
      toolName: "hub_reconcile_outage_advisory_allow",
      sessionId: "sess_outage_prior",
      status: "executed",
      idempotencyKey: `harness:outage-reconciliation:${original.id}`,
      metadata: {
        retroFlagged: true,
        catalogMatched: true,
        catalogToolName: tool.name,
        catalogRiskLevel: "external",
        outageOriginalSessionId: "sess_outage_prior",
        outageRecoveredInSessionId: "sess_reconcile"
      }
    });
    expect(store.snapshot().receipts.find((receipt) => receipt.id === original.id)?.receiptHash).toBe(originalHash);

    const secondRecovery = await pretool({
      store,
      cacheDir,
      toolName: "Read",
      sessionId: "sess_reconcile",
      hydrated: true
    });
    expect(secondRecovery.stderr ?? "").not.toContain("OUTAGE AUDIT DEBT");
    expect(store.snapshot().receipts.filter((receipt) =>
      receipt.metadata?.outageReconciliationForReceiptId === original.id
    )).toHaveLength(1);
  });

  it("deduplicates concurrent first-recovery hooks at the durable receipt boundary", async () => {
    const { root, cacheDir } = fixtureCache();
    const databasePath = join(root, "recovery.sqlite");
    const seed = createDemoDataset();
    const tool = externalTool(seed);
    seed.tools.push(tool);
    const outageStore = new SqliteHubStore(seed, databasePath) as SqliteHubStore & HookStore;
    outageStore.refresh = async () => { throw new Error("synthetic hub outage"); };
    const outage = await pretool({
      store: outageStore,
      cacheDir,
      toolName: tool.name,
      sessionId: "sess_concurrent_outage",
      hydrated: false
    });
    expect(outage.exitCode).toBe(0);
    const original = outageStore.snapshot().receipts.find((receipt) =>
      receipt.toolName === tool.name && receipt.metadata?.outageAdvisoryAllow === true
    );
    if (!original) throw new Error("concurrent outage debt receipt missing");
    outageStore.close();

    const left = new SqliteHubStore(seed, databasePath) as SqliteHubStore & HookStore;
    const right = new SqliteHubStore(seed, databasePath) as SqliteHubStore & HookStore;
    try {
      const recoveries = await Promise.all([
        pretool({
          store: left,
          cacheDir,
          toolName: "Read",
          sessionId: "sess_recovery_left",
          hydrated: true
        }),
        pretool({
          store: right,
          cacheDir,
          toolName: "Read",
          sessionId: "sess_recovery_right",
          hydrated: true
        })
      ]);
      expect(recoveries.filter((result) => result.stderr?.includes("OUTAGE AUDIT DEBT")))
        .toHaveLength(1);
    } finally {
      left.close();
      right.close();
    }

    const verified = new SqliteHubStore(seed, databasePath);
    try {
      const reconciliations = verified.snapshot().receipts.filter((receipt) =>
        receipt.metadata?.outageReconciliationForReceiptId === original.id
      );
      expect(reconciliations).toHaveLength(1);
      expect(reconciliations[0]).toMatchObject({
        sessionId: "sess_concurrent_outage",
        idempotencyKey: `harness:outage-reconciliation:${original.id}`,
        metadata: {
          retroFlagged: true,
          catalogMatched: true
        }
      });
    } finally {
      verified.close();
    }
  });
});
