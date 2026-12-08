import { redactSecretsForEmbedding } from "../encryption.js";
import {
  buildGoalAwareQuery,
  detectGoalMismatch,
  goalLinkBoostForRecord,
  mergeGoalSourceWeights,
  resolveGoalContext
} from "../goals.js";
import { buildIntentAwareQuery, resolveSessionIntent } from "../session-intent.js";
import { sha256 } from "../receipt.js";
import { retainedReceiptSlice } from "../receipt-slice.js";
import { finalRetrievalScore, workspaceRecencyHalfLifeOverrides } from "../recency.js";
import { countTokens } from "../tokenizer.js";
import type { EmbeddingTaskType } from "../embedding.js";
import { ageDays, tokenSetsForParts, tokenizePart, tokens } from "./internal.js";
import {
  classifyRetrievalQuery,
  extractEntityAnchors,
  extractExactAnchors,
  extractSlugAnchor,
  resolveRetrievalBudget,
  sourceWeight,
  sourceWeightsForRule,
  type QueryClassifierRule
} from "./classify.js";
import { buildSearchableRecords, LIVE_EXTERNAL_MEMORY_SOURCE_ID_PREFIX, type SearchableRecord } from "./records.js";
// The pure ranking primitives and the admission/dedupe stage live in sibling leaves; both import
// this module for types only, so neither is an ESM cycle.
import {
  applyAuthorityDemotionToRankedRecords,
  applyAutocut,
  buildCreatedAtPercentileMap,
  buildQueryIdfWeights,
  entityAnchorMatchRatio,
  entityAnchorMultiplier,
  isPolicyOrContractRecord,
  lexicalScore,
  minMaxNormalizedScores,
  polarityMultiplier,
  recordMatchesAnchor,
  recordMatchesSlugAnchor,
  rrf,
  semanticScore,
  type RankedRecordOrder
} from "./scoring.js";
import {
  applyAdmissionGates,
  isRelevantRankedRecord,
  RETRIEVAL_NEAR_DUPLICATE_SIMILARITY,
  suppressNearDuplicateMemories
} from "./admission.js";
import {
  buildRetrievalNegativeFeedbackIndex,
  buildRetrievalUsageIndex,
  negativeRetrievalSignalsFromEnrichment,
  retrievalNegativeFeedbackPenalty,
  usageBoostForRecord,
  type RetrievalNegativeFeedbackIndex,
  type RetrievalUsageIndex
} from "./usage.js";
import { DEFAULT_TUNING, DEFAULT_TUNING_VERSION } from "../tuning/defaults.js";
import { knobNumber } from "../tuning/accessors.js";
import { resolvedTuningSnapshotIdentity } from "../tuning/validate.js";
import { currentLatencyTracer } from "../latency/index.js";
// type-only back-edge (erased at runtime): SQL execution lives in the Supabase RPC.
import type { HybridRetrievalSqlRow } from "./sql.js";
import type { BenchRankedCandidate, BenchRetrievalRankPayload, BenchTraceCollector } from "../bench-trace/index.js";
import type {
  ContextBundleInput,
  ContextRetrievalSummary,
  ContextSessionIntent,
  GoalContext,
  HubDataset,
  ReceiptSliceCoverage,
  ResolvedRetrievalBudget,
  RetrievalCitation,
  RetrievalItem,
  RetrievalReceipt,
  RetrievalSourceKind
} from "../types.js";
import type { HubTuning, ResolvedTuningSnapshotIdentity } from "../tuning/types.js";

// Tests and callers import the item-level demotion from the engine, where it lived before the split.
export { applyAuthorityDemotion } from "./scoring.js";

export const RRF_K = knobNumber("retrieval.rrfK");

export const RETRIEVAL_CACHE_TTL_MS = knobNumber("retrieval.cacheTtlMs");

const RETRIEVAL_CACHE_MAX_ENTRIES = knobNumber("retrieval.cacheMaxEntries");

export interface RankedRecord {
  record: SearchableRecord;
  lexicalRank?: number;
  semanticRank?: number;
  lexicalScore: number;
  semanticScore: number;
  // Whether semanticScore is a real cosine ("vector": pgvector RPC row or local vector cache)
  // or the lexical token-overlap heuristic ("lexical"). Gates semanticSimilarity surfacing —
  // a heuristic score presented as cosine would be a lie.
  semanticProvider?: "vector" | "lexical";
  exactMatch: boolean;
  exactPriority: boolean;
  pureSemanticEscape?: boolean;
  fusedScore: number;
  baseScore: number;
  linkBoost: number;
  usageBoost: number;
  feedbackPenalty: number;
  recencyPercentile: number;
  ageDays: number;
  finalScore: number;
  redactedContent: string;
  redactedForEmbedding: boolean;
  contentTruncatedForBudget?: boolean;
  budgetedTokenCount?: number;
  entityAnchorHit?: boolean;
}

interface CandidateBudgetDecision {
  estimatedTokens: number;
  selected: boolean;
  dropReason?: string;
  rejectReason?: "below-floor" | "zero-evidence" | "explicitly-superseded";
}

interface RetrievalBuildTrace {
  candidates: BenchRankedCandidate[];
}

interface RetrievalBuildOutput {
  result: RetrievalResult;
  trace?: RetrievalBuildTrace;
}

interface RetrievalCacheEntry {
  expiresAt: number;
  signature: string;
  result: RetrievalResult;
}

export interface RetrievalResult {
  items: RetrievalItem[];
  citations: RetrievalCitation[];
  receipt: RetrievalReceipt;
  summary: ContextRetrievalSummary;
}

const retrievalCache = new Map<string, RetrievalCacheEntry>();

function retrievalExecutionMetadata(execution: ContextRetrievalSummary["execution"]): Record<string, unknown> {
  return {
    execution: execution.arm,
    retrievalExecution: execution,
    degraded: execution.degraded,
    ...(execution.degradedFrom ? { degradedFrom: execution.degradedFrom } : {}),
    ...(execution.reason ? { degradationReason: execution.reason } : {})
  };
}

function normalizeDegradationReason(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : String(reason ?? "unknown retrieval degradation");
  return message.slice(0, 240);
}

function rowNumber(value: number | string | undefined, fallback = 0): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

// Cosines can cross an endpoint by a few ulps. Clamp only that rounding noise;
// malformed, non-finite, or materially out-of-range provider values are not evidence.
function validVectorCosine(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < -1 - 1e-6 || value > 1 + 1e-6) {
    return undefined;
  }
  return Math.max(-1, Math.min(1, value));
}

function sqlVectorCosine(value: unknown): number | undefined {
  if (typeof value === "number") return validVectorCosine(value);
  // RPC rows are runtime input despite their TS interface. Do not coerce booleans,
  // arrays, or objects (including user-supplied valueOf/toString methods) into evidence.
  if (typeof value !== "string" || !value.trim()) return undefined;
  return validVectorCosine(Number(value));
}

/** Evidence used by this rank, before admission, dedupe, or budget selection. */
export interface RetrievalSemanticCoverage {
  /** SQL's materialized window is not a claim about vectors for the whole scoped corpus. */
  basis: "scoped-searchable-records" | "materialized-sql-rows";
  mode: "empty" | "lexical-only" | "complete-vector" | "partial-vector" | "no-vector";
  candidateCount: number;
  vectorCandidateCount: number;
  /** Candidates with no usable cosine: native heuristic or SQL lexical-only evidence. */
  nonVectorCandidateCount: number;
  invalidVectorScoreCount: number;
  scorerErrorCount: number;
}

function semanticCoverage(
  ranked: RankedRecord[],
  basis: RetrievalSemanticCoverage["basis"],
  vectorRequested: boolean,
  invalidVectorScoreCount = 0,
  scorerErrorCount = 0
): RetrievalSemanticCoverage {
  const candidateCount = ranked.length;
  const vectorCandidateCount = vectorRequested
    ? ranked.reduce((count, item) => count + Number(item.semanticProvider === "vector"), 0)
    : 0;
  return {
    basis,
    mode: candidateCount === 0 ? "empty"
      : !vectorRequested ? "lexical-only"
      : vectorCandidateCount === candidateCount ? "complete-vector"
      : vectorCandidateCount > 0 ? "partial-vector"
      : "no-vector",
    candidateCount,
    vectorCandidateCount,
    nonVectorCandidateCount: candidateCount - vectorCandidateCount,
    invalidVectorScoreCount,
    scorerErrorCount
  };
}

function signatureList<T>(items: T[], mapItem: (item: T) => string): string[] {
  return items.map(mapItem).sort();
}

function signatureHash(value: unknown): string {
  return sha256(value).slice(0, 16);
}

function datasetSignature(dataset: HubDataset, input: ContextBundleInput, records: SearchableRecord[]): string {
  return sha256({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    goalId: input.goalId ?? null,
    searchableRecords: signatureList(records, (item) => signatureHash({
      id: item.id,
      resourceKind: item.resourceKind,
      resourceId: item.resourceId,
      workspaceId: item.workspaceId,
      projectId: item.projectId,
      scope: item.scope,
      sourceKind: item.sourceKind,
      sourceId: item.sourceId,
      title: item.title,
      content: item.content,
      createdAt: item.createdAt,
      scopePath: item.scopePath,
      semanticPath: item.semanticPath,
      metadata: item.metadata
    })),
    goals: signatureList(dataset.goalProfiles, (item) => `${item.id}:${item.status}:${item.updatedAt}:${sha256({
      name: item.name,
      description: item.description,
      anchors: item.anchors,
      sourceWeightOverrides: item.sourceWeightOverrides,
      toolBoosts: item.toolBoosts,
      skillBoosts: item.skillBoosts
    }).slice(0, 16)}`),
    goalResourceLinks: signatureList(dataset.goalResourceLinks, (item) => `${item.id}:${item.goalId}:${item.resourceKind}:${item.resourceId}:${item.boost}:${item.status}:${item.updatedAt}`),
    markings: signatureList(dataset.resourceMarkings, (item) => `${item.resourceKind}:${item.resourceId}:${item.audience}:${item.maxAudience ?? ""}:${item.seatOwnerId ?? ""}:${item.crewId ?? ""}:${item.projectId ?? ""}:${item.updatedAt}`),
    grants: signatureList(dataset.resourceShareGrants, (item) => `${item.resourceKind}:${item.resourceId}:${item.granteeWorkspaceId}:${item.granteeOwnerId ?? ""}:${item.permission}:${item.status}:${item.expiresAt}:${item.revokedAt ?? ""}`),
    // P2.A5: usage boosts shape ranking, so an increment must invalidate the cached result.
    usage: signatureList(dataset.retrievalUsage ?? [], (item) => `${item.id}:${item.useCount}:${item.lastUsedAt}:${item.injectionCount ?? 0}:${item.usedAfterInjectionCount ?? 0}:${item.unusedInjectionCount ?? 0}:${item.usedWithoutInjectionCount ?? 0}:${item.lastInjectedAt ?? ""}:${item.lastUsedAfterInjectionAt ?? ""}:${item.lastUnusedInjectionAt ?? ""}:${item.lastUsedWithoutInjectionAt ?? ""}`),
    // Negative enrichment feedback is folded into ranking at read time; a new persisted signal
    // must invalidate a cached result even though no aggregate-table migration is needed.
    negativeFeedback: signatureList(dataset.toolEnrichmentFeedback ?? [], (item) => `${item.id}:${item.projectId ?? ""}:${item.verdict}:${item.createdAt}:${sha256(item.usedItems ?? []).slice(0, 16)}`),
    // P2.A6: per-workspace recency tuning shapes ranking, so a settings change must too.
    recencyOverrides: workspaceRecencyHalfLifeOverrides(
      dataset.workspaces.find((workspace) => workspace.id === input.workspaceId)?.settings
    )
  });
}

