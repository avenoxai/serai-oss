import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendOutboxRecord, createDemoDataset, createEmptyDataset, createReceipt, InMemoryHubStore,
  loadMirrorSnapshot, readSyncState, outboxPendingDepth, persistMirrorSnapshot, upsertSyncScope,
  SUPABASE_REFRESH_SECTIONS_BY_TABLE, type SupabaseRefreshSectionName
} from "@serai/core";
import {
  boundedMirrorRefreshSections, createSyncDaemonController, runSyncCycleForScopes, runSyncDaemon, syncDaemonCadences,
  SYNC_DAEMON_BROADCAST_TABLES, SYNC_DAEMON_POLL_SECTIONS,
  type RealtimeClientLike, type SyncDaemonController, type SyncDaemonStore,
  type SyncDaemonCycleOptions
} from "../src/sync-daemon.js";

import { syncScopeRegistryPath } from "../src/agent-config.js";

let home: string;
let signals: { SIGINT: Set<NodeJS.SignalsListener>; SIGTERM: Set<NodeJS.SignalsListener> };
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-28T00:00:00Z"));
  home = mkdtempSync(join(tmpdir(), "daemon-recovery-"));
  signals = { SIGINT: new Set(process.listeners("SIGINT")), SIGTERM: new Set(process.listeners("SIGTERM")) };
});
afterEach(() => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    for (const listener of process.listeners(signal)) {
      if (!signals[signal].has(listener)) {
        if (signal === "SIGINT") listener(signal);
        process.removeListener(signal, listener);
      }
    }
  }
  vi.clearAllTimers();
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true });
});

class Store extends InMemoryHubStore {
  refresh = vi.fn(async (_input?: { workspaceId?: string; projectId?: string },
    _options?: { sections?: SupabaseRefreshSectionName[] }) => {});
  flush = vi.fn(async (_options?: { signal?: AbortSignal }): Promise<unknown> => ({}));
  constructor() { super(createEmptyDataset(), { clone: false }); }
}

async function start(input: { subscribed?: boolean; asyncSubscribe?: boolean; work?: () => Promise<void>; fail?: () => boolean; pushed?: boolean; removeThrows?: boolean; subscribeStatus?: () => string | undefined } = {}) {
  let status!: (value: string) => void;
  let broadcast!: (message: { payload?: unknown }) => void;
  const calls: Array<{ sections?: readonly SupabaseRefreshSectionName[]; skip?: boolean }> = [];
  const channel = {
    on(_type: "broadcast", _filter: { event: string }, handler: typeof broadcast) { broadcast = handler; return channel; },
    subscribe(handler?: typeof status) { status = handler!; if (input.subscribeStatus) { const value = input.subscribeStatus(); if (value) status(value); } else if (input.subscribed !== false) { if (input.asyncSubscribe) setTimeout(() => status("SUBSCRIBED"), 10); else status("SUBSCRIBED"); } return channel; }
  };
  const createChannel = vi.fn(() => channel);
  const realtimeClient: RealtimeClientLike = { channel: createChannel, removeChannel: () => { if (input.removeThrows) throw new Error("closed socket"); } };
  let active = 0;
  let maxActive = 0;
  const controller: SyncDaemonController = {
    acquire: () => true, release: () => {}, heartbeat: () => "written", workspaceIds: () => ["ws_test"],
    outboxEmpty: () => true,
    async cycle(sections, options: SyncDaemonCycleOptions = {}) {
      calls.push({ sections, skip: options.skipRefresh });
      maxActive = Math.max(maxActive, ++active);
      await input.work?.();
      --active;
      return { scopes: 1, idleExit: false, takenOver: false, pushedTables: input.pushed ? ["memories"] : [], refreshFailed: input.fail?.() };
    }
  };
  const done = runSyncDaemon({ homeDir: home, store: new Store(), realtimeClient,
    createController: () => controller, skillWatch: false, ttlMs: 1_000,
    reconcileIntervalMs: 10_000, heartbeatIntervalMs: 100_000, buildStamp: () => undefined });
  await vi.advanceTimersByTimeAsync(1);
  return { calls, createChannel, status: (value: string) => status(value), emit: (payload: unknown) => broadcast({ payload }), done, maxActive: () => maxActive };
}

function scope(name = "scope") { return { cacheDir: join(home, name), workspaceId: "ws_test" }; }
function queue(cacheDir: string, count: number) {
  for (let i = 0; i < count; i++) appendOutboxRecord(cacheDir, "appendReceipt", [createReceipt({
    workspaceId: "ws_test", actorId: "agent_test", toolName: "recovery.test", riskLevel: "read", status: "planned", input: { i }
  })]);
}

