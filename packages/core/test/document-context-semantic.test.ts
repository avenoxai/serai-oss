import { afterEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createDemoDataset } from "../src/fixtures.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { DEFAULT_EMBEDDING_DIMENSIONS, type EmbeddingProvider } from "../src/embedding.js";
import { knobNumber } from "../src/tuning/index.js";

// Context v3 T3: hub document-context routes through the document-scoped hybrid RPC on the
// Supabase store (migration 20260702000200) and degrades to the lexical rankChunks path on any
// failure. These drive the real public method (getDocumentContextSemantic) with an injected rpc
// and pin the contract:
//   • the RPC call is document-scoped (arg_document_id) and reads the same boundary/multiplier
//     knobs as every other arm;
//   • RPC rows become semantic-ranked chunks with cosine evidence on the receipt;
//   • RPC failure / empty hits / missing query all fall back to the lexical path — the surface
//     never bricks and never waits on a vector backend it does not have.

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

type RpcRow = Record<string, unknown>;

function makeStore(respond: (args: Record<string, unknown>) => RpcRow[] | Error, provider: EmbeddingProvider = fixedEmbeddingProvider()) {
  const rpcArgs: Array<Record<string, unknown>> = [];
  const rpc = (fn: string, args?: Record<string, unknown>) => {
    if (fn !== "hybrid_retrieve_embeddings") return Promise.resolve({ data: [], error: null });
    rpcArgs.push(args ?? {});
    const outcome = respond(args ?? {});
    if (outcome instanceof Error) return Promise.reject(outcome);
    return Promise.resolve({ data: outcome, error: null });
  };
  const client = { from: () => permissiveBuilder(), rpc } as unknown as SupabaseClient;
  const store = new SupabaseHubStore(createDemoDataset(), {
    url: "https://test.supabase.co",
    serviceRoleKey: "service_role_test_key_not_a_real_secret",
    retrievalEmbeddingProvider: provider,
    client
  });
  return { store, rpcArgs };
}

/**
 * Fails only the QUERY embed with a 429-shaped error and answers document embeds normally. The
 * split matters: upsertDocument embeds the written document through a queued background job, so a
 * provider that threw for every task would race the attempt count this test is asserting on.
 */
function rateLimitedQueryEmbeddingProvider(attempts: number[]): EmbeddingProvider {
  return {
    name: "test-rate-limited-embedding",
    defaultModel: "test-embedding",
    embed: async (request) => {
      if (request.task === "retrieval_query" || request.task === "code_retrieval_query") {
        attempts.push(1);
        throw new Error("Gemini embedding request failed with 429: RESOURCE_EXHAUSTED: quota exceeded");
      }
      return {
        model: "test-embedding",
        dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
        vector: new Array(DEFAULT_EMBEDDING_DIMENSIONS).fill(0.01)
      };
    }
  };
}

function brokenQueryEmbeddingProvider(attempts: number[]): EmbeddingProvider {
  return {
    name: "test-broken-embedding",
    defaultModel: "test-embedding",
    embed: async (request) => {
      if (request.task === "retrieval_query" || request.task === "code_retrieval_query") {
        attempts.push(1);
        throw new Error("connect ECONNREFUSED 127.0.0.1:4433");
      }
      return {
        model: "test-embedding",
        dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
        vector: new Array(DEFAULT_EMBEDDING_DIMENSIONS).fill(0.01)
      };
    }
  };
}

function seedDocument(store: SupabaseHubStore): { docId: string; chunkId: string } {
  const created = store.upsertDocument({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    path: "notes/semantic-context.md",
    title: "Semantic Context Note",
    content: "# Semantic Context Note\n\nVesting cliffs and treasury runway for the launch."
  });
  const docId = created.document.id;
  const doc = store.snapshot().documents.find((item) => item.id === docId)!;
  const chunk = store
    .snapshot()
    .documentChunks.find((item) => item.documentId === docId && item.revisionId === doc.currentRevisionId);
  if (!chunk) throw new Error("expected the seeded document to have a chunk");
  return { docId, chunkId: chunk.id };
}

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };

