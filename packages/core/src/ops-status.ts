import { buildFleetOverview, computeFleetHygiene, DEFAULT_FLEET_STALE_HOURS, DEFAULT_QUIET_AFTER_MINUTES } from "./fleet.js";
import { appendMetricSnapshots, type MetricSnapshot, type MetricSnapshotStore } from "./metric-snapshots.js";
import { readScheduleWatchdogState, type ScheduleWatchdogState } from "./scheduler-watchdog.js";
import type { HubDataset, ToolCallReceipt, UUID, WorkflowSchedule } from "./types.js";

export interface OpsStatusRow {
  key: "serving" | "supabase" | "sync" | "scheduler-janitor" | "fleets" | "dependencies";
  status: "green" | "amber" | "red" | "unknown";
  lastGoodAt: string | null;
  signalAgeMs: number | null;
  reason: string;
  drilldown: { label: string; command?: string; href?: string };
}

export type OpsReadinessStatus = "ready" | "degraded" | "down" | "unknown";

export interface OpsReadinessProbe {
  status: OpsReadinessStatus;
  checkedAt: string;
  lastReadyAt?: string;
  reason?: string;
}

/** Readiness-shaped Supabase input; callers should pass their `/api/ready` result, never `/api/health`. */
export interface SupabaseReadinessProbe extends OpsReadinessProbe {
  probeKind: "readiness";
}

export interface DependencyDegradationThresholds {
  minObservations?: number;
  amberRatio?: number;
  redRatio?: number;
  maxObservations?: number;
}

export interface BuildOpsStatusInput {
  workspaceId: UUID;
  projectId?: UUID;
  now?: string;
  serving?: OpsReadinessProbe;
  supabaseReadiness?: SupabaseReadinessProbe;
  fleetQuietAfterMinutes?: number;
  fleetStaleHours?: number;
  dependencyThresholds?: DependencyDegradationThresholds;
}

export type DependencyObservationOutcome = "executed" | "degraded";

export interface RecordDependencyDegradationInput {
  workspaceId: UUID;
  projectId?: UUID;
  observedAt?: string;
  runRef?: string;
  hydration?: DependencyObservationOutcome;
  mem0?: "executed" | "timeout" | "skipped";
}

export interface DependencyDegradationRollup {
  windowMs: number;
  executedCount: number;
  degradedCount: number;
  totalCount: number;
  degradedRatio: number | null;
  meaningfulTraffic: boolean;
  status: OpsStatusRow["status"];
  lastObservedAt: string | null;
  lastGoodAt: string | null;
}

export interface OpsStatusStore extends Pick<MetricSnapshotStore, "snapshot"> {}

const DEPENDENCY_METRIC_KEY = "ops.dependency_response";
export const DEPENDENCY_ROLLUP_WINDOW_MS = 5 * 60_000;
export const DEPENDENCY_ROLLUP_MAX_OBSERVATIONS = 500;
export const DEPENDENCY_ROLLUP_MIN_OBSERVATIONS = 5;

function exactScope(resource: { workspaceId: UUID; projectId?: UUID }, scope: { workspaceId: UUID; projectId?: UUID }): boolean {
  return resource.workspaceId === scope.workspaceId && (resource.projectId ?? "") === (scope.projectId ?? "");
}

function inScope(
  resource: { workspaceId: UUID; projectId?: UUID; scope?: string },
  scope: { workspaceId: UUID; projectId?: UUID }
): boolean {
  if (resource.workspaceId !== scope.workspaceId) return false;
  if (!scope.projectId) return !resource.projectId || resource.scope === "global";
  return !resource.projectId || resource.scope === "global" || resource.projectId === scope.projectId;
}

function checkedClock(value: string, field: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`Ops status ${field} must be an ISO timestamp; got ${value}.`);
  return parsed;
}

function signalAge(value: string | null | undefined, nowMs: number): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? Math.max(0, nowMs - parsed) : null;
}

function newest(values: Array<string | null | undefined>): string | null {
  const valid = values.filter((value): value is string => Boolean(value) && Number.isFinite(Date.parse(value!)));
  return valid.sort((left, right) => right.localeCompare(left))[0] ?? null;
}

function statusForProbe(probe: OpsReadinessProbe | undefined): OpsStatusRow["status"] {
  if (!probe || probe.status === "unknown") return "unknown";
  if (probe.status === "ready") return "green";
  if (probe.status === "degraded") return "amber";
  return "red";
}

