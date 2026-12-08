/**
 * Pure translation of a governed database cost snapshot into `lifecycle.entry.*` metric records.
 *
 * `Q10_RELATIONS_P25` / `Q10_RELATIONS_P10` are reachable ONLY through the governed host-command
 * ticket path (`db-cost-snapshot-v1` in `../host-commands.ts`, executed by
 * `executeHostCommandTicketV0`, transported by `scripts/db-q.mjs` against the Supabase Management
 * API with `read_only: true`). `packages/core` is a passive library and never performs host I/O,
 * so the host caller fetches the rows and hands them here: pure in, pure out, no network, no store.
 *
 * The point of this module is that lifecycle health stops depending only on "a plan receipt
 * exists" and starts depending on the STORAGE OUTCOME. Two rules keep it honest:
 *
 *  1. One record per RELATION per snapshot, never per tenant. Tenant-dimensioned storage series
 *     are the high-cardinality problem this work exists to remove.
 *  2. A value that could not be measured is SKIPPED with a reason, never written as 0. A
 *     fabricated zero is how a growth alarm goes quiet.
 */
import { dataLifecycleRegistry } from "./registry.js";
import type {
  MetricSnapshotDims,
  MetricSnapshotInput,
  MetricSnapshotSource,
  SkippedMetricSnapshot
} from "../metric-snapshots.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DAILY_PERIOD_DAYS = 1;
const SEVEN_DAY_PERIOD_DAYS = 7;

/**
 * Default seven-day storage growth budget for a lifecycle-classified relation, in percent.
 *
 * A relation whose reclaim actually runs is roughly flat week over week. 5% per seven days
 * (~0.7%/day) leaves room for genuine product growth while still catching the unbounded
 * accumulation this projection exists to surface — the observed ~19-34 MB/day against a
 * sub-gigabyte database is several multiples of it.
 */
export const LIFECYCLE_DEFAULT_SEVEN_DAY_GROWTH_BUDGET_PCT = 5;

/** How far a baseline sample may sit from the nominal mark, as a fraction of the period. */
export const LIFECYCLE_COST_SNAPSHOT_BASELINE_TOLERANCE_FRACTION = 0.25;

/** Metric keys this module can emit. Callers use it to scope a read-back of prior samples. */
export const LIFECYCLE_COST_SNAPSHOT_METRIC_KEYS: readonly string[] = Object.freeze([
  "lifecycle.entry.rows",
  "lifecycle.entry.logical_bytes",
  "lifecycle.entry.daily_growth_pct",
  "lifecycle.entry.seven_day_growth_pct",
  "lifecycle.entry.growth_budget_pct",
  "lifecycle.entry.growth_headroom_pct"
]);

/** The `lifecycle.entry.logical_bytes` series is the baseline the growth derivatives read back. */
export const LIFECYCLE_LOGICAL_BYTES_METRIC_KEY = "lifecycle.entry.logical_bytes";

/**
 * One `Q10_RELATIONS_*` result row. Typed as `unknown` per column on purpose: the rows arrive as
 * raw JSON from the Management API, where a Postgres `bigint` may be serialised as a number or a
 * string, and a missing left join produces `null`. Coercion happens here, once.
 */
export interface LifecycleRelationCostRow {
  readonly [column: string]: unknown;
}

/** A previously recorded `lifecycle.entry.logical_bytes` observation for one relation. */
export interface LifecycleCostSnapshotPriorSample {
  registryId: string;
  logicalBytes: number;
  recordedAt: string;
}

export interface BuildLifecycleCostSnapshotOptions {
  /** `Q10_RELATIONS_*` rows, already fetched through the governed host-command path. */
  rows: readonly LifecycleRelationCostRow[];
  /** Observation clock, ISO. Every emitted record is stamped with it. */
  capturedAt: string;
  /** Prior `lifecycle.entry.logical_bytes` observations that back the growth derivatives. */
  priorSamples?: readonly LifecycleCostSnapshotPriorSample[];
  /** Seven-day growth budget, percent, for relations without an explicit override. */
  growthBudgetPct?: number;
  /** Per-relation seven-day growth budget overrides, keyed by `table:<name>`. */
  growthBudgetPctByRegistryId?: Readonly<Record<string, number>>;
  /** Registry ids treated as classified. Defaults to the checked-in durable-table registry. */
  registryIds?: ReadonlySet<string>;
  baselineToleranceFraction?: number;
  source?: MetricSnapshotSource;
  runRef?: string;
}

