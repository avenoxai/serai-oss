import { describe, expect, it } from "vitest";
import { buildL2RunReport } from "../../src/l2/report.js";
import { computeL2ArmContrast, computeL2DurationContrast } from "../../src/l2/stats.js";
import type { L2ArmId, L2CellOutcome, L2TaskSpec } from "../../src/l2/types.js";

function cell(input: {
  taskId: string;
  arm: L2ArmId;
  rep: number;
  durationMs?: number;
  outcome?: L2CellOutcome["outcome"];
}): L2CellOutcome {
  const outcome = input.outcome ?? "success";
  return {
    cellId: `${input.taskId}:${input.arm}:r${input.rep}`,
    taskId: input.taskId,
    family: "fact-recall",
    stratum: "presence",
    arm: input.arm,
    rep: input.rep,
    outcome,
    success: outcome === "success",
    groundTruthReadObserved: null,
    ktokInjectedUncached: 0,
    ktokInjectedCached: 0,
    durationMs: input.durationMs as number,
    retried: false,
    evidence: []
  };
}

function task(taskId: string): L2TaskSpec {
  return {
    schemaVersion: 1,
    taskId,
    title: taskId,
    family: "fact-recall",
    stratum: "presence",
    parity: "hub-only",
    prompt: `Complete ${taskId}`,
    timeoutMinutes: 1,
    markers: [`MARKER_${taskId}`],
    provenance: {
      kind: "synthetic",
      sourceRefs: ["test"],
      adjudicatedBy: "echo",
      createdAt: "2026-07-10T00:00:00Z"
    },
    expected: { summary: "test", checkerModule: "checker.ts" },
    hubSeed: {}
  };
}

function durationCells(): L2CellOutcome[] {
  return [
    cell({ taskId: "task-a", arm: "hub-candidate", rep: 0, durationMs: 100 }),
    cell({ taskId: "task-a", arm: "hub-candidate", rep: 1, durationMs: 300 }),
    cell({ taskId: "task-a", arm: "hub-incumbent", rep: 0, durationMs: 50 }),
    cell({ taskId: "task-a", arm: "hub-incumbent", rep: 1, durationMs: 50 }),
    cell({ taskId: "task-b", arm: "hub-candidate", rep: 0, durationMs: 1_000 }),
    cell({ taskId: "task-b", arm: "hub-candidate", rep: 1 }),
    cell({ taskId: "task-b", arm: "hub-candidate", rep: 2, durationMs: 9_999, outcome: "infra-failure" }),
    cell({ taskId: "task-b", arm: "hub-incumbent", rep: 0, durationMs: 400 }),
    cell({ taskId: "task-b", arm: "hub-incumbent", rep: 1, durationMs: 600 })
  ];
}

describe("computeL2DurationContrast", () => {
  it("macro-averages treatment minus baseline duration per task", () => {
    const diagnostic = computeL2DurationContrast(durationCells(), ["hub-candidate", "hub-incumbent"]);

    // task-a: 200 - 50 = 150; task-b: 1000 - 500 = 500; macro mean = 325.
    expect(diagnostic.deltaDurationMs).toBe(325);
    expect(diagnostic.duration).toMatchObject({
      role: "diagnostic-only",
      tasksCompared: 2,
      cellsWithDuration: 7
    });
  });

  it("excludes and counts infra failures and missing durations", () => {
    const diagnostic = computeL2DurationContrast(durationCells(), ["hub-candidate", "hub-incumbent"]);

    expect(diagnostic.duration).toEqual({
      role: "diagnostic-only",
      tasksCompared: 2,
      cellsWithDuration: 7,
      infraFailureCells: 1,
      missingDurationCells: 1
    });

    const unavailable = computeL2DurationContrast([
      cell({ taskId: "task-c", arm: "hub-candidate", rep: 0 }),
      cell({ taskId: "task-c", arm: "hub-incumbent", rep: 0 })
    ], ["hub-candidate", "hub-incumbent"]);
    expect(unavailable.deltaDurationMs).toBeUndefined();
    expect(unavailable.duration).toMatchObject({ tasksCompared: 0, missingDurationCells: 2 });
  });
});

describe("duration report diagnostics", () => {
  it("reports per-arm mean and percentiles and attaches the block to contrasts", () => {
    const cells = durationCells();
    const report = buildL2RunReport({
      runId: "run-duration",
      seed: 7,
      reps: 3,
      arms: ["hub-incumbent", "hub-candidate"],
      scoredAt: "2026-07-10T00:00:00Z",
      tuningVersions: {},
      cells,
      tasks: [task("task-a"), task("task-b")]
    });

    expect(report.duration).toMatchObject({
      role: "diagnostic-only",
      perArm: {
        "hub-incumbent": {
          meanMs: 275,
          p50Ms: 225,
          p95Ms: 570,
          cellsWithDuration: 4,
          missingDurationCells: 0
        },
        "hub-candidate": {
          meanMs: 1400 / 3,
          p50Ms: 300,
          cellsWithDuration: 3,
          missingDurationCells: 1
        }
      }
    });
    expect(report.duration.perArm["hub-candidate"]?.p95Ms).toBeCloseTo(930, 12);
    expect(report.candidateDelta).toMatchObject({
      deltaDurationMs: 325,
      duration: {
        role: "diagnostic-only",
        tasksCompared: 2,
        infraFailureCells: 1,
        missingDurationCells: 1
      }
    });
  });
});
