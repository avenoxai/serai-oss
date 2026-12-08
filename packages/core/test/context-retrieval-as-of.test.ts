import { describe, expect, it, vi } from "vitest";
import { buildContextBundle, buildContextFrameFromBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { retrieveForContext } from "../src/retrieval.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";
import type { ContextFrameV1, HubDataset, MemoryRecord, RetrievalItem } from "../src/types.js";

const NOW = new Date("2026-07-18T12:00:00.000Z");
const MARKER = "asofprobe";
const MEMORY_COUNT = 40;

function evidenceTuning(): HubTuning {
  const knob = DEFAULT_TUNING.knobs["frame.evidencePresentationEnabled"]!;
  return {
    tuningVersion: `${DEFAULT_TUNING.tuningVersion}+asof.evidence`,
    knobs: { ...DEFAULT_TUNING.knobs, "frame.evidencePresentationEnabled": { ...knob, value: 1 } }
  };
}

function dayIso(offsetDays: number): string {
  return new Date(NOW.getTime() - offsetDays * 24 * 60 * 60 * 1000).toISOString();
}

/** A crowded workspace: far more matching memories than any collection keeps after
 * `clampCollectionLimit(input.limit, 16)`, plus one indexed CODE document, which has no
 * collection branch in the frame's bundle lookup at all. */
function crowdedDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.memories = [];
  for (let index = 0; index < MEMORY_COUNT; index += 1) {
    dataset.memories.push({
      id: `memory_${MARKER}_${index}`,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      namespace: "team",
      subject: `${MARKER} subject ${index}`,
      content: `${MARKER} crowded workspace memory ${index}`,
      source: "agent",
      confidence: 1,
      createdAt: dayIso(index + 1)
    } as MemoryRecord);
  }

  dataset.documents.push({
    id: "doc_asof_code",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    contextSourceId: "ctx_prd",
    sourceUri: "file:///repo/src/asof.ts",
    path: "src/asof.ts",
    title: `${MARKER} code module`,
    mimeType: "text/plain",
    kind: "code",
    status: "active",
    currentRevisionId: "rev_asof_code",
    currentVersion: 1,
    contentHash: "hash_asof_code",
    createdBy: "agent_codex",
    updatedBy: "agent_codex",
    createdAt: dayIso(40),
    updatedAt: dayIso(40),
    lastIndexedAt: dayIso(40)
  });
  dataset.documentRevisions.push({
    id: "rev_asof_code",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    documentId: "doc_asof_code",
    version: 1,
    operation: "create",
    actorId: "agent_codex",
    sourceUri: "file:///repo/src/asof.ts",
    path: "src/asof.ts",
    title: `${MARKER} code module`,
    mimeType: "text/plain",
    kind: "code",
    extractionMode: "markdown",
    content: `${MARKER} crowded workspace code`,
    contentHash: "hash_asof_code",
    byteLength: 40,
    createdAt: dayIso(40)
  });
  dataset.documentChunks.push({
    id: "chunk_asof_code",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    documentId: "doc_asof_code",
    revisionId: "rev_asof_code",
    chunkIndex: 0,
    content: `${MARKER} crowded workspace code`,
    contentHash: "hash_asof_code_chunk",
    tokenCount: 4,
    tokenizerName: "serai-tokenizer",
    tokenizerLibrary: "serai",
    tokenizerLibraryVersion: "0.0.0",
    chunkerVersion: "test",
    embeddingModel: "deterministic-local",
    embeddingDimensions: 1536,
    scopePath: "src/asof.ts",
    semanticPath: `${MARKER} code module`,
    createdAt: dayIso(40)
  });
  // A prose document whose ROW was touched long after its current revision was written. The two
  // dates disagree on purpose, so the chosen `docs` as-of semantic is pinned rather than incidental.
  dataset.documents.push({
    id: "doc_asof_prose",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    contextSourceId: "ctx_prd",
    sourceUri: "file:///repo/docs/asof.md",
    path: "docs/asof.md",
    title: `${MARKER} prose note`,
    mimeType: "text/markdown",
    kind: "markdown",
    status: "active",
    currentRevisionId: "rev_asof_prose",
    currentVersion: 1,
    contentHash: "hash_asof_prose",
    createdBy: "agent_codex",
    updatedBy: "agent_codex",
    createdAt: dayIso(30),
    updatedAt: dayIso(1),
    lastIndexedAt: dayIso(1)
  });
  dataset.documentRevisions.push({
    id: "rev_asof_prose",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    documentId: "doc_asof_prose",
    version: 1,
    operation: "create",
    actorId: "agent_codex",
    sourceUri: "file:///repo/docs/asof.md",
    path: "docs/asof.md",
    title: `${MARKER} prose note`,
    mimeType: "text/markdown",
    kind: "markdown",
    extractionMode: "markdown",
    content: `${MARKER} crowded workspace prose`,
    contentHash: "hash_asof_prose",
    byteLength: 42,
    createdAt: dayIso(30)
  });
  dataset.documentChunks.push({
    id: "chunk_asof_prose",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    documentId: "doc_asof_prose",
    revisionId: "rev_asof_prose",
    chunkIndex: 0,
    content: `${MARKER} crowded workspace prose`,
    contentHash: "hash_asof_prose_chunk",
    tokenCount: 4,
    tokenizerName: "serai-tokenizer",
    tokenizerLibrary: "serai",
    tokenizerLibraryVersion: "0.0.0",
    chunkerVersion: "test",
    embeddingModel: "deterministic-local",
    embeddingDimensions: 1536,
    scopePath: "docs/asof.md",
    semanticPath: `${MARKER} prose note`,
    createdAt: dayIso(30)
  });
  return dataset;
}

