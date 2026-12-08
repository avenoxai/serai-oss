import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SkipToContent } from "../components/ui-bits/skip-to-content";

describe("SkipToContent", () => {
  it("links to #main-content by default and stays sr-only until focused", () => {
    const html = renderToStaticMarkup(createElement(SkipToContent));
    expect(html).toContain('href="#main-content"');
    expect(html).toContain("Skip to content");
    // Hidden by default, surfaced on focus — the two halves of the accessible-skip pattern.
    expect(html).toContain("sr-only");
    expect(html).toContain("focus:not-sr-only");
  });

  it("can target a custom region id", () => {
    const html = renderToStaticMarkup(createElement(SkipToContent, { targetId: "hero" }));
    expect(html).toContain('href="#hero"');
  });
});
