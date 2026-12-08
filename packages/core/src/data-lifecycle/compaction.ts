import { verifySkillForgeAggregateWatermark } from "../skill-forge/provenance.js";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { sha256 } from "../receipt.js";
import {
  latencyTimestampOrderKey,
  latencyTimestampUtcMilliseconds,
  parseLatencyTimestamp
} from "../latency/timestamp.js";
import type { LatencySpanRecord } from "../latency/types.js";
import type {
  EncryptedPayload,
  SkillForgeCluster,
  SkillForgeObservation,
  UUID
} from "../types.js";

export type BenchRollupResolution = "hour" | "day";

/**
 * Rows one materialized rollup group costs in `metric_snapshots`.
 *
 * `apply_frozen_bench_telemetry_compaction` fans every rollup group out across eight metric
 * keys (count, estimated_volume, error_rate, p50/p95/p99/min/max). `metric_snapshots` is
 * append-only with update/delete/truncate guards, so those rows can never be reclaimed:
 * emitting a rollup for a group smaller than its own row cost is a permanent NET ROW INCREASE
 * dressed up as compaction. There is no `bench_latency_rollups` table — this is the real cost.
 */
export const BENCH_ROLLUP_METRIC_ROWS_PER_GROUP = 8;

/** Raw error spans kept per cohort so failures stay inspectable after their cohort compacts. */
export const BENCH_ERROR_SAMPLE_PER_COHORT = 5;

/** Domain separator for the cross-runtime semantic source hash described below. */
export const BENCH_ROLLUP_SOURCE_HASH_VERSION = "serai-bench-rollup-source-v1";

export interface BenchLatencyRollup {
  id: string;
  resolution: BenchRollupResolution;
  workspaceId: UUID;
  projectId?: UUID;
  bucketStart: string;
  bucketEnd: string;
  surface?: string;
  /**
   * The decision grain: the same span-kind bucket `metric-snapshots.ts` reports
   * `latency.<spanKind>_ms_p50/p95` under. Raw `unitName`, `tool`, and `experiment` are
   * deliberately NOT part of the key — they are what made the old 8-key grouping preserve
   * nearly the cardinality it claimed to collapse.
   */
  spanKind: string;
  count: number;
  estimatedVolume: number;
  errorCount: number;
  errorRate: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  minMs: number;
  maxMs: number;
  sourceSpanIds: UUID[];
  sourceHash: string;
  pinnedSpanIds: UUID[];
  /** Metric rows this rollup will materialize. Always {@link BENCH_ROLLUP_METRIC_ROWS_PER_GROUP}. */
  rowCost: number;
}

export interface BenchCompactionPlan {
  cutoff: string;
  rawCandidateIds: UUID[];
  pinnedIds: UUID[];
  blockedIds: UUID[];
  rollupIds: string[];
  sourceHash: string;
  /** Bounded raw error spans deliberately retained: not deletable, not a coverage failure. */
  errorSampleIds: UUID[];
  /** Metric rows the emitted rollups will write: `rollupIds.length * 8`. */
  rollupRowCost: number;
  /** Raw rows this plan retires: `rawCandidateIds.length`. */
  retiredRowCount: number;
  /** `rollupRowCost - retiredRowCount`. MUST stay negative whenever any rollup is emitted. */
  netRowDelta: number;
  /** Cohorts whose rollups would cost more rows than they retire; nothing was emitted for them. */
  subCostCohorts: number;
  /** Spans left raw because their cohort could not pay for a rollup. Visible, never silent. */
  subCostSpanIds: UUID[];
  /** Cohorts blocked by non-finite metric inputs or estimated-volume overflow. */
  invalidCohorts: number;
  /** Every span in an invalid cohort. The whole cohort stays raw, not only the malformed row. */
  invalidSpanIds: UUID[];
  /** Set only if the whole plan was refused because it would have increased net rows. */
  refusedForNetRowIncrease?: true;
}

