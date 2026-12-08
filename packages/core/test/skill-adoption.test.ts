import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import {
  createReceiptUpgradedSkillOutcomeAttributionEvent,
  createReceiptLinkedSkillApplicationCheckpoint,
  createSelfReportedSkillOutcomeAttributionEvent,
  createSkillApplicationAttributionEvent,
  createSkillAttributionEvent,
  createSkillLoadAttributionEvent,
  SKILL_APPLICATION_CHECKPOINT_MODEL_V1
} from "../src/skill-attribution.js";
import {
  computeSkillAdoption,
  computeSkillAdoptionFromDataset,
  SKILL_ADOPTION_SNAPSHOT_ATTRIBUTION_CAP,
  SKILL_ADOPTION_SNAPSHOT_EVENT_CAP,
  SKILL_ADOPTION_DEFAULT_WINDOW_DAYS,
  SKILL_ADOPTION_VERSION,
  type AdoptionHookEventRow
} from "../src/skill-adoption.js";
import {
  REFRESH_EVENT_WINDOW,
  REFRESH_ROW_WINDOW,
  refreshEventWindow,
  refreshRowWindow
} from "../src/supabase/refresh-config.js";
import { SKILL_HINT_DELIVERY_SCHEMA_VERSION } from "../src/skill-hint-delivery.js";
import type { HookEventRecord, HubDataset, SkillCandidate, SkillOutcomeEvent, SkillUsageRecord } from "../src/types.js";

// skills.continuous-learning.v1 D9 — the adoption readout. One projection, two feeders; these pin
// the definitions (funnel partitioning, session attribution, update-vs-create, honesty states) on
// the dataset wrapper, which the CLI verb calls directly and the web DAO mirrors row-for-row.

const NOW = "2026-07-06T12:00:00.000Z";
const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SESSION = "sess-adopt-1";
const IN_WINDOW = "2026-07-05T09:00:00.000Z";
const OUT_OF_WINDOW = "2026-06-01T09:00:00.000Z";

/** Demo dataset with every adoption evidence family reset — valid workspace/project rows, zero
 * fixture interference in the funnel/coverage/leaderboard math. */
function bareDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.hookEvents = [];
  dataset.skillUsage = [];
  dataset.skillOutcomeEvents = [];
  dataset.skills = [];
  dataset.receipts = [];
  return dataset;
}

let fixtureCounter = 0;
function hookEvent(overrides: Partial<HookEventRecord> = {}): HookEventRecord {
  fixtureCounter += 1;
  return {
    id: `hook_evt_adopt_${fixtureCounter}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    actorId: ACTOR,
    surface: "claude-code",
    sessionId: SESSION,
    eventName: "PostToolUse",
    decision: "record",
    reason: "recorded",
    createdAt: IN_WINDOW,
    ...overrides
  } as HookEventRecord;
}

function hint(slug: string, key = `key-${slug}`, skillId?: string) {
  return { name: slug, skillId: skillId ?? `skill_${slug}`, slug, why: "matched", suggestionKey: key };
}

describe("adoption authoring-only hook loads", () => {
  it.each([
    ["read then edit", {}, IN_WINDOW, "skill_body_read", 0],
    ["edit outside the window", {}, OUT_OF_WINDOW, "skill_body_read", 0],
    ["read only", undefined, IN_WINDOW, "skill_body_read", 1],
    ["native plus edit", {}, IN_WINDOW, "native_skill_tool", 1],
    ["explicit plus edit", {}, IN_WINDOW, "explicit_report", 1],
    ["other session", { sessionId: "sess-other" }, IN_WINDOW, "skill_body_read", 1],
    ["other actor", { actorId: "agent_readonly" }, IN_WINDOW, "skill_body_read", 1],
    ["other surface", { surface: "codex" }, IN_WINDOW, "skill_body_read", 1],
    ["other project", { projectId: "proj-other" }, IN_WINDOW, "skill_body_read", 1],
    ["other workspace", { workspaceId: "ws-other" }, IN_WINDOW, "skill_body_read", 1]
  ] as const)("%s", (_label, editScope, editAt, sourceKind, expected) => {
    const dataset = bareDataset();
    dataset.skills.push(candidate({ id: "skill_probe", name: "probe" }));
    dataset.skillAttributionEvents = [];
    dataset.hookEvents.push(
      hookEvent({ eventName: "UserPromptSubmit", metadata: { skillHints: [hint("probe")] } }),
      hookEvent({ metadata: { loadedSkillNames: ["probe"], loadedSkillSources: [{ name: "probe", slug: "probe", sourceKind }] } })
    );
    if (editScope) dataset.hookEvents.push(hookEvent({ ...editScope, createdAt: editAt, metadata: { authoredSkillNames: ["probe"] } }));
    const result = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });
    expect(result.funnel.total).toMatchObject({ offered: 1, loaded: expected });
    expect(result.lifecycleCoverage.loadedCheckpoints).toBe(expected);
    expect(result.outcomeCoverage.total.ratedSkillCount).toBe(0);
    expect(result.lifecycleCoverage.appliedCheckpoints).toBe(0);
  });

  it("retains an independent ledger load even when hooks show authoring only", () => {
    const dataset = bareDataset();
    dataset.skillAttributionEvents = [createSkillAttributionEvent({
      workspaceId: WS, projectId: PROJECT, scope: "project", skillId: "skill_probe", eventKind: "load",
      evidenceClass: "hook_observed_load", sourceKind: "hook_event", polarity: "neutral", confidence: 1,
      sessionId: SESSION, sourceIdentity: "independent-probe", occurredAt: IN_WINDOW,
      metadata: { name: "probe", slug: "probe", actorId: ACTOR, surface: "claude-code" }
    })];
    dataset.hookEvents.push(
      hookEvent({ eventName: "UserPromptSubmit", metadata: { skillHints: [hint("probe")] } }),
      hookEvent({ metadata: { loadedSkillNames: ["probe"], loadedSkillSources: [{ name: "probe", sourceKind: "skill_body_read" }] } }),
      hookEvent({ metadata: { authoredSkillNames: ["probe"] } })
    );
    const result = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT }, { now: NOW });
    expect(result.funnel.total).toMatchObject({ offered: 1, loaded: 1 });
    expect(result.lifecycleCoverage.loadedCheckpoints).toBe(1);
  });
});

function usageRecord(overrides: Partial<SkillUsageRecord> = {}): SkillUsageRecord {
  fixtureCounter += 1;
  return {
    id: `usage_adopt_${fixtureCounter}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    skillId: `skill_adopt_${fixtureCounter}`,
    name: `Adoption Skill ${fixtureCounter}`,
    origin: "agent",
    lifecycleState: "active",
    agentCreated: true,
    pinned: false,
    viewCount: 0,
    useCount: 0,
    patchCount: 0,
    createdAt: OUT_OF_WINDOW,
    updatedAt: IN_WINDOW,
    ...overrides
  } as SkillUsageRecord;
}

