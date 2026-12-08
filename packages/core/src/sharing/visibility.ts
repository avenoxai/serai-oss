import { resolveActorAccess } from "../access.js";
import { resolveWorkspaceMembership } from "../actors.js";
import { audienceExceedsCeiling, permissionCovers, resolveResourceMarking } from "./audience.js";
import type {
  HubDataset,
  ReceiptVisibilityTier,
  ResourceMarking,
  ResourceScope,
  ResourceShareGrant,
  SeatRole,
  ShareableResourceKind,
  SharePermission,
  ToolCallReceipt,
  UUID
} from "../types.js";

export function isShareGrantActive(grant: ResourceShareGrant, now: Date = new Date()): boolean {
  if (grant.status !== "active") return false;
  if (grant.revokedAt) return false;
  return Date.parse(grant.expiresAt) > now.getTime();
}

export interface ResourceViewer {
  workspaceId: UUID;
  projectId?: UUID;
  ownerId?: UUID;
  role?: SeatRole;
  crewIds?: UUID[];
  adminOptIn?: boolean;
}

function viewerIsPrivileged(viewer: ResourceViewer): boolean {
  return viewer.role === "owner" || viewer.role === "admin" || viewer.adminOptIn === true;
}

function privilegedFallbackAllowed(marking: ResourceMarking, viewer: ResourceViewer): boolean {
  return viewer.role === "owner" || !marking.maxAudience || marking.maxAudience === "workspace-shared";
}

function grantCoversViewer(grant: ResourceShareGrant, viewer: ResourceViewer): boolean {
  if (grant.granteeWorkspaceId !== viewer.workspaceId) return false;
  if (grant.granteeOwnerId && grant.granteeOwnerId !== viewer.ownerId) return false;
  return true;
}

function viewerOwnsSeatResource(marking: ResourceMarking, viewer: ResourceViewer): boolean {
  return Boolean(
    marking.seatOwnerId &&
    viewer.ownerId &&
    marking.seatOwnerId === viewer.ownerId &&
    viewer.workspaceId === marking.workspaceId &&
    viewer.role
  );
}

function activeGrantForViewer(
  grants: ResourceShareGrant[],
  marking: ResourceMarking,
  viewer: ResourceViewer,
  required: SharePermission,
  now: Date
): ResourceShareGrant | undefined {
  return grants.find(
    (grant) =>
      grant.workspaceId === marking.workspaceId &&
      grant.resourceKind === marking.resourceKind &&
      grant.resourceId === marking.resourceId &&
      isShareGrantActive(grant, now) &&
      grantCoversViewer(grant, viewer) &&
      permissionCovers(grant.permission, required)
  );
}

export interface CanReadResourceInput {
  marking: ResourceMarking;
  viewer: ResourceViewer;
  grants?: ResourceShareGrant[];
  requiredPermission?: SharePermission;
  now?: Date;
}

export function canReadResource(input: CanReadResourceInput): boolean {
  const now = input.now ?? new Date();
  const required = input.requiredPermission ?? "read";
  const { marking, viewer } = input;
  const grants = input.grants ?? [];

  // 1) Explicit grant overlay works intra- and cross-org.
  if (!marking.maxAudience && activeGrantForViewer(grants, marking, viewer, required, now)) return true;

  // 2) The owning seat always reads its own seat-scoped resource at full fidelity.
  if (viewerOwnsSeatResource(marking, viewer)) {
    return true;
  }

  // 3) Same-workspace audience semantics. raw-io of a shared (non-owned) resource
  //    always needs an explicit grant.
  if (viewer.workspaceId === marking.workspaceId) {
    // Audience-based access is membership-derived. A matching workspace/project id alone is not
    // authentication; roleless viewers may still use the explicit grant overlay handled above.
    if (!viewer.role) return false;
    if (required === "raw-io") return false;
    switch (marking.audience) {
      case "workspace-shared":
        return !audienceExceedsCeiling("workspace-shared", marking.maxAudience);
      case "project-shared":
        if (viewer.projectId && marking.projectId && viewer.projectId === marking.projectId) return true;
        return privilegedFallbackAllowed(marking, viewer) && viewerIsPrivileged(viewer);
      case "seat-crew":
        if (marking.crewId && viewer.crewIds?.includes(marking.crewId)) return true;
        return privilegedFallbackAllowed(marking, viewer) && viewerIsPrivileged(viewer);
      case "seat-private":
        return privilegedFallbackAllowed(marking, viewer) && viewerIsPrivileged(viewer);
    }
  }

  // 4) Cross-workspace without a grant.
  return false;
}

export interface CanMutateResourceInput {
  marking: ResourceMarking;
  viewer: ResourceViewer;
  grants?: ResourceShareGrant[];
  now?: Date;
}

export function canMutateResource(input: CanMutateResourceInput): boolean {
  const now = input.now ?? new Date();
  const { marking, viewer } = input;
  const grants = input.grants ?? [];

  if (!marking.maxAudience && activeGrantForViewer(grants, marking, viewer, "write", now)) return true;

  if (viewerOwnsSeatResource(marking, viewer)) {
    return true;
  }

  return viewer.workspaceId === marking.workspaceId && privilegedFallbackAllowed(marking, viewer) && viewerIsPrivileged(viewer);
}

