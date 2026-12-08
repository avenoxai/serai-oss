import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { buildGroundTruthReadReport, observeGroundTruthRead } from "../../src/l2/ground-truth-read.js";
import { buildFamilyBreakdowns } from "../../src/l2/report.js";
import type { L2ArmId, L2CellOutcome, L2TaskSpec } from "../../src/l2/types.js";

function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../fixtures/l2-traces/${name}`, import.meta.url)), "utf8");
}

function task(taskId: string): L2TaskSpec {
  return {
    schemaVersion: 1,
    taskId,
    title: taskId,
    family: "needle-retrieval",
    stratum: "quality",
    parity: "workdir",
    prompt: "Find the answer.",
    timeoutMinutes: 1,
    markers: [`marker-${taskId}`],
    groundTruthFiles: ["release/live-region.json"],
    provenance: { kind: "synthetic", sourceRefs: ["test"], adjudicatedBy: "echo", createdAt: "2026-07-18T00:00:00.000Z" },
    expected: { summary: "answer", checkerModule: "checker.ts" },
    hubSeed: { facts: [{ slug: taskId, statement: `marker-${taskId}` }] }
  };
}

function cell(taskId: string, arm: L2ArmId, rep: number, observed: boolean | null): L2CellOutcome {
  return {
    cellId: `${taskId}:${arm}:r${rep}`,
    taskId,
    family: "needle-retrieval",
    stratum: "quality",
    arm,
    rep,
    outcome: "success",
    success: true,
    groundTruthReadObserved: observed,
    durationMs: 1,
    retried: false,
    evidence: []
  };
}

describe("ground-truth read observation", () => {
  it.each([
    ["read-observed.jsonl", true],
    ["read-not-observed.jsonl", false],
    ["trace-unavailable.txt", null]
  ])("classifies fixture trace %s", (name, expected) => {
    expect(observeGroundTruthRead({
      transcript: fixture(name),
      groundTruthFiles: ["release/live-region.json"]
    })).toBe(expected);
  });

  it("recognizes a Codex shell trace and does not count a final-answer path mention as trace coverage", () => {
    expect(observeGroundTruthRead({
      transcript: "exec\n/bin/zsh -lc 'sed -n 1,80p release/live-region.json'",
      groundTruthFiles: ["release/live-region.json"]
    })).toBe(true);
    expect(observeGroundTruthRead({
      transcript: "I read release/live-region.json and found the answer.",
      groundTruthFiles: ["release/live-region.json"]
    })).toBeNull();
  });
});

describe("ground-truth read aggregation", () => {
  it("pins cell-macro arm rates, task-macro family rates, and null trace gaps", () => {
    const tasks = [task("l2-read-a"), task("l2-read-b")];
    const cells = [
      cell("l2-read-a", "hub-incumbent", 0, true),
      cell("l2-read-a", "hub-incumbent", 1, false),
      cell("l2-read-b", "hub-incumbent", 0, true),
      cell("l2-read-a", "hub-candidate", 0, null),
      cell("l2-read-b", "hub-candidate", 0, false)
    ];

    expect(buildGroundTruthReadReport(cells, tasks, ["hub-incumbent", "hub-candidate"])).toEqual({
      role: "diagnostic-only",
      perArm: {
        "hub-incumbent": { readRate: 2 / 3, eligibleCells: 3, observedCells: 3, traceUnavailableCells: 0 },
        "hub-candidate": { readRate: 0, eligibleCells: 2, observedCells: 1, traceUnavailableCells: 1 }
      },
      traceGapCells: ["l2-read-a:hub-candidate:r0"]
    });
    expect(buildFamilyBreakdowns(cells, tasks, ["hub-incumbent", "hub-candidate"])).toEqual([
      expect.objectContaining({
        family: "needle-retrieval",
        perArmGroundTruthRead: { "hub-incumbent": 0.75, "hub-candidate": 0 }
      })
    ]);
  });
});
