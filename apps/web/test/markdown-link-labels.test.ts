import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownDocument } from "../components/ui-bits/markdown-document";

// Exercise the public reader, including GFM parsing, all custom remark transforms,
// the sanitizer, and the final link components. Labels must keep their authored
// meaning and never turn one Markdown link into invalid nested anchors.
function render(content: string): string {
  return renderToStaticMarkup(createElement(MarkdownDocument, { content }));
}

function expectSingleLink(html: string, href: string, label: string): void {
  expect(html.match(/<a\b/g)).toHaveLength(1);
  expect(html).toContain(`href="${href}"`);
  expect(html).toContain(`>${label}</a>`);
  expect(html).not.toContain("embed-note");
  expect(html).not.toContain("embed-attachment");
}

const labels = [
  ["#release", "#release"],
  ["**#release**", "<strong>#release</strong>"],
  ["[[Runbook]]", "[[Runbook]]"],
  ["![[Runbook]]", "![[Runbook]]"],
  ["![[diagram.png]]", "![[diagram.png]]"]
] as const;

describe("MarkdownDocument authored link labels", () => {
  it.each(labels)("preserves %s in an inline link", (source, label) => {
    expectSingleLink(render(`[${source}](https://example.com/guide)`), "https://example.com/guide", label);
  });

  it.each(labels)("preserves %s in a reference link", (source, label) => {
    expectSingleLink(render(`[${source}][guide]\n\n[guide]: https://example.com/guide`), "https://example.com/guide", label);
  });

  it("preserves links and list structure inside ordered and task lists", () => {
    const html = render("3. [#release](https://example.com/guide)\n\n- [x] [![[diagram.png]]][guide]\n\n[guide]: https://example.com/image");
    expect(html).toContain('<ol start="3">');
    expect(html).toContain('class="task-list-item"');
    expect(html).toContain('checked=""');
    expect(html.match(/<a\b/g)).toHaveLength(2);
    expect(html).toContain('>#release</a>');
    expect(html).toContain('>![[diagram.png]]</a>');
    expect(html).not.toContain("/documents?");
    expect(html).not.toContain("embed-attachment");
  });

  it("preserves link labels and alignment in GFM table cells", () => {
    const html = render("| Guide |\n| ---: |\n| [**#release** [[Runbook]]](https://example.com/guide) |");
    expectSingleLink(html, "https://example.com/guide", "<strong>#release</strong> [[Runbook]]");
    expect(html).toContain('<td style="text-align:right">');
  });

  it("preserves a GFM autolink containing a fragment", () => {
    expectSingleLink(render("https://example.com/guide#release"), "https://example.com/guide#release", "https://example.com/guide#release");
  });

  it("preserves a wikilink alias that looks like a tag", () => {
    expectSingleLink(render("[[Runbook|#release]]"), "/documents?path=Runbook", "#release");
  });

  it("keeps a linked image and its alternative text intact", () => {
    const html = render("[![#release [[Runbook]] ![[diagram.png]]](https://example.com/image.png)](https://example.com/guide)");
    expect(html.match(/<a\b/g)).toHaveLength(1);
    expect(html).toContain('href="https://example.com/guide"');
    expect(html).toContain('src="https://example.com/image.png"');
    expect(html).toContain('alt="#release [[Runbook]] ![[diagram.png]]"');
    expect(html).not.toContain("/documents?");
    expect(html).not.toContain("embed-attachment");
  });

  it("keeps reference images and their alternative text intact", () => {
    const html = render("![#release [[Runbook]] ![[diagram.png]]][image]\n\n[image]: https://example.com/image.png");
    expect(html).not.toContain("<a ");
    expect(html).toContain('src="https://example.com/image.png"');
    expect(html).toContain('alt="#release [[Runbook]] ![[diagram.png]]"');
    expect(html).not.toContain("embed-attachment");
  });

  it("still transforms neighboring ordinary wiki links, tags, and embeds", () => {
    const html = render("[#literal](https://example.com/guide) [[Runbook]] #release ![[diagram.png]]");
    expect(html.match(/<a\b/g)).toHaveLength(3);
    expect(html).toContain('href="https://example.com/guide"');
    expect(html).toContain('>#literal</a>');
    expect(html).toContain('href="/documents?path=Runbook"');
    expect(html).toContain('href="/documents?tag=release"');
    expect(html).not.toContain('/documents?tag=literal');
    expect(html).toContain("embed-attachment");
  });

  it("keeps hostile label content inert and still filters the destination", () => {
    const html = render(
      "[<script>alert(1)</script> [[Runbook]] #tag](javascript:alert(1)) " +
        "[![[x]] <img src=x onerror=alert(1)>](https://example.com/a) " +
        '[a [[n|<b onclick="x">y</b>]]](https://example.com/b)'
    );
    expect(html.match(/<a\b/g)).toHaveLength(3);
    expect(html).not.toMatch(/<script|<img|<b\b|onerror=|onclick=|javascript:/);
    expect(html.match(/href=""/g)).toHaveLength(1);
    expect(html).toContain(">alert(1) [[Runbook]] #tag</a>");
    expect(html).toContain(">a [[n|y]]</a>");
    expect(html).not.toContain("/documents?");
    expect(html).not.toContain("embed-note");
  });

  it("filters hostile reference destinations for labels that hold wiki syntax", () => {
    const html = render(
      "[a [[x]] #t][r1] [b #t][r2] [c ![[y]]][r3]\n\n[r1]: javascript:alert(1)\n[r2]: data:text/html,x\n[r3]: //evil.example"
    );
    expect(html.match(/<a\b/g)).toHaveLength(3);
    expect(html.match(/href=""/g)).toHaveLength(3);
    expect(html).not.toMatch(/javascript:|data:|evil\.example|\/documents\?|embed-note/);
  });

  it("still transforms a label-shaped run that is not a link", () => {
    // A reference without a definition is plain text, so it is not an authored link label.
    const html = render("[a [[note]] #tag][missing]");
    expect(html.match(/<a\b/g)).toHaveLength(2);
    expect(html).toContain('href="/documents?path=note"');
    expect(html).toContain('href="/documents?tag=tag"');
    expect(html).toContain("][missing]");
  });

  it("keeps code spans and blocks literal", () => {
    const html = render("`[[Runbook]] #release ![[diagram.png]]`\n\n```md\n[[Runbook]] #release ![[diagram.png]]\n```");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("embed-attachment");
    expect(html).toContain("<code>[[Runbook]] #release ![[diagram.png]]</code>");
    expect(html).toContain('<pre><code class="language-md">[[Runbook]] #release ![[diagram.png]]\n</code></pre>');
  });
});
