import {
  delegationProgressCollisionResult,
  delegationProgressReplayMatches,
  isDelegationProgressDelegateAuthor,
  noteDelegationProgressForLoadedTaskOnStore,
  type DelegationProgressNoteStore,
  type NoteDelegationProgressInput,
  type NoteDelegationProgressResult
} from "../../delegation-messages.js";
import {
  POINT_OPERATION_MESSAGES,
  isPointOperationUnavailableError,
  type PointOpResult,
  type TaskNotePointValue,
  type TaskStatusPointValue,
  type TaskWritePointValue
} from "../../point-operations.js";
import {
  type ClaimWorkflowTaskInput,
  type CompleteWorkflowTaskInput,
  type CreateWorkflowTaskResult,
  type ReadWorkflowTaskInput,
  workflowTaskCompletionQuestionGuardError
} from "../../workflow-runs.js";
import { isTransientStoreError } from "../../store/transient-retry.js";
import { buildRunEventRecord, nextRunEventSequence } from "../../run-events.js";
import type { DelegationMessage, DelegationRecord, RunEventRecord, RunRecord, WorkflowTask } from "../../types.js";
import type { SupabaseQueryBuilder, SupabaseStoreContext } from "../context.js";
import { mapApprovalRow } from "./approvals.js";
import { mapDelegationMessageRow, mapDelegationRecordRow } from "./delegation.js";
import { mapRunEventRow, mapRunRow } from "./runs.js";
import { mapWorkflowTaskRow } from "./workflow-tasks.js";
import { ensureReceiptsLoaded } from "./receipts.js";

interface SupabaseTaskPointStore {
  claimWorkflowTask(input: ClaimWorkflowTaskInput): CreateWorkflowTaskResult;
  claimWorkflowTaskAtomic?(input: ClaimWorkflowTaskInput): Promise<CreateWorkflowTaskResult>;
  completeWorkflowTask(input: CompleteWorkflowTaskInput): CreateWorkflowTaskResult;
  noteDelegationProgress(input: NoteDelegationProgressInput): NoteDelegationProgressResult;
  appendRunEvent?(event: RunEventRecord): RunEventRecord;
  emitWarRoomEvent?: NonNullable<DelegationProgressNoteStore["emitWarRoomEvent"]>;
  appendWorkflowTask?(task: WorkflowTask): WorkflowTask;
  appendDelegationRecord?(record: DelegationRecord): DelegationRecord;
  flush(): Promise<unknown>;
}

export interface LoadedTaskPointContext {
  task: WorkflowTask;
  delegation?: DelegationRecord;
  messages: DelegationMessage[];
  run?: RunRecord;
  runEvents: RunEventRecord[];
}

function upsertById<T extends { id: string }>(records: T[], record: T): void {
  const index = records.findIndex((item) => item.id === record.id);
  if (index >= 0) records[index] = record;
  else records.push(record);
}

function upsertRunEvent(records: RunEventRecord[], event: RunEventRecord): void {
  const keyedIndex = event.idempotencyKey
    ? records.findIndex(
        (item) => item.runId === event.runId && item.idempotencyKey === event.idempotencyKey
      )
    : -1;
  if (keyedIndex >= 0) {
    records[keyedIndex] = event;
    return;
  }
  upsertById(records, event);
}

function scopedPointQuery(
  ctx: SupabaseStoreContext,
  query: SupabaseQueryBuilder,
  input: Pick<ReadWorkflowTaskInput, "workspaceId" | "projectId">
): SupabaseQueryBuilder {
  let scoped = query.eq("workspace_id", ctx.resolveAlias(input.workspaceId));
  if (!input.projectId) return scoped.is("project_id", null);
  const projectId = ctx.resolveAlias(input.projectId);
  return scoped.or(`project_id.is.null,project_id.eq.${projectId}`);
}

/**
 * The retry verdict a point-op result carries, derived from the ERROR rather than stamped
 * `true`. `retryTransientPoint` replays an `unavailable` result whose `retryable !== false`, so
 * a hardcoded `true` made every point op retry blindly even once the store had declared the
 * failure terminal — the 12-blind-retries shape a deterministic budget breach produces. Both
 * halves are checked explicitly: the taxonomy verdict, and the producer's own terminal
 * disposition, so a carrier that is not an `Error` cannot smuggle an exhausted failure back
 * into the retry loop.
 */
