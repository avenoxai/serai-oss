import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle, buildHostContextBundle, createDemoDataset, type ContextBundle, type RetrievalItem } from "@serai/core";
import { buildHarnessContextInjectionResult } from "../src/harness-hook.js";

const ref = (id: string) => ({ sourceKind: "memories", sourceId: id, citationId: `cite_${id}` });
function memory(id: string, content = `Admitted evidence ${id}`): RetrievalItem {
  return {
    id: `retr_${id}`, workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
    ...ref(id), sourceKind: "memories", title: id, content, score: 1, tokenCount: 10,
    scopePath: `memories/${id}`, semanticPath: "project.fact", redactedForEmbedding: false
  };
}
function bundle(items: RetrievalItem[]): ContextBundle {
  return {
    workspace: { id: "ws_demo", name: "Fixture" }, items,
    memories: [{ id: "stale", subject: "STALE_COLLECTION_ROW", content: "Rejected evidence must stay rejected" }],
    skills: [], citations: items.map((item) => ({ id: item.citationId, ...ref(item.sourceId) }))
  } as unknown as ContextBundle;
}

describe("filesystem memory evidence delivery", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-09-12T00:00:00Z")); });
  afterEach(() => vi.useRealTimers());

  it("renders admitted evidence absent from collections and never revives rejected collection rows", () => {
    const result = buildHarnessContextInjectionResult(bundle([memory("live_only")]));
    expect(result.text).toContain("Admitted evidence live_only");
    expect(result.text).not.toContain("STALE_COLLECTION_ROW");
    expect(result.evidenceDelivery).toMatchObject({
      selectionBasis: "context.items", selected: [ref("live_only")], delivered: [{ ...ref("live_only"), contentTruncated: false }], dropped: []
    });
  });

  it("does not turn an empty admitted slate into collection recall", () => {
    const result = buildHarnessContextInjectionResult(bundle([]));
    expect(result.text).not.toContain("Relevant memories:");
    expect(result.evidenceDelivery).toMatchObject({ selected: [], delivered: [], dropped: [] });
  });

  it("does not label structured facts encoded in the memory retrieval source as memories", () => {
    const fact = { ...memory("structured_fact"), metadata: { structuredPrimary: true } };
    const result = buildHarnessContextInjectionResult(bundle([fact]));
    expect(result.text).not.toContain("Relevant memories:");
    expect(result.evidenceDelivery).toMatchObject({ selected: [], delivered: [] });
  });

  it("separates admitted selection, preview limits, and content truncation", () => {
    const result = buildHarnessContextInjectionResult(bundle([
      memory("first", "x".repeat(121)), memory("second"), memory("third"), memory("fourth")
    ]), { injectionTokenCap: 2000 });
    expect(result.text).toContain("x".repeat(120) + "…");
    expect(result.text).not.toContain("Admitted evidence fourth");
    expect(result.evidenceDelivery.selected).toEqual(["first", "second", "third", "fourth"].map(ref));
    expect(result.evidenceDelivery.delivered).toEqual([
      { ...ref("first"), contentTruncated: true },
      { ...ref("second"), contentTruncated: false },
      { ...ref("third"), contentTruncated: false }
    ]);
    expect(result.evidenceDelivery.dropped).toEqual([{ ...ref("fourth"), reason: "preview-limit" }]);
  });

  it("records no delivered identities when the final budget drops the memory section", () => {
    const result = buildHarnessContextInjectionResult(bundle([memory("selected")]), { injectionTokenCap: 1 });
    expect(result.droppedSections).toContain("memories");
    expect(result.text).not.toContain("Admitted evidence selected");
    expect(result.text).toContain("hub context-frame --include memories");
    expect(result.evidenceDelivery).toMatchObject({
      selected: [ref("selected")], delivered: [], dropped: [{ ...ref("selected"), reason: "budget" }]
    });
  });

  it("bounds identity metadata without hiding selection or drop overflow", () => {
    const result = buildHarnessContextInjectionResult(bundle(Array.from({ length: 140 }, (_, i) => memory(`m_${i}`))), { injectionTokenCap: 2000 });
    expect(result.evidenceDelivery).toMatchObject({ selectedCount: 140, deliveredCount: 3, droppedCount: 137 });
    expect(result.evidenceDelivery.selected.length).toBeLessThanOrEqual(128);
    expect(result.evidenceDelivery.dropped.length).toBeLessThanOrEqual(128);
    expect(result.evidenceDelivery.omittedSelectedCount).toBe(140 - result.evidenceDelivery.selected.length);
    expect(result.evidenceDelivery.omittedDroppedCount).toBe(137 - result.evidenceDelivery.dropped.length);
    expect(result.evidenceDelivery.delivered).toHaveLength(3);
  });

  it("preserves known retrieval truncation when the admitted preview fits without further shortening", () => {
    const item = { ...memory("upstream_preview", "A short retrieval preview"), metadata: { retrievalContentTruncated: true } };
    const result = buildHarnessContextInjectionResult(bundle([item]));
    expect(result.text).toContain("A short retrieval preview");
    expect(result.evidenceDelivery.delivered).toEqual([{ ...ref("upstream_preview"), contentTruncated: true }]);
  });

  it.each(["sourceId", "citationId"] as const)("bounds identity fields without silently rewriting an oversized %s", (field) => {
    const item = { ...memory("large_identity"), [field]: "x".repeat(513) };
    const result = buildHarnessContextInjectionResult(bundle([item]));
    expect(result.text).toContain("Admitted evidence large_identity");
    expect(result.evidenceDelivery).toMatchObject({
      selectedCount: 1, deliveredCount: 1, droppedCount: 0,
      selected: [], delivered: [], dropped: [],
      omittedSelectedCount: 1, omittedDeliveredCount: 1, omittedDroppedCount: 0
    });
    expect(JSON.stringify(result.evidenceDelivery)).not.toContain("x".repeat(512));
  });

  it.each([1, 4000])("caps serialized Unicode identity metadata at 8 KiB independently of text admission (budget %i)", (injectionTokenCap) => {
    const items = Array.from({ length: 140 }, (_, i) => ({
      ...memory(`m_${i}`), sourceId: `${i}_${"界".repeat(i === 139 ? 1000 : 500)}`,
      citationId: `${i}_${"語".repeat(500)}`
    }));
    const result = buildHarnessContextInjectionResult(bundle(items), { injectionTokenCap });
    const ledger = result.evidenceDelivery;
    expect(Buffer.byteLength(JSON.stringify(ledger), "utf8")).toBeLessThanOrEqual(8192);
    const deliveredCount = injectionTokenCap === 1 ? 0 : 3;
    expect(ledger).toMatchObject({ selectedCount: 140, deliveredCount, droppedCount: 140 - deliveredCount });
    expect(ledger.omittedSelectedCount).toBe(140 - ledger.selected.length);
    expect(ledger.omittedDeliveredCount).toBe(deliveredCount - ledger.delivered.length);
    expect(ledger.omittedDroppedCount).toBe(ledger.droppedCount - ledger.dropped.length);
    if (deliveredCount) {
      expect(result.text).toContain("Admitted evidence m_0");
      expect(result.text).toContain("Admitted evidence m_2");
      expect(ledger.delivered.length).toBeGreaterThan(0);
      expect(ledger.selected).toEqual([]); // delivered refs consume the byte budget first
    } else expect(result.text).not.toContain("Admitted evidence m_0");
    for (const reference of [...ledger.selected, ...ledger.delivered, ...ledger.dropped]) {
      expect(items.some((item) => item.sourceId === reference.sourceId && item.citationId === reference.citationId)).toBe(true);
    }
  });

  it("preserves actual host live-retrieval source and citation provenance through filesystem delivery", async () => {
    const dataset = createDemoDataset();
    const input = {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const,
      task: "quartz lighthouse recovery", include: ["memories" as const], framePurpose: "boot" as const,
      budget: { maxItems: 1, maxTokens: 4000 }, externalMemory: true
    };
    const fetchHits = vi.fn(async () => [{
      id: "live_quartz", memory: "Quartz lighthouse recovery uses the amber switch.", score: 1,
      metadata: { workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId, namespace: "project.fact", subject: "Quartz lighthouse recovery" }
    }]);
    const context = await buildHostContextBundle({
      snapshot: () => dataset, fallback: (request) => buildContextBundle(dataset, request),
      fetchHits, resolveCredential: () => "FAKE_TEST_CREDENTIAL", env: {}
    }, input);
    expect(fetchHits).toHaveBeenCalledOnce();
    expect(context.retrieval.externalMemory).toMatchObject({ status: "executed", merged: 1 });
    const selected = context.items.find((item) => item.content.includes("amber switch"));
    expect(selected).toBeDefined();
    expect(context.memories.some((item) => item.id === selected!.sourceId)).toBe(false);
    expect(context.citations).toContainEqual(expect.objectContaining({
      id: selected!.citationId, sourceKind: selected!.sourceKind, sourceId: selected!.sourceId
    }));
    const result = buildHarnessContextInjectionResult(context, { injectionTokenCap: 4000 });
    expect(result.text).toContain("Quartz lighthouse recovery uses the amber switch.");
    expect(result.evidenceDelivery.delivered).toContainEqual({
      sourceKind: selected!.sourceKind, sourceId: selected!.sourceId, citationId: selected!.citationId, contentTruncated: false
    });
  });
});
