import { buildPerfVerdict } from "./verdict.js";
import { PERF_HYDRATION_READS_METRIC_KEY, PERF_WEB_METRIC_KEY } from "./types.js";
import type {
  PerfBudgetViolation,
  PerfCapture,
  PerfGoal,
  PerfMetricDirection,
  PerfMetricGoal,
  PerfMetricImprovement,
  PerfMissingEvidence,
  PerfQualityOutcome,
  PerfQualityRegression,
  PerfVerdict,
  PerfVerdictOutcome
} from "./types.js";
import { hasPerfWebMetricEvidenceShape } from "./web-build-evidence.js";
import {
  certifyPerfCapturePair,
  type PerfReleaseCertificationContext
} from "./certification.js";

const DEFAULT_PRIMARY_IMPROVEMENT = 0.01;
const DEFAULT_PROTECTED_RATIO = 1.0;
const EPS = 1e-9;

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function fingerprintKey(value: Record<string, string>): string {
  // envMatch compares HOST identity (os/arch/node/cpu/pnpmLock), not goal provenance.
  // The 'goal' key (a hash of the goal JSON) is deliberately excluded so a benign goal
  // edit on a byte-identical host does not invalidate a baseline as an env mismatch.
  // Goal identity is still enforced separately via goalId + protected-artifact hashes.
  return JSON.stringify(
    Object.entries(value)
      .filter(([key]) => key !== "goal")
      .sort(([a], [b]) => a.localeCompare(b))
  );
}

function improvementPct(direction: PerfMetricDirection, baseline: number, candidate: number): number {
  const denom = Math.max(Math.abs(baseline), EPS);
  return direction === "minimize" ? (baseline - candidate) / denom : (candidate - baseline) / denom;
}

function protectedLimit(direction: PerfMetricDirection, baseline: number, ratio: number): number {
  return direction === "minimize" ? baseline * ratio : baseline / Math.max(ratio, EPS);
}

function protectedRegressed(direction: PerfMetricDirection, baseline: number, candidate: number, ratio: number): boolean {
  const limit = protectedLimit(direction, baseline, ratio);
  return direction === "minimize" ? candidate > limit + EPS : candidate < limit - EPS;
}

function absoluteBudgetFailed(metric: PerfMetricGoal, candidate: number): boolean {
  if (!finite(metric.absoluteMax)) return false;
  return metric.direction === "minimize" ? candidate > metric.absoluteMax + EPS : candidate < metric.absoluteMax - EPS;
}

function qualityFloorPass(direction: "atLeast" | "atMost" | "boolean", actual: number | boolean | undefined, threshold: number): PerfQualityOutcome {
  if (actual === undefined || (typeof actual === "number" && !Number.isFinite(actual))) return "insufficient-data";
  const passed = direction === "boolean"
    ? actual === true || actual === threshold
    : finite(actual) && (direction === "atLeast" ? actual >= threshold - EPS : actual <= threshold + EPS);
  return passed ? "pass" : "fail";
}

function qualitySignalPreserved(direction: "atLeast" | "atMost", baseline: number | undefined, candidate: number | undefined): PerfQualityOutcome {
  if (!finite(baseline) || !finite(candidate)) return "insufficient-data";
  const preserved = direction === "atLeast" ? candidate >= baseline - EPS : candidate <= baseline + EPS;
  return preserved ? "pass" : "fail";
}

function coveragePreserved(baseline: number | undefined, candidate: number | undefined, ratio: number): boolean {
  if (!finite(baseline) || !finite(candidate)) return false;
  return candidate + EPS >= baseline * ratio;
}

function collectorMissingEvidence(goal: PerfGoal, capture: PerfCapture, side: "baseline" | "candidate"): PerfMissingEvidence[] {
  const missing: PerfMissingEvidence[] = [];
  for (const collector of goal.requiredCollectors) {
    const evidence = capture.collectors[collector];
    if (!evidence) {
      missing.push({ path: `${side}.collectors.${collector}`, reason: "required collector missing" });
    } else if (!evidence.enabled) {
      missing.push({ path: `${side}.collectors.${collector}`, reason: "required collector disabled" });
    } else if (evidence.status !== "ok") {
      missing.push({ path: `${side}.collectors.${collector}`, reason: `required collector ${evidence.status}${evidence.reason ? `: ${evidence.reason}` : ""}` });
    }
  }
  return missing;
}

