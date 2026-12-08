import { describe, expect, it } from "vitest";
import {
  applySkillSyncPlan,
  createDemoDataset,
  findResourceMarking,
  isAudienceReadable,
  normalizeImportedSkill,
  planSkillSync,
  type ImportedSkillCandidate,
  type ResourceViewer,
  type ScannedSkill
} from "../src/index.js";
import { InMemoryHubStore } from "../src/store.js";

// D6 (skills.continuous-learning.v1) — seat-private custody on auto-mirrored local skills.
// The mirror-on-connect path stages a user's local skills as hub candidates; each one MUST be pinned
// to a seat-private audience so it is never visible beyond its owning seat until explicitly
// promoted/shared. These tests exercise applySkillSyncPlan's markImportedSeatPrivate contract end to
// end against the real InMemoryHubStore + real audience machinery (no mocks).

const now = "2026-07-05T00:00:00.000Z";

function scanned(overrides: Partial<ScannedSkill> = {}): ScannedSkill {
  const body = overrides.rawBody ?? [
    "---",
    "name: p6-mirror-fixture",
    "description: A unique local skill used to exercise the seat-private mirror.",
    "---",
    "",
    "# P6 Mirror Fixture",
    "",
    "Stage this into seat-private hub custody."
  ].join("\n");
  return {
    surface: "hermes",
    dirName: "p6-mirror-fixture",
    sourcePath: "/tmp/home/.hermes/skills/ops/p6-mirror-fixture/SKILL.md",
    realpath: "/tmp/home/.hermes/skills/ops/p6-mirror-fixture/SKILL.md",
    rawBody: body,
    category: "ops",
    ...overrides
  };
}

function normalized(overrides: Partial<ScannedSkill> = {}): ImportedSkillCandidate {
  const result = normalizeImportedSkill({ scanned: scanned(overrides), workspaceId: "ws_demo", now });
  if (!result.ok) throw new Error(result.reason);
  return result.candidate;
}

function freshStore(defaultSharingMode?: "private" | "crew" | "project" | "workspace"): InMemoryHubStore {
  const dataset = createDemoDataset();
  // No pre-existing skills -> the fixture imports cleanly (no dedup strand).
  dataset.skills = [];
  dataset.skillSyncStates = [];
  if (defaultSharingMode) {
    dataset.workspaces = dataset.workspaces.map((workspace) =>
      workspace.id === "ws_demo" ? { ...workspace, defaultSharingMode } : workspace
    );
  }
  return new InMemoryHubStore(dataset);
}

function mirrorPlanApply(store: InMemoryHubStore, options: { markImportedSeatPrivate?: boolean } = {}) {
  const plan = planSkillSync({
    scanned: [normalized()],
    dataset: store.snapshot(),
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    now
  });
  return applySkillSyncPlan(store, plan, {
    actorId: "agent_codex",
    now,
    markImportedSeatPrivate: options.markImportedSeatPrivate
  });
}

describe("applySkillSyncPlan seat-private mirror custody (D6)", () => {
  it("pins an auto-mirrored import to a seat-private marking owned by the acting seat", () => {
    const store = freshStore();
    const applied = mirrorPlanApply(store, { markImportedSeatPrivate: true });

    expect(applied.imports).toHaveLength(1);
    expect(applied.imports[0]?.decision).toBe("allow");
    const skillId = applied.imports[0]?.candidate?.id;
    expect(skillId).toBeTruthy();

    const marking = findResourceMarking(store.snapshot().resourceMarkings, "skill", skillId!);
    expect(marking).toBeDefined();
    expect(marking?.audience).toBe("seat-private");
    // agent_codex is owned by user_avenox in the demo identity seed.
    expect(marking?.seatOwnerId).toBe("user_avenox");
    // Left open so the governed seat-private -> crew -> workspace promotion ladder still works.
    expect(marking?.maxAudience).toBeUndefined();
  });

  it("keeps the mirror invisible to a non-owner, non-privileged seat but readable by its owner", () => {
    const store = freshStore();
    const applied = mirrorPlanApply(store, { markImportedSeatPrivate: true });
    const skillId = applied.imports[0]!.candidate!.id;
    const skill = store.snapshot().skills.find((item) => item.id === skillId)!;
    const resource = { id: skill.id, workspaceId: skill.workspaceId, scope: skill.scope, projectId: skill.projectId };

    const stranger: ResourceViewer = { workspaceId: "ws_demo", ownerId: "user_stranger", role: "viewer", crewIds: [] };
    const owner: ResourceViewer = { workspaceId: "ws_demo", ownerId: "user_avenox", role: "owner", crewIds: [] };

    expect(isAudienceReadable({ dataset: store.snapshot(), viewer: stranger, resource, resourceKind: "skill" })).toBe(false);
    expect(isAudienceReadable({ dataset: store.snapshot(), viewer: owner, resource, resourceKind: "skill" })).toBe(true);
  });

  it("without the flag, an import inherits the (possibly broader) seat default audience", () => {
    // A workspace whose default sharing mode is workspace-wide auto-marks new skills workspace-shared
    // via the store's autoMarkSeatPrivate. This is exactly the leak the mirror flag closes — a plain
    // import here is NOT seat-private.
    const store = freshStore("workspace");
    const applied = mirrorPlanApply(store);
    const skillId = applied.imports[0]!.candidate!.id;

    const marking = findResourceMarking(store.snapshot().resourceMarkings, "skill", skillId);
    expect(marking?.audience).toBe("workspace-shared");
  });

  it("forces seat-private over a broader seat default when markImportedSeatPrivate is set", () => {
    const store = freshStore("workspace");
    const applied = mirrorPlanApply(store, { markImportedSeatPrivate: true });
    const skillId = applied.imports[0]!.candidate!.id;

    const marking = findResourceMarking(store.snapshot().resourceMarkings, "skill", skillId);
    // Overrides the workspace-shared seat default — the mirror is pinned to its owner seat.
    expect(marking?.audience).toBe("seat-private");
    expect(marking?.seatOwnerId).toBe("user_avenox");
  });

  it("is idempotent on re-mirror — a second apply keeps exactly one seat-private marking", () => {
    const store = freshStore();
    const first = mirrorPlanApply(store, { markImportedSeatPrivate: true });
    const skillId = first.imports[0]!.candidate!.id;

    // Re-run the mirror over the same on-disk skill; the ledger + dedup make it a noop import, but a
    // re-mark must never duplicate the marking.
    mirrorPlanApply(store, { markImportedSeatPrivate: true });

    const skillMarkings = store.snapshot().resourceMarkings.filter(
      (marking) => marking.resourceKind === "skill" && marking.resourceId === skillId
    );
    expect(skillMarkings).toHaveLength(1);
    expect(skillMarkings[0]?.audience).toBe("seat-private");
  });
});