function candidate(overrides: Partial<SkillCandidate> = {}): SkillCandidate {
  fixtureCounter += 1;
  return {
    id: `cand_adopt_${fixtureCounter}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    name: `Candidate Skill ${fixtureCounter}`,
    description: "adoption fixture",
    triggerReason: "test",
    status: "candidate",
    origin: "agent",
    sourceReceiptIds: [],
    evidence: {},
    createdAt: IN_WINDOW,
    updatedAt: IN_WINDOW,
    ...overrides
  } as SkillCandidate;
}

function outcomeEvent(overrides: Partial<SkillOutcomeEvent> = {}): SkillOutcomeEvent {
  fixtureCounter += 1;
  return {
    id: `outcome_adopt_${fixtureCounter}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    skillId: "skill_serai-delegation",
    outcome: "helped",
    recordedAt: IN_WINDOW,
    sessionId: SESSION,
    inferred: false,
    createdAt: IN_WINDOW,
    ...overrides
  } as SkillOutcomeEvent;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("computeSkillAdoptionFromDataset — scope + honesty", () => {
  it("reports every section insufficient-data on an evidence-free workspace, fabricating nothing", () => {
    const readout = computeSkillAdoptionFromDataset(bareDataset(), { workspaceId: WS, projectId: PROJECT });
    expect(readout.version).toBe(SKILL_ADOPTION_VERSION);
    expect(readout.windowDays).toBe(SKILL_ADOPTION_DEFAULT_WINDOW_DAYS);
    expect(readout.funnel.status).toBe("insufficient-data");
    expect(readout.funnel.total.offered).toBe(0);
    expect(readout.funnel.total.acceptanceRate).toBeNull();
    expect(readout.funnel.sessionlessOffers).toEqual({ ledger: 0, hookFallback: 0 });
    expect(readout.deliverySurvival).toMatchObject({
      status: "insufficient-data",
      selected: 0,
      delivered: 0,
      dropped: 0,
      survivalRate: null,
      observedEvents: 0,
      unknownLegacyOfferEvents: 0,
      byChannel: []
    });
    expect(readout.lifecycleCoverage).toEqual({
      status: "insufficient-data",
      loadedCheckpoints: 0,
      appliedCheckpoints: 0,
      appliedAfterLoadCheckpoints: 0,
      independentAppliedCheckpoints: 0,
      receiptLinkedAppliedCheckpoints: 0,
      closeoutOnlyAppliedCheckpoints: 0,
      ratedCheckpoints: 0,
      ratedAfterApplicationCheckpoints: 0,
      verifiedRatedCheckpoints: 0,
      loadedToAppliedRate: null,
      appliedToRatedRate: null,
      applicationWithoutLoad: 0,
      ratingWithoutApplication: 0,
      sessionless: { loadEvents: 0, loadSource: "hook-fallback", applicationEvents: 0, ratingEvents: 0 }
    });
    expect(readout.outcomeCoverage.status).toBe("insufficient-data");
    expect(readout.outcomeCoverage.total.coverageRate).toBeNull();
    expect(readout.closeoutCompliance.status).toBe("insufficient-data");
    expect(readout.closeoutCompliance.complianceRate).toBeNull();
    expect(readout.forgeActivity.status).toBe("insufficient-data");
    expect(readout.forgeActivity.updateVsCreateRatio).toBeNull();
    expect(readout.leaderboards.mostIgnored).toEqual([]);
    expect(readout.leaderboards.bestHelped).toEqual([]);
    expect(readout.missingSignals.map((signal) => signal.section).sort()).toEqual([
      "closeoutCompliance",
      "deliverySurvival",
      "forgeActivity",
      "funnel",
      "lifecycleCoverage",
      "outcomeCoverage",
      "reuseAfterChange"
    ]);
  });

  it("reports channel-aware renderer survival while leaving legacy offers explicitly unclassified", () => {
    const dataset = bareDataset();
    dataset.hookEvents.push(
      hookEvent({
        eventName: "SessionStart",
        metadata: {
          skillHints: [hint("delivered", "delivered-key", "skill_delivered")],
          skillHintDelivery: {
            schemaVersion: SKILL_HINT_DELIVERY_SCHEMA_VERSION,
            selectedSkillIds: ["skill_delivered", "skill_dropped"],
            deliveredSkillIds: ["skill_delivered"],
            droppedSkillIds: ["skill_dropped"],
            channels: {
              "filesystem-injection": {
                deliveredSkillIds: ["skill_delivered"],
                droppedSkillIds: ["skill_dropped"],
                dropReason: "budget"
              }
            }
          }
        }
      }),
      hookEvent({
        eventName: "UserPromptSubmit",
        metadata: { skillHints: [hint("legacy", "legacy-key", "skill_legacy")] }
      })
    );
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    expect(readout.deliverySurvival).toEqual({
      status: "scored",
      selected: 2,
      delivered: 1,
      dropped: 1,
      survivalRate: 0.5,
      observedEvents: 1,
      unknownLegacyOfferEvents: 1,
      byChannel: [{
        channel: "filesystem-injection",
        selected: 2,
        delivered: 1,
        dropped: 1,
        survivalRate: 0.5
      }]
    });
    expect(readout.funnel.total.offered).toBe(2);
  });

  it("throws for an unknown workspace, an unknown project, and an unparseable now", () => {
    expect(() => computeSkillAdoptionFromDataset(bareDataset(), { workspaceId: "ws_missing" }))
      .toThrow(/workspace not found: ws_missing/);
    expect(() => computeSkillAdoptionFromDataset(bareDataset(), { workspaceId: WS, projectId: "proj_missing" }))
      .toThrow(/project not found in workspace: proj_missing/);
    expect(() => computeSkillAdoptionFromDataset(bareDataset(), { workspaceId: WS }, { now: "not-a-date" }))
      .toThrow(/unparseable now/);
  });

  it("includes workspace-global rows but excludes sibling-project rows under a project scope", () => {
    const dataset = bareDataset();
    dataset.skills.push(candidate({ projectId: undefined, scope: "global", name: "global skill", id: "skill_global" }));
    dataset.hookEvents.push(
      hookEvent({
        projectId: undefined,
        scope: "global",
        actorId: "agent_global",
        sessionId: "sess-global",
        eventName: "SessionStart",
        metadata: { skillHints: [hint("global skill", "global-key", "skill_global")] }
      }),
      hookEvent({
        projectId: undefined,
        scope: "global",
        actorId: "agent_global",
        sessionId: "sess-global",
        metadata: { loadedSkillNames: ["global skill"] }
      }),
      hookEvent({
        projectId: undefined,
        scope: "global",
        actorId: "agent_global",
        sessionId: "sess-global",
        eventName: "Stop"
      }),
      hookEvent({
        projectId: "proj_sibling",
        actorId: "agent_sibling",
        sessionId: "sess-sibling",
        eventName: "SessionStart",
        metadata: { skillHints: [hint("sibling skill", "sibling-key", "skill_sibling")] }
      })
    );
    dataset.skillOutcomeEvents.push(outcomeEvent({
      projectId: undefined,
      skillId: "skill_global",
      sessionId: "sess-global"
    }));

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    expect(readout.funnel.total).toMatchObject({ offered: 1, loaded: 1, acceptanceRate: 1 });
    expect(readout.funnel.byActorSurface.map((row) => row.actorId)).toEqual(["agent_global"]);
    expect(readout.outcomeCoverage.total).toMatchObject({ loadedSkillCount: 1, ratedSkillCount: 1, coverageRate: 1 });
    expect(readout.closeoutCompliance).toMatchObject({
      eligibleSessions: 1,
      compliantSessions: 1,
      compliantViaOutcome: 1
    });
  });
});

describe("reuse after change", () => {
  it("counts load/application evidence strictly after the latest contribution or version", () => {
    const dataset = bareDataset();
    const reused = candidate({ id: "skill_reused_after_change", name: "Reused After Change", status: "active" });
    dataset.skills.push(reused);
    dataset.resourceVersions.push({
      id: "version_reused_after_change",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      resourceKind: "skill",
      resourceId: reused.id,
      resourceName: reused.name,
      version: 1,
      operation: "update",
      status: "active",
      sourceReceiptIds: [],
      contentHash: "hash-before-contribution",
      snapshot: {},
      changeSummary: "Earlier content change",
      createdAt: "2026-07-05T08:00:00.000Z"
    });
    dataset.resourceContributors.push({
      id: "contributor_reused_after_change",
      workspaceId: WS,
      resourceKind: "skill",
      resourceId: reused.id,
      canonicalKey: "reuse-after-change",
      contributorOwnerId: "user_avenox",
      contributorActorId: ACTOR,
      contentHash: "hash-latest-contribution",
      contributionKind: "variant",
      sourceReceiptIds: [],
      createdAt: "2026-07-05T10:00:00.000Z"
    });
    dataset.skillAttributionEvents.push(
      createSkillLoadAttributionEvent({
        skill: reused,
        sourceKind: "hub_use_skill",
        actorId: ACTOR,
        sessionId: SESSION,
        occurredAt: "2026-07-05T09:00:00.000Z"
      }),
      createSkillLoadAttributionEvent({
        skill: reused,
        sourceKind: "hub_use_skill",
        actorId: ACTOR,
        sessionId: "sess-after-change-load",
        occurredAt: "2026-07-05T11:00:00.000Z"
      }),
      createSkillApplicationAttributionEvent({
        skill: reused,
        sourceKind: "hub_use_skill",
        actorId: ACTOR,
        sessionId: "sess-after-change-application",
        intent: "Use the revised procedure",
        occurredAt: "2026-07-05T12:00:00.000Z"
      })
    );

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    expect(readout.reuseAfterChange).toMatchObject({
      status: "scored",
      changedSkills: 1,
      reusedSkills: 1,
      reuseRate: 1
    });
    expect(readout.reuseAfterChange.bySkill).toEqual([{
      skillId: reused.id,
      name: reused.name,
      latestChangeAt: "2026-07-05T10:00:00.000Z",
      reuseAfterChange: true,
      loadEventsAfterChange: 1,
      applicationEventsAfterChange: 1
    }]);
  });

  it("reports false with zero counts when a change has no later reuse", () => {
    const dataset = bareDataset();
    const unused = candidate({ id: "skill_not_reused_after_change", name: "Not Reused After Change", status: "active" });
    dataset.skills.push(unused);
    dataset.resourceVersions.push({
      id: "version_not_reused_after_change",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      resourceKind: "skill",
      resourceId: unused.id,
      resourceName: unused.name,
      version: 1,
      operation: "update",
      status: "active",
      sourceReceiptIds: [],
      contentHash: "hash-not-reused",
      snapshot: {},
      changeSummary: "Content changed without later reuse",
      createdAt: "2026-07-05T10:00:00.000Z"
    });
    dataset.skillAttributionEvents.push(createSkillLoadAttributionEvent({
      skill: unused,
      sourceKind: "hub_use_skill",
      actorId: ACTOR,
      sessionId: SESSION,
      occurredAt: "2026-07-05T09:00:00.000Z"
    }));

    const row = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT })
      .reuseAfterChange.bySkill[0];

    expect(row).toMatchObject({
      reuseAfterChange: false,
      loadEventsAfterChange: 0,
      applicationEventsAfterChange: 0
    });
  });

  it("reports null counts and null reuse when no change event exists in the window", () => {
    const dataset = bareDataset();
    const unchanged = candidate({ id: "skill_without_change_event", name: "Without Change Event", status: "active" });
    dataset.skills.push(unchanged);
    dataset.skillAttributionEvents.push(createSkillLoadAttributionEvent({
      skill: unchanged,
      sourceKind: "hub_use_skill",
      actorId: ACTOR,
      sessionId: SESSION,
      occurredAt: "2026-07-05T11:00:00.000Z"
    }));

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    expect(readout.reuseAfterChange.status).toBe("insufficient-data");
    expect(readout.reuseAfterChange.bySkill).toEqual([{
      skillId: unchanged.id,
      name: unchanged.name,
      latestChangeAt: null,
      reuseAfterChange: null,
      loadEventsAfterChange: null,
      applicationEventsAfterChange: null
    }]);
  });

  it("caps bySkill at topN, keeps the unreused changes, and leaves the rate corpus-wide", () => {
    const dataset = bareDataset();
    // 6 skills: 2 changed-and-unreused, 1 changed-and-reused, 3 with no change evidence at all.
    // Uncapped this shipped one row per catalog skill into every payload and the receipt hash.
    for (let index = 0; index < 6; index += 1) {
      const skill = candidate({ id: `skill_cap_${index}`, name: `Cap Skill ${index}`, status: "active" });
      dataset.skills.push(skill);
      if (index >= 3) continue;
      dataset.resourceVersions.push({
        id: `version_cap_${index}`,
        workspaceId: WS,
        projectId: PROJECT,
        scope: "project",
        resourceKind: "skill",
        resourceId: skill.id,
        resourceName: skill.name,
        version: 1,
        operation: "update",
        status: "active",
        sourceReceiptIds: [],
        contentHash: `hash-cap-${index}`,
        snapshot: {},
        changeSummary: "Content changed",
        createdAt: "2026-07-05T10:00:00.000Z"
      });
      if (index !== 0) continue;
      dataset.skillAttributionEvents.push(createSkillLoadAttributionEvent({
        skill,
        sourceKind: "hub_use_skill",
        actorId: ACTOR,
        sessionId: "sess-cap-reused",
        occurredAt: "2026-07-05T11:00:00.000Z"
      }));
    }

    const readout = computeSkillAdoptionFromDataset(
      dataset,
      { workspaceId: WS, projectId: PROJECT },
      { topN: 2 }
    );

    expect(readout.reuseAfterChange.bySkill).toHaveLength(2);
    // The actionable half survives the cap: changed but not reused, never the unknowns.
    expect(readout.reuseAfterChange.bySkill.map((row) => row.reuseAfterChange)).toEqual([false, false]);
    expect(readout.reuseAfterChange.bySkill.map((row) => row.skillId)).toEqual(["skill_cap_1", "skill_cap_2"]);
    // Corpus statistics are counted before the slice, so they do not move with topN.
    expect(readout.reuseAfterChange).toMatchObject({
      status: "scored",
      changedSkills: 3,
      reusedSkills: 1
    });
    expect(readout.reuseAfterChange.reuseRate).toBe(0.3333);
    expect(
      computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT }, { topN: 50 })
        .reuseAfterChange.reuseRate
    ).toBe(readout.reuseAfterChange.reuseRate);
  });
});

