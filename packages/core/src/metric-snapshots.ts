import { randomUUID } from "node:crypto";
import { computeCapabilityOutcomes } from "./capability-outcomes.js";
import { computeBenchLiftProjection } from "./bench-metrics.js";
export { computeBenchFamilyContrasts, computeBenchLiftProjection } from "./bench-metrics.js";
export type {
  BenchFamilyArmSummary,
  BenchFamilyContrast,
  BenchFamilyContrastCell,
  BenchLiftContrast,
  BenchLiftProjection,
  BenchLiftProjectionRow,
  ComputeBenchLiftProjectionOptions
} from "./bench-metrics.js";
import { computeHubHealth, type HubHealthProjection } from "./hub-health.js";
import { resolveHarnessProfiles } from "./harness.js";
import { computeHubAdoptionFigures, computeGovernanceRoi, HUB_ADOPTION_BYPASS_PROXY_BASIS, scopeReceipts } from "./roi.js";
import { listScratchpadNotes, scratchpadNoteFace, SCRATCHPAD_LABEL_VOCABULARY } from "./scratchpad.js";
import { computeSkillAdoptionFromDataset } from "./skill-adoption.js";
import { resolveTestingStage } from "./testing-stage.js";
import type { HubTuning } from "./tuning/index.js";
import type { BenchExperimentEventRecord } from "./bench-trace/index.js";
import type { HubDataset, UUID } from "./types.js";

export type MetricSnapshotSource = "projection" | "bench" | "manual";
export type MetricSnapshotDims = Record<string, string | number | boolean | null>;
export const METRIC_SNAPSHOT_TOOL = "hub_metrics_snapshot";

export interface MetricSnapshot {
  id: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  metricKey: string;
  dims: MetricSnapshotDims;
  value: number;
  window: string;
  codeVersion?: string;
  tuningVersion?: string;
  runRef?: string;
  source: MetricSnapshotSource;
  recordedAt: string;
}

export interface MetricSnapshotInput {
  id?: UUID;
  metricKey: string;
  dims?: MetricSnapshotDims;
  value: number;
  window: string;
  codeVersion?: string;
  tuningVersion?: string;
  runRef?: string;
  source?: MetricSnapshotSource;
  recordedAt?: string;
}

export interface MetricSnapshotScope {
  workspaceId: UUID;
  projectId?: UUID;
}

export interface MetricSnapshotStore {
  snapshot(): HubDataset;
  appendMetricSnapshot(snapshot: MetricSnapshot): MetricSnapshot;
}

export interface ListMetricSnapshotsOptions {
  metricKey?: string;
  dims?: MetricSnapshotDims;
  window?: string;
  since?: string;
  limit?: number;
}

export interface MetricRegression {
  metricKey: string;
  dims: MetricSnapshotDims;
  window: string;
  current: number;
  previous: number;
  drop: number;
  threshold: number;
  currentRecordedAt: string;
  previousRecordedAt: string;
}

export interface MetricRegressionThresholds {
  benchHubLiftDropPp?: number;
  healthDrop?: number;
  /**
   * Percentage points of seven-day storage growth headroom (`budget - observed`) a lifecycle
   * relation may lose between snapshots before it counts as a regression. Defaults to 0: any
   * headroom the relation gives back is growth eating its budget.
   */
  lifecycleGrowthHeadroomDropPp?: number;
  /** Exact keys or `prefix.*` patterns override the built-in metric-family thresholds. */
  overrides?: Readonly<Record<string, number>>;
}

/**
 * Lifecycle metric keys where a DROP is the regression, so the family default applies to them and
 * nothing else under `lifecycle.*`.
 *
 * The storage series are deliberately absent. `lifecycle.entry.logical_bytes` or
 * `lifecycle.entry.rows` falling is reclaim doing its job, and pinning a drop threshold on either
 * would turn every successful purge into an alarm. Growth headroom is the one lifecycle series
 * whose decline is unambiguously bad, so it is the one this guard watches.
 */
export const LIFECYCLE_DROP_REGRESSION_METRIC_KEYS: readonly string[] = Object.freeze([
  "lifecycle.entry.growth_headroom_pct"
]);

export interface SkippedMetricSnapshot {
  metricKey: string;
  dims: MetricSnapshotDims;
  reason: string;
}

/** Authoritative store-side row counts for the two ledger families that feed hub-adoption. */
export interface LedgerWindowCounts {
  hookEvents: number;
  toolCallReceipts: number;
}

