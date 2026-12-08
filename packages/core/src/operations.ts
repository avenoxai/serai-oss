import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "./access.js";
import { queryDataset, resolveDataset } from "./datasets.js";
import { compareIsoInstants, isIsoInstant, isoInstantAtOrBefore, parseIsoInstant } from "./iso-instant.js";
import { createReceipt, sha256 } from "./receipt.js";
import { finishRunOnStore, recordRunEventOnStore, startRunOnStore } from "./run-events.js";
import { buildSafeEnvelope } from "./war-room.js";
import { createWorkflowTaskOnStore, type WorkflowTaskStore } from "./workflow-runs.js";
import type {
  AgentSurface,
  DatasetAggregateFn,
  DatasetQueryCondition,
  DatasetQueryRequest,
  HubDataset,
  OperationBrief,
  OperationBriefCycle,
  OperationBriefDataset,
  OperationBriefKpi,
  OperationCycleRecord,
  OperationCycleReportedKpi,
  OperationCycleStatus,
  OperationDatasetLink,
  OperationDatasetLinkRole,
  OperationKpi,
  OperationKpiMeasurement,
  OperationRecord,
  OperationStatus,
  ResourceScope,
  ScopedResource,
  ToolCallReceipt,
  UUID,
  WorkflowTask
} from "./types.js";

export const operationStatuses: OperationStatus[] = ["draft", "active", "paused", "archived"];
// Domain defaults stay Zod-free because operations also lives on the slim hook graph.
export const PUBLIC_OPERATION_BRIEF_CYCLE_DEFAULT = 3;
export const PUBLIC_OPERATION_BRIEF_CYCLE_MAX = 20;
export const operationCycleStatuses: OperationCycleStatus[] = ["open", "completed", "abandoned"];
const kpiDirections = new Set(["gte", "lte"]);

const BRIEF_TEXT_CAP = 500;

function scoped(projectId?: UUID): { scope: ResourceScope; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

function inScope(resource: ScopedResource, workspaceId: UUID, projectId?: UUID): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (resource.scope === "global") return true;
  return Boolean(projectId && resource.projectId === projectId);
}

function newerFirst<T extends { updatedAt?: string; createdAt: string }>(left: T, right: T): number {
  const a = parseIsoInstant(left.updatedAt ?? left.createdAt);
  const b = parseIsoInstant(right.updatedAt ?? right.createdAt);
  if (!a || !b) return a ? -1 : b ? 1 : 0;
  return a.epochNanos > b.epochNanos ? -1 : a.epochNanos < b.epochNanos ? 1 : 0;
}

function normalizeSlug(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function cleanText(value: string | undefined): string {
  return (value ?? "").trim();
}

function capText(value: string | undefined): string | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  return text.length > BRIEF_TEXT_CAP ? `${text.slice(0, BRIEF_TEXT_CAP)}…` : text;
}

export function assertOperationWriteAccess(dataset: HubDataset, workspaceId: UUID, actorId: UUID): void {
  const access = resolveActorAccess(dataset, workspaceId, actorId);
  if (!access.permissions.includes("write")) {
    throw new Error("Operation mutations require an editor-capable agent identity.");
  }
}

export function assertOperationCycleOpenable(operation: OperationRecord): void {
  if (operation.status !== "active") {
    throw new Error(
      `Operation "${operation.slug}" has status ${operation.status} and cannot open a cycle. ` +
        `Activate it with hub operation set-status ${operation.slug} --status active.`
    );
  }
}

function ownerFor(dataset: HubDataset, workspaceId: UUID, actorId: UUID): UUID {
  const actor = dataset.actors.find((item) => item.workspaceId === workspaceId && item.id === actorId);
  const workspace = dataset.workspaces.find((item) => item.id === workspaceId);
  return actor?.ownerId ?? workspace?.ownerId ?? actorId;
}

// ------------------------------------------------------------------------------------------------
// KPI validation
// ------------------------------------------------------------------------------------------------

export function validateOperationKpis(input: unknown): OperationKpi[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new Error("Operation kpis must be an array.");
  const keys = new Set<string>();
  return input.map((raw, index) => {
    if (!raw || typeof raw !== "object") throw new Error(`Operation kpi[${index}] must be an object.`);
    const kpi = raw as Record<string, unknown>;
    const key = typeof kpi.key === "string" ? kpi.key.trim() : "";
    if (!key) throw new Error(`Operation kpi[${index}].key is required.`);
    if (keys.has(key)) throw new Error(`Operation kpi key "${key}" is duplicated.`);
    keys.add(key);
    if (typeof kpi.direction !== "string" || !kpiDirections.has(kpi.direction)) {
      throw new Error(`Operation kpi "${key}".direction must be gte|lte.`);
    }
    if (typeof kpi.target !== "number" || !Number.isFinite(kpi.target)) {
      throw new Error(`Operation kpi "${key}".target must be a number.`);
    }
    const cumulative = kpi.cumulative === true;
    let source: OperationKpi["source"];
    if (kpi.source !== undefined) {
      const src = kpi.source as Record<string, unknown>;
      if (!src || typeof src !== "object" || typeof src.dataset !== "string") {
        throw new Error(`Operation kpi "${key}".source.dataset must be a dataset id/slug.`);
      }
      const agg = src.aggregate as Record<string, unknown> | undefined;
      if (!agg || typeof agg.fn !== "string") {
        throw new Error(`Operation kpi "${key}".source.aggregate.fn is required.`);
      }
      const where = Array.isArray(src.where) ? (src.where as DatasetQueryCondition[]) : undefined;
      validateKpiSourceWindow(key, where, cumulative);
      source = {
        dataset: src.dataset,
        aggregate: { fn: agg.fn as DatasetAggregateFn, field: typeof agg.field === "string" ? agg.field : undefined },
        where
      };
    }
    return {
      key,
      label: typeof kpi.label === "string" && kpi.label.trim() ? kpi.label.trim() : key,
      unit: typeof kpi.unit === "string" ? kpi.unit : undefined,
      direction: kpi.direction as OperationKpi["direction"],
      target: kpi.target,
      source,
      ...(cumulative ? { cumulative: true } : {})
    };
  });
}

