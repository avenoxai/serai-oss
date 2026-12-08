import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  applySkillLifecycleActionOnStore,
  applySkillOutcomesToDataset,
  recordSkillLifecycleReuseOnStore
} from "../src/skill-forge.js";
import { createSkillCandidate } from "../src/skills.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { HubDataset, SkillCandidate, SkillCurationAction, SkillOrigin, SkillUsageRecord } from "../src/types.js";

const now = "2026-06-21T12:00:00.000Z";

function addLifecycleSkill(dataset: HubDataset, overrides: Partial<SkillCandidate> = {}, usageOverrides: Partial<SkillUsageRecord> = {}) {
  const origin = overrides.origin ?? "agent";
  const skill = createSkillCandidate({
    id: overrides.id ?? "skill_lifecycle_fixture",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    name: overrides.name ?? "Lifecycle Fixture",
    description: "lifecycle fixture",
    triggerReason: "test lifecycle curation",
    status: overrides.status ?? "active",
    origin,
    draftContent: overrides.draftContent ?? "# Lifecycle Fixture\n\nBody.",
    draftManifest: { version: 1 },
    metadata: overrides.metadata
  });
  dataset.skills.push(skill);
  dataset.skillUsage.push({
    id: `usage_${skill.id}`,
    workspaceId: skill.workspaceId,
    projectId: skill.projectId,
    scope: skill.scope,
    skillId: skill.id,
    name: skill.name,
    origin: skill.origin,
    lifecycleState: skill.status === "archived" ? "archived" : "active",
    agentCreated: origin === "agent" || origin === "background-review" || origin === "gardener",
    pinned: origin === "human" || origin === "hub-provided",
    viewCount: 0,
    useCount: 0,
    patchCount: 0,
    createdAt: now,
    updatedAt: now,
    ...usageOverrides
  });
  return skill;
}

function archiveAction(skill: SkillCandidate): SkillCurationAction {
  return {
    type: "archive",
    skillId: skill.id,
    skillName: skill.name,
    reason: "Agent-created skill has been stale for 120 days; archive is reversible and never deletes the files.",
    requiresApproval: true
  };
}

