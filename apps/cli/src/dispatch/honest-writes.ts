import {
  beginMirrorOutboxCapture,
  consumeMirrorOutboxCapture,
  isTransientInfrastructureError,
  runWithMirrorOutboxCapture,
  type MirrorOutboxCaptureSnapshot
} from "@serai/core";

import { retainCliFailureClassification, type CliProblem } from "../cli-problem.js";

export type DurableWriteState = "committed" | "not-committed" | "partial" | "unknown" | "queued";

export type TypedWriteReferenceKind =
  | "entry"
  | "receipt"
  | "task"
  | "document"
  | "memory"
  | "scratchpad"
  | "skill"
  | "outbox"
  | "outbox-dlq";

export interface TypedWriteReference {
  source: "typed";
  kind: TypedWriteReferenceKind;
  id: string;
  label?: string;
}

export interface TrackedWriteBatchSnapshot {
  outcomes: Array<{
    sequence: number;
    outcome: "pending" | "succeeded" | "failed" | "skipped";
  }>;
}

export interface DurableWriteEnvelope {
  durableWrite: DurableWriteState;
  committed: TypedWriteReference[];
  /** Typed references from a partial/unknown batch. The aggregate tracker still cannot prove
   *  which individual resource committed, so callers must reconcile these against receipts. */
  reconcile?: TypedWriteReference[];
  safeToRetry?: boolean;
  /** The replay key the failed write used, echoed so `safeToRetry: true` is ACTIONABLE — a
   *  re-run that does not pass this exact key mints a fresh one and double-posts. Present
   *  only when a key exists; its absence is why `safeToRetry` is false on a partial batch. */
  idempotencyKey?: string;
  /** The flag to re-run with, spelled out so an agent does not have to reconstruct it. */
  retryWith?: string;
  /** True when at least one write was SKIPPED because a prerequisite write failed, rather than
   *  attempted and rejected. Without it the two are indistinguishable in `--json` (the store
   *  logs the reason to stderr only), yet they mean different things to a retrier: a deferred
   *  write never reached the database at all. */
  deferred?: boolean;
  /** Highest still-live sequence captured for this command. It is a prefix proof only when
   *  `outboxReconciliation` is `prefix`; a capacity split reports `non-prefix`. */
  outboxSeq?: number;
  /** Whether draining through `outboxSeq` covers the captured command prefix. */
  outboxReconciliation?: "prefix" | "non-prefix";
  /** Captured predecessors moved out of automatic drain by the capacity cap. */
  capacitySpill?: {
    errorKind: "capacity";
    outboxSeqs: number[];
    redriveWith: string;
  };
}

export type HonestWriteExecution<T> =
  | {
      status: "success";
      payload: T;
      durableWrite?: DurableWriteEnvelope;
      recovered: boolean;
    }
  | {
      status: "failure";
      error: unknown;
      durableWrite: DurableWriteEnvelope;
    };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function stableIdempotencyKey(value: unknown): string | undefined {
  if (!isPlainRecord(value)) return undefined;
  const key = value.idempotencyKey;
  return typeof key === "string" && key.trim() ? key : undefined;
}

/**
 * Handler-declared replay key for the durable-write envelope.
 *
 * `safeToRetry` is derived from write survival PLUS a stable replay key, and `--idempotencyKey`
 * is the only key the dispatch boundary could see. Handlers that mint their own key (`task ask`
 * auto-generates one so a retried escalation cannot double-post) were therefore reported as
 * `safeToRetry: false` — telling a blocked delegate its only escalation channel was unsafe to
 * replay when the key made it exactly safe. Handlers declare the key here; the boundary reads it
 * after dispatch, so a key minted mid-handler still reaches the envelope.
 */
let declaredIdempotencyKey: string | undefined;

export function beginIdempotencyKeyCapture(): void {
  declaredIdempotencyKey = undefined;
}

/** Called by a handler that minted its own replay key for the durable write it is about to make. */
export function declareIdempotencyKey(key: string | undefined): void {
  if (typeof key === "string" && key.trim()) declaredIdempotencyKey = key;
}

export function consumeDeclaredIdempotencyKey(): string | undefined {
  const key = declaredIdempotencyKey;
  declaredIdempotencyKey = undefined;
  return key;
}

