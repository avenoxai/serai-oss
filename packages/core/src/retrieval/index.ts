// Targeted re-export of exactly the public retrieval symbols. Modules export extra helpers
// (internal.ts primitives, classify.sourceWeight) for sibling use ONLY; never list them here.
export {
  classifyRetrievalQuery,
  extractEntityAnchors,
  extractExactAnchors,
  extractSlugAnchor,
  queryClassifierRules,
  resolveRetrievalBudget,
  sourceWeightsForRule,
  type QueryClassifierRule
} from "./classify.js";
export {
  buildSearchableRecords,
  SearchableRecordRedactionMemo,
  SearchableRecordsActorRequiredError,
  searchableRecordsActorRequiredMessage,
  // The single authority for what `retrieval.authorityDemotionEnabled` /
  // `retrieval.authorityAnnotationEnabled` / the deprecated `retrieval.authorityContextEnabled`
  // alias mean. Public so surfaces OUTSIDE core that render or sweep authority — the L2 prompt
  // capsule and knob sweep in apps/cli — read one semantic instead of re-deriving it from the
  // alias and drifting into half-wired arms.
  resolveAuthorityGates,
  retrievalRecordAclStamp,
  type AuthorityGates,
  type RetrievalRecordAclStamp,
  type SearchableRecord
} from "./records.js";
export {
  buildRetrievalDocumentEmbeddingRequest,
  RetrievalEmbeddingTextMemo,
  retrievalEmbeddingInputHash
} from "./embedding-keys.js";
export {
  DEFAULT_EMBEDDING_CACHE_MAX_AGE_MS,
  buildLocalVectorScorerFactory,
  embeddingCacheHeaderForProvider,
  embeddingCacheMaxAgeMsFromEnv,
  inspectLocalVectorCache,
  localVectorRankingEnabled,
  resolveLocalVectorScorerFactory,
  type LocalVectorCacheHealth,
  type LocalVectorScorerFactoryInput,
  type LocalVectorUnavailableReason
} from "./local-vector-scorer.js";
export {
  buildHybridRetrievalViewerArgs,
  type HybridRetrievalSqlRow,
  type HybridRetrievalViewerArgs
} from "./sql.js";
export {
  clearRetrievalCache,
  markRetrievalResultDegraded,
  RETRIEVAL_CACHE_TTL_MS,
  resolveRetrievalQueryContext,
  retrieveForContext,
  retrieveForContextFromSqlRows,
  retrieveForContextWithVectors,
  RRF_K,
  type RetrievalSemanticCoverage,
  type RetrievalQueryContext,
  type RetrievalResult,
  type SemanticVectorScorer,
  type SemanticVectorScorerFactory
} from "./engine.js";
export {
  buildRetrievalUsageIndex,
  incrementDocumentInjectionFeedback,
  incrementRetrievalUsage,
  MAX_RETRIEVAL_USAGE_ITEMS_PER_FEEDBACK,
  RETRIEVAL_USAGE_MAX_BOOST,
  retrievalUsageBoost,
  retrievalUsageRecordId,
  type DocumentInjectionFeedbackOutcome,
  type DocumentInjectionFeedbackSignal,
  type RetrievalUsageIndex
} from "./usage.js";
