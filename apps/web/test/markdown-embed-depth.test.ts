import { describe, expect, it } from "vitest";
import { remarkEmbeds } from "../lib/markdown-utils";

type MdNode = { type: string; value?: string; url?: string; children?: MdNode[] };
const text = (value: string): MdNode => ({ type: "text", value });
const emphasis = (...children: MdNode[]): MdNode => ({ type: "emphasis", children });
const paragraph = (...children: MdNode[]): MdNode => ({ type: "paragraph", children });

function embedTarget(node: MdNode): string | undefined {
  expect(node.type).toBe("embed");
  return node.children?.[0]?.url;
}

describe("embed traversal", () => {
  it("rewrites an embed beneath 20,000 phrasing wrappers in a valid block structure", () => {
    const leaf = emphasis(text("![[deep.md]]"));
    let nested = leaf;
    for (let depth = 1; depth < 20_000; depth += 1) nested = emphasis(nested);
    const block = paragraph(nested);
    const tree: MdNode = { type: "root", children: [block] };

    remarkEmbeds()(tree);

    expect(tree.children?.[0]).toBe(block);
    expect(block.children?.[0]).toBe(nested);
    expect(embedTarget(leaf.children![0]!)).toBe("/documents?path=deep.md");
  });

  it("preserves adjacent replacements and left-to-right nested sibling order", () => {
    const left = emphasis(text("![[left.md]]"));
    const right = emphasis(text("![[right.md]]"));
    const untouched = text("plain");
    const block = paragraph(left, text("before ![[a.md]]![[b.md|Bee]] after"), right, untouched);
    const oldChildren = block.children;
    const tree: MdNode = { type: "root", children: [block] };

    remarkEmbeds()(tree);

    expect(block.children).not.toBe(oldChildren);
    expect(block.children).toHaveLength(7);
    expect(block.children![0]).toBe(left);
    expect(embedTarget(left.children![0]!)).toBe("/documents?path=left.md");
    expect(block.children![1]).toEqual(text("before "));
    expect(embedTarget(block.children![2]!)).toBe("/documents?path=a.md");
    expect(embedTarget(block.children![3]!)).toBe("/documents?path=b.md");
    expect(block.children![3]!.children![0]!.children).toEqual([text("Bee")]);
    expect(block.children![4]).toEqual(text(" after"));
    expect(block.children![5]).toBe(right);
    expect(embedTarget(right.children![0]!)).toBe("/documents?path=right.md");
    expect(block.children![6]).toBe(untouched);
  });

  it("finishes descendants left to right before replacing their parent's children", () => {
    const left = emphasis(text("![[left.md]]"));
    const right = emphasis(text("![[right.md]]"));
    const block = paragraph(left, right);
    const tree: MdNode = { type: "root", children: [block] };
    const replacements: string[] = [];
    for (const [name, node] of [["left", left], ["right", right], ["paragraph", block], ["root", tree]] as const) {
      let children = node.children;
      Object.defineProperty(node, "children", {
        get: () => children,
        set: (next: MdNode[]) => {
          replacements.push(name);
          children = next;
        }
      });
    }

    remarkEmbeds()(tree);

    expect(replacements).toEqual(["left", "right", "paragraph", "root"]);
  });

  it("skips authored link and reference subtrees and preserves code values", () => {
    const owned = emphasis(text("![[owned.md]]"));
    const referenceLabel = emphasis(text("![[reference.md]]"));
    const link: MdNode = { type: "link", url: "/owned", children: [owned] };
    const reference = { type: "linkReference", identifier: "ref", referenceType: "full", children: [referenceLabel] };
    const inlineCode: MdNode = { type: "inlineCode", value: "![[inline.md]]" };
    const code: MdNode = { type: "code", value: "![[block.md]]" };
    const linkChildren = link.children;
    const referenceChildren = reference.children;
    const block = paragraph(link, reference, inlineCode, text("![[visible.md]]"));
    const tree: MdNode = { type: "root", children: [block, code] };

    remarkEmbeds()(tree);

    expect(link.children).toBe(linkChildren);
    expect(reference.children).toBe(referenceChildren);
    expect(owned.children).toEqual([text("![[owned.md]]")]);
    expect(referenceLabel.children).toEqual([text("![[reference.md]]")]);
    expect(inlineCode.value).toBe("![[inline.md]]");
    expect(code.value).toBe("![[block.md]]");
    expect(embedTarget(block.children![3]!)).toBe("/documents?path=visible.md");
  });
});