export interface LedgerWindowCountQuery {
  workspaceId: UUID;
  projectId?: UUID;
  /** ISO inclusive lower bound of the window. */
  since: string;
  /** ISO inclusive upper bound; defaults to the call time on the backend. */
  until?: string;
  /** Cancels the backend reads when the caller's deadline expires. */
  signal?: AbortSignal;
}

/**
 * How the funnel/adoption block (hub.routed_rate, hub.bypass_rate) was frozen.
 * - `unverified`: the caller supplied no authoritative counts, so completeness was not checked
 *   (correct for backends whose snapshot() is always complete — in-memory/JSONL/SQLite).
 * - `hydrated-complete`: the locally hydrated window matched the authoritative store count.
 * - `hydrated-incomplete`: the hydrated window was missing rows, so the ratio was REFUSED
 *   (skip marker) instead of frozen over a partial snapshot. A wrong number is worse than none.
 */
export type HubAdoptionFreezeMode = "unverified" | "hydrated-complete" | "hydrated-incomplete";

/** Provenance for the frozen (or refused) hub-adoption metrics — what the number was computed over. */
export interface HubAdoptionFreezeProvenance {
  mode: HubAdoptionFreezeMode;
  windowStart: string;
  windowEnd: string;
  windowDays: number;
  hookEvents: { hydrated: number; authoritative: number | null };
  toolCallReceipts: { hydrated: number; authoritative: number | null };
}

export interface MetricSnapshotBatch {
  rows: MetricSnapshotInput[];
  skipped: SkippedMetricSnapshot[];
  /** Full projection frozen by this batch, reused by the cadence health-history writer. */
  healthProjection: HubHealthProjection;
  /**
   * Completeness/provenance verdict for the hub-adoption block. Callers persist this into the
   * freeze receipt so a future reader can audit which window and input counts the routed/bypass
   * rate was (or was not) computed over.
   */
  hubAdoptionProvenance: HubAdoptionFreezeProvenance;
}

export interface BuildMetricSnapshotBatchOptions {
  now?: string | Date;
  windowDays?: number;
  codeVersion?: string;
  tuningVersion?: string;
  runRef?: string;
  source?: MetricSnapshotSource;
  healthTuning?: HubTuning;
  /** Explicit read result from HubStore.listBenchExperimentEvents(); events are not in HubDataset. */
  benchEvents?: readonly BenchExperimentEventRecord[];
  /**
   * Authoritative store-side row counts for the hub-adoption window (hook_events + tool_call_receipts).
   * When supplied, hub.routed_rate/hub.bypass_rate are frozen ONLY if the locally hydrated window
   * matches the authoritative count; otherwise they are refused with a skip marker rather than
   * frozen over a partial snapshot (BASELINE.md caveat 2 — the frozen 26.1% lie). Without them the
   * routed rate is stored as a `retained-slice` observation and the tagged-bypass proxy, which
   * needs proven completeness, is withheld with that reason.
   */
  windowAuthorityCounts?: LedgerWindowCounts;
}

const SCRATCHPAD_KINDS = ["friction", "bug", "improvement", "idea", "praise"] as const;
const METRIC_KEY = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;
const DEFAULT_METRIC_WINDOW_DAYS = 7;

export function normalizeMetricWindowDays(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_METRIC_WINDOW_DAYS;
  const wholeDays = Math.floor(value);
  return wholeDays >= 1 ? wholeDays : DEFAULT_METRIC_WINDOW_DAYS;
}

function normalizeRequiredText(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`Metric snapshot ${field} must be non-empty.`);
  return normalized;
}

function normalizeRecordedAt(value: string | undefined): string {
  const recordedAt = value ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(recordedAt))) {
    throw new Error(`Metric snapshot recordedAt must be an ISO timestamp; got ${recordedAt}.`);
  }
  return new Date(recordedAt).toISOString();
}

function normalizeMetricDims(dims: MetricSnapshotDims | undefined): MetricSnapshotDims {
  const normalized = { ...(dims ?? {}) };
  for (const [key, value] of Object.entries(normalized)) {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new Error(`Metric snapshot dimension "${key}" must be finite; got ${value}.`);
    }
  }
  return normalized;
}

