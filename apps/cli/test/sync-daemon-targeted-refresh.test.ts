import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendOutboxRecord,
  createDemoDataset,
  createEmptyDataset,
  createReceipt,
  InMemoryHubStore,
  loadMirrorSnapshot,
  persistMirrorSnapshot,
  readSyncState,
  writeSyncState,
  type SupabaseRefreshSectionName
} from "@serai/core";
import {
  runSyncCycleForScopes,
  SYNC_DAEMON_POLL_SECTIONS,
  runSyncDaemon,
  type RealtimeClientLike,
  type SyncDaemonController,
  type SyncDaemonCycleOptions,
  type SyncDaemonStore
} from "../src/sync-daemon.js";

class FakeSyncStore extends InMemoryHubStore {
  readonly refreshCalls: Array<{
    input: { workspaceId?: string; projectId?: string };
    sections?: SupabaseRefreshSectionName[];
  }> = [];
  flushCalls = 0;
  writtenTables: string[] = [];
  /** When set, every refresh fails with it (after being recorded). */
  refreshError: Error | undefined;

  constructor() {
    super(createEmptyDataset(), { clone: false });
  }

  async refresh(
    input: { workspaceId?: string; projectId?: string },
    options?: { sections?: SupabaseRefreshSectionName[] }
  ): Promise<void> {
    this.refreshCalls.push({ input, sections: options?.sections });
    if (this.refreshError) throw this.refreshError;
  }

  async flush(_options?: { signal?: AbortSignal }): Promise<{ writtenTables: string[] }> {
    this.flushCalls += 1;
    return { writtenTables: [...this.writtenTables] };
  }
}

interface CycleCall {
  refreshSections?: SupabaseRefreshSectionName[];
  skipRefresh: boolean;
}

interface DaemonHarness {
  cycleCalls: CycleCall[];
  emit(payload: unknown, workspaceId?: string): void;
  advance(ms: number): Promise<void>;
  setOutboxEmpty(value: boolean): void;
  stop(): Promise<void>;
}

function captureNewSignalListeners(): {
  fire(signal: "SIGINT" | "SIGTERM"): void;
  cleanup(): void;
} {
  const before = {
    SIGINT: new Set(process.listeners("SIGINT")),
    SIGTERM: new Set(process.listeners("SIGTERM"))
  };
  const added = (signal: "SIGINT" | "SIGTERM"): Array<(...args: unknown[]) => void> =>
    process.listeners(signal).filter((listener) => !before[signal].has(listener)) as Array<(...args: unknown[]) => void>;
  return {
    fire(signal): void {
      for (const listener of added(signal)) listener();
    },
    cleanup(): void {
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        for (const listener of added(signal)) process.removeListener(signal, listener);
      }
    }
  };
}

async function flushDaemonMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

