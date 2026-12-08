import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as documents from "../src/documents.js";
import {
  getDocumentContext,
  searchDocuments,
  searchDocumentsFromSemanticHits
} from "../src/documents.js";
import { getDocumentContextFromSemanticHits, listDocumentsForScope } from "../src/documents/queries.js";
import { createDemoDataset } from "../src/fixtures.js";
import { sha256 } from "../src/receipt.js";
import { InMemoryHubStore } from "../src/store.js";
import { knobNumber } from "../src/tuning/index.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_query_twins", surface: "codex" as const };
const now = "2026-06-16T00:00:00.000Z";

function fixture() {
  const seed = createDemoDataset();
  seed.actors.push({
    id: scope.actorId, workspaceId: scope.workspaceId, projectId: scope.projectId,
    ownerId: "user_ayse", surface: "codex", label: "Query twins editor", displayName: "Query twins editor",
    runtimeFamily: "coding-agent", connectionMode: "cli", capabilities: ["context-read", "receipt-write"]
  });
  seed.documents = [];
  seed.documentRevisions = [];
  seed.documentChunks = [];
  seed.documentIndexJobs = [];
  const store = new InMemoryHubStore(seed);
  const visible = store.upsertDocument({ ...scope, contextSourceId: "ctx_prd", path: "notes/visible.md", title: "Visible", content: "Twin token body", now });
  const privateDoc = store.upsertDocument({ ...scope, actorId: "agent_codex", contextSourceId: "ctx_prd", path: "notes/private.md", content: "Twin token private", now });
  const archived = store.upsertDocument({ ...scope, contextSourceId: "ctx_prd", path: "notes/archived.md", content: "Twin token archived", now });
  const otherSource = store.upsertDocument({ ...scope, contextSourceId: "ctx_avenoxos", path: "notes/other-source.md", content: "Twin token source", now });
  const dataset = store.snapshot();
  dataset.documents.find((item) => item.id === archived.document.id)!.status = "archived";
  const chunk = visible.chunks[0]!;
  // Enough real-shaped current chunks to exercise both caps and both defaults, with identical
  // relevance so lexical insertion order is the equivalent semantic hit order.
  const count = Math.max(knobNumber("documents.searchMaxItems"), knobNumber("documents.contextMaxChunks")) + 3;
  const chunks = Array.from({ length: count }, (_, index) => ({ ...chunk, id: `twin_visible_chunk_${index}`, chunkIndex: index }));
  dataset.documentChunks = dataset.documentChunks.filter((item) => item.documentId !== visible.document.id);
  dataset.documentChunks.unshift(...chunks);
  const foreign = { ...visible.document, id: "twin_foreign_doc", projectId: "proj_other", currentRevisionId: "twin_foreign_revision" };
  dataset.documents.push(foreign);
  dataset.documentRevisions.push({ ...visible.revision, id: foreign.currentRevisionId, documentId: foreign.id, projectId: foreign.projectId });
  const foreignChunk = { ...chunk, id: "twin_foreign_chunk", documentId: foreign.id, revisionId: foreign.currentRevisionId, projectId: foreign.projectId };
  const staleChunk = { ...chunk, id: "twin_stale_chunk", revisionId: "twin_old_revision" };
  dataset.documentRevisions.push({ ...visible.revision, id: staleChunk.revisionId, version: 0 });
  dataset.documentChunks.push(foreignChunk, staleChunk);
  const forbidden = [privateDoc.chunks[0]!, archived.chunks[0]!, otherSource.chunks[0]!, foreignChunk, staleChunk];
  const hits = [...forbidden, ...chunks].map((item, index) => ({ chunkId: item.id, score: 1 / (index + 1) }));
  hits.unshift({ chunkId: "twin_unknown_chunk", score: 10 });
  return { dataset, visible, chunks, forbidden, hits, input: { ...scope, dataset, contextSourceId: "ctx_prd", query: "", now } };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now));
});
afterEach(() => vi.useRealTimers());

const limits = [0, 1, 1000, undefined];