function normalizeInput(scope: MetricSnapshotScope, input: MetricSnapshotInput): MetricSnapshot {
  if (!scope.workspaceId) throw new Error("Metric snapshot scope.workspaceId is required.");
  if (!Number.isFinite(input.value)) throw new Error(`Metric snapshot value must be finite; got ${input.value}.`);
  const source = input.source ?? "projection";
  if (source !== "projection" && source !== "bench" && source !== "manual") {
    throw new Error(`Metric snapshot source must be projection, bench, or manual; got ${String(source)}.`);
  }
  const metricKey = normalizeRequiredText(input.metricKey, "metricKey");
  if (!METRIC_KEY.test(metricKey)) {
    throw new Error(`Metric snapshot metricKey must be dot-namespaced lowercase text; got ${metricKey}.`);
  }
  return {
    id: input.id ?? randomUUID(),
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    metricKey,
    dims: normalizeMetricDims(input.dims),
    value: input.value,
    window: normalizeRequiredText(input.window, "window"),
    codeVersion: input.codeVersion?.trim() || undefined,
    tuningVersion: input.tuningVersion?.trim() || undefined,
    runRef: input.runRef?.trim() || undefined,
    source,
    recordedAt: normalizeRecordedAt(input.recordedAt)
  };
}

export function appendMetricSnapshots(
  store: MetricSnapshotStore,
  scope: MetricSnapshotScope,
  rows: readonly MetricSnapshotInput[]
): MetricSnapshot[] {
  return rows.map((row) => store.appendMetricSnapshot(normalizeInput(scope, row)));
}

function dimsContain(actual: MetricSnapshotDims, expected: MetricSnapshotDims): boolean {
  return Object.entries(expected).every(([key, value]) => actual[key] === value);
}

export function listMetricSnapshots(
  store: Pick<MetricSnapshotStore, "snapshot">,
  scope: MetricSnapshotScope,
  options: ListMetricSnapshotsOptions = {}
): MetricSnapshot[] {
  if (!scope.workspaceId) throw new Error("Metric snapshot scope.workspaceId is required.");
  const sinceMs = options.since === undefined ? undefined : Date.parse(options.since);
  if (sinceMs !== undefined && !Number.isFinite(sinceMs)) {
    throw new Error(`Metric snapshot since must be an ISO timestamp; got ${options.since}.`);
  }
  let rows = (store.snapshot().metricSnapshots ?? []).filter(
    (row) => row.workspaceId === scope.workspaceId && (row.projectId ?? "") === (scope.projectId ?? "")
  );
  if (options.metricKey) rows = rows.filter((row) => row.metricKey === options.metricKey);
  if (options.dims) rows = rows.filter((row) => dimsContain(row.dims, options.dims!));
  if (options.window) rows = rows.filter((row) => row.window === options.window);
  if (sinceMs !== undefined) rows = rows.filter((row) => Date.parse(row.recordedAt) >= sinceMs);
  rows.sort((left, right) => right.recordedAt.localeCompare(left.recordedAt) || right.id.localeCompare(left.id));
  const limit = options.limit ?? 100;
  return limit >= 0 ? rows.slice(0, Math.floor(limit)) : rows;
}

function canonicalDims(dims: MetricSnapshotDims): string {
  return JSON.stringify(Object.fromEntries(Object.entries(dims).sort(([left], [right]) => left.localeCompare(right))));
}

const LEDGER_WINDOW_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Count the locally hydrated hook_events + tool_call_receipts inside the scoped window, using the
 * SAME timestamp columns the runtime hydration windows on (hook_events → createdAt, tool_call_receipts
 * → startedAt) so the result is apples-to-apples with a store-side COUNT(*). The scope predicate
 * mirrors inRoiScope (workspace match; a project scope also admits global rows). This is the
 * "hydrated" side of the completeness gate — compared against the authoritative store count.
 */
export function countHydratedLedgerWindow(
  dataset: HubDataset,
  scope: MetricSnapshotScope,
  sinceMs: number,
  untilMs: number
): LedgerWindowCounts {
  const inScopeWindow = (
    row: { workspaceId: UUID; projectId?: UUID },
    timestamp: string | undefined
  ): boolean => {
    if (row.workspaceId !== scope.workspaceId) return false;
    if (scope.projectId !== undefined && row.projectId !== undefined && row.projectId !== scope.projectId) return false;
    const ms = timestamp === undefined ? Number.NaN : Date.parse(timestamp);
    return Number.isFinite(ms) && ms >= sinceMs && ms <= untilMs;
  };
  let hookEvents = 0;
  for (const event of dataset.hookEvents ?? []) {
    if (inScopeWindow(event, event.createdAt)) hookEvents += 1;
  }
  let toolCallReceipts = 0;
  for (const receipt of dataset.receipts ?? []) {
    if (inScopeWindow(receipt, receipt.startedAt)) toolCallReceipts += 1;
  }
  return { hookEvents, toolCallReceipts };
}

