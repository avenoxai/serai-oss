import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import {
  PropertiesCard,
  PropertyValue,
  classifyPropertyValue,
  wikilinkHref,
  type PropertyValueKind
} from "../components/ui-bits/properties-card";

// ---------------------------------------------------------------------------
// Element-tree helpers (node env — no jsdom, no @testing-library).
// We call components as functions and walk the returned React element tree.
// ---------------------------------------------------------------------------

// Components we expand (invoke) when walking the tree. These are the PURE, hookless components
// under test — calling them as functions is safe and mirrors how the node-env suite verifies
// React structure without a DOM. Built-in DOM tags (strings) and third-party components (Card,
// Badge, lucide icons) are kept as opaque element nodes and inspected by props.
const EXPANDABLE = new Set<unknown>([PropertyValue]);

/**
 * Collect every descendant element (depth-first, including the root). When a node is one of our
 * own pure function components (EXPANDABLE), it is invoked and its output is walked too, so a
 * value rendered through <PropertyValue /> shows up as concrete anchors/glyphs/text.
 */
function collectElements(node: ReactNode): ReactElement[] {
  const out: ReactElement[] = [];
  const visit = (n: ReactNode): void => {
    if (Array.isArray(n)) {
      n.forEach(visit);
      return;
    }
    if (!isValidElement(n)) return;
    out.push(n);
    if (EXPANDABLE.has(n.type)) {
      const fn = n.type as (props: unknown) => ReactNode;
      visit(fn(n.props));
      return;
    }
    visit((n.props as { children?: ReactNode }).children);
  };
  visit(node);
  return out;
}

/** Render a (pure) component to its element tree by calling it as a function. */
function render(el: ReactElement): ReactElement[] {
  const type = el.type as (props: unknown) => ReactNode;
  const produced = type(el.props);
  return collectElements(produced);
}

/** Collect every className string present anywhere in the rendered tree. */
function collectClassNames(tree: ReactElement[]): string[] {
  return tree
    .map((el) => (el.props as { className?: unknown }).className)
    .filter((c): c is string => typeof c === "string");
}

/** Find the first element whose type's displayName/name matches. */
function findByName(tree: ReactElement[], name: string): ReactElement | undefined {
  return tree.find((el) => {
    const t = el.type as { displayName?: string; name?: string } | string;
    if (typeof t === "string") return t === name;
    return t.displayName === name || t.name === name;
  });
}

function findAllByTag(tree: ReactElement[], tag: string): ReactElement[] {
  return tree.filter((el) => el.type === tag);
}

/** Flatten an element's text content. */
function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement(node)) return textOf((node.props as { children?: ReactNode }).children);
  return "";
}

const baseProps = {
  properties: {},
  tags: [],
  aliases: [],
  cssclasses: [] as string[]
};

// ---------------------------------------------------------------------------
// classifyPropertyValue
// ---------------------------------------------------------------------------

