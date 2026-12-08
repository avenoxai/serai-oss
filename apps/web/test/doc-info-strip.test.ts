import { describe, expect, it } from "vitest";
import { isValidElement, type ReactElement } from "react";
import { Clock, FileText, Hash, Link2 } from "lucide-react";
import { DocInfoStrip, type DocInfoStripProps } from "@/components/ui-bits/doc-info-strip";

// Recursively collect every string/number leaf from a rendered element tree and
// join it so assertions can look for rendered substrings. The component is pure
// and hookless, so calling it as a function returns a real element tree.
function collectText(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (isValidElement(node)) {
    return collectText((node.props as { children?: unknown }).children);
  }
  return "";
}

// Walk the tree collecting the `type` of every valid element. lucide icons are
// rendered as their imported component reference, so we can detect them by identity.
function collectTypes(node: unknown, acc: unknown[] = []): unknown[] {
  if (Array.isArray(node)) {
    node.forEach((child) => collectTypes(child, acc));
    return acc;
  }
  if (isValidElement(node)) {
    acc.push(node.type);
    collectTypes((node.props as { children?: unknown }).children, acc);
  }
  return acc;
}

function render(props: DocInfoStripProps): ReactElement {
  return DocInfoStrip(props) as ReactElement;
}

const baseStats = { words: 420, characters: 2400, readingMinutes: 2 };

describe("DocInfoStrip", () => {
  describe("word count + reading time (always rendered)", () => {
    it("renders the word count with stable en-US formatting and reading time", () => {
      const text = collectText(render({ stats: { words: 1234, characters: 7000, readingMinutes: 6 } }));
      expect(text).toContain("1,234 words");
      expect(text).toContain("6 min read");
    });

    it("renders the FileText and Clock icons for the two base metrics", () => {
      const types = collectTypes(render({ stats: baseStats }));
      expect(types).toContain(FileText);
      expect(types).toContain(Clock);
    });

    it("returns a valid React element", () => {
      expect(isValidElement(render({ stats: baseStats }))).toBe(true);
    });
  });

  describe("heading pill", () => {
    it("omits the heading pill when headingCount is undefined", () => {
      const el = render({ stats: baseStats });
      expect(collectText(el)).not.toContain("heading");
      expect(collectTypes(el)).not.toContain(Hash);
    });

    it("omits the heading pill when headingCount is 0", () => {
      const el = render({ stats: baseStats, headingCount: 0 });
      expect(collectText(el)).not.toContain("heading");
      expect(collectTypes(el)).not.toContain(Hash);
    });

    it("shows the heading pill (pluralized) when headingCount > 1", () => {
      const el = render({ stats: baseStats, headingCount: 5 });
      expect(collectText(el)).toContain("5 headings");
      expect(collectTypes(el)).toContain(Hash);
    });

    it("uses the singular 'heading' when headingCount === 1", () => {
      const text = collectText(render({ stats: baseStats, headingCount: 1 }));
      expect(text).toContain("1 heading");
      expect(text).not.toContain("1 headings");
    });
  });

  describe("link pill", () => {
    it("omits the link pill when linkCount is undefined", () => {
      const el = render({ stats: baseStats });
      expect(collectText(el)).not.toContain("link");
      expect(collectTypes(el)).not.toContain(Link2);
    });

    it("omits the link pill when linkCount is 0", () => {
      const el = render({ stats: baseStats, linkCount: 0 });
      expect(collectText(el)).not.toContain("link");
      expect(collectTypes(el)).not.toContain(Link2);
    });

    it("shows the link pill (pluralized) when linkCount > 1", () => {
      const el = render({ stats: baseStats, linkCount: 3 });
      expect(collectText(el)).toContain("3 links");
      expect(collectTypes(el)).toContain(Link2);
    });

    it("uses the singular 'link' when linkCount === 1", () => {
      const text = collectText(render({ stats: baseStats, linkCount: 1 }));
      expect(text).toContain("1 link");
      expect(text).not.toContain("1 links");
    });
  });

  describe("both optional pills together", () => {
    it("renders heading and link pills when both are provided", () => {
      const text = collectText(render({ stats: baseStats, headingCount: 4, linkCount: 7 }));
      expect(text).toContain("4 headings");
      expect(text).toContain("7 links");
    });
  });

  describe("empty-state (words === 0)", () => {
    it("renders an em dash instead of '0 words' and a '<1 min' reading time", () => {
      const text = collectText(render({ stats: { words: 0, characters: 0, readingMinutes: 0 } }));
      expect(text).toContain("—");
      expect(text).not.toContain("0 words");
      expect(text).toContain("<1 min");
      expect(text).not.toContain("0 min read");
    });

    it("still renders the base icons in the empty state", () => {
      const types = collectTypes(render({ stats: { words: 0, characters: 0, readingMinutes: 0 } }));
      expect(types).toContain(FileText);
      expect(types).toContain(Clock);
    });

    it("treats negative word counts as empty (boundary guard)", () => {
      const text = collectText(render({ stats: { words: -5, characters: 0, readingMinutes: -1 } }));
      expect(text).toContain("—");
      expect(text).toContain("<1 min");
    });
  });
});
