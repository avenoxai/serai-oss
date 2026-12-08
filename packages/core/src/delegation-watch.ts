import { buildQuestionPacks, type QuestionPack } from "./delegation-question-packs.js";
import { rankAttentionItems } from "./attention-order.js";
import {
  listDelegationMessagesFromDataset,
  readDelegationMessageFromDataset,
  type ListDelegationMessagesResult,
  type ListDelegationMessagesInput,
  type ReadDelegationMessageInput
} from "./delegation-messages.js";
import { effectiveStatus, inScope } from "./delegation-messages-internal.js";
import {
  isTerminalRunStatus,
  runEventWindowBounds,
  runEventWindowBoundsForDelta,
  runEventWindowIsTruncated,
  runEventWindowRequiresResync,
  type RunEventDeltaWindowBounds
} from "./run-events.js";
import { sha256 } from "./receipt.js";
import { compareIsoInstants, isoInstantToEpochNanos, parseIsoInstant } from "./iso-instant.js";
import { executionReadDegradedFacet } from "./store/hydration.js";
import { StoreTemporarilyUnavailableError } from "./store/transient-retry.js";
import { knobNumber } from "./tuning/index.js";
import type { PointOpResult, TaskStatusPointValue } from "./point-operations.js";
import type {
  DelegationMessage,
  DelegationRecord,
  HubDataset,
  RunEventRecord,
  UUID,
  WorkflowTask
} from "./types.js";

function throwIfExecutionReadDegraded(dataset: HubDataset, subject: string): void {
  const degradedFacet = executionReadDegradedFacet(dataset);
  if (!degradedFacet) return;
  throw new StoreTemporarilyUnavailableError(
    `${subject} could not be read because the ${degradedFacet} facet failed to hydrate — retry; this is not a confirmed scope miss`
  );
}

/**
 * Minimal async authority port for delegation reads. Snapshot-backed stores keep their
 * zero-round-trip happy path; a caller that selected a local mirror may route only these
 * point methods to its live store without widening the read into a workspace hydrate.
 */
export interface DelegationAuthoritativeReadStore {
  snapshot(): HubDataset;
  /** In-memory/JSONL datasets are the authority; mirror/Supabase projections need point arbitration. */
  readonly capabilities?: { backendKind: string };
  /** True when a wrapper routes point reads to a system of record newer than its own snapshot. */
  readonly delegationPointReadsAuthoritative?: boolean;
  readWorkflowTaskPoint(input: { workspaceId: UUID; projectId?: UUID; taskId: UUID }): Promise<PointOpResult<TaskStatusPointValue>>;
  readDelegationMessagePoint(input: ReadDelegationMessageInput): Promise<PointOpResult<DelegationMessage>>;
}

function datasetIsAuthoritative(store: DelegationAuthoritativeReadStore): boolean {
  return store.capabilities?.backendKind === "in-memory";
}

/**
 * True only when this store's point read reaches an authority its own `snapshot()` can lag, so
 * arbitrating a NON-empty snapshot can actually change the answer.
 *
 * `supabase` has that shape directly: `SupabaseHubStore` holds a cached dataset and
 * routes `readWorkflowTaskPoint` to a remote `tool_call_receipts`/`workflow_tasks` point read
 * (supabase-store.ts `readWorkflowTaskPoint`), so a stale non-empty snapshot really can hide a
 * newer committed message. A wrapper can also declare the same topology explicitly when its
 * snapshot comes from a mirror but its point methods are routed to the live system of record.
 *
 * Every other backend answers the point read from the SAME dataset `snapshot()` returns:
 * `MirrorSnapshotStore`, `JsonlHubStore` and `SqliteHubStore` all inherit
 * `InMemoryHubStore.readWorkflowTaskPoint`, which scans `this.dataset`. Arbitrating there would
 * substitute the stale snapshot for itself — a read that costs a scan and buys nothing. The
 * mirror's staleness is closed by the sync drain that rewrites the snapshot, not by this read;
 * `MirrorSnapshotStore`'s class doc deliberately forbids network I/O on the hot path, so a
 * durable point read cannot be introduced there either. Pretending otherwise is what made the
 * first version of this guard a production no-op.
 */
function pointReadOutrunsSnapshot(store: DelegationAuthoritativeReadStore): boolean {
  return store.capabilities?.backendKind === "supabase" || store.delegationPointReadsAuthoritative === true;
}

