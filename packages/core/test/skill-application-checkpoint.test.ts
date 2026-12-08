import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import {
  createReceiptLinkedSkillApplicationCheckpoint,
  createSkillLoadAttributionEvent,
  SKILL_APPLICATION_CHECKPOINT_MODEL_V1
} from "../src/skill-attribution.js";
import { applySkillOutcomesToDataset } from "../src/skill-forge.js";
import type { SkillAttributionEvent, SkillCandidate, ToolCallReceipt } from "../src/types.js";

describe("receipt-linked skill application checkpoints", () => {
  afterEach(() => vi.useRealTimers());

  it("requires a prior same-actor/session load and links application to executed work", () => {
    vi.useFakeTimers();
    const dataset = createDemoDataset();
    const skill = dataset.skills.find((candidate) => candidate.id === "skill_serai_agent_bootstrap")!;
    const sessionId = "session_receipt_linked_application";
    vi.setSystemTime(new Date("2026-08-06T10:00:00.000Z"));
    const loadEvent = createSkillLoadAttributionEvent({
      skill,
      sourceKind: "hub_use_skill",
      actorId: "agent_codex",
      sessionId
    });
    dataset.skillAttributionEvents.push(loadEvent);

    vi.setSystemTime(new Date("2026-08-06T10:01:00.000Z"));
    const workReceipt = createReceipt({
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      actorId: "agent_codex",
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
      actorId: "agent_codex",
      sessionId,
      receiptId: workReceipt.id,
      intent: "apply bootstrap test discipline"
    });

    expect(checkpoint.loadEvent.id).toBe(loadEvent.id);
    expect(checkpoint.applicationEvent).toMatchObject({
      skillId: skill.id,
      eventKind: "application",
      evidenceClass: "self_report",
      sourceKind: "tool_receipt",
      sessionId,
      receiptIds: [workReceipt.id],
      occurredAt: workReceipt.startedAt,
      metadata: {
        actorId: "agent_codex",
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
      actorId: "agent_codex",
      sessionId,
      receiptId: workReceipt.id,
      intent: "apply bootstrap test discipline"
    }).applicationEvent.id).toBe(checkpoint.applicationEvent.id);
  });

  it("rejects cross-session receipts and receipts without a prior load", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-06T11:00:00.000Z"));
    const dataset = createDemoDataset();
    const skill = dataset.skills.find((candidate) => candidate.id === "skill_serai_agent_bootstrap")!;
    dataset.skillAttributionEvents = [];
    const workReceipt = createReceipt({
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      actorId: "agent_codex",
      sessionId: "session_other",
      toolName: "exec_command",
      riskLevel: "read",
      status: "executed",
      input: {}
    });
    dataset.receipts.push(workReceipt);

    expect(() => createReceiptLinkedSkillApplicationCheckpoint({
      dataset,
      skill,
      actorId: "agent_codex",
      sessionId: "session_expected",
      receiptId: workReceipt.id
    })).toThrow(/not bound to session/);

    workReceipt.sessionId = "session_expected";
    expect(() => createReceiptLinkedSkillApplicationCheckpoint({
      dataset,
      skill,
      actorId: "agent_codex",
      sessionId: "session_expected",
      receiptId: workReceipt.id
    })).toThrow(/no prior load/);
  });

  it("accepts a project-bound work receipt for a workspace-global skill", () => {
    vi.useFakeTimers();
    const dataset = createDemoDataset();
    const template = dataset.skills.find((candidate) => candidate.id === "skill_serai_agent_bootstrap")!;
    const skill = {
      ...template,
      id: "skill_global_fixture",
      name: "global-fixture",
      scope: "global" as const,
      projectId: undefined
    };
    dataset.skills.push(skill);
    const sessionId = "session_global_skill_application";
    vi.setSystemTime(new Date("2026-08-06T10:00:00.000Z"));
    const loadEvent = createSkillLoadAttributionEvent({
      skill,
      sourceKind: "hub_use_skill",
      actorId: "agent_codex",
      sessionId
    });
    dataset.skillAttributionEvents.push(loadEvent);

    vi.setSystemTime(new Date("2026-08-06T10:01:00.000Z"));
    const workReceipt = createReceipt({
      workspaceId: skill.workspaceId,
      projectId: "proj_serai",
      actorId: "agent_codex",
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
      actorId: "agent_codex",
      sessionId,
      receiptId: workReceipt.id
    });
    expect(checkpoint.applicationEvent.skillId).toBe(skill.id);
    expect(checkpoint.applicationEvent.projectId ?? undefined).toBeUndefined();
  });

  it.each([
    ["hub_record_skill_application"],
    ["hub_skill_doctor"],
    ["hub.log"]
  ])("rejects hub bookkeeping receipt %s as application evidence", (toolName) => {
    vi.useFakeTimers();
    const dataset = createDemoDataset();
    const skill = dataset.skills.find((candidate) => candidate.id === "skill_serai_agent_bootstrap")!;
    const sessionId = "session_bookkeeping_reject";
    vi.setSystemTime(new Date("2026-08-06T10:00:00.000Z"));
    dataset.skillAttributionEvents.push(createSkillLoadAttributionEvent({
      skill,
      sourceKind: "hub_use_skill",
      actorId: "agent_codex",
      sessionId
    }));
    vi.setSystemTime(new Date("2026-08-06T10:01:00.000Z"));
    const bookkeepingReceipt = createReceipt({
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      actorId: "agent_codex",
      sessionId,
      toolName,
      riskLevel: "write",
      status: "executed",
      input: {}
    });
    dataset.receipts.push(bookkeepingReceipt);

    expect(() => createReceiptLinkedSkillApplicationCheckpoint({
      dataset,
      skill,
      actorId: "agent_codex",
      sessionId,
      receiptId: bookkeepingReceipt.id
    })).toThrow(/records hub bookkeeping .* not governed work/);
  });

  it("rejects a work receipt whose startedAt is in the future beyond skew allowance", () => {
    vi.useFakeTimers();
    const dataset = createDemoDataset();
    const skill = dataset.skills.find((candidate) => candidate.id === "skill_serai_agent_bootstrap")!;
    const sessionId = "session_future_receipt";
    vi.setSystemTime(new Date("2026-08-06T10:00:00.000Z"));
    dataset.skillAttributionEvents.push(createSkillLoadAttributionEvent({
      skill,
      sourceKind: "hub_use_skill",
      actorId: "agent_codex",
      sessionId
    }));
    vi.setSystemTime(new Date("2026-08-06T10:06:00.000Z"));
    const futureReceipt = createReceipt({
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      actorId: "agent_codex",
      sessionId,
      toolName: "exec_command",
      riskLevel: "write",
      status: "executed",
      input: {}
    });
    dataset.receipts.push(futureReceipt);
    // Rewind the clock so the receipt's startedAt sits 6 minutes in the future (> 5m allowance).
    vi.setSystemTime(new Date("2026-08-06T10:00:00.000Z"));

    expect(() => createReceiptLinkedSkillApplicationCheckpoint({
      dataset,
      skill,
      actorId: "agent_codex",
      sessionId,
      receiptId: futureReceipt.id
    })).toThrow(/future startedAt/);

    // Within the allowance (4 minutes ahead) the checkpoint is accepted.
    vi.setSystemTime(new Date("2026-08-06T10:02:30.000Z"));
    expect(createReceiptLinkedSkillApplicationCheckpoint({
      dataset,
      skill,
      actorId: "agent_codex",
      sessionId,
      receiptId: futureReceipt.id
    }).workReceipt.id).toBe(futureReceipt.id);
  });
});