function resolveHubAdoptionFreeze(
  dataset: HubDataset,
  scope: MetricSnapshotScope,
  nowMs: number,
  windowDays: number,
  authority: LedgerWindowCounts | undefined
): HubAdoptionFreezeProvenance {
  const windowStartMs = nowMs - windowDays * LEDGER_WINDOW_DAY_MS;
  const hydrated = countHydratedLedgerWindow(dataset, scope, windowStartMs, nowMs);
  let mode: HubAdoptionFreezeMode;
  if (!authority) {
    mode = "unverified";
  } else if (
    hydrated.hookEvents !== authority.hookEvents ||
    hydrated.toolCallReceipts !== authority.toolCallReceipts
  ) {
    mode = "hydrated-incomplete";
  } else {
    mode = "hydrated-complete";
  }
  return {
    mode,
    windowStart: new Date(windowStartMs).toISOString(),
    windowEnd: new Date(nowMs).toISOString(),
    windowDays,
    hookEvents: { hydrated: hydrated.hookEvents, authoritative: authority?.hookEvents ?? null },
    toolCallReceipts: { hydrated: hydrated.toolCallReceipts, authoritative: authority?.toolCallReceipts ?? null }
  };
}

function checkedThreshold(value: number | undefined, fallback: number, name: string): number {
  const threshold = value ?? fallback;
  if (!Number.isFinite(threshold) || threshold < 0) throw new Error(`${name} must be a non-negative number.`);
  return threshold;
}

function metricRegressionThreshold(
  metricKey: string,
  options: Required<
    Pick<MetricRegressionThresholds, "benchHubLiftDropPp" | "healthDrop" | "lifecycleGrowthHeadroomDropPp">
  > & {
    overrides: Readonly<Record<string, number>>;
  }
): number | undefined {
  if (options.overrides[metricKey] !== undefined) return options.overrides[metricKey];
  const prefix = Object.entries(options.overrides)
    .filter(([key]) => key.endsWith("*") && metricKey.startsWith(key.slice(0, -1)))
    .sort(([left], [right]) => right.length - left.length)[0]?.[1];
  if (prefix !== undefined) return prefix;
  if (metricKey === "bench.hublift_pp") return options.benchHubLiftDropPp;
  if (metricKey.startsWith("health.")) return options.healthDrop;
  if (LIFECYCLE_DROP_REGRESSION_METRIC_KEYS.includes(metricKey)) return options.lifecycleGrowthHeadroomDropPp;
  return undefined;
}

export function evaluateMetricSnapshotRegressions(
  snapshots: readonly MetricSnapshot[],
  thresholds: MetricRegressionThresholds = {}
): MetricRegression[] {
  const options = {
    benchHubLiftDropPp: checkedThreshold(thresholds.benchHubLiftDropPp, 10, "bench.hublift_pp drop threshold"),
    healthDrop: checkedThreshold(thresholds.healthDrop, 0.05, "health drop threshold"),
    lifecycleGrowthHeadroomDropPp: checkedThreshold(
      thresholds.lifecycleGrowthHeadroomDropPp,
      0,
      "lifecycle growth headroom drop threshold"
    ),
    overrides: thresholds.overrides ?? {}
  };
  for (const [key, threshold] of Object.entries(options.overrides)) {
    checkedThreshold(threshold, 0, `${key} drop threshold`);
  }
  const grouped = new Map<string, MetricSnapshot[]>();
  for (const row of snapshots) {
    if (metricRegressionThreshold(row.metricKey, options) === undefined) continue;
    const key = JSON.stringify([row.metricKey, canonicalDims(row.dims), row.window]);
    const group = grouped.get(key) ?? [];
    group.push(row);
    grouped.set(key, group);
  }

  const regressions: MetricRegression[] = [];
  for (const rows of grouped.values()) {
    rows.sort((left, right) => right.recordedAt.localeCompare(left.recordedAt) || right.id.localeCompare(left.id));
    const [current, previous] = rows;
    if (!current || !previous) continue;
    const threshold = metricRegressionThreshold(current.metricKey, options)!;
    const drop = Number((previous.value - current.value).toFixed(12));
    if (drop <= threshold) continue;
    regressions.push({
      metricKey: current.metricKey,
      dims: current.dims,
      window: current.window,
      current: current.value,
      previous: previous.value,
      drop,
      threshold,
      currentRecordedAt: current.recordedAt,
      previousRecordedAt: previous.recordedAt
    });
  }
  return regressions.sort((left, right) =>
    left.metricKey.localeCompare(right.metricKey) ||
    canonicalDims(left.dims).localeCompare(canonicalDims(right.dims)) ||
    left.window.localeCompare(right.window));
}