function nonDefaultTuningVersion(tuning: HubTuning | undefined): string | undefined {
  return tuning && tuning.tuningVersion !== DEFAULT_TUNING_VERSION ? tuning.tuningVersion : undefined;
}

function cacheKey(
  input: ContextBundleInput,
  budget: ResolvedRetrievalBudget,
  consumedTuning: ResolvedTuningSnapshotIdentity
): string {
  return sha256({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    goalId: input.goalId ?? null,
    // D4: raw sessionIntent keyed independently. Budget already varies by a tier-changing
    // intent, but a non-tier-changing intent ("frontend polish") must still split the cache.
    sessionIntent: input.sessionIntent ?? null,
    task: input.task,
    taskHint: input.taskHint,
    eventName: input.eventName,
    tuningVersion: nonDefaultTuningVersion(input.tuning),
    tuningContentHash: consumedTuning.contentHash,
    budget
  });
}

function pruneCache(nowMs: number, tuning?: HubTuning): void {
  for (const [key, entry] of retrievalCache.entries()) {
    if (entry.expiresAt <= nowMs) retrievalCache.delete(key);
  }
  const maxEntries = tuning ? knobNumber("retrieval.cacheMaxEntries", tuning) : RETRIEVAL_CACHE_MAX_ENTRIES;
  while (retrievalCache.size > maxEntries) {
    const first = retrievalCache.keys().next().value as string | undefined;
    if (!first) break;
    retrievalCache.delete(first);
  }
}

// A per-record cosine scorer over the local vector cache (ADR §4.3, P3). Returns undefined
// for a record with no mirrored vector so the ranker falls back to the lexical signal.
export type SemanticVectorScorer = (record: SearchableRecord) => number | undefined;
// The host factory: given the engine-resolved query + embedding task, embed the query and
// return a scorer (or undefined when the query embed/cache is unavailable — lexical fallback).
// Hosts can expose the last unavailable reason for diagnostics without changing the no-fail
// fallback contract.
export type SemanticVectorScorerFactory = ((query: { text: string; task: EmbeddingTaskType; signal?: AbortSignal }) => Promise<SemanticVectorScorer | undefined>) & {
  unavailableReason?: () => string | undefined;
};

export interface RetrievalQueryContext {
  intent: ContextSessionIntent;
  rule: QueryClassifierRule;
  goal: GoalContext;
  sourceWeights: Record<RetrievalSourceKind, number>;
  query: string;
  exactAnchorQuery: string;
  slugAnchor?: string;
}

function mergeIntentSourceWeights(
  sourceWeights: Record<RetrievalSourceKind, number>,
  intent: ContextSessionIntent
): Record<RetrievalSourceKind, number> {
  if (!intent.active || !intentCarriesMemorySignal(intent)) return sourceWeights;
  return {
    ...sourceWeights,
    // Session intent is the short-lived steering wheel for "what this session is about".
    // Give durable memories enough prior to beat incidental version-ledger/source-code overlap,
    // while the query text still decides which memory wins.
    memories: Math.max(sourceWeights.memories, 2)
  };
}

const NON_MEMORY_SHAPING_INTENT_TOKENS = new Set([
  "bench",
  "benchmark",
  "cell",
  "check",
  "eval",
  "evaluation",
  "harness",
  "probe",
  "run",
  "runs",
  "scenario",
  "smoke",
  "suite",
  "test",
  "tests",
  "trial"
]);

function intentCarriesMemorySignal(intent: ContextSessionIntent): boolean {
  return intent.tokens.some((token) => !NON_MEMORY_SHAPING_INTENT_TOKENS.has(token));
}

function negativeFeedbackIndexForContext(
  dataset: HubDataset,
  input: Pick<ContextBundleInput, "workspaceId" | "projectId">
): RetrievalNegativeFeedbackIndex {
  return buildRetrievalNegativeFeedbackIndex(
    negativeRetrievalSignalsFromEnrichment(dataset.toolEnrichmentFeedback),
    input.workspaceId,
    input.projectId
  );
}

// The terminal fallback of the query chain. Every bare lifecycle boot with no task/taskHint and
// no eventName retrieves on this ONE constant string — which classify.ts's isGenericContextTask
// already lists as a degenerate task, so the whole fleet shares one query and one ranking shape.
const GENERIC_BOOT_QUERY = "workspace context";
const BOOT_QUERY_BASIS_MAX_CHARS = 160;
const BOOT_BASIS_UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface BootQueryBasis {
  text: string;
  source: "session-intent" | "project";
}

function compactBootQueryBasisText(value: string): string {
  const cleaned = value.replace(/\s+/g, " ").trim();
  return cleaned.length > BOOT_QUERY_BASIS_MAX_CHARS
    ? `${cleaned.slice(0, BOOT_QUERY_BASIS_MAX_CHARS - 3).trimEnd()}...`
    : cleaned;
}

/**
 * Spend the session signal that IS available when the query chain would otherwise land on the
 * literal `GENERIC_BOOT_QUERY`: the bound session intent first, then project identity (mirroring
 * `contextInputWithProjectRelevance`, which upgrades a generic-LOOKING task but leaves an absent
 * one alone). Gated by `retrieval.bootQueryBasisEnabled` and reached only through the terminal
 * fallback, so taskHint/task/eventName paths stay byte-identical, and the budget tier is
 * untouched (`resolveRetrievalBudget` reads taskHint/task directly) — the arm changes query
 * formation and nothing else.
 */
function deriveBootQueryBasis(
  dataset: HubDataset,
  input: ContextBundleInput,
  intent: ContextSessionIntent
): BootQueryBasis | undefined {
  if (intent.active && intent.text) {
    const intentBasis = compactBootQueryBasisText(intent.text);
    if (intentBasis) return { text: intentBasis, source: "session-intent" };
  }
  const project = input.projectId
    ? dataset.projects.find((item) => item.workspaceId === input.workspaceId && item.id === input.projectId)
    : undefined;
  if (!project) return undefined;
  const slug = project.slug?.trim();
  // A uuid-shaped or id-equal slug carries no retrievable text — it would only add an
  // exact-anchor-looking token to a query nobody wrote.
  const retrievableSlug = slug && slug !== project.id && !BOOT_BASIS_UUID_LIKE.test(slug) ? slug : undefined;
  const projectBasis = compactBootQueryBasisText(
    [project.name, retrievableSlug, project.about].filter((item): item is string => Boolean(item?.trim())).join(" ")
  );
  return projectBasis ? { text: projectBasis, source: "project" } : undefined;
}