function pointRetryableFromError(error: unknown): boolean {
  const disposition = error && typeof error === "object"
    ? (error as { retryDisposition?: unknown }).retryDisposition
    : undefined;
  if (disposition === "exhausted") return false;
  return isTransientStoreError(error);
}

function unavailable<T>(error: unknown, afterWrite = false): PointOpResult<T> {
  const message = afterWrite
    ? POINT_OPERATION_MESSAGES.taskWriteAmbiguous
    : POINT_OPERATION_MESSAGES.taskUnavailable;
  return {
    state: "unavailable",
    ...(afterWrite ? {} : { committed: false }),
    retryable: pointRetryableFromError(error),
    failure: `${message} ${error instanceof Error ? error.message : String(error)}`
  };
}

async function loadTaskPointContext(
  ctx: SupabaseStoreContext,
  input: ReadWorkflowTaskInput,
  options: { includeMessages?: boolean; includeRunContext?: boolean; runEventIdempotencyKey?: string } = {}
): Promise<PointOpResult<LoadedTaskPointContext>> {
  try {
    const taskRows = await ctx.selectRows("workflow_tasks", "*", (query: SupabaseQueryBuilder) =>
      scopedPointQuery(ctx, query.eq("id", ctx.durableWorkflowTaskId(input.taskId)), input).limit(1)
    );
    const taskRow = taskRows[0];
    if (!taskRow) return { state: "absent" };
    const task = mapWorkflowTaskRow(taskRow);
    upsertById(ctx.dataset.workflowTasks, task);

    const delegationPromise = ctx.selectRows("delegation_records", "*", (query: SupabaseQueryBuilder) =>
      scopedPointQuery(ctx, query.eq("task_id", task.id), input).limit(1)
    );
    const messagesPromise = options.includeMessages
      ? ctx.selectRows("delegation_messages", "*", (query: SupabaseQueryBuilder) =>
          scopedPointQuery(ctx, query.eq("task_id", task.id), input).order("created_at", { ascending: true })
        )
      : Promise.resolve([]);
    const runPromise = options.includeRunContext && task.runId
      ? ctx.selectRows("runs", "*", (query: SupabaseQueryBuilder) =>
          scopedPointQuery(ctx, query.eq("id", task.runId), input).limit(1)
        )
      : Promise.resolve([]);
    const siblingTasksPromise = options.includeRunContext && task.runId
      ? ctx.selectRows("workflow_tasks", "*", (query: SupabaseQueryBuilder) =>
          scopedPointQuery(ctx, query.eq("run_id", task.runId), input).order("created_at", { ascending: true })
        )
      : Promise.resolve([]);
    const runEventsPromise = options.includeRunContext && task.runId
      ? ctx.selectRows("run_events", "*", (query: SupabaseQueryBuilder) =>
          scopedPointQuery(ctx, query.eq("run_id", task.runId), input).order("sequence", { ascending: true })
        )
      : options.runEventIdempotencyKey && task.runId
        ? ctx.selectRows("run_events", "*", (query: SupabaseQueryBuilder) =>
            scopedPointQuery(
              ctx,
              query.eq("run_id", task.runId).eq("idempotency_key", options.runEventIdempotencyKey),
              input
            ).limit(1)
          )
        : Promise.resolve([]);
    const approvalPromise = task.approvalId
      ? ctx.selectRows("approval_requests", "*", (query: SupabaseQueryBuilder) =>
          scopedPointQuery(ctx, query.eq("id", task.approvalId), input).limit(1)
        )
      : Promise.resolve([]);

    const [delegationRows, messageRows, runRows, siblingTaskRows, runEventRows, approvalRows] = await Promise.all([
      delegationPromise,
      messagesPromise,
      runPromise,
      siblingTasksPromise,
      runEventsPromise,
      approvalPromise
    ]);
    const delegation = delegationRows[0] ? mapDelegationRecordRow(delegationRows[0]) : undefined;
    const messages = messageRows.map(mapDelegationMessageRow);
    const run = runRows[0] ? mapRunRow(runRows[0]) : undefined;
    const runEvents = runEventRows.map(mapRunEventRow);
    if (options.runEventIdempotencyKey && task.runId) {
      // This exact query is the durable replay authority. An empty result must evict a
      // same-key optimistic carrier left by an ambiguous/failed append so the retry cannot
      // acknowledge it as persisted and must dispatch append_run_event again.
      for (let index = ctx.dataset.runEvents.length - 1; index >= 0; index -= 1) {
        const event = ctx.dataset.runEvents[index];
        if (event?.runId === task.runId && event.idempotencyKey === options.runEventIdempotencyKey) {
          ctx.dataset.runEvents.splice(index, 1);
        }
      }
    }
    if (delegation) upsertById(ctx.dataset.delegationRecords, delegation);
    for (const message of messages) upsertById(ctx.dataset.delegationMessages, message);
    if (run) upsertById(ctx.dataset.runs, run);
    for (const sibling of siblingTaskRows.map(mapWorkflowTaskRow)) upsertById(ctx.dataset.workflowTasks, sibling);
    // A failed/ambiguous append can leave an optimistic same-key carrier in the long-lived
    // dataset. The exact persisted row is authoritative for replay identity and replaces it.
    for (const event of runEvents) upsertRunEvent(ctx.dataset.runEvents, event);
    for (const row of approvalRows) upsertById(ctx.dataset.approvals, mapApprovalRow(row));

    return { state: "found", value: { task, delegation, messages, run, runEvents } };
  } catch (error) {
    if (!isPointOperationUnavailableError(error)) throw error;
    return unavailable(error);
  }
}