describe("daemon recovery cadence", () => {
  it("defers suppressed echo sections and publishes the foreign receipt by the next TTL", async () => {
    const s = scope();
    queue(s.cacheDir, 1);
    upsertSyncScope(syncScopeRegistryPath(home), s);
    let broadcast!: (message: { payload?: unknown }) => void;
    const channel = {
      on(_type: "broadcast", _filter: { event: string }, handler: typeof broadcast) { broadcast = handler; return channel; },
      subscribe(handler?: (status: string) => void) { handler?.("SUBSCRIBED"); return channel; }
    };
    const store = new Store();
    let cloudReceipts = [...store.snapshot().receipts];
    store.flush.mockImplementation(async () => {
      cloudReceipts = [...store.snapshot().receipts];
      return { writtenTables: ["tool_call_receipts"] };
    });
    store.refresh.mockImplementation(async () => { store.snapshot().receipts = [...cloudReceipts]; });
    void runSyncDaemon({ homeDir: home, store, demoMode: true, skillWatch: false,
      realtimeClient: { channel: () => channel, removeChannel: () => {} }, buildStamp: () => undefined });
    await vi.advanceTimersByTimeAsync(1);
    expect(outboxPendingDepth(s.cacheDir)).toBe(0);
    expect(store.flush).toHaveBeenCalledTimes(1);
    expect(store.refresh).toHaveBeenCalledTimes(1);
    // Another client commits AFTER this daemon's seed read and own flush completed.
    const foreign = createReceipt({ workspaceId: s.workspaceId, actorId: "agent_foreign",
      toolName: "foreign.write", riskLevel: "read", status: "planned", input: {} });
    cloudReceipts.push(foreign);
    expect(loadMirrorSnapshot(s.cacheDir)!.dataset.receipts.some((row) => row.id === foreign.id)).toBe(false);
    // Both messages have the exact originless envelope produced by the statement trigger.
    broadcast({ payload: { table: "tool_call_receipts", op: "INSERT", id: null, workspace_id: s.workspaceId } });
    broadcast({ payload: { table: "tool_call_receipts", op: "INSERT", id: null, workspace_id: s.workspaceId } });
    await vi.advanceTimersByTimeAsync(601);
    expect(store.refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000 - 601);
    expect(store.refresh).toHaveBeenCalledTimes(2);
    expect(store.refresh.mock.calls[1]?.[1]?.sections).toContain("receipts");
    expect(loadMirrorSnapshot(s.cacheDir)!.dataset.receipts.some((row) => row.id === foreign.id)).toBe(true);
  });

  it("pushes/polls on healthy TTL ticks without a full read before reconciliation is due", async () => {
    const h = await start();
    await vi.advanceTimersByTimeAsync(8_001);
    expect(h.calls.length).toBeGreaterThan(5);
    expect(h.calls.filter((call) => call.sections === undefined)).toHaveLength(1); // seed only
    expect(h.calls.slice(1).every((call) => call.sections?.includes("skillUsage"))).toBe(true);
    await vi.advanceTimersByTimeAsync(2_001);
    expect(h.calls.filter((call) => call.sections === undefined)).toHaveLength(2);
  });
  it("has one work interval and a due full replaces its poll even after clock jitter", async () => {
    const intervals = vi.spyOn(globalThis, "setInterval");
    const h = await start();
    expect(intervals.mock.calls.map(([, ms]) => ms).sort((a, b) => Number(a) - Number(b)))
      .toEqual([1_000, 100_000]); // work + independent heartbeat only
    // Node can dispatch a tick late; elapsed wall time must not arm a separate full cycle.
    vi.setSystemTime(Date.now() + 10_123);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]?.sections).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.calls).toHaveLength(3);
    expect(h.calls[2]?.sections).toEqual(SYNC_DAEMON_POLL_SECTIONS);
    intervals.mockRestore();
  });
  it("counts an asynchronously confirmed startup subscription as covered by the seed", async () => {
    const h = await start({ asyncSubscribe: true });
    await vi.advanceTimersByTimeAsync(20);
    expect(h.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(h.calls.filter((call) => call.sections === undefined)).toHaveLength(1);
  });
  it.each(["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"])("recreates %s channels and reconciles a gap on the TTL without creating an extra cycle", async (status) => {
    const h = await start(); h.status(status);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]?.sections).toBeUndefined();
    h.status("SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls).toHaveLength(2);
    expect(h.calls.filter((call) => call.sections === undefined)).toHaveLength(2);
  });
  it("recreates a failed subscription even when removing the old socket throws", async () => {
    const h = await start({ removeThrows: true });
    expect(() => h.status("CLOSED")).not.toThrow();
    await vi.advanceTimersByTimeAsync(1_001);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]?.sections).toBeUndefined();
  });
  it("backs off repeated channel failures exponentially, caps retries, and resets on success", async () => {
    let status = "CHANNEL_ERROR";
    const h = await start({ subscribeStatus: () => status });
    const attempts = [h.createChannel.mock.calls.length];
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 120_000, 120_000]) {
      const before = h.createChannel.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1_000);
      expect(h.createChannel).toHaveBeenCalledTimes(before);
      await vi.advanceTimersByTimeAsync(1_000);
      attempts.push(h.createChannel.mock.calls.length);
    }
    expect(attempts).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));
    status = "SUBSCRIBED";
    await vi.advanceTimersByTimeAsync(120_000);
    h.status("CLOSED");
    const before = h.createChannel.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.createChannel).toHaveBeenCalledTimes(before + 1);
  });
  it("keeps nudges targeted after failures and retries full reconciliation only on its backed-off deadline", async () => {
    let fail = true;
    const h = await start({ fail: () => fail });
    h.emit({ table: "approval_requests" });
    await vi.advanceTimersByTimeAsync(601);
    expect(h.calls[1]?.sections).toEqual(["approvals"]);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(h.calls.filter((call) => call.sections === undefined)).toHaveLength(1);
    fail = false;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(h.calls.filter((call) => call.sections === undefined)).toHaveLength(2);
  });
  it("keeps an unconfirmed subscription on full TTL fallback", async () => {
    const h = await start({ subscribed: false });
    await vi.advanceTimersByTimeAsync(1_001);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]?.sections).toBeUndefined();
  });
  it("never loses a foreign invalidation during the former same-table self-echo window", async () => {
    const h = await start();
    h.emit({ table: "memories", op: "UPDATE", workspace_id: "ws_test", id: null });
    h.emit({ table: "memories", op: "UPDATE", workspace_id: "ws_test", id: null });
    await vi.advanceTimersByTimeAsync(601);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]?.sections).toEqual(["memory"]);
  });
  it("suppresses pulls for non-hydrated events while honoring a foreign hydrated event", async () => {
    const h = await start();
    h.emit({ table: "tool_invocation_attempts" });
    await vi.advanceTimersByTimeAsync(601);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]).toEqual({ sections: [], skip: true });
    h.emit({ table: "memories" });
    await vi.advanceTimersByTimeAsync(601);
    expect(h.calls.slice(1).some((call) => call.sections?.includes("memory"))).toBe(true);
  });
  it("does not stack slow cycles and retains a late invalidation", async () => {
    let release: (() => void) | undefined;
    let block = false;
    const h = await start({ work: () => block ? new Promise<void>((resolve) => { release = resolve; }) : Promise.resolve() });
    block = true;
    h.emit({ table: "memories" });
    await vi.advanceTimersByTimeAsync(601);
    h.emit({ table: "approval_requests" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.calls).toHaveLength(2);
    block = false; release!();
    await vi.advanceTimersByTimeAsync(2);
    expect(h.maxActive()).toBe(1);
    expect(h.calls[2]?.sections).toContain("approvals");
  });
  it("derives polling from every uncovered table, including partially broadcast facets", () => {
    const sql = readFileSync(new URL("../../../supabase/migrations/20260724120000_statement_level_sync_broadcast.sql", import.meta.url), "utf8");
    const list = sql.split("v_tables constant")[1]!.split("];")[0]!;
    const tables = [...list.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]!);
    expect([...SYNC_DAEMON_BROADCAST_TABLES].sort()).toEqual(tables.sort());
    const expected = boundedMirrorRefreshSections(["approvals", ...Object.entries(SUPABASE_REFRESH_SECTIONS_BY_TABLE)
      .filter(([table]) => !tables.includes(table)).flatMap(([, sections]) => [...sections])]);
    expect(new Set(SYNC_DAEMON_POLL_SECTIONS)).toEqual(new Set(expected));
    expect(SYNC_DAEMON_POLL_SECTIONS).toContain("retrieval");
    expect(SYNC_DAEMON_POLL_SECTIONS).toContain("approvals");
    expect(SYNC_DAEMON_POLL_SECTIONS).not.toContain("receipts");
    expect(SYNC_DAEMON_POLL_SECTIONS).not.toContain("skillForgeObservations");
  });
  it("validates and exposes independent environment controls", () => {
    expect(syncDaemonCadences({ SERAI_SYNC_DAEMON_PUSH_INTERVAL_MS: "30000", SERAI_SYNC_DAEMON_RECONCILE_INTERVAL_MS: "60000" }))
      .toEqual({ ttlMs: 30_000, reconcileIntervalMs: 60_000 });
    const warn = vi.fn();
    for (const value of ["0", "1", "-1", "Infinity", "oops", "2147483648", "999999999999999"]) {
      expect(syncDaemonCadences({ SERAI_SYNC_DAEMON_RECONCILE_INTERVAL_MS: value }, warn)).toEqual(syncDaemonCadences({}));
    }
    expect(warn).toHaveBeenCalledTimes(7);
    expect(syncDaemonCadences({ SERAI_SYNC_DAEMON_RECONCILE_INTERVAL_MS: "2147483647" }, warn).reconcileIntervalMs).toBe(2147483647);
  });
});

