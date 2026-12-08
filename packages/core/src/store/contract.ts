import { hasGovernancePrivilege, resolveActorAccess } from "../access.js";
import { agentIdentityInScope } from "../actors.js";
import {
  DecisionRefusalError,
  APPROVAL_EXPIRY_CLOCK_SKEW_MS,
  approvalDecisionSessionIsBound,
  approvalDecisionSessionMetadata,
  approvalLifetimeState,
  approvalMatchesApprovalScope,
  isHostExecutionTicketApproval,
  resolveApprovalDecisionSessionBinding,
  type ExpireApprovalStoreInput
} from "../approvals.js";
import type { DecideApprovalStoreInput, SdkCapabilityContract } from "../contracts/index.js";
import type { MemoryDraftInput } from "../memory.js";
import { isoInstantToEpochMs } from "../iso-instant.js";
import { sha256, type createReceipt } from "../receipt.js";
import type { AppendRunEventInput } from "../run-events.js";
import type { ApprovalRequest, HubDataset, SeatRole, UUID } from "../types.js";

export function resolveApprovalDecisionPrincipal(
  dataset: HubDataset,
  input: Pick<DecideApprovalStoreInput, "workspaceId" | "projectId" | "actorId" | "decidedBy">
): UUID {
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!hasGovernancePrivilege(access.role)) {
    throw new DecisionRefusalError(`Approval decisions require an owner or admin actor; got ${access.role ?? "no active role"}.`);
  }
  if (!access.userId) {
    throw new DecisionRefusalError("Approval decisions require an enrolled actor with an owning user.");
  }
  if (!access.actor || !agentIdentityInScope(access.actor, input)) {
    throw new DecisionRefusalError("Approval decision principal does not belong to the current scope.");
  }
  if (input.decidedBy && input.decidedBy !== access.userId) {
    throw new DecisionRefusalError("Approval decidedBy must match the acting actor owner.");
  }
  return access.userId;
}

export interface ApprovalSeparationOfDutiesContext {
  /** The user that owns the requesting actor (undefined if it cannot be resolved). */
  requesterUserId?: UUID;
  /** True when the deciding user owns the requesting actor. */
  selfApproval: boolean;
  /** True when a self-approval was permitted via an explicit owner override. */
  overridden: boolean;
}

/**
 * Approval separation-of-duties. The user deciding an approval must not be the user that owns the
 * actor which requested it — otherwise an agent (or its owner) could approve its own request. A
 * solo owner can still act by passing `ownerOverride`, which is allowed but recorded on the decision
 * receipt so the audit trail stays honest. Throws when a self-approval is attempted without override.
 */
export function enforceApprovalSeparationOfDuties(
  dataset: HubDataset,
  input: {
    requesterWorkspaceId: UUID;
    requesterActorId: UUID;
    decidedByUserId: UUID;
    approvalId: UUID;
    ownerOverride?: boolean;
  }
): ApprovalSeparationOfDutiesContext {
  const requesterUserId = resolveActorAccess(dataset, input.requesterWorkspaceId, input.requesterActorId).userId;
  // Fail closed when the requesting actor cannot be resolved (deleted/cross-workspace after a
  // re-home): we cannot prove the decision is independent, so treat it like a self-approval. Mirrors
  // the decider-side hard requirement that an enrolled actor with an owning user must exist.
  const requesterUnresolved = !requesterUserId;
  const selfApproval = requesterUnresolved || requesterUserId === input.decidedByUserId;
  if (selfApproval && input.ownerOverride !== true) {
    throw new DecisionRefusalError(
      requesterUnresolved
        ? `Separation of duties: the actor that requested approval ${input.approvalId} cannot be resolved, so the decision cannot be confirmed as independent. A distinct owner/admin seat must decide, or pass ownerOverride to record an explicit owner override.`
        : `Separation of duties: user ${input.decidedByUserId} owns the actor that requested approval ${input.approvalId} and cannot decide it. A distinct owner/admin seat must decide, or pass ownerOverride to record an explicit owner override.`
    );
  }
  return { requesterUserId, selfApproval, overridden: selfApproval && input.ownerOverride === true };
}

const DECIDE_APPROVAL_DECISIONS = new Set(["approved", "rejected"]);

