import { fileURLToPath } from "node:url";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { sha256 } from "@serai/core";
import { captureMeasurementIdentity, MEASUREMENT_INPUT_SCHEMA, type MeasurementInputIdentity } from "../../src/measurement-identity.js";
import {
  admitSystemMeasurementReport, bridgeSystemMeasurementReport, compareSystemMeasurementLineage
} from "../../src/system-measure/admission.js";
import {
  attachSystemMeasureLineage, createSystemMeasureContract, SYSTEM_MEASURE_REQUIRED_PROBES,
  type SystemMeasureContract
} from "../../src/system-measure/contract.js";
import { CONTEXT_SENSITIVITY_ARMS, CONTEXT_SENSITIVITY_OVERRIDES, CONTEXT_SENSITIVITY_LIMITATIONS } from "../../src/context-sensitivity.js";
import { metric, readSystemMeasureReport, reportHealth, SYSTEM_MEASURE_SCHEMA, SYSTEM_MEASURE_SUITE, type SystemMeasureReport } from "../../src/system-measure/report.js";
import { systemMeasureExecutionScope } from "../../src/system-measure/run.js";
import { databaseExecutionSourceDigest, measureDatabaseExecution } from "../../src/system-measure/database.js";
import type { MeasureProbe } from "../../src/system-measure/report.js";
import type { DatabaseExecutionEvidence } from "../../src/system-eval/perf/collectors/database-execution.js";
import { readOfflineSystemEvidence } from "../../src/system-eval/offline-source.js";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const configuration = { storeReceipts: 4, timingIterations: 2, warmup: 0 };
const stamp = "2026-10-09T12:00:00.000Z";
// Declared observation roster, no scorer/store/model execution in this test file.
const contract = createSystemMeasureContract(root, configuration, "e".repeat(64));
const identity: MeasurementInputIdentity = {
  schemaVersion: MEASUREMENT_INPUT_SCHEMA, profileId: "offline-system",
  git: { head: "a".repeat(40), dirty: false }, sourceDigest: "b".repeat(64),
  buildDigest: "c".repeat(64), dependencyDigest: "d".repeat(64), environmentDigest: "f".repeat(64),
  fileCount: 10, errors: []
};

