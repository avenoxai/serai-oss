import { createEmptyDataset } from "@serai/core";
import {
  loadLedger, loadReceipt, validateStoreLoadConfiguration, verifyLoadReceipts,
  type LoadVerification, type StoreLoadConfiguration, type StoreLoadKind
} from "./load-fixture.js";

export interface LoadSample {
  operation: "append" | "snapshot";
  writer: number;
  index: number;
  ledger: number;
  startOffsetMs: number;
  durationMs: number;
  outcome: "ok" | "error";
  rows?: number;
  serializedBytes?: number;
  errorType?: string;
  errorCode?: string;
}
export interface LoadResources {
  wallMs: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  sampledRssPeakBytes: number;
  sampledHeapPeakBytes: number;
  processMaxRssBytes: number;
}
export interface LoadWorkerResult {
  role: "seed" | "writer" | "verify";
  writer: number;
  openMs: number;
  resources: LoadResources;
  samples: LoadSample[];
  completedReceipts: number;
  verification?: LoadVerification;
  capabilities: { backendKind: string; approvalReservationAtomicity: string };
}
export interface LoadProcessCosts { cpuUserMs: number; cpuSystemMs: number; maxRssBytes: number }
interface WorkerInput {
  role: LoadWorkerResult["role"];
  kind: StoreLoadKind;
  file: string;
  configuration: StoreLoadConfiguration;
  writer: number;
}

function errorIdentity(error: unknown): { errorType: string; errorCode?: string } {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  return { errorType: error instanceof Error ? error.name : "unknown", ...(typeof code === "string" ? { errorCode: code } : {}) };
}

const elapsed = (since: bigint) => Number(process.hrtime.bigint() - since) / 1e6;

async function main(): Promise<void> {
  const input = JSON.parse(process.argv[2]!) as WorkerInput;
  validateStoreLoadConfiguration(input.configuration);
  if (!["seed", "writer", "verify"].includes(input.role) || !["jsonl", "sqlite"].includes(input.kind)) throw new Error("Invalid store load worker role/backend");
  const { configuration } = input;
  const Store = input.kind === "sqlite"
    ? (await import("@serai/core/store/sqlite")).SqliteHubStore
    : (await import("@serai/core/store/jsonl")).JsonlHubStore;
  const openStart = process.hrtime.bigint();
  const store = new Store(createEmptyDataset(), input.file);
  const openMs = elapsed(openStart);
  const close = () => { if ("close" in store) store.close(); };
  const send = (message: unknown) => process.send?.(message);
  let closed = false;
  const finish = () => {
    if (closed) return;
    close(); closed = true;
    const cpu = process.cpuUsage();
    const processCosts: LoadProcessCosts = { cpuUserMs: cpu.user / 1000, cpuSystemMs: cpu.system / 1000,
      maxRssBytes: process.resourceUsage().maxRSS * 1024 };
    process.send?.({ type: "closed", processCosts }, () => process.disconnect());
  };
  try {
    if (input.role === "writer") {
      // All writers have opened the SAME mature store before any measured append can run.
      const zero = await new Promise<bigint>(resolve => {
        process.once("message", message => {
          const command = message as { type?: string; zeroNs?: string };
          if (command.type !== "go" || !command.zeroNs) throw new Error("Expected store load start barrier");
          resolve(BigInt(command.zeroNs));
        });
        send({ type: "ready" });
      });
      const result = execute(zero);
      // Hold every connection open so the coordinator can observe WAL/SHM before last close.
      process.once("message", message => {
        try {
          if ((message as { type?: string }).type !== "close") throw new Error("Expected store load close barrier");
          finish();
        } catch (error) {
          process.send?.({ type: "fatal", ...errorIdentity(error) }, () => { process.exitCode = 1; process.disconnect(); });
        }
      });
      send({ type: "result", result });
    } else {
      const result = execute(process.hrtime.bigint());
      send({ type: "result", result });
      finish();
    }
  } catch (error) {
    try { close(); } catch { /* preserve the primary failure */ }
    throw error;
  }

  function execute(zero: bigint): LoadWorkerResult {
    const started = process.hrtime.bigint();
    const before = process.cpuUsage();
    let sampledRssPeakBytes = process.memoryUsage.rss();
    let sampledHeapPeakBytes = process.memoryUsage().heapUsed;
    const sampleResources = () => {
      const memory = process.memoryUsage();
      sampledRssPeakBytes = Math.max(sampledRssPeakBytes, memory.rss);
      sampledHeapPeakBytes = Math.max(sampledHeapPeakBytes, memory.heapUsed);
    };
    const samples: LoadSample[] = [];
    let completedReceipts = 0;
    let verification: LoadVerification | undefined;
    if (input.role === "seed") {
      for (let index = 0; index < configuration.seedReceipts; index++) {
        store.appendReceipt(loadReceipt(configuration, -1, index));
        completedReceipts++;
        if (index % 128 === 0) { sampleResources(); send({ type: "progress", completedReceipts }); }
      }
    } else if (input.role === "verify") {
      verification = verifyLoadReceipts(store.snapshot().receipts, configuration);
    } else {
      for (let index = 0; index < configuration.operationsPerWriter; index++) {
        // Receipt construction is outside per-append timing but inside phase wall/CPU cost.
        const receipt = loadReceipt(configuration, input.writer, index);
        const ledger = loadLedger(configuration, input.writer, index);
        const startedAppend = process.hrtime.bigint();
        const append: LoadSample = { operation: "append", writer: input.writer, index, ledger,
          startOffsetMs: Number(startedAppend - zero) / 1e6, durationMs: 0, outcome: "ok" };
        try { store.appendReceipt(receipt); completedReceipts++; }
        catch (error) { Object.assign(append, { outcome: "error", ...errorIdentity(error) }); }
        append.durationMs = elapsed(startedAppend);
        samples.push(append);
        if ((index + 1) % configuration.readEvery === 0) {
          const startedRead = process.hrtime.bigint();
          const read: LoadSample = { operation: "snapshot", writer: input.writer, index, ledger,
            startOffsetMs: Number(startedRead - zero) / 1e6, durationMs: 0, outcome: "ok" };
          try {
            const rows = store.snapshot().receipts.filter(row => row.sessionId === receipt.sessionId);
            read.serializedBytes = Buffer.byteLength(JSON.stringify(rows));
            read.rows = rows.length;
          } catch (error) { Object.assign(read, { outcome: "error", ...errorIdentity(error) }); }
          read.durationMs = elapsed(startedRead);
          samples.push(read);
        }
        sampleResources();
      }
    }
    sampleResources();
    const cpu = process.cpuUsage(before);
    return { role: input.role, writer: input.writer, openMs, completedReceipts, samples,
      ...(verification ? { verification } : {}),
      capabilities: { backendKind: store.capabilities.backendKind, approvalReservationAtomicity: store.capabilities.approvalReservationAtomicity },
      resources: { wallMs: elapsed(started), cpuUserMs: cpu.user / 1000, cpuSystemMs: cpu.system / 1000,
        sampledRssPeakBytes, sampledHeapPeakBytes, processMaxRssBytes: process.resourceUsage().maxRSS * 1024 } };
  }
}

void main().catch(error => {
  process.exitCode = 1;
  if (process.send) process.send({ type: "fatal", ...errorIdentity(error) }, () => process.disconnect());
});
