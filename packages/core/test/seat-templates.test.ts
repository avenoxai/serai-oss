import "../src/policy-cedar.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  createSeatTemplate,
  defaultSeatTemplateForOnboarding,
  defaultToolDefaultsForCeiling,
  effectiveSeatPolicy,
  listSeatTemplates,
  resolveSeatDefaultAudience,
  resolveSeatTemplate,
  riskCeilingForRole,
  roleCapabilityDefaults,
  seatTemplateToolPresetInputs,
  systemSeatTemplates,
  updateSeatTemplate
} from "../src/seat-templates.js";
import type { HubDataset, SeatTemplate, WorkspaceMember } from "../src/types.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OWNER_ACTOR = "agent_codex"; // owned by user_avenox → owner role → admin permission
const VIEWER_ACTOR = "agent_readonly"; // owned by user_reader → viewer role → no admin

function activeMember(dataset: HubDataset, overrides: Partial<WorkspaceMember> & { id: string; userId: string }): WorkspaceMember {
  const member: WorkspaceMember = {
    workspaceId: "ws_demo",
    role: "operator",
    status: "active",
    invitedBy: "user_avenox",
    createdAt: "2026-05-20T08:00:00.000Z",
    ...overrides
  };
  dataset.members.push(member);
  return member;
}

describe("systemSeatTemplates", () => {
  it("provides four built-in positions available without setup", () => {
    const system = systemSeatTemplates("ws_demo", "2026-05-29T00:00:00.000Z");
    expect(system.map((template) => template.key)).toEqual([
      "administrator",
      "contributor",
      "operator",
      "observer"
    ]);
    expect(system.every((template) => template.source === "system" && template.status === "active")).toBe(true);
  });

  it("marks the operator position as the safe onboarding default", () => {
    const system = systemSeatTemplates("ws_demo", "2026-05-29T00:00:00.000Z");
    const defaults = system.filter((template) => template.isDefault);
    expect(defaults).toHaveLength(1);
    expect(defaults[0]?.key).toBe("operator");
  });

  it("derives capabilities and risk ceiling from the base role", () => {
    const system = systemSeatTemplates("ws_demo", "2026-05-29T00:00:00.000Z");
    const observer = system.find((template) => template.key === "observer")!;
    expect(observer.baseRole).toBe("viewer");
    expect(observer.riskCeiling).toBe("read");
    expect(observer.capabilities).toEqual(roleCapabilityDefaults("viewer"));
    // Observers may not run write, external, or destructive tools.
    expect(observer.toolDefaults.every((entry) => entry.decision === "never_allow")).toBe(true);

    const admin = system.find((template) => template.key === "administrator")!;
    expect(admin.riskCeiling).toBe("destructive");
    expect(admin.capabilities.canManageMembers).toBe(true);
  });
});

describe("defaultToolDefaultsForCeiling", () => {
  it("denies risk bands above the ceiling and gates those at/below it", () => {
    const write = defaultToolDefaultsForCeiling("write");
    expect(write).toEqual([
      { toolPattern: "*", riskLevel: "external", decision: "never_allow", reason: expect.any(String) },
      { toolPattern: "*", riskLevel: "destructive", decision: "never_allow", reason: expect.any(String) }
    ]);

    const external = defaultToolDefaultsForCeiling("external");
    expect(external.find((entry) => entry.riskLevel === "external")?.decision).toBe("ask_before");
    expect(external.find((entry) => entry.riskLevel === "destructive")?.decision).toBe("never_allow");

    const destructive = defaultToolDefaultsForCeiling("destructive");
    expect(destructive.every((entry) => entry.decision === "ask_before")).toBe(true);
  });
});

