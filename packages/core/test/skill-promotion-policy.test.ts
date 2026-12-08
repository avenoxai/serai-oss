import { describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  applyWorkspaceSkillAutonomyModeOnStore,
  assertSkillAutonomyMode,
  evaluateAutonomousSkillPromotion,
  isAutonomousPromotionOrigin
} from "../src/skill-promotion-policy.js";
import { createReceipt } from "../src/receipt.js";
import {
  createReceiptLinkedSkillApplicationCheckpoint,
  createReceiptUpgradedSkillOutcomeAttributionEvent,
  createSelfReportedSkillOutcomeAttributionEvent,
  createSkillApplicationAttributionEvent,
  createSkillAttributionEvent,
  createSkillLoadAttributionEvent,
  projectSkillAttribution
} from "../src/skill-attribution.js";
import { createSkillCandidate } from "../src/skills.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HubDataset, SkillCandidate, SkillOrigin, ToolCallReceipt } from "../src/types.js";

const now = "2026-06-21T12:00:00.000Z";

function setAutonomyMode(dataset: HubDataset, mode: "off" | "recommend" | "auto_bounded"): void {
  const workspace = dataset.workspaces.find((item) => item.id === "ws_demo");
  if (!workspace) throw new Error("missing demo workspace");
  workspace.settings = {
    ...(workspace.settings ?? {}),
    skillForge: {
      ...((workspace.settings?.skillForge && typeof workspace.settings.skillForge === "object" && !Array.isArray(workspace.settings.skillForge))
        ? workspace.settings.skillForge as Record<string, unknown>
        : {}),
      autonomyMode: mode
    }
  };
}