// Amendment v1.1 #10: $cycleStart/$cycleEnd may appear ONLY as the exact scalar value of a where
// clause on observed_at, and the source must be half-open (`>= $cycleStart AND < $cycleEnd`) unless
// the KPI is cumulative (then the lower bound may be omitted). Validated at create/update.
function validateKpiSourceWindow(key: string, where: DatasetQueryCondition[] | undefined, cumulative: boolean): void {
  const clauses = where ?? [];
  for (const cond of clauses) {
    const values = Array.isArray(cond.value) ? cond.value : [cond.value];
    for (const value of values) {
      if (value === "$cycleStart" || value === "$cycleEnd") {
        if (cond.field !== "observed_at") {
          throw new Error(`Operation kpi "${key}": ${value} may only be used as an observed_at bound.`);
        }
      }
    }
  }
  const hasStart = clauses.some((c) => c.field === "observed_at" && c.op === "gte" && c.value === "$cycleStart");
  const hasEnd = clauses.some((c) => c.field === "observed_at" && c.op === "lt" && c.value === "$cycleEnd");
  if (!hasEnd) {
    throw new Error(`Operation kpi "${key}": source.where must bound observed_at < $cycleEnd (half-open window).`);
  }
  if (!cumulative && !hasStart) {
    throw new Error(`Operation kpi "${key}": non-cumulative source.where must bound observed_at >= $cycleStart.`);
  }
}

// ------------------------------------------------------------------------------------------------
// Scope + resolution
// ------------------------------------------------------------------------------------------------

export function listOperationsForScope(dataset: HubDataset, workspaceId: UUID, projectId?: UUID): OperationRecord[] {
  return (dataset.operations ?? [])
    .filter((item) => inScope(item, workspaceId, projectId))
    .sort((left, right) => {
      const statusPriority = Number(right.status === "active") - Number(left.status === "active");
      return statusPriority || newerFirst(left, right);
    });
}

export function resolveOperation(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; operationRef: string }
): OperationRecord | undefined {
  const lookup = normalizeSlug(input.operationRef);
  return listOperationsForScope(dataset, input.workspaceId, input.projectId).find(
    (item) => item.id === input.operationRef || normalizeSlug(item.slug) === lookup
  );
}

function cyclesForOperation(dataset: HubDataset, operationId: UUID): OperationCycleRecord[] {
  return (dataset.operationCycles ?? [])
    .filter((cycle) => cycle.operationId === operationId)
    .sort((left, right) => left.cycleNumber - right.cycleNumber);
}

export function openCycleForOperation(dataset: HubDataset, operationId: UUID): OperationCycleRecord | undefined {
  return cyclesForOperation(dataset, operationId).find((cycle) => cycle.status === "open");
}

// ------------------------------------------------------------------------------------------------
// Create / update / status / link
// ------------------------------------------------------------------------------------------------

export interface CreateOperationInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  name: string;
  slug?: string;
  objective?: string;
  status?: OperationStatus;
  kpis?: unknown;
  goalProfileId?: UUID;
  recipeId?: UUID;
  playbookSkillSlug?: string;
  runbookDocumentId?: UUID;
  scheduleId?: UUID;
  sourceReceiptId?: UUID;
  metadata?: Record<string, unknown>;
  now?: string;
}

export function createOperation(input: CreateOperationInput): { record: OperationRecord; receipt: ToolCallReceipt } {
  assertOperationWriteAccess(input.dataset, input.workspaceId, input.actorId);
  const name = cleanText(input.name);
  if (!name) throw new Error("Operation name is required.");
  const slug = normalizeSlug(input.slug ?? name);
  if (!slug) throw new Error("Operation slug is required.");
  if (input.status !== undefined && !operationStatuses.includes(input.status)) {
    throw new Error(`Invalid operation status: ${input.status}`);
  }
  const kpis = validateOperationKpis(input.kpis);

  const existing = (input.dataset.operations ?? []).find(
    (item) => item.workspaceId === input.workspaceId && item.status !== "archived" && normalizeSlug(item.slug) === slug
  );
  if (existing) throw new Error(`Operation slug already exists in this workspace: ${slug}`);

  const now = input.now ?? new Date().toISOString();
  const record: OperationRecord = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    ownerId: ownerFor(input.dataset, input.workspaceId, input.actorId),
    name,
    slug,
    objective: cleanText(input.objective),
    status: input.status ?? "draft",
    kpis,
    goalProfileId: input.goalProfileId,
    recipeId: input.recipeId,
    playbookSkillSlug: input.playbookSkillSlug,
    runbookDocumentId: input.runbookDocumentId,
    scheduleId: input.scheduleId,
    sourceReceiptId: input.sourceReceiptId,
    metadata: input.metadata ? buildSafeEnvelope(input.metadata) : undefined,
    createdAt: now,
    updatedAt: now
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_operation_create",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(record),
    input: { name: record.name, slug: record.slug, status: record.status, kpiCount: kpis.length }
  });

  return { record, receipt };
}

