import { createContextDiagnosticContracts, type DiagnosticExpectation } from "./diagnostic-contract.js";
import { join } from "node:path";
import { createDemoDataset, sha256 } from "@serai/core";
import { hashMeasurementFiles, type MeasurementInputIdentity } from "../measurement-identity.js";
import { loadCorpusDir } from "../corpus.js";
import { L0_ARM_CONTRAST_CLAIMS, L0_ARM_CONTRAST_MIN_DELTA } from "../arm-contrast.js";
import { createVectorArmScenarios } from "../vector-arm.js";
import { BENCH_DECISION_SCORERS } from "../scorers/index.js";
import { BENCH_DEFAULT_MIN_SCORE, type BenchScenario } from "../types.js";
import { metric, SYSTEM_MEASURE_SUITE, type MeasureMetric, type SystemMeasureReport } from "./report.js";
import { tailProbeContract } from "./tail.js";
import { databaseExecutionContract } from "./database.js";
import { storeLoadProbeContract } from "./load.js";

/** Evidence interpretation changes independently of the frozen optimization reward. */
export const SYSTEM_MEASURE_CONTRACT_VERSION = "serai.system-measure-contract.v1";
export const SYSTEM_MEASURE_LINEAGE_VERSION = "serai.system-measure-lineage.v1";

export const SYSTEM_MEASURE_REQUIRED_PROBES = [
  "context.frame", "retrieval.recall", "skills.delivery", "tools.delivery", "advantage.arm-contrast",
  "context.corpus-quality", "retrieval.source-held-out", "retrieval.sensitivity",
  "governance.decisions", "receipts.integrity", "store.jsonl", "store.sqlite", "context.latency", "hooks.core-latency"
] as const;

export function systemMeasureRequiredProbes(configuration?: SystemMeasureReport["configuration"]): string[] {
  return [...SYSTEM_MEASURE_REQUIRED_PROBES, ...(configuration?.tail ? ["runtime.cold-tail"] : []), ...(configuration?.databaseFixture ? ["database.execution"] : []), ...(configuration?.storeLoad ? ["store.load.jsonl", "store.load.sqlite"] : [])];
}

export const SYSTEM_MEASURE_HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"] as const;
export const SYSTEM_MEASURE_GOVERNANCE_CASES = [
  "owner-read", "viewer-read", "missing-tool", "missing-seat", "viewer-write", "owner-write", "approved-write",
  "external", "destructive", "owner-elevation-missing"
] as const;

export interface MeasureMetricContract extends Omit<MeasureMetric, "value" | "samples"> {
  /** Null means the actual replay count is the denominator, retained in the observation. */
  samples: number | null;
}

export interface SystemMeasureProbeContract {
  id: string;
  estimator: string;
  boundary: string;
  fixtureDigest: string | null;
  cohort: string[];
  metrics: MeasureMetricContract[];
  /** Minimal declarative bars allow raw outcomes to be interpreted without executing scorers. */
  scenarioExpectations?: Array<Pick<BenchScenario, "scenarioId" | "minScore" | "knownGap" | "knownGapReason" |
    "expectedComposite" | "expectedViolationCount" | "knownGapPinMode" | "knownGapPinSource">>;
  claimExpectations?: Array<{
    claimId: string;
    subsystem: string;
    knob: string;
    onMeetsBar: boolean;
    scenarios: Array<{ corpus: string; scenarioId: string; minScore: number }>;
  }>;
  minDelta?: number;
  diagnosticExpectation?: DiagnosticExpectation;
}

export interface SystemMeasureContract {
  version: typeof SYSTEM_MEASURE_CONTRACT_VERSION;
  suiteId: typeof SYSTEM_MEASURE_SUITE;
  /** Concrete observation implementation, kept distinct from measured core candidate code. */
  interpretationDigest: string | null;
  configuration: SystemMeasureReport["configuration"];
  probes: SystemMeasureProbeContract[];
}

export interface SystemMeasureExecutionScope {
  entry: "source" | "built" | "unknown";
  rootMatches: boolean;
  coreMatches: boolean;
}