/**
 * Public form of the predicate above, for polling callers that must decide whether a snapshot
 * REFRESH buys them anything before the next keyed read.
 *
 * SP-8: `hub task ask --wait` re-read its question through `readDelegationMessageFromStore` (a
 * keyed `delegation_messages` point read on Supabase) and THEN re-hydrated the workspace facet
 * diet on every tick. On a store whose point read already outruns the snapshot, that hydration
 * can only produce rows the keyed read is about to overrule — so the loop paid a full
 * kernel+execution window (the `sessions` window at supabase/refresh.ts, runs, workflow_tasks,
 * delegation_messages, run_events, war_room_events) per poll for an answer it never consulted.
 * A wait loop stalled behind that hydration prints nothing while the TTL it promised runs out.
 *
 * When this returns false the snapshot IS the read (JSONL/mirror/in-memory), so a polling caller
 * must keep refreshing or it will never observe a peer's write.
 */
export function delegationPointReadOutrunsSnapshot(
  store: Pick<DelegationAuthoritativeReadStore, "capabilities" | "delegationPointReadsAuthoritative">
): boolean {
  return pointReadOutrunsSnapshot(store as DelegationAuthoritativeReadStore);
}

function taskPointValueFromDataset(
  dataset: HubDataset,
  input: { workspaceId: UUID; projectId?: UUID; taskId: UUID }
): TaskStatusPointValue | undefined {
  const task = (dataset.workflowTasks ?? []).find((item) => item.id === input.taskId && inScope(item, input));
  if (!task) return undefined;
  return {
    task,
    delegation: (dataset.delegationRecords ?? []).find((item) => item.taskId === task.id && inScope(item, input)),
    messages: (dataset.delegationMessages ?? [])
      .filter((item) => item.taskId === task.id && inScope(item, input))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
  };
}

function unavailablePointRead(operation: string, subject: string, failure?: string): never {
  throw new StoreTemporarilyUnavailableError(failure ?? `${subject} point read returned no value`, {
    operation
  });
}

/** Snapshot-first task read whose miss is authoritative only after the keyed point read. */
export async function readDelegationTaskFromStore(
  store: DelegationAuthoritativeReadStore,
  input: { workspaceId: UUID; projectId?: UUID; taskId: UUID }
): Promise<TaskStatusPointValue> {
  const dataset = store.snapshot();
  const snapshotValue = taskPointValueFromDataset(dataset, input);
  if (snapshotValue) return snapshotValue;

  if (datasetIsAuthoritative(store)) {
    // No keyed read can arbitrate here, so 5eac01df's conversion is the only guard.
    throwIfExecutionReadDegraded(dataset, `workflow task ${input.taskId}`);
    throw new Error(`Workflow task ${input.taskId} not found in scope.`);
  }
  const point = await store.readWorkflowTaskPoint(input);
  if (point.state === "found" && point.value) return point.value;
  // Degradation is only a verdict once the keyed read has failed to answer: an unrelated
  // execution-family facet timeout must never fail a read the point op could still serve.
  throwIfExecutionReadDegraded(dataset, `workflow task ${input.taskId}`);
  if (point.state === "absent") {
    throw new Error(`Workflow task ${input.taskId} not found in scope.`);
  }
  return unavailablePointRead("read-delegation-task", `workflow task ${input.taskId}`, point.failure);
}

export interface ListDelegationMessagesFromStoreResult extends ListDelegationMessagesResult {
  /** Present for a task-keyed read, including when the task existed only authoritatively. */
  task?: WorkflowTask;
  delegation?: DelegationRecord;
}

/**
 * Snapshot-first message list. Backends whose snapshot IS their point-read source keep the
 * non-empty fast path. A backend with a genuinely remote point read (Supabase) always arbitrates
 * through it: a non-empty snapshot there is still allowed to lag a newer committed message, so
 * presence alone is not freshness evidence.
 */
export async function listDelegationMessagesFromStore(
  store: DelegationAuthoritativeReadStore,
  input: ListDelegationMessagesInput
): Promise<ListDelegationMessagesFromStoreResult> {
  const dataset = store.snapshot();
  const snapshotResult = listDelegationMessagesFromDataset(dataset, input);
  if (!input.taskId) return snapshotResult;

  const snapshotTask = taskPointValueFromDataset(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    taskId: input.taskId
  });
  if (snapshotTask && snapshotResult.messages.length > 0 && !pointReadOutrunsSnapshot(store)) {
    return { ...snapshotResult, task: snapshotTask.task, delegation: snapshotTask.delegation };
  }

  if (datasetIsAuthoritative(store)) {
    throwIfExecutionReadDegraded(dataset, `delegation messages for workflow task ${input.taskId}`);
    if (!snapshotTask) throw new Error(`Workflow task ${input.taskId} not found in scope.`);
    return { ...snapshotResult, task: snapshotTask.task, delegation: snapshotTask.delegation };
  }
  const point = await store.readWorkflowTaskPoint({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    taskId: input.taskId
  });
  if (point.state !== "found" || !point.value) {
    throwIfExecutionReadDegraded(dataset, `delegation messages for workflow task ${input.taskId}`);
    if (point.state === "absent") {
      throw new Error(`Workflow task ${input.taskId} not found in scope.`);
    }
    return unavailablePointRead("list-delegation-messages", `workflow task ${input.taskId}`, point.failure);
  }

  const authoritativeDataset: HubDataset = {
    ...dataset,
    workflowTasks: [point.value.task],
    delegationRecords: point.value.delegation ? [point.value.delegation] : [],
    delegationMessages: point.value.messages
  };
  return {
    ...listDelegationMessagesFromDataset(authoritativeDataset, input),
    task: point.value.task,
    delegation: point.value.delegation
  };
}

