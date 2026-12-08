import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import {
  CLOSEOUT_ENFORCEMENT_METADATA_KEY,
  CLOSEOUT_ENFORCEMENT_SATISFIED,
  resolveSessionCloseoutEvidence
} from "../src/skill-closeout-enforcement.js";
import { declaredNoSkillReasonOf, evaluateSkillForge } from "../src/skill-forge.js";
import { createSkillCandidate } from "../src/skills.js";
import { InMemoryHubStore } from "../src/store.js";

/**
 * hub-tool-issue 47584369 (live, 2026-08-15).
 *
 * A fleet lane closed out exactly the way the sessionless closeout brief tells it to —
 * `hub hook-stop --noSkillReason "<reason>" --json` — and the recorded closeout came back carrying
 * the evaluator's generic "No repeatable workflow … was detected." instead of the lane's sentence.
 * The flag parsed (it is a global oclif flag) and was then dropped on the floor: nothing on the
 * hook path ever read it, so the Stop closeout ran a full Skill Forge evaluation and recorded ITS
 * verdict. Worse, that manufactured below-bar reason was then assembled into a mem0 memory-offload
 * candidate the caller never asked for.
 *
 * The contract these tests pin: a caller-supplied reason is recorded VERBATIM, the evaluator's
 * derived text appears only when the caller genuinely supplied none, and a declared closeout mints
 * no offload candidate out of the caller's own administrative sentence.
 *
 * Pre-fix baseline, for anyone re-measuring: the authoring commit's "4 core fail before the fix"
 * is a MUTATION count (bypass `applyDeclaredNoSkillCloseout`, keep everything else). Against the
 * real pre-fix tree — the touched seams checked out from main — the whole `declaredNoSkillReasonOf`
 * export is missing, so every test that touches the declared path fails, not four. Both numbers
 * describe a genuinely non-vacuous suite; they answer different questions.
 */

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

/**
 * A GENUINE caller verdict: the lane looked, decided nothing was reusable, and said why.
 *
 * This used to be the sessionless boilerplate ("… this lane has no session scope."). skr-p0-0905
 * SKR-2 reclassified that sentence as `closeout-unavailable/no_session_scope` — a lane that cannot
 * rate skills never formed a verdict — so it can no longer stand in for a declared no-skill reason
 * here. The contract this file pins (caller's words recorded verbatim, evaluator text only when
 * the caller supplied none) is unchanged; see skill-closeout-unavailable.test.ts for the
 * reclassified path.
 */
const LANE_REASON = "Reviewed one fleet lane diff end to end; the repair is specific to that file and not reusable.";
const GENERIC_REASON = /No repeatable workflow, correction, error recovery, integration pattern, or receipt threshold was detected\./;
/** Obvious non-secret; only shape matters to the candidate-content scanner. */
const FAKE_SK_TOKEN = "sk-FAKE_TEST_TOKEN_FOR_REGEX_ONLY_xxxxxxxxxxxxxxxxxxxxxxx";
/**
 * Trips the destructive-command trust rule inside candidate content. Deliberately NOT a secret:
 * `createSkillForgeObservation` rejects secret-looking material before the Stop closeout is even
 * assembled, so a secret can never reach the candidate validator through a hook event.
 */
const DESTRUCTIVE_TASK =
  "Recover a corrupted analytics warehouse table after an accidental DROP TABLE during a migration rehearsal.";
const BLOCKED_SESSION = "session_declared_over_block";

/**
 * A Stop closeout that reaches `validateSkillCandidatePackage` needs a decision that mints a
 * candidate, which on the hook path means a dedup hit against an existing skill (new-skill
 * proposals are deferred by `allowNewSkillCandidate: false`) plus enough session receipts to raise
 * a signal. The demo skills carry remote-provider embeddings that guard to similarity 0 against a
 * locally embedded query, so this seeds one locally embedded active skill instead.
 */