interface TypedWriteReferenceField {
  kind: TypedWriteReferenceKind;
  path: readonly string[];
  idField: string;
  labelFields?: readonly string[];
  many?: boolean;
  itemPath?: readonly string[];
}

const RECEIPT_FIELD = {
  kind: "receipt",
  path: ["receipt"],
  idField: "id",
  labelFields: ["toolName"]
} as const satisfies TypedWriteReferenceField;

const RECEIPTS_FIELD = {
  kind: "receipt",
  path: ["receipts"],
  idField: "id",
  labelFields: ["toolName"],
  many: true
} as const satisfies TypedWriteReferenceField;

const TASK_FIELD = {
  kind: "task",
  path: ["task"],
  idField: "id"
} as const satisfies TypedWriteReferenceField;

const POINT_TASK_FIELD = {
  kind: "task",
  path: ["value", "task"],
  idField: "id"
} as const satisfies TypedWriteReferenceField;

const POINT_RECEIPT_FIELD = {
  kind: "receipt",
  path: ["value", "receipt"],
  idField: "id",
  labelFields: ["toolName"]
} as const satisfies TypedWriteReferenceField;

const TASK_MESSAGE_FIELD = {
  kind: "task",
  path: ["message"],
  idField: "taskId"
} as const satisfies TypedWriteReferenceField;

const WORKLOG_FIELDS = [
  {
    kind: "entry",
    path: ["entry"],
    idField: "id"
  },
  RECEIPT_FIELD
] as const satisfies readonly TypedWriteReferenceField[];

const DOCUMENT_FIELDS = [
  {
    kind: "document",
    path: ["document"],
    idField: "id",
    labelFields: ["title", "path"]
  },
  RECEIPT_FIELD
] as const satisfies readonly TypedWriteReferenceField[];

const MEMORY_FIELDS = [
  {
    kind: "memory",
    path: ["memory"],
    idField: "id",
    labelFields: ["subject"]
  },
  RECEIPT_FIELD
] as const satisfies readonly TypedWriteReferenceField[];

const SCRATCHPAD_WRITE_FIELDS = [
  {
    kind: "scratchpad",
    path: ["note"],
    idField: "id",
    labelFields: ["title"]
  },
  {
    kind: "scratchpad",
    path: ["issue"],
    idField: "id",
    labelFields: ["title"]
  },
  RECEIPT_FIELD
] as const satisfies readonly TypedWriteReferenceField[];

const SCRATCHPAD_RESOLVE_FIELDS = [
  {
    kind: "scratchpad",
    path: ["note"],
    idField: "id",
    labelFields: ["title"]
  },
  {
    kind: "scratchpad",
    path: ["notes"],
    idField: "id",
    labelFields: ["title"],
    many: true
  },
  RECEIPT_FIELD,
  RECEIPTS_FIELD
] as const satisfies readonly TypedWriteReferenceField[];

const SCRATCHPAD_MERGE_FIELDS = [
  {
    kind: "scratchpad",
    path: ["duplicate"],
    idField: "id",
    labelFields: ["title"]
  },
  RECEIPT_FIELD
] as const satisfies readonly TypedWriteReferenceField[];

const SKILL_FIELDS = [
  {
    kind: "skill",
    path: ["skill"],
    idField: "id",
    labelFields: ["name", "slug"]
  },
  {
    kind: "skill",
    path: ["candidate"],
    idField: "id",
    labelFields: ["name", "slug"]
  },
  RECEIPT_FIELD
] as const satisfies readonly TypedWriteReferenceField[];

/**
 * Each entry names a real write verb and the exact response fields that identify its writes.
 * New verbs deliberately start with no attribution until their response shape is registered.
 */
