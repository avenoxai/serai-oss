import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { recordSkillLifecycleReuseOnStore } from "../src/skill-forge.js";
import { createSkillCandidate } from "../src/skills.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HubDataset, SkillCandidate, SkillUsageRecord } from "../src/types.js";

const now = "2026-06-21T12:00:00.000Z";

// Regression for F-SKILL-LIFECYCLE-ACTIVE-RESTORE-FALSE-REACTIVATE-001: a pure restore
// (no reuse counter) of an already-active skill must NOT write a reactivate receipt or a
// `restore` resource version, and must not report `applied`.

function addLifecycleSkill(
  dataset: HubDataset,
  overrides: Partial<SkillCandidate> = {},
  usageOverrides: Partial<SkillUsageRecord> = {}
): SkillCandidate {
  const skill = createSkillCandidate({
    id: overrides.id ?? "skill_restore_fixture",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    name: overrides.name ?? "Restore Fixture",
    description: "restore fixture",
    triggerReason: "test restore no-op",
    status: overrides.status ?? "active",
    origin: overrides.origin ?? "agent",
    draftContent: "# Restore Fixture\n\nBody.",
    draftManifest: { version: 1 }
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
    agentCreated: true,
    pinned: false,
    viewCount: 0,
    useCount: 0,
    patchCount: 0,
    createdAt: now,
    updatedAt: now,
    ...usageOverrides
  });
  return skill;
}

function restoreReceiptCountFor(store: InMemoryHubStore): number {
  return store.snapshot().receipts.filter((r) => r.toolName === "hub_skill_lifecycle_reactivate").length;
}

describe("recordSkillLifecycleReuseOnStore active-restore guard (F-...ACTIVE-RESTORE...)", () => {
  it("no-ops a restore of an already-active skill without a receipt or restore version", () => {
    const dataset = createDemoDataset();
    const skill = addLifecycleSkill(dataset, { status: "active" }, { lifecycleState: "active" });
    const store = new InMemoryHubStore(dataset, { clone: false });
    const receiptsBefore = restoreReceiptCountFor(store);

    const result = recordSkillLifecycleReuseOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      skillId: skill.id
    });

    // FAILS BEFORE: returned decision "applied" with a reactivate receipt + restore version.
    expect(result.decision).toBe("noop");
    expect(result.receipt).toBeUndefined();
    expect(result.afterVersion).toBeUndefined();
    expect(restoreReceiptCountFor(store)).toBe(receiptsBefore);
    // The skill stays active; nothing was mutated.
    expect(store.snapshot().skills.find((s) => s.id === skill.id)?.status).toBe("active");
  });

  it("still reactivates an archived skill (receipt + restore version written)", () => {
    const dataset = createDemoDataset();
    const skill = addLifecycleSkill(dataset, { status: "archived" }, { lifecycleState: "archived", archivedAt: now, useCount: 1 });
    const store = new InMemoryHubStore(dataset, { clone: false });

    const result = recordSkillLifecycleReuseOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      skillId: skill.id
    });

    expect(result.decision).toBe("applied");
    expect(result.action).toBe("reactivate");
    expect(result.receipt?.toolName).toBe("hub_skill_lifecycle_reactivate");
    expect(result.afterVersion?.operation).toBe("restore");
    expect(store.snapshot().skills.find((s) => s.id === skill.id)?.status).toBe("active");
  });

  it("still reactivates a deprecated skill through the reuse-counter path", () => {
    const dataset = createDemoDataset();
    const skill = addLifecycleSkill(dataset, { status: "deprecated" }, { lifecycleState: "archived", useCount: 2 });
    const store = new InMemoryHubStore(dataset, { clone: false });

    const result = recordSkillLifecycleReuseOnStore(store, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      skillId: skill.id,
      counter: "use",
      now: "2026-06-21T12:05:00.000Z"
    });

    expect(result.decision).toBe("applied");
    expect(result.usage?.useCount).toBe(3);
    expect(store.snapshot().skills.find((s) => s.id === skill.id)?.status).toBe("active");
  });
});