describe("listSeatTemplates", () => {
  it("merges seeded workspace positions with built-in system ones, sorted by privilege", () => {
    const dataset = createDemoDataset();
    const templates = listSeatTemplates(dataset, "ws_demo");
    const keys = templates.map((template) => template.key);
    // Built-ins plus the two seeded workspace templates.
    expect(keys).toEqual(expect.arrayContaining(["administrator", "contributor", "operator", "observer", "support-agent", "growth-lead"]));
    // Administrator (admin) outranks the observer (viewer) in the ordering.
    expect(keys.indexOf("administrator")).toBeLessThan(keys.indexOf("observer"));
  });

  it("lets a workspace template shadow a system position with the same key", () => {
    const dataset = createDemoDataset();
    dataset.seatTemplates.push({
      ...systemSeatTemplates("ws_demo", "2026-05-29T00:00:00.000Z").find((template) => template.key === "operator")!,
      id: "tpl_ws_operator",
      source: "workspace",
      label: "Operator (customised)",
      riskCeiling: "read"
    });
    const templates = listSeatTemplates(dataset, "ws_demo");
    const operators = templates.filter((template) => template.key === "operator");
    expect(operators).toHaveLength(1);
    expect(operators[0]?.source).toBe("workspace");
    expect(operators[0]?.label).toBe("Operator (customised)");
  });

  it("re-surfaces the built-in position when a workspace override is archived", () => {
    const dataset = createDemoDataset();
    dataset.seatTemplates.push({
      ...systemSeatTemplates("ws_demo", "2026-05-29T00:00:00.000Z").find((template) => template.key === "operator")!,
      id: "tpl_ws_operator",
      source: "workspace",
      status: "archived"
    });
    const active = listSeatTemplates(dataset, "ws_demo");
    const operators = active.filter((template) => template.key === "operator");
    expect(operators).toHaveLength(1);
    expect(operators[0]?.source).toBe("system");

    const withArchived = listSeatTemplates(dataset, "ws_demo", { includeArchived: true });
    expect(withArchived.filter((template) => template.key === "operator")[0]?.source).toBe("workspace");
  });

  it("excludes archived templates from the default view", () => {
    const dataset = createDemoDataset();
    const support = dataset.seatTemplates.find((template) => template.key === "support-agent")!;
    support.status = "archived";
    expect(listSeatTemplates(dataset, "ws_demo").some((template) => template.key === "support-agent")).toBe(false);
    expect(
      listSeatTemplates(dataset, "ws_demo", { includeArchived: true }).some((template) => template.key === "support-agent")
    ).toBe(true);
  });
});

describe("resolveSeatTemplate / defaultSeatTemplateForOnboarding", () => {
  it("resolves by key and by id", () => {
    const dataset = createDemoDataset();
    expect(resolveSeatTemplate(dataset, "ws_demo", "support-agent")?.label).toBe("Support Agent");
    expect(resolveSeatTemplate(dataset, "ws_demo", "tpl_system_administrator")?.key).toBe("administrator");
    expect(resolveSeatTemplate(dataset, "ws_demo", "does-not-exist")).toBeUndefined();
  });

  it("falls back to the flagged default position for onboarding", () => {
    const dataset = createDemoDataset();
    expect(defaultSeatTemplateForOnboarding(dataset, "ws_demo")?.key).toBe("operator");
  });

  it("picks the least-privileged position when more than one is flagged default", () => {
    const dataset = createDemoDataset();
    // Flag a workspace admin-based template as default alongside the built-in operator
    // default; the lower-privilege one must win so a stray flag can't escalate.
    const adminDefault = {
      ...systemSeatTemplates("ws_demo", "2026-05-29T00:00:00.000Z").find((template) => template.key === "administrator")!,
      id: "tpl_ws_admin_default",
      key: "admin-default",
      source: "workspace" as const,
      isDefault: true
    };
    dataset.seatTemplates.push(adminDefault);
    expect(defaultSeatTemplateForOnboarding(dataset, "ws_demo")?.key).toBe("operator");
  });
});

describe("resolveSeatTemplate key spelling", () => {
  it("finds a created template by the label-style key it was created from", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { template } = store.createSeatTemplate({
      workspaceId: "ws_demo",
      actorId: OWNER_ACTOR,
      label: "Code Reviewer",
      key: "Code Reviewer",
      baseRole: "operator"
    });
    expect(template.key).toBe("code-reviewer");
    const dataset = store.snapshot();
    expect(resolveSeatTemplate(dataset, "ws_demo", "Code Reviewer")?.id).toBe(template.id);
    expect(resolveSeatTemplate(dataset, "ws_demo", " CODE-reviewer ")?.id).toBe(template.id);
    expect(resolveSeatTemplate(dataset, "ws_demo", "code-reviewer")?.id).toBe(template.id);
    expect(resolveSeatTemplate(dataset, "ws_demo", "  ")).toBeUndefined();
    expect(resolveSeatTemplate(dataset, "ws_demo", "Code Reviewers")).toBeUndefined();
  });
});

