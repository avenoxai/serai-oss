import { describe, expect, it } from "vitest";
import type { SkillCandidate } from "@serai/core";
import { buildSkillDashboardFromRecords, type SkillResourceMarking } from "../lib/dao/skills-projection";

// D6 (skills.continuous-learning.v1) — web catalog visibility. Each /skills row exposes its sharing
// audience so the operator can tell a mirrored-local skill (origin imported + seat-private) from a
// hub-native shared/workspace skill. The audience comes from the skill's resource_scope_bindings
// marking, dual-reading to the legacy scope when the skill is unmarked.

const scope = {
  workspaceId: "00000000-0000-4000-8000-000000000001",
  projectId: "00000000-0000-4000-8000-000000000002",
  ownerId: "00000000-0000-4000-8000-000000000003",
  workspaceName: "Northwind",
  projectName: "Serai Agent Hub"
};

function candidate(overrides: Partial<SkillCandidate>): SkillCandidate {
  return {
    id: "00000000-0000-4000-8000-000000000301",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    name: "fixture skill",
    description: "A fixture skill for the audience projection test.",
    triggerReason: "Fixture.",
    status: "candidate",
    origin: "agent",
    sourceReceiptIds: [],
    evidence: {},
    draftManifest: {},
    draftContent: "# fixture",
    createdAt: "2026-07-05T12:00:00.000Z",
    updatedAt: "2026-07-05T12:00:00.000Z",
    ...overrides
  };
}

function dashboardWith(candidates: SkillCandidate[], resourceMarkings?: SkillResourceMarking[]) {
  return buildSkillDashboardFromRecords({ source: "supabase", scope, candidates, resourceMarkings });
}

describe("skill dashboard audience projection (D6)", () => {
  it("uses an explicit seat-private marking for a mirrored-local (imported) skill", () => {
    const mirrored = candidate({ id: "00000000-0000-4000-8000-000000000401", origin: "imported", name: "mirrored local" });
    const dashboard = dashboardWith([mirrored], [{ resourceId: mirrored.id, audience: "seat-private" }]);
    const row = dashboard.skills.find((item) => item.id === mirrored.id);
    expect(row?.origin).toBe("imported");
    expect(row?.audience).toBe("seat-private");
  });

  it("dual-reads an unmarked project-scoped skill to project-shared", () => {
    const projectSkill = candidate({ id: "00000000-0000-4000-8000-000000000402", scope: "project", name: "unmarked project" });
    const row = dashboardWith([projectSkill]).skills.find((item) => item.id === projectSkill.id);
    expect(row?.audience).toBe("project-shared");
  });

  it("dual-reads an unmarked global skill to workspace-shared", () => {
    const globalSkill = candidate({ id: "00000000-0000-4000-8000-000000000403", scope: "global", projectId: undefined, name: "unmarked global" });
    const row = dashboardWith([globalSkill]).skills.find((item) => item.id === globalSkill.id);
    expect(row?.audience).toBe("workspace-shared");
  });

  it("accepts a raw DB-shaped marking (snake_case resource_id) so the DAO can pass rows straight through", () => {
    const marked = candidate({ id: "00000000-0000-4000-8000-000000000404", name: "raw marking" });
    const row = dashboardWith([marked], [{ resource_id: marked.id, audience: "workspace-shared" }]).skills.find(
      (item) => item.id === marked.id
    );
    expect(row?.audience).toBe("workspace-shared");
  });

  it("prefers the explicit marking over the legacy scope fallback", () => {
    // A project-scoped skill would dual-read to project-shared, but an explicit seat-private marking
    // (e.g. a promoted-then-re-narrowed skill) must win.
    const marked = candidate({ id: "00000000-0000-4000-8000-000000000405", scope: "project", name: "explicit wins" });
    const row = dashboardWith([marked], [{ resourceId: marked.id, audience: "seat-private" }]).skills.find(
      (item) => item.id === marked.id
    );
    expect(row?.audience).toBe("seat-private");
  });
});
