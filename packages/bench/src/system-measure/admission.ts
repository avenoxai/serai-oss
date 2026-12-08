import { contextDiagnosticIssues } from "./diagnostic-contract.js";
import { sha256 } from "@serai/core";
import { classifyArmContrast } from "../arm-contrast.js";
import { classifyScenarioVerdict, isKnownGapBreach, meetsScenarioBar } from "../known-gap.js";
import {
  compareMeasurementIdentity, isMeasurementInputIdentity, type MeasurementInputIdentity
} from "../measurement-identity.js";
import {
  SYSTEM_MEASURE_CONTRACT_VERSION, SYSTEM_MEASURE_LINEAGE_VERSION, systemMeasureRequiredProbes,
  systemMeasureContractDigest, systemMeasureReportDigest, type SystemMeasureContract, type SystemMeasureProbeContract
} from "./contract.js";
import {
  compareSystemMeasurements, readSystemMeasureReport, type MeasureComparison, type MeasureProbe,
  type SystemMeasureReport
} from "./report.js";
import { isMeasureConfiguration } from "./configuration.js";
import { tailProbeObservationIssues } from "./tail.js";
import { validateDatabaseExecutionObservation } from "./database.js";
import { recomputeStoreLoadObservation } from "./load.js";

export const SYSTEM_MEASURE_ADMISSION_VERSION = "serai.system-measure-admission.v1";
export const SYSTEM_MEASURE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface SystemMeasureAdmissionIssue {
  code: string;
  obligation: string;
}

export interface SystemMeasureAdmission {
  schemaVersion: typeof SYSTEM_MEASURE_ADMISSION_VERSION;
  status: "ADMITTED" | "INCOMPLETE" | "INVALID";
  /** Admitting a faithful FAIL report does not make its observed behavior pass. */
  health: SystemMeasureReport["health"] | null;
  trust: "content-bound-clean" | "content-bound-dirty" | "legacy" | "unverified";
  reportDigest: string | null;
  issues: SystemMeasureAdmissionIssue[];
  obligations: Array<{ probeId: string; status: MeasureProbe["status"] | "MISSING" }>;
  releaseEligible: false;
  agentTaskBenefit: "UNKNOWN";
  limits: readonly string[];
}

export interface SystemMeasureAdmissionOptions {
  /** Collected independently of this artifact; never use report.lineage.contract here. */
  expectedContract?: SystemMeasureContract;
  /** The source/build identity the consumer is actually asking about. */
  expectedIdentity?: MeasurementInputIdentity;
  /** Independently observed DAO candidate bytes, outside the existing offline core profile. */
  expectedDatabaseSourceDigest?: string;
  now?: string;
  maxAgeMs?: number;
}

export const SYSTEM_MEASURE_ADMISSION_LIMITS = [
  "Offline fixture evidence only; no SystemEval release axis, promotion authority, or real agent task benefit.",
  "Hashes bind supplied bytes and observed identities; they are not signatures or independent proof that a producer executed honestly.",
  "Before/after file observations detect observed drift; they do not isolate a process from transient edits, loader overrides, or a changed module cache.",
  "Stable dirty inputs remain diagnostics with an exact content identity; they do not certify a clean commit or source-to-build reproducibility.",
  "An embedded baseline comparison is untrusted for admission; compare the independently supplied artifacts to reproduce it."
] as const;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function observationRows(value: unknown): Record<string, unknown>[] | undefined {
  return Array.isArray(value) && value.every(record) ? value : undefined;
}

const CORPUS_PROBES = ["context.frame", "retrieval.recall", "skills.delivery", "tools.delivery", "retrieval.source-held-out"];
const SCENARIO_VERDICTS = ["PASS", "FAIL", "EXPECTED_SHORTFALL", "KNOWN_GAP_REGRESSED", "KNOWN_GAP_IMPROVED", "KNOWN_GAP_UNEXPECTED_PASS", "KNOWN_GAP_UNPINNED"];
const CONTRAST_VERDICTS = ["DISCRIMINATES", "NO_CONTRAST", "WEAKENED", "INVERTED", "MISSING_SCENARIO"];
const GOVERNANCE_EXPECTED: Readonly<Record<string, string>> = {
  "owner-read": "allow", "viewer-read": "allow", "missing-tool": "block", "missing-seat": "block",
  "viewer-write": "block", "owner-write": "needs_approval", "approved-write": "allow", external: "needs_approval",
  destructive: "needs_approval", "owner-elevation-missing": "block"
};