function probeRow(
  key: "serving" | "supabase",
  probe: OpsReadinessProbe | undefined,
  nowMs: number
): OpsStatusRow {
  if (!probe) {
    return {
      key,
      status: "unknown",
      lastGoodAt: null,
      signalAgeMs: null,
      reason: `No ${key} readiness signal is available.`,
      drilldown: { label: key === "supabase" ? "Run readiness probe" : "Run serving probe", href: key === "supabase" ? "/api/ready" : "/api/health" }
    };
  }
  checkedClock(probe.checkedAt, `${key}.checkedAt`);
  if (probe.lastReadyAt) checkedClock(probe.lastReadyAt, `${key}.lastReadyAt`);
  const status = statusForProbe(probe);
  return {
    key,
    status,
    lastGoodAt: probe.lastReadyAt ?? (status === "green" ? probe.checkedAt : null),
    signalAgeMs: signalAge(probe.checkedAt, nowMs),
    reason: probe.reason ?? `${key === "supabase" ? "Supabase readiness" : "Serving"} is ${probe.status}.`,
    drilldown: { label: key === "supabase" ? "Open readiness" : "Open health", href: key === "supabase" ? "/api/ready" : "/api/health" }
  };
}

function syncRow(dataset: HubDataset, input: BuildOpsStatusInput, nowMs: number): OpsStatusRow {
  const states = dataset.skillSyncStates.filter((row) => inScope(row, input));
  if (states.length === 0) {
    return {
      key: "sync", status: "unknown", lastGoodAt: null, signalAgeMs: null,
      reason: "No durable skill-sync signal is available.",
      drilldown: { label: "Open sync", href: "/app/skills" }
    };
  }
  const conflicts = states.filter((row) => row.status === "conflict");
  const pending = states.filter((row) => row.status !== "synced" && row.status !== "conflict");
  const status: OpsStatusRow["status"] = conflicts.length ? "red" : pending.length ? "amber" : "green";
  const latestSignal = newest(states.map((row) => row.updatedAt));
  return {
    key: "sync",
    status,
    lastGoodAt: newest(states.filter((row) => row.status === "synced").map((row) => row.lastSyncedAt)),
    signalAgeMs: signalAge(latestSignal, nowMs),
    reason: conflicts.length
      ? `${conflicts.length} skill sync conflict${conflicts.length === 1 ? "" : "s"} require resolution.`
      : pending.length
        ? `${pending.length} skill sync change${pending.length === 1 ? " is" : "s are"} pending.`
        : `${states.length} skill sync state${states.length === 1 ? " is" : "s are"} current.`,
    drilldown: { label: "Open sync", href: "/app/skills" }
  };
}

function latestJanitorReceipt(receipts: ToolCallReceipt[], schedule: WorkflowSchedule): ToolCallReceipt | undefined {
  return receipts
    .filter((row) => exactScope(row, schedule))
    .filter((row) => row.status === "executed" && row.toolName.startsWith("hub_janitor_"))
    .sort((left, right) => (right.completedAt ?? right.startedAt).localeCompare(left.completedAt ?? left.startedAt))[0];
}

function watchdogWithJanitorReceipt(
  dataset: HubDataset,
  schedule: WorkflowSchedule,
  now: string
): ScheduleWatchdogState {
  const receipt = schedule.targetKind === "janitor" ? latestJanitorReceipt(dataset.receipts, schedule) : undefined;
  if (!receipt || schedule.metadata?.schedulerLastSuccessAt) return readScheduleWatchdogState(schedule, now);
  return readScheduleWatchdogState({
    ...schedule,
    metadata: {
      ...(schedule.metadata ?? {}),
      schedulerLastSuccessAt: receipt.completedAt ?? receipt.startedAt
    }
  }, now);
}

function schedulerRow(dataset: HubDataset, input: BuildOpsStatusInput, now: string, nowMs: number): OpsStatusRow {
  const schedules = dataset.workflowSchedules.filter(
    (row) => row.status === "active" && Boolean(row.intervalMinutes) && inScope(row, input)
  );
  if (schedules.length === 0) {
    return {
      key: "scheduler-janitor", status: "unknown", lastGoodAt: null, signalAgeMs: null,
      reason: "No active recurring scheduler or janitor cadence is available.",
      drilldown: { label: "Open schedules", href: "/app/schedules" }
    };
  }
  const states = schedules.map((schedule) => ({ schedule, state: watchdogWithJanitorReceipt(dataset, schedule, now) }));
  const overdue = states.filter(({ state }) => state.overdue);
  const missed = states.filter(({ state }) => (state.missedTicks ?? 0) > 0 && !state.overdue);
  const status: OpsStatusRow["status"] = overdue.length ? "red" : missed.length ? "amber" : "green";
  const latestSignal = newest(states.flatMap(({ schedule, state }) => [state.lastAttemptAt, schedule.updatedAt]));
  return {
    key: "scheduler-janitor",
    status,
    lastGoodAt: newest(states.map(({ state }) => state.lastSuccessAt)),
    signalAgeMs: signalAge(latestSignal, nowMs),
    reason: overdue.length
      ? `${overdue.length} cadence${overdue.length === 1 ? " is" : "s are"} overdue by at least three ticks.`
      : missed.length
        ? `${missed.length} cadence${missed.length === 1 ? " has" : "s have"} missed fewer than three ticks.`
        : `${schedules.length} recurring cadence${schedules.length === 1 ? " is" : "s are"} on time.`,
    drilldown: { label: "Open schedules", href: "/app/schedules" }
  };
}