/** Per-relation view of one snapshot, in the same units the metric records carry. */
export interface LifecycleCostSnapshotRelation {
  registryId: string;
  relation: string;
  /** Whether the checked-in lifecycle registry classifies this live relation. */
  registered: boolean;
  rows?: number;
  logicalBytes?: number;
  dailyGrowthPct?: number;
  sevenDayGrowthPct?: number;
  growthBudgetPct?: number;
  growthHeadroomPct?: number;
}

export interface LifecycleCostSnapshotCoverage {
  /** Rows accepted from the snapshot, after de-duplication. */
  observedRows: number;
  /** Relations that produced at least one metric record. */
  observedRelations: number;
  /** `total_relation_count` reported by Postgres, or null when no row carried it. */
  totalRelations: number | null;
  /**
   * Whether every relation Postgres reported was present in the supplied pages. False means the
   * caller under-paged and no conclusion about total storage may be drawn from this snapshot.
   */
  complete: boolean;
}

export interface LifecycleCostSnapshotResult {
  capturedAt: string;
  rows: MetricSnapshotInput[];
  skipped: SkippedMetricSnapshot[];
  relations: LifecycleCostSnapshotRelation[];
  coverage: LifecycleCostSnapshotCoverage;
}

let cachedDurableRegistryIds: ReadonlySet<string> | undefined;

/** Registry ids for durable Supabase tables, i.e. the ids a live relation can bind to. */
export function lifecycleDurableRegistryIds(): ReadonlySet<string> {
  cachedDurableRegistryIds ??= new Set(
    dataLifecycleRegistry
      .filter((entry) => entry.storeKind === "supabase-table")
      .map((entry) => entry.id)
  );
  return cachedDurableRegistryIds;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "bigint") {
    const converted = Number(value);
    return Number.isFinite(converted) ? converted : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** `reltuples` is -1 when a relation has never been analysed; that is unknown, not zero. */
function nonNegative(value: number | undefined): number | undefined {
  return value === undefined || value < 0 ? undefined : value;
}

function text(value: unknown): string | undefined {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed ? trimmed : undefined;
}

function boolish(value: unknown): boolean {
  return value === true || value === "true" || value === "t" || value === 1;
}

function round(value: number, digits = 6): number {
  return Number(value.toFixed(digits));
}

type DerivativeOutcome =
  | { kind: "value"; value: number; baselineBytes: number; baselineAt: string; elapsedDays: number }
  | { kind: "skip"; reason: string };

function growthDerivative(input: {
  periodDays: number;
  currentBytes: number | undefined;
  samples: readonly LifecycleCostSnapshotPriorSample[];
  capturedAtMs: number;
  toleranceFraction: number;
}): DerivativeOutcome {
  if (input.currentBytes === undefined) {
    return { kind: "skip", reason: "logical_bytes was not observed in this cost snapshot" };
  }
  const periodMs = input.periodDays * DAY_MS;
  const targetMs = input.capturedAtMs - periodMs;
  const toleranceMs = periodMs * input.toleranceFraction;
  const toleranceHours = round(toleranceMs / (60 * 60 * 1000), 2);
  let bestMs: number | undefined;
  let bestBytes: number | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const sample of input.samples) {
    const sampleMs = Date.parse(sample.recordedAt);
    if (!Number.isFinite(sampleMs) || sampleMs >= input.capturedAtMs) continue;
    if (!Number.isFinite(sample.logicalBytes)) continue;
    const distance = Math.abs(sampleMs - targetMs);
    if (distance > toleranceMs) continue;
    if (distance < bestDistance) {
      bestDistance = distance;
      bestMs = sampleMs;
      bestBytes = sample.logicalBytes;
    }
  }
  if (bestMs === undefined || bestBytes === undefined) {
    return {
      kind: "skip",
      reason: `no logical_bytes baseline within ${toleranceHours}h of the ${input.periodDays}-day mark`
    };
  }
  if (bestBytes <= 0) {
    return { kind: "skip", reason: "the logical_bytes baseline is zero, so a growth ratio is undefined" };
  }
  const elapsedDays = (input.capturedAtMs - bestMs) / DAY_MS;
  if (elapsedDays <= 0) {
    return { kind: "skip", reason: "the logical_bytes baseline is not older than the snapshot" };
  }
  // Normalised to the nominal period so a 6.4-day gap is still comparable against a 7-day budget.
  const pct = ((input.currentBytes - bestBytes) / bestBytes) * 100 * (input.periodDays / elapsedDays);
  if (!Number.isFinite(pct)) {
    return { kind: "skip", reason: "the growth ratio is not finite" };
  }
  return {
    kind: "value",
    value: round(pct, 4),
    baselineBytes: bestBytes,
    baselineAt: new Date(bestMs).toISOString(),
    elapsedDays: round(elapsedDays, 4)
  };
}

