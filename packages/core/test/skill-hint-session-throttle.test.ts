import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildContextBundle,
  selectSkillHints,
  selectSkillHintCandidatesDetailed,
  sessionSuppressedSkillSlugs
} from "../src/context.js";
import { evaluateHookEvent } from "../src/harness.js";
import { clearRetrievalCache } from "../src/retrieval.js";
import { createDemoDataset } from "../src/fixtures.js";
import type { ContextBundle, HookEventRecord, SkillCandidate } from "../src/types.js";

// skills.continuous-learning.v1 — D4 session-adaptive throttle + already-loaded dedup.
//
//  - "Never hint what's already loaded" (loadedSkillNames evidence).
//  - "A hint offered and NOT loaded earlier in the SAME session is not re-offered in later frames"
//    (the session-adaptive throttle; today's ignore-derate is only cross-session at closeout).
//  - The SessionStart (first) frame is UNAFFECTED by the throttle by design.

const testNow = "2026-07-05T12:00:00.000Z";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

function skill(overrides: Partial<SkillCandidate> & { id: string; name: string }): SkillCandidate {
  const base = createDemoDataset().skills[0]!;
  return {
    ...base,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    status: "active",
    origin: "agent",
    description: overrides.triggerReason ?? overrides.name,
    triggerReason: overrides.triggerReason ?? overrides.name,
    sourceReceiptIds: [],
    evidence: {},
    metadata: {},
    draftContent: undefined,
    draftManifest: undefined,
    embedding: undefined,
    embeddingMetadata: undefined,
    duplicateOf: undefined,
    ...overrides
  };
}

function bundleFor(skills: SkillCandidate[], task: string): ContextBundle {
  const dataset = createDemoDataset();
  dataset.skills = skills;
  dataset.skillUsage = [];
  return buildContextBundle(dataset, { ...scope, task, collectionLimits: { skills: 50 } });
}

function hookEvent(overrides: Partial<HookEventRecord> & { id: string; eventName: HookEventRecord["eventName"] }): HookEventRecord {
  return {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    sessionId: "sess_1",
    decision: "allow",
    reason: "test",
    createdAt: "2026-07-05T11:59:00.000Z",
    metadata: {},
    ...overrides
  } as HookEventRecord;
}

const VESTING = { id: "skill_vesting", name: "Vesting Schedule Runbook", slug: "vesting-schedule-runbook" };

