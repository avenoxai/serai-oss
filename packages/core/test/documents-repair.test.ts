import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  documentIndexJobsWithEmbeddingStatus,
  documentRecordWithWriteCompleteness,
  documentWriteCompletenessFromMetadata,
  pendingDocumentEmbeddingIds,
  repairIncompleteDocumentWrites
} from "../src/documents.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
};

describe("document write repair", () => {
  it("rolls forward a document whose revision persisted but chunk and index rows did not", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.upsertDocument({
      ...scope,
      path: "bulk/repairable.md",
      title: "Repairable",
      content: "# Repairable\n\nunique repair token alpha\n",
      embeddingMode: "deferred"
    });
    const dataset = store.snapshot();
    dataset.documentChunks = dataset.documentChunks.filter((chunk) => chunk.documentId !== created.document.id);
    dataset.documentIndexJobs = dataset.documentIndexJobs.filter((job) => job.documentId !== created.document.id);
    const documentIndex = dataset.documents.findIndex((document) => document.id === created.document.id);
    dataset.documents[documentIndex] = documentRecordWithWriteCompleteness(created.document, "pending", "2026-06-11T22:00:00.000Z");

    expect(store.searchDocuments({ ...scope, surface: "codex", query: "unique repair token", maxItems: 5 }).items).toHaveLength(0);

    const repair = repairIncompleteDocumentWrites({
      dataset,
      ...scope,
      now: "2026-06-11T22:01:00.000Z"
    });
    for (const chunk of repair.chunks) store.appendDocumentChunk(chunk);
    for (const job of repair.indexJobs) store.appendDocumentIndexJob(job);
    for (const document of repair.documents) store.appendDocument(document);

    expect(repair).toMatchObject({
      scanned: expect.any(Number),
      repairedDocuments: 1,
      chunksCreated: created.chunks.length,
      indexJobsCreated: 1,
      documentsMarkedComplete: 1,
      unrepairable: 0
    });
    const repaired = store.snapshot().documents.find((document) => document.id === created.document.id)!;
    expect(documentWriteCompletenessFromMetadata(repaired.metadata)).toMatchObject({
      status: "complete",
      revisionId: created.revision.id,
      expectedChunkCount: created.chunks.length,
      embeddingStatus: "pending"
    });
    expect(store.searchDocuments({ ...scope, surface: "codex", query: "unique repair token", maxItems: 5 }).items[0]?.document.id).toBe(
      created.document.id
    );
  });

  it("hides pending documents when the revision did not persist and repair cannot roll forward", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.upsertDocument({
      ...scope,
      path: "bulk/unrepairable.md",
      title: "Unrepairable",
      content: "# Unrepairable\n\nunique pending-only token\n",
      embeddingMode: "deferred"
    });
    const dataset = store.snapshot();
    dataset.documentRevisions = dataset.documentRevisions.filter((revision) => revision.documentId !== created.document.id);
    dataset.documentChunks = dataset.documentChunks.filter((chunk) => chunk.documentId !== created.document.id);
    dataset.documentIndexJobs = dataset.documentIndexJobs.filter((job) => job.documentId !== created.document.id);
    const documentIndex = dataset.documents.findIndex((document) => document.id === created.document.id);
    dataset.documents[documentIndex] = documentRecordWithWriteCompleteness(created.document, "pending", "2026-06-11T22:00:00.000Z");

    expect(store.searchDocuments({ ...scope, surface: "codex", query: "unique pending-only token", maxItems: 5 }).items).toHaveLength(0);
    expect(store.listDocuments({ ...scope, surface: "codex", status: "active" }).documents.some((document) => document.id === created.document.id)).toBe(
      false
    );
    expect(() => store.getDocumentContent({ ...scope, surface: "codex", documentId: created.document.id })).toThrow(/not readable/);

    const repair = repairIncompleteDocumentWrites({
      dataset,
      ...scope,
      now: "2026-06-11T22:01:00.000Z"
    });

    expect(repair).toMatchObject({
      repairedDocuments: 0,
      documentsMarkedComplete: 0,
      unrepairable: 1
    });

    const restored = store.upsertDocument({
      ...scope,
      path: "bulk/unrepairable.md",
      title: "Unrepairable",
      content: "# Unrepairable\n\nunique pending-only token restored\n",
      embeddingMode: "deferred"
    });

    expect(documentWriteCompletenessFromMetadata(restored.document.metadata)).toMatchObject({ status: "complete" });
    expect(restored.revision).toMatchObject({ version: 1, operation: "create", parentRevisionId: undefined });
    expect(store.searchDocuments({ ...scope, surface: "codex", query: "pending-only token restored", maxItems: 5 }).items[0]?.document.id).toBe(
      created.document.id
    );
  });

  it("tracks and clears pending semantic embedding work through index-job metadata", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.upsertDocument({
      ...scope,
      path: "bulk/pending-embedding.md",
      title: "Pending Embedding",
      content: "# Pending\n\nsemantic queue marker\n",
      embeddingMode: "deferred"
    });

    expect(pendingDocumentEmbeddingIds({ dataset: store.snapshot(), ...scope })).toContain(created.document.id);

    const updatedJobs = documentIndexJobsWithEmbeddingStatus({
      dataset: store.snapshot(),
      documentIds: [created.document.id],
      status: "succeeded",
      now: "2026-06-11T22:02:00.000Z",
      metadata: { embedded: created.chunks.length, tokensEmbedded: 123, deferred: 0 }
    });
    expect(updatedJobs).toHaveLength(1);
    for (const job of updatedJobs) store.appendDocumentIndexJob(job);

    expect(pendingDocumentEmbeddingIds({ dataset: store.snapshot(), ...scope })).not.toContain(created.document.id);
    expect(updatedJobs[0]?.metadata).toMatchObject({ embeddingStatus: "succeeded", embedded: created.chunks.length });
  });

  it("honors explicit zero limits for repair scans and pending embedding ids", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.upsertDocument({
      ...scope,
      path: "bulk/zero-limit.md",
      title: "Zero Limit",
      content: "# Zero Limit\n\nzero limit repair token\n",
      embeddingMode: "deferred"
    });
    const dataset = store.snapshot();
    dataset.documentChunks = dataset.documentChunks.filter((chunk) => chunk.documentId !== created.document.id);
    dataset.documentIndexJobs = dataset.documentIndexJobs.filter((job) => job.documentId !== created.document.id);
    const documentIndex = dataset.documents.findIndex((document) => document.id === created.document.id);
    dataset.documents[documentIndex] = documentRecordWithWriteCompleteness(created.document, "pending", "2026-06-11T22:00:00.000Z");

    expect(repairIncompleteDocumentWrites({
      dataset,
      ...scope,
      maxDocuments: 0,
      now: "2026-06-11T22:01:00.000Z"
    })).toMatchObject({
      scanned: 0,
      repairedDocuments: 0,
      chunksCreated: 0,
      indexJobsCreated: 0,
      documentsMarkedComplete: 0,
      unrepairable: 0
    });
    expect(pendingDocumentEmbeddingIds({ dataset, ...scope, limit: 0 })).toEqual([]);
  });
});