/** Snapshot-first message read whose undefined result is authoritatively confirmed. */
export async function readDelegationMessageFromStore(
  store: DelegationAuthoritativeReadStore,
  input: ReadDelegationMessageInput
): Promise<DelegationMessage | undefined> {
  const dataset = store.snapshot();
  const snapshotMessage = readDelegationMessageFromDataset(dataset, input);
  if (snapshotMessage && !pointReadOutrunsSnapshot(store)) return snapshotMessage;

  if (datasetIsAuthoritative(store)) {
    throwIfExecutionReadDegraded(dataset, `delegation message ${input.messageId}`);
    return undefined;
  }
  const point = await store.readDelegationMessagePoint(input);
  if (point.state !== "found" || !point.value) {
    throwIfExecutionReadDegraded(dataset, `delegation message ${input.messageId}`);
    if (point.state === "absent") return undefined;
    return unavailablePointRead("read-delegation-message", `delegation message ${input.messageId}`, point.failure);
  }
  const nowMs = input.now ? Date.parse(input.now) : undefined;
  const status = effectiveStatus(point.value, nowMs);
  return status === point.value.status ? point.value : { ...point.value, status };
}

// ---------------------------------------------------------------------------
// watch (pure attention computation — the CLI loop re-reads + calls this per tick)
// ---------------------------------------------------------------------------

export interface DelegationWatchInput {
  workspaceId: UUID;
  projectId?: UUID;
  /** The watching orchestrator: attention is computed over tasks this actor created. */
  actorId: UUID;
  /** Watch one delegation run (sequence cursor) — omit to watch all delegated tasks (time cursor). */
  runId?: UUID;
  /** Per-run sequence cursor (requires runId): only events with a higher sequence count as new. */
  sinceSequence?: number;
  /** Run-mode task snapshot cursor, independent of sealed run-event sequences. */
  sinceTaskCompletion?: string;
  /** Time cursor for the all-tasks mode: only transitions/events after this ISO instant count. */
  sinceTime?: string;
  /**
   * Liveness: minutes a delegate may go with NO hub contact after the delegation was created
   * before its task counts as stalled (kind "never-checked-in"). A delegate that dies before
   * its first hub call produces no events — absence of signal is itself the signal. Off when
   * omitted.
   */
  checkinTimeoutMinutes?: number;
  /**
   * Liveness: minutes of delegate silence AFTER first contact before its task counts as
   * stalled (kind "silent"). Any new delegate-authored event starts a fresh episode. Off when
   * omitted — long reasoning turns are legitimately silent, so choose a generous threshold.
   */
  silenceTimeoutMinutes?: number;
  now?: string;
}

export type DelegationWatchReason = "question" | "completion" | "stalled" | "none";

export interface DelegationStallReport {
  taskId: UUID;
  runId?: UUID;
  assignedActorId?: UUID;
  title: string;
  kind: "never-checked-in" | "silent";
  /**
   * When this stall episode began (createdAt + check-in timeout, or last delegate event +
   * silence timeout). Acts as the episode's virtual event time against the watch cursor, so a
   * relaunched watch does not re-wake on an episode it already reported.
   */
  stalledSince: string;
  lastDelegateEventAt?: string;
}

export interface DelegationWatchSignal {
  /** Original messages are retained; packs never resolve peers or grant authority. */
  questionPacks: QuestionPack[];
  attention: boolean;
  reason: DelegationWatchReason;
  /** Open questions on watched tasks, shared urgency then age/ID — excluding the watcher's own. */
  pendingQuestions: DelegationMessage[];
  /** Watched tasks that settled (succeeded/failed/blocked/cancelled) past the cursor. */
  completions: Array<Pick<WorkflowTask,
    "id" | "status" | "title" | "runId" | "assignedActorId" | "completedAt" | "cancelledAt" | "resultReceiptId"
  > & { safeResult?: Record<string, unknown> }>;
  /** Progress notes past the cursor (informational — never wakes on its own). */
  newProgress: RunEventRecord[];
  /**
   * Live watched tasks whose delegate looks dead (never checked in) or silent past the
   * threshold. Lists ALL current stalls for remediation context; only episodes that began
   * past the cursor wake the watcher (reason "stalled").
   */
  stalledTasks: DelegationStallReport[];
  /** Next sequence cursor (runId mode). */
  latestSequence?: number;
  /** Hash of the full visible terminal-task set lacking a visible result event, for run mode. */
  latestTaskCompletion?: string;
  /** No row pagination: changed task cursors replay this complete visible set, with stable IDs. */
  unsequencedCompletionCount?: number;
  /** Lowest sequence for this run still present in the hydrated snapshot. */
  earliestAvailableSequence?: number | null;
  /** True when this run's hydrated event window omits any durable sequence. */
  truncated?: boolean;
  /** True when per-run sequence continuity is provably broken for this caller's cursor. */
  resyncRequired?: boolean;
  /** Per-run window integrity for every run represented in an all-tasks tick delta. */
  runBounds?: Record<UUID, RunEventDeltaWindowBounds>;
  /** Next time cursor (all-tasks mode). */
  latestTime?: string;
}