describe("ledger-native adoption projection", () => {
  it("scores offered-to-loaded coverage from attribution events and ignores self-report-only helped outcomes", () => {
    const dataset = bareDataset();
    const verified = candidate({ id: "skill_ledger_verified", name: "Ledger Verified Skill", status: "active" });
    const selfReported = candidate({ id: "skill_ledger_self_report", name: "Self Report Only Skill", status: "active" });
    dataset.skills.push(verified, selfReported);
    const verifiedReceipt = createReceipt({
      id: "receipt_ledger_verified_test",
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      toolName: "pnpm test -- skill-adoption",
      riskLevel: "read",
      status: "executed",
      input: { skillId: verified.id },
      completedAt: "2026-07-05T09:04:00.000Z"
    });
    dataset.receipts.push(verifiedReceipt);
    dataset.skillAttributionEvents.push(
      createSkillAttributionEvent({
        workspaceId: WS,
        projectId: PROJECT,
        skillId: verified.id,
        eventKind: "offer",
        evidenceClass: "hook_observed_load",
        sourceKind: "context_frame",
        polarity: "neutral",
        sessionId: SESSION,
        runId: "run_ledger_verified",
        occurredAt: "2026-07-05T09:00:00.000Z",
        metadata: { name: verified.name, slug: "ledger-verified-skill", suggestionKey: "offer-ledger-verified" }
      }),
      createSkillAttributionEvent({
        workspaceId: WS,
        projectId: PROJECT,
        skillId: selfReported.id,
        eventKind: "offer",
        evidenceClass: "hook_observed_load",
        sourceKind: "context_frame",
        polarity: "neutral",
        sessionId: "sess-self-report",
        runId: "run_self_report",
        occurredAt: "2026-07-05T09:00:00.000Z",
        metadata: { name: selfReported.name, slug: "self-report-only-skill", suggestionKey: "offer-self-report" }
      }),
      createSkillLoadAttributionEvent({
        skill: verified,
        sourceKind: "hub_use_skill",
        actorId: ACTOR,
        sessionId: SESSION,
        runId: "run_ledger_verified",
        occurredAt: "2026-07-05T09:01:00.000Z"
      }),
      createSkillApplicationAttributionEvent({
        skill: verified,
        sourceKind: "hub_use_skill",
        actorId: ACTOR,
        sessionId: SESSION,
        runId: "run_ledger_verified",
        intent: "Apply the verified skill before running the test",
        occurredAt: "2026-07-05T09:02:00.000Z"
      }),
      createReceiptUpgradedSkillOutcomeAttributionEvent({
        skill: verified,
        outcome: "helped",
        receipt: verifiedReceipt,
        sessionId: SESSION,
        runId: "run_ledger_verified",
        occurredAt: "2026-07-05T09:04:00.000Z"
      }),
      createSkillLoadAttributionEvent({
        skill: selfReported,
        sourceKind: "hub_use_skill",
        actorId: ACTOR,
        sessionId: "sess-self-report",
        runId: "run_self_report",
        occurredAt: "2026-07-05T09:01:00.000Z"
      }),
      createSkillApplicationAttributionEvent({
        skill: selfReported,
        sourceKind: "hub_use_skill",
        actorId: ACTOR,
        sessionId: "sess-self-report",
        runId: "run_self_report",
        intent: "Apply the self-reported skill without receipt evidence",
        occurredAt: "2026-07-05T09:02:00.000Z"
      }),
      createSelfReportedSkillOutcomeAttributionEvent({
        skill: selfReported,
        outcome: "helped",
        sessionId: "sess-self-report",
        runId: "run_self_report",
        occurredAt: "2026-07-05T09:03:00.000Z",
        note: "Agent says this helped, but no verifier receipt exists."
      })
    );

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    expect(readout.funnel.total).toMatchObject({ offered: 2, loaded: 2, ignored: 0, undecided: 0, acceptanceRate: 1 });
    expect(readout.outcomeCoverage.total).toMatchObject({ loadedSkillCount: 2, ratedSkillCount: 1, coverageRate: 0.5 });
    expect(readout.outcomeCoverage.outcomeMix).toEqual({ helped: 1, neutral: 0, misled: 0, stale: 0 });
    expect(readout.leaderboards.bestHelped.map((entry) => entry.skillId)).toEqual(["skill_ledger_verified"]);
  });

  it("reports session-skill lifecycle conversions and keeps raw ratings complete in mixed feeds", () => {
    const dataset = bareDataset();
    const applied = candidate({ id: "skill_lifecycle_applied", name: "Lifecycle Applied", status: "active" });
    const closeoutOnly = candidate({ id: "skill_lifecycle_closeout", name: "Lifecycle Closeout", status: "active" });
    const ratingOnly = candidate({ id: "skill_lifecycle_rating", name: "Lifecycle Rating", status: "active" });
    const sessionless = candidate({ id: "skill_lifecycle_sessionless", name: "Lifecycle Sessionless", status: "active" });
    dataset.skills.push(applied, closeoutOnly, ratingOnly, sessionless);
    const verifiedReceipt = createReceipt({
      id: "receipt_lifecycle_verified",
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: "sess-lifecycle-applied",
      toolName: "pnpm test -- skill-adoption",
      riskLevel: "read",
      status: "executed",
      input: { skillId: applied.id },
      completedAt: "2026-07-05T09:04:00.000Z"
    });
    dataset.receipts.push(verifiedReceipt);
    dataset.skillAttributionEvents.push(
      createSkillLoadAttributionEvent({
        skill: applied,
        sourceKind: "hub_use_skill",
        actorId: ACTOR,
        sessionId: "sess-lifecycle-applied",
        occurredAt: "2026-07-05T09:01:00.000Z"
      }),
      createSkillApplicationAttributionEvent({
        skill: applied,
        sourceKind: "hub_use_skill",
        actorId: ACTOR,
        sessionId: "sess-lifecycle-applied",
        intent: "use before the test",
        occurredAt: "2026-07-05T09:02:00.000Z"
      }),
      createReceiptUpgradedSkillOutcomeAttributionEvent({
        skill: applied,
        outcome: "helped",
        receipt: verifiedReceipt,
        sessionId: "sess-lifecycle-applied",
        occurredAt: "2026-07-05T09:04:00.000Z"
      }),
      createSkillApplicationAttributionEvent({
        skill: closeoutOnly,
        sourceKind: "self_report",
        evidenceClass: "self_report",
        actorId: ACTOR,
        sessionId: "sess-lifecycle-closeout",
        intent: "closeout-declared",
        occurredAt: "2026-07-05T09:03:00.000Z"
      }),
      createSkillLoadAttributionEvent({
        skill: sessionless,
        sourceKind: "hub_use_skill",
        actorId: ACTOR,
        occurredAt: "2026-07-05T09:01:00.000Z"
      }),
      createSkillApplicationAttributionEvent({
        skill: sessionless,
        sourceKind: "hub_use_skill",
        actorId: ACTOR,
        occurredAt: "2026-07-05T09:02:00.000Z"
      })
    );
    dataset.skillOutcomeEvents.push(
      outcomeEvent({ skillId: applied.id, sessionId: "sess-lifecycle-applied", outcome: "neutral" }),
      outcomeEvent({ skillId: ratingOnly.id, sessionId: "sess-lifecycle-rating", outcome: "stale" }),
      outcomeEvent({ skillId: sessionless.id, sessionId: undefined, outcome: "misled" })
    );

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    expect(readout.lifecycleCoverage).toEqual({
      status: "scored",
      loadedCheckpoints: 1,
      appliedCheckpoints: 2,
      appliedAfterLoadCheckpoints: 1,
      independentAppliedCheckpoints: 1,
      receiptLinkedAppliedCheckpoints: 0,
      closeoutOnlyAppliedCheckpoints: 1,
      ratedCheckpoints: 2,
      ratedAfterApplicationCheckpoints: 1,
      verifiedRatedCheckpoints: 1,
      loadedToAppliedRate: 1,
      appliedToRatedRate: 0.5,
      applicationWithoutLoad: 1,
      ratingWithoutApplication: 1,
      sessionless: { loadEvents: 1, loadSource: "ledger", applicationEvents: 1, ratingEvents: 1 }
    });
    // Both rating families are unioned, so NEITHER eclipses the other: the three raw rows
    // (neutral/stale/misled) AND the receipt-verified ledger "helped" all reach the mix. They are
    // four distinct checkpoints — no (sessionId, skillId, occurredAt) collision — so nothing is
    // deduped here.
    expect(readout.outcomeCoverage.outcomeMix).toEqual({ helped: 1, neutral: 1, misled: 1, stale: 1 });
    expect(readout.outcomeCoverage.discardedRawOutcomeEvents).toBe(0);
    expect(readout.outcomeCoverage.discardedLedgerOutcomeEvents).toBe(0);
  });

  it("does not join unrelated sessionless hook events into a synthetic session", () => {
    const dataset = bareDataset();
    dataset.skills.push(candidate({ id: "skill_sessionless_quarantine", name: "Sessionless Quarantine", status: "active" }));
    dataset.hookEvents.push(
      hookEvent({
        sessionId: undefined,
        eventName: "SessionStart",
        metadata: { skillHints: [hint("sessionless-quarantine", "sessionless-offer", "skill_sessionless_quarantine")] }
      }),
      hookEvent({
        sessionId: undefined,
        eventName: "PostToolUse",
        metadata: { loadedSkillNames: ["Sessionless Quarantine"] }
      })
    );
    dataset.skillAttributionEvents.push(createSkillLoadAttributionEvent({
      skill: dataset.skills[0]!,
      sourceKind: "hub_use_skill",
      actorId: ACTOR,
      occurredAt: IN_WINDOW
    }));

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    expect(readout.funnel.total).toMatchObject({ offered: 0, loaded: 0, ignored: 0, undecided: 0 });
    expect(readout.funnel.sessionlessOffers).toEqual({ ledger: 0, hookFallback: 1 });
    expect(readout.lifecycleCoverage.loadedCheckpoints).toBe(0);
    // The ledger load FAMILY is present, so the sessionless load count is read from it (1) and the
    // hook row is not added on top — the same load is never doubled.
    expect(readout.lifecycleCoverage.sessionless).toMatchObject({ loadEvents: 1, loadSource: "ledger" });
  });

  it("keeps sessionless hook offers visible when the ledger also carries session-scoped offers", () => {
    const dataset = bareDataset();
    const skill = candidate({ id: "skill_mixed_offer", name: "Mixed Offer", status: "active" });
    dataset.skills.push(skill);
    // Ledger offer WITH a session (the healthy shape) — under a global "any ledger offer exists"
    // gate this alone silenced every sessionless hook offer below.
    dataset.skillAttributionEvents.push(createSkillAttributionEvent({
      workspaceId: WS,
      projectId: PROJECT,
      skillId: skill.id,
      eventKind: "offer",
      evidenceClass: "hook_observed_load",
      sourceKind: "context_frame",
      polarity: "neutral",
      sessionId: SESSION,
      occurredAt: IN_WINDOW,
      metadata: { name: skill.name, slug: "mixed-offer", suggestionKey: "offer-mixed" }
    }));
    // The session-scoped hook event the ledger offer above was mirrored from — it supplies the
    // actor/surface principal the ledger row carries no column for.
    dataset.hookEvents.push(hookEvent({ sessionId: SESSION, eventName: "SessionStart" }));
    for (let index = 0; index < 3; index += 1) {
      dataset.hookEvents.push(hookEvent({
        sessionId: undefined,
        eventName: "SessionStart",
        metadata: { skillHints: [hint("mixed-offer", `mixed-offer-${index}`, skill.id)] }
      }));
    }

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    // Session-scoped ledger offer converts nothing but is counted; the three sessionless hook
    // offers stay visible under their own source instead of being destroyed by the gate.
    expect(readout.funnel.total.offered).toBe(1);
    expect(readout.funnel.sessionlessOffers).toEqual({ ledger: 0, hookFallback: 3 });
  });

  it("reads sessionless loads from the ledger family even when the ledger has none", () => {
    const dataset = bareDataset();
    const skill = candidate({ id: "skill_backfilled_load", name: "Backfilled Load", status: "active" });
    dataset.skills.push(skill);
    // Fully backfilled ledger: every load carries a sessionId, so the honest answer is 0.
    dataset.skillAttributionEvents.push(createSkillLoadAttributionEvent({
      skill,
      sourceKind: "hub_use_skill",
      actorId: ACTOR,
      sessionId: SESSION,
      occurredAt: IN_WINDOW
    }));
    dataset.hookEvents.push(
      hookEvent({ sessionId: undefined, metadata: { loadedSkillNames: ["Backfilled Load"] } }),
      hookEvent({ sessionId: undefined, metadata: { loadedSkillNames: ["Backfilled Load"] } })
    );

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    // Gating on the sessionless SUBSET being non-empty silently reverted to the hook count (2)
    // here; gating on ledger-family PRESENCE reports the ledger's own answer.
    expect(readout.lifecycleCoverage.sessionless).toMatchObject({ loadEvents: 0, loadSource: "ledger" });
  });

  it("dedupes a matched raw + ledger rating pair for the same session, skill, and timestamp", () => {
    const dataset = bareDataset();
    const skill = candidate({ id: "skill_paired_rating", name: "Paired Rating", status: "active" });
    dataset.skills.push(skill);
    const ratedAt = "2026-07-05T09:04:00.000Z";
    const receipt = createReceipt({
      id: "receipt_paired_rating",
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      toolName: "pnpm test -- paired",
      riskLevel: "read",
      status: "executed",
      input: { skillId: skill.id },
      completedAt: ratedAt
    });
    dataset.receipts.push(receipt);
    // skill-forge/usage.ts writes BOTH of these per verdict, at the same `now`.
    dataset.skillAttributionEvents.push(createReceiptUpgradedSkillOutcomeAttributionEvent({
      skill,
      outcome: "helped",
      receipt,
      sessionId: SESSION,
      occurredAt: ratedAt
    }));
    dataset.skillOutcomeEvents.push(outcomeEvent({
      skillId: skill.id,
      sessionId: SESSION,
      outcome: "helped",
      recordedAt: ratedAt
    }));

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    // One verdict, one counted rating — the union must not double every post-v2 closeout.
    expect(readout.outcomeCoverage.outcomeMix).toEqual({ helped: 1, neutral: 0, misled: 0, stale: 0 });
    expect(readout.outcomeCoverage.discardedRawOutcomeEvents).toBe(1);
    expect(readout.outcomeCoverage.discardedLedgerOutcomeEvents).toBe(0);
    // The receipt-verified ledger row wins the conflict, so the checkpoint still counts as verified.
    expect(readout.lifecycleCoverage.verifiedRatedCheckpoints).toBe(1);
  });

  it("keeps a legacy standalone verified outcome visible alongside an unrelated raw rating", () => {
    const dataset = bareDataset();
    const legacy = candidate({ id: "skill_legacy_verified", name: "Legacy Verified", status: "active" });
    const other = candidate({ id: "skill_other_raw", name: "Other Raw", status: "active" });
    dataset.skills.push(legacy, other);
    const receipt = createReceipt({
      id: "receipt_legacy_verified",
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      toolName: "pnpm test -- legacy",
      riskLevel: "read",
      status: "executed",
      input: { skillId: legacy.id },
      completedAt: "2026-07-05T09:05:00.000Z"
    });
    dataset.receipts.push(receipt);
    dataset.skillAttributionEvents.push(createReceiptUpgradedSkillOutcomeAttributionEvent({
      skill: legacy,
      outcome: "helped",
      receipt,
      sessionId: SESSION,
      occurredAt: "2026-07-05T09:05:00.000Z"
    }));
    dataset.skillOutcomeEvents.push(outcomeEvent({ skillId: other.id, sessionId: "sess-other", outcome: "neutral" }));

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    // One unrelated raw rating used to erase the whole verified family from the mix, the
    // leaderboard, and the per-surface coverage. Both survive the union.
    expect(readout.outcomeCoverage.outcomeMix).toEqual({ helped: 1, neutral: 1, misled: 0, stale: 0 });
    expect(readout.leaderboards.bestHelped.map((entry) => entry.skillId)).toContain(legacy.id);
    expect(readout.outcomeCoverage.discardedRawOutcomeEvents).toBe(0);
  });
});

