import { fork, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { metric, type MeasureMetric, type MeasureProbe } from "./report.js";
import type { SystemMeasureProbeContract } from "./contract.js";
import {
  expectedLoadReceipts, loadLedger, storeLoadFixtureDigest, validateStoreLoadConfiguration,
  type StoreLoadConfiguration, type StoreLoadKind
} from "./load-fixture.js";
import type { LoadProcessCosts, LoadSample, LoadWorkerResult } from "./load-worker.js";

export { DEFAULT_STORE_LOAD_CONFIGURATION, validateStoreLoadConfiguration, type StoreLoadConfiguration } from "./load-fixture.js";

export interface LoadStorageFile { name: string; bytes: number; allocatedBytes: number | null }
export interface LoadStorageObservation {
  phase: "seeding" | "seeded" | "running" | "held-open" | "after-close" | "verified";
  offsetMs: number;
  files: LoadStorageFile[];
  vanishedFiles: number;
}
export interface StoreLoadEvidence {
  version: "store-load-observation.v1";
  entry: "built";
  completion: "complete" | "unavailable";
  workers: LoadWorkerResult[];
  processCosts: Array<{ role: LoadWorkerResult["role"]; writer: number; costs: LoadProcessCosts }>;
  storage: LoadStorageObservation[];
  coordinator: { wallMs: number; cpuUserMs: number; cpuSystemMs: number; sampledRssPeakBytes: number };
  limits: string[];
  unavailable?: { stage: string; reason: string };
}

const LIMITS = [
  "Offline deterministic receipt fixture through appendReceipt and snapshot/filter/serialize; not live traffic, indexed SQL reads, all-domain scale or engine optimization.",
  "Seed is actual durable append work and is measured separately; every writer opens the same mature file before a common start barrier.",
  "Operation wall time includes backend lock waits. Snapshot reads are each writer's projection after its own preceding append, not a global freshness guarantee.",
  "Contended operation samples are correlated. Nearest-rank p50/p95/p99 are descriptive and informational; they provide no IID confidence or release gate.",
  "Storage is sampled logical file length, including SQLite WAL/SHM and all fixture sidecars. The observed maximum uses non-atomic file scans; peaks between scans can be missed. Allocated file blocks are separate evidence where available.",
  "Per-operation resource sampling/fixture construction is outside append timing and inside phase CPU/wall time. Child total CPU includes module startup/open/close; OS max RSS includes startup.",
  "Sum of worker RSS maxima is an upper bound on simultaneous worker RSS, not measured aggregate resident memory. Coordinator RSS is sampled; child and coordinator sharing is not deduplicated.",
  "Every worker uses the built fixture entrypoint and the requested repository's core package. Missing builds are unavailable; no source/tsx fallback changes startup or resource costs.",
  "No checkpoint tuning, filesystem cache eviction, crash/fsync durability claim, provider calls, HOME reuse, or persistent worker is involved."
];

const ms = (started: bigint) => Number(process.hrtime.bigint() - started) / 1e6;

/** Fixture directory only. A disappearing lock/WAL file is recorded, never treated as a measured zero. */
export function observeLoadStorage(directory: string, phase: LoadStorageObservation["phase"], offsetMs: number): LoadStorageObservation {
  const files: LoadStorageFile[] = [];
  let vanishedFiles = 0;
  const visit = (relative: string) => {
    let entries;
    try { entries = readdirSync(join(directory, relative), { withFileTypes: true }); }
    catch (error) {
      if ((error as { code?: string }).code === "ENOENT") { vanishedFiles++; return; }
      throw error;
    }
    for (const entry of entries) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { visit(name); continue; }
      if (!entry.isFile()) throw new Error("Unexpected non-file in disposable store fixture");
      try {
        const info = statSync(join(directory, name));
        files.push({ name, bytes: info.size, allocatedBytes: Number.isFinite(info.blocks) ? info.blocks * 512 : null });
      } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") { vanishedFiles++; continue; }
        throw error;
      }
    }
  };
  visit("");
  return { phase, offsetMs, files: files.sort((left, right) => left.name.localeCompare(right.name)), vanishedFiles };
}

/** Overlapping CALL intervals include time blocked on a backend lock; this is not parallel SQL commit execution. */
export function observedAppendOverlap(samples: readonly LoadSample[]): number {
  const edges = samples.filter(sample => sample.operation === "append" && sample.durationMs > 0).flatMap(sample => [
    { at: sample.startOffsetMs, change: 1 }, { at: sample.startOffsetMs + sample.durationMs, change: -1 }
  ]).sort((left, right) => left.at - right.at || left.change - right.change);
  let active = 0, peak = 0;
  for (const edge of edges) { active += edge.change; peak = Math.max(peak, active); }
  return peak;
}

