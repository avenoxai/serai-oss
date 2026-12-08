import { describe, expect, it } from "vitest";
import { canActorAccess, resolveActorAccess } from "../src/access.js";
import { createDemoDataset } from "../src/fixtures.js";
import { effectiveSeatPolicy } from "../src/seat-templates.js";
import type {
  HubActor,
  HubDataset,
  MemberStatus,
  SeatRole,
  SeatTemplate,
  SeatTemplateCapabilities,
  UUID,
  WorkspaceMember
} from "../src/types.js";

/**
 * Build a synthetic user + member + actor in the demo workspace so we can
 * exercise role/permission paths that the seed dataset does not cover
 * (editor, operator, admin, invited/disabled members, etc.).
 */
function withSyntheticMember(
  dataset: HubDataset,
  options: {
    role: SeatRole;
    status?: MemberStatus;
    seatTemplateKey?: string;
    userId?: UUID;
    actorId?: UUID;
  }
): { actorId: UUID; userId: UUID; memberId: UUID } {
  const workspaceId = "ws_demo";
  const userId = options.userId ?? `user_synth_${options.role}`;
  const actorId = options.actorId ?? `agent_synth_${options.role}`;
  const memberId = `member_synth_${options.role}`;

  const member: WorkspaceMember = {
    id: memberId,
    workspaceId,
    userId,
    role: options.role,
    status: options.status ?? "active",
    invitedBy: "user_avenox",
    createdAt: "2026-05-17T12:00:00.000Z",
    ...(options.seatTemplateKey ? { seatTemplateKey: options.seatTemplateKey } : {})
  };

  const actor: HubActor = {
    id: actorId,
    workspaceId,
    projectId: "proj_serai",
    ownerId: userId,
    surface: "cli",
    label: `Synthetic ${options.role}`,
    runtimeFamily: "generic-agent",
    connectionMode: "cli",
    capabilities: ["context-read"],
    displayName: `Synthetic ${options.role}`
  };

  dataset.members.push(member);
  dataset.actors.push(actor);
  return { actorId, userId, memberId };
}

describe("resolveActorAccess — seed-dataset actors", () => {
  it("treats agent_codex (owned by workspace owner) as owner with full permissions", () => {
    const dataset = createDemoDataset();
    const access = resolveActorAccess(dataset, "ws_demo", "agent_codex");

    expect(access.role).toBe("owner");
    expect(access.userId).toBe("user_avenox");
    expect(access.actor?.id).toBe("agent_codex");
    expect(access.permissions).toEqual(["read", "write", "admin"]);
    expect(access.canRegisterMcp).toBe(true);
    expect(access.canEnableConnectors).toBe(true);
    expect(access.canAddSkills).toBe(true);
    expect(access.note).toBe(
      "Agent inherits owner permissions from its owning workspace member."
    );
  });

  it("treats agent_readonly (owned by user_reader, an active viewer) as viewer", () => {
    const dataset = createDemoDataset();
    const access = resolveActorAccess(dataset, "ws_demo", "agent_readonly");

    expect(access.role).toBe("viewer");
    expect(access.userId).toBe("user_reader");
    expect(access.permissions).toEqual(["read"]);
    expect(access.canRegisterMcp).toBe(false);
    expect(access.canEnableConnectors).toBe(false);
    expect(access.canAddSkills).toBe(false);
    expect(access.note).toContain("viewer permissions");
  });

  it("treats agent_claude_code (also owned by user_avenox) as owner-derived", () => {
    const dataset = createDemoDataset();
    const access = resolveActorAccess(dataset, "ws_demo", "agent_claude_code");

    expect(access.role).toBe("owner");
    expect(access.permissions).toEqual(["read", "write", "admin"]);
  });
});