function observation(): SystemMeasureReport {
  const probes = contract.probes.map(probe => {
    const metrics = probe.metrics.map(item => {
      let value = item.unit === "ratio" || item.unit === "ms" ? 1 : 0;
      if (item.id === "roundtrip_receipts") value = configuration.storeReceipts;
      if (item.id === "journal_bytes") value = 100;
      return { ...metric(item.id, value, item.unit, item.direction, item.samples ?? configuration.storeReceipts), tolerance: { ...item.tolerance } };
    });
    let evidence: Record<string, unknown> = {};
    if (["context.frame", "retrieval.recall", "skills.delivery", "tools.delivery", "retrieval.source-held-out"].includes(probe.id)) {
      const scenarios = probe.scenarioExpectations!.map(expected => ({
        id: expected.scenarioId, verdict: expected.knownGap === undefined ? "PASS" : "EXPECTED_SHORTFALL", weightedEvidence: true
      }));
      const knownGaps = probe.scenarioExpectations!.filter(item => item.knownGap !== undefined);
      for (const gap of knownGaps) {
        metrics.find(item => item.id === `${gap.scenarioId}.composite`)!.value = gap.expectedComposite!;
        metrics.find(item => item.id === `${gap.scenarioId}.violations`)!.value = gap.expectedViolationCount ?? 0;
      }
      metrics.find(item => item.id === "known_gap_count")!.value = knownGaps.length;
      evidence = { scored: scenarios.length - knownGaps.length, knownGaps: knownGaps.length,
        verdictCounts: Object.fromEntries(["PASS", "FAIL", "EXPECTED_SHORTFALL", "KNOWN_GAP_REGRESSED", "KNOWN_GAP_IMPROVED", "KNOWN_GAP_UNEXPECTED_PASS", "KNOWN_GAP_UNPINNED"]
          .map(verdict => [verdict, scenarios.filter(row => row.verdict === verdict).length])), scenarios, failures: [] };
      if (probe.diagnosticExpectation?.kind === "held-out") {
        const expected = probe.diagnosticExpectation;
        Object.assign(evidence, { corpusQuality: expected.corpusQuality, coverage: expected.coverage, corpusSha256: expected.corpusSha256,
          crossCorpusEligibility: { status: "UNKNOWN", requiredProbe: "context.corpus-quality", reason: "Synthetic observation is unjoined" },
          tuning: "DEFAULT_TUNING", includedInFrozenPublicL0: false, modelTaskSuccess: "UNKNOWN" });
      }
    } else if (probe.diagnosticExpectation?.kind === "corpus") {
      evidence = { ...structuredClone(probe.diagnosticExpectation.evidence), modelTaskSuccess: "UNKNOWN" };
      const audit = probe.diagnosticExpectation.evidence.audit as { counts: Record<string, number>; issues: Array<{ severity: string }> };
      const values = [audit.counts.sourceBackedScenarios, audit.counts.heldOutEligibleScenarios, audit.counts.uniqueSourceDocuments,
        audit.counts.templateFamilies, audit.counts.unreviewed, audit.issues.filter(row => row.severity === "error").length];
      metrics.forEach((item, index) => { item.value = values[index]!; });
    } else if (probe.diagnosticExpectation?.kind === "sensitivity") {
      const expected = probe.diagnosticExpectation;
      const results = expected.cases.map(wanted => {
        const { sourceIds, requiredSources, forbiddenSources, tunings, ...identity } = wanted;
        void sourceIds; void forbiddenSources;
        const observations = Object.fromEntries(CONTEXT_SENSITIVITY_ARMS.map(arm => {
          const met = arm === "reference" || wanted.role === "authority-guard";
          return [arm, { composite: met ? 1 : 0, violationCount: 0, metBar: met, weightedEvidence: true,
            requiredEvidenceDelivered: met, ndcg5: met ? 1 : 0, recall10: met ? 1 : 0, frameTokens: 100,
            selectedSourceIds: met ? requiredSources : [],
            requiredSources: requiredSources.map((sourceId, index) => ({ sourceId, rank: met ? index + 1 : null, passageDelivered: met })),
            forbiddenSources: [], tuning: tunings[arm] }];
        }));
        for (const arm of CONTEXT_SENSITIVITY_ARMS) {
          const met = arm === "reference" || wanted.role === "authority-guard";
          metrics.find(item => item.id === `${wanted.scenarioId}.${arm}.composite`)!.value = met ? 1 : 0;
        }
        return { ...identity, observations, verdict: wanted.role === "authority-guard" ? "AUTHORITY_PRESERVED" : "DISCRIMINATES_STRENGTH", passed: true, reasons: [] };
      });
      evidence = { includedInFrozenPublicL0: false, modelTaskSuccess: "UNKNOWN", sensitivity: {
        schemaVersion: "serai.context-sensitivity.v1", mode: "offline-no-model-no-provider", status: "PASS", passed: true, codeVersion: null,
        corpusSha256: expected.corpusSha256, baseProfile: expected.baseProfile, arms: CONTEXT_SENSITIVITY_OVERRIDES,
        results, failures: [], unresolved: [], corpusQuality: expected.corpusQuality, agentBenefit: "UNKNOWN", limitations: [...CONTEXT_SENSITIVITY_LIMITATIONS]
      } };
    } else if (probe.id === "advantage.arm-contrast") {
      evidence = { minDelta: probe.minDelta, claims: probe.claimExpectations!.map(expected => ({
        claimId: expected.claimId, subsystem: expected.subsystem, knob: expected.knob, passed: true, verdict: "DISCRIMINATES", detail: "",
        scenarios: expected.scenarios.map(scenario => ({
          corpus: scenario.corpus, scenarioId: scenario.scenarioId, verdict: "DISCRIMINATES",
          onBar: { minScore: scenario.minScore, met: true },
          on: { composite: 1, violationCount: 0, verdict: "PASS" }, off: { composite: 0, violationCount: 0, verdict: "FAIL" },
          compositeDelta: 1, violationDelta: 0
        }))
      })), modelTaskSuccess: "UNKNOWN" };
    } else if (probe.id === "governance.decisions") {
      const expectations: Record<string, string> = { "owner-read": "allow", "viewer-read": "allow", "missing-tool": "block", "missing-seat": "block",
        "viewer-write": "block", "owner-write": "needs_approval", "approved-write": "allow", external: "needs_approval",
        destructive: "needs_approval", "owner-elevation-missing": "block" };
      evidence = { cases: probe.cohort.map(id => ({ id, expected: expectations[id], observed: expectations[id], consistent: true, engineFailure: false })) };
    } else if (probe.id === "receipts.integrity") {
      evidence = { cases: Object.fromEntries(probe.cohort.map(id => [id, true])) };
    } else if (probe.id.startsWith("store.")) {
      evidence = { expectedReceipts: configuration.storeReceipts, chainValid: true, deduplicated: true };
    } else if (probe.id === "hooks.core-latency") {
      evidence = { events: probe.cohort.map(eventName => ({ eventName, budgetMs: 1, p50Ms: 1, p95Ms: 1, deadlineExceeds: 0, observedDecision: "allow" })) };
    } else if (probe.id === "context.latency") {
      evidence = { scenario: probe.cohort[0], iterations: configuration.timingIterations, warmup: configuration.warmup,
        minMs: 1, p50Ms: 1, p95Ms: 1, p99Ms: 1, maxMs: 1, meanMs: 1 };
    }
    return { id: probe.id, fixtureDigest: probe.fixtureDigest ?? sha256(probe.id), status: "PASS" as const, metrics, evidence };
  });
  return attachSystemMeasureLineage({
    schemaVersion: SYSTEM_MEASURE_SCHEMA, suiteId: SYSTEM_MEASURE_SUITE, offline: true,
    generatedAt: stamp, durationMs: 100, code: { commit: identity.git.head, dirty: false },
    environment: { node: "v22.16.0", platform: "linux", arch: "x64", timingClass: identity.environmentDigest },
    configuration: { ...configuration }, probes, health: "PASS", agentTaskBenefit: "UNKNOWN", gaps: []
  }, { contract: structuredClone(contract), before: structuredClone(identity), after: structuredClone(identity),
    execution: { entry: "source", rootMatches: true, coreMatches: true } });
}