const SETTLED_TASK_STATUSES = new Set<WorkflowTask["status"]>(["succeeded", "failed", "blocked", "cancelled"]);
export const DELEGATION_WATCH_SAFE_RESULT_MAX_BYTES = 16 * 1024;

const DELEGATION_SAFE_RESULT_STRING_MAX_BYTES = 2 * 1024;
const DELEGATION_SAFE_RESULT_ARRAY_MAX_ITEMS = 16;
const DELEGATION_SAFE_RESULT_MAX_DEPTH = 6;
const DELEGATION_SAFE_RESULT_METADATA_FIELDS: Record<string, true> = {
  truncated: true,
  originalBytes: true,
  droppedFields: true
};

/** Same literal as war-room.ts SAFE_ENVELOPE_TRUNCATED_FIELDS_FIELD; pinned equal by test. */
const STORED_TRUNCATION_MARKER_FIELD = "truncatedFields";

interface DelegationSafeResultDropCandidate {
  parent: Record<string, unknown>;
  key: string;
  path: string;
  bytes: number;
}

function truncateDelegationSafeResultString(
  value: string,
  maxBytes: number,
  encoder: TextEncoder
): string {
  const originalBytes = encoder.encode(value).byteLength;
  if (originalBytes <= maxBytes) return value;

  let low = 0;
  let high = value.length;
  let best = `…[+${originalBytes} bytes]`;
  while (low <= high) {
    const probe = Math.floor((low + high) / 2);
    let prefixEnd = probe;
    if (
      prefixEnd > 0 &&
      prefixEnd < value.length &&
      value.charCodeAt(prefixEnd - 1) >= 0xd800 &&
      value.charCodeAt(prefixEnd - 1) <= 0xdbff &&
      value.charCodeAt(prefixEnd) >= 0xdc00 &&
      value.charCodeAt(prefixEnd) <= 0xdfff
    ) {
      prefixEnd -= 1;
    }
    const prefix = value.slice(0, prefixEnd);
    const omittedBytes = originalBytes - encoder.encode(prefix).byteLength;
    const candidate = `${prefix}…[+${omittedBytes} bytes]`;
    if (encoder.encode(candidate).byteLength <= maxBytes) {
      best = candidate;
      low = probe + 1;
    } else {
      high = probe - 1;
    }
  }
  return best;
}

function compactDelegationSafeResultValue(
  value: unknown,
  path: string,
  depth: number,
  stringMaxBytes: number,
  encoder: TextEncoder,
  droppedFields: Set<string>
): unknown {
  if (typeof value === "string") {
    const compacted = truncateDelegationSafeResultString(value, stringMaxBytes, encoder);
    if (compacted !== value) droppedFields.add(path);
    return compacted;
  }
  if (value === null || typeof value !== "object") return value;

  if (Array.isArray(value)) {
    if (depth >= DELEGATION_SAFE_RESULT_MAX_DEPTH) {
      droppedFields.add(path);
      return { truncated: true, omittedItems: value.length };
    }
    const keptItems = value
      .slice(0, DELEGATION_SAFE_RESULT_ARRAY_MAX_ITEMS)
      .map((item, index) =>
        compactDelegationSafeResultValue(
          item,
          `${path}[${index}]`,
          depth + 1,
          stringMaxBytes,
          encoder,
          droppedFields
        )
      );
    if (value.length > DELEGATION_SAFE_RESULT_ARRAY_MAX_ITEMS) {
      droppedFields.add(path);
      keptItems.push({
        truncated: true,
        omittedItems: value.length - DELEGATION_SAFE_RESULT_ARRAY_MAX_ITEMS
      });
    }
    return keptItems;
  }

  const entries = Object.entries(value as Record<string, unknown>);
  if (depth >= DELEGATION_SAFE_RESULT_MAX_DEPTH && entries.length > 0) {
    droppedFields.add(path);
    return { truncated: true, omittedFields: entries.length };
  }

  const compacted: Record<string, unknown> = Object.create(null);
  for (const [key, fieldValue] of entries) {
    const fieldPath = path ? `${path}.${key}` : key;
    compacted[key] = compactDelegationSafeResultValue(
      fieldValue,
      fieldPath,
      depth + 1,
      stringMaxBytes,
      encoder,
      droppedFields
    );
  }
  return compacted;
}

