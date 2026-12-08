import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createDemoDataset } from "../src/fixtures.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { DEFAULT_EMBEDDING_DIMENSIONS, type EmbeddingProvider } from "../src/embedding.js";
import { DEFAULT_TUNING, knobNumber, type HubTuning } from "../src/tuning/index.js";

// Step 1's retrieval twin (dogfood A1 follow-up). hybrid_retrieve_embeddings measures ~1s in
// isolation, but it shares the connection pool with refresh()'s ~70-facet hydrate fan-out, so under
// context-frame assembly contention it can lose the pool race, breach the per-request wall, and make
// BOTH retrieval callers (searchDocumentsSemantic + retrieveContextViaPgvector) silently degrade to
// in-memory lexical — the live frame we saw showed exactly this (`degradedFrom: supabase_pgvector_rpc`,
// reason TimeoutError). `callHybridRetrievalRpc` gives the RPC the same one-transient-retry the hydrate
// path already had (Step 1). These drive the real public path (getContextFromSnapshotAsync →
// retrieveContextViaPgvector) with an injected rpc and pin the contract:
//   • a lone transient timeout is absorbed by the retry → retrieval stays on the RPC arm, no degrade;
//   • a persistent timeout still degrades fail-soft (the surface must never brick);
//   • a real (non-transient) error fails fast with no wasted retry;
//   • the happy path is a single attempt → byte-identical for Codex and every other surface.

const TIMEOUT_MESSAGE = "TimeoutError: The operation was aborted due to timeout";
const PGVECTOR_DEGRADE = "pgvector context retrieval degraded";

function fixedEmbeddingProvider(): EmbeddingProvider {
  // Deterministic query embedding so retrieval never depends on a live provider (or its quota).
  return {
    name: "test-fixed-embedding",
    defaultModel: "test-embedding",
    embed: async () => ({
      model: "test-embedding",
      dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
      vector: new Array(DEFAULT_EMBEDDING_DIMENSIONS).fill(0.01)
    })
  };
}

// Permissive query builder: any .from(...) chain resolves empty/error-free so the incidental reads
// and writes around retrieval (embedding maintenance, receipt persistence) never throw. Only .rpc is
// the unit under test.
function permissiveBuilder(): Record<string, unknown> {
  const builder: Record<string, unknown> = {};
  const chainable = [
    "select", "insert", "upsert", "update", "delete", "eq", "neq", "is", "or", "in",
    "not", "gt", "gte", "lt", "lte", "order", "limit", "range", "filter", "contains", "overlaps"
  ];
  for (const method of chainable) builder[method] = () => builder;
  builder.maybeSingle = () => builder;
  builder.single = () => builder;
  builder.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
    Promise.resolve({ data: [], error: null }).then(onFulfilled, onRejected);
  return builder;
}

type RpcBehaviour = "throw-timeout" | "throw-nontransient" | "resolve-empty";

function makeStore(behaviour: (callNo: number) => RpcBehaviour, embeddingProvider = fixedEmbeddingProvider()) {
  const rpcCalls: string[] = [];
  const rpcArgs: Array<Record<string, unknown>> = [];
  const rpc = (fn: string, args?: Record<string, unknown>) => {
    if (fn !== "hybrid_retrieve_embeddings") return Promise.resolve({ data: [], error: null });
    rpcArgs.push(args ?? {});
    const decision = behaviour(rpcCalls.push(fn)); // push() returns the new length = 1-based call no.
    if (decision === "throw-timeout") return Promise.reject(new Error(TIMEOUT_MESSAGE));
    if (decision === "throw-nontransient") {
      return Promise.reject(new Error("permission denied for function hybrid_retrieve_embeddings"));
    }
    return Promise.resolve({ data: [], error: null }); // empty hits → valid, non-degraded result
  };
  const client = { from: () => permissiveBuilder(), rpc } as unknown as SupabaseClient;
  const store = new SupabaseHubStore(createDemoDataset(), {
    url: "https://test.supabase.co",
    serviceRoleKey: "service_role_test_key_not_a_real_secret",
    retrievalEmbeddingProvider: embeddingProvider,
    client
  });
  return { store, rpcCalls, rpcArgs };
}