function protectedHashMissingEvidence(goal: PerfGoal, capture: PerfCapture, side: "baseline" | "candidate"): PerfMissingEvidence[] {
  const missing: PerfMissingEvidence[] = [];
  for (const artifact of goal.protectedArtifacts) {
    const actual = capture.inputHashes[artifact.path];
    if (!actual) {
      missing.push({ path: `${side}.inputHashes.${artifact.path}`, reason: "protected artifact hash missing" });
    } else if (actual !== artifact.sha256) {
      missing.push({ path: `${side}.inputHashes.${artifact.path}`, reason: `protected artifact hash mismatch: expected ${artifact.sha256}, got ${actual}` });
    }
  }
  return missing;
}

function measurementRecoveryHint(metric: PerfMetricGoal, side: "baseline" | "candidate"): string {
  if (metric.requiredProvenance !== "measured") return "";
  const hint = `; capture a traced ${side} with --profile truth --measurements <path>`;
  return metric.key === PERF_HYDRATION_READS_METRIC_KEY
    ? `${hint} containing measuredReadCount from a live hydration trace`
    : hint;
}

function metricMissingEvidence(goal: PerfGoal, baseline: PerfCapture, candidate: PerfCapture): PerfMissingEvidence[] {
  const missing: PerfMissingEvidence[] = [];
  for (const metric of goal.metrics) {
    if (metric.required === false) continue;
    if (!finite(baseline.metrics[metric.key])) missing.push({ path: `baseline.metrics.${metric.key}`, reason: "required metric missing" + measurementRecoveryHint(metric, "baseline") });
    if (!finite(candidate.metrics[metric.key])) missing.push({ path: `candidate.metrics.${metric.key}`, reason: "required metric missing" + measurementRecoveryHint(metric, "candidate") });
  }
  for (const floor of goal.quality.absoluteFloors) {
    if (floor.required === false) continue;
    if (qualityFloorPass(floor.direction, candidate.quality.floors[floor.key], floor.threshold) === "insufficient-data") {
      missing.push({ path: `candidate.quality.floors.${floor.key}`, reason: "required quality floor has insufficient data" });
    }
  }
  for (const signal of goal.quality.baselineNonRegression) {
    if (!finite(baseline.quality.signals[signal.key])) missing.push({ path: `baseline.quality.signals.${signal.key}`, reason: "baseline quality signal missing" });
    if (!finite(candidate.quality.signals[signal.key])) missing.push({ path: `candidate.quality.signals.${signal.key}`, reason: "candidate quality signal missing" });
  }
  for (const invariant of goal.quality.exactInvariants) {
    if (!baseline.quality.invariants[invariant]) missing.push({ path: `baseline.quality.invariants.${invariant}`, reason: "baseline invariant digest missing" });
    if (!candidate.quality.invariants[invariant]) missing.push({ path: `candidate.quality.invariants.${invariant}`, reason: "candidate invariant digest missing" });
  }
  for (const key of Object.keys(baseline.quality.coverage)) {
    if (!finite(candidate.quality.coverage[key])) missing.push({ path: `candidate.quality.coverage.${key}`, reason: "candidate coverage signal missing" });
  }
  return missing;
}

/**
 * A goal metric that demands a measurement cannot be satisfied by a source-text
 * heuristic. Undeclared provenance is treated as unproven, not as a pass: a capture that
 * simply omits the declaration must not outrank one that admits it is structural.
 */
