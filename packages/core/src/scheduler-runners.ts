import { compareIsoInstants, isIsoInstant, isoInstantAtOrBefore, isoInstantToEpochNanos } from "./iso-instant.js";
import { buildSafeEnvelope } from "./war-room.js";
import { createReceipt, sha256 } from "./receipt.js";
import { planRecipeRunOnStore, type RecipePlanRunResult } from "./recipes.js";
import { runGardenerPassOnStore } from "./skill-gardener.js";
import { openOperationCycleOnStore, openOperationCycleViaStore } from "./operations.js";
import {
  applyJanitorPlanOnStore,
  assertJanitorApplySeatOnStore,
  createLeaseAdmissionClock,
  planJanitorOnStore,
  SYSTEM_MAINTENANCE_ACTOR_ENV,
  trustedSystemMaintenanceAuthority,
  type TrustedSystemMaintenanceAuthority
} from "./janitor.js";
import { createHealthScoreSnapshot } from "./hub-health.js";
import {
  BENCH_SPAN_RETENTION_MAX_REQUEST_INTERVAL_MS,
  BENCH_SPAN_RETENTION_MAX_ROWS_CEILING,
  BENCH_SPAN_RETENTION_MIN_REQUEST_INTERVAL_MS,
  BENCH_SPAN_RETENTION_TIME_BUDGET_CEILING_MS
} from "./data-lifecycle/bench-span-retention.js";
import {
  appendMetricSnapshots,
  buildMetricSnapshotBatch,
  evaluateMetricSnapshotRegressions,
  METRIC_SNAPSHOT_TOOL,
  normalizeMetricWindowDays,
  type LedgerWindowCountQuery,
  type LedgerWindowCounts
} from "./metric-snapshots.js";
import { deterministicUuid } from "./ids.js";
import { readWorkflowScheduleLease, workflowClockMs } from "./workflow-lease.js";
import {
  createWorkflowTaskOnStore,
  delegatedTargetRiskLevel,
  repairWorkflowTaskCreationReceipt,
  type CreateWorkflowTaskResult
} from "./workflow-runs.js";
import {
  planWorkflowScheduleRun,
  registerScheduleRunners,
  type RunDueWorkflowSchedulesInput,
  type RunDueWorkflowSchedulesResult,
  type RunWorkflowScheduleInput,
  type RunWorkflowScheduleResult,
  type ScheduleStore,
  type WorkflowScheduleRunRepository
} from "./scheduler.js";
import type { UUID, WorkflowSchedule } from "./types.js";

function sameProject(left?: UUID, right?: UUID): boolean {
  return (left ?? "") === (right ?? "");
}

function inExecutionScope(schedule: WorkflowSchedule, input: { workspaceId: UUID; projectId?: UUID }): boolean {
  return schedule.workspaceId === input.workspaceId && sameProject(schedule.projectId, input.projectId);
}

// The run-now guards ask whether the row has already moved past the slot being run. dueAt may carry an
// offset, so compare instants; a value that does not parse falls back to the string compare it had.
function nextRunAfter(nextRunAt: string, dueAt: string): boolean {
  const next = isoInstantToEpochNanos(nextRunAt);
  const due = isoInstantToEpochNanos(dueAt);
  return next !== null && due !== null ? next > due : nextRunAt > dueAt;
}

// The operation cycle opener takes only strict instants. A schedule row written before nextRunAt was
// validated can carry a value Date reads but that rule refuses (no zone, a space for the T); the sweep
// replays it as dueAt and addInterval already advances the row from Date's reading of it. Hand the opener
// that same instant in canonical form, so such a row still opens its cycle. A value Date cannot read is
// passed on unchanged and refused by name.
function operationCycleDueAt(dueAt: string): string {
  if (isIsoInstant(dueAt)) return dueAt;
  const ms = Date.parse(dueAt);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : dueAt;
}

function addInterval(iso: string, intervalMinutes?: number): string {
  if (!intervalMinutes || intervalMinutes <= 0) return iso;
  return new Date(new Date(iso).getTime() + intervalMinutes * 60_000).toISOString();
}

function hasPositiveInterval(intervalMinutes?: number): boolean {
  return typeof intervalMinutes === "number" && Number.isFinite(intervalMinutes) && intervalMinutes > 0;
}

function clearScheduleClaim(schedule: WorkflowSchedule): WorkflowSchedule {
  const {
    claimedByActorId: _claimedByActorId,
    claimToken: _claimToken,
    claimDueAt: _claimDueAt,
    claimLeaseExpiresAt: _claimLeaseExpiresAt,
    ...rest
  } = schedule;
  return rest;
}

function scheduleMetadataWithoutClaim(schedule: WorkflowSchedule): Record<string, unknown> {
  const { activeRunClaim: _activeRunClaim, ...metadata } = schedule.metadata ?? {};
  return metadata;
}

function currentScheduleState(store: ScheduleStore, claimedSchedule: WorkflowSchedule): WorkflowSchedule {
  return store.snapshot().workflowSchedules.find(
    (schedule) => schedule.id === claimedSchedule.id && inExecutionScope(schedule, claimedSchedule)
  ) ?? claimedSchedule;
}

type ScheduleStateResult = Pick<RunWorkflowScheduleResult, "schedule" | "recovery">;