describe("funnel", () => {
  it("partitions offers into loaded / ignored / undecided per the closeout-reported rule", () => {
    const dataset = bareDataset();
    dataset.hookEvents.push(
      hookEvent({
        eventName: "SessionStart",
        metadata: { skillHints: [hint("serai-delegation"), hint("serai-codex-fleet")] }
      }),
      hookEvent({ metadata: { loadedSkillNames: ["Serai Delegation"] } }),
      hookEvent({ eventName: "Stop" })
    );
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(readout.funnel.status).toBe("scored");
    expect(readout.funnel.total).toMatchObject({ offered: 2, loaded: 1, ignored: 1, undecided: 0, acceptanceRate: 0.5 });
    expect(readout.funnel.byActorSurface).toHaveLength(1);
    expect(readout.funnel.byActorSurface[0]).toMatchObject({ actorId: ACTOR, surface: "claude-code", offered: 2, loaded: 1 });
  });

  it("keeps an un-loaded offer undecided while the session has no closeout", () => {
    const dataset = bareDataset();
    dataset.hookEvents.push(
      hookEvent({ eventName: "SessionStart", metadata: { skillHints: [hint("serai-codex-fleet")] } }),
      hookEvent({ metadata: { loadedSkillNames: [] } })
    );
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(readout.funnel.total).toMatchObject({ offered: 1, loaded: 0, ignored: 0, undecided: 1 });
  });

  it("dedupes re-offers by suggestionKey within a session but counts them across sessions", () => {
    const dataset = bareDataset();
    dataset.hookEvents.push(
      hookEvent({ eventName: "SessionStart", metadata: { skillHints: [hint("serai-delegation", "same-key")] } }),
      hookEvent({ eventName: "UserPromptSubmit", metadata: { skillHints: [hint("serai-delegation", "same-key")] } }),
      hookEvent({ sessionId: "sess-adopt-2", eventName: "SessionStart", metadata: { skillHints: [hint("serai-delegation", "same-key")] } })
    );
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(readout.funnel.total.offered).toBe(2);
  });

  it("applies the rolling window: aged offers drop out at 14d and return with a wider windowDays", () => {
    const dataset = bareDataset();
    dataset.hookEvents.push(
      hookEvent({ eventName: "SessionStart", createdAt: OUT_OF_WINDOW, metadata: { skillHints: [hint("serai-delegation")] } })
    );
    const defaultWindow = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(defaultWindow.funnel.total.offered).toBe(0);
    expect(Date.parse(defaultWindow.windowStart)).toBe(Date.parse(NOW) - 14 * 24 * 60 * 60 * 1000);
    const widerWindow = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT }, { windowDays: 60 });
    expect(widerWindow.funnel.total.offered).toBe(1);
  });
});

describe("outcome coverage", () => {
  function coverageDataset(): HubDataset {
    const dataset = bareDataset();
    dataset.skillUsage.push(usageRecord({ skillId: "skill_serai-delegation", name: "serai-delegation" }));
    dataset.hookEvents.push(hookEvent({ metadata: { loadedSkillNames: ["serai-delegation"] } }));
    return dataset;
  }

  it("attributes outcomes to the loading surface via the sessionId join", () => {
    const dataset = coverageDataset();
    dataset.skillOutcomeEvents.push(outcomeEvent());
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(readout.outcomeCoverage.status).toBe("scored");
    expect(readout.outcomeCoverage.bySurface).toEqual([
      { surface: "claude-code", loadedSkillCount: 1, ratedSkillCount: 1, coverageRate: 1 }
    ]);
    expect(readout.outcomeCoverage.total).toMatchObject({ loadedSkillCount: 1, ratedSkillCount: 1, coverageRate: 1 });
    expect(readout.outcomeCoverage.outcomeMix).toEqual({ helped: 1, neutral: 0, misled: 0, stale: 0 });
    expect(readout.outcomeCoverage.unattributedOutcomeEvents).toBe(0);
  });

  it("buckets sessionless outcome events as unattributed instead of crediting a surface", () => {
    const dataset = coverageDataset();
    dataset.skillOutcomeEvents.push(outcomeEvent({ sessionId: undefined }));
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(readout.outcomeCoverage.bySurface[0]).toMatchObject({ ratedSkillCount: 0, coverageRate: 0 });
    expect(readout.outcomeCoverage.unattributedOutcomeEvents).toBe(1);
    expect(readout.outcomeCoverage.outcomeMix.helped).toBe(1);
  });

  it("counts loads that resolve to no known skill instead of dropping them", () => {
    const dataset = bareDataset();
    dataset.hookEvents.push(hookEvent({ metadata: { loadedSkillNames: ["mystery-skill"] } }));
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(readout.outcomeCoverage.unresolvedLoadedSlugs).toBe(1);
    expect(readout.outcomeCoverage.status).toBe("insufficient-data");
  });
});