export interface BenchRollupCohortCost {
  workspaceId: UUID;
  projectId?: UUID;
  /** UTC day bucket the cohort belongs to; a cohort owns exactly one daily rollup. */
  dayStart: string;
  surface?: string;
  spanKind: string;
  spanCount: number;
  /** Distinct hourly buckets inside the day, i.e. how many hourly rollups the cohort owns. */
  hourBucketCount: number;
  /** Raw rows the cohort would actually retire (its spans minus the retained error samples). */
  retiredRowCount: number;
  /** `(hourBucketCount + 1) * 8` — every rollup row the cohort would write. */
  rollupRowCost: number;
  /** True only when the cohort retires strictly more raw rows than the rollups it writes. */
  paysForItself: boolean;
  spanIds: UUID[];
  errorSampleIds: UUID[];
  /** Invalid metric rows, or all cohort rows when their combined estimated volume overflows. */
  invalidMetricInputIds: UUID[];
}

function percentile(sorted: number[], percentileValue: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.max(0, Math.ceil(percentileValue * sorted.length) - 1);
  return sorted[Math.min(index, sorted.length - 1)] ?? 0;
}

function round(value: number): number {
  return Number(value.toFixed(4));
}

function estimatedSpanVolume(span: LatencySpanRecord): number {
  return span.sampleRate > 0 && span.sampleRate <= 1 ? 1 / span.sampleRate : 1;
}

function canonicalFrame(bytes: Buffer | undefined): Buffer {
  const length = Buffer.alloc(4);
  if (bytes === undefined) {
    length.writeInt32BE(-1);
    return length;
  }
  length.writeInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function canonicalText(value: string | undefined): Buffer {
  return canonicalFrame(value === undefined ? undefined : Buffer.from(value, "utf8"));
}

function canonicalFloat64(value: number): Buffer {
  const bits = Buffer.alloc(8);
  bits.writeDoubleBE(value);
  return canonicalFrame(bits);
}

function canonicalTimestamp(at: string): string {
  return latencyTimestampUtcMilliseconds(at);
}

/**
 * Canonical semantic-content hash shared with PostgreSQL rollup materialization.
 *
 * The payload begins with {@link BENCH_ROLLUP_SOURCE_HASH_VERSION}. Every row is encoded from
 * the source identity plus every raw field consulted by grouping or metric calculation: id,
 * UTC-millisecond timestamp, workspace/project, surface, unit kind/name and derived span kind,
 * duration, status, and sample rate. Text fields are UTF-8 with signed 32-bit big-endian byte
 * lengths (`-1` means null); finite doubles are their exact big-endian IEEE-754 bytes. Canonical
 * rows are sorted by lowercase UUID id (with row bytes as a defensive duplicate-id tie-break),
 * then each row is length-prefixed before SHA-256, making permutations, delimiters, Unicode,
 * null/empty strings, and signed zero unambiguous across runtimes.
 *
 * Metadata/tool/experiment and database `created_at` are intentionally excluded: they do not
 * affect the coarse rollup output. PostgreSQL's separate plan/apply coverage hash remains
 * stronger and continues to bind those fields plus `created_at` for stale-plan protection.
 */
export function benchRollupSemanticSourceHash(spans: readonly LatencySpanRecord[]): string {
  const canonicalRows = spans.map((span): { id: string; row: Buffer } => {
    if (!Number.isFinite(span.durationMs) || !Number.isFinite(span.sampleRate)) {
      throw new Error(`Bench latency span ${span.id} has a non-finite rollup metric input.`);
    }
    const id = span.id.toLowerCase();
    return {
      id,
      row: Buffer.concat([
        canonicalText(id),
        canonicalText(canonicalTimestamp(span.at)),
        canonicalText(span.workspaceId.toLowerCase()),
        canonicalText(span.projectId?.toLowerCase()),
        canonicalText(span.surface),
        canonicalText(span.unitKind),
        canonicalText(span.unitName),
        canonicalText(latencySpanKind(span.unitKind, span.unitName)),
        canonicalFloat64(span.durationMs),
        canonicalText(span.status),
        canonicalFloat64(span.sampleRate)
      ])
    };
  }).sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : Buffer.compare(left.row, right.row));
  const payload: Buffer[] = [Buffer.from(BENCH_ROLLUP_SOURCE_HASH_VERSION, "utf8")];
  for (const { row } of canonicalRows) payload.push(canonicalFrame(row));
  return createHash("sha256").update(Buffer.concat(payload)).digest("hex");
}