describe("skill lifecycle executor", () => {
  it("stages approval-required archive actions without mutating skill state", () => {
    const dataset = createDemoDataset();
    const skill = addLifecycleSkill(dataset, {}, { lifecycleState: "stale" });
    const store = new InMemoryHubStore(dataset, { clone: false });

    const result = applySkillLifecycleActionOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      action: archiveAction(skill),
      apply: true,
      now
    });

    expect(result.decision).toBe("stage");
    expect(store.snapshot().skills.find((item) => item.id === skill.id)?.status).toBe("active");
    expect(store.snapshot().skillTombstones).toHaveLength(0);
  });

  it("archives eligible agent-created skills without deleting content and writes reversible facts", () => {
    const dataset = createDemoDataset();
    const skill = addLifecycleSkill(dataset, {}, { lifecycleState: "stale" });
    const store = new InMemoryHubStore(dataset, { clone: false });

    const result = applySkillLifecycleActionOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      action: archiveAction(skill),
      apply: true,
      approvedApprovalId: "approval_skill_archive_test",
      now
    });

    const archived = store.snapshot().skills.find((item) => item.id === skill.id);
    expect(result.decision).toBe("applied");
    expect(archived?.status).toBe("archived");
    expect(archived?.draftContent).toBe(skill.draftContent);
    expect(result.usage?.lifecycleState).toBe("archived");
    expect(result.tombstone).toMatchObject({
      archivedSkillId: skill.id,
      slug: "lifecycle-fixture",
      cause: "unused"
    });
    expect(result.receipt?.metadata).toMatchObject({
      modelAuthority: "hub-records-state-only",
      hubGeneratesSkillBody: false
    });
    expect(result.tombstone && store.appendSkillTombstone(result.tombstone)).toEqual(result.tombstone);
    expect(() => {
      if (!result.tombstone) throw new Error("missing tombstone");
      store.appendSkillTombstone({ ...result.tombstone, reason: "mutated" });
    }).toThrow(/cannot be mutated/);
    expect(result.beforeVersion?.operation).toBe("update");
    expect(result.afterVersion?.operation).toBe("archive");
    expect(result.checkpointId).toBeTruthy();
  });

  it.each<SkillOrigin>(["human", "hub-provided", "imported"])("does not lifecycle-mutate protected %s skills", (origin) => {
    const dataset = createDemoDataset();
    const skill = addLifecycleSkill(dataset, { origin }, { lifecycleState: "stale", agentCreated: false, pinned: origin !== "imported" });
    const store = new InMemoryHubStore(dataset, { clone: false });

    const result = applySkillLifecycleActionOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      action: { ...archiveAction(skill), requiresApproval: false },
      apply: true,
      now
    });

    expect(result.decision).toBe("skipped");
    expect(store.snapshot().skills.find((item) => item.id === skill.id)?.status).toBe("active");
  });

  it.each<[string, string | undefined, string, string | undefined]>([
    ["missing", "skill_missing", "ws_demo", "proj_serai"],
    ["absent id", undefined, "ws_demo", "proj_serai"],
    ["blank id", "", "ws_demo", "proj_serai"],
    ["id prefix", "skill_umbrella_extra", "ws_demo", "proj_serai"],
    ["other workspace", "skill_umbrella", "ws_other", "proj_serai"],
    ["other project", "skill_umbrella", "ws_demo", "proj_other"],
    ["global other workspace", "skill_umbrella", "ws_other", undefined],
    ["self", "skill_lifecycle_fixture", "ws_demo", "proj_serai"]
  ])("rejects a %s merge target without writing lifecycle facts", (_label, targetSkillId, workspaceId, projectId) => {
    const dataset = createDemoDataset();
    const skill = addLifecycleSkill(dataset);
    const target = createSkillCandidate({
      id: "skill_umbrella",
      workspaceId,
      projectId,
      actorId: "agent_codex",
      name: "Umbrella",
      description: "Target for lifecycle merge",
      triggerReason: "merge target regression",
      origin: "gardener",
      status: "active",
      draftContent: "# Umbrella\n\nPreserved body."
    });
    dataset.skills.push(target);
    const store = new InMemoryHubStore(dataset);
    const before = structuredClone(store.snapshot());
    const result = applySkillLifecycleActionOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      action: {
        type: "merge-into-umbrella", skillId: skill.id, skillName: skill.name,
        targetSkillId, reason: "Merge duplicate into umbrella", requiresApproval: true
      },
      apply: true,
      approvedApprovalId: "approval_skill_merge_test",
      now
    });

    expect(result.decision).toBe("skipped");
    expect(result.reason).toBe("merge target must be a different skill in scope");
    expect(store.snapshot()).toEqual(before);

    // Repair the target through the normal candidate constructor, then retry the
    // same source to prove the fixture reaches the lifecycle write path.
    const validTarget = store.appendSkillCandidate(createSkillCandidate({
      ...target,
      workspaceId: "ws_demo",
      projectId: projectId === undefined ? undefined : "proj_serai"
    }));
    const applied = applySkillLifecycleActionOnStore(store, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      action: {
        type: "merge-into-umbrella", skillId: skill.id, skillName: skill.name,
        targetSkillId: validTarget.id, reason: "Merge duplicate into umbrella", requiresApproval: true
      },
      apply: true, approvedApprovalId: "approval_skill_merge_test", now
    });

    expect(applied.decision).toBe("applied");
    expect(applied.skill?.status).toBe("deprecated");
    expect(applied.skill?.draftContent).toBe(skill.draftContent);
    expect(applied.tombstone?.supersededBySkillId).toBe(validTarget.id);
    expect(applied.skill?.metadata?.lifecycle).toMatchObject({ targetSkillId: validTarget.id });
    expect(store.snapshot().skills.find((item) => item.id === validTarget.id)).toEqual(validTarget);
    expect(store.snapshot().resourceVersions.length - before.resourceVersions.length).toBe(2);
    expect(store.snapshot().skillTombstones.length - before.skillTombstones.length).toBe(1);
  });

  it.each<[string, Partial<SkillCandidate>, Partial<SkillUsageRecord>]>([
    ["archived", { status: "archived" }, {}],
    ["deprecated", { status: "deprecated" }, {}],
    ["usage-archived", {}, { lifecycleState: "archived", archivedAt: now }]
  ])("refuses a %s merge target before staging or writing, with or without an approval", (_label, targetOverrides, targetUsage) => {
    const dataset = createDemoDataset();
    const skill = addLifecycleSkill(dataset);
    const target = addLifecycleSkill(dataset, { id: "skill_retired_umbrella", name: "Retired Umbrella", ...targetOverrides }, targetUsage);
    const store = new InMemoryHubStore(dataset);
    const before = structuredClone(store.snapshot());
    const action: SkillCurationAction = {
      type: "merge-into-umbrella", skillId: skill.id, skillName: skill.name,
      targetSkillId: target.id, reason: "Merge duplicate into umbrella", requiresApproval: true
    };

    for (const approvedApprovalId of [undefined, "approval_skill_merge_test"]) {
      const result = applySkillLifecycleActionOnStore(store, {
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
        action, apply: true, approvedApprovalId, now
      });
      expect(result.decision).toBe("skipped");
      expect(result.reason).toBe("merge target must not be archived or deprecated");
    }
    expect(store.snapshot()).toEqual(before);
  });

  it("refuses to merge a skill back into the skill that was just merged into it", () => {
    const dataset = createDemoDataset();
    const first = addLifecycleSkill(dataset);
    const umbrella = addLifecycleSkill(dataset, { id: "skill_umbrella_live", name: "Live Umbrella" });
    const store = new InMemoryHubStore(dataset);
    const merge = (source: SkillCandidate, targetSkillId: string) => applySkillLifecycleActionOnStore(store, {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
      action: { type: "merge-into-umbrella", skillId: source.id, skillName: source.name, targetSkillId, reason: "Merge duplicate into umbrella", requiresApproval: true },
      apply: true, approvedApprovalId: "approval_skill_merge_test", now
    });

    expect(merge(first, umbrella.id).decision).toBe("applied");
    const afterFirst = structuredClone(store.snapshot());
    const back = merge(umbrella, first.id);
    expect(back.decision).toBe("skipped");
    expect(back.reason).toBe("merge target must not be archived or deprecated");
    expect(store.snapshot()).toEqual(afterFirst);
    expect(store.snapshot().skills.find((item) => item.id === umbrella.id)?.status).toBe("active");
  });

  it("stages nothing for an invalid merge target when no approval was supplied", () => {
    const dataset = createDemoDataset();
    const skill = addLifecycleSkill(dataset);
    const store = new InMemoryHubStore(dataset);
    for (const targetSkillId of [undefined, skill.id, "skill_missing"]) {
      const result = applySkillLifecycleActionOnStore(store, {
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
        action: { type: "merge-into-umbrella", skillId: skill.id, skillName: skill.name, targetSkillId, reason: "Merge duplicate into umbrella", requiresApproval: true },
        now
      });
      expect(result.decision).toBe("skipped");
      expect(result.reason).toBe("merge target must be a different skill in scope");
    }
  });

  it("reactivates archived skills through a reversible restore version without minting content", () => {
    const dataset = createDemoDataset();
    const skill = addLifecycleSkill(dataset, { status: "archived" }, { lifecycleState: "archived", archivedAt: now, useCount: 1 });
    const store = new InMemoryHubStore(dataset, { clone: false });

    const result = recordSkillLifecycleReuseOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      skillId: skill.id,
      counter: "use",
      now: "2026-06-21T12:05:00.000Z"
    });

    const restored = store.snapshot().skills.find((item) => item.id === skill.id);
    expect(result.decision).toBe("applied");
    expect(result.action).toBe("reactivate");
    expect(restored?.status).toBe("active");
    expect(restored?.draftContent).toBe(skill.draftContent);
    expect(result.usage?.lifecycleState).toBe("active");
    expect(result.usage?.useCount).toBe(2);
    expect(result.afterVersion?.operation).toBe("restore");
    expect(result.afterVersion?.changeSummary).toContain("Reactivated");
  });
});

