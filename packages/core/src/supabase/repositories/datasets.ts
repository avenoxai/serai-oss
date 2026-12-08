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
  DatasetIngestRecord,
  DatasetRecord,
  DatasetRowRecord,
  DatasetRowSchema
} from "../../types.js";

// dataset_rows / dataset_ingests carry the scope columns but NOT owner_id — build them without it.
function scopeCols(refs: ScopeRefs, resource: { scope: DatasetRecord["scope"] }): DbRecord {
  return { workspace_id: refs.workspaceId, project_id: refs.projectId ?? null, scope: resource.scope };
}

function durableId(prefix: string, id: string): string {
  return isUuid(id) ? id : deterministicUuid(`${prefix}:${id}`);
}

function optionalReceiptId(ctx: SupabaseStoreContext, id: string | undefined): string | null {
  if (!id) return null;
  return ctx.resolvePersistedReceiptId(id) ?? (isUuid(id) ? id : null);
}

// ------------------------------------------------------------------------------------------------
// datasets
// ------------------------------------------------------------------------------------------------

export function appendDataset(ctx: SupabaseStoreContext, record: DatasetRecord): DatasetRecord {
  const index = ctx.dataset.datasets.findIndex((item) => item.id === record.id);
  if (index >= 0) ctx.dataset.datasets[index] = record;
  else ctx.dataset.datasets.push(record);
  ctx.enqueue(() => persistDataset(ctx, record));
  return record;
}

export async function persistDataset(ctx: SupabaseStoreContext, record: DatasetRecord) {
  const refs = await ctx.resolveScope(record.workspaceId, record.projectId);
  await ctx.upsert("datasets", {
    id: durableId("dataset", record.id),
    ...scopedRow(refs, record),
    owner_id: isUuid(record.ownerId) ? record.ownerId : refs.ownerId,
    name: record.name,
    slug: record.slug,
    description: record.description,
    status: record.status,
    row_schema: record.rowSchema,
    dims: record.dims,
    source_receipt_id: optionalReceiptId(ctx, record.sourceReceiptId),
    metadata: record.metadata ?? {},
    created_at: record.createdAt,
    updated_at: record.updatedAt
  });
}

export function mapDatasetRow(row: DbRecord): DatasetRecord {
  return {
    ...rowScope(row),
    id: String(row.id),
    ownerId: String(row.owner_id),
    name: String(row.name),
    slug: String(row.slug),
    description: getRowString(row, "description") ?? "",
    status: String(row.status) as DatasetRecord["status"],
    rowSchema: getRowObject(row, "row_schema") as unknown as DatasetRowSchema,
    dims: Array.isArray(row.dims) ? (row.dims as string[]) : [],
    sourceReceiptId: getRowString(row, "source_receipt_id"),
    metadata: getRowObject(row, "metadata"),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

// ------------------------------------------------------------------------------------------------
// dataset_ingests
// ------------------------------------------------------------------------------------------------

export function appendDatasetIngest(ctx: SupabaseStoreContext, record: DatasetIngestRecord): DatasetIngestRecord {
  const index = ctx.dataset.datasetIngests.findIndex((item) => item.id === record.id);
  if (index >= 0) ctx.dataset.datasetIngests[index] = record;
  else ctx.dataset.datasetIngests.push(record);
  ctx.enqueue(() => persistDatasetIngest(ctx, record));
  return record;
}

export async function persistDatasetIngest(ctx: SupabaseStoreContext, record: DatasetIngestRecord) {
  const refs = await ctx.resolveScope(record.workspaceId, record.projectId);
  const actorId = (await ctx.resolveOptionalActorId({ workspaceId: record.workspaceId, projectId: record.projectId, actorId: record.actorId }))
    ?? (isUuid(record.actorId) ? record.actorId : refs.ownerId);
  await ctx.upsert("dataset_ingests", {
    id: durableId("dataset-ingest", record.id),
    ...scopeCols(refs, record),
    dataset_id: durableId("dataset", record.datasetId),
    status: record.status,
    row_count: record.rowCount,
    idempotency_key: record.idempotencyKey ?? null,
    source_receipt_id: optionalReceiptId(ctx, record.sourceReceiptId),
    receipt_id: optionalReceiptId(ctx, record.receiptId),
    voided_at: record.voidedAt ?? null,
    voided_receipt_id: optionalReceiptId(ctx, record.voidedReceiptId),
    actor_id: actorId,
    metadata: record.metadata ?? {},
    created_at: record.createdAt
  });
}

export function mapDatasetIngestRow(row: DbRecord): DatasetIngestRecord {
  return {
    ...rowScope(row),
    id: String(row.id),
    datasetId: String(row.dataset_id),
    status: (getRowString(row, "status") ?? "succeeded") as DatasetIngestRecord["status"],
    rowCount: getRowNumber(row, "row_count"),
    idempotencyKey: getRowString(row, "idempotency_key"),
    sourceReceiptId: getRowString(row, "source_receipt_id"),
    receiptId: getRowString(row, "receipt_id"),
    voidedAt: getRowString(row, "voided_at"),
    voidedReceiptId: getRowString(row, "voided_receipt_id"),
    actorId: String(row.actor_id),
    metadata: getRowObject(row, "metadata"),
    createdAt: String(row.created_at)
  };
}

// ------------------------------------------------------------------------------------------------
// dataset_rows
// ------------------------------------------------------------------------------------------------

export function appendDatasetRow(ctx: SupabaseStoreContext, record: DatasetRowRecord): DatasetRowRecord {
  const index = ctx.dataset.datasetRows.findIndex((item) => item.id === record.id);
  if (index >= 0) ctx.dataset.datasetRows[index] = record;
  else ctx.dataset.datasetRows.push(record);
  ctx.enqueue(() => persistDatasetRow(ctx, record));
  return record;
}

export async function persistDatasetRow(ctx: SupabaseStoreContext, record: DatasetRowRecord) {
  const refs = await ctx.resolveScope(record.workspaceId, record.projectId);
  await ctx.upsert("dataset_rows", {
    id: durableId("dataset-row", record.id),
    ...scopeCols(refs, record),
    dataset_id: durableId("dataset", record.datasetId),
    ingest_id: durableId("dataset-ingest", record.ingestId),
    observed_at: record.observedAt,
    dims: record.dims,
    values: record.values,
    created_at: record.createdAt
  });
}

export function mapDatasetRowRow(row: DbRecord): DatasetRowRecord {
  return {
    ...rowScope(row),
    id: String(row.id),
    datasetId: String(row.dataset_id),
    ingestId: String(row.ingest_id),
    observedAt: String(row.observed_at),
    dims: getRowObject(row, "dims") as Record<string, string>,
    values: getRowObject(row, "values") as DatasetRowRecord["values"],
    createdAt: String(row.created_at)
  };
}