describe("SupabaseHubStore.getDocumentContextSemantic (ctx-v3 T3)", () => {
  it("scopes the RPC to the document, passes the arm-parity knobs, and surfaces cosine evidence", async () => {
    // The responder closes over the chunk id, which only exists after seeding — so seed first,
    // then let the RPC row reference the real chunk.
    let seededChunkId = "";
    const { store, rpcArgs } = makeStore(() => [
      {
        id: "00000000-0000-4000-8000-000000000301",
        source_kind: "docs",
        source_id: seededChunkId,
        semantic_score: 0.71,
        fused_relevance: 0.093,
        source_metadata: {}
      }
    ]);
    const { docId, chunkId } = seedDocument(store);
    seededChunkId = chunkId;

    const result = await store.getDocumentContextSemantic({
      ...SCOPE,
      documentId: docId,
      query: "vesting cliffs"
    });

    expect(rpcArgs).toHaveLength(1);
    const args = rpcArgs[0]!;
    expect(args.arg_document_id).toBe(docId);
    expect(args.arg_source_weights).toEqual({ docs: 3 });
    expect(args.arg_pure_semantic_boundary).toBe(knobNumber("retrieval.pureSemanticBoundary"));
    expect(args.arg_exact_match_score_multiplier).toBe(knobNumber("retrieval.exactMatchScoreMultiplier"));

    expect(result.chunks.map((chunk) => chunk.id)).toEqual([chunkId]);
    expect(result.retrievalReceipt.metadata).toMatchObject({ mode: "document-context-semantic", documentId: docId });
    const evidence = result.retrievalReceipt.metadata?.hits as Array<{ chunkId: string; semanticSimilarity?: number }>;
    expect(evidence[0]).toMatchObject({ chunkId, semanticSimilarity: 0.71 });
  });

  it("falls back to the lexical path when the RPC fails (surface never bricks)", async () => {
    const { store, rpcArgs } = makeStore(() => new Error("permission denied for function hybrid_retrieve_embeddings"));
    const { docId } = seedDocument(store);

    const result = await store.getDocumentContextSemantic({
      ...SCOPE,
      documentId: docId,
      query: "vesting cliffs"
    });

    expect(rpcArgs).toHaveLength(1); // non-transient → no retry
    expect(result.retrievalReceipt.metadata).toMatchObject({ mode: "document-context" });
    expect(result.chunks.length).toBeGreaterThan(0); // lexical ranking still answers
  });

  it("marks the empty-hit fallback so telemetry can distinguish it from a lexical-only run", async () => {
    const { store } = makeStore(() => []);
    const { docId } = seedDocument(store);

    const result = await store.getDocumentContextSemantic({
      ...SCOPE,
      documentId: docId,
      query: "vesting cliffs"
    });

    expect(result.retrievalReceipt.metadata).toMatchObject({ mode: "document-context-semantic-empty-keyword-fallback" });
    expect(result.chunks.length).toBeGreaterThan(0);
  });

  it("skips the RPC entirely when there is no query to embed", async () => {
    const { store, rpcArgs } = makeStore(() => []);
    const { docId } = seedDocument(store);

    const result = await store.getDocumentContextSemantic({
      ...SCOPE,
      documentId: docId
    });

    expect(rpcArgs).toHaveLength(0);
    expect(result.retrievalReceipt.metadata).toMatchObject({ mode: "document-context" });
  });

  // A 429 is transient and the write paths already retry it, so the read path must too — and when
  // it still fails it has to be visible. Before this, a saturated quota produced the same bare
  // "document-context" receipt as a genuinely missing provider, so the two were indistinguishable.
  it("retries a rate-limited query embed and tags the fallback so a quota blip is not silent", async () => {
    const attempts: number[] = [];
    const { store, rpcArgs } = makeStore(() => [], rateLimitedQueryEmbeddingProvider(attempts));
    const { docId } = seedDocument(store);

    const result = await store.getDocumentContextSemantic({
      ...SCOPE,
      documentId: docId,
      query: "vesting cliffs"
    });

    expect(rpcArgs).toHaveLength(0); // never reached retrieval
    expect(attempts.length).toBe(3); // 1 attempt + defaultRateLimitRetries (2), not a single call
    expect(result.retrievalReceipt.metadata).toMatchObject({
      mode: "document-context-semantic-rate-limited-keyword-fallback"
    });
    expect(result.chunks.length).toBeGreaterThan(0); // the surface still answers
  });

  it("leaves a non-rate-limit failure untagged, so only a 429 claims the rate-limit marker", async () => {
    const attempts: number[] = [];
    const { store } = makeStore(() => [], brokenQueryEmbeddingProvider(attempts));
    const { docId } = seedDocument(store);

    const result = await store.getDocumentContextSemantic({
      ...SCOPE,
      documentId: docId,
      query: "vesting cliffs"
    });

    expect(attempts.length).toBe(1); // non-rate-limit → no retry budget spent
    expect(result.retrievalReceipt.metadata).toMatchObject({ mode: "document-context" });
    expect(String(result.retrievalReceipt.metadata?.mode)).not.toContain("rate-limited");
  });
});

