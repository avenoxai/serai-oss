import type { StoreBackendKind } from "../contracts/backend-capabilities.js";
import type { HubDataset, UUID } from "../types.js";
import { compareIsoInstants, isoInstantToEpochNanos } from "../iso-instant.js";
import type { LifecycleEntryHealth } from "./health.js";
import {
  BENCH_SPAN_RETENTION_OPERATION,
  hasBenchSpanRetentionStore
} from "./bench-span-retention.js";
import { ORPHAN_WORKFLOW_TASK_RECEIPT_OPERATION } from "./orphan-task-receipts.js";
import { DATA_LIFECYCLE_POLICY_HASH, DATA_LIFECYCLE_POLICY_VERSION } from "./policy.js";
import {
  dataLifecycleRegistry,
  type LifecycleRegistryEntry
} from "./registry.js";
import {
  listLifecycleExecutions,
  listLifecyclePlans,
  type LifecycleExecution,
  type LifecycleExecutionItem,
  type LifecyclePlan,
  type LifecyclePlanItem
} from "./plan.js";

export const LIFECYCLE_EXECUTION_EVIDENCE_VERSION = "lifecycle-execution-evidence.v1";
export const LIFECYCLE_RUNTIME_ROWS_METRIC = "lifecycle.runtime.loaded_rows";
export const LIFECYCLE_READOUT_LOCAL_ROW_LIMIT = 10_000;

export type LifecycleStoragePlane = "hosted-postgres" | "local-runtime" | "unknown";
export type LifecycleEvidenceFreshness = "fresh" | "stale" | "missing";

export interface LifecycleExecutionRuntime {
  backendKind?: StoreBackendKind;
  /** Support in this runtime, not proof that a remote RPC is installed or will succeed. */
  hostedSql: "supported" | "unavailable" | "unknown";
  benchSpanRetention: "supported" | "unavailable" | "unknown";
}

/** No client creation, network access, credential lookup, or mutation. */
export function lifecycleExecutionRuntimeFromStore(store: object): LifecycleExecutionRuntime {
  const source = store as {
    capabilities?: { backendKind?: StoreBackendKind };
    runJanitorRpc?: unknown;
  };
  const backendKind = source.capabilities?.backendKind;
  return {
    backendKind,
    hostedSql: backendKind === undefined ? "unknown"
      : backendKind === "supabase" && typeof source.runJanitorRpc === "function" ? "supported" : "unavailable",
    benchSpanRetention: backendKind === undefined ? "unknown"
      : backendKind === "supabase" && hasBenchSpanRetentionStore(store) ? "supported" : "unavailable"
  };
}

export interface LifecycleTerminalEffects {
  /** Logical rows removed from this relation. Never queue settlement or integrity repair. */
  removedRows: number;
  settledRows: number;
  repairedRows: number;
  /** An estimate of reusable logical space; never a claim that the database file shrank. */
  estimatedReusableBytes: number | null;
}

/** Legacy execution counters called settled rows `deleted` and repaired rows `compacted`. */
export function lifecycleTerminalEffects(
  item: Pick<LifecyclePlanItem, "registryId" | "operation">,
  result: Pick<LifecycleExecutionItem, "deleted" | "compacted" | "estimatedReusableBytes">
): LifecycleTerminalEffects {
  const settled = (item.registryId === "table:approval_requests" && item.operation === "expire") ||
    (item.registryId === "table:delegation_messages" && item.operation === "expire") ||
    (item.registryId === "table:agent_enrollments" && item.operation === "expire-stale-enrollments") ||
    (item.registryId === "table:runs" && item.operation === "settle-terminal-workflow-runs");
  const repaired = item.registryId === "table:workflow_tasks" && item.operation === ORPHAN_WORKFLOW_TASK_RECEIPT_OPERATION;
  const removed = [
    "purge-expired-policy-events", "compact-raw-bench", BENCH_SPAN_RETENTION_OPERATION,
    "purge-live-projections", "delete-safe-envelope"
  ].includes(item.operation);
  return {
    removedRows: removed && !settled && !repaired ? result.deleted : 0,
    settledRows: settled ? result.deleted : 0,
    repairedRows: repaired ? result.compacted : 0,
    estimatedReusableBytes: settled || repaired ? 0 : removed ? result.estimatedReusableBytes : null
  };
}

