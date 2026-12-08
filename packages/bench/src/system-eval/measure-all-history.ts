import { hashMeasurementFiles, measurementIdentityDigestV2, compareMeasurementKeysV2, type MeasurementInputIdentity } from "../measurement-identity.js";
import {
  SYSTEM_EVAL_FRONTEND_PROFILES, SYSTEM_EVAL_SOURCE_CONTRACTS, SYSTEM_EVAL_STANDARD_LATENCY_SCENARIOS,
  type SystemEvalAdmission, type SystemEvalEvidenceSource, type SystemEvalFrontendCohort, type SystemEvalTruthSource
} from "./admission.js";
import { captureAttributionWorkloadDigest, ATTRIBUTION_LIVE_SOURCE_CONTRACTS } from "./attribution-bridge.js";
import { isMeasurementDigest, type MeasurementInterpretationContext } from "./history-contract.js";
import { REQUIRED_WEB_ROUTES, WEB_FIRST_LOAD_ROUTE } from "./perf/web-build-evidence.js";
import { captureTokenizerInterpretation } from "./tokenizer-interpretation.js";
import { SYSTEM_EVAL_MEANING_FILES } from "./measurement-meaning.js";

/** Fixed harness/corpus inputs, deliberately excluding the candidate runtime implementation. */
export const MEASURE_ALL_HISTORY_FILES: readonly string[] = Object.freeze([
  ...SYSTEM_EVAL_MEANING_FILES,
  "packages/bench/src/arm-contrast-contract.ts",
  "packages/bench/src/corpus.ts",
  "packages/bench/src/corpus-quality.ts",
  "packages/bench/src/diagnostic-coverage.ts",
  "packages/bench/src/runner.ts",
  "packages/bench/src/known-gap.ts",
  "packages/bench/src/types.ts",
  "packages/bench/src/l1.ts",
  "packages/bench/src/scorers",
  "packages/bench/src/system-eval/measurements-map.ts",
  "packages/bench/src/system-eval/perf/collectors/quality.ts",
  "packages/bench/src/system-eval/perf/collectors/l0-corpus.ts",
  "packages/bench/corpus/public",
  "packages/bench/corpus/perf/l1-rich-replay-v1/fixture.json"
]);

const SOURCE_IMPLEMENTATION_FILES: Readonly<Record<SystemEvalTruthSource, readonly string[]>> = Object.freeze({
  l2: [
    "packages/bench/src/l2/stats.ts", "packages/bench/src/l2/report.ts",
    "packages/bench/src/l2/types.ts", "packages/bench/src/l2/coverage.ts",
    "packages/bench/src/l2/cache-attribution.ts"
  ],
  coldStart: ["apps/cli/scripts/bench-cold-start.mjs"],
  hookLatency: ["apps/cli/scripts/bench-hook-latency.mjs"],
  benchLatency: ["apps/cli/src/bench/latency.ts", "apps/cli/src/handlers/bench.ts"],
  frontend: ["packages/bench/src/frontend"],
  webBudget: [
    "apps/web/scripts/check-build-budgets.mjs", "apps/web/scripts/build-provenance.mjs",
    "packages/bench/src/system-eval/perf/web-build-evidence.ts"
  ]
});

export interface MeasureAllHistorySafety {
  /** Includes executing-root and candidate identity checks, after the last observation. */
  stable: boolean;
  identityReasons: Partial<Record<SystemEvalEvidenceSource, readonly string[]>>;
  admission?: SystemEvalAdmission;
  frontendCohort?: SystemEvalFrontendCohort;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function positiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0;
}

