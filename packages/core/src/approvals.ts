import { randomUUID } from "node:crypto";
import { isoInstantToEpochMs } from "./iso-instant.js";
import { canonicalGitPushUrl, isInputBoundApprovalTool } from "./path-guards.js";
import { redactDetectedSecretSpans } from "./secret-patterns.js";
import { createReceipt, sha256, stableJson } from "./receipt.js";
import { knobNumber, type HubTuning } from "./tuning/index.js";
import { GATE_GRANT_TTL_MAX_MINUTES, GATE_GRANT_TTL_MIN_MINUTES, GATE_REQUEST_TTL_MAX_MINUTES } from "./tuning/knobs/policy-ttl.js";
import type { AgentSurface, ApprovalRequest, ApprovalStatus, HubDataset, RiskLevel, ToolCallReceipt, ToolCatalogEntry, UUID } from "./types.js";

export { canonicalGitPushUrl } from "./path-guards.js";

/** A deliberate decision-domain refusal, distinct from storage and runtime failures. */
export class DecisionRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecisionRefusalError";
  }
}

export const HOST_EXECUTION_TICKET_METADATA_KEY = "hostExecutionTicket";

/** Tolerated process/database clock skew when establishing approval chronology. */
export const APPROVAL_EXPIRY_CLOCK_SKEW_MS = 60_000;

