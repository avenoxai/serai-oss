import { describe, expect, it } from "vitest";

import {
  DOCUMENT_SEARCH_SNIPPET_MAX_CHARS,
  buildCompactDocumentSearchSnippet,
  projectDocumentSearchResultForAgent,
  type DocumentSearchResult
} from "../src/documents.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};
const marker = "query-anchor-marker";

function lateMatchResult(): DocumentSearchResult {
  const store = new InMemoryHubStore(createDemoDataset());
  store.upsertDocument({
    ...scope,
    path: "notes/late-match.md",
    title: "Late Match",
    content: `${"a".repeat(850)} ${marker} ${"z".repeat(850)}`,
    metadata: { privateMetadata: "must-not-leak" }
  });
  const result = store.searchDocuments({ ...scope, query: marker, maxItems: 1 });
  const item = result.items[0];
  if (!item) throw new Error("late-match fixture did not produce a document search hit");
  return {
    ...result,
    items: [{
      ...item,
      document: {
        ...item.document,
        metadata: { privateMetadata: "must-not-leak" }
      },
      revision: {
        ...item.revision,
        rawContentRef: "vault://test/raw-document",
        metadata: { privateRevisionMetadata: "must-not-leak" }
      },
      chunk: {
        ...item.chunk,
        metadata: { privateChunkMetadata: "must-not-leak" }
      }
    }]
  };
}