// Drive the real context path that the live degradation came from. No framePurpose → retrieval runs
// (retrievalSkippedByPurpose only skips gate/liveness/delegate/reanchor). No refresh() so the demo
// seed isn't clobbered by the permissive builder.
async function runContext(
  store: SupabaseHubStore,
  taskHint = "store refresh hydration concurrency boot trim budget",
  tuning?: HubTuning
): Promise<void> {
  await store.getContextFromSnapshotAsync({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    taskHint,
    tuning,
    budget: { tier: "custom", maxItems: 3, maxTokens: 1_200 },
    limit: 20
  } as Parameters<SupabaseHubStore["getContextFromSnapshotAsync"]>[0]);
}

function slugTuning(value: 0 | 1): HubTuning {
  const knob = DEFAULT_TUNING.knobs["retrieval.slugExactMatchEnabled"]!;
  return {
    tuningVersion: `${DEFAULT_TUNING.tuningVersion}+rpc-slug-${value}`,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      "retrieval.slugExactMatchEnabled": { ...knob, value }
    }
  };
}

function pgvectorDegradeWarns(warn: ReturnType<typeof vi.spyOn>): number {
  return warn.mock.calls.filter((args) => String(args[0]).includes(PGVECTOR_DEGRADE)).length;
}

describe("hybrid retrieval RPC transient retry (callHybridRetrievalRpc)", () => {
  describe.each([false, true])("bootstrap=%s abort semantics", (bootstrap) => {
    beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z")); });
    afterEach(() => { vi.useRealTimers(); });
    it.each([
      ["caller", false, false], ["input", false, false],
      ["caller", true, false], ["input", true, false],
      ["caller", true, true], ["input", true, true]
    ] as const)("honors %s cancellation (both=%s, latency-critical=%s)", async (source, both, latencyCriticalRead) => {
      const caller = new AbortController();
      const inputController = new AbortController();
      let receivedSignal: AbortSignal | undefined;
      let finishEmbed: (() => void) | undefined;
      const provider = fixedEmbeddingProvider();
      const { store, rpcCalls } = makeStore(() => "resolve-empty", {
        ...provider,
        embed: (request) => {
          receivedSignal = request.signal;
          return new Promise((resolve) => { finishEmbed = () => resolve(provider.embed(request)); });
        }
      });
      const before = structuredClone(store.snapshot());
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const pending = store.getContextFromSnapshotAsync({
          workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
          task: "queue retry", latencyCriticalRead,
          ...(bootstrap ? { lifecycle: "session-start" as const } : {}),
          ...(both || source === "input" ? { signal: inputController.signal } : {})
        }, {
          shouldPersist: () => false,
          ...(both || source === "caller" ? { signal: caller.signal } : {})
        });
        const outcome = pending.then((bundle) => ({ bundle, error: undefined }), (error: unknown) => ({ bundle: undefined, error }));
        for (let turn = 0; turn < 10 && !finishEmbed; turn += 1) await Promise.resolve();
        expect(finishEmbed).toBeTypeOf("function");
        (source === "caller" ? caller : inputController).abort(new Error("caller cancelled context"));
        // Complete an uncooperative provider even on assertion failure: the checkpoint must
        // prevent the RPC and late persistence, not rely on the provider honoring abort.
        finishEmbed!();
        expect(receivedSignal?.aborted).toBe(true);
        const result = await outcome;
        if (bootstrap) {
          expect(result.error).toBeInstanceOf(Error);
          expect((result.error as Error).message).toBe("caller cancelled context");
          expect(result.bundle).toBeUndefined();
        } else {
          expect(result.error).toBeUndefined();
          expect(result.bundle?.retrieval.execution).toMatchObject({ degraded: true, degradedFrom: "supabase_pgvector_rpc" });
          expect(result.bundle?.items.length).toBeGreaterThan(0);
        }
        expect(rpcCalls).toEqual([]);
        expect(store.snapshot().retrievalReceipts).toEqual(before.retrievalReceipts);
        expect(store.snapshot().contextExposures).toEqual(before.contextExposures);
      } finally {
        warn.mockRestore();
      }
    });

    it("handles an already-aborted caller before starting the query embedding", async () => {
      const controller = new AbortController();
      controller.abort(new Error("caller cancelled context"));
      const provider = fixedEmbeddingProvider();
      const embed = vi.fn(provider.embed);
      const { store, rpcCalls } = makeStore(() => "resolve-empty", { ...provider, embed });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const pending = store.getContextFromSnapshotAsync({
          workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
          task: "queue retry", ...(bootstrap ? { lifecycle: "session-start" as const } : {})
        }, { signal: controller.signal, shouldPersist: () => false });
        if (bootstrap) await expect(pending).rejects.toThrow(/^caller cancelled context$/);
        else expect((await pending).retrieval.execution).toMatchObject({ degraded: true });
        expect(embed).not.toHaveBeenCalled();
        expect(rpcCalls).toEqual([]);
      } finally {
        warn.mockRestore();
      }
    });
  });

  it("does not persist artifacts when a caller abandons the snapshot read", async () => {
    const { store } = makeStore(() => "resolve-empty");
    const before = store.snapshot().retrievalReceipts.length;
    const bundle = await store.getContextFromSnapshotAsync({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "queue retry",
      limit: 20
    }, { shouldPersist: () => false });

    expect(bundle.retrieval).toBeDefined();
    expect(store.snapshot().retrievalReceipts).toHaveLength(before);
  });

  it("returns a degraded lexical context when the query embedding never resolves", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let embedSignal: AbortSignal | undefined;
      const provider: EmbeddingProvider = {
        ...fixedEmbeddingProvider(),
        embed: (request) => {
          embedSignal = request.signal;
          return new Promise(() => {});
        }
      };
      const { store } = makeStore(() => "resolve-empty", provider);
      const context = store.getContextFromSnapshotAsync({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        task: "queue retry",
        latencyCriticalRead: true,
        limit: 20
      });
      await vi.advanceTimersByTimeAsync(8_001);
      const bundle = await context;
      expect(embedSignal?.aborted).toBe(true);
      expect(bundle.retrieval.execution).toMatchObject({
        degraded: true,
        degradedFrom: "supabase_pgvector_rpc"
      });
      expect(bundle.items.length).toBeGreaterThan(0);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });
  it("cancels a store-level session-start before a late query embed can persist or call the RPC", async () => {
    const controller = new AbortController();
    let finishEmbed: ((value: Awaited<ReturnType<EmbeddingProvider["embed"]>>) => void) | undefined;
    let receivedSignal: AbortSignal | undefined;
    const embeddingProvider: EmbeddingProvider = {
      name: "test-fixed-embedding",
      defaultModel: "test-embedding",
      embed: (request) => {
        receivedSignal = request.signal;
        return new Promise((resolve) => { finishEmbed = resolve; });
      }
    };
    const rpc = vi.fn(async () => ({ data: [], error: null }));
    const client = { from: () => permissiveBuilder(), rpc } as unknown as SupabaseClient;
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "https://test.supabase.co",
      serviceRoleKey: "service_role_test_key_not_a_real_secret",
      retrievalEmbeddingProvider: embeddingProvider,
      client
    });
    const before = structuredClone(store.snapshot());
    const pending = store.getContextFromSnapshotAsync({
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
      lifecycle: "session-start", taskHint: "store cancellation", signal: controller.signal
    });
    for (let turn = 0; turn < 10 && !finishEmbed; turn += 1) await Promise.resolve();
    expect(finishEmbed).toBeTypeOf("function");
    expect(receivedSignal).toBe(controller.signal);
    controller.abort(new Error("bootstrap deadline"));
    finishEmbed!({ model: "test-embedding", dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
      vector: new Array(DEFAULT_EMBEDDING_DIMENSIONS).fill(0.01) });

    await expect(pending).rejects.toThrow("bootstrap deadline");
    expect(rpc).not.toHaveBeenCalled();
    expect(store.snapshot().retrievalReceipts).toEqual(before.retrievalReceipts);
    expect(store.snapshot().contextExposures).toEqual(before.contextExposures);
  });

  it.each([false, true])("rejects fresh-read hydration cancellation with lifecycle session-start=%s before retrieval", async (bootstrap) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
    const { store, rpcCalls } = makeStore(() => "resolve-empty");
    const controller = new AbortController();
    let finishRefresh: (() => void) | undefined;
    const refresh = vi.spyOn(store, "refresh").mockImplementation(async (_scope, options) => {
      expect(options?.signal).toBe(controller.signal);
      return new Promise((resolve) => { finishRefresh = () => resolve(undefined as never); });
    });
    const before = structuredClone(store.snapshot());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const pending = store.getContextAsync({
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex",
        ...(bootstrap ? { lifecycle: "session-start" as const } : {}), taskHint: "hydration cancellation", signal: controller.signal
      });
      expect(finishRefresh).toBeTypeOf("function");
      controller.abort(new Error("bootstrap deadline"));
      finishRefresh!();

      // PR #987 makes the trusted read declaration authoritative, not caller lifecycle
      // metadata: cancellation cannot turn a fresh frame into a stale snapshot response.
      await expect(pending).rejects.toThrow(/^bootstrap deadline$/);
      expect(store.snapshot().retrievalReceipts).toEqual(before.retrievalReceipts);
      expect(store.snapshot().contextExposures).toEqual(before.contextExposures);
      expect(rpcCalls).toEqual([]);
    } finally {
      refresh.mockRestore();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("absorbs a lone transient timeout: retries once, retrieval stays on the RPC arm (no degrade)", async () => {
    const { store, rpcCalls } = makeStore((n) => (n === 1 ? "throw-timeout" : "resolve-empty"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runContext(store);
    const degraded = pgvectorDegradeWarns(warn);
    warn.mockRestore();

    expect(rpcCalls).toHaveLength(2); // 1 transient blip + 1 retry that succeeds
    expect(degraded).toBe(0); // recovered before the catch — never fell back to lexical
  });

  it("still degrades fail-soft when the timeout persists past the retry", async () => {
    const { store, rpcCalls } = makeStore(() => "throw-timeout");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runContext(store);
    const degraded = pgvectorDegradeWarns(warn);
    warn.mockRestore();

    expect(rpcCalls).toHaveLength(2); // 1 initial + 1 retry, then give up (HYDRATE_READ_RETRIES = 1)
    expect(degraded).toBe(1); // degraded to in-memory lexical — surface never bricks
  });

  it("never retries a real (non-transient) RPC error — fails fast to the lexical fallback", async () => {
    const { store, rpcCalls } = makeStore(() => "throw-nontransient");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runContext(store);
    const degraded = pgvectorDegradeWarns(warn);
    warn.mockRestore();

    expect(rpcCalls).toHaveLength(1); // a permission error is not transient → no retry
    expect(degraded).toBe(1);
  });

  it("happy path is a single attempt (byte-identical to pre-retry: Codex/other surfaces unchanged)", async () => {
    const { store, rpcCalls } = makeStore(() => "resolve-empty");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runContext(store);
    const degraded = pgvectorDegradeWarns(warn);
    warn.mockRestore();

    expect(rpcCalls).toHaveLength(1); // no retry when the first attempt succeeds
    expect(degraded).toBe(0);
  });

  it("passes the pure-semantic boundary + exact-match multiplier knobs to the RPC (T2c arm parity)", async () => {
    // Before T2c the context-frame caller omitted both args, leaving the SQL arm on its legacy
    // `boundary = 0` default while the in-memory arm escaped at lexicalTop < 0.05 — the two arms
    // ranked differently near the boundary. Pin the pass-through to the same knobs doc-search uses.
    const { store, rpcArgs } = makeStore(() => "resolve-empty");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runContext(store);
    warn.mockRestore();

    expect(rpcArgs).toHaveLength(1);
    expect(rpcArgs[0]!.arg_pure_semantic_boundary).toBe(knobNumber("retrieval.pureSemanticBoundary"));
    expect(rpcArgs[0]!.arg_exact_match_score_multiplier).toBe(knobNumber("retrieval.exactMatchScoreMultiplier"));
  });

  it.each([
    { taskHint: "current calyra payment routing value", expected: false },
    { taskHint: "release-aurora", expected: true }
  ])("passes slug exact eligibility=$expected for $taskHint", async ({ taskHint, expected }) => {
    const { store, rpcArgs } = makeStore(() => "resolve-empty");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runContext(store, taskHint, slugTuning(1));
    } finally {
      warn.mockRestore();
    }

    expect(rpcArgs).toHaveLength(1);
    expect(rpcArgs[0]!.arg_slug_exact_enabled).toBe(expected);
  });
});