// The goal/intent-aware semantic query + source-weight profile shared by every retrieval arm
// (in-memory token-overlap, Supabase pgvector, local vector cache). Factored so the arms can
// never drift on how session intent reaches the semantic query (it does) versus classifier and
// exact-anchor priority (they must NOT — D2: goal+intent keeps goal-only weights). Exported so
// the Supabase pgvector arm builds its RPC args from the SAME resolution instead of a hand-rolled
// copy (F-CTX-SQL-EXACT-ANCHOR-DRIFT / F-CTX-SQL-WEIGHTS-TUNING-DRIFT).
export function resolveRetrievalQueryContext(dataset: HubDataset, input: ContextBundleInput): RetrievalQueryContext {
  const intent = resolveSessionIntent(input);
  const bootBasis = knobNumber("retrieval.bootQueryBasisEnabled", input.tuning) > 0
    ? deriveBootQueryBasis(dataset, input, intent)
    : undefined;
  const baseQuery = input.taskHint ?? input.task ?? input.eventName ?? bootBasis?.text ?? GENERIC_BOOT_QUERY;
  // A basis taken from the session intent IS the whole query already; appending the same text
  // again through the intent-aware builder would double-count its tokens in both arms.
  const intentQuery = bootBasis?.source === "session-intent" && baseQuery === bootBasis.text
    ? baseQuery
    : buildIntentAwareQuery(baseQuery, intent);
  const rule = classifyRetrievalQuery(baseQuery);
  const resolvedGoal = resolveGoalContext(dataset, input);
  const sourceWeights = mergeIntentSourceWeights(
    mergeGoalSourceWeights(sourceWeightsForRule(rule, input.tuning), resolvedGoal),
    intent
  );
  const goal: GoalContext = resolvedGoal.active && resolvedGoal.profile ? {
    ...resolvedGoal,
    sourceWeightSummary: sourceWeights,
    mismatch: detectGoalMismatch(resolvedGoal, rule.name, input.task)
  } : resolvedGoal;
  return {
    intent,
    rule,
    goal,
    sourceWeights,
    query: buildGoalAwareQuery(intentQuery, goal),
    exactAnchorQuery: baseQuery,
    slugAnchor: extractSlugAnchor(baseQuery, input.tuning)
  };
}
function rankRecords(
  records: SearchableRecord[],
  query: string,
  exactAnchorQuery: string,
  slugAnchor: string | undefined,
  sourceWeights: Record<RetrievalSourceKind, number>,
  goal: GoalContext,
  now: Date,
  usageIndex: RetrievalUsageIndex,
  negativeFeedbackIndex: RetrievalNegativeFeedbackIndex,
  recencyOverrides: Partial<Record<RetrievalSourceKind, number>> = {},
  tuning?: HubTuning,
  semanticScorer?: SemanticVectorScorer
): {
  ranked: RankedRecord[];
  pureSemantic: boolean;
  exactMatch: boolean;
  appliedResourceLinkCount: number;
  invalidVectorScoreCount: number;
  scorerErrorCount: number;
} {
  const queryTokens = tokens(query);
  const entityAnchors = knobNumber("retrieval.entityAnchorEnabled", tuning) > 0
    ? extractEntityAnchors(exactAnchorQuery)
    : [];
  const idfEnabled = knobNumber("retrieval.lexicalIdfEnabled", tuning) > 0;
  // HUBREV-P4: redaction runs every secret detector over the whole record, and it is a pure
  // function of the content. The semantic pass and the fusion pass below used to run it twice per
  // record — about 1.7 s of a profiled 56 MB-mirror SessionStart — so the fusion reuses this one.
  // Each body is also tokenized once per rank and shared by the lexical, semantic and IDF sets
  // (tokenizePart keeps its own FIFO, so a large corpus never evicts the query's tokens() entry).
  const redactedByRecord = new Map<SearchableRecord, ReturnType<typeof redactSecretsForEmbedding>>();
  const tokensByRecord = new Map<SearchableRecord, {
    lexical: Set<string>; semantic: Set<string>; semanticIdf: Set<string>;
  }>();
  for (const record of records) {
    const redacted = redactSecretsForEmbedding(record.content);
    redactedByRecord.set(record, redacted);
    const contentPart = tokenizePart(record.content);
    const lexical = tokenSetsForParts(`${record.title} ${record.scopePath} ${record.semanticPath}`, record.content, contentPart);
    const unchanged = redacted.text === record.content;
    // Semantic scoring reads the redacted body, exactly as `${title} ${redacted.text}` did.
    const semantic = unchanged
      ? tokenSetsForParts(record.title, record.content, contentPart)
      : tokenSetsForParts(record.title, redacted.text);
    // Incumbent semantic IDF counts RAW document frequencies, even though scoring uses redacted
    // text. Preserve those weights; changed bodies alone need this extra set when IDF is on.
    const semanticIdf = idfEnabled && !unchanged
      ? tokenSetsForParts(record.title, record.content, contentPart)
      : semantic;
    tokensByRecord.set(record, { lexical, semantic, semanticIdf });
  }
  const lexicalIdfWeights = idfEnabled
    ? buildQueryIdfWeights(
        queryTokens,
        records,
        (record) => tokensByRecord.get(record)!.lexical
      )
    : undefined;
  const semanticIdfWeights = idfEnabled
    ? buildQueryIdfWeights(
        queryTokens,
        records,
        (record) => tokensByRecord.get(record)!.semanticIdf
      )
    : undefined;
  const anchors = extractExactAnchors(exactAnchorQuery);
  const exactMatches = records.filter((record) =>
    (anchors.length > 0 && recordMatchesAnchor(record, anchors)) ||
    (slugAnchor !== undefined && recordMatchesSlugAnchor(record, slugAnchor))
  );
  const lexical = records
    .map((record) => ({ record, score: lexicalScore(queryTokens, tokensByRecord.get(record)!.lexical, lexicalIdfWeights) }))
    .sort((a, b) => b.score - a.score || a.record.id.localeCompare(b.record.id));
  let invalidVectorScoreCount = 0;
  let scorerErrorCount = 0;
  const semantic = records
    .map((record) => {
      // P3: a real cosine score over the local vector cache when present; else the lexical
      // token-overlap heuristic. Either feeds the same RRF rank, so the fusion is unchanged.
      let injected: number | undefined;
      if (semanticScorer) {
        try {
          const supplied = semanticScorer(record);
          injected = validVectorCosine(supplied);
          if (supplied !== undefined && injected === undefined) invalidVectorScoreCount += 1;
        } catch {
          // One unreadable cached vector must not discard the other records' completed scores.
          scorerErrorCount += 1;
        }
      }
      const score = injected ?? semanticScore(queryTokens, tokensByRecord.get(record)!.semantic, semanticIdfWeights);
      return { record, score, provider: injected !== undefined ? ("vector" as const) : ("lexical" as const) };
    })
    .sort((a, b) => b.score - a.score || a.record.id.localeCompare(b.record.id));

  // Rank/percentile lookup maps — built once from the sorted arrays so the per-record
  // fusion below is O(n), not O(n^2) findIndex scans.
  const lexicalRankById = new Map(lexical.map((item, index) => [item.record.id, index]));
  const semanticRankById = new Map(semantic.map((item, index) => [item.record.id, index]));
  const semanticProviderById = new Map(semantic.map((item) => [item.record.id, item.provider]));
  const relativeScoreFusion = knobNumber("retrieval.fusionMode", tuning) === 1;
  const relativeLexicalScoreById = relativeScoreFusion ? minMaxNormalizedScores(lexical) : undefined;
  const relativeSemanticScoreById = relativeScoreFusion ? minMaxNormalizedScores(semantic) : undefined;
  const percentileById = buildCreatedAtPercentileMap(records, now);
  const lexicalTop = lexical[0]?.score ?? 0;
  const hasExactAnchor = anchors.length > 0 || exactMatches.length > 0;
  const pureSemantic = !hasExactAnchor && lexicalTop < knobNumber("retrieval.pureSemanticBoundary", tuning);
  let appliedResourceLinkCount = 0;
  const exactIds = new Set(exactMatches.map((record) => record.id));
  const ranked = records.map((record) => {
    const lexicalIndex = pureSemantic ? -1 : (lexicalRankById.get(record.id) ?? -1);
    const semanticIndex = semanticRankById.get(record.id) ?? -1;
    const redacted = redactedByRecord.get(record) ?? redactSecretsForEmbedding(record.content);
    const linkBoost = goalLinkBoostForRecord(goal, record);
    if (linkBoost > 1) appliedResourceLinkCount += 1;
    const recencyPercentile = percentileById.get(record.id) ?? 1;
    const recordAgeDays = ageDays(record.createdAt, now);
    const armWeight = sourceWeight(sourceWeights, record.sourceKind, tuning);
    const fusedScore = relativeScoreFusion
      ? (pureSemantic ? 0 : relativeLexicalScoreById?.get(record.id) ?? 0) * armWeight +
        (relativeSemanticScoreById?.get(record.id) ?? 0) * armWeight
      : rrf(lexicalIndex >= 0 ? lexicalIndex + 1 : undefined, armWeight, tuning) +
        rrf(semanticIndex >= 0 ? semanticIndex + 1 : undefined, armWeight, tuning);
    const baseScore = finalRetrievalScore({
      sourceKind: record.sourceKind,
      fusedRelevance: fusedScore,
      ageDays: recordAgeDays,
      recencyPercentile,
      halfLifeDaysOverride: recencyOverrides[record.sourceKind]
    }, tuning);
    const usageBoost = usageBoostForRecord(usageIndex, record, now, tuning);
    const polarityBoost = polarityMultiplier(query, record);
    const exactMatch = exactIds.has(record.id);
    const feedbackPenalty = retrievalNegativeFeedbackPenalty(
      negativeFeedbackIndex,
      record,
      now,
      exactMatch || isPolicyOrContractRecord(record),
      tuning
    );
    const entityBoost = entityAnchorMultiplier(record, entityAnchors, tuning);
    const entityAnchorHit = entityAnchors.length > 0 && entityAnchorMatchRatio(record, entityAnchors) > 0;
    return {
      record,
      lexicalRank: lexicalIndex >= 0 ? lexicalIndex + 1 : undefined,
      semanticRank: semanticIndex >= 0 ? semanticIndex + 1 : undefined,
      lexicalScore: lexicalIndex >= 0 ? lexical[lexicalIndex]?.score ?? 0 : 0,
      semanticScore: semanticIndex >= 0 ? semantic[semanticIndex]?.score ?? 0 : 0,
      semanticProvider: semanticProviderById.get(record.id),
      exactMatch,
      exactPriority: exactMatch && polarityBoost === 1,
      fusedScore,
      // P2.A5: bounded usage multiplier (≤ 1.15×) — proven-useful sources rise, capped so
      // popularity can never outvote relevance.
      baseScore,
      linkBoost,
      usageBoost,
      feedbackPenalty,
      recencyPercentile,
      ageDays: recordAgeDays,
      finalScore: baseScore * linkBoost * usageBoost * feedbackPenalty * polarityBoost * entityBoost,
      ...(entityAnchorHit ? { entityAnchorHit: true } : {}),
      redactedContent: redacted.text,
      redactedForEmbedding: redacted.redacted
    };
  });

  ranked.sort((a, b) => {
    const exactDelta = Number(b.exactPriority) - Number(a.exactPriority);
    if (exactDelta) return exactDelta;
    return b.finalScore - a.finalScore || a.record.id.localeCompare(b.record.id);
  });

  return { ranked, pureSemantic, exactMatch: exactMatches.length > 0, appliedResourceLinkCount, invalidVectorScoreCount, scorerErrorCount };
}

function estimatedWireTokens(item: RankedRecord): number {
  return countTokens(JSON.stringify({
    item: {
      workspaceId: item.record.workspaceId,
      projectId: item.record.projectId,
      scope: item.record.scope,
      sourceKind: item.record.sourceKind,
      sourceId: item.record.sourceId,
      title: item.record.title,
      content: item.redactedContent,
      score: Number(item.finalScore.toFixed(6)),
      ...(item.semanticProvider === "vector" && item.semanticScore > 0
        ? { semanticSimilarity: Number(item.semanticScore.toFixed(6)) }
        : {}),
      scopePath: item.record.scopePath,
      semanticPath: item.record.semanticPath,
      redactedForEmbedding: item.redactedForEmbedding,
      metadata: item.record.metadata
    },
    citation: {
      sourceKind: item.record.sourceKind,
      sourceId: item.record.sourceId,
      title: item.record.title,
      excerpt: item.redactedContent.slice(0, 240),
      scopePath: item.record.scopePath,
      semanticPath: item.record.semanticPath,
      score: Number(item.finalScore.toFixed(6))
    }
  }), "mixed");
}

function budgetTokensForItem(item: RankedRecord, budget: ResolvedRetrievalBudget): number {
  if (budget.budgetMode === "content") {
    return item.budgetedTokenCount ?? countTokens(item.redactedContent, item.record.sourceKind === "repo_code" ? "code" : "mixed");
  }
  return estimatedWireTokens(item);
}

const LIVE_EXTERNAL_MEMORY_RESERVATION_SIZE = 1;
// Source diversity is a soft cap: do not trade down to weak cross-source noise
// when a same-source sibling is clearly the better-ranked context.
const SOURCE_DIVERSITY_MIN_SCORE_RATIO = 0.9;
// A serialized retrieval item/citation envelope has a non-zero JSON/tokenizer
// floor even when content is empty. Keep this deliberately below the measured
// minimal o200k envelope so it is only used as a safe early-exit guard.
const MIN_POSSIBLE_WIRE_ITEM_TOKENS = 64;
// Content-mode budgets count only the retrieved payload, but sub-4-token payloads
// are too small to carry useful context. Stop scanning the tail once only crumbs
// remain instead of tokenizing thousands of records to find ornamental fragments.
const MIN_USEFUL_CONTENT_ITEM_TOKENS = 4;

