import { describe, expect, it } from "vitest";
import {
  CALLOUT_CLASSNAMES,
  CALLOUT_RE,
  CALLOUT_TYPES,
  remarkCallouts,
  resolveCallout
} from "../lib/markdown-callouts";

type MdNode = {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: Record<string, unknown>;
};

// Build a blockquote tree whose first paragraph carries `firstLine` text, optionally followed by
// extra block children inside the same blockquote.
function blockquoteTree(firstLine: string, extra: MdNode[] = []): MdNode {
  return {
    type: "root",
    children: [
      {
        type: "blockquote",
        children: [{ type: "paragraph", children: [{ type: "text", value: firstLine }] }, ...extra]
      }
    ]
  };
}

function run(tree: MdNode): MdNode {
  remarkCallouts()(tree);
  return tree;
}

// The (former) blockquote node after transformation.
function calloutNode(tree: MdNode): MdNode {
  return tree.children![0]!;
}

function classNames(node: MdNode): string[] {
  return ((node.data?.hProperties as { className?: string[] })?.className ?? []) as string[];
}

function titleText(callout: MdNode): string {
  // callout -> [title, body]; title -> [icon, titleInner]; titleInner -> [text]
  const title = callout.children![0]!;
  const inner = title.children!.find((c) => c.type === "calloutTitleInner")!;
  return inner.children![0]!.value!;
}

function bodyNode(callout: MdNode): MdNode {
  return callout.children!.find((c) => c.type === "calloutBody")!;
}

describe("CALLOUT_RE", () => {
  it("captures type, fold flag, and inline title", () => {
    const m = CALLOUT_RE.exec("[!warning]+ Heads up");
    expect(m?.[1]).toBe("warning");
    expect(m?.[2]).toBe("+");
    expect(m?.[3]).toBe("Heads up");
  });

  it("captures an empty fold flag and empty title for a bare marker", () => {
    const m = CALLOUT_RE.exec("[!note]");
    expect(m?.[1]).toBe("note");
    expect(m?.[2]).toBe("");
    expect(m?.[3]).toBe("");
  });

  it("does not match a plain blockquote line", () => {
    expect(CALLOUT_RE.exec("just a quote")).toBeNull();
  });

  it("does not match when the marker is not at line start", () => {
    expect(CALLOUT_RE.exec("text [!note] more")).toBeNull();
  });
});

describe("resolveCallout", () => {
  it("resolves a known type to its tone and default label", () => {
    expect(resolveCallout("note", "", "")).toEqual({ word: "note", tone: "note", title: "Note", foldable: null });
  });

  it("prefers an inline title over the default label", () => {
    const r = resolveCallout("warning", "", "Heads up");
    expect(r.tone).toBe("warning");
    expect(r.title).toBe("Heads up");
  });

  it("lowercases the captured word for lookup", () => {
    expect(resolveCallout("WARNING", "", "").tone).toBe("warning");
    expect(resolveCallout("WARNING", "", "").word).toBe("warning");
  });

  it("trims inline title whitespace and falls back to label when blank", () => {
    expect(resolveCallout("tip", "", "   ").title).toBe("Tip");
    expect(resolveCallout("tip", "", "  Use this  ").title).toBe("Use this");
  });

  it.each([
    ["+", true],
    ["-", false],
    ["", null]
  ])("maps fold flag %s to foldable %s", (flag, expected) => {
    expect(resolveCallout("note", flag, "").foldable).toBe(expected);
  });

  it("falls back to tone note for unknown types and uses the word as the title (never the bracket)", () => {
    const r = resolveCallout("frobnicate", "", "");
    expect(r.tone).toBe("note");
    expect(r.title).toBe("frobnicate");
    expect(r.title).not.toContain("[");
    expect(r.title).not.toContain("!");
  });

  it.each([
    ["caution", "warning"],
    ["attention", "warning"],
    ["hint", "tip"],
    ["important", "tip"],
    ["error", "danger"],
    ["todo", "info"],
    ["help", "question"],
    ["check", "success"],
    ["missing", "failure"],
    ["issue", "bug"],
    ["cite", "quote"]
  ])("aliases synonym %s to tone %s", (synonym, tone) => {
    expect(resolveCallout(synonym, "", "").tone).toBe(tone);
  });
});