function blockedStopDataset() {
  const dataset = createDemoDataset();
  dataset.skills.push(createSkillCandidate({
    id: "skill_declared_block_probe",
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    name: "warehouse table recovery",
    description: DESTRUCTIVE_TASK,
    triggerReason: "Repeated warehouse recovery drills.",
    draftContent: DESTRUCTIVE_TASK,
    status: "active"
  }));
  const template = dataset.receipts[0];
  if (!template) throw new Error("demo dataset must seed at least one receipt");
  for (let index = 0; index < 12; index += 1) {
    dataset.receipts.push({ ...template, id: `rcpt_declared_block_${index}`, sessionId: BLOCKED_SESSION });
  }
  return dataset;
}

function closeoutMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  const value = metadata?.skillForgeCloseout;
  expect(value && typeof value === "object" && !Array.isArray(value)).toBe(true);
  return value as Record<string, unknown>;
}

function validationBlockOf(evidence: Record<string, unknown> | undefined) {
  return evidence?.skillForgeValidationBlock as
    | { originalAction?: string; validation?: { valid?: boolean; errors?: string[] } }
    | undefined;
}

describe("declaredNoSkillReasonOf", () => {
  it.each([
    ["a real reason", "one-off investigation", "one-off investigation"],
    ["surrounding whitespace", "  trimmed reason  ", "trimmed reason"]
  ])("accepts %s", (_label, input, expected) => {
    expect(declaredNoSkillReasonOf({ declaredNoSkillReason: input })).toBe(expected);
  });

  it.each([
    ["undefined", undefined],
    ["empty", ""],
    ["whitespace only", "   \n\t "]
  ])("treats %s as genuinely absent", (_label, input) => {
    expect(declaredNoSkillReasonOf({ declaredNoSkillReason: input })).toBeUndefined();
  });
});