function fleetsRow(dataset: HubDataset, input: BuildOpsStatusInput, now: string, nowMs: number): OpsStatusRow {
  const tasks = dataset.workflowTasks.filter((row) => row.kind === "delegation" && inScope(row, input));
  if (tasks.length === 0) {
    return {
      key: "fleets", status: "unknown", lastGoodAt: null, signalAgeMs: null,
      reason: "No durable fleet task signal is available.",
      drilldown: { label: "Open fleets", href: "/app/agents" }
    };
  }
  const overview = buildFleetOverview({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    tasks,
    actors: dataset.actors,
    delegations: dataset.delegationRecords,
    messages: dataset.delegationMessages,
    runs: dataset.runs,
    runEvents: dataset.runEvents,
    now,
    quietAfterMinutes: input.fleetQuietAfterMinutes ?? DEFAULT_QUIET_AFTER_MINUTES
  });
  const hygiene = computeFleetHygiene({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    tasks,
    messages: dataset.delegationMessages,
    runs: dataset.runs,
    now,
    staleHours: input.fleetStaleHours ?? DEFAULT_FLEET_STALE_HOURS
  });
  const stale = hygiene.candidates.filter((row) => row.kind !== "expired-question");
  const status: OpsStatusRow["status"] = stale.length
    ? "red"
    : overview.stats.quietLanes > 0 || overview.stats.pendingQuestions > 0
      ? "amber"
      : "green";
  const latestSignal = newest([...overview.active, ...overview.settled].map((group) => group.lastActivityAt));
  const lastGoodAt = newest(overview.settled
    .filter((group) => group.outcome === "succeeded")
    .map((group) => group.completedAt ?? group.lastActivityAt));
  return {
    key: "fleets",
    status,
    lastGoodAt: lastGoodAt ?? (status === "green" ? latestSignal : null),
    signalAgeMs: signalAge(latestSignal, nowMs),
    reason: stale.length
      ? `${stale.length} stale fleet state${stale.length === 1 ? "" : "s"} require attention.`
      : overview.stats.quietLanes > 0
        ? `${overview.stats.quietLanes} live fleet lane${overview.stats.quietLanes === 1 ? " is" : "s are"} quiet.`
        : overview.stats.pendingQuestions > 0
          ? `${overview.stats.pendingQuestions} fleet question${overview.stats.pendingQuestions === 1 ? " is" : "s are"} pending.`
          : `${tasks.length} fleet lane signal${tasks.length === 1 ? " is" : "s are"} healthy.`,
    drilldown: { label: "Open fleets", href: "/app/agents" }
  };
}

function checkedThresholds(input: DependencyDegradationThresholds = {}): Required<DependencyDegradationThresholds> {
  const minObservations = input.minObservations ?? DEPENDENCY_ROLLUP_MIN_OBSERVATIONS;
  const amberRatio = input.amberRatio ?? 0.25;
  const redRatio = input.redRatio ?? 0.5;
  const maxObservations = input.maxObservations ?? DEPENDENCY_ROLLUP_MAX_OBSERVATIONS;
  if (!Number.isInteger(minObservations) || minObservations < 1) throw new Error("Dependency minObservations must be a positive integer.");
  if (!Number.isInteger(maxObservations) || maxObservations < minObservations) {
    throw new Error("Dependency maxObservations must be an integer at least minObservations.");
  }
  if (!Number.isFinite(amberRatio) || amberRatio < 0 || amberRatio > 1) throw new Error("Dependency amberRatio must be between 0 and 1.");
  if (!Number.isFinite(redRatio) || redRatio < amberRatio || redRatio > 1) {
    throw new Error("Dependency redRatio must be between amberRatio and 1.");
  }
  return { minObservations, amberRatio, redRatio, maxObservations };
}

