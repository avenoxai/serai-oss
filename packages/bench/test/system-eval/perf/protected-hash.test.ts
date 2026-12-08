import { describe, expect, it } from "vitest";
import { comparePerfCaptures } from "../../../src/system-eval/perf/compare.js";
import type { PerfCapture, PerfGoal, PerfQualityEvidence } from "../../../src/system-eval/perf/types.js";

const PROTECTED_PATH = "packages/bench/src/system-eval/spec.ts";
const EXPECTED_SHA = "b8dba60d90aa098edebb9037ae4a22897d03f3bbf565c3237bd84006da6223c0";
const WRONG_SHA = "dead00000000000000000000000000000000000000000000000000000000beef";

// A goal that pins exactly one protected artifact so we can drive the
// protectedHashMissingEvidence path in isolation. Everything else mirrors the
// established compare.test.ts fixture so a passing comparison is otherwise clean.
const goal: PerfGoal = {
  schemaVersion: "serai.perf-goal.v1",
  goalId: "protected-hash-test",
  profiles: ["fast"],
  environment: { requireExactFingerprint: true },
  decision: { requireAllQuality: true, requireAllBudgets: true, requireOnePrimaryImproves: true },
  metrics: [
    { key: "db.reads", role: "primary", direction: "minimize", minimumImprovementPct: 0.05 },
    { key: "quality.score", role: "protected", direction: "maximize", maxBaselineRatio: 1 }
  ],
  quality: {
    absoluteFloors: [
      { key: "l0_composite", direction: "atLeast", threshold: 1 },
      { key: "token_micro_survived", direction: "boolean", threshold: 1 }
    ],
    baselineNonRegression: [{ key: "l2_delta_success_pp", direction: "atLeast" }],
    exactInvariants: ["context.digest", "governance.digest"],
    minimumSignalCoverageRatio: 1
  },
  requiredCollectors: ["database", "quality"],
  protectedArtifacts: [{ path: PROTECTED_PATH, sha256: EXPECTED_SHA }]
};

type CaptureOverrides = Partial<Omit<PerfCapture, "quality">> & {
  quality?: Partial<PerfQualityEvidence>;
};

function capture(overrides: CaptureOverrides = {}): PerfCapture {
  return {
    schemaVersion: "serai.perf-capture.v1",
    goalId: "protected-hash-test",
    ref: overrides.ref ?? "baseline",
    profile: overrides.profile ?? "fast",
    capturedAt: overrides.capturedAt ?? "2026-06-22T00:00:00.000Z",
    envFingerprint: overrides.envFingerprint ?? { os: "darwin", node: "22", lock: "same" },
    inputHashes: overrides.inputHashes ?? { [PROTECTED_PATH]: EXPECTED_SHA },
    collectors: {
      database: { enabled: true, status: "ok" },
      quality: { enabled: true, status: "ok" },
      ...(overrides.collectors ?? {})
    },
    metrics: {
      "db.reads": 100,
      "quality.score": 1,
      ...(overrides.metrics ?? {})
    },
    quality: {
      floors: { l0_composite: 1, token_micro_survived: true, ...(overrides.quality?.floors ?? {}) },
      signals: { l2_delta_success_pp: 8.9, ...(overrides.quality?.signals ?? {}) },
      invariants: { "context.digest": "ctx", "governance.digest": "gov", ...(overrides.quality?.invariants ?? {}) },
      coverage: { traces: 10, ...(overrides.quality?.coverage ?? {}) }
    },
    artifactPaths: overrides.artifactPaths
  };
}

describe("protected artifact hash guard in comparePerfCaptures", () => {
  it("invalidates a candidate whose protected-artifact hash MISMATCHES the goal", () => {
    // This is the exact guard that invalidated the stale baseline: an otherwise
    // faster, quality-preserving candidate must still go INVALID when a protected
    // source file's recorded hash no longer matches the goal's pin.
    const verdict = comparePerfCaptures(
      goal,
      capture(),
      capture({ ref: "candidate", metrics: { "db.reads": 80 }, inputHashes: { [PROTECTED_PATH]: WRONG_SHA } })
    );

    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.evidenceComplete).toBe(false);
    expect(verdict.missingEvidence).toContainEqual({
      path: `candidate.inputHashes.${PROTECTED_PATH}`,
      reason: `protected artifact hash mismatch: expected ${EXPECTED_SHA}, got ${WRONG_SHA}`
    });
    // A faster candidate that is only INVALID because of the hash, not the speed gate.
    expect(verdict.faster).toBe(true);
  });

  it("invalidates a candidate that is MISSING the protected-artifact hash entirely", () => {
    const verdict = comparePerfCaptures(
      goal,
      capture(),
      capture({ ref: "candidate", metrics: { "db.reads": 80 }, inputHashes: {} })
    );

    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.evidenceComplete).toBe(false);
    expect(verdict.missingEvidence).toContainEqual({
      path: `candidate.inputHashes.${PROTECTED_PATH}`,
      reason: "protected artifact hash missing"
    });
  });

  it("also flags a baseline-side protected-artifact hash mismatch", () => {
    const verdict = comparePerfCaptures(
      goal,
      capture({ inputHashes: { [PROTECTED_PATH]: WRONG_SHA } }),
      capture({ ref: "candidate", metrics: { "db.reads": 80 } })
    );

    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.evidenceComplete).toBe(false);
    expect(verdict.missingEvidence).toContainEqual({
      path: `baseline.inputHashes.${PROTECTED_PATH}`,
      reason: `protected artifact hash mismatch: expected ${EXPECTED_SHA}, got ${WRONG_SHA}`
    });
  });

  it("accepts a faster, quality-preserving candidate when protected-artifact hashes MATCH", () => {
    // The mirror passing case: identical, correct hashes on both sides must not
    // emit any protected-hash missing-evidence and the verdict resolves on merit.
    const verdict = comparePerfCaptures(
      goal,
      capture(),
      capture({ ref: "candidate", metrics: { "db.reads": 80, "quality.score": 1 } })
    );

    expect(verdict.verdict).toBe("ACCEPT");
    expect(verdict.evidenceComplete).toBe(true);
    expect(verdict.missingEvidence).toEqual([]);
    expect(
      verdict.missingEvidence.some((item) => item.reason.startsWith("protected artifact hash"))
    ).toBe(false);
  });

  it("does not emit any protected-hash evidence when the goal pins no protected artifacts", () => {
    const noPins: PerfGoal = { ...goal, protectedArtifacts: [] };
    const verdict = comparePerfCaptures(
      noPins,
      capture({ inputHashes: {} }),
      capture({ ref: "candidate", metrics: { "db.reads": 80 }, inputHashes: {} })
    );

    expect(verdict.verdict).toBe("ACCEPT");
    expect(
      verdict.missingEvidence.some((item) => item.reason.startsWith("protected artifact hash"))
    ).toBe(false);
  });
});
