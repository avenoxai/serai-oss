import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDemoDataset, InMemoryHubStore, type ImportSurface } from "@serai/core";

import { handleSkillsCommand, type SkillsCommandInput } from "../src/handlers/skills.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const NOW = "2026-09-12T04:00:00.000Z";
const SESSION = "session_w2a";
/** A slug that exists in the demo dataset, so a legal rate has something real to land on. */
const KNOWN_SLUG = "serai-agent-bootstrap";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SAVE_BODY = [
  "---",
  "name: lane teardown check",
  "description: Tear down a fleet lane worktree only after the push landed.",
  "---",
  "",
  "# Lane teardown",
  "",
  "1. Confirm the push landed.",
  "2. Remove the worktree."
].join("\n");

function input(overrides: Partial<SkillsCommandInput>): SkillsCommandInput {
  const { flags: overrideFlags, ...rest } = overrides;
  return {
    command: "skill",
    flags: { homeDir: makeTempDir("serai-skill-argv-home-"), ...(overrideFlags ?? {}) },
    runtimeStore: new InMemoryHubStore(createDemoDataset()),
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    argv: [],
    requireActorForCommand: (actorId, command) => {
      if (!actorId) throw new Error(`${command} requires an actor; pass --actor or use a bound agent token/surface.`);
      return actorId;
    },
    assertImportSurface: (value) => value as ImportSurface,
    persistSkillForgeEvaluation: (result) => result,
    flushRuntimeStore: async () => undefined,
    ...rest
  };
}

function scopedSkillCount(store: InMemoryHubStore): number {
  return store
    .snapshot()
    .skills.filter((skill) => skill.workspaceId === WS && (skill.scope === "global" || skill.projectId === PROJECT)).length;
}

type Refusal = {
  saved?: boolean;
  recorded?: boolean;
  decision?: string;
  error?: { code: string; token?: string; message: string; hint?: string };
};

describe("SKR-34 — `skill save` refuses a positional it cannot place", () => {
  it("names the dropped token instead of falling back to the frontmatter name", async () => {
    const homeDir = makeTempDir("serai-skill-argv-save-");
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const before = scopedSkillCount(runtimeStore);

    // The live shape: the agent put the body flag first and the slug last. Before the guard this
    // saved the body under the frontmatter slug `lane-teardown-check`, not under `my-slug`.
    const result = (await handleSkillsCommand(input({
      command: "skill:save",
      runtimeStore,
      flags: { homeDir, content: SAVE_BODY, triggerReason: "Repeated lane teardown mistakes.", now: NOW },
      argv: ["skill", "save", "--content", SAVE_BODY, "my-slug"]
    }))) as Refusal;

    expect(result.saved).toBe(false);
    expect(result.decision).toBe("refused");
    expect(result.error?.code).toBe("positional_after_flag");
    expect(result.error?.token).toBe("my-slug");
    expect(result.error?.message).toContain('"my-slug"');
    expect(result.error?.hint).toContain("hub skill save <slug> --content <text>");
    // Total refusal: no hub row, no file, on either slug.
    expect(scopedSkillCount(runtimeStore)).toBe(before);
    expect(existsSync(join(homeDir, ".agents", "skills", "my-slug", "SKILL.md"))).toBe(false);
    expect(existsSync(join(homeDir, ".agents", "skills", "lane-teardown-check", "SKILL.md"))).toBe(false);
  });

  it.each([
    ["a valueless flag before the slug", ["skill", "save", "--json", "my-slug"], "my-slug"],
    ["an `=`-spelled flag before the slug", ["skill", "save", `--content=${SAVE_BODY}`, "my-slug"], "my-slug"],
    ["a trailing token after a value flag", ["skill", "save", "my-slug", "--triggerReason", "why", "extra"], "extra"]
  ])("refuses %s", async (_label, argv, token) => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const before = scopedSkillCount(runtimeStore);

    const result = (await handleSkillsCommand(input({
      command: "skill:save",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-argv-save-each-"), content: SAVE_BODY, triggerReason: "Repeated lane teardown mistakes.", now: NOW },
      argv
    }))) as Refusal;

    expect(result.error?.code).toBe("positional_after_flag");
    expect(result.error?.token).toBe(token);
    expect(scopedSkillCount(runtimeStore)).toBe(before);
  });

  it("refuses before reading --contentFile, so a stray token never consumes stdin", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = (await handleSkillsCommand(input({
      command: "skill:save",
      runtimeStore,
      // `--contentFile` points at a path that does not exist: reaching the read would throw ENOENT.
      flags: { homeDir: makeTempDir("serai-skill-argv-stdin-"), contentFile: join(tmpdir(), "serai-absent-skill-body.md"), now: NOW },
      argv: ["skill", "save", "--contentFile", "-", "my-slug"]
    }))) as Refusal;

    expect(result.error?.code).toBe("positional_after_flag");
    expect(result.error?.token).toBe("my-slug");
  });

  it("still parses the legal form with the slug first", async () => {
    const homeDir = makeTempDir("serai-skill-argv-save-legal-");
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = (await handleSkillsCommand(input({
      command: "skill:save",
      runtimeStore,
      flags: { homeDir, content: SAVE_BODY, triggerReason: "Repeated lane teardown mistakes.", now: NOW },
      argv: ["skill", "save", "lane-teardown-check", "--content", SAVE_BODY, "--triggerReason", "Repeated lane teardown mistakes."]
    }))) as { saved: boolean; slug: string; path: string };

    expect(result.saved).toBe(true);
    expect(result.slug).toBe("lane-teardown-check");
    expect(readFileSync(result.path, "utf8")).toContain("# Lane teardown");
  });
});

