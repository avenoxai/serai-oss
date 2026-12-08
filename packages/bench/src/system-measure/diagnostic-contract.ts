import { readFileSync } from "node:fs";
import { join } from "node:path";
import { applyTuningOverrides, DEFAULT_TUNING, resolvedTuningSnapshotIdentity, sha256 } from "@serai/core";
import { loadCorpusDir } from "../corpus.js";
import { auditCorpusQuality, type CorpusQualityReport } from "../corpus-quality.js";
import {
  classifyContextSensitivity, CONTEXT_SENSITIVITY_ARMS, CONTEXT_SENSITIVITY_CASES, CONTEXT_SENSITIVITY_OVERRIDES,
  CONTEXT_SENSITIVITY_LIMITATIONS, type ContextSensitivityReport, type ContextSensitivityResult
} from "../context-sensitivity.js";
import { sourceHeldOutCoverage } from "../source-held-out.js";
import type { BenchScenario } from "../types.js";
import type { SystemMeasureProbeContract } from "./contract.js";
import { metric, type MeasureProbe } from "./report.js";

const DIRECTORIES = ["public", "generated", "contrast", "context-quality", "source-held-out", "context-sensitivity"] as const;
type SensitivityCase = Omit<ContextSensitivityResult, "observations" | "verdict" | "passed" | "reasons"> & {
  sourceIds: string[]; requiredSources: string[]; forbiddenSources: string[];
  tunings: Record<string, ReturnType<typeof resolvedTuningSnapshotIdentity>>;
};
export type DiagnosticExpectation =
  | { kind: "corpus"; evidence: Record<string, unknown>; status: MeasureProbe["status"] }
  | { kind: "held-out"; corpusQuality: CorpusQualityReport; coverage: ReturnType<typeof sourceHeldOutCoverage>;
      corpusSha256: string; auditFixtureDigest: string; mixtureAudit: CorpusQualityReport }
  | { kind: "sensitivity"; corpusQuality: CorpusQualityReport; corpusSha256: string; baseProfile: ContextSensitivityReport["baseProfile"];
      cases: SensitivityCase[] };
const descriptor = (id: string, unit: "ratio" | "count", direction: "higher" | "lower" | "informational", samples: number) => {
  const { value: ignored, ...rest } = metric(id, 0, unit, direction, samples); void ignored; return rest;
};

