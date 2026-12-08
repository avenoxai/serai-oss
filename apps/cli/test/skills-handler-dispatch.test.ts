import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createDemoDataset,
  createResourceMarking,
  createSkillCandidate,
  InMemoryHubStore,
  type ImportSurface,
  type SkillCurationPlan,
  type SkillForgeCluster
} from "@serai/core";
import { handleSkillsCommand, type SkillsCommandInput } from "../src/handlers/skills.js";

// A-CLI-05 pins. `handleSkillsCommand` routes 26 verbs plus the six A14 `skill <sub>` delegate
// labels. These tests pin the dispatcher's externally observable contract — every label the CLI
// entrypoint routes here is accepted, an unknown label throws the exact unsupported-verb error,
// and the JSON of the verbs no other direct test executes — so the dispatcher's internal shape
// can change without the behaviour moving.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const NOW = "2026-10-02T12:00:00.000Z";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

function input(overrides: Partial<SkillsCommandInput>): SkillsCommandInput {
  const { flags: overrideFlags, ...rest } = overrides;
  return {
    command: "skill-list",
    flags: { homeDir: makeTempDir("serai-skills-dispatch-home-"), ...(overrideFlags ?? {}) },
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

/**
 * Every `case` label the CLI entrypoint routes into `handleSkillsCommand`, read from the source so
 * the matrix below follows the real dispatch rather than a hand copy of it. A case group is the run
 * of `case "<label>":` lines (comments allowed between them) directly above each
 * `return handleSkillsCommand(` call (or its lazy `return (await import("./handlers/skills.js")).handleSkillsCommand(` form).
 */
function labelsRoutedToSkillsHandler(): string[] {
  const indexSource = readFileSync(fileURLToPath(new URL("../src/index.ts", import.meta.url)), "utf8");
  const lines = indexSource.split("\n");
  const labels: string[] = [];
  lines.forEach((line, index) => {
    // Eager `return handleSkillsCommand(` or the lazy dispatch-time load (C-CLI-lazy-handler-modules).
    if (!/^return (?:\(await import\("\.\/handlers\/skills\.js"\)\)\.)?handleSkillsCommand\(/.test(line.trim())) return;
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      const text = lines[cursor]!.trim();
      if (text === "" || text.startsWith("//")) continue;
      const match = /^case "([^"]+)":$/.exec(text);
      if (!match) break;
      labels.push(match[1]!);
    }
  });
  return [...new Set(labels)].sort();
}

/** The 26 handler verbs and the six A14 delegate labels the entrypoint routes today. */
const ROUTED_SKILL_LABELS = [
  "record-contribution",
  "enrichment-feedback",
  "skill",
  "add-skill",
  "skill:save",
  "skill:rate",
  "skill-get",
  "skill-use",
  "skill-apply",
  "skill-list",
  "skill-find",
  "skill-forge",
  "skill-forge-aggregate",
  "skill-forge-feedback",
  "skill-forge-dismiss",
  "skill-curation",
  "skill-doctor",
  "skill-improvements:list",
  "skill-improvements",
  "skill-improvements:resolve",
  "gardener-run",
  "skill-validate",
  "skill-merge",
  "skill-install",
  "sync-skills",
  "skill-embed-backfill",
  "skill:get",
  "skill:find",
  "skill:list",
  "skill:forge",
  "skill:doctor",
  "skill:sync"
] as const;

const UNSUPPORTED = /^Unsupported skills command: /;

async function outcome(run: Promise<unknown>): Promise<{ ok: true; value: unknown } | { ok: false; error: Error }> {
  try {
    return { ok: true, value: await run };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error : new Error(String(error)) };
  }
}

describe("handleSkillsCommand dispatch", () => {
  it("reads a non-trivial routed label set from the entrypoint", () => {
    const routed = labelsRoutedToSkillsHandler();
    // Guards the parser itself: an empty or partial parse would make the matrix below vacuous.
    expect(routed).toEqual(expect.arrayContaining([...ROUTED_SKILL_LABELS]));
  });

  it.each(labelsRoutedToSkillsHandler())("accepts the routed label %s (never the unsupported-verb error)", async (command) => {
    const result = await outcome(handleSkillsCommand(input({
      command,
      // A stub sync runner keeps `sync-skills` / `skill sync` off the real disk/hub path; a
      // non-transient error is rethrown verbatim, which is all this routing check needs.
      syncSkillsRunner: async () => {
        throw new Error("sync stub: not a transient failure");
      }
    })));
    if (!result.ok) expect(result.error.message).not.toMatch(UNSUPPORTED);
  });

  it("throws the exact unsupported-verb error for an unknown label", async () => {
    await expect(handleSkillsCommand(input({ command: "skill-nonexistent" }))).rejects.toThrow(
      /^Unsupported skills command: skill-nonexistent$/
    );
  });

  it.each(["toString", "hasOwnProperty", "valueOf", "constructor", "__proto__"])(
    "never resolves the Object.prototype member %s as a verb handler",
    async (command) => {
      await expect(handleSkillsCommand(input({ command }))).rejects.toThrow(UNSUPPORTED);
    }
  );
});

