import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent, loadedSkillNamesFromToolCall } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import { createReceipt } from "../src/receipt.js";
import {
  createReceiptLinkedSkillApplicationCheckpoint,
  createSkillLoadAttributionEvent,
  projectSkillAttribution
} from "../src/skill-attribution.js";
import {
  planSkillHintOfferOutcomes,
  projectSkillAttentionRecords,
  skillHintOfferStats
} from "../src/skill-forge/usage.js";
import { skillHintIgnoreDerate, skillRankingSignals } from "../src/skill-ranking.js";
import { createSkillCandidate } from "../src/skills.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HubDataset, SkillUsageRecord } from "../src/types.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

const bootstrap = { skillId: "skill_serai_agent_bootstrap", name: "serai-agent-bootstrap", slug: "serai-agent-bootstrap" };
const forge = { skillId: "skill_serai_skill_forge", name: "serai-skill-forge", slug: "serai-skill-forge" };

type LoadedSkillMetadata = { sourceKind: string; name: string; slug: string };

function loadedSkillsFrom(metadata: Record<string, unknown> | undefined): LoadedSkillMetadata[] {
  const loaded = metadata?.loadedSkillSources;
  expect(Array.isArray(loaded)).toBe(true);
  return loaded as LoadedSkillMetadata[];
}


function usageRecord(overrides: Partial<SkillUsageRecord> = {}): SkillUsageRecord {
  return {
    id: "usage_skill_demo",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    skillId: "skill_demo",
    name: "demo-skill",
    origin: "agent",
    lifecycleState: "active",
    agentCreated: true,
    pinned: false,
    viewCount: 0,
    useCount: 0,
    patchCount: 0,
    createdAt: "2026-06-11T00:00:00.000Z",
    updatedAt: "2026-06-11T00:00:00.000Z",
    ...overrides
  };
}

// ---------------------------------------------------------------------------
// A. loadedSkillNames derivation from the session's own tool calls
// ---------------------------------------------------------------------------
describe("loadedSkillNamesFromToolCall (P4a)", () => {
  it("reads the native Skill tool argument under several aliases", () => {
    expect(loadedSkillNamesFromToolCall("Skill", { command: "serai-skill-forge" })).toEqual(["serai-skill-forge"]);
    expect(loadedSkillNamesFromToolCall("skill", { skill: "audit" })).toEqual(["audit"]);
    expect(loadedSkillNamesFromToolCall("Skill", { name: "commit" })).toEqual(["commit"]);
  });

  it("derives the slug from a skill-body Read across skill roots and casings", () => {
    expect(loadedSkillNamesFromToolCall("Read", { file_path: "/repo/.agents/skills/serai-agent-bootstrap/SKILL.md" }))
      .toEqual(["serai-agent-bootstrap"]);
    expect(loadedSkillNamesFromToolCall("Read", { file_path: ".claude/skills/deep-research/skill.md" }))
      .toEqual(["deep-research"]);
    expect(loadedSkillNamesFromToolCall("Read", { file_path: "C:\\repo\\.codex\\skills\\ops\\SKILL.md" }))
      .toEqual(["ops"]);
  });

  it("returns nothing for non-skill tool calls or unrelated reads", () => {
    expect(loadedSkillNamesFromToolCall("Bash", { command: "ls" })).toEqual([]);
    expect(loadedSkillNamesFromToolCall("Read", { file_path: "/repo/src/index.ts" })).toEqual([]);
    expect(loadedSkillNamesFromToolCall(undefined, { command: "serai" })).toEqual([]);
    expect(loadedSkillNamesFromToolCall("Read", { file_path: "/repo/.agents/skills/only-a-folder/README.md" })).toEqual([]);
  });

  // LOAD-REGRESSION-0925: editing a SKILL.md is authoring, not loading. Live 2026-09-24 15:43Z, three
  // `Edit` calls on a lane worktree's `.agents/skills/<slug>/SKILL.md` were recorded as
  // `skill_body_read` loads; the native-load ledger then minted phantom load rows for the session,
  // and the genuine `Skill`-tool load of the same skill at 2026-09-25 03:12Z was folded into them
  // as `alreadyRecorded`.
  it.each([
    ["Edit", { file_path: "/lane/.agents/skills/serai-skill-forge/SKILL.md", old_string: "a", new_string: "b" }],
    ["MultiEdit", { file_path: "/lane/.agents/skills/serai-skill-forge/SKILL.md", edits: [] }],
    ["Write", { file_path: "/home/u/.claude/skills/serai-skill-forge/SKILL.md", content: "---" }],
    ["NotebookEdit", { notebook_path: "/lane/.agents/skills/serai-skill-forge/SKILL.md", new_source: "x" }],
    ["write_file", { path: "/lane/.agents/skills/serai-skill-forge/SKILL.md", content: "---" }],
    ["edit_file", { path: "/lane/.codex/skills/serai-skill-forge/SKILL.md" }],
    ["apply_patch", { path: "/lane/.agents/skills/serai-skill-forge/SKILL.md" }],
    ["mcp__filesystem__write_file", { path: "/lane/.agents/skills/serai-skill-forge/SKILL.md", content: "---" }],
    ["str_replace_based_edit_tool", { command: "str_replace", path: "/lane/.agents/skills/serai-skill-forge/SKILL.md" }],
    ["str_replace_based_edit_tool", { command: "create", path: "/lane/.agents/skills/serai-skill-forge/SKILL.md" }],
    // Review F7: Cursor's and Gemini CLI's editor tools.
    ["search_replace", { file_path: "/lane/.agents/skills/serai-skill-forge/SKILL.md", old_string: "a", new_string: "b" }],
    ["replace", { file_path: "/lane/.agents/skills/serai-skill-forge/SKILL.md", old_string: "a", new_string: "b" }]
  ])("does not count an authoring %s on a SKILL.md as a load (%#)", (toolName, toolInput) => {
    expect(loadedSkillNamesFromToolCall(toolName, toolInput)).toEqual([]);
  });

  it.each([
    ["Read", { file_path: "/lane/.agents/skills/serai-skill-forge/SKILL.md" }],
    ["read_file", { path: "/lane/.agents/skills/serai-skill-forge/SKILL.md" }],
    ["mcp__filesystem__read_file", { path: "/lane/.agents/skills/serai-skill-forge/SKILL.md" }],
    ["str_replace_based_edit_tool", { command: "view", path: "/lane/.agents/skills/serai-skill-forge/SKILL.md" }]
  ])("still counts a %s of a SKILL.md body as a load (%#)", (toolName, toolInput) => {
    expect(loadedSkillNamesFromToolCall(toolName, toolInput)).toEqual(["serai-skill-forge"]);
  });
});