/** Host-owned transport tickets reuse approval storage for atomic one-time consumption only. */
export function isHostExecutionTicketApproval(approval: Pick<ApprovalRequest, "metadata">): boolean {
  const value = approval.metadata?.[HOST_EXECUTION_TICKET_METADATA_KEY];
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

// ---------------------------------------------------------------------------
// The two lifetimes of an approval
// ---------------------------------------------------------------------------

/**
 * `expiresAt` bounds ONE thing for a hand-made approval and TWO different things for one the
 * governed-invocation gate opened on an agent's behalf:
 *
 *  - how long a PENDING request waits for a human to decide, and
 *  - how long the GRANT is usable once that human has decided.
 *
 * Collapsing both into the request timestamp makes a Friday-evening request approved on Monday
 * morning dead on arrival: the human's decision lands on an approval that expired on Saturday.
 * A gate-created approval therefore carries a marker naming the grant lifetime, stamped at
 * REQUEST time so a later knob change can never lengthen (or shorten) an approval that already
 * exists, and so validating a grant needs no knob lookup at all.
 *
 * Everything without the marker keeps today's single-deadline semantics exactly: a caller-supplied
 * `ttlMinutes` still bounds both the wait and the use.
 */
export const APPROVAL_LIFETIME_METADATA_KEY = "lifetime";

export interface GateApprovalLifetimeMarker {
  kind: "gate";
  /** Minutes the grant stays usable, counted from `decidedAt`, not from `requestedAt`. */
  grantTtlMinutes: number;
}

/**
 * Which deadline governs an approval right now, so an error message or a UI can name the real
 * reason: `wait` is the request deadline (`expiresAt`), `grant` is the decision-anchored one,
 * `none` means the approval has neither.
 */
export type ApprovalLifetimeDeadlineKind = "wait" | "grant" | "none";

export interface ApprovalLifetimeState {
  kind: ApprovalLifetimeDeadlineKind;
  /** Epoch ms of the governing deadline; absent when the deadline is unknowable or `none`. */
  deadlineMs?: number;
  /** ISO rendering of `deadlineMs`, for surfaces that report a time to a human. */
  deadline?: string;
  /** Fail-closed usability flag: true also for malformed deadlines or a future gate decision. */
  expired: boolean;
}

/**
 * Read the gate marker, or `undefined` when it is absent OR malformed. A malformed marker falls
 * back to today's single `expiresAt` rule (stricter, since the request deadline is the earlier
 * one in the case that matters) and NEVER to "no deadline": corrupted metadata must not be able
 * to mint an immortal approval. The upper bound mirrors the knob's own max, so an override that
 * the tuning validator would reject cannot be smuggled in through a stored marker either.
 */
export function gateApprovalLifetimeMarker(
  approval: Pick<ApprovalRequest, "metadata">
): GateApprovalLifetimeMarker | undefined {
  const raw = approval.metadata?.[APPROVAL_LIFETIME_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const marker = raw as Record<string, unknown>;
  if (marker.kind !== "gate") return undefined;
  const grantTtlMinutes = marker.grantTtlMinutes;
  if (typeof grantTtlMinutes !== "number" || !Number.isFinite(grantTtlMinutes)) return undefined;
  if (grantTtlMinutes < GATE_GRANT_TTL_MIN_MINUTES || grantTtlMinutes > GATE_GRANT_TTL_MAX_MINUTES) return undefined;
  return { kind: "gate", grantTtlMinutes };
}

/**
 * The single place that answers "which deadline applies to this approval, and has it passed?".
 * `validateApprovalForTool`, the resume-status expiry branch, the pending list and the expiry
 * sweep all go through this; no second copy of the comparison exists inside these callers.
 *
 * The rule for an APPROVED gate approval is the EARLIER of `decidedAt + grant minutes` and
 * `expiresAt`: a granted approval is usable for the grant window after the decision, and never
 * later than the wait window after the request. The upper bound is not cosmetic — the production
 * reservation is a SQL function that only admits a row
 * `where a.status = 'approved' and (a.expires_at is null or a.expires_at > now())`
 * (supabase/migrations/20260908000100_authority_boundary.sql:248), mirrored by every TypeScript
 * store. A deadline allowed to run past `expiresAt` would validate here and then fail to reserve
 * with a confusing error, so the min keeps every layer in agreement by construction.
 *
 * Fail-closed rules, in order:
 *  - an `expiresAt` that is present but not a strict zoned ISO instant is EXPIRED (corrupted storage must not read
 *    as immortal — this is stricter than the old `new Date(x) <= now` comparison, which was
 *    false for NaN);
 *  - an approved gate approval with a missing, malformed or future `decidedAt` is EXPIRED
 *    (the compatibility field means unusable, including a grant that has not started);
 *  - a gate request that had already lapsed when the human decided stays EXPIRED — a late
 *    decision does not resurrect it, whatever the store let the decider write (this also falls
 *    out of the min rule, and is kept explicit so it holds for a clock queried before the
 *    decision too);
 *  - a malformed marker degrades to the `expiresAt` rule, never to "no deadline".
 */
export function approvalLifetimeState(
  approval: Pick<ApprovalRequest, "status" | "expiresAt" | "decidedAt" | "metadata">,
  nowMs: number
): ApprovalLifetimeState {
  if (!Number.isFinite(nowMs)) throw new Error(`Invalid approval lifetime clock: ${String(nowMs)}`);

  let waitDeadlineMs: number | undefined;
  if (approval.expiresAt !== undefined) {
    const parsedDeadlineMs = isoInstantToEpochMs(approval.expiresAt);
    if (parsedDeadlineMs === null) {
      return { kind: "wait", expired: true };
    }
    waitDeadlineMs = parsedDeadlineMs;
  }
  const waitState = (): ApprovalLifetimeState => ({
    kind: "wait",
    deadlineMs: waitDeadlineMs,
    deadline: approval.expiresAt,
    expired: waitDeadlineMs! <= nowMs
  });

  const marker = gateApprovalLifetimeMarker(approval);
  if (marker && approval.status === "approved") {
    const decidedAtMs = isoInstantToEpochMs(approval.decidedAt);
    if (decidedAtMs === null || decidedAtMs > nowMs + APPROVAL_EXPIRY_CLOCK_SKEW_MS) {
      return { kind: "grant", expired: true };
    }
    if (waitDeadlineMs !== undefined && waitDeadlineMs <= decidedAtMs) {
      return { kind: "wait", deadlineMs: waitDeadlineMs, deadline: approval.expiresAt, expired: true };
    }
    const grantDeadlineMs = decidedAtMs + marker.grantTtlMinutes * 60_000;
    // The earlier of the two wins. When the wait deadline is the tighter one it is reported as
    // such, so a caller can say "the request deadline passed" rather than guessing.
    if (waitDeadlineMs !== undefined && waitDeadlineMs <= grantDeadlineMs) return waitState();
    return {
      kind: "grant",
      deadlineMs: grantDeadlineMs,
      deadline: new Date(grantDeadlineMs).toISOString(),
      expired: grantDeadlineMs <= nowMs
    };
  }

  if (waitDeadlineMs === undefined) return { kind: "none", expired: false };
  return waitState();
}

/** Minutes a gate-created approval waits for a human decision, from the governance knob. */
export function gateApprovalPendingTtlMinutes(tuning?: HubTuning): number {
  return knobNumber("approvals.gateRequestTtlMinutes", tuning);
}

/**
 * The request fields every gate-style approval site needs, so adding the two lifetimes to one is
 * a single spread. Used by the governed-invocation gate and by the workflow-task gate; pass the
 * site's own metadata and the marker is merged in on top of it.
 */
export function gateApprovalRequestLifetime(
  baseMetadata?: Record<string, unknown>,
  tuning?: HubTuning
): { ttlMinutes: number; metadata: Record<string, unknown> } {
  const marker: GateApprovalLifetimeMarker = {
    kind: "gate",
    grantTtlMinutes: knobNumber("approvals.gateGrantTtlMinutes", tuning)
  };
  return {
    ttlMinutes: gateApprovalPendingTtlMinutes(tuning),
    metadata: { ...(baseMetadata ?? {}), [APPROVAL_LIFETIME_METADATA_KEY]: marker }
  };
}

/**
 * Release authority is bound to the reservation, not the current caller session. A committed
 * effect can be durable before its final receipt, through the saga or recovery receipt. Keep
 * this check pure so each backend can run it after refreshing under its mutation lock.
 */
export function hasCommittedApprovalEffect(
  dataset: Pick<HubDataset, "receipts" | "toolInvocationOutbox">,
  approval: ApprovalRequest,
  reservationId: UUID
): boolean {
  const sameScope = (record: { workspaceId: UUID; projectId?: UUID; actorId: UUID; sessionId?: UUID }) =>
    record.workspaceId === approval.workspaceId
    && (record.projectId ?? undefined) === (approval.projectId ?? undefined)
    && record.actorId === approval.actorId
    && (!approval.sessionId || record.sessionId === approval.sessionId);
  // Preserve the final receipt guard, including old callers whose receipt omitted metadata.
  if (dataset.receipts.some((receipt) => receipt.id === reservationId && receipt.status === "executed")) return true;
  if (dataset.toolInvocationOutbox?.some((record) =>
    record.finalReceiptId === reservationId && record.approvalId === approval.id
    && sameScope(record) && record.toolName === approval.toolName
    && (!approval.inputHash || record.inputHash === approval.inputHash)
    && (record.state === "effect_observed" || record.state === "finalized")
  )) return true;
  return dataset.receipts.some((receipt) => {
    const metadata = receipt.metadata;
    if (!sameScope(receipt) || receipt.approvalId !== approval.id || receipt.toolName !== "hub_invoke_tool"
      || receipt.status !== "planned" || metadata?.finalReceiptId !== reservationId
      || metadata.approvalId !== approval.id || metadata.attemptStage !== "after_execution"
      || metadata.attemptPurpose !== "post_side_effect_recovery"
      || metadata.finalizationStage !== "after_execution_recovery"
      || metadata.executorOutcome !== "executed" || metadata.receiptStatus !== "executed"
      || metadata.decision !== "executed" || metadata.targetToolName !== approval.toolName
      || (approval.inputHash && metadata.targetInputHash !== approval.inputHash)
      || typeof metadata.invocationId !== "string" || !metadata.invocationId
      || typeof metadata.toolInvocationAttemptHash !== "string" || !metadata.toolInvocationAttemptHash) return false;
    // Match the actual pre-dispatch audit record; loose outcome-shaped metadata is insufficient.
    return dataset.receipts.some((attempt) =>
      attempt.id === metadata.toolInvocationAttemptId && attempt.receiptHash === metadata.toolInvocationAttemptHash
      && sameScope(attempt) && attempt.sessionId === receipt.sessionId && attempt.approvalId === approval.id
      && attempt.toolName === "hub_invoke_tool" && attempt.status === "planned"
      && attempt.metadata?.attemptPurpose === "pre_side_effect_audit"
      && attempt.metadata.attemptStage === "before_execution"
      && attempt.metadata.invocationId === metadata.invocationId
      && attempt.metadata.targetToolName === metadata.targetToolName
      && attempt.metadata.targetInputHash === metadata.targetInputHash
      && attempt.metadata.targetToolId === metadata.targetToolId
      && attempt.metadata.targetProvider === metadata.targetProvider
    );
  });
}

export interface ApprovalInput {
  approvalId?: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  policyDecisionEventId?: UUID;
  details?: string;
  toolName: string;
  reason: string;
  riskLevel: RiskLevel;
  input?: unknown;
  inputHash?: string;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
  ttlMinutes?: number;
}

export interface ApprovalPlan {
  approval: ApprovalRequest;
  receipt: ToolCallReceipt;
}

/**
 * The hard ceiling on how long ANY approval may be asked to live, applied centrally in
 * `createApprovalPlan` — the single chokepoint every approval creation goes through. Without it a
 * caller reaching `requestApproval` with its own TTL (the MCP `hub_request_approval` tool, or the
 * graph `request_approval` mutation) could pass `ttlMinutes: 5_000_000` and mint a 9.5-year row:
 * exactly the standing-capability shape this whole lifetime split exists to remove. 30 days is the
 * ceiling the repo already applies to share lifetimes (`sharing.maxGrantTtlMs`) and to the wait
 * knob's own bounds, so it stays one number.
 */
export const APPROVAL_MAX_TTL_MINUTES = GATE_REQUEST_TTL_MAX_MINUTES;

/**
 * Reject malformed requested lifetimes before they can become unbounded approvals. Keep the
 * legacy finite-zero no-expiry convention and negative already-expired rows; clamp positive
 * finite lifetimes at the central ceiling.
 */
function clampApprovalTtlMinutes(ttlMinutes: number | undefined): number | undefined {
  if (ttlMinutes === undefined) return undefined;
  if (typeof ttlMinutes !== "number" || !Number.isFinite(ttlMinutes)) {
    throw new DecisionRefusalError("Approval ttlMinutes must be a finite number when supplied.");
  }
  return ttlMinutes > APPROVAL_MAX_TTL_MINUTES ? APPROVAL_MAX_TTL_MINUTES : ttlMinutes;
}

/** Snapshot bound input before hashing or sealing it; accessors must never choose hidden values. */
export function snapshotInputBoundToolInput<T>(toolName: string, input: T): T {
  if (!isInputBoundApprovalTool(toolName) || input === undefined) return input;
  const ancestors = new Set<object>();
  const invalid = () => { throw new Error("git.push approval input must be plain JSON data without accessors."); };
  function copy(value: unknown): unknown {
    if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") return invalid();
    if (!value || typeof value !== "object") return value;
    if (ancestors.has(value)) return invalid();
    const array = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (!array && prototype !== Object.prototype && prototype !== null) return invalid();
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Reflect.ownKeys(value).some((key) => typeof key !== "string" || !("value" in descriptors[key]!))) return invalid();
    ancestors.add(value);
    const result = array ? Array.from({ length: value.length }, (_, index) => copy(descriptors[index]?.value))
      : Object.fromEntries(Object.entries(descriptors).filter(([, descriptor]) => descriptor.enumerable).map(([key, descriptor]) => [key, copy(descriptor.value)]));
    ancestors.delete(value);
    return result;
  }
  return JSON.parse(stableJson(copy(input))) as T;
}

export function createApprovalPlan(input: ApprovalInput): ApprovalPlan {
  if (isInputBoundApprovalTool(input.toolName) && input.input !== undefined) {
    input = { ...input, input: snapshotInputBoundToolInput(input.toolName, input.input) };
  }
  const now = new Date();
  const ttlMinutes = clampApprovalTtlMinutes(input.ttlMinutes);
  const inputHash = input.inputHash ?? (input.input === undefined ? undefined : sha256(input.input));
  const requestHash = sha256({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    runId: input.runId,
    toolName: input.toolName,
    riskLevel: input.riskLevel,
    reason: input.reason,
    inputHash,
    idempotencyKey: input.idempotencyKey
  });
  const metadata: Record<string, unknown> = {
    ...(input.metadata ?? {}),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {})
  };
  if (isInputBoundApprovalTool(input.toolName)) {
    delete metadata.boundInput;
    delete metadata.boundInputHashMatches;
    const boundInput = boundInputDisplay(input.toolName, input.input);
    if (boundInput) {
      metadata.boundInput = boundInput;
      metadata.boundInputHashMatches = Object.keys(boundInput).length === 5 && sha256(boundInput) === inputHash;
    }
  }
  const approval: ApprovalRequest = {
    id: input.approvalId ?? randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    runId: input.runId,
    policyDecisionEventId: input.policyDecisionEventId,
    toolName: input.toolName,
    reason: input.reason,
    details: input.details,
    riskLevel: input.riskLevel,
    status: "pending",
    requestHash,
    inputHash,
    reusable: false,
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    requestedAt: now.toISOString(),
    expiresAt: ttlMinutes ? new Date(now.getTime() + ttlMinutes * 60_000).toISOString() : undefined
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_request_approval",
    riskLevel: input.riskLevel,
    status: "blocked",
    approvalId: approval.id,
    sessionId: input.sessionId,
    idempotencyKey: input.idempotencyKey,
    requestHash,
    metadata: {
      approvalInputHash: inputHash,
      ...metadata
    },
    input
  });
  approval.requestReceiptId = receipt.id;

  return { approval, receipt };
}

