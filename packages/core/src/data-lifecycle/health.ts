import type { HubDataset, UUID } from "../types.js";
import type { AgentSurface, ToolCallReceipt } from "../types.js";
import { createReceipt, sha256 } from "../receipt.js";
import {
  appendMetricSnapshots,
  type MetricSnapshotStore
} from "../metric-snapshots.js";
import {
  inspectDataLifecycleRegistry,
  lifecycleDurableRelations,
  lifecycleLocalArtifactFamilies
} from "./registry.js";
import {
  LIFECYCLE_COST_SNAPSHOT_METRIC_KEYS,
  LIFECYCLE_LOGICAL_BYTES_METRIC_KEY,
  type LifecycleCostSnapshotPriorSample,
  type LifecycleCostSnapshotCoverage,
  type LifecycleCostSnapshotResult
} from "./cost-snapshot.js";
import { listColdTierManifests, type ColdTierManifest } from "./cold-tier.js";
import {
  findOrphanWorkflowTaskCreationReceipts,
  type OrphanWorkflowTaskCreationReceipts,
  type WorkflowTaskScanWindowSource
} from "./orphan-task-receipts.js";
import {
  lifecycleExecutionReceiptPolicyIdentityStatus,
  summarizeLifecycleStatus,
  type LifecycleExecution,
  type LifecycleHold,
  type LifecyclePlan
} from "./plan.js";
import {
  computeLifecycleExecutionReadout,
  lifecycleExecutionRuntimeFromStore,
  lifecycleTerminalEffects,
  LIFECYCLE_RUNTIME_ROWS_METRIC,
  type LifecycleExecutionReadout,
  type LifecycleExecutionRuntime
} from "./execution-readout.js";

/**
 * Re-exported so `@serai/core` exposes the pure cost-snapshot translator alongside the read model
 * that consumes it. `src/index.ts` already `export *`s this module.
 */
export * from "./cost-snapshot.js";
export * from "./execution-readout.js";

export type LifecycleAlertSeverity = "info" | "warning" | "critical";

export interface LifecycleAlert {
  id: string;
  severity: LifecycleAlertSeverity;
  title: string;
  detail: string;
  source: string;
  startedAt?: string;
}

export interface LifecycleAlertTransition {
  alertId: string;
  transition: "opened" | "ongoing" | "resolved";
  at: string;
}

export interface LifecycleEntryHealth {
  registryId: string;
  rows?: number;
  logicalBytes?: number;
  eligibleRows?: number;
  eligibleBytes?: number;
  blockedRows?: number;
  oldestEligibleAt?: string;
  purgeLagHours?: number;
  dailyGrowthPct?: number;
  sevenDayGrowthPct?: number;
  growthBudgetPct?: number;
  /** Storage observation clock; planning metrics must not make old growth evidence look fresh. */
  costRecordedAt?: string;
  recordedAt: string;
}

export interface LifecycleHostHealthInput {
  totalBytes: number;
  budgetBytes: number;
  eligibleBytes: number;
  blockedBytes: number;
  unresolvedDlq: number;
  recordedAt: string;
}

export interface LifecycleSlo {
  id: string;
  label: string;
  target: string;
  met: boolean;
  detail: string;
}

/** How the system-global relations that only `system-maintenance` authority can reclaim are covered. */
export type LifecycleSystemMaintenanceCadence = "not-required" | "observed" | "stale" | "unproven";

/**
 * The storage-outcome half of lifecycle health.
 *
 * "The job executed" and "storage is within budget" are different success conditions. Everything
 * here is derived from observed relation state (`lifecycle.entry.*`) and from what reclaim actually
 * moved — never from the existence of a plan receipt.
 */
export interface LifecycleOutcomeHealth {
  /** Relations present in the live cost snapshot for this scope. */
  observedRelations: number;
  /** Observed relations the checked-in registry does not classify at all. */
  unboundWriters: string[];
  /** Executable relations observed holding rows without fresh terminal execution in the loaded evidence. */
  inertWriters: string[];
  /** Relations whose positive seven-day byte derivative exceeds their budget. */
  relationsOverGrowthBudget: string[];
  /** Frozen plans that named eligible rows, whose window closed, and that reclaimed nothing. */
  stalledReclaimPlans: number;
  /** Logical rows removed in visible executions; settlement and integrity repairs are excluded. */
  reclaimedRows: number;
  /** Eligible rows named by the stalled plans above. */
  stalledEligibleRows: number;
  systemMaintenanceCadence: LifecycleSystemMaintenanceCadence;
}

export interface LifecycleHealthProjection {
  computedAt: string;
  status: "healthy" | "degraded" | "critical";
  registry: {
    policyVersion: string;
    policyHash: string;
    durableTables: number;
    localArtifacts: number;
    coverageComplete: boolean;
  };
  summary: {
    activeAlerts: number;
    criticalAlerts: number;
    dueRows: number;
    blockedRows: number;
    estimatedBytes: number | null;
    activeHolds: number;
    plans: number;
    executions: number;
    coldManifests: number;
    verifiedRestores: number;
    failedColdOperations: number;
    unboundDestructiveApplies: number;
    mismatchedDestructiveApplies: number;
  };
  alerts: LifecycleAlert[];
  alertTransitions: LifecycleAlertTransition[];
  slos: LifecycleSlo[];
  entryHealth: LifecycleEntryHealth[];
  /**
   * Optional ONLY so hand-built projection literals that predate the outcome half keep
   * typechecking. `computeLifecycleHealth` always populates it.
   */
  outcome?: LifecycleOutcomeHealth;
  /** Always populated by computeLifecycleHealth; optional for historical hand-built projections. */
  executionReadout?: LifecycleExecutionReadout;
  hostHealth?: LifecycleHostHealthInput;
  /** Exact page coverage of the relation-cost capture that produced this health observation. */
  relationCostCoverage?: LifecycleCostSnapshotCoverage;
  recentPlans: LifecyclePlan[];
  recentExecutions: LifecycleExecution[];
  activeHolds: LifecycleHold[];
  coldManifests: ColdTierManifest[];
}