export interface UpdateOperationInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  operationRef: string;
  name?: string;
  objective?: string;
  kpis?: unknown;
  goalProfileId?: UUID | null;
  recipeId?: UUID | null;
  playbookSkillSlug?: string | null;
  runbookDocumentId?: UUID | null;
  scheduleId?: UUID | null;
  metadata?: Record<string, unknown>;
  now?: string;
}

function applyReference<T>(current: T | undefined, next: T | null | undefined): T | undefined {
  if (next === undefined) return current;
  return next === null ? undefined : next;
}

export function updateOperation(input: UpdateOperationInput): { record: OperationRecord; receipt: ToolCallReceipt } {
  assertOperationWriteAccess(input.dataset, input.workspaceId, input.actorId);
  const current = resolveOperation(input.dataset, input);
  if (!current) throw new Error(`Unknown operation: ${input.operationRef}`);
  const now = input.now ?? new Date().toISOString();
  const record: OperationRecord = {
    ...current,
    name: input.name !== undefined ? cleanText(input.name) || current.name : current.name,
    objective: input.objective !== undefined ? cleanText(input.objective) : current.objective,
    kpis: input.kpis !== undefined ? validateOperationKpis(input.kpis) : current.kpis,
    goalProfileId: applyReference(current.goalProfileId, input.goalProfileId),
    recipeId: applyReference(current.recipeId, input.recipeId),
    playbookSkillSlug: applyReference(current.playbookSkillSlug, input.playbookSkillSlug),
    runbookDocumentId: applyReference(current.runbookDocumentId, input.runbookDocumentId),
    scheduleId: applyReference(current.scheduleId, input.scheduleId),
    metadata:
      input.metadata === undefined
        ? current.metadata
        : { ...(current.metadata ?? {}), ...buildSafeEnvelope(input.metadata) },
    updatedAt: now
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_operation_update",
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(record),
    input: { operationId: current.id, kpiCount: record.kpis.length }
  });

  return { record, receipt };
}

export interface SetOperationStatusInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  operationRef: string;
  status: OperationStatus;
  now?: string;
}

export function setOperationStatus(input: SetOperationStatusInput): { record: OperationRecord; receipt: ToolCallReceipt } {
  assertOperationWriteAccess(input.dataset, input.workspaceId, input.actorId);
  if (!operationStatuses.includes(input.status)) throw new Error(`Invalid operation status: ${input.status}`);
  const current = resolveOperation(input.dataset, input);
  if (!current) throw new Error(`Unknown operation: ${input.operationRef}`);
  const now = input.now ?? new Date().toISOString();
  const record: OperationRecord = { ...current, status: input.status, updatedAt: now };
  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_operation_set_status",
    riskLevel: "write",
    status: "executed",
    outputHash: sha256({ operationId: current.id, status: input.status }),
    input: { operationId: current.id, status: input.status, previousStatus: current.status }
  });
  return { record, receipt };
}

export interface LinkOperationDatasetInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  operationRef: string;
  datasetRef: string;
  role?: OperationDatasetLinkRole;
  now?: string;
}

export function linkOperationDataset(input: LinkOperationDatasetInput): { link: OperationDatasetLink; receipt: ToolCallReceipt } {
  assertOperationWriteAccess(input.dataset, input.workspaceId, input.actorId);
  const operation = resolveOperation(input.dataset, input);
  if (!operation) throw new Error(`Unknown operation: ${input.operationRef}`);
  const target = resolveDataset(input.dataset, input);
  if (!target) throw new Error(`Unknown dataset: ${input.datasetRef}`);
  const role: OperationDatasetLinkRole = input.role === "write" ? "write" : "read";
  const now = input.now ?? new Date().toISOString();
  const existing = (input.dataset.operationDatasetLinks ?? []).find(
    (link) => link.operationId === operation.id && link.datasetId === target.id
  );
  const link: OperationDatasetLink = {
    id: existing?.id ?? randomUUID(),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    operationId: operation.id,
    datasetId: target.id,
    role,
    createdAt: existing?.createdAt ?? now
  };
  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_operation_link_dataset",
    riskLevel: "write",
    status: "executed",
    outputHash: sha256(link),
    input: { operationId: operation.id, datasetId: target.id, role }
  });
  return { link, receipt };
}