const WRITE_REFERENCE_REGISTRY: Readonly<Record<string, readonly TypedWriteReferenceField[]>> = {
  receipt: [RECEIPT_FIELD],
  log: WORKLOG_FIELDS,
  delegate: [TASK_FIELD, RECEIPT_FIELD],
  "delegate-batch": [
    {
      kind: "task",
      path: ["items"],
      itemPath: ["task"],
      idField: "id",
      many: true
    },
    RECEIPT_FIELD
  ],
  "task:ask": [TASK_MESSAGE_FIELD, RECEIPT_FIELD],
  "task:expire-question": [TASK_MESSAGE_FIELD, RECEIPT_FIELD],
  "task:answer": [TASK_MESSAGE_FIELD, RECEIPT_FIELD],
  "task:advise": [TASK_MESSAGE_FIELD, RECEIPT_FIELD],
  "task:ack": [TASK_MESSAGE_FIELD, RECEIPT_FIELD],
  "task-complete": [TASK_FIELD, POINT_TASK_FIELD, RECEIPT_FIELD, POINT_RECEIPT_FIELD],
  "task-claim": [TASK_FIELD, POINT_TASK_FIELD, RECEIPT_FIELD, POINT_RECEIPT_FIELD],
  "task-cancel": [TASK_FIELD, POINT_TASK_FIELD, RECEIPT_FIELD, POINT_RECEIPT_FIELD],
  "document-create": DOCUMENT_FIELDS,
  "document-update": DOCUMENT_FIELDS,
  "document-move": DOCUMENT_FIELDS,
  "document-edit-lines": DOCUMENT_FIELDS,
  "document-restore": DOCUMENT_FIELDS,
  "document-archive": DOCUMENT_FIELDS,
  memory: MEMORY_FIELDS,
  "memory:record": MEMORY_FIELDS,
  "memory:delete": [
    {
      kind: "memory",
      path: [],
      idField: "tombstoneId"
    },
    RECEIPT_FIELD
  ],
  "scratchpad:write": SCRATCHPAD_WRITE_FIELDS,
  "scratchpad:resolve": SCRATCHPAD_RESOLVE_FIELDS,
  "scratchpad:merge": SCRATCHPAD_MERGE_FIELDS,
  "report-tool-issue": SCRATCHPAD_WRITE_FIELDS,
  intake: SCRATCHPAD_WRITE_FIELDS,
  "harness-report": SCRATCHPAD_WRITE_FIELDS,
  skill: SKILL_FIELDS,
  "skill-apply": SKILL_FIELDS,
  "skill-forge": [RECEIPT_FIELD]
};

function valueAtReferencePath(value: unknown, path: readonly string[]): unknown {
  let current = value;
  for (const segment of path) {
    if (!isPlainRecord(current)) return undefined;
    current = current[segment];
  }
  return current;
}

function appendTypedWriteReference(
  references: TypedWriteReference[],
  seen: Set<string>,
  field: TypedWriteReferenceField,
  value: unknown
): void {
  const record = valueAtReferencePath(value, field.itemPath ?? []);
  if (!isPlainRecord(record)) return;
  const rawId = record[field.idField];
  if (typeof rawId !== "string" || !rawId.trim()) return;
  const id = rawId.trim();
  const referenceKey = `${field.kind}:${id}`;
  if (seen.has(referenceKey)) return;
  let label: string | undefined;
  for (const labelField of field.labelFields ?? []) {
    const candidate = record[labelField];
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    label = candidate.trim();
    break;
  }
  seen.add(referenceKey);
  references.push({
    source: "typed",
    kind: field.kind,
    id,
    ...(label ? { label } : {})
  });
}

/**
 * Extract typed reconciliation handles only from registered write response fields. This is not a
 * payload search: an unknown verb or an id outside the verb's declared envelope yields no handle.
 */
export function committedWriteReferences(
  payload: unknown,
  writeVerb = "result"
): TypedWriteReference[] {
  const fields = WRITE_REFERENCE_REGISTRY[writeVerb];
  if (!fields || !isPlainRecord(payload)) return [];
  const references: TypedWriteReference[] = [];
  const seen = new Set<string>();
  for (const field of fields) {
    const selected = valueAtReferencePath(payload, field.path);
    if (field.many) {
      if (!Array.isArray(selected)) continue;
      for (const item of selected) appendTypedWriteReference(references, seen, field, item);
      continue;
    }
    appendTypedWriteReference(references, seen, field, selected);
  }
  return references;
}

/** True when the batch contains a write the store skipped behind a failed prerequisite. */
export function hasDeferredWrite(snapshot: TrackedWriteBatchSnapshot | undefined): boolean {
  return Boolean(snapshot?.outcomes.some((entry) => entry.outcome === "skipped"));
}

