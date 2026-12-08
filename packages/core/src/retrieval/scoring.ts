// Pure, stateless ranking primitives for the retrieval engine: authority demotion, exact/slug/
// entity anchor matching, IDF-weighted lexical and fallback-semantic overlap, current-value
// polarity, RRF and min-max fusion, autocut, and the createdAt recency percentile. No module
// state lives here: the retrieval cache, the token caches (internal.ts) and every import-time
// knob constant (RRF_K, ...) stay in engine.ts / internal.ts. Knobs are read per call through
// `knobNumber`, exactly as they were before these bodies moved out of engine.ts.
// NOT re-exported through the barrel; only `applyAuthorityDemotion` is reachable, via engine.ts.
import { knobNumber } from "../tuning/accessors.js";
import { ageDays, compact } from "./internal.js";
import { collectLiveSupersededIds, resolveAuthorityGates, type SearchableRecord } from "./records.js";
// type-only back-edge (erased at runtime): the ranked row shape is owned by the engine.
import type { RankedRecord } from "./engine.js";
import type { HubDataset, RetrievalItem } from "../types.js";
import type { HubTuning } from "../tuning/types.js";

// No `provenance: "inferred"` leg. Facts are the only record kind that writes
// `metadata.provenance` (records.ts), `appendFact` refuses to store an inferred fact at all, and
// `buildSearchableRecords` drops any that reaches a dataset before ranking — INV1, "never federate
// a guess as truth". A 0.7x multiplier shipped here anyway and was unreachable from its first
// commit; the alternative (admitting inferred facts as demoted-but-present behind the demotion
// knob) is denied by the corpus itself, where `authority-inferred-fact-never-federated` labels the
// inferred row mustNotInclude. That scenario reaches 1.000 under demotion through the
// `confidence <= 0.5` leg on its memory decoy, so nothing measured needed the inferred leg either.
function authorityScoreFactor(
  id: string,
  sourceId: string,
  metadata: Record<string, unknown> | undefined,
  retiredIds: Set<string>
): number {
  let factor = 1;
  if (retiredIds.has(sourceId) || retiredIds.has(id)) factor *= 0.15;
  if (typeof metadata?.confidence === "number" && metadata.confidence <= 0.5) factor *= 0.5;
  return factor;
}

export function applyAuthorityDemotion(
  items: RetrievalItem[],
  dataset: Pick<HubDataset, "facts" | "memories">,
  tuning?: HubTuning,
  now = new Date()
): RetrievalItem[] {
  if (!resolveAuthorityGates(tuning).demotion) return items;

  const retiredIds = collectLiveSupersededIds(dataset, now);
  const factors = items.map((item) => authorityScoreFactor(item.id, item.sourceId, item.metadata, retiredIds));
  // Demotion is an EDIT to an existing ranking, not a re-ranking of it. On data that carries no
  // authority signal at all every factor is 1, so there is nothing to move and the incoming order
  // must survive byte-identically — see the ranked-record twin below for what the unconditional
  // re-sort cost when it ran with nothing to demote.
  if (factors.every((factor) => factor === 1)) return items;
  return items
    .map((item, index) => {
      const factor = factors[index]!;
      return {
        index,
        item: factor === 1 ? item : { ...item, score: item.score * factor }
      };
    })
    .sort((left, right) => right.item.score - left.item.score || left.index - right.index)
    .map(({ item }) => item);
}

export type RankedRecordOrder = "exact-priority" | "score";

/**
 * Ranking authority comes from the full scoped, live, audience-readable record assembly,
 * not the raw dataset and not a provider's bounded result window. Only facts and memories
 * supply the durable forward edges used by this existing demotion policy.
 */
function searchableSupersededIds(records: readonly SearchableRecord[]): Set<string> {
  const retiredIds = new Set<string>();
  for (const record of records) {
    if (record.resourceKind !== "fact" && record.resourceKind !== "memory") continue;
    if (record.metadata?.provenance === "inferred") continue;
    const supersedes = record.metadata?.supersedes;
    if (!Array.isArray(supersedes)) continue;
    for (const id of supersedes) {
      if (typeof id === "string" && id.length > 0 &&
          id !== record.id && id !== record.sourceId && id !== record.resourceId) retiredIds.add(id);
    }
  }
  return retiredIds;
}