const APPROVAL_REQUEST_RECEIPT_TOOL = "hub_request_approval";

/**
 * Resolve an idempotent approval request through the receipt that owns the caller key.
 *
 * The receipt ledger dedupes on (workspace, project, actor, session, key), so that receipt is what
 * `appendReceipt` would hand back for this request whatever its payload. Three outcomes:
 *
 *  - no receipt holds the key: `undefined`, the caller appends a fresh approval/receipt pair;
 *  - the key is held by this actor's own approval request for the same tool, risk and input: the
 *    ORIGINAL pair, whatever its status, so a retry (including one whose human-readable reason
 *    drifted) never mints a second approval;
 *  - anything else fails closed. A key held by a receipt that is not an approval request, by a
 *    request whose approval row is missing or scoped elsewhere, or by a request for a different
 *    tool, risk or input cannot be answered with the original approval: the caller would be told
 *    that a decision made about one payload answers another.
 */
export function findApprovalRequestReplay(
  dataset: Pick<HubDataset, "approvals" | "receipts">,
  plan: ApprovalPlan
): ApprovalPlan | undefined {
  const { receipt, approval: requested } = plan;
  if (!receipt.idempotencyKey) return undefined;
  const held = dataset.receipts.find((candidate) =>
    candidate.workspaceId === receipt.workspaceId &&
    candidate.projectId === receipt.projectId &&
    candidate.actorId === receipt.actorId &&
    candidate.sessionId === receipt.sessionId &&
    candidate.idempotencyKey === receipt.idempotencyKey
  );
  if (!held) return undefined;
  const conflict = (why: string) => new Error(
    `Approval idempotency key "${receipt.idempotencyKey}" is already held by receipt ${held.id} ${why}; retry with a fresh idempotency key.`
  );
  if (held.toolName !== APPROVAL_REQUEST_RECEIPT_TOOL || !held.approvalId) {
    throw conflict("which is not an approval request");
  }
  const original = dataset.approvals.find((candidate) => candidate.id === held.approvalId);
  if (
    !original ||
    original.workspaceId !== held.workspaceId ||
    (original.projectId ?? undefined) !== (held.projectId ?? undefined) ||
    original.actorId !== held.actorId ||
    (original.requestReceiptId !== undefined && original.requestReceiptId !== held.id)
  ) {
    throw conflict("whose approval is not available in this scope");
  }
  if (
    original.toolName !== requested.toolName ||
    original.riskLevel !== requested.riskLevel ||
    original.inputHash !== requested.inputHash
  ) {
    throw conflict(`for a different tool, risk or input (approval ${original.id})`);
  }
  return { approval: original, receipt: held };
}

