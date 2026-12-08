import { AsyncLocalStorage } from "node:async_hooks";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { KernelLedgers } from "../contracts/kernel-ledgers.js";
import { DEFAULT_CAPABILITY_OUTCOME_WINDOW_DAYS } from "../capability-outcomes.js";
import type { EmbeddingProvider } from "../embedding.js";
import { projectScopedRows, type ActorRefs, type DbRecord, type ScopeRefs } from "./row-mappers.js";
import type { WorkflowTaskHydrationWindow } from "../data-lifecycle/orphan-task-receipts.js";
import type { RuntimeHydrationReadStatus } from "../store/hydration.js";
import {
  callerStoreDeadlineOrigin,
  createStoreDeadlineRace,
  noteStoreTableReadSucceeded,
  StoreDeadlineExceededError,
  type StoreDeadlineAbortOrigin
} from "../store/transient-retry.js";
import { refreshRowWindow, type SupabaseRefreshInput, type SupabaseRefreshSectionName } from "./refresh-config.js";
import { supabaseTimeoutMs } from "./runtime-config.js";
import type {
  AgentTemplate,
  AgentTemplateVersion,
  CapabilityRecipe,
  CapabilityRecipeVersion,
  HubDataset,
  ShareableResourceKind,
  UUID
} from "../types.js";

export type TrackedWriteOutcome = "pending" | "succeeded" | "failed" | "skipped";

export interface TuningActivationPersistenceAttempt {
  receipt?: number;
  consumption?: number;
  version?: number;
  superseded: Map<UUID, number>;
  override?: number;
}

/**
 * Structural view of the PostgREST filter builder passed to the select helpers. Only the
 * chainable filter calls the hydration reads actually use are declared, which keeps the
 * boundary typed without binding to generated database types (and stays compatible with
 * `noUncheckedIndexedAccess`, which an index-signature shape would trip).
 */
export interface SupabaseQueryBuilder {
  eq(column: string, value: unknown): SupabaseQueryBuilder;
  gt(column: string, value: unknown): SupabaseQueryBuilder;
  gte(column: string, value: unknown): SupabaseQueryBuilder;
  lte(column: string, value: unknown): SupabaseQueryBuilder;
  in(column: string, values: readonly unknown[]): SupabaseQueryBuilder;
  is(column: string, value: unknown): SupabaseQueryBuilder;
  or(filters: string): SupabaseQueryBuilder;
  order(column: string, options?: { ascending?: boolean }): SupabaseQueryBuilder;
  limit(count: number): SupabaseQueryBuilder;
}

