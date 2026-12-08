import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DocumentTreeNodes } from "../app/app/documents/document-tree-view";

const nodes = [{ type: "folder", path: "notes", name: "Notes", children: [
  { type: "document", path: "notes/a.md", name: "a.md", title: "Alpha", documentId: "a" },
  { type: "document", path: "notes/missing.md", name: "missing.md" }
]}] as never;

describe("DocumentTreeView", () => {
  it("retains recursive folder, selection, and pinned markup", () => {
    const html = renderToStaticMarkup(<DocumentTreeNodes nodes={nodes} selectedId="a" pinned={new Set(["a"])} onSelect={() => {}} />);
    expect(html).toContain("<details open=\"\"");
    expect(html).toContain("Alpha");
    expect(html).toContain("bg-secondary text-secondary-foreground");
    expect(html).toContain('aria-label="Pinned"');
  });

  it("dispatches only document nodes with ids", () => {
    const onSelect = vi.fn();
    const tree = DocumentTreeNodes({ nodes, pinned: new Set(), onSelect });
    const folder = (tree.props.children as Array<any>)[0];
    const nestedElement = folder.props.children.props.children[1].props.children;
    const nested = nestedElement.type(nestedElement.props).props.children;
    nested[0].props.children.props.onClick();
    nested[1].props.children.props.onClick();
    expect(onSelect).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith("a");
  });
});