export function classifyDurableWrite(
  snapshot: TrackedWriteBatchSnapshot | undefined,
  failure?: unknown
): DurableWriteState {
  if (!snapshot) return "unknown";
  const outcomes = snapshot.outcomes.map((entry) => entry.outcome);
  const succeeded = outcomes.filter((outcome) => outcome === "succeeded").length;
  const pending = outcomes.filter((outcome) => outcome === "pending").length;
  const failed = outcomes.filter((outcome) => outcome === "failed").length;
  const skipped = outcomes.filter((outcome) => outcome === "skipped").length;

  // A succeeded outcome is durable evidence. Ambiguity elsewhere in the batch (pending
  // settlement, a transient infrastructure failure) can narrow the verdict to partial,
  // but must never erase writes that provably committed.
  if (succeeded > 0) {
    return pending === 0 && failed === 0 && skipped === 0 ? "committed" : "partial";
  }
  if (pending > 0) return "unknown";
  if (failed > 0 && failure !== undefined && isTransientInfrastructureError(failure)) {
    return "unknown";
  }
  return "not-committed";
}

/** Retry safety is a consequence of write survival plus a stable replay key, never caller-authored. */
export function deriveSafeToRetry(
  durableWrite: DurableWriteState,
  hasIdempotencyKey: boolean,
  failureContext?: { failure?: unknown; dispatched?: boolean }
): boolean | undefined {
  if (durableWrite === "unknown") return undefined;
  if (durableWrite === "queued") return false;
  if (durableWrite === "not-committed") {
    const rejectedBeforeDispatch = failureContext?.dispatched === false && failureContext.failure !== undefined;
    if (rejectedBeforeDispatch && !isTransientInfrastructureError(failureContext.failure)) return false;
    return true;
  }
  return hasIdempotencyKey;
}

function durableWriteEnvelope(input: {
  state: DurableWriteState;
  payload: unknown;
  failure: unknown;
  dispatched: boolean;
  defaultKind: string;
  idempotencyKey?: string;
  deferred: boolean;
  outboxSeq?: number;
  outboxReconciliation?: "prefix" | "non-prefix";
  capacitySpilledOutboxSeqs?: number[];
}): DurableWriteEnvelope {
  const safeToRetry = deriveSafeToRetry(input.state, input.idempotencyKey !== undefined, {
    failure: input.failure,
    dispatched: input.dispatched
  });
  // Partial/unknown batches cannot soundly promote typed references to `committed`, but a failed
  // settlement is exactly when the caller needs those handles most. A handler-reported payload
  // may contribute only fields registered for its write verb; error-object ids and unrelated
  // response artifacts are never reconciliation evidence.
  // A queued write has no committed resource handle yet, but its outbox sequence is a real
  // typed reconciliation handle: after the drain, the caller can verify that exact high-water.
  const capacitySpilledOutboxSeqs = [...new Set(input.capacitySpilledOutboxSeqs ?? [])]
    .sort((left, right) => left - right);
  const outboxReconcile: TypedWriteReference[] = input.outboxSeq === undefined
    ? []
    : input.outboxReconciliation === "non-prefix"
      ? [{
          source: "typed",
          kind: "outbox",
          id: String(input.outboxSeq),
          label: `outbox drain can apply through live seq ${input.outboxSeq}, but this command is not a complete prefix`
        }]
      : input.state === "queued" || input.outboxReconciliation === "prefix"
        ? [{
            source: "typed",
            kind: "outbox",
            id: String(input.outboxSeq),
            label: `outbox drain will apply seq ${input.outboxSeq}`
          }]
        : [];
  const capacityReconcile: TypedWriteReference[] = capacitySpilledOutboxSeqs.map((seq) => ({
    source: "typed",
    kind: "outbox-dlq",
    id: String(seq),
    label: `capacity-spilled outbox seq ${seq} requires redrive`
  }));
  const payloadReconcile: TypedWriteReference[] = input.dispatched
    && input.failure !== undefined
    && (input.state === "partial" || input.state === "unknown")
    ? committedWriteReferences(input.payload, input.defaultKind)
    : [];
  const reconcile: TypedWriteReference[] = [
    ...outboxReconcile,
    ...capacityReconcile,
    ...payloadReconcile
  ];
  return {
    durableWrite: input.state,
    committed: input.state === "committed"
      ? committedWriteReferences(input.dispatched ? input.payload : input.failure, input.defaultKind)
      : [],
    ...(reconcile.length > 0 ? { reconcile } : {}),
    ...(safeToRetry === undefined ? {} : { safeToRetry }),
    // Echo the key on any not-fully-committed outcome. A retry verdict the caller cannot act on
    // is worse than no verdict: without the key a re-run of `hub task ask` mints a fresh
    // randomUUID and posts the question twice.
    ...(input.idempotencyKey !== undefined && input.state !== "committed"
      && input.state !== "queued"
      ? { idempotencyKey: input.idempotencyKey, retryWith: `--idempotencyKey ${input.idempotencyKey}` }
      : {}),
    ...(input.deferred ? { deferred: true } : {}),
    ...(input.outboxReconciliation === undefined
      ? {}
      : { outboxReconciliation: input.outboxReconciliation }),
    ...(capacitySpilledOutboxSeqs.length === 0
      ? {}
      : {
          capacitySpill: {
            errorKind: "capacity" as const,
            outboxSeqs: capacitySpilledOutboxSeqs,
            redriveWith: "hub cache redrive-dlq --apply --errorKind capacity"
          }
        }),
    ...(input.outboxSeq === undefined ? {} : { outboxSeq: input.outboxSeq })
  };
}

