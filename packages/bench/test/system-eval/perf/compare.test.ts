import { describe, expect, it } from "vitest";
import { comparePerfCaptures } from "../../../src/system-eval/perf/compare.js";
import { PERF_WEB_METRIC_KEY } from "../../../src/system-eval/perf/types.js";
import type { PerfCapture, PerfGoal, PerfQualityEvidence, PerfWebMetricEvidence } from "../../../src/system-eval/perf/types.js";

const goal: PerfGoal = {
  schemaVersion: "serai.perf-goal.v1",
  goalId: "test-perf",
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
  protectedArtifacts: []
};

type CaptureOverrides = Partial<Omit<PerfCapture, "quality">> & {
  quality?: Partial<PerfQualityEvidence>;
};

function capture(overrides: CaptureOverrides = {}): PerfCapture {
  return {
    schemaVersion: "serai.perf-capture.v1",
    goalId: "test-perf",
    ref: overrides.ref ?? "baseline",
    profile: overrides.profile ?? "fast",
    capturedAt: overrides.capturedAt ?? "2026-06-22T00:00:00.000Z",
    envFingerprint: overrides.envFingerprint ?? { os: "darwin", node: "22", lock: "same" },
    inputHashes: overrides.inputHashes ?? {},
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
    metricEvidence: overrides.metricEvidence,
    rejectedMetricOverrides: overrides.rejectedMetricOverrides,
    artifactPaths: overrides.artifactPaths
  };
}

function webEvidence(value: number, harness = "e".repeat(64)): PerfWebMetricEvidence {
  return {
    schemaVersion: "serai.perf-web-metric-evidence.v1",
    status: "verified",
    metricKey: PERF_WEB_METRIC_KEY,
    value,
    route: "/app/layout",
    budgetKiB: 540,
    appInputDigest: "a".repeat(64),
    appOutputDigest: "b".repeat(64),
    appGitHead: "c".repeat(40),
    appArtifactIdentity: "d".repeat(64),
    measurementHarnessIdentity: harness,
    provenanceSha256: "f".repeat(64),
    reportSha256: "1".repeat(64)
  };
}

