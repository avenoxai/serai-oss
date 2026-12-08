import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DocumentBacklink } from "@serai/core";
import { BacklinksCard } from "../components/ui-bits/backlinks-card";

const links = [
  { fromDocumentId: "d1", fromTitle: "Alpha", fromPath: "notes/alpha.md" },
  { fromDocumentId: "d2", fromTitle: "Beta", fromPath: "notes/beta.md" }
] as unknown as DocumentBacklink[];

describe("BacklinksCard", () => {
  it("shows an empty state and a zero count with no inbound links", () => {
    const html = renderToStaticMarkup(createElement(BacklinksCard, { backlinks: [], onOpenDocument: () => {} }));
    expect(html).toContain("Backlinks · 0");
    expect(html).toContain("No inbound links.");
  });

  it("renders each backlink's title + path and the count", () => {
    const html = renderToStaticMarkup(createElement(BacklinksCard, { backlinks: links, onOpenDocument: () => {} }));
    expect(html).toContain("Backlinks · 2");
    expect(html).toContain("Alpha");
    expect(html).toContain("notes/alpha.md");
    expect(html).toContain("Beta");
    expect(html).toContain("notes/beta.md");
  });
});