export interface SystemMeasureLineage {
  schemaVersion: typeof SYSTEM_MEASURE_LINEAGE_VERSION;
  contract: SystemMeasureContract | null;
  contractDigest: string | null;
  before: MeasurementInputIdentity;
  after: MeasurementInputIdentity;
  execution: SystemMeasureExecutionScope;
  /** Excludes comparison: a baseline never contributes current observations or admission. */
  reportDigest: string;
}

const CORPUS_GROUPS = [
  ["context.frame", ["frame.compile", "digest.delta", "render.stability"]],
  ["retrieval.recall", ["retrieval.rank"]],
  ["skills.delivery", ["hints.skills"]],
  ["tools.delivery", ["hints.tools"]]
] as const;

const SYSTEM_MEASURE_INTERPRETATION_INPUTS = [
  "packages/bench/src/system-measure", "packages/bench/src/scorers", "packages/bench/src/micro/clock.ts",
  "packages/bench/src/micro/latency.ts", "packages/bench/src/micro/tasks.ts", "packages/bench/src/micro/token.ts",
  "packages/bench/src/runner.ts", "packages/bench/src/types.ts", "packages/bench/src/corpus.ts",
  "packages/bench/src/known-gap.ts", "packages/bench/src/arm-contrast.ts", "packages/bench/src/vector-arm.ts",
  "packages/bench/src/system-eval/spec.ts", "apps/cli/src/hook-budgets.ts",
  "packages/bench/src/system-eval/perf/collectors/database-execution.ts",
  "packages/bench/src/system-eval/perf/collectors/database-fixture.ts",
  "packages/bench/src/system-eval/perf/collectors/database-execution-sync.ts",
  "packages/bench/src/system-eval/perf/collectors/database-execution-worker.ts",
  "packages/bench/src/arm-contrast-contract.ts", "packages/bench/src/corpus-quality.ts", "packages/bench/src/source-held-out.ts",
  "packages/bench/src/context-sensitivity.ts", "packages/bench/src/diagnostic-coverage.ts", "packages/bench/src/registered-l0-diagnostics.ts",
  "packages/bench/profiles/context-quality-v1.json"
] as const;

export function systemMeasureInterpretationDigest(root: string): string | null {
  return hashMeasurementFiles(root, SYSTEM_MEASURE_INTERPRETATION_INPUTS).digest;
}

function contractMetric(
  id: string, unit: MeasureMetric["unit"], direction: MeasureMetric["direction"], samples: number | null
): MeasureMetricContract {
  const { value: ignored, ...descriptor } = metric(id, 0, unit, direction, samples ?? 1);
  void ignored;
  return { ...descriptor, samples };
}

function corpusContract(scenarios: BenchScenario[], id: string, baseDigest: string): SystemMeasureProbeContract {
  const scored = scenarios.filter(scenario => scenario.knownGap === undefined);
  const metrics = scored.length === 0 ? [] : [
    contractMetric("composite", "ratio", "higher", scored.length),
    contractMetric("pass_rate", "ratio", "higher", scored.length),
    contractMetric("known_gap_count", "count", "informational", scenarios.length),
    contractMetric("known_gap_breaches", "count", "lower", scenarios.length),
    ...scenarios.flatMap(scenario => [
      contractMetric(`${scenario.scenarioId}.composite`, "ratio", scenario.knownGap ? "informational" : "higher", 1),
      contractMetric(`${scenario.scenarioId}.violations`, "count", scenario.knownGap ? "informational" : "lower", 1),
      ...(BENCH_DECISION_SCORERS[scenario.decision].includes("ndcg") && scenario.labels.graded !== undefined ? [
        contractMetric(`${scenario.scenarioId}.ndcg5`, "ratio", "higher", 1),
        contractMetric(`${scenario.scenarioId}.recall10`, "ratio", "higher", 1)
      ] : [])
    ])
  ];
  return {
    id, estimator: "golden-weighted-scorers-and-per-scenario.v1", boundary: "public-offline-labelled-frames",
    fixtureDigest: sha256({ version: 1, baseDigest, scenarios }),
    cohort: scenarios.map(scenario => scenario.scenarioId), metrics,
    scenarioExpectations: scenarios.map(scenario => ({
      scenarioId: scenario.scenarioId, minScore: scenario.minScore ?? BENCH_DEFAULT_MIN_SCORE,
      ...(scenario.knownGap === undefined ? {} : {
        knownGap: scenario.knownGap, knownGapReason: scenario.knownGapReason,
        expectedComposite: scenario.expectedComposite, expectedViolationCount: scenario.expectedViolationCount,
        knownGapPinMode: scenario.knownGapPinMode, knownGapPinSource: scenario.knownGapPinSource
      })
    }))
  };
}