export interface LifecycleExecutionEvidence extends LifecycleTerminalEffects {
  version: typeof LIFECYCLE_EXECUTION_EVIDENCE_VERSION;
  backendKind?: StoreBackendKind;
  storagePlane: LifecycleStoragePlane;
  operation: string;
  mode: "apply" | "dry-run";
  outcome: "succeeded" | "partial" | "failed" | "blocked" | "unavailable";
  terminalAttempted: boolean;
  observedAt: string;
  reason?: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function unavailableReason(reason: string | undefined): boolean {
  return reason !== undefined && /backend|unsupported|unavailable|no-sql/.test(reason);
}

/** Bounded, content-free facts attached to the existing terminal item receipt. */
export function buildLifecycleItemExecutionEvidence(input: {
  item: LifecyclePlanItem;
  result: LifecycleExecutionItem;
  backendKind?: StoreBackendKind;
  observedAt: string;
}): LifecycleExecutionEvidence {
  const { item, result, backendKind } = input;
  const databaseResult = record(item.metadata?.result);
  const refusal = [databaseResult?.skipped, databaseResult?.blocked, item.metadata?.applyBlock]
    .find((value): value is string => typeof value === "string");
  const reason = result.errors?.includes("schedule-lease-deadline") ? "schedule-lease-deadline"
    : result.failed > 0 ? "execution-failed"
      : !item.applyEnabled ? refusal ?? "apply-disabled"
        : result.blocked > 0 ? "lifecycle-hold-or-bound" : undefined;
  const unavailable = !item.applyEnabled && unavailableReason(reason);
  const terminalAttempted = item.applyEnabled &&
    (result.failed > 0 || result.deleted + result.compacted + result.skipped > 0 || result.blocked === 0);
  const databaseStep = typeof item.metadata?.databaseStep === "string";
  const effects = lifecycleTerminalEffects(item, result);
  const progressed = effects.removedRows + effects.settledRows + effects.repairedRows > 0;
  return {
    version: LIFECYCLE_EXECUTION_EVIDENCE_VERSION,
    backendKind,
    storagePlane: databaseStep ? "hosted-postgres"
      : backendKind === "supabase" ? "hosted-postgres" : backendKind ? "local-runtime" : "unknown",
    operation: item.operation,
    mode: "apply",
    outcome: unavailable ? "unavailable"
      : result.failed > 0 ? progressed ? "partial" : "failed"
        : !terminalAttempted ? "blocked"
          : result.blocked > 0 ? "partial" : "succeeded",
    terminalAttempted,
    observedAt: input.observedAt,
    reason,
    ...effects
  };
}

export interface LifecycleTerminalObservation extends LifecycleExecutionEvidence {
  receiptId: UUID;
  planId?: UUID;
  executionId?: UUID;
  /** Historical evidence without a backend stamp stays unknown for runtime-store sweeps. */
  provenance: "item-receipt" | "legacy-execution" | "janitor-step-receipt";
  skippedRows: number;
  blockedRows: number;
  failedRows: number;
}

export interface LifecycleExecutionPathReadout {
  operation: string;
  queryId: string;
  executionPlane: "hosted-sql" | "runtime-store";
  availability: "supported" | "unavailable" | "unknown";
  lastPlan?: { id: UUID; createdAt: string; eligibleRows: number; applyEnabled: boolean; reason?: string };
  /** Includes a refused pass; `lastTerminal` is present only when an executor actually ran. */
  lastAttempt?: LifecycleTerminalObservation;
  lastTerminal?: LifecycleTerminalObservation;
  terminalFreshness: LifecycleEvidenceFreshness;
}

export interface LifecycleLocalRuntimeObservation {
  storagePlane: "local-runtime";
  backendKind: StoreBackendKind;
  source: "loaded-dataset";
  observedAt: string;
  loadedRows: number;
  scannedRows: number;
  coverage: "loaded-view" | "truncated";
  /** No dataset count is presented as the SQLite file/WAL/journal size. */
  logicalBytes: null;
  previousObservedAt?: string;
  loadedRowChange?: number;
}

export interface LifecycleRelationExecutionReadout {
  registryId: string;
  relation?: string;
  lifecycleClass: LifecycleRegistryEntry["lifecycleClass"];
  terminalAction: LifecycleRegistryEntry["terminalAction"];
  terminalPath: LifecycleRegistryEntry["terminalPath"];
  /** Policy decision and execution health are independent of whether this relation grows. */
  disposition: "executable" | "retained-by-decision" | "retained-by-class";
  executionCoverage: "instrumented" | "missing-instrumentation" | "not-required";
  /** A declared selector without an observed runtime mapping is an explicit evidence gap. */
  uncoveredSelectors: string[];
  growth?: LifecycleEntryHealth & {
    storagePlane: "hosted-postgres";
    freshness: LifecycleEvidenceFreshness;
  };
  localRuntime?: LifecycleLocalRuntimeObservation;
  paths: LifecycleExecutionPathReadout[];
}

export interface LifecycleScheduledExecutionReadout {
  scheduleId: UUID;
  intervalMinutes: number;
  nextRunAt: string;
  status: "missing" | "stale" | "succeeded" | "partial" | "failed";
  executionId?: UUID;
  receiptId?: UUID;
  completedAt?: string;
  /** Preserve the legacy aggregate alongside the stricter operation-level readout. */
  executionStatus?: LifecycleExecution["status"];
  unavailableOperations?: number;
}

export interface LifecycleExecutionReadout {
  computedAt: string;
  policyVersion: string;
  policyHash: string;
  runtime: LifecycleExecutionRuntime;
  evidenceCoverage: {
    source: "loaded-receipts-and-metrics";
    /** A missing observation means missing HERE; the reader never asserts full ledger hydration. */
    completeHistory: false;
    receiptsExamined: number;
    localRowsExamined: number;
    localRowLimitPerRelation: number;
  };
  summary: {
    executableRelations: number;
    retainedRelations: number;
    missingTerminalRelations: number;
    staleTerminalRelations: number;
    unavailableRelations: number;
    uninstrumentedRelations: number;
    removedRows: number;
    settledRows: number;
    repairedRows: number;
    byStoragePlane: Record<LifecycleStoragePlane, { removedRows: number; settledRows: number; repairedRows: number }>;
    currentBackend: { backendKind?: StoreBackendKind; removedRows: number; settledRows: number; repairedRows: number };
  };
  relations: LifecycleRelationExecutionReadout[];
  schedules: LifecycleScheduledExecutionReadout[];
}

interface PathDefinition {
  registryId: string;
  operation: string;
  queryId: string;
  executionPlane: LifecycleExecutionPathReadout["executionPlane"];
  step?: string;
}

const paths: readonly PathDefinition[] = [
  { registryId: "table:policy_decision_events", operation: "purge-expired-policy-events", queryId: "janitor-policy-expiry-v1", executionPlane: "hosted-sql", step: "policy" },
  { registryId: "table:hook_events", operation: "purge-live-projections", queryId: "janitor-event-retention-v1", executionPlane: "hosted-sql", step: "events" },
  { registryId: "table:bench_latency_spans", operation: "compact-raw-bench", queryId: "janitor-bench-retention-v1", executionPlane: "hosted-sql", step: "bench" },
  { registryId: "table:bench_latency_spans", operation: BENCH_SPAN_RETENTION_OPERATION, queryId: "janitor-bench-span-retention-v1", executionPlane: "runtime-store" },
  { registryId: "table:agent_enrollments", operation: "expire-stale-enrollments", queryId: "janitor-enrollment-expiry-v1", executionPlane: "hosted-sql", step: "enrollments" },
  { registryId: "table:approval_requests", operation: "expire", queryId: "janitor-expired-approvals-v1", executionPlane: "runtime-store", step: "approvals" },
  { registryId: "table:delegation_messages", operation: "expire", queryId: "janitor-expired-delegations-v1", executionPlane: "runtime-store", step: "delegations" },
  { registryId: "table:encrypted_payloads", operation: "delete-safe-envelope", queryId: "janitor-encrypted-payload-expiry-v1", executionPlane: "runtime-store" },
  { registryId: "table:runs", operation: "settle-terminal-workflow-runs", queryId: "janitor-terminal-run-reap-72h-v1", executionPlane: "runtime-store", step: "fleet-reap" }
];

const localCollections: Readonly<Record<string, keyof HubDataset>> = {
  "table:bench_latency_spans": "benchLatencySpans",
  "table:hook_events": "hookEvents",
  "table:metric_snapshots": "metricSnapshots",
  "table:policy_decision_events": "policyDecisionEvents",
  "table:approval_requests": "approvals",
  "table:delegation_messages": "delegationMessages",
  "table:runs": "runs",
  "table:workflow_tasks": "workflowTasks",
  "table:workflow_schedules": "workflowSchedules",
  "table:tool_call_receipts": "receipts",
  "table:run_events": "runEvents"
};

function exactScope(row: { workspaceId: UUID; projectId?: UUID }, scope: { workspaceId: UUID; projectId?: UUID }): boolean {
  return row.workspaceId === scope.workspaceId && row.projectId === scope.projectId;
}

function freshness(at: string | undefined, now: bigint, maxAgeMs: number): LifecycleEvidenceFreshness {
  const when = isoInstantToEpochNanos(at);
  if (when === null || when > now) return "missing";
  const maxAgeNanos = maxAgeMs * 1_000_000;
  return Number.isFinite(maxAgeNanos) && now - when > BigInt(Math.ceil(maxAgeNanos)) ? "stale" : "fresh";
}

/** Exact instants first; an equal instant uses ledger sequence, then stable identity. */
function latest<T>(
  values: readonly T[],
  stamp: (item: T) => string,
  identity: (item: T) => string,
  sequence: (item: T) => number | undefined
): T | undefined {
  return values.reduce<T | undefined>((prior, value) => {
    const at = isoInstantToEpochNanos(stamp(value));
    if (at === null) return prior;
    if (!prior) return value;
    // The shared comparator orders equal instants by timestamp spelling. Offset spelling must
    // not outrank an append sequence, so collapse exact equality before applying the tie-breaks.
    const instantOrder = at === isoInstantToEpochNanos(stamp(prior)) ? 0 : compareIsoInstants(stamp(value), stamp(prior));
    const validSequence = (item: T): number => {
      const result = sequence(item);
      return Number.isSafeInteger(result) && Number(result) >= 0 ? Number(result) : -1;
    };
    const sequenceOrder = validSequence(value) - validSequence(prior);
    const left = identity(value);
    const right = identity(prior);
    return (instantOrder || sequenceOrder || (left < right ? -1 : left > right ? 1 : 0)) > 0 ? value : prior;
  }, undefined);
}

function validBackend(value: unknown): value is StoreBackendKind {
  return typeof value === "string" && ["in-memory", "jsonl", "mirror", "sqlite", "supabase"].includes(value);
}

/** Apply RPC objects also contain rollup costs, sample counts and even negative net deltas. */
export function lifecycleSqlAffectedRows(step: string, result: unknown): number {
  const path = paths.find((candidate) => candidate.step === step && candidate.executionPlane === "hosted-sql");
  const value = typeof result === "number" ? result : path ? record(result)?.[path.registryId.slice("table:".length)] : undefined;
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new Error(`Janitor ${step} apply did not report a non-negative affected-row count for its relation.`);
  }
  return Number(value);
}

