import { DEFAULT_TUNING, sha256 } from "@serai/core";
import {
  classifyArmContrast,
  L0_ARM_CONTRAST_CLAIMS,
  L0_ARM_CONTRAST_MIN_DELTA,
  type L0ArmContrastReport,
  type L0ArmContrastScenarioResult,
  type L0ArmContrastVerdict
} from "./arm-contrast-contract.js";
import type { BenchDecision, BenchScenario, BenchScenarioResult, BenchScenarioVerdict } from "./types.js";
import { BENCH_DEFAULT_MIN_SCORE } from "./types.js";
import type { L0ArmContrastCorpora } from "./arm-contrast.js";
import { auditCorpusQuality, type CorpusQualityReport } from "./corpus-quality.js";

export const L0_DIAGNOSTIC_COVERAGE_SCHEMA = "serai.l0-diagnostic-coverage.v1";
export const L0_DIAGNOSTIC_CLAIM_SET_SHA256 = sha256(L0_ARM_CONTRAST_CLAIMS);

export interface L0DiagnosticObservation {
  scenarioId: string;
  composite?: number;
  violationCount?: number;
  verdict?: BenchScenarioVerdict | "ERROR";
}

export interface L0DiagnosticScenario {
  scenarioId: string;
  scenarioSha256: string;
  decision: BenchDecision;
  provenance: BenchScenario["provenance"]["kind"];
  knownGap: {
    id: string;
    reason: string | null;
    expectedComposite: number | null;
    expectedViolationCount: number | null;
    pinMode: "exact" | "at-least";
  } | null;
  observation: L0DiagnosticObservation | null;
}

export interface L0DiagnosticContrastContract {
  corpus: string;
  scenarioId: string;
  scenarioSha256: string;
  minScore: number;
}

export interface L0DiagnosticClaimCoverage {
  claimId: string;
  subsystem: string;
  knob: string;
  defaultKnobValue: unknown;
  expectedScenarioKeys: string[];
  /** Membership in the corpus that produced the L0 scalar, not proof of a contrast. */
  primaryCorpusScenarioKeys: string[];
  missingFromPrimaryCorpus: string[];
  contrastStatus: L0ArmContrastVerdict | "NOT_MEASURED" | "PARTIAL" | "INVALID_EVIDENCE";
  measuredScenarioKeys: string[];
  missingContrastScenarioKeys: string[];
  reasons: string[];
}

export interface L0DiagnosticAdmission {
  status: "COMPLETE" | "INCOMPLETE" | "FAIL";
  corpusQualityStatus: CorpusQualityReport["status"] | "UNKNOWN";
  expectedClaimCount: number;
  discriminatingClaimIds: string[];
  failedClaimIds: string[];
  incompleteClaimIds: string[];
  knownGapScenarioIds: string[];
  unobservedScenarioIds: string[];
  reasons: string[];
}

/**
 * A companion to frozen L0 scores. COMPLETE means the named diagnostic claims were measured;
 * it never means known gaps are fixed, the selected tuning is best, or agents benefit.
 * Registry arms are fixed subsystem probes, distinct from an incumbent/candidate comparison.
 */
export interface L0DiagnosticCoverage {
  schemaVersion: typeof L0_DIAGNOSTIC_COVERAGE_SCHEMA;
  claimSetSha256: string;
  primaryCorpusSha256: string;
  /** Integrity of retained evidence fields, distinct from the source-corpus identity. */
  evidenceSha256: string;
  corpusQuality: CorpusQualityReport;
  inputIssues: string[];
  scenarios: L0DiagnosticScenario[];
  contrastReport: L0ArmContrastReport | null;
  contrastScenarioContracts: L0DiagnosticContrastContract[];
  contrastScope: "fixed-registry-arms";
  measurementScope: "selected-corpus" | "registered-contrasts";
  claims: L0DiagnosticClaimCoverage[];
  admission: L0DiagnosticAdmission;
  unmeasured: { emptyStoreRecovery: "UNKNOWN"; providerOutage: "UNKNOWN"; agentTaskBenefit: "UNKNOWN" };
  limitations: string[];
}

