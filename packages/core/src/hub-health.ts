import { randomUUID } from "node:crypto";
import { computeGovernanceRoi, scopeReceipts } from "./roi.js";
import { gardenerConfigFromWorkspace } from "./skill-gardener.js";
import { effectivenessScore } from "./skill-forge/usage.js";
import { knobNumber } from "./tuning/index.js";
import type { HubTuning } from "./tuning/index.js";
import type { DelegationRecord, HealthScoreSnapshot, HubDataset, RetrievalReceipt, RetrievalUsageRecord, RunRecord, SkillUsageRecord, UUID } from "./types.js";

/**
 * Hub health is a deterministic read-side projection over existing workspace
 * state. Like governance ROI, it writes nothing: no receipts, no tables, no
 * snapshots. The score transforms below are deliberately simple and monotonic;
 * missing row families surface as null/insufficient-data instead of synthetic
 * neutral values.
 */

export const HUB_HEALTH_THRESHOLDS = {
  retrievalDroppedRelevantSaturation: 5,
  retrievalUsageConversionFloor: 0.25,
  skillOpenBacklogSaturation: 10,
  skillOldestOpenSaturationDays: 30,
  skillStaleInProgressSaturation: 3,
  governanceApprovalComfortRate: 0.2,
  governanceApprovalSaturationRate: 0.8,
  reliabilityStuckRunHours: 2,
  delegationSuccessWindowDays: 7
} as const;

/**
 * v3 (2026-08-23): the reliability delegation term is now a seven-day outcome rate with
 * retained-record coverage and an explicit unavailable state. Delegations outside the window no
 * longer move the score, so stored reliability scores are not comparable with v2.
 *
 * v2 (2026-08-08): the governance axis dropped its 0.2 `chainContiguousByScope` term — a
 * window-bounded adjacency check that could not prove chain integrity — and renormalized the
 * three surviving weights.
 */
export const HUB_HEALTH_SCORE_VERSION = "hub-health-v3";

export type HubHealthAxisName = "retrieval" | "skills" | "governance" | "reliability";
export type HubHealthStatus = "scored" | "insufficient-data";

export interface HubHealthScope {
  workspaceId: UUID;
  projectId?: UUID;
}

export interface HubHealthMissingSignal {
  axis: HubHealthAxisName;
  signal: string;
  reason: string;
}

export interface HubHealthAxis<TEvidence extends Record<string, unknown>> {
  score: number | null;
  status: HubHealthStatus;
  strongestEvidence: string;
  evidence: TEvidence;
  missingSignals: HubHealthMissingSignal[];
}

export interface RetrievalHealthEvidence extends Record<string, unknown> {
  /** Rolling window (days) applied before scoring; from health.retrievalAxisWindowDays. */
  windowDays: number;
  /** Receipts inside the window that actually drove the score (== receiptCount);
   * emitted explicitly so the score is self-describing about what it counted. */
  windowedReceiptCount: number;
  receiptCount: number;
  degradedCount: number;
  degradationRate: number | null;
  healthyArmShare: number | null;
  truncatedCount: number;
  truncationRate: number | null;
  averageDroppedRelevant: number | null;
  retrievalUsageRecordCount: number;
  usageConversionRate: number | null;
  cacheStatusCounts: Record<RetrievalReceipt["cacheStatus"], number>;
  executionArmCounts: Record<string, number>;
}

export interface SkillsHealthEvidence extends Record<string, unknown> {
  usageRecordCount: number;
  outcomeRecordCount: number;
  outcomeCount: number;
  averageEffectiveness: number | null;
  openImprovementCount: number;
  inProgressImprovementCount: number;
  staleInProgressCount: number;
  oldestOpenAgeHours: number | null;
  gardenerStaleWindowHours: number;
}