/** Used by the direct janitor runner. A hash-only legacy result cannot supply these counts. */
export function buildJanitorStepExecutionEvidence(input: {
  step: string;
  result: unknown;
  status: "succeeded" | "failed" | "skipped";
  reason?: string;
  dryRun: boolean;
  backendKind: StoreBackendKind;
  observedAt: string;
}): LifecycleExecutionEvidence | undefined {
  const path = paths.find((candidate) => candidate.step === input.step);
  if (!path) return undefined;
  const value = record(input.result);
  const dryRun = input.dryRun || value?.dryRun === true;
  const rawCount = path.executionPlane === "runtime-store" ? value?.expired ?? value?.reaped
    : input.status === "succeeded" && !dryRun ? lifecycleSqlAffectedRows(input.step, input.result) : undefined;
  const count = input.status === "succeeded" && !dryRun && Number.isSafeInteger(rawCount) && Number(rawCount) >= 0 ? Number(rawCount) : 0;
  const reason = input.status === "failed" ? "execution-failed"
    : input.reason && /^[a-z0-9-]{1,100}$/.test(input.reason) ? input.reason : undefined;
  return {
    version: LIFECYCLE_EXECUTION_EVIDENCE_VERSION,
    backendKind: input.backendKind,
    storagePlane: path.executionPlane === "hosted-sql" || input.backendKind === "supabase" ? "hosted-postgres" : "local-runtime",
    operation: path.operation,
    mode: dryRun ? "dry-run" : "apply",
    outcome: input.status === "failed" ? "failed" : input.status === "skipped"
      ? unavailableReason(reason) ? "unavailable" : "blocked" : "succeeded",
    terminalAttempted: !dryRun && input.status !== "skipped",
    observedAt: input.observedAt,
    reason,
    ...lifecycleTerminalEffects(path, { deleted: count, compacted: 0, estimatedReusableBytes: null })
  };
}

