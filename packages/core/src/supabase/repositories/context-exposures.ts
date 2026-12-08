import {
  appendContextExposuresToDataset,
  patchContextExposuresInDataset,
  preferredContextExposureRecord,
  type ContextExposurePatch,
  type ContextExposureRecord
} from "../../context/exposure.js";
import type { SupabaseStoreContext } from "../context.js";
import {
  detectSchemaCapabilities,
  shouldAttemptSchemaCapability,
  schemaCapabilityState,
  type SchemaCapabilityName
} from "../schema-capabilities.js";
import {
  deterministicUuid,
  getRowString,
  isUuid,
  type DbRecord
} from "../row-mappers.js";

// Code can run before the operator applies 20260921000200. Offer-time inserts must omit
// used_at; citation-use writes fall back without losing rendered/outcome evidence.
const USED_AT_CAPABILITY = "context_exposures.used_at" satisfies SchemaCapabilityName;

async function withUsedAtCapability(write: () => Promise<void>, capabilityScope: object): Promise<void> {
  const before = schemaCapabilityState(USED_AT_CAPABILITY, capabilityScope);
  try {
    await detectSchemaCapabilities([USED_AT_CAPABILITY], write, capabilityScope);
  } finally {
    if (before !== "absent" && schemaCapabilityState(USED_AT_CAPABILITY, capabilityScope) === "absent") {
      console.warn(
        "[serai] context_exposures.used_at is absent; citation-use timestamps cannot be persisted until"
        + " 20260921000200_context_exposure_citation_use.sql is applied and the process restarts."
        + " Delivery and outcome writes continue."
      );
    }
  }
}

function durableId(prefix: string, value: string): string {
  return isUuid(value) ? value : deterministicUuid(`${prefix}:${value}`);
}

async function contextExposureRow(
  ctx: SupabaseStoreContext,
  record: ContextExposureRecord
): Promise<Record<string, unknown>> {
  const refs = await ctx.resolveScope(record.workspaceId, record.projectId);
  const durableReceiptId = record.retrievalReceiptId
    ? durableId("retrieval-receipt", record.retrievalReceiptId)
    : null;
  // Receipt-bearing rows derive their id from the resolved natural key so every producer that
  // emits the same (workspace, receipt, item) — across batches, contexts, and processes — converges
  // on one row and the upsert merges instead of violating context_exposures_receipt_item_unique_idx.
  const rowId = durableReceiptId
    ? deterministicUuid(
        `context-exposure-nk:${refs.workspaceId}:${durableReceiptId}:${record.itemRef.sourceKind}:${record.itemRef.sourceId}`
      )
    : durableId("context-exposure", record.id);
  return {
    id: rowId,
    workspace_id: refs.workspaceId,
    project_id: refs.projectId ?? null,
    scope: refs.projectId ? "project" : "global",
    session_id: record.sessionId ? durableId("session", record.sessionId) : null,
    retrieval_receipt_id: durableReceiptId,
    source_kind: record.itemRef.sourceKind,
    source_id: record.itemRef.sourceId,
    rank: record.rank,
    score: record.score,
    selected: record.selected,
    rendered: record.rendered,
    drop_reason: record.dropReason ?? null,
    ...(record.usedAt && shouldAttemptSchemaCapability(USED_AT_CAPABILITY, ctx.client) ? { used_at: record.usedAt } : {}),
    outcome: record.outcome ?? null,
    recorded_at: record.recordedAt,
    created_at: record.recordedAt
  };
}

function persistedReceiptItemKey(row: Record<string, unknown>): string | undefined {
  if (row.retrieval_receipt_id === null) return undefined;
  return JSON.stringify([
    row.workspace_id,
    row.retrieval_receipt_id,
    row.source_kind,
    row.source_id
  ]);
}

function deduplicatePersistedRows(
  entries: readonly { record: ContextExposureRecord; row: Record<string, unknown> }[]
): Array<Record<string, unknown>> {
  const deduplicated: Array<{ record: ContextExposureRecord; row: Record<string, unknown> }> = [];
  const indexByNaturalKey = new Map<string, number>();
  for (const entry of entries) {
    const key = persistedReceiptItemKey(entry.row);
    if (key === undefined) {
      deduplicated.push(entry);
      continue;
    }
    const existingIndex = indexByNaturalKey.get(key);
    if (existingIndex === undefined) {
      indexByNaturalKey.set(key, deduplicated.length);
      deduplicated.push(entry);
      continue;
    }
    const existing = deduplicated[existingIndex]!;
    if (preferredContextExposureRecord(existing.record, entry.record) === entry.record) {
      deduplicated[existingIndex] = entry;
    }
  }
  return deduplicated.map((entry) => entry.row);
}

export function appendContextExposures(
  ctx: SupabaseStoreContext,
  records: readonly ContextExposureRecord[]
): ContextExposureRecord[] {
  ctx.dataset.contextExposures ??= [];
  const newIds = new Set(records
    .filter((record) => !ctx.dataset.contextExposures.some((candidate) => candidate.id === record.id))
    .map((record) => record.id));
  const saved = appendContextExposuresToDataset(ctx.dataset, records);
  const inserted = saved.filter((record) => newIds.has(record.id));
  if (inserted.length > 0) ctx.enqueue(() => persistContextExposureBatch(ctx, inserted));
  return saved;
}