describe("PostToolUse capture stamps loaded skills onto the event (P4a)", () => {
  it("stamps a skill-body Read as loadedSkillNames metadata", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_capture",
      eventName: "PostToolUse",
      toolName: "Read",
      toolInput: { file_path: "/repo/.agents/skills/serai-agent-bootstrap/SKILL.md" },
      toolOutput: { content: "loaded" }
    });
    expect(evaluation.event.metadata?.loadedSkillNames).toEqual(["serai-agent-bootstrap"]);
  });

  it("preserves load source taxonomy when explicit reports are merged with native Skill tool evidence", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_native_taxonomy",
      eventName: "PostToolUse",
      toolName: "Skill",
      toolInput: { command: "serai-skill-forge" },
      toolOutput: { content: "loaded" },
      loadedSkillNames: ["serai-agent-bootstrap"]
    });

    expect(evaluation.event.metadata?.loadedSkillNames).toEqual(expect.arrayContaining([
      "serai-agent-bootstrap",
      "serai-skill-forge"
    ]));
    expect(loadedSkillsFrom(evaluation.event.metadata)).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKind: "explicit_report", name: "serai-agent-bootstrap", slug: "serai-agent-bootstrap" }),
      expect.objectContaining({ sourceKind: "native_skill_tool", name: "serai-skill-forge", slug: "serai-skill-forge" })
    ]));
  });

  it("persists skill-body Read load taxonomy through the host hook store", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_body_taxonomy",
      eventName: "PostToolUse",
      toolName: "Read",
      toolInput: { file_path: "/repo/.agents/skills/serai-agent-bootstrap/SKILL.md" },
      toolOutput: { content: "loaded" },
      loadedSkillNames: ["serai-skill-forge"]
    });

    persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId: "sess_body_taxonomy" });

    const persisted = store.snapshot().hookEvents.find((event) => event.id === evaluation.event.id);
    expect(persisted?.metadata?.loadedSkillNames).toEqual(expect.arrayContaining([
      "serai-agent-bootstrap",
      "serai-skill-forge"
    ]));
    expect(loadedSkillsFrom(persisted?.metadata)).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceKind: "explicit_report", name: "serai-skill-forge", slug: "serai-skill-forge" }),
      expect.objectContaining({ sourceKind: "skill_body_read", name: "serai-agent-bootstrap", slug: "serai-agent-bootstrap" })
    ]));
  });


  it("stamps no loadedSkillNames on a PostToolUse that edits a SKILL.md (LOAD-REGRESSION-0925)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_authoring_edit",
      eventName: "PostToolUse",
      toolName: "Edit",
      toolInput: { file_path: "/lane/.agents/skills/serai-skill-forge/SKILL.md", old_string: "a", new_string: "b" },
      toolOutput: { content: "edited" }
    });
    expect(evaluation.event.metadata?.loadedSkillNames).toBeUndefined();
    expect(evaluation.event.metadata?.loadedSkillSources).toBeUndefined();
  });

  it("leaves the event untouched for an ordinary tool call", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_plain",
      eventName: "PostToolUse",
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
      toolOutput: { content: "ok" }
    });
    expect(evaluation.event.metadata?.loadedSkillNames).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// B. hint-offer / ignore counters + ranking derate