describe("Stop closeout with a caller-declared no-skill reason", () => {
  it("records the caller's reason verbatim on the decision, the event, and the receipt", () => {
    const result = evaluateHookEvent(createDemoDataset(), {
      ...SCOPE,
      sessionId: "session_declared_closeout",
      eventName: "Stop",
      task: "wrap up a lane",
      noSkillReason: LANE_REASON
    });

    expect(result.skillForge?.decision.noSkillReason).toBe(LANE_REASON);
    expect(result.skillForge?.decision.action).toBe("record-no-skill");
    expect(result.skillForge?.decision.shouldCreateCandidate).toBe(false);
    expect(result.skillForge?.decision.rationale).toBe(`Explicit no-skill closeout: ${LANE_REASON}`);
    expect(result.skillForge?.decision.evidence.explicitNoSkillCloseout).toBe(true);
    expect(result.skillForge?.recommendation?.noSkillReason).toBe(LANE_REASON);
    expect(closeoutMetadata(result.event.metadata).noSkillReason).toBe(LANE_REASON);
    expect(closeoutMetadata(result.receipt?.metadata as Record<string, unknown> | undefined).noSkillReason)
      .toBe(LANE_REASON);
    expect(result.reason).toBe(`Skill Forge recorded no_skill_reason: ${LANE_REASON}`);
    // The whole point: the evaluator's generic sentence must be nowhere in the record.
    expect(result.reason).not.toMatch(GENERIC_REASON);
    expect(String(closeoutMetadata(result.event.metadata).noSkillReason)).not.toMatch(GENERIC_REASON);
  });

  it("control: the same Stop WITHOUT the flag still records the evaluator's derived reason", () => {
    const result = evaluateHookEvent(createDemoDataset(), {
      ...SCOPE,
      sessionId: "session_declared_closeout",
      eventName: "Stop",
      task: "wrap up a lane"
    });

    expect(result.skillForge?.decision.noSkillReason).toMatch(GENERIC_REASON);
    expect(result.skillForge?.decision.evidence.explicitNoSkillCloseout).toBeUndefined();
    expect(result.reason).toMatch(GENERIC_REASON);
  });

  it.each([
    ["empty", ""],
    ["whitespace only", "   "]
  ])("falls back to the derived reason when the flag value is %s", (_label, value) => {
    const result = evaluateHookEvent(createDemoDataset(), {
      ...SCOPE,
      sessionId: "session_blank_reason",
      eventName: "Stop",
      task: "wrap up a lane",
      noSkillReason: value
    });

    expect(result.skillForge?.decision.noSkillReason).toMatch(GENERIC_REASON);
    expect(result.skillForge?.decision.evidence.explicitNoSkillCloseout).toBeUndefined();
  });

  it("preserves the reason on the sessionless shape the fleet brief actually emits", () => {
    const result = evaluateHookEvent(createDemoDataset(), {
      ...SCOPE,
      eventName: "Stop",
      noSkillReason: LANE_REASON
    });

    expect(result.event.sessionId).toBeUndefined();
    expect(result.skillForge?.decision.noSkillReason).toBe(LANE_REASON);
    expect(closeoutMetadata(result.event.metadata).noSkillReason).toBe(LANE_REASON);
    expect(result.reason).toBe(`Skill Forge recorded no_skill_reason: ${LANE_REASON}`);
  });

  it("mints no memory-offload candidate out of the caller's own sentence", () => {
    const result = evaluateHookEvent(createDemoDataset(), {
      ...SCOPE,
      sessionId: "session_declared_closeout",
      eventName: "Stop",
      task: "wrap up a lane",
      noSkillReason: LANE_REASON
    });

    expect(result.durableMemoryCandidate).toBeUndefined();
    expect(result.requiredAction).toBeUndefined();
  });

  it("control: the evaluator's own below-bar closeout still offers the offload candidate", () => {
    const result = evaluateHookEvent(createDemoDataset(), {
      ...SCOPE,
      sessionId: "session_declared_closeout",
      eventName: "Stop",
      task: "wrap up a lane"
    });

    // Non-vacuity: same dataset, same session, same Stop — only the declaration differs. The
    // lesson-salvage path is untouched for closeouts the hub itself judged below the skill bar.
    expect(result.durableMemoryCandidate).toBeDefined();
    expect(result.requiredAction).toBe("record_memory_offload_candidate");
  });

  it("pays the session's closeout debt through the shared spine", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const sessionId = "session_declared_debt";
    const result = evaluateHookEvent(store.snapshot(), {
      ...SCOPE,
      sessionId,
      eventName: "Stop",
      noSkillReason: LANE_REASON
    });
    persistHookEvaluationOnHostStore({ store, evaluation: result, ...SCOPE, sessionId, transport: "cli" });

    expect(result.event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY]).toBe(CLOSEOUT_ENFORCEMENT_SATISFIED);
    expect(resolveSessionCloseoutEvidence(store.snapshot(), { workspaceId: SCOPE.workspaceId, sessionId }))
      .toMatchObject({ satisfiedMarkerPresent: true });
  });

  it("records the reason even when the harness profile has Skill Forge review switched off", () => {
    const dataset = createDemoDataset();
    const profile = dataset.harnessProfiles.find((item) => item.id === "harness_project_agents");
    if (profile) profile.rules.skillReviewMode = "off";

    const result = evaluateHookEvent(dataset, {
      ...SCOPE,
      sessionId: "session_review_off",
      eventName: "Stop",
      noSkillReason: LANE_REASON
    });

    expect(result.reason).toBe(`Skill Forge recorded no_skill_reason: ${LANE_REASON}`);
    expect(closeoutMetadata(result.event.metadata)).toMatchObject({
      action: "record-no-skill",
      shouldCreateCandidate: false,
      noSkillReason: LANE_REASON,
      explicitNoSkillCloseout: true
    });
  });

  it("control: review-off without the flag keeps its 'review is disabled' wording", () => {
    const dataset = createDemoDataset();
    const profile = dataset.harnessProfiles.find((item) => item.id === "harness_project_agents");
    if (profile) profile.rules.skillReviewMode = "off";

    const result = evaluateHookEvent(dataset, {
      ...SCOPE,
      sessionId: "session_review_off",
      eventName: "Stop"
    });

    expect(result.reason).toBe("Skill Forge review is disabled for this harness profile; stop event recorded without proposal.");
    expect(result.event.metadata?.skillForgeCloseout).toBeUndefined();
  });
});

