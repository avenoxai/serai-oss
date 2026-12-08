import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent, loadedSkillNamesFromToolCall } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import { skillHintOfferStats } from "../src/skill-forge/usage.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HubDataset, HookEventRecord, SkillCandidate } from "../src/types.js";

// Regressions for the ctx-audit-v1 P4a/P4b skill-hint feedback loop gaps
// (F-SKILL-HINT-EMPTY-LOADED-REPORT-DROPPED-001, F-HARNESS-SKILL-REPORT-OVERWRITES-EXPLICIT-001,
//  F-HARNESS-SKILL-BODY-NESTED-PATHS-UNOBSERVED-001, F-SKILL-HINT-SESSION-SCOPE-CROSSTALK-001,
//  F-SKILL-HINT-SESSIONSTART-PREWARM-FEEDBACK-BLIND-001).

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

const bootstrap = { skillId: "skill_serai_agent_bootstrap", name: "serai-agent-bootstrap", slug: "serai-agent-bootstrap" };
const forge = { skillId: "skill_serai_skill_forge", name: "serai-skill-forge", slug: "serai-skill-forge" };

function offerEvent(overrides: Partial<HookEventRecord>): HookEventRecord {
  return {
    id: `he_offer_${overrides.eventName}_${overrides.sessionId ?? "nosession"}_${overrides.actorId ?? scope.actorId}`,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    actorId: scope.actorId,
    surface: scope.surface,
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
    },
    ...overrides
  };
}

function statsFor(dataset: HubDataset, skillId: string) {
  return skillHintOfferStats(dataset.skillUsage.find((record) => record.skillId === skillId));
}

// ---------------------------------------------------------------------------
// F-HARNESS-SKILL-BODY-NESTED-PATHS-UNOBSERVED-001
// ---------------------------------------------------------------------------
describe("loadedSkillNamesFromToolCall observes nested skill roots (F-...NESTED-PATHS...)", () => {
  it("captures the leaf slug from a nested skill body Read", () => {
    // FAILS BEFORE: the single-segment `[^/]+` capture never matched a nested path.
    expect(loadedSkillNamesFromToolCall("Read", { file_path: ".codex/skills/public/audit/SKILL.md" }))
      .toEqual(["audit"]);
    expect(loadedSkillNamesFromToolCall("Read", { file_path: "/repo/.agents/skills/team/ops/on-call/skill.md" }))
      .toEqual(["on-call"]);
  });

  it("still captures single-level roots and rejects non-skill reads", () => {
    expect(loadedSkillNamesFromToolCall("Read", { file_path: "/repo/.agents/skills/serai-agent-bootstrap/SKILL.md" }))
      .toEqual(["serai-agent-bootstrap"]);
    expect(loadedSkillNamesFromToolCall("Read", { file_path: "/repo/.agents/skills/only-a-folder/README.md" }))
      .toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// F-SKILL-HINT-EMPTY-LOADED-REPORT-DROPPED-001 + F-HARNESS-SKILL-REPORT-OVERWRITES-EXPLICIT-001
// ---------------------------------------------------------------------------
describe("createHookRecord preserves + unions loadedSkillNames (F-...EMPTY-LOADED / F-...OVERWRITES...)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-21T10:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("preserves an explicit empty loadedSkillNames report so a closeout can score ignores", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.appendHookEvent(offerEvent({ sessionId: "sess_empty" }));

    // An explicit EMPTY report at closeout = "the harness reported, nothing was loaded".
    const stop = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_empty",
      eventName: "Stop",
      task: "wrap the session",
      loadedSkillNames: []
    });
    // FAILS BEFORE: `?.length` dropped the [] so metadata carried no loadedSkillNames array.
    expect(Array.isArray(stop.event.metadata?.loadedSkillNames)).toBe(true);
    persistHookEvaluationOnHostStore({ store, evaluation: stop, ...scope, sessionId: "sess_empty" });

    const after = store.snapshot();
    // Both offered-but-not-loaded hints score as ignored (reported=true licensed it).
    expect(statsFor(after, bootstrap.skillId)).toEqual({ offers: 1, ignored: 1 });
    expect(statsFor(after, forge.skillId)).toEqual({ offers: 1, ignored: 1 });
  });

  it("unions an explicit report with the derived skill-body capture on one PostToolUse", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    // One PostToolUse carrying BOTH an explicit report (forge) and a skill-body Read (bootstrap).
    const post = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_union",
      eventName: "PostToolUse",
      toolName: "Read",
      toolInput: { file_path: "/repo/.agents/skills/serai-agent-bootstrap/SKILL.md" },
      toolOutput: { content: "loaded" },
      loadedSkillNames: ["serai-skill-forge"]
    });
    // FAILS BEFORE: the derived extra.metadata.loadedSkillNames clobbered the explicit report.
    expect(new Set(post.event.metadata?.loadedSkillNames as string[]))
      .toEqual(new Set(["serai-skill-forge", "serai-agent-bootstrap"]));
  });
});