describe("CALLOUT_TYPES", () => {
  it("defaults note to tone note", () => {
    expect(CALLOUT_TYPES.note!.tone).toBe("note");
  });

  it("carries a lucide icon NAME string for every type", () => {
    for (const [key, def] of Object.entries(CALLOUT_TYPES)) {
      expect(typeof def.icon, key).toBe("string");
      expect(def.icon.length, key).toBeGreaterThan(0);
    }
  });

  it("only uses tones that appear in CALLOUT_CLASSNAMES", () => {
    for (const def of Object.values(CALLOUT_TYPES)) {
      expect(CALLOUT_CLASSNAMES).toContain(`callout-${def.tone}`);
    }
  });
});

describe("CALLOUT_CLASSNAMES", () => {
  it("includes the structural classes the plugin emits", () => {
    for (const cls of ["callout", "callout-title", "callout-title-inner", "callout-icon", "callout-body", "callout-foldable"]) {
      expect(CALLOUT_CLASSNAMES).toContain(cls);
    }
  });

  it("includes a callout-<tone> for every distinct tone", () => {
    for (const tone of ["note", "info", "tip", "success", "question", "warning", "failure", "danger", "bug", "example", "quote"]) {
      expect(CALLOUT_CLASSNAMES).toContain(`callout-${tone}`);
    }
  });

  it("has no duplicate entries", () => {
    expect(new Set(CALLOUT_CLASSNAMES).size).toBe(CALLOUT_CLASSNAMES.length);
  });

  it("contains exactly the classes the plugin can emit (no styles/data-* tokens leak in)", () => {
    for (const cls of CALLOUT_CLASSNAMES) {
      expect(cls).toMatch(/^callout(-[a-z]+)*$/);
    }
  });
});

describe("remarkCallouts — detection & tone", () => {
  it.each([
    ["note", "callout-note"],
    ["info", "callout-info"],
    ["tip", "callout-tip"],
    ["warning", "callout-warning"]
  ])("rewrites [!%s] into a div carrying %s", (type, toneClass) => {
    const callout = calloutNode(run(blockquoteTree(`[!${type}]`)));
    expect(callout.type).toBe("callout");
    expect(callout.data?.hName).toBe("div");
    expect(classNames(callout)).toContain("callout");
    expect(classNames(callout)).toContain(toneClass);
  });

  it("emits a title sub-element and a callout-body sub-element", () => {
    const callout = calloutNode(run(blockquoteTree("[!note] Hello", [{ type: "paragraph", children: [{ type: "text", value: "body" }] }])));
    const title = callout.children![0]!;
    const body = callout.children![1]!;
    expect((title.data?.hProperties as { className: string[] }).className).toEqual(["callout-title"]);
    expect((body.data?.hProperties as { className: string[] }).className).toEqual(["callout-body"]);
  });

  it("emits an icon span inside the title", () => {
    const callout = calloutNode(run(blockquoteTree("[!tip]")));
    const title = callout.children![0]!;
    const icon = title.children!.find((c) => c.type === "calloutIcon")!;
    expect((icon.data?.hProperties as { className: string[] }).className).toEqual(["callout-icon"]);
  });

  it("emits ONLY className on hProperties (no inline style, no data-* attrs)", () => {
    const callout = calloutNode(run(blockquoteTree("[!warning] x")));
    const props = callout.data?.hProperties as Record<string, unknown>;
    expect(props.className).toBeDefined();
    expect(props.style).toBeUndefined();
    for (const key of Object.keys(props)) {
      expect(key.startsWith("data-")).toBe(false);
    }
  });
});