export interface GovernanceHealthEvidence extends Record<string, unknown> {
  receiptCount: number;
  failureRate: number | null;
  blockedRate: number | null;
  approvalGatedRate: number | null;
  /**
   * Reported as evidence only — deliberately UNSCORED. It is integer adjacency over the
   * hydrated receipt slice (see `GovernanceRoi.visibleSequenceAdjacency`), not chain
   * integrity, so it must not contribute an integrity-shaped number to the axis score.
   */
  visibleSequenceAdjacency: boolean | null;
}

export interface DelegationSuccessRateCoverage {
  /** Fixed rolling outcome window represented by the rate. */
  windowDays: number;
  /** Actual in-window delegation timestamps retained by this dataset snapshot. */
  observedSpan: { from: string | null; to: string | null };
  /** Conservative proof: at least one retained row reaches the requested window start. */
  complete: boolean;
  /** The rate is derived from the hydrated retention slice, not an all-time ledger. */
  basis: "retained-records";
}

export interface ReliabilityHealthEvidence extends Record<string, unknown> {
  runCount: number;
  terminalRunCount: number;
  failedRunCount: number;
  runFailureRate: number | null;
  runningRunCount: number;
  stuckRunPopulationCount: number;
  stuckRunCount: number;
  stuckRunShare: number | null;
  workflowTaskCount: number;
  terminalWorkflowTaskCount: number;
  failedWorkflowTaskCount: number;
  workflowTaskFailureRate: number | null;
  delegationCount: number;
  terminalDelegationCount: number;
  delegationSuccessRate: number | null;
  delegationSuccessRateUnavailableReason: string | null;
  delegationSuccessRateCoverage: DelegationSuccessRateCoverage;
}

export interface HubHealthProjection {
  axes: {
    retrieval: HubHealthAxis<RetrievalHealthEvidence>;
    skills: HubHealthAxis<SkillsHealthEvidence>;
    governance: HubHealthAxis<GovernanceHealthEvidence>;
    reliability: HubHealthAxis<ReliabilityHealthEvidence>;
  };
  computedAt: string;
  scope: HubHealthScope;
  missingSignals: HubHealthMissingSignal[];
}

export interface HubHealthOptions {
  now?: string | Date;
  /** Resolved workspace tuning (or a replay candidate). Falls back to
   * DEFAULT_TUNING when omitted — same pattern every knob consumer uses. */
  tuning?: HubTuning;
}

const RETRIEVAL_HEALTHY_ARMS = new Set(["supabase_pgvector_rpc", "local_vector_cache"]);
const RUN_TERMINAL_STATUSES = new Set(["succeeded", "failed", "blocked", "cancelled"]);
const WORKFLOW_TASK_TERMINAL_STATUSES = new Set(["succeeded", "failed", "blocked", "cancelled"]);
const DELEGATION_TERMINAL_STATUSES = new Set(["succeeded", "failed", "blocked", "cancelled"]);

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function round(value: number | null): number | null {
  return value === null ? null : Number(value.toFixed(4));
}

