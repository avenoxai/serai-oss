import { execFileSync } from "node:child_process";
import { realpathSync, appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  SYSTEM_EVAL_SOURCE_CONTRACTS, SYSTEM_EVAL_FRONTEND_SCOPE,
  type SystemEvalAdmission, type SystemEvalFrontendCohort, type SystemEvalTruthSource
} from "../../src/system-eval/admission.js";
import { runAttribution } from "../../src/system-eval/attribution.js";
import { compareSystemEvalInterpretations, createSystemEvalInterpretation } from "../../src/system-eval/history-contract.js";
import { captureMeasureAllHistoryContext, type MeasureAllHistorySafety } from "../../src/system-eval/measure-all-history.js";
import { runMeasureAll, type MeasureAllOptions } from "../../src/system-eval/measure-all.js";
import type { collectPerfEvidence } from "../../src/system-eval/perf/collectors/index.js";
import {
  benchLatencyReport, coldStartReport, hookLatencyReport,
  EVIDENCE_TEST_IDENTITY, EVIDENCE_TEST_NOW
} from "./admission-fixtures.js";

// Happy-path roots must be ordinary paths: macOS may spell tmpdir through a symlink.
const roots: string[] = [];
const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const quality = {
  invariants: { "l0.public_corpus.digest": "a".repeat(64) },
  coverage: { traces: 10, retrieval_rank: 5, skill_hints: 5 },
  collectors: { quality: { enabled: true, status: "ok" as const, provenance: "measured" as const } }
};
const measurement = { token_micro_mean: 2670.4, token_micro_median: 2822.5, token_micro_survived: true };

function fixtureRoot(): string {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "serai-measure-all-history-"));
  roots.push(directory);
  for (const source of [
    "packages/core/src/tokenizer.ts",
    "packages/bench/src", "packages/bench/corpus/public", "packages/bench/corpus/perf/l1-rich-replay-v1",
    "apps/cli/scripts/bench-cold-start.mjs", "apps/cli/scripts/bench-hook-latency.mjs",
    "apps/cli/src/bench/latency.ts", "apps/cli/src/handlers/bench.ts",
    "apps/web/scripts/check-build-budgets.mjs", "apps/web/scripts/build-provenance.mjs"
  ]) {
    mkdirSync(dirname(join(directory, source)), { recursive: true });
    cpSync(join(repository, source), join(directory, source), { recursive: true });
  }
  return directory;
}

function safetyFor(source?: SystemEvalTruthSource, status: "satisfied" | "invalid" | "failed" = "satisfied"): MeasureAllHistorySafety {
  const admission: SystemEvalAdmission = {
    schemaVersion: "serai.system-eval-admission.v1", rewardVersion: "system-eval.v1",
    complete: false, unmetObligations: [], limits: [],
    obligations: source ? [{
      id: `source:${source}`, source, required: true, meaningVersion: SYSTEM_EVAL_SOURCE_CONTRACTS[source],
      keys: [], status, reasons: status === "satisfied" ? [] : ["Unmet native obligation"]
    }] : []
  };
  return { stable: true, identityReasons: {}, admission };
}

function perfFixture(): ReturnType<typeof collectPerfEvidence> {
  return {
    metrics: {
      "context.compile.ms_estimate": 12,
      "local_io.frame_cache.ms_estimate": 3,
      "local_io.outbox.ms_estimate": 2,
      "local_io.refresh_structure.ms_estimate": 4
    },
    metricProvenance: {}, collectors: quality.collectors, artifactPaths: [],
    quality: {
      floors: { l0_composite: 1, token_micro_survived: true, l1_never_used_rate: 0.1, l1_hint_hit_rate: 0.8, l1_bad_hint_rate: 0 },
      signals: {}, invariants: quality.invariants, coverage: quality.coverage
    }
  };
}

function options(root: string, values: Partial<MeasureAllOptions> = {}): MeasureAllOptions {
  return { root, latency: true, live: false, pretty: false, noPersist: true, stamp: EVIDENCE_TEST_NOW, ...values };
}

function deps() {
  return {
    token: () => ({ meanTokens: 2670.4, medianTokens: 2822.5, allSurvived: true }),
    latency: () => ({ p50Ms: 28 }), perf: perfFixture,
    captureIdentity: () => structuredClone(EVIDENCE_TEST_IDENTITY),
    git: () => ({ ...EVIDENCE_TEST_IDENTITY.git, dirty: false }),
    executionRootMatches: () => true,
    now: () => new Date(EVIDENCE_TEST_NOW)
  };
}

