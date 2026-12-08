import type { L0DiagnosticCoverage } from "../../diagnostic-coverage.js";

export const PERF_GOAL_SCHEMA_VERSION = "serai.perf-goal.v1" as const;
export const PERF_CAPTURE_SCHEMA_VERSION = "serai.perf-capture.v1" as const;
export const PERF_VERDICT_SCHEMA_VERSION = "serai.perf-verdict.v1" as const;
export const PERF_HYDRATION_READS_METRIC_KEY = "context.mcp.hydration_reads" as const;
export const PERF_WEB_METRIC_KEY = "web.first_load_js_kb" as const;
/**
 * Capture profiles that must carry LIVE runtime evidence. Under these profiles a
 * collector may not fall back to a structural estimate for a metric that has a measured
 * twin: it emits only the `*_structural` smoke signal and leaves the primary key absent,
 * so the comparison goes INVALID instead of scoring a heuristic (W-36-4).
 */
export const PERF_RUNTIME_EVIDENCE_PROFILES = ["standard", "truth"] as const;

export function perfProfileRequiresRuntimeEvidence(profile: string): boolean {
  return (PERF_RUNTIME_EVIDENCE_PROFILES as readonly string[]).includes(profile);
}

export type PerfVerdictStatus = "ACCEPT" | "REJECT" | "INVALID";
/**
 * Development-facing outcome (D6). `NO_CHANGE` is a valid non-regressing result for
 * ordinary work: it never counts as an optimization claim, and it is reported even when
 * `decision.requireOnePrimaryImproves` turns the verdict string into REJECT.
 */
export type PerfVerdictOutcome = "IMPROVEMENT" | "NO_CHANGE" | "REJECT" | "INVALID";
export type PerfMetricDirection = "minimize" | "maximize";
export type PerfMetricRole = "primary" | "protected";
export type PerfQualityDirection = "atLeast" | "atMost" | "boolean";
export type PerfQualityOutcome = "pass" | "fail" | "insufficient-data";
export type PerfCollectorStatus = "ok" | "failed" | "skipped";
/**
 * How a metric value was obtained. `measured` = produced by executing something
 * (a microbench, a real store read, a verified build artifact). `structural` = derived
 * from reading source text (regex counts, byte lengths) — a smoke signal that cannot
 * satisfy a goal metric which declares `requiredProvenance: "measured"` (W-36-3).
 */
export type PerfMetricProvenance = "measured" | "structural";

export interface PerfProtectedArtifact {
  path: string;
  sha256: string;
}

export interface PerfMetricGoal {
  key: string;
  surface?: string;
  collector?: string;
  role: PerfMetricRole;
  direction: PerfMetricDirection;
  required?: boolean;
  /** Minimum primary-metric improvement over baseline, expressed as a ratio (0.01 = 1%). */
  minimumImprovementPct?: number;
  /**
   * Allowed regression versus baseline, expressed as a ratio (1.02 = +2% for minimize).
   * Enforced for EVERY metric that declares it, whatever its role; `role: "protected"`
   * metrics that declare no ratio fall back to the default 1.0 (no regression at all).
   */
  maxBaselineRatio?: number;
  /** Absolute hard ceiling/floor for candidate values. Minimize metrics must be <=; maximize metrics must be >=. */
  absoluteMax?: number;
  /**
   * When "measured", both captures must DECLARE measured provenance for this metric.
   * A structural (or undeclared) value produces missing evidence and the comparison is
   * INVALID rather than ACCEPT — a source-text heuristic never satisfies it (W-36-3).
   */
  requiredProvenance?: PerfMetricProvenance;
}

export interface PerfQualityFloorGoal {
  key: string;
  direction: PerfQualityDirection;
  threshold: number;
  required?: boolean;
}

export interface PerfQualitySignalGoal {
  key: string;
  direction: Exclude<PerfQualityDirection, "boolean">;
}

/** Lifecycle of a perf goal file. A superseded goal is historical evidence, never a gate. */
export type PerfGoalStatus = "active" | "superseded";

export interface PerfGoal {
  schemaVersion: typeof PERF_GOAL_SCHEMA_VERSION;
  goalId: string;
  /** Absent means active; "superseded" goals are refused by the running loader. */
  status?: PerfGoalStatus;
  /** goalId of the successor. Required when status is "superseded". */
  supersededBy?: string;
  description?: string;
  baselineRef?: string;
  profiles: string[];
  environment: {
    requireExactFingerprint: boolean;
  };
  decision: {
    requireAllQuality: boolean;
    requireAllBudgets: boolean;
    requireOnePrimaryImproves: boolean;
  };
  metrics: PerfMetricGoal[];
  quality: {
    absoluteFloors: PerfQualityFloorGoal[];
    baselineNonRegression: PerfQualitySignalGoal[];
    exactInvariants: string[];
    minimumSignalCoverageRatio: number;
  };
  requiredCollectors: string[];
  protectedArtifacts: PerfProtectedArtifact[];
}

