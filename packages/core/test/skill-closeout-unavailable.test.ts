import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import {
  assertDeclaredNoSkillReason,
  assertSkillCloseoutUnavailableClaim,
  assertSkillCloseoutUnavailableCode,
  classifyLegacyCloseoutUnavailable,
  CLOSEOUT_ENFORCEMENT_METADATA_KEY,
  CLOSEOUT_ENFORCEMENT_SATISFIED,
  DECLARED_NO_SKILL_REASON_MIN_LENGTH,
  isSkillCloseoutUnavailableCode,
  LEGACY_SESSIONLESS_NO_SKILL_REASON,
  readSkillCloseoutUnavailableCode,
  SKILL_CLOSEOUT_LEGACY_DEPRECATION_NOTE,
  SKILL_CLOSEOUT_UNAVAILABLE_ACTION,
  SKILL_CLOSEOUT_UNAVAILABLE_CODES,
  SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS,
  stampSatisfiedCloseoutMarker
} from "../src/skill-closeout-enforcement.js";
import {
  createSkillForgeEvaluationActionEvent,
  evaluateSkillForge,
  resolveSkillCloseoutUnavailable,
  skillCloseoutUnavailableOf
} from "../src/skill-forge.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HookEvaluation, HookEventRecord } from "../src/types.js";

/**
 * skr-p0-0905 SKR-2 — a closeout the lane COULD NOT rate is a plumbing condition, not a verdict.
 *
 * Live evidence (2026-09-05): 131 of the 172 forge-ledger actions ever recorded were `no-skill`
 * rows whose reason was the fleet brief's boilerplate "Skill outcomes are unavailable because this
 * lane has no session scope." Every sessionless codex lane closed out that way, so the ledger's
 * dominant "decision" was really a plumbing condition — and every adoption number that counts
 * no-skill verdicts inherited the lie.
 *
 * The contract pinned here:
 *   - `--skillCloseoutUnavailable <code>` records `action: "closeout-unavailable"`, no
 *     `noSkillReason`, and NO forge-action ledger row.
 *   - The legacy sentence is reclassified onto that same path, with a deprecation note, so
 *     in-flight fleets carrying the old brief stop poisoning the data immediately.
 *   - It satisfies Stop/PreCompact enforcement, but only for the governed codes.
 *   - `--noSkillReason` keeps a floor so a real verdict cannot be "n/a".
 */

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

const GENERIC_REASON = /No repeatable workflow, correction, error recovery, integration pattern, or receipt threshold was detected\./;

function closeoutMetadata(metadata: HookEventRecord["metadata"]): Record<string, unknown> {
  const value = metadata?.skillForgeCloseout;
  expect(value && typeof value === "object" && !Array.isArray(value)).toBe(true);
  return value as Record<string, unknown>;
}

function forgeInput(overrides: Record<string, unknown> = {}) {
  return {
    dataset: createDemoDataset(),
    ...SCOPE,
    task: "close out a sessionless fleet lane",
    allowNewSkillCandidate: false,
    ...overrides
  } as Parameters<typeof evaluateSkillForge>[0];
}

