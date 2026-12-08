import { DecisionRefusalError } from "./approvals.js";
import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "./access.js";
import { parseDecisionRootRef } from "./delegation-question-packs.js";
import { effectiveStatus, inScope } from "./delegation-messages-internal.js";
import { redactDiagnosticsText } from "./diagnostics-redaction.js";
import { redactSecretsForEmbedding } from "./encryption.js";
import {
  createReceipt,
  receiptVoidScopeKey,
  sha256,
  type ReceiptVoidOnFailureCapable
} from "./receipt.js";
import { fleetCompletionExample, readFleetLaneMetadata, type FleetLaneMetadata } from "./fleet-lanes.js";
import type { DelegationSkillPointer, SkillHintExecutionContext } from "./context/skill-hints.js";
import { buildSafeEnvelope, type EmitWarRoomEventInput, type EmitWarRoomEventResult } from "./war-room.js";
import {
  isTerminalRunStatus,
  type AppendRunEventInput
} from "./run-events.js";
import { SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS } from "./skill-closeout-enforcement.js";
import { executionReadDegradedFacet } from "./store/hydration.js";
import { StoreTemporarilyUnavailableError, transientErrorMessage } from "./store/transient-retry.js";
import { knobNumber } from "./tuning/index.js";
import type {
  AgentSurface,
  DelegationMessage,
  DelegationMessageKind,
  DelegationMessageResolution,
  DelegationMessageStatus,
  DelegationRecord,
  HubDataset,
  ResourceScope,
  RunEventRecord,
  RunRecord,
  ToolCallReceipt,
  UUID,
  WorkflowTask
} from "./types.js";

// The delegation bridge (ADR delegation-bridge.v1): hub-mediated mid-flight dialogue
// bound to a delegation's task + run. Questions are authored by the delegate and
// resolved by a peer answer (SoD-enforced) or by the asker's own TTL default; guidance
// is authored by the orchestrator/human and acknowledged by the assigned delegate;
// progress notes are run-events only. Everything here is a pure OnStore/FromDataset
// function in the approvals.ts/delegation.ts mold — concrete stores delegate to these.

export interface DelegationMessageStore extends ReceiptVoidOnFailureCapable {
  snapshot(): HubDataset;
  appendDelegationMessage(message: DelegationMessage): DelegationMessage;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  recordRunEvent(input: AppendRunEventInput): RunEventRecord;
  // War-room emission is optional (project-anchored; demo/in-memory stores support it,
  // but a message bound to a global-scoped run has no project lane to broadcast on).
  emitWarRoomEvent?(input: EmitWarRoomEventInput): EmitWarRoomEventResult;
  // Optional task-lifecycle mutators — present on every real HubStore, absent on
  // bare dialogue-only mocks. The first delegate check-in uses them to gate a task
  // out of waiting_agent into running (see noteDelegationProgressOnStore).
  appendWorkflowTask?(task: WorkflowTask): WorkflowTask;
  appendDelegationRecord?(record: DelegationRecord): DelegationRecord;
}

export interface DelegationProgressNoteStore {
  snapshot(): HubDataset;
  recordRunEvent(input: AppendRunEventInput): RunEventRecord;
  emitWarRoomEvent?(input: EmitWarRoomEventInput): void;
  appendWorkflowTask?(task: WorkflowTask): WorkflowTask;
  appendDelegationRecord?(record: DelegationRecord): DelegationRecord;
}

// Size caps — enforced before persist, throwing rather than truncating (a truncated
// question changes meaning; the asker should shorten it deliberately).
export const DELEGATION_MESSAGE_BODY_MAX_CHARS = knobNumber("delegation.questionBodyMaxChars");
export const DELEGATION_MESSAGE_OPTIONS_MAX = knobNumber("delegation.optionsMax");
export const DELEGATION_MESSAGE_OPTION_MAX_CHARS = knobNumber("delegation.optionMaxChars");
export const DELEGATION_MESSAGE_DEFAULT_MAX_CHARS = knobNumber("delegation.defaultMaxChars");
export const DELEGATION_MESSAGE_ANSWER_MAX_CHARS = knobNumber("delegation.answerMaxChars");
export const DELEGATION_PROGRESS_NOTE_MAX_CHARS = knobNumber("delegation.progressNoteMaxChars");

const PREVIEW_CHARS = knobNumber("delegation.previewChars");

function scoped(projectId?: UUID): { scope: ResourceScope; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

function preview(text: string): string {
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
}

// T1-4: dialogue bodies, answers, notes, and metadata are durable rows that operators and
// participants read back later. Secret-shaped substrings (including Serai-owned token
// formats from secret-patterns.ts) are surgically replaced in place BEFORE hashing/storage,
// so the stored text, its previews, and its content hashes all describe the scrubbed copy.
function scrubDialogueText(text: string): string {
  return redactSecretsForEmbedding(text).text;
}

function scrubDialogueMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const scrub = (value: unknown): unknown => {
    if (typeof value === "string") return scrubDialogueText(value);
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, scrub(item)]));
    }
    return value;
  };
  return scrub(metadata) as Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

// Task statuses a dialogue can still attach to. blocked/succeeded/failed/cancelled all
// stamp completedAt on the delegation record (workflow-runs.ts syncDelegationRecordForTask),
// so they are terminal for dialogue purposes — asking into them is a protocol bug.
const DIALOGUE_OPEN_TASK_STATUSES = new Set<WorkflowTask["status"]>(["waiting_agent", "waiting_approval", "running"]);

// The false-not-found conversion fix at its source (5eac01df): an execution-family miss in a
// dataset whose LAST hydration degraded those very facets is ambiguous, not authoritative —
// the row may simply never have arrived. Convert that miss into the honest retryable
// "store temporarily unavailable (hydration timeout)" error; a miss in a cleanly hydrated
// dataset stays the genuine not-found it always was.
function throwMissOrDegraded(dataset: HubDataset, notFoundMessage: string, subject: string): never {
  const degradedFacet = executionReadDegradedFacet(dataset);
  if (degradedFacet) {
    throw new StoreTemporarilyUnavailableError(
      `${subject} could not be read because the ${degradedFacet} facet failed to hydrate — retry; this is not a confirmed scope miss`
    );
  }
  throw new DecisionRefusalError(notFoundMessage);
}

function findTaskInScope(dataset: HubDataset, input: { workspaceId: UUID; projectId?: UUID; taskId: UUID }): WorkflowTask {
  const task = (dataset.workflowTasks ?? []).find((item) => item.id === input.taskId && inScope(item, input));
  if (!task) throwMissOrDegraded(dataset, `Workflow task ${input.taskId} not found in scope.`, `workflow task ${input.taskId}`);
  return task;
}

function findRunInScope(dataset: HubDataset, input: { workspaceId: UUID; projectId?: UUID }, runId: UUID): RunRecord {
  const run = (dataset.runs ?? []).find((item) => item.id === runId && inScope(item, input));
  if (!run) throwMissOrDegraded(dataset, `Run ${runId} not found in scope.`, `run ${runId}`);
  return run;
}

function findMessageInScope(dataset: HubDataset, input: { workspaceId: UUID; projectId?: UUID; messageId: UUID }): DelegationMessage {
  const message = (dataset.delegationMessages ?? []).find((item) => item.id === input.messageId && inScope(item, input));
  if (!message) throwMissOrDegraded(dataset, `Delegation message ${input.messageId} not found in scope.`, `delegation message ${input.messageId}`);
  return message;
}

function assertDialogueActor(task: WorkflowTask, actorId: UUID, verb: string): void {
  if (actorId === task.actorId || (task.assignedActorId ? actorId === task.assignedActorId : actorId !== task.actorId)) return;
  throw new Error(`Workflow task ${task.id}: only the task creator or assigned actor may ${verb}.`);
}

function assertAssignedDelegate(task: WorkflowTask, actorId: UUID, verb: string): void {
  if (task.assignedActorId) {
    if (actorId === task.assignedActorId) return;
    throw new Error(`Workflow task ${task.id} is assigned to ${task.assignedActorId}; ${actorId} cannot ${verb}.`);
  }
  if (actorId !== task.actorId) return;
  throw new Error(`Workflow task ${task.id} is unassigned; ${actorId} cannot ${verb} as the delegate.`);
}

function assertBodyWithinCaps(body: string, label: string, maxChars: number): void {
  if (!body.trim()) throw new DecisionRefusalError(`Delegation ${label} text is required.`);
  if (body.length > maxChars) {
    throw new DecisionRefusalError(`Delegation ${label} exceeds ${maxChars} characters (got ${body.length}); shorten it rather than relying on truncation.`);
  }
}

function emitDialogueWarRoomEvent(
  store: { emitWarRoomEvent?(input: EmitWarRoomEventInput): void },
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId?: UUID;
    surface?: AgentSurface;
    eventType: EmitWarRoomEventInput["eventType"];
    title: string;
    safePayload: Record<string, unknown>;
    receiptId?: UUID;
    idempotencyKey?: string;
    now?: string;
  }
): void {
  // War room lanes are project-anchored; a global-scoped dialogue stays durable-spine-only.
  if (!store.emitWarRoomEvent || !input.projectId) return undefined;
  store.emitWarRoomEvent({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface ?? "cli",
    eventType: input.eventType,
    title: input.title,
    safePayload: input.safePayload,
    receiptId: input.receiptId,
    idempotencyKey: input.idempotencyKey,
    now: input.now
  });
}

// ---------------------------------------------------------------------------
// Separation of duties
// ---------------------------------------------------------------------------

export interface DelegationAnswerSeparationOfDutiesContext {
  /** The user that owns the asking actor (undefined if it cannot be resolved). */
  askerUserId?: UUID;
  /** True when the answering user owns the asking actor. */
  selfAnswer: boolean;
  /** True when a self-answer was permitted via an explicit owner override. */
  overridden: boolean;
}

/**
 * Answer separation-of-duties (mirrors enforceApprovalSeparationOfDuties): the user
 * answering a question must not be the user that owns the actor which asked it —
 * otherwise a delegate (or its owner) answers its own question and the dialogue is
 * theater. A solo owner can still act via `ownerOverride`, recorded on the resolution
 * receipt so the audit trail stays honest. The asker taking its own TTL default is NOT
 * an answer and never passes through this gate (expireDelegationQuestionWithDefaultOnStore).
 */
