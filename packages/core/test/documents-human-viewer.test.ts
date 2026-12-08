import { describe, expect, it } from "vitest";

import { getDocumentContextFromSemanticHits, searchDocumentsFromSemanticHits } from "../src/documents.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HubDataset } from "../src/types.js";

// ws_demo membership (from createDemoDataset): user_avenox = owner, user_ayse = editor,
// user_reader = viewer. A doc written by an agent defaults to seat-private, owned by the
// agent's human owner. These tests pin the owner-keyed viewer path used by session-
// authenticated web reads, where identity is the verified Supabase user (ownerId) and there
// is no client-supplied agent actorId.
const WS = "ws_demo";
const PROJ = "proj_serai";

function addAyseAgent(dataset: HubDataset): void {
  dataset.actors.push({
    id: "agent_ayse",
    workspaceId: WS,
    projectId: PROJ,
    ownerId: "user_ayse",
    surface: "cli",
    label: "Ayse Agent",
    runtimeFamily: "coding-agent",
    connectionMode: "cli",
    capabilities: ["context-read", "receipt-write"],
    displayName: "Ayse Agent"
  });
}

function seed(): { store: InMemoryHubStore; docId: string } {
  const dataset = createDemoDataset();
  addAyseAgent(dataset);
  const store = new InMemoryHubStore(dataset);
  // Ayse's agent writes a seat-private doc → marking { audience: "seat-private", seatOwnerId: "user_ayse" }.
  const created = store.upsertDocument({
    workspaceId: WS,
    projectId: PROJ,
    actorId: "agent_ayse",
    path: "notes/ayse-private.md",
    title: "Ayse Private",
    content: "# Ayse Private\n\nSecret launch metrics for the token sale."
  });
  return { store, docId: created.document.id };
}

function chunkIdFor(store: InMemoryHubStore, docId: string): string {
  const chunk = store.snapshot().documentChunks.find((item) => item.documentId === docId);
  if (!chunk) throw new Error("expected at least one chunk for the seeded document");
  return chunk.id;
}