describe("document-search agent presentation", () => {
  it("centers a bounded snippet on a literal query match after character 600", () => {
    const internal = lateMatchResult();
    const compact = projectDocumentSearchResultForAgent(internal, `path:notes ${marker}`);
    const item = compact.items[0];

    expect(item?.chunk.snippet).toContain(marker);
    expect(item?.chunk.snippet).toHaveLength(DOCUMENT_SEARCH_SNIPPET_MAX_CHARS);
    expect(item?.chunk.snippet).toMatch(/^….*…$/s);
    expect(item?.chunk).toMatchObject({
      snippetMatchKind: "literal-query",
      snippetTruncated: true,
      snippetTruncatedAtStart: true,
      snippetTruncatedAtEnd: true
    });
  });

  it("uses a meaningful query token when the full phrase is absent", () => {
    const compact = projectDocumentSearchResultForAgent(lateMatchResult(), `find the ${marker} in this note`);

    expect(compact.items[0]?.chunk.snippet).toContain(marker);
    expect(compact.items[0]?.chunk.snippetMatchKind).toBe("query-token");
    expect(compact.items[0]?.chunk.snippet.length).toBeLessThanOrEqual(DOCUMENT_SEARCH_SNIPPET_MAX_CHARS);
  });

  it("falls back safely to the leading window when a semantic hit has no literal token", () => {
    const internal = lateMatchResult();
    const content = internal.items[0]!.chunk.content;
    const snippet = buildCompactDocumentSearchSnippet(content, "semantically-related-concept");

    expect(snippet.snippetMatchKind).toBe("fallback");
    expect(snippet.snippet).toHaveLength(DOCUMENT_SEARCH_SNIPPET_MAX_CHARS);
    expect(snippet.snippet.startsWith("a")).toBe(true);
    expect(snippet.snippet.endsWith("…")).toBe(true);
    expect(snippet).toMatchObject({
      snippetTruncated: true,
      snippetTruncatedAtStart: false,
      snippetTruncatedAtEnd: true
    });
  });

  it("redacts full bodies and private metadata while preserving citation and score handles", () => {
    const internal = lateMatchResult();
    const compact = projectDocumentSearchResultForAgent(internal, marker);
    const item = compact.items[0];

    expect(item?.citationId).toBe(internal.retrievalReceipt.citationIds[0]);
    expect(item?.score).toBe(internal.items[0]?.score);
    expect(item?.document).not.toHaveProperty("metadata");
    expect(item?.document).not.toHaveProperty("createdBy");
    expect(item?.document).not.toHaveProperty("updatedBy");
    expect(item?.revision).not.toHaveProperty("content");
    expect(item?.revision).not.toHaveProperty("rawContentRef");
    expect(item?.revision).not.toHaveProperty("metadata");
    expect(item?.revision).not.toHaveProperty("actorId");
    expect(item?.chunk).not.toHaveProperty("content");
    expect(item?.chunk).not.toHaveProperty("metadata");
    expect(JSON.stringify(compact).length).toBeLessThan(5_000);
  });

  it("returns the unchanged complete internal result only under explicit opt-in", () => {
    const internal = lateMatchResult();
    const full = projectDocumentSearchResultForAgent(internal, marker, true);

    expect(full).toBe(internal);
    expect(full.items[0]?.revision.content).toContain(marker);
    expect(full.items[0]?.chunk.content).toContain(marker);
    expect(full.items[0]?.revision.rawContentRef).toBe("vault://test/raw-document");
  });

  it("marks an untruncated short snippet honestly", () => {
    expect(buildCompactDocumentSearchSnippet(`short ${marker}`, marker)).toEqual({
      snippet: `short ${marker}`,
      snippetMatchKind: "literal-query",
      snippetTruncated: false,
      snippetTruncatedAtStart: false,
      snippetTruncatedAtEnd: false
    });
  });

  // G090: the envelope carried raw updatedAt/lastIndexedAt and a per-hit snippetMatchKind, but
  // no derived staleness and no aggregate match signal — so N all-`fallback` hits clustered in
  // the same RRF band read exactly like N real answers.
  describe("staleness and no-exact-match signals", () => {
    function ageResult(document: { updatedAt: string; lastIndexedAt?: string }): DocumentSearchResult {
      const internal = lateMatchResult();
      const item = internal.items[0]!;
      return {
        ...internal,
        items: [{ ...item, document: { ...item.document, ...document, lastIndexedAt: document.lastIndexedAt } }]
      };
    }

    it("derives ageDays, isStale and needsReindex per hit against a fixed clock", () => {
      const compact = projectDocumentSearchResultForAgent(
        ageResult({ updatedAt: "2026-07-01T00:00:00.000Z", lastIndexedAt: "2026-07-01T06:00:00.000Z" }),
        marker,
        false,
        { now: "2026-07-11T00:00:00.000Z", staleAfterDays: 30 }
      );
      const item = compact.items[0]!;
      expect(item.ageDays).toBe(10);
      expect(item.isStale).toBe(false);
      expect(item.needsReindex).toBe(false);
    });

    it("flags a hit older than the stale threshold", () => {
      const compact = projectDocumentSearchResultForAgent(
        ageResult({ updatedAt: "2026-01-01T00:00:00.000Z", lastIndexedAt: "2026-01-02T00:00:00.000Z" }),
        marker,
        false,
        { now: "2026-07-11T00:00:00.000Z", staleAfterDays: 30 }
      );
      expect(compact.items[0]!.isStale).toBe(true);
      expect(compact.items[0]!.ageDays).toBeGreaterThan(30);
    });

    it("flags content edited after its last index pass, and content never indexed at all", () => {
      const edited = projectDocumentSearchResultForAgent(
        ageResult({ updatedAt: "2026-07-10T00:00:00.000Z", lastIndexedAt: "2026-07-01T00:00:00.000Z" }),
        marker,
        false,
        { now: "2026-07-11T00:00:00.000Z", staleAfterDays: 30 }
      );
      expect(edited.items[0]!.needsReindex).toBe(true);

      const neverIndexed = projectDocumentSearchResultForAgent(
        ageResult({ updatedAt: "2026-07-10T00:00:00.000Z" }),
        marker,
        false,
        { now: "2026-07-11T00:00:00.000Z", staleAfterDays: 30 }
      );
      expect(neverIndexed.items[0]!.needsReindex).toBe(true);
    });

    it("clamps a future updatedAt to zero age rather than reporting a negative one", () => {
      const compact = projectDocumentSearchResultForAgent(
        ageResult({ updatedAt: "2026-08-01T00:00:00.000Z", lastIndexedAt: "2026-08-01T00:00:00.000Z" }),
        marker,
        false,
        { now: "2026-07-11T00:00:00.000Z", staleAfterDays: 30 }
      );
      expect(compact.items[0]!.ageDays).toBe(0);
      expect(compact.items[0]!.isStale).toBe(false);
    });

    it("declares a literal match as token-matched too because the literal contains query tokens", () => {
      const compact = projectDocumentSearchResultForAgent(lateMatchResult(), marker);
      expect(compact.items[0]!.chunk.snippetMatchKind).toBe("literal-query");
      expect(compact.matchQuality).toEqual({ anyLiteralMatch: true, anyTokenMatch: true });
    });

    it("declares an all-fallback result set rather than letting it read as real answers", () => {
      const compact = projectDocumentSearchResultForAgent(lateMatchResult(), "zzz-no-such-token-anywhere");
      expect(compact.items[0]!.chunk.snippetMatchKind).toBe("fallback");
      expect(compact.matchQuality).toEqual({ anyLiteralMatch: false, anyTokenMatch: false });
    });

    it("reports a token-only match set as token-matched but not literal", () => {
      const compact = projectDocumentSearchResultForAgent(lateMatchResult(), `${marker} unmatched-extra-token`);
      expect(compact.items[0]!.chunk.snippetMatchKind).toBe("query-token");
      expect(compact.matchQuality).toEqual({ anyLiteralMatch: false, anyTokenMatch: true });
    });

    it("reports an empty result set as neither literal- nor token-matched", () => {
      const internal = lateMatchResult();
      const compact = projectDocumentSearchResultForAgent({ ...internal, items: [] }, marker);
      expect(compact.items).toEqual([]);
      expect(compact.matchQuality).toEqual({ anyLiteralMatch: false, anyTokenMatch: false });
    });

    it("leaves the opt-in full result untouched — no derived fields, no matchQuality envelope", () => {
      const internal = lateMatchResult();
      const full = projectDocumentSearchResultForAgent(internal, marker, true);
      expect(full).toBe(internal);
      expect(full).not.toHaveProperty("matchQuality");
      expect(full.items[0]).not.toHaveProperty("ageDays");
    });
  });
});
