import { describe, expect, it } from "vitest";
import { buildL2CellOutcome, buildL2ExperimentEvent } from "../../src/l2/collect.js";
import type { L2TaskSpec, L2CellSeedDelivery } from "../../src/l2/types.js";

const task: L2TaskSpec = {
  schemaVersion: 1,
  taskId: "l2-test-collect",
  title: "Collect",
  family: "synthesis",
  stratum: "quality",
  parity: "workdir",
  prompt: "task",
  timeoutMinutes: 1,
  markers: ["COLLECT-MARKER"],
  provenance: { kind: "synthetic", sourceRefs: ["test"], adjudicatedBy: "echo", createdAt: "2026-06-01T00:00:00.000Z" },
  expected: { summary: "ok", checkerModule: "checker.ts" },
  hubSeed: {}
};

describe("l2 collect", () => {
  it("builds outcomes and experiment events with scorer metadata", () => {
    const outcome = buildL2CellOutcome({
      assignment: { cellId: "run1:l2-test-collect:hub-incumbent:r0", taskId: task.taskId, arm: "hub-incumbent", rep: 0, projectId: "proj_cell" },
      task,
      outcome: "success",
      success: true,
      markerUsed: true,
      groundTruthReadObserved: true,
      agentUsage: { outputTokens: 88, source: "codex-stdout" },
      styleApplication: {
        promptFragment: "micro-terse-v1",
        promptContainsFragment: true,
        outputMarkerObserved: true,
        applied: true
      },
      fidelityJudge: {
        status: "scored",
        construct: "task fidelity and completeness",
        rubricVersion: "l2-fidelity-0-3-v1",
        judgeId: "fake-judge",
        judgeFamily: "claude",
        model: "claude-opus-4-8",
        temperature: 0,
        inputMode: "artifact",
        score: 3,
        rationale: "complete"
      },
      ktokInjectedUncached: 1.5,
      ktokInjectedCached: 0.2,
      durationMs: 42,
      retried: true,
      evidence: ["output.txt matched"],
      traceRefs: ["trace_1"]
    });
    const event = buildL2ExperimentEvent({
      outcome,
      workspaceId: "ws_inc",
      projectId: "proj_cell",
      runId: "run1",
      adapter: "codex",
      battery: "core-v1",
      batteryDigest: "f".repeat(64),
      seed: 17,
      scorerVersion: "checker-v1",
      codeVersion: "abc123",
      tuningVersion: "incumbent-v1",
      armSpec: { promptFragment: "micro-terse-v1" },
      styleExperiment: {
        arms: ["hub-incumbent", "hub-off"],
        armSpecs: {
          "hub-incumbent": { promptFragment: "micro-terse-v1" },
          "hub-off": { promptFragment: "control" }
        }
      },
      expectedArmCells: 1,
      at: "2026-06-01T00:00:00.000Z",
      completedAt: "2026-06-01T00:01:00.000Z",
      idFactory: () => "event_1"
    });

    expect(event).toMatchObject({
      id: "event_1",
      workspaceId: "ws_inc",
      projectId: "proj_cell",
      runId: "run1",
      adapter: "codex",
      battery: "core-v1",
      codeVersion: "abc123",
      tuningVersion: "incumbent-v1",
      runStatus: "completed",
      expectedArmCells: 1,
      completedAt: "2026-06-01T00:01:00.000Z",
      scenarioId: task.taskId,
      arm: "hub-incumbent",
      scorerVersion: "checker-v1",
      seed: "17",
      traceRefs: ["trace_1"]
    });
    expect(event.metadata).toMatchObject({
      rep: 0,
      outcome: "success",
      success: true,
      markerUsed: true,
      groundTruthReadObserved: true,
      agentUsage: { outputTokens: 88, source: "codex-stdout" },
      styleApplication: {
        promptFragment: "micro-terse-v1",
        promptContainsFragment: true,
        outputMarkerObserved: true,
        applied: true
      },
      fidelityJudge: {
        status: "scored",
        score: 3
      },
      ktokInjectedUncached: 1.5,
      ktokInjectedCached: 0.2,
      durationMs: 42,
      retried: true,
      batteryDigest: "f".repeat(64),
      armSpec: { promptFragment: "micro-terse-v1" },
      styleExperiment: {
        arms: ["hub-incumbent", "hub-off"],
        armSpecs: {
          "hub-incumbent": { promptFragment: "micro-terse-v1" },
          "hub-off": { promptFragment: "control" }
        }
      }
    });
  });

  it.each([true, false])("preserves measured delivery metadata without inventing it (measured=%s)", (measured) => {
    const stage = { slots: 0, ownDocHitAt5: false, ownDocHitAtSlots: false, bestOwnDocRank: null, decoySlots: 0, decoyShare: 0 };
    const seedDelivery: L2CellSeedDelivery = {
      mode: "shipping",
      presentationFields: [], presentationIntact: true, seedsAppendedAfterAbstention: false, execution: { arm: "lexical", degraded: true, degradedFrom: "hybrid", reason: "provider unavailable" },
      retainedFrameItems: 0, droppedFrameItems: 0, appendedSeedItems: 0,
      seededMarkerHits: 0, seededMarkerTotal: 1, raw: stage, delivered: stage
    };
    const outcome = {
      ...buildL2CellOutcome({
        assignment: { cellId: "cell", taskId: task.taskId, arm: "hub-incumbent", rep: 0 },
        task, outcome: "failure", success: false, durationMs: 12, retried: false
      }),
      ...(measured ? { seedDelivery } : {})
    };
    const event = buildL2ExperimentEvent({
      outcome, workspaceId: "ws_test", runId: "run1", adapter: "codex", battery: "test",
      seed: 17, scorerVersion: "test", codeVersion: "test", tuningVersion: "test",
      expectedArmCells: 1, at: "2026-09-21T00:00:00.000Z", completedAt: "2026-09-21T00:01:00.000Z"
    });
    expect(Object.hasOwn(event.metadata!, "seedDelivery")).toBe(measured);
    if (measured) expect(event.metadata!.seedDelivery).toEqual(seedDelivery);
  });

  it("rejects inconsistent outcome/success pairs before they can enter stats", () => {
    expect(() => buildL2CellOutcome({
      assignment: { cellId: "run1:l2-test-collect:hub-candidate:r0", taskId: task.taskId, arm: "hub-candidate", rep: 0, projectId: "proj_cell" },
      task,
      outcome: "failure",
      success: true,
      durationMs: 42,
      retried: false
    })).toThrow(/outcome\/success mismatch/);
  });

  it("uses a stable logical event id so ambiguous write retries de-duplicate", () => {
    const outcome = buildL2CellOutcome({
      assignment: { cellId: "run1:l2-test-collect:hub-off:r0", taskId: task.taskId, arm: "hub-off", rep: 0 },
      task,
      outcome: "failure",
      success: false,
      durationMs: 12,
      retried: false
    });
    const input = {
      outcome,
      workspaceId: "ws_inc",
      runId: "run1",
      adapter: "codex",
      battery: "battery-v1",
      seed: 17,
      scorerVersion: "checker-v1",
      codeVersion: "abc123",
      tuningVersion: "off",
      expectedArmCells: 1,
      at: "2026-06-01T00:00:00.000Z",
      completedAt: "2026-06-01T00:01:00.000Z"
    };

    expect(buildL2ExperimentEvent(input).id).toBe("l2-event:run1:run1:l2-test-collect:hub-off:r0");
    expect(buildL2ExperimentEvent(input).id).toBe(buildL2ExperimentEvent(input).id);
  });

  describe("tuning provenance stamp", () => {
    const outcome = buildL2CellOutcome({
      assignment: { cellId: "run1:l2-test-collect:hub-candidate:r0", taskId: task.taskId, arm: "hub-candidate", rep: 0 },
      task,
      outcome: "success",
      success: true,
      durationMs: 1,
      retried: false
    });
    const base = {
      outcome,
      workspaceId: "ws_candidate",
      runId: "run1",
      adapter: "codex",
      battery: "core-v1",
      seed: 1,
      scorerVersion: "checker-v1",
      codeVersion: "abc123",
      tuningVersion: "fixture-tuning+ws.3",
      expectedArmCells: 1,
      at: "2026-06-01T00:00:00.000Z",
      completedAt: "2026-06-01T00:01:00.000Z"
    };

    it("records where the stamped tuningVersion came from beside it", () => {
      const tuningProvenance = {
        source: "override" as const,
        measurementStatus: "VALID" as const,
        tuningVersion: "fixture-tuning+ws.3",
        effectiveTuningHash: "e".repeat(64),
        requestedRevisionId: "tuning_override_3",
        requestedRevision: 3,
        requestedOverrideHash: "r".repeat(64)
      };
      const event = buildL2ExperimentEvent({ ...base, tuningProvenance });
      expect(event.tuningVersion).toBe(tuningProvenance.tuningVersion);
      expect(event.metadata?.tuningProvenance).toEqual(tuningProvenance);
    });

    it("stamps no provenance it was not given (hub-off, legacy callers)", () => {
      const event = buildL2ExperimentEvent(base);
      expect(event.metadata).not.toHaveProperty("tuningProvenance");
    });
  });
});
