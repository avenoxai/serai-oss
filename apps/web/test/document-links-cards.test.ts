import { describe, expect, it, vi } from "vitest";
import { isValidElement, type ReactElement } from "react";
import {
  OutgoingLinksCard,
  UnresolvedLinksCard,
  type OutgoingLink,
  type UnresolvedLink
} from "../components/ui-bits/document-links-cards";

// Node-env element-tree harness: these components are hookless, so we render by
// calling them as functions and walking the returned React element tree. The
// "use client" directive is a bundler hint, not a runtime guard.

/** Direct, valid-element children of an element. */
function childrenOf(el: ReactElement): ReactElement[] {
  const kids = (el.props as { children?: unknown }).children;
  return (Array.isArray(kids) ? kids : [kids]).filter(isValidElement) as ReactElement[];
}

/** Recursively collect every valid React element in the subtree (incl. root). */
function collect(node: unknown, acc: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    node.forEach((child) => collect(child, acc));
    return acc;
  }
  if (!isValidElement(node)) return acc;
  acc.push(node);
  const kids = (node.props as { children?: unknown }).children;
  if (kids !== undefined) collect(kids, acc);
  return acc;
}

/** Flatten all string/number text contained in a subtree into one string. */
function textOf(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement(node)) return textOf((node.props as { children?: unknown }).children);
  return "";
}

/** All elements rendered as a native <button>. */
function buttons(root: ReactElement): ReactElement[] {
  return collect(root).filter((el) => el.type === "button");
}

const WIKI: OutgoingLink["kind"] = "wiki";

describe("OutgoingLinksCard", () => {
  function render(links: OutgoingLink[], onOpen = vi.fn()) {
    const el = OutgoingLinksCard({ links, onOpenDocument: onOpen }) as ReactElement;
    return { el, onOpen };
  }

  it("renders the count in the title", () => {
    const links: OutgoingLink[] = [
      { toDocumentId: "doc_a", toPath: "notes/a.md", kind: WIKI },
      { toDocumentId: "doc_b", toPath: "notes/b.md", kind: "markdown" }
    ];
    const { el } = render(links);
    expect(textOf(el)).toContain("Links · 2");
  });

  it("renders one navigable button row per resolved link", () => {
    const links: OutgoingLink[] = [
      { toDocumentId: "doc_a", toPath: "notes/a.md", kind: WIKI },
      { toDocumentId: "doc_b", toPath: "notes/b.md", kind: WIKI }
    ];
    const { el } = render(links);
    expect(buttons(el)).toHaveLength(2);
  });

  it("fires onOpenDocument with the row's toDocumentId when a resolved row is clicked", () => {
    const links: OutgoingLink[] = [
      { toDocumentId: "doc_a", toPath: "notes/a.md", kind: WIKI },
      { toDocumentId: "doc_b", toPath: "notes/b.md", kind: WIKI }
    ];
    const { el, onOpen } = render(links);
    const rows = buttons(el);

    (rows[1]!.props as { onClick: () => void }).onClick();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith("doc_b");

    (rows[0]!.props as { onClick: () => void }).onClick();
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(onOpen).toHaveBeenLastCalledWith("doc_a");
  });

  it("prefers title, then label, then path for the row's display text", () => {
    const links: OutgoingLink[] = [
      { toDocumentId: "doc_t", toPath: "p/title.md", kind: WIKI, title: "Real Title", label: "lbl" },
      { toDocumentId: "doc_l", toPath: "p/label.md", kind: WIKI, label: "Just Label" },
      { toDocumentId: "doc_p", toPath: "p/path-only.md", kind: WIKI }
    ];
    const { el } = render(links);
    const text = textOf(el);
    expect(text).toContain("Real Title");
    expect(text).not.toContain("lbl");
    expect(text).toContain("Just Label");
    expect(text).toContain("p/path-only.md");
  });

  it("always shows the mono path even when a title is present", () => {
    const { el } = render([{ toDocumentId: "doc_a", toPath: "deep/nested/a.md", kind: WIKI, title: "A" }]);
    expect(textOf(el)).toContain("deep/nested/a.md");
  });

  it("surfaces the anchor as a #anchor hint when present", () => {
    const { el } = render([{ toDocumentId: "doc_a", toPath: "a.md", kind: WIKI, anchor: "section-2" }]);
    expect(textOf(el)).toContain("section-2");
  });

  it("does not give an unresolved-shaped link (no toDocumentId) a navigable handler", () => {
    const onOpen = vi.fn();
    const links: OutgoingLink[] = [
      { toDocumentId: "doc_a", toPath: "a.md", kind: WIKI },
      { toPath: "ghost.md", kind: WIKI, label: "Ghost" } // unresolved: no toDocumentId
    ];
    const { el } = render(links, onOpen);

    // Only the resolved link becomes a <button>.
    const rows = buttons(el);
    expect(rows).toHaveLength(1);
    (rows[0]!.props as { onClick: () => void }).onClick();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith("doc_a");

    // The unresolved row still renders its text, just not as a clickable row.
    expect(textOf(el)).toContain("Ghost");
    // No row carries onOpenDocument bound to the dangling target's path.
    const handlers = collect(el)
      .map((node) => (node.props as { onClick?: unknown }).onClick)
      .filter((handler): handler is () => void => typeof handler === "function");
    expect(handlers).toHaveLength(1);
  });

  it("renders the empty-state text when there are no links", () => {
    const { el } = render([]);
    expect(buttons(el)).toHaveLength(0);
    expect(textOf(el)).toContain("No outgoing links.");
    expect(textOf(el)).toContain("Links · 0");
  });
});

