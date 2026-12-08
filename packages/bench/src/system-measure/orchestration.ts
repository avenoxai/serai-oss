import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertPlainPath, bytesDigest, DEFAULT_INVENTORY_LIMITS, inventoryStorage, readEvidenceBytes, StorageLedger, type InventoryLimits, type StorageInventory, type StoredFile } from "./storage.js";

export const ORCHESTRATION_SCHEMA = "serai.measure-orchestration.v2";
const STORAGE_SCHEMA = "serai.measure-orchestration-storage.v2";
const MANIFEST_LIMIT = 64 * 1024;
export interface OrchestrationBudget extends InventoryLimits {
  maxRuntimeMs: number; perJobTimeoutMs: number; maxStorageBytes: number; maxRuns: number; maxAgeMs: number;
  maxArtifactBytes: number; maxLogBytes: number;
}
export const DEFAULT_ORCHESTRATION_BUDGET: OrchestrationBudget = { ...DEFAULT_INVENTORY_LIMITS,
  maxRuntimeMs: 120_000, perJobTimeoutMs: 30_000, maxStorageBytes: 64 * 1024 * 1024,
  maxRuns: 14, maxAgeMs: 14 * 24 * 60 * 60 * 1000, maxArtifactBytes: 2 * 1024 * 1024, maxLogBytes: 64 * 1024 };
export interface MeasurementCommand { file: string; args: string[] }
export interface OrchestrationJob {
  id: string; command: MeasurementCommand;
  /** Independent current expectations, never supplied by the cached report. */
  validate: (value: unknown, exitCode: number) => { reusable: boolean };
}
export interface JobResult {
  id: string;
  status: "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "REUSED" | "UNAVAILABLE" | "CANCELLED" | "TIMEOUT" | "BUDGET";
  exitCode: number | null; startedAt: string | null; finishedAt: string | null; durationMs: number;
  artifact?: string; reusedFrom?: string; reason?: string;
}
export interface OrchestrationReport {
  schemaVersion: typeof ORCHESTRATION_SCHEMA; storageId: string; runId: string;
  startedAt: string; finishedAt: string | null; status: "RUNNING" | "COMPLETE" | "INCOMPLETE" | "CANCELLED";
  jobs: JobResult[]; files: Record<string, StoredFile>; inventory: Omit<StorageInventory, "entries"> & { entryCount: number };
  prunedRunIds: string[];
}
const safeName = (value: string) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(value);
const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
const stamp = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));
const jsonBytes = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const inventorySummary = ({ entries, ...rest }: StorageInventory) => ({ ...rest, entryCount: entries.length });
const VALID_RUN_STATUSES = new Set(["RUNNING", "COMPLETE", "INCOMPLETE", "CANCELLED"]);
const VALID_JOB_STATUSES = new Set([
  "PENDING", "RUNNING", "COMPLETED", "FAILED", "REUSED", "UNAVAILABLE", "CANCELLED", "TIMEOUT", "BUDGET"
]);
const REUSABLE_JOB_STATUSES = new Set(["COMPLETED", "FAILED", "REUSED"]);

export function orchestrationBudget(input: Partial<OrchestrationBudget> = {}): OrchestrationBudget {
  const budget = { ...DEFAULT_ORCHESTRATION_BUDGET, ...input };
  if (Object.entries(budget).some(([, value]) => !Number.isSafeInteger(value) || value < 1) ||
      budget.maxEntries > 100_000 || budget.maxDepth > 32 || budget.maxScanMs > 10_000 ||
      budget.maxRuns > 1000 || budget.maxArtifactBytes > 8 * 1024 * 1024 || budget.maxLogBytes > 1024 * 1024 ||
      budget.maxStorageBytes < MANIFEST_LIMIT * 2 + budget.maxArtifactBytes + budget.maxLogBytes) throw new Error("Invalid orchestration budget");
  return budget;
}