export interface ApprovalValidationInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  approvalId?: UUID;
  tool: ToolCatalogEntry;
  inputHash?: string;
  now?: Date;
}

export interface ApprovalValidationResult {
  valid: boolean;
  reason: string;
  approval?: ApprovalRequest;
}

/** Credential-free fields a human needs to review an approval bound to exact tool input. */
export function boundInputDisplay(toolName: string, input: unknown): Record<string, string> | undefined {
  if (!isInputBoundApprovalTool(toolName) || !input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const display: Record<string, string> = {};
  for (const field of ["repoPath", "remote", "branch", "expectedSha", "pushUrl"]) {
    const descriptor = Object.getOwnPropertyDescriptor(input, field);
    if (!descriptor?.enumerable || !("value" in descriptor) || typeof descriptor.value !== "string") continue;
    const value = descriptor.value as string;
    display[field] = redactDetectedSecretSpans(field === "pushUrl" ? canonicalGitPushUrl(value) : value).text;
  }
  return display;
}

export function validateApprovalForTool(input: ApprovalValidationInput): ApprovalValidationResult {
  if (!input.approvalId) {
    return { valid: false, reason: "Approval id is required for this gated tool." };
  }

  // Resolve only the invoking principal's exact capability scope. Unknown and foreign ids have
  // the same result, including transport tickets, so validation cannot become an approval oracle
  // or return another principal's full approval row to a caller of this public helper.
  const approval = input.dataset.approvals.find((item) =>
    item.id === input.approvalId && item.workspaceId === input.workspaceId &&
    (item.projectId ?? undefined) === (input.projectId ?? undefined) && item.actorId === input.actorId
  );
  if (!approval) return { valid: false, reason: `Unknown approval id: ${input.approvalId}` };
  if (isHostExecutionTicketApproval(approval)) {
    return { valid: false, approval, reason: "Host execution tickets are transport state, not human tool approvals." };
  }
  if (approval.surface && !input.surface) return { valid: false, approval, reason: "Approval surface is required for this invocation." };
  if (approval.surface && approval.surface !== input.surface) return { valid: false, approval, reason: "Approval surface does not match this invocation." };
  if (approval.sessionId && !input.sessionId) return { valid: false, approval, reason: "Approval session is required for this invocation." };
  if (approval.sessionId && approval.sessionId !== input.sessionId) return { valid: false, approval, reason: "Approval session does not match this invocation." };
  if (approval.runId && !input.runId) return { valid: false, approval, reason: "Approval run is required for this invocation." };
  if (approval.runId && approval.runId !== input.runId) return { valid: false, approval, reason: "Approval run does not match this invocation." };
  if (approval.toolName !== input.tool.name) return { valid: false, approval, reason: "Approval tool name does not match the canonical tool." };
  if (approval.riskLevel !== input.tool.riskLevel) return { valid: false, approval, reason: "Approval risk level does not match the tool risk." };
  if (approval.status !== "approved") return { valid: false, approval, reason: `Approval is ${approval.status}, not approved.` };
  const nowMs = (input.now ?? new Date()).getTime();
  if (!Number.isFinite(nowMs)) return { valid: false, approval, reason: "Approval validation clock is invalid." };
  if (approvalLifetimeState(approval, nowMs).expired) {
    return { valid: false, approval, reason: "Approval has expired." };
  }
  if (!approval.inputHash && isInputBoundApprovalTool(input.tool.name)) {
    return { valid: false, approval, reason: `Approval for ${input.tool.name} must be bound to the exact tool input.` };
  }
  if (approval.inputHash && !input.inputHash) return { valid: false, approval, reason: "Approval input hash is required for this invocation." };
  if (approval.inputHash && approval.inputHash !== input.inputHash) {
    return { valid: false, approval, reason: "Approval input hash does not match this invocation." };
  }
  if (!approval.reusable && approval.consumedAt) {
    return { valid: false, approval, reason: "Approval has already been consumed." };
  }

  return { valid: true, reason: "Approval is valid for this invocation.", approval };
}

/**
 * Why a decision may not carry the requester's session (B134 / A139).
 *
 * A `sessions` row is owned by a (workspace, project, agent) triple and the durable writer
 * refuses to touch one bound to a different triple. A decision receipt is written under the
 * DECIDER's scope, so stamping the REQUESTER's session on it hands the persister a pair that
 * can never resolve: the receipt write throws, the approval write queued behind it never runs,
 * and an owner who legitimately approved another actor's request is told the decision failed
 * while the approval stays pending. The requester's session is provenance, not the decision's
 * own binding — keep it in receipt metadata instead of in the session FK.
 */
export type ApprovalDecisionSessionSkipReason = "cross-actor-session" | "cross-project-session" | "changed-session-binding";

export interface ApprovalDecisionSessionBinding {
  /** Session safe to stamp on the decision receipt: present only when it is the decider's own. */
  sessionId?: UUID;
  /** The requester's session, carried as provenance whenever it was not safe to stamp. */
  requesterSessionId?: UUID;
  skippedReason?: ApprovalDecisionSessionSkipReason;
}

/** Approval metadata key recording that the decision's run-event annotation was skipped. */
export const APPROVAL_DECISION_RUN_EVENT_SKIP_KEY = "decisionRunEventSkipped";

/**
 * Resolve the session a decision receipt may bind to. The approval's session belongs to the
 * requesting actor under the approval's own project scope, so only a decider standing in
 * exactly that binding may reuse it; everyone else records it as provenance.
 */
export function resolveApprovalDecisionSessionBinding(
  approval: Pick<ApprovalRequest, "actorId" | "projectId" | "sessionId">,
  decider: { actorId: UUID; projectId?: UUID; sessionId?: UUID },
  current?: { workspaceId: UUID; dataset: Pick<HubDataset, "sessions"> }
): ApprovalDecisionSessionBinding {
  if (decider.sessionId) {
    return {
      sessionId: decider.sessionId,
      ...(approval.sessionId && approval.sessionId !== decider.sessionId
        ? { requesterSessionId: approval.sessionId }
        : {})
    };
  }
  if (!approval.sessionId) return {};
  if (approval.actorId !== decider.actorId) {
    return { requesterSessionId: approval.sessionId, skippedReason: "cross-actor-session" };
  }
  if ((approval.projectId ?? undefined) !== (decider.projectId ?? undefined)) {
    return { requesterSessionId: approval.sessionId, skippedReason: "cross-project-session" };
  }
  // The request's own session may be legacy provenance whose row is not hydrated. Preserve that
  // attribution fallback, but never let historical request fields overrule an observed rehome.
  if (current?.dataset.sessions.some((session) => session.id === approval.sessionId) &&
      !approvalDecisionSessionIsBound(current.dataset, {
        workspaceId: current.workspaceId, ...decider, sessionId: approval.sessionId
      })) {
    return { requesterSessionId: approval.sessionId, skippedReason: "changed-session-binding" };
  }
  return { sessionId: approval.sessionId };
}

/**
 * Whether an explicit decider session may be stamped on a decision receipt: the session row must
 * be present in the dataset and bound to exactly the deciding (workspace, project, actor). A
 * session the snapshot does not carry is NOT bound — absence from a bounded hydrate is never
 * permission — so a client-supplied id cannot borrow another principal's scope.
 */
export function approvalDecisionSessionIsBound(
  dataset: Pick<HubDataset, "sessions">,
  decider: { workspaceId: UUID; projectId?: UUID; actorId: UUID; sessionId?: UUID }
): boolean {
  if (!decider.sessionId) return false;
  const session = dataset.sessions.find((item) => item.id === decider.sessionId);
  return Boolean(
    session &&
    session.workspaceId === decider.workspaceId &&
    session.actorId === decider.actorId &&
    (session.projectId ?? undefined) === (decider.projectId ?? undefined)
  );
}

/**
 * Normalize whatever the run-event annotation threw into a non-empty skip reason. A thrown
 * string, object, or undefined is rare but real; reading `.message` off it yields undefined,
 * which would drop the skip marker entirely and make a degraded decision look clean.
 */
export function approvalDecisionRunEventSkipReason(error: unknown): string {
  if (error instanceof Error) {
    return error.message.trim() || "Run event annotation failed with an Error carrying no message.";
  }
  let rendered = "";
  try {
    rendered = typeof error === "string" ? error : String(error);
  } catch {
    return "Run event annotation failed with a non-Error throw.";
  }
  return rendered.trim() || "Run event annotation failed with a non-Error throw.";
}

/** Receipt metadata reporting a skipped session binding honestly (empty when nothing was skipped). */
export function approvalDecisionSessionMetadata(binding: ApprovalDecisionSessionBinding): Record<string, unknown> {
  if (!binding.requesterSessionId) return {};
  return {
    requesterSessionId: binding.requesterSessionId,
    ...(binding.skippedReason ? { sessionBindingSkipped: binding.skippedReason } : {})
  };
}

export function consumeApproval(approval: ApprovalRequest, receiptId: UUID, consumedAt = new Date().toISOString()): ApprovalRequest {
  approval.consumedAt = consumedAt;
  approval.consumedReceiptId = receiptId;
  return approval;
}

export interface ListPendingApprovalsInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  sessionId?: UUID;
  runId?: UUID;
  status?: ApprovalStatus[];
  limit?: number;
  /** Effective caller-workspace tuning, resolved before this synchronous store read. */
  tuning?: HubTuning;
  // Optional ISO clock: when supplied, a still-"pending" approval whose expiresAt has
  // passed is treated as expired (not surfaced under the default pending filter).
  now?: string;
}

