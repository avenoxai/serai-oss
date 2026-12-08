import { afterEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { handleMembersCommand } from "../src/handlers/members.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const OWNER = "user_avenox";
const NOW = "2026-07-05T02:50:00.000Z";

function freshStore(): InMemoryHubStore {
  return new InMemoryHubStore(createDemoDataset());
}

function run(store: InMemoryHubStore, command: string, flags: Record<string, unknown> = {}) {
  return handleMembersCommand({
    command,
    flags,
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    resolveInvitedBy: () => OWNER
  });
}

describe("handleMembersCommand", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("invites, activates, changes role, disables, and lists a workspace member", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const store = freshStore();

    const invite = run(store, "invite-member", {
      email: "CLI-MEMBER@Example.Invalid",
      role: "operator"
    }) as {
      member: { id: string; inviteEmail?: string; role: string; status: string; invitedBy?: string; createdAt?: string };
      receipt: { toolName: string };
    };
    expect(invite.member).toMatchObject({
      inviteEmail: "cli-member@example.invalid",
      role: "operator",
      status: "invited",
      invitedBy: OWNER,
      createdAt: NOW
    });
    expect(invite.receipt.toolName).toBe("hub_invite_member");

    const activated = run(store, "activate-member", {
      memberId: invite.member.id,
      userId: "user_cli_member"
    }) as { member: { userId?: string; status: string }; receipt: { toolName: string } };
    expect(activated.member).toMatchObject({
      userId: "user_cli_member",
      status: "active"
    });
    expect(activated.receipt.toolName).toBe("hub_activate_member");

    const changed = run(store, "change-role", {
      memberId: invite.member.id,
      role: "editor"
    }) as { member: { role: string }; receipt: { toolName: string } };
    expect(changed.member.role).toBe("editor");
    expect(changed.receipt.toolName).toBe("hub_change_member_role");

    const disabled = run(store, "disable-member", {
      memberId: invite.member.id,
      reason: "focused handler test cleanup"
    }) as { member: { status: string; disabledAt?: string }; receipt: { toolName: string } };
    expect(disabled.member.status).toBe("disabled");
    expect(disabled.member.disabledAt).toBe(NOW);
    expect(disabled.receipt.toolName).toBe("hub_disable_member");

    const listed = run(store, "members") as {
      members: Array<{ id: string; userId?: string; role: string; status: string }>;
    };
    expect(listed.members.find((member) => member.id === invite.member.id)).toMatchObject({
      userId: "user_cli_member",
      role: "editor",
      status: "disabled"
    });
  });

  it("returns an actionable error for an unknown member id", () => {
    const store = freshStore();

    expect(() => run(store, "change-role", {
      memberId: "member_missing",
      role: "viewer"
    })).toThrow(/Unknown workspace member: member_missing/);
  });
});
