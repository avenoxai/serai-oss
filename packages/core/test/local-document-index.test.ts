import { copyFileSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { GEMINI_EMBEDDING_INPUT_VERSION } from "../src/embedding.js";
import { sha256 } from "../src/receipt.js";
import { documentChunkRetrievalRecordId } from "../src/documents/embedding-keys.js";
import { LocalDocumentIndex, type LocalDocumentEmbedding, type LocalDocumentQueryEmbedding } from "../src/index.js";
import { LocalDocumentIndexBinding, localDocumentEmbeddingInputHash } from "../src/documents/local-index-runtime.js";
import { canMutateDocument, canReadDocument } from "../src/documents/internal.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { openSqliteDatabase } from "../src/store/sqlite-schema.js";
import type { HubDataset } from "../src/types.js";

const directories: string[] = [];
const closers: { close(): void }[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const closer of closers.splice(0)) { try { closer.close(); } catch { /* already closed */ } }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function directory() { const path = mkdtempSync(join(tmpdir(), "serai-local-doc-index-")); directories.push(path); return path; }

const space = { provider: "supplied-fixture", model: "controlled-semantic-fixture-v1", dimensions: 16, inputVersion: GEMINI_EMBEDDING_INPUT_VERSION };
function direction(index = 0): number[] { return Array.from({ length: space.dimensions }, (_, dimension) => dimension === index ? 1 : 0); }
function query(vector = direction()): LocalDocumentQueryEmbedding { return { ...space, vector }; }
const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };

function datasetWithDocuments(contents: string[]): HubDataset {
  const store = new InMemoryHubStore(createDemoDataset());
  contents.forEach((content, index) => store.upsertDocument({ ...scope, path: `notes/fixture-${index}.md`, title: `Fixture ${index}`, content, now: "2026-10-09T00:00:00.000Z" }));
  return store.snapshot();
}

function embedding(dataset: HubDataset, documentId = dataset.documents[0]!.id, vector = direction()): LocalDocumentEmbedding {
  const document = dataset.documents.find(row => row.id === documentId)!;
  const revision = dataset.documentRevisions.find(row => row.id === document.currentRevisionId)!;
  const chunk = dataset.documentChunks.find(row => row.revisionId === revision.id)!;
  return {
    ...space, vector, workspaceId: document.workspaceId, projectId: document.projectId, documentId,
    retrievalRecordId: documentChunkRetrievalRecordId(chunk),
    embeddingInputHash: localDocumentEmbeddingInputHash({ document, revision, chunk, ...space })
  };
}

function rawEmbedding(id: string, vector = direction(), projectId: string | undefined = "proj_serai"): LocalDocumentEmbedding {
  return { ...space, workspaceId: "ws_demo", projectId, documentId: `doc-${id}`, retrievalRecordId: `retr_doc_${id}`, embeddingInputHash: sha256(id), vector };
}

describe("next-wave durable local document index ties", () => {
  it("returns equal cosine candidates in binary ID order after insertion and reopening", () => {
    const ids = ["a", "A", "z", "Z"];
    for (const [ordinal, ordered] of [ids, [...ids].reverse()].entries()) {
      const path = join(directory(), `ties-${ordinal}.sqlite`);
      const options = { sourceIdentity: sha256("binary-index-ties"), bits: 8, tables: 4 };
      const index = new LocalDocumentIndex(path, options);
      index.upsertBatch(ordered.map((id) => rawEmbedding(id)));
      index.upsertBatch([{ ...rawEmbedding("foreign"), workspaceId: "foreign-workspace" }]);
      const expected = ["retr_doc_A", "retr_doc_Z", "retr_doc_a", "retr_doc_z"];
      try {
        const found = index.search({ ...scope, queryEmbedding: query() });
        expect(found.candidates.map((candidate) => candidate.retrievalRecordId)).toEqual(expected);
        expect(found.candidates.every((candidate) => candidate.cosine === 1)).toBe(true);
      } finally { index.close(); }
      const reopened = new LocalDocumentIndex(path, options);
      try {
        expect(reopened.search({ ...scope, queryEmbedding: query() }).candidates.map((candidate) => candidate.retrievalRecordId)).toEqual(expected);
        expect(reopened.search({ ...scope, queryEmbedding: { ...query(), model: "unknown-model" } }).candidates).toEqual([]);
      } finally { reopened.close(); }
    }
  });
});

