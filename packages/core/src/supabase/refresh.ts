import { SUPABASE_IMPORT_DOMAINS } from "./import-domains.js";
import { selectScopedWindow } from "./scoped-windows.js";
import { selectResourceVersionHeads } from "./version-heads.js";
// Full-workspace hydration for SupabaseHubStore, extracted from supabase-store.ts.
// refreshHubDataset() re-reads every hydrated facet for the resolved scope (subject to the
// per-command facet diet in options.sections) and rebuilds the in-memory HubDataset in place.
// It runs against the SupabaseStoreContext view so the store class stays a thin facade; the
// select/scope/alias primitives and hydration diagnostics remain on the store instance.
import { isDeepStrictEqual } from "node:util";
import { isMissingSchemaError } from "./schema-capabilities.js";
import { schemaV2WritesEnabled } from "../schema-v2.js";
import { getDelegationHydrationCutoff, getSettledTaskHydrationCutoff, markDelegationHydrationCutoff, markSettledTaskHydrationCutoff } from "../capability-outcomes.js";
import { inboundEventDiagnosticReceiptIds } from "../triggers.js";

import {
  replaceAcceptedSkillForgeProjectionMembership,
  skillForgeProjectionLogicalKey
} from "../skill-forge/observation-projection.js";
import { getDatasetHydrationDiagnostics, type HubStoreHydrationFacetName, type RuntimeHydrationDiagnostics, type RuntimeHydrationReadStatus, StoreHydrationError, hubStoreHydrationFacetNames, setDatasetHydrationDiagnostics, setDatasetHydrationFailureDiagnostics, tableFromSelectError } from "../store/hydration.js";
import {
  callerStoreDeadlineOrigin,
  createStoreDeadlineRace,
  registerOwnedStoreDeadlineSignal,
  StoreDeadlineExceededError,
  type StoreDeadlineAbortOrigin
} from "../store/transient-retry.js";
import type { FeatureCheckpoint, HubDataset, ResourceMarkingHorizon, RunEventRecord, SkillForgeObservation, UUID } from "../types.js";
import {
  delegationRecordTerminalCutoff,
  executionControlTerminalCutoff,
  type SupabaseQueryBuilder,
  type SupabaseStoreContext
} from "./context.js";
import {
  type SupabaseRefreshInput,
  type SupabaseRefreshOptions,
  type SupabaseRefreshSectionName,
  contextSourcesReadSection,
  isSectionExplicitlySelected,
  KERNEL_PROJECT_COLUMNS,
  KERNEL_WORKSPACE_COLUMNS,
  normalizeRefreshSections,
  refreshDocumentRowWindow,
  refreshEventWindow,
  refreshMarkingCeiling,
  refreshRowWindow,
  refreshSectionsForSupabaseTable,
  scopeCacheKey,
  shouldRefreshSection,
  withResourceAudienceForGatedSections
} from "./refresh-config.js";
import { mapAgentHeartbeatRow } from "./repositories/agent-heartbeats.js";

import {
  mapRegistrationRow,
  mapSeatEventRow,
  mapSeatProfileRow,
  mapSeatTemplateRow,
  mapSoulEventRow,
  mapSoulProfileRow
} from "./repositories/crew-souls.js";
import { mapDatasetIngestRow, mapDatasetRow, mapDatasetRowRow } from "./repositories/datasets.js";
import { mapDelegationMessageRow, mapDelegationRecordHydrationRow } from "./repositories/delegation.js";
import { mapDocumentChunkRow, mapDocumentIndexJobRow, mapDocumentRevisionRow, mapDocumentRow } from "./repositories/documents.js";
import {
  mapExtensionCatalogRow,
  mapExtensionInstallRow,
  mapProjectToolBindingRow,
  mapSessionExtensionActivationRow,
  mapToolRow
} from "./repositories/extensions.js";
import { mapGoalProfileRow, mapGoalResourceLinkRow } from "./repositories/goals.js";
import { mapHarnessProfileRow } from "./repositories/harness-profiles.js";
import { mapMetricSnapshotRow } from "./repositories/metric-snapshots.js";
import { mapContextExposureRow } from "./repositories/context-exposures.js";
import { mapCompactionArtifactRow, mapToolInvocationOutboxRow } from "./repositories/misc-leaves-2.js";
import { mapHookEventRow } from "./repositories/hook-events.js";
import { mapWorklogEntryRow } from "./repositories/worklog.js";
import { mapOperationCycleRow, mapOperationDatasetLinkRow, mapOperationRow } from "./repositories/operations.js";
import { mapPolicyDecisionEventRow, readPolicyBundleRows, readPolicyRuleRows } from "./repositories/policy.js";
import { ensureReceiptsLoaded, mapReceiptRow } from "./repositories/receipts.js";
import {
  mapAgentTemplateInstallRow,
  mapAgentTemplateRow,
  mapAgentTemplateVersionRow,
  mapRecipeRow,
  mapRecipeRunPlanRow,
  mapRecipeVersionRow
} from "./repositories/recipes.js";
import { mapRunEventRow, mapRunRow } from "./repositories/runs.js";
import { mapHandoffRow } from "./repositories/sharing.js";
import {
  SKILL_FORGE_OBSERVATION_PROJECTION_VIEW,
  SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW,
  mapSkillForgeObservationProjectionRow,
  mapSkillForgeObservationRow,
  mapSkillForgeObservationWindowProjectionRow,
  mapSkillImprovementRow,
  mapForgeActionEventRow,
  mapSkillAttributionEventRow,
  mapSkillRow,
  mapSkillSyncStateRow,
  mapSkillTombstoneRow,
  selectSkillForgeObservationRowsKeyset
} from "./repositories/skills.js";
import { mapVersionRow } from "./repositories/versioning.js";
import { mapWorkflowScheduleRow, mapWorkflowTaskRow } from "./repositories/workflow-tasks.js";
import { mapActorRow } from "./repositories/workspace.js";
import { type DbRecord, getRowArray, getRowString, isUuid, mapAcpCapabilitySnapshotRow, mapAcpSessionRow, mapBenchLatencySpanRow, mapCoachSuppressionRow, mapPolicyBundleRow, mapPolicyRuleRow, mapRetrievalReceiptRow, mapScratchpadNoteRow, mapToolTrustPresetRow, mapWorkspaceSetupStepRow, mapWorkspaceTuningOverrideRow, projectScopedRows, rowScope } from "./row-mappers.js";
import {
  HYDRATE_READ_RETRIES,
  HYDRATE_RETRY_BASE_MS,
  createConcurrencyGate,
  isTransientHydrationError,
  retryTransientRead,
  supabaseHydrateConcurrency
} from "./runtime-config.js";

// executionControl is a coordination snapshot, not the authoritative payload read. Keep every
// field used by liveness, claims, idempotency, fan-out, watch/status, receipts, and persistence.
// workflow_tasks keeps both description and safe_input because this projection also carries
// non-delegation task kinds whose payloads cannot be reconstructed from delegation invariants.
export const WORKFLOW_TASK_HYDRATION_COLUMNS = [
  "id", "workspace_id", "project_id", "scope", "kind", "status", "title",
  "description",
  "run_id", "schedule_id", "recipe_run_plan_id", "delegation_id", "inbound_event_id", "trigger_id",
  "fan_out_group_id", "parent_task_id", "context_snapshot_id", "actor_id", "assigned_actor_id",
  "assigned_surface", "provider_adapter", "target_tool_name", "target_recipe_id", "target_recipe_slug",
  "target_workflow_id", "approval_id", "receipt_id", "result_receipt_id", "idempotency_key", "safe_input",
  "safe_result", "source_receipt_ids", "lane_claims", "version", "claimed_by_actor_id", "claim_token",
  "claim_lease_expires_at", "created_at", "updated_at", "started_at", "completed_at", "cancelled_at",
  "cancel_reason", "error", "metadata"
].join(",");

// These four projections are deliberately symmetric with their row mappers and persistence
// writers. Keep owner_id and any future database-only columns out: write-back reconstructs owner
// identity from scope, and PostgREST upsert leaves omitted durable columns untouched.
export const WORKFLOW_SCHEDULE_HYDRATION_COLUMNS = [
  "id", "workspace_id", "project_id", "scope", "actor_id", "surface", "name", "description",
  "status", "target_kind", "target_recipe_id", "target_recipe_slug", "target_tool_name",
  "target_workflow_id", "target_operation_id", "param_values", "tool_input", "interval_minutes", "timezone", "next_run_at",
  "last_run_at", "last_run_id", "last_task_id", "created_by", "created_at", "updated_at", "version",
  "claimed_by_actor_id", "claim_token", "claim_lease_expires_at", "claim_due_at", "paused_at",
  "archived_at", "receipt_id", "metadata"
].join(",");

export const DELEGATION_MESSAGE_HYDRATION_COLUMNS = [
  "id", "workspace_id", "project_id", "scope", "delegation_id", "task_id", "run_id", "kind",
  "status", "author_actor_id", "author_surface", "author_user_id", "body", "options",
  "proposed_default", "expires_at", "answer", "resolution", "resolved_by_actor_id",
  "resolved_by_user_id", "resolved_surface", "resolved_at", "request_receipt_id",
  "resolution_receipt_id", "safe_body", "created_at", "updated_at", "metadata"
].join(",");

export const SKILL_ATTRIBUTION_EVENT_HYDRATION_COLUMNS = [
  "id", "workspace_id", "project_id", "scope", "skill_id", "event_kind", "evidence_class",
  "source_kind", "polarity", "confidence", "receipt_ids", "session_id", "run_id",
  "context_snapshot_id", "context_render_id", "source_event_id", "source_hash", "metadata",
  "occurred_at", "created_at"
].join(",");

export const BENCH_LATENCY_SPAN_HYDRATION_COLUMNS = [
  "id", "trace_id", "parent_span_id", "at", "workspace_id", "project_id", "actor_id", "surface",
  "session_ref", "request_id", "unit_kind", "unit_name", "start_offset_ms", "duration_ms", "status",
  "sample_rate", "code_version", "metadata"
].join(",");

const DELEGATION_RECORD_HYDRATION_COLUMNS = [
  "id", "workspace_id", "project_id", "scope", "task_id", "run_id", "fan_out_group_id",
  "parent_task_id", "context_snapshot_id", "actor_id", "assigned_actor_id", "assigned_surface",
  "provider_adapter", "target_tool_name", "target_recipe_id", "target_workflow_id", "status", "approval_id",
  "receipt_id", "result_receipt_id", "lane_claims", "created_at", "updated_at", "completed_at", "metadata"
].join(",");

const DIALOGUE_REPLAY_EVENT_READ_CHUNK_SIZE = 200;
const POSTGREST_SERVER_ROW_CAP = 1000;

/**
 * Non-destructive merge for a RUN-SCOPED run_events read.
 *
 * A run-scoped refresh returns one run's bounded sequence suffix, never the
 * workspace window. Assigning it over the facet is not a refresh, it is a
 * delete: every other run's rows vanish, and so do the scoped run's own rows at
 * or below the caller's `sinceSequence` cursor. That contradicts the store's
 * partial-refresh contract (unselected data keeps whatever it already holds)
 * and it destroys the previous repair the moment a second run is repaired in
 * the same tick.
 *
 * Rows are merged on the immutable `id`: an incoming row replaces the row with
 * the same id in place (preserving position, so callers that depend on the
 * existing ordering keep it), and genuinely new rows append in read order.
 * Growth is bounded by the run's real event count — the caller's advancing
 * cursor means each read returns only rows the snapshot has never seen.
 */
export function mergeRunEventsById(
  existing: readonly RunEventRecord[],
  incoming: readonly RunEventRecord[]
): RunEventRecord[] {
  if (incoming.length === 0) return [...existing];
  const merged = [...existing];
  const indexById = new Map<string, number>();
  for (const [index, event] of merged.entries()) indexById.set(event.id, index);
  for (const event of incoming) {
    const index = indexById.get(event.id);
    if (index === undefined) {
      indexById.set(event.id, merged.length);
      merged.push(event);
    } else {
      merged[index] = event;
    }
  }
  return merged;
}

// Snapshot reconciliation metadata. Derive the cursor only from DB-confirmed facet rows.
// The dataset's existing snapshot serialization/scope projection preserves non-collection metadata.
// Keeping this optional and local lets old mirrors safely take the full-read path.
interface WindowRefreshMetadata {
  version: 2;
  scopeKey: string;
  tables: Record<string, { fullReadAt: number; window: number; dbRowIds: string[] }>;
}
type WindowDataset = HubDataset & { windowRefreshMetadata?: WindowRefreshMetadata };

export const HISTORY_DELTA_OVERLAP_MS = 10 * 60_000;
export const HISTORY_WINDOW_RECONCILE_MS = 30 * 60_000;