// ---------------------------------------------------------------------------
// F-SKILL-HINT-SESSION-SCOPE-CROSSTALK-001
// ---------------------------------------------------------------------------
describe("skill-hint outcomes stay scoped to the same actor + surface (F-...CROSSTALK...)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-21T10:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not attribute a same-session offer made by a DIFFERENT actor", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    // Offer authored by a different actor on the SAME sessionId.
    store.appendHookEvent(offerEvent({ sessionId: "sess_shared", actorId: "agent_other" }));

    const stop = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_shared",
      eventName: "Stop",
      task: "wrap the session",
      loadedSkillNames: ["serai-agent-bootstrap"]
    });
    persistHookEvaluationOnHostStore({ store, evaluation: stop, ...scope, sessionId: "sess_shared" });

    const after = store.snapshot();
    // FAILS BEFORE: the offer from agent_other cross-attributed (bootstrap accept, forge ignore).
    expect(statsFor(after, bootstrap.skillId)).toEqual({ offers: 0, ignored: 0 });
    expect(statsFor(after, forge.skillId)).toEqual({ offers: 0, ignored: 0 });
    expect((after.coachSuppressions ?? []).some((s) => s.reasonCode === "hint-loaded" || s.reasonCode === "hint-ignored")).toBe(false);
  });

  it("does not attribute a sessionless offer made by a DIFFERENT actor", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.appendHookEvent(offerEvent({ sessionId: undefined, actorId: "agent_other" }));

    const stop = evaluateHookEvent(store.snapshot(), {
      ...scope,
      eventName: "Stop",
      task: "wrap the session",
      loadedSkillNames: ["serai-agent-bootstrap"]
    });
    persistHookEvaluationOnHostStore({ store, evaluation: stop, ...scope });

    const after = store.snapshot();
    expect(statsFor(after, bootstrap.skillId)).toEqual({ offers: 0, ignored: 0 });
    expect(statsFor(after, forge.skillId)).toEqual({ offers: 0, ignored: 0 });
  });
});

