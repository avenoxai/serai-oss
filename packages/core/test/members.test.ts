import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  activateWorkspaceMember,
  changeWorkspaceMemberRole,
  disableWorkspaceMember,
  inviteWorkspaceMember,
  listWorkspaceMembers,
  memberStatuses,
  seatRoles
} from "../src/members.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("member enums", () => {
  it("exposes supported seat roles and member statuses", () => {
    expect(seatRoles).toEqual(["owner", "admin", "editor", "operator", "viewer"]);
    expect(memberStatuses).toEqual(["invited", "active", "disabled"]);
  });
});

describe("workspace member lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-20T08:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("invites a pending member by email with an audit receipt", () => {
    const dataset = createDemoDataset();
    const { member, receipt } = inviteWorkspaceMember({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      role: "editor",
      invitedBy: "user_avenox",
      inviteEmail: "NEW-EDITOR@EXAMPLE.INVALID"
    });

    expect(member.id).toMatch(UUID_PATTERN);
    expect(member.status).toBe("invited");
    expect(member.userId).toBeUndefined();
    expect(member.inviteEmail).toBe("new-editor@example.invalid");
    expect(member.role).toBe("editor");
    expect(receipt.toolName).toBe("hub_invite_member");
    expect(receipt.status).toBe("planned");
    expect(receipt.riskLevel).toBe("write");
  });

  it("activates an invited member and binds the real user id", () => {
    const dataset = createDemoDataset();
    const { member } = inviteWorkspaceMember({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      role: "operator",
      invitedBy: "user_avenox",
      inviteEmail: "ops@example.invalid"
    });
    dataset.members.push(member);

    const activated = activateWorkspaceMember({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      memberId: member.id,
      userId: "user_ops"
    });

    expect(activated.member.status).toBe("active");
    expect(activated.member.userId).toBe("user_ops");
    expect(activated.member.updatedAt).toBe("2026-05-20T08:00:00.000Z");
    expect(activated.receipt.toolName).toBe("hub_activate_member");
  });

  it("changes a non-owner role with an audit receipt", () => {
    const dataset = createDemoDataset();
    const result = changeWorkspaceMemberRole({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      memberId: "member_ayse",
      role: "admin"
    });

    expect(result.member.role).toBe("admin");
    expect(result.receipt.toolName).toBe("hub_change_member_role");
  });

  it("disables a non-owner member without deleting the row", () => {
    const dataset = createDemoDataset();
    const result = disableWorkspaceMember({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      memberId: "member_ayse",
      reason: "offboarded"
    });

    expect(result.member.status).toBe("disabled");
    expect(result.member.disabledAt).toBe("2026-05-20T08:00:00.000Z");
    expect(result.receipt.toolName).toBe("hub_disable_member");
  });

  it("disables a pending email invite without requiring a bound user id", () => {
    const dataset = createDemoDataset();
    const { member } = inviteWorkspaceMember({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      role: "viewer",
      invitedBy: "user_avenox",
      inviteEmail: "pending@example.invalid"
    });
    dataset.members.push(member);

    const result = disableWorkspaceMember({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      memberId: member.id,
      reason: "invite revoked"
    });

    expect(result.member.status).toBe("disabled");
    expect(result.member.userId).toBeUndefined();
    expect(result.member.inviteEmail).toBe("pending@example.invalid");
  });

  it("lists newest-updated members first", () => {
    const dataset = createDemoDataset();
    dataset.members.find((member) => member.id === "member_observer")!.updatedAt = "2026-05-20T08:10:00.000Z";
    const members = listWorkspaceMembers(dataset, "ws_demo");
    expect(members[0]?.id).toBe("member_observer");
  });

  it("blocks duplicate pending email invites", () => {
    const dataset = createDemoDataset();
    const first = inviteWorkspaceMember({
      dataset,
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      role: "viewer",
      invitedBy: "user_avenox",
      inviteEmail: "dupe@example.invalid"
    });
    dataset.members.push(first.member);

    expect(() =>
      inviteWorkspaceMember({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        role: "viewer",
        invitedBy: "user_avenox",
        inviteEmail: "DUPE@example.invalid"
      })
    ).toThrow(/already exists for email/);
  });

  it("blocks read-only actors from lifecycle writes", () => {
    const dataset = createDemoDataset();
    expect(() =>
      inviteWorkspaceMember({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_readonly",
        role: "viewer",
        invitedBy: "user_reader",
        inviteEmail: "blocked@example.invalid"
      })
    ).toThrow(/requires an admin-capable agent identity/);
  });

  it("rejects forged invite attribution that does not match the actor owner", () => {
    const dataset = createDemoDataset();
    expect(() =>
      inviteWorkspaceMember({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        role: "viewer",
        invitedBy: "user_reader",
        inviteEmail: "spoofed@example.invalid"
      })
    ).toThrow(/invitedBy to match the authenticated actor owner/);
  });

  it("protects the workspace owner seat from role change and disable operations", () => {
    const dataset = createDemoDataset();

    expect(() =>
      changeWorkspaceMemberRole({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        memberId: "member_owner",
        role: "admin"
      })
    ).toThrow(/owner seat/);

    expect(() =>
      disableWorkspaceMember({
        dataset,
        workspaceId: "ws_demo",
        actorId: "agent_codex",
        memberId: "member_owner"
      })
    ).toThrow(/owner seat/);
  });
});
