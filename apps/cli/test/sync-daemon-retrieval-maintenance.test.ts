import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDemoDataset,
  createEmptyDataset,
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  InMemoryHubStore,
  SupabaseHubStore,
  resetRetrievalMaintenanceState,
  DEFAULT_TUNING,
  loadMirrorSnapshot,
  RetrievalEmbeddingTextMemo,
  SearchableRecordRedactionMemo,
  type HubDataset,
  type RetrievalMaintenanceRunResult,
  type SupabaseRefreshSectionName,
  type SyncScope
} from "@serai/core";
import { agentConfigPath, writeAgentConfig } from "../src/agent-config.js";
import type { EmbeddingSyncOutcome } from "../src/embedding-sync.js";
import {
  buildRetrievalMaintenanceRunner,
  createSyncCyclePhaseTracker,
  DEFAULT_SYNC_CYCLE_WATCHDOG_MS,
  DEFAULT_SYNC_EMBEDDING_TIMEOUT_MS,
  DEFAULT_SYNC_MAINTENANCE_TIMEOUT_MS,
  formatSyncCyclePhaseDurations,
  MAX_SYNC_PHASE_TIMEOUT_MS,
  MIN_SYNC_PHASE_TIMEOUT_MS,
  runSyncCycleForScopes,
  SYNC_DAEMON_EMBED_REQUEST_TIMEOUT_MS,
  syncDaemonPhaseTimeouts,
  syncDaemonRetrievalEmbeddingProvider,
  withEmbedRequestDeadline,
  type RetrievalMaintenanceRunner,
  type SyncCycleResult,
  type SyncDaemonStore
} from "../src/sync-daemon.js";

// gptpro-0916 W-36-17. The retrieval-index repair/GC pass moved off the context read into the
// sync-daemon cycle. These pin the HOST contract: the daemon runs it once per refreshed binding,
// right after that binding's refresh (so the pass sees that binding's hydrated dataset), it is
// strictly best-effort, and the runner refuses to exist rather than silently repair nothing when
// the box has no agent identity to enumerate audience-gated records with.

const NOOP_FAILURE_SEARCH = async () => ({
  searched: 0,
  merged: 0,
  skipped: 0,
  deferred: false,
  errors: [] as Array<{ seq: number; toolName: string; error: string }>
});

class FakeCloudStore extends InMemoryHubStore {
  refreshCalls: Array<{ workspaceId?: string; projectId?: string }> = [];
  failRefreshFor = new Set<string>();

  constructor(private readonly live: HubDataset, private readonly cloud: HubDataset) {
    super(live, { clone: false });
  }

  async flush(): Promise<void> {}

  async refresh(
    input: { workspaceId?: string; projectId?: string },
    _options?: { sections?: SupabaseRefreshSectionName[] }
  ): Promise<unknown> {
    this.refreshCalls.push({ ...input });
    const ws = input.workspaceId;
    if (this.failRefreshFor.delete(`${ws ?? ""}/${input.projectId ?? ""}`)) {
      throw new Error(`transient refresh failure for ${ws}/${input.projectId}`);
    }
    this.live.workspaces = this.cloud.workspaces.filter((row) => row.id === ws).map((row) => ({ ...row }));
    this.live.projects = this.cloud.projects
      .filter((row) => row.workspaceId === ws && (!input.projectId || row.id === input.projectId))
      .map((row) => ({ ...row }));
    return this.live;
  }
}

function cloudStore(): FakeCloudStore {
  const cloud = createDemoDataset();
  cloud.projects.push({ ...cloud.projects[0]!, id: "proj_other", slug: "other", name: "Other Project" });
  return new FakeCloudStore(createEmptyDataset(), cloud);
}

