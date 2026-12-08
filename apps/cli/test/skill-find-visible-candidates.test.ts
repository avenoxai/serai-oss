import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDemoDataset,
  createResourceMarking,
  createSkillCandidate,
  findSkills,
  InMemoryHubStore,
  type HubDataset,
  type ImportSurface,
  type SkillCandidate
} from "@serai/core";
import { JsonlHubStore } from "@serai/core/store/jsonl";
import { handleSkillsCommand, type SkillsCommandInput } from "../src/handlers/skills.js";
import { runHub } from "./cli-subprocess-helpers.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_readonly";
const NOW = "2026-10-16T12:00:00.000Z";
const NAME = "quartz-ledger-rotation";
const SLUG = "quartz-ledger-rotation";
const homes: string[] = [];

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "serai-find-visibility-"));
  homes.push(dir);
  return dir;
}

function skill(overrides: Partial<Parameters<typeof createSkillCandidate>[0]> = {}): SkillCandidate {
  return createSkillCandidate({
    id: "skill_readable",
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    name: NAME,
    description: "Rotate the quartz ledger.",
    triggerReason: "A quartz ledger rotation is requested.",
    draftContent: "# Quartz Ledger Rotation\n\nUse the current ledger procedure.",
    status: "active",
    ...overrides
  });
}

function input(store: InMemoryHubStore, overrides: Partial<SkillsCommandInput> = {}): SkillsCommandInput {
  const { flags, ...rest } = overrides;
  return {
    command: "skill-find",
    argv: ["skill-find", "--query", SLUG],
    flags: { surface: "codex", homeDir: home(), query: SLUG, ...flags },
    runtimeStore: store,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    requireActorForCommand: (actorId) => actorId,
    assertImportSurface: (value) => value as ImportSurface,
    persistSkillForgeEvaluation: (evaluation) => evaluation,
    flushRuntimeStore: async () => undefined,
    ...rest
  };
}