const key = (row: { corpus: string; scenarioId: string }) => `${row.corpus}/${row.scenarioId}`;
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const count = (value: unknown): value is number => finite(value) && Number.isInteger(value) && value >= 0;
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const corpusQualityLimits = auditCorpusQuality([]).limits;
export const L0_DIAGNOSTIC_UNMEASURED = { emptyStoreRecovery: "UNKNOWN", providerOutage: "UNKNOWN", agentTaskBenefit: "UNKNOWN" } as const;
export const L0_DIAGNOSTIC_LIMITATIONS = [
      "COMPLETE describes executed diagnostic coverage, not tuning readiness or absence of known gaps.",
      "The fixed registry ON/OFF arms establish subsystem discrimination; they do not measure the selected incumbent/candidate intervention.",
      "Public-corpus membership alone cannot establish a mechanism. Supplemental contrast and vector fixtures may lie outside that corpus.",
      "A discriminating exact-tie fixture establishes a nonzero effect only; it does not establish useful strength under distractor density or budget pressure.",
      "No empty-store recovery, real provider outage or agent task outcome is measured here. Source identity and execution authenticity require the producing artifact's admission contract."
    ] as const;

function validCorpusQualityReport(value: unknown, scenarioIds: Set<string>, scenarioCount: number): value is CorpusQualityReport {
  if (!record(value) || value.schemaVersion !== "serai.corpus-quality.v1" || !record(value.counts)) return false;
  const fields = ["total", "sourceBackedScenarios", "emptyDataset", "demoDataset", "heldOutScenarios", "heldOutEligibleScenarios",
    "uniqueSourceDocuments", "uniqueSourceGroups", "templateFamilies", "realTrace", "unreviewed"] as const;
  const rawCounts = value.counts;
  if (!fields.every(field => count(rawCounts[field])) || !Object.values(rawCounts).every(count)) return false;
  const counts = rawCounts as CorpusQualityReport["counts"];
  if (counts.total !== scenarioCount || counts.emptyDataset + counts.demoDataset !== scenarioCount ||
    [counts.sourceBackedScenarios, counts.heldOutScenarios, counts.realTrace, counts.unreviewed, counts.uniqueSourceGroups].some(n => n > scenarioCount) ||
    counts.heldOutEligibleScenarios > Math.min(counts.heldOutScenarios, counts.sourceBackedScenarios, counts.emptyDataset)) return false;
  const strings = (raw: unknown, required = false): raw is string[] => Array.isArray(raw) && (!required || raw.length > 0) && raw.every(nonempty) && new Set(raw).size === raw.length;
  const references = (raw: unknown, required = false) => strings(raw, required) && raw.every(id => scenarioIds.has(id));
  const splits = (raw: unknown) => strings(raw, true) && raw.every(split => split === "development" || split === "held-out");
  if (!Array.isArray(value.issues) || !value.issues.every(issue => record(issue) && ["error", "warning"].includes(String(issue.severity)) &&
    nonempty(issue.code) && nonempty(issue.detail) && references(issue.scenarioIds))) return false;
  if (!Array.isArray(value.sourceDocuments) || !value.sourceDocuments.every(row => record(row) && nonempty(row.uri) &&
    strings(row.revisions, true) && splits(row.splits) && references(row.scenarioIds, true))) return false;
  if (!Array.isArray(value.templateFamilies) || !value.templateFamilies.every(row => record(row) && nonempty(row.family) &&
    splits(row.splits) && references(row.scenarioIds, true))) return false;
  if (!Array.isArray(value.duplicateClusters) || !value.duplicateClusters.every(row => references(row, true) && (row as string[]).length >= 2)) return false;
  if (counts.uniqueSourceDocuments !== value.sourceDocuments.length || counts.templateFamilies !== value.templateFamilies.length ||
    new Set(value.sourceDocuments.map(row => (row as { uri: string }).uri)).size !== value.sourceDocuments.length ||
    new Set(value.templateFamilies.map(row => (row as { family: string }).family)).size !== value.templateFamilies.length) return false;
  const limits = value.limits;
  if (!strings(limits, true) || !corpusQualityLimits.every(limit => limits.includes(limit))) return false;
  const derived = value.issues.some(issue => (issue as { severity: string }).severity === "error") ? "INVALID" : value.issues.length ? "LIMITED" : "REVIEWABLE";
  return value.status === derived && !(derived === "REVIEWABLE" && (counts.unreviewed > 0 || value.duplicateClusters.length > 0));
}

