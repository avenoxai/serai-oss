import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { GEMINI_EMBEDDING_INPUT_VERSION } from "../src/embedding.js";
import { sha256 } from "../src/receipt.js";
import { documentChunkRetrievalRecordId } from "../src/documents/embedding-keys.js";
import { LocalDocumentIndex, type LocalDocumentEmbedding } from "../src/documents/local-index.js";
import { localDocumentEmbeddingInputHash } from "../src/documents/local-index-runtime.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { SqliteHubStore } from "../src/store/sqlite.js";

const directories: string[] = [];
const closers: { close(): void }[] = [];
afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers();
  for (const closer of closers.splice(0)) { try { closer.close(); } catch { /* already closed */ } }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function directory() { const path = mkdtempSync(join(tmpdir(), "serai-local-doc-quality-")); directories.push(path); return path; }

it("improves zero-overlap document recall over lexical fallback on a controlled supplied-vector fixture", async () => {
  // The vectors deliberately encode known relevance. This isolates index/gating correctness;
  // it is NOT a benchmark or endorsement of any embedding model's semantic quality.
  const fixture = [
    ["Rotate expired credentials and revoke previous access strings.", "password renewal"],
    ["Partition retained events by month and retire cold segments.", "historical log cleanup"],
    ["Restore the ledger from an offline backup and verify every receipt.", "recover audit trail"],
    ["Reserve permission once before dispatching a hazardous operation.", "approval concurrency"],
    ["Restrict each project to its own documents and private memory.", "tenant isolation"],
    ["Retry a paused transfer from its last acknowledged page.", "resumable ingestion"],
    ["Compile a terse working brief from selected references.", "context assembly"],
    ["Defer unready dependencies before handing off the task.", "workflow scheduling"]
  ];
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
  const space = { provider: "controlled-fixture", model: "manual-relevance-directions-v1", dimensions: 16, inputVersion: GEMINI_EMBEDDING_INPUT_VERSION };
  const seed = new InMemoryHubStore(createDemoDataset());
  fixture.forEach(([content], index) => seed.upsertDocument({ ...scope, path: `notes/entry-${index}.md`, title: `Entry ${index}`, content: content!, now: "2026-10-09T00:00:00.000Z" }));
  const dir = directory(); const store = new SqliteHubStore(seed.snapshot(), join(dir, "hub.sqlite")); closers.push(store);
  await store.configureLocalDocumentIndex(join(dir, "index.sqlite"));
  const vectors = fixture.map((_, index) => Array.from({ length: space.dimensions }, (_, dimension) => index === dimension ? 1 : 0));
  const records: LocalDocumentEmbedding[] = store.snapshot().documents.map((document, index) => {
    const revision = store.snapshot().documentRevisions.find(row => row.id === document.currentRevisionId)!;
    const chunk = store.snapshot().documentChunks.find(row => row.revisionId === revision.id)!;
    return { ...space, ...scope, documentId: document.id, retrievalRecordId: documentChunkRetrievalRecordId(chunk), embeddingInputHash: localDocumentEmbeddingInputHash({ document, revision, chunk, ...space }), vector: vectors[index]! };
  });
  store.updateLocalDocumentIndex(records);
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("A local document read must not call a provider."); });
  let lexicalMrr = 0; let semanticMrr = 0; let lexicalRecall = 0; let semanticRecall = 0;
  for (const [index, [, query]] of fixture.entries()) {
    const expected = records[index]!.documentId;
    const lexical = await store.searchDocumentsSemantic({ ...scope, query: query!, maxItems: 3 });
    const semantic = await store.searchDocumentsSemantic({ ...scope, query: query!, maxItems: 3, queryEmbedding: { ...space, vector: vectors[index]! } });
    const lexicalRank = lexical.items.findIndex(item => item.document.id === expected);
    const semanticRank = semantic.items.findIndex(item => item.document.id === expected);
    if (lexicalRank >= 0) { lexicalRecall++; lexicalMrr += 1 / (lexicalRank + 1); }
    if (semanticRank >= 0) { semanticRecall++; semanticMrr += 1 / (semanticRank + 1); }
  }
  const evidence = {
    fixture: "8 controlled relevance directions; supplied vectors; no provider-quality claim",
    queries: fixture.length, lexicalRecallAt3: lexicalRecall / fixture.length, localRecallAt3: semanticRecall / fixture.length,
    lexicalMrrAt3: lexicalMrr / fixture.length, localMrrAt3: semanticMrr / fixture.length
  };
  console.log("LOCAL_DOCUMENT_QUALITY", JSON.stringify(evidence));
  expect(evidence.localRecallAt3).toBe(1);
  expect(evidence.localMrrAt3).toBe(1);
  expect(evidence.localRecallAt3).toBeGreaterThan(evidence.lexicalRecallAt3);
  expect(network).not.toHaveBeenCalled();
});

function randomVector(seed: number, dimensions: number): number[] {
  let state = seed || 1;
  const result = Array.from({ length: dimensions }, () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return ((state >>> 0) / 0xffffffff) * 2 - 1; });
  const norm = Math.sqrt(result.reduce((total, value) => total + value * value, 0));
  return result.map(value => value / norm);
}

