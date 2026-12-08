// The embedding provider every retrieval path embeds with.
//
// Pure env-driven construction: pick deterministic (tests/demo) or Gemini, then wrap the Gemini
// provider in the two-layer query-embed cache. Nothing here opens a database connection — the
// provider is handed to the Supabase index-maintenance path AND to the local vector-cache scorer,
// which is a strictly offline reader. It lived in `supabase/retrieval-embeddings.ts` beside the
// pgvector maintenance code, which made the offline scorer link the Supabase runtime graph for a
// factory that never touches it (and, through `retrieval/index.ts`, put that graph on the slim
// hook entrypoint — `apps/cli/test/hook-import-graph.test.ts` ratchets it out).
// `supabase/retrieval-embeddings.ts` re-exports it, so its existing callers are unchanged.
import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  DeterministicEmbeddingProvider,
  GeminiEmbeddingProvider,
  type EmbeddingProvider
} from "../embedding.js";
import {
  defaultQueryEmbeddingCacheDir,
  queryEmbeddingCacheDisabled,
  QueryEmbeddingCache,
  withQueryEmbeddingCache
} from "../embedding-query-cache.js";

export function createRetrievalEmbeddingProvider(env: NodeJS.ProcessEnv = process.env): EmbeddingProvider {
  const requested = env.SERAI_RETRIEVAL_EMBEDDING_PROVIDER?.trim().toLowerCase();
  const demoMode = env.SERAI_RUNTIME_MODE === "demo" || env.SERAI_FORCE_DEMO === "1" || env.VEGRUN_FORCE_DEMO === "1";
  const testMode = env.NODE_ENV === "test" || Boolean(env.VITEST);
  if (requested === "deterministic" || demoMode || testMode) {
    return new DeterministicEmbeddingProvider(DEFAULT_EMBEDDING_DIMENSIONS);
  }
  if (requested && requested !== "gemini") {
    throw new Error(`Unsupported SERAI_RETRIEVAL_EMBEDDING_PROVIDER ${requested}; expected gemini or deterministic.`);
  }

  // Provider construction must not disable lexical retrieval on a credential-free host.
  // A keyless Gemini provider rejects embedding itself; the local scorer handles that
  // as unavailable semantic ranking. Never substitute synthetic vectors in real mode.
  // Explicit empty string also prevents Gemini from inheriting a different process.env.
  const apiKey = env.GEMINI_API_KEY?.trim() || env.GOOGLE_AI_API_KEY?.trim() || "";
  // Trim, and treat a blank as unset (`||`, not `??`) — the same rule the two reads above use.
  // `??` only falls back on null/undefined, so a padded or empty env value became the model
  // itself, and defaultModel is stamped verbatim into the embedding-cache header. The model-name
  // helper trims for the request URL, so the padding never reached the network — only the header,
  // where embeddingCacheHeadersMatch compares by equality and a mismatch discards the cache. A
  // copied value with a trailing space therefore cost a full re-pull on every open.
  const requestedModel = env.SERAI_RETRIEVAL_EMBEDDING_MODEL?.trim();
  const gemini = new GeminiEmbeddingProvider({
    apiKey,
    model: requestedModel || DEFAULT_GEMINI_EMBEDDING_MODEL,
    dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
    queryTimeoutMs: 4_000
  });
  // ctx-audit-v1 P1a: memoize query-task embeds. In-process LRU covers the long-lived
  // MCP server; the disk layer (SERAI_QUERY_EMBED_CACHE_DIR, default ~/.serai/cache)
  // covers process-per-invocation CLI runs. SERAI_QUERY_EMBED_CACHE=0 disables the
  // whole cache. Deterministic/test providers stay unwrapped so tests remain pure.
  if (!apiKey || queryEmbeddingCacheDisabled(env)) return gemini;
  return withQueryEmbeddingCache(gemini, new QueryEmbeddingCache({ dir: defaultQueryEmbeddingCacheDir(env) }));
}