describe("skill closeout unavailable codes", () => {
  it("exposes exactly the three governed codes, each with its own explanation", () => {
    expect([...SKILL_CLOSEOUT_UNAVAILABLE_CODES]).toEqual([
      "no_session_scope",
      "no_skills_loaded",
      "harness_unsupported"
    ]);
    const explanations = SKILL_CLOSEOUT_UNAVAILABLE_CODES.map((code) => SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS[code]);
    expect(new Set(explanations).size).toBe(SKILL_CLOSEOUT_UNAVAILABLE_CODES.length);
    for (const explanation of explanations) expect(explanation.length).toBeGreaterThan(20);
  });

  it("keeps the legacy sentence and the no_session_scope explanation the same string", () => {
    expect(LEGACY_SESSIONLESS_NO_SKILL_REASON).toBe(SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS.no_session_scope);
  });

  it.each(SKILL_CLOSEOUT_UNAVAILABLE_CODES)("accepts %s", (code) => {
    expect(isSkillCloseoutUnavailableCode(code)).toBe(true);
    expect(assertSkillCloseoutUnavailableCode(` ${code} `)).toBe(code);
  });

  it.each([
    ["unknown code", "no_session"],
    ["empty string", ""],
    ["whitespace only", "   "],
    ["the action name", SKILL_CLOSEOUT_UNAVAILABLE_ACTION],
    ["a sentence", "this lane has no session scope"]
  ])("rejects %s with the allowed set", (_label, value) => {
    expect(isSkillCloseoutUnavailableCode(value)).toBe(false);
    expect(() => assertSkillCloseoutUnavailableCode(value))
      .toThrow(/Expected one of: no_session_scope, no_skills_loaded, harness_unsupported\./);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a number", 7],
    ["an object", { reasonCode: "no_session_scope" }]
  ])("rejects non-string %s", (_label, value) => {
    expect(isSkillCloseoutUnavailableCode(value)).toBe(false);
    expect(() => assertSkillCloseoutUnavailableCode(value)).toThrow(/Invalid skill closeout unavailable code/);
  });
});

describe("assertSkillCloseoutUnavailableClaim", () => {
  const SESSION = "11111111-2222-3333-4444-555555555555";

  it("rejects no_session_scope when a session id IS resolved, naming both honest paths", () => {
    let thrown: unknown;
    try {
      assertSkillCloseoutUnavailableClaim({ code: "no_session_scope", sessionId: SESSION, sessionIdSource: "flag" });
    } catch (error) {
      thrown = error;
    }
    const message = thrown instanceof Error ? thrown.message : String(thrown);

    expect(thrown).toBeInstanceOf(Error);
    expect(message).toContain("contradicts the resolved session scope");
    expect(message).toContain(SESSION);
    // Both valid paths, plus the precise alternative for a harness that truly cannot enumerate.
    expect(message).toContain("--skillOutcomes");
    expect(message).toContain("--noSkillReason");
    expect(message).toContain("no_skills_loaded");
    expect(message).toContain("harness_unsupported");
  });

  it.each(["flag", "env-serai"] as const)(
    "rejects no_session_scope when the caller asserted scope via %s",
    (sessionIdSource) => {
      expect(() => assertSkillCloseoutUnavailableClaim({ code: "no_session_scope", sessionId: SESSION, sessionIdSource }))
        .toThrow(/contradicts the resolved session scope/);
    }
  );

  it.each(["env-host", "none"] as const)(
    "accepts no_session_scope when the id came from the ambient carrier %s",
    (sessionIdSource) => {
      // A codex lane always inherits CODEX_THREAD_ID and Claude Code always exports
      // CLAUDE_CODE_SESSION_ID; treating those as an assertion would reject the exact command the
      // sessionless fleet brief renders.
      expect(assertSkillCloseoutUnavailableClaim({ code: "no_session_scope", sessionId: SESSION, sessionIdSource }))
        .toBe("no_session_scope");
    }
  );

  it("treats an omitted carrier as an assertion so the guard fails CLOSED", () => {
    expect(() => assertSkillCloseoutUnavailableClaim({ code: "no_session_scope", sessionId: SESSION }))
      .toThrow(/contradicts the resolved session scope/);
  });

  it("accepts no_session_scope for a genuinely sessionless closeout", () => {
    expect(assertSkillCloseoutUnavailableClaim({ code: "no_session_scope" })).toBe("no_session_scope");
    expect(assertSkillCloseoutUnavailableClaim({ code: "no_session_scope", sessionId: undefined })).toBe("no_session_scope");
    // A blank/whitespace session id is not scope, so it must not trip the contradiction.
    expect(assertSkillCloseoutUnavailableClaim({ code: "no_session_scope", sessionId: "", sessionIdSource: "flag" })).toBe("no_session_scope");
    expect(assertSkillCloseoutUnavailableClaim({ code: "no_session_scope", sessionId: "   ", sessionIdSource: "flag" })).toBe("no_session_scope");
  });

  it.each(["no_skills_loaded", "harness_unsupported"] as const)(
    "accepts %s alongside a session id — those claims stay true with scope",
    (code) => {
      expect(assertSkillCloseoutUnavailableClaim({ code, sessionId: SESSION, sessionIdSource: "flag" })).toBe(code);
      expect(assertSkillCloseoutUnavailableClaim({ code })).toBe(code);
    }
  );

  it("still rejects an unknown code first, with the allowed set", () => {
    expect(() => assertSkillCloseoutUnavailableClaim({ code: "budget_exhausted", sessionId: SESSION, sessionIdSource: "flag" }))
      .toThrow(/Expected one of: no_session_scope, no_skills_loaded, harness_unsupported\./);
    expect(() => assertSkillCloseoutUnavailableClaim({ code: "budget_exhausted" }))
      .toThrow(/Invalid skill closeout unavailable code/);
  });

  it("trims the code the same way the plain guard does", () => {
    expect(assertSkillCloseoutUnavailableClaim({ code: "  harness_unsupported  ", sessionId: SESSION, sessionIdSource: "flag" }))
      .toBe("harness_unsupported");
  });
});

