import { describe, expect, it } from "vitest";
import { computeL2Attrition } from "../src/l2/attrition.js";
import { computeL2ArmContrast } from "../src/l2/stats.js";
import type { L2ArmId, L2CellOutcome } from "../src/l2/types.js";

const ARMS = ["hub-incumbent", "hub-off"] as const;

function cell(taskId: string, arm: L2ArmId, rep: number, outcome: L2CellOutcome["outcome"], patch: Partial<L2CellOutcome> = {}): L2CellOutcome {
  return {
    cellId: `${taskId}:${arm}:r${rep}`,
    taskId,
    family: "fact-recall",
    stratum: "quality",
    arm,
    rep,
    outcome,
    success: outcome === "success",
    groundTruthReadObserved: null,
    durationMs: 10,
    ktokInjectedUncached: 0,
    ktokInjectedCached: 0,
    retried: false,
    evidence: [],
    ...patch
  };
}

function unknown(taskId: string, arm: L2ArmId, rep: number): L2CellOutcome {
  return cell(taskId, arm, rep, "infra-failure", {
    ktokInjectedUncached: undefined,
    ktokInjectedCached: undefined
  });
}

function misleadingCells(): { taskIds: string[]; cells: L2CellOutcome[] } {
  const taskIds = Array.from({ length: 8 }, (_, index) => `task-${index}`);
  return {
    taskIds,
    cells: taskIds.flatMap((taskId) => [
      cell(taskId, ARMS[0], 0, "success"),
      unknown(taskId, ARMS[0], 1),
      unknown(taskId, ARMS[0], 2),
      cell(taskId, ARMS[1], 0, "failure"),
      cell(taskId, ARMS[1], 1, "success"),
      cell(taskId, ARMS[1], 2, "success")
    ])
  };
}

