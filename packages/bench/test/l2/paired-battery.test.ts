import { describe, expect, it } from "vitest";

import {
  buildL2PairedBatteryArtifact,
  L2_PAIRED_BATTERY_DETERMINISM_ERROR,
  L2_PAIRED_BATTERY_INPUT_ERROR
} from "../../src/l2/paired-battery.js";
import type {
  L2ArmId,
  L2CellOutcome,
  L2RunReport,
  L2TaskFamily
} from "../../src/l2/types.js";

const corpusHash = "a".repeat(64);

function cell(input: {
  arm: L2ArmId;
  taskId: string;
  family: L2TaskFamily;
  rep: number;
  success: boolean;
  groundTruthReadObserved?: boolean;
  ktok?: number;
}): L2CellOutcome {
  return {
    cellId: `${input.taskId}:${input.arm}:r${input.rep}`,
    taskId: input.taskId,
    family: input.family,
    stratum: "quality",
    arm: input.arm,
    rep: input.rep,
    outcome: input.success ? "success" : "failure",
    success: input.success,
    groundTruthReadObserved: input.groundTruthReadObserved ?? false,
    ktokInjectedUncached: input.ktok ?? 1,
    ktokInjectedCached: 0,
    durationMs: 1,
    retried: false,
    evidence: []
  };
}

function report(input: {
  arm: "hub-incumbent" | "hub-candidate";
  seed?: number;
  digest?: string;
  cells: L2CellOutcome[];
}): L2RunReport {
  return {
    runId: `run-${input.arm}`,
    batteryVersion: "battery-v10",
    batteryDigest: input.digest ?? corpusHash,
    statsVersion: "stats-v1",
    seed: input.seed ?? 7,
    reps: 1,
    arms: [input.arm],
    scoredAt: "2026-08-23T00:00:00.000Z",
    tuningVersions: { [input.arm]: input.arm === "hub-incumbent" ? "1.0.0" : "1.0.0+ws.4" },
    armTuningOverrides: {},
    cells: input.cells
  } as unknown as L2RunReport;
}

function pairedReports(): { baseline: L2RunReport; frameRelevance: L2RunReport } {
  return {
    baseline: report({
      arm: "hub-incumbent",
      cells: [
        cell({ arm: "hub-incumbent", taskId: "conflict-a", family: "conflict", rep: 0, success: false, ktok: 1 }),
        cell({ arm: "hub-incumbent", taskId: "conflict-b", family: "conflict", rep: 0, success: true, ktok: 1 }),
        cell({ arm: "hub-incumbent", taskId: "needle-a", family: "needle-retrieval", rep: 0, success: true, ktok: 1 })
      ]
    }),
    frameRelevance: report({
      arm: "hub-candidate",
      cells: [
        cell({ arm: "hub-candidate", taskId: "conflict-a", family: "conflict", rep: 0, success: true, ktok: 0.75 }),
        cell({ arm: "hub-candidate", taskId: "conflict-b", family: "conflict", rep: 0, success: true, ktok: 0.75 }),
        cell({ arm: "hub-candidate", taskId: "needle-a", family: "needle-retrieval", rep: 0, success: false, ktok: 0.75 })
      ]
    })
  };
}

