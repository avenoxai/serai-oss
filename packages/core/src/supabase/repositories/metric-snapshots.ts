import type { LedgerWindowCountQuery, LedgerWindowCounts, MetricSnapshot } from "../../metric-snapshots.js";
import type { SupabaseStoreContext } from "../context.js";
import {
  deterministicUuid,
  getRowObject,
  getRowString,
  isUuid,
  type DbRecord
} from "../row-mappers.js";

export function appendMetricSnapshot(ctx: SupabaseStoreContext, record: MetricSnapshot): MetricSnapshot {
  ctx.dataset.metricSnapshots ??= [];
  const index = ctx.dataset.metricSnapshots.findIndex((item) => item.id === record.id);
  if (index >= 0) {
    const existing = ctx.dataset.metricSnapshots[index]!;
    if (JSON.stringify(existing) !== JSON.stringify(record)) {
      throw new Error(`Metric snapshot ${record.id} already exists and cannot be mutated.`);
    }
    return existing;
  }
  ctx.dataset.metricSnapshots.push(record);
  ctx.enqueue(() => persistMetricSnapshot(ctx, record));
  return record;
}

export async function persistMetricSnapshot(ctx: SupabaseStoreContext, record: MetricSnapshot): Promise<void> {
  const refs = await ctx.resolveScope(record.workspaceId, record.projectId);
  const row = {
    id: isUuid(record.id) ? record.id : deterministicUuid(`metric-snapshot:${record.id}`),
    workspace_id: refs.workspaceId,
    project_id: refs.projectId ?? null,
    metric_key: record.metricKey,
    dims: record.dims,
    value: record.value,
    window: record.window,
    code_version: record.codeVersion ?? null,
    tuning_version: record.tuningVersion ?? null,
    run_ref: record.runRef ?? null,
    source: record.source,
    recorded_at: record.recordedAt
  };
  ctx.recordStoreWrite("metric_snapshots", "insert");
  const { error } = await ctx.client.from("metric_snapshots").insert(row);
  if (error) throw new Error(`metric_snapshots insert failed: ${error.message}`);
}

/**
 * Authoritative COUNT(*) of the two ledger families that feed hub-adoption, scoped and bounded to
 * [since, until]. Cheap head-count (no rows transferred). Windows on the SAME columns the runtime
 * hydration uses — hook_events.created_at and tool_call_receipts.started_at (there is no
 * created_at on receipts) — so the number is directly comparable to the locally hydrated count.
 * Scope mirrors the baseline SQL: workspace match, plus global (project_id is null) rows when a
 * project scope is given. Detects a lagging local cache before a metric freeze bakes in a wrong ratio.
 */
export async function countLedgerWindow(ctx: SupabaseStoreContext, query: LedgerWindowCountQuery): Promise<LedgerWindowCounts> {
  const workspaceId = ctx.resolveAlias(query.workspaceId);
  const projectId = query.projectId ? ctx.resolveAlias(query.projectId) : undefined;
  const until = query.until ?? new Date().toISOString();

  const countTable = async (table: string, timeColumn: string): Promise<number> => {
    ctx.recordStoreRead(table, "select");
    let builder = ctx.client
      .from(table)
      .select("*", { count: "exact", head: true })
      .eq("workspace_id", workspaceId)
      .gte(timeColumn, query.since)
      .lte(timeColumn, until);
    if (projectId) builder = builder.or(`project_id.is.null,project_id.eq.${projectId}`);
    const { count, error } = await ctx.withActiveRefreshAbortSignal(builder, query.signal);
    if (error) throw new Error(`${table} count failed: ${error.message}`);
    return count ?? 0;
  };

  const [hookEvents, toolCallReceipts] = await Promise.all([
    countTable("hook_events", "created_at"),
    countTable("tool_call_receipts", "started_at")
  ]);
  return { hookEvents, toolCallReceipts };
}

export function mapMetricSnapshotRow(row: DbRecord): MetricSnapshot {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: getRowString(row, "project_id"),
    metricKey: String(row.metric_key),
    dims: getRowObject(row, "dims") as MetricSnapshot["dims"],
    value: Number(row.value),
    window: String(row.window),
    codeVersion: getRowString(row, "code_version"),
    tuningVersion: getRowString(row, "tuning_version"),
    runRef: getRowString(row, "run_ref"),
    source: String(row.source) as MetricSnapshot["source"],
    recordedAt: String(row.recorded_at)
  };
}
