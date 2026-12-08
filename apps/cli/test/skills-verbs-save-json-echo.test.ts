import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createDemoDataset,
  InMemoryHubStore,
  skillContentDigest,
  type ImportSurface,
  type SkillCandidate
} from "@serai/core";

import { handleSkillsCommand, type SkillsCommandInput } from "../src/handlers/skills.js";

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const NOW = "2026-09-12T04:00:00.000Z";
/** Mirrors `SKILL_SAVE_DRAFT_CONTENT_ECHO_LIMIT` in the handler. */
const ECHO_LIMIT = 200;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function input(overrides: Partial<SkillsCommandInput>): SkillsCommandInput {
  const { flags: overrideFlags, ...rest } = overrides;
  return {
    command: "skill:save",
    flags: { homeDir: makeTempDir("serai-skill-echo-home-"), ...(overrideFlags ?? {}) },
    runtimeStore: new InMemoryHubStore(createDemoDataset()),
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    argv: ["skill", "save", "lane-teardown-check"],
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

/**
 * A body near the authoring budget (`SKILL_BODY_REJECT_TOKENS` = 5,000 tokens ≈ 20 KB), built from
 * ordinary prose so the trust scanner has nothing to block on. This is the size the CLI used to
 * print straight back into the agent's context window.
 */
function largeBody(): string {
  const step = "1. Confirm the push landed before removing the worktree, then prune the branch.";
  return [
    "---",
    "name: lane teardown check",
    "description: Tear down a fleet lane worktree only after the push landed.",
    "---",
    "",
    "# Lane teardown",
    "",
    ...Array.from({ length: 200 }, () => step)
  ].join("\n");
}

type SaveEcho = {
  saved: boolean;
  slug: string;
  skillId: string;
  path: string;
  selfService?: {
    resource?: SkillCandidate & {
      draftContentTruncated?: boolean;
      draftContentLength?: number;
      draftContentEchoLimit?: number;
    };
  };
};

describe("SKR-39(b) — `hub skill save --json` stops echoing the whole authored body", () => {
  it("caps the echoed draftContent, keeps contentSha, and leaves the stored row whole", async () => {
    const body = largeBody();
    expect(body.length).toBeGreaterThan(10_000);
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = (await handleSkillsCommand(input({
      runtimeStore,
      flags: {
        homeDir: makeTempDir("serai-skill-echo-large-"),
        content: body,
        triggerReason: "Repeated lane teardown mistakes.",
        now: NOW
      }
    }))) as SaveEcho;

    expect(result.saved).toBe(true);
    const resource = result.selfService?.resource;
    expect(resource).toBeTruthy();
    expect(resource!.draftContent).toHaveLength(ECHO_LIMIT);
    expect(resource!.draftContent).toBe(body.slice(0, ECHO_LIMIT));
    expect(resource!.draftContentTruncated).toBe(true);
    expect(resource!.draftContentLength).toBe(body.length);
    expect(resource!.draftContentEchoLimit).toBe(ECHO_LIMIT);
    // The digest the hub composed over the FULL body survives the cap — that, not the prefix, is
    // what proves which bytes landed.
    expect((resource!.evidence as Record<string, unknown>).contentSha).toBe(skillContentDigest(body));

    // The CLI's answer is bounded even though the body is not.
    const payload = JSON.stringify(result);
    expect(payload.length).toBeLessThan(body.length);
    expect(payload).not.toContain(body.slice(-200));

    // Core is untouched: the stored candidate still carries every byte the agent authored.
    const stored = runtimeStore.snapshot().skills.find((skill) => skill.id === result.skillId);
    expect(stored?.draftContent).toBe(body);
  });

  it("leaves a body under the cap byte-identical", async () => {
    const body = [
      "---",
      "name: lane teardown check",
      "description: Tear down a fleet lane worktree only after the push landed.",
      "---",
      "",
      "# Lane teardown",
      "",
      "1. Confirm the push landed."
    ].join("\n");
    expect(body.length).toBeLessThan(ECHO_LIMIT);
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    const result = (await handleSkillsCommand(input({
      runtimeStore,
      flags: {
        homeDir: makeTempDir("serai-skill-echo-small-"),
        content: body,
        triggerReason: "Repeated lane teardown mistakes.",
        now: NOW
      }
    }))) as SaveEcho;

    expect(result.selfService?.resource?.draftContent).toBe(body);
    expect(result.selfService?.resource?.draftContentTruncated).toBeUndefined();
  });

  it("returns the update branch untouched — it never carried a selfService body at all", async () => {
    const body = largeBody();
    const homeDir = makeTempDir("serai-skill-echo-update-");
    const runtimeStore = new InMemoryHubStore(createDemoDataset());

    await handleSkillsCommand(input({
      runtimeStore,
      flags: { homeDir, content: body, triggerReason: "Repeated lane teardown mistakes.", now: NOW }
    }));
    const second = (await handleSkillsCommand(input({
      runtimeStore,
      flags: { homeDir, content: `${body}\n2. Prune.`, now: "2026-09-12T05:00:00.000Z" }
    }))) as SaveEcho & { mode?: string };

    expect(second.mode).toBe("updated");
    expect(second.selfService).toBeUndefined();
    const stored = runtimeStore.snapshot().skills.find((skill) => skill.id === second.skillId);
    expect(stored?.draftContent).toBe(`${body}\n2. Prune.`);
  });
});