/**
 * Build the expected observation roster from fixtures and declarative contracts only.
 * This does not execute a probe, load a runtime store, or consume existing report values.
 * Callers retain this expectation separately from the untrusted report being admitted.
 */
export function createSystemMeasureContract(
  root: string,
  configuration: SystemMeasureReport["configuration"],
  interpretationDigest: string | null = systemMeasureInterpretationDigest(root)
): SystemMeasureContract {
  const scenarios = loadCorpusDir(join(root, "packages/bench/corpus/public"));
  const base = createDemoDataset();
  const probes: SystemMeasureProbeContract[] = CORPUS_GROUPS.map(([id, decisions]) =>
    corpusContract(scenarios.filter(scenario => (decisions as readonly string[]).includes(scenario.decision)), id, sha256(base))
  );
  const corpora = {
    public: scenarios,
    generated: loadCorpusDir(join(root, "packages/bench/corpus/generated")),
    contrast: loadCorpusDir(join(root, "packages/bench/corpus/contrast")),
    vectorArm: createVectorArmScenarios()
  };
  probes.push({
    id: "advantage.arm-contrast", estimator: "declared-subsystem-on-off-contrast.v1", boundary: "offline-retrieval-subsystem-contrast",
    fixtureDigest: sha256({ version: 1, base, claims: L0_ARM_CONTRAST_CLAIMS, corpora }),
    cohort: L0_ARM_CONTRAST_CLAIMS.map(claim => claim.id),
    minDelta: L0_ARM_CONTRAST_MIN_DELTA,
    claimExpectations: L0_ARM_CONTRAST_CLAIMS.map(claim => ({
      claimId: claim.id, subsystem: claim.subsystem, knob: claim.knob, onMeetsBar: claim.onMeetsBar === true,
      scenarios: claim.scenarios.map(reference => {
        const definition = reference.corpus === "vector-arm"
          ? corpora.vectorArm.find(entry => entry.scenario.scenarioId === reference.scenarioId)?.scenario
          : corpora[reference.corpus].find(scenario => scenario.scenarioId === reference.scenarioId);
        return { ...reference, minScore: definition?.minScore ?? BENCH_DEFAULT_MIN_SCORE };
      })
    })),
    metrics: [
      contractMetric("discriminating_claim_rate", "ratio", "higher", L0_ARM_CONTRAST_CLAIMS.length),
      ...L0_ARM_CONTRAST_CLAIMS.flatMap(claim => [
        contractMetric(`${claim.id}.discriminates`, "ratio", "higher", Math.max(1, claim.scenarios.length)),
        ...claim.scenarios.flatMap(scenario => [
          contractMetric(`${claim.id}.${scenario.scenarioId}.on_composite`, "ratio", "higher", 1),
          contractMetric(`${claim.id}.${scenario.scenarioId}.on_violations`, "count", "lower", 1),
          contractMetric(`${claim.id}.${scenario.scenarioId}.composite_delta`, "ratio", "informational", 1)
        ])
      ])
    ]
  });
  probes.push(...createContextDiagnosticContracts(root, corpusContract));
  probes.push({
    id: "governance.decisions", estimator: "case-correct-fraction.v1", boundary: "policy-only-no-tool-execution",
    fixtureDigest: null, cohort: [...SYSTEM_MEASURE_GOVERNANCE_CASES], metrics: [
      contractMetric("correct_rate", "ratio", "higher", SYSTEM_MEASURE_GOVERNANCE_CASES.length),
      ...SYSTEM_MEASURE_GOVERNANCE_CASES.map(id => contractMetric(`${id}.correct`, "ratio", "higher", 1))
    ]
  });
  probes.push({
    id: "receipts.integrity", estimator: "three-integrity-case-fraction.v1", boundary: "unkeyed-hash-and-jsonl-replay",
    fixtureDigest: null, cohort: ["valid", "changedHashDetected", "replayRejected"],
    metrics: [contractMetric("correct_rate", "ratio", "higher", 3)]
  });
  for (const kind of ["jsonl", "sqlite"]) probes.push({
    id: `store.${kind}`, estimator: "nearest-rank-percentile-and-observed-replay.v1", boundary: "single-writer-demo-receipts-and-warm-snapshot",
    fixtureDigest: sha256({ version: 1, kind, seed: base, configuration }), cohort: ["receipt-append-deduplicate-reopen"], metrics: [
      contractMetric("open", "ms", "lower", 1),
      contractMetric("append_p50", "ms", "lower", configuration.storeReceipts),
      contractMetric("append_p95", "ms", "lower", configuration.storeReceipts),
      contractMetric("reopen", "ms", "lower", 1),
      contractMetric("snapshot_read_p95", "ms", "lower", configuration.timingIterations),
      contractMetric("journal_bytes", "bytes", "informational", 1),
      contractMetric("roundtrip_receipts", "count", "higher", configuration.storeReceipts),
      contractMetric("valid_chain", "ratio", "higher", null),
      contractMetric("idempotency", "ratio", "higher", 1)
    ]
  });
  probes.push({
    id: "context.latency", estimator: "linear-interpolated-percentile.v1", boundary: "warm-in-process-bundle-plus-frame",
    fixtureDigest: null, cohort: ["context.bundle-frame"], metrics: [
      contractMetric("warm_p50", "ms", "lower", configuration.timingIterations),
      contractMetric("warm_p95", "ms", "lower", configuration.timingIterations)
    ]
  });
  probes.push({
    id: "hooks.core-latency", estimator: "nearest-rank-percentile.v1", boundary: "core-evaluation-excludes-installed-process-and-hydration",
    fixtureDigest: null, cohort: [...SYSTEM_MEASURE_HOOK_EVENTS],
    metrics: SYSTEM_MEASURE_HOOK_EVENTS.flatMap(event => [
      contractMetric(`${event}.p50`, "ms", "lower", configuration.timingIterations),
      contractMetric(`${event}.p95`, "ms", "lower", configuration.timingIterations),
      contractMetric(`${event}.budget_fraction`, "ratio", "informational", configuration.timingIterations),
      contractMetric(`${event}.deadline_exceeds`, "count", "lower", configuration.timingIterations)
    ])
  });
  if (configuration.tail) probes.push(tailProbeContract(configuration.tail));
  if (configuration.databaseFixture) probes.push(databaseExecutionContract());
  if (configuration.storeLoad) {
    for (const kind of ["jsonl", "sqlite"] as const) probes.push(storeLoadProbeContract(kind, configuration.storeLoad));
  }
  return {
    version: SYSTEM_MEASURE_CONTRACT_VERSION, suiteId: SYSTEM_MEASURE_SUITE, interpretationDigest,
    configuration: { ...configuration }, probes
  };
}

export function systemMeasureContractDigest(contract: SystemMeasureContract): string {
  return sha256(contract);
}

/** Binding to observations, metadata and lineage; an embedded comparison is never authoritative. */
export function systemMeasureReportDigest(report: SystemMeasureReport): string {
  const { comparison: ignoredComparison, admission: ignoredAdmission, lineage, ...observations } = report;
  void ignoredComparison;
  void ignoredAdmission;
  const { reportDigest: ignoredDigest, ...identity } = lineage ?? {};
  void ignoredDigest;
  return sha256({ observations, identity });
}

export function attachSystemMeasureLineage(report: SystemMeasureReport, input: Omit<SystemMeasureLineage, "schemaVersion" | "reportDigest" | "contractDigest">): SystemMeasureReport {
  const result: SystemMeasureReport = {
    ...report,
    lineage: {
      ...input, schemaVersion: SYSTEM_MEASURE_LINEAGE_VERSION,
      contractDigest: input.contract ? systemMeasureContractDigest(input.contract) : null, reportDigest: ""
    }
  };
  result.lineage!.reportDigest = systemMeasureReportDigest(result);
  return result;
}