export function patchContextExposures(
  ctx: SupabaseStoreContext,
  patch: ContextExposurePatch
): ContextExposureRecord[] {
  ctx.dataset.contextExposures ??= [];
  const before = new Map(ctx.dataset.contextExposures.map((record) => [record.id, JSON.stringify(record)]));
  const saved = patchContextExposuresInDataset(ctx.dataset, patch);
  const changed = saved.filter((record) => before.get(record.id) !== JSON.stringify(record));
  if (changed.length > 0) ctx.enqueue(() => persistContextExposurePatchBatch(ctx, changed));
  return saved;
}

export async function persistContextExposureBatch(
  ctx: SupabaseStoreContext,
  records: readonly ContextExposureRecord[]
): Promise<void> {
  if (records.length === 0) return;
  await withUsedAtCapability(async () => {
    const entries = await Promise.all(records.map(async (record) => ({
      record,
      row: await contextExposureRow(ctx, record)
    })));
    const rows = deduplicatePersistedRows(entries);
    // Ordinary offers all omit used_at. Imported records may mix used and unused rows:
    // split those shapes so every PostgREST bulk payload has uniform keys without adding nulls.
    for (const hasUsedAt of [false, true]) {
      const batch = rows.filter((row) => ("used_at" in row) === hasUsedAt);
      if (batch.length === 0) continue;
      ctx.recordStoreWrite("context_exposures", "upsert");
      const { error } = await ctx.client
        .from("context_exposures")
        // Deterministic ids converge on the first writer without rewriting decision evidence.
        .upsert(batch, { onConflict: "id", ignoreDuplicates: true });
      if (error) throw new Error(`context_exposures batch upsert failed: ${error.message}`);
    }
  }, ctx.client);
}

export async function persistContextExposurePatchBatch(
  ctx: SupabaseStoreContext,
  records: readonly ContextExposureRecord[]
): Promise<void> {
  if (records.length === 0) return;
  await withUsedAtCapability(async () => {
    await persistContextExposurePatchRows(ctx, records);
  }, ctx.client);
}

async function persistContextExposurePatchRows(
  ctx: SupabaseStoreContext,
  records: readonly ContextExposureRecord[]
): Promise<void> {
  const rows = await Promise.all(records.map((record) => contextExposureRow(ctx, record)));
  ctx.recordStoreWrite("context_exposures", "update");
  for (const row of rows) {
    // The migration permits only monotonic rendered/used_at/outcome changes. Never resend
    // immutable decision columns through an upsert: another process may have won the natural-key
    // insert. `used_at` is first-write-wins in the database too, so resending an already-stamped
    // value is a no-op rather than a rewrite. Omitted use markers must stay omitted here too.
    const monotonicPatch = {
      ...(row.rendered === true ? { rendered: true } : {}),
      ...(row.used_at ? { used_at: row.used_at } : {}),
      ...(row.outcome !== null ? { outcome: row.outcome } : {})
    };
    if (Object.keys(monotonicPatch).length === 0) continue;
    let query = ctx.client
      .from("context_exposures")
      .update(monotonicPatch);
    // Rows written before deterministic receipt-item ids shipped retain their original primary
    // key forever. Target the immutable natural key so those rows keep accepting monotonic
    // delivery/outcome evidence; id-only updates silently matched zero rows in PostgREST.
    query = row.retrieval_receipt_id !== null
      ? query
          .eq("workspace_id", row.workspace_id)
          .eq("retrieval_receipt_id", row.retrieval_receipt_id)
          .eq("source_kind", row.source_kind)
          .eq("source_id", row.source_id)
      : query.eq("id", row.id);
    const { data, error } = await query.select("id");
    if (error) throw new Error(`context_exposures patch update failed: ${error.message}`);
    if (!Array.isArray(data) || data.length !== 1) {
      throw new Error(`context_exposures patch update affected ${Array.isArray(data) ? data.length : "an unknown number of"} rows; expected exactly 1`);
    }
  }
}

export function mapContextExposureRow(row: DbRecord): ContextExposureRecord {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: getRowString(row, "project_id"),
    sessionId: getRowString(row, "session_id"),
    retrievalReceiptId: getRowString(row, "retrieval_receipt_id"),
    itemRef: {
      sourceKind: String(row.source_kind),
      sourceId: String(row.source_id)
    },
    rank: Number(row.rank),
    score: Number(row.score),
    selected: Boolean(row.selected),
    rendered: Boolean(row.rendered),
    dropReason: getRowString(row, "drop_reason"),
    // Absent before the used_at migration applies; the read path must tolerate NULL/missing.
    usedAt: getRowString(row, "used_at"),
    outcome: getRowString(row, "outcome") as ContextExposureRecord["outcome"],
    recordedAt: String(row.recorded_at)
  };
}