/**
 * Translate one governed cost snapshot into `lifecycle.entry.*` metric records.
 *
 * Emits, per relation, with `dims: { registryId: "table:<name>" }`:
 *   - `lifecycle.entry.rows`                  (window `point`)
 *   - `lifecycle.entry.logical_bytes`         (window `point`)
 *   - `lifecycle.entry.daily_growth_pct`      (window `1d`, only with a usable baseline)
 *   - `lifecycle.entry.seven_day_growth_pct`  (window `7d`, only with a usable baseline)
 *   - `lifecycle.entry.growth_budget_pct`     (window `7d`, classified relations only)
 *   - `lifecycle.entry.growth_headroom_pct`   (window `7d`, budget minus observed growth)
 *
 * Relations the registry does not classify still emit `rows`/`logical_bytes` — that is exactly how
 * an unbound writer becomes visible to the health read model — but never a budget, because a
 * budget would assert a classification that does not exist.
 */
export function buildLifecycleCostSnapshotMetrics(
  options: BuildLifecycleCostSnapshotOptions
): LifecycleCostSnapshotResult {
  const capturedAtMs = Date.parse(options.capturedAt);
  if (!Number.isFinite(capturedAtMs)) {
    throw new Error(`Lifecycle cost snapshot capturedAt must be an ISO timestamp; got ${options.capturedAt}.`);
  }
  const capturedAt = new Date(capturedAtMs).toISOString();
  const defaultBudget = options.growthBudgetPct ?? LIFECYCLE_DEFAULT_SEVEN_DAY_GROWTH_BUDGET_PCT;
  if (!Number.isFinite(defaultBudget)) {
    throw new Error(`Lifecycle cost snapshot growthBudgetPct must be finite; got ${options.growthBudgetPct}.`);
  }
  const toleranceFraction = options.baselineToleranceFraction ??
    LIFECYCLE_COST_SNAPSHOT_BASELINE_TOLERANCE_FRACTION;
  if (!Number.isFinite(toleranceFraction) || toleranceFraction < 0) {
    throw new Error(
      `Lifecycle cost snapshot baselineToleranceFraction must be a non-negative number; got ${options.baselineToleranceFraction}.`
    );
  }
  const registryIds = options.registryIds ?? lifecycleDurableRegistryIds();
  const source = options.source ?? "projection";

  const samplesByRegistryId = new Map<string, LifecycleCostSnapshotPriorSample[]>();
  for (const sample of options.priorSamples ?? []) {
    const bucket = samplesByRegistryId.get(sample.registryId) ?? [];
    bucket.push(sample);
    samplesByRegistryId.set(sample.registryId, bucket);
  }

  const metricRows: MetricSnapshotInput[] = [];
  const skipped: SkippedMetricSnapshot[] = [];
  const relations: LifecycleCostSnapshotRelation[] = [];
  const seenRelations = new Set<string>();
  let totalRelations: number | null = null;
  let observedRows = 0;

  const add = (
    metricKey: string,
    value: number | undefined,
    dims: MetricSnapshotDims,
    window: string,
    reason: string
  ): void => {
    if (value === undefined || !Number.isFinite(value)) {
      skipped.push({ metricKey, dims, reason });
      return;
    }
    metricRows.push({
      metricKey,
      dims,
      value,
      window,
      source,
      runRef: options.runRef,
      recordedAt: capturedAt
    });
  };

  options.rows.forEach((row, index) => {
    const reportedTotal = nonNegative(finiteNumber(row.total_relation_count));
    if (reportedTotal !== undefined) {
      totalRelations = Math.max(totalRelations ?? 0, Math.trunc(reportedTotal));
    }
    const relation = text(row.relation_name);
    if (!relation) {
      skipped.push({
        metricKey: "lifecycle.entry.rows",
        dims: { rowIndex: index },
        reason: "the cost snapshot row carries no relation_name"
      });
      return;
    }
    const registryId = `table:${relation}`;
    const schema = text(row.relation_schema) ?? "public";
    if (schema !== "public") {
      skipped.push({
        metricKey: "lifecycle.entry.rows",
        dims: { registryId },
        reason: `relation lives in schema ${schema}, which the lifecycle registry does not classify`
      });
      return;
    }
    if (seenRelations.has(registryId)) {
      skipped.push({
        metricKey: "lifecycle.entry.rows",
        dims: { registryId },
        reason: "the relation appeared more than once across the supplied pages"
      });
      return;
    }
    seenRelations.add(registryId);
    observedRows += 1;

    const kind = text(row.relation_kind);
    if (kind === "S") {
      skipped.push({
        metricKey: "lifecycle.entry.rows",
        dims: { registryId },
        reason: "sequences hold no lifecycle rows"
      });
      return;
    }
    if (boolish(row.is_partition)) {
      skipped.push({
        metricKey: "lifecycle.entry.rows",
        dims: { registryId },
        reason: "child partitions are classified through their parent relation"
      });
      return;
    }

    const dims: MetricSnapshotDims = { registryId };
    const registered = registryIds.has(registryId);
    const reportedLiveRows = nonNegative(finiteNumber(row.n_live_tup));
    const estimatedRows = nonNegative(finiteNumber(row.estimated_rows));
    const liveRows = reportedLiveRows !== undefined && reportedLiveRows > 0
      ? reportedLiveRows
      : estimatedRows !== undefined && estimatedRows > 0
        ? estimatedRows
        : reportedLiveRows ?? estimatedRows;
    const tableBytes = nonNegative(finiteNumber(row.table_bytes));
    const indexBytes = nonNegative(finiteNumber(row.indexes_bytes));
    const logicalBytes = nonNegative(finiteNumber(row.total_bytes)) ??
      (tableBytes !== undefined && indexBytes !== undefined ? tableBytes + indexBytes : undefined);

    add("lifecycle.entry.rows", liveRows, dims, "point",
      "neither n_live_tup nor a non-negative reltuples estimate was reported");
    add(LIFECYCLE_LOGICAL_BYTES_METRIC_KEY, logicalBytes, dims, "point",
      "neither total_bytes nor table_bytes + indexes_bytes was reported");

    const samples = samplesByRegistryId.get(registryId) ?? [];
    const daily = growthDerivative({
      periodDays: DAILY_PERIOD_DAYS,
      currentBytes: logicalBytes,
      samples,
      capturedAtMs,
      toleranceFraction
    });
    add(
      "lifecycle.entry.daily_growth_pct",
      daily.kind === "value" ? daily.value : undefined,
      dims,
      "1d",
      daily.kind === "skip" ? daily.reason : ""
    );
    const sevenDay = growthDerivative({
      periodDays: SEVEN_DAY_PERIOD_DAYS,
      currentBytes: logicalBytes,
      samples,
      capturedAtMs,
      toleranceFraction
    });
    add(
      "lifecycle.entry.seven_day_growth_pct",
      sevenDay.kind === "value" ? sevenDay.value : undefined,
      dims,
      "7d",
      sevenDay.kind === "skip" ? sevenDay.reason : ""
    );

    const budgetOverride = options.growthBudgetPctByRegistryId?.[registryId];
    const budget = registered
      ? (budgetOverride !== undefined && Number.isFinite(budgetOverride) ? budgetOverride : defaultBudget)
      : undefined;
    add("lifecycle.entry.growth_budget_pct", budget, dims, "7d",
      "the lifecycle registry does not classify this relation, so it carries no growth budget");
    const headroom = budget !== undefined && sevenDay.kind === "value"
      ? round(budget - sevenDay.value, 4)
      : undefined;
    add("lifecycle.entry.growth_headroom_pct", headroom, dims, "7d",
      budget === undefined
        ? "the relation carries no growth budget, so headroom is undefined"
        : "the seven-day growth derivative is unavailable, so headroom is undefined");

    relations.push({
      registryId,
      relation,
      registered,
      rows: liveRows,
      logicalBytes,
      dailyGrowthPct: daily.kind === "value" ? daily.value : undefined,
      sevenDayGrowthPct: sevenDay.kind === "value" ? sevenDay.value : undefined,
      growthBudgetPct: budget,
      growthHeadroomPct: headroom
    });
  });

  metricRows.sort((left, right) =>
    String(left.dims?.registryId ?? "").localeCompare(String(right.dims?.registryId ?? "")) ||
    left.metricKey.localeCompare(right.metricKey));
  relations.sort((left, right) => left.registryId.localeCompare(right.registryId));

  return {
    capturedAt,
    rows: metricRows,
    skipped,
    relations,
    coverage: {
      observedRows,
      observedRelations: relations.length,
      totalRelations,
      complete: totalRelations !== null && observedRows >= totalRelations
    }
  };
}
