import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createDemoDataset,
  createResourceVersion,
  createSkillCandidate,
  InMemoryHubStore,
  JsonlHubStore,
  loadSkillBodyVersions,
  newestSkillVersionsFirst,
  saveSkillBody,
  skillBodyBaselineNeeded,
  skillBodyStateOfVersion,
  skillBodyVersionsFromDataset,
  skillContentDigest,
  type HubDataset,
  type ResourceVersionRecord,
  type SkillCandidate
} from "../src/index.js";

// adr-skill-body-ledger-v0. Skill body history lives in the version ledger. The property under
// test is recoverability: after a save overwrote `draftContent`, `resource_versions` must hold the
// state before the write (body, description, trigger) and the state after it, cited to the save's
// receipt — on every backend, and without a second history anywhere.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SLUG = "lane-teardown-check";
const NOW = "2026-09-22T04:00:00.000Z";

function body(step: string): string {
  return [
    "---",
    "name: lane teardown check",
    "description: Tear down a fleet lane worktree only after the push landed.",
    "---",
    "",
    "# Lane teardown",
    "",
    `1. ${step}`,
    "2. Remove the worktree."
  ].join("\n");
}

const ORIGINAL = body("Confirm the push landed.");
const REPAIRED = body("Confirm the push landed and the gate is green.");

type AnyStore = InMemoryHubStore | JsonlHubStore;

function save(store: AnyStore, text: string, options: { triggerReason?: string; description?: string; recommendationId?: string; actorId?: string } = {}) {
  return saveSkillBody({
    store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: options.actorId ?? ACTOR,
    surface: "codex",
    slug: SLUG,
    body: text,
    triggerReason: options.triggerReason ?? "Repeated lane teardown mistakes.",
    ...(options.description ? { description: options.description } : {}),
    ...(options.recommendationId ? { recommendationId: options.recommendationId } : {}),
    now: new Date().toISOString()
  });
}

function skillVersions(store: AnyStore, skillId: string): ResourceVersionRecord[] {
  return newestSkillVersionsFirst(
    store.snapshot().resourceVersions.filter((version) => version.resourceKind === "skill" && version.resourceId === skillId)
  );
}

