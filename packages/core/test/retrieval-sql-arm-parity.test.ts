import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createDemoDataset } from "../src/fixtures.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { DEFAULT_EMBEDDING_DIMENSIONS, type EmbeddingProvider } from "../src/embedding.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import { resolveRetrievalQueryContext } from "../src/retrieval.js";

// ctx-parity regressions (72h F-CTX-SQL-EXACT-ANCHOR-DRIFT + F-CTX-SQL-WEIGHTS-TUNING-DRIFT):
// the pgvector arm must build its RPC args from the SAME resolveRetrievalQueryContext the TS
// arm uses. Concretely:
//   • arg_exact_anchor_text carries the BASE query (task/taskHint/eventName) — an ADR id, UUID,
//     or path present only in session-intent text must never reach the SQL exact-anchor CTE;
//   • arg_source_weights carries the tuning+goal+intent merge (not the bare rule weights);
//   • the boundary/multiplier/rrf-k knobs are read tuning-aware, like engine.ts does.
// These capture the rpc args off the real public path (getContextFromSnapshotAsync →
// retrieveContextViaPgvector) with an injected client, mirroring retrieval-rpc-retry.test.ts.

function fixedEmbeddingProvider(): EmbeddingProvider {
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

function makeStore() {
  const rpcArgs: Array<Record<string, unknown>> = [];
  const rpc = (fn: string, args?: Record<string, unknown>) => {
    if (fn === "hybrid_retrieve_embeddings") rpcArgs.push(args ?? {});
    return Promise.resolve({ data: [], error: null });
  };
  const client = { from: () => permissiveBuilder(), rpc } as unknown as SupabaseClient;
  const store = new SupabaseHubStore(createDemoDataset(), {
    url: "https://test.supabase.co",
    serviceRoleKey: "service_role_test_key_not_a_real_secret",
    retrievalEmbeddingProvider: fixedEmbeddingProvider(),
    client
  });
  return { store, rpcArgs };
}

const BASE_QUERY = "review deploy runbook wiring";

async function runContext(store: SupabaseHubStore, extra: Record<string, unknown> = {}): Promise<void> {
  await store.getContextFromSnapshotAsync({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    taskHint: BASE_QUERY,
    budget: { tier: "custom", maxItems: 3, maxTokens: 1_200 },
    limit: 20,
    ...extra
  } as Parameters<SupabaseHubStore["getContextFromSnapshotAsync"]>[0]);
}

describe("pgvector arm routes through the shared retrieval query context", () => {
  it("sends the BASE query as arg_exact_anchor_text — intent text never reaches the anchor arg", async () => {
    const { store, rpcArgs } = makeStore();
    await runContext(store, { sessionIntent: "focus ADR-42 payment settlement rails" });

    expect(rpcArgs).toHaveLength(1);
    const args = rpcArgs[0]!;
    // The anchor text is exactly the base query — no intent/goal expansion.
    expect(args.arg_exact_anchor_text).toBe(BASE_QUERY);
    // The semantic query IS intent-expanded (cache key varies by intent), so the two args differ
    // and the intent-only "ADR-42" token lives only on the semantic side.
    expect(args.arg_query_text).not.toBe(BASE_QUERY);
    expect(String(args.arg_query_text).toLowerCase()).toContain("adr");
    expect(String(args.arg_exact_anchor_text).toLowerCase()).not.toContain("adr");
  });

  it("sends the tuning+goal+intent-merged source weights, byte-equal to the TS arm's resolver", async () => {
    const { store, rpcArgs } = makeStore();
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: BASE_QUERY,
      sessionIntent: "focus durable memory decisions for deploy wiring",
      budget: { tier: "custom", maxItems: 3, maxTokens: 1_200 },
      limit: 20
    };
    await store.getContextFromSnapshotAsync(input as Parameters<SupabaseHubStore["getContextFromSnapshotAsync"]>[0]);

    expect(rpcArgs).toHaveLength(1);
    const expected = resolveRetrievalQueryContext(
      store.snapshot(),
      input as Parameters<typeof resolveRetrievalQueryContext>[1]
    );
    expect(rpcArgs[0]!.arg_source_weights).toEqual(expected.sourceWeights);
    // The intent merge is visible: an active memory-signal intent floors the memories weight at 2
    // (mergeIntentSourceWeights) — the pre-fix hand-rolled args never carried this.
    expect((rpcArgs[0]!.arg_source_weights as Record<string, number>).memories).toBeGreaterThanOrEqual(2);
  });

  it("reads the boundary/multiplier/rrf-k/fusion/IDF knobs tuning-aware, like the TS arm", async () => {
    const { store, rpcArgs } = makeStore();
    const tuning = {
      ...DEFAULT_TUNING,
      knobs: {
        ...DEFAULT_TUNING.knobs,
        "retrieval.rrfK": { ...DEFAULT_TUNING.knobs["retrieval.rrfK"]!, value: 99 },
        "retrieval.fusionMode": { ...DEFAULT_TUNING.knobs["retrieval.fusionMode"]!, value: 1 },
        "retrieval.lexicalIdfEnabled": { ...DEFAULT_TUNING.knobs["retrieval.lexicalIdfEnabled"]!, value: 1 },
        "retrieval.pureSemanticBoundary": { ...DEFAULT_TUNING.knobs["retrieval.pureSemanticBoundary"]!, value: 0.42 },
        "retrieval.exactMatchScoreMultiplier": { ...DEFAULT_TUNING.knobs["retrieval.exactMatchScoreMultiplier"]!, value: 250 }
      }
    };
    await runContext(store, { tuning });

    expect(rpcArgs).toHaveLength(1);
    expect(rpcArgs[0]!.arg_rrf_k).toBe(99);
    expect(rpcArgs[0]!.arg_pure_semantic_boundary).toBe(0.42);
    expect(rpcArgs[0]!.arg_exact_match_score_multiplier).toBe(250);
    expect(rpcArgs[0]!.arg_fusion_mode).toBe(1);
    expect(rpcArgs[0]!.arg_lexical_idf_enabled).toBe(true);
  });
});