describe("SKR-34 — `skill rate` refuses a positional it cannot place", () => {
  it("names the dropped token and records no outcome", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());
    const before = runtimeStore.snapshot().skillOutcomeEvents.length;

    const result = (await handleSkillsCommand(input({
      command: "skill:rate",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-argv-rate-"), session: SESSION, now: NOW },
      argv: ["skill", "rate", "--why", "t", KNOWN_SLUG, "misled"]
    }))) as Refusal;

    expect(result.recorded).toBe(false);
    expect(result.error?.code).toBe("positional_after_flag");
    expect(result.error?.token).toBe(KNOWN_SLUG);
    expect(result.error?.hint).toContain("hub skill rate <slug> misled|stale");
    expect(runtimeStore.snapshot().skillOutcomeEvents.length).toBe(before);
  });

  it("still records the legal form with the flags last", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = (await handleSkillsCommand(input({
      command: "skill:rate",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-argv-rate-legal-"), session: SESSION, why: "The conductor flag is gone.", now: NOW },
      argv: ["skill", "rate", KNOWN_SLUG, "stale", "--why", "The conductor flag is gone."]
    }))) as { recorded: boolean; outcome: string; why?: string };

    expect(result.recorded).toBe(true);
    expect(result.outcome).toBe("stale");
    expect(result.why).toBe("The conductor flag is gone.");
  });

  it("still takes the why from the third positional when no flag precedes it", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = (await handleSkillsCommand(input({
      command: "skill:rate",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-argv-rate-why-"), session: SESSION, now: NOW },
      argv: ["skill", "rate", KNOWN_SLUG, "stale", "The conductor flag is gone."]
    }))) as { recorded: boolean; why?: string };

    expect(result.recorded).toBe(true);
    expect(result.why).toBe("The conductor flag is gone.");
  });

  it("still tolerates an unlisted value flag after the positionals", async () => {
    // The SKILL_VALUE_FLAGS set is not consulted by this guard, so `--runId run_123` must remain a
    // flag with a value and must not be reported as a stray positional.
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = (await handleSkillsCommand(input({
      command: "skill:rate",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-argv-rate-runid-"), session: SESSION, now: NOW },
      argv: ["skill", "rate", KNOWN_SLUG, "misled", "--runId", "run_123"]
    }))) as { recorded: boolean; why?: string };

    expect(result.recorded).toBe(true);
    expect(result.why).toBeUndefined();
  });
});

describe("SKR-34 — the guard is scoped to the leading-positional verbs", () => {
  it("leaves the legacy dashed grammar (`skill-get --name x <slug>`) alone", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = (await handleSkillsCommand(input({
      command: "skill-get",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-argv-get-") },
      argv: ["skill-get", "--surface", "codex", KNOWN_SLUG]
    }))) as { skill?: { name: string }; error?: { code: string } };

    expect(result.error?.code).not.toBe("positional_after_flag");
    // The legacy scan skips the value of a SKILL_VALUE_FLAGS token, so the slug still resolves.
    expect(result.skill?.name).toBeTruthy();
  });
});

describe("SKR-47 — the bare `skill` verb refuses a positional it cannot place", () => {
  it("names the dropped token instead of silently printing the sub-verb index", async () => {
    // `hub skill --json <slug>` used to drop the slug in flag land, leaving neither a request nor a
    // query, so the verb answered the index — a silently WRONG answer to a load the caller typed.
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = (await handleSkillsCommand(input({
      command: "skill",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-argv-bare-"), json: true },
      argv: ["skill", "--json", KNOWN_SLUG]
    }))) as Refusal & { verb?: string; mode?: string; found?: boolean };

    expect(result.error?.code).toBe("positional_after_flag");
    expect(result.error?.token).toBe(KNOWN_SLUG);
    expect(result.error?.message).toContain(KNOWN_SLUG);
    expect(result.error?.hint).toContain("hub skill");
    // A refusal, not a degraded read: no load and no search happened.
    expect(result.found).toBe(false);
    expect(result.mode).toBeUndefined();
  });

  it("refuses before the read rather than answering the sub-verb index", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = (await handleSkillsCommand(input({
      command: "skill",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-argv-bare-index-"), json: true },
      argv: ["skill", "--json", "deploy"]
    }))) as Refusal & { verbs?: unknown; mode?: string };

    expect(result.error?.code).toBe("positional_after_flag");
    // The index payload is what the drop used to produce; it must not be the answer any more.
    expect(result.verbs).toBeUndefined();
  });

  it("still loads a slug typed in the published order", async () => {
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = (await handleSkillsCommand(input({
      command: "skill",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-argv-bare-legal-") },
      argv: ["skill", KNOWN_SLUG, "--json"]
    }))) as Refusal & { mode?: string; found?: boolean };

    expect(result.error?.code).not.toBe("positional_after_flag");
    expect(result.mode).toBe("load");
    expect(result.found).toBe(true);
  });

  it("still tolerates a value flag carrying its own argument after the positional", async () => {
    // `--limit 5` is a flag with a value, not a stray positional: under-detection is this guard's
    // safe failure mode, and manufacturing a refusal for a legal call is not.
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = (await handleSkillsCommand(input({
      command: "skill",
      runtimeStore,
      flags: { homeDir: makeTempDir("serai-skill-argv-bare-limit-"), limit: 5 },
      argv: ["skill", "deploy", "--limit", "5"]
    }))) as Refusal & { mode?: string };

    expect(result.error?.code).not.toBe("positional_after_flag");
    expect(result.mode).toBe("search");
  });
});