export interface ListPendingApprovalsResult {
  approvals: ApprovalRequest[];
}

export interface ApprovalExpiryScope {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
}

export interface ExpireApprovalStoreInput extends ApprovalExpiryScope {
  approvalId: UUID;
  now?: string;
  resolution?: "expired-unattended";
}

export interface SweepExpiredApprovalsInput extends ApprovalExpiryScope {
  now?: string | Date;
  /** Frozen lifecycle-plan selector. When present, no approval outside this set may be expired. */
  candidateIds?: readonly UUID[];
}

export interface SweepExpiredApprovalsStore {
  snapshot(): HubDataset;
  expireApproval(input: ExpireApprovalStoreInput): { approval: ApprovalRequest; receipt: ToolCallReceipt };
}

export interface SweepExpiredApprovalsResult {
  now: string;
  expired: Array<{ approval: ApprovalRequest; receipt: ToolCallReceipt }>;
}

export function approvalMatchesApprovalScope(approval: ApprovalRequest, input: { workspaceId: UUID; projectId?: UUID }): boolean {
  if (approval.workspaceId !== input.workspaceId) return false;
  if (input.projectId) {
    if (approval.projectId && approval.projectId !== input.projectId) return false;
  } else if (approval.projectId) {
    return false;
  }
  return true;
}