describe("seat template project scoping (P2-5)", () => {
  // Create a project-scoped position in proj_serai; it must never surface or resolve from
  // another project, while global (system/workspace) positions stay visible everywhere.
  function seedProjectTemplate() {
    const store = new InMemoryHubStore(createDemoDataset());
    const { template } = store.createSeatTemplate({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: OWNER_ACTOR,
      label: "Project Lead",
      baseRole: "editor"
    });
    return { dataset: store.snapshot(), template };
  }

  it("records project scope on creation", () => {
    const { template } = seedProjectTemplate();
    expect(template.scope).toBe("project");
    expect(template.projectId).toBe("proj_serai");
  });

  it("lists a project-scoped template only for its own project", () => {
    const { dataset, template } = seedProjectTemplate();
    expect(listSeatTemplates(dataset, "ws_demo", { projectId: "proj_serai" }).some((t) => t.key === template.key)).toBe(true);
    expect(listSeatTemplates(dataset, "ws_demo", { projectId: "proj_other" }).some((t) => t.key === template.key)).toBe(false);
  });

  it("hides project-scoped templates when no project is supplied, but keeps global ones", () => {
    const { dataset, template } = seedProjectTemplate();
    const noProject = listSeatTemplates(dataset, "ws_demo");
    expect(noProject.some((t) => t.key === template.key)).toBe(false);
    // global system positions still surface with no project context
    expect(noProject.some((t) => t.key === "administrator")).toBe(true);
  });

  it("resolves a project-scoped template only with its project, never another or none", () => {
    const { dataset, template } = seedProjectTemplate();
    expect(resolveSeatTemplate(dataset, "ws_demo", template.key, { projectId: "proj_serai" })?.id).toBe(template.id);
    expect(resolveSeatTemplate(dataset, "ws_demo", template.key, { projectId: "proj_other" })).toBeUndefined();
    expect(resolveSeatTemplate(dataset, "ws_demo", template.key)).toBeUndefined();
  });

  it("keeps a global template resolvable from any project and with no project", () => {
    const { dataset } = seedProjectTemplate();
    expect(resolveSeatTemplate(dataset, "ws_demo", "administrator", { projectId: "proj_serai" })?.key).toBe("administrator");
    expect(resolveSeatTemplate(dataset, "ws_demo", "administrator", { projectId: "proj_other" })?.key).toBe("administrator");
    expect(resolveSeatTemplate(dataset, "ws_demo", "administrator")?.key).toBe("administrator");
  });
});