function currentPlane(runtime: LifecycleExecutionRuntime): LifecycleStoragePlane {
  return runtime.backendKind === "supabase" ? "hosted-postgres" : runtime.backendKind ? "local-runtime" : "unknown";
}

/**
 * One cheap read over already-loaded evidence. It calls no planner, SQL, store mutation or cold
 * deletion path. Storage observations, support, a plan, an attempted pass, and completed work
 * remain separate fields; neither an imported hosted measurement nor a dry run proves local GC.
 */
export function computeLifecycleExecutionReadout(
  dataset: HubDataset,
  scope: { workspaceId: UUID; projectId?: UUID },
  options: {
    now?: string;
    runtime?: LifecycleExecutionRuntime;
    growth?: readonly LifecycleEntryHealth[];
    terminalStaleHours?: number;
    growthStaleHours?: number;
    localRowLimit?: number;
    /** Share the already-validated projection with health instead of parsing it twice. */
    plans?: readonly LifecyclePlan[];
    executions?: readonly LifecycleExecution[];
  } = {}
): LifecycleExecutionReadout {
  const computedAt = options.now ?? new Date().toISOString();
  const now = isoInstantToEpochNanos(computedAt);
  if (now === null) throw new Error("Lifecycle execution readout requires a valid clock.");
  const hours = (value: number | undefined, fallback: number): number => {
    if (value !== undefined && (!Number.isFinite(value) || value <= 0)) throw new Error("Lifecycle freshness hours must be positive.");
    return (value ?? fallback) * 3_600_000;
  };
  const scopedSchedules = (dataset.workflowSchedules ?? []).filter((schedule) => exactScope(schedule, scope) &&
    schedule.targetKind === "janitor" && schedule.status === "active");
  const shortestCadenceHours = scopedSchedules.reduce((value, schedule) => {
    const interval = schedule.intervalMinutes ?? 1440;
    return Number.isFinite(interval) && interval > 0 ? Math.min(value, interval / 30) : value;
  }, 48);
  const terminalAge = hours(options.terminalStaleHours, shortestCadenceHours);
  const growthAge = hours(options.growthStaleHours, 48);
  const localLimit = options.localRowLimit ?? LIFECYCLE_READOUT_LOCAL_ROW_LIMIT;
  if (!Number.isSafeInteger(localLimit) || localLimit < 1 || localLimit > LIFECYCLE_READOUT_LOCAL_ROW_LIMIT) {
    throw new Error(`Lifecycle local row limit must be between 1 and ${LIFECYCLE_READOUT_LOCAL_ROW_LIMIT}.`);
  }
  const runtime = options.runtime ?? { hostedSql: "unknown", benchSpanRetention: "unknown" };
  const plans = options.plans ?? listLifecyclePlans(dataset, scope);
  const executions = options.executions ?? listLifecycleExecutions(dataset, scope);
  const plansById = new Map(plans.map((plan) => [plan.id, plan]));
  const receiptsById = new Map(dataset.receipts.filter((receipt) => exactScope(receipt, scope)).map((receipt) => [receipt.id, receipt]));
  const observations = new Map<string, LifecycleTerminalObservation[]>();
  const add = (registryId: string, value: LifecycleTerminalObservation): void => {
    if (freshness(value.observedAt, now, Number.POSITIVE_INFINITY) === "missing") return;
    const key = `${registryId}:${value.operation}`;
    const values = observations.get(key) ?? [];
    values.push(value);
    observations.set(key, values);
  };
  for (const execution of executions) {
    const plan = plansById.get(execution.planId);
    if (!plan || plan.hash !== execution.planHash || !exactScope(plan.scope, scope) ||
      !exactScope(execution.scope, scope)) continue;
    const items = new Map(plan.items.map((item) => [item.id, item]));
    for (const result of execution.items) {
      const item = items.get(result.planItemId);
      if (!item || item.registryId !== result.registryId) continue;
      const itemReceipt = result.receiptId ? receiptsById.get(result.receiptId) : undefined;
      const stamp = record(itemReceipt?.metadata?.lifecycleExecutionEvidence);
      const backendKind = stamp?.version === LIFECYCLE_EXECUTION_EVIDENCE_VERSION && validBackend(stamp.backendKind)
        ? stamp.backendKind : undefined;
      const evidence = buildLifecycleItemExecutionEvidence({ item, result, backendKind, observedAt: execution.completedAt });
      // The enclosing plan/execution are canonical; a stamp is useful only on their exact item.
      const stamped = itemReceipt?.toolName === "hub_lifecycle_apply_item" &&
        itemReceipt.metadata?.planId === plan.id && itemReceipt.metadata?.planHash === plan.hash &&
        itemReceipt.metadata?.planItemId === item.id && stamp?.operation === item.operation &&
        stamp?.version === LIFECYCLE_EXECUTION_EVIDENCE_VERSION;
      add(item.registryId, {
        ...evidence,
        ...(stamped ? {} : { backendKind: undefined, storagePlane: typeof item.metadata?.databaseStep === "string" ? "hosted-postgres" as const : "unknown" as const }),
        receiptId: stamped ? itemReceipt!.id : execution.id,
        planId: plan.id,
        executionId: execution.id,
        provenance: stamped ? "item-receipt" : "legacy-execution",
        skippedRows: result.skipped,
        blockedRows: result.blocked,
        failedRows: result.failed
      });
    }
  }
  // Legacy direct runs have no frozen execution object. Only the newly stamped terminal result
  // is countable; older output hashes do not reveal what happened and remain missing evidence.
  for (const receipt of receiptsById.values()) {
    if ((receipt.status !== "executed" && receipt.status !== "failed") || receipt.metadata?.origin === "manual") continue;
    const path = paths.find((candidate) => candidate.step && receipt.toolName === `hub_janitor_${candidate.step.replaceAll("-", "_")}`);
    const stamp = record(receipt.metadata?.lifecycleExecutionEvidence);
    if (!path || receipt.riskLevel !== "write" || receipt.metadata?.dryRun !== false ||
      receipt.metadata?.janitorStep !== path.step || receipt.metadata?.policyVersion !== DATA_LIFECYCLE_POLICY_VERSION ||
      receipt.metadata?.policyHash !== DATA_LIFECYCLE_POLICY_HASH ||
      stamp?.version !== LIFECYCLE_EXECUTION_EVIDENCE_VERSION || stamp.mode !== "apply" ||
      stamp.operation !== path.operation || !validBackend(stamp.backendKind) ||
      typeof stamp.observedAt !== "string" || typeof stamp.terminalAttempted !== "boolean" ||
      !["succeeded", "partial", "failed", "blocked", "unavailable"].includes(String(stamp.outcome)) ||
      !["hosted-postgres", "local-runtime", "unknown"].includes(String(stamp.storagePlane)) ||
      ![stamp.removedRows, stamp.settledRows, stamp.repairedRows].every((value) => Number.isSafeInteger(value) && Number(value) >= 0)) continue;
    add(path.registryId, {
      ...stamp as unknown as LifecycleExecutionEvidence,
      receiptId: receipt.id,
      provenance: "janitor-step-receipt",
      skippedRows: 0,
      blockedRows: stamp.terminalAttempted ? 0 : 1,
      failedRows: stamp.outcome === "failed" ? 1 : 0
    });
  }
  let localRowsExamined = 0;
  const priorLocalRows = new Map<string, typeof dataset.metricSnapshots[number]>();
  const ambiguousLocalRows = new Set<string>();
  for (const metric of dataset.metricSnapshots ?? []) {
    const at = isoInstantToEpochNanos(metric.recordedAt);
    if (!exactScope(metric, scope) || metric.metricKey !== LIFECYCLE_RUNTIME_ROWS_METRIC ||
      typeof metric.dims.registryId !== "string" || metric.dims.backendKind !== runtime.backendKind ||
      at === null || at >= now || !Number.isSafeInteger(metric.value) || metric.value < 0) continue;
    const key = metric.dims.registryId;
    const previous = priorLocalRows.get(key);
    const previousAt = previous ? isoInstantToEpochNanos(previous.recordedAt) : null;
    if (previousAt === null || at > previousAt) {
      priorLocalRows.set(key, metric);
      ambiguousLocalRows.delete(key);
    } else if (at === previousAt && metric.value !== previous!.value) {
      ambiguousLocalRows.add(key);
    }
  }
  const localObservation = (registryId: string): LifecycleLocalRuntimeObservation | undefined => {
    const collection = localCollections[registryId];
    if (currentPlane(runtime) !== "local-runtime" || !collection || !runtime.backendKind) return undefined;
    const rows = dataset[collection] as unknown as Array<{ workspaceId: UUID; projectId?: UUID }>;
    const scannedRows = Math.min(rows.length, localLimit);
    let loadedRows = 0;
    for (let index = 0; index < scannedRows; index += 1) if (exactScope(rows[index]!, scope)) loadedRows += 1;
    localRowsExamined += scannedRows;
    const coverage = rows.length > scannedRows ? "truncated" as const : "loaded-view" as const;
    const previous = ambiguousLocalRows.has(registryId) ? undefined : priorLocalRows.get(registryId);
    return {
      storagePlane: "local-runtime", backendKind: runtime.backendKind, source: "loaded-dataset",
      observedAt: computedAt, loadedRows, scannedRows, coverage, logicalBytes: null,
      ...(previous && coverage === "loaded-view" ? { previousObservedAt: previous.recordedAt, loadedRowChange: loadedRows - previous.value } : {})
    };
  };
  const growthById = new Map((options.growth ?? []).map((entry) => [entry.registryId, entry]));
  const relations: LifecycleRelationExecutionReadout[] = dataLifecycleRegistry.map((entry) => {
    const growth = growthById.get(entry.id);
    const boundPaths = paths.filter((path) => path.registryId === entry.id);
    const uncoveredSelectors = entry.terminalPath.kind === "executable"
      ? entry.terminalPath.selectors.filter((selector) => !boundPaths.some((path) => path.queryId === selector)) : [];
    return {
      registryId: entry.id, relation: entry.relation, lifecycleClass: entry.lifecycleClass,
      terminalAction: entry.terminalAction, terminalPath: entry.terminalPath,
      disposition: entry.terminalPath.kind === "executable" ? "executable"
        : entry.terminalPath.kind === "retain-explicit" ? "retained-by-decision" : "retained-by-class",
      executionCoverage: entry.terminalPath.kind !== "executable" ? "not-required"
        : uncoveredSelectors.length > 0 || boundPaths.length === 0 ? "missing-instrumentation" : "instrumented",
      uncoveredSelectors,
      ...(growth ? { growth: { ...growth, storagePlane: "hosted-postgres" as const, freshness: freshness(growth.costRecordedAt ?? growth.recordedAt, now, growthAge) } } : {}),
      localRuntime: localObservation(entry.id),
      paths: boundPaths.map((path) => {
        const planned = latest(plans.flatMap((plan) => plan.items.filter((item) =>
          item.registryId === path.registryId && item.operation === path.operation).map((item) => ({ plan, item }))),
          (candidate) => candidate.plan.createdAt, (candidate) => `${candidate.plan.id}:${candidate.item.id}`,
          (candidate) => receiptsById.get(candidate.plan.id)?.sequence);
        const values = observations.get(`${entry.id}:${path.operation}`) ?? [];
        const observationId = (value: LifecycleTerminalObservation): string => `${value.receiptId}:${value.executionId ?? ""}`;
        const observationSequence = (value: LifecycleTerminalObservation): number | undefined => receiptsById.get(value.receiptId)?.sequence;
        const lastAttempt = latest(values, (value) => value.observedAt, observationId, observationSequence);
        const lastTerminal = latest(values.filter((value) => value.terminalAttempted &&
          (path.executionPlane === "hosted-sql" || runtime.backendKind === undefined || value.backendKind === runtime.backendKind)),
          (value) => value.observedAt, observationId, observationSequence);
        const availability = path.executionPlane === "hosted-sql" ? runtime.hostedSql
          : path.operation === BENCH_SPAN_RETENTION_OPERATION ? runtime.benchSpanRetention
            : runtime.backendKind ? "supported" as const : "unknown" as const;
        return {
          operation: path.operation, queryId: path.queryId, executionPlane: path.executionPlane, availability,
          ...(planned ? { lastPlan: { id: planned.plan.id, createdAt: planned.plan.createdAt, eligibleRows: planned.item.eligibleRows,
            applyEnabled: planned.item.applyEnabled, reason: typeof planned.item.metadata?.applyBlock === "string" ? planned.item.metadata.applyBlock : undefined } } : {}),
          lastAttempt, lastTerminal, terminalFreshness: freshness(lastTerminal?.observedAt, now, terminalAge)
        };
      })
    };
  });
  const executionsById = new Map(executions.map((execution) => [execution.id, execution]));
  const schedules: LifecycleScheduledExecutionReadout[] = scopedSchedules
    .map((schedule) => {
      const executionId = schedule.metadata?.lastJanitorExecutionId;
      const receiptId = schedule.metadata?.lastJanitorReceiptId;
      const execution = typeof executionId === "string" && receiptId === executionId ? executionsById.get(executionId) : undefined;
      const plan = execution ? plansById.get(execution.planId) : undefined;
      const anchored = plan && plan.hash === execution?.planHash && plan.idempotencyKey.startsWith(`schedule:${schedule.id}:janitor-plan:`)
        ? execution : undefined;
      const intervalMinutes = Math.max(1, schedule.intervalMinutes ?? 1440);
      const observed = freshness(anchored?.completedAt, now, intervalMinutes * 120_000);
      const unavailableOperations = anchored ? [...observations.values()].flat().filter((value) =>
        value.executionId === anchored.id && value.outcome === "unavailable").length : 0;
      return { scheduleId: schedule.id, intervalMinutes, nextRunAt: schedule.nextRunAt,
        status: observed === "fresh" ? anchored?.status === "succeeded" && unavailableOperations > 0
          ? "partial" : anchored?.status ?? "missing" : observed,
        ...(anchored ? { executionId: anchored.id, receiptId: anchored.id, completedAt: anchored.completedAt,
          executionStatus: anchored.status, unavailableOperations } : {}) };
    });
  const all = [...observations.values()].flat().filter((value) => value.terminalAttempted);
  const byStoragePlane: LifecycleExecutionReadout["summary"]["byStoragePlane"] = {
    "hosted-postgres": { removedRows: 0, settledRows: 0, repairedRows: 0 },
    "local-runtime": { removedRows: 0, settledRows: 0, repairedRows: 0 },
    unknown: { removedRows: 0, settledRows: 0, repairedRows: 0 }
  };
  for (const value of all) {
    const plane = byStoragePlane[value.storagePlane];
    plane.removedRows += value.removedRows;
    plane.settledRows += value.settledRows;
    plane.repairedRows += value.repairedRows;
  }
  return {
    computedAt, policyVersion: DATA_LIFECYCLE_POLICY_VERSION, policyHash: DATA_LIFECYCLE_POLICY_HASH, runtime,
    evidenceCoverage: { source: "loaded-receipts-and-metrics", completeHistory: false,
      receiptsExamined: dataset.receipts.length, localRowsExamined, localRowLimitPerRelation: localLimit },
    summary: {
      executableRelations: relations.filter((entry) => entry.disposition === "executable").length,
      retainedRelations: relations.filter((entry) => entry.disposition !== "executable").length,
      missingTerminalRelations: relations.filter((entry) => entry.paths.length > 0 && entry.paths.every((path) => path.terminalFreshness === "missing")).length,
      staleTerminalRelations: relations.filter((entry) => entry.paths.length > 0 && entry.paths.every((path) => path.terminalFreshness !== "fresh") && entry.paths.some((path) => path.terminalFreshness === "stale")).length,
      unavailableRelations: relations.filter((entry) => entry.paths.length > 0 && entry.paths.every((path) => path.availability === "unavailable")).length,
      uninstrumentedRelations: relations.filter((entry) => entry.executionCoverage === "missing-instrumentation").length,
      removedRows: all.reduce((sum, value) => sum + value.removedRows, 0),
      settledRows: all.reduce((sum, value) => sum + value.settledRows, 0),
      repairedRows: all.reduce((sum, value) => sum + value.repairedRows, 0),
      byStoragePlane,
      currentBackend: {
        backendKind: runtime.backendKind,
        ...all.filter((value) => runtime.backendKind !== undefined && value.backendKind === runtime.backendKind)
          .reduce((sum, value) => ({ removedRows: sum.removedRows + value.removedRows,
            settledRows: sum.settledRows + value.settledRows, repairedRows: sum.repairedRows + value.repairedRows }),
          { removedRows: 0, settledRows: 0, repairedRows: 0 })
      }
    },
    relations, schedules
  };
}
