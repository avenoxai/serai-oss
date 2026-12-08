import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DocumentProvenance } from "@serai/core";
import { ProvenanceCard, freshnessTone } from "../components/ui-bits/provenance-card";

function prov(overrides: Partial<DocumentProvenance>): DocumentProvenance {
  return {
    documentId: "doc_1",
    isStale: false,
    ageDays: 1,
    needsReindex: false,
    version: 3,
    ...overrides
  } as unknown as DocumentProvenance;
}

describe("freshnessTone", () => {
  it("is healthy/fresh for a non-stale doc", () => {
    expect(freshnessTone(prov({ isStale: false }))).toEqual({ tone: "healthy", label: "fresh" });
  });

  it("is pending with rounded age days for a stale doc", () => {
    expect(freshnessTone(prov({ isStale: true, ageDays: 12.6 }))).toEqual({ tone: "pending", label: "stale · 13d" });
  });

  it("defaults to fresh when provenance is undefined", () => {
    expect(freshnessTone(undefined)).toEqual({ tone: "healthy", label: "fresh" });
  });
});

describe("ProvenanceCard", () => {
  it("renders an em dash when there is no provenance", () => {
    const html = renderToStaticMarkup(createElement(ProvenanceCard, {}));
    expect(html).toContain("Provenance");
    expect(html).toContain("—");
  });

  it("renders author, surface, run, version, and freshness", () => {
    const html = renderToStaticMarkup(
      createElement(ProvenanceCard, {
        provenance: prov({ authoringActorDisplayName: "Echo", authoringSurface: "claude-code", sessionId: "sess_42", version: 5 })
      })
    );
    expect(html).toContain("Echo");
    expect(html).toContain("claude-code");
    expect(html).toContain("sess_42");
    expect(html).toContain("v5");
    expect(html).toContain("fresh");
  });

  it("flags a stale doc that needs reindexing", () => {
    const html = renderToStaticMarkup(
      createElement(ProvenanceCard, { provenance: prov({ isStale: true, ageDays: 9, needsReindex: true }) })
    );
    expect(html).toContain("stale");
    expect(html).toContain("needs reindex");
  });
});