export interface ComputeLifecycleHealthOptions {
  now?: string;
  previousAlertIds?: readonly string[];
  hostHealth?: LifecycleHostHealthInput;
  entryHealth?: LifecycleEntryHealth[];
  /** Present when this projection is computed from a freshly executed relation-cost capture. */
  relationCostCoverage?: LifecycleCostSnapshotCoverage;
  recentLimit?: number;
  /** Observed runtime support; omitted support stays unknown and never creates a hosted client. */
  executionRuntime?: LifecycleExecutionRuntime;
  /**
   * How long a terminal `system-maintenance` SQL execution stays fresh, in hours. The system-global
   * relations (`agent_enrollments`, `owner_api_keys`, `waitlist_signups`) carry no workspace id and
   * only that authority can reclaim them; past this window their cadence counts as missing.
   */
  systemMaintenanceCadenceHours?: number;
  /**
   * The store whose read produced `dataset`, used only to learn how its workflow-task view was
   * bounded. Omitted, the orphan scan reports `unknown` coverage and raises no windowing alert —
   * it never assumes a partial read was complete.
   */
  workflowTaskScanWindowSource?: WorkflowTaskScanWindowSource;
  /**
   * A scan already performed by an ASYNC caller (the janitor plan/apply), which can run the
   * targeted `receipt_id IS NULL` read this synchronous projection cannot. Passed, it is used
   * verbatim so the health alert and the plan item report the same coverage; omitted, health
   * falls back to scanning the hydrated dataset and labels that view honestly.
   */
  workflowTaskOrphanScan?: OrphanWorkflowTaskCreationReceipts;
}

export interface LifecycleHealthRecorderStore extends MetricSnapshotStore, WorkflowTaskScanWindowSource {
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
}

function exactScope(
  resource: { workspaceId: UUID; projectId?: UUID },
  scope: { workspaceId: UUID; projectId?: UUID }
): boolean {
  return resource.workspaceId === scope.workspaceId &&
    resource.projectId === scope.projectId;
}

function parsed(value: string, label: string): number {
  const result = Date.parse(value);
  if (!Number.isFinite(result)) throw new Error(`Lifecycle health ${label} must be an ISO timestamp.`);
  return result;
}

function latestLifecycleEntryMetrics(
  dataset: HubDataset,
  scope: { workspaceId: UUID; projectId?: UUID }
): LifecycleEntryHealth[] {
  const anonymousCostSnapshotCohort = Symbol("anonymous-cost-snapshot-cohort");
  const cohortProofMetricKeys = new Set([
    "lifecycle.entry.rows",
    LIFECYCLE_LOGICAL_BYTES_METRIC_KEY,
    "lifecycle.entry.growth_budget_pct"
  ]);
  const latest = new Map<string, Map<string, typeof dataset.metricSnapshots[number]>>();
  const costSnapshots = new Map<string, Array<typeof dataset.metricSnapshots[number]>>();
  for (const snapshot of dataset.metricSnapshots ?? []) {
    if (!exactScope(snapshot, scope) || !snapshot.metricKey.startsWith("lifecycle.entry.")) continue;
    const registryId = typeof snapshot.dims.registryId === "string"
      ? snapshot.dims.registryId
      : undefined;
    if (!registryId) continue;
    if (LIFECYCLE_COST_SNAPSHOT_METRIC_KEYS.includes(snapshot.metricKey)) {
      const bucket = costSnapshots.get(registryId) ?? [];
      bucket.push(snapshot);
      costSnapshots.set(registryId, bucket);
    }
    const byMetric = latest.get(registryId) ?? new Map();
    const prior = byMetric.get(snapshot.metricKey);
    if (!prior || snapshot.recordedAt > prior.recordedAt) {
      byMetric.set(snapshot.metricKey, snapshot);
      latest.set(registryId, byMetric);
    }
  }
  return [...latest.entries()]
    .map(([registryId, byMetric]): LifecycleEntryHealth => {
      const value = (metricKey: string) => byMetric.get(metricKey)?.value;
      const registryCostSnapshots = costSnapshots.get(registryId) ?? [];
      const costSnapshotCohortAt = registryCostSnapshots
        .map((snapshot) => snapshot.recordedAt)
        .sort()
        .at(-1);
      const topCostSnapshots = registryCostSnapshots.filter((snapshot) =>
        snapshot.recordedAt === costSnapshotCohortAt);
      const cohortIdentity = (snapshot: typeof dataset.metricSnapshots[number]) =>
        snapshot.runRef?.trim() || anonymousCostSnapshotCohort;
      const topCohortRunRefs = new Set(topCostSnapshots.map(cohortIdentity));
      const anonymousCohortMultiplicity = topCohortRunRefs.has(anonymousCostSnapshotCohort)
        ? Math.max(
            1,
            ...[...cohortProofMetricKeys].map((metricKey) => topCostSnapshots.filter((snapshot) =>
              snapshot.metricKey === metricKey && cohortIdentity(snapshot) === anonymousCostSnapshotCohort).length)
          )
        : 0;
      const namedCohortCount = [...topCohortRunRefs].filter((runRef) =>
        runRef !== anonymousCostSnapshotCohort).length;
      const topCohortMultiplicity = namedCohortCount + anonymousCohortMultiplicity;
      const ambiguousTopCohort = topCohortMultiplicity > 1;
      const costSnapshotValue = (
        metricKey: string,
        currentCohortOnly = false
      ): number | undefined => {
        const cohortSnapshots = topCostSnapshots.filter((snapshot) => snapshot.metricKey === metricKey);
        if (cohortSnapshots.length > 0) {
          const cohortValues = new Set(cohortSnapshots.map((snapshot) => snapshot.value));
          if (cohortValues.size !== 1) return undefined;
          if (ambiguousTopCohort) {
            const representedCohorts = new Set(cohortSnapshots.map(cohortIdentity));
            if ([...topCohortRunRefs].some((runRef) => !representedCohorts.has(runRef))) {
              return undefined;
            }
            const anonymousMetricCount = cohortSnapshots.filter((snapshot) =>
              cohortIdentity(snapshot) === anonymousCostSnapshotCohort).length;
            if (anonymousMetricCount !== anonymousCohortMultiplicity) return undefined;
          }
          return cohortSnapshots[0]!.value;
        }
        // With no temporal order between equal timestamps, an absent value cannot be borrowed
        // from one identified cohort and attributed to another. A completely empty anonymous
        // emission leaves no persisted row, so it remains unobservable without a capture id.
        if (currentCohortOnly || ambiguousTopCohort) return undefined;
        return value(metricKey);
      };
      const recordedAt = [...byMetric.values()]
        .map((snapshot) => snapshot.recordedAt)
        .sort()
        .at(-1)!;
      return {
        registryId,
        rows: costSnapshotValue("lifecycle.entry.rows"),
        logicalBytes: costSnapshotValue("lifecycle.entry.logical_bytes"),
        eligibleRows: value("lifecycle.entry.eligible_rows"),
        eligibleBytes: value("lifecycle.entry.eligible_bytes"),
        blockedRows: value("lifecycle.entry.blocked_rows"),
        purgeLagHours: value("lifecycle.entry.purge_lag_hours"),
        dailyGrowthPct: costSnapshotValue("lifecycle.entry.daily_growth_pct", true),
        sevenDayGrowthPct: costSnapshotValue("lifecycle.entry.seven_day_growth_pct", true),
        growthBudgetPct: costSnapshotValue("lifecycle.entry.growth_budget_pct"),
        costRecordedAt: costSnapshotCohortAt,
        recordedAt
      };
    })
    .sort((left, right) => left.registryId.localeCompare(right.registryId));
}

