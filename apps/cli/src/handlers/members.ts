import {
  listWorkspaceMembers,
  type HubStore,
  type UUID
} from "@serai/core";
import { assertSeatRole } from "../cli-validators.js";

export interface MembersCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  resolveInvitedBy: () => string;
}

export function handleMembersCommand(input: MembersCommandInput): unknown {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId, resolveInvitedBy } = input;

  if (command === "seats" || command === "members") {
    return {
      members: listWorkspaceMembers(runtimeStore.snapshot(), workspaceId)
    };
  }

  if (command === "invite-member") {
    return runtimeStore.inviteWorkspaceMember({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      projectId,
      actorId,
      role: assertSeatRole(String(flags.role ?? "viewer")),
      invitedBy: resolveInvitedBy(),
      userId: flags.userId ? String(flags.userId) : undefined,
      inviteEmail: flags.email ? String(flags.email) : undefined
    });
  }

  if (command === "activate-member") {
    if (!flags.memberId) throw new Error("activate-member requires --memberId.");
    if (!flags.userId) throw new Error("activate-member requires --userId.");
    return runtimeStore.activateWorkspaceMember({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      projectId,
      actorId,
      memberId: String(flags.memberId),
      userId: String(flags.userId)
    });
  }

  if (command === "change-role") {
    if (!flags.memberId) throw new Error("change-role requires --memberId.");
    return runtimeStore.changeWorkspaceMemberRole({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      projectId,
      actorId,
      memberId: String(flags.memberId),
      role: assertSeatRole(String(flags.role ?? "viewer"))
    });
  }

  if (command === "disable-member") {
    if (!flags.memberId) throw new Error("disable-member requires --memberId.");
    return runtimeStore.disableWorkspaceMember({
      workspaceId,
      projectId,
      actorId,
      memberId: String(flags.memberId),
      reason: flags.reason ? String(flags.reason) : undefined
    });
  }

  throw new Error(`Unsupported members command: ${command}`);
}