function average(values: readonly number[]): number {
  return Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(6));
}

function nearestRank(values: readonly number[], percentile: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.max(0, Math.ceil(percentile * sorted.length) - 1);
  return Number(sorted[index]!.toFixed(6));
}

function latencySpanKind(unitKind: string, unitName: string): string {
  if (unitName === "hook.SessionStart" || unitName === "cli.session-start") return "session_start";
  if (unitKind === "hook" || unitName.startsWith("hook.")) return "hook";
  return unitKind.replaceAll("-", "_");
}

type BootstrapEventDiagnostics = {
  hydrationDegraded: boolean;
  droppedRelevantCount: number;
  retrievalTruncated: boolean;
};

function bootstrapEventDiagnostics(metadata: Record<string, unknown> | undefined): BootstrapEventDiagnostics | undefined {
  const raw = metadata?.bootstrapDiagnostics;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const droppedRelevantCount = typeof record.droppedRelevantCount === "number" && Number.isFinite(record.droppedRelevantCount)
    ? Math.max(0, record.droppedRelevantCount)
    : undefined;
  if (typeof record.hydrationDegraded !== "boolean" || typeof record.retrievalTruncated !== "boolean" || droppedRelevantCount === undefined) {
    return undefined;
  }
  return {
    hydrationDegraded: record.hydrationDegraded,
    droppedRelevantCount,
    retrievalTruncated: record.retrievalTruncated
  };
}