afterEach(() => {
  for (const directory of roots.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("measure-all history meaning", () => {
  it.each([
    ["score.ts", "spec.rho * weightedProgress", "2 * spec.rho * weightedProgress"],
    ["spec.ts", "export const SYSTEM_EVAL_SPEC", "// Changed reward construction.\nexport const SYSTEM_EVAL_SPEC"],
    ["measurements-map.ts", "deltaSuccessPp", "deltaSuccessPpChanged"]
  ])("breaks scorer meaning when %s changes, even with a new candidate identity", (file, beforeText, afterText) => {
    const directory = fixtureRoot();
    const before = captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, {}, safetyFor());
    const scorerPath = join(directory, "packages/bench/src/system-eval", file);
    const source = readFileSync(scorerPath, "utf8");
    expect(source).toContain(beforeText);
    writeFileSync(scorerPath, source.replace(beforeText, afterText));
    const after = captureMeasureAllHistoryContext(directory, quality, {
      ...EVIDENCE_TEST_IDENTITY, sourceDigest: "b".repeat(64)
    }, {}, safetyFor());
    expect(compareSystemEvalInterpretations(createSystemEvalInterpretation(measurement, before), createSystemEvalInterpretation(measurement, after)))
      .toMatchObject({ status: "BREAK", reasons: expect.arrayContaining(["WORKLOAD_CHANGED", "SOURCE_CONTRACTS_CHANGED"]) });
  });

  it("permits a candidate implementation change but breaks on a changed measured estimator", () => {
    const directory = fixtureRoot();
    const initial = captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, {}, safetyFor());
    expect(initial.workloadDigest).toMatch(/^[a-f0-9]{64}$/);
    const candidate = join(directory, "packages/core/src/context/frame.ts");
    mkdirSync(dirname(candidate), { recursive: true });
    writeFileSync(candidate, "// Candidate frame implementation changes independently of measurement meaning.\n");
    const changedCode = { ...EVIDENCE_TEST_IDENTITY, sourceDigest: "b".repeat(64) };
    const sameMeaning = captureMeasureAllHistoryContext(directory, quality, changedCode, {}, safetyFor());
    expect(sameMeaning.workloadDigest).toBe(initial.workloadDigest);
    expect(sameMeaning.codeIdentityDigest).not.toBe(initial.codeIdentityDigest);
    expect(compareSystemEvalInterpretations(createSystemEvalInterpretation(measurement, initial), createSystemEvalInterpretation(measurement, sameMeaning)).status).toBe("COMPARABLE");
    appendFileSync(join(directory, "packages/bench/src/micro/token.ts"), "\n// A changed estimator requires a meaning review.\n");
    const changedEstimator = captureMeasureAllHistoryContext(directory, quality, changedCode, {}, safetyFor());
    expect(compareSystemEvalInterpretations(createSystemEvalInterpretation(measurement, initial), createSystemEvalInterpretation(measurement, changedEstimator))).toMatchObject({
      status: "BREAK", reasons: expect.arrayContaining(["WORKLOAD_CHANGED", "SOURCE_CONTRACTS_CHANGED"])
    });
  });

  it("breaks history when the extracted L2 cache qualifier changes", () => {
    const directory = fixtureRoot();
    const report = {
      batteryVersion: "test-battery.v1", batteryDigest: "d".repeat(64),
      statsVersion: "test-stats.v1", adapter: "test", reps: 2, seed: 0,
      arms: ["hub-off", "hub-incumbent"], evidenceProfile: { protocol: "test-protocol.v1" },
      coverage: { planned: 2 }
    };
    const before = captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, { l2: report }, safetyFor("l2"));
    expect(before.workloadDigest).toMatch(/^[a-f0-9]{64}$/);
    appendFileSync(join(directory, "packages/bench/src/l2/cache-attribution.ts"), "\n// Changed cache attribution qualifier.\n");
    const after = captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, { l2: report }, safetyFor("l2"));
    const beforeImplementation = before.sourceContracts?.["l2.implementation"];
    const afterImplementation = after.sourceContracts?.["l2.implementation"];
    expect(beforeImplementation).toMatch(/^[a-f0-9]{64}$/);
    expect(afterImplementation).toMatch(/^[a-f0-9]{64}$/);
    expect(afterImplementation).not.toBe(beforeImplementation);
    expect(compareSystemEvalInterpretations(createSystemEvalInterpretation(measurement, before), createSystemEvalInterpretation(measurement, after))).toMatchObject({
      status: "BREAK", reasons: expect.arrayContaining(["SOURCE_CONTRACTS_CHANGED"])
    });
  });

  it("does not guess missing corpus or recipe identity", () => {
    const directory = fixtureRoot();
    expect(captureMeasureAllHistoryContext(directory, { ...quality, invariants: {} }, EVIDENCE_TEST_IDENTITY, {}, safetyFor()).workloadDigest).toBeNull();
    unlinkSync(join(directory, "packages/bench/corpus/perf/l1-rich-replay-v1/fixture.json"));
    expect(captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, {}, safetyFor()).workloadDigest).toBeNull();
  });

  it.each(["invalid", "failed"] as const)("keeps %s supplied evidence out of both workload and candidate identity", (status) => {
    const context = captureMeasureAllHistoryContext(fixtureRoot(), quality, EVIDENCE_TEST_IDENTITY, { coldStart: coldStartReport() }, safetyFor("coldStart", status));
    expect(context.workloadDigest).toBeNull();
    expect(context.codeIdentityDigest).toBeNull();
    expect(compareSystemEvalInterpretations(createSystemEvalInterpretation(measurement, context), createSystemEvalInterpretation(measurement, context)).status).toBe("UNKNOWN");
  });

  it("cannot turn a legacy-unbound report into a known context by retaining its meaning label", () => {
    const context = captureMeasureAllHistoryContext(fixtureRoot(), quality, EVIDENCE_TEST_IDENTITY, {
      coldStart: { warm: { p50: 1 }, measurementEvidence: { meaningVersion: SYSTEM_EVAL_SOURCE_CONTRACTS.coldStart } }
    }, { ...safetyFor("coldStart"), identityReasons: { coldStart: ["No bound producer evidence"] } });
    expect(context).toMatchObject({ workloadDigest: null, codeIdentityDigest: null });
  });

  it.each(["coldStart", "hookLatency"] as const)("captures %s sampling configuration, independent of its measured durations", (source) => {
    const directory = fixtureRoot();
    const report = source === "coldStart" ? coldStartReport() : hookLatencyReport();
    const first = captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, { [source]: report }, safetyFor(source));
    const changedTiming = { ...report, warm: { ...(report.warm as object), p50: 12345 } };
    const timingContext = captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, { [source]: changedTiming }, safetyFor(source));
    expect(first.workloadDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(timingContext.workloadDigest).toBe(first.workloadDigest);
    const changedConfig = { ...report, measurementConfig: { ...(report.measurementConfig as object), warmup: 99 } };
    const configContext = captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, { [source]: changedConfig }, safetyFor(source));
    expect(configContext.workloadDigest).not.toBe(first.workloadDigest);
    const missingConfig = { ...report, measurementConfig: undefined };
    expect(captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, { [source]: missingConfig }, safetyFor(source))).toMatchObject({ workloadDigest: null, codeIdentityDigest: null });
  });

  it("requires bound standard-latency dataset identity, while allowing candidate tuning to change", () => {
    const directory = fixtureRoot();
    const report = benchLatencyReport({ ...SYSTEM_EVAL_FRONTEND_SCOPE, surface: "codex" });
    const first = captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, { benchLatency: report }, safetyFor("benchLatency"));
    expect(first.workloadDigest).toMatch(/^[a-f0-9]{64}$/);
    const tuned = { ...report, measurementConfig: { ...(report.measurementConfig as object), tuningDigest: "c".repeat(64) } };
    const tuning = captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, { benchLatency: tuned }, safetyFor("benchLatency"));
    expect(tuning.workloadDigest).toBe(first.workloadDigest);
    expect(tuning.codeIdentityDigest).not.toBe(first.codeIdentityDigest);
    const changedData = { ...report, measurementConfig: { ...(report.measurementConfig as object), datasetDigest: "d".repeat(64) } };
    expect(captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, { benchLatency: changedData }, safetyFor("benchLatency")).workloadDigest).not.toBe(first.workloadDigest);
    const legacy = { ...report, measurementConfig: undefined };
    expect(captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, { benchLatency: legacy }, safetyFor("benchLatency"))).toMatchObject({ workloadDigest: null, codeIdentityDigest: null });
    const unscoped = { ...report, workspaceId: undefined, projectId: undefined, actorId: undefined, surface: undefined };
    expect(captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, { benchLatency: unscoped }, safetyFor("benchLatency"))).toMatchObject({ workloadDigest: null, codeIdentityDigest: null });
  });

  it("normalizes cold-launcher checkout paths while retaining entrypoint meaning", () => {
    const directory = fixtureRoot();
    const first = captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, { coldStart: coldStartReport() }, safetyFor("coldStart"));
    const moved = coldStartReport({ entry: "/another-checkout/apps/cli/dist/hub-launcher.mjs" });
    expect(captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, { coldStart: moved }, safetyFor("coldStart")).workloadDigest).toBe(first.workloadDigest);
  });

  it("makes dependency and configured tokenizer estimator changes explicit history breaks", () => {
    const directory = fixtureRoot();
    const before = captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, {}, safetyFor());
    const dependencies = captureMeasureAllHistoryContext(directory, quality, { ...EVIDENCE_TEST_IDENTITY, dependencyDigest: "f".repeat(64) }, {}, safetyFor());
    expect(dependencies.workloadDigest).not.toBe(before.workloadDigest);
    const previousFlag = process.env.SERAI_TOKENIZER_FAST_ESTIMATE;
    try {
      process.env.SERAI_TOKENIZER_FAST_ESTIMATE = previousFlag === "1" ? "0" : "1";
      const mode = captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, {}, safetyFor());
      expect(mode.workloadDigest).not.toBe(before.workloadDigest);
      expect(compareSystemEvalInterpretations(createSystemEvalInterpretation(measurement, before), createSystemEvalInterpretation(measurement, mode)).status).toBe("BREAK");
    } finally {
      if (previousFlag === undefined) delete process.env.SERAI_TOKENIZER_FAST_ESTIMATE;
      else process.env.SERAI_TOKENIZER_FAST_ESTIMATE = previousFlag;
    }
    appendFileSync(join(directory, "packages/core/src/tokenizer.ts"), "\n// The token estimator changed.\n");
    expect(captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, {}, safetyFor()).workloadDigest).not.toBe(before.workloadDigest);
  });

  it("uses independent frontend route, profile, scope and repetition meaning without hashing observed scores", () => {
    const directory = fixtureRoot();
    const cohort: SystemEvalFrontendCohort = {
      scope: SYSTEM_EVAL_FRONTEND_SCOPE,
      routes: [{ id: "app", path: "/app", sourceFile: "apps/web/app/page.tsx", origin: "hub", authState: "authenticated" }],
      probes: [{ id: "api", path: "/api/health", source: "core-api", routeIds: ["app"] }]
    };
    const safety = { ...safetyFor("frontend"), frontendCohort: cohort };
    const report = { frontend: { evidence: { reps: 2, server: { webMode: "build", startedByBenchmark: true } }, metricSummaries: [{ p50: 100 }] } };
    const first = captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, { frontend: report }, safety);
    const changedTiming = { frontend: { ...report.frontend, metricSummaries: [{ p50: 1 }] } };
    expect(captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, { frontend: changedTiming }, safety).workloadDigest).toBe(first.workloadDigest);
    const changedCohort = { ...cohort, scope: { ...cohort.scope, workspaceId: "another-workspace" } };
    expect(captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, { frontend: report }, { ...safety, frontendCohort: changedCohort }).workloadDigest).not.toBe(first.workloadDigest);
    expect(captureMeasureAllHistoryContext(directory, quality, EVIDENCE_TEST_IDENTITY, { frontend: report }, safetyFor("frontend"))).toMatchObject({ workloadDigest: null, codeIdentityDigest: null });
  });

  it("keeps frontend workload arrays deterministic across actual Node locales", () => {
    const directory = fixtureRoot();
    const ids = ["ä", "z", "Z", "a"];
    const cohort: SystemEvalFrontendCohort = {
      scope: SYSTEM_EVAL_FRONTEND_SCOPE,
      routes: ids.map(id => ({ id, path: `/app/${id}`, sourceFile: "apps/web/app/page.tsx", origin: "hub", authState: "authenticated" })),
      probes: ids.map(id => ({ id, path: `/api/${id}`, source: "core-api", routeIds: [...ids] }))
    };
    const safety = { ...safetyFor("frontend"), frontendCohort: cohort };
    const reports = { frontend: { frontend: { evidence: { reps: 2, server: { webMode: "build", startedByBenchmark: true } } } } };
    const script = `import {captureMeasureAllHistoryContext} from './src/system-eval/measure-all-history.ts'; console.log(JSON.stringify([Intl.DateTimeFormat().resolvedOptions().locale,captureMeasureAllHistoryContext(${JSON.stringify(directory)},${JSON.stringify(quality)},${JSON.stringify(EVIDENCE_TEST_IDENTITY)},${JSON.stringify(reports)},${JSON.stringify(safety)})]));`;
    const outputs = ["en_US.UTF-8", "sv_SE.UTF-8", "tr_TR.UTF-8"].map(locale => JSON.parse(execFileSync(process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, LANG: locale, LC_ALL: locale } })));
    expect(new Set(outputs.map(row => row[0])).size).toBe(3);
    expect(outputs[0][1].workloadDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(new Set(outputs.map(row => JSON.stringify(row[1]))).size).toBe(1);
  });

  it("does not allow disabled or failed collectors to borrow a measured series identity", () => {
    const context = captureMeasureAllHistoryContext(fixtureRoot(), {
      ...quality, collectors: { quality: { enabled: false, status: "disabled", provenance: "measured" } }
    }, EVIDENCE_TEST_IDENTITY, {}, safetyFor());
    expect(context).toMatchObject({ workloadDigest: null, codeIdentityDigest: null });
  });
});