// ------------------------------------------------------------------------------------------------
// Cycle lifecycle (OnStore — starts/finishes runs + tasks)
// ------------------------------------------------------------------------------------------------

export interface OperationCycleStore extends WorkflowTaskStore {
  appendOperationCycle(cycle: OperationCycleRecord): OperationCycleRecord;
}

export interface OperationCycleCloseStore extends OperationCycleStore {
  completeWorkflowTask(input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    taskId: UUID;
    status?: "succeeded" | "failed" | "blocked";
    safeResult?: Record<string, unknown>;
    error?: string;
    now?: string;
  }): unknown;
}

export interface OpenOperationCycleInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  operationRef: string;
  /** The actor the materialized cycle task is assigned to (schedule owner or caller). */
  assignedActorId?: UUID;
  scheduleId?: UUID;
  /** Interval used to backfill the first window_start when there is no prior cycle. */
  intervalMinutes?: number;
  /**
   * The schedule's claimed due time. When present (scheduled open) it becomes `window_end` — the
   * window comes from the schedule clock, not the runner clock (amendment v1.1 #7).
   */
  dueAt?: string;
  /** Explicit window overrides (manual open). */
  windowStart?: string;
  windowEnd?: string;
  idempotencyKey?: string;
  now?: string;
}

export interface OpenOperationCycleResult {
  operation: OperationRecord;
  cycle: OperationCycleRecord;
  runId?: UUID;
  taskId?: UUID;
  task?: WorkflowTask;
  receipt?: ToolCallReceipt;
  /** Typed open outcome (amendment v1.1 #2). */
  outcome: "opened" | "cycle_already_open";
  /** True when a cycle was already open: no new cycle was opened; an overrun event was recorded. */
  overrun: boolean;
}

function assertOperationCycleClock(now: string, intervalMinutes?: number): void {
  if (!isIsoInstant(now)) throw new Error("Operation cycle now must be an ISO timestamp.");
  if (intervalMinutes !== undefined && !Number.isFinite(intervalMinutes)) {
    throw new Error("Operation cycle intervalMinutes must be finite.");
  }
}

function subtractOperationInterval(windowEnd: string, intervalMinutes: number): string {
  const durationNanos = intervalMinutes * 60_000_000_000;
  if (!Number.isFinite(durationNanos)) throw new Error("Operation cycle intervalMinutes is outside the timestamp range.");
  const nanos = parseIsoInstant(windowEnd)!.epochNanos - BigInt(Math.trunc(durationNanos));
  const millis = nanos / 1_000_000n - (nanos % 1_000_000n < 0n ? 1n : 0n);
  const date = new Date(Number(millis));
  if (!Number.isFinite(date.getTime())) throw new Error("Operation cycle intervalMinutes is outside the timestamp range.");
  const iso = date.toISOString();
  if (nanos % 1_000_000n === 0n) return iso;
  const fraction = ((nanos % 1_000_000_000n) + 1_000_000_000n) % 1_000_000_000n;
  return iso.replace(/\.\d{3}Z$/, `.${fraction.toString().padStart(9, "0")}Z`);
}

/**
 * Amendment v1.1 #7: the window comes from the schedule clock. A scheduled open passes `dueAt`
 * (= window_end); the first cycle's window_start is `dueAt − intervalMinutes`. `opened_at` (= now)
 * is the DB open time and is unrelated to the data window. Manual opens pass explicit windows or
 * accept the deterministic default (previous window_end → dueAt/now).
 */
export function computeOperationCycleWindow(
  dataset: HubDataset,
  operation: OperationRecord,
  input: Pick<OpenOperationCycleInput, "dueAt" | "windowStart" | "windowEnd" | "intervalMinutes">,
  now: string
): { windowStart: string; windowEnd: string } {
  assertOperationCycleClock(now, input.intervalMinutes);
  for (const [name, value] of [["dueAt", input.dueAt], ["windowStart", input.windowStart], ["windowEnd", input.windowEnd]] as const) {
    if (value !== undefined && !isIsoInstant(value)) {
      throw new Error(`Operation cycle ${name} must be an ISO timestamp; got ${JSON.stringify(value)}.`);
    }
  }
  const priorCycles = cyclesForOperation(dataset, operation.id);
  const previousWindowEnd = priorCycles.length ? priorCycles[priorCycles.length - 1]!.windowEnd : undefined;
  const windowEnd = input.windowEnd ?? input.dueAt ?? now;
  const windowStart =
    input.windowStart ??
    previousWindowEnd ??
    (input.intervalMinutes && input.intervalMinutes > 0
      ? subtractOperationInterval(windowEnd, input.intervalMinutes)
      : isoInstantAtOrBefore(operation.createdAt, windowEnd)
        ? operation.createdAt
        : windowEnd);
  return { windowStart, windowEnd };
}

/** A reserved (but not yet materialized) cycle slot — the CAS unit of amendment v1.1 #2. */
export interface OperationCycleReservation {
  cycleId: UUID;
  cycleNumber: number;
  windowStart: string;
  windowEnd: string;
}