describe("createSeatTemplate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-29T09:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("creates a workspace position with an audit receipt", () => {
    const dataset = createDemoDataset();
    const { template, receipt } = createSeatTemplate({
      dataset,
      workspaceId: "ws_demo",
      actorId: OWNER_ACTOR,
      label: "Finance Reviewer",
      baseRole: "editor"
    });
    expect(template.id).toMatch(UUID_PATTERN);
    expect(template.key).toBe("finance-reviewer");
    expect(template.source).toBe("workspace");
    expect(template.baseRole).toBe("editor");
    // Defaults derive from the role when not supplied.
    expect(template.riskCeiling).toBe(riskCeilingForRole("editor"));
    expect(template.toolDefaults).toEqual(defaultToolDefaultsForCeiling("external"));
    expect(receipt.toolName).toBe("hub_create_seat_template");
    expect(receipt.riskLevel).toBe("write");
    expect(template.sourceReceiptIds).toContain(receipt.id);
  });

  it("clamps capabilities and the risk ceiling to the base role (tighten-only)", () => {
    const dataset = createDemoDataset();
    const { template } = createSeatTemplate({
      dataset,
      workspaceId: "ws_demo",
      actorId: OWNER_ACTOR,
      label: "Limited Operator",
      baseRole: "operator",
      riskCeiling: "destructive", // exceeds operator's write ceiling
      capabilities: { canManageMembers: true, canRegisterMcp: true } // exceed operator role
    });
    expect(template.riskCeiling).toBe("write");
    expect(template.capabilities.canManageMembers).toBe(false);
    expect(template.capabilities.canRegisterMcp).toBe(false);
  });

  it("rejects the owner role, blank labels, non-admins, and duplicate keys", () => {
    const dataset = createDemoDataset();
    expect(() =>
      createSeatTemplate({ dataset, workspaceId: "ws_demo", actorId: OWNER_ACTOR, label: "Boss", baseRole: "owner" })
    ).toThrow(/owner role/i);
    expect(() =>
      createSeatTemplate({ dataset, workspaceId: "ws_demo", actorId: OWNER_ACTOR, label: "  ", baseRole: "editor" })
    ).toThrow(/label is required/i);
    expect(() =>
      createSeatTemplate({ dataset, workspaceId: "ws_demo", actorId: VIEWER_ACTOR, label: "Sneaky", baseRole: "editor" })
    ).toThrow(/admin-capable/i);
    expect(() =>
      createSeatTemplate({ dataset, workspaceId: "ws_demo", actorId: OWNER_ACTOR, label: "Support Agent", baseRole: "operator" })
    ).toThrow(/already exists/i);
  });

  it("hints reactivation when the colliding key is archived", () => {
    const dataset = createDemoDataset();
    const support = dataset.seatTemplates.find((template) => template.key === "support-agent")!;
    support.status = "archived";
    expect(() =>
      createSeatTemplate({ dataset, workspaceId: "ws_demo", actorId: OWNER_ACTOR, label: "Support Agent", baseRole: "operator" })
    ).toThrow(/archived/i);
  });

  it("rejects always_allow tool defaults that the trust engine would refuse at onboarding", () => {
    const dataset = createDemoDataset();
    const base = { dataset, workspaceId: "ws_demo", actorId: OWNER_ACTOR, label: "Risky", baseRole: "admin" as const };
    expect(() =>
      createSeatTemplate({ ...base, toolDefaults: [{ toolPattern: "github.push", decision: "always_allow" }] })
    ).toThrow(/require an explicit riskLevel/i);
    expect(() =>
      createSeatTemplate({ ...base, toolDefaults: [{ toolPattern: "*", riskLevel: "write", decision: "always_allow" }] })
    ).toThrow(/wildcard/i);
    expect(() =>
      createSeatTemplate({ ...base, toolDefaults: [{ toolPattern: "slack.dm", riskLevel: "external", decision: "always_allow" }] })
    ).toThrow(/external or destructive/i);
  });

  it("rejects tool defaults that soften risks above the template ceiling", () => {
    const dataset = createDemoDataset();
    const base = { dataset, workspaceId: "ws_demo", actorId: OWNER_ACTOR, label: "Safe Operator", baseRole: "operator" as const };
    expect(() =>
      createSeatTemplate({ ...base, toolDefaults: [{ toolPattern: "shell.exec", riskLevel: "destructive", decision: "ask_before" }] })
    ).toThrow(/exceeds this position's write risk ceiling/i);
    expect(() =>
      createSeatTemplate({ ...base, toolDefaults: [{ toolPattern: "shell.exec", decision: "ask_before" }] })
    ).toThrow(/ask_before.*explicit riskLevel/i);
  });

  it.each([
    ["a missing toolPattern", {}],
    ["a numeric toolPattern", { toolPattern: 5 }],
    ["an array toolPattern", { toolPattern: ["github.push"] }]
  ])("answers %s with the non-empty toolPattern error instead of a TypeError", (_label, entry) => {
    const dataset = createDemoDataset();
    expect(() =>
      createSeatTemplate({
        dataset,
        workspaceId: "ws_demo",
        actorId: OWNER_ACTOR,
        label: "Typed Operator",
        baseRole: "operator",
        toolDefaults: [{ ...entry, decision: "never_allow" }] as never
      })
    ).toThrow(/require a non-empty toolPattern/i);
  });

  it.each([
    ["a numeric reason", 5],
    ["an object reason", { text: "why" }]
  ])("answers %s with the reason error instead of a TypeError", (_label, reason) => {
    const dataset = createDemoDataset();
    expect(() =>
      createSeatTemplate({
        dataset,
        workspaceId: "ws_demo",
        actorId: OWNER_ACTOR,
        label: "Typed Operator",
        baseRole: "operator",
        toolDefaults: [{ toolPattern: "github.push", decision: "never_allow", reason }] as never
      })
    ).toThrow(/^Seat template tool default reason must be a string\.$/);
  });

  it.each([
    ["an absent reason", undefined, undefined],
    ["a null reason", null, undefined],
    ["a blank reason", "  ", undefined],
    ["a padded reason", "  keep pushes manual  ", "keep pushes manual"]
  ])("still stores a tool default with %s", (_label, reason, stored) => {
    const dataset = createDemoDataset();
    const { template } = createSeatTemplate({
      dataset,
      workspaceId: "ws_demo",
      actorId: OWNER_ACTOR,
      label: "Typed Operator",
      baseRole: "operator",
      toolDefaults: [{ toolPattern: "github.push", decision: "never_allow", reason }] as never
    });
    expect(template.toolDefaults).toEqual([{ toolPattern: "github.push", riskLevel: undefined, decision: "never_allow", reason: stored }]);
  });

  it("clamps a workspace-shared default audience down for positions that cannot share workspace-wide", () => {
    const dataset = createDemoDataset();
    const { template } = createSeatTemplate({
      dataset,
      workspaceId: "ws_demo",
      actorId: OWNER_ACTOR,
      label: "Loud Operator",
      baseRole: "operator",
      defaultAudience: "workspace-shared"
    });
    // operator has no canShareWorkspaceWide capability → audience clamps to project-shared.
    expect(template.capabilities.canShareWorkspaceWide).toBe(false);
    expect(template.defaultAudience).toBe("project-shared");
  });
});

