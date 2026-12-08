import { describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { planObservedCloseoutSkillEvidence } from "../src/skill-attribution.js";
import { renderClaudeCodeStop } from "../src/harness-enforcement.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import { InMemoryHubStore } from "../src/store.js";
import { countTokens } from "../src/tokenizer.js";
import {
  CLOSEOUT_ENFORCEMENT_BASIS_DECLARED,
  CLOSEOUT_ENFORCEMENT_BASIS_METADATA_KEY,
  CLOSEOUT_ENFORCEMENT_BASIS_OBSERVED,
  CLOSEOUT_ENFORCEMENT_METADATA_KEY,
  CLOSEOUT_ENFORCEMENT_SATISFIED,
  CLOSEOUT_IDENTITY_FALLBACK_WINDOW_MS,
  CLOSEOUT_OBSERVED_FACTS_METADATA_KEY,
  CLOSEOUT_OBSERVED_LINE_METADATA_KEY,
  deriveCloseoutSessionIdentity,
  renderSessionSkillCloseoutLines,
  renderSkillCloseoutFactsReport,
  resolveCloseoutBlockDecision,
  resolveSessionCloseoutEligibility,
  resolveSessionCloseoutEvidence,
  resolveSessionSkillCloseoutFacts,
  sessionCloseoutSatisfied,
  sessionSkillFirstSeenAt,
  SKILL_CLOSEOUT_CORRECTION_LINE,
  SKILL_CLOSEOUT_CORRECTION_LINE_MCP,
  SKILL_CLOSEOUT_LINE_MAX_CHARS,
  stampObservedCloseout,
  unratedLinkedFailures,
  type CloseoutEnforcementScope,
  type SessionSkillCloseoutFact
} from "../src/skill-closeout-enforcement.js";
import type {
  HookEvaluation,
  HookEventRecord,
  HubDataset,
  SkillAttributionEvent,
  ToolCallReceipt
} from "../src/types.js";

/**
 * autoskill-0912 W2-C — the closeout with zero required calls.
 *
 * Two invariants are load-bearing and are asserted from several angles below:
 *   1. the load→work join is READ-TIME — it writes no outcome row, no attribution row, and can
 *      never produce `helped` (DESIGN §11 S4; the mechanism deleted on 2026-07-11);
 *   2. the rendered Stop line carries no JSON array, no `helped`, and no scope flags.
 */

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SESSION = "sess-observed-1";
const CWD = "/Users/demo/work/serai";

function scopeFixture(overrides: Partial<CloseoutEnforcementScope> = {}): CloseoutEnforcementScope {
  return { workspaceId: WS, projectId: PROJECT, sessionId: SESSION, actorId: ACTOR, surface: "claude-code", ...overrides };
}

let counter = 0;
function hookEvent(overrides: Partial<HookEventRecord> = {}): HookEventRecord {
  counter += 1;
  return {
    id: `hook_evt_observed_${counter}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    actorId: ACTOR,
    surface: "claude-code",
    sessionId: SESSION,
    eventName: "UserPromptSubmit",
    decision: "record",
    reason: "prompt recorded",
    createdAt: "2026-07-06T00:00:00.000Z",
    ...overrides
  } as HookEventRecord;
}

function receipt(overrides: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
  counter += 1;
  return {
    id: `rcpt_observed_${counter}`,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    sessionId: SESSION,
    toolName: "github.push_branch",
    riskLevel: "write",
    inputHash: `hash_${counter}`,
    status: "executed",
    startedAt: "2026-07-06T00:01:00.000Z",
    completedAt: "2026-07-06T00:01:00.000Z",
    ...overrides
  } as ToolCallReceipt;
}

/** The one in-scope hub skill every fixture below loads, named so its slug is `serai-delegation`. */
function delegationSkill(overrides: Partial<HubDataset["skills"][number]> = {}): HubDataset["skills"][number] {
  return {
    id: "skill_serai_delegation",
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    name: "Serai Delegation",
    description: "Delegate a lane, then github.push_branch the result.",
    triggerReason: "delegation lanes",
    status: "active",
    origin: "human",
    sourceReceiptIds: [],
    evidence: {},
    draftContent: "Run github.push_branch once the lane reports green.",
    createdAt: "2026-07-05T00:00:00.000Z",
    updatedAt: "2026-07-05T00:00:00.000Z",
    ...overrides
  } as HubDataset["skills"][number];
}

/** Two loaded slugs: `serai-delegation` is followed by governed work, `serai-memory` is not. */
function twoSlugDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.skills.push(delegationSkill());
  dataset.hookEvents.push(
    hookEvent({
      id: "hook_evt_observed_load_a",
      createdAt: "2026-07-06T00:00:00.000Z",
      metadata: { loadedSkillNames: ["Serai Delegation"] }
    }),
    hookEvent({
      id: "hook_evt_observed_load_b",
      createdAt: "2026-07-06T00:02:00.000Z",
      metadata: { loadedSkillNames: ["Serai Delegation", "serai-memory"] }
    })
  );
  dataset.receipts.push(receipt({ id: "rcpt_observed_work", completedAt: "2026-07-06T00:01:00.000Z" }));
  return dataset;
}

/**
 * Both slugs loaded BEFORE the session's governed work, so the closeout is eligible (work followed
 * the newest load) — the shape a real session has at a genuine Stop.
 */
function eligibleDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.skills.push(delegationSkill());
  dataset.hookEvents.push(
    hookEvent({
      id: "hook_evt_eligible_load_a",
      eventName: "SessionStart",
      createdAt: "2026-07-06T00:00:00.000Z",
      metadata: { loadedSkillNames: ["Serai Delegation"] }
    }),
    hookEvent({
      id: "hook_evt_eligible_load_b",
      createdAt: "2026-07-06T00:00:30.000Z",
      metadata: { loadedSkillNames: ["Serai Delegation", "serai-memory"] }
    })
  );
  dataset.receipts.push(receipt({ id: "rcpt_eligible_work", completedAt: "2026-07-06T00:01:00.000Z" }));
  return dataset;
}

describe("resolveSessionSkillCloseoutFacts (the read-time load→work join)", () => {
  it("counts per-slug loads and the work that followed each load", () => {
    const facts = resolveSessionSkillCloseoutFacts({ dataset: twoSlugDataset(), scope: scopeFixture() });

    expect(facts.loadedSkills).toEqual(["serai-delegation", "serai-memory"]);
    expect(facts.facts).toHaveLength(2);
    expect(facts.facts[0]).toMatchObject({
      slug: "serai-delegation",
      source: "observed",
      loadedCount: 1,
      firstLoadAt: "2026-07-06T00:00:00.000Z",
      workAfterLoadCount: 1,
      firstWorkAfterLoadAt: "2026-07-06T00:01:00.000Z",
      workReceiptId: "rcpt_observed_work"
    });
    // Loaded AFTER the only governed call, so nothing followed it.
    expect(facts.facts[1]).toMatchObject({
      slug: "serai-memory",
      source: "observed",
      loadedCount: 1,
      firstLoadAt: "2026-07-06T00:02:00.000Z",
      workAfterLoadCount: 0
    });
    expect(facts.facts[1]?.firstWorkAfterLoadAt).toBeUndefined();
    expect(facts.facts[1]?.workReceiptId).toBeUndefined();
  });

  it("writes nothing: no outcome row, no attribution row, no usage row, no receipt", () => {
    const dataset = twoSlugDataset();
    const before = {
      outcomes: dataset.skillOutcomeEvents.length,
      attributions: dataset.skillAttributionEvents.length,
      usage: dataset.skillUsage.length,
      receipts: dataset.receipts.length,
      hookEvents: dataset.hookEvents.length
    };

    resolveSessionSkillCloseoutFacts({ dataset, scope: scopeFixture() });
    resolveSessionSkillCloseoutFacts({ dataset, scope: scopeFixture() });

    expect({
      outcomes: dataset.skillOutcomeEvents.length,
      attributions: dataset.skillAttributionEvents.length,
      usage: dataset.skillUsage.length,
      receipts: dataset.receipts.length,
      hookEvents: dataset.hookEvents.length
    }).toEqual(before);
  });

  it("never produces a helped verdict — only the two the model owns can appear", () => {
    const dataset = twoSlugDataset();
    dataset.skillOutcomeEvents.push({
      id: "skill_outcome_helped",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      skillId: "skill_serai_delegation",
      outcome: "helped",
      recordedAt: "2026-07-06T00:03:00.000Z",
      sessionId: SESSION,
      inferred: false,
      createdAt: "2026-07-06T00:03:00.000Z"
    } as HubDataset["skillOutcomeEvents"][number]);

    const facts = resolveSessionSkillCloseoutFacts({ dataset, scope: scopeFixture() });
    // A `helped` rating is not a contradiction, so it is not reported as one.
    expect(facts.facts.map((fact) => fact.contradicted)).toEqual([undefined, undefined]);
    expect(JSON.stringify(facts)).not.toContain("helped");
  });

  it.each(["misled", "stale"] as const)("reports an explicit %s rating as a contradiction", (outcome) => {
    const dataset = twoSlugDataset();
    dataset.skillOutcomeEvents.push({
      id: `skill_outcome_${outcome}`,
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      skillId: "skill_serai_delegation",
      outcome,
      recordedAt: "2026-07-06T00:03:00.000Z",
      sessionId: SESSION,
      inferred: false,
      createdAt: "2026-07-06T00:03:00.000Z"
    } as HubDataset["skillOutcomeEvents"][number]);

    const facts = resolveSessionSkillCloseoutFacts({ dataset, scope: scopeFixture() });
    expect(facts.facts[0]?.contradicted).toBe(outcome);
  });

  it("prefers durable load rows over the observed-once fallback", () => {
    const dataset = twoSlugDataset();
    for (const id of ["attr_load_1", "attr_load_2"]) {
      dataset.skillAttributionEvents.push({
        id,
        workspaceId: WS,
        projectId: PROJECT,
        scope: "project",
        skillId: "skill_serai_delegation",
        eventKind: "load",
        evidenceClass: "hook_observed_load",
        sourceKind: "hook_event",
        polarity: "neutral",
        sessionId: SESSION,
        occurredAt: "2026-07-06T00:00:00.000Z",
        createdAt: "2026-07-06T00:00:00.000Z"
      } as HubDataset["skillAttributionEvents"][number]);
    }

    const facts = resolveSessionSkillCloseoutFacts({ dataset, scope: scopeFixture() });
    expect(facts.facts[0]?.loadedCount).toBe(2);
    // No ledger row for the second slug: it falls back to the observed single load.
    expect(facts.facts[1]?.loadedCount).toBe(1);
  });

  it("links a failed call only to the loaded skill whose own text names that tool", () => {
    const dataset = twoSlugDataset();
    // BOTH loaded slugs get a real skill row, or the second half of this test is vacuous: without
    // a row the predicate short-circuits on `candidates.length` and never reaches a text match.
    dataset.skills.push({
      id: "skill_serai_memory",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      name: "serai-memory",
      description: "Persist durable facts.",
      triggerReason: "durable facts",
      status: "active",
      origin: "human",
      sourceReceiptIds: [],
      evidence: {},
      draftContent: "Write the fact through mem0.add_memory once it is durable.",
      createdAt: "2026-07-05T00:00:00.000Z",
      updatedAt: "2026-07-05T00:00:00.000Z"
    } as HubDataset["skills"][number]);
    dataset.receipts.push(
      receipt({
        id: "rcpt_named_failure",
        toolName: "github.push_branch",
        status: "failed",
        startedAt: "2026-07-06T00:03:00.000Z",
        completedAt: "2026-07-06T00:03:00.000Z"
      }),
      receipt({
        id: "rcpt_unnamed_failure",
        toolName: "stripe.create_charge",
        status: "failed",
        startedAt: "2026-07-06T00:04:00.000Z",
        completedAt: "2026-07-06T00:04:00.000Z"
      })
    );

    const facts = resolveSessionSkillCloseoutFacts({ dataset, scope: scopeFixture() });
    expect(facts.facts[0]?.linkedFailure).toEqual({
      receiptId: "rcpt_named_failure",
      toolName: "github.push_branch",
      at: "2026-07-06T00:03:00.000Z"
    });
    // `serai-memory` HAS a row and names neither failed tool, so neither is attributed to it —
    // and `stripe.create_charge` is attributed to nobody at all.
    expect(facts.facts[1]?.linkedFailure).toBeUndefined();
    expect(unratedLinkedFailures(facts.facts).map((fact) => fact.slug)).toEqual(["serai-delegation"]);
  });

  it("links the tool a skill names even when an unrelated failure came first", () => {
    const dataset = twoSlugDataset();
    dataset.receipts.push(
      receipt({
        id: "rcpt_first_unrelated",
        toolName: "stripe.create_charge",
        status: "failed",
        startedAt: "2026-07-06T00:03:00.000Z",
        completedAt: "2026-07-06T00:03:00.000Z"
      }),
      receipt({
        id: "rcpt_later_named",
        toolName: "github.push_branch",
        status: "failed",
        startedAt: "2026-07-06T00:04:00.000Z",
        completedAt: "2026-07-06T00:04:00.000Z"
      })
    );
    const facts = resolveSessionSkillCloseoutFacts({ dataset, scope: scopeFixture() });
    expect(facts.facts[0]?.linkedFailure?.receiptId).toBe("rcpt_later_named");
  });

  // MAJOR-1 (round 1): the predicate was a ≥5-char SUBSTRING match, so `Write` linked to any body
  // containing "rewrite"/"writes", and `hub_invoke_tool` linked to every Serai skill by construction.
  it.each([
    ["a bare host verb inside a longer word", "Rewrite the brief before you ship.", "Write"],
    ["a bare host verb named outright", "The hub writes a receipt first.", "Write"],
    ["a short generic host tool", "Use Edit to patch the lane brief, then Read it back.", "Edit"],
    ["an unqualified provider tool", "Never use WebFetch on an internal host.", "WebFetch"],
    ["the hub's own governed call", "Route governed calls through hub_invoke_tool.", "hub_invoke_tool"],
    ["a longer identifier that merely contains the tool", "Run mygithub.push_branchx first.", "github.push_branch"]
  ])("never links %s", (_label, body, toolName) => {
    const dataset = twoSlugDataset();
    const skill = dataset.skills.find((item) => item.id === "skill_serai_delegation")!;
    // The WHOLE searched text is replaced: the fixture's description also names the tool, and
    // leaving it would make every row below pass for the wrong reason.
    skill.description = "Delegate a lane.";
    skill.triggerReason = "delegation lanes";
    skill.draftContent = body;
    dataset.receipts.push(receipt({
      id: "rcpt_generic_failure",
      toolName,
      status: "failed",
      startedAt: "2026-07-06T00:03:00.000Z",
      completedAt: "2026-07-06T00:03:00.000Z"
    }));

    const facts = resolveSessionSkillCloseoutFacts({ dataset, scope: scopeFixture() });
    expect(facts.facts[0]?.linkedFailure).toBeUndefined();
    expect(unratedLinkedFailures(facts.facts)).toEqual([]);
  });

  // Control: the same fixture with a provider-qualified name the body DOES carry still links, so
  // the matrix above proves narrowing rather than a dead predicate.
  it("still links a provider-qualified tool the body names", () => {
    const dataset = twoSlugDataset();
    dataset.receipts.push(receipt({
      id: "rcpt_qualified_failure",
      toolName: "github.push_branch",
      status: "failed",
      startedAt: "2026-07-06T00:03:00.000Z",
      completedAt: "2026-07-06T00:03:00.000Z"
    }));
    const facts = resolveSessionSkillCloseoutFacts({ dataset, scope: scopeFixture() });
    expect(facts.facts[0]?.linkedFailure?.toolName).toBe("github.push_branch");
  });

  it("counts a declared load truthfully and never links a failure to it", () => {
    const dataset = twoSlugDataset();
    dataset.receipts.push(receipt({
      id: "rcpt_declared_failure",
      toolName: "github.push_branch",
      status: "failed",
      startedAt: "2026-07-06T00:03:00.000Z",
      completedAt: "2026-07-06T00:03:00.000Z"
    }));

    const facts = resolveSessionSkillCloseoutFacts({
      dataset,
      scope: scopeFixture(),
      payloadLoadedSkillNames: ["serai-handoffs"],
      genuineSessionEnd: true
    });
    const declared = facts.facts.find((fact) => fact.slug === "serai-handoffs");
    expect(declared).toMatchObject({ source: "declared", loadedCount: 1 });
    // The window is the whole session, so real work is reported as work — not as "no work".
    expect(declared!.workAfterLoadCount).toBeGreaterThan(0);
    expect(declared!.firstLoadAt).toBeUndefined();
    // ...but with no boundary the hub cannot order the failure against the load, so it never blames it.
    expect(declared!.linkedFailure).toBeUndefined();
  });

  it.each([
    ["no loaded skills", () => createDemoDataset()],
    ["a foreign actor's loads", () => {
      const dataset = createDemoDataset();
      dataset.hookEvents.push(hookEvent({ actorId: "agent_claude", metadata: { loadedSkillNames: ["serai-memory"] } }));
      return dataset;
    }]
  ])("returns no facts for %s", (_label, makeDataset) => {
    const facts = resolveSessionSkillCloseoutFacts({ dataset: makeDataset(), scope: scopeFixture() });
    expect(facts).toMatchObject({ eligible: false, loadedSkills: [], facts: [] });
  });
});

/**
 * autoskill-0912 S3 / W0-4#2 — an attribution-ledger `load` row IS a load boundary.
 *
 * `host-integration.persistNativeSkillLoads` mints rows only from `metadata.loadedSkillNames`, and
 * only the claude-code transcript scanner fills that field (its own surface-boundary note says so),
 * so on codex / hermes the OFFER path is the sole load-row writer. A session whose loads live only
 * in `skill_attribution_events` used to resolve to zero loaded skills, and the Stop line went silent
 * for exactly the surfaces that had durable evidence. Reading those rows adds a load, never an
 * outcome: `helped` is still unreachable from here.
 */
describe("resolveSessionSkillCloseoutFacts — attribution-ledger loads (codex / hermes)", () => {
  function codexScope(overrides: Partial<CloseoutEnforcementScope> = {}): CloseoutEnforcementScope {
    return scopeFixture({ surface: "codex", ...overrides });
  }

  function ledgerLoad(overrides: Partial<SkillAttributionEvent> = {}): SkillAttributionEvent {
    counter += 1;
    return {
      id: `skill_attr_observed_${counter}`,
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      skillId: "skill_serai_delegation",
      eventKind: "load",
      evidenceClass: "hook_observed_load",
      sourceKind: "hook_event",
      polarity: "neutral",
      confidence: 0.5,
      receiptIds: [],
      sessionId: SESSION,
      sourceHash: `attr_hash_${counter}`,
      // Every load writer stamps the acting agent here (`createSkillLoadAttributionEvent` folds it in,
      // the serve-boundary checkpoint sets it explicitly) and the reader refuses a row without it.
      metadata: { actorId: ACTOR },
      occurredAt: "2026-07-06T00:00:00.000Z",
      createdAt: "2026-07-06T00:00:00.000Z",
      ...overrides
    };
  }

  /** No hook event names a skill anywhere: the ledger is the session's only load evidence. */
  function ledgerOnlyDataset(
    rows: SkillAttributionEvent[],
    skillOverrides: Partial<HubDataset["skills"][number]> = {}
  ): HubDataset {
    const dataset = createDemoDataset();
    dataset.skills.push(delegationSkill(skillOverrides));
    dataset.skillAttributionEvents.push(...rows);
    dataset.receipts.push(receipt({ id: "rcpt_ledger_work", completedAt: "2026-07-06T00:01:00.000Z" }));
    return dataset;
  }

  it("resolves a load the event stream never reported, with the row's own boundary", () => {
    const facts = resolveSessionSkillCloseoutFacts({ dataset: ledgerOnlyDataset([ledgerLoad()]), scope: codexScope() });

    expect(facts.loadedSkills).toEqual(["serai-delegation"]);
    expect(facts.facts).toHaveLength(1);
    expect(facts.facts[0]).toMatchObject({
      slug: "serai-delegation",
      source: "observed",
      loadedCount: 1,
      firstLoadAt: "2026-07-06T00:00:00.000Z",
      workAfterLoadCount: 1,
      workReceiptId: "rcpt_ledger_work"
    });
  });

  it("counts every load row for the slug and takes the earliest as the boundary", () => {
    const facts = resolveSessionSkillCloseoutFacts({
      dataset: ledgerOnlyDataset([
        ledgerLoad({ occurredAt: "2026-07-06T00:00:30.000Z" }),
        ledgerLoad({ occurredAt: "2026-07-06T00:00:10.000Z" })
      ]),
      scope: codexScope()
    });

    expect(facts.facts[0]).toMatchObject({ loadedCount: 2, firstLoadAt: "2026-07-06T00:00:10.000Z" });
  });

  it("lets the hook-event boundary win when both sources saw the same slug", () => {
    const dataset = ledgerOnlyDataset([ledgerLoad({ occurredAt: "2026-07-06T00:00:00.000Z" })]);
    dataset.hookEvents.push(hookEvent({
      id: "hook_evt_ledger_overlap",
      surface: "codex",
      createdAt: "2026-07-06T00:02:00.000Z",
      metadata: { loadedSkillNames: ["Serai Delegation"] }
    }));

    const facts = resolveSessionSkillCloseoutFacts({ dataset, scope: codexScope() });

    // The event carries the load receipt, so its boundary stays authoritative — and the 00:01 work
    // is then BEFORE the load: an observed zero, which is still a fact and still renders "no work".
    expect(facts.facts[0]).toMatchObject({ firstLoadAt: "2026-07-06T00:02:00.000Z", workAfterLoadCount: 0 });
    expect(renderSessionSkillCloseoutLines(facts.facts)[0]).toContain("serai-delegation loaded · no work");
  });

  it.each([
    ["a skill id no in-scope skill row carries", () => ledgerOnlyDataset([ledgerLoad({ skillId: "skill_absent_from_dataset" })])],
    ["another session's rows", () => ledgerOnlyDataset([ledgerLoad({ sessionId: "sess-observed-other" })])],
    ["another workspace's rows", () => ledgerOnlyDataset([ledgerLoad({ workspaceId: "ws_other" })])],
    ["a row that is not a load", () => ledgerOnlyDataset([ledgerLoad({ eventKind: "offer" })])],
    ["an unparseable timestamp", () => ledgerOnlyDataset([ledgerLoad({ occurredAt: "not-a-time", createdAt: "not-a-time" })])],
    ["a project skill owned by another project", () => ledgerOnlyDataset([ledgerLoad()], { projectId: "proj_other" })],
    // Session ids are caller-supplied: a sibling actor passing this session's id must not be handed
    // this actor's slugs in its own line, receipt, or block budget.
    ["another actor's row", () => ledgerOnlyDataset([ledgerLoad({ metadata: { actorId: "agent_other" } })])],
    ["a row that names no actor at all", () => ledgerOnlyDataset([ledgerLoad({ metadata: {} })])],
    // SEC-05A: a pre-publication draft is readable only to its owner, and this bounded read cannot
    // resolve seats — so it refuses to name one it cannot attribute to the closing actor.
    ["another actor's pre-publication draft", () => ledgerOnlyDataset([ledgerLoad()], { status: "draft", actorId: "agent_other" })],
    ["a retired skill", () => ledgerOnlyDataset([ledgerLoad()], { status: "archived" })]
  ])("never invents a load from %s", (_label, makeDataset) => {
    expect(resolveSessionSkillCloseoutFacts({ dataset: makeDataset(), scope: codexScope() }))
      .toMatchObject({ eligible: false, loadedSkills: [], facts: [] });
  });

  it("reads no ledger row at all without a session id to bound it by", () => {
    const facts = resolveSessionSkillCloseoutFacts({
      dataset: ledgerOnlyDataset([ledgerLoad({ sessionId: undefined })]),
      scope: codexScope({ sessionId: undefined })
    });

    expect(facts).toMatchObject({ eligible: false, loadedSkills: [], facts: [] });
  });

  // MINOR-3 (review): the hook-event branch removes the load's own receipt from the work window via
  // `loadReceiptIds`; a ledger boundary must do the same or the load receipt itself renders as
  // "work followed (<that receipt>)" — a new false claim of exactly the class this lane removes.
  it("excludes the load row's own receipt from the work window", () => {
    const dataset = ledgerOnlyDataset([ledgerLoad({
      receiptIds: ["rcpt_ledger_load_itself"],
      occurredAt: "2026-07-06T00:00:59.000Z"
    })]);
    dataset.receipts.push(receipt({
      id: "rcpt_ledger_load_itself",
      toolName: "hub_skill",
      startedAt: "2026-07-06T00:01:00.000Z",
      completedAt: "2026-07-06T00:01:00.000Z"
    }));

    const facts = resolveSessionSkillCloseoutFacts({ dataset, scope: codexScope() });

    // `rcpt_ledger_work` (00:01:00) is still real work; the load's own receipt is not counted.
    expect(facts.facts[0]).toMatchObject({ workAfterLoadCount: 1, workReceiptId: "rcpt_ledger_work" });
    expect(renderSessionSkillCloseoutLines(facts.facts)[0]).not.toContain("rcpt_ledger_load_itself");
  });

  it("writes nothing while reading the ledger", () => {
    const dataset = ledgerOnlyDataset([ledgerLoad()]);
    const before = {
      attributions: dataset.skillAttributionEvents.length,
      outcomes: dataset.skillOutcomeEvents.length,
      usage: dataset.skillUsage.length,
      receipts: dataset.receipts.length,
      hookEvents: dataset.hookEvents.length
    };

    resolveSessionSkillCloseoutFacts({ dataset, scope: codexScope() });

    expect({
      attributions: dataset.skillAttributionEvents.length,
      outcomes: dataset.skillOutcomeEvents.length,
      usage: dataset.skillUsage.length,
      receipts: dataset.receipts.length,
      hookEvents: dataset.hookEvents.length
    }).toEqual(before);
  });
});

describe("renderSessionSkillCloseoutLines (renderer A — the Stop line)", () => {
  const facts: SessionSkillCloseoutFact[] = [
    { slug: "serai-agent-bootstrap", source: "observed", loadedCount: 1, workAfterLoadCount: 3, workReceiptId: "rcpt_7f3a9c1d4e" },
    { slug: "serai-codex-fleet", source: "observed", loadedCount: 1, workAfterLoadCount: 0 }
  ];

  it("renders one line for both slugs plus the single correction sentence", () => {
    const lines = renderSessionSkillCloseoutLines(facts);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("skills: serai-agent-bootstrap loaded · work followed (rcpt_7f3a9…) | serai-codex-fleet loaded · no work");
    expect(lines[1]).toBe(SKILL_CLOSEOUT_CORRECTION_LINE);
  });

  it("keeps the correction sentence inside the 160-character line budget", () => {
    expect(SKILL_CLOSEOUT_CORRECTION_LINE.length).toBeLessThanOrEqual(SKILL_CLOSEOUT_LINE_MAX_CHARS);
  });

  it("splits to one line per slug once the joined form exceeds the budget", () => {
    const many: SessionSkillCloseoutFact[] = Array.from({ length: 6 }, (_unused, index) => ({
      slug: `serai-domain-skill-number-${index}`,
      source: "observed" as const,
      loadedCount: 1,
      workAfterLoadCount: index
    }));
    const lines = renderSessionSkillCloseoutLines(many);
    expect(lines).toHaveLength(many.length + 1);
    for (const line of lines.slice(0, -1)) expect(line.startsWith("skills: ")).toBe(true);
  });

  it.each([
    ["the helped verdict", /helped/],
    ["a JSON array literal", /\[\s*\{/],
    ["an outcomes flag", /--skillOutcomes/],
    ["a workspace flag", /--workspace\b/],
    ["a project flag", /--project\b/],
    ["an actor flag", /--actor\b/],
    ["a session flag", /--session\b/]
  ])("never prints %s", (_label, pattern) => {
    expect(renderSessionSkillCloseoutLines(facts).join("\n")).not.toMatch(pattern);
  });

  it("names the contradiction instead of the failure once the agent has rated it", () => {
    const rated = renderSessionSkillCloseoutLines([{
      slug: "serai-delegation",
      source: "observed",
      loadedCount: 2,
      workAfterLoadCount: 1,
      contradicted: "misled",
      linkedFailure: { receiptId: "rcpt_failed", toolName: "github.push_branch", at: "2026-07-06T00:03:00.000Z" }
    }]);
    expect(rated[0]).toContain("loaded 2×");
    expect(rated[0]).toContain("you rated it misled");
    expect(rated[0]).not.toContain("github.push_branch");
  });

  it("names the failing tool when nothing has been rated", () => {
    const unrated = renderSessionSkillCloseoutLines([{
      slug: "serai-delegation",
      source: "observed",
      loadedCount: 1,
      workAfterLoadCount: 1,
      linkedFailure: { receiptId: "rcpt_failed", toolName: "github.push_branch", at: "2026-07-06T00:03:00.000Z" }
    }]);
    expect(unrated[0]).toContain("github.push_branch failed after the load");
  });

  // autoskill-0912 S3 / SKR-38: the degraded reminder used to hand-build `workAfterLoadCount: 0`
  // for a session it had never scanned, so every sessionless / codex / hermes Stop was told
  // "no work" as a FACT. An absent count is an unknown and must say so.
  it("says the work is unknown when no scan produced a count, and never says no work", () => {
    const [line] = renderSessionSkillCloseoutLines([
      { slug: "serai-memory", source: "declared", loadedCount: 1 }
    ]);

    expect(line).toBe("skills: serai-memory loaded · work unknown");
    expect(line).not.toContain("no work");
  });

  it("still says no work for a scanned zero — the count the hub actually has", () => {
    const [line] = renderSessionSkillCloseoutLines([
      { slug: "serai-memory", source: "observed", loadedCount: 1, workAfterLoadCount: 0 }
    ]);

    expect(line).toBe("skills: serai-memory loaded · no work");
  });

  it("renders nothing when no skill was loaded", () => {
    expect(renderSessionSkillCloseoutLines([])).toEqual([]);
  });
});

describe("renderSkillCloseoutFactsReport (renderer B — hub skill doctor)", () => {
  it("renders the audit shape the design specifies, from the same facts", () => {
    expect(renderSkillCloseoutFactsReport([
      { slug: "serai-agent-bootstrap", source: "observed", loadedCount: 12, workAfterLoadCount: 11 }
    ])).toEqual(["serai-agent-bootstrap: loaded 12× · governed work followed 11× · contradicted 0×"]);
  });

  it("counts an explicit contradiction and cites a linked failure", () => {
    const [line] = renderSkillCloseoutFactsReport([{
      slug: "serai-delegation",
      source: "observed",
      loadedCount: 1,
      workAfterLoadCount: 2,
      contradicted: "stale",
      linkedFailure: { receiptId: "rcpt_failed_abcdefgh", toolName: "github.push_branch", at: "2026-07-06T00:03:00.000Z" }
    }]);
    expect(line).toContain("contradicted 1×");
    expect(line).toContain("rated stale");
    expect(line).toContain("github.push_branch failed after the load (rcpt_faile…)");
  });

  it("says so plainly when nothing was loaded", () => {
    expect(renderSkillCloseoutFactsReport([])).toEqual(["skills: none loaded in this session"]);
  });

  it("reports an unknown work count as unknown, and a scanned zero as zero", () => {
    expect(renderSkillCloseoutFactsReport([
      { slug: "serai-memory", source: "declared", loadedCount: 1 }
    ])).toEqual(["serai-memory: loaded 1× · governed work unknown · contradicted 0×"]);
    expect(renderSkillCloseoutFactsReport([
      { slug: "serai-memory", source: "observed", loadedCount: 1, workAfterLoadCount: 0 }
    ])).toEqual(["serai-memory: loaded 1× · governed work followed 0× · contradicted 0×"]);
  });

  it("never prints helped", () => {
    expect(renderSkillCloseoutFactsReport([
      { slug: "serai-memory", source: "observed", loadedCount: 3, workAfterLoadCount: 3 }
    ]).join("\n")).not.toContain("helped");
  });
});

describe("stampObservedCloseout (zero required calls)", () => {
  function stopEvaluation(dataset: HubDataset, eventName: HookEventRecord["eventName"] = "Stop") {
    const event = hookEvent({ eventName, createdAt: "2026-07-06T00:05:00.000Z", metadata: {} });
    const stopReceipt = receipt({ toolName: "hub_hook_stop", startedAt: "2026-07-06T00:05:00.000Z" });
    const facts = resolveSessionSkillCloseoutFacts({ dataset, scope: scopeFixture() });
    return { event, receipt: stopReceipt, facts };
  }

  it("stamps the satisfied marker itself, with an observed basis and the rendered line", () => {
    const dataset = eligibleDataset();
    const { event, receipt: stopReceipt, facts } = stopEvaluation(dataset);

    const result = stampObservedCloseout({ event, receipt: stopReceipt, facts, declared: false });

    expect(result).toEqual({ basis: CLOSEOUT_ENFORCEMENT_BASIS_OBSERVED, satisfied: true });
    expect(event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBe(CLOSEOUT_ENFORCEMENT_SATISFIED);
    expect(event.metadata?.[CLOSEOUT_ENFORCEMENT_BASIS_METADATA_KEY]).toBe(CLOSEOUT_ENFORCEMENT_BASIS_OBSERVED);
    expect(String(event.metadata?.[CLOSEOUT_OBSERVED_LINE_METADATA_KEY])).toContain(SKILL_CLOSEOUT_CORRECTION_LINE);
  });

  it("attaches the per-slug facts to the closeout receipt as facts, not outcome rows", () => {
    const dataset = eligibleDataset();
    const outcomesBefore = dataset.skillOutcomeEvents.length;
    const attributionsBefore = dataset.skillAttributionEvents.length;
    const { event, receipt: stopReceipt, facts } = stopEvaluation(dataset);

    stampObservedCloseout({ event, receipt: stopReceipt, facts, declared: false });

    const stamped = stopReceipt.metadata?.[CLOSEOUT_OBSERVED_FACTS_METADATA_KEY] as {
      basis: string;
      eligible: boolean;
      facts: SessionSkillCloseoutFact[];
    };
    expect(stamped.basis).toBe(CLOSEOUT_ENFORCEMENT_BASIS_OBSERVED);
    expect(stamped.eligible).toBe(true);
    expect(stamped.facts.map((fact) => fact.slug)).toEqual(["serai-delegation", "serai-memory"]);
    expect(dataset.skillOutcomeEvents).toHaveLength(outcomesBefore);
    expect(dataset.skillAttributionEvents).toHaveLength(attributionsBefore);
  });

  it("defers to an explicit declaration and never stamps over it", () => {
    const dataset = eligibleDataset();
    const { event, receipt: stopReceipt, facts } = stopEvaluation(dataset);

    const result = stampObservedCloseout({ event, receipt: stopReceipt, facts, declared: true });

    expect(result).toEqual({ basis: CLOSEOUT_ENFORCEMENT_BASIS_DECLARED, satisfied: false });
    expect(event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBeUndefined();
    expect((stopReceipt.metadata?.[CLOSEOUT_OBSERVED_FACTS_METADATA_KEY] as { basis: string }).basis)
      .toBe(CLOSEOUT_ENFORCEMENT_BASIS_DECLARED);
  });

  it("leaves the debt owing when a loaded skill's named tool failed and nobody rated it", () => {
    const dataset = eligibleDataset();
    dataset.receipts.push(receipt({
      id: "rcpt_named_failure",
      toolName: "github.push_branch",
      status: "failed",
      startedAt: "2026-07-06T00:03:00.000Z",
      completedAt: "2026-07-06T00:03:00.000Z"
    }));
    const { event, receipt: stopReceipt, facts } = stopEvaluation(dataset);

    expect(stampObservedCloseout({ event, receipt: stopReceipt, facts, declared: false }).satisfied).toBe(false);
    expect(event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBeUndefined();
  });

  it("does not satisfy a preload-only turn boundary, but still records the facts", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents.push(hookEvent({
      eventName: "SessionStart",
      createdAt: "2026-07-06T00:00:00.000Z",
      metadata: { loadedSkillNames: ["serai-memory"] }
    }));
    const { event, receipt: stopReceipt, facts } = stopEvaluation(dataset);

    expect(facts.eligible).toBe(false);
    expect(stampObservedCloseout({ event, receipt: stopReceipt, facts, declared: false }).satisfied).toBe(false);
    expect(event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBeUndefined();
    expect(stopReceipt.metadata?.[CLOSEOUT_OBSERVED_FACTS_METADATA_KEY]).toBeDefined();
  });

  it("never stamps over a blocked marker", () => {
    const dataset = eligibleDataset();
    const { event, receipt: stopReceipt, facts } = stopEvaluation(dataset);
    event.metadata = { closeoutEnforcement: "blocked" };

    expect(stampObservedCloseout({ event, receipt: stopReceipt, facts, declared: false }).satisfied).toBe(false);
    expect(event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBe("blocked");
  });

  it.each(["PostToolUse", "UserPromptSubmit", "SessionStart"] as const)("ignores the %s event", (eventName) => {
    const dataset = eligibleDataset();
    const { event, receipt: stopReceipt, facts } = stopEvaluation(dataset, eventName);

    expect(stampObservedCloseout({ event, receipt: stopReceipt, facts, declared: false }).satisfied).toBe(false);
    expect(stopReceipt.metadata?.[CLOSEOUT_OBSERVED_FACTS_METADATA_KEY]).toBeUndefined();
  });

  it("stamps PreCompact the same way as Stop", () => {
    const dataset = eligibleDataset();
    const { event, receipt: stopReceipt, facts } = stopEvaluation(dataset, "PreCompact");

    expect(stampObservedCloseout({ event, receipt: stopReceipt, facts, declared: false }).satisfied).toBe(true);
  });
});

describe("evaluateHookEvent closeout (the observed stamp on the live Stop path)", () => {
  const stopInput = {
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    sessionId: SESSION,
    surface: "claude-code" as const,
    eventName: "Stop" as const,
    task: "closeout"
  };

  it("records the observed closeout and the facts without writing an outcome row", () => {
    const dataset = eligibleDataset();
    const outcomesBefore = dataset.skillOutcomeEvents.length;
    const attributionsBefore = dataset.skillAttributionEvents.length;

    const evaluation: HookEvaluation = evaluateHookEvent(dataset, stopInput);

    expect(evaluation.event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBe(CLOSEOUT_ENFORCEMENT_SATISFIED);
    expect(evaluation.event.metadata?.[CLOSEOUT_ENFORCEMENT_BASIS_METADATA_KEY]).toBe(CLOSEOUT_ENFORCEMENT_BASIS_OBSERVED);
    const stamped = evaluation.receipt?.metadata?.[CLOSEOUT_OBSERVED_FACTS_METADATA_KEY] as {
      facts: SessionSkillCloseoutFact[];
    };
    expect(stamped.facts.map((fact) => fact.slug)).toEqual(["serai-delegation", "serai-memory"]);
    expect(evaluation.skillOutcomeSummary).toBeUndefined();
    expect(dataset.skillOutcomeEvents).toHaveLength(outcomesBefore);
    expect(dataset.skillAttributionEvents).toHaveLength(attributionsBefore);
  });

  it("records a DECLARED basis when the agent rated its own skills", () => {
    const dataset = eligibleDataset();
    const evaluation = evaluateHookEvent(dataset, {
      ...stopInput,
      skillOutcomes: [{ slug: "serai-delegation", outcome: "misled" as const, note: "stale push flow" }]
    });

    expect(evaluation.event.metadata?.[CLOSEOUT_ENFORCEMENT_BASIS_METADATA_KEY]).toBeUndefined();
    expect((evaluation.receipt?.metadata?.[CLOSEOUT_OBSERVED_FACTS_METADATA_KEY] as { basis: string }).basis)
      .toBe(CLOSEOUT_ENFORCEMENT_BASIS_DECLARED);
    // ...and the explicit rating still LANDS: precedence is not a veto on the declared path.
    expect(evaluation.skillOutcomeSummary?.applied.map((record) => record.outcome)).toEqual(["misled"]);
    expect(evaluation.receipt?.metadata?.skillOutcomesApplied).toBe(1);
  });

  /**
   * MAJOR-3 (round 1): `genuineSessionEnd` was not threaded into the observed stamp, so
   * `hub hook-session-end` (Codex's real session end, recorded under `Stop`) computed eligibility
   * the turn-boundary way, failed it on a payload-only load, and recorded NOTHING — no basis, no
   * marker — while `block_once` no longer fires for loaded-but-unrated either.
   */
  describe("a genuine session end (Codex hook-session-end)", () => {
    function payloadOnlySessionEnd(dataset: HubDataset, options: { genuineSessionEnd?: boolean } = {}) {
      return evaluateHookEvent(
        dataset,
        { ...stopInput, surface: "codex" as const, loadedSkillNames: ["serai-delegation"] },
        options
      );
    }

    it("records the observed basis and the satisfied marker on a payload-only load", () => {
      const dataset = createDemoDataset();
      dataset.receipts.push(receipt({ id: "rcpt_session_end_work" }));

      const evaluation = payloadOnlySessionEnd(dataset, { genuineSessionEnd: true });

      expect(evaluation.event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBe(CLOSEOUT_ENFORCEMENT_SATISFIED);
      expect(evaluation.event.metadata?.[CLOSEOUT_ENFORCEMENT_BASIS_METADATA_KEY]).toBe(CLOSEOUT_ENFORCEMENT_BASIS_OBSERVED);
      const stamped = evaluation.receipt?.metadata?.[CLOSEOUT_OBSERVED_FACTS_METADATA_KEY] as {
        eligible: boolean;
        facts: SessionSkillCloseoutFact[];
      };
      expect(stamped.eligible).toBe(true);
      expect(stamped.facts).toHaveLength(1);
      expect(stamped.facts[0]).toMatchObject({ slug: "serai-delegation", source: "declared", loadedCount: 1 });
    });

    it("control: the same payload-only Stop WITHOUT the flag is still a turn boundary", () => {
      const dataset = createDemoDataset();
      dataset.receipts.push(receipt({ id: "rcpt_turn_boundary_work" }));

      const evaluation = payloadOnlySessionEnd(dataset);

      expect(evaluation.event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBeUndefined();
      expect((evaluation.receipt?.metadata?.[CLOSEOUT_OBSERVED_FACTS_METADATA_KEY] as { eligible: boolean }).eligible)
        .toBe(false);
    });
  });

  it("stamps nothing for a sessionless closeout (no key to be idempotent against)", () => {
    const dataset = eligibleDataset();
    const evaluation = evaluateHookEvent(dataset, { ...stopInput, sessionId: undefined });

    expect(evaluation.event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBeUndefined();
    expect(evaluation.receipt?.metadata?.[CLOSEOUT_OBSERVED_FACTS_METADATA_KEY]).toBeUndefined();
  });
});

/**
 * MAJOR-6 (round 1): the new Stop line rendered NOWHERE on the non-blocking path — the reminder
 * still built the ~300-character `--skillOutcomes '[{"slug":…,"outcome":"helped|…"}]'` prefill, so
 * the agent saw the old ceremony while the hub had silently recorded `observed`.
 */
describe("the non-blocking Stop reminder (render-only)", () => {
  const stopInput = {
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    sessionId: SESSION,
    surface: "claude-code" as const,
    eventName: "Stop" as const,
    task: "closeout"
  };

  function persistedStop(dataset: HubDataset, transport: "cli" | "mcp" = "cli") {
    const store = new InMemoryHubStore(dataset);
    const evaluation = evaluateHookEvent(store.snapshot(), stopInput);
    return persistHookEvaluationOnHostStore({
      store,
      evaluation,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      surface: "claude-code",
      transport
    });
  }

  it("carries the observed one-liner instead of a prefilled rating array", () => {
    const persisted = persistedStop(eligibleDataset());
    const reminder = persisted.skillOutcomesReminder;

    expect(reminder?.loadedSkills).toEqual(["serai-delegation", "serai-memory"]);
    expect(reminder?.lines?.[reminder.lines.length - 1]).toBe(SKILL_CLOSEOUT_CORRECTION_LINE);
    expect(reminder?.howTo).toContain("skills: serai-delegation loaded");
    expect(reminder?.howTo).toBe(reminder?.lines?.join("\n"));
  });

  it.each([
    ["the helped verdict", /helped/],
    ["a JSON array literal", /\[\s*\{/],
    ["an outcomes flag", /--skillOutcomes/],
    ["a workspace flag", /--workspace\b/],
    ["a project flag", /--project\b/],
    ["an actor flag", /--actor\b/],
    ["a session flag", /--session\b/]
  ])("never prints %s", (_label, pattern) => {
    const persisted = persistedStop(eligibleDataset());
    expect(JSON.stringify(persisted.skillOutcomesReminder)).not.toMatch(pattern);
  });

  it("renders the shell-free correction for a transport with no shell", () => {
    const reminder = persistedStop(eligibleDataset(), "mcp").skillOutcomesReminder;
    expect(reminder?.lines?.[reminder.lines.length - 1]).toBe(SKILL_CLOSEOUT_CORRECTION_LINE_MCP);
    expect(reminder?.howTo).toContain("hub_hook_event");
    expect(reminder?.howTo).not.toContain("helped");
  });

  it("stays silent once the agent rated explicitly — there is nothing to correct", () => {
    const dataset = eligibleDataset();
    const store = new InMemoryHubStore(dataset);
    const outcomes = [{ slug: "serai-delegation", outcome: "misled" as const }];
    const evaluation = evaluateHookEvent(store.snapshot(), { ...stopInput, skillOutcomes: outcomes });
    const persisted = persistHookEvaluationOnHostStore({
      store,
      evaluation,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      surface: "claude-code",
      transport: "cli",
      skillOutcomes: outcomes
    });
    expect(persisted.skillOutcomesReminder).toBeUndefined();
  });

  it("renders the same text Claude Code's Stop hook emits as additionalContext", () => {
    const persisted = persistedStop(eligibleDataset());
    const rendered = renderClaudeCodeStop(false, persisted.reason, persisted);
    const body = JSON.parse(rendered.stdout) as { hookSpecificOutput?: { additionalContext?: string } };
    const context = body.hookSpecificOutput?.additionalContext ?? "";

    expect(context).toContain("Serai closeout reminder:");
    expect(context).toContain(SKILL_CLOSEOUT_CORRECTION_LINE);
    expect(context).not.toContain("helped");
    expect(context).not.toMatch(/--skillOutcomes/);
    expect(countTokens(context, "mixed")).toBeLessThanOrEqual(400);
  });

  it("keeps the rendered block in budget when a session loads many skills", () => {
    const dataset = eligibleDataset();
    const many = Array.from({ length: 40 }, (_unused, index) => `serai-domain-skill-number-${index}`);
    dataset.hookEvents.push(hookEvent({
      id: "hook_evt_many_loads",
      createdAt: "2026-07-06T00:00:40.000Z",
      metadata: { loadedSkillNames: many }
    }));
    const persisted = persistedStop(dataset);
    const rendered = renderClaudeCodeStop(false, persisted.reason, persisted);
    const context = (JSON.parse(rendered.stdout) as { hookSpecificOutput?: { additionalContext?: string } })
      .hookSpecificOutput?.additionalContext ?? "";

    expect(countTokens(context, "mixed")).toBeLessThanOrEqual(450);
    expect(context).toContain("loaded this session");
    expect(context).not.toContain("helped");
  });
});

/**
 * A13 / E10 (live 2026-09-12): the Stop hook re-fired under session `5e0f6b93…` although the
 * closeout had been recorded under `5e57c2a8…` — the harness re-keyed the session mid-run.
 */
describe("stable-id closeout satisfaction (A13 / E10 replay)", () => {
  const RE_KEYED = "sess-observed-rekeyed";
  const NOW = "2026-07-06T00:10:00.000Z";

  function reKeyedDataset(options: {
    priorCwd?: string;
    priorActor?: string;
    priorSurface?: HookEventRecord["surface"];
    priorAt?: string;
  } = {}): HubDataset {
    const dataset = twoSlugDataset();
    // The closeout recorded under the ORIGINAL session id, with its harness telemetry.
    dataset.receipts.push(receipt({
      id: "rcpt_prior_closeout",
      toolName: "hub_hook_stop",
      startedAt: options.priorAt ?? "2026-07-06T00:05:00.000Z",
      completedAt: options.priorAt ?? "2026-07-06T00:05:00.000Z",
      metadata: { harness: { cwd: options.priorCwd ?? CWD, transcriptPath: `${CWD}/.transcripts/a.jsonl` } }
    }));
    dataset.hookEvents.push(hookEvent({
      id: "hook_evt_prior_closeout",
      sessionId: "sess-observed-original",
      actorId: options.priorActor ?? ACTOR,
      surface: options.priorSurface ?? "claude-code",
      eventName: "Stop",
      createdAt: options.priorAt ?? "2026-07-06T00:05:00.000Z",
      receiptId: "rcpt_prior_closeout",
      metadata: { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: CLOSEOUT_ENFORCEMENT_SATISFIED }
    }));
    // The SAME run, continuing under a fresh session id on the same transcript/cwd.
    dataset.receipts.push(receipt({
      id: "rcpt_rekeyed_prompt",
      toolName: "hub_hook_user_prompt_submit",
      sessionId: RE_KEYED,
      startedAt: "2026-07-06T00:06:00.000Z",
      completedAt: "2026-07-06T00:06:00.000Z",
      metadata: { harness: { cwd: CWD, transcriptPath: `${CWD}/.transcripts/b.jsonl` } }
    }));
    dataset.hookEvents.push(hookEvent({
      id: "hook_evt_rekeyed_prompt",
      sessionId: RE_KEYED,
      createdAt: "2026-07-06T00:06:00.000Z",
      receiptId: "rcpt_rekeyed_prompt",
      metadata: {}
    }));
    return dataset;
  }

  it("treats the re-keyed session as already closed out", () => {
    const evidence = resolveSessionCloseoutEvidence(reKeyedDataset(), {
      workspaceId: WS,
      sessionId: RE_KEYED,
      projectId: PROJECT,
      now: NOW
    });
    expect(evidence.satisfiedMarkerPresent).toBe(true);
    expect(sessionCloseoutSatisfied(evidence)).toBe(true);
  });

  it("derives the run identity from the session's own persisted receipts", () => {
    expect(deriveCloseoutSessionIdentity(reKeyedDataset(), { workspaceId: WS, sessionId: RE_KEYED }))
      .toEqual({
        actorId: ACTOR,
        surface: "claude-code",
        cwd: CWD,
        transcriptPath: `${CWD}/.transcripts/b.jsonl`
      });
  });

  it.each([
    ["another actor", { priorActor: "agent_claude" }],
    ["another surface", { priorSurface: "codex" as const }],
    ["another working directory", { priorCwd: "/Users/demo/work/other-repo" }],
    ["a closeout older than the window", { priorAt: "2026-07-05T12:00:00.000Z" }]
  ])("does not borrow a closeout from %s", (_label, overrides) => {
    const evidence = resolveSessionCloseoutEvidence(reKeyedDataset(overrides), {
      workspaceId: WS,
      sessionId: RE_KEYED,
      projectId: PROJECT,
      now: NOW
    });
    expect(evidence.satisfiedMarkerPresent).toBe(false);
  });

  // Deliberate contract change (cluster cd9e52f0): 30 -> 90 minutes. The canonical E10 report
  // re-fired Stop ~50 minutes after the original closeout, which the 30-minute window missed.
  it("keeps the window wide enough for the E10 re-key gap and short enough to cover one run and nothing more", () => {
    expect(CLOSEOUT_IDENTITY_FALLBACK_WINDOW_MS).toBe(90 * 60_000);
  });

  it.each([
    ["recovers", "the canonical ~50-minute E10 gap", "2026-07-06T00:00:00.000Z", "2026-07-06T00:50:00.000Z", true],
    ["recovers", "a gap at the window edge", "2026-07-06T00:00:00.000Z", "2026-07-06T01:30:00.000Z", true],
    ["refuses", "a gap one minute past the window", "2026-07-06T00:00:00.000Z", "2026-07-06T01:31:00.000Z", false]
  ])("%s a closeout across %s", (_verb, _label, priorAt, now, satisfied) => {
    const evidence = resolveSessionCloseoutEvidence(reKeyedDataset({ priorAt }), {
      workspaceId: WS,
      sessionId: RE_KEYED,
      projectId: PROJECT,
      now
    });
    expect(evidence.satisfiedMarkerPresent).toBe(satisfied);
  });

  it("never borrows an OUTCOME row across sessions — markers only", () => {
    const dataset = reKeyedDataset();
    dataset.hookEvents = dataset.hookEvents.filter((event) => event.id !== "hook_evt_prior_closeout");
    dataset.skillOutcomeEvents.push({
      id: "skill_outcome_other_session",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      skillId: "skill_serai_delegation",
      outcome: "misled",
      recordedAt: "2026-07-06T00:05:00.000Z",
      sessionId: "sess-observed-original",
      inferred: false,
      createdAt: "2026-07-06T00:05:00.000Z"
    } as HubDataset["skillOutcomeEvents"][number]);

    const evidence = resolveSessionCloseoutEvidence(dataset, {
      workspaceId: WS,
      sessionId: RE_KEYED,
      projectId: PROJECT,
      now: NOW
    });
    expect(evidence.satisfiedMarkerPresent).toBe(false);
    expect(evidence.ratedOutcomesPresent).toBe(false);
  });

  it("spends the block budget once per RUN, not once per minted session id", () => {
    const dataset = reKeyedDataset();
    const priorEvent = dataset.hookEvents.find((event) => event.id === "hook_evt_prior_closeout");
    priorEvent!.metadata = { [CLOSEOUT_ENFORCEMENT_METADATA_KEY]: "blocked" };
    // Make the re-keyed session owe a block on its own terms: a named tool failed after the load.
    dataset.receipts.push(receipt({
      id: "rcpt_named_failure_rekeyed",
      toolName: "github.push_branch",
      sessionId: RE_KEYED,
      status: "failed",
      startedAt: "2026-07-06T00:07:00.000Z",
      completedAt: "2026-07-06T00:07:00.000Z"
    }));
    dataset.hookEvents.push(hookEvent({
      id: "hook_evt_rekeyed_load",
      sessionId: RE_KEYED,
      createdAt: "2026-07-06T00:06:30.000Z",
      metadata: { loadedSkillNames: ["Serai Delegation"] }
    }));
    const workspace = dataset.workspaces.find((item) => item.id === WS)!;
    workspace.settings = { ...(workspace.settings ?? {}), skillForge: { closeoutEnforcement: "block_once" } };
    const scope = scopeFixture({ sessionId: RE_KEYED, identity: { cwd: CWD }, now: NOW });

    expect(resolveCloseoutBlockDecision({ dataset, scope }).blocked).toBe(false);

    // Control: the same dataset WITHOUT the prior run's blocked marker does block.
    const unbounded = { ...dataset, hookEvents: dataset.hookEvents.filter((event) => event.id !== "hook_evt_prior_closeout") };
    expect(resolveCloseoutBlockDecision({ dataset: unbounded, scope }).blocked).toBe(true);
  });

  it("falls back to wall-clock time when the caller pins no now", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    try {
      const evidence = resolveSessionCloseoutEvidence(reKeyedDataset(), {
        workspaceId: WS,
        sessionId: RE_KEYED,
        projectId: PROJECT
      });
      expect(evidence.satisfiedMarkerPresent).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * B-LOAD-EVIDENCE-HARDEN — the per-slug first load boundary is one scan shared by the closeout facts
 * and the native load ledger. These pin the boundary semantics the extraction must keep.
 */
describe("the session's first load boundary per slug", () => {
  it.each([
    ["native", "native_skill_tool"], ["explicit", "explicit_report"], ["hub", "hub_load"]
  ])("uses the later %s boundary after an authoring read", (_label, sourceKind) => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [
      hookEvent({ createdAt: "2026-07-06T00:01:00.000Z", metadata: { loadedSkillNames: ["serai-memory"], loadedSkillSources: [{ name: "serai-memory", sourceKind: "skill_body_read" }] } }),
      hookEvent({ createdAt: "2026-07-06T00:02:00.000Z", metadata: { authoredSkillNames: ["serai-memory"] } }),
      hookEvent({ createdAt: "2026-07-06T00:04:00.000Z", metadata: { loadedSkillNames: ["serai-memory"], loadedSkillSources: [{ name: "serai-memory", sourceKind }] } })
    ];
    dataset.skillForgeObservations = [];
    dataset.skillAttributionEvents = [];
    dataset.receipts = [
      receipt({ completedAt: "2026-07-06T00:03:00.000Z" }),
      receipt({ id: "rcpt_genuine_work", completedAt: "2026-07-06T00:05:00.000Z" })
    ];
    expect(sessionSkillFirstSeenAt(dataset.hookEvents, scopeFixture()).get("serai-memory")?.value).toBe("2026-07-06T00:04:00.000Z");
    expect(resolveSessionSkillCloseoutFacts({ dataset, scope: scopeFixture() }).facts).toMatchObject([{
      slug: "serai-memory", firstLoadAt: "2026-07-06T00:04:00.000Z", workAfterLoadCount: 1,
      firstWorkAfterLoadAt: "2026-07-06T00:05:00.000Z", workReceiptId: "rcpt_genuine_work"
    }]);
    dataset.receipts.pop();
    expect(resolveSessionSkillCloseoutFacts({ dataset, scope: scopeFixture() }).eligible).toBe(false);
  });

  it.each([
    ["ordinary read", undefined, "skill_body_read", "2026-07-06T00:01:00.000Z"],
    ["native before edit", {}, "native_skill_tool", "2026-07-06T00:01:00.000Z"],
    ["authoring only", {}, "skill_body_read", undefined],
    ["another actor", { actorId: "agent_readonly" }, "skill_body_read", "2026-07-06T00:01:00.000Z"],
    ["another session", { sessionId: "sess-other" }, "skill_body_read", "2026-07-06T00:01:00.000Z"],
    ["another surface", { surface: "codex" }, "skill_body_read", "2026-07-06T00:01:00.000Z"]
  ] as const)("preserves %s boundaries", (_label, editScope, sourceKind, expected) => {
    const events = [hookEvent({ createdAt: "2026-07-06T00:01:00.000Z", metadata: { loadedSkillNames: ["serai-memory"], loadedSkillSources: [{ name: "serai-memory", sourceKind }] } })];
    if (editScope) events.push(hookEvent({ ...editScope, createdAt: "2026-07-06T00:02:00.000Z", metadata: { authoredSkillNames: ["serai-memory"] } }));
    expect(sessionSkillFirstSeenAt(events, scopeFixture()).get("serai-memory")?.value).toBe(expected);
  });

  function boundaryDataset(): HubDataset {
    const dataset = createDemoDataset();
    dataset.skills.push(delegationSkill());
    dataset.hookEvents.push(
      // Same instant as the next event: the id breaks the tie (`…_a` before `…_b`).
      hookEvent({ id: "hook_evt_boundary_b", createdAt: "2026-07-06T00:00:10.000Z", receiptId: "rcpt_boundary_b", metadata: { loadedSkillNames: ["serai-memory"] } }),
      hookEvent({ id: "hook_evt_boundary_a", createdAt: "2026-07-06T00:00:10.000Z", receiptId: "rcpt_boundary_a", metadata: { loadedSkillNames: ["Serai Memory", "Serai Delegation"] } }),
      // Inserted out of order: an EARLIER report of the delegation skill wins.
      hookEvent({ id: "hook_evt_boundary_early", createdAt: "2026-07-06T00:00:05.000Z", metadata: { loadedSkillNames: ["serai-delegation"] } }),
      // An unparseable time is never a boundary.
      hookEvent({ id: "hook_evt_boundary_bad_time", createdAt: "not-a-time", metadata: { loadedSkillNames: ["serai-research"] } }),
      // Another actor and another surface in the same session id do not count.
      hookEvent({ id: "hook_evt_boundary_other_actor", actorId: "agent_readonly", createdAt: "2026-07-06T00:00:01.000Z", metadata: { loadedSkillNames: ["serai-delegation"] } }),
      hookEvent({ id: "hook_evt_boundary_other_surface", surface: "codex", createdAt: "2026-07-06T00:00:01.000Z", metadata: { loadedSkillNames: ["serai-delegation"] } }),
      // Names are slugified; blank and non-string names are skipped.
      hookEvent({ id: "hook_evt_boundary_names", createdAt: "2026-07-06T00:00:20.000Z", metadata: { loadedSkillNames: ["  ", 7, "Serai Research"] } })
    );
    dataset.receipts.push(receipt({ id: "rcpt_boundary_work", completedAt: "2026-07-06T00:01:00.000Z" }));
    return dataset;
  }

  // Refactor pin: holds on the pre-extraction source, where the scan lived inline.
  it("reports each slug's earliest in-scope report as firstLoadAt", () => {
    const facts = resolveSessionCloseoutEligibility({ dataset: boundaryDataset(), scope: scopeFixture() });
    const firstLoadAt = Object.fromEntries(facts.facts.map((fact) => [fact.slug, fact.firstLoadAt]));
    expect(firstLoadAt).toEqual({
      "serai-delegation": "2026-07-06T00:00:05.000Z",
      "serai-memory": "2026-07-06T00:00:10.000Z",
      "serai-research": "2026-07-06T00:00:20.000Z"
    });
  });

  it("sessionSkillFirstSeenAt returns the same boundaries, citing the tie-winning event's receipt", () => {
    const dataset = boundaryDataset();
    const boundaries = sessionSkillFirstSeenAt(dataset.hookEvents, scopeFixture());

    expect([...boundaries.keys()].sort()).toEqual(["serai-delegation", "serai-memory", "serai-research"]);
    expect(boundaries.get("serai-memory")).toEqual({
      time: Date.parse("2026-07-06T00:00:10.000Z"),
      value: "2026-07-06T00:00:10.000Z",
      receiptId: "rcpt_boundary_a"
    });
    const facts = resolveSessionCloseoutEligibility({ dataset, scope: scopeFixture() });
    for (const fact of facts.facts) expect(boundaries.get(fact.slug)?.value).toBe(fact.firstLoadAt);
  });

  it("returns an empty map for a session with no reported load", () => {
    expect(sessionSkillFirstSeenAt(boundaryDataset().hookEvents, scopeFixture({ sessionId: "sess-nothing-loaded" })).size).toBe(0);
    expect(sessionSkillFirstSeenAt([], scopeFixture()).size).toBe(0);
  });
});

/**
 * LOADREG-F9 — the observed row's id is (model, kind, session, actor, skill). It was the fact-derived
 * sourceHash, so two Stops whose hydrated windows gave different work boundaries minted two rows.
 */
describe("observed closeout row identity (LOADREG-F9)", () => {
  function plan(firstWorkAfterLoadAt: string, workReceiptId: string) {
    const dataset = createDemoDataset();
    dataset.skills.push(delegationSkill());
    return planObservedCloseoutSkillEvidence({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      closeoutReceiptId: `rcpt_closeout_${workReceiptId}`,
      facts: {
        eligible: true,
        loadedSkills: ["serai-delegation"],
        facts: [{
          slug: "serai-delegation",
          source: "observed",
          loadedCount: 1,
          firstLoadAt: "2026-07-06T00:00:00.000Z",
          workAfterLoadCount: 1,
          firstWorkAfterLoadAt,
          workReceiptId
        }]
      }
    });
  }

  it("gives two Stops with different work boundaries the same row id per kind", () => {
    const first = plan("2026-07-06T00:01:00.000Z", "rcpt_work_one");
    const second = plan("2026-07-06T00:03:00.000Z", "rcpt_work_two");

    expect(first.map((event) => event.eventKind)).toEqual(["application", "verified_outcome"]);
    expect(second.map((event) => event.id)).toEqual(first.map((event) => event.id));
    // The sourceHash keeps folding in the fact time; only the id stopped depending on it.
    expect(second.map((event) => event.sourceHash)).not.toEqual(first.map((event) => event.sourceHash));
    expect(new Set(first.map((event) => event.id)).size).toBe(2);
  });

  it("still separates actors, sessions and kinds", () => {
    const base = plan("2026-07-06T00:01:00.000Z", "rcpt_work_one");
    const dataset = createDemoDataset();
    dataset.skills.push(delegationSkill());
    const facts = {
      eligible: true,
      loadedSkills: ["serai-delegation"],
      facts: [{ slug: "serai-delegation", source: "observed" as const, loadedCount: 1, firstLoadAt: "2026-07-06T00:00:00.000Z", workAfterLoadCount: 1, firstWorkAfterLoadAt: "2026-07-06T00:01:00.000Z" }]
    };
    const otherSession = planObservedCloseoutSkillEvidence({ dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, sessionId: "sess-observed-other", facts });
    const otherActor = planObservedCloseoutSkillEvidence({ dataset, workspaceId: WS, projectId: PROJECT, actorId: "agent_readonly", sessionId: SESSION, facts });
    const ids = new Set([...base, ...otherSession, ...otherActor].map((event) => event.id));
    expect(ids.size).toBe(6);
  });

  it("plans nothing on a second Stop once the first Stop's rows are visible (hasObservedEvidenceRow)", () => {
    const first = plan("2026-07-06T00:01:00.000Z", "rcpt_work_one");
    const dataset = createDemoDataset();
    dataset.skills.push(delegationSkill());
    dataset.skillAttributionEvents.push(...first);
    const second = planObservedCloseoutSkillEvidence({
      dataset,
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      facts: {
        eligible: true,
        loadedSkills: ["serai-delegation"],
        facts: [{ slug: "serai-delegation", source: "observed", loadedCount: 1, firstLoadAt: "2026-07-06T00:00:00.000Z", workAfterLoadCount: 2, firstWorkAfterLoadAt: "2026-07-06T00:03:00.000Z" }]
      }
    });
    expect(second).toEqual([]);
  });
});

/**
 * LOADREG-F7 — reading a skill in order to edit it is authoring, not a load: the closeout names no
 * fact for it, so no observed application/outcome row can be planned for it either.
 */
describe("an authored skill that was only read is not a closeout load (LOADREG-F7)", () => {
  const BODY = ".agents/skills/serai-delegation/SKILL.md";

  function readEditDataset(extra: HookEventRecord[] = []): HubDataset {
    const dataset = createDemoDataset();
    dataset.skills.push(delegationSkill());
    dataset.hookEvents.push(
      hookEvent({
        id: "hook_evt_f7_read",
        eventName: "PostToolUse",
        toolName: "Read",
        createdAt: "2026-07-06T00:00:00.000Z",
        metadata: {
          loadedSkillNames: ["serai-delegation"],
          loadedSkillSources: [{ name: "serai-delegation", slug: "serai-delegation", sourceKind: "skill_body_read", path: BODY }]
        }
      }),
      hookEvent({
        id: "hook_evt_f7_edit",
        eventName: "PostToolUse",
        toolName: "Edit",
        createdAt: "2026-07-06T00:00:30.000Z",
        metadata: { authoredSkillNames: ["serai-delegation"] }
      }),
      ...extra
    );
    dataset.receipts.push(receipt({ id: "rcpt_f7_work", completedAt: "2026-07-06T00:01:00.000Z" }));
    return dataset;
  }

  function planFor(dataset: HubDataset) {
    const facts = resolveSessionSkillCloseoutFacts({ dataset, scope: scopeFixture() });
    return {
      facts,
      planned: planObservedCloseoutSkillEvidence({ dataset, workspaceId: WS, projectId: PROJECT, actorId: ACTOR, sessionId: SESSION, facts })
    };
  }

  it("writes no fact and no observed row for a read-then-edit session", () => {
    const { facts, planned } = planFor(readEditDataset());
    expect(facts.loadedSkills).not.toContain("serai-delegation");
    expect(facts.facts.map((fact) => fact.slug)).not.toContain("serai-delegation");
    expect(planned).toEqual([]);
  });

  it("keeps the fact and the observed rows when the same skill was also loaded natively", () => {
    const { facts, planned } = planFor(readEditDataset([
      hookEvent({
        id: "hook_evt_f7_skill_tool",
        eventName: "PostToolUse",
        toolName: "Skill",
        createdAt: "2026-07-06T00:00:10.000Z",
        metadata: {
          loadedSkillNames: ["serai-delegation"],
          loadedSkillSources: [{ name: "serai-delegation", slug: "serai-delegation", sourceKind: "native_skill_tool" }]
        }
      })
    ]));
    expect(facts.facts.find((fact) => fact.slug === "serai-delegation")?.firstLoadAt).toBe("2026-07-06T00:00:10.000Z");
    expect(planned.map((event) => event.eventKind).sort()).toEqual(["application", "verified_outcome"]);
  });

  it("keeps a body read of a skill the session never wrote", () => {
    const dataset = readEditDataset();
    dataset.hookEvents = dataset.hookEvents.filter((event) => event.id !== "hook_evt_f7_edit");
    const { facts, planned } = planFor(dataset);
    expect(facts.facts.map((fact) => fact.slug)).toContain("serai-delegation");
    expect(planned.length).toBeGreaterThan(0);
  });

  it("treats a payload-declared load of the authored skill as a load", () => {
    const facts = resolveSessionSkillCloseoutFacts({
      dataset: readEditDataset(),
      scope: scopeFixture(),
      payloadLoadedSkillNames: ["serai-delegation"]
    });
    const fact = facts.facts.find((fact) => fact.slug === "serai-delegation");
    expect(fact?.source).toBe("declared");
    expect(fact?.firstLoadAt).toBeUndefined();
    expect(fact?.linkedFailure).toBeUndefined();
    expect(facts.eligible).toBe(false);
  });
});
