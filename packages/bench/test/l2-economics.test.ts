import { describe, expect, it } from "vitest";
import {
  computeL2Economics,
  type L2EconomicValuation,
  type L2EconomicsOptions
} from "../src/l2/economics.js";
import { computeL2ArmContrast } from "../src/l2/stats.js";
import type { L2ArmId, L2CellOutcome } from "../src/l2/types.js";

const arms: [L2ArmId, L2ArmId] = ["hub-incumbent", "hub-off"];

function cell(taskId: string, arm: L2ArmId, patch: Partial<L2CellOutcome> = {}): L2CellOutcome {
  const success = arm === arms[0];
  const rep = patch.rep ?? 0;
  return {
    cellId: `${taskId}:${arm}:r${rep}`,
    taskId, arm, rep, family: "fact-recall", stratum: "quality",
    outcome: success ? "success" : "failure", success,
    groundTruthReadObserved: null,
    agentUsage: { source: "claude-stream-json", costUsd: 1 },
    durationMs: 1000, retried: false, evidence: [],
    ktokInjectedUncached: arm === arms[0] ? 1 : 0,
    ktokInjectedCached: 0,
    promptDelivery: {
      renderer: arm === arms[0] ? "shipping" : "none",
      injectedChars: 0, injectedTokens: 0, promptChars: 100, promptTokens: 25
    },
    ...patch
  };
}

function fixture(count = 8, patch?: (index: number, arm: L2ArmId) => Partial<L2CellOutcome>): L2CellOutcome[] {
  return Array.from({ length: count }, (_, index) => arms.map((arm) => cell(`task-${index}`, arm, patch?.(index, arm)))).flat();
}

function options(cells: readonly L2CellOutcome[], extra: Partial<L2EconomicsOptions> = {}): L2EconomicsOptions {
  return {
    seed: 47, resamples: 2000, expectedReps: 1,
    plannedTaskIds: [...new Set(cells.filter((row) => arms.includes(row.arm)).map((row) => row.taskId))],
    ...extra
  };
}

function valuation(id: string, successValueUsd: number, time = 0, context = 0): L2EconomicValuation {
  return { id, successValueUsd, latencyValueUsdPerSecond: time, contextValueUsdPerKtok: context };
}