// ---------------------------------------------------------------------------
describe("planSkillHintOfferOutcomes + skillHintOfferStats (P4b)", () => {
  function datasetWithSkill(): HubDataset {
    const dataset = createDemoDataset();
    return dataset;
  }

  it("accumulates offers and ignores onto usage-record metadata without a schema change", () => {
    const dataset = datasetWithSkill();
    const records = planSkillHintOfferOutcomes({
      dataset,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      outcomes: [
        { skillId: bootstrap.skillId, ignored: true },
        { skillId: bootstrap.skillId, ignored: false },
        { skillId: bootstrap.skillId, ignored: true }
      ],
      now: "2026-06-21T10:00:00.000Z"
    });
    expect(records).toHaveLength(1);
    expect(skillHintOfferStats(records[0])).toEqual({ offers: 3, ignored: 2 });
  });

  it("adds to pre-existing counters and drops out-of-scope skill ids", () => {
    const dataset = datasetWithSkill();
    const usage = dataset.skillUsage.find((item) => item.skillId === bootstrap.skillId)!;
    usage.metadata = { hintOfferCount: 5, hintIgnoredCount: 2 };
    const records = planSkillHintOfferOutcomes({
      dataset,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      outcomes: [
        { skillId: bootstrap.skillId, ignored: true },
        { skillId: "skill_does_not_exist", ignored: true }
      ],
      now: "2026-06-21T10:00:00.000Z"
    });
    expect(records).toHaveLength(1);
    expect(skillHintOfferStats(records[0])).toEqual({ offers: 6, ignored: 3 });
  });

  it("reports zeroed stats for a record with no counters", () => {
    expect(skillHintOfferStats(usageRecord())).toEqual({ offers: 0, ignored: 0 });
    expect(skillHintOfferStats(undefined)).toEqual({ offers: 0, ignored: 0 });
  });
});

describe("skillHintIgnoreDerate (P4b)", () => {
  it("stays inert below the minimum offer threshold", () => {
    const usage = usageRecord({ metadata: { hintOfferCount: 3, hintIgnoredCount: 3 } });
    expect(skillHintIgnoreDerate(usage)).toBe(1);
  });

  it("derates once offers reach the threshold, scaled by the ignore ratio", () => {
    const allIgnored = usageRecord({ metadata: { hintOfferCount: 4, hintIgnoredCount: 4 } });
    // default derateMax 0.3, ratio 1 -> multiplier 0.7
    expect(skillHintIgnoreDerate(allIgnored)).toBeCloseTo(0.7, 5);
    const halfIgnored = usageRecord({ metadata: { hintOfferCount: 8, hintIgnoredCount: 4 } });
    // ratio 0.5 -> 1 - 0.3*0.5 = 0.85
    expect(skillHintIgnoreDerate(halfIgnored)).toBeCloseTo(0.85, 5);
  });

  it("is bounded so a popular-but-niche skill is never nuked", () => {
    const usage = usageRecord({ metadata: { hintOfferCount: 1000, hintIgnoredCount: 1000 } });
    expect(skillHintIgnoreDerate(usage)).toBeGreaterThanOrEqual(0.7);
  });

  it("returns 1 with no usage, no offers, or a zero-derate knob override", () => {
    expect(skillHintIgnoreDerate(undefined)).toBe(1);
    expect(skillHintIgnoreDerate(usageRecord())).toBe(1);
    const tuning = {
      tuningVersion: "test",
      knobs: {
        "skillForge.hintIgnoredDerateMax": { value: 0, class: "T" as const, mutable: true, subsystem: "skillForge" as const, rationale: "off" },
        "skillForge.hintIgnoredMinOffers": { value: 4, class: "T" as const, mutable: true, subsystem: "skillForge" as const, rationale: "min" }
      }
    };
    const usage = usageRecord({ metadata: { hintOfferCount: 10, hintIgnoredCount: 10 } });
    expect(skillHintIgnoreDerate(usage, tuning)).toBe(1);
  });
});

