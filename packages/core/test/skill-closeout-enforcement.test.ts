import { readFileSync } from "node:fs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  classifySkillPublicationStatus,
  isSkillPrePublicationReadable,
  SKILL_PUBLICATION_STATUS_CLASSES
} from "../src/skills.js";
import {
  applyWorkspaceSkillCloseoutEnforcementOnStore,
  assertSkillCloseoutEnforcementMode,
  CLOSEOUT_ENFORCEMENT_BLOCKED,
  CLOSEOUT_ENFORCEMENT_METADATA_KEY,
  CLOSEOUT_ENFORCEMENT_SATISFIED,
  readSessionCloseoutSignalsOnStore,
  resolveCloseoutBlockDecision,
  resolveSessionCloseoutEligibility,
  resolveSessionCloseoutEvidence,
  resolveSessionlessSkillOutcomes,
  resolveSkillCloseoutEnforcementMode,
  renderSessionSkillCloseoutLines,
  sessionCloseoutSatisfied,
  SKILL_CLOSEOUT_CORRECTION_LINE,
  type CloseoutEnforcementScope
} from "../src/skill-closeout-enforcement.js";
import { InMemoryHubStore } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { HookEventRecord, HubDataset, SkillOutcomeEvent, SkillStatus } from "../src/types.js";

// skills.continuous-learning.v1 D9 — closeout enforcement. The default MUST stay "remind"
// (doctrine: no blocking Stop by default); "block_once" is the opt-in bounded exception whose
// two guards (stop_hook_active + persisted marker) make a stop->block->stop loop impossible.

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SESSION = "sess-closeout-1";

function setMode(dataset: HubDataset, mode: unknown): void {
  const workspace = dataset.workspaces.find((item) => item.id === WS);
  if (!workspace) throw new Error("demo dataset missing ws_demo");
  workspace.settings = { ...(workspace.settings ?? {}), skillForge: { closeoutEnforcement: mode } };
}

function dogfoodModeDataset(): HubDataset {
  const dataset = createDemoDataset();
  const store = new InMemoryHubStore(dataset);
  store.applyMode({
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "claude-code",
    mode: "dogfood"
  });
  return store.snapshot();
}

function scopeFixture(overrides: Partial<CloseoutEnforcementScope> = {}): CloseoutEnforcementScope {
  return { workspaceId: WS, projectId: PROJECT, sessionId: SESSION, actorId: ACTOR, surface: "claude-code", ...overrides };
}

let hookEventCounter = 0;
function hookEventFixture(overrides: Partial<HookEventRecord> = {}): HookEventRecord {
  hookEventCounter += 1;
  return {
    id: `hook_evt_closeout_${hookEventCounter}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    actorId: ACTOR,
    surface: "claude-code",
    sessionId: SESSION,
    eventName: "PostToolUse",
    decision: "record",
    reason: "tool recorded",
    createdAt: "2026-07-06T00:00:00.000Z",
    ...overrides
  } as HookEventRecord;
}

function outcomeEventFixture(overrides: Partial<SkillOutcomeEvent> = {}): SkillOutcomeEvent {
  return {
    id: `skill_outcome_closeout_${hookEventCounter += 1}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    skillId: "skill_demo_outcome",
    outcome: "helped",
    recordedAt: "2026-07-06T00:05:00.000Z",
    sessionId: SESSION,
    inferred: false,
    createdAt: "2026-07-06T00:05:00.000Z",
    ...overrides
  } as SkillOutcomeEvent;
}

describe("assertSkillCloseoutEnforcementMode", () => {
  it.each(["off", "remind", "block_once"] as const)("accepts %s", (mode) => {
    expect(assertSkillCloseoutEnforcementMode(mode)).toBe(mode);
  });

  it.each(["block", "BLOCK_ONCE", 42, null, undefined, [], {}])("rejects %o", (value) => {
    expect(() => assertSkillCloseoutEnforcementMode(value)).toThrow(/Invalid skill closeout enforcement mode/);
  });
});

describe("resolveSessionlessSkillOutcomes", () => {
  const outcomes = [{ slug: "serai-skill-forge", outcome: "helped" }];

  it("preserves the pinned CLI remediations byte-for-byte", () => {
    expect(resolveSessionlessSkillOutcomes({ eventName: "Stop", skillOutcomes: outcomes, transport: "cli" }))
      .toEqual({
        ok: false,
        remediation: "hook-stop with --skillOutcomes requires --session <sessionId> — without it the ratings persist session-unscoped and once-per-session closeout checks re-fire. Pass --session with the harness session id, or use the installed --harness hook, which reads session_id from the hook payload."
      });
    expect(resolveSessionlessSkillOutcomes({ eventName: "PreCompact", skillOutcomes: outcomes, transport: "cli" }))
      .toEqual({
        ok: false,
        remediation: "hook-precompact with --skillOutcomes requires --session <sessionId> — without it the ratings persist session-unscoped and once-per-session closeout checks re-fire. Pass --session with the harness session id, or use the installed --harness hook, which reads session_id from the hook payload."
      });
  });

  it("preserves the pinned MCP remediation byte-for-byte", () => {
    expect(resolveSessionlessSkillOutcomes({ eventName: "Stop", skillOutcomes: outcomes, transport: "mcp" }))
      .toEqual({
        ok: false,
        remediation: "hub_hook_event requires sessionId when skillOutcomes are supplied at Stop — sessionless ratings persist session-unscoped and once-per-session closeout checks re-fire. Pass the session id you received at session start."
      });
  });

  it("accepts session-scoped closeouts and non-closeout events", () => {
    expect(resolveSessionlessSkillOutcomes({ eventName: "Stop", skillOutcomes: outcomes, sessionId: SESSION, transport: "harness" })).toEqual({ ok: true });
    expect(resolveSessionlessSkillOutcomes({ eventName: "PostToolUse", skillOutcomes: outcomes, transport: "harness" })).toEqual({ ok: true });
  });
});

describe("resolveSkillCloseoutEnforcementMode", () => {
  it("defaults to remind when the workspace has no skillForge settings", () => {
    const dataset = createDemoDataset();
    expect(resolveSkillCloseoutEnforcementMode(dataset, WS)).toBe("remind");
  });

  it.each(["off", "remind", "block_once"] as const)("reads a configured %s", (mode) => {
    const dataset = createDemoDataset();
    setMode(dataset, mode);
    expect(resolveSkillCloseoutEnforcementMode(dataset, WS)).toBe(mode);
  });

  it.each(["block", 42, null, [], {}])("resolves malformed value %o to remind", (value) => {
    const dataset = createDemoDataset();
    setMode(dataset, value);
    expect(resolveSkillCloseoutEnforcementMode(dataset, WS)).toBe("remind");
  });

  it("resolves an unknown workspace to remind", () => {
    expect(resolveSkillCloseoutEnforcementMode(createDemoDataset(), "ws_missing")).toBe("remind");
  });
});