/**
 * Every prior `lifecycle.entry.logical_bytes` observation in scope, newest first.
 *
 * Pure: dataset in, array out. The host caller hands the result to
 * `buildLifecycleCostSnapshotMetrics` so the growth derivatives have a real baseline instead of a
 * fabricated zero.
 */
export function lifecycleCostSnapshotPriorSamples(
  dataset: HubDataset,
  scope: { workspaceId: UUID; projectId?: UUID }
): LifecycleCostSnapshotPriorSample[] {
  return (dataset.metricSnapshots ?? [])
    .filter((snapshot) =>
      exactScope(snapshot, scope) &&
      snapshot.metricKey === LIFECYCLE_LOGICAL_BYTES_METRIC_KEY &&
      typeof snapshot.dims.registryId === "string" &&
      Number.isFinite(snapshot.value))
    .map((snapshot): LifecycleCostSnapshotPriorSample => ({
      registryId: snapshot.dims.registryId as string,
      logicalBytes: snapshot.value,
      recordedAt: snapshot.recordedAt
    }))
    .sort((left, right) => right.recordedAt.localeCompare(left.recordedAt));
}

/**
 * Project a freshly built cost snapshot straight into `entryHealth`, so a host caller that just
 * fetched Q10 can compute health on this observation without a round-trip through the store.
 * Values the snapshot could not measure stay `undefined` — they are never zero-filled.
 */
export function lifecycleEntryHealthFromCostSnapshot(
  snapshot: LifecycleCostSnapshotResult
): LifecycleEntryHealth[] {
  return snapshot.relations
    .map((relation): LifecycleEntryHealth => ({
      registryId: relation.registryId,
      rows: relation.rows,
      logicalBytes: relation.logicalBytes,
      dailyGrowthPct: relation.dailyGrowthPct,
      sevenDayGrowthPct: relation.sevenDayGrowthPct,
      growthBudgetPct: relation.growthBudgetPct,
      costRecordedAt: snapshot.capturedAt,
      recordedAt: snapshot.capturedAt
    }))
    .sort((left, right) => left.registryId.localeCompare(right.registryId));
}

function metricHostHealth(
  dataset: HubDataset,
  scope: { workspaceId: UUID; projectId?: UUID }
): LifecycleHostHealthInput | undefined {
  const keys = new Map<string, typeof dataset.metricSnapshots[number]>();
  for (const snapshot of dataset.metricSnapshots ?? []) {
    if (!exactScope(snapshot, scope) || !snapshot.metricKey.startsWith("lifecycle.host.")) continue;
    const prior = keys.get(snapshot.metricKey);
    if (!prior || snapshot.recordedAt > prior.recordedAt) keys.set(snapshot.metricKey, snapshot);
  }
  const total = keys.get("lifecycle.host.total_bytes");
  const budget = keys.get("lifecycle.host.budget_bytes");
  const eligible = keys.get("lifecycle.host.eligible_bytes");
  const blocked = keys.get("lifecycle.host.blocked_bytes");
  const dlq = keys.get("lifecycle.host.unresolved_dlq");
  if (!total || !budget || !eligible || !blocked || !dlq) return undefined;
  return {
    totalBytes: total.value,
    budgetBytes: budget.value,
    eligibleBytes: eligible.value,
    blockedBytes: blocked.value,
    unresolvedDlq: dlq.value,
    recordedAt: [total, budget, eligible, blocked, dlq]
      .map((item) => item.recordedAt)
      .sort()
      .at(-1)!
  };
}

export function transitionLifecycleAlerts(
  previousAlertIds: readonly string[],
  currentAlerts: readonly LifecycleAlert[],
  at: string
): LifecycleAlertTransition[] {
  parsed(at, "alert transition clock");
  const previous = new Set(previousAlertIds);
  const current = new Set(currentAlerts.map((alert) => alert.id));
  return [
    ...currentAlerts.map((alert): LifecycleAlertTransition => ({
      alertId: alert.id,
      transition: previous.has(alert.id) ? "ongoing" : "opened",
      at
    })),
    ...[...previous]
      .filter((id) => !current.has(id))
      .sort()
      .map((alertId): LifecycleAlertTransition => ({
        alertId,
        transition: "resolved",
        at
      }))
  ].sort((left, right) => left.alertId.localeCompare(right.alertId));
}

function previousLifecycleAlertIds(
  dataset: HubDataset,
  scope: { workspaceId: UUID; projectId?: UUID }
): string[] {
  const latest = dataset.receipts
    .filter((receipt) =>
      exactScope(receipt, scope) &&
      receipt.toolName === "hub_lifecycle_health_snapshot" &&
      Array.isArray(receipt.metadata?.lifecycleActiveAlertIds)
    )
    .sort((left, right) =>
      (right.completedAt ?? right.startedAt).localeCompare(left.completedAt ?? left.startedAt)
    )[0];
  return (latest?.metadata?.lifecycleActiveAlertIds as unknown[] | undefined)
    ?.filter((value): value is string => typeof value === "string")
    .sort() ?? [];
}

function lifecycleRelationCostCoverageFromReceipt(
  receipt: ToolCallReceipt
): LifecycleCostSnapshotCoverage | undefined {
  const snapshot = receipt.metadata?.lifecycleHealthSnapshot;
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return undefined;
  const coverage = (snapshot as Record<string, unknown>).relationCostCoverage;
  if (!coverage || typeof coverage !== "object" || Array.isArray(coverage)) return undefined;
  const row = coverage as Record<string, unknown>;
  if (
    typeof row.complete !== "boolean" ||
    typeof row.observedRows !== "number" || !Number.isFinite(row.observedRows) ||
    typeof row.observedRelations !== "number" || !Number.isFinite(row.observedRelations) ||
    !(row.totalRelations === null || (
      typeof row.totalRelations === "number" && Number.isFinite(row.totalRelations)
    ))
  ) return undefined;
  return {
    complete: row.complete,
    observedRows: row.observedRows,
    observedRelations: row.observedRelations,
    totalRelations: row.totalRelations
  };
}

