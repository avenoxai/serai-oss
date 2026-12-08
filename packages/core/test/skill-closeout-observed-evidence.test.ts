import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent, findHarnessProfile } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import {
  createReceiptUpgradedSkillOutcomeAttributionEvent,
  createSelfReportedSkillOutcomeAttributionEvent,
  isObservedSkillEvidence,
  projectSkillAttribution,
  skillEvidenceKindOf,
  SKILL_CLOSEOUT_OBSERVED_EVIDENCE_MODEL_V1,
  SKILL_EVIDENCE_MODEL_V2
} from "../src/skill-attribution.js";
import { computeSkillAdoptionFromDataset } from "../src/skill-adoption.js";
import { applySkillOutcomesToDataset } from "../src/skill-forge.js";
import { SKILL_EVIDENCE_KIND_SDK_IMPACT } from "../src/sdk-evolution.js";
import { InMemoryHubStore } from "../src/store.js";
import type {
  HookEvaluation,
  HookEvaluationInput,
  HookEventRecord,
  HubDataset,
  SkillAttributionEvent,
  SkillCandidate,
  ToolCallReceipt
} from "../src/types.js";

/**
 * DEC0924-C-NEW-2 / HUBREV-P5 (wave-vq-0924 V1-skillev).
 *
 * Since `8f50c576b` (2026-09-12) the observed Stop closeout wrote no evidence row at all: the
 * application, verified-outcome and rating families went dark in production on 2026-09-13 because
 * every one of them came only from an explicit verdict. These cases run the real spine the
 * installed hook runs — `evaluateHookEvent` → `persistHookEvaluationOnHostStore` over a real
 * `InMemoryHubStore` — and pin the contract the fix restores:
 *
 *   - an observed closeout writes ONE labeled application row (work followed the load) and ONE
 *     labeled, verdict-free outcome row per (session, skill), never a rating;
 *   - observed rows never reach `skill_outcome_events`, the usage counters, the promotion
 *     projection or the adoption readout's agent-evidence counts;
 *   - an agent verdict — self-reported at the closeout or explicitly rated afterwards — wins over
 *     the observed row, and nothing is counted twice;
 *   - self-reported outcome rows carry the v2 evidence-model stamp and their evidence kind.
 */

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SESSION = "sess-observed-evidence";
const SKILL_ID = "skill_observed_evidence_delegation";
const SKILL_NAME = "Observed Evidence Delegation";
const SKILL_SLUG = "observed-evidence-delegation";
const LOAD_AT = "2026-07-06T00:00:00.000Z";
const WORK_AT = "2026-07-06T00:01:00.000Z";
const STOP_AT = "2026-07-06T00:02:00.000Z";
const LATER_STOP_AT = "2026-07-06T00:05:00.000Z";

const baseStopInput: HookEvaluationInput = {
  workspaceId: WS,
  projectId: PROJECT,
  actorId: ACTOR,
  sessionId: SESSION,
  surface: "claude-code",
  eventName: "Stop",
  task: "closeout"
};

let counter = 0;