type MetricDescriptor = readonly [string, MeasureMetric["unit"], MeasureMetric["direction"], number];
function descriptors(configuration: StoreLoadConfiguration): MetricDescriptor[] {
  const appends = configuration.writers * configuration.operationsPerWriter;
  const reads = configuration.writers * Math.floor(configuration.operationsPerWriter / configuration.readEvery);
  return [
    ["seed.open_and_append", "ms", "informational", 1],
    ...(["p50", "p95", "p99"] as const).map(q => [`append.${q}`, "ms", "informational", appends] as const),
    ...(["p50", "p95", "p99"] as const).map(q => [`snapshot.${q}`, "ms", "informational", reads] as const),
    ["burst_wall", "ms", "informational", 1], ["coordinator_wall", "ms", "informational", 1],
    ["writer_phase_cpu", "ms", "informational", configuration.writers],
    ["child_total_cpu", "ms", "informational", configuration.writers + 2], ["coordinator_cpu", "ms", "informational", 1],
    ["worker_rss_maxima_sum", "bytes", "informational", configuration.writers],
    ["storage.observed_peak_total", "bytes", "informational", 1], ["storage.live_total", "bytes", "informational", 1],
    ["storage.closed_total", "bytes", "informational", 1], ["storage.live_main", "bytes", "informational", 1],
    ["storage.live_wal", "bytes", "informational", 1], ["storage.live_shm", "bytes", "informational", 1],
    ["append.overlap_peak", "count", "informational", appends], ["snapshot.rows", "count", "informational", reads],
    ["snapshot.serialized_bytes", "bytes", "informational", reads], ["operation.errors", "count", "lower", appends + reads],
    ["roundtrip_receipts", "count", "higher", expectedLoadReceipts(configuration)],
    ["valid_roundtrip", "ratio", "higher", expectedLoadReceipts(configuration)]
  ];
}

export function storeLoadProbeContract(kind: StoreLoadKind, configuration: StoreLoadConfiguration): SystemMeasureProbeContract {
  validateStoreLoadConfiguration(configuration);
  return { id: `store.load.${kind}`, estimator: "descriptive-nearest-rank-correlated-load.v1",
    boundary: "built-node-disposable-mature-ledger-multiprocess-append-and-snapshot-filter-serialize",
    fixtureDigest: storeLoadFixtureDigest(kind, configuration),
    cohort: ["seed", ...Array.from({ length: configuration.writers }, (_, writer) => `writer.${writer}`), "verify"],
    metrics: descriptors(configuration).map(([id, unit, direction, samples]) => {
      const { value: ignored, ...definition } = metric(id, 0, unit, direction, samples); void ignored;
      return definition;
    }) };
}

function requireObservation(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(`Invalid store load observation: ${detail}`);
}
const nonnegative = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const count = (value: unknown): value is number => nonnegative(value) && Number.isInteger(value);
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const cpuTotal = (costs: { cpuUserMs: number; cpuSystemMs: number }) => costs.cpuUserMs + costs.cpuSystemMs;
const storageTotal = (observation: LoadStorageObservation) => observation.files.reduce((sum, file) => sum + file.bytes, 0);

