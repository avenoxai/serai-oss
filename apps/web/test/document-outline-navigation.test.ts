import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentOutline, OutlineList, type OutlineHeading } from "../components/ui-bits/document-outline";
import { MarkdownArticle } from "../components/ui-bits/markdown-document";

// Exercise the real Outline button callback with deterministic hook/DOM seams. The render
// assertion below uses the actual Markdown pipeline; these doubles do not simulate browser layout.
const state = vi.hoisted(() => ({ setActiveSlug: vi.fn() }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: () => [undefined, state.setActiveSlug],
  useEffect: () => undefined
}));

function find(node: ReactNode, type: unknown): ReactElement<Record<string, unknown>> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) { const match = find(child, type); if (match) return match; }
  }
  if (!isValidElement<{ children?: ReactNode }>(node)) return undefined;
  return node.type === type ? node as ReactElement<Record<string, unknown>> : find(node.props.children, type);
}

function clickHeading(slug = "hidden") {
  const headings = [{ depth: 2, text: "Hidden", slug }];
  const list = find(DocumentOutline({ headings }), OutlineList)!;
  const button = find(OutlineList(list.props as Parameters<typeof OutlineList>[0]), "button")!;
  (button.props.onClick as () => void)();
}

type TestElement = {
  tagName: string;
  parentElement: TestElement | null;
  hasAttribute: (name: string) => boolean;
  setAttribute: (name: string, value: string) => void;
};

function element(tagName: string, parentElement: TestElement | null = null, open = false): TestElement {
  const attributes = new Set(open ? ["open"] : []);
  return {
    tagName, parentElement,
    hasAttribute: (name: string) => attributes.has(name),
    setAttribute: vi.fn((name: string) => { attributes.add(name); })
  };
}

beforeEach(() => state.setActiveSlug.mockClear());
afterEach(() => vi.unstubAllGlobals());

describe("Outline navigation into foldable callouts", () => {
  it("reports a real heading inside an initially collapsed callout", () => {
    let headings: OutlineHeading[] = [];
    const html = renderToStaticMarkup(createElement(MarkdownArticle, {
      content: "> [!note]- Folded section\n>\n> ## Hidden",
      onHeadings: (reported) => { headings = reported; }
    }));
    expect(headings).toEqual([{ depth: 2, text: "Hidden", slug: "hidden" }]);
    expect(html.match(/<details\b/g)).toHaveLength(1);
    expect(html).not.toMatch(/<details[^>]*\sopen/);
    expect(html).toContain('<h2 id="hidden">Hidden</h2>');
  });

  it("opens every enclosing callout before scrolling, without opening a sibling", () => {
    const outer = element("DETAILS");
    const inner = element("DETAILS", element("DIV", outer));
    const sibling = element("DETAILS");
    const scrollIntoView = vi.fn(() => {
      expect(inner.hasAttribute("open")).toBe(true);
      expect(outer.hasAttribute("open")).toBe(true);
      expect(sibling.hasAttribute("open")).toBe(false);
    });
    const target = { ...element("H2", element("DIV", inner)), scrollIntoView };
    vi.stubGlobal("document", { getElementById: vi.fn(() => target) });
    clickHeading();
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
    expect(state.setActiveSlug).toHaveBeenCalledWith("hidden");

    clickHeading();
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
    expect(inner.setAttribute).toHaveBeenCalledTimes(1);
    expect(outer.setAttribute).toHaveBeenCalledTimes(1);
  });

  it("preserves an already open callout and ordinary heading scrolling", () => {
    const callout = element("DETAILS", null, true);
    const scrollIntoView = vi.fn();
    const target = { ...element("H2", callout), scrollIntoView };
    vi.stubGlobal("document", { getElementById: vi.fn(() => target) });
    clickHeading();
    expect(callout.setAttribute).not.toHaveBeenCalled();
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
  });

  it("keeps a missing target and server-side callback safe", () => {
    vi.stubGlobal("document", { getElementById: vi.fn(() => null) });
    expect(() => clickHeading()).not.toThrow();
    vi.stubGlobal("document", undefined);
    expect(() => clickHeading()).not.toThrow();
  });
});
