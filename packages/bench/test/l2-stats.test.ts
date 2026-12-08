import { describe, expect, it } from "vitest";

import { evaluatePromotion } from "../src/l2/report.js";
import { computeL2ArmContrast } from "../src/l2/stats.js";
import type { L2ArmId, L2CellOutcome } from "../src/l2/types.js";

function unpricedCell(taskId: string, arm: L2ArmId, success: boolean, rep = 0): L2CellOutcome {
  return {
    cellId: `${taskId}:${arm}:r${rep}`,
    taskId,
    family: "fact-recall",
    stratum: "quality",
    arm,
    rep,
    outcome: success ? "success" : "failure",
    success,
    groundTruthReadObserved: null,
    durationMs: 1,
    retried: false,
    evidence: []
  };
}

describe("computeL2ArmContrast token invalidation", () => {
  it("keeps success lift visible but invalidates utility when every token delta is absent", () => {
    const contrast = computeL2ArmContrast([
      unpricedCell("task-a", "hub-candidate", true),
      unpricedCell("task-a", "hub-incumbent", false),
      unpricedCell("task-b", "hub-candidate", true),
      unpricedCell("task-b", "hub-incumbent", true)
    ], ["hub-candidate", "hub-incumbent"], { seed: 19, resamples: 20 });

    expect(contrast.deltaSuccessPp).toBe(50);
    expect(contrast.tokenEvidence).toBe("missing");
    expect(contrast.u).toBeNull();
    expect(contrast.u).not.toBe(contrast.deltaSuccessPp);
    expect(contrast.uCi90).toBeNull();
  });

  it("invalidates utility when one replicate is unpriced inside an otherwise priced task", () => {
    const priced = (taskId: string, arm: L2ArmId, success: boolean, rep: number): L2CellOutcome => ({
      ...unpricedCell(taskId, arm, success, rep),
      ktokInjectedUncached: arm === "hub-candidate" ? 2 : 1,
      ktokInjectedCached: arm === "hub-candidate" ? 0.5 : 0.25
    });
    const contrast = computeL2ArmContrast([
      unpricedCell("task-a", "hub-candidate", true, 0),
      priced("task-a", "hub-candidate", true, 1),
      priced("task-a", "hub-incumbent", false, 0),
      priced("task-a", "hub-incumbent", false, 1)
    ], ["hub-candidate", "hub-incumbent"], { seed: 29, resamples: 20 });

    expect(contrast.deltaSuccessPp).toBe(100);
    expect(contrast.tokenGapCells).toEqual(["task-a:hub-candidate:r0"]);
    expect(contrast.tokenEvidence).toBe("partial");
    expect(contrast.tokenEvidenceTasks.withBothDeltas).toBe(0);
    expect(contrast.u).toBeNull();
    expect(contrast.uCi90).toBeNull();
    expect(evaluatePromotion(contrast)).toMatchObject({ eligible: false });
    expect(evaluatePromotion(contrast).reasons.join("\n")).toMatch(/token evidence.*partial/i);
  });
});

describe("evaluatePromotion token invalidation", () => {
  it("makes an unpriced positive-success contrast ineligible with a named reason", () => {
    const contrast = computeL2ArmContrast([
      unpricedCell("task-a", "hub-candidate", true),
      unpricedCell("task-a", "hub-incumbent", false)
    ], ["hub-candidate", "hub-incumbent"], { seed: 23, resamples: 0 });

    const verdict = evaluatePromotion(contrast);

    expect(verdict.eligible).toBe(false);
    expect(verdict.reasons.join("\n")).toMatch(/token evidence.*missing/i);
  });
});