/**
 * Store-boundary vocabulary guard for decideApproval. The input type says
 * "approved" | "rejected", but callers route raw strings through (graph mutations,
 * MCP tools), and an unvalidated "approve" poisons the in-memory/JSONL datasets
 * with a status outside ApprovalStatus — on the Supabase backend the same value
 * passes the hot path, appends a hub_decide_approval receipt, and only fails at
 * flush against the approval_status enum: a half-applied governed write. The CLI's
 * assertApprovalDecision normalizes its own input; every backend must still refuse
 * the invalid value at the boundary.
 */
export function assertDecideApprovalDecision(decision: string): asserts decision is "approved" | "rejected" {
  if (!DECIDE_APPROVAL_DECISIONS.has(decision)) {
    throw new DecisionRefusalError(
      `Approval decision must be "approved" or "rejected"; got "${decision}". (Normalize "approve"/"reject"/"deny" before calling the store.)`
    );
  }
}

// --- Approval decide/expire: the single source every backend applies ---------------------------
//
// Who may decide, separation of duties, the receipt each transition appends, and the run event a
// decision emits are governance policy, so they live here once. Each backend keeps only its own
// persistence semantics: InMemoryHubStore mutates the stored approval in place, while the Supabase
// repository writes a copy back to `dataset.approvals[index]` and captures the durable commit. The
// planners and builders below are pure: they throw or return values and never mutate the dataset.

/** The argument `createReceipt` takes: everything but the id, hashes, and start clock it mints. */
export type ApprovalReceiptDraft = Parameters<typeof createReceipt>[0];

/** An authorized, validated decision that a backend may now apply. */
export interface ApprovalDecisionPlan {
  /** Index of the approval in `dataset.approvals` (the first in-scope match). */
  index: number;
  /** The stored approval row itself (unmodified by the planner; the in-memory backend mutates it). */
  current: ApprovalRequest;
  /** The deciding user: always the acting actor's owner, never a caller-supplied id. */
  decidedBy: UUID;
  sod: ApprovalSeparationOfDutiesContext;
  now: string;
  /** The fields the decision sets on the approval, in the order they are applied. */
  update: Pick<ApprovalRequest, "status" | "decidedBy" | "decidedAt" | "decisionReason">;
}

/**
 * The decide authorization chain. Checks, in order: the decision vocabulary; the deciding seat
 * (owner/admin, an owning user, current actor scope, decidedBy bound to that user); the scoped
 * lookup; the host-ticket refusal; pending status; separation of duties. The order is part of the contract — the seat is
 * authorized before the lookup, so an unauthorized caller learns nothing about which approval ids
 * exist in scope.
 */
export function planApprovalDecision(dataset: HubDataset, input: DecideApprovalStoreInput): ApprovalDecisionPlan {
  assertDecideApprovalDecision(input.decision);
  const decidedBy = resolveApprovalDecisionPrincipal(dataset, input);
  const index = dataset.approvals.findIndex(
    (item) =>
      item.id === input.approvalId &&
      approvalMatchesApprovalScope(item, input)
  );
  if (index < 0) throw new DecisionRefusalError(`Approval ${input.approvalId} not found in scope.`);
  const current = dataset.approvals[index]!;
  if (isHostExecutionTicketApproval(current)) {
    throw new DecisionRefusalError(`Approval ${input.approvalId} is host transport state and cannot receive a human decision.`);
  }
  if (current.status !== "pending") throw new DecisionRefusalError(`Approval ${input.approvalId} is already ${current.status}.`);
  // A lapsed request can no longer be GRANTED: its wait deadline is measured against the hub's own
  // wall clock, never against the caller's `now` (that is event metadata and may not extend
  // authority), and it does not wait for a janitor to have swept the row. A REJECTION stays
  // available: it only ever removes authority, and `hub approval deny-stale` relies on it to close
  // out exactly these rows.
  if (input.decision === "approved") {
    const lifetime = approvalLifetimeState(current, Date.now());
    if (lifetime.expired) {
      const deadline = lifetime.deadline ?? current.expiresAt ?? "unknown";
      throw new DecisionRefusalError(
        `Approval ${input.approvalId} lapsed at ${deadline}. Request a new approval before deciding it.`
      );
    }
  }
  // An explicit decider session must be proven bound to the decider. The request's own session
  // keeps its legacy missing-row attribution fallback when the decider IS the requester in the
  // same project; it supplies no deciding authority. An observed rebound row defeats that
  // fallback. Every other id is refused unless its row says it is the decider's.
  if (
    input.sessionId &&
    !approvalDecisionSessionIsBound(dataset, input) &&
    resolveApprovalDecisionSessionBinding(current, { actorId: input.actorId, projectId: input.projectId }, {
      workspaceId: input.workspaceId, dataset
    }).sessionId !== input.sessionId
  ) {
    throw new DecisionRefusalError("Approval decision session must belong to the deciding actor in the exact workspace/project scope.");
  }
  const sod = enforceApprovalSeparationOfDuties(dataset, {
    requesterWorkspaceId: current.workspaceId,
    requesterActorId: current.actorId,
    decidedByUserId: decidedBy,
    approvalId: current.id,
    ownerOverride: input.ownerOverride
  });
  // `now` is an event timestamp, never permission to move the grant's start into the future.
  // A historical timestamp can shorten a grant, and an owner/admin may still timestamp a removal
  // ahead (the same authority already allowed by explicit expiry). Both must be real instants
  // and cannot predate their request. Grant admission above always uses the current hub clock.
  const hubNowMs = Date.now();
  const requestedNowMs = input.now === undefined ? hubNowMs : isoInstantToEpochMs(input.now);
  if (requestedNowMs === null || !Number.isFinite(requestedNowMs)) throw new DecisionRefusalError("Invalid approval decision clock.");
  const nowMs = input.decision === "approved" ? Math.min(requestedNowMs, hubNowMs) : requestedNowMs;
  const requestedAtMs = isoInstantToEpochMs(current.requestedAt);
  if (requestedAtMs === null) {
    throw new DecisionRefusalError("Invalid approval request clock.");
  }
  if (nowMs < requestedAtMs - APPROVAL_EXPIRY_CLOCK_SKEW_MS) {
    throw new DecisionRefusalError("Approval decision clock cannot precede its request.");
  }
  const effectiveNowMs = nowMs < requestedAtMs ? requestedAtMs : nowMs;
  const now = new Date(effectiveNowMs).toISOString();
  return {
    index,
    current,
    decidedBy,
    sod,
    now,
    update: { status: input.decision, decidedBy, decidedAt: now, decisionReason: input.reason }
  };
}