function bucketBounds(at: string, resolution: BenchRollupResolution): { start: string; end: string } {
  const parsed = parseLatencyTimestamp(at);
  const date = new Date(parsed.epochMilliseconds);
  if (resolution === "hour") {
    date.setUTCMinutes(0, 0, 0);
    const start = date.toISOString();
    return { start, end: new Date(date.getTime() + 3_600_000).toISOString() };
  }
  date.setUTCHours(0, 0, 0, 0);
  const start = date.toISOString();
  return { start, end: new Date(date.getTime() + 86_400_000).toISOString() };
}

export function latencySpanIsPinned(span: LatencySpanRecord): boolean {
  return span.metadata?.pinned === true ||
    span.metadata?.releaseEvidence === true ||
    span.metadata?.retentionClass === "release-evidence";
}

/**
 * Coarse span-kind bucket used as the rollup grain.
 *
 * This must stay byte-identical to the private classifier in `metric-snapshots.ts`, which
 * derives `latency.<spanKind>_ms_p50/p95` — rolling up at a different grain than the metric
 * that consumes it produces history nobody can answer a question with. That file is owned
 * elsewhere, so the contract is pinned by a parity test rather than a shared import.
 */
export function latencySpanKind(unitKind: string, unitName: string): string {
  if (unitName === "hook.SessionStart" || unitName === "cli.session-start") return "session_start";
  if (unitKind === "hook" || unitName.startsWith("hook.")) return "hook";
  return unitKind.replaceAll("-", "_");
}

function rollupGroupKey(span: LatencySpanRecord, bucketStart: string): string {
  return [
    span.workspaceId,
    span.projectId ?? "",
    bucketStart,
    span.surface ?? "",
    latencySpanKind(span.unitKind, span.unitName)
  ].join("\0");
}

/**
 * Bounded raw error sample for one cohort: the most recent {@link BENCH_ERROR_SAMPLE_PER_COHORT}
 * error spans, chosen deterministically so every caller (janitor, planner, reconciler) selects
 * the same ids from the same snapshot.
 */
function errorSampleIdsFor(spans: readonly LatencySpanRecord[]): UUID[] {
  return spans
    .filter((span) => span.status === "error")
    .map((span) => ({ span, orderKey: latencyTimestampOrderKey(span.at) }))
    .sort((left, right) =>
      left.orderKey > right.orderKey
        ? -1
        : left.orderKey < right.orderKey
          ? 1
          : left.span.id.localeCompare(right.span.id))
    .slice(0, BENCH_ERROR_SAMPLE_PER_COHORT)
    .map(({ span }) => span.id)
    .sort();
}

function assertBenchSpanTimestamps(spans: readonly LatencySpanRecord[]): void {
  for (const span of spans) latencyTimestampOrderKey(span.at);
}

/**
 * Cost model for compaction, evaluated per day cohort.
 *
 * A cohort is one (workspace, project, UTC day, surface, spanKind) tuple. It owns exactly one
 * daily rollup plus one hourly rollup per distinct hour it touched, so its full row cost is
 * `(hourBucketCount + 1) * 8`. Per-group guards do not compose here — a day with N busy hours
 * costs `8N + 8` rows, so a per-group "at least 8 spans" bar can still lose money overall.
 * The cohort is the smallest unit whose cost is self-contained, so it is the unit of the guard.
 */