function historyControl(name: string, fallback: number): number {
  const raw = process.env[name];
  const value = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

// Only immutable writer paths qualify. Retrieval receipts and document chunks both replace
// existing ids without advancing an update timestamp, so they MUST retain full reads.
// Metric windows order by created_at, which their mapper omits. Adding a field breaks
// whole-object immutable replay comparisons in appendMetricSnapshot, so keep full reads there.
const HISTORY_WINDOWS = {
  tool_call_receipts: { collection: "receipts", facet: "receipts", column: "started_at", field: "startedAt" },
  skill_attribution_events: { collection: "skillAttributionEvents", facet: "skillUsage", column: "occurred_at", field: "occurredAt" },
  war_room_events: { collection: "warRoomEvents", facet: "executionEvents", column: "occurred_at", field: "occurredAt" }
} as const;
type HistoryTable = keyof typeof HISTORY_WINDOWS;
type HistoryRow = { id: string; workspaceId: string; projectId?: string } & Record<string, unknown>;

// Preserve Postgres microseconds when ordering ties inside a JS millisecond.
function historyTime(value: unknown): string | undefined {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return undefined;
  const fraction = value.match(/\.(\d+)/)?.[1] ?? "";
  return new Date(value).toISOString().slice(0, -1) + fraction.slice(3, 6).padEnd(3, "0");
}

function historyWindow(table: HistoryTable): number {
  return table === "tool_call_receipts" ? refreshEventWindow() : table === "war_room_events" ? 1000 : refreshRowWindow();
}

function compareHistory(table: HistoryTable, a: HistoryRow, b: HistoryRow): number {
  if (table === "war_room_events") {
    const sequence = Number(b.sequence) - Number(a.sequence);
    if (sequence) return sequence;
  } else {
    const field = HISTORY_WINDOWS[table].field;
    const left = historyTime(a[field]) ?? "";
    const right = historyTime(b[field]) ?? "";
    if (left !== right) return left < right ? 1 : -1;
  }
  return a.id === b.id ? 0 : a.id < b.id ? 1 : -1;
}

function createHistoryPoll(ctx: SupabaseStoreContext, workspaceId: string, projectId: string | undefined, now: number) {
  const scopeKey = scopeCacheKey(workspaceId, projectId);
  const candidate = (ctx.dataset as WindowDataset).windowRefreshMetadata;
  const previous = candidate?.version === 2 && candidate.tables && typeof candidate.tables === "object" ? candidate : undefined;
  const metadata: WindowRefreshMetadata = {
    version: 2, scopeKey,
    tables: previous?.version === 2 && previous.scopeKey === scopeKey ? { ...previous.tables } : {}
  };
  const merged = new Set<HistoryTable>();
  const successful = new Set<HistoryTable>();
  const overlap = historyControl("SERAI_REFRESH_HISTORY_OVERLAP_MS", HISTORY_DELTA_OVERLAP_MS);
  const reconcile = historyControl("SERAI_REFRESH_HISTORY_RECONCILE_MS", HISTORY_WINDOW_RECONCILE_MS);
  return {
    async read(table: HistoryTable, columns: string, full: () => Promise<DbRecord[]>): Promise<DbRecord[]> {
      merged.delete(table);
      successful.delete(table);
      const spec = HISTORY_WINDOWS[table];
      const window = historyWindow(table);
      const stamp = metadata.tables[table];
      // Optimistic appends (including failed/cancelled writes) are not DB evidence. Preserve
      // exactly the previous read window; a missing cached member forces reconciliation.
      const confirmed = new Set(Array.isArray(stamp?.dbRowIds) ? stamp.dbRowIds : []);
      const rows = (ctx.dataset[spec.collection] as unknown as HistoryRow[]).filter((row) => confirmed.has(row.id));
      const times = rows.map((row) => historyTime(row[spec.field]));
      const newest = times.every(Boolean) ? rows.reduce((max, row) => Math.max(max, Date.parse(String(row[spec.field]))), -Infinity) : NaN;
      const eligible = stamp && confirmed.size > 0 && rows.length === confirmed.size && (table === "tool_call_receipts" || window <= POSTGREST_SERVER_ROW_CAP) &&
        stamp.window === window && Number.isFinite(stamp.fullReadAt) &&
        now >= stamp.fullReadAt && now - stamp.fullReadAt < reconcile &&
        Number.isFinite(newest) && newest <= now + overlap &&
        rows.every((row) => row.workspaceId === workspaceId && (!projectId || !row.projectId || row.projectId === projectId));
      if (eligible) {
        // Exact count applies ONLY to the narrow overlap. It proves a short server-capped page
        // complete without silently losing rows; an incomplete delta falls back to the full window.
        let count: number | null = null;
        let incoming: DbRecord[] | undefined;
        try {
          incoming = await ctx.selectRows(table, columns, () => {
            const query = projectScopedRows(ctx.client.from(table).select(columns, { count: "exact" })
              .eq("workspace_id", workspaceId), projectId)
              .gte(spec.column, new Date(newest - overlap).toISOString())
              .order(table === "war_room_events" ? "sequence" : spec.column, { ascending: false })
              .order("id", { ascending: false }).limit(Math.min(window, POSTGREST_SERVER_ROW_CAP));
            // Keep the store's per-query timeout, admission and read accounting. Attach its
            // active abort signal before observing the response count and returning the promise.
            return ctx.withActiveRefreshAbortSignal(query).then((result: { count: number | null }) => {
              count = result.count;
              return result;
            });
          });
        } catch (error) {
          if (!isMissingSchemaError(error)) throw error;
        }
        if (incoming && count !== null && count === incoming.length && incoming.every((row) =>
          typeof row.id === "string" && historyTime(row[spec.column]) !== undefined)) {
          merged.add(table);
          successful.add(table);
          const retained = Math.min(window, new Set([...rows.map((row) => row.id), ...incoming.map((row) => String(row.id))]).size);
          ctx.recordHydrationTableStatus({ table, status: retained >= window ? "windowed" : retained === 0 ? "empty" : "complete", returned: retained, window });
          return incoming;
        }
      }
      const result = await full();
      const status = ctx.activeHydrationReadStatuses?.filter((item) => item.table === table).at(-1);
      if (status?.status !== "absent" && !status?.reason) {
        metadata.tables[table] = { fullReadAt: now, window, dbRowIds: result.map((row) => String(row.id)) };
        successful.add(table);
      } else delete metadata.tables[table];
      return result;
    },
    merge<T extends { id: string }>(table: HistoryTable, incoming: T[]): T[] {
      if (!merged.has(table)) return incoming;
      const spec = HISTORY_WINDOWS[table];
      const stamp = metadata.tables[table]!;
      const confirmed = new Set(stamp.dbRowIds);
      const existing = (ctx.dataset[spec.collection] as unknown as T[]).filter((row) => confirmed.has(row.id));
      const byId = new Map(existing.map((row) => [row.id, row]));
      // Qualified tables are immutable; the fetched copy is authoritative for an overlapping id.
      for (const row of incoming) byId.set(row.id, row);
      const result = [...byId.values()].sort((a, b) => compareHistory(table, a as unknown as HistoryRow, b as unknown as HistoryRow))
        .slice(0, historyWindow(table));
      metadata.tables[table] = { ...stamp, dbRowIds: result.map((row) => row.id) };
      return result;
    },
    commit(failed: Set<SupabaseRefreshSectionName>) {
      for (const table of Object.keys(HISTORY_WINDOWS) as HistoryTable[]) {
        if (!successful.has(table) || failed.has(HISTORY_WINDOWS[table].facet)) {
          const old = previous?.scopeKey === scopeKey ? previous.tables[table] : undefined;
          if (old) metadata.tables[table] = old;
          else delete metadata.tables[table];
        }
      }
      (ctx.dataset as WindowDataset).windowRefreshMetadata = metadata;
    }
  };
}

function dialogueCreationEventKey(message: HubDataset["delegationMessages"][number]): string | undefined {
  if (typeof message.metadata?.idempotencyKey !== "string") return undefined;
  if (message.kind === "question") return `delegation-question:${message.id}:asked`;
  if (message.kind === "guidance") return `delegation-guidance:${message.id}:issued`;
  return undefined;
}

/**
 * Dialogue writes hydrate executionControl without the high-cardinality executionEvents facet.
 * An explicit-key ask/advise retry still has to return the original creation event, so load only
 * the event keys referenced by replayable question/guidance messages instead of scanning history.
 */
async function ensureDelegationReplayRunEventsLoaded(
  ctx: SupabaseStoreContext,
  workspaceId: UUID,
  projectId: UUID | undefined
): Promise<void> {
  const expectedRunByEventKey = new Map<string, string>();
  for (const message of ctx.dataset.delegationMessages) {
    const eventKey = dialogueCreationEventKey(message);
    if (eventKey) expectedRunByEventKey.set(eventKey, message.runId);
  }
  if (expectedRunByEventKey.size === 0) return;

  const loadedEventKeys = new Set(
    ctx.dataset.runEvents
      .map((event) => event.idempotencyKey)
      .filter((eventKey): eventKey is string => Boolean(eventKey))
  );
  const missingEventKeys = [...expectedRunByEventKey.keys()].filter((eventKey) => !loadedEventKeys.has(eventKey));
  for (let offset = 0; offset < missingEventKeys.length; offset += DIALOGUE_REPLAY_EVENT_READ_CHUNK_SIZE) {
    const chunk = missingEventKeys.slice(offset, offset + DIALOGUE_REPLAY_EVENT_READ_CHUNK_SIZE);
    const rows = await ctx.selectRows("run_events", "*", (query) =>
      projectScopedRows(
        query
          .eq("workspace_id", workspaceId)
          .in("idempotency_key", chunk),
        projectId
      )
    );
    for (const row of rows) {
      const event = mapRunEventRow(row);
      if (!event.idempotencyKey || expectedRunByEventKey.get(event.idempotencyKey) !== event.runId) continue;
      const index = ctx.dataset.runEvents.findIndex((candidate) => candidate.id === event.id);
      if (index >= 0) ctx.dataset.runEvents[index] = event;
      else ctx.dataset.runEvents.push(event);
    }
  }
}

/** Columns consumed by row mappers and synchronous skill/Forge/gardener readers. */
export const SKILL_CANDIDATE_HYDRATION_COLUMNS = [
  "id", "workspace_id", "project_id", "scope", "session_id", "actor_id", "name",
  "description", "trigger_reason", "canonical_key", "status", "origin", "source_receipt_ids",
  "evidence", "metadata", "draft_manifest", "draft_content", "embedding", "embedding_metadata",
  "duplicate_of", "model_provider", "model_name", "draft_prompt_hash", "validation_result",
  "created_at", "updated_at"
].join(",");

// Centroids are produced by aggregation, never read by its matching logic (which uses observation
// and candidate vectors). Keep all evidence/metadata: cross-seat projection and revision writes use it.
export const SKILL_FORGE_CLUSTER_HYDRATION_COLUMNS = [
  "id", "workspace_id", "project_id", "scope", "revision", "workflow_fingerprint", "correction_hash",
  "observation_ids", "observation_count", "session_count", "actor_ids", "signal_kinds",
  "recommended_action", "recommended_skill_id", "confidence", "metadata", "created_at", "updated_at"
].join(",");

/** Columns consumed by the retrieval receipt mapper and its mirror-reachable readers. */
export const RETRIEVAL_RECEIPT_HYDRATION_COLUMNS = [
  "id", "workspace_id", "project_id", "scope", "actor_id", "surface", "task", "task_hint",
  "event_name", "query", "budget", "item_ids", "citation_ids", "truncated", "cache_status",
  "source_counts", "created_at", "metadata"
].join(",");

/** Complete ascending corpus scan. Continuations seek; they never rescan a growing OFFSET. */
export async function selectCorpusRowsKeyset(
  ctx: SupabaseStoreContext,
  table: "facts" | "memories" | "skill_candidates" | "skill_forge_clusters" | "scratchpad_notes",
  columns: string,
  workspaceId: UUID,
  projectId: UUID | undefined,
  options: { pageSize?: number; recentSince?: string } = {}
): Promise<DbRecord[]> {
  const pageSize = Math.min(options.pageSize ?? 1000, POSTGREST_SERVER_ROW_CAP);
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new Error("Corpus page size must be a positive integer.");
  const orderColumn = table === "skill_forge_clusters" || table === "scratchpad_notes" ? "updated_at" : "created_at";
  const rowsById = new Map<string, DbRecord>();
  let cursor: { at: string; id: string } | undefined;
  for (;;) {
    // The configured query timeout (10 s by default) applies PER PAGE, not to this entire
    // multi-page scan. The old OFFSET reader also timed each HTTP request separately;
    // selectRows now attributes timeout provenance to the individual page as well.
    // Every page inherits the same caller/optional-facet deadline signal from readOnce:
    // continuation never renews the overall hydrationBudgetMs or a caller deadline.
    // Required facets retain their existing caller-signal semantics (no optional budget).
    const page = await ctx.selectRows(table, columns, (base: SupabaseQueryBuilder) => {
      let query = projectScopedRows(base.eq("workspace_id", workspaceId), projectId)
        .order(orderColumn, { ascending: true }).order("id", { ascending: true }).limit(pageSize);
      if (options.recentSince) {
        // Separate OR groups AND-compose with project scope and the seek predicate.
        query = query.or(`status.in.(open,triaged),updated_at.gte.${options.recentSince}`);
      }
      if (cursor) {
        // Keep scratchpad continuations inside the remaining timestamp range. The logically
        // equivalent seek OR alone prevents duplicates, but cannot expose this leading index
        // bound while it is AND-composed with the unresolved/recent retention OR above.
        if (table === "scratchpad_notes") query = query.gte("updated_at", cursor.at);
        query = query.or(`${orderColumn}.gt.${cursor.at},and(${orderColumn}.eq.${cursor.at},id.gt.${cursor.id})`);
      }
      return query;
    });
    for (const row of page) {
      const previous = rowsById.get(String(row.id));
      if (!previous || String(row.updated_at) >= String(previous.updated_at)) rowsById.set(String(row.id), row);
    }
    if (page.length < pageSize) {
      const rows = [...rowsById.values()];
      ctx.recordHydrationTableStatus({ table, status: rows.length === 0 ? "empty" : "complete", returned: rows.length });
      return rows;
    }
    const last = page.at(-1);
    if (!last || typeof last[orderColumn] !== "string" || typeof last.id !== "string") {
      throw new Error(`${table} keyset page is missing its (${orderColumn},id) cursor.`);
    }
    const next = { at: last[orderColumn] as string, id: last.id };
    if (cursor && (next.at < cursor.at || (next.at === cursor.at && next.id <= cursor.id))) {
      throw new Error(`${table} keyset cursor did not advance.`);
    }
    cursor = next;
  }
}

/** Complete memory/fact hydration with a stable `(created_at,id)` continuation. */
export function selectCreatedCorpusRowsKeyset(
  ctx: SupabaseStoreContext,
  table: "facts" | "memories",
  workspaceId: UUID,
  projectId: UUID | undefined,
  pageSize = 1000
): Promise<DbRecord[]> {
  return selectCorpusRowsKeyset(ctx, table, "*", workspaceId, projectId, { pageSize });
}

/**
 * Complete scratchpad hydration without OFFSET drift. Notes are mutable (triage/resolve updates
 * `updated_at`), so an offset scan can skip rows that move between pages. The `(updated_at,id)`
 * cursor preserves a stable forward boundary; id de-duplication handles a row updated into a
 * later page while the scan is in flight.
 */
export function selectScratchpadNoteRowsKeyset(
  ctx: SupabaseStoreContext,
  workspaceId: UUID,
  projectId: UUID | undefined,
  pageSize = Math.min(refreshRowWindow(), POSTGREST_SERVER_ROW_CAP)
): Promise<DbRecord[]> {
  return selectCorpusRowsKeyset(ctx, "scratchpad_notes", "*", workspaceId, projectId, { pageSize });
}

/** Opt-in only: unresolved notes plus all notes updated since the caller's explicit window start.
 * This is a bounded view, never a replacement for the full-history scratchpad facet.
 */
export function selectBoundedScratchpadNoteRows(
  ctx: SupabaseStoreContext,
  workspaceId: UUID,
  projectId: UUID | undefined,
  options: { recentSince: string; pageSize?: number }
): Promise<DbRecord[]> {
  if (!Number.isFinite(Date.parse(options.recentSince))) throw new Error("Scratchpad recentSince must be a valid timestamp.");
  return selectCorpusRowsKeyset(ctx, "scratchpad_notes", "*", workspaceId, projectId, {
    pageSize: options.pageSize,
    recentSince: new Date(options.recentSince).toISOString()
  });
}

type HydrationAbortError = Error & { code: "hydration_aborted" };

export function hydrationAbortError(): HydrationAbortError {
  const error = new Error("Supabase hydration was aborted") as HydrationAbortError;
  error.name = "AbortError";
  error.code = "hydration_aborted";
  return error;
}

function composeCallerAbortSignal(
  controller: AbortController,
  callerSignal: AbortSignal | undefined
): { signal: AbortSignal; cleanup: () => void } {
  if (!callerSignal) return { signal: controller.signal, cleanup: () => undefined };
  const abortSignalAny = AbortSignal.any;
  if (typeof abortSignalAny === "function") {
    return {
      signal: abortSignalAny([controller.signal, callerSignal]),
      cleanup: () => undefined
    };
  }
  const forwardAbort = () => controller.abort(callerSignal.reason);
  callerSignal.addEventListener("abort", forwardAbort, { once: true });
  if (callerSignal.aborted) forwardAbort();
  return {
    signal: controller.signal,
    cleanup: () => callerSignal.removeEventListener("abort", forwardAbort)
  };
}

function composeAbortSignals(signals: readonly AbortSignal[]): { signal: AbortSignal; cleanup: () => void } {
  const abortSignalAny = AbortSignal.any;
  if (typeof abortSignalAny === "function") {
    return { signal: abortSignalAny([...signals]), cleanup: () => undefined };
  }
  const controller = new AbortController();
  const listeners = signals.map((signal) => {
    const forwardAbort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", forwardAbort, { once: true });
    if (signal.aborted) forwardAbort();
    return { signal, forwardAbort };
  });
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const listener of listeners) {
        listener.signal.removeEventListener("abort", listener.forwardAbort);
      }
    }
  };
}

