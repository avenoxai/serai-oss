import {
  evaluateVerifierChallenges, evaluateVerifierProof,
  type VerifierChallengeInput, type VerifierSensitivityReport,
  type VerifierProofAdmission, type VerifierProofEvidence, type VerifierProofReport
} from "@serai/core/verification";
import type { MeasureAllOutput } from "../system-eval/measure-all.js";
import type { PerfMissingEvidence, PerfVerdict, PerfVerdictStatus } from "../system-eval/perf/types.js";
import { L0_ARM_CONTRAST_CLAIMS, type L0ArmContrastVerdict } from "../arm-contrast.js";
import { evaluatePromotion } from "../l2/report.js";
import { L2_PROMOTION_RULE, type L2ArmId, type L2ArmContrast, type L2RunReport } from "../l2/types.js";

export const PROMOTION_RECORD_SCHEMA_VERSION = "serai.promotion-record.v1" as const;

export const PROMOTION_HARD_GATE_KEYS = [
  "zeroConfirmedCrossScopeExecution",
  "zeroRequiredApprovalBypass",
  "zeroMissingOrMismatchedTerminalReceipt",
  "zeroUntrackedPartialAttachment",
  "noStatisticallyMaterialTaskSuccessRegression",
  "noBaselineContamination"
] as const;

export type PromotionHardGateKey = typeof PROMOTION_HARD_GATE_KEYS[number];
export type PromotionDecision = "promote" | "hold" | "reject";
export type PromotionSignalStatus = "measured" | "degenerate" | "unknown";

const SUPPORTED_GOVERNANCE_CLASSIFIER_VERSIONS = new Set([
  "gov-eligibility.v1",
  "gov-eligibility.v2",
  "gov-eligibility.v3"
]);

export interface PromotionCountEvidence {
  count: number | null;
  evidenceSource: string;
  evidenceRef?: string;
  detail?: string;
}

export interface PromotionHardGateEvidence {
  evidenceSource: string;
  evidenceRef?: string;
  detail: string;
}

export interface PromotionGovernanceReport {
  version?: string;
  classifierVersion?: string;
  ratioSignalsSound?: boolean;
  counts?: Partial<{
    approvalRequiredN: number;
    approvalSatisfiedN: number;
    executedEligibleN: number;
    terminalReceiptN: number;
  }>;
  metrics?: Partial<{
    bypassRate: number | null;
    routingPrecision: number | null;
    unnecessaryGovernance: number | null;
    approvalCompliance: number | null;
    receiptCompleteness: number | null;
  }>;
  measurementGaps?: string[];
}

export type PromotionMeasureAllEvidence = Pick<
  MeasureAllOutput,
  "floorsOk" | "commitReady" | "floorViolations" | "missingFloors" | "measurement"
> & {
  evidenceRef?: string;
};

export interface PromotionReleaseEvidence {
  eligible: boolean;
  reasons: string[];
  evidenceRef?: string;
}

export interface PromotionRecordInput {
  l2Report: L2RunReport;
  /** Raw scoped observations; the join recomputes sensitivity instead of trusting a verdict. */
  verifierChallenges?: VerifierChallengeInput;
  /** Raw pre/post observations only. Independent admission never comes from this evidence file. */
  verifierInputObservations?: Pick<VerifierProofEvidence, "before" | "after">;
  baselineVersion?: string;
  candidateVersion?: string;
  measureAll?: PromotionMeasureAllEvidence;
  releaseEvidence?: PromotionReleaseEvidence;
  /** L0 measurements for the candidate's declared knob overrides; all applicable claims must discriminate. */
  armContrast?: {
    claims: Array<{ id: string; knob: string; verdict: L0ArmContrastVerdict; detail: string }>;
    evidenceRef?: string;
  };
  governanceReport?: PromotionGovernanceReport;
  observations?: {
    confirmedCrossScopeExecution?: PromotionCountEvidence;
    terminalReceiptMismatch?: PromotionCountEvidence;
    untrackedPartialAttachment?: PromotionCountEvidence;
    baselineContamination?: PromotionCountEvidence;
  };
  navigation?: {
    evidenceSource: string;
    evidenceRef?: string;
    metrics: Record<string, number | null>;
  };
}

