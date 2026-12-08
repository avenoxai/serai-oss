import { describe, expect, it } from "vitest";
import { computeL2ArmContrast } from "../../src/l2/stats.js";
import type { L2ArmId, L2CellOutcome } from "../../src/l2/types.js";

function styleCell(input: {
  taskId: string;
  arm: L2ArmId;
  rep: number;
  outputTokens?: number;
  durationMs: number;
  success?: boolean;
  applied?: boolean;
}): L2CellOutcome {
  const success = input.success ?? true;
  return {
    cellId: `${input.taskId}:${input.arm}:r${input.rep}`,
    taskId: input.taskId,
    family: "procedure",
    stratum: "quality",
    arm: input.arm,
    rep: input.rep,
    outcome: success ? "success" : "failure",
    success,
    groundTruthReadObserved: null,
    agentUsage: input.outputTokens === undefined
      ? undefined
      : { outputTokens: input.outputTokens, source: "codex-stdout" },
    styleApplication: input.arm === "hub-candidate"
      ? {
          promptFragment: "micro-terse-v1",
          promptContainsFragment: true,
          outputMarkerObserved: input.applied ?? true,
          applied: input.applied ?? true
        }
      : undefined,
    ktokInjectedUncached: 0,
    ktokInjectedCached: 0,
    durationMs: input.durationMs,
    retried: false,
    evidence: []
  };
}

const styleOpts = {
  seed: 19,
  resamples: 200,
  styleExperiment: {
    armSpecs: {
      "hub-candidate": { promptFragment: "micro-terse-v1" as const },
      "hub-incumbent": { promptFragment: "control" as const }
    }
  }
};

describe("L2 style contrasts", () => {
  it("computes paired task medians, ranges, and disclosed exclusion buckets", () => {
    const cells = [
      styleCell({ taskId: "task-a", arm: "hub-candidate", rep: 0, outputTokens: 80, durationMs: 700 }),
      styleCell({ taskId: "task-a", arm: "hub-candidate", rep: 1, outputTokens: 100, durationMs: 800 }),
      styleCell({ taskId: "task-a", arm: "hub-candidate", rep: 2, outputTokens: 120, durationMs: 900 }),
      styleCell({ taskId: "task-a", arm: "hub-incumbent", rep: 0, outputTokens: 180, durationMs: 900 }),
      styleCell({ taskId: "task-a", arm: "hub-incumbent", rep: 1, outputTokens: 200, durationMs: 1_000 }),
      styleCell({ taskId: "task-a", arm: "hub-incumbent", rep: 2, outputTokens: 220, durationMs: 1_100 }),
      styleCell({ taskId: "task-b", arm: "hub-candidate", rep: 0, outputTokens: 70, durationMs: 500 }),
      styleCell({ taskId: "task-b", arm: "hub-incumbent", rep: 0, outputTokens: 100, durationMs: 800 }),
      styleCell({ taskId: "task-b", arm: "hub-candidate", rep: 1, outputTokens: 1, durationMs: 1, success: false }),
      styleCell({ taskId: "task-b", arm: "hub-candidate", rep: 2, outputTokens: 2, durationMs: 2, applied: false }),
      styleCell({ taskId: "task-b", arm: "hub-incumbent", rep: 1, durationMs: 850 })
    ];

    const contrast = computeL2ArmContrast(cells, ["hub-candidate", "hub-incumbent"], styleOpts);

    expect(contrast.style).toMatchObject({
      role: "scored-style-only",
      arms: ["hub-candidate", "hub-incumbent"],
      gateFailedCells: ["task-b:hub-candidate:r1"],
      applicationGapCells: ["task-b:hub-candidate:r2"],
      outputTokenGapCells: ["task-b:hub-incumbent:r1"],
      durationGapCells: [],
      outputTokens: {
        estimator: "paired-task-median",
        tasksCompared: 2,
        medianDelta: -65,
        taskDeltaRange: [-100, -30],
        medianPercentDelta: -40,
        taskPercentDeltaRange: [-50, -30],
        signFlipP: 0.5,
        signFlipExact: true
      },
      durationMs: {
        estimator: "paired-task-median",
        tasksCompared: 2,
        medianDelta: -262.5,
        taskDeltaRange: [-325, -200]
      }
    });
  });

  it("keeps frozen U byte-identical when style scoring is enabled", () => {
    const cells = [
      styleCell({ taskId: "task-a", arm: "hub-candidate", rep: 0, outputTokens: 80, durationMs: 700 }),
      styleCell({ taskId: "task-a", arm: "hub-incumbent", rep: 0, outputTokens: 100, durationMs: 900 })
    ];
    const plain = computeL2ArmContrast(cells, ["hub-candidate", "hub-incumbent"], {
      seed: styleOpts.seed,
      resamples: styleOpts.resamples
    });
    const styled = computeL2ArmContrast(cells, ["hub-candidate", "hub-incumbent"], styleOpts);
    const bytes = (value: number) => Array.from(new Uint8Array(new Float64Array([value]).buffer));

    expect(styled.u).not.toBeNull();
    expect(plain.u).not.toBeNull();
    if (styled.u === null || plain.u === null) {
      throw new Error("complete token evidence must produce U");
    }
    expect(bytes(styled.u)).toEqual(bytes(plain.u));
    expect(styled.deltaSuccessPp).toBe(plain.deltaSuccessPp);
    expect(styled.deltaKtokUncached).toBe(plain.deltaKtokUncached);
    expect(styled.deltaKtokCached).toBe(plain.deltaKtokCached);
  });
});