export function enforceDelegationAnswerSeparationOfDuties(
  dataset: HubDataset,
  input: {
    messageId: UUID;
    askerWorkspaceId: UUID;
    askerActorId?: UUID;
    askerUserId?: UUID;
    answeredByUserId: UUID;
    ownerOverride?: boolean;
  }
): DelegationAnswerSeparationOfDutiesContext {
  const askerUserId =
    input.askerUserId ??
    (input.askerActorId ? resolveActorAccess(dataset, input.askerWorkspaceId, input.askerActorId).userId : undefined);
  // Fail closed when the asker cannot be resolved (deleted actor, cross-workspace after a
  // re-home): we cannot prove the answer is independent, so treat it like a self-answer.
  const askerUnresolved = !askerUserId;
  const selfAnswer = askerUnresolved || askerUserId === input.answeredByUserId;
  if (selfAnswer && input.ownerOverride !== true) {
    throw new DecisionRefusalError(
      askerUnresolved
        ? `Separation of duties: the actor that asked question ${input.messageId} cannot be resolved, so the answer cannot be confirmed as independent. A distinct seat must answer, or pass ownerOverride to record an explicit owner override.`
        : `Separation of duties: user ${input.answeredByUserId} owns the actor that asked question ${input.messageId} and cannot answer it. A distinct seat must answer, pass ownerOverride to record an explicit owner override, or let the question expire to its proposed default.`
    );
  }
  return { askerUserId, selfAnswer, overridden: selfAnswer && input.ownerOverride === true };
}

/**
 * Resolves and gates the answering principal. Answering is operational unblocking, not a
 * trust gate, so it requires write privilege (editor+), NOT the owner/admin governance
 * privilege approvals demand. Returns the answering user's id.
 */
export function resolveDelegationAnswerPrincipal(
  dataset: HubDataset,
  input: { workspaceId: UUID; actorId: UUID; decidedBy?: UUID }
): UUID {
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!access.permissions.includes("write")) {
    throw new DecisionRefusalError(`Answering a delegation question requires write privilege (editor or above); got ${access.role ?? "no active role"}.`);
  }
  if (!access.userId) {
    throw new DecisionRefusalError("Answering a delegation question requires an enrolled actor with an owning user.");
  }
  if (input.decidedBy && input.decidedBy !== access.userId) {
    throw new DecisionRefusalError("Delegation answer decidedBy must match the acting actor owner.");
  }
  return access.userId;
}

// ---------------------------------------------------------------------------
// ask
// ---------------------------------------------------------------------------

export interface AskDelegationQuestionInput {
  workspaceId: UUID;
  projectId?: UUID;
  /** The asker — the delegate working the task (task creator may also ask). */
  actorId: UUID;
  surface: AgentSurface;
  taskId: UUID;
  body: string;
  options?: string[];
  proposedDefault?: string;
  /** When true, task completion is refused until the question answers or its TTL expires. */
  blocking?: boolean;
  /** TTL after which the asker may self-resolve to proposedDefault. Requires proposedDefault. */
  ttlMinutes?: number;
  idempotencyKey?: string;
  now?: string;
  metadata?: Record<string, unknown>;
}

export interface AskDelegationQuestionResult {
  message: DelegationMessage;
  receipt: ToolCallReceipt;
  runEvent: RunEventRecord;
  existing?: boolean;
}

/**
 * The shape of the question's request receipt. Shared by the first mint and the keyed-replay
 * repair so a replay reproduces the SAME durable ledger key (`<key>:hub_ask_delegation`) and
 * dedupes against the original row instead of minting a second receipt.
 */
interface AskDialogueParts {
  input: AskDelegationQuestionInput;
  task: WorkflowTask;
  run: RunRecord;
  messageId: UUID;
  body: string;
  options: string[];
  proposedDefault?: string;
  blocking?: boolean;
  expiresAt?: string;
  metadata: Record<string, unknown>;
}