export function applyAuthorityDemotionToRankedRecords(
  ranked: RankedRecord[],
  authorityRecords: readonly SearchableRecord[],
  tuning: HubTuning | undefined,
  rankOrder: RankedRecordOrder
): RankedRecord[] {
  if (!resolveAuthorityGates(tuning).demotion) return ranked;

  const retiredIds = searchableSupersededIds(authorityRecords);
  const factors = ranked.map((item) => authorityScoreFactor(
    item.record.id,
    item.record.sourceId,
    item.record.metadata,
    retiredIds
  ));
  // With NO authority signal on any candidate this pass has nothing to demote, so it must hand the
  // ranking back untouched. Without this guard it still re-sorted, and `rankRecords` does NOT order
  // by finalScore alone — `exactPriority` is its PRIMARY key — so a plain finalScore re-sort
  // reordered a list it had not changed a single score in. That is what regressed the public
  // scenario `negated-decoy-current-value` from 1.000 to 0.858 on a dataset with zero supersedes,
  // invalidAt, low-confidence or provenance state: the exact-anchor winner (finalScore 0.03219,
  // exactPriority true) fell below an unrelated resource-version row (finalScore 0.03474).
  if (factors.every((factor) => factor === 1)) return ranked;
  return ranked
    .map((item, index) => {
      const factor = factors[index]!;
      return {
        index,
        demoted: factor !== 1,
        item: factor === 1 ? item : { ...item, finalScore: item.finalScore * factor }
      };
    })
    .sort((left, right) => {
      // Same primary key as `rankRecords`, so demoting ONE row cannot silently re-rank every
      // other one: an exact-anchor hit the ranker hoisted above a higher-scoring neighbour keeps
      // that hoist unless THIS pass demoted it. A demoted row forfeits the hoist on purpose —
      // that is what demotion means — but a row nothing retired is never demoted by proxy, which
      // is the standing rule that a source contradicting the top hit stays put unless it is
      // explicitly retired.
      const leftExact = left.item.exactPriority === true && !left.demoted;
      const rightExact = right.item.exactPriority === true && !right.demoted;
      // The SQL scorer orders by score/id; only rankRecords owns the exact-anchor hoist.
      // Select one total ordering for the entire arm, including when a third row is demoted.
      const exactDelta = rankOrder === "exact-priority" ? Number(rightExact) - Number(leftExact) : 0;
      if (exactDelta) return exactDelta;
      return right.item.finalScore - left.item.finalScore || (rankOrder === "score"
        ? left.item.record.id.localeCompare(right.item.record.id)
        : left.index - right.index);
    })
    .map(({ item }) => item);
}

export function recordMatchesAnchor(record: SearchableRecord, anchors: string[]): boolean {
  const haystack = compact(`${record.id} ${record.sourceId} ${record.title} ${record.scopePath} ${record.semanticPath} ${record.content}`);
  return anchors.some((anchor) => haystack.includes(compact(anchor)));
}

export function recordMatchesSlugAnchor(record: SearchableRecord, anchor: string): boolean {
  return [record.title, record.semanticPath, record.scopePath, record.sourceId]
    .some((value) => typeof value === "string" && value.toLowerCase() === anchor);
}