/**
 * The receipt-linked application checkpoint stamps its `occurredAt` AT the work receipt's
 * `startedAt` (skill-attribution.ts, createReceiptLinkedSkillApplicationCheckpoint). Every
 * downstream "did an application precede this cited work?" comparison therefore lands on an
 * exact tie, and the sign of a single comparison decides whether the entire explicit-checkpoint
 * path is lit or dark. These tests pin both ends of that window:
 *   - lower bound (cited work vs application): INCLUSIVE — a tie qualifies.
 *   - upper bound (application vs closeout instant): EXCLUSIVE — a tie does not.
 */
const closeoutNow = "2026-06-11T09:30:00.000Z";
const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" } as const;

type Dataset = ReturnType<typeof createDemoDataset>;

function fixtureSkill(dataset: Dataset): SkillCandidate {
  const skill = dataset.skills.find((item) => item.id === "skill_serai_skill_forge");
  if (!skill) throw new Error("Missing fixture skill skill_serai_skill_forge");
  return skill;
}

function appendLoad(dataset: Dataset, sessionId: string, occurredAt: string): SkillAttributionEvent {
  const event = createSkillLoadAttributionEvent({
    skill: fixtureSkill(dataset),
    sourceKind: "hub_use_skill",
    actorId: scope.actorId,
    sessionId,
    occurredAt
  });
  dataset.skillAttributionEvents.push(event);
  return event;
}

