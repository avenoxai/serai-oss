import { beforeEach, describe, expect, it, vi } from "vitest";

// Commit-phase double, not a mounted React tree. react-dom/server renders the real reader (real
// parse, real sanitizer, real ref) but never runs effects, so the reader's `useEffect` is collected
// here and run after the render: the order React keeps is render, commit, then effects. What this
// cannot show is React's own scheduling or a browser; it shows what the reader hands on and when.
const commit = vi.hoisted(() => ({ effects: [] as Array<() => void | (() => void)> }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useEffect(effect: () => void | (() => void)) {
      commit.effects.push(effect);
    }
  };
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownDocument } from "../components/ui-bits/markdown-document";
import { extractHeadings, outlineHeadings, type RenderedOutline } from "../lib/markdown-utils";

function renderPhase(content: string, onOutline?: (outline: RenderedOutline) => void): string[] {
  const html = renderToStaticMarkup(createElement(MarkdownDocument, { content, onOutline }));
  return [...html.matchAll(/<h[1-6] id="([^"]*)"/g)].map((match) => match[1] ?? "");
}

function commitPhase(): void {
  for (const effect of commit.effects.splice(0)) effect();
}

describe("the reader's outline report", () => {
  beforeEach(() => {
    commit.effects.length = 0;
  });

  it("reaches the page after the render is committed, not while the body is parsed", () => {
    const content = "# One\n\n## Two [[note|Label]]";
    const onOutline = vi.fn();
    const ids = renderPhase(content, onOutline);
    expect(ids).toEqual(["one", "two-label"]);
    expect(onOutline).not.toHaveBeenCalled();

    commitPhase();
    expect(onOutline).toHaveBeenCalledTimes(1);
    expect(onOutline).toHaveBeenCalledWith({
      content,
      headings: [
        { depth: 1, text: "One", slug: "one" },
        { depth: 2, text: "Two Label", slug: "two-label" }
      ]
    });
  });

  it.each([
    "## [a [[note|Label]] `[`](https://example.com)",
    "## [a [[note|Label]] `](`](https://example.com)",
    "## [a [[note|Label]]](https://example.com/a b)",
    "## [a [[n|L]]][*]\n\n[*]: https://example.com",
    '## [a [[n|L]] <b title="]">](https://example.com)',
    "## [a [[n|L]] <https://x.test/]>](https://example.com)",
    "## snake_case\n\nSetext [[n|L]]\n---\n\n> ## Quoted"
  ])("gives the Outline exactly the ids on the page for %j", (content) => {
    let reported: RenderedOutline | null = null;
    const ids = renderPhase(content, (outline) => {
      reported = outline;
    });
    // Before the commit the page has no report and lists the text scan.
    expect(outlineHeadings(content, reported)).toEqual(extractHeadings(content));

    commitPhase();
    expect(ids.length).toBeGreaterThan(0);
    expect(outlineHeadings(content, reported).map((heading) => heading.slug)).toEqual(ids);
  });

  it("keeps a report from being used for a document it was not rendered from", () => {
    let reported: RenderedOutline | null = null;
    renderPhase("## snake_case", (outline) => {
      reported = outline;
    });
    commitPhase();
    expect(outlineHeadings("## Other heading", reported)).toEqual([{ depth: 2, text: "Other heading", slug: "other-heading" }]);
  });

  it("sends nothing from a reader that was given no listener, such as the edit preview", () => {
    expect(renderPhase("## Draft")).toEqual(["draft"]);
    expect(commit.effects).toHaveLength(1);
    expect(() => commitPhase()).not.toThrow();
  });
});