describe("pairwise perf comparator", () => {
  it("rejects a faster candidate when a quality floor drops", () => {
    const verdict = comparePerfCaptures(goal, capture(), capture({ ref: "candidate", metrics: { "db.reads": 80 }, quality: { floors: { l0_composite: 0.99 } } }));
    expect(verdict.verdict).toBe("REJECT");
    expect(verdict.faster).toBe(true);
    expect(verdict.qualityPreserved).toBe(false);
    expect(verdict.quality.regressions.map((item) => item.key)).toContain("l0_composite");
  });

  it("accepts a faster candidate when quality and protected metrics are preserved", () => {
    const verdict = comparePerfCaptures(goal, capture(), capture({ ref: "candidate", metrics: { "db.reads": 80, "quality.score": 1 } }));
    expect(verdict.verdict).toBe("ACCEPT");
    expect(verdict.faster).toBe(true);
    expect(verdict.qualityPreserved).toBe(true);
    expect(verdict.budgetsPass).toBe(true);
  });

  it("accepts a quality-preserving candidate with no primary improvement when requireOnePrimaryImproves is off", () => {
    const tunedGoal: PerfGoal = { ...goal, decision: { ...goal.decision, requireOnePrimaryImproves: false } };
    const verdict = comparePerfCaptures(tunedGoal, capture(), capture({ ref: "candidate", metrics: { "db.reads": 100, "quality.score": 1 } }));
    expect(verdict.faster).toBe(false);
    expect(verdict.qualityPreserved).toBe(true);
    expect(verdict.budgetsPass).toBe(true);
    expect(verdict.evidenceComplete).toBe(true);
    expect(verdict.envMatch).toBe(true);
    expect(verdict.verdict).toBe("ACCEPT");
  });

  it("invalidates missing evidence instead of guessing", () => {
    const verdict = comparePerfCaptures(goal, capture(), capture({ ref: "candidate", metrics: { "db.reads": Number.NaN } }));
    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.evidenceComplete).toBe(false);
    expect(verdict.missingEvidence.some((item) => item.path === "candidate.metrics.db.reads")).toBe(true);
  });

  it("rejects a faster candidate when a protected metric regresses", () => {
    const verdict = comparePerfCaptures(goal, capture(), capture({ ref: "candidate", metrics: { "db.reads": 80, "quality.score": 0.9 } }));
    expect(verdict.verdict).toBe("REJECT");
    expect(verdict.faster).toBe(true);
    expect(verdict.budgetsPass).toBe(false);
    expect(verdict.protectedRegressions.map((item) => item.key)).toContain("quality.score");
  });

  it("rejects a candidate that changes an exact invariant", () => {
    const verdict = comparePerfCaptures(goal, capture(), capture({ ref: "candidate", metrics: { "db.reads": 80 }, quality: { invariants: { "context.digest": "different" } } }));
    expect(verdict.verdict).toBe("REJECT");
    expect(verdict.qualityPreserved).toBe(false);
    expect(verdict.quality.invariants["context.digest"]).toBe(false);
    expect(verdict.quality.invariants["governance.digest"]).toBe(true);
  });

  it("rejects a candidate that regresses a baseline-non-regression signal", () => {
    const verdict = comparePerfCaptures(goal, capture(), capture({ ref: "candidate", metrics: { "db.reads": 80 }, quality: { signals: { l2_delta_success_pp: 1 } } }));
    expect(verdict.verdict).toBe("REJECT");
    expect(verdict.qualityPreserved).toBe(false);
    expect(verdict.quality.nonRegression["l2_delta_success_pp"]).toBe(false);
    expect(verdict.quality.nonRegressionOutcomes?.["l2_delta_success_pp"]).toBe("fail");
  });

  it.each(["atLeast", "atMost"] as const)("renders a no-data %s floor as insufficient-data, never as a pass", (direction) => {
    const key = `no_data_${direction}`;
    const tunedGoal: PerfGoal = {
      ...goal,
      quality: {
        ...goal.quality,
        absoluteFloors: [{ key, direction, threshold: 0 }]
      }
    };
    const verdict = comparePerfCaptures(tunedGoal, capture(), capture({ ref: "candidate", metrics: { "db.reads": 80 } }));

    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.quality.floors[key]).toBe(false);
    expect(verdict.quality.floorOutcomes?.[key]).toBe("insufficient-data");
    expect(verdict.quality.regressions).toContainEqual(expect.objectContaining({
      key,
      reason: `floor ${direction} 0 has insufficient data`
    }));
  });

  it("renders a missing baseline non-regression signal as insufficient-data", () => {
    const baseline = capture();
    delete baseline.quality.signals.l2_delta_success_pp;
    const verdict = comparePerfCaptures(goal, baseline, capture({ ref: "candidate", metrics: { "db.reads": 80 } }));

    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.quality.nonRegression.l2_delta_success_pp).toBe(false);
    expect(verdict.quality.nonRegressionOutcomes?.l2_delta_success_pp).toBe("insufficient-data");
    expect(verdict.quality.regressions).toContainEqual(expect.objectContaining({
      key: "l2_delta_success_pp",
      reason: "quality signal has insufficient data"
    }));
  });

  it("rejects a quality-preserving candidate with no primary improvement when requireOnePrimaryImproves is on", () => {
    const verdict = comparePerfCaptures(goal, capture(), capture({ ref: "candidate" }));
    expect(verdict.faster).toBe(false);
    expect(verdict.qualityPreserved).toBe(true);
    expect(verdict.budgetsPass).toBe(true);
    expect(verdict.verdict).toBe("REJECT");
  });

  it("treats two captures that differ ONLY in envFingerprint.goal as an env match (goal provenance is decoupled from envMatch)", () => {
    // Goal identity is enforced via goalId + protected-artifact hashes, NOT via the
    // envFingerprint.goal provenance hash. A benign goal edit on a byte-identical host
    // must not invalidate a baseline as an environment mismatch.
    const baseEnv = { os: "darwin", arch: "arm64", node: "22", pnpmLock: "same" };
    const verdict = comparePerfCaptures(
      goal,
      capture({ envFingerprint: { ...baseEnv, goal: "goal-hash-a" } }),
      capture({ ref: "candidate", metrics: { "db.reads": 80 }, envFingerprint: { ...baseEnv, goal: "goal-hash-b-DIFFERENT" } })
    );
    expect(verdict.envMatch).toBe(true);
    expect(verdict.missingEvidence).not.toContainEqual({
      path: "envFingerprint",
      reason: "baseline/candidate environment fingerprint mismatch"
    });
    expect(verdict.verdict).not.toBe("INVALID");
    expect(verdict.verdict).toBe("ACCEPT");
  });

  it("still flags a real host env mismatch even though goal provenance is excluded", () => {
    const verdict = comparePerfCaptures(
      goal,
      capture({ envFingerprint: { os: "darwin", arch: "arm64", node: "22", pnpmLock: "same", goal: "g" } }),
      capture({ ref: "candidate", metrics: { "db.reads": 80 }, envFingerprint: { os: "linux", arch: "x64", node: "20", pnpmLock: "drifted", goal: "g" } })
    );
    expect(verdict.envMatch).toBe(false);
    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.missingEvidence).toContainEqual({
      path: "envFingerprint",
      reason: "baseline/candidate environment fingerprint mismatch"
    });
  });

  it("rejects a candidate that breaks an absolute metric budget", () => {
    const budgetGoal: PerfGoal = {
      ...goal,
      metrics: goal.metrics.map((metric) => (metric.key === "db.reads" ? { ...metric, absoluteMax: 90 } : metric))
    };
    const verdict = comparePerfCaptures(budgetGoal, capture({ metrics: { "db.reads": 80 } }), capture({ ref: "candidate", metrics: { "db.reads": 95 } }));
    expect(verdict.verdict).toBe("REJECT");
    expect(verdict.budgetsPass).toBe(false);
    expect(verdict.budgetViolations.map((item) => item.key)).toContain("db.reads");
  });

  it("invalidates direct captures that inject a raw web metric without artifact evidence", () => {
    const webGoal: PerfGoal = {
      ...goal,
      metrics: [...goal.metrics, { key: PERF_WEB_METRIC_KEY, role: "primary", direction: "minimize", required: true, absoluteMax: 540 }]
    };
    const verdict = comparePerfCaptures(
      webGoal,
      capture({ metrics: { [PERF_WEB_METRIC_KEY]: 500 } }),
      capture({ ref: "candidate", metrics: { "db.reads": 80, [PERF_WEB_METRIC_KEY]: 480 } })
    );
    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.evidenceComplete).toBe(false);
    expect(verdict.missingEvidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: `baseline.metricEvidence.${PERF_WEB_METRIC_KEY}` }),
      expect.objectContaining({ path: `candidate.metricEvidence.${PERF_WEB_METRIC_KEY}` })
    ]));
  });

  it("does not certify shape-valid cross-app evidence without caller-selected artifact roots", () => {
    const webGoal: PerfGoal = {
      ...goal,
      metrics: [...goal.metrics, { key: PERF_WEB_METRIC_KEY, role: "primary", direction: "minimize", required: true, absoluteMax: 540 }]
    };
    const baselineWeb = webEvidence(500);
    const candidateWeb = { ...webEvidence(480), appInputDigest: "2".repeat(64), appOutputDigest: "3".repeat(64), appArtifactIdentity: "4".repeat(64) };
    const untrusted = comparePerfCaptures(
      webGoal,
      capture({ metrics: { [PERF_WEB_METRIC_KEY]: 500 }, metricEvidence: { [PERF_WEB_METRIC_KEY]: baselineWeb } }),
      capture({
        ref: "candidate",
        metrics: { "db.reads": 80, [PERF_WEB_METRIC_KEY]: 480 },
        metricEvidence: { [PERF_WEB_METRIC_KEY]: candidateWeb }
      })
    );
    expect(untrusted.verdict).toBe("INVALID");
    expect(untrusted.missingEvidence).toContainEqual(expect.objectContaining({
      path: "certification.context"
    }));
    expect(baselineWeb.appArtifactIdentity).not.toBe(candidateWeb.appArtifactIdentity);
  });

  it("keeps missing quality evidence invalid even when web artifact evidence is verified", () => {
    const webGoal: PerfGoal = {
      ...goal,
      metrics: [...goal.metrics, { key: PERF_WEB_METRIC_KEY, role: "primary", direction: "minimize", required: true, absoluteMax: 540 }]
    };
    const candidate = capture({
      ref: "candidate",
      metrics: { "db.reads": 80, [PERF_WEB_METRIC_KEY]: 480 },
      metricEvidence: { [PERF_WEB_METRIC_KEY]: webEvidence(480) }
    });
    delete candidate.quality.floors.l0_composite;
    const verdict = comparePerfCaptures(
      webGoal,
      capture({ metrics: { [PERF_WEB_METRIC_KEY]: 500 }, metricEvidence: { [PERF_WEB_METRIC_KEY]: webEvidence(500) } }),
      candidate
    );
    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.quality.floorOutcomes?.l0_composite).toBe("insufficient-data");
  });

  it("invalidates a historical v1 capture against a v2 goal instead of relabeling it", () => {
    const v2Goal: PerfGoal = { ...goal, goalId: "test-perf-v2" };
    const verdict = comparePerfCaptures(v2Goal, capture(), capture({ ref: "candidate", metrics: { "db.reads": 80 } }));
    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.missingEvidence).toContainEqual({ path: "baseline.goalId", reason: "baseline capture goalId does not match goal" });
  });
});