function metricProvenanceMissingEvidence(goal: PerfGoal, baseline: PerfCapture, candidate: PerfCapture): PerfMissingEvidence[] {
  const missing: PerfMissingEvidence[] = [];
  for (const metric of goal.metrics) {
    if (metric.required === false) continue;
    if (metric.requiredProvenance !== "measured") continue;
    for (const [side, capture] of [["baseline", baseline], ["candidate", candidate]] as const) {
      // An absent value is already reported by metricMissingEvidence; do not double-report.
      if (!finite(capture.metrics[metric.key])) continue;
      const declared = capture.metricProvenance?.[metric.key];
      if (declared === "measured") continue;
      missing.push({
        path: `${side}.metricProvenance.${metric.key}`,
        reason: (declared
          ? `required metric provenance must be measured, got ${declared}`
          : "required metric provenance is not declared") + measurementRecoveryHint(metric, side)
      });
    }
  }
  return missing;
}

function webMetricMissingEvidence(goal: PerfGoal, baseline: PerfCapture, candidate: PerfCapture): PerfMissingEvidence[] {
  if (!goal.metrics.some((metric) => metric.key === PERF_WEB_METRIC_KEY)) return [];
  const missing: PerfMissingEvidence[] = [];
  const baselineMetric = baseline.metrics[PERF_WEB_METRIC_KEY];
  const candidateMetric = candidate.metrics[PERF_WEB_METRIC_KEY];
  const baselineEvidence = baseline.metricEvidence?.[PERF_WEB_METRIC_KEY];
  const candidateEvidence = candidate.metricEvidence?.[PERF_WEB_METRIC_KEY];
  if (finite(baselineMetric) && !hasPerfWebMetricEvidenceShape(baselineEvidence, baselineMetric)) {
    missing.push({ path: `baseline.metricEvidence.${PERF_WEB_METRIC_KEY}`, reason: "web metric lacks verified app artifact evidence" });
  }
  if (finite(candidateMetric) && !hasPerfWebMetricEvidenceShape(candidateEvidence, candidateMetric)) {
    missing.push({ path: `candidate.metricEvidence.${PERF_WEB_METRIC_KEY}`, reason: "web metric lacks verified app artifact evidence" });
  }
  if (
    hasPerfWebMetricEvidenceShape(baselineEvidence, baselineMetric) &&
    hasPerfWebMetricEvidenceShape(candidateEvidence, candidateMetric) &&
    baselineEvidence.measurementHarnessIdentity !== candidateEvidence.measurementHarnessIdentity
  ) {
    missing.push({
      path: `metricEvidence.${PERF_WEB_METRIC_KEY}.measurementHarnessIdentity`,
      reason: "baseline and candidate web metrics use different measurement harness identities"
    });
  }
  return missing;
}