function attachQueuedWrite<T>(payload: T, envelope: DurableWriteEnvelope): T {
  if (!isPlainRecord(payload)) return { result: payload, ...envelope } as T;
  return { ...payload, ...envelope } as T;
}

function mirrorCaptureState(snapshot: MirrorOutboxCaptureSnapshot | undefined): {
  state?: DurableWriteState;
  outboxSeq?: number;
  outboxReconciliation?: "prefix" | "non-prefix";
  capacitySpilledOutboxSeqs?: number[];
} {
  if (!snapshot) return {};
  const capacitySpilledOutboxSeqs = [...new Set(snapshot.capacitySpilledSeqs)]
    .sort((left, right) => left - right);
  const outboxSeq = snapshot.outboxSeqs.length > 0 ? Math.max(...snapshot.outboxSeqs) : undefined;
  if (snapshot.nonPrefix || capacitySpilledOutboxSeqs.length > 0) {
    return {
      state: "partial",
      ...(outboxSeq === undefined ? {} : { outboxSeq }),
      outboxReconciliation: "non-prefix",
      ...(capacitySpilledOutboxSeqs.length === 0 ? {} : { capacitySpilledOutboxSeqs })
    };
  }
  if (snapshot.appendFailed) {
    return outboxSeq === undefined
      ? { state: "not-committed" }
      : { state: "partial", outboxSeq, outboxReconciliation: "prefix" };
  }
  return outboxSeq === undefined
    ? {}
    : { state: "queued", outboxSeq, outboxReconciliation: "prefix" };
}

function failureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 300 ? `${message.slice(0, 300)}…` : message;
}

function attachRecoveredWrite<T>(
  payload: T,
  envelope: DurableWriteEnvelope,
  error: unknown
): T {
  const reconcileCount = envelope.reconcile?.length ?? 0;
  const writeWarning = envelope.durableWrite === "committed"
    ? `Durable write committed, but a later persistence step failed: ${failureMessage(error)}`
    : reconcileCount > 0
      ? `Some durable writes committed, but a later persistence step failed: ${failureMessage(error)} Verify the ${reconcileCount} unconfirmed reference(s) under 'reconcile' before retrying.`
      : `Some durable writes committed, but a later persistence step failed: ${failureMessage(error)} No payload references were recoverable; reconcile via receipts before retrying.`;
  if (!isPlainRecord(payload)) {
    return {
      result: payload,
      ...envelope,
      warning: writeWarning
    } as T;
  }
  const existingWarning = typeof payload.warning === "string" && payload.warning.trim()
    ? payload.warning
    : undefined;
  return {
    ...payload,
    ...envelope,
    warning: existingWarning ? `${existingWarning} ${writeWarning}` : writeWarning
  } as T;
}

/**
 * Owns the master dispatch/flush boundary. A payload exists before the deferred queue commits;
 * if settlement proves at least one durable write survived a later failure, preserve that payload
 * and turn the result into an explicit noisy success instead of throwing the ids away.
 */