// W-36-1: a declared `maxBaselineRatio` is a hard non-regression constraint on EVERY
// metric that declares it, not only on `role: "protected"` ones. The live v2 goal
// declares `maxBaselineRatio: 1` on the PRIMARY `web.first_load_js_kb`; before this
// fix that declaration was dead and a 481 -> 530 KiB regression shipped as ACCEPT.
const ratioGoal: PerfGoal = {
  ...goal,
  metrics: [
    { key: "db.reads", role: "primary", direction: "minimize", minimumImprovementPct: 0.05 },
    { key: "web.size_kb", role: "primary", direction: "minimize", maxBaselineRatio: 1 },
    { key: "quality.score", role: "protected", direction: "maximize", maxBaselineRatio: 1 }
  ]
};

function ratioCapture(overrides: CaptureOverrides = {}, sizeKb = 481): PerfCapture {
  return capture({ ...overrides, metrics: { "web.size_kb": sizeKb, ...(overrides.metrics ?? {}) } });
}

describe("role-independent non-regression (W-36-1)", () => {
  it("rejects a declared-ratio PRIMARY regression even when another primary improves", () => {
    const verdict = comparePerfCaptures(
      ratioGoal,
      ratioCapture(),
      ratioCapture({ ref: "candidate", metrics: { "db.reads": 80 } }, 530)
    );

    expect(verdict.verdict).toBe("REJECT");
    // The other primary genuinely improved: this is not a speed-gate rejection.
    expect(verdict.faster).toBe(true);
    expect(verdict.budgetsPass).toBe(false);
    expect(verdict.nonRegressionViolations).toContainEqual({
      key: "web.size_kb",
      baseline: 481,
      candidate: 530,
      limit: 481,
      reason: "declared non-regression ratio exceeded"
    });
    // A declared ratio on a non-protected role is NOT a protected-role regression.
    expect(verdict.protectedRegressions).toEqual([]);
  });

  it("still credits the same metric with an improvement when it moves the right way", () => {
    const verdict = comparePerfCaptures(
      ratioGoal,
      ratioCapture(),
      ratioCapture({ ref: "candidate", metrics: { "db.reads": 80 } }, 470)
    );

    expect(verdict.verdict).toBe("ACCEPT");
    expect(verdict.nonRegressionViolations).toEqual([]);
    expect(verdict.improvements).toContainEqual(expect.objectContaining({
      key: "web.size_kb",
      role: "primary",
      baseline: 481,
      candidate: 470
    }));
  });

  it("keeps DEFAULT_PROTECTED_RATIO semantics for a protected metric with no declared ratio", () => {
    const impliedRatioGoal: PerfGoal = {
      ...ratioGoal,
      metrics: ratioGoal.metrics.map((metric) =>
        metric.key === "quality.score" ? { key: metric.key, role: "protected", direction: "maximize" } : metric)
    };
    const verdict = comparePerfCaptures(
      impliedRatioGoal,
      ratioCapture(),
      ratioCapture({ ref: "candidate", metrics: { "db.reads": 80, "quality.score": 0.9 } })
    );

    expect(verdict.verdict).toBe("REJECT");
    expect(verdict.budgetsPass).toBe(false);
    expect(verdict.protectedRegressions).toContainEqual(expect.objectContaining({
      key: "quality.score",
      limit: 1,
      reason: "protected metric regressed"
    }));
    expect(verdict.nonRegressionViolations).toEqual([]);
  });

  it("leaves a metric with neither a declared ratio nor a protected role unconstrained", () => {
    // db.reads regresses 100 -> 120 and declares no ratio, so only the improvement
    // gate has an opinion about it. web.size_kb improves, so the comparison passes.
    const verdict = comparePerfCaptures(
      ratioGoal,
      ratioCapture(),
      ratioCapture({ ref: "candidate", metrics: { "db.reads": 120 } }, 470)
    );

    expect(verdict.verdict).toBe("ACCEPT");
    expect(verdict.budgetsPass).toBe(true);
    expect(verdict.nonRegressionViolations).toEqual([]);
    expect(verdict.protectedRegressions).toEqual([]);
    expect(verdict.improvements.map((item) => item.key)).toEqual(["web.size_kb"]);
  });
});