describe("UnresolvedLinksCard", () => {
  function render(links: UnresolvedLink[]) {
    return UnresolvedLinksCard({ links });
  }

  it("returns null when there are no unresolved links", () => {
    expect(render([])).toBeNull();
  });

  it("renders the count in the title for a non-empty list", () => {
    const el = render([
      { toPath: "missing/a.md", kind: WIKI },
      { toPath: "missing/b.md", kind: "markdown" }
    ]) as ReactElement;
    expect(el).not.toBeNull();
    expect(textOf(el)).toContain("Unresolved · 2");
  });

  it("renders one row per unresolved link, none navigable (no buttons, no onClick)", () => {
    const el = render([
      { toPath: "missing/a.md", kind: WIKI },
      { toPath: "missing/b.md", kind: WIKI }
    ]) as ReactElement;
    expect(buttons(el)).toHaveLength(0);
    const handlers = collect(el)
      .map((node) => (node.props as { onClick?: unknown }).onClick)
      .filter((handler) => typeof handler === "function");
    expect(handlers).toHaveLength(0);
  });

  it("wires resolutionReason onto a title prop for tooltip and prefers label over path for display", () => {
    const el = render([
      { toPath: "missing/a.md", kind: WIKI, label: "Alpha", resolutionReason: "no document at path" }
    ]) as ReactElement;

    const titled = collect(el).find(
      (node) => (node.props as { title?: unknown }).title === "no document at path"
    );
    expect(titled).toBeDefined();
    expect(textOf(el)).toContain("Alpha");
  });

  it("falls back to the path for display text when no label is given", () => {
    const el = render([{ toPath: "missing/orphan.md", kind: WIKI }]) as ReactElement;
    expect(textOf(el)).toContain("missing/orphan.md");
  });

  it("tolerates a missing resolutionReason (title prop is undefined, not a crash)", () => {
    const el = render([{ toPath: "missing/a.md", kind: WIKI }]) as ReactElement;
    const rowWithTitleProp = collect(el).find((node) => "title" in (node.props as object));
    expect(rowWithTitleProp).toBeDefined();
    expect((rowWithTitleProp!.props as { title?: unknown }).title).toBeUndefined();
  });
});