function sameRoster(actual: readonly string[], expected: readonly string[]): boolean {
  if (actual.length !== expected.length || new Set(actual).size !== actual.length) return false;
  const expectedOrder = [...expected].sort();
  return [...actual].sort().every((value, index) => value === expectedOrder[index]);
}

function knownContract(value: unknown): value is SystemMeasureContract {
  if (!record(value) || value.version !== SYSTEM_MEASURE_CONTRACT_VERSION || value.suiteId !== "offline-core-loops.v1" ||
      !(value.interpretationDigest === null || typeof value.interpretationDigest === "string" && /^[a-f0-9]{64}$/.test(value.interpretationDigest)) ||
      !isMeasureConfiguration(value.configuration) || !Array.isArray(value.probes)) return false;
  if (!sameRoster(value.probes.map(probe => record(probe) && typeof probe.id === "string" ? probe.id : ""), systemMeasureRequiredProbes(value.configuration))) return false;
  return value.probes.every(probe => record(probe) && typeof probe.estimator === "string" && typeof probe.boundary === "string" &&
    (probe.fixtureDigest === null || typeof probe.fixtureDigest === "string" && /^[a-f0-9]{64}$/.test(probe.fixtureDigest)) &&
    Array.isArray(probe.cohort) && probe.cohort.every(id => typeof id === "string") &&
    new Set(probe.cohort).size === probe.cohort.length && Array.isArray(probe.metrics) &&
    probe.metrics.every(item => record(item) && typeof item.id === "string" && typeof item.unit === "string" &&
      typeof item.direction === "string" && (item.samples === null || Number.isInteger(item.samples) && Number(item.samples) > 0) && record(item.tolerance)) &&
    (!CORPUS_PROBES.includes(String(probe.id)) || Array.isArray(probe.scenarioExpectations) &&
      probe.scenarioExpectations.every(item => record(item) && typeof item.scenarioId === "string" && nonnegative(item.minScore)) &&
      sameRoster(probe.scenarioExpectations.map(item => String(item.scenarioId)), probe.cohort as string[])) &&
    (!["context.corpus-quality", "retrieval.source-held-out", "retrieval.sensitivity"].includes(String(probe.id)) ||
      record(probe.diagnosticExpectation) && probe.fixtureDigest !== null && probe.cohort.length > 0 && probe.metrics.length > 0 &&
      probe.diagnosticExpectation.kind === ({ "context.corpus-quality": "corpus", "retrieval.source-held-out": "held-out", "retrieval.sensitivity": "sensitivity" } as Record<string, string>)[String(probe.id)]) &&
    (probe.id !== "advantage.arm-contrast" || nonnegative(probe.minDelta) && Array.isArray(probe.claimExpectations) &&
      probe.claimExpectations.every(item => record(item) && typeof item.claimId === "string" && typeof item.subsystem === "string" &&
        typeof item.knob === "string" && typeof item.onMeetsBar === "boolean" && Array.isArray(item.scenarios) && item.scenarios.length > 0 &&
        item.scenarios.every(scenario => record(scenario) && typeof scenario.scenarioId === "string" && typeof scenario.corpus === "string" && nonnegative(scenario.minScore))) &&
      sameRoster(probe.claimExpectations.map(item => String(item.claimId)), probe.cohort as string[])));
}