function appendExecutedWork(dataset: Dataset, sessionId: string, startedAt: string, id: string): ToolCallReceipt {
  vi.setSystemTime(new Date(startedAt));
  const receipt = createReceipt({
    id,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId,
    sessionId,
    toolName: "github.push_branch",
    riskLevel: "write",
    status: "executed",
    input: { branch: "main" }
  });
  dataset.receipts.push(receipt);
  vi.setSystemTime(new Date(closeoutNow));
  return receipt;
}

function appendCheckpoint(dataset: Dataset, sessionId: string, receiptId: string, at: string): SkillAttributionEvent {
  vi.setSystemTime(new Date(at));
  const checkpoint = createReceiptLinkedSkillApplicationCheckpoint({
    dataset,
    skill: fixtureSkill(dataset),
    actorId: scope.actorId,
    sessionId,
    receiptId,
    intent: "apply the skill to the cited work"
  });
  dataset.skillAttributionEvents.push(checkpoint.applicationEvent);
  vi.setSystemTime(new Date(closeoutNow));
  return checkpoint.applicationEvent;
}

function closeOut(dataset: Dataset, sessionId: string, citedReceiptIds: string[]) {
  return applySkillOutcomesToDataset({
    dataset,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId,
    sessionId,
    skillOutcomes: [{ slug: "serai-skill-forge", outcome: "helped", receiptIds: citedReceiptIds }],
    loadedSkillSlugs: new Set(["serai-skill-forge"]),
    now: closeoutNow
  });
}

function verifiedOutcome(summary: ReturnType<typeof closeOut>): SkillAttributionEvent | undefined {
  return summary?.attributionEvents.find((event) => event.eventKind === "verified_outcome");
}