/** Latest actual relation capture state; unrelated health snapshots cannot resolve it. */
function latestLifecycleRelationCostCoverage(
  dataset: HubDataset,
  scope: { workspaceId: UUID; projectId?: UUID }
): LifecycleCostSnapshotCoverage | undefined {
  for (const receipt of dataset.receipts
    .filter((candidate) =>
      exactScope(candidate, scope) &&
      candidate.toolName === "hub_lifecycle_health_snapshot"
    )
    .sort((left, right) =>
      (right.completedAt ?? right.startedAt).localeCompare(left.completedAt ?? left.startedAt)
    )) {
    const coverage = lifecycleRelationCostCoverageFromReceipt(receipt);
    if (coverage) return coverage;
  }
  return undefined;
}

export function recordLifecycleHealthOnStore(
  store: LifecycleHealthRecorderStore,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    surface?: AgentSurface;
    now?: string;
    /**
     * Freshly observed outcome inputs. Omitted, both fall back to the newest `lifecycle.entry.*` /
     * `lifecycle.host.*` metric snapshots already in the store; a host caller that just fetched a
     * cost snapshot passes them here so health is computed on this observation, not the last one.
     */
    entryHealth?: LifecycleEntryHealth[];
    hostHealth?: LifecycleHostHealthInput;
    relationCostCoverage?: LifecycleCostSnapshotCoverage;
    systemMaintenanceCadenceHours?: number;
    /** A targeted orphan scan the async caller already ran; see ComputeLifecycleHealthOptions. */
    workflowTaskOrphanScan?: OrphanWorkflowTaskCreationReceipts;
    /**
     * The lifecycle execution this snapshot observes after apply. Stamped on the receipt so an
     * idempotent apply retry can tell whether the post-apply observation already landed.
     */
    lifecycleExecutionId?: UUID;
    /** Receipt idempotency key; the post-apply observation is keyed per execution. */
    idempotencyKey?: string;
  }
): { projection: LifecycleHealthProjection; receipt: ToolCallReceipt } {
  const now = input.now ?? new Date().toISOString();
  const projection = computeLifecycleHealth(store.snapshot(), input, {
    now,
    previousAlertIds: previousLifecycleAlertIds(store.snapshot(), input),
    entryHealth: input.entryHealth,
    hostHealth: input.hostHealth,
    relationCostCoverage: input.relationCostCoverage,
    systemMaintenanceCadenceHours: input.systemMaintenanceCadenceHours,
    // The recorder holds the store, so this is the one place that can tell a complete
    // workflow-task scan from a windowed one. Passing the store itself keeps the detector honest
    // instead of letting it assume the dataset is the whole relation.
    workflowTaskScanWindowSource: store,
    workflowTaskOrphanScan: input.workflowTaskOrphanScan,
    executionRuntime: lifecycleExecutionRuntimeFromStore(store)
  });
  const outcome = projection.outcome;
  appendMetricSnapshots(store, input, [
    // Local growth is a different series from a hosted relation-size capture. Partial loaded
    // windows are not persisted as complete baselines, and no byte/file-size claim is invented.
    ...(projection.executionReadout?.relations.flatMap((entry) => entry.localRuntime?.coverage === "loaded-view"
      ? [{ metricKey: LIFECYCLE_RUNTIME_ROWS_METRIC, value: entry.localRuntime.loadedRows,
        dims: { registryId: entry.registryId, backendKind: entry.localRuntime.backendKind }, window: "point", recordedAt: now }]
      : []) ?? []),
    { metricKey: "lifecycle.health.active_alerts", value: projection.summary.activeAlerts, window: "point", recordedAt: now },
    { metricKey: "lifecycle.health.critical_alerts", value: projection.summary.criticalAlerts, window: "point", recordedAt: now },
    { metricKey: "lifecycle.health.due_rows", value: projection.summary.dueRows, window: "point", recordedAt: now },
    { metricKey: "lifecycle.health.blocked_rows", value: projection.summary.blockedRows, window: "point", recordedAt: now },
    { metricKey: "lifecycle.health.failed_cold_operations", value: projection.summary.failedColdOperations, window: "point", recordedAt: now },
    // Outcome history, so a regression in reclaim or coverage is visible without replaying alerts.
    ...(outcome ? [
      { metricKey: "lifecycle.health.stalled_reclaim_plans", value: outcome.stalledReclaimPlans, window: "point", recordedAt: now },
      { metricKey: "lifecycle.health.reclaimed_rows", value: outcome.reclaimedRows, window: "point", recordedAt: now },
      { metricKey: "lifecycle.health.unbound_writers", value: outcome.unboundWriters.length, window: "point", recordedAt: now },
      { metricKey: "lifecycle.health.inert_writers", value: outcome.inertWriters.length, window: "point", recordedAt: now },
      { metricKey: "lifecycle.health.relations_over_growth_budget", value: outcome.relationsOverGrowthBudget.length, window: "point", recordedAt: now }
    ] : []),
    ...(input.relationCostCoverage ? [{
      metricKey: "lifecycle.health.relation_cost_capture_complete",
      value: input.relationCostCoverage.complete ? 1 : 0,
      window: "point",
      recordedAt: now
    }] : [])
  ]);
  const activeAlertIds = projection.alerts.map((alert) => alert.id).sort();
  const safeSnapshot = {
    policyVersion: projection.registry.policyVersion,
    policyHash: projection.registry.policyHash,
    status: projection.status,
    activeAlertIds,
    transitions: projection.alertTransitions,
    summary: projection.summary,
    outcome: projection.outcome,
    executionReadout: projection.executionReadout ? {
      runtime: projection.executionReadout.runtime,
      summary: projection.executionReadout.summary,
      evidenceCoverage: projection.executionReadout.evidenceCoverage
    } : undefined,
    relationCostCoverage: projection.relationCostCoverage,
    slos: projection.slos.map((slo) => ({ id: slo.id, met: slo.met }))
  };
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_lifecycle_health_snapshot",
    riskLevel: "read",
    status: "executed",
    completedAt: now,
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    outputHash: sha256(safeSnapshot),
    input: {
      surface: input.surface,
      computedAt: now,
      policyVersion: projection.registry.policyVersion,
      policyHash: projection.registry.policyHash
    },
    metadata: {
      policyVersion: projection.registry.policyVersion,
      policyHash: projection.registry.policyHash,
      lifecycleHealthSnapshot: safeSnapshot,
      lifecycleActiveAlertIds: activeAlertIds,
      lifecycleAlertTransitions: projection.alertTransitions,
      ...(input.lifecycleExecutionId ? { lifecycleExecutionId: input.lifecycleExecutionId } : {})
    }
  }));
  return { projection, receipt };
}

