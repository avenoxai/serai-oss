import { describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  findSkills,
  prepareSkillResolutionSnapshot,
  resolveSkillForUse
} from "../src/skill-resolution.js";
import { createSkillCandidate } from "../src/skills.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

function skill(id: string, name: string, description = name) {
  return createSkillCandidate({
    id,
    workspaceId: WS,
    projectId: PROJECT,
    name,
    description,
    triggerReason: description,
    draftContent: `# ${name}`,
    status: "active",
    origin: "hub-provided"
  });
}

describe("findSkills", () => {
  it("orders exact, substring, then lexical matches and excludes inactive skills", () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      skill("exact", "Deploy"),
      skill("substring", "Deploy Checklist"),
      skill("lexical", "Release Guide", "Safely deploy a release"),
      { ...skill("archived", "Deploy Archive"), status: "archived" },
      { ...skill("deprecated", "Deploy Legacy"), status: "deprecated" }
    ];
    dataset.skillUsage = [];

    expect(findSkills({ dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, query: "deploy" })
      .map(({ id }) => id)).toEqual(["exact", "substring", "lexical"]);
  });

  it("clamps limits, lists an empty query, and never turns usage into relevance", () => {
    const dataset = createDemoDataset();
    dataset.skills = Array.from({ length: 25 }, (_, index) => skill(`skill_${index}`, `Guide ${index}`));
    dataset.skillUsage = [{
      id: "usage_unrelated", workspaceId: WS, projectId: PROJECT, scope: "project",
      skillId: "skill_0", name: "Guide 0", origin: "agent", lifecycleState: "active",
      agentCreated: true, pinned: false, viewCount: 0, useCount: 100, patchCount: 0,
      outcomes: { helped: 0, neutral: 0, misled: 0, stale: 0 },
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
    }];

    expect(findSkills({ dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, query: "", limit: 99 })).toHaveLength(20);
    expect(findSkills({ dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, query: "", limit: 0 })).toHaveLength(1);
    expect(findSkills({ dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, query: "unrelated" })).toEqual([]);
    // Empty-query listing is still served, and usage only breaks ties among listed skills.
    const listed = findSkills({ dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, query: "", limit: 20 });
    expect(listed).toHaveLength(20);
    expect(listed[0]?.id).toBe("skill_0");
    expect(listed[0]?.basis).toContain("usage");
    expect(listed.slice(1).some(({ basis }) => basis.includes("usage"))).toBe(false);
  });

  it("marks candidates supplied by semantic search without requiring lexical overlap", () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    dataset.skillUsage = [];
    const candidate = skill("semantic", "Release Manual");

    expect(findSkills({
      dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
      query: "quasar", annCandidates: [candidate]
    })[0]).toMatchObject({ id: "semantic", basis: ["semantic"] });
  });

  it("weights descriptive metadata above trigger and body mentions", () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      { ...skill("alpha", "Alpha Guide", "unrelated"), triggerReason: "credential", draftContent: "rotation" },
      { ...skill("zulu", "Zulu Guide", "credential rotation"), triggerReason: "unrelated", draftContent: "unrelated" }
    ];
    dataset.skillUsage = [];

    expect(findSkills({ dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, query: "credential rotation" })
      .map(({ id }) => id)).toEqual(["zulu", "alpha"]);
  });

  it("uses inverse document frequency to prefer rarer query terms", () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      skill("alpha", "Alpha Guide", "deploy"),
      skill("zulu", "Zulu Guide", "kubernetes"),
      skill("filler-1", "Filler One", "deploy"),
      skill("filler-2", "Filler Two", "deploy")
    ];
    dataset.skillUsage = [];

    const results = findSkills({
      dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, query: "deploy kubernetes"
    });
    expect(results.findIndex(({ id }) => id === "zulu"))
      .toBeLessThan(results.findIndex(({ id }) => id === "alpha"));
  });
});