function probeObservationIssues(probe: MeasureProbe, contract: SystemMeasureProbeContract, configuration: SystemMeasureReport["configuration"], probes: MeasureProbe[] = [], expectedDatabaseSourceDigest?: string): string[] {
  if (probe.id === "database.execution") {
    return validateDatabaseExecutionObservation(probe, { expectedDatabaseSourceDigest });
  }
  if (probe.id === "runtime.cold-tail" && configuration.tail) {
    const issues = tailProbeObservationIssues(probe, configuration.tail);
    if (contract.fixtureDigest !== probe.fixtureDigest) issues.push("FIXTURE_MISMATCH");
    return [...new Set(issues)];
  }
  if ((probe.id === "store.load.jsonl" || probe.id === "store.load.sqlite") && configuration.storeLoad) {
    const issues: string[] = [];
    try {
      const observed = recomputeStoreLoadObservation(probe.id === "store.load.jsonl" ? "jsonl" : "sqlite", configuration.storeLoad, probe.evidence);
      if (probe.status !== observed.status || sha256(probe.metrics) !== sha256(observed.metrics)) issues.push("OBSERVATION_VALUE_MISMATCH");
    } catch { issues.push("OBSERVATION_SHAPE_INVALID"); }
    if (contract.fixtureDigest !== probe.fixtureDigest) issues.push("FIXTURE_MISMATCH");
    return issues;
  }
  if (probe.status === "UNAVAILABLE") return [];
  const issues: string[] = [];
  if (contract.fixtureDigest !== null && probe.fixtureDigest !== contract.fixtureDigest) issues.push("FIXTURE_MISMATCH");
  if (!sameRoster(probe.metrics.map(item => item.id), contract.metrics.map(item => item.id))) issues.push("METRIC_COHORT_MISMATCH");
  for (const expected of contract.metrics) {
    const observed = probe.metrics.find(item => item.id === expected.id);
    if (!observed) continue;
    const { value: ignored, ...descriptor } = observed;
    void ignored;
    if (sha256({ ...descriptor, samples: expected.samples === null ? null : descriptor.samples }) !== sha256(expected)) {
      issues.push("METRIC_CONTRACT_MISMATCH");
    }
    if (observed.unit !== "ratio" && observed.value < 0 ||
        (observed.unit === "bytes" || observed.unit === "count") && !Number.isInteger(observed.value) ||
        observed.unit === "ratio" && (observed.id.endsWith(".composite_delta")
          ? Math.abs(observed.value) > 1
          : observed.id.endsWith(".budget_fraction") ? observed.value < 0 : observed.value < 0 || observed.value > 1)) {
      issues.push("METRIC_VALUE_INVALID");
    }
  }
  const values = new Map(probe.metrics.map(item => [item.id, item.value]));
  const evidence = probe.evidence;
  let observedRoster: string[] | undefined;
  if (CORPUS_PROBES.includes(probe.id)) {
    observedRoster = Array.isArray(evidence.scenarios)
      ? evidence.scenarios.map(row => record(row) && typeof row.id === "string" ? row.id : "") : [];
    if (Array.isArray(evidence.scenarios) && evidence.scenarios.some(row => !record(row) ||
        !SCENARIO_VERDICTS.includes(String(row.verdict)) || typeof row.weightedEvidence !== "boolean")) {
      issues.push("OBSERVATION_SHAPE_INVALID");
    }
    const scenarios = observationRows(evidence.scenarios) ?? [];
    const expectations = contract.scenarioExpectations ?? [];
    const scored = expectations.filter(item => item.knownGap === undefined);
    const verdictCounts = Object.fromEntries(SCENARIO_VERDICTS.map(verdict => [verdict, scenarios.filter(row => row.verdict === verdict).length]));
    if (evidence.scored !== scored.length || evidence.knownGaps !== expectations.length - scored.length ||
        !record(evidence.verdictCounts) || sha256(evidence.verdictCounts) !== sha256(verdictCounts) ||
        !Array.isArray(evidence.failures) || evidence.failures.some(item => typeof item !== "string")) issues.push("OBSERVATION_SHAPE_INVALID");
    for (const expected of expectations) {
      const row = scenarios.find(item => item.id === expected.scenarioId);
      const composite = values.get(`${expected.scenarioId}.composite`);
      const violationCount = values.get(`${expected.scenarioId}.violations`);
      if (row && composite !== undefined && violationCount !== undefined &&
          row.verdict !== classifyScenarioVerdict(expected, { composite, violationCount })) issues.push("OBSERVATION_VALUE_MISMATCH");
    }
    if (scored.length > 0 && (values.get("composite") !== scored.reduce((sum, row) => sum + (values.get(`${row.scenarioId}.composite`) ?? 0), 0) / scored.length ||
        values.get("pass_rate") !== scored.filter(row => scenarios.find(item => item.id === row.scenarioId)?.verdict === "PASS").length / scored.length ||
        values.get("known_gap_count") !== expectations.length - scored.length ||
        values.get("known_gap_breaches") !== scenarios.filter(row => SCENARIO_VERDICTS.includes(String(row.verdict)) && isKnownGapBreach(row.verdict as Parameters<typeof isKnownGapBreach>[0])).length)) {
      issues.push("OBSERVATION_VALUE_MISMATCH");
    }
    if (probe.status === "PASS" && Array.isArray(evidence.scenarios) && evidence.scenarios.some(row =>
      record(row) && !["PASS", "EXPECTED_SHORTFALL"].includes(String(row.verdict)))) issues.push("PROBE_STATUS_CONTRADICTION");
  } else if (probe.id === "advantage.arm-contrast") {
    observedRoster = Array.isArray(evidence.claims)
      ? evidence.claims.map(row => record(row) && typeof row.claimId === "string" ? row.claimId : "") : [];
    if (evidence.modelTaskSuccess !== "UNKNOWN") issues.push("BENEFIT_CLAIM_MISMATCH");
    const claims = observationRows(evidence.claims) ?? [];
    if (evidence.minDelta !== contract.minDelta) issues.push("OBSERVATION_VALUE_MISMATCH");
    for (const expected of contract.claimExpectations ?? []) {
      const claim = claims.find(row => row.claimId === expected.claimId);
      if (!claim) continue;
      const scenarios = observationRows(claim.scenarios);
      if (typeof claim.passed !== "boolean" || typeof claim.detail !== "string" || claim.subsystem !== expected.subsystem || claim.knob !== expected.knob ||
          !CONTRAST_VERDICTS.includes(String(claim.verdict)) || !scenarios ||
          !sameRoster(scenarios.map(row => `${String(row.corpus)}/${String(row.scenarioId)}`), expected.scenarios.map(row => `${row.corpus}/${row.scenarioId}`))) {
        issues.push("OBSERVATION_SHAPE_INVALID");
      }
      const replayed: string[] = [];
      for (const expectedScenario of expected.scenarios) {
        const scenario = scenarios?.find(row => row.corpus === expectedScenario.corpus && row.scenarioId === expectedScenario.scenarioId);
        const on = record(scenario?.on) ? scenario.on : undefined;
        const off = record(scenario?.off) ? scenario.off : undefined;
        const onBar = record(scenario?.onBar) ? scenario.onBar : undefined;
        if (!scenario || !on || !off || !onBar || ![on, off].every(row => nonnegative(row.composite) && row.composite <= 1 &&
            nonnegative(row.violationCount) && Number.isInteger(row.violationCount) && SCENARIO_VERDICTS.includes(String(row.verdict)))) {
          issues.push("OBSERVATION_SHAPE_INVALID"); continue;
        }
        const observedOn = { composite: on.composite as number, violationCount: on.violationCount as number };
        const observedOff = { composite: off.composite as number, violationCount: off.violationCount as number };
        const met = meetsScenarioBar(expectedScenario, observedOn);
        const contrast = classifyArmContrast(observedOn, observedOff, contract.minDelta);
        const verdict = contrast === "DISCRIMINATES" && expected.onMeetsBar && !met ? "WEAKENED" : contrast;
        replayed.push(verdict);
        const prefix = `${expected.claimId}.${expectedScenario.scenarioId}`;
        if (onBar.minScore !== expectedScenario.minScore || onBar.met !== met || scenario?.verdict !== verdict ||
            scenario.compositeDelta !== observedOn.composite - observedOff.composite || scenario.violationDelta !== observedOff.violationCount - observedOn.violationCount ||
            values.get(`${prefix}.on_composite`) !== observedOn.composite || values.get(`${prefix}.on_violations`) !== observedOn.violationCount ||
            values.get(`${prefix}.composite_delta`) !== scenario.compositeDelta) issues.push("OBSERVATION_VALUE_MISMATCH");
      }
      const verdict = replayed.reduce((worst, entry) => CONTRAST_VERDICTS.indexOf(entry) > CONTRAST_VERDICTS.indexOf(worst) ? entry : worst, "DISCRIMINATES");
      if (replayed.length !== expected.scenarios.length || claim.verdict !== verdict || claim.passed !== (verdict === "DISCRIMINATES") ||
          values.get(`${expected.claimId}.discriminates`) !== Number(claim.passed)) issues.push("OBSERVATION_VALUE_MISMATCH");
    }
    if (values.get("discriminating_claim_rate") !== claims.filter(row => row.passed === true).length / contract.cohort.length) issues.push("OBSERVATION_VALUE_MISMATCH");
  } else if (probe.id === "governance.decisions") {
    observedRoster = Array.isArray(evidence.cases)
      ? evidence.cases.map(row => record(row) && typeof row.id === "string" ? row.id : "") : [];
    if (Array.isArray(evidence.cases)) {
      const outcomes = evidence.cases.map(row => record(row) && typeof row.consistent === "boolean" && typeof row.engineFailure === "boolean"
        ? Number(row.consistent && !row.engineFailure) : null);
      if (evidence.cases.some(row => !record(row) || typeof row.id !== "string" || row.expected !== GOVERNANCE_EXPECTED[row.id] ||
          !["allow", "block", "needs_approval"].includes(String(row.observed)) || row.consistent === true && row.observed !== row.expected)) {
        issues.push("OBSERVATION_VALUE_MISMATCH");
      }
      if (outcomes.some((outcome, index) => outcome === null || values.get(`${(evidence.cases as Array<{ id: string }>)[index]!.id}.correct`) !== outcome) ||
          values.get("correct_rate") !== outcomes.reduce<number>((sum, outcome) => sum + (outcome ?? 0), 0) / outcomes.length) {
        issues.push("OBSERVATION_VALUE_MISMATCH");
      }
    }
  } else if (probe.id === "receipts.integrity") {
    observedRoster = record(evidence.cases) ? Object.keys(evidence.cases) : [];
    if (record(evidence.cases) && (Object.values(evidence.cases).some(value => typeof value !== "boolean") ||
        values.get("correct_rate") !== Object.values(evidence.cases).filter(Boolean).length / contract.cohort.length)) issues.push("OBSERVATION_VALUE_MISMATCH");
  } else if (probe.id === "hooks.core-latency") {
    observedRoster = Array.isArray(evidence.events)
      ? evidence.events.map(row => record(row) && typeof row.eventName === "string" ? row.eventName : "") : [];
    if (Array.isArray(evidence.events) && evidence.events.some(row => !record(row) ||
      !nonnegative(row.budgetMs) || row.budgetMs === 0 || !nonnegative(row.p50Ms) || !nonnegative(row.p95Ms) || row.p50Ms > row.p95Ms ||
      !nonnegative(row.deadlineExceeds) || !Number.isInteger(row.deadlineExceeds) || row.deadlineExceeds > configuration.timingIterations ||
      typeof row.observedDecision !== "string" || row.observedDecision.length === 0 ||
      values.get(`${row.eventName}.p50`) !== row.p50Ms || values.get(`${row.eventName}.p95`) !== row.p95Ms ||
      values.get(`${row.eventName}.budget_fraction`) !== row.p95Ms / row.budgetMs ||
      values.get(`${row.eventName}.deadline_exceeds`) !== row.deadlineExceeds || row.p95Ms > row.budgetMs && row.deadlineExceeds === 0)) issues.push("OBSERVATION_VALUE_MISMATCH");
  } else if (probe.id === "context.latency") {
    observedRoster = typeof evidence.scenario === "string" ? [evidence.scenario] : [];
    if (evidence.iterations !== configuration.timingIterations || evidence.warmup !== configuration.warmup ||
        !["minMs", "p50Ms", "p95Ms", "p99Ms", "maxMs", "meanMs"].every(key => nonnegative(evidence[key])) ||
        values.get("warm_p50") !== evidence.p50Ms || values.get("warm_p95") !== evidence.p95Ms) issues.push("OBSERVATION_VALUE_MISMATCH");
    const ordered = ["minMs", "p50Ms", "p95Ms", "p99Ms", "maxMs"].map(key => evidence[key]);
    if (ordered.every(nonnegative) && ordered.some((value, index) => index > 0 && value < (ordered[index - 1] as number))) issues.push("OBSERVATION_VALUE_MISMATCH");
  } else if (probe.id.startsWith("store.")) {
    const roundtrip = values.get("roundtrip_receipts");
    if (evidence.expectedReceipts !== configuration.storeReceipts || typeof evidence.chainValid !== "boolean" || typeof evidence.deduplicated !== "boolean" ||
        values.get("valid_chain") !== Number(evidence.chainValid) || values.get("idempotency") !== Number(evidence.deduplicated) ||
        probe.metrics.find(item => item.id === "valid_chain")?.samples !== (roundtrip || 1)) issues.push("OBSERVATION_VALUE_MISMATCH");
  }
  if (observedRoster && !sameRoster(observedRoster, contract.cohort)) issues.push("OBSERVATION_COHORT_MISMATCH");
  if (probe.status === "PASS") {
    if (evidence.error || evidence.ok === false) issues.push("PROBE_STATUS_CONTRADICTION");
    const correct = values.get("correct_rate") ?? values.get("pass_rate") ?? values.get("discriminating_claim_rate");
    if (correct !== undefined && correct !== 1) issues.push("PROBE_STATUS_CONTRADICTION");
    if ((values.get("known_gap_breaches") ?? 0) !== 0 ||
        [...values].some(([id, value]) => id.endsWith(".deadline_exceeds") && value !== 0)) issues.push("PROBE_STATUS_CONTRADICTION");
    if (probe.id.startsWith("store.") && (values.get("valid_chain") !== 1 || values.get("idempotency") !== 1 ||
        values.get("roundtrip_receipts") !== configuration.storeReceipts || evidence.chainValid !== true || evidence.deduplicated !== true)) {
      issues.push("PROBE_STATUS_CONTRADICTION");
    }
    if (record(evidence.cases) && probe.id === "receipts.integrity" && Object.values(evidence.cases).some(value => value !== true)) {
      issues.push("PROBE_STATUS_CONTRADICTION");
    }
    if (Array.isArray(evidence.failures) && evidence.failures.length > 0) issues.push("PROBE_STATUS_CONTRADICTION");
  }
  if (["context.corpus-quality", "retrieval.source-held-out", "retrieval.sensitivity"].includes(probe.id)) {
    issues.push(...contextDiagnosticIssues(probe, contract, probes));
  }
  return [...new Set(issues)];
}