const input = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  task: `${MARKER} crowded workspace`,
  forceRefresh: true
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function asOfOf(content: string): string | undefined {
  return /· as of ([^ ]+) ·/.exec(content)?.[1];
}

/**
 * Compile-time half of the strip invariant — `pnpm --filter @serai/core typecheck` runs
 * `tsconfig.test.json`, which includes `test/**`, so this is checked, not decorative. Putting
 * `asOf` back on the frame's item type turns `false` into the constraint violation and fails the
 * typecheck; the runtime half ("never ships the raw asOf string...", below) then stops being the
 * only thing standing between a future projection change and a silent frame-budget regression.
 */
type AssertTrue<T extends true> = T;
type FrameItem = ContextFrameV1["retrieval"]["items"][number];
export type FrameItemOmitsAsOf = AssertTrue<"asOf" extends keyof FrameItem ? false : true>;

describe("retrieval item as-of", () => {
  it("stamps the record's own date onto every dated retrieval item", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = crowdedDataset();
      const result = retrieveForContext(dataset, input, NOW);
      const memoryItem = result.items.find((item) => item.sourceId.startsWith(`memory_${MARKER}_`));
      const codeItem = result.items.find((item) => item.sourceKind === "repo_code");

      expect(memoryItem?.asOf).toBeDefined();
      const memory = dataset.memories.find((candidate) => candidate.id === memoryItem!.sourceId)!;
      expect(memoryItem!.asOf).toBe(memory.validAt ?? memory.createdAt);
      expect(codeItem?.asOf).toBe(dayIso(40));
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders a real date for retrieved memories whose collection row was truncated away", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = crowdedDataset();
      const tuning = evidenceTuning();
      // A high-tier budget selects up to 40 retrieval items while every collection keeps
      // `clampCollectionLimit(limit, 16)` rows — the exact crowding the defect lived in.
      const bundle = buildContextBundle(dataset, {
        ...input,
        tuning,
        budget: { tier: "custom", maxItems: 40, maxTokens: 400_000, perSourceSoftCap: 40, budgetMode: "wire" }
      });
      const frame = buildContextFrameFromBundle(bundle, { tuning, maxFrameTokens: 999_999 });

      const keptMemoryIds = new Set(bundle.memories.map((memory) => memory.id));
      const retrievedMemories = frame.retrieval.items.filter((item) =>
        item.sourceId.startsWith(`memory_${MARKER}_`));
      const droppedFromCollection = retrievedMemories.filter((item) => !keptMemoryIds.has(item.sourceId));

      // Guard the guard: the scenario is only meaningful while truncation actually bit.
      expect(dataset.memories.length).toBeGreaterThan(bundle.memories.length);
      expect(droppedFromCollection.length).toBeGreaterThan(0);

      for (const item of retrievedMemories) {
        const asOf = asOfOf(item.content);
        expect(asOf, item.sourceId).toMatch(ISO_DATE);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders a real date for a repo_code item, which has no bundle collection to fall back to", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = crowdedDataset();
      const tuning = evidenceTuning();
      const bundle = buildContextBundle(dataset, { ...input, tuning });
      const frame = buildContextFrameFromBundle(bundle, { tuning, maxFrameTokens: 999_999 });
      const codeItem = frame.retrieval.items.find((item) => item.sourceKind === "repo_code");

      expect(codeItem).toBeDefined();
      expect(asOfOf(codeItem!.content)).toBe(dayIso(40).slice(0, 10));
      expect(codeItem!.content).not.toContain("as of n/a");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps explicit item metadata ahead of the carried date, and the bundle lookup behind it", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = crowdedDataset();
      const tuning = evidenceTuning();
      const base = retrieveForContext(dataset, input, NOW);
      const template = base.items[0]!;
      const memory = dataset.memories[3]!;
      const items: RetrievalItem[] = [
        // metadata.validAt beats the carried asOf.
        { ...template, id: "item_meta_wins", sourceKind: "memories", sourceId: memory.id, content: "meta wins", citationId: "c_meta", asOf: dayIso(2), metadata: { validAt: "2026-01-05T09:00:00.000Z" } },
        // No metadata, no carried date: the bundle lookup still resolves the real row.
        { ...template, id: "item_bundle_fallback", sourceKind: "memories", sourceId: memory.id, content: "bundle fallback", citationId: "c_bundle", asOf: undefined, metadata: undefined },
        // No metadata, no carried date, unresolvable id: unknown age must stay "n/a".
        { ...template, id: "item_unknown", sourceKind: "memories", sourceId: "memory_not_in_dataset", content: "unknown", citationId: "c_unknown", asOf: undefined, metadata: undefined },
        // A carried date that cannot be parsed degrades to "n/a" rather than to the compile date.
        { ...template, id: "item_bad_asof", sourceKind: "tools", sourceId: "tool_bad", content: "bad asof", citationId: "c_bad", asOf: "not-a-date", metadata: undefined }
      ];
      const retrieval = {
        ...base,
        items,
        citations: [],
        receipt: { ...base.receipt, itemIds: items.map((item) => item.id), citationIds: [] },
        summary: { ...base.summary, sourceCounts: { memories: 3, tools: 1 } }
      };
      const bundle = buildContextBundle(dataset, { ...input, tuning }, { retrieval });
      const frame = buildContextFrameFromBundle(bundle, { tuning, maxFrameTokens: 999_999 });
      const byId = new Map(frame.retrieval.items.map((item) => [item.id, item.content]));

      expect(asOfOf(byId.get("item_meta_wins")!)).toBe("2026-01-05");
      expect(asOfOf(byId.get("item_bundle_fallback")!)).toBe((memory.validAt ?? memory.createdAt).slice(0, 10));
      expect(asOfOf(byId.get("item_unknown")!)).toBe("n/a");
      expect(asOfOf(byId.get("item_bad_asof")!)).toBe("n/a");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads a docs item's own revision date, not the document row's later updatedAt", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = crowdedDataset();
      const tuning = evidenceTuning();
      const bundle = buildContextBundle(dataset, { ...input, tuning });
      const frame = buildContextFrameFromBundle(bundle, { tuning, maxFrameTokens: 999_999 });
      const proseItem = frame.retrieval.items.find((item) => item.sourceId === "chunk_asof_prose");
      const document = dataset.documents.find((candidate) => candidate.id === "doc_asof_prose")!;

      expect(proseItem, "the prose chunk must be retrieved for this pin to mean anything").toBeDefined();
      // Guard the guard: the two candidate dates must actually disagree.
      expect(document.updatedAt).not.toBe(dayIso(30));
      // The item is a chunk of THAT revision, so the revision's date is when the shown content
      // became true; the row's updatedAt also moves on row-only edits and would overstate freshness.
      expect(asOfOf(proseItem!.content)).toBe(dayIso(30).slice(0, 10));
      expect(asOfOf(proseItem!.content)).not.toBe(document.updatedAt!.slice(0, 10));
    } finally {
      vi.useRealTimers();
    }
  });

  it("never ships the raw asOf string on a frame item, in either presentation mode", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = crowdedDataset();
      for (const tuning of [DEFAULT_TUNING, evidenceTuning()]) {
        const bundle = buildContextBundle(dataset, { ...input, tuning });
        const frame = buildContextFrameFromBundle(bundle, { tuning, maxFrameTokens: 999_999 });

        // The retrieval RESULT still carries it — that is where it is read from.
        expect(bundle.items.some((item) => typeof item.asOf === "string")).toBe(true);
        expect(frame.retrieval.items.length).toBeGreaterThan(0);
        for (const item of frame.retrieval.items) {
          expect(Object.prototype.hasOwnProperty.call(item, "asOf"), item.id).toBe(false);
        }
        expect(JSON.stringify(frame.retrieval.items)).not.toContain("asOf");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("strips an explicit `asOf: undefined` own key too — presence is the invariant, not the value", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = crowdedDataset();
      const bundle = buildContextBundle(dataset, { ...input, tuning: DEFAULT_TUNING });
      // The shape any `{ ...item, asOf: undefined }` spread produces (test fixtures build it, and
      // nothing stops a future builder from emitting it): the key is OWN and present while the
      // value is undefined. A value-keyed guard waves it through with the key still attached, and
      // `hasOwnProperty(frameItem, "asOf")` — the promise the frame projection makes — goes true.
      const injected = {
        ...bundle,
        items: bundle.items.map((item) => ({ ...item, asOf: undefined }))
      };

      // Guard the guard: every injected bundle item really does carry the own key.
      expect(injected.items.length).toBeGreaterThan(0);
      for (const item of injected.items) {
        expect(Object.prototype.hasOwnProperty.call(item, "asOf"), item.id).toBe(true);
        expect(item.asOf, item.id).toBeUndefined();
      }

      const frame = buildContextFrameFromBundle(injected, { tuning: DEFAULT_TUNING, maxFrameTokens: 999_999 });
      const frameIds = new Set(frame.retrieval.items.map((item) => item.id));

      expect(frame.retrieval.items.length).toBe(injected.items.length);
      for (const item of injected.items) expect(frameIds.has(item.id), item.id).toBe(true);
      for (const item of frame.retrieval.items) {
        expect(Object.prototype.hasOwnProperty.call(item, "asOf"), item.id).toBe(false);
      }
      expect(JSON.stringify(frame.retrieval.items)).not.toContain("asOf");
    } finally {
      vi.useRealTimers();
    }
  });

  it("costs the frame nothing: carrying the date leaves the default and boot frames byte-identical", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      // The frame body is a JSON.stringify measured against the frame budget, and on a boot frame
      // already at `frame.bootColdMaxTokens` every added byte is paid by evicting a ranked
      // retrieval item. `asOf` is read into `content` and stripped, so it must cost exactly zero.
      for (const framePurpose of [undefined, "boot" as const]) {
        const dataset = crowdedDataset();
        const withDate = buildContextBundle(dataset, {
          ...input,
          tuning: DEFAULT_TUNING,
          ...(framePurpose ? { framePurpose } : {})
        });
        const withoutDate = {
          ...withDate,
          items: withDate.items.map((item) => {
            const stripped = { ...item };
            delete stripped.asOf;
            return stripped;
          })
        };

        // Guard the guard: the two bundles must actually differ.
        expect(withDate.items.some((item) => typeof item.asOf === "string")).toBe(true);
        expect(withoutDate.items.some((item) => typeof item.asOf === "string")).toBe(false);

        const frameArgs = { tuning: DEFAULT_TUNING, ...(framePurpose ? { framePurpose } : {}) };
        const frameWith = buildContextFrameFromBundle(withDate, frameArgs);
        const frameWithout = buildContextFrameFromBundle(withoutDate, frameArgs);

        expect(frameWith.retrieval.items.length, String(framePurpose)).toBe(frameWithout.retrieval.items.length);
        expect(frameWith.diagnostics.bodyTokens, String(framePurpose)).toBe(frameWithout.diagnostics.bodyTokens);
        expect(JSON.stringify(frameWith), String(framePurpose)).toBe(JSON.stringify(frameWithout));
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