describe("updateSeatTemplate", () => {
  it("materialises a workspace override when editing a built-in system position", () => {
    const dataset = createDemoDataset();
    const { template } = updateSeatTemplate({
      dataset,
      workspaceId: "ws_demo",
      actorId: OWNER_ACTOR,
      key: "operator",
      patch: { label: "Ops Specialist", riskCeiling: "read" }
    });
    expect(template.source).toBe("workspace");
    expect(template.key).toBe("operator");
    expect(template.id).not.toBe("tpl_system_operator");
    expect(template.label).toBe("Ops Specialist");
    expect(template.riskCeiling).toBe("read");
  });

  it("updates a workspace template in place and can archive it", () => {
    const dataset = createDemoDataset();
    const first = updateSeatTemplate({
      dataset,
      workspaceId: "ws_demo",
      actorId: OWNER_ACTOR,
      key: "support-agent",
      patch: { description: "Tier-1 support." }
    });
    dataset.seatTemplates = dataset.seatTemplates.map((template) => (template.id === first.template.id ? first.template : template));
    const second = updateSeatTemplate({
      dataset,
      workspaceId: "ws_demo",
      actorId: OWNER_ACTOR,
      key: "support-agent",
      patch: { status: "archived" }
    });
    expect(second.template.id).toBe(first.template.id); // in-place, not a new override
    expect(second.template.status).toBe("archived");
  });

  it("re-clamps capabilities when the base role changes", () => {
    const dataset = createDemoDataset();
    const { template } = updateSeatTemplate({
      dataset,
      workspaceId: "ws_demo",
      actorId: OWNER_ACTOR,
      key: "growth-lead", // editor
      patch: { baseRole: "viewer" }
    });
    expect(template.baseRole).toBe("viewer");
    expect(template.capabilities.canAddSkills).toBe(false); // viewer cannot write
    expect(template.toolDefaults.every((entry) => entry.decision === "never_allow")).toBe(true);
  });
});