export function computeLifecycleHealth(
  dataset: HubDataset,
  scope: { workspaceId: UUID; projectId?: UUID },
  options: ComputeLifecycleHealthOptions = {}
): LifecycleHealthProjection {
  const computedAt = options.now ?? new Date().toISOString();
  const nowMs = parsed(computedAt, "clock");
  const limit = Math.max(1, Math.min(50, options.recentLimit ?? 10));
  const registry = inspectDataLifecycleRegistry();
  const registeredDurable = registry.entries
    .filter((entry) => entry.storeKind === "supabase-table")
    .map((entry) => entry.relation)
    .filter((relation): relation is string => Boolean(relation));
  const coverageComplete =
    registeredDurable.length === lifecycleDurableRelations.length &&
    new Set(registeredDurable).size === registeredDurable.length &&
    lifecycleDurableRelations.every((relation) => registeredDurable.includes(relation));
  const status = summarizeLifecycleStatus(dataset, scope, computedAt);
  const cold = listColdTierManifests(dataset, scope);
  const entryHealth = options.entryHealth ?? latestLifecycleEntryMetrics(dataset, scope);
  const hostHealth = options.hostHealth ?? metricHostHealth(dataset, scope);
  const relationCostCoverage = options.relationCostCoverage ??
    latestLifecycleRelationCostCoverage(dataset, scope);
  const executionReadout = computeLifecycleExecutionReadout(dataset, scope, {
    now: computedAt,
    runtime: options.executionRuntime,
    growth: entryHealth,
    plans: status.plans,
    executions: status.executions
  });
  const alerts: LifecycleAlert[] = [];
  const addAlert = (alert: LifecycleAlert) => alerts.push(alert);
  if (relationCostCoverage && !relationCostCoverage.complete) {
    addAlert({
      id: "relation-cost-capture-incomplete",
      severity: "critical",
      title: "Relation-cost capture is incomplete",
      detail: `${relationCostCoverage.observedRows} of ${relationCostCoverage.totalRelations ?? "unknown"} ` +
        "reported relations were observed; partial storage metrics were refused.",
      source: "db-cost-snapshot-v1"
    });
  }
  const destructiveApplyReceipts = dataset.receipts.filter((receipt) =>
    exactScope(receipt, scope) &&
    receipt.toolName === "hub_lifecycle_apply" &&
    ["executed", "failed"].includes(receipt.status)
  );
  const missingIdentityApplies = destructiveApplyReceipts.filter((receipt) =>
    lifecycleExecutionReceiptPolicyIdentityStatus(receipt) === "missing"
  );
  const mismatchedIdentityApplies = destructiveApplyReceipts.filter((receipt) =>
    lifecycleExecutionReceiptPolicyIdentityStatus(receipt) === "mismatched"
  );

  const janitorSchedules = (dataset.workflowSchedules ?? [])
    .filter((schedule) =>
      exactScope(schedule, scope) &&
      schedule.targetKind === "janitor" &&
      schedule.status === "active"
    );
  if (janitorSchedules.length === 0) {
    addAlert({
      id: "schedule-missing",
      severity: "warning",
      title: "Lifecycle schedule is missing",
      detail: "No active janitor cadence exists for this exact scope.",
      source: "workflow_schedules"
    });
  }
  for (const schedule of janitorSchedules) {
    const intervalMs = Math.max(1, schedule.intervalMinutes ?? 1440) * 60_000;
    const nextRunMs = parsed(schedule.nextRunAt, `schedule ${schedule.id} nextRunAt`);
    if (nowMs > nextRunMs + intervalMs) {
      addAlert({
        id: `schedule-missed:${schedule.id}`,
        severity: "critical",
        title: "Lifecycle schedule missed",
        detail: `${schedule.name} is more than one interval overdue.`,
        source: "workflow_schedules",
        startedAt: schedule.nextRunAt
      });
    }
  }

  // Integrity, not storage: a workflow task whose creation receipt is missing still occupies its
  // row and is never reclaimed (workflow_tasks is a retain relation), so no byte-budget signal can
  // ever surface it. It shows up here or nowhere.
  const orphanTaskReceipts = options.workflowTaskOrphanScan
    ?? findOrphanWorkflowTaskCreationReceipts(dataset, scope, {
      scanWindowSource: options.workflowTaskScanWindowSource
    });
  // A partial scan is any scan that could not see the whole relation — `windowed` (the cutoff
  // dropped the old terminal rows) as much as `truncated` (the row window filled). Both make the
  // orphan count a floor. Only `complete` is a total.
  const orphanScanPartial =
    orphanTaskReceipts.scanCoverage === "truncated" || orphanTaskReceipts.scanCoverage === "windowed";
  const orphanScanBound = orphanTaskReceipts.scanCoverage === "truncated"
    ? `a ${orphanTaskReceipts.scanWindow?.terminalWindow ?? 0}-row terminal window`
    : `an \`updated_at >= ${orphanTaskReceipts.scanWindow?.terminalCutoff ?? "cutoff"}\` terminal cutoff`;
  if (orphanTaskReceipts.orphanTaskIds.length > 0) {
    addAlert({
      id: "orphan-workflow-task-creation-receipts",
      severity: "warning",
      title: "Workflow tasks are missing their creation receipt",
      detail: (orphanTaskReceipts.targetedScan
        ? `${orphanTaskReceipts.orphanTaskIds.length} workflow task(s) in this scope carry no ` +
          "creation-receipt pointer (complete targeted scan). "
        : `${orphanTaskReceipts.orphanTaskIds.length} of ${orphanTaskReceipts.scannedTasks} visible ` +
          "workflow task(s) carry no creation-receipt pointer. ") +
        "Plan the janitor and apply the `table:workflow_tasks` repair item to rebuild the " +
        "evidence; no row is removed." +
        (orphanScanPartial
          ? ` The scan was bounded by ${orphanScanBound}, so that count is a floor, not a total.`
          : ""),
      source: "workflow_tasks"
    });
  } else if (orphanScanPartial) {
    // The masquerade this exists to stop: the orphans are the OLDEST rows, and BOTH bounds on a
    // hydrated read discard exactly those — the newest-first row window, and the `updated_at`
    // cutoff that no window size can widen. Zero visible orphans off either is an unproven claim.
    addAlert({
      id: "orphan-workflow-task-scan-windowed",
      severity: "info",
      title: "Orphan workflow-task scan was windowed",
      detail: `No orphaned creation receipt is visible, but the scan only saw ` +
        `${orphanTaskReceipts.scannedTasks} task(s) under ${orphanScanBound}. The oldest rows ` +
        "— where orphans live — were not read, so this scope is unproven rather than clean. " +
        (orphanTaskReceipts.scanCoverage === "truncated"
          ? "Raise SERAI_REFRESH_ROW_WINDOW_WORKFLOW_TASKS and re-plan before trusting a zero."
          : "No row-window size widens a date cutoff: re-plan on a backend that supports the " +
            "targeted orphan read before trusting a zero."),
      source: "workflow_tasks"
    });
  }

  if (status.expiredUnappliedPlans > 0) {
    addAlert({
      id: "expired-unapplied-plans",
      severity: "warning",
      title: "Lifecycle plans expired without apply",
      detail: `${status.expiredUnappliedPlans} frozen plan(s) expired without a matching execution.`,
      source: "tool_call_receipts",
      startedAt: status.plans.find((plan) => Date.parse(plan.expiresAt) <= nowMs)?.expiresAt
    });
  }
  if (missingIdentityApplies.length > 0) {
    addAlert({
      id: "destructive-apply-policy-identity-missing",
      severity: "critical",
      title: "Destructive apply evidence lacks policy identity",
      detail: `${missingIdentityApplies.length} terminal apply receipt(s) are missing ` +
        `${registry.policyVersion}@${registry.policyHash} identity evidence and are re-plan-only.`,
      source: "tool_call_receipts"
    });
  }
  if (mismatchedIdentityApplies.length > 0) {
    addAlert({
      id: "destructive-apply-policy-identity-mismatched",
      severity: "critical",
      title: "Destructive apply evidence has stale policy identity",
      detail: `${mismatchedIdentityApplies.length} terminal apply receipt(s) do not match ` +
        `${registry.policyVersion}@${registry.policyHash} and are re-plan-only.`,
      source: "tool_call_receipts"
    });
  }
  const latestExecution = status.latestExecution;
  if (latestExecution && latestExecution.status !== "succeeded") {
    addAlert({
      id: `apply-${latestExecution.status}:${latestExecution.id}`,
      severity: latestExecution.status === "failed" ? "critical" : "warning",
      title: `Latest lifecycle apply ${latestExecution.status}`,
      detail: `${latestExecution.totals.failed} step(s) failed and ${latestExecution.totals.blocked} were blocked.`,
      source: "tool_call_receipts",
      startedAt: latestExecution.completedAt
    });
  }

  for (const manifest of cold) {
    if (["upload-failed", "restore-failed", "drop-failed"].includes(manifest.status)) {
      addAlert({
        id: `cold-${manifest.status}:${manifest.id}`,
        severity: "critical",
        title: `Cold-tier ${manifest.status.replace("-", " ")}`,
        detail: `${manifest.registryId} ${manifest.partitionKey} remains hot and locked.`,
        source: "cold-tier-manifest",
        startedAt: manifest.lastRestore?.verifiedAt ?? manifest.sealedAt
      });
    } else if (manifest.status === "upload-verified" && nowMs - Date.parse(manifest.sealedAt) > 24 * 60 * 60_000) {
      addAlert({
        id: `cold-restore-due:${manifest.id}`,
        severity: "warning",
        title: "Cold-tier restore drill is due",
        detail: `${manifest.registryId} ${manifest.partitionKey} has a verified upload but no verified restore.`,
        source: "cold-tier-manifest",
        startedAt: manifest.sealedAt
      });
    }
  }

  // --- Storage outcome ---------------------------------------------------------------------
  // Lifecycle health is a conjunction: control-plane integrity AND the storage outcome. "The job
  // executed" and "storage is within budget" are different success conditions; a plan proves
  // neither. Everything below is derived from observed relation state and terminal execution,
  // what reclaim actually moved, so an alert stays open until the cause clears.
  const classifiedRegistryIds = new Set(registry.entries.map((entry) => entry.id));
  const durableEntries = registry.entries.filter((entry) => entry.storeKind === "supabase-table");
  const reclaimClassifiedIds = new Set(
    durableEntries.filter((entry) => entry.terminalPath.kind === "executable").map((entry) => entry.id)
  );
  // System-global relations carry no workspace id and only `system-maintenance` authority can
  // reclaim them — and that authority REFUSES a project scope (janitor.ts:236). Judging the cadence
  // from inside a project scope would raise an alarm no plan in that scope could ever clear, so the
  // question only exists at workspace/system level.
  const systemMaintenanceIds = new Set(
    scope.projectId
      ? []
      : durableEntries
          .filter((entry) => entry.scope.kind === "system-global" && entry.terminalPath.kind === "executable")
          .map((entry) => entry.id)
  );
  const readoutByRegistryId = new Map(executionReadout.relations.map((entry) => [entry.registryId, entry]));
  const unboundWriters = entryHealth
    .filter((entry) => !classifiedRegistryIds.has(entry.registryId))
    .map((entry) => entry.registryId)
    .sort();
  // A plan is not terminal evidence. Explicit retention is exempt; an executable relation
  // remains unproven until a matching terminal operation is visible and fresh.
  const inertWriters = entryHealth
        .filter((entry) =>
          reclaimClassifiedIds.has(entry.registryId) &&
          (entry.rows ?? 0) > 0 &&
          !readoutByRegistryId.get(entry.registryId)?.paths.some((path) => path.terminalFreshness === "fresh"))
        .map((entry) => entry.registryId)
        .sort();
  const executionsByPlan = new Map<string, LifecycleExecution[]>();
  for (const execution of status.executions) {
    const applied = executionsByPlan.get(execution.planId) ?? [];
    applied.push(execution);
    executionsByPlan.set(execution.planId, applied);
  }
  const plansById = new Map(status.plans.map((plan) => [plan.id, plan]));
  const reclaimedUnits = (executions: readonly LifecycleExecution[]): number =>
    executions.reduce((sum, execution) => {
      const plan = plansById.get(execution.planId);
      if (!plan || plan.hash !== execution.planHash) return sum;
      return sum + execution.items.reduce((itemSum, result) => {
        const item = plan.items.find((candidate) => candidate.id === result.planItemId && candidate.registryId === result.registryId);
        return itemSum + (item?.applyEnabled ? lifecycleTerminalEffects(item, result).removedRows : 0);
      }, 0);
    }, 0);
  const reclaimedRows = reclaimedUnits(status.executions);
  // A frozen plan that named eligible rows, whose window closed, and whose applies reclaimed
  // nothing. Scoped per plan so an unrelated successful reclaim cannot mask this one.
  const stalledReclaimPlans = status.plans.filter((plan) => {
    if (!plan.items.some((item) => item.eligibleRows > 0 && lifecycleTerminalEffects(item, {
      deleted: 1, compacted: 0, estimatedReusableBytes: null
    }).removedRows > 0)) return false;
    const expiresMs = Date.parse(plan.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs > nowMs) return false;
    return reclaimedUnits(executionsByPlan.get(plan.id) ?? []) === 0;
  });
  const stalledEligibleRows = stalledReclaimPlans.reduce((sum, plan) => sum + plan.totals.eligibleRows, 0);
  const systemMaintenanceCadenceMs = Math.max(1, options.systemMaintenanceCadenceHours ?? 168) * 60 * 60_000;
  const successfulSystemIds = new Set<string>();
  for (const execution of status.executions) {
    const plan = plansById.get(execution.planId);
    if (!plan || plan.hash !== execution.planHash || plan.authority.kind !== "system-maintenance") continue;
    const completedMs = Date.parse(execution.completedAt);
    if (Number.isFinite(completedMs) && completedMs <= nowMs && nowMs - completedMs <= systemMaintenanceCadenceMs) {
      for (const result of execution.items) {
        const item = plan.items.find((candidate) => candidate.id === result.planItemId);
        if (item?.applyEnabled && typeof item.metadata?.databaseStep === "string" && result.failed === 0 && result.blocked === 0 &&
          item.registryId === result.registryId) successfulSystemIds.add(item.registryId);
      }
    }
  }
  const accumulatingSystemRelations = entryHealth
    .filter((entry) => systemMaintenanceIds.has(entry.registryId) && (entry.rows ?? 0) > 0)
    .map((entry) => entry.registryId)
    .sort();
  const systemMaintenanceFresh = (accumulatingSystemRelations.length > 0 ? accumulatingSystemRelations : [...systemMaintenanceIds])
    .every((registryId) => successfulSystemIds.has(registryId));
  const systemMaintenanceCadence: LifecycleSystemMaintenanceCadence = systemMaintenanceIds.size === 0
    ? "not-required"
    : systemMaintenanceFresh
      ? "observed"
      : accumulatingSystemRelations.length > 0
        ? "stale"
        : "unproven";
  const overGrowthBudget = entryHealth.filter((entry) =>
    entry.sevenDayGrowthPct !== undefined &&
    entry.growthBudgetPct !== undefined &&
    // "Positive derivative beyond budget": a shrinking relation is reclaim working, not a fault.
    entry.sevenDayGrowthPct > 0 &&
    entry.sevenDayGrowthPct > entry.growthBudgetPct);
  const outcome: LifecycleOutcomeHealth = {
    observedRelations: entryHealth.length,
    unboundWriters,
    inertWriters,
    relationsOverGrowthBudget: overGrowthBudget.map((entry) => entry.registryId).sort(),
    stalledReclaimPlans: stalledReclaimPlans.length,
    reclaimedRows,
    stalledEligibleRows,
    systemMaintenanceCadence
  };

  const nameSome = (ids: readonly string[]): string =>
    ids.length <= 5 ? ids.join(", ") : `${ids.slice(0, 5).join(", ")} and ${ids.length - 5} more`;

  for (const entry of overGrowthBudget) {
    addAlert({
      id: `growth-budget:${entry.registryId}`,
      // Critical: storage that outruns its budget is the outcome failure this read model exists
      // to catch, and it stays open until the derivative comes back inside budget.
      severity: "critical",
      title: "Lifecycle growth budget exceeded",
      detail: `${entry.registryId} grew ${entry.sevenDayGrowthPct}% in seven days against a ${entry.growthBudgetPct}% budget.`,
      source: "metric_snapshots",
      startedAt: entry.recordedAt
    });
  }
  if (unboundWriters.length > 0) {
    addAlert({
      id: "registry-unbound-writers",
      severity: "critical",
      title: "Live relations are unbound by the lifecycle registry",
      detail: `${unboundWriters.length} observed relation(s) are classified by nothing: ${nameSome(unboundWriters)}.`,
      source: "metric_snapshots",
      startedAt: entryHealth.map((entry) => entry.recordedAt).sort().at(0)
    });
  }
  if (inertWriters.length > 0) {
    addAlert({
      id: "registry-inert-writers",
      severity: "critical",
      title: "Classified relations are inert",
      detail: `${inertWriters.length} executable relation(s) hold rows without fresh terminal execution evidence ` +
        `in the loaded scope: ${nameSome(inertWriters)}. A plan does not clear this gap.`,
      source: "metric_snapshots",
      startedAt: entryHealth.map((entry) => entry.recordedAt).sort().at(0)
    });
  }
  if (systemMaintenanceCadence === "stale") {
    addAlert({
      id: "system-maintenance-cadence-missing",
      severity: "critical",
      title: "System-maintenance lifecycle cadence is missing",
      detail: `${accumulatingSystemRelations.length} system-global relation(s) hold rows only ` +
        `system-maintenance authority can settle or reclaim, and no successful terminal SQL execution exists inside the cadence ` +
        `window: ${nameSome(accumulatingSystemRelations)}.`,
      source: "metric_snapshots"
    });
  }
  if (stalledReclaimPlans.length > 0) {
    addAlert({
      id: "reclaim-stalled",
      severity: "critical",
      title: "Reclaim moved nothing against eligible rows",
      detail: `${stalledReclaimPlans.length} frozen plan(s) named ${stalledEligibleRows} eligible row(s), ` +
        "their window closed, and no rows were removed; settlement and integrity repair do not reclaim storage.",
      source: "tool_call_receipts",
      startedAt: stalledReclaimPlans.map((plan) => plan.createdAt).sort().at(0)
    });
  }

  if (hostHealth) {
    if (hostHealth.totalBytes > hostHealth.budgetBytes && hostHealth.blockedBytes > 0) {
      addAlert({
        id: "host-cache-over-budget-blocked",
        severity: "warning",
        title: "Host cache is over budget and blocked",
        detail: `${hostHealth.blockedBytes} byte(s) remain protected by active-work guards.`,
        source: "metric_snapshots",
        startedAt: hostHealth.recordedAt
      });
    }
    if (hostHealth.unresolvedDlq > 0) {
      addAlert({
        id: "host-dlq-unresolved",
        severity: "warning",
        title: "Lifecycle dead-letter work is unresolved",
        detail: `${hostHealth.unresolvedDlq} dead-letter record(s) require terminal resolution.`,
        source: "metric_snapshots",
        startedAt: hostHealth.recordedAt
      });
    }
  }

  if (!coverageComplete) {
    addAlert({
      id: "registry-coverage-mismatch",
      severity: "critical",
      title: "Lifecycle registry coverage drifted",
      detail: "The checked-in lifecycle registry no longer classifies the live schema exactly once.",
      source: "lifecycle-registry"
    });
  }

  alerts.sort((left, right) => {
    const rank = { critical: 0, warning: 1, info: 2 };
    return rank[left.severity] - rank[right.severity] || left.id.localeCompare(right.id);
  });
  const criticalAlerts = alerts.filter((alert) => alert.severity === "critical").length;
  const latestPlan = status.latestPlan;
  const failedColdOperations = cold.filter((manifest) =>
    ["upload-failed", "restore-failed", "drop-failed"].includes(manifest.status)
  ).length;
  const droppedWithoutRestore = cold.filter((manifest) =>
    manifest.status === "dropped" && manifest.lastRestore?.status !== "verified"
  );
  const canonicalExecutionIds = new Set(status.executions.map((execution) => execution.id));
  const invalidFrozenPlanApplies = destructiveApplyReceipts.filter((receipt) =>
    !canonicalExecutionIds.has(receipt.id)
  );
  const scheduleReceipts = dataset.receipts.filter((receipt) =>
    exactScope(receipt, scope) &&
    receipt.toolName.startsWith("hub_janitor_") &&
    ["executed", "failed"].includes(receipt.status)
  );
  const slos: LifecycleSlo[] = [
    ...(relationCostCoverage ? [{
      id: "relation-cost-capture-complete",
      label: "Relation-cost captures cover every reported relation",
      target: "100%",
      met: relationCostCoverage.complete,
      detail: `${relationCostCoverage.observedRows} observed row(s) cover ` +
        `${relationCostCoverage.totalRelations ?? "an unknown number of"} reported relation(s).`
    }] : []),
    {
      id: "terminal-scheduled-runs",
      label: "Scheduled lifecycle runs terminate with receipts",
      target: "100%",
      met: janitorSchedules.length === 0 || scheduleReceipts.length > 0,
      detail: janitorSchedules.length === 0
        ? "No active cadence is configured."
        : `${scheduleReceipts.length} terminal janitor receipt(s) are visible in scope.`
    },
    {
      id: "frozen-plan-hash",
      label: "Destructive applies reference a frozen plan hash",
      target: "100%",
      met: invalidFrozenPlanApplies.length === 0,
      detail: `${invalidFrozenPlanApplies.length} terminal apply receipt(s) lack canonical frozen-plan evidence.`
    },
    {
      id: "current-policy-identity",
      label: "Destructive applies bind the current lifecycle policy identity",
      target: "100%",
      met: missingIdentityApplies.length === 0 && mismatchedIdentityApplies.length === 0,
      detail: `${missingIdentityApplies.length} missing and ${mismatchedIdentityApplies.length} mismatched ` +
        `terminal apply receipt(s); current identity is ${registry.policyVersion}@${registry.policyHash}.`
    },
    {
      id: "cold-drop-restore",
      label: "Cold partition drops have verified restore evidence",
      target: "100%",
      met: droppedWithoutRestore.length === 0,
      detail: `${droppedWithoutRestore.length} dropped partition(s) lack verified restore evidence.`
    },
    {
      id: "routine-before-next-interval",
      label: "Routine apply completes before the next interval",
      target: "95%",
      met: !alerts.some((alert) => alert.id.startsWith("schedule-missed:")),
      detail: alerts.some((alert) => alert.id.startsWith("schedule-missed:"))
        ? "At least one lifecycle cadence is more than one interval overdue."
        : "No lifecycle cadence is more than one interval overdue."
    },
    // The outcome half of the conjunction. These three are UNMET while unproven, not met by
    // default: a scope with no live relation observation has not shown that storage is fine, it
    // has only shown that nobody looked.
    {
      id: "storage-within-growth-budget",
      label: "Classified relations stay inside their seven-day growth budget",
      target: "100%",
      met: outcome.relationsOverGrowthBudget.length === 0 &&
        entryHealth.some((entry) => entry.sevenDayGrowthPct !== undefined),
      detail: entryHealth.some((entry) => entry.sevenDayGrowthPct !== undefined)
        ? `${outcome.relationsOverGrowthBudget.length} relation(s) exceed their seven-day growth budget.`
        : "No seven-day storage derivative is in scope, so growth is unproven."
    },
    {
      id: "reclaim-clears-eligible-rows",
      label: "Closed reclaim windows actually move rows",
      target: "100%",
      met: stalledReclaimPlans.length === 0,
      detail: `${stalledReclaimPlans.length} closed plan window(s) named eligible rows and reclaimed ` +
        `nothing; ${reclaimedRows} logical row(s) were removed in scope.`
    },
    {
      id: "registry-binds-live-writers",
      label: "Every live relation is bound to a lifecycle classification that acts",
      target: "100%",
      met: entryHealth.length > 0 && unboundWriters.length === 0 && inertWriters.length === 0,
      detail: entryHealth.length === 0
        ? "No live relation cost snapshot is in scope, so registry coverage of live state is unproven."
        : `${unboundWriters.length} unbound and ${inertWriters.length} inert relation(s) out of ` +
          `${entryHealth.length} observed.`
    }
  ];

  return {
    computedAt,
    status: criticalAlerts > 0 ? "critical" : alerts.length > 0 ? "degraded" : "healthy",
    registry: {
      policyVersion: registry.policyVersion,
      policyHash: registry.policyHash,
      durableTables: lifecycleDurableRelations.length,
      localArtifacts: lifecycleLocalArtifactFamilies.length,
      coverageComplete
    },
    summary: {
      activeAlerts: alerts.length,
      criticalAlerts,
      dueRows: latestPlan?.totals.eligibleRows ?? 0,
      blockedRows: latestPlan?.totals.blockedRows ?? 0,
      estimatedBytes: latestPlan?.totals.estimatedBytes ?? null,
      activeHolds: status.holds.length,
      plans: status.plans.length,
      executions: status.executions.length,
      coldManifests: cold.length,
      verifiedRestores: cold.filter((manifest) => manifest.lastRestore?.status === "verified").length,
      failedColdOperations,
      unboundDestructiveApplies: missingIdentityApplies.length,
      mismatchedDestructiveApplies: mismatchedIdentityApplies.length
    },
    alerts,
    alertTransitions: transitionLifecycleAlerts(options.previousAlertIds ?? [], alerts, computedAt),
    slos,
    entryHealth,
    outcome,
    executionReadout,
    hostHealth,
    relationCostCoverage,
    recentPlans: status.plans.slice(0, limit),
    recentExecutions: status.executions.slice(0, limit),
    activeHolds: status.holds.slice(0, limit),
    coldManifests: cold.slice(0, limit)
  };
}