describe("applyWorkspaceSkillCloseoutEnforcementOnStore", () => {
  it("writes the mode, preserves sibling settings, and receipts the flip", () => {
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((item) => item.id === WS);
    if (!workspace) throw new Error("demo dataset missing ws_demo");
    workspace.settings = { allowHostExecution: true, skillForge: { autonomyMode: "auto_bounded" } };
    const store = new InMemoryHubStore(dataset);

    const result = applyWorkspaceSkillCloseoutEnforcementOnStore(store, {
      workspaceId: WS,
      actorId: ACTOR,
      mode: "block_once"
    });

    expect(result.closeoutEnforcement).toBe("block_once");
    expect(result.previousMode).toBe("remind");
    const persisted = store.snapshot().workspaces.find((item) => item.id === WS);
    expect(persisted?.settings?.allowHostExecution).toBe(true);
    expect(persisted?.settings?.skillForge).toMatchObject({
      autonomyMode: "auto_bounded",
      closeoutEnforcement: "block_once"
    });
    expect(result.receipt.toolName).toBe("hub_update_workspace_skill_closeout_enforcement");
    expect(result.receipt.riskLevel).toBe("write");
    expect(result.receipt.metadata).toMatchObject({
      settingsKey: "skillForge.closeoutEnforcement",
      closeoutEnforcement: "block_once",
      previousMode: "remind",
      hubGeneratesSkillBody: false
    });
  });

  it("tracks previousMode across consecutive flips", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    applyWorkspaceSkillCloseoutEnforcementOnStore(store, { workspaceId: WS, actorId: ACTOR, mode: "off" });
    const second = applyWorkspaceSkillCloseoutEnforcementOnStore(store, { workspaceId: WS, actorId: ACTOR, mode: "block_once" });
    expect(second.previousMode).toBe("off");
    expect(second.closeoutEnforcement).toBe("block_once");
  });

  it("throws on an invalid mode without writing a receipt", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const receiptsBefore = store.snapshot().receipts.length;
    expect(() =>
      applyWorkspaceSkillCloseoutEnforcementOnStore(store, { workspaceId: WS, actorId: ACTOR, mode: "hard_block" })
    ).toThrow(/Invalid skill closeout enforcement mode/);
    expect(store.snapshot().receipts.length).toBe(receiptsBefore);
  });

  it("throws for an unknown workspace", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    expect(() =>
      applyWorkspaceSkillCloseoutEnforcementOnStore(store, { workspaceId: "ws_missing", actorId: ACTOR, mode: "off" })
    ).toThrow(/Workspace ws_missing not found/);
  });
});