// Issue #516: a provider rate limit on the query embed is transient. The read retries it within a
// hard bound, and when the limit outlasts the retry the lexical answer says why it is lexical.
describe("SupabaseHubStore.getDocumentContextSemantic query-embed rate limit", () => {
  function queryProvider(fail: (attempt: number) => Error | undefined): { provider: EmbeddingProvider; attempts: () => number } {
    let attempts = 0;
    const base = fixedEmbeddingProvider();
    return {
      attempts: () => attempts,
      provider: {
        ...base,
        embed: async (request) => {
          if (request.task !== "retrieval_query" && request.task !== "code_retrieval_query") return base.embed(request);
          attempts += 1;
          const error = fail(attempts);
          if (error) throw error;
          return base.embed(request);
        }
      }
    };
  }

  async function ask(store: SupabaseHubStore, docId: string) {
    // Read the result the moment the read resolves, before the store's background persistence touches it.
    const pending = store.getDocumentContextSemantic({ ...SCOPE, documentId: docId, query: "vesting cliffs" })
      .then((result) => ({
        metadata: { ...(result.retrievalReceipt.metadata ?? {}) } as Record<string, unknown>,
        chunkCount: result.chunks.length,
        documentId: result.document?.id
      }));
    return pending;
  }

  it("retries a rate-limited query embed and then uses the semantic path", async () => {
    const query = queryProvider((attempt) => (attempt < 3 ? new Error("Gemini embedding request failed with 429: RESOURCE_EXHAUSTED") : undefined));
    const { store, rpcArgs } = makeStore(() => [], query.provider);
    const { docId } = seedDocument(store);

    const result = await ask(store, docId);

    expect(query.attempts()).toBe(3);
    expect(rpcArgs).toHaveLength(1);
    expect(result.metadata).toMatchObject({ mode: "document-context-semantic-empty-keyword-fallback" });
    expect(result.metadata).not.toHaveProperty("semanticFallbackReason");
  });

  it("falls back to lexical last and marks the receipt when the limit outlasts the retry", async () => {
    const query = queryProvider(() => new Error("Gemini embedding request failed with 429: RESOURCE_EXHAUSTED"));
    const { store, rpcArgs } = makeStore(() => [], query.provider);
    const { docId } = seedDocument(store);

    const result = await ask(store, docId);

    expect(query.attempts()).toBe(3);
    expect(rpcArgs).toHaveLength(0);
    expect(result.metadata).toMatchObject({
      mode: "document-context-semantic-rate-limited-keyword-fallback",
      semanticFallbackReason: "embedding_rate_limited",
      embeddingAttempts: 3
    });
    // Still a real lexical answer over the same document, not an empty shell.
    expect(result.chunkCount).toBeGreaterThan(0);
    expect(result.documentId).toBe(docId);
  });

  it("neither retries nor marks a failure that is not a rate limit", async () => {
    const query = queryProvider(() => new Error("GeminiEmbeddingProvider requires GEMINI_API_KEY or GOOGLE_AI_API_KEY."));
    const { store, rpcArgs } = makeStore(() => [], query.provider);
    const { docId } = seedDocument(store);

    const result = await ask(store, docId);

    expect(query.attempts()).toBe(1);
    expect(rpcArgs).toHaveLength(0);
    expect(result.metadata).toMatchObject({ mode: "document-context" });
    expect(result.metadata).not.toHaveProperty("semanticFallbackReason");
  });
});