describe("remarkCallouts — title parsing", () => {
  it("uses the default label when no inline title is given", () => {
    expect(titleText(calloutNode(run(blockquoteTree("[!warning]"))))).toBe("Warning");
  });

  it("uses the inline title when present", () => {
    expect(titleText(calloutNode(run(blockquoteTree("[!warning] Careful now"))))).toBe("Careful now");
  });

  it("uses the captured word as the title for an unknown type (never the raw bracket)", () => {
    const title = titleText(calloutNode(run(blockquoteTree("[!frobnicate]"))));
    expect(title).toBe("frobnicate");
    expect(title).not.toContain("[!");
  });
});

describe("remarkCallouts — foldable flag", () => {
  it("marks [!type]+ as foldable + open and adds callout-foldable", () => {
    const callout = calloutNode(run(blockquoteTree("[!note]+ Open")));
    expect(classNames(callout)).toContain("callout-foldable");
    expect((callout.data?.hProperties as Record<string, unknown>).calloutFoldable).toBe(true);
    expect((callout.data?.hProperties as Record<string, unknown>).calloutOpen).toBe(true);
  });

  it("marks [!type]- as foldable + collapsed and adds callout-foldable + callout-collapsed", () => {
    const callout = calloutNode(run(blockquoteTree("[!note]- Closed")));
    expect(classNames(callout)).toContain("callout-foldable");
    expect(classNames(callout)).toContain("callout-collapsed");
    expect((callout.data?.hProperties as Record<string, unknown>).calloutFoldable).toBe(true);
    expect((callout.data?.hProperties as Record<string, unknown>).calloutOpen).toBe(false);
  });

  it("does NOT add callout-collapsed for the default-open [!type]+ form", () => {
    const callout = calloutNode(run(blockquoteTree("[!note]+ Open")));
    expect(classNames(callout)).toContain("callout-foldable");
    expect(classNames(callout)).not.toContain("callout-collapsed");
  });

  it("leaves a bare [!type] non-foldable (no callout-foldable/collapsed, open by default)", () => {
    const callout = calloutNode(run(blockquoteTree("[!note]")));
    expect(classNames(callout)).not.toContain("callout-foldable");
    expect(classNames(callout)).not.toContain("callout-collapsed");
    expect((callout.data?.hProperties as Record<string, unknown>).calloutFoldable).toBe(false);
    expect((callout.data?.hProperties as Record<string, unknown>).calloutOpen).toBe(true);
  });
});

describe("remarkCallouts — body preservation", () => {
  it("keeps same-line trailing content out of the title and in the body", () => {
    // "[!note] inline title" -> inline title is the TITLE, not the body. Body content comes from
    // subsequent block children.
    const callout = calloutNode(run(blockquoteTree("[!note] My Title", [{ type: "paragraph", children: [{ type: "text", value: "para two" }] }])));
    expect(titleText(callout)).toBe("My Title");
    const body = bodyNode(callout);
    const lastPara = body.children![body.children!.length - 1]!;
    expect(lastPara.children![0]!.value).toBe("para two");
  });

  it("preserves additional blockquote children as body block nodes", () => {
    const list: MdNode = { type: "list", children: [{ type: "listItem", children: [{ type: "paragraph", children: [{ type: "text", value: "item" }] }] }] };
    const callout = calloutNode(run(blockquoteTree("[!info]", [list])));
    const body = bodyNode(callout);
    expect(body.children!.some((c) => c.type === "list")).toBe(true);
  });
});