// W-36-2 / D6: an over-budget baseline still exempts an over-budget candidate that is
// no worse (paying down debt is allowed to report progress), but that exemption may no
// longer produce a RELEASE-qualifying verdict. The suppressed ceiling failure is
// recorded as a `debtViolations` entry instead of being silently dropped.
const debtGoal: PerfGoal = {
  ...goal,
  metrics: [
    { key: "web.size_kb", role: "primary", direction: "minimize", minimumImprovementPct: 0.01, absoluteMax: 540 },
    { key: "quality.score", role: "protected", direction: "maximize", maxBaselineRatio: 1 }
  ]
};

function debtCapture(sizeKb: number, overrides: CaptureOverrides = {}): PerfCapture {
  return capture({ ...overrides, metrics: { "web.size_kb": sizeKb, ...(overrides.metrics ?? {}) } });
}

describe("absolute release ceiling vs improvement-from-debt (W-36-2)", () => {
  it("reports the improvement but records the unmet absolute ceiling as debt", () => {
    const verdict = comparePerfCaptures(debtGoal, debtCapture(600), debtCapture(590, { ref: "candidate" }));

    // The improvement is still credited and the exemption still suppresses a hard fail...
    expect(verdict.improvements).toContainEqual(expect.objectContaining({ key: "web.size_kb", baseline: 600, candidate: 590 }));
    expect(verdict.budgetViolations).toEqual([]);
    expect(verdict.budgetsPass).toBe(true);
    expect(verdict.verdict).toBe("ACCEPT");
    expect(verdict.outcome).toBe("IMPROVEMENT");
    // ...but the ceiling is recorded, and recorded debt is not releasable.
    expect(verdict.debtViolations).toContainEqual({
      key: "web.size_kb",
      baseline: 600,
      candidate: 590,
      limit: 540,
      reason: "absolute budget unmet: baseline already exceeded it and the candidate is no worse"
    });
    expect(verdict.releaseQualified).toBe(false);
    expect(verdict.optimizationClaimQualified).toBe(false);
  });

  it("clears the debt once the candidate crosses back under the ceiling", () => {
    const verdict = comparePerfCaptures(debtGoal, debtCapture(600), debtCapture(530, { ref: "candidate" }));

    expect(verdict.verdict).toBe("ACCEPT");
    expect(verdict.outcome).toBe("IMPROVEMENT");
    expect(verdict.debtViolations).toEqual([]);
    expect(verdict.budgetViolations).toEqual([]);
    expect(verdict.releaseQualified).toBe(true);
    expect(verdict.optimizationClaimQualified).toBe(true);
  });

  it("still hard-fails a candidate that leaves an in-budget baseline for an over-budget value", () => {
    const verdict = comparePerfCaptures(debtGoal, debtCapture(500), debtCapture(560, { ref: "candidate" }));

    expect(verdict.verdict).toBe("REJECT");
    expect(verdict.outcome).toBe("REJECT");
    expect(verdict.budgetViolations).toContainEqual(expect.objectContaining({
      key: "web.size_kb",
      limit: 540,
      reason: "absolute budget failed"
    }));
    // A real ceiling failure is a budget violation, never debt.
    expect(verdict.debtViolations).toEqual([]);
    expect(verdict.releaseQualified).toBe(false);
  });

  it("keeps a still-over-budget candidate out of release even when nothing changed", () => {
    const verdict = comparePerfCaptures(debtGoal, debtCapture(600), debtCapture(600, { ref: "candidate" }));

    expect(verdict.outcome).toBe("NO_CHANGE");
    expect(verdict.debtViolations).toHaveLength(1);
    expect(verdict.releaseQualified).toBe(false);
    expect(verdict.optimizationClaimQualified).toBe(false);
  });
});

