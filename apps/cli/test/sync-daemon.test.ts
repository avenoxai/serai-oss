import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  acquireDaemonLock,
  appendFailureSearchOutboxRecord,
  appendOutboxRecord,
  createDemoDataset,
  createEmptyDataset,
  createReceipt,
  currentSupabaseRequestPriority,
  DEFAULT_DAEMON_PUSH_WEDGE_MS,
  DEFAULT_HEARTBEAT_TTL_MS,
  EMBEDDING_CACHE_SCHEMA_VERSION,
  InMemoryHubStore,
  isDaemonLive,
  loadEmbeddingCache,
  loadMirrorSnapshot,
  mirrorSnapshotContractHash,
  persistMirrorSnapshot,
  MIRROR_PROJECTION_VERSION,
  MIRROR_SYNC_REFRESH_SECTIONS,
  MirrorSnapshotStore,
  outboxPendingDepth,
  readDaemonPidRecord,
  readSyncState,
  OutboxFlushDeadlineError,
  readOutboxRecords,
  readFailureSearchOutboxDeadLetters,
  readFailureSearchOutboxRecords,
  recordSyncCycleStart,
  readSyncScopeRegistry,
  syncLockPath,
  tryWithPathLockAsync,
  upsertSyncScope,
  writeEmbeddingCache,
  writeSyncState,
  type DaemonPidRecord,
  type EmbeddingCacheHeader,
  type HubDataset,
  type MemoryRecord,
  type RetrievalMaintenanceRunResult,
  type SupabaseRefreshSectionName,
  type SyncScope,
  type WriteDaemonHeartbeatResult
} from "@serai/core";
import {
  embeddingSyncIntervalMsFromEnv,
  parseEmbeddingVector,
  syncScopeEmbeddings,
  type EmbeddingAllRow,
  type EmbeddingRowFetcher,
  type EmbeddingSyncOutcome
} from "../src/embedding-sync.js";
import {
  createSyncDaemonController,
  boundedMirrorRefreshSections,
  DAEMON_DRAIN_TIME_BUDGET_MS,
  DAEMON_MAX_RECORDS_PER_CYCLE_DRAIN,
  DAEMON_MAX_RECORDS_PER_SCOPE_DRAIN,
  createDaemonLogger,
  cycleMadePushProgress,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_SYNC_CYCLE_WATCHDOG_MS,
  DEFAULT_SYNC_DAEMON_CYCLE_INTERVAL_MS,
  ensureSyncDaemon,
  reportStaleRegisteredScopes,
  refreshSectionsForRealtimePayload,
  runSyncCycleForScopes,
  SYNC_DAEMON_POLL_SECTIONS,
  runSyncDaemon,
  syncScopeFailureSearch,
  type RealtimeClientLike,
  type SyncCycleResult,
  type SyncDaemonController,
  type SyncDaemonStore,
  type SyncDrainBudget
} from "../src/sync-daemon.js";
import { daemonLogPath, daemonPidfilePath, syncScopeRegistryPath, writeAgentConfig } from "../src/agent-config.js";
import { spawnLiveForeignProcess } from "./helpers/live-foreign-process.js";
import {
  applyDirectSyncDaemonSupabaseTimeoutEnv,
  buildSyncDaemonSpawnEnv,
  DEFAULT_SYNC_DAEMON_SUPABASE_TIMEOUT_MS
} from "../src/sync-daemon-ensure.js";

// The daemon's correctness gates (PRD §7.1): the read path lands fresh cloud rows
// in the local mirror (freshness, TTL/pull) projected per project (isolation), and
// the write path drains the outbox to the cloud exactly once across cycles
// (durability). The only fake here is the Supabase BOUNDARY: FakeCloudStore is a
// real InMemoryHubStore (real drain/persist/projection) with two added network
// methods — refresh (a workspace-wide pull) and flush — so every hub primitive is
// exercised for real, never mocked.

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };

class FakeCloudStore extends InMemoryHubStore {
  refreshCount = 0;
  flushCount = 0;
  failFlushOnce = false;
  failRefreshFor = new Set<string>();
  refreshCalls: Array<{
    input: { workspaceId?: string; projectId?: string };
    sections?: SupabaseRefreshSectionName[];
  }> = [];
  requestPriorities: Array<{ operation: "flush" | "refresh"; priority: string }> = [];

  constructor(
    private readonly live: HubDataset,
    private readonly cloud: HubDataset
  ) {
    super(live, { clone: false });
  }

  async flush(_options?: { signal?: AbortSignal }): Promise<void> {
    this.requestPriorities.push({ operation: "flush", priority: currentSupabaseRequestPriority() });
    this.flushCount += 1;
    if (this.failFlushOnce) {
      this.failFlushOnce = false;
      throw new Error("supabase 503");
    }
  }

  // Simulate the real Supabase refresh predicates: project-scoped tables use
  // projectScopedRows(query, projectId), so a missing projectId returns global-only
  // rows. This catches daemon refreshes that forget the project binding.
  async refresh(
    input: { workspaceId?: string; projectId?: string },
    options?: { sections?: SupabaseRefreshSectionName[] }
  ): Promise<unknown> {
    this.requestPriorities.push({ operation: "refresh", priority: currentSupabaseRequestPriority() });
    this.refreshCount += 1;
    this.refreshCalls.push({ input, sections: options?.sections });
    const key = `${input.workspaceId ?? ""}/${input.projectId ?? ""}`;
    if (this.failRefreshFor.delete(key)) {
      throw new Error(`transient refresh failure for ${key}`);
    }
    const ws = input.workspaceId;
    const projectScoped = <T extends { workspaceId: string; projectId?: string }>(row: T) =>
      row.workspaceId === ws && (input.projectId ? !row.projectId || row.projectId === input.projectId : !row.projectId);
    this.live.memories = this.cloud.memories.filter(projectScoped).map((row) => ({ ...row }));
    this.live.facts = this.cloud.facts.filter(projectScoped).map((row) => ({ ...row }));
    this.live.workspaces = this.cloud.workspaces.filter((row) => row.id === ws).map((row) => ({ ...row }));
    this.live.projects = this.cloud.projects
      .filter((row) => row.workspaceId === ws && (!input.projectId || row.id === input.projectId))
      .map((row) => ({ ...row }));
    return this.live;
  }
}

class AbortAwareCloudStore extends FakeCloudStore {
  observedSignals: AbortSignal[] = [];

  override async flush(options?: { signal?: AbortSignal }): Promise<void> {
    if (options?.signal) this.observedSignals.push(options.signal);
    await super.flush(options);
  }
}

function seedMemory(base: MemoryRecord, overrides: Partial<MemoryRecord>): MemoryRecord {
  return { ...base, ...overrides };
}

/** Queue `count` receipts in `cacheDir`'s outbox exactly as a mirror-mode hook does. */
function queueReceipts(cacheDir: string, count: number, sessionId: string): void {
  const hookStore = new MirrorSnapshotStore(createEmptyDataset(), cacheDir);
  for (let index = 0; index < count; index += 1) {
    hookStore.appendReceipt(createReceipt({
      ...SCOPE,
      sessionId,
      toolName: `hub.${sessionId}.${index}`,
      riskLevel: "read",
      status: "planned",
      input: { index }
    }));
  }
}

/**
 * A cloud store whose every flush costs `stepMs` on a shared fake clock, so drain-budget tests
 * control elapsed time without sleeping. `failFlushNumber` makes that (1-based) flush throw.
 */
class ClockedCloudStore extends FakeCloudStore {
  constructor(
    private readonly clock: { ms: number },
    private readonly stepMs: number,
    private readonly failFlushNumber?: number
  ) {
    super(createEmptyDataset(), createDemoDataset());
  }

  override async flush(options?: { signal?: AbortSignal }): Promise<void> {
    this.clock.ms += this.stepMs;
    if (this.failFlushNumber !== undefined && this.flushCount + 1 === this.failFlushNumber) {
      this.flushCount += 1;
      throw new Error("supabase 503");
    }
    await super.flush(options);
  }
}

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "serai-clid-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("runSyncCycleForScopes — request priority", () => {
  it("marks daemon flush and refresh work as background without leaking the priority", async () => {
    const cacheDir = join(root, "priority", ".serai", "cache");
    queueReceipts(cacheDir, 1, "priority");
    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset());

    expect(currentSupabaseRequestPriority()).toBe("interactive");
    await runSyncCycleForScopes(store as unknown as SyncDaemonStore, [{ cacheDir, ...SCOPE }]);

    expect(store.requestPriorities).toEqual([
      { operation: "flush", priority: "background" },
      { operation: "refresh", priority: "background" }
    ]);
    expect(currentSupabaseRequestPriority()).toBe("interactive");
  });
});

describe("sync daemon Supabase timeout environment", () => {
  it("sanitizes a hook-local generic timeout to the daemon default in spawned children", () => {
    const parent = {
      SERAI_STORE_MODE: "mirror",
      SERAI_SUPABASE_TIMEOUT_MS: "1500"
    } as NodeJS.ProcessEnv;

    const child = buildSyncDaemonSpawnEnv(parent);

    expect(child.SERAI_STORE_MODE).toBeUndefined();
    expect(child.SERAI_SUPABASE_TIMEOUT_MS).toBe(String(DEFAULT_SYNC_DAEMON_SUPABASE_TIMEOUT_MS));
    expect(parent.SERAI_SUPABASE_TIMEOUT_MS).toBe("1500");
  });

  it("maps an explicit daemon-specific override onto the generic client timeout", () => {
    const child = buildSyncDaemonSpawnEnv({
      SERAI_SUPABASE_TIMEOUT_MS: "1500",
      SERAI_SYNC_DAEMON_SUPABASE_TIMEOUT_MS: "27000"
    });

    expect(child.SERAI_SUPABASE_TIMEOUT_MS).toBe("27000");
    expect(child.SERAI_SYNC_DAEMON_SUPABASE_TIMEOUT_MS).toBe("27000");
  });

  it("applies the daemon default before direct-launch runtime construction without changing other verbs", () => {
    const daemonEnv = { SERAI_SUPABASE_TIMEOUT_MS: "" } as NodeJS.ProcessEnv;
    applyDirectSyncDaemonSupabaseTimeoutEnv(daemonEnv, ["node", "hub", "sync-daemon"]);
    expect(daemonEnv.SERAI_SUPABASE_TIMEOUT_MS).toBe("15000");

    const hookEnv = { SERAI_SUPABASE_TIMEOUT_MS: "1500" } as NodeJS.ProcessEnv;
    applyDirectSyncDaemonSupabaseTimeoutEnv(hookEnv, ["node", "hub", "hook-pretool"]);
    expect(hookEnv.SERAI_SUPABASE_TIMEOUT_MS).toBe("1500");
  });
});

// Capture the SIGINT/SIGTERM listeners a `runSyncDaemon` adds so a test can fire them
// deterministically and then remove ONLY the ones it added (never the runner's own).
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
    fire(signal: "SIGINT" | "SIGTERM"): void {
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

describe("runSyncCycleForScopes — freshness (cloud → local)", () => {
  it("keeps persisted true after repeated stale projection replacements", async () => {
    const cacheDir = join(root, "projection-replacement");
    const cloud = createDemoDataset();
    const store = new FakeCloudStore(createEmptyDataset(), cloud) as unknown as SyncDaemonStore;
    const scope = { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" };
    for (let replacement = 0; replacement < 3; replacement++) {
      // Simulate an older writer without giving it this build's warning state.
      persistMirrorSnapshot(cacheDir, cloud, scope);
      const file = JSON.parse(readFileSync(join(cacheDir, "snapshot.json"), "utf8"));
      file.projectionVersion = 1;
      file.contractHash = mirrorSnapshotContractHash({ projectionVersion: 1, tuningVersion: file.tuningVersion });
      writeFileSync(join(cacheDir, "snapshot.json"), JSON.stringify(file));
      const result = await runSyncCycleForScopes(store, [scope]);
      expect(result.persisted).toBe(1);
      expect(result.results[0]?.persisted).toBe(true);
      expect(result.errors).toEqual([]);
      expect(loadMirrorSnapshot(cacheDir, { allowLegacyHeader: false })?.projectionVersion).toBe(MIRROR_PROJECTION_VERSION);
    }
  });

  it("pulls fresh workspace rows into the local snapshot, projected to the scope's project", async () => {
    const cacheDir = join(root, "repo", ".serai", "cache");
    const cloud = createDemoDataset();
    const base = cloud.memories[0]!;
    cloud.memories.push(seedMemory(base, { id: "mem_global", scope: "global", projectId: undefined, workspaceId: "ws_demo" }));
    cloud.memories.push(seedMemory(base, { id: "mem_bound", scope: "project", projectId: "proj_serai", workspaceId: "ws_demo" }));
    cloud.memories.push(seedMemory(base, { id: "mem_foreign", scope: "project", projectId: "proj_other", workspaceId: "ws_demo" }));
    cloud.projects.push({ ...cloud.projects[0]!, id: "proj_other", slug: "other", name: "Other Project" });
    const store = new FakeCloudStore(createEmptyDataset(), cloud) as unknown as SyncDaemonStore;

    const result = await runSyncCycleForScopes(store, [{ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }]);

    expect(result.persisted).toBe(1);
    expect(result.errors).toEqual([]);
    const snapshot = loadMirrorSnapshot(cacheDir);
    expect(snapshot).toBeDefined();
    expect(snapshot!.projectionVersion).toBe(MIRROR_PROJECTION_VERSION);
    expect(snapshot!.contractHash).toBe(mirrorSnapshotContractHash({
      projectionVersion: MIRROR_PROJECTION_VERSION,
      tuningVersion: snapshot!.tuningVersion
    }));
    const ids = snapshot!.dataset.memories.map((row) => row.id);
    expect(ids).toContain("mem_global");
    expect(ids).toContain("mem_bound");
    expect(ids).not.toContain("mem_foreign");
    expect(snapshot!.dataset.projects.map((row) => row.id)).toEqual(["proj_serai"]);
  });
});

describe("runSyncCycleForScopes — isolation (one workspace, two projects)", () => {
  it("refreshes each project binding and writes each project's snapshot with no cross-project bleed", async () => {
    const cacheA = join(root, "a", ".serai", "cache");
    const cacheB = join(root, "b", ".serai", "cache");
    const cloud = createDemoDataset();
    const base = cloud.memories[0]!;
    cloud.memories.push(seedMemory(base, { id: "mem_global", scope: "global", projectId: undefined, workspaceId: "ws_demo" }));
    cloud.memories.push(seedMemory(base, { id: "mem_a", scope: "project", projectId: "proj_serai", workspaceId: "ws_demo" }));
    cloud.memories.push(seedMemory(base, { id: "mem_b", scope: "project", projectId: "proj_other", workspaceId: "ws_demo" }));
    cloud.projects.push({ ...cloud.projects[0]!, id: "proj_other", slug: "other", name: "Other Project" });
    const store = new FakeCloudStore(createEmptyDataset(), cloud);

    const scopes: SyncScope[] = [
      { cacheDir: cacheA, workspaceId: "ws_demo", projectId: "proj_serai" },
      { cacheDir: cacheB, workspaceId: "ws_demo", projectId: "proj_other" }
    ];
    const result = await runSyncCycleForScopes(store as unknown as SyncDaemonStore, scopes);

    expect(result.workspaces).toBe(1);
    expect(store.refreshCount).toBe(2); // one real refresh per distinct workspace/project binding
    expect(result.persisted).toBe(2);

    const snapshotA = loadMirrorSnapshot(cacheA)!;
    const snapshotB = loadMirrorSnapshot(cacheB)!;
    const idsA = snapshotA.dataset.memories.map((row) => row.id);
    const idsB = snapshotB.dataset.memories.map((row) => row.id);
    expect(idsA).toEqual(expect.arrayContaining(["mem_global", "mem_a"]));
    expect(idsA).not.toContain("mem_b");
    expect(idsB).toEqual(expect.arrayContaining(["mem_global", "mem_b"]));
    expect(idsB).not.toContain("mem_a");
    expect(snapshotA.dataset.projects.map((row) => row.id)).toEqual(["proj_serai"]);
    expect(snapshotB.dataset.projects.map((row) => row.id)).toEqual(["proj_other"]);
  });
});

describe("runSyncCycleForScopes — transient refresh failures", () => {
  it("continues other scopes, records lastError, and persists the failed scope on the next cycle", async () => {
    const cacheA = join(root, "a", ".serai", "cache");
    const cacheB = join(root, "b", ".serai", "cache");
    const cloud = createDemoDataset();
    cloud.workspaces.push({ ...cloud.workspaces[0]!, id: "ws_other", slug: "other", name: "Other Workspace" });
    cloud.projects.push({ ...cloud.projects[0]!, id: "proj_other", workspaceId: "ws_other", slug: "other", name: "Other Project" });
    const store = new FakeCloudStore(createEmptyDataset(), cloud);
    store.failRefreshFor.add("ws_demo/proj_serai");

    const scopes: SyncScope[] = [
      { cacheDir: cacheA, workspaceId: "ws_demo", projectId: "proj_serai" },
      { cacheDir: cacheB, workspaceId: "ws_other", projectId: "proj_other" }
    ];

    const first = await runSyncCycleForScopes(store as unknown as SyncDaemonStore, scopes);

    expect(first.persisted).toBe(1);
    expect(loadMirrorSnapshot(cacheA)).toBeUndefined();
    expect(loadMirrorSnapshot(cacheB)).toBeDefined();
    expect(readSyncState(cacheA)).toMatchObject({
      lastError: "refresh ws_demo/proj_serai: transient refresh failure for ws_demo/proj_serai",
      consecutiveErrors: 1
    });
    expect(readSyncState(cacheB).lastSuccessAt).toBeDefined();

    const second = await runSyncCycleForScopes(store as unknown as SyncDaemonStore, scopes);

    expect(second.persisted).toBe(2);
    expect(loadMirrorSnapshot(cacheA)).toBeDefined();
    expect(readSyncState(cacheA)).toMatchObject({
      lastError: undefined,
      consecutiveErrors: 0
    });
  });
});

describe("runSyncCycleForScopes — sectioned realtime refresh", () => {
  it("passes dirty realtime sections to Supabase refresh instead of full-refreshing every facet", async () => {
    const cacheDir = join(root, "repo", ".serai", "cache");
    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset());

    const result = await runSyncCycleForScopes(
      store as unknown as SyncDaemonStore,
      [{ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }],
      undefined,
      syncScopeFailureSearch,
      ["memory"]
    );

    expect(result.persisted).toBe(1);
    expect(store.refreshCalls).toHaveLength(1);
    expect(store.refreshCalls[0]).toMatchObject({
      input: { workspaceId: "ws_demo", projectId: "proj_serai" },
      sections: ["memory"]
    });
  });

  it("uses the bounded complete-mirror diet for TTL reconciliation", async () => {
    const cacheDir = join(root, "repo", ".serai", "cache");
    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset());

    await runSyncCycleForScopes(
      store as unknown as SyncDaemonStore,
      [{ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }]
    );

    expect(store.refreshCalls[0]?.sections).toEqual(MIRROR_SYNC_REFRESH_SECTIONS);
    expect(store.refreshCalls[0]?.sections).toContain("skillForgeObservationWindow");
    expect(store.refreshCalls[0]?.sections).not.toContain("skillForgeObservations");
  });

  it("maps realtime table envelopes and bounds Forge history invalidation", () => {
    expect(refreshSectionsForRealtimePayload({ table: "memories", op: "INSERT", id: "mem_1" })).toEqual(["memory"]);
    expect(refreshSectionsForRealtimePayload({ table: "tool_call_receipts", op: "UPDATE", id: "r1" })).toEqual(["receipts"]);
    expect(refreshSectionsForRealtimePayload({ table: "resource_versions", op: "INSERT", id: "v1" })).toEqual(["versionLedger"]);
    expect(refreshSectionsForRealtimePayload({ table: "skill_forge_observations", op: "INSERT", id: "obs_1" })).toEqual([
      "skillForgeObservationWindow"
    ]);
    expect(boundedMirrorRefreshSections(["skillForgeObservations"])).toEqual(["skillForgeObservationWindow"]);
    expect(refreshSectionsForRealtimePayload({ table: "unknown_future_table", op: "INSERT", id: "x" })).toBeUndefined();
    expect(refreshSectionsForRealtimePayload({ op: "INSERT", id: "x" })).toBeUndefined();
  });
});

