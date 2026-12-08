import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDocumentContextFromSemanticHits, searchDocumentsFromSemanticHits } from "../src/documents.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { DEFAULT_TUNING, type HubTuning } from "../src/tuning/index.js";

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };

function tuningWithLimits(defaultLimit: number, hardLimit = 50): HubTuning {
  const knobs = { ...DEFAULT_TUNING.knobs };
  for (const [name, value] of [
    ["documents.contextDefaultMaxChunks", defaultLimit], ["documents.contextMaxChunks", hardLimit],
    ["documents.searchDefaultMaxItems", defaultLimit], ["documents.searchMaxItems", hardLimit]
  ] as const) {
    knobs[name] = { ...knobs[name]!, value };
  }
  return { ...DEFAULT_TUNING, knobs };
}

function fixture() {
  const seed = new InMemoryHubStore(createDemoDataset());
  const created = seed.upsertDocument({ ...SCOPE, path: "tuning/parity.md", title: "Orchard parity", content: "Orchard parity source." });
  const dataset = seed.snapshot();
  const chunk = dataset.documentChunks.find((item) => item.documentId === created.document.id)!;
  const chunks = Array.from({ length: 16 }, (_, index) => ({
    ...chunk, id: `document_tuning_chunk_${index}`, content: `Orchard parity section ${index}.`
  }));
  dataset.documentChunks = dataset.documentChunks.filter((item) => item.documentId !== created.document.id).concat(chunks);
  const store = new InMemoryHubStore(dataset);
  const hits = chunks.map((item, index) => ({ chunkId: item.id, score: 1 - index / 100, semanticSimilarity: 0.8 }));
  return { store, documentId: created.document.id, hits };
}

describe("document tuning parity", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-10-12T00:00:00.000Z")); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([3, 12])("returns %i tuned context chunks on lexical, semantic projection and fallback paths", async (limit) => {
    const { store, documentId, hits } = fixture();
    const input = { ...SCOPE, documentId, query: "orchard", tuning: tuningWithLimits(limit) };
    expect(store.snapshot().documentChunks.filter((chunk) => chunk.documentId === documentId)).toHaveLength(16);
    expect(store.getDocumentContext(input).chunks).toHaveLength(limit);
    expect((await store.getDocumentContextSemantic(input)).chunks).toHaveLength(limit);
    expect(getDocumentContextFromSemanticHits({ ...input, dataset: store.snapshot(), hits }).chunks).toHaveLength(limit);
  });

  it.each([3, 12])("returns %i tuned search items on lexical, semantic projection and fallback paths", async (limit) => {
    const { store, hits } = fixture();
    const input = { ...SCOPE, query: "orchard", tuning: tuningWithLimits(limit) };
    expect(store.searchDocuments(input).items).toHaveLength(limit);
    expect((await store.searchDocumentsSemantic(input)).items).toHaveLength(limit);
    expect(searchDocumentsFromSemanticHits({ ...input, dataset: store.snapshot(), hits }).items).toHaveLength(limit);
  });

  it("caps explicit context and search limits using the same tuned hard boundary", async () => {
    const { store, documentId, hits } = fixture();
    const tuning = tuningWithLimits(12, 4);
    const contextInput = { ...SCOPE, documentId, query: "orchard", tuning, maxChunks: 16 };
    const searchInput = { ...SCOPE, query: "orchard", tuning, maxItems: 16 };
    expect(store.getDocumentContext(contextInput).chunks).toHaveLength(4);
    expect((await store.getDocumentContextSemantic(contextInput)).chunks).toHaveLength(4);
    expect(getDocumentContextFromSemanticHits({ ...contextInput, dataset: store.snapshot(), hits }).chunks).toHaveLength(4);
    expect(store.searchDocuments(searchInput).items).toHaveLength(4);
    expect((await store.searchDocumentsSemantic(searchInput)).items).toHaveLength(4);
    expect(searchDocumentsFromSemanticHits({ ...searchInput, dataset: store.snapshot(), hits }).items).toHaveLength(4);
  });
});
