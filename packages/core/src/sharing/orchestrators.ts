import { randomUUID } from "node:crypto";
import { UnknownWorkspaceError } from "../context/scope.js";
import { resolveActorAccess } from "../access.js";
import { createReceipt, sha256 } from "../receipt.js";
import { resolveSeatDefaultAudience } from "../seat-templates.js";
import { audienceExceedsCeiling, createResourceMarking, findResourceMarking } from "./audience.js";
import { createResourceShareGrant, markShareGrantRevoked } from "./grants.js";
import { evaluateResourcePromotion } from "./promotion.js";
import { isShareGrantActive } from "./visibility.js";
import { resolveSkillContribution, type SkillContributionResolution } from "./contribution.js";
import { assertShareTargetMutableByActor, resolveShareTarget } from "./targets.js";
import { applySkillForgeFeedback, resolveSkillForgeTuning } from "../skill-forge/tuning.js";
import { createForgeActionEvent } from "../skill-forge/action-ledger.js";
import {
  evaluateSkillDescriptionBudget,
  resolveSkillDescriptionChange,
  SkillDescriptionBudgetError,
  type SkillDescriptionBudgetEvaluation
} from "../skill-forge/validation.js";
// The budget error is defined beside the evaluator so every description-writing seam throws one
// identical type. Re-exported here because this module published it first and callers import it
// from `@serai/core` / `../sharing.js`.
export { SkillDescriptionBudgetError } from "../skill-forge/validation.js";
import { hasRecentSkillReadEvidence } from "../skill-forge/usage.js";
import { knobNumber } from "../tuning/accessors.js";
import type {
  ForgeActionEvent,
  HubDataset,
  ResourceAudience,
  ResourceContributor,
  ResourceCrew,
  ResourceCrewMember,
  ResourceMarking,
  ResourcePromotion,
  ResourceShareGrant,
  SeatRole,
  ShareableResourceKind,
  SharePermission,
  SkillForgeFeedback,
  SkillForgeCluster,
  SkillSignalKind,
  ToolCallReceipt,
  UUID
} from "../types.js";
import type { AppendPersistOptions } from "../contracts/kernel-ledgers.js";

// ---------------------------------------------------------------------------
// Store orchestration. Shared by InMemoryHubStore and SupabaseHubStore so the
// audience logic lives in exactly one place; each store supplies its own
// receipt/append primitives (in-memory push vs. Supabase write-through).
// ---------------------------------------------------------------------------

export interface AudienceMutableStore {
  snapshot(): HubDataset;
  appendReceipt(receipt: ToolCallReceipt, options?: AppendPersistOptions): ToolCallReceipt;
  appendForgeActionEvent(event: ForgeActionEvent, options?: AppendPersistOptions): ForgeActionEvent;
  consumeApproval(approvalId: UUID, receiptId: UUID, consumedAt?: string): HubDataset["approvals"][number] | undefined;
  appendResourceMarking(marking: ResourceMarking, options?: { clearMaxAudience?: boolean }): ResourceMarking;
  appendResourcePromotion(promotion: ResourcePromotion): ResourcePromotion;
  appendResourceShareGrant(grant: ResourceShareGrant): ResourceShareGrant;
  appendResourceContributor(contributor: ResourceContributor): ResourceContributor;
  appendResourceCrew(crew: ResourceCrew): ResourceCrew;
  appendResourceCrewMember(member: ResourceCrewMember): ResourceCrewMember;
  appendSkillForgeFeedback(feedback: SkillForgeFeedback): SkillForgeFeedback;
}

export interface MarkResourceAudienceInput {
  workspaceId: UUID;
  resourceKind: ShareableResourceKind;
  resourceId: UUID;
  audience: ResourceAudience;
  seatOwnerId?: UUID;
  crewId?: UUID;
  projectId?: UUID;
  maxAudience?: ResourceAudience | null;
  createdBy?: UUID;
  now?: string;
}

export function markResourceAudienceOnStore(store: AudienceMutableStore, input: MarkResourceAudienceInput): ResourceMarking {
  const now = input.now ?? new Date().toISOString();
  const existing = findResourceMarking(store.snapshot().resourceMarkings, input.resourceKind, input.resourceId, {
    workspaceId: input.workspaceId,
    projectId: input.projectId
  });
  const marking: ResourceMarking = existing
    ? {
        ...existing,
        audience: input.audience,
        maxAudience: input.maxAudience === null ? undefined : input.maxAudience ?? existing.maxAudience,
        seatOwnerId: input.seatOwnerId ?? existing.seatOwnerId,
        // When the new audience is NOT seat-crew, a retained crewId is a stale crew binding
        // (design §C3): demoting away from seat-crew must drop the crew, never silently reattach
        // it on a later re-promote. Only carry the prior crewId forward while still seat-crew.
        crewId: input.audience === "seat-crew" ? input.crewId ?? existing.crewId : input.crewId,
        projectId: input.projectId ?? existing.projectId,
        updatedAt: now
      }
    : createResourceMarking({ ...input, now });
  // Keep the in-memory invariant aligned with the resource_scope_bindings CHECK
  // constraint so a marking can never persist into a constraint violation.
  if (marking.audience === "seat-private" && !marking.seatOwnerId) {
    throw new Error("seat-private marking requires a seatOwnerId.");
  }
  if (marking.audience === "seat-crew" && !marking.crewId) {
    throw new Error("seat-crew marking requires a crewId.");
  }
  if (marking.audience === "project-shared" && !marking.projectId) {
    throw new Error("project-shared marking requires a projectId.");
  }
  if (audienceExceedsCeiling(marking.audience, marking.maxAudience)) {
    throw new Error(`Audience ${marking.audience} exceeds the resource ceiling ${marking.maxAudience}.`);
  }
  return store.appendResourceMarking(marking, { clearMaxAudience: input.maxAudience === null });
}