describe("runSyncDaemon — sectioned realtime refresh", () => {
  async function flushDaemonMicrotasks(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }

  it("coalesces dirty realtime sections and lets full refresh nudges win at the daemon level", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-16T10:00:00.000Z"));

    const signalListenersBefore = {
      SIGINT: new Set(process.listeners("SIGINT")),
      SIGTERM: new Set(process.listeners("SIGTERM"))
    };
    const cleanupSignalListeners = (): void => {
      for (const listener of process.listeners("SIGINT")) {
        if (!signalListenersBefore.SIGINT.has(listener)) process.removeListener("SIGINT", listener as (...args: unknown[]) => void);
      }
      for (const listener of process.listeners("SIGTERM")) {
        if (!signalListenersBefore.SIGTERM.has(listener)) process.removeListener("SIGTERM", listener as (...args: unknown[]) => void);
      }
    };
    const daemonSigintListener = (): (() => void) | undefined =>
      process.listeners("SIGINT").find((listener) => !signalListenersBefore.SIGINT.has(listener)) as (() => void) | undefined;

    let broadcastHandler: ((message: { payload?: unknown }) => void) | undefined;
    const channel = {
      on: vi.fn((type: "broadcast", filter: { event: string }, callback: (message: { payload?: unknown }) => void) => {
        broadcastHandler = callback;
        return channel;
      }),
      subscribe: vi.fn((callback?: (status: string) => void) => {
        callback?.("SUBSCRIBED");
        return channel;
      })
    };
    const realtimeClient: RealtimeClientLike = {
      channel: vi.fn(() => channel),
      removeChannel: vi.fn()
    };

    const cycleCalls: Array<SupabaseRefreshSectionName[] | undefined> = [];
    const controller: SyncDaemonController = {
      acquire: vi.fn(() => true),
      cycle: vi.fn(async (refreshSections?: readonly SupabaseRefreshSectionName[]) => {
        cycleCalls.push(refreshSections ? [...refreshSections] : undefined);
        return { scopes: 1, idleExit: false, takenOver: false };
      }),
      heartbeat: vi.fn(() => "written" as const),
      workspaceIds: vi.fn(() => ["ws_demo"]),
      release: vi.fn()
    };
    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;
    let daemon: Promise<Awaited<ReturnType<typeof runSyncDaemon>>> | undefined;

    try {
      daemon = runSyncDaemon({
        homeDir: root,
        ttlMs: 2_000,
        store,
        realtimeClient,
        createController: (deps) => {
          expect(deps.store).toBe(store);
          return controller;
        }
      });
      await flushDaemonMicrotasks();

      expect(cycleCalls).toEqual([undefined]); // initial drain + seed is a full refresh
      expect(realtimeClient.channel).toHaveBeenCalledWith("hub:workspace:ws_demo", { config: { private: true } });
      expect(channel.on).toHaveBeenCalledWith("broadcast", { event: "hub_change" }, expect.any(Function));
      expect(broadcastHandler).toBeDefined();

      broadcastHandler!({ payload: { table: "memories", op: "INSERT", id: "mem_1" } });
      broadcastHandler!({ payload: { table: "tool_call_receipts", op: "INSERT", id: "rec_1" } });
      await vi.advanceTimersByTimeAsync(599);
      expect(cycleCalls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await flushDaemonMicrotasks();
      expect(cycleCalls).toEqual([undefined, ["memory", "receipts"]]);

      broadcastHandler!({ payload: { table: "memories", op: "UPDATE", id: "mem_1" } });
      broadcastHandler!({ payload: { table: "unknown_future_table", op: "INSERT", id: "x" } });
      await vi.advanceTimersByTimeAsync(600);
      await flushDaemonMicrotasks();
      expect(cycleCalls).toEqual([undefined, ["memory", "receipts"], undefined]);

      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(1);
      await flushDaemonMicrotasks();
      expect(cycleCalls).toEqual([undefined, ["memory", "receipts"], undefined, [...SYNC_DAEMON_POLL_SECTIONS]]);

      expect(daemonSigintListener()).toBeDefined();
      daemonSigintListener()!();
      await expect(daemon).resolves.toEqual({ started: true });
      expect(controller.release).toHaveBeenCalledTimes(1);
      expect(realtimeClient.removeChannel).toHaveBeenCalledWith(channel);
    } finally {
      daemonSigintListener()?.();
      if (daemon) await daemon.catch(() => undefined);
      cleanupSignalListeners();
      vi.useRealTimers();
    }
  });
});

describe("runSyncCycleForScopes — durability (local → cloud)", () => {
  it("forwards the drain deadline AbortSignal through the daemon store contract", async () => {
    const cacheDir = join(root, "repo", ".serai", "cache");
    const cloud = createDemoDataset();
    const store = new AbortAwareCloudStore(createEmptyDataset(), cloud);
    const item = createReceipt({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      sessionId: "daemon-abort-session",
      toolName: "daemon-abort-signal",
      riskLevel: "read",
      status: "planned",
      input: {}
    });
    const mirror = new MirrorSnapshotStore(createEmptyDataset(), cacheDir);
    mirror.appendReceipt(item);

    const result = await runSyncCycleForScopes(store, [{ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }]);

    expect(result.pushed).toBe(1);
    expect(store.observedSignals).toHaveLength(1);
    expect(store.observedSignals[0]).toBeInstanceOf(AbortSignal);
    expect(store.observedSignals[0]!.aborted).toBe(false);
  });
  // The fair slice used to be the whole cycle's replay for a scope. It is now the floor: with the
  // drain budget spent, each scope still gets exactly one slice per cycle.
  it("caps a busy scope at one fair outbox replay slice once the drain budget is spent", async () => {
    const cacheDir = join(root, "bounded-replay", ".serai", "cache");
    queueReceipts(cacheDir, DAEMON_MAX_RECORDS_PER_SCOPE_DRAIN + 1, "bounded-replay");
    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;
    const spent = { drainBudget: { timeBudgetMs: 0 } };

    const first = await runSyncCycleForScopes(store, [{ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }], undefined, undefined, undefined, spent);
    expect(first.pushed).toBe(DAEMON_MAX_RECORDS_PER_SCOPE_DRAIN);
    expect(readSyncState(cacheDir).lastPushedSeq).toBe(DAEMON_MAX_RECORDS_PER_SCOPE_DRAIN);

    const second = await runSyncCycleForScopes(store, [{ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }], undefined, undefined, undefined, spent);
    expect(second.pushed).toBe(1);
  });

  it("drains the outbox to the cloud exactly once across repeated cycles", async () => {
    const cacheDir = join(root, "repo", ".serai", "cache");
    const hookStore = new MirrorSnapshotStore(createEmptyDataset(), cacheDir);
    const receiptA = createReceipt({ ...SCOPE, sessionId: "s1", toolName: "hub.a", riskLevel: "write", status: "planned", input: {} });
    const receiptB = createReceipt({ ...SCOPE, sessionId: "s1", toolName: "hub.b", riskLevel: "write", status: "planned", input: {} });
    hookStore.appendReceipt(receiptA);
    hookStore.appendReceipt(receiptB);

    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;

    const first = await runSyncCycleForScopes(store, [{ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }]);
    expect(first.pushed).toBe(2);
    expect(store.snapshot().receipts.filter((row) => row.id === receiptA.id)).toHaveLength(1);
    expect(store.snapshot().receipts.some((row) => row.id === receiptB.id)).toBe(true);

    const second = await runSyncCycleForScopes(store, [{ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }]);
    expect(second.pushed).toBe(0);
    expect(store.snapshot().receipts.filter((row) => row.id === receiptA.id)).toHaveLength(1);
  });

  it("defers the batch (leaves it queued, no throw) when the cloud flush fails, and still persists the snapshot", async () => {
    const cacheDir = join(root, "repo", ".serai", "cache");
    const hookStore = new MirrorSnapshotStore(createEmptyDataset(), cacheDir);
    hookStore.appendReceipt(createReceipt({ ...SCOPE, sessionId: "s1", toolName: "hub.defer", riskLevel: "write", status: "planned", input: {} }));

    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset());
    store.failFlushOnce = true;

    const result = await runSyncCycleForScopes(store as unknown as SyncDaemonStore, [{ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }]);

    expect(result.results[0]?.drained?.deferred).toBe(true);
    expect(result.errors.some((line) => line.includes("deferred"))).toBe(true);
    expect(result.persisted).toBe(1); // pull/persist proceeds even when the push deferred
    expect(readOutboxRecords(cacheDir)).toHaveLength(1); // still queued for the next cycle
  });
});