describe("PreCompact closeout with a caller-declared no-skill reason", () => {
  it("records the caller's reason verbatim in the offload line", () => {
    const result = evaluateHookEvent(createDemoDataset(), {
      ...SCOPE,
      sessionId: "session_declared_precompact",
      eventName: "PreCompact",
      noSkillReason: LANE_REASON
    });

    expect(result.reason).toBe(`Pre-compaction offload - no durable skill (${LANE_REASON}); session receipts remain the audit trail.`);
    expect(result.skillForge?.decision.noSkillReason).toBe(LANE_REASON);
    expect(closeoutMetadata(result.event.metadata).noSkillReason).toBe(LANE_REASON);
    expect(result.durableMemoryCandidate).toBeUndefined();
    // PreCompact always asks for the state offload; that is the event's own contract, not a
    // side effect minted from the declared reason.
    expect(result.requiredAction).toBe("offload_session_state");
  });

  it("records the reason on a review-off PreCompact too", () => {
    const dataset = createDemoDataset();
    const profile = dataset.harnessProfiles.find((item) => item.id === "harness_project_agents");
    if (profile) profile.rules.skillReviewMode = "off";

    const result = evaluateHookEvent(dataset, {
      ...SCOPE,
      sessionId: "session_review_off_precompact",
      eventName: "PreCompact",
      noSkillReason: LANE_REASON
    });

    expect(result.reason).toBe(`Pre-compaction offload - no durable skill (${LANE_REASON}); session receipts remain the audit trail.`);
    expect(closeoutMetadata(result.event.metadata).noSkillReason).toBe(LANE_REASON);
  });
});

describe("declared no-skill closeout audit of the suppressed verdict", () => {
  const earnedInput = {
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    actorId: SCOPE.actorId,
    surface: SCOPE.surface,
    explicitHumanRequest: true,
    task: "generalize the release rehearsal into a reusable skill"
  };

  it("records the action and candidate name the declaration overrode", () => {
    const derived = evaluateSkillForge({ ...earnedInput, dataset: createDemoDataset() });
    const declared = evaluateSkillForge({
      ...earnedInput,
      dataset: createDemoDataset(),
      declaredNoSkillReason: LANE_REASON
    });

    // The evaluator genuinely earned a candidate on this input — otherwise there is nothing to
    // suppress and the assertion below would be vacuous.
    expect(derived.decision.shouldCreateCandidate).toBe(true);
    expect(derived.decision.action).toBe("create-umbrella-skill");
    expect(derived.decision.candidateName).toBeTruthy();

    expect(declared.decision.action).toBe("record-no-skill");
    expect(declared.decision.candidateName).toBeUndefined();
    expect(declared.decision.evidence.declaredNoSkillCloseout).toEqual({
      originalAction: derived.decision.action,
      candidateName: derived.decision.candidateName
    });
  });

  it("control: a closeout with no declaration records no override", () => {
    const derived = evaluateSkillForge({ ...earnedInput, dataset: createDemoDataset() });

    expect(derived.decision.evidence.declaredNoSkillCloseout).toBeUndefined();
  });

  it("records the override honestly when the evaluator had already landed on record-no-skill", () => {
    const declared = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      task: "wrap up a lane",
      allowNewSkillCandidate: false,
      declaredNoSkillReason: LANE_REASON
    });

    expect(declared.decision.evidence.declaredNoSkillCloseout)
      .toEqual({ originalAction: "record-no-skill", candidateName: undefined });
  });
});

