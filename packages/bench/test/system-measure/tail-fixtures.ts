import { fileURLToPath } from "node:url";
import { sha256 } from "@serai/core";
import { CONTEXT_SENSITIVITY_ARMS, CONTEXT_SENSITIVITY_OVERRIDES, CONTEXT_SENSITIVITY_LIMITATIONS } from "../../src/context-sensitivity.js";
import { MEASUREMENT_INPUT_SCHEMA, type MeasurementInputIdentity } from "../../src/measurement-identity.js";
import { attachSystemMeasureLineage, createSystemMeasureContract } from "../../src/system-measure/contract.js";
import { metric, reportHealth, type MeasureProbe, type SystemMeasureReport } from "../../src/system-measure/report.js";
import { TAIL_SCENARIOS } from "../../src/system-measure/tail-fixture.js";
import { COLD_TAIL_PROBE_ID, DEFAULT_TAIL_CONFIGURATION, tailProbeContract, type ColdTailEvidence } from "../../src/system-measure/tail.js";

export const root = fileURLToPath(new URL("../../../../", import.meta.url));
export const INTERPRETATION = "e".repeat(64);
export const FIXTURE_IDENTITY: MeasurementInputIdentity = {
  schemaVersion: MEASUREMENT_INPUT_SCHEMA, profileId: "offline-system", git: { head: "a".repeat(40), dirty: false },
  sourceDigest: "b".repeat(64), buildDigest: "c".repeat(64), dependencyDigest: "d".repeat(64),
  environmentDigest: "f".repeat(64), fileCount: 10, errors: []
};

// Supplied observations exercise admission/inference. They are not execution evidence.
export function fixtureProbe(samples = 512, slowTail = false): MeasureProbe {
  const configuration = { ...DEFAULT_TAIL_CONFIGURATION, samples };
  const contract = tailProbeContract(configuration);
  const scenarios: ColdTailEvidence["scenarios"] = TAIL_SCENARIOS.map((id, scenarioIndex) => ({
    id, waves: Array.from({ length: samples }, (_, index) => {
      const startOffsetMs = index * 100 + scenarioIndex * 50;
      const wallMs = index % 10 === 0 ? slowTail ? 40 : 12 : 10;
      return { index, startOffsetMs, children: [{ index: 0, startOffsetMs, wallMs, outcome: "completed", exitCode: 0,
        result: { version: "serai.cold-tail-worker.v1", scenario: id, pid: index + scenarioIndex * samples + 1,
          outcome: "completed", operationMs: 1, outputBytes: 64, functionalOk: true, cpuUserMs: 0.1, cpuSystemMs: 0.1, maxRssBytes: 1024 } }] };
    })
  }));
  const evidence: ColdTailEvidence = {
    version: "serai.cold-tail.v1", configuration, entry: "built", sampleUnit: "non-overlapping-wave-maximum",
    workerEnvironment: { policy: "fixture-home-no-inherited-loader.v1", tokenizerFastEstimate: false },
    scenarios, exhausted: false, boundary: "Fixed observation fixture", limits: ["Supplied observations test interpretation only"]
  };
  return { id: COLD_TAIL_PROBE_ID, fixtureDigest: contract.fixtureDigest!, status: "PASS",
    metrics: contract.metrics.map(descriptor => {
      const id = descriptor.id;
      const p = /p(50|95|99)$/.exec(id);
      let value = 0;
      if (p) {
        const observations = scenarios.find(scenario => id.startsWith(`${scenario.id}.`))!.waves.map(wave =>
          id.includes("_operation_") ? wave.children[0]!.result!.operationMs! : wave.children[0]!.wallMs).sort((a, b) => a - b);
        value = observations[Math.ceil(Number(p[1]) / 100 * observations.length) - 1]!;
      } else if (id.endsWith(".completed_waves") || id.endsWith(".completed_workers")) value = samples;
      return { ...descriptor, samples: descriptor.samples!, value };
    }), evidence: evidence as unknown as Record<string, unknown> };
}

export function report(tail: MeasureProbe): SystemMeasureReport {
  const configuration = { storeReceipts: 4, timingIterations: 2, warmup: 0,
    tail: (tail.evidence as unknown as ColdTailEvidence).configuration };
  const contract = createSystemMeasureContract(root, configuration, INTERPRETATION);
  const probes: MeasureProbe[] = contract.probes.map(probe => {
    if (probe.id === COLD_TAIL_PROBE_ID) return tail;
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
        scenarios: expected.scenarios.map(scenario => ({ corpus: scenario.corpus, scenarioId: scenario.scenarioId, verdict: "DISCRIMINATES",
          onBar: { minScore: scenario.minScore, met: true }, on: { composite: 1, violationCount: 0, verdict: "PASS" },
          off: { composite: 0, violationCount: 0, verdict: "FAIL" }, compositeDelta: 1, violationDelta: 0 }))
      })), modelTaskSuccess: "UNKNOWN" };
    } else if (probe.id === "governance.decisions") {
      const expectations: Record<string, string> = { "owner-read": "allow", "viewer-read": "allow", "missing-tool": "block", "missing-seat": "block",
        "viewer-write": "block", "owner-write": "needs_approval", "approved-write": "allow", external: "needs_approval",
        destructive: "needs_approval", "owner-elevation-missing": "block" };
      evidence = { cases: probe.cohort.map(id => ({ id, expected: expectations[id], observed: expectations[id], consistent: true, engineFailure: false })) };
    } else if (probe.id === "receipts.integrity") evidence = { cases: Object.fromEntries(probe.cohort.map(id => [id, true])) };
    else if (probe.id.startsWith("store.")) evidence = { expectedReceipts: configuration.storeReceipts, chainValid: true, deduplicated: true };
    else if (probe.id === "hooks.core-latency") evidence = {
      events: probe.cohort.map(eventName => ({ eventName, budgetMs: 1, p50Ms: 1, p95Ms: 1, deadlineExceeds: 0, observedDecision: "allow" })) };
    else if (probe.id === "context.latency") evidence = { scenario: probe.cohort[0], iterations: configuration.timingIterations, warmup: configuration.warmup,
      minMs: 1, p50Ms: 1, p95Ms: 1, p99Ms: 1, maxMs: 1, meanMs: 1 };
    return { id: probe.id, fixtureDigest: probe.fixtureDigest ?? sha256(probe.id), status: "PASS", metrics, evidence };
  });
  return attachSystemMeasureLineage({ schemaVersion: "serai.system-measure.v1", suiteId: "offline-core-loops.v1", offline: true,
    generatedAt: "2026-10-09T12:00:00.000Z", durationMs: 100, code: { commit: FIXTURE_IDENTITY.git.head, dirty: false },
    environment: { node: "fixture", platform: "fixture", arch: "fixture", timingClass: FIXTURE_IDENTITY.environmentDigest },
    configuration, probes, health: reportHealth(probes), agentTaskBenefit: "UNKNOWN", gaps: [] },
  { contract, before: structuredClone(FIXTURE_IDENTITY), after: structuredClone(FIXTURE_IDENTITY),
    execution: { entry: "source", rootMatches: true, coreMatches: true } });
}

export function reseal(report: SystemMeasureReport): SystemMeasureReport {
  report.health = reportHealth(report.probes);
  const { contract, before, after, execution } = report.lineage!;
  return attachSystemMeasureLineage(report, { contract, before, after, execution });
}