describe("L2 planned-population attrition analysis", () => {
  it("agrees with the locked contrast on a complete planned grid without changing the input or original statistic", () => {
    const cells = [
      cell("a", ARMS[0], 0, "success", { ktokInjectedUncached: 2, ktokInjectedCached: 1 }),
      cell("a", ARMS[0], 1, "success", { ktokInjectedUncached: 2, ktokInjectedCached: 1 }),
      cell("a", ARMS[1], 0, "failure"), cell("a", ARMS[1], 1, "failure"),
      cell("b", ARMS[0], 0, "success", { ktokInjectedUncached: 4, ktokInjectedCached: 1 }),
      cell("b", ARMS[0], 1, "timeout", { ktokInjectedUncached: 4, ktokInjectedCached: 1 }),
      cell("b", ARMS[1], 0, "success"), cell("b", ARMS[1], 1, "failure")
    ];
    const snapshot = structuredClone(cells);
    const original = computeL2ArmContrast(cells, [...ARMS], { seed: 72, resamples: 50 });
    const result = computeL2Attrition(cells, ARMS, { taskIds: ["b", "a"], reps: 2 });

    expect(result.success.completeCase.deltaSuccessPp).toBe(original.deltaSuccessPp);
    expect(result.success.identificationBoundsPp).toEqual([50, 50]);
    expect(result.success.operationalDeltaSuccessPp).toBe(50);
    expect(result.success.matchedRep).toEqual({ tasksCompared: 2, pairsCompared: 4, deltaSuccessPp: 50 });
    expect(result.tokenCensoring.plannedFrozenWeightUtility).toEqual({
      lower: original.u, upper: original.u, lowerUnbounded: false, upperUnbounded: false
    });
    expect(result.perArm.map((arm) => arm.missingOutcomeCells)).toEqual([0, 0]);
    expect(result.lostTaskIds).toEqual([]);
    expect(result.tasks.map((task) => task.taskId)).toEqual(["a", "b"]);
    expect(result.success.conclusion).toBe("positive-for-all-completions");
    expect(cells).toEqual(snapshot);
    expect(computeL2ArmContrast(cells, [...ARMS], { seed: 72, resamples: 50 })).toEqual(original);
    expect(computeL2Attrition([...cells].reverse(), ARMS, { taskIds: ["a", "b"], reps: 2 })).toEqual(result);
  });

  it("rejects a broad positive inference despite a positive complete-case estimate and bootstrap interval", () => {
    const { cells, taskIds } = misleadingCells();
    const original = computeL2ArmContrast(cells, [...ARMS], { seed: 4, resamples: 100 });
    expect(original.deltaSuccessPp).toBeCloseTo(100 / 3);
    expect(original.deltaSuccessPpCi90[0]).toBeGreaterThan(0);
    expect(original.u).toBeGreaterThan(0);

    const result = computeL2Attrition(cells, ARMS, { taskIds, reps: 3 });
    expect(result.success.completeCase.deltaSuccessPp).toBeCloseTo(100 / 3);
    expect(result.success.matchedRep.deltaSuccessPp).toBe(100);
    expect(result.success.identificationBoundsPp[0]).toBeCloseTo(-100 / 3);
    expect(result.success.identificationBoundsPp[1]).toBeCloseTo(100 / 3);
    expect(result.success.operationalDeltaSuccessPp).toBeCloseTo(-100 / 3);
    expect(result.success.conclusion).toBe("not-identified");
    expect(result.missingOutcomeRateDifferencePp).toBeCloseTo(200 / 3);
    expect(result.perArm.map((arm) => arm.missingOutcomeCells)).toEqual([16, 0]);
    expect(result.pairStatuses.find((pair) => pair.treatment === "infra-failure" && pair.baseline === "scored")?.pairs).toBe(16);
    expect(result.success.sensitivity.tippingPoints[0]).toEqual({
      baselineMissingSuccessRate: 0,
      treatmentMissingSuccessRateMustExceed: 0.5,
      status: "requires-rate-above-threshold"
    });
    expect(result.success.sensitivity.scenarios.find((row) => row.treatmentMissingSuccessRate === 0.5 && row.baselineMissingSuccessRate === 0)?.deltaSuccessPp).toBe(0);
    expect(result.tokenCensoring.plannedFrozenWeightUtility.lower).toBeNull();
    expect(result.tokenCensoring.changesHeadlineU).toBe(false);
  });

  it("retains fully lost and never-returned tasks, and distinguishes absent cells from infrastructure failures", () => {
    const cells = [
      cell("a", ARMS[0], 0, "success"), cell("a", ARMS[1], 0, "failure"),
      unknown("b", ARMS[0], 0), cell("b", ARMS[1], 0, "success", { retried: true })
    ];
    const result = computeL2Attrition(cells, ARMS, { taskIds: ["a", "b", "c"], reps: 1 });
    expect(result.plannedPairs).toBe(3);
    expect(result.lostTaskIds).toEqual(["b", "c"]);
    expect(result.success.completeCase).toEqual({ tasksCompared: 1, deltaSuccessPp: 100 });
    expect(result.success.identificationBoundsPp[0]).toBeCloseTo(-100 / 3);
    expect(result.success.identificationBoundsPp[1]).toBeCloseTo(200 / 3);
    expect(result.perArm[0].infraFailureCells).toEqual(["b:hub-incumbent:r0"]);
    expect(result.perArm[0].absentCells).toEqual([{ taskId: "c", arm: ARMS[0], rep: 0 }]);
    expect(result.perArm[1].retriedCells).toEqual(["b:hub-off:r0"]);
    expect(result.pairStatuses.find((pair) => pair.treatment === "absent" && pair.baseline === "absent")?.pairs).toBe(1);
    expect(result.pairStatuses.reduce((sum, pair) => sum + pair.pairs, 0)).toBe(result.plannedPairs);
  });

  it("reports all-infrastructure and entirely absent populations without inventing complete cases", () => {
    const cells = ["a", "b"].flatMap((taskId) => ARMS.flatMap((arm) => [0, 1].map((rep) => unknown(taskId, arm, rep))));
    for (const observed of [cells, []]) {
      const result = computeL2Attrition(observed, ARMS, { taskIds: ["a", "b"], reps: 2 });
      expect(result.success.completeCase).toEqual({ tasksCompared: 0, deltaSuccessPp: null });
      expect(result.success.matchedRep).toEqual({ tasksCompared: 0, pairsCompared: 0, deltaSuccessPp: null });
      expect(result.success.identificationBoundsPp).toEqual([-100, 100]);
      expect(result.success.conclusion).toBe("not-identified");
      expect(result.perArm.map((arm) => arm.missingOutcomeRate)).toEqual([1, 1]);
      expect(result.tokenCensoring.plannedFrozenWeightUtility).toEqual({
        lower: null, upper: null, lowerUnbounded: true, upperUnbounded: true
      });
    }
  });

  it("does not turn cancelling thirds into a signed identification claim through floating-point accumulation", () => {
    const taskIds = ["a", "b", "c", "d"];
    const cells = taskIds.flatMap((taskId) => [0, 1, 2].flatMap((rep) => [
      cell(taskId, ARMS[0], rep, taskId !== "a" && rep === 0 ? "success" : "failure"),
      cell(taskId, ARMS[1], rep, taskId === "a" ? "success" : "failure")
    ]));
    const result = computeL2Attrition(cells, ARMS, { taskIds, reps: 3 });
    expect(result.success.identificationBoundsPp).toEqual([0, 0]);
    expect(result.success.conclusion).toBe("zero-for-all-completions");
    expect(result.tokenCensoring.conclusion).toBe("zero-for-all-completions");
  });

  it("keeps an exact tipping threshold of one impossible for strict positive lift", () => {
    const taskIds = Array.from({ length: 6 }, (_, index) => `task-${index}`);
    const cells = taskIds.flatMap((taskId, index) => [
      index < 5 ? cell(taskId, ARMS[0], 0, "success") : unknown(taskId, ARMS[0], 0),
      index < 2 ? cell(taskId, ARMS[1], 0, "success") : unknown(taskId, ARMS[1], 0)
    ]);
    const result = computeL2Attrition(cells, ARMS, { taskIds, reps: 1 });
    expect(result.success.sensitivity.tippingPoints[2]).toEqual({
      baselineMissingSuccessRate: 1,
      treatmentMissingSuccessRateMustExceed: 1,
      status: "positive-impossible"
    });
    expect(result.success.sensitivity.scenarios.find((entry) => entry.treatmentMissingSuccessRate === 1 && entry.baselineMissingSuccessRate === 1)?.deltaSuccessPp).toBe(0);
  });

  it("makes disjoint surviving replicates visible even when the original task remains comparable", () => {
    const result = computeL2Attrition([
      cell("a", ARMS[0], 0, "success"), unknown("a", ARMS[0], 1),
      unknown("a", ARMS[1], 0), cell("a", ARMS[1], 1, "failure"),
      cell("foreign", "hub-candidate", 99, "success")
    ], ARMS, { taskIds: ["a"], reps: 2 });
    expect(result.success.completeCase.deltaSuccessPp).toBe(100);
    expect(result.success.matchedRep).toEqual({ tasksCompared: 0, pairsCompared: 0, deltaSuccessPp: null });
    expect(result.success.identificationBoundsPp).toEqual([0, 100]);
    expect(result.success.conclusion).toBe("not-identified");
    expect(result.perArm.map((arm) => arm.returnedCells)).toEqual([2, 2]);
  });

  it("matches exhaustive binary completions and negates support endpoints when the contrast is reversed", () => {
    const cells = [
      cell("a", ARMS[0], 0, "success"), unknown("a", ARMS[0], 1),
      cell("a", ARMS[1], 0, "failure"), unknown("a", ARMS[1], 1),
      cell("b", ARMS[0], 0, "failure"), cell("b", ARMS[0], 1, "success"),
      unknown("b", ARMS[1], 0), cell("b", ARMS[1], 1, "success")
    ];
    const unknownCells = cells.filter((entry) => entry.outcome === "infra-failure");
    const completedDeltas: number[] = [];
    for (let mask = 0; mask < 2 ** unknownCells.length; mask += 1) {
      const completed = cells.map((entry) => {
        const index = unknownCells.indexOf(entry);
        const success = index < 0 ? entry.success : (mask & (1 << index)) !== 0;
        return { ...entry, outcome: success ? "success" as const : "failure" as const, success };
      });
      const treatmentSuccesses = completed.filter((entry) => entry.arm === ARMS[0] && entry.success).length;
      const baselineSuccesses = completed.filter((entry) => entry.arm === ARMS[1] && entry.success).length;
      completedDeltas.push(100 * (treatmentSuccesses / 4 - baselineSuccesses / 4));
    }
    const result = computeL2Attrition(cells, ARMS, { taskIds: ["a", "b"], reps: 2 });
    expect(result.success.identificationBoundsPp).toEqual([Math.min(...completedDeltas), Math.max(...completedDeltas)]);
    const reversed = computeL2Attrition(cells, [ARMS[1], ARMS[0]], { taskIds: ["a", "b"], reps: 2 });
    expect(reversed.success.identificationBoundsPp).toEqual([-result.success.identificationBoundsPp[1], -result.success.identificationBoundsPp[0]]);
    expect(reversed.success.operationalDeltaSuccessPp).toBe(-result.success.operationalDeltaSuccessPp);
  });
});