describe("skillRankingSignals folds the ignore derate into blendedScore (P4b)", () => {
  it("ranks a repeatedly-ignored skill below an identical clean skill", () => {
    const skill = createSkillCandidate({
      id: "skill_rank",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "rank-demo",
      description: "d",
      triggerReason: "t",
      status: "active",
      origin: "agent"
    });
    const clean = skillRankingSignals({
      skill,
      usage: usageRecord({ skillId: skill.id, useCount: 5, outcomes: { helped: 3, neutral: 0, misled: 0, stale: 0 } }),
      relevanceScore: 0.8,
      now: "2026-06-21T10:00:00.000Z"
    });
    const ignored = skillRankingSignals({
      skill,
      usage: usageRecord({
        skillId: skill.id,
        useCount: 5,
        outcomes: { helped: 3, neutral: 0, misled: 0, stale: 0 },
        metadata: { hintOfferCount: 10, hintIgnoredCount: 10 }
      }),
      relevanceScore: 0.8,
      now: "2026-06-21T10:00:00.000Z"
    });
    expect(clean.hintIgnoreDerate).toBe(1);
    expect(ignored.hintIgnoreDerate).toBeCloseTo(0.7, 5);
    expect(ignored.blendedScore).toBeLessThan(clean.blendedScore);
    expect(ignored.blendedScore).toBeCloseTo(clean.blendedScore * 0.7, 5);
  });
});