export function comparePerfCaptures(
  goal: PerfGoal,
  baselineInput: PerfCapture,
  candidateInput: PerfCapture,
  certificationContext?: PerfReleaseCertificationContext
): PerfVerdict {
  // Persisted captures are untrusted data. Snapshot once so a direct-object caller
  // cannot mutate values after artifact certification and before numeric scoring.
  const baseline = structuredClone(baselineInput);
  const candidate = structuredClone(candidateInput);
  const missingEvidence = [
    ...collectorMissingEvidence(goal, baseline, "baseline"),
    ...collectorMissingEvidence(goal, candidate, "candidate"),
    ...protectedHashMissingEvidence(goal, baseline, "baseline"),
    ...protectedHashMissingEvidence(goal, candidate, "candidate"),
    ...metricMissingEvidence(goal, baseline, candidate),
    ...metricProvenanceMissingEvidence(goal, baseline, candidate),
    ...webMetricMissingEvidence(goal, baseline, candidate),
    ...certifyPerfCapturePair(goal, baseline, candidate, certificationContext)
  ];

  if (baseline.goalId !== goal.goalId) missingEvidence.push({ path: "baseline.goalId", reason: "baseline capture goalId does not match goal" });
  if (candidate.goalId !== goal.goalId) missingEvidence.push({ path: "candidate.goalId", reason: "candidate capture goalId does not match goal" });
  if (!goal.profiles.includes(baseline.profile)) missingEvidence.push({ path: "baseline.profile", reason: "profile not allowed by goal" });
  if (!goal.profiles.includes(candidate.profile)) missingEvidence.push({ path: "candidate.profile", reason: "profile not allowed by goal" });

  const envMatch = !goal.environment.requireExactFingerprint || fingerprintKey(baseline.envFingerprint) === fingerprintKey(candidate.envFingerprint);
  if (!envMatch) missingEvidence.push({ path: "envFingerprint", reason: "baseline/candidate environment fingerprint mismatch" });

  const improvements: PerfMetricImprovement[] = [];
  const budgetViolations: PerfBudgetViolation[] = [];
  const protectedRegressions: PerfBudgetViolation[] = [];
  const nonRegressionViolations: PerfBudgetViolation[] = [];
  const debtViolations: PerfBudgetViolation[] = [];

  for (const metric of goal.metrics) {
    const b = baseline.metrics[metric.key];
    const c = candidate.metrics[metric.key];
    if (!finite(b) || !finite(c)) continue;
    const gain = improvementPct(metric.direction, b, c);
    if (gain >= (metric.minimumImprovementPct ?? DEFAULT_PRIMARY_IMPROVEMENT) - EPS) {
      improvements.push({
        key: metric.key,
        direction: metric.direction,
        baseline: b,
        candidate: c,
        improvementPct: gain,
        thresholdPct: metric.minimumImprovementPct ?? DEFAULT_PRIMARY_IMPROVEMENT,
        role: metric.role
      });
    }
    if (absoluteBudgetFailed(metric, c)) {
      const baselineAlreadyExceeded = absoluteBudgetFailed(metric, b);
      const candidateNoWorseThanBaseline = !protectedRegressed(metric.direction, b, c, DEFAULT_PROTECTED_RATIO);
      if (!baselineAlreadyExceeded || !candidateNoWorseThanBaseline) {
        budgetViolations.push({ key: metric.key, baseline: b, candidate: c, limit: metric.absoluteMax, reason: "absolute budget failed" });
      } else {
        // Paying debt down may still be reported as progress, but the unmet absolute
        // ceiling is recorded rather than dropped, and it blocks release (W-36-2).
        debtViolations.push({
          key: metric.key,
          baseline: b,
          candidate: c,
          limit: metric.absoluteMax,
          reason: "absolute budget unmet: baseline already exceeded it and the candidate is no worse"
        });
      }
    }
    // A declared `maxBaselineRatio` binds on EVERY role, not just `protected` (W-36-1).
    // `role: "protected"` without a declared ratio keeps the implied default-ratio
    // behaviour. Improvement credit above is untouched: a metric may both earn credit
    // and be non-regressible.
    const declaredRatio = finite(metric.maxBaselineRatio) ? metric.maxBaselineRatio : undefined;
    const effectiveRatio = declaredRatio ?? (metric.role === "protected" ? DEFAULT_PROTECTED_RATIO : undefined);
    if (effectiveRatio !== undefined && protectedRegressed(metric.direction, b, c, effectiveRatio)) {
      const violation: PerfBudgetViolation = {
        key: metric.key,
        baseline: b,
        candidate: c,
        limit: protectedLimit(metric.direction, b, effectiveRatio),
        reason: metric.role === "protected" ? "protected metric regressed" : "declared non-regression ratio exceeded"
      };
      if (metric.role === "protected") protectedRegressions.push(violation);
      else nonRegressionViolations.push(violation);
    }
  }

  const qualityRegressions: PerfQualityRegression[] = [];
  const floorVerdicts: Record<string, boolean> = {};
  const floorOutcomes: Record<string, PerfQualityOutcome> = {};
  for (const floor of goal.quality.absoluteFloors) {
    const actual = candidate.quality.floors[floor.key];
    const outcome = qualityFloorPass(floor.direction, actual, floor.threshold);
    floorVerdicts[floor.key] = outcome === "pass";
    floorOutcomes[floor.key] = outcome;
    if (outcome !== "pass") {
      qualityRegressions.push({
        key: floor.key,
        candidate: actual,
        reason: outcome === "insufficient-data"
          ? `floor ${floor.direction} ${floor.threshold} has insufficient data`
          : `floor ${floor.direction} ${floor.threshold} failed`,
        outcome
      });
    }
  }

  const nonRegressionVerdicts: Record<string, boolean> = {};
  const nonRegressionOutcomes: Record<string, PerfQualityOutcome> = {};
  for (const signal of goal.quality.baselineNonRegression) {
    const base = baseline.quality.signals[signal.key];
    const cand = candidate.quality.signals[signal.key];
    const outcome = qualitySignalPreserved(signal.direction, base, cand);
    nonRegressionVerdicts[signal.key] = outcome === "pass";
    nonRegressionOutcomes[signal.key] = outcome;
    if (outcome !== "pass") {
      qualityRegressions.push({
        key: signal.key,
        baseline: base,
        candidate: cand,
        reason: outcome === "insufficient-data" ? "quality signal has insufficient data" : "quality signal regressed",
        outcome
      });
    }
  }

  const invariantVerdicts: Record<string, boolean> = {};
  for (const invariant of goal.quality.exactInvariants) {
    const base = baseline.quality.invariants[invariant];
    const cand = candidate.quality.invariants[invariant];
    const pass = Boolean(base) && base === cand;
    invariantVerdicts[invariant] = pass;
    if (!pass) qualityRegressions.push({ key: invariant, baseline: base, candidate: cand, reason: "exact invariant changed" });
  }

  const coverageVerdicts: Record<string, boolean> = {};
  for (const [key, base] of Object.entries(baseline.quality.coverage)) {
    const cand = candidate.quality.coverage[key];
    const pass = coveragePreserved(base, cand, goal.quality.minimumSignalCoverageRatio);
    coverageVerdicts[key] = pass;
    if (!pass) qualityRegressions.push({ key, baseline: base, candidate: cand, reason: "signal coverage decreased" });
  }

  const qualityPreserved = qualityRegressions.length === 0;
  const budgetsPass = budgetViolations.length === 0 && protectedRegressions.length === 0 && nonRegressionViolations.length === 0;
  const faster = improvements.some((improvement) => improvement.role === "primary");
  const evidenceComplete = missingEvidence.length === 0;
  const qualityGate = !goal.decision.requireAllQuality || qualityPreserved;
  const budgetGate = !goal.decision.requireAllBudgets || budgetsPass;
  const speedGate = !goal.decision.requireOnePrimaryImproves || faster;
  const verdict = !evidenceComplete || !envMatch
    ? "INVALID"
    : qualityGate && budgetGate && speedGate
      ? "ACCEPT"
      : "REJECT";
  // D6: the speed gate decides the optimization CLAIM, not whether the candidate
  // regressed. A candidate that passes quality and budgets without improving anything
  // is a valid NO_CHANGE, reported as such even when the verdict string is REJECT.
  const outcome: PerfVerdictOutcome = !evidenceComplete || !envMatch
    ? "INVALID"
    : !qualityGate || !budgetGate
      ? "REJECT"
      : faster
        ? "IMPROVEMENT"
        : "NO_CHANGE";
  const debtFree = debtViolations.length === 0;
  const releaseQualified = (outcome === "IMPROVEMENT" || outcome === "NO_CHANGE") && debtFree;
  const optimizationClaimQualified = outcome === "IMPROVEMENT" && debtFree;

  return buildPerfVerdict({
    verdict,
    faster,
    qualityPreserved,
    budgetsPass,
    evidenceComplete,
    envMatch,
    baseline,
    candidate,
    profiles: Array.from(new Set([baseline.profile, candidate.profile])),
    improvements,
    quality: {
      floors: floorVerdicts,
      floorOutcomes,
      nonRegression: nonRegressionVerdicts,
      nonRegressionOutcomes,
      invariants: invariantVerdicts,
      coverage: coverageVerdicts,
      regressions: qualityRegressions
    },
    budgetViolations,
    protectedRegressions,
    nonRegressionViolations,
    debtViolations,
    outcome,
    releaseQualified,
    optimizationClaimQualified,
    missingEvidence
  });
}