function parseMs(value: string | Date | undefined): number | null {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function hoursBetween(earlier: string | undefined, nowMs: number): number | null {
  const earlierMs = parseMs(earlier);
  if (earlierMs === null) return null;
  return Math.max(0, (nowMs - earlierMs) / (60 * 60 * 1000));
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** A row is inside the rolling window iff it carries a parseable createdAt at or
 * after the window start. Undated rows can't be placed in time, so they age out —
 * the honest posture, never counted as "recent". */
function withinWindow(createdAt: string | undefined, windowStartMs: number): boolean {
  const ms = parseMs(createdAt);
  return ms !== null && ms >= windowStartMs;
}

function weightedScore(parts: Array<{ value: number | null; weight: number }>): number | null {
  let totalWeight = 0;
  let total = 0;
  for (const part of parts) {
    if (part.value === null) continue;
    totalWeight += part.weight;
    total += clamp01(part.value) * part.weight;
  }
  return totalWeight > 0 ? round(total / totalWeight) : null;
}

function missing(axis: HubHealthAxisName, signal: string, reason: string): HubHealthMissingSignal {
  return { axis, signal, reason };
}

function inScope<T extends { workspaceId: UUID; projectId?: UUID }>(rows: T[] | undefined, scope: HubHealthScope): T[] {
  return (rows ?? []).filter(
    (row) => row.workspaceId === scope.workspaceId && (scope.projectId === undefined || row.projectId === scope.projectId)
  );
}

function requireScope(dataset: HubDataset, scope: HubHealthScope): void {
  if (!dataset) throw new Error("computeHubHealth: dataset is required");
  if (!scope.workspaceId) throw new Error("computeHubHealth: scope.workspaceId is required");
  const workspace = dataset.workspaces.find((item) => item.id === scope.workspaceId);
  if (!workspace) throw new Error(`computeHubHealth: workspace not found: ${scope.workspaceId}`);
  if (scope.projectId) {
    const project = dataset.projects.find((item) => item.id === scope.projectId && item.workspaceId === scope.workspaceId);
    if (!project) throw new Error(`computeHubHealth: project not found in workspace: ${scope.projectId}`);
  }
}

function booleanMetadata(receipt: RetrievalReceipt, key: string): boolean | undefined {
  const value = receipt.metadata?.[key];
  return typeof value === "boolean" ? value : undefined;
}

function numberMetadata(receipt: RetrievalReceipt, key: string): number | undefined {
  const value = receipt.metadata?.[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function executionArm(receipt: RetrievalReceipt): string | undefined {
  const direct = receipt.metadata?.execution;
  if (typeof direct === "string" && direct.length > 0) return direct;
  const execution = receipt.metadata?.retrievalExecution;
  if (!execution || typeof execution !== "object" || Array.isArray(execution)) return undefined;
  const arm = (execution as Record<string, unknown>).arm;
  return typeof arm === "string" && arm.length > 0 ? arm : undefined;
}

function degraded(receipt: RetrievalReceipt): boolean {
  const direct = booleanMetadata(receipt, "degraded");
  if (direct !== undefined) return direct;
  const execution = receipt.metadata?.retrievalExecution;
  if (!execution || typeof execution !== "object" || Array.isArray(execution)) return false;
  return (execution as Record<string, unknown>).degraded === true;
}

function retrievalUsageConversion(records: RetrievalUsageRecord[]): number | null {
  const withInjectionCounters = records.filter((record) => typeof record.injectionCount === "number" && record.injectionCount > 0);
  if (withInjectionCounters.length === 0) return null;
  const injected = withInjectionCounters.reduce((sum, record) => sum + (record.injectionCount ?? 0), 0);
  const usedAfterInjection = withInjectionCounters.reduce((sum, record) => sum + (record.usedAfterInjectionCount ?? 0), 0);
  return injected > 0 ? usedAfterInjection / injected : null;
}

function computeRetrievalAxis(
  dataset: HubDataset,
  scope: HubHealthScope,
  now: Date,
  tuning?: HubTuning
): HubHealthAxis<RetrievalHealthEvidence> {
  // Honest rolling window (ctx-v3 T1a): receipts and usage only count while they
  // are recent, so a healed degradation and a stale success both age out instead
  // of lingering until dataset row turnover pushes them off.
  const windowDays = knobNumber("health.retrievalAxisWindowDays", tuning);
  const windowStartMs = now.getTime() - windowDays * MS_PER_DAY;
  const scopedReceipts = inScope(dataset.retrievalReceipts, scope);
  const scopedUsage = inScope(dataset.retrievalUsage, scope);
  const receipts = scopedReceipts.filter((receipt) => withinWindow(receipt.createdAt, windowStartMs));
  const usage = scopedUsage.filter((record) => withinWindow(record.createdAt, windowStartMs));
  const missingSignals: HubHealthMissingSignal[] = [];
  const cacheStatusCounts: RetrievalHealthEvidence["cacheStatusCounts"] = { hit: 0, miss: 0, bypass: 0 };
  const executionArmCounts: Record<string, number> = {};

  for (const receipt of receipts) {
    cacheStatusCounts[receipt.cacheStatus] += 1;
    const arm = executionArm(receipt) ?? "unknown";
    executionArmCounts[arm] = (executionArmCounts[arm] ?? 0) + 1;
  }

  if (scopedReceipts.length === 0) {
    missingSignals.push(missing("retrieval", "retrieval_receipts", "no retrieval receipts in scope"));
  } else if (receipts.length === 0) {
    // All-time receipts exist but none inside the window — insufficient recent
    // signal, never a fabricated neutral score (28c46cf4 honest-nulls).
    missingSignals.push(missing("retrieval", "retrieval_receipts", `retrieval receipts exist but none within the last ${windowDays}d window`));
  }
  if (scopedUsage.length === 0) {
    missingSignals.push(missing("retrieval", "retrieval_usage_records", "no retrieval usage feedback records in scope"));
  } else if (usage.length === 0) {
    missingSignals.push(missing("retrieval", "retrieval_usage_records", `retrieval usage records exist but none within the last ${windowDays}d window`));
  }

  const degradedCount = receipts.filter(degraded).length;
  const healthyArmCount = receipts.filter((receipt) => {
    const arm = executionArm(receipt);
    return arm !== undefined && RETRIEVAL_HEALTHY_ARMS.has(arm) && !degraded(receipt);
  }).length;
  const droppedRelevantValues = receipts.map((receipt) => numberMetadata(receipt, "droppedRelevantCount") ?? 0);
  const averageDroppedRelevant = receipts.length
    ? droppedRelevantValues.reduce((sum, value) => sum + value, 0) / receipts.length
    : null;
  const usageConversionRate = retrievalUsageConversion(usage);
  if (usage.length > 0 && usageConversionRate === null) {
    missingSignals.push(missing("retrieval", "retrieval_usage_conversion", "usage records have no injection counters yet"));
  }

  const degradationRate = receipts.length ? degradedCount / receipts.length : null;
  const healthyArmShare = receipts.length ? healthyArmCount / receipts.length : null;
  const truncationRate = receipts.length ? receipts.filter((receipt) => receipt.truncated).length / receipts.length : null;
  const truncationPressureScore = averageDroppedRelevant === null
    ? null
    : 1 - Math.min(1, averageDroppedRelevant / HUB_HEALTH_THRESHOLDS.retrievalDroppedRelevantSaturation);
  const usageScore = usageConversionRate === null
    ? null
    : Math.min(1, usageConversionRate / HUB_HEALTH_THRESHOLDS.retrievalUsageConversionFloor);
  const score = receipts.length === 0
    ? null
    : weightedScore([
      { value: degradationRate === null ? null : 1 - degradationRate, weight: 0.35 },
      { value: healthyArmShare, weight: 0.25 },
      { value: truncationPressureScore, weight: 0.25 },
      { value: usageScore, weight: 0.15 }
    ]);

  return {
    score,
    status: score === null ? "insufficient-data" : "scored",
    strongestEvidence: receipts.length === 0
      ? "no retrieval receipts"
      : `${degradedCount}/${receipts.length} degraded, avg dropped relevant ${round(averageDroppedRelevant)}`,
    evidence: {
      windowDays,
      windowedReceiptCount: receipts.length,
      receiptCount: receipts.length,
      degradedCount,
      degradationRate: round(degradationRate),
      healthyArmShare: round(healthyArmShare),
      truncatedCount: receipts.filter((receipt) => receipt.truncated).length,
      truncationRate: round(truncationRate),
      averageDroppedRelevant: round(averageDroppedRelevant),
      retrievalUsageRecordCount: usage.length,
      usageConversionRate: round(usageConversionRate),
      cacheStatusCounts,
      executionArmCounts
    },
    missingSignals
  };
}

function outcomeCount(record: SkillUsageRecord): number {
  const outcomes = record.outcomes;
  return outcomes ? outcomes.helped + outcomes.neutral + outcomes.misled + outcomes.stale : 0;
}

function computeSkillsAxis(dataset: HubDataset, scope: HubHealthScope, now: Date): HubHealthAxis<SkillsHealthEvidence> {
  const usageRecords = inScope(dataset.skillUsage, scope);
  const outcomeRecords = usageRecords.filter((record) => outcomeCount(record) > 0);
  const improvements = inScope(dataset.skillImprovements, scope);
  const open = improvements.filter((item) => item.status === "open");
  const inProgress = improvements.filter((item) => item.status === "in-progress");
  const workspace = dataset.workspaces.find((item) => item.id === scope.workspaceId);
  const gardenerConfig = gardenerConfigFromWorkspace(workspace);
  const nowMs = now.getTime();
  const staleInProgress = inProgress.filter((item) => {
    const age = hoursBetween(item.updatedAt, nowMs);
    return age !== null && age > gardenerConfig.inProgressStaleHours;
  });
  const oldestOpenAgeHours = open
    .map((item) => hoursBetween(item.createdAt, nowMs))
    .filter((value): value is number => value !== null)
    .sort((left, right) => right - left)[0] ?? null;
  const missingSignals: HubHealthMissingSignal[] = [];
  if (outcomeRecords.length === 0) {
    missingSignals.push(missing("skills", "skill_usage_records.outcomes", "no skill usage records with recorded outcomes in scope"));
  }
  if (improvements.length === 0) {
    missingSignals.push(missing("skills", "skill_improvements", "no skill improvement backlog rows in scope"));
  }

  const totalOutcomeCount = outcomeRecords.reduce((sum, record) => sum + outcomeCount(record), 0);
  const averageEffectiveness = outcomeRecords.length
    ? outcomeRecords.reduce((sum, record) => sum + effectivenessScore(record, undefined, { now }), 0) / outcomeRecords.length
    : null;
  const backlogPressure = Math.min(1, open.length / HUB_HEALTH_THRESHOLDS.skillOpenBacklogSaturation);
  const oldestOpenPressure = oldestOpenAgeHours === null
    ? 0
    : Math.min(1, oldestOpenAgeHours / 24 / HUB_HEALTH_THRESHOLDS.skillOldestOpenSaturationDays);
  const stalePressure = Math.min(1, staleInProgress.length / HUB_HEALTH_THRESHOLDS.skillStaleInProgressSaturation);
  // Empty improvements cannot distinguish a clean garden from a never-run gardener, so exclude backlog/stale weights.
  const backlogScore = improvements.length === 0 ? null : 1 - Math.max(backlogPressure, oldestOpenPressure);
  const staleScore = improvements.length === 0 ? null : 1 - stalePressure;
  const score = outcomeRecords.length === 0
    ? null
    : weightedScore([
      { value: averageEffectiveness, weight: 0.55 },
      { value: backlogScore, weight: 0.25 },
      { value: staleScore, weight: 0.2 }
    ]);

  return {
    score,
    status: score === null ? "insufficient-data" : "scored",
    strongestEvidence: outcomeRecords.length === 0
      ? "no recorded skill outcomes"
      : `${totalOutcomeCount} outcomes, ${open.length} open improvements, ${staleInProgress.length} stale in-progress`,
    evidence: {
      usageRecordCount: usageRecords.length,
      outcomeRecordCount: outcomeRecords.length,
      outcomeCount: totalOutcomeCount,
      averageEffectiveness: round(averageEffectiveness),
      openImprovementCount: open.length,
      inProgressImprovementCount: inProgress.length,
      staleInProgressCount: staleInProgress.length,
      oldestOpenAgeHours: round(oldestOpenAgeHours),
      gardenerStaleWindowHours: gardenerConfig.inProgressStaleHours
    },
    missingSignals
  };
}

function approvalScore(gatedRate: number): number {
  const comfort = HUB_HEALTH_THRESHOLDS.governanceApprovalComfortRate;
  const saturation = HUB_HEALTH_THRESHOLDS.governanceApprovalSaturationRate;
  if (gatedRate <= comfort) return 1;
  if (gatedRate >= saturation) return 0;
  return 1 - (gatedRate - comfort) / (saturation - comfort);
}

function computeGovernanceAxis(dataset: HubDataset, scope: HubHealthScope): HubHealthAxis<GovernanceHealthEvidence> {
  const receipts = scopeReceipts(dataset.receipts, scope);
  const roi = computeGovernanceRoi(receipts);
  const missingSignals: HubHealthMissingSignal[] = [];
  if (receipts.length === 0) {
    missingSignals.push(missing("governance", "tool_call_receipts", "no tool-call receipts in scope"));
  }
  // Three scored terms, weights summing to 1.0. The former fourth term
  // (`chainContiguousByScope`, weight 0.2) was REMOVED in hub-health-v2: it checks integer
  // adjacency inside the hydrated slice and can prove nothing about chain integrity, so it
  // contributed a fake integrity signal — a bounded window makes it ~always 1. The remaining
  // weights are the old 0.35 / 0.25 / 0.20 renormalized over the surviving 0.8, stated
  // explicitly so dropping the fake term does not silently re-rank the real signals.
  const score = receipts.length === 0
    ? null
    : weightedScore([
      { value: 1 - roi.rates.failed, weight: 0.4375 },
      { value: 1 - roi.rates.blocked, weight: 0.3125 },
      { value: approvalScore(roi.approval.gatedRate), weight: 0.25 }
    ]);
  return {
    score,
    status: score === null ? "insufficient-data" : "scored",
    strongestEvidence: receipts.length === 0
      ? "no governance receipts"
      : `${roi.byStatus.failed}/${receipts.length} failed, ${roi.byStatus.blocked}/${receipts.length} blocked`,
    evidence: {
      receiptCount: receipts.length,
      failureRate: receipts.length ? round(roi.rates.failed) : null,
      blockedRate: receipts.length ? round(roi.rates.blocked) : null,
      approvalGatedRate: receipts.length ? round(roi.approval.gatedRate) : null,
      visibleSequenceAdjacency: receipts.length ? roi.visibleSequenceAdjacency : null
    },
    missingSignals
  };
}

function lastRunEventAt(run: RunRecord, dataset: HubDataset): string {
  const latestEvent = (dataset.runEvents ?? [])
    .filter((event) => event.runId === run.id)
    .map((event) => event.occurredAt)
    .sort((left, right) => Date.parse(right) - Date.parse(left))[0];
  return latestEvent ?? run.updatedAt ?? run.startedAt;
}

function computeReliabilityAxis(dataset: HubDataset, scope: HubHealthScope, now: Date): HubHealthAxis<ReliabilityHealthEvidence> {
  const runs = inScope(dataset.runs, scope);
  const workflowTasks = inScope(dataset.workflowTasks, scope);
  const scopedDelegations = inScope(dataset.delegationRecords, scope);
  const delegationWindowDays = HUB_HEALTH_THRESHOLDS.delegationSuccessWindowDays;
  const delegationWindowStartMs = now.getTime() - delegationWindowDays * MS_PER_DAY;
  const delegations: DelegationRecord[] = [];
  let oldestRetainedDelegationMs: number | null = null;
  let observedDelegationFromMs: number | null = null;
  let observedDelegationToMs: number | null = null;
  for (const record of scopedDelegations) {
    const observedAtMs = parseMs(record.completedAt ?? record.updatedAt);
    if (observedAtMs === null) continue;
    oldestRetainedDelegationMs = oldestRetainedDelegationMs === null
      ? observedAtMs
      : Math.min(oldestRetainedDelegationMs, observedAtMs);
    if (observedAtMs < delegationWindowStartMs || observedAtMs > now.getTime()) continue;
    delegations.push(record);
    observedDelegationFromMs = observedDelegationFromMs === null
      ? observedAtMs
      : Math.min(observedDelegationFromMs, observedAtMs);
    observedDelegationToMs = observedDelegationToMs === null
      ? observedAtMs
      : Math.max(observedDelegationToMs, observedAtMs);
  }
  const missingSignals: HubHealthMissingSignal[] = [];
  if (runs.length === 0) missingSignals.push(missing("reliability", "runs", "no workflow/run records in scope"));
  if (workflowTasks.length === 0) missingSignals.push(missing("reliability", "workflow_tasks", "no workflow task records in scope"));
  if (scopedDelegations.length === 0) {
    missingSignals.push(missing("reliability", "delegation_records", "no delegation records in scope"));
  } else if (delegations.length === 0) {
    missingSignals.push(missing("reliability", "delegation_records", `delegation records exist but none within the last ${delegationWindowDays}d window`));
  }

  const terminalRuns = runs.filter((run) => RUN_TERMINAL_STATUSES.has(run.status));
  const failedRuns = terminalRuns.filter((run) => run.status === "failed" || run.status === "blocked");
  const runningRuns = runs.filter((run) => run.status === "running");
  const stuckRunPopulation = runs.filter((run) => !RUN_TERMINAL_STATUSES.has(run.status));
  const stuckThresholdHours = HUB_HEALTH_THRESHOLDS.reliabilityStuckRunHours;
  const stuckRuns = stuckRunPopulation.filter((run) => {
    const age = hoursBetween(lastRunEventAt(run, dataset), now.getTime());
    return age !== null && age > stuckThresholdHours;
  });
  const terminalTasks = workflowTasks.filter((task) => WORKFLOW_TASK_TERMINAL_STATUSES.has(task.status));
  const failedTasks = terminalTasks.filter((task) => task.status === "failed" || task.status === "blocked");
  const terminalDelegations = delegations.filter((record) => DELEGATION_TERMINAL_STATUSES.has(record.status));
  const succeededDelegations = terminalDelegations.filter((record) => record.status === "succeeded");

  const runFailureRate = terminalRuns.length ? failedRuns.length / terminalRuns.length : null;
  const stuckRunShare = stuckRunPopulation.length ? stuckRuns.length / stuckRunPopulation.length : runs.length ? 0 : null;
  const workflowTaskFailureRate = terminalTasks.length ? failedTasks.length / terminalTasks.length : null;
  const delegationSuccessRate = terminalDelegations.length ? succeededDelegations.length / terminalDelegations.length : null;
  const delegationSuccessRateUnavailableReason = terminalDelegations.length === 0
    ? `no terminal delegations in the last ${delegationWindowDays}d window`
    : null;
  const delegationSuccessRateCoverage: DelegationSuccessRateCoverage = {
    windowDays: delegationWindowDays,
    observedSpan: {
      from: observedDelegationFromMs === null ? null : new Date(observedDelegationFromMs).toISOString(),
      to: observedDelegationToMs === null ? null : new Date(observedDelegationToMs).toISOString()
    },
    complete: oldestRetainedDelegationMs !== null && oldestRetainedDelegationMs <= delegationWindowStartMs,
    basis: "retained-records"
  };
  if (terminalRuns.length === 0 && runs.length > 0) {
    missingSignals.push(missing("reliability", "terminal_runs", "runs exist but none are terminal yet"));
  }
  if (terminalTasks.length === 0 && workflowTasks.length > 0) {
    missingSignals.push(missing("reliability", "terminal_workflow_tasks", "workflow tasks exist but none are terminal yet"));
  }
  if (delegationSuccessRateUnavailableReason !== null) {
    missingSignals.push(missing("reliability", "terminal_delegations", delegationSuccessRateUnavailableReason));
  }

  const score = runs.length === 0 && workflowTasks.length === 0 && delegations.length === 0
    ? null
    : weightedScore([
      { value: runFailureRate === null ? null : 1 - runFailureRate, weight: 0.35 },
      { value: stuckRunShare === null ? null : 1 - stuckRunShare, weight: 0.25 },
      { value: workflowTaskFailureRate === null ? null : 1 - workflowTaskFailureRate, weight: 0.2 },
      { value: delegationSuccessRate, weight: 0.2 }
    ]);

  return {
    score,
    status: score === null ? "insufficient-data" : "scored",
    strongestEvidence: runs.length === 0 && workflowTasks.length === 0 && delegations.length === 0
      ? "no reliability records"
      : `${failedRuns.length}/${terminalRuns.length} terminal runs failed/blocked, ${stuckRuns.length}/${stuckRunPopulation.length} open stuck`,
    evidence: {
      runCount: runs.length,
      terminalRunCount: terminalRuns.length,
      failedRunCount: failedRuns.length,
      runFailureRate: round(runFailureRate),
      runningRunCount: runningRuns.length,
      stuckRunPopulationCount: stuckRunPopulation.length,
      stuckRunCount: stuckRuns.length,
      stuckRunShare: round(stuckRunShare),
      workflowTaskCount: workflowTasks.length,
      terminalWorkflowTaskCount: terminalTasks.length,
      failedWorkflowTaskCount: failedTasks.length,
      workflowTaskFailureRate: round(workflowTaskFailureRate),
      delegationCount: delegations.length,
      terminalDelegationCount: terminalDelegations.length,
      delegationSuccessRate: round(delegationSuccessRate),
      delegationSuccessRateUnavailableReason,
      delegationSuccessRateCoverage
    },
    missingSignals
  };
}

export function computeHubHealth(dataset: HubDataset, scope: HubHealthScope, options: HubHealthOptions = {}): HubHealthProjection {
  requireScope(dataset, scope);
  const nowMs = parseMs(options.now ?? new Date());
  if (nowMs === null) throw new Error("computeHubHealth: options.now must be a valid date");
  const now = new Date(nowMs);
  const axes = {
    retrieval: computeRetrievalAxis(dataset, scope, now, options.tuning),
    skills: computeSkillsAxis(dataset, scope, now),
    governance: computeGovernanceAxis(dataset, scope),
    reliability: computeReliabilityAxis(dataset, scope, now)
  };
  return {
    axes,
    computedAt: now.toISOString(),
    scope: { ...scope },
    missingSignals: [
      ...axes.retrieval.missingSignals,
      ...axes.skills.missingSignals,
      ...axes.governance.missingSignals,
      ...axes.reliability.missingSignals
    ]
  };
}

export function createHealthScoreSnapshot(projection: HubHealthProjection): HealthScoreSnapshot {
  return {
    id: randomUUID(),
    workspaceId: projection.scope.workspaceId,
    projectId: projection.scope.projectId,
    scope: projection.scope.projectId ? "project" : "global",
    axes: projection.axes as unknown as Record<string, unknown>,
    missingSignals: projection.missingSignals as unknown as Record<string, unknown>[],
    scoreVersion: HUB_HEALTH_SCORE_VERSION,
    computedAt: projection.computedAt,
    createdAt: projection.computedAt
  };
}

export function listHealthScoreSnapshots(
  dataset: HubDataset,
  input: HubHealthScope & { limit?: number }
): HealthScoreSnapshot[] {
  const limit = input.limit === undefined ? undefined : Math.max(0, Math.floor(input.limit));
  const rows = (dataset.healthScoreSnapshots ?? [])
    .filter((snapshot) =>
      snapshot.workspaceId === input.workspaceId &&
      (input.projectId === undefined
        ? snapshot.scope === "global" || !snapshot.projectId
        : snapshot.projectId === input.projectId)
    )
    .sort((left, right) => right.computedAt.localeCompare(left.computedAt) || right.createdAt.localeCompare(left.createdAt));
  return limit === undefined ? rows : rows.slice(0, limit);
}

export function latestHealthScoreSnapshot(dataset: HubDataset, scope: HubHealthScope): HealthScoreSnapshot | undefined {
  return listHealthScoreSnapshots(dataset, { ...scope, limit: 1 })[0];
}
