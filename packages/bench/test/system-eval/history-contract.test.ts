import { describe, expect, it } from "vitest";
import {
  SYSTEM_EVAL_MEASUREMENT_VERSION,
  compareSystemEvalInterpretations,
  createSystemEvalInterpretation,
  measurementSemanticsDigestV2,
  normalizeSystemEvalMeasurement,
  replaySystemEvalArtifact,
  type MeasurementInterpretationContext
} from "../../src/system-eval/history-contract.js";
import { computeSystemEval } from "../../src/system-eval/score.js";
import { SYSTEM_EVAL_SPEC } from "../../src/system-eval/spec.js";

const context: MeasurementInterpretationContext = {
  workloadDigest: "a".repeat(64),
  environmentDigest: "b".repeat(64),
  codeIdentityDigest: "c".repeat(64),
  sourceContracts: { token: "token.micro/fixed-task-mean-and-median/o200k.v1" }
};
const before = { token_micro_mean: 2670.4, token_micro_median: 2822.5, token_micro_survived: true };
const after = { token_micro_mean: 2600, token_micro_median: 2800, token_micro_survived: true };

describe("SystemEval historical interpretation", () => {
  it("keeps the measurement version separate from the unchanged frozen reward", () => {
    const interpretation = createSystemEvalInterpretation(before, context);
    expect(interpretation.measurementVersion).toBe(SYSTEM_EVAL_MEASUREMENT_VERSION);
    expect(interpretation.rewardVersion).toBe("system-eval.v1");
    expect(interpretation.rewardDigest).toBe(measurementSemanticsDigestV2(SYSTEM_EVAL_SPEC));
    expect(interpretation.coverage.axes).toEqual(["token_micro_mean", "token_micro_median"]);
    expect(interpretation.coverage.floors.find((floor) => floor.key === "token_micro_survived")?.outcome).toBe("measured");
    expect(interpretation.coverage.floors.find((floor) => floor.key === "l0_composite")?.outcome).toBe("missing");
  });

  it("permits a candidate code change without rebaselining or changing reward arithmetic", () => {
    const previous = createSystemEvalInterpretation(before, context);
    const current = createSystemEvalInterpretation(after, { ...context, codeIdentityDigest: "d".repeat(64) });
    expect(compareSystemEvalInterpretations(previous, current)).toEqual({ status: "COMPARABLE", reasons: [] });
    expect(replaySystemEvalArtifact({ interpretation: current, measurement: after })).toEqual({
      status: "REPLAYED", reasons: [], evaluation: computeSystemEval(after)
    });
    expect(current.rewardDigest).toBe(previous.rewardDigest);
  });

  it.each([
    ["workloadDigest", "e".repeat(64), "WORKLOAD_CHANGED"],
    ["environmentDigest", "e".repeat(64), "TIMING_ENVIRONMENT_CHANGED"],
    ["sourceContracts", { token: "nearest-rank-on-new-cohort.v2" }, "SOURCE_CONTRACTS_CHANGED"]
  ] as const)("makes a %s change an explicit break even if the numbers match", (key, value, reason) => {
    const previous = createSystemEvalInterpretation(before, context);
    const current = createSystemEvalInterpretation(before, { ...context, [key]: value });
    expect(compareSystemEvalInterpretations(previous, current)).toEqual({ status: "BREAK", reasons: [reason] });
  });

  it("cannot compare a flattering subset with the complete, worse steering score", () => {
    const bad = { ...before, latency_micro_p50: 120 };
    const full = createSystemEvalInterpretation(bad, context);
    const dropped = createSystemEvalInterpretation(before, context);
    expect(computeSystemEval(before).score).toBeGreaterThan(computeSystemEval(bad).score);
    expect(compareSystemEvalInterpretations(full, dropped)).toMatchObject({
      status: "BREAK", reasons: expect.arrayContaining(["MEASUREMENT_COVERAGE_CHANGED"])
    });
  });

  it("does not confuse an omitted floor with explicitly unavailable evidence after JSON serialization", () => {
    const unavailable = { ...before, l0_composite: undefined };
    const normalized = normalizeSystemEvalMeasurement(unavailable);
    const interpretation = createSystemEvalInterpretation(unavailable, context);
    expect(normalized.l0_composite).toBeNull();
    expect(interpretation.coverage.floors.find((floor) => floor.key === "l0_composite")?.outcome).toBe("insufficient-data");
    const roundTrip = JSON.parse(JSON.stringify({ interpretation, measurement: normalized }));
    const replay = replaySystemEvalArtifact(roundTrip);
    expect(replay.status).toBe("REPLAYED");
    expect(replay.evaluation?.floorsOk).toBe(false);
    expect(replay.evaluation?.insufficientDataFloors).toContain("l0_composite");
    expect(compareSystemEvalInterpretations(createSystemEvalInterpretation(before, context), interpretation).status).toBe("BREAK");
  });

  it("retains a bad candidate's failure when replaying the evidence-contract upgrade", () => {
    const bad = { ...after, token_micro_survived: false };
    const artifact = { measurement: bad, interpretation: createSystemEvalInterpretation(bad, context), score: 99, commitReady: true };
    const replay = replaySystemEvalArtifact(artifact);
    expect(replay.evaluation).toEqual(computeSystemEval(bad));
    expect(replay.evaluation?.floorViolations).toContain("token_micro_survived");
    expect(replay.evaluation?.commitReady).toBe(false);
  });

  it("reproduces both old and new observations under the same frozen reward", () => {
    for (const measurement of [before, after]) {
      const artifact = JSON.parse(JSON.stringify({ measurement, interpretation: createSystemEvalInterpretation(measurement, context) }));
      expect(replaySystemEvalArtifact(artifact).evaluation).toEqual(computeSystemEval(measurement));
    }
  });

  it("keeps legacy summaries inspectable without assigning them today's meaning", () => {
    expect(replaySystemEvalArtifact({ score: 0.42, axes: [{ key: "token_micro_mean", value: 1234 }] })).toEqual({
      status: "LEGACY", reasons: ["SYSTEM_EVAL_INTERPRETATION_MISSING"], evaluation: null
    });
    expect(compareSystemEvalInterpretations(undefined, createSystemEvalInterpretation(before, context)).status).toBe("UNKNOWN");
  });

  it("requires identities and source semantics for continuity even when both stamps are versioned", () => {
    const unbound = createSystemEvalInterpretation(before);
    expect(compareSystemEvalInterpretations(unbound, unbound)).toEqual({
      status: "UNKNOWN", reasons: ["WORKLOAD_IDENTITY_MISSING", "TIMING_ENVIRONMENT_IDENTITY_MISSING", "CODE_IDENTITY_MISSING", "SOURCE_CONTRACTS_MISSING"]
    });
  });

  it("refuses a rebaselined or unsupported reward instead of rescaling a poor observation", () => {
    const interpretation = createSystemEvalInterpretation(before, context);
    const changed = { ...interpretation, rewardVersion: "system-eval.v2", rewardDigest: "d".repeat(64) };
    expect(compareSystemEvalInterpretations(interpretation, changed)).toMatchObject({
      status: "BREAK", reasons: expect.arrayContaining(["REWARD_VERSION_CHANGED", "REWARD_DEFINITION_CHANGED"])
    });
    expect(replaySystemEvalArtifact({ measurement: before, interpretation: changed })).toEqual({
      status: "INVALID", reasons: ["SYSTEM_EVAL_INTERPRETATION_UNSUPPORTED"], evaluation: null
    });
  });

  it("treats a measurement version change as a break, never a new successful baseline", () => {
    const interpretation = createSystemEvalInterpretation(before, context);
    const changed = { ...interpretation, measurementVersion: "system-eval-measurements.v2" };
    expect(compareSystemEvalInterpretations(interpretation, changed)).toMatchObject({
      status: "BREAK", reasons: expect.arrayContaining(["MEASUREMENT_VERSION_CHANGED"])
    });
    expect(replaySystemEvalArtifact({ measurement: before, interpretation: changed }).status).toBe("INVALID");
  });

  it("rejects changed or omitted observations and forged coverage under a retained interpretation", () => {
    const interpretation = createSystemEvalInterpretation(before, context);
    for (const artifact of [
      { interpretation, measurement: after },
      { interpretation, measurement: { token_micro_mean: before.token_micro_mean } },
      { interpretation: { ...interpretation, coverage: { ...interpretation.coverage, axes: [] } }, measurement: before }
    ]) {
      expect(replaySystemEvalArtifact(artifact)).toEqual({
        status: "INVALID", reasons: ["SYSTEM_EVAL_OBSERVATIONS_OR_COVERAGE_CHANGED"], evaluation: null
      });
    }
  });
});