describe("slug-based lifecycle reuse", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });
  afterEach(() => vi.useRealTimers());

  const counters: Array<"view" | "use" | "patch" | undefined> = [undefined, "view", "use", "patch"];
  const cases = counters.flatMap((counter) =>
    [false, true].flatMap((globalCollision) =>
      [false, true].map((reverse) => ({
        counter,
        globalCollision,
        reverse
      }))
    )
  );

  const scopeCases = [
    { levels: ["workspace", "global"], expected: "global" },
    { levels: ["project", "workspace", "global"], expected: "project" },
    { levels: ["project", "global"], expected: "project" },
    { levels: ["project", "global", "global"], expected: "project" },
    { levels: ["project", "project", "global"], expected: undefined },
    { levels: ["workspace", "workspace", "global"], expected: "global" },
    { levels: ["global", "global"], expected: undefined }
  ].flatMap((entry) => [false, true].map((reverse) => ({ ...entry, reverse })));

  it.each(scopeCases)("selects scope before checking ambiguity ($levels, reverse=$reverse)", ({ levels, expected, reverse }) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
    const skills = levels.map((level) => ({
      ...createSkillCandidate({
        ...scope,
        projectId: level === "project" ? scope.projectId : undefined,
        name: "Scope Priority Reuse",
        description: "Exercise all reuse scope levels",
        triggerReason: "Lifecycle regression",
        status: "archived",
        origin: "agent",
        draftContent: "# Scope Priority Reuse\n\nPreserve this body."
      }),
      scope: level === "global" ? "global" as const : "project" as const
    }));
    for (const skill of reverse ? [...skills].reverse() : skills) store.appendSkillCandidate(skill);
    const before = structuredClone(store.snapshot());
    const result = recordSkillLifecycleReuseOnStore(store, { ...scope, slug: "scope-priority-reuse", counter: "use", now });
    if (!expected) {
      expect(result.decision).toBe("skipped");
      expect(result.reason).toBe("multiple skills match slug in scope; supply skillId");
      expect(store.snapshot()).toEqual(before);
      return;
    }
    const selected = skills[levels.indexOf(expected)];
    if (!selected) throw new Error("expected selected scope fixture");
    expect(result.decision).toBe("applied");
    expect(result.skillId).toBe(selected.id);
    expect(result.skill?.status).toBe("active");
    expect(result.usage?.useCount).toBe(1);
    for (const skill of skills.filter((candidate) => candidate.id !== selected.id)) {
      expect(store.snapshot().skills.find((candidate) => candidate.id === skill.id)).toEqual(skill);
      expect(store.snapshot().skillUsage.find((usage) => usage.skillId === skill.id)).toBeUndefined();
    }
    expect(store.snapshot().receipts.slice(before.receipts.length).map((receipt) => receipt.toolName)).toEqual([
      "hub_skill_lifecycle_reactivate", "hub_record_resource_version"
    ]);
    expect(store.snapshot().resourceVersions.length - before.resourceVersions.length).toBe(1);
  });

  // PRP1-2 / DO-4178: lifecycle uses the one shared skill-forge scope predicate. Canonical
  // producers derive scope from projectId and the Supabase tables check the pair, so a
  // `scope: "project"` row with no projectId is legacy local data (a JSONL or SQLite journal
  // replays it as stored). It is in no caller's scope and lifecycle refuses it on every backend.
  const legacyRowBackends = [
    ["InMemoryHubStore", (dataset: HubDataset) => ({ store: new InMemoryHubStore(dataset, { clone: false }), close: () => {} })],
    ["JsonlHubStore", (dataset: HubDataset) => {
      const dir = mkdtempSync(join(tmpdir(), "serai-lifecycle-legacy-jsonl-"));
      return { store: new JsonlHubStore(dataset, join(dir, "events.jsonl")) as InMemoryHubStore, close: () => rmSync(dir, { recursive: true, force: true }) };
    }],
    ["SqliteHubStore", (dataset: HubDataset) => {
      const dir = mkdtempSync(join(tmpdir(), "serai-lifecycle-legacy-sqlite-"));
      const sqlite = new SqliteHubStore(dataset, join(dir, "hub.sqlite"));
      return { store: sqlite as InMemoryHubStore, close: () => { sqlite.close(); rmSync(dir, { recursive: true, force: true }); } };
    }]
  ] as const;

  it.each(legacyRowBackends.flatMap(([backend, open]) => ["explicit id", "slug"].map((selector) => ({ backend, open, selector }))))(
    "$backend: rejects a legacy project-scoped row without projectId by $selector",
    ({ open, selector }) => {
      const dataset = createDemoDataset();
      const malformed = {
        ...createSkillCandidate({
          workspaceId: "ws_demo",
          name: "Legacy Missing Scope",
          description: "Malformed legacy lifecycle row",
          triggerReason: "Lifecycle scope regression",
          status: "archived",
          origin: "agent",
          draftContent: "# Legacy Missing Scope\n\nBody."
        }),
        scope: "project" as const,
        projectId: undefined
      };
      dataset.skills.push(malformed);
      const { store, close } = open(dataset);
      try {
        const before = structuredClone(store.snapshot());

        const result = recordSkillLifecycleReuseOnStore(store, {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          ...(selector === "explicit id" ? { skillId: malformed.id } : { slug: "legacy-missing-scope" }),
          counter: "use",
          now
        });

        expect(result.decision).toBe("skipped");
        expect(result.reason).toBe("skill not found in scope");
        expect(store.snapshot()).toEqual(before);
      } finally {
        close();
      }
    }
  );

  it.each(cases)("resolves the narrowest slug and refuses same-scope ties ($counter, global=$globalCollision, reverse=$reverse)", ({ counter, globalCollision, reverse }) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
    const skills = ["Reuse Collision", "Reuse-Collision"].map((name, index) =>
      createSkillCandidate({
        ...scope,
        projectId: globalCollision && index === 1 ? undefined : scope.projectId,
        name,
        description: "Exercise normalized slug collisions through lifecycle writes",
        triggerReason: "Lifecycle regression",
        status: "active",
        origin: "agent",
        draftContent: `# ${name}\n\nPreserve this body.`
      })
    );
    for (const skill of reverse ? [...skills].reverse() : skills) {
      store.appendSkillCandidate(skill);
      const archived = applySkillLifecycleActionOnStore(store, {
        ...scope,
        action: archiveAction(skill),
        apply: true,
        approvedApprovalId: "approval_collision_fixture",
        now
      });
      expect(archived.decision).toBe("applied");
      expect(archived.tombstone?.archivedSkillId).toBe(skill.id);
    }
    const before = structuredClone(store.snapshot());
    expect(before.skillUsage.filter((usage) => skills.some((skill) => skill.id === usage.skillId))).toHaveLength(2);
    expect(before.skills.filter((skill) => skills.some((fixture) => fixture.id === skill.id)).map((skill) => skill.status)).toEqual(["archived", "archived"]);

    const result = recordSkillLifecycleReuseOnStore(store, {
      ...scope,
      slug: "reuse-collision",
      counter,
      now: "2026-06-21T12:05:00.000Z"
    });

    if (globalCollision) {
      const [projectSkill, globalSkill] = skills;
      if (!projectSkill || !globalSkill) throw new Error("expected project and global fixtures");
      expect(result.decision).toBe("applied");
      expect(result.skillId).toBe(projectSkill.id);
      expect(result.skill?.status).toBe("active");
      expect(result.skill?.draftContent).toBe(projectSkill.draftContent);
      expect(result.usage?.viewCount).toBe(counter === "view" ? 1 : 0);
      expect(result.usage?.useCount).toBe(counter === "use" ? 1 : 0);
      expect(result.usage?.patchCount).toBe(counter === "patch" ? 1 : 0);
      expect(store.snapshot().skills.find((skill) => skill.id === globalSkill.id)).toEqual(before.skills.find((skill) => skill.id === globalSkill.id));
      expect(store.snapshot().skillUsage.find((usage) => usage.skillId === globalSkill.id)).toEqual(before.skillUsage.find((usage) => usage.skillId === globalSkill.id));
      expect(store.snapshot().receipts.slice(before.receipts.length).map((receipt) => receipt.toolName)).toEqual([
        "hub_skill_lifecycle_reactivate", "hub_record_resource_version"
      ]);
      expect(store.snapshot().resourceVersions.length - before.resourceVersions.length).toBe(1);
    } else {
      expect(result.decision).toBe("skipped");
      expect(result.reason).toBe("multiple skills match slug in scope; supply skillId");
      // Compare the entire populated dataset: no hidden counter, timestamp, or audit write.
      expect(store.snapshot()).toEqual(before);
    }

    // An explicit id remains authoritative even when the slug is ambiguous.
    const beforeExplicit = structuredClone(store.snapshot());
    const [untouched, selected] = skills;
    if (!untouched || !selected) throw new Error("expected two collision fixtures");
    const restored = recordSkillLifecycleReuseOnStore(store, {
      ...scope,
      skillId: selected.id,
      slug: "reuse-collision",
      counter,
      now: "2026-06-21T12:05:00.000Z"
    });
    expect(restored.decision).toBe("applied");
    expect(restored.skillId).toBe(selected.id);
    expect(restored.skill?.status).toBe("active");
    expect(restored.skill?.draftContent).toBe(selected.draftContent);
    expect(restored.usage?.viewCount).toBe(counter === "view" ? 1 : 0);
    expect(restored.usage?.useCount).toBe(counter === "use" ? 1 : 0);
    expect(restored.usage?.patchCount).toBe(counter === "patch" ? 1 : 0);
    const after = store.snapshot();
    expect(after.skills.find((skill) => skill.id === untouched.id)).toEqual(beforeExplicit.skills.find((skill) => skill.id === untouched.id));
    expect(after.skillUsage.find((usage) => usage.skillId === untouched.id)).toEqual(beforeExplicit.skillUsage.find((usage) => usage.skillId === untouched.id));
    expect(after.receipts.slice(beforeExplicit.receipts.length).map((receipt) => receipt.toolName)).toEqual([
      "hub_skill_lifecycle_reactivate", "hub_record_resource_version"
    ]);
    expect(after.resourceVersions.length - beforeExplicit.resourceVersions.length).toBe(1);

    // Explicit ids never fall back to a slug when the requested id is absent.
    const beforeMissing = structuredClone(store.snapshot());
    expect(recordSkillLifecycleReuseOnStore(store, {
      ...scope, skillId: "missing_collision_skill", slug: "reuse-collision", counter, now
    }).decision).toBe("skipped");
    expect(store.snapshot()).toEqual(beforeMissing);
    // A unique in-scope slug still works despite out-of-scope namesakes.
    const scopedSkills = [scope, { ...scope, projectId: "other_project" }, { ...scope, workspaceId: "other_workspace" }].map((candidateScope) =>
      store.appendSkillCandidate(createSkillCandidate({
        ...candidateScope, name: "Scoped Reuse", description: "Scope regression",
        triggerReason: "Lifecycle regression", status: "archived", origin: "agent",
        draftContent: "# Scoped Reuse\n\nBody."
      }))
    );
    const beforeScoped = structuredClone(store.snapshot());
    const unique = scopedSkills[0];
    if (!unique) throw new Error("expected in-scope fixture");
    const scopedResult = recordSkillLifecycleReuseOnStore(store, { ...scope, slug: "scoped-reuse", counter: "use", now });
    expect(scopedResult.decision).toBe("applied");
    expect(scopedResult.skillId).toBe(unique.id);
    expect(scopedResult.usage?.useCount).toBe(1);
    for (const skill of scopedSkills.slice(1)) {
      expect(store.snapshot().skills.find((candidate) => candidate.id === skill.id)).toEqual(skill);
    }
    expect(store.snapshot().receipts.slice(beforeScoped.receipts.length).map((receipt) => receipt.toolName)).toEqual([
      "hub_skill_lifecycle_reactivate", "hub_record_resource_version"
    ]);
    expect(store.snapshot().resourceVersions.length - beforeScoped.resourceVersions.length).toBe(1);
  });
});