describe("sessionSuppressedSkillSlugs (D4 read helper)", () => {
  const sessionScope = { ...scope, sessionId: "sess_1" };

  it("returns offered AND loaded slugs from prior same-session events", () => {
    const events = [
      hookEvent({ id: "e1", eventName: "UserPromptSubmit", metadata: { skillHints: [{ slug: "offered-skill", name: "Offered Skill", skillId: "s1", suggestionKey: "k1" }] } }),
      hookEvent({ id: "e2", eventName: "PostToolUse", metadata: { loadedSkillNames: ["Loaded Skill"] } })
    ];
    const suppressed = sessionSuppressedSkillSlugs(events, sessionScope);
    expect(suppressed.has("offered-skill")).toBe(true);
    expect(suppressed.has("loaded-skill")).toBe(true);
  });

  it("is empty when there are no prior events (SessionStart first frame)", () => {
    expect(sessionSuppressedSkillSlugs([], sessionScope).size).toBe(0);
  });

  it("scopes to the same session AND actor AND surface", () => {
    const events = [
      hookEvent({ id: "other-session", eventName: "UserPromptSubmit", sessionId: "sess_other", metadata: { skillHints: [{ slug: "cross-session", name: "x", skillId: "s", suggestionKey: "k" }] } }),
      hookEvent({ id: "other-actor", eventName: "UserPromptSubmit", actorId: "agent_other", metadata: { skillHints: [{ slug: "cross-actor", name: "x", skillId: "s", suggestionKey: "k" }] } }),
      hookEvent({ id: "other-surface", eventName: "UserPromptSubmit", surface: "claude-code", metadata: { skillHints: [{ slug: "cross-surface", name: "x", skillId: "s", suggestionKey: "k" }] } }),
      hookEvent({ id: "same", eventName: "UserPromptSubmit", metadata: { skillHints: [{ slug: "same-session", name: "x", skillId: "s", suggestionKey: "k" }] } })
    ];
    const suppressed = sessionSuppressedSkillSlugs(events, sessionScope);
    expect([...suppressed]).toEqual(["same-session"]);
  });

  it("bounds the scan to the most-recent `lookback` events", () => {
    const events = Array.from({ length: 5 }, (_, index) =>
      hookEvent({
        id: `e${index}`,
        eventName: "UserPromptSubmit",
        createdAt: `2026-07-05T11:5${index}:00.000Z`,
        metadata: { skillHints: [{ slug: `offered-${index}`, name: "x", skillId: "s", suggestionKey: `k${index}` }] }
      })
    );
    // Only the freshest 2 events (offered-4, offered-3) are in scope with lookback 2.
    const suppressed = sessionSuppressedSkillSlugs(events, sessionScope, { lookback: 2 });
    expect([...suppressed].sort()).toEqual(["offered-3", "offered-4"]);
    expect(sessionSuppressedSkillSlugs(events, sessionScope, { lookback: 0 }).size).toBe(0);
  });

  it.each([NaN, Infinity, -Infinity, "2", {}, null])("uses the bounded default for invalid lookback %s after filtering scope", (lookback) => {
    const matching = Array.from({ length: 45 }, (_, index) => hookEvent({
      id: `matching-${index}`,
      eventName: "UserPromptSubmit",
      createdAt: new Date(Date.parse(testNow) + index * 1_000).toISOString(),
      metadata: { skillHints: [{ slug: `offered-${index}` }] }
    }));
    const foreignScopes: Partial<HookEventRecord>[] = [
      { workspaceId: "other-workspace" }, { projectId: "other-project" },
      { actorId: "other-actor" }, { sessionId: "other-session" }, { surface: "claude-code" }
    ];
    const foreign = foreignScopes.map((foreignScope, index) => hookEvent({
      id: `foreign-${index}`, eventName: "UserPromptSubmit", ...foreignScope,
      createdAt: "2026-07-06T00:00:00.000Z",
      metadata: { loadedSkillNames: [`Foreign ${index}`] }
    }));
    const suppressed = sessionSuppressedSkillSlugs([...matching, ...foreign], sessionScope, { lookback: lookback as number });
    expect([...suppressed].sort()).toEqual(matching.slice(5).map((_, index) => `offered-${index + 5}`).sort());
  });

  it.each([
    [0, []], [-2, []], [1.9, ["newer"]]
  ] as const)("preserves finite lookback %s", (lookback, expected) => {
    const events = [
      hookEvent({ id: "older", eventName: "PostToolUse", createdAt: "2026-07-05T11:00:00Z", metadata: { loadedSkillNames: ["Older"] } }),
      hookEvent({ id: "newer", eventName: "PostToolUse", createdAt: "2026-07-05T12:00:00Z", metadata: { loadedSkillNames: ["Newer"] } })
    ];
    expect([...sessionSuppressedSkillSlugs(events, sessionScope, { lookback })]).toEqual(expected);
  });

  it.each([
    ["offset chronology", "2026-07-05T12:00:00+02:00", "2026-07-05T10:00:00.000000001Z"],
    ["nanosecond precision", "2026-07-05T10:00:00.000000001Z", "2026-07-05T10:00:00.000000002Z"],
    ["valid evidence before malformed dates", "not-a-timestamp", "2026-07-05T10:00:00Z"]
  ])("selects the latest actual instant using %s", (_label, older, newer) => {
    const events = [
      hookEvent({ id: "z-older", eventName: "PostToolUse", createdAt: older, metadata: { loadedSkillNames: ["Older"] } }),
      hookEvent({ id: "a-newer", eventName: "PostToolUse", createdAt: newer, metadata: { loadedSkillNames: ["Newer"] } })
    ];
    for (const ordered of [events, [...events].reverse()]) {
      expect([...sessionSuppressedSkillSlugs(ordered, sessionScope, { lookback: 1 })]).toEqual(["newer"]);
    }
  });

  it("breaks equal-instant ties by descending binary id rather than timestamp spelling", () => {
    const events = [
      hookEvent({ id: "a", eventName: "PostToolUse", createdAt: "2026-07-05T12:00:00+02:00", metadata: { loadedSkillNames: ["Lowercase"] } }),
      hookEvent({ id: "A", eventName: "PostToolUse", createdAt: "2026-07-05T10:00:00.000000000Z", metadata: { loadedSkillNames: ["Uppercase"] } })
    ];
    for (const ordered of [events, [...events].reverse()]) {
      expect([...sessionSuppressedSkillSlugs(ordered, sessionScope, { lookback: 1 })]).toEqual(["lowercase"]);
    }
    const sameSpelling = events.map((event) => ({ ...event, createdAt: "2026-07-05T10:00:00Z" }));
    expect([...sessionSuppressedSkillSlugs(sameSpelling, sessionScope, { lookback: 1 })]).toEqual(["lowercase"]);
  });
});