export function autoMarkSeatPrivateOnStore(
  store: AudienceMutableStore,
  input: { workspaceId: UUID; actorId?: UUID; resourceKind: ShareableResourceKind; resourceId: UUID; projectId?: UUID }
): void {
  if (!input.actorId) return;
  const dataset = store.snapshot();
  const owner = dataset.actors.find(
    (actor) => actor.workspaceId === input.workspaceId && actor.id === input.actorId
  )?.ownerId;
  if (!owner) return;
  if (
    findResourceMarking(dataset.resourceMarkings, input.resourceKind, input.resourceId, {
      workspaceId: input.workspaceId,
      projectId: input.projectId
    })
  ) {
    return;
  }
  // The seat's position (if any) decides the default audience for resources it creates;
  // seats with no position fall back to seat-private (unchanged legacy behavior).
  const audience = resolveSeatDefaultAudience(dataset, input.workspaceId, owner, { projectId: input.projectId });
  markResourceAudienceOnStore(store, {
    workspaceId: input.workspaceId,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
    audience,
    seatOwnerId: owner,
    projectId: input.projectId,
    createdBy: owner
  });
}

// An approvalId only satisfies the workspace-shared promotion gate when it points at a REAL
// approval that an independent admin/owner actually approved for the promote tool in this
// workspace — never any caller-supplied string (the web/MCP/CLI promote surfaces forward
// approvalId verbatim, so without this a non-admin could pass approvalId:"x" and skip the gate).
// An approval can only reach status "approved" via the SoD-gated decide path
// (resolveApprovalDecisionPrincipal + enforceApprovalSeparationOfDuties), so an approved
// promotion approval is by construction independently sanctioned. We additionally bind it to the
// promote tool + workspace, refuse an already-consumed approval (one sign-off cannot be replayed),
// and bind it to the actor, resource, and destination audience it sanctioned.
function promotionApprovalFor(
  dataset: HubDataset,
  input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    approvalId?: UUID;
    resourceKind: ShareableResourceKind;
    resourceId: UUID;
    toAudience: ResourceAudience;
    now: Date;
  }
): HubDataset["approvals"][number] | undefined {
  if (!input.approvalId) return undefined;
  const approval = dataset.approvals.find(
    (item) => item.id === input.approvalId && item.workspaceId === input.workspaceId
  );
  if (!approval || approval.status !== "approved" || approval.consumedAt) return undefined;
  if (approval.toolName !== "hub_promote_resource") return undefined;
  if (approval.actorId !== input.actorId) return undefined;
  if (approval.projectId && approval.projectId !== input.projectId) return undefined;
  if (approval.expiresAt && Date.parse(approval.expiresAt) <= input.now.getTime()) return undefined;
  const meta = approval.metadata ?? {};
  const scopedResourceId = approvalMetadataString(meta, "resourceId");
  const scopedResourceKind = approvalMetadataString(meta, "resourceKind");
  const scopedToAudience = approvalMetadataString(meta, "toAudience");
  if (!scopedResourceId || scopedResourceId !== input.resourceId) return undefined;
  if (!scopedResourceKind || scopedResourceKind !== input.resourceKind) return undefined;
  if (!scopedToAudience || scopedToAudience !== input.toAudience) return undefined;
  return approval;
}

export interface PromoteResourceInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  resourceKind: ShareableResourceKind;
  resourceId: UUID;
  toAudience: ResourceAudience;
  crewId?: UUID;
  reason?: string;
  approvalId?: UUID;
}

export interface PromoteResourceResult {
  promotion: ResourcePromotion;
  marking?: ResourceMarking;
  receipt: ToolCallReceipt;
  // Demotion disclosure (design §C3), populated only on an audience narrowing.
  survivingGrantIds?: UUID[];
  affectedAudienceLostAccess?: ResourceAudience;
}

// The binding each target audience requires (the resource_scope_bindings CHECK) plus the
// resource ceiling, written once for promote (allow path) and approve so the two cannot drift.
// markResourceAudienceOnStore keeps its own copy as the last line of defense for other callers.
function promotionTargetViolation(input: {
  toAudience: ResourceAudience;
  current: ResourceMarking;
  crewId?: UUID;
  projectId?: UUID;
}): string | undefined {
  if (input.toAudience === "seat-private" && !input.current.seatOwnerId) {
    return "seat-private promotion requires a seatOwnerId.";
  }
  if (input.toAudience === "seat-crew" && !input.crewId) {
    return "seat-crew promotion requires a crewId.";
  }
  if (input.toAudience === "project-shared" && !input.projectId) {
    return "project-shared promotion requires a projectId.";
  }
  if (audienceExceedsCeiling(input.toAudience, input.current.maxAudience)) {
    return `Promotion to ${input.toAudience} exceeds the resource ceiling ${input.current.maxAudience}.`;
  }
  return undefined;
}

