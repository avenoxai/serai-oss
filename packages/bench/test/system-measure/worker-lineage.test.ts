import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { captureMeasurementIdentity, type MeasurementInputIdentity } from "../../src/measurement-identity.js";
import { admitSystemMeasurementReport, type SystemMeasureAdmissionOptions } from "../../src/system-measure/admission.js";
import { attachSystemMeasureLineage, createSystemMeasureContract, SYSTEM_MEASURE_REQUIRED_PROBES, type SystemMeasureContract } from "../../src/system-measure/contract.js";
import { readSystemMeasureReport, reportHealth, type SystemMeasureReport } from "../../src/system-measure/report.js";
import { readNativeSystemEvalArtifact, readSystemMeasureFile } from "../../src/system-measure/report-reader.js";
import { DEFAULT_MEASURE_CONFIGURATION, runSystemMeasurements } from "../../src/system-measure/run.js";
import { collectWorkerObservations, readWorkerCollection, readWorkerObservation, runSystemMeasurementWorker, WORKER_SCHEMA, type WorkerObservation } from "../../src/system-measure/worker.js";
import { parseMeasureAllArgs, runMeasureAll } from "../../src/system-eval/measure-all.js";
import { inspectContinuousMeasurements } from "../../src/system-measure/continuous.js";
import { runMeasurementOrchestration, type OrchestrationJob } from "../../src/system-measure/orchestration.js";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const configuration = { ...DEFAULT_MEASURE_CONFIGURATION };
let report: SystemMeasureReport;
let contract: SystemMeasureContract;
let identity: MeasurementInputIdentity;
let now: string;
const expected = (): SystemMeasureAdmissionOptions => ({ expectedContract: contract, expectedIdentity: identity, now, maxAgeMs: 60_000 });

beforeAll(async () => {
  // Real offline fixtures/scorers/stores. Admission expectations are built independently.
  contract = createSystemMeasureContract(root, configuration);
  report = await runSystemMeasurements({ root, configuration });
  identity = captureMeasurementIdentity(root, "offline-system");
  now = new Date(Date.parse(report.generatedAt) + 1000).toISOString();
  expect(admitSystemMeasurementReport(report, expected())).toMatchObject({ status: "ADMITTED" });
}, 60_000);

function worker(id: string, ageMs = 0): WorkerObservation {
  const copy = structuredClone(report);
  copy.generatedAt = new Date(Date.parse(report.generatedAt) - ageMs).toISOString();
  copy.probes = copy.probes.filter(probe => probe.id === id);
  if (id === "retrieval.source-held-out") {
    copy.probes[0]!.evidence.crossCorpusEligibility = { status: "UNKNOWN", requiredProbe: "context.corpus-quality",
      reason: "The mixture audit has not been joined to these observations." };
  }
  copy.health = reportHealth(copy.probes);
  const sealed = attachSystemMeasureLineage(copy, copy.lineage!);
  return { schemaVersion: WORKER_SCHEMA, generatedAt: sealed.generatedAt, durationMs: sealed.durationMs,
    code: sealed.code, environment: sealed.environment, configuration: sealed.configuration,
    probe: sealed.probes[0]!, gaps: sealed.gaps, lineage: sealed.lineage! };
}
function workers() { return SYSTEM_MEASURE_REQUIRED_PROBES.map((id, index) => worker(id, index * 100)); }
function resealWorker(value: WorkerObservation): WorkerObservation {
  const partial = { ...report, generatedAt: value.generatedAt, durationMs: value.durationMs, probes: [value.probe],
    code: value.code, environment: value.environment, configuration: value.configuration, gaps: value.gaps,
    health: reportHealth([value.probe]), lineage: value.lineage };
  return { ...value, lineage: attachSystemMeasureLineage(partial, value.lineage).lineage! };
}