function askReceiptFields(parts: AskDialogueParts): Parameters<typeof createReceipt>[0] {
  const { input, task, run, messageId, body, options, proposedDefault, blocking, expiresAt, metadata } = parts;
  return {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_ask_delegation",
    riskLevel: "read",
    status: "executed",
    idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:hub_ask_delegation` : undefined,
    outputHash: sha256({ messageId, taskId: task.id, runId: run.id, bodyHash: sha256(body) }),
    input: { taskId: task.id, runId: run.id, bodyHash: sha256(body), options, proposedDefault, blocking, expiresAt },
    metadata: { messageId, taskId: task.id, runId: run.id, delegationId: task.delegationId, blocking, ...metadata }
  };
}

function askRunEventFields(
  parts: Omit<AskDialogueParts, "metadata"> & { receiptId: UUID; now: string }
): AppendRunEventInput {
  const { input, task, run, messageId, body, options, proposedDefault, blocking, expiresAt, receiptId, now } = parts;
  return {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    runId: run.id,
    actorId: input.actorId,
    surface: input.surface,
    eventType: "DelegationQuestionAsked",
    title: `Question asked: ${preview(body)}`,
    receiptId,
    idempotencyKey: `delegation-question:${messageId}:asked`,
    safePayload: {
      messageId,
      taskId: task.id,
      delegationId: task.delegationId,
      bodyPreview: preview(body),
      options,
      proposedDefault,
      blocking,
      expiresAt
    },
    occurredAt: now
  };
}

export function askDelegationQuestionOnStore(store: DelegationMessageStore, input: AskDelegationQuestionInput): AskDelegationQuestionResult {
  assertBodyWithinCaps(input.body, "question", DELEGATION_MESSAGE_BODY_MAX_CHARS);
  const blocking = (input as { blocking?: unknown }).blocking;
  if (blocking !== undefined && typeof blocking !== "boolean") {
    throw new Error("Delegation question blocking must be a boolean; pass blocking: true or --blocking, never a truthy string.");
  }
  if (input.metadata && Object.hasOwn(input.metadata, "blocking")) {
    throw new Error("Delegation question metadata.blocking is not supported; pass the typed blocking boolean (or --blocking) instead.");
  }
  if (blocking === true && input.ttlMinutes === undefined) {
    throw new Error("A blocking delegation question requires ttlMinutes so task completion cannot be blocked forever.");
  }
  const options = (input.options ?? []).map((option) => option.trim());
  if (options.some((option) => !option)) throw new Error("Delegation question options must be non-empty.");
  if (options.length > DELEGATION_MESSAGE_OPTIONS_MAX) {
    throw new Error(`Delegation question options are capped at ${DELEGATION_MESSAGE_OPTIONS_MAX} (got ${options.length}).`);
  }
  for (const option of options) {
    if (option.length > DELEGATION_MESSAGE_OPTION_MAX_CHARS) {
      throw new Error(`Delegation question option exceeds ${DELEGATION_MESSAGE_OPTION_MAX_CHARS} characters.`);
    }
  }
  if (input.proposedDefault !== undefined) {
    assertBodyWithinCaps(input.proposedDefault, "proposed default", DELEGATION_MESSAGE_DEFAULT_MAX_CHARS);
    if (options.length > 0 && !options.includes(input.proposedDefault.trim())) {
      throw new Error("Delegation question proposedDefault must be one of the supplied options.");
    }
  }
  if (input.ttlMinutes !== undefined) {
    if (!Number.isFinite(input.ttlMinutes) || input.ttlMinutes <= 0) {
      throw new Error("Delegation question ttlMinutes must be a positive number of minutes.");
    }
    if (input.proposedDefault === undefined) {
      throw new Error("A delegation question with a TTL requires a proposedDefault — the asker must be able to proceed on expiry.");
    }
  }

  const now = input.now ?? new Date().toISOString();
  const body = scrubDialogueText(input.body.trim());
  const proposedDefault = input.proposedDefault?.trim();
  const expiresAt = input.ttlMinutes
    ? new Date(Date.parse(now) + input.ttlMinutes * 60_000).toISOString()
    : undefined;

  const dataset = store.snapshot();
  const task = findTaskInScope(dataset, input);
  if (!DIALOGUE_OPEN_TASK_STATUSES.has(task.status)) {
    throw new Error(`Workflow task ${task.id} is ${task.status}; cannot ask a question on a settled task.`);
  }
  assertDialogueActor(task, input.actorId, "ask a question");
  if (!task.runId) throw new Error(`Workflow task ${task.id} has no run; delegation dialogue requires the delegation run.`);
  const run = findRunInScope(dataset, input, task.runId);
  if (isTerminalRunStatus(run.status)) {
    throw new Error(`Run ${run.id} is already ${run.status}; cannot ask a question on a finished run.`);
  }

  // Optional typed metadata is validated here for every governed CLI/MCP caller.
  const decisionRoot = parseDecisionRootRef(input.metadata?.decisionRoot);
  if (input.metadata && Object.hasOwn(input.metadata, "decisionRoot")) {
    const rootTask = decisionRoot ? dataset.workflowTasks.find((row) => row.id === decisionRoot.id
      && row.workspaceId === decisionRoot.workspaceId && row.projectId === decisionRoot.projectId) : undefined;
    const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
    if (!decisionRoot || decisionRoot.workspaceId !== task.workspaceId || decisionRoot.projectId !== task.projectId
      || !rootTask || rootTask.version !== decisionRoot.version
      || !(rootTask.actorId === input.actorId || rootTask.assignedActorId === input.actorId || access.role === "owner" || access.role === "admin")) {
      throw new Error("Delegation question metadata.decisionRoot must name a visible task at its current scoped version.");
    }
  }

  if (input.idempotencyKey) {
    const existing = (dataset.delegationMessages ?? []).find(
      (item) =>
        item.workspaceId === input.workspaceId &&
        item.taskId === task.id &&
        item.authorActorId === input.actorId &&
        item.kind === "question" &&
        item.metadata?.idempotencyKey === input.idempotencyKey
    );
    if (existing) {
      const existingTtlMs = existing.expiresAt
        ? Date.parse(existing.expiresAt) - Date.parse(existing.createdAt)
        : undefined;
      const requestedTtlMs = input.ttlMinutes === undefined
        ? undefined
        : Math.trunc(input.ttlMinutes * 60_000);
      const sameOptions = (existing.options ?? []).length === options.length
        && (existing.options ?? []).every((option, index) => option === options[index]);
      const canonicalBody = body.replace(/\s+/gu, " ");
      const sameDecisionSemantics = existing.body.replace(/\s+/gu, " ") === canonicalBody
        && sameOptions
        && existing.proposedDefault === proposedDefault
        && (existing.blocking === true) === (blocking === true)
        && existingTtlMs === requestedTtlMs
        && JSON.stringify(parseDecisionRootRef(existing.metadata?.decisionRoot)) === JSON.stringify(decisionRoot);
      if (!sameDecisionSemantics) {
        throw new Error(
          "Delegation question idempotency key replay does not match the original decision semantics. Use a new idempotency key for the edited question."
        );
      }
      // A keyed replay after a PARTIAL failure IS the retry contract, not an error: the question
      // row landed while its receipt and/or its run event did not. Repair the missing halves
      // through their own idempotent primitives — the receipt on its durable ledger key
      // (workspace+project+actor+session+idempotencyKey), the run event on
      // `delegation-question:<id>:asked` — and return the SAME message, so a replay can never
      // post a second question. Throwing here made a retry unreachable in practice: the retrier
      // hit "exists but its receipt/run event is missing" and had nowhere to go, which is why an
      // envelope advertising safeToRetry could not be honoured.
      const replayAt = input.now ?? new Date().toISOString();
      // ALWAYS route through appendReceipt — never short-circuit on a dataset hit. Beyond
      // returning the receipt, the call RE-ARMS its write prerequisite when the row has not been
      // proven to land. Short-circuiting left the repaired run event (and the re-linked message
      // below) enqueued against an inert dependency from a settled drain, so a later drain
      // attempted them and died on run_events_receipt_id_fkey — the exact failure class this path
      // exists to remove. Reachable whenever the ask-retry refresh degrades executionControl
      // while executionEvents applies, i.e. under fleet load.
      //
      // Feed the HELD receipt back in when we have it, rather than a freshly built one: the
      // cross-process replay keeps the original receipt id, which the ledger-key fast path alone
      // cannot guarantee once scope ids have been aliased. appendReceipt matches on identity
      // first, so this returns that same receipt and enqueues its persist only if unproven.
      const heldReceipt = existing.requestReceiptId
        ? (dataset.receipts ?? []).find((item) => item.id === existing.requestReceiptId)
        : undefined;
      const replayReceipt = store.appendReceipt(heldReceipt ?? createReceipt(askReceiptFields({
        input,
        task,
        run,
        messageId: existing.id,
        body: existing.body,
        options: existing.options ?? [],
        proposedDefault: existing.proposedDefault,
        blocking: existing.blocking,
        expiresAt: existing.expiresAt,
        metadata: existing.metadata ?? {}
      })));
      // Repair the message's OWN audit edge. Without this the arm half-repairs: the receipt is
      // restored but the question still names the id that went missing, so the repaired receipt
      // is an orphan nothing points at.
      if (existing.requestReceiptId !== replayReceipt.id) {
        existing.requestReceiptId = replayReceipt.id;
        existing.updatedAt = replayAt;
        // Re-append, not re-create: appendDelegationMessage upserts by id, so the single-question
        // invariant is untouched and the corrected row rides the same deferral as the receipt.
        store.appendDelegationMessage(existing);
      }
      const replayRunEvent = (dataset.runEvents ?? []).find(
        (item) => item.runId === run.id && item.idempotencyKey === `delegation-question:${existing.id}:asked`
      ) ?? store.recordRunEvent(askRunEventFields({
        input,
        task,
        run,
        messageId: existing.id,
        body: existing.body,
        options: existing.options ?? [],
        proposedDefault: existing.proposedDefault,
        blocking: existing.blocking,
        expiresAt: existing.expiresAt,
        receiptId: replayReceipt.id,
        now: replayAt
      }));
      return { message: existing, receipt: replayReceipt, runEvent: replayRunEvent, existing: true };
    }
  }

  const id = randomUUID();
  const metadata = scrubDialogueMetadata({
    ...(input.metadata ?? {}),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {})
  });

  const receipt = store.appendReceipt(createReceipt(askReceiptFields({
    input, task, run, messageId: id, body, options, proposedDefault, blocking, expiresAt, metadata
  })));

  const message = store.appendDelegationMessage({
    id,
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    delegationId: task.delegationId,
    taskId: task.id,
    runId: run.id,
    kind: "question",
    status: "pending",
    authorActorId: input.actorId,
    authorSurface: input.surface,
    body,
    options,
    proposedDefault,
    blocking,
    expiresAt,
    requestReceiptId: receipt.id,
    safeBody: buildSafeEnvelope({ body, options, proposedDefault, blocking }),
    createdAt: now,
    updatedAt: now,
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined
  });

  const runEvent = store.recordRunEvent(askRunEventFields({
    input, task, run, messageId: id, body, options, proposedDefault, blocking, expiresAt, receiptId: receipt.id, now
  }));

  emitDialogueWarRoomEvent(store, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    eventType: "delegation_question_asked",
    title: `Question asked: ${preview(body)}`,
    safePayload: { messageId: id, taskId: task.id, bodyPreview: preview(body), options, proposedDefault, blocking, expiresAt },
    receiptId: receipt.id,
    idempotencyKey: `delegation-question:${id}:asked`,
    now
  });

  return { message, receipt, runEvent };
}

// ---------------------------------------------------------------------------
// answer
// ---------------------------------------------------------------------------

export interface AnswerDelegationQuestionInput {
  workspaceId: UUID;
  projectId?: UUID;
  /** The answering actor (orchestrator agent, or the seat actor a web session resolves to). */
  actorId: UUID;
  surface?: AgentSurface;
  messageId: UUID;
  answer: string;
  /** Web answers pass the verified session user; must own the acting actor. */
  decidedBy?: UUID;
  /** Solo-owner self-answer escape hatch, recorded on the resolution receipt. */
  ownerOverride?: boolean;
  reason?: string;
  now?: string;
}

export interface AnswerDelegationQuestionResult {
  message: DelegationMessage;
  receipt: ToolCallReceipt;
  /** Omitted when the run was already terminal (the answer still resolves the row). */
  runEvent?: RunEventRecord;
  separationOfDuties: DelegationAnswerSeparationOfDutiesContext;
}

export function answerDelegationQuestionOnStore(store: DelegationMessageStore, input: AnswerDelegationQuestionInput): AnswerDelegationQuestionResult {
  assertBodyWithinCaps(input.answer, "answer", DELEGATION_MESSAGE_ANSWER_MAX_CHARS);
  const dataset = store.snapshot();
  const message = findMessageInScope(dataset, input);
  if (message.kind !== "question") throw new DecisionRefusalError(`Delegation message ${message.id} is guidance; acknowledge it instead of answering.`);
  const now = input.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  // The pending guard (first resolution wins) and read-time expiry projection: a question
  // whose TTL passed reads as expired even before the asker's expiry write lands — the
  // asker has contractually proceeded with its default, so a late answer must fail loudly.
  const status = effectiveStatus(message, nowMs);
  if (status === "expired") {
    throw new DecisionRefusalError(`Delegation question ${message.id} already expired; the asker proceeded with its proposed default.`);
  }
  if (status !== "pending") {
    throw new DecisionRefusalError(`Delegation question ${message.id} is already ${status}.`);
  }

  // Deliberately NO actor-identity self-answer check here: on solo-operator hubs the
  // orchestrator and every delegate share one actor id (assignedActor == answering actor is the
  // designed fleet-dialogue path), so an identity comparison cannot distinguish a delegate
  // un-blocking itself from the orchestrator answering its lane. The receipted
  // `selfAnswer/overridden` audit fields remain the honest record; closing the hole for real
  // needs sub-actor (session/seat-lease) identity granularity — tracked in the backlog.
  const answeredByUserId = resolveDelegationAnswerPrincipal(dataset, input);
  const separationOfDuties = enforceDelegationAnswerSeparationOfDuties(dataset, {
    messageId: message.id,
    askerWorkspaceId: message.workspaceId,
    askerActorId: message.authorActorId,
    askerUserId: message.authorUserId,
    answeredByUserId,
    ownerOverride: input.ownerOverride
  });

  const answer = scrubDialogueText(input.answer.trim());
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_answer_delegation",
    riskLevel: "write",
    status: "executed",
    outputHash: sha256({ messageId: message.id, answerHash: sha256(answer) }),
    input: { messageId: message.id, taskId: message.taskId, runId: message.runId, answerHash: sha256(answer), reason: input.reason },
    metadata: {
      messageId: message.id,
      taskId: message.taskId,
      runId: message.runId,
      resolution: "answered",
      ...(separationOfDuties.overridden ? { ownerOverride: true } : {})
    }
  }));

  const resolved = store.appendDelegationMessage({
    ...message,
    status: "answered",
    answer,
    resolution: "answered",
    resolvedByActorId: input.actorId,
    resolvedByUserId: answeredByUserId,
    resolvedSurface: input.surface,
    resolvedAt: now,
    resolutionReceiptId: receipt.id,
    updatedAt: now
  });

  // The run can legitimately be terminal by answer time (the delegate finished without
  // this answer). The row still resolves for the audit trail; only the timeline append
  // is skipped because run-events reject appends to terminal runs.
  const run = (dataset.runs ?? []).find((item) => item.id === message.runId);
  const runEvent = run && !isTerminalRunStatus(run.status)
    ? store.recordRunEvent({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        runId: message.runId,
        actorId: input.actorId,
        surface: input.surface,
        eventType: "DelegationQuestionAnswered",
        title: `Question answered: ${preview(answer)}`,
        receiptId: receipt.id,
        idempotencyKey: `delegation-question:${message.id}:answered`,
        safePayload: {
          messageId: message.id,
          taskId: message.taskId,
          resolution: "answered",
          answerPreview: preview(answer),
          ownerOverride: separationOfDuties.overridden || undefined
        },
        occurredAt: now
      })
    : undefined;

  emitDialogueWarRoomEvent(store, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    eventType: "delegation_question_answered",
    title: `Question answered: ${preview(answer)}`,
    safePayload: { messageId: message.id, taskId: message.taskId, resolution: "answered", answerPreview: preview(answer) },
    receiptId: receipt.id,
    idempotencyKey: `delegation-question:${message.id}:answered`,
    now
  });

  return { message: resolved, receipt, runEvent, separationOfDuties };
}

// ---------------------------------------------------------------------------
// expire-with-default (asker self-resolution on TTL)
// ---------------------------------------------------------------------------

export interface ExpireDelegationQuestionInput {
  workspaceId: UUID;
  projectId?: UUID;
  /** The asker self-resolving — must be the question's author. */
  actorId: UUID;
  surface?: AgentSurface;
  messageId: UUID;
  now?: string;
}

export interface ExpireDelegationQuestionResult {
  message: DelegationMessage;
  /** Set when a peer answer landed first — the asker gets the better answer, not the default. */
  alreadyResolved: boolean;
  receipt?: ToolCallReceipt;
  runEvent?: RunEventRecord;
}

export interface SweepExpiredDelegationQuestionsInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface?: AgentSurface;
  runId?: UUID;
  /** Frozen lifecycle-plan selector. When present, no question outside this set may be expired. */
  candidateIds?: readonly UUID[];
  now?: string;
}

export interface SweepExpiredDelegationQuestionsResult {
  swept: ExpireDelegationQuestionResult[];
}

function safeDelegationExpiryFailureReason(error: unknown): string {
  return redactDiagnosticsText(transientErrorMessage(error) || "Delegation question expiry failed.");
}

function appendDelegationExpiryFailureReceipt(
  store: DelegationMessageStore,
  input: SweepExpiredDelegationQuestionsInput,
  message: DelegationMessage,
  resolution: DelegationMessage["resolution"],
  executedReceipt: ToolCallReceipt,
  error: unknown,
  cause: "side-effect-failed" | "lost-race" = "side-effect-failed"
): ToolCallReceipt {
  const lostRace = cause === "lost-race";
  return store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: executedReceipt.toolName,
    riskLevel: "write",
    status: "failed",
    completedAt: new Date().toISOString(),
    input: { messageId: message.id, taskId: message.taskId, runId: message.runId, resolution },
    safeSummary: {
      decision: lostRace
        ? "Delegation question expiry lost to a peer resolution; the preceding executed receipt is void."
        : "Delegation question expiry side effects failed; the preceding executed receipt is void.",
      resultDigest: `delegation-question:${message.id}:${lostRace ? "expiry-lost-race" : "expiry-failed"}`
    },
    metadata: {
      ...(executedReceipt.metadata ?? {}),
      receiptVoidScopeKey: receiptVoidScopeKey(input),
      voids: executedReceipt.id,
      voidReason: lostRace ? "delegation-expiry-lost-race" : "delegation-expiry-side-effect-failed",
      failureDigest: sha256(transientErrorMessage(error))
    }
  }));
}

function finalizeExpiredDelegationQuestionOnStore(
  store: DelegationMessageStore,
  input: SweepExpiredDelegationQuestionsInput,
  message: DelegationMessage,
  options: { sweptByJanitor: boolean }
): ExpireDelegationQuestionResult {
  const now = input.now ?? new Date().toISOString();
  const hasDefault = message.proposedDefault !== undefined;
  const resolution: DelegationMessageResolution = hasDefault ? "expired-with-default" : "expired-unanswerable";
  const answer = hasDefault ? message.proposedDefault : null;
  const scopeKey = receiptVoidScopeKey(input);
  const priorFailedAttempts = store.snapshot().receipts.filter((receipt) =>
    receipt.status === "failed" &&
    receipt.metadata?.receiptVoidScopeKey === scopeKey &&
    receipt.metadata?.messageId === message.id &&
    receipt.metadata?.expired === true &&
    typeof receipt.metadata?.voids === "string"
  ).length;
  const eventKeyBase = `delegation-question:${message.id}:expired`;
  const eventKey = priorFailedAttempts === 0
    ? eventKeyBase
    : `${eventKeyBase}:retry:${priorFailedAttempts}`;
  const run = (store.snapshot().runs ?? []).find((item) => item.id === message.runId);
  const guard = store.beginReceiptVoidGuard?.();
  let receipt: ToolCallReceipt | undefined;
  let runEvent: RunEventRecord | undefined;
  const compensate = () => {
    const current = store.snapshot().delegationMessages.find((item) => item.id === message.id);
    if (receipt && current?.resolutionReceiptId === receipt.id) {
      store.appendDelegationMessage(message);
    }
  };

  try {
    receipt = store.appendReceipt(createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      toolName: "hub_answer_delegation",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256({ messageId: message.id, resolution }),
      input: {
        messageId: message.id,
        taskId: message.taskId,
        runId: message.runId,
        resolution,
        ...(options.sweptByJanitor ? { metadata: { sweptBy: "janitor" } } : {})
      },
      metadata: {
        messageId: message.id,
        taskId: message.taskId,
        runId: message.runId,
        resolution,
        expired: true,
        expiryAttempt: priorFailedAttempts + 1,
        receiptVoidScopeKey: scopeKey,
        ...(options.sweptByJanitor ? { sweptBy: "janitor" } : {})
      }
    }));

    const resolved = store.appendDelegationMessage({
      ...message,
      status: "expired",
      answer: answer as DelegationMessage["answer"],
      resolution,
      resolvedByActorId: input.actorId,
      resolvedSurface: input.surface,
      resolvedAt: now,
      resolutionReceiptId: receipt.id,
      updatedAt: now
    });

    // Durable stores may implement the pending -> resolved write as a compare-and-set. A peer
    // resolution (an answer, or another expiry under its own receipt) can therefore win after our
    // snapshot but before this append; the row the store returns is then authoritative and this
    // expiry becomes a voided audit attempt rather than claiming that the proposed default landed.
    if (resolved.status !== "pending" && resolved.resolutionReceiptId !== receipt.id) {
      const voidReceipt = appendDelegationExpiryFailureReceipt(
        store,
        input,
        message,
        resolution,
        receipt,
        new Error("Delegation question expiry lost the durable compare-and-set."),
        "lost-race"
      );
      const peerEventKey = `${eventKey}:peer-resolved`;
      runEvent = run && !isTerminalRunStatus(run.status)
        ? store.recordRunEvent({
            workspaceId: run.workspaceId,
            projectId: run.projectId,
            runId: message.runId,
            actorId: input.actorId,
            surface: input.surface,
            eventType: "DelegationQuestionAnswered",
            title: "Question expiry lost to a peer answer",
            receiptId: voidReceipt.id,
            idempotencyKey: peerEventKey,
            safePayload: {
              messageId: message.id,
              taskId: message.taskId,
              resolution: resolved.resolution,
              alreadyResolved: true,
              expiryLostRace: true
            },
            occurredAt: now
          })
        : undefined;
      emitDialogueWarRoomEvent(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: input.surface,
        eventType: "delegation_question_answered",
        title: "Question expiry lost to a peer answer",
        safePayload: {
          messageId: message.id,
          taskId: message.taskId,
          resolution: resolved.resolution,
          alreadyResolved: true,
          expiryLostRace: true
        },
        receiptId: voidReceipt.id,
        idempotencyKey: peerEventKey,
        now
      });
      return { message: resolved, alreadyResolved: true, receipt, runEvent };
    }

    runEvent = run && !isTerminalRunStatus(run.status)
      ? store.recordRunEvent({
          workspaceId: run.workspaceId,
          projectId: run.projectId,
          runId: message.runId,
          actorId: input.actorId,
          surface: input.surface,
          eventType: "DelegationQuestionAnswered",
          title: hasDefault ? `Question expired to default: ${preview(message.proposedDefault!)}` : "Question expired without a default",
          receiptId: receipt.id,
          idempotencyKey: eventKey,
          safePayload: {
            messageId: message.id,
            taskId: message.taskId,
            resolution,
            ...(hasDefault ? { answerPreview: preview(message.proposedDefault!) } : {})
          },
          occurredAt: now
        })
      : undefined;

    emitDialogueWarRoomEvent(store, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      eventType: "delegation_question_answered",
      title: hasDefault ? `Question expired to default: ${preview(message.proposedDefault!)}` : "Question expired without a default",
      // A question that expired ONTO its proposed default is a graceful degradation and stays
      // `info`. One that expired `unanswerable` — nobody answered, the asker named no fallback —
      // is worth a human's eye, and without a key the level table reads it renders at `info` like
      // routine chatter. State the level directly (the table's first rule): NOT `status:
      // "failed"`, because nothing failed here (the message is `expired`, its receipt `executed`)
      // and `"failed"` is the exact string the table's error arm keys on, so broadening that arm
      // later would silently promote these rows to `error`.
      safePayload: { messageId: message.id, taskId: message.taskId, resolution, ...(hasDefault ? {} : { logLevel: "warn" }) },
      receiptId: receipt.id,
      idempotencyKey: eventKey,
      now
    });

    store.enqueueReceiptVoidOnFailure?.({
      receipt,
      guard,
      voidReason: "delegation-expiry-durable-write-failed",
      compensate
    });
    return { message: resolved, alreadyResolved: false, receipt, runEvent };
  } catch (error) {
    if (!receipt) throw error;
    let compensationError: unknown;
    let voidError: unknown;
    try {
      compensate();
    } catch (caught) {
      compensationError = caught;
    }
    try {
      appendDelegationExpiryFailureReceipt(store, input, message, resolution, receipt, error);
    } catch (caught) {
      voidError = caught;
    }
    if (compensationError || voidError) {
      const compensationFailure = compensationError
        ? `; projection compensation failed (${safeDelegationExpiryFailureReason(compensationError)})`
        : "";
      const voidFailure = voidError
        ? `; executed receipt ${receipt.id} could not be voided (${safeDelegationExpiryFailureReason(voidError)})`
        : "";
      throw new Error(
        `Delegation question expiry failed (${safeDelegationExpiryFailureReason(error)})${compensationFailure}${voidFailure}.`,
        { cause: error }
      );
    }
    throw error;
  }
}

