import type { SupabaseStoreContext } from "../context.js";
import {
  deterministicUuid,
  getRowNumber,
  getRowObject,
  getRowString,
  isUuid,
  rowScope,
  scopedRow,
  type DbRecord,
  type ScopeRefs
} from "../row-mappers.js";
import type {
  OperationCycleRecord,
  OperationDatasetLink,
  OperationKpi,
  OperationKpiMeasurement,
  OperationRecord
} from "../../types.js";

function scopeCols(refs: ScopeRefs, resource: { scope: OperationRecord["scope"] }): DbRecord {
  return { workspace_id: refs.workspaceId, project_id: refs.projectId ?? null, scope: resource.scope };
}

function durableId(prefix: string, id: string): string {
  return isUuid(id) ? id : deterministicUuid(`${prefix}:${id}`);
}

// A reference FK is set only when it resolves to a real durable uuid; otherwise null (the FK columns
// are all `on delete set null`, so a dangling reference is a no-op rather than an error).
function optionalRef(ctx: SupabaseStoreContext, id: string | undefined): string | null {
  if (!id) return null;
  const resolved = ctx.resolveAlias(id);
  return isUuid(resolved) ? resolved : null;
}

function optionalReceiptId(ctx: SupabaseStoreContext, id: string | undefined): string | null {
  if (!id) return null;
  return ctx.resolvePersistedReceiptId(id) ?? (isUuid(id) ? id : null);
}

// ------------------------------------------------------------------------------------------------
// operations
// ------------------------------------------------------------------------------------------------

export function appendOperation(ctx: SupabaseStoreContext, record: OperationRecord): OperationRecord {
  const index = ctx.dataset.operations.findIndex((item) => item.id === record.id);
  if (index >= 0) ctx.dataset.operations[index] = record;
  else ctx.dataset.operations.push(record);
  ctx.enqueue(() => persistOperation(ctx, record));
  return record;
}

export async function persistOperation(ctx: SupabaseStoreContext, record: OperationRecord) {
  const refs = await ctx.resolveScope(record.workspaceId, record.projectId);
  await ctx.upsert("operations", {
    id: durableId("operation", record.id),
    ...scopedRow(refs, record),
    owner_id: isUuid(record.ownerId) ? record.ownerId : refs.ownerId,
    name: record.name,
    slug: record.slug,
    objective: record.objective,
    status: record.status,
    kpis: record.kpis,
    goal_profile_id: optionalRef(ctx, record.goalProfileId),
    recipe_id: optionalRef(ctx, record.recipeId),
    playbook_skill_slug: record.playbookSkillSlug ?? null,
    runbook_document_id: optionalRef(ctx, record.runbookDocumentId),
    schedule_id: record.scheduleId ? ctx.durableWorkflowScheduleId(record.scheduleId) : null,
    source_receipt_id: optionalReceiptId(ctx, record.sourceReceiptId),
    metadata: record.metadata ?? {},
    created_at: record.createdAt,
    updated_at: record.updatedAt
  });
}

