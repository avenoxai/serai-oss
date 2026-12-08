import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize from "rehype-sanitize";
import { MarkdownDocument } from "../components/ui-bits/markdown-document";
import { remarkPreserveLiteralEscapes } from "../lib/markdown-literal-escapes";
import { remarkEmbeds, remarkTags, remarkWikiLinks, safeMarkdownUrl } from "../lib/markdown-utils";

function render(content: string): string {
  return renderToStaticMarkup(createElement(MarkdownDocument, { content }));
}

function text(html: string): string {
  return html.replace(/<[^>]*>/g, "");
}

describe("MarkdownDocument literal escapes", () => {
  it.each([
    String.raw`\#literal`,
    String.raw`\[[literal]]`,
    String.raw`[\[literal]]`,
    String.raw`\[\[literal]]`,
    String.raw`[[literal\]]`,
    String.raw`[[literal]\]]`,
    String.raw`!\[\[literal]]`
  ])("keeps escaped extension delimiters literal: %s", (content) => {
    const html = render(content);
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("embed-note");
    expect(text(html)).toBe(content.replace(/\\([#[\]!])/g, "$1"));
  });

  it.each([0, 1, 2, 3, 4, 5, 6])("honors %i preceding backslashes", (count) => {
    const prefix = "\\".repeat(count);
    const html = render(`${prefix}#tag ${prefix}[[note]]`);
    const visiblePrefix = "\\".repeat(Math.floor(count / 2));
    if (count % 2 === 0) {
      expect(html).toContain('href="/documents?tag=tag"');
      expect(html).toContain('href="/documents?path=note"');
      expect(text(html)).toBe(`${visiblePrefix}#tag ${visiblePrefix}note`);
    } else {
      expect(html).not.toContain("<a ");
      expect(text(html)).toBe(`${visiblePrefix}#tag ${visiblePrefix}[[note]]`);
    }
  });

  it("preserves adjacent ordinary tags, wikilinks and embeds", () => {
    const html = render(String.raw`#first \#literal [[first]] \[\[literal]] #last [[last]] ![[embedded]]`);
    expect(html).toContain('href="/documents?tag=first"');
    expect(html).toContain('href="/documents?tag=last"');
    expect(html).toContain('href="/documents?path=first"');
    expect(html).toContain('href="/documents?path=last"');
    expect(html).toContain('href="/documents?path=embedded"');
    expect(html).toContain("embed-note");
    expect(html).not.toContain('href="/documents?tag=literal"');
    expect(html).not.toContain('href="/documents?path=literal"');
    expect(text(html)).toContain("#literal first [[literal]] #last last");
  });

  it("carries literal provenance through embed, wiki and tag text slices", () => {
    const html = render(String.raw`![[first]] \#literal [[middle]] \[\[literal]] ![[last]] \#tail #real`);
    for (const target of ["first", "middle", "last"]) expect(html).toContain(`href="/documents?path=${target}"`);
    expect(html).toContain('href="/documents?tag=real"');
    expect(html).not.toContain('href="/documents?path=literal"');
    expect(html).not.toContain('href="/documents?tag=literal"');
    expect(html).not.toContain('href="/documents?tag=tail"');
    expect(text(html)).toBe("first #literal middle [[literal]] last #tail #real");
  });

  it("keeps non-delimiter escapes in wikilink targets and labels working", () => {
    const html = render(String.raw`[[note\!]] [[note\#heading]] [[note|label\!]] ![[note\!]]`);
    expect(html.match(/<a /g)).toHaveLength(4);
    expect(html).toContain('href="/documents?path=note!"');
    expect(html).toContain('href="/documents?path=note#heading"');
    expect(text(html)).toContain("note! note › heading label! note!");
    expect(html).toContain("embed-note");
  });

  it("does not consume an escaped closing delimiter in a wikilink label", () => {
    const html = render(String.raw`[[note|label\]]`);
    expect(html).not.toContain("<a ");
    expect(text(html)).toBe("[[note|label]]");
  });

  it("escapes an embed bang without disabling the ordinary wikilink after it", () => {
    const html = render(String.raw`\![[note]]`);
    expect(html).not.toContain("embed-note");
    expect(html).toContain('href="/documents?path=note"');
    expect(text(html)).toBe("!note");
  });

  it("does not change entity decoding or entity-encoded extension behavior", () => {
    const html = render(String.raw`&amp; &#35;entity &#91;&#91;note]] \#literal`);
    expect(html).toContain("&amp;");
    expect(html).toContain('href="/documents?tag=entity"');
    expect(html).toContain('href="/documents?path=note"');
    expect(html).not.toContain('href="/documents?tag=literal"');
  });

  it("preserves GFM autolinks created from entity-decoded text before and after an escape", () => {
    const html = render(String.raw`www&#46;example.com\#fragment \#literal www&#46;example.org`);
    expect(html).toContain('href="http://www.example.com#fragment"');
    expect(html).toContain('href="http://www.example.org"');
    expect(html).not.toContain('href="/documents?tag=literal"');
    expect(text(html)).toBe("www.example.com#fragment #literal www.example.org");
  });

  it("keeps inline and reference link labels, destinations and titles intact", () => {
    const html = render(String.raw`[\#tag \[\[note\]\]](https://example.com/a\#frag "title\#")

[\#reference][ref]

[ref]: /documents?path=existing "reference\#"`);
    expect(html.match(/<a /g)).toHaveLength(2);
    expect(html).toContain('href="https://example.com/a#frag"');
    expect(html).toContain('href="/documents?path=existing"');
    expect(text(html)).toContain("#tag [[note]]");
    expect(text(html)).toContain("#reference");
    expect(html).not.toContain("/documents?tag=");
  });

  it("preserves escapes in code spans and fenced blocks verbatim", () => {
    const content = "`\\#tag \\[\\[note]]`\n\n```md\n\\#tag \\[\\[note]]\n```";
    const html = render(content);
    expect(html).not.toContain("<a ");
    expect(html).toContain("<code>\\#tag \\[\\[note]]</code>");
    expect(html).toContain('<code class="language-md">\\#tag \\[\\[note]]\n</code>');
  });

  it("works across blockquote and list prefixes, emphasis, CRLF and Unicode", () => {
    const html = render("> first 😀 &amp;\r\n> \\#literal **\\[\\[note]]** #real\r\n\r\n- \\#item\r\n- [[real]]");
    expect(html).toContain("<blockquote>");
    expect(html).toContain("<ul>");
    expect(html).toContain("<strong>[[note]]</strong>");
    expect(html).toContain('href="/documents?tag=real"');
    expect(html).toContain('href="/documents?path=real"');
    expect(html).not.toContain('href="/documents?tag=literal"');
    expect(html).not.toContain('href="/documents?tag=item"');
  });

  it("preserves GFM tables and task lists containing escapes", () => {
    const html = render("| Name | Value |\n| --- | --- |\n| \\#literal | \\[\\[note]] |\n\n- [x] \\#done\n- [ ] #todo");
    expect(html).toContain("<table>");
    expect(html).toContain("type=\"checkbox\"");
    expect(html).toContain('href="/documents?tag=todo"');
    expect(html).not.toContain('href="/documents?tag=literal"');
    expect(html).not.toContain('href="/documents?tag=done"');
    expect(html).not.toContain('href="/documents?path=note"');
  });

  it.each([" ", "\t", "  "])("preserves normal links after a task-list prefix %j is trimmed", (space) => {
    const html = render(`- [x]${space}\\#literal #real \\[\\[literal]] [[real]]`);
    expect(html).not.toContain('href="/documents?tag=literal"');
    expect(html).not.toContain('href="/documents?path=literal"');
    expect(html).toContain('href="/documents?tag=real"');
    expect(html).toContain('href="/documents?path=real"');
    expect(html).toContain('checked=""');
  });

  it("keeps coordinates stable around images, code and formatted inline content", () => {
    const html = render(String.raw`![image](https://example.com/image.png) ` + "`#code` **bold** " + String.raw`\#literal [[real]]`);
    expect(html).toContain('src="https://example.com/image.png"');
    expect(html).toContain("<code>#code</code>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).not.toContain("/documents?tag=");
    expect(html).toContain('href="/documents?path=real"');
  });

  it("keeps callout titles and bodies intact around literal escapes", () => {
    const html = render("> [!note] \\#title\n> \\[\\[literal]] and [[real]]");
    expect(html).toContain("callout-note");
    expect(html).toContain("#title");
    expect(html).toContain("[[literal]]");
    expect(html).toContain('href="/documents?path=real"');
    expect(html).not.toContain('href="/documents?tag=title"');
  });

  it("retains sanitizer and URL filtering around escaped content", () => {
    const html = render(String.raw`\#literal [bad](javascript:alert(1)) <img src=x onerror=alert(1)>`);
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("/documents?tag=literal");
    expect(text(html)).toContain("#literal bad");
  });

  it("does not leak escape handling across renders", () => {
    const before = render(String.raw`\#same \[\[same]]`);
    expect(render("#same [[same]]").match(/<a /g)).toHaveLength(2);
    expect(render(String.raw`\#same \[\[same]]`)).toBe(before);
    expect(before).not.toContain("<a ");
  });

  it("fails closed without changing existing links if another parser extension changes the text", () => {
    type Node = { type: string; value?: string; children?: Node[] };
    function changeParsedText(this: { data(): unknown }) {
      (this.data() as { fromMarkdownExtensions: unknown[] }).fromMarkdownExtensions.push({ transforms: [(tree: Node) => {
        const first = tree.children![0]!.children![0]!;
        first.value = `<script>literal</script> ${first.value}`;
      }] });
    }
    const html = renderToStaticMarkup(createElement(ReactMarkdown, {
      remarkPlugins: [remarkPreserveLiteralEscapes, remarkGfm, changeParsedText, remarkEmbeds, remarkWikiLinks, remarkTags],
      rehypePlugins: [rehypeSanitize],
      urlTransform: safeMarkdownUrl
    }, String.raw`\#literal [[note]] www.example.com` + "\n\n#unaffected"));
    expect(html).toContain("&lt;script&gt;literal&lt;/script&gt; #literal [[note]]");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("/documents?path=note");
    expect(html).not.toContain("/documents?tag=literal");
    expect(html).toContain('href="http://www.example.com"');
    expect(html).toContain('href="/documents?tag=unaffected"');
  });
});