// D6 (operator ruling): NO_CHANGE is a valid non-regressing outcome for ordinary work.
// `requireOnePrimaryImproves` stays mandatory only for CLAIMING an optimization, which
// is what `optimizationClaimQualified` reports.
describe("NO_CHANGE outcome and optimization claims (D6)", () => {
  it("reports NO_CHANGE — never an optimization claim — for a non-regressing candidate", () => {
    const verdict = comparePerfCaptures(goal, capture(), capture({ ref: "candidate" }));

    // The verdict string still honours requireOnePrimaryImproves for the claim...
    expect(verdict.verdict).toBe("REJECT");
    expect(verdict.faster).toBe(false);
    // ...while the outcome records that nothing regressed.
    expect(verdict.outcome).toBe("NO_CHANGE");
    expect(verdict.releaseQualified).toBe(true);
    expect(verdict.optimizationClaimQualified).toBe(false);
  });

  it("reports IMPROVEMENT and a qualifying optimization claim when a primary improves", () => {
    const verdict = comparePerfCaptures(goal, capture(), capture({ ref: "candidate", metrics: { "db.reads": 80 } }));

    expect(verdict.verdict).toBe("ACCEPT");
    expect(verdict.outcome).toBe("IMPROVEMENT");
    expect(verdict.releaseQualified).toBe(true);
    expect(verdict.optimizationClaimQualified).toBe(true);
  });

  it("never reports NO_CHANGE when quality regressed", () => {
    const verdict = comparePerfCaptures(goal, capture(), capture({ ref: "candidate", quality: { floors: { l0_composite: 0.99 } } }));

    expect(verdict.outcome).toBe("REJECT");
    expect(verdict.releaseQualified).toBe(false);
    expect(verdict.optimizationClaimQualified).toBe(false);
  });

  it("never reports NO_CHANGE when evidence is incomplete", () => {
    const verdict = comparePerfCaptures(goal, capture(), capture({ ref: "candidate", metrics: { "db.reads": Number.NaN } }));

    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.outcome).toBe("INVALID");
    expect(verdict.releaseQualified).toBe(false);
    expect(verdict.optimizationClaimQualified).toBe(false);
  });
});