function outcome(overrides: Partial<RetrievalMaintenanceRunResult> = {}): RetrievalMaintenanceRunResult {
  return {
    ran: true,
    tables: 2,
    embedded: 3,
    tokensEmbedded: 120,
    deferred: 0,
    degraded: [],
    stamped: true,
    ...overrides
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

const HUNG = Symbol("hung");

/** Race `promise` against a guard, so a cycle that never completes fails the test instead of hanging it. */
async function withinMs<T>(promise: Promise<T>, ms: number): Promise<T | typeof HUNG> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<typeof HUNG>((resolve) => {
      timer = setTimeout(() => resolve(HUNG), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Let an abandoned run's settlement chain release its single-flight slot. */
async function settleBackgroundWork(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-l15-daemon-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("runSyncCycleForScopes — retrieval-index maintenance host", () => {
  it("runs the maintenance job once per refreshed binding, not once per mirror", async () => {
    const store = cloudStore();
    const bindings: Array<{ workspaceId: string; projectId?: string }> = [];
    const scopes: SyncScope[] = [
      { cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" },
      { cacheDir: join(root, "b", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" },
      { cacheDir: join(root, "c", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_other" }
    ];

    const result = await runSyncCycleForScopes(
      store as unknown as SyncDaemonStore,
      scopes,
      undefined,
      NOOP_FAILURE_SEARCH,
      undefined,
      {
        retrievalMaintenance: async (binding) => {
          bindings.push(binding);
          return outcome();
        }
      }
    );

    expect(bindings).toEqual([
      { workspaceId: "ws_demo", projectId: "proj_serai", tuning: DEFAULT_TUNING },
      { workspaceId: "ws_demo", projectId: "proj_other", tuning: DEFAULT_TUNING }
    ]);
    expect(result.errors).toEqual([]);
    expect(result.persisted).toBe(3);
    // Both mirrors of the shared binding see the single outcome that binding produced.
    expect(result.results.map((scopeResult) => scopeResult.retrievalMaintenance?.embedded)).toEqual([3, 3, 3]);
  });

  it("runs the job only after its own binding's refresh, so the pass sees that binding's dataset", async () => {
    const store = cloudStore();
    const order: string[] = [];
    const scopes: SyncScope[] = [
      { cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" },
      { cacheDir: join(root, "b", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_other" }
    ];

    await runSyncCycleForScopes(
      store as unknown as SyncDaemonStore,
      scopes,
      undefined,
      NOOP_FAILURE_SEARCH,
      undefined,
      {
        retrievalMaintenance: async (binding) => {
          order.push(`maintain:${binding.projectId}`);
          // The store's dataset must still be this binding's projection when the job runs.
          expect(store.snapshot().projects.map((row) => row.id)).toEqual([binding.projectId]);
          return outcome();
        }
      }
    );

    expect(store.refreshCalls.map((call) => `refresh:${call.projectId}`)).toEqual([
      "refresh:proj_serai",
      "refresh:proj_other"
    ]);
    expect(order).toEqual(["maintain:proj_serai", "maintain:proj_other"]);
  });

  it("is best-effort: a throwing job is recorded but never blocks the mirror or the next binding", async () => {
    const store = cloudStore();
    const seen: Array<string | undefined> = [];
    const scopes: SyncScope[] = [
      { cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" },
      { cacheDir: join(root, "b", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_other" }
    ];

    const result = await runSyncCycleForScopes(
      store as unknown as SyncDaemonStore,
      scopes,
      undefined,
      NOOP_FAILURE_SEARCH,
      undefined,
      {
        retrievalMaintenance: async (binding) => {
          seen.push(binding.projectId);
          if (binding.projectId === "proj_serai") throw new Error("embedding provider quota exhausted");
          return outcome();
        }
      }
    );

    expect(seen).toEqual(["proj_serai", "proj_other"]);
    expect(result.persisted).toBe(2);
    expect(loadMirrorSnapshot(scopes[0]!.cacheDir)).toBeDefined();
    expect(loadMirrorSnapshot(scopes[1]!.cacheDir)).toBeDefined();
    expect(result.errors).toEqual([
      "ws_demo/proj_serai retrieval-maintenance: embedding provider quota exhausted"
    ]);
    // The failing binding's scope result carries no outcome; the healthy one does.
    expect(result.results[0]!.retrievalMaintenance).toBeUndefined();
    expect(result.results[1]!.retrievalMaintenance?.ran).toBe(true);
  });

  it("skips a binding whose refresh failed — never repairs against another binding's dataset", async () => {
    const store = cloudStore();
    store.failRefreshFor.add("ws_demo/proj_serai");
    const seen: Array<string | undefined> = [];
    const scopes: SyncScope[] = [
      { cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" },
      { cacheDir: join(root, "b", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_other" }
    ];

    const result = await runSyncCycleForScopes(
      store as unknown as SyncDaemonStore,
      scopes,
      undefined,
      NOOP_FAILURE_SEARCH,
      undefined,
      {
        retrievalMaintenance: async (binding) => {
          seen.push(binding.projectId);
          return outcome();
        }
      }
    );

    // proj_serai never refreshed, so its dataset is not loaded; repairing it would enumerate the
    // wrong scope's records. Only the healthy binding runs.
    expect(seen).toEqual(["proj_other"]);
    expect(result.persisted).toBe(1);
    expect(result.errors).toEqual([
      "refresh ws_demo/proj_serai: transient refresh failure for ws_demo/proj_serai"
    ]);
  });

  it("does not run the job on a push-only cycle (no refresh ⇒ no binding dataset)", async () => {
    const store = cloudStore();
    let calls = 0;

    await runSyncCycleForScopes(
      store as unknown as SyncDaemonStore,
      [{ cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" }],
      undefined,
      NOOP_FAILURE_SEARCH,
      undefined,
      {
        skipRefresh: true,
        retrievalMaintenance: async () => {
          calls += 1;
          return outcome();
        }
      }
    );

    expect(calls).toBe(0);
  });

  it("leaves every cycle unchanged when no maintenance runner is supplied", async () => {
    const store = cloudStore();
    const result = await runSyncCycleForScopes(
      store as unknown as SyncDaemonStore,
      [{ cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" }],
      undefined,
      NOOP_FAILURE_SEARCH
    );

    expect(result.errors).toEqual([]);
    expect(result.persisted).toBe(1);
    expect(result.results[0]!.retrievalMaintenance).toBeUndefined();
  });
});

// SYNCDAEMON-0924-WEDGE: a cycle hung for 95 minutes after its drain and refresh, and the candidates
// included a Gemini embed request with no deadline inside this pass. The pass now runs under a budget
// and is single-flighted per binding, so a stuck pass costs one budget once instead of the daemon.
describe("runSyncCycleForScopes — bounded, single-flight retrieval maintenance", () => {
  function twoBindings(): SyncScope[] {
    return [
      { cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" },
      { cacheDir: join(root, "b", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_other" }
    ];
  }

  it("abandons a hung pass at its budget, finishes the cycle, and skips that binding until the pass settles", async () => {
    const store = cloudStore();
    const hung = deferred<RetrievalMaintenanceRunResult>();
    const calls: Array<string | undefined> = [];
    const runner: RetrievalMaintenanceRunner = (binding) => {
      calls.push(binding.projectId);
      const firstSerai = binding.projectId === "proj_serai" && calls.filter((id) => id === "proj_serai").length === 1;
      return firstSerai ? hung.promise : Promise.resolve(outcome());
    };
    const lines: string[] = [];
    const scopes = twoBindings();
    const cycle = (): Promise<SyncCycleResult> => runSyncCycleForScopes(
      store as unknown as SyncDaemonStore,
      scopes,
      undefined,
      NOOP_FAILURE_SEARCH,
      undefined,
      { retrievalMaintenance: runner, phaseTimeouts: { maintenanceMs: 50 }, log: (line) => lines.push(line) }
    );

    const first = await withinMs(cycle(), 5_000);
    expect(first).not.toBe(HUNG);
    const firstResult = first as SyncCycleResult;
    expect(firstResult.errors).toEqual(["ws_demo/proj_serai retrieval-maintenance timed out after 50ms"]);
    expect(firstResult.persisted).toBe(2);
    expect(firstResult.results[0]!.retrievalMaintenance).toBeUndefined();
    // The next binding is not held behind the hung one.
    expect(firstResult.results[1]!.retrievalMaintenance?.ran).toBe(true);
    expect(calls).toEqual(["proj_serai", "proj_other"]);
    expect(lines).toEqual([]);

    // Still pending: the next cycle skips that binding instead of starting a second pass beside it.
    const second = await cycle();
    expect(calls).toEqual(["proj_serai", "proj_other", "proj_other"]);
    expect(second.errors).toEqual([]);
    expect(second.persisted).toBe(2);
    expect(second.results[0]!.retrievalMaintenance).toBeUndefined();
    expect(lines).toEqual([
      "retrieval-maintenance ws_demo/proj_serai: skipped, the previous timed-out run is still pending"
    ]);

    // Settled: the slot is free and the binding runs again. The abandoned pass's late outcome is
    // never attributed to a later cycle.
    hung.resolve(outcome({ embedded: 7 }));
    await settleBackgroundWork();
    const third = await cycle();
    expect(calls).toEqual(["proj_serai", "proj_other", "proj_other", "proj_serai", "proj_other"]);
    expect(third.errors).toEqual([]);
    expect(third.results[0]!.retrievalMaintenance?.embedded).toBe(3);
    expect(lines).toHaveLength(1);
  });

  it("swallows a rejection that lands after the budget and frees the binding", async () => {
    const store = cloudStore();
    const hung = deferred<RetrievalMaintenanceRunResult>();
    let calls = 0;
    const runner: RetrievalMaintenanceRunner = () => (++calls === 1 ? hung.promise : Promise.resolve(outcome()));
    const scope = twoBindings().slice(0, 1);
    const cycle = (): Promise<SyncCycleResult> => runSyncCycleForScopes(
      store as unknown as SyncDaemonStore, scope, undefined, NOOP_FAILURE_SEARCH, undefined,
      { retrievalMaintenance: runner, phaseTimeouts: { maintenanceMs: 25 } }
    );

    const first = await withinMs(cycle(), 5_000);
    expect(first).not.toBe(HUNG);
    expect((first as SyncCycleResult).errors).toEqual(["ws_demo/proj_serai retrieval-maintenance timed out after 25ms"]);
    // A late failure must not escape as an unhandled rejection (vitest fails the run on one).
    hung.reject(new Error("late embedding quota failure"));
    await settleBackgroundWork();

    const next = await cycle();
    expect(calls).toBe(2);
    expect(next.errors).toEqual([]);
    expect(next.results[0]!.retrievalMaintenance?.ran).toBe(true);
  });

  it("still reports a pass that fails inside its budget exactly as before", async () => {
    const store = cloudStore();
    const result = await runSyncCycleForScopes(
      store as unknown as SyncDaemonStore,
      twoBindings().slice(0, 1),
      undefined,
      NOOP_FAILURE_SEARCH,
      undefined,
      {
        retrievalMaintenance: () => {
          throw new Error("synchronous runner failure");
        },
        phaseTimeouts: { maintenanceMs: 1_000 }
      }
    );
    expect(result.errors).toEqual(["ws_demo/proj_serai retrieval-maintenance: synchronous runner failure"]);
    expect(result.persisted).toBe(1);
  });
});

describe("syncDaemonPhaseTimeouts", () => {
  it("defaults both budgets to five minutes, well under the cycle watchdog", () => {
    const warn = vi.fn();
    expect(syncDaemonPhaseTimeouts({}, warn)).toEqual({
      maintenanceMs: DEFAULT_SYNC_MAINTENANCE_TIMEOUT_MS,
      embeddingMs: DEFAULT_SYNC_EMBEDDING_TIMEOUT_MS
    });
    expect(DEFAULT_SYNC_MAINTENANCE_TIMEOUT_MS).toBe(300_000);
    expect(DEFAULT_SYNC_EMBEDDING_TIMEOUT_MS).toBe(300_000);
    // Both best-effort budgets together still leave most of the watchdog for drain and refresh.
    expect(DEFAULT_SYNC_MAINTENANCE_TIMEOUT_MS + DEFAULT_SYNC_EMBEDDING_TIMEOUT_MS).toBeLessThan(DEFAULT_SYNC_CYCLE_WATCHDOG_MS);
    expect(MAX_SYNC_PHASE_TIMEOUT_MS).toBeLessThan(DEFAULT_SYNC_CYCLE_WATCHDOG_MS);
    expect(warn).not.toHaveBeenCalled();
  });

  it("reads each knob independently, inclusive of both bounds", () => {
    const warn = vi.fn();
    expect(syncDaemonPhaseTimeouts({
      SERAI_SYNC_MAINTENANCE_TIMEOUT_MS: String(MIN_SYNC_PHASE_TIMEOUT_MS),
      SERAI_SYNC_EMBEDDING_TIMEOUT_MS: String(MAX_SYNC_PHASE_TIMEOUT_MS)
    }, warn)).toEqual({ maintenanceMs: MIN_SYNC_PHASE_TIMEOUT_MS, embeddingMs: MAX_SYNC_PHASE_TIMEOUT_MS });
    expect(syncDaemonPhaseTimeouts({ SERAI_SYNC_EMBEDDING_TIMEOUT_MS: "90000" }, warn))
      .toEqual({ maintenanceMs: DEFAULT_SYNC_MAINTENANCE_TIMEOUT_MS, embeddingMs: 90_000 });
    expect(syncDaemonPhaseTimeouts({ SERAI_SYNC_MAINTENANCE_TIMEOUT_MS: "  ", SERAI_SYNC_EMBEDDING_TIMEOUT_MS: "" }, warn))
      .toEqual(syncDaemonPhaseTimeouts({}));
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["0"], ["-1"], ["999"], ["1500.5"], ["abc"], ["Infinity"], [String(MAX_SYNC_PHASE_TIMEOUT_MS + 1)]
  ])("rejects %s with a warning and keeps the default", (value) => {
    const warn = vi.fn();
    expect(syncDaemonPhaseTimeouts({ SERAI_SYNC_MAINTENANCE_TIMEOUT_MS: value }, warn).maintenanceMs)
      .toBe(DEFAULT_SYNC_MAINTENANCE_TIMEOUT_MS);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(
      new RegExp(`^\\[serai\\] SERAI_SYNC_MAINTENANCE_TIMEOUT_MS must be an integer in \\[${MIN_SYNC_PHASE_TIMEOUT_MS}, ${MAX_SYNC_PHASE_TIMEOUT_MS}\\]; using ${DEFAULT_SYNC_MAINTENANCE_TIMEOUT_MS}ms$`)
    ));
    expect(syncDaemonPhaseTimeouts({ SERAI_SYNC_EMBEDDING_TIMEOUT_MS: value }, () => {}).embeddingMs)
      .toBe(DEFAULT_SYNC_EMBEDDING_TIMEOUT_MS);
  });
});

describe("createSyncCyclePhaseTracker", () => {
  it("names the open phase and totals re-entered phases in first-entered order", () => {
    const clock = { ms: 1_000 };
    const phases = createSyncCyclePhaseTracker(() => clock.ms);
    expect(phases.current()).toBeUndefined();
    expect(phases.durations()).toEqual([]);
    expect(formatSyncCyclePhaseDurations(phases)).toBe("");

    phases.enter("drain");
    clock.ms += 120;
    phases.enter("persist");
    clock.ms += 30;
    phases.enter("drain");
    clock.ms += 5.5;
    expect(phases.current()).toEqual({ name: "drain", elapsedMs: 5.5 });
    // The open phase counts up to now without being closed; the summary rounds to whole ms.
    expect(phases.durations()).toEqual([["drain", 125.5], ["persist", 30]]);
    expect(formatSyncCyclePhaseDurations(phases)).toBe(" phasesMs=drain:126,persist:30");

    phases.end();
    clock.ms += 1_000;
    expect(phases.current()).toBeUndefined();
    expect(phases.durations()).toEqual([["drain", 125.5], ["persist", 30]]);

    phases.reset();
    expect(phases.durations()).toEqual([]);
  });

  it("never reports a negative duration when the clock steps back", () => {
    const clock = { ms: 500 };
    const phases = createSyncCyclePhaseTracker(() => clock.ms);
    phases.enter("refresh:ws_demo");
    clock.ms -= 200;
    expect(phases.current()).toEqual({ name: "refresh:ws_demo", elapsedMs: 0 });
    phases.end();
    expect(phases.durations()).toEqual([["refresh:ws_demo", 0]]);
  });

  it("is entered at every await boundary of a cycle, in order", async () => {
    const clock = { ms: 0 };
    const phases = createSyncCyclePhaseTracker(() => clock.ms);
    const fresh: EmbeddingSyncOutcome = { skipped: true, remote: 0, pulled: 0, total: 0, reason: "fresh" };
    const result = await runSyncCycleForScopes(
      cloudStore() as unknown as SyncDaemonStore,
      [{ cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" }],
      async () => {
        clock.ms += 7;
        return fresh;
      },
      NOOP_FAILURE_SEARCH,
      undefined,
      {
        retrievalMaintenance: async () => {
          clock.ms += 40;
          return outcome();
        },
        phases
      }
    );
    expect(result.errors).toEqual([]);
    expect(phases.durations().map(([name]) => name)).toEqual([
      "drain", "refresh:ws_demo/proj_serai", "tuning", "failure-search", "persist",
      "retrieval-maintenance", "embedding-sync", "state"
    ]);
    const byName = Object.fromEntries(phases.durations());
    expect(byName["retrieval-maintenance"]).toBe(40);
    expect(byName["embedding-sync"]).toBe(7);
    expect(phases.current()?.name).toBe("state");
  });
});

describe("syncDaemonRetrievalEmbeddingProvider", () => {
  it("bounds every document embed request the daemon's maintenance issues", async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn((_input: string | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      }));
      vi.stubGlobal("fetch", fetch);
      const provider = syncDaemonRetrievalEmbeddingProvider({
        GEMINI_API_KEY: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
        SERAI_QUERY_EMBED_CACHE: "0"
      });
      let settled = false;
      const document = provider.embed({ text: "maintenance repair batch", task: "retrieval_document" });
      const rejection = expect(document).rejects.toThrow(new RegExp(`${SYNC_DAEMON_EMBED_REQUEST_TIMEOUT_MS}ms deadline`));
      void document.catch(() => undefined).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(SYNC_DAEMON_EMBED_REQUEST_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await rejection;
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(SYNC_DAEMON_EMBED_REQUEST_TIMEOUT_MS).toBeLessThan(DEFAULT_SYNC_MAINTENANCE_TIMEOUT_MS);

      // Batches (the maintenance repair path) are bounded the same way, per call.
      const batch = provider.embedBatch!([{ text: "chunk", task: "retrieval_document", title: "Doc" }]);
      const batchRejection = expect(batch).rejects.toThrow(new RegExp(`${SYNC_DAEMON_EMBED_REQUEST_TIMEOUT_MS}ms deadline`));
      await vi.advanceTimersByTimeAsync(SYNC_DAEMON_EMBED_REQUEST_TIMEOUT_MS);
      await batchRejection;
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe("withEmbedRequestDeadline", () => {
  function recordingProvider() {
    const signals: Array<AbortSignal | undefined> = [];
    const pending = (signal: AbortSignal | undefined) => new Promise<never>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return {
      signals,
      provider: {
        name: "gemini",
        defaultModel: DEFAULT_GEMINI_EMBEDDING_MODEL,
        embed: vi.fn((input: { signal?: AbortSignal }) => {
          signals.push(input.signal);
          return pending(input.signal);
        }),
        embedBatch: vi.fn((inputs: Array<{ signal?: AbortSignal }>) => {
          signals.push(...inputs.map((input) => input.signal));
          return pending(inputs[0]?.signal);
        })
      }
    };
  }

  it("keeps the provider identity the index records and a caller's own abort", async () => {
    const { provider, signals } = recordingProvider();
    const bounded = withEmbedRequestDeadline(provider, 1_000);
    expect(bounded).toMatchObject({ name: "gemini", defaultModel: DEFAULT_GEMINI_EMBEDDING_MODEL });

    const caller = new AbortController();
    const call = bounded.embed({ text: "x", signal: caller.signal });
    caller.abort(new Error("caller gave up"));
    await expect(call).rejects.toThrow("caller gave up");
    expect(signals[0]).not.toBe(caller.signal);
    expect(signals[0]!.aborted).toBe(true);
  });

  it("gives each call a fresh deadline and clears it once the call settles", async () => {
    vi.useFakeTimers();
    try {
      const { provider, signals } = recordingProvider();
      const resolved = { ...provider, embed: vi.fn(async (input: { signal?: AbortSignal }) => {
        signals.push(input.signal);
        return { model: "m", dimensions: 1, vector: [1] };
      }) };
      const bounded = withEmbedRequestDeadline(resolved, 1_000);
      await expect(bounded.embed({ text: "fast" })).resolves.toMatchObject({ vector: [1] });
      expect(vi.getTimerCount()).toBe(0);

      const batch = bounded.embedBatch!([{ text: "a" }, { text: "b" }]);
      const rejected = expect(batch).rejects.toThrow("1000ms deadline");
      await vi.advanceTimersByTimeAsync(1_000);
      await rejected;
      // Both inputs of the one request share its deadline.
      expect(signals.slice(1)).toHaveLength(2);
      expect(signals[1]).toBe(signals[2]);
      expect(signals[1]!.aborted).toBe(true);
      expect(signals[0]!.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("adds no embedBatch to a provider without one", () => {
    const bounded = withEmbedRequestDeadline({ name: "n", defaultModel: "m", embed: async () => ({ model: "m", dimensions: 1, vector: [1] }) }, 1_000);
    expect(bounded.embedBatch).toBeUndefined();
  });
});

describe("buildRetrievalMaintenanceRunner", () => {
  function seedAgent(homeDir: string, agentId: string, surface = "codex"): void {
    writeAgentConfig(homeDir, {
      token: "TEST_ONLY_NOT_A_CREDENTIAL",
      agentId,
      enrollmentId: "enr_test",
      surface,
      hubUrl: "https://app.serai.run",
      createdAt: new Date("2026-09-16T12:00:00.000Z").toISOString()
    }, surface);
  }

  it("refuses (and says why) when the store cannot host the job", () => {
    seedAgent(root, "agent_codex");
    const lines: string[] = [];
    const runner = buildRetrievalMaintenanceRunner(
      new InMemoryHubStore(createEmptyDataset(), { clone: false }) as unknown as SyncDaemonStore,
      root,
      (line) => lines.push(line)
    );

    expect(runner).toBeUndefined();
    expect(lines).toEqual([
      "retrieval index maintenance disabled: store does not host the job (snapshot mirror unaffected)"
    ]);
  });

  it("refuses when the host has no agent identity — an actor-less pass would repair nothing", () => {
    const lines: string[] = [];
    const store = Object.assign(new InMemoryHubStore(createEmptyDataset(), { clone: false }), {
      runRetrievalMaintenance: async () => outcome()
    });

    const runner = buildRetrievalMaintenanceRunner(store as unknown as SyncDaemonStore, root, (line) => lines.push(line));

    expect(runner).toBeUndefined();
    expect(lines).toEqual([
      "retrieval index maintenance disabled: no agent identity on this host (snapshot mirror unaffected)"
    ]);
  });

  it("forwards the binding plus this host's actor identity to the store job", async () => {
    seedAgent(root, "agent_codex");
    const calls: Array<Record<string, unknown>> = [];
    const store = Object.assign(new InMemoryHubStore(createEmptyDataset(), { clone: false }), {
      runRetrievalMaintenance: async (input: Record<string, unknown>) => {
        calls.push(input);
        return outcome();
      }
    });

    const runner = buildRetrievalMaintenanceRunner(store as unknown as SyncDaemonStore, root, () => undefined);
    expect(runner).toBeDefined();
    await runner!({ workspaceId: "ws_demo", projectId: "proj_serai" });
    await runner!({ workspaceId: "ws_demo" });

    expect(calls).toEqual([
      { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex", tuning: DEFAULT_TUNING,
        textMemo: expect.any(RetrievalEmbeddingTextMemo), redactionMemo: expect.any(SearchableRecordRedactionMemo) },
      { workspaceId: "ws_demo", projectId: undefined, actorId: "agent_codex", surface: "codex", tuning: DEFAULT_TUNING,
        textMemo: expect.any(RetrievalEmbeddingTextMemo), redactionMemo: expect.any(SearchableRecordRedactionMemo) }
    ]);
  });

  // syncbloat-0923: every identity re-enumerates largely the same records, so a pass shares one
  // redaction/cap/token memo across its identities. The memo holds the strings it saw, so it must
  // never outlive the pass.
  it("shares text and metadata memos across a pass's identities and never across passes", async () => {
    seedAgent(root, "agent_codex");
    seedAgent(root, "agent_claude_code", "claude-code");
    seedAgent(root, "agent_codex", "cursor");
    const calls: Array<Record<string, unknown>> = [];
    const store = Object.assign(new InMemoryHubStore(createEmptyDataset(), { clone: false }), {
      runRetrievalMaintenance: async (input: Record<string, unknown>) => {
        calls.push(input);
        return outcome();
      }
    });
    const runner = buildRetrievalMaintenanceRunner(store as unknown as SyncDaemonStore, root, () => undefined)!;

    await runner({ workspaceId: "ws_demo", projectId: "proj_serai" });
    await runner({ workspaceId: "ws_demo", projectId: "proj_serai" });

    expect(calls).toHaveLength(6);
    const firstPass = new Set(calls.slice(0, 3).map((input) => input.textMemo));
    const secondPass = new Set(calls.slice(3).map((input) => input.textMemo));
    expect(firstPass.size).toBe(1);
    expect(secondPass.size).toBe(1);
    expect([...firstPass][0]).toBeInstanceOf(RetrievalEmbeddingTextMemo);
    expect([...firstPass][0]).not.toBe([...secondPass][0]);
    const firstRedactionPass = new Set(calls.slice(0, 3).map((input) => input.redactionMemo));
    const secondRedactionPass = new Set(calls.slice(3).map((input) => input.redactionMemo));
    expect(firstRedactionPass.size).toBe(1);
    expect(secondRedactionPass.size).toBe(1);
    expect([...firstRedactionPass][0]).toBeInstanceOf(SearchableRecordRedactionMemo);
    expect([...secondRedactionPass][0]).toBeInstanceOf(SearchableRecordRedactionMemo);
    expect([...firstRedactionPass][0]).not.toBe([...secondRedactionPass][0]);
  });

  it("resolves tuning once per binding cycle for all identities, reusing snapshot tuning", async () => {
    seedAgent(root, "agent_codex");
    seedAgent(root, "agent_claude_code", "claude-code");
    seedAgent(root, "agent_codex", "cursor");
    const store = cloudStore();
    let tuningReads = 0;
    const tuningReader = store.getActiveWorkspaceTuningOverride.bind(store);
    store.getActiveWorkspaceTuningOverride = async (workspaceId) => {
      tuningReads++;
      return tuningReader(workspaceId);
    };
    const inputs: Array<Record<string, unknown>> = [];
    const hostStore = Object.assign(store, {
      runRetrievalMaintenance: async (input: Record<string, unknown>) => { inputs.push(input); return outcome(); }
    });
    const runner = buildRetrievalMaintenanceRunner(hostStore, root, () => undefined)!;
    await runSyncCycleForScopes(hostStore,
      [{ cacheDir: join(root, "a", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" }],
      undefined, NOOP_FAILURE_SEARCH, undefined, { retrievalMaintenance: runner });
    expect(tuningReads).toBe(1);
    expect(inputs).toHaveLength(3);
    expect(inputs.every((input) => input.tuning === DEFAULT_TUNING)).toBe(true);
    inputs.length = 0;
    await runner({ workspaceId: "ws_demo" });
    expect(tuningReads).toBe(2);
    expect(inputs).toHaveLength(3);
    expect(inputs.every((input) => input.tuning === DEFAULT_TUNING)).toBe(true);
    rmSync(join(root, ".serai"), { recursive: true, force: true });
    expect(await runner({ workspaceId: "ws_demo" })).toMatchObject({ ran: false, stamped: false });
    expect(tuningReads).toBe(2);
  });

  it("three real store identities issue one tuning SELECT per binding per cycle", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-09-21T12:00:00Z");
    vi.setSystemTime(now);
    resetRetrievalMaintenanceState();
    try {
      seedAgent(root, "agent_codex");
      seedAgent(root, "agent_claude_code", "claude-code");
      seedAgent(root, "agent_codex", "cursor");
      const selects: string[] = [];
      const client = { from: (table: string) => {
        const builder: Record<string, unknown> = {};
        for (const method of ["eq", "is", "order", "limit"]) builder[method] = () => builder;
        builder.select = () => { selects.push(table); return builder; };
        builder.then = (resolve: (value: unknown) => unknown) => Promise.resolve({
          data: table === "retrieval_maintenance_state" ? [{ completed_at: now.toISOString() }] : [], error: null
        }).then(resolve);
        return builder;
      } } as unknown as SupabaseClient;
      const store = new SupabaseHubStore(createDemoDataset(), {
        url: "http://127.0.0.1:1", serviceRoleKey: "TEST_ONLY_NOT_A_CREDENTIAL", client
      });
      const runner = buildRetrievalMaintenanceRunner(store as unknown as SyncDaemonStore, root, () => undefined)!;
      await runner({ workspaceId: "ws_demo", projectId: "proj_serai" });
      expect(selects.filter((table) => table === "workspace_tuning_overrides")).toHaveLength(1);
      expect(selects.filter((table) => table === "retrieval_maintenance_state")).toHaveLength(3);
      expect(selects.filter((table) => table.endsWith("_embeddings"))).toEqual([]);
      vi.setSystemTime(new Date(now.getTime() + 120_000));
      await runner({ workspaceId: "ws_demo", projectId: "proj_serai" });
      expect(selects.filter((table) => table === "workspace_tuning_overrides")).toHaveLength(2);
    } finally {
      resetRetrievalMaintenanceState();
      vi.useRealTimers();
    }
  });

  it("uses the daemon surface for an unlabeled legacy identity", async () => {
    const legacyPath = agentConfigPath(root);
    mkdirSync(join(root, ".serai"), { recursive: true });
    writeFileSync(legacyPath, JSON.stringify({
      token: "TEST_ONLY_NOT_A_CREDENTIAL",
      agentId: "agent_legacy",
      enrollmentId: "enr_test",
      hubUrl: "https://app.serai.run",
      createdAt: new Date("2026-09-16T12:00:00.000Z").toISOString()
    }), "utf8");
    const calls: Array<Record<string, unknown>> = [];
    const store = Object.assign(new InMemoryHubStore(createEmptyDataset(), { clone: false }), {
      runRetrievalMaintenance: async (input: Record<string, unknown>) => {
        calls.push(input);
        return outcome();
      }
    });

    const runner = buildRetrievalMaintenanceRunner(store as unknown as SyncDaemonStore, root, () => undefined, "claude-code");
    await runner!({ workspaceId: "ws_demo" });

    expect(calls[0]).toMatchObject({ actorId: "agent_legacy", surface: "claude-code" });
  });
  it("runs each actor and surface once, starting with the daemon surface and picking up new enrollments", async () => {
    seedAgent(root, "agent_codex");
    seedAgent(root, "agent_claude_code", "claude-code");
    // Same actor on a second surface is a distinct indexing identity.
    seedAgent(root, "agent_codex", "cursor");
    writeFileSync(agentConfigPath(root), JSON.stringify({
      token: "TEST_ONLY_NOT_A_CREDENTIAL", agentId: "agent_claude_code",
      surface: "claude-code", enrollmentId: "enr_test", hubUrl: "https://app.serai.run", createdAt: "2026-09-16"
    }));
    const calls: Array<Record<string, unknown>> = [];
    const store = Object.assign(new InMemoryHubStore(createEmptyDataset(), { clone: false }), {
      runRetrievalMaintenance: async (input: Record<string, unknown>) => { calls.push(input); return outcome(); }
    });
    const runner = buildRetrievalMaintenanceRunner(store as unknown as SyncDaemonStore, root, () => undefined, "claude-code")!;
    const result = await runner({ workspaceId: "ws_demo" });
    expect(calls.map(({ actorId, surface }) => [actorId, surface])).toEqual([
      ["agent_claude_code", "claude-code"], ["agent_codex", "codex"], ["agent_codex", "cursor"]
    ]);
    expect(result.embedded).toBe(9);
    seedAgent(root, "agent_hermes", "hermes");
    calls.length = 0;
    await runner({ workspaceId: "ws_demo" });
    expect(calls).toHaveLength(4);
    expect(calls).toContainEqual(expect.objectContaining({ actorId: "agent_hermes", surface: "hermes" }));
  });

  it("bounds host identity work and logs skips while continuing after an identity failure", async () => {
    for (let i = 0; i < 18; i++) {
      writeAgentConfig(root, { token: "TEST_ONLY_NOT_A_CREDENTIAL", agentId: `actor_${i}`,
        surface: "codex", enrollmentId: "enr_test", hubUrl: "https://app.serai.run", createdAt: "2026-09-16"
      }, `slot-${String(i).padStart(2, "0")}`);
    }
    const lines: string[] = [];
    const actors: string[] = [];
    const store = Object.assign(new InMemoryHubStore(createEmptyDataset(), { clone: false }), {
      runRetrievalMaintenance: async (input: { actorId: string }) => {
        actors.push(input.actorId);
        if (actors.length === 1) throw new Error("test identity failure");
        return outcome();
      }
    });
    const runner = buildRetrievalMaintenanceRunner(store as unknown as SyncDaemonStore, root, (line) => lines.push(line))!;
    const result = await runner({ workspaceId: "ws_demo" });
    expect(actors).toHaveLength(16);
    expect(lines).toContainEqual(expect.stringMatching(/skipped 2.*limit 16/));
    expect(lines).toContainEqual(expect.stringContaining("test identity failure"));
    expect(result.stamped).toBe(false);
    expect.soft(result.degraded).toEqual(["identity:codex"]);
    await runner({ workspaceId: "ws_demo", projectId: "proj_serai" });
    expect(lines.filter((line) => /skipped 2.*limit 16/.test(line))).toHaveLength(1);
  });

  // V5 review F6: the HUBREV-P9 embedding hold reports which families it held back per identity.
  // The pass result is what the daemon hands on, so it must carry the union, not drop it.
  it("carries the union of every identity's held embedding families, and omits it when none held", async () => {
    seedAgent(root, "agent_codex");
    seedAgent(root, "agent_claude_code", "claude-code");
    const held: Array<string[] | undefined> = [["tool-receipts"], ["hook-events", "tool-receipts"]];
    const store = Object.assign(new InMemoryHubStore(createEmptyDataset(), { clone: false }), {
      runRetrievalMaintenance: async () => {
        const families = held.shift();
        return outcome(families ? { held: families } : {});
      }
    });
    const runner = buildRetrievalMaintenanceRunner(store as unknown as SyncDaemonStore, root, () => undefined)!;

    await expect(runner({ workspaceId: "ws_demo" })).resolves.toMatchObject({ held: ["hook-events", "tool-receipts"] });
    const quiet = await runner({ workspaceId: "ws_demo" });
    expect(quiet).not.toHaveProperty("held");
  });

});