describe("skill-curation", () => {
  it("returns the curation plan for the bound scope, echoing the lifecycle thresholds it was given", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const plan = await handleSkillsCommand(input({
      command: "skill-curation",
      flags: { staleAfterDays: 30, archiveAfterDays: 90 }
    })) as SkillCurationPlan;
    expect(Object.keys(plan).sort()).toEqual(["actions", "generatedAt", "policy", "projectId", "summary", "workspaceId"]);
    expect(plan.generatedAt).toBe(NOW);
    expect(plan.workspaceId).toBe(WS);
    expect(plan.projectId).toBe(PROJECT);
    expect(plan.policy).toMatchObject({
      humanAuthoredSkillsUntouched: true,
      pinnedUntouched: true,
      deleteNeverAutomatic: true,
      staleAfterDays: 30,
      archiveAfterDays: 90
    });
    expect(plan.actions.length).toBeGreaterThan(0);
    // The summary counts are derived from the actions, never independent numbers.
    expect(plan.summary.stale).toBe(plan.actions.filter((action) => action.type === "mark-stale").length);
    expect(plan.summary.archive).toBe(plan.actions.filter((action) => action.type === "archive").length);
    expect(plan.summary.mergeCandidates).toBe(plan.actions.filter((action) => action.type === "merge-into-umbrella").length);
  });

  it("does not name another seat's private skill in the plan", async () => {
    const dataset = createDemoDataset();
    const privateSkill = createSkillCandidate({
      id: "skill_cli_private_curation",
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      name: "Private Curation Runbook",
      description: "Owner-only procedure that curation must not name to another seat.",
      triggerReason: "Private curation task.",
      draftContent: "# Private Curation Runbook\n\nOwner-only body.",
      status: "active",
      origin: "agent"
    });
    dataset.skills.push(privateSkill);
    dataset.resourceMarkings.push(createResourceMarking({
      workspaceId: WS,
      projectId: PROJECT,
      resourceKind: "skill",
      resourceId: privateSkill.id,
      audience: "seat-private",
      seatOwnerId: "user_avenox",
      createdBy: ACTOR
    }));
    const runtimeStore = new InMemoryHubStore(dataset);
    const planFor = async (actorId: string) => await handleSkillsCommand(input({
      command: "skill-curation",
      flags: { staleAfterDays: 30, archiveAfterDays: 90 },
      runtimeStore,
      actorId
    })) as SkillCurationPlan;

    expect((await planFor("agent_readonly")).actions.filter((action) => action.skillId === privateSkill.id)).toEqual([]);
    expect((await planFor(ACTOR)).actions.filter((action) => action.skillId === privateSkill.id).length).toBeGreaterThan(0);
  });

  it("still plans a workspace-shared skill for another seat", async () => {
    const dataset = createDemoDataset();
    const sharedSkill = createSkillCandidate({
      id: "skill_cli_shared_curation",
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      name: "Shared Curation Runbook",
      description: "Workspace-shared procedure every seat may read.",
      triggerReason: "Shared curation task.",
      draftContent: "# Shared Curation Runbook\n\nShared body.",
      status: "active",
      origin: "agent"
    });
    dataset.skills.push(sharedSkill);
    dataset.resourceMarkings.push(createResourceMarking({
      workspaceId: WS,
      projectId: PROJECT,
      resourceKind: "skill",
      resourceId: sharedSkill.id,
      audience: "workspace-shared",
      seatOwnerId: "user_avenox",
      createdBy: ACTOR
    }));
    const plan = await handleSkillsCommand(input({
      command: "skill-curation",
      flags: { staleAfterDays: 30, archiveAfterDays: 90 },
      runtimeStore: new InMemoryHubStore(dataset),
      actorId: "agent_readonly"
    })) as SkillCurationPlan;
    expect(plan.actions.some((action) => action.skillId === sharedSkill.id)).toBe(true);
  });

  it("passes caller thresholds through numerically", async () => {
    const plan = await handleSkillsCommand(input({
      command: "skill-curation",
      flags: { staleAfterDays: "7", archiveAfterDays: "30" }
    })) as SkillCurationPlan;
    expect(plan.policy.staleAfterDays).toBe(7);
    expect(plan.policy.archiveAfterDays).toBe(30);
  });
});