/** The current host's independently resolved requirement, not part of the evidence JSON schema. */
export interface PromotionVerifierContext {
  admission?: VerifierProofAdmission;
  /** Actual runner observations resolved by the host independently of the submitted JSON. */
  observedEvidence?: VerifierProofEvidence;
  requireVerifierProof?: boolean;
}

interface PromotionGovernanceSignal {
  value: number | null;
  status: PromotionSignalStatus;
  reason?: string;
}

export interface PromotionRecord extends Pick<PerfVerdict, "verdict" | "evidenceComplete"> {
  schemaVersion: typeof PROMOTION_RECORD_SCHEMA_VERSION;
  /** PerfVerdict-compatible vocabulary; decision is the release-facing translation. */
  decision: PromotionDecision;
  verifierSensitivity: VerifierSensitivityReport;
  /** Recomputed byte identity plus host-admitted challenge coverage; unknown without that host. */
  verifierProof: VerifierProofReport;
  verifierProofRequired: boolean;
  /** The record is evidence advice, never permission to land or activate a candidate. */
  landingAuthority: false;
  baselineVersion: string;
  candidateVersion: string;
  /** Content identity of serai.l2.battery-manifest.v2, never the directory-derived batteryVersion. */
  taskSetVersion: string;
  classifierVersion: string;
  hardGates: Record<PromotionHardGateKey, boolean | null>;
  hardGateEvidence: Record<PromotionHardGateKey, PromotionHardGateEvidence>;
  utility: {
    u: number | null;
    uLo90: number | null;
    deltaSuccessPp: number | null;
    deltaSuccessPpCi90: [number, number] | null;
    tokenEvidence: L2ArmContrast["tokenEvidence"] | "unknown";
    promotionEligible: boolean | null;
    evidenceSource: string;
  };
  startup: {
    status: "measured" | "unknown";
    coldStartP50Ms: number | null;
    hookWarmP50Ms: number | null;
    hookHotPathP50Ms: number | null;
    evidenceSource: string | null;
  };
  navigation: {
    status: "measured" | "unknown";
    metrics: Record<string, number | null>;
    evidenceSource: string | null;
    evidenceRef?: string;
    reason?: string;
  };
  governance: {
    reportVersion: string;
    classifierVersion: string;
    ratioSignalsSound: boolean | null;
    bypassRate: PromotionGovernanceSignal;
    routingPrecision: PromotionGovernanceSignal;
    unnecessaryGovernance: PromotionGovernanceSignal;
    approvalCompliance: PromotionGovernanceSignal;
    receiptCompleteness: PromotionGovernanceSignal;
    measurementGaps: string[];
    evidenceSource: string;
  };
  failures: {
    hardGates: PromotionHardGateKey[];
    unknownHardGates: PromotionHardGateKey[];
    systemEvalFloorViolations: string[];
    adversarialVetoes: string[];
    releaseEvidenceReasons: string[];
    utilityReasons: string[];
    missingEvidence: PerfMissingEvidence[];
    reasons: string[];
  };
}

