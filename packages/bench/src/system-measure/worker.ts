import { sha256 } from "@serai/core";
import { captureMeasurementIdentity } from "../measurement-identity.js";
import { admitSystemMeasurementReport, type SystemMeasureAdmissionOptions } from "./admission.js";
import { attachSystemMeasureLineage, createSystemMeasureContract, SYSTEM_MEASURE_REQUIRED_PROBES, type SystemMeasureLineage } from "./contract.js";
import { readSystemMeasureReport, reportHealth, SYSTEM_MEASURE_SCHEMA, SYSTEM_MEASURE_SUITE, type MeasureProbe, type SystemMeasureReport } from "./report.js";
import { DEFAULT_MEASURE_CONFIGURATION, runSystemMeasurementProbe, SYSTEM_MEASURE_GAPS, systemMeasureExecutionScope } from "./run.js";

export const WORKER_SCHEMA = "serai.system-measure-worker.v1";
/** A worker is one observation, never a certificate for the full measurement roster. */
export interface WorkerObservation extends Pick<SystemMeasureReport, "generatedAt" | "durationMs" | "code" | "environment" | "configuration" | "gaps"> {
  schemaVersion: typeof WORKER_SCHEMA;
  probe: MeasureProbe;
  lineage: SystemMeasureLineage;
}
export interface WorkerCollection extends SystemMeasureReport { workerObservations: WorkerObservation[] }
export type WorkerExpectations = SystemMeasureAdmissionOptions & { expectedProbeId: string };

function workerReport(value: unknown): SystemMeasureReport {
  const worker = value as WorkerObservation | null;
  if (!worker || worker.schemaVersion !== WORKER_SCHEMA || !worker.lineage ||
      !SYSTEM_MEASURE_REQUIRED_PROBES.includes(worker.probe?.id as typeof SYSTEM_MEASURE_REQUIRED_PROBES[number])) {
    throw new Error("Invalid measurement worker envelope");
  }
  return readSystemMeasureReport({ schemaVersion: SYSTEM_MEASURE_SCHEMA, suiteId: SYSTEM_MEASURE_SUITE, offline: true,
    generatedAt: worker.generatedAt, durationMs: worker.durationMs, code: worker.code, environment: worker.environment,
    configuration: worker.configuration, gaps: worker.gaps, probes: [worker.probe], health: reportHealth([worker.probe]),
    agentTaskBenefit: "UNKNOWN", lineage: worker.lineage });
}

export function readWorkerObservation(value: unknown, options: WorkerExpectations): WorkerObservation {
  const report = workerReport(value);
  if (report.probes[0]!.id !== options.expectedProbeId) throw new Error("Worker obligation changed");
  const admission = admitSystemMeasurementReport(report, options);
  // The ordinary reader/admission still calls this INCOMPLETE. Only the exact absent
  // complement is irrelevant to a worker; every identity/cohort/metric check still applies.
  if (admission.issues.some(issue => !(issue.code === "PROBE_MISSING" && issue.obligation !== options.expectedProbeId &&
      (SYSTEM_MEASURE_REQUIRED_PROBES as readonly string[]).includes(issue.obligation)) &&
      !(issue.code === "PROBE_UNAVAILABLE" && issue.obligation === options.expectedProbeId))) {
    throw new Error("Worker evidence failed independent admission");
  }
  return value as WorkerObservation;
}

export async function runSystemMeasurementWorker(root: string, id: string): Promise<WorkerObservation> {
  if (!(SYSTEM_MEASURE_REQUIRED_PROBES as readonly string[]).includes(id)) throw new Error("Unknown worker obligation");
  const configuration = { ...DEFAULT_MEASURE_CONFIGURATION };
  const before = captureMeasurementIdentity(root, "offline-system");
  const contract = createSystemMeasureContract(root, configuration);
  const started = performance.now();
  const probe = await runSystemMeasurementProbe({ root, id, configuration });
  const generatedAt = new Date().toISOString();
  const durationMs = performance.now() - started;
  const after = captureMeasurementIdentity(root, "offline-system");
  const report = attachSystemMeasureLineage({ schemaVersion: SYSTEM_MEASURE_SCHEMA, suiteId: SYSTEM_MEASURE_SUITE,
    offline: true, generatedAt, durationMs,
    code: { commit: after.git.head === "unknown" ? null : after.git.head, dirty: after.git.dirty },
    environment: { node: process.version, platform: process.platform, arch: process.arch, timingClass: after.environmentDigest },
    configuration, probes: [probe], health: reportHealth([probe]), agentTaskBenefit: "UNKNOWN", gaps: [...SYSTEM_MEASURE_GAPS]
  }, { contract, before, after, execution: systemMeasureExecutionScope(root) });
  return { schemaVersion: WORKER_SCHEMA, generatedAt, durationMs, code: report.code, environment: report.environment,
    configuration, probe, gaps: report.gaps, lineage: report.lineage! };
}

