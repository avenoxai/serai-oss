// Verbatim ranker and its private scoring helpers from 7efb51cc7274e802b92daa4fadff804b6ba67a63.
// The tokenize-once differential oracle: keep these bodies unchanged.
import { redactSecretsForEmbedding } from "../../src/encryption.js";
import { goalLinkBoostForRecord } from "../../src/goals.js";
import { finalRetrievalScore } from "../../src/recency.js";
import { knobNumber } from "../../src/tuning/accessors.js";
import { ageDays, compact, tokens } from "../../src/retrieval/internal.js";
import { extractEntityAnchors, extractExactAnchors, sourceWeight } from "../../src/retrieval/classify.js";
import { retrievalNegativeFeedbackPenalty, usageBoostForRecord,
  type RetrievalUsageIndex, type RetrievalNegativeFeedbackIndex } from "../../src/retrieval/usage.js";
import type { SearchableRecord } from "../../src/retrieval/records.js";
import type { SemanticVectorScorer } from "../../src/retrieval/engine.js";
import type { GoalContext, RetrievalSourceKind } from "../../src/types.js";
import type { HubTuning } from "../../src/tuning/types.js";

interface RankedRecord {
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

function recordMatchesAnchor(record: SearchableRecord, anchors: string[]): boolean {
  const haystack = compact(`${record.id} ${record.sourceId} ${record.title} ${record.scopePath} ${record.semanticPath} ${record.content}`);
  return anchors.some((anchor) => haystack.includes(compact(anchor)));
}

function recordMatchesSlugAnchor(record: SearchableRecord, anchor: string): boolean {
  return [record.title, record.semanticPath, record.scopePath, record.sourceId]
    .some((value) => typeof value === "string" && value.toLowerCase() === anchor);
}

function entityAnchorMatchRatio(record: SearchableRecord, anchors: string[]): number {
  if (!anchors.length) return 0;
  const haystack = ` ${compact(
    `${record.id} ${record.sourceId} ${record.title} ${record.scopePath} ${record.semanticPath} ${record.content}`
  ).replace(/[/_#.-]+/g, " ")} `;
  const matches = anchors.filter((anchor) => {
    const normalized = compact(anchor).replace(/[/_#.-]+/g, " ");
    return normalized.length > 0 && haystack.includes(` ${normalized} `);
  }).length;
  return matches / anchors.length;
}

function entityAnchorMultiplier(
  record: SearchableRecord,
  anchors: string[],
  tuning?: HubTuning
): number {
  if (knobNumber("retrieval.entityAnchorEnabled", tuning) <= 0 || anchors.length === 0) return 1;
  const matchRatio = entityAnchorMatchRatio(record, anchors);
  const boost = knobNumber("retrieval.entityAnchorBoost", tuning) / 100;
  return 1 + boost * matchRatio;
}

type QueryIdfWeights = ReadonlyMap<string, number>;

function buildQueryIdfWeights(
  queryTokens: string[],
  records: SearchableRecord[],
  recordTokens: (record: SearchableRecord) => Set<string>
): QueryIdfWeights {
  const documentTokens = records.map(recordTokens);
  const corpusSize = documentTokens.length;
  return new Map(queryTokens.map((token) => {
    const documentFrequency = documentTokens.reduce(
      (count, candidateTokens) => count + Number(candidateTokens.has(token)),
      0
    );
    const idf = Math.log(1 + (corpusSize - documentFrequency + 0.5) / (documentFrequency + 0.5));
    return [token, idf];
  }));
}

function idfWeightedMatchScore(
  queryTokens: string[],
  haystack: Set<string>,
  idfWeights: QueryIdfWeights
): number {
  const totalWeight = queryTokens.reduce((sum, token) => sum + (idfWeights.get(token) ?? 0), 0);
  if (totalWeight <= 0) return 0;
  const matchedWeight = queryTokens.reduce(
    (sum, token) => sum + (haystack.has(token) ? idfWeights.get(token) ?? 0 : 0),
    0
  );
  return Math.max(0, Math.min(1, matchedWeight / totalWeight));
}

function lexicalScore(
  queryTokens: string[],
  record: SearchableRecord,
  idfWeights?: QueryIdfWeights
): number {
  if (!queryTokens.length) return 0;
  const haystack = new Set(tokens(`${record.title} ${record.scopePath} ${record.semanticPath} ${record.content}`));
  if (idfWeights) return idfWeightedMatchScore(queryTokens, haystack, idfWeights);
  const matches = queryTokens.filter((token) => haystack.has(token)).length;
  return matches / queryTokens.length;
}

function semanticScore(
  queryTokens: string[],
  record: SearchableRecord,
  idfWeights?: QueryIdfWeights
): number {
  const contentTokens = tokens(`${record.title} ${record.content}`);
  if (!queryTokens.length || !contentTokens.length) return 0;
  const content = new Set(contentTokens);
  if (idfWeights) return idfWeightedMatchScore(queryTokens, content, idfWeights);
  const overlap = queryTokens.filter((token) => content.has(token)).length;
  return overlap / Math.sqrt(queryTokens.length * content.size);
}

const CURRENT_VALUE_QUERY_RE = /\b(current|active|canonical|production|live)\b/;
const NEGATED_RECORD_RE = /\b(deprecated|retired|stale|obsolete|legacy|do not use)\b/;
const HARD_NEGATED_RECORD_RE = /\b(?:do not use|not current|not the current)\b/;
const NEGATED_CURRENT_VALUE_MULTIPLIER = 0.35;

function recordNegatesCurrentValue(record: SearchableRecord): boolean {
  const normalizedHeading = compact(`${record.title} ${record.scopePath} ${record.semanticPath}`);
  if (NEGATED_RECORD_RE.test(normalizedHeading)) return true;
  const normalizedContent = compact(record.content);
  if (HARD_NEGATED_RECORD_RE.test(normalizedContent)) return true;
  return NEGATED_RECORD_RE.test(normalizedContent) && !CURRENT_VALUE_QUERY_RE.test(normalizedHeading);
}

function polarityMultiplier(query: string, record: SearchableRecord): number {
  const normalizedQuery = compact(query);
  if (!CURRENT_VALUE_QUERY_RE.test(normalizedQuery)) return 1;
  return recordNegatesCurrentValue(record) ? NEGATED_CURRENT_VALUE_MULTIPLIER : 1;
}

const POLICY_OR_CONTRACT_SEGMENT_RE = /(?:^|[\s/_.:-])(?:policy|policies|contract|contracts)(?:$|[\s/_.:-])/;

function isPolicyOrContractRecord(record: SearchableRecord): boolean {
  if (record.metadata?.resourceKind === "policy-bundle") return true;
  return POLICY_OR_CONTRACT_SEGMENT_RE.test(
    compact(`${record.title} ${record.scopePath} ${record.semanticPath}`).replace(/ /g, "-")
  );
}

function rrf(rank: number | undefined, weight: number, tuning?: HubTuning): number {
  return rank === undefined ? 0 : weight / (knobNumber("retrieval.rrfK", tuning) + rank);
}

function minMaxNormalizedScores<T extends { record: SearchableRecord; score: number }>(
  items: T[]
): Map<string, number> {
  if (!items.length) return new Map();
  // Loop, not Math.min(...spread): spread throws RangeError past ~124k elements and
  // this runs over the full ranked corpus.
  let minimum = items[0]!.score;
  let maximum = items[0]!.score;
  for (const item of items) {
    if (item.score < minimum) minimum = item.score;
    if (item.score > maximum) maximum = item.score;
  }
  const range = maximum - minimum;
  return new Map(items.map((item) => [
    item.record.id,
    range > 0 ? (item.score - minimum) / range : maximum > 0 ? 1 : 0
  ]));
}

function buildCreatedAtPercentileMap(records: SearchableRecord[], now: Date): Map<string, number> {
  const sorted = records
    .map((item) => ({ id: item.id, age: ageDays(item.createdAt, now) }))
    .sort((a, b) => b.age - a.age);
  const denom = sorted.length - 1;
  const map = new Map<string, number>();
  sorted.forEach((item, index) => {
    map.set(item.id, denom <= 0 ? 1 : index / denom);
  });
  return map;
}

export function legacyRankRecords(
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
): { ranked: RankedRecord[]; pureSemantic: boolean; exactMatch: boolean; appliedResourceLinkCount: number } {
  const queryTokens = tokens(query);
  const entityAnchors = knobNumber("retrieval.entityAnchorEnabled", tuning) > 0
    ? extractEntityAnchors(exactAnchorQuery)
    : [];
  const idfEnabled = knobNumber("retrieval.lexicalIdfEnabled", tuning) > 0;
  const lexicalIdfWeights = idfEnabled
    ? buildQueryIdfWeights(
        queryTokens,
        records,
        (record) => new Set(tokens(`${record.title} ${record.scopePath} ${record.semanticPath} ${record.content}`))
      )
    : undefined;
  const semanticIdfWeights = idfEnabled
    ? buildQueryIdfWeights(
        queryTokens,
        records,
        (record) => new Set(tokens(`${record.title} ${record.content}`))
      )
    : undefined;
  const anchors = extractExactAnchors(exactAnchorQuery);
  const exactMatches = records.filter((record) =>
    (anchors.length > 0 && recordMatchesAnchor(record, anchors)) ||
    (slugAnchor !== undefined && recordMatchesSlugAnchor(record, slugAnchor))
  );
  const lexical = records
    .map((record) => ({ record, score: lexicalScore(queryTokens, record, lexicalIdfWeights) }))
    .sort((a, b) => b.score - a.score || a.record.id.localeCompare(b.record.id));
  // HUBREV-P4: redaction runs every secret detector over the whole record, and it is a pure
  // function of the content. The semantic pass and the fusion pass below used to run it twice per
  // record — about 1.7 s of a profiled 56 MB-mirror SessionStart — so the fusion reuses this one.
  const redactedByRecord = new Map<SearchableRecord, ReturnType<typeof redactSecretsForEmbedding>>();
  const semantic = records
    .map((record) => {
      const redacted = redactSecretsForEmbedding(record.content);
      redactedByRecord.set(record, redacted);
      // P3: a real cosine score over the local vector cache when present; else the lexical
      // token-overlap heuristic. Either feeds the same RRF rank, so the fusion is unchanged.
      const injected = semanticScorer?.(record);
      const score = injected ?? semanticScore(
        queryTokens,
        { ...record, content: redacted.text },
        semanticIdfWeights
      );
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
    });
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

  return { ranked, pureSemantic, exactMatch: exactMatches.length > 0, appliedResourceLinkCount };
}