export function recordDependencyDegradationObservation(
  store: MetricSnapshotStore,
  input: RecordDependencyDegradationInput
): MetricSnapshot[] {
  const rows: Array<{ dependency: "hydration" | "mem0"; outcome: DependencyObservationOutcome }> = [];
  if (input.hydration) rows.push({ dependency: "hydration", outcome: input.hydration });
  if (input.mem0 && input.mem0 !== "skipped") {
    rows.push({ dependency: "mem0", outcome: input.mem0 === "timeout" ? "degraded" : "executed" });
  }
  if (rows.length === 0) throw new Error("Dependency observation requires hydration or a non-skipped mem0 result.");
  const observedAt = input.observedAt ?? new Date().toISOString();
  checkedClock(observedAt, "dependency.observedAt");
  return appendMetricSnapshots(store, { workspaceId: input.workspaceId, projectId: input.projectId }, rows.map((row) => ({
    metricKey: DEPENDENCY_METRIC_KEY,
    dims: row,
    value: 1,
    window: "5m",
    runRef: input.runRef,
    source: "projection",
    recordedAt: observedAt
  })));
}

export function buildDependencyDegradationRollup(
  store: OpsStatusStore,
  input: Pick<BuildOpsStatusInput, "workspaceId" | "projectId" | "now" | "dependencyThresholds">
): DependencyDegradationRollup {
  const now = input.now ?? new Date().toISOString();
  const nowMs = checkedClock(now, "dependency.now");
  const thresholds = checkedThresholds(input.dependencyThresholds);
  const windowStart = nowMs - DEPENDENCY_ROLLUP_WINDOW_MS;
  const observations = store.snapshot().metricSnapshots
    .filter((row) => exactScope(row, input))
    .filter((row) => row.metricKey === DEPENDENCY_METRIC_KEY && row.window === "5m")
    .filter((row) => {
      const at = Date.parse(row.recordedAt);
      return Number.isFinite(at) && at >= windowStart && at <= nowMs;
    })
    .sort((left, right) => right.recordedAt.localeCompare(left.recordedAt) || right.id.localeCompare(left.id))
    .slice(0, thresholds.maxObservations);
  const degraded = observations.filter((row) => row.dims.outcome === "degraded");
  const executed = observations.filter((row) => row.dims.outcome === "executed");
  const totalCount = degraded.length + executed.length;
  const degradedRatio = totalCount ? degraded.length / totalCount : null;
  const meaningfulTraffic = totalCount >= thresholds.minObservations;
  const status: OpsStatusRow["status"] = !meaningfulTraffic
    ? "unknown"
    : degradedRatio! >= thresholds.redRatio
      ? "red"
      : degradedRatio! >= thresholds.amberRatio
        ? "amber"
        : "green";
  return {
    windowMs: DEPENDENCY_ROLLUP_WINDOW_MS,
    executedCount: executed.length,
    degradedCount: degraded.length,
    totalCount,
    degradedRatio,
    meaningfulTraffic,
    status,
    lastObservedAt: observations[0]?.recordedAt ?? null,
    lastGoodAt: executed[0]?.recordedAt ?? null
  };
}

function dependenciesRow(store: OpsStatusStore, input: BuildOpsStatusInput, nowMs: number): OpsStatusRow {
  const rollup = buildDependencyDegradationRollup(store, input);
  return {
    key: "dependencies",
    status: rollup.status,
    lastGoodAt: rollup.lastGoodAt,
    signalAgeMs: signalAge(rollup.lastObservedAt, nowMs),
    reason: !rollup.meaningfulTraffic
      ? `Dependency traffic is below the ${input.dependencyThresholds?.minObservations ?? DEPENDENCY_ROLLUP_MIN_OBSERVATIONS}-observation floor.`
      : `${rollup.degradedCount}/${rollup.totalCount} dependency responses degraded in the last five minutes.`,
    drilldown: { label: "Open dependency diagnostics", href: "/app/ops?focus=dependencies" }
  };
}

export async function buildOpsStatus(store: OpsStatusStore, input: BuildOpsStatusInput): Promise<OpsStatusRow[]> {
  if (!input.workspaceId) throw new Error("Ops status input.workspaceId is required.");
  const now = input.now ?? new Date().toISOString();
  const nowMs = checkedClock(now, "input.now");
  const dataset = store.snapshot();
  return [
    probeRow("serving", input.serving, nowMs),
    probeRow("supabase", input.supabaseReadiness, nowMs),
    syncRow(dataset, input, nowMs),
    schedulerRow(dataset, input, now, nowMs),
    fleetsRow(dataset, input, now, nowMs),
    dependenciesRow(store, input, nowMs)
  ];
}