export function benchRollupCohortCosts(spans: readonly LatencySpanRecord[]): BenchRollupCohortCost[] {
  assertBenchSpanTimestamps(spans);
  const cohorts = new Map<string, { spans: LatencySpanRecord[]; hours: Set<string> }>();
  for (const span of spans) {
    const dayStart = bucketBounds(span.at, "day").start;
    const key = rollupGroupKey(span, dayStart);
    const cohort = cohorts.get(key) ?? { spans: [], hours: new Set<string>() };
    cohort.spans.push(span);
    cohort.hours.add(bucketBounds(span.at, "hour").start);
    cohorts.set(key, cohort);
  }
  return [...cohorts.values()]
    .map((cohort): BenchRollupCohortCost => {
      const first = cohort.spans[0]!;
      const errorSampleIds = errorSampleIdsFor(cohort.spans);
      let invalidMetricInputIds = cohort.spans
        .filter((span) => !Number.isFinite(span.durationMs) || !Number.isFinite(span.sampleRate) ||
          !Number.isFinite(estimatedSpanVolume(span)))
        .map((span) => span.id)
        .sort();
      // Finite reciprocals can still overflow when summed. Check the daily cohort in the
      // same order as the rollup; refuse both resolutions and retain every raw evidence row.
      if (invalidMetricInputIds.length === 0) {
        const ordered = [...cohort.spans].sort((left, right) =>
          left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
        const estimatedVolume = ordered.reduce((sum, span) => sum + estimatedSpanVolume(span), 0);
        if (!Number.isFinite(estimatedVolume)) {
          invalidMetricInputIds = ordered.map((span) => span.id);
        }
      }
      const retiredRowCount = cohort.spans.length - errorSampleIds.length;
      const rollupRowCost = (cohort.hours.size + 1) * BENCH_ROLLUP_METRIC_ROWS_PER_GROUP;
      return {
        workspaceId: first.workspaceId,
        ...(first.projectId ? { projectId: first.projectId } : {}),
        dayStart: bucketBounds(first.at, "day").start,
        ...(first.surface ? { surface: first.surface } : {}),
        spanKind: latencySpanKind(first.unitKind, first.unitName),
        spanCount: cohort.spans.length,
        hourBucketCount: cohort.hours.size,
        retiredRowCount,
        rollupRowCost,
        paysForItself: invalidMetricInputIds.length === 0 && rollupRowCost < retiredRowCount,
        spanIds: cohort.spans.map((span) => span.id).sort(),
        errorSampleIds,
        invalidMetricInputIds
      };
    })
    .sort((left, right) =>
      left.dayStart.localeCompare(right.dayStart) ||
      left.spanKind.localeCompare(right.spanKind) ||
      (left.surface ?? "").localeCompare(right.surface ?? ""));
}

/**
 * Build the rollups for one resolution.
 *
 * Only spans belonging to a cohort that pays for itself produce rollups. A cohort below cost
 * emits nothing at all: no rollup is better than a "compaction" that permanently adds rows to
 * an append-only table. Both resolutions are derived from the same cohort verdict, so hourly
 * and daily rollups can never disagree about which spans were summarised.
 */
export function buildBenchLatencyRollups(
  spans: readonly LatencySpanRecord[],
  resolution: BenchRollupResolution
): BenchLatencyRollup[] {
  return buildBenchLatencyRollupsFromCohorts(spans, resolution, benchRollupCohortCosts(spans));
}

function buildBenchLatencyRollupsFromCohorts(
  spans: readonly LatencySpanRecord[],
  resolution: BenchRollupResolution,
  cohorts: readonly BenchRollupCohortCost[]
): BenchLatencyRollup[] {
  const payingSpanIds = new Set<UUID>(
    cohorts
      .filter((cohort) => cohort.paysForItself)
      .flatMap((cohort) => cohort.spanIds)
  );
  const groups = new Map<string, LatencySpanRecord[]>();
  for (const span of spans) {
    if (!payingSpanIds.has(span.id)) continue;
    const bounds = bucketBounds(span.at, resolution);
    const key = rollupGroupKey(span, bounds.start);
    const group = groups.get(key) ?? [];
    group.push(span);
    groups.set(key, group);
  }
  return [...groups.values()]
    .map((group): BenchLatencyRollup => {
      const first = group[0]!;
      const bounds = bucketBounds(first.at, resolution);
      const spansById = [...group].sort((left, right) =>
        left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
      const sourceSpanIds = spansById.map((span) => span.id);
      const durations = group.map((span) => span.durationMs).sort((left, right) => left - right);
      const errorCount = group.filter((span) => span.status === "error").length;
      const identity = {
        resolution,
        workspaceId: first.workspaceId,
        projectId: first.projectId,
        bucketStart: bounds.start,
        surface: first.surface,
        spanKind: latencySpanKind(first.unitKind, first.unitName)
      };
      return {
        id: `bench-rollup:${sha256(identity).slice(0, 32)}`,
        ...identity,
        bucketEnd: bounds.end,
        count: group.length,
        estimatedVolume: round(spansById.reduce((sum, span) =>
          sum + estimatedSpanVolume(span), 0)),
        errorCount,
        errorRate: round(errorCount / group.length),
        p50Ms: round(percentile(durations, 0.5)),
        p95Ms: round(percentile(durations, 0.95)),
        p99Ms: round(percentile(durations, 0.99)),
        minMs: round(durations[0] ?? 0),
        maxMs: round(durations.at(-1) ?? 0),
        sourceSpanIds,
        sourceHash: benchRollupSemanticSourceHash(spansById),
        pinnedSpanIds: group.filter(latencySpanIsPinned).map((span) => span.id).sort(),
        rowCost: BENCH_ROLLUP_METRIC_ROWS_PER_GROUP
      };
    })
    .sort((left, right) => left.bucketStart.localeCompare(right.bucketStart) || left.id.localeCompare(right.id));
}

export function benchLatencyRollupReconciles(
  rollup: BenchLatencyRollup,
  spans: readonly LatencySpanRecord[]
): boolean {
  const expected = buildBenchLatencyRollups(spans, rollup.resolution)
    .find((candidate) => candidate.id === rollup.id);
  return Boolean(expected && sha256(expected) === sha256(rollup));
}

export function planBenchTelemetryCompaction(input: {
  spans: readonly LatencySpanRecord[];
  rollups: readonly BenchLatencyRollup[];
  cutoff: string;
}): BenchCompactionPlan {
  let cutoffOrderKey: bigint;
  try {
    cutoffOrderKey = latencyTimestampOrderKey(input.cutoff);
  } catch {
    throw new Error("Bench compaction cutoff must be an ISO timestamp.");
  }
  const seenSpanIds = new Set<UUID>();
  for (const span of input.spans) {
    if (seenSpanIds.has(span.id)) throw new Error("Bench compaction requires unique source span ids.");
    seenSpanIds.add(span.id);
  }
  const spansWithOrderKeys = input.spans.map((span) => ({
    span,
    orderKey: latencyTimestampOrderKey(span.at)
  }));

  // A rollup is deletion evidence only when it reconciles with the complete eligible
  // bucket at this frozen cutoff. Rebuilding the expected groups from the immutable
  // source snapshot rejects partial-bucket rollups and rollups that include pinned
  // evidence; both would otherwise appear internally consistent when checked only
  // against their self-declared source ids.
  const eligibleSpans = spansWithOrderKeys
    .filter(({ span, orderKey }) => orderKey < cutoffOrderKey && !latencySpanIsPinned(span))
    .map(({ span }) => span);
  const cohorts = benchRollupCohortCosts(eligibleSpans);
  const expectedRollups = new Map(
    (["hour", "day"] as const)
      .flatMap((resolution) => buildBenchLatencyRollupsFromCohorts(eligibleSpans, resolution, cohorts))
      .map((rollup) => [rollup.id, rollup] as const)
  );
  const suppliedMatchingRollupIds = new Set<string>();
  for (const rollup of input.rollups) {
    const expected = expectedRollups.get(rollup.id);
    if (expected && sha256(expected) === sha256(rollup)) suppliedMatchingRollupIds.add(rollup.id);
  }

  // Cohort completeness, not per-span coverage. A span whose hour bucket was rolled up while a
  // sibling hour in the same cohort was not would let a caller retire ten rows in exchange for
  // four rollup groups (32 metric rows) even though the cohort as a whole pays for itself.
  // Coverage is therefore all-or-nothing per cohort, which also subsumes the older
  // "needs both an hourly and a daily rollup" rule.
  // Index each rollup once at its owning day cohort. Searching every rollup's source ids for
  // every cohort makes high-cardinality planning quadratic in the number of raw spans.
  // A rollup already carries the full decision grain, so this join needs no source-id scan.
  const rollupIdsByCohort = new Map<string, string[]>();
  for (const rollup of expectedRollups.values()) {
    const key = [
      rollup.workspaceId,
      rollup.projectId ?? "",
      bucketBounds(rollup.bucketStart, "day").start,
      rollup.surface ?? "",
      rollup.spanKind
    ].join("\0");
    const ids = rollupIdsByCohort.get(key) ?? [];
    ids.push(rollup.id);
    rollupIdsByCohort.set(key, ids);
  }
  const expectedIdsByCohortSpan = new Map<UUID, string[]>();
  const errorSampleIdSet = new Set<UUID>();
  const subCostSpanIds: UUID[] = [];
  const invalidSpanIds: UUID[] = [];
  let subCostCohorts = 0;
  let invalidCohorts = 0;
  for (const cohort of cohorts) {
    if (cohort.invalidMetricInputIds.length > 0) {
      invalidCohorts += 1;
      invalidSpanIds.push(...cohort.spanIds);
      continue;
    }
    if (!cohort.paysForItself) {
      subCostCohorts += 1;
      subCostSpanIds.push(...cohort.spanIds);
      continue;
    }
    for (const id of cohort.errorSampleIds) errorSampleIdSet.add(id);
    const cohortKey = [
      cohort.workspaceId,
      cohort.projectId ?? "",
      cohort.dayStart,
      cohort.surface ?? "",
      cohort.spanKind
    ].join("\0");
    const cohortRollupIds = (rollupIdsByCohort.get(cohortKey) ?? []).sort();
    for (const id of cohort.spanIds) expectedIdsByCohortSpan.set(id, cohortRollupIds);
  }
  const subCostSpanIdSet = new Set(subCostSpanIds);
  const invalidSpanIdSet = new Set(invalidSpanIds);

  const rawCandidateIds: UUID[] = [];
  const pinnedIds: UUID[] = [];
  const blockedIds: UUID[] = [];
  const errorSampleIds: UUID[] = [];
  const rollupIds = new Set<string>();
  for (const { span, orderKey } of spansWithOrderKeys) {
    if (orderKey >= cutoffOrderKey) continue;
    if (latencySpanIsPinned(span)) {
      pinnedIds.push(span.id);
      continue;
    }
    if (invalidSpanIdSet.has(span.id)) {
      blockedIds.push(span.id);
      continue;
    }
    if (errorSampleIdSet.has(span.id)) {
      errorSampleIds.push(span.id);
      continue;
    }
    const cohortRollupIds = expectedIdsByCohortSpan.get(span.id);
    if (
      subCostSpanIdSet.has(span.id) ||
      !cohortRollupIds ||
      cohortRollupIds.length === 0 ||
      !cohortRollupIds.every((id) => suppliedMatchingRollupIds.has(id))
    ) {
      blockedIds.push(span.id);
      continue;
    }
    rawCandidateIds.push(span.id);
    for (const id of cohortRollupIds) rollupIds.add(id);
  }
  rawCandidateIds.sort();
  pinnedIds.sort();
  blockedIds.sort();
  errorSampleIds.sort();
  subCostSpanIds.sort();
  invalidSpanIds.sort();

  const rollupRowCost = rollupIds.size * BENCH_ROLLUP_METRIC_ROWS_PER_GROUP;
  const netRowDelta = rollupRowCost - rawCandidateIds.length;
  // Backstop: the cohort guard already makes this unreachable, but a plan that would grow the
  // database is refused outright rather than shipped as "compaction".
  if (rollupIds.size > 0 && netRowDelta >= 0) {
    const refusedIds = [...rawCandidateIds, ...blockedIds].sort();
    return {
      cutoff: input.cutoff,
      rawCandidateIds: [],
      pinnedIds,
      blockedIds: refusedIds,
      rollupIds: [],
      sourceHash: sha256([]),
      errorSampleIds,
      rollupRowCost: 0,
      retiredRowCount: 0,
      netRowDelta: 0,
      subCostCohorts: subCostCohorts + 1,
      subCostSpanIds: refusedIds,
      invalidCohorts,
      invalidSpanIds,
      refusedForNetRowIncrease: true
    };
  }
  return {
    cutoff: input.cutoff,
    rawCandidateIds,
    pinnedIds,
    blockedIds,
    rollupIds: [...rollupIds].sort(),
    sourceHash: sha256(rawCandidateIds),
    errorSampleIds,
    rollupRowCost,
    retiredRowCount: rawCandidateIds.length,
    netRowDelta,
    subCostCohorts,
    subCostSpanIds,
    invalidCohorts,
    invalidSpanIds
  };
}

export {
  skillForgeAggregateWatermark,
  stampSkillForgeAggregateProvenance,
  type SkillForgeAggregateWatermark
} from "../skill-forge/provenance.js";

export function skillForgeClusterCoversObservations(
  cluster: SkillForgeCluster,
  observations: readonly SkillForgeObservation[]
): boolean {
  const ids = new Set(cluster.observationIds);
  const selected = observations.filter((observation) => ids.has(observation.id));
  return ids.size === cluster.observationIds.length &&
    selected.length === cluster.observationIds.length &&
    verifySkillForgeAggregateWatermark(cluster.metadata?.aggregateWatermark, selected);
}

export function planSkillForgeObservationEviction(input: {
  observations: readonly SkillForgeObservation[];
  clusters: readonly SkillForgeCluster[];
  cutoff: string;
}): { candidateIds: UUID[]; blockedIds: UUID[]; coverageHash: string } {
  const cutoffMs = Date.parse(input.cutoff);
  if (!Number.isFinite(cutoffMs)) throw new Error("Skill Forge eviction cutoff must be an ISO timestamp.");
  const candidateIds: UUID[] = [];
  const blockedIds: UUID[] = [];
  const coveredIds = new Set<UUID>();
  for (const cluster of input.clusters) {
    if (skillForgeClusterCoversObservations(cluster, input.observations)) {
      for (const id of cluster.observationIds) coveredIds.add(id);
    }
  }
  for (const observation of input.observations.filter((item) => Date.parse(item.createdAt) < cutoffMs)) {
    (coveredIds.has(observation.id) ? candidateIds : blockedIds).push(observation.id);
  }
  candidateIds.sort();
  blockedIds.sort();
  return { candidateIds, blockedIds, coverageHash: sha256(candidateIds) };
}

export type EmbeddingGenerationStatus = "current" | "rollback" | "superseded";

export interface EmbeddingGeneration {
  id: string;
  workspaceId: UUID;
  projectId?: UUID;
  sourceKind: string;
  provider: string;
  model: string;
  dimensions: number;
  inputVersion: string;
  generation: number;
  status: EmbeddingGenerationStatus;
  sourceHashes: string[];
  vectorCount: number;
  coverageVerified: boolean;
  rebuildVerified: boolean;
  createdAt: string;
}

export function embeddingSpaceGenerationId(input: {
  provider: string;
  model: string;
  dimensions: number;
  inputVersion: string;
}): string {
  return `embedding-generation:${sha256(input).slice(0, 24)}`;
}

export function planEmbeddingGenerationGc(
  generations: readonly EmbeddingGeneration[],
  heldGenerationIds: ReadonlySet<string> = new Set()
): { retainIds: string[]; candidateIds: string[]; blockedIds: string[] } {
  const groups = new Map<string, EmbeddingGeneration[]>();
  for (const generation of generations) {
    const key = [
      generation.workspaceId,
      generation.projectId ?? "",
      generation.sourceKind,
      generation.provider,
      generation.model,
      generation.dimensions,
      generation.inputVersion
    ].join("\0");
    const group = groups.get(key) ?? [];
    group.push(generation);
    groups.set(key, group);
  }
  const retainIds = new Set<string>();
  const candidateIds: string[] = [];
  const blockedIds: string[] = [];
  for (const group of groups.values()) {
    const ordered = [...group].sort((left, right) => right.generation - left.generation);
    const current = ordered.find((item) => item.status === "current") ?? ordered[0];
    const rollback = ordered.find((item) =>
      item.id !== current?.id && item.status === "rollback"
    ) ?? ordered.find((item) => item.id !== current?.id);
    if (current) retainIds.add(current.id);
    if (rollback) retainIds.add(rollback.id);
    for (const generation of ordered) {
      if (retainIds.has(generation.id)) continue;
      if (
        heldGenerationIds.has(generation.id) ||
        !generation.coverageVerified ||
        !generation.rebuildVerified
      ) blockedIds.push(generation.id);
      else candidateIds.push(generation.id);
    }
  }
  return {
    retainIds: [...retainIds].sort(),
    candidateIds: candidateIds.sort(),
    blockedIds: blockedIds.sort()
  };
}

export {
  classifyEncryptedPayloadLifecycle,
  encryptedPayloadExpiryAt,
  type EncryptedPayloadLifecyclePolicy,
  type EncryptedPayloadProducer
} from "../encrypted-payload-expiry.js";

export function encryptedPayloadSafeEnvelope(payload: EncryptedPayload): Record<string, unknown> {
  return {
    payloadId: payload.id,
    workspaceId: payload.workspaceId,
    projectId: payload.projectId,
    resourceType: payload.resourceType,
    resourceId: payload.resourceId,
    sensitivity: payload.sensitivity,
    keyId: payload.keyId,
    contentHash: payload.contentHash,
    createdAt: payload.createdAt,
    expiresAt: payload.expiresAt
  };
}