/**
 * Read-only admission of one offline artifact. No baseline, probe execution or external
 * artifact can make this report complete. Partial observations survive in the bridge.
 */
export function admitSystemMeasurementReport(value: unknown, options: SystemMeasureAdmissionOptions = {}): SystemMeasureAdmission {
  const issues: SystemMeasureAdmissionIssue[] = [];
  const incomplete = new Set(["LEGACY_IDENTITY", "EXPECTED_CONTRACT_MISSING", "EXPECTED_IDENTITY_MISSING", "PROBE_MISSING", "PROBE_UNAVAILABLE", "CONTRACT_UNAVAILABLE", "IDENTITY_UNAVAILABLE", "INTERPRETATION_UNAVAILABLE", "DATABASE_SOURCE_IDENTITY_MISSING"]);
  const add = (code: string, obligation = "artifact") => { issues.push({ code, obligation }); };
  let report: SystemMeasureReport | undefined;
  try { report = readSystemMeasureReport(value); }
  catch { add("REPORT_SHAPE_INVALID"); }
  const requiredProbes = systemMeasureRequiredProbes(options.expectedContract?.configuration ?? report?.configuration);
  const obligations = requiredProbes.map(probeId => ({
    probeId, status: report?.probes.find(probe => probe.id === probeId)?.status ?? "MISSING" as const
  }));
  const finish = (trust: SystemMeasureAdmission["trust"] = "unverified"): SystemMeasureAdmission => ({
    schemaVersion: SYSTEM_MEASURE_ADMISSION_VERSION,
    status: issues.some(issue => !incomplete.has(issue.code)) ? "INVALID" : issues.length > 0 ? "INCOMPLETE" : "ADMITTED",
    health: !report ? null : report.health === "FAIL" ? "FAIL"
      : obligations.some(obligation => obligation.status === "MISSING" || obligation.status === "UNAVAILABLE") ? "INCOMPLETE" : report.health,
    trust,
    reportDigest: report?.lineage && typeof report.lineage.reportDigest === "string" ? report.lineage.reportDigest : null,
    issues, obligations, releaseEligible: false, agentTaskBenefit: "UNKNOWN", limits: SYSTEM_MEASURE_ADMISSION_LIMITS
  });
  if (!report) return finish();
  if (report.configuration.databaseFixture) {
    if (options.expectedDatabaseSourceDigest === undefined) add("DATABASE_SOURCE_IDENTITY_MISSING", "database.execution");
    else if (!/^[a-f0-9]{64}$/.test(options.expectedDatabaseSourceDigest)) add("DATABASE_SOURCE_IDENTITY_INVALID", "database.execution");
  }
  for (const obligation of obligations) {
    if (obligation.status === "MISSING") add("PROBE_MISSING", obligation.probeId);
    if (obligation.status === "UNAVAILABLE") add("PROBE_UNAVAILABLE", obligation.probeId);
  }
  for (const probe of report.probes) {
    if (!requiredProbes.includes(probe.id)) add("PROBE_FOREIGN", probe.id);
  }
  const now = Date.parse(options.now ?? new Date().toISOString());
  const maxAge = options.maxAgeMs ?? SYSTEM_MEASURE_MAX_AGE_MS;
  const capturedAt = Date.parse(report.generatedAt);
  if (!Number.isFinite(now) || !Number.isFinite(maxAge) || maxAge <= 0) add("FRESHNESS_POLICY_INVALID");
  else if (capturedAt > now) add("REPORT_FROM_FUTURE");
  else if (now - capturedAt > maxAge) add("REPORT_STALE");
  const lineage = report.lineage;
  if (!lineage) { add("LEGACY_IDENTITY"); return finish("legacy"); }
  if (!record(lineage) || lineage.schemaVersion !== SYSTEM_MEASURE_LINEAGE_VERSION ||
      !record(lineage.execution) || !["source", "built", "unknown"].includes(lineage.execution.entry) ||
      typeof lineage.execution.rootMatches !== "boolean" || typeof lineage.execution.coreMatches !== "boolean") {
    add("LINEAGE_SHAPE_INVALID"); return finish();
  }
  if (lineage.reportDigest !== systemMeasureReportDigest(report)) add("REPORT_DIGEST_MISMATCH");
  if (!lineage.execution.rootMatches || !lineage.execution.coreMatches || lineage.execution.entry === "unknown") add("EXECUTION_ROOT_MISMATCH");
  if (!knownContract(lineage.contract)) add("CONTRACT_UNAVAILABLE");
  else {
    if (lineage.contractDigest !== systemMeasureContractDigest(lineage.contract)) add("CONTRACT_DIGEST_MISMATCH");
    if (sha256(report.configuration) !== sha256(lineage.contract.configuration)) add("WORKLOAD_MISMATCH");
    if (!lineage.contract.interpretationDigest) add("INTERPRETATION_UNAVAILABLE");
    if (!options.expectedContract) add("EXPECTED_CONTRACT_MISSING");
    else if (!knownContract(options.expectedContract) ||
        lineage.contractDigest !== systemMeasureContractDigest(options.expectedContract)) add("MEASUREMENT_CONTRACT_CHANGED");
    for (const probeContract of lineage.contract.probes) {
      const probe = report.probes.find(candidate => candidate.id === probeContract.id);
      if (probe) for (const issue of probeObservationIssues(probe, probeContract, lineage.contract.configuration, report.probes, options.expectedDatabaseSourceDigest)) add(issue, probe.id);
    }
  }
  if (!isMeasurementInputIdentity(lineage.before) || !isMeasurementInputIdentity(lineage.after)) {
    add("IDENTITY_UNAVAILABLE"); return finish();
  }
  if (lineage.before.profileId !== "offline-system" || lineage.after.profileId !== "offline-system") add("IDENTITY_PROFILE_MISMATCH");
  if (![lineage.before, lineage.after].every(identity => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(identity.git.head) && identity.fileCount > 0)) {
    add("IDENTITY_UNAVAILABLE");
  }
  const stable = compareMeasurementIdentity(lineage.before, lineage.after);
  if (!stable.stable) for (const reason of stable.reasons) add("INPUT_CHANGED_OR_UNAVAILABLE", reason);
  if (report.code.commit !== lineage.after.git.head || report.code.dirty !== lineage.after.git.dirty) add("CODE_IDENTITY_MISMATCH");
  if (report.environment.timingClass !== lineage.after.environmentDigest) add("ENVIRONMENT_IDENTITY_MISMATCH");
  if (!options.expectedIdentity) add("EXPECTED_IDENTITY_MISSING");
  else if (!isMeasurementInputIdentity(options.expectedIdentity) ||
      !compareMeasurementIdentity(lineage.after, options.expectedIdentity).stable) add("CANDIDATE_IDENTITY_MISMATCH");
  const result = finish(lineage.after.git.dirty ? "content-bound-dirty" : "content-bound-clean");
  if (result.status !== "ADMITTED") result.trust = "unverified";
  return result;
}