describe("L2 injected-token censoring bounds", () => {
  it("preserves exact token cancellation across unequal distributions without rounding away real small differences", () => {
    const taskIds = Array.from({ length: 10 }, (_, index) => `task-${index}`);
    const cells = taskIds.flatMap((taskId, index) => [
      cell(taskId, ARMS[0], 0, "failure", { ktokInjectedUncached: index < 3 ? 1 : 0 }),
      cell(taskId, ARMS[1], 0, "failure", { ktokInjectedUncached: index === 0 ? 3 : 0 })
    ]);
    const result = computeL2Attrition(cells, ARMS, { taskIds, reps: 1 });
    expect(result.tokenCensoring.deltaKtokUncached).toEqual({ lower: 0, upper: 0, lowerUnbounded: false, upperUnbounded: false });
    expect(result.tokenCensoring.plannedFrozenWeightUtility.lower).toBe(0);
    expect(result.tokenCensoring.conclusion).toBe("zero-for-all-completions");

    const tiny = computeL2Attrition([
      cell("a", ARMS[0], 0, "failure", { ktokInjectedUncached: 1e-16 }),
      cell("a", ARMS[1], 0, "failure")
    ], ARMS, { taskIds: ["a"], reps: 1 });
    expect(tiny.tokenCensoring.deltaKtokUncached.lower).toBe(1e-16);
    expect(tiny.tokenCensoring.plannedFrozenWeightUtility.lower).toBe(-1e-16);
    expect(tiny.tokenCensoring.conclusion).toBe("negative-for-all-completions");
  });

  it("keeps headline U null and exposes how an explicit missing-token cap can reverse an apparent advantage", () => {
    const cells = [
      cell("a", ARMS[0], 0, "success", { ktokInjectedUncached: 2, ktokInjectedCached: 1 }),
      cell("b", ARMS[0], 0, "success", { ktokInjectedUncached: undefined, ktokInjectedCached: 1 }),
      cell("a", ARMS[1], 0, "failure"), cell("b", ARMS[1], 0, "failure")
    ];
    const original = computeL2ArmContrast(cells, [...ARMS], { seed: 6, resamples: 20 });
    expect(original.deltaSuccessPp).toBe(100);
    expect(original.u).toBeNull();
    const unbounded = computeL2Attrition(cells, ARMS, { taskIds: ["a", "b"], reps: 1 });
    expect(unbounded.tokenCensoring.deltaKtokUncached).toEqual({ lower: 1, upper: null, lowerUnbounded: false, upperUnbounded: true });
    expect(unbounded.tokenCensoring.plannedFrozenWeightUtility).toEqual({ lower: null, upper: 98.9, lowerUnbounded: true, upperUnbounded: false });
    expect(unbounded.tokenCensoring.conclusion).toBe("not-identified");
    expect(unbounded.tokenCensoring.perArm[0].missingUncachedCells.map((entry) => entry.cellId)).toEqual(["b:hub-incumbent:r0"]);

    const lowCap = computeL2Attrition(cells, ARMS, {
      taskIds: ["a", "b"], reps: 1, tokenCaps: { uncachedKtok: 10, cachedKtok: 1, reason: "operator sensitivity scenario" }
    });
    expect(lowCap.tokenCensoring.plannedFrozenWeightUtility.lower).toBe(93.9);
    expect(lowCap.tokenCensoring.conclusion).toBe("positive-for-all-completions");
    const highCap = computeL2Attrition(cells, ARMS, {
      taskIds: ["a", "b"], reps: 1, tokenCaps: { uncachedKtok: 300, cachedKtok: 1, reason: "operator sensitivity scenario" }
    });
    expect(highCap.tokenCensoring.plannedFrozenWeightUtility.lower).toBe(-51.1);
    expect(highCap.tokenCensoring.conclusion).toBe("not-identified");
    expect(highCap.tokenCensoring.tokenCaps?.uncachedKtok).toBe(300);
    expect(computeL2ArmContrast(cells, [...ARMS], { seed: 6, resamples: 20 })).toEqual(original);
  });

  it("preserves the correct unbounded side for baseline-only gaps", () => {
    const result = computeL2Attrition([
      cell("a", ARMS[0], 0, "success", { ktokInjectedUncached: 1 }),
      cell("a", ARMS[1], 0, "failure", { ktokInjectedUncached: undefined })
    ], ARMS, { taskIds: ["a"], reps: 1 });
    expect(result.tokenCensoring.deltaKtokUncached).toEqual({ lower: null, upper: 1, lowerUnbounded: true, upperUnbounded: false });
    expect(result.tokenCensoring.plannedFrozenWeightUtility).toEqual({ lower: 99, upper: null, lowerUnbounded: false, upperUnbounded: true });
    expect(result.tokenCensoring.conclusion).toBe("positive-for-all-completions");
  });

  it("does not replace missing injected tokens with observed provider dollars or fabricate zero from invalid telemetry", () => {
    const result = computeL2Attrition([
      cell("a", ARMS[0], 0, "success", {
        ktokInjectedUncached: Number.NaN,
        ktokInjectedCached: Number.POSITIVE_INFINITY,
        agentUsage: { source: "claude-stream-json", costUsd: 0.05 }
      }),
      cell("a", ARMS[1], 0, "failure", { ktokInjectedUncached: -1 })
    ], ARMS, { taskIds: ["a"], reps: 1 });
    expect(result.tokenCensoring.perArm[0].observedBothCells).toBe(0);
    expect(result.tokenCensoring.perArm[1].observedUncachedCells).toBe(0);
    expect(result.tokenCensoring.plannedFrozenWeightUtility).toEqual({ lower: null, upper: null, lowerUnbounded: true, upperUnbounded: true });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("Infinity");
    expect(serialized).not.toContain("NaN");
    expect(JSON.parse(serialized).tokenCensoring.plannedFrozenWeightUtility.lowerUnbounded).toBe(true);
  });

  it("counts observed zero as coverage and retains the producer's estimated-token limitation", () => {
    const result = computeL2Attrition([
      cell("a", ARMS[0], 0, "success", { tokenAccounting: { completeness: "estimated", method: "bootstrap-only" } }),
      cell("a", ARMS[1], 0, "failure")
    ], ARMS, { taskIds: ["a"], reps: 1 });
    expect(result.tokenCensoring.perArm.map((arm) => arm.observedBothCells)).toEqual([1, 1]);
    expect(result.tokenCensoring.perArm[0].estimatedCells).toEqual(["a:hub-incumbent:r0"]);
    expect(result.tokenCensoring.plannedFrozenWeightUtility).toEqual({ lower: 100, upper: 100, lowerUnbounded: false, upperUnbounded: false });
  });

  it("refuses derived numeric overflow instead of serializing an infinite utility as a missing value", () => {
    expect(() => computeL2Attrition([
      cell("a", ARMS[0], 0, "success", { ktokInjectedUncached: Number.MAX_VALUE, ktokInjectedCached: Number.MAX_VALUE }),
      cell("a", ARMS[1], 0, "failure")
    ], ARMS, { taskIds: ["a"], reps: 1 })).toThrow(/finite reporting range/);
  });

  it("refuses impossible, nonfinite or unexplained token caps rather than trimming real observations", () => {
    const cells = [cell("a", ARMS[0], 0, "success", { ktokInjectedUncached: 2 }), cell("a", ARMS[1], 0, "failure")];
    for (const tokenCaps of [
      { uncachedKtok: 1, cachedKtok: 0, reason: "below observed" },
      { uncachedKtok: -1, cachedKtok: 0, reason: "negative" },
      { uncachedKtok: Number.POSITIVE_INFINITY, cachedKtok: 0, reason: "nonfinite" },
      { uncachedKtok: 2, cachedKtok: 0, reason: " " }
    ]) {
      expect(() => computeL2Attrition(cells, ARMS, { taskIds: ["a"], reps: 1, tokenCaps })).toThrow(/cap/i);
    }
    expect(() => computeL2Attrition(cells, ARMS, { taskIds: ["a"], reps: 1, tokenCaps: { uncachedKtok: 2, cachedKtok: 0, reason: "equals observed support" } })).not.toThrow();
  });
});

