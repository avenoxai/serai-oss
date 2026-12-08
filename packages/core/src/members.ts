import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "./access.js";
import { createReceipt, sha256 } from "./receipt.js";
import type {
  HubDataset,
  MemberStatus,
  SeatRole,
  ToolCallReceipt,
  UUID,
  WorkspaceMember
} from "./types.js";

export const seatRoles: SeatRole[] = ["owner", "admin", "editor", "operator", "viewer"];
export const memberStatuses: MemberStatus[] = ["invited", "active", "disabled"];

function requireMemberAdmin(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  actorId: UUID;
  action: string;
}): ReturnType<typeof resolveActorAccess> {
  const access = resolveActorAccess(input.dataset, input.workspaceId, input.actorId);
  if (!access.permissions.includes("admin")) {
    throw new Error(`${input.action} requires an admin-capable agent identity.`);
  }
  return access;
}

function normalizeInviteEmail(email?: string): string | undefined {
  const trimmed = email?.trim().toLowerCase();
  return trimmed ? trimmed : undefined;
}

function scopedMembers(dataset: HubDataset, workspaceId: UUID): WorkspaceMember[] {
  return dataset.members.filter((member) => member.workspaceId === workspaceId);
}

function findMember(dataset: HubDataset, workspaceId: UUID, memberId: UUID): WorkspaceMember {
  const member = dataset.members.find((item) => item.workspaceId === workspaceId && item.id === memberId);
  if (!member) throw new Error(`Unknown workspace member: ${memberId}`);
  return member;
}

function assertAssignableRole(role: SeatRole, action: string): void {
  if (role === "owner") {
    throw new Error(`${action} cannot assign the owner role. Workspace ownership is controlled by workspaces.ownerId.`);
  }
}

function createMemberReceipt(input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  toolName: string;
  member: WorkspaceMember;
  request: Record<string, unknown>;
}): ToolCallReceipt {
  return createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: input.toolName,
    riskLevel: "write",
    status: "planned",
    outputHash: sha256(input.member),
    input: input.request
  });
}

export function listWorkspaceMembers(dataset: HubDataset, workspaceId: UUID): WorkspaceMember[] {
  return scopedMembers(dataset, workspaceId).sort((left, right) => {
    const leftTime = Date.parse(left.updatedAt ?? left.createdAt);
    const rightTime = Date.parse(right.updatedAt ?? right.createdAt);
    return rightTime - leftTime;
  });
}

export function inviteWorkspaceMember(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  role: SeatRole;
  invitedBy: UUID;
  userId?: UUID;
  inviteEmail?: string;
  seatTemplateKey?: string;
  seatTemplateId?: UUID;
}): { member: WorkspaceMember; receipt: ToolCallReceipt } {
  const access = requireMemberAdmin({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    action: "Inviting workspace members"
  });
  if (!access.userId || input.invitedBy !== access.userId) {
    throw new Error("Inviting workspace members requires invitedBy to match the authenticated actor owner.");
  }
  assertAssignableRole(input.role, "Inviting workspace members");

  const inviteEmail = normalizeInviteEmail(input.inviteEmail);
  if (!input.userId && !inviteEmail) {
    throw new Error("Inviting workspace members requires userId or inviteEmail.");
  }

  const existingUser = input.userId
    ? scopedMembers(input.dataset, input.workspaceId).find((member) => member.userId === input.userId && member.status !== "disabled")
    : undefined;
  if (existingUser) {
    throw new Error(`Workspace member already exists for user: ${input.userId}`);
  }

  const existingInvite = inviteEmail
    ? scopedMembers(input.dataset, input.workspaceId).find(
        (member) => normalizeInviteEmail(member.inviteEmail) === inviteEmail && member.status === "invited"
      )
    : undefined;
  if (existingInvite) {
    throw new Error(`Workspace invite already exists for email: ${inviteEmail}`);
  }

  const now = new Date().toISOString();
  const member: WorkspaceMember = {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    userId: input.userId,
    inviteEmail,
    role: input.role,
    status: "invited",
    invitedBy: input.invitedBy,
    seatTemplateKey: input.seatTemplateKey,
    seatTemplateId: input.seatTemplateId,
    createdAt: now,
    updatedAt: now
  };

  const receipt = createMemberReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_invite_member",
    member,
    request: {
      userId: input.userId,
      inviteEmail,
      role: input.role,
      invitedBy: input.invitedBy,
      seatTemplateKey: input.seatTemplateKey,
      seatTemplateId: input.seatTemplateId
    }
  });

  return { member, receipt };
}

export function activateWorkspaceMember(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  memberId: UUID;
  userId: UUID;
}): { member: WorkspaceMember; receipt: ToolCallReceipt } {
  requireMemberAdmin({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    action: "Activating workspace members"
  });

  const existing = findMember(input.dataset, input.workspaceId, input.memberId);
  const duplicate = scopedMembers(input.dataset, input.workspaceId).find(
    (member) => member.id !== existing.id && member.userId === input.userId && member.status !== "disabled"
  );
  if (duplicate) {
    throw new Error(`Another workspace member already uses userId: ${input.userId}`);
  }

  const member: WorkspaceMember = {
    ...existing,
    userId: input.userId,
    status: "active",
    updatedAt: new Date().toISOString()
  };

  const receipt = createMemberReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_activate_member",
    member,
    request: {
      memberId: input.memberId,
      userId: input.userId
    }
  });

  return { member, receipt };
}

export function changeWorkspaceMemberRole(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  memberId: UUID;
  role: SeatRole;
}): { member: WorkspaceMember; receipt: ToolCallReceipt } {
  requireMemberAdmin({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    action: "Changing workspace member roles"
  });
  assertAssignableRole(input.role, "Changing workspace member roles");

  const existing = findMember(input.dataset, input.workspaceId, input.memberId);
  const workspace = input.dataset.workspaces.find((item) => item.id === input.workspaceId);
  if (existing.userId && workspace?.ownerId === existing.userId) {
    throw new Error("Changing workspace member roles cannot alter the workspace owner seat.");
  }

  const member: WorkspaceMember = {
    ...existing,
    role: input.role,
    updatedAt: new Date().toISOString()
  };

  const receipt = createMemberReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_change_member_role",
    member,
    request: {
      memberId: input.memberId,
      role: input.role
    }
  });

  return { member, receipt };
}

export function disableWorkspaceMember(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  memberId: UUID;
  reason?: string;
}): { member: WorkspaceMember; receipt: ToolCallReceipt } {
  requireMemberAdmin({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    action: "Disabling workspace members"
  });

  const existing = findMember(input.dataset, input.workspaceId, input.memberId);
  const workspace = input.dataset.workspaces.find((item) => item.id === input.workspaceId);
  if (existing.userId && workspace?.ownerId === existing.userId) {
    throw new Error("Disabling workspace members cannot disable the workspace owner seat.");
  }

  const now = new Date().toISOString();
  const member: WorkspaceMember = {
    ...existing,
    status: "disabled",
    disabledAt: now,
    updatedAt: now
  };

  const receipt = createMemberReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_disable_member",
    member,
    request: {
      memberId: input.memberId,
      reason: input.reason
    }
  });

  return { member, receipt };
}