describe("worker lineage and independent final admission", () => {
  it.each(["context.corpus-quality", "retrieval.source-held-out", "retrieval.sensitivity"])("executes the admitted diagnostic worker %s", async id => {
    const value = await runSystemMeasurementWorker(root, id);
    expect(value.probe.status).not.toBe("UNAVAILABLE");
    if (id === "retrieval.source-held-out") expect(value.probe.evidence.crossCorpusEligibility).toMatchObject({ status: "UNKNOWN" });
    expect(readWorkerObservation(value, { expectedContract: createSystemMeasureContract(root, DEFAULT_MEASURE_CONFIGURATION),
      expectedIdentity: captureMeasurementIdentity(root, "offline-system"), expectedProbeId: id }).probe).toEqual(value.probe);
  }, 60_000);
  it("emits a dedicated worker schema and never a one-probe system report", async () => {
    const value = await runSystemMeasurementWorker(root, "receipts.integrity");
    expect(value.schemaVersion).toBe("serai.system-measure-worker.v1");
    expect(() => readSystemMeasureReport(JSON.parse(JSON.stringify(value)))).toThrow();
    const current = { expectedContract: createSystemMeasureContract(root, DEFAULT_MEASURE_CONFIGURATION),
      expectedIdentity: captureMeasurementIdentity(root, "offline-system"), expectedProbeId: "receipts.integrity" };
    expect(readWorkerObservation(value, current).probe.id).toBe("receipts.integrity");
  }, 60_000);

  it("retains every original timestamp, duration, identity and worker envelope through aggregation", () => {
    const values = workers(); const original = structuredClone(values);
    const collection = collectWorkerObservations(values, expected());
    expect(collection.workerObservations).toEqual(original);
    expect(collection.generatedAt).toBe(values.at(-1)!.generatedAt);
    expect(collection.durationMs).toBe(values.reduce((sum, value) => sum + value.durationMs, 0));
    expect(collection.code).toEqual(values[0]!.code);
    expect(collection.environment).toEqual(values[0]!.environment);
    expect(collection.admission?.status).toBe("ADMITTED");
    expect(readWorkerCollection(JSON.parse(JSON.stringify(collection)), expected())).toEqual(collection);
    expect(values).toEqual(original);
  });

  it.each(SYSTEM_MEASURE_REQUIRED_PROBES)("requires the independent full roster when %s is absent", id => {
    const collection = collectWorkerObservations(workers().filter(value => value.probe.id !== id), expected());
    expect(collection.probes).toHaveLength(SYSTEM_MEASURE_REQUIRED_PROBES.length);
    expect(collection.admission?.status).not.toBe("ADMITTED");
    expect(collection.admission?.issues).toContainEqual({ code: "PROBE_UNAVAILABLE", obligation: id });
  });

  it("never upgrades the worker's partial report to full admission", () => {
    const value = worker("receipts.integrity");
    const partial = { ...report, probes: [value.probe], health: reportHealth([value.probe]), lineage: value.lineage };
    expect(admitSystemMeasurementReport(partial, expected()).status).toBe("INCOMPLETE");
  });

  it("rejects removed metadata, changed timing and altered identities before reuse", () => {
    for (const mutate of [
      (value: WorkerObservation) => { delete (value as Partial<WorkerObservation>).generatedAt; },
      (value: WorkerObservation) => { value.generatedAt = now; },
      (value: WorkerObservation) => { value.durationMs++; },
      (value: WorkerObservation) => { value.lineage.before.sourceDigest = "a".repeat(64); }
    ]) {
      const value = worker("receipts.integrity"); mutate(value);
      expect(() => readWorkerObservation(value, { ...expected(), expectedProbeId: "receipts.integrity" })).toThrow();
    }
  });

  it("rejects stale observations, substituted obligations and independently changed candidate bytes", () => {
    const value = worker("receipts.integrity", 90_000);
    expect(() => readWorkerObservation(value, { ...expected(), expectedProbeId: "receipts.integrity" })).toThrow();
    expect(() => readWorkerObservation(worker("receipts.integrity"), { ...expected(), expectedProbeId: "context.frame" })).toThrow();
    expect(() => readWorkerObservation(worker("receipts.integrity"), { ...expected(), expectedProbeId: "receipts.integrity",
      expectedIdentity: { ...identity, sourceDigest: "a".repeat(64) } })).toThrow();
  });

  it("rejects changed metric/cohort obligations even after producer content is resealed", () => {
    const value = worker("governance.decisions"); value.probe.metrics.pop();
    expect(() => readWorkerObservation(resealWorker(value), { ...expected(), expectedProbeId: value.probe.id })).toThrow();
  });

  it("rejects a freshly restamped aggregate even when its outer digest is recomputed", () => {
    const collection = collectWorkerObservations(workers(), expected());
    collection.generatedAt = now;
    const restamped = attachSystemMeasureLineage(collection, collection.lineage!);
    expect(() => readWorkerCollection(restamped, expected())).toThrow("Aggregate diverged");
  });

  it("retains a measured failure and rejects dropped serialized constituent lineage", () => {
    const values = workers(); const value = values.find(row => row.probe.id === "receipts.integrity")!;
    value.probe.status = "FAIL";
    (value.probe.evidence.cases as Record<string, boolean>).valid = false;
    value.probe.metrics.find(metric => metric.id === "correct_rate")!.value = 2 / 3;
    values[values.indexOf(value)] = resealWorker(value);
    const collection = collectWorkerObservations(values, expected());
    expect(collection).toMatchObject({ health: "FAIL", admission: { status: "ADMITTED", health: "FAIL" } });
    const serialized = JSON.parse(JSON.stringify(collection)); delete serialized.workerObservations;
    expect(() => readWorkerCollection(serialized, expected())).toThrow("Missing worker lineage");
  });
});

