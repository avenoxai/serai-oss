import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import type { ToolCallReceipt } from "../../src/types.js";

// Run in a fresh process from packages/core. An optional source root allows the very same
// fixture to measure a separate baseline checkout, with the measured source hashes reported.
const size = Number(process.argv[2] ?? 10_000);
const iterations = Number(process.argv[3] ?? 9);
const sourceRoot = resolve(process.argv[4] ?? fileURLToPath(new URL("../../", import.meta.url)));
assert(Number.isSafeInteger(size) && size >= 4 && size <= 100_000);
assert(Number.isSafeInteger(iterations) && iterations >= 3 && iterations <= 100);
const { SqliteHubStore } = await import(pathToFileURL(join(sourceRoot, "src/store/sqlite.ts")).href) as
  typeof import("../../src/store/sqlite.js");
const { createEmptyDataset } = await import(pathToFileURL(join(sourceRoot, "src/store/in-memory.ts")).href) as
  typeof import("../../src/store/in-memory.js");
const { createReceipt } = await import(pathToFileURL(join(sourceRoot, "src/receipt.ts")).href) as
  typeof import("../../src/receipt.js");
const seed = createEmptyDataset();
for (let index = 0; index < size; index++) {
  if (index % 2 === 0) {
    seed.memories.push({ id: `memory-${index}`, workspaceId: "ws-runtime-benchmark", scope: "global",
      namespace: "project.fact", subject: `subject-${index}`,
      content: `retained memory ${index}: ${"local fixture content ".repeat(24)}`,
      aliases: [`alias-${index}`, `scope-${index % 7}`], confidence: 1, source: "human",
      createdAt: "2026-10-09T00:00:00.000Z" });
  } else {
    seed.hookEvents.push({ id: `hook-${index}`, workspaceId: "ws-runtime-benchmark", scope: "global",
      actorId: "actor-runtime-benchmark", surface: "codex", eventName: "PostToolUse", decision: "record",
      reason: "retained benchmark history", createdAt: "2026-10-09T00:00:00.000Z",
      metadata: { index, detail: "retained fixture metadata ".repeat(20), nested: { tags: ["local", `tag-${index}`] } } });
  }
}

function receipt(id: string): ToolCallReceipt {
  return createReceipt({ id, workspaceId: "ws-runtime-benchmark", actorId: "actor-runtime-benchmark",
    toolName: "runtime.benchmark", riskLevel: "read", status: "executed", input: { id } });
}

function measured(operation: () => void): number {
  const start = performance.now();
  operation();
  return performance.now() - start;
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function parseCount(operation: () => void): number {
  const original = JSON.parse;
  let count = 0;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => { count++; return original(...args); }) as typeof JSON.parse;
  try { operation(); return count; } finally { JSON.parse = original; }
}

const directory = mkdtempSync(join(tmpdir(), "serai-runtime-benchmark-"));
const path = join(directory, "hub.sqlite");
const writer = new SqliteHubStore(seed, path);
const peer = new SqliteHubStore(seed, path);
try {
  const mutationsMs: number[] = [];
  const peerRefreshesMs: number[] = [];
  const unchangedReadsMs: number[] = [];
  for (let index = 0; index < iterations; index++) {
    mutationsMs.push(measured(() => writer.appendReceipt(receipt(`own-${index}`))));
    peer.appendReceipt(receipt(`peer-${index}`));
    peerRefreshesMs.push(measured(() => writer.syncFromDisk()));
    unchangedReadsMs.push(measured(() => writer.syncFromDisk()));
    assert.equal(writer.snapshot().receipts.at(-1)!.id, `peer-${index}`);
  }
  const mutationParses = parseCount(() => writer.appendReceipt(receipt("parse-own")));
  peer.appendReceipt(receipt("parse-peer"));
  const peerRefreshParses = parseCount(() => writer.syncFromDisk());
  const maxRssKiB = process.resourceUsage().maxRSS;
  const reopened = new SqliteHubStore(seed, path);
  // SQLite persists JSON: a live field set to undefined and its omitted reopened spelling are
  // equivalent. Compare full JSON hashes and keep assertion output bounded at large sizes.
  const snapshotHash = (store: InstanceType<typeof SqliteHubStore>) =>
    createHash("sha256").update(JSON.stringify(store.snapshot())).digest("hex");
  try { assert.equal(snapshotHash(writer), snapshotHash(reopened)); } finally { reopened.close(); }
  console.log(JSON.stringify({
    retainedRows: size, iterations, mutationMedianMs: median(mutationsMs),
    peerRefreshMedianMs: median(peerRefreshesMs), unchangedReadMedianMs: median(unchangedReadsMs),
    mutationParses, peerRefreshParses, maxRssKiB,
    verifiedReceiptCount: writer.snapshot().receipts.length,
    sourceHashes: Object.fromEntries(["src/store/sqlite.ts", "src/store/internal.ts"].map((file) =>
      [file, createHash("sha256").update(readFileSync(join(sourceRoot, file))).digest("hex")]))
  }));
} finally {
  writer.close(); peer.close(); rmSync(directory, { recursive: true, force: true });
}
