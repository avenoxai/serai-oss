import { describe, expect, it, vi } from "vitest";
import { isValidElement, type ReactElement } from "react";
import {
  OutlineList,
  outlineIndentPx,
  OUTLINE_INDENT_STEP_PX,
  type OutlineHeading
} from "../components/ui-bits/document-outline";

// Recursively collect every React element in the tree returned by calling a pure component
// as a function. Mirrors graph-page.test.ts's childrenOf(), but deep + flattening fragments
// so we can find the rendered <button>s regardless of the <ul>/<li> nesting.
function collectAll(node: unknown): ReactElement[] {
  const out: ReactElement[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!isValidElement(value)) return;
    out.push(value);
    visit((value.props as { children?: unknown }).children);
  };
  visit(node);
  return out;
}

function buttonsOf(node: unknown): ReactElement[] {
  return collectAll(node).filter((el) => el.type === "button");
}

// Pull the visible label out of a button (it wraps the text in a <span>).
function buttonText(button: ReactElement): string {
  const texts: string[] = [];
  for (const el of collectAll(button)) {
    const children = (el.props as { children?: unknown }).children;
    if (typeof children === "string") texts.push(children);
  }
  return texts.join("");
}

function paddingLeft(button: ReactElement): number {
  const style = (button.props as { style?: { paddingLeft?: number } }).style;
  return style?.paddingLeft ?? 0;
}

const SAMPLE: OutlineHeading[] = [
  { depth: 1, text: "Overview", slug: "overview" },
  { depth: 2, text: "Getting started", slug: "getting-started" },
  { depth: 3, text: "Install", slug: "install" },
  { depth: 2, text: "Usage", slug: "usage" }
];

describe("outlineIndentPx", () => {
  it.each([
    [1, 0],
    [2, OUTLINE_INDENT_STEP_PX],
    [3, OUTLINE_INDENT_STEP_PX * 2],
    [4, OUTLINE_INDENT_STEP_PX * 3]
  ])("indents depth %i to %ipx", (depth, expected) => {
    expect(outlineIndentPx(depth)).toBe(expected);
  });

  it("clamps depth 1 to a flush (zero) indent", () => {
    expect(outlineIndentPx(1)).toBe(0);
  });

  it("never returns a negative indent for malformed depth 0 or below", () => {
    expect(outlineIndentPx(0)).toBe(0);
    expect(outlineIndentPx(-5)).toBe(0);
  });

  it("scales strictly with depth", () => {
    expect(outlineIndentPx(5)).toBeGreaterThan(outlineIndentPx(4));
  });
});

describe("OutlineList — rendering", () => {
  it("renders exactly one button per heading", () => {
    const el = OutlineList({ headings: SAMPLE, onJump: () => {} });
    expect(buttonsOf(el)).toHaveLength(SAMPLE.length);
  });

  it("renders each heading's text in order", () => {
    const el = OutlineList({ headings: SAMPLE, onJump: () => {} });
    expect(buttonsOf(el).map(buttonText)).toEqual([
      "Overview",
      "Getting started",
      "Install",
      "Usage"
    ]);
  });

  it("every button is a type=button (does not submit an enclosing form)", () => {
    const el = OutlineList({ headings: SAMPLE, onJump: () => {} });
    for (const button of buttonsOf(el)) {
      expect((button.props as { type?: string }).type).toBe("button");
    }
  });
});

describe("OutlineList — indentation by depth", () => {
  it("increases left padding as heading depth increases", () => {
    const el = OutlineList({ headings: SAMPLE, onJump: () => {} });
    const pads = buttonsOf(el).map(paddingLeft);
    // [depth1, depth2, depth3, depth2]
    expect(pads[0]).toBe(0);
    expect(pads[1]).toBe(OUTLINE_INDENT_STEP_PX);
    expect(pads[2]).toBe(OUTLINE_INDENT_STEP_PX * 2);
    expect(pads[3]).toBe(OUTLINE_INDENT_STEP_PX);
  });

  it("a deeper heading is strictly more indented than its shallower parent", () => {
    const el = OutlineList({ headings: SAMPLE, onJump: () => {} });
    const pads = buttonsOf(el).map(paddingLeft);
    expect(pads[1]).toBeGreaterThan(pads[0]!);
    expect(pads[2]).toBeGreaterThan(pads[1]!);
  });
});