export function promoteResourceOnStore(
  store: AudienceMutableStore,
  input: PromoteResourceInput
): PromoteResourceResult {
  const dataset = store.snapshot();
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  const target = resolveShareTarget(dataset, { ...input, requireExplicitMarking: true });
  const current = target.marking;
  const targetOwnerMismatch =
    target.marking.audience === "seat-private" &&
    Boolean(target.ownerId) &&
    target.ownerId !== access.userId &&
    !access.permissions.includes("admin");
  // Live CROSS-workspace grants that still read this resource at full fidelity. A demotion does
  // NOT revoke them (design §C3 survival rule) — surface them so the gate can route a narrowing
  // with surviving grants to approval and the receipt can disclose them.
  const evaluatedAt = new Date();
  const liveCrossWorkspaceGrantIds = dataset.resourceShareGrants
    .filter(
      (grant) =>
        grant.workspaceId === input.workspaceId &&
        grant.resourceKind === input.resourceKind &&
        grant.resourceId === input.resourceId &&
        grant.granteeWorkspaceId !== input.workspaceId &&
        isShareGrantActive(grant, evaluatedAt)
    )
    .map((grant) => grant.id);
  const promotionApproval = promotionApprovalFor(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    approvalId: input.approvalId,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
    toAudience: input.toAudience,
    now: evaluatedAt
  });
  let evaluation = evaluateResourcePromotion({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    actorRole: access.role,
    actorSeatId: access.userId,
    resourceOwnerSeatId: target.ownerId,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
    fromAudience: current.audience,
    toAudience: input.toAudience,
    currentCreatedBy: current.createdBy,
    liveCrossWorkspaceGrantIds,
    approvalPresent: Boolean(promotionApproval)
  });
  if (targetOwnerMismatch) {
    evaluation = {
      decision: "block",
      reason: `Promoting a resource requires target owner or admin authority for seat-private ${target.resourceKind}:${target.resourceId}.`,
      requiresApproval: false,
      policy: evaluation.policy
    };
  }
  // The target audience must carry the field its binding requires, or the marking
  // would violate the resource_scope_bindings CHECK. Block cleanly instead.
  const resolvedCrewId = input.crewId ?? current.crewId;
  const resolvedProjectId = input.projectId ?? current.projectId;
  if (evaluation.decision === "allow") {
    const violation = promotionTargetViolation({
      toAudience: input.toAudience,
      current,
      crewId: resolvedCrewId,
      projectId: resolvedProjectId
    });
    if (violation) {
      evaluation = { decision: "block", reason: violation, requiresApproval: false, policy: evaluation.policy };
    }
  }
  const now = new Date().toISOString();
  const status: ResourcePromotion["status"] =
    evaluation.decision === "allow" ? "applied" : evaluation.decision === "needs_approval" ? "pending" : "rejected";
  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      toolName: "hub_promote_resource",
      riskLevel: "write",
      status: evaluation.decision === "allow" ? "executed" : "blocked",
      approvalId: evaluation.decision === "allow" ? promotionApproval?.id : undefined,
      outputHash: sha256({
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        fromAudience: current.audience,
        toAudience: input.toAudience,
        decision: evaluation.decision
      }),
      input: {
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        fromAudience: current.audience,
        toAudience: input.toAudience,
        reason: input.reason,
        // Demotion disclosure (design §C3): which cross-workspace grants survive the narrowing
        // and which audience just lost access. Audit-only — present only on a demotion.
        ...(evaluation.survivingGrantIds !== undefined
          ? { survivingGrantIds: evaluation.survivingGrantIds }
          : {}),
        ...(evaluation.affectedAudienceLostAccess !== undefined
          ? { affectedAudienceLostAccess: evaluation.affectedAudienceLostAccess }
          : {})
      }
    })
  );
  let marking: ResourceMarking | undefined;
  if (evaluation.decision === "allow") {
    if (promotionApproval && !store.consumeApproval(promotionApproval.id, receipt.id, now)) {
      throw new Error("Promotion approval could not be consumed.");
    }
    marking = markResourceAudienceOnStore(store, {
      workspaceId: input.workspaceId,
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      audience: input.toAudience,
      seatOwnerId: current.seatOwnerId,
      // Only carry a crew binding forward when the target IS seat-crew. Demoting away from
      // seat-crew must NOT forward the prior crew (design §C3) — markResourceAudienceOnStore
      // clears it too, but never hand it the stale value in the first place.
      crewId: input.toAudience === "seat-crew" ? input.crewId ?? current.crewId : undefined,
      projectId: input.projectId ?? current.projectId,
      createdBy: access.userId,
      now
    });
  }
  const promotion: ResourcePromotion = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
    fromAudience: current.audience,
    toAudience: input.toAudience,
    status,
    policyDecision: evaluation.decision,
    requestedBy: access.userId ?? input.actorId,
    decidedBy: evaluation.decision === "allow" ? access.userId ?? input.actorId : undefined,
    approvalId: input.approvalId,
    receiptId: receipt.id,
    projectId: input.projectId,
    crewId: input.crewId,
    reason: input.reason ?? evaluation.reason,
    createdAt: now,
    decidedAt: evaluation.decision === "allow" ? now : undefined
  };
  store.appendResourcePromotion(promotion);
  return {
    promotion,
    marking,
    receipt,
    survivingGrantIds: evaluation.survivingGrantIds,
    affectedAudienceLostAccess: evaluation.affectedAudienceLostAccess
  };
}