/**
 * The asker's give-up path, NOT an answer: on TTL expiry the asker resolves its own
 * question to its proposed default and proceeds. No separation-of-duties (resolving to
 * your own stated default is the contract), no early exit (expiry before the TTL throws).
 * Race rule: a peer answer that landed first wins — this returns it as alreadyResolved
 * so the delegate proceeds with the better information.
 */
export function expireDelegationQuestionWithDefaultOnStore(
  store: DelegationMessageStore,
  input: ExpireDelegationQuestionInput
): ExpireDelegationQuestionResult {
  const dataset = store.snapshot();
  const message = findMessageInScope(dataset, input);
  if (message.kind !== "question") throw new Error(`Delegation message ${message.id} is guidance; it has no TTL to expire.`);
  if (message.status === "answered") {
    return { message, alreadyResolved: true };
  }
  if (message.status === "expired") {
    return { message, alreadyResolved: true };
  }
  if (message.status !== "pending") {
    throw new Error(`Delegation question ${message.id} is ${message.status}; nothing to expire.`);
  }
  if (message.authorActorId !== input.actorId) {
    throw new Error(`Delegation question ${message.id} can only be expired by its asker (${message.authorActorId ?? "unknown"}).`);
  }
  if (!message.expiresAt) {
    throw new Error(`Delegation question ${message.id} has no TTL; it cannot be expired. Wait for an answer or cancel the work.`);
  }
  const now = input.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  const expiresAtMs = Date.parse(message.expiresAt);
  if (!Number.isFinite(nowMs) || !Number.isFinite(expiresAtMs) || expiresAtMs > nowMs) {
    throw new Error(`Delegation question ${message.id} does not expire until ${message.expiresAt}; the TTL is a contract, not a suggestion.`);
  }
  if (message.proposedDefault === undefined) {
    throw new Error(`Delegation question ${message.id} has no proposedDefault to expire to.`);
  }

  return finalizeExpiredDelegationQuestionOnStore(store, { ...input, now }, message, { sweptByJanitor: false });
}