export function readStoredRun(value: unknown, storageId: string): OrchestrationReport {
  const row = value as OrchestrationReport | null;
  if (!row || row.schemaVersion !== ORCHESTRATION_SCHEMA || row.storageId !== storageId || !uuid(row.runId) ||
      !stamp(row.startedAt) || !(row.finishedAt === null || stamp(row.finishedAt)) || !Array.isArray(row.jobs) || row.jobs.length > 128 ||
      new Set(row.jobs.map(job => job?.id)).size !== row.jobs.length || !row.files || typeof row.files !== "object" || Array.isArray(row.files) ||
      Object.keys(row.files).length > 260 || !VALID_RUN_STATUSES.has(row.status)) throw new Error("Invalid run manifest");
  for (const [path, file] of Object.entries(row.files)) {
    if (!safeName(path) || path === "manifest.json" || !file || !Number.isSafeInteger(file.bytes) || file.bytes < 1 ||
        !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error("Invalid owned file");
  }
  for (const job of row.jobs) {
    if (!job || !safeName(job.id) || !VALID_JOB_STATUSES.has(job.status) ||
        !(job.exitCode === null || Number.isInteger(job.exitCode) && job.exitCode >= 0) ||
        !(job.startedAt === null || stamp(job.startedAt)) || !(job.finishedAt === null || stamp(job.finishedAt)) ||
        !Number.isFinite(job.durationMs) || job.durationMs < 0 || (job.artifact !== undefined && !Object.hasOwn(row.files, job.artifact))) {
      throw new Error("Invalid job manifest");
    }
  }
  return row;
}

function storageIdAt(stateDir: string): string | null {
  try { const marker = JSON.parse(readEvidenceBytes(join(stateDir, "storage.json"), 4096).toString());
    return marker.schemaVersion === STORAGE_SCHEMA && uuid(marker.storageId) ? marker.storageId : null;
  } catch { return null; }
}

/** All history work shares the bounded inventory; invalid/orphan runs remain counted. */
export function readOrchestrationHistory(stateDir: string, inventory: StorageInventory, deadline = performance.now() + 1000): OrchestrationReport[] {
  const storageId = storageIdAt(stateDir);
  if (!storageId) return [];
  const result: OrchestrationReport[] = [];
  for (const entry of inventory.entries) {
    if (performance.now() >= deadline) { inventory.status = "INCOMPLETE"; inventory.reason = "History deadline exceeded"; break; }
    const match = /^runs\/([a-f0-9-]{36})\/manifest\.json$/.exec(entry.path);
    if (!match || entry.kind !== "file" || entry.bytes > MANIFEST_LIMIT) continue;
    try {
      const run = readStoredRun(JSON.parse(readEvidenceBytes(join(stateDir, entry.path), MANIFEST_LIMIT).toString()), storageId);
      if (run.runId === match[1]) result.push(run);
    } catch { /* Orphan and foreign content stays outside deletion/reuse authority. */ }
  }
  return result.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

function lockStorage(stateDir: string): { storageId: string; release: () => void } {
  assertPlainPath(stateDir); mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const marker = join(stateDir, "storage.json");
  let storageId = storageIdAt(stateDir);
  if (!storageId) {
    if (existsSync(marker)) throw new Error("Unrecognized measurement storage");
    storageId = randomUUID(); writeFileSync(marker, jsonBytes({ schemaVersion: STORAGE_SCHEMA, storageId }), { flag: "wx", mode: 0o600 });
  }
  const lock = join(stateDir, "lock.json"); const token = randomUUID();
  let scope: string | null = null;
  try { if (process.platform === "linux") scope = `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}/${readlinkSync("/proc/self/ns/pid")}`; } catch { /* No automatic recovery without scope. */ }
  const owner = { token, pid: process.pid, host: hostname(), scope };
  const dead = (): boolean => {
    try { const old = JSON.parse(readEvidenceBytes(lock, 4096).toString());
      if (!scope || old.scope !== scope || old.host !== owner.host || !uuid(old.token) || !Number.isSafeInteger(old.pid) || old.pid < 1) return false;
      try { process.kill(old.pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    } catch { return false; }
  };
  try { writeFileSync(lock, jsonBytes(owner), { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !dead()) throw new Error("Storage ownership unavailable; inspect the recorded owner");
    const recovery = join(stateDir, "recovery.json");
    writeFileSync(recovery, jsonBytes(owner), { flag: "wx", mode: 0o600 });
    try {
      if (!dead()) throw new Error("Storage ownership changed during recovery");
      rmSync(lock); writeFileSync(lock, jsonBytes(owner), { flag: "wx", mode: 0o600 });
    } finally { rmSync(recovery); }
  }
  return { storageId, release: () => {
    try { if (JSON.parse(readEvidenceBytes(lock, 4096).toString()).token === token) rmSync(lock); } catch { /* Preserve a foreign lock. */ }
  } };
}

function runFootprint(inventory: StorageInventory, runId: string): number {
  const prefix = `runs/${runId}/`;
  return inventory.entries.filter(entry => entry.path.startsWith(prefix)).reduce((sum, entry) => sum + entry.bytes, 0);
}

function requiredRunReserve(inventory: StorageInventory, history: OrchestrationReport[], budget: OrchestrationBudget): number {
  const minimum = MANIFEST_LIMIT * 2 + budget.maxArtifactBytes + budget.maxLogBytes;
  const newestComplete = history.find(run => run.status === "COMPLETE");
  if (!newestComplete) return minimum;
  return Math.max(minimum, Math.ceil(runFootprint(inventory, newestComplete.runId) * 1.25));
}

function pruneOwnedRuns(stateDir: string, inventory: StorageInventory, history: OrchestrationReport[], budget: OrchestrationBudget,
  reserve: number, reserveEntries: number): string[] {
  if (inventory.status !== "COMPLETE") return [];
  const removed: string[] = [];
  const deadline = performance.now() + budget.maxScanMs;
  const runDirectories = inventory.entries.filter(entry => entry.kind === "directory" && /^runs\/[^/]+$/.test(entry.path)).length;
  const candidates: { run: OrchestrationReport; entries: StorageInventory["entries"]; expired: boolean }[] = [];
  for (const run of [...history].reverse()) {
    if (performance.now() >= deadline) { inventory.status = "INCOMPLETE"; inventory.reason = "Retention deadline exceeded"; break; }
    const prefix = `runs/${run.runId}/`;
    const entries = inventory.entries.filter(entry => entry.path.startsWith(prefix));
    const expected = new Set(["manifest.json", ...Object.keys(run.files)]);
    if (entries.length !== expected.size || entries.some(entry => entry.kind !== "file" || !expected.has(entry.path.slice(prefix.length)))) continue;
    let owned = true;
    for (const [name, file] of Object.entries(run.files)) {
      if (performance.now() >= deadline) { inventory.status = "INCOMPLETE"; inventory.reason = "Retention deadline exceeded"; return []; }
      try { const bytes = readEvidenceBytes(join(stateDir, prefix, name), 8 * 1024 * 1024);
        if (bytes.length !== file.bytes || bytesDigest(bytes) !== file.sha256) owned = false;
      } catch { owned = false; }
    }
    if (!owned) continue;
    candidates.push({ run, entries, expired: Date.now() - Date.parse(run.finishedAt ?? run.startedAt) > budget.maxAgeMs });
  }
  if (inventory.status !== "COMPLETE") return [];

  const selected = candidates.filter(candidate => candidate.expired);
  const selectedSet = new Set(selected);
  let plannedBytes = selected.reduce((sum, candidate) => sum + candidate.entries.reduce((total, entry) => total + entry.bytes, 0), 0);
  let plannedDirectories = selected.length;
  let plannedEntries = selected.reduce((sum, candidate) => sum + candidate.entries.length + 1, 0);
  for (const candidate of candidates) {
    if (selectedSet.has(candidate)) continue;
    if (runDirectories - plannedDirectories < budget.maxRuns && inventory.bytes - plannedBytes + reserve <= budget.maxStorageBytes &&
        inventory.entries.length - plannedEntries + reserveEntries < budget.maxEntries) break;
    selected.push(candidate);
    selectedSet.add(candidate);
    plannedDirectories++;
    plannedBytes += candidate.entries.reduce((sum, entry) => sum + entry.bytes, 0);
    plannedEntries += candidate.entries.length + 1;
  }
  const budgetCanBeMet = runDirectories - plannedDirectories < budget.maxRuns &&
    inventory.bytes - plannedBytes + reserve <= budget.maxStorageBytes &&
    inventory.entries.length - plannedEntries + reserveEntries < budget.maxEntries;
  const removals = budgetCanBeMet ? selected : selected.filter(candidate => candidate.expired);

  for (const { run, entries } of removals) {
    const prefix = `runs/${run.runId}/`;
    // Unlink only manifested, verified files. Never recursively erase a directory that may contain orphan/foreign content.
    for (const entry of entries) rmSync(join(stateDir, entry.path));
    inventory.bytes -= entries.reduce((sum, entry) => sum + entry.bytes, 0);
    const removedFiles = new Set(entries.map(entry => entry.path));
    inventory.entries = inventory.entries.filter(entry => !removedFiles.has(entry.path));
    try { rmdirSync(join(stateDir, "runs", run.runId)); }
    catch {
      // Keep the surviving directory counted. Unseen additions make the snapshot incomplete;
      // no new run may use the retention slot until a future complete inventory observes it.
      inventory.status = "INCOMPLETE"; inventory.reason = "Retention directory changed or could not be removed";
      return removed;
    }
    inventory.entries = inventory.entries.filter(entry => entry.path !== `runs/${run.runId}`);
    removed.push(run.runId);
  }
  return removed;
}

export async function executeMeasurementChild(command: MeasurementCommand, root: string, timeoutMs: number,
  maxOutputBytes: number, maxLogBytes: number, signal?: AbortSignal): Promise<{
    exitCode: number | null; reason?: "CANCELLED" | "TIMEOUT" | "BUDGET" | "UNAVAILABLE"; output: Buffer; stderr: Buffer;
  }> {
  if (process.platform === "win32") return { exitCode: null, reason: "UNAVAILABLE", output: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  const fixtureHome = mkdtempSync(join(tmpdir(), "serai-measure-child-"));
  mkdirSync(join(fixtureHome, "tmp"));
  const env = { PATH: process.env.PATH, HOME: fixtureHome, USERPROFILE: fixtureHome, TMPDIR: join(fixtureHome, "tmp"),
    XDG_CONFIG_HOME: join(fixtureHome, "config"), XDG_DATA_HOME: join(fixtureHome, "data"), XDG_CACHE_HOME: join(fixtureHome, "cache"),
    TZ: "UTC", LANG: "C.UTF-8", CI: "1", NO_COLOR: "1", SERAI_IGNORE_DOTENV: "1", SERAI_FORCE_DEMO: "1", SERAI_RUNTIME_MODE: "demo",
    ...(process.env.SERAI_TOKENIZER_FAST_ESTIMATE === "1" ? { SERAI_TOKENIZER_FAST_ESTIMATE: "1" } : {}) };
  const output: Buffer[] = []; const stderr: Buffer[] = []; let outputBytes = 0; let stderrBytes = 0;
  let reason: "CANCELLED" | "TIMEOUT" | "BUDGET" | "UNAVAILABLE" | undefined;
  let child: ReturnType<typeof spawn> | undefined; let killTimer: ReturnType<typeof setTimeout> | undefined;
  const kill = (sig: NodeJS.Signals) => { try { if (child?.pid) process.kill(-child.pid, sig); } catch { /* Departed process group. */ } };
  const stop = (why: typeof reason) => { if (reason) return; reason = why; kill("SIGTERM"); killTimer = setTimeout(() => kill("SIGKILL"), 250); };
  const abort = () => stop("CANCELLED"); let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (signal?.aborted) return { exitCode: null, reason: "CANCELLED", output: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    child = spawn(command.file, command.args, { cwd: root, env, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    signal?.addEventListener("abort", abort, { once: true }); if (signal?.aborted) abort();
    timer = setTimeout(() => stop("TIMEOUT"), Math.max(1, timeoutMs));
    child.stdout!.on("data", (chunk: Buffer) => {
      if (outputBytes < maxOutputBytes) output.push(Buffer.from(chunk.subarray(0, maxOutputBytes - outputBytes)));
      outputBytes += chunk.length; if (outputBytes > maxOutputBytes) stop("BUDGET");
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      if (stderrBytes < maxLogBytes) stderr.push(Buffer.from(chunk.subarray(0, maxLogBytes - stderrBytes)));
      stderrBytes += chunk.length;
    });
    const exitCode = await new Promise<number | null>(resolveExit => {
      child!.once("error", () => { reason ??= "UNAVAILABLE"; resolveExit(null); });
      child!.once("close", (code, sig) => { if (sig) reason ??= "UNAVAILABLE"; resolveExit(code); });
    });
    return { exitCode, ...(reason ? { reason } : {}), output: Buffer.concat(output), stderr: Buffer.concat(stderr) };
  } finally {
    if (timer) clearTimeout(timer); if (killTimer) clearTimeout(killTimer); if (reason) kill("SIGKILL");
    signal?.removeEventListener("abort", abort); rmSync(fixtureHome, { recursive: true, force: true });
  }
}

export async function runMeasurementOrchestration(options: {
  root: string; stateDir: string; jobs: OrchestrationJob[]; budget?: Partial<OrchestrationBudget>; resume?: boolean; signal?: AbortSignal;
  deadline?: number;
  /** Maximum number of distinct files that onFinalize will publish. */
  finalPublicationCount?: number;
  onFinalize?: (report: OrchestrationReport, publish: (name: string, value: unknown) => void) => Promise<void>;
}): Promise<OrchestrationReport> {
  const budget = orchestrationBudget(options.budget); const stateDir = resolve(options.stateDir);
  if (stateDir === resolve(options.root) || resolve(options.root).startsWith(`${stateDir}/`)) throw new Error("Storage cannot contain repository inputs");
  if (!options.jobs.length || options.jobs.length > 128 || new Set(options.jobs.map(job => job.id)).size !== options.jobs.length || options.jobs.some(job => !safeName(job.id))) {
    throw new Error("Invalid worker roster");
  }
  const finalPublicationCount = options.finalPublicationCount ?? 0;
  if (!Number.isSafeInteger(finalPublicationCount) || finalPublicationCount < 0 || finalPublicationCount > 260 ||
      (options.onFinalize !== undefined && options.finalPublicationCount === undefined)) {
    throw new Error("Final publication count must be declared");
  }
  const deadline = options.deadline ?? performance.now() + budget.maxRuntimeMs;
  const initial = inventoryStorage(stateDir, budget);
  if (initial.status !== "COMPLETE") throw new Error(`${initial.status}: ${initial.reason}`);
  const lock = lockStorage(stateDir);
  try {
    const inventory = inventoryStorage(stateDir, budget);
    const history = readOrchestrationHistory(stateDir, inventory, performance.now() + budget.maxScanMs);
    const reserve = requiredRunReserve(inventory, history, budget);
    // The new runs directory (when absent), run directory, manifest, every worker's
    // artifact and possible stderr file, final publications, and one atomic-write
    // temporary must all fit before retention is allowed to remove valid evidence.
    const reserveEntries = 4 + options.jobs.length * 2 + finalPublicationCount;
    const prunedRunIds = pruneOwnedRuns(stateDir, inventory, history, budget, reserve, reserveEntries);
    if (inventory.status !== "COMPLETE") throw new Error(`${inventory.status}: ${inventory.reason}`);
    const ledger = new StorageLedger(inventory.bytes, inventory.entries.length, budget.maxStorageBytes, budget.maxEntries);
    const retainedDirectories = inventory.entries.filter(entry => entry.kind === "directory" && /^runs\/[^/]+$/.test(entry.path)).length;
    if (retainedDirectories >= budget.maxRuns || ledger.bytes + reserve > budget.maxStorageBytes || ledger.entries + reserveEntries >= budget.maxEntries) {
      throw new Error("Storage budget unavailable; foreign and orphan content preserved");
    }
    const runId = randomUUID(); const runsDir = join(stateDir, "runs"); const runDir = join(runsDir, runId);
    // Inventory counts foreign links without following them; validate ancestors before allocating a run.
    assertPlainPath(runDir);
    if (existsSync(runsDir)) {
      if (!lstatSync(runsDir).isDirectory()) throw new Error("Run container is not a directory");
    } else { mkdirSync(runsDir); ledger.entries++; }
    mkdirSync(runDir); ledger.entries++;
    const report: OrchestrationReport = { schemaVersion: ORCHESTRATION_SCHEMA, storageId: lock.storageId, runId,
      startedAt: new Date().toISOString(), finishedAt: null, status: "RUNNING", files: {}, prunedRunIds, inventory: inventorySummary(inventory),
      jobs: options.jobs.map(job => ({ id: job.id, status: "PENDING", exitCode: null, startedAt: null, finishedAt: null, durationMs: 0 })) };
    let manifestBytes = 0;
    const persist = () => { const bytes = jsonBytes(report); if (bytes.length > MANIFEST_LIMIT) throw new Error("Manifest limit exceeded");
      ledger.write(join(runDir, "manifest.json"), bytes, manifestBytes); manifestBytes = bytes.length; };
    const publishBytes = (name: string, bytes: Buffer) => {
      if (!safeName(name) || name === "manifest.json") throw new Error("Invalid publication path");
      if (bytes.length > 8 * 1024 * 1024) throw new Error("Publication exceeds artifact read budget");
      report.files[name] = ledger.write(join(runDir, name), bytes, report.files[name]?.bytes ?? 0);
    };
    persist();
    const prunedRunIdSet = new Set(prunedRunIds);
    for (const job of options.jobs) {
      const result = report.jobs.find(row => row.id === job.id)!;
      if (options.signal?.aborted || performance.now() >= deadline - 5000) { result.status = options.signal?.aborted ? "CANCELLED" : "BUDGET"; persist(); continue; }
      let reused = false;
      if (options.resume !== false) for (const previous of history.filter(run => !prunedRunIdSet.has(run.runId))) {
        if (performance.now() >= deadline - 5000) break;
        const old = previous.jobs.find(row => row.id === job.id);
        if (!old || !REUSABLE_JOB_STATUSES.has(old.status) || !old.artifact || old.exitCode === null || !old.finishedAt) continue;
        try {
          const bytes = readEvidenceBytes(join(stateDir, "runs", previous.runId, old.artifact), budget.maxArtifactBytes);
          const file = previous.files[old.artifact]!;
          if (bytes.length !== file.bytes || bytesDigest(bytes) !== file.sha256 || !job.validate(JSON.parse(bytes.toString()), old.exitCode).reusable) continue;
          publishBytes(`worker-${job.id}.json`, bytes);
          Object.assign(result, old, { status: "REUSED", artifact: `worker-${job.id}.json`, reusedFrom: old.reusedFrom ?? previous.runId });
          reused = true; break;
        } catch { /* Recompute corrupt, changed, stale or unowned evidence; never restamp it. */ }
      }
      if (reused) { persist(); continue; }
      result.status = "RUNNING"; result.startedAt = new Date().toISOString(); persist();
      const started = performance.now();
      const child = await executeMeasurementChild(job.command, options.root, Math.min(budget.perJobTimeoutMs, deadline - performance.now() - 5000),
        Math.min(budget.maxArtifactBytes, Math.max(1, budget.maxStorageBytes - ledger.bytes - MANIFEST_LIMIT * 2 - budget.maxLogBytes)), budget.maxLogBytes, options.signal);
      result.finishedAt = new Date().toISOString(); result.durationMs = performance.now() - started; result.exitCode = child.exitCode;
      result.status = child.reason ?? "UNAVAILABLE";
      if (child.stderr.length) publishBytes(`worker-${job.id}.stderr.log`, child.stderr);
      if (!child.reason && child.exitCode !== null) {
        try {
          const validation = job.validate(JSON.parse(child.output.toString()), child.exitCode);
          publishBytes(`worker-${job.id}.json`, child.output); result.artifact = `worker-${job.id}.json`;
          result.status = validation.reusable ? child.exitCode === 0 ? "COMPLETED" : "FAILED" : "UNAVAILABLE";
        } catch { result.reason = "Worker evidence unavailable or failed admission"; }
      }
      persist();
    }
    report.status = options.signal?.aborted ? "CANCELLED" : report.jobs.every(job => REUSABLE_JOB_STATUSES.has(job.status)) ? "COMPLETE" : "INCOMPLETE";
    const finalPublications = new Set<string>();
    try { await options.onFinalize?.(report, (name, value) => {
      finalPublications.add(name);
      if (finalPublications.size > finalPublicationCount) throw new Error("Final publication count exceeded");
      publishBytes(name, jsonBytes(value));
    }); }
    catch (error) { report.status = "INCOMPLETE"; report.jobs.forEach(job => { job.reason ??= `Final publication failed: ${error instanceof Error ? error.message : "unknown error"}`; }); }
    const finalInventory = inventoryStorage(stateDir, budget); report.inventory = inventorySummary(finalInventory);
    const finalRunDirectories = finalInventory.entries.filter(entry => entry.kind === "directory" && /^runs\/[^/]+$/.test(entry.path)).length;
    if (finalInventory.status !== "COMPLETE" || finalInventory.bytes > budget.maxStorageBytes || finalRunDirectories > budget.maxRuns ||
        performance.now() > deadline) report.status = "INCOMPLETE";
    report.finishedAt = new Date().toISOString(); persist();
    return report;
  } finally { lock.release(); }
}