describe("remarkCallouts — untouched cases", () => {
  it("leaves a plain blockquote with no marker untouched", () => {
    const tree = blockquoteTree("just a normal quote");
    const before = JSON.parse(JSON.stringify(tree));
    run(tree);
    expect(tree).toEqual(before);
    expect(calloutNode(tree).type).toBe("blockquote");
  });

  it("does not transform a marker inside inlineCode", () => {
    const tree: MdNode = {
      type: "root",
      children: [{ type: "blockquote", children: [{ type: "paragraph", children: [{ type: "inlineCode", value: "[!note]" }] }] }]
    };
    const before = JSON.parse(JSON.stringify(tree));
    run(tree);
    expect(tree).toEqual(before);
    expect(calloutNode(tree).type).toBe("blockquote");
  });

  it("does not transform a marker inside a fenced code block", () => {
    const tree: MdNode = {
      type: "root",
      children: [{ type: "code", value: "> [!warning] not a callout" }]
    };
    const before = JSON.parse(JSON.stringify(tree));
    run(tree);
    expect(tree).toEqual(before);
  });

  it("does not transform when the first child is not a paragraph (e.g. nested list first)", () => {
    const tree: MdNode = {
      type: "root",
      children: [{ type: "blockquote", children: [{ type: "list", children: [] }] }]
    };
    run(tree);
    expect(calloutNode(tree).type).toBe("blockquote");
  });
});

describe("remarkCallouts — multiple & nested", () => {
  it("transforms multiple sibling callouts in one tree", () => {
    const tree: MdNode = {
      type: "root",
      children: [
        { type: "blockquote", children: [{ type: "paragraph", children: [{ type: "text", value: "[!tip] One" }] }] },
        { type: "paragraph", children: [{ type: "text", value: "between" }] },
        { type: "blockquote", children: [{ type: "paragraph", children: [{ type: "text", value: "[!danger] Two" }] }] }
      ]
    };
    run(tree);
    const a = tree.children![0]!;
    const b = tree.children![2]!;
    expect(a.type).toBe("callout");
    expect(classNames(a)).toContain("callout-tip");
    expect(b.type).toBe("callout");
    expect(classNames(b)).toContain("callout-danger");
  });

  it("does not mistake a synonym callout for an unknown one (multiple synonyms map correctly)", () => {
    const tree: MdNode = {
      type: "root",
      children: [
        { type: "blockquote", children: [{ type: "paragraph", children: [{ type: "text", value: "[!caution] c" }] }] },
        { type: "blockquote", children: [{ type: "paragraph", children: [{ type: "text", value: "[!hint] h" }] }] }
      ]
    };
    run(tree);
    expect(classNames(tree.children![0]!)).toContain("callout-warning");
    expect(classNames(tree.children![1]!)).toContain("callout-tip");
  });
});


describe("callout traversal depth", () => {
  it("reaches a deeply nested callout through untouched containers", () => {
    const quote = blockquoteTree("[!note] Deep").children![0]!;
    let nested = quote;
    for (let depth = 0; depth < 20_000; depth += 1) nested = { type: "blockquote", children: [nested] };
    run({ type: "root", children: [nested] });
    expect(quote.type).toBe("callout");
    expect(titleText(quote)).toBe("Deep");
    expect(nested.type).toBe("blockquote");
  });

  it("splits a deeply formatted title at its newline while preserving both wrapper chains", () => {
    let formatted: MdNode = { type: "text", value: "Title\nBody" };
    for (let depth = 0; depth < 20_000; depth += 1) formatted = { type: "emphasis", children: [formatted] };
    const tree = blockquoteTree("[!note] ");
    tree.children![0]!.children![0]!.children!.push(formatted);
    const callout = calloutNode(run(tree));
    const title = callout.children![0]!.children!.find((node) => node.type === "calloutTitleInner")!;
    const body = bodyNode(callout).children![0]!;
    for (const [container, expected] of [[title, "Title"], [body, "Body"]] as const) {
      let current = container.children![0]!;
      let wrappers = 0;
      while (current.type === "emphasis") {
        wrappers += 1;
        current = current.children![0]!;
      }
      expect(wrappers).toBe(20_000);
      expect(current).toEqual({ type: "text", value: expected });
    }
  });
});
