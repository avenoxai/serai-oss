import { existsSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "@serai/core";
import { captureMeasurementIdentity } from "../measurement-identity.js";
import { compareSystemMeasurementLineage, type SystemMeasureAdmissionOptions } from "./admission.js";
import { createSystemMeasureContract, SYSTEM_MEASURE_REQUIRED_PROBES } from "./contract.js";
import { DEFAULT_MEASURE_CONFIGURATION, systemMeasureExitCode } from "./run.js";
import { collectWorkerObservations, readWorkerCollection, readWorkerObservation, type WorkerCollection, type WorkerObservation } from "./worker.js";
import { orchestrationBudget, readOrchestrationHistory, runMeasurementOrchestration, type OrchestrationBudget, type OrchestrationReport } from "./orchestration.js";
import { bytesDigest, inventoryStorage, readEvidenceBytes } from "./storage.js";
import { readNativeSystemEvalArtifact, readSystemMeasureFile, type NativeSystemEvalArtifact } from "./report-reader.js";

const FRESHNESS_MS = 6 * 60 * 60 * 1000;
export interface ContinuousResult {
  action: "measured" | "none" | "unavailable"; exitCode: number;
  inventory: ReturnType<typeof inventoryStorage>;
  report?: WorkerCollection; execution?: OrchestrationReport;
  coverage: Array<{ id: string; status: "CURRENT" | "OVERDUE" | "UNAVAILABLE"; observedAt: string | null; observedStatus?: WorkerObservation["probe"]["status"] }>;
  nativeArtifact?: NativeSystemEvalArtifact;
  reason?: string;
}

export function currentMeasurementExpectations(root: string, maxAgeMs = FRESHNESS_MS): SystemMeasureAdmissionOptions {
  return { expectedContract: createSystemMeasureContract(root, DEFAULT_MEASURE_CONFIGURATION),
    expectedIdentity: captureMeasurementIdentity(root, "offline-system"), now: new Date().toISOString(), maxAgeMs };
}

function storedWorker(stateDir: string, run: OrchestrationReport, id: string, budget: OrchestrationBudget, expected: SystemMeasureAdmissionOptions) {
  const job = run.jobs.find(job => job.id === id);
  if (!job?.artifact || !["COMPLETED", "FAILED", "REUSED"].includes(job.status)) throw new Error("No closed worker observation");
  const bytes = readEvidenceBytes(join(stateDir, "runs", run.runId, job.artifact), budget.maxArtifactBytes);
  const file = run.files[job.artifact]!;
  if (bytesDigest(bytes) !== file.sha256 || bytes.length !== file.bytes) throw new Error("Stored worker changed");
  const worker = readWorkerObservation(JSON.parse(bytes.toString()), { ...expected, expectedProbeId: id });
  if (worker.probe.status === "UNAVAILABLE" || job.exitCode !== (worker.probe.status === "FAIL" ? 1 : 0)) throw new Error("Unusable worker outcome");
  return worker;
}

/** Status is read-only and scans at most the configured inventory, including orphan entries. */
export function inspectContinuousMeasurements(root: string, stateDir: string, input: Partial<OrchestrationBudget> = {}): ContinuousResult {
  const budget = orchestrationBudget(input); const inventory = inventoryStorage(stateDir, budget);
  const history = readOrchestrationHistory(stateDir, inventory, performance.now() + budget.maxScanMs);
  const coverage: ContinuousResult["coverage"] = SYSTEM_MEASURE_REQUIRED_PROBES.map(id => ({ id, status: "UNAVAILABLE", observedAt: null }));
  if (inventory.status !== "COMPLETE") return { action: "unavailable", exitCode: 2, inventory, coverage, reason: inventory.reason };
  const runDirectories = inventory.entries.filter(entry => entry.kind === "directory" && /^runs\/[^/]+$/.test(entry.path)).length;
  if (inventory.bytes > budget.maxStorageBytes || runDirectories > budget.maxRuns) {
    return { action: "unavailable", exitCode: 2, inventory, coverage, reason: "Inventory exceeds storage or retention budget; foreign and orphan content preserved" };
  }
  let expected: SystemMeasureAdmissionOptions;
  try { expected = currentMeasurementExpectations(root); }
  catch { return { action: "unavailable", exitCode: 2, inventory, coverage, reason: "Current measurement inputs unavailable" }; }
  const deadline = performance.now() + budget.maxScanMs;
  const selected = new Map<string, WorkerObservation>();
  for (const row of coverage) for (const run of history) {
    if (performance.now() >= deadline) { inventory.status = "INCOMPLETE"; inventory.reason = "Evidence inspection deadline exceeded"; break; }
    try {
      const worker = storedWorker(stateDir, run, row.id, budget, { ...expected, maxAgeMs: Number.MAX_SAFE_INTEGER });
      row.observedAt = worker.generatedAt; row.observedStatus = worker.probe.status; selected.set(row.id, worker);
      row.status = Date.parse(expected.now!) - Date.parse(worker.generatedAt) > FRESHNESS_MS ? "OVERDUE" : "CURRENT";
      break;
    } catch { /* Keep searching only within the bounded snapshot. */ }
  }
  let report: WorkerCollection | undefined;
  const currentWorkers = SYSTEM_MEASURE_REQUIRED_PROBES.flatMap(id => selected.has(id) ? [selected.get(id)!] : []);
  for (const run of history) {
    if (performance.now() >= deadline) { inventory.status = "INCOMPLETE"; inventory.reason = "Evidence inspection deadline exceeded"; break; }
    if (!run.files["system.json"] || run.status !== "COMPLETE") continue;
    try {
      const bytes = readEvidenceBytes(join(stateDir, "runs", run.runId, "system.json"), 8 * 1024 * 1024);
      if (bytesDigest(bytes) !== run.files["system.json"].sha256 || bytes.length !== run.files["system.json"].bytes) continue;
      const candidate = readWorkerCollection(JSON.parse(bytes.toString()), expected);
      if (candidate.admission?.status === "ADMITTED" && sha256(candidate.workerObservations) === sha256(currentWorkers)) { report = candidate; break; }
    } catch { /* Missing finalization cannot make due inspection successful. */ }
  }
  const complete = inventory.status === "COMPLETE" && coverage.every(row => row.status === "CURRENT") && report !== undefined;
  if (!report && inventory.status === "COMPLETE" && coverage.every(row => row.status === "CURRENT") && performance.now() < deadline) {
    report = collectWorkerObservations(currentWorkers, expected);
  }
  const observedExit = report ? systemMeasureExitCode(report) : 2;
  const currentFailure = coverage.some(row => row.status === "CURRENT" && row.observedStatus === "FAIL");
  return { action: complete ? "none" : "unavailable", exitCode: currentFailure || observedExit === 1 ? 1 : !complete || report?.comparison?.lineage?.comparability === "BREAK" ? 2 : observedExit,
    inventory, coverage, ...(report ? { report } : {}), ...(!complete && report ? { reason: "Latest worker observations require a new aggregate" } : {}) };
}

export async function runContinuousMeasurements(options: {
  root: string; stateDir: string; budget?: Partial<OrchestrationBudget>; resume?: boolean; signal?: AbortSignal;
  baseline?: string; nativeArtifact?: string; deadline?: number;
}): Promise<ContinuousResult> {
  const budget = orchestrationBudget(options.budget); const deadline = options.deadline ?? performance.now() + budget.maxRuntimeMs;
  const baseline = options.baseline ? readSystemMeasureFile(options.baseline) : undefined;
  const expected = currentMeasurementExpectations(options.root);
  const nativeArtifact = options.nativeArtifact ? readNativeSystemEvalArtifact(options.nativeArtifact) : undefined;
  const entry = join(options.root, "packages/bench/dist/system-measure/worker-cli.js");
  if (!existsSync(entry)) throw new Error("Build core and bench before running measurement workers");
  let report: WorkerCollection | undefined;
  const execution = await runMeasurementOrchestration({ ...options, budget, deadline,
    finalPublicationCount: nativeArtifact ? 2 : 1,
    jobs: SYSTEM_MEASURE_REQUIRED_PROBES.map(id => ({ id, command: { file: process.execPath, args: [entry, "--root", options.root, "--probe", id] },
      validate: (value, exitCode) => {
        const worker = readWorkerObservation(value, { ...expected, now: new Date().toISOString(), expectedProbeId: id });
        if (exitCode !== (worker.probe.status === "FAIL" ? 1 : worker.probe.status === "UNAVAILABLE" ? 2 : 0)) throw new Error("Worker exit contradicts evidence");
        return { reusable: worker.probe.status !== "UNAVAILABLE" };
      } })),
    onFinalize: async (run, publish) => {
      const current = currentMeasurementExpectations(options.root);
      const workers: WorkerObservation[] = [];
      for (const id of SYSTEM_MEASURE_REQUIRED_PROBES) {
        try { workers.push(storedWorker(options.stateDir, run, id, budget, current)); } catch { /* Missing/changed worker becomes explicit UNAVAILABLE. */ }
      }
      report = collectWorkerObservations(workers, current);
      if (baseline) {
        const { comparison, ...lineage } = compareSystemMeasurementLineage(baseline, report);
        report.comparison = { ...comparison, lineage };
      }
      readWorkerCollection(report, current);
      publish("system.json", report);
      if (nativeArtifact) publish("native-system-eval.json", nativeArtifact);
      if (report.admission?.status !== "ADMITTED") run.status = "INCOMPLETE";
    }
  });
  const inventory = inventoryStorage(options.stateDir, budget);
  const coverage = SYSTEM_MEASURE_REQUIRED_PROBES.map(id => {
    const worker = report?.workerObservations.find(worker => worker.probe.id === id);
    return { id, status: worker ? "CURRENT" as const : "UNAVAILABLE" as const, observedAt: worker?.generatedAt ?? null,
      ...(worker ? { observedStatus: worker.probe.status } : {}) };
  });
  const observedExit = report ? systemMeasureExitCode(report) : 2;
  return { action: "measured", inventory, execution, coverage, ...(report ? { report } : {}),
    ...(nativeArtifact ? { nativeArtifact } : {}),
    exitCode: observedExit === 1 ? 1 : execution.status !== "COMPLETE" || inventory.status !== "COMPLETE" ||
      report?.admission?.status !== "ADMITTED" || report.comparison?.lineage?.comparability === "BREAK" ? 2 : observedExit };
}
