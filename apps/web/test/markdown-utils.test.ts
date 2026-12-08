import { describe, expect, it } from "vitest";
import {
  documentReadingStats,
  MAX_SCANNED_HEADING_LENGTH,
  MAX_SCANNED_HEADING_TOTAL,
  extractHeadings,
  markdownLinkLabels,
  reduceHeadingText,
  remarkTags,
  remarkWikiLinks,
  isAttachmentEmbed,
  normalizeWikiPath,
  safeMarkdownUrl,
  slugify,
  splitWikiTarget,
  stripFrontmatter,
  TAG_RE,
  wikiLinkLabel,
  wikiTargetToHref,
  WIKILINK_RE
} from "../lib/markdown-utils";

type MdNode = { type: string; value?: string; url?: string; children?: MdNode[] };

describe("stripFrontmatter", () => {
  it("removes a leading YAML frontmatter block and returns the body", () => {
    const { frontmatter, body } = stripFrontmatter("---\ntitle: A\ntags: [x]\n---\n# Heading\n\ntext");
    expect(frontmatter).toBe("title: A\ntags: [x]");
    expect(body).toBe("# Heading\n\ntext");
  });

  it("returns the input untouched when there is no frontmatter", () => {
    const md = "# Heading\n\nno frontmatter here";
    expect(stripFrontmatter(md)).toEqual({ frontmatter: null, body: md });
  });

  it("does not strip a --- that is not at the very start (it is a thematic break)", () => {
    const md = "intro\n\n---\n\nmore";
    expect(stripFrontmatter(md).frontmatter).toBeNull();
    expect(stripFrontmatter(md).body).toBe(md);
  });

  it("tolerates CRLF line endings", () => {
    const { frontmatter, body } = stripFrontmatter("---\r\na: 1\r\n---\r\nbody");
    expect(frontmatter).toBe("a: 1");
    expect(body).toBe("body");
  });
});

describe("wikiTargetToHref", () => {
  it("builds a path-scoped internal href and encodes the target", () => {
    expect(wikiTargetToHref("notes/a b.md")).toBe("/documents?path=notes%2Fa%20b.md");
  });

  it("carries a heading anchor as a slugified URL #fragment, leaving the path query clean", () => {
    expect(wikiTargetToHref("notes/a.md#My Heading")).toBe("/documents?path=notes%2Fa.md#my-heading");
  });

  it("resolves a block reference to the base document only (no rendered block target yet)", () => {
    expect(wikiTargetToHref("notes/a.md#^block-1")).toBe("/documents?path=notes%2Fa.md");
  });

  it("supports a same-document heading link (#heading, empty path)", () => {
    expect(wikiTargetToHref("#Section Two")).toBe("#section-two");
  });

  it("keeps a same-document block reference on the current document", () => {
    expect(wikiTargetToHref("#^block-1")).toBe("#");
  });
});

describe("splitWikiTarget", () => {
  it("returns just the path when there is no fragment", () => {
    expect(splitWikiTarget("notes/a.md")).toEqual({ path: "notes/a.md" });
  });

  it("splits a heading fragment", () => {
    expect(splitWikiTarget("notes/a.md#Intro")).toEqual({ path: "notes/a.md", anchor: "Intro", anchorKind: "heading" });
  });

  it("splits a block fragment (strips the ^)", () => {
    expect(splitWikiTarget("notes/a.md#^abc123")).toEqual({ path: "notes/a.md", anchor: "abc123", anchorKind: "block" });
  });

  it("handles a same-document heading link with an empty path", () => {
    expect(splitWikiTarget("#Goals")).toEqual({ path: "", anchor: "Goals", anchorKind: "heading" });
  });
});

describe("wikiLinkLabel", () => {
  it("prefers an explicit pipe label", () => {
    expect(wikiLinkLabel("notes/a.md#Intro", "Read more")).toBe("Read more");
  });

  it("renders an anchored target as `path › anchor`", () => {
    expect(wikiLinkLabel("notes/a.md#Intro")).toBe("notes/a.md › Intro");
  });

  it("renders a same-doc heading link as just the anchor", () => {
    expect(wikiLinkLabel("#Goals")).toBe("Goals");
  });

  it("renders a plain target verbatim", () => {
    expect(wikiLinkLabel("Beta Note")).toBe("Beta Note");
  });
});