describe("closeout compliance", () => {
  it("splits compliance into session-exact outcomes and no-skill closeouts", () => {
    const dataset = bareDataset();
    // Session A: loads + Stop + a same-session outcome event → compliant via outcome.
    dataset.hookEvents.push(
      hookEvent({ metadata: { loadedSkillNames: ["serai-delegation"] } }),
      hookEvent({ eventName: "Stop" })
    );
    dataset.skillOutcomeEvents.push(outcomeEvent());
    // Session B (other actor): loads + Stop + an explicit no-skill receipt → compliant via no_skill.
    dataset.hookEvents.push(
      hookEvent({ actorId: "agent_claude", sessionId: "sess-adopt-b", metadata: { loadedSkillNames: ["serai-codex-fleet"] } }),
      hookEvent({ actorId: "agent_claude", sessionId: "sess-adopt-b", eventName: "Stop" })
    );
    dataset.receipts.push(createReceipt({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: "agent_claude",
      sessionId: "sess-adopt-b",
      toolName: "hub_evaluate_skill_forge",
      riskLevel: "read",
      status: "executed",
      input: { command: "skill-forge" },
      metadata: { noSkillReason: "one-off investigation" }
    }));
    // Session C: loads + Stop, nothing rated, no closeout → non-compliant.
    dataset.hookEvents.push(
      hookEvent({ actorId: "agent_hermes", sessionId: "sess-adopt-c", metadata: { loadedSkillNames: ["serai-delegation"] } }),
      hookEvent({ actorId: "agent_hermes", sessionId: "sess-adopt-c", eventName: "Stop" })
    );

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(readout.closeoutCompliance).toMatchObject({
      status: "scored",
      eligibleSessions: 3,
      compliantSessions: 2,
      compliantViaOutcome: 1,
      compliantViaNoSkill: 1,
      sessionlessEligible: 0,
      sessionlessNoSkillCloseouts: 0,
      attribution: { outcome: "session-exact", noSkill: "session-exact" }
    });
    expect(readout.closeoutCompliance.complianceRate).toBeCloseTo(2 / 3, 4);
  });

  it("does not let one actor's no-skill closeout clear another session", () => {
    const dataset = bareDataset();
    dataset.hookEvents.push(
      hookEvent({ sessionId: "sess-adopt-a", metadata: { loadedSkillNames: ["serai-delegation"] } }),
      hookEvent({ sessionId: "sess-adopt-a", eventName: "Stop" }),
      hookEvent({ sessionId: "sess-adopt-b", metadata: { loadedSkillNames: ["serai-codex-fleet"] } }),
      hookEvent({ sessionId: "sess-adopt-b", eventName: "Stop" }),
      // Even an accidentally reused session id cannot cross the actor boundary.
      hookEvent({ actorId: "agent_claude", sessionId: "sess-adopt-b", metadata: { loadedSkillNames: ["serai-delegation"] } }),
      hookEvent({ actorId: "agent_claude", sessionId: "sess-adopt-b", eventName: "Stop" })
    );
    dataset.receipts.push(createReceipt({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: "sess-adopt-b",
      toolName: "hub_evaluate_skill_forge",
      riskLevel: "read",
      status: "executed",
      input: { command: "skill-forge" },
      metadata: { noSkillReason: "session B was a one-off" }
    }));

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(readout.closeoutCompliance).toMatchObject({
      eligibleSessions: 3,
      compliantSessions: 1,
      compliantViaNoSkill: 1,
      sessionlessNoSkillCloseouts: 0,
      attribution: { outcome: "session-exact", noSkill: "session-exact" }
    });
  });

  it("quarantines legacy sessionless no-skill receipts instead of guessing an actor session", () => {
    const dataset = bareDataset();
    dataset.hookEvents.push(
      hookEvent({ metadata: { loadedSkillNames: ["serai-delegation"] } }),
      hookEvent({ eventName: "Stop" })
    );
    dataset.receipts.push(createReceipt({
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      toolName: "hub_evaluate_skill_forge",
      riskLevel: "read",
      status: "executed",
      input: { command: "skill-forge" },
      metadata: { noSkillReason: "legacy sessionless closeout" }
    }));

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(readout.closeoutCompliance).toMatchObject({
      eligibleSessions: 1,
      compliantSessions: 0,
      compliantViaNoSkill: 0,
      sessionlessNoSkillCloseouts: 1
    });
    expect(readout.missingSignals).toContainEqual(expect.objectContaining({
      section: "closeoutCompliance",
      signal: "hub_evaluate_skill_forge receipt.session_id"
    }));
  });

  it("no longer joins a sessionless load and a sessionless Stop into one eligible session", () => {
    const dataset = bareDataset();
    dataset.hookEvents.push(
      hookEvent({ sessionId: undefined, metadata: { loadedSkillNames: ["serai-delegation"] } }),
      hookEvent({ sessionId: undefined, eventName: "Stop" })
    );
    // With no durable session identity, none of these rows may be causally joined. Neither row is
    // even a closeout CANDIDATE on its own (one has loads but no Stop, the other a Stop but no
    // loads), so this pins the absence of the old synthetic join — not the quarantine, which the
    // next case covers with a single row that IS a candidate.
    dataset.skillOutcomeEvents.push(outcomeEvent({ sessionId: undefined }));
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(readout.closeoutCompliance).toMatchObject({
      status: "insufficient-data",
      eligibleSessions: 0,
      compliantSessions: 0,
      sessionlessEligible: 0
    });
    expect(readout.lifecycleCoverage.sessionless).toMatchObject({ loadEvents: 1, ratingEvents: 1 });
  });

  it("quarantines sessionless Stop events that report loads instead of scoring them non-compliant", () => {
    const dataset = bareDataset();
    // The shape Claude Code's Stop hook actually emits: one event carrying BOTH the closeout and
    // the loaded skills. Per-row session identity turns each into its own session, so admitting
    // them drove complianceRate toward 0 in proportion to how much sessionless evidence existed.
    for (let index = 0; index < 3; index += 1) {
      dataset.hookEvents.push(hookEvent({
        sessionId: undefined,
        eventName: "Stop",
        metadata: { loadedSkillNames: ["serai-delegation"] }
      }));
    }

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    expect(readout.closeoutCompliance).toMatchObject({
      status: "insufficient-data",
      eligibleSessions: 0,
      compliantSessions: 0,
      complianceRate: null,
      sessionlessEligible: 3
    });
    expect(readout.missingSignals.find((signal) => signal.section === "closeoutCompliance")?.reason)
      .toContain("carried no sessionId");
  });

  it("scores compliance only over session-scoped closeouts when both kinds are present", () => {
    const dataset = bareDataset();
    // One real session: loads + Stop + a same-session outcome → compliant.
    dataset.hookEvents.push(
      hookEvent({ metadata: { loadedSkillNames: ["serai-delegation"] } }),
      hookEvent({ eventName: "Stop" }),
      hookEvent({ sessionId: undefined, eventName: "Stop", metadata: { loadedSkillNames: ["serai-delegation"] } })
    );
    dataset.skillOutcomeEvents.push(outcomeEvent());

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    // The sessionless row cannot dilute a denominator it can never clear.
    expect(readout.closeoutCompliance).toMatchObject({
      status: "scored",
      eligibleSessions: 1,
      compliantSessions: 1,
      complianceRate: 1,
      sessionlessEligible: 1
    });
  });
});

describe("forge activity — update vs create", () => {
  it("counts updates from evidence actions and creates from non-update candidates, no double count", () => {
    const dataset = bareDataset();
    dataset.skills.push(
      candidate({ evidence: { skillForge: { action: "update-existing-skill" } } }),
      candidate({ evidence: { skillForge: { action: "create-umbrella-skill" } } }),
      candidate() // plain new candidate, no evidence action
    );
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(readout.forgeActivity.status).toBe("scored");
    expect(readout.forgeActivity.basis).toBe("candidate-evidence");
    expect(readout.forgeActivity.actionBreakdown["update-existing-skill"]).toBe(1);
    expect(readout.forgeActivity.actionBreakdown["create-umbrella-skill"]).toBe(1);
    expect(readout.forgeActivity.updateActions).toBe(1);
    expect(readout.forgeActivity.createActions).toBe(2);
    expect(readout.forgeActivity.updateVsCreateRatio).toBeCloseTo(1 / 3, 4);
  });

  it("keeps record-no-skill out of the ratio and ignores out-of-window candidates", () => {
    const dataset = bareDataset();
    dataset.skills.push(
      candidate({ evidence: { skillForge: { action: "record-no-skill" } } }),
      candidate({ createdAt: OUT_OF_WINDOW, evidence: { skillForge: { action: "update-existing-skill" } } })
    );
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(readout.forgeActivity.recordNoSkillCount).toBe(1);
    expect(readout.forgeActivity.updateActions).toBe(0);
    expect(readout.forgeActivity.newCandidateCount).toBe(0);
    expect(readout.forgeActivity.createActions).toBe(0);
    expect(readout.forgeActivity.updateVsCreateRatio).toBeNull();
  });
});

describe("leaderboards", () => {
  it("ranks most-ignored by windowed ignore rate with the min-offers guard", () => {
    const dataset = bareDataset();
    // serai-codex-fleet: offered in 2 sessions, never loaded → ignoreRate 1.
    // serai-delegation: offered in 2 sessions, loaded in one → ignoreRate 0.5.
    // one-shot: offered once → below the min-offers guard, excluded.
    for (const [session, loads] of [["s1", ["serai-delegation"]], ["s2", []]] as const) {
      dataset.hookEvents.push(
        hookEvent({
          sessionId: session,
          eventName: "SessionStart",
          metadata: { skillHints: [hint("serai-codex-fleet"), hint("serai-delegation"), ...(session === "s1" ? [hint("one-shot")] : [])] }
        }),
        hookEvent({ sessionId: session, metadata: { loadedSkillNames: [...loads] } }),
        hookEvent({ sessionId: session, eventName: "Stop" })
      );
    }
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(readout.leaderboards.mostIgnored.map((entry) => [entry.slug, entry.ignoreRate])).toEqual([
      ["serai-codex-fleet", 1],
      ["serai-delegation", 0.5]
    ]);
    expect(readout.leaderboards.mostIgnored[0]).toMatchObject({ offered: 2, loaded: 0 });
  });

  it("keeps undecided offers out of the most-ignored numerator", () => {
    const dataset = bareDataset();
    dataset.hookEvents.push(
      hookEvent({
        sessionId: "resolved-loaded",
        eventName: "SessionStart",
        metadata: { skillHints: [hint("serai-delegation")] }
      }),
      hookEvent({ sessionId: "resolved-loaded", metadata: { loadedSkillNames: ["serai-delegation"] } }),
      hookEvent({ sessionId: "resolved-loaded", eventName: "Stop" }),
      hookEvent({
        sessionId: "resolved-ignored",
        eventName: "SessionStart",
        metadata: { skillHints: [hint("serai-delegation")] }
      }),
      hookEvent({ sessionId: "resolved-ignored", metadata: { loadedSkillNames: [] } }),
      hookEvent({ sessionId: "resolved-ignored", eventName: "Stop" }),
      hookEvent({
        sessionId: "still-open",
        eventName: "SessionStart",
        metadata: { skillHints: [hint("serai-delegation")] }
      })
    );

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    expect(readout.funnel.total).toMatchObject({ offered: 3, loaded: 1, ignored: 1, undecided: 1 });
    expect(readout.leaderboards.mostIgnored).toHaveLength(1);
    expect(readout.leaderboards.mostIgnored[0]).toMatchObject({
      offered: 3,
      loaded: 1,
      ignored: 1,
      undecided: 1,
      ignoreRate: 0.3333
    });
  });

  it("does not rank a skill whose only non-loads are unresolved", () => {
    const dataset = bareDataset();
    for (const sessionId of ["open-a", "open-b"]) {
      dataset.hookEvents.push(hookEvent({
        sessionId,
        eventName: "SessionStart",
        metadata: { skillHints: [hint("serai-codex-fleet")] }
      }));
    }

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    expect(readout.funnel.total).toMatchObject({ offered: 2, loaded: 0, ignored: 0, undecided: 2 });
    expect(readout.leaderboards.mostIgnored).toEqual([]);
  });

  it("ranks best-helped by effectiveness among outcome-bearing, window-active skills only", () => {
    const dataset = bareDataset();
    dataset.skillUsage.push(
      usageRecord({ skillId: "skill_strong", name: "Strong Skill", outcomes: { helped: 6, neutral: 0, misled: 0, stale: 0 }, lastOutcomeAt: IN_WINDOW }),
      usageRecord({ skillId: "skill_weak", name: "Weak Skill", outcomes: { helped: 0, neutral: 0, misled: 4, stale: 0 }, lastOutcomeAt: IN_WINDOW }),
      usageRecord({ skillId: "skill_dusty", name: "Dusty Skill", outcomes: { helped: 9, neutral: 0, misled: 0, stale: 0 }, lastOutcomeAt: OUT_OF_WINDOW, lastUsedAt: OUT_OF_WINDOW }),
      usageRecord({ skillId: "skill_unrated", name: "Unrated Skill", lastUsedAt: IN_WINDOW })
    );
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    const names = readout.leaderboards.bestHelped.map((entry) => entry.name);
    expect(names).toEqual(["Strong Skill", "Weak Skill"]);
    const [strong, weak] = readout.leaderboards.bestHelped;
    if (!strong || !weak) throw new Error("expected two best-helped leaderboard entries");
    expect(strong.effectivenessScore).toBeGreaterThan(weak.effectivenessScore);
  });

  it("honors topN", () => {
    const dataset = bareDataset();
    for (let index = 0; index < 4; index += 1) {
      dataset.skillUsage.push(
        usageRecord({ skillId: `skill_top_${index}`, name: `Top ${index}`, outcomes: { helped: index + 1, neutral: 0, misled: 0, stale: 0 }, lastOutcomeAt: IN_WINDOW })
      );
    }
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT }, { topN: 2 });
    expect(readout.leaderboards.bestHelped).toHaveLength(2);
  });
});