// LOADREG-D7: `hub sync-tick` drains and persists under the scope's sync lock and publishes the seq
// it covered; the daemon took no lock, so both could drain one scope at once.
describe("runSyncCycleForScopes — the scope sync lock", () => {
  const scopeAt = (cacheDir: string): SyncScope => ({ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" });

  it("skips a scope whose sync lock a manual sync holds, then drains and persists it once the lock is free", async () => {
    const cacheDir = join(root, "repo", ".serai", "cache");
    queueReceipts(cacheDir, 3, "manual-sync-holds-the-lock");
    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;
    const lines: string[] = [];

    const held = await tryWithPathLockAsync(syncLockPath(cacheDir), () =>
      runSyncCycleForScopes(store, [scopeAt(cacheDir)], undefined, undefined, undefined, { log: (line) => lines.push(line) }));

    expect(held).toBeDefined();
    expect(held!.results[0]).toMatchObject({ persisted: false, syncLockBusy: true });
    expect(held!.results[0]!.drained).toBeUndefined();
    expect(held!.pushed).toBe(0);
    expect(held!.persisted).toBe(0);
    expect(held!.errors).toEqual([]);
    expect(outboxPendingDepth(cacheDir)).toBe(3);
    expect(existsSync(join(cacheDir, "snapshot.json"))).toBe(false);
    expect(readSyncState(cacheDir).lastCycleStartedAt).toBeUndefined();
    expect(lines).toEqual([`sync lock for ${cacheDir} is held by another sync; skipped this scope's drain and persist this cycle`]);

    const next = await runSyncCycleForScopes(store, [scopeAt(cacheDir)]);
    expect(next.results[0]!.syncLockBusy).toBeUndefined();
    expect(next.pushed).toBe(3);
    expect(next.persisted).toBe(1);
    expect(outboxPendingDepth(cacheDir)).toBe(0);
  });

  it("holds the lock from drain through persist, so a manual sync started mid-cycle backs off", async () => {
    const busyDir = join(root, "busy", ".serai", "cache");
    const otherDir = join(root, "other", ".serai", "cache");
    queueReceipts(busyDir, 1, "mid-cycle-manual-sync");
    const seenDuringRefresh: Array<string | undefined> = [];
    class ProbingCloudStore extends FakeCloudStore {
      override async refresh(
        input: { workspaceId?: string; projectId?: string },
        options?: { sections?: SupabaseRefreshSectionName[] }
      ): Promise<unknown> {
        for (const dir of [busyDir, otherDir]) {
          seenDuringRefresh.push(await tryWithPathLockAsync(syncLockPath(dir), async () => "manual sync ran"));
        }
        return super.refresh(input, options);
      }
    }
    const store = new ProbingCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;

    const result = await runSyncCycleForScopes(store, [scopeAt(busyDir), scopeAt(otherDir)]);

    expect(result.persisted).toBe(2);
    // Both scopes of the binding are held across its refresh.
    expect(seenDuringRefresh).toEqual([undefined, undefined]);
    // Released once the cycle is done.
    for (const dir of [busyDir, otherDir]) {
      expect(await tryWithPathLockAsync(syncLockPath(dir), async () => "manual sync ran")).toBe("manual sync ran");
    }
  });

  // The force-exit timers release held locks themselves; this is every other way the process can
  // end mid-cycle (an uncaught error, a `process.exit` elsewhere in the CLI). The listener is called
  // directly: emitting `exit` here would also run the test runner's own exit listeners.
  describe("held locks at process exit", () => {
    const exitListeners = (): Array<(code: number) => void> =>
      process.listeners("exit").filter((listener) => listener.name === "releaseHeldSyncLocksOnProcessExit");

    /** A cycle parked inside its binding refresh, holding `cacheDir`'s lock. */
    async function cycleParkedInRefresh(cacheDir: string): Promise<{ finish: () => Promise<unknown> }> {
      queueReceipts(cacheDir, 1, "process-exit");
      let enteredRefresh!: () => void;
      const refreshEntered = new Promise<void>((resolve) => { enteredRefresh = resolve; });
      let release!: () => void;
      const refreshReleased = new Promise<void>((resolve) => { release = resolve; });
      class ParkedCloudStore extends FakeCloudStore {
        override async refresh(
          input: { workspaceId?: string; projectId?: string },
          options?: { sections?: SupabaseRefreshSectionName[] }
        ): Promise<unknown> {
          enteredRefresh();
          await refreshReleased;
          return super.refresh(input, options);
        }
      }
      const store = new ParkedCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;
      const cycle = runSyncCycleForScopes(store, [scopeAt(cacheDir)]);
      await refreshEntered;
      return { finish: async () => { release(); return await cycle; } };
    }

    it("gives back an in-flight scope lock so a successor can take it at once", async () => {
      const cacheDir = join(root, "exit-held", ".serai", "cache");
      const parked = await cycleParkedInRefresh(cacheDir);
      try {
        expect(await tryWithPathLockAsync(syncLockPath(cacheDir), async () => "successor ran")).toBeUndefined();
        expect(exitListeners()).toHaveLength(1);

        exitListeners()[0]!(1);

        expect(existsSync(`${syncLockPath(cacheDir)}.lock`)).toBe(false);
        expect(await tryWithPathLockAsync(syncLockPath(cacheDir), async () => "successor ran")).toBe("successor ran");
      } finally {
        await parked.finish();
      }
    });

    it("leaves a lockfile another holder has taken over", async () => {
      const cacheDir = join(root, "exit-taken-over", ".serai", "cache");
      const lockFile = `${syncLockPath(cacheDir)}.lock`;
      const parked = await cycleParkedInRefresh(cacheDir);
      try {
        // Another process reclaimed the lock: the file now carries its token, not this cycle's.
        const takenOver = `${JSON.stringify({ pid: process.pid, createdAt: "2026-10-07T00:00:00.000Z", nonce: "another-holder" })}\n`;
        writeFileSync(lockFile, takenOver);

        exitListeners()[0]!(0);

        expect(readFileSync(lockFile, "utf8")).toBe(takenOver);
      } finally {
        await parked.finish();
        rmSync(lockFile, { force: true });
      }
    });

    it("installs one listener however many locks and cycles there are, and does nothing with none held", async () => {
      const dirs = [join(root, "exit-a", ".serai", "cache"), join(root, "exit-b", ".serai", "cache")];
      const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;
      for (let round = 0; round < 2; round += 1) {
        await runSyncCycleForScopes(store, dirs.map((dir) => scopeAt(dir)));
      }

      expect(exitListeners()).toHaveLength(1);
      expect(() => exitListeners()[0]!(0)).not.toThrow();
      // Both locks were released by their cycles and are free to take.
      for (const dir of dirs) {
        expect(await tryWithPathLockAsync(syncLockPath(dir), async () => "free")).toBe("free");
      }
    });
  });

  it("refreshes the held lock during a long refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    const cacheDir = join(root, "long-refresh", ".serai", "cache");
    queueReceipts(cacheDir, 1, "long-refresh");
    let enteredRefresh!: () => void;
    const refreshEntered = new Promise<void>((resolve) => { enteredRefresh = resolve; });
    let releaseRefresh!: () => void;
    const refreshReleased = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    class LongRefreshCloudStore extends FakeCloudStore {
      override async refresh(
        input: { workspaceId?: string; projectId?: string },
        options?: { sections?: SupabaseRefreshSectionName[] }
      ): Promise<unknown> {
        enteredRefresh();
        await refreshReleased;
        return super.refresh(input, options);
      }
    }
    const store = new LongRefreshCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;

    try {
      const cycle = runSyncCycleForScopes(store, [scopeAt(cacheDir)]);
      await refreshEntered;
      await vi.advanceTimersByTimeAsync(31_000);

      expect(await tryWithPathLockAsync(syncLockPath(cacheDir), async () => "manual sync ran")).toBeUndefined();

      releaseRefresh();
      await expect(cycle).resolves.toMatchObject({ persisted: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  // A contender on this host never reclaims a live holder, however old the lockfile is, so the test
  // above passes without the refresh. The refresh matters to a contender that cannot see the
  // holder's pid (another pid namespace sharing the cache directory): it goes by the mtime alone.
  describe("lease refresh", () => {
    const FAKED = ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] as const;
    const lockFileOf = (cacheDir: string): string => `${syncLockPath(cacheDir)}.lock`;

    /** A cycle parked inside its binding refresh, holding the scope's sync lock. */
    async function cycleParkedInRefresh(cacheDir: string): Promise<{ cycle: Promise<SyncCycleResult>; finish: () => void }> {
      queueReceipts(cacheDir, 1, "lease-refresh");
      let enteredRefresh!: () => void;
      const refreshEntered = new Promise<void>((resolve) => { enteredRefresh = resolve; });
      let finish!: () => void;
      const refreshReleased = new Promise<void>((resolve) => { finish = resolve; });
      class ParkedCloudStore extends FakeCloudStore {
        override async refresh(
          input: { workspaceId?: string; projectId?: string },
          options?: { sections?: SupabaseRefreshSectionName[] }
        ): Promise<unknown> {
          enteredRefresh();
          await refreshReleased;
          return super.refresh(input, options);
        }
      }
      const store = new ParkedCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;
      const cycle = runSyncCycleForScopes(store, [scopeAt(cacheDir)]);
      await refreshEntered;
      return { cycle, finish };
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it("keeps the lock from a contender that cannot probe the holder's pid, and stops the timer at release", async () => {
      vi.useFakeTimers({ toFake: [...FAKED] });
      const timersBefore = vi.getTimerCount();
      const cacheDir = join(root, "foreign-namespace", ".serai", "cache");
      const { cycle, finish } = await cycleParkedInRefresh(cacheDir);
      // Same token, but a pid that is not alive here: what a contender in another pid namespace reads.
      const exited = spawnSync(process.execPath, ["-e", ""]).pid;
      const owner = JSON.parse(readFileSync(lockFileOf(cacheDir), "utf8")) as { pid: number; nonce: string };
      writeFileSync(lockFileOf(cacheDir), `${JSON.stringify({ ...owner, pid: exited })}\n`);

      await vi.advanceTimersByTimeAsync(31_000);
      expect(await tryWithPathLockAsync(syncLockPath(cacheDir), async () => "contender ran")).toBeUndefined();

      finish();
      await expect(cycle).resolves.toMatchObject({ persisted: 1 });
      expect(existsSync(lockFileOf(cacheDir))).toBe(false);
      expect(vi.getTimerCount()).toBe(timersBefore);
    });

    it("does not keep the process alive with the refresh timer", async () => {
      // Real timers: a fake timer has no event-loop reference to give up.
      const intervals: ReturnType<typeof setInterval>[] = [];
      const realSetInterval = globalThis.setInterval;
      const spy = vi.spyOn(globalThis, "setInterval").mockImplementation(((...args: Parameters<typeof setInterval>) => {
        const timer = realSetInterval(...args);
        intervals.push(timer);
        return timer;
      }) as typeof setInterval);
      const cacheDir = join(root, "unref", ".serai", "cache");
      try {
        const { cycle, finish } = await cycleParkedInRefresh(cacheDir);
        try {
          // The hold is the only thing a parked cycle starts on an interval; were it referenced, a
          // daemon told to stop mid-cycle could not exit by itself while the cycle is still parked.
          expect(intervals.length).toBeGreaterThan(0);
          expect(intervals.map((timer) => timer.hasRef())).toEqual(intervals.map(() => false));
        } finally {
          finish();
          await cycle;
        }
      } finally {
        spy.mockRestore();
      }
    });

    it("never extends a lock another holder took over, and leaves that holder's lockfile in place", async () => {
      vi.useFakeTimers({ toFake: [...FAKED] });
      const cacheDir = join(root, "taken-over", ".serai", "cache");
      const { cycle, finish } = await cycleParkedInRefresh(cacheDir);
      const takenOver = `${JSON.stringify({ pid: process.pid, createdAt: "2026-10-01T00:00:00.000Z", nonce: "another-holder" })}\n`;
      const takenAt = new Date("2026-10-01T00:00:00.000Z");
      writeFileSync(lockFileOf(cacheDir), takenOver);
      utimesSync(lockFileOf(cacheDir), takenAt, takenAt);

      await vi.advanceTimersByTimeAsync(31_000);
      expect(statSync(lockFileOf(cacheDir)).mtimeMs).toBe(takenAt.getTime());

      finish();
      await cycle;
      expect(readFileSync(lockFileOf(cacheDir), "utf8")).toBe(takenOver);
      expect(statSync(lockFileOf(cacheDir)).mtimeMs).toBe(takenAt.getTime());
    });
  });

  it("releases the lock when the binding's refresh fails, and on a push-only cycle", async () => {
    const cacheDir = join(root, "repo", ".serai", "cache");
    queueReceipts(cacheDir, 1, "released-after-failure");
    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset());
    store.failRefreshFor.add("ws_demo/proj_serai");

    const failed = await runSyncCycleForScopes(store as unknown as SyncDaemonStore, [scopeAt(cacheDir)]);
    expect(failed.errors).toEqual(["refresh ws_demo/proj_serai: transient refresh failure for ws_demo/proj_serai"]);
    expect(await tryWithPathLockAsync(syncLockPath(cacheDir), async () => "free")).toBe("free");

    queueReceipts(cacheDir, 1, "released-after-push-only");
    const pushOnly = await runSyncCycleForScopes(store as unknown as SyncDaemonStore, [scopeAt(cacheDir)], undefined, undefined, undefined, { skipRefresh: true });
    expect(pushOnly.pushed).toBe(1);
    expect(await tryWithPathLockAsync(syncLockPath(cacheDir), async () => "free")).toBe("free");
  });

  it("runs unlocked when asked to, as before the lock existed", async () => {
    const cacheDir = join(root, "repo", ".serai", "cache");
    queueReceipts(cacheDir, 2, "unlocked-cycle");
    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;
    const result = await tryWithPathLockAsync(syncLockPath(cacheDir), () =>
      runSyncCycleForScopes(store, [scopeAt(cacheDir)], undefined, undefined, undefined, { holdSyncLocks: false }));
    expect(result!.pushed).toBe(2);
    expect(result!.persisted).toBe(1);
  });
});

describe("runSyncCycleForScopes — drain budget", () => {
  const scopeAt = (name: string): SyncScope => ({
    cacheDir: join(root, name, ".serai", "cache"),
    workspaceId: "ws_demo",
    projectId: "proj_serai"
  });
  const cycleOptions = (clock: { ms: number }, drainBudget: SyncDrainBudget) => ({ now: () => new Date(clock.ms), drainBudget });
  const pushedFor = (result: SyncCycleResult, scope: SyncScope): number =>
    result.results.find((entry) => entry.scope.cacheDir === scope.cacheDir)?.drained?.pushed ?? 0;
  const pendingIn = (scope: SyncScope): number => outboxPendingDepth(scope.cacheDir);

  it("keeps draining a single-scope backlog past one slice while the budget has time", async () => {
    const scope = scopeAt("single-backlog");
    queueReceipts(scope.cacheDir, 250, "single-backlog");
    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;

    const result = await runSyncCycleForScopes(store, [scope]);

    expect(result.pushed).toBe(250);
    expect(result.pushed).toBeGreaterThan(DAEMON_MAX_RECORDS_PER_SCOPE_DRAIN);
    expect(pendingIn(scope)).toBe(0);
    expect(readSyncState(scope.cacheDir).lastPushedSeq).toBe(250);
    expect(result.errors).toEqual([]);
  });

  it.each([
    // 15 s: round one (10 s + 10 s) spends the budget, yet both scopes still get their first slice.
    ["the budget runs out inside round one", 15_000, [100, 100]],
    // 25 s: round two starts with the busy scope (20 s < 25 s) and stops before the other one.
    ["round two is cut short", 25_000, [200, 100]],
    ["the budget is ample", 600_000, [250, 150]]
  ] as const)("gives every backlogged scope its first slice before any scope gets a second when %s", async (_label, timeBudgetMs, expected) => {
    const clock = { ms: Date.parse("2026-06-16T10:00:00.000Z") };
    const busy = scopeAt(`fair-busy-${timeBudgetMs}`);
    const other = scopeAt(`fair-other-${timeBudgetMs}`);
    queueReceipts(busy.cacheDir, 250, "fair-busy");
    queueReceipts(other.cacheDir, 150, "fair-other");
    const store = new ClockedCloudStore(clock, 10_000) as unknown as SyncDaemonStore;

    const result = await runSyncCycleForScopes(store, [busy, other], undefined, undefined, undefined, cycleOptions(clock, { timeBudgetMs }));

    expect([pushedFor(result, busy), pushedFor(result, other)]).toEqual(expected);
    expect([pendingIn(busy), pendingIn(other)]).toEqual([250 - expected[0], 150 - expected[1]]);
  });

  it("bounds the push phase by the time budget, measured from its start, plus at most one slice", async () => {
    const clock = { ms: Date.parse("2026-06-16T10:00:00.000Z") };
    const scope = scopeAt("time-bound");
    queueReceipts(scope.cacheDir, 1_000, "time-bound");
    const store = new ClockedCloudStore(clock, 10_000);
    const startedMs = clock.ms;

    const result = await runSyncCycleForScopes(store as unknown as SyncDaemonStore, [scope], undefined, undefined, undefined, cycleOptions(clock, { timeBudgetMs: 30_000 }));

    // Slices start at 0 s, 10 s and 20 s; at 30 s the budget is spent.
    expect(result.pushed).toBe(300);
    expect(store.flushCount).toBe(3);
    expect(clock.ms - startedMs).toBe(30_000);
    expect(pendingIn(scope)).toBe(700);
  });

  it("cancels a slice in flight at the cycle deadline and classifies it budget-deferred", async () => {
    vi.useFakeTimers();
    try {
      const first = scopeAt("push-deadline-first");
      const second = scopeAt("push-deadline-second");
      queueReceipts(first.cacheDir, 1, "push-deadline-first");
      queueReceipts(second.cacheDir, 1, "push-deadline-second");
      const signals: Array<AbortSignal | undefined> = [];
      const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset());
      // The first (progress-floor) slice lands at once; the second hangs until its signal aborts.
      store.flush = vi.fn(async (options?: { signal?: AbortSignal }) => {
        signals.push(options?.signal);
        if (signals.length === 1) return;
        await new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
        });
      });

      const cycle = runSyncCycleForScopes(store, [first, second], undefined, undefined, undefined, {
        skipRefresh: true,
        drainBudget: { timeBudgetMs: 250 }
      });
      await vi.advanceTimersByTimeAsync(249);
      expect(signals).toHaveLength(2);
      expect(signals[1]?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const result = await cycle;

      expect(signals[1]?.aborted).toBe(true);
      expect(pushedFor(result, first)).toBe(1);
      expect(pendingIn(first)).toBe(0);
      const deferred = result.results.find((entry) => entry.scope.cacheDir === second.cacheDir)!;
      expect(deferred.drained).toMatchObject({ pushed: 0, lastSeq: 0, deferred: true, errors: [] });
      expect(deferred.error).toBeUndefined();
      expect(readSyncState(second.cacheDir).outboxDrain?.classification).toBe("budget-deferred");
      expect(readOutboxRecords(second.cacheDir)).toHaveLength(1);
      expect(result.errors).toEqual([`${second.cacheDir} drain deferred (push retry next cycle)`]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never cancels the progress-floor slice, so a backend slower than the budget still moves a slice", async () => {
    vi.useFakeTimers();
    try {
      const scope = scopeAt("push-deadline-floor");
      queueReceipts(scope.cacheDir, 1, "push-deadline-floor");
      let floorSignal: AbortSignal | undefined;
      const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset());
      store.flush = vi.fn(async (options?: { signal?: AbortSignal }) => {
        floorSignal = options?.signal;
        await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
      });

      const cycle = runSyncCycleForScopes(store, [scope], undefined, undefined, undefined, {
        skipRefresh: true,
        drainBudget: { timeBudgetMs: 250 }
      });
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await cycle;

      expect(floorSignal?.aborted).toBe(false);
      expect(result.results[0]?.drained).toMatchObject({ pushed: 1, deferred: false, errors: [] });
      expect(pendingIn(scope)).toBe(0);
      expect(result.errors).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats a per-batch flush timeout on a bounded slice as a transport failure, not a budget deferral", async () => {
    vi.useFakeTimers();
    try {
      const first = scopeAt("push-deadline-transport-first");
      const second = scopeAt("push-deadline-transport-second");
      queueReceipts(first.cacheDir, 1, "push-deadline-transport-first");
      queueReceipts(second.cacheDir, 1, "push-deadline-transport-second");
      let calls = 0;
      const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset());
      store.flush = vi.fn(async () => {
        calls += 1;
        if (calls === 2) throw new OutboxFlushDeadlineError(90_000);
      });

      const result = await runSyncCycleForScopes(store, [first, second], undefined, undefined, undefined, {
        skipRefresh: true,
        drainBudget: { timeBudgetMs: 60_000 }
      });

      const failed = result.results.find((entry) => entry.scope.cacheDir === second.cacheDir)!;
      expect(failed.drained?.deferred).toBe(true);
      expect(failed.drained?.errors).toEqual([
        expect.objectContaining({ method: "flush", error: expect.stringMatching(/^Outbox flush batch exceeded its 90000ms deadline$/) })
      ]);
      expect(readSyncState(second.cacheDir).outboxDrain?.classification).not.toBe("budget-deferred");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops at the per-cycle record ceiling and trims the last slice to fit", async () => {
    const scope = scopeAt("record-ceiling");
    queueReceipts(scope.cacheDir, 400, "record-ceiling");
    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;

    const result = await runSyncCycleForScopes(store, [scope], undefined, undefined, undefined, { drainBudget: { maxRecordsPerCycle: 250 } });

    expect(result.pushed).toBe(250);
    expect(pendingIn(scope)).toBe(150);
  });

  it("drops a scope from later rounds once a slice defers, so a failing backend is not hammered", async () => {
    const clock = { ms: Date.parse("2026-06-16T10:00:00.000Z") };
    const scope = scopeAt("deferred-slice");
    queueReceipts(scope.cacheDir, 300, "deferred-slice");
    const store = new ClockedCloudStore(clock, 1, 2);

    const result = await runSyncCycleForScopes(store as unknown as SyncDaemonStore, [scope], undefined, undefined, undefined, cycleOptions(clock, {}));

    const drained = result.results[0]!.drained!;
    expect(drained.pushed).toBe(100);
    expect(drained.deferred).toBe(true);
    expect(store.flushCount).toBe(2);
    expect(pendingIn(scope)).toBe(200);
    expect(result.errors).toContain(`${scope.cacheDir} drain deferred (push retry next cycle)`);
  });

  it("stops at the next slice boundary once the host says to stop draining (a released daemon)", async () => {
    const scope = scopeAt("released-mid-drain");
    queueReceipts(scope.cacheDir, 300, "released-mid-drain");
    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;
    let checks = 0;

    const result = await runSyncCycleForScopes(store, [scope], undefined, undefined, undefined, {
      shouldContinueDraining: () => {
        checks += 1;
        return checks < 2; // allow round two, refuse round three
      }
    });

    expect(result.pushed).toBe(200);
    expect(pendingIn(scope)).toBe(100);
  });

  it("does not spend a second round on a scope whose first slice came back short", async () => {
    const clock = { ms: Date.parse("2026-06-16T10:00:00.000Z") };
    const scope = scopeAt("short-slice");
    queueReceipts(scope.cacheDir, 40, "short-slice");
    const store = new ClockedCloudStore(clock, 1);

    const result = await runSyncCycleForScopes(store as unknown as SyncDaemonStore, [scope], undefined, undefined, undefined, cycleOptions(clock, {}));

    expect(result.pushed).toBe(40);
    expect(store.flushCount).toBe(1);
  });

  it.each([
    ["a zero time budget", { timeBudgetMs: 0 }],
    ["a zero record ceiling", { maxRecordsPerCycle: 0 }]
  ] as const)("keeps the one-slice fairness floor under %s", async (_label, drainBudget) => {
    const scope = scopeAt(`floor-${Object.keys(drainBudget)[0]}`);
    queueReceipts(scope.cacheDir, 150, "floor");
    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;

    const result = await runSyncCycleForScopes(store, [scope], undefined, undefined, undefined, { drainBudget });

    expect(result.pushed).toBe(DAEMON_MAX_RECORDS_PER_SCOPE_DRAIN);
  });

  it("pins the production budget defaults the incident sizing relies on", () => {
    expect(DAEMON_MAX_RECORDS_PER_SCOPE_DRAIN).toBe(100);
    expect(DAEMON_DRAIN_TIME_BUDGET_MS).toBe(30_000);
    expect(DAEMON_MAX_RECORDS_PER_CYCLE_DRAIN).toBeGreaterThan(DAEMON_MAX_RECORDS_PER_SCOPE_DRAIN);
  });
});

describe("runSyncCycleForScopes — failure-search queue", () => {
  it("drains queued failure signatures through daemon-side mem0 search and persists merged memories", async () => {
    const cacheDir = join(root, "repo", ".serai", "cache");
    appendFailureSearchOutboxRecord(cacheDir, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "github.push_branch",
      task: "ship the queue refactor"
    });
    const savedKey = process.env.SERAI_MEM0_API_KEY;
    process.env.SERAI_MEM0_API_KEY = "mem0_FAKE_TEST_TOKEN_xxxxxxxxxxxx";
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({
      results: [{
        id: "lesson_d6",
        memory: "Protected branch pushes need a fresh rebase before retrying.",
        score: 0.96,
        metadata: {
          namespace: "harness/anti-patterns",
          subject: "github.push_branch lesson",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex"
        }
      }]
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const store = new FakeCloudStore(createDemoDataset(), createDemoDataset()) as unknown as SyncDaemonStore;

      const result = await runSyncCycleForScopes(
        store,
        [{ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }],
        undefined,
        syncScopeFailureSearch
      );

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(result.failureSearches).toBe(1);
      expect(result.failureSearchMerged).toBe(1);
      expect(readFailureSearchOutboxRecords(cacheDir)).toHaveLength(0);
      const memory = store.snapshot().memories.find((item) => item.id === "retr_mem0_lesson_d6");
      expect(memory).toMatchObject({
        namespace: "harness/anti-patterns",
        subject: "github.push_branch lesson",
        content: "Protected branch pushes need a fresh rebase before retrying."
      });
      expect(store.snapshot().resourceMarkings.some((item) => item.resourceKind === "memory" && item.resourceId === "retr_mem0_lesson_d6")).toBe(true);
    } finally {
      if (savedKey === undefined) delete process.env.SERAI_MEM0_API_KEY;
      else process.env.SERAI_MEM0_API_KEY = savedKey;
      vi.unstubAllGlobals();
    }
  });

  it("dead-letters a normalized permanent Mem0 auth failure and continues with the next queued search", async () => {
    const cacheDir = join(root, "repo", ".serai", "cache");
    for (const toolName of ["auth-failure", "healthy"] as const) {
      appendFailureSearchOutboxRecord(cacheDir, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        toolName
      });
    }
    const savedKey = process.env.SERAI_MEM0_API_KEY;
    process.env.SERAI_MEM0_API_KEY = "mem0_FAKE_TEST_TOKEN_xxxxxxxxxxxx";
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ results: [] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const store = new FakeCloudStore(createDemoDataset(), createDemoDataset()) as unknown as SyncDaemonStore;

      const outcome = await syncScopeFailureSearch(
        { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" },
        store
      );

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(outcome).toMatchObject({ searched: 1, merged: 0, deferred: false });
      expect(outcome.errors).toHaveLength(1);
      expect(outcome.errors[0]?.error).not.toContain("unauthorized");
      expect(readFailureSearchOutboxDeadLetters(cacheDir)).toMatchObject([
        { toolName: "auth-failure", errorKind: "permanent", attempts: 1 }
      ]);
      expect(readFailureSearchOutboxRecords(cacheDir)).toEqual([]);
    } finally {
      if (savedKey === undefined) delete process.env.SERAI_MEM0_API_KEY;
      else process.env.SERAI_MEM0_API_KEY = savedKey;
      vi.unstubAllGlobals();
    }
  });

  // The CLI search host reports EVERY failure as a Mem0ProviderError with `retryable: false`
  // (its delivery is "unknown"), so the classifier has to read the reason: only a refused
  // credential is permanent. A throttle, an outage or a dropped connection keeps its place in
  // the queue and spends one attempt, and the records behind it wait instead of being skipped.
  describe("permanent versus transient Mem0 search failures", () => {
    const fakeKey = ["mem0", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("_");
    let savedKey: string | undefined;

    beforeEach(() => {
      savedKey = process.env.SERAI_MEM0_API_KEY;
      process.env.SERAI_MEM0_API_KEY = fakeKey;
    });

    afterEach(() => {
      if (savedKey === undefined) delete process.env.SERAI_MEM0_API_KEY;
      else process.env.SERAI_MEM0_API_KEY = savedKey;
      vi.unstubAllGlobals();
    });

    function queueTwo(cacheDir: string): void {
      for (const toolName of ["first", "second"] as const) {
        appendFailureSearchOutboxRecord(cacheDir, {
          workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", toolName
        });
      }
    }

    it.each([
      ["HTTP 429 with a throttle body", () => new Response(JSON.stringify({ error: "rate limit exceeded" }), { status: 429 })],
      ["HTTP 429 with no JSON body", () => new Response("slow down", { status: 429 })],
      ["HTTP 500", () => new Response(JSON.stringify({ error: "internal" }), { status: 500 })],
      ["HTTP 503 with no JSON body", () => new Response("<html>unavailable</html>", { status: 503 })],
      ["a dropped connection", () => { throw new TypeError("fetch failed"); }]
    ] as const)("keeps a search queued after %s", async (_label, respond) => {
      const cacheDir = join(root, "repo", ".serai", "cache");
      queueTwo(cacheDir);
      const fetchSpy = vi.fn(async () => respond());
      vi.stubGlobal("fetch", fetchSpy);
      const store = new FakeCloudStore(createDemoDataset(), createDemoDataset()) as unknown as SyncDaemonStore;

      const outcome = await syncScopeFailureSearch({ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, store);

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(outcome).toMatchObject({ searched: 0, deferred: true });
      expect(outcome.errors).toHaveLength(1);
      expect(readFailureSearchOutboxDeadLetters(cacheDir)).toEqual([]);
      expect(readFailureSearchOutboxRecords(cacheDir).map((record) => [record.toolName, record.attempts ?? 0]))
        .toEqual([["first", 1], ["second", 0]]);
    });

    it("dead-letters a transient failure only once its attempt budget is spent", async () => {
      const cacheDir = join(root, "repo", ".serai", "cache");
      queueTwo(cacheDir);
      const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ error: "internal" }), { status: 503 }));
      vi.stubGlobal("fetch", fetchSpy);
      const store = new FakeCloudStore(createDemoDataset(), createDemoDataset()) as unknown as SyncDaemonStore;
      const scope = { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" };

      let ticks = 0;
      while (readFailureSearchOutboxDeadLetters(cacheDir).length === 0 && ticks < 20) {
        await syncScopeFailureSearch(scope, store);
        ticks += 1;
      }

      expect(ticks).toBeGreaterThan(1);
      expect(readFailureSearchOutboxDeadLetters(cacheDir)[0]).toMatchObject({
        toolName: "first", errorKind: "attempts-exhausted", attempts: ticks
      });
    });

    it.each([[401], [403]])("dead-letters HTTP %i as permanent without recording the credential or the provider text", async (status) => {
      const cacheDir = join(root, "repo", ".serai", "cache");
      queueTwo(cacheDir);
      const fetchSpy = vi.fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ error: `denied for ${fakeKey}` }), { status }))
        .mockResolvedValueOnce(new Response(JSON.stringify({ results: [] }), { status: 200 }));
      vi.stubGlobal("fetch", fetchSpy);
      const store = new FakeCloudStore(createDemoDataset(), createDemoDataset()) as unknown as SyncDaemonStore;

      const outcome = await syncScopeFailureSearch({ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, store);

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(outcome).toMatchObject({ searched: 1, deferred: false });
      const letters = readFailureSearchOutboxDeadLetters(cacheDir);
      expect(letters).toMatchObject([{ toolName: "first", errorKind: "permanent", attempts: 1 }]);
      // Observable, and safe to read: the dead letter and the cycle outcome name the fixed
      // local reason, never the key or what the provider said.
      expect(letters[0]?.error).toMatch(/credential/i);
      const recorded = JSON.stringify({ letters, errors: outcome.errors });
      expect(recorded).not.toContain(fakeKey);
      expect(recorded).not.toContain("denied for");
      expect(readFailureSearchOutboxRecords(cacheDir)).toEqual([]);
    });
  });

  describe("SERAI_NO_EXTERNAL_MEMORY kill switch", () => {
    let savedKillSwitch: string | undefined;
    let savedKey: string | undefined;

    beforeEach(() => {
      savedKillSwitch = process.env.SERAI_NO_EXTERNAL_MEMORY;
      savedKey = process.env.SERAI_MEM0_API_KEY;
    });

    afterEach(() => {
      if (savedKillSwitch === undefined) delete process.env.SERAI_NO_EXTERNAL_MEMORY;
      else process.env.SERAI_NO_EXTERNAL_MEMORY = savedKillSwitch;
      if (savedKey === undefined) delete process.env.SERAI_MEM0_API_KEY;
      else process.env.SERAI_MEM0_API_KEY = savedKey;
      vi.unstubAllGlobals();
    });

    it("suppresses the remote mem0 search but still drains/compacts the failure-search outbox", async () => {
      const cacheDir = join(root, "repo", ".serai", "cache");
      appendFailureSearchOutboxRecord(cacheDir, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        toolName: "github.push_branch",
        task: "ship the queue refactor"
      });
      // A valid credential + a demo dataset's mem0 connection means the ONLY thing
      // standing between the record and a remote call is the kill switch: with it off
      // the network call fires (fails-before), with it on it is suppressed.
      process.env.SERAI_MEM0_API_KEY = "mem0_FAKE_TEST_TOKEN_xxxxxxxxxxxx";
      process.env.SERAI_NO_EXTERNAL_MEMORY = "1";
      const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ results: [] }), { status: 200 }));
      vi.stubGlobal("fetch", fetchSpy);

      const store = new FakeCloudStore(createDemoDataset(), createDemoDataset()) as unknown as SyncDaemonStore;
      const outcome = await syncScopeFailureSearch({ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, store);

      expect(fetchSpy).not.toHaveBeenCalled(); // remote mem0 search never fired
      expect(outcome.skipped).toBe(1); // record counted as skipped via the existing accounting
      expect(outcome.searched).toBe(1);
      expect(outcome.merged).toBe(0);
      expect(outcome.deferred).toBe(false);
      expect(readFailureSearchOutboxRecords(cacheDir)).toHaveLength(0); // outbox still drained/compacted
    });
  });
});