/** Carries the attempted lease through error containment without clearing a successor's claim. */
class ScheduleAttemptError extends Error {
  constructor(error: unknown, readonly attemptedClaimToken: string | undefined) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

function shouldPreserveScheduleOnFailure(current: WorkflowSchedule, error: unknown, now: string): boolean {
  if (error instanceof ScheduleAttemptError) return current.claimToken !== error.attemptedClaimToken;
  // A pre-admission refusal is not a repair. Replacing an invalid or clock-ahead
  // updatedAt with the sweep clock would let the next identical sweep reclaim it.
  const lease = readWorkflowScheduleLease(current, { now });
  return lease.state === "invalid" || lease.state === "clock-before-state";
}

function claimLost(current: WorkflowSchedule, expected: WorkflowSchedule): boolean {
  return current.claimToken !== expected.claimToken || current.claimedByActorId !== expected.claimedByActorId;
}

function scheduleAdmissionFailure(store: ScheduleStore, expected: WorkflowSchedule, now: string): RunWorkflowScheduleResult | undefined {
  const current = currentScheduleState(store, expected);
  if (!expected.claimToken || claimLost(current, expected)) {
    return { schedule: current, skipped: true, recovery: { state: "claim-lost", materialized: false } };
  }
  const lease = readWorkflowScheduleLease(current, { now });
  if (lease.state === "active") return undefined;
  const state = lease.state === "expired" ? "lease-expired"
    : lease.state === "clock-before-state" ? "clock-before-state" : "lease-invalid";
  return { schedule: current, skipped: true, recovery: { state, materialized: false } };
}

/** Feature-detects a store that can serve authoritative ledger counts (the hydrating Supabase backend). */
type LedgerWindowCounter = { countLedgerWindow(query: LedgerWindowCountQuery): Promise<LedgerWindowCounts> };
function hasLedgerWindowCounter(store: unknown): store is LedgerWindowCounter {
  return typeof (store as Partial<LedgerWindowCounter>).countLedgerWindow === "function";
}

function appendMaterializedScheduleState(
  store: ScheduleStore,
  claimedSchedule: WorkflowSchedule,
  input: RunWorkflowScheduleInput,
  now: string,
  result: { runId?: UUID; taskId?: UUID; blocked?: boolean; metadata?: Record<string, unknown> }
): ScheduleStateResult {
  const recurring = hasPositiveInterval(claimedSchedule.intervalMinutes);
  const archiveOneShot = !recurring;
  const currentSchedule = currentScheduleState(store, claimedSchedule);
  // This fences stale application continuations against the current projection. It does not
  // add a backend CAS: the backend's existing claim-atomicity guarantee remains the boundary.
  if (claimLost(currentSchedule, claimedSchedule)) {
    return { schedule: currentSchedule, recovery: { state: "claim-lost", materialized: true } };
  }
  return { schedule: store.appendWorkflowSchedule({
    ...clearScheduleClaim(currentSchedule),
    // A one-shot that has materialized is finished whatever was written meanwhile: left paused it
    // would keep its due slot and come back as a due schedule on resume. A recurring schedule keeps
    // the status it has now, so a pause (or archive) written during the run is not undone.
    status: archiveOneShot ? "archived" : currentSchedule.status,
    lastRunAt: now,
    lastRunId: result.runId,
    lastTaskId: result.taskId,
    nextRunAt: recurring ? addInterval(claimedSchedule.nextRunAt, claimedSchedule.intervalMinutes) : claimedSchedule.nextRunAt,
    updatedAt: now,
    version: (currentSchedule.version ?? 1) + 1,
    archivedAt: archiveOneShot && currentSchedule.status !== "archived" ? now : currentSchedule.archivedAt,
    metadata: buildSafeEnvelope({
      ...scheduleMetadataWithoutClaim(currentSchedule),
      lastDueAt: input.dueAt ?? claimedSchedule.nextRunAt,
      schedulerLastAttemptAt: now,
      schedulerLastSuccessAt: now,
      ...(archiveOneShot ? { oneShotMaterializedAt: now } : {}),
      ...(archiveOneShot && result.blocked ? { oneShotBlockedAt: now } : {}),
      ...(archiveOneShot && !result.blocked ? { oneShotCompletedAt: now } : {}),
      ...(result.metadata ?? {})
    })
  }) };
}

function metricSnapshotIdentity(row: {
  metricKey: string;
  dims?: Record<string, string | number | boolean | null>;
  window: string;
}): string {
  return sha256({ metricKey: row.metricKey, dims: row.dims ?? {}, window: row.window });
}

function scheduledHealthScoreSnapshotId(
  scope: { workspaceId: UUID; projectId?: UUID },
  runRef: string
): UUID {
  return deterministicUuid(JSON.stringify([
    "scheduled-health-score-snapshot",
    scope.workspaceId,
    scope.projectId ?? null,
    runRef
  ]));
}

function metricSnapshotScheduleAlreadyAdvanced(
  schedule: WorkflowSchedule,
  input: RunWorkflowScheduleInput,
  key: string
): boolean {
  if (schedule.metadata?.lastMetricSnapshotRunRef === key) return true;
  if (schedule.status === "archived") return true;
  const dueAt = input.dueAt ?? schedule.claimDueAt;
  return dueAt !== undefined && nextRunAfter(schedule.nextRunAt, dueAt);
}

function scheduleMaterializationCurrent(schedule: WorkflowSchedule, input: RunWorkflowScheduleInput, task: CreateWorkflowTaskResult["task"]): boolean {
  if (schedule.lastTaskId === task.id) return true;
  const dueAt = input.dueAt ?? schedule.nextRunAt;
  return schedule.status === "archived" || nextRunAfter(schedule.nextRunAt, dueAt);
}

function appendSkippedScheduleState(
  store: ScheduleStore,
  claimedSchedule: WorkflowSchedule,
  now: string,
  reason: string
): ScheduleStateResult {
  const current = currentScheduleState(store, claimedSchedule);
  if (claimLost(current, claimedSchedule)) {
    return { schedule: current, recovery: { state: "claim-lost", materialized: false } };
  }
  return { schedule: store.appendWorkflowSchedule({
    ...clearScheduleClaim(current),
    updatedAt: now,
    version: (current.version ?? 1) + 1,
    metadata: buildSafeEnvelope({
      ...scheduleMetadataWithoutClaim(current),
      lastSkipReason: reason,
      lastSkipAt: now,
      // A skip is an attempt that materialized no work (disabled gardener, missing
      // target). It must NOT refresh schedulerLastSuccessAt: leaving the prior success
      // stale lets the cadence watchdog's missedTicks grow so a permanently-skipping
      // schedule eventually reads overdue instead of looking healthy forever.
      schedulerLastAttemptAt: now
    })
  }) };
}

/**
 * Mints system-maintenance authority for a janitor schedule, or mints nothing at all.
 *
 * The daily janitor is structurally incapable of its job under `tenant-lifecycle`: all four
 * SQL-global steps (policy-event expiry, bench compaction, hook-event purge, enrollment expiry)
 * are refused with `system-maintenance-authority-required`. This is the ONLY seam that can lift
 * that, and it is deliberately narrow — every clause below is an AND, and every failure returns
 * `undefined` (run on unelevated tenant authority) rather than throwing, so an ambiguous
 * configuration degrades to the refusing path instead of the purging one.
 *
 * What it is NOT: a permission a caller can request. There is no request-shaped input that
 * reaches here — `trustedSystemMaintenanceActorId` comes from host runtime configuration
 * (`SERAI_SYSTEM_MAINTENANCE_ACTOR_ID`, read in the host, never in core), and the authorityId is
 * DERIVED from it by {@link trustedSystemMaintenanceAuthority}. A fabricated authorityId cannot
 * be presented because no authority object is ever accepted from input on this path.
 *
 * A tenant-created schedule can never match: `claimedSchedule.actorId` is whoever created the
 * schedule, and a tenant cannot make the host name them.
 */
function scheduleSystemMaintenanceAuthority(
  claimedSchedule: WorkflowSchedule,
  input: RunWorkflowScheduleInput
): TrustedSystemMaintenanceAuthority | undefined {
  const trustedActorId = input.trustedSystemMaintenanceActorId?.trim();
  // 1. Host named no maintenance actor -> nothing is elevatable in this process.
  if (!trustedActorId) return undefined;
  // 2. System maintenance is global by construction. `createWorkflowSchedule` already refuses a
  //    project-scoped janitor target, and the janitor refuses system authority with a projectId;
  //    re-assert at execution so a rehomed or hand-written row cannot smuggle project scope in.
  if (claimedSchedule.projectId || input.projectId) return undefined;
  // 3. THE tenant boundary: the schedule ROW must belong to the trusted actor. The web ticker
  //    fires each schedule as the row's own actorId, so this is the identity the janitor's
  //    principal check will see.
  if (claimedSchedule.actorId !== trustedActorId) return undefined;
  // 4. ...and the run principal must be that same actor. `assertAuthorityPrincipal` would throw
  //    on a mismatch; checking here keeps a runner that fires a trusted schedule under a
  //    different identity on the unelevated path instead of failing the whole tick.
  if (input.actorId !== trustedActorId) return undefined;
  // Derive, never accept. Throws if any invariant above somehow regressed.
  return trustedSystemMaintenanceAuthority(input.actorId, trustedActorId, true);
}

function materializeClaimedWorkflowScheduleRunOnStore(
  store: ScheduleStore,
  input: RunWorkflowScheduleInput,
  claimedSchedule: WorkflowSchedule,
  key: string,
  now: string,
  windowAuthorityCounts?: LedgerWindowCounts,
  admissionNow = now
): RunWorkflowScheduleResult {
  const refused = scheduleAdmissionFailure(store, claimedSchedule, admissionNow);
  if (refused) return refused;
  try {
    return materializeAdmittedWorkflowScheduleRunOnStore(store, input, claimedSchedule, key, now, windowAuthorityCounts);
  } catch (error) {
    throw new ScheduleAttemptError(error, claimedSchedule.claimToken);
  }
}

function materializeAdmittedWorkflowScheduleRunOnStore(
  store: ScheduleStore,
  input: RunWorkflowScheduleInput,
  claimedSchedule: WorkflowSchedule,
  key: string,
  now: string,
  // Authoritative ledger counts for the hub-adoption window, resolved by the async wrapper on the
  // hydrating backend. When present, the metric freeze refuses to compute routed/bypass over a
  // partial snapshot. Omitted on complete-by-construction backends (in-memory/JSONL).
  windowAuthorityCounts?: LedgerWindowCounts
): RunWorkflowScheduleResult {
  if (claimedSchedule.targetKind === "janitor") {
    // The janitor is a plan-then-apply chain over async store RPCs, so this synchronous
    // materializer cannot run it. Falling through used to mint a generic `scheduled-run` task
    // instead: a fired-looking schedule that planned nothing, applied nothing, and refreshed
    // `schedulerLastSuccessAt` so the cadence watchdog read it as healthy forever. Record an
    // explicit skip instead — `appendSkippedScheduleState` leaves the last success stale, so a
    // janitor stuck on a sync-only runner eventually surfaces as overdue.
    // The async siblings (`materializeClaimedWorkflowScheduleRunViaStore` and the Supabase
    // atomic claim) intercept `janitor` before delegating here, so this is unreachable from
    // every runner that can actually execute it.
    return {
      ...appendSkippedScheduleState(store, claimedSchedule, now, "janitor-requires-async-runner"),
      skipped: true
    };
  }

  if (claimedSchedule.targetKind === "metric-snapshot") {
    const snapshot = store.snapshot();
    const existingRows = snapshot.metricSnapshots.filter(
      (row) => row.runRef === key
        && row.workspaceId === claimedSchedule.workspaceId
        && sameProject(row.projectId, claimedSchedule.projectId)
    );
    const existingReceipt = snapshot.receipts.find(
      (receipt) => receipt.toolName === METRIC_SNAPSHOT_TOOL
        && receipt.idempotencyKey === `${key}:metric-snapshot`
        && receipt.workspaceId === claimedSchedule.workspaceId
        && sameProject(receipt.projectId, claimedSchedule.projectId)
    );
    if (existingReceipt) {
      const currentSchedule = currentScheduleState(store, claimedSchedule);
      const finalization = metricSnapshotScheduleAlreadyAdvanced(claimedSchedule, input, key)
        ? { schedule: store.appendWorkflowSchedule({
            ...clearScheduleClaim(currentSchedule),
            updatedAt: now,
            version: (currentSchedule.version ?? 1) + 1,
            metadata: buildSafeEnvelope(scheduleMetadataWithoutClaim(currentSchedule))
          }) }
        : appendMaterializedScheduleState(store, claimedSchedule, input, now, {
            metadata: { lastMetricSnapshotRunRef: key }
          });
      return { ...finalization, receipt: existingReceipt, existing: true };
    }

    const toolInput = claimedSchedule.toolInput ?? {};
    const windowDays = normalizeMetricWindowDays(
      typeof toolInput.windowDays === "number" ? toolInput.windowDays : undefined
    );
    const batch = buildMetricSnapshotBatch(store, {
      workspaceId: claimedSchedule.workspaceId,
      projectId: claimedSchedule.projectId
    }, {
      now,
      windowDays,
      codeVersion: typeof toolInput.codeVersion === "string" ? toolInput.codeVersion : undefined,
      tuningVersion: typeof toolInput.tuningVersion === "string" ? toolInput.tuningVersion : undefined,
      runRef: key,
      source: "projection",
      windowAuthorityCounts
    });
    const existingIdentities = new Set(existingRows.map(metricSnapshotIdentity));
    const missingRows = batch.rows.filter((row) => !existingIdentities.has(metricSnapshotIdentity(row)));
    const appendedSnapshots = appendMetricSnapshots(store, {
      workspaceId: claimedSchedule.workspaceId,
      projectId: claimedSchedule.projectId
    }, missingRows);
    const snapshots = [...existingRows, ...appendedSnapshots];
    const healthScoreSnapshotId = scheduledHealthScoreSnapshotId({
      workspaceId: claimedSchedule.workspaceId,
      projectId: claimedSchedule.projectId
    }, key);
    const recoveredHealthScoreSnapshot = snapshot.healthScoreSnapshots.find(
      (row) => row.id === healthScoreSnapshotId
    );
    let healthScoreSnapshot = recoveredHealthScoreSnapshot;
    if (!healthScoreSnapshot) {
      healthScoreSnapshot = createHealthScoreSnapshot(batch.healthProjection);
      healthScoreSnapshot.id = healthScoreSnapshotId;
      healthScoreSnapshot = store.appendHealthScoreSnapshot(healthScoreSnapshot);
    }
    const scopedSnapshots = store.snapshot().metricSnapshots.filter(
      (row) => row.workspaceId === claimedSchedule.workspaceId &&
        sameProject(row.projectId, claimedSchedule.projectId)
    );
    const regressions = evaluateMetricSnapshotRegressions(scopedSnapshots, {
      benchHubLiftDropPp: typeof toolInput.benchDrop === "number" ? toolInput.benchDrop : undefined,
      healthDrop: typeof toolInput.healthDrop === "number" ? toolInput.healthDrop : undefined,
      overrides: typeof toolInput.thresholds === "object" && toolInput.thresholds !== null
        ? toolInput.thresholds as Record<string, number>
        : undefined
    });
    const receipt = store.appendReceipt(createReceipt({
      workspaceId: claimedSchedule.workspaceId,
      projectId: claimedSchedule.projectId,
      actorId: input.actorId,
      toolName: METRIC_SNAPSHOT_TOOL,
      riskLevel: "write",
      status: "executed",
      idempotencyKey: `${key}:metric-snapshot`,
      outputHash: sha256({ metricSnapshots: snapshots, healthScoreSnapshot }),
      input: {
        scheduleId: claimedSchedule.id,
        rowCount: snapshots.length,
        skippedCount: batch.skipped.length,
        recoveredRowCount: existingRows.length,
        appendedRowCount: appendedSnapshots.length,
        regressionCount: regressions.length,
        regressions,
        hubAdoptionProvenance: batch.hubAdoptionProvenance,
        healthScoreSnapshotId: healthScoreSnapshot.id,
        healthScoreSnapshotRecovered: recoveredHealthScoreSnapshot !== undefined
      },
      metadata: {
        scheduleName: claimedSchedule.name,
        targetKind: claimedSchedule.targetKind,
        runRef: key,
        rowCount: snapshots.length,
        skippedCount: batch.skipped.length,
        recoveredRowCount: existingRows.length,
        appendedRowCount: appendedSnapshots.length,
        regressionCount: regressions.length,
        regressions,
        hubAdoptionProvenance: batch.hubAdoptionProvenance,
        healthScoreSnapshotId: healthScoreSnapshot.id,
        healthScoreSnapshotRecovered: recoveredHealthScoreSnapshot !== undefined
      }
    }));
    const finalization = appendMaterializedScheduleState(store, claimedSchedule, input, now, {
      metadata: {
        lastMetricSnapshotRunRef: key,
        lastMetricRegressionCount: regressions.length,
        lastMetricRegressions: regressions
      }
    });
    return { ...finalization, receipt, regressions };
  }

  if (claimedSchedule.targetKind === "gardener") {
    const gardenerRun = runGardenerPassOnStore(store, {
      workspaceId: claimedSchedule.workspaceId,
      projectId: claimedSchedule.projectId,
      actorId: input.actorId,
      surface: input.surface,
      apply: true,
      idempotencyKey: `${key}:gardener`,
      now
    });
    if (!gardenerRun.receipt) {
      const skipped = appendSkippedScheduleState(
        store,
        claimedSchedule,
        now,
        gardenerRun.config.enabled ? "gardener-no-receipt" : "gardener-disabled"
      );
      return {
        ...skipped,
        skipped: true
      };
    }
    const task = gardenerRun.delegation?.task;
    const finalization = appendMaterializedScheduleState(store, claimedSchedule, input, now, {
      runId: gardenerRun.delegation?.run.id,
      taskId: task?.id,
      blocked: task?.status === "blocked"
    });
    return {
      ...finalization,
      task,
      receipt: gardenerRun.receipt
    };
  }

  if (claimedSchedule.targetKind === "operation") {
    if (!claimedSchedule.targetOperationId) {
      const skipped = appendSkippedScheduleState(store, claimedSchedule, now, "operation-target-missing");
      return { ...skipped, skipped: true };
    }
    const opened = openOperationCycleOnStore(store, {
      workspaceId: claimedSchedule.workspaceId,
      projectId: claimedSchedule.projectId,
      actorId: input.actorId,
      surface: input.surface,
      operationRef: claimedSchedule.targetOperationId,
      // Land the cycle task in the schedule's configured agent inbox (spine repair #1).
      assignedActorId: claimedSchedule.actorId,
      scheduleId: claimedSchedule.id,
      intervalMinutes: claimedSchedule.intervalMinutes,
      // The window comes from the schedule clock, not the runner clock (amendment v1.1 #7).
      dueAt: operationCycleDueAt(input.dueAt ?? claimedSchedule.claimDueAt ?? claimedSchedule.nextRunAt),
      idempotencyKey: key,
      now
    });
    const finalization = appendMaterializedScheduleState(store, claimedSchedule, input, now, {
      runId: opened.runId,
      taskId: opened.taskId,
      blocked: false
    });
    return {
      ...finalization,
      // On overrun no new cycle/task opened; the fire is recorded as a cycle_overrun run event.
      task: opened.overrun ? undefined : opened.task,
      receipt: opened.receipt
    };
  }

  let recipeRun: RecipePlanRunResult | undefined;
  if (claimedSchedule.targetKind === "recipe") {
    recipeRun = planRecipeRunOnStore(store, {
      workspaceId: claimedSchedule.workspaceId,
      projectId: claimedSchedule.projectId,
      actorId: input.actorId,
      surface: input.surface,
      recipeId: claimedSchedule.targetRecipeId,
      slug: claimedSchedule.targetRecipeSlug,
      paramValues: claimedSchedule.paramValues,
      idempotencyKey: `${key}:recipe`,
      now
    });
  }

  // A tool schedule stamps the raise-only registered risk of its target (at least write), so the
  // fired task and its creation receipt record an external or destructive target as such.
  const targetRisk = delegatedTargetRiskLevel(store.snapshot(), {
    workspaceId: claimedSchedule.workspaceId,
    projectId: claimedSchedule.projectId,
    targetToolName: claimedSchedule.targetToolName
  });
  const scheduledToolRisk = targetRisk === "read" ? "write" : targetRisk;
  const taskResult = createWorkflowTaskOnStore(store, {
    workspaceId: claimedSchedule.workspaceId,
    projectId: claimedSchedule.projectId,
    actorId: input.actorId,
    surface: input.surface,
    kind: "scheduled-run",
    title: `Scheduled run: ${claimedSchedule.name}`,
    description: claimedSchedule.description,
    // Spine repair #1: assign fired tasks to the schedule's configured agent so they land in that
    // agent's claimable queue + heartbeat pull-inbox (mirrors the trigger dispatch path). Without
    // this the task has no assignee and never surfaces in any agent's inbox.
    assignedActorId: claimedSchedule.actorId,
    runId: recipeRun?.run.id,
    scheduleId: claimedSchedule.id,
    recipeRunPlanId: recipeRun?.plan.id,
    targetRecipeId: claimedSchedule.targetRecipeId,
    targetRecipeSlug: claimedSchedule.targetRecipeSlug,
    targetToolName: claimedSchedule.targetToolName,
    targetWorkflowId: claimedSchedule.targetWorkflowId,
    approvalId: recipeRun?.approval?.id,
    safeInput: {
      scheduleId: claimedSchedule.id,
      targetKind: claimedSchedule.targetKind,
      paramValues: claimedSchedule.paramValues,
      toolInput: claimedSchedule.toolInput,
      dueAt: input.dueAt ?? claimedSchedule.nextRunAt
    },
    sourceReceiptIds: [claimedSchedule.receiptId, recipeRun?.receipt.id, recipeRun?.approvalReceipt?.id].filter((item): item is string => Boolean(item)),
    idempotencyKey: key,
    requiresApproval: false,
    approvalReason: recipeRun?.approval?.reason,
    riskLevel: recipeRun?.approval?.riskLevel ?? (claimedSchedule.targetKind === "tool" ? scheduledToolRisk : "read"),
    now,
    metadata: { scheduleName: claimedSchedule.name, targetKind: claimedSchedule.targetKind }
  });

  const task =
    recipeRun?.plan.status === "blocked" && taskResult.task.status === "waiting_agent"
      ? store.appendWorkflowTask({
          ...taskResult.task,
          status: "blocked",
          error: recipeRun.plan.readiness.checks
            .filter((check) => check.status === "blocked")
            .map((check) => check.reason)
            .join("; ") || "Scheduled recipe run is blocked by readiness checks.",
          updatedAt: now
        })
      : taskResult.task;

  const finalization = appendMaterializedScheduleState(store, claimedSchedule, input, now, {
    runId: recipeRun?.run.id,
    taskId: task.id,
    blocked: task.status === "blocked"
  });

  return {
    ...finalization,
    task,
    receipt: taskResult.receipt,
    recipeRun
  };
}

/**
 * The schedule row's input is tenant-writable. A cap above the core ceiling must not fail the
 * whole nightly janitor plan, so the scheduler clamps it instead of forwarding a value core would
 * reject.
 */
function boundedBenchSpanRetentionMaxRows(value: number | undefined): number | undefined {
  return value === undefined ? undefined : Math.min(value, BENCH_SPAN_RETENTION_MAX_ROWS_CEILING);
}

/** Same rule for the valve's pacing: a budget above the lease-safe ceiling is clamped to it. */
function boundedBenchSpanRetentionTimeBudgetMs(value: number | undefined): number | undefined {
  return value === undefined ? undefined : Math.min(value, BENCH_SPAN_RETENTION_TIME_BUDGET_CEILING_MS);
}

/** A pace faster than the floor is clamped up to it, so a schedule row cannot restore the burst. */
function boundedBenchSpanRetentionRequestIntervalMs(value: number | undefined): number | undefined {
  return value === undefined
    ? undefined
    : Math.min(Math.max(value, BENCH_SPAN_RETENTION_MIN_REQUEST_INTERVAL_MS), BENCH_SPAN_RETENTION_MAX_REQUEST_INTERVAL_MS);
}

async function materializeClaimedWorkflowScheduleRunViaStore(
  store: WorkflowScheduleRunRepository,
  input: RunWorkflowScheduleInput,
  claimedSchedule: WorkflowSchedule,
  key: string,
  now: string,
  admissionClock?: () => string
): Promise<RunWorkflowScheduleResult> {
  const startedAt = performance.now();
  const startedClock = workflowClockMs(now);
  const admissionNow = admissionClock ?? (() => new Date(startedClock + Math.max(0, performance.now() - startedAt)).toISOString());
  const refused = scheduleAdmissionFailure(store, claimedSchedule, admissionNow());
  if (refused) return refused;
  try {
    return await materializeAdmittedWorkflowScheduleRunViaStore(store, input, claimedSchedule, key, now, admissionNow);
  } catch (error) {
    if (error instanceof ScheduleAttemptError) throw error;
    throw new ScheduleAttemptError(error, claimedSchedule.claimToken);
  }
}

async function materializeAdmittedWorkflowScheduleRunViaStore(
  store: WorkflowScheduleRunRepository,
  input: RunWorkflowScheduleInput,
  claimedSchedule: WorkflowSchedule,
  key: string,
  now: string,
  admissionNow: () => string
): Promise<RunWorkflowScheduleResult> {
  if (claimedSchedule.targetKind === "janitor") {
    // The claim lease is the janitor's admission window. A claim that is already past it (its
    // tick spent the lease before reaching this schedule) starts no plan or apply at all.
    const deadlineAt = Date.parse(claimedSchedule.claimLeaseExpiresAt ?? "");
    if (!Number.isFinite(deadlineAt)) throw new Error("Scheduled janitor requires a valid claim lease deadline.");
    // Frozen here, before planning: the span left is capped at the lease's own length and also
    // counted on the monotonic clock, so a wall clock that steps backwards cannot stretch it.
    const lease = createLeaseAdmissionClock(deadlineAt, deadlineAt - Date.parse(admissionNow()));
    if (lease.expired()) return { schedule: claimedSchedule, skipped: true, recovery: { state: "lease-expired", materialized: false } };
    const toolInput = claimedSchedule.toolInput ?? {};
    const positiveInteger = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
    // The scheduled janitor plans and applies in one pass, so the apply's seat rule is checked
    // before the plan: a schedule whose actor lost its writing seat leaves no plan behind and
    // mutates nothing. Elevation does not stand in for the seat (see assertJanitorApplySeatOnStore).
    await assertJanitorApplySeatOnStore(store, { workspaceId: claimedSchedule.workspaceId, actorId: input.actorId });
    // Elevation decision, taken once and reused by plan AND apply so the two can never disagree
    // about who is running. `undefined` is the default and the safe answer.
    const trusted = scheduleSystemMaintenanceAuthority(claimedSchedule, input);
    const planned = await planJanitorOnStore(store, {
      workspaceId: claimedSchedule.workspaceId,
      projectId: claimedSchedule.projectId,
      actorId: input.actorId,
      surface: input.surface,
      // System-maintenance ONLY when the host named this schedule's own actor as the trusted
      // maintenance principal (see scheduleSystemMaintenanceAuthority). Anything else — no host
      // configuration, a tenant-created schedule, a project-scoped row, a mismatched runner
      // identity — lands on tenant-lifecycle, which refuses every SQL-global step.
      authority: trusted?.authority ?? { kind: "tenant-lifecycle" },
      trustedSystemMaintenanceActorId: trusted?.trustedSystemMaintenanceActorId,
      // Stated, not inherited. The bench purge stays refused even on the elevated lane: today's
      // compactor can add undeletable rollup rows, so it must never ride along on the strength
      // of a default. Unblocking it is a separate, deliberate change.
      benchPurge: "blocked",
      // HUBREV-P9 / HUBREV-D3 valve 1, also stated rather than inherited: the bounded raw-span
      // retention runs on every scheduled janitor. A run stops at whichever bound comes first: its
      // row cap (50,000 unless the row's input names a smaller or larger cap, never above the
      // 200,000 ceiling) or its time budget (ten minutes, which is also the ceiling, so the run
      // stays inside this schedule's 15-minute claim lease). Request starts are paced at 250 ms by
      // default and never faster than 125 ms, so the default cap drains in about four minutes and
      // a cap above ~120,000 rows needs a shorter pace to fit the budget. Refresh and planning spend
      // part of that same lease, so apply also stops admitting new work at the claim's absolute
      // lease deadline (a dispatched delete still settles). Its window is the row's
      // benchRetentionDays floored at 14 days. It deletes only this schedule's own scope unless the
      // host elevated it to system maintenance. Pausing this schedule is the operator's coarse
      // stop; a lifecycle hold (read from the durable ledger at plan and apply) is the fine one.
      benchSpanRetention: "bounded",
      benchSpanRetentionMaxRows: boundedBenchSpanRetentionMaxRows(positiveInteger(toolInput.benchSpanRetentionMaxRows)),
      benchSpanRetentionTimeBudgetMs: boundedBenchSpanRetentionTimeBudgetMs(
        positiveInteger(toolInput.benchSpanRetentionTimeBudgetMs)
      ),
      benchSpanRetentionRequestIntervalMs: boundedBenchSpanRetentionRequestIntervalMs(
        positiveInteger(toolInput.benchSpanRetentionRequestIntervalMs)
      ),
      benchRetentionDays: positiveInteger(toolInput.benchRetentionDays),
      eventRetentionDays: positiveInteger(toolInput.eventRetentionDays),
      enrollmentGraceMinutes: positiveInteger(toolInput.enrollmentGraceMinutes),
      idempotencyKey: `schedule:${claimedSchedule.id}:janitor-plan:${key}`,
      now
    });
    const refused = scheduleAdmissionFailure(store, claimedSchedule, admissionNow());
    // An expired but still matching claim enters the existing deadline-stop path, which
    // records an execution with no newly admitted effects. A replacement token cannot.
    if (refused && refused.recovery?.state !== "lease-expired") return { ...refused, lifecyclePlan: planned.plan };
    const applied = await applyJanitorPlanOnStore(store, {
      workspaceId: claimedSchedule.workspaceId,
      projectId: claimedSchedule.projectId,
      actorId: input.actorId,
      surface: input.surface,
      // Apply re-derives authority from the frozen plan and re-asserts the principal against
      // this same trusted id; a plan minted under system authority cannot be applied without it.
      trustedSystemMaintenanceActorId: trusted?.trustedSystemMaintenanceActorId,
      planId: planned.plan.id,
      planHash: planned.plan.hash,
      deadlineAt: lease.deadlineAt(),
      now
    });
    const leaseStopped = applied.execution.items.some((item) => item.errors?.includes("schedule-lease-deadline"));
    const finalization = appendMaterializedScheduleState(store, claimedSchedule, input, now, {
      // Observability for the operator: which authority the nightly job actually ran under, and
      // — when it stayed tenant — that the host configuration is the reason it cannot purge.
      metadata: {
        lastJanitorAuthority: planned.plan.authority.kind,
        lastJanitorExecutionStatus: applied.execution.status,
        // The status readout resolves these ids to a canonical terminal receipt; a plan or a
        // watchdog timestamp alone never proves that this scheduled pass reached its executor.
        lastJanitorExecutionId: applied.execution.id,
        lastJanitorReceiptId: applied.receipt.id,
        lastJanitorStopReason: leaseStopped ? "lease-deadline" : undefined,
        // A lease-stopped run is partial, not a successful maintenance pass: keep the previous
        // watchdog success stamp instead of renewing it.
        ...(leaseStopped ? { schedulerLastSuccessAt: claimedSchedule.metadata?.schedulerLastSuccessAt } : {}),
        ...(trusted ? {} : { lastJanitorAuthorityEnv: SYSTEM_MAINTENANCE_ACTOR_ENV })
      }
    });
    return {
      ...finalization,
      receipt: applied.receipt,
      lifecyclePlan: planned.plan,
      lifecycleExecution: applied.execution
    };
  }

  if (claimedSchedule.targetKind !== "operation") {
    // On the hydrating backend, resolve authoritative ledger counts for the hub-adoption window so
    // the freeze refuses to compute routed/bypass over a partially hydrated snapshot (the nightly
    // job is the most likely source of a frozen wrong number). Other target kinds don't touch it.
    let windowAuthorityCounts: LedgerWindowCounts | undefined;
    if (claimedSchedule.targetKind === "metric-snapshot" && hasLedgerWindowCounter(store)) {
      const windowDays = normalizeMetricWindowDays(
        typeof claimedSchedule.toolInput?.windowDays === "number" ? claimedSchedule.toolInput.windowDays : undefined
      );
      const since = new Date(Date.parse(now) - windowDays * 24 * 60 * 60 * 1000).toISOString();
      windowAuthorityCounts = await store.countLedgerWindow({
        workspaceId: claimedSchedule.workspaceId,
        projectId: claimedSchedule.projectId,
        since,
        until: now
      });
    }
    return materializeClaimedWorkflowScheduleRunOnStore(store, input, claimedSchedule, key, now, windowAuthorityCounts, admissionNow());
  }

  if (!claimedSchedule.targetOperationId) {
    const skipped = appendSkippedScheduleState(store, claimedSchedule, now, "operation-target-missing");
    return { ...skipped, skipped: true };
  }

  const opened = await openOperationCycleViaStore(store, {
    workspaceId: claimedSchedule.workspaceId,
    projectId: claimedSchedule.projectId,
    actorId: input.actorId,
    surface: input.surface,
    operationRef: claimedSchedule.targetOperationId,
    // Land the cycle task in the schedule's configured agent inbox (spine repair #1).
    assignedActorId: claimedSchedule.actorId,
    scheduleId: claimedSchedule.id,
    intervalMinutes: claimedSchedule.intervalMinutes,
    // The window comes from the schedule clock, not the runner clock (amendment v1.1 #7).
    dueAt: operationCycleDueAt(input.dueAt ?? claimedSchedule.claimDueAt ?? claimedSchedule.nextRunAt),
    idempotencyKey: key,
    now
  });
  const finalization = appendMaterializedScheduleState(store, claimedSchedule, input, now, {
    runId: opened.runId,
    taskId: opened.taskId,
    blocked: false
  });
  return {
    ...finalization,
    // On overrun no new cycle/task opened; the fire is recorded as a cycle_overrun run event.
    task: opened.overrun ? undefined : opened.task,
    receipt: opened.receipt
  };
}

function reconcileMaterializedScheduleTask(
  store: ScheduleStore,
  input: RunWorkflowScheduleInput,
  schedule: WorkflowSchedule,
  task: CreateWorkflowTaskResult["task"]
): ScheduleStateResult {
  const current = currentScheduleState(store, schedule);
  if (scheduleMaterializationCurrent(current, input, task)) return { schedule: current };
  const activeKey = (current.metadata?.activeRunClaim as { key?: unknown } | undefined)?.key;
  // A committed task can finish its own interrupted admission. It cannot consume a claim
  // for a different slot. Unknown legacy claim linkage stays unresolved until inspection.
  if (current.claimToken && activeKey !== task.idempotencyKey) {
    return { schedule: current, recovery: { state: "claim-lost", materialized: true } };
  }
  return appendMaterializedScheduleState(store, current, input, input.now ?? new Date().toISOString(), {
    runId: task.runId,
    taskId: task.id,
    blocked: task.status === "blocked"
  });
}

function runWorkflowScheduleNowOnStore(store: ScheduleStore, input: RunWorkflowScheduleInput): RunWorkflowScheduleResult {
  const plan = planWorkflowScheduleRun(store.snapshot(), input);
  if (plan.kind === "skipped") {
    return {
      schedule: plan.schedule,
      skipped: true,
      existing: plan.existing
    };
  }
  if (plan.kind === "existing") {
    return { ...reconcileMaterializedScheduleTask(store, input, plan.schedule, plan.task), task: plan.task, receipt: plan.receipt, existing: true };
  }
  if (plan.kind === "missing-receipt") {
    const receipt = repairWorkflowTaskCreationReceipt(store, plan.task);
    return { ...reconcileMaterializedScheduleTask(store, input, plan.schedule, plan.task), task: plan.task, receipt, existing: true };
  }

  const claimedSchedule = store.appendWorkflowSchedule(plan.claimedSchedule);
  return materializeClaimedWorkflowScheduleRunOnStore(store, input, claimedSchedule, plan.key, plan.now);
}

async function runWorkflowScheduleNowViaStore(store: WorkflowScheduleRunRepository, input: RunWorkflowScheduleInput): Promise<RunWorkflowScheduleResult> {
  if (store.runWorkflowScheduleNowAtomic) {
    const result = await store.runWorkflowScheduleNowAtomic(input);
    return result.existing && !result.skipped && result.task
      ? { ...result, ...reconcileMaterializedScheduleTask(store, input, result.schedule, result.task) }
      : result;
  }
  const target = store.snapshot().workflowSchedules.find((item) => item.id === input.scheduleId && inExecutionScope(item, input));
  if (target?.targetKind === "janitor") {
    const plan = planWorkflowScheduleRun(store.snapshot(), input);
    if (plan.kind === "skipped") return { schedule: plan.schedule, skipped: true, existing: plan.existing };
    if (plan.kind === "existing") return { schedule: plan.schedule, task: plan.task, receipt: plan.receipt, existing: true };
    if (plan.kind === "missing-receipt") {
      return {
        schedule: plan.schedule,
        task: plan.task,
        receipt: repairWorkflowTaskCreationReceipt(store, plan.task),
        existing: true
      };
    }
    const claimedSchedule = store.appendWorkflowSchedule(plan.claimedSchedule);
    return materializeClaimedWorkflowScheduleRunViaStore(store, input, claimedSchedule, plan.key, plan.now);
  }
  return store.runWorkflowScheduleNow(input);
}

function runDueWorkflowSchedulesOnStore(store: ScheduleStore, input: RunDueWorkflowSchedulesInput): RunDueWorkflowSchedulesResult {
  const now = input.now ?? new Date().toISOString();
  const due = (store.snapshot().workflowSchedules ?? [])
    .filter((schedule) => inExecutionScope(schedule, input))
    .filter((schedule) => schedule.status !== "archived")
    // nextRunAt is stored as supplied, so an older row can carry an offset or no fraction: due by the
    // instant, and a value that is not a strict instant keeps the string compare it had.
    .filter((schedule) => isoInstantAtOrBefore(schedule.nextRunAt, now))
    .sort((left, right) => compareIsoInstants(left.nextRunAt, right.nextRunAt));
  const ran: RunWorkflowScheduleResult[] = [];
  const skipped: WorkflowSchedule[] = [];
  for (const schedule of due) {
    if (schedule.status !== "active") {
      skipped.push(schedule);
      continue;
    }
    try {
      const result = runWorkflowScheduleNowOnStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: input.surface,
        trustedSystemMaintenanceActorId: input.trustedSystemMaintenanceActorId,
        scheduleId: schedule.id,
        dueAt: schedule.nextRunAt,
        now
      });
      if (result.skipped) skipped.push(result.schedule);
      else ran.push(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const latest = store.snapshot().workflowSchedules.find((item) => item.id === schedule.id) ?? schedule;
      if (shouldPreserveScheduleOnFailure(latest, error, now)) {
        skipped.push(latest);
        continue;
      }
      skipped.push(store.appendWorkflowSchedule({
        ...(error instanceof ScheduleAttemptError ? clearScheduleClaim(latest) : latest),
        updatedAt: now,
        version: (latest.version ?? 1) + 1,
        metadata: buildSafeEnvelope({
          ...(error instanceof ScheduleAttemptError ? scheduleMetadataWithoutClaim(latest) : latest.metadata),
          lastRunError: message,
          lastRunErrorAt: now,
          schedulerLastAttemptAt: now
        })
      }));
    }
  }
  return { ran, skipped };
}