describe("bounded optional local document index", () => {
  it("persists atomic vector/posting updates, separates embedding spaces and bounds collision work", () => {
    const path = join(directory(), "index.sqlite");
    const options = { sourceIdentity: sha256("one-actual-source"), bits: 8, tables: 4 };
    const index = new LocalDocumentIndex(path, options); closers.push(index);
    index.upsertBatch(Array.from({ length: 200 }, (_, id) => rawEmbedding(String(id))));
    index.upsertBatch([{ ...rawEmbedding("foreign"), workspaceId: "other-workspace" }, rawEmbedding("other-project", direction(), "other-project"), rawEmbedding("global", direction(), undefined)]);
    const found = index.search({ ...scope, queryEmbedding: query(), candidateLimit: 20, postingLimit: 35, bucketLimit: 8 });
    expect(found.candidates.length).toBeGreaterThan(0);
    expect(found.candidates.every(row => row.workspaceId === scope.workspaceId && (!row.projectId || row.projectId === scope.projectId))).toBe(true);
    expect(found.work.candidates).toBeLessThanOrEqual(20);
    expect(found.work.postings).toBeLessThanOrEqual(35);
    expect(found.work.saturated).toBe(true);
    expect(index.search({ ...scope, queryEmbedding: { ...query(), model: "other-model" } }).candidates).toEqual([]);
    const before = index.search({ ...scope, queryEmbedding: query() });
    expect(() => index.upsertBatch([rawEmbedding("0", direction(1)), rawEmbedding("bad", [Number.NaN, ...direction().slice(1)])])).toThrow(/non-finite/);
    expect(index.search({ ...scope, queryEmbedding: query() })).toEqual(before);
    index.close();
    const reopened = new LocalDocumentIndex(path, options); closers.push(reopened);
    expect(reopened.search({ ...scope, queryEmbedding: query() }).candidates.length).toBeGreaterThan(0);
    expect(reopened.removeBatch([rawEmbedding("global", direction(), undefined)]).removed).toBe(1);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("refuses sidecar identity drift, unrelated SQLite files, invalid vectors and corrupted candidate payloads", () => {
    const path = join(directory(), "index.sqlite");
    const index = new LocalDocumentIndex(path, { sourceIdentity: sha256("source-a") }); closers.push(index);
    index.upsertBatch([rawEmbedding("a")]);
    expect(() => new LocalDocumentIndex(path, { sourceIdentity: sha256("source-b") })).toThrow(/identity/);
    expect(() => index.search({ ...scope, queryEmbedding: query(Array(16).fill(0)) })).toThrow(/non-zero/);
    expect(() => index.upsertBatch(Array(257).fill(rawEmbedding("a")))).toThrow(/batch size/);
    const raw = new BetterSqlite3(path);
    raw.prepare("UPDATE local_document_vectors SET payload_hash=?").run("corrupt"); raw.close();
    expect(() => index.search({ ...scope, queryEmbedding: query() })).toThrow(/integrity/);
    const hubPath = join(directory(), "hub.sqlite");
    const hub = new SqliteHubStore(createDemoDataset(), hubPath); closers.push(hub);
    expect(() => new LocalDocumentIndex(hubPath, { sourceIdentity: sha256("source") })).toThrow(/hub database|unrelated/);
  });

  it("prunes bounded cursor pages atomically and removes obsolete posting lists", () => {
    const path = join(directory(), "index.sqlite");
    const index = new LocalDocumentIndex(path, { sourceIdentity: sha256("pruning-source") }); closers.push(index);
    index.upsertBatch([rawEmbedding("keep"), rawEmbedding("old"), rawEmbedding("deleted")]);
    const raw = new BetterSqlite3(path); closers.push(raw);
    const last = raw.prepare("SELECT key, payload_hash FROM local_document_vectors ORDER BY key DESC LIMIT 1").get() as { key: string; payload_hash: string };
    raw.prepare("UPDATE local_document_vectors SET payload_hash='corrupt' WHERE key=?").run(last.key);
    expect(() => index.pruneBatch(() => false)).toThrow(/integrity/);
    expect(raw.prepare("SELECT count(*) AS count FROM local_document_vectors").get()).toEqual({ count: 3 });
    raw.prepare("UPDATE local_document_vectors SET payload_hash=? WHERE key=?").run(last.payload_hash, last.key);
    let afterKey: string | undefined; let removed = 0; let examined = 0;
    for (let page = 0; page < 4; page++) {
      const result = index.pruneBatch(record => record.documentId === "doc-keep", { afterKey, limit: 1 });
      expect(result.examined).toBeLessThanOrEqual(1);
      removed += result.removed; examined += result.examined; afterKey = result.afterKey;
      if (result.reachedEnd) break;
    }
    expect({ removed, examined }).toEqual({ removed: 2, examined: 3 });
    expect(index.search({ ...scope, queryEmbedding: query() }).candidates.map(row => row.documentId)).toEqual(["doc-keep"]);
    expect(raw.prepare("SELECT count(*) AS count FROM local_document_postings").get()).toEqual({ count: 12 });
  });

  it("refuses oversized corrupt sidecar BLOB/TEXT before allocating it during search or prune", () => {
    const path = join(directory(), "index.sqlite");
    const sourceIdentity = sha256("oversized-sidecar-source");
    const index = new LocalDocumentIndex(path, { sourceIdentity });
    index.upsertBatch([rawEmbedding("a")]); index.close();
    const raw = new BetterSqlite3(path);
    // length(TEXT) stops at NUL; only byte-length gates reject the entire oversized hash.
    // SQLite writes both 64-MiB corrupt values without transferring either into JS here.
    raw.exec("UPDATE local_document_vectors SET vector=zeroblob(67108864), payload_hash=payload_hash||char(0)||printf('%.*c',67108864,'x')"); raw.close();
    const script = `
      const { LocalDocumentIndex } = await import(${JSON.stringify(pathToFileURL(resolve("src/documents/local-index.ts")).href)});
      const index = new LocalDocumentIndex(${JSON.stringify(path)}, { sourceIdentity: ${JSON.stringify(sourceIdentity)} });
      const before = process.resourceUsage().maxRSS;
      const errors = [];
      for (const operation of [() => index.search(${JSON.stringify({ ...scope, queryEmbedding: query() })}), () => index.pruneBatch(() => false)]) {
        try { operation(); } catch (error) { errors.push(String(error.message)); }
      }
      const growthKiB = process.resourceUsage().maxRSS - before;
      index.close();
      console.log(JSON.stringify({ errors, growthKiB }));
    `;
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { encoding: "utf8", timeout: 20_000 });
    expect(child.status, child.stderr).toBe(0);
    const observed = JSON.parse(child.stdout.trim()) as { errors: string[]; growthKiB: number };
    expect(observed.errors).toHaveLength(2);
    expect(observed.errors.every(error => /integrity/.test(error))).toBe(true);
    // An ungated .get/.all copies the entire BLOB before checking its hash; a fresh child
    // avoids earlier fixture allocation peaks hiding that defect. Allow 32 MiB of runtime noise.
    expect(observed.growthKiB).toBeLessThan(32 * 1024);
  });

  it("uses an actual store identity across reopen and refuses same-seed unrelated or copied files", async () => {
    const dir = directory(); const source = join(dir, "hub.sqlite"); const path = join(dir, "index.sqlite");
    const seed = datasetWithDocuments(["Credential rotation procedure."]);
    const writer = new SqliteHubStore(seed, source); closers.push(writer);
    await writer.configureLocalDocumentIndex(path);
    expect(writer.updateLocalDocumentIndex([embedding(writer.snapshot())])).toEqual({ updated: 1, stale: 0 });
    writer.close();
    const alias = join(dir, "alias.sqlite"); symlinkSync(source, alias);
    const reopened = new SqliteHubStore(seed, alias); closers.push(reopened);
    await expect(reopened.configureLocalDocumentIndex(path)).resolves.toBeUndefined();
    expect((await reopened.searchDocumentsSemantic({ ...scope, query: "password renewal", queryEmbedding: query() })).items).toHaveLength(1);
    reopened.close();
    const unrelated = new SqliteHubStore(seed, join(dir, "unrelated.sqlite")); closers.push(unrelated);
    await expect(unrelated.configureLocalDocumentIndex(path)).rejects.toThrow(/identity/);
    copyFileSync(source, join(dir, "copied.sqlite"));
    const copied = new SqliteHubStore(seed, join(dir, "copied.sqlite")); closers.push(copied);
    await expect(copied.configureLocalDocumentIndex(path)).rejects.toThrow(/identity/);
  });

  it("rechecks peer updates, current lineage and deletion without trusting stale candidate objects", async () => {
    const dir = directory(); const seed = datasetWithDocuments(["Rotate expired credentials."]);
    const path = join(dir, "hub.sqlite");
    const reader = new SqliteHubStore(seed, path); closers.push(reader);
    const writer = new SqliteHubStore(seed, path); closers.push(writer);
    await reader.configureLocalDocumentIndex(join(dir, "index.sqlite"));
    const initial = embedding(reader.snapshot());
    reader.updateLocalDocumentIndex([initial]);
    const request = { ...scope, query: "password renewal", queryEmbedding: query() };
    expect((await reader.searchDocumentsSemantic(request)).items).toHaveLength(1);
    const document = writer.snapshot().documents[0]!;
    writer.upsertDocument({ ...scope, documentId: document.id, parentRevisionId: document.currentRevisionId, content: "Prepare an unrelated launch checklist.", now: "2026-10-09T01:00:00.000Z" });
    expect((await reader.searchDocumentsSemantic(request)).items).toEqual([]);
    expect(reader.updateLocalDocumentIndex([initial])).toEqual({ updated: 0, stale: 1 });
    const updated = embedding(reader.snapshot());
    expect(reader.updateLocalDocumentIndex([updated])).toEqual({ updated: 1, stale: 0 });
    expect((await reader.searchDocumentsSemantic(request)).items).toHaveLength(1);
    expect(reader.pruneLocalDocumentIndex()).toMatchObject({ examined: 2, removed: 1, reachedEnd: true });
    expect((await reader.searchDocumentsSemantic(request)).items).toHaveLength(1);
    writer.archiveDocument({ ...scope, documentId: document.id, parentRevisionId: writer.snapshot().documents[0]!.currentRevisionId, now: "2026-10-09T02:00:00.000Z" });
    expect((await reader.searchDocumentsSemantic(request)).items).toEqual([]);
    expect(reader.pruneLocalDocumentIndex()).toMatchObject({ examined: 1, removed: 1, reachedEnd: true });
  });

  it("preserves current ACL, project/global scope, facets and same-length live snapshot safety", async () => {
    const seed = datasetWithDocuments(["Internal release checklist.", "Public launch handbook."]);
    const first = seed.documents[0]!;
    const second = seed.documents[1]!;
    // Real document sharing predicates below must still see seat-private and project-scoped rows.
    const secondMarking = seed.resourceMarkings.find(row => row.resourceKind === "document" && row.resourceId === second.id)!;
    secondMarking.audience = "project-shared";
    const dir = directory(); const store = new SqliteHubStore(seed, join(dir, "hub.sqlite")); closers.push(store);
    await store.configureLocalDocumentIndex(join(dir, "index.sqlite"));
    store.updateLocalDocumentIndex([embedding(store.snapshot(), first.id), embedding(store.snapshot(), second.id)]);
    const viewer = seed.actors.find(row => row.ownerId === "user_reader")!;
    const request = { ...scope, actorId: viewer.id, query: "path:fixture-1 launch", queryEmbedding: query() };
    const result = await store.searchDocumentsSemantic(request);
    expect(result.items.map(row => row.document.id)).toEqual([second.id]);
    expect(result.retrievalReceipt.metadata).toMatchObject({ candidateHitCount: 1, appliedFacets: { path: "fixture-1" } });
    expect(JSON.stringify(result.retrievalReceipt)).not.toContain("postings");
    expect((await store.searchDocumentsSemantic({ ...request, projectId: "other-project" })).items).toEqual([]);
    expect((await store.searchDocumentsSemantic({ ...request, projectId: undefined })).items).toEqual([]);
    const current = store.snapshot().documentChunks.find(row => row.documentId === second.id)!;
    current.content = "Mutated bytes that have never been embedded.";
    expect((await store.searchDocumentsSemantic(request)).items).toEqual([]);
    // The ordinary receipt write reanchors the mutable projection; replace a same-length row next.
    const rowIndex = store.snapshot().documents.findIndex(row => row.id === second.id);
    store.snapshot().documents[rowIndex] = { ...store.snapshot().documents[rowIndex]!, id: "replacement" };
    expect((await store.searchDocumentsSemantic(request)).items).toEqual([]);
  });

  it("rejects viewer-supplied replacements for a readable shared document without changing the owner's search", async () => {
    const dir = directory();
    const seed = datasetWithDocuments(["Rotate expired credentials."]);
    const document = seed.documents[0]!;
    seed.resourceMarkings.find(row => row.resourceKind === "document" && row.resourceId === document.id)!.audience = "project-shared";
    const viewer = { ...scope, actorId: "agent_readonly" };
    expect(canReadDocument(seed, document, viewer)).toBe(true);
    expect(canMutateDocument(seed, document, viewer)).toBe(false);
    const store = new SqliteHubStore(seed, join(dir, "hub.sqlite")); closers.push(store);
    await store.configureLocalDocumentIndex(join(dir, "index.sqlite"));
    const original = embedding(store.snapshot(), document.id);
    expect(store.updateLocalDocumentIndex([original], scope)).toEqual({ updated: 1, stale: 0 });
    const request = { ...scope, query: "password renewal", queryEmbedding: query() };
    const before = (await store.searchDocumentsSemantic(request)).items;
    expect(before).toHaveLength(1);
    expect(before[0]!.semanticSimilarity).toBe(1);
    // This has valid stored lineage but caller-chosen vector contents.
    expect(() => store.updateLocalDocumentIndex([{ ...original, vector: direction(1) }], viewer)).toThrow(/mutation/);
    expect((await store.searchDocumentsSemantic(request)).items).toEqual(before);
    expect((await store.searchDocumentsSemantic({ ...request, ...viewer })).items).toEqual(before);
    expect(store.updateLocalDocumentIndex([{ ...original, vector: direction(1) }], scope)).toEqual({ updated: 1, stale: 0 });
  });

  it("cannot replace authoritative lineage with extra document objects in supplied embedding JSON", async () => {
    const dir = directory();
    const store = new SqliteHubStore(datasetWithDocuments(["Rotate expired credentials."]), join(dir, "hub.sqlite")); closers.push(store);
    await store.configureLocalDocumentIndex(join(dir, "index.sqlite"));
    const previous = embedding(store.snapshot());
    const document = structuredClone(store.snapshot().documents[0]!);
    const revision = structuredClone(store.snapshot().documentRevisions.find(row => row.id === document.currentRevisionId)!);
    const chunk = structuredClone(store.snapshot().documentChunks.find(row => row.revisionId === revision.id)!);
    store.upsertDocument({ ...scope, documentId: document.id, parentRevisionId: revision.id, title: "Current rotation guide", content: chunk.content });
    const current = embedding(store.snapshot());
    expect(current.retrievalRecordId).toBe(previous.retrievalRecordId);
    expect(current.embeddingInputHash).not.toBe(previous.embeddingInputHash);
    store.updateLocalDocumentIndex([current]);
    expect(store.updateLocalDocumentIndex([{ ...previous, document, revision, chunk } as LocalDocumentEmbedding])).toEqual({ updated: 0, stale: 1 });
    expect((await store.searchDocumentsSemantic({ ...scope, query: "password renewal", queryEmbedding: query() })).items).toHaveLength(1);
  });

  it("keeps text-only lexical behavior, degrades sidecar failures and still refuses canonical corruption", async () => {
    const dir = directory(); const source = join(dir, "hub.sqlite"); const path = join(dir, "index.sqlite");
    const store = new SqliteHubStore(datasetWithDocuments(["Rotate expired credentials."]), source); closers.push(store);
    const lexical = await store.searchDocumentsSemantic({ ...scope, query: "credentials" });
    expect(lexical.items).toHaveLength(1);
    const unbound = await store.searchDocumentsSemantic({ ...scope, query: "credentials", queryEmbedding: query() });
    expect(unbound.retrievalReceipt.metadata).toMatchObject({ localDocumentIndex: { status: "degraded", reason: "local-document-index-unbound" } });
    await store.configureLocalDocumentIndex(path);
    store.updateLocalDocumentIndex([embedding(store.snapshot())]);
    const raw = new BetterSqlite3(path); raw.prepare("UPDATE local_document_vectors SET payload_hash=?").run("corrupt"); raw.close();
    const degraded = await store.searchDocumentsSemantic({ ...scope, query: "credentials", queryEmbedding: query() });
    expect(degraded.items).toHaveLength(1);
    expect(degraded.retrievalReceipt.metadata).toMatchObject({ localDocumentIndex: { fallback: "lexical", status: "degraded" } });
    const sourceDb = openSqliteDatabase(source);
    // Corrupt an unseen canonical event, not merely a sidecar: a peer must never silently serve it.
    sourceDb.prepare("INSERT INTO store_events(transaction_id, transaction_sequence, event_type, payload_json, payload_hash, created_at) VALUES (?, 0, 'document', '{}', ?, ?)").run("broken", "0".repeat(64), "2026-10-09T02:00:00.000Z");
    sourceDb.close();
    await expect(store.searchDocumentsSemantic({ ...scope, query: "credentials", queryEmbedding: query() })).rejects.toThrow(/SQLite canonical event.*mismatched envelope/);
  });

  it("maps bounded live candidates without iterating retained document, revision or chunk arrays", () => {
    const dir = directory(); const path = join(dir, "hub.sqlite");
    const store = new SqliteHubStore(datasetWithDocuments(["Rotate credentials."]), path); closers.push(store);
    const source = openSqliteDatabase(path); closers.push(source);
    const dataset = store.snapshot();
    const binding = new LocalDocumentIndexBinding(source, dataset, join(dir, "index.sqlite"), { sourceIdentity: sha256("bounded-read-fixture") }); closers.push(binding);
    binding.updateBatch([embedding(dataset)]);
    // The initial explicit binding may index the corpus. Warm candidate mapping may only
    // dereference known current positions; no full document-array traversal is permitted.
    for (const rows of [dataset.documents, dataset.documentRevisions, dataset.documentChunks]) {
      for (const method of ["filter", "map", "forEach", "find", "findIndex", Symbol.iterator]) {
        Object.defineProperty(rows, method, { configurable: true, value() { throw new Error("Unbounded document corpus traversal during indexed read."); } });
      }
    }
    expect(binding.search({ ...scope, query: "password renewal", queryEmbedding: query() }).items).toHaveLength(1);
  });
});
