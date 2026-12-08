// Worklog entries: the append-only decision/milestone/direction ledger rows.
import type { SupabaseStoreContext } from "../context.js";
import {
  deterministicUuid,
  getRowObject,
  getRowString,
  isUuid,
  rowScope,
  scopedRow,
  type DbRecord
} from "../row-mappers.js";
import type { WorklogEntry, WorklogEntryRefs } from "../../types.js";

export function appendWorklogEntry(ctx: SupabaseStoreContext, record: WorklogEntry): WorklogEntry {
  ctx.dataset.worklogEntries ??= [];
  const index = ctx.dataset.worklogEntries.findIndex((item) => item.id === record.id);
  if (index >= 0) {
    const existing = ctx.dataset.worklogEntries[index]!;
    if (JSON.stringify(existing) !== JSON.stringify(record)) {
      throw new Error(`Worklog entry ${record.id} already exists and cannot be mutated.`);
    }
    return existing;
  }
  ctx.dataset.worklogEntries.push(record);
  ctx.enqueue(() => persistWorklogEntry(ctx, record));
  return record;
}

export async function persistWorklogEntry(ctx: SupabaseStoreContext, record: WorklogEntry) {
  const refs = await ctx.resolveActorRefs({
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    actorId: record.actorId
  });
  const row = {
    id: isUuid(record.id) ? record.id : deterministicUuid(`worklog-entry:${record.id}`),
    ...scopedRow(refs, record),
    owner_id: refs.ownerId,
    actor_id: refs.actorId,
    surface: record.surface,
    session_id: record.sessionId ?? null,
    kind: record.kind,
    title: record.title,
    summary: record.summary,
    refs: record.refs ?? {},
    recorded_at: record.recordedAt,
    created_at: record.createdAt
  };
  ctx.recordStoreWrite("worklog_entries", "insert");
  const { error } = await ctx.client.from("worklog_entries").insert(row);
  if (error) throw new Error(`worklog_entries insert failed: ${error.message}`);
}

export function mapWorklogEntryRow(row: DbRecord): WorklogEntry {
  const refs = getRowObject(row, "refs") as WorklogEntryRefs;
  return {
    ...rowScope(row),
    id: String(row.id),
    actorId: String(row.actor_id),
    surface: String(row.surface ?? "cli") as WorklogEntry["surface"],
    sessionId: getRowString(row, "session_id"),
    kind: String(row.kind) as WorklogEntry["kind"],
    title: String(row.title),
    summary: String(row.summary),
    refs: Object.keys(refs).length > 0 ? refs : undefined,
    recordedAt: String(row.recorded_at),
    createdAt: String(row.created_at)
  };
}
