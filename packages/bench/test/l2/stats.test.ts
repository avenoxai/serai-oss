import { describe, expect, it } from "vitest";
import type { L2ArmId, L2CellOutcome } from "../../src/l2/types.js";
import { computeL2ArmContrast, mulberry32, percentile, signFlipPValue } from "../../src/l2/stats.js";

function cell(overrides: Partial<L2CellOutcome> & Pick<L2CellOutcome, "cellId" | "taskId" | "arm" | "rep">): L2CellOutcome {
  return {
    family: "fact-recall",
    stratum: "quality",
    outcome: "failure",
    success: false,
    durationMs: 1,
    retried: false,
    evidence: [],
    ...overrides,
    groundTruthReadObserved: overrides.groundTruthReadObserved ?? null
  };
}

function scoredCell(
  taskId: string,
  arm: L2ArmId,
  rep: number,
  success: boolean,
  tokens: { uncached?: number; cached?: number } = { uncached: 0, cached: 0 }
): L2CellOutcome {
  return cell({
    cellId: `${taskId}:${arm}:r${rep}`,
    taskId,
    arm,
    rep,
    outcome: success ? "success" : "failure",
    success,
    ktokInjectedUncached: tokens.uncached,
    ktokInjectedCached: tokens.cached
  });
}

function bruteForceSignFlipP(deltas: number[]): number {
  const observed = Math.abs(deltas.reduce((sum, delta) => sum + delta, 0) / deltas.length);
  let count = 0;
  const total = 2 ** deltas.length;
  for (let mask = 0; mask < total; mask += 1) {
    const signedMean =
      deltas.reduce((sum, delta, index) => sum + (mask & (1 << index) ? delta : -delta), 0) / deltas.length;
    if (Math.abs(signedMean) >= observed) {
      count += 1;
    }
  }
  return count / total;
}

describe("mulberry32", () => {
  it("pins the standard algorithm for a known seed", () => {
    const rng = mulberry32(123456789);
    expect(Array.from({ length: 5 }, () => Number(rng().toFixed(12)))).toEqual([
      0.257790743839,
      0.970772111556,
      0.785328014288,
      0.206164579839,
      0.303071887465
    ]);
  });
});