function sourceCohort(
  source: SystemEvalTruthSource,
  body: Record<string, unknown>,
  safety: MeasureAllHistorySafety
): Record<string, unknown> | null {
  if (source === "coldStart" || source === "hookLatency") {
    // Historical summaries did not record warmup/configuration. A current
    // envelope cannot manufacture those missing facts from today's defaults.
    const config = record(body.measurementConfig);
    if (!config || !positiveInteger(config.iterations) || !Number.isInteger(config.warmup) ||
      (config.warmup as number) < 0 || !nonempty(config.fixture) || !nonempty(config.percentile)) return null;
    return {
      config, scenario: body.scenario,
      // Native cold reports print an absolute checkout path. Admission already
      // checks the built launcher suffix; location is not estimator meaning.
      entry: source === "coldStart" ? "apps/cli/dist/hub-launcher.mjs" : body.entry,
      ...(source === "hookLatency" ? { entryMode: record(body.freshness)?.expectedMode } : {})
    };
  }
  if (source === "frontend") {
    const cohort = safety.frontendCohort;
    const frontend = record(body.frontend) ?? body;
    const evidence = record(frontend.evidence);
    if (!cohort?.routes.length || !cohort.probes.length || !positiveInteger(evidence?.reps)) return null;
    return {
      // These are discovered from source independently of the supplied report.
      scope: cohort.scope,
      routes: [...cohort.routes].sort((a, b) => compareMeasurementKeysV2(a.id, b.id)),
      probes: cohort.probes.map((probe) => ({ ...probe, routeIds: [...probe.routeIds].sort() })).sort((a, b) => compareMeasurementKeysV2(a.id, b.id)),
      browser: "chromium", profiles: SYSTEM_EVAL_FRONTEND_PROFILES,
      cacheModes: ["cold", "warm"], reps: evidence.reps,
      server: record(evidence.server)
    };
  }
  if (source === "webBudget") {
    const evidence = record(body.evidence);
    if (!isMeasurementDigest(evidence?.measurementHarnessIdentity)) return null;
    return {
      route: WEB_FIRST_LOAD_ROUTE, requiredRoutes: REQUIRED_WEB_ROUTES,
      measurementHarnessIdentity: evidence.measurementHarnessIdentity,
      estimator: "uncompressed-unique-javascript-asset-bytes-div-1024.v1"
    };
  }
  if (source === "benchLatency") {
    const config = record(body.measurementConfig);
    // A workspace id names a mutable store; it is not its content identity.
    // Current legacy reports lack this field and remain an explicit unknown.
    if (config?.version !== "serai.standard-latency-inputs.v1" || config.runtimeMode !== "demo" ||
      !isMeasurementDigest(config.datasetDigest) || !isMeasurementDigest(config.tuningDigest) ||
      config.warmupPasses !== 1 || !positiveInteger(body.reps) ||
      ![body.workspaceId, body.projectId, body.actorId, body.surface].every(nonempty)) return null;
    return {
      config: { version: config.version, runtimeMode: config.runtimeMode, datasetDigest: config.datasetDigest, warmupPasses: config.warmupPasses },
      reps: body.reps, scenarios: SYSTEM_EVAL_STANDARD_LATENCY_SCENARIOS,
      scope: { workspaceId: body.workspaceId, projectId: body.projectId, actorId: body.actorId, surface: body.surface }
    };
  }
  const profile = record(body.evidenceProfile);
  const coverage = record(body.coverage);
  if (!isMeasurementDigest(body.batteryDigest) || !nonempty(body.batteryVersion) ||
    !nonempty(body.statsVersion) || !nonempty(body.adapter) || !positiveInteger(body.reps) ||
    !Number.isInteger(body.seed) || !Array.isArray(body.arms) || !profile || !coverage) return null;
  return {
    batteryVersion: body.batteryVersion, batteryDigest: body.batteryDigest,
    statsVersion: body.statsVersion, adapter: body.adapter, reps: body.reps, seed: body.seed,
    arms: [...body.arms].sort(), contextDeliveryModel: body.contextDeliveryModel,
    coverage, protocol: profile.protocol,
    measuredSetup: record(record(body.liftCertification)?.config)?.measuredSetup ?? null
  };
}