describe("strict native artifact readers", () => {
  it("keeps a newer interrupted failure visible instead of skipping work for an older aggregate", async () => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), "serai-worker-interrupted-")); const stateDir = join(directory, "state");
    try {
      const values = workers(); const collection = collectWorkerObservations(values, expected());
      expect(collection.health).toBe("FAIL");
      const jobs: OrchestrationJob[] = values.map(value => {
        const file = join(directory, `${value.probe.id}.json`); writeFileSync(file, JSON.stringify(value));
        return { id: value.probe.id, command: { file: process.execPath, args: ["-e", "process.stdout.write(require('node:fs').readFileSync(process.argv[1]));process.exitCode=Number(process.argv[2])", file, value.probe.status === "FAIL" ? "1" : "0"] },
          validate: (output, code) => { readWorkerObservation(output, { ...expected(), expectedProbeId: value.probe.id }); expect(code).toBe(value.probe.status === "FAIL" ? 1 : 0); return { reusable: true }; } };
      });
      const before = await runMeasurementOrchestration({ root, stateDir, jobs, finalPublicationCount: 1, onFinalize: async (_run, publish) => { publish("system.json", collection); } });
      expect(before.status).toBe("COMPLETE");
      expect(inspectContinuousMeasurements(root, stateDir, { maxScanMs: 10_000 })).toMatchObject({ action: "none", exitCode: 1 });
      const failed = worker("receipts.integrity"); failed.probe.status = "FAIL";
      (failed.probe.evidence.cases as Record<string, boolean>).valid = false;
      failed.probe.metrics.find(metric => metric.id === "correct_rate")!.value = 2 / 3;
      const file = join(directory, "receipts.integrity.json"); writeFileSync(file, JSON.stringify(resealWorker(failed)));
      const interrupted = await runMeasurementOrchestration({ root, stateDir, resume: false, jobs: [{
        id: failed.probe.id, command: { file: process.execPath, args: ["-e", "process.stdout.write(require('node:fs').readFileSync(process.argv[1]));process.exitCode=1", file] },
        validate: output => { readWorkerObservation(output, { ...expected(), expectedProbeId: failed.probe.id }); return { reusable: true }; }
      }], finalPublicationCount: 0, onFinalize: async () => { throw new Error("Interrupted before final aggregate"); } });
      expect(interrupted.status).toBe("INCOMPLETE"); expect(interrupted.jobs[0]!.status).toBe("FAILED");
      const current = inspectContinuousMeasurements(root, stateDir, { maxScanMs: 10_000 });
      expect(current).toMatchObject({ action: "unavailable", exitCode: 1, report: { health: "FAIL" } });
      expect(current.report?.workerObservations.find(value => value.probe.id === failed.probe.id)?.probe.status).toBe("FAIL");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 60_000);

  it("reports status unavailable when orphan directories or bytes exceed retention", () => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), "serai-worker-status-"));
    try {
      mkdirSync(join(directory, "runs", "orphan-one"), { recursive: true }); mkdirSync(join(directory, "runs", "orphan-two"));
      expect(inspectContinuousMeasurements(root, directory, { maxRuns: 1 })).toMatchObject({ action: "unavailable", exitCode: 2,
        inventory: { status: "COMPLETE" }, reason: "Inventory exceeds storage or retention budget; foreign and orphan content preserved" });
      writeFileSync(join(directory, "foreign.bin"), Buffer.alloc(3 * 1024 * 1024 + 1));
      expect(inspectContinuousMeasurements(root, directory, { maxStorageBytes: 3 * 1024 * 1024 })).toMatchObject({ action: "unavailable", exitCode: 2 });
      expect(readFileSync(join(directory, "foreign.bin"))).toHaveLength(3 * 1024 * 1024 + 1);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("uses the strict system reader for serialized metadata and contradictory comparison verdicts", () => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), "serai-worker-reader-")); const file = join(directory, "report.json");
    try {
      for (const mutate of [
        (value: SystemMeasureReport) => { delete (value as Partial<SystemMeasureReport>).generatedAt; },
        (value: SystemMeasureReport) => { value.durationMs = -1; },
        (value: SystemMeasureReport) => { value.configuration = { warmup: 0 } as SystemMeasureReport["configuration"]; },
        (value: SystemMeasureReport) => { value.comparison = { verdict: "NO_REGRESSION", rows: [] }; }
      ]) {
        const value = structuredClone(report); mutate(value); writeFileSync(file, JSON.stringify(value));
        expect(() => readSystemMeasureFile(file)).toThrow();
      }
      writeFileSync(file, JSON.stringify(report)); expect(readSystemMeasureFile(file)).toEqual(report);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("reads the real native SystemEval producer and preserves its missing evidence and limits", () => {
    const native = runMeasureAll(parseMeasureAllArgs(["--root", root, "--steering", "--no-attribution", "--no-persist"]));
    const directory = mkdtempSync(join(realpathSync(tmpdir()), "serai-native-system-eval-")); const file = join(directory, "native.json");
    try {
      writeFileSync(file, JSON.stringify(native)); const before = readFileSync(file);
      const readable = readNativeSystemEvalArtifact(file);
      expect(native.schemaVersion).toBe("serai.system-eval-report.v1");
      expect(readable).toMatchObject({ status: "READABLE", replay: { status: "REPLAYED" }, releaseQualification: "NOT_EVALUATED", agentTaskBenefit: "UNKNOWN" });
      expect(readable.reported).toEqual(JSON.parse(before.toString()));
      expect(readable.reported?.admission).toEqual(native.admission);
      expect(readable.reported?.missingAxes).toEqual(native.missingAxes);
      expect(readFileSync(file)).toEqual(before);
      const changed = JSON.parse(before.toString()); changed.measurement.unknown = 1;
      writeFileSync(file, JSON.stringify(changed)); expect(readNativeSystemEvalArtifact(file).status).toBe("UNAVAILABLE");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 60_000);
});