export function entityAnchorMatchRatio(record: SearchableRecord, anchors: string[]): number {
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

export function entityAnchorMultiplier(
  record: SearchableRecord,
  anchors: string[],
  tuning?: HubTuning
): number {
  if (knobNumber("retrieval.entityAnchorEnabled", tuning) <= 0 || anchors.length === 0) return 1;
  const matchRatio = entityAnchorMatchRatio(record, anchors);
  const boost = knobNumber("retrieval.entityAnchorBoost", tuning) / 100;
  return 1 + boost * matchRatio;
}

export type QueryIdfWeights = ReadonlyMap<string, number>;

export function buildQueryIdfWeights(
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

// `haystack`: the token set of `${title} ${scopePath} ${semanticPath} ${content}`.
export function lexicalScore(
  queryTokens: string[],
  haystack: Set<string>,
  idfWeights?: QueryIdfWeights
): number {
  if (!queryTokens.length) return 0;
  if (idfWeights) return idfWeightedMatchScore(queryTokens, haystack, idfWeights);
  const matches = queryTokens.filter((token) => haystack.has(token)).length;
  return matches / queryTokens.length;
}

// `content`: the token set of `${title} ${redacted content}`.
export function semanticScore(
  queryTokens: string[],
  content: Set<string>,
  idfWeights?: QueryIdfWeights
): number {
  if (!queryTokens.length || !content.size) return 0;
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

export function polarityMultiplier(query: string, record: SearchableRecord): number {
  const normalizedQuery = compact(query);
  if (!CURRENT_VALUE_QUERY_RE.test(normalizedQuery)) return 1;
  return recordNegatesCurrentValue(record) ? NEGATED_CURRENT_VALUE_MULTIPLIER : 1;
}

const POLICY_OR_CONTRACT_SEGMENT_RE = /(?:^|[\s/_.:-])(?:policy|policies|contract|contracts)(?:$|[\s/_.:-])/;

export function isPolicyOrContractRecord(record: SearchableRecord): boolean {
  if (record.metadata?.resourceKind === "policy-bundle") return true;
  return POLICY_OR_CONTRACT_SEGMENT_RE.test(
    compact(`${record.title} ${record.scopePath} ${record.semanticPath}`).replace(/ /g, "-")
  );
}

export function rrf(rank: number | undefined, weight: number, tuning?: HubTuning): number {
  return rank === undefined ? 0 : weight / (knobNumber("retrieval.rrfK", tuning) + rank);
}

export function minMaxNormalizedScores<T extends { record: SearchableRecord; score: number }>(
  items: T[]
): Map<string, number> {
  if (!items.length) return new Map();
  // Loop, not Math.min(...spread): spread throws RangeError past ~124k elements and
  // this runs over the full ranked corpus.
  let minimum = Infinity;
  let maximum = -Infinity;
  for (const item of items) {
    if (!Number.isFinite(item.score)) continue;
    if (item.score < minimum) minimum = item.score;
    if (item.score > maximum) maximum = item.score;
  }
  const range = maximum - minimum;
  const scale = Math.max(Math.abs(minimum), Math.abs(maximum));
  return new Map(items.map((item) => [
    item.record.id,
    // Invalid evidence contributes no score and must not shift the finite slate's extrema.
    !Number.isFinite(item.score) ? 0 : range > 0
      ? Number.isFinite(range)
        ? (item.score - minimum) / range
        // Opposite-sign finite extrema can overflow their difference. Scale only that
        // exceptional case so ordinary finite score arithmetic remains unchanged.
        : (item.score / scale - minimum / scale) / (maximum / scale - minimum / scale)
      : maximum > 0 ? 1 : 0
  ]));
}

// A cut requires a knee that stands out from the slate's own drop structure: the largest
// consecutive drop must be at least this multiple of the MEAN consecutive drop. Absolute,
// range-normalized, or drop/score thresholds are all unusable here — min-max fusion
// rescales even a near-tied slate (0.901/0.900/0.899) onto the full [0,1] range, so only
// a drop's size RELATIVE TO THE OTHER DROPS distinguishes a real cliff from rescaled noise.
const AUTOCUT_KNEE_RATIO = 1.5;

export function applyAutocut(
  ranked: RankedRecord[],
  tuning?: HubTuning
): { ranked: RankedRecord[]; rejectedIds: Set<string> } {
  // Fewer than 3 candidates means fewer than 2 drops — no structure to compare a knee
  // against; conservatively never cut (a 2-item slate is cheap to keep whole).
  if (knobNumber("retrieval.autocutEnabled", tuning) <= 0 || ranked.length <= 2) {
    return { ranked, rejectedIds: new Set() };
  }
  // Exact-priority items are contractually pinned to the head: they are never cut and
  // never define the cliff — their boosted scores are off-scale by design.
  let scanStart = 0;
  while (scanStart < ranked.length && ranked[scanStart]!.exactPriority) scanStart += 1;

  const scores = ranked.map((item) => item.finalScore);
  const drops: number[] = [];
  for (let index = scanStart; index < scores.length - 1; index += 1) {
    // A missing/invalid score is not a zero-score cliff. Retain the slate when the
    // non-exact candidates cannot establish a finite drop structure.
    if (!Number.isFinite(scores[index]) || !Number.isFinite(scores[index + 1])) {
      return { ranked, rejectedIds: new Set() };
    }
    const drop = Math.max(0, scores[index]! - scores[index + 1]!);
    if (!Number.isFinite(drop)) return { ranked, rejectedIds: new Set() };
    drops.push(drop);
  }
  if (drops.length < 2) return { ranked, rejectedIds: new Set() };
  const totalDrop = drops.reduce((sum, drop) => sum + drop, 0);
  if (!Number.isFinite(totalDrop) || totalDrop <= 0) return { ranked, rejectedIds: new Set() };
  const meanDrop = totalDrop / drops.length;

  let largestDrop = 0;
  let keepCount = ranked.length;
  for (let index = 0; index < drops.length; index += 1) {
    if (drops[index]! > largestDrop) {
      largestDrop = drops[index]!;
      keepCount = scanStart + index + 1;
    }
  }
  if (largestDrop < AUTOCUT_KNEE_RATIO * meanDrop || keepCount >= ranked.length) {
    return { ranked, rejectedIds: new Set() };
  }
  return {
    ranked: ranked.slice(0, Math.max(1, keepCount)),
    rejectedIds: new Set(ranked.slice(Math.max(1, keepCount)).map((item) => item.record.id))
  };
}

// Precompute every record's recency percentile in ONE sort, instead of re-sorting
// the whole corpus per record (was O(n^2 log n) when called inside a per-record map).
// Percentile = position in age-desc / binary-ID-asc order / (n - 1); n<=1 -> 1.
// Equal-age rows retain distinct ordinal percentiles, but dataset assembly order must
// not decide their repo-code recency boosts. Keep ageDays timestamp/future semantics.
export function buildCreatedAtPercentileMap(records: SearchableRecord[], now: Date): Map<string, number> {
  const sorted = records
    .map((item) => ({ id: item.id, age: ageDays(item.createdAt, now) }))
    .sort((a, b) => {
      const ageDelta = b.age - a.age;
      return ageDelta === 0 ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : ageDelta;
    });
  const denom = sorted.length - 1;
  const map = new Map<string, number>();
  sorted.forEach((item, index) => {
    map.set(item.id, denom <= 0 ? 1 : index / denom);
  });
  return map;
}