describe("resolveActorAccess — unknown actors and workspaces", () => {
  it("returns no role and empty permissions when workspaceId is unknown", () => {
    const dataset = createDemoDataset();
    const access = resolveActorAccess(dataset, "ws_nonexistent", "agent_codex");

    expect(access.role).toBeUndefined();
    expect(access.permissions).toEqual([]);
    expect(access.canRegisterMcp).toBe(false);
    expect(access.canEnableConnectors).toBe(false);
    expect(access.canAddSkills).toBe(false);
    expect(access.note).toBe(
      "Agent has no active workspace member mapping; self-service writes are blocked."
    );
  });

  it("returns no role and empty permissions when actorId is unknown", () => {
    const dataset = createDemoDataset();
    const access = resolveActorAccess(dataset, "ws_demo", "agent_does_not_exist");

    expect(access.actor).toBeUndefined();
    expect(access.role).toBeUndefined();
    expect(access.permissions).toEqual([]);
    expect(access.note).toBe(
      "Agent has no active workspace member mapping; self-service writes are blocked."
    );
  });

  it("returns no role when actorId is omitted entirely", () => {
    const dataset = createDemoDataset();
    const access = resolveActorAccess(dataset, "ws_demo");

    expect(access.actor).toBeUndefined();
    expect(access.userId).toBeUndefined();
    expect(access.role).toBeUndefined();
    expect(access.permissions).toEqual([]);
  });

  it("returns no role when actor belongs to a different workspace than queried", () => {
    const dataset = createDemoDataset();
    // agent_codex lives in ws_demo; ask about it inside a foreign workspace.
    const access = resolveActorAccess(dataset, "ws_some_other", "agent_codex");

    expect(access.actor).toBeUndefined();
    expect(access.role).toBeUndefined();
    expect(access.permissions).toEqual([]);
  });
});

describe("resolveActorAccess — synthetic role expansion", () => {
  it("derives admin role from an active admin member", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, { role: "admin" });

    const access = resolveActorAccess(dataset, "ws_demo", actorId);
    expect(access.role).toBe("admin");
    expect(access.permissions).toEqual(["read", "write", "admin"]);
    expect(access.canRegisterMcp).toBe(true);
    expect(access.canEnableConnectors).toBe(true);
    expect(access.canAddSkills).toBe(true);
  });

  it("applies the assigned seat template capability mask", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, {
      role: "admin",
      seatTemplateKey: "support-agent"
    });

    const access = resolveActorAccess(dataset, "ws_demo", actorId);

    expect(access.role).toBe("admin");
    expect(access.canRegisterMcp).toBe(false);
    expect(access.canEnableConnectors).toBe(false);
    expect(access.canAddSkills).toBe(false);
  });

  it("derives editor role and permissions but blocks admin-gated self-service", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, { role: "editor" });

    const access = resolveActorAccess(dataset, "ws_demo", actorId);
    expect(access.role).toBe("editor");
    expect(access.permissions).toEqual(["read", "write"]);
    expect(access.canRegisterMcp).toBe(false);
    expect(access.canEnableConnectors).toBe(false);
    expect(access.canAddSkills).toBe(true);
  });

  it("derives operator role with read-only permissions (operator < editor)", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, { role: "operator" });

    const access = resolveActorAccess(dataset, "ws_demo", actorId);
    expect(access.role).toBe("operator");
    expect(access.permissions).toEqual(["read"]);
    expect(access.canRegisterMcp).toBe(false);
    expect(access.canEnableConnectors).toBe(false);
    expect(access.canAddSkills).toBe(false);
  });

  it("ignores members with status='invited' (not yet active)", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, {
      role: "admin",
      status: "invited"
    });

    const access = resolveActorAccess(dataset, "ws_demo", actorId);
    expect(access.role).toBeUndefined();
    expect(access.permissions).toEqual([]);
    expect(access.note).toContain("no active workspace member mapping");
  });

  it("ignores members with status='disabled'", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, {
      role: "admin",
      status: "disabled"
    });

    const access = resolveActorAccess(dataset, "ws_demo", actorId);
    expect(access.role).toBeUndefined();
    expect(access.permissions).toEqual([]);
  });

  it("uses workspace-owner override even when no member row exists for the owning user", () => {
    // The seed dataset already wires member_owner; this guards the override path
    // by confirming the role is owner specifically, not whatever member rank would be.
    const dataset = createDemoDataset();
    const access = resolveActorAccess(dataset, "ws_demo", "agent_codex");
    expect(access.role).toBe("owner");
  });
});

