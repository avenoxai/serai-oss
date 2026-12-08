import { randomUUID } from "node:crypto";
import { compareIsoInstants, isIsoInstant } from "./iso-instant.js";
import { resolveActorAccess } from "./access.js";
import { agentIdentityInScope } from "./actors.js";
import { permissionsForSeatRole } from "./policy.js";
import { createReceipt, hashReceipt, sha256 } from "./receipt.js";
import { deterministicUuid, isUuid } from "./ids.js";
import { buildSafeEnvelope } from "./war-room.js";
import { createWorkflowTaskOnStore, delegatedTargetRiskLevel, type WorkflowTaskStore } from "./workflow-runs.js";
import { canonicalTargetToolName } from "./context/tools.js";
import { gardenerConfigFromWorkspace, runGardenerPassOnStore, type RunGardenerPassStore } from "./skill-gardener.js";
import type { AppendPersistOptions } from "./contracts/kernel-ledgers.js";
import type {
  AgentSurface,
  HubDataset,
  InboundEventRecord,
  InboundEventStatus,
  ResourceScope,
  SeatRole,
  ToolCallReceipt,
  TriggerKind,
  TriggerManagedBy,
  TriggerRegistration,
  TriggerStatus,
  UUID,
  SkillForgeCluster,
  SkillImprovementRecommendation,
  WorkflowTask
} from "./types.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function projectScope(projectId?: UUID): ResourceScope {
  return projectId ? "project" : "global";
}

function sameOptionalId(left: UUID | undefined, right: UUID | undefined): boolean {
  return (left ?? "") === (right ?? "");
}

