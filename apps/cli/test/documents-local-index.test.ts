import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createDemoDataset, documentChunkRetrievalRecordId, GEMINI_EMBEDDING_INPUT_VERSION, InMemoryHubStore, SqliteHubStore } from "@serai/core";
import { localDocumentEmbeddingInputHash } from "../../../packages/core/src/documents/local-index-runtime.js";
import { canMutateDocument, canReadDocument } from "../../../packages/core/src/documents/internal.js";
import { handleDocumentsCommand } from "../src/handlers/documents.js";

const directories: string[] = [];
const stores: SqliteHubStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

it("indexes supplied local vectors and searches them through the existing CLI document verbs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "serai-cli-local-doc-index-")); directories.push(dir);
  const runtimeStore = new SqliteHubStore(createDemoDataset(), join(dir, "hub.sqlite")); stores.push(runtimeStore);
  const created = runtimeStore.upsertDocument({ ...scope, path: "notes/rotation.md", title: "Rotate credentials", content: "Retire obsolete access strings and issue replacements." });
  const space = { provider: "supplied-fixture", model: "controlled-directions-v1", dimensions: 3, inputVersion: GEMINI_EMBEDDING_INPUT_VERSION };
  const vector = [1, 0, 0];
  const embeddingFile = join(dir, "vectors.json"); const queryEmbeddingFile = join(dir, "query.json"); const localIndex = join(dir, "index.sqlite");
  writeFileSync(embeddingFile, JSON.stringify([{
    ...space, ...scope, documentId: created.document.id, retrievalRecordId: documentChunkRetrievalRecordId(created.chunks[0]!), vector,
    embeddingInputHash: localDocumentEmbeddingInputHash({ document: created.document, revision: created.revision, chunk: created.chunks[0]!, ...space })
  }]));
  writeFileSync(queryEmbeddingFile, JSON.stringify({ ...space, vector }));
  expect(await handleDocumentsCommand({ command: "document-reindex", flags: { surface: "codex", localIndex, embeddingFile }, runtimeStore, ...scope })).toEqual({ updated: 1, stale: 0 });
  const result = await handleDocumentsCommand({ command: "document-search", flags: { surface: "codex", query: "password renewal", localIndex, queryEmbeddingFile, verbose: true }, runtimeStore, ...scope }) as { items: { document: { id: string }; semanticSimilarity: number }[] };
  expect(result.items[0]?.document.id).toBe(created.document.id);
  expect(result.items[0]?.semanticSimilarity).toBe(1);
  runtimeStore.archiveDocument({ ...scope, documentId: created.document.id, parentRevisionId: created.revision.id });
  expect(await handleDocumentsCommand({ command: "document-reindex", flags: { surface: "codex", localIndex, pruneIndex: true }, runtimeStore, ...scope })).toMatchObject({ examined: 1, removed: 1, reachedEnd: true });
});

it("rejects a viewer's embeddingFile replacement for a readable shared document and preserves owner hits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "serai-cli-local-doc-viewer-")); directories.push(dir);
  const prepared = new InMemoryHubStore(createDemoDataset());
  const { document, revision, chunks } = prepared.upsertDocument({ ...scope, path: "notes/rotation.md", title: "Rotate credentials", content: "Retire obsolete access strings and issue replacements." });
  const seed = prepared.snapshot();
  seed.resourceMarkings.find(row => row.resourceKind === "document" && row.resourceId === document.id)!.audience = "project-shared";
  const viewer = { ...scope, actorId: "agent_readonly" };
  expect(canReadDocument(seed, document, viewer)).toBe(true);
  expect(canMutateDocument(seed, document, viewer)).toBe(false);
  const runtimeStore = new SqliteHubStore(seed, join(dir, "hub.sqlite")); stores.push(runtimeStore);
  const space = { provider: "supplied-fixture", model: "viewer-directions-v1", dimensions: 3, inputVersion: GEMINI_EMBEDDING_INPUT_VERSION };
  const embeddingFile = join(dir, "vectors.json"); const queryEmbeddingFile = join(dir, "query.json"); const localIndex = join(dir, "index.sqlite");
  const original = { ...space, workspaceId: document.workspaceId, projectId: document.projectId, documentId: document.id,
    retrievalRecordId: documentChunkRetrievalRecordId(chunks[0]!), vector: [1, 0, 0],
    embeddingInputHash: localDocumentEmbeddingInputHash({ document, revision, chunk: chunks[0]!, ...space }) };
  writeFileSync(embeddingFile, JSON.stringify([original]));
  writeFileSync(queryEmbeddingFile, JSON.stringify({ ...space, vector: original.vector }));
  const update = { command: "document-reindex", flags: { surface: "codex", localIndex, embeddingFile }, runtimeStore, ...scope };
  expect(await handleDocumentsCommand(update)).toEqual({ updated: 1, stale: 0 });
  const search = { command: "document-search", flags: { surface: "codex", query: "password renewal", localIndex, queryEmbeddingFile, verbose: true }, runtimeStore, ...scope };
  const before = await handleDocumentsCommand(search) as { items: { document: { id: string }; semanticSimilarity: number }[] };
  expect(before.items).toHaveLength(1);
  expect(before.items[0]).toMatchObject({ document: { id: document.id }, semanticSimilarity: 1 });
  writeFileSync(embeddingFile, JSON.stringify([{ ...original, vector: [0, 1, 0] }]));
  await expect(handleDocumentsCommand({ ...update, ...viewer })).rejects.toThrow(/mutation/);
  expect((await handleDocumentsCommand(search) as typeof before).items).toEqual(before.items);
});

