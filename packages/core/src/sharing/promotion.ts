import { redactThrownText } from "../diagnostics-redaction.js";
import {
  POLICY_ENGINE_FAILURE_REASON_PREFIX,
  assertPolicyDecision,
  getDefaultPolicyEngine,
  type PolicyBundle,
  type PolicyDecision,
  type PolicyEvaluationResult,
  type PolicyResourceKind
} from "../policy.js";
import { audienceIsBroader, audienceIsNarrower, audienceIsShared } from "./audience.js";
import type { ResourceAudience, SeatRole, ShareableResourceKind, UUID } from "../types.js";

const sharingPolicyResourceKinds: Partial<Record<ShareableResourceKind, PolicyResourceKind>> = {
  memory: "Memory",
  skill: "Skill",
  receipt: "Receipt",
  "context-source": "ContextSource",
  document: "Document"
};

// ---------------------------------------------------------------------------
// Promotion gating (policy-gated via the Batch 2 Cedar engine).
// ---------------------------------------------------------------------------

export function createDefaultSharingPolicyBundle(): PolicyBundle {
  return {
    id: "bundle_default_sharing_v1",
    version: "2026-05-20",
    namespace: "Vegrun",
    description: "Default Serai sharing/promotion bundle: editor and higher seats may promote shareable resources.",
    rules: [
      {
        id: "sharing.promote.editor_plus",
        description: "Editor, admin, and owner seats may promote (write) shareable resources.",
        effect: "permit",
        resourceKinds: ["Memory", "Skill", "Receipt", "ContextSource", "Document"],
        actionFamilies: ["write"],
        policyText: [
          'permit(principal, action == Vegrun::Action::"write", resource)',
          'when {',
          '  context.role == "editor" || context.role == "admin" || context.role == "owner"',
          '};'
        ].join("\n")
      }
    ]
  };
}

const writeCapableRoles: SeatRole[] = ["editor", "admin", "owner"];

const adminCapableRoles: SeatRole[] = ["admin", "owner"];

export interface PromotionEvaluationInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  actorRole?: SeatRole;
  actorSeatId?: UUID;
  resourceOwnerSeatId?: UUID;
  resourceKind: ShareableResourceKind;
  resourceId: UUID;
  fromAudience: ResourceAudience;
  toAudience: ResourceAudience;
  bundle?: PolicyBundle;
  approvalPresent?: boolean;
  now?: Date;
  // Demotion-safety inputs (design §C3 / O6). The current binding's provenance owner
  // (resource_scope_bindings.created_by, NOT seat_owner_id — which is NULL on shared rows),
  // and the ids of live (active, unexpired) CROSS-workspace share grants that still read the
  // resource. The caller resolves both from the loaded binding + dataset before evaluating.
  currentCreatedBy?: UUID;
  liveCrossWorkspaceGrantIds?: UUID[];
}

export interface PromotionEvaluationResult {
  decision: PolicyDecision;
  reason: string;
  requiresApproval: boolean;
  policy: PolicyEvaluationResult;
  // Populated only on a demotion (audience narrowing). `survivingGrantIds` is the set of live
  // cross-workspace grants that KEEP reading the resource at full fidelity after the demotion
  // (grants survive by default — design §C3 survival rule); `affectedAudienceLostAccess` is the
  // same-workspace audience that just lost access. Both are audit-only disclosure, not an alert.
  survivingGrantIds?: UUID[];
  affectedAudienceLostAccess?: ResourceAudience;
}