describe("next-wave document history and inventory boundaries", () => {
  const reader = { ...scope, actorId: "agent_codex" };
  function historyFixture() {
    const store = new InMemoryHubStore(createDemoDataset());
    const revisions = [
      ["2026-06-10T12:00:00.000000100Z", `# Older\n${"a".repeat(1000)}`],
      ["2026-06-10T15:00:00.000000200+03:00", "# Middle\nShort."],
      ["2026-06-11T12:00:00.000000100Z", `# Newest\n${"c".repeat(50)}`]
    ].map(([createdAt, content]) => store.upsertDocument({
      ...reader, path: "history/exact-window.md", content: content!, now: createdAt!
    }));
    return { store, revisions, documentId: revisions[0]!.document.id };
  }

  it.each(["", "not-an-instant", "2026-02-30T12:00:00Z", "2026-06-11T12:00:00"])("refuses invalid history now %s before appending retrieval evidence", (invalidNow) => {
    const { store, documentId } = historyFixture();
    const before = structuredClone(store.snapshot());
    expect(() => store.getDocumentHistory({ ...reader, documentId, now: invalidNow })).toThrow(/now|instant|timestamp/i);
    expect(store.snapshot()).toEqual(before);
  });

  it("selects the exact one-day window while retaining the smaller-byte count alternative", () => {
    const { store, revisions, documentId } = historyFixture();
    const input = { ...reader, documentId, windowDays: 1, now: "2026-06-11T12:00:00.000000150Z" };
    const window = store.getDocumentHistory({ ...input, maxChanges: 3, maxDiffLines: 2 });
    expect(window.revisions.map((revision) => revision.id)).toEqual([revisions[2]!.revision.id, revisions[1]!.revision.id]);
    expect(window.retention).toMatchObject({ selectedBy: "window-days", windowChangeCount: 2, maxChangeCount: 3 });
    expect(window.retention.windowBytes).toBeLessThan(window.retention.maxChangeBytes);
    expect(window.retrievalReceipt.itemIds).toEqual(window.revisions.map((revision) => revision.id));
    const count = store.getDocumentHistory({ ...input, maxChanges: 1 });
    expect(count.revisions.map((revision) => revision.id)).toEqual([revisions[2]!.revision.id]);
    expect(count.retention).toMatchObject({ selectedBy: "max-changes", windowChangeCount: 2, maxChangeCount: 1 });
    expect(count.retention.maxChangeBytes).toBeLessThan(count.retention.windowBytes);
  });

  it("retains the newest revision when the history window is empty", () => {
    const { store, revisions, documentId } = historyFixture();
    const result = store.getDocumentHistory({ ...reader, documentId, windowDays: 1, maxChanges: 3, now: "2026-06-20T12:00:00Z" });
    expect(result.revisions.map((revision) => revision.id)).toEqual([revisions[2]!.revision.id]);
    expect(result.retention).toMatchObject({ selectedBy: "window-days", windowChangeCount: 1, maxChangeCount: 3 });
  });

  it("retains sequence-authoritative count fallback without fabricating an unknown stored time", () => {
    const { store, revisions, documentId } = historyFixture();
    const latest = revisions[2]!.revision;
    store.appendDocumentRevision({ ...latest, createdAt: "unknown-legacy-time" });
    const result = store.getDocumentHistory({ ...reader, documentId, windowDays: 1, maxChanges: 1, now: "2026-06-11T12:00:00.000000150Z" });
    expect(result.retention.selectedBy).toBe("max-changes");
    expect(result.revisions.map((revision) => [revision.id, revision.createdAt])).toEqual([[latest.id, "unknown-legacy-time"]]);
    expect(result.currentRevision.id).toBe(latest.id);
  });

  it("orders real document paths and folder siblings with binary ties in either insertion order", () => {
    const paths = ["a.md", "A.md", "z/inside.md", "Z/inside.md"];
    for (const ordered of [paths, [...paths].reverse()]) {
      const seed = createDemoDataset();
      seed.documents = []; seed.documentRevisions = []; seed.documentChunks = []; seed.documentIndexJobs = [];
      const store = new InMemoryHubStore(seed);
      ordered.forEach((path) => store.upsertDocument({ ...reader, path, content: `# ${path}`, now }));
      const inventory = store.listDocuments({ ...reader, now });
      expect(inventory.documents.map((document) => document.path)).toEqual(["A.md", "Z/inside.md", "a.md", "z/inside.md"]);
      expect(inventory.tree.map((node) => [node.type, node.path])).toEqual([
        ["folder", "Z"], ["folder", "z"], ["document", "A.md"], ["document", "a.md"]
      ]);
    }
  });

  it("orders scoped stored update instants precisely and keeps unknown time below pre-epoch evidence", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const times = ["2026-06-10T12:00:00.000000100Z", "2026-06-10T15:00:00.000000200+03:00", "1960-01-01T00:00:00Z", "2026-06-10T12:00:00Z"];
    const written = times.map((time, index) => store.upsertDocument({ ...reader, path: `ordering/${index}.md`, content: `# ${index}`, now: time }));
    const dataset = store.snapshot();
    const ids = written.map((result) => result.document.id);
    dataset.documents = dataset.documents.filter((document) => ids.includes(document.id));
    dataset.documents.find((document) => document.id === ids[3])!.updatedAt = "not-an-instant";
    for (const ordered of [dataset.documents, [...dataset.documents].reverse()]) {
      expect(listDocumentsForScope({ ...dataset, documents: ordered }, reader.workspaceId, reader.projectId).map((document) => document.id))
        .toEqual([ids[1], ids[0], ids[2], ids[3]]);
    }
  });
});

