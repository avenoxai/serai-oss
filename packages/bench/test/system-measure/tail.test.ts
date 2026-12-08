import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { readOfflineSystemEvidence } from "../../src/system-eval/offline-source.js";
import { databaseExecutionSourceDigest, validateDatabaseExecutionObservation } from "../../src/system-measure/database.js";
import { DEFAULT_STORE_LOAD_CONFIGURATION } from "../../src/system-measure/load-fixture.js";
import { recomputeStoreLoadObservation } from "../../src/system-measure/load.js";
import { compareSystemMeasurements, readSystemMeasureReport } from "../../src/system-measure/report.js";
import { TAIL_SCENARIOS } from "../../src/system-measure/tail-fixture.js";
import { summarizeTail } from "../../src/system-measure/tail-statistics.js";
import {
  COLD_TAIL_PROBE_ID, compareColdTailMeasurements, DEFAULT_TAIL_CONFIGURATION, measureColdTail,
  tailProbeObservationIssues, validateTailConfiguration, type ColdTailEvidence, type TailConfiguration
} from "../../src/system-measure/tail.js";

import { fixtureProbe, report, root } from "./tail-fixtures.js";
const tiny: TailConfiguration = { ...DEFAULT_TAIL_CONFIGURATION, samples: 2, concurrency: 2, maxDurationMs: 90_000 };