describe("selectSkillHints exclusion (loaded + suppressed)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(testNow));
    clearRetrievalCache();
  });
  afterEach(() => vi.useRealTimers());

  const skills = () => [
    skill({ id: VESTING.id, name: VESTING.name, triggerReason: "compile the vesting schedule report vesting schedule" }),
    skill({ id: "skill_deploy", name: "Deploy Pipeline", triggerReason: "compile the vesting schedule report deploy pipeline" })
  ];

  it("never hints a skill already loaded this session (item 3)", () => {
    const bundle = bundleFor(skills(), "compile the vesting schedule report");
    const baseline = selectSkillHints(bundle, { limit: 3 }).map((hint) => hint.slug);
    expect(baseline).toContain(VESTING.slug);
    const excluded = selectSkillHints(bundle, { limit: 3, loadedSkillNames: [VESTING.name] }).map((hint) => hint.slug);
    expect(excluded).not.toContain(VESTING.slug);
  });

  it("never re-hints a skill offered earlier this session and not loaded (item 2)", () => {
    const bundle = bundleFor(skills(), "compile the vesting schedule report");
    const excluded = selectSkillHints(bundle, { limit: 3, suppressSkillSlugs: [VESTING.slug] }).map((hint) => hint.slug);
    expect(excluded).not.toContain(VESTING.slug);
  });

  it("drops an excluded skill from the pool BEFORE ranking (never lifts the dominance floor)", () => {
    const bundle = bundleFor(skills(), "compile the vesting schedule report");
    const detailed = selectSkillHintCandidatesDetailed(bundle, { limit: 3, loadedSkillNames: [VESTING.name] });
    // The excluded skill is absent from the scored candidate list entirely.
    expect(detailed.some((candidate) => candidate.skillId === VESTING.id)).toBe(false);
  });

  it("is byte-stable when no exclusion is requested", () => {
    const bundle = bundleFor(skills(), "compile the vesting schedule report");
    const baseline = selectSkillHintCandidatesDetailed(bundle, { limit: 3 });
    const withEmpty = selectSkillHintCandidatesDetailed(bundle, { limit: 3, loadedSkillNames: [], suppressSkillSlugs: [] });
    expect(withEmpty).toEqual(baseline);
  });
});

describe("harness UserPromptSubmit throttle vs SessionStart", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(testNow));
    clearRetrievalCache();
  });
  afterEach(() => vi.useRealTimers());

  function datasetWithVesting(priorEvents: HookEventRecord[]) {
    const dataset = createDemoDataset();
    dataset.skills = [
      skill({ id: VESTING.id, name: VESTING.name, triggerReason: "compile the vesting schedule report vesting schedule" }),
      skill({ id: "skill_deploy", name: "Deploy Pipeline", triggerReason: "compile the vesting schedule report deploy pipeline" })
    ];
    dataset.skillUsage = [];
    dataset.hookEvents = [...dataset.hookEvents, ...priorEvents];
    return dataset;
  }

  const promptInput = {
    ...scope,
    sessionId: "sess_1",
    eventName: "UserPromptSubmit" as const,
    sessionIntent: "compile the vesting schedule report"
  };

  it("offers a matching skill on a UserPromptSubmit with no prior same-session offer", () => {
    const dataset = datasetWithVesting([]);
    const evaluation = evaluateHookEvent(dataset, promptInput);
    const offered = (evaluation.skillHints ?? []).map((hint) => hint.name);
    expect(offered).toContain(VESTING.name);
  });

  it("does NOT re-offer a skill offered earlier this session and not loaded (throttle)", () => {
    const priorOffer = hookEvent({
      id: "prior-offer",
      eventName: "UserPromptSubmit",
      metadata: { skillHints: [{ slug: VESTING.slug, name: VESTING.name, skillId: VESTING.id, suggestionKey: "sk_vesting" }] }
    });
    const dataset = datasetWithVesting([priorOffer]);
    const evaluation = evaluateHookEvent(dataset, promptInput);
    const offered = (evaluation.skillHints ?? []).map((hint) => hint.name);
    expect(offered).not.toContain(VESTING.name);
  });

  it("does NOT re-hint a skill already loaded this session (loaded dedup)", () => {
    const priorLoad = hookEvent({ id: "prior-load", eventName: "PostToolUse", metadata: { loadedSkillNames: [VESTING.name] } });
    const dataset = datasetWithVesting([priorLoad]);
    const evaluation = evaluateHookEvent(dataset, promptInput);
    const offered = (evaluation.skillHints ?? []).map((hint) => hint.name);
    expect(offered).not.toContain(VESTING.name);
  });

  it("leaves the SessionStart (first) frame UNAFFECTED by the throttle", () => {
    // A prior offer that WOULD throttle a UserPromptSubmit must not throttle the SessionStart
    // prewarm — SessionStart is the first frame and re-anchors the full hint set.
    const priorOffer = hookEvent({
      id: "prior-offer",
      eventName: "UserPromptSubmit",
      metadata: { skillHints: [{ slug: VESTING.slug, name: VESTING.name, skillId: VESTING.id, suggestionKey: "sk_vesting" }] }
    });
    const dataset = datasetWithVesting([priorOffer]);
    const evaluation = evaluateHookEvent(dataset, {
      ...scope,
      sessionId: "sess_1",
      eventName: "SessionStart",
      sessionIntent: "compile the vesting schedule report"
    });
    const prewarmed = (evaluation.event.metadata?.skillHints as Array<{ slug: string }> | undefined ?? []).map((hint) => hint.slug);
    expect(prewarmed).toContain(VESTING.slug);
  });
});