describe("skill-merge", () => {
  const TARGETS = "skill_serai_agent_bootstrap,skill_serai_skill_forge";
  const MERGED_BODY = [
    "---",
    "name: serai-umbrella",
    "description: Bootstrap a Serai session and close it out through Skill Forge.",
    "---",
    "# Serai umbrella",
    "",
    "Run session-start once, do the work, then close out with hook-stop and Skill Forge.",
    ""
  ].join("\n");
  const baseFlags = {
    targets: TARGETS,
    name: "Serai Umbrella",
    description: "Bootstrap a Serai session and close it out through Skill Forge.",
    content: MERGED_BODY
  };

  it.each([
    [{ ...baseFlags, targets: undefined }, /^skill-merge requires --targets a,b with at least two skill ids\.$/],
    [{ ...baseFlags, targets: "skill_serai_agent_bootstrap" }, /^skill-merge requires --targets a,b with at least two skill ids\.$/],
    [{ ...baseFlags, name: undefined }, /^skill-merge requires --name\.$/],
    [{ ...baseFlags, description: undefined }, /^skill-merge requires --description\.$/],
    [{ ...baseFlags, content: undefined }, /^skill-merge requires --content or --contentFile\.$/]
  ])("refuses an incomplete merge before any write (%#)", async (flags, message) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().skills.length;
    await expect(handleSkillsCommand(input({ command: "skill-merge", runtimeStore: store, flags }))).rejects.toThrow(message);
    expect(store.snapshot().skills).toHaveLength(before);
  });

  it("returns the stale recommendation and writes nothing when the read revision is behind", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().skills.length;
    const result = await handleSkillsCommand(input({
      command: "skill-merge",
      runtimeStore: store,
      flags: { ...baseFlags, recommendationId: "cluster_forge_repeat", expectedRevision: 7 }
    })) as { status: string; expectedRevision: number; actualRevision: number; recommendation: SkillForgeCluster };
    expect(result.status).toBe("stale_recommendation");
    expect(result.expectedRevision).toBe(7);
    expect(result.actualRevision).toBe(0);
    expect(result.recommendation.id).toBe("cluster_forge_repeat");
    expect(store.snapshot().skills).toHaveLength(before);
  });

  it("merges the targets into one umbrella skill read from --contentFile and advances the recommendation", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const contentFile = join(makeTempDir("serai-skills-dispatch-merge-"), "SKILL.md");
    writeFileSync(contentFile, MERGED_BODY, "utf8");
    const result = await handleSkillsCommand(input({
      command: "skill-merge",
      runtimeStore: store,
      flags: { ...baseFlags, content: undefined, contentFile, recommendationId: "cluster_forge_repeat", expectedRevision: 0 }
    })) as {
      candidate: { id: string; name: string };
      deprecatedSources: Array<{ id: string }>;
      receipt: { toolName: string; status: string };
    };
    expect(result.candidate.name).toBe("Serai Umbrella");
    expect(result.deprecatedSources.map((source) => source.id).sort()).toEqual(TARGETS.split(",").sort());
    expect(result.receipt).toMatchObject({ toolName: "hub_merge_skills", status: "executed" });
    const after = store.snapshot();
    expect(after.skills.some((skill) => skill.id === result.candidate.id)).toBe(true);
    const cluster = after.skillForgeClusters.find((item) => item.id === "cluster_forge_repeat");
    expect(cluster?.revision ?? 0).toBeGreaterThan(0);
  });
});

describe("skill-forge-dismiss", () => {
  it("requires a recommendation id", async () => {
    await expect(handleSkillsCommand(input({
      command: "skill-forge-dismiss",
      flags: { signalKind: "tool-sequence" }
    }))).rejects.toThrow(/^skill-forge-dismiss requires --clusterId or --resourceId\.$/);
  });

  it("returns the stale recommendation without recording feedback when the read revision is behind", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const feedbackBefore = store.snapshot().skillForgeFeedback.length;
    const result = await handleSkillsCommand(input({
      command: "skill-forge-dismiss",
      runtimeStore: store,
      flags: { clusterId: "cluster_forge_repeat", expectedRevision: 3, signalKind: "tool-sequence", reason: "ignored-dashboard" }
    })) as { status: string; expectedRevision: number; actualRevision: number };
    expect(result).toMatchObject({ status: "stale_recommendation", expectedRevision: 3, actualRevision: 0 });
    expect(store.snapshot().skillForgeFeedback).toHaveLength(feedbackBefore);
  });

  it("dismisses by --resourceId, records feedback, and advances the recommendation revision", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await handleSkillsCommand(input({
      command: "skill-forge-dismiss",
      runtimeStore: store,
      flags: { resourceId: "cluster_forge_repeat", expectedRevision: 0, signalKind: "tool-sequence", reason: "ignored-dashboard" }
    })) as { dismissed: boolean; recommendationId: string; feedback: { clusterId: string; verdict: string; reasonCode: string } };
    expect(result.dismissed).toBe(true);
    expect(result.recommendationId).toBe("cluster_forge_repeat");
    expect(result.feedback).toMatchObject({ clusterId: "cluster_forge_repeat", verdict: "ignored", reasonCode: "ignored-dashboard" });
    const after = store.snapshot();
    expect(after.skillForgeFeedback.some((row) => row.clusterId === "cluster_forge_repeat" && row.verdict === "ignored")).toBe(true);
    expect(after.skillForgeClusters.find((item) => item.id === "cluster_forge_repeat")?.revision ?? 0).toBeGreaterThan(0);
  });
});
