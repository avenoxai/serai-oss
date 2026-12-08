import { describe, expect, it } from "vitest";
import { comparePerfCaptures } from "../../../src/system-eval/perf/compare.js";
import type { PerfCapture, PerfGoal } from "../../../src/system-eval/perf/types.js";

const goal: PerfGoal = {
  schemaVersion: "serai.perf-goal.v1",
  goalId: "env-test",
  profiles: ["fast"],
  environment: { requireExactFingerprint: true },
  decision: { requireAllQuality: true, requireAllBudgets: true, requireOnePrimaryImproves: true },
  metrics: [{ key: "latency", role: "primary", direction: "minimize", minimumImprovementPct: 0.01 }],
  quality: { absoluteFloors: [], baselineNonRegression: [], exactInvariants: [], minimumSignalCoverageRatio: 1 },
  requiredCollectors: ["quality"],
  protectedArtifacts: []
};

function capture(ref: string, env: Record<string, string>, latency: number): PerfCapture {
  return {
    schemaVersion: "serai.perf-capture.v1",
    goalId: "env-test",
    ref,
    profile: "fast",
    capturedAt: "2026-06-22T00:00:00.000Z",
    envFingerprint: env,
    inputHashes: {},
    collectors: { quality: { enabled: true, status: "ok" } },
    metrics: { latency },
    quality: { floors: {}, signals: {}, invariants: {}, coverage: {} }
  };
}

describe("perf environment fingerprint", () => {
  it("invalidates a same-metric comparison when the environment fingerprint differs", () => {
    const verdict = comparePerfCaptures(
      goal,
      capture("baseline", { os: "darwin", node: "22", lock: "a" }, 100),
      capture("candidate", { os: "darwin", node: "22", lock: "b" }, 80)
    );
    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.envMatch).toBe(false);
    expect(verdict.missingEvidence).toContainEqual({ path: "envFingerprint", reason: "baseline/candidate environment fingerprint mismatch" });
  });
});