describe("document reads resolve a session-authenticated human viewer by ownerId", () => {
  it("creates the doc as seat-private to the writing agent's human owner", () => {
    const { store, docId } = seed();
    const marking = store
      .snapshot()
      .resourceMarkings.find((item) => item.resourceKind === "document" && item.resourceId === docId);
    expect(marking).toMatchObject({ audience: "seat-private", seatOwnerId: "user_ayse" });
  });

  describe("getDocumentContent", () => {
    it("lets the owning seat's human read their own seat-private doc via ownerId (no actorId)", () => {
      const { store, docId } = seed();
      const content = store.getDocumentContent({
        workspaceId: WS,
        projectId: PROJ,
        ownerId: "user_ayse",
        documentId: docId,
        surface: "web"
      });
      expect(content.document.id).toBe(docId);
      expect(content.content).toContain("Secret launch metrics");
    });

    it("lets a workspace owner privileged-read another seat's private doc via ownerId", () => {
      const { store, docId } = seed();
      const content = store.getDocumentContent({
        workspaceId: WS,
        projectId: PROJ,
        ownerId: "user_avenox",
        documentId: docId,
        surface: "web"
      });
      expect(content.document.id).toBe(docId);
    });

    it("denies a non-privileged member (viewer) reading a seat-private doc via ownerId", () => {
      const { store, docId } = seed();
      expect(() =>
        store.getDocumentContent({
          workspaceId: WS,
          projectId: PROJ,
          ownerId: "user_reader",
          documentId: docId,
          surface: "web"
        })
      ).toThrow(/not readable/i);
    });
  });

  describe("listDocumentInventory", () => {
    it("includes the doc for the owning human and excludes it for a non-privileged viewer", () => {
      const { store, docId } = seed();
      const asAyse = store.listDocuments({ workspaceId: WS, projectId: PROJ, ownerId: "user_ayse", surface: "web" });
      expect(asAyse.documents.map((doc) => doc.id)).toContain(docId);

      const asReader = store.listDocuments({ workspaceId: WS, projectId: PROJ, ownerId: "user_reader", surface: "web" });
      expect(asReader.documents.map((doc) => doc.id)).not.toContain(docId);
    });
  });

  describe("searchDocuments", () => {
    it("returns the seat-private doc only to viewers whose access level permits it", () => {
      const { store, docId } = seed();
      const asAyse = store.searchDocuments({
        workspaceId: WS,
        projectId: PROJ,
        ownerId: "user_ayse",
        surface: "web",
        query: "launch metrics"
      });
      expect(asAyse.items.some((item) => item.document.id === docId)).toBe(true);

      const asReader = store.searchDocuments({
        workspaceId: WS,
        projectId: PROJ,
        ownerId: "user_reader",
        surface: "web",
        query: "launch metrics"
      });
      expect(asReader.items.some((item) => item.document.id === docId)).toBe(false);
    });
  });

  describe("searchDocumentsFromSemanticHits re-applies the audience gate to pgvector hits", () => {
    it("LEAK GUARD: drops a seat-private chunk hit for a viewer who cannot read the document", () => {
      const { store, docId } = seed();
      const hits = [{ chunkId: chunkIdFor(store, docId), score: 0.99 }];

      // The hybrid RPC (service_role, workspace-scoped) would have returned this chunk; the gate
      // must drop it for a non-privileged member.
      const asReader = searchDocumentsFromSemanticHits({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJ,
        ownerId: "user_reader",
        surface: "web",
        query: "launch metrics",
        hits
      });
      expect(asReader.items).toHaveLength(0);

      const asAyse = searchDocumentsFromSemanticHits({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJ,
        ownerId: "user_ayse",
        surface: "web",
        query: "launch metrics",
        hits
      });
      expect(asAyse.items.map((item) => item.document.id)).toEqual([docId]);
    });

    it("lets a workspace owner privileged-resolve another seat's hit, and the owning agent too", () => {
      const { store, docId } = seed();
      const hits = [{ chunkId: chunkIdFor(store, docId), score: 0.81 }];
      const asOwner = searchDocumentsFromSemanticHits({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJ,
        ownerId: "user_avenox",
        surface: "web",
        query: "metrics",
        hits
      });
      expect(asOwner.items.map((item) => item.document.id)).toEqual([docId]);

      const asAgent = searchDocumentsFromSemanticHits({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJ,
        actorId: "agent_ayse",
        surface: "web",
        query: "metrics",
        hits
      });
      expect(asAgent.items.map((item) => item.document.id)).toEqual([docId]);
    });

    it("drops hits referencing unknown or stale chunk ids without throwing", () => {
      const { store, docId } = seed();
      const result = searchDocumentsFromSemanticHits({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJ,
        ownerId: "user_ayse",
        surface: "web",
        query: "metrics",
        hits: [
          { chunkId: "chunk_does_not_exist", score: 0.9 },
          { chunkId: chunkIdFor(store, docId), score: 0.5 }
        ]
      });
      expect(result.items.map((item) => item.document.id)).toEqual([docId]);
      expect(result.retrievalReceipt).toBeTruthy();
    });

    it("threads the RPC's raw cosine to the surfaced item and omits it on lexical-only hits (T2a)", () => {
      const { store, docId } = seed();
      const result = searchDocumentsFromSemanticHits({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJ,
        ownerId: "user_ayse",
        surface: "web",
        query: "metrics",
        hits: [{ chunkId: chunkIdFor(store, docId), score: 0.081, semanticSimilarity: 0.734 }]
      });
      expect(result.items).toHaveLength(1);
      // `score` stays the RRF rank-fusion value; the cosine rides alongside so 0.081 can't be
      // misread as "8.1% relevant".
      expect(result.items[0]!.score).toBe(0.081);
      expect(result.items[0]!.semanticSimilarity).toBe(0.734);

      const lexicalOnly = searchDocumentsFromSemanticHits({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJ,
        ownerId: "user_ayse",
        surface: "web",
        query: "metrics",
        hits: [{ chunkId: chunkIdFor(store, docId), score: 0.081 }]
      });
      expect(lexicalOnly.items).toHaveLength(1);
      expect(lexicalOnly.items[0]!.semanticSimilarity).toBeUndefined();
    });

    it("preserves RPC hit order and honors maxItems", () => {
      const dataset = createDemoDataset();
      addAyseAgent(dataset);
      const store = new InMemoryHubStore(dataset);
      const a = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_ayse", path: "notes/a.md", title: "A", content: "# A\n\nAlpha note." });
      const b = store.upsertDocument({ workspaceId: WS, projectId: PROJ, actorId: "agent_ayse", path: "notes/b.md", title: "B", content: "# B\n\nBeta note." });
      const chunkA = chunkIdFor(store, a.document.id);
      const chunkB = chunkIdFor(store, b.document.id);

      const ordered = searchDocumentsFromSemanticHits({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJ,
        ownerId: "user_ayse",
        surface: "web",
        query: "note",
        hits: [
          { chunkId: chunkB, score: 0.95 },
          { chunkId: chunkA, score: 0.42 }
        ]
      });
      expect(ordered.items.map((item) => item.document.id)).toEqual([b.document.id, a.document.id]);

      const capped = searchDocumentsFromSemanticHits({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJ,
        ownerId: "user_ayse",
        surface: "web",
        query: "note",
        maxItems: 1,
        hits: [
          { chunkId: chunkB, score: 0.95 },
          { chunkId: chunkA, score: 0.42 }
        ]
      });
      expect(capped.items).toHaveLength(1);
      expect(capped.items[0]?.document.id).toBe(b.document.id);
      expect(capped.retrievalReceipt.metadata).toMatchObject({ mode: "document-search-semantic" });
    });
  });

  describe("getDocumentContextFromSemanticHits re-applies the document-context gates (ctx-v3 T3)", () => {
    function seedMultiChunk(): { store: InMemoryHubStore; docId: string; chunkIds: string[] } {
      const { store } = seed();
      // Long enough to chunk into multiple pieces (chunker targets ~700 tokens per doc chunk).
      const body = Array.from({ length: 240 }, (_, index) =>
        `Paragraph ${index}: launch metrics, vesting cliffs, and treasury runway notes for the token sale.`
      ).join("\n\n");
      const created = store.upsertDocument({
        workspaceId: WS,
        projectId: PROJ,
        actorId: "agent_ayse",
        path: "notes/ayse-metrics-long.md",
        title: "Ayse Metrics Long",
        content: `# Ayse Metrics Long\n\n${body}`
      });
      const docId = created.document.id;
      const snapshot = store.snapshot();
      const doc = snapshot.documents.find((item) => item.id === docId)!;
      const chunkIds = snapshot.documentChunks
        .filter((chunk) => chunk.documentId === docId && chunk.revisionId === doc.currentRevisionId)
        .map((chunk) => chunk.id);
      expect(chunkIds.length).toBeGreaterThanOrEqual(2);
      return { store, docId, chunkIds };
    }

    it("preserves RPC hit order, dedupes, and records the semantic receipt evidence", () => {
      const { store, docId, chunkIds } = seedMultiChunk();
      // Reverse of natural chunk order + a duplicate — RPC relevance order must win, once.
      const hits = [
        { chunkId: chunkIds[1]!, score: 0.09, semanticSimilarity: 0.81 },
        { chunkId: chunkIds[1]!, score: 0.09, semanticSimilarity: 0.81 },
        { chunkId: chunkIds[0]!, score: 0.04 }
      ];
      const result = getDocumentContextFromSemanticHits({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJ,
        ownerId: "user_ayse",
        surface: "web",
        documentId: docId,
        query: "vesting cliffs",
        hits
      });
      expect(result.chunks.map((chunk) => chunk.id)).toEqual([chunkIds[1], chunkIds[0]]);
      expect(result.content.length).toBeGreaterThan(0);
      expect(result.retrievalReceipt.metadata).toMatchObject({
        mode: "document-context-semantic",
        documentId: docId,
        candidateHitCount: 2
      });
      const evidence = result.retrievalReceipt.metadata?.hits as Array<{ chunkId: string; semanticSimilarity?: number }>;
      expect(evidence[0]).toMatchObject({ chunkId: chunkIds[1], semanticSimilarity: 0.81 });
      expect(evidence[1]!.semanticSimilarity).toBeUndefined();
    });

    it("drops hits for other documents' chunks and unknown chunk ids without throwing", () => {
      const { store, docId: privateDocId } = seed();
      const multi = seedMultiChunk();
      const foreignChunk = chunkIdFor(store, privateDocId);
      const result = getDocumentContextFromSemanticHits({
        dataset: multi.store.snapshot(),
        workspaceId: WS,
        projectId: PROJ,
        ownerId: "user_ayse",
        surface: "web",
        documentId: multi.docId,
        query: "metrics",
        hits: [
          { chunkId: foreignChunk, score: 0.9 }, // sibling document — must never surface here
          { chunkId: "chunk_does_not_exist", score: 0.8 },
          { chunkId: multi.chunkIds[0]!, score: 0.1 }
        ]
      });
      expect(result.chunks.map((chunk) => chunk.id)).toEqual([multi.chunkIds[0]]);
    });

    it("LEAK GUARD: still denies a non-privileged viewer even with pre-ranked hits in hand", () => {
      const { store, docId } = seed();
      expect(() =>
        getDocumentContextFromSemanticHits({
          dataset: store.snapshot(),
          workspaceId: WS,
          projectId: PROJ,
          ownerId: "user_reader",
          surface: "web",
          documentId: docId,
          query: "launch metrics",
          hits: [{ chunkId: chunkIdFor(store, docId), score: 0.99 }]
        })
      ).toThrow(/not readable/i);
    });

    it("slices to maxChunks and reports truncation against the resolved candidate set", () => {
      const { store, docId, chunkIds } = seedMultiChunk();
      const result = getDocumentContextFromSemanticHits({
        dataset: store.snapshot(),
        workspaceId: WS,
        projectId: PROJ,
        ownerId: "user_ayse",
        surface: "web",
        documentId: docId,
        query: "runway",
        maxChunks: 1,
        hits: chunkIds.map((chunkId, index) => ({ chunkId, score: 0.5 - index * 0.1 }))
      });
      expect(result.chunks).toHaveLength(1);
      expect(result.retrievalReceipt.truncated).toBe(true);
    });
  });

  describe("store.searchDocumentsSemantic degrades to audience-gated keyword search off Supabase", () => {
    it("returns the doc to the owning human and withholds it from a non-privileged viewer", async () => {
      const { store, docId } = seed();
      const asAyse = await store.searchDocumentsSemantic({
        workspaceId: WS,
        projectId: PROJ,
        ownerId: "user_ayse",
        surface: "web",
        query: "launch metrics"
      });
      expect(asAyse.items.some((item) => item.document.id === docId)).toBe(true);

      const asReader = await store.searchDocumentsSemantic({
        workspaceId: WS,
        projectId: PROJ,
        ownerId: "user_reader",
        surface: "web",
        query: "launch metrics"
      });
      expect(asReader.items.some((item) => item.document.id === docId)).toBe(false);
    });
  });

  describe("actor-keyed reads are unchanged", () => {
    it("still lets the owning agent read its own seat-private doc by actorId", () => {
      const { store, docId } = seed();
      const content = store.getDocumentContent({
        workspaceId: WS,
        projectId: PROJ,
        actorId: "agent_ayse",
        documentId: docId,
        surface: "web"
      });
      expect(content.document.id).toBe(docId);
    });

    it("prefers actorId when both are supplied, so a low-access ownerId cannot downgrade an agent's seat", () => {
      const { store, docId } = seed();
      const content = store.getDocumentContent({
        workspaceId: WS,
        projectId: PROJ,
        actorId: "agent_ayse",
        ownerId: "user_reader",
        documentId: docId,
        surface: "web"
      });
      expect(content.document.id).toBe(docId);
    });
  });
});