/** Admission reuses this raw-observation reducer; report metrics/status do not supply their own authority. */
export function recomputeStoreLoadObservation(kind: StoreLoadKind, configuration: StoreLoadConfiguration, value: unknown): Pick<MeasureProbe, "metrics" | "status"> {
  validateStoreLoadConfiguration(configuration);
  const evidence = value as StoreLoadEvidence;
  requireObservation(record(evidence) && evidence.version === "store-load-observation.v1" && evidence.entry === "built" &&
    ["complete", "unavailable"].includes(evidence.completion), "version/entry/completion");
  requireObservation(Array.isArray(evidence.workers) && Array.isArray(evidence.processCosts) && Array.isArray(evidence.storage), "raw evidence arrays");
  if (evidence.completion === "unavailable" || evidence.unavailable !== undefined) {
    requireObservation(record(evidence.unavailable) && typeof evidence.unavailable.stage === "string" && evidence.unavailable.stage.length > 0 &&
      typeof evidence.unavailable.reason === "string" && evidence.unavailable.reason.length > 0, "unavailable reason");
  }
  requireObservation(record(evidence.coordinator) && [evidence.coordinator.wallMs, evidence.coordinator.cpuUserMs,
    evidence.coordinator.cpuSystemMs, evidence.coordinator.sampledRssPeakBytes].every(nonnegative), "coordinator costs");
  requireObservation(evidence.workers.length <= configuration.writers + 2 && evidence.processCosts.length <= configuration.writers + 2, "process roster size");
  requireObservation(Array.isArray(evidence.limits) && evidence.limits.every(limit => typeof limit === "string"), "measurement limits");
  const expectedRoles = new Set(["seed.-1", ...Array.from({ length: configuration.writers }, (_, writer) => `writer.${writer}`), "verify.-1"]);
  const observedRoles = new Set<string>();
  for (const worker of evidence.workers) {
    requireObservation(record(worker), "worker shape");
    const key = `${worker.role}.${worker.writer}`;
    requireObservation(expectedRoles.has(key) && !observedRoles.has(key), "worker identity"); observedRoles.add(key);
    requireObservation(nonnegative(worker.openMs) && record(worker.resources) && Object.keys(worker.resources).sort().join(",") ===
      "cpuSystemMs,cpuUserMs,processMaxRssBytes,sampledHeapPeakBytes,sampledRssPeakBytes,wallMs" &&
      Object.values(worker.resources).every(nonnegative) && count(worker.completedReceipts) && Array.isArray(worker.samples), "worker resources/counts");
    requireObservation(worker.capabilities?.backendKind === kind && typeof worker.capabilities.approvalReservationAtomicity === "string", "backend identity");
    const seenSamples = new Set<string>();
    for (const sample of worker.samples) {
      requireObservation(record(sample), "sample shape");
      const identity = `${sample.operation}.${sample.index}`;
      requireObservation(worker.role === "writer" && sample.writer === worker.writer && count(sample.index) && sample.index < configuration.operationsPerWriter &&
        ["append", "snapshot"].includes(sample.operation) && !seenSamples.has(identity), "sample roster");
      seenSamples.add(identity);
      requireObservation(sample.ledger === loadLedger(configuration, worker.writer, sample.index) && nonnegative(sample.startOffsetMs) && nonnegative(sample.durationMs) &&
        ["ok", "error"].includes(sample.outcome), "sample identity/timing");
      if (sample.operation === "snapshot") {
        requireObservation((sample.index + 1) % configuration.readEvery === 0, "snapshot schedule");
        if (sample.outcome === "ok") requireObservation(count(sample.rows) && count(sample.serializedBytes), "snapshot measured rows/bytes");
      }
      if (sample.outcome === "error") requireObservation(typeof sample.errorType === "string" && sample.errorType.length > 0, "error identity");
    }
    if (worker.role === "writer") {
      requireObservation(worker.samples.filter(sample => sample.operation === "append").length === configuration.operationsPerWriter &&
        worker.samples.filter(sample => sample.operation === "snapshot").length === Math.floor(configuration.operationsPerWriter / configuration.readEvery), "missing operation samples");
      requireObservation(worker.completedReceipts === worker.samples.filter(sample => sample.operation === "append" && sample.outcome === "ok").length, "completed append count");
      const order = Array.from({ length: configuration.operationsPerWriter }, (_, index) =>
        [`append.${index}`, ...((index + 1) % configuration.readEvery === 0 ? [`snapshot.${index}`] : [])]).flat();
      requireObservation(worker.samples.map(sample => `${sample.operation}.${sample.index}`).join(",") === order.join(","), "operation order");
      requireObservation(worker.samples.every((sample, index) => index === 0 || sample.startOffsetMs >=
        worker.samples[index - 1]!.startOffsetMs + worker.samples[index - 1]!.durationMs), "same-writer intervals overlap");
    } else requireObservation(worker.samples.length === 0, "unexpected seed/verify operation samples");
    requireObservation(worker.role === "verify" ? record(worker.verification) && worker.completedReceipts === 0 : worker.verification === undefined, "verification role");
  }
  const observedCosts = new Set<string>();
  for (const row of evidence.processCosts) {
    requireObservation(record(row), "process cost shape");
    const key = `${row.role}.${row.writer}`;
    requireObservation(observedRoles.has(key) && !observedCosts.has(key) && record(row.costs) &&
      [row.costs.cpuUserMs, row.costs.cpuSystemMs, row.costs.maxRssBytes].every(nonnegative), "process cost roster");
    observedCosts.add(key);
  }
  const seed = evidence.workers.find(worker => worker.role === "seed");
  const verified = evidence.workers.find(worker => worker.role === "verify")?.verification;
  if (seed) requireObservation(seed.completedReceipts === configuration.seedReceipts, "mature seed was not completed");
  requireObservation(evidence.workers.every(worker => worker.role === "seed") || seed, "mature seed evidence missing");
  let verifiedComplete = false;
  if (verified) {
    requireObservation(verified.expectedReceipts === expectedLoadReceipts(configuration) &&
    [verified.observedReceipts, verified.missing, verified.unexpected, verified.duplicates, verified.altered].every(count) &&
    typeof verified.validChains === "boolean" && typeof verified.complete === "boolean" && record(verified.ledgerCounts) &&
    Object.values(verified.ledgerCounts).every(count), "reopen verification");
    requireObservation(Object.values(verified.ledgerCounts).reduce((sum, value) => sum + value, 0) === verified.observedReceipts, "replayed ledger counts");
    verifiedComplete = verified.observedReceipts === verified.expectedReceipts && verified.missing === 0 && verified.unexpected === 0 &&
    verified.duplicates === 0 && verified.altered === 0 && verified.validChains;
    requireObservation(verified.complete === verifiedComplete, "verification verdict contradiction");
  }
  if (verified && verifiedComplete) {
    const ledgerCounts: Record<string, number> = {};
    const add = (writer: number, index: number) => {
      const key = `session_store_load_${loadLedger(configuration, writer, index)}`;
      ledgerCounts[key] = (ledgerCounts[key] ?? 0) + 1;
    };
    for (let index = 0; index < configuration.seedReceipts; index++) add(-1, index);
    for (let writer = 0; writer < configuration.writers; writer++) {
      for (let index = 0; index < configuration.operationsPerWriter; index++) add(writer, index);
    }
    requireObservation(Object.keys(verified.ledgerCounts).length === Object.keys(ledgerCounts).length &&
      Object.entries(ledgerCounts).every(([key, n]) => verified.ledgerCounts[key] === n), "verified skew/cohort mismatch");
  }
  for (const sample of evidence.storage) {
    requireObservation(record(sample) && ["seeding", "seeded", "running", "held-open", "after-close", "verified"].includes(sample.phase) &&
      nonnegative(sample.offsetMs) && count(sample.vanishedFiles) && Array.isArray(sample.files), "storage sample");
    const names = new Set<string>();
    for (const file of sample.files) {
      requireObservation(record(file) && typeof file.name === "string" && file.name.length > 0 && !file.name.startsWith("/") && !file.name.split("/").includes("..") &&
        !names.has(file.name) && count(file.bytes) && (file.allocatedBytes === null || count(file.allocatedBytes)), "storage file");
      names.add(file.name);
    }
  }
  const samples = evidence.workers.flatMap(worker => worker.samples);
  const errors = samples.filter(sample => sample.outcome !== "ok").length;
  // A later missing worker cannot erase an already observed operation/replay failure.
  // Present results are complete worker records, even when the overall roster is partial.
  if (evidence.completion === "unavailable") return { status: errors > 0 || verified && !verifiedComplete ? "FAIL" : "UNAVAILABLE", metrics: [] };
  requireObservation(evidence.workers.length === configuration.writers + 2 && evidence.processCosts.length === configuration.writers + 2 &&
    seed && verified, "completed process roster");
  const live = evidence.storage.filter(sample => sample.phase === "held-open");
  const closed = evidence.storage.filter(sample => sample.phase === "after-close");
  requireObservation(live.length === 1 && closed.length === 1 && live[0]!.vanishedFiles === 0 && closed[0]!.vanishedFiles === 0, "complete live/closed storage boundaries");
  const main = kind === "sqlite" ? "hub.sqlite" : "hub.jsonl";
  requireObservation([live[0]!, closed[0]!].every(sample => sample.files.some(file => file.name === main && file.bytes > 0)), "main store bytes missing");
  if (kind === "sqlite") requireObservation(["hub.sqlite-wal", "hub.sqlite-shm"].every(name => live[0]!.files.some(file => file.name === name)), "live WAL/SHM bytes missing");
  const writes = samples.filter(sample => sample.operation === "append");
  const reads = samples.filter(sample => sample.operation === "snapshot");
  const quantile = (series: LoadSample[], q: number) => [...series].sort((a, b) => a.durationMs - b.durationMs)[Math.ceil(series.length * q) - 1]!.durationMs;
  const overlap = observedAppendOverlap(samples);
  const values: Record<string, number> = {
    "seed.open_and_append": seed.openMs + seed.resources.wallMs,
    ...Object.fromEntries(([0.5, 0.95, 0.99] as const).flatMap(q => [[`append.p${q * 100}`, quantile(writes, q)], [`snapshot.p${q * 100}`, quantile(reads, q)]])),
    burst_wall: Math.max(...samples.map(sample => sample.startOffsetMs + sample.durationMs)) - Math.min(...samples.map(sample => sample.startOffsetMs)),
    coordinator_wall: evidence.coordinator.wallMs,
    writer_phase_cpu: evidence.workers.filter(worker => worker.role === "writer").reduce((sum, worker) => sum + cpuTotal(worker.resources), 0),
    child_total_cpu: evidence.processCosts.reduce((sum, row) => sum + cpuTotal(row.costs), 0), coordinator_cpu: cpuTotal(evidence.coordinator),
    worker_rss_maxima_sum: evidence.processCosts.filter(row => row.role === "writer").reduce((sum, row) => sum + row.costs.maxRssBytes, 0),
    "storage.observed_peak_total": Math.max(...evidence.storage.map(storageTotal)), "storage.live_total": storageTotal(live[0]!),
    "storage.closed_total": storageTotal(closed[0]!),
    ...Object.fromEntries([["main", main], ["wal", `${main}-wal`], ["shm", `${main}-shm`]].map(([id, name]) => [`storage.live_${id}`, live[0]!.files.find(file => file.name === name)?.bytes ?? 0])),
    "append.overlap_peak": overlap, "snapshot.rows": reads.reduce((sum, sample) => sum + (sample.rows ?? 0), 0),
    "snapshot.serialized_bytes": reads.reduce((sum, sample) => sum + (sample.serializedBytes ?? 0), 0), "operation.errors": errors,
    roundtrip_receipts: verified.observedReceipts, valid_roundtrip: verifiedComplete ? 1 : 0
  };
  return { status: errors > 0 || !verifiedComplete ? "FAIL" : configuration.writers > 1 && overlap < 2 ? "UNAVAILABLE" : "PASS",
    metrics: descriptors(configuration).map(([id, unit, direction, n]) => metric(id, values[id]!, unit, direction, n)) };
}

