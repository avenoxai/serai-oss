// Bench trace/experiment/latency-span persistence and windowed reads, extracted from
// supabase-store.ts. Pure ctx functions over the shared row builders in row-mappers.
import type { BenchExperimentEventRecord, BenchTraceDecisionKind, BenchTraceRecord } from "../../bench-trace/index.js";
import {
  BENCH_SPAN_HOLD_READ_LIMIT,
  type BenchSpanRetentionScope,
  type BenchSpanRetentionSelector,
  type DurableLifecycleHold
} from "../../data-lifecycle/bench-span-retention.js";
import { LATENCY_USAGE_COUNT_TIMEOUT_MS, type LatencySpanQuery, type LatencySpanRecord } from "../../latency/index.js";
import type { UUID } from "../../types.js";
import type { SupabaseStoreContext } from "../context.js";
import { runBoundedBatches } from "../bounded-batches.js";
import {
  benchTraceLimit,
  buildBenchExperimentEventRow,
  buildBenchLatencySpanRow,
  buildBenchTraceRow,
  chunkArray,
  mapBenchExperimentEventRow,
  mapBenchLatencySpanRow,
  mapBenchTraceRow,
  uniqueBenchRecords
} from "../row-mappers.js";

export async function appendBenchTraces(ctx: SupabaseStoreContext, records: BenchTraceRecord[]): Promise<void> {
  const unique = uniqueBenchRecords(records);
  await runBoundedBatches(chunkArray(unique, 500), async (batch) => {
    const rows = batch.map((record) => buildBenchTraceRow(record, (value) => ctx.resolveAlias(value)));
    ctx.recordStoreWrite("bench_traces", "upsert");
    const { error } = await ctx.client.from("bench_traces").upsert(rows, { onConflict: "id", ignoreDuplicates: true });
    if (error) throw new Error(`bench_traces upsert failed: ${error.message}`);
  });
}

export async function appendBenchExperimentEvents(ctx: SupabaseStoreContext, records: BenchExperimentEventRecord[]): Promise<void> {
  const unique = uniqueBenchRecords(records);
  await runBoundedBatches(chunkArray(unique, 500), async (batch) => {
    const rows = batch.map((record) => buildBenchExperimentEventRow(record, (value) => ctx.resolveAlias(value)));
    ctx.recordStoreWrite("bench_experiment_events", "upsert");
    const { error } = await ctx.client.from("bench_experiment_events").upsert(rows, { onConflict: "id", ignoreDuplicates: true });
    if (error) throw new Error(`bench_experiment_events upsert failed: ${error.message}`);
  });
}

export async function appendBenchLatencySpans(ctx: SupabaseStoreContext, records: LatencySpanRecord[]): Promise<void> {
  const unique = uniqueBenchRecords(records);
  await runBoundedBatches(chunkArray(unique, 500), async (batch) => {
    const rows = batch.map((record) => buildBenchLatencySpanRow(record, (value) => ctx.resolveAlias(value)));
    ctx.recordStoreWrite("bench_latency_spans", "upsert");
    const { error } = await ctx.client.from("bench_latency_spans").upsert(rows, { onConflict: "id", ignoreDuplicates: true });
    if (error) throw new Error(`bench_latency_spans upsert failed: ${error.message}`);
  });
  ctx.dataset.benchLatencySpans = uniqueBenchRecords([...ctx.dataset.benchLatencySpans, ...unique]);
}

/**
 * Count durable raw spans without hydrating them. Production budget decisions coalesce and
 * cache this authority in latency/index.ts; retain exact scope semantics, with a hard request
 * timeout to bound caller waiting. Server cancellation still depends on the transport.
 */