describe("effectiveSeatPolicy", () => {
  it("resolves role-derived policy for a seat without a position", () => {
    const dataset = createDemoDataset();
    const owner = dataset.members.find((member) => member.id === "member_owner")!;
    const policy = effectiveSeatPolicy(dataset, "ws_demo", owner);
    expect(policy.resolvedFromTemplate).toBe(false);
    expect(policy.role).toBe("owner");
    expect(policy.riskCeiling).toBe("destructive");
    expect(policy.permissions).toEqual(["read", "write", "admin"]);
  });

  it("resolves template-derived policy for a seat with a position", () => {
    const dataset = createDemoDataset();
    const member = activeMember(dataset, {
      id: "member_support",
      userId: "user_support",
      role: "operator",
      seatTemplateKey: "support-agent"
    });
    const policy = effectiveSeatPolicy(dataset, "ws_demo", member);
    expect(policy.resolvedFromTemplate).toBe(true);
    expect(policy.seatTemplateLabel).toBe("Support Agent");
    expect(policy.riskCeiling).toBe("write");
    expect(policy.defaultAudience).toBe("seat-private");
  });

  it("clamps template-derived policy to the member's actual role", () => {
    const dataset = createDemoDataset();
    const member = activeMember(dataset, {
      id: "member_viewer_admin_template",
      userId: "user_viewer_admin_template",
      role: "viewer",
      seatTemplateKey: "administrator"
    });
    const policy = effectiveSeatPolicy(dataset, "ws_demo", member);
    expect(policy.resolvedFromTemplate).toBe(true);
    expect(policy.role).toBe("viewer");
    expect(policy.riskCeiling).toBe("read");
    expect(policy.permissions).toEqual(["read"]);
    expect(policy.capabilities.canManageMembers).toBe(false);
    expect(policy.capabilities.canEnableConnectors).toBe(false);
    expect(policy.toolDefaults.every((entry) => entry.decision === "never_allow")).toBe(true);
  });

  it("ignores archived templates when resolving effective seat policy", () => {
    const dataset = createDemoDataset();
    const { template } = createSeatTemplate({
      dataset,
      workspaceId: "ws_demo",
      actorId: OWNER_ACTOR,
      key: "archived-admin",
      label: "Archived Admin",
      baseRole: "admin"
    });
    dataset.seatTemplates.push({ ...template, status: "archived" });
    const member = activeMember(dataset, {
      id: "member_archived_template",
      userId: "user_archived_template",
      role: "viewer",
      seatTemplateKey: "archived-admin"
    });

    const policy = effectiveSeatPolicy(dataset, "ws_demo", member);
    expect(policy.resolvedFromTemplate).toBe(false);
    expect(policy.seatTemplateKey).toBeUndefined();
    expect(policy.riskCeiling).toBe("read");
    expect(policy.capabilities.canManageMembers).toBe(false);
  });
});

describe("resolveSeatDefaultAudience", () => {
  it("returns seat-private for seats without a position", () => {
    const dataset = createDemoDataset();
    expect(resolveSeatDefaultAudience(dataset, "ws_demo", "user_avenox")).toBe("seat-private");
    expect(resolveSeatDefaultAudience(dataset, "ws_demo", undefined)).toBe("seat-private");
  });

  it("uses the workspace default sharing mode for active seats without a position", () => {
    const dataset = createDemoDataset();
    dataset.workspaces[0]!.defaultSharingMode = "project";
    activeMember(dataset, { id: "member_no_position", userId: "user_no_position", role: "editor" });

    expect(resolveSeatDefaultAudience(dataset, "ws_demo", "user_no_position")).toBe("seat-private");
    expect(resolveSeatDefaultAudience(dataset, "ws_demo", "user_no_position", { projectId: "proj_serai" })).toBe("project-shared");
  });

  it("keeps project defaults from broadening viewer/operator seats without a position", () => {
    const dataset = createDemoDataset();
    dataset.workspaces[0]!.defaultSharingMode = "project";
    activeMember(dataset, { id: "member_operator_no_position", userId: "user_operator_no_position", role: "operator" });
    activeMember(dataset, { id: "member_viewer_no_position", userId: "user_viewer_no_position", role: "viewer" });

    expect(resolveSeatDefaultAudience(dataset, "ws_demo", "user_operator_no_position", { projectId: "proj_serai" })).toBe("seat-private");
    expect(resolveSeatDefaultAudience(dataset, "ws_demo", "user_viewer_no_position", { projectId: "proj_serai" })).toBe("seat-private");
  });

  it("clamps workspace defaults for template-less seats through role capability and project invariants", () => {
    const dataset = createDemoDataset();
    dataset.workspaces[0]!.defaultSharingMode = "workspace";
    activeMember(dataset, { id: "member_admin_no_position", userId: "user_admin_no_position", role: "admin" });
    activeMember(dataset, { id: "member_editor_no_position", userId: "user_editor_no_position", role: "editor" });

    expect(resolveSeatDefaultAudience(dataset, "ws_demo", "user_admin_no_position")).toBe("workspace-shared");
    expect(resolveSeatDefaultAudience(dataset, "ws_demo", "user_editor_no_position")).toBe("seat-private");
    expect(resolveSeatDefaultAudience(dataset, "ws_demo", "user_editor_no_position", { projectId: "proj_serai" })).toBe("project-shared");
  });

  it("honours the position's default audience and its marking invariants", () => {
    const dataset = createDemoDataset();
    activeMember(dataset, { id: "member_growth", userId: "user_growth", role: "editor", seatTemplateKey: "growth-lead" });
    // project-shared requires a projectId, else it falls back to seat-private.
    expect(resolveSeatDefaultAudience(dataset, "ws_demo", "user_growth")).toBe("seat-private");
    expect(resolveSeatDefaultAudience(dataset, "ws_demo", "user_growth", { projectId: "proj_serai" })).toBe("project-shared");
  });

  it("falls back to seat-private once the seat's position is archived", () => {
    const dataset = createDemoDataset();
    const support = dataset.seatTemplates.find((template) => template.key === "support-agent")!;
    support.status = "archived";
    activeMember(dataset, { id: "member_support2", userId: "user_support2", role: "operator", seatTemplateKey: "support-agent" });
    expect(resolveSeatDefaultAudience(dataset, "ws_demo", "user_support2")).toBe("seat-private");
  });

  it("downgrades workspace-shared to project-shared for a non-governance position", () => {
    const dataset = createDemoDataset();
    // Force a workspace-shared audience onto an operator template directly (bypassing the
    // create-time clamp) to prove resolution also guards the broadcast.
    const support = dataset.seatTemplates.find((template) => template.key === "support-agent")!;
    support.defaultAudience = "workspace-shared";
    activeMember(dataset, { id: "member_support3", userId: "user_support3", role: "operator", seatTemplateKey: "support-agent" });
    expect(resolveSeatDefaultAudience(dataset, "ws_demo", "user_support3", { projectId: "proj_serai" })).toBe("project-shared");
  });
});