/**
 * The hub_decide_approval receipt. Built from the decision itself, never from mutable approval
 * state. B134: the receipt binds the decider's own session only — resolveApprovalDecisionSessionBinding
 * refuses the requester's session for any other (actor, project) pair, and a skipped binding is
 * reported in metadata.
 */
export function buildApprovalDecisionReceiptInput(
  approval: Pick<ApprovalRequest, "id" | "actorId" | "projectId" | "sessionId" | "requestReceiptId" | "policyDecisionEventId">,
  input: Pick<DecideApprovalStoreInput, "workspaceId" | "projectId" | "actorId" | "sessionId" | "decision" | "reason">,
  plan: Pick<ApprovalDecisionPlan, "decidedBy" | "sod">,
  dataset: Pick<HubDataset, "sessions"> = { sessions: [] }
): ApprovalReceiptDraft {
  const sessionBinding = resolveApprovalDecisionSessionBinding(approval, input, { workspaceId: input.workspaceId, dataset });
  return {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: sessionBinding.sessionId,
    toolName: "hub_decide_approval",
    riskLevel: "write",
    status: "executed",
    approvalId: approval.id,
    outputHash: sha256({ approvalId: approval.id, decision: input.decision, reason: input.reason }),
    input: { approvalId: approval.id, decision: input.decision, reason: input.reason },
    metadata: {
      requestReceiptId: approval.requestReceiptId,
      policyDecisionEventId: approval.policyDecisionEventId,
      decidedBy: plan.decidedBy,
      requesterUserId: plan.sod.requesterUserId,
      selfApprovalOverride: plan.sod.overridden,
      ...approvalDecisionSessionMetadata(sessionBinding)
    }
  };
}

/**
 * A139 — the ApprovalDecided event that annotates the REQUESTER's run, or undefined when the
 * approval names no run present in the dataset. The input carries no actor or session: the event
 * keeps the run's own durable binding, and who decided belongs in the payload. Emitting it may
 * never veto the decision; each backend degrades a refusal to the
 * APPROVAL_DECISION_RUN_EVENT_SKIP_KEY marker on the approval.
 */