export async function readWorkflowTaskPoint(
  ctx: SupabaseStoreContext,
  input: ReadWorkflowTaskInput
): Promise<PointOpResult<TaskStatusPointValue>> {
  const loaded = await loadTaskPointContext(ctx, input, { includeMessages: true });
  if (loaded.state !== "found" || !loaded.value) return loaded;
  return {
    state: "found",
    value: {
      task: loaded.value.task,
      delegation: loaded.value.delegation,
      messages: loaded.value.messages
    }
  };
}

/** Load only the named dialogue's task and replay dependencies before a synchronous write. */
export async function loadDelegationDialoguePoint(
  ctx: SupabaseStoreContext,
  input: {
    workspaceId: string;
    projectId?: string;
    actorId?: string;
    taskId?: string;
    messageId?: string;
    kind: "ask" | "answer" | "advise" | "ack";
    idempotencyKey?: string;
  }
): Promise<PointOpResult<LoadedTaskPointContext>> {
  try {
    const messageRows = input.messageId
      ? await ctx.selectRows("delegation_messages", "*", (query: SupabaseQueryBuilder) =>
          scopedPointQuery(ctx, query.eq("id", ctx.resolveAlias(input.messageId!)), input).limit(1)
        )
      : [];
    if (input.messageId && !messageRows[0]) return { state: "absent" };
    const targetMessage = messageRows[0] ? mapDelegationMessageRow(messageRows[0]) : undefined;
    const taskId = input.taskId ?? targetMessage?.taskId;
    if (!taskId) return { state: "absent" };
    const loaded = await loadTaskPointContext(ctx, { ...input, taskId }, { includeMessages: true });
    if (loaded.state !== "found" || !loaded.value) return loaded;
    const { task, messages } = loaded.value;
    // A previous snapshot may contain a stale same-key message. The task-keyed read is the
    // replay authority, including its empty result.
    ctx.dataset.delegationMessages = ctx.dataset.delegationMessages.filter((item) => item.taskId !== task.id);
    ctx.dataset.delegationMessages.push(...messages);
    if (task.runId) {
      const runRows = await ctx.selectRows("runs", "*", (query: SupabaseQueryBuilder) =>
        scopedPointQuery(ctx, query.eq("id", task.runId!), input).limit(1)
      );
      const run = runRows[0] ? mapRunRow(runRows[0]) : undefined;
      if (run) upsertById(ctx.dataset.runs, run);
      else ctx.dataset.runs = ctx.dataset.runs.filter((item) => item.id !== task.runId);
      loaded.value.run = run;
    }
    const replayMessage = input.messageId
      ? messages.find((item) => item.id === ctx.resolveAlias(input.messageId!))
      : input.idempotencyKey
        ? messages.find((item) => item.kind === (input.kind === "ask" ? "question" : "guidance")
            && item.authorActorId === input.actorId && item.metadata?.idempotencyKey === input.idempotencyKey)
        : undefined;
    if (replayMessage) {
      await ensureReceiptsLoaded(ctx, [replayMessage.requestReceiptId, replayMessage.resolutionReceiptId]
        .filter((id): id is string => Boolean(id)));
      if ((input.kind === "ask" || input.kind === "advise") && task.runId) {
        const eventKey = input.kind === "ask"
          ? `delegation-question:${replayMessage.id}:asked`
          : `delegation-guidance:${replayMessage.id}:issued`;
        ctx.dataset.runEvents = ctx.dataset.runEvents.filter((event) =>
          event.runId !== task.runId || event.idempotencyKey !== eventKey
        );
        const eventRows = await ctx.selectRows("run_events", "*", (query: SupabaseQueryBuilder) =>
          scopedPointQuery(ctx, query.eq("run_id", task.runId!).eq("idempotency_key", eventKey), input).limit(1)
        );
        for (const row of eventRows) upsertRunEvent(ctx.dataset.runEvents, mapRunEventRow(row));
      }
    }
    return loaded;
  } catch (error) {
    if (!isPointOperationUnavailableError(error)) throw error;
    return unavailable(error);
  }
}