describe("cold/tail collector contract", () => {
  it("replays raw fixture observations and leaves all timing metrics informational", () => {
    const probe = fixtureProbe();
    expect(tailProbeObservationIssues(probe, DEFAULT_TAIL_CONFIGURATION)).toContain("TAIL_FIXTURE_MISMATCH");
    expect(tailProbeObservationIssues(probe, (probe.evidence as unknown as ColdTailEvidence).configuration)).toEqual([]);
    expect(probe.metrics.every(row => row.direction === "informational")).toBe(true);
    const changed = fixtureProbe(512, true);
    expect(compareSystemMeasurements(report(probe), report(changed)).verdict).toBe("NO_REGRESSION");
    expect(compareColdTailMeasurements(report(probe), report(changed)).verdict).toBe("REGRESSED");
  });

  it("requires enough complete independent waves, not the number of workers", () => {
    expect(DEFAULT_TAIL_CONFIGURATION.samples).toBe(256);
    const probe = fixtureProbe(20);
    const result = compareColdTailMeasurements(report(probe), report(probe));
    expect(result.verdict).toBe("INSUFFICIENT");
    expect(result.rows.every(row => row.before.samples === 20)).toBe(true);
  });

  it("refuses changed environment, workload, worker mode and hidden raw evidence edits", () => {
    const before = report(fixtureProbe());
    const environment = structuredClone(before);
    environment.environment.timingClass = "foreign";
    expect(compareColdTailMeasurements(before, environment)).toMatchObject({ verdict: "INCOMPARABLE", rows: [] });
    const workload = report(fixtureProbe(256));
    expect(compareColdTailMeasurements(before, workload)).toMatchObject({ verdict: "INCOMPARABLE", rows: [] });
    const mode = structuredClone(before);
    mode.probes.find(probe => probe.id === COLD_TAIL_PROBE_ID)!.evidence.entry = "source";
    expect(compareColdTailMeasurements(before, mode)).toMatchObject({ verdict: "INCOMPARABLE", rows: [] });
    const edited = structuredClone(before);
    const raw = edited.probes.find(probe => probe.id === COLD_TAIL_PROBE_ID)!.evidence as unknown as ColdTailEvidence;
    raw.scenarios[0]!.waves[0]!.children[0]!.wallMs = 1000;
    expect(compareColdTailMeasurements(before, edited)).toMatchObject({ verdict: "INCOMPARABLE", rows: [] });
  });

  it("refuses removed workers, overlapping waves, fabricated PASS and malformed metrics", () => {
    const original = fixtureProbe();
    const configuration = (original.evidence as unknown as ColdTailEvidence).configuration;
    const removed = structuredClone(original);
    (removed.evidence as unknown as ColdTailEvidence).scenarios[0]!.waves[0]!.children = [];
    expect(tailProbeObservationIssues(removed, configuration)).toContain("TAIL_OBSERVATION_SHAPE_INVALID");
    const overlap = structuredClone(original);
    (overlap.evidence as unknown as ColdTailEvidence).scenarios[1]!.waves[0]!.startOffsetMs = 0;
    (overlap.evidence as unknown as ColdTailEvidence).scenarios[1]!.waves[0]!.children[0]!.startOffsetMs = 0;
    expect(tailProbeObservationIssues(overlap, configuration)).toContain("TAIL_WAVES_OVERLAP");
    const censored = structuredClone(original);
    const child = (censored.evidence as unknown as ColdTailEvidence).scenarios[0]!.waves[0]!.children[0]!;
    child.outcome = "timeout"; child.result = null; child.exitCode = null;
    expect(tailProbeObservationIssues(censored, configuration)).toContain("TAIL_PROBE_STATUS_CONTRADICTION");
    const summary = structuredClone(original);
    summary.metrics[0]!.value = 0;
    expect(tailProbeObservationIssues(summary, configuration)).toContain("TAIL_OBSERVATION_VALUE_MISMATCH");
    const malformed = structuredClone(original);
    delete malformed.evidence.configuration;
    expect(tailProbeObservationIssues(malformed, configuration)).toContain("TAIL_OBSERVATION_SHAPE_INVALID");
  });

  it("rejects invalid, unbounded or silently added options", () => {
    expect(summarizeTail(Array<number>(DEFAULT_TAIL_CONFIGURATION.samples).fill(1)).sufficient).toBe(true);
    for (const [key, value] of [["samples", 0], ["samples", 2049], ["concurrency", 9], ["timeoutMs", 60_001],
      ["maxDurationMs", 600_001], ["maxDurationMs", Number.NaN], ["surprise", 1]] as const) {
      expect(() => validateTailConfiguration({ ...tiny, [key]: value })).toThrow();
    }
  });

  it("collects all three optional workloads together and admits the built CLI report as diagnostics only", async () => {
    mkdirSync(join(root, "reports"), { recursive: true });
    const directory = mkdtempSync(join(root, "reports/system-measure-tail-test-"));
    try {
      const configurationFile = join(directory, "configuration.json");
      const loadConfigurationFile = join(directory, "load.json");
      const storeLoad = { ...DEFAULT_STORE_LOAD_CONFIGURATION, seedReceipts: 4, writers: 1,
        operationsPerWriter: 2, readEvery: 1, ledgerCount: 2, payloadBytes: 8 };
      const output = join(directory, "report.json");
      writeFileSync(configurationFile, JSON.stringify(tiny));
      writeFileSync(loadConfigurationFile, JSON.stringify(storeLoad));
      // The default roster reports the disclosed source-held-out retrieval FAIL, so the observed
      // health is FAIL and the CLI exits 1; every collector under test must still PASS.
      const run = await promisify(execFile)(process.execPath, ["dist/system-measure/cli.js", "--tail", "--tail-config", configurationFile,
        "--database-fixture", "--store-load", "--store-load-config", loadConfigurationFile, "--output", output], {
        cwd: join(root, "packages/bench"), encoding: "utf8", timeout: 150_000, maxBuffer: 1024 * 1024,
        env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, LANG: "C", TZ: "UTC", SERAI_RUNTIME_MODE: "demo",
          ...(process.env.SERAI_TOKENIZER_FAST_ESTIMATE === "1" ? { SERAI_TOKENIZER_FAST_ESTIMATE: "1" } : {}) }
      }).then(({ stdout }) => ({ code: 0, stdout }), (error: { code?: unknown; stdout?: unknown }) => ({ code: error.code, stdout: String(error.stdout ?? "") }));
      const stdout = run.stdout;
      expect(run.code, stdout).toBe(1);
      expect(stdout).toContain("Evidence admission: ADMITTED");
      expect(stdout.split("\n").filter((line) => line.trim().startsWith("FAIL:")).map((line) => line.trim())).toEqual(["FAIL: retrieval.source-held-out"]);
      const captured = readSystemMeasureReport(JSON.parse(readFileSync(output, "utf8")));
      expect(captured.configuration).toMatchObject({ tail: tiny, databaseFixture: true, storeLoad });
      expect(captured.probes).toHaveLength(18);
      expect(captured.probes.filter(row => row.status !== "PASS").map(row => `${row.id}:${row.status}`)).toEqual(["retrieval.source-held-out:FAIL"]);
      const database = captured.probes.find(row => row.id === "database.execution")!;
      expect(database.status).toBe("PASS");
      expect(validateDatabaseExecutionObservation(database, { expectedDatabaseSourceDigest: databaseExecutionSourceDigest(root) })).toEqual([]);
      for (const kind of ["jsonl", "sqlite"] as const) {
        const load = captured.probes.find(row => row.id === `store.load.${kind}`)!;
        expect(load.status).toBe("PASS");
        expect(recomputeStoreLoadObservation(kind, storeLoad, load.evidence)).toEqual({ status: load.status, metrics: load.metrics });
      }
      const probe = captured.probes.find(row => row.id === COLD_TAIL_PROBE_ID)!;
      expect(probe.status).toBe("PASS");
      expect(tailProbeObservationIssues(probe, tiny)).toEqual([]);
      const evidence = probe.evidence as unknown as ColdTailEvidence;
      expect(evidence.entry).toBe("built");
      const children = evidence.scenarios.flatMap(scenario => scenario.waves.flatMap(wave => wave.children));
      expect(children).toHaveLength(tiny.samples * tiny.concurrency * TAIL_SCENARIOS.length);
      expect(new Set(children.map(child => child.result!.pid)).size).toBe(children.length);
      expect(children.every(child => child.result!.functionalOk && child.result!.outputBytes! > 0 && child.result!.maxRssBytes > 0)).toBe(true);
      expect(probe.metrics.filter(row => row.unit === "ms").every(row => row.samples === tiny.samples)).toBe(true);
      expect(compareColdTailMeasurements(captured, captured).verdict).toBe("INSUFFICIENT");
      const bridge = readOfflineSystemEvidence(root, output, new Date(captured.generatedAt));
      expect(bridge.admission.status, JSON.stringify(bridge.admission.issues)).toBe("ADMITTED");
      expect(bridge.readError).toBeNull();
      expect(bridge.probes.find(row => row.id === COLD_TAIL_PROBE_ID)?.status).toBe("PASS");
      expect(bridge.releaseMeasurements).toEqual({});
      expect(bridge.releaseEligible).toBe(false);
      expect(bridge.agentTaskBenefit).toBe("UNKNOWN");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 180_000);

  it("retains exhaustion and killed workers as unavailable without successful timing substitutes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const configuration = { ...tiny, samples: 2048, maxDurationMs: 100 };
      const pending = measureColdTail(root, configuration);
      await vi.advanceTimersByTimeAsync(configuration.maxDurationMs);
      const probe = await pending;
      expect(probe.status).toBe("UNAVAILABLE");
      expect(tailProbeObservationIssues(probe, configuration)).toEqual([]);
      expect(probe.metrics.filter(row => row.unit === "ms")).toEqual([]);
      expect((probe.evidence as unknown as ColdTailEvidence).exhausted).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ["timeout", "operation-error", false], ["budget-exhausted", "operation-error", false],
    ["timeout", "completed", false], ["budget-exhausted", "completed", false],
    ["timeout", "completed", true], ["budget-exhausted", "completed", true]
  ] as const)("retains a reported %s result (%s, functionalOk=%s) without completing its wave", async (termination, outcome, functionalOk) => {
    const directory = mkdtempSync(join(tmpdir(), "serai-tail-reported-result-"));
    let watcher: ReturnType<typeof watch> | undefined;
    let pending: ReturnType<typeof measureColdTail> | undefined;
    try {
      const workerDirectory = join(directory, "packages/bench/dist/system-measure");
      mkdirSync(workerDirectory, { recursive: true });
      writeFileSync(join(directory, "package.json"), JSON.stringify({ type: "module" }));
      symlinkSync(join(root, "packages/bench/node_modules"), join(directory, "packages/bench/node_modules"));
      // Copy only the supervisor; its dependencies and the core package remain real.
      // The isolated worker reports its result and then keeps its process alive.
      let source = readFileSync(join(root, "packages/bench/dist/system-measure/tail.js"), "utf8");
      for (const dependency of ["contract", "report", "tail-fixture", "tail-statistics", "admission"]) {
        source = source.replace(`"./${dependency}.js"`, JSON.stringify(pathToFileURL(join(root,
          `packages/bench/dist/system-measure/${dependency}.js`)).href));
      }
      const collector = join(workerDirectory, "tail.js");
      writeFileSync(collector, source);
      writeFileSync(join(workerDirectory, "tail-worker.js"), `
        import { writeFileSync } from "node:fs";
        const result = { version: "serai.cold-tail-worker.v1", scenario: process.argv[2], pid: process.pid,
          outcome: ${JSON.stringify(outcome)}, functionalOk: ${functionalOk}, operationMs: 0, outputBytes: 64,
          cpuUserMs: 1, cpuSystemMs: 1, maxRssBytes: 1024 };
        process.stdout.write(JSON.stringify(result) + "\\n", () => writeFileSync(${JSON.stringify(join(directory, "ready"))}, "ready"));
        setInterval(() => {}, 1000);
      `);
      const { register } = await import("tsx/esm/api");
      const loader = register({ namespace: directory, tsconfig: false });
      let isolated: typeof import("../../src/system-measure/tail.js");
      try { isolated = await loader.import(pathToFileURL(collector).href, import.meta.url); }
      finally { await loader.unregister(); }
      const ready = new Promise<void>(resolve => {
        watcher = watch(directory, (_event, file) => { if (file === "ready") resolve(); });
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const configuration = { ...tiny, samples: 1, concurrency: 1, timeoutMs: 1000,
        maxDurationMs: termination === "timeout" ? 1000 : 500 };
      pending = isolated.measureColdTail(directory, configuration);
      await ready;
      await vi.advanceTimersByTimeAsync(configuration.maxDurationMs);
      const probe = await pending;
      expect(probe.status).toBe(functionalOk ? "UNAVAILABLE" : "FAIL");
      const evidence = probe.evidence as unknown as ColdTailEvidence;
      expect(evidence.scenarios[0]!.waves[0]!.children[0]).toMatchObject({ outcome: termination,
        exitCode: null, result: { outcome, functionalOk } });
      expect(probe.metrics.filter(row => row.unit === "ms")).toEqual([]);
      expect(probe.metrics.find(row => row.id === "context.boot.completed_waves")?.value).toBe(0);
      expect(probe.metrics.find(row => row.id === "context.boot.timed_out_workers")?.value).toBe(1);
      expect(probe.metrics.find(row => row.id === "context.boot.failed_workers")?.value).toBe(functionalOk ? 0 : 1);
      expect(tailProbeObservationIssues(probe, configuration)).toEqual([]);
      if (!functionalOk) {
        expect(tailProbeObservationIssues({ ...probe, status: "UNAVAILABLE" }, configuration))
          .toContain("TAIL_PROBE_STATUS_CONTRADICTION");
      }
    } finally {
      try {
        // Even a readiness/assertion failure must terminate the owned child.
        if (pending && vi.isFakeTimers()) {
          await vi.advanceTimersByTimeAsync(1000);
          await pending;
        }
      } finally {
        vi.useRealTimers();
        watcher?.close();
        rmSync(directory, { recursive: true, force: true });
      }
    }
  }, 30_000);

  it("retains an unavailable execution root without falling back to another process path", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-tail-root-"));
    try {
      const probe = await measureColdTail(directory, tiny);
      expect(probe).toMatchObject({ status: "UNAVAILABLE", evidence: { entry: "built", unavailableReason: "root-mismatch" } });
      expect(probe.metrics.filter(row => row.unit === "ms")).toEqual([]);
      expect(tailProbeObservationIssues(probe, tiny)).toEqual([]);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("rejects CLI tail inference without an independently selected baseline", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-tail-options-"));
    try {
      const configurationFile = join(directory, "tail.json");
      writeFileSync(configurationFile, JSON.stringify(tiny));
      const child = spawnSync(process.execPath, ["--import", "tsx", "src/system-measure/cli.ts", "--tail", "--tail-config", configurationFile,
        "--tail-compare", "--output", join(directory, "report.json")], {
        cwd: join(root, "packages/bench"), env: { ...process.env, HOME: directory }, encoding: "utf8", timeout: 30_000
      });
      expect(child.status).toBe(2);
      expect(child.stdout).toBe("");
      expect(child.stderr).toContain("could not start");
      // The supplied configuration is input evidence, never modified by collection.
      expect(JSON.parse(readFileSync(configurationFile, "utf8"))).toEqual(tiny);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