// Records the overrun signal on the open cycle's run and returns the typed
// `cycle_already_open` outcome (amendment v1.1 #2).
function recordCycleOverrunOnStore(
  store: OperationCycleStore,
  operation: OperationRecord,
  open: OperationCycleRecord,
  input: OpenOperationCycleInput,
  now: string
): OpenOperationCycleResult {
  if (open.runId) {
    recordRunEventOnStore(store, {
      workspaceId: operation.workspaceId,
      projectId: operation.projectId,
      runId: open.runId,
      actorId: input.actorId,
      surface: input.surface,
      // No dedicated run_event_kind for cycle overrun; RunLivenessEscalated carries the marker.
      eventType: "RunLivenessEscalated",
      title: `Operation cycle overrun: ${operation.name}`,
      safePayload: {
        operationCycleOverrun: {
          operationId: operation.id,
          openCycleId: open.id,
          cycleNumber: open.cycleNumber,
          attemptedAt: now
        }
      },
      metadata: { operationId: operation.id, cycleId: open.id, event: "cycle_overrun" }
    });
  }
  return { operation, cycle: open, runId: open.runId, taskId: open.taskId, outcome: "cycle_already_open", overrun: true };
}

export function openOperationCycleOnStore(store: OperationCycleStore, input: OpenOperationCycleInput): OpenOperationCycleResult {
  const dataset = store.snapshot();
  assertOperationWriteAccess(dataset, input.workspaceId, input.actorId);
  const operation = resolveOperation(dataset, input);
  if (!operation) throw new Error(`Unknown operation: ${input.operationRef}`);
  assertOperationCycleOpenable(operation);
  const now = input.now ?? new Date().toISOString();
  assertOperationCycleClock(now, input.intervalMinutes);

  // Single-open-cycle invariant: an already-open cycle turns this fire into an overrun signal.
  // (Synchronous check-and-insert — the single-writer equivalent of operation_cycle_open_once.)
  const open = openCycleForOperation(dataset, operation.id);
  if (open) return recordCycleOverrunOnStore(store, operation, open, input, now);

  const priorCycles = cyclesForOperation(dataset, operation.id);
  const cycleNumber = priorCycles.reduce((max, cycle) => Math.max(max, cycle.cycleNumber), 0) + 1;
  const { windowStart, windowEnd } = computeOperationCycleWindow(dataset, operation, input, now);

  return materializeOperationCycleOnStore(store, operation, input, {
    cycleId: randomUUID(),
    cycleNumber,
    windowStart,
    windowEnd
  }, now);
}

/**
 * Cross-process cycle-open reservation — PER-BACKEND ATOMICITY CONTRACT (amendment v1.1 #2).
 * Prefers the store's optional CAS path (Supabase `operation_cycle_open_once` — an INSERT guarded
 * by the `operation_cycles_single_open_idx` partial unique index; the loser converges on the typed
 * `cycle_already_open` outcome) and falls back to the synchronous single-writer check-and-insert.
 */
export async function openOperationCycleViaStore(
  store: OperationCycleStore & { openOperationCycleAtomic?(input: OpenOperationCycleInput): Promise<OpenOperationCycleResult> },
  input: OpenOperationCycleInput
): Promise<OpenOperationCycleResult> {
  if (store.openOperationCycleAtomic) return store.openOperationCycleAtomic(input);
  return openOperationCycleOnStore(store, input);
}

/**
 * Materialize a reserved cycle slot: start the run (`OperationCycleOpened`), mint the assigned
 * `operation-cycle` task, mint the receipt, and append the full cycle row. Shared by the
 * synchronous open path and the Supabase CAS path (which reserves id + cycle_number via
 * `operation_cycle_open_once` first, then upserts the same row with the run/task/receipt links).
 */