describe("L2 attrition coordinate admission", () => {
  const cells = [cell("a", ARMS[0], 0, "success"), cell("a", ARMS[1], 0, "failure")];

  it("refuses duplicate, foreign, out-of-plan and contradictory observations", () => {
    for (const observed of [
      [...cells, cells[0]!],
      [...cells, { ...cells[0]!, cellId: "duplicate-coordinate" }],
      [...cells, cell("foreign", ARMS[0], 0, "success")],
      [...cells, cell("a", ARMS[0], 1, "success")],
      [{ ...cells[0]!, success: false }, cells[1]!]
    ]) {
      expect(() => computeL2Attrition(observed, ARMS, { taskIds: ["a"], reps: 1 })).toThrow(/duplicate|plan|mismatch/);
    }
  });

  it("requires an explicit nonempty unique task and positive replicate plan", () => {
    for (const options of [{ taskIds: [], reps: 1 }, { taskIds: ["a", "a"], reps: 1 }, { taskIds: ["a"], reps: 0 }, { taskIds: ["a"], reps: 1.5 }]) {
      expect(() => computeL2Attrition(cells, ARMS, options)).toThrow(/population|plan/);
    }
    expect(() => computeL2Attrition(cells, [ARMS[0], ARMS[0]], { taskIds: ["a"], reps: 1 })).toThrow(/distinct/);
  });
});