function collectDelegationSafeResultDropCandidates(
  value: Record<string, unknown>,
  path: string,
  encoder: TextEncoder,
  candidates: DelegationSafeResultDropCandidate[]
): void {
  for (const [key, fieldValue] of Object.entries(value)) {
    if (!path && Object.hasOwn(DELEGATION_SAFE_RESULT_METADATA_FIELDS, key)) continue;
    // The stored envelope's own truncation marker says which strings were already cut before
    // this projection ran. It is bounded (100 entries, 16 after array compaction) and is not a
    // size-ordered drop candidate: dropping it first would hide the cut it exists to show.
    if (!path && key === STORED_TRUNCATION_MARKER_FIELD) continue;
    const fieldPath = path ? `${path}.${key}` : key;
    if (fieldValue !== null && typeof fieldValue === "object" && !Array.isArray(fieldValue)) {
      collectDelegationSafeResultDropCandidates(
        fieldValue as Record<string, unknown>,
        fieldPath,
        encoder,
        candidates
      );
      continue;
    }
    if (fieldValue === null) continue;
    const serialized = JSON.stringify(fieldValue);
    if (serialized === undefined) continue;
    candidates.push({
      parent: value,
      key,
      path: fieldPath,
      bytes: encoder.encode(serialized).byteLength
    });
  }
}

function buildDelegationSafeResultProjection(
  compacted: Record<string, unknown>,
  originalBytes: number,
  droppedFields: Set<string>
): Record<string, unknown> {
  const projected: Record<string, unknown> = {
    ...compacted,
    truncated: true,
    originalBytes
  };
  if (droppedFields.size > 0) {
    projected.droppedFields = [...droppedFields].sort();
  }
  return projected;
}

export function projectDelegationSafeResult(
  safeResult: Record<string, unknown> | undefined,
  maxBytes = DELEGATION_WATCH_SAFE_RESULT_MAX_BYTES
): Record<string, unknown> | undefined {
  if (!safeResult) return undefined;
  const encoder = new TextEncoder();
  let serialized: string;
  try {
    serialized = JSON.stringify(safeResult);
  } catch {
    return { truncated: true, reason: "safeResult was not JSON-serializable" };
  }
  const originalBytes = encoder.encode(serialized).byteLength;
  if (originalBytes <= maxBytes) return safeResult;

  const parsed = JSON.parse(serialized) as unknown;
  const droppedFields = new Set<string>();
  const stringMaxBytes = Math.max(
    64,
    Math.min(DELEGATION_SAFE_RESULT_STRING_MAX_BYTES, Math.floor(maxBytes / 4))
  );
  const compactedValue = compactDelegationSafeResultValue(
    parsed,
    "",
    0,
    stringMaxBytes,
    encoder,
    droppedFields
  );
  const compacted =
    compactedValue !== null && typeof compactedValue === "object" && !Array.isArray(compactedValue)
      ? compactedValue as Record<string, unknown>
      : { value: compactedValue };

  for (const metadataField of Object.keys(DELEGATION_SAFE_RESULT_METADATA_FIELDS)) {
    if (Object.hasOwn(compacted, metadataField)) droppedFields.add(metadataField);
  }

  let projected = buildDelegationSafeResultProjection(compacted, originalBytes, droppedFields);
  let projectedBytes = encoder.encode(JSON.stringify(projected)).byteLength;
  if (projectedBytes <= maxBytes) return projected;

  const candidates: DelegationSafeResultDropCandidate[] = [];
  collectDelegationSafeResultDropCandidates(compacted, "", encoder, candidates);
  candidates.sort(
    (left, right) =>
      right.bytes - left.bytes ||
      (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
  );

  let estimatedBytes = projectedBytes;
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index]!;
    const metadataBytes = droppedFields.has(candidate.path)
      ? 0
      : encoder.encode(JSON.stringify(candidate.path)).byteLength + 1;
    const savedBytes = candidate.bytes - 4;
    if (savedBytes <= metadataBytes) continue;
    candidate.parent[candidate.key] = null;
    droppedFields.add(candidate.path);
    estimatedBytes -= savedBytes - metadataBytes;

    if (estimatedBytes <= maxBytes || (index + 1) % 64 === 0) {
      projected = buildDelegationSafeResultProjection(compacted, originalBytes, droppedFields);
      projectedBytes = encoder.encode(JSON.stringify(projected)).byteLength;
      if (projectedBytes <= maxBytes) return projected;
      estimatedBytes = projectedBytes;
    }
  }

  projected = buildDelegationSafeResultProjection(compacted, originalBytes, droppedFields);
  if (encoder.encode(JSON.stringify(projected)).byteLength <= maxBytes) return projected;

  const topLevelFields = Object.keys(compacted)
    .filter((key) => !Object.hasOwn(DELEGATION_SAFE_RESULT_METADATA_FIELDS, key))
    .map((key) => ({
      key,
      bytes: encoder.encode(JSON.stringify({ [key]: compacted[key] })).byteLength
    }))
    .sort(
      (left, right) =>
        right.bytes - left.bytes ||
        (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
    );
  for (const field of topLevelFields) {
    if (compacted[field.key] === null) continue;
    compacted[field.key] = null;
    droppedFields.add(field.key);
    projected = buildDelegationSafeResultProjection(compacted, originalBytes, droppedFields);
    if (encoder.encode(JSON.stringify(projected)).byteLength <= maxBytes) return projected;
  }

  // Only key names can remain over budget here. Delete them as the final physically
  // necessary fallback; ordinary oversized values retain every top-level key as null.
  for (const field of topLevelFields) {
    delete compacted[field.key];
    projected = buildDelegationSafeResultProjection(compacted, originalBytes, droppedFields);
    if (encoder.encode(JSON.stringify(projected)).byteLength <= maxBytes) return projected;
  }

  return { truncated: true, originalBytes };
}