export interface SupabaseStoreContext extends KernelLedgers {
  dataset: HubDataset;
  client: SupabaseClient;
  seed: HubDataset;
  retrievalEmbeddingProvider: EmbeddingProvider;
  idAliases: Map<string, string>;
  tuningOverrideProposalWriteSequences: Map<string, number>;
  /** Receipt id -> write sequence of its most recently enqueued persistReceipt (see supabase-store). */
  receiptWriteSequences: Map<string, number>;
  tuningActivationAttempts: Map<UUID, TuningActivationPersistenceAttempt>;
  trackedWriteOutcomes: Map<number, TrackedWriteOutcome>;
  retainTrackedWriteOutcome(sequence: number): void;
  releaseTrackedWriteOutcome(sequence: number): void;
  readonly queuedWriteSequence: number;
  materializedSessions: Set<string>;
  persistedReceiptIds: Set<string>;
  persistedWorkflowLiveItemIds: Set<string>;
  retrievalEnsureCompletedAt: Map<string, number>;
  recipeImportCapture: { recipe?: CapabilityRecipe; version?: CapabilityRecipeVersion } | undefined;
  agentTemplateImportCapture: { template?: AgentTemplate; version?: AgentTemplateVersion } | undefined;
  enqueue(action: () => Promise<void>, options?: { nonFatal?: boolean; dependsOn?: number[]; dependencyLabel?: string; origin?: string; onSkipped?: () => void }): number;
  selectRows(table: string, columns: string, build: (query: any) => any): Promise<DbRecord[]>;
  selectWindowedRows(
    table: string,
    columns: string,
    build: (query: any) => any,
    options?: { limit?: number; orderColumn?: string; warnOnFull?: boolean }
  ): Promise<DbRecord[]>;
  selectRowsPaged(table: string, columns: string, build: (query: any) => any, pageSize?: number): Promise<DbRecord[]>;
  /** Account for rows this refresh already read as if `selectWindowedRows` had returned them. */
  adoptWindowedRows(table: string, rows: DbRecord[], options?: { limit?: number; warnOnFull?: boolean }): DbRecord[];
  recordStoreRead(table: string, op: "select" | "rpc"): void;
  recordStoreWrite(table: string, op: "insert" | "upsert" | "update" | "delete" | "rpc"): void;
  isMissingTableError(error: unknown): boolean;
  withActiveRefreshAbortSignal<T>(query: T, requestSignal?: AbortSignal): T;
  runWithActiveRefreshAbortSignal<T>(signal: AbortSignal, run: () => T): T;
  runWithActiveReadDeadline<T>(deadline: SupabaseReadDeadlineContext, run: () => T): T;
  upsert(table: string, row: DbRecord, onConflict?: string, options?: { ignoreDuplicates?: boolean }): Promise<void>;
  resolveAlias(value: UUID): UUID;
  resolveScope(workspaceRef: UUID, projectRef?: UUID): Promise<ScopeRefs>;
  resolveActorRefs(record: { workspaceId: UUID; projectId?: UUID; actorId: UUID }): Promise<ActorRefs>;
  resolveOptionalActorId(record: { workspaceId: UUID; projectId?: UUID; actorId?: UUID }): Promise<UUID | null>;
  resolveSessionId(scope: ScopeRefs, actorId: UUID, sessionId?: UUID): Promise<UUID | undefined>;
  resolvePersistedReceiptId(value: UUID): UUID | undefined;
  resolvePersistedWorkflowLiveItemId(value: UUID): UUID | undefined;
  durableWorkflowTaskId(value: UUID): UUID;
  durableWorkflowScheduleId(value: UUID): UUID;
  activeRefreshAbortSignal: AbortSignal | undefined;
  activeHydrationReadStatuses: RuntimeHydrationReadStatus[] | undefined;
  activeRefreshQuietDegrade: boolean;
  readonly effectiveQueryTimeoutMs: number;
  lastHydrationDegrade: { facets: SupabaseRefreshSectionName[]; at: string; reason?: string; windowSaturated: string[] } | undefined;
  flush(options?: { signal?: AbortSignal }): Promise<void>;
  registerSeedAliases(scope: ScopeRefs): void;
  recordHydrationTableStatus(status: RuntimeHydrationReadStatus): void;
  selectRecentEventRows(
    table: string,
    columns: string,
    build: (query: SupabaseQueryBuilder) => SupabaseQueryBuilder,
    options?: { window?: number; pageSize?: number }
  ): Promise<DbRecord[]>;
  /** Exhaustion needs a same-response exact count or an empty continuation tail, never a short page alone. */
  selectExhaustiveNewestRows(
    table: string,
    columns: string,
    build: (query: SupabaseQueryBuilder) => SupabaseQueryBuilder,
    options: { window: number }
  ): Promise<{ rows: DbRecord[]; exhausted: boolean; totalCount?: number }>;
  selectWindowedRowsIfTableExists(
    table: string,
    columns: string,
    build: (query: SupabaseQueryBuilder) => SupabaseQueryBuilder,
    options?: { limit?: number; orderColumn?: string; warnOnFull?: boolean }
  ): Promise<DbRecord[]>;
  selectWorkflowTaskHydrationRows(workspaceId: UUID, columns: string, projectId: UUID | undefined, refreshNow: string): Promise<DbRecord[]>;
  /**
   * TARGETED read of the A18 orphan population: every `workflow_tasks` row in the exact scope
   * whose `receipt_id IS NULL`. Deliberately independent of the hydration diet — no status
   * filter, no `updated_at` cutoff, no row window — because the orphans are old terminal rows
   * that a hydrated read structurally cannot reach. Paged, and ordered by creation instant so a
   * plan built from it is byte-stable.
   */
  selectOrphanWorkflowTaskRows(workspaceId: UUID, projectId: UUID | undefined): Promise<DbRecord[]>;
  selectDelegationRecordHydrationRows(
    workspaceId: UUID,
    columns: string,
    projectId: UUID | undefined,
    refreshNow: string,
    preservedTasks: readonly DbRecord[]
  ): Promise<DbRecord[]>;
  selectApprovalRequestHydrationRows(workspaceId: UUID, projectId?: UUID): Promise<DbRecord[]>;
  selectRecentRunEventRows(workspaceId: UUID, projectId?: UUID, input?: SupabaseRefreshInput): Promise<DbRecord[]>;
  autoMarkSeatPrivate(input: {
    workspaceId: UUID;
    actorId?: UUID;
    resourceKind: ShareableResourceKind;
    resourceId: UUID;
    projectId?: UUID;
  }): void;
}