function reseal(report: SystemMeasureReport): SystemMeasureReport {
  const lineage = report.lineage!;
  report.health = reportHealth(report.probes);
  return attachSystemMeasureLineage(report, {
    contract: lineage.contract, before: lineage.before, after: lineage.after, execution: lineage.execution
  });
}

function admit(report: unknown, expectedContract: SystemMeasureContract = contract, expectedIdentity = identity) {
  return admitSystemMeasurementReport(report, { expectedContract, expectedIdentity, now: stamp });
}

describe("offline artifact admission without executing probes", () => {
  it("admits complete bound observations only for their diagnostic claim", () => {
    const report = observation();
    expect(readSystemMeasureReport(JSON.parse(JSON.stringify(report)))).toEqual(report);
    expect(admit(report)).toMatchObject({ status: "ADMITTED", health: "PASS", trust: "content-bound-clean", issues: [],
      releaseEligible: false, agentTaskBenefit: "UNKNOWN" });
    const bridge = bridgeSystemMeasurementReport(report, { expectedContract: contract, expectedIdentity: identity, now: stamp });
    expect(bridge.probes).toHaveLength(SYSTEM_MEASURE_REQUIRED_PROBES.length);
    expect(bridge.releaseMeasurements).toEqual({});
    expect(bridge.releaseEligible).toBe(false);
  });

  it("makes v1/v2 input lineage incomparable without inventing numeric deltas", () => {
    const current = observation();
    const previous = observation();
    previous.lineage!.before.schemaVersion = "serai.measurement-inputs.v1";
    previous.lineage!.after.schemaVersion = "serai.measurement-inputs.v1";
    const result = compareSystemMeasurementLineage(reseal(previous), current);
    expect(result.comparability).toBe("BREAK");
    expect(result.reasons).toContain("measurement input schema changed");
    expect(result.comparison.verdict).toBe("INCOMPARABLE");
    expect(result.comparison.rows.every(row => row.delta === null && row.verdict === "INCOMPARABLE")).toBe(true);
  });

  it("withholds deltas when one artifact has stripped lineage", () => {
    const current = observation();
    const previous = observation();
    delete previous.lineage;
    for (const [before, after] of [[previous, current], [current, previous]]) {
      const result = compareSystemMeasurementLineage(before!, after!);
      expect(result.comparability).toBe("LEGACY");
      expect(result.comparison.verdict).toBe("INCOMPARABLE");
      expect(result.comparison.rows.every(row => row.delta === null && row.verdict === "INCOMPARABLE")).toBe(true);
    }
    delete current.lineage;
    expect(compareSystemMeasurementLineage(previous, current).comparability).toBe("LEGACY");
  });

  it.each(SYSTEM_MEASURE_REQUIRED_PROBES)("retains a required obligation after %s is removed", probeId => {
    const report = observation();
    report.probes = report.probes.filter(probe => probe.id !== probeId);
    const admission = admit(reseal(report));
    expect(admission.status).not.toBe("ADMITTED");
    expect(admission.health).toBe("INCOMPLETE");
    expect(admission.issues).toContainEqual({ code: "PROBE_MISSING", obligation: probeId });
  });

  it("cannot improve a full-suite claim by removing the only failing source", () => {
    const report = observation();
    const governance = report.probes.find(probe => probe.id === "governance.decisions")!;
    governance.status = "FAIL";
    governance.metrics.find(item => item.id === "correct_rate")!.value = 0;
    for (const item of governance.metrics.filter(item => item.id.endsWith(".correct"))) item.value = 0;
    for (const entry of governance.evidence.cases as Array<{ consistent: boolean }>) entry.consistent = false;
    const failed = reseal(report);
    expect(admit(failed)).toMatchObject({ status: "ADMITTED", health: "FAIL", releaseEligible: false });
    failed.probes = failed.probes.filter(probe => probe.id !== governance.id);
    expect(admit(reseal(failed))).toMatchObject({ status: "INCOMPLETE", health: "INCOMPLETE", releaseEligible: false });
  });

  it("retains unavailable evidence and independent diagnostic rows", () => {
    const report = observation();
    const sqlite = report.probes.find(probe => probe.id === "store.sqlite")!;
    sqlite.status = "UNAVAILABLE"; sqlite.metrics = [];
    const bridge = bridgeSystemMeasurementReport(reseal(report), { expectedContract: contract, expectedIdentity: identity, now: stamp });
    expect(bridge.admission).toMatchObject({ status: "INCOMPLETE", health: "INCOMPLETE" });
    expect(bridge.admission.issues).toContainEqual({ code: "PROBE_UNAVAILABLE", obligation: "store.sqlite" });
    expect(bridge.probes.find(probe => probe.id === "governance.decisions")!.metrics.length).toBeGreaterThan(0);
    expect(bridge.releaseMeasurements).toEqual({});
  });

  it("rejects removed metric and scenario cohorts even after rehashing the artifact", () => {
    const report = observation();
    const retrieval = report.probes.find(probe => probe.id === "retrieval.recall")!;
    const dropped = contract.probes.find(probe => probe.id === retrieval.id)!.cohort[0]!;
    retrieval.metrics = retrieval.metrics.filter(item => !item.id.startsWith(`${dropped}.`));
    retrieval.evidence.scenarios = (retrieval.evidence.scenarios as Array<{ id: string }>).filter(row => row.id !== dropped);
    const result = admit(reseal(report));
    expect(result.status).toBe("INVALID");
    expect(result.issues).toContainEqual({ code: "METRIC_COHORT_MISMATCH", obligation: retrieval.id });
    expect(result.issues).toContainEqual({ code: "OBSERVATION_COHORT_MISMATCH", obligation: retrieval.id });
  });

  it("cannot self-authorize a smaller contract or a proxy boundary", () => {
    const report = observation();
    const hook = report.lineage!.contract!.probes.find(probe => probe.id === "hooks.core-latency")!;
    hook.boundary = "installed-process-wall-time";
    hook.metrics = hook.metrics.slice(0, 1);
    report.probes.find(probe => probe.id === hook.id)!.metrics = report.probes.find(probe => probe.id === hook.id)!.metrics.slice(0, 1);
    expect(admit(reseal(report)).issues).toContainEqual({ code: "MEASUREMENT_CONTRACT_CHANGED", obligation: "artifact" });
  });

  it.each(["health", "benefit", "date", "duration", "configuration", "comparison"])("rejects invalid %s headers", field => {
    const report = observation();
    if (field === "health") report.health = "FAIL";
    if (field === "benefit") (report as unknown as Record<string, unknown>).agentTaskBenefit = "PROVEN";
    if (field === "date") report.generatedAt = "not-a-date";
    if (field === "duration") report.durationMs = -1;
    if (field === "configuration") report.configuration = {} as SystemMeasureReport["configuration"];
    if (field === "comparison") report.comparison = { verdict: "NO_REGRESSION", rows: [] };
    expect(admit(report)).toMatchObject({ status: "INVALID", health: null });
  });

  it("detects selective edits to a sealed report and false probe passes", () => {
    const report = observation();
    report.probes[0]!.metrics[0]!.value = 0.1;
    expect(admit(report).issues).toContainEqual({ code: "REPORT_DIGEST_MISMATCH", obligation: "artifact" });
    const governance = report.probes.find(probe => probe.id === "governance.decisions")!;
    governance.metrics.find(item => item.id === "correct_rate")!.value = 0.1;
    expect(admit(reseal(report)).issues).toContainEqual({ code: "PROBE_STATUS_CONTRADICTION", obligation: governance.id });
  });

  it("rejects suppressed negative case evidence and impossible latency values", () => {
    const report = observation();
    const corpus = report.probes.find(probe => probe.id === "context.frame")!;
    (corpus.evidence.scenarios as Array<{ verdict: string }>)[0]!.verdict = "FAIL";
    expect(admit(reseal(report)).issues).toContainEqual({ code: "PROBE_STATUS_CONTRADICTION", obligation: corpus.id });
    const store = report.probes.find(probe => probe.id === "store.sqlite")!;
    store.metrics.find(item => item.id === "append_p95")!.value = -1;
    expect(admit(reseal(report)).issues).toContainEqual({ code: "METRIC_VALUE_INVALID", obligation: store.id });
  });

  it("requires every raw ON/OFF scenario even when the flat claim metrics remain complete", () => {
    const report = observation();
    const advantage = report.probes.find(probe => probe.id === "advantage.arm-contrast")!;
    const claims = advantage.evidence.claims as Array<{ scenarios: unknown[] }>;
    claims[0]!.scenarios = [];
    expect(admit(reseal(report))).toMatchObject({ status: "INVALID" });
    expect(admit(reseal(report)).issues).toContainEqual({ code: "OBSERVATION_SHAPE_INVALID", obligation: advantage.id });
  });

  it("replays claim verdicts from both arms and admits a faithful failed contrast", () => {
    const report = observation();
    const advantage = report.probes.find(probe => probe.id === "advantage.arm-contrast")!;
    const claims = advantage.evidence.claims as Array<{ claimId: string; verdict: string; passed: boolean; detail: string;
      scenarios: Array<{ scenarioId: string; verdict: string; compositeDelta: number; off: { composite: number; verdict: string } }> }>;
    const claim = claims[0]!;
    const scenario = claim.scenarios[0]!;
    scenario.off.composite = 1; scenario.off.verdict = "PASS"; scenario.compositeDelta = 0;
    advantage.metrics.find(item => item.id === `${claim.claimId}.${scenario.scenarioId}.composite_delta`)!.value = 0;
    expect(admit(reseal(report)).issues).toContainEqual({ code: "OBSERVATION_VALUE_MISMATCH", obligation: advantage.id });
    scenario.verdict = "NO_CONTRAST"; claim.verdict = "NO_CONTRAST"; claim.passed = false; claim.detail = "ON and OFF are identical";
    advantage.metrics.find(item => item.id === `${claim.claimId}.discriminates`)!.value = 0;
    advantage.metrics.find(item => item.id === "discriminating_claim_rate")!.value = (claims.length - 1) / claims.length;
    advantage.status = "FAIL";
    expect(admit(reseal(report))).toMatchObject({ status: "ADMITTED", health: "FAIL" });
  });

  it("cannot lower the receipt obligation inside an otherwise passing store report", () => {
    const report = observation();
    const store = report.probes.find(probe => probe.id === "store.sqlite")!;
    store.evidence.expectedReceipts = 2;
    store.metrics.find(item => item.id === "roundtrip_receipts")!.value = 2;
    store.metrics.find(item => item.id === "valid_chain")!.samples = 2;
    const admitted = admit(reseal(report));
    expect(admitted.status).toBe("INVALID");
    expect(admitted.issues).toContainEqual({ code: "PROBE_STATUS_CONTRADICTION", obligation: store.id });
  });

  it("rejects governance success flags that disagree with the raw policy decision", () => {
    const report = observation();
    const governance = report.probes.find(probe => probe.id === "governance.decisions")!;
    const row = (governance.evidence.cases as Array<{ id: string; expected: string; observed: string }>).find(item => item.id === "viewer-write")!;
    row.expected = "allow"; row.observed = "allow";
    expect(admit(reseal(report)).issues).toContainEqual({ code: "OBSERVATION_VALUE_MISMATCH", obligation: governance.id });
  });

  it.each(["budgetMs", "p50Ms", "p95Ms", "observedDecision"])("requires the native hook %s observation", field => {
    const report = observation();
    const hooks = report.probes.find(probe => probe.id === "hooks.core-latency")!;
    delete (hooks.evidence.events as Array<Record<string, unknown>>)[0]![field];
    expect(admit(reseal(report)).issues).toContainEqual({ code: "OBSERVATION_VALUE_MISMATCH", obligation: hooks.id });
  });

  it("does not admit a favorable hook summary that differs from its raw event", () => {
    const report = observation();
    const hooks = report.probes.find(probe => probe.id === "hooks.core-latency")!;
    hooks.metrics.find(item => item.id === "SessionStart.p95")!.value = 0;
    expect(admit(reseal(report)).issues).toContainEqual({ code: "OBSERVATION_VALUE_MISMATCH", obligation: hooks.id });
  });

  it("replays corpus verdicts and denominators without running scorers", () => {
    const report = observation();
    const corpus = report.probes.find(probe => probe.id === "context.frame")!;
    const expected = contract.probes.find(probe => probe.id === corpus.id)!.scenarioExpectations!.find(row => row.knownGap === undefined)!;
    corpus.metrics.find(item => item.id === `${expected.scenarioId}.violations`)!.value = 1;
    expect(admit(reseal(report)).issues).toContainEqual({ code: "OBSERVATION_VALUE_MISMATCH", obligation: corpus.id });
    const copy = observation();
    const missing = copy.probes.find(probe => probe.id === "context.frame")!;
    delete (missing.evidence.scenarios as Array<Record<string, unknown>>)[0]!.weightedEvidence;
    expect(admit(reseal(copy)).issues).toContainEqual({ code: "OBSERVATION_SHAPE_INVALID", obligation: missing.id });
  });

  it.each(["sourceDigest", "buildDigest", "dependencyDigest", "environmentDigest"] as const)("rejects changing %s during or after capture", key => {
    const report = observation();
    report.lineage!.after[key] = "1".repeat(64);
    const during = admit(reseal(report));
    expect(during.status).toBe("INVALID");
    expect(during.issues.some(issue => issue.code === "INPUT_CHANGED_OR_UNAVAILABLE")).toBe(true);
    const current = { ...identity, [key]: "1".repeat(64) };
    expect(admit(observation(), contract, current).issues).toContainEqual({ code: "CANDIDATE_IDENTITY_MISMATCH", obligation: "artifact" });
  });

  it("distinguishes exact stable dirty inputs from another dirty tree at the same HEAD", () => {
    const report = observation();
    const dirty = { ...identity, git: { ...identity.git, dirty: true } };
    report.code.dirty = true;
    report.lineage!.before = structuredClone(dirty); report.lineage!.after = structuredClone(dirty);
    expect(admit(reseal(report), contract, dirty)).toMatchObject({ status: "ADMITTED", trust: "content-bound-dirty", releaseEligible: false });
    expect(admit(reseal(report), contract, { ...dirty, sourceDigest: "0".repeat(64) }).status).toBe("INVALID");
  });

  it.each(["rootMatches", "coreMatches"] as const)("rejects foreign %s execution", key => {
    const report = observation(); report.lineage!.execution[key] = false;
    expect(admit(reseal(report)).issues).toContainEqual({ code: "EXECUTION_ROOT_MISMATCH", obligation: "artifact" });
  });

  it("checks the executing module checkout instead of accepting a caller's root label", () => {
    expect(systemMeasureExecutionScope(root)).toMatchObject({ entry: "source", rootMatches: true, coreMatches: true });
    expect(systemMeasureExecutionScope(fileURLToPath(new URL("..", import.meta.url))).rootMatches).toBe(false);
  });

  it.each(["2026-10-07T12:00:00.000Z", "2026-10-10T12:00:00.000Z"])("rejects stale or future capture %s", generatedAt => {
    const report = observation(); report.generatedAt = generatedAt;
    expect(admit(reseal(report)).status).toBe("INVALID");
  });

  it("requires independent expectations rather than trusting the report's own manifest", () => {
    const result = admitSystemMeasurementReport(observation(), { now: stamp });
    expect(result.status).toBe("INCOMPLETE");
    expect(result.issues.map(issue => issue.code)).toEqual(expect.arrayContaining(["EXPECTED_CONTRACT_MISSING", "EXPECTED_IDENTITY_MISSING"]));
  });

  it("does not trust a cached admission label copied from another report", () => {
    const report = observation();
    report.admission = admit(report);
    report.probes = report.probes.filter(probe => probe.id !== "receipts.integrity");
    const partial = reseal(report);
    expect(partial.admission!.status).toBe("ADMITTED");
    expect(admit(partial)).toMatchObject({ status: "INCOMPLETE", health: "INCOMPLETE" });
  });

  it("keeps legacy artifacts readable while exposing their admission limit", () => {
    const report = observation(); delete report.lineage;
    expect(readSystemMeasureReport(report)).toEqual(report);
    expect(admit(report)).toMatchObject({ status: "INCOMPLETE", trust: "legacy", releaseEligible: false });
    expect(compareSystemMeasurementLineage(report, structuredClone(report))).toMatchObject({ comparability: "LEGACY", comparison: { verdict: "NO_REGRESSION" } });
    expect(compareSystemMeasurementLineage(report, observation()).comparability).toBe("LEGACY");
  });

  it("does not rebaseline scores when estimator interpretation changes", () => {
    const before = observation(); const after = observation();
    const hook = after.lineage!.contract!.probes.find(probe => probe.id === "hooks.core-latency")!;
    hook.estimator = "linear-interpolated-percentile.v2";
    after.lineage!.contract!.interpretationDigest = "1".repeat(64);
    const result = compareSystemMeasurementLineage(before, reseal(after));
    expect(result.comparability).toBe("BREAK");
    expect(result.comparison.verdict).toBe("NO_REGRESSION");
    expect(result.comparison.rows.every(row => row.verdict === "UNCHANGED")).toBe(true);
    expect(admit(reseal(after)).status).toBe("INVALID");
  });

  it("breaks new-format history when both artifacts omit the same required probe", () => {
    const report = observation();
    report.probes = report.probes.filter(probe => probe.id !== "advantage.arm-contrast");
    const partial = reseal(report);
    const compared = compareSystemMeasurementLineage(partial, structuredClone(partial));
    expect(compared.comparison.verdict).toBe("NO_REGRESSION");
    expect(compared.comparability).toBe("BREAK");
    expect(compared.reasons).toContain("observation cohort is incomplete");
  });

  it("retains numeric regressions across a semantic break", () => {
    const before = observation(); const after = observation();
    after.probes.find(probe => probe.id === "store.sqlite")!.metrics.find(item => item.id === "append_p95")!.value = 10;
    after.lineage!.contract!.interpretationDigest = "2".repeat(64);
    const result = compareSystemMeasurementLineage(before, reseal(after));
    expect(result.comparability).toBe("BREAK");
    expect(result.comparison.verdict).toBe("REGRESSED");
  });

  it("does not borrow a baseline or admit a foreign companion artifact", () => {
    const report = observation();
    report.comparison = { verdict: "NO_REGRESSION", rows: [{ id: "baseline-probe", before: 1, after: 1, delta: 0, verdict: "UNCHANGED" }] };
    expect(admit(report).status).toBe("ADMITTED");
    expect(bridgeSystemMeasurementReport({ codeVersion: identity.git.head, warm: { p50: 1, n: 100 }, skeleton: report },
      { expectedIdentity: identity, expectedContract: contract, now: stamp })).toMatchObject({ admission: { status: "INVALID" }, probes: [], releaseMeasurements: {} });
  });
});