export interface AudienceReadableResource {
  id: UUID;
  workspaceId: UUID;
  scope: ResourceScope;
  projectId?: UUID;
  // Creation instant, compared against a truncated marking horizon: a resource created after it
  // is provably unmarked when no marking is loaded. Omitted => never provable past a horizon.
  createdAt?: string;
}

export interface IsAudienceReadableInput {
  // Pass the dataset itself: `resourceMarkingHorizons` is what lets an absent marking fail
  // closed instead of widening to the scope audience.
  dataset: Pick<HubDataset, "resourceMarkings" | "resourceShareGrants" | "resourceMarkingHorizons">;
  viewer: ResourceViewer;
  resource: AudienceReadableResource;
  resourceKind: ShareableResourceKind;
  resourceId?: UUID;
  requiredPermission?: SharePermission;
  now?: Date;
}

export function isAudienceReadable(input: IsAudienceReadableInput): boolean {
  return canReadResource({
    marking: resolveResourceMarking(
      input.dataset,
      input.resource,
      input.resourceKind,
      input.resourceId ?? input.resource.id
    ),
    viewer: input.viewer,
    grants: input.dataset.resourceShareGrants,
    requiredPermission: input.requiredPermission,
    now: input.now
  });
}

export function isAudienceMutable(input: IsAudienceReadableInput): boolean {
  return canMutateResource({
    marking: resolveResourceMarking(
      input.dataset,
      input.resource,
      input.resourceKind,
      input.resourceId ?? input.resource.id
    ),
    viewer: input.viewer,
    grants: input.dataset.resourceShareGrants,
    now: input.now
  });
}

// Resolve a viewer from an actor: owner (seat), role, and crew memberships.
export function resolveResourceViewer(
  dataset: HubDataset,
  workspaceId: UUID,
  actorId?: UUID,
  options?: { projectId?: UUID; adminOptIn?: boolean }
): ResourceViewer {
  const access = resolveActorAccess(dataset, workspaceId, actorId);
  const crewIds = access.userId
    ? dataset.resourceCrewMembers
        .filter((member) => member.workspaceId === workspaceId && member.ownerId === access.userId)
        .map((member) => member.crewId)
    : [];
  return {
    workspaceId,
    projectId: options?.projectId,
    ownerId: access.userId,
    role: access.role,
    crewIds,
    adminOptIn: options?.adminOptIn
  };
}

// Resolve a viewer directly from an OWNER (user) id, rather than from an actorId. Used by
// session-authenticated web requests where identity comes from the verified Supabase
// session (auth.getUser().id IS the owner/user id), never from a client-supplied actorId.
// Mirrors resolveResourceViewer's role + crew resolution but is keyed on the user, so a
// logged-in human with no agent seat still resolves to their workspace role.
export function resolveResourceViewerByOwner(
  dataset: HubDataset,
  workspaceId: UUID,
  ownerId?: UUID,
  options?: { projectId?: UUID; adminOptIn?: boolean }
): ResourceViewer {
  const { role } = resolveWorkspaceMembership(dataset, workspaceId, ownerId);
  const crewIds = ownerId && role
    ? dataset.resourceCrewMembers
        .filter((member) => member.workspaceId === workspaceId && member.ownerId === ownerId)
        .map((member) => member.crewId)
    : [];
  return {
    workspaceId,
    projectId: options?.projectId,
    ownerId,
    role,
    crewIds,
    adminOptIn: options?.adminOptIn
  };
}

// ---------------------------------------------------------------------------
// Receipt visibility tiers: envelope / summary / raw-io.
// ---------------------------------------------------------------------------

export interface ReceiptVisibilityInput {
  marking: ResourceMarking;
  viewer: ResourceViewer;
  grants?: ResourceShareGrant[];
  now?: Date;
}

export function receiptVisibilityTier(input: ReceiptVisibilityInput): ReceiptVisibilityTier {
  const now = input.now ?? new Date();
  const { marking, viewer } = input;
  const grants = input.grants ?? [];

  if (viewerOwnsSeatResource(marking, viewer)) return "raw-io";
  if (!marking.maxAudience && activeGrantForViewer(grants, marking, viewer, "raw-io", now)) return "raw-io";
  if (canReadResource({ marking, viewer, grants, requiredPermission: "read", now })) return "summary";
  return "envelope";
}

export function redactReceiptForTier(receipt: ToolCallReceipt, tier: ReceiptVisibilityTier): Partial<ToolCallReceipt> {
  const envelope: Partial<ToolCallReceipt> = {
    id: receipt.id,
    workspaceId: receipt.workspaceId,
    projectId: receipt.projectId,
    toolName: receipt.toolName,
    riskLevel: receipt.riskLevel,
    status: receipt.status,
    sequence: receipt.sequence,
    startedAt: receipt.startedAt,
    completedAt: receipt.completedAt,
    receiptHash: receipt.receiptHash,
    previousReceiptHash: receipt.previousReceiptHash
  };
  if (tier === "envelope") return envelope;
  if (tier === "summary") {
    return {
      ...envelope,
      actorId: receipt.actorId,
      sessionId: receipt.sessionId,
      approvalId: receipt.approvalId,
      idempotencyKey: receipt.idempotencyKey,
      requestHash: receipt.requestHash,
      inputHash: receipt.inputHash,
      outputHash: receipt.outputHash,
      // P1.A4: safeSummary is exactly summary-grade substance — already secret-scrubbed
      // and bounded at write time. Envelope tier still strips it (allowlist above).
      safeSummary: receipt.safeSummary
    };
  }
  return { ...receipt };
}