export interface ApproveResourcePromotionInput {
  workspaceId: UUID;
  actorId: UUID;
  promotionId: UUID;
  approvalId?: UUID;
  reason?: string;
}

// Apply a pending promotion (e.g. a non-admin's workspace-shared request). Requires
// an admin-capable seat or a satisfying approvalId; flips the promotion to applied,
// updates the marking, and writes its own receipt.
export function approveResourcePromotionOnStore(
  store: AudienceMutableStore,
  input: ApproveResourcePromotionInput
): { promotion: ResourcePromotion; marking?: ResourceMarking; receipt: ToolCallReceipt } {
  const dataset = store.snapshot();
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  const pending = dataset.resourcePromotions.find(
    (item) => item.id === input.promotionId && item.workspaceId === input.workspaceId
  );
  if (!pending) {
    throw new Error(`Unknown resource promotion: ${input.promotionId}`);
  }
  if (pending.status !== "pending") {
    throw new Error(`Resource promotion ${input.promotionId} is not pending (status ${pending.status}).`);
  }
  const approval = promotionApprovalFor(dataset, {
    workspaceId: input.workspaceId,
    projectId: pending.projectId,
    actorId: input.actorId,
    approvalId: input.approvalId,
    resourceKind: pending.resourceKind,
    resourceId: pending.resourceId,
    toAudience: pending.toAudience,
    now: new Date()
  });
  if (!access.permissions.includes("admin") && !approval) {
    throw new Error("Approving a promotion requires an admin-capable seat or a satisfying (approved, scoped) approvalId.");
  }
  const target = resolveShareTarget(dataset, {
    workspaceId: input.workspaceId,
    projectId: pending.projectId,
    resourceKind: pending.resourceKind,
    resourceId: pending.resourceId,
    requireExplicitMarking: true
  });
  assertShareTargetMutableByActor(target, access.userId, {
    admin: access.permissions.includes("admin"),
    action: "Approving a resource promotion"
  });
  const current = target.marking;
  // Validate the target BEFORE any side effect: an approval that cannot apply must not leave an
  // executed receipt or a consumed one-time approval behind (markResourceAudienceOnStore would
  // only throw after both). markResourceAudienceOnStore keeps its own checks as the last line.
  const violation = promotionTargetViolation({
    toAudience: pending.toAudience,
    current,
    crewId: pending.crewId ?? current.crewId,
    projectId: pending.projectId ?? current.projectId
  });
  if (violation) {
    throw new Error(violation);
  }
  const now = new Date().toISOString();
  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId: input.workspaceId,
      projectId: pending.projectId,
      actorId: input.actorId,
      toolName: "hub_approve_resource_promotion",
      riskLevel: "write",
      status: "executed",
      approvalId: approval?.id,
      outputHash: sha256({ promotionId: pending.id, resourceId: pending.resourceId, toAudience: pending.toAudience }),
      input: { promotionId: pending.id, approvalId: input.approvalId, reason: input.reason }
    })
  );
  if (approval && !store.consumeApproval(approval.id, receipt.id, now)) {
    throw new Error("Promotion approval could not be consumed.");
  }
  const marking = markResourceAudienceOnStore(store, {
    workspaceId: input.workspaceId,
    resourceKind: pending.resourceKind,
    resourceId: pending.resourceId,
    audience: pending.toAudience,
    seatOwnerId: current.seatOwnerId,
    crewId: pending.toAudience === "seat-crew" ? pending.crewId ?? current.crewId : undefined,
    projectId: pending.projectId ?? current.projectId,
    createdBy: access.userId,
    now
  });
  const applied: ResourcePromotion = {
    ...pending,
    status: "applied",
    policyDecision: "allow",
    decidedBy: access.userId ?? input.actorId,
    approvalId: input.approvalId ?? pending.approvalId,
    receiptId: receipt.id,
    reason: input.reason ?? pending.reason,
    decidedAt: now
  };
  store.appendResourcePromotion(applied);
  return { promotion: applied, marking, receipt };
}

export interface GrantResourceShareInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  resourceKind: ShareableResourceKind;
  resourceId: UUID;
  granteeWorkspaceId: UUID;
  granteeOwnerId?: UUID;
  permission: SharePermission;
  ttlMs?: number;
  metadata?: Record<string, unknown>;
}