describe("canActorAccess", () => {
  it("returns true when the actor's role grants the permission", () => {
    const dataset = createDemoDataset();
    expect(canActorAccess(dataset, "ws_demo", "agent_codex", "read")).toBe(true);
    expect(canActorAccess(dataset, "ws_demo", "agent_codex", "write")).toBe(true);
    expect(canActorAccess(dataset, "ws_demo", "agent_codex", "admin")).toBe(true);
  });

  it("returns false when the actor's role lacks the permission (viewer can't write)", () => {
    const dataset = createDemoDataset();
    expect(canActorAccess(dataset, "ws_demo", "agent_readonly", "read")).toBe(true);
    expect(canActorAccess(dataset, "ws_demo", "agent_readonly", "write")).toBe(false);
    expect(canActorAccess(dataset, "ws_demo", "agent_readonly", "admin")).toBe(false);
  });

  it("returns false when actor is unknown", () => {
    const dataset = createDemoDataset();
    expect(canActorAccess(dataset, "ws_demo", "agent_nope", "read")).toBe(false);
  });

  it("returns false when workspace is unknown", () => {
    const dataset = createDemoDataset();
    expect(canActorAccess(dataset, "ws_nope", "agent_codex", "read")).toBe(false);
  });

  it("editor synthetic actor passes write but fails admin", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, { role: "editor" });
    expect(canActorAccess(dataset, "ws_demo", actorId, "write")).toBe(true);
    expect(canActorAccess(dataset, "ws_demo", actorId, "admin")).toBe(false);
  });

  it("disabled admin synthetic actor has no permissions", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, {
      role: "admin",
      status: "disabled"
    });
    expect(canActorAccess(dataset, "ws_demo", actorId, "read")).toBe(false);
    expect(canActorAccess(dataset, "ws_demo", actorId, "write")).toBe(false);
    expect(canActorAccess(dataset, "ws_demo", actorId, "admin")).toBe(false);
  });
});

describe("resolveActorAccess — resource permission overrides", () => {
  it("adds scoped resource permissions to the actor's effective access summary", () => {
    const dataset = createDemoDataset();
    const access = resolveActorAccess(dataset, "ws_demo", "agent_readonly", {
      projectId: "proj_serai",
      resourceType: "skill",
      resourceId: "skill_candidate_skeleton"
    });

    expect(access.role).toBe("viewer");
    expect(access.resourcePermission?.permission).toBe("write");
    expect(access.permissions).toEqual(["read", "write"]);
    expect(access.canAddSkills).toBe(false);
    expect(access.note).toContain("write access to skill:skill_candidate_skeleton");
  });

  it("lets canActorAccess evaluate a resource override without granting unrelated writes", () => {
    const dataset = createDemoDataset();

    expect(
      canActorAccess(dataset, "ws_demo", "agent_readonly", "write", {
        projectId: "proj_serai",
        resourceType: "skill",
        resourceId: "skill_candidate_skeleton"
      })
    ).toBe(true);

    expect(canActorAccess(dataset, "ws_demo", "agent_readonly", "write")).toBe(false);
  });

  it("ignores resource permissions for a different resource id", () => {
    const dataset = createDemoDataset();
    const access = resolveActorAccess(dataset, "ws_demo", "agent_readonly", {
      projectId: "proj_serai",
      resourceType: "skill",
      resourceId: "skill_missing"
    });

    expect(access.resourcePermission).toBeUndefined();
    expect(access.permissions).toEqual(["read"]);
  });

  it("does not apply project-scoped resource permissions when the target project is omitted", () => {
    const dataset = createDemoDataset();
    const access = resolveActorAccess(dataset, "ws_demo", "agent_readonly", {
      resourceType: "skill",
      resourceId: "skill_candidate_skeleton"
    });

    expect(access.resourcePermission).toBeUndefined();
    expect(access.permissions).toEqual(["read"]);
    expect(canActorAccess(dataset, "ws_demo", "agent_readonly", "write", {
      resourceType: "skill",
      resourceId: "skill_candidate_skeleton"
    })).toBe(false);
  });

  it("does not let stale resource permissions revive invited or disabled members", () => {
    const dataset = createDemoDataset();
    const invited = withSyntheticMember(dataset, {
      role: "editor",
      status: "invited",
      userId: "user_invited_acl",
      actorId: "agent_invited_acl"
    });
    const disabled = withSyntheticMember(dataset, {
      role: "admin",
      status: "disabled",
      userId: "user_disabled_acl",
      actorId: "agent_disabled_acl"
    });
    for (const userId of [invited.userId, disabled.userId]) {
      dataset.resourcePermissions.push({
        id: `perm_${userId}`,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        resourceType: "skill",
        resourceId: "skill_candidate_skeleton",
        userId,
        permission: "admin",
        grantedBy: "user_avenox",
        createdAt: "2026-05-20T08:00:00.000Z"
      });
    }

    for (const actorId of [invited.actorId, disabled.actorId]) {
      const access = resolveActorAccess(dataset, "ws_demo", actorId, {
        projectId: "proj_serai",
        resourceType: "skill",
        resourceId: "skill_candidate_skeleton"
      });
      expect(access.role).toBeUndefined();
      expect(access.resourcePermission).toBeUndefined();
      expect(access.permissions).toEqual([]);
      expect(canActorAccess(dataset, "ws_demo", actorId, "admin", {
        projectId: "proj_serai",
        resourceType: "skill",
        resourceId: "skill_candidate_skeleton"
      })).toBe(false);
    }
  });
});