export function buildApprovalDecidedRunEventInput(
  dataset: Pick<HubDataset, "runs">,
  approval: Pick<ApprovalRequest, "id" | "workspaceId" | "projectId" | "runId" | "surface" | "toolName" | "riskLevel" | "requestReceiptId" | "policyDecisionEventId">,
  input: Pick<DecideApprovalStoreInput, "actorId" | "decision" | "reason">,
  receiptId: UUID,
  decidedBy: UUID
): AppendRunEventInput | undefined {
  const runId = approval.runId;
  if (!runId || !dataset.runs.some((run) => run.id === runId)) return undefined;
  return {
    workspaceId: approval.workspaceId,
    projectId: approval.projectId,
    runId,
    surface: approval.surface,
    eventType: "ApprovalDecided",
    status: input.decision === "approved" ? "succeeded" : "blocked",
    title: `Approval ${input.decision} for ${approval.toolName}`,
    safePayload: {
      approvalId: approval.id,
      decision: input.decision,
      reason: input.reason,
      requestReceiptId: approval.requestReceiptId,
      decisionReceiptId: receiptId,
      decidedByActorId: input.actorId,
      decidedBy
    },
    toolName: approval.toolName,
    risk: approval.riskLevel,
    receiptId,
    approvalId: approval.id,
    policyDecisionEventId: approval.policyDecisionEventId,
    idempotencyKey: `approval-decision:${approval.id}`
  };
}

/**
 * How far an expiry clock may run ahead of the hub's own wall clock and still count as clock skew
 * between processes. Beyond it the caller is not reporting the time; it is ending approvals whose
 * TTL has not elapsed.
 */
export { APPROVAL_EXPIRY_CLOCK_SKEW_MS } from "../approvals.js";

/** Who may expire an approval, and at which instant. */
export interface ApprovalExpiryAuthority {
  /** The expiry instant as canonical ISO-8601: the value decidedAt records. */
  now: string;
  /** The expiring actor's seat (write-privileged: owner, admin, or editor). */
  role: SeatRole;
}

/**
 * The expiry authority chain, checked before any approval lookup. A refused caller learns nothing
 * about which approval ids exist, and no backend gets as far as appending a receipt. In order:
 *
 *  1. The clock must be a real instant. An unparseable `now` used to compare false against every
 *     TTL, so the approval expired with the garbage string stored as its decision time.
 *  2. The expiring actor must hold a write-privileged seat (owner, admin, or editor). Expiry
 *     writes approval state and a receipt, so a read-only viewer or operator seat cannot drive it.
 *  3. A clock more than APPROVAL_EXPIRY_CLOCK_SKEW_MS ahead of the hub's wall clock is reserved
 *     for an owner or admin. Expiring an approval before its TTL elapses is a decision, not
 *     housekeeping, and owner and admin are the seats that may decide an approval outright.
 *
 * The real-clock sweeps (`hub approval sweep` without --now, the janitor and the scheduler) pass
 * the hub clock, so step 3 never applies to them.
 */
export function resolveApprovalExpiryAuthority(
  dataset: HubDataset,
  input: Pick<ExpireApprovalStoreInput, "workspaceId" | "projectId" | "actorId" | "now">
): ApprovalExpiryAuthority {
  const requested = input.now ?? undefined;
  const nowMs = requested === undefined ? Date.now() : isoInstantToEpochMs(requested);
  if (nowMs === null || !Number.isFinite(nowMs)) throw new Error(`Invalid approval expiry clock: ${String(input.now)}`);
  const now = new Date(nowMs).toISOString();
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!access.role || !access.permissions.includes("write")) {
    throw new Error(
      `Approval expiry requires a write-privileged seat (owner, admin, or editor); got ${access.role ?? "no active role"}.`
    );
  }
  if (!access.actor || !agentIdentityInScope(access.actor, input)) {
    throw new Error("Approval expiry principal does not belong to the current scope.");
  }
  if (nowMs > Date.now() + APPROVAL_EXPIRY_CLOCK_SKEW_MS && !hasGovernancePrivilege(access.role)) {
    throw new Error(
      `Approval expiry clock ${now} is ahead of the hub clock; only an owner or admin may expire an approval before its TTL elapses (got ${access.role}).`
    );
  }
  return { now, role: access.role };
}

/** A validated unattended expiry that a backend may now apply. */
export interface ApprovalExpiryPlan {
  /** Index of the approval in `dataset.approvals` (the first in-scope match). */
  index: number;
  /** The stored approval row itself (unmodified by the planner; the in-memory backend mutates it). */
  current: ApprovalRequest;
  now: string;
  /** The fields the expiry sets on the approval, in the order they are applied. */
  update: { status: "expired"; decidedAt: string; decisionReason: "expired-unattended" };
}