describe("classifyLegacyCloseoutUnavailable", () => {
  it.each([
    ["the exact fleet sentence", LEGACY_SESSIONLESS_NO_SKILL_REASON],
    ["a paraphrase", "Lane ran with no session scope, so nothing could be rated."],
    ["different casing", "No Session Scope was available to this lane."],
    ["surrounding whitespace", `  ${LEGACY_SESSIONLESS_NO_SKILL_REASON}  `]
  ])("classifies %s as no_session_scope", (_label, reason) => {
    expect(classifyLegacyCloseoutUnavailable(reason)).toBe("no_session_scope");
  });

  it.each([
    ["undefined", undefined],
    ["empty", ""],
    ["whitespace", "   "],
    ["a real verdict", "Reviewed the diff; the repair is specific to that file and not reusable."],
    ["a near miss naming sessions but not the phrase", "The session had no receipts worth generalizing."]
  ])("leaves %s unclassified", (_label, reason) => {
    expect(classifyLegacyCloseoutUnavailable(reason)).toBeUndefined();
  });
});

describe("resolveSkillCloseoutUnavailable", () => {
  it("prefers an explicit code over a declared reason and carries no legacy marker", () => {
    const resolved = resolveSkillCloseoutUnavailable({
      declaredCloseoutUnavailable: "no_skills_loaded",
      declaredNoSkillReason: LEGACY_SESSIONLESS_NO_SKILL_REASON
    });
    expect(resolved).toEqual({
      reasonCode: "no_skills_loaded",
      explanation: SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS.no_skills_loaded
    });
    expect(resolved?.legacy).toBeUndefined();
    expect(resolved?.deprecationNote).toBeUndefined();
  });

  it("bridges the legacy reason with a deprecation note that names the replacement flag", () => {
    const resolved = resolveSkillCloseoutUnavailable({ declaredNoSkillReason: LEGACY_SESSIONLESS_NO_SKILL_REASON });
    expect(resolved?.reasonCode).toBe("no_session_scope");
    expect(resolved?.legacy).toBe(true);
    expect(resolved?.legacyNoSkillReason).toBe(LEGACY_SESSIONLESS_NO_SKILL_REASON);
    expect(resolved?.deprecationNote).toBe(SKILL_CLOSEOUT_LEGACY_DEPRECATION_NOTE);
    expect(SKILL_CLOSEOUT_LEGACY_DEPRECATION_NOTE).toContain("--skillCloseoutUnavailable no_session_scope");
  });

  it("returns undefined for a genuine verdict and for an empty input", () => {
    expect(resolveSkillCloseoutUnavailable({ declaredNoSkillReason: "One-off repair of a single fixture path." })).toBeUndefined();
    expect(resolveSkillCloseoutUnavailable({})).toBeUndefined();
    expect(resolveSkillCloseoutUnavailable({ declaredCloseoutUnavailable: "   " })).toBeUndefined();
  });

  it("throws on a bad explicit code rather than silently falling back to the legacy bridge", () => {
    expect(() => resolveSkillCloseoutUnavailable({
      declaredCloseoutUnavailable: "no_session",
      declaredNoSkillReason: LEGACY_SESSIONLESS_NO_SKILL_REASON
    })).toThrow(/Invalid skill closeout unavailable code "no_session"/);
  });
});