/** Build history meaning only after current identity and native source admission are known. */
export function captureMeasureAllHistoryContext(
  root: string,
  quality: {
    invariants: Readonly<Record<string, string>>;
    coverage?: Readonly<Record<string, number>>;
    collectors?: Readonly<Record<string, { enabled: boolean; status: string; provenance?: string }>>;
  },
  identity: MeasurementInputIdentity,
  reports: Partial<Record<SystemEvalTruthSource, unknown>>,
  safety: MeasureAllHistorySafety
): MeasurementInterpretationContext {
  const sourceContracts: Record<string, string> = {
    micro: SYSTEM_EVAL_SOURCE_CONTRACTS.micro,
    latency: SYSTEM_EVAL_SOURCE_CONTRACTS.latency,
    quality: SYSTEM_EVAL_SOURCE_CONTRACTS.quality,
    ...Object.fromEntries(Object.entries(ATTRIBUTION_LIVE_SOURCE_CONTRACTS).map(([key, meaning]) => [`attribution.${key}`, meaning]))
  };
  const cohorts: Partial<Record<SystemEvalTruthSource, Record<string, unknown>>> = {};
  let sourcesResolved = true;
  for (const [source, report] of Object.entries(reports) as Array<[SystemEvalTruthSource, unknown]>) {
    if (report === undefined) continue;
    const body = record(report);
    const obligation = safety.admission?.obligations.find((item) => item.source === source);
    const admitted = body && obligation?.status === "satisfied" && !(safety.identityReasons[source]?.length);
    const cohort = admitted ? sourceCohort(source, body, safety) : null;
    const implementation = cohort ? hashMeasurementFiles(root, SOURCE_IMPLEMENTATION_FILES[source]) : null;
    if (!cohort || !implementation?.digest) {
      sourcesResolved = false;
      sourceContracts[source] = `unresolved:${SYSTEM_EVAL_SOURCE_CONTRACTS[source]}`;
      continue;
    }
    sourceContracts[source] = SYSTEM_EVAL_SOURCE_CONTRACTS[source];
    sourceContracts[`${source}.implementation`] = implementation.digest;
    cohorts[source] = cohort;
  }
  const localObligationsKnown = ["micro", "quality"].every((source) => {
    const obligation = safety.admission?.obligations.find((item) => item.source === source);
    return !obligation || obligation.status === "satisfied";
  });
  const collectorsKnown = Object.values(quality.collectors ?? {}).every((collector) => collector.enabled && collector.status === "ok");
  const localIdentityKnown = safety.stable && identity.profileId === "system-eval" && identity.errors.length === 0 && localObligationsKnown && collectorsKnown;
  // Keep observed recipe metadata even when execution was unstable. Missing
  // candidate identity remains UNKNOWN instead of inventing an estimator change
  // merely by dropping the implementation labels from an otherwise known recipe.
  const harness = identity.errors.length === 0 ? hashMeasurementFiles(root, MEASURE_ALL_HISTORY_FILES) : null;
  const attribution = harness?.digest ? captureAttributionWorkloadDigest(root) : null;
  if (harness?.digest) sourceContracts["quality-and-micro.implementation"] = harness.digest;
  if (attribution?.digest) sourceContracts["attribution.implementation-and-fixture"] = attribution.digest;
  const resolved = localIdentityKnown && sourcesResolved;
  return {
    workloadDigest: resolved && harness?.digest && attribution?.digest && isMeasurementDigest(identity.dependencyDigest) && isMeasurementDigest(quality.invariants["l0.public_corpus.digest"])
      ? measurementIdentityDigestV2({
          recipe: "serai.measure-all-workload.v2", harness: harness.digest,
          attribution: attribution.digest, qualityInvariants: quality.invariants,
          dependencyDigest: identity.dependencyDigest, tokenizer: captureTokenizerInterpretation(),
          qualityCoverage: quality.coverage ?? null,
          collectorSources: Object.fromEntries(Object.entries(quality.collectors ?? {}).map(([name, collector]) => [name, {
            enabled: collector.enabled, status: collector.status, provenance: collector.provenance ?? null
          }])), cohorts
        })
      : null,
    environmentDigest: identity.environmentDigest,
    codeIdentityDigest: resolved ? measurementIdentityDigestV2({
      inputs: identity,
      // Candidate tuning/code versions are identified, but may change across a
      // comparable experiment; they must not be mistaken for a new estimator.
      l2TuningVersions: record(reports.l2)?.tuningVersions ?? null,
      benchLatencyTuningDigest: record(record(reports.benchLatency)?.measurementConfig)?.tuningDigest ?? null
    }) : null,
    sourceContracts
  };
}