export function buildMetricSnapshotBatch(
  store: Pick<MetricSnapshotStore, "snapshot">,
  scope: MetricSnapshotScope,
  options: BuildMetricSnapshotBatchOptions = {}
): MetricSnapshotBatch {
  const dataset = store.snapshot();
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.parse(options.now ?? new Date().toISOString());
  if (!Number.isFinite(nowMs)) throw new Error(`Metric snapshot batch now is invalid: ${String(options.now)}.`);
  const recordedAt = new Date(nowMs).toISOString();
  const windowDays = normalizeMetricWindowDays(options.windowDays);
  const window = `${windowDays}d`;
  const source = options.source ?? "projection";
  const rows: MetricSnapshotInput[] = [];
  const skipped: SkippedMetricSnapshot[] = [];

  const add = (
    metricKey: string,
    value: number | null | undefined,
    dims: MetricSnapshotDims = {},
    reason?: string,
    rowWindow = window,
    rowSource = source,
    provenance: Pick<MetricSnapshotInput, "codeVersion" | "tuningVersion" | "runRef" | "recordedAt"> = {}
  ) => {
    if (value === null || value === undefined || !Number.isFinite(value)) {
      skipped.push({ metricKey, dims, reason: reason ?? "projection reported insufficient data" });
      return;
    }
    rows.push({
      metricKey,
      dims,
      value,
      window: rowWindow,
      source: rowSource,
      recordedAt: provenance.recordedAt ?? recordedAt,
      codeVersion: provenance.codeVersion ?? options.codeVersion,
      tuningVersion: provenance.tuningVersion ?? options.tuningVersion,
      runRef: provenance.runRef ?? options.runRef
    });
  };

  const latencyWindowStart = nowMs - windowDays * 24 * 60 * 60 * 1000;
  const latencyByKind = new Map<string, number[]>();
  for (const span of dataset.benchLatencySpans ?? []) {
    if (span.workspaceId !== scope.workspaceId) continue;
    if (scope.projectId && span.projectId !== scope.projectId) continue;
    const atMs = Date.parse(span.at);
    if (!Number.isFinite(atMs) || atMs < latencyWindowStart || atMs > nowMs) continue;
    if (!Number.isFinite(span.durationMs) || span.durationMs < 0) continue;
    const spanKind = latencySpanKind(span.unitKind, span.unitName);
    const durations = latencyByKind.get(spanKind) ?? [];
    durations.push(span.durationMs);
    latencyByKind.set(spanKind, durations);
  }
  const latencyKinds = new Set(["session_start", "hook", ...latencyByKind.keys()]);
  for (const spanKind of [...latencyKinds].sort()) {
    const durations = latencyByKind.get(spanKind) ?? [];
    const reason = `no ${spanKind} latency spans inside the ${window} window`;
    add(`latency.${spanKind}_ms_p50`, nearestRank(durations, 0.5), { spanKind }, reason, window, "bench");
    add(`latency.${spanKind}_ms_p95`, nearestRank(durations, 0.95), { spanKind }, reason, window, "bench");
  }

  const bootstrapBySurface = new Map<string, BootstrapEventDiagnostics[]>();
  for (const event of dataset.hookEvents ?? []) {
    if (event.workspaceId !== scope.workspaceId || event.eventName !== "SessionStart") continue;
    if ((event.projectId ?? "") !== (scope.projectId ?? "")) continue;
    const eventAt = Date.parse(event.createdAt);
    if (!Number.isFinite(eventAt) || eventAt < latencyWindowStart || eventAt > nowMs) continue;
    const diagnostics = bootstrapEventDiagnostics(event.metadata);
    if (!diagnostics) continue;
    const records = bootstrapBySurface.get(event.surface) ?? [];
    records.push(diagnostics);
    bootstrapBySurface.set(event.surface, records);
  }
  const bootstrapRecords = [...bootstrapBySurface.values()].flat();
  const emitBootstrapMetrics = (surface: string, records: BootstrapEventDiagnostics[]) => {
    const dims = { surface };
    const reason = `no persisted session-start bootstrap diagnostics inside the ${window} window`;
    add(
      "health.bootstrap",
      records.length
        ? records.filter((record) => !record.hydrationDegraded && !record.retrievalTruncated && record.droppedRelevantCount === 0).length / records.length
        : null,
      dims,
      reason
    );
    add(
      "context.bootstrap_degraded_rate",
      records.length ? records.filter((record) => record.hydrationDegraded || record.retrievalTruncated).length / records.length : null,
      dims,
      reason
    );
    add(
      "context.bootstrap_dropped_relevant_avg",
      records.length ? average(records.map((record) => record.droppedRelevantCount)) : null,
      dims,
      reason
    );
    add("context.bootstrap_observation_count", records.length || null, dims, reason);
  };
  emitBootstrapMetrics("all", bootstrapRecords);
  for (const [surface, records] of [...bootstrapBySurface].sort(([left], [right]) => left.localeCompare(right))) {
    emitBootstrapMetrics(surface, records);
  }

  const benchLift = computeBenchLiftProjection(dataset, scope, {
    now: recordedAt,
    windowDays,
    events: options.benchEvents
  });
  for (const row of benchLift.rows) {
    const dims = {
      adapter: row.adapter,
      battery: row.battery,
      contrast: row.contrast
    };
    const alreadySnapshotted = dataset.metricSnapshots.some((snapshot) => {
      const snapshotDims = snapshot.dims ?? {};
      return snapshot.metricKey === "bench.hublift_pp" &&
        snapshot.runRef === row.runId &&
        snapshotDims.adapter === row.adapter &&
        snapshotDims.battery === row.battery &&
        snapshotDims.contrast === row.contrast;
    });
    if (alreadySnapshotted) {
      skipped.push({
        metricKey: "bench.hublift_pp",
        dims,
        reason: `completed run ${row.runId} is already snapshotted`
      });
      continue;
    }
    add("bench.hublift_pp", row.deltaSuccessPp, dims, undefined, "run", "bench", {
      codeVersion: row.codeVersion,
      tuningVersion: `treatment=${row.treatmentTuningVersion};baseline=${row.baselineTuningVersion}`,
      runRef: row.runId,
      recordedAt: row.completedAt
    });
  }
  for (const item of benchLift.skipped) {
    skipped.push({
      metricKey: "bench.hublift_pp",
      dims: {
        ...(item.adapter ? { adapter: item.adapter } : {}),
        ...(item.battery ? { battery: item.battery } : {}),
        ...(item.contrast ? { contrast: item.contrast } : {})
      },
      reason: item.reason
    });
  }

  // Bench fixtures are excluded from skill adoption since skr-p0-0905; the dimension marks the
  // definition change so pre/post rows of these durable series stay distinguishable.
  const benchScope = "excluded";
  const skillAdoption = computeSkillAdoptionFromDataset(dataset, scope, { now: recordedAt, windowDays });
  add(
    "adoption.acceptance_rate",
    skillAdoption.funnel.total.acceptanceRate,
    { actor: "total", surface: "all", benchScope },
    skillAdoption.missingSignals.find((item) => item.section === "funnel")?.reason
  );
  for (const item of skillAdoption.funnel.byActorSurface) {
    add("adoption.acceptance_rate", item.acceptanceRate, { actor: item.actorId, surface: item.surface, benchScope }, "no skill offers for actor/surface");
  }
  add(
    "adoption.outcome_coverage",
    skillAdoption.outcomeCoverage.total.coverageRate,
    { surface: "all", benchScope },
    skillAdoption.missingSignals.find((item) => item.section === "outcomeCoverage")?.reason
  );
  for (const item of skillAdoption.outcomeCoverage.bySurface) {
    add("adoption.outcome_coverage", item.coverageRate, { surface: item.surface, benchScope }, "no loaded skills for surface");
  }

  // Completeness gate for the funnel/adoption block. hub.routed_rate/hub.bypass_rate are derived
  // from the hydrated hook_events + tool_call_receipts window; on a hydrating backend the local
  // snapshot can lag the durable ledger, and freezing the ratio over a partial slice bakes in a lie
  // (BASELINE.md caveat 2: a frozen 26.1% that a direct recompute put at 10.1%, because only 17 of
  // 134 in-window bypass events were hydrated). When the caller supplies authoritative store-side
  // counts, freeze the block ONLY if the hydrated window is provably complete; otherwise refuse and
  // record a skip marker. A wrong frozen number is worse than no number.
  const hubAdoptionProvenance = resolveHubAdoptionFreeze(dataset, scope, nowMs, windowDays, options.windowAuthorityCounts);
  if (hubAdoptionProvenance.mode === "hydrated-incomplete") {
    const authority = options.windowAuthorityCounts!;
    const incompleteReason =
      `hub-adoption window is incompletely hydrated (hook_events ${hubAdoptionProvenance.hookEvents.hydrated}/${authority.hookEvents}, ` +
      `tool_call_receipts ${hubAdoptionProvenance.toolCallReceipts.hydrated}/${authority.toolCallReceipts}); ` +
      `refusing to freeze a routed/bypass rate over a partial ledger snapshot`;
    skipped.push({ metricKey: "hub.routed_rate", dims: { surface: "all" }, reason: incompleteReason });
    skipped.push({ metricKey: "hub.bypass_rate", dims: { surface: "all" }, reason: incompleteReason });
  } else {
    // The stored series are the readout's own figures. computeHubAdoptionFigures decides every
    // rate and refusal once, for the total and for each surface; nothing here divides counts.
    const adoption = computeHubAdoptionFigures(dataset, scope, {
      now: recordedAt,
      windowDays,
      windowAuthorityCounts: options.windowAuthorityCounts
    });
    const interpretation = adoption.readout.interpretation;
    // These dimensions start a series apart from the unqualified rows frozen before them, which
    // stored routed / (routed + tagged bypass) under the routed-rate key.
    const evidence = {
      interpretationVersion: interpretation.version,
      coverage: adoption.readout.coverage.complete ? "complete-recorded-window" : "retained-slice"
    };
    const proxy = { ...evidence, ratioBasis: HUB_ADOPTION_BYPASS_PROXY_BASIS };
    for (const series of [adoption.total, ...adoption.bySurface]) {
      add("hub.routed_rate", series.routedRate, { surface: series.surface, ...evidence, ratioBasis: interpretation.ratio.contract }, series.routedRefusal);
      add("hub.bypass_rate", series.bypassRate, { surface: series.surface, ...proxy }, series.bypassRefusal);
    }
    for (const item of adoption.bypassByKind) {
      add("hub.bypass_rate", item.rate, { kind: item.kind, ...proxy }, adoption.total.bypassRefusal);
    }
  }

  for (const contract of computeCapabilityOutcomes(dataset, scope, { now: recordedAt, windowDays })) {
    const dims = {
      capability: contract.capability,
      evidenceKind: contract.evidenceKind,
      contractVersion: contract.contractVersion,
      observedOutcome: contract.observedOutcome,
      denominatorUnit: contract.denominator.unit,
      coverage: contract.coverage,
      unknownRecords: contract.denominator.unknownRecordCount > 0,
      executionSuccess: contract.claims.executionSuccess,
      authorizationCorrectness: contract.claims.authorizationCorrectness,
      storageDurability: contract.claims.storageDurability,
      agentTaskBenefit: contract.claims.agentTaskBenefit,
      measurementGaps: contract.measurementGaps.map((gap) => gap.code).join(",")
    };
    // The refusal reason must survive into the durable skip row: "window exceeds the
    // hydrated retention floor" and "no evidence existed" are different operator facts.
    const capabilitySkipReason =
      contract.measurementGap ?? `no ${contract.evidenceKind} outcome evidence inside the ${window} window`;
    add(`capability.${contract.capability}.success_rate`, contract.successRate, dims, capabilitySkipReason);
    add(`capability.${contract.capability}.sample_count`, contract.sampleCount, dims, capabilitySkipReason);
    // The observed numerator remains reviewable even when the requested-window
    // projection is withheld. Source records and scenario units stay distinct.
    // With no source record there is nothing to preserve: five zero rows per capability
    // per run would only repeat what the sample count or its skip reason already says.
    if (contract.denominator.observedRecordCount === 0) continue;
    add(`capability.${contract.capability}.observed_success_count`, contract.observed.successCount, dims);
    add(`capability.${contract.capability}.observed_failure_count`, contract.observed.failureCount, dims);
    add(`capability.${contract.capability}.record_count`, contract.denominator.observedRecordCount, dims);
    add(`capability.${contract.capability}.unknown_record_count`, contract.denominator.unknownRecordCount, dims);
    add(`capability.${contract.capability}.excluded_record_count`, contract.denominator.excludedRecordCount, dims);
  }

  const governance = computeGovernanceRoi(scopeReceipts(dataset.receipts, scope));
  add("roi.latency_ms_p50", governance.latencyMs.p50, {}, "no completed receipt latency samples", "point");
  add("roi.latency_ms_p95", governance.latencyMs.p95, {}, "no completed receipt latency samples", "point");
  const reportedUsd = governance.interpretation.capturedUsage.usd;
  // Token-only usage does not report dollars. Coverage dimensions keep this captured
  // receipt population separate from older unqualified sums and changed reporting coverage.
  add("roi.reported_usd", reportedUsd.captured, {
    evidenceContract: governance.interpretation.version,
    aggregation: governance.interpretation.capturedUsage.aggregation,
    reportedReceipts: reportedUsd.reportedReceipts,
    eligibleReceipts: reportedUsd.eligibleReceipts
  }, "no receipts reported a valid USD field; token-only usage does not establish dollar cost", "point");
  add("roi.executed_rate", governance.receiptCount > 0 ? governance.rates.executed : null, {}, "no receipts in scope", "point");
  add("roi.blocked_rate", governance.receiptCount > 0 ? governance.rates.blocked : null, {}, "no receipts in scope", "point");

  const health = computeHubHealth(dataset, scope, { now: recordedAt, tuning: options.healthTuning });
  const healthScores: number[] = [];
  for (const [axis, result] of Object.entries(health.axes)) {
    add(`health.${axis}`, result.score, {}, result.missingSignals.map((item) => item.reason).join("; ") || "health axis reported insufficient data", "point");
    if (result.score !== null) healthScores.push(result.score);
  }
  add(
    "health.composite",
    healthScores.length === Object.keys(health.axes).length ? average(healthScores) : null,
    {},
    "one or more health axes reported insufficient data",
    "point"
  );

  const testingStage = resolveTestingStage({
    profile: resolveHarnessProfiles(dataset, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    })[0],
    // This cohort dimension describes the durable store posture, not a
    // process-local override on whichever worker happened to freeze it.
    env: {}
  }).enabled ? "on" : "off";
  const openScratchpad = listScratchpadNotes(dataset, { ...scope, status: "open" });
  for (const kind of SCRATCHPAD_KINDS) {
    add("scratchpad.open", openScratchpad.filter((note) => note.kind === kind).length, { kind, testingStage }, undefined, "point");
  }
  for (const face of ["scratchpad", "tool-issue"] as const) {
    add("scratchpad.open", openScratchpad.filter((note) => scratchpadNoteFace(note) === face).length, { face, testingStage }, undefined, "point");
  }
  // Label dimensions are bounded to the canonical vocabulary; namespaced or
  // free-form labels must never mint a metric dimension (cardinality bound).
  for (const label of SCRATCHPAD_LABEL_VOCABULARY) {
    const count = openScratchpad.filter((note) => (note.labels ?? []).includes(label)).length;
    if (count > 0) add("scratchpad.open", count, { label, testingStage }, undefined, "point");
  }
  return { rows, skipped, hubAdoptionProvenance, healthProjection: health };
}