function hookEvent(overrides: Partial<HookEventRecord> = {}): HookEventRecord {
  counter += 1;
  return {
    id: `hook_evt_observed_evidence_${counter}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    actorId: ACTOR,
    surface: "claude-code",
    sessionId: SESSION,
    eventName: "UserPromptSubmit",
    decision: "record",
    reason: "prompt recorded",
    createdAt: LOAD_AT,
    ...overrides
  } as HookEventRecord;
}

function workReceipt(overrides: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
  counter += 1;
  return {
    id: `rcpt_observed_evidence_${counter}`,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    sessionId: SESSION,
    toolName: "github.push_branch",
    riskLevel: "write",
    inputHash: `hash_observed_evidence_${counter}`,
    status: "executed",
    startedAt: WORK_AT,
    completedAt: WORK_AT,
    ...overrides
  } as ToolCallReceipt;
}

function claudeCodeStopProfile(dataset: HubDataset): HubDataset["harnessProfiles"][number] {
  const template = dataset.harnessProfiles.find((profile) => profile.id === "harness_project_agents");
  if (!template) throw new Error("expected the demo project harness profile as the fixture template");
  return {
    ...template,
    id: "harness_observed_evidence_claude_code",
    surface: "claude-code",
    enabled: true,
    events: [...template.events.filter((event) => event !== "Stop"), "Stop"]
  };
}

function skill(overrides: Partial<SkillCandidate> = {}): SkillCandidate {
  return {
    id: SKILL_ID,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    name: SKILL_NAME,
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
  } as SkillCandidate;
}

/**
 * A governed claude-code session at a genuine turn-boundary Stop: an enabled profile, one observed
 * load of a hub skill (plus one slug that resolves to no hub skill at all), and governed work that
 * followed the load.
 */
function observedSessionDataset(options: { work?: boolean; skillOverrides?: Partial<SkillCandidate> } = {}): HubDataset {
  const dataset = createDemoDataset();
  dataset.harnessProfiles = [...dataset.harnessProfiles, claudeCodeStopProfile(dataset)];
  dataset.skills.push(skill(options.skillOverrides));
  dataset.hookEvents.push(
    hookEvent({ eventName: "SessionStart", createdAt: LOAD_AT, metadata: { loadedSkillNames: [SKILL_NAME, "not-a-hub-skill"] } })
  );
  if (options.work !== false) dataset.receipts.push(workReceipt());
  return dataset;
}

function runStop(
  store: InMemoryHubStore,
  overrides: Partial<HookEvaluationInput> = {},
  options: { genuineSessionEnd?: boolean } = {}
): HookEvaluation {
  const input = { ...baseStopInput, ...overrides };
  const evaluation = evaluateHookEvent(store.snapshot(), input, options.genuineSessionEnd ? { genuineSessionEnd: true } : {});
  return persistHookEvaluationOnHostStore({
    store,
    evaluation,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    sessionId: input.sessionId,
    surface: "claude-code",
    transport: "cli",
    ...(input.skillOutcomes ? { skillOutcomes: input.skillOutcomes } : {}),
    ...(options.genuineSessionEnd ? { genuineSessionEnd: true } : {})
  });
}

function observedRows(store: InMemoryHubStore, skillId = SKILL_ID): SkillAttributionEvent[] {
  return store.snapshot().skillAttributionEvents.filter((event) =>
    event.skillId === skillId && event.metadata?.evidenceKind === "observed"
  );
}

function rowOfKind(rows: readonly SkillAttributionEvent[], kind: SkillAttributionEvent["eventKind"]): SkillAttributionEvent | undefined {
  return rows.find((event) => event.eventKind === kind);
}

function setCloseoutEnforcement(dataset: HubDataset, mode: "off" | "remind" | "block_once"): void {
  dataset.workspaces = dataset.workspaces.map((workspace) => workspace.id === WS
    ? { ...workspace, settings: { ...(workspace.settings ?? {}), skillForge: { closeoutEnforcement: mode } } }
    : workspace);
}

describe("observed Stop closeout evidence (DEC0924-C-NEW-2)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(STOP_AT));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes one labeled application row and one verdict-free outcome row for a skill the session loaded and worked with", () => {
    const dataset = observedSessionDataset();
    expect(findHarnessProfile(dataset, baseStopInput)?.enabled).toBe(true);
    const store = new InMemoryHubStore(dataset);
    const outcomeEventsBefore = store.snapshot().skillOutcomeEvents.length;

    const evaluation = runStop(store);

    // The closeout is still the zero-call observed one: no verdict was supplied and none is owed.
    expect(evaluation.event.metadata?.closeoutBasis).toBe("observed");
    const rows = observedRows(store);
    expect(rows.map((event) => event.eventKind).sort()).toEqual(["application", "verified_outcome"]);

    const application = rowOfKind(rows, "application")!;
    expect(application).toMatchObject({
      evidenceClass: "hook_observed_load",
      sourceKind: "hook_event",
      polarity: "neutral",
      sessionId: SESSION,
      occurredAt: WORK_AT
    });
    expect(application.metadata).toMatchObject({
      evidenceKind: "observed",
      evidenceModel: SKILL_CLOSEOUT_OBSERVED_EVIDENCE_MODEL_V1,
      causalClaim: "none",
      applicationBasis: "work-after-load",
      actorId: ACTOR,
      firstLoadAt: LOAD_AT,
      firstWorkAfterLoadAt: WORK_AT,
      closeoutReceiptId: evaluation.receipt?.id
    });

    const outcome = rowOfKind(rows, "verified_outcome")!;
    expect(outcome).toMatchObject({ evidenceClass: "hook_observed_load", sourceKind: "hook_event", polarity: "neutral" });
    expect(outcome.metadata).toMatchObject({
      evidenceKind: "observed",
      evidenceModel: SKILL_CLOSEOUT_OBSERVED_EVIDENCE_MODEL_V1,
      observation: "work-followed",
      rated: false
    });

    for (const row of rows) {
      // Honest labels: no verdict key any outcome reader parses, never the v2 promotion stamp,
      // and a weight below a self-report's 0.25.
      expect(row.metadata).not.toHaveProperty("outcome");
      expect(row.metadata?.evidenceModel).not.toBe(SKILL_EVIDENCE_MODEL_V2);
      expect(row.confidence).toBeLessThan(0.25);
      expect(isObservedSkillEvidence(row)).toBe(true);
      expect(skillEvidenceKindOf(row)).toBe("observed");
    }

    // Never a rating: no outcome event, no counter bump — the gardener's only two inputs.
    expect(store.snapshot().skillOutcomeEvents).toHaveLength(outcomeEventsBefore);
    const usage = store.snapshot().skillUsage.find((row) => row.skillId === SKILL_ID);
    for (const key of ["helped", "neutral", "misled", "stale"] as const) {
      expect(usage?.outcomes?.[key] ?? 0, key).toBe(0);
    }
    // A loaded slug with no hub skill row gets nothing (there is no skill to attribute it to).
    expect(store.snapshot().skillAttributionEvents.filter((event) => isObservedSkillEvidence(event))).toHaveLength(2);
    // The evaluation reports what it planned, so a caller's --json can see the write.
    expect(evaluation.observedSkillEvidence?.map((event) => event.id).sort()).toEqual(rows.map((event) => event.id).sort());
  });

  it("is idempotent per session and skill across repeated Stops and a replayed evaluation", () => {
    const store = new InMemoryHubStore(observedSessionDataset());

    const first = runStop(store);
    expect(observedRows(store)).toHaveLength(2);

    vi.setSystemTime(new Date(LATER_STOP_AT));
    store.appendReceipt(workReceipt({ startedAt: "2026-07-06T00:03:00.000Z", completedAt: "2026-07-06T00:03:00.000Z" }));
    const second = runStop(store);
    expect(second.observedSkillEvidence ?? []).toEqual([]);
    expect(observedRows(store)).toHaveLength(2);

    // A replay of the very same evaluation lands on the same rows (store-level sourceHash identity).
    for (const row of first.observedSkillEvidence ?? []) store.appendSkillAttributionEvent(row);
    expect(observedRows(store)).toHaveLength(2);
  });

  it("writes nothing on a preload-only turn boundary, then writes once work follows", () => {
    const store = new InMemoryHubStore(observedSessionDataset({ work: false }));

    const preload = runStop(store);
    expect(preload.observedSkillEvidence ?? []).toEqual([]);
    expect(observedRows(store)).toEqual([]);

    vi.setSystemTime(new Date(LATER_STOP_AT));
    store.appendReceipt(workReceipt({ startedAt: "2026-07-06T00:03:00.000Z", completedAt: "2026-07-06T00:03:00.000Z" }));
    runStop(store);
    expect(observedRows(store).map((event) => event.eventKind).sort()).toEqual(["application", "verified_outcome"]);
  });

  it("never counts the hub's own closeout or rating receipts as work after the load", () => {
    const store = new InMemoryHubStore(observedSessionDataset({ work: false }));

    // Stop #1 on a preload-only turn mints the closeout's own hub_evaluate_skill_forge receipt.
    const preload = runStop(store);
    expect(preload.receipt?.toolName).toBe("hub_evaluate_skill_forge");
    // A rating receipt for an unrelated slug is bookkeeping as well, not work.
    store.appendReceipt(workReceipt({ toolName: "hub_skill_rate", startedAt: "2026-07-06T00:03:00.000Z", completedAt: "2026-07-06T00:03:00.000Z" }));

    vi.setSystemTime(new Date(LATER_STOP_AT));
    const second = runStop(store);

    // Nothing but bookkeeping followed the load: no work, so no application and no eligibility.
    expect(observedRows(store)).toEqual([]);
    const facts = second.receipt?.metadata?.skillCloseout as { eligible?: boolean; facts?: Array<{ slug: string; workAfterLoadCount?: number }> } | undefined;
    expect(facts?.eligible).toBe(false);
    expect(facts?.facts?.find((fact) => fact.slug === SKILL_SLUG)?.workAfterLoadCount).toBe(0);
  });

  it("never counts loading another skill (the host Skill tool) as work after the load", () => {
    // Live 2026-09-24: 24 of 257 fact-bearing closeouts cited a `Skill` load as the first "work"
    // after fable-orchestration's load, because the router loads the next skill straight away.
    const dataset = observedSessionDataset({ work: false });
    const skillLoadAt = "2026-07-06T00:00:30.000Z";
    dataset.receipts.push(workReceipt({ id: "rcpt_observed_evidence_skill_load", toolName: "Skill", startedAt: skillLoadAt, completedAt: skillLoadAt }));
    dataset.hookEvents.push(hookEvent({
      eventName: "PostToolUse",
      toolName: "Skill",
      receiptId: "rcpt_observed_evidence_skill_load",
      createdAt: skillLoadAt
    }));
    const store = new InMemoryHubStore(dataset);

    const stop = runStop(store);

    expect(observedRows(store)).toEqual([]);
    const facts = stop.receipt?.metadata?.skillCloseout as { eligible?: boolean; facts?: Array<{ slug: string; workAfterLoadCount?: number }> } | undefined;
    expect(facts?.eligible).toBe(false);
    expect(facts?.facts?.find((fact) => fact.slug === SKILL_SLUG)?.workAfterLoadCount).toBe(0);
  });

  it("still counts real work that follows a skill load, and cites it rather than the load", () => {
    const dataset = observedSessionDataset({ work: false });
    const skillLoadAt = "2026-07-06T00:00:30.000Z";
    dataset.receipts.push(workReceipt({ id: "rcpt_observed_evidence_skill_load", toolName: "skill", startedAt: skillLoadAt, completedAt: skillLoadAt }));
    dataset.receipts.push(workReceipt({ id: "rcpt_observed_evidence_real_work" }));
    const store = new InMemoryHubStore(dataset);

    runStop(store);

    const application = rowOfKind(observedRows(store), "application");
    expect(application?.metadata).toMatchObject({ workAfterLoadCount: 1, workReceiptId: "rcpt_observed_evidence_real_work", firstWorkAfterLoadAt: WORK_AT });
    expect(application?.occurredAt).toBe(WORK_AT);
  });

  it("records a loaded-but-unused skill at a genuine session end as an outcome with no application", () => {
    const store = new InMemoryHubStore(observedSessionDataset({ work: false }));

    runStop(store, {}, { genuineSessionEnd: true });

    const rows = observedRows(store);
    expect(rows.map((event) => event.eventKind)).toEqual(["verified_outcome"]);
    expect(rows[0]?.metadata).toMatchObject({ observation: "no-work", workAfterLoadCount: 0 });
  });

  it("keeps a linked failure an observation, never a negative verdict", () => {
    const dataset = observedSessionDataset({ work: false });
    dataset.receipts.push(workReceipt({ status: "failed" }));
    const store = new InMemoryHubStore(dataset);

    runStop(store);

    const outcome = rowOfKind(observedRows(store), "verified_outcome");
    expect(outcome?.polarity).toBe("neutral");
    expect(outcome?.metadata).toMatchObject({
      observation: "linked-failure",
      linkedFailure: { toolName: "github.push_branch" }
    });
    expect(outcome?.metadata).not.toHaveProperty("outcome");
  });

  it("writes nothing for a slug the hub only has the agent's word for (no observed load boundary)", () => {
    const dataset = observedSessionDataset();
    dataset.hookEvents = [];
    const store = new InMemoryHubStore(dataset);

    runStop(store, { loadedSkillNames: [SKILL_NAME] }, { genuineSessionEnd: true });

    expect(observedRows(store)).toEqual([]);
  });

  it.each([
    ["an archived skill", { status: "archived" as const }],
    ["another actor's pre-publication draft", { status: "draft" as const, actorId: "agent_someone_else" }]
  ])("never names %s", (_label, overrides) => {
    const store = new InMemoryHubStore(observedSessionDataset({ skillOverrides: overrides }));

    runStop(store);

    expect(observedRows(store)).toEqual([]);
  });

  it("writes the evidence even when closeout enforcement is off: evidence is not a nag", () => {
    const dataset = observedSessionDataset();
    setCloseoutEnforcement(dataset, "off");
    const store = new InMemoryHubStore(dataset);

    const evaluation = runStop(store);

    expect(evaluation.decision).toBe("record");
    expect(evaluation.skillOutcomesReminder).toBeUndefined();
    expect(observedRows(store)).toHaveLength(2);
  });

  it("adds no block of its own: the core evaluation records under every enforcement mode", () => {
    // The pre-existing block_once linked-failure block lives in the CLI harness path and is pinned
    // there (apps/cli/test/hook-core.test.ts, "observed closeout evidence through the CLI Stop").
    for (const mode of ["off", "remind", "block_once"] as const) {
      const dataset = observedSessionDataset();
      setCloseoutEnforcement(dataset, mode);
      const evaluation = runStop(new InMemoryHubStore(dataset));
      expect(evaluation.decision, mode).toBe("record");
    }
  });
});

describe("agent verdicts win over the observed row", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(STOP_AT));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes no observed row for a skill the closeout payload rated, and labels that rating self_reported + v2", () => {
    const store = new InMemoryHubStore(observedSessionDataset());

    runStop(store, { skillOutcomes: [{ slug: SKILL_SLUG, outcome: "helped" }] });

    expect(observedRows(store)).toEqual([]);
    const selfReport = store.snapshot().skillAttributionEvents.find((event) =>
      event.skillId === SKILL_ID && event.eventKind === "verified_outcome"
    );
    expect(selfReport?.metadata).toMatchObject({ evidenceKind: "self_reported", evidenceModel: SKILL_EVIDENCE_MODEL_V2, outcome: "helped" });
    const declaredApplication = store.snapshot().skillAttributionEvents.find((event) =>
      event.skillId === SKILL_ID && event.eventKind === "application"
    );
    expect(declaredApplication?.metadata).toMatchObject({ evidenceKind: "self_reported", intent: "closeout-declared" });
  });

  it("writes no observed row once the session already carries an explicit rating for the skill", () => {
    const store = new InMemoryHubStore(observedSessionDataset());
    const summary = applySkillOutcomesToDataset({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      skillOutcomes: [{ slug: SKILL_SLUG, outcome: "misled", note: "named a flag that is gone" }],
      evidenceKind: "explicit_rating",
      now: "2026-07-06T00:01:30.000Z"
    });
    for (const event of summary?.events ?? []) store.appendSkillOutcomeEvent(event);
    for (const event of summary?.attributionEvents ?? []) store.appendSkillAttributionEvent(event);

    runStop(store);

    expect(observedRows(store)).toEqual([]);
  });

  it("counts an explicit rating after an observed closeout exactly once and marks the observed row superseded", () => {
    const store = new InMemoryHubStore(observedSessionDataset());
    runStop(store);
    expect(observedRows(store)).toHaveLength(2);

    const before = computeSkillAdoptionFromDataset(store.snapshot(), { workspaceId: WS, projectId: PROJECT }, { now: LATER_STOP_AT });
    expect(before.observedCloseoutEvidence).toMatchObject({
      status: "scored",
      applicationCheckpoints: 1,
      outcomeCheckpoints: 1,
      unratedCheckpoints: 1,
      supersededCheckpoints: 0
    });
    // Observed rows are not agent evidence: they add no applied and no rated checkpoint.
    expect(before.lifecycleCoverage.appliedCheckpoints).toBe(0);
    expect(before.lifecycleCoverage.ratedCheckpoints).toBe(0);
    expect(before.outcomeCoverage.outcomeMix).toEqual({ helped: 0, neutral: 0, misled: 0, stale: 0 });

    const summary = applySkillOutcomesToDataset({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      skillOutcomes: [{ slug: SKILL_SLUG, outcome: "misled", note: "the push step was wrong" }],
      evidenceKind: "explicit_rating",
      now: "2026-07-06T00:04:00.000Z"
    });
    for (const event of summary?.events ?? []) store.appendSkillOutcomeEvent(event);
    for (const event of summary?.attributionEvents ?? []) store.appendSkillAttributionEvent(event);
    expect(summary?.attributionEvents.find((event) => event.eventKind === "verified_outcome")?.metadata)
      .toMatchObject({ evidenceKind: "explicit_rating", evidenceModel: SKILL_EVIDENCE_MODEL_V2 });

    const after = computeSkillAdoptionFromDataset(store.snapshot(), { workspaceId: WS, projectId: PROJECT }, { now: LATER_STOP_AT });
    expect(after.lifecycleCoverage.ratedCheckpoints).toBe(1);
    expect(after.outcomeCoverage.outcomeMix).toEqual({ helped: 0, neutral: 0, misled: 1, stale: 0 });
    expect(after.observedCloseoutEvidence).toMatchObject({ outcomeCheckpoints: 1, unratedCheckpoints: 0, supersededCheckpoints: 1 });
    // The rating is the session's one verdict: exactly one outcome event, one counter bump.
    expect(store.snapshot().skillOutcomeEvents.filter((event) => event.skillId === SKILL_ID)).toHaveLength(1);
    expect(store.snapshot().skillUsage.find((row) => row.skillId === SKILL_ID)?.outcomes?.misled).toBe(1);
  });

  it("does not let an observed application license a receipt-cited upgrade of a later rating", () => {
    const store = new InMemoryHubStore(observedSessionDataset());
    runStop(store);
    const cited = store.snapshot().receipts.find((receipt) => receipt.toolName === "github.push_branch");
    expect(cited).toBeDefined();

    const summary = applySkillOutcomesToDataset({
      dataset: store.snapshot(),
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      skillOutcomes: [{ slug: SKILL_SLUG, outcome: "helped", receiptIds: [cited!.id] }],
      loadedSkillSlugs: new Set([SKILL_SLUG]),
      evidenceKind: "explicit_rating",
      now: "2026-07-06T00:04:00.000Z"
    });

    const outcome = summary?.attributionEvents.find((event) => event.eventKind === "verified_outcome");
    expect(outcome?.sourceKind).toBe("self_report");
    expect(outcome?.metadata).toMatchObject({ upgradeSkippedReason: "application-not-prior", evidenceKind: "explicit_rating" });
  });
});

describe("observed rows never reach promotion evidence", () => {
  it("projects zero outcomes from observed rows, even relabeled v2 and positive (class and source already fail the gates)", () => {
    const dataset = observedSessionDataset();
    const store = new InMemoryHubStore(dataset);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(STOP_AT));
    try {
      runStop(store);
    } finally {
      vi.useRealTimers();
    }
    const snapshot = store.snapshot();
    const target = snapshot.skills.find((candidate) => candidate.id === SKILL_ID)!;
    // These rows still carry hook_event / hook_observed_load, which the receipt-linked gate rejects
    // on its own. The observed-row skip itself is pinned in skill-promotion-policy.test.ts with a
    // row that passes every other gate.
    const forged = observedRows(store).map((event) => ({
      ...event,
      id: `${event.id}_forged`,
      sourceHash: `${event.sourceHash}_forged`,
      polarity: "positive" as const,
      metadata: { ...event.metadata, evidenceModel: SKILL_EVIDENCE_MODEL_V2, outcome: "helped" }
    }));

    const projection = projectSkillAttribution({
      dataset: { ...snapshot, skillAttributionEvents: [...snapshot.skillAttributionEvents, ...forged] },
      skill: target
    });

    expect(projection).toMatchObject({ helped: 0, neutral: 0, misled: 0, stale: 0, outcomeCount: 0, distinctPositiveSessions: 0 });
    expect(projection.promotablePositiveEventIds).toEqual([]);
  });
});

describe("self-reported outcome rows carry the v2 stamp (HUBREV-P5)", () => {
  const target = skill();

  it.each([
    ["helped", "positive"],
    ["neutral", "neutral"],
    ["misled", "negative"],
    ["stale", "negative"]
  ] as const)("stamps a %s self-report with evidenceModel v2 and its evidence kind", (outcome, polarity) => {
    const event = createSelfReportedSkillOutcomeAttributionEvent({
      skill: target,
      outcome,
      sessionId: SESSION,
      occurredAt: STOP_AT
    });

    expect(event.polarity).toBe(polarity);
    expect(event.metadata).toMatchObject({
      evidenceModel: SKILL_EVIDENCE_MODEL_V2,
      evidenceKind: "self_reported",
      outcome,
      bodyEvidenceModel: "authored-skill-body.v1"
    });
  });

  it("labels an explicit rating and keeps the self-report's ledger identity unchanged by the label", () => {
    const selfReported = createSelfReportedSkillOutcomeAttributionEvent({ skill: target, outcome: "misled", sessionId: SESSION, occurredAt: STOP_AT });
    const explicit = createSelfReportedSkillOutcomeAttributionEvent({
      skill: target,
      outcome: "misled",
      sessionId: SESSION,
      occurredAt: STOP_AT,
      evidenceKind: "explicit_rating"
    });

    expect(skillEvidenceKindOf(explicit)).toBe("explicit_rating");
    // Metadata is not part of the sourceHash: a replay of a pre-stamp row keeps its identity.
    expect(explicit.sourceHash).toBe(selfReported.sourceHash);
  });

  it("carries the originating evidence kind onto a receipt-upgraded outcome", () => {
    const receipt = workReceipt();
    const upgraded = createReceiptUpgradedSkillOutcomeAttributionEvent({
      skill: target,
      outcome: "helped",
      receipt,
      sessionId: SESSION,
      occurredAt: STOP_AT,
      evidenceKind: "explicit_rating"
    });
    expect(upgraded.metadata).toMatchObject({ evidenceModel: SKILL_EVIDENCE_MODEL_V2, evidenceKind: "explicit_rating", upgradedFrom: "self_report" });
  });

  it("still keeps v2 self-reported positives out of the promotable helped count", () => {
    const dataset = createDemoDataset();
    dataset.skills.push(target);
    dataset.skillAttributionEvents.push(
      createSelfReportedSkillOutcomeAttributionEvent({ skill: target, outcome: "helped", sessionId: "sess_a", occurredAt: STOP_AT }),
      createSelfReportedSkillOutcomeAttributionEvent({ skill: target, outcome: "helped", sessionId: "sess_b", occurredAt: LATER_STOP_AT })
    );

    const projection = projectSkillAttribution({ dataset, skill: target });

    expect(projection.helped).toBe(0);
    expect(projection.ignoredPositiveEventIds).toHaveLength(2);
  });

  it.each([
    [{ evidenceKind: "observed" }, true],
    [{ evidenceModel: SKILL_CLOSEOUT_OBSERVED_EVIDENCE_MODEL_V1 }, true],
    [{ evidenceKind: "self_reported" }, false],
    [{ evidenceKind: "explicit_rating" }, false],
    [{}, false],
    [undefined, false]
  ])("isObservedSkillEvidence(%j) is %s", (metadata, expected) => {
    expect(isObservedSkillEvidence({ metadata })).toBe(expected);
  });

  it.each([
    [{ evidenceKind: "observed" }, "observed"],
    [{ evidenceKind: "self_reported" }, "self_reported"],
    [{ evidenceKind: "explicit_rating" }, "explicit_rating"],
    [{ evidenceKind: "helped" }, undefined],
    [{ evidenceKind: 1 }, undefined],
    [undefined, undefined]
  ])("skillEvidenceKindOf(%j) is %s", (metadata, expected) => {
    expect(skillEvidenceKindOf({ metadata })).toBe(expected);
  });
});

describe("SDK-impact decision", () => {
  it("classifies every piece of the evidence-kind change as runtime-only", () => {
    expect(SKILL_EVIDENCE_KIND_SDK_IMPACT.ownerCapabilities).toEqual(["skills", "harness"]);
    for (const piece of ["observedCloseoutEvidence", "evidenceKindLabels", "selfReportedV2Stamp"] as const) {
      expect(SKILL_EVIDENCE_KIND_SDK_IMPACT[piece].disposition).toBe("runtime-only");
      expect(SKILL_EVIDENCE_KIND_SDK_IMPACT[piece].reason.length).toBeGreaterThan(80);
    }
    expect(SKILL_EVIDENCE_KIND_SDK_IMPACT.observedCloseoutEvidence.reason).toMatch(/no migration/i);
  });
});