it("requires the SQLite backend and explicit query/index pair", async () => {
  const runtimeStore = new InMemoryHubStore(createDemoDataset());
  await expect(handleDocumentsCommand({ command: "document-search", flags: { surface: "codex", query: "anything", localIndex: "unused" }, runtimeStore, ...scope })).rejects.toThrow(/both --localIndex and --queryEmbeddingFile/);
  await expect(handleDocumentsCommand({ command: "document-search", flags: { surface: "codex", query: "anything", localIndex: "unused", queryEmbeddingFile: "unused" }, runtimeStore, ...scope })).rejects.toThrow(/selected SQLite/);
  await expect(handleDocumentsCommand({ command: "document-reindex", flags: { surface: "codex", localIndex: "unused" }, runtimeStore, ...scope })).rejects.toThrow(/selected SQLite/);
  await expect(handleDocumentsCommand({ command: "document-reindex", flags: { surface: "codex", pruneIndex: true }, runtimeStore, ...scope })).rejects.toThrow(/require --localIndex/);
});

it("binds local CLI updates and stale pruning to the caller's current document audience", async () => {
  const dir = mkdtempSync(join(tmpdir(), "serai-cli-local-doc-scope-")); directories.push(dir);
  const prepared = new InMemoryHubStore(createDemoDataset());
  const created = ["private", "shared"].map(name => prepared.upsertDocument({ ...scope, path: `notes/${name}.md`, title: name, content: `Existing ${name} document.` }));
  const seed = prepared.snapshot();
  seed.resourceMarkings.find(row => row.resourceKind === "document" && row.resourceId === created[1]!.document.id)!.audience = "project-shared";
  const runtimeStore = new SqliteHubStore(seed, join(dir, "hub.sqlite")); stores.push(runtimeStore);
  const space = { provider: "supplied-fixture", model: "scope-directions-v1", dimensions: 3, inputVersion: GEMINI_EMBEDDING_INPUT_VERSION };
  const embeddingFile = join(dir, "vectors.json"); const localIndex = join(dir, "index.sqlite");
  writeFileSync(embeddingFile, JSON.stringify(created.map(({ document, revision, chunks }) => ({
    ...space, workspaceId: document.workspaceId, projectId: document.projectId, documentId: document.id,
    retrievalRecordId: documentChunkRetrievalRecordId(chunks[0]!), vector: [1, 0, 0],
    embeddingInputHash: localDocumentEmbeddingInputHash({ document, revision, chunk: chunks[0]!, ...space })
  }))));
  const request = { command: "document-reindex", flags: { surface: "codex", localIndex, embeddingFile }, runtimeStore, ...scope };
  await expect(handleDocumentsCommand({ ...request, actorId: "agent_readonly" })).rejects.toThrow(/inaccessible or missing/);
  expect(await handleDocumentsCommand(request)).toEqual({ updated: 2, stale: 0 });
  for (const { document } of created) runtimeStore.archiveDocument({ ...scope, documentId: document.id, parentRevisionId: document.currentRevisionId });
  const prune = { ...request, flags: { surface: "codex", localIndex, pruneIndex: true }, actorId: "agent_readonly" };
  expect(await handleDocumentsCommand(prune)).toMatchObject({ examined: 1, removed: 1, reachedEnd: true });
  expect(await handleDocumentsCommand({ ...prune, actorId: scope.actorId })).toMatchObject({ examined: 1, removed: 1, reachedEnd: true });
});