describe("classifyPropertyValue", () => {
  const cases: Array<[string, unknown, PropertyValueKind, string]> = [
    ["null", null, "null", "—"],
    ["undefined", undefined, "null", "—"],
    ["boolean true", true, "boolean", "true"],
    ["boolean false", false, "boolean", "false"],
    ["number", 42, "number", "42"],
    ["negative number", -3.5, "number", "-3.5"],
    ["plain string", "hello world", "string", "hello world"],
    ["ISO date", "2026-06-05", "date", "2026-06-05"],
    ["ISO datetime", "2026-06-05T14:30:00Z", "date", "2026-06-05"],
    ["https url", "https://serai.run/docs", "url", "https://serai.run/docs"],
    ["http url", "http://localhost:3000", "url", "http://localhost:3000"],
    ["wikilink", "[[Note]]", "wikilink", "Note"],
    ["wikilink with label", "[[notes/a|Alpha]]", "wikilink", "Alpha"]
  ];

  it.each(cases)("classifies %s as the expected kind + display", (_label, value, kind, display) => {
    const result = classifyPropertyValue(value);
    expect(result.kind).toBe(kind);
    expect(result.display).toBe(display);
  });

  it("classifies an array and joins scalar members for display", () => {
    const result = classifyPropertyValue(["a", "b", 3, true]);
    expect(result.kind).toBe("array");
    expect(result.display).toBe("a, b, 3, true");
  });

  it("classifies an empty array as array with an empty display", () => {
    expect(classifyPropertyValue([])).toEqual({ kind: "array", display: "" });
  });

  it("classifies a plain object as object with JSON display", () => {
    const result = classifyPropertyValue({ k: 1 });
    expect(result.kind).toBe("object");
    expect(result.display).toBe('{"k":1}');
  });

  it("treats a date embedded in prose as a plain string, not a date", () => {
    const result = classifyPropertyValue("due 2026-06-05 sharp");
    expect(result.kind).toBe("string");
  });

  it("does not treat a non-http(s) scheme as a url", () => {
    // Guards against javascript:/data: style values being promoted to a link kind.
    expect(classifyPropertyValue("javascript:alert(1)").kind).toBe("string");
    expect(classifyPropertyValue("ftp://host/file").kind).toBe("string");
  });

  it("does not crash on NaN / Infinity and falls back to an em dash display", () => {
    expect(classifyPropertyValue(NaN)).toEqual({ kind: "number", display: "—" });
    expect(classifyPropertyValue(Infinity)).toEqual({ kind: "number", display: "—" });
  });

  it("is total — never throws across exotic inputs", () => {
    const exotic: unknown[] = [Symbol("s"), () => 1, new Map(), 0n];
    for (const value of exotic) {
      expect(() => classifyPropertyValue(value)).not.toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
// wikilinkHref
// ---------------------------------------------------------------------------

describe("wikilinkHref", () => {
  it("strips brackets and builds an encoded internal href", () => {
    expect(wikilinkHref("[[Note]]")).toBe("/documents?path=Note");
  });

  it("drops the |label and uses only the target", () => {
    expect(wikilinkHref("[[notes/a b|Friendly]]")).toBe("/documents?path=notes%2Fa%20b");
  });
});

// ---------------------------------------------------------------------------
// PropertyValue
// ---------------------------------------------------------------------------

describe("PropertyValue", () => {
  it("renders a true boolean as a Check glyph and a false boolean as an X glyph", () => {
    const trueTree = render(createElement(PropertyValue, { value: true }));
    const falseTree = render(createElement(PropertyValue, { value: false }));
    // The icon carries an aria-label distinguishing the two states.
    expect(trueTree.some((el) => (el.props as { "aria-label"?: string })["aria-label"] === "true")).toBe(true);
    expect(falseTree.some((el) => (el.props as { "aria-label"?: string })["aria-label"] === "false")).toBe(true);
  });

  it("renders an http value as an external anchor with target=_blank and rel=noopener", () => {
    const tree = render(createElement(PropertyValue, { value: "https://serai.run" }));
    const anchor = findAllByTag(tree, "a")[0];
    expect(anchor).toBeDefined();
    expect((anchor!.props as { href: string }).href).toBe("https://serai.run");
    expect((anchor!.props as { target?: string }).target).toBe("_blank");
    expect((anchor!.props as { rel?: string }).rel).toContain("noopener");
  });

  it("renders a [[Note]] value as an internal /documents?path=Note anchor", () => {
    const tree = render(createElement(PropertyValue, { value: "[[Note]]" }));
    const anchor = findAllByTag(tree, "a")[0];
    expect(anchor).toBeDefined();
    expect((anchor!.props as { href: string }).href).toBe("/documents?path=Note");
    // Internal link must not open a new tab / leak via noopener-less target.
    expect((anchor!.props as { target?: string }).target).toBeUndefined();
  });

  it("renders array members as chips", () => {
    const tree = render(createElement(PropertyValue, { value: ["x", "y"] }));
    const text = tree.map((el) => textOf(el)).join(" ");
    expect(text).toContain("x");
    expect(text).toContain("y");
  });

  it("renders a date value as plain YYYY-MM-DD text", () => {
    const tree = render(createElement(PropertyValue, { value: "2026-06-05T00:00:00Z" }));
    expect(tree.some((el) => textOf(el) === "2026-06-05")).toBe(true);
    // A date is plain text, not a link.
    expect(findAllByTag(tree, "a")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// PropertiesCard
// ---------------------------------------------------------------------------

describe("PropertiesCard", () => {
  it.each([
    "2026-02-31",
    "2025-02-29",
    "1900-02-29",
    "2026-04-31",
    "2026-02-31T09:30:00Z",
    "2026-02-31T00:30:00+03:00"
  ])("preserves an impossible authored calendar date in the rendered card: %s", (value) => {
    const html = renderToStaticMarkup(createElement(PropertiesCard, {
      ...baseProps,
      properties: { due: value }
    }));

    expect(html).toContain(`>${value}</span>`);
  });

  it("preserves impossible calendar dates in array chips", () => {
    const html = renderToStaticMarkup(createElement(PropertiesCard, {
      ...baseProps,
      properties: { milestones: ["2026-02-31", "2024-02-29"] }
    }));

    expect(html).toContain(">2026-02-31</span>");
    expect(html).toContain(">2024-02-29</span>");
  });

  it.each([
    ["2024-02-29", "2024-02-29"],
    ["2000-02-29", "2000-02-29"],
    ["0096-02-29", "0096-02-29"],
    ["2026-06-05T14:30:00Z", "2026-06-05"],
    ["2026-06-05T00:30:00+03:00", "2026-06-04"],
    ["2026-06-05T23:30:00-03:00", "2026-06-06"]
  ])("keeps the established valid date display for %s", (value, display) => {
    const html = renderToStaticMarkup(createElement(PropertiesCard, {
      ...baseProps,
      properties: { due: value }
    }));

    expect(html).toContain(`>${display}</span>`);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns null when properties, tags, aliases are empty and there is no parseError", () => {
    const out = PropertiesCard({ ...baseProps });
    expect(out).toBeNull();
  });

  it("returns null even when only cssclasses are present (inert chips never justify a card)", () => {
    const out = PropertiesCard({ ...baseProps, cssclasses: ["danger"] });
    expect(out).toBeNull();
  });

  it("renders a Card titled 'Properties' when there is content", () => {
    const out = PropertiesCard({ ...baseProps, tags: ["alpha"] }) as ReactElement;
    expect(isValidElement(out)).toBe(true);
    const tree = collectElements(out);
    const title = findByName(tree, "CardTitle");
    expect(title).toBeDefined();
    expect(textOf(title!)).toBe("Properties");
  });

  it("renders each tag as a Badge whose onClick calls onOpenTag with the tag", () => {
    const onOpenTag = vi.fn();
    const out = PropertiesCard({ ...baseProps, tags: ["alpha", "beta"], onOpenTag }) as ReactElement;
    const tree = collectElements(out);
    const badges = tree.filter((el) => {
      const t = el.type as { name?: string } | string;
      return typeof t !== "string" && t.name === "Badge";
    });
    expect(badges).toHaveLength(2);

    const alphaBadge = badges.find((b) => textOf(b).includes("alpha"));
    expect(alphaBadge).toBeDefined();
    const onClick = (alphaBadge!.props as { onClick?: () => void }).onClick;
    expect(typeof onClick).toBe("function");
    onClick!();
    expect(onOpenTag).toHaveBeenCalledWith("alpha");
  });

  it("does not wire onClick on tag badges when onOpenTag is omitted", () => {
    const out = PropertiesCard({ ...baseProps, tags: ["alpha"] }) as ReactElement;
    const tree = collectElements(out);
    const badge = tree.find((el) => {
      const t = el.type as { name?: string } | string;
      return typeof t !== "string" && t.name === "Badge";
    });
    expect(badge).toBeDefined();
    expect((badge!.props as { onClick?: unknown }).onClick).toBeUndefined();
  });

  it("renders an http property value as an external link", () => {
    const out = PropertiesCard({
      ...baseProps,
      properties: { homepage: "https://serai.run" }
    }) as ReactElement;
    const tree = collectElements(out);
    const anchor = findAllByTag(tree, "a").find(
      (a) => (a.props as { href?: string }).href === "https://serai.run"
    );
    expect(anchor).toBeDefined();
    expect((anchor!.props as { target?: string }).target).toBe("_blank");
    expect((anchor!.props as { rel?: string }).rel).toContain("noopener");
  });

  it("renders a [[Note]] property value as an internal /documents?path=Note link", () => {
    const out = PropertiesCard({
      ...baseProps,
      properties: { related: "[[Note]]" }
    }) as ReactElement;
    const tree = collectElements(out);
    const anchor = findAllByTag(tree, "a").find(
      (a) => (a.props as { href?: string }).href === "/documents?path=Note"
    );
    expect(anchor).toBeDefined();
  });

  it("renders a boolean property value as a glyph (aria-labelled), not raw text", () => {
    const out = PropertiesCard({
      ...baseProps,
      properties: { published: true }
    }) as ReactElement;
    const tree = collectElements(out);
    expect(tree.some((el) => (el.props as { "aria-label"?: string })["aria-label"] === "true")).toBe(true);
  });

  it("formats a date property value as YYYY-MM-DD", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    const out = PropertiesCard({
      ...baseProps,
      properties: { due: "2026-06-05T09:00:00Z" }
    }) as ReactElement;
    const tree = collectElements(out);
    expect(tree.some((el) => textOf(el) === "2026-06-05")).toBe(true);
  });

  it("renders aliases as muted chips containing the alias text", () => {
    const out = PropertiesCard({ ...baseProps, aliases: ["nickname"] }) as ReactElement;
    const tree = collectElements(out);
    const text = tree.map((el) => textOf(el)).join(" ");
    expect(text).toContain("nickname");
  });

  it("renders parseError as a quiet muted warning line", () => {
    const out = PropertiesCard({ ...baseProps, parseError: "bad yaml at line 3" }) as ReactElement;
    expect(isValidElement(out)).toBe(true);
    const tree = collectElements(out);
    const text = tree.map((el) => textOf(el)).join(" ");
    expect(text).toContain("bad yaml at line 3");
  });

  it("SECURITY: never applies a cssclass value as a className on any element", () => {
    const sentinel = "evil-injected-class";
    const out = PropertiesCard({
      ...baseProps,
      tags: ["alpha"], // force the card to render
      cssclasses: [sentinel]
    }) as ReactElement;
    const tree = collectElements(out);
    const classNames = collectClassNames(tree);
    // The sentinel must appear nowhere inside any className token list.
    for (const cn of classNames) {
      expect(cn.split(/\s+/)).not.toContain(sentinel);
    }
    // ...and it must still be visible as inert chip text (rendered, just not as a class).
    const text = tree.map((el) => textOf(el)).join(" ");
    expect(text).toContain(sentinel);
  });

  it("does not render reserved frontmatter keys (tags/aliases/cssclasses) as generic kv rows", () => {
    const out = PropertiesCard({
      ...baseProps,
      properties: {
        tags: ["should-not-appear-as-row"],
        aliases: ["x"],
        cssclasses: ["y"],
        title: "Real Property"
      },
      tags: ["alpha"]
    }) as ReactElement;
    const tree = collectElements(out);
    // The dt list should contain "title" but not "tags"/"aliases"/"cssclasses" as keys.
    const dts = findAllByTag(tree, "dt").map((dt) => textOf(dt));
    expect(dts).toContain("title");
    expect(dts).not.toContain("tags");
    expect(dts).not.toContain("aliases");
    expect(dts).not.toContain("cssclasses");
  });
});

// ---------------------------------------------------------------------------
// Structured editor (editable mode) — rendered via react-dom/server since the add-chip / add-row
// sub-components are hook-bearing and cannot be walked as plain functions.
// ---------------------------------------------------------------------------
import { renderToStaticMarkup } from "react-dom/server";
import { coercePropertyValue } from "../components/ui-bits/properties-card";

describe("coercePropertyValue", () => {
  it.each([
    ["true", true],
    ["false", false],
    ["42", 42],
    ["-3.5", -3.5],
    ["draft", "draft"],
    ["  spaced  ", "  spaced  "],
    ["2026-06-07", "2026-06-07"]
  ])("coerces %j to %j", (input, expected) => {
    expect(coercePropertyValue(input as string)).toBe(expected);
  });
});

describe("PropertiesCard editable mode", () => {
  const baseProps = {
    properties: { status: "draft" },
    tags: ["runbook"],
    aliases: ["Op"],
    cssclasses: [],
    onChangeTags: () => {},
    onChangeAliases: () => {},
    onSetProperty: () => {},
    onRemoveProperty: () => {}
  };

  it("renders add inputs + remove buttons when editable", () => {
    const html = renderToStaticMarkup(createElement(PropertiesCard, { ...baseProps, editable: true }));
    expect(html).toContain('aria-label="add tag"');
    expect(html).toContain('aria-label="add alias"');
    expect(html).toContain('aria-label="Add property"');
    expect(html).toContain('aria-label="Remove tag runbook"');
    expect(html).toContain('aria-label="Remove alias Op"');
    expect(html).toContain('aria-label="Remove property status"');
    // The scalar property value becomes an editable input.
    expect(html).toContain('aria-label="Edit property status"');
  });

  it("renders read-only (no edit affordances) when not editable", () => {
    const html = renderToStaticMarkup(createElement(PropertiesCard, { ...baseProps, editable: false }));
    expect(html).not.toContain('aria-label="add tag"');
    expect(html).not.toContain('aria-label="Remove tag runbook"');
    expect(html).not.toContain('aria-label="Edit property status"');
  });

  it("disables structured editing when frontmatter is malformed (parseError), even if editable", () => {
    const html = renderToStaticMarkup(createElement(PropertiesCard, { ...baseProps, editable: true, parseError: "bad yaml" }));
    expect(html).toContain("could not be parsed");
    expect(html).not.toContain('aria-label="add tag"');
    expect(html).not.toContain('aria-label="Remove tag runbook"');
  });

  it("still renders an empty card in edit mode so the first tag/property can be added", () => {
    const html = renderToStaticMarkup(
      createElement(PropertiesCard, { properties: {}, tags: [], aliases: [], cssclasses: [], editable: true })
    );
    expect(html).toContain('aria-label="add tag"');
    expect(html).toContain('aria-label="Add property"');
  });
});
