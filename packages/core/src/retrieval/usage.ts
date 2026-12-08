import { sha256 } from "../receipt.js";
import { isoInstantToEpochNanos } from "../iso-instant.js";
import type {
  RetrievalSourceKind,
  RetrievalUsageRecord,
  ToolEnrichmentFeedback,
  ToolEnrichmentUsedItem
} from "../types.js";
import { knobNumber } from "../tuning/accessors.js";
import type { HubTuning } from "../tuning/types.js";

// P2.A5: retrieval usage-feedback loop. `useful` enrichment feedback increments a
// workspace-level (sourceKind, sourceId) aggregate; ranking applies a bounded,
// recency-decayed multiplier. Mirrors the skill useCount ranking pattern, with two
// deliberate guards against entrenching popular-but-wrong items:
//   - the boost saturates (diminishing returns past a few uses) and is hard-capped, so
//     usage can break ties and lift proven sources, never outvote relevance;
//   - it decays with a 30-day half-life, so stale popularity fades on its own.
export const RETRIEVAL_USAGE_MAX_BOOST = knobNumber("retrieval.usageMaxBoost");
const DAY_MS = 24 * 60 * 60 * 1000;
// Bound a single feedback write: more pairs than a high-tier retrieval budget can even
// surface (40) is a malformed call, not a signal.
export const MAX_RETRIEVAL_USAGE_ITEMS_PER_FEEDBACK = knobNumber("retrieval.maxUsageItemsPerFeedback");

// Negative retrieval feedback is persisted on the existing enrichment-feedback rows. The
// retrieval path folds those immutable signals into bounded counters at read time, avoiding a
// second aggregate table/migration while retaining exact per-event audit evidence.
export const RETRIEVAL_NEGATIVE_FEEDBACK_MAX_PENALTY = 0.18;
const NEGATIVE_FEEDBACK_WORKSPACE_PRIOR_WEIGHT = 0.55;
const NEGATIVE_FEEDBACK_PROJECT_RESIDUAL_WEIGHT = 0.45;
const NEGATIVE_FEEDBACK_OUTCOME_WEIGHTS: Record<RetrievalNegativeFeedbackOutcome, number> = {
  wrong: 1,
  stale: 0.65,
  misleading: 0.85
};

export type RetrievalNegativeFeedbackOutcome = "wrong" | "stale" | "misleading";

export interface RetrievalNegativeFeedbackSignal {
  workspaceId: string;
  projectId?: string;
  sourceKind: RetrievalSourceKind;
  sourceId: string;
  outcome: RetrievalNegativeFeedbackOutcome;
  observedAt: string;
}

export interface RetrievalNegativeFeedbackCounters {
  wrongCount: number;
  staleCount: number;
  misleadingCount: number;
  lastWrongAt?: string;
  lastStaleAt?: string;
  lastMisleadingAt?: string;
}

export interface RetrievalNegativeFeedbackAggregate {
  workspace: RetrievalNegativeFeedbackCounters;
  project?: RetrievalNegativeFeedbackCounters;
}

export type RetrievalNegativeFeedbackIndex = Map<string, RetrievalNegativeFeedbackAggregate>;

export type DocumentInjectionFeedbackOutcome =
  | "used_after_injection"
  | "injected_but_unused"
  | "used_without_injection";

export interface DocumentInjectionFeedbackSignal {
  documentId: string;
  outcome: DocumentInjectionFeedbackOutcome;
  observedAt: string;
}

export type RetrievalUsageIndex = Map<string, Pick<
  RetrievalUsageRecord,
  | "useCount"
  | "lastUsedAt"
  | "injectionCount"
  | "usedAfterInjectionCount"
  | "unusedInjectionCount"
  | "usedWithoutInjectionCount"
  | "lastInjectedAt"
  | "lastUsedAfterInjectionAt"
  | "lastUnusedInjectionAt"
  | "lastUsedWithoutInjectionAt"
>>;

function usageKey(sourceKind: string, sourceId: string): string {
  return `${sourceKind}:${sourceId}`;
}

function emptyNegativeFeedbackCounters(): RetrievalNegativeFeedbackCounters {
  return { wrongCount: 0, staleCount: 0, misleadingCount: 0 };
}