/** Add a liveness duration without discarding a stored instant's fractional precision. */
function delegationStallInstant(at: bigint, timeoutMs: number): { epochNanos: bigint; iso: string } | undefined {
  const durationNanos = timeoutMs * 1_000_000;
  if (!Number.isFinite(durationNanos)) return undefined;
  const epochNanos = at + BigInt(Math.trunc(durationNanos));
  // Floor before converting to Date so instants before the Unix epoch keep a positive fraction.
  const milliseconds = epochNanos / 1_000_000n - (epochNanos % 1_000_000n < 0n ? 1n : 0n);
  const date = new Date(Number(milliseconds));
  if (!Number.isFinite(date.getTime())) return undefined;
  const iso = date.toISOString();
  const fraction = ((epochNanos % 1_000_000_000n) + 1_000_000_000n) % 1_000_000_000n;
  return {
    epochNanos,
    iso: epochNanos % 1_000_000n === 0n ? iso : iso.replace(/\.\d{3}Z$/, `.${fraction.toString().padStart(9, "0")}Z`)
  };
}

export function computeDelegationWatchSignal(dataset: HubDataset, input: DelegationWatchInput): DelegationWatchSignal {
  if (input.sinceSequence !== undefined && !input.runId) {
    throw new Error("Delegation watch sinceSequence requires runId — run-event sequences are per-run, not global.");
  }
  const nowIso = input.now ?? new Date().toISOString();
  const now = parseIsoInstant(nowIso);
  if (!now) throw new Error("Delegation watch now must be a strict ISO-8601 instant.");
  const sinceTime = input.sinceTime === undefined ? undefined : parseIsoInstant(input.sinceTime);
  if (sinceTime === null) throw new Error("Delegation watch sinceTime must be a strict ISO-8601 instant.");
  const sinceTimeNanos = sinceTime?.epochNanos;
  const afterCursor = (value: string) => {
    const at = isoInstantToEpochNanos(value);
    return at !== null && (sinceTimeNanos === undefined || at > sinceTimeNanos);
  };

  const watchedTasks = (dataset.workflowTasks ?? []).filter((task) => {
    if (!inScope(task, input)) return false;
    if (task.actorId !== input.actorId) return false;
    if (input.runId && task.runId !== input.runId) return false;
    return true;
  });
  const watchedTasksById = new Map(watchedTasks.map((task) => [task.id, task]));
  const pendingQuestionLimit = knobNumber("delegation.pendingQuestionsWatchLimit");
  const knownPendingQuestions = listDelegationMessagesFromDataset(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    runId: input.runId,
    kind: "question",
    status: ["pending"],
    now: nowIso,
    limit: Number.MAX_SAFE_INTEGER
  }).messages.filter((message) => {
    const task = watchedTasksById.get(message.taskId);
    if (!task) return false;
    // A question from the assigned delegate always wakes — even when delegate and watcher
    // share one actor identity (local same-token fleets), where the plain not-self test
    // would silently swallow it. The not-self exclusion only suppresses watcher-authored
    // questions on tasks whose assignee is someone else (or unset).
    if (task.assignedActorId && message.authorActorId === task.assignedActorId) return true;
    return message.authorActorId !== input.actorId;
  });
  const pendingQuestions = rankAttentionItems(knownPendingQuestions.map((message) => ({ id: message.id, kind: "question",
    at: message.createdAt, blocking: message.blocking, message })), nowIso)
    .slice(0, pendingQuestionLimit).map((entry) => entry.message);
  const questionPacks = buildQuestionPacks({ workspaceId: input.workspaceId, projectId: input.projectId, now: nowIso,
    messages: pendingQuestions, visibleTasks: watchedTasks,
    dependencies: watchedTasks.map((task) => ({
      taskId: task.id,
      dependsOn: Array.isArray(task.metadata?.dependsOn)
        && task.metadata.dependsOn.every((id) => typeof id === "string" && id.trim().length > 0)
        ? task.metadata.dependsOn as string[]
        : []
    })) });

  const watchedRun = input.runId ? dataset.runs.find((run) => run.id === input.runId && inScope(run, input)) : undefined;
  const eventTaskIds = new Set((dataset.runEvents ?? [])
    .filter((event) => inScope(event, input) && event.runId === input.runId && event.eventType === "DelegationResult")
    .map((event) => event.safePayload?.taskId));
  // Closing a quorum/run seals its event sequence while outstanding tasks may still finish.
  // Missing window events also use this conservative snapshot replay; it never claims an
  // exactly-once delta. All task/receipt identities survive per-result byte compaction.
  const unsequenced = watchedRun && isTerminalRunStatus(watchedRun.status)
    ? watchedTasks.filter((task) => SETTLED_TASK_STATUSES.has(task.status) && !eventTaskIds.has(task.id)) : [];
  const latestTaskCompletion = input.runId ? sha256(unsequenced.map((task) => ({
    id: task.id, status: task.status, version: task.version, resultReceiptId: task.resultReceiptId,
    sourceReceiptIds: task.sourceReceiptIds
  })).sort((left, right) => left.id.localeCompare(right.id))) : undefined;
  const unsequencedIds = new Set(unsequenced.map((task) => task.id));
  const completions = watchedTasks
    .filter((task) => {
      if (!SETTLED_TASK_STATUSES.has(task.status)) return false;
      if (unsequencedIds.has(task.id)) return input.sinceTaskCompletion !== latestTaskCompletion;
      const settledAt = task.completedAt ?? task.cancelledAt ?? task.updatedAt;
      if (input.runId && input.sinceSequence !== undefined) {
        // Sequence mode: the settle is new only if THIS task's DelegationResult event sits
        // past the cursor (T1-12). Matching any run event re-reported every settled sibling
        // each time one more child of the same run completed.
        return (dataset.runEvents ?? []).some(
          (event) =>
            inScope(event, input) &&
            event.runId === input.runId &&
            event.eventType === "DelegationResult" &&
            event.safePayload?.taskId === task.id &&
            event.sequence > (input.sinceSequence ?? 0)
        );
      }
      if (sinceTimeNanos !== undefined) return afterCursor(settledAt);
      return true;
    })
    .map((task) => ({
      id: task.id,
      status: task.status,
      title: task.title,
      runId: task.runId,
      assignedActorId: task.assignedActorId,
      completedAt: task.completedAt,
      cancelledAt: task.cancelledAt,
      resultReceiptId: task.resultReceiptId,
      safeResult: projectDelegationSafeResult(task.safeResult)
    }));

  const watchedRunIds = input.runId ? new Set([input.runId]) : new Set(watchedTasks.map((task) => task.runId).filter(Boolean));
  const newProgress = (dataset.runEvents ?? [])
    .filter((event) => {
      if (event.eventType !== "DelegationProgressNoted") return false;
      if (!watchedRunIds.has(event.runId)) return false;
      if (input.runId && input.sinceSequence !== undefined) return event.sequence > input.sinceSequence;
      if (sinceTimeNanos !== undefined) return afterCursor(event.occurredAt);
      return true;
    })
    .sort((left, right) => compareIsoInstants(left.occurredAt, right.occurredAt));

  // Liveness projection: a dead delegate emits no events, so the watch derives stall state
  // from timestamps already in the dataset — same no-daemon trick as question TTL expiry.
  const checkinTimeoutMs = input.checkinTimeoutMinutes !== undefined ? input.checkinTimeoutMinutes * 60_000 : undefined;
  const silenceTimeoutMs = input.silenceTimeoutMinutes !== undefined ? input.silenceTimeoutMinutes * 60_000 : undefined;
  const stalledTasks: DelegationStallReport[] = [];
  if (checkinTimeoutMs !== undefined || silenceTimeoutMs !== undefined) {
    for (const task of watchedTasks) {
      if (SETTLED_TASK_STATUSES.has(task.status)) continue;
      if (!task.runId) continue;
      const delegateEventTimes = (dataset.runEvents ?? [])
        .filter((event) => {
          if (event.runId !== task.runId) return false;
          // Delegate contact = events the assigned delegate authored. Without an assignee on
          // record, anything not authored by the watcher counts.
          return task.assignedActorId ? event.actorId === task.assignedActorId : event.actorId !== input.actorId;
        })
        .map((event) => event.occurredAt)
        .sort(compareIsoInstants);
      // A legacy invalid contact cannot establish either "never checked in" or a silence clock.
      if (delegateEventTimes.some((at) => isoInstantToEpochNanos(at) === null)) continue;
      if (delegateEventTimes.length === 0) {
        if (checkinTimeoutMs === undefined) continue;
        const createdAt = isoInstantToEpochNanos(task.createdAt);
        if (createdAt === null) continue;
        const stalledSince = delegationStallInstant(createdAt, checkinTimeoutMs);
        if (stalledSince && now.epochNanos >= stalledSince.epochNanos) {
          stalledTasks.push({
            taskId: task.id,
            runId: task.runId,
            assignedActorId: task.assignedActorId,
            title: task.title,
            kind: "never-checked-in",
            stalledSince: stalledSince.iso
          });
        }
        continue;
      }
      if (silenceTimeoutMs === undefined) continue;
      const lastDelegateEventAt = delegateEventTimes.at(-1)!;
      const stalledSince = delegationStallInstant(isoInstantToEpochNanos(lastDelegateEventAt)!, silenceTimeoutMs);
      if (stalledSince && now.epochNanos >= stalledSince.epochNanos) {
        stalledTasks.push({
          taskId: task.id,
          runId: task.runId,
          assignedActorId: task.assignedActorId,
          title: task.title,
          kind: "silent",
          stalledSince: stalledSince.iso,
          lastDelegateEventAt
        });
      }
    }
  }
  // One wake per episode: only stalls that began past the cursor count as fresh attention.
  // (Run-mode watchers using a sequence cursor should pass sinceTime too if they enable
  // liveness — sequence cursors cannot gate a timestamp-born signal.)
  const freshStalls = sinceTimeNanos !== undefined
    ? stalledTasks.filter((stall) => afterCursor(stall.stalledSince))
    : stalledTasks;

  const windowBounds = input.runId ? runEventWindowBounds(dataset, input.runId) : undefined;
  const latestSequence = windowBounds?.lastSequence;
  const sequenceCursor = input.sinceSequence ?? 0;
  const truncated = windowBounds ? runEventWindowIsTruncated(windowBounds) : undefined;
  // A caller already at/past durable truth has no unseen interval to reconstruct. For an
  // actual unseen interval, the per-run sequence domain is contiguous: an absent window,
  // a suffix beginning after C+1, or a suffix ending before durable lastSequence proves loss.
  const resyncRequired = windowBounds ? runEventWindowRequiresResync(windowBounds, sequenceCursor) : undefined;
  const allTaskDeltaEvents = input.runId
    ? []
    : (dataset.runEvents ?? []).filter((event) =>
        watchedRunIds.has(event.runId) &&
        (sinceTimeNanos === undefined || afterCursor(event.occurredAt))
      );
  const runBounds = input.runId ? undefined : runEventWindowBoundsForDelta(dataset, allTaskDeltaEvents);
  const observedTimes = [
    ...completions.map((task) => task.completedAt ?? task.cancelledAt ?? ""),
    ...newProgress.map((event) => event.occurredAt),
    ...pendingQuestions.map((message) => message.createdAt),
    ...freshStalls.map((stall) => stall.stalledSince)
  ].filter((at): at is string => typeof at === "string" && isoInstantToEpochNanos(at) !== null);
  // Pending questions remain attention-worthy after the cursor passes them. Their older
  // timestamps must not move the caller's liveness cursor backwards; keep its spelling on ties.
  const newestObservedTime = observedTimes.sort(compareIsoInstants).at(-1);
  const latestTime = input.runId
    ? undefined
    : input.sinceTime !== undefined
      ? newestObservedTime !== undefined && afterCursor(newestObservedTime)
        ? newestObservedTime
        : input.sinceTime
      : newestObservedTime ?? nowIso;

  const reason: DelegationWatchReason =
    pendingQuestions.length > 0 ? "question" : completions.length > 0 ? "completion" : freshStalls.length > 0 ? "stalled" : "none";
  return {
    attention: reason !== "none",
    reason,
    pendingQuestions,
    questionPacks,
    completions,
    newProgress,
    stalledTasks,
    latestSequence,
    ...(input.runId ? { latestTaskCompletion, unsequencedCompletionCount: unsequenced.length } : {}),
    ...(windowBounds ? {
      earliestAvailableSequence: windowBounds.earliestAvailableSequence,
      truncated: truncated ?? false,
      resyncRequired: resyncRequired ?? false
    } : {}),
    ...(runBounds && Object.keys(runBounds).length > 0 ? { runBounds } : {}),
    latestTime
  };
}
