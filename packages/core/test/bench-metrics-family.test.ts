import { describe, expect, it } from "vitest";
import {
  computeBenchFamilyContrasts,
  type BenchFamilyContrastCell
} from "../src/bench-metrics.js";

const ARMS = ["hub-candidate", "hub-incumbent"] as const;

function cell(
  family: unknown,
  arm: string,
  success: boolean,
  ktokInjectedUncached?: number,
  ktokInjectedCached?: number
): BenchFamilyContrastCell {
  return {
    family,
    arm,
    success,
    ktokInjectedUncached,
    ktokInjectedCached
  };
}

describe("computeBenchFamilyContrasts", () => {
  describe("complete two-arm families", () => {
    it("emits per-arm counts and rates plus treatment-minus-baseline deltas", () => {
      const contrasts = computeBenchFamilyContrasts([
        cell("procedure", "hub-candidate", true, 3, 1),
        cell("procedure", "hub-candidate", true, 5, 2),
        cell("procedure", "hub-incumbent", true, 1, 0.25),
        cell("procedure", "hub-incumbent", false, 1, 0.75)
      ], ARMS);

      expect(contrasts).toEqual([{
        family: "procedure",
        arms: ARMS,
        perArm: {
          "hub-candidate": { cellCount: 2, successRate: 1 },
          "hub-incumbent": { cellCount: 2, successRate: 0.5 }
        },
        deltaSuccessPp: 50,
        deltaKtokUncached: 3,
        deltaKtokCached: 1
      }]);
    });

    it.each([
      {
        label: "0% treatment versus 100% baseline",
        treatment: [false, false],
        baseline: [true, true],
        expectedTreatmentRate: 0,
        expectedBaselineRate: 1,
        expectedDelta: -100
      },
      {
        label: "100% treatment versus 0% baseline",
        treatment: [true, true],
        baseline: [false, false],
        expectedTreatmentRate: 1,
        expectedBaselineRate: 0,
        expectedDelta: 100
      },
      {
        label: "both arms at 0%",
        treatment: [false, false],
        baseline: [false, false],
        expectedTreatmentRate: 0,
        expectedBaselineRate: 0,
        expectedDelta: 0
      },
      {
        label: "both arms at 100%",
        treatment: [true, true],
        baseline: [true, true],
        expectedTreatmentRate: 1,
        expectedBaselineRate: 1,
        expectedDelta: 0
      }
    ])("handles the $label boundary", ({
      treatment,
      baseline,
      expectedTreatmentRate,
      expectedBaselineRate,
      expectedDelta
    }) => {
      const [contrast] = computeBenchFamilyContrasts([
        ...treatment.map((success) => cell("conflict", ARMS[0], success, 1, 0)),
        ...baseline.map((success) => cell("conflict", ARMS[1], success, 1, 0))
      ], ARMS);

      expect(contrast?.perArm[ARMS[0]]?.successRate).toBe(expectedTreatmentRate);
      expect(contrast?.perArm[ARMS[1]]?.successRate).toBe(expectedBaselineRate);
      expect(contrast?.deltaSuccessPp).toBe(expectedDelta);
    });
  });

  describe("sparse and malformed family inputs", () => {
    it("returns an empty result for an empty cell list", () => {
      expect(computeBenchFamilyContrasts([], ARMS)).toEqual([]);
    });

    it("groups missing, blank, and literal unknown tags under unknown", () => {
      const contrasts = computeBenchFamilyContrasts([
        cell(undefined, ARMS[0], true, 2, 0),
        cell("UNKNOWN", ARMS[0], false, 2, 0),
        cell(null, ARMS[1], true, 1, 0),
        cell("   ", ARMS[1], false, 1, 0)
      ], ARMS);

      expect(contrasts).toEqual([{
        family: "unknown",
        arms: ARMS,
        perArm: {
          "hub-candidate": { cellCount: 2, successRate: 0.5 },
          "hub-incumbent": { cellCount: 2, successRate: 0.5 }
        },
        deltaSuccessPp: 0,
        deltaKtokUncached: 1,
        deltaKtokCached: 0
      }]);
    });

    it("represents a zero-cell arm and returns null deltas for a single-arm family", () => {
      const contrasts = computeBenchFamilyContrasts([
        cell("needle-retrieval", ARMS[1], true, 1.5, 0)
      ], ARMS);

      expect(contrasts).toEqual([{
        family: "needle-retrieval",
        arms: ARMS,
        perArm: {
          "hub-candidate": { cellCount: 0, successRate: null },
          "hub-incumbent": { cellCount: 1, successRate: 1 }
        },
        deltaSuccessPp: null,
        deltaKtokUncached: null,
        deltaKtokCached: null
      }]);
      expect(contrasts.some((contrast) =>
        Object.values(contrast).some((value) => typeof value === "number" && Number.isNaN(value))
      )).toBe(false);
    });
  });
});