describe("findSkills lexical ranking invariants", () => {
  const find = (dataset: ReturnType<typeof createDemoDataset>, query: string) =>
    findSkills({ dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, query });

  function corpus() {
    const dataset = createDemoDataset();
    dataset.skills = [
      skill("in-name", "Credential Rotation", "unrelated"),
      skill("in-description", "Zulu Guide", "credential rotation"),
      { ...skill("in-trigger", "Yankee Guide", "unrelated"), triggerReason: "credential rotation" },
      { ...skill("in-body", "Xray Guide", "unrelated"), draftContent: "credential rotation" },
      skill("no-match", "Whiskey Guide", "unrelated")
    ];
    dataset.skillUsage = [];
    return dataset;
  }

  it("orders one query by the strongest field it hits and keeps every score in (0, 1]", () => {
    const results = find(corpus(), "rotation credential");
    // "in-name" is a slug substring of nothing here (token order differs), so this is lexical only.
    expect(results.map(({ id }) => id)).toEqual(["in-name", "in-description", "in-trigger", "in-body"]);
    const scores = results.map(({ score }) => score);
    expect(scores.every((score) => Number.isFinite(score) && score > 0 && score <= 1)).toBe(true);
    expect([...scores].sort((left, right) => right - left)).toEqual(scores);
    expect(new Set(scores).size).toBe(scores.length);
  });

  it("returns the same order and scores for any input order and on a repeated call", () => {
    const dataset = corpus();
    const first = find(dataset, "rotation credential").map(({ id, score }) => ({ id, score }));
    expect(find(dataset, "rotation credential").map(({ id, score }) => ({ id, score }))).toEqual(first);
    dataset.skills = [...dataset.skills].reverse();
    expect(find(dataset, "rotation credential").map(({ id, score }) => ({ id, score }))).toEqual(first);
    // Token order and repeats in the query do not move the ranking either.
    expect(find(dataset, "credential rotation rotation").map(({ id }) => id)).toContain("in-body");
    expect(find(dataset, "credential   ROTATION").filter(({ basis }) => !basis.includes("exact") && !basis.includes("substring"))
      .map(({ id, score }) => ({ id, score })))
      .toEqual(first.filter(({ id }) => id !== "in-name"));
  });

  it("breaks an exact lexical tie by name", () => {
    const dataset = createDemoDataset();
    dataset.skills = [skill("b", "Bravo Guide", "kubernetes"), skill("a", "Alpha Guide", "kubernetes")];
    dataset.skillUsage = [];
    const results = find(dataset, "kubernetes");
    expect(results[0]?.score).toBe(results[1]?.score);
    expect(results.map(({ id }) => id)).toEqual(["a", "b"]);
  });

  it("scores a one-skill corpus and an empty corpus without NaN", () => {
    const dataset = createDemoDataset();
    dataset.skills = [skill("only", "Zulu Guide", "kubernetes")];
    dataset.skillUsage = [];
    const [only, ...rest] = find(dataset, "kubernetes absent-term");
    expect(rest).toEqual([]);
    expect(only).toMatchObject({ id: "only", basis: ["lexical"] });
    expect(only!.score).toBeGreaterThan(0);
    expect(only!.score).toBeLessThan(0.68);
    expect(find(dataset, "absent-term")).toEqual([]);
    // Tokens shorter than three characters carry no lexical signal.
    expect(find(dataset, "ku be")).toEqual([]);

    dataset.skills = [];
    expect(find(dataset, "kubernetes")).toEqual([]);
    expect(find(dataset, "")).toEqual([]);
  });

  it("computes term rarity over the skills the caller may load, never over hidden rows", () => {
    const dataset = createDemoDataset();
    dataset.skills = [
      skill("common", "Alpha Guide", "deploy"),
      skill("rare", "Zulu Guide", "kubernetes"),
      skill("filler", "Filler Guide", "deploy")
    ];
    dataset.skillUsage = [];
    const visible = find(dataset, "deploy kubernetes").map(({ id, score }) => ({ id, score }));

    // Hidden rows that would flip which term is the rare one if they were counted.
    dataset.skills.push(
      ...Array.from({ length: 6 }, (_, index) => ({
        ...skill(`other-workspace-${index}`, `Other ${index}`, "kubernetes"), workspaceId: "ws_other"
      })),
      ...Array.from({ length: 6 }, (_, index) => ({
        ...skill(`archived-${index}`, `Archived ${index}`, "kubernetes"), status: "archived" as const
      }))
    );
    expect(find(dataset, "deploy kubernetes").map(({ id, score }) => ({ id, score }))).toEqual(visible);
    expect(visible[0]?.id).toBe("rare");
  });
});

describe("resolveSkillForUse", () => {
  it("resolves scoped ids, exact names and slugs, then falls back to fuzzy search", () => {
    const dataset = createDemoDataset();
    dataset.skills = [skill("release", "Release Manual", "Safely deploy services")];
    dataset.skillUsage = [];
    const base = { dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR };

    expect(resolveSkillForUse({ ...base, skillId: "release" })?.id).toBe("release");
    expect(resolveSkillForUse({ ...base, query: "Release Manual" })?.id).toBe("release");
    expect(resolveSkillForUse({ ...base, query: "release-manual" })?.id).toBe("release");
    expect(resolveSkillForUse({ ...base, query: "deploy" })?.id).toBe("release");
    expect(resolveSkillForUse({ ...base, projectId: "other", skillId: "release" })).toBeUndefined();
  });
});

describe("prepareSkillResolutionSnapshot", () => {
  it("short-circuits resolved ids and appends a targeted candidate only once", async () => {
    const dataset = createDemoDataset();
    dataset.skills = [skill("existing", "Existing")];
    const getSkillTargeted = vi.fn(async () => ({ candidate: skill("target", "Target") }));
    const store = { snapshot: () => dataset, getSkillTargeted };

    await prepareSkillResolutionSnapshot({ store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, skillId: "existing" });
    expect(getSkillTargeted).not.toHaveBeenCalled();
    await prepareSkillResolutionSnapshot({ store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, skillId: "target" });
    await prepareSkillResolutionSnapshot({ store, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, skillId: "target" });
    expect(dataset.skills.filter(({ id }) => id === "target")).toHaveLength(1);
    // The second call resolves from the snapshot, so the targeted read runs exactly once.
    expect(getSkillTargeted).toHaveBeenCalledTimes(1);
    expect(getSkillTargeted).toHaveBeenCalledWith({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, requested: "target" });
  });

  it("uses the bounded body listing for query resolution without duplicate appends", async () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    const candidate = skill("query", "Query Guide");
    const listSkillBodiesTargeted = vi.fn(async () => ({ candidates: [candidate, candidate] }));

    await prepareSkillResolutionSnapshot({
      store: { snapshot: () => dataset, listSkillBodiesTargeted },
      workspaceId: WS, projectId: PROJECT, actorId: ACTOR, query: "query"
    });

    expect(listSkillBodiesTargeted).toHaveBeenCalledWith({ workspaceId: WS, projectId: PROJECT, actorId: ACTOR, limit: 200 });
    expect(dataset.skills).toEqual([candidate]);
  });
});
