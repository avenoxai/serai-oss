import type {
  BenchHintsPayload,
  BenchRetrievalRankPayload,
  BenchTraceRecord,
  RetrievalUsageRecord,
  SkillUsageRecord,
  ToolCallReceipt
} from "@serai/core";
import { slugifySkillName } from "@serai/core";

export interface BenchSessionBundle {
  sessionRef: string;
  traces: BenchTraceRecord[];
  retrievalUsage: RetrievalUsageRecord[];
  skillUsage: SkillUsageRecord[];
  receipts: ToolCallReceipt[];
}

export interface BenchL1Metrics {
  laterFetchedRate: number | undefined;
  neverUsedRate: number | undefined;
  hintHitRate: number | undefined;
  badHintRate: number | undefined;
  recallOfRegretRate: number | undefined;
  counts: Record<string, number>;
  signalCoverage: {
    usageSignals: number;
    skillSignals: number;
    failureSignals: number;
    antiPatternCandidates: number;
  };
}

type RetrievalTrace = BenchTraceRecord & { payload: BenchRetrievalRankPayload };
type SkillHintTrace = BenchTraceRecord & { payload: BenchHintsPayload };

function rate(numerator: number, denominator: number): number | undefined {
  return denominator === 0 ? undefined : numerator / denominator;
}

function timeMs(value: string | undefined): number {
  return value ? Date.parse(value) : Number.NaN;
}

function retrievalTraces(traces: BenchTraceRecord[]): RetrievalTrace[] {
  return traces.filter((trace): trace is RetrievalTrace => trace.decisionKind === "retrieval.rank" && trace.payload.kind === "retrieval.rank");
}

function skillHintTraces(traces: BenchTraceRecord[]): SkillHintTrace[] {
  return traces.filter((trace): trace is SkillHintTrace => trace.decisionKind === "hints.skills" && trace.payload.kind === "hints.skills");
}

function candidateUsageKey(candidate: { sourceId: string }): string {
  return candidate.sourceId;
}

function sessionWindow(traces: BenchTraceRecord[]): { startMs: number; endMs: number } | undefined {
  const times = traces.map((trace) => timeMs(trace.at)).filter((value) => Number.isFinite(value));
  if (times.length === 0) return undefined;
  return { startMs: Math.min(...times), endMs: Math.max(...times) };
}

function earliestDroppedBySource(traces: RetrievalTrace[]): Map<string, number> {
  const dropped = new Map<string, number>();
  for (const trace of traces) {
    const atMs = timeMs(trace.at);
    for (const candidate of trace.payload.candidates) {
      if (candidate.selected) continue;
      const key = candidateUsageKey(candidate);
      const prior = dropped.get(key);
      if (prior === undefined || atMs < prior) dropped.set(key, atMs);
    }
  }
  return dropped;
}

function selectedSources(traces: RetrievalTrace[]): Set<string> {
  const selected = new Set<string>();
  for (const trace of traces) {
    for (const candidate of trace.payload.candidates) {
      if (candidate.selected) selected.add(candidateUsageKey(candidate));
    }
  }
  return selected;
}

function usageSources(records: RetrievalUsageRecord[]): Set<string> {
  return new Set(records.map((record) => record.sourceId));
}

function helpedSkillSlugs(records: SkillUsageRecord[], window: { startMs: number; endMs: number } | undefined): Set<string> {
  const helped = new Set<string>();
  if (!window) return helped;
  for (const record of records) {
    if ((record.outcomes?.helped ?? 0) <= 0) continue;
    const lastUsedAt = timeMs(record.lastUsedAt);
    if (!Number.isFinite(lastUsedAt) || lastUsedAt < window.startMs || lastUsedAt > window.endMs) continue;
    helped.add(slugifySkillName(record.name));
    const metadataSlug = record.metadata?.slug;
    if (typeof metadataSlug === "string") helped.add(slugifySkillName(metadataSlug));
  }
  return helped;
}

function badSkillSlugs(records: SkillUsageRecord[], window: { startMs: number; endMs: number } | undefined): Set<string> {
  const bad = new Set<string>();
  if (!window) return bad;
  for (const record of records) {
    if ((record.outcomes?.misled ?? 0) <= 0 && (record.outcomes?.stale ?? 0) <= 0) continue;
    const lastUsedAt = timeMs(record.lastUsedAt);
    if (!Number.isFinite(lastUsedAt) || lastUsedAt < window.startMs || lastUsedAt > window.endMs) continue;
    bad.add(slugifySkillName(record.name));
    const metadataSlug = record.metadata?.slug;
    if (typeof metadataSlug === "string") bad.add(slugifySkillName(metadataSlug));
  }
  return bad;
}

function hintedSkillSlugs(traces: SkillHintTrace[]): Set<string> {
  const hinted = new Set<string>();
  for (const trace of traces) {
    for (const candidate of trace.payload.candidates) {
      if (candidate.selected) hinted.add(slugifySkillName(candidate.ref));
    }
  }
  return hinted;
}

function isFailureReceipt(receipt: ToolCallReceipt): boolean {
  return /failed|error/i.test(receipt.status);
}

function memoryDroppedSourcesBefore(traces: RetrievalTrace[], beforeMs: number): Set<string> {
  const dropped = new Set<string>();
  for (const trace of traces) {
    if (timeMs(trace.at) > beforeMs) continue;
    for (const candidate of trace.payload.candidates) {
      if (!candidate.selected && candidate.sourceKind === "memories") dropped.add(candidateUsageKey(candidate));
    }
  }
  return dropped;
}

