import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { extractHeadings, outlineHeadings, type DocumentHeading } from "../lib/markdown-utils";
import { MarkdownArticle, MarkdownDocument } from "../components/ui-bits/markdown-document";

// Full render pipeline test: remark plugins (gfm/wikilinks/tags/callouts) -> rehype-sanitize (the
// EXTENDED callout schema) -> React components. Rendered to a static HTML string so we exercise the
// real sanitizer, not just the mdast plugins. Node env, no DOM — react-dom/server suffices.
function render(content: string): string {
  return renderToStaticMarkup(createElement(MarkdownDocument, { content }));
}

// The documents page without React's commit step: the reader parses and renders `content`, reports
// the headings it rendered, and the Outline lists what outlineHeadings picks for that content. `ids`
// are the heading ids found in the markup the reader produced.
function readerOutline(content: string): { html: string; ids: string[]; outline: DocumentHeading[] } {
  let reported: DocumentHeading[] | undefined;
  const html = renderToStaticMarkup(
    createElement(MarkdownArticle, {
      content,
      onHeadings: (headings: DocumentHeading[]) => {
        reported = headings;
      }
    })
  );
  if (!reported) throw new Error("the reader reported no headings");
  const ids = [...html.matchAll(/<h[1-6] id="([^"]*)"/g)].map((match) => match[1] ?? "");
  return { html, ids, outline: outlineHeadings(content, { content, headings: reported }) };
}

function renderWithUnresolved(content: string, unresolved: string[]): string {
  return renderToStaticMarkup(
    createElement(MarkdownDocument, { content, unresolvedPaths: new Set(unresolved) })
  );
}