describe("slug resolution agreement between lifecycle reuse and outcome attribution", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

  function seed(reverse: boolean) {
    const store = new InMemoryHubStore(createDemoDataset());
    const [project, global, otherProject, otherWorkspace] = [
      scope,
      { ...scope, projectId: undefined },
      { ...scope, projectId: "proj_avenoxos" },
      { ...scope, workspaceId: "ws_other_tenant" }
    ].map((candidateScope) => createSkillCandidate({
      ...candidateScope,
      name: "Agreement Probe",
      description: "Same slug at several scopes",
      triggerReason: "Lifecycle regression",
      status: "active",
      origin: "agent",
      draftContent: "# Agreement Probe\n\nBody."
    }));
    if (!project || !global || !otherProject || !otherWorkspace) throw new Error("expected four fixtures");
    const skills = [otherWorkspace, global, otherProject, project];
    for (const skill of reverse ? [...skills].reverse() : skills) store.appendSkillCandidate(skill);
    return { store, project, global, outsiders: [otherProject, otherWorkspace] };
  }

  it.each([false, true])("names the same project skill for a use and for its outcome (reverse=%s)", (reverse) => {
    const { store, project, global, outsiders } = seed(reverse);
    expect(project.scope).toBe("project");
    expect(global.scope).toBe("global");

    const reuse = recordSkillLifecycleReuseOnStore(store, { ...scope, slug: "agreement-probe", counter: "use", now });
    const dataset = store.snapshot();
    const outcome = applySkillOutcomesToDataset({
      dataset,
      ...scope,
      skillOutcomes: [{ slug: "agreement-probe", outcome: "helped" }],
      now
    });

    expect(reuse.decision).toBe("applied");
    expect(reuse.skillId).toBe(project.id);
    expect(reuse.usage?.useCount).toBe(1);
    expect(outcome?.applied.map((entry) => entry.skillId)).toEqual([reuse.skillId]);
    const usage = dataset.skillUsage.filter((record) => [project, global, ...outsiders].some((skill) => skill.id === record.skillId));
    expect(usage.map((record) => record.skillId)).toEqual([project.id]);
    expect(usage[0]?.useCount).toBe(1);
    expect(usage[0]?.outcomes?.helped).toBe(1);
  });

  it.each([false, true])("falls back to the global skill for both when the caller has no project (reverse=%s)", (reverse) => {
    const { store, project, global, outsiders } = seed(reverse);
    const workspaceScope = { workspaceId: scope.workspaceId, actorId: scope.actorId };

    const reuse = recordSkillLifecycleReuseOnStore(store, { ...workspaceScope, slug: "agreement-probe", counter: "use", now });
    const dataset = store.snapshot();
    const outcome = applySkillOutcomesToDataset({
      dataset,
      ...workspaceScope,
      skillOutcomes: [{ slug: "agreement-probe", outcome: "helped" }],
      now
    });

    expect(reuse.skillId).toBe(global.id);
    expect(outcome?.applied.map((entry) => entry.skillId)).toEqual([global.id]);
    expect(dataset.skillUsage.filter((record) => [project, ...outsiders].some((skill) => skill.id === record.skillId))).toEqual([]);
  });
});