export function grantResourceShareOnStore(
  store: AudienceMutableStore,
  input: GrantResourceShareInput
): { grant: ResourceShareGrant; receipt: ToolCallReceipt } {
  const dataset = store.snapshot();
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!access.permissions.includes("write")) {
    throw new Error("Granting a resource share requires a write-capable agent identity.");
  }
  if ((input.permission === "raw-io" || input.permission === "write") && !access.permissions.includes("admin")) {
    throw new Error("Granting raw-I/O or write share access requires an admin-capable agent identity.");
  }
  const target = resolveShareTarget(dataset, input);
  assertShareTargetMutableByActor(target, access.userId, {
    admin: access.permissions.includes("admin"),
    action: "Granting a resource share"
  });
  if (target.marking.maxAudience) {
    throw new Error("Granting a resource share is blocked for a ceilinged resource.");
  }
  // Validate the grant before recording a successful mutation.
  const grant = createResourceShareGrant({
    workspaceId: input.workspaceId,
    resourceKind: input.resourceKind,
    resourceId: input.resourceId,
    granteeWorkspaceId: input.granteeWorkspaceId,
    granteeOwnerId: input.granteeOwnerId,
    permission: input.permission,
    grantedBy: access.userId ?? input.actorId,
    ttlMs: input.ttlMs,
    metadata: {
      ...input.metadata,
      targetProjectId: target.projectId,
      targetAudience: target.marking.audience,
      targetOwnerId: target.ownerId
    }
  });
  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      toolName: "hub_grant_resource_share",
      riskLevel: input.permission === "raw-io" ? "external" : "write",
      status: "executed",
      outputHash: sha256({
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        granteeWorkspaceId: input.granteeWorkspaceId,
        granteeOwnerId: input.granteeOwnerId,
        permission: input.permission
      }),
      input: {
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        granteeWorkspaceId: input.granteeWorkspaceId,
        permission: input.permission
      }
    })
  );
  grant.sourceReceiptIds = [receipt.id];
  store.appendResourceShareGrant(grant);
  return { grant, receipt };
}

export interface RevokeResourceShareInput {
  workspaceId: UUID;
  actorId: UUID;
  grantId: UUID;
  reason?: string;
}

export function revokeResourceShareOnStore(
  store: AudienceMutableStore,
  input: RevokeResourceShareInput
): { grant: ResourceShareGrant; receipt: ToolCallReceipt } {
  const dataset = store.snapshot();
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!access.permissions.includes("write")) {
    throw new Error("Revoking a resource share requires a write-capable agent identity.");
  }
  const existing = dataset.resourceShareGrants.find(
    (grant) => grant.id === input.grantId && grant.workspaceId === input.workspaceId
  );
  if (!existing) {
    throw new Error(`Unknown resource share grant: ${input.grantId}`);
  }
  const target = resolveShareTarget(dataset, {
    workspaceId: input.workspaceId,
    projectId: typeof existing.metadata?.targetProjectId === "string" ? existing.metadata.targetProjectId : undefined,
    resourceKind: existing.resourceKind,
    resourceId: existing.resourceId
  });
  const authorizedRevoker =
    access.permissions.includes("admin") ||
    existing.grantedBy === access.userId ||
    existing.grantedBy === input.actorId ||
    target.ownerId === access.userId ||
    (existing.granteeWorkspaceId === input.workspaceId && existing.granteeOwnerId === access.userId);
  if (!authorizedRevoker) {
    throw new Error("Revoking a resource share requires grantor, target owner, grantee, admin, or trusted service authority.");
  }
  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      toolName: "hub_revoke_resource_share",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256({ grantId: input.grantId, status: "revoked" }),
      input: { grantId: input.grantId, reason: input.reason }
    })
  );
  const revoked = markShareGrantRevoked(existing, { revokedBy: access.userId ?? input.actorId });
  revoked.sourceReceiptIds = [...revoked.sourceReceiptIds, receipt.id];
  store.appendResourceShareGrant(revoked);
  return { grant: revoked, receipt };
}

export interface BreakGlassReadResourceInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  resourceKind: ShareableResourceKind;
  resourceId: UUID;
  approvalId: UUID;
  reason?: string;
  now?: string;
}

export interface BreakGlassReadResourceResult {
  marking: ResourceMarking;
  receipt: ToolCallReceipt;
}

function approvalMetadataString(
  metadata: Record<string, unknown> | undefined,
  key: string
): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" ? value : undefined;
}

