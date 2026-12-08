import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeBenchLiftProjection } from "../src/bench-metrics.js";
import { createDemoDataset } from "../src/fixtures.js";
import type { BenchExperimentEventRecord } from "../src/bench-trace/index.js";

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };
const NOW = "2026-07-11T00:00:00.000Z";

function event(
  id: string,
  scenarioId: string,
  arm: BenchExperimentEventRecord["arm"],
  outcome: "success" | "failure" | "infra-failure",
  overrides: Partial<BenchExperimentEventRecord> = {}
): BenchExperimentEventRecord {
  const expectedByArm: Record<BenchExperimentEventRecord["arm"], number> = {
    "hub-incumbent": 5,
    "hub-off": 5,
    "hub-candidate": 2
  };
  const tuningByArm: Record<BenchExperimentEventRecord["arm"], string> = {
    "hub-incumbent": "incumbent-v1",
    "hub-off": "off",
    "hub-candidate": "candidate-v1"
  };
  return {
    id,
    at: "2026-07-10T12:00:00.000Z",
    completedAt: "2026-07-10T12:30:00.000Z",
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    runId: "core-run-a",
    adapter: "codex",
    battery: "core-v1",
    codeVersion: "abc123",
    tuningVersion: tuningByArm[arm],
    runStatus: "completed",
    expectedArmCells: expectedByArm[arm],
    scenarioId,
    arm,
    scorerVersion: "checker-v1",
    seed: "7",
    metadata: { cellId: id, outcome, success: outcome === "success", rep: 0 },
    ...overrides
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("computeBenchLiftProjection", () => {
  it("macro-averages per-task success across reps, excludes infra cells, and emits candidate contrast", () => {
    const events = [
      event("t1-i-0", "task-1", "hub-incumbent", "success"),
      event("t1-i-1", "task-1", "hub-incumbent", "success"),
      event("t1-o-0", "task-1", "hub-off", "failure"),
      event("t1-o-1", "task-1", "hub-off", "failure"),
      event("t1-c-0", "task-1", "hub-candidate", "failure"),
      event("t2-i-0", "task-2", "hub-incumbent", "success"),
      event("t2-i-1", "task-2", "hub-incumbent", "failure"),
      event("t2-o-0", "task-2", "hub-off", "success"),
      event("t2-o-1", "task-2", "hub-off", "failure"),
      event("t2-c-0", "task-2", "hub-candidate", "success"),
      event("t3-i-0", "task-3", "hub-incumbent", "success"),
      event("t3-o-infra", "task-3", "hub-off", "infra-failure"),
      event("old", "task-old", "hub-off", "success", {
        at: "2026-06-01T00:00:00.000Z",
        completedAt: "2026-06-01T00:30:00.000Z"
      }),
      event("other-project", "task-other", "hub-off", "success", { projectId: "proj_other" })
    ];

    const projection = computeBenchLiftProjection(createDemoDataset(), SCOPE, { events, now: NOW, windowDays: 7 });

    expect(projection.rows).toEqual([
      {
        runId: "core-run-a",
        adapter: "codex",
        battery: "core-v1",
        codeVersion: "abc123",
        treatmentTuningVersion: "incumbent-v1",
        baselineTuningVersion: "off",
        completedAt: "2026-07-10T12:30:00.000Z",
        contrast: "hub-incumbent_vs_hub-off",
        tasksCompared: 2,
        deltaSuccessPp: 50
      },
      {
        runId: "core-run-a",
        adapter: "codex",
        battery: "core-v1",
        codeVersion: "abc123",
        treatmentTuningVersion: "candidate-v1",
        baselineTuningVersion: "incumbent-v1",
        completedAt: "2026-07-10T12:30:00.000Z",
        contrast: "hub-candidate_vs_hub-incumbent",
        tasksCompared: 2,
        deltaSuccessPp: -25
      }
    ]);
  });

  it("emits separate completed-run observations for identical scenario ids", () => {
    const events = [
      event("a-i", "same-task", "hub-incumbent", "success", { expectedArmCells: 1 }),
      event("a-o", "same-task", "hub-off", "failure", { expectedArmCells: 1 }),
      event("b-i", "same-task", "hub-incumbent", "failure", {
        runId: "core-run-b",
        expectedArmCells: 1,
        completedAt: "2026-07-10T13:30:00.000Z"
      }),
      event("b-o", "same-task", "hub-off", "failure", {
        runId: "core-run-b",
        expectedArmCells: 1,
        completedAt: "2026-07-10T13:30:00.000Z"
      })
    ];

    const projection = computeBenchLiftProjection(createDemoDataset(), SCOPE, { events, now: NOW });
    expect(projection.rows).toEqual([
      expect.objectContaining({ runId: "core-run-a", tasksCompared: 1, deltaSuccessPp: 100 }),
      expect.objectContaining({ runId: "core-run-b", tasksCompared: 1, deltaSuccessPp: 0 })
    ]);
  });

  it("rejects partially persisted run cohorts", () => {
    const events = [
      event("partial-i", "same-task", "hub-incumbent", "success", { expectedArmCells: 2 }),
      event("partial-o", "same-task", "hub-off", "failure", { expectedArmCells: 2 })
    ];

    const projection = computeBenchLiftProjection(createDemoDataset(), SCOPE, { events, now: NOW });
    expect(projection.rows).toEqual([]);
    expect(projection.skipped).toContainEqual(expect.objectContaining({
      runId: "core-run-a",
      reason: expect.stringContaining("cohort is incomplete")
    }));
  });

  it("never promotes legacy or unknown-lineage events into release metrics", () => {
    const events = [
      event("legacy-i", "same-task", "hub-incumbent", "success", {
        runStatus: "legacy",
        expectedArmCells: 1
      }),
      event("legacy-o", "same-task", "hub-off", "failure", {
        runStatus: "legacy",
        expectedArmCells: 1
      })
    ];

    const projection = computeBenchLiftProjection(createDemoDataset(), SCOPE, { events, now: NOW });
    expect(projection.rows).toEqual([]);
    expect(projection.skipped).toContainEqual(expect.objectContaining({
      runId: "core-run-a",
      reason: expect.stringContaining("missing completed structured lineage")
    }));
  });

  it("returns an explicit empty-window skip reason", () => {
    const projection = computeBenchLiftProjection(createDemoDataset(), SCOPE, { events: [], now: NOW, windowDays: 3 });
    expect(projection.rows).toEqual([]);
    expect(projection.skipped).toEqual([
      { reason: "no completed bench experiment events inside the 3d window" }
    ]);
  });

  it.each([
    { input: 0.5, expected: 7 },
    { input: 3.9, expected: 3 }
  ])("normalizes a $input-day projection window to $expected days", ({ input, expected }) => {
    const projection = computeBenchLiftProjection(createDemoDataset(), SCOPE, {
      events: [],
      now: NOW,
      windowDays: input
    });

    expect(projection.windowDays).toBe(expected);
    expect(projection.windowStart).toBe(new Date(Date.parse(NOW) - expected * 24 * 60 * 60 * 1000).toISOString());
  });
});
