// Thin compat re-export. The local-vector cache scorer stack moved to @serai/core
// (packages/core/src/retrieval/local-vector-scorer.ts, ctx-audit-v1 P2) so every surface — the CLI
// `hub` command AND the MCP server — ranks the in-core retrieval arm identically. Kept as a module
// so existing CLI import sites (index, handlers/identity, bench/latency) and the source-shape guard
// (`from "./embedding-rank.js"`) keep compiling.
export {
  DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS,
  buildLocalVectorScorerFactory,
  embeddingCacheMaxAgeMsFromEnv,
  inspectLocalVectorCache,
  localVectorRankingEnabled,
  resolveLocalVectorScorerFactory,
  type LocalVectorCacheHealth,
  type LocalVectorScorerFactoryInput,
  type LocalVectorUnavailableReason
} from "@serai/core";