/** Original envelopes survive aggregation byte-for-byte as JSON values, including reused observations. */
export function collectWorkerObservations(input: WorkerObservation[], options: SystemMeasureAdmissionOptions): WorkerCollection {
  const byId = new Map<string, WorkerObservation>();
  for (const value of input) {
    if (byId.has(value.probe.id)) throw new Error("Duplicate worker obligation");
    const worker = readWorkerObservation(value, { ...options, expectedProbeId: value.probe.id });
    byId.set(worker.probe.id, worker);
  }
  const workers = SYSTEM_MEASURE_REQUIRED_PROBES.flatMap(id => byId.has(id) ? [byId.get(id)!] : []);
  const first = [...workers].sort((a, b) => Date.parse(a.generatedAt) - Date.parse(b.generatedAt))[0];
  if (first && workers.some(worker => sha256([worker.code, worker.environment, worker.configuration, worker.lineage.execution]) !==
      sha256([first.code, first.environment, first.configuration, first.lineage.execution]))) throw new Error("Mixed worker provenance");
  const probes: MeasureProbe[] = SYSTEM_MEASURE_REQUIRED_PROBES.map(id => byId.get(id)?.probe ?? {
    id, fixtureDigest: options.expectedContract?.probes.find(probe => probe.id === id)?.fixtureDigest ?? sha256({ id, unavailable: true }),
    status: "UNAVAILABLE", metrics: [], evidence: { error: "No admitted worker observation" }
  });
  let report: WorkerCollection = { schemaVersion: SYSTEM_MEASURE_SCHEMA, suiteId: SYSTEM_MEASURE_SUITE, offline: true,
    // This is the oldest observation, not the current aggregation time. Resume cannot refresh it.
    generatedAt: first?.generatedAt ?? options.now ?? new Date().toISOString(), durationMs: workers.reduce((sum, worker) => sum + worker.durationMs, 0),
    code: first?.code ?? { commit: null, dirty: null }, environment: first?.environment ?? {
      node: process.version, platform: process.platform, arch: process.arch, timingClass: "unavailable"
    }, configuration: first?.configuration ?? { ...DEFAULT_MEASURE_CONFIGURATION },
    probes, health: reportHealth(probes), agentTaskBenefit: "UNKNOWN", gaps: [...new Set([...SYSTEM_MEASURE_GAPS, ...workers.flatMap(worker => worker.gaps)])],
    workerObservations: structuredClone(workers) };
  if (first) report = attachSystemMeasureLineage(report, {
    contract: first.lineage.contract, before: first.lineage.before, after: first.lineage.after, execution: first.lineage.execution
  }) as WorkerCollection;
  // Full roster expectations are independent. Never use a worker's embedded contract as the expectation.
  report.admission = admitSystemMeasurementReport(report, options);
  return report;
}

export function readWorkerCollection(value: unknown, options: SystemMeasureAdmissionOptions): WorkerCollection {
  const report = readSystemMeasureReport(value) as WorkerCollection;
  if (!Array.isArray(report.workerObservations) || report.workerObservations.length > SYSTEM_MEASURE_REQUIRED_PROBES.length) {
    throw new Error("Missing worker lineage");
  }
  const reconstructed = collectWorkerObservations(report.workerObservations, options);
  const { comparison: ignoredComparison, admission: ignoredAdmission, ...observed } = report;
  const { admission: ignoredRecomputed, ...expected } = reconstructed;
  void ignoredComparison; void ignoredAdmission; void ignoredRecomputed;
  if (sha256(observed) !== sha256(expected)) throw new Error("Aggregate diverged from original worker observations");
  return { ...report, admission: admitSystemMeasurementReport(report, options) };
}