function candidate(origin: SkillCandidate["origin"] = "gardener"): SkillCandidate {
  return createSkillCandidate({
    id: `skill_promotion_${origin}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    name: `Promotion ${origin}`,
    description: "Promotion gate fixture.",
    triggerReason: "Promotion gate fixture.",
    status: "candidate",
    origin,
    draftContent: "# Promotion\n\nAuthored body.",
    draftManifest: { version: 1 }
  });
}

function at(minutes: number): string {
  return new Date(Date.parse(now) + minutes * 60_000).toISOString();
}

function receiptForOutcome(
  skill: SkillCandidate,
  sessionId: string,
  runId: string,
  status: ToolCallReceipt["status"],
  index: number
): ToolCallReceipt {
  return createReceipt({
    id: `receipt_${skill.id}_${sessionId}_${status}_${index}`,
    workspaceId: skill.workspaceId,
    projectId: skill.projectId,
    actorId: skill.actorId ?? "agent_codex",
    sessionId,
    toolName: "exec_command",
    riskLevel: "write",
    status,
    input: { skillId: skill.id, sessionId, runId, status }
  });
}

function appendOffer(dataset: HubDataset, skill: SkillCandidate, sessionId: string, index: number): void {
  dataset.skillAttributionEvents.push(createSkillAttributionEvent({
    workspaceId: skill.workspaceId,
    projectId: skill.projectId,
    scope: skill.scope,
    skillId: skill.id,
    eventKind: "offer",
    evidenceClass: "hook_observed_load",
    sourceKind: "context_frame",
    polarity: "neutral",
    confidence: 1,
    sessionId,
    runId: `run_${sessionId}`,
    occurredAt: at(index)
  }));
}

function appendSucceededRun(dataset: HubDataset, skill: SkillCandidate, runId: string, sessionId: string, status: "succeeded" | "failed" | "running" = "succeeded"): void {
  if (dataset.runs.some((run) => run.id === runId)) return;
  dataset.runs.push({
    id: runId,
    workspaceId: skill.workspaceId,
    projectId: skill.projectId,
    scope: "project",
    sessionId,
    actorId: skill.actorId ?? "agent_codex",
    surface: "codex",
    status,
    title: `Run ${runId}`,
    safeSummary: {},
    lastSequence: 1,
    startedAt: at(0),
    updatedAt: at(0)
  });
}

// Corroborated v2 declarations (not independently proven causal benefit): load →
// receipt-linked application → citation-upgraded outcome plus a succeeded run. Uses the
// REAL factories so these fixtures track the production contract, not a hand-rolled shape.
function appendVerifiedSkillUse(
  dataset: HubDataset,
  skill: SkillCandidate,
  sessionId: string,
  index: number,
  options: { outcome?: "helped" | "misled"; runStatus?: "succeeded" | "failed" | "running" } = {}
): void {
  const runId = `run_${sessionId}`;
  appendSucceededRun(dataset, skill, runId, sessionId, options.runStatus ?? "succeeded");
  dataset.skillAttributionEvents.push(createSkillLoadAttributionEvent({
    skill,
    sourceKind: "skill_read",
    actorId: skill.actorId,
    sessionId,
    runId,
    occurredAt: at(index)
  }));
  const receipt = receiptForOutcome(skill, sessionId, runId, "executed", index + 2);
  dataset.receipts.push(receipt);
  dataset.skillAttributionEvents.push(createReceiptLinkedSkillApplicationCheckpoint({
    dataset,
    skill,
    actorId: skill.actorId ?? "agent_codex",
    sessionId,
    receiptId: receipt.id,
    runId,
    intent: "Apply the skill during governed work"
  }).applicationEvent);
  dataset.skillAttributionEvents.push(createReceiptUpgradedSkillOutcomeAttributionEvent({
    skill,
    outcome: options.outcome ?? "helped",
    receipt,
    sessionId,
    runId,
    occurredAt: receipt.startedAt
  }));
}

function appendVerifiedOutcomeWithoutPriorLoad(
  dataset: HubDataset,
  skill: SkillCandidate,
  sessionId: string,
  index: number
): void {
  const runId = `run_${sessionId}`;
  appendSucceededRun(dataset, skill, runId, sessionId);
  const receipt = receiptForOutcome(skill, sessionId, runId, "executed", index);
  dataset.receipts.push(receipt);
  dataset.skillAttributionEvents.push(createReceiptUpgradedSkillOutcomeAttributionEvent({
    skill,
    outcome: "helped",
    receipt,
    sessionId,
    runId,
    occurredAt: at(index)
  }));
}

function appendSelfReportedHelped(dataset: HubDataset, skill: SkillCandidate, sessionId: string, index: number): void {
  dataset.skillAttributionEvents.push(createSelfReportedSkillOutcomeAttributionEvent({
    skill,
    outcome: "helped",
    sessionId,
    runId: `run_${sessionId}`,
    occurredAt: at(index),
    note: "Agent said the loaded skill helped"
  }));
}


describe("evaluateAutonomousSkillPromotion", () => {
  it("defaults to off even when verified attribution evidence is present", () => {
    const dataset = createDemoDataset();
    const skill = candidate("gardener");
    dataset.skills.push(skill);
    appendVerifiedSkillUse(dataset, skill, "session_1", 1);
    appendVerifiedSkillUse(dataset, skill, "session_2", 10);

    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });

    expect(decision.allowed).toBe(false);
    expect(decision.mode).toBe("off");
    expect(decision.recommendedStatus).toBe("candidate");
    expect(decision.reason).toMatch(/disabled/i);
    expect(decision.evidence).toMatchObject({
      distinctPositiveSessions: 2,
      helped: 2,
      hasSucceededRunAttribution: true
    });
  });

  it("does not treat an offered-but-unloaded skill as positive attribution", () => {
    const dataset = createDemoDataset();
    setAutonomyMode(dataset, "auto_bounded");
    const skill = candidate("gardener");
    dataset.skills.push(skill);
    appendOffer(dataset, skill, "session_offered", 1);
    appendVerifiedOutcomeWithoutPriorLoad(dataset, skill, "session_offered", 2);

    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });

    expect(decision.allowed).toBe(false);
    expect(decision.evidence).toMatchObject({
      distinctPositiveSessions: 0,
      helped: 0,
      hasSucceededRunAttribution: false
    });
    expect(decision.evidence.ignoredPositiveEventIds).toHaveLength(1);
  });

  it("does not count a skill that was loaded only after the successful outcome", () => {
    const dataset = createDemoDataset();
    setAutonomyMode(dataset, "auto_bounded");
    const skill = candidate("gardener");
    const sessionId = "session_loaded_late";
    const runId = `run_${sessionId}`;
    dataset.skills.push(skill);
    dataset.skillAttributionEvents.push(createSkillApplicationAttributionEvent({
      skill,
      sourceKind: "hub_use_skill",
      actorId: skill.actorId,
      sessionId,
      runId,
      occurredAt: at(1),
      intent: "Apply the skill to complete the task"
    }));
    appendSucceededRun(dataset, skill, runId, sessionId);
    const receipt = receiptForOutcome(skill, sessionId, runId, "executed", 2);
    dataset.receipts.push(receipt);
    dataset.skillAttributionEvents.push(createReceiptUpgradedSkillOutcomeAttributionEvent({
      skill,
      outcome: "helped",
      receipt,
      sessionId,
      runId,
      occurredAt: at(2)
    }));
    dataset.skillAttributionEvents.push(createSkillLoadAttributionEvent({
      skill,
      sourceKind: "skill_read",
      actorId: skill.actorId,
      sessionId,
      runId,
      occurredAt: at(3)
    }));

    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });

    expect(decision.allowed).toBe(false);
    expect(decision.evidence).toMatchObject({
      distinctPositiveSessions: 0,
      helped: 0,
      hasSucceededRunAttribution: false
    });
    expect(decision.evidence.ignoredPositiveEventIds).toHaveLength(1);
  });

  it("does not promote from self-reported helped outcomes alone", () => {
    const dataset = createDemoDataset();
    setAutonomyMode(dataset, "auto_bounded");
    const skill = candidate("gardener");
    dataset.skills.push(skill);
    appendSelfReportedHelped(dataset, skill, "session_self_1", 1);
    appendSelfReportedHelped(dataset, skill, "session_self_2", 2);

    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });

    expect(decision.allowed).toBe(false);
    expect(decision.evidence).toMatchObject({
      distinctPositiveSessions: 0,
      helped: 0,
      hasSucceededRunAttribution: false
    });
    expect(decision.evidence.ignoredPositiveEventIds).toHaveLength(2);
  });

  it("quarantines legacy receipt-minted positives that lack the v2 evidence-model marker", () => {
    // Pre-v2 rows were minted for every loaded skill on any tool call. They look
    // promotable (environment_receipt + receiptIds + prior load/application) but carry
    // no metadata.evidenceModel — the gate must ignore them.
    const dataset = createDemoDataset();
    setAutonomyMode(dataset, "auto_bounded");
    const skill = candidate("gardener");
    dataset.skills.push(skill);
    for (const [sessionId, index] of [["session_legacy_1", 1], ["session_legacy_2", 10]] as const) {
      const runId = `run_${sessionId}`;
      appendSucceededRun(dataset, skill, runId, sessionId);
      dataset.skillAttributionEvents.push(
        createSkillLoadAttributionEvent({ skill, sourceKind: "skill_read", sessionId, runId, occurredAt: at(index) }),
        createSkillApplicationAttributionEvent({ skill, sourceKind: "hook_event", sessionId, runId, occurredAt: at(index + 1) })
      );
      const receipt = receiptForOutcome(skill, sessionId, runId, "executed", index + 2);
      dataset.receipts.push(receipt);
      dataset.skillAttributionEvents.push(createSkillAttributionEvent({
        workspaceId: skill.workspaceId,
        projectId: skill.projectId,
        scope: skill.scope,
        skillId: skill.id,
        eventKind: "verified_outcome",
        evidenceClass: "environment_receipt",
        sourceKind: "tool_receipt",
        polarity: "positive",
        confidence: 0.9,
        receiptIds: [receipt.id],
        sessionId,
        runId,
        occurredAt: at(index + 2)
      }));
    }

    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });

    expect(decision.allowed).toBe(false);
    expect(decision.evidence).toMatchObject({ helped: 0, distinctPositiveSessions: 0 });
    expect(decision.evidence.ignoredPositiveEventIds).toHaveLength(2);
  });

  it.each([
    ["failed receipt", (receipt: ToolCallReceipt) => { receipt.status = "failed"; }],
    ["cross-actor receipt", (receipt: ToolCallReceipt) => { receipt.actorId = "agent_other"; }],
    ["cross-project receipt", (receipt: ToolCallReceipt) => { receipt.projectId = "proj_other"; }]
  ])("fails promotion closed when a receipt-linked checkpoint replays with a %s", (_label, corrupt) => {
    const dataset = createDemoDataset();
    setAutonomyMode(dataset, "auto_bounded");
    const skill = candidate("gardener");
    dataset.skills.push(skill);
    appendVerifiedSkillUse(dataset, skill, "session_tampered", 1);
    const application = dataset.skillAttributionEvents.find(
      (event) => event.skillId === skill.id && event.eventKind === "application"
    )!;
    const receipt = dataset.receipts.find((item) => item.id === application.receiptIds[0])!;
    corrupt(receipt);

    const projection = projectSkillAttribution({ dataset, skill });
    expect(projection).toMatchObject({ helped: 0, distinctPositiveSessions: 0 });
    expect(projection.ignoredPositiveEventIds).toHaveLength(1);
  });

  it("does not accept hub bookkeeping as the cited execution for a verified outcome", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-06-21T12:03:00.000Z"));
      const dataset = createDemoDataset();
      const skill = candidate("gardener");
      const sessionId = "session_hub_bookkeeping";
      dataset.skills.push(skill);
      appendVerifiedSkillUse(dataset, skill, sessionId, 1);
      vi.setSystemTime(new Date("2026-06-21T12:04:00.000Z"));
      const bookkeeping = createReceipt({
        id: "receipt_hub_bookkeeping_outcome",
        workspaceId: skill.workspaceId,
        projectId: skill.projectId,
        actorId: skill.actorId ?? "agent_codex",
        sessionId,
        toolName: "hub_record_skill_application",
        riskLevel: "write",
        status: "executed",
        input: { skillId: skill.id }
      });
      dataset.receipts.push(bookkeeping);
      const outcome = dataset.skillAttributionEvents.find(
        (event) => event.skillId === skill.id && event.eventKind === "verified_outcome"
      )!;
      outcome.receiptIds = [bookkeeping.id];
      outcome.occurredAt = bookkeeping.startedAt;

      const projection = projectSkillAttribution({ dataset, skill });

      expect(projection).toMatchObject({ helped: 0, distinctPositiveSessions: 0 });
      expect(projection.ignoredPositiveEventIds).toEqual([outcome.id]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["failed", "failed" as const],
    ["still running", "running" as const]
  ])("requires the outcome's run to have actually succeeded (run %s)", (_label, runStatus) => {
    const dataset = createDemoDataset();
    setAutonomyMode(dataset, "auto_bounded");
    const skill = candidate("gardener");
    dataset.skills.push(skill);
    appendVerifiedSkillUse(dataset, skill, "session_1", 1, { runStatus });
    appendVerifiedSkillUse(dataset, skill, "session_2", 10, { runStatus });

    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });

    expect(decision.allowed).toBe(false);
    expect(decision.evidence.hasSucceededRunAttribution).toBe(false);
    expect(decision.reason).toMatch(/succeeded run/i);
  });

  it("does not fabricate succeeded-run attribution when the outcome has no run at all", () => {
    const dataset = createDemoDataset();
    setAutonomyMode(dataset, "auto_bounded");
    const skill = candidate("gardener");
    const sessionId = "session_runless";
    dataset.skills.push(skill);
    dataset.skillAttributionEvents.push(
      createSkillLoadAttributionEvent({ skill, sourceKind: "skill_read", sessionId, occurredAt: at(1) }),
      createSkillApplicationAttributionEvent({ skill, sourceKind: "self_report", evidenceClass: "self_report", sessionId, occurredAt: at(2), intent: "closeout-declared" })
    );
    const receipt = receiptForOutcome(skill, sessionId, "run_absent", "executed", 3);
    dataset.receipts.push(receipt);
    dataset.skillAttributionEvents.push(createReceiptUpgradedSkillOutcomeAttributionEvent({
      skill,
      outcome: "helped",
      receipt,
      sessionId,
      occurredAt: at(3)
    }));

    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });

    expect(decision.allowed).toBe(false);
    expect(decision.evidence.hasSucceededRunAttribution).toBe(false);
  });

  it("produces only a recommendation in recommend mode even with verified positive attribution", () => {
    const dataset = createDemoDataset();
    setAutonomyMode(dataset, "recommend");
    const skill = candidate("gardener");
    dataset.skills.push(skill);
    appendVerifiedSkillUse(dataset, skill, "session_1", 1);
    appendVerifiedSkillUse(dataset, skill, "session_2", 10);

    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });

    expect(decision.allowed).toBe(false);
    expect(decision.mode).toBe("recommend");
    expect(decision.recommendedStatus).toBe("candidate");
    expect(decision.reason).toMatch(/recommend-only/i);
    expect(decision.evidence).toMatchObject({
      distinctPositiveSessions: 2,
      helped: 2,
      hasSucceededRunAttribution: true
    });
  });

  it("keeps bounded auto promotion seat-private with two verified positive sessions and a succeeded receipt", () => {
    const dataset = createDemoDataset();
    setAutonomyMode(dataset, "auto_bounded");
    const skill = candidate("gardener");
    dataset.skills.push(skill);
    appendVerifiedSkillUse(dataset, skill, "session_1", 1);
    appendVerifiedSkillUse(dataset, skill, "session_2", 10);

    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });

    expect(decision.allowed).toBe(true);
    expect(decision.recommendedStatus).toBe("active");
    expect(decision.maxAudience).toBe("seat-private");
    expect(decision.evidence).toMatchObject({
      distinctPositiveSessions: 2,
      helped: 2,
      outcomeCount: 2,
      positiveConfidence: 1,
      hasSucceededRunAttribution: true
    });
  });

  // skills.continuous-learning.v1 D3: the origin gate widened to include the foreground
  // `agent` origin. Eligible origins promote on strong evidence; custody-protected origins
  // stay governed regardless of evidence.
  it.each(["agent", "background-review", "gardener"] as const)(
    "allows the %s origin under bounded autonomy with two positive sessions and a succeeded run",
    (origin) => {
      const dataset = createDemoDataset();
      setAutonomyMode(dataset, "auto_bounded");
      const skill = candidate(origin);
      dataset.skills.push(skill);
      appendVerifiedSkillUse(dataset, skill, "session_1", 1);
      appendVerifiedSkillUse(dataset, skill, "session_2", 10);

      const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });

      expect(decision.allowed).toBe(true);
      expect(decision.maxAudience).toBe("seat-private");
      expect(decision.evidence.origin).toBe(origin);
    }
  );

  it.each(["human", "imported", "hub-provided"] as const)(
    "blocks the custody-protected %s origin even with strong outcome evidence",
    (origin) => {
      const dataset = createDemoDataset();
      setAutonomyMode(dataset, "auto_bounded");
      const skill = candidate(origin);
      dataset.skills.push(skill);
      appendVerifiedSkillUse(dataset, skill, "session_1", 1);
      appendVerifiedSkillUse(dataset, skill, "session_2", 10);

      const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });

      expect(decision.allowed).toBe(false);
      expect(decision.reason).toMatch(/agent, background-review, and gardener/i);
    }
  );

  it.each(["neutral", "negative"] as const)(
    "quarantines pre-v2 %s verified outcomes from the attribution denominator",
    (polarity) => {
      const dataset = createDemoDataset();
      const skill = candidate("background-review");
      dataset.skills.push(skill);
      dataset.skillAttributionEvents.push(createSkillAttributionEvent({
        workspaceId: skill.workspaceId,
        projectId: skill.projectId,
        scope: skill.scope,
        skillId: skill.id,
        eventKind: "verified_outcome",
        evidenceClass: "environment_receipt",
        sourceKind: "tool_receipt",
        polarity,
        confidence: 0.9,
        receiptIds: [`receipt_legacy_${polarity}`],
        sessionId: `session_legacy_${polarity}`,
        runId: `run_legacy_${polarity}`,
        occurredAt: at(20)
      }));

      const projection = projectSkillAttribution({ dataset, skill });

      expect(projection).toMatchObject({
        helped: 0,
        neutral: 0,
        misled: 0,
        outcomeCount: 0,
        positiveConfidence: 0
      });
    }
  );

  it("keeps a v2 negative verified outcome in the attribution denominator", () => {
    const dataset = createDemoDataset();
    setAutonomyMode(dataset, "auto_bounded");
    const skill = candidate("background-review");
    dataset.skills.push(skill);
    appendVerifiedSkillUse(dataset, skill, "session_1", 1);
    appendVerifiedSkillUse(dataset, skill, "session_2", 10);

    // A misled citation-upgrade is the v2 negative. It must still count after the
    // evidence-model quarantine is applied uniformly to every legacy polarity.
    appendVerifiedSkillUse(dataset, skill, "session_negative", 21, { outcome: "misled" });

    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });

    expect(decision.allowed).toBe(true);
    expect(decision.evidence).toMatchObject({
      helped: 2,
      neutral: 0,
      misled: 1,
      outcomeCount: 3,
      positiveConfidence: 0.6667,
      hasSucceededRunAttribution: true
    });
  });
});

describe("hub-observed closeout evidence (DEC0924-C-NEW-2)", () => {
  it("never counts a row labeled observed, even one that passes every other promotion gate", () => {
    const dataset = createDemoDataset();
    setAutonomyMode(dataset, "auto_bounded");
    const skill = candidate("background-review");
    dataset.skills.push(skill);
    appendVerifiedSkillUse(dataset, skill, "session_valid_chain", 1);
    // Control: the receipt-linked chain is valid, so the outcome counts.
    expect(projectSkillAttribution({ dataset, skill })).toMatchObject({ helped: 1, outcomeCount: 1 });

    // Relabel only the evidence kind. The v2 stamp, tool_receipt source, promotable class and
    // receipt chain all still pass, so the observed-row skip is the one gate left.
    dataset.skillAttributionEvents = dataset.skillAttributionEvents.map((event) => event.eventKind === "verified_outcome"
      ? { ...event, metadata: { ...event.metadata, evidenceKind: "observed" } }
      : event);

    expect(projectSkillAttribution({ dataset, skill })).toMatchObject({
      helped: 0,
      outcomeCount: 0,
      distinctPositiveSessions: 0,
      promotablePositiveEventIds: []
    });
  });
});

describe("isAutonomousPromotionOrigin", () => {
  it.each(["agent", "background-review", "gardener"] as const)("treats %s as eligible", (origin) => {
    expect(isAutonomousPromotionOrigin(origin)).toBe(true);
  });
  it.each(["human", "imported", "hub-provided"] as const)("treats custody-protected %s as ineligible", (origin) => {
    expect(isAutonomousPromotionOrigin(origin as SkillOrigin)).toBe(false);
  });
});

describe("assertSkillAutonomyMode", () => {
  it.each(["off", "recommend", "auto_bounded"] as const)("accepts the valid mode %s", (mode) => {
    expect(assertSkillAutonomyMode(mode)).toBe(mode);
  });
  it.each(["", "AUTO_BOUNDED", "auto", "enabled", null, undefined, 3, {}])(
    "throws on the invalid mode %s",
    (value) => {
      expect(() => assertSkillAutonomyMode(value)).toThrow(/Invalid skill autonomy mode/);
    }
  );
});

describe("applyWorkspaceSkillAutonomyModeOnStore", () => {
  const now = "2026-07-05T09:00:00.000Z";

  it("writes settings.skillForge.autonomyMode, keeps gardener siblings, and receipts the flip", () => {
    const dataset = createDemoDataset();
    const workspace = dataset.workspaces.find((item) => item.id === "ws_demo");
    if (!workspace) throw new Error("missing demo workspace");
    workspace.settings = { ...(workspace.settings ?? {}), gardener: { enabled: true, intervalHours: 24 } };
    const store = new InMemoryHubStore(dataset);

    const result = applyWorkspaceSkillAutonomyModeOnStore(store, {
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      mode: "auto_bounded",
      now
    });

    expect(result.autonomyMode).toBe("auto_bounded");
    expect(result.previousMode).toBe("off");
    const persisted = store.snapshot().workspaces.find((item) => item.id === "ws_demo");
    expect((persisted?.settings?.skillForge as Record<string, unknown>)?.autonomyMode).toBe("auto_bounded");
    // Sibling settings untouched.
    expect(persisted?.settings?.gardener).toEqual({ enabled: true, intervalHours: 24 });
    const receipt = store.snapshot().receipts.find((item) => item.id === result.receipt.id);
    expect(receipt).toMatchObject({
      toolName: "hub_update_workspace_skill_autonomy_mode",
      riskLevel: "write",
      status: "executed",
      metadata: {
        settingsKey: "skillForge.autonomyMode",
        autonomyMode: "auto_bounded",
        previousMode: "off",
        hubGeneratesSkillBody: false
      }
    });
  });

  it("reports the prior mode when flipping between explicit modes", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    applyWorkspaceSkillAutonomyModeOnStore(store, { workspaceId: "ws_demo", actorId: "agent_codex", mode: "recommend", now });

    const result = applyWorkspaceSkillAutonomyModeOnStore(store, {
      workspaceId: "ws_demo",
      actorId: "agent_codex",
      mode: "auto_bounded",
      now
    });

    expect(result.previousMode).toBe("recommend");
    expect(result.autonomyMode).toBe("auto_bounded");
    // One receipt per flip.
    expect(store.snapshot().receipts.filter((item) => item.toolName === "hub_update_workspace_skill_autonomy_mode")).toHaveLength(2);
  });

  it("throws on an invalid mode before touching the store", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    expect(() =>
      applyWorkspaceSkillAutonomyModeOnStore(store, { workspaceId: "ws_demo", actorId: "agent_codex", mode: "enabled" as never, now })
    ).toThrow(/Invalid skill autonomy mode/);
    expect(store.snapshot().receipts.filter((item) => item.toolName === "hub_update_workspace_skill_autonomy_mode")).toHaveLength(0);
  });

  it("throws when the workspace is not found", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    expect(() =>
      applyWorkspaceSkillAutonomyModeOnStore(store, { workspaceId: "ws_missing", actorId: "agent_codex", mode: "auto_bounded", now })
    ).toThrow(/ws_missing not found/);
  });
});


// Issue 38: a successful run must belong to the validated execution, not merely
// share the skill's project. The release seam is separate and stays closed.
describe("skill outcome run lineage", () => {
  function fixture(globalSkill = false) {
    const dataset = createDemoDataset();
    setAutonomyMode(dataset, "auto_bounded");
    const skill = candidate("gardener");
    dataset.skills = [skill];
    dataset.skillAttributionEvents = [];
    dataset.receipts = [];
    dataset.runs = [];
    appendVerifiedSkillUse(dataset, skill, "lineage_a", 1);
    appendVerifiedSkillUse(dataset, skill, "lineage_b", 10);
    if (globalSkill) {
      // A global skill's events remain global; the executed work is project-scoped.
      skill.scope = "global";
      delete skill.projectId;
      for (const event of dataset.skillAttributionEvents) {
        event.scope = "global";
        delete event.projectId;
      }
    }
    return { dataset, skill };
  }

  function atFixedTime(check: () => void): void {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(at(30)));
      check();
    } finally {
      vi.useRealTimers();
    }
  }

  const invalidRuns: Array<[string, (run: HubDataset["runs"][number]) => void]> = [
    ["another actor", (run) => { run.actorId = "agent_unrelated"; }],
    ["another session", (run) => { run.sessionId = "session_unrelated"; }],
    ["missing session", (run) => { delete run.sessionId; }],
    ["another workspace", (run) => { run.workspaceId = "ws_unrelated"; }],
    ["another project", (run) => { run.projectId = "proj_unrelated"; }],
    ["missing project", (run) => { delete run.projectId; }],
    ["invalid start", (run) => { run.startedAt = "not-a-date"; }],
    ["start after execution", (run) => { run.startedAt = at(31); }],
    ["invalid finish", (run) => { run.finishedAt = "not-a-date"; }],
    ["finish before execution", (run) => { run.finishedAt = at(29); }],
    ["finish after the outcome", (run) => { run.finishedAt = at(31); }]
  ];

  it.each(invalidRuns)("rejects a succeeded run with %s", (_label, corrupt) => atFixedTime(() => {
    const { dataset, skill } = fixture();
    dataset.runs.forEach(corrupt);
    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });
    expect(decision.allowed).toBe(false);
    expect(decision.evidence).toMatchObject({ helped: 2, hasSucceededRunAttribution: false });
    expect(decision.reason).toMatch(/succeeded run/i);
  }));

  it.each(["project", "global"] as const)("credits project work for a global skill with matching run project and %s scope", (scope) => atFixedTime(() => {
    const { dataset, skill } = fixture(true);
    dataset.runs.forEach((run) => { run.scope = scope; });
    expect(projectSkillAttribution({ dataset, skill })).toMatchObject({
      helped: 2, distinctPositiveSessions: 2, hasSucceededRunAttribution: true
    });
  }));

  // F-4 accepted gap: a run that never recorded the project cannot claim its work.
  // Re-open only with live evidence that workspace-scoped runs execute project work.
  it.each([undefined, "proj_unrelated"])("rejects project work for a global skill with run project %s", (projectId) => atFixedTime(() => {
    const { dataset, skill } = fixture(true);
    dataset.runs.forEach((run) => { run.scope = "global"; run.projectId = projectId; });
    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });
    expect(decision.allowed).toBe(false);
    expect(decision.evidence).toMatchObject({ helped: 2, hasSucceededRunAttribution: false });
    expect(decision.reason).toMatch(/succeeded run/i);
  }));

  it("credits long-running work contained within an explicit finish", () => atFixedTime(() => {
    const { dataset, skill } = fixture();
    dataset.runs.forEach((run) => {
      run.startedAt = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
      run.finishedAt = new Date().toISOString();
    });
    expect(projectSkillAttribution({ dataset, skill })).toMatchObject({
      helped: 2, hasSucceededRunAttribution: true
    });
  }));

  it("does not credit an unrelated successful run when both actual task runs failed", () => atFixedTime(() => {
    const { dataset, skill } = fixture();
    dataset.runs.forEach((run) => { run.status = "failed"; });
    dataset.runs.push({
      ...dataset.runs[0]!, id: "run_unrelated", actorId: "agent_unrelated",
      sessionId: "session_unrelated", status: "succeeded"
    });
    for (const event of dataset.skillAttributionEvents) {
      if (event.eventKind === "verified_outcome") event.runId = "run_unrelated";
    }
    const before = structuredClone(dataset);
    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });
    expect(decision.allowed).toBe(false);
    expect(decision.evidence.hasSucceededRunAttribution).toBe(false);
    expect(dataset).toEqual(before); // Projection must not rewrite WORM evidence.
  }));

  it("rejects a substituted run even for the same actor and session", () => atFixedTime(() => {
    const { dataset, skill } = fixture();
    for (const run of [...dataset.runs]) {
      run.status = "failed";
      const replacementId = `${run.id}_replacement`;
      dataset.runs.push({ ...run, id: replacementId, status: "succeeded" });
      const outcome = dataset.skillAttributionEvents.find((event) =>
        event.eventKind === "verified_outcome" && event.sessionId === run.sessionId
      )!;
      outcome.runId = replacementId;
    }
    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });
    expect(decision.allowed).toBe(false);
    expect(decision.evidence).toMatchObject({ helped: 2, hasSucceededRunAttribution: false });
  }));

  it("does not let an outcome invent a run absent from both earlier checkpoints", () => atFixedTime(() => {
    const { dataset, skill } = fixture();
    for (const event of dataset.skillAttributionEvents) {
      if (event.eventKind === "load" || event.eventKind === "application") delete event.runId;
    }
    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });
    expect(decision.allowed).toBe(false);
    expect(decision.evidence).toMatchObject({ helped: 2, hasSucceededRunAttribution: false });
  }));

  it.each(["load", "application"] as const)("accepts a matching %s checkpoint when the other omits its run", (kind) => atFixedTime(() => {
    const { dataset, skill } = fixture();
    for (const event of dataset.skillAttributionEvents) {
      if ((event.eventKind === "load" || event.eventKind === "application") && event.eventKind !== kind) delete event.runId;
    }
    dataset.runs.forEach((run) => { run.finishedAt = at(30); });
    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });
    expect(decision.allowed).toBe(true); // Evidence eligibility, not release activation.
    expect(decision.maxAudience).toBe("seat-private");
    expect(decision.evidence.hasSucceededRunAttribution).toBe(true);
  }));

  it.each(["stale", "misled", "neutral", "unknown", null])("quarantines positive evidence with inconsistent outcome %s", (outcome) => atFixedTime(() => {
    const { dataset, skill } = fixture();
    for (const event of dataset.skillAttributionEvents) {
      if (event.eventKind === "verified_outcome") event.metadata = { ...event.metadata, outcome };
    }
    const decision = evaluateAutonomousSkillPromotion({ dataset, candidate: skill });
    expect(decision.allowed).toBe(false);
    expect(decision.evidence).toMatchObject({ helped: 0, outcomeCount: 0, hasSucceededRunAttribution: false });
    expect(decision.evidence.ignoredPositiveEventIds).toHaveLength(2);
  }));

  it("counts validated stale evidence separately without changing the adverse denominator", () => atFixedTime(() => {
    const { dataset, skill } = fixture();
    appendVerifiedSkillUse(dataset, skill, "stale_session", 20, { outcome: "misled" });
    const stale = dataset.skillAttributionEvents.find((event) =>
      event.eventKind === "verified_outcome" && event.sessionId === "stale_session"
    )!;
    stale.metadata = { ...stale.metadata, outcome: "stale" };
    const before = structuredClone(dataset.skillAttributionEvents);
    expect(projectSkillAttribution({ dataset, skill })).toMatchObject({
      helped: 2, misled: 0, stale: 1, outcomeCount: 3, positiveConfidence: 0.6667
    });
    // Old-body adverse evidence is retained, not erased by editing the head.
    skill.draftContent += "\nA changed procedure.";
    expect(projectSkillAttribution({ dataset, skill })).toMatchObject({
      helped: 0, misled: 0, stale: 1, outcomeCount: 1, positiveConfidence: 0
    });
    expect(dataset.skillAttributionEvents).toEqual(before);
  }));

  it("keeps legacy v2 rows without an outcome tag governed by their validated polarity", () => atFixedTime(() => {
    const { dataset, skill } = fixture();
    for (const event of dataset.skillAttributionEvents) {
      if (event.eventKind === "verified_outcome") delete event.metadata?.outcome;
    }
    expect(projectSkillAttribution({ dataset, skill })).toMatchObject({
      helped: 2, outcomeCount: 2, hasSucceededRunAttribution: true
    });
  }));
});