function truncateContentForBudget(item: RankedRecord, maxTokens: number): RankedRecord | undefined {
  if (maxTokens < MIN_USEFUL_CONTENT_ITEM_TOKENS) return undefined;
  const sourceKind = item.record.sourceKind === "repo_code" ? "code" : "mixed";
  let low = 0;
  let high = item.redactedContent.length;
  let best = "";
  let bestTokens = 0;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = item.redactedContent.slice(0, mid).trimEnd();
    const tokenCount = candidate ? countTokens(candidate, sourceKind) : 0;
    if (tokenCount <= maxTokens) {
      best = candidate;
      bestTokens = tokenCount;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (bestTokens < MIN_USEFUL_CONTENT_ITEM_TOKENS || !best) return undefined;
  return {
    ...item,
    redactedContent: best,
    contentTruncatedForBudget: true,
    budgetedTokenCount: bestTokens
  };
}

function isLiveExternalRecord(record: SearchableRecord): boolean {
  return record.sourceKind === "memories" && record.sourceId.startsWith(LIVE_EXTERNAL_MEMORY_SOURCE_ID_PREFIX);
}

interface LiveMemoryReservationDisplacement {
  reservedExternalId: string;
  displacedLocalId: string;
  externalScore: number;
  displacedScore: number;
}

interface LiveMemoryReservationDecision {
  size: number;
  applied: boolean;
  selectedExternalId?: string;
  displacements: LiveMemoryReservationDisplacement[];
}

function applyBudget(
  ranked: RankedRecord[],
  budget: ResolvedRetrievalBudget,
  collectTrace = false
): {
  selected: RankedRecord[];
  truncated: boolean;
  droppedRelevantCount: number;
  sourceCounts: Partial<Record<RetrievalSourceKind, number>>;
  candidateDecisions?: Map<string, CandidateBudgetDecision>;
  liveMemoryReservation: LiveMemoryReservationDecision;
} {
  const selected: RankedRecord[] = [];
  const sourceCounts: Partial<Record<RetrievalSourceKind, number>> = {};
  const candidateDecisions = collectTrace ? new Map<string, CandidateBudgetDecision>() : undefined;
  const rememberCandidate = (item: RankedRecord, selectedCandidate: boolean, dropReason?: string, estimatedTokens?: number) => {
    if (!candidateDecisions) return;
    candidateDecisions.set(item.record.id, {
      estimatedTokens: estimatedTokens ?? estimatedWireTokens(item),
      selected: selectedCandidate,
      ...(dropReason ? { dropReason } : {})
    });
  };
  // Live mem0 records compete in normal score order. A single bounded reservation is applied only
  // after the normal walk, replacing the old behavior that promoted every live hit ahead of every
  // stronger local record and exempted all of them from source diversity.
  const budgetOrder = ranked;
  const perSourceItemCap = Math.max(1, Math.ceil(budget.maxItems * budget.perSourceSoftCap));
  // Total per source, precomputed once: lets us answer "is any not-yet-selected
  // record from another source still available?" in O(1) instead of an O(n) scan
  // of ranked x selected per item.
  const totalBySource: Partial<Record<RetrievalSourceKind, number>> = {};
  for (const item of budgetOrder) {
    totalBySource[item.record.sourceKind] = (totalBySource[item.record.sourceKind] ?? 0) + 1;
  }
  const sourceCapCounts: Partial<Record<RetrievalSourceKind, number>> = {};
  const suffixBestBySource: Array<Partial<Record<RetrievalSourceKind, number>>> = Array.from(
    { length: budgetOrder.length + 1 },
    () => ({})
  );
  for (let index = budgetOrder.length - 1; index >= 0; index -= 1) {
    const item = budgetOrder[index]!;
    const next = { ...suffixBestBySource[index + 1] };
    const source = item.record.sourceKind;
    next[source] = Math.max(next[source] ?? Number.NEGATIVE_INFINITY, item.finalScore);
    suffixBestBySource[index] = next;
  }
  let tokenTotal = 0;

  for (let index = 0; index < budgetOrder.length; index += 1) {
    const item = budgetOrder[index]!;
    const remainingTokens = budget.maxTokens - tokenTotal;
    if (budget.budgetMode === "wire" && remainingTokens < MIN_POSSIBLE_WIRE_ITEM_TOKENS) {
      rememberCandidate(item, false, "token-budget");
      break;
    }
    if (budget.budgetMode === "content" && remainingTokens < MIN_USEFUL_CONTENT_ITEM_TOKENS) {
      rememberCandidate(item, false, "token-budget");
      break;
    }
    const sourceCount = sourceCounts[item.record.sourceKind] ?? 0;
    const sourceCapCount = sourceCapCounts[item.record.sourceKind] ?? 0;
    const nonSelectedSameSource = (totalBySource[item.record.sourceKind] ?? 0) - sourceCapCount;
    const alternativesAvailable = budgetOrder.length - selected.length - nonSelectedSameSource > 0;
    const bestFutureOtherSourceScore = Math.max(
      ...Object.entries(suffixBestBySource[index + 1] ?? {})
        .filter(([source]) => source !== item.record.sourceKind)
        .map(([, score]) => score)
    );
    const comparableAlternativeAvailable =
      Number.isFinite(bestFutureOtherSourceScore) &&
      bestFutureOtherSourceScore >= item.finalScore * SOURCE_DIVERSITY_MIN_SCORE_RATIO;
    if (selected.length >= budget.maxItems) {
      rememberCandidate(item, false, "budget-truncated");
      break;
    }
    if (sourceCapCount >= perSourceItemCap && alternativesAvailable && comparableAlternativeAvailable) {
      rememberCandidate(item, false, "source-cap");
      continue;
    }
    const wireTokens = candidateDecisions ? estimatedWireTokens(item) : undefined;
    let selectedItem = item;
    let tokenCount = budgetTokensForItem(item, budget);
    if (tokenTotal + tokenCount > budget.maxTokens) {
      const truncated = budget.budgetMode === "content"
        ? truncateContentForBudget(item, budget.maxTokens - tokenTotal)
        : undefined;
      if (!truncated) {
        rememberCandidate(item, false, "token-budget", wireTokens);
        continue;
      }
      selectedItem = truncated;
      tokenCount = truncated.budgetedTokenCount ?? budgetTokensForItem(truncated, budget);
    }
    selected.push(selectedItem);
    rememberCandidate(item, true, undefined, wireTokens);
    sourceCounts[item.record.sourceKind] = sourceCount + 1;
    sourceCapCounts[item.record.sourceKind] = sourceCapCount + 1;
    tokenTotal += tokenCount;
  }

  const reservation: LiveMemoryReservationDecision = {
    size: LIVE_EXTERNAL_MEMORY_RESERVATION_SIZE,
    applied: false,
    displacements: []
  };
  const naturallySelectedExternal = selected.find((item) => isLiveExternalRecord(item.record));
  if (naturallySelectedExternal) {
    reservation.selectedExternalId = naturallySelectedExternal.record.sourceId;
  } else if (budget.maxItems > 0) {
    // The provider already semantically ranked these live hits before merge. The local lexical arm
    // may show zero overlap for a paraphrase, so relevance cannot be re-gated on lexical signals.
    const external = ranked.find((item) => isLiveExternalRecord(item.record));
    if (external) {
      const immediateAvailableTokens = budget.maxTokens - tokenTotal;
      const fullExternalTokens = budgetTokensForItem(external, budget);
      let displacedIndex = -1;
      if (selected.length >= budget.maxItems || fullExternalTokens > immediateAvailableTokens) {
        for (let index = selected.length - 1; index >= 0; index -= 1) {
          const candidate = selected[index]!;
          if (!isLiveExternalRecord(candidate.record) && !isPolicyOrContractRecord(candidate.record)) {
            displacedIndex = index;
            break;
          }
        }
      }
      const displaced = displacedIndex >= 0 ? selected[displacedIndex] : undefined;
      const displacedTokens = displaced ? budgetTokensForItem(displaced, budget) : 0;
      const availableTokens = budget.maxTokens - tokenTotal + displacedTokens;
      let reservedItem = external;
      let reservedTokens = fullExternalTokens;
      if (reservedTokens > availableTokens && budget.budgetMode === "content") {
        const truncated = truncateContentForBudget(external, availableTokens);
        if (truncated) {
          reservedItem = truncated;
          reservedTokens = budgetTokensForItem(truncated, budget);
        }
      }
      const hasItemCapacity = selected.length < budget.maxItems || Boolean(displaced);
      if (hasItemCapacity && reservedTokens <= availableTokens) {
        if (displaced) {
          selected.splice(displacedIndex, 1, reservedItem);
          const remainingSourceCount = (sourceCounts[displaced.record.sourceKind] ?? 1) - 1;
          if (remainingSourceCount > 0) sourceCounts[displaced.record.sourceKind] = remainingSourceCount;
          else delete sourceCounts[displaced.record.sourceKind];
          rememberCandidate(displaced, false, "live-memory-reservation");
          reservation.displacements.push({
            reservedExternalId: external.record.sourceId,
            displacedLocalId: displaced.record.sourceId,
            externalScore: Number(external.finalScore.toFixed(6)),
            displacedScore: Number(displaced.finalScore.toFixed(6))
          });
        } else {
          selected.push(reservedItem);
        }
        tokenTotal = tokenTotal - displacedTokens + reservedTokens;
        sourceCounts[reservedItem.record.sourceKind] = (sourceCounts[reservedItem.record.sourceKind] ?? 0) + 1;
        rememberCandidate(external, true);
        reservation.applied = true;
        reservation.selectedExternalId = external.record.sourceId;
      }
    }
  }

  const selectedIds = new Set(selected.map((item) => item.record.id));
  if (candidateDecisions) {
    for (const item of ranked) {
      if (candidateDecisions.has(item.record.id)) continue;
      candidateDecisions.set(item.record.id, {
        estimatedTokens: estimatedWireTokens(item),
        selected: selectedIds.has(item.record.id),
        ...(selectedIds.has(item.record.id) ? {} : { dropReason: "budget-truncated" })
      });
    }
  }
  const droppedRelevantCount = ranked.filter((item) => !selectedIds.has(item.record.id) && isRelevantRankedRecord(item)).length;
  return {
    selected,
    truncated: droppedRelevantCount > 0,
    droppedRelevantCount,
    sourceCounts,
    candidateDecisions,
    liveMemoryReservation: reservation
  };
}

function intentSummary(intent: ContextSessionIntent): ContextRetrievalSummary["intent"] {
  if (!intent.active || !intent.hash || !intent.text) return undefined;
  return {
    hash: intent.hash,
    text: intent.text,
    tokensPreview: intent.tokensPreview,
    activeBy: intent.activeBy ?? "argument",
    redacted: intent.redacted
  };
}

function benchCandidateFromRanked(item: RankedRecord, decision?: CandidateBudgetDecision): BenchRankedCandidate {
  return {
    recordId: item.record.id,
    sourceKind: item.record.sourceKind,
    sourceId: item.record.sourceId,
    lexicalRank: item.lexicalRank,
    semanticRank: item.semanticRank,
    lexicalScore: item.lexicalScore,
    semanticScore: item.semanticScore,
    exactMatch: item.exactMatch,
    fusedScore: item.fusedScore,
    baseScore: item.baseScore,
    linkBoost: item.linkBoost,
    usageBoost: item.usageBoost,
    recencyPercentile: item.recencyPercentile,
    ageDays: item.ageDays,
    redactedForEmbedding: item.redactedForEmbedding,
    finalScore: item.finalScore,
    estimatedTokens: decision?.estimatedTokens,
    selected: Boolean(decision?.selected),
    dropReason: decision?.dropReason,
    ...(decision?.rejectReason ? { rejectReason: decision.rejectReason } : {})
  };
}

function benchCandidateFromRetrievalItem(item: RetrievalItem, exactMatch: boolean): BenchRankedCandidate {
  return {
    recordId: item.id,
    sourceKind: item.sourceKind,
    sourceId: item.sourceId,
    lexicalScore: 0,
    semanticScore: 0,
    exactMatch,
    fusedScore: item.score,
    finalScore: item.score,
    estimatedTokens: item.tokenCount,
    selected: true,
    redactedForEmbedding: item.redactedForEmbedding
  };
}

function emitRetrievalRankTrace(input: {
  collector?: BenchTraceCollector;
  contextInput: ContextBundleInput;
  now: Date;
  timingMs: number;
  payload: BenchRetrievalRankPayload;
  goalId?: string;
  goalVersion?: number;
  intentHash?: string;
  consumedTuning: ResolvedTuningSnapshotIdentity;
}): void {
  if (!input.collector?.enabled) return;
  input.collector.emit({
    at: input.now.toISOString(),
    workspaceId: input.contextInput.workspaceId,
    projectId: input.contextInput.projectId,
    actorId: input.contextInput.actorId,
    surface: input.contextInput.surface,
    tuningVersion: input.consumedTuning.tuningVersion,
    decisionKind: "retrieval.rank",
    inputsRef: {
      queryHash: input.payload.queryHash,
      goalId: input.goalId,
      goalVersion: input.goalVersion,
      intentHash: input.intentHash,
      tuningContentHash: input.consumedTuning.contentHash
    },
    payload: input.payload,
    timingMs: input.timingMs
  });
}

function buildRetrievalResult(input: {
  authorityRecords: readonly SearchableRecord[];
  contextInput: ContextBundleInput;
  query: string;
  rule: QueryClassifierRule;
  goal: GoalContext;
  intent: ContextSessionIntent;
  budget: ResolvedRetrievalBudget;
  sourceWeights: Record<RetrievalSourceKind, number>;
  ranked: RankedRecord[];
  rankOrder: RankedRecordOrder;
  pureSemantic: boolean;
  exactMatch: boolean;
  appliedResourceLinkCount: number;
  cacheStatus: RetrievalReceipt["cacheStatus"];
  execution: ContextRetrievalSummary["execution"];
  receiptCoverage: ReceiptSliceCoverage;
  now: Date;
  collectTrace?: boolean;
  consumedTuning: ResolvedTuningSnapshotIdentity;
  metadata?: Record<string, unknown>;
}): RetrievalBuildOutput {
  // Authority uses the full scoped/readable assembly before any provider result window.
  // Its existing factors apply before budgets can discard the unaffected alternatives.
  const authorityRanked = applyAuthorityDemotionToRankedRecords(
    input.ranked,
    input.authorityRecords,
    input.contextInput.tuning,
    input.rankOrder
  );
  // Eligibility before ranking economics: the dark admission gates withhold zero-evidence and
  // explicitly-retired candidates BEFORE the cosine floor, autocut, and budget walk decide what
  // to trade away. Both are no-ops (same array reference) while their knobs are off.
  const admission = applyAdmissionGates(authorityRanked, input.contextInput.tuning, input.authorityRecords);
  const admittedRanked = admission.ranked;
  const cosineFloor = knobNumber("retrieval.cosineFloor", input.contextInput.tuning);
  const floorRejectedIds = new Set(
    cosineFloor > 0
      ? admittedRanked
          .filter((item) =>
            // Exact-anchor matches (UUID/ADR/path/slug — the user literally named the
            // resource) are never floor-rejected: id-like strings embed with low cosine
            // routinely, and rejecting the anchored class produces false abstention.
            !item.exactMatch &&
            item.semanticProvider === "vector" &&
            item.semanticScore < cosineFloor)
          .map((item) => item.record.id)
      : []
  );
  const floorAdmitted = floorRejectedIds.size > 0
    ? admittedRanked.filter((item) => !floorRejectedIds.has(item.record.id))
    : admittedRanked;
  const abstained = (floorRejectedIds.size > 0 || admission.rejectedIds.size > 0) && floorAdmitted.length === 0;
  const deduplicated = suppressNearDuplicateMemories(floorAdmitted);
  const autocut = applyAutocut(deduplicated.ranked, input.contextInput.tuning);
  const {
    selected,
    truncated: budgetTruncated,
    droppedRelevantCount: budgetDroppedRelevantCount,
    sourceCounts,
    candidateDecisions,
    liveMemoryReservation
  } = applyBudget(
    autocut.ranked,
    input.budget,
    input.collectTrace === true
  );
  const selectionRejectedRelevantCount = authorityRanked.filter((item) =>
    (floorRejectedIds.has(item.record.id) ||
      autocut.rejectedIds.has(item.record.id) ||
      admission.rejectedIds.has(item.record.id)) &&
    isRelevantRankedRecord(item)
  ).length;
  const droppedRelevantCount = budgetDroppedRelevantCount + selectionRejectedRelevantCount;
  const truncated = budgetTruncated || selectionRejectedRelevantCount > 0;

  const items: RetrievalItem[] = selected.map((rankedItem, index) => {
    const citationId = `citation_${sha256({ id: rankedItem.record.id, query: input.query, index }).slice(0, 24)}`;
    return {
      id: `item_${sha256({ id: rankedItem.record.id, query: input.query, index }).slice(0, 24)}`,
      workspaceId: rankedItem.record.workspaceId,
      projectId: rankedItem.record.projectId,
      scope: rankedItem.record.scope,
      sourceKind: rankedItem.record.sourceKind,
      sourceId: rankedItem.record.sourceId,
      title: rankedItem.record.title,
      content: rankedItem.redactedContent,
      score: Number(rankedItem.finalScore.toFixed(6)),
      ...(rankedItem.semanticProvider === "vector" && rankedItem.semanticScore > 0
        ? { semanticSimilarity: Number(rankedItem.semanticScore.toFixed(6)) }
        : {}),
      // Carry the record's own date onto the item. Re-deriving it in the frame searches the
      // TRUNCATED bundle collections, so anything past the per-collection cap (and every
      // repo_code row, which has no collection branch) rendered "as of n/a".
      ...(rankedItem.record.createdAt ? { asOf: rankedItem.record.createdAt } : {}),
      tokenCount: rankedItem.budgetedTokenCount ?? countTokens(rankedItem.redactedContent, rankedItem.record.sourceKind === "repo_code" ? "code" : "mixed"),
      citationId,
      scopePath: rankedItem.record.scopePath,
      semanticPath: rankedItem.record.semanticPath,
      redactedForEmbedding: rankedItem.redactedForEmbedding,
      metadata: {
        ...(rankedItem.record.metadata ?? {}),
        // Describe actual admission evidence, never the fused RRF score as a probability.
        ...(admission.requirePositiveEvidence ? {
          match: rankedItem.exactMatch ? "exact" : rankedItem.lexicalScore > 0 ? "lexical"
            : rankedItem.semanticProvider === "vector" ? "vector" : "token-overlap"
        } : {}),
        ...(rankedItem.contentTruncatedForBudget ? { retrievalContentTruncated: true } : {})
      }
    };
  });
  const citations: RetrievalCitation[] = items.map((item) => {
    // Only carry an excerpt when it's a genuine preview. If it equals the full item.content
    // (content ≤ 240 chars) drop it, so the frame doesn't ship the same string twice.
    const excerpt = item.content.slice(0, 240);
    return {
      id: item.citationId,
      sourceKind: item.sourceKind,
      sourceId: item.sourceId,
      title: item.title,
      ...(excerpt === item.content ? {} : { excerpt }),
      scopePath: item.scopePath,
      semanticPath: item.semanticPath,
      score: item.score,
      ...(item.semanticSimilarity !== undefined ? { semanticSimilarity: item.semanticSimilarity } : {})
    };
  });

  // Receipt identity must cover every field the exposure guard treats as immutable decision
  // evidence, so a drifted decision mints a new receipt instead of colliding.
  //
  // The exposure ledger keys a row on (workspace, project, receiptId, itemRef) and refuses any
  // re-append whose evidence changed (`immutableDecisionEvidence`, context/exposure.ts). The live
  // producer writes itemRef/rank/score/selected per item; scope, sessionId and recordedAt are
  // caller- and `now`-pinned (already hashed below), and selected/dropReason are constant on that
  // path — so per-item ref + rank + score is exactly the remaining basis. Score was previously
  // absent from this hash, so two reads at the same instant over the same items in the same order
  // whose scores had drifted (an intervening skill-usage write changes the ranking boosts) landed
  // on one receipt id and threw out of the context read path.
  const decisionSignature = sha256(items.map((item, index) => ({
    sourceKind: item.sourceKind,
    sourceId: item.sourceId,
    rank: index + 1,
    score: item.score
  })));

  const receipt: RetrievalReceipt = {
    id: `retrieval_${sha256({ query: input.query, budget: input.budget, now: input.now.toISOString(), itemIds: items.map((item) => item.id), decisionSignature, tuningContentHash: input.consumedTuning.contentHash }).slice(0, 24)}`,
    workspaceId: input.contextInput.workspaceId,
    projectId: input.contextInput.projectId,
    scope: input.contextInput.projectId ? "project" : "global",
    actorId: input.contextInput.actorId,
    surface: input.contextInput.surface,
    task: input.contextInput.task,
    taskHint: input.contextInput.taskHint,
    eventName: input.contextInput.eventName,
    query: input.query,
    budget: input.budget,
    itemIds: items.map((item) => item.id),
    citationIds: citations.map((citation) => citation.id),
    truncated,
    cacheStatus: input.cacheStatus,
    sourceCounts,
    createdAt: input.now.toISOString(),
    metadata: {
      receiptCoverage: input.receiptCoverage,
      consumedTuning: input.consumedTuning,
      ...retrievalExecutionMetadata(input.execution),
      classifierRule: input.rule.name,
      exactMatch: input.exactMatch,
      pureSemantic: input.pureSemantic,
      // Score legend: `score` is an RRF rank-fusion value shaped by boosts (a strong top hit is
      // typically < 0.15) — NOT a similarity percentage. `semanticSimilarity` is raw cosine 0..1,
      // present only on items ranked by a real vector arm.
      scoreScale: knobNumber("retrieval.fusionMode", input.contextInput.tuning) === 1
        ? { score: "relative-score-fused+boosts (per-arm min-max normalized)", semanticSimilarity: "cosine 0..1 (vector arms only)" }
        : { score: "rrf-fused+boosts (typical top < 0.15)", semanticSimilarity: "cosine 0..1 (vector arms only)" },
      ...(knobNumber("retrieval.fusionMode", input.contextInput.tuning) === 1
        ? { fusionMode: "relativeScore" }
        : {}),
      droppedRelevantCount,
      ...(abstained ? { abstained: true } : {}),
      // P2.A5: per-item source identity, so the receipt records WHICH sources were surfaced
      // (itemIds alone are opaque hashes) — the audit seam for the usage-feedback loop.
      items: items.map((item, index) => ({
        citationId: item.citationId,
        sourceKind: item.sourceKind,
        sourceId: item.sourceId,
        feedbackPenalty: Number((selected[index]?.feedbackPenalty ?? 1).toFixed(6))
      })),
      nearDedup: {
        embeddingProvider: "sha256-token-hash",
        similarityThreshold: RETRIEVAL_NEAR_DUPLICATE_SIMILARITY,
        suppressedIds: deduplicated.suppressions.map((item) => item.suppressedSourceId),
        suppressions: deduplicated.suppressions
      },
      liveMemoryReservation,
      ...(admission.requirePositiveEvidence || admission.explicitSupersessionDrop
        ? {
            admissionSelection: {
              requirePositiveEvidence: admission.requirePositiveEvidence,
              explicitSupersessionDrop: admission.explicitSupersessionDrop,
              zeroEvidenceRejectedCount: admission.zeroEvidenceRejectedIds.size,
              explicitlySupersededRejectedCount: admission.supersededRejectedIds.size,
              drops: authorityRanked
                .filter((item) => admission.rejectedIds.has(item.record.id))
                .map((item) => ({
                  sourceId: item.record.sourceId,
                  sourceKind: item.record.sourceKind,
                  dropReason: admission.supersededRejectedIds.has(item.record.id)
                    ? "explicitly-superseded"
                    : "zero-evidence"
                }))
            }
          }
        : {}),
      ...(cosineFloor > 0 || knobNumber("retrieval.autocutEnabled", input.contextInput.tuning) > 0
        ? {
            relevanceSelection: {
              cosineFloor,
              floorRejectedCount: floorRejectedIds.size,
              autocutEnabled: knobNumber("retrieval.autocutEnabled", input.contextInput.tuning) > 0,
              autocutRejectedCount: autocut.rejectedIds.size,
              abstained
            }
          }
        : {}),
      sqlCtePath: "weighted_rrf_exact_match_pure_semantic_escape",
      goal: input.goal.active && input.goal.profile ? {
        id: input.goal.profile.id,
        name: input.goal.profile.name,
        version: input.goal.version,
        activeBy: input.goal.activeBy,
        autoBound: input.goal.autoBound,
        anchorsPreview: input.goal.anchorsPreview,
        sourceWeightSummary: input.goal.sourceWeightSummary,
        appliedResourceLinkCount: input.appliedResourceLinkCount,
        mismatch: input.goal.mismatch
      } : undefined,
      intent: intentSummary(input.intent),
      ...(input.metadata ?? {})
    }
  };

  const summary: ContextRetrievalSummary = {
    budget: input.budget,
    classifierRule: input.rule.name,
    exactMatch: input.exactMatch,
    pureSemantic: input.pureSemantic,
    truncated,
    droppedRelevantCount,
    ...(budgetDroppedRelevantCount > 0 ? { budgetDroppedRelevantCount } : {}),
    ...(selectionRejectedRelevantCount > 0 ? { selectionRejectedRelevantCount } : {}),
    ...(abstained ? { abstained: true } : {}),
    execution: input.execution,
    cacheStatus: receipt.cacheStatus,
    sourceCounts,
    receiptCoverage: input.receiptCoverage,
    goal: input.goal.active && input.goal.profile ? {
      id: input.goal.profile.id,
      name: input.goal.profile.name,
      version: input.goal.version ?? 1,
      activeBy: input.goal.activeBy ?? "argument",
      autoBound: input.goal.autoBound,
      anchorsPreview: input.goal.anchorsPreview,
      sourceWeightSummary: input.goal.sourceWeightSummary,
      appliedResourceLinkCount: input.appliedResourceLinkCount,
      mismatch: input.goal.mismatch
    } : undefined,
    intent: intentSummary(input.intent),
    policy: {
      mem0MemoryOnly: true,
      skillsAndToolsStructuredPrimary: true,
      rrfK: knobNumber("retrieval.rrfK", input.contextInput.tuning),
      cacheTtlSeconds: Math.floor(knobNumber("retrieval.cacheTtlMs", input.contextInput.tuning) / 1000)
    },
    ...((): Pick<ContextRetrievalSummary, "frameTelemetry"> => {
      const entityAnchorEnabled = knobNumber("retrieval.entityAnchorEnabled", input.contextInput.tuning) > 0;
      if (cosineFloor <= 0 && !entityAnchorEnabled) return {};
      const collections: NonNullable<ContextRetrievalSummary["frameTelemetry"]>["collections"] = {};
      const ensure = (sourceKind: RetrievalSourceKind) => collections[sourceKind] ??= {
        candidateCount: 0,
        judgeCandidateCount: 0,
        slotCount: 0,
        floorRejections: 0,
        abstained: false,
        entityAnchorHits: 0
      };
      for (const item of authorityRanked) {
        const telemetry = ensure(item.record.sourceKind);
        telemetry.candidateCount += 1;
        if (floorRejectedIds.has(item.record.id)) telemetry.floorRejections += 1;
        if (item.entityAnchorHit) telemetry.entityAnchorHits += 1;
      }
      for (const item of items) ensure(item.sourceKind).slotCount += 1;
      for (const telemetry of Object.values(collections)) {
        telemetry.abstained = telemetry.candidateCount > 0 && telemetry.floorRejections === telemetry.candidateCount;
      }
      return { frameTelemetry: { collections } };
    })()
  };
  const result = { items, citations, receipt, summary };
  return {
    result,
    ...(candidateDecisions ? {
      trace: {
        candidates: authorityRanked.map((item) => {
          const suppression = deduplicated.suppressions.find((entry) => entry.suppressedRecordId === item.record.id);
          const floorRejected = floorRejectedIds.has(item.record.id);
          const autocutRejected = autocut.rejectedIds.has(item.record.id);
          // Admission runs before the floor, so an admission-rejected candidate can never also
          // be floor/autocut/budget rejected — check it first and the reason stays unambiguous.
          if (admission.supersededRejectedIds.has(item.record.id)) {
            return benchCandidateFromRanked(item, {
              estimatedTokens: estimatedWireTokens(item),
              selected: false,
              dropReason: "explicitly-superseded",
              rejectReason: "explicitly-superseded"
            });
          }
          if (admission.zeroEvidenceRejectedIds.has(item.record.id)) {
            return benchCandidateFromRanked(item, {
              estimatedTokens: estimatedWireTokens(item),
              selected: false,
              dropReason: "zero-evidence",
              rejectReason: "zero-evidence"
            });
          }
          return benchCandidateFromRanked(item, floorRejected
            ? {
                estimatedTokens: estimatedWireTokens(item),
                selected: false,
                dropReason: "below-floor",
                rejectReason: "below-floor"
              }
            : suppression
              ? { estimatedTokens: estimatedWireTokens(item), selected: false, dropReason: "near-duplicate" }
              : autocutRejected
                ? { estimatedTokens: estimatedWireTokens(item), selected: false, dropReason: "autocut" }
                : candidateDecisions.get(item.record.id));
        })
      }
    } : {})
  };
}

export function retrieveForContextFromSqlRows(
  dataset: HubDataset,
  input: ContextBundleInput,
  rows: HybridRetrievalSqlRow[],
  now = new Date(),
  collector?: BenchTraceCollector
): RetrievalResult {
  const latencySpan = currentLatencyTracer()?.startSpan({
    unitKind: "subsystem",
    unitName: "retrieval.sql",
    metadata: { rowCount: rows.length, forceRefresh: Boolean(input.forceRefresh) }
  });
  try {
  const traceStartMs = collector?.enabled ? Date.now() : 0;
  const consumedTuning = resolvedTuningSnapshotIdentity(input.tuning ?? DEFAULT_TUNING);
  const budget = resolveRetrievalBudget(input);
  // KEEP IN SYNC: resolveRetrievalQueryContext is the single source of the goal/intent-aware
  // query + source weights for every arm (this SQL arm + retrieveForContext + the P3 vector arm).
  const {
    intent,
    rule,
    goal,
    sourceWeights,
    query,
    exactAnchorQuery,
    slugAnchor
  } = resolveRetrievalQueryContext(dataset, input);
  const receiptSlice = retainedReceiptSlice(dataset, { workspaceId: input.workspaceId, projectId: input.projectId });
  const records = buildSearchableRecords(dataset, input, now, receiptSlice);
  const recordsById = new Map(records.map((record) => [record.id, record]));
  const percentileById = buildCreatedAtPercentileMap(records, now);
  // KEEP IN SYNC with rankRecords: both arms apply the same bounded usage multiplier and
  // per-workspace recency overrides in TS.
  const usageIndex = buildRetrievalUsageIndex(dataset.retrievalUsage, input.workspaceId);
  const negativeFeedbackIndex = negativeFeedbackIndexForContext(dataset, input);
  const recencyOverrides = workspaceRecencyHalfLifeOverrides(
    dataset.workspaces.find((workspace) => workspace.id === input.workspaceId)?.settings
  );
  const entityAnchors = knobNumber("retrieval.entityAnchorEnabled", input.tuning) > 0
    ? extractEntityAnchors(exactAnchorQuery)
    : [];

  let invalidSqlVectorScoreCount = 0;
  const sqlMaterializedRanked = rows.flatMap((row): RankedRecord[] => {
    const metadataRecordId = typeof row.source_metadata?.retrievalRecordId === "string"
      ? row.source_metadata.retrievalRecordId
      : undefined;
    const record = metadataRecordId ? recordsById.get(metadataRecordId) : undefined;
    if (!record) return [];
    const redacted = redactSecretsForEmbedding(record.content);
    const fusedRelevance = rowNumber(row.fused_relevance);
    const lexicalRrf = rowNumber(row.lexical_rrf);
    const semanticRrf = rowNumber(row.semantic_rrf);
    const linkBoost = goalLinkBoostForRecord(goal, record);
    const recordAgeDays = ageDays(record.createdAt, now);
    const recencyPercentile = percentileById.get(record.id) ?? 1;
    const polarityBoost = polarityMultiplier(query, record);
    const exactMatch = rowNumber(row.exact_score) > 0;
    const scoringFusedRelevance = exactMatch && polarityBoost !== 1
      ? lexicalRrf + semanticRrf
      : fusedRelevance;
    const baseScore = finalRetrievalScore({
      sourceKind: record.sourceKind,
      fusedRelevance: scoringFusedRelevance,
      ageDays: recordAgeDays,
      recencyPercentile,
      halfLifeDaysOverride: recencyOverrides[record.sourceKind]
    }, input.tuning);
    const usageBoost = usageBoostForRecord(usageIndex, record, now, input.tuning);
    const feedbackPenalty = retrievalNegativeFeedbackPenalty(
      negativeFeedbackIndex,
      record,
      now,
      exactMatch || isPolicyOrContractRecord(record),
      input.tuning
    );
    const entityBoost = entityAnchorMultiplier(record, entityAnchors, input.tuning);
    const entityAnchorHit = entityAnchors.length > 0 && entityAnchorMatchRatio(record, entityAnchors) > 0;
    const hasSemanticLeg = rowNumber(row.semantic_rrf) > 0;
    const vectorCosine = hasSemanticLeg ? sqlVectorCosine(row.semantic_score) : undefined;
    if (hasSemanticLeg && vectorCosine === undefined) {
      invalidSqlVectorScoreCount += 1;
    }
    return [{
      record,
      lexicalScore: rowNumber(row.lexical_score),
      semanticScore: vectorCosine ?? 0,
      // Provider is decided by a VALID semantic leg, not sign: SQL computes
      // 1 - distance, which is legitimately ≤ 0 for distant vectors. Sign-based mapping
      // marked exactly those worst candidates "lexical" and exempted them from the cosine
      // floor while the TS arm rejected them — opposite outcomes on identical data.
      // An absent or invalid semantic leg supplies no cosine evidence.
      semanticProvider: vectorCosine !== undefined
        ? ("vector" as const)
        : ("lexical" as const),
      exactMatch,
      exactPriority: exactMatch && polarityBoost === 1,
      pureSemanticEscape: row.pure_semantic_escape === true,
      fusedScore: scoringFusedRelevance,
      baseScore,
      linkBoost,
      usageBoost,
      feedbackPenalty,
      recencyPercentile,
      ageDays: recordAgeDays,
      finalScore: baseScore * linkBoost * usageBoost * feedbackPenalty * polarityBoost * entityBoost,
      ...(entityAnchorHit ? { entityAnchorHit: true } : {}),
      redactedContent: redacted.text,
      redactedForEmbedding: redacted.redacted
    }];
  }).sort((left, right) => right.finalScore - left.finalScore || left.record.id.localeCompare(right.record.id));

  // The SQL IDF analog operates on Postgres English tsvector lexemes, while the in-memory arm
  // uses Serai's separator normalization, light stemming, phrase/acronym expansions, and source
  // fields. When IDF is enabled, use SQL only to surface real vector cosines, then let rankRecords
  // recompute lexical/fallback-semantic scores and fusion over the complete in-memory corpus.
  // This makes the TS scorer the explicit parity authority instead of silently accepting two
  // different token universes under one knob.
  const tsLexicalIdfAuthoritative = knobNumber("retrieval.lexicalIdfEnabled", input.tuning) > 0;
  let ranked = sqlMaterializedRanked;
  let pureSemantic = ranked.some((item) => item.pureSemanticEscape === true);
  let exactMatch = ranked.some((item) => item.exactMatch);
  let appliedResourceLinkCount = ranked.filter((item) => goalLinkBoostForRecord(goal, item.record) > 1).length;
  if (tsLexicalIdfAuthoritative) {
    const semanticScoreByRecordId = new Map(
      rows.flatMap((row): Array<[string, number]> => {
        const recordId = typeof row.source_metadata?.retrievalRecordId === "string"
          ? row.source_metadata.retrievalRecordId
          : undefined;
        if (rowNumber(row.semantic_rrf) <= 0) return [];
        const score = sqlVectorCosine(row.semantic_score);
        // Zero and negative cosines remain vector evidence. Replacing them with the lexical
        // heuristic would exempt the least-similar records from the configured cosine floor.
        return recordId && score !== undefined ? [[recordId, score]] : [];
      })
    );
    const authoritative = rankRecords(
      records,
      query,
      exactAnchorQuery,
      slugAnchor,
      sourceWeights,
      goal,
      now,
      usageIndex,
      negativeFeedbackIndex,
      recencyOverrides,
      input.tuning,
      (record) => semanticScoreByRecordId.get(record.id)
    );
    ranked = authoritative.ranked;
    pureSemantic = authoritative.pureSemantic;
    exactMatch = authoritative.exactMatch;
    appliedResourceLinkCount = authoritative.appliedResourceLinkCount;
  }

  const built = buildRetrievalResult({
    authorityRecords: records,
    contextInput: input,
    query,
    rule,
    goal,
    intent,
    budget,
    sourceWeights,
    ranked,
    rankOrder: tsLexicalIdfAuthoritative ? "exact-priority" : "score",
    pureSemantic,
    exactMatch,
    appliedResourceLinkCount,
    cacheStatus: input.forceRefresh ? "bypass" : "miss",
    execution: { arm: "supabase_pgvector_rpc", degraded: false },
    receiptCoverage: receiptSlice.coverage,
    now,
    collectTrace: collector?.enabled === true,
    consumedTuning,
    metadata: {
      sqlRows: rows.length,
      materializedRows: ranked.length,
      semanticCoverage: semanticCoverage(
        ranked,
        tsLexicalIdfAuthoritative ? "scoped-searchable-records" : "materialized-sql-rows",
        true,
        invalidSqlVectorScoreCount
      ),
      ...(tsLexicalIdfAuthoritative ? { tsLexicalIdfAuthoritative: true } : {})
    }
  });
  emitRetrievalRankTrace({
    collector,
    contextInput: input,
    now,
    timingMs: collector?.enabled ? Math.max(0, Date.now() - traceStartMs) : 0,
    goalId: goal.profile?.id,
    goalVersion: goal.version,
    intentHash: intent.hash,
    consumedTuning,
    payload: {
      kind: "retrieval.rank",
      arm: "sql",
      queryHash: sha256(query),
      cacheStatus: built.result.receipt.cacheStatus,
      budgetTier: budget.tier,
      maxItems: budget.maxItems,
      tokenBudget: budget.maxTokens,
      sourceWeights,
      pureSemantic: built.result.summary.pureSemantic,
      exactMatch: built.result.summary.exactMatch,
      appliedResourceLinkCount: built.result.summary.goal?.appliedResourceLinkCount ?? 0,
      candidates: built.trace?.candidates ?? [],
      retrievalReceiptId: built.result.receipt.id
    }
  });
  return built.result;
  } catch (error) {
    latencySpan?.end("error", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    latencySpan?.end();
  }
}

export function retrieveForContext(
  dataset: HubDataset,
  input: ContextBundleInput,
  now = new Date(),
  collector?: BenchTraceCollector
): RetrievalResult {
  const latencySpan = currentLatencyTracer()?.startSpan({
    unitKind: "subsystem",
    unitName: "retrieval.in-memory",
    metadata: { forceRefresh: Boolean(input.forceRefresh) }
  });
  try {
  const traceStartMs = collector?.enabled ? Date.now() : 0;
  const consumedTuning = resolvedTuningSnapshotIdentity(input.tuning ?? DEFAULT_TUNING);
  const budget = resolveRetrievalBudget(input);
  const receiptSlice = retainedReceiptSlice(dataset, { workspaceId: input.workspaceId, projectId: input.projectId });
  const records = buildSearchableRecords(dataset, input, now, receiptSlice);
  const key = cacheKey(input, budget, consumedTuning);
  const nowMs = now.getTime();

  if (!input.forceRefresh) {
    const signature = datasetSignature(dataset, input, records);
    pruneCache(nowMs, input.tuning);
    const cached = retrievalCache.get(key);
    if (cached && cached.signature === signature && cached.expiresAt > nowMs) {
      const hitResult: RetrievalResult = {
        ...cached.result,
        receipt: {
          ...cached.result.receipt,
          id: `retrieval_${sha256({ key, now: now.toISOString(), cache: "hit" }).slice(0, 24)}`,
          cacheStatus: "hit" as const,
          createdAt: now.toISOString()
        },
        summary: { ...cached.result.summary, cacheStatus: "hit" as const }
      };
      emitRetrievalRankTrace({
        collector,
        contextInput: input,
        now,
        timingMs: collector?.enabled ? Math.max(0, Date.now() - traceStartMs) : 0,
        goalId: hitResult.summary.goal?.id,
        goalVersion: hitResult.summary.goal?.version,
        intentHash: hitResult.summary.intent?.hash,
        consumedTuning,
        payload: {
          kind: "retrieval.rank",
          arm: "in-memory",
          queryHash: sha256(hitResult.receipt.query),
          cacheStatus: "hit",
          cacheKey: key,
          budgetTier: budget.tier,
          maxItems: budget.maxItems,
          tokenBudget: budget.maxTokens,
          sourceWeights: hitResult.summary.goal?.sourceWeightSummary ?? {},
          pureSemantic: hitResult.summary.pureSemantic,
          exactMatch: hitResult.summary.exactMatch,
          appliedResourceLinkCount: hitResult.summary.goal?.appliedResourceLinkCount ?? 0,
          candidates: hitResult.items.map((item) => benchCandidateFromRetrievalItem(item, hitResult.summary.exactMatch)),
          retrievalReceiptId: hitResult.receipt.id
        }
      });
      return hitResult;
    }
    const uncached = buildUncachedRetrievalResult(dataset, input, records, receiptSlice.coverage, budget, key, now, collector, traceStartMs, consumedTuning, "miss", signature);
    return uncached;
  }

  return buildUncachedRetrievalResult(dataset, input, records, receiptSlice.coverage, budget, key, now, collector, traceStartMs, consumedTuning, "bypass");
  } catch (error) {
    latencySpan?.end("error", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    latencySpan?.end();
  }
}

function buildUncachedRetrievalResult(
  dataset: HubDataset,
  input: ContextBundleInput,
  records: SearchableRecord[],
  receiptCoverage: ReceiptSliceCoverage,
  budget: ResolvedRetrievalBudget,
  key: string,
  now: Date,
  collector: BenchTraceCollector | undefined,
  traceStartMs: number,
  consumedTuning: ResolvedTuningSnapshotIdentity,
  cacheStatus: RetrievalReceipt["cacheStatus"],
  signature?: string
): RetrievalResult {
  // KEEP IN SYNC: resolveRetrievalQueryContext is the single source of the goal/intent-aware
  // query + source weights for every arm (this in-memory arm + the SQL + P3 vector arms).
  const { intent, rule, goal, sourceWeights, query, exactAnchorQuery, slugAnchor } = resolveRetrievalQueryContext(dataset, input);
  const { ranked, pureSemantic, exactMatch, appliedResourceLinkCount } = rankRecords(
    records, query, exactAnchorQuery, slugAnchor, sourceWeights, goal, now,
    buildRetrievalUsageIndex(dataset.retrievalUsage, input.workspaceId),
    negativeFeedbackIndexForContext(dataset, input),
    workspaceRecencyHalfLifeOverrides(
      dataset.workspaces.find((workspace) => workspace.id === input.workspaceId)?.settings
    ),
    input.tuning
  );
  const built = buildRetrievalResult({
    authorityRecords: records,
    contextInput: input,
    query,
    rule,
    goal,
    intent,
    budget,
    sourceWeights,
    ranked,
    rankOrder: "exact-priority",
    pureSemantic,
    exactMatch,
    appliedResourceLinkCount,
    cacheStatus,
    execution: { arm: "in_memory_token_overlap", degraded: false },
    receiptCoverage,
    now,
    collectTrace: collector?.enabled === true,
    consumedTuning,
    metadata: {
      inMemoryScorer: "deterministic_lexical_heuristic_v1",
      semanticProvider: "none",
      semanticCoverage: semanticCoverage(ranked, "scoped-searchable-records", false),
      scoringSignals: ["separator_normalization", "light_stemming", "phrase_acronym_synonym_expansion"]
    }
  });
  emitRetrievalRankTrace({
    collector,
    contextInput: input,
    now,
    timingMs: collector?.enabled ? Math.max(0, Date.now() - traceStartMs) : 0,
    goalId: goal.profile?.id,
    goalVersion: goal.version,
    intentHash: intent.hash,
    consumedTuning,
    payload: {
      kind: "retrieval.rank",
      arm: "in-memory",
      queryHash: sha256(query),
      cacheStatus: built.result.receipt.cacheStatus,
      cacheKey: key,
      budgetTier: budget.tier,
      maxItems: budget.maxItems,
      tokenBudget: budget.maxTokens,
      sourceWeights,
      pureSemantic,
      exactMatch,
      appliedResourceLinkCount,
      candidates: built.trace?.candidates ?? [],
      retrievalReceiptId: built.result.receipt.id
    }
  });
  const result = built.result;
  if (signature) {
    retrievalCache.set(key, {
      expiresAt: now.getTime() + knobNumber("retrieval.cacheTtlMs", input.tuning),
      signature,
      result
    });
  }
  return result;
}

// Local vector cache retrieval (ADR adr-local-first-hook-sync-v1 §4.3, P3). Ranks the warm
// mirror dataset with REAL cosine similarity over server-computed vectors mirrored to disk, so
// the on-demand hub_get_context_frame ranks without the pgvector RPC. The host injects
// `buildSemanticScorer`: given the engine-resolved query + task it embeds the query (offline
// deterministic provider, or one Gemini retrieval_query call) and returns a per-record cosine
// scorer over the local cache. Missing/invalid scores and provider failures degrade to the
// lexical token-overlap signal; an entirely unavailable vector leg reproduces retrieveForContext's
// ranking. Caller cancellation still rejects. The host factory owns any query-embedding IO;
// fallback scoring itself is deterministic and network-free. Deliberately NOT memoized in
// the module retrievalCache: the cosine signal depends on on-disk vectors this process does not
// own, and the CLI command path that calls it is a fresh process per invocation.
export async function retrieveForContextWithVectors(
  dataset: HubDataset,
  input: ContextBundleInput,
  buildSemanticScorer: SemanticVectorScorerFactory,
  now = new Date(),
  collector?: BenchTraceCollector
): Promise<RetrievalResult> {
  const latencySpan = currentLatencyTracer()?.startSpan({
    unitKind: "subsystem",
    unitName: "retrieval.local-vector",
    metadata: { forceRefresh: Boolean(input.forceRefresh) }
  });
  try {
  const traceStartMs = collector?.enabled ? Date.now() : 0;
  const consumedTuning = resolvedTuningSnapshotIdentity(input.tuning ?? DEFAULT_TUNING);
  const budget = resolveRetrievalBudget(input);
  const receiptSlice = retainedReceiptSlice(dataset, { workspaceId: input.workspaceId, projectId: input.projectId });
  const records = buildSearchableRecords(dataset, input, now, receiptSlice);
  const { intent, rule, goal, sourceWeights, query, exactAnchorQuery, slugAnchor } = resolveRetrievalQueryContext(dataset, input);
  // Query embed task mirrors searchDocumentsSemantic: code/path queries use the code variant.
  const task: EmbeddingTaskType = rule.name === "repo-code" || rule.name === "path" ? "code_retrieval_query" : "retrieval_query";
  let semanticScorer: SemanticVectorScorer | undefined;
  let unavailableReason: string | undefined;
  input.signal?.throwIfAborted();
  if (records.length > 0) {
    try {
      semanticScorer = await buildSemanticScorer({ text: query, task, signal: input.signal });
      unavailableReason = semanticScorer ? undefined : buildSemanticScorer.unavailableReason?.();
    } catch {
      input.signal?.throwIfAborted();
      unavailableReason = "semantic scorer failed";
    }
  }
  input.signal?.throwIfAborted();
  const { ranked, pureSemantic, exactMatch, appliedResourceLinkCount, invalidVectorScoreCount, scorerErrorCount } = rankRecords(
    records, query, exactAnchorQuery, slugAnchor, sourceWeights, goal, now,
    buildRetrievalUsageIndex(dataset.retrievalUsage, input.workspaceId),
    negativeFeedbackIndexForContext(dataset, input),
    workspaceRecencyHalfLifeOverrides(
      dataset.workspaces.find((workspace) => workspace.id === input.workspaceId)?.settings
    ),
    input.tuning,
    semanticScorer
  );
  input.signal?.throwIfAborted();
  const coverage = semanticCoverage(ranked, "scoped-searchable-records", true, invalidVectorScoreCount, scorerErrorCount);
  // Degraded means the vector leg failed: it supplied no cosine at all, or it faulted (threw or
  // returned an invalid score) on a candidate. A missing mirrored vector for some candidates is the
  // steady state of a healthy cache — fresh writes, merged external recall and lagging embeddings —
  // and the SQL arm treats its lexical-only arrivals the same way. Partial coverage is therefore
  // reported through semanticCoverage and the mixed scorer label, not as a degraded execution that
  // would add a frame hint to nearly every vector-backed build.
  const vectorFaultCount = coverage.scorerErrorCount + coverage.invalidVectorScoreCount;
  const degraded = coverage.mode === "no-vector" || vectorFaultCount > 0;
  const execution: ContextRetrievalSummary["execution"] = degraded
    ? {
        arm: "local_vector_cache",
        degraded: true,
        degradedFrom: "local_vector_cache",
        reason: unavailableReason ?? (!semanticScorer
          ? "semantic scorer unavailable"
          : vectorFaultCount > 0
            ? `vector scorer faulted for ${vectorFaultCount} of ${coverage.candidateCount} scoped candidates`
            : `vector scores unavailable for ${coverage.nonVectorCandidateCount} of ${coverage.candidateCount} scoped candidates`)
      }
    : { arm: "local_vector_cache", degraded: false };
  const hasVectorEvidence = coverage.vectorCandidateCount > 0;
  const built = buildRetrievalResult({
    authorityRecords: records,
    contextInput: input,
    query,
    rule,
    goal,
    intent,
    budget,
    sourceWeights,
    ranked,
    rankOrder: "exact-priority",
    pureSemantic,
    exactMatch,
    appliedResourceLinkCount,
    cacheStatus: input.forceRefresh ? "bypass" : "miss",
    execution,
    receiptCoverage: receiptSlice.coverage,
    now,
    collectTrace: collector?.enabled === true,
    consumedTuning,
    metadata: {
      semanticProvider: hasVectorEvidence ? "local_vector_cosine" : "none",
      inMemoryScorer: coverage.mode === "partial-vector" ? "mixed_vector_lexical_v1"
        : hasVectorEvidence ? "local_vector_cosine_v1" : "deterministic_lexical_heuristic_v1",
      vectorArm: coverage.mode === "empty" ? "not-needed" : hasVectorEvidence ? "local_vector_cache" : "lexical_fallback",
      semanticCoverage: coverage,
      ...(unavailableReason ? { vectorUnavailableReason: unavailableReason } : {})
    }
  });
  emitRetrievalRankTrace({
    collector,
    contextInput: input,
    now,
    timingMs: collector?.enabled ? Math.max(0, Date.now() - traceStartMs) : 0,
    goalId: goal.profile?.id,
    goalVersion: goal.version,
    intentHash: intent.hash,
    consumedTuning,
    payload: {
      kind: "retrieval.rank",
      arm: "local_vector_cache",
      queryHash: sha256(query),
      cacheStatus: built.result.receipt.cacheStatus,
      budgetTier: budget.tier,
      maxItems: budget.maxItems,
      tokenBudget: budget.maxTokens,
      sourceWeights,
      pureSemantic,
      exactMatch,
      appliedResourceLinkCount,
      candidates: built.trace?.candidates ?? [],
      retrievalReceiptId: built.result.receipt.id
    }
  });
  return built.result;
  } catch (error) {
    latencySpan?.end("error", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    latencySpan?.end();
  }
}

export function markRetrievalResultDegraded(
  result: RetrievalResult,
  input: {
    degradedFrom: ContextRetrievalSummary["execution"]["arm"];
    reason: unknown;
    arm?: ContextRetrievalSummary["execution"]["arm"];
  }
): RetrievalResult {
  const execution: ContextRetrievalSummary["execution"] = {
    arm: input.arm ?? result.summary.execution.arm,
    degraded: true,
    degradedFrom: input.degradedFrom,
    reason: normalizeDegradationReason(input.reason)
  };
  return {
    ...result,
    receipt: {
      ...result.receipt,
      metadata: {
        ...(result.receipt.metadata ?? {}),
        ...retrievalExecutionMetadata(execution)
      }
    },
    summary: {
      ...result.summary,
      execution
    }
  };
}

export function clearRetrievalCache(): void {
  retrievalCache.clear();
}