// ---------------------------------------------------------------------------
// F-SKILL-HINT-SESSIONSTART-PREWARM-FEEDBACK-BLIND-001
// ---------------------------------------------------------------------------
describe("SessionStart prewarm hints feed the accept/ignore loop (F-...SESSIONSTART-PREWARM...)", () => {
  function matchingSkill(dataset: HubDataset): SkillCandidate {
    const base = dataset.skills[0]!;
    return {
      ...base,
      id: "skill_prompt_release",
      name: "prompt release",
      description: "Use for prompt-time release checks.",
      triggerReason: "release verification",
      draftManifest: { triggers: ["release verification"] }
    };
  }

  it("stamps prewarm selections as skillHints metadata on the SessionStart event", () => {
    const dataset = createDemoDataset();
    dataset.skills = [matchingSkill(dataset)];
    dataset.skillUsage = [];
    const result = evaluateHookEvent(dataset, {
      ...scope,
      sessionId: "sess_prewarm",
      eventName: "SessionStart",
      task: "release verification",
      sessionIntent: "release verification"
    });
    // FAILS BEFORE: the SessionStart event carried no skillHints metadata at all.
    const hints = result.event.metadata?.skillHints as Array<Record<string, unknown>> | undefined;
    expect(Array.isArray(hints)).toBe(true);
    expect(hints).toEqual([
      expect.objectContaining({
        name: "prompt release",
        slug: "prompt-release",
        suggestionKey: expect.stringContaining("coach:skill-match:")
      })
    ]);
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-21T10:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("accepts a prewarmed hint that later loads via PostToolUse", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const useBefore = store.snapshot().skillUsage.find((r) => r.skillId === bootstrap.skillId)!.useCount;
    store.appendHookEvent(offerEvent({ eventName: "SessionStart", sessionId: "sess_ss_accept" }));

    const post = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_ss_accept",
      eventName: "PostToolUse",
      toolName: "Read",
      toolInput: { file_path: "/repo/.agents/skills/serai-agent-bootstrap/SKILL.md" },
      toolOutput: { content: "loaded" }
    });
    persistHookEvaluationOnHostStore({ store, evaluation: post, ...scope, sessionId: "sess_ss_accept" });

    const after = store.snapshot();
    // FAILS BEFORE: the offer scan ignored SessionStart events, so nothing was scored.
    expect(after.skillUsage.find((r) => r.skillId === bootstrap.skillId)!.useCount).toBe(useBefore + 1);
    expect(statsFor(after, bootstrap.skillId)).toEqual({ offers: 1, ignored: 0 });
  });

  it("ignores a prewarmed hint that is never loaded by closeout", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.appendHookEvent(offerEvent({ eventName: "SessionStart", sessionId: "sess_ss_ignore" }));

    const stop = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_ss_ignore",
      eventName: "Stop",
      task: "wrap the session",
      loadedSkillNames: []
    });
    persistHookEvaluationOnHostStore({ store, evaluation: stop, ...scope, sessionId: "sess_ss_ignore" });

    const after = store.snapshot();
    expect(statsFor(after, bootstrap.skillId)).toEqual({ offers: 1, ignored: 1 });
    expect(statsFor(after, forge.skillId)).toEqual({ offers: 1, ignored: 1 });
  });

  it("does not score mandatory fallback prewarm hints as ignored at closeout", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const fallback = offerEvent({ eventName: "SessionStart", sessionId: "sess_ss_fallback_ignore" });
    fallback.metadata = {
      ...fallback.metadata,
      skillHints: (fallback.metadata?.skillHints as Array<Record<string, unknown>>).map((hint) => ({
        ...hint,
        basis: "fallback"
      }))
    };
    store.appendHookEvent(fallback);

    const stop = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_ss_fallback_ignore",
      eventName: "Stop",
      task: "wrap the session",
      loadedSkillNames: []
    });
    persistHookEvaluationOnHostStore({ store, evaluation: stop, ...scope, sessionId: "sess_ss_fallback_ignore" });

    const after = store.snapshot();
    expect(statsFor(after, bootstrap.skillId)).toEqual({ offers: 0, ignored: 0 });
    expect(statsFor(after, forge.skillId)).toEqual({ offers: 0, ignored: 0 });
    expect((after.coachSuppressions ?? []).some((suppression) => suppression.reasonCode === "hint-ignored")).toBe(false);
  });

  it("accepts a mandatory fallback prewarm hint when it is loaded", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const useBefore = store.snapshot().skillUsage.find((record) => record.skillId === bootstrap.skillId)!.useCount;
    const fallback = offerEvent({ eventName: "SessionStart", sessionId: "sess_ss_fallback_accept" });
    fallback.metadata = {
      ...fallback.metadata,
      skillHints: (fallback.metadata?.skillHints as Array<Record<string, unknown>>).map((hint) => ({
        ...hint,
        basis: "fallback"
      }))
    };
    store.appendHookEvent(fallback);

    const post = evaluateHookEvent(store.snapshot(), {
      ...scope,
      sessionId: "sess_ss_fallback_accept",
      eventName: "PostToolUse",
      toolName: "Read",
      toolInput: { file_path: "/repo/.agents/skills/serai-agent-bootstrap/SKILL.md" },
      toolOutput: { content: "loaded" }
    });
    persistHookEvaluationOnHostStore({ store, evaluation: post, ...scope, sessionId: "sess_ss_fallback_accept" });

    const after = store.snapshot();
    expect(after.skillUsage.find((record) => record.skillId === bootstrap.skillId)!.useCount).toBe(useBefore + 1);
    expect(statsFor(after, bootstrap.skillId)).toEqual({ offers: 1, ignored: 0 });
    expect(after.coachSuppressions.some((suppression) =>
      suppression.reasonCode === "hint-loaded" && suppression.suggestionKey.includes(bootstrap.skillId)
    )).toBe(true);
  });
});