function evidenceDigest(value: Pick<L0DiagnosticCoverage, "measurementScope" | "scenarios" | "corpusQuality" | "inputIssues" | "contrastReport" | "contrastScenarioContracts" | "limitations" | "unmeasured">): string {
  return sha256({ measurementScope: value.measurementScope, scenarios: value.scenarios, corpusQuality: value.corpusQuality,
    inputIssues: value.inputIssues, contrastReport: value.contrastReport, contrastScenarioContracts: value.contrastScenarioContracts, limitations: value.limitations, unmeasured: value.unmeasured });
}

/** Keep the observation that was already scored. This never compiles another frame. */
export function diagnosticObservations(results: readonly BenchScenarioResult[]): L0DiagnosticObservation[] {
  return results.map(row => ({ scenarioId: row.scenarioId, composite: row.composite, verdict: row.verdict,
    violationCount: row.scorerResults.reduce((sum, scorer) => sum + scorer.violations.length, 0) }));
}

/** Bind every ON bar to the same loaded definition the existing contrast runner received. */
export function diagnosticContrastContracts(corpora: L0ArmContrastCorpora): L0DiagnosticContrastContract[] {
  const definitions = new Map<string, L0DiagnosticContrastContract>();
  for (const claim of L0_ARM_CONTRAST_CLAIMS) for (const reference of claim.scenarios) {
    const scenario = reference.corpus === "vector-arm"
      ? corpora.vectorArm.find(row => row.scenario.scenarioId === reference.scenarioId)?.scenario
      : corpora[reference.corpus].find(row => row.scenarioId === reference.scenarioId);
    if (scenario) definitions.set(key(reference), { ...reference, scenarioSha256: sha256(scenario), minScore: scenario.minScore ?? BENCH_DEFAULT_MIN_SCORE });
  }
  return [...definitions.values()].sort((a, b) => key(a).localeCompare(key(b)));
}

function observationVerdict(value: unknown, requireBar: boolean, expectedMinScore?: number): L0ArmContrastVerdict | "INVALID_EVIDENCE" {
  if (!record(value)) return "INVALID_EVIDENCE";
  if (value.verdict === "MISSING_SCENARIO" && value.on === null && value.off === null && value.onBar === null && value.compositeDelta === null && value.violationDelta === null) return "MISSING_SCENARIO";
  const on = value.on, off = value.off, bar = value.onBar;
  if (!record(on) || !record(off) || !record(bar) || !finite(on.composite) || !finite(off.composite) ||
    on.composite < 0 || on.composite > 1 || off.composite < 0 || off.composite > 1 ||
    !count(on.violationCount) || !count(off.violationCount) || !finite(bar.minScore) || bar.minScore < 0 ||
    typeof bar.met !== "boolean" || bar.met !== (on.violationCount === 0 && on.composite >= bar.minScore) ||
    (expectedMinScore !== undefined && bar.minScore !== expectedMinScore)) return "INVALID_EVIDENCE";
  const delta = on.composite - off.composite, violations = off.violationCount - on.violationCount;
  if (!finite(value.compositeDelta) || Math.abs(value.compositeDelta - delta) > 1e-12 || value.violationDelta !== violations) return "INVALID_EVIDENCE";
  const contrasted = classifyArmContrast({ composite: on.composite, violationCount: on.violationCount }, { composite: off.composite, violationCount: off.violationCount });
  const verdict = contrasted === "DISCRIMINATES" && requireBar && !bar.met ? "WEAKENED" : contrasted;
  return value.verdict === verdict ? verdict : "INVALID_EVIDENCE";
}