function fixture(blocker: "deprecated" | "archived" | "foreign-project" | "foreign-workspace" | "private" | "staged"): HubDataset {
  const dataset = createDemoDataset();
  const shadow = skill({
    id: "skill_hidden",
    description: "HIDDEN_DESCRIPTION_SENTINEL",
    draftContent: "HIDDEN_BODY_SENTINEL",
    ...(blocker === "deprecated" || blocker === "archived" ? { status: blocker } : {}),
    ...(blocker === "foreign-project" ? { projectId: "proj_other" } : {}),
    ...(blocker === "foreign-workspace" ? { workspaceId: "ws_other" } : {}),
    ...(blocker === "staged" ? { status: "candidate", actorId: "agent_codex" } : {})
  });
  dataset.skills = [skill(), shadow];
  dataset.skillUsage = [];
  if (blocker === "private") {
    dataset.resourceMarkings.push(createResourceMarking({
      workspaceId: WS,
      projectId: PROJECT,
      resourceKind: "skill",
      resourceId: shadow.id,
      audience: "seat-private",
      seatOwnerId: dataset.actors.find((actor) => actor.id === "agent_codex")!.ownerId!,
      createdBy: "agent_codex",
      now: NOW
    }));
  }
  return dataset;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("skill-find preserves readable candidates before collapsing namesakes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubEnv("SERAI_SKILL_FORGE_EMBEDDING_PROVIDER", "deterministic");
  });

  it.each(["deprecated", "archived", "foreign-project", "foreign-workspace", "private", "staged"] as const)(
    "does not let a later %s namesake hide the current skill",
    async (blocker) => {
      const dataset = fixture(blocker);
      const runtimeStore = new InMemoryHubStore(dataset);
      const before = JSON.stringify(runtimeStore.snapshot());
      // The existing core read already finds the visible row. No embeddings or ANN rescue.
      expect(findSkills({ dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, query: SLUG }).map((row) => row.id))
        .toEqual(["skill_readable"]);
      const result = await handleSkillsCommand(input(runtimeStore)) as { skills: Array<{ id: string }>; semantic: { candidateCount: number } };
      expect(result.skills.map((row) => row.id)).toEqual(["skill_readable"]);
      expect(result.semantic.candidateCount).toBe(0);
      expect(JSON.stringify(result)).not.toContain("HIDDEN_");
      expect(result.skills[0]).not.toHaveProperty("body");
      expect(JSON.stringify(runtimeStore.snapshot())).toBe(before);
    }
  );

  it.each([false, true])("preserves an author's own staged candidate with reversed order=%s", async (reverse) => {
    const dataset = fixture("deprecated");
    dataset.skills[0] = skill({ status: "candidate" });
    if (reverse) dataset.skills.reverse();
    const result = await handleSkillsCommand(input(new InMemoryHubStore(dataset))) as { skills: Array<{ id: string; status: string }> };
    expect(result.skills).toEqual([expect.objectContaining({ id: "skill_readable", status: "candidate" })]);
  });

  it.each(["deprecated", "archived", "private", "staged"] as const)("still excludes a lone %s row", async (blocker) => {
    const dataset = fixture(blocker);
    dataset.skills.shift();
    const result = await handleSkillsCommand(input(new InMemoryHubStore(dataset))) as { skills: unknown[] };
    expect(result.skills).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("HIDDEN_");
  });

  it("preserves an exact id query when an inaccessible namesake follows", async () => {
    const result = await handleSkillsCommand(input(new InMemoryHubStore(fixture("deprecated")), {
      flags: { query: "skill_readable" },
      argv: ["skill-find", "--query", "skill_readable"]
    })) as { skills: Array<{ id: string; basis: string[] }> };
    expect(result.skills).toEqual([expect.objectContaining({ id: "skill_readable", basis: expect.arrayContaining(["exact"]) })]);
  });

  it("gates targeted candidates even when their bodies are absent from the snapshot", async () => {
    const dataset = fixture("deprecated");
    const candidates = dataset.skills;
    dataset.skills = [];
    class TargetedReadStore extends InMemoryHubStore {
      async listSkillBodiesTargeted() { return { candidates }; }
    }
    const runtimeStore = new TargetedReadStore(dataset);
    const result = await handleSkillsCommand(input(runtimeStore)) as { skills: Array<{ id: string }> };
    expect(result.skills.map((row) => row.id)).toEqual(["skill_readable"]);
    expect(runtimeStore.snapshot().skills).toEqual([]);
  });

  it.each([false, true])("keeps existing last-wins precedence for eligible namesakes with reversed order=%s", async (reverse) => {
    const dataset = createDemoDataset();
    dataset.skills = [skill(), skill({ id: "skill_global", projectId: undefined })];
    if (reverse) dataset.skills.reverse();
    const result = await handleSkillsCommand(input(new InMemoryHubStore(dataset))) as { skills: Array<{ id: string }> };
    expect(result.skills.map((row) => row.id)).toEqual([dataset.skills.at(-1)!.id]);
  });

  it("preserves the existing local-file override for a readable hub namesake", async () => {
    const homeDir = home();
    const path = join(homeDir, ".agents", "skills", SLUG);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "SKILL.md"), `---\nname: ${SLUG}\ndescription: LOCAL_OVERRIDE_DESCRIPTION\n---\n\n# Quartz Ledger Rotation\n\nUse the local procedure.\n`);
    const dataset = createDemoDataset();
    dataset.skills = [skill()];
    const result = await handleSkillsCommand(input(new InMemoryHubStore(dataset), { flags: { homeDir } })) as {
      skills: Array<{ id: string; description: string }>
    };
    expect(result.skills).toEqual([expect.objectContaining({ id: expect.stringMatching(/^local_/), description: "LOCAL_OVERRIDE_DESCRIPTION" })]);
    expect(result.skills[0]).not.toHaveProperty("body");
  });
});

it("keeps dashed and spaced source CLI searches consistent with skill-list on a real JSONL store", async () => {
  const dir = home();
  const journal = join(dir, "events.jsonl");
  const store = new JsonlHubStore(createDemoDataset(), journal);
  // A live row and its retained history are legal store writes, not malformed fixtures.
  store.appendSkillCandidate(skill());
  store.appendSkillCandidate(skill({ id: "skill_history", status: "deprecated" }));
  const before = readFileSync(journal);
  const env = {
    SERAI_STORE_PATH: journal,
    SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "deterministic"
  };
  const args = ["--query", SLUG, "--actor", ACTOR, "--surface", "codex", "--homeDir", dir, "--limit", "1", "--json"];
  const listed = await runHub(["skill-list", ...args], env);
  expect(listed.code, listed.stderr).toBe(0);
  expect(JSON.parse(listed.stdout).skills.map((row: { id: string }) => row.id)).toEqual(["skill_readable"]);
  for (const verb of [["skill-find"], ["skill", "find"]]) {
    const found = await runHub([...verb, ...args], env);
    expect(found.code, found.stderr).toBe(0);
    expect(JSON.parse(found.stdout).skills.map((row: { id: string }) => row.id)).toEqual(["skill_readable"]);
  }
  expect(readFileSync(journal)).toEqual(before);
});