describe("searchDocuments and searchDocumentsFromSemanticHits", () => {
  it.each(limits)("preserves ACL corpus, receipt keys, citation formulas and maxItems=%s", (maxItems) => {
    const { input, chunks, hits } = fixture();
    const lexical = searchDocuments({ ...input, maxItems });
    const semantic = searchDocumentsFromSemanticHits({ ...input, maxItems, hits });
    const limit = maxItems === 1000 ? knobNumber("documents.searchMaxItems")
      : maxItems === undefined ? knobNumber("documents.searchDefaultMaxItems") : 1;
    const expectedIds = chunks.slice(0, limit).map((chunk) => chunk.id);
    expect(lexical.items.map((item) => item.chunk.id)).toEqual(expectedIds);
    expect(semantic.items.map((item) => item.chunk.id)).toEqual(expectedIds);
    expect(Object.keys(lexical.retrievalReceipt.metadata!)).toEqual(["mode", "contextSourceId", "searchedDocumentCount"]);
    expect(Object.keys(semantic.retrievalReceipt.metadata!)).toEqual(["mode", "contextSourceId", "searchedDocumentCount", "candidateHitCount"]);
    expect(lexical.retrievalReceipt.metadata).toEqual({ mode: "document-search", contextSourceId: "ctx_prd", searchedDocumentCount: 1 });
    expect(semantic.retrievalReceipt.metadata).toEqual({ mode: "document-search-semantic", contextSourceId: "ctx_prd", searchedDocumentCount: 1, candidateHitCount: chunks.length });
    for (const result of [lexical, semantic]) {
      expect(result.retrievalReceipt.itemIds).toEqual(expectedIds);
      expect(result.retrievalReceipt.id).toBe(`retrieval_${sha256({ query: input.query, itemIds: expectedIds, now }).slice(0, 24)}`);
      expect(result.retrievalReceipt.citationIds).toEqual(expectedIds.map((chunkId) => `citation_${sha256({ chunkId, query: input.query }).slice(0, 24)}`));
      expect(result.retrievalReceipt.truncated).toBe(expectedIds.length < chunks.length);
      expect(result.retrievalReceipt.budget.maxItems).toBe(limit);
    }
  });

  it("shares source-alias matching and owner-only viewer identity without widening scope", () => {
    const { input, chunks, hits } = fixture();
    const aliased = { ...input, actorId: undefined, ownerId: "user_ayse", contextSourceId: "repo", maxItems: 1000 };
    const lexical = searchDocuments(aliased);
    const semantic = searchDocumentsFromSemanticHits({ ...aliased, hits });
    const expectedIds = chunks.slice(0, knobNumber("documents.searchMaxItems")).map((chunk) => chunk.id);
    expect(lexical.items.map((item) => item.chunk.id)).toEqual(expectedIds);
    expect(semantic.items.map((item) => item.chunk.id)).toEqual(expectedIds);
    expect(semantic.retrievalReceipt.metadata?.candidateHitCount).toBe(chunks.length);
    const unscoped = { ...input, projectId: undefined };
    expect(searchDocuments(unscoped).items).toEqual([]);
    const excluded = searchDocumentsFromSemanticHits({ ...unscoped, hits });
    expect(excluded.items).toEqual([]);
    expect(excluded.retrievalReceipt.metadata?.candidateHitCount).toBe(0);
    expect(excluded.retrievalReceipt.truncated).toBe(false);
  });

  it("counts readable semantic candidates before facets, and facets precede slicing", () => {
    const { input, chunks, hits } = fixture();
    const query = "kind:markdown path:visible typo:unknown";
    const lexical = searchDocuments({ ...input, query, maxItems: 1 });
    // Unknown facet text stays in the lexical query, so add it to the readable corpus.
    for (const chunk of chunks) chunk.content += " typo:unknown";
    const withText = searchDocuments({ ...input, query, maxItems: 1 });
    const semantic = searchDocumentsFromSemanticHits({ ...input, query, maxItems: 1, hits });
    expect(lexical.items).toEqual([]);
    expect(withText.items.map((item) => item.chunk.id)).toEqual([chunks[0]!.id]);
    expect(semantic.items.map((item) => item.chunk.id)).toEqual([chunks[0]!.id]);
    for (const result of [withText, semantic]) {
      expect(result.retrievalReceipt.citationIds).toEqual([`citation_${sha256({ chunkId: chunks[0]!.id, query }).slice(0, 24)}`]);
      expect(result.retrievalReceipt.truncated).toBe(true);
    }
    const tail = { appliedFacets: { kind: "markdown", path: "visible" }, textQuery: "typo:unknown", unknownFacetTokens: ["typo:unknown"] };
    expect(withText.retrievalReceipt.metadata).toEqual({ mode: "document-search", contextSourceId: "ctx_prd", searchedDocumentCount: 1, ...tail });
    expect(semantic.retrievalReceipt.metadata).toEqual({ mode: "document-search-semantic", contextSourceId: "ctx_prd", searchedDocumentCount: 1, candidateHitCount: chunks.length, ...tail });
    expect(Object.keys(semantic.retrievalReceipt.metadata!)).toEqual(["mode", "contextSourceId", "searchedDocumentCount", "candidateHitCount", "appliedFacets", "textQuery", "unknownFacetTokens"]);
    const excluded = searchDocumentsFromSemanticHits({ ...input, query: "path:absent", maxItems: 1, hits });
    expect(excluded.items).toEqual([]);
    expect(excluded.retrievalReceipt.truncated).toBe(false);
    expect(excluded.retrievalReceipt.metadata?.candidateHitCount).toBe(chunks.length);
  });

  it("reveals no raw RPC hit count or truncation when all hits fail the gate", () => {
    const { input, forbidden } = fixture();
    const result = searchDocumentsFromSemanticHits({ ...input, hits: forbidden.map((chunk) => ({ chunkId: chunk.id, score: 1 })), maxItems: 1 });
    expect(result.items).toEqual([]);
    expect(result.retrievalReceipt.metadata?.candidateHitCount).toBe(0);
    expect(result.retrievalReceipt.truncated).toBe(false);
  });

  it("preserves semantic duplicate hits and positive-only rounded cosine metadata", () => {
    const { input, chunks } = fixture();
    const result = searchDocumentsFromSemanticHits({ ...input, hits: [
      { chunkId: chunks[0]!.id, score: 0.123456789, semanticSimilarity: 0.987654321 },
      { chunkId: chunks[0]!.id, score: 0.1, semanticSimilarity: 0 },
      { chunkId: chunks[1]!.id, score: 0.2, semanticSimilarity: -1 }
    ] });
    expect(result.items.map(({ chunk, score, semanticSimilarity }) => ({ id: chunk.id, score, ...(semanticSimilarity !== undefined ? { semanticSimilarity } : {}) }))).toEqual([
      { id: chunks[0]!.id, score: 0.123457, semanticSimilarity: 0.987654 },
      { id: chunks[0]!.id, score: 0.1 },
      { id: chunks[1]!.id, score: 0.2 }
    ]);
    expect(result.retrievalReceipt.metadata?.candidateHitCount).toBe(3);
  });
});