function surfacedSourcesAtOrBefore(traces: RetrievalTrace[], beforeMs: number): Set<string> {
  const surfaced = new Set<string>();
  for (const trace of traces) {
    if (timeMs(trace.at) > beforeMs) continue;
    for (const candidate of trace.payload.candidates) {
      if (candidate.selected) surfaced.add(candidateUsageKey(candidate));
    }
  }
  return surfaced;
}

function uniqueAntiPatternCandidates(traces: RetrievalTrace[]): Set<string> {
  const candidates = new Set<string>();
  for (const trace of traces) {
    for (const candidate of trace.payload.candidates) {
      if (!candidate.selected && candidate.sourceKind === "memories") candidates.add(candidateUsageKey(candidate));
    }
  }
  return candidates;
}

/**
 * Computes L1 counterfactual metrics from a single recorded session bundle.
 *
 * Operationalization and limits:
 * - Retrieval usage records aggregate by `sourceId`, while trace candidates carry
 *   both `recordId` and `sourceId`; all retrieval L1 joins use `sourceId`.
 * - `laterFetchedRate`: numerator = observed usage sources whose earliest use is
 *   after an earlier dropped candidate; denominator = all observed usage sources.
 *   This measures "of what the agent eventually needed, how much had been
 *   seen-and-dropped earlier" and is bounded by partial usage-signal coverage.
 * - `neverUsedRate`: numerator = selected sources with no usage signal;
 *   denominator = selected sources. This is an upper bound on waste because a
 *   source can be used without emitting retrieval usage telemetry.
 * - `hintHitRate`: numerator = selected skill hint refs with helped skill usage;
 *   denominator = selected skill hint refs. Matching uses core skill slug
 *   normalization and helped usage must have `lastUsedAt` inside the trace window.
 * - `badHintRate`: numerator = selected skill hint refs with misled/stale skill
 *   usage; denominator = selected skill hint refs. This catches mixed history where
 *   a hint can be both helped and bad, so `hintHitRate` alone would be too weak.
 * - `recallOfRegretRate`: numerator = failed receipts where a dropped memory
 *   candidate existed before the failure and was never selected before it;
 *   denominator = failed receipts. v1 is candidate-set only and does not
 *   lexically match the memory candidate to the failure cause.
 * - Empty denominators return no data (`undefined`) and the corresponding count
 *   denominator remains 0, so absence can never masquerade as a perfect rate.
 */
export function computeL1Metrics(bundle: BenchSessionBundle): BenchL1Metrics {
  const ranks = retrievalTraces(bundle.traces);
  const skillHints = skillHintTraces(bundle.traces);
  const dropped = earliestDroppedBySource(ranks);
  const selected = selectedSources(ranks);
  const used = usageSources(bundle.retrievalUsage);

  const laterFetched = new Set<string>();
  for (const usage of bundle.retrievalUsage) {
    const droppedAt = dropped.get(usage.sourceId);
    if (droppedAt !== undefined && timeMs(usage.lastUsedAt) > droppedAt) laterFetched.add(usage.sourceId);
  }

  const neverUsed = new Set([...selected].filter((sourceId) => !used.has(sourceId)));

  const hinted = hintedSkillSlugs(skillHints);
  const window = sessionWindow(bundle.traces);
  const helped = helpedSkillSlugs(bundle.skillUsage, window);
  const bad = badSkillSlugs(bundle.skillUsage, window);
  const helpedHints = new Set([...hinted].filter((slug) => helped.has(slug)));
  const badHints = new Set([...hinted].filter((slug) => bad.has(slug)));

  const failures = bundle.receipts.filter(isFailureReceipt);
  let regrets = 0;
  for (const receipt of failures) {
    const failureAt = timeMs(receipt.completedAt ?? receipt.startedAt);
    const surfaced = surfacedSourcesAtOrBefore(ranks, failureAt);
    const droppedMemory = memoryDroppedSourcesBefore(ranks, failureAt);
    if ([...droppedMemory].some((sourceId) => !surfaced.has(sourceId))) regrets += 1;
  }

  const antiPatternCandidates = uniqueAntiPatternCandidates(ranks);
  const counts = {
    laterFetchedNumerator: laterFetched.size,
    laterFetchedDenominator: used.size,
    neverUsedNumerator: neverUsed.size,
    neverUsedDenominator: selected.size,
    hintHitNumerator: helpedHints.size,
    hintHitDenominator: hinted.size,
    badHintNumerator: badHints.size,
    badHintDenominator: hinted.size,
    recallOfRegretNumerator: regrets,
    recallOfRegretDenominator: failures.length
  };

  return {
    laterFetchedRate: rate(counts.laterFetchedNumerator, counts.laterFetchedDenominator),
    neverUsedRate: rate(counts.neverUsedNumerator, counts.neverUsedDenominator),
    hintHitRate: rate(counts.hintHitNumerator, counts.hintHitDenominator),
    badHintRate: rate(counts.badHintNumerator, counts.badHintDenominator),
    recallOfRegretRate: rate(counts.recallOfRegretNumerator, counts.recallOfRegretDenominator),
    counts,
    signalCoverage: {
      usageSignals: bundle.retrievalUsage.length,
      skillSignals: bundle.skillUsage.length,
      failureSignals: failures.length,
      antiPatternCandidates: antiPatternCandidates.size
    }
  };
}