describe("L2 paired frame-relevance battery", () => {
  it("pins one exact failure for mismatched seeds or corpus identities", () => {
    const { baseline, frameRelevance } = pairedReports();

    expect(() => buildL2PairedBatteryArtifact({
      baseline,
      frameRelevance: { ...frameRelevance, seed: 8 },
      generatedAt: "2026-08-23T00:00:00.000Z"
    })).toThrowError(L2_PAIRED_BATTERY_DETERMINISM_ERROR);
    expect(() => buildL2PairedBatteryArtifact({
      baseline,
      frameRelevance: { ...frameRelevance, batteryDigest: "b".repeat(64) },
      generatedAt: "2026-08-23T00:00:00.000Z"
    })).toThrowError(L2_PAIRED_BATTERY_DETERMINISM_ERROR);
  });

  it("binds seed plus corpus hash and surfaces conflict-family deltas first", () => {
    const { baseline, frameRelevance } = pairedReports();
    const artifact = buildL2PairedBatteryArtifact({
      baseline,
      frameRelevance,
      generatedAt: "2026-08-23T00:00:00.000Z",
      expectedCorpusHash: corpusHash
    });

    expect(artifact.determinism).toEqual({
      seed: 7,
      corpusHash,
      binding: "seed+corpus-hash"
    });
    expect(artifact.families.map((family) => family.family)).toEqual([
      "conflict",
      "needle-retrieval"
    ]);
    expect(artifact.families[0]).toMatchObject({
      family: "conflict",
      deltaSuccessPp: 50,
      deltaKtokUncached: -0.25
    });
    expect(artifact.families[1]).toMatchObject({
      family: "needle-retrieval",
      deltaSuccessPp: -100
    });
  });

  it("excludes both sides of a pair when only one arm has an infra failure", () => {
    const { baseline, frameRelevance } = pairedReports();
    frameRelevance.cells[0] = {
      ...frameRelevance.cells[0]!,
      outcome: "infra-failure",
      success: false,
      evidence: ["candidate setup failed"]
    };

    const artifact = buildL2PairedBatteryArtifact({
      baseline,
      frameRelevance,
      generatedAt: "2026-08-23T00:00:00.000Z"
    });

    expect(artifact.pairing).toEqual({
      expectedPairs: 3,
      comparedPairs: 2,
      incompletePairs: [{
        taskId: "conflict-a",
        family: "conflict",
        rep: 0,
        baselineOutcome: "failure",
        frameRelevanceOutcome: "infra-failure",
        reason: "frame-relevance-infra-failure"
      }]
    });
    expect(artifact.families[0]).toMatchObject({
      family: "conflict",
      baseline: { scoredCells: 1, successRate: 1 },
      frameRelevance: { scoredCells: 1, successRate: 1 },
      deltaSuccessPp: 0
    });
    expect(artifact.arms.baseline.scoredCells).toBe(2);
    expect(artifact.arms.frameRelevance.scoredCells).toBe(2);
  });

  it("computes optional deltas only from coordinates observed in both arms", () => {
    const { baseline, frameRelevance } = pairedReports();
    baseline.cells[0] = {
      ...baseline.cells[0]!,
      groundTruthReadObserved: false,
      ktokInjectedUncached: 1
    };
    frameRelevance.cells[0] = {
      ...frameRelevance.cells[0]!,
      groundTruthReadObserved: true,
      ktokInjectedUncached: 0.75
    };
    baseline.cells[1] = {
      ...baseline.cells[1]!,
      groundTruthReadObserved: true,
      ktokInjectedUncached: 100
    };
    frameRelevance.cells[1] = {
      ...frameRelevance.cells[1]!,
      groundTruthReadObserved: null,
      ktokInjectedUncached: undefined
    };
    baseline.cells[2] = {
      ...baseline.cells[2]!,
      groundTruthReadObserved: null,
      ktokInjectedUncached: undefined
    };
    frameRelevance.cells[2] = {
      ...frameRelevance.cells[2]!,
      groundTruthReadObserved: false,
      ktokInjectedUncached: 100
    };

    const artifact = buildL2PairedBatteryArtifact({
      baseline,
      frameRelevance,
      generatedAt: "2026-08-23T00:00:00.000Z"
    });

    expect(artifact.families[0]).toMatchObject({
      family: "conflict",
      baseline: { groundTruthReadRate: 0 },
      frameRelevance: { groundTruthReadRate: 1 },
      deltaGroundTruthReadPp: 100,
      deltaKtokUncached: -0.25,
      optionalMetricCoverage: {
        groundTruthReadObserved: {
          eligiblePairs: 2,
          matchedPairs: 1,
          baselineOnlyPairs: 1,
          frameRelevanceOnlyPairs: 0,
          bothMissingPairs: 0
        },
        ktokInjectedUncached: {
          eligiblePairs: 2,
          matchedPairs: 1,
          baselineOnlyPairs: 1,
          frameRelevanceOnlyPairs: 0,
          bothMissingPairs: 0
        }
      }
    });
    expect(artifact.overall).toMatchObject({
      deltaGroundTruthReadPp: 100,
      deltaKtokUncached: -0.25,
      optionalMetricCoverage: {
        groundTruthReadObserved: {
          eligiblePairs: 3,
          matchedPairs: 1,
          baselineOnlyPairs: 1,
          frameRelevanceOnlyPairs: 1,
          bothMissingPairs: 0
        },
        ktokInjectedUncached: {
          eligiblePairs: 3,
          matchedPairs: 1,
          baselineOnlyPairs: 1,
          frameRelevanceOnlyPairs: 1,
          bothMissingPairs: 0
        }
      }
    });
  });

  it("returns null and exposes the gap when no coordinate has an optional metric on both arms", () => {
    const { baseline, frameRelevance } = pairedReports();
    baseline.cells = baseline.cells.slice(0, 2).map((entry, index) => ({
      ...entry,
      groundTruthReadObserved: index === 0 ? true : null,
      ktokInjectedUncached: index === 0 ? 1 : undefined
    }));
    frameRelevance.cells = frameRelevance.cells.slice(0, 2).map((entry, index) => ({
      ...entry,
      groundTruthReadObserved: index === 0 ? null : false,
      ktokInjectedUncached: index === 0 ? undefined : 100
    }));

    const artifact = buildL2PairedBatteryArtifact({
      baseline,
      frameRelevance,
      generatedAt: "2026-08-23T00:00:00.000Z"
    });

    expect(artifact.overall).toMatchObject({
      baseline: { groundTruthReadRate: null },
      frameRelevance: { groundTruthReadRate: null },
      deltaGroundTruthReadPp: null,
      deltaKtokUncached: null,
      optionalMetricCoverage: {
        groundTruthReadObserved: {
          eligiblePairs: 2,
          matchedPairs: 0,
          baselineOnlyPairs: 1,
          frameRelevanceOnlyPairs: 1,
          bothMissingPairs: 0
        },
        ktokInjectedUncached: {
          eligiblePairs: 2,
          matchedPairs: 0,
          baselineOnlyPairs: 1,
          frameRelevanceOnlyPairs: 1,
          bothMissingPairs: 0
        }
      }
    });
  });

  it("fails closed when one arm is missing a task and repetition coordinate", () => {
    const { baseline, frameRelevance } = pairedReports();
    frameRelevance.cells = frameRelevance.cells.slice(1);

    expect(() => buildL2PairedBatteryArtifact({
      baseline,
      frameRelevance,
      generatedAt: "2026-08-23T00:00:00.000Z"
    })).toThrowError(L2_PAIRED_BATTERY_INPUT_ERROR);
  });
});