describe("measure-all attribution observation boundary", () => {
  it("uses the exact cold/hook reports already read for scoring, including a shared input filename", () => {
    const directory = fixtureRoot();
    let reads = 0;
    let attributedTotals: Record<string, number> = {};
    const reports = [coldStartReport(), hookLatencyReport()];
    const out = runMeasureAll(options(directory, { coldStartPath: "shared.json", hookLatencyPath: "shared.json" }), {
      ...deps(),
      readJson: () => {
        const report = reports[reads++];
        if (!report) throw new Error("Mutable source was read again after admission");
        return report;
      },
      attribution: (input) => {
        attributedTotals = Object.fromEntries(input.paths.map((path) => [path.path, path.stages.reduce((sum, stage) => sum + stage.ms, 0)]));
        return runAttribution(input);
      }
    });
    expect(reads).toBe(2);
    expect(out.measurement.cli_cold_start_p50).toBe(1183);
    expect(out.measurement.cli_hook_warm_p50).toBe(239);
    expect(attributedTotals["session-start"]).toBeCloseTo(1183);
    expect(attributedTotals["hook-warm"]).toBeCloseTo(239);
    expect(out.attribution?.sources).toMatchObject({ coldStart: true, hookLatency: true });
  });

  it("finalizes identity after attribution-only latency and before persisting any history", () => {
    const directory = fixtureRoot();
    runMeasureAll(options(directory, { latency: false, noPersist: false }), deps());
    let inputsChanged = false;
    const events: string[] = [];
    const out = runMeasureAll(options(directory, { latency: false, noPersist: false, stamp: "2026-07-07T01:00:00.000Z" }), {
      ...deps(),
      captureIdentity: () => {
        events.push(inputsChanged ? "capture-after" : "capture-before");
        return { ...structuredClone(EVIDENCE_TEST_IDENTITY), sourceDigest: inputsChanged ? "e".repeat(64) : EVIDENCE_TEST_IDENTITY.sourceDigest };
      },
      latency: () => { events.push("latency"); inputsChanged = true; return { p50Ms: 1 }; },
      attribution: (input) => {
        events.push("persist");
        expect(input.interpretation?.workloadDigest).toBeNull();
        expect(input.interpretation?.codeIdentityDigest).toBeNull();
        return runAttribution(input);
      }
    });
    expect(events).toEqual(["capture-before", "latency", "capture-after", "persist"]);
    expect(out.interpretation.context.codeIdentityDigest).toBeNull();
    expect(out.attribution?.comparison).toMatchObject({ comparability: { status: "UNKNOWN" }, totalMsDelta: null });
    const persisted = JSON.parse(readFileSync(out.attribution!.historyPath!, "utf8"));
    expect(persisted.interpretation.context).toMatchObject({ codeIdentityDigest: null, workloadDigest: null });
  });
});