it("bounds measured search/update work at 1k and 10k retained vectors and measures ANN recall against exact cosine", () => {
  const dimensions = 64;
  const space = { provider: "scale-fixture", model: "clustered-directions-v1", dimensions, inputVersion: GEMINI_EMBEDDING_INPUT_VERSION };
  const centers = Array.from({ length: 100 }, (_, index) => randomVector(7919 * (index + 1), dimensions));
  const all = Array.from({ length: 10_000 }, (_, index): LocalDocumentEmbedding => {
    const noise = randomVector(index + 101, dimensions);
    const vector = centers[index % centers.length]!.map((value, dimension) => value + noise[dimension]! * 0.1);
    return { ...space, workspaceId: "fixture", projectId: "project", documentId: `document-${index}`, retrievalRecordId: `retr_doc_${index}`, embeddingInputHash: sha256(index), vector };
  });
  const index = new LocalDocumentIndex(join(directory(), "index.sqlite"), { sourceIdentity: sha256("scale-source") }); closers.push(index);
  const measurements: { retained: number; medianSearchMs: number; update16Ms: number; maximumCandidates: number; maximumPostings: number }[] = [];
  let inserted = 0;
  for (const retained of [1_000, 10_000]) {
    while (inserted < retained) { const end = Math.min(retained, inserted + 256); index.upsertBatch(all.slice(inserted, end)); inserted = end; }
    const times: number[] = []; let maximumCandidates = 0; let maximumPostings = 0;
    for (let trial = 0; trial < 20; trial++) {
      const started = performance.now();
      const found = index.search({ workspaceId: "fixture", projectId: "project", queryEmbedding: { ...space, vector: centers[trial]! }, candidateLimit: 256, postingLimit: 1024, bucketLimit: 64 });
      times.push(performance.now() - started);
      maximumCandidates = Math.max(maximumCandidates, found.work.candidates); maximumPostings = Math.max(maximumPostings, found.work.postings);
      expect(found.work.candidates).toBeLessThanOrEqual(256);
      expect(found.work.postings).toBeLessThanOrEqual(1024);
      expect(found.candidates.length).toBeGreaterThan(0);
    }
    const updateStart = performance.now(); index.upsertBatch(all.slice(0, 16)); const update16Ms = performance.now() - updateStart;
    times.sort((left, right) => left - right);
    measurements.push({ retained, medianSearchMs: Number(times[10]!.toFixed(3)), update16Ms: Number(update16Ms.toFixed(3)), maximumCandidates, maximumPostings });
  }
  let overlap = 0;
  for (let trial = 0; trial < 10; trial++) {
    const queryVector = centers[trial]!;
    const exact = all.map(record => {
      let norm = 0; let dot = 0;
      record.vector.forEach((value, dimension) => { dot += value * queryVector[dimension]!; norm += value * value; });
      return { id: record.retrievalRecordId, cosine: dot / Math.sqrt(norm) };
    }).sort((left, right) => right.cosine - left.cosine || left.id.localeCompare(right.id)).slice(0, 10);
    const found = index.search({ workspaceId: "fixture", projectId: "project", queryEmbedding: { ...space, vector: queryVector }, candidateLimit: 512, postingLimit: 4096 }).candidates.slice(0, 10);
    const ids = new Set(found.map(row => row.retrievalRecordId));
    overlap += exact.filter(row => ids.has(row.id)).length;
  }
  const recallAt10 = overlap / 100;
  console.log("LOCAL_DOCUMENT_SCALE", JSON.stringify({ dimensions, measurements, exactCosineRecallAt10: recallAt10, fixture: "seeded synthetic clusters; ANN evidence only; excludes hub-open and receipt-write cost" }));
  expect(recallAt10).toBeGreaterThanOrEqual(0.9);
  // Broad host-independent envelopes guard accidental all-vector materialization/scanning;
  // exact work counters above are the stable contract, timings are measured evidence.
  expect(measurements.every(row => row.medianSearchMs < 250 && row.update16Ms < 1500)).toBe(true);
}, 60_000);

it("measures the same bounded read/update contract at the existing 1536-dimensional document size", () => {
  const dimensions = 1536;
  const space = { provider: "scale-fixture", model: "full-dimension-directions-v1", dimensions, inputVersion: GEMINI_EMBEDDING_INPUT_VERSION };
  const index = new LocalDocumentIndex(join(directory(), "index.sqlite"), { sourceIdentity: sha256("1536-dimensional-source") }); closers.push(index);
  const center = randomVector(19087, dimensions);
  const records = Array.from({ length: 2000 }, (_, id): LocalDocumentEmbedding => ({
    ...space, workspaceId: "fixture", documentId: `document-${id}`, retrievalRecordId: `retr_doc_${id}`, embeddingInputHash: sha256(id),
    vector: randomVector(id + 101, dimensions).map((value, dimension) => center[dimension]! + value * 0.05)
  }));
  for (let start = 0; start < records.length; start += 256) index.upsertBatch(records.slice(start, start + 256));
  const times: number[] = [];
  for (let trial = 0; trial < 10; trial++) {
    const start = performance.now();
    const result = index.search({ workspaceId: "fixture", queryEmbedding: { ...space, vector: center }, candidateLimit: 128, postingLimit: 512, bucketLimit: 64 });
    times.push(performance.now() - start);
    expect(result.work.candidates).toBeLessThanOrEqual(128);
    expect(result.work.postings).toBeLessThanOrEqual(512);
    expect(result.candidates[0]!.cosine).toBeGreaterThan(0.9);
  }
  times.sort((left, right) => left - right);
  const start = performance.now(); index.upsertBatch(records.slice(0, 16)); const update16Ms = performance.now() - start;
  const measured = { retained: records.length, dimensions, medianSearchMs: Number(times[5]!.toFixed(3)), update16Ms: Number(update16Ms.toFixed(3)), candidateLimit: 128, postingLimit: 512 };
  console.log("LOCAL_DOCUMENT_SCALE_1536", JSON.stringify(measured));
  expect(measured.medianSearchMs).toBeLessThan(250);
  expect(measured.update16Ms).toBeLessThan(1500);
}, 60_000);