export function expiredApprovalCandidatesFromDataset(dataset: HubDataset, input: SweepExpiredApprovalsInput): ApprovalRequest[] {
  const nowMs = input.now instanceof Date ? input.now.getTime() : input.now !== undefined ? (isoInstantToEpochMs(input.now) ?? Number.NaN) : Date.now();
  if (Number.isNaN(nowMs)) throw new Error(`Invalid approval expiry sweep clock: ${String(input.now)}`);
  const candidateIds = input.candidateIds ? new Set(input.candidateIds) : undefined;
  return (dataset.approvals ?? [])
    .filter((approval) =>
      (!candidateIds || candidateIds.has(approval.id)) &&
      !isHostExecutionTicketApproval(approval) &&
      // Only PENDING rows are ever swept: a grant that has lapsed is a spent capability, not an
      // unattended request, and expiring it would rewrite a decided approval's audit trail.
      approval.status === "pending" &&
      approvalLifetimeState(approval, nowMs).expired &&
      approvalMatchesApprovalScope(approval, input)
    )
    .sort((left, right) => left.requestedAt.localeCompare(right.requestedAt));
}

export function sweepExpiredApprovalsOnStore(
  store: SweepExpiredApprovalsStore,
  input: SweepExpiredApprovalsInput
): SweepExpiredApprovalsResult {
  const now = input.now instanceof Date ? input.now.toISOString() : input.now ?? new Date().toISOString();
  const candidates = expiredApprovalCandidatesFromDataset(store.snapshot(), { ...input, now });
  const expired: SweepExpiredApprovalsResult["expired"] = [];
  for (const approval of candidates) {
    try {
      expired.push(
        store.expireApproval({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          approvalId: approval.id,
          now,
          resolution: "expired-unattended"
        })
      );
    } catch (err) {
      if (err instanceof Error && err.message.includes("is already")) continue;
      throw err;
    }
  }
  return { now, expired };
}

