import { describe, expect, it } from "vitest";

import { buildL2ExperimentEvent } from "../../src/l2/collect.js";
import { buildL2RunReport } from "../../src/l2/report.js";
import type { L2ArmTuningOverrideMetadata, L2CellOutcome, L2TaskSpec } from "../../src/l2/types.js";

const task: L2TaskSpec = {
  schemaVersion: 1,
  taskId: "l2-arm-tuning-report",
  title: "Arm tuning report",
  family: "fact-recall",
  stratum: "quality",
  parity: "workdir",
  prompt: "Write result.json.",
  timeoutMinutes: 1,
  markers: ["ARM-TUNING-MARKER"],
  provenance: { kind: "synthetic", sourceRefs: ["test"], adjudicatedBy: "echo", createdAt: "2026-07-18T00:00:00.000Z" },
  expected: { summary: "result exists", checkerModule: "checker.ts" },
  hubSeed: { facts: [{ slug: "arm-tuning", statement: "ARM-TUNING-MARKER" }] }
};

const cell: L2CellOutcome = {
  cellId: "run:task:hub-candidate:r0",
  taskId: task.taskId,
  family: task.family,
  stratum: task.stratum,
  arm: "hub-candidate",
  rep: 0,
  outcome: "success",
  success: true,
  groundTruthReadObserved: null,
  durationMs: 10,
  retried: false,
  evidence: ["ok"]
};

const override: L2ArmTuningOverrideMetadata = {
  label: "incumbent-v2",
  sourcePath: "/repo/config/incumbent-v2.json",
  overrideHash: "a".repeat(64),
  values: { "retrieval.lexicalIdfEnabled": 1 },
  effectiveTuningVersion: "1.0.0+ws.7"
};

describe("L2 arm tuning report metadata", () => {
  it("retains per-arm override provenance in both the run report and durable cell event", () => {
    const report = buildL2RunReport({
      runId: "run",
      batteryVersion: "custom",
      seed: 1,
      reps: 1,
      arms: ["hub-candidate"],
      scoredAt: "2026-07-18T00:00:00.000Z",
      tuningVersions: { "hub-candidate": "1.0.0+ws.7" },
      armTuningOverrides: { "hub-candidate": override },
      cells: [cell],
      tasks: [task]
    });
    expect(report.armTuningOverrides["hub-candidate"]).toEqual(override);

    const event = buildL2ExperimentEvent({
      outcome: cell,
      workspaceId: "ws",
      projectId: "project",
      runId: "run",
      adapter: "codex",
      battery: "custom",
      seed: 1,
      scorerVersion: "checker-v1",
      codeVersion: "abc",
      tuningVersion: "1.0.0+ws.7",
      armTuningOverride: override,
      expectedArmCells: 1,
      at: "2026-07-18T00:00:00.000Z",
      completedAt: "2026-07-18T00:01:00.000Z"
    });
    expect(event.metadata?.armTuningOverride).toEqual(override);
  });
});