/**
 * PRLAND-0923-F10 — the completeness evidence a refresh leaves behind for `resourceMarkings`.
 *
 * - Loaded: the markings array is replaced wholesale by THIS workspace's rows, so this workspace
 *   gets `complete` (or `truncated` at the ceiling, horizon = oldest loaded created_at) and every
 *   other workspace that had evidence becomes `unavailable` — its markings just left the snapshot.
 * - Failed, or not read at all (a diet without `resourceAudience`): the previous markings stay
 *   (last-known-good). A workspace that already had evidence keeps it; one whose markings were
 *   never loaded becomes `unavailable`, because an empty or seed marking list proves nothing about
 *   its durable rows.
 */
export function nextResourceMarkingHorizons(input: {
  previous: readonly ResourceMarkingHorizon[] | undefined;
  workspaceId: UUID;
  outcome: { kind: "loaded"; createdAts: readonly string[]; truncated: boolean } | { kind: "failed" } | { kind: "not-read" };
}): ResourceMarkingHorizon[] {
  const previous = input.previous ?? [];
  if (input.outcome.kind === "failed" || input.outcome.kind === "not-read") {
    if (previous.some((horizon) => horizon.workspaceId === input.workspaceId)) return [...previous];
    return [...previous, { workspaceId: input.workspaceId, state: "unavailable" }];
  }
  const others: ResourceMarkingHorizon[] = previous
    .filter((horizon) => horizon.workspaceId !== input.workspaceId)
    .map((horizon) => ({ workspaceId: horizon.workspaceId, state: "unavailable" }));
  if (!input.outcome.truncated) {
    return [...others, { workspaceId: input.workspaceId, state: "complete" }];
  }
  let oldestMs = Number.POSITIVE_INFINITY;
  let oldestLoadedAt: string | undefined;
  for (const createdAt of input.outcome.createdAts) {
    const ms = Date.parse(createdAt);
    if (Number.isFinite(ms) && ms < oldestMs) {
      oldestMs = ms;
      oldestLoadedAt = createdAt;
    }
  }
  // A truncated read without one parseable created_at vouches for nothing.
  return [
    ...others,
    oldestLoadedAt
      ? { workspaceId: input.workspaceId, state: "truncated", oldestLoadedAt }
      : { workspaceId: input.workspaceId, state: "unavailable" }
  ];
}

export async function refreshHubDataset(
  ctx: SupabaseStoreContext,
  input: SupabaseRefreshInput = {},
  options: SupabaseRefreshOptions = {}
): Promise<HubDataset> {
  if (options.signal?.aborted) throw hydrationAbortError();
  await ctx.flush();
  if (options.signal?.aborted) throw hydrationAbortError();
  try {
    return applyPreparedHubRefresh(ctx, await prepareHubDatasetRefresh(ctx, input, options));
  } catch (error) {
    if (error instanceof StoreHydrationError) {
      setDatasetHydrationFailureDiagnostics(ctx.dataset, {
        source: "supabase",
        generatedAt: new Date().toISOString(),
        error,
        facet: error.facet,
        table: error.table ?? error.facet
      });
    }
    throw error;
  }
}

/**
 * True only when the error says that exactly `relation` does not exist: Postgres 42P01
 * (`relation "public.<name>" does not exist`) or PostgREST PGRST205 (`Could not find the table
 * 'public.<name>' in the schema cache`). The select wrappers drop the error code and prefix the
 * table name, so the match is on the quoted relation inside the message, never on the prefix.
 */
function isAbsentRelationError(error: unknown, relation: string): boolean {
  const message = error instanceof Error
    ? error.message
    : typeof (error as { message?: unknown } | null)?.message === "string"
      ? String((error as { message: string }).message)
      : String(error);
  const name = relation.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `relation "(?:public\\.)?${name}" does not exist|could not find the (?:table|relation|view) '(?:public\\.)?${name}' in the schema cache`,
    "i"
  ).test(message);
}