describe("resolveCloseoutBlockDecision", () => {
  /**
   * autoskill-0912 D11/S4: "loaded but unrated" no longer blocks — the hub records what it observed.
   * The ONE surviving block condition is a loaded skill whose own named tool then FAILED with no
   * rating, so every guard below must be exercised against a dataset that carries that condition;
   * otherwise the guard would pass vacuously (nothing blocks anyway).
   */
  function loadsAndWorkDataset(): HubDataset {
    const dataset = createDemoDataset();
    setMode(dataset, "block_once");
    dataset.hookEvents.push(
      hookEventFixture({
        id: "hook_evt_closeout_load",
        createdAt: "2026-07-06T00:00:00.000Z",
        metadata: { loadedSkillNames: ["Serai Delegation", "serai-codex-fleet"] }
      }),
      hookEventFixture({
        id: "hook_evt_closeout_work",
        createdAt: "2026-07-06T00:01:00.000Z",
        metadata: {}
      })
    );
    return dataset;
  }

  /** The A10 linkage: a skill whose body names `github.push_branch`, and that call failing after the load. */
  function addLinkedFailure(dataset: HubDataset): HubDataset {
    dataset.skills.push({
      id: "skill_serai_delegation",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      name: "Serai Delegation",
      description: "Delegate a lane and push the branch.",
      triggerReason: "delegation lanes",
      status: "active",
      origin: "human",
      sourceReceiptIds: [],
      evidence: {},
      draftContent: "Run github.push_branch through the hub once the lane reports green.",
      createdAt: "2026-07-05T00:00:00.000Z",
      updatedAt: "2026-07-05T00:00:00.000Z"
    } as HubDataset["skills"][number]);
    dataset.receipts.push({
      id: "rcpt_push_failed",
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      toolName: "github.push_branch",
      riskLevel: "write",
      inputHash: "hash_push",
      status: "failed",
      startedAt: "2026-07-06T00:00:30.000Z",
      completedAt: "2026-07-06T00:00:30.000Z"
    } as HubDataset["receipts"][number]);
    return dataset;
  }

  function owedDataset(): HubDataset {
    return addLinkedFailure(loadsAndWorkDataset());
  }

  // The headline behaviour change: the ~300-character `--skillOutcomes '[…]'` ceremony is gone.
  describe("loaded-but-unrated no longer blocks (zero required calls)", () => {
    it("does not block a session that merely loaded skills and then worked", () => {
      expect(resolveCloseoutBlockDecision({ dataset: loadsAndWorkDataset(), scope: scopeFixture() }))
        .toEqual({ blocked: false });
    });

    // The loaded skill row must EXIST for this to mean anything: with no row at all the predicate
    // short-circuits on `candidates.length` and the case passes without ever reaching a text match.
    it("does not block when a failed call's tool is named by NO loaded skill", () => {
      const dataset = addLinkedFailure(loadsAndWorkDataset());
      // Retool the only failure to something the skill's body does not mention.
      const failure = dataset.receipts.find((receipt) => receipt.id === "rcpt_push_failed");
      failure!.toolName = "stripe.create_charge";
      const skill = dataset.skills.find((item) => item.id === "skill_serai_delegation");
      expect(skill, "fixture lost the loaded skill row").toBeTruthy();
      expect(`${skill!.draftContent} ${skill!.description}`).not.toContain("stripe");
      expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(false);
    });

    // MAJOR-1 (round 1): a ≥5-char SUBSTRING match made `Write` link to any body saying "rewrite",
    // so an unrelated skill earned a hard Stop. Bare host verbs never link now.
    it.each([
      ["a bare host verb inside a longer word", "Rewrite the brief before you ship.", "Write"],
      ["a bare host verb named outright", "The hub writes a receipt first.", "Write"],
      ["a bare host verb in a code span", "Use `WebFetch` only on public hosts.", "WebFetch"],
      ["the hub's own governed call", "Route governed calls through hub_invoke_tool.", "hub_invoke_tool"]
    ])("does not block on %s", (_label, body, toolName) => {
      const dataset = addLinkedFailure(loadsAndWorkDataset());
      dataset.skills.find((item) => item.id === "skill_serai_delegation")!.draftContent = body;
      const failure = dataset.receipts.find((receipt) => receipt.id === "rcpt_push_failed");
      failure!.toolName = toolName;
      const facts = resolveSessionCloseoutEligibility({ dataset, scope: scopeFixture() });
      expect(facts.facts.find((fact) => fact.slug === "serai-delegation")?.linkedFailure).toBeUndefined();
      expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(false);
    });

    // Control for the four rows above: the same fixture with a provider-qualified tool the body
    // names DOES block, so the rows prove the predicate narrowed rather than broke.
    it("still blocks on a provider-qualified tool the skill names", () => {
      expect(resolveCloseoutBlockDecision({ dataset: owedDataset(), scope: scopeFixture() }).blocked).toBe(true);
    });

    it("does not block when a longer identifier merely contains the tool name", () => {
      const dataset = addLinkedFailure(loadsAndWorkDataset());
      dataset.skills.find((item) => item.id === "skill_serai_delegation")!.draftContent =
        "Run mygithub.push_branchx once the lane reports green.";
      expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(false);
    });

    it("does not block when the failure preceded the load", () => {
      const dataset = addLinkedFailure(loadsAndWorkDataset());
      const failure = dataset.receipts.find((receipt) => receipt.id === "rcpt_push_failed");
      failure!.startedAt = "2026-07-05T23:59:00.000Z";
      failure!.completedAt = "2026-07-05T23:59:00.000Z";
      expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(false);
    });

    it("does not block when the named call SUCCEEDED after the load", () => {
      const dataset = addLinkedFailure(loadsAndWorkDataset());
      dataset.receipts.find((receipt) => receipt.id === "rcpt_push_failed")!.status = "executed";
      expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(false);
    });
  });

  it.each(["off", "remind"] as const)("never blocks under %s even when closeout is owed", (mode) => {
    const dataset = owedDataset();
    setMode(dataset, mode);
    expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(false);
  });

  it("blocks once on an unrated linked failure, naming the skill and the tool", () => {
    const decision = resolveCloseoutBlockDecision({ dataset: owedDataset(), scope: scopeFixture() });
    expect(decision.blocked).toBe(true);
    // Slugified + sorted so the reason is byte-stable regardless of event order.
    expect(decision.loadedSkills).toEqual(["serai-codex-fleet", "serai-delegation"]);
    expect(decision.reason).toContain("serai-delegation → github.push_branch failed");
    expect(decision.reason).toContain("re-fires only until a rating or closeout for this session is recorded");
    // The correction is ONE verb with ONE argument the agent actually owns.
    expect(decision.reason).toContain(SKILL_CLOSEOUT_CORRECTION_LINE);
    expect(decision.reason).toContain("hub skill rate <slug> misled|stale");
  });

  // Hard law (autoskill-0912, launch contract): the Stop line never teaches the ceremony back.
  it.each([
    ["a JSON outcome array", /--skillOutcomes/],
    ["a JSON array literal", /\[\s*\{/],
    ["the helped verdict", /helped/],
    ["a workspace flag", /--workspace\b/],
    ["a project flag", /--project\b/],
    ["an actor flag", /--actor\b/]
  ])("the blocking Stop line never prints %s", (_label, pattern) => {
    const decision = resolveCloseoutBlockDecision({ dataset: owedDataset(), scope: scopeFixture() });
    expect(decision.blocked).toBe(true);
    expect(decision.reason).not.toMatch(pattern);
  });

  it("an explicit misled rating for the failing skill clears the block", () => {
    const dataset = owedDataset();
    dataset.skillOutcomeEvents.push(outcomeEventFixture({
      skillId: "skill_serai_delegation",
      outcome: "misled"
    }));
    expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(false);
  });

  it("does not claim zero hub feedback when the session point read proves a scratchpad note", () => {
    const decision = resolveCloseoutBlockDecision({
      dataset: owedDataset(),
      scope: scopeFixture(),
      sessionSignals: {
        authoritative: true,
        blockedMarkerPresent: false,
        satisfiedMarkerPresent: false,
        ratedOutcomesPresent: false,
        testingStageNotePresent: true
      },
      testingStage: {
        enabled: true,
        minNotesPerSession: 3,
        nudgeEveryNToolCalls: 12,
        source: "profile"
      }
    });

    expect(decision.blocked).toBe(true);
    expect(decision.reason).not.toContain("logged no hub feedback");
  });

  // Regression (live 2026-08-14): surface DETECTION drifts. The rating that paid session
  // 5eaf4b96's closeout persisted under surface `codex` while the Stop hook that kept nagging
  // evaluated as `claude-code`, so a surface-matched scan could not see the paid debt. Closeout
  // evidence is keyed on (workspace, session) — never on surface or actor.
  it.each([
    ["satisfied", CLOSEOUT_ENFORCEMENT_SATISFIED],
    ["blocked", CLOSEOUT_ENFORCEMENT_BLOCKED]
  ])("does not block when a same-session %s marker was recorded under a drifted surface", (_label, marker) => {
    const dataset = owedDataset();
    dataset.hookEvents.push(hookEventFixture({
      id: `hook_evt_drifted_surface_${marker}`,
      surface: "codex",
      eventName: "Stop",
      createdAt: "2026-07-06T00:02:00.000Z",
      metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: marker }
    }));

    expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(false);
  });

  it("still blocks when the only marker belongs to a different session", () => {
    const dataset = owedDataset();
    dataset.hookEvents.push(hookEventFixture({
      id: "hook_evt_other_session_marker",
      sessionId: "sess-someone-else",
      eventName: "Stop",
      createdAt: "2026-07-06T00:02:00.000Z",
      metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_SATISFIED }
    }));

    expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(true);
  });

  it("defaults to block_once for claude-code when dogfood mode is active and no workspace dial is set", () => {
    const dataset = addLinkedFailure(dogfoodModeDataset());
    dataset.hookEvents.push(
      hookEventFixture({
        id: "hook_evt_dogfood_load",
        createdAt: "2026-07-06T00:00:00.000Z",
        metadata: { loadedSkillNames: ["serai-delegation"] }
      }),
      hookEventFixture({
        id: "hook_evt_dogfood_work",
        createdAt: "2026-07-06T00:01:00.000Z",
        metadata: {}
      })
    );

    const decision = resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() });

    expect(decision.blocked).toBe(true);
    expect(decision.loadedSkills).toEqual(["serai-delegation"]);
  });

  it("respects an explicit workspace closeout dial over the dogfood default", () => {
    const dataset = dogfoodModeDataset();
    setMode(dataset, "remind");
    dataset.hookEvents.push(hookEventFixture({ metadata: { loadedSkillNames: ["serai-delegation"] } }));

    expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(false);
  });

  it("does not block for surfaces without a blocking-stop channel", () => {
    const dataset = createDemoDataset();
    setMode(dataset, "block_once");
    dataset.hookEvents.push(hookEventFixture({ surface: "codex", metadata: { loadedSkillNames: ["serai-delegation"] } }));
    const decision = resolveCloseoutBlockDecision({ dataset, scope: scopeFixture({ surface: "codex" }) });
    expect(decision.blocked).toBe(false);
  });

  it("guard 1: never blocks when the harness re-fires with stop_hook_active", () => {
    const decision = resolveCloseoutBlockDecision({
      dataset: owedDataset(),
      scope: scopeFixture(),
      stopHookActive: true
    });
    expect(decision.blocked).toBe(false);
  });

  it("guard 2: never blocks twice — a prior same-session blocked marker suppresses", () => {
    const dataset = owedDataset();
    dataset.hookEvents.push(
      hookEventFixture({
        eventName: "Stop",
        metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_BLOCKED }
      })
    );
    expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(false);
  });

  it("headless Claude spends block_once against the logical fleet session, not its native session", () => {
    const dataset = owedDataset();
    dataset.hookEvents.push(
      hookEventFixture({
        sessionId: "claude-native-session",
        eventName: "Stop",
        metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_BLOCKED }
      })
    );

    expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(true);

    dataset.hookEvents.push(
      hookEventFixture({
        sessionId: SESSION,
        eventName: "Stop",
        metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_BLOCKED }
      })
    );
    expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(false);
  });

  it("headless Claude accepts authoritative satisfaction for the logical fleet session", () => {
    const dataset = owedDataset();
    expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(true);

    expect(resolveCloseoutBlockDecision({
      dataset,
      scope: scopeFixture(),
      sessionSignals: {
        authoritative: true,
        blockedMarkerPresent: false,
        satisfiedMarkerPresent: true,
        ratedOutcomesPresent: false
      }
    })).toEqual({ blocked: false });
  });

  it("evicted-marker regression: an evicted blocked marker from the snapshot is recovered by authoritative session signals", () => {
    const dataset = owedDataset();
    expect(dataset.hookEvents.some((event) => event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY] === CLOSEOUT_ENFORCEMENT_BLOCKED)).toBe(false);

    const decision = resolveCloseoutBlockDecision({
      dataset,
      scope: scopeFixture(),
      sessionSignals: {
        authoritative: true,
        blockedMarkerPresent: true,
        satisfiedMarkerPresent: false,
        ratedOutcomesPresent: false
      }
    });

    expect(decision).toEqual({ blocked: false });
  });

  it("local-only ratings clear the debt through the durable satisfied marker", () => {
    const dataset = owedDataset();
    expect(dataset.skillOutcomeEvents).toHaveLength(0);

    expect(resolveCloseoutBlockDecision({
      dataset,
      scope: scopeFixture(),
      sessionSignals: {
        authoritative: true,
        blockedMarkerPresent: false,
        satisfiedMarkerPresent: true,
        ratedOutcomesPresent: false
      }
    })).toEqual({ blocked: false });
  });

  it.each([
    { marker: false, outcome: false },
    { marker: true, outcome: false },
    { marker: false, outcome: true },
    { marker: true, outcome: true }
  ])("non-authoritative signals preserve snapshot-only behavior for marker=$marker outcome=$outcome", ({ marker, outcome }) => {
    const dataset = owedDataset();
    if (marker) {
      dataset.hookEvents.push(hookEventFixture({
        eventName: "Stop",
        metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_BLOCKED }
      }));
    }
    if (outcome) dataset.skillOutcomeEvents.push(outcomeEventFixture());
    const withoutSignals = resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() });
    const withFailedSignals = resolveCloseoutBlockDecision({
      dataset,
      scope: scopeFixture(),
      sessionSignals: {
        authoritative: false,
        blockedMarkerPresent: !marker,
        satisfiedMarkerPresent: !marker,
        ratedOutcomesPresent: !outcome
      }
    });
    expect(withFailedSignals).toEqual(withoutSignals);
  });

  it.each([
    ["no loaded skills", () => {
      const dataset = createDemoDataset();
      setMode(dataset, "block_once");
      return dataset;
    }],
    ["in-window blocked marker", () => {
      const dataset = owedDataset();
      dataset.hookEvents.push(hookEventFixture({ metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_BLOCKED } }));
      return dataset;
    }],
    ["in-window outcome", () => {
      const dataset = owedDataset();
      dataset.skillOutcomeEvents.push(outcomeEventFixture());
      return dataset;
    }]
  ] as const)("empty authoritative signals never manufacture a block for %s", (_label, makeDataset) => {
    expect(resolveCloseoutBlockDecision({
      dataset: makeDataset(),
      scope: scopeFixture(),
      sessionSignals: {
        authoritative: true,
        blockedMarkerPresent: false,
        satisfiedMarkerPresent: false,
        ratedOutcomesPresent: false
      }
    }).blocked).toBe(false);
  });

  it("does not block when nothing was loaded", () => {
    const dataset = createDemoDataset();
    setMode(dataset, "block_once");
    expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(false);
  });

  it("does not demand ratings at the first turn boundary after a skill preload, then becomes mandatory after work", () => {
    const dataset = createDemoDataset();
    setMode(dataset, "block_once");
    dataset.hookEvents.push(hookEventFixture({
      id: "hook_evt_preload_only",
      eventName: "SessionStart",
      createdAt: "2026-07-06T00:00:00.000Z",
      metadata: { loadedSkillNames: ["serai-delegation"] }
    }));

    expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() })).toEqual({ blocked: false });

    dataset.hookEvents.push(hookEventFixture({
      id: "hook_evt_work_after_preload",
      eventName: "PostToolUse",
      createdAt: "2026-07-06T00:01:00.000Z",
      metadata: {}
    }));
    addLinkedFailure(dataset);
    expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(true);
  });

  it("payload outcomes clear the debt", () => {
    const decision = resolveCloseoutBlockDecision({
      dataset: owedDataset(),
      scope: scopeFixture(),
      payloadSkillOutcomes: [{ slug: "serai-delegation", outcome: "helped" }]
    });
    expect(decision.blocked).toBe(false);
  });

  it("same-session outcome events clear the debt", () => {
    const dataset = owedDataset();
    dataset.skillOutcomeEvents.push(outcomeEventFixture());
    expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(false);
  });

  it("same-session outcome events from other projects do not clear this project's debt", () => {
    const dataset = owedDataset();
    dataset.skillOutcomeEvents.push(outcomeEventFixture({ projectId: "proj_other" }));
    expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(true);
  });

  it("outcome events from OTHER sessions do not clear the debt", () => {
    const dataset = owedDataset();
    dataset.skillOutcomeEvents.push(outcomeEventFixture({ sessionId: "sess-other" }));
    expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(true);
  });

  it("cross-actor isolation: another actor's loads never trip this actor's block", () => {
    const dataset = createDemoDataset();
    setMode(dataset, "block_once");
    dataset.hookEvents.push(hookEventFixture({ actorId: "agent_claude", metadata: { loadedSkillNames: ["serai-delegation"] } }));
    expect(resolveCloseoutBlockDecision({ dataset, scope: scopeFixture() }).blocked).toBe(false);
  });

  it("payload-declared loads alone defer the demand at a turn boundary", () => {
    const dataset = createDemoDataset();
    setMode(dataset, "block_once");
    const decision = resolveCloseoutBlockDecision({
      dataset,
      scope: scopeFixture(),
      payloadLoadedSkillNames: ["serai-delegation"]
    });
    expect(decision).toEqual({ blocked: false });
  });

  // A genuine session end still makes the closeout ELIGIBLE (that contract is unchanged), but a
  // payload-only declaration carries no observable load boundary, so no failure can be linked to it
  // and the hub records what it observed instead of interrupting.
  it("treats payload-declared loads as eligible at a genuine session end without blocking", () => {
    const dataset = addLinkedFailure(createDemoDataset());
    setMode(dataset, "block_once");
    const eligibility = resolveSessionCloseoutEligibility({
      dataset,
      scope: scopeFixture(),
      payloadLoadedSkillNames: ["serai-delegation"],
      genuineSessionEnd: true
    });
    expect(eligibility.eligible).toBe(true);
    expect(eligibility.loadedSkills).toEqual(["serai-delegation"]);
    // MAJOR-2 (round 1): this returned `loadedCount: 0, workAfterLoadCount: 0` and the renderer
    // printed "loaded 0× · no work" for a session that HAD done governed work — a false claim, not
    // an unknown. A declared load is still a load; only its boundary is unknown, so the work window
    // is the whole session and no failure is ever linked to it.
    expect(eligibility.facts[0]).toMatchObject({
      slug: "serai-delegation",
      source: "declared",
      loadedCount: 1,
      workAfterLoadCount: 1
    });
    expect(eligibility.facts[0]?.firstLoadAt).toBeUndefined();
    expect(eligibility.facts[0]?.linkedFailure).toBeUndefined();
    expect(renderSessionSkillCloseoutLines(eligibility.facts)[0]).toContain("serai-delegation loaded · work followed");

    expect(resolveCloseoutBlockDecision({
      dataset,
      scope: scopeFixture(),
      payloadLoadedSkillNames: ["serai-delegation"],
      genuineSessionEnd: true
    })).toEqual({ blocked: false });
  });

  it("sessionless scopes never block because the once-per-session budget is unenforceable", () => {
    const dataset = createDemoDataset();
    setMode(dataset, "block_once");
    const scope = scopeFixture({ sessionId: undefined });
    dataset.hookEvents.push(hookEventFixture({ sessionId: undefined, metadata: { loadedSkillNames: ["serai-delegation"] } }));
    dataset.skillOutcomeEvents.push(outcomeEventFixture({ sessionId: undefined }));
    expect(resolveCloseoutBlockDecision({ dataset, scope }).blocked).toBe(false);
  });

  it("an explicit mode input overrides the workspace settings read", () => {
    const dataset = owedDataset();
    setMode(dataset, "remind");
    const decision = resolveCloseoutBlockDecision({ dataset, scope: scopeFixture(), mode: "block_once" });
    expect(decision.blocked).toBe(true);
  });
});