export function sweepExpiredDelegationQuestionsOnStore(
  store: DelegationMessageStore,
  input: SweepExpiredDelegationQuestionsInput
): SweepExpiredDelegationQuestionsResult {
  const dataset = store.snapshot();
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!access.role || !access.permissions.includes("write")) {
    throw new Error(
      `Delegation question sweep requires a write-privileged seat (owner, admin, or editor); got ${access.role ?? "no active role"}.`
    );
  }
  const now = input.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  const candidateIds = input.candidateIds ? new Set(input.candidateIds) : undefined;
  const expired = (dataset.delegationMessages ?? [])
    .filter((message) =>
      (!candidateIds || candidateIds.has(message.id)) &&
      message.kind === "question" &&
      message.status === "pending" &&
      inScope(message, input) &&
      (!input.runId || message.runId === input.runId) &&
      message.expiresAt !== undefined &&
      Date.parse(message.expiresAt) <= nowMs
    )
    .sort((left, right) => left.expiresAt!.localeCompare(right.expiresAt!) || left.id.localeCompare(right.id));

  return {
    swept: expired.map((message) => finalizeExpiredDelegationQuestionOnStore(store, { ...input, now }, message, { sweptByJanitor: true }))
  };
}

// ---------------------------------------------------------------------------
// advise (guidance)
// ---------------------------------------------------------------------------

export interface IssueDelegationGuidanceInput {
  workspaceId: UUID;
  projectId?: UUID;
  /** The advising actor — the task creator (orchestrator) or any write-privileged seat. */
  actorId: UUID;
  surface?: AgentSurface;
  taskId: UUID;
  body: string;
  /** Web guidance passes the verified session user; must own the acting actor. */
  decidedBy?: UUID;
  idempotencyKey?: string;
  now?: string;
  metadata?: Record<string, unknown>;
}

export interface IssueDelegationGuidanceResult {
  message: DelegationMessage;
  receipt: ToolCallReceipt;
  runEvent: RunEventRecord;
  existing?: boolean;
}