describe("isAttachmentEmbed", () => {
  it.each(["img.png", "a/b/photo.JPG", "clip.mp4", "doc.pdf", "sound.mp3", "vec.svg"])(
    "treats media/file target %s as an attachment",
    (target) => {
      expect(isAttachmentEmbed(target)).toBe(true);
    }
  );

  it.each(["Other Note", "notes/spec.md", "Daily", "spec#Overview"])(
    "treats note target %s as a transcludable note (not an attachment)",
    (target) => {
      expect(isAttachmentEmbed(target)).toBe(false);
    }
  );
});

describe("normalizeWikiPath", () => {
  it.each([
    ["Notes/Beta.md", "notes/beta"],
    ["./notes/beta", "notes/beta"],
    ["/notes/beta", "notes/beta"],
    ["  Ghost  ", "ghost"],
    ["beta.md", "beta"]
  ])("normalizes %s to %s", (input, expected) => {
    expect(normalizeWikiPath(input)).toBe(expected);
  });

  it("collapses two spellings of the same target to one key", () => {
    expect(normalizeWikiPath("Notes/Beta.md")).toBe(normalizeWikiPath("notes/beta"));
  });
});

describe("safeMarkdownUrl", () => {
  it.each([
    ["https://serai.run/docs", "https://serai.run/docs"],
    ["http://localhost:3000", "http://localhost:3000"],
    ["/documents?path=notes", "/documents?path=notes"],
    ["notes/relative", "notes/relative"],
    ["#section", "#section"],
    // A leading `#` is a same-document fragment, so a colon inside it is not a scheme separator.
    ["#fig:1", "#fig:1"],
    ["#user-content-fn-rfc:2119", "#user-content-fn-rfc:2119"],
    ["#javascript:alert(1)", "#javascript:alert(1)"],
    // Only a leading `#` qualifies: anything before it keeps the scheme check.
    [" #fig:1", ""],
    ["notes#fig:1", ""],
    ["javascript:alert(1)#fig", ""],
    ["//evil.example/payload", ""],
    ["javascript:alert(1)", ""],
    ["data:text/html,payload", ""],
    ["mailto:root@example.com", ""]
  ])("maps %s to %s", (input, expected) => {
    expect(safeMarkdownUrl(input)).toBe(expected);
  });
});

describe("remarkWikiLinks", () => {
  function run(tree: MdNode): MdNode {
    remarkWikiLinks()(tree);
    return tree;
  }

  it("rewrites [[target]] into an internal link node with the target as label", () => {
    const tree: MdNode = { type: "root", children: [{ type: "paragraph", children: [{ type: "text", value: "see [[beta]] now" }] }] };
    const para = run(tree).children![0]!;
    expect(para.children!.map((n) => n.type)).toEqual(["text", "link", "text"]);
    const link = para.children![1]!;
    expect(link.url).toBe("/documents?path=beta");
    expect(link.children![0]!.value).toBe("beta");
  });

  it("uses the label after | when present", () => {
    const tree: MdNode = { type: "root", children: [{ type: "paragraph", children: [{ type: "text", value: "[[notes/beta|Beta Note]]" }] }] };
    const link = run(tree).children![0]!.children![0]!;
    expect(link.url).toBe("/documents?path=notes%2Fbeta");
    expect(link.children![0]!.value).toBe("Beta Note");
  });

  it("leaves wikilink syntax inside inline code untouched", () => {
    const tree: MdNode = { type: "root", children: [{ type: "paragraph", children: [{ type: "inlineCode", value: "[[not a link]]" }] }] };
    const para = run(tree).children![0]!;
    expect(para.children!).toHaveLength(1);
    expect(para.children![0]!.type).toBe("inlineCode");
    expect(para.children![0]!.value).toBe("[[not a link]]");
  });

  it("handles multiple wikilinks in one text node", () => {
    const tree: MdNode = { type: "root", children: [{ type: "paragraph", children: [{ type: "text", value: "[[a]] and [[b]]" }] }] };
    const types = run(tree).children![0]!.children!.map((n) => n.type);
    expect(types).toEqual(["link", "text", "link"]);
  });

  it("leaves a text node with no wikilinks unchanged", () => {
    const tree: MdNode = { type: "root", children: [{ type: "paragraph", children: [{ type: "text", value: "plain text" }] }] };
    const para = run(tree).children![0]!;
    expect(para.children!).toHaveLength(1);
    expect(para.children![0]!.value).toBe("plain text");
  });
});