describe("OutlineList — onJump wiring", () => {
  it("calls onJump with the clicked heading's slug", () => {
    const onJump = vi.fn();
    const el = OutlineList({ headings: SAMPLE, onJump });
    const buttons = buttonsOf(el);

    (buttons[2]!.props as { onClick: () => void }).onClick();
    expect(onJump).toHaveBeenCalledTimes(1);
    expect(onJump).toHaveBeenCalledWith("install");
  });

  it("fires the correct slug for each distinct button", () => {
    const onJump = vi.fn();
    const el = OutlineList({ headings: SAMPLE, onJump });
    buttonsOf(el).forEach((button) => (button.props as { onClick: () => void }).onClick());
    expect(onJump.mock.calls.map((call) => call[0])).toEqual([
      "overview",
      "getting-started",
      "install",
      "usage"
    ]);
  });

  it("does not invoke onJump at render time (only on click)", () => {
    const onJump = vi.fn();
    OutlineList({ headings: SAMPLE, onJump });
    expect(onJump).not.toHaveBeenCalled();
  });
});

describe("OutlineList — active styling", () => {
  it("marks the active heading with the foreground/medium + accent treatment", () => {
    const el = OutlineList({ headings: SAMPLE, activeSlug: "usage", onJump: () => {} });
    const buttons = buttonsOf(el);
    const usage = buttons.find((b) => buttonText(b) === "Usage")!;
    const className = (usage.props as { className: string }).className;
    expect(className).toContain("text-foreground");
    expect(className).toContain("font-medium");
    expect(className).toContain("border-primary");
    expect((usage.props as { "aria-current"?: string })["aria-current"]).toBe("true");
  });

  it("leaves non-active headings muted with no accent and no aria-current", () => {
    const el = OutlineList({ headings: SAMPLE, activeSlug: "usage", onJump: () => {} });
    const buttons = buttonsOf(el);
    const overview = buttons.find((b) => buttonText(b) === "Overview")!;
    const className = (overview.props as { className: string }).className;
    expect(className).toContain("text-muted-foreground");
    expect(className).toContain("border-transparent");
    expect(className).not.toContain("border-primary");
    expect((overview.props as { "aria-current"?: string })["aria-current"]).toBeUndefined();
  });

  it("marks exactly one item active when activeSlug matches one heading", () => {
    const el = OutlineList({ headings: SAMPLE, activeSlug: "getting-started", onJump: () => {} });
    const active = buttonsOf(el).filter(
      (b) => (b.props as { "aria-current"?: string })["aria-current"] === "true"
    );
    expect(active).toHaveLength(1);
    expect(buttonText(active[0]!)).toBe("Getting started");
  });

  it("marks nothing active when activeSlug is undefined", () => {
    const el = OutlineList({ headings: SAMPLE, onJump: () => {} });
    const active = buttonsOf(el).filter(
      (b) => (b.props as { "aria-current"?: string })["aria-current"] === "true"
    );
    expect(active).toHaveLength(0);
  });

  it("marks nothing active when activeSlug matches no heading", () => {
    const el = OutlineList({ headings: SAMPLE, activeSlug: "does-not-exist", onJump: () => {} });
    const active = buttonsOf(el).filter(
      (b) => (b.props as { "aria-current"?: string })["aria-current"] === "true"
    );
    expect(active).toHaveLength(0);
  });
});

describe("OutlineList — empty state", () => {
  it("renders a muted 'No headings.' state when there are no headings", () => {
    const el = OutlineList({ headings: [], onJump: () => {} });
    expect(buttonsOf(el)).toHaveLength(0);
    const texts = collectAll(el)
      .map((node) => (node.props as { children?: unknown }).children)
      .filter((child): child is string => typeof child === "string");
    expect(texts.join("")).toContain("No headings.");
    // The empty state element carries the muted token.
    expect(isValidElement(el)).toBe(true);
    expect((el!.props as { className?: string }).className).toContain("text-muted-foreground");
  });

  it("does not call onJump for an empty list", () => {
    const onJump = vi.fn();
    OutlineList({ headings: [], onJump });
    expect(onJump).not.toHaveBeenCalled();
  });
});

describe("OutlineList — single heading boundary", () => {
  it("renders a single flush, clickable heading", () => {
    const onJump = vi.fn();
    const el = OutlineList({ headings: [{ depth: 1, text: "Solo", slug: "solo" }], onJump });
    const buttons = buttonsOf(el);
    expect(buttons).toHaveLength(1);
    expect(paddingLeft(buttons[0]!)).toBe(0);
    (buttons[0]!.props as { onClick: () => void }).onClick();
    expect(onJump).toHaveBeenCalledTimes(1);
    expect(onJump).toHaveBeenCalledWith("solo");
  });
});