describe("document repair exact job evidence selection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-11T22:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it.each([NaN, Infinity, -Infinity])("keeps a pending revision incomplete when its durable chunk index is %s", (chunkIndex) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const written = store.upsertDocument({ ...scope, path: "repair/nonfinite-chunk.md", content: "# Repair boundary\n\nReal current revision content." });
    const dataset = structuredClone(store.snapshot());
    const chunk = dataset.documentChunks.find((row) => row.id === written.chunks[0]!.id)!;
    expect(chunk.revisionId).toBe(written.revision.id);
    chunk.chunkIndex = chunkIndex;
    dataset.documentIndexJobs = dataset.documentIndexJobs.filter((job) => job.documentId !== written.document.id);
    const documentIndex = dataset.documents.findIndex((row) => row.id === written.document.id);
    dataset.documents[documentIndex] = documentRecordWithWriteCompleteness(written.document, "pending", "2026-06-11T22:00:00Z");
    const before = structuredClone(dataset);

    const repaired = repairIncompleteDocumentWrites({ dataset, ...scope, documentIds: [written.document.id], now: "2026-06-11T22:01:00Z" });
    expect(repaired.scanned).toBe(1);
    expect(repaired.warnings).toEqual([`Document ${written.document.id} has 1 stale current-revision chunk row(s); repair kept them because deletion requires the durable store.`]);
    expect(repaired.chunksCreated).toBe(1);
    expect(repaired.chunks).toHaveLength(1);
    expect(repaired.chunks[0]).toMatchObject({ documentId: written.document.id, revisionId: written.revision.id, chunkIndex: written.chunks[0]!.chunkIndex });
    expect(repaired).toMatchObject({ documentsMarkedComplete: 0, indexJobsCreated: 0, documents: [], indexJobs: [] });
    expect(dataset).toEqual(before);
    expect(documentWriteCompletenessFromMetadata(dataset.documents[documentIndex]!.metadata)?.status).toBe("pending");

    // Replaying the proposed missing rows cannot erase the stale durable row or manufacture completion.
    dataset.documentChunks.push(...repaired.chunks);
    const replay = repairIncompleteDocumentWrites({ dataset, ...scope, documentIds: [written.document.id], now: "2026-06-11T22:02:00Z" });
    expect(replay).toMatchObject({ chunksCreated: 0, documentsMarkedComplete: 0, indexJobsCreated: 0, documents: [], indexJobs: [] });
    expect(replay.warnings).toEqual(repaired.warnings);
    expect(dataset.documentChunks.find((row) => row.id === chunk.id)?.chunkIndex).toBe(chunkIndex);
  });

  it.each([
    ["malformed versus pre-epoch", "not-an-instant", "1960-01-01T00:00:00Z"],
    ["submillisecond", "2026-06-11T12:00:00.000400Z", "2026-06-11T14:00:00.000500+02:00"]
  ])("uses the correct complete job (%s) without creating redundant repair work", (_label, olderAt, newerAt) => {
    const store = new InMemoryHubStore(createDemoDataset());
    const written = store.upsertDocument({ ...scope, path: "repair/job-clock.md", content: "# Job clock\n\nReal indexed content." });
    const wrong = { ...written.indexJob, id: "z_old_job", queuedAt: olderAt, chunkCount: written.chunks.length + 1 };
    const correct = { ...written.indexJob, id: "A_new_job", queuedAt: newerAt };
    for (const jobs of [[wrong, correct], [correct, wrong]]) {
      const dataset = store.snapshot();
      dataset.documentIndexJobs = jobs;
      const before = structuredClone(dataset);
      const repaired = repairIncompleteDocumentWrites({ dataset, ...scope, documentIds: [written.document.id], now: "2026-06-11T22:01:00Z" });
      expect(repaired.scanned).toBe(1);
      expect(repaired).toMatchObject({ repairedDocuments: 0, chunksCreated: 0, indexJobsCreated: 0, documentsMarkedComplete: 0, unrepairable: 0 });
      expect(repaired.indexJobs).toEqual([]);
      expect(dataset).toEqual(before);
    }
  });

  it("breaks exact job-instant ties by binary ID rather than input position", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const written = store.upsertDocument({ ...scope, path: "repair/job-tie.md", content: "# Job tie\n\nReal indexed content." });
    const wrong = { ...written.indexJob, id: "A_job", queuedAt: "2026-06-11T12:00:00.000500Z", chunkCount: written.chunks.length + 1 };
    const correct = { ...written.indexJob, id: "a_job", queuedAt: "2026-06-11T14:00:00.000500+02:00" };
    for (const jobs of [[wrong, correct], [correct, wrong]]) {
      const dataset = store.snapshot();
      dataset.documentIndexJobs = jobs;
      const repaired = repairIncompleteDocumentWrites({ dataset, ...scope, documentIds: [written.document.id], now: "2026-06-11T22:01:00Z" });
      expect(repaired.scanned).toBe(1);
      expect(repaired.indexJobsCreated).toBe(0);
      expect(repaired.repairedDocuments).toBe(0);
    }
  });

  it("creates fresh job evidence when all competing job timestamps are invalid", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const written = store.upsertDocument({ ...scope, path: "repair/job-unknown.md", content: "# Unknown jobs\n\nReal indexed content." });
    const wrong = { ...written.indexJob, id: "A_unknown", queuedAt: "not-an-instant", chunkCount: written.chunks.length + 1 };
    const correct = { ...written.indexJob, id: "z_unknown", queuedAt: "2026-02-30T12:00:00Z" };
    const now = "2026-06-11T22:01:00Z";
    for (const jobs of [[wrong, correct], [correct, wrong]]) {
      const dataset = store.snapshot();
      dataset.documentIndexJobs = jobs;
      const before = structuredClone(dataset);
      const repaired = repairIncompleteDocumentWrites({ dataset, ...scope, documentIds: [written.document.id], now });
      expect(repaired).toMatchObject({ scanned: 1, repairedDocuments: 1, chunksCreated: 0, indexJobsCreated: 1, documentsMarkedComplete: 0, unrepairable: 0 });
      expect(repaired.indexJobs).toHaveLength(1);
      expect(repaired.indexJobs[0]).toMatchObject({ documentId: written.document.id, revisionId: written.revision.id, reason: "repair-sweep", chunkCount: written.chunks.length, queuedAt: now });
      expect(documentWriteCompletenessFromMetadata(repaired.indexJobs[0]?.metadata)).toMatchObject({ status: "complete", revisionId: written.revision.id, expectedChunkCount: written.chunks.length });
      expect(dataset).toEqual(before);
    }
  });
});
