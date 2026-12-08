import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "./access.js";
import { expiredApprovalCandidatesFromDataset, sweepExpiredApprovalsOnStore, type SweepExpiredApprovalsStore } from "./approvals.js";
import {
  sweepExpiredDelegationQuestionsOnStore
} from "./delegation-messages.js";
import { buildReceiptSafeSummary, createReceipt, sha256 } from "./receipt.js";
import { redactSecretValue } from "./diagnostics-redaction.js";
import { parseIsoInstant } from "./iso-instant.js";
import type { StoreBackendCapabilities } from "./contracts/backend-capabilities.js";
import type { AgentSurface, DelegationMessage, EncryptedPayload, HubDataset, SeatRole, ToolCallReceipt, UUID, WorkflowTask } from "./types.js";
import {
  encryptedPayloadSafeEnvelope
} from "./data-lifecycle/compaction.js";
import { BENCH_COMPACTION_PREVIEW_MAX_SPANS, previewBenchTelemetryCompaction } from "./data-lifecycle/compaction-economics.js";
import {
  reapWorkflowRunsOnStore,
  repairWorkflowTaskCreationReceipt,
  type ReapWorkflowRunsResult,
  type WorkflowTaskStore
} from "./workflow-runs.js";
import {
  ORPHAN_WORKFLOW_TASK_RECEIPT_OPERATION,
  ORPHAN_WORKFLOW_TASK_RECEIPT_QUERY_ID,
  scanOrphanWorkflowTaskCreationReceipts,
  type OrphanWorkflowTaskScanStore
} from "./data-lifecycle/orphan-task-receipts.js";
import {
  DATA_LIFECYCLE_POLICY_HASH,
  DATA_LIFECYCLE_POLICY_VERSION
} from "./data-lifecycle/policy.js";
import {
  appendMetricSnapshots,
  type MetricSnapshotInput,
  type MetricSnapshotStore
} from "./metric-snapshots.js";
import {
  activeLifecycleHolds,
  activeLifecycleHoldsAcrossScopes,
  appendExactLifecycleReceipt,
  appendLifecycleExecution,
  appendLifecyclePlan,
  assertLifecycleReceiptIdempotencyKeyAvailable,
  buildLifecyclePlan,
  JANITOR_PLAN_REQUEST_FINGERPRINT_VERSION,
  lifecycleHoldMatchesItem,
  loadLifecycleExecutionByIdempotencyKey,
  loadLifecyclePlan,
  loadLifecyclePlanByIdempotencyKey,
  lifecyclePostApplyHealthIdempotencyKey,
  loadLifecyclePostApplyHealthReceipt,
  type LifecycleExecution,
  type LifecycleExecutionItem,
  type LifecyclePlan,
  type LifecyclePlanItem,
  type CurrentLifecyclePlan
} from "./data-lifecycle/plan.js";
import { recordLifecycleHealthOnStore } from "./data-lifecycle/health.js";
import { buildJanitorStepExecutionEvidence, buildLifecycleItemExecutionEvidence, lifecycleSqlAffectedRows } from "./data-lifecycle/execution-readout.js";
import {
  BENCH_SPAN_ESTIMATED_BYTES_PER_ROW,
  BENCH_SPAN_RETENTION_BATCH_ROWS,
  BENCH_SPAN_RETENTION_MIN_DAYS,
  BENCH_SPAN_RETENTION_OPERATION,
  BENCH_SPAN_RETENTION_QUERY_ID,
  BENCH_SPAN_RETENTION_REGISTRY_ID,
  benchSpanRetentionPacedRowCapacity,
  benchSpanRetentionScopeLevel,
  countBenchSpanRetention,
  executeBenchSpanRetention,
  hasBenchSpanRetentionStore,
  resolveBenchSpanRetentionMaxRows,
  resolveBenchSpanRetentionRequestIntervalMs,
  resolveBenchSpanRetentionTimeBudgetMs,
  type BenchSpanRetentionMode,
  type BenchSpanRetentionScope,
  type BenchSpanRetentionSelector,
  type BenchSpanRetentionStore,
  type DurableLifecycleHold
} from "./data-lifecycle/bench-span-retention.js";

export const SYSTEM_MAINTENANCE_ACTOR_ENV = "SERAI_SYSTEM_MAINTENANCE_ACTOR_ID";
export const JANITOR_WORKFLOW_GRACE_HOURS = 72;

export type JanitorDatabaseStep = "policy" | "bench" | "events" | "enrollments";

export type JanitorAuthority =
  | { kind: "tenant-lifecycle" }
  | { kind: "system-maintenance"; authorityId: string };

/**
 * Bench safety valve.
 *
 * `coverage-gated` is the explicit opt-in that lets the bench step plan, but the plan item only becomes
 * applyable when the backend proves rollup coverage: a frozen candidate coverage hash,
 * zero blocked rows, and at least one materialised hourly/daily rollup group whenever
 * rows are actually eligible. No proof, no delete.
 *
 * `blocked` is the default operator kill-switch: the bench step is refused outright and the
 * backend is never asked, which is what you want while a bench battery is still being
 * scored. It is set per call — there is no env-var backdoor — so a scheduled janitor
 * cannot silently inherit or drop it.
 */
export type BenchPurgeMode = "coverage-gated" | "blocked";

/** Bench was refused because the caller set `benchPurge: "blocked"`. */
export const BENCH_PURGE_OPERATOR_BLOCKED = "bench-purge-operator-blocked";

/**
 * Bench planned, but the backend never demonstrated that the raw spans it wants to
 * delete are represented by a rollup. Distinct from a clean zero-row plan.
 */
export const BENCH_ROLLUP_COVERAGE_UNPROVEN = "bench-rollup-coverage-unproven";

export type JanitorBlockedReason =
  | "system-maintenance-authority-required"
  | "active-global-lifecycle-hold"
  | typeof BENCH_PURGE_OPERATOR_BLOCKED;

export interface RunJanitorDatabaseStepInput {
  step: JanitorDatabaseStep;
  dryRun: boolean;
  now: string;
  cutoff?: string;
  observedThrough?: string;
  selectorHash?: string;
  coverageHash?: string;
  benchRetentionDays: number;
  eventRetentionDays: number;
  enrollmentGraceMinutes: number;
}

export type JanitorDatabaseStepSummary = Record<string, number | string | boolean>;

type BenchCompactionPlanningRefusal = "compaction-preview-unavailable" | "compaction-payload-not-reducing";

export type JanitorDatabaseStepResult =
  | number
  | JanitorDatabaseStepSummary
  | { blocked: JanitorBlockedReason }
  | { skipped: "backend-has-no-sql" | "frozen-candidate-coverage-required" | BenchCompactionPlanningRefusal | typeof BENCH_ROLLUP_COVERAGE_UNPROVEN };

export interface JanitorStore
  extends SweepExpiredApprovalsStore,
    WorkflowTaskStore,
    MetricSnapshotStore,
    OrphanWorkflowTaskScanStore,
    Partial<BenchSpanRetentionStore> {
  readonly capabilities: StoreBackendCapabilities;
  readAgentIdentity(input: { workspaceId: UUID; actorId: UUID }): Promise<HubDataset["actors"][number] | undefined>;
  appendDelegationMessage(message: DelegationMessage): DelegationMessage;
  flush?(): Promise<unknown>;
  deleteEncryptedPayload?(payloadId: UUID): EncryptedPayload | undefined;
  runJanitorRpc?(input: RunJanitorDatabaseStepInput): Promise<
    number | Record<string, number | string | boolean>
  >;
}

export interface RunJanitorOptions {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface?: AgentSurface;
  authority?: JanitorAuthority;
  /**
   * Trusted runtime configuration, never request input. System maintenance
   * fails closed unless this exact configured actor matches actorId.
   */
  trustedSystemMaintenanceActorId?: UUID;
  dryRun?: boolean;
  /** Defaults to `blocked`; set `coverage-gated` only when the rollup proof path is intentionally enabled. */
  benchPurge?: BenchPurgeMode;
  benchRetentionDays?: number;
  eventRetentionDays?: number;
  enrollmentGraceMinutes?: number;
  now?: string;
}

export interface JanitorStepReport {
  step: JanitorDatabaseStep | "approvals" | "delegations" | "fleet-reap";
  status: "succeeded" | "failed" | "skipped";
  reason?: string;
  result: unknown;
  receipt: ToolCallReceipt;
}

export interface RunJanitorResult {
  dryRun: boolean;
  now: string;
  benchRetentionDays: number;
  eventRetentionDays: number;
  enrollmentGraceMinutes: number;
  steps: JanitorStepReport[];
  fleetReap: ReapWorkflowRunsResult;
}

/**
 * The reap aggregate a run reports when the reap step itself threw: nothing was scanned, so
 * nothing is claimed. It is deliberately all-zero/empty rather than a partial guess — the
 * failure itself is carried by the `fleet-reap` step report (status "failed" plus the reason),
 * which is the surface callers read for step-level truth.
 */
const EMPTY_FLEET_REAP_OBSERVATION: ReapWorkflowRunsResult = Object.freeze({
  dryRun: true,
  scanned: 0,
  reapable: 0,
  reaped: 0,
  ids: [],
  candidates: [],
  settlements: [],
  abandonable: [],
  abandonedTaskIds: [],
  held: 0
}) as ReapWorkflowRunsResult;

export interface PlanJanitorOptions extends Omit<RunJanitorOptions, "dryRun"> {
  expiresInMinutes?: number;
  idempotencyKey?: string;
  /**
   * HUBREV-P9 bounded raw-span retention valve. Defaults to `off`: the plan still counts and
   * reports the backlog, but only a caller that explicitly states `bounded` gets an applyable
   * item. It is independent of `benchPurge`, which governs the SQL compactor.
   */
  benchSpanRetention?: BenchSpanRetentionMode;
  /** Per-run delete cap for the retention valve; defaults to 50,000 rows and never exceeds 200,000. */
  benchSpanRetentionMaxRows?: number;
  /**
   * Per-run elapsed-time budget for the valve's requests; defaults to ten minutes, which is also
   * the ceiling (the scheduled janitor runs inside a 15-minute claim lease). Frozen into the plan.
   */
  benchSpanRetentionTimeBudgetMs?: number;
  /**
   * Minimum spacing between the valve's request starts; defaults to 250 ms (four a second) and is
   * never below 125 ms. A shorter pace is how a run fits more than ~120,000 rows into its budget.
   */
  benchSpanRetentionRequestIntervalMs?: number;
}

/** Not a hold, not a refusal of the SQL compactor: the retention valve's own apply blocks. */
export const BENCH_SPAN_RETENTION_OFF = "bench-span-retention-off";
export const BENCH_SPAN_RETENTION_UNSUPPORTED = "backend-has-no-bench-span-retention";
/** The durable hold read failed (or may be truncated), so the valve refuses instead of guessing. */
export const BENCH_SPAN_RETENTION_HOLD_READ_FAILED = "lifecycle-hold-read-failed";
/** More span-level holds than one bounded request can exclude: hold the registry instead. */
export const BENCH_SPAN_RETENTION_TOO_MANY_HOLDS = "lifecycle-candidate-holds-exceed-exclusions";

function benchSpanRetentionMode(options: Pick<PlanJanitorOptions, "benchSpanRetention">): BenchSpanRetentionMode {
  const mode = options.benchSpanRetention ?? "off";
  if (mode !== "bounded" && mode !== "off") {
    throw new Error(`benchSpanRetention must be "bounded" or "off"; got ${String(mode)}.`);
  }
  return mode;
}

function isBenchSpanRetentionItem(item: Pick<LifecyclePlanItem, "registryId" | "operation">): boolean {
  return item.registryId === BENCH_SPAN_RETENTION_REGISTRY_ID && item.operation === BENCH_SPAN_RETENTION_OPERATION;
}

/**
 * The retention scope is derived from the plan's own authority and scope, never from item
 * metadata: system maintenance spans every tenant, and any tenant plan reaches exactly its own
 * workspace/project rows (the `inScope` rule every other janitor sweep uses).
 */
function benchSpanRetentionScope(
  authority: JanitorAuthority,
  scope: { workspaceId: UUID; projectId?: UUID }
): BenchSpanRetentionScope {
  return authority.kind === "system-maintenance"
    ? {}
    : { workspaceId: scope.workspaceId, ...(scope.projectId ? { projectId: scope.projectId } : {}) };
}

interface BenchSpanRetentionHoldView {
  /** Holds that stop the valve outright. */
  blockingHoldIds: string[];
  /** Spans under a span-level hold: never listed, never deleted. */
  excludeIds: UUID[];
  /** Every hold that bears on the valve, blocking or span-level. */
  holdIds: string[];
}

/**
 * The valve's hold rule, over the union of the durable read and the hydrated window (the durable
 * read carries every older hold; the window may carry one this process wrote and has not flushed).
 * System maintenance spans every tenant, so there any active hold anywhere stops it, exactly as it
 * stops the SQL-global steps. A tenant plan honours its workspace's workspace-wide holds and its
 * own project's: a registry-wide hold on bench_latency_spans stops it, and a span-level hold on
 * this registry (or on no registry) becomes an exclusion.
 */
