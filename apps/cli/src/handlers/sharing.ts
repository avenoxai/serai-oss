import { type HubStore, type UUID, type ShareableResourceKind } from "@serai/core";
import { assertAudience, assertSharePermission } from "../cli-validators.js";

export interface SharingCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
}

export function handleSharingCommand(input: SharingCommandInput): unknown {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId } = input;

  if (command === "promote-resource") {
    if (!flags.resourceKind || !flags.resourceId || !flags.toAudience) {
      throw new Error("promote-resource requires --resourceKind, --resourceId, and --toAudience.");
    }
    return runtimeStore.promoteResource({
      workspaceId,
      projectId,
      actorId,
      resourceKind: String(flags.resourceKind) as ShareableResourceKind,
      resourceId: String(flags.resourceId),
      toAudience: assertAudience(String(flags.toAudience)),
      crewId: flags.crewId ? String(flags.crewId) : undefined,
      reason: flags.subject ? String(flags.subject) : undefined,
      approvalId: flags.approvalId ? String(flags.approvalId) : undefined
    });
  }

  if (command === "approve-promotion") {
    if (!flags.promotionId) throw new Error("approve-promotion requires --promotionId.");
    return runtimeStore.approveResourcePromotion({
      workspaceId,
      actorId,
      promotionId: String(flags.promotionId),
      approvalId: flags.approvalId ? String(flags.approvalId) : undefined,
      reason: flags.subject ? String(flags.subject) : undefined
    });
  }

  if (command === "grant-share") {
    if (!flags.resourceKind || !flags.resourceId || !flags.granteeWorkspace) {
      throw new Error("grant-share requires --resourceKind, --resourceId, and --granteeWorkspace.");
    }
    if (flags.ttlMinutes !== undefined && (!Number.isFinite(Number(flags.ttlMinutes)) || Number(flags.ttlMinutes) <= 0)) {
      throw new Error("grant-share --ttlMinutes must be a positive, finite number of minutes.");
    }
    return runtimeStore.grantResourceShare({
      workspaceId,
      projectId,
      actorId,
      resourceKind: String(flags.resourceKind) as ShareableResourceKind,
      resourceId: String(flags.resourceId),
      granteeWorkspaceId: String(flags.granteeWorkspace),
      granteeOwnerId: flags.granteeOwner ? String(flags.granteeOwner) : undefined,
      permission: assertSharePermission(String(flags.permission ?? "read")),
      ttlMs: flags.ttlMinutes ? Number(flags.ttlMinutes) * 60 * 1000 : undefined
    });
  }

  if (command === "revoke-share") {
    const grantId = flags.grantId ? String(flags.grantId) : flags.resourceId ? String(flags.resourceId) : undefined;
    if (!grantId) throw new Error("revoke-share requires --grantId.");
    return runtimeStore.revokeResourceShare({
      workspaceId,
      actorId,
      grantId,
      reason: flags.subject ? String(flags.subject) : undefined
    });
  }

  throw new Error(`Unsupported sharing command: ${command}`);
}