const severity: Record<L0ArmContrastVerdict | "INVALID_EVIDENCE", number> = {
  DISCRIMINATES: 0, MISSING_SCENARIO: 1, NO_CONTRAST: 2, WEAKENED: 3, INVERTED: 4, INVALID_EVIDENCE: 5
};

function projectClaims(scenarioIds: Set<string>, contrast: unknown, contracts: readonly L0DiagnosticContrastContract[] = []): L0DiagnosticClaimCoverage[] {
  const supplied = record(contrast) && Array.isArray(contrast.results) ? contrast.results : [];
  const contractValid = record(contrast) && contrast.minDelta === L0_ARM_CONTRAST_MIN_DELTA;
  return L0_ARM_CONTRAST_CLAIMS.map(claim => {
    const expected = claim.scenarios.map(key);
    const inCorpus = claim.scenarios.filter(row => scenarioIds.has(row.scenarioId)).map(key);
    const matches = supplied.filter(row => record(row) && row.claimId === claim.id);
    const entry = matches.length === 1 && record(matches[0]) ? matches[0] : undefined;
    const observations = entry && Array.isArray(entry.scenarios) ? entry.scenarios : [];
    const observedKeys = observations.flatMap(row => record(row) && typeof row.corpus === "string" && typeof row.scenarioId === "string" ? [key(row as { corpus: string; scenarioId: string })] : []);
    const missing = expected.filter(id => !observedKeys.includes(id));
    const expectedBar = (row: unknown) => record(row) ? contracts.find(contract => contract.corpus === row.corpus && contract.scenarioId === row.scenarioId)?.minScore : undefined;
    const missingContracts = expected.filter(id => !contracts.some(contract => key(contract) === id));
    const measured = observations.flatMap(row => record(row) && observationVerdict(row, Boolean(claim.onMeetsBar), expectedBar(row)) !== "INVALID_EVIDENCE" && row.verdict !== "MISSING_SCENARIO" ? [key(row as unknown as L0ArmContrastScenarioResult)] : []);
    const reasons: string[] = [];
    let status: L0DiagnosticClaimCoverage["contrastStatus"];
    if (contrast === null || contrast === undefined) {
      status = "NOT_MEASURED";
      reasons.push("No subsystem ON/OFF observation was supplied; corpus membership is not mechanism evidence.");
    } else if (!contractValid || matches.length > 1 || (entry && (entry.knob !== claim.knob || entry.subsystem !== claim.subsystem)) ||
      observedKeys.length !== observations.length || new Set(observedKeys).size !== observedKeys.length || observedKeys.some(id => !expected.includes(id))) {
      status = "INVALID_EVIDENCE";
      reasons.push("Contrast identity, threshold, claim descriptor or scenario membership does not match the registered claim.");
    } else if (!entry) {
      status = "PARTIAL";
      reasons.push(`Missing ${missing.length} of ${expected.length} expected contrast scenarios.`);
    } else {
      status = observations.reduce<L0ArmContrastVerdict | "INVALID_EVIDENCE">((worst, row) => {
        const verdict = observationVerdict(row, Boolean(claim.onMeetsBar), expectedBar(row));
        return severity[verdict] > severity[worst] ? verdict : worst;
      }, "DISCRIMINATES");
      // A failed observation remains failed beside absent rows. Missing evidence must not
      // downgrade an already observed severed or inverted subsystem to merely incomplete.
      if (missing.length || missingContracts.length || measured.length < expected.length) {
        if (status === "DISCRIMINATES" || status === "MISSING_SCENARIO") status = "PARTIAL";
        reasons.push(`Missing contrast scenarios=${missing.length}; missing source bar contracts=${missingContracts.length}.`);
      } else if (status !== "INVALID_EVIDENCE" && (entry.verdict !== status || entry.passed !== (status === "DISCRIMINATES"))) status = "INVALID_EVIDENCE";
      if (status !== "DISCRIMINATES") reasons.push(`${claim.id}: ${status}; the observed subsystem claim is not established.`);
    }
    return {
      claimId: claim.id, subsystem: claim.subsystem, knob: claim.knob,
      defaultKnobValue: DEFAULT_TUNING.knobs[claim.knob]?.value ?? null,
      expectedScenarioKeys: expected, primaryCorpusScenarioKeys: inCorpus,
      missingFromPrimaryCorpus: expected.filter(id => !inCorpus.includes(id)),
      contrastStatus: status, measuredScenarioKeys: measured,
      missingContrastScenarioKeys: expected.filter(id => !measured.includes(id)), reasons
    };
  });
}

