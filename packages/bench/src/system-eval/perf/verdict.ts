import { PERF_VERDICT_SCHEMA_VERSION, type PerfVerdict, type PerfVerdictOutcome, type PerfVerdictStatus, type PerfCapture, type PerfBudgetViolation, type PerfMetricImprovement, type PerfMissingEvidence, type PerfQualityRegression } from "./types.js";

export interface PerfVerdictInput {
  verdict: PerfVerdictStatus;
  faster: boolean;
  qualityPreserved: boolean;
  budgetsPass: boolean;
  evidenceComplete: boolean;
  envMatch: boolean;
  baseline: PerfCapture;
  candidate: PerfCapture;
  profiles: string[];
  improvements: PerfMetricImprovement[];
  quality: PerfVerdict["quality"];
  budgetViolations: PerfBudgetViolation[];
  protectedRegressions: PerfBudgetViolation[];
  nonRegressionViolations: PerfBudgetViolation[];
  debtViolations: PerfBudgetViolation[];
  outcome: PerfVerdictOutcome;
  releaseQualified: boolean;
  optimizationClaimQualified: boolean;
  missingEvidence: PerfMissingEvidence[];
}

export function buildPerfVerdict(input: PerfVerdictInput): PerfVerdict {
  return {
    schemaVersion: PERF_VERDICT_SCHEMA_VERSION,
    verdict: input.verdict,
    faster: input.faster,
    qualityPreserved: input.qualityPreserved,
    budgetsPass: input.budgetsPass,
    evidenceComplete: input.evidenceComplete,
    envMatch: input.envMatch,
    baseline: { ref: input.baseline.ref, profile: input.baseline.profile, inputHashes: input.baseline.inputHashes },
    candidate: { ref: input.candidate.ref, profile: input.candidate.profile, inputHashes: input.candidate.inputHashes },
    profiles: input.profiles,
    improvements: input.improvements,
    quality: input.quality,
    budgetViolations: input.budgetViolations,
    protectedRegressions: input.protectedRegressions,
    nonRegressionViolations: input.nonRegressionViolations,
    debtViolations: input.debtViolations,
    outcome: input.outcome,
    releaseQualified: input.releaseQualified,
    optimizationClaimQualified: input.optimizationClaimQualified,
    missingEvidence: input.missingEvidence,
    envFingerprints: { baseline: input.baseline.envFingerprint, candidate: input.candidate.envFingerprint },
    inputHashes: { baseline: input.baseline.inputHashes, candidate: input.candidate.inputHashes },
    artifactPaths: { baseline: input.baseline.artifactPaths, candidate: input.candidate.artifactPaths }
  };
}

export function emptyQualityVerdict(regressions: PerfQualityRegression[] = []): PerfVerdict["quality"] {
  return { floors: {}, nonRegression: {}, invariants: {}, coverage: {}, regressions };
}