describe("WIKILINK_RE", () => {
  it("is global (resettable lastIndex) and matches target + optional label", () => {
    WIKILINK_RE.lastIndex = 0;
    const m = WIKILINK_RE.exec("x [[t|l]] y");
    expect(m?.[1]).toBe("t");
    expect(m?.[2]).toBe("l");
  });
});

describe("slugify", () => {
  it.each([
    ["Hello World", "hello-world"],
    ["  Trimmed  ", "trimmed"],
    ["MixedCase Title", "mixedcase-title"],
    ["Punctuation! Goes? Away.", "punctuation-goes-away"],
    ["Already-hyphenated", "already-hyphenated"],
    ["Multiple   spaces", "multiple-spaces"],
    ["a -- b", "a-b"],
    ["snake_case_keeps_underscores", "snake_case_keeps_underscores"],
    ["Numbers 123 stay", "numbers-123-stay"],
    ["(parens) [brackets] {braces}", "parens-brackets-braces"]
  ])("slugifies %s -> %s", (input, expected) => {
    expect(slugify(input)).toBe(expected);
  });

  it("collapses leading/trailing separators into nothing", () => {
    expect(slugify("---edge---")).toBe("edge");
    expect(slugify("!!!bang!!!")).toBe("bang");
  });

  it("returns an empty string for punctuation-only input", () => {
    expect(slugify("!!!")).toBe("");
    expect(slugify("   ")).toBe("");
  });

  it("preserves unicode-ish letters (accented/CJK) instead of dropping them", () => {
    expect(slugify("Café Münchén")).toBe("café-münchén");
    expect(slugify("日本語 タイトル")).toBe("日本語-タイトル");
  });
});