function benchSpanRetentionHoldView(
  holds: readonly DurableLifecycleHold[],
  authority: JanitorAuthority,
  scope: { workspaceId: UUID; projectId?: UUID }
): BenchSpanRetentionHoldView {
  const unique = [...new Map(holds.map((hold) => [hold.id, hold] as const)).values()];
  if (authority.kind === "system-maintenance") {
    const ids = unique.map((hold) => hold.id).sort();
    return { blockingHoldIds: ids, excludeIds: [], holdIds: ids };
  }
  const relevant = unique.filter((hold) =>
    hold.workspaceId === scope.workspaceId && (!hold.projectId || hold.projectId === scope.projectId));
  const blocking = relevant.filter((hold) =>
    hold.registryId === BENCH_SPAN_RETENTION_REGISTRY_ID && !hold.candidateId);
  const spanLevel = relevant.filter((hold) =>
    hold.candidateId && (!hold.registryId || hold.registryId === BENCH_SPAN_RETENTION_REGISTRY_ID));
  return {
    blockingHoldIds: blocking.map((hold) => hold.id).sort(),
    excludeIds: [...new Set(spanLevel.map((hold) => hold.candidateId!))].sort(),
    holdIds: [...new Set([...blocking, ...spanLevel].map((hold) => hold.id))].sort()
  };
}

const LIFECYCLE_FAILURE_TEXT_LIMIT = 240;

/** The text a receipt would store for `text`: unchanged, or the redaction marker. */
function receiptSafeLifecycleText(text: string): string {
  return redactSecretValue(text) === text ? text : "[redacted]";
}

/**
 * A bounded failure reason that is already what a receipt will persist.
 *
 * Receipt metadata is redacted when the receipt is minted, and the lifecycle execution is then
 * compared against the candidate by hash. A reason that redaction would rewrite must therefore be
 * rewritten here, before it enters the candidate. The whole message is screened before it is cut:
 * cutting first can leave a credential fragment too short to be recognised. The cut text is
 * screened again so the result is a fixed point of receipt redaction.
 */
function lifecycleFailureText(message: string): string {
  const screened = receiptSafeLifecycleText(message);
  return screened === message ? receiptSafeLifecycleText(message.slice(0, LIFECYCLE_FAILURE_TEXT_LIMIT)) : screened;
}

/** A bounded, operator-facing reason for a failed retention read. */
function retentionReadFailure(error: unknown): string {
  return lifecycleFailureText(error instanceof Error ? error.message : String(error));
}

/** Review F1: the durable hold read, with its failure captured instead of thrown. */
async function readDurableBenchSpanHolds(
  store: BenchSpanRetentionStore,
  scope: BenchSpanRetentionScope
): Promise<{ holds: DurableLifecycleHold[] } | { error: string }> {
  try {
    const holds = await store.listActiveLifecycleHolds(scope);
    if (!Array.isArray(holds)) return { error: "the durable hold read returned no row list" };
    return { holds };
  } catch (error) {
    return { error: retentionReadFailure(error) };
  }
}

function benchSpanRetentionSelectorHash(input: {
  cutoff: string;
  observedThrough: string;
  scope: BenchSpanRetentionScope;
  maxRows: number;
  batchRows: number;
  excludeIds: readonly UUID[];
}): string {
  return sha256({
    registryId: BENCH_SPAN_RETENTION_REGISTRY_ID,
    operation: BENCH_SPAN_RETENTION_OPERATION,
    queryId: BENCH_SPAN_RETENTION_QUERY_ID,
    cutoff: input.cutoff,
    observedThrough: input.observedThrough,
    scope: { workspaceId: input.scope.workspaceId ?? null, projectId: input.scope.projectId ?? null },
    maxRows: input.maxRows,
    batchRows: input.batchRows,
    excludeIds: [...input.excludeIds].sort()
  });
}

export interface ApplyJanitorPlanOptions {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  /** Trusted runtime configuration; must never be populated from request input. */
  trustedSystemMaintenanceActorId?: UUID;
  surface?: AgentSurface;
  planId: UUID;
  planHash: string;
  /** Trusted runtime lease end. Stops new work, never cancels a dispatched mutation. */
  deadlineAt?: number;
  now?: string;
}

/**
 * Who may APPLY a janitor run (B-JANITOR-SEAT-GATE). An apply executes tenant mutations: it
 * expires approvals and delegation questions, deletes expired ciphertext, settles stale runs,
 * repairs orphaned workflow-task receipts, and deletes expired bench spans. So the acting actor
 * needs a write-privileged seat (owner, admin, or editor) in the workspace, the write bar core
 * applies to writes and the seat rule approval expiry applies (`resolveApprovalExpiryAuthority`,
 * rule 2). Viewer, operator, seatless and foreign-workspace actors are refused.
 *
 * Both mutating entry points check it before anything else reads or writes: `applyJanitorPlanOnStore`
 * before the plan lookup, so a refusal mutates nothing, appends no receipt, and reveals nothing about
 * which plans exist; `runJanitorOnStore` before its first step receipt when `dryRun` is false. Callers
 * that plan and then apply in one call (`hub janitor run --apply`, the scheduled janitor) check it
 * before they plan, so a refused run leaves no plan behind either.
 *
 * System maintenance never stands in for the seat. Its trusted principal is checked in addition, as
 * the cold-tier drop does: a host-configured maintenance actor still needs a writing seat in the
 * workspace whose tenant state the apply touches. Planning and dry runs stay open to every seat;
 * they only report.
 */
export function assertJanitorApplySeat(
  dataset: HubDataset,
  input: { workspaceId: UUID; actorId: UUID }
): SeatRole {
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!access.role || !access.permissions.includes("write")) {
    throw new Error(
      `Janitor apply requires a write-privileged seat (owner, admin, or editor); got ${access.role ?? "no active role"}. ` +
        "Read-only seats may plan or dry-run the janitor but cannot apply it."
    );
  }
  return access.role;
}

/**
 * Store-backed janitor seat gate. A negative answer from the bounded hydration snapshot is not
 * authoritative: Supabase may have omitted an older identity from its newest-first row window.
 * The targeted read is workspace-scoped by the store. After the shared resolver authorizes
 * it, cache that row in the served read projection so every nested sweep checks the same
 * identity. This is a read cache, never a durable actor append.
 */
export async function assertJanitorApplySeatOnStore(
  store: Pick<JanitorStore, "snapshot" | "readAgentIdentity">,
  input: { workspaceId: UUID; actorId: UUID }
): Promise<SeatRole> {
  const snapshot = store.snapshot();
  const windowedAccess = resolveActorAccess(snapshot, input.workspaceId, input.actorId);
  if (windowedAccess.role && windowedAccess.permissions.includes("write")) return windowedAccess.role;
  // A row present in the window is enough to refuse: its immutable workspace/owner authority and
  // the hydrated membership relation already explain the denial. Only ABSENCE is ambiguous.
  if (snapshot.actors.some((actor) => actor.id === input.actorId)) {
    return assertJanitorApplySeat(snapshot, input);
  }

  let identity: Awaited<ReturnType<typeof store.readAgentIdentity>>;
  try {
    identity = await store.readAgentIdentity(input);
  } catch {
    throw new Error("Janitor identity authorization is unavailable.");
  }
  if (!identity) return assertJanitorApplySeat(snapshot, input);
  const current = store.snapshot();
  // A refresh may have populated the row while the keyed read was in flight. Its
  // current membership/identity projection wins, including a newly observed denial.
  if (current.actors.some((actor) => actor.id === input.actorId)) {
    return assertJanitorApplySeat(current, input);
  }
  const role = assertJanitorApplySeat({ ...current, actors: [...current.actors, identity] }, input);
  current.actors.push(identity);
  return role;
}

function nonNegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive safe integer; zero-day retention is not permitted.`);
  return value;
}

/** Validate clock-relative arithmetic before any step can append receipts or mutate state. */
function janitorOffsetDate(nowMs: number, offsetMs: number, name: string): string {
  const date = new Date(nowMs + offsetMs);
  if (!Number.isFinite(date.getTime())) {
    throw new Error(`${name} must produce a representable date at the janitor clock.`);
  }
  return date.toISOString();
}

function validateJanitorRetentionDates(
  nowMs: number,
  benchRetentionDays: number,
  eventRetentionDays: number,
  enrollmentGraceMinutes: number
): void {
  janitorOffsetDate(nowMs, -benchRetentionDays * 86_400_000, "benchRetentionDays");
  janitorOffsetDate(nowMs, -eventRetentionDays * 86_400_000, "eventRetentionDays");
  janitorOffsetDate(nowMs, -enrollmentGraceMinutes * 60_000, "enrollmentGraceMinutes");
}

/**
 * The only shape that carries global purge authority: the derived authority plus the trusted
 * actor id it was derived from. Both halves travel together so a caller can never present one
 * without the other — `assertAuthorityPrincipal` re-checks the pair at plan and apply time.
 */
export type TrustedSystemMaintenanceAuthority = {
  authority: Extract<JanitorAuthority, { kind: "system-maintenance" }>;
  trustedSystemMaintenanceActorId: UUID;
};

export function trustedSystemMaintenanceAuthority(
  actorId: UUID,
  configuredActorId: string | undefined,
  explicitIntent: true
): TrustedSystemMaintenanceAuthority;
export function trustedSystemMaintenanceAuthority(
  actorId: UUID,
  configuredActorId: string | undefined,
  explicitIntent: boolean
): TrustedSystemMaintenanceAuthority | undefined;
export function trustedSystemMaintenanceAuthority(
  actorId: UUID,
  configuredActorId: string | undefined,
  explicitIntent: boolean
): TrustedSystemMaintenanceAuthority | undefined {
  if (!explicitIntent) return undefined;
  const trustedActorId = configuredActorId?.trim();
  if (!trustedActorId || trustedActorId !== actorId) {
    throw new Error(
      `Explicit system maintenance intent requires ${SYSTEM_MAINTENANCE_ACTOR_ENV} to name the authenticated actor.`
    );
  }
  return {
    authority: {
      kind: "system-maintenance",
      authorityId: `system-maintenance:${trustedActorId}`
    },
    trustedSystemMaintenanceActorId: trustedActorId
  };
}

function validateAuthority(options: RunJanitorOptions): JanitorAuthority {
  const authority = options.authority ?? { kind: "tenant-lifecycle" };
  if (authority.kind === "system-maintenance") {
    if (options.projectId) {
      throw new Error("System maintenance cannot run with project scope; tenant schedules cannot mint global purge authority.");
    }
    if (!authority.authorityId.trim()) {
      throw new Error("System maintenance requires a non-empty authorityId.");
    }
  }
  return authority;
}

function assertAuthorityPrincipal(
  options: Pick<
    RunJanitorOptions,
    "workspaceId" | "projectId" | "actorId" | "authority" | "trustedSystemMaintenanceActorId"
  >
): JanitorAuthority {
  const authority = validateAuthority(options);
  if (authority.kind !== "system-maintenance") return authority;
  const trustedActorId = options.trustedSystemMaintenanceActorId?.trim();
  if (!trustedActorId || trustedActorId !== options.actorId) {
    throw new Error(
      `System maintenance authority requires ${SYSTEM_MAINTENANCE_ACTOR_ENV} to name the authenticated actor. Tenant roles cannot grant global maintenance authority.`
    );
  }
  const expectedAuthorityId = `system-maintenance:${trustedActorId}`;
  if (authority.authorityId !== expectedAuthorityId) {
    throw new Error(
      `System maintenance authorityId must be derived from trusted runtime configuration; expected ${expectedAuthorityId}.`
    );
  }
  return authority;
}

/**
 * Single decision point for the four SQL-global steps, shared by the apply loop and the
 * plan/freeze loop so the two can never drift. Order matters: a backend with no SQL is
 * honestly "skipped", missing global authority blocks every step, an active global hold
 * blocks every destructive run, and only then does the bench-specific valve apply — so
 * tightening bench never masks either authority boundary.
 */
async function runDatabaseStep(
  store: JanitorStore,
  step: JanitorDatabaseStep,
  authority: JanitorAuthority,
  benchPurge: BenchPurgeMode,
  activeGlobalHold: boolean,
  databaseInput: Omit<RunJanitorDatabaseStepInput, "step">,
  benchPlanningRefusal?: BenchCompactionPlanningRefusal
): Promise<JanitorDatabaseStepResult> {
  if (store.capabilities.backendKind !== "supabase" || !store.runJanitorRpc) {
    return { skipped: "backend-has-no-sql" };
  }
  if (authority.kind !== "system-maintenance") {
    return { blocked: "system-maintenance-authority-required" };
  }
  if (activeGlobalHold) {
    return { blocked: "active-global-lifecycle-hold" };
  }
  if (step === "bench" && benchPurge === "blocked") {
    return { blocked: BENCH_PURGE_OPERATOR_BLOCKED };
  }
  // This is a conservative veto from the bounded loaded window, never proof that the larger
  // hosted candidate set is byte-reducing. It applies only while creating a new frozen plan.
  if (step === "bench" && databaseInput.dryRun && benchPlanningRefusal) {
    return { skipped: benchPlanningRefusal };
  }
  const result = await store.runJanitorRpc({ ...databaseInput, step });
  if (!databaseInput.dryRun) lifecycleSqlAffectedRows(step, result);
  return result;
}

// Default is `blocked` by operator decision (2026-07-26): no scheduled caller may
// plan or apply the SQL compaction path without an explicit per-call opt-in. The
// lifecycle plan still runs the in-process canonical planner over its immutable
// snapshot so operators can see the exact raw candidates, pinned evidence, and
// coverage blocks while the valve is closed; only the database RPC stays refused.
function benchPurgeMode(options: Pick<RunJanitorOptions, "benchPurge">): BenchPurgeMode {
  const mode = options.benchPurge ?? "blocked";
  if (mode !== "coverage-gated" && mode !== "blocked") {
    throw new Error(`benchPurge must be "coverage-gated" or "blocked"; got ${String(mode)}.`);
  }
  return mode;
}

function inScope(resource: { workspaceId: UUID; projectId?: UUID }, input: Pick<RunJanitorOptions, "workspaceId" | "projectId">): boolean {
  return resource.workspaceId === input.workspaceId && resource.projectId === input.projectId;
}

/** Both public entry points veto the same bounded window before creating a SQL bench plan. */
function previewJanitorBenchCompaction(
  dataset: HubDataset,
  scope: Pick<RunJanitorOptions, "workspaceId" | "projectId">,
  authority: JanitorAuthority,
  now: string,
  benchRetentionDays: number
) {
  const benchCutoff = new Date(Date.parse(now) - benchRetentionDays * 86_400_000).toISOString();
  const benchSpans: HubDataset["benchLatencySpans"] = [];
  for (const span of dataset.benchLatencySpans ?? []) {
    if (authority.kind === "system-maintenance" || inScope(span, scope)) benchSpans.push(span);
    // One extra row proves this window is too large; never preview a sliced cohort.
    if (benchSpans.length > BENCH_COMPACTION_PREVIEW_MAX_SPANS) break;
  }
  const benchPreview = previewBenchTelemetryCompaction({ spans: benchSpans, cutoff: benchCutoff, observedThrough: now });
  const benchPlanningRefusal: BenchCompactionPlanningRefusal | undefined = benchPreview.status === "unavailable"
    ? "compaction-preview-unavailable"
    : benchPreview.economics.payloadNonReducingCohorts > 0 ? "compaction-payload-not-reducing" : undefined;
  return { benchCutoff, benchPreview, benchPlanningRefusal };
}

function pendingDelegationExpiryCount(dataset: HubDataset, input: RunJanitorOptions, now: string): number {
  const nowMs = Date.parse(now);
  return (dataset.delegationMessages ?? []).filter((message) =>
    message.kind === "question" &&
    message.status === "pending" &&
    inScope(message, input) &&
    message.expiresAt !== undefined &&
    Date.parse(message.expiresAt) <= nowMs
  ).length;
}

function appendStepReceipt(
  store: JanitorStore,
  input: RunJanitorOptions,
  step: JanitorStepReport["step"],
  result: unknown,
  dryRun: boolean,
  status: JanitorStepReport["status"],
  reason: string | undefined,
  previousReceiptId?: UUID
): ToolCallReceipt {
  const authority = validateAuthority(input);
  const observedAt = input.now ?? new Date().toISOString();
  return store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: `hub_janitor_${step.replaceAll("-", "_")}`,
    riskLevel: dryRun ? "read" : "write",
    status: status === "failed" ? "failed" : "executed",
    completedAt: observedAt,
    outputHash: sha256(result),
    input: {
      step,
      dryRun,
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    },
    metadata: {
      janitorStep: step,
      janitorStepStatus: status,
      janitorStepReason: reason,
      dryRun,
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH,
      lifecyclePolicyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      lifecyclePolicyHash: DATA_LIFECYCLE_POLICY_HASH,
      lifecycleAuthority: authority.kind,
      lifecycleAuthorityId: authority.kind === "system-maintenance" ? authority.authorityId : undefined,
      lifecycleScope: input.projectId ? "project" : "workspace",
      lifecycleWorkspaceId: input.workspaceId,
      lifecycleProjectId: input.projectId,
      lifecycleActorId: input.actorId,
      lifecycleExecutionEvidence: buildJanitorStepExecutionEvidence({
        step, result, status, reason, dryRun, backendKind: store.capabilities.backendKind, observedAt
      }),
      ...(previousReceiptId ? { previousStepReceiptId: previousReceiptId } : {})
    }
  }));
}

function janitorStepDisposition(result: unknown): Pick<JanitorStepReport, "status" | "reason"> {
  if (typeof result !== "object" || result === null) return { status: "succeeded" };
  if ("failed" in result) {
    return {
      status: "failed",
      reason: "reason" in result && typeof result.reason === "string"
        ? result.reason
        : "database-step-failed"
    };
  }
  if ("blocked" in result && typeof result.blocked === "string") {
    return { status: "skipped", reason: result.blocked };
  }
  if ("skipped" in result && typeof result.skipped === "string") {
    return { status: "skipped", reason: result.skipped };
  }
  return { status: "succeeded" };
}

function frozenDatabaseSelector(
  step: JanitorDatabaseStep,
  now: string,
  benchRetentionDays: number,
  eventRetentionDays: number,
  enrollmentGraceMinutes: number,
  coverageHash: string
): Pick<RunJanitorDatabaseStepInput, "cutoff" | "observedThrough" | "selectorHash" | "coverageHash"> {
  const descriptor = step === "policy"
    ? {
        registryId: "table:policy_decision_events",
        operation: "purge-expired-policy-events",
        cutoff: now,
        queryId: "janitor-policy-expiry-v1"
      }
    : step === "bench"
      ? {
          registryId: "table:bench_latency_spans",
          operation: "compact-raw-bench",
          cutoff: new Date(Date.parse(now) - benchRetentionDays * 86_400_000).toISOString(),
          queryId: "janitor-bench-retention-v1"
        }
      : step === "events"
        ? {
            registryId: "table:hook_events",
            operation: "purge-live-projections",
            cutoff: new Date(Date.parse(now) - eventRetentionDays * 86_400_000).toISOString(),
            queryId: "janitor-event-retention-v1"
          }
        : {
            registryId: "table:agent_enrollments",
            operation: "expire-stale-enrollments",
            cutoff: new Date(Date.parse(now) - enrollmentGraceMinutes * 60_000).toISOString(),
            queryId: "janitor-enrollment-expiry-v1"
          };
  return {
    cutoff: descriptor.cutoff,
    observedThrough: now,
    selectorHash: sha256({ ...descriptor, step, observedThrough: now, coverageHash }),
    coverageHash
  };
}

/**
 * Runs the bounded janitor chain. Dry-run still appends one report receipt per step, but
 * does not mutate approvals, delegation messages, workflow runs, or SQL-backed rows.
 */
export async function runJanitorOnStore(store: JanitorStore, options: RunJanitorOptions): Promise<RunJanitorResult> {
  const authority = assertAuthorityPrincipal(options);
  const dryRun = options.dryRun ?? true;
  const benchPurge = benchPurgeMode(options);
  const benchRetentionDays = nonNegativeInteger(options.benchRetentionDays ?? 14, "benchRetentionDays");
  const eventRetentionDays = nonNegativeInteger(options.eventRetentionDays ?? 90, "eventRetentionDays");
  const enrollmentGraceMinutes = nonNegativeInteger(options.enrollmentGraceMinutes ?? 1440, "enrollmentGraceMinutes");
  const requestedNow = options.now ?? new Date().toISOString();
  // The shared strict rule and nothing narrower: a second grammar here would refuse instants
  // every other clock in the hub accepts (`+0300`, a lowercase `t`/`z`).
  const parsedNow = parseIsoInstant(requestedNow);
  if (!parsedNow) throw new Error(`Invalid janitor clock: ${requestedNow}`);
  const now = new Date(parsedNow.epochMs).toISOString();
  validateJanitorRetentionDates(parsedNow.epochMs, benchRetentionDays, eventRetentionDays, enrollmentGraceMinutes);
  // A real run mutates tenant state, so it needs a writing seat before the first step receipt.
  // The dry run only reports and stays open to every seat.
  if (!dryRun) await assertJanitorApplySeatOnStore(store, options);

  const databaseInput = { dryRun, now, benchRetentionDays, eventRetentionDays, enrollmentGraceMinutes };
  const globalHolds = authority.kind === "system-maintenance" && !dryRun
    ? activeLifecycleHoldsAcrossScopes(store.snapshot(), now)
    : [];
  const reports: JanitorStepReport[] = [];
  let previousReceiptId: UUID | undefined;
  const record = (
    step: JanitorStepReport["step"],
    result: unknown,
    explicitDisposition?: Pick<JanitorStepReport, "status" | "reason">
  ): void => {
    const disposition = explicitDisposition ?? janitorStepDisposition(result);
    const receipt = appendStepReceipt(
      store,
      { ...options, now },
      step,
      result,
      dryRun,
      disposition.status,
      disposition.reason,
      previousReceiptId
    );
    reports.push({ step, result, receipt, ...disposition });
    previousReceiptId = receipt.id;
  };

  for (const step of ["policy", "bench", "events", "enrollments"] as const) {
    try {
      const benchPlanningRefusal = step === "bench" && benchPurge === "coverage-gated"
        ? previewJanitorBenchCompaction(store.snapshot(), options, authority, now, benchRetentionDays).benchPlanningRefusal
        : undefined;
      if (dryRun) {
        record(step, await runDatabaseStep(
          store,
          step,
          authority,
          benchPurge,
          globalHolds.length > 0,
          databaseInput,
          benchPlanningRefusal
        ));
        continue;
      }

      // Destructive RPCs consume the exact candidate proof returned by a same-call dry run.
      // This is intentionally per-step: one failed plan/apply is receipted and cannot suppress
      // the remaining independent maintenance steps.
      const planned = await runDatabaseStep(store, step, authority, benchPurge, globalHolds.length > 0, {
        ...databaseInput,
        dryRun: true
      }, benchPlanningRefusal);
      if (typeof planned === "object" && ("blocked" in planned || "skipped" in planned)) {
        record(step, planned);
        continue;
      }
      if (janitorActiveGlobalHoldCount(planned) > 0) {
        record(step, { blocked: "active-global-lifecycle-hold" });
        continue;
      }
      const coverageHash = janitorCoverageHash(planned);
      if (!coverageHash) {
        record(step, { skipped: "frozen-candidate-coverage-required" });
        continue;
      }
      if (step === "bench" && typeof planned === "object") {
        const eligibleRows = janitorResultCount(planned);
        const blockedRows = typeof planned.blocked_rows === "number" ? planned.blocked_rows : eligibleRows;
        const rollupGroups = typeof planned.rollup_groups === "number" ? planned.rollup_groups : 0;
        if (blockedRows > 0 || (eligibleRows > 0 && rollupGroups === 0)) {
          record(step, { skipped: BENCH_ROLLUP_COVERAGE_UNPROVEN });
          continue;
        }
      }
      const frozen = frozenDatabaseSelector(
        step,
        now,
        benchRetentionDays,
        eventRetentionDays,
        enrollmentGraceMinutes,
        coverageHash
      );
      record(step, await runDatabaseStep(store, step, authority, benchPurge, false, {
        ...databaseInput,
        ...frozen,
        dryRun: false
      }));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      record(
        step,
        { failed: "database-step-failed", reason },
        { status: "failed", reason }
      );
    }
  }

  // The approval, delegation and fleet-reap sweeps get the SAME per-step isolation the database
  // chain above has. They are independent maintenance lanes: one throwing sweep must be receipted
  // as a failed step, not allowed to abort the remaining lanes and the aggregate report.
  try {
    if (dryRun) {
      const approvals = expiredApprovalCandidatesFromDataset(store.snapshot(), {
        workspaceId: options.workspaceId,
        projectId: options.projectId,
        actorId: options.actorId,
        now
      });
      record("approvals", { candidates: approvals.length });
    } else {
      const approvals = sweepExpiredApprovalsOnStore(store, {
        workspaceId: options.workspaceId,
        projectId: options.projectId,
        actorId: options.actorId,
        now
      });
      record("approvals", { expired: approvals.expired.length, receiptIds: approvals.expired.map((item) => item.receipt.id) });
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    record("approvals", { failed: "approval-sweep-failed", reason }, { status: "failed", reason });
  }

  try {
    if (dryRun) {
      record("delegations", { candidates: pendingDelegationExpiryCount(store.snapshot(), options, now) });
    } else {
      const delegations = sweepExpiredDelegationQuestionsOnStore(store, {
        workspaceId: options.workspaceId,
        projectId: options.projectId,
        actorId: options.actorId,
        surface: options.surface,
        now
      });
      record("delegations", {
        expired: delegations.swept.length,
        receiptIds: delegations.swept.flatMap((item) => item.receipt ? [item.receipt.id] : [])
      });
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    record("delegations", { failed: "delegation-sweep-failed", reason }, { status: "failed", reason });
  }

  // On failure the aggregate still has to satisfy ReapWorkflowRunsResult. It reports an empty
  // observation, never a fabricated one — the honest verdict lives in the `fleet-reap` step,
  // whose status is "failed" with the thrown reason.
  let fleetReap: ReapWorkflowRunsResult = EMPTY_FLEET_REAP_OBSERVATION;
  try {
    fleetReap = reapWorkflowRunsOnStore(store, {
      workspaceId: options.workspaceId,
      projectId: options.projectId,
      actorId: options.actorId,
      surface: options.surface,
      dryRun: true,
      now
    });
    record("fleet-reap", fleetReap);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    record("fleet-reap", { failed: "fleet-reap-failed", reason }, { status: "failed", reason });
  }

  return {
    dryRun,
    now,
    benchRetentionDays,
    eventRetentionDays,
    enrollmentGraceMinutes,
    steps: reports,
    fleetReap
  };
}

function janitorResultCount(result: JanitorDatabaseStepResult): number {
  if (typeof result === "number") return result;
  if ("blocked" in result || "skipped" in result) return 0;
  if (typeof result.eligible_rows === "number") return result.eligible_rows;
  return Object.values(result).reduce<number>(
    (sum, value) => sum + (typeof value === "number" ? value : 0),
    0
  );
}

function janitorCoverageHash(result: JanitorDatabaseStepResult): string | undefined {
  if (
    typeof result === "object" &&
    !("blocked" in result) &&
    !("skipped" in result) &&
    typeof result.coverage_hash === "string" &&
    /^[a-f0-9]{64}$/.test(result.coverage_hash)
  ) {
    return result.coverage_hash;
  }
  return undefined;
}

function janitorActiveGlobalHoldCount(result: JanitorDatabaseStepResult): number {
  if (
    typeof result === "object" &&
    !("blocked" in result) &&
    !("skipped" in result) &&
    typeof result.active_global_hold_count === "number"
  ) {
    return Math.max(0, result.active_global_hold_count);
  }
  return 0;
}

function estimateBytes(rows: number, bytesPerRow: number): number {
  return Math.max(0, Math.round(rows * bytesPerRow));
}

/**
 * A refused SQL step reports `eligibleRows: 0` because it was never asked, not because
 * there was nothing to do. `benchPurgeRefused` is the marker the plan carries forward so
 * downstream accounting can tell "unknown" from "clean".
 */
function refusedStepReason(item: Pick<LifecyclePlanItem, "metadata" | "registryId" | "operation">): string | undefined {
  if (typeof item.metadata?.benchPurgeRefused === "string") return item.metadata.benchPurgeRefused;
  // The retention valve refusing itself for want of hold evidence is a refusal too, never a
  // clean zero-row run.
  const applyBlock = item.metadata?.applyBlock;
  return isBenchSpanRetentionItem(item) &&
    (applyBlock === BENCH_SPAN_RETENTION_HOLD_READ_FAILED || applyBlock === BENCH_SPAN_RETENTION_TOO_MANY_HOLDS)
    ? applyBlock
    : undefined;
}

/**
 * Charge a refused entry at least one blocked unit. Plan metrics and apply totals use the
 * same number so neither projection can read a refusal as a successful zero-row purge.
 */
function refusedBlockedUnits(
  item: Pick<LifecyclePlanItem, "metadata" | "registryId" | "operation" | "eligibleRows" | "blockedCandidateIds">
): number {
  return refusedStepReason(item) && item.blockedCandidateIds.length === 0
    ? Math.max(1, item.eligibleRows)
    : 0;
}

function janitorItem(input: {
  registryId: string;
  operation: string;
  cutoff?: string;
  queryId: string;
  candidateIds: UUID[];
  blockedCandidateIds?: UUID[];
  eligibleRows: number;
  estimatedBytes: number | null;
  estimateStatus?: LifecyclePlanItem["estimateStatus"];
  applyEnabled: boolean;
  selectorHash?: string;
  metadata?: Record<string, unknown>;
}): Omit<LifecyclePlanItem, "selectorHash"> & { selectorHash?: string } {
  return {
    id: randomUUID(),
    registryId: input.registryId,
    operation: input.operation,
    cutoff: input.cutoff,
    queryId: input.queryId,
    candidateIds: input.candidateIds,
    eligibleRows: input.eligibleRows,
    estimatedBytes: input.estimatedBytes,
    estimateStatus: input.estimateStatus ?? "estimated",
    applyEnabled: input.applyEnabled,
    selectorHash: input.selectorHash,
    blockedCandidateIds: input.blockedCandidateIds ?? [],
    holdIds: [],
    metadata: input.metadata
  };
}

/**
 * Creates the real janitor dry-run artifact: one immutable, receipt-backed plan
 * with frozen candidate identifiers. SQL-global items remain plan-only until the
 * database executor can consume an exact candidate set or sealed partition.
 */
export async function planJanitorOnStore(store: JanitorStore, options: PlanJanitorOptions): Promise<{
  plan: LifecyclePlan;
  receipt: ToolCallReceipt;
  existing: boolean;
}> {
  const authority = assertAuthorityPrincipal(options);
  const benchPurge = benchPurgeMode(options);
  const benchSpanRetention = benchSpanRetentionMode(options);
  const benchSpanRetentionMaxRows = resolveBenchSpanRetentionMaxRows(options.benchSpanRetentionMaxRows);
  const benchSpanRetentionTimeBudgetMs = resolveBenchSpanRetentionTimeBudgetMs(options.benchSpanRetentionTimeBudgetMs);
  const benchSpanRetentionRequestIntervalMs = resolveBenchSpanRetentionRequestIntervalMs(
    options.benchSpanRetentionRequestIntervalMs
  );
  const benchRetentionDays = nonNegativeInteger(options.benchRetentionDays ?? 14, "benchRetentionDays");
  const eventRetentionDays = nonNegativeInteger(options.eventRetentionDays ?? 90, "eventRetentionDays");
  const enrollmentGraceMinutes = nonNegativeInteger(options.enrollmentGraceMinutes ?? 1440, "enrollmentGraceMinutes");
  const expiresInMinutes = nonNegativeInteger(options.expiresInMinutes ?? 15, "expiresInMinutes");
  const requestedNow = options.now ?? new Date().toISOString();
  const requestedNowMs = Date.parse(requestedNow);
  if (Number.isNaN(requestedNowMs)) throw new Error(`Invalid janitor clock: ${requestedNow}`);
  const now = new Date(requestedNowMs).toISOString();
  validateJanitorRetentionDates(requestedNowMs, benchRetentionDays, eventRetentionDays, enrollmentGraceMinutes);
  // The span-retention selector keeps its existing minimum, even for smaller caller values.
  janitorOffsetDate(requestedNowMs, -Math.max(benchRetentionDays, BENCH_SPAN_RETENTION_MIN_DAYS) * 86_400_000, "benchRetentionDays");
  const expiresAt = janitorOffsetDate(requestedNowMs, expiresInMinutes * 60_000, "expiresInMinutes");
  const idempotencyKey = options.idempotencyKey ??
    `janitor-plan:${options.workspaceId}:${options.projectId ?? "global"}:${now}`;
  const scopeLevel = authority.kind === "system-maintenance" ? "system" : options.projectId ? "project" : "workspace";
  const requestFingerprint = sha256({
    version: JANITOR_PLAN_REQUEST_FINGERPRINT_VERSION,
    policy: {
      policyVersion: DATA_LIFECYCLE_POLICY_VERSION,
      policyHash: DATA_LIFECYCLE_POLICY_HASH
    },
    principal: {
      workspaceId: options.workspaceId,
      projectId: options.projectId ?? null,
      actorId: options.actorId,
      sessionId: null,
      surface: options.surface ?? null
    },
    authority,
    scope: {
      workspaceId: options.workspaceId,
      projectId: options.projectId ?? null,
      level: scopeLevel
    },
    observedThrough: now,
    benchPurge,
    benchSpanRetention,
    benchSpanRetentionMaxRows,
    benchSpanRetentionTimeBudgetMs,
    benchSpanRetentionRequestIntervalMs,
    benchRetentionDays,
    eventRetentionDays,
    enrollmentGraceMinutes,
    workflowGraceHours: JANITOR_WORKFLOW_GRACE_HOURS,
    expiresInMinutes,
    expiresAt,
    idempotencyKey
  });
  const replay = await loadLifecyclePlanByIdempotencyKey(store, {
    workspaceId: options.workspaceId,
    projectId: options.projectId,
    actorId: options.actorId,
    surface: options.surface,
    idempotencyKey,
    authority,
    scopeLevel,
    createdAt: now,
    expiresAt,
    requestFingerprintVersion: JANITOR_PLAN_REQUEST_FINGERPRINT_VERSION,
    requestFingerprint
  });
  if (replay) {
    const effectiveNowMs = Math.max(Date.parse(now), Date.now());
    if (Date.parse(replay.plan.createdAt) > Date.now()) {
      throw new Error(`Lifecycle plan ${replay.plan.id} re-plan required: createdAt is later than the trusted wall clock.`);
    }
    if (Date.parse(replay.plan.expiresAt) <= effectiveNowMs) {
      throw new Error(`Lifecycle plan ${replay.plan.id} re-plan required: expired at ${replay.plan.expiresAt}.`);
    }
    return { ...replay, existing: true };
  }
  const databaseInput = {
    dryRun: true,
    now,
    benchRetentionDays,
    eventRetentionDays,
    enrollmentGraceMinutes
  };

  const dataset = store.snapshot();
  const { benchCutoff, benchPreview, benchPlanningRefusal } = previewJanitorBenchCompaction(dataset, options, authority, now, benchRetentionDays);
  const benchCompaction = benchPreview.status === "available" ? benchPreview.plan : undefined;
  const databaseResults = new Map<JanitorDatabaseStep, JanitorDatabaseStepResult>();
  for (const step of ["policy", "bench", "events", "enrollments"] as const) {
    databaseResults.set(step, await runDatabaseStep(store, step, authority, benchPurge, false, databaseInput, benchPlanningRefusal));
  }
  const benchCandidateIds = benchCompaction ? [...benchCompaction.rawCandidateIds, ...benchCompaction.blockedIds].sort() : [];
  const benchPlannerBlockedIds = benchPurge === "blocked"
    ? [...benchCandidateIds]
    : [...(benchCompaction?.blockedIds ?? [])];
  // HUBREV-P9 valve 1. The count is the report: it runs whatever the valve posture is, so a dry
  // `hub janitor plan` shows the real backlog. It is a read, and a failed read refuses only this
  // item instead of failing the whole janitor plan.
  const retentionScope = benchSpanRetentionScope(authority, options);
  // The live delete never uses a window shorter than the raw-telemetry hot window, whatever the
  // (tenant-writable) request says; the refused SQL compactor keeps the requested cutoff.
  const retentionDays = Math.max(benchRetentionDays, BENCH_SPAN_RETENTION_MIN_DAYS);
  const retentionCutoff = new Date(requestedNowMs - retentionDays * 86_400_000).toISOString();
  // Review F1: the bounded valve takes its holds from the durable store. On Supabase the hydrated
  // window is only the newest receipts, so a hold older than a few hours is invisible to it. The
  // off valve only reports, so it skips the read (the count below is its only cost).
  const retentionHoldRead = hasBenchSpanRetentionStore(store) && benchSpanRetention === "bounded"
    ? await readDurableBenchSpanHolds(store, retentionScope)
    : undefined;
  const retentionHolds = benchSpanRetentionHoldView([
    ...(retentionHoldRead && "holds" in retentionHoldRead ? retentionHoldRead.holds : []),
    ...activeLifecycleHoldsAcrossScopes(dataset, now)
  ], authority, options);
  const retentionHoldReadError = retentionHoldRead && "error" in retentionHoldRead ? retentionHoldRead.error : undefined;
  const retentionHeldIds = retentionHolds.excludeIds;
  const retentionSelector: BenchSpanRetentionSelector = {
    scope: retentionScope,
    before: retentionCutoff,
    observedThrough: now,
    ...(retentionHeldIds.length ? { excludeIds: retentionHeldIds } : {})
  };
  let retentionEligibleRows: number | undefined = 0;
  let retentionBlock: string | undefined;
  let retentionCountError: string | undefined;
  if (!hasBenchSpanRetentionStore(store)) {
    retentionBlock = BENCH_SPAN_RETENTION_UNSUPPORTED;
  } else {
    try {
      retentionEligibleRows = await countBenchSpanRetention(store, retentionSelector);
    } catch (error) {
      // Unknown, not zero, and not a refusal: the executor bounds itself, so the delete still runs.
      retentionEligibleRows = undefined;
      retentionCountError = retentionReadFailure(error);
    }
  }
  if (!retentionBlock && benchSpanRetention === "off") retentionBlock = BENCH_SPAN_RETENTION_OFF;
  if (!retentionBlock && retentionHoldReadError !== undefined) retentionBlock = BENCH_SPAN_RETENTION_HOLD_READ_FAILED;
  if (!retentionBlock && retentionHeldIds.length > BENCH_SPAN_RETENTION_BATCH_ROWS) {
    retentionBlock = BENCH_SPAN_RETENTION_TOO_MANY_HOLDS;
  }
  // What one run can delete: the backlog, the row cap, and what the time budget admits at the
  // request pace, whichever binds first. The pace term assumes instant requests (an upper bound).
  const retentionPaceCapacityRows = benchSpanRetentionPacedRowCapacity({
    timeBudgetMs: benchSpanRetentionTimeBudgetMs,
    requestIntervalMs: benchSpanRetentionRequestIntervalMs,
    batchRows: BENCH_SPAN_RETENTION_BATCH_ROWS
  });
  const retentionPlannedRows = Math.min(
    retentionEligibleRows ?? benchSpanRetentionMaxRows,
    benchSpanRetentionMaxRows,
    retentionPaceCapacityRows
  );
  const approvals = expiredApprovalCandidatesFromDataset(dataset, {
    workspaceId: options.workspaceId,
    projectId: options.projectId,
    actorId: options.actorId,
    now
  });
  const delegationIds = (dataset.delegationMessages ?? [])
    .filter((message) =>
      message.kind === "question" &&
      message.status === "pending" &&
      inScope(message, options) &&
      message.expiresAt !== undefined &&
      Date.parse(message.expiresAt) <= Date.parse(now)
    )
    .map((message) => message.id)
    .sort();
  const encryptedPayloadIds = (dataset.encryptedPayloads ?? [])
    .filter((payload) =>
      inScope(payload, options) &&
      payload.expiresAt !== undefined &&
      Date.parse(payload.expiresAt) <= Date.parse(now)
    )
    .map((payload) => payload.id)
    .sort();
  const fleetReap = reapWorkflowRunsOnStore(store, {
    workspaceId: options.workspaceId,
    projectId: options.projectId,
    actorId: options.actorId,
    surface: options.surface,
    olderThanHours: JANITOR_WORKFLOW_GRACE_HOURS,
    dryRun: true,
    now
  });
  // Targeted when the backend can enumerate `receipt_id IS NULL` directly, and honestly labelled
  // `windowed`/`truncated` when it cannot. The dataset-only scan is NEVER used to claim
  // completeness on Supabase: its terminal rows come from an `updated_at >= cutoff` fetch, and
  // every orphan settled long before any live cutoff.
  const orphanTaskReceipts = await scanOrphanWorkflowTaskCreationReceipts(
    store,
    { workspaceId: options.workspaceId, projectId: options.projectId }
  );

  const policyRows = janitorResultCount(databaseResults.get("policy")!);
  const benchRowsFromDatabase = janitorResultCount(databaseResults.get("bench")!);
  const benchRows = benchCandidateIds.length > 0 ? benchCandidateIds.length : benchRowsFromDatabase;
  const eventRows = janitorResultCount(databaseResults.get("events")!);
  const enrollmentRows = janitorResultCount(databaseResults.get("enrollments")!);
  const policyCoverageHash = janitorCoverageHash(databaseResults.get("policy")!);
  const benchResult = databaseResults.get("bench")!;
  const benchCoverageHash = janitorCoverageHash(benchResult);
  const eventCoverageHash = janitorCoverageHash(databaseResults.get("events")!);
  const enrollmentCoverageHash = janitorCoverageHash(databaseResults.get("enrollments")!);
  const databaseActiveGlobalHoldCount = Math.max(
    ...Array.from(databaseResults.values(), janitorActiveGlobalHoldCount)
  );
  const benchSummary =
    typeof benchResult === "object" && !("blocked" in benchResult) && !("skipped" in benchResult)
      ? benchResult
      : undefined;
  const benchBlockedRows = Math.max(
    typeof benchSummary?.blocked_rows === "number" ? benchSummary.blocked_rows : benchRows,
    benchCompaction?.blockedIds.length ?? 0
  );
  // Coverage proof, not coverage assertion: the backend must have materialised at least
  // one hourly/daily rollup group for the rows it proposes to delete. A coverage hash on
  // its own only proves the candidate set was frozen, not that the history survives.
  const benchRollupGroups = typeof benchSummary?.rollup_groups === "number" ? benchSummary.rollup_groups : 0;
  const benchRollupCoverageProven = Boolean(benchCoverageHash) && (benchRows === 0 || benchRollupGroups > 0);
  const benchRefused =
    typeof benchResult === "object" && "blocked" in benchResult
      ? benchResult.blocked
      : typeof benchResult === "object" && "skipped" in benchResult && benchResult.skipped === benchPlanningRefusal
        ? benchPlanningRefusal
      : benchSummary && !benchRollupCoverageProven
        ? BENCH_ROLLUP_COVERAGE_UNPROVEN
        : undefined;
  const systemApplyEnabled =
    authority.kind === "system-maintenance" &&
    store.capabilities.backendKind === "supabase" &&
    Boolean(store.runJanitorRpc) &&
    databaseActiveGlobalHoldCount === 0;
  const frozenSelectorHash = (
    registryId: string,
    operation: string,
    cutoff: string,
    queryId: string,
    step: JanitorDatabaseStep,
    coverageHash: string
  ) => sha256({ registryId, operation, cutoff, queryId, step, observedThrough: now, coverageHash });
  const policyCutoff = now;
  const eventCutoff = new Date(Date.parse(now) - eventRetentionDays * 86_400_000).toISOString();
  const enrollmentCutoff = new Date(Date.parse(now) - enrollmentGraceMinutes * 60_000).toISOString();
  const items = [
    janitorItem({
      registryId: "table:policy_decision_events",
      operation: "purge-expired-policy-events",
      cutoff: policyCutoff,
      queryId: "janitor-policy-expiry-v1",
      candidateIds: [],
      eligibleRows: policyRows,
      estimatedBytes: estimateBytes(policyRows, 512),
      applyEnabled: systemApplyEnabled && Boolean(policyCoverageHash),
      selectorHash: policyCoverageHash
        ? frozenSelectorHash(
            "table:policy_decision_events",
            "purge-expired-policy-events",
            policyCutoff,
            "janitor-policy-expiry-v1",
            "policy",
            policyCoverageHash
          )
        : undefined,
      metadata: {
        result: databaseResults.get("policy"),
        databaseStep: "policy",
        observedThrough: now,
        coverageHash: policyCoverageHash,
        ...(systemApplyEnabled && policyCoverageHash
          ? {}
          : { applyBlock: "frozen-candidate-coverage-required" })
      }
    }),
    janitorItem({
      registryId: "table:bench_latency_spans",
      operation: "compact-raw-bench",
      cutoff: benchCutoff,
      queryId: "janitor-bench-retention-v1",
      candidateIds: benchCandidateIds,
      blockedCandidateIds: benchRefused || benchPlanningRefusal ? benchCandidateIds : benchPlannerBlockedIds,
      eligibleRows: benchRows,
      estimatedBytes: benchPreview.status === "unavailable" ? null : estimateBytes(benchRows, 1024),
      ...(benchPreview.status === "unavailable" ? { estimateStatus: "unavailable" as const } : {}),
      applyEnabled:
        !benchPlanningRefusal && systemApplyEnabled && Boolean(benchCoverageHash) && benchBlockedRows === 0 && benchRollupCoverageProven,
      selectorHash: benchCoverageHash
        ? frozenSelectorHash(
            "table:bench_latency_spans",
            "compact-raw-bench",
            benchCutoff,
            "janitor-bench-retention-v1",
            "bench",
            benchCoverageHash
          )
        : undefined,
      metadata: {
        relations: ["bench_latency_spans", "bench_traces", "bench_experiment_events"],
        result: databaseResults.get("bench"),
        databaseStep: "bench",
        observedThrough: now,
        coverageHash: benchCoverageHash,
        benchPurgeMode: benchPurge,
        rollupGroups: benchRollupGroups,
        compactionSourceHash: benchCompaction?.sourceHash,
        compactionRollupIds: benchCompaction?.rollupIds,
        pinnedCandidateIds: benchCompaction?.pinnedIds,
        // A losing observed cohort vetoes this entire new plan before hosted rollup writes. A
        // favourable loaded window still cannot prove hosted byte economics or authorize delete.
        compactionEconomics: benchPreview.status === "available"
          ? { status: "available", ...benchPreview.economics,
            ...(benchPreview.economics.payloadNonReducingCohorts > 0
              ? { warning: "Planning is refused: some row-saving cohorts do not reduce retained payload bytes; hosted SQL enforces rows only." } : {}) }
          : benchPreview,
        ...(benchPlanningRefusal ? { compactionPlanningVeto: benchPlanningRefusal } : {}),
        // The canonical in-process planner freezes visible ids even when the operator
        // valve refuses SQL planning. Carry the refusal separately so an empty hydrated
        // window remains distinguishable from an unobserved database row count.
        ...(benchRefused ? { benchPurgeRefused: benchRefused } : {}),
        ...(!benchPlanningRefusal && systemApplyEnabled && benchCoverageHash && benchBlockedRows === 0 && benchRollupCoverageProven
          ? {}
          : { applyBlock: benchRefused ?? benchPlanningRefusal ?? "hourly-and-daily-rollup-coverage-required" })
      }
    }),
    // HUBREV-P9 valve 1: the bounded, rollup-free raw-span retention. It freezes a SELECTOR, not
    // candidate ids: the backlog is hundreds of thousands of rows that no hydrated window holds,
    // and apply re-lists them in bounded batches under this exact frozen selector.
    janitorItem({
      registryId: BENCH_SPAN_RETENTION_REGISTRY_ID,
      operation: BENCH_SPAN_RETENTION_OPERATION,
      cutoff: retentionCutoff,
      queryId: BENCH_SPAN_RETENTION_QUERY_ID,
      candidateIds: [],
      eligibleRows: retentionEligibleRows ?? 0,
      estimatedBytes: retentionEligibleRows === undefined
        ? null
        : estimateBytes(retentionEligibleRows, BENCH_SPAN_ESTIMATED_BYTES_PER_ROW),
      ...(retentionEligibleRows === undefined ? { estimateStatus: "unavailable" as const } : {}),
      applyEnabled: !retentionBlock,
      selectorHash: benchSpanRetentionSelectorHash({
        cutoff: retentionCutoff,
        observedThrough: now,
        scope: retentionScope,
        maxRows: benchSpanRetentionMaxRows,
        batchRows: BENCH_SPAN_RETENTION_BATCH_ROWS,
        excludeIds: retentionHeldIds
      }),
      metadata: {
        benchSpanRetention: {
          mode: benchSpanRetention,
          scopeLevel: benchSpanRetentionScopeLevel(retentionScope),
          retentionDays,
          requestedRetentionDays: benchRetentionDays,
          observedThrough: now,
          maxRows: benchSpanRetentionMaxRows,
          batchRows: BENCH_SPAN_RETENTION_BATCH_ROWS,
          timeBudgetMs: benchSpanRetentionTimeBudgetMs,
          requestIntervalMs: benchSpanRetentionRequestIntervalMs,
          paceCapacityRows: retentionPaceCapacityRows,
          // With the count unavailable the cap and the pace are the only bounds, so they are the plan.
          plannedRows: retentionPlannedRows,
          deferredRows: retentionEligibleRows === undefined
            ? null
            : Math.max(0, retentionEligibleRows - retentionPlannedRows),
          excludeIds: retentionHeldIds,
          holdSource: retentionHoldRead === undefined ? "hydrated" : retentionHoldReadError === undefined ? "durable" : "failed",
          ...(retentionHoldReadError !== undefined ? { holdReadError: retentionHoldReadError } : {}),
          rollups: false,
          ...(retentionCountError ? { countUnavailable: true, countError: retentionCountError } : {})
        },
        ...(retentionBlock ? { applyBlock: retentionBlock } : {})
      }
    }),
    janitorItem({
      registryId: "table:hook_events",
      operation: "purge-live-projections",
      cutoff: eventCutoff,
      queryId: "janitor-event-retention-v1",
      candidateIds: [],
      eligibleRows: eventRows,
      estimatedBytes: estimateBytes(eventRows, 2048),
      applyEnabled: systemApplyEnabled && Boolean(eventCoverageHash),
      selectorHash: eventCoverageHash
        ? frozenSelectorHash(
            "table:hook_events",
            "purge-live-projections",
            eventCutoff,
            "janitor-event-retention-v1",
            "events",
            eventCoverageHash
          )
        : undefined,
      metadata: {
        // The frozen `events` step reclaims hook_events alone since the 2026-08-24 operator
        // ruling; war_room_events is retained evidence with no executor at all.
        relations: ["hook_events"],
        result: databaseResults.get("events"),
        databaseStep: "events",
        observedThrough: now,
        coverageHash: eventCoverageHash,
        ...(systemApplyEnabled && eventCoverageHash
          ? {}
          : { applyBlock: "frozen-candidate-coverage-required" })
      }
    }),
    janitorItem({
      registryId: "table:agent_enrollments",
      operation: "expire-stale-enrollments",
      cutoff: enrollmentCutoff,
      queryId: "janitor-enrollment-expiry-v1",
      candidateIds: [],
      eligibleRows: enrollmentRows,
      estimatedBytes: estimateBytes(enrollmentRows, 512),
      applyEnabled: systemApplyEnabled && Boolean(enrollmentCoverageHash),
      selectorHash: enrollmentCoverageHash
        ? frozenSelectorHash(
            "table:agent_enrollments",
            "expire-stale-enrollments",
            enrollmentCutoff,
            "janitor-enrollment-expiry-v1",
            "enrollments",
            enrollmentCoverageHash
          )
        : undefined,
      metadata: {
        result: databaseResults.get("enrollments"),
        databaseStep: "enrollments",
        observedThrough: now,
        coverageHash: enrollmentCoverageHash,
        ...(systemApplyEnabled && enrollmentCoverageHash
          ? {}
          : { applyBlock: "frozen-candidate-coverage-required" })
      }
    }),
    janitorItem({
      registryId: "table:approval_requests",
      operation: "expire",
      cutoff: now,
      queryId: "janitor-expired-approvals-v1",
      candidateIds: approvals.map((approval) => approval.id),
      eligibleRows: approvals.length,
      estimatedBytes: estimateBytes(approvals.length, 1024),
      applyEnabled: true
    }),
    janitorItem({
      registryId: "table:delegation_messages",
      operation: "expire",
      cutoff: now,
      queryId: "janitor-expired-delegations-v1",
      candidateIds: delegationIds,
      eligibleRows: delegationIds.length,
      estimatedBytes: estimateBytes(delegationIds.length, 2048),
      applyEnabled: true
    }),
    janitorItem({
      registryId: "table:encrypted_payloads",
      operation: "delete-safe-envelope",
      cutoff: now,
      queryId: "janitor-encrypted-payload-expiry-v1",
      candidateIds: encryptedPayloadIds,
      eligibleRows: encryptedPayloadIds.length,
      estimatedBytes: estimateBytes(encryptedPayloadIds.length, 4096),
      applyEnabled: true,
      metadata: { safeEnvelopeOnly: true }
    }),
    janitorItem({
      registryId: "table:runs",
      operation: "settle-terminal-workflow-runs",
      cutoff: new Date(Date.parse(now) - JANITOR_WORKFLOW_GRACE_HOURS * 3_600_000).toISOString(),
      queryId: "janitor-terminal-run-reap-72h-v1",
      candidateIds: fleetReap.ids,
      eligibleRows: fleetReap.ids.length,
      estimatedBytes: estimateBytes(fleetReap.ids.length, 4096),
      applyEnabled: true,
      metadata: { graceHours: JANITOR_WORKFLOW_GRACE_HOURS }
    }),
    // Integrity repair, not reclaim. `workflow_tasks` is a retain relation, so this item deletes
    // nothing and frees nothing: `estimatedBytes` is 0 so a repair can never be read as a byte
    // saving. `scannedTasks` travels with it because a Supabase dataset hydrates terminal tasks
    // through a bounded window — a zero orphan count from a truncated scan is not a clean bill.
    janitorItem({
      registryId: "table:workflow_tasks",
      operation: ORPHAN_WORKFLOW_TASK_RECEIPT_OPERATION,
      queryId: ORPHAN_WORKFLOW_TASK_RECEIPT_QUERY_ID,
      candidateIds: orphanTaskReceipts.orphanTaskIds,
      eligibleRows: orphanTaskReceipts.orphanTaskIds.length,
      estimatedBytes: 0,
      applyEnabled: true,
      metadata: {
        integrityRepair: true,
        removesRows: false,
        scannedTasks: orphanTaskReceipts.scannedTasks,
        danglingPointerTaskIds: orphanTaskReceipts.danglingPointerTaskIds,
        // Frozen into the plan so a windowed read can never present itself as a complete one:
        // under a truncated scan `eligibleRows` is a floor and an apply that "succeeds" has only
        // repaired what the window happened to show.
        scanCoverage: orphanTaskReceipts.scanCoverage,
        scanTruncated: orphanTaskReceipts.scanCoverage === "truncated",
        // Provenance behind a `complete` claim. Without it, `complete` would be indistinguishable
        // from the pre-fix bug where a cutoff-filtered dataset reported a clean scope.
        targetedScan: orphanTaskReceipts.targetedScan,
        terminalScanWindow: orphanTaskReceipts.scanWindow?.terminalWindow,
        terminalScanRows: orphanTaskReceipts.scanWindow?.terminalRows,
        // The date floor the hydrated read applied. It, not the row count, is why a
        // non-truncated Supabase scan is still only a partial view.
        terminalScanCutoff: orphanTaskReceipts.scanWindow?.terminalCutoff
      }
    })
  ];

  const scopedHolds = activeLifecycleHolds(dataset, {
    workspaceId: options.workspaceId,
    projectId: options.projectId
  }, now);
  const globalHolds = authority.kind === "system-maintenance"
    ? activeLifecycleHoldsAcrossScopes(dataset, now)
    : [];
  const hasActiveGlobalHold =
    globalHolds.length > 0 ||
    databaseActiveGlobalHoldCount > 0;
  for (const item of items) {
    const isGlobalDatabaseItem = typeof item.metadata?.databaseStep === "string";
    const matching = isGlobalDatabaseItem && hasActiveGlobalHold
      ? globalHolds
      : scopedHolds.filter((hold) => lifecycleHoldMatchesItem(hold, item));
    item.holdIds = matching.map((hold) => hold.id);
    const heldCandidateIds = item.candidateIds.filter((candidateId) =>
      matching.some((hold) => !hold.candidateId || hold.candidateId === candidateId)
    );
    item.blockedCandidateIds = [...new Set([
      ...item.blockedCandidateIds,
      ...heldCandidateIds
    ])].sort();
    if (isGlobalDatabaseItem && hasActiveGlobalHold) {
      item.applyEnabled = false;
      item.metadata = {
        ...item.metadata,
        applyBlock: "active-global-lifecycle-hold",
        activeGlobalHoldCount: databaseActiveGlobalHoldCount,
        activeGlobalHoldIds: globalHolds.map((hold) => hold.id)
      };
    }
    // The retention valve's holds come from the durable read (review F1), not the hydrated
    // window above: a blocking hold stops it outright; span-level holds were already frozen into
    // its exclusions.
    if (isBenchSpanRetentionItem(item)) {
      item.holdIds = retentionHolds.holdIds;
      if (item.applyEnabled && retentionHolds.blockingHoldIds.length > 0) {
        const systemHeld = authority.kind === "system-maintenance";
        item.applyEnabled = false;
        item.metadata = {
          ...item.metadata,
          applyBlock: systemHeld ? "active-global-lifecycle-hold" : "active-lifecycle-hold",
          ...(systemHeld ? { activeGlobalHoldIds: retentionHolds.blockingHoldIds } : {})
        };
      }
    }
  }

  const plan = buildLifecyclePlan({
    authority,
    scope: {
      workspaceId: options.workspaceId,
      projectId: options.projectId,
      level: authority.kind === "system-maintenance" ? "system" : options.projectId ? "project" : "workspace"
    },
    actorId: options.actorId,
    surface: options.surface,
    createdAt: now,
    expiresAt,
    idempotencyKey,
    requestFingerprintVersion: JANITOR_PLAN_REQUEST_FINGERPRINT_VERSION,
    requestFingerprint,
    items
  });
  const appended = appendLifecyclePlan(store, plan);
  if (!appended.existing) {
    appendMetricSnapshots(
      store,
      { workspaceId: plan.scope.workspaceId, projectId: plan.scope.projectId },
      plan.items.flatMap((item): MetricSnapshotInput[] => isBenchSpanRetentionItem(item) ? [
        ...(refusedStepReason(item)
          ? [{
              metricKey: "lifecycle.bench_span_retention.refused",
              dims: { registryId: item.registryId, reason: refusedStepReason(item)! },
              value: 1,
              window: "plan",
              runRef: plan.id,
              recordedAt: plan.createdAt
            }]
          : []),
        // Its own series: `lifecycle.entry.*` is keyed by registry id alone, and the SQL
        // compactor item already owns that series for table:bench_latency_spans. An unavailable
        // count is published as such, never as a zero backlog.
        (item.metadata?.benchSpanRetention as { countUnavailable?: unknown } | undefined)?.countUnavailable === true
          ? {
              metricKey: "lifecycle.bench_span_retention.count_unavailable",
              dims: { registryId: item.registryId },
              value: 1,
              window: "plan",
              runRef: plan.id,
              recordedAt: plan.createdAt
            }
          : {
              metricKey: "lifecycle.bench_span_retention.eligible_rows",
              dims: {
                registryId: item.registryId,
                mode: String((item.metadata?.benchSpanRetention as { mode?: unknown } | undefined)?.mode ?? "off"),
                applyEnabled: item.applyEnabled
              },
              value: item.eligibleRows,
              window: "plan",
              runRef: plan.id,
              recordedAt: plan.createdAt
            }
      ] : [
        {
          metricKey: "lifecycle.entry.eligible_rows",
          dims: { registryId: item.registryId },
          value: item.eligibleRows,
          window: "plan",
          runRef: plan.id,
          recordedAt: plan.createdAt
        },
        {
          metricKey: "lifecycle.entry.eligible_bytes",
          dims: { registryId: item.registryId },
          value: item.estimatedBytes ?? 0,
          window: "plan",
          runRef: plan.id,
          recordedAt: plan.createdAt
        },
        {
          metricKey: "lifecycle.entry.blocked_rows",
          // Holds are not the only way an entry can be withheld. A refused SQL step is
          // also blocked, and it is the only kind whose eligible-row count is unknown, so
          // it must not fall through this metric as a clean zero.
          dims: { registryId: item.registryId },
          value: item.blockedCandidateIds.length + refusedBlockedUnits(item),
          window: "plan",
          runRef: plan.id,
          recordedAt: plan.createdAt
        },
        // Emitted only when the step was actually refused, so the reason is attributable
        // in metric_snapshots without forking the dims of the series above.
        ...(refusedStepReason(item)
          ? [{
              metricKey: "lifecycle.entry.refused",
              dims: { registryId: item.registryId, reason: refusedStepReason(item)! },
              value: 1,
              window: "plan",
              runRef: plan.id,
              recordedAt: plan.createdAt
            }]
          : [])
      ])
    );
    recordLifecycleHealthOnStore(store, {
      workspaceId: plan.scope.workspaceId,
      projectId: plan.scope.projectId,
      actorId: plan.actorId,
      surface: plan.surface,
      now: plan.createdAt,
      // Health recomputes from the store's dataset, which cannot run the async targeted read.
      // Hand it the scan this plan already paid for so the alert and the plan item agree instead
      // of the alert quietly falling back to the windowed view.
      workflowTaskOrphanScan: orphanTaskReceipts
    });
  }
  return appended;
}

function appendLifecycleApplyItemReceipt(
  store: JanitorStore,
  plan: CurrentLifecyclePlan,
  actorId: UUID,
  result: LifecycleExecutionItem,
  item: LifecyclePlanItem,
  observedAt: string
): ToolCallReceipt {
  const expected = createReceipt({
    workspaceId: plan.scope.workspaceId,
    projectId: plan.scope.projectId,
    actorId,
    toolName: "hub_lifecycle_apply_item",
    riskLevel: "write",
    status: result.failed > 0 ? "failed" : "executed",
    completedAt: observedAt,
    idempotencyKey: `lifecycle-apply-item:${plan.id}:${result.planItemId}`,
    outputHash: sha256(result),
    // What the item did, in recallable form: the outcome and its counts. The error text of a failed
    // item stays out; it is free-form and already hashed into outputHash.
    safeSummary: buildReceiptSafeSummary({
      decision: result.failed > 0 ? "failed" : "applied",
      args: { planItemId: result.planItemId, registryId: result.registryId },
      result: {
        deleted: result.deleted,
        compacted: result.compacted,
        skipped: result.skipped,
        blocked: result.blocked,
        failed: result.failed,
        estimatedReusableBytes: result.estimatedReusableBytes
      }
    }),
    input: {
      planId: plan.id,
      planHash: plan.hash,
      policyVersion: plan.policyVersion,
      policyHash: plan.policyHash,
      planItemId: result.planItemId,
      registryId: result.registryId
    },
    metadata: {
      planId: plan.id,
      planHash: plan.hash,
      policyVersion: plan.policyVersion,
      policyHash: plan.policyHash,
      planItemId: result.planItemId,
      registryId: result.registryId,
      deleted: result.deleted,
      compacted: result.compacted,
      skipped: result.skipped,
      blocked: result.blocked,
      failed: result.failed,
      estimatedReusableBytes: result.estimatedReusableBytes,
      lifecycleExecutionEvidence: buildLifecycleItemExecutionEvidence({
        item, result, backendKind: store.capabilities.backendKind, observedAt
      })
    }
  });
  return appendExactLifecycleReceipt(
    store,
    expected,
    `Lifecycle apply item ${result.planItemId}`
  );
}

/**
 * Executes one frozen bench-span retention item. The selector is rebuilt from the plan's own
 * scope and the item's frozen fields, then checked against the frozen selector hash, so a tampered
 * or re-scoped item fails instead of deleting. Holds are re-read from the durable store right
 * before the first list (review F1): one created after planning still stops the run (blocking) or
 * joins the exclusions (span-level), and a failed read refuses the item with nothing deleted.
 */
async function applyBenchSpanRetentionItem(
  store: JanitorStore,
  plan: CurrentLifecyclePlan,
  item: LifecyclePlanItem,
  hydratedHolds: readonly DurableLifecycleHold[],
  now: string,
  deadlineAt?: number
): Promise<{ deleted: number; skipped: number; blocked: number; failed: number; error?: string }> {
  if (!hasBenchSpanRetentionStore(store)) {
    throw new Error("Bench span retention requires a backend with the bounded bench-span delete capability.");
  }
  const frozen = item.metadata?.benchSpanRetention as {
    observedThrough?: unknown;
    maxRows?: unknown;
    batchRows?: unknown;
    timeBudgetMs?: unknown;
    requestIntervalMs?: unknown;
    excludeIds?: unknown;
  } | undefined;
  const observedThrough = typeof frozen?.observedThrough === "string" ? frozen.observedThrough : undefined;
  const maxRows = typeof frozen?.maxRows === "number" ? frozen.maxRows : undefined;
  const batchRows = typeof frozen?.batchRows === "number" ? frozen.batchRows : undefined;
  const frozenExcludeIds = Array.isArray(frozen?.excludeIds)
    ? frozen.excludeIds.filter((id): id is string => typeof id === "string")
    : undefined;
  if (!item.cutoff || !observedThrough || maxRows === undefined || batchRows === undefined || !frozenExcludeIds) {
    throw new Error(`Lifecycle plan item ${item.id} is missing its frozen bench-span retention selector.`);
  }
  // Pacing is frozen too (the plan content hash covers it). A plan frozen before pacing existed
  // carries neither field and runs at the executor defaults; a present value is validated there.
  const frozenPacing = (name: "timeBudgetMs" | "requestIntervalMs"): number | undefined => {
    const value = frozen?.[name];
    if (value === undefined) return undefined;
    if (typeof value !== "number") {
      throw new Error(`Lifecycle plan item ${item.id} has a malformed frozen bench-span retention ${name}.`);
    }
    return value;
  };
  const timeBudgetMs = frozenPacing("timeBudgetMs");
  const requestIntervalMs = frozenPacing("requestIntervalMs");
  const scope = benchSpanRetentionScope(plan.authority, plan.scope);
  const expectedSelectorHash = benchSpanRetentionSelectorHash({
    cutoff: item.cutoff,
    observedThrough,
    scope,
    maxRows,
    batchRows,
    excludeIds: frozenExcludeIds
  });
  if (expectedSelectorHash !== item.selectorHash) {
    throw new Error(`Lifecycle plan item ${item.id} frozen bench-span retention selector hash mismatch.`);
  }
  // A held or unverifiable valve is a refusal: at least one blocked unit, even when the plan's
  // count was unavailable, so the execution settles as partial rather than a clean zero.
  const refusedUnits = Math.max(1, item.eligibleRows);
  const holdRead = await readDurableBenchSpanHolds(store, scope);
  if ("error" in holdRead) {
    return { deleted: 0, skipped: 0, blocked: refusedUnits, failed: 0, error: `lifecycle hold read failed; nothing deleted: ${holdRead.error}` };
  }
  const currentHolds = benchSpanRetentionHoldView([...holdRead.holds, ...hydratedHolds], plan.authority, plan.scope);
  if (currentHolds.blockingHoldIds.length > 0) {
    return { deleted: 0, skipped: 0, blocked: refusedUnits, failed: 0 };
  }
  const excludeIds = [...new Set([...frozenExcludeIds, ...currentHolds.excludeIds])].sort();
  if (excludeIds.length > BENCH_SPAN_RETENTION_BATCH_ROWS) {
    return {
      deleted: 0,
      skipped: 0,
      blocked: refusedUnits,
      failed: 0,
      error: `${excludeIds.length} span-level holds exceed the ${BENCH_SPAN_RETENTION_BATCH_ROWS}-id exclusion bound; ` +
        "nothing deleted (hold the whole registry id instead)"
    };
  }
  const execution = await executeBenchSpanRetention(store, {
    scope,
    before: item.cutoff,
    observedThrough,
    ...(excludeIds.length ? { excludeIds } : {})
  }, {
    maxRows,
    batchRows,
    deadlineAt,
    failureText: lifecycleFailureText,
    ...(timeBudgetMs !== undefined ? { timeBudgetMs } : {}),
    ...(requestIntervalMs !== undefined ? { requestIntervalMs } : {})
  });
  appendMetricSnapshots(store, { workspaceId: plan.scope.workspaceId, projectId: plan.scope.projectId }, [
    {
      metricKey: "lifecycle.bench_span_retention.deleted_rows",
      dims: {
        registryId: item.registryId,
        stopReason: execution.stopReason,
        scopeLevel: benchSpanRetentionScopeLevel(scope),
        batches: execution.batches
      },
      value: execution.deletedRows,
      window: "apply",
      runRef: plan.id,
      recordedAt: now
    }
  ]);
  return {
    deleted: execution.deletedRows,
    // Eligible rows the cap (or a concurrent writer) left for the next run. Same accounting as
    // the SQL steps: skipped, not blocked, so a capped drain does not read as a refusal.
    skipped: execution.stopReason === "lease-deadline" ? 0 : Math.max(0, item.eligibleRows - execution.deletedRows),
    blocked: execution.stopReason === "lease-deadline" ? Math.max(1, item.eligibleRows - execution.deletedRows) : 0,
    failed: execution.stopReason === "failed" ? 1 : 0,
    ...(execution.stopReason === "lease-deadline" ? { error: "schedule-lease-deadline" }
      : execution.error ? { error: `bench span retention stopped after ${execution.deletedRows} rows: ${execution.error}` } : {})
  };
}

/** Applies only the frozen candidate IDs from an unexpired plan. */
/**
 * Admission clock for work that has to stay inside a host lease. The lease end arrives as a
 * wall-clock epoch, but the wall clock can step backwards mid-run (an NTP correction), which
 * would reopen admission for as long as the step. So the span left at creation is frozen onto the
 * monotonic clock too, and admission ends at whichever clock gets there first. `maxBudgetMs` caps
 * that span for a caller that knows the lease length, covering a wall clock that was already
 * behind when the clock was created.
 */
export function createLeaseAdmissionClock(
  deadlineAt: number,
  maxBudgetMs = Infinity
): { expired(): boolean; deadlineAt(): number } {
  if (!Number.isFinite(deadlineAt)) throw new Error("Lease deadline must be a finite epoch timestamp.");
  const startedAt = performance.now();
  const budgetMs = Math.min(deadlineAt - Date.now(), maxBudgetMs);
  const remainingMs = (): number =>
    Math.min(deadlineAt - Date.now(), budgetMs - (performance.now() - startedAt));
  return {
    expired: () => remainingMs() <= 0,
    // The same instant on the CURRENT wall clock, for a callee that freezes its own span from it.
    deadlineAt: () => Date.now() + remainingMs()
  };
}

export async function applyJanitorPlanOnStore(
  store: JanitorStore,
  options: ApplyJanitorPlanOptions
): Promise<{ execution: LifecycleExecution; receipt: ToolCallReceipt; existing: boolean }> {
  const trustedNowMs = Date.now();
  if (options.deadlineAt !== undefined && !Number.isFinite(options.deadlineAt)) {
    throw new Error("Janitor apply deadline must be a finite epoch timestamp.");
  }
  // Frozen before the seat check and plan load, which also spend the lease.
  const lease = options.deadlineAt === undefined ? undefined : createLeaseAdmissionClock(options.deadlineAt);
  const leaseExpired = (): boolean => lease?.expired() ?? false;
  const trustedNow = new Date(trustedNowMs).toISOString();
  const requestedNow = options.now ?? trustedNow;
  if (!Number.isFinite(Date.parse(requestedNow))) {
    throw new Error(`Invalid janitor apply clock: ${requestedNow}`);
  }
  // Before the plan lookup: a refused seat learns nothing about which plans exist, and nothing
  // below (replay, preflight, items) runs. System maintenance is checked in addition, never instead.
  await assertJanitorApplySeatOnStore(store, options);
  const plan = await loadLifecyclePlan(store, options);
  if (plan.actorId !== options.actorId) throw new Error(`Lifecycle plan ${plan.id} belongs to a different actor.`);
  if (plan.authority.kind === "system-maintenance") {
    assertAuthorityPrincipal({
      workspaceId: plan.scope.workspaceId,
      projectId: plan.scope.projectId,
      actorId: options.actorId,
      authority: plan.authority,
      trustedSystemMaintenanceActorId: options.trustedSystemMaintenanceActorId
    });
  }
  if (Date.parse(plan.createdAt) > trustedNowMs) {
    throw new Error(`Lifecycle plan ${plan.id} createdAt is later than the trusted wall clock and is not active.`);
  }
  if (Date.parse(plan.expiresAt) <= trustedNowMs) {
    throw new Error(`Lifecycle plan ${plan.id} expired at ${plan.expiresAt}.`);
  }
  // Post-apply health observes what one execution left behind. It runs after the execution is
  // appended, so a deferred drain or scan that fails there leaves the execution stored without its
  // observation; an idempotent retry resumes it. The receipt is keyed per execution and looked up
  // through the same durable point read as the execution itself, so a retry of an apply whose
  // observation already landed records nothing, even when the hydrated window does not hold it.
  const postApplyHealthRecorded = async (execution: LifecycleExecution): Promise<boolean> =>
    Boolean(await loadLifecyclePostApplyHealthReceipt(store, execution));
  const recordPostApplyHealth = async (execution: LifecycleExecution): Promise<void> => {
    // Supabase writes are queued behind the store's deferred writer. The targeted orphan read
    // below queries the durable relation directly, so it must not run while the repairs exist
    // only in the hydrated view or it will persist a stale post-apply health warning.
    if (store.capabilities.backendKind === "supabase" && store.flush) await store.flush();
    // Re-scanned through the targeted read so post-apply health reports what the repair actually
    // left behind. Recomputing from the hydrated dataset would report a clean scope for the same
    // structural reason the plan could not see the orphans in the first place.
    const postApplyOrphanScan = await scanOrphanWorkflowTaskCreationReceipts(store, {
      workspaceId: execution.scope.workspaceId,
      projectId: execution.scope.projectId
    });
    recordLifecycleHealthOnStore(store, {
      workspaceId: execution.scope.workspaceId,
      projectId: execution.scope.projectId,
      actorId: execution.actorId,
      surface: options.surface,
      now: execution.completedAt,
      workflowTaskOrphanScan: postApplyOrphanScan,
      lifecycleExecutionId: execution.id,
      idempotencyKey: lifecyclePostApplyHealthIdempotencyKey(execution.id)
    });
  };
  const replay = await loadLifecycleExecutionByIdempotencyKey(store, {
    workspaceId: plan.scope.workspaceId,
    projectId: plan.scope.projectId,
    actorId: plan.actorId,
    planId: plan.id,
    planHash: plan.hash
  });
  if (replay) {
    const existing = replay.execution;
    if (
      existing.actorId !== plan.actorId ||
      existing.scope.workspaceId !== plan.scope.workspaceId ||
      existing.scope.projectId !== plan.scope.projectId ||
      existing.scope.level !== plan.scope.level
    ) {
      throw new Error(`Lifecycle execution ${existing.id} re-plan required: plan principal or scope mismatch.`);
    }
    if (!(await postApplyHealthRecorded(existing))) await recordPostApplyHealth(existing);
    return { execution: existing, receipt: replay.receipt, existing: true };
  }

  const snapshot = store.snapshot();
  const holds = activeLifecycleHolds(snapshot, options, trustedNow);
  const globalHolds = plan.authority.kind === "system-maintenance"
    ? activeLifecycleHoldsAcrossScopes(snapshot, trustedNow)
    : [];

  // Every deterministic child evidence key is checked before any destructive
  // item begins. This prevents a later collision from swallowing evidence only
  // after an earlier item has already mutated state.
  for (const item of plan.items) {
    await assertLifecycleReceiptIdempotencyKeyAvailable(store, {
      workspaceId: plan.scope.workspaceId,
      projectId: plan.scope.projectId,
      actorId: options.actorId,
      sessionId: undefined,
      idempotencyKey: `lifecycle-apply-item:${plan.id}:${item.id}`
    }, `Lifecycle apply item ${item.id}`);

    if (item.registryId === "table:encrypted_payloads") {
      const matchingHolds = holds.filter((hold) => lifecycleHoldMatchesItem(hold, item));
      const selectedIds = item.candidateIds.filter((candidateId) =>
        !matchingHolds.some((hold) => !hold.candidateId || hold.candidateId === candidateId)
      );
      for (const payloadId of selectedIds) {
        await assertLifecycleReceiptIdempotencyKeyAvailable(store, {
          workspaceId: plan.scope.workspaceId,
          projectId: plan.scope.projectId,
          actorId: options.actorId,
          sessionId: undefined,
          idempotencyKey: `expire-encrypted-payload:${plan.id}:${payloadId}`
        }, `Encrypted payload expiry ${payloadId}`);
      }
    }
  }

  const startedAt = trustedNow;
  const itemResults: LifecycleExecutionItem[] = [];
  for (const item of plan.items) {
    const rawDatabaseStep = item.metadata?.databaseStep;
    const databaseStep: JanitorDatabaseStep | undefined =
      rawDatabaseStep === "policy" ||
      rawDatabaseStep === "events" ||
      rawDatabaseStep === "enrollments" ||
      rawDatabaseStep === "bench"
        ? rawDatabaseStep
        : undefined;
    const matchingHolds = holds.filter((hold) => lifecycleHoldMatchesItem(hold, item));
    const heldIds = new Set(item.candidateIds.filter((candidateId) =>
      matchingHolds.some((hold) => !hold.candidateId || hold.candidateId === candidateId)
    ));
    const selectedIds = item.candidateIds.filter((candidateId) => !heldIds.has(candidateId));
    const result: LifecycleExecutionItem = {
      planItemId: item.id,
      registryId: item.registryId,
      deleted: 0,
      compacted: 0,
      skipped: 0,
      blocked: heldIds.size,
      failed: 0,
      estimatedReusableBytes: null
    };
    try {
      if (leaseExpired()) {
        result.blocked += Math.max(1, item.eligibleRows);
        result.errors = ["schedule-lease-deadline"];
      } else if (databaseStep && globalHolds.length > 0) {
        result.blocked += Math.max(item.eligibleRows, refusedBlockedUnits(item));
      } else if (!item.applyEnabled) {
        // Same accounting as the plan metric fan-out: a refused entry costs at least one
        // blocked unit, so the execution settles as `partial` instead of a silent
        // `succeeded`. A merely hold-blocked or apply-disabled entry keeps its row count.
        result.blocked += Math.max(item.eligibleRows, refusedBlockedUnits(item));
      } else if (databaseStep) {
        if (plan.authority.kind !== "system-maintenance" || !store.runJanitorRpc) {
          throw new Error("Frozen global lifecycle apply requires system maintenance SQL authority.");
        }
        const metadata = item.metadata ?? {};
        const observedThrough = typeof metadata.observedThrough === "string"
          ? metadata.observedThrough
          : undefined;
        if (!item.cutoff || !observedThrough) {
          throw new Error(`Lifecycle plan item ${item.id} is missing its frozen SQL selector.`);
        }
        const coverageHash = typeof metadata.coverageHash === "string"
          ? metadata.coverageHash
          : undefined;
        if (!coverageHash) {
          throw new Error(`Lifecycle plan item ${item.id} is missing its frozen candidate coverage hash.`);
        }
        const expectedSelectorHash = sha256({
          registryId: item.registryId,
          operation: item.operation,
          cutoff: item.cutoff,
          queryId: item.queryId,
          step: databaseStep,
          observedThrough,
          coverageHash
        });
        if (expectedSelectorHash !== item.selectorHash) {
          throw new Error(`Lifecycle plan item ${item.id} frozen SQL selector hash mismatch.`);
        }
        const applied = await store.runJanitorRpc({
          step: databaseStep,
          dryRun: false,
          now: trustedNow,
          cutoff: item.cutoff,
          observedThrough,
          selectorHash: item.selectorHash,
          coverageHash,
          // Inert on this path: the frozen cutoff above is what the backend uses. These
          // only satisfy the input contract shared with the planning call.
          benchRetentionDays: 14,
          eventRetentionDays: 90,
          enrollmentGraceMinutes: 1440
        });
        result.deleted = lifecycleSqlAffectedRows(databaseStep, applied);
        result.skipped = Math.max(0, item.eligibleRows - result.deleted);
      } else if (isBenchSpanRetentionItem(item)) {
        const retention = await applyBenchSpanRetentionItem(
          store,
          plan,
          item,
          activeLifecycleHoldsAcrossScopes(store.snapshot(), trustedNow),
          trustedNow,
          lease?.deadlineAt()
        );
        result.deleted = retention.deleted;
        result.skipped = retention.skipped;
        result.blocked += retention.blocked;
        result.failed = retention.failed;
        // The reason is composed from parts that are each already receipt-safe; screening the
        // composed text keeps that true whatever a part contributes.
        if (retention.error) result.errors = [receiptSafeLifecycleText(retention.error)];
      } else if (item.registryId === "table:approval_requests") {
        const expired = sweepExpiredApprovalsOnStore(store, {
          workspaceId: plan.scope.workspaceId,
          projectId: plan.scope.projectId,
          actorId: options.actorId,
          now: trustedNow,
          candidateIds: selectedIds
        }).expired;
        result.deleted = expired.length;
        result.skipped = selectedIds.length - expired.length;
      } else if (item.registryId === "table:delegation_messages") {
        const swept = sweepExpiredDelegationQuestionsOnStore(store, {
          workspaceId: plan.scope.workspaceId,
          projectId: plan.scope.projectId,
          actorId: options.actorId,
          surface: options.surface,
          now: trustedNow,
          candidateIds: selectedIds
        }).swept;
        result.deleted = swept.filter((entry) => !entry.alreadyResolved).length;
        result.skipped = selectedIds.length - result.deleted;
      } else if (item.registryId === "table:encrypted_payloads") {
        if (!store.deleteEncryptedPayload) {
          throw new Error("Lifecycle store does not support encrypted payload deletion.");
        }
        for (const payloadId of selectedIds) {
          if (leaseExpired()) {
            result.blocked += 1;
            result.errors = ["schedule-lease-deadline"];
            continue;
          }
          const payload = (store.snapshot().encryptedPayloads ?? []).find((candidate) =>
            candidate.id === payloadId &&
            inScope(candidate, plan.scope) &&
            candidate.expiresAt !== undefined &&
            Date.parse(candidate.expiresAt) <= trustedNowMs
          );
          if (!payload) {
            result.skipped += 1;
            continue;
          }
          const deleted = store.deleteEncryptedPayload(payload.id);
          if (!deleted) {
            result.skipped += 1;
            continue;
          }
          const envelope = encryptedPayloadSafeEnvelope(deleted);
          const expectedReceipt = createReceipt({
            workspaceId: plan.scope.workspaceId,
            projectId: plan.scope.projectId,
            actorId: options.actorId,
            toolName: "hub_expire_encrypted_payload",
            riskLevel: "destructive",
            status: "executed",
            idempotencyKey: `expire-encrypted-payload:${plan.id}:${payload.id}`,
            outputHash: sha256(envelope),
            input: {
              planId: plan.id,
              planHash: plan.hash,
              policyVersion: plan.policyVersion,
              policyHash: plan.policyHash,
              payloadId: payload.id,
              contentHash: payload.contentHash,
              expiresAt: payload.expiresAt
            },
            metadata: {
              policyVersion: plan.policyVersion,
              policyHash: plan.policyHash,
              safeEnvelope: envelope,
              deletionEvidence: true,
              ciphertextRetained: false
            }
          });
          appendExactLifecycleReceipt(
            store,
            expectedReceipt,
            `Encrypted payload expiry ${payload.id}`
          );
          result.deleted += 1;
        }
      } else if (item.registryId === "table:runs") {
        const reaped = reapWorkflowRunsOnStore(store, {
          workspaceId: plan.scope.workspaceId,
          projectId: plan.scope.projectId,
          actorId: options.actorId,
          surface: options.surface,
          olderThanHours: JANITOR_WORKFLOW_GRACE_HOURS,
          runIds: selectedIds,
          dryRun: false,
          now: trustedNow
        });
        result.deleted = reaped.reaped;
        result.skipped = selectedIds.length - reaped.reaped;
      } else if (
        item.registryId === "table:workflow_tasks" &&
        item.operation === ORPHAN_WORKFLOW_TASK_RECEIPT_OPERATION
      ) {
        // Keyed on the declared repair OPERATION, not the relation alone: a second repair or a
        // future terminal item on `workflow_tasks` must not silently route into this executor.
        // Repair, not reclaim: every row survives, so the count lands in `compacted` (rewritten in
        // place) and `deleted` stays honestly zero. A candidate that has since acquired a pointer,
        // or left the visible scope, is skipped rather than re-receipted.
        // The targeted read is the AUTHORITY for every named id, not a top-up for the ones the
        // dataset happened to miss. Two failures ride on that distinction. The candidates were
        // frozen from a targeted read, so they are exactly the rows a hydrated dataset cannot
        // see (old, terminal, settled before the cutoff) — consulting the dataset alone would
        // "succeed" by skipping every id the plan authorized. And in the other direction, a
        // candidate INSIDE the cutoff can sit in the dataset as a stale copy while a concurrent
        // run has already repaired it durably; trusting that copy would mint a second creation
        // receipt and overwrite the live pointer. A row absent from this read is a row that is
        // no longer an orphan, so it is skipped. The dataset is the fallback only for a backend
        // that has no targeted read at all.
        const candidatesById = new Map<UUID, WorkflowTask>();
        if (store.listOrphanWorkflowTaskCandidates) {
          for (const task of await store.listOrphanWorkflowTaskCandidates({
            workspaceId: plan.scope.workspaceId,
            projectId: plan.scope.projectId
          })) {
            if (inScope(task, plan.scope)) candidatesById.set(task.id, task);
          }
        } else {
          for (const task of store.snapshot().workflowTasks ?? []) {
            if (inScope(task, plan.scope)) candidatesById.set(task.id, task);
          }
        }
        for (const taskId of selectedIds) {
          // The authoritative candidate read above may have spent the remaining lease.
          if (leaseExpired()) {
            result.blocked += 1;
            result.errors = ["schedule-lease-deadline"];
            continue;
          }
          const task = candidatesById.get(taskId);
          if (!task || task.receiptId) {
            result.skipped += 1;
            continue;
          }
          // Plan provenance travels into the rebuilt receipt so the ledger can tell a
          // plan-authorized backfill from an incidental on-touch repair.
          repairWorkflowTaskCreationReceipt(store, task, {
            planId: plan.id,
            planHash: plan.hash,
            policyVersion: plan.policyVersion,
            policyHash: plan.policyHash
          });
          result.compacted += 1;
        }
      } else {
        result.blocked += selectedIds.length;
      }
      if (item.estimatedBytes !== null && item.eligibleRows > 0) {
        result.estimatedReusableBytes = Math.round(item.estimatedBytes * (result.deleted / item.eligibleRows));
      }
    } catch (error) {
      result.failed = selectedIds.length || item.eligibleRows || 1;
      result.errors = [error instanceof Error ? lifecycleFailureText(error.message) : "Unknown lifecycle item failure"];
    }
    const receipt = appendLifecycleApplyItemReceipt(store, plan, options.actorId, result, item, trustedNow);
    result.receiptId = receipt.id;
    itemResults.push(result);
  }

  const totals = {
    deleted: itemResults.reduce((sum, item) => sum + item.deleted, 0),
    compacted: itemResults.reduce((sum, item) => sum + item.compacted, 0),
    skipped: itemResults.reduce((sum, item) => sum + item.skipped, 0),
    blocked: itemResults.reduce((sum, item) => sum + item.blocked, 0),
    failed: itemResults.reduce((sum, item) => sum + item.failed, 0),
    estimatedReusableBytes: itemResults.every((item) => item.estimatedReusableBytes !== null)
      ? itemResults.reduce<number>((sum, item) => sum + (item.estimatedReusableBytes ?? 0), 0)
      : null
  };
  const execution: LifecycleExecution = {
    id: randomUUID(),
    planId: plan.id,
    planHash: plan.hash,
    policyVersion: plan.policyVersion,
    policyHash: plan.policyHash,
    scope: plan.scope,
    actorId: options.actorId,
    status: totals.failed > 0
      ? totals.deleted + totals.compacted > 0 ? "partial" : "failed"
      : totals.blocked > 0 ? "partial" : "succeeded",
    startedAt,
    completedAt: trustedNow,
    items: itemResults,
    totals
  };
  const appended = appendLifecycleExecution(store, execution);
  if (!appended.existing || !(await postApplyHealthRecorded(appended.execution))) {
    await recordPostApplyHealth(appended.execution);
  }
  return appended;
}