export function breakGlassReadResourceOnStore(
  store: AudienceMutableStore,
  input: BreakGlassReadResourceInput
): BreakGlassReadResourceResult {
  const dataset = store.snapshot();
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (access.role !== "owner" && !access.permissions.includes("admin")) {
    throw new Error("Break-glass read requires owner or admin authority.");
  }
  const target = resolveShareTarget(dataset, { ...input, requireExplicitMarking: true });
  if (!target.marking.maxAudience) {
    throw new Error("Break-glass read is only available for ceilinged resources.");
  }
  const approval = dataset.approvals.find(
    (item) => item.id === input.approvalId && item.workspaceId === input.workspaceId
  );
  if (!approval) {
    throw new Error(`Unknown break-glass approval: ${input.approvalId}`);
  }
  if (approval.toolName !== "hub_break_glass_read") {
    throw new Error("Break-glass read approval must target hub_break_glass_read.");
  }
  if (approval.actorId !== input.actorId) {
    throw new Error("Break-glass read approval actor does not match this invocation.");
  }
  if (approval.projectId && approval.projectId !== input.projectId) {
    throw new Error("Break-glass read approval project scope does not match this invocation.");
  }
  if (approval.status !== "approved") {
    throw new Error(`Break-glass read approval is ${approval.status}, not approved.`);
  }
  const now = input.now ?? new Date().toISOString();
  if (approval.expiresAt && Date.parse(approval.expiresAt) <= Date.parse(now)) {
    throw new Error("Break-glass read approval has expired.");
  }
  if (!approval.reusable && approval.consumedAt) {
    throw new Error("Break-glass read approval has already been consumed.");
  }
  const approvedKind = approvalMetadataString(approval.metadata, "resourceKind");
  const approvedId = approvalMetadataString(approval.metadata, "resourceId");
  if (!approvedKind || !approvedId) {
    throw new Error("Break-glass read approval must bind resourceKind and resourceId metadata.");
  }
  if (approvedKind && approvedKind !== input.resourceKind) {
    throw new Error("Break-glass read approval resource kind does not match this invocation.");
  }
  if (approvedId && approvedId !== input.resourceId) {
    throw new Error("Break-glass read approval resource id does not match this invocation.");
  }

  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      toolName: "hub_break_glass_read",
      riskLevel: "read",
      status: "executed",
      approvalId: approval.id,
      outputHash: sha256({
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        audience: target.marking.audience,
        maxAudience: target.marking.maxAudience
      }),
      input: {
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        approvalId: input.approvalId,
        reason: input.reason
      },
      metadata: {
        breakGlass: true,
        targetAudience: target.marking.audience,
        targetMaxAudience: target.marking.maxAudience,
        targetOwnerId: target.ownerId
      }
    })
  );
  const consumed = store.consumeApproval(approval.id, receipt.id, now);
  if (!consumed) {
    throw new Error("Break-glass read approval could not be consumed.");
  }
  return { marking: target.marking, receipt };
}

export interface RehomeOffboardedSeatBindingsInput {
  workspaceId: UUID;
  actorId: UUID;
  disabledOwnerId: UUID;
  reason?: string;
  disableReceiptId?: UUID;
  now?: string;
}

export interface RehomeOffboardedSeatBindingsResult {
  rehomed: ResourceMarking[];
  skippedCeilinged: ResourceMarking[];
  receipt?: ToolCallReceipt;
}

export function rehomeOffboardedSeatBindingsOnStore(
  store: AudienceMutableStore,
  input: RehomeOffboardedSeatBindingsInput
): RehomeOffboardedSeatBindingsResult {
  const dataset = store.snapshot();
  const workspace = dataset.workspaces.find((item) => item.id === input.workspaceId);
  if (!workspace) {
    throw new UnknownWorkspaceError(input.workspaceId, dataset.workspaces.map((item) => item.id));
  }
  const now = input.now ?? new Date().toISOString();
  const ownedSeatPrivate = dataset.resourceMarkings.filter(
    (marking) =>
      marking.workspaceId === input.workspaceId &&
      marking.audience === "seat-private" &&
      marking.seatOwnerId === input.disabledOwnerId &&
      workspace.ownerId !== input.disabledOwnerId
  );
  const rehomeCandidates = ownedSeatPrivate.filter((marking) => !marking.maxAudience);
  const skippedCeilinged = ownedSeatPrivate.filter((marking) => marking.maxAudience);
  if (rehomeCandidates.length === 0 && skippedCeilinged.length === 0) {
    return { rehomed: [], skippedCeilinged: [] };
  }

  const rehomed = rehomeCandidates.map((marking) => ({
    ...marking,
    seatOwnerId: workspace.ownerId,
    updatedAt: now
  }));
  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      toolName: "hub_offboard_seat_rehome",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256({
        disabledOwnerId: input.disabledOwnerId,
        rehomeOwnerId: workspace.ownerId,
        rehomed: rehomed.map((marking) => ({
          resourceKind: marking.resourceKind,
          resourceId: marking.resourceId
        })),
        skippedCeilinged: skippedCeilinged.map((marking) => ({
          resourceKind: marking.resourceKind,
          resourceId: marking.resourceId,
          maxAudience: marking.maxAudience
        }))
      }),
      input: {
        disabledOwnerId: input.disabledOwnerId,
        rehomeOwnerId: workspace.ownerId,
        reason: input.reason,
        disableReceiptId: input.disableReceiptId
      },
      metadata: {
        rehomedCount: rehomed.length,
        skippedCeilingedCount: skippedCeilinged.length,
        disabledOwnerId: input.disabledOwnerId,
        rehomeOwnerId: workspace.ownerId
      }
    })
  );
  for (const marking of rehomed) {
    store.appendResourceMarking(marking);
  }
  return { rehomed, skippedCeilinged, receipt };
}

export interface RecordSkillContributionStoreInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  resourceKind?: ShareableResourceKind;
  proposedResourceId: UUID;
  canonicalKey: string;
  contentHash: string;
  parentVersionId?: UUID;
  embedding?: number[];
  candidateEmbeddings?: Array<{ resourceId: UUID; embedding?: number[] }>;
  sourceReceiptIds?: UUID[];
  clusterId?: UUID;
  recommendationId?: UUID;
  candidateId?: UUID;
  sessionId?: UUID;
  expectedRevision?: number;
  now?: string;
  /**
   * The description this contribution writes. Supplying it turns on the S4 description
   * budget at this seam; the PREVIOUS description is always read from the stored row, never
   * taken from the caller.
   */
  description?: string;
  /** Foreground agent contribution routes opt in; curated/internal store callers stay exempt. */
  enforceTargetReadEvidence?: boolean;
}