describe.each(["context.mcp.hydration_reads", "db.reads"])("actionable measured provenance diagnostics for %s", (key) => {
  it.each([
    ["baseline", "structural"], ["candidate", "structural"],
    ["baseline", "undeclared"], ["candidate", "undeclared"],
    ["baseline", "absent"], ["candidate", "absent"]
  ] as const)("tells the operator to capture a traced %s when evidence is %s", (side, evidence) => {
    const measuredGoal: PerfGoal = {
      ...goal,
      metrics: [{ key, role: "primary", direction: "minimize", required: true, requiredProvenance: "measured" }]
    };
    const baseline: PerfCapture = { ...capture(), metrics: { [key]: 14 }, metricProvenance: { [key]: "measured" } };
    const candidate: PerfCapture = { ...capture({ ref: "candidate" }), metrics: { [key]: 11 }, metricProvenance: { [key]: "measured" } };
    const unproven = side === "baseline" ? baseline : candidate;
    if (evidence === "absent") delete unproven.metrics[key];
    else if (evidence === "undeclared") delete unproven.metricProvenance;
    else unproven.metricProvenance![key] = "structural";

    const verdict = comparePerfCaptures(measuredGoal, baseline, candidate);
    expect(verdict.verdict).toBe("INVALID");
    expect(verdict.evidenceComplete).toBe(false);
    expect(verdict.missingEvidence).toHaveLength(1);
    expect(verdict.missingEvidence[0]!.reason).toContain(`capture a traced ${side} with --profile truth`);
    expect(verdict.missingEvidence[0]!.reason).toContain("--measurements <path>");
    if (key === "context.mcp.hydration_reads") {
      expect(verdict.missingEvidence[0]!.reason).toContain("--measurements <path> containing measuredReadCount from a live hydration trace");
    } else {
      expect(verdict.missingEvidence[0]!.reason).not.toContain("measuredReadCount");
    }
  });
});