describe("computeL2ArmContrast", () => {
  it("computes task-macro success, exact sign-flip p, and exclusions while invalidating partial pricing", () => {
    const cells: L2CellOutcome[] = [
      scoredCell("task-a", "hub-incumbent", 0, true, { uncached: 4, cached: 1 }),
      scoredCell("task-a", "hub-incumbent", 1, true, { uncached: 6, cached: 1 }),
      scoredCell("task-a", "hub-off", 0, true, { uncached: 0, cached: 0 }),
      scoredCell("task-a", "hub-off", 1, false, { uncached: 0, cached: 0 }),
      scoredCell("task-b", "hub-incumbent", 0, true, { uncached: 2, cached: 0.25 }),
      scoredCell("task-b", "hub-incumbent", 1, true, { uncached: 4, cached: 0.75 }),
      scoredCell("task-b", "hub-off", 0, true, { uncached: 0, cached: 0 }),
      scoredCell("task-b", "hub-off", 1, false, { uncached: 0, cached: 0 }),
      scoredCell("task-c", "hub-incumbent", 0, true, { uncached: 3, cached: 2 }),
      scoredCell("task-c", "hub-incumbent", 1, false, { cached: 2 }),
      scoredCell("task-c", "hub-off", 0, true, { uncached: 0, cached: 0 }),
      scoredCell("task-c", "hub-off", 1, false, { uncached: 0, cached: 0 }),
      cell({
        cellId: "task-c:hub-off:r2-infra",
        taskId: "task-c",
        arm: "hub-off",
        rep: 2,
        outcome: "infra-failure",
        success: false
      })
    ];

    const contrast = computeL2ArmContrast(cells, ["hub-incumbent", "hub-off"], { seed: 42, resamples: 200 });

    expect(contrast.tasksCompared).toBe(3);
    expect(contrast.deltaSuccessPp).toBeCloseTo(100 / 3, 12);
    expect(contrast.signFlipExact).toBe(true);
    expect(contrast.signFlipP).toBe(bruteForceSignFlipP([0.5, 0.5, 0]));
    expect(contrast.deltaKtokUncached).toBe(4);
    expect(contrast.deltaKtokCached).toBeCloseTo(7 / 6, 12);
    expect(contrast.tokenEvidence).toBe("partial");
    expect(contrast.tokenEvidenceTasks).toEqual({
      compared: 3,
      withUncachedDelta: 2,
      withCachedDelta: 3,
      withBothDeltas: 2
    });
    expect(contrast.u).toBeNull();
    expect(contrast.uCi90).toBeNull();
    expect(contrast.excludedCells).toEqual(["task-c:hub-off:r2-infra"]);
    expect(contrast.tokenGapCells).toEqual(["task-c:hub-incumbent:r1"]);
  });

  it("uses deterministic bootstrap streams and changes draws with the seed", () => {
    const cells = [
      scoredCell("task-a", "hub-incumbent", 0, true, { uncached: 1, cached: 0 }),
      scoredCell("task-a", "hub-off", 0, false, { uncached: 0, cached: 0 }),
      scoredCell("task-b", "hub-incumbent", 0, false, { uncached: 2, cached: 1 }),
      scoredCell("task-b", "hub-off", 0, false, { uncached: 0, cached: 0 }),
      scoredCell("task-c", "hub-incumbent", 0, true, { uncached: 3, cached: 2 }),
      scoredCell("task-c", "hub-off", 0, true, { uncached: 0, cached: 0 })
    ];

    const first = computeL2ArmContrast(cells, ["hub-incumbent", "hub-off"], { seed: 7, resamples: 5 });
    const repeat = computeL2ArmContrast(cells, ["hub-incumbent", "hub-off"], { seed: 7, resamples: 5 });
    const different = computeL2ArmContrast(cells, ["hub-incumbent", "hub-off"], { seed: 8, resamples: 5 });

    expect(first.deltaSuccessPpCi90).toEqual(repeat.deltaSuccessPpCi90);
    expect(first.uCi90).toEqual(repeat.uCi90);
    expect(first.uCi90).not.toEqual(different.uCi90);
  });

  it("uses default bootstrap resamples with ordered bounds containing the point estimate", () => {
    const cells = [
      scoredCell("task-a", "hub-incumbent", 0, true, { uncached: 1, cached: 0 }),
      scoredCell("task-a", "hub-off", 0, false, { uncached: 0, cached: 0 }),
      scoredCell("task-b", "hub-incumbent", 0, false, { uncached: 2, cached: 1 }),
      scoredCell("task-b", "hub-off", 0, false, { uncached: 0, cached: 0 }),
      scoredCell("task-c", "hub-incumbent", 0, true, { uncached: 3, cached: 2 }),
      scoredCell("task-c", "hub-off", 0, true, { uncached: 0, cached: 0 })
    ];

    const contrast = computeL2ArmContrast(cells, ["hub-incumbent", "hub-off"], { seed: 77 });

    expect(contrast.u).not.toBeNull();
    expect(contrast.uCi90).not.toBeNull();
    if (contrast.u === null || contrast.uCi90 === null) throw new Error("complete token evidence must produce U");
    expect(contrast.deltaSuccessPpCi90[0]).toBeLessThanOrEqual(contrast.deltaSuccessPpCi90[1]);
    expect(contrast.uCi90[0]).toBeLessThanOrEqual(contrast.uCi90[1]);
    expect(contrast.deltaSuccessPp).toBeGreaterThanOrEqual(contrast.deltaSuccessPpCi90[0]);
    expect(contrast.deltaSuccessPp).toBeLessThanOrEqual(contrast.deltaSuccessPpCi90[1]);
    expect(contrast.u).toBeGreaterThanOrEqual(contrast.uCi90[0]);
    expect(contrast.u).toBeLessThanOrEqual(contrast.uCi90[1]);
  });

  it("keeps success comparison while dropping token gaps from token means only", () => {
    const cells = [
      scoredCell("task-a", "hub-candidate", 0, true, { uncached: 5, cached: 1 }),
      scoredCell("task-a", "hub-incumbent", 0, false, { uncached: 2, cached: 0.5 }),
      scoredCell("task-b", "hub-candidate", 0, true, {}),
      scoredCell("task-b", "hub-incumbent", 0, true, { uncached: 0, cached: 0 })
    ];

    const contrast = computeL2ArmContrast(cells, ["hub-candidate", "hub-incumbent"], { seed: 9, resamples: 20 });

    expect(contrast.tasksCompared).toBe(2);
    expect(contrast.deltaSuccessPp).toBe(50);
    expect(contrast.deltaKtokUncached).toBe(3);
    expect(contrast.deltaKtokCached).toBe(0.5);
    expect(contrast.tokenGapCells).toEqual(["task-b:hub-candidate:r0"]);
    expect(contrast.tokenEvidence).toBe("partial");
    expect(contrast.u).toBeNull();
    expect(contrast.uCi90).toBeNull();
    expect(contrast.tokenEvidenceTasks).toEqual({
      compared: 2,
      withUncachedDelta: 1,
      withCachedDelta: 1,
      withBothDeltas: 1
    });
  });

  it("labels wholly unknown token deltas missing while invalidating token utility", () => {
    const cells = [
      scoredCell("task-a", "hub-candidate", 0, true, {}),
      scoredCell("task-a", "hub-incumbent", 0, false, {}),
      scoredCell("task-b", "hub-candidate", 0, true, {}),
      scoredCell("task-b", "hub-incumbent", 0, true, {})
    ];

    const contrast = computeL2ArmContrast(cells, ["hub-candidate", "hub-incumbent"], { seed: 19, resamples: 20 });

    expect(contrast).toMatchObject({
      deltaSuccessPp: 50,
      deltaKtokUncached: null,
      deltaKtokCached: null,
      u: null,
      uCi90: null,
      tokenEvidence: "missing",
      tokenEvidenceTasks: {
        compared: 2,
        withUncachedDelta: 0,
        withCachedDelta: 0,
        withBothDeltas: 0
      }
    });
  });

  it("reports degenerate zero-variance contrasts as p=1 with collapsed CIs", () => {
    const cells = [
      scoredCell("task-a", "hub-incumbent", 0, true, { uncached: 0, cached: 0 }),
      scoredCell("task-a", "hub-off", 0, true, { uncached: 0, cached: 0 }),
      scoredCell("task-b", "hub-incumbent", 0, false, { uncached: 0, cached: 0 }),
      scoredCell("task-b", "hub-off", 0, false, { uncached: 0, cached: 0 })
    ];

    const contrast = computeL2ArmContrast(cells, ["hub-incumbent", "hub-off"], { seed: 1, resamples: 30 });

    expect(contrast.signFlipP).toBe(1);
    expect(contrast.deltaSuccessPpCi90).toEqual([0, 0]);
    expect(contrast.uCi90).toEqual([0, 0]);
  });

  it("throws on empty contrasts", () => {
    expect(() =>
      computeL2ArmContrast([scoredCell("task-a", "hub-incumbent", 0, true)], ["hub-incumbent", "hub-off"], {
        seed: 1
      })
    ).toThrow(/L2 contrast has no comparable tasks/);
  });

  it("names the starved arm and its first infra-failure evidence on an empty contrast", () => {
    const cells = [
      scoredCell("task-a", "hub-off", 0, true),
      cell({
        cellId: "task-a:hub-incumbent:r0",
        taskId: "task-a",
        arm: "hub-incumbent",
        rep: 0,
        outcome: "infra-failure",
        evidence: ["bootstrap failed: Supabase retrieval requires GEMINI_API_KEY"]
      })
    ];

    expect(() => computeL2ArmContrast(cells, ["hub-incumbent", "hub-off"], { seed: 1 })).toThrow(
      /comparable cells by arm: hub-incumbent=0, hub-off=1.*infra-failure cells by arm: hub-incumbent=1, hub-off=0.*empty arm: hub-incumbent.*Supabase retrieval requires GEMINI_API_KEY/s
    );
  });

  it("falls back to seeded Monte Carlo sign-flips above the exact task bound", () => {
    const deltas = Array.from({ length: 21 }, (_, index) => (index % 3 === 0 ? 0.5 : -0.25));
    const result = signFlipPValue(deltas, 123);

    expect(result.exact).toBe(false);
    expect(result.p).toBeGreaterThanOrEqual(0);
    expect(result.p).toBeLessThanOrEqual(1);
  });
});

describe("percentile", () => {
  it("uses linear interpolation between adjacent order statistics", () => {
    expect(percentile([0, 10, 20, 30], 0.25)).toBe(7.5);
  });
});