function negativeFeedbackOutcome(value: unknown): RetrievalNegativeFeedbackOutcome | undefined {
  if (value === "wrong" || value === "stale" || value === "misleading") return value;
  // Context-exposure outcomes use the past-tense spelling. Accept it here so the queryable
  // folding helper composes with that measurement ledger once present, without coupling stores.
  return value === "misled" ? "misleading" : undefined;
}

function incrementNegativeFeedbackCounter(
  counter: RetrievalNegativeFeedbackCounters,
  outcome: RetrievalNegativeFeedbackOutcome,
  observedAt: string
): void {
  if (outcome === "wrong") {
    counter.wrongCount += 1;
    if (timestampAfter(observedAt, counter.lastWrongAt)) counter.lastWrongAt = observedAt;
  } else if (outcome === "stale") {
    counter.staleCount += 1;
    if (timestampAfter(observedAt, counter.lastStaleAt)) counter.lastStaleAt = observedAt;
  } else {
    counter.misleadingCount += 1;
    if (timestampAfter(observedAt, counter.lastMisleadingAt)) counter.lastMisleadingAt = observedAt;
  }
}

/** Convert persisted enrichment-feedback rows into source-addressed negative signals. `usedItems`
 * is the stable source pointer already stored with the feedback row; verdicts outside the negative
 * set are ignored. */
export function negativeRetrievalSignalsFromEnrichment(
  feedback: ToolEnrichmentFeedback[] | undefined
): RetrievalNegativeFeedbackSignal[] {
  const signals: RetrievalNegativeFeedbackSignal[] = [];
  for (const record of feedback ?? []) {
    const outcome = negativeFeedbackOutcome(record.verdict);
    if (!outcome) continue;
    const seen = new Set<string>();
    for (const item of record.usedItems ?? []) {
      if (!item.sourceId) continue;
      const key = usageKey(item.sourceKind, item.sourceId);
      if (seen.has(key)) continue;
      seen.add(key);
      signals.push({
        workspaceId: record.workspaceId,
        projectId: record.projectId,
        sourceKind: item.sourceKind,
        sourceId: item.sourceId,
        outcome,
        observedAt: record.createdAt
      });
    }
  }
  return signals;
}

/** Fold persisted negative signals into a workspace prior plus an optional project residual. The
 * project signal intentionally also contributes to the workspace prior: repeated local failures
 * should be strongest in that project while remaining a weaker warning elsewhere. */
export function buildRetrievalNegativeFeedbackIndex(
  signals: RetrievalNegativeFeedbackSignal[] | undefined,
  workspaceId: string,
  projectId?: string
): RetrievalNegativeFeedbackIndex {
  const index: RetrievalNegativeFeedbackIndex = new Map();
  for (const signal of signals ?? []) {
    if (signal.workspaceId !== workspaceId || !signal.sourceId) continue;
    const key = usageKey(signal.sourceKind, signal.sourceId);
    const aggregate = index.get(key) ?? { workspace: emptyNegativeFeedbackCounters() };
    incrementNegativeFeedbackCounter(aggregate.workspace, signal.outcome, signal.observedAt);
    if (projectId && signal.projectId === projectId) {
      aggregate.project ??= emptyNegativeFeedbackCounters();
      incrementNegativeFeedbackCounter(aggregate.project, signal.outcome, signal.observedAt);
    }
    index.set(key, aggregate);
  }
  return index;
}

function decayedCounterStrength(
  count: number,
  lastObservedAt: string | undefined,
  now: Date,
  tuning?: HubTuning
): number {
  if (count <= 0 || !lastObservedAt) return 0;
  const saturation = 1 - Math.pow(0.5, count / knobNumber("retrieval.usageSaturationHalfCount", tuning));
  const observedMs = Date.parse(lastObservedAt);
  const ageInDays = Number.isFinite(observedMs) ? Math.max(0, (now.getTime() - observedMs) / DAY_MS) : Infinity;
  const recency = Number.isFinite(ageInDays)
    ? Math.pow(0.5, ageInDays / knobNumber("retrieval.usageRecencyHalfLifeDays", tuning))
    : 0;
  return saturation * recency;
}