/**
 * P4.R5 — the async-approval poll primitive. A PURE, scoped read of approvals (default
 * status ["pending"]) so a parent agent can poll what is waiting on a human, park the gated
 * branch, and keep making progress. Read-only: there is NO decide path here — an approval
 * can only flip via the human/web/CLI decideApproval surface (no agent self-approval).
 */
export function listPendingApprovalsFromDataset(dataset: HubDataset, input: ListPendingApprovalsInput): ListPendingApprovalsResult {
  const statuses = input.status && input.status.length > 0
    ? new Set<ApprovalStatus>(input.status)
    : new Set<ApprovalStatus>(["pending"]);
  const limit = input.limit === undefined
    ? knobNumber("approvals.listDefaultLimit", input.tuning)
    : Math.max(0, Math.floor(input.limit));
  const nowMs = input.now === undefined ? undefined : (isoInstantToEpochMs(input.now) ?? undefined);

  const approvals = (dataset.approvals ?? [])
    .filter((approval) => {
      if (isHostExecutionTicketApproval(approval)) return false;
      if (!approvalMatchesApprovalScope(approval, input)) return false;
      if (input.actorId && approval.actorId !== input.actorId) return false;
      if (input.sessionId && approval.sessionId !== input.sessionId) return false;
      if (input.runId && approval.runId !== input.runId) return false;
      // An unparsable `now` keeps this read lenient (no clock supplied), as it has always been:
      // the listing is a display surface, not an authority boundary, and the sweep already
      // throws on a bad clock where the decision is durable.
      const effectiveStatus: ApprovalStatus =
        approval.status === "pending" && nowMs !== undefined && Number.isFinite(nowMs)
          && approvalLifetimeState(approval, nowMs).expired
          ? "expired"
          : approval.status;
      return statuses.has(effectiveStatus);
    })
    .sort((left, right) => left.requestedAt.localeCompare(right.requestedAt))
    .slice(0, limit);

  return { approvals };
}