describe("MarkdownDocument render pipeline", () => {
  describe("callouts", () => {
    it("renders a callout with its tone class + title + body, surviving sanitize", () => {
      const html = render("> [!warning] Heads up\n> be careful");
      expect(html).toContain("callout");
      expect(html).toContain("callout-warning");
      expect(html).toContain("callout-title");
      expect(html).toContain("callout-body");
      expect(html).toContain("Heads up");
      expect(html).toContain("be careful");
      // The tone icon renders as an inline SVG (lucide).
      expect(html).toMatch(/<svg/);
    });

    it("falls back an unknown callout type to note tone and never leaks the raw marker", () => {
      const html = render("> [!frobnicate] Mystery\n> body");
      expect(html).toContain("callout-note");
      expect(html).not.toContain("callout-frobnicate");
      expect(html).not.toContain("[!frobnicate]");
      expect(html).toContain("Mystery");
    });

    it("uses the type label as the title when no inline title is given", () => {
      const html = render("> [!tip]\n> pro move");
      expect(html).toContain("callout-tip");
      expect(html).toContain("Tip");
      expect(html).toContain("pro move");
    });

    it("leaves a plain blockquote (no marker) as a blockquote, not a callout", () => {
      const html = render("> just a quote");
      expect(html).not.toContain("callout");
      expect(html).toContain("<blockquote");
    });

    it("renders a foldable [!type]+ callout as an open <details> with a <summary> title", () => {
      const html = render("> [!note]+ Foldy\n> body text");
      expect(html).toContain("<details");
      expect(html).toContain("open");
      expect(html).toContain("callout-summary");
      expect(html).toContain("Foldy");
      expect(html).toContain("body text");
    });

    it("renders a foldable [!type]- callout as a collapsed <details> (no open attribute)", () => {
      const html = render("> [!warning]- Collapsed\n> hidden body");
      expect(html).toContain("<details");
      expect(html).toMatch(/<details[^>]*class="[^"]*callout-warning/);
      // Default-collapsed: the rendered <details> must NOT carry the `open` attribute.
      expect(html).not.toMatch(/<details[^>]*\sopen/);
    });

    it("renders a non-foldable callout as a plain <div>, not <details>", () => {
      const html = render("> [!tip] Static\n> always shown");
      expect(html).not.toContain("<details");
      expect(html).toMatch(/<div[^>]*class="[^"]*callout-tip/);
    });

    it("does not transform a callout marker inside inline code", () => {
      const html = render("`[!warning] not a callout`");
      expect(html).not.toContain("callout-warning");
      expect(html).toContain("[!warning] not a callout");
    });
  });

  describe("heading anchors", () => {
    it.each([
      [["Setup", "Setup", "Setup-1"], ["setup", "setup-1", "setup-1-1"]],
      [["Setup", "Setup-1", "Setup"], ["setup", "setup-1", "setup-2"]],
      [["Setup-1", "Setup", "Setup", "Setup-1", "Setup"], ["setup-1", "setup", "setup-2", "setup-1-1", "setup-3"]],
      [["Setup", "Setup", "Setup-1", "Setup-1-1", "Setup-1"], ["setup", "setup-1", "setup-1-1", "setup-1-1-1", "setup-1-2"]],
      [["Café", "Café", "Café-1", "设置", "设置"], ["café", "café-1", "café-1-1", "设置", "设置-1"]],
      [["Introduction", "Setup Steps", "Setup Steps"], ["introduction", "setup-steps", "setup-steps-1"]]
    ])("keeps rendered ids unique and identical to outline targets for %j", (titles, expected) => {
      const content = titles.map((title) => `## ${title}`).join("\n\n");
      const ids = [...render(content).matchAll(/<h[1-6] id="([^"]*)"/g)].map((match) => match[1]);
      expect(ids).toEqual(expected);
      expect(new Set(ids).size).toBe(ids.length);
      expect(extractHeadings(content).map((heading) => heading.slug)).toEqual(expected);
      expect([...render(content).matchAll(/<h[1-6] id="([^"]*)"/g)].map((match) => match[1])).toEqual(expected);
    });

    it.each([
      ["## [a [[note|Label]]](https://example.com)", "a-notelabel"],
      ["## [see [[note#Heading]]](https://example.com) now", "see-noteheading-now"],
      ['## [**bold** ![[note|Label]]](<https://example.com/a b> "Title")', "bold-notelabel"],
      ["## [a [[n|L]]](https://example.com/x_(y))", "a-nl"],
      ["## [a [[note|Label]]](https://example.com/a(b(c)))", "a-notelabel"],
      [String.raw`## [a [[note|Label]]](https://example.com/a\(b)`, "a-notelabel"],
      [String.raw`## [a [[note|Label]]](https://example.com "a \"quoted\" title")`, "a-notelabel"],
      ["## [a [[n|L]]](https://example.com) and [b [[m|M]]](/rel 'T') tail [[o|O]]", "a-nl-and-b-mm-tail-o"],
      ["## [[note|Label]] then [plain](https://example.com)", "label-then-plain"],
      ["## [[note]](two words)", "notetwo-words"],
      ["## [x [y](z)](u)", "x-yu"]
    ])("keeps the outline target on the rendered id when a link label holds wikilink syntax: %s", (content, expected) => {
      // An authored link label is rendered as written, so its wikilink syntax is part of the id.
      const ids = [...render(content).matchAll(/<h[1-6] id="([^"]*)"/g)].map((match) => match[1]);
      expect(ids).toEqual([expected]);
      expect(extractHeadings(content).map((heading) => heading.slug)).toEqual(ids);
    });

    // Inline-link and code-span examples of the CommonMark 0.31.2 specification, numbered as there,
    // each on one heading line with a wikilink placed in the link text. Whether the parser takes that
    // text as a link label decides the rendered id: a label is shown as written, any other text has
    // its wikilink rewritten. `label` is that premise, and every row checks it against the real
    // parser before it checks the text scan. Rows without a number are not spec examples.
    it.each<[string, string, boolean]>([
      ["482", '[link [[n|L]]](/uri "title")', true],
      ["483", "[link [[n|L]]](/uri)", true],
      ["485", "[link [[n|L]]]()", true],
      ["486", "[link [[n|L]]](<>)", true],
      ["488", "[link [[n|L]]](/my uri)", false],
      ["489", "[link [[n|L]]](</my uri>)", true],
      ["492", "[a [[n|L]]](<b)c>)", true],
      ["493", String.raw`[link [[n|L]]](<foo\>)`, false],
      ["494, line 1", "[a [[n|L]]](<b)c", false],
      ["494, line 2", "[a [[n|L]]](<b)c>", false],
      ["494, line 3", "[a [[n|L]]](<b>c)", false],
      ["495", String.raw`[link [[n|L]]](\(foo\))`, true],
      ["496", "[link [[n|L]]](foo(and(bar)))", true],
      ["497", "[link [[n|L]]](foo(and(bar))", false],
      ["498", String.raw`[link [[n|L]]](foo\(and\(bar\))`, true],
      ["499", "[link [[n|L]]](<foo(and(bar)>)", true],
      ["500", String.raw`[link [[n|L]]](foo\)\:)`, true],
      ["501, line 1", "[link [[n|L]]](#fragment)", true],
      ["501, line 3", "[link [[n|L]]](https://example.com?foo=3#frag)", true],
      ["502", String.raw`[link [[n|L]]](foo\bar)`, true],
      ["503", "[link [[n|L]]](foo%20b&auml;)", true],
      ["504", '[link [[n|L]]]("title")', true],
      ["505, line 1", '[link [[n|L]]](/url "title")', true],
      ["505, line 2", "[link [[n|L]]](/url 'title')", true],
      ["505, line 3", "[link [[n|L]]](/url (title))", true],
      ["506", String.raw`[link [[n|L]]](/url "title \"&quot;")`, true],
      ["507", '[link [[n|L]]](/url "title")', true],
      ["508", '[link [[n|L]]](/url "title "and" title")', false],
      ["509", `[link [[n|L]]](/url 'title "and" title')`, true],
      ["510, on one line", '[link [[n|L]]](   /uri  "title"  )', true],
      ["511", "[link [[n|L]]] (/uri)", false],
      ["512", "[link [foo [bar]] [[n|L]]](/uri)", true],
      ["513", "[link] bar [[n|L]]](/uri)", false],
      ["514", "[link [bar [[n|L]]](/uri)", true],
      ["515", String.raw`[link \[bar [[n|L]]](/uri)`, true],
      ["516", "[link *foo **bar** `#`* [[n|L]]](/uri)", true],
      ["518", "[foo [bar [[n|L]]](/uri)](/uri)", true],
      ["518, wikilink in the outer text", "[foo [[n|L]] [bar](/uri)](/uri)", false],
      ["519", "[foo *[bar [baz [[n|L]]](/uri)](/uri)*](/uri)", true],
      ["521", "*[foo* [[n|L]]](/uri)", true],
      ["522", "[foo *bar [[n|L]]](baz*)", true],
      ["525", "[foo [[n|L]]`](/uri)`", false],
      ["329", "[[[n|L]] `` foo ` bar ``](/uri)", true],
      ["338", "[[[n|L]] `foo\\`bar`](/uri)", true],
      ["339", "[[[n|L]] ``foo`bar``](/uri)", true],
      ["340", "[[[n|L]] ` foo `` bar `](/uri)", true],
      ["342", "[not a [[n|L]] `link](/foo`)", false],
      ["343", '[[[n|L]] `<a href="`">`](/uri)', true],
      ["345", "[[[n|L]] `<https://foo.bar.`baz>`](/uri)", true],
      ["347", "[[[n|L]] ```foo``](/uri)", true],
      ["348", "[[[n|L]] `foo](/uri)", true],
      ["349", "[[[n|L]] `foo``bar``](/uri)", true],
      ["a code span holding [", "[a [[n|L]] `[`](https://example.com)", true],
      ["a code span holding ](", "[a [[n|L]] `](`](https://example.com)", true],
      ["a two-backtick span holding ` and ](", "[a [[n|L]] ``x ` ](``](https://example.com)", true],
      ["a code span holding a backslash", "[a [[n|L]] `\\`](https://example.com)", true],
      ["a no-break space inside the destination", "[a [[n|L]]](https://example.com/a b)", true],
      ["a tab before the title", '[a [[n|L]]](https://example.com\t"t")', true],
      ["a control character inside the destination", "[a [[n|L]]](https://example.com/a\u0001b)", false],
      ["< and > inside a bare destination", "[a [[n|L]]](https://example.com/a<b>c)", true],
      ["< inside a <...> destination", "[a [[n|L]]](<a<b>)", false],
      ["parentheses nested 32 deep", `[a [[n|L]]](${"(".repeat(32)}x${")".repeat(32)})`, true],
      ["parentheses nested 33 deep", `[a [[n|L]]](${"(".repeat(33)}x${")".repeat(33)})`, false]
    ])("finds the link label where the parser does: %s", (_example, inline, label) => {
      const content = `## ${inline}`;
      const html = render(content);
      expect(html.includes("[[n|L]]")).toBe(label);
      const [heading] = extractHeadings(content);
      expect(heading?.text.includes("[[n|L]]")).toBe(label);
      // Where the parser sees a label the outline must land on the rendered id.
      if (label) expect([heading?.slug]).toEqual([...html.matchAll(/<h[1-6] id="([^"]*)"/g)].map((match) => match[1]));
    });

    it.each([
      ["## [a [[note|Label]] `[`](https://example.com)", "a-notelabel"],
      ["## [a [[note|Label]] `](`](https://example.com)", "a-notelabel"],
      ["## [a [[note|Label]]](https://example.com/a b)", "a-notelabel"]
    ])("keeps the outline target on the rendered id past a code span or a no-break space: %s", (content, expected) => {
      const ids = [...render(content).matchAll(/<h[1-6] id="([^"]*)"/g)].map((match) => match[1]);
      expect(ids).toEqual([expected]);
      expect(extractHeadings(content).map((heading) => heading.slug)).toEqual(ids);
    });

    it("gives headings slug ids that match the outline scheme", () => {
      const html = render("# My Heading\n\ntext");
      expect(html).toContain('id="my-heading"');
    });

    it("disambiguates duplicate heading text with -1, -2 (matches extractHeadings)", () => {
      const html = render("# Dup\n\n## Dup\n\n### Dup");
      expect(html).toContain('id="dup"');
      expect(html).toContain('id="dup-1"');
      expect(html).toContain('id="dup-2"');
    });
  });

  describe("outline from the reader's own parse", () => {
    it.each([
      // The forms two review rounds found one at a time.
      ["## [a [[note|Label]] `[`](https://example.com)", ["a-notelabel"]],
      ["## [a [[note|Label]] `](`](https://example.com)", ["a-notelabel"]],
      ["## [a [[note|Label]]](https://example.com/a\u00a0b)", ["a-notelabel"]],
      ["## [a [[note|Label]]](https://example.com/a(b(c)))", ["a-notelabel"]],
      [String.raw`## [a [[note|Label]]](https://example.com/a\(b)`, ["a-notelabel"]],
      [String.raw`## [a [[note|Label]]](https://example.com "a \"quoted\" title")`, ["a-notelabel"]],
      // Forms the text scan does not read. Reference links need the document's definitions
      // (CommonMark 0.31.2 examples 527 to 530 give the shapes).
      ["## [a [[n|L]]][ref]\n\n[ref]: https://example.com", ["a-nl"]],
      ["## [a [[n|L]]][*]\n\n[*]: https://example.com", ["a-nl"]],
      ["## [link [foo [bar]] [[n|L]]][ref]\n\n[ref]: /uri", ["link-foo-bar-nl"]],
      ["## [a][] [[n|L]]\n\n[a]: /uri", ["a-l"]],
      ["## [[n|L]]\n\n[n|L]: /uri", ["nl"]],
      // Raw HTML and autolinks take a `]` out of play (examples 524 and 526, then three more).
      ['## [foo [[n|L]] <bar attr="](baz)">', ["foo-l"]],
      ["## [foo [[n|L]]<https://example.com/?search=](uri)>", ["foo-lhttpsexamplecomsearchuri"]],
      ["## [a [[n|L]] <https://x.test/]>](https://example.com)", ["a-nl-httpsxtest"]],
      ['## [a [[n|L]] <b title="]">](https://example.com)', ["a-nl"]],
      ["## [a [[n|L]] <!-- ] -->](https://example.com)", ["a-nl"]],
      // Image alternative text is not heading text (example 517).
      ["## [![moon](moon.jpg) [[n|L]]](/uri)", ["nl"]],
      ["## Title ![a [[n|L]]](src.png)", ["title"]],
      // Text that only resembles a link, and link syntax shown inside a code span.
      ["## [a [[n|L]]](not a url)", ["a-lnot-a-url"]],
      [String.raw`## \[a [[n|L]]](https://example.com)`, ["a-lhttpsexamplecom"]],
      ["## `[a [[n|L]]](u)`", ["a-nlu"]],
      // Headings the line scan words differently or does not find at all.
      ["## snake_case and *emphasis*", ["snake_case-and-emphasis"]],
      ["Setext [[n|L]]\n---", ["setext-l"]],
      ["> ## Quoted [[n|L]]", ["quoted-l"]],
      ["- ## Listed", ["listed"]],
      ["    ## not a heading\n\n## Real", ["real"]],
      ["# Dup\n\n## Dup\n\n### Dup-1\n\n#### Dup", ["dup", "dup-1", "dup-1-1", "dup-2"]]
    ])("lists exactly the ids the reader rendered for %j", (content, expected) => {
      const { ids, outline } = readerOutline(content);
      expect(ids).toEqual(expected);
      expect(outline.map((heading) => heading.slug)).toEqual(ids);
    });

    it("reports each heading's depth, visible text and id in document order", () => {
      const { outline } = readerOutline("# One\n\ntext\n\n### *Three* `code` [[note|Label]]\n\nSetext two\n---");
      expect(outline).toEqual([
        { depth: 1, text: "One", slug: "one" },
        { depth: 3, text: "Three code Label", slug: "three-code-label" },
        { depth: 2, text: "Setext two", slug: "setext-two" }
      ]);
    });

    it("leaves the generated footnote label on the page and out of the outline", () => {
      const { html, ids, outline } = readerOutline("## Title[^s]\n\n[^s]: note");
      expect(ids).toEqual(["title1", "user-content-footnote-label"]);
      expect(html).toContain('<h2 id="user-content-footnote-label" class="sr-only">');
      expect(outline).toEqual([{ depth: 2, text: "Title1", slug: "title1" }]);
    });

    it("does not list a heading that has nothing to jump to", () => {
      // Punctuation alone slugs to an empty id, which no jump can reach.
      const { ids, outline } = readerOutline("## ???\n\n## Real");
      expect(ids).toEqual(["", "real"]);
      expect(outline).toEqual([{ depth: 2, text: "Real", slug: "real" }]);
    });

    it("uses the reader's list only for the exact content it rendered", () => {
      const content = "## snake_case";
      const rendered = { content, headings: [{ depth: 2, text: "snake_case", slug: "snake_case" }] };
      expect(outlineHeadings(content, rendered)).toBe(rendered.headings);
      // Before the reader has rendered, and for any other body, the text scan stands in.
      expect(outlineHeadings(content, null)).toEqual(extractHeadings(content));
      expect(outlineHeadings("## Other", rendered)).toEqual([{ depth: 2, text: "Other", slug: "other" }]);
    });

    it("is the same pipeline the page mounts: the memoized reader renders the article's markup", () => {
      const content = "---\ntitle: A\n---\n# One\n\n## [a [[n|L]]][ref] and [[doc#One]]\n\n[ref]: /uri\n\ntext[^s]\n\n[^s]: note";
      expect(render(content)).toBe(readerOutline(content).html);
    });
  });

  describe("links", () => {
    it.each([["Café", "café"], ["设置", "设置"]])("keeps Unicode wikilink fragments aligned with heading ids for %s", (title, id) => {
      const html = render(`[[Note#${title}]]\n\n## ${title}`);
      expect(html).toContain(`href="/documents?path=Note#${encodeURIComponent(id!)}"`);
      expect(html).toContain(`id="${id}"`);
    });

    it("preserves explicit fragment links to uniquely allocated duplicate headings", () => {
      const html = render("[last](#setup-1-1)\n\n## Setup\n\n## Setup\n\n## Setup-1");
      expect(html).toContain('href="#setup-1-1"');
      expect(html.match(/id="setup-1-1"/g)).toHaveLength(1);
    });

    it("renders a [[wikilink]] as an internal /documents?path= link", () => {
      const html = render("see [[Beta Note]] now");
      expect(html).toContain("/documents?path=Beta%20Note");
    });

    it("renders a heading-anchored [[doc#heading]] with a slug #fragment and a `path › anchor` label", () => {
      const html = render("see [[Beta Note#Setup Steps]] now");
      expect(html).toContain("/documents?path=Beta%20Note#setup-steps");
      expect(html).toContain("Beta Note › Setup Steps");
    });

    it("renders a same-document heading wikilink as an in-page hash link", () => {
      const html = render("jump to [[#Setup Steps]]");
      expect(html).toContain('href="#setup-steps"');
      expect(html).not.toContain("/documents?path=#setup-steps");
      expect(html).not.toContain('target="_blank"');
    });

    it("renders a block reference [[doc#^id]] pointing at the base document", () => {
      const html = render("see [[Beta Note#^blk7]] now");
      expect(html).toContain("/documents?path=Beta%20Note");
      expect(html).not.toContain("%23%5Eblk7");
    });

    it("renders an inline #tag as an internal /documents?tag= link", () => {
      const html = render("tagged #runbook here");
      expect(html).toContain("/documents?tag=runbook");
      expect(html).toContain("#runbook");
    });

    it("drops a javascript: URL via safeMarkdownUrl (defense-in-depth)", () => {
      const html = render("[click](javascript:alert(1))");
      expect(html).not.toContain("javascript:");
    });

    it("does not linkify a numeric #1 as a tag", () => {
      const html = render("issue #1 filed");
      expect(html).not.toContain("/documents?tag=1");
    });

    it("styles a wikilink whose target is in the unresolved set as a dangling link", () => {
      const html = renderWithUnresolved("see [[ghost]] now", ["ghost"]);
      expect(html).toContain("decoration-dashed");
      expect(html).toContain("Unresolved link");
    });

    it("leaves a wikilink NOT in the unresolved set as a normal primary link", () => {
      const html = renderWithUnresolved("see [[real]] now", ["ghost"]);
      expect(html).not.toContain("decoration-dashed");
      expect(html).not.toContain("Unresolved link");
      expect(html).toContain("text-primary");
    });

    it("matches the unresolved key regardless of case / .md / leading slash", () => {
      const html = renderWithUnresolved("see [[Notes/Ghost.md]] now", ["notes/ghost"]);
      expect(html).toContain("decoration-dashed");
    });
  });

  describe("embeds (![[...]])", () => {
    it("renders a note embed as a navigable link to the base document, not a stray ! + broken link", () => {
      const html = render("![[Other Note]]");
      expect(html).toContain("embed-note");
      expect(html).toContain("/documents?path=Other%20Note");
      // The literal embed/wikilink syntax must be fully consumed (no stray markup).
      expect(html).not.toContain("![[");
      expect(html).not.toContain("[[Other Note]]");
    });

    it("renders an attachment embed as a labelled chip, not a document link", () => {
      const html = render("![[diagram.png]]");
      expect(html).toContain("embed-attachment");
      expect(html).toContain("diagram.png");
      expect(html).not.toContain("/documents?path=diagram.png");
      expect(html).not.toContain("![[");
    });

    it("honors an explicit label and a heading anchor on a note embed", () => {
      const html = render("![[Spec#Overview|the spec]]");
      expect(html).toContain("/documents?path=Spec#overview");
      expect(html).toContain("the spec");
    });

    it("does not transform an embed marker inside inline code", () => {
      const html = render("`![[x]]`");
      expect(html).toContain("![[x]]");
      expect(html).not.toContain("embed-note");
    });

    it("leaves a plain [[wikilink]] (no leading !) as a normal link, not an embed", () => {
      const html = render("see [[Note]] here");
      expect(html).toContain("/documents?path=Note");
      expect(html).not.toContain("embed-note");
    });
  });

  describe("frontmatter", () => {
    it("strips a leading YAML frontmatter block from the rendered body", () => {
      const html = render("---\ntitle: A\ntags: [x]\n---\n# Body Heading\n\ntext");
      expect(html).toContain("Body Heading");
      expect(html).not.toContain("title: A");
    });
  });
});
