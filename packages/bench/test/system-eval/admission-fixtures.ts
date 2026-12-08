import {
  SYSTEM_EVAL_COLD_START_CONFIG, SYSTEM_EVAL_HOOK_LATENCY_CONFIG,
  SYSTEM_EVAL_FRONTEND_SCOPE, SYSTEM_EVAL_STANDARD_LATENCY_SCENARIOS, type SystemEvalTruthSource
} from "../../src/system-eval/admission.js";
import { bindSystemEvalEvidence } from "../../src/system-eval/evidence-envelope.js";
import type { MeasurementInputIdentity } from "../../src/measurement-identity.js";

export const EVIDENCE_TEST_HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
export const EVIDENCE_TEST_NOW = "2026-07-07T00:00:00.000Z";
export const EVIDENCE_TEST_IDENTITY: MeasurementInputIdentity = {
  schemaVersion: "serai.measurement-inputs.v2",
  profileId: "system-eval",
  git: { head: EVIDENCE_TEST_HEAD, dirty: false },
  sourceDigest: "1".repeat(64), buildDigest: "2".repeat(64), dependencyDigest: "3".repeat(64),
  environmentDigest: "4".repeat(64), fileCount: 10, errors: []
};
export const EVIDENCE_TEST_FRONTEND_BUILD = {
  schemaVersion: "serai.frontend-build-inputs.v1" as const,
  digest: "5".repeat(64), errors: [] as string[]
};

/** Only fixture construction binds reports. The reader never repairs an imported artifact. */
export function bindTestEvidence(source: SystemEvalTruthSource, report: Record<string, unknown>): Record<string, unknown> {
  return bindSystemEvalEvidence(report, {
    source, before: EVIDENCE_TEST_IDENTITY, after: EVIDENCE_TEST_IDENTITY, capturedAt: EVIDENCE_TEST_NOW
  });
}

export function coldStartReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return bindTestEvidence("coldStart", {
    scenario: "cli.session-start", codeVersion: EVIDENCE_TEST_HEAD, generatedAt: EVIDENCE_TEST_NOW,
    measurementConfig: { ...SYSTEM_EVAL_COLD_START_CONFIG },
    cold: { ok: true, ms: 1500 },
    warm: { n: 12, min: 1000, p50: 1183, p90: 1300, p95: 1400, max: 1500, mean: 1200 },
    stdoutBytes: 1000, error: null, entry: "/fixture/apps/cli/dist/hub-launcher.mjs", ...overrides
  });
}

export function hookLatencyReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return bindTestEvidence("hookLatency", {
    scenario: "cli.hook-latency", codeVersion: EVIDENCE_TEST_HEAD, generatedAt: EVIDENCE_TEST_NOW,
    entry: "apps/cli/bin/dev-hook.mjs", zeroNetwork: true, error: null,
    measurementConfig: { ...SYSTEM_EVAL_HOOK_LATENCY_CONFIG },
    freshness: { expectedMode: "bundle", bundleFresh: true, distFresh: true },
    warm: { n: 40, min: 200, p50: 239, p90: 260, p99: 300, max: 310 },
    hotPath: { n: 300, p50: 2.64, p99: 3 }, ...overrides
  });
}

export function benchLatencyReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const reps = typeof overrides.reps === "number" && Number.isInteger(overrides.reps) && overrides.reps > 0 ? overrides.reps : 1;
  const runId = "latency-fixture";
  const scenarios = Array.from({ length: reps }, (_, rep) => SYSTEM_EVAL_STANDARD_LATENCY_SCENARIOS.map((name, index) => ({
    name, description: `Native standard scenario ${name}`, rep, status: "ok", traceId: `trace-${rep}-${index}`,
    spanCount: 2, totalMs: name === "context.bundle-frame" ? 40.9 : 1, telemetryOverheadMs: 0.01
  }))).flat();
  const spans = scenarios.flatMap((scenario, index) => [{
    spanId: `span-${index}`, unitKind: "benchmark", unitName: `bench-latency.${scenario.name}`,
    durationMs: scenario.totalMs, status: "ok",
    metadata: { suite: "standard", rep: scenario.rep, runId, scenario: scenario.name }
  }, {
    spanId: `overhead-${index}`, parentSpanId: `span-${index}`, unitKind: "telemetry", unitName: "latency.collector.overhead",
    durationMs: 0.01, status: "ok", metadata: { measured: "collector-bookkeeping" }
  }]);
  return bindTestEvidence("benchLatency", {
    codeVersion: EVIDENCE_TEST_HEAD, startedAt: EVIDENCE_TEST_NOW, runId, suite: "standard", reps,
    ...SYSTEM_EVAL_FRONTEND_SCOPE, surface: "codex",
    measurementConfig: {
      version: "serai.standard-latency-inputs.v1", runtimeMode: "demo", warmupPasses: 1,
      datasetDigest: "6".repeat(64), tuningDigest: "7".repeat(64)
    },
    scenarioCount: scenarios.length, spanCount: spans.length, failedScenarioCount: 0,
    scenarios,
    report: {
      sessionRef: runId, totalMs: scenarios.reduce((sum, scenario) => sum + scenario.totalMs, 0), spans,
      aggregates: [{ unitKind: "benchmark", unitName: "bench-latency.context.bundle-frame", count: reps, avgMs: 40.9 }]
    }, ...overrides
  });
}