describe("evaluateSkillForge with an unavailable closeout", () => {
  it("records closeout-unavailable with no noSkillReason and no candidate", () => {
    const result = evaluateSkillForge(forgeInput({ declaredCloseoutUnavailable: "no_session_scope" }));

    expect(result.decision.action).toBe(SKILL_CLOSEOUT_UNAVAILABLE_ACTION);
    expect(result.decision.action).not.toBe("record-no-skill");
    expect(result.decision.noSkillReason).toBeUndefined();
    expect(result.decision.shouldCreateCandidate).toBe(false);
    expect(result.decision.candidateName).toBeUndefined();
    expect(result.decision.rationale).toBe(
      `Skill closeout unavailable (no_session_scope): ${SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS.no_session_scope}`
    );
    expect(result.decision.rationale).not.toMatch(GENERIC_REASON);
  });

  it("preserves what the evaluator would have decided under closeoutUnavailable.originalAction", () => {
    const derived = evaluateSkillForge(forgeInput());
    const unavailable = evaluateSkillForge(forgeInput({ declaredCloseoutUnavailable: "harness_unsupported" }));
    const recorded = unavailable.decision.evidence.closeoutUnavailable as Record<string, unknown>;

    expect(recorded.reasonCode).toBe("harness_unsupported");
    expect(recorded.originalAction).toBe(derived.decision.action);
    expect(skillCloseoutUnavailableOf(unavailable.decision)?.reasonCode).toBe("harness_unsupported");
  });

  it("reports record-no-skill on the RECOMMENDATION so no consumer reads it as an actionable proposal", () => {
    const result = evaluateSkillForge(forgeInput({ declaredCloseoutUnavailable: "no_session_scope" }));

    expect(result.recommendation?.suggestedAction).toBe("record-no-skill");
    expect(result.recommendation?.noSkillReason).toBeUndefined();
    expect(result.recommendation?.candidateName).toBeUndefined();
  });

  it("keeps a no-skill reason OFF the receipt so explicit-verdict readers never count it", () => {
    const unavailable = evaluateSkillForge(forgeInput({ declaredCloseoutUnavailable: "no_session_scope" }));
    const declared = evaluateSkillForge(forgeInput({ declaredNoSkillReason: "One-off fixture repair; nothing generalizes." }));

    expect(unavailable.receipt.metadata?.noSkillReason).toBeUndefined();
    expect(unavailable.receipt.metadata?.explicitNoSkillCloseout).toBe(true);
    expect(readSkillCloseoutUnavailableCode(unavailable.receipt.metadata?.closeoutUnavailable)).toBe("no_session_scope");
    // Non-vacuity: a genuine declared verdict still mirrors its reason at the top level.
    expect(declared.receipt.metadata?.noSkillReason).toBe("One-off fixture repair; nothing generalizes.");
  });

  it("writes NO forge-action ledger event, where a declared no-skill closeout still does", () => {
    const dataset = createDemoDataset();
    const unavailable = evaluateSkillForge(forgeInput({ dataset, declaredCloseoutUnavailable: "no_session_scope" }));
    const declared = evaluateSkillForge(forgeInput({ dataset, declaredNoSkillReason: "One-off fixture repair; nothing generalizes." }));

    expect(createSkillForgeEvaluationActionEvent(dataset, unavailable)).toBeUndefined();
    const declaredEvent = createSkillForgeEvaluationActionEvent(dataset, declared);
    expect(declaredEvent?.actionKind).toBe("no-skill");
  });

  it("bridges the legacy sentence onto the same path and carries the deprecation note", () => {
    const result = evaluateSkillForge(forgeInput({ declaredNoSkillReason: LEGACY_SESSIONLESS_NO_SKILL_REASON }));
    const recorded = result.decision.evidence.closeoutUnavailable as Record<string, unknown>;

    expect(result.decision.action).toBe(SKILL_CLOSEOUT_UNAVAILABLE_ACTION);
    expect(result.decision.noSkillReason).toBeUndefined();
    expect(result.decision.evidence.explicitNoSkillCloseout).toBe(true);
    expect(recorded.legacy).toBe(true);
    expect(recorded.legacyNoSkillReason).toBe(LEGACY_SESSIONLESS_NO_SKILL_REASON);
    expect(recorded.deprecationNote).toBe(SKILL_CLOSEOUT_LEGACY_DEPRECATION_NOTE);
    expect(createSkillForgeEvaluationActionEvent(createDemoDataset(), result)).toBeUndefined();
  });

  it("still records a genuine declared verdict as record-no-skill", () => {
    const result = evaluateSkillForge(forgeInput({
      declaredNoSkillReason: "Chased one flaky fixture path; the fix is local to that test and not reusable."
    }));

    expect(result.decision.action).toBe("record-no-skill");
    expect(result.decision.noSkillReason).toBe("Chased one flaky fixture path; the fix is local to that test and not reusable.");
    expect(skillCloseoutUnavailableOf(result.decision)).toBeUndefined();
  });
});