export function mapOperationRow(row: DbRecord): OperationRecord {
  return {
    ...rowScope(row),
    id: String(row.id),
    ownerId: String(row.owner_id),
    name: String(row.name),
    slug: String(row.slug),
    objective: getRowString(row, "objective") ?? "",
    status: String(row.status) as OperationRecord["status"],
    kpis: Array.isArray(row.kpis) ? (row.kpis as OperationKpi[]) : [],
    goalProfileId: getRowString(row, "goal_profile_id"),
    recipeId: getRowString(row, "recipe_id"),
    playbookSkillSlug: getRowString(row, "playbook_skill_slug"),
    runbookDocumentId: getRowString(row, "runbook_document_id"),
    scheduleId: getRowString(row, "schedule_id"),
    sourceReceiptId: getRowString(row, "source_receipt_id"),
    metadata: getRowObject(row, "metadata"),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

// ------------------------------------------------------------------------------------------------
// operation_dataset_links
// ------------------------------------------------------------------------------------------------

export function appendOperationDatasetLink(ctx: SupabaseStoreContext, link: OperationDatasetLink): OperationDatasetLink {
  const index = ctx.dataset.operationDatasetLinks.findIndex((item) => item.id === link.id);
  if (index >= 0) ctx.dataset.operationDatasetLinks[index] = link;
  else ctx.dataset.operationDatasetLinks.push(link);
  ctx.enqueue(() => persistOperationDatasetLink(ctx, link));
  return link;
}

export async function persistOperationDatasetLink(ctx: SupabaseStoreContext, link: OperationDatasetLink) {
  const refs = await ctx.resolveScope(link.workspaceId, link.projectId);
  await ctx.upsert("operation_dataset_links", {
    id: durableId("operation-dataset-link", link.id),
    ...scopeCols(refs, link),
    operation_id: durableId("operation", link.operationId),
    dataset_id: durableId("dataset", link.datasetId),
    role: link.role,
    created_at: link.createdAt
  });
}

export function mapOperationDatasetLinkRow(row: DbRecord): OperationDatasetLink {
  return {
    ...rowScope(row),
    id: String(row.id),
    operationId: String(row.operation_id),
    datasetId: String(row.dataset_id),
    role: String(row.role) as OperationDatasetLink["role"],
    createdAt: String(row.created_at)
  };
}

// ------------------------------------------------------------------------------------------------
// operation_cycles
// ------------------------------------------------------------------------------------------------

export function appendOperationCycle(ctx: SupabaseStoreContext, cycle: OperationCycleRecord): OperationCycleRecord {
  const index = ctx.dataset.operationCycles.findIndex((item) => item.id === cycle.id);
  if (index >= 0) ctx.dataset.operationCycles[index] = cycle;
  else ctx.dataset.operationCycles.push(cycle);
  ctx.enqueue(() => persistOperationCycle(ctx, cycle));
  return cycle;
}

export async function persistOperationCycle(ctx: SupabaseStoreContext, cycle: OperationCycleRecord) {
  const refs = await ctx.resolveScope(cycle.workspaceId, cycle.projectId);
  const actorId = (await ctx.resolveOptionalActorId({ workspaceId: cycle.workspaceId, projectId: cycle.projectId, actorId: cycle.actorId }))
    ?? (isUuid(cycle.actorId) ? cycle.actorId : refs.ownerId);
  await ctx.upsert("operation_cycles", {
    id: durableId("operation-cycle", cycle.id),
    ...scopeCols(refs, cycle),
    operation_id: durableId("operation", cycle.operationId),
    cycle_number: cycle.cycleNumber,
    status: cycle.status,
    opened_at: cycle.openedAt,
    closed_at: cycle.closedAt ?? null,
    window_start: cycle.windowStart,
    window_end: cycle.windowEnd,
    run_id: optionalRef(ctx, cycle.runId),
    task_id: cycle.taskId ? ctx.durableWorkflowTaskId(cycle.taskId) : null,
    actor_id: actorId,
    kpi_measurements: cycle.kpiMeasurements,
    outcome_summary: cycle.outcomeSummary ?? null,
    next_cycle_notes: cycle.nextCycleNotes ?? null,
    receipt_id: optionalReceiptId(ctx, cycle.receiptId),
    metadata: cycle.metadata ?? {},
    created_at: cycle.createdAt,
    updated_at: cycle.updatedAt
  });
}

export function mapOperationCycleRow(row: DbRecord): OperationCycleRecord {
  return {
    ...rowScope(row),
    id: String(row.id),
    operationId: String(row.operation_id),
    cycleNumber: getRowNumber(row, "cycle_number"),
    status: String(row.status) as OperationCycleRecord["status"],
    openedAt: String(row.opened_at),
    closedAt: getRowString(row, "closed_at"),
    windowStart: String(row.window_start),
    windowEnd: String(row.window_end),
    runId: getRowString(row, "run_id"),
    taskId: getRowString(row, "task_id"),
    actorId: String(row.actor_id),
    kpiMeasurements: getRowObject(row, "kpi_measurements") as Record<string, OperationKpiMeasurement>,
    outcomeSummary: getRowString(row, "outcome_summary"),
    nextCycleNotes: getRowString(row, "next_cycle_notes"),
    receiptId: getRowString(row, "receipt_id"),
    metadata: getRowObject(row, "metadata"),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}