/**
 * The expiry validation chain, in order: the resolution vocabulary, the expiry authority (clock,
 * seat, and clock ceiling; see resolveApprovalExpiryAuthority), the scoped lookup, pending
 * status, a present expiresAt TTL, and an elapsed TTL (`now` at or after expiresAt).
 */
export function planApprovalExpiry(dataset: HubDataset, input: ExpireApprovalStoreInput): ApprovalExpiryPlan {
  if (input.resolution && input.resolution !== "expired-unattended") {
    throw new Error(`Unsupported approval expiry resolution: ${input.resolution}`);
  }
  const { now } = resolveApprovalExpiryAuthority(dataset, input);
  const index = dataset.approvals.findIndex(
    (item) => item.id === input.approvalId && approvalMatchesApprovalScope(item, input)
  );
  if (index < 0) throw new Error(`Approval ${input.approvalId} not found in scope.`);
  const current = dataset.approvals[index]!;
  if (isHostExecutionTicketApproval(current)) {
    throw new Error(`Approval ${input.approvalId} is host transport state and cannot receive a human expiry.`);
  }
  if (current.status !== "pending") throw new Error(`Approval ${input.approvalId} is already ${current.status}.`);
  if (!current.expiresAt) throw new Error(`Approval ${input.approvalId} has no expiresAt TTL.`);
  // Corrupt TTLs already fail closed for use. An authorized cleanup may close them; make that
  // removal policy explicit through the same lifetime predicate instead of relying on NaN.
  if (!approvalLifetimeState(current, Date.parse(now)).expired) {
    throw new Error(`Approval ${input.approvalId} has not expired.`);
  }
  return {
    index,
    current,
    now,
    update: { status: "expired", decidedAt: now, decisionReason: "expired-unattended" }
  };
}

/**
 * The hub_expire_approval receipt uses the expiring principal's scope. The requester's session
 * remains provenance unless it is also safely attributable to that principal.
 */
export function buildApprovalExpiryReceiptInput(
  approval: Pick<ApprovalRequest, "id" | "workspaceId" | "sessionId" | "expiresAt" | "requestReceiptId" | "policyDecisionEventId"> &
    Partial<Pick<ApprovalRequest, "projectId" | "actorId">>,
  input: Pick<ExpireApprovalStoreInput, "projectId" | "actorId">,
  dataset: Pick<HubDataset, "sessions"> = { sessions: [] }
): ApprovalReceiptDraft {
  // Legacy minimal drafts omitted the requester actor/project. Without that proof, preserve a
  // requester session as metadata only. Runtime backends always pass the complete row/dataset.
  const sessionBinding = approval.actorId !== undefined
    ? resolveApprovalDecisionSessionBinding({ ...approval, actorId: approval.actorId }, input, { workspaceId: approval.workspaceId, dataset })
    : approval.sessionId
      ? { requesterSessionId: approval.sessionId, skippedReason: "cross-actor-session" as const }
      : {};
  return {
    workspaceId: approval.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: sessionBinding.sessionId,
    toolName: "hub_expire_approval",
    riskLevel: "write",
    status: "executed",
    approvalId: approval.id,
    outputHash: sha256({ approvalId: approval.id, status: "expired", resolution: "expired-unattended" }),
    input: { approvalId: approval.id, expiresAt: approval.expiresAt, resolution: "expired-unattended" },
    metadata: {
      requestReceiptId: approval.requestReceiptId,
      policyDecisionEventId: approval.policyDecisionEventId,
      resolution: "expired-unattended",
      ...approvalDecisionSessionMetadata(sessionBinding)
    }
  };
}

// Carved into the SDK contracts (path stability for existing importers):
// DecideApprovalStoreInput now lives with ApprovalLedger; the EnsureDocumentEmbeddings
// types live with DocumentsRepository.
export type { DecideApprovalStoreInput } from "../contracts/kernel-ledgers.js";
export type { EnsureDocumentEmbeddingsInput, EnsureDocumentEmbeddingsResult } from "../contracts/repositories.js";
export type { ConfirmMemoryOffloadStoreInput, ConfirmMemoryOffloadStoreResult } from "../contracts/repositories.js";

// HubStore is derived from the canonical SDK capability map. Adding a method to
// an owning contract now flows into HubStore automatically and immediately breaks
// every backend whose implementation has not caught up; no second list of store
// capabilities can drift here.
export type HubStore = SdkCapabilityContract;

export interface MemoryStoreInput extends MemoryDraftInput {
  actorId: UUID;
  sessionId?: UUID;
}