async function createDaemonHarness(input: {
  homeDir: string;
  ttlMs?: number;
  initialPushedTables?: string[];
  initialPushedTablesByWorkspace?: Record<string, string[]>;
  workspaceIds?: string[];
  outboxEmpty?: boolean;
}): Promise<DaemonHarness> {
  let nowMs = Date.parse("2026-07-26T12:00:00.000Z");
  const broadcastHandlers = new Map<string, (message: { payload?: unknown }) => void>();
  let outboxEmpty = input.outboxEmpty ?? true;
  let cycleIndex = 0;
  const cycleCalls: CycleCall[] = [];
  const workspaceIds = input.workspaceIds ?? ["ws_demo"];
  const signals = captureNewSignalListeners();
  const realtimeClient: RealtimeClientLike = {
    channel: vi.fn((topic: string) => {
      const workspaceId = topic.slice(topic.lastIndexOf(":") + 1);
      const channel = {
        on: vi.fn((
          _type: "broadcast",
          _filter: { event: string },
          callback: (message: { payload?: unknown }) => void
        ) => {
          broadcastHandlers.set(workspaceId, callback);
          return channel;
        }),
        subscribe: vi.fn((callback?: (status: string) => void) => {
          callback?.("SUBSCRIBED");
          return channel;
        })
      };
      return channel;
    }),
    removeChannel: vi.fn()
  };
  const controller: SyncDaemonController = {
    acquire: vi.fn(() => true),
    cycle: vi.fn(async (
      refreshSections?: readonly SupabaseRefreshSectionName[],
      options: SyncDaemonCycleOptions = {}
    ) => {
      cycleCalls.push({
        refreshSections: refreshSections ? [...refreshSections] : undefined,
        skipRefresh: options.skipRefresh ?? false
      });
      const pushedTablesByWorkspace = cycleIndex === 0
        ? input.initialPushedTablesByWorkspace
          ?? (input.initialPushedTables?.length
            ? { [workspaceIds[0]!]: input.initialPushedTables }
            : {})
        : {};
      const pushedTables = cycleIndex === 0
        ? input.initialPushedTables
          ?? [...new Set(Object.values(pushedTablesByWorkspace).flat())]
        : [];
      cycleIndex += 1;
      return {
        scopes: workspaceIds.length,
        idleExit: false,
        takenOver: false,
        pushedTables,
        pushedTablesByWorkspace
      };
    }),
    heartbeat: vi.fn(() => "written" as const),
    outboxEmpty: vi.fn(() => outboxEmpty),
    workspaceIds: vi.fn(() => workspaceIds),
    release: vi.fn()
  };
  const store = new FakeSyncStore() as unknown as SyncDaemonStore;
  const daemon = runSyncDaemon({
    homeDir: input.homeDir,
    ttlMs: input.ttlMs ?? 120_000,
    heartbeatIntervalMs: 30_000,
    now: () => new Date(nowMs),
    store,
    realtimeClient,
    createController: () => controller
  });
  await flushDaemonMicrotasks();
  expect([...broadcastHandlers.keys()].sort()).toEqual([...workspaceIds].sort());

  return {
    cycleCalls,
    emit(payload, workspaceId = workspaceIds[0]!): void {
      const handler = broadcastHandlers.get(workspaceId);
      if (!handler) throw new Error(`No realtime handler for workspace ${workspaceId}.`);
      handler({ payload });
    },
    async advance(ms): Promise<void> {
      nowMs += ms;
      await vi.advanceTimersByTimeAsync(ms);
      await flushDaemonMicrotasks();
    },
    setOutboxEmpty(value): void {
      outboxEmpty = value;
    },
    async stop(): Promise<void> {
      signals.fire("SIGINT");
      await expect(daemon).resolves.toEqual({ started: true });
      signals.cleanup();
    }
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("sync daemon targeted refresh scheduling", () => {
  it("passes exactly the mapped sections for a recognized realtime table", async () => {
    vi.useFakeTimers();
    const homeDir = mkdtempSync(join(tmpdir(), "serai-targeted-"));
    const harness = await createDaemonHarness({ homeDir });
    try {
      expect(harness.cycleCalls).toEqual([{ refreshSections: undefined, skipRefresh: false }]);
      harness.emit({ table: "memories", op: "INSERT" });
      await harness.advance(600);
      expect(harness.cycleCalls[1]).toEqual({ refreshSections: ["memory"], skipRefresh: false });
    } finally {
      await harness.stop();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("fails open to a full refresh for an unrecognized realtime table", async () => {
    vi.useFakeTimers();
    const homeDir = mkdtempSync(join(tmpdir(), "serai-targeted-"));
    const harness = await createDaemonHarness({ homeDir });
    try {
      harness.emit({ table: "unknown_future_table", op: "INSERT" });
      await harness.advance(600);
      expect(harness.cycleCalls[1]).toEqual({ refreshSections: undefined, skipRefresh: false });
    } finally {
      await harness.stop();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("runs a push-only cycle for a recognized non-hydrated table", async () => {
    vi.useFakeTimers();
    const homeDir = mkdtempSync(join(tmpdir(), "serai-targeted-"));
    const harness = await createDaemonHarness({ homeDir });
    try {
      harness.emit({ table: "tool_invocation_attempts", op: "INSERT" });
      await harness.advance(600);
      expect(harness.cycleCalls[1]).toEqual({ refreshSections: [], skipRefresh: true });
    } finally {
      await harness.stop();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("polls uncovered facets on a healthy TTL tick and preserves the initial full seed", async () => {
    vi.useFakeTimers();
    const homeDir = mkdtempSync(join(tmpdir(), "serai-targeted-"));
    const harness = await createDaemonHarness({ homeDir, ttlMs: 2_000 });
    try {
      await harness.advance(2_000);
      await harness.advance(1);
      expect(harness.cycleCalls[0]).toEqual({ refreshSections: undefined, skipRefresh: false });
      expect(harness.cycleCalls[1]).toEqual({ refreshSections: SYNC_DAEMON_POLL_SECTIONS, skipRefresh: false });
    } finally {
      await harness.stop();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("defers an originless same-table echo until the next scheduled TTL poll", async () => {
    vi.useFakeTimers();
    const homeDir = mkdtempSync(join(tmpdir(), "serai-targeted-"));
    const harness = await createDaemonHarness({
      homeDir,
      initialPushedTables: ["tool_call_receipts"],
      outboxEmpty: true
    });
    try {
      // Identical to a foreign client's event: the SQL envelope carries no writer token.
      harness.emit({ table: "tool_call_receipts", op: "INSERT" });
      await harness.advance(600);
      expect(harness.cycleCalls).toHaveLength(1);
      await harness.advance(120_000 - 600);
      await harness.advance(1);
      expect(harness.cycleCalls).toHaveLength(2);
      expect(new Set(harness.cycleCalls[1]!.refreshSections)).toEqual(new Set([...SYNC_DAEMON_POLL_SECTIONS, "receipts"]));
      expect(harness.cycleCalls[1]!.skipRefresh).toBe(false);
    } finally {
      await harness.stop();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("refreshes the same table inside the self-echo window when the outbox is non-empty", async () => {
    vi.useFakeTimers();
    const homeDir = mkdtempSync(join(tmpdir(), "serai-targeted-"));
    const harness = await createDaemonHarness({
      homeDir,
      initialPushedTables: ["tool_call_receipts"],
      outboxEmpty: false
    });
    try {
      harness.emit({ table: "tool_call_receipts", op: "INSERT" });
      await harness.advance(600);
      expect(harness.cycleCalls[1]).toEqual({ refreshSections: ["receipts"], skipRefresh: false });
    } finally {
      await harness.stop();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("never suppresses another workspace's same-table event as a self echo", async () => {
    vi.useFakeTimers();
    const homeDir = mkdtempSync(join(tmpdir(), "serai-targeted-"));
    const harness = await createDaemonHarness({
      homeDir,
      workspaceIds: ["ws_alpha", "ws_beta"],
      initialPushedTablesByWorkspace: {
        ws_alpha: ["tool_call_receipts"]
      },
      outboxEmpty: true
    });
    try {
      harness.emit({ table: "tool_call_receipts", op: "INSERT" }, "ws_beta");
      await harness.advance(600);
      expect(harness.cycleCalls[1]).toEqual({
        refreshSections: ["receipts"],
        skipRefresh: false
      });
    } finally {
      await harness.stop();
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

describe("sync daemon push-only cycle", () => {
  it("drains and records actual written tables without refreshing when no nudge or TTL requested a pull", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "serai-push-only-"));
    const store = new FakeSyncStore();
    store.writtenTables = ["tool_call_receipts"];
    appendOutboxRecord(cacheDir, "appendReceipt", [
      createReceipt({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        sessionId: "session_1",
        toolName: "hub_test",
        riskLevel: "write",
        status: "executed",
        input: {}
      })
    ]);

    try {
      const outcome = await runSyncCycleForScopes(
        store as unknown as SyncDaemonStore,
        [{ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }],
        undefined,
        async () => ({ searched: 0, merged: 0, skipped: 0, deferred: false, errors: [] }),
        undefined,
        {
          skipRefresh: true,
          now: () => new Date("2026-07-26T12:00:00.000Z")
        }
      );

      expect(outcome.pushed).toBe(1);
      expect(outcome.pushedTables).toEqual(["tool_call_receipts"]);
      expect(store.flushCalls).toBe(1);
      expect(store.refreshCalls).toEqual([]);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("clears a stale health error after a successful push-only cycle", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "serai-push-only-health-"));
    const store = new FakeSyncStore();
    const completedAt = "2026-07-26T12:00:00.000Z";
    writeSyncState(cacheDir, {
      schemaVersion: 1,
      lastPushedSeq: 0,
      pushedKeys: [],
      lastError: "prior transient drain failure",
      consecutiveErrors: 3
    });

    try {
      await runSyncCycleForScopes(
        store as unknown as SyncDaemonStore,
        [{ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }],
        undefined,
        async () => ({ searched: 0, merged: 0, skipped: 0, deferred: false, errors: [] }),
        undefined,
        {
          skipRefresh: true,
          now: () => new Date(completedAt)
        }
      );

      expect(readSyncState(cacheDir)).toMatchObject({
        lastCycleCompletedAt: completedAt,
        heartbeatAt: completedAt,
        consecutiveErrors: 0
      });
      expect(readSyncState(cacheDir).lastError).toBeUndefined();
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});

// REFRESH-TIMEOUT-0925 F7. The daemon store starts empty. When a fresh daemon's first full refresh
// fails, the Realtime-targeted cycles after it read only the facets they name, and publishing then
// replaced every other facet of the scope's snapshot (written by SessionStart or an earlier daemon)
// with nothing, marked stale but empty.
describe("sync daemon publication after a failed first full refresh", () => {
  const NOOP_FAILURE_SEARCH = async () => ({ searched: 0, merged: 0, skipped: 0, deferred: false, errors: [] });
  const scopeFor = (cacheDir: string) => ({ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" });
  const cycle = (store: FakeSyncStore, cacheDir: string, sections?: SupabaseRefreshSectionName[]) =>
    runSyncCycleForScopes(store as unknown as SyncDaemonStore, [scopeFor(cacheDir)], undefined, NOOP_FAILURE_SEARCH, sections);

  afterEach(() => {
    vi.useRealTimers();
  });

  it("leaves a non-empty snapshot byte-for-byte in place until a refresh has read every facet", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-25T14:00:00.000Z"));
    const cacheDir = mkdtempSync(join(tmpdir(), "serai-never-hydrated-"));
    try {
      persistMirrorSnapshot(cacheDir, createDemoDataset(), { workspaceId: "ws_demo", projectId: "proj_serai" });
      const before = readFileSync(join(cacheDir, "snapshot.json"));
      expect(loadMirrorSnapshot(cacheDir)!.dataset.approvals.length).toBeGreaterThan(0);
      const store = new FakeSyncStore();

      // The first full refresh fails, so this process has read nothing.
      store.refreshError = new Error("TimeoutError: The operation was aborted due to timeout");
      vi.setSystemTime(new Date("2026-09-25T14:00:10.000Z"));
      const failed = await cycle(store, cacheDir);
      expect(failed.persisted).toBe(0);

      // A Realtime nudge for memories reads memory (plus kernel and its audience markings) only. It
      // runs inside the approvals poll window, so approvals are not added to the read.
      store.refreshError = undefined;
      vi.setSystemTime(new Date("2026-09-25T14:00:20.000Z"));
      const targeted = await cycle(store, cacheDir, ["memory"]);

      expect(store.refreshCalls.at(-1)?.sections).toContain("memory");
      expect(targeted.persisted).toBe(0);
      expect(targeted.results[0]?.persisted).toBe(false);
      const message = targeted.results[0]?.error ?? "";
      expect(message).toMatch(/^skip publish: \S+ never hydrated in this process$/);
      const named = message.replace(/^skip publish: /, "").replace(/ never hydrated in this process$/, "").split(",");
      expect(named).toContain("approvals");
      expect(named).toContain("policy");
      expect(named).not.toContain("memory");
      expect(named).not.toContain("kernel");
      expect(targeted.errors).toEqual([`${cacheDir} ${message}`]);
      expect(readFileSync(join(cacheDir, "snapshot.json")).equals(before)).toBe(true);
      expect(readSyncState(cacheDir).lastError).toBe(message);

      // The full read the reconciliation retry runs hydrates everything, and publication resumes.
      vi.setSystemTime(new Date("2026-09-25T14:00:30.000Z"));
      const full = await cycle(store, cacheDir);
      expect(full.errors).toEqual([]);
      expect(full.persisted).toBe(1);
      expect(loadMirrorSnapshot(cacheDir)!.syncedAt).toBe("2026-09-25T14:00:30.000Z");

      // From then on a targeted cycle publishes again, stamping what it did not read.
      vi.setSystemTime(new Date("2026-09-25T14:00:40.000Z"));
      const nudged = await cycle(store, cacheDir, ["memory"]);
      expect(nudged.persisted).toBe(1);
      expect(loadMirrorSnapshot(cacheDir)!.staleFacets).toContainEqual({ facet: "approvals", since: "2026-09-25T14:00:30.000Z" });
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("still publishes a targeted cycle where it is the only writer of the scope's snapshot", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-25T14:00:00.000Z"));
    const cacheDir = mkdtempSync(join(tmpdir(), "serai-never-hydrated-own-"));
    try {
      const store = new FakeSyncStore();
      // No snapshot yet: nothing another writer read can be lost.
      expect((await cycle(store, cacheDir, ["memory"])).persisted).toBe(1);
      // Over its own publication the unread facets' rows are the same in-memory rows.
      vi.setSystemTime(new Date("2026-09-25T14:00:10.000Z"));
      expect((await cycle(store, cacheDir, ["memory"])).persisted).toBe(1);

      // Another writer (a SessionStart seed) publishes rows it read; this process has not read them.
      vi.setSystemTime(new Date("2026-09-25T14:00:20.000Z"));
      persistMirrorSnapshot(cacheDir, createDemoDataset(), { workspaceId: "ws_demo", projectId: "proj_serai" });
      const seeded = readFileSync(join(cacheDir, "snapshot.json"));
      vi.setSystemTime(new Date("2026-09-25T14:00:30.000Z"));
      const afterSeed = await cycle(store, cacheDir, ["memory"]);
      expect(afterSeed.persisted).toBe(0);
      expect(afterSeed.results[0]?.error).toMatch(/^skip publish: .+ never hydrated in this process$/);
      expect(readFileSync(join(cacheDir, "snapshot.json")).equals(seeded)).toBe(true);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