describe("readSessionCloseoutSignalsOnStore", () => {
  it("computes authoritative signals from the full in-memory dataset using workspace and session only", async () => {
    const dataset = createDemoDataset();
    dataset.hookEvents.push(
      hookEventFixture({ projectId: "proj_other", actorId: "agent_other", surface: "codex", metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_SATISFIED } })
    );
    dataset.skillOutcomeEvents.push(outcomeEventFixture({ projectId: "proj_other" }));

    await expect(readSessionCloseoutSignalsOnStore(new InMemoryHubStore(dataset), {
      workspaceId: WS,
      sessionId: SESSION
    })).resolves.toEqual({
      authoritative: true,
      blockedMarkerPresent: false,
      satisfiedMarkerPresent: true,
      ratedOutcomesPresent: true
    });
  });

  it("returns no signals when the session id is absent", async () => {
    await expect(readSessionCloseoutSignalsOnStore(new InMemoryHubStore(createDemoDataset()), {
      workspaceId: WS,
      sessionId: undefined
    })).resolves.toBeUndefined();
  });

  it("issues bounded Supabase point reads with the exact workspace, session, metadata, and limit filters", async () => {
    const calls: Array<{ table: string; filters: Array<[string, unknown]>; inFilters: Array<[string, unknown[]]>; limits: number[] }> = [];
    function makeBuilder(table: string) {
      const call = { table, filters: [] as Array<[string, unknown]>, inFilters: [] as Array<[string, unknown[]]>, limits: [] as number[] };
      calls.push(call);
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (column: string, value: unknown) => { call.filters.push([column, value]); return builder; },
        in: (column: string, values: unknown[]) => { call.inFilters.push([column, [...values]]); return builder; },
        limit: (value: number) => { call.limits.push(value); return builder; },
        abortSignal: () => builder,
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => Promise.resolve({
          data: table === "hook_events"
            ? [{ metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_BLOCKED } }, { metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_SATISFIED } }]
            : [{ id: table === "skill_outcome_events" ? "outcome-1" : "note-1" }],
          error: null
        }).then(onFulfilled, onRejected)
      };
      return builder;
    }
    const store = new SupabaseHubStore(createDemoDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient
    });

    await expect(store.readSessionCloseoutSignals({ workspaceId: WS, sessionId: SESSION })).resolves.toEqual({
      authoritative: true,
      blockedMarkerPresent: true,
      satisfiedMarkerPresent: true,
      ratedOutcomesPresent: true,
      testingStageNotePresent: true
    });
    expect(calls).toEqual([
      {
        table: "hook_events",
        filters: [["workspace_id", WS], ["session_id", SESSION]],
        inFilters: [["metadata->>closeoutEnforcement", [CLOSEOUT_ENFORCEMENT_BLOCKED, CLOSEOUT_ENFORCEMENT_SATISFIED]]],
        limits: [2]
      },
      {
        table: "skill_outcome_events",
        filters: [["workspace_id", WS], ["session_id", SESSION]],
        inFilters: [],
        limits: [1]
      },
      {
        table: "scratchpad_notes",
        filters: [["workspace_id", WS], ["session_id", SESSION]],
        inFilters: [],
        limits: [1]
      }
    ]);
  });

  it("fails open as non-authoritative when a Supabase point read times out", async () => {
    vi.useFakeTimers();
    const previous = process.env.SERAI_SUPABASE_KEYED_TIMEOUT_MS;
    process.env.SERAI_SUPABASE_KEYED_TIMEOUT_MS = "5";
    try {
      function makeBuilder() {
        let signal: AbortSignal | undefined;
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: () => builder,
          in: () => builder,
          limit: () => builder,
          abortSignal: (value: AbortSignal) => { signal = value; return builder; },
          then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => new Promise((resolve) => {
            signal?.addEventListener("abort", () => resolve({ data: null, error: { message: "TimeoutError: point read aborted" } }), { once: true });
          }).then(onFulfilled, onRejected)
        };
        return builder;
      }
      const store = new SupabaseHubStore(createDemoDataset(), {
        url: "http://127.0.0.1:1",
        serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
        client: { from: () => makeBuilder() } as unknown as SupabaseClient
      });
      const pending = store.readSessionCloseoutSignals({ workspaceId: WS, sessionId: SESSION });
      await vi.advanceTimersByTimeAsync(5);
      await expect(pending).resolves.toEqual({
        authoritative: false,
        blockedMarkerPresent: false,
        satisfiedMarkerPresent: false,
        ratedOutcomesPresent: false
      });
    } finally {
      if (previous === undefined) delete process.env.SERAI_SUPABASE_KEYED_TIMEOUT_MS;
      else process.env.SERAI_SUPABASE_KEYED_TIMEOUT_MS = previous;
      vi.useRealTimers();
    }
  });
});