export function materializeOperationCycleOnStore(
  store: OperationCycleStore,
  operation: OperationRecord,
  input: OpenOperationCycleInput,
  reservation: OperationCycleReservation,
  now: string
): OpenOperationCycleResult {
  const { cycleId, cycleNumber, windowStart, windowEnd } = reservation;

  const runResult = startRunOnStore(store, {
    workspaceId: operation.workspaceId,
    projectId: operation.projectId,
    actorId: input.actorId,
    surface: input.surface,
    title: `Operation cycle ${cycleNumber}: ${operation.name}`,
    task: operation.objective || operation.name,
    idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:operation-cycle-run` : undefined,
    safeSummary: {
      operationCycleOpened: {
        operationId: operation.id,
        cycleId,
        cycleNumber,
        windowStart,
        windowEnd
      }
    },
    metadata: { operationId: operation.id, cycleId, event: "OperationCycleOpened" },
    now
  });

  const taskResult = createWorkflowTaskOnStore(store, {
    workspaceId: operation.workspaceId,
    projectId: operation.projectId,
    actorId: input.actorId,
    surface: input.surface,
    kind: "operation-cycle",
    title: `Operation cycle ${cycleNumber}: ${operation.name}`,
    description: operation.objective || undefined,
    runId: runResult.run.id,
    // Land the cycle work in the assigned agent's claimable queue + heartbeat inbox.
    assignedActorId: input.assignedActorId ?? input.actorId,
    scheduleId: input.scheduleId,
    safeInput: {
      operationId: operation.id,
      cycleId,
      cycleNumber,
      windowStart,
      windowEnd,
      playbookSkillSlug: operation.playbookSkillSlug,
      recipeId: operation.recipeId,
      runbookDocumentId: operation.runbookDocumentId
    },
    sourceReceiptIds: [runResult.event.receiptId].filter((item): item is string => Boolean(item)),
    idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:operation-cycle-task` : undefined,
    requiresApproval: false,
    riskLevel: "read",
    metadata: { operationId: operation.id, cycleId, cycleNumber },
    now
  });

  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId: operation.workspaceId,
      projectId: operation.projectId,
      actorId: input.actorId,
      toolName: "hub_operation_cycle_open",
      riskLevel: "write",
      status: "executed",
      idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:hub_operation_cycle_open` : undefined,
      outputHash: sha256({ operationId: operation.id, cycleId, cycleNumber }),
      input: { operationId: operation.id, cycleNumber, windowStart, windowEnd }
    })
  );

  const cycle = store.appendOperationCycle({
    id: cycleId,
    workspaceId: operation.workspaceId,
    ...scoped(operation.projectId),
    operationId: operation.id,
    cycleNumber,
    status: "open",
    openedAt: now,
    windowStart,
    windowEnd,
    runId: runResult.run.id,
    taskId: taskResult.task.id,
    actorId: input.assignedActorId ?? input.actorId,
    kpiMeasurements: {},
    outcomeSummary: undefined,
    nextCycleNotes: undefined,
    receiptId: receipt.id,
    createdAt: now,
    updatedAt: now
  });

  return {
    operation,
    cycle,
    runId: runResult.run.id,
    taskId: taskResult.task.id,
    task: taskResult.task,
    receipt,
    outcome: "opened",
    overrun: false
  };
}

// Substitute $cycleStart/$cycleEnd tokens inside a KPI source where[] with the cycle window.
function substituteWindow(where: DatasetQueryCondition[] | undefined, windowStart: string, windowEnd: string): DatasetQueryCondition[] {
  return (where ?? []).map((cond) => {
    if (cond.value === "$cycleStart") return { ...cond, value: windowStart };
    if (cond.value === "$cycleEnd") return { ...cond, value: windowEnd };
    return cond;
  });
}

// Compute a single source-bound KPI over the current dataset snapshot. Never fabricates: a missing
// dataset, an empty window, or a null aggregate all read back as insufficient-data.
export function computeKpiMeasurement(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; kpi: OperationKpi; windowStart: string; windowEnd: string }
): OperationKpiMeasurement {
  const source = input.kpi.source;
  if (!source) return { value: null, source: "insufficient-data" };
  try {
    const request: DatasetQueryRequest = {
      dataset: source.dataset,
      where: substituteWindow(source.where, input.windowStart, input.windowEnd),
      aggregates: [{ fn: source.aggregate.fn, field: source.aggregate.field, as: "kpi" }]
    };
    const result = queryDataset(dataset, { workspaceId: input.workspaceId, projectId: input.projectId, request });
    const value = result.groups?.[0]?.values.kpi ?? null;
    if (typeof value === "number") return { value, source: "computed" };
    return { value: null, source: "insufficient-data" };
  } catch {
    return { value: null, source: "insufficient-data" };
  }
}

export interface CloseOperationCycleInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  cycleId: UUID;
  outcomeSummary: string;
  nextCycleNotes?: string;
  reportedKpis?: OperationCycleReportedKpi[];
  now?: string;
}

export interface CloseOperationCycleResult {
  operation: OperationRecord;
  cycle: OperationCycleRecord;
  receipt: ToolCallReceipt;
}

function resolveCycle(dataset: HubDataset, input: { workspaceId: UUID; projectId?: UUID; cycleId: UUID }): OperationCycleRecord {
  const cycle = (dataset.operationCycles ?? []).find(
    (item) => item.id === input.cycleId && inScope(item, input.workspaceId, input.projectId)
  );
  if (!cycle) throw new Error(`Unknown operation cycle: ${input.cycleId}`);
  return cycle;
}

export function closeOperationCycleOnStore(store: OperationCycleCloseStore, input: CloseOperationCycleInput): CloseOperationCycleResult {
  const dataset = store.snapshot();
  assertOperationWriteAccess(dataset, input.workspaceId, input.actorId);
  const cycle = resolveCycle(dataset, input);
  if (cycle.status !== "open") throw new Error(`Operation cycle ${input.cycleId} is not open (status ${cycle.status}).`);
  const outcomeSummary = cleanText(input.outcomeSummary);
  if (!outcomeSummary) throw new Error("Operation cycle close requires an outcome_summary.");
  const operation = (dataset.operations ?? []).find((item) => item.id === cycle.operationId);
  if (!operation) throw new Error(`Operation ${cycle.operationId} not found for cycle ${cycle.id}.`);
  const now = input.now ?? new Date().toISOString();

  for (const entry of input.reportedKpis ?? []) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Operation cycle close reportedKpis entries must be {key, value} objects.");
  }
  const reported = new Map((input.reportedKpis ?? []).map((entry) => [entry.key, entry.value]));
  // KPI keys are user-authored. Define own properties so even __proto__ survives JSON storage.
  const measurements = Object.fromEntries(operation.kpis.map((kpi): [string, OperationKpiMeasurement] => {
    if (kpi.source) {
      const computed = computeKpiMeasurement(dataset, {
        workspaceId: operation.workspaceId,
        projectId: operation.projectId,
        kpi,
        windowStart: cycle.windowStart,
        windowEnd: cycle.windowEnd
      });
      if (computed.source === "computed") {
        return [kpi.key, computed];
      } else if (reported.has(kpi.key) && typeof reported.get(kpi.key) === "number") {
        return [kpi.key, { value: reported.get(kpi.key)!, source: "agent-reported" }];
      } else {
        return [kpi.key, { value: null, source: "insufficient-data" }];
      }
    } else if (reported.has(kpi.key) && typeof reported.get(kpi.key) === "number") {
      return [kpi.key, { value: reported.get(kpi.key)!, source: "agent-reported" }];
    } else {
      return [kpi.key, { value: null, source: "insufficient-data" }];
    }
  }));

  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId: operation.workspaceId,
      projectId: operation.projectId,
      actorId: input.actorId,
      toolName: "hub_operation_cycle_close",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256({ cycleId: cycle.id, measurements }),
      input: { cycleId: cycle.id, cycleNumber: cycle.cycleNumber, measuredKeys: Object.keys(measurements) }
    })
  );

  if (cycle.runId) {
    finishRunOnStore(store, {
      workspaceId: operation.workspaceId,
      projectId: operation.projectId,
      runId: cycle.runId,
      actorId: input.actorId,
      surface: input.surface,
      summary: outcomeSummary,
      receiptId: receipt.id,
      safeSummary: { operationCycleClosed: { operationId: operation.id, cycleId: cycle.id, measurements } },
      metadata: { operationId: operation.id, cycleId: cycle.id, event: "OperationCycleClosed" },
      now
    });
  }
  if (cycle.taskId) {
    store.completeWorkflowTask({
      workspaceId: operation.workspaceId,
      projectId: operation.projectId,
      actorId: cycle.actorId,
      taskId: cycle.taskId,
      status: "succeeded",
      safeResult: { cycleClosed: true, measuredKeys: Object.keys(measurements) },
      now
    });
  }

  const updated = store.appendOperationCycle({
    ...cycle,
    status: "completed",
    closedAt: now,
    kpiMeasurements: measurements,
    outcomeSummary,
    nextCycleNotes: cleanText(input.nextCycleNotes) || undefined,
    receiptId: receipt.id,
    updatedAt: now
  });

  return { operation, cycle: updated, receipt };
}

export interface AbandonOperationCycleInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  cycleId: UUID;
  reason?: string;
  now?: string;
}

export function abandonOperationCycleOnStore(store: OperationCycleCloseStore, input: AbandonOperationCycleInput): CloseOperationCycleResult {
  const dataset = store.snapshot();
  assertOperationWriteAccess(dataset, input.workspaceId, input.actorId);
  const cycle = resolveCycle(dataset, input);
  if (cycle.status !== "open") throw new Error(`Operation cycle ${input.cycleId} is not open (status ${cycle.status}).`);
  const operation = (dataset.operations ?? []).find((item) => item.id === cycle.operationId);
  if (!operation) throw new Error(`Operation ${cycle.operationId} not found for cycle ${cycle.id}.`);
  const now = input.now ?? new Date().toISOString();

  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId: operation.workspaceId,
      projectId: operation.projectId,
      actorId: input.actorId,
      toolName: "hub_operation_cycle_abandon",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256({ cycleId: cycle.id, abandoned: true }),
      input: { cycleId: cycle.id, cycleNumber: cycle.cycleNumber, reason: input.reason }
    })
  );

  if (cycle.runId) {
    finishRunOnStore(store, {
      workspaceId: operation.workspaceId,
      projectId: operation.projectId,
      runId: cycle.runId,
      actorId: input.actorId,
      surface: input.surface,
      summary: input.reason ? `Cycle abandoned: ${input.reason}` : "Cycle abandoned.",
      receiptId: receipt.id,
      metadata: { operationId: operation.id, cycleId: cycle.id, event: "OperationCycleAbandoned" },
      now
    });
  }
  if (cycle.taskId) {
    store.completeWorkflowTask({
      workspaceId: operation.workspaceId,
      projectId: operation.projectId,
      actorId: cycle.actorId,
      taskId: cycle.taskId,
      status: "failed",
      error: input.reason ? `Cycle abandoned: ${input.reason}` : "Cycle abandoned.",
      now
    });
  }

  const updated = store.appendOperationCycle({
    ...cycle,
    status: "abandoned",
    closedAt: now,
    outcomeSummary: input.reason ? `Cycle abandoned: ${input.reason}` : cycle.outcomeSummary,
    receiptId: receipt.id,
    metadata: buildSafeEnvelope({ ...(cycle.metadata ?? {}), abandonReason: input.reason }),
    updatedAt: now
  });

  return { operation, cycle: updated, receipt };
}

// ------------------------------------------------------------------------------------------------
// Operation brief (deterministic compounding read; pointers, not bodies)
// ------------------------------------------------------------------------------------------------

export interface CompileOperationBriefInput {
  workspaceId: UUID;
  projectId?: UUID;
  operationRef: string;
  cycleLimit?: number;
}

// KPI keys are user-authored, so a cycle that predates a KPI named like an Object.prototype member
// (`constructor`, `__proto__`) must read as "no measurement", not as the inherited member.
function cycleMeasurement(cycle: OperationCycleRecord, key: string): OperationKpiMeasurement | undefined {
  return Object.prototype.hasOwnProperty.call(cycle.kpiMeasurements, key) ? cycle.kpiMeasurements[key] : undefined;
}

export function compileOperationBrief(dataset: HubDataset, input: CompileOperationBriefInput): OperationBrief {
  const operation = resolveOperation(dataset, input);
  if (!operation) throw new Error(`Unknown operation: ${input.operationRef}`);
  if (input.cycleLimit !== undefined && (!Number.isSafeInteger(input.cycleLimit) || input.cycleLimit < 0)) {
    throw new Error(`Invalid cycleLimit: must be a non-negative integer, got ${input.cycleLimit}`);
  }
  const cycleLimit = Math.min(input.cycleLimit ?? PUBLIC_OPERATION_BRIEF_CYCLE_DEFAULT, PUBLIC_OPERATION_BRIEF_CYCLE_MAX);
  const allCycles = cyclesForOperation(dataset, operation.id);
  const closed = allCycles.filter((cycle) => cycle.status !== "open");
  const openCycle = allCycles.find((cycle) => cycle.status === "open");
  const recentClosed = cycleLimit === 0 ? [] : closed.slice(-cycleLimit);

  const kpis: OperationBriefKpi[] = operation.kpis.map((kpi) => {
    const trend = recentClosed.map((cycle) => ({
      cycleNumber: cycle.cycleNumber,
      value: cycleMeasurement(cycle, kpi.key)?.value ?? null
    }));
    let lastValue: number | null = null;
    let lastSource: OperationBriefKpi["lastSource"];
    for (let i = closed.length - 1; i >= 0; i -= 1) {
      const measurement = cycleMeasurement(closed[i]!, kpi.key);
      if (measurement && measurement.value !== null) {
        lastValue = measurement.value;
        lastSource = measurement.source;
        break;
      }
      if (measurement && lastSource === undefined) lastSource = measurement.source;
    }
    const delta = lastValue === null ? null : Number((lastValue - kpi.target).toFixed(6));
    const onTrack = lastValue === null ? null : kpi.direction === "gte" ? lastValue >= kpi.target : lastValue <= kpi.target;
    return {
      key: kpi.key,
      label: kpi.label,
      unit: kpi.unit,
      direction: kpi.direction,
      target: kpi.target,
      lastValue,
      lastSource,
      delta,
      onTrack,
      trend
    };
  });

  const toBriefCycle = (cycle: OperationCycleRecord): OperationBriefCycle => ({
    cycleNumber: cycle.cycleNumber,
    status: cycle.status,
    windowStart: cycle.windowStart,
    windowEnd: cycle.windowEnd,
    measurements: cycle.kpiMeasurements,
    outcomeSummary: capText(cycle.outcomeSummary),
    nextCycleNotes: capText(cycle.nextCycleNotes)
  });

  const links = (dataset.operationDatasetLinks ?? []).filter((link) => link.operationId === operation.id);
  const datasets: OperationBriefDataset[] = links.map((link) => {
    const ds = (dataset.datasets ?? []).find((item) => item.id === link.datasetId);
    const voided = new Set(
      (dataset.datasetIngests ?? []).filter((ingest) => ingest.datasetId === link.datasetId && ingest.voidedAt).map((ingest) => ingest.id)
    );
    const rows = (dataset.datasetRows ?? []).filter((row) => row.datasetId === link.datasetId && !voided.has(row.ingestId));
    const lastObservedAt = rows.reduce<string | undefined>(
      (latest, row) => (!latest || compareIsoInstants(row.observedAt, latest) > 0 ? row.observedAt : latest),
      undefined
    );
    const ingests = (dataset.datasetIngests ?? []).filter((ingest) => ingest.datasetId === link.datasetId);
    const lastIngestAt = ingests.reduce<string | undefined>(
      (latest, ingest) => (!latest || ingest.createdAt > latest ? ingest.createdAt : latest),
      undefined
    );
    return {
      datasetId: link.datasetId,
      slug: ds?.slug ?? link.datasetId,
      name: ds?.name ?? link.datasetId,
      role: link.role,
      rowCount: rows.length,
      lastObservedAt,
      lastIngestAt
    };
  });

  return {
    operationId: operation.id,
    slug: operation.slug,
    name: operation.name,
    objective: operation.objective,
    status: operation.status,
    kpis,
    recentCycles: recentClosed.map(toBriefCycle),
    openCycle: openCycle ? toBriefCycle(openCycle) : undefined,
    datasets,
    playbook: {
      skillSlug: operation.playbookSkillSlug,
      recipeId: operation.recipeId,
      runbookDocumentId: operation.runbookDocumentId
    },
    goalProfileId: operation.goalProfileId,
    scheduleId: operation.scheduleId,
    truncated: closed.length > recentClosed.length
  };
}
