import { hasSeatPermission, permissionsForSeatRole } from "./policy.js";
import { effectiveSeatPolicy } from "./seat-templates.js";
import { resolveWorkspaceMembership } from "./actors.js";
import type { HubActor, HubDataset, PermissionLevel, ResourcePermission, SeatRole, UUID } from "./types.js";

const governancePrivilegedRoles: readonly SeatRole[] = ["owner", "admin"];

export interface ActorAccessSummary {
  actor?: HubActor;
  userId?: UUID;
  role?: SeatRole;
  permissions: PermissionLevel[];
  canRegisterMcp: boolean;
  canEnableConnectors: boolean;
  canAddSkills: boolean;
  resourcePermission?: ResourcePermission;
  note: string;
}

export interface ActorAccessResourceInput {
  resourceType: string;
  resourceId: UUID;
  projectId?: UUID;
}

const permissionRank: Record<PermissionLevel, number> = {
  read: 10,
  write: 20,
  admin: 30
};

function permissionsForResourcePermission(permission?: PermissionLevel): PermissionLevel[] {
  if (!permission) return [];
  return (["read", "write", "admin"] as const).filter((candidate) => permissionRank[candidate] <= permissionRank[permission]);
}

function strongestResourcePermission(
  dataset: HubDataset,
  workspaceId: UUID,
  userId: UUID | undefined,
  resource?: ActorAccessResourceInput
): ResourcePermission | undefined {
  if (!userId || !resource) return undefined;
  return dataset.resourcePermissions
    .filter((permission) => permission.workspaceId === workspaceId)
    .filter((permission) => permission.userId === userId)
    .filter((permission) => permission.resourceType === resource.resourceType && permission.resourceId === resource.resourceId)
    .filter((permission) => !permission.projectId || permission.projectId === resource.projectId)
    .sort((left, right) => permissionRank[right.permission] - permissionRank[left.permission])[0];
}

export function resolveActorAccess(
  dataset: HubDataset,
  workspaceId: UUID,
  actorId?: UUID,
  resource?: ActorAccessResourceInput
): ActorAccessSummary {
  const actor = actorId ? dataset.actors.find((item) => item.workspaceId === workspaceId && item.id === actorId) : undefined;
  const userId = actor?.ownerId;
  const { role, member, isOwner } = resolveWorkspaceMembership(dataset, workspaceId, userId);
  const rolePermissions = permissionsForSeatRole(role);
  const resourcePermission = role ? strongestResourcePermission(dataset, workspaceId, userId, resource) : undefined;
  const permissions = Array.from(
    new Set<PermissionLevel>([
      ...rolePermissions,
      ...permissionsForResourcePermission(resourcePermission?.permission)
    ])
  ).sort((left, right) => permissionRank[left] - permissionRank[right]);
  // The position a seat was onboarded under can only tighten what its role implies, and only for a
  // role the member row itself grants: workspace ownership comes from `workspaces.ownerId`, is never
  // assignable through a position, and so is never narrowed by one. A seat without a position keeps
  // the role defaults as they are. These three flags are what the context frame REPORTS to the
  // agent; the write gates themselves decide on `permissions`.
  const capabilities = member?.seatTemplateKey && !isOwner
    ? effectiveSeatPolicy(dataset, workspaceId, member).capabilities
    : undefined;

  return {
    actor,
    userId,
    role,
    permissions,
    canRegisterMcp: Boolean(role && hasSeatPermission(role, "admin") && (capabilities?.canRegisterMcp ?? true)),
    canEnableConnectors: Boolean(role && hasSeatPermission(role, "admin") && (capabilities?.canEnableConnectors ?? true)),
    canAddSkills: Boolean(role && hasSeatPermission(role, "write") && (capabilities?.canAddSkills ?? true)),
    resourcePermission,
    note: role
      ? resourcePermission
        ? `Agent inherits ${role} permissions from its owning workspace member and ${resourcePermission.permission} access to ${resourcePermission.resourceType}:${resourcePermission.resourceId}.`
        : `Agent inherits ${role} permissions from its owning workspace member.`
      : resourcePermission
        ? `Agent has no active workspace role but has ${resourcePermission.permission} access to ${resourcePermission.resourceType}:${resourcePermission.resourceId}.`
        : "Agent has no active workspace member mapping; self-service writes are blocked."
  };
}

export function canActorAccess(
  dataset: HubDataset,
  workspaceId: UUID,
  actorId: UUID,
  permission: PermissionLevel,
  resource?: ActorAccessResourceInput
): boolean {
  const access = resolveActorAccess(dataset, workspaceId, actorId, resource);
  return access.permissions.includes(permission);
}

export function hasGovernancePrivilege(role?: SeatRole): boolean {
  return Boolean(role && governancePrivilegedRoles.includes(role));
}