// The single predicate both Stop channels resolve satisfaction through. Pinning it directly is
// what keeps the blocking decision and the non-blocking reminder from drifting apart again.
describe("resolveSessionCloseoutEvidence", () => {
  const evidenceScope = { workspaceId: WS, sessionId: SESSION };

  it("reports no evidence for a clean session", () => {
    expect(resolveSessionCloseoutEvidence({ hookEvents: [], skillOutcomeEvents: [] }, evidenceScope)).toEqual({
      blockedMarkerPresent: false,
      satisfiedMarkerPresent: false,
      ratedOutcomesPresent: false
    });
  });

  // A13 / E10 (cluster cd9e52f0): the harness re-keyed the session mid-run, ~50 minutes after the
  // closeout and three scratchpad notes were recorded under the original id. A re-key hands the
  // new session a NEW transcript path; only the working directory survives it.
  describe("identity fallback across a mid-run re-key", () => {
    const OLD_SESSION = "sess-before-rekey";
    const RECORDED_AT = "2026-07-06T00:00:00.000Z";
    const FIFTY_MINUTES_LATER = "2026-07-06T00:50:00.000Z";
    const CWD = "/work/project";

    function rekeyDataset(options: {
      marker?: string;
      priorCwd?: string;
      priorTranscript?: string;
      notes?: Array<{ sessionId: string; projectId?: string }>;
    } = {}) {
      const notes = options.notes ?? [{ sessionId: OLD_SESSION }];
      return {
        hookEvents: [hookEventFixture({
          sessionId: OLD_SESSION, receiptId: "rekey-receipt", createdAt: RECORDED_AT, eventName: "Stop",
          metadata: options.marker === undefined
            ? { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_SATISFIED }
            : options.marker === "none" ? {} : { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: options.marker }
        })],
        receipts: [{
          id: "rekey-receipt", workspaceId: WS, projectId: PROJECT, actorId: ACTOR,
          toolName: "hub_hook_stop", riskLevel: "read" as const, inputHash: "rekey",
          status: "executed" as const, startedAt: RECORDED_AT,
          metadata: { harness: { transcriptPath: options.priorTranscript ?? "/tmp/transcripts/a.jsonl", cwd: options.priorCwd ?? CWD } }
        }],
        skillOutcomeEvents: [],
        scratchpadNotes: notes.map((note, index) => ({
          id: `note-rekey-${index}`, workspaceId: WS, scope: "project" as const, projectId: note.projectId ?? PROJECT,
          ownerId: ACTOR, createdBy: ACTOR, surface: "claude-code" as const,
          runtimeFamily: "coding-agent" as const, sessionId: note.sessionId,
          kind: "bug" as const, status: "open" as const, title: "Hub feedback", body: "Observed issue",
          sourceReceiptIds: [], createdAt: RECORDED_AT, updatedAt: RECORDED_AT
        }))
      };
    }

    function rekeyScope(overrides: { now?: string; transcriptPath?: string; cwd?: string; withinMs?: number } = {}) {
      return {
        ...evidenceScope,
        projectId: PROJECT,
        now: overrides.now ?? FIFTY_MINUTES_LATER,
        identityFallback: {
          actorId: ACTOR,
          surface: "claude-code" as const,
          transcriptPath: overrides.transcriptPath ?? "/tmp/transcripts/b.jsonl",
          cwd: overrides.cwd ?? CWD,
          ...(overrides.withinMs === undefined ? {} : { withinMs: overrides.withinMs })
        }
      };
    }

    it("recovers the closeout and the testing feedback of the canonical fifty-minute re-key under a new transcript", () => {
      expect(resolveSessionCloseoutEvidence(rekeyDataset(), rekeyScope())).toMatchObject({
        satisfiedMarkerPresent: true,
        testingStageNotePresent: true
      });
    });

    it("recovers testing feedback from the original session even when it recorded no closeout marker", () => {
      expect(resolveSessionCloseoutEvidence(rekeyDataset({ marker: "none" }), rekeyScope())).toMatchObject({
        satisfiedMarkerPresent: false,
        blockedMarkerPresent: false,
        testingStageNotePresent: true
      });
    });

    it("matches on a shared transcript even when the working directory differs", () => {
      const evidence = resolveSessionCloseoutEvidence(
        rekeyDataset({ priorCwd: "/work/other", priorTranscript: "/tmp/transcripts/shared.jsonl" }),
        rekeyScope({ transcriptPath: "/tmp/transcripts/shared.jsonl" })
      );
      expect(evidence).toMatchObject({ satisfiedMarkerPresent: true, testingStageNotePresent: true });
    });

    it.each([
      ["a different working directory and transcript", rekeyScope({ cwd: "/work/other-repo" })],
      ["a closeout older than the window", rekeyScope({ now: "2026-07-06T02:00:00.000Z" })],
      ["a caller-narrowed window", rekeyScope({ withinMs: 30 * 60_000 })]
    ])("borrows neither marker nor feedback across %s", (_label, scope) => {
      const evidence = resolveSessionCloseoutEvidence(rekeyDataset(), scope);
      expect(evidence.satisfiedMarkerPresent).toBe(false);
      expect(evidence.testingStageNotePresent).toBeUndefined();
    });

    it("never recovers a note from another project when the caller narrows by project", () => {
      const evidence = resolveSessionCloseoutEvidence(
        rekeyDataset({ marker: "none", notes: [{ sessionId: OLD_SESSION, projectId: "proj_other" }] }),
        rekeyScope()
      );
      expect(evidence.testingStageNotePresent).toBeUndefined();
    });

    it("skips the fallback scan when the session already carries its own marker and its own note", () => {
      const dataset = rekeyDataset({ notes: [{ sessionId: OLD_SESSION }, { sessionId: SESSION }] });
      dataset.hookEvents.push(hookEventFixture({
        sessionId: SESSION, eventName: "Stop", createdAt: FIFTY_MINUTES_LATER,
        metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_BLOCKED }
      }));
      let receiptReads = 0;
      const receipts = dataset.receipts;
      const counted = Object.defineProperty({ ...dataset }, "receipts", {
        get: () => { receiptReads += 1; return receipts; }
      });

      const evidence = resolveSessionCloseoutEvidence(counted, rekeyScope());
      // The session's own blocked marker stands; the other session's satisfied marker is not borrowed.
      expect(evidence).toMatchObject({ blockedMarkerPresent: true, satisfiedMarkerPresent: false, testingStageNotePresent: true });
      expect(receiptReads).toBe(0);
    });

    it("still runs the fallback for feedback when the session has its own marker but logged no note", () => {
      const dataset = rekeyDataset();
      dataset.hookEvents.push(hookEventFixture({
        sessionId: SESSION, eventName: "Stop", createdAt: FIFTY_MINUTES_LATER,
        metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_BLOCKED }
      }));

      expect(resolveSessionCloseoutEvidence(dataset, rekeyScope())).toMatchObject({
        blockedMarkerPresent: true,
        satisfiedMarkerPresent: false,
        testingStageNotePresent: true
      });
    });
  });

  it.each([
    [CLOSEOUT_ENFORCEMENT_BLOCKED, "blockedMarkerPresent"],
    [CLOSEOUT_ENFORCEMENT_SATISFIED, "satisfiedMarkerPresent"]
  ] as const)("reads the %s marker regardless of the surface it was recorded under", (marker, field) => {
    const evidence = resolveSessionCloseoutEvidence({
      hookEvents: [hookEventFixture({
        surface: "hermes",
        eventName: "Stop",
        metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: marker }
      })],
      skillOutcomeEvents: []
    }, evidenceScope);
    expect(evidence[field]).toBe(true);
    expect(sessionCloseoutSatisfied(evidence)).toBe(marker === CLOSEOUT_ENFORCEMENT_SATISFIED);
  });

  // Bounded point reads (Supabase, the local mirror) omit the project and match the session alone;
  // dataset scans that hold the acting project pass it and keep project isolation.
  it("counts the session's rated outcomes across projects when no project narrowing is supplied", () => {
    const evidence = resolveSessionCloseoutEvidence({
      hookEvents: [],
      skillOutcomeEvents: [outcomeEventFixture({ projectId: "proj_other", scope: "global" })]
    }, evidenceScope);
    expect(evidence.ratedOutcomesPresent).toBe(true);
    expect(sessionCloseoutSatisfied(evidence)).toBe(true);
  });

  it("honors project narrowing when the caller supplies one", () => {
    const dataset = {
      hookEvents: [],
      skillOutcomeEvents: [outcomeEventFixture({ projectId: "proj_other", scope: "global" })]
    };
    expect(resolveSessionCloseoutEvidence(dataset, { ...evidenceScope, projectId: PROJECT }).ratedOutcomesPresent).toBe(false);
    expect(resolveSessionCloseoutEvidence(dataset, { ...evidenceScope, projectId: "proj_other" }).ratedOutcomesPresent).toBe(true);
  });

  it("never crosses workspace or session boundaries", () => {
    const evidence = resolveSessionCloseoutEvidence({
      hookEvents: [
        hookEventFixture({
          workspaceId: "ws_other",
          eventName: "Stop",
          metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_SATISFIED }
        }),
        hookEventFixture({
          sessionId: "sess-other",
          eventName: "Stop",
          metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_BLOCKED }
        })
      ],
      skillOutcomeEvents: [
        outcomeEventFixture({ workspaceId: "ws_other" }),
        outcomeEventFixture({ sessionId: "sess-other" })
      ]
    }, evidenceScope);
    expect(evidence).toEqual({
      blockedMarkerPresent: false,
      satisfiedMarkerPresent: false,
      ratedOutcomesPresent: false
    });
  });

  it("treats a sessionless event as belonging to no session", () => {
    const evidence = resolveSessionCloseoutEvidence({
      hookEvents: [hookEventFixture({
        sessionId: undefined,
        eventName: "Stop",
        metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_SATISFIED }
      })],
      skillOutcomeEvents: [outcomeEventFixture({ sessionId: undefined })]
    }, evidenceScope);
    expect(evidence.satisfiedMarkerPresent).toBe(false);
    expect(evidence.ratedOutcomesPresent).toBe(false);
  });

  it("ignores an unrecognized marker value", () => {
    const evidence = resolveSessionCloseoutEvidence({
      hookEvents: [hookEventFixture({
        eventName: "Stop",
        metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: "pending" }
      })],
      skillOutcomeEvents: []
    }, evidenceScope);
    expect(sessionCloseoutSatisfied(evidence)).toBe(false);
  });
});