function negativeFeedbackStrength(
  counters: RetrievalNegativeFeedbackCounters | undefined,
  now: Date,
  tuning?: HubTuning
): number {
  if (!counters) return 0;
  const weighted =
    NEGATIVE_FEEDBACK_OUTCOME_WEIGHTS.wrong * decayedCounterStrength(counters.wrongCount, counters.lastWrongAt, now, tuning) +
    NEGATIVE_FEEDBACK_OUTCOME_WEIGHTS.stale * decayedCounterStrength(counters.staleCount, counters.lastStaleAt, now, tuning) +
    NEGATIVE_FEEDBACK_OUTCOME_WEIGHTS.misleading * decayedCounterStrength(counters.misleadingCount, counters.lastMisleadingAt, now, tuning);
  const weightTotal = Object.values(NEGATIVE_FEEDBACK_OUTCOME_WEIGHTS).reduce((sum, weight) => sum + weight, 0);
  return Math.min(1, weighted / weightTotal);
}

/** Multiplier in [1 - maxPenalty, 1]. Callers pass `immune=true` for exact anchors and policy /
 * contract records; those authority surfaces are always exactly 1 and can never be suppressed by
 * feedback. */
export function retrievalNegativeFeedbackPenalty(
  index: RetrievalNegativeFeedbackIndex,
  record: { sourceKind: string; sourceId: string },
  now: Date,
  immune = false,
  tuning?: HubTuning
): number {
  if (immune) return 1;
  const aggregate = index.get(usageKey(record.sourceKind, record.sourceId));
  if (!aggregate) return 1;
  const workspacePrior = negativeFeedbackStrength(aggregate.workspace, now, tuning);
  const projectResidual = negativeFeedbackStrength(aggregate.project, now, tuning);
  const strength = Math.min(1,
    NEGATIVE_FEEDBACK_WORKSPACE_PRIOR_WEIGHT * workspacePrior +
    NEGATIVE_FEEDBACK_PROJECT_RESIDUAL_WEIGHT * projectResidual
  );
  return 1 - RETRIEVAL_NEGATIVE_FEEDBACK_MAX_PENALTY * strength;
}

/** Deterministic id for the (workspace, sourceKind, sourceId) aggregate, so repeated
 *  increments upsert the same row on every backend. */
export function retrievalUsageRecordId(workspaceId: string, sourceKind: string, sourceId: string): string {
  return `retrieval_usage_${sha256({ workspaceId, sourceKind, sourceId }).slice(0, 24)}`;
}

export function buildRetrievalUsageIndex(
  records: RetrievalUsageRecord[] | undefined,
  workspaceId: string
): RetrievalUsageIndex {
  const index: RetrievalUsageIndex = new Map();
  for (const record of records ?? []) {
    if (record.workspaceId !== workspaceId) continue;
    index.set(usageKey(record.sourceKind, record.sourceId), {
      useCount: record.useCount,
      lastUsedAt: record.lastUsedAt,
      injectionCount: record.injectionCount,
      usedAfterInjectionCount: record.usedAfterInjectionCount,
      unusedInjectionCount: record.unusedInjectionCount,
      usedWithoutInjectionCount: record.usedWithoutInjectionCount,
      lastInjectedAt: record.lastInjectedAt,
      lastUsedAfterInjectionAt: record.lastUsedAfterInjectionAt,
      lastUnusedInjectionAt: record.lastUnusedInjectionAt,
      lastUsedWithoutInjectionAt: record.lastUsedWithoutInjectionAt
    });
  }
  return index;
}

/** Multiplier in [1, 1 + RETRIEVAL_USAGE_MAX_BOOST]. 1 when the source has never been
 *  marked useful; saturating in useCount; halving every 30 days since last use. */
export function retrievalUsageBoost(
  usage: Pick<RetrievalUsageRecord, "useCount" | "lastUsedAt"> | undefined,
  now: Date,
  tuning?: HubTuning
): number {
  if (!usage || usage.useCount <= 0) return 1;
  const saturation = 1 - Math.pow(0.5, usage.useCount / knobNumber("retrieval.usageSaturationHalfCount", tuning));
  const lastUsedMs = new Date(usage.lastUsedAt).getTime();
  const ageDays = Number.isFinite(lastUsedMs) ? Math.max(0, (now.getTime() - lastUsedMs) / DAY_MS) : Infinity;
  const recency = Number.isFinite(ageDays) ? Math.pow(0.5, ageDays / knobNumber("retrieval.usageRecencyHalfLifeDays", tuning)) : 0;
  return 1 + knobNumber("retrieval.usageMaxBoost", tuning) * saturation * recency;
}