export function evaluateResourcePromotion(input: PromotionEvaluationInput): PromotionEvaluationResult {
  const bundle = input.bundle ?? createDefaultSharingPolicyBundle();
  const policyKind = sharingPolicyResourceKinds[input.resourceKind];
  const roleWriteCapable = input.actorRole ? writeCapableRoles.includes(input.actorRole) : false;

  let policy: PolicyEvaluationResult;
  if (policyKind) {
    try {
      policy = getDefaultPolicyEngine().evaluate({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        actorRole: input.actorRole,
        actorSeatId: input.actorSeatId,
        resource: {
          kind: policyKind,
          id: input.resourceId,
          ownerSeatId: input.resourceOwnerSeatId ?? input.actorSeatId,
          workspaceId: input.workspaceId,
          projectId: input.projectId
        },
        actionFamily: "write",
        approvalPresent: input.approvalPresent,
        bundle,
        now: input.now,
        context: { promotion: true, fromAudience: input.fromAudience, toAudience: input.toAudience }
      });
      assertPolicyDecision(policy.decision);
    } catch (error) {
      // Fail closed: a thrown engine/WASM error denies the promotion deterministically (and lets
      // the caller still record a blocked receipt) instead of aborting the mutation uncaught.
      policy = {
        decision: "block",
        // The thrown text is returned to the caller and recorded with the blocked receipt, so it
        // goes through the same redaction as evaluateToolPolicy's fail-closed reason.
        reason: `${POLICY_ENGINE_FAILURE_REASON_PREFIX} ${redactThrownText(error)}`,
        bundleId: bundle.id,
        bundleVersion: bundle.version,
        executeAllowed: false,
        executeWithoutApprovalAllowed: false,
        matchedPolicyIds: [],
        slicedPolicyIds: [],
        evaluationMs: 0
      };
    }
  } else {
    // Kinds without a Cedar write action (tool/fact/integration/mcp-connection) are
    // gated by seat role only; surface a synthetic policy result for the audit trail.
    policy = {
      decision: roleWriteCapable ? "allow" : "block",
      reason: roleWriteCapable
        ? `${input.resourceKind} promotion is gated by seat role; ${input.actorRole} is write-capable.`
        : `${input.resourceKind} promotion requires an editor-or-higher seat role.`,
      bundleId: bundle.id,
      bundleVersion: bundle.version,
      executeAllowed: roleWriteCapable,
      matchedPolicyIds: [],
      slicedPolicyIds: [],
      evaluationMs: 0
    };
  }

  if (!roleWriteCapable || policy.decision === "block") {
    return {
      decision: "block",
      reason: !roleWriteCapable
        ? `Promotion requires an editor-or-higher seat role; got ${input.actorRole ?? "no role"}.`
        : policy.reason,
      requiresApproval: false,
      policy
    };
  }

  const adminCapable = input.actorRole ? adminCapableRoles.includes(input.actorRole) : false;

  // ---------------------------------------------------------------------------
  // Demotion-safety gate (audience NARROWING) — design §C3 / O6.
  // Today's footgun: any editor/admin/owner can collapse a workspace-shared resource down to
  // seat-private in one mark with NO approval and NO notification, while every outstanding
  // cross-workspace grant keeps reading it at full fidelity for up to 30 days. Gate the two
  // destructive demotion shapes; everything else (a broadening, or an owner/admin pulling back
  // their own un-shared resource) still falls through to the unconditional allow below.
  // ---------------------------------------------------------------------------
  const narrowing = audienceIsNarrower(input.toAudience, input.fromAudience);
  const liveGrantIds = input.liveCrossWorkspaceGrantIds ?? [];
  if (narrowing) {
    // Shape (b): demoting a resource that still has LIVE cross-workspace share grants. Those
    // grants survive the demotion (we never silently void a human's share act) so the owner who
    // "pulled it back" did NOT — surface the surviving grants and route to approval so the
    // narrowing is an explicit keep-or-revoke decision, not a silent paper wall.
    const hasLiveGrants = liveGrantIds.length > 0;
    // Shape (a): a NON-admin demoting a SHARED (project/workspace-shared) resource. seat_owner_id
    // is NULL on shared bindings, so the authority anchor is the created_by provenance column.
    // Safe default (design §C3): route ALL non-admin shared-demotions to needs_approval,
    // regardless of recoverable creator identity — symmetric with the broaden-to-workspace gate.
    const demotingSharedAsNonAdmin = !adminCapable && audienceIsShared(input.fromAudience);
    const creatorMismatch =
      demotingSharedAsNonAdmin &&
      Boolean(input.currentCreatedBy) &&
      input.currentCreatedBy !== input.actorId;

    if ((hasLiveGrants || demotingSharedAsNonAdmin) && !input.approvalPresent) {
      const reasonParts: string[] = [];
      if (demotingSharedAsNonAdmin) {
        reasonParts.push(
          creatorMismatch
            ? `Demoting a ${input.fromAudience} resource created by another seat requires approval (non-admin seat).`
            : `Demoting a ${input.fromAudience} resource by a non-admin seat requires approval.`
        );
      }
      if (hasLiveGrants) {
        reasonParts.push(
          `Demoting a resource with ${liveGrantIds.length} live cross-workspace share grant(s) requires approval; the grant(s) keep reading it until revoked or expired.`
        );
      }
      return {
        decision: "needs_approval",
        reason: reasonParts.join(" "),
        requiresApproval: true,
        policy,
        survivingGrantIds: liveGrantIds,
        affectedAudienceLostAccess: input.fromAudience
      };
    }

    // An allowed demotion (admin/owner, or with a satisfying approval) still discloses which
    // grants survive and which audience just lost access — audit-only, no active notification.
    return {
      decision: "allow",
      reason: `Demotion ${input.fromAudience} → ${input.toAudience} is permitted.`,
      requiresApproval: false,
      policy,
      survivingGrantIds: liveGrantIds,
      affectedAudienceLostAccess: input.fromAudience
    };
  }

  // Broadening to the whole workspace by a non-admin seat needs human approval.
  const broadeningToWorkspace = input.toAudience === "workspace-shared" && audienceIsBroader(input.toAudience, input.fromAudience);
  if (broadeningToWorkspace && !adminCapable && !input.approvalPresent) {
    return {
      decision: "needs_approval",
      reason: "Promoting a resource to workspace-shared by a non-admin seat requires approval.",
      requiresApproval: true,
      policy
    };
  }

  return {
    decision: "allow",
    reason: `Promotion ${input.fromAudience} → ${input.toAudience} is permitted.`,
    requiresApproval: false,
    policy
  };
}