function summarize(scenarios: readonly L0DiagnosticScenario[], claims: L0DiagnosticClaimCoverage[], extraReasons: string[] = [], scope: L0DiagnosticCoverage["measurementScope"] = "selected-corpus"): L0DiagnosticAdmission {
  const failedClaimIds = claims.filter(row => ["NO_CONTRAST", "WEAKENED", "INVERTED", "INVALID_EVIDENCE"].includes(row.contrastStatus)).map(row => row.claimId);
  const incompleteClaimIds = claims.filter(row => ["NOT_MEASURED", "PARTIAL", "MISSING_SCENARIO"].includes(row.contrastStatus)).map(row => row.claimId);
  const unobservedScenarioIds = scenarios.filter(row => !row.observation || row.observation.verdict === "ERROR").map(row => row.scenarioId);
  const missingPrimary = scope === "selected-corpus" && (!scenarios.length || unobservedScenarioIds.length > 0);
  return {
    status: failedClaimIds.length ? "FAIL" : incompleteClaimIds.length || missingPrimary || extraReasons.length ? "INCOMPLETE" : "COMPLETE",
    corpusQualityStatus: "UNKNOWN",
    expectedClaimCount: L0_ARM_CONTRAST_CLAIMS.length,
    discriminatingClaimIds: claims.filter(row => row.contrastStatus === "DISCRIMINATES").map(row => row.claimId),
    failedClaimIds, incompleteClaimIds,
    knownGapScenarioIds: scenarios.filter(row => row.knownGap).map(row => row.scenarioId),
    unobservedScenarioIds,
    reasons: [...extraReasons, ...claims.flatMap(row => row.reasons.map(reason => `${row.claimId}: ${reason}`)),
      ...(scope === "selected-corpus" && !scenarios.length ? ["The primary corpus is empty."] : []),
      ...(scope === "selected-corpus" && unobservedScenarioIds.length ? [`No primary-corpus observation for ${unobservedScenarioIds.join(", ")}.`] : [])]
  };
}

export function buildL0DiagnosticCoverage(input: {
  scenarios: readonly BenchScenario[];
  observations: readonly L0DiagnosticObservation[];
  contrastReport?: L0ArmContrastReport | null;
  contrastScenarioContracts?: readonly L0DiagnosticContrastContract[];
  measurementScope?: L0DiagnosticCoverage["measurementScope"];
}): L0DiagnosticCoverage {
  const observed = new Map(input.observations.map(row => [row.scenarioId, row]));
  const scenarios = [...input.scenarios].sort((a, b) => a.scenarioId.localeCompare(b.scenarioId)).map((scenario): L0DiagnosticScenario => ({
    scenarioId: scenario.scenarioId, scenarioSha256: sha256(scenario), decision: scenario.decision, provenance: scenario.provenance.kind,
    knownGap: scenario.knownGap === undefined ? null : {
      id: scenario.knownGap, reason: scenario.knownGapReason ?? null,
      expectedComposite: scenario.expectedComposite ?? null, expectedViolationCount: scenario.expectedViolationCount ?? null,
      pinMode: scenario.knownGapPinMode ?? "exact"
    },
    observation: observed.get(scenario.scenarioId) ?? null
  }));
  const contrastReport = input.contrastReport ?? null;
  const contrastScenarioContracts = [...(input.contrastScenarioContracts ?? [])];
  const measurementScope = input.measurementScope ?? "selected-corpus";
  const claims = projectClaims(new Set(scenarios.map(row => row.scenarioId)), contrastReport, contrastScenarioContracts);
  const extra = new Set(input.observations.map(row => row.scenarioId)).size !== input.observations.length || new Set(scenarios.map(row => row.scenarioId)).size !== scenarios.length
    ? ["Duplicate scenario identities cannot establish diagnostic coverage."] : [];
  if (input.observations.some(row => !scenarios.some(scenario => scenario.scenarioId === row.scenarioId))) extra.push("Observation identity is outside the primary corpus.");
  const coverage: L0DiagnosticCoverage = {
    schemaVersion: L0_DIAGNOSTIC_COVERAGE_SCHEMA, claimSetSha256: L0_DIAGNOSTIC_CLAIM_SET_SHA256,
    primaryCorpusSha256: sha256(scenarios.map(row => [row.scenarioId, row.scenarioSha256])), scenarios,
    evidenceSha256: "",
    corpusQuality: auditCorpusQuality(input.scenarios), inputIssues: extra,
    contrastReport, contrastScenarioContracts, contrastScope: "fixed-registry-arms", measurementScope,
    claims, admission: summarize(scenarios, claims, extra, measurementScope),
    unmeasured: { ...L0_DIAGNOSTIC_UNMEASURED },
    limitations: [...L0_DIAGNOSTIC_LIMITATIONS]
  };
  coverage.evidenceSha256 = evidenceDigest(coverage);
  coverage.admission = readL0DiagnosticAdmission(coverage);
  return coverage;
}