// ---------------------------------------------------------------------------
// A + B end-to-end through the host persist path
// ---------------------------------------------------------------------------
describe("persistSkillHintOutcomes via persistHookEvaluationOnHostStore (P4a/P4b)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-21T10:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function offerBoth(store: InMemoryHubStore, sessionId: string): void {
    store.appendHookEvent({
      id: `he_offer_${sessionId}`,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      scope: "project",
      actorId: scope.actorId,
      surface: scope.surface,
      sessionId,
      eventName: "UserPromptSubmit",
      decision: "allow",
      reason: "offered skill hints",
      createdAt: new Date().toISOString(),
      metadata: {
        skillHints: [bootstrap, forge].map((hint) => ({
          name: hint.name,
          skillId: hint.skillId,
          slug: hint.slug,
          why: "trigger-match",
          loadPath: `.agents/skills/${hint.slug}`,
          score: 3,
          suggestionKey: `coach:skill-match:${hint.skillId}:intentA`
        }))
      }
    });
  }

  function persistStop(store: InMemoryHubStore, sessionId: string, loadedSkillNames?: string[]) {
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId,
      eventName: "Stop",
      task: "wrap the session",
      ...(loadedSkillNames ? { loadedSkillNames } : {})
    });
    persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId });
  }

  it("accepts loaded hints (use++) and records offered-but-ignored hints as negative signal", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot();
    const bootstrapUseBefore = before.skillUsage.find((r) => r.skillId === bootstrap.skillId)!.useCount;
    const forgeUseBefore = before.skillUsage.find((r) => r.skillId === forge.skillId)!.useCount;

    offerBoth(store, "sess_mixed");
    persistStop(store, "sess_mixed", ["serai-agent-bootstrap"]);

    const after = store.snapshot();
    const bootstrapUsage = after.skillUsage.find((r) => r.skillId === bootstrap.skillId)!;
    const forgeUsage = after.skillUsage.find((r) => r.skillId === forge.skillId)!;

    // Accept path: loaded skill incremented, offered+loaded, no ignore.
    expect(bootstrapUsage.useCount).toBe(bootstrapUseBefore + 1);
    expect(skillHintOfferStats(bootstrapUsage)).toEqual({ offers: 1, ignored: 0 });

    // Ignore path: offered, not loaded -> ignore recorded, use untouched.
    expect(forgeUsage.useCount).toBe(forgeUseBefore);
    expect(skillHintOfferStats(forgeUsage)).toEqual({ offers: 1, ignored: 1 });

    const suppressions = after.coachSuppressions ?? [];
    expect(suppressions.find((s) => s.reasonCode === "hint-loaded" && s.suggestionKey.includes(bootstrap.skillId))).toBeDefined();
    expect(suppressions.find((s) => s.reasonCode === "hint-ignored" && s.suggestionKey.includes(forge.skillId))).toBeDefined();

    // Evidence model v2: hint-accept is a LOAD, nothing more. The manufactured
    // `application` twin this path used to mint was half of the causal hole that
    // made any loaded skill promotable off an unrelated tool call.
    const bootstrapLedger = after.skillAttributionEvents.filter((event) => event.skillId === bootstrap.skillId);
    expect(bootstrapLedger.filter((event) => event.eventKind === "load")).toHaveLength(1);
    expect(bootstrapLedger.filter((event) => event.eventKind === "application")).toHaveLength(0);
  });

  it("marks an accepted-hint load as a deliberate view in the attention projection", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = projectSkillAttentionRecords({
      attributionEvents: store.snapshot().skillAttributionEvents
    }).filter((record) => record.skillId === bootstrap.skillId);

    offerBoth(store, "sess_accepted_hint_view");
    persistStop(store, "sess_accepted_hint_view", [bootstrap.slug]);

    const acceptedLoads = store.snapshot().skillAttributionEvents.filter((event) =>
      event.skillId === bootstrap.skillId &&
      event.sessionId === "sess_accepted_hint_view" &&
      event.eventKind === "load"
    );
    expect(acceptedLoads).toHaveLength(1);
    expect(acceptedLoads[0]?.metadata?.nativeLoad).toBe(true);

    const after = projectSkillAttentionRecords({
      attributionEvents: store.snapshot().skillAttributionEvents
    }).filter((record) => record.skillId === bootstrap.skillId);
    expect(after).toHaveLength(before.length + 1);
    expect(after.at(-1)).toMatchObject({ skillId: bootstrap.skillId, kind: "view" });
  });

  // Maintainer follow-up to #495: the marker is what the attention projection counts, and the
  // offer path writes one load row per accepted suggestionKey. One load must stay one view.
  describe("one counted view per (session, actor, skill)", () => {
    const viewsOf = (store: InMemoryHubStore, skillId: string) => projectSkillAttentionRecords({
      attributionEvents: store.snapshot().skillAttributionEvents
    }).filter((record) => record.skillId === skillId && record.kind === "view");
    const loadRowsOf = (store: InMemoryHubStore, sessionId: string) => store.snapshot().skillAttributionEvents.filter((event) =>
      event.skillId === bootstrap.skillId && event.sessionId === sessionId && event.eventKind === "load"
    );
    function offerBootstrap(store: InMemoryHubStore, sessionId: string, intents: string[]): void {
      store.appendHookEvent({
        id: `he_offer_${sessionId}_${intents.join("_")}`,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        scope: "project",
        actorId: scope.actorId,
        surface: scope.surface,
        sessionId,
        eventName: "UserPromptSubmit",
        decision: "allow",
        reason: "offered skill hints",
        createdAt: new Date().toISOString(),
        metadata: {
          skillHints: intents.map((intent) => ({
            name: bootstrap.name,
            skillId: bootstrap.skillId,
            slug: bootstrap.slug,
            why: "trigger-match",
            loadPath: `.agents/skills/${bootstrap.slug}`,
            score: 3,
            suggestionKey: `coach:skill-match:${bootstrap.skillId}:${intent}`
          }))
        }
      });
    }

    it("counts one view when the same skill was offered under two intents and loaded once", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const before = viewsOf(store, bootstrap.skillId).length;
      offerBootstrap(store, "sess_two_intents", ["intentA", "intentB"]);
      persistStop(store, "sess_two_intents", [bootstrap.slug]);

      const rows = loadRowsOf(store, "sess_two_intents");
      // Both offers keep their own load row and hint lineage; only the first is the counted view.
      expect(rows.map((row) => row.metadata?.hintSuggestionKey).sort()).toEqual([
        `coach:skill-match:${bootstrap.skillId}:intentA`,
        `coach:skill-match:${bootstrap.skillId}:intentB`
      ]);
      expect(rows.filter((row) => row.metadata?.nativeLoad === true)).toHaveLength(1);
      expect(viewsOf(store, bootstrap.skillId)).toHaveLength(before + 1);
    });

    it("does not count a second view when the skill was loaded natively before it was offered", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const before = viewsOf(store, bootstrap.skillId).length;
      // Loaded with no offer on record: the native path mints the session's one load row.
      persistStop(store, "sess_native_then_offer", [bootstrap.slug]);
      expect(loadRowsOf(store, "sess_native_then_offer").map((row) => row.metadata?.offered)).toEqual([false]);
      expect(viewsOf(store, bootstrap.skillId)).toHaveLength(before + 1);

      vi.setSystemTime(new Date("2026-06-21T10:05:00.000Z"));
      offerBootstrap(store, "sess_native_then_offer", ["intentA"]);
      persistStop(store, "sess_native_then_offer", [bootstrap.slug]);

      const rows = loadRowsOf(store, "sess_native_then_offer");
      expect(rows).toHaveLength(2);
      expect(rows.filter((row) => row.metadata?.nativeLoad === true)).toHaveLength(1);
      expect(rows.find((row) => row.metadata?.hintSuggestionKey !== undefined)?.metadata?.nativeLoad).toBeUndefined();
      expect(viewsOf(store, bootstrap.skillId)).toHaveLength(before + 1);
    });

    it("still counts a view per session for the same skill", () => {
      const store = new InMemoryHubStore(createDemoDataset());
      const before = viewsOf(store, bootstrap.skillId).length;
      for (const sessionId of ["sess_view_one", "sess_view_two"]) {
        offerBootstrap(store, sessionId, ["intentA"]);
        persistStop(store, sessionId, [bootstrap.slug]);
      }
      expect(viewsOf(store, bootstrap.skillId)).toHaveLength(before + 2);
    });
  });

  it("changes nothing for a zero-report host (no loadedSkillNames anywhere)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    offerBoth(store, "sess_silent");
    persistStop(store, "sess_silent");

    const after = store.snapshot();
    for (const skillId of [bootstrap.skillId, forge.skillId]) {
      const usage = after.skillUsage.find((r) => r.skillId === skillId)!;
      expect(skillHintOfferStats(usage)).toEqual({ offers: 0, ignored: 0 });
    }
    expect((after.coachSuppressions ?? []).some((s) => s.reasonCode === "hint-loaded" || s.reasonCode === "hint-ignored")).toBe(false);
  });

  it("closes the loop from PostToolUse session evidence with no harness report", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const useBefore = store.snapshot().skillUsage.find((r) => r.skillId === bootstrap.skillId)!.useCount;
    offerBoth(store, "sess_evidence");

    const posttool = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_evidence",
      eventName: "PostToolUse",
      toolName: "Read",
      toolInput: { file_path: "/repo/.agents/skills/serai-agent-bootstrap/SKILL.md" },
      toolOutput: { content: "loaded" }
    });
    persistHookEvaluationOnHostStore({ store, evaluation: posttool, ...scope, sessionId: "sess_evidence" });

    const bootstrapUsage = store.snapshot().skillUsage.find((r) => r.skillId === bootstrap.skillId)!;
    expect(bootstrapUsage.useCount).toBe(useBefore + 1);
    expect(skillHintOfferStats(bootstrapUsage)).toEqual({ offers: 1, ignored: 0 });
  });

  it("is idempotent across repeated closeouts", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const bootstrapUseBefore = store.snapshot().skillUsage.find((r) => r.skillId === bootstrap.skillId)!.useCount;
    offerBoth(store, "sess_idem");
    persistStop(store, "sess_idem", ["serai-agent-bootstrap"]);
    persistStop(store, "sess_idem", ["serai-agent-bootstrap"]);

    const after = store.snapshot();
    const bootstrapUsage = after.skillUsage.find((r) => r.skillId === bootstrap.skillId)!;
    const forgeUsage = after.skillUsage.find((r) => r.skillId === forge.skillId)!;
    expect(bootstrapUsage.useCount).toBe(bootstrapUseBefore + 1);
    expect(skillHintOfferStats(bootstrapUsage)).toEqual({ offers: 1, ignored: 0 });
    expect(skillHintOfferStats(forgeUsage)).toEqual({ offers: 1, ignored: 1 });
  });

  it("keeps the closeout load causal when hint persistence runs after the fake clock advances", () => {
    const dataset = createDemoDataset();
    const sessionId = "sess_closeout_load_order";
    const runId = "run_closeout_load_order";
    dataset.runs.push({
      id: runId,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      scope: "project",
      actorId: scope.actorId,
      surface: scope.surface,
      sessionId,
      status: "succeeded",
      safeSummary: {},
      lastSequence: 0,
      startedAt: "2026-06-21T09:55:00.000Z",
      updatedAt: "2026-06-21T09:59:00.000Z"
    });
    dataset.skillAttributionEvents.push(createSkillLoadAttributionEvent({
      skill: dataset.skills.find((item) => item.id === bootstrap.skillId)!,
      sourceKind: "hub_use_skill",
      actorId: scope.actorId,
      sessionId,
      runId,
      occurredAt: "2026-06-21T09:57:00.000Z"
    }));
    vi.setSystemTime(new Date("2026-06-21T09:58:00.000Z"));
    const workReceipt = createReceipt({
      id: "receipt_closeout_load_order",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      sessionId,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "executed",
      input: { branch: "main" }
    });
    dataset.receipts.push(workReceipt);
    // Evidence model v2: the citation upgrade (and the promotable attribution this test
    // asserts) requires an application event PRIOR to the closeout — the closeout-manufactured
    // one cannot license its own citation.
    const skillFixture = dataset.skills.find((item) => item.id === bootstrap.skillId)!;
    dataset.skillAttributionEvents.push(createReceiptLinkedSkillApplicationCheckpoint({
      dataset,
      skill: skillFixture,
      actorId: scope.actorId,
      sessionId,
      receiptId: workReceipt.id,
      intent: "Apply the skill before closeout"
    }).applicationEvent);
    vi.setSystemTime(new Date("2026-06-21T10:00:00.000Z"));
    const store = new InMemoryHubStore(dataset);
    offerBoth(store, sessionId);

    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId,
      runId,
      eventName: "Stop",
      loadedSkillNames: ["serai-agent-bootstrap"],
      skillOutcomes: [{
        slug: "serai-agent-bootstrap",
        outcome: "helped",
        receiptIds: ["receipt_closeout_load_order"]
      }]
    });
    const outcomeAt = evaluation.skillOutcomeSummary?.attributionEvents.find(
      (event) => event.eventKind === "verified_outcome"
    )?.occurredAt;
    expect(outcomeAt).toBe("2026-06-21T10:00:00.000Z");

    vi.setSystemTime(new Date("2026-06-21T10:01:00.000Z"));
    persistHookEvaluationOnHostStore({ store, evaluation, ...scope, sessionId, runId });

    const after = store.snapshot();
    const skill = after.skills.find((item) => item.id === bootstrap.skillId)!;
    const causalEvents = after.skillAttributionEvents.filter(
      (event) => event.skillId === bootstrap.skillId && event.sessionId === sessionId &&
        (event.eventKind === "load" || event.eventKind === "application" || event.eventKind === "verified_outcome")
    );
    expect(causalEvents.filter((event) => event.occurredAt === outcomeAt).map((event) => event.eventKind)).toEqual([
      "load",
      "application",
      "verified_outcome"
    ]);
    expect(causalEvents).toContainEqual(expect.objectContaining({
      eventKind: "load",
      occurredAt: "2026-06-21T10:01:00.000Z",
      metadata: expect.objectContaining({ hintSuggestionKey: expect.any(String) })
    }));

    expect(projectSkillAttribution({ dataset: after, skill })).toMatchObject({
      helped: 1,
      distinctPositiveSessions: 1,
      hasSucceededRunAttribution: true,
      ignoredPositiveEventIds: []
    });
  });
});