async function runDueWorkflowSchedulesViaStore(
  store: WorkflowScheduleRunRepository,
  input: RunDueWorkflowSchedulesInput
): Promise<RunDueWorkflowSchedulesResult> {
  const now = input.now ?? new Date().toISOString();
  const tickStartedAt = performance.now();
  const due = (store.snapshot().workflowSchedules ?? [])
    .filter((schedule) => inExecutionScope(schedule, input))
    .filter((schedule) => schedule.status !== "archived")
    // nextRunAt is stored as supplied, so an older row can carry an offset or no fraction: due by the
    // instant, and a value that is not a strict instant keeps the string compare it had.
    .filter((schedule) => isoInstantAtOrBefore(schedule.nextRunAt, now))
    .sort((left, right) => compareIsoInstants(left.nextRunAt, right.nextRunAt));
  const ran: RunWorkflowScheduleResult[] = [];
  const skipped: WorkflowSchedule[] = [];
  for (const schedule of due) {
    if (schedule.status !== "active") {
      skipped.push(schedule);
      continue;
    }
    try {
      const result = await runWorkflowScheduleNowViaStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: input.surface,
        trustedSystemMaintenanceActorId: input.trustedSystemMaintenanceActorId,
        scheduleId: schedule.id,
        dueAt: schedule.nextRunAt,
        // Keep the tick's due cutoff, but give each later claim its own current lease clock.
        now: new Date(Date.parse(now) + Math.max(0, performance.now() - tickStartedAt)).toISOString()
      });
      if (result.skipped) skipped.push(result.schedule);
      else ran.push(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const latest = store.snapshot().workflowSchedules.find((item) => item.id === schedule.id) ?? schedule;
      if (shouldPreserveScheduleOnFailure(latest, error, now)) {
        skipped.push(latest);
        continue;
      }
      skipped.push(store.appendWorkflowSchedule({
        ...(error instanceof ScheduleAttemptError ? clearScheduleClaim(latest) : latest),
        updatedAt: now,
        version: (latest.version ?? 1) + 1,
        metadata: buildSafeEnvelope({
          ...(error instanceof ScheduleAttemptError ? scheduleMetadataWithoutClaim(latest) : latest.metadata),
          lastRunError: message,
          lastRunErrorAt: now,
          schedulerLastAttemptAt: now
        })
      }));
    }
  }
  return { ran, skipped };
}

registerScheduleRunners({
  materializeClaimedWorkflowScheduleRunOnStore,
  materializeClaimedWorkflowScheduleRunViaStore,
  runWorkflowScheduleNowOnStore,
  runWorkflowScheduleNowViaStore,
  runDueWorkflowSchedulesOnStore,
  runDueWorkflowSchedulesViaStore
});