/**
 * S3-F1 — three nits from the autoskill-0912 S3 re-review, pinned as invariants rather than as
 * literals: a comment that names a symbol nothing exports, one SEC-05A status list written out
 * twice in two modules, and a JSDoc block that documents nothing.
 */
describe("S3-F1 — closeout module hygiene", () => {
  const closeoutSource = readFileSync(new URL("../src/skill-closeout-enforcement.ts", import.meta.url), "utf8");
  const attributionSource = readFileSync(new URL("../src/skill-attribution.ts", import.meta.url), "utf8");

  it("only names skill-attribution symbols that module actually exports", () => {
    // A comment is the only documentation of WHY this module reads attribution rows; a symbol name
    // that no longer resolves sends the next reader looking for code that does not exist.
    const referenced = [...closeoutSource.matchAll(/skill-attribution\.([A-Za-z_][\w]*)/g)].map((match) => match[1]!);
    // Round 2 / MINOR-3: every exported FORM, not just `export function`. The module also exports
    // consts (`SKILL_SERVE_BOUNDARY_CHECKPOINT_MODEL_V1`), types and interfaces, and a comment that
    // named one of those would have failed this test even though the symbol exists.
    const exported = new Set(
      [...attributionSource.matchAll(
        /^export (?:declare )?(?:async )?(?:function|const|let|var|class|type|interface|enum) ([A-Za-z_][\w]*)/gm
      )].map((match) => match[1]!)
    );

    expect(referenced.length).toBeGreaterThan(0);
    for (const symbol of referenced) {
      expect(exported.has(symbol), `skill-attribution.${symbol} is referenced but not exported`).toBe(true);
    }
  });

  it("carries no JSDoc block that documents nothing", () => {
    // A JSDoc block immediately followed by another JSDoc block documents nothing: its subject was
    // edited away under it. Round 2 / MINOR-3 narrows this from the previous file-wide
    // `/\*\/\s*\/\*\*/`, which also fired on a plain `/* … */` ending next to a doc comment.
    // The module convention this pins: a section banner carries its own declaration or is merged
    // into the doc below it — no bare standalone blocks.
    const orphans = [...closeoutSource.matchAll(/\/\*\*[\s\S]*?\*\//g)]
      .filter((block) => /^\s*\/\*\*/.test(closeoutSource.slice(block.index! + block[0].length)))
      .map((block) => block[0].split("\n").slice(0, 2).join(" ").trim());

    expect(orphans, "these JSDoc blocks are followed by another JSDoc, so they document nothing").toEqual([]);
  });
});

describe("S3-F1 — one SEC-05A status classification, shared by both readers", () => {
  // Round 2 / MAJOR-2: derived from the classification map, never hand-copied. A hand-copied list
  // does not grow with the enum, so the "every status is classified" test it feeds cannot see the
  // status that was just added — which is the only thing that test exists to catch.
  const SKILL_STATUSES = Object.keys(SKILL_PUBLICATION_STATUS_CLASSES) as SkillStatus[];

  it.each([
    ["candidate", "pre-publication"],
    ["draft", "pre-publication"],
    ["testing", "pre-publication"],
    ["approved", "published"],
    ["active", "published"],
    ["deprecated", "retired"],
    ["archived", "retired"]
  ] as const)("classifies %s as %s", (status, expected) => {
    expect(classifySkillPublicationStatus(status)).toBe(expected);
  });

  it("classifies every status the enum declares, with no status left to a default", () => {
    // Round 2 / MAJOR-2. The old version of this test asserted that the return value was one of
    // the three members of the function's own return type — true for every possible input,
    // including a status nobody classified. The real invariant is that the classification map and
    // the `SkillStatus` union have the SAME members: `satisfies Record<SkillStatus, …>` proves it
    // at compile time, and this proves it against the declared union at run time, so neither a new
    // enum member nor a stale map entry can pass unnoticed.
    const enumsSource = readFileSync(new URL("../src/types/enums.ts", import.meta.url), "utf8");
    const union = /export type SkillStatus =([^;]+);/.exec(enumsSource)?.[1];
    expect(union, "types/enums.ts no longer declares SkillStatus as a single-line union").toBeDefined();
    const declared = [...union!.matchAll(/"([a-z-]+)"/g)].map((match) => match[1]!);

    expect(declared.length).toBeGreaterThan(0);
    expect(new Set(SKILL_STATUSES)).toEqual(new Set(declared));
    for (const status of SKILL_STATUSES) {
      expect(classifySkillPublicationStatus(status)).toBe(SKILL_PUBLICATION_STATUS_CLASSES[status]);
    }
  });

  it("fails CLOSED on a status the classification does not know", () => {
    // Round 2 / MAJOR-2. The classifier used to `return "published"` for anything it did not
    // recognise, so a status added to the enum (or arriving off a live row written by newer code)
    // made BOTH SEC-05A readers serve the body and name the slug. An unknown status must classify
    // as neither `retired` nor `published`, which drops both readers through to their ownership
    // check — silence, not publication.
    const unknown = "quarantined" as SkillStatus;

    expect(classifySkillPublicationStatus(unknown)).toBeUndefined();
    expect(
      isSkillPrePublicationReadable({
        dataset: { actors: createDemoDataset().actors },
        workspaceId: WS,
        skill: { status: unknown, actorId: "agent_codex" }
      }),
      "an unclassified status was served to a viewer with no owner at all"
    ).toBe(false);
  });

  it("agrees with the audience-side reader on the retired and published legs", () => {
    // `isSkillPrePublicationReadable` is the other copy of this list. With no viewer at all, the
    // classification alone decides: retired is refused, published is allowed, pre-publication
    // fails closed.
    const dataset = { actors: createDemoDataset().actors };
    for (const status of SKILL_STATUSES) {
      const readable = isSkillPrePublicationReadable({
        dataset,
        workspaceId: WS,
        skill: { status, actorId: "agent_codex" }
      });
      expect(readable, `${status} disagreed with its classification`).toBe(
        classifySkillPublicationStatus(status) === "published"
      );
    }
  });
});