describe("receipt-linked skill application checkpoint timestamp boundary", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(closeoutNow));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stamps the application at exactly the work receipt's startedAt", () => {
    const dataset = createDemoDataset();
    const sessionId = "sess_boundary_stamp";
    appendLoad(dataset, sessionId, "2026-06-11T09:28:00.000Z");
    const work = appendExecutedWork(dataset, sessionId, "2026-06-11T09:29:00.000Z", "receipt_boundary_stamp");
    const application = appendCheckpoint(dataset, sessionId, work.id, "2026-06-11T09:29:30.000Z");

    // Not "when the checkpoint was recorded" — the work receipt's own start. Every boundary
    // below depends on this tie, so it is pinned first and directly.
    expect(application.occurredAt).toBe(work.startedAt);
    expect(application.occurredAt).toBe("2026-06-11T09:29:00.000Z");
    expect(application.sourceKind).toBe("tool_receipt");
    expect(application.receiptIds).toEqual([work.id]);
  });

  it("upgrades a citation whose receipt started at the same instant as the application (inclusive lower bound)", () => {
    const dataset = createDemoDataset();
    const sessionId = "sess_boundary_inclusive";
    appendLoad(dataset, sessionId, "2026-06-11T09:28:00.000Z");
    const work = appendExecutedWork(dataset, sessionId, "2026-06-11T09:29:00.000Z", "receipt_boundary_inclusive");
    const application = appendCheckpoint(dataset, sessionId, work.id, "2026-06-11T09:29:30.000Z");
    expect(application.occurredAt).toBe(work.startedAt);

    const outcome = verifiedOutcome(closeOut(dataset, sessionId, [work.id]));
    expect(outcome).toMatchObject({
      evidenceClass: "environment_receipt",
      sourceKind: "tool_receipt",
      polarity: "positive",
      receiptIds: [work.id],
      metadata: expect.objectContaining({ evidenceModel: "v2", upgradedFrom: "self_report" })
    });
    expect(outcome?.metadata?.upgradeSkippedReason).toBeUndefined();
  });

  it("refuses to upgrade a citation whose receipt started one millisecond before the application", () => {
    const dataset = createDemoDataset();
    const sessionId = "sess_boundary_exclusive_low";
    appendLoad(dataset, sessionId, "2026-06-11T09:28:00.000Z");
    const early = appendExecutedWork(dataset, sessionId, "2026-06-11T09:28:59.999Z", "receipt_boundary_early");
    const work = appendExecutedWork(dataset, sessionId, "2026-06-11T09:29:00.000Z", "receipt_boundary_anchor");
    appendCheckpoint(dataset, sessionId, work.id, "2026-06-11T09:29:30.000Z");

    // One millisecond earlier than the application is work that PREDATES the checkpoint, so it
    // cannot demonstrate the application — the rating stays honest with a durable breadcrumb.
    const outcome = verifiedOutcome(closeOut(dataset, sessionId, [early.id]));
    expect(outcome).toMatchObject({
      evidenceClass: "self_report",
      sourceKind: "self_report",
      metadata: expect.objectContaining({
        upgradeSkippedReason: "receipt-before-application",
        citedReceiptIds: [early.id]
      })
    });
  });

  it("treats an application stamped at the closeout instant as not prior (exclusive upper bound)", () => {
    const dataset = createDemoDataset();
    const sessionId = "sess_boundary_exclusive_high";
    appendLoad(dataset, sessionId, "2026-06-11T09:29:00.000Z");
    // Work that starts at the very millisecond of the rating stamps an application at that same
    // instant; it did not precede the rating, so it never licenses an upgrade.
    const work = appendExecutedWork(dataset, sessionId, closeoutNow, "receipt_boundary_closeout");
    const application = appendCheckpoint(dataset, sessionId, work.id, closeoutNow);
    expect(application.occurredAt).toBe(closeoutNow);

    const outcome = verifiedOutcome(closeOut(dataset, sessionId, [work.id]));
    expect(outcome).toMatchObject({
      evidenceClass: "self_report",
      sourceKind: "self_report",
      metadata: expect.objectContaining({
        upgradeSkippedReason: "application-not-prior",
        citedReceiptIds: [work.id]
      })
    });
  });

  it("keeps the citation dark when no application was recorded at all", () => {
    const dataset = createDemoDataset();
    const sessionId = "sess_boundary_no_application";
    appendLoad(dataset, sessionId, "2026-06-11T09:28:00.000Z");
    const work = appendExecutedWork(dataset, sessionId, "2026-06-11T09:29:00.000Z", "receipt_boundary_unapplied");

    // The T1 contract: a load is not an application. Without an explicit checkpoint the citation
    // upgrade stays dark by design, and the skip reason names exactly what is missing.
    const summary = closeOut(dataset, sessionId, [work.id]);
    expect(verifiedOutcome(summary)).toMatchObject({
      evidenceClass: "self_report",
      metadata: expect.objectContaining({ upgradeSkippedReason: "application-not-prior" })
    });
    expect(summary?.attributionEvents.some((event) => event.evidenceClass === "environment_receipt")).toBe(false);
  });
});