function snapshotOf(version: ResourceVersionRecord | undefined): Record<string, unknown> {
  if (!version) throw new Error("missing version");
  return version.snapshot as Record<string, unknown>;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("saveSkillBody records every accepted body write in the version ledger", () => {
  it("records a minted skill as its first version, cited to the save receipt", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = await save(store, ORIGINAL);
    expect(created.saved).toBe(true);

    const versions = skillVersions(store, created.skillId!);
    expect(versions).toHaveLength(1);
    const [first] = versions;
    expect(first).toMatchObject({
      resourceKind: "skill",
      resourceId: created.skillId,
      operation: "create",
      actorId: ACTOR,
      scope: "project",
      projectId: PROJECT,
      sourceReceiptIds: [created.receipt!.id]
    });
    expect(snapshotOf(first)).toMatchObject({
      skillId: created.skillId,
      draftContent: ORIGINAL,
      contentSha: skillContentDigest(ORIGINAL),
      description: "Tear down a fleet lane worktree only after the push landed.",
      triggerReason: "Repeated lane teardown mistakes.",
      writer: "save"
    });
    // No second history: nothing else in the dataset names the body.
    expect(Object.keys(store.snapshot())).not.toContain("skillBodyLedger");
  });

  it("records only the written state when the ledger head already carries the prior state", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = await save(store, ORIGINAL);
    vi.setSystemTime(new Date("2026-09-22T05:00:00.000Z"));
    const repaired = await save(store, REPAIRED, { recommendationId: "rec_gardener_1" });

    const versions = skillVersions(store, created.skillId!);
    expect(versions).toHaveLength(2);
    const [head, previous] = versions;
    expect(head!.operation).toBe("update");
    expect(head!.parentVersionId).toBe(previous!.id);
    expect(head!.sourceReceiptIds).toEqual([repaired.receipt!.id]);
    expect(snapshotOf(head)).toMatchObject({
      draftContent: REPAIRED,
      contentSha: skillContentDigest(REPAIRED),
      sourceRecommendationId: "rec_gardener_1",
      writer: "save"
    });
    expect(snapshotOf(previous).draftContent).toBe(ORIGINAL);
  });

  it("records a baseline of the prior state first when the skill was minted by a path that did not version", async () => {
    const dataset = createDemoDataset();
    // A skill minted outside `saveSkillBody` (an import, a proposal) — no version row at all.
    const minted = createSkillCandidate({
      id: "skill_unversioned_teardown",
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      name: SLUG,
      description: "The imported description.",
      triggerReason: "The imported trigger.",
      draftContent: ORIGINAL,
      status: "active",
      origin: "imported"
    });
    dataset.skills.push(minted);
    const store = new InMemoryHubStore(dataset);
    expect(skillVersions(store, minted.id)).toHaveLength(0);

    const repaired = await save(store, REPAIRED, { description: "The repaired description.", triggerReason: "The repaired trigger." });
    expect(repaired.mode).toBe("updated");

    const [head, baseline] = skillVersions(store, minted.id);
    expect(skillVersions(store, minted.id)).toHaveLength(2);
    // The baseline is the row as the write FOUND it — body, description and trigger.
    expect(snapshotOf(baseline)).toMatchObject({
      draftContent: ORIGINAL,
      description: "The imported description.",
      triggerReason: "The imported trigger.",
      writer: "baseline"
    });
    expect(snapshotOf(head)).toMatchObject({
      draftContent: REPAIRED,
      description: "The repaired description.",
      triggerReason: "The repaired trigger.",
      writer: "save"
    });
    expect(head!.parentVersionId).toBe(baseline!.id);
    expect(baseline!.sourceReceiptIds).toEqual([repaired.receipt!.id]);
  });

  it("records the caller's STORED row as the baseline when the store holds a staged copy (versionBaseline)", async () => {
    const dataset = createDemoDataset();
    const stored = createSkillCandidate({
      id: "skill_staged_teardown",
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      name: SLUG,
      description: "The stored description.",
      triggerReason: "The stored trigger.",
      draftContent: ORIGINAL,
      status: "active",
      origin: "agent"
    });
    // What the web dashboard hands the save: the stored row with the requested metadata staged on it.
    dataset.skills.push({ ...stored, description: "The requested description." });
    const store = new InMemoryHubStore(dataset);

    const repaired = await saveSkillBody({
      store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      slug: SLUG,
      body: REPAIRED,
      description: "The requested description.",
      triggerReason: "The stored trigger.",
      now: NOW,
      versionBaseline: stored
    });
    expect(repaired.saved).toBe(true);

    const [head, baseline] = skillVersions(store, stored.id);
    expect(snapshotOf(baseline)).toMatchObject({ draftContent: ORIGINAL, description: "The stored description.", writer: "baseline" });
    expect(snapshotOf(head)).toMatchObject({ draftContent: REPAIRED, description: "The requested description.", writer: "save" });
  });

  it("ignores a versionBaseline that is not the row the save resolved", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = await save(store, ORIGINAL);
    const unrelated = createSkillCandidate({
      id: "skill_unrelated",
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      name: "unrelated",
      description: "Unrelated.",
      triggerReason: "Unrelated.",
      draftContent: "# Unrelated\n\nForged prior bytes.",
      status: "active",
      origin: "agent"
    });

    vi.setSystemTime(new Date("2026-09-22T05:00:00.000Z"));
    await saveSkillBody({
      store,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      slug: SLUG,
      body: REPAIRED,
      triggerReason: "Repeated lane teardown mistakes.",
      now: new Date().toISOString(),
      versionBaseline: unrelated
    });

    const versions = skillVersions(store, created.skillId!);
    // The head already recorded the prior state, so no baseline — and nothing from the forged row,
    // on this skill's lineage or on any other.
    expect(versions.map((version) => snapshotOf(version).draftContent)).toEqual([REPAIRED, ORIGINAL]);
    expect(store.snapshot().resourceVersions.filter((version) => version.resourceId === unrelated.id)).toHaveLength(0);
  });

  it("records nothing for a re-save of identical bytes and metadata", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = await save(store, ORIGINAL);
    vi.setSystemTime(new Date("2026-09-22T04:30:00.000Z"));
    const again = await save(store, ORIGINAL);

    expect(again.saved).toBe(true);
    expect(skillVersions(store, created.skillId!)).toHaveLength(1);
  });

  it("records a metadata-only change (the trigger), because a rollback must be able to restore it", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = await save(store, ORIGINAL);
    vi.setSystemTime(new Date("2026-09-22T04:30:00.000Z"));
    await save(store, ORIGINAL, { triggerReason: "A sharper trigger." });

    const [head] = skillVersions(store, created.skillId!);
    expect(skillVersions(store, created.skillId!)).toHaveLength(2);
    expect(snapshotOf(head)).toMatchObject({ draftContent: ORIGINAL, triggerReason: "A sharper trigger." });
  });

  it.each([
    ["a secret-bearing body", { text: "# Leaky\n\nexport OPENAI_API_KEY=" + `sk-${"FAKE_TEST_TOKEN_"}${"x".repeat(21)}`, actorId: ACTOR }],
    ["a viewer seat", { text: REPAIRED, actorId: "agent_viewer_versions" }]
  ])("records no version when the save is refused (%s)", async (_label, refused) => {
    const dataset = createDemoDataset();
    dataset.actors.push({
      id: "agent_viewer_versions",
      workspaceId: WS,
      projectId: PROJECT,
      ownerId: "user_reader",
      surface: "codex",
      label: "Viewer Agent",
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      capabilities: ["context-read"],
      displayName: "Viewer Agent"
    });
    const store = new InMemoryHubStore(dataset);
    const created = await save(store, ORIGINAL);
    const before = store.snapshot().resourceVersions.length;

    const result = await save(store, refused.text, { actorId: refused.actorId });

    expect(result.saved).toBe(false);
    expect(store.snapshot().resourceVersions).toHaveLength(before);
    expect(skillVersions(store, created.skillId!)).toHaveLength(1);
  });

  it("survives a JSONL reopen: a second process sees the recorded versions and their bodies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-skill-body-versions-"));
    const file = join(dir, "hub.jsonl");
    try {
      const store = new JsonlHubStore(createDemoDataset(), file);
      const created = await save(store, ORIGINAL);
      vi.setSystemTime(new Date("2026-09-22T05:00:00.000Z"));
      await save(store, REPAIRED);

      const reopened = new JsonlHubStore(createDemoDataset(), file);
      const versions = skillVersions(reopened, created.skillId!);
      expect(versions.map((version) => snapshotOf(version).draftContent)).toEqual([REPAIRED, ORIGINAL]);
      expect(reopened.snapshot().skills.find((skill: SkillCandidate) => skill.id === created.skillId)?.draftContent).toBe(REPAIRED);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("skillBodyStateOfVersion", () => {
  const base: ResourceVersionRecord = {
    id: "ver_a",
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    resourceKind: "skill",
    resourceId: "skill_a",
    resourceName: "a",
    version: 1,
    operation: "update",
    status: "active",
    actorId: ACTOR,
    sourceReceiptIds: [],
    contentHash: "hash_a",
    snapshot: {},
    changeSummary: "a",
    createdAt: NOW
  };

  it("reads body, description and trigger when the row recorded them", () => {
    expect(skillBodyStateOfVersion({ ...base, snapshot: { draftContent: ORIGINAL, description: "d", triggerReason: "t" } }))
      .toEqual({ body: ORIGINAL, contentSha: skillContentDigest(ORIGINAL), description: "d", triggerReason: "t" });
  });

  it("reads the body alone from a converge-hub or lifecycle row", () => {
    expect(skillBodyStateOfVersion({ ...base, snapshot: { draftContent: ORIGINAL, contentSha: "ignored" } }))
      .toEqual({ body: ORIGINAL, contentSha: skillContentDigest(ORIGINAL) });
  });

  it.each([
    ["a status-only skill row", { ...base, snapshot: { status: "active" } }],
    ["a non-string body", { ...base, snapshot: { draftContent: 42 } }],
    ["another resource kind", { ...base, resourceKind: "memory" as const, snapshot: { draftContent: ORIGINAL } }]
  ])("returns undefined for %s", (_label, version) => {
    expect(skillBodyStateOfVersion(version)).toBeUndefined();
  });
});

describe("skillBodyBaselineNeeded", () => {
  const prior = createSkillCandidate({
    id: "skill_prior",
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    name: "prior",
    description: "d",
    triggerReason: "t",
    draftContent: ORIGINAL,
    status: "active",
    origin: "agent"
  });
  const head = (snapshot: Record<string, unknown>): ResourceVersionRecord => ({
    id: "ver_head",
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    resourceKind: "skill",
    resourceId: prior.id,
    resourceName: prior.name,
    version: 3,
    operation: "update",
    status: "active",
    actorId: ACTOR,
    sourceReceiptIds: [],
    contentHash: "hash_head",
    snapshot,
    changeSummary: "head",
    createdAt: NOW
  });

  it.each([
    ["no recorded head", true, undefined],
    ["a status-only head", true, head({ status: "active" })],
    ["a head carrying other bytes", true, head({ draftContent: REPAIRED, description: "d", triggerReason: "t" })],
    ["a head with the bytes but no description/trigger (converge-hub, lifecycle)", true, head({ draftContent: ORIGINAL })],
    ["a head that already carries the prior state", false, head({ draftContent: ORIGINAL, description: "d", triggerReason: "t" })],
    // An unversioned metadata edit since the head: the prior state is NOT what the head recorded.
    ["a full head whose description differs", true, head({ draftContent: ORIGINAL, description: "older", triggerReason: "t" })],
    ["a full head whose trigger differs", true, head({ draftContent: ORIGINAL, description: "d", triggerReason: "older" })]
  ])("%s (baseline needed: %s)", (_label, expected, candidate) => {
    expect(skillBodyBaselineNeeded(candidate, prior)).toBe(expected);
  });
});

describe("skill body version reads", () => {
  function version(id: string, overrides: Partial<ResourceVersionRecord>): ResourceVersionRecord {
    return {
      id,
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      resourceKind: "skill",
      resourceId: "skill_read",
      resourceName: "read",
      version: 1,
      operation: "update",
      status: "active",
      actorId: ACTOR,
      sourceReceiptIds: [],
      contentHash: `hash_${id}`,
      snapshot: { draftContent: `body ${id}` },
      changeSummary: id,
      createdAt: NOW,
      ...overrides
    };
  }

  it("orders by the lineage sequence, then by INSTANT across `Z` and hydrated `+00:00` spellings", () => {
    const ordered = newestSkillVersionsFirst([
      version("a", { version: 1 }),
      version("b", { version: 2, createdAt: "2026-09-22T05:00:00.500Z" }),
      // Same sequence number, 500 ms EARLIER — a string compare would put it first.
      version("c", { version: 2, createdAt: "2026-09-22T05:00:00+00:00" })
    ]);
    expect(ordered.map((item) => item.id)).toEqual(["b", "c", "a"]);
  });

  it("keeps only this skill's body-carrying rows in the reader's scope", async () => {
    const dataset: HubDataset = createDemoDataset();
    dataset.resourceVersions.push(
      version("body_v1", { version: 1 }),
      version("status_v2", { version: 2, snapshot: { status: "approved" } }),
      version("other_project", { version: 3, projectId: "proj_other" }),
      version("other_skill", { version: 1, resourceId: "skill_elsewhere" })
    );
    const store = new InMemoryHubStore(dataset);
    const input = { workspaceId: WS, projectId: PROJECT, skillId: "skill_read" };

    expect(skillBodyVersionsFromDataset(store.snapshot(), input).map((item) => item.id)).toEqual(["body_v1"]);
    await expect(loadSkillBodyVersions(store, input)).resolves.toEqual(skillBodyVersionsFromDataset(store.snapshot(), input));
  });

  it("reads through the store's scoped lineage read when it has one", async () => {
    const lineage = [version("lazy_v2", { version: 2 }), version("lazy_v1", { version: 1 })];
    const requests: unknown[] = [];
    const versions = await loadSkillBodyVersions({
      // The in-process snapshot holds nothing — as on Supabase, where the refresh never loads a
      // skill's full lineage — so the rows can only have come from the scoped read.
      snapshot: () => createDemoDataset(),
      listResourceVersionHistory: async (input) => {
        requests.push(input);
        return lineage;
      }
    }, { workspaceId: WS, projectId: PROJECT, skillId: "skill_read" });

    expect(versions.map((item) => item.id)).toEqual(["lazy_v2", "lazy_v1"]);
    expect(requests).toEqual([
      { workspaceId: WS, projectId: PROJECT, resourceKind: "skill", resourceId: "skill_read", limit: 50 }
    ]);
  });
});

/**
 * prland-0923 L3. A skill body version carries the SKILL's bytes, so its scope is the skill's, not
 * the scope of the session that wrote it. A workspace-global skill is updatable from any project;
 * versioned under each writer's project, its lineage splits: `createResourceVersion` looks for the
 * parent only among global rows plus the WRITER's project, so the second project's write restarts
 * at version 1 with no parent (a broken chain on the local backends), and a history read from one
 * project misses the other's rows — so a rollback there would restore the wrong state.
 */
describe("skill body versions take the skill's scope", () => {
  const GLOBAL_SKILL_ID = "skill_global_teardown";
  const OTHER_PROJECT = "proj_other";

  function globalSkillStore() {
    const dataset = createDemoDataset();
    dataset.skills.push(createSkillCandidate({
      id: GLOBAL_SKILL_ID,
      workspaceId: WS,
      actorId: ACTOR,
      name: SLUG,
      description: "Tear down a fleet lane worktree only after the push landed.",
      triggerReason: "Repeated lane teardown mistakes.",
      draftContent: ORIGINAL,
      draftManifest: { version: 1 },
      status: "active",
      origin: "agent"
    }));
    return new InMemoryHubStore(dataset);
  }

  function saveFrom(store: AnyStore, text: string, projectId: string) {
    return saveSkillBody({
      store,
      workspaceId: WS,
      projectId,
      actorId: ACTOR,
      surface: "codex",
      slug: SLUG,
      body: text,
      now: new Date().toISOString()
    });
  }

  it("records a global skill's writes as one global lineage, whichever project wrote them", async () => {
    const store = globalSkillStore();
    expect((await saveFrom(store, REPAIRED, PROJECT)).skillId).toBe(GLOBAL_SKILL_ID);
    vi.setSystemTime(new Date("2026-09-22T04:10:00.000Z"));
    expect((await saveFrom(store, ORIGINAL, OTHER_PROJECT)).skillId).toBe(GLOBAL_SKILL_ID);

    const versions = skillVersions(store, GLOBAL_SKILL_ID);
    // baseline (from PROJECT's write), save (PROJECT), save (OTHER_PROJECT): one chain.
    expect(versions.map((version) => version.version)).toEqual([3, 2, 1]);
    expect(versions.every((version) => version.scope === "global" && version.projectId === undefined)).toBe(true);
    expect(versions[0]!.parentVersionId).toBe(versions[1]!.id);
    expect(versions[1]!.parentVersionId).toBe(versions[2]!.id);

    // The same complete history from either project.
    for (const projectId of [PROJECT, OTHER_PROJECT]) {
      const history = await loadSkillBodyVersions(store, { workspaceId: WS, projectId, skillId: GLOBAL_SKILL_ID });
      expect(history.map((version) => version.id)).toEqual(versions.map((version) => version.id));
    }
  });

  it("chains onto a lineage row another writer recorded under the writing project", async () => {
    // Lifecycle actions, the gardener, the web approve and converge-hub still stamp the CALLER's
    // project on a skill version. A global skill approved from PROJECT therefore already has a
    // PROJECT-scoped row; the next recorded write must chain onto it — the resource_versions chain
    // guard is per lineage, not per project, and the web dashboard inserts the number it computes.
    const store = globalSkillStore();
    const skill = store.snapshot().skills.find((candidate) => candidate.id === GLOBAL_SKILL_ID)!;
    const lifecycle = store.appendResourceVersion(createResourceVersion({
      dataset: store.snapshot(), workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      resourceKind: "skill", resourceId: GLOBAL_SKILL_ID, resourceName: SLUG, operation: "update",
      snapshot: { skillId: GLOBAL_SKILL_ID, status: "active", draftContent: ORIGINAL, contentSha: skillContentDigest(ORIGINAL) },
      changeSummary: "approve (lifecycle-shaped, caller-scoped)"
    }).version);
    expect(lifecycle).toMatchObject({ scope: "project", projectId: PROJECT, version: 1 });
    expect(skill.scope).toBe("global");

    vi.setSystemTime(new Date("2026-09-22T04:10:00.000Z"));
    await saveFrom(store, REPAIRED, PROJECT);

    const [written, baseline] = skillVersions(store, GLOBAL_SKILL_ID);
    // The lifecycle head records no description/trigger, so a baseline comes first — and both chain
    // on from version 1 instead of restarting the lineage.
    expect(baseline).toMatchObject({ version: 2, parentVersionId: lifecycle.id, previousContentHash: lifecycle.contentHash, scope: "global" });
    expect(written).toMatchObject({ version: 3, parentVersionId: baseline!.id, scope: "global" });
  });

  it("still records a project skill's writes under that project", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = await save(store, ORIGINAL);
    await save(store, REPAIRED);
    const versions = skillVersions(store, created.skillId!);
    expect(versions.length).toBeGreaterThan(0);
    expect(versions.every((version) => version.scope === "project" && version.projectId === PROJECT)).toBe(true);
  });
});