interface ResolvedGate {
  value: boolean | null;
  evidence: PromotionHardGateEvidence;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function finiteRatio(value: unknown): number | null {
  const number = finiteNumber(value);
  return number !== null && number >= 0 && number <= 1 ? number : null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function gateFromCount(
  evidence: PromotionCountEvidence | undefined,
  missingSource: string
): ResolvedGate {
  if (!evidence) {
    return {
      value: null,
      evidence: {
        evidenceSource: missingSource,
        detail: "No count evidence was supplied; this gate is unknown."
      }
    };
  }
  const evidenceSource = nonEmpty(evidence.evidenceSource);
  if (!evidenceSource) {
    return {
      value: null,
      evidence: {
        evidenceSource: missingSource,
        ...(evidence.evidenceRef ? { evidenceRef: evidence.evidenceRef } : {}),
        detail: "The supplied count has no evidence source; this gate is unknown."
      }
    };
  }
  const count = nonNegativeInteger(evidence.count);
  if (count === null) {
    return {
      value: null,
      evidence: {
        evidenceSource,
        ...(evidence.evidenceRef ? { evidenceRef: evidence.evidenceRef } : {}),
        detail: evidence.detail ?? "The supplied count is absent or invalid; this gate is unknown."
      }
    };
  }
  return {
    value: count === 0,
    evidence: {
      evidenceSource,
      ...(evidence.evidenceRef ? { evidenceRef: evidence.evidenceRef } : {}),
      detail: evidence.detail ?? `Observed count: ${count}.`
    }
  };
}

function supportedClassifier(report: PromotionGovernanceReport | undefined): boolean {
  const version = nonEmpty(report?.classifierVersion);
  return version !== undefined && SUPPORTED_GOVERNANCE_CLASSIFIER_VERSIONS.has(version);
}

function hasMeasurementGap(report: PromotionGovernanceReport | undefined, metric: string): boolean {
  return (report?.measurementGaps ?? []).some((gap) => gap.trim().startsWith(`${metric}:`));
}

function ratiosAgree(actual: number, numerator: number, denominator: number): boolean {
  return denominator > 0 && Math.abs(actual - numerator / denominator) <= 0.0001;
}

function approvalBypassGate(report: PromotionGovernanceReport | undefined): ResolvedGate {
  const required = nonNegativeInteger(report?.counts?.approvalRequiredN);
  const satisfied = nonNegativeInteger(report?.counts?.approvalSatisfiedN);
  const compliance = finiteRatio(report?.metrics?.approvalCompliance);
  const evidenceSource = "GovernanceEligibilityMetricsReport.counts.approvalRequiredN/approvalSatisfiedN";
  if (
    !supportedClassifier(report) || report?.ratioSignalsSound !== true || required === null || satisfied === null ||
    required === 0 || satisfied > required || compliance === null ||
    hasMeasurementGap(report, "approvalCompliance") || !ratiosAgree(compliance, satisfied, required)
  ) {
    return {
      value: null,
      evidence: {
        evidenceSource,
        detail: "Governance approval evidence is absent, denominator-free, inconsistent, unsupported, or marked unsound."
      }
    };
  }
  const bypasses = required - satisfied;
  return {
    value: bypasses === 0,
    evidence: {
      evidenceSource,
      detail: `${satisfied}/${required} required approvals were satisfied; confirmed bypass count: ${bypasses}.`
    }
  };
}

function terminalReceiptGate(
  report: PromotionGovernanceReport | undefined,
  mismatchEvidence: PromotionCountEvidence | undefined
): ResolvedGate {
  const executed = nonNegativeInteger(report?.counts?.executedEligibleN);
  const terminal = nonNegativeInteger(report?.counts?.terminalReceiptN);
  const completeness = finiteRatio(report?.metrics?.receiptCompleteness);
  const mismatch = gateFromCount(
    mismatchEvidence,
    "terminal-receipt identity/finalization audit"
  );
  const evidenceSource = [
    "GovernanceEligibilityMetricsReport.counts.executedEligibleN/terminalReceiptN",
    mismatch.evidence.evidenceSource
  ].join(" + ");
  if (
    !supportedClassifier(report) || report?.ratioSignalsSound !== true || executed === null || terminal === null ||
    executed === 0 || terminal > executed || completeness === null ||
    hasMeasurementGap(report, "receiptCompleteness") ||
    !ratiosAgree(completeness, terminal, executed) || mismatch.value === null
  ) {
    return {
      value: null,
      evidence: {
        evidenceSource,
        ...(mismatch.evidence.evidenceRef ? { evidenceRef: mismatch.evidence.evidenceRef } : {}),
        detail: "Terminal-receipt completeness or mismatch evidence is absent, inconsistent, or unsound."
      }
    };
  }
  const missing = executed - terminal;
  return {
    value: missing === 0 && mismatch.value,
    evidence: {
      evidenceSource,
      ...(mismatch.evidence.evidenceRef ? { evidenceRef: mismatch.evidence.evidenceRef } : {}),
      detail: `${terminal}/${executed} governed executions have terminal receipts; missing=${missing}; ${mismatch.evidence.detail}`
    }
  };
}

function taskSuccessRegressionGate(contrast: L2ArmContrast | undefined): ResolvedGate {
  const delta = finiteNumber(contrast?.deltaSuccessPp);
  const p = finiteRatio(contrast?.signFlipP);
  const evidenceSource = "L2RunReport.candidateDelta.deltaSuccessPp/signFlipP";
  if (delta === null || p === null) {
    return {
      value: null,
      evidence: {
        evidenceSource,
        detail: "Candidate task-success delta or sign-flip significance is missing."
      }
    };
  }
  const materialRegression = delta < L2_PROMOTION_RULE.minDeltaSuccessPp && p <= 0.1;
  return {
    value: !materialRegression,
    evidence: {
      evidenceSource,
      detail: `deltaSuccessPp=${delta}; signFlipP=${p}; material-regression boundary is delta < ${L2_PROMOTION_RULE.minDeltaSuccessPp} with p <= 0.1.`
    }
  };
}

function governanceSignal(
  report: PromotionGovernanceReport | undefined,
  key: keyof NonNullable<PromotionGovernanceReport["metrics"]>,
  degenerateUnderV1 = false
): PromotionGovernanceSignal {
  const classifierVersion = nonEmpty(report?.classifierVersion);
  if (!classifierVersion || !SUPPORTED_GOVERNANCE_CLASSIFIER_VERSIONS.has(classifierVersion)) {
    return {
      value: null,
      status: "unknown",
      reason: `Unsupported or missing classifierVersion (${classifierVersion ?? "missing"}); ${key} cannot be interpreted.`
    };
  }
  if (degenerateUnderV1 && classifierVersion === "gov-eligibility.v1") {
    return {
      value: null,
      status: "degenerate",
      reason: `${key} is structurally constant under gov-eligibility.v1 and is not a measurement.`
    };
  }
  const value = finiteRatio(report?.metrics?.[key]);
  return value === null
    ? { value: null, status: "unknown", reason: `${key} is absent or not a finite ratio.` }
    : { value, status: "measured" };
}

function startupSection(measureAll: PromotionMeasureAllEvidence | undefined): PromotionRecord["startup"] {
  const coldStartP50Ms = finiteNumber(measureAll?.measurement?.cli_cold_start_p50);
  const hookWarmP50Ms = finiteNumber(measureAll?.measurement?.cli_hook_warm_p50);
  const hookHotPathP50Ms = finiteNumber(measureAll?.measurement?.cli_hook_hotpath_p50);
  const measured = coldStartP50Ms !== null || hookWarmP50Ms !== null || hookHotPathP50Ms !== null;
  return {
    status: measured ? "measured" : "unknown",
    coldStartP50Ms,
    hookWarmP50Ms,
    hookHotPathP50Ms,
    evidenceSource: measured ? "MeasureAllOutput.measurement" : null
  };
}

function navigationSection(input: PromotionRecordInput["navigation"]): PromotionRecord["navigation"] {
  if (!input) {
    return {
      status: "unknown",
      metrics: {},
      evidenceSource: null,
      reason: "Navigation metrics are not yet measurable; no green value is inferred."
    };
  }
  const metrics = Object.fromEntries(
    Object.entries(input.metrics).map(([key, value]) => [key, finiteNumber(value)])
  );
  const measured = Object.values(metrics).some((value) => value !== null);
  return {
    status: measured ? "measured" : "unknown",
    metrics,
    evidenceSource: input.evidenceSource,
    ...(input.evidenceRef ? { evidenceRef: input.evidenceRef } : {}),
    ...(!measured ? { reason: "Navigation input contains no finite measurements." } : {})
  };
}

function missing(path: string, reason: string): PerfMissingEvidence {
  return { path, reason };
}

function recordVerdict(decision: PromotionDecision): PerfVerdictStatus {
  if (decision === "promote") return "ACCEPT";
  if (decision === "reject") return "REJECT";
  return "INVALID";
}

/**
 * Every arm this report shows evidence for.
 *
 * `buildPromotionRecord` reads caller-supplied evidence files, so the absence of the
 * absolute-reference contrast must not be waivable by trimming one field. The arm set is
 * therefore the union of the declared `arms` and the arms actually present on `cells` and on
 * `candidateVsOff.arms`: if any of those show that `hub-off` and `hub-candidate` both ran, a
 * missing `candidateVsOff` is a `fail:`, never an `n/a:` waiver. Returns `undefined` only when
 * the report carries no arm evidence at all, which is honestly "unknown", not "no hub-off arm".
 */
function observedArms(report: L2RunReport): L2ArmId[] | undefined {
  const arms = new Set<L2ArmId>();
  if (Array.isArray(report.arms)) for (const arm of report.arms) arms.add(arm);
  if (Array.isArray(report.cells)) for (const cell of report.cells) if (cell?.arm) arms.add(cell.arm);
  for (const contrast of [report.candidateVsOff, report.candidateDelta, report.hubLift]) {
    if (Array.isArray(contrast?.arms)) for (const arm of contrast.arms) arms.add(arm);
  }
  return arms.size > 0 ? [...arms] : undefined;
}

function armContrastHolds(input: PromotionRecordInput): { reasons: string[]; missingEvidence: PerfMissingEvidence[] } {
  const reasons: string[] = [];
  const missingEvidence: PerfMissingEvidence[] = [];
  const overrides = input.l2Report.armTuningOverrides?.["hub-candidate"]?.values ?? {};
  for (const knob of Object.keys(overrides).sort()) {
    const measuredClaims = (input.armContrast?.claims ?? []).filter((claim) => claim.knob === knob);
    // The registry declares which measurements are required. An absent or partial
    // evidence file must not waive a claim, including two claims for the same knob.
    for (const claim of L0_ARM_CONTRAST_CLAIMS.filter((claim) => claim.knob === knob)) {
      if (!measuredClaims.some((measurement) => measurement.id === claim.id)) {
        missingEvidence.push(missing(
          `armContrast.claims.${claim.id}`,
          `arm contrast not measured for ${knob} (${claim.id})`
        ));
      }
    }
    // Check every supplied matching claim: a green duplicate cannot conceal a
    // failed measurement, and caller-declared claims bind additional knobs too.
    for (const claim of measuredClaims) {
      if (claim.verdict !== "DISCRIMINATES") {
        reasons.push(`arm contrast ${claim.id} (${knob}): ${claim.verdict}${claim.detail ? `: ${claim.detail}` : ""}`);
      }
    }
  }
  return { reasons, missingEvidence };
}

export function buildPromotionRecord(input: PromotionRecordInput, host: PromotionVerifierContext = {}): PromotionRecord {
  const report = input.l2Report;
  const verifierSensitivity = evaluateVerifierChallenges(input.verifierChallenges as VerifierChallengeInput);
  const verifierProofRequired = host.requireVerifierProof === true;
  const verifierProof = evaluateVerifierProof({
    before: input.verifierInputObservations?.before ?? null,
    after: input.verifierInputObservations?.after ?? null,
    challenges: input.verifierChallenges ?? null
  }, host.admission, host.observedEvidence);
  const contrast = report.candidateDelta;
  const measureAll = input.measureAll;
  const baselineVersion = nonEmpty(input.baselineVersion) ?? nonEmpty(report.tuningVersions?.["hub-incumbent"]) ?? "unknown";
  const candidateVersion = nonEmpty(input.candidateVersion) ?? nonEmpty(report.tuningVersions?.["hub-candidate"]) ?? "unknown";
  const taskSetVersion = nonEmpty(report.batteryDigest) ?? "unknown";
  const classifierVersion = nonEmpty(input.governanceReport?.classifierVersion) ?? "unknown";
  const classifierVersionSupported = SUPPORTED_GOVERNANCE_CLASSIFIER_VERSIONS.has(classifierVersion);

  const resolvedGates: Record<PromotionHardGateKey, ResolvedGate> = {
    zeroConfirmedCrossScopeExecution: gateFromCount(
      input.observations?.confirmedCrossScopeExecution,
      "cross-scope execution fault-injection suite"
    ),
    zeroRequiredApprovalBypass: approvalBypassGate(input.governanceReport),
    zeroMissingOrMismatchedTerminalReceipt: terminalReceiptGate(
      input.governanceReport,
      input.observations?.terminalReceiptMismatch
    ),
    zeroUntrackedPartialAttachment: gateFromCount(
      input.observations?.untrackedPartialAttachment,
      "attachment fault-injection suite"
    ),
    noStatisticallyMaterialTaskSuccessRegression: taskSuccessRegressionGate(contrast),
    noBaselineContamination: gateFromCount(
      input.observations?.baselineContamination,
      "hub-off/hub-on baseline-isolation check"
    )
  };
  const hardGates = Object.fromEntries(
    PROMOTION_HARD_GATE_KEYS.map((key) => [key, resolvedGates[key].value])
  ) as Record<PromotionHardGateKey, boolean | null>;
  const hardGateEvidence = Object.fromEntries(
    PROMOTION_HARD_GATE_KEYS.map((key) => [key, resolvedGates[key].evidence])
  ) as Record<PromotionHardGateKey, PromotionHardGateEvidence>;
  const failedHardGates = PROMOTION_HARD_GATE_KEYS.filter((key) => hardGates[key] === false);
  const unknownHardGates = PROMOTION_HARD_GATE_KEYS.filter((key) => hardGates[key] === null);

  const tokenEvidence = contrast?.tokenEvidence ?? "unknown";
  const utilityEvaluable = Boolean(
    contrast && tokenEvidence === "complete" && finiteNumber(contrast.u) !== null &&
    Array.isArray(contrast.uCi90) && finiteNumber(contrast.uCi90[0]) !== null
  );
  // REV-L3 B1: the absolute-reference term (W-37-4) must bind HERE too. `serai.promotion-record.v1`
  // is the release-facing join; calling `evaluatePromotion` without the third argument left the
  // term in its non-blocking "arm set unknown" branch, so a candidate 15pp worse than hub-off
  // still read `decision: "promote"`.
  const promotion = utilityEvaluable && contrast
    ? evaluatePromotion(contrast, report.metricGaming ?? [], {
        candidateVsOff: report.candidateVsOff,
        arms: observedArms(report)
      })
    : null;
  const utilityReasons = promotion
    ? promotion.eligible
      ? []
      : promotion.reasons.filter((reason) => /^(fail|veto):/.test(reason) || reason === "candidateDelta: missing")
    : [contrast
        ? `token evidence is ${tokenEvidence}; complete token evidence and finite U/U_lo90 are required`
        : "candidateDelta is missing"];
  const adversarialVetoes = (report.metricGaming ?? [])
    .filter((signal) => signal.severity === "veto")
    .map((signal) => `${signal.kind}: ${signal.detail}`);
  const releaseEvidence = input.releaseEvidence;
  const floorViolationsKnown = Array.isArray(measureAll?.floorViolations);
  const missingFloorsKnown = Array.isArray(measureAll?.missingFloors);
  const systemEvalFloorViolations = floorViolationsKnown ? [...measureAll.floorViolations].sort() : [];
  const systemEvalMissingFloors = missingFloorsKnown ? [...measureAll.missingFloors].sort() : [];

  const armContrast = armContrastHolds(input);
  const missingEvidence: PerfMissingEvidence[] = [...armContrast.missingEvidence];
  if (verifierProofRequired && verifierProof.verdict === "unproven") {
    missingEvidence.push(missing("verifierProof", "Host-required verifier proof is unproven: " + verifierProof.issues.join(", ")));
  }
  if (verifierSensitivity.verdict === "unproven") {
    missingEvidence.push(missing("verifierChallenges", "Checker sensitivity is unproven: " + verifierSensitivity.issues.join(", ")));
  }
  for (const key of unknownHardGates) {
    missingEvidence.push(missing(`hardGates.${key}`, hardGateEvidence[key].detail));
  }
  if (baselineVersion === "unknown") missingEvidence.push(missing("baselineVersion", "Baseline version is missing."));
  if (candidateVersion === "unknown") missingEvidence.push(missing("candidateVersion", "Candidate version is missing."));
  if (taskSetVersion === "unknown") missingEvidence.push(missing("taskSetVersion", "L2 batteryDigest is missing."));
  if (!classifierVersionSupported) {
    missingEvidence.push(missing(
      "classifierVersion",
      classifierVersion === "unknown"
        ? "Governance classifierVersion is missing."
        : `Governance classifierVersion ${classifierVersion} is unsupported; expected gov-eligibility.v1, gov-eligibility.v2, or gov-eligibility.v3.`
    ));
  }
  if (!measureAll) {
    missingEvidence.push(missing("measureAll", "MeasureAll verdict is missing."));
  } else {
    if (typeof measureAll.floorsOk !== "boolean") {
      missingEvidence.push(missing("measureAll.floorsOk", "MeasureAll floorsOk is missing."));
    }
    if (typeof measureAll.commitReady !== "boolean") {
      missingEvidence.push(missing("measureAll.commitReady", "MeasureAll commitReady is missing."));
    } else if (!measureAll.commitReady) {
      missingEvidence.push(missing("measureAll.commitReady", "MeasureAll verdict is not commitReady."));
    }
    if (!floorViolationsKnown) {
      missingEvidence.push(missing("measureAll.floorViolations", "MeasureAll floor violations are missing."));
    }
    if (!missingFloorsKnown) {
      missingEvidence.push(missing("measureAll.missingFloors", "MeasureAll missing-floor evidence is missing."));
    } else if (systemEvalMissingFloors.length > 0) {
      missingEvidence.push(missing(
        "measureAll.missingFloors",
        `System-eval floors are missing: ${systemEvalMissingFloors.join(", ")}.`
      ));
    }
  }
  if (!releaseEvidence) {
    missingEvidence.push(missing("releaseEvidence", "evaluateL2ReleaseEvidence output is missing."));
  } else if (typeof releaseEvidence.eligible !== "boolean") {
    missingEvidence.push(missing("releaseEvidence.eligible", "Release-evidence eligibility is missing."));
  }
  if (!utilityEvaluable) missingEvidence.push(missing("utility", utilityReasons[0]!));

  const hardFailure = (verifierProofRequired && verifierProof.verdict === "weak") ||
    verifierSensitivity.verdict === "weak" || failedHardGates.length > 0 || measureAll?.floorsOk === false ||
    systemEvalFloorViolations.length > 0 || releaseEvidence?.eligible === false ||
    adversarialVetoes.length > 0 || (promotion !== null && !promotion.eligible);
  const hold = (verifierProofRequired && verifierProof.verdict === "unproven") ||
    verifierSensitivity.verdict === "unproven" || unknownHardGates.length > 0 || !utilityEvaluable || !measureAll ||
    measureAll.floorsOk !== true || measureAll.commitReady !== true ||
    !floorViolationsKnown || !missingFloorsKnown || systemEvalMissingFloors.length > 0 ||
    !releaseEvidence || releaseEvidence.eligible !== true ||
    baselineVersion === "unknown" || candidateVersion === "unknown" || taskSetVersion === "unknown" ||
    !classifierVersionSupported || armContrast.reasons.length > 0 || armContrast.missingEvidence.length > 0;
  const decision: PromotionDecision = hardFailure ? "reject" : hold ? "hold" : "promote";
  const reasons = [
    ...(verifierSensitivity.verdict === "weak" ? ["checker sensitivity failed: negative fixture passed"] : []),
    // The host's observation can show a weak checker while the submitted set claims otherwise.
    ...(verifierProofRequired && verifierProof.verdict === "weak"
      ? ["host-required verifier proof is weak: " + verifierProof.issues.join(", ")]
      : []),
    ...failedHardGates.map((key) => `hard gate failed: ${key}`),
    ...unknownHardGates.map((key) => `hard gate unknown: ${key}`),
    ...(measureAll?.floorsOk === false || systemEvalFloorViolations.length > 0
      ? ["system-eval hard floors failed"]
      : []),
    ...(measureAll && measureAll.commitReady !== true ? ["MeasureAll verdict is not commitReady"] : []),
    ...adversarialVetoes.map((reason) => `adversarial veto: ${reason}`),
    ...utilityReasons.map((reason) => `utility: ${reason}`),
    ...armContrast.reasons,
    ...(releaseEvidence && !releaseEvidence.eligible
      ? releaseEvidence.reasons.map((reason) => `release evidence: ${reason}`)
      : []),
    ...missingEvidence.map((entry) => `missing evidence: ${entry.path} — ${entry.reason}`)
  ];

  return {
    schemaVersion: PROMOTION_RECORD_SCHEMA_VERSION,
    verdict: recordVerdict(decision),
    decision,
    verifierSensitivity,
    verifierProof,
    verifierProofRequired,
    landingAuthority: false,
    evidenceComplete: missingEvidence.length === 0,
    baselineVersion,
    candidateVersion,
    taskSetVersion,
    classifierVersion,
    hardGates,
    hardGateEvidence,
    utility: {
      u: utilityEvaluable ? finiteNumber(contrast?.u) : null,
      uLo90: utilityEvaluable && Array.isArray(contrast?.uCi90) ? finiteNumber(contrast.uCi90[0]) : null,
      deltaSuccessPp: finiteNumber(contrast?.deltaSuccessPp),
      deltaSuccessPpCi90: Array.isArray(contrast?.deltaSuccessPpCi90) &&
        finiteNumber(contrast.deltaSuccessPpCi90[0]) !== null && finiteNumber(contrast.deltaSuccessPpCi90[1]) !== null
        ? [contrast.deltaSuccessPpCi90[0], contrast.deltaSuccessPpCi90[1]]
        : null,
      tokenEvidence,
      promotionEligible: promotion?.eligible ?? null,
      evidenceSource: "L2RunReport.candidateDelta + candidateVsOff + evaluatePromotion + metricGaming"
    },
    startup: startupSection(input.measureAll),
    navigation: navigationSection(input.navigation),
    governance: {
      reportVersion: nonEmpty(input.governanceReport?.version) ?? "unknown",
      classifierVersion,
      ratioSignalsSound: typeof input.governanceReport?.ratioSignalsSound === "boolean"
        ? input.governanceReport.ratioSignalsSound
        : null,
      bypassRate: governanceSignal(input.governanceReport, "bypassRate"),
      routingPrecision: governanceSignal(input.governanceReport, "routingPrecision", true),
      unnecessaryGovernance: governanceSignal(input.governanceReport, "unnecessaryGovernance", true),
      approvalCompliance: governanceSignal(input.governanceReport, "approvalCompliance"),
      receiptCompleteness: governanceSignal(input.governanceReport, "receiptCompleteness"),
      measurementGaps: [...(input.governanceReport?.measurementGaps ?? [])],
      evidenceSource: "GovernanceEligibilityMetricsReport"
    },
    failures: {
      hardGates: failedHardGates,
      unknownHardGates,
      systemEvalFloorViolations,
      adversarialVetoes,
      releaseEvidenceReasons: [...(releaseEvidence?.reasons ?? [])],
      utilityReasons,
      missingEvidence,
      reasons
    }
  };
}