describe("L2 observed economics and operator valuations", () => {
  it("separates point Pareto tradeoffs from operator-dependent net value and gives a dimensional break-even", () => {
    const cells = fixture(8, (_, arm) => ({
      agentUsage: { source: "claude-stream-json", costUsd: arm === arms[0] ? 2 : 1 },
      durationMs: arm === arms[0] ? 2000 : 1000,
      promptDelivery: { renderer: "shipping", injectedChars: 0, injectedTokens: arm === arms[0] ? 1000 : 0, promptChars: 100, promptTokens: 25 }
    }));
    const result = computeL2Economics(cells, arms, options(cells, {
      valuations: [valuation("cheap-success", 0.5), valuation("valuable-success", 2), valuation("time-and-context", 5, 1, 2)]
    }));
    expect(result.metrics.observedCostUsd.delta).toBe(1);
    expect(result.metrics.agentDurationSeconds.delta).toBe(1);
    expect(result.metrics.firstTurnInjectedKtok.delta).toBe(1);
    expect(result.pareto.point).toBe("tradeoff");
    expect(result.pareto.uncertainty).toBe("inconclusive");
    expect(result.valuations.map((row) => row.netValueUsdPerTask)).toEqual([-0.5, 1, 1]);
    expect(result.valuations.map((row) => row.conclusion)).toEqual(["negative", "positive", "positive"]);
    expect(result.valuations[0]!.breakEven).toEqual({
      advantageWhen: "above-threshold", thresholdUsdPerSuccess: 1, thresholdCi90: [1, 1], uncertainty: "bounded"
    });
    expect(result.valuations[2]!.breakEven.thresholdUsdPerSuccess).toBe(4);
    expect(result.sensitivity.point).toBe("valuation-dependent-or-tied");
    expect(result.sensitivity.uncertainty).toBe("not-established");
    expect(result.valuationSource).toBe("operator-supplied");
  });

  it("reports measured four-axis dominance separately from simultaneous uncertainty support", () => {
    const cells = fixture(8, (_, arm) => ({
      agentUsage: { source: "claude-stream-json", costUsd: arm === arms[0] ? 1 : 2 },
      durationMs: arm === arms[0] ? 1000 : 2000
    }));
    const result = computeL2Economics(cells, arms, options(cells));
    expect(result.pareto.point).toBe("treatment-dominates");
    expect(result.pareto.uncertainty).toBe("treatment-dominance-supported");
    expect(result.pareto.simultaneousCi90.successPp).toEqual([100, 100]);
    expect(result.sensitivity.uncertainty).toBe("positive-throughout-grid");
    const reversed = computeL2Economics(cells, [arms[1], arms[0]], options(cells));
    expect(reversed.pareto.point).toBe("baseline-dominates");
    expect(reversed.pareto.uncertainty).toBe("baseline-dominance-supported");
  });

  it("preserves useful success, latency, and context views when dollars were never observed", () => {
    const cells = fixture(8, (_, arm) => ({
      agentUsage: { source: "codex-jsonl", inputTokens: 20_000, outputTokens: 500 },
      durationMs: arm === arms[0] ? 500 : 1000
    }));
    const result = computeL2Economics(cells, arms, options(cells));
    expect(result.metrics.successPp.delta).toBe(100);
    expect(result.metrics.agentDurationSeconds.delta).toBe(-0.5);
    expect(result.metrics.firstTurnInjectedKtok.delta).toBe(0);
    expect(result.metrics.observedCostUsd).toMatchObject({ evidence: "unobserved", delta: null, ci90: null });
    expect(result.cohort.jointTaskIds).toEqual([]);
    expect(result.pareto.point).toBe("unavailable");
    expect(result.valuations.every((row) => row.netValueUsdPerTask === null && row.conclusion === "insufficient-evidence")).toBe(true);
    expect(result.sensitivity.uncertainty).toBe("not-established");
  });

  it("requires every replicate's observed cost and never averages a partially priced task-arm", () => {
    const cells = fixture().flatMap((row) => [row, { ...row, cellId: `${row.taskId}:${row.arm}:r1`, rep: 1 }]);
    const gap = cells.find((row) => row.taskId === "task-0" && row.arm === arms[0] && row.rep === 1)!;
    gap.agentUsage = { source: "unavailable" };
    const result = computeL2Economics(cells, arms, options(cells, { expectedReps: 2 }));
    expect(result.metrics.observedCostUsd.taskIds).toHaveLength(7);
    expect(result.metrics.observedCostUsd.gapCellIds).toEqual([gap.cellId]);
    expect(result.metrics.observedCostUsd.evidence).toBe("partial");
    expect(result.cohort.jointExcludedTaskIds).toEqual(["task-0"]);
    expect(result.pareto.uncertainty).toBe("insufficient-evidence");
    expect(result.valuations.every((row) => row.conclusion === "insufficient-evidence")).toBe(true);
  });

  it("uses recorded zero dollars and available sources, while unavailable, negative, and nonfinite costs remain gaps", () => {
    const cells = fixture(8, (index, arm) => ({
      agentUsage: { source: index % 2 === 0 ? "claude-stream-json" : "codex-stdout", costUsd: arm === arms[0] ? 0 : 1 }
    }));
    expect(computeL2Economics(cells, arms, options(cells)).metrics.observedCostUsd).toMatchObject({ evidence: "complete", delta: -1 });
    cells[0]!.agentUsage = { source: "unavailable", costUsd: 0 };
    cells[2]!.agentUsage = { source: "claude-stream-json", costUsd: -1 };
    cells[4]!.agentUsage = { source: "claude-stream-json", costUsd: Number.NaN };
    const result = computeL2Economics(cells, arms, options(cells));
    expect(result.metrics.observedCostUsd.taskIds).toHaveLength(5);
    expect(result.metrics.observedCostUsd.gapCellIds).toHaveLength(3);
    expect(result.metrics.successPp.taskIds).toHaveLength(8);
  });

  it("treats retry spend as an unattested subtotal even when its recorded cost is zero", () => {
    const cells = fixture();
    cells[0]!.retried = true;
    cells[0]!.agentUsage = { source: "claude-stream-json", costUsd: 0 };
    const result = computeL2Economics(cells, arms, options(cells));
    expect(result.cohort.retryCostCompletenessUnknownCellIds).toEqual([cells[0]!.cellId]);
    expect(result.metrics.observedCostUsd.gapCellIds).toContain(cells[0]!.cellId);
    expect(result.metrics.agentDurationSeconds.evidence).toBe("complete");
    expect(result.pareto.uncertainty).toBe("insufficient-evidence");
  });

  it("does not borrow a pooled success win for the smaller population with complete economics", () => {
    const cells = fixture(8, (index, arm) => ({
      success: index === 0 && arm === arms[0],
      outcome: index === 0 && arm === arms[0] ? "success" : "failure",
      agentUsage: index === 0 && arm === arms[0] ? { source: "unavailable" }
        : { source: "claude-stream-json", costUsd: arm === arms[0] ? 2 : 1 }
    }));
    const result = computeL2Economics(cells, arms, options(cells, { valuations: [valuation("valuable", 1000)] }));
    expect(result.metrics.successPp.delta).toBe(12.5);
    expect(result.pareto.deltas.successPp).toBe(0);
    expect(result.valuations[0]!.netValueUsdPerTask).toBe(-1);
    expect(result.valuations[0]!.conclusion).toBe("insufficient-evidence");
    expect(result.valuations[0]!.taskIds).toEqual(result.pareto.taskIds);
  });

  it("uses the intersection of cost/context cohorts and never assumes unmeasured hub-off delivery was zero", () => {
    const cells = fixture();
    cells[0]!.agentUsage = undefined;
    const contextGap = cells.find((row) => row.taskId === "task-1" && row.arm === "hub-off")!;
    contextGap.promptDelivery = undefined;
    const result = computeL2Economics(cells, arms, options(cells));
    expect(result.metrics.observedCostUsd.taskIds).toHaveLength(7);
    expect(result.metrics.firstTurnInjectedKtok.taskIds).toHaveLength(7);
    expect(result.metrics.firstTurnInjectedKtok.gapCellIds).toEqual([contextGap.cellId]);
    expect(result.cohort.jointTaskIds).toHaveLength(6);
    expect(result.cohort.jointExcludedTaskIds).toEqual(["task-0", "task-1"]);
    expect(result.sensitivity.uncertainty).toBe("not-established");
  });

  it.each([
    [0, "any-nonnegative-value"], [1, "tie-at-every-value"], [2, "no-nonnegative-value"]
  ] as const)("handles zero success lift with treatment cost %s without inventing a finite success break-even", (cost, expected) => {
    const cells = fixture(8, (_, arm) => ({
      success: true, outcome: "success",
      agentUsage: { source: "claude-stream-json", costUsd: arm === arms[0] ? cost : 1 }
    }));
    const result = computeL2Economics(cells, arms, options(cells, { valuations: [valuation("value", 10)] }));
    expect(result.valuations[0]!.breakEven).toEqual({
      advantageWhen: expected, thresholdUsdPerSuccess: null, thresholdCi90: null, uncertainty: "zero-observed-success-lift"
    });
  });

  it("explains cheaper but less successful treatment as an upper bound on acceptable success value", () => {
    const cells = fixture(8, (_, arm) => ({
      success: arm === arms[1], outcome: arm === arms[1] ? "success" : "failure",
      agentUsage: { source: "claude-stream-json", costUsd: arm === arms[0] ? 1 : 3 }
    }));
    const result = computeL2Economics(cells, arms, options(cells, { valuations: [valuation("low", 1), valuation("high", 3)] }));
    expect(result.pareto.point).toBe("tradeoff");
    expect(result.valuations.map((row) => row.netValueUsdPerTask)).toEqual([1, -1]);
    expect(result.valuations[0]!.breakEven).toEqual({
      advantageWhen: "below-threshold", thresholdUsdPerSuccess: 2, thresholdCi90: [2, 2], uncertainty: "bounded"
    });
  });

  it("withholds a bounded threshold when uncertainty admits zero or negative success lift", () => {
    const cells = fixture(8, (index, arm) => {
      const success = index < 5 ? arm === arms[0] : arm === arms[1];
      return { success, outcome: success ? "success" : "failure", agentUsage: { source: "claude-stream-json", costUsd: arm === arms[0] ? 2 : 1 } };
    });
    const result = computeL2Economics(cells, arms, options(cells, { valuations: [valuation("value", 10)] }));
    expect(result.pareto.deltas.successPp).toBe(25);
    expect(result.valuations[0]!.breakEven).toMatchObject({
      thresholdUsdPerSuccess: 4, thresholdCi90: null, uncertainty: "success-denominator-crosses-zero"
    });
    expect(result.valuations[0]!.conclusion).toBe("inconclusive");
  });

  it("keeps success/cost covariance by resampling complete task vectors for net-value uncertainty", () => {
    const cells = fixture(8, (index, arm) => ({
      success: index % 2 === 0 && arm === arms[0],
      outcome: index % 2 === 0 && arm === arms[0] ? "success" : "failure",
      agentUsage: { source: "claude-stream-json", costUsd: index % 2 === 0 && arm === arms[0] ? 3 : 1 }
    }));
    const result = computeL2Economics(cells, arms, options(cells, { valuations: [valuation("exact-trade", 2)] }));
    expect(result.valuations[0]!.netValueUsdPerTask).toBe(0);
    expect(result.valuations[0]!.simultaneousCi90).toEqual([0, 0]);
    expect(result.valuations[0]!.conclusion).toBe("inconclusive");
  });

  it("does not turn a sparse or under-resampled degenerate interval into evidence", () => {
    const sparse = fixture(1);
    const sparseResult = computeL2Economics(sparse, arms, options(sparse));
    expect(sparseResult.pareto.point).toBe("treatment-dominates");
    expect(sparseResult.pareto.uncertainty).toBe("insufficient-evidence");
    expect(sparseResult.valuations[0]!.conclusion).toBe("insufficient-evidence");
    const cells = fixture();
    const unresolved = computeL2Economics(cells, arms, options(cells, { resamples: 10 }));
    expect(unresolved.pareto.uncertainty).toBe("insufficient-evidence");
    expect(unresolved.sensitivity.reasons.join(" ")).toContain("resamples");
    const disabled = computeL2Economics(cells, arms, options(cells, { resamples: 0 }));
    expect(disabled.metrics.successPp.ci90).toBeNull();
    expect(disabled.valuations[0]!.simultaneousCi90).toBeNull();
  });

  it("separates a positive point Pareto result from an uncertain success population", () => {
    const cells = fixture(8, (index, arm) => {
      const success = index < 5 ? arm === arms[0] : arm === arms[1];
      return { success, outcome: success ? "success" : "failure", agentUsage: { source: "claude-stream-json", costUsd: arm === arms[0] ? 1 : 2 } };
    });
    const result = computeL2Economics(cells, arms, options(cells));
    expect(result.pareto.point).toBe("treatment-dominates");
    expect(result.pareto.uncertainty).toBe("inconclusive");
    expect(result.pareto.simultaneousCi90.successPp![0]).toBeLessThan(0);
  });
});