describe("getDocumentContext and getDocumentContextFromSemanticHits", () => {
  it.each(limits)("preserves context receipt and maxChunks=%s after dropping foreign/stale/duplicate hits", (maxChunks) => {
    const { input, visible, chunks, hits } = fixture();
    const contextInput = { ...input, documentId: visible.document.id, maxChunks };
    const lexical = getDocumentContext(contextInput);
    const semantic = getDocumentContextFromSemanticHits({ ...contextInput, hits: [...hits, hits.at(-1)!] });
    const limit = maxChunks === 1000 ? knobNumber("documents.contextMaxChunks")
      : maxChunks === undefined ? knobNumber("documents.contextDefaultMaxChunks") : 1;
    const expected = chunks.slice(0, limit);
    expect(lexical.chunks).toEqual(expected);
    expect(semantic.chunks).toEqual(expected);
    expect(lexical.revision).toEqual(semantic.revision);
    expect(lexical.document).toEqual(semantic.document);
    expect(Object.keys(lexical.retrievalReceipt.metadata!)).toEqual(["mode", "documentId", "revisionId"]);
    expect(Object.keys(semantic.retrievalReceipt.metadata!)).toEqual(["mode", "documentId", "revisionId", "candidateHitCount", "hits"]);
    expect(lexical.retrievalReceipt.metadata).toEqual({ mode: "document-context", documentId: visible.document.id, revisionId: visible.revision.id });
    expect(semantic.retrievalReceipt.metadata).toEqual({ mode: "document-context-semantic", documentId: visible.document.id, revisionId: visible.revision.id, candidateHitCount: chunks.length, hits: expected.map((chunk, index) => ({ chunkId: chunk.id, score: Number(hits[index + 6]!.score.toFixed(6)) })) });
    for (const result of [lexical, semantic]) {
      expect(result.content).toBe(expected.map((chunk) => chunk.content).join("\n\n"));
      expect(result.retrievalReceipt.id).toBe(`retrieval_${sha256({ query: input.query, itemIds: expected.map((chunk) => chunk.id), now }).slice(0, 24)}`);
      expect(result.retrievalReceipt.citationIds).toEqual(expected.map((chunk) => `citation_${sha256({ chunkId: chunk.id, mode: "document-context" }).slice(0, 24)}`));
      expect(result.retrievalReceipt.truncated).toBe(expected.length < chunks.length);
      expect(result.retrievalReceipt.budget.maxItems).toBe(limit);
    }
  });

  it("retains RPC order and the first duplicate's evidence rather than sorting by score", () => {
    const { input, visible, chunks } = fixture();
    const result = getDocumentContextFromSemanticHits({ ...input, documentId: visible.document.id, hits: [
      { chunkId: chunks[3]!.id, score: 0.2, semanticSimilarity: 0 },
      { chunkId: chunks[0]!.id, score: 0.8, semanticSimilarity: -1 },
      { chunkId: chunks[3]!.id, score: 0.9, semanticSimilarity: 0.7 }
    ] });
    expect(result.chunks.map((chunk) => chunk.id)).toEqual([chunks[3]!.id, chunks[0]!.id]);
    expect(result.retrievalReceipt.metadata?.hits).toEqual([
      { chunkId: chunks[3]!.id, score: 0.2 },
      { chunkId: chunks[0]!.id, score: 0.8 }
    ]);
    expect(result.retrievalReceipt.metadata?.candidateHitCount).toBe(2);
    expect(result.retrievalReceipt.truncated).toBe(false);
  });

  it("preserves the default context query and redacts raw revision references", () => {
    const { input, visible, hits } = fixture();
    const revision = input.dataset.documentRevisions.find((item) => item.id === visible.revision.id)!;
    revision.rawContentRef = "vault://query-twins/raw";
    const contextInput = { ...input, documentId: visible.document.id, query: undefined };
    for (const result of [getDocumentContext(contextInput), getDocumentContextFromSemanticHits({ ...contextInput, hits })]) {
      expect(result.retrievalReceipt.query).toBe(`document:${visible.document.id}:context`);
      expect(result.revision.rawContentRef).toBeUndefined();
    }
    expect(revision.rawContentRef).toBe("vault://query-twins/raw");
  });

  it("keeps the two context truncation denominators distinct for sparse or empty hit sets", () => {
    const { input, visible, chunks } = fixture();
    const contextInput = { ...input, documentId: visible.document.id, maxChunks: 1 };
    expect(getDocumentContext(contextInput).retrievalReceipt.truncated).toBe(true);
    chunks[0]!.content += " twinnarrow";
    const narrowedLexical = getDocumentContext({ ...contextInput, query: "twinnarrow", maxChunks: 10 });
    expect(narrowedLexical.chunks.map((chunk) => chunk.id)).toEqual([chunks[0]!.id]);
    // Lexical truncation compares against all revision chunks, including nonmatching chunks.
    expect(narrowedLexical.retrievalReceipt.truncated).toBe(true);
    const semantic = getDocumentContextFromSemanticHits({ ...contextInput, hits: [{ chunkId: chunks[0]!.id, score: 0.5, semanticSimilarity: 0.123456789 }] });
    expect(semantic.retrievalReceipt.truncated).toBe(false);
    expect(semantic.retrievalReceipt.metadata?.hits).toEqual([{ chunkId: chunks[0]!.id, score: 0.5, semanticSimilarity: 0.123457 }]);
    const empty = getDocumentContextFromSemanticHits({ ...contextInput, hits: [] });
    expect(empty.chunks).toEqual([]);
    expect(empty.content).toBe("");
    expect(empty.retrievalReceipt.truncated).toBe(false);
    expect(empty.retrievalReceipt.metadata?.candidateHitCount).toBe(0);
  });

  it.each(["private", "archived", "missing", "revision-private"])("retains exact rejection for %s context", (kind) => {
    const { input, visible, forbidden } = fixture();
    let documentId = visible.document.id;
    let expected = "";
    let revisionId: string | undefined;
    if (kind === "private") {
      documentId = forbidden[0]!.documentId;
      expected = `Document ${documentId} is not readable by this actor.`;
    } else if (kind === "archived") {
      documentId = forbidden[1]!.documentId;
      expected = `Document ${documentId} was not found in scope.`;
    } else if (kind === "missing") {
      documentId = "twin_missing_document";
      expected = `Document ${documentId} was not found in scope.`;
    } else {
      revisionId = "twin_old_revision";
      const document = input.dataset.documents.find((item) => item.id === visible.document.id)!;
      document.createdBy = "agent_codex";
      const marking = input.dataset.resourceMarkings.find((item) => item.resourceId === document.id)!;
      marking.audience = "project-shared";
      marking.seatOwnerId = "user_avenox";
      const revision = input.dataset.documentRevisions.find((item) => item.id === revisionId)!;
      revision.metadata = { ...revision.metadata, revisionVisibility: { audience: "seat-private", seatOwnerId: "user_reader", projectId: scope.projectId, capturedAt: now } };
      expected = `Revision ${revision.id} is not readable by this actor.`;
    }
    const exact = new RegExp(`^${expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
    expect(() => getDocumentContext({ ...input, documentId, revisionId })).toThrow(exact);
    expect(() => getDocumentContextFromSemanticHits({ ...input, documentId, revisionId, hits: [] })).toThrow(exact);
  });
});

it.each(["buildDocumentLinkIndex", "rawDocumentStaleness", "documentMatchesContextSource", "readableDocumentSearchCorpus", "clampDocumentSearchMaxItems", "clampDocumentContextMaxChunks", "loadReadableContextRevision", "buildDocumentSearchReceipt", "buildDocumentContextResult"])("keeps %s off the public documents barrel", (name) => {
  expect(Object.hasOwn(documents, name)).toBe(false);
});
