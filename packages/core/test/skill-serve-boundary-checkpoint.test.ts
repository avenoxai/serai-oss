import { afterEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import {
  createReceiptLinkedSkillApplicationCheckpoint,
  createSkillServeBoundaryCheckpoint,
  SKILL_SERVE_BOUNDARY_CHECKPOINT_MODEL_V1,
  SKILL_SERVE_BOUNDARY_SESSIONLESS_LOOKBACK_MS
} from "../src/skill-attribution.js";
import { SKILL_HINT_DELIVERY_SCHEMA_VERSION } from "../src/skill-hint-delivery.js";
import type { HookEventRecord } from "../src/types.js";

const ACTOR = "agent_codex";
const SESSION = "session_serve_boundary";

function fixture() {
  const dataset = createDemoDataset();
  dataset.skillAttributionEvents = [];
  const skill = dataset.skills.find((candidate) => candidate.id === "skill_serai_agent_bootstrap");
  if (!skill) throw new Error("fixture skill is missing");
  return { dataset, skill };
}

describe("skill serve-boundary checkpoints", () => {
  afterEach(() => vi.useRealTimers());
  it("records the first body serve with truthful hint lineage and never claims application", () => {
    const { dataset, skill } = fixture();
    const hintEvent: HookEventRecord = {
      id: "hook_serve_boundary_hint",
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      scope: skill.scope,
      actorId: ACTOR,
      surface: "codex",
      sessionId: SESSION,
      runId: "run_serve_boundary_hint",
      eventName: "UserPromptSubmit",
      decision: "allow",
      reason: "Delivered a relevant skill hint.",
      createdAt: "2026-08-23T10:00:00.000Z",
      metadata: {
        contextSnapshotId: "context_serve_boundary",
        framePurpose: "liveness",
        skillHintTaskTokenHash: "task_lens_serve_boundary",
        retrievalReceiptId: "retrieval_serve_boundary",
        skillHints: [{
          name: skill.name,
          skillId: skill.id,
          slug: "serai-agent-bootstrap",
          score: 0.9123,
          why: "Matched the current task lens."
        }],
        skillHintPlan: {
          provider: "remote",
          annExecution: { status: "ok", elapsedMs: 27 }
        },
        skillHintDelivery: {
          schemaVersion: SKILL_HINT_DELIVERY_SCHEMA_VERSION,
          selectedSkillIds: [skill.id],
          deliveredSkillIds: [skill.id],
          droppedSkillIds: [],
          channels: {
            "hook-additional-context": {
              deliveredSkillIds: [skill.id],
              droppedSkillIds: []
            }
          }
        }
      }
    };
    dataset.hookEvents.push(hintEvent);

    const checkpoint = createSkillServeBoundaryCheckpoint({
      dataset,
      skill,
      actorId: ACTOR,
      servingProjectId: skill.projectId,
      sourceKind: "hub_use_skill",
      servePath: "hub_use_skill",
      sessionId: SESSION,
      occurredAt: "2026-08-23T10:01:00.000Z"
    });
    if (!checkpoint) throw new Error("first serve checkpoint was not created");
    dataset.skillAttributionEvents.push(checkpoint);

    expect(checkpoint).toMatchObject({
      eventKind: "load",
      evidenceClass: "hook_observed_load",
      sourceKind: "hub_use_skill",
      sessionId: SESSION,
      runId: "run_serve_boundary_hint",
      contextSnapshotId: "context_serve_boundary",
      metadata: {
        actorId: ACTOR,
        applicationSource: "serve-boundary",
        evidenceModel: SKILL_SERVE_BOUNDARY_CHECKPOINT_MODEL_V1,
        checkpointKind: "serve-boundary",
        servePath: "hub_use_skill",
        candidate: true,
        selected: true,
        delivered: true,
        loaded: true,
        applied: false,
        rated: false,
        sessionAttribution: "session-exact",
        hintSelected: true,
        hintDelivered: true,
        hintEventId: hintEvent.id,
        annStatus: "ok",
        annLatencyMs: 27,
        provider: "remote",
        selectionScore: 0.9123,
        selectionReason: "Matched the current task lens.",
        channel: "hook-additional-context",
        framePurpose: "liveness",
        taskLensHash: "task_lens_serve_boundary",
        retrievalReceiptId: "retrieval_serve_boundary"
      }
    });
    expect(checkpoint.metadata?.applied).not.toBe(true);
    expect(dataset.skillAttributionEvents.filter((event) => event.eventKind === "application")).toEqual([]);

    expect(createSkillServeBoundaryCheckpoint({
      dataset,
      skill,
      actorId: ACTOR,
      servingProjectId: skill.projectId,
      sourceKind: "skill_read",
      servePath: "hub_get_skill",
      sessionId: SESSION,
      occurredAt: "2026-08-23T10:02:00.000Z"
    })).toBeUndefined();
    expect(dataset.skillAttributionEvents).toEqual([checkpoint]);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-23T10:03:00.000Z"));

    const workReceipt = createReceipt({
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      actorId: ACTOR,
      sessionId: SESSION,
      toolName: "exec_command",
      riskLevel: "write",
      status: "executed",
      input: { cmd: "scoped behavioral check" }
    });
    dataset.receipts.push(workReceipt);
    const explicit = createReceiptLinkedSkillApplicationCheckpoint({
      dataset,
      skill,
      actorId: ACTOR,
      sessionId: SESSION,
      receiptId: workReceipt.id
    });
    expect(explicit.applicationEvent).toMatchObject({
      eventKind: "application",
      sourceKind: "tool_receipt",
      metadata: {
        causalClaim: "actor-attested",
        loadEventId: checkpoint.id,
        workReceiptId: workReceipt.id
      }
    });
  });

  it("deduplicates sessionless serves only within the bounded same-actor fallback", () => {
    const { dataset, skill } = fixture();
    const first = createSkillServeBoundaryCheckpoint({
      dataset,
      skill,
      actorId: ACTOR,
      sourceKind: "skill_read",
      servePath: "hub_get_skill",
      occurredAt: "2026-08-23T00:00:00.000Z"
    });
    if (!first) throw new Error("first sessionless checkpoint was not created");
    dataset.skillAttributionEvents.push(first);

    expect(first).toMatchObject({
      sessionId: undefined,
      metadata: {
        actorId: ACTOR,
        sessionAttribution: "actor-bounded",
        sessionlessLookbackMs: SKILL_SERVE_BOUNDARY_SESSIONLESS_LOOKBACK_MS,
        loaded: true,
        applied: false
      }
    });
    expect(createSkillServeBoundaryCheckpoint({
      dataset,
      skill,
      actorId: ACTOR,
      sourceKind: "hub_use_skill",
      servePath: "hub_use_skill",
      occurredAt: "2026-08-23T05:59:59.999Z"
    })).toBeUndefined();

    const otherActor = createSkillServeBoundaryCheckpoint({
      dataset,
      skill,
      actorId: "agent_other",
      sourceKind: "skill_read",
      servePath: "hub_get_skill",
      occurredAt: "2026-08-23T05:59:59.999Z"
    });
    expect(otherActor?.metadata?.actorId).toBe("agent_other");

    const outsideWindow = createSkillServeBoundaryCheckpoint({
      dataset,
      skill,
      actorId: ACTOR,
      sourceKind: "hub_use_skill",
      servePath: "hub_use_skill",
      occurredAt: "2026-08-23T06:00:00.001Z"
    });
    expect(outsideWindow).toBeDefined();
    expect(outsideWindow?.id).not.toBe(first.id);
  });
});