export async function countBenchLatencySpans(
  ctx: SupabaseStoreContext,
  query: { workspaceId: UUID; projectId?: UUID }
): Promise<number> {
  const workspaceId = ctx.resolveAlias(query.workspaceId);
  const projectId = query.projectId ? ctx.resolveAlias(query.projectId) : undefined;
  ctx.recordStoreRead("bench_latency_spans", "select");
  let builder = ctx.client
    .from("bench_latency_spans")
    .select("*", { count: "exact", head: true })
    .eq("workspace_id", workspaceId);
  builder = projectId
    ? builder.eq("project_id", projectId)
    : builder.is("project_id", null);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LATENCY_USAGE_COUNT_TIMEOUT_MS);
  let result;
  try {
    // The store already accepts a request signal and combines it with refresh cancellation;
    // the extracted context interface currently exposes only its first argument.
    const withSignal = ctx.withActiveRefreshAbortSignal as <T>(query: T, requestSignal?: AbortSignal) => T;
    result = await withSignal(builder, controller.signal);
  } finally {
    clearTimeout(timer);
  }
  const { count, error } = result;
  if (error) throw new Error(`bench_latency_spans count failed: ${error.message}`);
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    throw new Error("bench_latency_spans count unavailable: expected a non-negative safe integer");
  }
  return count;
}

export async function listBenchTraces(ctx: SupabaseStoreContext, query: {
  workspaceId: UUID;
  projectId?: UUID;
  sessionRef?: string;
  decisionKind?: BenchTraceDecisionKind;
  since?: string;
  limit?: number;
}): Promise<BenchTraceRecord[]> {
  const limit = benchTraceLimit(query.limit);
  const workspaceId = ctx.resolveAlias(query.workspaceId);
  const projectId = query.projectId ? ctx.resolveAlias(query.projectId) : undefined;
  const rows = await ctx.selectRows("bench_traces", "*", (builder) => {
    let next = builder.eq("workspace_id", workspaceId);
    if (projectId) next = next.eq("project_id", projectId);
    if (query.sessionRef) next = next.eq("session_ref", query.sessionRef);
    if (query.decisionKind) next = next.eq("decision_kind", query.decisionKind);
    if (query.since) next = next.gte("at", query.since);
    return next.order("at", { ascending: true }).order("id", { ascending: true }).limit(limit);
  });
  return rows.map(mapBenchTraceRow);
}

export async function listBenchExperimentEvents(ctx: SupabaseStoreContext, query: {
  workspaceId: UUID;
  scenarioId?: string;
  runId?: string;
  since?: string;
  limit?: number;
}): Promise<BenchExperimentEventRecord[]> {
  const limit = benchTraceLimit(query.limit);
  const workspaceId = ctx.resolveAlias(query.workspaceId);
  const rows = await ctx.selectRows("bench_experiment_events", "*", (builder) => {
    let next = builder.eq("workspace_id", workspaceId);
    if (query.scenarioId) next = next.eq("scenario_id", query.scenarioId);
    // run_id must narrow in SQL: the workspace's event history exceeds the 1000-row
    // benchTraceLimit cap, and an ascending-ordered capped read returns the OLDEST
    // rows — a recent run's cells would never enter the window (live-hit 2026-07-30).
    if (query.runId) next = next.eq("run_id", query.runId);
    if (query.since) next = next.gte("at", query.since);
    return next.order("at", { ascending: true }).order("id", { ascending: true }).limit(limit);
  });
  return rows.map(mapBenchExperimentEventRow);
}

export async function listBenchLatencySpans(ctx: SupabaseStoreContext, query: LatencySpanQuery): Promise<LatencySpanRecord[]> {
  const limit = benchTraceLimit(query.limit);
  const workspaceId = ctx.resolveAlias(query.workspaceId);
  const projectId = query.projectId ? ctx.resolveAlias(query.projectId) : undefined;
  const rows = await ctx.selectRows("bench_latency_spans", "*", (builder) => {
    let next = builder.eq("workspace_id", workspaceId);
    if (projectId) next = next.eq("project_id", projectId);
    if (query.traceId) next = next.eq("trace_id", query.traceId);
    if (query.sessionRef) next = next.eq("session_ref", query.sessionRef);
    if (query.unitKind) next = next.eq("unit_kind", query.unitKind);
    if (query.unitName) next = next.eq("unit_name", query.unitName);
    if (query.since) next = next.gte("at", query.since);
    return next.order("at", { ascending: true }).order("id", { ascending: true }).limit(limit);
  });
  return rows.map(mapBenchLatencySpanRow);
}