describe("declared no-skill closeout over a Skill Forge validation block", () => {
  it("keeps the blocked receipt status, the block metadata, and the block evidence underneath the declared reason", () => {
    const declared = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      explicitHumanRequest: true,
      task: `Create a workflow skill but do not persist ${FAKE_SK_TOKEN}.`,
      declaredNoSkillReason: LANE_REASON
    });

    // The caller's sentence wins on the reason...
    expect(declared.decision.noSkillReason).toBe(LANE_REASON);
    expect(declared.decision.noSkillReason).not.toMatch(/validation failed/i);
    // ...and the safety verdict survives underneath it, in all three places it is recorded.
    expect(declared.receipt.status).toBe("blocked");
    expect(declared.receipt.metadata).toMatchObject({
      validationBlocked: true,
      originalAction: "create-umbrella-skill"
    });
    expect(validationBlockOf(declared.decision.evidence)?.validation?.valid).toBe(false);
    expect(validationBlockOf(declared.decision.evidence)?.validation?.errors)
      .toContain("Skill content appears to contain a secret or credential.");
  });

  it("control: the same block without a declaration still carries the derived validation wording", () => {
    const derived = evaluateSkillForge({
      dataset: createDemoDataset(),
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      explicitHumanRequest: true,
      task: `Create a workflow skill but do not persist ${FAKE_SK_TOKEN}.`
    });

    expect(derived.receipt.status).toBe("blocked");
    expect(derived.decision.noSkillReason).toMatch(/validation failed/i);
  });

  it("stamps validationBlocked on the hook event closeout metadata beside the declared reason", () => {
    const result = evaluateHookEvent(blockedStopDataset(), {
      ...SCOPE,
      sessionId: BLOCKED_SESSION,
      eventName: "Stop",
      task: DESTRUCTIVE_TASK,
      noSkillReason: LANE_REASON
    });

    expect(result.skillForge?.receipt.status).toBe("blocked");
    const closeout = closeoutMetadata(result.event.metadata);
    // Both, side by side: the caller owns the sentence, the hub still says a safety check blocked.
    expect(closeout.noSkillReason).toBe(LANE_REASON);
    expect(closeout.validationBlocked).toBe(true);
    expect((closeout.validationErrors as string[]).some((error) => error.startsWith("destructive-command:"))).toBe(true);
    expect(validationBlockOf(result.skillForge?.decision.evidence)?.validation?.valid).toBe(false);
  });

  it("control: the same blocked Stop without a declaration keeps the derived validation wording", () => {
    const result = evaluateHookEvent(blockedStopDataset(), {
      ...SCOPE,
      sessionId: BLOCKED_SESSION,
      eventName: "Stop",
      task: DESTRUCTIVE_TASK
    });

    expect(result.skillForge?.receipt.status).toBe("blocked");
    const closeout = closeoutMetadata(result.event.metadata);
    // Non-vacuity: this is the wording the declared run above replaces — the marker is what keeps
    // the block visible once that wording is gone.
    expect(String(closeout.noSkillReason)).toMatch(/validation failed/i);
    expect(closeout.validationBlocked).toBe(true);
  });

  it("control: an unblocked declared closeout stamps no validationBlocked marker", () => {
    const result = evaluateHookEvent(createDemoDataset(), {
      ...SCOPE,
      sessionId: "session_declared_closeout",
      eventName: "Stop",
      task: "wrap up a lane",
      noSkillReason: LANE_REASON
    });

    expect(result.skillForge?.receipt.status).toBe("executed");
    expect(closeoutMetadata(result.event.metadata).validationBlocked).toBeUndefined();
    expect(closeoutMetadata(result.event.metadata).validationErrors).toBeUndefined();
  });
});

describe("evaluateSkillForge with declaredNoSkillReason", () => {
  it("keeps the evaluated evidence while replacing only the verdict the caller declared", () => {
    const dataset = createDemoDataset();
    const base = {
      dataset,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      surface: SCOPE.surface,
      sessionId: "session_forge_declared" as const,
      task: "wrap up a lane",
      allowNewSkillCandidate: false
    };
    const derived = evaluateSkillForge(base);
    const declared = evaluateSkillForge({ ...base, declaredNoSkillReason: LANE_REASON });

    expect(derived.decision.noSkillReason).not.toBe(LANE_REASON);
    expect(declared.decision.noSkillReason).toBe(LANE_REASON);
    // Audit trail intact: the same signals and source receipts the evaluator found are preserved.
    expect(declared.decision.signals).toEqual(derived.decision.signals);
    expect(declared.decision.sourceReceiptIds).toEqual(derived.decision.sourceReceiptIds);
    expect(declared.decision.supportFiles).toEqual([]);
    expect(declared.decision.candidateName).toBeUndefined();
    expect(declared.receipt.metadata?.skillForgeCloseout).toMatchObject({
      action: "record-no-skill",
      shouldCreateCandidate: false,
      noSkillReason: LANE_REASON
    });
  });
});