export async function claimWorkflowTaskPoint(
  ctx: SupabaseStoreContext,
  store: SupabaseTaskPointStore,
  input: ClaimWorkflowTaskInput
): Promise<PointOpResult<TaskWritePointValue>> {
  const loaded = await loadTaskPointContext(ctx, input, { includeRunContext: true });
  if (loaded.state === "absent") return { state: "absent", committed: false };
  if (loaded.state === "unavailable") {
    return { state: "unavailable", committed: false, retryable: loaded.retryable, failure: loaded.failure };
  }
  try {
    const value = store.claimWorkflowTaskAtomic
      ? await store.claimWorkflowTaskAtomic(input)
      : store.claimWorkflowTask(input);
    await ctx.flush();
    return { state: "found", value, committed: true };
  } catch (error) {
    if (!isPointOperationUnavailableError(error)) throw error;
    return unavailable(error, true);
  }
}

async function noteDelegationProgressForLoadedTask(
  ctx: SupabaseStoreContext,
  store: SupabaseTaskPointStore,
  task: WorkflowTask,
  input: NoteDelegationProgressInput
): Promise<NoteDelegationProgressResult> {
  // Test doubles and non-Supabase structural callers retain the legacy direct port. The real
  // Supabase store exposes appendRunEvent, whose append_run_event RPC is the authoritative
  // run-existence, terminal-state, and sequence allocator for this bounded point operation.
  if (!store.appendRunEvent) {
    const value = store.noteDelegationProgress(input);
    await ctx.flush();
    return value;
  }

  let eventQueued = false;
  let deferredWarRoom: Parameters<NonNullable<DelegationProgressNoteStore["emitWarRoomEvent"]>>[0] | undefined;
  let deferredTask: WorkflowTask | undefined;
  let deferredDelegation: DelegationRecord | undefined;
  const progressStore: DelegationProgressNoteStore = {
    snapshot: () => ctx.dataset,
    recordRunEvent: (eventInput) => {
      const duplicate = eventInput.idempotencyKey
        ? ctx.dataset.runEvents.find(
            (event) => event.runId === eventInput.runId && event.idempotencyKey === eventInput.idempotencyKey
          )
        : undefined;
      if (duplicate) return duplicate;
      eventQueued = true;
      return store.appendRunEvent!(
        buildRunEventRecord({
          ...eventInput,
          sequence: nextRunEventSequence(ctx.dataset, eventInput.runId)
        })
      );
    },
    ...(store.emitWarRoomEvent
      ? { emitWarRoomEvent: (eventInput) => { deferredWarRoom = eventInput; } }
      : {}),
    ...(store.appendWorkflowTask
      ? { appendWorkflowTask: (nextTask) => { deferredTask = nextTask; return nextTask; } }
      : {}),
    ...(store.appendDelegationRecord
      ? { appendDelegationRecord: (record) => { deferredDelegation = record; return record; } }
      : {})
  };
  let value = noteDelegationProgressForLoadedTaskOnStore(progressStore, input, task);

  // The Supabase queue deliberately continues with independent writes after a failure. Flush
  // the authoritative event alone before enqueuing any check-in/broadcast side effects, so a
  // rejected append can neither advance the task nor be mistaken for durable progress.
  if (eventQueued) {
    const optimisticEventId = value.runEvent?.id;
    await ctx.flush();
    if (
      input.idempotencyKey &&
      value.runEvent &&
      !delegationProgressReplayMatches(value.runEvent, task, input.actorId)
    ) {
      return delegationProgressCollisionResult(value.runEvent, task, input);
    }
    if (value.runEvent?.id !== optimisticEventId) value = { ...value, deduplicated: true };
  }
  if (deferredWarRoom) store.emitWarRoomEvent?.(deferredWarRoom);
  if (deferredTask) store.appendWorkflowTask?.(deferredTask);
  if (deferredDelegation) store.appendDelegationRecord?.(deferredDelegation);
  await ctx.flush();
  return value;
}