interface Deferred<T> { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void }
interface LoadClient {
  child: ChildProcess;
  ready: Deferred<void>;
  result: Deferred<LoadWorkerResult>;
  closed: Deferred<void>;
  exited: Deferred<void>;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  void promise.catch(() => undefined); // All phase promises remain observed if a sibling fails first.
  return { promise, resolve, reject };
}

/** Existing skeleton probe, isolated only to enforce deadlines and obtain genuine process contention. */
export async function measureStoreLoad(kind: StoreLoadKind, configuration: StoreLoadConfiguration, root: string): Promise<MeasureProbe> {
  validateStoreLoadConfiguration(configuration);
  const started = process.hrtime.bigint();
  const before = process.cpuUsage();
  const directory = mkdtempSync(join(tmpdir(), "serai-system-load-"));
  const controller = new AbortController();
  const evidence: StoreLoadEvidence = { version: "store-load-observation.v1", entry: "built", completion: "unavailable", workers: [], processCosts: [], storage: [],
    coordinator: { wallMs: 0, cpuUserMs: 0, cpuSystemMs: 0, sampledRssPeakBytes: process.memoryUsage.rss() }, limits: [...LIMITS] };
  let stage = "worker preflight";
  let phase: LoadStorageObservation["phase"] = "seeding";
  const workerFile = join(root, "packages/bench/dist/system-measure/load-worker.js");
  const file = join(directory, kind === "sqlite" ? "hub.sqlite" : "hub.jsonl");
  const clients: LoadClient[] = [];
  const sampleStorage = (atPhase = phase) => {
    evidence.storage.push(observeLoadStorage(directory, atPhase, ms(started)));
    evidence.coordinator.sampledRssPeakBytes = Math.max(evidence.coordinator.sampledRssPeakBytes, process.memoryUsage.rss());
  };
  const timeout = setTimeout(() => controller.abort(new Error("whole-probe timeout")), configuration.timeoutMs);
  const sampling = setInterval(() => {
    try { sampleStorage(); } catch { controller.abort(new Error("storage collection unavailable")); }
  }, 25);
  try {
    if (realpathSync(root) !== realpathSync(fileURLToPath(new URL("../../../../", import.meta.url)))) throw new Error("worker root mismatch");
    if (!existsSync(workerFile)) throw new Error("built worker unavailable");
    stage = "seed";
    const seed = startWorker("seed", -1);
    await finishWorker(seed);
    phase = "seeded"; sampleStorage();
    stage = "open writers";
    const writers = Array.from({ length: configuration.writers }, (_, writer) => startWorker("writer", writer));
    await Promise.all(writers.map(worker => worker.ready.promise));
    stage = "writer burst"; phase = "running";
    const zeroNs = process.hrtime.bigint().toString();
    for (const writer of writers) writer.child.send({ type: "go", zeroNs });
    await Promise.all(writers.map(writer => writer.result.promise));
    sampleStorage("held-open");
    stage = "close writers";
    for (const writer of writers) writer.child.send({ type: "close" });
    await Promise.all(writers.map(finishWorker));
    sampleStorage("after-close");
    stage = "reopen verification"; phase = "verified";
    await finishWorker(startWorker("verify", -1));
    sampleStorage();
    evidence.completion = "complete";
  } catch (error) {
    evidence.completion = "unavailable";
    evidence.unavailable = { stage, reason: error instanceof Error ? error.message : "worker could not complete" };
  } finally {
    clearTimeout(timeout); clearInterval(sampling);
    controller.abort(new Error("collector cleanup"));
    for (const client of clients) if (client.child.exitCode === null && client.child.signalCode === null) client.child.kill("SIGKILL");
    await Promise.allSettled(clients.map(client => client.exited.promise));
    rmSync(directory, { recursive: true, force: true });
    updateCoordinator();
  }
  const observation = recomputeStoreLoadObservation(kind, configuration, evidence);
  if (evidence.completion === "complete" && observation.status === "UNAVAILABLE") {
    evidence.unavailable = { stage: "contention", reason: "Multiple writers were requested but append intervals did not overlap; contention was not observed" };
  }
  return { id: `store.load.${kind}`, fixtureDigest: storeLoadFixtureDigest(kind, configuration), ...observation, evidence: { ...evidence } };

  function updateCoordinator() {
    const cpu = process.cpuUsage(before);
    evidence.coordinator.wallMs = ms(started);
    evidence.coordinator.cpuUserMs = cpu.user / 1000; evidence.coordinator.cpuSystemMs = cpu.system / 1000;
  }
  function startWorker(role: LoadWorkerResult["role"], writer: number): LoadClient {
    controller.signal.throwIfAborted();
    const ready = deferred<void>(), result = deferred<LoadWorkerResult>(), closed = deferred<void>(), exited = deferred<void>();
    const child = fork(workerFile, [JSON.stringify({ role, writer, kind, file, configuration })], {
      cwd: join(root, "packages/bench"), execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { PATH: process.env.PATH, HOME: directory, ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}) }
    });
    let gotResult = false, gotClosed = false;
    const fail = (error: unknown) => { ready.reject(error); result.reject(error); closed.reject(error); };
    const abort = () => { fail(controller.signal.reason); child.kill("SIGKILL"); };
    controller.signal.addEventListener("abort", abort, { once: true });
    child.on("error", () => fail(new Error("worker launch unavailable")));
    child.on("message", raw => {
      const message = raw as { type: string; result?: LoadWorkerResult; processCosts?: LoadProcessCosts; errorType?: string; errorCode?: string };
      if (message.type === "ready") ready.resolve();
      else if (message.type === "result" && message.result && !gotResult) {
        gotResult = true; evidence.workers.push(message.result); result.resolve(message.result);
      } else if (message.type === "closed" && message.processCosts && !gotClosed) {
        gotClosed = true; evidence.processCosts.push({ role, writer, costs: message.processCosts }); closed.resolve();
      } else if (message.type === "fatal") fail(new Error(`worker failed (${message.errorType ?? "unknown"}${message.errorCode ? `/${message.errorCode}` : ""})`));
    });
    child.on("close", code => {
      controller.signal.removeEventListener("abort", abort);
      if (code !== 0 || !gotResult || !gotClosed) {
        const error = new Error(`worker exited without complete observations (exit ${code ?? "signal"})`);
        fail(error); exited.reject(error);
      } else exited.resolve();
    });
    const client = { child, ready, result, closed, exited };
    clients.push(client);
    return client;
  }
  async function finishWorker(client: LoadClient) {
    await client.result.promise; await client.closed.promise; await client.exited.promise;
  }
}