describe("window coverage / truncation honesty", () => {
  it("mirrors the refresh windows as static constants without importing supabase config", () => {
    // The snapshot caps are REPORTED to the operator and are also read by the web DAO, so they
    // must be compile-time literals — reading process.env inside the projection would make the
    // same rows report different caps on different hosts and let the two surfaces diverge. This
    // pins the mirror that the dropped import used to enforce.
    expect(SKILL_ADOPTION_SNAPSHOT_EVENT_CAP).toBe(REFRESH_EVENT_WINDOW);
    expect(SKILL_ADOPTION_SNAPSHOT_ATTRIBUTION_CAP).toBe(REFRESH_ROW_WINDOW);
  });

  // REWRITTEN 2026-09-12 (autoskill-0912 W0-3, review MAJOR-1). This used to assert the opposite:
  // that the dataset wrapper keeps reporting the static 2000/1000 under a refresh-window override.
  // That is not determinism, it is a wrong number — on a host with SERAI_REFRESH_EVENT_WINDOW=500
  // the snapshot really does stop at 500 rows, `considered (500) >= cap (2000)` is false, the
  // feeder reports UNTRUNCATED, no caveat fires and the readout reprints the full-width headline.
  // The invariant that actually matters is kept and asserted below: the PROJECTION is deterministic
  // given its inputs (it never reads process.env); the FEEDER reports the ceiling it really used.
  it("reports the resolved hydration window as the cap, so a narrowed window cannot read untruncated", () => {
    const dataset = bareDataset();
    const baseline = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(baseline.windowCoverage.hookEvents.cap).toBe(SKILL_ADOPTION_SNAPSHOT_EVENT_CAP);
    expect(baseline.windowCoverage.skillAttributionEvents.cap).toBe(SKILL_ADOPTION_SNAPSHOT_ATTRIBUTION_CAP);

    vi.stubEnv("SERAI_REFRESH_EVENT_WINDOW", "7");
    vi.stubEnv("SERAI_REFRESH_ROW_WINDOW", "5");
    try {
      // The env accessors genuinely change (proving the override reaches this process) …
      expect(refreshEventWindow()).toBe(7);
      expect(refreshRowWindow()).toBe(5);
      // … and the dataset feeder follows them, per family: event window for hook_events,
      // skill_outcome_events and tool_call_receipts; row window for skill_attribution_events.
      const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
      expect(readout.windowCoverage.hookEvents.cap).toBe(7);
      expect(readout.windowCoverage.skillOutcomeEvents.cap).toBe(7);
      expect(readout.windowCoverage.receipts.cap).toBe(7);
      expect(readout.windowCoverage.skillAttributionEvents.cap).toBe(5);

      // The projection proper is still env-free: same inputs, same caps, override or not.
      const injected = computeSkillAdoption(
        {
          hookEvents: [],
          usageRecords: [],
          outcomeEvents: [],
          candidates: [],
          forgeActions: [],
          noSkillCloseouts: [],
          source: "dao",
          forgeBasis: "forge-review-log",
          caps: { hookEvents: 111, skillOutcomeEvents: 222, skillAttributionEvents: 333, receipts: 444 }
        },
        { workspaceId: WS, projectId: PROJECT }
      );
      expect(injected.windowCoverage.hookEvents.cap).toBe(111);
      expect(injected.windowCoverage.skillOutcomeEvents.cap).toBe(222);
      expect(injected.windowCoverage.skillAttributionEvents.cap).toBe(333);
      expect(injected.windowCoverage.receipts.cap).toBe(444);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("caps the ledger feeder with the ROW window when a caller omits it, not the event window", () => {
    const readout = computeSkillAdoption(
      {
        hookEvents: [],
        usageRecords: [],
        outcomeEvents: [],
        candidates: [],
        forgeActions: [],
        noSkillCloseouts: [],
        source: "dao",
        forgeBasis: "forge-review-log",
        caps: { hookEvents: 2000, skillOutcomeEvents: 2000, receipts: 2000 }
      },
      { workspaceId: WS, projectId: PROJECT }
    );
    expect(readout.windowCoverage.skillAttributionEvents.cap).toBe(SKILL_ADOPTION_SNAPSHOT_ATTRIBUTION_CAP);
    expect(readout.windowCoverage.skillAttributionEvents.cap).not.toBe(SKILL_ADOPTION_SNAPSHOT_EVENT_CAP);
  });

  it("reports the actual attribution hydration row cap instead of the larger event cap", () => {
    const dataset = bareDataset();
    const seed = createSkillAttributionEvent({
      workspaceId: WS,
      projectId: PROJECT,
      skillId: "skill_cap_probe",
      eventKind: "offer",
      evidenceClass: "hook_observed_load",
      sourceKind: "context_frame",
      polarity: "neutral",
      sessionId: SESSION,
      occurredAt: IN_WINDOW,
      metadata: { name: "Cap Probe", slug: "cap-probe", suggestionKey: "cap-probe" }
    });
    dataset.skillAttributionEvents = Array.from(
      { length: SKILL_ADOPTION_SNAPSHOT_ATTRIBUTION_CAP },
      (_, index) => ({ ...seed, id: `attribution_cap_${index}` })
    );

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    expect(readout.windowCoverage.skillAttributionEvents).toMatchObject({
      considered: SKILL_ADOPTION_SNAPSHOT_ATTRIBUTION_CAP,
      cap: SKILL_ADOPTION_SNAPSHOT_ATTRIBUTION_CAP,
      truncated: true
    });
    expect(readout.windowCoverage.note).toContain(`skill_attribution_events hit the ${SKILL_ADOPTION_SNAPSHOT_ATTRIBUTION_CAP}-row cap`);
  });

  it("marks a family truncated when the fed rows hit the feeder cap and explains the shortened window", () => {
    const events: AdoptionHookEventRow[] = [
      hookEvent({ createdAt: "2026-07-01T00:00:00.000Z", metadata: { skillHints: [hint("serai-delegation")] }, eventName: "SessionStart" }),
      hookEvent({ createdAt: "2026-07-02T00:00:00.000Z" })
    ];
    const readout = computeSkillAdoption(
      {
        hookEvents: events,
        usageRecords: [],
        outcomeEvents: [],
        candidates: [],
        forgeActions: [],
        noSkillCloseouts: [],
        source: "dao",
        forgeBasis: "forge-review-log",
        caps: { hookEvents: events.length, skillOutcomeEvents: 2000, receipts: 2000 }
      },
      { workspaceId: WS, projectId: PROJECT }
    );
    expect(readout.windowCoverage.truncated).toBe(true);
    expect(readout.windowCoverage.hookEvents).toMatchObject({
      considered: 2,
      cap: 2,
      truncated: true,
      oldestConsideredAt: "2026-07-01T00:00:00.000Z"
    });
    expect(readout.windowCoverage.note).toContain("hook_events hit the 2-row cap");
    expect(readout.windowCoverage.source).toBe("dao");
    expect(readout.windowCoverage.forgeBasis).toBe("forge-review-log");
  });

  it("stays untruncated below the caps and stamps the snapshot source on the dataset wrapper", () => {
    const dataset = bareDataset();
    dataset.hookEvents.push(hookEvent());
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(readout.windowCoverage.truncated).toBe(false);
    expect(readout.windowCoverage.source).toBe("store-snapshot");
    expect(readout.windowCoverage.forgeBasis).toBe("candidate-evidence");
    expect(readout.windowCoverage.hookEvents.cap).toBe(2000);
    expect(readout.windowCoverage.note).toBeUndefined();
  });
});

describe("receipt-linked application checkpoints", () => {
  it("requires a prior same-actor/session load and exposes the strongest work-linked metric", () => {
    const dataset = createDemoDataset();
    dataset.skillAttributionEvents = [];
    dataset.receipts = [];
    dataset.hookEvents = [];
    dataset.skillOutcomeEvents = [];
    const skill = dataset.skills.find((candidate) => candidate.id === "skill_serai_agent_bootstrap")!;
    const sessionId = "session_receipt_linked_application";
    const loadEvent = createSkillLoadAttributionEvent({
      skill,
      sourceKind: "hub_use_skill",
      actorId: ACTOR,
      sessionId,
      occurredAt: "2026-08-06T10:00:00.000Z"
    });
    dataset.skillAttributionEvents.push(loadEvent);
    vi.setSystemTime(new Date("2026-08-06T10:01:00.000Z"));
    const workReceipt = createReceipt({
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      actorId: ACTOR,
      sessionId,
      toolName: "exec_command",
      riskLevel: "write",
      status: "executed",
      input: { cmd: "pnpm test" }
    });
    dataset.receipts.push(workReceipt);

    const checkpoint = createReceiptLinkedSkillApplicationCheckpoint({
      dataset,
      skill,
      actorId: ACTOR,
      sessionId,
      receiptId: workReceipt.id,
      intent: "apply bootstrap test discipline"
    });
    dataset.skillAttributionEvents.push(checkpoint.applicationEvent);

    expect(checkpoint.applicationEvent).toMatchObject({
      eventKind: "application",
      evidenceClass: "self_report",
      sourceKind: "tool_receipt",
      sessionId,
      receiptIds: [workReceipt.id],
      occurredAt: workReceipt.startedAt,
      metadata: {
        actorId: ACTOR,
        evidenceModel: SKILL_APPLICATION_CHECKPOINT_MODEL_V1,
        checkpointKind: "receipt-linked",
        causalClaim: "actor-attested",
        loadEventId: loadEvent.id,
        workReceiptId: workReceipt.id
      }
    });
    expect(createReceiptLinkedSkillApplicationCheckpoint({
      dataset,
      skill,
      actorId: ACTOR,
      sessionId,
      receiptId: workReceipt.id,
      intent: "apply bootstrap test discipline"
    }).applicationEvent.id).toBe(checkpoint.applicationEvent.id);
    expect(computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT }).lifecycleCoverage)
      .toMatchObject({
        loadedCheckpoints: 1,
        appliedAfterLoadCheckpoints: 1,
        receiptLinkedAppliedCheckpoints: 1
      });
  });

  it("rejects a work receipt from another session", () => {
    const dataset = createDemoDataset();
    const skill = dataset.skills.find((candidate) => candidate.id === "skill_serai_agent_bootstrap")!;
    dataset.skillAttributionEvents = [];
    dataset.receipts = [createReceipt({
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      actorId: ACTOR,
      sessionId: "session_other",
      toolName: "exec_command",
      riskLevel: "read",
      status: "executed",
      input: {}
    })];

    expect(() => createReceiptLinkedSkillApplicationCheckpoint({
      dataset,
      skill,
      actorId: ACTOR,
      sessionId: "session_expected",
      receiptId: dataset.receipts[0]!.id
    })).toThrow(/not bound to session/);
  });

  it("does not count a label-only checkpoint after its cited receipt stops satisfying the contract", () => {
    const dataset = createDemoDataset();
    dataset.skillAttributionEvents = [];
    dataset.receipts = [];
    dataset.hookEvents = [];
    dataset.skillOutcomeEvents = [];
    const skill = dataset.skills.find((candidate) => candidate.id === "skill_serai_agent_bootstrap")!;
    const sessionId = "session_receipt_revalidation";
    dataset.skillAttributionEvents.push(createSkillLoadAttributionEvent({
      skill,
      sourceKind: "hub_use_skill",
      actorId: ACTOR,
      sessionId,
      occurredAt: "2026-08-06T10:00:00.000Z"
    }));
    vi.setSystemTime(new Date("2026-08-06T10:01:00.000Z"));
    const receipt = createReceipt({
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      actorId: ACTOR,
      sessionId,
      toolName: "exec_command",
      riskLevel: "write",
      status: "executed",
      input: { cmd: "pnpm test" }
    });
    dataset.receipts.push(receipt);
    dataset.skillAttributionEvents.push(createReceiptLinkedSkillApplicationCheckpoint({
      dataset,
      skill,
      actorId: ACTOR,
      sessionId,
      receiptId: receipt.id
    }).applicationEvent);

    receipt.status = "failed";
    expect(computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT }).lifecycleCoverage)
      .toMatchObject({ appliedCheckpoints: 1, receiptLinkedAppliedCheckpoints: 0 });
  });
});