export interface SupabaseReadDeadlineContext {
  signal: AbortSignal;
  hydrationStartedAtMs: number;
  optionalHydrationBudgetMs?: number;
  abortOrigins?: readonly StoreDeadlineAbortOrigin[];
}

interface SupabaseStoreContextTarget extends SupabaseStoreContext {
  lastWorkflowTaskHydrationWindow?: WorkflowTaskHydrationWindow;
}

const WORKFLOW_TASK_NON_TERMINAL_STATUSES = ["waiting_agent", "waiting_approval", "running"] as const;
// `blocked` is terminal to task mutation, but it remains operator-actionable coordination state.
// Keep it complete just like the three live statuses; only settled outcomes age out.
const WORKFLOW_TASK_BLOCKED_STATUS = "blocked" as const;
const WORKFLOW_TASK_SETTLED_STATUSES = ["cancelled", "succeeded", "failed"] as const;
const WORKFLOW_TASK_SETTLED_STATUS_SET: ReadonlySet<string> = new Set(WORKFLOW_TASK_SETTLED_STATUSES);
// Preserve the prior status prefilter shape for the newest settled slice. The nested PostgREST
// filter below excludes blocked rows from that slice; blocked rows are paged completely above.
const WORKFLOW_TASK_TERMINAL_STATUSES = ["blocked", ...WORKFLOW_TASK_SETTLED_STATUSES] as const;
const OPEN_RUN_STATUSES = ["running", "waiting_approval", "blocked"] as const;
const OPEN_RUN_FILTER_CHUNK_SIZE = 100;
// PostgREST caps a single response anyway; this is the keyset page for the orphan walk.
const ORPHAN_WORKFLOW_TASK_PAGE_SIZE = 1000;
const DELEGATION_TASK_FILTER_CHUNK_SIZE = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_EXECUTION_CONTROL_TERMINAL_WINDOW_MS = 48 * 60 * 60 * 1000;

export function executionControlTerminalWindowMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SERAI_EXECUTION_CONTROL_TERMINAL_WINDOW_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_EXECUTION_CONTROL_TERMINAL_WINDOW_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : DEFAULT_EXECUTION_CONTROL_TERMINAL_WINDOW_MS;
}

export function executionControlTerminalCutoff(
  refreshNow: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return new Date(Date.parse(refreshNow) - executionControlTerminalWindowMs(env)).toISOString();
}

export function delegationRecordTerminalWindowMs(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(
    executionControlTerminalWindowMs(env),
    DEFAULT_CAPABILITY_OUTCOME_WINDOW_DAYS * DAY_MS
  );
}

export function delegationRecordTerminalCutoff(
  refreshNow: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return new Date(Date.parse(refreshNow) - delegationRecordTerminalWindowMs(env)).toISOString();
}

function postgrestIn(values: readonly string[]): string {
  return `(${values.join(",")})`;
}