describe("L2 economics cohort and estimator boundaries", () => {
  it("names infrastructure loss even when the observed complete cases all look favorable", () => {
    const cells = fixture(9);
    cells[0] = { ...cells[0]!, outcome: "infra-failure", success: false };
    const result = computeL2Economics(cells, arms, options(cells));
    expect(result.cohort.infraFailureCellIds).toEqual([cells[0]!.cellId]);
    expect(result.cohort.unpairedTaskIds).toEqual(["task-0"]);
    expect(result.cohort.jointTaskIds).toHaveLength(8);
    expect(result.metrics.successPp.delta).toBe(100);
    expect(result.cohort.planComplete).toBe(false);
    expect(result.pareto.uncertainty).toBe("insufficient-evidence");
  });

  it("exposes missing planned tasks/replicates and refuses an undeclared plan as complete evidence", () => {
    const cells = fixture();
    const result = computeL2Economics(cells, arms, options(cells, { plannedTaskIds: [...options(cells).plannedTaskIds!, "never-started"], expectedReps: 2 }));
    expect(result.cohort.unpairedTaskIds).toEqual(["never-started"]);
    expect(result.cohort.missingCoordinates).toHaveLength(20);
    expect(result.cohort.missingCoordinates).toContain("never-started:hub-off:r0");
    expect(result.pareto.uncertainty).toBe("insufficient-evidence");
    const undeclared = computeL2Economics(cells, arms, { seed: 47, resamples: 1000 });
    expect(undeclared.cohort.plannedTaskIds).toBeNull();
    expect(undeclared.metrics.successPp.delta).toBe(100);
    expect(undeclared.sensitivity.uncertainty).toBe("not-established");
  });

  it("ignores unrelated arms and exposes unexpected tasks without admitting them to the planned cohort", () => {
    const cells = fixture();
    const planned = options(cells);
    const unrelated = cell("foreign-arm", "hub-candidate", { outcome: "infra-failure", success: false, promptDelivery: undefined });
    const extra = arms.map((arm) => cell("unexpected", arm));
    const result = computeL2Economics([...cells, unrelated, ...extra], arms, planned);
    expect(result.cohort.infraFailureCellIds).toEqual([]);
    expect(result.cohort.unexpectedTaskIds).toEqual(["unexpected"]);
    expect(result.metrics.successPp.taskIds).toHaveLength(8);
    expect(result.cohort.planComplete).toBe(false);
  });

  it("weights tasks equally even when observed replicate counts differ", () => {
    const cells = [
      ...arms.map((arm) => cell("one-rep", arm)),
      ...Array.from({ length: 10 }, (_, rep) => arms.map((arm) => cell("ten-reps", arm, { rep, success: false, outcome: "failure" }))).flat()
    ];
    const result = computeL2Economics(cells, arms, { seed: 47, resamples: 100 });
    expect(result.metrics.successPp.delta).toBe(50);
    expect(result.pareto.deltas.successPp).toBe(50);
  });

  it("is deterministic under input permutation and leaves frozen U and source cells unchanged", () => {
    const cells = fixture(8, (index, arm) => ({ agentUsage: { source: "claude-stream-json", costUsd: index + (arm === arms[0] ? 1 : 0) } }));
    const saved = structuredClone(cells);
    const frozenBefore = computeL2ArmContrast(cells, arms, { seed: 47, resamples: 100 });
    const result = computeL2Economics(cells, arms, options(cells));
    expect(computeL2Economics([...cells].reverse(), arms, options(cells))).toEqual(result);
    expect(cells).toEqual(saved);
    expect(computeL2ArmContrast(cells, arms, { seed: 47, resamples: 100 })).toEqual(frozenBefore);
    expect(result.role).toBe("diagnostic-only");
    expect("u" in result).toBe(false);
    expect("promotion" in result).toBe(false);
  });

  it("validates malformed preferences and duplicate coordinates rather than manufacturing evidence", () => {
    const cells = fixture();
    expect(() => computeL2Economics(cells, arms, options(cells, { valuations: [valuation("bad", -1)] }))).toThrow(/nonnegative/);
    expect(() => computeL2Economics(cells, arms, options(cells, { valuations: [valuation("bad", Infinity)] }))).toThrow(/nonnegative/);
    expect(() => computeL2Economics(cells, arms, options(cells, { valuations: [valuation("repeat", 1), valuation("repeat", 2)] }))).toThrow(/unique/);
    expect(() => computeL2Economics([...cells, { ...cells[0]!, cellId: "different-id" }], arms, options(cells))).toThrow(/coordinates/);
    expect(() => computeL2Economics(cells, arms, options(cells, { resamples: 1.5 }))).toThrow(/resamples/);
    expect(() => computeL2Economics(cells, arms, options(cells, { minTasksForConclusion: 1 }))).toThrow(/at least 2/);
  });

  it("keeps representable finite extremes finite without overflowing raw means or success-percentage scaling", () => {
    const cells = fixture(8, () => ({ agentUsage: { source: "claude-stream-json", costUsd: 1e308 } }))
      .flatMap((row) => [row, { ...row, cellId: `${row.taskId}:${row.arm}:r1`, rep: 1 }]);
    const result = computeL2Economics(cells, arms, options(cells, {
      expectedReps: 2, valuations: [valuation("large-finite-value", 1e308)]
    }));
    expect(result.metrics.observedCostUsd.treatmentMean).toBe(1e308);
    expect(result.metrics.observedCostUsd.delta).toBe(0);
    expect(result.valuations[0]!.netValueUsdPerTask).toBe(1e308);
    expect(JSON.parse(JSON.stringify(result)).valuations[0].netValueUsdPerTask).toBe(1e308);
  });

  it("fails explicitly when finite preferences or a tiny break-even denominator overflow derived arithmetic", () => {
    const timeCells = fixture(8, (_, arm) => ({ durationMs: arm === arms[0] ? 3000 : 1000 }));
    expect(() => computeL2Economics(timeCells, arms, options(timeCells, {
      valuations: [valuation("overflowing-time", 1, 1e308)]
    }))).toThrow(/derived.*finite numeric range/);
    const thresholdCells = fixture(8, (index, arm) => ({
      success: index < 4 && arm === arms[0],
      outcome: index < 4 && arm === arms[0] ? "success" : "failure",
      agentUsage: { source: "claude-stream-json", costUsd: arm === arms[0] ? 1e308 : 0 }
    }));
    expect(() => computeL2Economics(thresholdCells, arms, options(thresholdCells, {
      valuations: [valuation("overflowing-threshold", 1)]
    }))).toThrow(/derived.*finite numeric range/);
  });

  it("does not claim robustness over an empty operator grid", () => {
    const cells = fixture();
    const result = computeL2Economics(cells, arms, options(cells, { valuations: [] }));
    expect(result.valuations).toEqual([]);
    expect(result.sensitivity.point).toBe("unavailable");
    expect(result.sensitivity.uncertainty).toBe("not-established");
  });
});