export async function noteDelegationProgressPoint(
  ctx: SupabaseStoreContext,
  store: SupabaseTaskPointStore,
  input: NoteDelegationProgressInput
): Promise<PointOpResult<TaskNotePointValue>> {
  const loaded = await loadTaskPointContext(ctx, input, { runEventIdempotencyKey: input.idempotencyKey });
  if (loaded.state === "absent") {
    return { state: "absent", committed: false, idempotencyKey: input.idempotencyKey };
  }
  if (loaded.state === "unavailable" || !loaded.value) {
    // The load-phase verdict travels with the result: re-stamping `true` here would put an
    // already-exhausted hydration failure straight back into retryWriteLoadUnavailable.
    return {
      state: "unavailable",
      committed: false,
      retryable: loaded.state === "unavailable" ? loaded.retryable : true,
      failure: loaded.failure,
      idempotencyKey: input.idempotencyKey
    };
  }
  const duplicate = input.idempotencyKey
    ? loaded.value.runEvents.find((event) => event.idempotencyKey === input.idempotencyKey)
    : undefined;
  if (duplicate) {
    if (!delegationProgressReplayMatches(duplicate, loaded.value.task, input.actorId)) {
      const value = delegationProgressCollisionResult(duplicate, loaded.value.task, input);
      return {
        state: "unavailable",
        value,
        committed: false,
        retryable: false,
        failure: value.failure,
        idempotencyKey: input.idempotencyKey
      };
    }
    // A prior flush can persist the progress event before the waiting_agent → running
    // task update. Retrying with the same key must finish that eligible delegate transition
    // instead of treating the partial prefix as the whole operation. Re-entering the shared
    // note path is safe: recordRunEvent reuses the hydrated duplicate, while the authorship
    // and approval gates remain centralized there.
    if (
      loaded.value.task.status === "waiting_agent" &&
      isDelegationProgressDelegateAuthor(loaded.value.task, input.actorId) &&
      delegationProgressReplayMatches(duplicate, loaded.value.task, input.actorId)
    ) {
      try {
        const value = await noteDelegationProgressForLoadedTask(ctx, store, loaded.value.task, input);
        if (value.idempotencyCollision) {
          return {
            state: "unavailable",
            value,
            committed: false,
            retryable: false,
            failure: value.failure,
            idempotencyKey: input.idempotencyKey
          };
        }
        return {
          state: "found",
          value: { ...value, deduplicated: true },
          committed: true,
          idempotencyKey: input.idempotencyKey
        };
      } catch (error) {
        if (!isPointOperationUnavailableError(error)) throw error;
        return { ...unavailable(error, true), idempotencyKey: input.idempotencyKey };
      }
    }
    return {
      state: "found",
      value: {
        runEvent: duplicate,
        checkedIn: loaded.value.task.status === "running",
        newlyCheckedIn: false,
        checkInStatus: loaded.value.task.status === "running" ? "already-checked-in" : "not-checked-in",
        progressRecorded: true,
        deduplicated: true
      },
      committed: true,
      idempotencyKey: input.idempotencyKey
    };
  }
  try {
    const value = await noteDelegationProgressForLoadedTask(ctx, store, loaded.value.task, input);
    if (value.idempotencyCollision) {
      return {
        state: "unavailable",
        value,
        committed: false,
        retryable: false,
        failure: value.failure,
        idempotencyKey: input.idempotencyKey
      };
    }
    return { state: "found", value, committed: true, idempotencyKey: input.idempotencyKey };
  } catch (error) {
    if (!isPointOperationUnavailableError(error)) throw error;
    return { ...unavailable(error, true), idempotencyKey: input.idempotencyKey };
  }
}