/** Expected cohorts/audits come from authored source bytes, never the observed report. No frames run here. */
export function createContextDiagnosticContracts(root: string, corpusContract: (
  scenarios: BenchScenario[], id: string, baseDigest: string
) => SystemMeasureProbeContract): SystemMeasureProbeContract[] {
  const corpora = DIRECTORIES.map(name => ({ name, scenarios: loadCorpusDir(join(root, "packages/bench/corpus", name)) }));
  const scenarios = corpora.flatMap(corpus => corpus.scenarios);
  const heldout = corpora.find(corpus => corpus.name === "source-held-out")!.scenarios;
  const audit = auditCorpusQuality(scenarios); const heldOutAudit = auditCorpusQuality(heldout);
  const coverage = sourceHeldOutCoverage(heldout.map(scenario => scenario.scenarioId));
  const fixtureDigest = sha256({ contract: "offline-context-corpus-quality.v1", corpora });
  const cohort = corpora.flatMap(corpus => corpus.scenarios.map(scenario => `${corpus.name}/${scenario.scenarioId}`));
  const errors = audit.issues.filter(issue => issue.severity === "error");
  const corpus: SystemMeasureProbeContract = {
    id: "context.corpus-quality", estimator: "authored-source-mixture-audit.v1", boundary: "offline-source-and-template-independence",
    fixtureDigest, cohort, metrics: ["source_backed_scenarios", "eligible_held_out_scenarios", "source_documents", "template_families", "unreviewed_scenarios", "blocking_issues"]
      .map(id => descriptor(id, "count", id === "blocking_issues" ? "lower" : "informational", scenarios.length)),
    diagnosticExpectation: { kind: "corpus", status: errors.length || heldOutAudit.status === "INVALID" ? "FAIL"
      : coverage.complete && audit.counts.heldOutEligibleScenarios === heldout.length ? "PASS" : "UNAVAILABLE",
      evidence: { audit, heldOutAudit, heldOutCoverage: coverage, heldOutCorpusSha256: sha256(heldout),
        corpusSizes: Object.fromEntries(corpora.map(corpus => [corpus.name, corpus.scenarios.length])), corpusScenarioKeys: cohort } }
  };
  const heldOut = corpusContract(heldout, "retrieval.source-held-out", sha256({ datasetBase: "empty", contract: "source-held-out.v1" }));
  heldOut.diagnosticExpectation = { kind: "held-out", corpusQuality: heldOutAudit, coverage, corpusSha256: sha256(heldout), auditFixtureDigest: fixtureDigest, mixtureAudit: audit };
  const strength = corpora.find(corpus => corpus.name === "context-sensitivity")!.scenarios;
  const overrides = JSON.parse(readFileSync(join(root, "packages/bench/profiles/context-quality-v1.json"), "utf8"));
  const base = applyTuningOverrides(DEFAULT_TUNING, overrides, 0);
  const cases: SensitivityCase[] = CONTEXT_SENSITIVITY_CASES.map(entry => {
    const scenario = strength.find(scenario => scenario.scenarioId === entry.scenarioId);
    if (!scenario) throw new Error("Missing authored sensitivity obligation");
    return { ...entry, required: entry.role !== "characterization", scenarioSha256: sha256(scenario), minScore: scenario.minScore ?? null,
      candidateCount: scenario.dataset.overlay?.memories?.length ?? null, budget: scenario.request.budget ?? null,
      sourceIds: (scenario.dataset.overlay?.memories ?? []).map(row => row.id),
      requiredSources: (scenario.labels.mustInclude ?? []).filter(row => row.kind === "retrieval-item").map(row => row.ref),
      forbiddenSources: (scenario.labels.mustNotInclude ?? []).filter(row => row.kind === "retrieval-item").map(row => row.ref),
      tunings: Object.fromEntries(CONTEXT_SENSITIVITY_ARMS.map(arm => [arm,
        resolvedTuningSnapshotIdentity(applyTuningOverrides(base, CONTEXT_SENSITIVITY_OVERRIDES[entry.mechanism][arm], 0))])) };
  });
  const baseProfile = { path: "profiles/context-quality-v1.json", overridesSha256: sha256(overrides) };
  const corpusSha256 = sha256([...strength].sort((a, b) => a.scenarioId.localeCompare(b.scenarioId)));
  const sensitivity: SystemMeasureProbeContract = {
    id: "retrieval.sensitivity", estimator: "four-arm-source-labelled-strength.v1", boundary: "offline-development-strength-and-authority-controls",
    fixtureDigest: sha256({ contract: "offline-context-sensitivity.v1", cases: CONTEXT_SENSITIVITY_CASES,
      corpus: corpusSha256, profile: baseProfile, arms: CONTEXT_SENSITIVITY_OVERRIDES }),
    cohort: cases.map(row => row.scenarioId),
    metrics: [descriptor("missing_or_invalid_cases", "count", "lower", cases.length), ...cases.flatMap(row => [
      descriptor(`${row.scenarioId}.reference_meets_bar`, "ratio", row.required ? "higher" : "informational", 1),
      descriptor(`${row.scenarioId}.declared_property_holds`, "ratio", row.required ? "higher" : "informational", 4),
      ...CONTEXT_SENSITIVITY_ARMS.flatMap(arm => [descriptor(`${row.scenarioId}.${arm}.composite`, "ratio", "informational", 1),
        descriptor(`${row.scenarioId}.${arm}.violations`, "count", "informational", 1)])])],
    diagnosticExpectation: { kind: "sensitivity", cases, corpusQuality: auditCorpusQuality(strength), corpusSha256, baseProfile }
  };
  return [corpus, heldOut, sensitivity];
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const same = (a: unknown, b: unknown) => sha256(a ?? null) === sha256(b ?? null);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const ratio = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");

/** Reinterpret raw observations against a separately captured source contract, with no probe execution. */
export function contextDiagnosticIssues(probe: MeasureProbe, contract: SystemMeasureProbeContract, probes: MeasureProbe[]): string[] {
  const expected = contract.diagnosticExpectation;
  if (!expected) return ["DIAGNOSTIC_CONTRACT_MISSING"];
  const issues: string[] = []; const mismatch = () => issues.push("OBSERVATION_VALUE_MISMATCH");
  const values = new Map(probe.metrics.map(item => [item.id, item.value])); const evidence = probe.evidence;
  if (evidence.modelTaskSuccess !== "UNKNOWN" || evidence.includedInFrozenPublicL0 === true) issues.push("BENEFIT_CLAIM_MISMATCH");
  try {
    if (expected.kind === "corpus") {
      for (const [key, value] of Object.entries(expected.evidence)) if (!same(evidence[key], value)) mismatch();
      const audit = expected.evidence.audit as CorpusQualityReport;
      const counts = audit.counts;
      const wanted = [counts.sourceBackedScenarios, counts.heldOutEligibleScenarios, counts.uniqueSourceDocuments, counts.templateFamilies,
        counts.unreviewed, audit.issues.filter(row => row.severity === "error").length];
      contract.metrics.forEach((item, index) => { if (values.get(item.id) !== wanted[index]) mismatch(); });
      if (probe.status !== expected.status) issues.push("PROBE_STATUS_CONTRADICTION");
    } else if (expected.kind === "held-out") {
      if (!same(evidence.corpusQuality, expected.corpusQuality) || !same(evidence.coverage, expected.coverage) || evidence.corpusSha256 !== expected.corpusSha256 ||
          evidence.includedInFrozenPublicL0 !== false || evidence.tuning !== "DEFAULT_TUNING") mismatch();
      const link = evidence.crossCorpusEligibility;
      if (!record(link) || link.requiredProbe !== "context.corpus-quality" || typeof link.reason !== "string") mismatch();
      else if (link.status === "UNKNOWN") { if (link.auditFixtureDigest !== undefined && link.auditFixtureDigest !== null) mismatch(); }
      else {
        const sibling = probes.find(row => row.id === "context.corpus-quality");
        const eligible = expected.mixtureAudit.status !== "INVALID" && expected.coverage.complete &&
          expected.mixtureAudit.counts.heldOutEligibleScenarios === expected.coverage.expected;
        if (!sibling || sibling.status === "UNAVAILABLE" || sibling.fixtureDigest !== expected.auditFixtureDigest ||
            link.auditFixtureDigest !== expected.auditFixtureDigest || !same(sibling.evidence.audit, expected.mixtureAudit) ||
            sibling.evidence.heldOutCorpusSha256 !== expected.corpusSha256 || !same(sibling.evidence.heldOutCoverage, expected.coverage) ||
            link.status !== (eligible ? "ELIGIBLE" : "INELIGIBLE")) mismatch();
      }
    } else {
      const raw = evidence.sensitivity;
      if (!record(raw) || raw.schemaVersion !== "serai.context-sensitivity.v1" || raw.mode !== "offline-no-model-no-provider" || raw.agentBenefit !== "UNKNOWN" ||
          !same(raw.corpusQuality, expected.corpusQuality) || raw.corpusSha256 !== expected.corpusSha256 || !same(raw.baseProfile, expected.baseProfile) ||
          !same(raw.arms, CONTEXT_SENSITIVITY_OVERRIDES) || !same(raw.limitations, CONTEXT_SENSITIVITY_LIMITATIONS) || evidence.includedInFrozenPublicL0 !== false ||
          !Array.isArray(raw.results) || raw.results.length !== expected.cases.length) return ["OBSERVATION_SHAPE_INVALID"];
      const results = raw.results as ContextSensitivityResult[];
      if (new Set(results.map(row => row.scenarioId)).size !== expected.cases.length) mismatch();
      for (const wanted of expected.cases) {
        const row = results.find(row => row.scenarioId === wanted.scenarioId);
        if (!row || !record(row.observations) || !same(Object.keys(row.observations).sort(), [...CONTEXT_SENSITIVITY_ARMS].sort())) {
          issues.push("OBSERVATION_COHORT_MISMATCH"); continue;
        }
        const { sourceIds, requiredSources, forbiddenSources, tunings, ...identity } = wanted;
        for (const [key, value] of Object.entries(identity)) if (!same((row as unknown as Record<string, unknown>)[key], value)) mismatch();
        for (const arm of CONTEXT_SENSITIVITY_ARMS) {
          const obs = row.observations[arm];
          if (!record(obs) || !ratio(obs.composite) || !count(obs.violationCount) || typeof obs.metBar !== "boolean" || typeof obs.weightedEvidence !== "boolean" ||
              typeof obs.requiredEvidenceDelivered !== "boolean" || !(obs.ndcg5 === null || ratio(obs.ndcg5)) || !(obs.recall10 === null || ratio(obs.recall10)) ||
              !count(obs.frameTokens) || !strings(obs.selectedSourceIds) || new Set(obs.selectedSourceIds).size !== obs.selectedSourceIds.length ||
              obs.selectedSourceIds.some(id => !sourceIds.includes(id)) || !strings(obs.forbiddenSources) || !Array.isArray(obs.requiredSources) ||
              !same(obs.tuning, tunings[arm])) { issues.push("OBSERVATION_SHAPE_INVALID"); continue; }
          if (obs.metBar !== (obs.violationCount === 0 && obs.composite >= (wanted.minScore ?? 1)) ||
              !same(obs.forbiddenSources, forbiddenSources.filter(id => obs.selectedSourceIds.includes(id))) ||
              !same(obs.requiredSources.map(source => source.sourceId), requiredSources) ||
              obs.requiredSources.some(source => !record(source) || typeof source.passageDelivered !== "boolean" ||
                source.rank !== (obs.selectedSourceIds.indexOf(source.sourceId) < 0 ? null : obs.selectedSourceIds.indexOf(source.sourceId) + 1) ||
                source.passageDelivered && source.rank === null) ||
              obs.requiredEvidenceDelivered !== (obs.requiredSources.length > 0 && obs.requiredSources.every(source => source.passageDelivered))) mismatch();
          if (values.get(`${row.scenarioId}.${arm}.composite`) !== obs.composite || values.get(`${row.scenarioId}.${arm}.violations`) !== obs.violationCount) mismatch();
        }
        const verdict = classifyContextSensitivity(row.observations, wanted.role);
        const passed = wanted.role === "authority-guard" ? verdict === "AUTHORITY_PRESERVED" : wanted.role === "characterization"
          ? row.observations.reference.weightedEvidence && row.observations.reference.metBar && row.observations.reference.requiredEvidenceDelivered : verdict === "DISCRIMINATES_STRENGTH";
        if (row.verdict !== verdict || row.passed !== passed || !strings(row.reasons) ||
            values.get(`${row.scenarioId}.reference_meets_bar`) !== Number(row.observations.reference.metBar) ||
            values.get(`${row.scenarioId}.declared_property_holds`) !== Number(passed)) mismatch();
      }
      const failures = results.filter(row => row.required && !row.passed).map(row => `${row.scenarioId}: ${row.verdict}`);
      const unresolved = results.filter(row => !row.passed).map(row => row.scenarioId);
      const status = failures.length ? "FAIL" : unresolved.length ? "PARTIAL" : "PASS";
      if (!same(raw.failures, failures) || !same(raw.unresolved, unresolved) || raw.passed !== (failures.length === 0) || raw.status !== status ||
          values.get("missing_or_invalid_cases") !== 0) mismatch();
      if (probe.status !== (status === "FAIL" ? "FAIL" : "PASS")) issues.push("PROBE_STATUS_CONTRADICTION");
    }
  } catch { issues.push("OBSERVATION_SHAPE_INVALID"); }
  return [...new Set(issues)];
}
