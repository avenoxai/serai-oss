import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownDocument } from "../components/ui-bits/markdown-document";

function renderCallout(content: string): { html: string; title: string; body: string } {
  const html = renderToStaticMarkup(createElement(MarkdownDocument, { content }));
  const title = /<span class="callout-title-inner">([\s\S]*?)<\/span>/.exec(html)?.[1] ?? "";
  const body = /<div class="callout-body">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? "";
  return { html, title, body };
}

describe("callout titles through the document reader", () => {
  it("keeps an emphasized warning visible when the callout is collapsed", () => {
    const { html, title, body } = renderCallout("> [!warning]- **Do not deploy**\n> Wait for approval.");
    expect(title).toBe("<strong>Do not deploy</strong>");
    expect(body).toBe("<p>Wait for approval.</p>");
    expect(html).toContain("<summary");
    expect(html).not.toMatch(/<details[^>]*\sopen/);
  });

  it("preserves mixed Unicode title nodes and does not move body formatting into the title", () => {
    const { title, body } = renderCallout("> [!note] Café **重要** and `0`\n> Keep **false** here.");
    expect(title).toBe("Café <strong>重要</strong> and <code>0</code>");
    expect(body).toBe("<p>Keep <strong>false</strong> here.</p>");
  });

  it.each(["  \n", "\\\n", "\r\n"])("uses a %j line boundary after a rich title", (boundary) => {
    const { title, body } = renderCallout(`> [!note] **Title**${boundary}> Body text`);
    expect(title).toBe("<strong>Title</strong>");
    expect(body).toBe("<p>Body text</p>");
  });

  it("does not manufacture a body when the callout only has a rich title", () => {
    const { title, body } = renderCallout("> [!tip] Try *this* now");
    expect(title).toBe("Try <em>this</em> now");
    expect(body).toBe("");
  });

  it("preserves inline wrappers on both sides of a multiline title/body boundary", () => {
    const { title, body } = renderCallout("> [!note] **Title *part\n> body part* continued** after");
    expect(title).toBe("<strong>Title <em>part</em></strong>");
    expect(body).toBe("<p><strong><em>body part</em> continued</strong> after</p>");
  });

  it("preserves later body line breaks after consuming only the title boundary", () => {
    const { title, body } = renderCallout("> [!note] **Title**\n> First\n> second  \n> third");
    expect(title).toBe("<strong>Title</strong>");
    expect(body).toBe("<p>First\nsecond<br/>\nthird</p>");
  });

  it("keeps inline links in the title under the reader's existing sanitization", () => {
    const { title, body } = renderCallout("> [!note] See [guide](https://example.invalid/guide)\n> Body");
    expect(title).toMatch(/^See <a [^>]*href="https:\/\/example\.invalid\/guide"[^>]*>guide<\/a>$/);
    expect(body).toBe("<p>Body</p>");
    const unsafe = renderCallout("> [!note] [guide](javascript:alert)\n> Body");
    expect(unsafe.html).not.toContain("javascript:");
  });

  it("keeps the default label when formatting only appears on the body line", () => {
    const { title, body } = renderCallout("> [!warning]\n> **Body only**");
    expect(title).toBe("Warning");
    expect(body).toBe("<p><strong>Body only</strong></p>");
  });

  it("preserves plain title trimming and the remaining body blocks", () => {
    const { title, body } = renderCallout("> [!note]   Plain title   \n> First paragraph\n>\n> - Keep item");
    expect(title).toBe("Plain title");
    expect(body).toContain("<p>First paragraph</p>");
    expect(body).toContain("<li>Keep item</li>");
  });
});