// Issue #516. The document search read retries a rate-limited query embed inside a hard bound and
// marks the keyword answer when the limit outlasts it. The context read is deliberately NOT
// retried: it runs under the frame deadline on the latency-critical path and already reports its
// lexical degradation with the reason.
describe("query embedding rate limit on the read paths", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  function limitedProvider(failures: number): { provider: EmbeddingProvider; attempts: () => number } {
    let attempts = 0;
    const base = fixedEmbeddingProvider();
    return {
      attempts: () => attempts,
      provider: {
        ...base,
        embed: async (request) => {
          attempts += 1;
          if (attempts <= failures) throw new Error("Gemini embedding request failed with 429: RESOURCE_EXHAUSTED");
          return base.embed(request);
        }
      }
    };
  }

  async function search(store: SupabaseHubStore) {
    // Read the receipt the moment the search resolves: this harness's fake client lets a later
    // store refresh rewrite in-memory rows, which is not what these cases are about.
    const pending = store.searchDocumentsSemantic({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      query: "retrieval retry"
    }).then((result) => ({ metadata: { ...(result.retrievalReceipt.metadata ?? {}) } as Record<string, unknown> }));
    return pending;
  }

  it("document search retries the query embed and then reaches the hybrid RPC", async () => {
    const limited = limitedProvider(1);
    const { store, rpcCalls } = makeStore(() => "resolve-empty", limited.provider);

    const result = await search(store);

    expect(limited.attempts()).toBe(2);
    expect(rpcCalls).toHaveLength(1);
    expect(result.metadata).toMatchObject({ mode: "document-search-semantic-empty-keyword-fallback" });
    expect(result.metadata).not.toHaveProperty("semanticFallbackReason");
  });

  it("document search falls back to keyword last and says the embed was rate limited", async () => {
    const limited = limitedProvider(Number.POSITIVE_INFINITY);
    const { store, rpcCalls } = makeStore(() => "resolve-empty", limited.provider);

    const result = await search(store);

    expect(limited.attempts()).toBe(3);
    expect(rpcCalls).toHaveLength(0);
    expect(result.metadata).toMatchObject({
      mode: "document-search-semantic-rate-limited-keyword-fallback",
      semanticFallbackReason: "embedding_rate_limited",
      embeddingAttempts: 3
    });
  });

  it("document search leaves a non-rate-limit embed failure unretried and unmarked", async () => {
    let attempts = 0;
    const provider: EmbeddingProvider = {
      ...fixedEmbeddingProvider(),
      embed: async () => { attempts += 1; throw new Error("GeminiEmbeddingProvider requires GEMINI_API_KEY or GOOGLE_AI_API_KEY."); }
    };
    const { store, rpcCalls } = makeStore(() => "resolve-empty", provider);

    const result = await search(store);

    expect(attempts).toBe(1);
    expect(rpcCalls).toHaveLength(0);
    expect(result.metadata).not.toHaveProperty("semanticFallbackReason");
    expect(String(result.metadata.mode ?? "")).not.toMatch(/rate-limited/);
  });

  it("the context read makes one embed call and reports its degradation instead of waiting", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const limited = limitedProvider(Number.POSITIVE_INFINITY);
    const { store, rpcCalls } = makeStore(() => "resolve-empty", limited.provider);

    await runContext(store);

    expect(limited.attempts()).toBe(1);
    expect(rpcCalls).toHaveLength(0);
    expect(pgvectorDegradeWarns(warn)).toBe(1);
  });
});