// HUBREV-P9 bounded bench-span retention (data-lifecycle/bench-span-retention.ts). The three reads
// and the delete share one filter chain, so the rows the planner counted, the rows the executor
// lists, and the rows the delete can remove are the same set. Only `bench_latency_spans` is ever
// named here.

/**
 * The SQL planner's pin predicate (`plan_bench_telemetry_compaction`), as NULL-safe filters.
 * `metadata` is NOT NULL (default '{}'), so `NOT (metadata @> x)` never evaluates to NULL. The
 * JSON boolean and the string form are both excluded, matching `->> 'pinned' = 'true'`.
 */
const BENCH_SPAN_PIN_CONTAINMENTS = [
  { pinned: true },
  { pinned: "true" },
  { releaseEvidence: true },
  { releaseEvidence: "true" },
  { retentionClass: "release-evidence" }
] as const;

// Supabase filter builders are structurally typed per call site; keep the chain generic, as
// `SupabaseStoreContext.selectRows` does.
function applyBenchSpanRetentionFilters(ctx: SupabaseStoreContext, builder: any, selector: BenchSpanRetentionSelector): any {
  let next = builder
    .lt("at", selector.before)
    .lte("created_at", selector.observedThrough);
  if (selector.scope.workspaceId) {
    next = next.eq("workspace_id", ctx.resolveAlias(selector.scope.workspaceId));
    next = selector.scope.projectId
      ? next.eq("project_id", ctx.resolveAlias(selector.scope.projectId))
      : next.is("project_id", null);
  }
  for (const containment of BENCH_SPAN_PIN_CONTAINMENTS) {
    next = next.not("metadata", "cs", JSON.stringify(containment));
  }
  return next;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * Review F1: the valve's hold authority is the durable ledger, not the hydrated receipt window.
 * `public.active_lifecycle_holds()` (SECURITY DEFINER, service_role only) is the same hold view the
 * frozen SQL compactor already enforces: executed, non-manual `hub_lifecycle_hold_create` receipts
 * that no later executed release discharges and that have not expired, over the WHOLE receipts
 * table. A tenant scope is narrowed on the server to its workspace's workspace-wide holds plus its
 * own project's; the rows come back in the caller's scope ids, since the server filter already
 * proved they belong to it. A read that fills the row bound may have been clipped by `db-max-rows`,
 * so it throws instead of returning a partial list.
 */
export async function listActiveLifecycleHolds(
  ctx: SupabaseStoreContext,
  scope: BenchSpanRetentionScope
): Promise<DurableLifecycleHold[]> {
  ctx.recordStoreRead("active_lifecycle_holds", "rpc");
  let builder: any = ctx.client.rpc("active_lifecycle_holds");
  if (scope.workspaceId) {
    builder = builder.eq("workspace_id", ctx.resolveAlias(scope.workspaceId));
    builder = scope.projectId
      ? builder.or(`project_id.is.null,project_id.eq.${ctx.resolveAlias(scope.projectId)}`)
      : builder.is("project_id", null);
  }
  const { data, error } = await builder.order("hold_id", { ascending: true }).limit(BENCH_SPAN_HOLD_READ_LIMIT);
  if (error) throw new Error(`active lifecycle hold read failed: ${error.message}`);
  if (!Array.isArray(data)) throw new Error("active lifecycle hold read failed: expected a row list");
  if (data.length >= BENCH_SPAN_HOLD_READ_LIMIT) {
    throw new Error(
      `active lifecycle hold read may be truncated: it reached its ${BENCH_SPAN_HOLD_READ_LIMIT}-row bound`
    );
  }
  return (data as Array<Record<string, unknown>>).map((row) => {
    const holdId = optionalText(row.hold_id);
    const rowWorkspaceId = optionalText(row.workspace_id);
    if (!holdId || !rowWorkspaceId) throw new Error("active lifecycle hold read failed: a row has no hold or workspace id");
    const rowProjectId = optionalText(row.project_id);
    const workspaceId = scope.workspaceId ?? rowWorkspaceId;
    const projectId = scope.workspaceId ? (rowProjectId ? scope.projectId : undefined) : rowProjectId;
    const registryId = optionalText(row.registry_id);
    const candidateId = optionalText(row.candidate_id);
    const artifactPattern = optionalText(row.artifact_pattern);
    const createdAt = optionalText(row.created_at);
    const expiresAt = optionalText(row.expires_at);
    return {
      id: holdId,
      workspaceId,
      ...(projectId ? { projectId } : {}),
      ...(registryId ? { registryId } : {}),
      ...(candidateId ? { candidateId } : {}),
      ...(artifactPattern ? { artifactPattern } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(expiresAt ? { expiresAt } : {})
    };
  });
}

export async function countExpiredBenchLatencySpans(
  ctx: SupabaseStoreContext,
  selector: BenchSpanRetentionSelector
): Promise<number> {
  ctx.recordStoreRead("bench_latency_spans", "select");
  // A report, not a gate: `estimated` is exact below the server row cap and the planner estimate
  // above it, so the whole-backlog count never becomes a full heap scan behind the 8 s timeout.
  let builder = applyBenchSpanRetentionFilters(
    ctx,
    ctx.client.from("bench_latency_spans").select("id", { count: "estimated", head: true }),
    selector
  );
  if (selector.excludeIds?.length) builder = builder.notIn("id", [...selector.excludeIds]);
  const { count, error } = await builder;
  if (error) throw new Error(`bench_latency_spans retention count failed: ${error.message}`);
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    throw new Error("bench_latency_spans retention count unavailable: expected a non-negative safe integer");
  }
  return count;
}

export async function listExpiredBenchLatencySpanIds(
  ctx: SupabaseStoreContext,
  selector: BenchSpanRetentionSelector & { limit: number }
): Promise<UUID[]> {
  ctx.recordStoreRead("bench_latency_spans", "select");
  let builder = applyBenchSpanRetentionFilters(
    ctx,
    ctx.client.from("bench_latency_spans").select("id"),
    selector
  );
  if (selector.excludeIds?.length) builder = builder.notIn("id", [...selector.excludeIds]);
  // Oldest first, walking `bench_latency_spans_workspace_at_idx (workspace_id, at desc)` backward.
  // A global scope has no workspace equality, so it orders by workspace_id descending first: the
  // same backward index scan, instead of a full-table sort on every batch.
  builder = selector.scope.workspaceId
    ? builder.order("at", { ascending: true }).order("id", { ascending: true })
    : builder.order("workspace_id", { ascending: false }).order("at", { ascending: true }).order("id", { ascending: true });
  const { data, error } = await builder.limit(selector.limit);
  if (error) throw new Error(`bench_latency_spans retention list failed: ${error.message}`);
  return ((data ?? []) as Array<{ id: unknown }>).map((row) => String(row.id));
}

export async function deleteExpiredBenchLatencySpans(
  ctx: SupabaseStoreContext,
  selector: BenchSpanRetentionSelector & { ids: readonly UUID[] }
): Promise<number> {
  if (!selector.ids.length) return 0;
  ctx.recordStoreWrite("bench_latency_spans", "delete");
  // The id list bounds the statement; the re-asserted selector makes a row that was pinned (or
  // whose scope moved) after the list survive the delete. Returning the deleted ids (at most one
  // batch) makes the count exact and keeps the hydrated window honest.
  const builder = applyBenchSpanRetentionFilters(
    ctx,
    ctx.client.from("bench_latency_spans").delete().in("id", [...selector.ids]),
    selector
  );
  const { data, error } = await builder.select("id");
  if (error) throw new Error(`bench_latency_spans retention delete failed: ${error.message}`);
  const deleted = new Set(((data ?? []) as Array<{ id: unknown }>).map((row) => String(row.id)));
  if (deleted.size > 0) {
    ctx.dataset.benchLatencySpans = ctx.dataset.benchLatencySpans.filter((span) => !deleted.has(span.id));
  }
  return deleted.size;
}