export function recentSettledWorkflowTaskFilter(cutoff: string): string {
  return `and(status.in.${postgrestIn(WORKFLOW_TASK_SETTLED_STATUSES)},updated_at.gte.${cutoff})`;
}

export function oldOpenRunSettledWorkflowTaskFilter(openRunIds: readonly string[], cutoff: string): string {
  return `and(status.in.${postgrestIn(WORKFLOW_TASK_SETTLED_STATUSES)},run_id.in.${postgrestIn(openRunIds)},updated_at.lt.${cutoff})`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function isTimeoutLikeSelectError(error: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  const message = errorMessage(error);
  if (/timeout|timed out|abort/i.test(message)) return true;
  if (!error || typeof error !== "object" || !("cause" in error)) return false;
  return isTimeoutLikeSelectError((error as { cause?: unknown }).cause, depth + 1);
}

async function withSelectTimeoutContext<T>(
  table: string,
  select: () => Promise<T>,
  queryTimeoutMs: number,
  activeDeadline: SupabaseReadDeadlineContext | undefined
): Promise<T> {
  const startedAt = Date.now();
  const abortOrigins = activeDeadline?.abortOrigins
    ?? (activeDeadline
      ? [callerStoreDeadlineOrigin(activeDeadline.signal, activeDeadline.hydrationStartedAtMs)]
      : []);
  const race = createStoreDeadlineRace({
    phase: "query",
    abortOrigins,
    queryTimeoutMs,
    queryStartedAtMs: startedAt
  });
  try {
    const rows = await race.run(select);
    // This table served a bounded read, so any deterministic-breach streak held against it is
    // stale evidence and must not keep marking later timeouts terminal.
    noteStoreTableReadSucceeded(table);
    race.cleanup();
    return rows;
  } catch (error) {
    if (!isTimeoutLikeSelectError(error)) {
      race.cleanup();
      throw error;
    }
    const provenance = race.failureFallback(error);
    race.cleanup();
    throw new StoreDeadlineExceededError({
      table,
      ...provenance,
      provenanceSource: provenance,
      cause: error
    });
  }
}

/** Wrap only PostgREST builders, so repository RPCs and leaf writes share the queue's
 * dispatch boundary. The original builder (and its exact payload) stays alive while paused. */
type WriteDispatch = (query: any, operation: string) => Promise<unknown>;
const writeDispatchStorage = new AsyncLocalStorage<WriteDispatch>();
const dispatchClients = new WeakMap<SupabaseClient, SupabaseClient>();

export function runWithWriteDispatchContext<T>(dispatch: WriteDispatch, run: () => T): T {
  return writeDispatchStorage.run(dispatch, run);
}

export function withWriteDispatchContext(client: SupabaseClient): SupabaseClient {
  const existing = dispatchClients.get(client);
  if (existing) return existing;
  const wrap = (value: any, operation: string): any => {
    if (!value || typeof value !== "object") return value;
    return new Proxy(value, {
      get(target, key) {
        const member = Reflect.get(target, key, target);
        if (key === "then" && typeof member === "function") {
          return (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) =>
            (writeDispatchStorage.getStore()?.(target, operation) ?? Promise.resolve(target)).then(resolve, reject);
        }
        if (typeof member !== "function") return member;
        return (...args: unknown[]) => wrap(member.apply(target, args), operation);
      }
    });
  };
  const wrapped = new Proxy(client, {
    get(target, key) {
      const member = Reflect.get(target, key, target);
      if (key === "from" || key === "rpc") {
        return typeof member === "function"
          ? (...args: unknown[]) => wrap(member.apply(target, args), `${String(key)}:${String(args[0])}`)
          : member;
      }
      return typeof member === "function" ? member.bind(target) : member;
    }
  });
  // Scope caches key on client identity. Stores sharing a client must share this wrapper too;
  // their cancellation owners are isolated by AsyncLocalStorage, never a global signal.
  dispatchClients.set(client, wrapped);
  return wrapped;
}

export function createSupabaseStoreContext(store: unknown): SupabaseStoreContext {
  const target = store as SupabaseStoreContextTarget;
  const effectiveQueryTimeoutMs = supabaseTimeoutMs();
  const readDeadlineStorage = new AsyncLocalStorage<SupabaseReadDeadlineContext>();
  const selectWithContext = <T>(table: string, select: () => Promise<T>): Promise<T> =>
    withSelectTimeoutContext(table, select, effectiveQueryTimeoutMs, readDeadlineStorage.getStore());
  const selectRows: SupabaseStoreContext["selectRows"] = (table, columns, build) =>
    selectWithContext(table, () => target.selectRows(table, columns, build));
  const selectWindowedRows: SupabaseStoreContext["selectWindowedRows"] = (table, columns, build, options) =>
    selectWithContext(table, () => target.selectWindowedRows(table, columns, build, options));
  const selectRowsPaged: SupabaseStoreContext["selectRowsPaged"] = (table, columns, build, pageSize) =>
    selectWithContext(table, () => target.selectRowsPaged(table, columns, build, pageSize));
  const selectRecentEventRows: SupabaseStoreContext["selectRecentEventRows"] = (table, columns, build, options) =>
    selectWithContext(table, () => target.selectRecentEventRows(table, columns, build, options));
  const selectExhaustiveNewestRows: SupabaseStoreContext["selectExhaustiveNewestRows"] = (table, columns, build, options) =>
    selectWithContext(table, () => target.selectExhaustiveNewestRows(table, columns, build, options));
  const selectWindowedRowsIfTableExists: SupabaseStoreContext["selectWindowedRowsIfTableExists"] =
    (table, columns, build, options) =>
      selectWithContext(table, () => target.selectWindowedRowsIfTableExists(table, columns, build, options));
  const selectApprovalRequestHydrationRows: SupabaseStoreContext["selectApprovalRequestHydrationRows"] =
    (workspaceId, projectId) => selectWithContext(
      "approval_requests",
      () => target.selectApprovalRequestHydrationRows(workspaceId, projectId)
    );
  const selectRecentRunEventRows: SupabaseStoreContext["selectRecentRunEventRows"] =
    (workspaceId, projectId, input) => selectWithContext(
      "run_events",
      () => target.selectRecentRunEventRows(workspaceId, projectId, input)
    );
  const selectWorkflowTaskHydrationRows: SupabaseStoreContext["selectWorkflowTaskHydrationRows"] =
    async (workspaceId, columns, projectId, refreshNow) => {
      const terminalWindow = refreshRowWindow();
      const terminalCutoff = executionControlTerminalCutoff(refreshNow);
      const openRuns = await selectRowsPaged("runs", "id", (query) =>
        projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
          .in("status", OPEN_RUN_STATUSES)
          .order("updated_at", { ascending: true })
          .order("id", { ascending: true })
      );
      const openRunIds = openRuns
        .map((row) => String(row.id ?? ""))
        .filter(Boolean);
      const openRunIdChunks: string[][] = [];
      for (let index = 0; index < openRunIds.length; index += OPEN_RUN_FILTER_CHUNK_SIZE) {
        openRunIdChunks.push(openRunIds.slice(index, index + OPEN_RUN_FILTER_CHUNK_SIZE));
      }
      const selectOpenRunTerminalRows = async (): Promise<DbRecord[]> => {
        const rows: DbRecord[] = [];
        for (const runIds of openRunIdChunks) {
          rows.push(...await selectRowsPaged("workflow_tasks", columns, (query) =>
            projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
              .or(oldOpenRunSettledWorkflowTaskFilter(runIds, terminalCutoff))
              .order("updated_at", { ascending: true })
              .order("id", { ascending: true })
          ));
        }
        return rows;
      };
      const [nonTerminal, blocked, recentTerminal, openRunTerminal] = await Promise.all([
        selectRowsPaged("workflow_tasks", columns, (query) =>
          projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
            .in("status", WORKFLOW_TASK_NON_TERMINAL_STATUSES)
            .order("updated_at", { ascending: true })
            .order("id", { ascending: true })
        ),
        selectRowsPaged("workflow_tasks", columns, (query) =>
          projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
            .eq("status", WORKFLOW_TASK_BLOCKED_STATUS)
            .order("updated_at", { ascending: true })
            .order("id", { ascending: true })
        ),
        selectWindowedRows("workflow_tasks", columns, (query) =>
          projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
            .in("status", WORKFLOW_TASK_TERMINAL_STATUSES)
            .or(recentSettledWorkflowTaskFilter(terminalCutoff)),
          { limit: terminalWindow, orderColumn: "updated_at" }
        ),
        selectOpenRunTerminalRows()
      ]);
      const rowsById = new Map<string, DbRecord>();
      for (const row of [...nonTerminal, ...blocked, ...recentTerminal, ...openRunTerminal]) {
        rowsById.set(String(row.id), row);
      }
      const rows = [...rowsById.values()];
      target.lastWorkflowTaskHydrationWindow = {
        nonTerminalRows: rows.filter((row) => !WORKFLOW_TASK_SETTLED_STATUS_SET.has(String(row.status))).length,
        terminalRows: rows.filter((row) => WORKFLOW_TASK_SETTLED_STATUS_SET.has(String(row.status))).length,
        terminalWindow,
        terminalTruncated: recentTerminal.length === terminalWindow,
        // The date floor travels with the window because it, not the row count, is what makes
        // this read partial: `recentSettledWorkflowTaskFilter` drops every task that settled
        // before the cutoff no matter how large `terminalWindow` is, so `terminalTruncated:
        // false` proves only that the window did not fill — never that the relation was seen.
        terminalCutoff
      };
      return rows;
    };
  const selectOrphanWorkflowTaskRows: SupabaseStoreContext["selectOrphanWorkflowTaskRows"] =
    async (workspaceId, projectId) => {
      // KEYSET-paged on (created_at, id), not offset-paged. The predicate is `receipt_id IS
      // NULL`, which a concurrent repair mutates: under `.range()` every repaired row shifts the
      // remaining rows one slot left, so a later page silently skips as many rows as were
      // repaired mid-walk — an under-count, never a wrong repair, but an under-count that would
      // let a "complete" scan miss orphans. A cursor built from the last row already returned
      // cannot shift: a row repaired behind the cursor simply stops matching, and one ahead of
      // it is still reached. (created_at, id) is total because id is the primary key.
      const rows: DbRecord[] = [];
      let cursor: { createdAt: string; id: string } | undefined;
      for (;;) {
        const page = await selectRows("workflow_tasks", "*", (query) => {
          // EXACT project scope, not `projectScopedRows`: the orphan detector is an exact-scope
          // repair, so a project plan must not enumerate workspace-global rows it cannot repair.
          // `*` rather than the hydration column set: the repair writes the row back through
          // `persistWorkflowTask`, and a projection would round-trip unread columns to null.
          const scoped = (projectId ? query.eq("project_id", projectId) : query.is("project_id", null))
            .eq("workspace_id", workspaceId)
            .is("receipt_id", null);
          return (cursor
            ? scoped.gte("created_at", cursor.createdAt).or(
                `created_at.gt.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},id.gt.${cursor.id})`
              )
            : scoped)
            .order("created_at", { ascending: true })
            .order("id", { ascending: true })
            .limit(ORPHAN_WORKFLOW_TASK_PAGE_SIZE);
        });
        rows.push(...page);
        if (page.length < ORPHAN_WORKFLOW_TASK_PAGE_SIZE) return rows;
        const last = page[page.length - 1];
        const createdAt = last?.created_at;
        const id = last?.id;
        // Missing cursor columns are a projection bug, not a data condition. Throwing beats
        // returning a short list that the caller would report as a complete scan.
        if (typeof createdAt !== "string" || typeof id !== "string") {
          throw new Error("workflow_tasks orphan keyset page is missing its (created_at,id) cursor.");
        }
        cursor = { createdAt, id };
      }
    };
  const selectDelegationRecordHydrationRows: SupabaseStoreContext["selectDelegationRecordHydrationRows"] =
    async (workspaceId, columns, projectId, refreshNow, preservedTasks) => {
      const terminalCutoff = delegationRecordTerminalCutoff(refreshNow);
      const recentTerminalPromise = selectRowsPaged("delegation_records", columns, (query) =>
        projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
          .in("status", WORKFLOW_TASK_SETTLED_STATUSES)
          .or(recentSettledWorkflowTaskFilter(terminalCutoff))
          .order("updated_at", { ascending: true })
          .order("id", { ascending: true })
      );
      const taskIds = preservedTasks
        .map((row) => String(row.id ?? ""))
        .filter(Boolean);
      const taskIdChunks: string[][] = [];
      for (let index = 0; index < taskIds.length; index += DELEGATION_TASK_FILTER_CHUNK_SIZE) {
        taskIdChunks.push(taskIds.slice(index, index + DELEGATION_TASK_FILTER_CHUNK_SIZE));
      }
      const [recentTerminal, attachedTaskChunks] = await Promise.all([
        recentTerminalPromise,
        Promise.all(taskIdChunks.map((taskIdChunk) =>
          selectRowsPaged("delegation_records", columns, (query) =>
          projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
            .in("task_id", taskIdChunk)
            .order("updated_at", { ascending: true })
            .order("id", { ascending: true })
          )
        ))
      ]);
      const attachedToPreservedTasks = attachedTaskChunks.flat();
      const rowsById = new Map<string, DbRecord>();
      for (const row of [...recentTerminal, ...attachedToPreservedTasks]) {
        rowsById.set(String(row.id), row);
      }
      return [...rowsById.values()];
    };
  return {
    dataset: target.dataset,
    client: target.client,
    seed: target.seed,
    retrievalEmbeddingProvider: target.retrievalEmbeddingProvider,
    idAliases: target.idAliases,
    tuningOverrideProposalWriteSequences: target.tuningOverrideProposalWriteSequences,
    receiptWriteSequences: target.receiptWriteSequences,
    tuningActivationAttempts: target.tuningActivationAttempts,
    trackedWriteOutcomes: target.trackedWriteOutcomes,
    retainTrackedWriteOutcome: (sequence) => target.retainTrackedWriteOutcome(sequence),
    releaseTrackedWriteOutcome: (sequence) => target.releaseTrackedWriteOutcome(sequence),
    get queuedWriteSequence() {
      return target.queuedWriteSequence;
    },
    materializedSessions: target.materializedSessions,
    persistedReceiptIds: target.persistedReceiptIds,
    persistedWorkflowLiveItemIds: target.persistedWorkflowLiveItemIds,
    retrievalEnsureCompletedAt: target.retrievalEnsureCompletedAt,
    get recipeImportCapture() {
      return target.recipeImportCapture;
    },
    set recipeImportCapture(value) {
      target.recipeImportCapture = value;
    },
    get agentTemplateImportCapture() {
      return target.agentTemplateImportCapture;
    },
    set agentTemplateImportCapture(value) {
      target.agentTemplateImportCapture = value;
    },
    enqueue: (action, options) => target.enqueue(action, options),
    selectRows,
    selectWindowedRows,
    selectRowsPaged,
    adoptWindowedRows: (...args) => target.adoptWindowedRows(...args),
    recordStoreRead: (...args) => target.recordStoreRead(...args),
    recordStoreWrite: (...args) => target.recordStoreWrite(...args),
    isMissingTableError: (...args) => target.isMissingTableError(...args),
    withActiveRefreshAbortSignal: (...args) => target.withActiveRefreshAbortSignal(...args),
    runWithActiveRefreshAbortSignal: (...args) => target.runWithActiveRefreshAbortSignal(...args),
    runWithActiveReadDeadline: (deadline, run) => readDeadlineStorage.run(deadline, run),
    upsert: (...args) => target.upsert(...args),
    resolveAlias: (...args) => target.resolveAlias(...args),
    resolveScope: (...args) => target.resolveScope(...args),
    resolveActorRefs: (...args) => target.resolveActorRefs(...args),
    resolveOptionalActorId: (...args) => target.resolveOptionalActorId(...args),
    resolveSessionId: (...args) => target.resolveSessionId(...args),
    resolvePersistedReceiptId: (...args) => target.resolvePersistedReceiptId(...args),
    resolvePersistedWorkflowLiveItemId: (...args) => target.resolvePersistedWorkflowLiveItemId(...args),
    durableWorkflowTaskId: (...args) => target.durableWorkflowTaskId(...args),
    durableWorkflowScheduleId: (...args) => target.durableWorkflowScheduleId(...args),
    flush: (options) => target.flush(options),
    registerSeedAliases: (scope) => target.registerSeedAliases(scope),
    recordHydrationTableStatus: (status) => target.recordHydrationTableStatus(status),
    selectRecentEventRows,
    selectExhaustiveNewestRows,
    selectWindowedRowsIfTableExists,
    selectWorkflowTaskHydrationRows,
    selectOrphanWorkflowTaskRows,
    selectDelegationRecordHydrationRows,
    selectApprovalRequestHydrationRows,
    selectRecentRunEventRows,
    autoMarkSeatPrivate: (input) => target.autoMarkSeatPrivate(input),
    get activeRefreshAbortSignal() {
      return target.activeRefreshAbortSignal;
    },
    set activeRefreshAbortSignal(value) {
      target.activeRefreshAbortSignal = value;
    },
    get activeHydrationReadStatuses() {
      return target.activeHydrationReadStatuses;
    },
    set activeHydrationReadStatuses(value) {
      target.activeHydrationReadStatuses = value;
    },
    get activeRefreshQuietDegrade() {
      return target.activeRefreshQuietDegrade;
    },
    set activeRefreshQuietDegrade(value) {
      target.activeRefreshQuietDegrade = value;
    },
    effectiveQueryTimeoutMs,
    get lastHydrationDegrade() {
      return target.lastHydrationDegrade;
    },
    set lastHydrationDegrade(value) {
      target.lastHydrationDegrade = value;
    },
    appendReceipt: (...args) => target.appendReceipt(...args),
    appendResourceVersion: (...args) => target.appendResourceVersion(...args),
    createResourceVersion: (...args) => target.createResourceVersion(...args),
    createFeatureCheckpoint: (...args) => target.createFeatureCheckpoint(...args),
    appendRun: (...args) => target.appendRun(...args),
    appendRunEvent: (...args) => target.appendRunEvent(...args),
    startRun: (...args) => target.startRun(...args),
    recordRunEvent: (...args) => target.recordRunEvent(...args),
    finishRun: (...args) => target.finishRun(...args),
    failRun: (...args) => target.failRun(...args),
    cancelRun: (...args) => target.cancelRun(...args),
    appendApproval: (...args) => target.appendApproval(...args),
    requestApproval: (...args) => target.requestApproval(...args),
    consumeApproval: (...args) => target.consumeApproval(...args),
    reserveApprovalConsumption: target.reserveApprovalConsumption
      ? (...args) => target.reserveApprovalConsumption!(...args)
      : undefined,
    releaseApprovalConsumption: (...args) => target.releaseApprovalConsumption(...args),
    releaseApprovalConsumptionReservation: target.releaseApprovalConsumptionReservation
      ? (...args) => target.releaseApprovalConsumptionReservation!(...args)
      : undefined,
    decideApproval: (...args) => target.decideApproval(...args),
    expireApproval: (...args) => target.expireApproval(...args),
    listPendingApprovals: (...args) => target.listPendingApprovals(...args),
    appendWorkflowLiveItem: (...args) => target.appendWorkflowLiveItem(...args),
    appendWarRoomEvent: (...args) => target.appendWarRoomEvent(...args),
    emitWarRoomEvent: (...args) => target.emitWarRoomEvent(...args),
    appendPolicyDecisionEvent: (...args) => target.appendPolicyDecisionEvent(...args),
    appendOwnerElevationGrant: (...args) => target.appendOwnerElevationGrant(...args)
  };
}