export async function executeWithHonestWrites<T>(input: {
  dispatch: () => Promise<T>;
  flushUnlessFinalized: (value: unknown) => Promise<void>;
  beginTracking?: () => unknown;
  consumeTracking?: (token: unknown) => TrackedWriteBatchSnapshot | undefined;
  /** Resets the handler-declared replay key so a previous command's key cannot leak in. */
  beginIdempotencyCapture?: () => void;
  /** Read AFTER dispatch: a handler that mints its own key declares it while running. */
  consumeIdempotencyCapture?: () => string | undefined;
  idempotencyKey?: string;
  /** Command variant used to select one exact typed write-reference envelope. */
  defaultKind?: string;
}): Promise<HonestWriteExecution<T>> {
  const token = input.beginTracking?.();
  input.beginIdempotencyCapture?.();
  const mirrorCaptureToken = beginMirrorOutboxCapture();
  let payload: T | undefined;
  let dispatched = false;
  let rawError: unknown;

  await runWithMirrorOutboxCapture(mirrorCaptureToken, async () => {
    try {
      payload = await input.dispatch();
      dispatched = true;
      await input.flushUnlessFinalized(payload);
    } catch (error) {
      rawError = error;
      // Ask delivery may time out while its flush is still in flight. Waiting on the
      // same tail again would defeat the deadline; the pending batch stays "unknown".
      if (!(error instanceof Error && (error as Error & { askDeliveryDeadlineExceeded?: boolean }).askDeliveryDeadlineExceeded === true)) {
        try {
          await input.flushUnlessFinalized(error);
        } catch (settlementError) {
          rawError = settlementError;
        }
      }
    }
  });

  let snapshot: TrackedWriteBatchSnapshot | undefined;
  try {
    snapshot = token === undefined ? undefined : input.consumeTracking?.(token);
  } catch {
    // A broken tracker must not fail a command whose dispatch and flush both succeeded.
    // The missing snapshot already downgrades the verdict to "unknown" — that is the signal.
    snapshot = undefined;
  }

  let mirrorCapture: MirrorOutboxCaptureSnapshot | undefined;
  try {
    mirrorCapture = consumeMirrorOutboxCapture(mirrorCaptureToken);
  } catch {
    mirrorCapture = undefined;
  }

  let declared: string | undefined;
  try {
    declared = input.consumeIdempotencyCapture?.();
  } catch {
    // A broken capture seam must not fail a command; the key simply stays unknown, which
    // only ever makes the verdict MORE conservative.
    declared = undefined;
  }
  const idempotencyKey = input.idempotencyKey
    ?? declared
    ?? stableIdempotencyKey(payload)
    ?? stableIdempotencyKey(rawError);
  const mirrorResult = mirrorCaptureState(mirrorCapture);
  const state = mirrorResult.state ?? classifyDurableWrite(snapshot, rawError);
  const envelope = durableWriteEnvelope({
    state,
    payload,
    failure: rawError,
    dispatched,
    defaultKind: input.defaultKind ?? "result",
    deferred: hasDeferredWrite(snapshot),
    ...(mirrorResult.outboxSeq === undefined ? {} : { outboxSeq: mirrorResult.outboxSeq }),
    ...(mirrorResult.outboxReconciliation === undefined
      ? {}
      : { outboxReconciliation: mirrorResult.outboxReconciliation }),
    ...(mirrorResult.capacitySpilledOutboxSeqs === undefined
      ? {}
      : { capacitySpilledOutboxSeqs: mirrorResult.capacitySpilledOutboxSeqs }),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey })
  });

  if (rawError === undefined) {
    return {
      status: "success",
      payload: mirrorResult.state === undefined ? payload as T : attachQueuedWrite(payload as T, envelope),
      durableWrite: envelope,
      recovered: false
    };
  }
  if (dispatched && (state === "committed" || state === "partial")) {
    return {
      status: "success",
      payload: attachRecoveredWrite(payload as T, envelope, rawError),
      durableWrite: envelope,
      recovered: true
    };
  }
  return { status: "failure", error: rawError, durableWrite: envelope };
}

export function attachDurableWriteProblem(
  problem: CliProblem,
  envelope: DurableWriteEnvelope
): CliProblem {
  return retainCliFailureClassification(problem, { ...problem, ...envelope } as CliProblem);
}