function compareIds(left: UUID, right: UUID): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeListLimit(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

export interface CreateTriggerRegistrationInput {
  id?: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  /**
   * Optional on the store path: `registerTriggerOnStore` derives the owner from the acting
   * principal and refuses a value that names anyone else. The pure
   * `createTriggerRegistration` builder still needs it and throws when it is absent.
   */
  ownerId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  kind: TriggerKind;
  managedBy: TriggerManagedBy;
  status?: TriggerStatus;
  name: string;
  displayName?: string;
  description?: string;
  sourceProvider: string;
  sourceEvent: string;
  codePath?: string;
  codeSymbol?: string;
  codeVersion?: string;
  manualOverrideEnabled?: boolean;
  targetToolName?: string;
  targetWorkflowId?: UUID;
  safeConfig?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  now?: string;
}

export function createTriggerRegistration(input: CreateTriggerRegistrationInput): TriggerRegistration {
  if (!input.ownerId) throw new Error("A trigger registration requires an owner.");
  const now = input.now ?? new Date().toISOString();
  const status = input.status ?? "active";
  return {
    id: input.id ?? randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    scope: projectScope(input.projectId),
    ownerId: input.ownerId,
    actorId: input.actorId,
    surface: input.surface ?? "web",
    kind: input.kind,
    managedBy: input.managedBy,
    status,
    name: input.name,
    displayName: input.displayName ?? input.name,
    description: input.description,
    sourceProvider: input.sourceProvider,
    sourceEvent: input.sourceEvent,
    codePath: input.codePath,
    codeSymbol: input.codeSymbol,
    codeVersion: input.codeVersion,
    manualOverrideEnabled: input.manualOverrideEnabled ?? false,
    targetToolName: input.targetToolName,
    targetWorkflowId: input.targetWorkflowId,
    safeConfig: buildSafeEnvelope(input.safeConfig),
    createdAt: now,
    updatedAt: now,
    orphanedAt: status === "orphaned" ? now : undefined,
    metadata: input.metadata ? buildSafeEnvelope(input.metadata) : undefined
  };
}

export function triggerCodeKey(trigger: Pick<TriggerRegistration, "sourceProvider" | "sourceEvent" | "codePath" | "codeSymbol">): string {
  return [trigger.sourceProvider, trigger.sourceEvent, trigger.codePath ?? "", trigger.codeSymbol ?? ""].join(":");
}

export function reconcileCodeManagedTriggerOrphans(
  triggers: readonly TriggerRegistration[],
  activeCodeKeys: Iterable<string>,
  now: string = new Date().toISOString()
): TriggerRegistration[] {
  const active = new Set(activeCodeKeys);
  return triggers.map((trigger) => {
    // Missing code must not erase an operator's explicit pause and reactivate it when code returns.
    if (trigger.managedBy !== "code" || trigger.status === "archived" || trigger.status === "paused") return trigger;
    const codeKey = triggerCodeKey(trigger);
    if (!active.has(codeKey) && trigger.status !== "orphaned") {
      return { ...trigger, status: "orphaned", orphanedAt: now, updatedAt: now };
    }
    if (active.has(codeKey) && trigger.status === "orphaned") {
      const { orphanedAt: _orphanedAt, ...rest } = trigger;
      return { ...rest, status: "active", updatedAt: now };
    }
    return trigger;
  });
}

export interface TriggerRegistrationListInput {
  workspaceId: UUID;
  projectId?: UUID;
  surface?: AgentSurface;
  sourceProvider?: string;
  sourceEvent?: string;
  status?: TriggerStatus;
  managedBy?: TriggerManagedBy;
  kind?: TriggerKind;
  limit?: number;
}

export function listTriggerRegistrations(
  dataset: HubDataset,
  input: TriggerRegistrationListInput
): TriggerRegistration[] {
  const limit = normalizeListLimit(input.limit);
  const records = (dataset.triggerRegistrations ?? [])
    .filter((trigger) => trigger.workspaceId === input.workspaceId)
    .filter((trigger) => sameOptionalId(trigger.projectId, input.projectId))
    .filter((trigger) => !input.surface || trigger.surface === input.surface)
    .filter((trigger) => !input.sourceProvider || trigger.sourceProvider === input.sourceProvider)
    .filter((trigger) => !input.sourceEvent || trigger.sourceEvent === input.sourceEvent)
    .filter((trigger) => !input.status || trigger.status === input.status)
    .filter((trigger) => !input.managedBy || trigger.managedBy === input.managedBy)
    .filter((trigger) => !input.kind || trigger.kind === input.kind)
    .sort((left, right) => compareIsoInstants(right.updatedAt, left.updatedAt) || compareIds(left.id, right.id));
  return limit === undefined ? records : records.slice(0, limit);
}

export interface TriggerMutableStore {
  snapshot(): HubDataset;
  appendReceipt(receipt: ToolCallReceipt, options?: AppendPersistOptions): ToolCallReceipt;
  appendTriggerRegistration(registration: TriggerRegistration): TriggerRegistration;
  appendInboundEvent(event: InboundEventRecord): InboundEventRecord;
}

function sameTriggerScope(existing: TriggerRegistration, registration: TriggerRegistration): boolean {
  return existing.workspaceId === registration.workspaceId && sameOptionalId(existing.projectId, registration.projectId);
}

/**
 * Both match clauses are scoped to the registration's workspace and project. An id that belongs to
 * a trigger elsewhere is therefore never "the existing row": a caller-supplied id cannot read
 * another workspace's (or project's) registration or its `safeConfig` back as an idempotent replay.
 */
function findExistingTriggerRegistration(dataset: HubDataset, registration: TriggerRegistration): TriggerRegistration | undefined {
  return (dataset.triggerRegistrations ?? []).find(
    (existing) =>
      sameTriggerScope(existing, registration) &&
      (existing.id === registration.id ||
        (existing.sourceProvider === registration.sourceProvider &&
          existing.sourceEvent === registration.sourceEvent &&
          existing.managedBy === registration.managedBy &&
          existing.name === registration.name &&
          existing.codePath === registration.codePath &&
          existing.codeSymbol === registration.codeSymbol))
  );
}

export interface RegisterTriggerOnStoreResult {
  registration: TriggerRegistration;
  idempotent: boolean;
}

const TRIGGER_REGISTRATION_ACTION = "Registering triggers";

/**
 * The owner of a trigger is never a caller claim. It is the workspace member behind the acting
 * principal: the member an agent actor is bound to (`actor.ownerId`), or — for the web session
 * path, which attributes a seatless owner's write to the verified user id itself — the active
 * member whose user id IS the principal. Either way the member must hold a write-capable seat.
 * A supplied `ownerId` is only ever a confirmation: equal is accepted, different is refused.
 *
 * `projectId` is optional and, when supplied, adds the project rule: it must be a project of the
 * acting workspace (an unknown project and another workspace's project get the same sentence), and
 * an acting agent identity must be addressable in it (`agentIdentityInScope`: a workspace-level
 * identity belongs to every project of its workspace, a project-bound one only to its own). A
 * non-actor principal follows its member role, which is workspace-wide.
 */
export function resolveTriggerRegistrationOwner(
  dataset: HubDataset,
  input: Pick<CreateTriggerRegistrationInput, "workspaceId" | "actorId" | "ownerId" | "projectId">
): UUID {
  return resolveTriggerRegistrationPrincipal(dataset, input).ownerId;
}

interface TriggerRegistrationPrincipal {
  /** The workspace member the registration is owned by. */
  ownerId: UUID;
  /** Set only when the acting principal is an agent identity of the workspace. */
  actorId?: UUID;
}

export type TriggerRegistrationPrincipalRefusal =
  | "unbound"
  | "write_capable_required"
  | "workspace_project_required"
  | "target_project_required"
  | "owner_claim_refused";

export type TriggerRegistrationPrincipalDecision =
  | TriggerRegistrationPrincipal
  | { refusal: TriggerRegistrationPrincipalRefusal };

/** The fixed sentence for each refusal. None carries an id or any caller text. */
export const TRIGGER_REGISTRATION_REFUSALS = {
  unbound: `${TRIGGER_REGISTRATION_ACTION} requires an actor bound to a workspace member.`,
  write_capable_required: `${TRIGGER_REGISTRATION_ACTION} requires a write-capable agent identity.`,
  workspace_project_required: `${TRIGGER_REGISTRATION_ACTION} requires a project of the acting workspace.`,
  target_project_required: `${TRIGGER_REGISTRATION_ACTION} requires an agent identity that belongs to the target project.`,
  owner_claim_refused: `${TRIGGER_REGISTRATION_ACTION} does not accept a caller-supplied owner (--ownerId / ownerId): the owner is always the acting actor's workspace member.`
} as const satisfies Record<TriggerRegistrationPrincipalRefusal, string>;

/**
 * The trigger authority rule as data, so the router's refusal before an approval and the
 * registration itself read one verdict instead of one matching the other's thrown message.
 */
export function decideTriggerRegistrationPrincipal(
  dataset: HubDataset,
  input: Pick<CreateTriggerRegistrationInput, "workspaceId" | "actorId" | "ownerId" | "projectId">
): TriggerRegistrationPrincipalDecision {
  if (!input.actorId) return { refusal: "unbound" };
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  let userId: UUID | undefined;
  let canWrite = false;
  if (access.actor) {
    if (!access.userId || !access.role) return { refusal: "unbound" };
    userId = access.userId;
    canWrite = access.permissions.includes("write");
  } else {
    const workspace = dataset.workspaces.find((item) => item.id === input.workspaceId);
    const memberRole = dataset.members.find(
      (item) => item.workspaceId === input.workspaceId && item.userId === input.actorId && item.status === "active"
    )?.role;
    const role: SeatRole | undefined = workspace && workspace.ownerId === input.actorId ? "owner" : memberRole;
    if (!role) return { refusal: "unbound" };
    userId = input.actorId;
    canWrite = permissionsForSeatRole(role).includes("write");
  }
  if (!canWrite) return { refusal: "write_capable_required" };
  if (input.projectId) {
    const projectId = input.projectId;
    const known = dataset.projects.some((project) => project.id === projectId && project.workspaceId === input.workspaceId);
    if (!known) return { refusal: "workspace_project_required" };
    if (access.actor && !agentIdentityInScope(access.actor, { workspaceId: input.workspaceId, projectId })) {
      return { refusal: "target_project_required" };
    }
  }
  if (input.ownerId && input.ownerId !== userId) return { refusal: "owner_claim_refused" };
  return { ownerId: userId, actorId: access.actor?.id };
}

function resolveTriggerRegistrationPrincipal(
  dataset: HubDataset,
  input: Pick<CreateTriggerRegistrationInput, "workspaceId" | "actorId" | "ownerId" | "projectId">
): TriggerRegistrationPrincipal {
  const decision = decideTriggerRegistrationPrincipal(dataset, input);
  if (!("refusal" in decision)) return decision;
  throw new Error(TRIGGER_REGISTRATION_REFUSALS[decision.refusal]);
}

export function registerTriggerOnStore(
  store: Pick<TriggerMutableStore, "snapshot" | "appendTriggerRegistration">,
  rawInput: CreateTriggerRegistrationInput
): RegisterTriggerOnStoreResult {
  // The web route trims these three and refuses blanks; a whitespace-only value would otherwise
  // become the stored name and the provider/event match key for inbound events.
  const input = {
    ...rawInput,
    name: rawInput.name?.trim(),
    sourceProvider: rawInput.sourceProvider?.trim(),
    sourceEvent: rawInput.sourceEvent?.trim()
  };
  if (!input.name || !input.sourceProvider || !input.sourceEvent) {
    throw new Error("name, sourceProvider, and sourceEvent are required.");
  }
  const dataset = store.snapshot();
  const principal = resolveTriggerRegistrationPrincipal(dataset, input);
  // Store the catalog's own name for a resolvable alias; an unresolved name is kept verbatim.
  const targetToolName = canonicalTargetToolName(dataset, {
    ...input, actorId: principal.actorId, ownerId: principal.ownerId
  }, input.targetToolName) ?? input.targetToolName;
  // `actorId` is stored only for an agent identity. The web session path acts as a bare user id,
  // which owns the trigger but is not an actor: the actor column references agent identities.
  const registration = createTriggerRegistration({ ...input, targetToolName, ownerId: principal.ownerId, actorId: principal.actorId });
  // The append upserts by id. A supplied id that already names a trigger outside this scope is
  // refused with one sentence that says nothing about where it exists, so it can neither read nor
  // overwrite that row. Checked before the natural-key match so the refusal does not depend on
  // what the caller already registered.
  if (input.id && (dataset.triggerRegistrations ?? []).some((item) => item.id === input.id && !sameTriggerScope(item, registration))) {
    throw new Error(`${TRIGGER_REGISTRATION_ACTION} does not accept the supplied registration id.`);
  }
  const existing = findExistingTriggerRegistration(dataset, registration);
  if (existing) return { registration: existing, idempotent: true };
  return { registration: store.appendTriggerRegistration(registration), idempotent: false };
}

export interface RecordInboundEventInput {
  id?: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  triggerId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  sourceProvider: string;
  sourceEvent: string;
  externalEventId?: string;
  idempotencyKey?: string;
  payload?: unknown;
  payloadRef?: UUID;
  safePayload?: Record<string, unknown>;
  status?: InboundEventStatus;
  metadata?: Record<string, unknown>;
  now?: string;
}

export function deriveInboundEventPayloadHash(input: Pick<RecordInboundEventInput, "payload" | "safePayload">): string {
  return sha256(input.payload ?? input.safePayload ?? {});
}

export function deriveInboundEventIdempotencyKey(
  input: Pick<RecordInboundEventInput, "workspaceId" | "projectId" | "triggerId" | "sourceProvider" | "sourceEvent" | "externalEventId" | "idempotencyKey"> & {
    payloadHash: string;
  }
): string {
  if (input.idempotencyKey) return input.idempotencyKey;
  return `in_evt_${sha256({
    workspaceId: input.workspaceId,
    projectId: input.projectId ?? "global",
    triggerId: input.triggerId ?? "unbound",
    sourceProvider: input.sourceProvider,
    sourceEvent: input.sourceEvent,
    externalEventId: input.externalEventId,
    payloadHash: input.externalEventId ? undefined : input.payloadHash
  }).slice(0, 32)}`;
}

export function deriveTriggerDispatchTaskIdempotencyKey(
  event: Pick<InboundEventRecord, "workspaceId" | "projectId" | "triggerId" | "sourceProvider" | "sourceEvent" | "externalEventId" | "idempotencyKey">,
  trigger: Pick<TriggerRegistration, "id">
): string {
  return `trigger_dispatch_${sha256({
    workspaceId: event.workspaceId,
    projectId: event.projectId ?? "global",
    triggerId: event.triggerId ?? trigger.id,
    sourceProvider: event.sourceProvider,
    sourceEvent: event.sourceEvent,
    externalEventId: event.externalEventId,
    inboundEventIdempotencyKey: event.idempotencyKey
  }).slice(0, 32)}`;
}

function safePayloadForInboundEvent(input: RecordInboundEventInput): Record<string, unknown> {
  if (input.safePayload) return buildSafeEnvelope(input.safePayload);
  return isPlainObject(input.payload) ? buildSafeEnvelope(input.payload) : {};
}

export interface RecordInboundEventOnStoreResult {
  event: InboundEventRecord;
  idempotent: boolean;
  /** Replacement bytes are rejected; recovery may still dispatch the original accepted input. */
  replayConflict?: "payload-conflict";
  ingressReceipt?: ToolCallReceipt;
  rejectionReceipt?: ToolCallReceipt;
}

const INGRESS_RECEIPT_TOOL = "hub_trigger_ingress";
const INGRESS_RECEIPT_KEY = "triggerIngressReceiptId";
const DISPATCH_RECEIPT_KEY = "triggerDispatchReceiptId";
const DISPATCH_FAILURE_TOOL = "hub_trigger_dispatch_interrupted";
const REPLAY_REJECTION_TOOL = "hub_trigger_replay_rejected";
const DIAGNOSTIC_RECEIPT_KEY = "triggerDiagnosticReceiptIds";
const DIAGNOSTIC_TRUNCATED_KEY = "triggerDiagnosticReceiptsTruncated";
const MAX_DIAGNOSTIC_REFERENCES = 32;
const RESERVED_INBOUND_METADATA = [INGRESS_RECEIPT_KEY, DISPATCH_RECEIPT_KEY,
  DIAGNOSTIC_RECEIPT_KEY, DIAGNOSTIC_TRUNCATED_KEY,
  "triggerOutcome", "triggerDispatchObservation", "workflowTaskIdempotencyKey"];

interface InboundTargetBinding {
  kind: TriggerKind;
  targetToolName: string | null;
  targetWorkflowId: string | null;
}

function targetBinding(trigger: TriggerRegistration): InboundTargetBinding {
  return { kind: trigger.kind, targetToolName: trigger.targetToolName ?? null,
    targetWorkflowId: trigger.targetWorkflowId ?? null };
}

/** Same mapping the durable trigger repository applies to a non-UUID local registration id. */
function stableTriggerId(id: UUID | undefined): string | null {
  if (!id) return null;
  return isUuid(id) ? id.toLowerCase() : deterministicUuid(`trigger-registration:${id}`);
}

function inboundNaturalIdentity(event: InboundEventRecord): string {
  return sha256({ idempotencyKey: event.idempotencyKey, sourceProvider: event.sourceProvider,
    sourceEvent: event.sourceEvent, triggerId: stableTriggerId(event.triggerId) });
}

function inboundContentIdentity(event: InboundEventRecord): string {
  return sha256({ naturalIdentity: inboundNaturalIdentity(event), payloadHash: event.payloadHash,
    safePayloadHash: sha256(event.safePayload) });
}

function inEventScope(row: { workspaceId: UUID; projectId?: UUID }, event: InboundEventRecord): boolean {
  return row.workspaceId === event.workspaceId && sameOptionalId(row.projectId, event.projectId);
}

function trustedEventReceipt(receipt: ToolCallReceipt, event: InboundEventRecord): boolean {
  const { receiptHash, ...body } = receipt;
  return inEventScope(receipt, event) && receipt.metadata?.origin !== "manual" &&
    receiptHash === hashReceipt(body);
}

/** Bounded lookup hints only; outcome projection validates the fetched evidence separately. */
export function inboundEventDiagnosticReceiptIds(event: InboundEventRecord): UUID[] {
  const references = event.metadata?.[DIAGNOSTIC_RECEIPT_KEY];
  return Array.isArray(references) ? [...new Set(references.slice(0, MAX_DIAGNOSTIC_REFERENCES)
    .filter((id): id is string => typeof id === "string" && isUuid(id)))] : [];
}

function trustedEventDiagnostic(receipt: ToolCallReceipt, event: InboundEventRecord): boolean {
  if (receipt.toolName !== DISPATCH_FAILURE_TOOL && receipt.toolName !== REPLAY_REJECTION_TOOL) return false;
  const eventIdentity = inboundContentIdentity(event);
  const naturalIdentity = inboundNaturalIdentity(event);
  if (!trustedEventReceipt(receipt, event) || receipt.metadata?.origin !== "trigger-ingress-v1" ||
      receipt.metadata.eventIdentity !== eventIdentity || receipt.metadata.naturalIdentity !== naturalIdentity) return false;
  if (receipt.toolName === DISPATCH_FAILURE_TOOL) {
    const data = { eventIdentity, naturalIdentity, reason: "dispatch-interrupted" };
    return receipt.status === "failed" && receipt.metadata.reason === data.reason &&
      receipt.idempotencyKey === `trigger-dispatch-interrupted:${eventIdentity}` && receipt.inputHash === sha256(data);
  }
  if (receipt.toolName !== REPLAY_REJECTION_TOOL || receipt.status !== "blocked" ||
      receipt.metadata.reason !== "payload-conflict") return false;
  const { attemptedPayloadHash, attemptedSafePayloadHash } = receipt.metadata;
  if (![attemptedPayloadHash, attemptedSafePayloadHash].every((value) => typeof value === "string" && /^[\da-f]{64}$/.test(value))) return false;
  const prefix = `trigger-replay:${eventIdentity}:`;
  return !!receipt.idempotencyKey?.startsWith(prefix) && /^[\da-f]{64}$/.test(receipt.idempotencyKey.slice(prefix.length)) &&
    receipt.inputHash === sha256({ eventIdentity, naturalIdentity, reason: "payload-conflict", attemptedPayloadHash, attemptedSafePayloadHash });
}

function retainEventDiagnostic(store: TriggerMutableStore, event: InboundEventRecord,
  receipt: ToolCallReceipt | undefined): InboundEventRecord {
  if (!receipt) return event;
  const current = store.snapshot().inboundEvents.find((row) => row.id === event.id && inEventScope(row, event)) ?? event;
  const rawReferences = current.metadata?.[DIAGNOSTIC_RECEIPT_KEY];
  // A retry cannot silently repair malformed history. Preserve invalid references so
  // the projection remains incomplete even when this attempt adds valid evidence.
  if (rawReferences !== undefined && !Array.isArray(rawReferences)) return current;
  const references = [...new Set([...(rawReferences ?? []), receipt.id])];
  return store.appendInboundEvent({ ...current, metadata: { ...current.metadata,
    [DIAGNOSTIC_RECEIPT_KEY]: references.slice(-MAX_DIAGNOSTIC_REFERENCES),
    ...(references.length > MAX_DIAGNOSTIC_REFERENCES ? { [DIAGNOSTIC_TRUNCATED_KEY]: true } : {}) } });
}

function ingressEvidence(dataset: HubDataset, event: InboundEventRecord): {
  receipt: ToolCallReceipt; target: InboundTargetBinding | null; dispatchKey: string | null; conflicting: boolean;
} | undefined {
  const eventIdentity = inboundContentIdentity(event);
  const naturalIdentity = inboundNaturalIdentity(event);
  const receipts = dataset.receipts.filter((row) => {
    if (row.toolName !== INGRESS_RECEIPT_TOOL || row.metadata?.origin !== "trigger-ingress-v1" ||
        row.idempotencyKey !== `trigger-ingress:${eventIdentity}` ||
        row.status !== "executed" || row.metadata?.eventIdentity !== eventIdentity ||
        row.metadata?.naturalIdentity !== naturalIdentity || !trustedEventReceipt(row, event)) return false;
    const target = row.metadata?.target;
    const dispatchKey = row.metadata?.dispatchKey;
    if (dispatchKey !== null && (typeof dispatchKey !== "string" || !/^trigger_dispatch_[\da-f]{32}$/.test(dispatchKey))) return false;
    if (target !== null && (!isPlainObject(target) ||
        !["manual", "webhook", "schedule", "app-event", "gardener-pass"].includes(String(target.kind)) ||
        ![target.targetToolName, target.targetWorkflowId].every((value) => value === null || typeof value === "string"))) return false;
    return row.inputHash === sha256({ eventIdentity, naturalIdentity, target, dispatchKey });
  });
  const receipt = receipts[0];
  return receipt ? { receipt, target: receipt.metadata!.target as InboundTargetBinding | null,
    dispatchKey: receipt.metadata!.dispatchKey as string | null,
    conflicting: new Set(receipts.map((row) => sha256({ target: row.metadata!.target, dispatchKey: row.metadata!.dispatchKey }))).size > 1 } : undefined;
}

function eventTrigger(dataset: HubDataset, event: InboundEventRecord): TriggerRegistration | undefined {
  return dataset.triggerRegistrations.find((row) => stableTriggerId(row.id) === stableTriggerId(event.triggerId) && inEventScope(row, event) &&
    row.sourceProvider === event.sourceProvider && row.sourceEvent === event.sourceEvent);
}

function eventDispatchKey(event: InboundEventRecord, ingress?: ReturnType<typeof ingressEvidence>): string | undefined {
  // The signed original key survives backend alias resolution. Caller event metadata is never evidence.
  return ingress?.dispatchKey ?? (event.triggerId ? deriveTriggerDispatchTaskIdempotencyKey(event, { id: event.triggerId }) : undefined);
}

function relatedEventTasks(dataset: HubDataset, event: InboundEventRecord, key: string | undefined): WorkflowTask[] {
  return dataset.workflowTasks.filter((task) => inEventScope(task, event) &&
    (task.id === event.workflowTaskId || task.inboundEventId === event.id || task.metadata?.inboundEventId === event.id ||
      !!key && task.idempotencyKey === key));
}

/** A task key alone is insufficient: the task, its event backlink and creation receipt must agree. */
function committedEventTask(dataset: HubDataset, event: InboundEventRecord,
  ingress = ingressEvidence(dataset, event)): WorkflowTask | undefined {
  const key = eventDispatchKey(event, ingress);
  if (!key) return undefined;
  const matches = relatedEventTasks(dataset, event, key);
  if (matches.length !== 1) return undefined;
  const task = matches[0]!;
  if (task.kind !== "triggered-run" || task.idempotencyKey !== key ||
      (task.inboundEventId ?? task.metadata?.inboundEventId) !== event.id ||
      stableTriggerId(typeof task.triggerId === "string" ? task.triggerId :
        typeof task.metadata?.triggerId === "string" ? task.metadata.triggerId : undefined) !== stableTriggerId(event.triggerId)) return undefined;
  if (event.workflowTaskId && event.workflowTaskId !== task.id) return undefined;
  const receipt = dataset.receipts.find((row) => row.id === task.receiptId);
  return receipt && trustedEventReceipt(receipt, event) && ["planned", "executed"].includes(receipt.status) &&
    receipt.actorId === task.actorId && receipt.toolName === "hub_create_workflow_task" &&
    receipt.idempotencyKey === `${key}:hub_create_workflow_task`
    ? task : undefined;
}

function committedGardenerReceipt(dataset: HubDataset, event: InboundEventRecord,
  ingress = ingressEvidence(dataset, event)): ToolCallReceipt | undefined {
  const key = eventDispatchKey(event, ingress);
  if (!key) return undefined;
  return dataset.receipts.find((receipt) => receipt.toolName === "hub_gardener_run" &&
    receipt.idempotencyKey === `${key}:gardener-pass:hub_gardener_run` && receipt.status === "executed" && trustedEventReceipt(receipt, event));
}

function gardenerRepairTask(dataset: HubDataset, event: InboundEventRecord, receipt: ToolCallReceipt): WorkflowTask | undefined {
  const tasks = dataset.workflowTasks.filter((task) => inEventScope(task, event) && task.kind === "delegation" &&
    task.sourceReceiptIds.includes(receipt.id) && task.metadata?.kind === "gardener-pass");
  if (tasks.length !== 1) return undefined;
  const task = tasks[0]!;
  if (event.workflowTaskId && event.workflowTaskId !== task.id) return undefined;
  const creation = dataset.receipts.find((row) => row.id === task.receiptId);
  return creation && trustedEventReceipt(creation, event) && creation.toolName === "hub_create_workflow_task" &&
    ["planned", "executed", "blocked"].includes(creation.status) &&
    creation.actorId === task.actorId && creation.idempotencyKey === `${task.idempotencyKey}:hub_create_workflow_task` ? task : undefined;
}

export type InboundEventOutcomeState = "pending" | "dispatched" | "rejected" | "unresolved";
export interface InboundEventOutcome {
  eventId: UUID;
  state: InboundEventOutcomeState;
  reason: string;
  receivedAt: string;
  acceptance: "receipted" | "legacy-or-unavailable";
  ingressReceiptId?: UUID;
  dispatchReceiptId?: UUID;
  task?: { id: UUID; status: WorkflowTask["status"]; runId?: UUID };
  linkRepairRequired?: boolean;
  targetDrift: boolean;
  observedTaskIds: UUID[];
  rejectedReplayReceiptIds: UUID[];
  interruptedReceiptIds: UUID[];
  /** References cover a bounded diagnostic trail, never the full receipt ledger. */
  diagnosticCoverage: "snapshot-only" | "referenced-receipts-only" | "incomplete";
}

/** Snapshot evidence only. Missing rows stay unresolved; this read never authorizes or dispatches. */
export function readInboundEventOutcome(dataset: HubDataset, event: InboundEventRecord): InboundEventOutcome {
  const eventIdentity = inboundContentIdentity(event);
  const naturalIdentity = inboundNaturalIdentity(event);
  const ingress = ingressEvidence(dataset, event);
  const trigger = eventTrigger(dataset, event);
  const drift = !!ingress && sha256(ingress.target) !== sha256(trigger ? targetBinding(trigger) : null);
  const relatedTasks = relatedEventTasks(dataset, event, eventDispatchKey(event, ingress));
  const diagnostics = dataset.receipts.filter((receipt) => trustedEventDiagnostic(receipt, event));
  const rawReferences = event.metadata?.[DIAGNOSTIC_RECEIPT_KEY];
  const references = inboundEventDiagnosticReceiptIds(event);
  const truncated = event.metadata?.[DIAGNOSTIC_TRUNCATED_KEY];
  const diagnosticEvidenceUnavailable = rawReferences !== undefined && (!Array.isArray(rawReferences) ||
      rawReferences.some((id) => typeof id !== "string" || !isUuid(id))) ||
    references.some((id) => !diagnostics.some((receipt) => receipt.id === id));
  // Dropped rejection history limits the readout; it cannot revoke the accepted input.
  // A missing or invalid retained receipt still leaves admission unresolved.
  const diagnosticsIncomplete = diagnosticEvidenceUnavailable || truncated !== undefined && truncated !== false ||
    Array.isArray(rawReferences) && rawReferences.length > MAX_DIAGNOSTIC_REFERENCES;
  const base = { eventId: event.id, receivedAt: event.receivedAt,
    acceptance: ingress ? "receipted" as const : "legacy-or-unavailable" as const,
    ingressReceiptId: ingress?.receipt.id, targetDrift: drift,
    observedTaskIds: relatedTasks.map((task) => task.id),
    rejectedReplayReceiptIds: diagnostics.filter((receipt) => receipt.toolName === REPLAY_REJECTION_TOOL).map((receipt) => receipt.id),
    interruptedReceiptIds: diagnostics.filter((receipt) => receipt.toolName === DISPATCH_FAILURE_TOOL).map((receipt) => receipt.id),
    diagnosticCoverage: diagnosticsIncomplete ? "incomplete" as const : rawReferences === undefined
      ? "snapshot-only" as const : "referenced-receipts-only" as const };
  const task = committedEventTask(dataset, event, ingress);
  const gardener = committedGardenerReceipt(dataset, event, ingress);
  const repairTask = gardener ? gardenerRepairTask(dataset, event, gardener) : undefined;
  const changedInput = dataset.receipts.some((receipt) => receipt.toolName === INGRESS_RECEIPT_TOOL &&
    receipt.status === "executed" && receipt.metadata?.origin === "trigger-ingress-v1" &&
    receipt.metadata?.naturalIdentity === naturalIdentity && receipt.metadata.eventIdentity !== eventIdentity &&
    trustedEventReceipt(receipt, event) && receipt.inputHash === sha256({
      eventIdentity: receipt.metadata.eventIdentity, naturalIdentity,
      target: receipt.metadata.target, dispatchKey: receipt.metadata.dispatchKey }));
  if (changedInput) return { ...base, state: "unresolved", reason: "acceptance-content-mismatch" };
  if (ingress?.conflicting) return { ...base, state: "unresolved", reason: "conflicting-acceptance-bindings" };
  if (task && ingress && (!ingress.target || (task.targetToolName ?? null) !== ingress.target.targetToolName ||
      (task.targetWorkflowId ?? null) !== ingress.target.targetWorkflowId)) {
    return { ...base, state: "unresolved", reason: "committed-target-mismatch",
      task: { id: task.id, status: task.status, runId: task.runId } };
  }
  // Compare against the task writer's sanitized representation, including its owned truncation
  // markers. Never sanitize the observed task here: altered stored content must still disagree.
  if (task && ingress && sha256(task.safeInput) !== sha256(buildSafeEnvelope({ ...event.safePayload,
      targetToolName: ingress.target?.targetToolName ?? undefined, targetWorkflowId: ingress.target?.targetWorkflowId ?? undefined },
    { markTruncations: true }))) {
    return { ...base, state: "unresolved", reason: "committed-payload-mismatch",
      task: { id: task.id, status: task.status, runId: task.runId } };
  }
  if (gardener && ingress && (ingress.target?.kind !== "gardener-pass" ||
      ingress.target.targetToolName || ingress.target.targetWorkflowId)) {
    return { ...base, state: "unresolved", reason: "committed-target-mismatch" };
  }
  if (gardener && typeof gardener.metadata?.recommendationCount === "number" && gardener.metadata.recommendationCount > 0 && !repairTask) {
    return { ...base, state: "unresolved", reason: "gardener-repair-evidence-unavailable", dispatchReceiptId: gardener.id };
  }
  if ((task || gardener) && (event.status === "failed" || event.status === "discarded")) {
    return { ...base, state: "unresolved", reason: "terminal-event-has-dispatch-evidence",
      ...(task ? { task: { id: task.id, status: task.status, runId: task.runId } } : {}) };
  }
  if (task || gardener) return { ...base, state: "dispatched", reason: task ? "task-materialized" : "gardener-receipted",
    dispatchReceiptId: task?.receiptId ?? gardener?.id,
    linkRepairRequired: event.status !== "dispatched" || !!task &&
      (event.workflowTaskId !== task.id || task.inboundEventId !== event.id || task.triggerId !== event.triggerId) ||
      !!repairTask && event.workflowTaskId !== repairTask.id,
    ...(task || repairTask ? { task: { id: (task ?? repairTask)!.id, status: (task ?? repairTask)!.status, runId: (task ?? repairTask)!.runId } } : {}) };
  if (event.status === "dispatched" || event.workflowTaskId || relatedTasks.length) {
    return { ...base, state: "unresolved", reason: "dispatch-evidence-unavailable" };
  }
  if (event.status === "failed" || event.status === "discarded") {
    return { ...base, state: "rejected", reason: event.error === "dispatch-state-requires-evidence"
      ? event.error : `event-${event.status}` };
  }
  if (!ingress) return { ...base, state: "unresolved", reason: event.actorId
    ? "acceptance-evidence-unavailable" : "acceptance-actor-unavailable" };
  if (diagnosticEvidenceUnavailable) return { ...base, state: "unresolved", reason: "diagnostic-evidence-unavailable" };
  if (event.orphaned || !trigger) return { ...base, state: "unresolved", reason: "registration-unresolved" };
  if (drift) return { ...base, state: "unresolved", reason: "target-binding-changed" };
  if (trigger.status === "paused") return { ...base, state: "pending", reason: "trigger-paused" };
  if (trigger.status !== "active") return { ...base, state: "unresolved", reason: `trigger-${trigger.status}` };
  if (!trigger.targetToolName && !trigger.targetWorkflowId && trigger.kind !== "gardener-pass") {
    return { ...base, state: "unresolved", reason: "target-missing" };
  }
  if (trigger.kind === "gardener-pass" && !trigger.targetToolName && !trigger.targetWorkflowId &&
      !gardenerConfigFromWorkspace(dataset.workspaces.find((workspace) => workspace.id === event.workspaceId)).enabled) {
    return { ...base, state: "pending", reason: "gardener-disabled" };
  }
  if (base.interruptedReceiptIds.length) return { ...base, state: "unresolved", reason: "dispatch-interrupted" };
  return { ...base, state: "pending", reason: "awaiting-dispatch" };
}

function appendEventEvidence(store: TriggerMutableStore, event: InboundEventRecord, input: {
  toolName: string; status: "executed" | "blocked" | "failed"; key: string; data: Record<string, unknown>; actorId?: UUID;
}): ToolCallReceipt | undefined {
  const existing = store.snapshot().receipts.find((receipt) => inEventScope(receipt, event) &&
    receipt.toolName === input.toolName && receipt.idempotencyKey === input.key);
  if (existing) return existing;
  const actorId = event.actorId ?? input.actorId;
  if (!actorId) return undefined;
  const data = { eventIdentity: inboundContentIdentity(event), naturalIdentity: inboundNaturalIdentity(event), ...input.data };
  return store.appendReceipt(createReceipt({ workspaceId: event.workspaceId, projectId: event.projectId,
    actorId, toolName: input.toolName, riskLevel: "read", status: input.status,
    idempotencyKey: input.key, input: data, metadata: { origin: "trigger-ingress-v1", ...data } }));
}

/** Metadata key naming the workspace member who recorded an inbound event without an agent seat. */
const INBOUND_EVENT_RECORDED_BY_USER_KEY = "recordedByUserId";

/**
 * Who recorded an inbound event. `actorId` is an agent identity (the actor column references agent
 * identities); `userId` is a workspace member acting without a seat, which is what the web session
 * path supplies for a signed-in member who holds no agent identity in scope. An id this dataset
 * knows neither as an identity nor as a member is passed through unchanged: the hydrated actor
 * list is a window, so absence from it does not prove the identity does not exist.
 */
function resolveInboundEventPrincipal(
  dataset: HubDataset,
  input: Pick<RecordInboundEventInput, "workspaceId" | "actorId">
): { actorId?: UUID; userId?: UUID } {
  const principalId = input.actorId;
  if (!principalId) return {};
  if (resolveActorAccess(dataset, input.workspaceId, principalId).actor) return { actorId: principalId };
  const workspace = dataset.workspaces.find((item) => item.id === input.workspaceId);
  const member = dataset.members.some(
    (item) => item.workspaceId === input.workspaceId && item.userId === principalId && item.status === "active"
  );
  if (member || workspace?.ownerId === principalId) return { userId: principalId };
  return { actorId: principalId };
}

/** The stored metadata: the caller's safe envelope, with the recorder key owned by the hub. */
function inboundEventMetadata(
  input: Pick<RecordInboundEventInput, "metadata">,
  recordedByUserId: UUID | undefined
): Record<string, unknown> | undefined {
  if (!input.metadata && !recordedByUserId) return undefined;
  const metadata = buildSafeEnvelope(input.metadata ?? {});
  delete metadata[INBOUND_EVENT_RECORDED_BY_USER_KEY];
  for (const key of RESERVED_INBOUND_METADATA) delete metadata[key];
  if (recordedByUserId) metadata[INBOUND_EVENT_RECORDED_BY_USER_KEY] = recordedByUserId;
  return metadata;
}

function resolveInboundTrigger(dataset: HubDataset, input: RecordInboundEventInput): TriggerRegistration | undefined {
  const matches = (dataset.triggerRegistrations ?? []).filter(
    (candidate) =>
      candidate.workspaceId === input.workspaceId &&
      sameOptionalId(candidate.projectId, input.projectId) &&
      candidate.sourceProvider === input.sourceProvider &&
      candidate.sourceEvent === input.sourceEvent
  );
  if (input.triggerId) return matches.find((candidate) => stableTriggerId(candidate.id) === stableTriggerId(input.triggerId));
  const activeMatches = matches.filter((candidate) => candidate.status === "active");
  return activeMatches.length === 1 ? activeMatches[0] : undefined;
}

export function recordInboundEventOnStore(
  store: TriggerMutableStore,
  input: RecordInboundEventInput
): RecordInboundEventOnStoreResult {
  const sourceProvider = typeof input.sourceProvider === "string" ? input.sourceProvider.trim() : "";
  const sourceEvent = typeof input.sourceEvent === "string" ? input.sourceEvent.trim() : "";
  if (!sourceProvider || !sourceEvent) throw new Error("sourceProvider and sourceEvent are required.");
  if (input.status !== undefined && !["received", "queued", "dispatched", "failed", "discarded"].includes(input.status)) {
    throw new Error("Inbound event status is not supported.");
  }
  if (input.now !== undefined && !isIsoInstant(input.now)) throw new Error("Inbound event now must be an ISO timestamp.");
  input = { ...input, sourceProvider, sourceEvent };
  const dataset = store.snapshot();
  const trigger = resolveInboundTrigger(dataset, input);
  // Generated keys retain their original caller-spelling contract: hydration can canonicalize
  // the registration row, but repeating the same alias must still derive the accepted key.
  const effectiveTriggerId = input.triggerId ?? trigger?.id;
  const payloadHash = deriveInboundEventPayloadHash(input);
  const idempotencyKey = deriveInboundEventIdempotencyKey({ ...input, triggerId: effectiveTriggerId, payloadHash });
  const eventId = input.id ?? deterministicUuid(`inbound-event-v2:${sha256({ workspaceId: input.workspaceId,
    projectId: input.projectId ?? null, sourceProvider: input.sourceProvider, sourceEvent: input.sourceEvent,
    triggerId: stableTriggerId(effectiveTriggerId), idempotencyKey })}`);
  const matchesRegistration = (event: InboundEventRecord): boolean =>
    event.workspaceId === input.workspaceId &&
    sameOptionalId(event.projectId, input.projectId) &&
    stableTriggerId(event.triggerId) === stableTriggerId(effectiveTriggerId) &&
    event.sourceProvider === input.sourceProvider && event.sourceEvent === input.sourceEvent;
  const matchesNaturalInput = (event: InboundEventRecord): boolean =>
    matchesRegistration(event) && event.idempotencyKey === idempotencyKey;
  // A generated id may already be occupied by an explicitly named row. Check both before any
  // receipt or row append, using the same natural identity that recognizes a redelivery.
  if (dataset.inboundEvents.some((event) => event.id === eventId && !matchesNaturalInput(event))) {
    throw new Error("Inbound event id is already bound to another input.");
  }
  const existing = (dataset.inboundEvents ?? []).find(matchesNaturalInput);
  // A different spelling may generate a different key for an already observed provider delivery.
  // Its old spelling/key provenance may no longer be available after hydration; do not guess or
  // create another task. An explicit original key is sufficient to resume the normal replay path.
  if (!existing && !input.idempotencyKey && dataset.inboundEvents.some((event) =>
      matchesRegistration(event) && event.externalEventId === input.externalEventId &&
      (Boolean(input.externalEventId) || event.payloadHash === payloadHash))) {
    throw new Error("Inbound event delivery already has another key; retry with its original idempotency key.");
  }
  if (existing) {
    const attemptedSafePayloadHash = sha256(safePayloadForInboundEvent(input));
    const replayConflict = existing.payloadHash !== payloadHash || sha256(existing.safePayload) !== attemptedSafePayloadHash
      ? "payload-conflict" as const : undefined;
    const rejectionReceipt = replayConflict && existing.status !== "failed" && existing.status !== "discarded" ? appendEventEvidence(store, existing, {
      toolName: REPLAY_REJECTION_TOOL, status: "blocked",
      key: `trigger-replay:${inboundContentIdentity(existing)}:${sha256({ payloadHash, attemptedSafePayloadHash, effectiveTriggerId })}`,
      data: { reason: replayConflict, attemptedPayloadHash: payloadHash, attemptedSafePayloadHash }
    }) : undefined;
    return { event: retainEventDiagnostic(store, existing, rejectionReceipt), idempotent: true, replayConflict, rejectionReceipt,
      ingressReceipt: ingressEvidence(store.snapshot(), existing)?.receipt };
  }

  const now = input.now ?? new Date().toISOString();
  // `actorId` is stored only for an agent identity. A workspace member recording without a seat
  // (the web session path) is named in metadata instead, and the event falls back to the trigger's
  // actor exactly as an event recorded with no actor does.
  const principal = resolveInboundEventPrincipal(dataset, input);
  const event: InboundEventRecord = {
    id: eventId,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    triggerId: effectiveTriggerId,
    actorId: principal.actorId ?? trigger?.actorId,
    surface: input.surface ?? trigger?.surface ?? "web",
    sourceProvider: input.sourceProvider,
    sourceEvent: input.sourceEvent,
    externalEventId: input.externalEventId,
    idempotencyKey,
    payloadHash,
    payloadRef: input.payloadRef,
    safePayload: safePayloadForInboundEvent(input),
    status: input.status === "dispatched" ? "failed" : input.status ?? "received",
    orphaned: !trigger,
    receivedAt: now,
    replayOfEventId: undefined,
    metadata: inboundEventMetadata(input, principal.userId)
  };
  if (input.status === "dispatched") { event.failedAt = now; event.error = "dispatch-state-requires-evidence"; }
  const ingressReceipt = event.status !== "failed" && event.status !== "discarded"
    ? appendEventEvidence(store, event, { toolName: INGRESS_RECEIPT_TOOL, status: "executed",
      key: `trigger-ingress:${inboundContentIdentity(event)}`,
      data: { target: trigger ? targetBinding(trigger) : null, dispatchKey: eventDispatchKey(event) ?? null } }) : undefined;
  // This hub-owned pointer lets an execution-only cold read key in the original binding.
  // Readers still validate the receipt's scope, hash and content; the pointer is not authority.
  if (ingressReceipt) event.metadata = { ...event.metadata, [INGRESS_RECEIPT_KEY]: ingressReceipt.id };
  return { event: store.appendInboundEvent(event), idempotent: false, ingressReceipt };
}

export interface TriggerRecordRepository extends TriggerMutableStore {
  recordInboundEvent(input: RecordInboundEventInput): RecordInboundEventOnStoreResult;
  recordInboundEventAtomic?(input: RecordInboundEventInput): Promise<RecordInboundEventOnStoreResult>;
}

/** Hosted ingress must load accepted input before treating windowed absence as a new delivery. */
export async function recordInboundEventViaStore(
  store: TriggerRecordRepository, input: RecordInboundEventInput
): Promise<RecordInboundEventOnStoreResult> {
  return store.recordInboundEventAtomic ? store.recordInboundEventAtomic(input) : store.recordInboundEvent(input);
}

/** Preserve accepted input and a fixed failure diagnostic, without copying provider error text. */
export function recordInboundEventDispatchInterruptionOnStore(
  store: TriggerMutableStore, event: InboundEventRecord
): InboundEventRecord {
  const diagnostic = appendEventEvidence(store, event, { toolName: DISPATCH_FAILURE_TOOL, status: "failed",
    key: `trigger-dispatch-interrupted:${inboundContentIdentity(event)}`, data: { reason: "dispatch-interrupted" } });
  return retainEventDiagnostic(store, event, diagnostic);
}

// P4.R1: dispatch needs to also create the claimable task, so the store must satisfy both
// the trigger-mutation and workflow-task surfaces. InMemoryHubStore already does both.
export interface TriggerDispatchStore extends TriggerMutableStore, WorkflowTaskStore {
  appendDelegationRecord(record: import("./types.js").DelegationRecord): import("./types.js").DelegationRecord;
  appendSkillImprovement(recommendation: SkillImprovementRecommendation): SkillImprovementRecommendation;
  appendSkillForgeCluster(cluster: SkillForgeCluster): SkillForgeCluster;
}

export type RecordInboundEventAndDispatchInput = RecordInboundEventInput & {
  actorId: UUID;
  surface: AgentSurface;
};

export interface RecordInboundEventAndDispatchResult extends RecordInboundEventOnStoreResult {
  task?: WorkflowTask;
  receipt?: ToolCallReceipt;
  dispatched: boolean;
  outcome?: InboundEventOutcome;
}

/** Reconcile actual committed rows, including registration aliases, rather than reusing a plan verdict. */
export function reconcileInboundDispatchResult(dataset: HubDataset, result: RecordInboundEventAndDispatchResult,
  expectedEvent: InboundEventRecord = result.event): RecordInboundEventAndDispatchResult {
  const committed = dataset.inboundEvents.find((event) => event.id === result.event.id && inEventScope(event, result.event));
  const event = committed ?? result.event;
  let outcome = readInboundEventOutcome(dataset, event);
  if (result.outcome?.reason === "committed-input-mismatch" ||
      !inEventScope(event, expectedEvent) || inboundContentIdentity(expectedEvent) !== inboundContentIdentity(event)) {
    outcome = { ...outcome, state: "unresolved", reason: "committed-input-mismatch" };
  } else if (!committed) {
    outcome = { ...outcome, state: "unresolved", reason: "event-evidence-unavailable" };
  }
  return { ...result, event, outcome, dispatched: outcome.state === "dispatched" };
}

export interface TriggerDispatchRepository extends TriggerDispatchStore {
  recordInboundEventAndDispatch(input: RecordInboundEventAndDispatchInput): RecordInboundEventAndDispatchResult;
  recordInboundEventAndDispatchAtomic?(input: RecordInboundEventAndDispatchInput): Promise<RecordInboundEventAndDispatchResult>;
}

/**
 * P4.R1 — record an inbound event and MATERIALIZE its trigger's declared target as a
 * claimable `waiting_agent` task. The hub LINKS and STORES: it never executes the target
 * tool/workflow. The connected agent later pulls the task (hub_list_workflow_tasks) and
 * acts; the agent's eventual tool invocation is gated by policy/approval as usual — so the
 * materialized task is created with requiresApproval:false (claimable now, gated at use).
 * Dispatch is skipped unless the event is received/queued, and for an orphaned event,
 * a non-active trigger, or a trigger with no target.
 */
export function recordInboundEventAndDispatchOnStore(
  store: TriggerDispatchStore,
  input: RecordInboundEventAndDispatchInput
): RecordInboundEventAndDispatchResult {
  const recorded = recordInboundEventOnStore(store, input);
  const event = recorded.event;
  const finish = (result: { event?: InboundEventRecord; task?: WorkflowTask; receipt?: ToolCallReceipt } = {}): RecordInboundEventAndDispatchResult => {
    const current = result.event ?? event;
    const outcome = readInboundEventOutcome(store.snapshot(), current);
    return { ...recorded, ...result, event: current, outcome,
      dispatched: outcome.state === "dispatched" };
  };
  // A redelivery can retry the original durable input; replacement payload bytes are never used.
  if (event.status === "failed" || event.status === "discarded") return finish();

  // Recover committed work BEFORE looking at today's registration. A later pause or retarget
  // cannot erase a task that already exists, and recovery must never create a second task.
  const committed = committedEventTask(store.snapshot(), event);
  const gardenerReceipt = committedGardenerReceipt(store.snapshot(), event);
  if (committed || gardenerReceipt) {
    if (readInboundEventOutcome(store.snapshot(), event).state !== "dispatched") return finish();
    const linkedTask = committed && (committed.inboundEventId !== event.id || committed.triggerId !== event.triggerId)
      ? store.appendWorkflowTask({ ...committed, inboundEventId: event.id, triggerId: event.triggerId })
      : committed ?? (gardenerReceipt ? gardenerRepairTask(store.snapshot(), event, gardenerReceipt) : undefined);
    const recovered = event.status === "dispatched" && (!linkedTask || event.workflowTaskId === linkedTask.id)
      ? event : store.appendInboundEvent({ ...event, status: "dispatched", dispatchedAt: event.dispatchedAt ?? input.now ?? new Date().toISOString(),
          workflowTaskId: linkedTask?.id ?? event.workflowTaskId,
          metadata: { ...event.metadata, [DISPATCH_RECEIPT_KEY]: linkedTask?.receiptId ?? gardenerReceipt?.id } });
    return finish({ event: recovered, task: linkedTask,
      receipt: gardenerReceipt ?? store.snapshot().receipts.find((receipt) => receipt.id === linkedTask?.receiptId) });
  }
  // A claimed completion or a partial task without its evidence is not a licence to create more.
  if (event.status === "dispatched" || event.workflowTaskId || relatedEventTasks(store.snapshot(), event,
      eventDispatchKey(event, ingressEvidence(store.snapshot(), event))).length) return finish();
  if (event.status !== "received" && event.status !== "queued") return finish();
  const trigger = eventTrigger(store.snapshot(), event);
  const ingress = ingressEvidence(store.snapshot(), event);
  if (!ingress || ingress.conflicting || event.orphaned || !trigger || trigger.status !== "active" ||
      sha256(ingress.target) !== sha256(targetBinding(trigger))) return finish();
  // A preparatory receipt with incompatible input makes acceptance ambiguous even when this
  // row has its own matching receipt. Only coherent pending work or a known interruption retries.
  const admission = readInboundEventOutcome(store.snapshot(), event);
  if (admission.state !== "pending" && admission.reason !== "dispatch-interrupted") return finish();
  const now = input.now ?? new Date().toISOString();

  try {
    if (!trigger.targetToolName && !trigger.targetWorkflowId) {
      if (trigger.kind !== "gardener-pass") return finish();
      const result = runGardenerPassOnStore(store as unknown as RunGardenerPassStore, {
        workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId,
        surface: input.surface, apply: true,
        idempotencyKey: `${eventDispatchKey(event, ingress)}:gardener-pass`, now
      });
      if (!result.receipt) return finish();
      const linkedTask = result.delegation?.task;
      const dispatchedEvent = store.appendInboundEvent({ ...event, status: "dispatched", dispatchedAt: now,
        workflowTaskId: linkedTask?.id,
        metadata: { ...event.metadata, [DISPATCH_RECEIPT_KEY]: result.receipt.id,
          ...(linkedTask?.idempotencyKey ? { workflowTaskIdempotencyKey: linkedTask.idempotencyKey } : {}) } });
      return finish({ event: dispatchedEvent, task: linkedTask, receipt: result.receipt });
    }

    // The recorder's agent identity, else the registration's agent. A human user id never
    // becomes the task actor; registerTriggerOnStore still owns registration authority.
    const dispatchActorId = resolveInboundEventPrincipal(store.snapshot(), input).actorId ?? trigger.actorId;
    if (!dispatchActorId) return finish();
    const taskResult = createWorkflowTaskOnStore(store, {
      workspaceId: input.workspaceId, projectId: input.projectId, actorId: dispatchActorId, surface: input.surface,
      kind: "triggered-run", title: `Triggered run: ${trigger.displayName ?? trigger.name}`,
      description: `Inbound ${event.sourceProvider}/${event.sourceEvent} fired trigger ${trigger.name}`,
      assignedActorId: trigger.actorId ?? dispatchActorId,
      targetToolName: trigger.targetToolName, targetWorkflowId: trigger.targetWorkflowId,
      safeInput: { ...event.safePayload, targetToolName: trigger.targetToolName, targetWorkflowId: trigger.targetWorkflowId },
      sourceReceiptIds: [event.id], idempotencyKey: eventDispatchKey(event, ingress),
      // Tasks stay claimable; the eventual invocation enforces its own policy and approval.
      requiresApproval: false,
      riskLevel: delegatedTargetRiskLevel(store.snapshot(), { workspaceId: input.workspaceId,
        projectId: input.projectId, targetToolName: trigger.targetToolName }),
      metadata: { triggerId: trigger.id, inboundEventId: event.id, inboundEventIdempotencyKey: event.idempotencyKey,
        sourceProvider: event.sourceProvider, sourceEvent: event.sourceEvent }, now
    });
    const linkedTask = store.appendWorkflowTask({ ...taskResult.task, inboundEventId: event.id, triggerId: trigger.id, updatedAt: now });
    const dispatchedEvent = store.appendInboundEvent({ ...event, status: "dispatched", dispatchedAt: now,
      workflowTaskId: linkedTask.id,
      metadata: { ...event.metadata, [DISPATCH_RECEIPT_KEY]: taskResult.receipt.id, workflowTaskIdempotencyKey: linkedTask.idempotencyKey } });
    return finish({ event: dispatchedEvent, task: linkedTask, receipt: taskResult.receipt });
  } catch {
    // Preserve accepted work and a fixed diagnostic without reflecting a provider/database error.
    // Retrying reuses the original event/task keys; any committed task is recovered above.
    return finish({ event: recordInboundEventDispatchInterruptionOnStore(store, event) });
  }
}

export async function recordInboundEventAndDispatchViaStore(
  store: TriggerDispatchRepository,
  input: RecordInboundEventAndDispatchInput
): Promise<RecordInboundEventAndDispatchResult> {
  const result = store.recordInboundEventAndDispatchAtomic
    ? await store.recordInboundEventAndDispatchAtomic(input) : store.recordInboundEventAndDispatch(input);
  return reconcileInboundDispatchResult(store.snapshot(), result);
}

export interface InboundEventListInput {
  workspaceId: UUID;
  projectId?: UUID;
  triggerId?: UUID;
  surface?: AgentSurface;
  sourceProvider?: string;
  sourceEvent?: string;
  status?: InboundEventStatus;
  orphaned?: boolean;
  limit?: number;
}

export function listInboundEvents(dataset: HubDataset, input: InboundEventListInput): InboundEventRecord[] {
  const limit = normalizeListLimit(input.limit);
  const records = (dataset.inboundEvents ?? [])
    .filter((event) => event.workspaceId === input.workspaceId)
    .filter((event) => sameOptionalId(event.projectId, input.projectId))
    .filter((event) => !input.triggerId || event.triggerId === input.triggerId)
    .filter((event) => !input.surface || event.surface === input.surface)
    .filter((event) => !input.sourceProvider || event.sourceProvider === input.sourceProvider)
    .filter((event) => !input.sourceEvent || event.sourceEvent === input.sourceEvent)
    .filter((event) => !input.status || event.status === input.status)
    .filter((event) => input.orphaned === undefined || event.orphaned === input.orphaned)
    .sort((left, right) => compareIsoInstants(right.receivedAt, left.receivedAt) || compareIds(left.id, right.id));
  return limit === undefined ? records : records.slice(0, limit);
}

/** Every returned row has one state; the counts make no claim about rows outside this snapshot/window. */
export function inboundEventOutcomeTrail(dataset: HubDataset, events: readonly InboundEventRecord[],
  viewer?: { actorId?: UUID; userId?: UUID }) {
  const outcomes = events.map((event) => {
    const outcome = readInboundEventOutcome(dataset, event);
    if (!viewer) return outcome;
    const access = resolveActorAccess(dataset, event.workspaceId, viewer.actorId);
    const userId = viewer.userId ?? access.userId;
    const workspace = dataset.workspaces.find((row) => row.id === event.workspaceId);
    const role = userId && (workspace?.ownerId === userId ? "owner" : dataset.members.find((member) =>
      member.workspaceId === event.workspaceId && member.userId === userId && member.status === "active")?.role);
    const readableIds = new Set(dataset.workflowTasks.filter((task) => inEventScope(task, event) &&
      (viewer.actorId && (viewer.actorId === task.actorId || viewer.actorId === task.assignedActorId) ||
        role === "owner" || role === "admin")).map((task) => task.id));
    const { task, ...base } = outcome;
    return { ...base, ...(task && readableIds.has(task.id) ? { task } : {}),
      observedTaskIds: outcome.observedTaskIds.filter((id) => readableIds.has(id)) };
  });
  const counts: Record<InboundEventOutcomeState, number> = { pending: 0, dispatched: 0, rejected: 0, unresolved: 0 };
  for (const outcome of outcomes) counts[outcome.state]++;
  return { coverage: "returned-events-only" as const, fullStoreCoverage: "not-established" as const,
    observedEventCount: events.length, counts, outcomes };
}