export interface PerfCollectorEvidence {
  enabled: boolean;
  status: PerfCollectorStatus;
  reason?: string;
  /**
   * Weakest provenance among the metrics this collector emits: "measured" only when
   * every one of them was executed rather than read out of source text. Required on
   * every live collector result (see PerfCollectorResult); optional here because
   * persisted captures and hand-authored evidence overrides predate the field.
   */
  provenance?: PerfMetricProvenance;
}

export interface PerfQualityEvidence {
  /** Kept beside the frozen scalar; legacy captures may lack it. */
  l0DiagnosticCoverage?: L0DiagnosticCoverage;
  floors: Record<string, number | boolean>;
  signals: Record<string, number>;
  invariants: Record<string, string>;
  coverage: Record<string, number>;
}

export interface PerfWebMetricEvidence {
  schemaVersion: "serai.perf-web-metric-evidence.v1";
  status: "verified";
  metricKey: typeof PERF_WEB_METRIC_KEY;
  value: number;
  route: "/app/layout";
  budgetKiB: 540;
  appInputDigest: string;
  appOutputDigest: string;
  appGitHead: string;
  appArtifactIdentity: string;
  measurementHarnessIdentity: string;
  provenanceSha256: string;
  reportSha256: string;
}

export interface PerfRejectedMetricOverride {
  key: string;
  reason: string;
}

export interface PerfCapture {
  schemaVersion: typeof PERF_CAPTURE_SCHEMA_VERSION;
  goalId: string;
  ref: string;
  profile: string;
  capturedAt: string;
  envFingerprint: Record<string, string>;
  inputHashes: Record<string, string>;
  collectors: Record<string, PerfCollectorEvidence>;
  metrics: Record<string, number>;
  metricEvidence?: Record<string, PerfWebMetricEvidence>;
  /** Declared provenance per metric key, parallel to `metrics` (W-36-3). */
  metricProvenance?: Record<string, PerfMetricProvenance>;
  rejectedMetricOverrides?: PerfRejectedMetricOverride[];
  quality: PerfQualityEvidence;
  artifactPaths?: string[];
  /** Executed disposable DAO evidence; independent of the structural database collector. */
  databaseExecution?: import("./collectors/database-execution.js").DatabaseExecutionEvidence;
}

export interface PerfMetricImprovement {
  key: string;
  direction: PerfMetricDirection;
  baseline: number;
  candidate: number;
  improvementPct: number;
  thresholdPct: number;
  role: PerfMetricRole;
}

export interface PerfQualityRegression {
  key: string;
  baseline?: number | boolean | string;
  candidate?: number | boolean | string;
  reason: string;
  outcome?: Exclude<PerfQualityOutcome, "pass">;
}

export interface PerfBudgetViolation {
  key: string;
  baseline?: number;
  candidate?: number;
  limit?: number;
  reason: string;
}

export interface PerfMissingEvidence {
  path: string;
  reason: string;
}

export interface PerfVerdict {
  schemaVersion: typeof PERF_VERDICT_SCHEMA_VERSION;
  verdict: PerfVerdictStatus;
  faster: boolean;
  qualityPreserved: boolean;
  budgetsPass: boolean;
  evidenceComplete: boolean;
  envMatch: boolean;
  baseline: { ref: string; profile: string; inputHashes: Record<string, string> };
  candidate: { ref: string; profile: string; inputHashes: Record<string, string> };
  profiles: string[];
  improvements: PerfMetricImprovement[];
  quality: {
    floors: Record<string, boolean>;
    /** Additive detail that distinguishes failed measurements from absent data. */
    floorOutcomes?: Record<string, PerfQualityOutcome>;
    nonRegression: Record<string, boolean>;
    /** Additive detail that distinguishes regressions from absent baseline/candidate data. */
    nonRegressionOutcomes?: Record<string, PerfQualityOutcome>;
    invariants: Record<string, boolean>;
    coverage: Record<string, boolean>;
    regressions: PerfQualityRegression[];
  };
  budgetViolations: PerfBudgetViolation[];
  protectedRegressions: PerfBudgetViolation[];
  /**
   * Declared-`maxBaselineRatio` violations on metrics whose role is NOT `protected`.
   * A declared ratio is a hard non-regression constraint regardless of reward role,
   * so these disqualify a candidate exactly like `protectedRegressions` do.
   */
  nonRegressionViolations: PerfBudgetViolation[];
  /**
   * Absolute-ceiling failures that the over-budget-baseline exemption suppressed. The
   * exemption still prevents a hard budget failure, but recorded debt disqualifies the
   * candidate for release/promotion instead of disappearing (W-36-2).
   */
  debtViolations: PerfBudgetViolation[];
  /** Development outcome: improvement, valid no-change, rejection, or invalid evidence. */
  outcome: PerfVerdictOutcome;
  /** May ship / promote a baseline: nothing regressed AND no unpaid absolute-ceiling debt. */
  releaseQualified: boolean;
  /** May be reported as an optimization: a primary improved AND no unpaid debt. */
  optimizationClaimQualified: boolean;
  missingEvidence: PerfMissingEvidence[];
  envFingerprints: { baseline: Record<string, string>; candidate: Record<string, string> };
  inputHashes: { baseline: Record<string, string>; candidate: Record<string, string> };
  artifactPaths: { baseline?: string[]; candidate?: string[] };
}
