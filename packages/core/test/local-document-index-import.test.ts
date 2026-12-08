import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { GEMINI_EMBEDDING_INPUT_VERSION } from "../src/embedding.js";
import { sha256 } from "../src/receipt.js";
import { documentChunkRetrievalRecordId } from "../src/documents/embedding-keys.js";
import { localDocumentEmbeddingInputHash } from "../src/documents/local-index-runtime.js";
import { SUPABASE_IMPORT_DOMAINS } from "../src/supabase/import-domains.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import { createEmptyDataset, InMemoryHubStore } from "../src/store/in-memory.js";
import { importSupabaseToSqlite, type ImportTable, type ReadOnlyHubImportSource } from "../src/store/supabase-sqlite-import.js";
import { openSqliteDatabase } from "../src/store/sqlite-schema.js";
import { SqliteHubStore } from "../src/store/sqlite.js";

const directories: string[] = [];
const stores: SqliteHubStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) { try { store.close(); } catch { /* already closed */ } }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
const space = { provider: "supplied-fixture", model: "archive-semantic-fixture-v1", dimensions: 16, inputVersion: GEMINI_EMBEDDING_INPUT_VERSION };
const vector = [1, ...Array(15).fill(0)];
const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
function snake(row: object): DbRecord { return Object.fromEntries(Object.entries(row).map(([key, value]) => [key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`), value])); }

class FrozenSource implements ReadOnlyHubImportSource {
  tables: Record<string, DbRecord[]> = Object.fromEntries([...Object.values(SUPABASE_IMPORT_DOMAINS).map(domain => domain.table).filter(Boolean), "checkpoint_items", "bench_traces", "bench_experiment_events", "embedding_docs"].map(name => [name, []]));
  async inventory() { return Object.keys(this.tables).sort().map(name => ({ name, order: ["id"] })); }
  async page(table: ImportTable, offset: number, limit: number) { return { rows: structuredClone(this.tables[table.name]!.slice(offset, offset + Math.min(limit, 2))), count: this.tables[table.name]!.length }; }
}

async function importedFixture(options: { oversizedFirstRow?: boolean; firstVector?: unknown; mixedAudience?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "serai-local-doc-archive-")); directories.push(dir);
  const source = new FrozenSource();
  const prepared = new InMemoryHubStore(createDemoDataset());
  for (let index = 0; index < 3; index++) prepared.upsertDocument({ ...scope, projectId: options.mixedAudience && index === 2 ? "proj_avenoxos" : scope.projectId, path: `docs/archive-${index}.md`, title: `Archive ${index}`, content: `Renew the credential for service number ${index}.`, now: "2026-10-09T00:00:00.000Z" });
  const seed = prepared.snapshot();
  if (options.mixedAudience) seed.resourceMarkings.find(row => row.resourceKind === "document" && row.resourceId === seed.documents[1]!.id)!.audience = "project-shared";
  for (const domain of ["workspaces", "projects", "actors", "members", "documents", "documentRevisions", "documentChunks", "resourceMarkings"] as const) source.tables[SUPABASE_IMPORT_DOMAINS[domain].table] = seed[domain].map(snake);
  source.tables.embedding_docs = seed.documents.map((document, index) => {
    const revision = seed.documentRevisions.find(row => row.id === document.currentRevisionId)!;
    const chunk = seed.documentChunks.find(row => row.revisionId === revision.id)!;
    const hash = localDocumentEmbeddingInputHash({ document, revision, chunk, ...space });
    return {
      id: `embedding-${index}`, workspace_id: document.workspaceId, project_id: document.projectId, source_id: chunk.id,
      embedding: JSON.stringify(vector), embedding_model: space.model, embedding_dimensions: space.dimensions,
      source_metadata: {
        resourceKind: "document", documentId: document.id, chunkId: chunk.id, originalSourceId: chunk.id,
        retrievalRecordId: documentChunkRetrievalRecordId(chunk), embeddingInputHash: hash,
        embeddingProvider: space.provider, embeddingModel: space.model, embeddingDimensions: space.dimensions, embeddingInputVersion: space.inputVersion
      }
    };
  });
  if (options.oversizedFirstRow) source.tables.embedding_docs[0]!.legacy_unused_payload = "x".repeat(1_048_577);
  if (options.firstVector !== undefined) source.tables.embedding_docs[0]!.embedding = options.firstVector;
  const path = join(dir, "hub.sqlite");
  await importSupabaseToSqlite(source, path);
  const store = new SqliteHubStore(createEmptyDataset(), path); stores.push(store);
  const indexPath = join(dir, "document-index.sqlite");
  await store.configureLocalDocumentIndex(indexPath);
  return { store, path, indexPath };
}

it("builds from existing archived lineage in bounded resumable pages without a provider", async () => {
  const { store, path, indexPath } = await importedFixture();
  const first = store.importLocalDocumentIndex({ limit: 1 });
  expect(first).toMatchObject({ examined: 1, indexed: 1, reachedEnd: false, cursor: { afterOrdinal: 0 } });
  expect(store.importLocalDocumentIndex({ limit: 1 })).toEqual(first);
  store.close();
  const reopened = new SqliteHubStore(createEmptyDataset(), path); stores.push(reopened);
  await reopened.configureLocalDocumentIndex(indexPath);
  const second = reopened.importLocalDocumentIndex({ limit: 1, cursor: first.cursor });
  const third = reopened.importLocalDocumentIndex({ limit: 1, cursor: second.cursor });
  expect(second).toMatchObject({ examined: 1, indexed: 1, reachedEnd: false });
  expect(third).toMatchObject({ examined: 1, indexed: 1, reachedEnd: true, cursor: { afterOrdinal: 2 } });
  expect((await reopened.searchDocumentsSemantic({ ...scope, query: "password maintenance", queryEmbedding: { ...space, vector } })).items).toHaveLength(3);
  expect(() => reopened.importLocalDocumentIndex({ cursor: { ...third.cursor, manifestHash: sha256("different-manifest") } })).toThrow(/cursor/);
  expect(() => reopened.importLocalDocumentIndex({ cursor: { ...third.cursor, sourceIdentity: sha256("different-source") } })).toThrow(/cursor/);
});

it("cannot declare archive exhaustion after a missing page row or publish a corrupted row", async () => {
  const { store, path } = await importedFixture();
  const first = store.importLocalDocumentIndex({ limit: 1 });
  const raw = openSqliteDatabase(path);
  raw.exec("DROP TRIGGER store_import_archive_no_update");
  raw.prepare("UPDATE store_import_archive SET payload_hash='corrupt' WHERE source_table='embedding_docs' AND ordinal=1").run();
  expect(() => store.importLocalDocumentIndex({ cursor: first.cursor, limit: 2 })).toThrow(/row.*integrity/);
  raw.exec("DROP TRIGGER store_import_archive_no_delete; DELETE FROM store_import_archive WHERE source_table='embedding_docs' AND ordinal=1");
  expect(() => store.importLocalDocumentIndex({ cursor: first.cursor, limit: 2 })).toThrow(/missing|manifested/);
  raw.close();
  const found = await store.searchDocumentsSemantic({ ...scope, query: "password maintenance", queryEmbedding: { ...space, vector } });
  expect(found.items).toHaveLength(1);
});

it("rejects stale imported lineage after a local edit and preserves later local indexed vectors on repeated archive pages", async () => {
  const { store } = await importedFixture();
  store.importLocalDocumentIndex({ limit: 3 });
  const old = store.snapshot().documents[0]!;
  store.upsertDocument({ ...scope, documentId: old.id, parentRevisionId: old.currentRevisionId, content: "Freshly authored incident response guidance.", now: "2026-10-09T01:00:00.000Z" });
  const document = store.snapshot().documents[0]!;
  const revision = store.snapshot().documentRevisions.find(row => row.id === document.currentRevisionId)!;
  const chunk = store.snapshot().documentChunks.find(row => row.revisionId === revision.id)!;
  store.updateLocalDocumentIndex([{
    ...space, vector, workspaceId: document.workspaceId, projectId: document.projectId, documentId: document.id,
    retrievalRecordId: documentChunkRetrievalRecordId(chunk), embeddingInputHash: localDocumentEmbeddingInputHash({ document, revision, chunk, ...space })
  }]);
  const repeated = store.importLocalDocumentIndex({ limit: 3 });
  expect(repeated).toMatchObject({ indexed: 2, skipped: { stale: 1 }, reachedEnd: true });
  expect((await store.searchDocumentsSemantic({ ...scope, query: "incident management", queryEmbedding: { ...space, vector } })).items).toHaveLength(3);
});

it("advances bounded archive pages past oversized unsupported rows without indexing them", async () => {
  const { store } = await importedFixture({ oversizedFirstRow: true });
  const first = store.importLocalDocumentIndex({ limit: 1 });
  expect(first).toMatchObject({ examined: 1, indexed: 0, skipped: { unsupported: 1 }, reachedEnd: false, cursor: { afterOrdinal: 0 } });
  const rest = store.importLocalDocumentIndex({ cursor: first.cursor, limit: 2 });
  expect(rest).toMatchObject({ examined: 2, indexed: 2, reachedEnd: true, cursor: { afterOrdinal: 2 } });
  expect((await store.searchDocumentsSemantic({ ...scope, query: "password maintenance", queryEmbedding: { ...space, vector } })).items).toHaveLength(2);
});

it.each([
  { name: "zero magnitude", vector: Array(16).fill(0) },
  { name: "wrong dimensions", vector: [1, 0, 0] },
  { name: "malformed vector JSON", vector: "[1,broken]" },
  { name: "non-finite number", vector: "[1e999,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]" }
])("skips $name archived vectors while publishing other valid rows and returning a cursor", async ({ vector: invalidVector }) => {
  const { store } = await importedFixture({ firstVector: invalidVector });
  expect(store.importLocalDocumentIndex({ limit: 3 })).toMatchObject({ examined: 3, indexed: 2, skipped: { unsupported: 1 }, reachedEnd: true, cursor: { afterOrdinal: 2 } });
  expect((await store.searchDocumentsSemantic({ ...scope, query: "password maintenance", queryEmbedding: { ...space, vector } })).items).toHaveLength(2);
});

it("lets viewers rebuild shared vectors only from stored archive content", async () => {
  const { store } = await importedFixture({ mixedAudience: true });
  const viewer = { ...scope, actorId: "agent_readonly" };
  const privatePage = store.importLocalDocumentIndex({ scope: viewer, limit: 1 });
  // Extra caller input cannot replace the vector taken from the integrity-checked archive.
  const input = { scope: viewer, limit: 1, cursor: privatePage.cursor,
    vector: [0, 1, ...Array(14).fill(0)], records: [{ vector: [0, 1, ...Array(14).fill(0)] }] };
  expect(store.importLocalDocumentIndex(input)).toMatchObject({ examined: 1, indexed: 1 });
  const result = await store.searchDocumentsSemantic({ ...viewer, query: "password maintenance", queryEmbedding: { ...space, vector } });
  expect(result.items).toHaveLength(1);
  expect(result.items[0]!.semanticSimilarity).toBe(1);
});

it("limits scoped archive/prune effects and counts to readable documents and refuses cursor widening", async () => {
  const { store } = await importedFixture({ mixedAudience: true });
  const viewer = { ...scope, actorId: "agent_readonly" };
  const privatePage = store.importLocalDocumentIndex({ limit: 1, scope: viewer });
  expect(privatePage).toMatchObject({ examined: 0, indexed: 0, skipped: { nonDocument: 0, unsupported: 0, stale: 0 }, reachedEnd: false });
  const sharedPage = store.importLocalDocumentIndex({ limit: 1, scope: viewer, cursor: privatePage.cursor });
  expect(sharedPage).toMatchObject({ examined: 1, indexed: 1, reachedEnd: false });
  const otherProject = store.importLocalDocumentIndex({ limit: 1, scope: viewer, cursor: sharedPage.cursor });
  expect(otherProject).toMatchObject({ examined: 0, indexed: 0, reachedEnd: true });
  for (const changed of [undefined, scope, { ...viewer, projectId: "proj_avenoxos" }]) {
    expect(() => store.importLocalDocumentIndex({ limit: 1, scope: changed, cursor: privatePage.cursor })).toThrow(/cursor.*scope/);
  }
  // Explicit whole-file operator maintenance may fill all scopes. A scoped prune must
  // retain private/other-project vectors and report only the readable stale document.
  expect(store.importLocalDocumentIndex({ limit: 3 }).indexed).toBe(3);
  for (const document of [...store.snapshot().documents]) store.archiveDocument({ ...scope, projectId: document.projectId, documentId: document.id, parentRevisionId: document.currentRevisionId });
  const pruned = store.pruneLocalDocumentIndex({ scope: viewer });
  expect(pruned).toMatchObject({ examined: 1, removed: 1, reachedEnd: true });
  expect(() => store.pruneLocalDocumentIndex({ cursor: pruned.cursor })).toThrow(/cursor.*scope/);
  expect(() => store.pruneLocalDocumentIndex({ scope, cursor: pruned.cursor })).toThrow(/cursor.*scope/);
  expect(store.pruneLocalDocumentIndex()).toMatchObject({ examined: 2, removed: 2, reachedEnd: true });
});
