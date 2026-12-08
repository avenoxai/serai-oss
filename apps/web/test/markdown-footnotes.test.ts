import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownArticle, MarkdownDocument } from "../components/ui-bits/markdown-document";
import type { DocumentHeading } from "../lib/markdown-utils";

function render(content: string): string {
  return renderToStaticMarkup(createElement(MarkdownDocument, { content }));
}

function fragmentTargets(html: string): string[] {
  return [...html.matchAll(/href="#([^"]+)"/g)].map((match) => match[1]!);
}

function ids(html: string): string[] {
  return [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]!);
}

function footnoteLinks(html: string, kind: "ref" | "backref") {
  return [...html.matchAll(/<a\b([^>]*)>/g)]
    .map((match) => match[1]!)
    .filter((attributes) => attributes.includes(`data-footnote-${kind}=`))
    .map((attributes) => ({
      id: /\bid="([^"]+)"/.exec(attributes)?.[1],
      href: /\bhref="([^"]+)"/.exec(attributes)?.[1],
      description: /\baria-describedby="([^"]+)"/.exec(attributes)?.[1]
    }));
}

function expectPairedFootnotes(html: string): void {
  const renderedIds = ids(html);
  expect(new Set(renderedIds).size).toBe(renderedIds.length);
  for (const target of fragmentTargets(html)) {
    expect(renderedIds.filter((id) => id === target), target).toHaveLength(1);
  }
  const referencesByDefinition = new Map<string, string[]>();
  for (const reference of footnoteLinks(html, "ref")) {
    expect(reference.id).toMatch(/^user-content-fnref-/);
    expect(reference.href).toMatch(/^#user-content-fn-/);
    const references = referencesByDefinition.get(reference.href!) ?? [];
    references.push(`#${reference.id}`);
    referencesByDefinition.set(reference.href!, references);
    expect(renderedIds.filter((id) => id === reference.description)).toHaveLength(1);
  }
  // Definitions follow first-reference order. Uniqueness alone cannot catch a return link that
  // lands on the wrong note: each definition must return to its own references, in use order.
  expect(footnoteLinks(html, "backref").map((link) => link.href)).toEqual([...referencesByDefinition.values()].flat());
}

describe("MarkdownDocument footnote navigation", () => {
  it("links each footnote reference to a rendered definition", () => {
    const html = render("A note[^source].\n\n[^source]: Source detail.");
    expect(html).toContain('href="#user-content-fn-source"');
    expect(ids(html)).toContain("user-content-fn-source");
    expect(html).not.toContain("user-content-user-content-");
  });

  it("links every backreference to its own repeated reference", () => {
    const html = render("First[^source], again[^source], third[^source].\n\n[^source]: Detail.");
    const renderedIds = ids(html);
    expect(renderedIds).toContain("user-content-fnref-source");
    expect(renderedIds).toContain("user-content-fnref-source-2");
    expect(renderedIds).toContain("user-content-fnref-source-3");
    for (const target of fragmentTargets(html)) {
      expect(renderedIds.filter((id) => id === target), target).toHaveLength(1);
    }
  });

  it.each(["source", "a.b", "user-content-source", "__proto__", "location"])(
    "keeps every generated fragment paired with exactly one protected target for %s",
    (label) => {
      const html = render(`First[^${label}], second[^other], again[^${label}].\n\n[^other]: Other note.\n[^${label}]: Main note.`);
      const renderedIds = ids(html);
      expect(fragmentTargets(html)).toHaveLength(6);
      for (const target of fragmentTargets(html)) {
        expect(target).toMatch(/^user-content-fn(?:ref)?-/);
        expect(renderedIds.filter((id) => id === target), target).toHaveLength(1);
      }
    }
  );

  it("preserves the generated footnote description target and accessible return labels", () => {
    const html = render("## Footnotes\n\nFirst[^source], again[^source].\n\n[^source]: Detail.");
    expect(html).toContain('<h2 id="footnotes">Footnotes</h2>');
    expect(html).toContain('<h2 id="user-content-footnote-label" class="sr-only">Footnotes</h2>');
    expect(html.match(/aria-describedby="user-content-footnote-label"/g)).toHaveLength(2);
    expect(ids(html).filter((id) => id === "user-content-footnote-label")).toHaveLength(1);
    expect(html.match(/data-footnote-ref=/g)).toHaveLength(2);
    expect(html.match(/data-footnote-backref=/g)).toHaveLength(2);
    expect(html).toContain('aria-label="Back to reference 1"');
    expect(html).toContain('aria-label="Back to reference 1-2"');
  });

  it("keeps ordinary heading fragments and outline-compatible heading ids unchanged", () => {
    const html = render("[Overview](#overview) [manual](#fn-source)\n\n## Overview\n\nA note[^source].\n\n[^source]: Detail.");
    expect(html).toContain('href="#overview"');
    expect(html).toContain('href="#fn-source"');
    expect(html).toContain('<h2 id="overview">');
    expect(html).not.toContain('href="#user-content-overview"');
  });

  it.each(["fig:1", "rfc:2119", "javascript:alert(1)"])(
    "keeps forward and return navigation for a label containing a colon: %s",
    (label) => {
      // `#fn-fig:1` is a fragment, not a URL with a `fn-fig` scheme: it must stay a same-document link.
      const html = render(`First[^${label}], again[^${label}].\n\n[^${label}]: Detail.`);
      const renderedIds = ids(html);
      expect(html.match(/<a\b/g)).toHaveLength(4);
      expect(fragmentTargets(html)).toHaveLength(4);
      for (const target of fragmentTargets(html)) {
        expect(target).toMatch(/^user-content-fn(?:ref)?-/);
        expect(renderedIds.filter((id) => id === target), target).toHaveLength(1);
      }
      expect(html).not.toMatch(/href="(?!#)/);
      expect(html).not.toContain('target="_blank"');
      expect(html.match(/data-footnote-ref=/g)).toHaveLength(2);
      expect(html.match(/data-footnote-backref=/g)).toHaveLength(2);
    }
  );

  it("treats an authored fragment containing a colon as a same-document link, never as a scheme", () => {
    const html = render("[figure](#fig:1) [text](#javascript:alert(1)) [bad](javascript:alert(1)) [worse](data:text/html,x#fig:1)");
    expect(html).toContain('<a href="#fig:1" class=');
    expect(html).toContain('<a href="#javascript:alert(1)" class=');
    // Only a leading `#` qualifies; a real scheme is still dropped whatever follows it.
    expect(html.match(/href=""/g)).toHaveLength(2);
    expect(html).not.toMatch(/href="(?:javascript:|data:)/);
  });

  it("keeps hostile labels inside prefixed ids and same-document fragments", () => {
    const html = render(
      'A[^"><svg/onload=1>] B[^//evil.example] C[^ünï] D[^__proto__].\n\n[^"><svg/onload=1>]: one\n[^//evil.example]: two\n[^ünï]: three\n[^__proto__]: four'
    );
    const renderedIds = ids(html);
    expect(html).not.toMatch(/<svg|<script|onload="/);
    expect(renderedIds).toHaveLength(9);
    for (const id of renderedIds) expect(id).toMatch(/^user-content-(?:fn(?:ref)?-.|footnote-label$)/);
    expect(fragmentTargets(html)).toHaveLength(8);
    expect(html).not.toMatch(/href="(?!#user-content-fn)/);
    for (const target of fragmentTargets(html)) {
      expect(renderedIds.filter((id) => id === target), target).toHaveLength(1);
    }
  });

  it("does not let raw HTML forge footnote markers, targets or the hidden label", () => {
    const html = render(
      '<a href="#fn-x" data-footnote-ref id="fnref-x" aria-describedby="footnote-label">x</a>\n\n' +
        '<h2 id="footnote-label" class="sr-only">Forged</h2>\n\n' +
        '<section data-footnotes class="footnotes"><ol><li id="fn-x">y</li></ol></section>'
    );
    expect(html).not.toMatch(/\sid=|data-footnote|aria-describedby|sr-only|<section|<a\b|Forged/);
  });

  it("keeps an authored heading visible and slugged when its text names the hidden label", () => {
    const html = render("## Footnote label\n\nNote[^a].\n\n[^a]: Detail.");
    expect(html).toContain('<h2 id="footnote-label">Footnote label</h2>');
    expect(html.match(/class="sr-only"/g)).toHaveLength(1);
    expect(ids(html).filter((id) => id === "user-content-footnote-label")).toHaveLength(1);
  });

  it.each([
    "First[^x], again[^x], suffixed[^x-2].",
    "Suffixed[^x-2], first[^x], again[^x].",
    "First[^x], suffixed[^x-2], again[^x].",
    "First[^x], again[^x], suffixed[^x-2], again suffixed[^x-2], next[^x-2-1], next again[^x-2-2], third[^x]."
  ])("keeps repeated references distinct from naturally suffixed labels: %s", (body) => {
    const content = `${body}\n\n[^x]: Base note.\n[^x-2]: Suffixed note.\n[^x-2-1]: Next note.\n[^x-2-2]: Another note.`;
    const html = render(content);
    expectPairedFootnotes(html);
    expect(render(content)).toBe(html);
  });

  it.each([
    ["user-content-fn-x", false],
    ["user-content-fn-x", true],
    ["user-content-fnref-x", false],
    ["user-content-fnref-x", true],
    ["user-content-footnote-label", false],
    ["user-content-footnote-label", true]
  ] as const)("preserves heading %s while keeping footnotes distinct (notes first: %s)", (slug, notesFirst) => {
    const headings = `## ${slug}\n\n## ${slug}-1\n\n## ${slug}\n\n[authored](#${slug}) [suffixed](#${slug}-1)`;
    const notes = "First[^x], again[^x].";
    const content = `${notesFirst ? `${notes}\n\n${headings}` : `${headings}\n\n${notes}`}\n\n[^x]: Base note.`;
    let reported: DocumentHeading[] = [];
    const html = renderToStaticMarkup(createElement(MarkdownArticle, { content, onHeadings: (value) => { reported = value; } }));
    expectPairedFootnotes(html);
    expect(reported.map((heading) => heading.slug)).toEqual([slug, `${slug}-1`, `${slug}-2`]);
    for (const heading of reported) expect(html).toContain(`<h2 id="${heading.slug}">${heading.text}</h2>`);
    expect(html).toContain(`<a href="#${slug}" class=`);
    expect(html).toContain(`<a href="#${slug}-1" class=`);
    const label = /<h2 id="([^"]+)" class="sr-only">Footnotes<\/h2>/.exec(html)?.[1];
    expect(label).toMatch(/^user-content-footnote-label(?:-\d+)?$/);
    expect(footnoteLinks(html, "ref").map((reference) => reference.description)).toEqual([label, label]);
  });

  it("pairs references inside footnote definitions and headings with their own return links", () => {
    const html = render("## First[^x]\n\nAgain[^x] and suffixed[^x-2].\n\n[^x]: Base note with nested[^other].\n[^x-2]: Suffixed note.\n[^other]: Other note.");
    expectPairedFootnotes(html);
    expect(footnoteLinks(html, "ref")).toHaveLength(4);
  });

  it("keeps unsafe content and URLs blocked while rendering footnotes", () => {
    const html = render('[bad](javascript:alert%281%29)\n\n<script>alert(1)</script>\n\n<img src="x" onerror="alert(1)">\n\nNote[^location].\n\n[^location]: [bad](data:text/html,evil)');
    expect(html).not.toMatch(/<script|<img|onerror=|href="(?:javascript:|data:)/);
    expect(html).not.toMatch(/\sid="(?:location|fn-location|fnref-location)"/);
  });
});