describe("hook Stop/PreCompact closeouts", () => {
  function stop(overrides: Record<string, unknown> = {}): HookEvaluation {
    return evaluateHookEvent(createDemoDataset(), {
      ...SCOPE,
      eventName: "Stop",
      task: "close out a sessionless fleet lane",
      ...overrides
    } as Parameters<typeof evaluateHookEvent>[1]);
  }

  it("reports the code, not a manufactured no-skill sentence", () => {
    const result = stop({ skillCloseoutUnavailable: "no_session_scope" });

    expect(result.reason).toBe(
      `Skill Forge closeout unavailable (no_session_scope): ${SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS.no_session_scope}`
    );
    expect(result.reason).not.toMatch(GENERIC_REASON);
    expect(result.reason).not.toContain("no_skill_reason");
    const closeout = closeoutMetadata(result.event.metadata);
    expect(closeout.action).toBe(SKILL_CLOSEOUT_UNAVAILABLE_ACTION);
    expect(closeout.noSkillReason).toBeUndefined();
    expect(readSkillCloseoutUnavailableCode(closeout)).toBe("no_session_scope");
  });

  it("mints no memory-offload candidate out of the hub's own explanation", () => {
    const result = stop({ skillCloseoutUnavailable: "no_skills_loaded" });

    expect(result.durableMemoryCandidate).toBeUndefined();
    expect(result.requiredAction).toBeUndefined();
  });

  it("reclassifies the legacy --noSkillReason sentence at the hook seam", () => {
    const result = stop({ noSkillReason: LEGACY_SESSIONLESS_NO_SKILL_REASON });
    const closeout = closeoutMetadata(result.event.metadata);

    expect(closeout.action).toBe(SKILL_CLOSEOUT_UNAVAILABLE_ACTION);
    expect(closeout.noSkillReason).toBeUndefined();
    expect(result.skillForge?.decision.noSkillReason).toBeUndefined();
    expect(readSkillCloseoutUnavailableCode(closeout)).toBe("no_session_scope");
  });

  it("frames PreCompact the same way while keeping its offload requiredAction", () => {
    const result = evaluateHookEvent(createDemoDataset(), {
      ...SCOPE,
      eventName: "PreCompact",
      task: "compact a sessionless fleet lane",
      skillCloseoutUnavailable: "harness_unsupported"
    } as Parameters<typeof evaluateHookEvent>[1]);

    expect(result.reason).toBe(
      `Pre-compaction offload - skill closeout unavailable (harness_unsupported): ${SKILL_CLOSEOUT_UNAVAILABLE_EXPLANATIONS.harness_unsupported}; session receipts remain the audit trail.`
    );
    expect(result.requiredAction).toBe("offload_session_state");
    expect(closeoutMetadata(result.event.metadata).action).toBe(SKILL_CLOSEOUT_UNAVAILABLE_ACTION);
  });

  it("persists the closeout without a forge-action row or a recommendation cluster", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const before = store.snapshot().forgeActionEvents.length;
    const clustersBefore = store.snapshot().skillForgeClusters.length;
    const evaluation = evaluateHookEvent(store.snapshot(), {
      ...SCOPE,
      eventName: "Stop",
      sessionId: "session_unavailable_persist",
      task: "close out a sessionless fleet lane",
      skillCloseoutUnavailable: "no_session_scope"
    } as Parameters<typeof evaluateHookEvent>[1]);

    persistHookEvaluationOnHostStore({ store, evaluation, ...SCOPE });

    const after = store.snapshot();
    expect(after.forgeActionEvents.length).toBe(before);
    // An explicit closeout boundary: no opportunistic cluster is minted for a lane that could not
    // rate anything, so the unratable closeout adds no rows anywhere except the audit trail.
    expect(after.skillForgeClusters.length).toBe(clustersBefore);
    expect(after.hookEvents.some((event) => event.sessionId === "session_unavailable_persist")).toBe(true);
    expect(after.receipts.some((receipt) => receipt.toolName === "hub_evaluate_skill_forge")).toBe(true);
  });
});