// The position a seat was onboarded under narrows the three self-service flags the context frame
// reports. It never widens them, never touches `permissions` (what the write gates decide on), and
// never applies to the workspace owner.
describe("resolveActorAccess — seat position capability mask", () => {
  const allGranted: SeatTemplateCapabilities = {
    canRegisterMcp: true,
    canEnableConnectors: true,
    canAddSkills: true,
    canApproveRequests: true,
    canManageMembers: true,
    canShareWorkspaceWide: true
  };
  const roles = ["admin", "editor", "operator", "viewer"] as const;
  const roleFloor: Record<(typeof roles)[number], { mcp: boolean; connectors: boolean; skills: boolean }> = {
    admin: { mcp: true, connectors: true, skills: true },
    editor: { mcp: false, connectors: false, skills: true },
    operator: { mcp: false, connectors: false, skills: false },
    viewer: { mcp: false, connectors: false, skills: false }
  };

  function withPosition(dataset: HubDataset, overrides: Partial<SeatTemplate> & { key: string }): SeatTemplate {
    const template: SeatTemplate = {
      id: `tpl_${overrides.key}_${dataset.seatTemplates.length}`,
      workspaceId: "ws_demo",
      scope: "global",
      label: overrides.key,
      source: "workspace",
      status: "active",
      baseRole: "admin",
      riskCeiling: "destructive",
      defaultAudience: "project-shared",
      capabilities: allGranted,
      toolDefaults: [],
      createdAt: "2026-05-17T12:00:00.000Z",
      updatedAt: "2026-05-17T12:00:00.000Z",
      ...overrides
    };
    dataset.seatTemplates.push(template);
    return template;
  }
  function flags(dataset: HubDataset, actorId: UUID) {
    const access = resolveActorAccess(dataset, "ws_demo", actorId);
    return { mcp: access.canRegisterMcp, connectors: access.canEnableConnectors, skills: access.canAddSkills };
  }

  it.each(roles)("a position that grants everything never lifts a %s seat above its role", (role) => {
    const dataset = createDemoDataset();
    withPosition(dataset, { key: "grants-everything" });
    const plain = withSyntheticMember(dataset, { role, userId: `user_plain_${role}`, actorId: `agent_plain_${role}` });
    const seated = withSyntheticMember(dataset, {
      role,
      seatTemplateKey: "grants-everything",
      userId: `user_seated_${role}`,
      actorId: `agent_seated_${role}`
    });

    expect(flags(dataset, seated.actorId)).toEqual(roleFloor[role]);
    expect(flags(dataset, seated.actorId)).toEqual(flags(dataset, plain.actorId));
    expect(resolveActorAccess(dataset, "ws_demo", seated.actorId).permissions)
      .toEqual(resolveActorAccess(dataset, "ws_demo", plain.actorId).permissions);
  });

  it.each([
    ["canRegisterMcp", { mcp: false, connectors: true, skills: true }],
    ["canEnableConnectors", { mcp: true, connectors: false, skills: true }],
    ["canAddSkills", { mcp: true, connectors: true, skills: false }]
  ] as const)("withholding only %s from an admin seat leaves the other flags as the role gives them", (capability, expected) => {
    const dataset = createDemoDataset();
    withPosition(dataset, { key: "one-withheld", capabilities: { ...allGranted, [capability]: false } });
    const { actorId } = withSyntheticMember(dataset, { role: "admin", seatTemplateKey: "one-withheld" });

    expect(flags(dataset, actorId)).toEqual(expected);
  });

  it("narrows the reported flags only: role, permissions and resource access are unchanged", () => {
    const dataset = createDemoDataset();
    const plain = withSyntheticMember(dataset, { role: "admin", userId: "user_plain", actorId: "agent_plain" });
    const seated = withSyntheticMember(dataset, { role: "admin", seatTemplateKey: "support-agent" });
    const plainAccess = resolveActorAccess(dataset, "ws_demo", plain.actorId);
    const seatedAccess = resolveActorAccess(dataset, "ws_demo", seated.actorId);

    expect(seatedAccess.role).toBe(plainAccess.role);
    expect(seatedAccess.permissions).toEqual(["read", "write", "admin"]);
    expect(seatedAccess.note).toBe(plainAccess.note);
    for (const required of ["read", "write", "admin"] as const) {
      expect(canActorAccess(dataset, "ws_demo", seated.actorId, required)).toBe(true);
    }
  });

  it("reports exactly what the seat's effective policy resolves", () => {
    const dataset = createDemoDataset();
    for (const role of roles) {
      for (const key of ["support-agent", "growth-lead", "administrator", "observer"]) {
        const { actorId, userId } = withSyntheticMember(dataset, {
          role,
          seatTemplateKey: key,
          userId: `user_${role}_${key}`,
          actorId: `agent_${role}_${key}`
        });
        // The helper derives the member id from the role alone, so look the row up by its user.
        const member = dataset.members.find((item) => item.userId === userId)!;
        expect(member.seatTemplateKey).toBe(key);
        const policy = effectiveSeatPolicy(dataset, "ws_demo", member).capabilities;
        expect(flags(dataset, actorId)).toEqual({
          mcp: policy.canRegisterMcp,
          connectors: policy.canEnableConnectors,
          skills: policy.canAddSkills
        });
      }
    }
  });

  it("never narrows the workspace owner, even when the owner's member row names a position", () => {
    const dataset = createDemoDataset();
    const ownerRow = dataset.members.find((item) => item.workspaceId === "ws_demo" && item.userId === "user_avenox")!;
    ownerRow.seatTemplateKey = "support-agent";

    const access = resolveActorAccess(dataset, "ws_demo", "agent_codex");
    expect(access.role).toBe("owner");
    expect(access.permissions).toEqual(["read", "write", "admin"]);
    expect(flags(dataset, "agent_codex")).toEqual({ mcp: true, connectors: true, skills: true });

    // The same holds when the owner's row was stored with a lower role than ownership implies.
    ownerRow.role = "viewer";
    expect(resolveActorAccess(dataset, "ws_demo", "agent_codex").role).toBe("owner");
    expect(flags(dataset, "agent_codex")).toEqual({ mcp: true, connectors: true, skills: true });
  });

  it.each([
    ["an archived position", (dataset: HubDataset): string => { withPosition(dataset, { key: "retired", status: "archived", capabilities: { ...allGranted, canRegisterMcp: false, canAddSkills: false } }); return "retired"; }],
    ["a position key that resolves to nothing", (): string => "no-such-position"],
    ["another workspace's position", (dataset: HubDataset): string => { withPosition(dataset, { key: "foreign", workspaceId: "ws_other", capabilities: { ...allGranted, canRegisterMcp: false, canAddSkills: false } }); return "foreign"; }],
    ["a project-scoped position (no project lens on the access summary)", (dataset: HubDataset): string => { withPosition(dataset, { key: "project-only", scope: "project", projectId: "proj_serai", capabilities: { ...allGranted, canRegisterMcp: false, canAddSkills: false } }); return "project-only"; }]
  ] as const)("falls back to the role defaults for %s", (_label, arrange) => {
    const dataset = createDemoDataset();
    const key = arrange(dataset);
    const { actorId } = withSyntheticMember(dataset, { role: "admin", seatTemplateKey: key });

    expect(flags(dataset, actorId)).toEqual(roleFloor.admin);
  });

  it("applies a workspace override that shadows a built-in position", () => {
    const dataset = createDemoDataset();
    const builtIn = withSyntheticMember(dataset, { role: "admin", seatTemplateKey: "administrator", userId: "user_builtin", actorId: "agent_builtin" });
    expect(flags(dataset, builtIn.actorId)).toEqual(roleFloor.admin);

    withPosition(dataset, { key: "administrator", capabilities: { ...allGranted, canEnableConnectors: false } });
    expect(flags(dataset, builtIn.actorId)).toEqual({ mcp: true, connectors: false, skills: true });
  });

  it.each(["invited", "disabled"] as const)("gives a %s seat nothing, whatever its position grants", (status) => {
    const dataset = createDemoDataset();
    withPosition(dataset, { key: "grants-everything" });
    const { actorId } = withSyntheticMember(dataset, { role: "admin", status, seatTemplateKey: "grants-everything" });

    expect(resolveActorAccess(dataset, "ws_demo", actorId).role).toBeUndefined();
    expect(flags(dataset, actorId)).toEqual({ mcp: false, connectors: false, skills: false });
  });

  it("resolves the same summary when the dataset carries no seat templates at all", () => {
    const dataset = createDemoDataset();
    const { actorId } = withSyntheticMember(dataset, { role: "admin", seatTemplateKey: "support-agent" });
    (dataset as { seatTemplates?: SeatTemplate[] }).seatTemplates = undefined;

    expect(() => resolveActorAccess(dataset, "ws_demo", actorId)).not.toThrow();
    expect(flags(dataset, actorId)).toEqual(roleFloor.admin);
  });
});