describe("extractHeadings", () => {
  it("captures depth, text, and slug for ATX headings in document order", () => {
    const md = "# Title\n\nintro\n\n## Section One\n\n### Deep Heading\n";
    expect(extractHeadings(md)).toEqual([
      { depth: 1, text: "Title", slug: "title" },
      { depth: 2, text: "Section One", slug: "section-one" },
      { depth: 3, text: "Deep Heading", slug: "deep-heading" }
    ]);
  });

  it("strips trailing closing hashes from the heading text", () => {
    expect(extractHeadings("## Closed Form ##")).toEqual([
      { depth: 2, text: "Closed Form", slug: "closed-form" }
    ]);
  });

  it("de-duplicates repeated heading text with -1, -2 suffixes (github behavior)", () => {
    const md = "# Setup\n\n## Setup\n\n## Setup\n";
    expect(extractHeadings(md).map((h) => h.slug)).toEqual(["setup", "setup-1", "setup-2"]);
  });

  it("ignores '#' inside fenced code blocks (backtick fences)", () => {
    const md = "# Real Heading\n\n```bash\n# this is a shell comment, not a heading\n```\n\n## After Code\n";
    expect(extractHeadings(md).map((h) => h.text)).toEqual(["Real Heading", "After Code"]);
  });

  it("ignores '#' inside tilde-fenced code blocks", () => {
    const md = "~~~\n# not a heading\n~~~\n\n# Actual\n";
    expect(extractHeadings(md).map((h) => h.text)).toEqual(["Actual"]);
  });

  it("ignores '#tag' lines that have no space after the hash", () => {
    const md = "#tag\n#another\n\n# Real Heading\n";
    expect(extractHeadings(md)).toEqual([{ depth: 1, text: "Real Heading", slug: "real-heading" }]);
  });

  it("strips leading YAML frontmatter before scanning headings", () => {
    const md = "---\ntitle: Doc\n---\n# First Heading\n\n## Second\n";
    expect(extractHeadings(md).map((h) => h.text)).toEqual(["First Heading", "Second"]);
  });

  it("does not treat frontmatter keys (e.g. '# inside ---') as headings", () => {
    const md = "---\nnote: '# not a heading'\n---\n# Body Heading\n";
    expect(extractHeadings(md).map((h) => h.text)).toEqual(["Body Heading"]);
  });

  it("returns an empty array when there are no headings", () => {
    expect(extractHeadings("just a paragraph with no headings")).toEqual([]);
    expect(extractHeadings("")).toEqual([]);
  });

  it("honors all six ATX depths and rejects 7+ hashes", () => {
    const md = "# h1\n## h2\n### h3\n#### h4\n##### h5\n###### h6\n####### not-a-heading\n";
    expect(extractHeadings(md).map((h) => h.depth)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("reduces inline links/wikilinks/markup so the slug matches the rendered anchor id", () => {
    // The renderer slugifies hastText (visible LABEL text only). extractHeadings must mirror that, or
    // the Outline jump target (#slug) misses the DOM id when a heading contains a link/wikilink.
    expect(extractHeadings("## [the docs](https://x.com) here")).toEqual([
      { depth: 2, text: "the docs here", slug: "the-docs-here" }
    ]);
    expect(extractHeadings("## [[foo|Bar Baz]]")).toEqual([
      { depth: 2, text: "Bar Baz", slug: "bar-baz" }
    ]);
    expect(extractHeadings("### [[plain-target]]")).toEqual([
      { depth: 3, text: "plain-target", slug: "plain-target" }
    ]);
    // Emphasis + inline code collapse to inner text; an inline #tag keeps its `#` (slugify drops it),
    // matching the renderer where remarkTags turns #tag into a link whose label is "#tag".
    expect(extractHeadings("## **Bold** `code` and #tag")).toEqual([
      { depth: 2, text: "Bold code and #tag", slug: "bold-code-and-tag" }
    ]);
  });

  it("keeps wikilink syntax literal inside a Markdown link label, as the renderer does", () => {
    // The remark transforms skip authored link labels, so `[[note|Label]]` in a label is shown (and
    // slugged) as written. Reducing it to "Label" here would send the Outline jump to a missing id.
    expect(extractHeadings("## [a [[note|Label]]](https://example.com)")).toEqual([
      { depth: 2, text: "a [[note|Label]]", slug: "a-notelabel" }
    ]);
    expect(extractHeadings("## [see [[note#Heading]]](https://example.com) now")).toEqual([
      { depth: 2, text: "see [[note#Heading]] now", slug: "see-noteheading-now" }
    ]);
    // Angle-bracketed destination with a title, an embed in the label, and emphasis still dropped.
    expect(extractHeadings('## [**bold** ![[note|Label]]](<https://example.com/a b> "Title")')).toEqual([
      { depth: 2, text: "bold ![[note|Label]]", slug: "bold-notelabel" }
    ]);
    // A destination with one level of balanced parentheses is still one link.
    expect(extractHeadings("## [a [[n|L]]](https://example.com/x_(y))")).toEqual([
      { depth: 2, text: "a [[n|L]]", slug: "a-nl" }
    ]);
  });

  it("does not read link syntax inside a code span", () => {
    // `[`, `]` and `(` in a code span are text, so the label around the span is still one label.
    expect(extractHeadings("## [a [[note|Label]] `[`](https://example.com)")).toEqual([
      { depth: 2, text: "a [[note|Label]] [", slug: "a-notelabel" }
    ]);
    expect(extractHeadings("## [a [[note|Label]] `](`](https://example.com)")).toEqual([
      { depth: 2, text: "a [[note|Label]] ](", slug: "a-notelabel" }
    ]);
    // A span is closed only by a backtick run of its own length, and a backslash inside it is text.
    expect(extractHeadings("## [a [[n|L]] ``x ` ](``](https://example.com)").map((h) => h.text)).toEqual(["a [[n|L]] x  ]("]);
    expect(extractHeadings("## [a [[n|L]] `\\`](https://example.com)").map((h) => h.text)).toEqual(["a [[n|L]] \\"]);
    // A span that swallows the `](` leaves no link, so the wikilink is reduced as before.
    expect(extractHeadings("## [not a [[n|L]] `link](/foo`)").map((h) => h.text)).toEqual(["not a L link"]);
  });

  it("separates a destination from its title on a space or tab only", () => {
    // A no-break space is part of the destination, not a separator and not the end of the link.
    expect(extractHeadings("## [a [[note|Label]]](https://example.com/a b)")).toEqual([
      { depth: 2, text: "a [[note|Label]]", slug: "a-notelabel" }
    ]);
    expect(extractHeadings('## [a [[n|L]]](/url "title")').map((h) => h.text)).toEqual(["a [[n|L]]"]);
    expect(extractHeadings('## [a [[n|L]]](/url\t"title")').map((h) => h.text)).toEqual(["a [[n|L]]"]);
    // `<` and `>` are ordinary inside a bare destination; an unescaped `<` is not inside `<...>`.
    expect(extractHeadings("## [a [[n|L]]](https://example.com/a<b>c)").map((h) => h.text)).toEqual(["a [[n|L]]"]);
    expect(extractHeadings("## [a [[n|L]]](<a<b>)").map((h) => h.text)).toEqual(["a L"]);
  });

  it("still reduces wikilinks outside a link label, including beside a labelled link", () => {
    expect(extractHeadings("## [a [[n|L]]](https://example.com) and [b [[m|M]]](/rel 'T') tail [[o|O]]")).toEqual([
      { depth: 2, text: "a [[n|L]] and b [[m|M]] tail O", slug: "a-nl-and-b-mm-tail-o" }
    ]);
    expect(extractHeadings("## [[note|Label]] then [plain](https://example.com)")).toEqual([
      { depth: 2, text: "Label then plain", slug: "label-then-plain" }
    ]);
  });

  it("leaves text that only resembles a link on the existing reduction", () => {
    // Not CommonMark links (a destination cannot hold a bare space; an inner link wins over an outer
    // one), so the renderer rewrites the wikilink and these keep their previous outline text.
    expect(extractHeadings("## [[note]](two words)").map((h) => h.text)).toEqual(["note(two words)"]);
    expect(extractHeadings("## [a [[n|L]]](not a url)").map((h) => h.text)).toEqual(["a L"]);
    expect(extractHeadings("## [x [y](z)](u)").map((h) => h.text)).toEqual(["x [y](u)"]);
  });
});

describe("markdownLinkLabels work bound", () => {
  // The scan runs synchronously while the documents page renders, so its work must grow with the
  // length of the line and nothing worse. Steps are counted by the scan itself (one per character
  // position any of its loops looks at), which keeps this independent of the machine.
  const STEPS_PER_CHARACTER = 40;
  const descending = (n: number) => Array.from({ length: Math.ceil(Math.sqrt(2 * n)) }, (_, i) => "`".repeat(i + 1)).reverse().join("a");
  const shapes: Array<[string, (n: number) => string]> = [
    ["open brackets, then links (review of round 3)", (n) => "[x".repeat(n) + "[a](u)".repeat(n) + " [[n|L]]"],
    ["open images, then links", (n) => "![x".repeat(n) + "[a](u)".repeat(n)],
    ["links nested in open brackets, then closers", (n) => "[x [a](u) ".repeat(n) + "]".repeat(n)],
    ["brackets that never pair with a destination", (n) => "[".repeat(n) + "]".repeat(n)],
    ["backtick runs of every length, none closed", descending],
    ["one unclosed run, then closed spans", (n) => "```" + "a`b`c``d``".repeat(n)],
    ["destinations that never end", (n) => "[a](b".repeat(n)],
    ["33 pending destinations before each long run", (n) => ("[a](".repeat(33) + "b".repeat(200)).repeat(Math.ceil(n / 100))],
    ["one endless balanced destination over many links", (n) => "[a](b" + "[c](d)".repeat(n)],
    ["angle destinations that never close", (n) => "[a](<b".repeat(n)],
    ["parenthesised titles that never close", (n) => "[a](b (".repeat(n)],
    ["parenthesised titles closed once, far from the end", (n) => "[a](b (".repeat(n) + ")" + " ".repeat(n) + "x"],
    ["quoted titles that close on the next opener", (n) => '[a](b "'.repeat(n) + "[c](d 'e".repeat(n)],
    ["escapes in labels, destinations and titles", (n) => "[\\]".repeat(n) + "](" + "\\)".repeat(n) + ' "' + '\\"'.repeat(n)]
  ];

  it.each(shapes)("stays linear for %s", (_name, shape) => {
    const measured = [1000, 4000, 16000].map((n) => {
      const text = shape(n);
      const work = { steps: 0 };
      markdownLinkLabels(text, work);
      return { length: text.length, steps: work.steps };
    });
    for (const { length, steps } of measured) {
      expect(steps).toBeGreaterThanOrEqual(length / 8);
      expect(steps).toBeLessThanOrEqual(STEPS_PER_CHARACTER * length + STEPS_PER_CHARACTER);
    }
    // Growing the input grows the work by the same factor, give or take a quarter.
    const [small, , large] = measured as [typeof measured[number], typeof measured[number], typeof measured[number]];
    expect(large.steps / small.steps).toBeLessThanOrEqual(1.25 * (large.length / small.length));
  });

  it("finds the same links whether or not the work is counted", () => {
    const text = "[x [a [[n|L]]](u) `]` ![i](s) [b](<v> 't')";
    const work = { steps: 0 };
    expect(markdownLinkLabels(text, work)).toEqual(markdownLinkLabels(text));
    expect(markdownLinkLabels(text).map((link) => link.label)).toEqual(["a [[n|L]]", "b"]);
    expect(work.steps).toBeGreaterThan(0);
  });
});

describe("over-long heading lines", () => {
  const link = "[a [[n|L]]](https://example.com) and [[note|Label]] **bold**";
  const pad = (length: number) => link + " x".repeat(Math.ceil((length - link.length) / 2)).slice(0, length - link.length);

  it("reduces a heading of exactly the limit and takes a longer one as plain text", () => {
    const atLimit = pad(MAX_SCANNED_HEADING_LENGTH);
    const over = pad(MAX_SCANNED_HEADING_LENGTH + 1);
    expect(atLimit).toHaveLength(MAX_SCANNED_HEADING_LENGTH);
    expect(over).toHaveLength(MAX_SCANNED_HEADING_LENGTH + 1);

    const reduced = reduceHeadingText(atLimit);
    expect(reduced.startsWith("a [[n|L]] and Label bold x")).toBe(true);
    // Past the limit nothing is reduced: the text is the line as written.
    expect(reduceHeadingText(over)).toBe(over.trim());
    expect(reduceHeadingText(over)).toContain(link);
    expect(extractHeadings(`## ${over} ##`)).toEqual([{ depth: 2, text: `${over} ##`, slug: slugify(`${over} ##`) }]);
    // The headings around it are read as before.
    expect(extractHeadings(`# One\n\n## ${over}\n\n### [[n|Three]]`).map((h) => [h.depth, h.slug.length < 20 ? h.slug : "long"])).toEqual([
      [1, "one"],
      [2, "long"],
      [3, "three"]
    ]);
  });

  it("does no link-scan work for a line past the limit, whatever it holds", () => {
    const counted = { steps: 0 };
    reduceHeadingText(pad(MAX_SCANNED_HEADING_LENGTH), counted);
    expect(counted.steps).toBeGreaterThan(0);

    // The shape from the review of round 3 at its reported size (640 KB in one heading line).
    const payload = "[x".repeat(80000) + "[a](u)".repeat(80000) + " [[n|L]]";
    const work = { steps: 0 };
    expect(reduceHeadingText(payload, work)).toBe(payload);
    expect(work.steps).toBe(0);
    expect(extractHeadings(`## ${payload}`)).toHaveLength(1);
  });

  it("stops reducing once a document's headings add up past the total", () => {
    // Each line is under the per-line limit; together they pass the total part of the way through.
    const line = "[[note|Label]] " + "x".repeat(MAX_SCANNED_HEADING_LENGTH - 15);
    expect(line).toHaveLength(MAX_SCANNED_HEADING_LENGTH);
    const reducible = Math.floor(MAX_SCANNED_HEADING_TOTAL / line.length);
    const headings = extractHeadings(Array.from({ length: reducible + 3 }, () => `## ${line}`).join("\n"));
    expect(headings).toHaveLength(reducible + 3);
    const reduced = headings.filter((heading) => heading.text.startsWith("Label "));
    const plain = headings.filter((heading) => heading.text.startsWith("[[note|Label]] "));
    expect(reduced).toHaveLength(reducible);
    expect(plain).toHaveLength(3);
    expect(headings.slice(reducible)).toEqual(plain);
    // Slugs stay unique either way.
    expect(new Set(headings.map((heading) => heading.slug)).size).toBe(headings.length);
  });
});

describe("documentReadingStats", () => {
  it("counts words over a known paragraph", () => {
    const stats = documentReadingStats("one two three four five");
    expect(stats.words).toBe(5);
    expect(stats.readingMinutes).toBe(1);
  });

  it("excludes frontmatter from the counts", () => {
    const withFm = documentReadingStats("---\ntitle: ignored words here\ntags: [a, b]\n---\none two three");
    expect(withFm.words).toBe(3);
  });

  it("excludes fenced code blocks from the word count", () => {
    const md = "real words here\n\n```js\nconst x = 1; function noise() { return manymanywords; }\n```\n\nmore real words";
    // 'real words here' (3) + 'more real words' (3) = 6
    expect(documentReadingStats(md).words).toBe(6);
  });

  it("does not let wikilink syntax tokens inflate the word count", () => {
    // The `[[`, `]]`, and `|` delimiters must not create extra word tokens. A simple-target
    // wikilink contributes exactly one content word (the target), same as the bare word.
    const plain = documentReadingStats("see beta now").words;
    const wikied = documentReadingStats("see [[beta]] now").words;
    expect(wikied).toBe(plain);
    expect(wikied).toBe(3);

    // A target|label wikilink: brackets/pipe vanish, leaving the target + label words only — never
    // phantom tokens from the `[[ ]] |` punctuation itself.
    expect(documentReadingStats("see [[notes/beta|Beta Note]] now").words).toBe(
      documentReadingStats("see notes/beta Beta Note now").words
    );
  });

  it("does not let link/image syntax inflate the word count", () => {
    expect(documentReadingStats("click [here](https://example.com/path) now").words).toBe(3);
  });

  it("returns 0 words and 0 minutes for an empty document", () => {
    expect(documentReadingStats("")).toEqual({ words: 0, characters: 0, readingMinutes: 0 });
  });

  it("returns 0 minutes for whitespace/frontmatter-only documents", () => {
    expect(documentReadingStats("---\ntitle: x\n---\n   \n\n").readingMinutes).toBe(0);
    expect(documentReadingStats("---\ntitle: x\n---\n   \n\n").words).toBe(0);
  });

  it.each([
    [225, 1],
    [226, 2],
    [450, 2],
    [451, 3]
  ])("rounds %i words up to %i minute(s) at the 225 wpm boundary", (count, minutes) => {
    const body = Array.from({ length: count }, (_, i) => `w${i}`).join(" ");
    const stats = documentReadingStats(body);
    expect(stats.words).toBe(count);
    expect(stats.readingMinutes).toBe(minutes);
  });

  it("reports characters as the cleaned-body length (code/frontmatter excluded)", () => {
    const stats = documentReadingStats("---\ntitle: x\n---\nabc def");
    // 'abc def' -> 7 chars after frontmatter strip
    expect(stats.characters).toBe(7);
  });
});

describe("TAG_RE", () => {
  it("is global and captures the tag body without the leading hash", () => {
    TAG_RE.lastIndex = 0;
    const m = TAG_RE.exec("a #runbook b");
    expect(m?.[1]).toBe("runbook");
  });

  it.each([
    ["#runbook", true],
    ["#project/serai", true],
    ["#snake_case", true],
    ["#with-hyphen", true],
    ["#a1", true],
    ["#1", false],
    ["#123", false]
  ])("matches %s as a tag = %s", (input, expected) => {
    TAG_RE.lastIndex = 0;
    const m = TAG_RE.exec(input);
    // The match must consume the whole token for it to count as that tag.
    const matched = Boolean(m && m[0] === input);
    expect(matched).toBe(expected);
  });
});

describe("remarkTags", () => {
  type MdNode = { type: string; value?: string; url?: string; children?: MdNode[] };
  function run(tree: MdNode): MdNode {
    remarkTags()(tree as never);
    return tree;
  }

  it("rewrites '#runbook' into an internal link to /documents?tag=runbook", () => {
    const tree: MdNode = { type: "root", children: [{ type: "paragraph", children: [{ type: "text", value: "see #runbook now" }] }] };
    const para = run(tree).children![0]!;
    expect(para.children!.map((n) => n.type)).toEqual(["text", "link", "text"]);
    const link = para.children![1]!;
    expect(link.url).toBe("/documents?tag=runbook");
    expect(link.children![0]!.value).toBe("#runbook");
  });

  it("supports nested tag paths like '#project/serai'", () => {
    const tree: MdNode = { type: "root", children: [{ type: "paragraph", children: [{ type: "text", value: "owned by #project/serai" }] }] };
    const link = run(tree).children![0]!.children![1]!;
    expect(link.type).toBe("link");
    expect(link.url).toBe("/documents?tag=project%2Fserai");
    expect(link.children![0]!.value).toBe("#project/serai");
  });

  it("does not linkify '#1' or '#123' (no non-digit char)", () => {
    const tree: MdNode = { type: "root", children: [{ type: "paragraph", children: [{ type: "text", value: "see #1 and #123 only" }] }] };
    const para = run(tree).children![0]!;
    expect(para.children!.every((n) => n.type === "text")).toBe(true);
  });

  it("leaves #tags inside inline code untouched", () => {
    const tree: MdNode = { type: "root", children: [{ type: "paragraph", children: [{ type: "inlineCode", value: "#runbook" }] }] };
    const para = run(tree).children![0]!;
    expect(para.children!).toHaveLength(1);
    expect(para.children![0]!.type).toBe("inlineCode");
    expect(para.children![0]!.value).toBe("#runbook");
  });

  it("does not turn a heading marker text '# Title' into a tag (space after #)", () => {
    // A leading '# ' has a space, which is outside the tag grammar, so nothing is linkified.
    const tree: MdNode = { type: "root", children: [{ type: "paragraph", children: [{ type: "text", value: "# Title" }] }] };
    const para = run(tree).children![0]!;
    expect(para.children!).toHaveLength(1);
    expect(para.children![0]!.type).toBe("text");
    expect(para.children![0]!.value).toBe("# Title");
  });

  it("linkifies multiple tags in one text node", () => {
    const tree: MdNode = { type: "root", children: [{ type: "paragraph", children: [{ type: "text", value: "#alpha and #beta" }] }] };
    const types = run(tree).children![0]!.children!.map((n) => n.type);
    expect(types).toEqual(["link", "text", "link"]);
  });

  it("leaves a text node with no tags unchanged", () => {
    const tree: MdNode = { type: "root", children: [{ type: "paragraph", children: [{ type: "text", value: "plain text" }] }] };
    const para = run(tree).children![0]!;
    expect(para.children!).toHaveLength(1);
    expect(para.children![0]!.value).toBe("plain text");
  });

  it("recurses into nested non-text containers (e.g. emphasis) and skips code blocks", () => {
    const tree: MdNode = {
      type: "root",
      children: [
        { type: "paragraph", children: [{ type: "emphasis", children: [{ type: "text", value: "tag #deep here" }] }] },
        { type: "code", value: "#notatag" }
      ]
    };
    const out = run(tree);
    const emphasis = out.children![0]!.children![0]!;
    expect(emphasis.children!.map((n) => n.type)).toEqual(["text", "link", "text"]);
    expect(emphasis.children![1]!.url).toBe("/documents?tag=deep");
    // The code node carries its text in `value`, not children, so it is untouched.
    expect(out.children![1]!.value).toBe("#notatag");
  });
});


describe("markdown plugin traversal depth", () => {
  it.each([
    ["tags", remarkTags, "#deep", "/documents?tag=deep"],
    ["wiki links", remarkWikiLinks, "[[deep.md]]", "/documents?path=deep.md"]
  ] as const)("transforms %s at deep valid AST leaves without touching owned link labels or code", (_name, plugin, text, url) => {
    const leaf: MdNode = { type: "paragraph", children: [{ type: "text", value: text }] };
    let nested = leaf;
    for (let depth = 0; depth < 20_000; depth += 1) nested = { type: "emphasis", children: [nested] };
    const owned: MdNode = { type: "link", url: "/owned", children: [{ type: "text", value: text }] };
    const code: MdNode = { type: "inlineCode", value: text };
    const tree: MdNode = { type: "root", children: [nested, owned, code] };
    plugin()(tree);
    expect(leaf.children?.[0]?.type).toBe("link");
    expect(leaf.children?.[0]?.url).toBe(url);
    expect(owned.children?.[0]).toEqual({ type: "text", value: text });
    expect(code.value).toBe(text);
  });
});