export interface RecordSkillContributionResult {
  resolution: SkillContributionResolution;
  receipt: ToolCallReceipt;
  /** Present when the contribution carried a description; `warn` still writes. */
  descriptionBudget?: SkillDescriptionBudgetEvaluation;
  forgeActionEvent: ForgeActionEvent;
}

export class SkillContributionReadRequiredError extends Error {
  readonly code = "skill_contribution_read_required";
  readonly targetSkillId: UUID;

  constructor(targetSkillId: UUID, targetSkillName: string) {
    super(
      `Refusing to update "${targetSkillName}" (${targetSkillId}) without read evidence. Read that skill first via hub_get_skill / hub skill-get, then re-call hub_record_skill_contribution.`
    );
    this.name = "SkillContributionReadRequiredError";
    this.targetSkillId = targetSkillId;
  }
}

function skillForgeClusterInScope(cluster: SkillForgeCluster, workspaceId: UUID, projectId?: UUID): boolean {
  if (cluster.workspaceId !== workspaceId) return false;
  if (cluster.scope === "global") return true;
  return Boolean(projectId && cluster.projectId === projectId);
}

function dominantSkillForgeSignalKind(cluster: SkillForgeCluster | undefined): SkillSignalKind {
  return cluster?.signalKinds[0] ?? "loaded-skill-used";
}

function appendContributionFeedback(
  store: AudienceMutableStore,
  input: RecordSkillContributionStoreInput,
  resolution: SkillContributionResolution,
  receipt: ToolCallReceipt
): SkillForgeFeedback | undefined {
  const recommendationId = input.clusterId ?? input.recommendationId;
  if (!recommendationId) return undefined;
  const snapshot = store.snapshot();
  const cluster = snapshot.skillForgeClusters.find(
    (candidate) => candidate.id === recommendationId && skillForgeClusterInScope(candidate, input.workspaceId, input.projectId)
  );
  if (!cluster) return undefined;
  if (
    cluster.recommendedSkillId &&
    cluster.recommendedSkillId !== resolution.targetResourceId &&
    cluster.recommendedSkillId !== input.proposedResourceId
  ) {
    return undefined;
  }

  const candidateId = input.candidateId ?? input.proposedResourceId;
  const approvedCandidate = snapshot.skills.find(
    (candidate) =>
      candidate.id === candidateId &&
      candidate.workspaceId === input.workspaceId &&
      (candidate.scope === "global" || (input.projectId && candidate.projectId === input.projectId)) &&
      candidate.status === "approved"
  );
  const tuning = resolveSkillForgeTuning(snapshot, input.workspaceId, input.projectId);
  const feedback = applySkillForgeFeedback({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    clusterId: cluster.id,
    candidateId: input.candidateId,
    signalKind: dominantSkillForgeSignalKind(cluster),
    verdict: approvedCandidate ? "approved" : "patched",
    reasonCode: "record-skill-contribution",
    weights: tuning.weights,
    mergeThreshold: tuning.mergeThreshold
  }).feedback;
  feedback.metadata = {
    ...(feedback.metadata ?? {}),
    source: "recordSkillContribution",
    contributionReceiptId: receipt.id,
    targetResourceId: resolution.targetResourceId
  };
  return store.appendSkillForgeFeedback(feedback);
}