async function hydrateHubDatasetIntoContext(
  ctx: SupabaseStoreContext,
  input: SupabaseRefreshInput = {},
  options: SupabaseRefreshOptions = {},
  flushPending = true
): Promise<HubDataset> {
  if (options.signal?.aborted) throw hydrationAbortError();
  if (flushPending) {
    await ctx.flush();
    if (options.signal?.aborted) throw hydrationAbortError();
  }
  const refreshAbort = new AbortController();
  const callerAbort = composeCallerAbortSignal(refreshAbort, options.signal);
  let scope;
  try {
    const resolve = () =>
      ctx.resolveScope(input.workspaceId ?? ctx.seed.workspaces[0]?.id ?? ctx.dataset.workspaces[0]?.id ?? "ws_demo", input.projectId);
    scope = typeof AbortSignal.any === "function"
      ? await ctx.runWithActiveRefreshAbortSignal(callerAbort.signal, resolve)
      : await resolve();
  } catch (error) {
    callerAbort.cleanup();
    if (options.signal?.aborted) throw hydrationAbortError();
    throw error;
  }
  if (options.signal?.aborted) {
    callerAbort.cleanup();
    throw hydrationAbortError();
  }
  const workspaceId = scope.workspaceId;
  const projectId = scope.projectId;
  const refreshRunId = input.runId ? ctx.resolveAlias(input.runId) : undefined;
  // Freeze one clock read for every time-bounded selector in this refresh. Query latency must
  // never move the executionControl cutoff between rows or between its related selects.
  const refreshNow = new Date().toISOString();
  const hydrationStartedAtMs = Date.now();
  const historyPoll = createHistoryPoll(ctx, workspaceId, projectId, hydrationStartedAtMs);
  // Idempotent with the store's own normalization; covers direct callers of this module.
  const selectedSections = normalizeRefreshSections(withResourceAudienceForGatedSections(options.sections));
  const requiredSections = normalizeRefreshSections(options.requiredSections);
  const failedSections = new Set<SupabaseRefreshSectionName>();
  const isRequiredSection = (section: SupabaseRefreshSectionName) =>
    requiredSections ? shouldRefreshSection(requiredSections, section) : false;
  const optionalHydrationBudgetAbort = new AbortController();
  const callerOrigin = options.signal
    ? callerStoreDeadlineOrigin(options.signal, hydrationStartedAtMs)
    : undefined;
  const cascadeOrigin = registerOwnedStoreDeadlineSignal(
    refreshAbort.signal,
    "refresh-cascade",
    hydrationStartedAtMs
  );
  const optionalAbort = composeAbortSignals([
    callerAbort.signal,
    optionalHydrationBudgetAbort.signal
  ]);
  const optionalRefreshAbortSignal = optionalAbort.signal;
  const hydrationBudgetMs = Number.isFinite(options.hydrationBudgetMs) && Number(options.hydrationBudgetMs) > 0
    ? Math.floor(Number(options.hydrationBudgetMs))
    : undefined;
  const optionalBudgetOrigin = registerOwnedStoreDeadlineSignal(
    optionalHydrationBudgetAbort.signal,
    "optional-hydration-budget",
    hydrationStartedAtMs,
    hydrationBudgetMs
  );
  const requiredAbortOrigins: StoreDeadlineAbortOrigin[] = [
    ...(callerOrigin ? [callerOrigin] : []),
    cascadeOrigin
  ];
  const optionalAbortOrigins: StoreDeadlineAbortOrigin[] = [
    ...(callerOrigin ? [callerOrigin] : []),
    optionalBudgetOrigin,
    cascadeOrigin
  ];
  let hydrationBudgetExpired = false;
  let hydrationBudgetTimer: ReturnType<typeof setTimeout> | undefined;
  const abortOptionalReadsAfterBudget = () => {
    if (!hydrationBudgetExpired || optionalHydrationBudgetAbort.signal.aborted) return;
    optionalHydrationBudgetAbort.abort();
  };
  const previousRefreshAbortSignal = ctx.activeRefreshAbortSignal;
  const previousHydrationReadStatuses = ctx.activeHydrationReadStatuses;
  const previousRefreshQuietDegrade = ctx.activeRefreshQuietDegrade;
  const hydrationReadStatuses: RuntimeHydrationReadStatus[] = [];
  const withRefreshContext = async <T>(run: () => Promise<T>): Promise<T> => {
    ctx.activeRefreshAbortSignal = callerAbort.signal;
    ctx.activeHydrationReadStatuses = hydrationReadStatuses;
    ctx.activeRefreshQuietDegrade = Boolean(options.quietDegrade);
    try {
      return await run();
    } finally {
      clearTimeout(hydrationBudgetTimer);
      optionalAbort.cleanup();
      callerAbort.cleanup();
      ctx.activeRefreshAbortSignal = previousRefreshAbortSignal;
      ctx.activeHydrationReadStatuses = previousHydrationReadStatuses;
      ctx.activeRefreshQuietDegrade = previousRefreshQuietDegrade;
    }
  };
  let hardFailure: StoreHydrationError | undefined;
  const acquireHydrateSlot = createConcurrencyGate(supabaseHydrateConcurrency());
  if (hydrationBudgetMs) {
    hydrationBudgetTimer = setTimeout(() => {
      hydrationBudgetExpired = true;
      abortOptionalReadsAfterBudget();
    }, hydrationBudgetMs);
    hydrationBudgetTimer.unref?.();
  }
  // Bounded hydrate: the ~70 facet reads below previously fanned out in one unbounded Promise.all,
  // saturating the connection pool so the losers breached the per-request timeout and cascaded
  // (dogfood A1 follow-up). The gate caps in-flight selects; a parked read has not begun its fetch,
  // so its timeout clock has not started. readOnce retries a lone transient blip once before the
  // facet is declared failed. Skipped facets never take a slot.
  const readOnce = (
    query: () => Promise<DbRecord[]>,
    signal: AbortSignal,
    abortOrigins: readonly StoreDeadlineAbortOrigin[]
  ): Promise<DbRecord[]> =>
    ctx.runWithActiveReadDeadline({
      signal,
      hydrationStartedAtMs,
      abortOrigins,
      ...(signal === optionalRefreshAbortSignal && hydrationBudgetMs
        ? { optionalHydrationBudgetMs: hydrationBudgetMs }
        : {})
    }, () => ctx.runWithActiveRefreshAbortSignal(signal, () => retryTransientRead(query, {
      retries: HYDRATE_READ_RETRIES,
      baseMs: HYDRATE_RETRY_BASE_MS,
      isAborted: () => signal.aborted
    })));
  const acquireHydrateSlotUnlessAborted = async (signal: AbortSignal): Promise<(() => void) | undefined> => {
    if (signal.aborted) return undefined;
    let abortedWhileWaiting = false;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<undefined>((resolve) => {
      onAbort = () => {
        abortedWhileWaiting = true;
        resolve(undefined);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const acquired = acquireHydrateSlot().then((release) => {
      if (!abortedWhileWaiting) return release;
      release();
      return undefined;
    });
    const release = await Promise.race([acquired, aborted]);
    if (!abortedWhileWaiting && onAbort) signal.removeEventListener("abort", onAbort);
    return release;
  };
  // Rows the store's scope resolution read for this same refresh (see
  // SupabaseRefreshOptions.resolvedScopeRows). Each stands in for the kernel facet's read of that
  // row only when it is the row that read would select: the workspace this refresh resolved, and
  // the project this refresh resolved inside that workspace. A project-less refresh reads every
  // project of the workspace, which one resolved row cannot answer.
  const handedWorkspaceRow = options.resolvedScopeRows?.workspace;
  const resolvedWorkspaceRow = handedWorkspaceRow && handedWorkspaceRow.id === workspaceId
    ? handedWorkspaceRow : undefined;
  const handedProjectRow = options.resolvedScopeRows?.project;
  const resolvedProjectRow = handedProjectRow && projectId !== undefined &&
    handedProjectRow.id === projectId && handedProjectRow.workspace_id === workspaceId
    ? handedProjectRow : undefined;
  // The store proved its kernel rows are its own fresh read of this scope (see
  // SupabaseRefreshOptions.reuseKernelWithinMs): issue no kernel read and assign no kernel rows.
  const kernelReused = options.kernelReused === true;
  const read = async (section: SupabaseRefreshSectionName, query: () => Promise<DbRecord[]>): Promise<DbRecord[]> => {
    if (!shouldRefreshSection(selectedSections, section)) return [];
    if (kernelReused && section === "kernel") return [];
    const required = isRequiredSection(section);
    const signal = required ? callerAbort.signal : optionalRefreshAbortSignal;
    const abortOrigins = required ? requiredAbortOrigins : optionalAbortOrigins;
    const queueWaitStartedAtMs = Date.now();
    const queueRace = createStoreDeadlineRace({ phase: "queue-wait", abortOrigins });
    const queueAbortError = (): StoreDeadlineExceededError => {
      const provenance = queueRace.provenance() ?? {
        winner: "caller-cancellation" as const,
        phase: "queue-wait" as const,
        elapsedMs: Math.max(0, Date.now() - queueWaitStartedAtMs)
      };
      return new StoreDeadlineExceededError({
        table: section,
        ...provenance,
        provenanceSource: provenance
      });
    };
    let releaseHydrateSlot: (() => void) | undefined;
    try {
      if (signal.aborted) throw queueAbortError();
      releaseHydrateSlot = await acquireHydrateSlotUnlessAborted(signal);
      if (!releaseHydrateSlot || signal.aborted) throw queueAbortError();
      return await readOnce(query, signal, abortOrigins);
    } catch (error) {
      const hydrationError = new StoreHydrationError({
        facet: section,
        table: tableFromSelectError(error),
        cause: error,
        workspaceId,
        projectId
      });
      const budgetDegrade = !required && hydrationBudgetExpired && optionalHydrationBudgetAbort.signal.aborted;
      if (!options.degradeOnError || required || (!budgetDegrade && !isTransientHydrationError(error) && !isMissingSchemaError(error))) {
        hardFailure ??= hydrationError;
        refreshAbort.abort();
        return [];
      }
      ctx.recordHydrationTableStatus({
        table: hydrationError.table ?? section,
        status: "degraded",
        returned: 0,
        reason: hydrationError.message,
        facet: section
      });
      failedSections.add(section);
      if (!options.quietDegrade) {
        console.warn(`[serai] refresh degraded for ${hydrationError.facet}${hydrationError.table ? `/${hydrationError.table}` : ""}: ${hydrationError.message}`);
      }
      return [];
    } finally {
      queueRace.cleanup();
      releaseHydrateSlot?.();
    }
  };
  // Partial refresh merges instead of wiping: a facet that was not selected keeps its
  // existing in-memory rows. Skipped reads resolve to [], so assigning them below would
  // destroy already-hydrated facets — fatal for long-lived stores (the MCP server) that
  // interleave scoped refreshes across tool calls. Each dataset assignment is gated by
  // `apply.<facet>` carrying the same tag as its read above.
  const apply: Record<SupabaseRefreshSectionName, boolean> = {
    kernel: !kernelReused && shouldRefreshSection(selectedSections, "kernel"),
    knowledge: shouldRefreshSection(selectedSections, "knowledge"),
    documents: shouldRefreshSection(selectedSections, "documents"),
    contextSources: shouldRefreshSection(selectedSections, "contextSources"),
    retrieval: shouldRefreshSection(selectedSections, "retrieval"),
    memory: shouldRefreshSection(selectedSections, "memory"),
    skills: shouldRefreshSection(selectedSections, "skills"),
    skillUsage: shouldRefreshSection(selectedSections, "skillUsage"),
    worklog: shouldRefreshSection(selectedSections, "worklog"),
    scratchpad: shouldRefreshSection(selectedSections, "scratchpad"),
    metrics: shouldRefreshSection(selectedSections, "metrics"),
    goals: shouldRefreshSection(selectedSections, "goals"),
    operations: shouldRefreshSection(selectedSections, "operations"),
    handoffs: shouldRefreshSection(selectedSections, "handoffs"),
    governance: shouldRefreshSection(selectedSections, "governance"),
    tuning: shouldRefreshSection(selectedSections, "tuning"),
    approvals: shouldRefreshSection(selectedSections, "approvals"),
    receipts: shouldRefreshSection(selectedSections, "receipts"),
    policy: shouldRefreshSection(selectedSections, "policy"),
    resourceAudience: shouldRefreshSection(selectedSections, "resourceAudience"),
    encryption: shouldRefreshSection(selectedSections, "encryption"),
    execution: shouldRefreshSection(selectedSections, "execution"),
    executionControl: shouldRefreshSection(selectedSections, "executionControl"),
    executionEvents: shouldRefreshSection(selectedSections, "executionEvents"),
    capabilities: shouldRefreshSection(selectedSections, "capabilities"),
    workspace: shouldRefreshSection(selectedSections, "workspace"),
    agentLifecycle: shouldRefreshSection(selectedSections, "agentLifecycle"),
    host: shouldRefreshSection(selectedSections, "host"),
    skillForgeObservationWindow: shouldRefreshSection(selectedSections, "skillForgeObservationWindow"),
    skillForgeObservations: shouldRefreshSection(selectedSections, "skillForgeObservations"),
    versionLedger: shouldRefreshSection(selectedSections, "versionLedger")
  };
  // Both facets hydrate the same in-memory projection, so a refresh issues exactly one observation
  // query. Full history wins when both are selected — but it must be ASKED FOR by name.
  //
  // This used to read `apply.skillForgeObservations`, i.e. shouldRefreshSection(), which answers
  // TRUE for every section when no sections are named. The full-history branch below is a
  // `SELECT *` keyset walk over the entire table, so an unsectioned refresh silently took it:
  // measured at 13,871 calls / 2,873s / 207ms mean in a 19.6h window — ~217 full walks a day, and
  // 48.7% of ALL database execution time on this one table. The callers paying it needed nothing
  // from it: the ~12 unsectioned web loadRuntimeStore() sites never read
  // dataset.skillForgeObservations at all, and an unmapped CLI command reaches here only via the
  // `return undefined` fallback in hydrationSectionsForCliCommand.
  //
  // The two consumers that genuinely need the complete corpus already name it explicitly and are
  // unaffected: "skill-forge-aggregate" and "gardener-run" both map to SKILL_FORGE_HISTORY
  // (store/hydration.ts). Ordinary Forge evaluation maps to SKILL_FORGE, which names the bounded
  // window. On the MCP surface no tool can reach the full branch by accident — an unknown tool
  // gets a CONTEXT_READ-shaped fallback, never a full refresh (mcp-server/src/refresh-sections.ts).
  // The bounded window is REFRESH_EVENT_WINDOW (2,000) newest-first rows, which is why the
  // threshold-based opportunistic aggregation on the closeout spine still behaves identically.
  const useFullSkillForgeObservationHistory = isSectionExplicitlySelected(
    selectedSections,
    "skillForgeObservations"
  );
  const skillForgeObservationReadSection: SupabaseRefreshSectionName = useFullSkillForgeObservationHistory
    ? "skillForgeObservations"
    : "skillForgeObservationWindow";
  let skillForgeObservationReadUsesProjection = true;
  const selectSkillForgeObservationRows = async (): Promise<DbRecord[]> => {
    const projection = useFullSkillForgeObservationHistory
      ? SKILL_FORGE_OBSERVATION_PROJECTION_VIEW
      : SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW;
    try {
      // The primary reads name their view literally: dbperf-index-contract.test.ts derives each
      // relation's hydration reader (scope filter, order, bounds) from this call's source text.
      return useFullSkillForgeObservationHistory
        ? await selectSkillForgeObservationRowsKeyset(ctx, "*", (query) =>
            projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
          , 1000, SKILL_FORGE_OBSERVATION_PROJECTION_VIEW)
        : await ctx.selectRecentEventRows(SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW, "*", (query) =>
            projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
          , { pageSize: 250 });
    } catch (error) {
      // Only the projection relation itself being absent selects the base table. A timeout, a
      // permission refusal, a missing column or a missing envelope function is not absence and
      // keeps the ordinary degrade policy of the facet.
      if (!isAbsentRelationError(error, projection)) throw error;
      ctx.recordHydrationTableStatus({
        table: projection,
        status: "absent",
        returned: 0,
        reason: error instanceof Error ? error.message : String(error),
        facet: skillForgeObservationReadSection
      });
      skillForgeObservationReadUsesProjection = false;
      return useFullSkillForgeObservationHistory
        ? selectSkillForgeObservationRowsKeyset(ctx, "*", (query) =>
            projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
          )
        : ctx.selectRecentEventRows("skill_forge_observations", "*", (query) =>
            projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
          , { pageSize: 250 });
    }
  };
  // Sources ride the documents read whenever documents is selected (contextSourcesReadSection), so
  // they degrade, carry and apply with that group; a source-only diet reads them on their own.
  const sourceReadSection = contextSourcesReadSection(selectedSections);
  const applyExecutionControl = apply.executionControl;
  const applyExecutionEvents = apply.executionEvents;
  const schemaV2 = schemaV2WritesEnabled();
  const markingCeiling = refreshMarkingCeiling();
  // Set only when the resource_scope_bindings read itself succeeded (a retry overwrites it).
  let markingRead: { exhausted: boolean } | undefined;
  const workflowTaskHydration = read(
    "executionControl",
    () => ctx.selectWorkflowTaskHydrationRows(workspaceId, WORKFLOW_TASK_HYDRATION_COLUMNS, projectId, refreshNow)
  );

  const [
    workspaces,
    members,
    ownerApiKeys,
    resourcePermissions,
    projects,
    actors,
    sessions,
    actorScopeIntentStates,
    runs,
    runEvents,
    triggerRegistrations,
    inboundEvents,
    mcpConnections,
    integrations,
    extensionCatalog,
    extensionInstalls,
    projectToolBindings,
    sessionExtensionActivations,
    contextSources,
    documents,
    documentRevisions,
    documentChunks,
    documentIndexJobs,
    tools,
    workspaceTuningOverrides,
    approvals,
    receipts,
    memories,
    memoryProviderConnections,
    memoryOffloadCandidates,
    facts,
    skills,
    skillUsage,
    skillOutcomeEvents,
    skillAttributionEvents,
    forgeActionEvents,
    worklogEntries,
    metricSnapshots,
    benchLatencySpans,
    skillSyncStates,
    skillTombstones,
    skillImprovements,
    retrievalUsage,
    skillForgeObservations,
    skillForgeClusters,
    skillForgeFeedback,
    toolEnrichmentFeedback,
    toolTrustPresets,
    recipes,
    recipeVersions,
    recipeRunPlans,
    agentTemplates,
    agentTemplateVersions,
    agentTemplateInstalls,
    workflowSchedules,
    workflowTasks,
    delegationRecords,
    delegationMessages,
    compactionArtifacts,
    acpSessions,
    acpCapabilitySnapshots,
    goalProfiles,
    goalResourceLinks,
    datasetRows_,
    datasetIngests_,
    datasets_,
    operations_,
    operationDatasetLinks_,
    operationCycles_,
    coachSuppressions,
    scratchpadNotes,
    workspaceSetupSteps,
    healthScoreSnapshots,
    toolInvocationOutbox,
    soulProfiles,
    soulEvents,
    seatProfiles,
    seatProfileEvents,
    agentRegistrations,
    harnessProfiles,
    hookEvents,
    policyBundles,
    policyRules,
    policyDecisionEvents,
    retrievalReceipts,
    contextExposures,
    keyRecords,
    encryptedPayloads,
    resourceVersions,
    checkpoints,
    checkpointItems,
    handoffs,
    resourceCrews,
    resourceCrewMembers,
    resourceMarkings,
    resourceShareGrants,
    ownerElevationGrants,
    resourcePromotions,
    resourceContributors,
    workflowLiveItems,
    warRoomEvents,
    seatTemplates,
    agentHeartbeats
  ] = await withRefreshContext(() => Promise.all([
    read("kernel", async () => resolvedWorkspaceRow
      ? ctx.adoptWindowedRows("workspaces", [resolvedWorkspaceRow], { limit: 1, warnOnFull: false })
      : ctx.selectWindowedRows("workspaces", KERNEL_WORKSPACE_COLUMNS, (query) => query.eq("id", workspaceId), { limit: 1, warnOnFull: false })),
    read("kernel", () => ctx.selectWindowedRows("workspace_members", "id, workspace_id, user_id, invite_email, role, status, invited_by, seat_template_key, seat_template_id, created_at, updated_at, disabled_at", (query) => query.eq("workspace_id", workspaceId))),
    read("kernel", () => ctx.selectWindowedRows("owner_api_keys", "id, owner_id, label, key_hash, key_preview, created_at, last_used_at, expires_at, revoked_at", (query) => query.eq("owner_id", scope.ownerId))),
    read("kernel", () => ctx.selectWindowedRows("resource_permissions", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("kernel", async () => resolvedProjectRow
      ? ctx.adoptWindowedRows("projects", [resolvedProjectRow])
      : ctx.selectWindowedRows("projects", KERNEL_PROJECT_COLUMNS, (query) => {
        const scoped = query.eq("workspace_id", workspaceId);
        return projectId ? scoped.eq("id", projectId) : scoped;
      })),
    read("kernel", () => ctx.selectWindowedRows("agent_identities", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    options.skipSessionWindow
      ? Promise.resolve([])
      : read("kernel", () => ctx.selectWindowedRows("sessions", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId), { warnOnFull: false })),
    read("kernel", () => ctx.selectWindowedRowsIfTableExists("actor_scope_intents", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("executionControl", () => ctx.selectWindowedRows("runs", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("executionEvents", () => ctx.selectRecentRunEventRows(workspaceId, projectId, {
      ...input, runId: refreshRunId
    })),
    read("executionControl", () => ctx.selectWindowedRows("trigger_registrations", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("executionControl", () => ctx.selectWindowedRows("inbound_events", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("capabilities", () => ctx.selectWindowedRows("mcp_connections", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("capabilities", () => ctx.selectWindowedRows("integration_connections", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("capabilities", () => ctx.selectWindowedRows("extension_catalog_entries", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("capabilities", () => ctx.selectWindowedRows("workspace_extension_installs", "*", (query) => query.eq("workspace_id", workspaceId))),
    read("capabilities", () => ctx.selectWindowedRows("project_tool_bindings", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("capabilities", () => ctx.selectWindowedRows("session_extension_activations", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read(sourceReadSection, () => ctx.selectWindowedRows("context_sources", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    // Document rows can dominate full-workspace hydration. The durable tables remain the
    // system of record; refresh keeps a newest-first bounded snapshot and document-specific
    // commands hydrate this facet explicitly when they need it.
    read("documents", () => ctx.selectWindowedRows("documents", "*", (query) =>
      projectScopedRows(query.eq("workspace_id", workspaceId), projectId),
      { limit: refreshDocumentRowWindow() }
    )),
    // Revision bodies remain required by history, line-edit, restore, and document compile
    // paths that operate on the hydrated snapshot; keep content until those reads move on demand.
    read("documents", () => ctx.selectWindowedRows("document_revisions", "*", (query) =>
      projectScopedRows(query.eq("workspace_id", workspaceId), projectId),
      { limit: refreshDocumentRowWindow() }
    )),
    read("documents", () => ctx.selectWindowedRows(
      "document_chunks",
      "id, workspace_id, project_id, scope, document_id, revision_id, chunk_index, content, content_hash, token_count, tokenizer_name, tokenizer_library, tokenizer_library_version, chunker_version, embedding_model, embedding_dimensions, scope_path, semantic_path, metadata, created_at",
      (query) =>
      projectScopedRows(query.eq("workspace_id", workspaceId), projectId),
      { limit: refreshDocumentRowWindow() }
    )),
    read("documents", () => ctx.selectWindowedRows("document_index_jobs", "*", (query) =>
      projectScopedRows(query.eq("workspace_id", workspaceId), projectId),
      { limit: refreshDocumentRowWindow() }
    )),
    read("capabilities", () => ctx.selectWindowedRows("tool_catalog_entries", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("tuning", async () => {
      // Keep the historical revision window, but never let newer proposals push the active
      // governance settings out of a cold snapshot. The active read is independently bounded.
      const history = await ctx.selectWindowedRowsIfTableExists("workspace_tuning_overrides", "*", (query) =>
        query.eq("workspace_id", workspaceId).order("revision", { ascending: false })
      );
      const active = await ctx.selectWindowedRowsIfTableExists("workspace_tuning_overrides", "*", (query) =>
        query.eq("workspace_id", workspaceId).eq("status", "active").order("revision", { ascending: false }),
        { limit: 1, warnOnFull: false }
      );
      // Activation can change between the two reads (including activation of an older
      // proposal). Only the point read may supply active rows; retained history must not
      // resurrect a previously active revision or outrank the current one.
      return [...new Map([...history.filter((row) => row.status !== "active"), ...active]
        .map((row) => [String(row.id), row])).values()];
    }),
    read("approvals", () => ctx.selectApprovalRequestHydrationRows(workspaceId, projectId)),
    read("receipts", () => historyPoll.read("tool_call_receipts", "*", () => ctx.selectRecentEventRows("tool_call_receipts", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId)))),
    read("memory", () => selectCreatedCorpusRowsKeyset(ctx, "memories", workspaceId, projectId)),
    read("memory", () => ctx.selectWindowedRows("memory_provider_connections", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("memory", () => ctx.selectWindowedRows("memory_offload_candidates", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("memory", () => selectCreatedCorpusRowsKeyset(ctx, "facts", workspaceId, projectId)),
    // Synchronous Forge decisions, gardener and aggregation still read candidate vectors.
    read("skills", () => selectCorpusRowsKeyset(ctx, "skill_candidates",
      SKILL_CANDIDATE_HYDRATION_COLUMNS, workspaceId, projectId)),
    read("skillUsage", () => ctx.selectRecentEventRows("skill_usage_records", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("skillUsage", () => schemaV2
      ? ctx.selectRecentEventRows("skill_outcome_events", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))
      : Promise.resolve([])),
    read("skillUsage", () => historyPoll.read("skill_attribution_events", SKILL_ATTRIBUTION_EVENT_HYDRATION_COLUMNS, () => selectScopedWindow(
      ctx, "skill_attribution_events", SKILL_ATTRIBUTION_EVENT_HYDRATION_COLUMNS, workspaceId, projectId,
      { window: refreshRowWindow(), singlePage: true },
      () => ctx.selectWindowedRowsIfTableExists(
        "skill_attribution_events", SKILL_ATTRIBUTION_EVENT_HYDRATION_COLUMNS,
        (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId),
        { limit: refreshRowWindow(), orderColumn: "occurred_at" }
      )
    ))),
    read("skillUsage", () => ctx.selectWindowedRowsIfTableExists(
      "forge_action_events",
      "*",
      (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId),
      { limit: refreshRowWindow(), orderColumn: "created_at" }
    )),
    read("worklog", () => ctx.selectRecentEventRows("worklog_entries", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("metrics", () => ctx.selectWindowedRowsIfTableExists("metric_snapshots", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("metrics", () => ctx.selectWindowedRowsIfTableExists(
      "bench_latency_spans",
      BENCH_LATENCY_SPAN_HYDRATION_COLUMNS,
      (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId),
      { limit: refreshRowWindow(), orderColumn: "at" }
    )),
    read("skills", () => ctx.selectRowsPaged("skill_sync_state", "*", (query) =>
      projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
        .order("updated_at", { ascending: true })
        .order("id", { ascending: true })
    )),
    read("skills", () => ctx.selectRowsPaged("skill_tombstones", "*", (query) =>
      projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
        .order("archived_at", { ascending: true })
        .order("id", { ascending: true })
    )),
    read("skills", () => ctx.selectRowsPaged("skill_improvements", "*", (query) =>
      projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
        .order("updated_at", { ascending: true })
        .order("id", { ascending: true })
    )),
    read("skillUsage", () => ctx.selectRecentEventRows("retrieval_usage_records", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    // Ordinary Forge evaluation uses one newest-first window; explicit aggregation/gardener
    // retains complete deterministic paging because its 2,000-row cap applies PER group after
    // grouping. A global pre-window could erase whole older groups. Stop/PreCompact select
    // neither facet, so the latency-critical lifecycle path issues no observation query at all.
    read(skillForgeObservationReadSection, selectSkillForgeObservationRows),
    read("skills", () => selectCorpusRowsKeyset(ctx, "skill_forge_clusters",
      SKILL_FORGE_CLUSTER_HYDRATION_COLUMNS, workspaceId, projectId)),
    read("skills", () => ctx.selectRowsPaged("skill_forge_feedback", "*", (query) =>
      projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
    )),
    read("policy", () => ctx.selectWindowedRows("tool_enrichment_feedback", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("capabilities", () => ctx.selectWindowedRows("tool_trust_presets", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("capabilities", () => ctx.selectWindowedRows("capability_recipes", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("capabilities", () => ctx.selectWindowedRows("capability_recipe_versions", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("capabilities", () => ctx.selectWindowedRows("recipe_run_plans", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("capabilities", () => ctx.selectWindowedRows("agent_templates", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("capabilities", () => ctx.selectWindowedRows("agent_template_versions", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("capabilities", () => ctx.selectWindowedRows("agent_template_installs", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("executionControl", () => ctx.selectWindowedRows(
      "workflow_schedules",
      WORKFLOW_SCHEDULE_HYDRATION_COLUMNS,
      (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
    )),
    workflowTaskHydration,
    workflowTaskHydration.then((preservedTasks) => read(
      "executionControl",
      () => ctx.selectDelegationRecordHydrationRows(
        workspaceId,
        DELEGATION_RECORD_HYDRATION_COLUMNS,
        projectId,
        refreshNow,
        preservedTasks
      )
    )),
    read("executionControl", () => ctx.selectRecentEventRows(
      "delegation_messages",
      DELEGATION_MESSAGE_HYDRATION_COLUMNS,
      (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
    )),
    read("executionControl", () => ctx.selectRecentEventRows("compaction_artifacts", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("capabilities", () => ctx.selectWindowedRows("acp_sessions", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("capabilities", () => ctx.selectWindowedRows("acp_capability_snapshots", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("goals", () => ctx.selectWindowedRows("goal_profiles", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("goals", () => ctx.selectWindowedRows("goal_resource_links", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    // Operations Layer v1 — degrade to [] until the migration is applied (selectWindowed*IfTableExists).
    read("operations", () => ctx.selectWindowedRowsIfTableExists("dataset_rows", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("operations", () => ctx.selectWindowedRowsIfTableExists("dataset_ingests", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("operations", () => ctx.selectWindowedRowsIfTableExists("datasets", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("operations", () => ctx.selectWindowedRowsIfTableExists("operations", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("operations", () => ctx.selectWindowedRowsIfTableExists("operation_dataset_links", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("operations", () => ctx.selectWindowedRowsIfTableExists("operation_cycles", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("goals", () => ctx.selectWindowedRows("coach_suppressions", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("scratchpad", () => selectScratchpadNoteRowsKeyset(ctx, workspaceId, projectId)),
    read("executionControl", () => ctx.selectWindowedRows("workspace_setup_progress", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("executionControl", () => schemaV2
      ? ctx.selectRecentEventRows("health_score_snapshots", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))
      : Promise.resolve([])),
    read("executionControl", () => ctx.selectWindowedRows("tool_invocation_sagas", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("workspace", () => ctx.selectWindowedRows("soul_profiles", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("workspace", () => ctx.selectRecentEventRows("soul_events", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("workspace", () => ctx.selectWindowedRows("seat_profiles", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("workspace", () => ctx.selectRecentEventRows("seat_profile_events", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("workspace", () => ctx.selectWindowedRows("agent_registrations", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("host", () => ctx.selectWindowedRows("agent_harness_profiles", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("host", () => ctx.selectRecentEventRows("hook_events", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("policy", () => readPolicyBundleRows(ctx, workspaceId, projectId)),
    read("policy", () => readPolicyRuleRows(ctx, workspaceId, projectId)),
    read("policy", () => ctx.selectRecentEventRows("policy_decision_events", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("retrieval", () => selectScopedWindow(
      ctx, "retrieval_receipts", RETRIEVAL_RECEIPT_HYDRATION_COLUMNS, workspaceId, projectId,
      { window: refreshEventWindow() },
      () => ctx.selectRecentEventRows("retrieval_receipts", RETRIEVAL_RECEIPT_HYDRATION_COLUMNS,
        (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))
    )),
    read("retrieval", () => ctx.selectWindowedRowsIfTableExists("context_exposures", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("encryption", () => ctx.selectWindowedRows("encryption_key_records", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("encryption", () => ctx.selectWindowedRows("encrypted_payloads", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    // Every lineage head must be present, however old; historical chain rows load on demand.
    // The DB's write-time chain triggers remain the integrity authority. Deterministic paging of
    // the heads projection preserves completeness, while a missing view falls back to the full
    // WORM table so code and migration may deploy in either order.
    read("versionLedger", () => selectResourceVersionHeads(ctx, workspaceId, projectId)),
    // T1-13: checkpoints + checkpoint_items are rollback inputs, not telemetry — a
    // windowed read silently dropped old checkpoints and truncated a checkpoint's
    // versionIds mid-hydration, so rollback planning could restore PARTIAL checkpoints.
    // Page through ALL rows with the same deterministic order as the resource-version heads.
    read("versionLedger", () => ctx.selectRowsPaged("checkpoints", "*", (query) =>
      projectScopedRows(query.eq("workspace_id", workspaceId), projectId).order("created_at", { ascending: true }).order("id", { ascending: true })
    )),
    read("versionLedger", () => ctx.selectRowsPaged("checkpoint_items", "checkpoint_id, version_id, created_at", (query) =>
      projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
        .order("created_at", { ascending: true })
        .order("checkpoint_id", { ascending: true })
        .order("version_id", { ascending: true })
    )),
    read("handoffs", () => ctx.selectWindowedRows("agent_handoffs", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("resourceAudience", () => ctx.selectWindowedRows("resource_crews", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("resourceAudience", () => ctx.selectWindowedRows("resource_crew_members", "*", (query) => query.eq("workspace_id", workspaceId))),
    // Audience markings decide visibility, so they are paged in full (newest-first keyset, bounded
    // only by REFRESH_MARKING_CEILING) instead of taking the generic 1,000-row window: a marking
    // windowed out of the snapshot read as "unmarked", and unmarked falls back to the WIDER scope
    // audience, so an old seat-private resource leaked to every seat in scope (PRLAND-0923-F10).
    // Whatever this read cannot vouch for is recorded in `resourceMarkingHorizons` below. The
    // reader proves exhaustion by exact count, never by a short page (a server "Max rows" below
    // the page size also returns short pages).
    read("resourceAudience", async () => {
      const result = await ctx.selectExhaustiveNewestRows(
        "resource_scope_bindings",
        "*",
        (query) => query.eq("workspace_id", workspaceId),
        { window: markingCeiling }
      );
      markingRead = { exhausted: result.exhausted };
      return result.rows;
    }),
    read("resourceAudience", () => ctx.selectWindowedRows("resource_share_grants", "*", (query) => query.or(`workspace_id.eq.${workspaceId},grantee_workspace_id.eq.${workspaceId}`))),
    read("resourceAudience", () => ctx.selectWindowedRows("owner_elevation_grants", "*", (query) => query.eq("workspace_id", workspaceId))),
    read("resourceAudience", () => ctx.selectWindowedRows("resource_promotions", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    read("resourceAudience", () => ctx.selectWindowedRows("resource_contributors", "*", (query) => query.eq("workspace_id", workspaceId))),
    read("executionControl", () => ctx.selectWindowedRows("workflow_live_items", "*", (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId))),
    // Append-only, high-churn table: fetch the NEWEST rows ordered by sequence rather than
    // an arbitrary unordered PostgREST page (default-capped at 1000). Without ordering, past
    // 1000 events the snapshot could miss the most recent ones and compute a stale
    // latestSequence. buildWarRoomSnapshot re-sorts + windows, so descending load order is
    // fine; the limit just bounds how far back the in-memory window reaches.
    read("executionEvents", () => historyPoll.read("war_room_events", "*", () => selectScopedWindow(
      ctx, "war_room_events", "*", workspaceId, projectId, { window: 1000, singlePage: true },
      () => ctx.selectRows("war_room_events", "*", (query) =>
        projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
          .order("sequence", { ascending: false })
          .order("id", { ascending: false })
          .limit(1000)
      )
    ))),
    read("workspace", () => ctx.selectWindowedRows("seat_templates", "*", (query) =>
      projectScopedRows(query.eq("workspace_id", workspaceId), projectId),
      { limit: refreshRowWindow(), orderColumn: "updated_at" }
    )),
    read("executionControl", () => ctx.selectWindowedRows(
      "agent_heartbeats",
      "*",
      (query) => projectScopedRows(query.eq("workspace_id", workspaceId), projectId),
      { orderColumn: "observed_at" }
    ))
  ]));
  if (options.signal?.aborted) {
    throw hydrationAbortError();
  }
  // Optional-schema selectors record absence without throwing. Preserve their existing
  // behavior, but attach the same table/section declaration used for invalidation so a
  // context authority read cannot mistake an absent table for an applied empty section.
  for (const status of hydrationReadStatuses) {
    status.facet ??= refreshSectionsForSupabaseTable(status.table)
      .find(section => shouldRefreshSection(selectedSections, section));
  }
  if (hardFailure) {
    setDatasetHydrationFailureDiagnostics(ctx.dataset, {
      source: "supabase",
      generatedAt: new Date().toISOString(),
      error: hardFailure,
      facet: hardFailure.facet,
      table: hardFailure.table ?? hardFailure.facet,
      tables: hydrationReadStatuses
    });
    throw hardFailure;
  }

  if (
    useFullSkillForgeObservationHistory &&
    failedSections.has("skillForgeObservations") &&
    shouldRefreshSection(selectedSections, "skillForgeObservationWindow")
  ) {
    // A full refresh treats history as the source for both projections. If that single read
    // degraded, neither freshness facet may be stamped as successfully refreshed.
    failedSections.add("skillForgeObservationWindow");
  }
  for (const section of failedSections) {
    apply[section] = false;
  }
  // Document visibility depends on resource audience bindings. If a refresh asked for both
  // facets and audience hydration degraded, do not pair fresh document rows with stale ACL
  // bindings; serve the previous document snapshot until both sides can hydrate together.
  if (
    apply.documents &&
    shouldRefreshSection(selectedSections, "resourceAudience") &&
    !apply.resourceAudience
  ) {
    apply.documents = false;
    failedSections.add("documents");
  }
  // The same pairing for a source-only diet. With documents selected, sources ride that read and
  // the rule above already holds them back.
  if (
    sourceReadSection === "contextSources" &&
    apply.contextSources &&
    shouldRefreshSection(selectedSections, "resourceAudience") &&
    !apply.resourceAudience
  ) {
    apply.contextSources = false;
    failedSections.add("contextSources");
  }
  const hydrationDiagnosticAt = new Date().toISOString();
  const degradedFacets = [...failedSections];
  const windowSaturated = [...new Set(
    hydrationReadStatuses
      .filter((status) =>
        status.countsAsSaturation !== false &&
        status.window !== undefined &&
        status.returned === status.window
      )
      .map((status) => status.table)
  )].sort();
  ctx.lastHydrationDegrade = degradedFacets.length > 0 || windowSaturated.length > 0
    ? {
        facets: degradedFacets,
        at: hydrationDiagnosticAt,
        ...(degradedFacets.length > 0
          ? { reason: hydrationBudgetExpired ? "hydration_budget_exceeded" : "refresh_degraded" }
          : {}),
        windowSaturated
      }
    : undefined;
  setDatasetHydrationDiagnostics(ctx.dataset, {
    source: "supabase",
    generatedAt: hydrationDiagnosticAt,
    degraded: degradedFacets.length > 0,
    ...(degradedFacets.length > 0 ? { degradedFacets } : {}),
    readCoverage: {
      workspaceId,
      ...(projectId === undefined ? {} : { projectId }),
      selectedSections: physicalRefreshSections(options),
      appliedSections: physicalRefreshSections(options).filter(section => apply[section]),
      reusedSections: kernelReused ? ["kernel"] : []
    },
    tables: hydrationReadStatuses
  });
  if (failedSections.size > 0 && options.quietDegrade) {
    const facets = [...failedSections].sort().join(",");
    const verb = hydrationBudgetExpired ? "timed out" : "degraded";
    console.warn(`[degraded] ${facets} facets ${verb}; serving last-known-good`);
  }

  if (apply.kernel) ctx.dataset.workspaces = workspaces.map(SUPABASE_IMPORT_DOMAINS.workspaces.map);
  if (apply.kernel) ctx.dataset.projects = projects.map(SUPABASE_IMPORT_DOMAINS.projects.map);
  if (apply.kernel) ctx.dataset.members = members.map(SUPABASE_IMPORT_DOMAINS.members.map);
  if (apply.kernel) ctx.dataset.ownerApiKeys = ownerApiKeys.map(SUPABASE_IMPORT_DOMAINS.ownerApiKeys.map);
  if (apply.kernel) ctx.dataset.resourcePermissions = resourcePermissions.map(SUPABASE_IMPORT_DOMAINS.resourcePermissions.map);
  if (apply.kernel) ctx.dataset.actors = actors.map(mapActorRow);
  if (apply.kernel && !options.skipSessionWindow) ctx.dataset.sessions = sessions.map(SUPABASE_IMPORT_DOMAINS.sessions.map);
  if (apply.kernel) ctx.dataset.actorScopeIntentStates = actorScopeIntentStates.map(SUPABASE_IMPORT_DOMAINS.actorScopeIntentStates.map);
  if (applyExecutionControl) ctx.dataset.runs = runs.map(mapRunRow);
  if (applyExecutionEvents) {
    const mappedRunEvents = runEvents.map(mapRunEventRow);
    // Only the unscoped read is a full workspace window and may replace the
    // facet. A run-scoped read or point lookup must merge with the other events.
    ctx.dataset.runEvents = refreshRunId || input.eventId
      ? mergeRunEventsById(ctx.dataset.runEvents, mappedRunEvents)
      : mappedRunEvents;
  }
  if (applyExecutionControl) ctx.dataset.triggerRegistrations = triggerRegistrations.map(SUPABASE_IMPORT_DOMAINS.triggerRegistrations.map);
  if (applyExecutionControl) ctx.dataset.inboundEvents = inboundEvents.map(SUPABASE_IMPORT_DOMAINS.inboundEvents.map);
  if (apply.capabilities) ctx.dataset.mcpConnections = mcpConnections.map(SUPABASE_IMPORT_DOMAINS.mcpConnections.map);
  if (apply.capabilities) ctx.dataset.integrations = integrations.map(SUPABASE_IMPORT_DOMAINS.integrations.map);
  if (apply.capabilities) ctx.dataset.extensionCatalog = extensionCatalog.map(mapExtensionCatalogRow);
  if (apply.capabilities) ctx.dataset.extensionInstalls = extensionInstalls.map(mapExtensionInstallRow);
  if (apply.capabilities) ctx.dataset.projectToolBindings = projectToolBindings.map(mapProjectToolBindingRow);
  if (apply.capabilities) ctx.dataset.sessionExtensionActivations = sessionExtensionActivations.map(mapSessionExtensionActivationRow);
  if (apply[sourceReadSection]) ctx.dataset.contextSources = contextSources.map(SUPABASE_IMPORT_DOMAINS.contextSources.map);
  if (apply.documents) ctx.dataset.documents = documents.map(mapDocumentRow);
  if (apply.documents) ctx.dataset.documentRevisions = documentRevisions.map(mapDocumentRevisionRow);
  if (apply.documents) ctx.dataset.documentChunks = documentChunks.map(mapDocumentChunkRow);
  if (apply.documents) ctx.dataset.documentIndexJobs = documentIndexJobs.map(mapDocumentIndexJobRow);
  if (apply.capabilities) ctx.dataset.tools = tools.map(mapToolRow);
  if (apply.tuning) ctx.dataset.workspaceTuningOverrides = workspaceTuningOverrides.map(mapWorkspaceTuningOverrideRow);
  if (apply.approvals) ctx.dataset.approvals = approvals.map(SUPABASE_IMPORT_DOMAINS.approvals.map);
  if (apply.receipts) {
    ctx.dataset.receipts = historyPoll.merge("tool_call_receipts", receipts.map(mapReceiptRow));
    ctx.persistedReceiptIds.clear();
    for (const receipt of ctx.dataset.receipts) {
      const receiptId = ctx.resolveAlias(receipt.id);
      if (isUuid(receiptId)) ctx.persistedReceiptIds.add(receiptId);
    }
  }
  if (apply.memory) ctx.dataset.memories = memories.map(SUPABASE_IMPORT_DOMAINS.memories.map);
  if (apply.memory) ctx.dataset.memoryProviderConnections = memoryProviderConnections.map(SUPABASE_IMPORT_DOMAINS.memoryProviderConnections.map);
  if (apply.memory) ctx.dataset.memoryOffloadCandidates = memoryOffloadCandidates.map(SUPABASE_IMPORT_DOMAINS.memoryOffloadCandidates.map);
  if (apply.memory) ctx.dataset.facts = facts.map(SUPABASE_IMPORT_DOMAINS.facts.map);
  if (apply.skills) ctx.dataset.skills = skills.map(mapSkillRow);
  if (apply.skillUsage) ctx.dataset.skillUsage = skillUsage.map(SUPABASE_IMPORT_DOMAINS.skillUsage.map);
  if (apply.skillUsage && schemaV2) ctx.dataset.skillOutcomeEvents = skillOutcomeEvents.map(SUPABASE_IMPORT_DOMAINS.skillOutcomeEvents.map);
  if (apply.skillUsage) ctx.dataset.skillAttributionEvents = historyPoll.merge("skill_attribution_events", skillAttributionEvents.map(mapSkillAttributionEventRow));
  if (apply.skillUsage) ctx.dataset.forgeActionEvents = forgeActionEvents.map(mapForgeActionEventRow);
  if (apply.worklog) ctx.dataset.worklogEntries = worklogEntries.map(mapWorklogEntryRow);
  if (apply.metrics) ctx.dataset.metricSnapshots = metricSnapshots.map(mapMetricSnapshotRow);
  if (apply.metrics) ctx.dataset.benchLatencySpans = benchLatencySpans.map(mapBenchLatencySpanRow);
  if (apply.skills) ctx.dataset.skillSyncStates = skillSyncStates.map(mapSkillSyncStateRow);
  if (apply.skills) ctx.dataset.skillTombstones = skillTombstones.map(mapSkillTombstoneRow);
  if (apply.skills) ctx.dataset.skillImprovements = skillImprovements.map(mapSkillImprovementRow);
  if (apply.skillUsage) ctx.dataset.retrievalUsage = retrievalUsage.map(SUPABASE_IMPORT_DOMAINS.retrievalUsage.map);
  const applySkillForgeObservations = useFullSkillForgeObservationHistory
    ? apply.skillForgeObservations
    : apply.skillForgeObservationWindow;
  if (applySkillForgeObservations) {
    const candidates = skillForgeObservations.map(skillForgeObservationReadUsesProjection
      ? useFullSkillForgeObservationHistory
        ? mapSkillForgeObservationProjectionRow
        : mapSkillForgeObservationWindowProjectionRow
      : mapSkillForgeObservationRow);
    const applied = replaceAcceptedSkillForgeProjectionMembership(
      ctx.dataset.skillForgeObservations,
      candidates
    );
    if (applied.status === "conflict") {
      throw new Error(`Skill Forge accepted projection refresh refused ${applied.code}.`);
    }
  }
  if (apply.skills) ctx.dataset.skillForgeClusters = skillForgeClusters.map(SUPABASE_IMPORT_DOMAINS.skillForgeClusters.map);
  if (apply.skills) ctx.dataset.skillForgeFeedback = skillForgeFeedback.map(SUPABASE_IMPORT_DOMAINS.skillForgeFeedback.map);
  if (apply.policy) ctx.dataset.toolEnrichmentFeedback = toolEnrichmentFeedback.map(SUPABASE_IMPORT_DOMAINS.toolEnrichmentFeedback.map);
  if (apply.capabilities) ctx.dataset.toolTrustPresets = toolTrustPresets.map(mapToolTrustPresetRow);
  if (apply.capabilities) ctx.dataset.recipes = recipes.map(mapRecipeRow);
  if (apply.capabilities) ctx.dataset.recipeVersions = recipeVersions.map(mapRecipeVersionRow);
  if (apply.capabilities) ctx.dataset.recipeRunPlans = recipeRunPlans.map(mapRecipeRunPlanRow);
  if (apply.capabilities) ctx.dataset.agentTemplates = agentTemplates.map(mapAgentTemplateRow);
  if (apply.capabilities) ctx.dataset.agentTemplateVersions = agentTemplateVersions.map(mapAgentTemplateVersionRow);
  if (apply.capabilities) ctx.dataset.agentTemplateInstalls = agentTemplateInstalls.map(mapAgentTemplateInstallRow);
  if (applyExecutionControl) ctx.dataset.workflowSchedules = workflowSchedules.map(mapWorkflowScheduleRow);
  if (applyExecutionControl) ctx.dataset.workflowTasks = workflowTasks.map(mapWorkflowTaskRow);
  if (applyExecutionControl) {
    const tasksById = new Map(ctx.dataset.workflowTasks.map((task) => [task.id, task]));
    ctx.dataset.delegationRecords = delegationRecords.map((row) =>
      mapDelegationRecordHydrationRow(row, tasksById.get(String(row.task_id)))
    );
    if (!failedSections.has("executionControl")) {
      markDelegationHydrationCutoff(ctx.dataset, delegationRecordTerminalCutoff(refreshNow));
      // Settled workflow tasks were read back to this floor only (selectWorkflowTaskHydrationRows).
      markSettledTaskHydrationCutoff(ctx.dataset, executionControlTerminalCutoff(refreshNow));
    }
  }
  if (applyExecutionControl) ctx.dataset.delegationMessages = delegationMessages.map(mapDelegationMessageRow);
  // Keyed-load exactly the receipts executionControl rows point at. This is the CHEAP
  // alternative to hydrating the whole `receipts` facet (tool_call_receipts is the hottest
  // windowed audit table), so it must not be gated on that facet being on: gating it meant
  // the delegation read paths could only resolve their receipts when the expensive facet was
  // already loaded, and silently missed them otherwise. Message receipts belong in this list
  // and the preload must run AFTER delegationMessages is assigned — the synchronous
  // askDelegationQuestionOnStore / acknowledgeDelegationGuidanceOnStore paths resolve
  // requestReceiptId / resolutionReceiptId straight off the snapshot and THROW
  // "receipt/run event is missing" when the row was never keyed in.
  if (applyExecutionControl) {
    // Event JSON is writer-controlled. Validate before querying UUID columns and scope
    // metadata-derived reads even when the client has service-role access.
    const eventReceiptIds = ctx.dataset.inboundEvents.flatMap((event) => [
      event.metadata?.triggerIngressReceiptId, event.metadata?.triggerDispatchReceiptId
    ].filter((id): id is string => typeof id === "string" && isUuid(id)));
    const diagnosticIds = [...new Set(ctx.dataset.inboundEvents.flatMap(inboundEventDiagnosticReceiptIds))].slice(0, 256);
    await ensureReceiptsLoaded(ctx, [...eventReceiptIds, ...diagnosticIds], { workspaceId, projectId, includeGlobal: true });
    await ensureReceiptsLoaded(ctx, [
      ...ctx.dataset.workflowSchedules.map((schedule) => schedule.receiptId),
      ...ctx.dataset.workflowTasks.map((task) => task.receiptId),
      ...ctx.dataset.delegationRecords.map((delegation) => delegation.receiptId),
      ...ctx.dataset.delegationMessages.map((message) => message.requestReceiptId),
      ...ctx.dataset.delegationMessages.map((message) => message.resolutionReceiptId)
    ].filter((receiptId): receiptId is string => Boolean(receiptId)));
    await ensureDelegationReplayRunEventsLoaded(ctx, workspaceId, projectId);
  }
  if (applyExecutionControl) ctx.dataset.compactionArtifacts = compactionArtifacts.map(mapCompactionArtifactRow);
  if (apply.capabilities) ctx.dataset.acpSessions = acpSessions.map(mapAcpSessionRow);
  if (apply.capabilities) ctx.dataset.acpCapabilitySnapshots = acpCapabilitySnapshots.map(mapAcpCapabilitySnapshotRow);
  if (apply.goals) ctx.dataset.goalProfiles = goalProfiles.map(mapGoalProfileRow);
  if (apply.operations) ctx.dataset.datasetRows = datasetRows_.map(mapDatasetRowRow);
  if (apply.operations) ctx.dataset.datasetIngests = datasetIngests_.map(mapDatasetIngestRow);
  if (apply.operations) ctx.dataset.datasets = datasets_.map(mapDatasetRow);
  if (apply.operations) ctx.dataset.operations = operations_.map(mapOperationRow);
  if (apply.operations) ctx.dataset.operationDatasetLinks = operationDatasetLinks_.map(mapOperationDatasetLinkRow);
  if (apply.operations) ctx.dataset.operationCycles = operationCycles_.map(mapOperationCycleRow);
  if (apply.goals) ctx.dataset.goalResourceLinks = goalResourceLinks.map(mapGoalResourceLinkRow);
  if (apply.goals) ctx.dataset.coachSuppressions = coachSuppressions.map(mapCoachSuppressionRow);
  if (apply.scratchpad) ctx.dataset.scratchpadNotes = scratchpadNotes.map(mapScratchpadNoteRow);
  if (applyExecutionControl) ctx.dataset.workspaceSetupSteps = workspaceSetupSteps.map(mapWorkspaceSetupStepRow);
  if (applyExecutionControl && schemaV2) ctx.dataset.healthScoreSnapshots = healthScoreSnapshots.map(SUPABASE_IMPORT_DOMAINS.healthScoreSnapshots.map);
  if (applyExecutionControl) ctx.dataset.toolInvocationOutbox = toolInvocationOutbox.map(mapToolInvocationOutboxRow);
  if (apply.workspace) ctx.dataset.soulProfiles = soulProfiles.map(mapSoulProfileRow);
  if (apply.workspace) ctx.dataset.soulEvents = soulEvents.map(mapSoulEventRow);
  if (apply.workspace) ctx.dataset.seatProfiles = seatProfiles.map(mapSeatProfileRow);
  if (apply.workspace) ctx.dataset.seatProfileEvents = seatProfileEvents.map(mapSeatEventRow);
  if (apply.workspace) ctx.dataset.seatTemplates = seatTemplates.map(mapSeatTemplateRow);
  if (apply.workspace) ctx.dataset.agentRegistrations = agentRegistrations.map(mapRegistrationRow);
  if (apply.host) ctx.dataset.harnessProfiles = harnessProfiles.map(mapHarnessProfileRow);
  if (apply.host) ctx.dataset.hookEvents = hookEvents.map(mapHookEventRow);
  if (apply.policy) ctx.dataset.policyBundles = policyBundles.map(mapPolicyBundleRow);
  if (apply.policy) ctx.dataset.policyRules = policyRules.map(mapPolicyRuleRow);
  if (apply.policy) ctx.dataset.policyDecisionEvents = policyDecisionEvents.map(mapPolicyDecisionEventRow);
  if (apply.retrieval) ctx.dataset.retrievalReceipts = retrievalReceipts.map(mapRetrievalReceiptRow);
  if (apply.retrieval) ctx.dataset.contextExposures = contextExposures.map(mapContextExposureRow);
  if (apply.encryption) ctx.dataset.keyRecords = keyRecords.map(SUPABASE_IMPORT_DOMAINS.keyRecords.map);
  if (apply.encryption) ctx.dataset.encryptedPayloads = encryptedPayloads.map(SUPABASE_IMPORT_DOMAINS.encryptedPayloads.map);
  if (apply.versionLedger) ctx.dataset.resourceVersions = resourceVersions.map(mapVersionRow);
  const checkpointVersionIds = new Map<string, string[]>();
  for (const row of checkpointItems.sort((left, right) => String(left.created_at).localeCompare(String(right.created_at)))) {
    const checkpointId = String(row.checkpoint_id);
    const versionIds = checkpointVersionIds.get(checkpointId) ?? [];
    versionIds.push(String(row.version_id));
    checkpointVersionIds.set(checkpointId, versionIds);
  }
  if (apply.versionLedger) ctx.dataset.checkpoints = checkpoints.map((row) => ({
    ...rowScope(row),
    id: String(row.id),
    name: String(row.name),
    description: getRowString(row, "description"),
    actorId: getRowString(row, "actor_id"),
    status: String(row.status) as FeatureCheckpoint["status"],
    resourceKinds: getRowArray(row, "resource_kinds") as FeatureCheckpoint["resourceKinds"],
    versionIds: checkpointVersionIds.get(String(row.id)) ?? [],
    sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
    checkpointHash: String(row.checkpoint_hash),
    previousCheckpointHash: getRowString(row, "previous_checkpoint_hash"),
    createdAt: String(row.created_at)
  }));
  if (apply.handoffs) ctx.dataset.handoffs = handoffs.map(mapHandoffRow);
  if (apply.resourceAudience) ctx.dataset.resourceCrews = resourceCrews.map(SUPABASE_IMPORT_DOMAINS.resourceCrews.map);
  if (apply.resourceAudience) ctx.dataset.resourceCrewMembers = resourceCrewMembers.map(SUPABASE_IMPORT_DOMAINS.resourceCrewMembers.map);
  // The markings' evidence comes from the markings read itself, not from the whole section: a
  // sibling audience table (crews, grants, promotions, contributors) timing out must not throw away
  // a complete marking set and turn the workspace owner-only (review F4). Fresh markings are safe to
  // apply beside last-known-good siblings: a missing grant or crew membership only narrows a read.
  const markingsLoaded = shouldRefreshSection(selectedSections, "resourceAudience") && markingRead !== undefined;
  if (shouldRefreshSection(selectedSections, "resourceAudience")) {
    ctx.dataset.resourceMarkingHorizons = nextResourceMarkingHorizons({
      previous: ctx.dataset.resourceMarkingHorizons,
      workspaceId,
      outcome: markingsLoaded
        ? {
            kind: "loaded",
            createdAts: resourceMarkings.map((row) => String(row.created_at)),
            truncated: markingRead?.exhausted !== true
          }
        : { kind: "failed" }
    });
  } else {
    // This refresh never read markings. If the snapshot never loaded this workspace's markings
    // either, an absent marking proves nothing, so record that instead of implying "complete".
    ctx.dataset.resourceMarkingHorizons = nextResourceMarkingHorizons({
      previous: ctx.dataset.resourceMarkingHorizons,
      workspaceId,
      outcome: { kind: "not-read" }
    });
  }
  if (apply.resourceAudience || markingsLoaded) ctx.dataset.resourceMarkings = resourceMarkings.map(SUPABASE_IMPORT_DOMAINS.resourceMarkings.map);
  if (apply.resourceAudience) ctx.dataset.resourceShareGrants = resourceShareGrants.map(SUPABASE_IMPORT_DOMAINS.resourceShareGrants.map);
  if (apply.resourceAudience) ctx.dataset.ownerElevationGrants = ownerElevationGrants.map(SUPABASE_IMPORT_DOMAINS.ownerElevationGrants.map);
  if (apply.resourceAudience) ctx.dataset.resourcePromotions = resourcePromotions.map(SUPABASE_IMPORT_DOMAINS.resourcePromotions.map);
  if (apply.resourceAudience) ctx.dataset.resourceContributors = resourceContributors.map(SUPABASE_IMPORT_DOMAINS.resourceContributors.map);
  if (applyExecutionControl) {
    ctx.dataset.workflowLiveItems = workflowLiveItems.map(SUPABASE_IMPORT_DOMAINS.workflowLiveItems.map);
    ctx.persistedWorkflowLiveItemIds.clear();
    for (const item of ctx.dataset.workflowLiveItems) {
      const itemId = ctx.resolveAlias(item.id);
      if (isUuid(itemId)) ctx.persistedWorkflowLiveItemIds.add(itemId);
    }
  }
  if (applyExecutionEvents) ctx.dataset.warRoomEvents = historyPoll.merge("war_room_events", warRoomEvents.map(SUPABASE_IMPORT_DOMAINS.warRoomEvents.map));
  if (applyExecutionControl) ctx.dataset.agentHeartbeats = agentHeartbeats.map(mapAgentHeartbeatRow);

  historyPoll.commit(failedSections);
  ctx.registerSeedAliases(scope);
  return ctx.dataset;
}

interface PreparedHubRefreshPayload {
  dataset: HubDataset;
  /** Keys this prepare physically rewrote or changed; apply overwrites exactly these. */
  changedKeys: Array<keyof HubDataset>;
  hydrationDiagnostics: RuntimeHydrationDiagnostics | undefined;
  lastHydrationDegrade: SupabaseStoreContext["lastHydrationDegrade"];
  delegationHydrationCutoff: string | undefined;
  settledTaskHydrationCutoff: string | undefined;
  scope: Parameters<SupabaseStoreContext["registerSeedAliases"]>[0];
  persistedReceiptIds: Set<string>;
  persistedWorkflowLiveItemIds: Set<string>;
  addedPersistedReceiptIds: string[];
  addedPersistedWorkflowLiveItemIds: string[];
  replacePersistedReceiptIds: boolean;
  replacePersistedWorkflowLiveItemIds: boolean;
  /** Prepare-time authority used to retain only genuinely concurrent accepted rows. */
  baselineSkillForgeObservations: SkillForgeObservation[];
}

export type PreparedHubRefresh = {
  sections: readonly HubStoreHydrationFacetName[];
  scopeKey: string;
  fetchedAt: string;
  payload: unknown;
};

function physicalRefreshSections(options: SupabaseRefreshOptions): HubStoreHydrationFacetName[] {
  const selected = normalizeRefreshSections(options.sections);
  const fullHistory = isSectionExplicitlySelected(selected, "skillForgeObservations");
  return hubStoreHydrationFacetNames.filter((section) =>
    section === "skillForgeObservations"
      ? fullHistory
      : section === "kernel" && options.kernelReused === true
        ? false
        : shouldRefreshSection(selected, section)
  );
}

/**
 * A fresh dataset object whose collections are fresh arrays over the SAME row objects.
 *
 * Hydration either reassigns a collection or edits its membership in place (push, splice,
 * index assignment: the run-event replay merge, keyed receipt loads, Skill Forge membership
 * replacement). It never edits a row object in place. Copying one pointer per row therefore
 * isolates `ctx.dataset` from a prepare as completely as a deep clone did, without holding a
 * second and third copy of every row: two whole-dataset `structuredClone`s cost the sync
 * daemon +0.45-0.75 GB on every 120 s TTL refresh (syncbloat-0923 H2). A non-array value has
 * no such contract, so it still gets a deep copy.
 */
function copyDatasetCollections(dataset: HubDataset): HubDataset {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(dataset)) {
    copy[key] = Array.isArray(value) ? value.slice() : structuredClone(value);
  }
  return copy as unknown as HubDataset;
}

/** Fetch and map a refresh against an isolated snapshot without mutating `ctx.dataset`. */
export async function prepareHubDatasetRefresh(
  ctx: SupabaseStoreContext,
  input: SupabaseRefreshInput = {},
  options: SupabaseRefreshOptions = {}
): Promise<PreparedHubRefresh> {
  // Membership as of prepare start. Change detection below compares collections that were not
  // reassigned; shared rows compare by identity first, so only rows hydration replaced are walked.
  const baselineDataset = copyDatasetCollections(ctx.dataset);
  const stagedDataset = copyDatasetCollections(ctx.dataset);
  (stagedDataset as WindowDataset).windowRefreshMetadata ??= { version: 2, scopeKey: "", tables: {} };
  // Apply keeps live observations that differ from this baseline by deep equality. That test has to
  // see an observation edited in place after the read began, so this one collection stays a deep
  // snapshot (a bounded window of projected rows, not the dataset).
  const baselineSkillForgeObservations = structuredClone(ctx.dataset.skillForgeObservations);
  const datasetKeys = Object.keys(stagedDataset) as Array<keyof HubDataset>;
  const initialRefs = new Map(datasetKeys.map((key) => [key, stagedDataset[key]] as const));
  const baselinePersistedReceiptIds = new Set(ctx.persistedReceiptIds);
  const baselinePersistedWorkflowLiveItemIds = new Set(ctx.persistedWorkflowLiveItemIds);
  const stagedPersistedReceiptIds = new Set(ctx.persistedReceiptIds);
  const stagedPersistedWorkflowLiveItemIds = new Set(ctx.persistedWorkflowLiveItemIds);
  let resolvedScope: PreparedHubRefreshPayload["scope"] | undefined;

  const stagedContext = Object.create(ctx) as SupabaseStoreContext;
  Object.defineProperties(stagedContext, {
    dataset: { configurable: true, value: stagedDataset },
    persistedReceiptIds: { configurable: true, value: stagedPersistedReceiptIds },
    persistedWorkflowLiveItemIds: { configurable: true, value: stagedPersistedWorkflowLiveItemIds },
    lastHydrationDegrade: { configurable: true, value: ctx.lastHydrationDegrade, writable: true },
    flush: { configurable: true, value: async () => undefined },
    registerSeedAliases: {
      configurable: true,
      value: (scope: PreparedHubRefreshPayload["scope"]) => {
        resolvedScope = scope;
      }
    }
  });

  await hydrateHubDatasetIntoContext(stagedContext, input, options, false);
  if (!resolvedScope) throw new Error("Prepared Supabase refresh did not resolve a scope");

  const runScoped = Boolean(input.runId || input.eventId);
  const writtenKeys = datasetKeys.filter((key) =>
    // An unscoped refresh authoritatively replaces runEvents with the fetched workspace window,
    // so it is a physical rewrite. A run-scoped refresh or point lookup merges into
    // the prepare-time projection; exclude that merge unless it changed content so a delayed apply
    // cannot clobber newer live events.
    (!runScoped || key !== "runEvents") && stagedDataset[key] !== initialRefs.get(key)
  );
  const writtenKeySet = new Set<keyof HubDataset>(writtenKeys);
  const changedKeys = datasetKeys.filter((key) =>
    writtenKeySet.has(key) || !isDeepStrictEqual(baselineDataset[key], stagedDataset[key])
  );
  const selected = normalizeRefreshSections(options.sections);
  const executionControlRead = shouldRefreshSection(selected, "executionControl") &&
    !stagedContext.lastHydrationDegrade?.facets.includes("executionControl");
  const payload: PreparedHubRefreshPayload = {
    dataset: stagedDataset,
    changedKeys,
    hydrationDiagnostics: getDatasetHydrationDiagnostics(stagedDataset),
    lastHydrationDegrade: stagedContext.lastHydrationDegrade,
    delegationHydrationCutoff: executionControlRead ? getDelegationHydrationCutoff(stagedDataset) : undefined,
    settledTaskHydrationCutoff: executionControlRead ? getSettledTaskHydrationCutoff(stagedDataset) : undefined,
    scope: resolvedScope,
    persistedReceiptIds: stagedPersistedReceiptIds,
    persistedWorkflowLiveItemIds: stagedPersistedWorkflowLiveItemIds,
    addedPersistedReceiptIds: [...stagedPersistedReceiptIds]
      .filter((id) => !baselinePersistedReceiptIds.has(id)),
    addedPersistedWorkflowLiveItemIds: [...stagedPersistedWorkflowLiveItemIds]
      .filter((id) => !baselinePersistedWorkflowLiveItemIds.has(id)),
    replacePersistedReceiptIds: shouldRefreshSection(selected, "receipts"),
    replacePersistedWorkflowLiveItemIds: shouldRefreshSection(selected, "executionControl"),
    baselineSkillForgeObservations
  };
  const fetchedAt = new Date().toISOString();
  return {
    sections: physicalRefreshSections(options),
    scopeKey: scopeCacheKey(resolvedScope.workspaceId, resolvedScope.projectId),
    fetchedAt,
    payload
  };
}

/** Apply a prepared refresh synchronously; this function performs no reads or awaits. */
export function applyPreparedHubRefresh(
  ctx: SupabaseStoreContext,
  prepared: PreparedHubRefresh
): HubDataset {
  const payload = prepared.payload as PreparedHubRefreshPayload;
  const datasetPatch: Record<string, unknown> = {};
  for (const key of payload.changedKeys) {
    if (key === "skillForgeObservations") {
      const baseline = payload.baselineSkillForgeObservations ?? ctx.dataset.skillForgeObservations;
      const baselineByKey = new Map(baseline.map((observation) => [
        skillForgeProjectionLogicalKey(observation),
        observation
      ]));
      const acceptedAfterPrepare = ctx.dataset.skillForgeObservations.filter((observation) => {
        const baselineObservation = baselineByKey.get(skillForgeProjectionLogicalKey(observation));
        return !baselineObservation || !isDeepStrictEqual(baselineObservation, observation);
      });
      const applied = replaceAcceptedSkillForgeProjectionMembership(
        ctx.dataset.skillForgeObservations,
        payload.dataset.skillForgeObservations,
        acceptedAfterPrepare
      );
      if (applied.status === "conflict") {
        throw new Error(`Skill Forge prepared accepted projection refused ${applied.code}.`);
      }
      continue;
    }
    datasetPatch[String(key)] = payload.dataset[key];
  }
  Object.assign(ctx.dataset, datasetPatch);

  if (payload.hydrationDiagnostics) {
    setDatasetHydrationDiagnostics(ctx.dataset, payload.hydrationDiagnostics);
  }
  ctx.lastHydrationDegrade = payload.lastHydrationDegrade;
  if (payload.delegationHydrationCutoff !== undefined) {
    markDelegationHydrationCutoff(ctx.dataset, payload.delegationHydrationCutoff);
  }
  if (payload.settledTaskHydrationCutoff !== undefined) {
    markSettledTaskHydrationCutoff(ctx.dataset, payload.settledTaskHydrationCutoff);
  }

  if (payload.replacePersistedReceiptIds) {
    ctx.persistedReceiptIds.clear();
    for (const id of payload.persistedReceiptIds) ctx.persistedReceiptIds.add(id);
  } else {
    for (const id of payload.addedPersistedReceiptIds) ctx.persistedReceiptIds.add(id);
  }
  if (payload.replacePersistedWorkflowLiveItemIds) {
    ctx.persistedWorkflowLiveItemIds.clear();
    for (const id of payload.persistedWorkflowLiveItemIds) ctx.persistedWorkflowLiveItemIds.add(id);
  } else {
    for (const id of payload.addedPersistedWorkflowLiveItemIds) ctx.persistedWorkflowLiveItemIds.add(id);
  }

  ctx.registerSeedAliases(payload.scope);
  return ctx.dataset;
}