describe("stampSatisfiedCloseoutMarker for unavailable closeouts", () => {
  function evaluationWith(closeout: Record<string, unknown>): HookEvaluation {
    return {
      decision: "record",
      reason: "test",
      event: {
        id: "hook_unavailable_marker",
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        actorId: SCOPE.actorId,
        surface: SCOPE.surface,
        eventName: "Stop",
        decision: "record",
        reason: "test",
        createdAt: new Date().toISOString(),
        metadata: { skillForgeCloseout: closeout }
      }
    } as unknown as HookEvaluation;
  }

  it.each(SKILL_CLOSEOUT_UNAVAILABLE_CODES)("satisfies the contract for %s", (code) => {
    const evaluation = evaluationWith({
      action: SKILL_CLOSEOUT_UNAVAILABLE_ACTION,
      closeoutUnavailable: { reasonCode: code }
    });
    stampSatisfiedCloseoutMarker(evaluation);
    expect(evaluation.event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBe(CLOSEOUT_ENFORCEMENT_SATISFIED);
  });

  it.each([
    ["no code at all", {}],
    ["an unlisted code", { closeoutUnavailable: { reasonCode: "budget_exhausted" } }],
    ["an empty code", { closeoutUnavailable: { reasonCode: "" } }],
    ["a non-string code", { closeoutUnavailable: { reasonCode: 3 } }]
  ])("does not satisfy the contract with %s", (_label, extra) => {
    const evaluation = evaluationWith({ action: SKILL_CLOSEOUT_UNAVAILABLE_ACTION, ...extra });
    stampSatisfiedCloseoutMarker(evaluation);
    expect(evaluation.event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBeUndefined();
  });

  it("still satisfies the contract for an ordinary recorded forge action", () => {
    const evaluation = evaluationWith({ action: "record-no-skill", noSkillReason: "One-off repair; not reusable." });
    stampSatisfiedCloseoutMarker(evaluation);
    expect(evaluation.event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBe(CLOSEOUT_ENFORCEMENT_SATISFIED);
  });

  it("reads the code from a flat envelope as well as a nested one", () => {
    expect(readSkillCloseoutUnavailableCode({ reasonCode: "no_skills_loaded" })).toBe("no_skills_loaded");
    expect(readSkillCloseoutUnavailableCode({ closeoutUnavailable: { reasonCode: "no_skills_loaded" } })).toBe("no_skills_loaded");
    expect(readSkillCloseoutUnavailableCode(undefined)).toBeUndefined();
    expect(readSkillCloseoutUnavailableCode("no_skills_loaded")).toBeUndefined();
    expect(readSkillCloseoutUnavailableCode([{ reasonCode: "no_skills_loaded" }])).toBeUndefined();
  });
});

describe("assertDeclaredNoSkillReason floor", () => {
  it("accepts a reason that names what was done and why it is not reusable", () => {
    const reason = "Chased one flaky fixture path; local to that test.";
    expect(reason.length).toBeGreaterThanOrEqual(DECLARED_NO_SKILL_REASON_MIN_LENGTH);
    expect(assertDeclaredNoSkillReason(`  ${reason}  `)).toBe(reason);
  });

  it.each([
    ["nothing", "nothing"],
    ["n/a", "n/a"],
    ["none", "none"],
    ["no skill", "no skill"],
    ["nothing durable", "nothing durable"],
    ["a single dash", "-"],
    ["empty", ""],
    ["whitespace only", "     "]
  ])("rejects %s", (_label, reason) => {
    expect(() => assertDeclaredNoSkillReason(reason))
      .toThrow(/--noSkillReason must be one sentence naming what was done and why it is not reusable/);
  });

  it("names the unavailable flag in the rejection so the caller knows the honest alternative", () => {
    expect(() => assertDeclaredNoSkillReason("n/a"))
      .toThrow(/--skillCloseoutUnavailable <no_session_scope\|no_skills_loaded\|harness_unsupported>/);
  });

  it("rejects a generic phrase that is long enough and accepts a specific one of the same length", () => {
    // Boundary: both are >= the length floor, so only the generic-vocabulary rule separates them.
    const generic = "no new reusable skill required";
    const specific = "no new pnpm lockfile step emerged";
    expect(generic.length).toBeGreaterThanOrEqual(DECLARED_NO_SKILL_REASON_MIN_LENGTH);
    expect(specific.length).toBeGreaterThanOrEqual(DECLARED_NO_SKILL_REASON_MIN_LENGTH);
    expect(() => assertDeclaredNoSkillReason(generic)).toThrow(/at least 20 characters/);
    expect(assertDeclaredNoSkillReason(specific)).toBe(specific);
  });

  it("holds the length boundary at exactly the floor", () => {
    const justUnder = "a".repeat(DECLARED_NO_SKILL_REASON_MIN_LENGTH - 1);
    const atFloor = "a".repeat(DECLARED_NO_SKILL_REASON_MIN_LENGTH);
    expect(() => assertDeclaredNoSkillReason(justUnder)).toThrow(/at least 20 characters/);
    expect(assertDeclaredNoSkillReason(atFloor)).toBe(atFloor);
  });

  it("lets the legacy sessionless sentence through so it can be reclassified, not rejected", () => {
    expect(assertDeclaredNoSkillReason(LEGACY_SESSIONLESS_NO_SKILL_REASON)).toBe(LEGACY_SESSIONLESS_NO_SKILL_REASON);
    // Even a short paraphrase: the floor must never block the bridge.
    expect(assertDeclaredNoSkillReason("no session scope")).toBe("no session scope");
  });
});