export function recordSkillContributionOnStore(
  store: AudienceMutableStore,
  input: RecordSkillContributionStoreInput
): RecordSkillContributionResult {
  const dataset = store.snapshot();
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  const resolution = resolveSkillContribution({
    workspaceId: input.workspaceId,
    resourceKind: input.resourceKind ?? "skill",
    proposedResourceId: input.proposedResourceId,
    canonicalKey: input.canonicalKey,
    contentHash: input.contentHash,
    contributorOwnerId: access.userId ?? input.actorId,
    contributorActorId: input.actorId,
    parentVersionId: input.parentVersionId,
    sourceReceiptIds: input.sourceReceiptIds,
    existingContributors: dataset.resourceContributors,
    embedding: input.embedding,
    candidateEmbeddings: input.candidateEmbeddings,
    now: input.now
  });
  if (
    input.enforceTargetReadEvidence === true &&
    (input.resourceKind ?? "skill") === "skill" &&
    resolution.action !== "new-umbrella"
  ) {
    const windowMs = Math.max(0, knobNumber("skillForge.forcedReadRecencyWindowHours")) * 60 * 60 * 1000;
    const readRecently = hasRecentSkillReadEvidence({
      dataset,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      skillId: resolution.targetResourceId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      windowMs,
      now: input.now
    });
    if (!readRecently) {
      const target = dataset.skills.find(
        (skill) =>
          skill.id === resolution.targetResourceId &&
          skill.workspaceId === input.workspaceId &&
          (skill.scope === "global" || (input.projectId && skill.projectId === input.projectId))
      );
      throw new SkillContributionReadRequiredError(resolution.targetResourceId, target?.name ?? resolution.targetResourceId);
    }
  }

  // S4 description budget. The mutation context is resolved from the stored row this
  // contribution targets — a caller (or an agent-supplied tool input) cannot declare its own
  // "previous description" and grandfather itself past the hard cap. Evaluated before any
  // write so a rejected description leaves no contributor row and no receipt.
  const descriptionBudget =
    input.description === undefined || (input.resourceKind ?? "skill") !== "skill"
      ? undefined
      : evaluateSkillDescriptionBudget({
          description: input.description,
          change: resolveSkillDescriptionChange({
            storedSkills: dataset.skills.filter(
              (skill) =>
                skill.workspaceId === input.workspaceId &&
                (skill.scope === "global" || (input.projectId !== undefined && skill.projectId === input.projectId))
            ),
            targetSkillId: resolution.targetResourceId
          })
        });
  if (descriptionBudget?.status === "reject") throw new SkillDescriptionBudgetError(descriptionBudget);

  const pendingReceipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_record_skill_contribution",
    riskLevel: "write",
    status: "executed",
    outputHash: sha256({
      action: resolution.action,
      targetResourceId: resolution.targetResourceId,
      canonicalKey: input.canonicalKey
    }),
    input: {
      proposedResourceId: input.proposedResourceId,
      canonicalKey: input.canonicalKey,
      contentHash: input.contentHash
    },
    ...(descriptionBudget && descriptionBudget.status !== "ok"
      ? {
          metadata: {
            descriptionBudget: {
              status: descriptionBudget.status,
              characters: descriptionBudget.characters,
              softBudgetCharacters: descriptionBudget.softBudgetCharacters,
              hardCapCharacters: descriptionBudget.hardCapCharacters,
              grandfathered: descriptionBudget.grandfathered
            }
          }
        }
      : {})
  });
  const recommendationId = input.recommendationId ?? input.clusterId;
  const actionKind = resolution.action === "new-umbrella"
    ? "create"
    : resolution.action === "merge-review" ? "merge" : "update";
  const forgeActionEvent = createForgeActionEvent({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actionKind,
    decisionIdentity: recommendationId
      ? { recommendationId }
      : {
          actorId: input.actorId,
          sessionId: input.sessionId,
          action: resolution.action,
          targetResourceId: resolution.targetResourceId,
          canonicalKey: input.canonicalKey,
          contentHash: input.contentHash
        },
    recommendationId,
    expectedRecommendationRevision: input.expectedRevision,
    targetSkillId: resolution.targetResourceId,
    candidateId: input.candidateId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    receiptId: pendingReceipt.id,
    reason: `Recorded Forge contribution decision: ${resolution.action}.`,
    now: input.now
  });
  store.appendResourceContributor(resolution.contributor);
  const receipt = store.appendReceipt(pendingReceipt);
  appendContributionFeedback(store, input, resolution, receipt);
  store.appendForgeActionEvent(forgeActionEvent);
  return {
    resolution,
    receipt,
    forgeActionEvent,
    ...(descriptionBudget ? { descriptionBudget } : {})
  };
}

export interface CreateResourceCrewInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  name: string;
  slug?: string;
  description?: string;
}

export function createResourceCrewOnStore(
  store: AudienceMutableStore,
  input: CreateResourceCrewInput
): { crew: ResourceCrew; receipt: ToolCallReceipt } {
  const access = resolveActorAccess(store.snapshot(), input.workspaceId, input.actorId);
  if (!access.permissions.includes("write")) {
    throw new Error("Creating a resource crew requires a write-capable agent identity.");
  }
  const name = input.name.trim();
  if (!name) throw new Error("Creating a resource crew requires a non-empty name.");
  const now = new Date().toISOString();
  const slug = input.slug?.trim() || name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  const crew: ResourceCrew = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    scope: input.projectId ? "project" : "global",
    projectId: input.projectId,
    name,
    slug: slug || "crew",
    description: input.description,
    createdBy: access.userId ?? input.actorId,
    createdAt: now,
    updatedAt: now
  };
  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      toolName: "hub_create_resource_crew",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256(crew),
      input: { name, slug: crew.slug }
    })
  );
  store.appendResourceCrew(crew);
  return { crew, receipt };
}

export interface AddResourceCrewMemberInput {
  workspaceId: UUID;
  actorId: UUID;
  crewId: UUID;
  ownerId: UUID;
  memberId?: UUID;
  role?: SeatRole;
}

export function addResourceCrewMemberOnStore(
  store: AudienceMutableStore,
  input: AddResourceCrewMemberInput
): { member: ResourceCrewMember; receipt: ToolCallReceipt } {
  const dataset = store.snapshot();
  const access = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!access.permissions.includes("write")) {
    throw new Error("Adding a resource crew member requires a write-capable agent identity.");
  }
  const crew = dataset.resourceCrews.find((item) => item.id === input.crewId && item.workspaceId === input.workspaceId);
  if (!crew) {
    throw new Error(`Unknown resource crew: ${input.crewId}`);
  }
  const now = new Date().toISOString();
  const member: ResourceCrewMember = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    crewId: input.crewId,
    ownerId: input.ownerId,
    memberId: input.memberId,
    role: input.role,
    addedBy: access.userId ?? input.actorId,
    createdAt: now
  };
  const receipt = store.appendReceipt(
    createReceipt({
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      toolName: "hub_add_resource_crew_member",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256(member),
      input: { crewId: input.crewId, ownerId: input.ownerId }
    })
  );
  store.appendResourceCrewMember(member);
  return { member, receipt };
}