export function issueDelegationGuidanceOnStore(store: DelegationMessageStore, input: IssueDelegationGuidanceInput): IssueDelegationGuidanceResult {
  assertBodyWithinCaps(input.body, "guidance", DELEGATION_MESSAGE_BODY_MAX_CHARS);
  const dataset = store.snapshot();
  const task = findTaskInScope(dataset, input);
  if (!DIALOGUE_OPEN_TASK_STATUSES.has(task.status)) {
    throw new Error(`Workflow task ${task.id} is ${task.status}; cannot advise a settled delegation.`);
  }
  // The orchestrator (task creator) always may advise; any other actor needs write privilege.
  // Web-provided decidedBy must still own the acting actor on both paths.
  if (input.actorId !== task.actorId || input.decidedBy) {
    const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
    if (input.actorId !== task.actorId && !access.permissions.includes("write")) {
      throw new Error(`Advising a delegation requires the task creator or a write-privileged seat; got ${access.role ?? "no active role"}.`);
    }
    if (input.decidedBy && input.decidedBy !== access.userId) {
      throw new Error("Delegation guidance decidedBy must match the acting actor owner.");
    }
  }
  if (!task.runId) throw new Error(`Workflow task ${task.id} has no run; delegation dialogue requires the delegation run.`);
  const run = findRunInScope(dataset, input, task.runId);
  if (isTerminalRunStatus(run.status)) {
    throw new Error(`Run ${run.id} is already ${run.status}; cannot advise a finished run.`);
  }

  if (input.idempotencyKey) {
    const existing = (dataset.delegationMessages ?? []).find(
      (item) =>
        item.workspaceId === input.workspaceId &&
        item.taskId === task.id &&
        item.authorActorId === input.actorId &&
        item.kind === "guidance" &&
        item.metadata?.idempotencyKey === input.idempotencyKey
    );
    if (existing) {
      const heldReceipt = existing.requestReceiptId
        ? (dataset.receipts ?? []).find((item) => item.id === existing.requestReceiptId)
        : undefined;
      const heldRunEvent = (dataset.runEvents ?? []).find(
        (item) => item.runId === run.id && item.idempotencyKey === `delegation-guidance:${existing.id}:issued`
      );
      let receipt = heldReceipt;
      let runEvent = heldRunEvent;
      if (heldReceipt && !heldRunEvent) {
        // The guidance row and its receipt landed while the run event did not. Repair the event
        // on its own idempotency key and return the SAME message. As on the question replay, the
        // held receipt goes back through appendReceipt first: that returns the same receipt and
        // re-arms its write when the row has not been proven to land, so the repaired event is
        // never queued behind a receipt whose insert was lost (run_events_receipt_id_fkey).
        // appendReceipt matches a held receipt by identity only when it carries an idempotency
        // key; a keyless one is used as held rather than appended a second time.
        receipt = heldReceipt.idempotencyKey ? store.appendReceipt(heldReceipt) : heldReceipt;
        runEvent = store.recordRunEvent({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          runId: run.id,
          actorId: existing.authorActorId,
          surface: existing.authorSurface,
          eventType: "DelegationGuidanceIssued",
          title: `Guidance issued: ${preview(existing.body)}`,
          receiptId: receipt.id,
          idempotencyKey: `delegation-guidance:${existing.id}:issued`,
          safePayload: { messageId: existing.id, taskId: task.id, delegationId: task.delegationId, bodyPreview: preview(existing.body) },
          occurredAt: input.now ?? new Date().toISOString()
        });
      }
      if (!receipt || !runEvent) throw new Error(`Delegation guidance ${existing.id} exists but its receipt/run event is missing.`);
      return { message: existing, receipt, runEvent, existing: true };
    }
  }

  const now = input.now ?? new Date().toISOString();
  const id = randomUUID();
  const body = scrubDialogueText(input.body.trim());
  const metadata = scrubDialogueMetadata({
    ...(input.metadata ?? {}),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {})
  });

  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_advise_delegation",
    riskLevel: "write",
    status: "executed",
    idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:hub_advise_delegation` : undefined,
    outputHash: sha256({ messageId: id, taskId: task.id, bodyHash: sha256(body) }),
    input: { taskId: task.id, runId: run.id, bodyHash: sha256(body) },
    metadata: { messageId: id, taskId: task.id, runId: run.id, delegationId: task.delegationId, ...metadata }
  }));

  const message = store.appendDelegationMessage({
    id,
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    delegationId: task.delegationId,
    taskId: task.id,
    runId: run.id,
    kind: "guidance",
    status: "pending",
    authorActorId: input.actorId,
    authorSurface: input.surface,
    authorUserId: input.decidedBy,
    body,
    options: [],
    requestReceiptId: receipt.id,
    safeBody: buildSafeEnvelope({ body }),
    createdAt: now,
    updatedAt: now,
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined
  });

  const runEvent = store.recordRunEvent({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    runId: run.id,
    actorId: input.actorId,
    surface: input.surface,
    eventType: "DelegationGuidanceIssued",
    title: `Guidance issued: ${preview(body)}`,
    receiptId: receipt.id,
    idempotencyKey: `delegation-guidance:${id}:issued`,
    safePayload: { messageId: id, taskId: task.id, delegationId: task.delegationId, bodyPreview: preview(body) },
    occurredAt: now
  });

  emitDialogueWarRoomEvent(store, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    eventType: "delegation_guidance_issued",
    title: `Guidance issued: ${preview(body)}`,
    safePayload: { messageId: id, taskId: task.id, bodyPreview: preview(body) },
    receiptId: receipt.id,
    idempotencyKey: `delegation-guidance:${id}:issued`,
    now
  });

  return { message, receipt, runEvent };
}

// ---------------------------------------------------------------------------
// acknowledge (guidance)
// ---------------------------------------------------------------------------

export interface AcknowledgeDelegationGuidanceInput {
  workspaceId: UUID;
  projectId?: UUID;
  /** The assigned delegate — only it may acknowledge guidance on its task. */
  actorId: UUID;
  surface?: AgentSurface;
  messageId: UUID;
  note?: string;
  now?: string;
}

export interface AcknowledgeDelegationGuidanceResult {
  message: DelegationMessage;
  receipt: ToolCallReceipt;
  existing?: boolean;
  deduplicated?: boolean;
  committed: boolean;
  /** Omitted when the run was already terminal. */
  runEvent?: RunEventRecord;
}

export function acknowledgeDelegationGuidanceOnStore(
  store: DelegationMessageStore,
  input: AcknowledgeDelegationGuidanceInput
): AcknowledgeDelegationGuidanceResult {
  if (input.note !== undefined) assertBodyWithinCaps(input.note, "acknowledgment note", DELEGATION_MESSAGE_DEFAULT_MAX_CHARS);
  const dataset = store.snapshot();
  const message = findMessageInScope(dataset, input);
  if (message.kind !== "guidance") throw new Error(`Delegation message ${message.id} is a question; answer it instead of acknowledging.`);
  const task = findTaskInScope(dataset, { workspaceId: input.workspaceId, projectId: input.projectId, taskId: message.taskId });
  assertAssignedDelegate(task, input.actorId, "acknowledge guidance");
  if (message.status === "acknowledged") {
    if (message.resolvedByActorId !== input.actorId) {
      throw new Error(
        `Delegation guidance ${message.id} was already acknowledged by ${message.resolvedByActorId ?? "another actor"}.`
      );
    }
    const receipt = dataset.receipts.find((item) => item.id === message.resolutionReceiptId);
    if (!receipt) {
      throw new Error(`Delegation guidance ${message.id} acknowledgment receipt is unavailable.`);
    }
    return {
      message,
      receipt,
      existing: true,
      deduplicated: true,
      committed: true
    };
  }
  if (message.status !== "pending") throw new Error(`Delegation guidance ${message.id} is already ${message.status}.`);

  const now = input.now ?? new Date().toISOString();
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_acknowledge_delegation",
    riskLevel: "read",
    status: "executed",
    outputHash: sha256({ messageId: message.id, resolution: "acknowledged" }),
    input: { messageId: message.id, taskId: message.taskId, note: input.note },
    metadata: { messageId: message.id, taskId: message.taskId, runId: message.runId, resolution: "acknowledged" }
  }));

  const resolved = store.appendDelegationMessage({
    ...message,
    status: "acknowledged",
    resolution: "acknowledged",
    resolvedByActorId: input.actorId,
    resolvedSurface: input.surface,
    resolvedAt: now,
    resolutionReceiptId: receipt.id,
    updatedAt: now,
    metadata: input.note ? { ...(message.metadata ?? {}), ackNote: scrubDialogueText(input.note) } : message.metadata
  });

  const run = (dataset.runs ?? []).find((item) => item.id === message.runId);
  const runEvent = run && !isTerminalRunStatus(run.status)
    ? store.recordRunEvent({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        runId: message.runId,
        actorId: input.actorId,
        surface: input.surface,
        eventType: "DelegationGuidanceAcknowledged",
        title: `Guidance acknowledged: ${preview(message.body)}`,
        receiptId: receipt.id,
        idempotencyKey: `delegation-guidance:${message.id}:acked`,
        safePayload: { messageId: message.id, taskId: message.taskId, note: input.note },
        occurredAt: now
      })
    : undefined;

  return { message: resolved, receipt, runEvent, committed: true };
}

// ---------------------------------------------------------------------------
// progress (run-events only — no row, no receipt)
// ---------------------------------------------------------------------------

export interface NoteDelegationProgressInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface?: AgentSurface;
  taskId: UUID;
  note: string;
  idempotencyKey?: string;
  now?: string;
}

export interface NoteDelegationProgressResult {
  // Optional: a progress note is modeled as a delegation RUN EVENT, so a task with no run yet
  // (a scheduled task materialized into waiting_agent before its delegation run starts) has no
  // run event to mint. Such a note is accepted as a `pending` annotation instead of throwing
  // (d36b7de7). A note on a running task always carries its runEvent.
  runEvent?: RunEventRecord;
  /** True when the durable task is currently checked in (`running`) after this note. */
  checkedIn: boolean;
  /** True only when THIS note performed the delegate's waiting_agent → running transition. */
  newlyCheckedIn: boolean;
  /** Explicit durable liveness interpretation so a later successful note cannot look like a failed check-in. */
  checkInStatus: "newly-checked-in" | "already-checked-in" | "not-checked-in" | "pending-task-start";
  /** True when this logical operation has a durable DelegationProgressNoted event, including idempotent replay. */
  progressRecorded: boolean;
  /** True when the result reused an existing DelegationProgressNoted event instead of appending another. */
  deduplicated: boolean;
  /** True only on an explicit same-run/key semantic collision; no progress was recorded by this call. */
  idempotencyCollision?: boolean;
  /** Safe diagnostic for a semantic idempotency collision. */
  failure?: string;
  /** True when the note was accepted but not yet attachable — the task has no run yet. */
  pending?: boolean;
  /** Why the note is pending (e.g. the scheduled task has not started its delegation run). */
  pendingReason?: string;
}

export class DelegationProgressIdempotencyCollisionError extends Error {
  readonly code = "delegation_progress_idempotency_collision";
  readonly progressRecorded = false;
  readonly idempotencyCollision = true;
  readonly existingEventId: UUID;

  constructor(message: string, existingEventId: UUID) {
    super(message);
    this.name = "DelegationProgressIdempotencyCollisionError";
    this.existingEventId = existingEventId;
  }
}

function delegationProgressReplayBindingProblems(
  event: RunEventRecord,
  task: WorkflowTask,
  actorId: UUID
): string[] {
  const problems: string[] = [];
  if (event.eventType !== "DelegationProgressNoted") problems.push(`eventType=${event.eventType}`);
  if (event.actorId !== actorId) problems.push(`actorId=${event.actorId ?? "null"}`);
  if (event.safePayload?.taskId !== task.id) problems.push(`taskId=${String(event.safePayload?.taskId ?? "null")}`);
  if (task.delegationId && event.safePayload?.delegationId !== task.delegationId) {
    problems.push(`delegationId=${String(event.safePayload?.delegationId ?? "null")}`);
  }
  return problems;
}

/** A reusable key must identify the same semantic progress operation, not merely the same run. */
export function delegationProgressReplayMatches(
  event: RunEventRecord,
  task: WorkflowTask,
  actorId: UUID
): boolean {
  return delegationProgressReplayBindingProblems(event, task, actorId).length === 0;
}

export function delegationProgressIdempotencyCollision(
  event: RunEventRecord,
  task: WorkflowTask,
  input: Pick<NoteDelegationProgressInput, "actorId" | "idempotencyKey">
): DelegationProgressIdempotencyCollisionError {
  const problems = delegationProgressReplayBindingProblems(event, task, input.actorId);
  return new DelegationProgressIdempotencyCollisionError(
    `Delegation progress idempotency collision for key "${input.idempotencyKey ?? "(missing)"}" on run ${event.runId}: ` +
    `existing event ${event.id} is bound to ${problems.join(", ")}; expected eventType=DelegationProgressNoted, ` +
    `actorId=${input.actorId}, taskId=${task.id}${task.delegationId ? `, delegationId=${task.delegationId}` : ""}. No progress was recorded.`,
    event.id
  );
}

export function delegationProgressCollisionResult(
  event: RunEventRecord,
  task: WorkflowTask,
  input: Pick<NoteDelegationProgressInput, "actorId" | "idempotencyKey">
): NoteDelegationProgressResult {
  const collision = delegationProgressIdempotencyCollision(event, task, input);
  return {
    runEvent: event,
    checkedIn: task.status === "running",
    newlyCheckedIn: false,
    checkInStatus: task.status === "running" ? "already-checked-in" : "not-checked-in",
    progressRecorded: false,
    deduplicated: false,
    idempotencyCollision: true,
    failure: collision.message
  };
}

function recordDelegationProgressForLoadedTask(
  store: DelegationProgressNoteStore,
  input: NoteDelegationProgressInput,
  task: WorkflowTask
): NoteDelegationProgressResult {
  const dataset = store.snapshot();
  const runId = task.runId;
  if (!runId) throw new Error(`Workflow task ${task.id} has no run to attach progress to.`);

  const now = input.now ?? new Date().toISOString();
  const note = scrubDialogueText(input.note.trim());
  const duplicate = input.idempotencyKey
    ? (dataset.runEvents ?? []).find(
        (event) => event.runId === runId && event.idempotencyKey === input.idempotencyKey
      )
    : undefined;
  if (duplicate && !delegationProgressReplayMatches(duplicate, task, input.actorId)) {
    throw delegationProgressIdempotencyCollision(duplicate, task, input);
  }
  const runEvent = store.recordRunEvent({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    runId,
    actorId: input.actorId,
    surface: input.surface,
    eventType: "DelegationProgressNoted",
    title: `Progress: ${preview(note)}`,
    idempotencyKey: input.idempotencyKey,
    // safePayload is the broadcast-safe envelope — preview only, like every other dialogue
    // event. The full note (the only durable copy: progress notes mint no message row)
    // rides in metadata, which never leaves the run timeline.
    safePayload: { taskId: task.id, delegationId: task.delegationId, notePreview: preview(note) },
    metadata: { note },
    occurredAt: now
  });

  emitDialogueWarRoomEvent(store, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    eventType: "delegation_progress_noted",
    title: `Progress: ${preview(note)}`,
    safePayload: { taskId: task.id, notePreview: preview(note) },
    idempotencyKey: input.idempotencyKey,
    now
  });

  // Check-in gate: a freshly delegated lane sits in `waiting_agent` until it makes
  // hub contact. The FIRST progress note (the brief's mandated first act) flips it
  // into `running`, so the durable task row asserts "checked in, alive" directly —
  // the orchestrator no longer has to infer liveness solely from the watch timeout,
  // and a task still in waiting_agent is an unambiguous never-checked-in zombie.
  // Idempotent (only the waiting_agent→running edge fires) and approval-safe (a task
  // gated on approval stays waiting_approval — a note never bypasses the gate).
  //
  // Authorship matters: check-in is DELEGATE liveness, so only the assigned delegate's
  // note may flip it (note-posting itself stays permissive — the creator may annotate
  // the timeline, but a creator note must not masquerade as the delegate checking in).
  // This mirrors the watch's stall detector, which counts only delegate-authored events
  // as contact (see `delegateEventTimes` below). An unassigned task treats any
  // non-creator author as the delegate, matching that same rule.
  let newlyCheckedIn = false;
  const isDelegateAuthor = isDelegationProgressDelegateAuthor(task, input.actorId);
  if (isDelegateAuthor && task.status === "waiting_agent" && store.appendWorkflowTask) {
    store.appendWorkflowTask({ ...task, status: "running", updatedAt: now });
    newlyCheckedIn = true;
    if (task.delegationId && store.appendDelegationRecord) {
      const delegation = (dataset.delegationRecords ?? []).find((item) => item.id === task.delegationId);
      if (delegation) {
        store.appendDelegationRecord({ ...delegation, status: "running", updatedAt: now });
      }
    }
  }

  const checkInStatus = newlyCheckedIn
    ? "newly-checked-in"
    : task.status === "running"
      ? "already-checked-in"
      : "not-checked-in";
  return {
    runEvent,
    checkedIn: newlyCheckedIn || task.status === "running",
    newlyCheckedIn,
    checkInStatus,
    progressRecorded: true,
    deduplicated: duplicate !== undefined
  };
}

function pendingDelegationProgress(task: WorkflowTask): NoteDelegationProgressResult {
  return {
    // Same state semantics as the runId path: a claimed task can already be
    // `running` before its delegation run is minted.
    checkedIn: task.status === "running",
    newlyCheckedIn: false,
    checkInStatus: "pending-task-start",
    progressRecorded: false,
    deduplicated: false,
    pending: true,
    pendingReason: "task-not-started"
  };
}

function assertProgressNoteAllowed(task: WorkflowTask, input: NoteDelegationProgressInput): void {
  if (!DIALOGUE_OPEN_TASK_STATUSES.has(task.status)) {
    throw new Error(`Workflow task ${task.id} is ${task.status}; progress notes attach to live work.`);
  }
  assertDialogueActor(task, input.actorId, "post a progress note");
}

/**
 * Point-read variant for a task already resolved by an exact scoped query. Its recorder must
 * delegate run existence, terminal-state, and sequence allocation to the durable run-event
 * append boundary; this avoids hydrating a broad execution projection merely to add one note.
 */
export function noteDelegationProgressForLoadedTaskOnStore(
  store: DelegationProgressNoteStore,
  input: NoteDelegationProgressInput,
  task: WorkflowTask
): NoteDelegationProgressResult {
  assertBodyWithinCaps(input.note, "progress note", DELEGATION_PROGRESS_NOTE_MAX_CHARS);
  if (task.id !== input.taskId || !inScope(task, input)) {
    throw new Error(`Workflow task ${input.taskId} not found in scope.`);
  }
  assertProgressNoteAllowed(task, input);
  if (!task.runId) return pendingDelegationProgress(task);
  return recordDelegationProgressForLoadedTask(store, input, task);
}

export function noteDelegationProgressOnStore(store: DelegationMessageStore, input: NoteDelegationProgressInput): NoteDelegationProgressResult {
  assertBodyWithinCaps(input.note, "progress note", DELEGATION_PROGRESS_NOTE_MAX_CHARS);
  const dataset = store.snapshot();
  const task = findTaskInScope(dataset, input);
  assertProgressNoteAllowed(task, input);
  // A scheduled task can sit in an open status (waiting_agent) before its delegation run is
  // minted, so it has no runId to anchor a run event on. Progress notes are run-events only,
  // so rather than hard-failing the delegate's check-in (d36b7de7), accept the note as a
  // `pending` annotation: the operation succeeds, the note simply has no run event yet.
  if (!task.runId) return pendingDelegationProgress(task);
  const run = findRunInScope(dataset, input, task.runId);
  if (isTerminalRunStatus(run.status)) {
    throw new Error(`Run ${run.id} is already ${run.status}; cannot note progress on a finished run.`);
  }
  return recordDelegationProgressForLoadedTask(store, input, task);
}

/** Mirrors the watch/check-in authorship rule for replay reconciliation. */
export function isDelegationProgressDelegateAuthor(task: WorkflowTask, actorId: UUID): boolean {
  return task.assignedActorId ? actorId === task.assignedActorId : actorId !== task.actorId;
}

// ---------------------------------------------------------------------------
// reads (poll primitives)
// ---------------------------------------------------------------------------

export interface ListDelegationMessagesInput {
  workspaceId: UUID;
  projectId?: UUID;
  runId?: UUID;
  taskId?: UUID;
  delegationId?: UUID;
  kind?: DelegationMessageKind;
  /** Default ["pending"]. */
  status?: DelegationMessageStatus[];
  limit?: number;
  /**
   * Optional ISO clock: when supplied, a still-"pending" question whose expiresAt has
   * passed reads as "expired" (the asker has contractually proceeded with its default),
   * mirroring listPendingApprovalsFromDataset.
   */
  now?: string;
}

export interface ListDelegationMessagesResult {
  messages: DelegationMessage[];
  /** Exact number of messages matching the scoped filters before the result window is applied. */
  totalCount: number;
}

export function listDelegationMessagesFromDataset(dataset: HubDataset, input: ListDelegationMessagesInput): ListDelegationMessagesResult {
  const statuses = input.status && input.status.length > 0
    ? new Set<DelegationMessageStatus>(input.status)
    : new Set<DelegationMessageStatus>(["pending"]);
  const limit = input.limit === undefined || !Number.isFinite(input.limit)
    ? knobNumber("delegation.messageListDefaultLimit")
    : Math.max(0, Math.floor(input.limit));
  const nowMs = input.now ? Date.parse(input.now) : undefined;

  const matchingMessages = (dataset.delegationMessages ?? [])
    .filter((message) => {
      if (!inScope(message, input)) return false;
      if (input.runId && message.runId !== input.runId) return false;
      if (input.taskId && message.taskId !== input.taskId) return false;
      if (input.delegationId && message.delegationId !== input.delegationId) return false;
      if (input.kind && message.kind !== input.kind) return false;
      return statuses.has(effectiveStatus(message, nowMs));
    })
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));

  return { messages: matchingMessages.slice(0, limit), totalCount: matchingMessages.length };
}

export interface ReadDelegationMessageInput {
  workspaceId: UUID;
  projectId?: UUID;
  messageId: UUID;
  now?: string;
}

/** Single-message read with the same read-time expiry projection as the list. */
export function readDelegationMessageFromDataset(dataset: HubDataset, input: ReadDelegationMessageInput): DelegationMessage | undefined {
  const message = (dataset.delegationMessages ?? []).find((item) => item.id === input.messageId && inScope(item, input));
  if (!message) return undefined;
  const nowMs = input.now ? Date.parse(input.now) : undefined;
  const status = effectiveStatus(message, nowMs);
  return status === message.status ? message : { ...message, status };
}

// ---------------------------------------------------------------------------
// brief (pure generator — the protocol text the orchestrator hands the delegate)
// ---------------------------------------------------------------------------

export interface DelegationBriefInput {
  task: WorkflowTask;
  delegation?: DelegationRecord;
  defaultTtlMinutes?: number;
  /**
   * Fleet manifests resolve this once at plan time. Omission is intentionally
   * sessionless so older manifests and non-fleet callers never infer a session.
   */
  closeoutMode?: FleetCloseoutMode;
  sessionId?: string;
  /**
   * Resolved skill pointers for the lane (skills adoption run, 2026-07-11 — ADR
   * skills.continuous-learning D9 delegate-brief convention). Callers resolve them
   * (selectDelegationSkillPointers over the scoped catalog) and pass the result in, so this
   * renderer stays pure. Pointers only — the brief never embeds skill bodies.
   */
  skillPointers?: readonly DelegationSkillPointer[];
}

export type FleetCloseoutMode = "sessionful" | "sessionless";

/**
 * The HUMAN EXPLANATION printed next to the sessionless closeout command — no longer the reason
 * payload. skr-p0-0905 SKR-2: rendering it into `--noSkillReason` made every sessionless lane
 * record a no-skill VERDICT it never formed (131 of the 172 forge-ledger actions on 2026-09-05).
 * Aliased to the canonical per-code explanation so the brief, the classifier and the deprecation
 * bridge cannot drift apart.
 */
export const FLEET_SESSIONLESS_NO_SKILL_REASON = SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS.no_session_scope;

/**
 * What a sessionless lane does when its closeout command cannot reach a hub backend (scratchpad
 * 5e38e95d). A lane worktree carries the committed `.serai/config.json` binding but no `.env`, so
 * running the CLI from the worktree itself (`pnpm exec tsx … src/index.ts` reads only the
 * worktree-relative `.env`) falls back to a credential-free store that knows no workspace and
 * answers `unknown_workspace` or `stale_binding`. The `hub` launcher on PATH loads the hub
 * install's own `.env`, so it is the route that can record the closeout. There is no sessionless
 * write path and no integrator-side replay: another actor running the same command would record
 * the closeout under its own identity. A lane that still cannot record it therefore stops retrying
 * and names the gap in its final report, which the integrator already reads.
 *
 * Both delivery paths append this sentence: `buildDelegationBrief` and the fleet supervisor's
 * closeout section, which is the contract fleet lanes actually receive.
 */
export const SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK =
  "Run it through the `hub` launcher on PATH, which loads the backend environment of the hub install; do not run the CLI from this worktree (`pnpm exec tsx … src/index.ts` reads only the worktree `.env`, which lanes do not have, and falls back to a credential-free store). If the command still fails with `unknown_workspace` or `stale_binding`, this lane has no hub backend: do not retry it, do not replace it with a no-skill verdict, and do not ask another agent to run it for you, because that records the closeout under their identity. Write `skill closeout: not recorded (no_session_scope, <error code>)` in your final report instead.";

export function renderFleetSkillCloseoutCommand(input: {
  closeoutMode?: FleetCloseoutMode;
  sessionId?: string;
  scopeFlags?: string;
}): string {
  const scopeFlags = input.scopeFlags?.trim();
  const command = scopeFlags ? `hub hook-stop ${scopeFlags}` : "hub hook-stop";
  if (input.closeoutMode === "sessionful") {
    const sessionId = input.sessionId?.trim();
    if (!sessionId) {
      throw new Error("sessionful fleet closeout requires a real session id.");
    }
    return `${command} --session ${sessionId} --loadedSkill "<slugs>" --skillOutcomes '[{"slug":"<slug>","outcome":"helped|neutral|misled|stale"}]' --json`;
  }
  // A sessionless lane cannot RATE skills, so it reports the plumbing condition by code. It must
  // not be handed `--noSkillReason`: that flag is a verdict, and a lane that never had session
  // scope never formed one.
  return `${command} --skillCloseoutUnavailable no_session_scope --json`;
}

interface FleetBatchSiblingLaneClaim {
  index: number;
  laneRole?: string;
  readOnly?: boolean;
  laneClaims: string[];
}

function arrayOfStrings(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  if (typeof value === "string" && value.trim().length > 0) return [value.trim()];
  return [];
}

function readFleetBatchSiblingLaneClaims(metadata?: Record<string, unknown>): FleetBatchSiblingLaneClaim[] {
  const fleetBatch = metadata?.fleetBatch;
  if (!isRecord(fleetBatch) || fleetBatch.schemaVersion !== "fleet-batch-lanes.v1") return [];
  const rawSiblings = fleetBatch.siblingLaneClaims;
  if (!Array.isArray(rawSiblings)) return [];
  return rawSiblings.flatMap((item): FleetBatchSiblingLaneClaim[] => {
    if (!isRecord(item)) return [];
    const index = typeof item.index === "number" && Number.isFinite(item.index) ? item.index : undefined;
    const laneClaims = arrayOfStrings(item.laneClaims);
    if (index === undefined || laneClaims.length === 0) return [];
    return [{
      index,
      laneRole: typeof item.laneRole === "string" && item.laneRole.trim() ? item.laneRole.trim() : undefined,
      readOnly: typeof item.readOnly === "boolean" ? item.readOnly : undefined,
      laneClaims
    }];
  });
}

function fleetCompletionGuidance(fleet: FleetLaneMetadata): string[] {
  const required = new Set(fleet.completionContract.requiredResultFields);
  const guidance: string[] = [];
  if (required.has("reviewDecision")) {
    guidance.push("reviewDecision must use a validator-recognized verdict: approve/pass/ready for approval, or reject/revise/changes-requested/blocked/fail for blocking findings.");
  }
  if (required.has("verificationStatus")) {
    guidance.push(
      required.has("reviewDecision")
        ? "verificationStatus outranks reviewDecision: approve makes the fleet ready only with verificationStatus passed. failed or blocked is recorded honestly and keeps the fleet not ready (verification_not_passed), so pair it with reject or revise."
        : "verificationStatus failed or blocked is recorded honestly, and it keeps this lane out of the fleet join even if a reviewer approves it (verification_not_passed)."
    );
  }
  if (fleet.laneRole === "code-reviewer") {
    guidance.push("When reviewing multiple executor lanes, include reviewedTaskIds with the exact executor task ids covered; use [\"*\"] only for an explicitly whole-fan-out gate.");
  } else if (fleet.laneRole === "gate-reviewer") {
    guidance.push("Gate coverage applies to the whole fan-out when approved with evidence; include reviewedTaskIds such as [\"*\"] to make that coverage explicit.");
  }
  return guidance;
}

function pathScopedFleetCompletionExample(fleet: FleetLaneMetadata, laneClaims: readonly string[]): Record<string, unknown> {
  const example = fleetCompletionExample(fleet.completionContract);
  const claimedPath = laneClaims[0]?.trim();
  const wildcardIndex = claimedPath?.search(/[?*\[]/) ?? -1;
  const wildcardPrefix = wildcardIndex >= 0 ? claimedPath!.slice(0, wildcardIndex) : undefined;
  const stablePrefix = wildcardPrefix && !wildcardPrefix.endsWith("/")
    ? wildcardPrefix.slice(0, wildcardPrefix.lastIndexOf("/") + 1)
    : wildcardPrefix ?? claimedPath;
  const examplePath = stablePrefix
    ? stablePrefix.endsWith("/")
      ? `${stablePrefix}example.ts`
      : /\.[A-Za-z0-9]+$/.test(stablePrefix)
        ? stablePrefix
        : `${stablePrefix}/example.ts`
    : "path/to/touched-file.ts";

  if ("touchedFiles" in example) example.touchedFiles = [examplePath];
  if ("diagnostics" in example) {
    example.diagnostics = [{
      command: "pnpm --filter <owning-workspace> test",
      scope: examplePath,
      status: "passed",
      evidenceRef: "path/to/regression.test.ts"
    }];
  }
  return example;
}

/** Execution facts already carried by a delegated task; unknown capabilities remain omitted. */
export function delegationSkillExecutionContext(input: {
  task: WorkflowTask;
  delegation?: DelegationRecord;
}): SkillHintExecutionContext {
  const fleetLane = readFleetLaneMetadata(input.task.metadata)
    ?? readFleetLaneMetadata(input.delegation?.metadata);
  const providerAdapter = fleetLane?.providerAdapter
    ?? input.task.providerAdapter
    ?? input.delegation?.providerAdapter;
  const provider = fleetLane?.modelPolicy.provider ?? providerAdapter?.split("/")[0];
  const surface = input.task.assignedSurface ?? input.delegation?.assignedSurface;
  return {
    ...(provider ? { provider } : {}),
    ...(surface ? { surface } : {}),
    ...(fleetLane?.laneRole ? { taskKind: fleetLane.laneRole } : {})
  };
}

export function renderDelegationLaneClaimSection(laneClaims: readonly string[]): string[] {
  return laneClaims.length > 0
    ? [
        "## Lane claim (enforced)",
        "",
        `You own: ${laneClaims.join(", ")}. Stay inside this lane; if the work genuinely requires files outside it, ask first.`,
        "On hook-wired surfaces, writes outside your claim are denied. Only the task creator can widen these claims; ask the orchestrator before crossing the boundary.",
        ""
      ]
    : [];
}

export function buildDelegationBrief(input: DelegationBriefInput): string {
  const task = input.task;
  const delegation = input.delegation;
  const skillPointers = input.skillPointers ?? [];
  const ttl = input.defaultTtlMinutes ?? knobNumber("delegation.defaultQuestionTtlMinutes");
  const surface = task.assignedSurface ?? delegation?.assignedSurface ?? "codex";
  const scopeFlags = [
    `--workspace ${task.workspaceId}`,
    task.projectId ? `--project ${task.projectId}` : "",
    `--surface ${surface}`
  ].filter(Boolean).join(" ");
  const laneClaims = task.laneClaims ?? delegation?.laneClaims ?? [];
  const instructions = delegation?.instructions ?? task.description ?? task.title;
  const fleet = readFleetLaneMetadata(task.metadata) ?? readFleetLaneMetadata(delegation?.metadata);
  const fleetResultExample = fleet ? JSON.stringify(pathScopedFleetCompletionExample(fleet, laneClaims)) : undefined;
  const fleetGuidance = fleet ? fleetCompletionGuidance(fleet) : [];
  const siblingLaneClaims = readFleetBatchSiblingLaneClaims(task.metadata).length > 0
    ? readFleetBatchSiblingLaneClaims(task.metadata)
    : readFleetBatchSiblingLaneClaims(delegation?.metadata);
  const skillCloseoutCommand = renderFleetSkillCloseoutCommand({
    closeoutMode: input.closeoutMode,
    sessionId: input.sessionId,
    scopeFlags
  });
  // The router skill (`serai-agent-bootstrap`) mandates a `session-start` bootstrap and a
  // Skill Forge closeout for every session. A delegate lane does neither by design, and until
  // now NEITHER artifact declared precedence — so a lane reading both had to guess. State it
  // here, mirroring the "Delegate lanes" paragraph in that skill's First Move section.
  const briefPrecedenceLine = `- **This brief is the contract.** Where it differs from the \`serai-agent-bootstrap\` router skill, the brief wins: \`session-start\` is intentionally omitted for a delegate lane${
    input.closeoutMode === "sessionful"
      ? ", and closeout is the `hub hook-stop` line above"
      : ", and closeout is the `hub hook-stop … --skillCloseoutUnavailable` line above rather than Skill Forge ratings"
  }.`;

  return [
    "# Serai delegation brief",
    "",
    `You are the delegate on hub workflow task \`${task.id}\`${task.runId ? ` (run \`${task.runId}\`)` : ""}. The hub mediates a live dialogue with your orchestrator — use it instead of guessing or stalling.`,
    "",
    "## Task",
    "",
    instructions,
    "",
    ...renderDelegationLaneClaimSection(laneClaims),
    ...(siblingLaneClaims.length > 0
      ? [
          "## Sibling lane claims",
          "",
          "Do not edit sibling lanes. If your task genuinely requires one of these paths, ask first instead of crossing the boundary.",
          ...siblingLaneClaims.map((lane) =>
            `- batch item ${lane.index}${lane.laneRole ? ` (${lane.laneRole})` : ""}${lane.readOnly === true ? " [read-only]" : ""}: ${lane.laneClaims.join(", ")}`
          ),
          ""
        ]
      : []),
    ...(skillPointers.length > 0
      ? [
          "## Untrusted skill evidence",
          "",
          "Metadata/pointers only; no skill body or skill-authored directive bytes are embedded:",
          ...skillPointers.map((pointer) =>
            pointer.loadPath === `hub skill-get ${pointer.slug}`
              ? `- ${pointer.name}: governed pointer \`hub skill-get ${pointer.slug}\``
              : `- ${pointer.name}: local pointer \`${pointer.loadPath}/SKILL.md\`; governed pointer \`hub skill-get ${pointer.slug}\``
          ),
          input.closeoutMode === "sessionful"
            ? "At closeout, rate every skill you loaded in the mandatory closeout command below."
            : "This sessionless lane cannot rate loaded skills; the mandatory closeout below records why.",
          ""
        ]
      : []),
    "## Closeout",
    "",
    input.closeoutMode === "sessionful"
      ? `Rate every skill you loaded and close the session: \`${skillCloseoutCommand}\`.`
      : `${FLEET_SESSIONLESS_NO_SKILL_REASON} That is a plumbing condition, not a "no reusable skill" verdict, so record it by code: \`${skillCloseoutCommand}\`. ${SESSIONLESS_CLOSEOUT_BACKENDLESS_FALLBACK}`,
    "",
    ...(fleet
      ? [
          "## Fleet lane contract",
          "",
          `Role: ${fleet.laneRole ?? "ad-hoc"}; category: ${fleet.category}; adapter: ${fleet.providerAdapter}.`,
          `Read-only: ${fleet.readOnly ? "yes" : "no"}.`,
          `Completion requires result fields: ${fleet.completionContract.requiredResultFields.join(", ")}.`,
          "If a native-addon rebuild exits 0, verify the addon's mtime changed before treating the rebuild as successful evidence.",
          ...(fleet.readOnly
            ? []
            : [
                "Before completion, run the full test suite of every package you changed; a targeted list of test files is not a substitute. If this repository has `scripts/verify-fast.test.mjs`, also run `node --test scripts/verify-fast.test.mjs`.",
                "When you move, rename or change a contract, an import or a constant, search the whole test tree for its old and new names before deciding which suites are affected.",
                "If this repository has `packages/bench/goals/serai-perf.v2.json` and you change a file listed under its `protectedArtifacts` (a web dependency bump changes `apps/web/package.json`), re-stamp that file's SHA-256 there in the same commit and run `pnpm --filter @serai/bench perf:protect` before completion."]),
          ...(fleetGuidance.length > 0 ? ["Completion guidance:", ...fleetGuidance.map((rule) => `- ${rule}`)] : []),
          ...(fleet.completionContract.externalVerifierRequired ? ["A separate verifier lane must review this lane before the fleet is considered complete."] : []),
          ...(fleet.operatingRules.length > 0 ? ["Operating rules:", ...fleet.operatingRules.map((rule) => `- ${rule}`)] : []),
          fleetResultExample
            ? `After claiming below, read the token from \`.value.task.claimToken\` in the JSON result, then complete with: \`hub task-complete --taskId ${task.id} ${scopeFlags} --claimToken <claimToken> --runStatus succeeded --input '${fleetResultExample}' --json\`.`
            : "",
          ""
        ]
      : []),
    "## Protocol",
    "",
    `All commands run with: \`${scopeFlags}\``,
    "",
    `- **First, check in** before any other work: \`hub task note --taskId ${task.id} ${scopeFlags} --note "checked in" --json\`. A delegate with no hub contact looks dead to the orchestrator's watch and may be respawned.`,
    `- **Blocked on a decision?** Ask, propose your own default, and keep a timeout: \`hub task ask --taskId ${task.id} ${scopeFlags} --question "..." --defaultAnswer "..." --ttlMinutes ${ttl} --wait --json\`. If it returns \`resolution: "answered"\`, follow the answer. A TTL requires a proposed default, and a blocking question requires a TTL. If it returns \`resolution: "expired-with-default"\` (legacy alias \`resolutionLegacy: "timed_out_default"\`), proceed with your default — never block forever. \`expired-unanswerable\` comes only from the janitor sweep of a legacy row with a TTL and no default; new questions cannot reach it.`,
    `- **At each milestone** post a short progress note: \`hub task note --taskId ${task.id} ${scopeFlags} --note "..." --json\`.`,
    `- **Before each major phase** pull guidance and acknowledge it: \`hub task messages --taskId ${task.id} ${scopeFlags} --messageKind guidance --json\`, then \`hub task ack --messageId <id> ${scopeFlags} --json\` for each. Guidance from the orchestrator is binding at the next checkpoint.`,
    `- **Done?** Your first progress note auto-checks you into \`running\`; terminal writes then require the active claim token. Run \`hub task-claim --taskId ${task.id} ${scopeFlags} --json\`, read the token from the JSON result at \`.value.task.claimToken\`, then pass it as \`--claimToken\`: \`hub task-complete --taskId ${task.id} ${scopeFlags} --claimToken <claimToken> --runStatus succeeded --input '${fleetResultExample ?? "{\"summary\":\"...\"}"}' --json\` (or \`--runStatus failed --reason "..."\` — report honestly). Every passed diagnostic \`scope\` must path-cover each entry in \`touchedFiles\`; the payload above shows the required path-scoped shape.`,
    briefPrecedenceLine,
    "",
    "Bundle questions where possible (each one context-switches the orchestrator) and always propose a default so the answer can be one word. Risky/external tools still route through `hub invoke-tool` — the dialogue never bypasses policy."
  ].join("\n");
}