export function usageBoostForRecord(
  index: RetrievalUsageIndex,
  record: { sourceKind: string; sourceId: string },
  now: Date,
  tuning?: HubTuning
): number {
  return retrievalUsageBoost(index.get(usageKey(record.sourceKind, record.sourceId)), now, tuning);
}

// SQL retrieval_usage counters are signed 32-bit integers. Validate only the rows
// this operation touches; replay and unrelated workspace/source rows remain readable.
const MAX_USAGE_COUNT = 2_147_483_647;
const USAGE_COUNT_FIELDS = ["useCount", "injectionCount", "usedAfterInjectionCount", "unusedInjectionCount", "usedWithoutInjectionCount"] as const;
const USAGE_SOURCE_KINDS = new Set(["docs", "chats", "receipts", "repo_code", "memories", "skills", "tools"]);

function requireUsageIdentity(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Retrieval usage ${field} must be a nonempty string.`);
  }
}

function validateUsageCounts(record: RetrievalUsageRecord): void {
  for (const field of USAGE_COUNT_FIELDS) {
    const value = record[field];
    // Only absent optional injection counters have the legacy zero meaning.
    if (field !== "useCount" && value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_USAGE_COUNT) {
      throw new Error(`Retrieval usage ${field} must be an integer between 0 and ${MAX_USAGE_COUNT}.`);
    }
  }
}

function validateUsageInput(existing: RetrievalUsageRecord[] | undefined, workspaceId: string): void {
  requireUsageIdentity(workspaceId, "workspaceId");
  if (existing !== undefined && !Array.isArray(existing)) {
    throw new Error("Retrieval usage existing must be an array when supplied.");
  }
}

/** Pure increment: returns the updated/created aggregate records for the given used
 *  items (deduped), leaving `existing` untouched. Callers persist each returned record
 *  via store.appendRetrievalUsage. */
export function incrementRetrievalUsage(input: {
  existing: RetrievalUsageRecord[] | undefined;
  workspaceId: string;
  items: ToolEnrichmentUsedItem[];
  usedAt: string;
}): RetrievalUsageRecord[] {
  validateUsageInput(input.existing, input.workspaceId);
  if (!Array.isArray(input.items)) throw new Error("Retrieval usage items must be an array.");
  for (const item of input.items) {
    if (!item || !USAGE_SOURCE_KINDS.has(item.sourceKind)) throw new Error("Retrieval usage sourceKind is invalid.");
    requireUsageIdentity(item.sourceId, "sourceId");
  }
  const byKey = new Map(
    (input.existing ?? [])
      .filter((record) => record.workspaceId === input.workspaceId)
      .map((record) => [usageKey(record.sourceKind, record.sourceId), record])
  );
  const updated = new Map<string, RetrievalUsageRecord>();
  for (const item of input.items.slice(0, MAX_RETRIEVAL_USAGE_ITEMS_PER_FEEDBACK)) {
    const key = usageKey(item.sourceKind, item.sourceId);
    // One increment per distinct source per feedback call: a duplicated pair in the same
    // call is a malformed input, not double evidence.
    if (updated.has(key)) continue;
    const current = byKey.get(key);
    if (current) validateUsageCounts(current);
    updated.set(key, current
      ? { ...current, useCount: current.useCount + 1, lastUsedAt: input.usedAt, updatedAt: input.usedAt }
      : {
        id: retrievalUsageRecordId(input.workspaceId, item.sourceKind, item.sourceId),
        workspaceId: input.workspaceId,
        // Usage aggregates at workspace level by design: the same memory/doc serves
        // every project, and per-project splits would fragment the signal.
        scope: "global",
        sourceKind: item.sourceKind,
        sourceId: item.sourceId,
        useCount: 1,
        lastUsedAt: input.usedAt,
        createdAt: input.usedAt,
        updatedAt: input.usedAt
      });
  }
  const records = [...updated.values()];
  records.forEach(validateUsageCounts);
  return records;
}

function timestampAfter(candidate: string, previous: string | undefined): boolean {
  const candidateNanos = isoInstantToEpochNanos(candidate);
  if (candidateNanos === null) return false;
  if (!previous) return true;
  const previousNanos = isoInstantToEpochNanos(previous);
  return previousNanos === null || candidateNanos > previousNanos;
}

function baseDocumentUsageRecord(input: {
  workspaceId: string;
  documentId: string;
  observedAt: string;
}): RetrievalUsageRecord {
  return {
    id: retrievalUsageRecordId(input.workspaceId, "docs", input.documentId),
    workspaceId: input.workspaceId,
    scope: "global",
    sourceKind: "docs",
    sourceId: input.documentId,
    useCount: 0,
    lastUsedAt: input.observedAt,
    injectionCount: 0,
    usedAfterInjectionCount: 0,
    unusedInjectionCount: 0,
    usedWithoutInjectionCount: 0,
    createdAt: input.observedAt,
    updatedAt: input.observedAt
  };
}

/** Applies document prompt-injection feedback from context-stats. The counters are
 * idempotent for overlapping stats windows: each class only accepts signals newer than
 * the last timestamp recorded for that document/outcome. */
export function incrementDocumentInjectionFeedback(input: {
  existing: RetrievalUsageRecord[] | undefined;
  workspaceId: string;
  signals: DocumentInjectionFeedbackSignal[];
  updatedAt: string;
}): RetrievalUsageRecord[] {
  validateUsageInput(input.existing, input.workspaceId);
  if (!Array.isArray(input.signals)) throw new Error("Retrieval usage signals must be an array.");
  for (const signal of input.signals) {
    if (!signal) throw new Error("Retrieval usage signal is invalid.");
    requireUsageIdentity(signal.documentId, "documentId");
    if (!["used_after_injection", "injected_but_unused", "used_without_injection"].includes(signal.outcome)) {
      throw new Error("Retrieval usage injection outcome is invalid.");
    }
  }
  const byKey = new Map(
    (input.existing ?? [])
      .filter((record) => record.workspaceId === input.workspaceId)
      .map((record) => [usageKey(record.sourceKind, record.sourceId), record])
  );
  const working = new Map<string, RetrievalUsageRecord>();
  const sorted = [...input.signals]
    .slice(0, MAX_RETRIEVAL_USAGE_ITEMS_PER_FEEDBACK)
    .map((signal) => ({ signal, instant: isoInstantToEpochNanos(signal.observedAt) }))
    .filter((entry): entry is { signal: DocumentInjectionFeedbackSignal; instant: bigint } => entry.instant !== null)
    .sort((left, right) => {
      if (left.instant !== right.instant) return left.instant < right.instant ? -1 : 1;
      return left.signal.documentId < right.signal.documentId ? -1 : left.signal.documentId > right.signal.documentId ? 1 : 0;
    });

  for (const { signal } of sorted) {
    const key = usageKey("docs", signal.documentId);
    const current = working.get(key) ?? byKey.get(key) ?? baseDocumentUsageRecord({
      workspaceId: input.workspaceId,
      documentId: signal.documentId,
      observedAt: signal.observedAt
    });
    validateUsageCounts(current);
    let next: RetrievalUsageRecord | undefined;
    if (signal.outcome === "used_after_injection") {
      if (!timestampAfter(signal.observedAt, current.lastUsedAfterInjectionAt)) continue;
      next = {
        ...current,
        injectionCount: (current.injectionCount ?? 0) + 1,
        usedAfterInjectionCount: (current.usedAfterInjectionCount ?? 0) + 1,
        lastInjectedAt: signal.observedAt,
        lastUsedAfterInjectionAt: signal.observedAt,
        updatedAt: input.updatedAt
      };
    } else if (signal.outcome === "injected_but_unused") {
      if (!timestampAfter(signal.observedAt, current.lastUnusedInjectionAt)) continue;
      next = {
        ...current,
        injectionCount: (current.injectionCount ?? 0) + 1,
        unusedInjectionCount: (current.unusedInjectionCount ?? 0) + 1,
        lastInjectedAt: signal.observedAt,
        lastUnusedInjectionAt: signal.observedAt,
        updatedAt: input.updatedAt
      };
    } else {
      if (!timestampAfter(signal.observedAt, current.lastUsedWithoutInjectionAt)) continue;
      next = {
        ...current,
        usedWithoutInjectionCount: (current.usedWithoutInjectionCount ?? 0) + 1,
        lastUsedWithoutInjectionAt: signal.observedAt,
        updatedAt: input.updatedAt
      };
    }
    validateUsageCounts(next);
    working.set(key, next);
  }

  return [...working.values()];
}