describe("bounded push and honest publication", () => {
  it.each([{ timeBudgetMs: 0 }, { maxRecordsPerCycle: 0 }])("preserves progress beyond an empty first scope with %j", async (drainBudget) => {
    const empty = scope("empty"); const queued = scope("queued");
    queue(queued.cacheDir, 150);
    const result = await runSyncCycleForScopes(new Store(), [empty, queued], undefined, undefined, undefined,
      { skipRefresh: true, drainBudget });
    expect(result.pushed).toBe(100);
    expect(outboxPendingDepth(queued.cacheDir)).toBe(50);
  });
  it("nudges only the current binding and uses full TTL reads for multiple bindings without retaining datasets", async () => {
    const store = new Store();
    const scopes = [scope("first"), { ...scope("second"), workspaceId: "ws_other" }];
    const receipts = scopes.map((s) => createReceipt({ workspaceId: s.workspaceId, actorId: "agent_test",
      toolName: "binding.seed", riskLevel: "read", status: "planned", input: {} }));
    store.refresh.mockImplementation(async (input, options) => {
      if (options?.sections?.includes("receipts")) store.snapshot().receipts = receipts.filter((r) => r.workspaceId === input?.workspaceId);
    });
    await runSyncCycleForScopes(store, scopes);
    const currentRows = store.snapshot().receipts;
    for (let nudge = 0; nudge < 3; nudge++) {
      const result = await runSyncCycleForScopes(store, scopes, undefined, undefined, ["memory"]);
      expect(result.results[0]?.refreshSkipped).toBe(true);
      expect(readSyncState(scopes[0]!.cacheDir).lastError).toBeUndefined();
      expect(result.errors).toEqual([]);
      for (const [i, s] of scopes.entries()) expect(loadMirrorSnapshot(s.cacheDir)!.dataset.receipts.map((r) => r.id)).toEqual([receipts[i]!.id]);
      expect(store.snapshot().receipts).toBe(currentRows);
    }
    expect(store.refresh).toHaveBeenCalledTimes(5); // two seeds + one read per nudge
    expect(store.refresh.mock.calls.slice(2).every(([input, options]) =>
      input?.workspaceId === scopes[1]!.workspaceId && options?.sections?.join() === "memory")).toBe(true);
    await runSyncCycleForScopes(store, scopes, undefined, undefined, SYNC_DAEMON_POLL_SECTIONS, { scheduledPoll: true });
    expect(store.refresh.mock.calls.slice(-2).every(([, options]) => options?.sections?.includes("workspace"))).toBe(true);
    expect(store.refresh.mock.calls.filter(([, options]) => options?.sections?.includes("workspace"))).toHaveLength(4);
  });
  it("does not report deferred bindings as failed and fully seeds a replacement binding on TTL", async () => {
    const store = new Store();
    const scopes = [scope("first"), { ...scope("second"), workspaceId: "ws_other" }];
    for (const s of scopes) upsertSyncScope(syncScopeRegistryPath(home), s);
    const controller = createSyncDaemonController({ store, registryPath: syncScopeRegistryPath(home),
      pidPath: join(home, "test.pid"), now: () => new Date(), log: () => {},
      scopeMaxAgeMs: 3_600_000, idleExitCycles: 2 });
    expect(controller.acquire()).toBe(true);
    try {
      await controller.cycle();
      expect((await controller.cycle(["memory"])).refreshFailed).toBe(false);
      expect(store.refresh).toHaveBeenCalledTimes(3);
      await controller.cycle(SYNC_DAEMON_POLL_SECTIONS, { scheduledPoll: true });
      expect(store.refresh.mock.calls.slice(-2).every(([, options]) => options?.sections?.includes("receipts"))).toBe(true);
      const replacement = { ...scope("replacement"), workspaceId: "ws_new" };
      await runSyncCycleForScopes(store, [replacement], undefined, undefined, SYNC_DAEMON_POLL_SECTIONS, { scheduledPoll: true });
      expect(store.refresh.mock.calls.at(-1)?.[1]?.sections).toContain("workspace");
    } finally { controller.release(); }
  });
  it("polls approvals and prevents a failed TTL from renewing stale approvals on later nudges", async () => {
    const s = scope(); const store = new Store();
    const approval = createDemoDataset().approvals[0]!;
    store.snapshot().approvals = [{ ...approval, workspaceId: s.workspaceId }];
    await runSyncCycleForScopes(store, [s]);
    store.refresh.mockImplementation(async (_input, options) => {
      if (options?.sections?.includes("approvals")) store.snapshot().approvals = [];
    });
    await vi.advanceTimersByTimeAsync(120_001);
    await runSyncCycleForScopes(store, [s], undefined, undefined, ["memory"]);
    expect(store.refresh.mock.calls.at(-1)?.[1]?.sections).toContain("approvals");
    expect(loadMirrorSnapshot(s.cacheDir)!.dataset.approvals).toEqual([]);
    expect(SYNC_DAEMON_POLL_SECTIONS).toContain("approvals");
  });
  it("retains unread closeout rows and prunes them on the next covering targeted poll", async () => {
    const s = scope(); const store = new Store();
    const receipt = createReceipt({ workspaceId: s.workspaceId, actorId: "agent_test", sessionId: "session_test",
      toolName: "closeout.work", riskLevel: "read", status: "executed", input: {} });
    appendOutboxRecord(s.cacheDir, "appendReceipt", [receipt]);
    store.refresh.mockImplementation(async () => { store.snapshot().receipts = []; });
    await runSyncCycleForScopes(store, [s], undefined, undefined, ["memory"]);
    const sidecar = () => JSON.parse(readFileSync(join(s.cacheDir, "closeout-session-rows.json"), "utf8")) as { entries: Array<{ row: { id: string } }> };
    expect(sidecar().entries.some((e) => e.row.id === receipt.id)).toBe(true);
    await runSyncCycleForScopes(store, [s], undefined, undefined, [...SYNC_DAEMON_POLL_SECTIONS, "receipts"]);
    expect(sidecar().entries.some((e) => e.row.id === receipt.id)).toBe(false);
  });
  it("carries warm omitted facets directly from the store, without parsing or retaining another dataset", async () => {
    const s = scope(); const store = new Store();
    const doc = { id: "doc_test", workspaceId: s.workspaceId, scope: "global" as const,
      sourceUri: "test://document", path: "test.md", title: "Retained document", mimeType: "text/markdown",
      kind: "markdown" as const, status: "active" as const, currentRevisionId: "rev_test", currentVersion: 1,
      contentHash: "test-hash", createdBy: "agent_test", updatedBy: "agent_test",
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    store.snapshot().documents = [doc];
    await runSyncCycleForScopes(store, [s]);
    await runSyncCycleForScopes(store, [s], undefined, undefined, ["memory"]);
    const liveRows = store.snapshot().documents;
    const previous = loadMirrorSnapshot(s.cacheDir)!;
    const originalAge = previous.staleFacets!.find(({ facet }) => facet === "documents")!.since;
    // An independent publication must not replace the current store's unread rows. The old cache
    // reparsed this generation and overwrote warm omitted facets from disk on the next nudge.
    previous.dataset.documents = [];
    await vi.advanceTimersByTimeAsync(10_000);
    persistMirrorSnapshot(s.cacheDir, previous.dataset, s);
    await runSyncCycleForScopes(store, [s], undefined, undefined, ["memory"]);
    expect(store.snapshot().documents).toBe(liveRows);
    expect(loadMirrorSnapshot(s.cacheDir)!.dataset.documents.map((row) => row.id)).toEqual([doc.id]);
    expect(loadMirrorSnapshot(s.cacheDir)!.staleFacets).toContainEqual({ facet: "documents", since: originalAge });
    // The bounded metadata cannot retain a dataset per cache directory, including pruned scopes.
    const source = readFileSync(new URL("../src/sync-daemon.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/retainedSnapshots|retainSnapshot|snapshotIdentity|loadPreviousSnapshot/);
  });

  it("caps the first round across scopes and retains every unprocessed and late write", async () => {
    const scopes = [scope("a"), scope("b"), scope("c")];
    for (const s of scopes) queue(s.cacheDir, 3);
    const store = new Store();
    const options = { skipRefresh: true, drainBudget: { sliceRecords: 2, maxRecordsPerCycle: 3 } };
    const first = await runSyncCycleForScopes(store, scopes, undefined, undefined, undefined, options);
    expect(first.pushed).toBe(3);
    expect(scopes.reduce((sum, s) => sum + outboxPendingDepth(s.cacheDir), 0)).toBe(6);
    queue(scopes[2]!.cacheDir, 1);
    let pushed = first.pushed;
    for (let i = 0; i < 3; i++) {
      const next = await runSyncCycleForScopes(store, scopes, undefined, undefined, undefined, options);
      expect(next.pushed).toBeLessThanOrEqual(3); pushed += next.pushed;
    }
    expect(pushed).toBe(10);
    expect(scopes.every((s) => outboxPendingDepth(s.cacheDir) === 0)).toBe(true);
  });
  it("allows a started slice to finish when only one millisecond of push budget remained", async () => {
    const s = scope(); queue(s.cacheDir, 3); const store = new Store();
    store.flush.mockImplementation(async () => { vi.setSystemTime(Date.now() + 1_999); return {}; });
    const result = await runSyncCycleForScopes(store, [s], undefined, undefined, undefined,
      { skipRefresh: true, drainBudget: { sliceRecords: 1, timeBudgetMs: 2_000 } });
    expect(result.pushed).toBe(2);
    expect(store.flush).toHaveBeenCalledTimes(2);
    expect(outboxPendingDepth(s.cacheDir)).toBe(1);
  });
  it("lets an in-flight flush finish past the scheduling budget, then starts no more slices", async () => {
    const s = scope(); queue(s.cacheDir, 2);
    const store = new Store(); let signal: AbortSignal | undefined;
    let finish!: () => void;
    store.flush.mockImplementation((options) => new Promise((resolve) => {
      signal = options!.signal;
      finish = () => resolve({});
    }));
    const cycle = runSyncCycleForScopes(store, [s], undefined, undefined, undefined,
      { skipRefresh: true, drainBudget: { sliceRecords: 1, timeBudgetMs: 50 } });
    await vi.advanceTimersByTimeAsync(89_000);
    expect(signal).toBeDefined();
    expect(signal!.aborted).toBe(false);
    expect(outboxPendingDepth(s.cacheDir)).toBe(2);
    finish();
    const result = await cycle;
    expect(result.pushed).toBe(1);
    expect(result.errors).toEqual([]);
    expect(outboxPendingDepth(s.cacheDir)).toBe(1);
    expect(store.flush).toHaveBeenCalledTimes(1);
  });
  it("does not renew untouched facet timestamps through targeted publications", async () => {
    const s = scope(); const store = new Store();
    // The untouched facets' age starts at this process's own full read. Since REFRESH-TIMEOUT-0925
    // F7 a store that never read a facet does not publish over a snapshot another writer published
    // (sync-daemon-targeted-refresh.test.ts pins that refusal).
    await runSyncCycleForScopes(store, [s]);
    const original = loadMirrorSnapshot(s.cacheDir)!.syncedAt;
    await vi.advanceTimersByTimeAsync(1_000);
    await runSyncCycleForScopes(store, [s], undefined, undefined, ["memory"]);
    const first = loadMirrorSnapshot(s.cacheDir)!;
    expect(first.staleFacets).toContainEqual({ facet: "receipts", since: original });
    expect(first.staleFacets?.some((entry) => entry.facet === "memory")).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await runSyncCycleForScopes(store, [s], undefined, undefined, ["memory"]);
    expect(loadMirrorSnapshot(s.cacheDir)!.staleFacets).toContainEqual({ facet: "receipts", since: original });
    await runSyncCycleForScopes(store, [s]);
    expect(loadMirrorSnapshot(s.cacheDir)!.staleFacets).toBeUndefined();
  });
});