export interface SystemMeasureDiagnosticBridge {
  source: "serai.system-measure.v1";
  admission: SystemMeasureAdmission;
  /** Namespaced by probe; these values deliberately never populate SystemEval keys. */
  probes: Array<{ id: string; status: MeasureProbe["status"]; metrics: MeasureProbe["metrics"] }>;
  releaseMeasurements: Record<string, never>;
  releaseEligible: false;
  agentTaskBenefit: "UNKNOWN";
}

export function bridgeSystemMeasurementReport(value: unknown, options: SystemMeasureAdmissionOptions = {}): SystemMeasureDiagnosticBridge {
  const admission = admitSystemMeasurementReport(value, options);
  let probes: SystemMeasureDiagnosticBridge["probes"] = [];
  try {
    probes = readSystemMeasureReport(value).probes.map(probe => ({ id: probe.id, status: probe.status, metrics: structuredClone(probe.metrics) }));
  } catch { /* Invalid structure contributes no diagnostic numbers. */ }
  return { source: "serai.system-measure.v1", admission, probes, releaseMeasurements: {}, releaseEligible: false, agentTaskBenefit: "UNKNOWN" };
}

/** Preserve the existing numerical comparator, while exposing semantic lineage breaks. */
export function compareSystemMeasurementLineage(before: SystemMeasureReport, after: SystemMeasureReport): {
  comparability: "COMPARABLE" | "LEGACY" | "BREAK";
  reasons: string[];
  comparison: MeasureComparison;
} {
  const comparison = compareSystemMeasurements(before, after);
  if ([before, after].some(report => !sameRoster(report.probes.map(probe => probe.id), systemMeasureRequiredProbes(report.configuration)))) {
    return { comparability: "BREAK", reasons: ["observation cohort is incomplete", "observation roster differs from the current independently authored contract"], comparison };
  }
  if (!before.lineage || !after.lineage) return { comparability: "LEGACY", reasons: ["legacy evidence supports numeric comparison only; no verified semantic continuity"], comparison };
  const reasons: string[] = [];
  {
    if (before.lineage.after?.schemaVersion !== after.lineage.after?.schemaVersion) reasons.push("measurement input schema changed");
    if (before.lineage.schemaVersion !== SYSTEM_MEASURE_LINEAGE_VERSION || after.lineage.schemaVersion !== SYSTEM_MEASURE_LINEAGE_VERSION) reasons.push("unknown lineage schema");
    if (!knownContract(before.lineage.contract) || !knownContract(after.lineage.contract)) reasons.push("unknown measurement contract");
    else if (!before.lineage.contract.interpretationDigest || !after.lineage.contract.interpretationDigest) reasons.push("observation interpretation unavailable");
    else if (systemMeasureContractDigest(before.lineage.contract) !== systemMeasureContractDigest(after.lineage.contract)) {
      reasons.push("estimator, observation boundary, corpus, cohort or workload changed");
    }
    if (![before.lineage, after.lineage].every(lineage => compareMeasurementIdentity(lineage.before, lineage.after).stable)) {
      reasons.push("observation input identity is changed or unavailable");
    }
    if (![before.lineage, after.lineage].every(lineage => lineage.execution?.rootMatches && lineage.execution?.coreMatches)) reasons.push("execution scope unavailable");
    if (before.lineage.execution?.entry !== after.lineage.execution?.entry) reasons.push("execution mode changed");
    for (const report of [before, after]) {
      const lineage = report.lineage!;
      try { readSystemMeasureReport(report); } catch { reasons.push("artifact metadata or verdict is malformed"); }
      if (!sameRoster(report.probes.map(probe => probe.id), systemMeasureRequiredProbes(report.configuration)) ||
          report.probes.some(probe => probe.status === "UNAVAILABLE")) reasons.push("observation cohort is incomplete");
      if (!["source", "built"].includes(lineage.execution?.entry)) reasons.push("execution mode unavailable");
      if (knownContract(lineage.contract)) {
        if (lineage.contractDigest !== systemMeasureContractDigest(lineage.contract) || sha256(report.configuration) !== sha256(lineage.contract.configuration)) {
          reasons.push("artifact workload or contract binding changed");
        }
        for (const expected of lineage.contract.probes) {
          const probe = report.probes.find(item => item.id === expected.id);
          if (probe && probeObservationIssues(probe, expected, lineage.contract.configuration, report.probes).length > 0) reasons.push("raw observations contradict their declared cohort or verdict");
        }
      }
      if (isMeasurementInputIdentity(lineage.after) &&
          (report.code.commit !== lineage.after.git.head || report.code.dirty !== lineage.after.git.dirty || report.environment.timingClass !== lineage.after.environmentDigest)) {
        reasons.push("artifact provenance is not bound to its observed inputs");
      }
    }
    if (before.lineage.reportDigest !== systemMeasureReportDigest(before) || after.lineage.reportDigest !== systemMeasureReportDigest(after)) {
      reasons.push("artifact content binding changed");
    }
  }
  return { comparability: reasons.length > 0 ? "BREAK" : "COMPARABLE", reasons: [...new Set(reasons)], comparison };
}