/** Attach already executed registered contrasts without re-running or replacing scored rows. */
export function withL0DiagnosticContrasts(coverage: L0DiagnosticCoverage, contrastReport: L0ArmContrastReport, contrastScenarioContracts: readonly L0DiagnosticContrastContract[]): L0DiagnosticCoverage {
  const claims = projectClaims(new Set(coverage.scenarios.map(row => row.scenarioId)), contrastReport, contrastScenarioContracts);
  const inputIssues = [...coverage.inputIssues];
  if (coverage.evidenceSha256 !== evidenceDigest(coverage)) inputIssues.push("Existing diagnostic evidence was changed before contrast attachment.");
  const next = { ...coverage, inputIssues, contrastReport, contrastScenarioContracts: [...contrastScenarioContracts], claims };
  next.evidenceSha256 = evidenceDigest(next);
  return { ...next, admission: readL0DiagnosticAdmission(next) };
}

/**
 * Recompute at a projection boundary; never trust a serialized COMPLETE or the contrast's
 * pooled passed flag. Missing legacy evidence remains visible and partial claims keep their
 * registered denominator. This is structural admission, not proof that a producer executed.
 */
export function readL0DiagnosticAdmission(value: unknown): L0DiagnosticAdmission {
  if (!record(value) || value.schemaVersion !== L0_DIAGNOSTIC_COVERAGE_SCHEMA || value.claimSetSha256 !== L0_DIAGNOSTIC_CLAIM_SET_SHA256 || !Array.isArray(value.scenarios)) {
    return summarize([], projectClaims(new Set(), null), ["Missing, legacy or incompatible L0 diagnostic coverage contract."]);
  }
  const verdicts = ["PASS", "FAIL", "EXPECTED_SHORTFALL", "KNOWN_GAP_REGRESSED", "KNOWN_GAP_IMPROVED", "KNOWN_GAP_UNEXPECTED_PASS", "KNOWN_GAP_UNPINNED"];
  const validGap = (gap: unknown): boolean => gap === null || record(gap) && typeof gap.id === "string" && gap.id.length > 0 &&
    (gap.reason === null || typeof gap.reason === "string") && (gap.expectedComposite === null || finite(gap.expectedComposite) && gap.expectedComposite >= 0 && gap.expectedComposite <= 1) &&
    (gap.expectedViolationCount === null || count(gap.expectedViolationCount)) && (gap.pinMode === "exact" || gap.pinMode === "at-least");
  const validObservation = (observation: unknown, scenarioId: unknown): boolean => observation === null || record(observation) && observation.scenarioId === scenarioId &&
    (observation.verdict === "ERROR" || finite(observation.composite) && observation.composite >= 0 && observation.composite <= 1 && count(observation.violationCount) && verdicts.includes(String(observation.verdict)));
  const validScenario = (row: unknown): row is L0DiagnosticScenario => record(row) && typeof row.scenarioId === "string" && row.scenarioId.length > 0 && /^[0-9a-f]{64}$/.test(String(row.scenarioSha256)) &&
    ["frame.compile", "hints.skills", "hints.tools", "retrieval.rank", "digest.delta", "render.stability"].includes(String(row.decision)) &&
    ["real-trace", "friction", "synthetic"].includes(String(row.provenance)) && validGap(row.knownGap) && validObservation(row.observation, row.scenarioId);
  if (!value.scenarios.every(validScenario)) return summarize([], projectClaims(new Set(), null), ["Malformed L0 diagnostic scenario evidence."]);
  const scenarios = value.scenarios;
  const ids = new Set(scenarios.map(row => row.scenarioId));
  const extra: string[] = [];
  if (!Array.isArray(value.limitations) || !value.limitations.every(nonempty) ||
      !L0_DIAGNOSTIC_LIMITATIONS.every(limit => (value.limitations as unknown[]).includes(limit))) extra.push("Missing authored diagnostic limitations.");
  if (sha256(value.unmeasured ?? null) !== sha256(L0_DIAGNOSTIC_UNMEASURED)) extra.push("Missing or changed diagnostic unknowns.");
  if (!Array.isArray(value.inputIssues) || !value.inputIssues.every(issue => typeof issue === "string")) extra.push("Missing diagnostic input validation results.");
  else extra.push(...value.inputIssues);
  if (ids.size !== scenarios.length) extra.push("Duplicate scenario identities in L0 diagnostic coverage.");
  if (value.primaryCorpusSha256 !== sha256(scenarios.map(row => [row.scenarioId, row.scenarioSha256]))) extra.push("Primary corpus identity does not match the diagnostic scenario manifest.");
  if (value.evidenceSha256 !== evidenceDigest(value as unknown as L0DiagnosticCoverage)) extra.push("Retained diagnostic evidence changed after its producing observation.");
  if (value.contrastScope !== "fixed-registry-arms") extra.push("Unknown diagnostic contrast scope.");
  if (value.measurementScope !== "selected-corpus" && value.measurementScope !== "registered-contrasts") extra.push("Unknown primary observation scope.");
  const rawContracts = Array.isArray(value.contrastScenarioContracts) ? value.contrastScenarioContracts : [];
  const validContract = (row: unknown): row is L0DiagnosticContrastContract => record(row) && typeof row.corpus === "string" && typeof row.scenarioId === "string" &&
    /^[0-9a-f]{64}$/.test(String(row.scenarioSha256)) && finite(row.minScore) && row.minScore >= 0;
  const contracts = rawContracts.filter(validContract);
  if (contracts.length !== rawContracts.length || new Set(contracts.map(key)).size !== contracts.length) extra.push("Malformed or duplicated contrast scenario contracts.");
  if (contracts.some(contract => scenarios.some(scenario => scenario.scenarioId === contract.scenarioId && scenario.scenarioSha256 !== contract.scenarioSha256))) extra.push("Primary and contrast scenario source identities disagree.");
  if (record(value.contrastReport) && Array.isArray(value.contrastReport.results) && value.contrastReport.results.some(row => !record(row) || !L0_ARM_CONTRAST_CLAIMS.some(claim => claim.id === row.claimId))) extra.push("Unregistered contrast claim in diagnostic evidence.");
  const quality = value.corpusQuality;
  const validQuality = validCorpusQualityReport(quality, ids, scenarios.length);
  if (!validQuality) extra.push("Missing or inconsistent corpus-quality audit; independence limits are unavailable.");
  return {
    ...summarize(scenarios, projectClaims(ids, value.contrastReport, contracts), extra, value.measurementScope === "registered-contrasts" ? "registered-contrasts" : "selected-corpus"),
    corpusQualityStatus: validQuality ? quality.status : "UNKNOWN"
  };
}
