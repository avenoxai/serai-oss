import { countTokens } from "@serai/core";

export interface PerfMicroBenchResult {
  id: string;
  iterations: number;
  operations: number;
  bytes: number;
  checksum: number;
}

function checksum(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) hash = (hash * 33 + value.charCodeAt(i)) >>> 0;
  return hash;
}

export function measureFrameCacheMicroBench(iterations = 64): PerfMicroBenchResult {
  const frame = JSON.stringify({ contract: "known", state: { hash: "abc" }, retrieval: Array.from({ length: 12 }, (_, i) => ({ id: `r${i}`, text: "memory ".repeat(i + 1) })) });
  let bytes = 0;
  for (let i = 0; i < iterations; i += 1) bytes += Buffer.byteLength(frame);
  return { id: "frame-cache", iterations, operations: iterations, bytes, checksum: checksum(frame) };
}

// Standalone binary-search PROXY that demonstrates the O(log) prefix-trim shape.
// It does NOT call buildContextFrameFromBundle: it omits the citation rebuild, the
// trim-note growth, and the forward local-search boundary step (frame.ts:856-863).
// Its `operations` count is a structural proxy, not the real applyPrefix/remeasure
// tokenization count. Real correctness of the shipped trim path is covered by
// context-frame-budget.test.ts. Do NOT rewire this to buildContextFrameFromBundle —
// that would change what the collector's binaryTrimPresent gate measures.
export function measureFrameTrimMicroBench(items = 128, budgetTokens = 1400): PerfMicroBenchResult {
  const retrieval = Array.from({ length: items }, (_, i) => ({ id: `item_${i}`, text: `retrieval ${i} ${"x".repeat(32)}` }));
  let low = 0;
  let high = retrieval.length;
  let operations = 0;
  while (low < high) {
    const mid = Math.ceil((low + high + 1) / 2);
    operations += 1;
    const tokens = countTokens(JSON.stringify({ retrieval: retrieval.slice(0, mid) }), "mixed");
    if (tokens <= budgetTokens) low = mid;
    else high = mid - 1;
  }
  const body = JSON.stringify({ retrieval: retrieval.slice(0, low) });
  return { id: "frame-trim", iterations: items, operations, bytes: Buffer.byteLength(body), checksum: checksum(body) };
}

export function measureOutboxMicroBench(rows = 256): PerfMicroBenchResult {
  const payloads = Array.from({ length: rows }, (_, i) => JSON.stringify({ id: i, op: "receipt", at: `2026-06-22T00:00:${String(i % 60).padStart(2, "0")}.000Z` }));
  const joined = `${payloads.join("\n")}\n`;
  return { id: "outbox", iterations: rows, operations: rows, bytes: Buffer.byteLength(joined), checksum: checksum(joined) };
}

export function measureRefreshStructureMicroBench(facets = 16): PerfMicroBenchResult {
  const manifest = Array.from({ length: facets }, (_, i) => ({ facet: `facet_${i}`, rows: 50 + i, bytes: (50 + i) * 128 }));
  const body = JSON.stringify(manifest);
  return { id: "refresh-structure", iterations: facets, operations: facets, bytes: Buffer.byteLength(body), checksum: checksum(body) };
}

export function measurePerfMicroBenches(): PerfMicroBenchResult[] {
  return [
    measureFrameCacheMicroBench(),
    measureFrameTrimMicroBench(),
    measureOutboxMicroBench(),
    measureRefreshStructureMicroBench()
  ];
}