/**
 * Prime the ambient dataset with a task's delegation messages via the same keyed read the
 * completion point-op uses. Direct (non-point) completion callers — CLI `lane:done`, the MCP
 * native `hub.complete_workflow_task` executor — run this first so the shared blocking-questions
 * guard evaluates real message rows instead of an empty windowed projection (the original
 * B-2 no-op class). `absent` lets the direct call surface its own not-found error; `unavailable`
 * is fail-closed — the caller must refuse the completion, not proceed blind.
 */
export async function primeWorkflowTaskDialoguePoint(
  ctx: SupabaseStoreContext,
  input: ReadWorkflowTaskInput
): Promise<{ state: "found" | "absent" | "unavailable"; retryable?: boolean; failure?: string }> {
  const loaded = await loadTaskPointContext(ctx, input, { includeMessages: true });
  if (loaded.state === "absent") return { state: "absent" };
  if (loaded.state === "unavailable" || !loaded.value) {
    return {
      state: "unavailable",
      retryable: loaded.state === "unavailable" ? loaded.retryable : true,
      failure: loaded.failure
    };
  }
  return { state: "found" };
}

export async function completeWorkflowTaskPoint(
  ctx: SupabaseStoreContext,
  store: SupabaseTaskPointStore,
  input: CompleteWorkflowTaskInput
): Promise<PointOpResult<TaskWritePointValue>> {
  // Completion is a decision over BOTH the task and its open dialogue. The ordinary CLI
  // hydration diet is intentionally kernel-only, so this keyed read must request messages
  // explicitly; otherwise an empty cached projection would be mistaken for "no questions".
  const loaded = await loadTaskPointContext(ctx, input, {
    includeRunContext: true,
    includeMessages: true
  });
  if (loaded.state === "absent") return { state: "absent", committed: false, idempotencyKey: input.idempotencyKey };
  if (loaded.state === "unavailable" || !loaded.value) {
    // Same propagation as the note path: the loader owns the retry verdict, not this branch.
    return {
      state: "unavailable",
      committed: false,
      retryable: loaded.state === "unavailable" ? loaded.retryable : true,
      failure: loaded.failure,
      idempotencyKey: input.idempotencyKey
    };
  }
  if (["blocked", "cancelled", "succeeded", "failed"].includes(loaded.value.task.status)) {
    return {
      state: "found",
      value: { task: loaded.value.task },
      committed: true,
      failure: POINT_OPERATION_MESSAGES.alreadyTerminal,
      idempotencyKey: input.idempotencyKey
    };
  }
  const questionGuardError = workflowTaskCompletionQuestionGuardError(
    ctx.dataset,
    loaded.value.task,
    input.now ?? new Date().toISOString(),
    { status: input.status, messagesFacetVerified: true }
  );
  if (questionGuardError) {
    if (!isPointOperationUnavailableError(questionGuardError)) throw questionGuardError;
    return { ...unavailable(questionGuardError), idempotencyKey: input.idempotencyKey };
  }
  try {
    // The keyed read above JUST verified the message set; carry that attestation so the shared
    // store-level guard does not re-refuse on a stale full-hydration degraded stamp.
    const value = store.completeWorkflowTask({ ...input, messagesFacetVerified: true });
    await ctx.flush();
    return { state: "found", value, committed: true, idempotencyKey: input.idempotencyKey };
  } catch (error) {
    if (!isPointOperationUnavailableError(error)) throw error;
    return { ...unavailable(error, true), idempotencyKey: input.idempotencyKey };
  }
}