describe("local embedding cache sync", () => {
  const header: EmbeddingCacheHeader = {
    schemaVersion: EMBEDDING_CACHE_SCHEMA_VERSION,
    provider: "gemini",
    model: "google/gemini-embedding-2",
    dimensions: 2,
    inputVersion: "gemini-embedding-2-task-prefix-v1"
  };

  it("pulls only missing vectors, prunes stale hashes, and skips while the cache is fresh", async () => {
    const cacheDir = join(root, "repo", ".serai", "cache");
    writeEmbeddingCache(cacheDir, {
      ...header,
      syncedAt: "2026-06-16T09:00:00.000Z",
      vectors: {
        hash_keep: [1, 0],
        hash_stale: [0, 1]
      }
    });

    const inventory: EmbeddingAllRow[] = [
      { id: "row_keep", source_metadata: { embeddingInputHash: "hash_keep", embeddingProvider: "gemini", embeddingInputVersion: header.inputVersion } },
      { id: "row_new", source_metadata: { embeddingInputHash: "hash_new", embeddingProvider: "gemini", embeddingInputVersion: header.inputVersion } },
      { id: "row_other_provider", source_metadata: { embeddingInputHash: "hash_other", embeddingProvider: "other", embeddingInputVersion: header.inputVersion } }
    ];
    const vectors: EmbeddingAllRow[] = [
      { ...inventory[0]!, embedding: "[1,0]" },
      { ...inventory[1]!, embedding: "[0.25,0.75]" },
      { ...inventory[2]!, embedding: "[0,1]" }
    ];
    const calls: Array<{ withVectors: boolean; ids?: readonly string[] }> = [];
    const fetchRows: EmbeddingRowFetcher = async (query) => {
      calls.push({ withVectors: query.withVectors, ids: query.ids });
      return query.withVectors ? vectors.filter((row) => query.ids?.includes(row.id)) : inventory;
    };

    const pulled = await syncScopeEmbeddings({
      cacheDir,
      scope: { workspaceId: "ws_demo", projectId: "proj_serai" },
      header,
      fetchRows,
      now: new Date("2026-06-16T10:00:00.000Z"),
      intervalMs: 0,
      vectorBatch: 0
    });

    expect(pulled).toEqual({ skipped: false, remote: 2, pulled: 1, total: 2 });
    expect(calls).toEqual([
      { withVectors: false, ids: undefined },
      { withVectors: true, ids: ["row_new"] }
    ]);
    expect(loadEmbeddingCache(cacheDir)?.vectors).toEqual({
      hash_keep: [1, 0],
      hash_new: [0.25, 0.75]
    });

    const callCount = calls.length;
    const skipped = await syncScopeEmbeddings({
      cacheDir,
      scope: { workspaceId: "ws_demo", projectId: "proj_serai" },
      header,
      fetchRows,
      now: new Date("2026-06-16T10:00:30.000Z"),
      intervalMs: 60_000
    });

    expect(skipped).toEqual({ skipped: true, remote: 0, pulled: 0, total: 2, reason: "fresh" });
    expect(calls).toHaveLength(callCount);
  });

  it("parses pgvector wire values and clamps the sync interval env", () => {
    expect(parseEmbeddingVector("[0.1,0.2]")).toEqual([0.1, 0.2]);
    expect(parseEmbeddingVector([0.3, 0.4])).toEqual([0.3, 0.4]);
    expect(parseEmbeddingVector("[0.1,null]")).toBeUndefined();
    expect(embeddingSyncIntervalMsFromEnv({ SERAI_EMBEDDING_SYNC_INTERVAL_MS: "2500" } as NodeJS.ProcessEnv)).toBe(2500);
    expect(embeddingSyncIntervalMsFromEnv({ SERAI_EMBEDDING_SYNC_INTERVAL_MS: "-1" } as NodeJS.ProcessEnv)).toBe(600_000);
  });

  // SYNCDAEMON-0924-WEDGE: the embedding pull is the cycle's last await and had no bound. A stuck pull
  // now costs its scope one budget; later cycles skip that scope until the abandoned pull settles.
  it("abandons a hung embedding pull at its budget and skips that scope until the pull settles", async () => {
    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;
    const hungDir = join(root, "hung", ".serai", "cache");
    const okDir = join(root, "ok", ".serai", "cache");
    const scopes: SyncScope[] = [
      { cacheDir: hungDir, workspaceId: "ws_demo", projectId: "proj_serai" },
      { cacheDir: okDir, workspaceId: "ws_demo", projectId: "proj_serai" }
    ];
    const pulled: EmbeddingSyncOutcome = { skipped: false, remote: 1, pulled: 1, total: 1 };
    let releaseHung: (value: EmbeddingSyncOutcome) => void = () => {};
    const calls: string[] = [];
    const embeddingSync = (scope: SyncScope): Promise<EmbeddingSyncOutcome> => {
      calls.push(scope.cacheDir);
      if (scope.cacheDir === hungDir && calls.filter((dir) => dir === hungDir).length === 1) {
        return new Promise((resolve) => {
          releaseHung = resolve;
        });
      }
      return Promise.resolve(pulled);
    };
    const lines: string[] = [];
    const cycle = (): Promise<SyncCycleResult> => runSyncCycleForScopes(store, scopes, embeddingSync, undefined, undefined, {
      phaseTimeouts: { embeddingMs: 50 },
      log: (line) => lines.push(line)
    });

    let guard: ReturnType<typeof setTimeout> | undefined;
    const first = await Promise.race([cycle(), new Promise<"hung">((resolve) => {
      guard = setTimeout(() => resolve("hung"), 5_000);
    })]);
    clearTimeout(guard);
    expect(first).not.toBe("hung");
    const firstResult = first as SyncCycleResult;
    expect(firstResult.errors).toEqual([`${hungDir} embeddings timed out after 50ms`]);
    expect(firstResult.persisted).toBe(2);
    expect(firstResult.results.map((result) => result.embeddings)).toEqual([undefined, pulled]);

    const second = await cycle();
    expect(calls).toEqual([hungDir, okDir, okDir]);
    expect(second.errors).toEqual([]);
    expect(lines).toEqual([`embeddings ${hungDir}: skipped, the previous timed-out sync is still pending`]);

    releaseHung({ skipped: false, remote: 9, pulled: 9, total: 9 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const third = await cycle();
    expect(calls).toEqual([hungDir, okDir, okDir, hungDir, okDir]);
    expect(third.errors).toEqual([]);
    expect(third.results.map((result) => result.embeddings)).toEqual([pulled, pulled]);
  });
});

describe("createSyncDaemonController", () => {
  function build(overrides: Partial<{
    idleExitCycles: number;
    scopeMaxAgeMs: number;
    log: (line: string) => void;
    refuseDemoScopes: boolean;
    store: SyncDaemonStore;
  }> = {}) {
    const store = overrides.store ?? new FakeCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;
    return createSyncDaemonController({
      pidPath: daemonPidfilePath(root),
      registryPath: syncScopeRegistryPath(root),
      store,
      now: () => new Date("2026-06-16T10:00:00.000Z"),
      log: overrides.log ?? (() => {}),
      scopeMaxAgeMs: overrides.scopeMaxAgeMs ?? 3_600_000,
      idleExitCycles: overrides.idleExitCycles ?? 2,
      ...(overrides.refuseDemoScopes !== undefined ? { refuseDemoScopes: overrides.refuseDemoScopes } : {})
    });
  }

  it("acquires the pidfile and single-flights a second controller", () => {
    const first = build();
    expect(first.acquire()).toBe(true);
    const second = build();
    expect(second.acquire()).toBe(false);
    first.release();
    expect(existsSync(daemonPidfilePath(root))).toBe(false);
  });

  it("runs a cycle for a registered scope: persists the snapshot and writes a fresh heartbeat", async () => {
    const cacheDir = join(root, "repo", ".serai", "cache");
    upsertSyncScope(syncScopeRegistryPath(root), { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, new Date("2026-06-16T10:00:00.000Z"));
    const controller = build();
    expect(controller.acquire()).toBe(true);

    const outcome = await controller.cycle();

    expect(outcome.scopes).toBe(1);
    expect(outcome.idleExit).toBe(false);
    expect(loadMirrorSnapshot(cacheDir)).toBeDefined();
    expect(isDaemonLive(daemonPidfilePath(root), new Date("2026-06-16T10:00:00.000Z"))).toBe(true);
    expect(controller.workspaceIds()).toEqual(["ws_demo"]);
  });

  // LOADREG-D7: a scope a manual sync holds is skipped, which is neither a refresh failure (no
  // reconciliation retry) nor an attempted drain.
  it("does not report a scope skipped for its held sync lock as a failed refresh", async () => {
    const cacheDir = join(root, "repo", ".serai", "cache");
    mkdirSync(cacheDir, { recursive: true });
    upsertSyncScope(syncScopeRegistryPath(root), { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, new Date("2026-06-16T10:00:00.000Z"));
    const lines: string[] = [];
    const controller = build({ log: (line) => lines.push(line) });
    expect(controller.acquire()).toBe(true);
    try {
      const outcome = await tryWithPathLockAsync(syncLockPath(cacheDir), () => controller.cycle());
      expect(outcome).toMatchObject({ scopes: 1, refreshFailed: false, takenOver: false });
      expect(lines).toContain(`sync lock for ${cacheDir} is held by another sync; skipped this scope's drain and persist this cycle`);
      expect(loadMirrorSnapshot(cacheDir)).toBeUndefined();
    } finally {
      controller.release();
    }
  });

  // SYNCDAEMON-0924-WEDGE: the summary line says where a slow cycle spent its time (log text only).
  it("appends per-phase durations to the cycle summary line", async () => {
    const cacheDir = join(root, "repo", ".serai", "cache");
    upsertSyncScope(syncScopeRegistryPath(root), { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, new Date("2026-06-16T10:00:00.000Z"));
    const lines: string[] = [];
    const controller = build({ log: (line) => lines.push(line) });
    expect(controller.acquire()).toBe(true);
    try {
      await controller.cycle();
      await controller.cycle(["memory"]);
    } finally {
      controller.release();
    }
    const summaries = lines.filter((line) => line.startsWith("cycle scopes="));
    expect(summaries).toHaveLength(2);
    for (const summary of summaries) {
      expect(summary).toMatch(
        / failureSearchMerged=0 phasesMs=drain:\d+,refresh:ws_demo\/proj_serai:\d+,tuning:\d+,failure-search:\d+,persist:\d+,state:\d+(?: |$)/
      );
    }
    // Each cycle starts its own tally: the second line never carries the first cycle's phases twice.
    expect(summaries[1]!.match(/drain:/g)).toHaveLength(1);
  });

  it("idle-exits after the configured number of consecutive empty cycles", async () => {
    const controller = build({ idleExitCycles: 2 });
    expect(controller.acquire()).toBe(true);
    expect((await controller.cycle()).idleExit).toBe(false);
    expect((await controller.cycle()).idleExit).toBe(true);
  });

  it("prunes a stale scope from the registry before the cycle", async () => {
    const cacheDir = join(root, "stale", ".serai", "cache");
    upsertSyncScope(syncScopeRegistryPath(root), { cacheDir, workspaceId: "ws_demo" }, new Date("2026-06-16T08:00:00.000Z"));
    const controller = build({ scopeMaxAgeMs: 60_000, idleExitCycles: 5 }); // now is 10:00, scope last seen 08:00 ⇒ stale
    controller.acquire();

    const outcome = await controller.cycle();

    expect(outcome.scopes).toBe(0); // the stale scope was pruned
    expect(readSyncScopeRegistry(syncScopeRegistryPath(root)).scopes).toHaveLength(0);
  });

  it("garbage-collects a missing scope after the registration freshness grace", async () => {
    const cacheDir = join(root, "deleted-fleet-worktree", ".serai", "cache");
    const log = vi.fn();
    upsertSyncScope(syncScopeRegistryPath(root), { cacheDir, workspaceId: "ws_demo" }, new Date("2026-06-16T09:58:00.000Z"));
    const controller = build({ idleExitCycles: 5, log });
    controller.acquire();

    const outcome = await controller.cycle();

    expect(outcome).toMatchObject({ scopes: 0, idleExit: false });
    expect(existsSync(cacheDir)).toBe(false);
    expect(readSyncScopeRegistry(syncScopeRegistryPath(root)).scopes).toEqual([]);
    expect(log).toHaveBeenCalledWith(`gc missing scope ${cacheDir}; skipped cycle and removed registry entry`);
  });

  // A77 (syncbloat-0923): a demo-mode test registered ws_demo/proj_serai for the main checkout's cache
  // dir in the operator's registry, and the live daemon refreshed that fixture scope for an hour.
  it("refuses a demo-fixture scope outside demo mode: deregisters it and cycles only the real scopes", async () => {
    const demoCacheDir = join(root, "hijacked", ".serai", "cache");
    const realCacheDir = join(root, "real", ".serai", "cache");
    mkdirSync(demoCacheDir, { recursive: true });
    mkdirSync(realCacheDir, { recursive: true });
    const registryPath = syncScopeRegistryPath(root);
    const realScope = { cacheDir: realCacheDir, workspaceId: "5e1a0001-0000-4000-8000-000000000001" };
    upsertSyncScope(registryPath, { cacheDir: demoCacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, new Date("2026-06-16T09:59:00.000Z"));
    upsertSyncScope(registryPath, realScope, new Date("2026-06-16T09:59:00.000Z"));
    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset());
    const log = vi.fn();
    const controller = build({ refuseDemoScopes: true, idleExitCycles: 5, log, store: store as unknown as SyncDaemonStore });
    expect(controller.acquire()).toBe(true);

    const outcome = await controller.cycle();

    expect(outcome.scopes).toBe(1);
    expect(store.refreshCalls.map((call) => call.input.workspaceId)).toEqual([realScope.workspaceId]);
    expect(loadMirrorSnapshot(demoCacheDir)).toBeUndefined();
    expect(loadMirrorSnapshot(realCacheDir)).toBeDefined();
    expect(readSyncScopeRegistry(registryPath).scopes.map((scope) => scope.cacheDir)).toEqual([realCacheDir]);
    expect(controller.workspaceIds()).toEqual([realScope.workspaceId]);
    expect(log).toHaveBeenCalledWith(
      `refused demo scope ws_demo/proj_serai for ${demoCacheDir}: this daemon is not in demo mode (SERAI_RUNTIME_MODE=demo); removed registry entry`
    );
  });

  it("idles instead of cycling when the only registered scope is a refused demo-fixture scope", async () => {
    const cacheDir = join(root, "fixture", ".serai", "cache");
    mkdirSync(cacheDir, { recursive: true });
    upsertSyncScope(syncScopeRegistryPath(root), { cacheDir, workspaceId: "ws_demo" }, new Date("2026-06-16T09:59:00.000Z"));
    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset());
    const controller = build({ refuseDemoScopes: true, idleExitCycles: 1, store: store as unknown as SyncDaemonStore });
    controller.acquire();

    const outcome = await controller.cycle();

    expect(outcome).toMatchObject({ scopes: 0, idleExit: true });
    expect(store.refreshCount).toBe(0);
    expect(readSyncScopeRegistry(syncScopeRegistryPath(root)).scopes).toEqual([]);
  });
});

// SYNCDAEMON-0924-IDLE. The daemon pruned a scope by registration age alone, then idled out. Every
// hooking session carried SERAI_SYNC_DAEMON=0 (leaked from a settings.json pause), so none refreshed
// the registration, yet they kept queueing writes: 1,454 records sat in the outbox for 4.7 h.
describe("createSyncDaemonController — queued work outranks registration age", () => {
  const HOUR = 3_600_000;
  const WORKSPACE = "5e1a0001-0000-4000-8000-000000000001";
  let clockMs: number;
  let logs: string[];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    clockMs = Date.parse("2026-09-24T09:33:00.000Z");
    vi.setSystemTime(clockMs);
    logs = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function advance(ms: number): void {
    clockMs += ms;
    vi.setSystemTime(clockMs);
  }

  function controllerFor(options: { idleExitCycles?: number; store?: SyncDaemonStore } = {}) {
    const controller = createSyncDaemonController({
      pidPath: daemonPidfilePath(root),
      registryPath: syncScopeRegistryPath(root),
      store: options.store ?? new FakeCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore,
      now: () => new Date(clockMs),
      log: (line) => logs.push(line),
      scopeMaxAgeMs: HOUR,
      idleExitCycles: options.idleExitCycles ?? 3,
      refuseDemoScopes: true
    });
    expect(controller.acquire()).toBe(true);
    return controller;
  }

  function registeredDirs(): string[] {
    return readSyncScopeRegistry(syncScopeRegistryPath(root)).scopes.map((scope) => scope.cacheDir);
  }

  function repoScope(name: string): SyncScope {
    const cacheDir = join(root, name, ".serai", "cache");
    mkdirSync(cacheDir, { recursive: true });
    return { cacheDir, workspaceId: WORKSPACE };
  }

  it("keeps a stale registration while an unsupervised writer's records are queued, and does not idle out", async () => {
    const scope = repoScope("long-session");
    upsertSyncScope(syncScopeRegistryPath(root), scope, new Date(clockMs - 2 * HOUR)); // last supervised touch 2 h ago
    queueReceipts(scope.cacheDir, 5, "opted-out-session"); // a SERAI_SYNC_DAEMON=0 session kept hooking
    const controller = controllerFor({ idleExitCycles: 1 });

    const outcome = await controller.cycle();

    expect(outcome).toMatchObject({ scopes: 1, idleExit: false });
    expect(registeredDirs()).toEqual([scope.cacheDir]);
    expect(outboxPendingDepth(scope.cacheDir)).toBe(0); // it drained instead of stranding the writes
    expect(logs).toContain(`kept scope ${scope.cacheDir}: registration older than ${HOUR}ms, but its outbox has queued or recent work`);
  });

  it("keeps a stale registration until its pending failure-search record traverses the daemon", async () => {
    const scope = repoScope("pending-failure-search");
    upsertSyncScope(syncScopeRegistryPath(root), scope, new Date(clockMs - 2 * HOUR));
    appendFailureSearchOutboxRecord(scope.cacheDir, {
      workspaceId: WORKSPACE,
      actorId: "agent_codex",
      surface: "codex",
      toolName: "github.push_branch",
      task: "retry after a failed push"
    });
    const controller = controllerFor({ idleExitCycles: 1 });

    const outcome = await controller.cycle();

    expect(outcome).toMatchObject({ scopes: 1, idleExit: false });
    expect(registeredDirs()).toEqual([scope.cacheDir]);
    expect(readFailureSearchOutboxRecords(scope.cacheDir)).toHaveLength(0);
  });

  // The failure-search drain runs only after its binding refreshed. A registration whose refresh
  // keeps failing (a workspace that is gone) never reaches it, so pending records alone must not
  // pin the scope: the mirror outbox's own rule gives a stalled scope one attempt, and so does this.
  it("releases a stale registration once its failure-search queue stops moving", async () => {
    const scope = repoScope("unreachable-failure-search");
    upsertSyncScope(syncScopeRegistryPath(root), scope, new Date(clockMs - 2 * HOUR));
    const record = {
      workspaceId: WORKSPACE,
      actorId: "agent_codex",
      surface: "codex" as const,
      toolName: "github.push_branch",
      task: "retry after a failed push"
    };
    appendFailureSearchOutboxRecord(scope.cacheDir, record);
    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset());
    store.refresh = async () => {
      throw new Error("workspace is gone");
    };
    const controller = controllerFor({ store: store as unknown as SyncDaemonStore, idleExitCycles: 5 });

    expect((await controller.cycle()).scopes).toBe(1); // not yet tried by this daemon: kept
    expect(registeredDirs()).toEqual([scope.cacheDir]);

    appendFailureSearchOutboxRecord(scope.cacheDir, { ...record, task: "a second failure" });
    expect((await controller.cycle()).scopes).toBe(1); // the queue changed since the last look: kept
    expect(registeredDirs()).toEqual([scope.cacheDir]);

    const outcome = await controller.cycle(); // tried, and nothing moved
    expect(outcome.scopes).toBe(0);
    expect(registeredDirs()).toEqual([]);
    expect(readFailureSearchOutboxRecords(scope.cacheDir)).toHaveLength(2); // released, not discarded
  });

  it("does not fail the cycle when a stale scope's failure-search queue is unreadable", async () => {
    const scope = repoScope("unreadable-failure-search");
    upsertSyncScope(syncScopeRegistryPath(root), scope, new Date(clockMs - 2 * HOUR));
    mkdirSync(join(scope.cacheDir, "failure-search.outbox.jsonl")); // a directory where the queue file belongs
    const controller = controllerFor({ idleExitCycles: 5 });

    const outcome = await controller.cycle();

    expect(outcome.scopes).toBe(0);
    expect(registeredDirs()).toEqual([]);
  });

  it("keeps a quiet stale scope for one registry TTL after its last drain progress, then prunes it", async () => {
    const scope = repoScope("recently-drained");
    upsertSyncScope(syncScopeRegistryPath(root), scope, new Date(clockMs - 2 * HOUR));
    writeSyncState(scope.cacheDir, { ...readSyncState(scope.cacheDir), lastDrainProgressAt: new Date(clockMs - 10 * 60_000).toISOString() });
    const controller = controllerFor();

    expect((await controller.cycle()).scopes).toBe(1);
    expect(registeredDirs()).toEqual([scope.cacheDir]);

    advance(HOUR);
    const outcome = await controller.cycle();

    expect(outcome.scopes).toBe(0);
    expect(registeredDirs()).toEqual([]);
    expect(logs).toContain(`pruned idle scope ${scope.cacheDir}: registration older than ${HOUR}ms and no queued or recent outbox work`);
  });

  it("restores a pruned scope when records are queued there before the daemon idles out", async () => {
    const scope = repoScope("resumed-writer");
    upsertSyncScope(syncScopeRegistryPath(root), scope, new Date(clockMs - 2 * HOUR));
    const controller = controllerFor({ idleExitCycles: 3 });

    expect(await controller.cycle()).toMatchObject({ scopes: 0, idleExit: false });
    expect(registeredDirs()).toEqual([]);

    advance(120_000);
    queueReceipts(scope.cacheDir, 3, "resumed-writer");
    const outcome = await controller.cycle();

    expect(outcome).toMatchObject({ scopes: 1, idleExit: false });
    expect(registeredDirs()).toEqual([scope.cacheDir]);
    expect(outboxPendingDepth(scope.cacheDir)).toBe(0);
    expect(logs).toContain(`restored scope ${scope.cacheDir}: 3 outbox record(s) were queued after it was pruned`);
  });

  it("still idles out when every scope it pruned stays empty", async () => {
    const scope = repoScope("left-for-good");
    upsertSyncScope(syncScopeRegistryPath(root), scope, new Date(clockMs - 2 * HOUR));
    const controller = controllerFor({ idleExitCycles: 2 });

    expect((await controller.cycle()).idleExit).toBe(false);
    advance(120_000);
    expect(await controller.cycle()).toMatchObject({ scopes: 0, idleExit: true });
    expect(registeredDirs()).toEqual([]);
  });

  it("never restores a refused demo-fixture scope, even with queued records", async () => {
    const cacheDir = join(root, "fixture", ".serai", "cache");
    mkdirSync(cacheDir, { recursive: true });
    upsertSyncScope(syncScopeRegistryPath(root), { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, new Date(clockMs - 2 * HOUR));
    const controller = controllerFor({ idleExitCycles: 2 });

    await controller.cycle();
    queueReceipts(cacheDir, 2, "fixture-writer");
    advance(120_000);
    const outcome = await controller.cycle();

    expect(outcome).toMatchObject({ scopes: 0, idleExit: true });
    expect(registeredDirs()).toEqual([]);
  });

  // Review F3: queued work keeps a stale scope only while it moves. A corrupt pending line can never
  // drain, so without a bound one abandoned repo would keep the daemon resident forever.
  describe("queued work that stops moving", () => {
    const DAY = 24 * HOUR;

    function corruptFirstQueuedLine(cacheDir: string): void {
      const segmentsDir = join(cacheDir, "outbox.segments");
      const segment = join(segmentsDir, readdirSync(segmentsDir).sort()[0]!);
      const lines = readFileSync(segment, "utf8").split("\n");
      lines[0] = "{not json";
      writeFileSync(segment, lines.join("\n"));
    }

    function ageOutboxWrites(cacheDir: string, ageMs: number): void {
      const at = new Date(clockMs - ageMs);
      utimesSync(join(cacheDir, "outbox.seq.json"), at, at);
    }

    it("prunes a stale scope whose queued records cannot drain once nothing moved for a day, after one attempt", async () => {
      const scope = repoScope("poisoned");
      upsertSyncScope(syncScopeRegistryPath(root), scope, new Date(clockMs - 2 * DAY));
      queueReceipts(scope.cacheDir, 2, "poisoned");
      corruptFirstQueuedLine(scope.cacheDir);
      ageOutboxWrites(scope.cacheDir, DAY + HOUR);
      const controller = controllerFor({ idleExitCycles: 2 });

      // First cycle: this daemon has never tried to drain it, so it gets one attempt.
      expect((await controller.cycle()).scopes).toBe(1);
      expect(outboxPendingDepth(scope.cacheDir)).toBe(2);

      advance(120_000);
      expect(await controller.cycle()).toMatchObject({ scopes: 0, idleExit: false });
      expect(registeredDirs()).toEqual([]);
      expect(logs.some((line) => line.startsWith(`pruned scope ${scope.cacheDir} with 2 undrainable queued record(s)`)
        && line.includes(`hub cache triage-outbox --cacheDir ${scope.cacheDir} --json`)
        && line.includes("inspect it (dry-run)"))).toBe(true);

      // Nothing new was written, so it stays pruned and the daemon idles out.
      advance(120_000);
      expect(await controller.cycle()).toMatchObject({ scopes: 0, idleExit: true });
      expect(registeredDirs()).toEqual([]);
    });

    it("restores a stalled scope only when new records are written after the prune", async () => {
      const scope = repoScope("poisoned-then-busy");
      upsertSyncScope(syncScopeRegistryPath(root), scope, new Date(clockMs - 2 * DAY));
      queueReceipts(scope.cacheDir, 2, "poisoned");
      corruptFirstQueuedLine(scope.cacheDir);
      ageOutboxWrites(scope.cacheDir, DAY + HOUR);
      const controller = controllerFor({ idleExitCycles: 5 });

      await controller.cycle();
      advance(120_000);
      await controller.cycle();
      expect(registeredDirs()).toEqual([]);

      advance(120_000);
      queueReceipts(scope.cacheDir, 1, "someone-came-back");
      await controller.cycle();

      expect(registeredDirs()).toEqual([scope.cacheDir]);
      expect(logs).toContain(`restored scope ${scope.cacheDir}: 1 outbox record(s) were queued after it was pruned`);
    });

    it("keeps a stale scope whose queued records are still being written, however long the drain has stalled", async () => {
      const scope = repoScope("still-written");
      upsertSyncScope(syncScopeRegistryPath(root), scope, new Date(clockMs - 2 * DAY));
      queueReceipts(scope.cacheDir, 2, "writer");
      corruptFirstQueuedLine(scope.cacheDir);
      ageOutboxWrites(scope.cacheDir, 10 * 60_000); // a write 10 minutes ago
      const controller = controllerFor({ idleExitCycles: 2 });

      await controller.cycle();
      advance(120_000);
      ageOutboxWrites(scope.cacheDir, 5 * 60_000);
      const outcome = await controller.cycle();

      expect(outcome).toMatchObject({ scopes: 1, idleExit: false });
      expect(registeredDirs()).toEqual([scope.cacheDir]);
    });

    it("does not count a compaction-only seq sidecar rewrite as new queued work", async () => {
      const scope = repoScope("compacted-but-stalled");
      upsertSyncScope(syncScopeRegistryPath(root), scope, new Date(clockMs - 2 * DAY));
      queueReceipts(scope.cacheDir, 2, "poisoned");
      corruptFirstQueuedLine(scope.cacheDir);
      ageOutboxWrites(scope.cacheDir, DAY + HOUR);
      const controller = controllerFor({ idleExitCycles: 2 });

      expect((await controller.cycle()).scopes).toBe(1);
      // A drain/compaction may rewrite the seq sidecar even though committedSeq did not advance.
      ageOutboxWrites(scope.cacheDir, 0);
      advance(120_000);

      expect(await controller.cycle()).toMatchObject({ scopes: 0, idleExit: false });
      expect(registeredDirs()).toEqual([]);
    });

    it("still counts a new record (committed high-water advance) as movement for a day-stalled scope", async () => {
      const scope = repoScope("stalled-then-written");
      upsertSyncScope(syncScopeRegistryPath(root), scope, new Date(clockMs - 2 * DAY));
      queueReceipts(scope.cacheDir, 2, "poisoned");
      corruptFirstQueuedLine(scope.cacheDir);
      ageOutboxWrites(scope.cacheDir, DAY + HOUR);
      const controller = controllerFor({ idleExitCycles: 2 });

      expect((await controller.cycle()).scopes).toBe(1);
      advance(120_000);
      queueReceipts(scope.cacheDir, 1, "writer-returned");
      // Pin the sidecar mtime back to the stale age: only the committedSeq advance can keep the scope.
      ageOutboxWrites(scope.cacheDir, DAY + HOUR);

      expect(await controller.cycle()).toMatchObject({ scopes: 1, idleExit: false });
      expect(registeredDirs()).toEqual([scope.cacheDir]);
      expect(logs.some((line) => line.startsWith(`pruned scope ${scope.cacheDir}`))).toBe(false);
    });
  });

  // Review N3: a refused demo scope must not first be announced as "kept" for its queued work.
  it("never reports a refused demo-fixture scope as kept for queued work", async () => {
    const cacheDir = join(root, "fixture-with-queue", ".serai", "cache");
    upsertSyncScope(syncScopeRegistryPath(root), { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, new Date(clockMs - 2 * HOUR));
    queueReceipts(cacheDir, 2, "fixture-writer");
    const controller = controllerFor({ idleExitCycles: 1 });

    expect(await controller.cycle()).toMatchObject({ scopes: 0, idleExit: true });
    expect(logs.filter((line) => line.startsWith("kept scope"))).toEqual([]);
  });

  // Review F5: a daemon whose pidfile was taken over mid-cycle (a stale-heartbeat reclaim after a
  // laptop wake) must stop replaying at the next slice boundary, not after the rest of the budget.
  it("stops draining at the next slice boundary once another daemon owns the pidfile", async () => {
    const scope = repoScope("taken-over-mid-drain");
    upsertSyncScope(syncScopeRegistryPath(root), scope, new Date(clockMs));
    queueReceipts(scope.cacheDir, 300, "taken-over");
    class TakeoverOnFirstFlush extends FakeCloudStore {
      override async flush(options?: { signal?: AbortSignal }): Promise<void> {
        if (this.flushCount === 0) {
          const current = readDaemonPidRecord(daemonPidfilePath(root))!;
          writeFileSync(daemonPidfilePath(root), JSON.stringify({ ...current, startedAt: new Date(clockMs + 1).toISOString() }));
        }
        await super.flush(options);
      }
    }
    const store = new TakeoverOnFirstFlush(createEmptyDataset(), createDemoDataset());
    const controller = controllerFor({ store: store as unknown as SyncDaemonStore });

    await controller.cycle();

    expect(store.flushCount).toBe(1);
    expect(outboxPendingDepth(scope.cacheDir)).toBe(200);
  });

  it("prunes with a locked read-modify-write, so a registration written mid-cycle survives", async () => {
    const busy = repoScope("busy");
    const quiet = repoScope("quiet");
    const newcomer = repoScope("newcomer");
    upsertSyncScope(syncScopeRegistryPath(root), busy, new Date(clockMs - 2 * HOUR));
    upsertSyncScope(syncScopeRegistryPath(root), quiet, new Date(clockMs - 2 * HOUR));
    queueReceipts(busy.cacheDir, 1, "busy-writer");
    const controller = createSyncDaemonController({
      pidPath: daemonPidfilePath(root),
      registryPath: syncScopeRegistryPath(root),
      store: new FakeCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore,
      now: () => new Date(clockMs),
      // The "kept" line is logged between the registry read and the prune write: a hook
      // registering another repo at exactly that moment is the race a blind rewrite clobbered.
      log: (line) => {
        if (line.startsWith("kept scope")) upsertSyncScope(syncScopeRegistryPath(root), newcomer, new Date(clockMs));
      },
      scopeMaxAgeMs: HOUR,
      idleExitCycles: 3
    });
    controller.acquire();

    await controller.cycle();

    expect(registeredDirs().sort()).toEqual([busy.cacheDir, newcomer.cacheDir].sort());
  });
});

describe("runSyncDaemon — demo-fixture scope refusal wiring (A77)", () => {
  async function capturedRefusal(options: { demoMode?: boolean; runtimeMode?: string }): Promise<boolean | undefined> {
    const signals = captureNewSignalListeners();
    const savedMode = process.env.SERAI_RUNTIME_MODE;
    if (options.runtimeMode === undefined) delete process.env.SERAI_RUNTIME_MODE;
    else process.env.SERAI_RUNTIME_MODE = options.runtimeMode;
    let refuse: boolean | undefined;
    const controller: SyncDaemonController = {
      acquire: vi.fn(() => true),
      cycle: vi.fn(async () => ({ scopes: 0, idleExit: true, takenOver: false })),
      heartbeat: vi.fn((): WriteDaemonHeartbeatResult => "written"),
      workspaceIds: vi.fn(() => []),
      release: vi.fn()
    };
    try {
      await runSyncDaemon({
        homeDir: root,
        store: new FakeCloudStore(createEmptyDataset(), createEmptyDataset()) as unknown as SyncDaemonStore,
        realtimeClient: { channel: vi.fn(), removeChannel: vi.fn() },
        skillWatch: false,
        createController: (deps) => {
          refuse = deps.refuseDemoScopes;
          return controller;
        },
        ...(options.demoMode !== undefined ? { demoMode: options.demoMode } : {})
      });
      return refuse;
    } finally {
      if (savedMode === undefined) delete process.env.SERAI_RUNTIME_MODE;
      else process.env.SERAI_RUNTIME_MODE = savedMode;
      signals.cleanup();
    }
  }

  it.each([
    ["a production daemon (no demo mode) refuses demo scopes", {}, true],
    ["SERAI_RUNTIME_MODE=demo serves them", { runtimeMode: "demo" }, false],
    ["an explicit demoMode seam serves them", { demoMode: true }, false],
    ["demoMode=false refuses them despite a demo env", { demoMode: false, runtimeMode: "demo" }, true]
  ] as const)("%s", async (_label, options, expected) => {
    expect(await capturedRefusal(options)).toBe(expected);
  });
});

describe("ensureSyncDaemon", () => {
  it("registers the scope and spawns the daemon when none is live", async () => {
    const spawned: { surface: string; homeDir: string }[] = [];
    const scope: SyncScope = { cacheDir: join(root, "repo", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };

    const result = await ensureSyncDaemon({
      surface: "codex",
      scope,
      homeDir: root,
      now: new Date("2026-06-16T10:00:00.000Z"),
      spawnDaemon: (surface, homeDir) => spawned.push({ surface, homeDir })
    });

    expect(result).toEqual({ registered: true, daemonLive: false, spawned: true });
    expect(spawned).toEqual([{ surface: "codex", homeDir: root }]);
    const registry = readSyncScopeRegistry(syncScopeRegistryPath(root));
    expect(registry.scopes.map((entry) => entry.cacheDir)).toEqual([scope.cacheDir]);
  });

  it("registers but does not spawn when a live daemon already holds the pidfile", async () => {
    const now = new Date("2026-06-16T10:00:00.000Z");
    acquireDaemonLock(daemonPidfilePath(root), now); // a live holder (our own pid, fresh heartbeat)
    const spawned: unknown[] = [];
    const scope: SyncScope = { cacheDir: join(root, "repo", ".serai", "cache"), workspaceId: "ws_demo" };

    const result = await ensureSyncDaemon({
      surface: "codex",
      scope,
      homeDir: root,
      now,
      spawnDaemon: () => spawned.push(true)
    });

    expect(result).toEqual({ registered: true, daemonLive: true, spawned: false });
    expect(spawned).toHaveLength(0);
    expect(readSyncScopeRegistry(syncScopeRegistryPath(root)).scopes).toHaveLength(1);
  });

  it("skips the registry rewrite when a live daemon already has a fresh matching scope", async () => {
    const registeredAt = new Date("2026-06-16T10:00:00.000Z");
    const now = new Date("2026-06-16T10:00:20.000Z");
    acquireDaemonLock(daemonPidfilePath(root), registeredAt);
    const spawned: unknown[] = [];
    const scope: SyncScope = { cacheDir: join(root, "repo", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };
    upsertSyncScope(syncScopeRegistryPath(root), scope, registeredAt);

    const result = await ensureSyncDaemon({
      surface: "codex",
      scope,
      homeDir: root,
      now,
      spawnDaemon: () => spawned.push(true)
    });

    expect(result).toEqual({ registered: true, daemonLive: true, spawned: false });
    expect(spawned).toHaveLength(0);
    expect(readSyncScopeRegistry(syncScopeRegistryPath(root)).scopes[0]?.lastSeenAt).toBe(registeredAt.toISOString());
  });

  it("refreshes a stale live-daemon scope registration without spawning", async () => {
    const registeredAt = new Date("2026-06-16T09:59:00.000Z");
    const now = new Date("2026-06-16T10:00:00.000Z");
    acquireDaemonLock(daemonPidfilePath(root), now);
    const spawned: unknown[] = [];
    const scope: SyncScope = { cacheDir: join(root, "repo", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };
    upsertSyncScope(syncScopeRegistryPath(root), scope, registeredAt);

    const result = await ensureSyncDaemon({
      surface: "codex",
      scope,
      homeDir: root,
      now,
      spawnDaemon: () => spawned.push(true)
    });

    expect(result).toEqual({ registered: true, daemonLive: true, spawned: false });
    expect(spawned).toHaveLength(0);
    expect(readSyncScopeRegistry(syncScopeRegistryPath(root)).scopes[0]?.lastSeenAt).toBe(now.toISOString());
  });
});

describe("cycleMadePushProgress — honest heartbeat progress signal", () => {
  function result(overrides: Partial<SyncCycleResult>): SyncCycleResult {
    return {
      scopes: 0, workspaces: 0, pushed: 0, persisted: 0, embeddingsPulled: 0,
      failureSearches: 0, failureSearchMerged: 0, results: [], errors: [], ...overrides
    };
  }

  it("is progress when the cycle pushed at least one operation", () => {
    expect(cycleMadePushProgress(result({ pushed: 3 }), [])).toBe(true);
  });

  it("is NOT progress when any scope's drain deferred", () => {
    const scope: SyncScope = { cacheDir: join(root, "deferred", ".serai", "cache"), workspaceId: "ws" };
    const results = [{ scope, persisted: false, drained: { pushed: 0, skipped: 0, lastSeq: 0, deferred: true, errors: [] } }];
    expect(cycleMadePushProgress(result({ pushed: 0, results }), [scope])).toBe(false);
  });

  it("is progress when nothing pushed but every outbox is verifiably empty (up to date)", () => {
    const scope: SyncScope = { cacheDir: join(root, "empty", ".serai", "cache"), workspaceId: "ws" };
    mkdirSync(scope.cacheDir, { recursive: true });
    expect(cycleMadePushProgress(result({ pushed: 0 }), [scope])).toBe(true);
  });

  it("is NOT progress when nothing pushed and an outbox still has pending records", () => {
    const scope: SyncScope = { cacheDir: join(root, "backlog", ".serai", "cache"), workspaceId: "ws" };
    mkdirSync(scope.cacheDir, { recursive: true });
    appendOutboxRecord(scope.cacheDir, "appendReceipt", [{ id: "still-pending" }]);
    expect(cycleMadePushProgress(result({ pushed: 0 }), [scope])).toBe(false);
  });
});

describe("ensureSyncDaemon — honest-heartbeat wedge recovery", () => {
  const now = new Date("2026-07-18T10:00:00.000Z");

  function writePidRecord(record: Record<string, unknown>): void {
    const pidPath = daemonPidfilePath(root);
    mkdirSync(dirname(pidPath), { recursive: true });
    writeFileSync(pidPath, JSON.stringify(record));
  }
  function scopeWith(pending: boolean): SyncScope {
    const scope: SyncScope = { cacheDir: join(root, "repo", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };
    mkdirSync(scope.cacheDir, { recursive: true });
    if (pending) appendOutboxRecord(scope.cacheDir, "appendReceipt", [{ id: "pending-hook-event" }]);
    return scope;
  }
  const wedgedRecord = () => ({
    pid: process.pid,                                                          // alive
    startedAt: new Date(now.getTime() - 5 * 60 * 60_000).toISOString(),
    heartbeatAt: now.toISOString(),                                           // FRESH heartbeat
    lastSuccessfulPushAt: new Date(now.getTime() - DEFAULT_DAEMON_PUSH_WEDGE_MS - 60_000).toISOString() // STALE push
  });

  it("kills and respawns a live-but-push-wedged daemon when this scope has a backlog", async () => {
    const scope = scopeWith(true);
    writePidRecord(wedgedRecord());
    const spawned: unknown[] = [];
    const terminated: number[] = [];

    const result = await ensureSyncDaemon({
      surface: "codex", scope, homeDir: root, now,
      spawnDaemon: () => spawned.push(true),
      terminateDaemon: (pid) => terminated.push(pid),
      probeBackend: async () => true
    });

    expect(result).toMatchObject({ registered: true, daemonLive: false, spawned: true, replacedWedged: true });
    expect(terminated).toEqual([process.pid]);                    // the wedged holder was signalled
    expect(existsSync(daemonPidfilePath(root))).toBe(false);      // pidfile dropped so the respawn can acquire
    expect(spawned).toHaveLength(1);
    expect(readSyncScopeRegistry(syncScopeRegistryPath(root)).scopes.map((s) => s.cacheDir)).toContain(scope.cacheDir);
  });

  // Review F9 (REVIEW-B): a demo-fixture scope that targets a cache dir bound to a real scope is not
  // registered (upsertSyncScope keeps the real one). ensureSyncDaemon used to report registered:true
  // anyway, and it could even replace the daemon that serves the real scope.
  describe("a demo-fixture scope refused in favour of the real registration", () => {
    const realScope = (cacheDir: string): SyncScope => ({
      cacheDir,
      workspaceId: "5e1a0001-0000-4000-8000-000000000001",
      projectId: "5e1a0002-0000-4000-8000-000000000002"
    });

    it("reports the refusal and neither spawns nor touches the registry when no daemon is live", async () => {
      const demo = scopeWith(false);
      upsertSyncScope(syncScopeRegistryPath(root), realScope(demo.cacheDir), now);
      const before = readFileSync(syncScopeRegistryPath(root), "utf8");

      const result = await ensureSyncDaemon({
        surface: "codex", scope: demo, homeDir: root, now,
        spawnDaemon: () => { throw new Error("must not spawn for a refused demo scope"); },
        probeBackend: async () => true
      });

      expect(result).toEqual({ registered: false, daemonLive: false, spawned: false, skippedReason: "demo-scope-refused" });
      expect(readFileSync(syncScopeRegistryPath(root), "utf8")).toBe(before);
    });

    it("never replaces a push-wedged daemon on behalf of a refused demo scope", async () => {
      const demo = scopeWith(true);
      upsertSyncScope(syncScopeRegistryPath(root), realScope(demo.cacheDir), now);
      writePidRecord(wedgedRecord());
      const terminated: number[] = [];

      const result = await ensureSyncDaemon({
        surface: "codex", scope: demo, homeDir: root, now,
        spawnDaemon: () => { throw new Error("must not spawn for a refused demo scope"); },
        terminateDaemon: (pid) => terminated.push(pid),
        probeBackend: async () => true
      });

      expect(result).toEqual({ registered: false, daemonLive: true, spawned: false, skippedReason: "demo-scope-refused" });
      expect(terminated).toEqual([]);
      expect(existsSync(daemonPidfilePath(root))).toBe(true);
      expect(readSyncScopeRegistry(syncScopeRegistryPath(root)).scopes).toEqual([
        expect.objectContaining(realScope(demo.cacheDir))
      ]);
    });
  });

  it("does NOT replace a wedged-looking daemon when this scope's outbox is empty", async () => {
    const scope = scopeWith(false);
    writePidRecord(wedgedRecord());
    const terminated: number[] = [];

    const result = await ensureSyncDaemon({
      surface: "codex", scope, homeDir: root, now,
      spawnDaemon: () => { throw new Error("must not spawn"); },
      terminateDaemon: (pid) => terminated.push(pid)
    });

    expect(result).toMatchObject({ daemonLive: true, spawned: false });
    expect(result.replacedWedged).toBeUndefined();
    expect(terminated).toEqual([]);
    expect(existsSync(daemonPidfilePath(root))).toBe(true);
  });

  it("does NOT replace a healthy daemon with fresh push progress even under a backlog", async () => {
    const scope = scopeWith(true);
    writePidRecord({
      pid: process.pid,
      startedAt: new Date(now.getTime() - 60_000).toISOString(),
      heartbeatAt: now.toISOString(),
      lastSuccessfulPushAt: new Date(now.getTime() - 30_000).toISOString() // fresh push
    });
    const terminated: number[] = [];

    const result = await ensureSyncDaemon({
      surface: "codex", scope, homeDir: root, now,
      spawnDaemon: () => {},
      terminateDaemon: (pid) => terminated.push(pid)
    });

    expect(result.replacedWedged).toBeUndefined();
    expect(terminated).toEqual([]);
  });
});

// --- D3 (2026-07-04 sync-daemon multiplication) regression coverage ---------

describe("heartbeat cadence invariant (D3)", () => {
  it("beats comfortably faster than the liveness TTL so a few missed beats are tolerated", () => {
    // The pile-up bug bound liveness to the (unbounded) work cycle; the fix beats on an
    // independent, much shorter interval. Pin the coherence so nobody re-couples them.
    expect(DEFAULT_HEARTBEAT_INTERVAL_MS).toBeLessThan(DEFAULT_HEARTBEAT_TTL_MS);
    expect(DEFAULT_HEARTBEAT_INTERVAL_MS * 2).toBeLessThanOrEqual(DEFAULT_HEARTBEAT_TTL_MS);
  });
});

describe("createSyncDaemonController — heartbeat + stale-takeover (D3)", () => {
  function build(overrides: Partial<{ idleExitCycles: number; scopeMaxAgeMs: number }> = {}): SyncDaemonController {
    const store = new FakeCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;
    return createSyncDaemonController({
      pidPath: daemonPidfilePath(root),
      registryPath: syncScopeRegistryPath(root),
      store,
      now: () => new Date("2026-07-04T10:00:00.000Z"),
      log: () => {},
      scopeMaxAgeMs: overrides.scopeMaxAgeMs ?? 3_600_000,
      idleExitCycles: overrides.idleExitCycles ?? 2
    });
  }

  it("heartbeat() writes a fresh beat and reports 'written' while we own the pidfile", () => {
    const controller = build();
    expect(controller.acquire()).toBe(true);
    expect(controller.heartbeat()).toBe("written");
    expect(isDaemonLive(daemonPidfilePath(root), new Date("2026-07-04T10:00:00.000Z"))).toBe(true);
  });

  it("heartbeat() reports 'taken-over' and cycle() surfaces takenOver when a live newcomer reclaims the pidfile, never clobbering it", async () => {
    const pidPath = daemonPidfilePath(root);
    const cacheDir = join(root, "repo", ".serai", "cache");
    upsertSyncScope(syncScopeRegistryPath(root), { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, new Date("2026-07-04T10:00:00.000Z"));
    const controller = build();
    expect(controller.acquire()).toBe(true);
    expect(controller.heartbeat()).toBe("written");

    // A real idle child stands in for a live newcomer that reclaimed our (stale) lock and rewrote
    // the pidfile. Its pid answers the production liveness probe on every platform; pid 1 only
    // does on POSIX, so on Windows the newcomer read as dead and the beat reported "absent".
    const newcomer = await spawnLiveForeignProcess();
    try {
      const foreign: DaemonPidRecord = { pid: newcomer.pid, startedAt: "2026-07-04T10:01:00.000Z", heartbeatAt: "2026-07-04T10:01:00.000Z" };
      writeFileSync(pidPath, JSON.stringify(foreign));

      expect(controller.heartbeat()).toBe("taken-over");
      const outcome = await controller.cycle();
      expect(outcome.takenOver).toBe(true);
      expect(readDaemonPidRecord(pidPath)).toEqual(foreign); // newcomer's pidfile untouched

      controller.release();
      expect(readDaemonPidRecord(pidPath)).toEqual(foreign); // release never unlinks a foreign lock
    } finally {
      await newcomer.stop();
    }
  });
});

describe("runSyncDaemon — independent heartbeat timer (D3 liveness decoupled from cycles)", () => {
  it("runs the observe-only cycle callback after the controller completes", async () => {
    const signals = captureNewSignalListeners();
    const outcome = { scopes: 1, idleExit: true, takenOver: false };
    const controller: SyncDaemonController = {
      acquire: vi.fn(() => true),
      cycle: vi.fn(async () => outcome),
      heartbeat: vi.fn((): WriteDaemonHeartbeatResult => "written"),
      workspaceIds: vi.fn(() => []),
      release: vi.fn()
    };
    const store = new FakeCloudStore(createEmptyDataset(), createEmptyDataset()) as unknown as SyncDaemonStore;
    const realtimeClient: RealtimeClientLike = { channel: vi.fn(), removeChannel: vi.fn() };
    const onCycle = vi.fn();
    try {
      await expect(runSyncDaemon({
        homeDir: root,
        store,
        realtimeClient,
        createController: () => controller,
        onCycle
      })).resolves.toEqual({ started: true });
      expect(onCycle).toHaveBeenCalledWith({ store, outcome });
    } finally {
      signals.cleanup();
    }
  });

  it("keeps the pidfile heartbeat fresh between cycles so a slow/idle daemon never reads stale", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-04T00:00:00.000Z"));
    const signals = captureNewSignalListeners();
    const pidPath = daemonPidfilePath(root);
    const store = new FakeCloudStore(createEmptyDataset(), createEmptyDataset()) as unknown as SyncDaemonStore;
    const realtimeClient: RealtimeClientLike = { channel: vi.fn(), removeChannel: vi.fn() };
    let daemon: Promise<Awaited<ReturnType<typeof runSyncDaemon>>> | undefined;

    try {
      daemon = runSyncDaemon({
        homeDir: root,
        // Work cycle parked far in the future: the ONLY thing refreshing liveness across
        // the window under test is the independent heartbeat timer, never a cycle.
        ttlMs: 10_000_000,
        heartbeatIntervalMs: 30_000,
        idleExitCycles: 1_000, // never idle-exit during the test
        store,
        realtimeClient,
        onForceExit: () => {}
      });
      await flushDaemonMicrotasks(); // initial (empty-registry) cycle beats once at t=0
      expect(isDaemonLive(pidPath, new Date("2026-07-04T00:00:00.000Z"))).toBe(true);

      // Advance 100s PAST the 90s liveness TTL with no cycle in between. Independent beats
      // land at 30/60/90s.
      await vi.advanceTimersByTimeAsync(100_000);
      await flushDaemonMicrotasks();

      // Last beat was t=90s (age 10s < 90s TTL) ⇒ still live. Without the independent timer
      // the only beat would be the t=0 cycle beat ⇒ 100s > 90s ⇒ a healthy daemon reads DEAD
      // and any hook fire would spawn a duplicate (the 2026-07-04 pile-up).
      expect(readDaemonPidRecord(pidPath)?.heartbeatAt).toBe("2026-07-04T00:01:30.000Z");
      expect(isDaemonLive(pidPath, new Date("2026-07-04T00:01:40.000Z"))).toBe(true);
    } finally {
      signals.fire("SIGTERM");
      if (daemon) await daemon.catch(() => undefined);
      signals.cleanup();
      vi.useRealTimers();
    }
  });

  it("shuts down when the heartbeat timer observes a live-newcomer takeover", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-04T00:00:00.000Z"));
    const signals = captureNewSignalListeners();
    let beats = 0;
    const controller: SyncDaemonController = {
      acquire: vi.fn(() => true),
      cycle: vi.fn(async () => ({ scopes: 0, idleExit: false, takenOver: false })),
      // First beat writes; the second observes a live newcomer holding the pidfile.
      heartbeat: vi.fn((): WriteDaemonHeartbeatResult => (++beats >= 2 ? "taken-over" : "written")),
      workspaceIds: vi.fn(() => []),
      release: vi.fn()
    };
    const store = new FakeCloudStore(createEmptyDataset(), createEmptyDataset()) as unknown as SyncDaemonStore;
    const realtimeClient: RealtimeClientLike = { channel: vi.fn(), removeChannel: vi.fn() };
    let daemon: Promise<Awaited<ReturnType<typeof runSyncDaemon>>> | undefined;

    try {
      daemon = runSyncDaemon({
        homeDir: root,
        ttlMs: 10_000_000,
        heartbeatIntervalMs: 1_000,
        idleExitCycles: 1_000,
        store,
        realtimeClient,
        onForceExit: () => {},
        createController: () => controller
      });
      await flushDaemonMicrotasks();

      await vi.advanceTimersByTimeAsync(2_000); // two beats: written, then taken-over ⇒ stop()
      await flushDaemonMicrotasks();

      await expect(daemon).resolves.toEqual({ started: true });
      expect(controller.release).toHaveBeenCalledTimes(1);
    } finally {
      signals.fire("SIGTERM");
      if (daemon) await daemon.catch(() => undefined);
      signals.cleanup();
      vi.useRealTimers();
    }
  });

  // SYNCDAEMON-0924-WEDGE: at 14:44Z a cycle hung after its drain and refresh. The independent
  // heartbeat kept the pidfile fresh, so for 95 minutes the daemon looked alive while it drained
  // nothing and the outbox grew from about 1,300 to 5,767. The watchdog turns that silent hang into
  // an ordinary stop.
  describe("hung-cycle watchdog", () => {
    function hangingController(secondCycle: () => Promise<{ scopes: number; idleExit: boolean; takenOver: boolean }>): SyncDaemonController {
      let cycles = 0;
      return {
        acquire: vi.fn(() => true),
        cycle: vi.fn(() => (++cycles === 1 ? Promise.resolve({ scopes: 1, idleExit: false, takenOver: false }) : secondCycle())),
        heartbeat: vi.fn((): WriteDaemonHeartbeatResult => "written"),
        workspaceIds: vi.fn(() => []),
        release: vi.fn()
      };
    }

    // The watchdog measures cycle age on a monotonic clock. Tests drive that clock explicitly and
    // advance it together with the fake timers, one small step at a time, the way an awake host does.
    const mono = { ms: 0 };
    async function tick(totalMs: number): Promise<void> {
      for (let elapsed = 0; elapsed < totalMs; elapsed += 500) {
        mono.ms += 500;
        await vi.advanceTimersByTimeAsync(500);
      }
    }

    // The respawn seam is always injected: a watchdog stop in this block must never reach the real
    // contained spawn, which would launch a detached `hub sync-daemon` from the test process.
    async function runWith(
      controller: SyncDaemonController,
      onForceExit: () => void,
      respawnAfterWatchdog: () => boolean | void = vi.fn(() => false)
    ) {
      return runSyncDaemon({
        homeDir: root,
        ttlMs: 1_000, // the TTL tick at 1 s starts cycle two
        heartbeatIntervalMs: 1_000,
        idleExitCycles: 1_000,
        cycleWatchdogMs: 5_000,
        forceExitGraceMs: 2_000,
        skillWatch: false,
        monotonicNowMs: () => mono.ms,
        store: new FakeCloudStore(createEmptyDataset(), createEmptyDataset()) as unknown as SyncDaemonStore,
        realtimeClient: { channel: vi.fn(), removeChannel: vi.fn() },
        onForceExit,
        respawnAfterWatchdog,
        createController: () => controller
      });
    }

    beforeEach(() => {
      mono.ms = 1_000_000;
    });

    it("stops a daemon whose cycle stays in flight past the watchdog, then force-exits after the grace", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-09-24T14:43:50.000Z"));
      const signals = captureNewSignalListeners();
      const controller = hangingController(() => new Promise(() => {}));
      const onForceExit = vi.fn();
      // `false` is the contained spawner's spawn-window/lock refusal result.
      const respawnAfterWatchdog = vi.fn(() => false);
      let daemon: Promise<Awaited<ReturnType<typeof runSyncDaemon>>> | undefined;
      try {
        daemon = runWith(controller, onForceExit, respawnAfterWatchdog);
        await flushDaemonMicrotasks();
        // A TTL tick within the first two seconds starts cycle two, which never settles.
        await tick(2_000);
        expect(controller.cycle).toHaveBeenCalledTimes(2);

        // At most 4 s into the hung cycle: still under the 5 s watchdog.
        await tick(3_000);
        expect(controller.release).not.toHaveBeenCalled();

        // At least 8 s into it: past the watchdog, so the next beat stops the daemon.
        await tick(5_000);
        await flushDaemonMicrotasks();

        await expect(daemon).resolves.toEqual({ started: true, reason: "cycle-watchdog" });
        expect(controller.release).toHaveBeenCalledTimes(1);
        expect(readFileSync(daemonLogPath(root), "utf8"))
          .toMatch(/cycle in flight for \d+ms, past the 5000ms watchdog; stopping before spawning a fresh daemon/);
        expect(respawnAfterWatchdog).toHaveBeenCalledOnce();
        expect(readFileSync(daemonLogPath(root), "utf8")).toContain("successor spawn refused (spawn window/lock)");
        // The hung cycle keeps no real handle here, so the armed force-exit fallback is what fires.
        await tick(2_000);
        expect(onForceExit).toHaveBeenCalledTimes(1);
        // A refused spawn is logged once and never retried: the stopped daemon's heartbeat is gone.
        await tick(10_000);
        expect(respawnAfterWatchdog).toHaveBeenCalledOnce();
      } finally {
        signals.fire("SIGTERM");
        if (daemon) await daemon.catch(() => undefined);
        signals.cleanup();
        vi.useRealTimers();
      }
    });

    // Review F1: libuv timers and the monotonic clock stop during a laptop sleep, the wall clock does
    // not. A healthy cycle caught by a lid-close must not look 25 minutes old on wake.
    it("does not stop a healthy cycle when the wall clock jumps across a sleep", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-09-24T14:43:50.000Z"));
      const signals = captureNewSignalListeners();
      const controller = hangingController(() => new Promise((resolve) => {
        setTimeout(() => resolve({ scopes: 1, idleExit: false, takenOver: false }), 4_000);
      }));
      let daemon: Promise<Awaited<ReturnType<typeof runSyncDaemon>>> | undefined;
      try {
        daemon = runWith(controller, () => {});
        await flushDaemonMicrotasks();
        await tick(2_000);
        expect(controller.cycle).toHaveBeenCalledTimes(2);

        // The lid closes mid-cycle: 25 min of wall clock pass, no timer and no monotonic time do.
        vi.setSystemTime(new Date(Date.now() + 25 * 60_000));
        await tick(6_000);
        await flushDaemonMicrotasks();

        expect(controller.release).not.toHaveBeenCalled();
        expect(existsSync(daemonLogPath(root)) ? readFileSync(daemonLogPath(root), "utf8") : "").not.toMatch(/watchdog/);
      } finally {
        signals.fire("SIGTERM");
        if (daemon) await daemon.catch(() => undefined);
        signals.cleanup();
        vi.useRealTimers();
      }
    });

    it("leaves a slow cycle alone while it finishes under the watchdog", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-09-24T14:43:50.000Z"));
      const signals = captureNewSignalListeners();
      const controller = hangingController(() => new Promise((resolve) => {
        setTimeout(() => resolve({ scopes: 1, idleExit: false, takenOver: false }), 4_000);
      }));
      let daemon: Promise<Awaited<ReturnType<typeof runSyncDaemon>>> | undefined;
      try {
        daemon = runWith(controller, () => {});
        await flushDaemonMicrotasks();
        await tick(9_000);
        await flushDaemonMicrotasks();

        expect(controller.release).not.toHaveBeenCalled();
        expect(existsSync(daemonLogPath(root)) ? readFileSync(daemonLogPath(root), "utf8") : "").not.toMatch(/watchdog/);
      } finally {
        signals.fire("SIGTERM");
        if (daemon) await daemon.catch(() => undefined);
        signals.cleanup();
        vi.useRealTimers();
      }
    });

    // SYNCDAEMON-0924-WEDGE follow-up: the 09-24 watchdog line could not say where the cycle hung.
    it("names the phase a hung cycle is stuck in, with the phases it already finished", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-09-24T14:43:50.000Z"));
      const signals = captureNewSignalListeners();
      const cacheDir = join(root, "repo", ".serai", "cache");
      upsertSyncScope(syncScopeRegistryPath(root), { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, new Date());
      writeAgentConfig(root, {
        token: "TEST_ONLY_NOT_A_CREDENTIAL",
        agentId: "agent_codex",
        enrollmentId: "enr_test",
        surface: "codex",
        hubUrl: "https://app.serai.run",
        createdAt: "2026-09-24T00:00:00.000Z"
      }, "codex");
      let releaseMaintenance: (value: RetrievalMaintenanceRunResult) => void = () => {};
      const store = Object.assign(new FakeCloudStore(createEmptyDataset(), createDemoDataset()), {
        runRetrievalMaintenance: () => new Promise<RetrievalMaintenanceRunResult>((resolve) => {
          releaseMaintenance = resolve;
        })
      });
      const respawnAfterWatchdog = vi.fn(() => false);
      let daemon: Promise<Awaited<ReturnType<typeof runSyncDaemon>>> | undefined;
      try {
        // The real controller: the startup cycle refreshes, persists, then hangs in maintenance.
        daemon = runSyncDaemon({
          homeDir: root,
          ttlMs: 1_000_000,
          heartbeatIntervalMs: 1_000,
          idleExitCycles: 1_000,
          cycleWatchdogMs: 5_000,
          forceExitGraceMs: 2_000,
          // Budgets past the watchdog, so the watchdog sees the hang before the timeout ends it.
          phaseTimeouts: { maintenanceMs: 60_000, embeddingMs: 60_000 },
          skillWatch: false,
          demoMode: true,
          surface: "codex",
          monotonicNowMs: () => mono.ms,
          store: store as unknown as SyncDaemonStore,
          realtimeClient: { channel: vi.fn(), removeChannel: vi.fn() },
          onForceExit: vi.fn(),
          respawnAfterWatchdog
        });
        await flushDaemonMicrotasks();
        await tick(8_000);
        await flushDaemonMicrotasks();

        const log = readFileSync(daemonLogPath(root), "utf8");
        expect(log).toMatch(
          /cycle in flight for \d+ms, past the 5000ms watchdog; stopping before spawning a fresh daemon; stuck in phase retrieval-maintenance for \d+ms phasesMs=cycle:\d+,drain:\d+,refresh:ws_demo\/proj_serai:\d+,tuning:\d+,failure-search:\d+,persist:\d+,retrieval-maintenance:\d+\n/
        );
        expect(respawnAfterWatchdog).toHaveBeenCalledOnce();
      } finally {
        signals.fire("SIGTERM");
        releaseMaintenance({ ran: false, tables: 0, embedded: 0, tokensEmbedded: 0, deferred: 0, degraded: [], stamped: false });
        if (daemon) {
          // The released pass lets the startup cycle finish against the stopped daemon.
          for (let step = 0; step < 5; step += 1) await vi.advanceTimersByTimeAsync(100);
          await daemon.catch(() => undefined);
        }
        signals.cleanup();
        vi.useRealTimers();
      }
    });

    it("names the generic cycle phase when the controller reports none", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-09-24T14:43:50.000Z"));
      const signals = captureNewSignalListeners();
      const controller = hangingController(() => new Promise(() => {}));
      let daemon: Promise<Awaited<ReturnType<typeof runSyncDaemon>>> | undefined;
      try {
        daemon = runWith(controller, vi.fn());
        await flushDaemonMicrotasks();
        await tick(10_000);
        await flushDaemonMicrotasks();
        await expect(daemon).resolves.toEqual({ started: true, reason: "cycle-watchdog" });
        expect(readFileSync(daemonLogPath(root), "utf8")).toMatch(/; stuck in phase cycle for \d+ms phasesMs=cycle:\d+\n/);
      } finally {
        signals.fire("SIGTERM");
        if (daemon) await daemon.catch(() => undefined);
        signals.cleanup();
        vi.useRealTimers();
      }
    });

    it("keeps the default watchdog well above a healthy cycle and below the 30 min push-wedge replacement", () => {
      expect(DEFAULT_SYNC_CYCLE_WATCHDOG_MS).toBeGreaterThanOrEqual(10 * DEFAULT_SYNC_DAEMON_CYCLE_INTERVAL_MS);
      expect(DEFAULT_SYNC_CYCLE_WATCHDOG_MS).toBeLessThan(DEFAULT_DAEMON_PUSH_WEDGE_MS);
    });
  });

  // Regression for the three-day orphans (2026-07-30 -> 2026-08-03): a bench harness pointed
  // HOME at a throwaway directory, spawned daemons, then deleted the directory. Nothing in the
  // loop ever checked its OWN home, so a daemon whose home no longer exists could neither push,
  // pull, nor be found by any pidfile-shaped reaper — and idled forever. Bounded now by one
  // heartbeat interval.
  it("exits when its own home directory disappears", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-03T00:00:00.000Z"));
    const signals = captureNewSignalListeners();
    const controller: SyncDaemonController = {
      acquire: vi.fn(() => true),
      cycle: vi.fn(async () => ({ scopes: 1, idleExit: false, takenOver: false })),
      heartbeat: vi.fn((): WriteDaemonHeartbeatResult => "written"),
      workspaceIds: vi.fn(() => []),
      release: vi.fn()
    };
    const store = new FakeCloudStore(createEmptyDataset(), createEmptyDataset()) as unknown as SyncDaemonStore;
    const realtimeClient: RealtimeClientLike = { channel: vi.fn(), removeChannel: vi.fn() };
    const home = join(root, "vanishing-home");
    mkdirSync(home, { recursive: true });
    let daemon: Promise<Awaited<ReturnType<typeof runSyncDaemon>>> | undefined;

    try {
      daemon = runSyncDaemon({
        homeDir: home,
        ttlMs: 10_000_000,
        heartbeatIntervalMs: 1_000,
        idleExitCycles: 1_000,
        store,
        realtimeClient,
        onForceExit: () => {},
        createController: () => controller
      });
      await flushDaemonMicrotasks();

      // Still healthy while the home exists: a beat passes and it keeps running.
      await vi.advanceTimersByTimeAsync(1_000);
      await flushDaemonMicrotasks();
      expect(controller.release).not.toHaveBeenCalled();

      rmSync(home, { recursive: true, force: true });
      await vi.advanceTimersByTimeAsync(1_000);
      await flushDaemonMicrotasks();

      await expect(daemon).resolves.toEqual({ started: true });
      expect(controller.release).toHaveBeenCalledTimes(1);
      // It exited on the home check, before consulting the pidfile for this beat.
      expect(controller.heartbeat).toHaveBeenCalledTimes(1);
    } finally {
      signals.fire("SIGTERM");
      if (daemon) await daemon.catch(() => undefined);
      signals.cleanup();
      vi.useRealTimers();
    }
  });
});

describe("reportStaleRegisteredScopes", () => {
  it("reports an overdue in-flight cycle without marking the cycle completed", () => {
    const cacheDir = join(root, "repo", ".serai", "cache");
    const registryPath = syncScopeRegistryPath(root);
    upsertSyncScope(registryPath, { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, new Date("2026-07-06T10:00:00.000Z"));
    recordSyncCycleStart(cacheDir, new Date("2026-07-06T10:00:00.000Z"));
    const log = vi.fn();

    const reports = reportStaleRegisteredScopes(registryPath, 120_000, log, new Date("2026-07-06T10:07:00.000Z"));

    expect(reports).toEqual([{ cacheDir, reason: "cycle-overdue", ageMs: 420_000, thresholdMs: 360_000 }]);
    expect(log).toHaveBeenCalledWith(`stale scope ${cacheDir}: cycle exceeded 360000ms without completing`);
    expect(readSyncState(cacheDir)).toMatchObject({
      lastCycleStartedAt: "2026-07-06T10:00:00.000Z",
      lastCycleCompletedAt: undefined,
      lastError: "cycle exceeded 360000ms without completing"
    });
  });

  // syncbloat-0923: the 30 s heartbeat parsed the whole 54.7 MB snapshot.json just to read syncedAt,
  // allocating 1.3-1.5 GB per 200-240 s. It must read the header probe and never the dataset.
  describe("snapshot freshness comes from the header probe, never a dataset parse", () => {
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };

    function publishTornSnapshot(cacheDir: string, publishedAt: string): void {
      vi.setSystemTime(new Date(publishedAt));
      persistMirrorSnapshot(cacheDir, createDemoDataset(), scope);
      // Cut the file just inside the dataset value: the header is intact, a whole-file parse fails.
      const path = join(cacheDir, "snapshot.json");
      const raw = readFileSync(path, "utf8");
      writeFileSync(path, raw.slice(0, raw.indexOf('"dataset"') + 24));
      expect(loadMirrorSnapshot(cacheDir)).toBeUndefined();
    }

    it("trusts a fresh header even when the dataset body cannot be parsed and sync state is old", () => {
      vi.useFakeTimers();
      try {
        const cacheDir = join(root, "repo", ".serai", "cache");
        const registryPath = syncScopeRegistryPath(root);
        upsertSyncScope(registryPath, { cacheDir, ...scope }, new Date("2026-07-06T10:00:00.000Z"));
        writeSyncState(cacheDir, { ...readSyncState(cacheDir), lastSuccessAt: "2026-07-06T09:00:00.000Z" });
        publishTornSnapshot(cacheDir, "2026-07-06T10:05:00.000Z");
        const log = vi.fn();

        const reports = reportStaleRegisteredScopes(registryPath, 120_000, log, new Date("2026-07-06T10:07:00.000Z"));

        // A dataset parse fails here and falls back to lastSuccessAt (09:00), reporting a 67-minute-old snapshot.
        expect(reports).toEqual([]);
        expect(log).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    // Review F5: a torn body behind an intact header reads as fresh (above), and that stays. Publication
    // is tmp + rename, so only external damage can tear the body, and the next persist replaces it. An
    // unparseable header timestamp must not do the same: it used to skip the stale check entirely.
    it("falls back to sync state, and reports stale, when the header's syncedAt is not a date", () => {
      vi.useFakeTimers();
      try {
        const cacheDir = join(root, "repo", ".serai", "cache");
        const registryPath = syncScopeRegistryPath(root);
        upsertSyncScope(registryPath, { cacheDir, ...scope }, new Date("2026-07-06T10:00:00.000Z"));
        writeSyncState(cacheDir, { ...readSyncState(cacheDir), lastSuccessAt: "2026-07-06T09:00:00.000Z" });
        publishTornSnapshot(cacheDir, "2026-07-06T10:05:00.000Z");
        const path = join(cacheDir, "snapshot.json");
        writeFileSync(path, readFileSync(path, "utf8").replace(/"syncedAt":"[^"]+"/, '"syncedAt":"not-a-timestamp"'));
        const log = vi.fn();

        const reports = reportStaleRegisteredScopes(registryPath, 120_000, log, new Date("2026-07-06T10:07:00.000Z"));

        expect(reports).toEqual([{ cacheDir, reason: "snapshot-stale", ageMs: 4_020_000, thresholdMs: 360_000 }]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("reports a stale snapshot with the age measured from the header's syncedAt", () => {
      vi.useFakeTimers();
      try {
        const cacheDir = join(root, "repo", ".serai", "cache");
        const registryPath = syncScopeRegistryPath(root);
        upsertSyncScope(registryPath, { cacheDir, ...scope }, new Date("2026-07-06T10:00:00.000Z"));
        publishTornSnapshot(cacheDir, "2026-07-06T10:00:00.000Z");
        const log = vi.fn();

        const reports = reportStaleRegisteredScopes(registryPath, 120_000, log, new Date("2026-07-06T10:07:00.000Z"));

        expect(reports).toEqual([{ cacheDir, reason: "snapshot-stale", ageMs: 420_000, thresholdMs: 360_000 }]);
        expect(log).toHaveBeenCalledWith(`stale scope ${cacheDir}: snapshot stale beyond 360000ms ageMs=420000`);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("sync daemon log rotation", () => {
  it("keeps the active log plus two generations at the configured byte cap", () => {
    const savedMax = process.env.SERAI_SYNC_LOG_MAX_BYTES;
    const logPath = join(root, "serai-sync.log");
    process.env.SERAI_SYNC_LOG_MAX_BYTES = "120";
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-11T10:00:00.000Z"));
      const log = createDaemonLogger(logPath);
      log(`first ${"a".repeat(80)}`);
      log(`second ${"b".repeat(80)}`);
      log(`third ${"c".repeat(80)}`);

      expect(readFileSync(logPath, "utf8")).toContain("third");
      expect(readFileSync(`${logPath}.1`, "utf8")).toContain("second");
      expect(readFileSync(`${logPath}.2`, "utf8")).toContain("first");
      expect(existsSync(`${logPath}.3`)).toBe(false);
    } finally {
      vi.useRealTimers();
      if (savedMax === undefined) delete process.env.SERAI_SYNC_LOG_MAX_BYTES;
      else process.env.SERAI_SYNC_LOG_MAX_BYTES = savedMax;
    }
  });
});

describe("runSyncDaemon — prompt signal handling (D3)", () => {
  it("stops + releases at once on SIGTERM and arms a force-exit fallback for a wedged in-flight cycle", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-04T00:00:00.000Z"));
    const signals = captureNewSignalListeners();
    const onForceExit = vi.fn();
    const controller: SyncDaemonController = {
      acquire: vi.fn(() => true),
      cycle: vi.fn(async () => ({ scopes: 0, idleExit: false, takenOver: false })),
      heartbeat: vi.fn((): WriteDaemonHeartbeatResult => "written"),
      workspaceIds: vi.fn(() => []),
      release: vi.fn()
    };
    const store = new FakeCloudStore(createEmptyDataset(), createEmptyDataset()) as unknown as SyncDaemonStore;
    const realtimeClient: RealtimeClientLike = { channel: vi.fn(), removeChannel: vi.fn() };
    let daemon: Promise<Awaited<ReturnType<typeof runSyncDaemon>>> | undefined;

    try {
      daemon = runSyncDaemon({
        homeDir: root,
        ttlMs: 10_000_000,
        heartbeatIntervalMs: 10_000_000,
        idleExitCycles: 1_000,
        forceExitGraceMs: 2_000,
        onForceExit,
        store,
        realtimeClient,
        createController: () => controller
      });
      await flushDaemonMicrotasks();

      signals.fire("SIGTERM");
      // The daemon resolves immediately (release the lock, stop timers) — it does NOT wait
      // out the grace period. A clean shutdown drains before the fallback ever fires.
      await expect(daemon).resolves.toEqual({ started: true });
      expect(controller.release).toHaveBeenCalledTimes(1);
      expect(onForceExit).not.toHaveBeenCalled();

      // Simulate a wedged Supabase socket holding the loop open past the grace: the unref'd
      // fallback fires and force-exits so SIGTERM cannot hang for minutes.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(onForceExit).toHaveBeenCalledTimes(1);
    } finally {
      if (daemon) await daemon.catch(() => undefined);
      signals.cleanup();
      vi.useRealTimers();
    }
  });

  // A forced exit ends the process without unwinding the cycle's `finally`, so the scope sync lock
  // the wedged cycle holds has to be given back before it. A fresh lockfile is not reclaimed until
  // it is 30 s old even when its holder is dead, so the successor would skip the scope until then.
  describe("scope sync locks at the force-exit", () => {
    const scope = (cacheDir: string): SyncScope => ({ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" });
    const lockFileOf = (cacheDir: string): string => `${syncLockPath(cacheDir)}.lock`;

    /** A daemon whose first cycle is a real scope cycle parked inside its binding refresh. */
    async function daemonWedgedInRefresh(cacheDir: string, onForceExit: () => void): Promise<{
      daemon: Promise<Awaited<ReturnType<typeof runSyncDaemon>>>;
      /** Let the parked refresh return and wait for the cycle to end. */
      finishCycle: () => Promise<void>;
    }> {
      queueReceipts(cacheDir, 1, "force-exit");
      let enteredRefresh!: () => void;
      const refreshEntered = new Promise<void>((resolve) => { enteredRefresh = resolve; });
      let finish!: () => void;
      const refreshReleased = new Promise<void>((resolve) => { finish = resolve; });
      class WedgedCloudStore extends FakeCloudStore {
        override async refresh(
          input: { workspaceId?: string; projectId?: string },
          options?: { sections?: SupabaseRefreshSectionName[] }
        ): Promise<unknown> {
          enteredRefresh();
          await refreshReleased;
          return super.refresh(input, options);
        }
      }
      const store = new WedgedCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;
      let cycle: Promise<unknown> = Promise.resolve();
      const controller: SyncDaemonController = {
        acquire: vi.fn(() => true),
        cycle: vi.fn(async () => {
          cycle = runSyncCycleForScopes(store, [scope(cacheDir)]);
          await cycle;
          return { scopes: 1, idleExit: false, takenOver: false };
        }),
        heartbeat: vi.fn((): WriteDaemonHeartbeatResult => "written"),
        workspaceIds: vi.fn(() => []),
        release: vi.fn()
      };
      const daemon = runSyncDaemon({
        homeDir: root,
        ttlMs: 10_000_000,
        heartbeatIntervalMs: 10_000_000,
        idleExitCycles: 1_000,
        forceExitGraceMs: 2_000,
        skillWatch: false,
        onForceExit,
        store,
        realtimeClient: { channel: vi.fn(), removeChannel: vi.fn() },
        createController: () => controller
      });
      await refreshEntered;
      return {
        daemon,
        finishCycle: async () => {
          finish();
          await cycle.catch(() => undefined);
        }
      };
    }

    it("releases the lock a wedged cycle holds, so a successor takes the scope at once", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
      const signals = captureNewSignalListeners();
      const cacheDir = join(root, "wedged", ".serai", "cache");
      const seenAtForceExit: boolean[] = [];
      const onForceExit = vi.fn(() => { seenAtForceExit.push(existsSync(lockFileOf(cacheDir))); });
      const wedged = await daemonWedgedInRefresh(cacheDir, onForceExit);
      try {
        expect(existsSync(lockFileOf(cacheDir))).toBe(true);
        signals.fire("SIGTERM");
        // Inside the grace the cycle may still finish by itself, so its lock stays.
        await vi.advanceTimersByTimeAsync(1_999);
        expect(onForceExit).not.toHaveBeenCalled();
        expect(existsSync(lockFileOf(cacheDir))).toBe(true);

        await vi.advanceTimersByTimeAsync(1);
        expect(onForceExit).toHaveBeenCalledTimes(1);
        // Already gone when the exit runs: nothing after `process.exit` could remove it.
        expect(seenAtForceExit).toEqual([false]);
        expect(await tryWithPathLockAsync(syncLockPath(cacheDir), async () => "successor ran")).toBe("successor ran");
      } finally {
        await wedged.finishCycle();
        await wedged.daemon.catch(() => undefined);
        signals.cleanup();
        vi.useRealTimers();
      }
      // The wedged cycle's own late release finds nothing of its own and removes nothing.
      expect(existsSync(lockFileOf(cacheDir))).toBe(false);
    });

    it("leaves a lockfile another holder took over in place", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
      const signals = captureNewSignalListeners();
      const cacheDir = join(root, "taken-over-at-exit", ".serai", "cache");
      const onForceExit = vi.fn();
      const wedged = await daemonWedgedInRefresh(cacheDir, onForceExit);
      const takenOver = `${JSON.stringify({ pid: process.pid, createdAt: "2026-10-01T00:00:00.000Z", nonce: "another-holder" })}\n`;
      try {
        writeFileSync(lockFileOf(cacheDir), takenOver);
        signals.fire("SIGTERM");
        await vi.advanceTimersByTimeAsync(2_000);
        expect(onForceExit).toHaveBeenCalledTimes(1);
        expect(readFileSync(lockFileOf(cacheDir), "utf8")).toBe(takenOver);
      } finally {
        await wedged.finishCycle();
        await wedged.daemon.catch(() => undefined);
        signals.cleanup();
        vi.useRealTimers();
      }
      expect(readFileSync(lockFileOf(cacheDir), "utf8")).toBe(takenOver);
    });

    it("gives back nothing after a cycle that already released its lock", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
      const signals = captureNewSignalListeners();
      const cacheDir = join(root, "clean", ".serai", "cache");
      const onForceExit = vi.fn();
      const wedged = await daemonWedgedInRefresh(cacheDir, onForceExit);
      try {
        await wedged.finishCycle();
        expect(existsSync(lockFileOf(cacheDir))).toBe(false);
        // A later holder of the same scope, in this same process image, is not this daemon's to release.
        const later = `${JSON.stringify({ pid: process.pid, createdAt: "2026-10-01T00:00:00.000Z", nonce: "later-holder" })}\n`;
        writeFileSync(lockFileOf(cacheDir), later);
        signals.fire("SIGTERM");
        await vi.advanceTimersByTimeAsync(2_000);
        expect(onForceExit).toHaveBeenCalledTimes(1);
        expect(readFileSync(lockFileOf(cacheDir), "utf8")).toBe(later);
      } finally {
        signals.fire("SIGTERM");
        await wedged.daemon.catch(() => undefined);
        signals.cleanup();
        vi.useRealTimers();
      }
    });

    it("also gives back a held lock when the build handover's force-exit runs", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
      const signals = captureNewSignalListeners();
      const cacheDir = join(root, "handover", ".serai", "cache");
      // A scope cycle in this process that is still parked in its refresh when the daemon hands over.
      queueReceipts(cacheDir, 1, "handover");
      let enteredRefresh!: () => void;
      const refreshEntered = new Promise<void>((resolve) => { enteredRefresh = resolve; });
      let finish!: () => void;
      const refreshReleased = new Promise<void>((resolve) => { finish = resolve; });
      class ParkedCloudStore extends FakeCloudStore {
        override async refresh(
          input: { workspaceId?: string; projectId?: string },
          options?: { sections?: SupabaseRefreshSectionName[] }
        ): Promise<unknown> {
          enteredRefresh();
          await refreshReleased;
          return super.refresh(input, options);
        }
      }
      const store = new ParkedCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore;
      const parked = runSyncCycleForScopes(store, [scope(cacheDir)]);
      await refreshEntered;

      const stamp = { value: "build-a" };
      let monotonic = 0;
      const seenAtForceExit: boolean[] = [];
      const onForceExit = vi.fn(() => { seenAtForceExit.push(existsSync(lockFileOf(cacheDir))); });
      const controller: SyncDaemonController = {
        acquire: vi.fn(() => true),
        cycle: vi.fn(async () => ({ scopes: 1, idleExit: false, takenOver: false })),
        heartbeat: vi.fn((): WriteDaemonHeartbeatResult => "written"),
        workspaceIds: vi.fn(() => []),
        release: vi.fn()
      };
      const daemon = runSyncDaemon({
        homeDir: root,
        ttlMs: 1_000,
        heartbeatIntervalMs: 10_000_000,
        idleExitCycles: 1_000,
        forceExitGraceMs: 10_000,
        skillWatch: false,
        buildStamp: () => stamp.value,
        buildChangeSettleMs: 5_000,
        respawnAfterBuildChange: () => undefined,
        monotonicNowMs: () => monotonic,
        onForceExit,
        store: new FakeCloudStore(createEmptyDataset(), createDemoDataset()) as unknown as SyncDaemonStore,
        realtimeClient: { channel: vi.fn(), removeChannel: vi.fn() },
        createController: () => controller
      });
      const advance = async (ms: number): Promise<void> => {
        monotonic += ms;
        await vi.advanceTimersByTimeAsync(ms);
      };
      try {
        await advance(3_000);
        stamp.value = "build-b";
        // The change is noted on one cycle and acted on once it has stayed settled for 5 s.
        await advance(1_000);
        await advance(6_000);
        await expect(daemon).resolves.toEqual({ started: true, reason: "build-changed" });
        expect(onForceExit).not.toHaveBeenCalled();
        expect(existsSync(lockFileOf(cacheDir))).toBe(true);

        await advance(10_000);
        expect(onForceExit).toHaveBeenCalledTimes(1);
        expect(seenAtForceExit).toEqual([false]);
      } finally {
        finish();
        await parked.catch(() => undefined);
        await daemon.catch(() => undefined);
        signals.cleanup();
        vi.useRealTimers();
      }
    });
  });
});