describe("seatTemplateToolPresetInputs", () => {
  it("maps tool defaults to role-scoped trust-preset inputs tagged with the template", () => {
    const dataset = createDemoDataset();
    const template = resolveSeatTemplate(dataset, "ws_demo", "operator")!;
    const inputs = seatTemplateToolPresetInputs(template, { actorId: OWNER_ACTOR });
    expect(inputs.length).toBe(template.toolDefaults.length);
    expect(inputs.every((input) => input.roleScope === "operator" && input.scope === "workspace")).toBe(true);
    expect(inputs[0]?.metadata).toMatchObject({ seatTemplateKey: "operator" });
  });

  it("rejects malformed stored tool defaults before they become trust presets", () => {
    const template = {
      ...systemSeatTemplates("ws_demo", "2026-06-01T00:00:00.000Z")[0]!,
      toolDefaults: [{ toolPattern: "*", riskLevel: "external", decision: "always_allow" }]
    } as SeatTemplate;

    expect(() => seatTemplateToolPresetInputs(template, { actorId: "agent_codex" }))
      .toThrow(/cannot "always_allow" a wildcard tool pattern/i);
  });
});

describe("store.onboardSeatFromTemplate", () => {
  it("invites a member under the position and materialises its tool defaults", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.onboardSeatFromTemplate({
      workspaceId: "ws_demo",
      actorId: OWNER_ACTOR,
      templateKey: "operator",
      invitedBy: "user_avenox",
      inviteEmail: "new-op@example.invalid"
    });
    expect(result.member.role).toBe("operator");
    expect(result.member.seatTemplateKey).toBe("operator");
    expect(result.member.seatTemplateId).toBe("tpl_system_operator");
    expect(result.member.status).toBe("invited");
    expect(result.appliedRole).toBe("operator");
    expect(result.receipt.toolName).toBe("hub_invite_member");

    // Two role-scoped presets (external + destructive never_allow for the write ceiling).
    const presets = store.snapshot().toolTrustPresets.filter(
      (preset) => (preset.metadata as { seatTemplateKey?: string } | undefined)?.seatTemplateKey === "operator"
    );
    expect(presets).toHaveLength(2);
    expect(presets.every((preset) => preset.roleScope === "operator")).toBe(true);
  });

  it("is idempotent — onboarding a second seat of the same position adds no duplicate presets", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.onboardSeatFromTemplate({
      workspaceId: "ws_demo",
      actorId: OWNER_ACTOR,
      templateKey: "operator",
      invitedBy: "user_avenox",
      inviteEmail: "op-1@example.invalid"
    });
    const second = store.onboardSeatFromTemplate({
      workspaceId: "ws_demo",
      actorId: OWNER_ACTOR,
      templateKey: "operator",
      invitedBy: "user_avenox",
      inviteEmail: "op-2@example.invalid"
    });
    expect(second.toolPresets).toHaveLength(0);
    const presets = store.snapshot().toolTrustPresets.filter(
      (preset) => (preset.metadata as { seatTemplateKey?: string } | undefined)?.seatTemplateKey === "operator"
    );
    expect(presets).toHaveLength(2);
  });

  it("refuses a template with malformed stored tool defaults before anything is written", () => {
    const dataset = createDemoDataset();
    const operator = resolveSeatTemplate(dataset, "ws_demo", "operator")!;
    // A row that reached the store without the write path: a valid restriction, then a rule
    // create and update refuse.
    dataset.seatTemplates.push({
      ...operator,
      id: "tpl_legacy_imported",
      key: "legacy-imported",
      label: "Legacy imported",
      source: "workspace",
      isDefault: false,
      toolDefaults: [
        { toolPattern: "github.*", riskLevel: "external", decision: "never_allow" },
        { toolPattern: "*", riskLevel: "write", decision: "always_allow" }
      ]
    });
    const store = new InMemoryHubStore(dataset);
    const before = JSON.stringify({
      members: store.snapshot().members,
      receipts: store.snapshot().receipts.length,
      toolTrustPresets: store.snapshot().toolTrustPresets
    });

    expect(() =>
      store.onboardSeatFromTemplate({
        workspaceId: "ws_demo",
        actorId: OWNER_ACTOR,
        templateKey: "legacy-imported",
        invitedBy: "user_avenox",
        inviteEmail: "legacy@example.invalid"
      })
    ).toThrow(/^Seat template tool defaults cannot "always_allow" a wildcard tool pattern; scope it to a specific tool or use "ask_before"\.$/);

    // No seat without its presets, and no half-applied preset list.
    expect(JSON.stringify({
      members: store.snapshot().members,
      receipts: store.snapshot().receipts.length,
      toolTrustPresets: store.snapshot().toolTrustPresets
    })).toBe(before);
  });

  it("rejects onboarding from a non-admin actor before any template is probed", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() =>
      store.onboardSeatFromTemplate({
        workspaceId: "ws_demo",
        actorId: VIEWER_ACTOR,
        templateKey: "does-not-exist",
        invitedBy: "user_avenox",
        inviteEmail: "snoop@example.invalid"
      })
    ).toThrow(/admin-capable/i);
  });

  it("can override the applied role and rejects archived positions", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = store.onboardSeatFromTemplate({
      workspaceId: "ws_demo",
      actorId: OWNER_ACTOR,
      templateKey: "contributor",
      role: "viewer",
      invitedBy: "user_avenox",
      inviteEmail: "downgraded@example.invalid"
    });
    expect(result.appliedRole).toBe("viewer");
    expect(result.member.role).toBe("viewer");
    expect(result.member.seatTemplateKey).toBe("contributor");

    expect(() =>
      store.onboardSeatFromTemplate({
        workspaceId: "ws_demo",
        actorId: OWNER_ACTOR,
        templateKey: "observer",
        role: "operator",
        invitedBy: "user_avenox",
        inviteEmail: "too-high@example.invalid"
      })
    ).toThrow(/cannot assign role operator above the template base role viewer/i);

    store.updateSeatTemplate({ workspaceId: "ws_demo", actorId: OWNER_ACTOR, key: "support-agent", patch: { status: "archived" } });
    expect(() =>
      store.onboardSeatFromTemplate({
        workspaceId: "ws_demo",
        actorId: OWNER_ACTOR,
        templateKey: "support-agent",
        invitedBy: "user_avenox",
        inviteEmail: "late@example.invalid"
      })
    ).toThrow(/archived/i);
  });
});

describe("store.createSeatTemplate / updateSeatTemplate", () => {
  it("persists a created template into the dataset and returns a receipt", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const { template, receipt } = store.createSeatTemplate({
      workspaceId: "ws_demo",
      actorId: OWNER_ACTOR,
      label: "Data Analyst",
      baseRole: "operator"
    });
    expect(store.snapshot().seatTemplates.some((item) => item.id === template.id)).toBe(true);
    expect(store.snapshot().receipts.some((item) => item.id === receipt.id)).toBe(true);
    expect(resolveSeatTemplate(store.snapshot(), "ws_demo", "data-analyst")?.label).toBe("Data Analyst");
  });
});
