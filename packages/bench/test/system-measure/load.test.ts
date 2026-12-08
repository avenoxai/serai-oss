import { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createEmptyDataset } from "@serai/core";
import { JsonlHubStore } from "@serai/core/store/jsonl";
import {
  DEFAULT_STORE_LOAD_CONFIGURATION, expectedLoadReceipts, loadLedger, loadReceipt, storeLoadFixtureDigest,
  validateStoreLoadConfiguration, verifyLoadReceipts, type StoreLoadConfiguration, type StoreLoadKind
} from "../../src/system-measure/load-fixture.js";
import {
  measureStoreLoad, observedAppendOverlap, recomputeStoreLoadObservation, storeLoadProbeContract, type StoreLoadEvidence
} from "../../src/system-measure/load.js";
import type { LoadSample } from "../../src/system-measure/load-worker.js";
import { reportHealth, type MeasureProbe, type SystemMeasureReport } from "../../src/system-measure/report.js";
import { admitSystemMeasurementReport } from "../../src/system-measure/admission.js";
import { attachSystemMeasureLineage, createSystemMeasureContract } from "../../src/system-measure/contract.js";
import { runSystemMeasurements } from "../../src/system-measure/run.js";
import { readOfflineSystemEvidence } from "../../src/system-eval/offline-source.js";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const configuration: StoreLoadConfiguration = { ...DEFAULT_STORE_LOAD_CONFIGURATION, seedReceipts: 12,
  operationsPerWriter: 8, writers: 2, ledgerCount: 4, payloadBytes: 96, readEvery: 2 };
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("store load fixture contract", () => {
  it("bounds scale, payload, skew and process fan-out before starting work", () => {
    expect(() => validateStoreLoadConfiguration(configuration)).not.toThrow();
    for (const change of [
      { writers: 0 }, { writers: 9 }, { seedReceipts: -1 }, { seedReceipts: 100_001 }, { operationsPerWriter: 0 },
      { hotLedgerPercent: 101 }, { payloadBytes: 0.5 }, { timeoutMs: Number.NaN }, { ledgerCount: 1 },
      { readEvery: 9 }, { extra: 1 }, { seedReceipts: 100_000, payloadBytes: 65_536 }
    ]) expect(() => validateStoreLoadConfiguration({ ...configuration, ...change })).toThrow(/storeLoad|One ledger/);
  });

  it("deterministically controls retained payload bytes and the actual ledger access distribution", () => {
    for (const writer of [-1, 0, 1]) {
      const ledgers = Array.from({ length: 100 }, (_, index) => loadLedger(configuration, writer, index));
      expect(ledgers.filter(ledger => ledger === 0)).toHaveLength(configuration.hotLedgerPercent);
    }
    const row = loadReceipt(configuration, 0, 0);
    expect(Buffer.byteLength(row.metadata!.fixturePayload as string)).toBe(configuration.payloadBytes);
    expect(loadReceipt(configuration, 0, 0)).toEqual(row);
    expect(storeLoadFixtureDigest("jsonl", configuration)).toBe(storeLoadFixtureDigest("jsonl", { ...configuration }));
    for (const change of [{ seedReceipts: 13 }, { hotLedgerPercent: 50 }, { payloadBytes: 100 }, { writers: 3 }]) {
      expect(storeLoadFixtureDigest("jsonl", { ...configuration, ...change })).not.toBe(storeLoadFixtureDigest("jsonl", configuration));
    }
  });

  it("verifies durable row identity, payload, skew and ledger chains instead of accepting matching counts", () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-load-proof-"));
    try {
      const file = join(directory, "hub.jsonl");
      const store = new JsonlHubStore(createEmptyDataset(), file);
      for (let index = 0; index < configuration.seedReceipts; index++) store.appendReceipt(loadReceipt(configuration, -1, index));
      for (let writer = 0; writer < configuration.writers; writer++) {
        for (let index = 0; index < configuration.operationsPerWriter; index++) store.appendReceipt(loadReceipt(configuration, writer, index));
      }
      const rows = new JsonlHubStore(createEmptyDataset(), file).snapshot().receipts;
      expect(verifyLoadReceipts(rows, configuration)).toMatchObject({ complete: true, validChains: true, observedReceipts: expectedLoadReceipts(configuration) });
      expect(verifyLoadReceipts(rows.slice(1), configuration)).toMatchObject({ complete: false, missing: 1 });
      expect(verifyLoadReceipts([...rows, rows[0]!], configuration)).toMatchObject({ complete: false, duplicates: 1 });
      const altered = structuredClone(rows);
      altered[0]!.metadata!.fixturePayload = "changed payload";
      expect(verifyLoadReceipts(altered, configuration)).toMatchObject({ complete: false, altered: 1, validChains: false });
      const misrouted = structuredClone(rows);
      misrouted[0]!.sessionId = "different-ledger";
      expect(verifyLoadReceipts(misrouted, configuration)).toMatchObject({ complete: false, altered: 1 });
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("distinguishes real overlapping call intervals from multiple requested writers", () => {
    const sample = (writer: number, startOffsetMs: number, durationMs: number): LoadSample =>
      ({ writer, startOffsetMs, durationMs, operation: "append", index: 0, ledger: 0, outcome: "ok" });
    expect(observedAppendOverlap([sample(0, 0, 1), sample(1, 1, 1)])).toBe(1);
    expect(observedAppendOverlap([sample(0, 0, 2), sample(1, 1, 2)])).toBe(2);
    expect(observedAppendOverlap([])).toBe(0);
  });
});

describe("executed mature store load", () => {
  const probes = new Map<StoreLoadKind, MeasureProbe>();
  let report: SystemMeasureReport;
  const systemConfiguration = { storeReceipts: 2, timingIterations: 1, warmup: 0, storeLoad: configuration };
  beforeAll(async () => {
    // Exercise the actual skeleton integration too. Each load probe performs real
    // seed/write/reopen subprocesses; no database or core internals are mocked.
    report = await runSystemMeasurements({ root, configuration: systemConfiguration });
    for (const kind of ["jsonl", "sqlite"] as const) probes.set(kind, report.probes.find(probe => probe.id === `store.load.${kind}`)!);
  }, 120_000);

  it.each(["jsonl", "sqlite"] as const)("collects %s through real mature-state subprocesses and a replay proof", kind => {
    const probe = probes.get(kind)!;
    const evidence = probe.evidence as unknown as StoreLoadEvidence;
    expect(evidence, JSON.stringify(evidence.unavailable)).toMatchObject({ completion: "complete", version: "store-load-observation.v1", entry: "built" });
    expect(evidence.workers.map(worker => `${worker.role}.${worker.writer}`).sort()).toEqual(["seed.-1", "verify.-1", "writer.0", "writer.1"]);
    expect(evidence.processCosts).toHaveLength(4);
    expect(evidence.workers.find(worker => worker.role === "verify")!.verification).toMatchObject({ complete: true, validChains: true,
      expectedReceipts: expectedLoadReceipts(configuration), observedReceipts: expectedLoadReceipts(configuration) });
    expect(probe.metrics.find(item => item.id === "append.p99")).toMatchObject({ unit: "ms", direction: "informational", samples: 16 });
    expect(probe.metrics.find(item => item.id === "snapshot.rows")!.value).toBeGreaterThan(0);
    expect(probe.metrics.find(item => item.id === "snapshot.serialized_bytes")!.value).toBeGreaterThan(0);
    expect(probe.metrics.find(item => item.id === "child_total_cpu")!.value).toBeGreaterThan(0);
    expect(probe.metrics.find(item => item.id === "operation.errors")!.value).toBe(0);
    expect(probe.metrics.every(item => item.unit !== "ms" || item.direction === "informational")).toBe(true);
    // Scheduling can serialize a tiny fixture on an oversubscribed host. That is unavailable
    // contention evidence, never a fabricated pass or a wall-time threshold in functional CI.
    const overlap = probe.metrics.find(item => item.id === "append.overlap_peak")!.value;
    expect(probe.status).toBe(overlap >= 2 ? "PASS" : "UNAVAILABLE");
    if (overlap < 2) expect(evidence.unavailable?.stage).toBe("contention");
  });

  it("includes live SQLite WAL/SHM, retained store bytes and separate sampling limits", () => {
    const probe = probes.get("sqlite")!;
    const evidence = probe.evidence as unknown as StoreLoadEvidence;
    const live = evidence.storage.find(sample => sample.phase === "held-open")!;
    expect(live.files.map(file => file.name)).toEqual(expect.arrayContaining(["hub.sqlite", "hub.sqlite-wal", "hub.sqlite-shm"]));
    expect(probe.metrics.find(item => item.id === "storage.live_total")!.value).toBe(live.files.reduce((sum, file) => sum + file.bytes, 0));
    expect(probe.metrics.find(item => item.id === "storage.live_wal")!.value).toBeGreaterThan(0);
    expect(probe.metrics.find(item => item.id === "storage.live_shm")!.value).toBeGreaterThan(0);
    expect(probe.metrics.find(item => item.id === "storage.observed_peak_total")!.value).toBeGreaterThanOrEqual(probe.metrics.find(item => item.id === "storage.live_total")!.value);
    expect(evidence.limits.join(" ")).toMatch(/non-atomic file scans/);
  });

  it.each(["jsonl", "sqlite"] as const)("independently rederives %s summary metrics/status from a required observation roster", kind => {
    const probe = probes.get(kind)!;
    expect(recomputeStoreLoadObservation(kind, configuration, probe.evidence)).toEqual({ metrics: probe.metrics, status: probe.status });
    expect(storeLoadProbeContract(kind, configuration).metrics).toEqual(probe.metrics.map(({ value: ignored, ...descriptor }) => { void ignored; return descriptor; }));
    const missing = structuredClone(probe.evidence) as unknown as StoreLoadEvidence;
    missing.workers.find(worker => worker.role === "writer")!.samples.pop();
    expect(() => recomputeStoreLoadObservation(kind, configuration, missing)).toThrow(/missing operation samples/);
    const immature = structuredClone(probe.evidence) as unknown as StoreLoadEvidence;
    immature.workers.find(worker => worker.role === "seed")!.completedReceipts--;
    expect(() => recomputeStoreLoadObservation(kind, configuration, immature)).toThrow(/mature seed/);
    const missingProcess = structuredClone(probe.evidence) as unknown as StoreLoadEvidence;
    missingProcess.processCosts.pop();
    expect(() => recomputeStoreLoadObservation(kind, configuration, missingProcess)).toThrow(/process roster/);
    const fakeSkew = structuredClone(probe.evidence) as unknown as StoreLoadEvidence;
    fakeSkew.workers.find(worker => worker.role === "writer")!.samples[0]!.ledger = 99;
    expect(() => recomputeStoreLoadObservation(kind, configuration, fakeSkew)).toThrow(/sample identity/);
  });

  it("refuses a SQLite summary with omitted live WAL evidence", () => {
    const evidence = structuredClone(probes.get("sqlite")!.evidence) as unknown as StoreLoadEvidence;
    const live = evidence.storage.find(sample => sample.phase === "held-open")!;
    live.files = live.files.filter(file => !file.name.endsWith("-wal"));
    expect(() => recomputeStoreLoadObservation("sqlite", configuration, evidence)).toThrow(/WAL\/SHM/);
  });

  it("makes both opted-in load probes required admission obligations", () => {
    const expectedContract = createSystemMeasureContract(root, systemConfiguration);
    const admit = (value: SystemMeasureReport) => admitSystemMeasurementReport(reseal(value), {
      expectedContract, expectedIdentity: report.lineage!.after, now: report.generatedAt
    });
    const baseline = admit(structuredClone(report));
    // Input identities may change while parallel repo lanes work. Probe obligations must
    // still be complete and raw outcomes valid independently of those artifact-level holds.
    expect(baseline.issues.filter(issue => issue.obligation.startsWith("store.load.") && issue.code !== "PROBE_UNAVAILABLE")).toEqual([]);
    for (const kind of ["jsonl", "sqlite"]) {
      const omitted = structuredClone(report);
      omitted.probes = omitted.probes.filter(probe => probe.id !== `store.load.${kind}`);
      const admission = admit(omitted);
      expect(admission.status).not.toBe("ADMITTED");
      expect(admission.issues).toContainEqual({ code: "PROBE_MISSING", obligation: `store.load.${kind}` });
    }
    const narrowed = structuredClone(report);
    delete narrowed.configuration.storeLoad;
    narrowed.probes = narrowed.probes.filter(probe => !probe.id.startsWith("store.load."));
    narrowed.lineage!.contract = createSystemMeasureContract(root, narrowed.configuration);
    expect(admit(narrowed).issues).toContainEqual({ code: "MEASUREMENT_CONTRACT_CHANGED", obligation: "artifact" });
  });

  it("rejects resealed summary edits and raw omissions through real report admission", () => {
    const expectedContract = createSystemMeasureContract(root, systemConfiguration);
    const admit = (value: SystemMeasureReport) => admitSystemMeasurementReport(reseal(value), {
      expectedContract, expectedIdentity: report.lineage!.after, now: report.generatedAt
    });
    const summary = structuredClone(report);
    summary.probes.find(probe => probe.id === "store.load.sqlite")!.metrics.find(item => item.id === "append.p95")!.value += 1;
    expect(admit(summary).issues).toContainEqual({ code: "OBSERVATION_VALUE_MISMATCH", obligation: "store.load.sqlite" });
    const omitted = structuredClone(report);
    const evidence = omitted.probes.find(probe => probe.id === "store.load.sqlite")!.evidence as unknown as StoreLoadEvidence;
    evidence.workers.find(worker => worker.role === "writer")!.samples.pop();
    expect(admit(omitted).issues).toContainEqual({ code: "OBSERVATION_SHAPE_INVALID", obligation: "store.load.sqlite" });
    const immature = structuredClone(report);
    const changed = immature.probes.find(probe => probe.id === "store.load.jsonl")!.evidence as unknown as StoreLoadEvidence;
    changed.workers.find(worker => worker.role === "seed")!.completedReceipts--;
    expect(admit(immature).issues).toContainEqual({ code: "OBSERVATION_SHAPE_INVALID", obligation: "store.load.jsonl" });
  });

  it("validates retained work and preserves known operation failures after a sibling timeout", () => {
    const evidence = partialWriterEvidence(probes.get("jsonl")!);
    expect(recomputeStoreLoadObservation("jsonl", configuration, evidence)).toEqual({ status: "UNAVAILABLE", metrics: [] });
    const writer = evidence.workers.find(worker => worker.role === "writer")!;
    Object.assign(writer.samples[0]!, { outcome: "error", errorType: "FixtureAppendFailure" });
    writer.completedReceipts--;
    expect(recomputeStoreLoadObservation("jsonl", configuration, evidence)).toEqual({ status: "FAIL", metrics: [] });

    const observation = structuredClone(report);
    const probe = observation.probes.find(probe => probe.id === "store.load.jsonl")!;
    probe.evidence = evidence as unknown as Record<string, unknown>;
    Object.assign(probe, recomputeStoreLoadObservation("jsonl", configuration, evidence));
    const options = { expectedContract: createSystemMeasureContract(root, systemConfiguration), expectedIdentity: report.lineage!.after, now: report.generatedAt };
    const admission = admitSystemMeasurementReport(reseal(observation), options);
    expect(admission.health).toBe("FAIL");
    expect(admission.issues.filter(issue => issue.obligation === probe.id)).toEqual([]);
    // Re-labeling the same known failure as unavailable cannot hide it from admission.
    probe.status = "UNAVAILABLE";
    expect(admitSystemMeasurementReport(reseal(observation), options).issues)
      .toContainEqual({ code: "OBSERVATION_VALUE_MISMATCH", obligation: probe.id });
  });

  it("rejects malformed retained samples, resource fields, storage and worker mode even when incomplete", () => {
    const edits: Array<(evidence: StoreLoadEvidence) => void> = [
      evidence => { evidence.coordinator.wallMs = -1; },
      evidence => { evidence.processCosts[0]!.costs.cpuUserMs = -1; },
      evidence => { evidence.workers.find(worker => worker.role === "writer")!.samples[0]!.durationMs = -1; },
      evidence => {
        const resources = evidence.workers[0]!.resources as unknown as Record<string, number>;
        resources.undeclaredCost = resources.sampledHeapPeakBytes!; delete resources.sampledHeapPeakBytes;
      },
      evidence => { evidence.storage[0]!.offsetMs = -1; },
      evidence => { (evidence as unknown as Record<string, unknown>).entry = "source"; }
    ];
    for (const edit of edits) {
      const evidence = partialWriterEvidence(probes.get("jsonl")!);
      edit(evidence);
      expect(() => recomputeStoreLoadObservation("jsonl", configuration, evidence)).toThrow(/Invalid store load observation/);
      const observation = structuredClone(report);
      const probe = observation.probes.find(probe => probe.id === "store.load.jsonl")!;
      Object.assign(probe, { status: "UNAVAILABLE", metrics: [], evidence });
      const admitted = admitSystemMeasurementReport(reseal(observation), {
        expectedContract: createSystemMeasureContract(root, systemConfiguration), expectedIdentity: report.lineage!.after, now: report.generatedAt
      });
      expect(admitted.issues).toContainEqual({ code: "OBSERVATION_SHAPE_INVALID", obligation: probe.id });
    }
  });

  it("preserves a completed verification failure when cleanup cannot finish", () => {
    const evidence = structuredClone(probes.get("sqlite")!.evidence) as unknown as StoreLoadEvidence;
    evidence.completion = "unavailable";
    evidence.unavailable = { stage: "reopen verification", reason: "whole-probe timeout" };
    evidence.processCosts = evidence.processCosts.filter(row => row.role !== "verify");
    Object.assign(evidence.workers.find(worker => worker.role === "verify")!.verification!, { validChains: false, complete: false });
    expect(recomputeStoreLoadObservation("sqlite", configuration, evidence)).toEqual({ status: "FAIL", metrics: [] });
  });

  it("joins a saved actual opt-in report as diagnostic evidence without supplying release measurements", () => {
    mkdirSync(join(root, "reports"), { recursive: true });
    const directory = mkdtempSync(join(root, "reports", "load-bridge-test-"));
    try {
      const path = join(directory, "observed.json");
      writeFileSync(path, JSON.stringify(report));
      const bridge = readOfflineSystemEvidence(root, path, new Date(report.generatedAt));
      expect(bridge.readError).toBeNull();
      expect(bridge.releaseMeasurements).toEqual({});
      expect(bridge.releaseEligible).toBe(false);
      expect(bridge.admission.status).toBe(report.probes.some(probe => probe.status === "UNAVAILABLE") ? "INCOMPLETE" : "ADMITTED");
      expect(bridge.admission.issues.filter(issue => issue.code !== "PROBE_UNAVAILABLE")).toEqual([]);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("returns unavailable, retaining completed observations, when its fixed worker cannot launch", async () => {
    const directory = mkdtempSync(join(tmpdir(), "serai-load-missing-root-"));
    try {
      const probe = await measureStoreLoad("jsonl", configuration, directory);
      expect(probe).toMatchObject({ status: "UNAVAILABLE", metrics: [], evidence: { entry: "built", completion: "unavailable", unavailable: { stage: "worker preflight" } } });
      expect(recomputeStoreLoadObservation("jsonl", configuration, probe.evidence)).toEqual({ status: "UNAVAILABLE", metrics: [] });
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("rejects an abnormal process exit after the result and close acknowledgements", async () => {
    const emit = ChildProcess.prototype.emit;
    vi.spyOn(ChildProcess.prototype, "emit").mockImplementation(function (this: ChildProcess, event: string | symbol, ...args: unknown[]) {
      // Actual workers and stores execute; only the OS close-event status is supplied
      // to reproduce a nonzero exit after both earlier IPC promises have fulfilled.
      return Reflect.apply(emit, this, [event, ...(event === "close" && args[0] === 0 ? [1, ...args.slice(1)] : args)]) as boolean;
    });
    const probe = await measureStoreLoad("jsonl", { ...configuration, seedReceipts: 0, writers: 1, operationsPerWriter: 1, readEvery: 1 }, root);
    expect(probe).toMatchObject({ status: "UNAVAILABLE", metrics: [], evidence: { completion: "unavailable", unavailable: { stage: "seed" } } });
    const evidence = probe.evidence as unknown as StoreLoadEvidence;
    expect(evidence.workers).toHaveLength(1);
    expect(evidence.processCosts).toHaveLength(1);
    expect(evidence.unavailable!.reason).toContain("exit 1");
  });

  it("terminates owned workers on a whole-probe deadline without reporting partial samples as a pass", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const pending = measureStoreLoad("jsonl", { ...configuration, seedReceipts: 100_000, timeoutMs: 100 }, root);
    await vi.advanceTimersByTimeAsync(100);
    const probe = await pending;
    expect(probe).toMatchObject({ status: "UNAVAILABLE", metrics: [], evidence: { completion: "unavailable", unavailable: { reason: "whole-probe timeout" } } });
  });
});

function partialWriterEvidence(probe: MeasureProbe): StoreLoadEvidence {
  const evidence = structuredClone(probe.evidence) as unknown as StoreLoadEvidence;
  evidence.completion = "unavailable";
  evidence.unavailable = { stage: "writer burst", reason: "whole-probe timeout" };
  evidence.workers = evidence.workers.filter(worker => worker.role === "seed" || worker.role === "writer" && worker.writer === 0);
  // Completed writers remain held open until every sibling reports a result.
  evidence.processCosts = evidence.processCosts.filter(row => row.role === "seed");
  evidence.storage = evidence.storage.filter(sample => ["seeding", "seeded", "running"].includes(sample.phase));
  return evidence;
}

function reseal(report: SystemMeasureReport): SystemMeasureReport {
  const lineage = report.lineage!;
  report.health = reportHealth(report.probes);
  return attachSystemMeasureLineage(report, { contract: lineage.contract, before: lineage.before, after: lineage.after, execution: lineage.execution });
}