// SKR-5 — bench-fixture quarantine. The `hub bench-l2` golden corpus seeds `bench-*` skills into a
// REAL workspace and every battery load mints a real usage row, so on 2026-09-05 46.5% of
// skill_candidates, 51.9% of all skill loads and 12 of the 15 most-loaded "skills" were synthetic
// (reports/skill-system-review-0905/lanes/L4-live-flywheel-numbers.md §1–2, finding F). The adoption
// readout must describe REAL adoption by default, with an explicit opt-in for bench tooling.
describe("computeSkillAdoption — bench-fixture quarantine (SKR-5)", () => {
  const REAL_SKILLS = [
    { id: "skill_real_memory", name: "serai-memory" },
    { id: "skill_real_gptpro", name: "gptpro" },
    { id: "skill_real_exa", name: "exa-research" }
  ] as const;
  // Three fixtures covering all three discriminator paths: legacy prefix only (rows minted before
  // the seeder stamp existed), prefix + stamp (what the seeder writes today), and stamp only (a
  // fixture whose name never carried the namespace).
  const BENCH_SKILLS = [
    { id: "skill_bench_nightly", name: "bench-release-nightly", metadata: undefined },
    { id: "skill_bench_docs", name: "bench-build-docs", metadata: { bench: true, source: "bench" } },
    { id: "skill_bench_ritual", name: "l2-seeded-ritual", metadata: { bench: true } }
  ] as const;
  const ALL_SKILLS = [...REAL_SKILLS, ...BENCH_SKILLS];

  function skillCandidates(): SkillCandidate[] {
    return ALL_SKILLS.map((skill) =>
      candidate({
        id: skill.id,
        name: skill.name,
        metadata: "metadata" in skill ? skill.metadata : undefined,
        createdAt: IN_WINDOW,
        updatedAt: IN_WINDOW
      })
    );
  }

  function skillUsage(): SkillUsageRecord[] {
    return ALL_SKILLS.map((skill) =>
      usageRecord({
        id: `usage_${skill.id}`,
        skillId: skill.id,
        name: skill.name,
        metadata: "metadata" in skill ? skill.metadata : undefined,
        useCount: 4,
        outcomes: { helped: 2, neutral: 0, misled: 0, stale: 0 },
        lastOutcomeAt: IN_WINDOW,
        lastUsedAt: IN_WINDOW
      })
    );
  }

  function adoptionInput(overrides: Partial<Parameters<typeof computeSkillAdoption>[0]> = {}) {
    return {
      hookEvents: [] as AdoptionHookEventRow[],
      skillAttributionEvents: [],
      applicationReceipts: [],
      usageRecords: skillUsage(),
      outcomeEvents: [],
      candidates: skillCandidates(),
      forgeActions: [],
      noSkillCloseouts: [],
      source: "dao" as const,
      forgeBasis: "forge-review-log" as const,
      caps: {
        hookEvents: SKILL_ADOPTION_SNAPSHOT_EVENT_CAP,
        skillAttributionEvents: SKILL_ADOPTION_SNAPSHOT_ATTRIBUTION_CAP,
        skillOutcomeEvents: SKILL_ADOPTION_SNAPSHOT_EVENT_CAP,
        receipts: SKILL_ADOPTION_SNAPSHOT_EVENT_CAP
      },
      ...overrides
    };
  }

  const SCOPE = { workspaceId: WS, projectId: PROJECT };

  it("counts only real skills on the create side of forge activity", () => {
    const readout = computeSkillAdoption(adoptionInput(), SCOPE, { topN: 10 });
    expect(readout.forgeActivity.newCandidateCount).toBe(REAL_SKILLS.length);
    expect(readout.forgeActivity.createActions).toBe(REAL_SKILLS.length);
  });

  it("counts every skill on the create side when bench tooling opts in", () => {
    const readout = computeSkillAdoption(adoptionInput(), SCOPE, { topN: 10, includeBench: true });
    expect(readout.forgeActivity.newCandidateCount).toBe(ALL_SKILLS.length);
  });

  it("keeps bench fixtures off the bestHelped leaderboard by default", () => {
    const readout = computeSkillAdoption(adoptionInput(), SCOPE, { topN: 10 });
    expect(readout.leaderboards.bestHelped.map((entry) => entry.name).sort()).toEqual(
      REAL_SKILLS.map((skill) => skill.name).sort()
    );
  });

  it("quarantines unstamped usage by its legacy bench candidate id without hiding a real namesake", () => {
    const sharedName = "serai-memory";
    const real = candidate({ id: "skill_real_namesake", name: sharedName, createdAt: IN_WINDOW });
    const synthetic = candidate({
      id: "skill_fixture_namesake", name: sharedName, createdAt: IN_WINDOW, evidence: { bench: true }
    });
    const input = adoptionInput({
      candidates: [real, synthetic],
      usageRecords: [real, synthetic].map((skill) => usageRecord({
        id: `usage_${skill.id}`, skillId: skill.id, name: skill.name,
        // The runtime usage row carries no copy of its candidate's bench evidence.
        metadata: undefined,
        outcomes: { helped: 2, neutral: 0, misled: 0, stale: 0 },
        lastOutcomeAt: IN_WINDOW, lastUsedAt: IN_WINDOW
      }))
    });
    const production = computeSkillAdoption(input, SCOPE, { topN: 10 });
    expect(production.leaderboards.bestHelped.map((entry) => entry.skillId)).toEqual([real.id]);
    expect(production.reuseAfterChange.bySkill.map((entry) => entry.skillId)).toEqual([real.id]);
    const withBench = computeSkillAdoption(input, SCOPE, { topN: 10, includeBench: true });
    expect(withBench.leaderboards.bestHelped.map((entry) => entry.skillId).sort())
      .toEqual([real.id, synthetic.id].sort());
    expect(input.usageRecords).toHaveLength(2);
  });

  it("puts bench fixtures back on the bestHelped leaderboard when includeBench is true", () => {
    const readout = computeSkillAdoption(adoptionInput(), SCOPE, { topN: 10, includeBench: true });
    expect(readout.leaderboards.bestHelped).toHaveLength(ALL_SKILLS.length);
    expect(readout.leaderboards.bestHelped.map((entry) => entry.name)).toContain("bench-release-nightly");
  });

  it("excludes bench loads and bench ratings from outcome coverage, and reports them as unresolved", () => {
    const input = adoptionInput({
      hookEvents: [
        hookEvent({
          eventName: "PostToolUse",
          metadata: { loadedSkillNames: ALL_SKILLS.map((skill) => skill.name) }
        })
      ],
      outcomeEvents: ALL_SKILLS.map((skill) => outcomeEvent({ skillId: skill.id, outcome: "helped" }))
    });

    const readout = computeSkillAdoption(input, SCOPE, { topN: 10 });
    expect(readout.outcomeCoverage.total.loadedSkillCount).toBe(REAL_SKILLS.length);
    expect(readout.outcomeCoverage.outcomeMix).toEqual({ helped: REAL_SKILLS.length, neutral: 0, misled: 0, stale: 0 });
    // A bench name no longer resolves to a skill identity, so it lands in the honest
    // unresolved-slug counter instead of silently inflating the loaded-skill count.
    expect(readout.outcomeCoverage.unresolvedLoadedSlugs).toBe(BENCH_SKILLS.length);

    const withBench = computeSkillAdoption(input, SCOPE, { topN: 10, includeBench: true });
    expect(withBench.outcomeCoverage.total.loadedSkillCount).toBe(ALL_SKILLS.length);
    expect(withBench.outcomeCoverage.outcomeMix.helped).toBe(ALL_SKILLS.length);
    expect(withBench.outcomeCoverage.unresolvedLoadedSlugs).toBe(0);
  });

  it("excludes a bench load that arrives through the attribution ledger carrying only a skillId", () => {
    const candidates = skillCandidates();
    const real = candidates.find((item) => item.id === "skill_real_memory");
    const bench = candidates.find((item) => item.id === "skill_bench_docs");
    if (!real || !bench) throw new Error("fixture setup: expected both skills");
    const input = adoptionInput({
      candidates,
      skillAttributionEvents: [
        createSkillLoadAttributionEvent({ skill: real, sourceKind: "hub_use_skill", actorId: ACTOR, sessionId: SESSION, occurredAt: IN_WINDOW }),
        createSkillLoadAttributionEvent({ skill: bench, sourceKind: "hub_use_skill", actorId: ACTOR, sessionId: SESSION, occurredAt: IN_WINDOW })
      ]
    });

    expect(computeSkillAdoption(input, SCOPE, { topN: 10 }).outcomeCoverage.total.loadedSkillCount).toBe(1);
    expect(computeSkillAdoption(input, SCOPE, { topN: 10, includeBench: true }).outcomeCoverage.total.loadedSkillCount).toBe(2);
  });

  it("excludes known bench ledger checkpoints while retaining raw hydration coverage and opt-in", () => {
    const real = candidate({ id: "skill_real_checkpoint", name: "serai-memory", createdAt: IN_WINDOW });
    const synthetic = candidate({
      id: "skill_bench_checkpoint", name: "serai-memory", createdAt: IN_WINDOW, evidence: { bench: true }
    });
    const input = adoptionInput({
      candidates: [real, synthetic], usageRecords: [],
      skillAttributionEvents: [real, synthetic].map((skill) => createSkillLoadAttributionEvent({
        skill, sourceKind: "hub_use_skill", actorId: ACTOR, sessionId: SESSION, occurredAt: IN_WINDOW
      })),
      outcomeEvents: [real, synthetic].map((skill) => outcomeEvent({
        id: `outcome_${skill.id}`, skillId: skill.id, sessionId: SESSION,
        outcome: "helped", recordedAt: IN_WINDOW
      }))
    });
    const production = computeSkillAdoption(input, SCOPE);
    expect(production.lifecycleCoverage.loadedCheckpoints).toBe(1);
    expect(production.lifecycleCoverage.ratedCheckpoints).toBe(1);
    expect(production.outcomeCoverage.total.loadedSkillCount).toBe(1);
    expect(production.windowCoverage.skillAttributionEvents.considered).toBe(2);
    expect(production.windowCoverage.skillOutcomeEvents.considered).toBe(2);
    const withBench = computeSkillAdoption(input, SCOPE, { includeBench: true });
    expect(withBench.lifecycleCoverage.loadedCheckpoints).toBe(2);
    expect(withBench.lifecycleCoverage.ratedCheckpoints).toBe(2);
    expect(withBench.outcomeCoverage.total.loadedSkillCount).toBe(2);
  });

  it("drops bench hints from the mostIgnored leaderboard while keeping real ignored skills", () => {
    const sessionEvents = (sessionId: string): AdoptionHookEventRow[] => [
      hookEvent({
        sessionId,
        eventName: "SessionStart",
        metadata: { skillHints: [hint("gptpro"), hint("bench-release-nightly"), hint("serai-memory")] }
      }),
      hookEvent({ sessionId, eventName: "PostToolUse", metadata: { loadedSkillNames: ["serai-memory"] } }),
      hookEvent({ sessionId, eventName: "Stop" })
    ];
    const input = adoptionInput({ hookEvents: [...sessionEvents("sess-bench-a"), ...sessionEvents("sess-bench-b")] });

    const readout = computeSkillAdoption(input, SCOPE, { topN: 10 });
    expect(readout.leaderboards.mostIgnored.map((entry) => entry.slug)).toEqual(["gptpro"]);

    const withBench = computeSkillAdoption(input, SCOPE, { topN: 10, includeBench: true });
    expect(withBench.leaderboards.mostIgnored.map((entry) => entry.slug).sort()).toEqual([
      "bench-release-nightly",
      "gptpro"
    ]);
  });

  it("leaves an evidence-free workspace unchanged — the quarantine never invents insufficient-data", () => {
    const empty = adoptionInput({ usageRecords: [], candidates: [] });
    const readout = computeSkillAdoption(empty, SCOPE, { topN: 10 });
    expect(readout.forgeActivity.status).toBe("insufficient-data");
    expect(readout.leaderboards.bestHelped).toEqual([]);
    expect(readout.leaderboards.mostIgnored).toEqual([]);
  });

  it("keeps a capitalised human skill name out of the quarantine at the candidate level", () => {
    // `Bench-press-log` is a plausible human skill; the raw-name test is case sensitive so the
    // candidate and usage rows survive. NOTE: once such a name is slugified into a hint slug it
    // becomes `bench-press-log` and the namespace DOES claim it — the `bench-` slug space is
    // reserved, and this pins that boundary so the next reader is not surprised by it.
    const human = candidate({ id: "skill_human_bench", name: "Bench-press-log", createdAt: IN_WINDOW });
    const humanUsage = usageRecord({
      id: "usage_skill_human_bench",
      skillId: "skill_human_bench",
      name: "Bench-press-log",
      useCount: 1,
      outcomes: { helped: 1, neutral: 0, misled: 0, stale: 0 },
      lastOutcomeAt: IN_WINDOW,
      lastUsedAt: IN_WINDOW
    });
    const readout = computeSkillAdoption(
      adoptionInput({ candidates: [...skillCandidates(), human], usageRecords: [...skillUsage(), humanUsage] }),
      SCOPE,
      { topN: 10 }
    );
    expect(readout.forgeActivity.newCandidateCount).toBe(REAL_SKILLS.length + 1);
    expect(readout.leaderboards.bestHelped.map((entry) => entry.name)).toContain("Bench-press-log");
  });
});