describe("opt-in database execution in the system report", () => {
  // Other probes retain the declared report fixture above. This probe executes real
  // disposable PostgreSQL and the same readers called by the production overview.
  let database: MeasureProbe;
  let databaseSourceDigest: string;
  const databaseConfiguration = { ...configuration, databaseFixture: true as const };
  const databaseContract = createSystemMeasureContract(root, databaseConfiguration, "e".repeat(64));
  beforeAll(async () => {
    database = await measureDatabaseExecution(root);
    databaseSourceDigest = databaseExecutionSourceDigest(root);
    expect(database.status).toBe("PASS");
  }, 30_000);

  function databaseReport(): SystemMeasureReport {
    const report = observation();
    report.configuration = { ...databaseConfiguration };
    report.probes.push(structuredClone(database));
    for (const probe of report.probes) {
      const expected = databaseContract.probes.find(row => row.id === probe.id)!;
      if (expected.fixtureDigest !== null) probe.fixtureDigest = expected.fixtureDigest;
    }
    report.lineage!.contract = structuredClone(databaseContract);
    return reseal(report);
  }

  function admitDatabase(report: unknown, expectedDatabaseSourceDigest: string | undefined = databaseSourceDigest) {
    return admitSystemMeasurementReport(report, {
      expectedContract: databaseContract, expectedIdentity: identity, expectedDatabaseSourceDigest, now: stamp
    });
  }

  it("admits actual execution only with the independently observed current DAO source", () => {
    expect(admitDatabase(databaseReport())).toMatchObject({ status: "ADMITTED", health: "PASS", issues: [] });
    const missing = admitSystemMeasurementReport(databaseReport(), {
      expectedContract: databaseContract, expectedIdentity: identity, now: stamp
    });
    expect(missing.status).toBe("INCOMPLETE");
    expect(missing.issues).toContainEqual({ code: "DATABASE_SOURCE_IDENTITY_MISSING", obligation: "database.execution" });
    expect(admitDatabase(databaseReport(), "0".repeat(64))).toMatchObject({ status: "INVALID" });
    expect(admitDatabase(databaseReport(), "0".repeat(64)).issues)
      .toContainEqual({ code: "DATABASE_CURRENT_SOURCE_MISMATCH", obligation: "database.execution" });
  });

  it("keeps the requested database obligation when its complete probe is omitted", () => {
    const report = databaseReport();
    report.probes = report.probes.filter(probe => probe.id !== "database.execution");
    const admission = admitDatabase(reseal(report));
    expect(admission).toMatchObject({ status: "INCOMPLETE", health: "INCOMPLETE" });
    expect(admission.issues).toContainEqual({ code: "PROBE_MISSING", obligation: "database.execution" });
    expect(admission.obligations).toContainEqual({ probeId: "database.execution", status: "MISSING" });
  });

  it("rejects altered DAO output and malformed raw paths even after resealing the report", () => {
    const report = databaseReport();
    const execution = report.probes.at(-1)!.evidence.execution as DatabaseExecutionEvidence;
    execution.paths[1]!.projection!.receipts!.rows = [];
    expect(admitDatabase(reseal(report)).issues)
      .toContainEqual({ code: "DATABASE_PROJECTION_MISMATCH", obligation: "database.execution" });
    execution.paths[1] = null as unknown as DatabaseExecutionEvidence["paths"][number];
    expect(admitDatabase(reseal(report)).issues)
      .toContainEqual({ code: "DATABASE_EXECUTION_SHAPE_INVALID", obligation: "database.execution" });
  });

  it("keeps unavailable execution distinct from a passing structural approximation", () => {
    const report = databaseReport();
    const probe = report.probes.at(-1)!;
    const execution = probe.evidence.execution as DatabaseExecutionEvidence;
    execution.paths = execution.paths.map(path => ({ id: path.id, status: "UNAVAILABLE", reason: "unsupported fixture query" }));
    execution.sourceDigest = execution.sourceDigestAfter = null;
    execution.engine.version = null;
    probe.status = "UNAVAILABLE";
    probe.metrics = [];
    const admission = admitDatabase(reseal(report));
    expect(admission).toMatchObject({ status: "INCOMPLETE", health: "INCOMPLETE" });
    expect(admission.issues).toEqual([{ code: "PROBE_UNAVAILABLE", obligation: "database.execution" }]);
  });

  it("imports the saved opt-in report through SystemEval with an independently reconstructed configuration and DAO identity", () => {
    mkdirSync(join(root, "reports"), { recursive: true });
    const directory = mkdtempSync(join(root, "reports/database-import-test-"));
    try {
      const current = captureMeasurementIdentity(root, "offline-system");
      expect(current.errors).toEqual([]);
      const report = databaseReport();
      const now = new Date();
      report.generatedAt = now.toISOString();
      report.code = { commit: current.git.head, dirty: current.git.dirty };
      report.environment.timingClass = current.environmentDigest;
      report.lineage!.contract = createSystemMeasureContract(root, databaseConfiguration);
      report.lineage!.before = structuredClone(current);
      report.lineage!.after = structuredClone(current);
      report.lineage!.execution = systemMeasureExecutionScope(root);
      const path = join(directory, "report.json");
      writeFileSync(path, JSON.stringify(reseal(report)));
      const imported = readOfflineSystemEvidence(root, path, now);
      expect(imported.readError).toBeNull();
      expect(imported.admission).toMatchObject({ status: "ADMITTED", health: "PASS", issues: [] });
      expect(imported.probes.find(probe => probe.id === "database.execution")?.status).toBe("PASS");
      expect(imported.releaseMeasurements).toEqual({});
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