// SKR-18 — name-reported loads carry PROVENANCE, not just a slug. Three golden-corpus fixtures
// reuse the exact names of real repo skills (`serai-memory`, `serai-documents`,
// `serai-skill-forge` — see `skill-telemetry-scope.ts`), and the bench battery reports its loads by
// NAME. With a slug-only index those loads landed on the real skill's id: the one attribution the
// SKR-5 quarantine exists to prevent, arriving through the one door it did not watch.
describe("computeSkillAdoption — bench names stop stealing real ids (SKR-18)", () => {
  const SHARED_NAME = "serai-memory";
  const REAL_ID = "skill_real_shared_name";
  const FIXTURE_ID = "skill_bench_shared_name";
  const SCOPE = { workspaceId: WS, projectId: PROJECT };

  /** The real skill and the identically-named fixture, both durable rows in the same workspace. */
  function collidingRows() {
    return {
      candidates: [
        candidate({ id: REAL_ID, name: SHARED_NAME, createdAt: IN_WINDOW, updatedAt: IN_WINDOW }),
        candidate({
          id: FIXTURE_ID,
          name: SHARED_NAME,
          createdAt: IN_WINDOW,
          updatedAt: IN_WINDOW,
          metadata: { bench: true, source: "bench" },
          evidence: { bench: true }
        })
      ],
      usageRecords: [
        usageRecord({ id: `usage_${REAL_ID}`, skillId: REAL_ID, name: SHARED_NAME }),
        usageRecord({
          id: `usage_${FIXTURE_ID}`,
          skillId: FIXTURE_ID,
          name: SHARED_NAME,
          metadata: { bench: true, source: "bench" }
        })
      ]
    };
  }

  function inputWith(hookEvents: AdoptionHookEventRow[], overrides: Record<string, unknown> = {}) {
    return {
      hookEvents,
      skillAttributionEvents: [],
      applicationReceipts: [],
      outcomeEvents: [],
      forgeActions: [],
      noSkillCloseouts: [],
      source: "dao" as const,
      forgeBasis: "forge-review-log" as const,
      caps: {
        hookEvents: SKILL_ADOPTION_SNAPSHOT_EVENT_CAP,
        skillAttributionEvents: SKILL_ADOPTION_SNAPSHOT_ATTRIBUTION_CAP,
        skillOutcomeEvents: SKILL_ADOPTION_SNAPSHOT_EVENT_CAP,
        receipts: SKILL_ADOPTION_SNAPSHOT_EVENT_CAP
      },
      ...collidingRows(),
      ...overrides
    };
  }

  /** A `SkillLoadSource` row as the battery emits it: name + slug + the seeder's stamp. */
  function loadSource(stamped: boolean) {
    return {
      name: SHARED_NAME,
      slug: SHARED_NAME,
      sourceKind: "native_skill_tool",
      ...(stamped ? { metadata: { bench: true, source: "bench" } } : {})
    };
  }

  const loadEvent = (sources: unknown[]) =>
    hookEvent({ eventName: "PostToolUse", metadata: { loadedSkillSources: sources } });

  it("does not credit the real skill when a stamped bench row reports the load by name", () => {
    const readout = computeSkillAdoption(inputWith([loadEvent([loadSource(true)])]), SCOPE, { topN: 10 });

    // Nothing was loaded: the fixture is quarantined and the real skill was never named by a
    // production reporter. The slug is reported as unresolved instead of silently credited.
    expect(readout.outcomeCoverage.total.loadedSkillCount).toBe(0);
    expect(readout.outcomeCoverage.unresolvedLoadedSlugs).toBe(1);
  });

  it("still resolves a genuine name-reported load of the same skill", () => {
    const readout = computeSkillAdoption(inputWith([loadEvent([loadSource(false)])]), SCOPE, { topN: 10 });

    expect(readout.outcomeCoverage.total.loadedSkillCount).toBe(1);
    expect(readout.outcomeCoverage.unresolvedLoadedSlugs).toBe(0);
  });

  it("lets the production report win when one event carries both provenances for the slug", () => {
    // Ambiguity resolves toward the claim that can be verified against a production row, and the
    // slug is counted exactly once.
    const readout = computeSkillAdoption(
      inputWith([loadEvent([loadSource(true), loadSource(false)])]),
      SCOPE,
      { topN: 10 }
    );

    expect(readout.outcomeCoverage.total.loadedSkillCount).toBe(1);
    expect(readout.outcomeCoverage.unresolvedLoadedSlugs).toBe(0);
  });

  it("resolves the stamped report to the FIXTURE's own id under the bench opt-in", () => {
    const readout = computeSkillAdoption(
      inputWith([loadEvent([loadSource(true)])]),
      SCOPE,
      { topN: 10, includeBench: true }
    );

    // Both rows exist, but only one load was reported — the fixture's. It must not double-count.
    expect(readout.outcomeCoverage.total.loadedSkillCount).toBe(1);
    expect(readout.outcomeCoverage.unresolvedLoadedSlugs).toBe(0);
  });

  it("keeps a bare `bench-` prefixed name off the real skill it would otherwise resolve to", () => {
    // The legacy discriminator: a bare string in `loadedSkillNames` carries no stamp at all, so the
    // machine-minted namespace is the only signal — and it must still not reach a real namesake.
    const real = candidate({ id: "skill_real_prefixed", name: "bench-release-nightly", createdAt: IN_WINDOW });
    const readout = computeSkillAdoption(
      inputWith(
        [hookEvent({ eventName: "PostToolUse", metadata: { loadedSkillNames: ["bench-release-nightly"] } })],
        { candidates: [real], usageRecords: [] }
      ),
      SCOPE,
      { topN: 10 }
    );

    expect(readout.outcomeCoverage.total.loadedSkillCount).toBe(0);
    expect(readout.outcomeCoverage.unresolvedLoadedSlugs).toBe(1);
  });

  it("does not let a bench-reported load answer the real skill's offer in the funnel", () => {
    // The offer is for the REAL skill (no skillId on the hint, so only the slug can match it).
    const offered = { name: SHARED_NAME, slug: SHARED_NAME, why: "matched", suggestionKey: "key-shared" };
    const events: AdoptionHookEventRow[] = [
      hookEvent({ eventName: "SessionStart", metadata: { skillHints: [offered] } }),
      loadEvent([loadSource(true)]),
      hookEvent({ eventName: "Stop" })
    ];

    const readout = computeSkillAdoption(inputWith(events), SCOPE, { topN: 10 });
    expect(readout.funnel.total.offered).toBe(1);
    expect(readout.funnel.total.loaded).toBe(0);
    expect(readout.funnel.total.ignored).toBe(1);

    // The same offer answered by a production report IS a load — the guard is provenance, not the
    // absence of a skillId.
    const honest = computeSkillAdoption(
      inputWith([events[0]!, loadEvent([loadSource(false)]), events[2]!]),
      SCOPE,
      { topN: 10 }
    );
    expect(honest.funnel.total.loaded).toBe(1);
    expect(honest.funnel.total.ignored).toBe(0);
  });

  it("resolves a skillId-less mostIgnored entry only for the matching provenance", () => {
    const sessionEvents = (sessionId: string): AdoptionHookEventRow[] => [
      hookEvent({
        sessionId,
        eventName: "SessionStart",
        metadata: { skillHints: [{ name: SHARED_NAME, slug: SHARED_NAME, why: "matched", suggestionKey: "k" }] }
      }),
      hookEvent({ sessionId, eventName: "PostToolUse", metadata: { loadedSkillSources: [loadSource(true)] } }),
      hookEvent({ sessionId, eventName: "Stop" })
    ];
    const readout = computeSkillAdoption(
      inputWith([...sessionEvents("sess-skr18-a"), ...sessionEvents("sess-skr18-b")]),
      SCOPE,
      { topN: 10 }
    );

    const [entry] = readout.leaderboards.mostIgnored;
    expect(entry?.slug).toBe(SHARED_NAME);
    // The entry is real (the offer was), but it resolves to the PRODUCTION row — never to the
    // fixture — and the bench loads did not lower its ignore rate.
    expect(entry?.skillId).toBe(REAL_ID);
    expect(entry?.ignoreRate).toBe(1);
  });

  it("leaves the readout unchanged when no fixture shares the name", () => {
    const input = inputWith([loadEvent([loadSource(false)])], {
      candidates: [candidate({ id: REAL_ID, name: SHARED_NAME, createdAt: IN_WINDOW, updatedAt: IN_WINDOW })],
      usageRecords: [usageRecord({ id: `usage_${REAL_ID}`, skillId: REAL_ID, name: SHARED_NAME })]
    });
    const readout = computeSkillAdoption(input, SCOPE, { topN: 10 });

    expect(readout.outcomeCoverage.total.loadedSkillCount).toBe(1);
    expect(readout.outcomeCoverage.unresolvedLoadedSlugs).toBe(0);
  });
});
