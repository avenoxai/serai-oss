// Pure markdown helpers for the documents reader. Kept dependency-free of React/DOM so they can be
// unit-tested directly. The actual rendering (react-markdown + rehype-sanitize) lives in the
// client component components/ui-bits/markdown-document.tsx.
import { isMarkdownEscape, sliceMarkdownText } from "./markdown-literal-escapes";

// Minimal mdast shape — we avoid a hard dependency on @types/mdast.
type MdNode = {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MdNode[];
  data?: Record<string, unknown>;
};

// [[target]] or [[target|label]] — target/label are non-greedy and exclude the delimiters.
export const WIKILINK_RE = /\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g;

// A wikilink target split into its document path and optional in-document anchor. Obsidian writes
// `[[note#Heading]]` for a heading link and `[[note#^blockId]]` for a block link; a leading `#` with
// no path (`[[#Heading]]`) is a same-document heading link.
export type WikiTarget = { path: string; anchor?: string; anchorKind?: "heading" | "block" };

// Split a raw wikilink target into { path, anchor, anchorKind }. The first `#` separates the path
// from the fragment; a `^`-prefixed fragment is a block reference, anything else is a heading.
export function splitWikiTarget(raw: string): WikiTarget {
  const target = raw.trim();
  const hashIdx = target.indexOf("#");
  if (hashIdx < 0) return { path: target };
  const path = target.slice(0, hashIdx).trim();
  const frag = target.slice(hashIdx + 1).trim();
  if (frag.startsWith("^")) return { path, anchor: frag.slice(1).trim(), anchorKind: "block" };
  return { path, anchor: frag, anchorKind: "heading" };
}

// The visible label for a wikilink: an explicit `|label` wins; otherwise an anchored target renders
// as `path › anchor` (or just the anchor for a same-doc link) and a plain target renders verbatim.
export function wikiLinkLabel(rawTarget: string, explicitLabel?: string): string {
  const label = explicitLabel?.trim();
  if (label) return label;
  const { path, anchor } = splitWikiTarget(rawTarget);
  if (!anchor) return rawTarget.trim();
  return path ? `${path} › ${anchor}` : anchor;
}

// Wikilinks resolve by document PATH within the same surface. The reader routes these to the
// documents page with a ?path= query carrying ONLY the base path (so the existing exact-path
// resolution still matches), and a heading anchor as a real URL #fragment slugified to match the
// rendered heading id so the reader can scroll to it. Block anchors have no rendered target yet, so
// they resolve to the base document only (opening it rather than selecting nothing).
export function wikiTargetToHref(target: string): string {
  const { path, anchor, anchorKind } = splitWikiTarget(target);
  if (!path && anchor && anchorKind === "heading") return `#${slugify(anchor)}`;
  if (!path && anchorKind === "block") return "#";
  const base = `/documents?path=${encodeURIComponent(path)}`;
  return anchor && anchorKind === "heading" ? `${base}#${slugify(anchor)}` : base;
}

// Normalize a wikilink target path into a comparison key (lowercase, trim, drop a leading `./` or
// `/`, drop a trailing `.md`). Used to match a rendered wikilink against the viewer's audience-gated
// unresolved-link set so dangling links can be styled inline without leaking any new existence info.
export function normalizeWikiPath(path: string): string {
  return path.trim().toLowerCase().replace(/^\.?\/+/, "").replace(/\.md$/, "");
}

export function safeMarkdownUrl(url: string): string {
  // A leading `#` makes the whole value a same-document fragment, which cannot carry a scheme: a
  // colon inside it (a footnote labelled `fig:1`) is part of the target, not a protocol separator.
  if (url.startsWith("#")) return url;
  if (url.startsWith("//")) return "";
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith("/") && !url.startsWith("//")) return url;
  if (!url.includes(":")) return url;
  return "";
}

// Strip a leading YAML frontmatter block (--- ... ---). Returns the raw frontmatter (without the
// fences) and the body. Tolerates a BOM and CRLF. Only strips a block at the very start.
export function stripFrontmatter(markdown: string): { frontmatter: string | null; body: string } {
  const match = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/.exec(markdown);
  if (!match) return { frontmatter: null, body: markdown };
  return { frontmatter: match[1] ?? "", body: markdown.slice(match[0].length) };
}

// GitHub-slugger-compatible slug generator. This is the single source of truth for heading anchor
// ids: lowercase, trim, drop punctuation (keep word chars / spaces / hyphens), spaces -> hyphens,
// and collapse runs of hyphens. We intentionally keep Unicode word chars (\w with the `u` flag plus
// any non-ASCII letter survives) so accented/CJK headings still produce a usable slug.
export function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    // Drop everything that is not a letter/number/underscore (Unicode), whitespace, or hyphen.
    .replace(/[^\p{L}\p{N}_\s-]+/gu, "")
    // Collapse any run of whitespace into a single hyphen.
    .replace(/\s+/g, "-")
    // Collapse runs of hyphens produced by adjacent separators.
    .replace(/-+/g, "-")
    // Trim leading/trailing hyphens.
    .replace(/^-+|-+$/g, "");
}

// Reserve every emitted id, including generated suffixes, so a literal "Setup-1" heading cannot
// collide with the second "Setup". Share this per-document allocator with the rendered headings.
export function createHeadingSlugger(): (text: string) => string {
  const seen = new Map<string, number>();
  return (text) => {
    const base = slugify(text);
    let slug = base;
    let suffix = seen.get(base) ?? 0;
    while (seen.has(slug)) {
      suffix += 1;
      slug = `${base}-${suffix}`;
    }
    seen.set(base, suffix);
    seen.set(slug, 0);
    return slug;
  };
}

// A single ATX heading extracted from a document body.
export type DocumentHeading = { depth: number; text: string; slug: string };

export type MarkdownLinkLabel = { start: number; end: number; label: string };

const ASCII_PUNCTUATION_RE = /[!-/:-@[-`{-~]/;

// A backslash makes the ASCII punctuation after it literal, in link text, destinations and titles.
function isBackslashEscape(text: string, at: number): boolean {
  return text[at] === "\\" && ASCII_PUNCTUATION_RE.test(text[at + 1] ?? "");
}

// One link scan over one heading line. `work.steps` counts every character position any loop of the
// scan looks at, so a test can hold the scan to a number of steps instead of a duration. The two
// memos are what keep that number linear in the length of the line for any input:
// - `lastBacktickRun`, filled by the first code-span search that reaches the end of the line: for
//   each run length, where the last run of that length starts. A later run with no closer ahead is
//   then answered without another search.
// - `titles`, per closing character: where the last title search started, where it found its closer
//   and how the link ended there. Every title search starts just after a quote or `(` that follows a
//   space, so they all agree on which characters are escaped, and a search that starts inside an
//   earlier one's range must end at the same closer.
type LinkScan = {
  text: string;
  work: { steps: number };
  lastBacktickRun: Map<number, number> | null;
  titles: Map<string, { from: number; closer: number; end: number }>;
};

function skipSpacesAndTabs(scan: LinkScan, at: number): number {
  let cursor = at;
  while (scan.text[cursor] === " " || scan.text[cursor] === "\t") cursor += 1;
  scan.work.steps += cursor - at;
  return cursor;
}

// Step 1, code spans: a run of backticks opens a span that the next run of the SAME length closes,
// and nothing between them is syntax (no brackets, no escapes). Returns the index after the closing
// run, or after the opening run when no later run matches and the backticks are plain text.
function skipCodeSpan(scan: LinkScan, at: number): number {
  const { text } = scan;
  let open = at;
  while (text[open] === "`") open += 1;
  const length = open - at;
  scan.work.steps += length;
  if (scan.lastBacktickRun && (scan.lastBacktickRun.get(length) ?? -1) < open) return open;

  const runs = scan.lastBacktickRun ? null : new Map<number, number>();
  let cursor = open;
  while (cursor < text.length) {
    scan.work.steps += 1;
    if (text[cursor] !== "`") {
      cursor += 1;
      continue;
    }
    const close = cursor;
    while (text[cursor] === "`") cursor += 1;
    scan.work.steps += cursor - close;
    if (cursor - close === length) return cursor;
    runs?.set(cursor - close, close);
  }
  if (runs) scan.lastBacktickRun = runs;
  return open;
}

// Step 4, the title that starts at `from` (just after its opening quote or parenthesis): find the
// first unescaped `closer`, then optional spaces or tabs, then the `)` that ends the link. Returns
// the index after that `)`, or -1.
function titledLinkEnd(scan: LinkScan, from: number, closer: string): number {
  const { text } = scan;
  const known = scan.titles.get(closer);
  if (known && from >= known.from && (known.closer === -1 || from <= known.closer)) return known.end;

  let cursor = from;
  while (cursor < text.length && text[cursor] !== closer) {
    scan.work.steps += 1;
    cursor += isBackslashEscape(text, cursor) ? 2 : 1;
  }
  let end = -1;
  if (cursor < text.length) {
    const after = skipSpacesAndTabs(scan, cursor + 1);
    if (text[after] === ")") end = after + 1;
  }
  scan.titles.set(closer, { from, closer: cursor < text.length ? cursor : -1, end });
  return end;
}

// Steps 3 and 4, read from the `(` after a closed label: optional spaces or tabs, a destination
// (`<...>`, or bare with balanced parentheses), an optional title that spaces or tabs must separate
// from it, then `)`. The limits are the parser's: only a space or tab separates (a no-break space is
// part of the destination), a bare destination holds no space or ASCII control character and at
// most 32 open parentheses, and `<...>` holds no unescaped `<`. Returns the index after the closing
// `)`, or -1 when this is not an inline link.
// Neither destination search needs a memo. A `<...>` search stops at the next `<`, which is where a
// later one would have to start. A bare search that fails runs on only past parentheses that some
// later attempt opened and never closed, and it gives up at the 33rd, so at most 33 failed searches
// pass over any one character.
function inlineLinkEnd(scan: LinkScan, open: number): number {
  const { text } = scan;
  if (text[open] !== "(") return -1;
  let cursor = skipSpacesAndTabs(scan, open + 1);
  if (text[cursor] === "<") {
    cursor += 1;
    while (text[cursor] !== ">") {
      scan.work.steps += 1;
      if (cursor >= text.length || text[cursor] === "<") return -1;
      cursor += isBackslashEscape(text, cursor) ? 2 : 1;
    }
    cursor += 1;
  } else {
    let depth = 0;
    while (cursor < text.length) {
      scan.work.steps += 1;
      const char = text[cursor]!;
      const spaceOrTab = char === " " || char === "\t";
      if (depth === 0 && (char === ")" || spaceOrTab)) break;
      if (spaceOrTab || char < " " || char === "\u007f") return -1;
      if (char === "(") {
        if (depth === 32) return -1;
        depth += 1;
      } else if (char === ")") {
        depth -= 1;
      }
      cursor += isBackslashEscape(text, cursor) ? 2 : 1;
    }
    if (depth !== 0) return -1;
  }

  const destinationEnd = cursor;
  cursor = skipSpacesAndTabs(scan, cursor);
  const quote = text[cursor];
  if (cursor > destinationEnd && (quote === '"' || quote === "'" || quote === "(")) {
    return titledLinkEnd(scan, cursor + 1, quote === "(" ? ")" : quote);
  }
  return text[cursor] === ")" ? cursor + 1 : -1;
}

// Find the inline links of one heading line the way the Markdown parser resolves them, in one pass
// from the left: (1) a code span is skipped whole, (2) a backslash escape is skipped, and each `]`
// then closes the nearest open `[` or `![`, which is a link only when (3) a destination and (4) an
// optional title follow at once. A link closes off every `[` still open around it, because a link
// cannot hold another link; an image does not. `closedBelow` records that without touching the
// openers: every `[` lower in the stack than that index is closed off. This is a text scan, not a
// Markdown parser: reference links, autolinks, raw HTML and image alternative text are not read
// here. The Outline does not depend on it for those: see outlineHeadings below.
// Exported, with its step counter, for the test that bounds its work; reduceHeadingText is its caller.
export function markdownLinkLabels(text: string, work: { steps: number } = { steps: 0 }): MarkdownLinkLabel[] {
  const scan: LinkScan = { text, work, lastBacktickRun: null, titles: new Map() };
  const links: MarkdownLinkLabel[] = [];
  const openers: Array<{ at: number; image: boolean }> = [];
  let closedBelow = 0;
  let cursor = 0;
  while (cursor < text.length) {
    work.steps += 1;
    const char = text[cursor];
    if (char === "`") {
      cursor = skipCodeSpan(scan, cursor);
    } else if (isBackslashEscape(text, cursor)) {
      cursor += 2;
    } else if (char === "!" && text[cursor + 1] === "[") {
      openers.push({ at: cursor + 1, image: true });
      cursor += 2;
    } else if (char === "[") {
      openers.push({ at: cursor, image: false });
      cursor += 1;
    } else if (char === "]") {
      const opener = openers.pop();
      const active = opener !== undefined && (opener.image || openers.length >= closedBelow);
      closedBelow = Math.min(closedBelow, openers.length);
      const end = active ? inlineLinkEnd(scan, cursor + 1) : -1;
      if (!opener || end === -1) {
        cursor += 1;
        continue;
      }
      if (!opener.image) {
        links.push({ start: opener.at, end, label: text.slice(opener.at + 1, cursor) });
        closedBelow = openers.length;
      }
      cursor = end;
    } else {
      cursor += 1;
    }
  }
  return links;
}

function reduceHeadingLinks(text: string): string {
  return text
    // Mirror the rendered wikilink label (explicit |label, else `path › anchor`, else the target) so
    // a heading containing a wikilink slugs to the same id the renderer emits.
    .replace(WIKILINK_RE, (_match, target: string, label?: string) => wikiLinkLabel(target, label))
    // [text](url) -> text.
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
}

// The longest heading line, in UTF-16 code units, whose inline Markdown the text scan reduces. The
// scan is only the Outline's stand-in until the reader has rendered, and it runs synchronously while
// the documents page renders, so its cost per line is capped: a longer line is taken as plain text,
// with no link scan and no link, wikilink or marker reduction. Its outline entry may then differ
// from the rendered heading until the reader reports. Real headings run to a few dozen characters;
// 1,000 leaves room for one that carries several long link destinations.
export const MAX_SCANNED_HEADING_LENGTH = 1000;

// The most heading text, summed over one document, that extractHeadings reduces. The link scan is
// linear, but the older reductions around it (the closing-hash strip, the wikilink and `[text](url)`
// patterns) can cost the square of a line's length, so many lines just under the per-line limit
// would still add up. Past this total the remaining headings are taken as plain text too. 50,000
// characters is about a thousand ordinary headings.
export const MAX_SCANNED_HEADING_TOTAL = 50_000;

// Reduce a raw heading's inline markdown to the VISIBLE text the renderer produces, so a heading's
// extracted slug matches the rendered anchor id (markdown-document.tsx slugifies hastText, which is
// link/wikilink LABELS only — brackets, pipes, and URLs gone). Without this, a heading containing a
// link/wikilink got its raw syntax fed to slugify and the Outline jump target missed the DOM id.
// Inline #tags are intentionally left as `#tag` (slugify drops the `#`), matching the renderer.
// A line longer than MAX_SCANNED_HEADING_LENGTH is returned as written (trimmed): see that constant.
// `work` receives the link scan's step count, for tests that bound the work.
export function reduceHeadingText(raw: string, work?: { steps: number }): string {
  if (raw.length > MAX_SCANNED_HEADING_LENGTH) return raw.trim();
  // A Markdown link owns its label: the remark transforms skip it, so wikilink syntax inside is
  // rendered as written. Copy such labels through and reduce only the text around them.
  let reduced = "";
  let cursor = 0;
  for (const match of markdownLinkLabels(raw, work)) {
    const label = match.label;
    if (label.search(WIKILINK_RE) === -1) continue;
    reduced += reduceHeadingLinks(raw.slice(cursor, match.start)) + label;
    cursor = match.end;
  }
  return (reduced + reduceHeadingLinks(raw.slice(cursor)))
    // Inline-code backticks and emphasis/strikethrough markers: keep the inner text, drop the marks.
    .replace(/`+/g, "")
    .replace(/[*_~]+/g, "")
    .trim();
}

// Walk a markdown body and return its ATX headings (`#`..`######`) in document order. Frontmatter
// is stripped first; `#` inside fenced code blocks (``` or ~~~) is ignored, and so are lines like
// `#tag` that have no space after the hashes. Slugs are de-duplicated GitHub-style by appending
// `-1`, `-2`, ... while skipping any ids already taken by naturally suffixed headings.
// This reads the text, not a parse, so it is an estimate of what the reader will render: it is what
// the Outline shows until the reader has rendered the body (see outlineHeadings).
export function extractHeadings(markdown: string): DocumentHeading[] {
  const { body } = stripFrontmatter(markdown);
  const headings: DocumentHeading[] = [];
  const headingId = createHeadingSlugger();
  let fence: string | null = null; // the fence marker (``` or ~~~) currently open, if any
  let reducedLength = 0; // heading text reduced so far, held to MAX_SCANNED_HEADING_TOTAL

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine;
    const fenceMatch = /^\s*(```+|~~~+)/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!.startsWith("`") ? "`" : "~";
      if (fence === null) {
        fence = marker; // opening fence
      } else if (fence === marker) {
        fence = null; // closing fence of the same kind
      }
      continue;
    }
    if (fence !== null) continue; // inside a fenced code block

    // ATX heading: 1-6 hashes, then REQUIRED whitespace, then the text. The required space is what
    // distinguishes a heading from a `#tag`.
    const heading = /^\s*(#{1,6})\s+(.*)$/.exec(line);
    if (!heading) continue;
    const depth = heading[1]!.length;
    // Strip optional trailing closing hashes (ATX closed form, e.g. `## Title ##`), then reduce
    // inline markdown to the rendered label so the slug matches the renderer's anchor id and the
    // Outline label matches what the reader actually shows.
    // Past either limit the line is taken as written: no closing-hash strip, no reduction.
    const written = heading[2]!;
    const reduce = written.length <= MAX_SCANNED_HEADING_LENGTH && reducedLength + written.length <= MAX_SCANNED_HEADING_TOTAL;
    if (reduce) reducedLength += written.length;
    const text = reduce ? reduceHeadingText(written.replace(/\s+#+\s*$/, "").trim()) : written.trim();
    const slug = headingId(text);
    headings.push({ depth, text, slug });
  }
  return headings;
}

// The headings the reader put on the page for one exact document body, read off the tree it rendered:
// document order, visible text, and the id each heading element carries.
export type RenderedOutline = { content: string; headings: DocumentHeading[] };

// What the Outline pane lists. Once the reader has rendered this exact content its report IS the
// list: text and ids come from the parse that drew the page, so no entry can name an id the page
// lacks, whatever Markdown a heading holds. Until then the text scan stands in; the reader is a
// separate chunk that loads on demand, and before it has rendered there is no heading to jump to.
export function outlineHeadings(content: string, rendered: RenderedOutline | null): DocumentHeading[] {
  return rendered?.content === content ? rendered.headings : extractHeadings(content);
}

// Reading statistics for a document body.
export type DocumentReadingStats = { words: number; characters: number; readingMinutes: number };

// Counting rule: strip frontmatter, then strip fenced code blocks entirely (code is not "reading"),
// then strip markdown/wikilink syntax tokens (link/image brackets, `[[ ]]` and `|` wikilink
// delimiters, emphasis/heading/list/quote markers, inline backticks) so syntax does not inflate the
// word count. Words = whitespace-delimited tokens of the cleaned text. `characters` = length of the
// cleaned body (post strip), so frontmatter and code are excluded there too. readingMinutes uses a
// 225 wpm baseline: Math.ceil(words / 225) with a floor of 1 for any non-empty document, but an
// empty document (0 words) yields 0 minutes.
export function documentReadingStats(markdown: string): DocumentReadingStats {
  const { body } = stripFrontmatter(markdown);
  const noCode = body
    // Fenced code blocks (``` or ~~~), including their contents.
    .replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?^[ \t]*\1[^\n]*$/gm, " ");
  const cleaned = noCode
    // Wikilink delimiters: keep the label/target text, drop the brackets and the `|` separator.
    .replace(/\[\[/g, " ")
    .replace(/\]\]/g, " ")
    .replace(/\|/g, " ")
    // Inline code backticks.
    .replace(/`+/g, " ")
    // Image/link syntax: drop `![`, `[`, `]`, and the `(url)` part of links.
    .replace(/!\[/g, " ")
    .replace(/\]\([^)]*\)/g, " ")
    .replace(/[[\]]/g, " ")
    // Leading block markers: headings, blockquotes, list bullets.
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, " ")
    .replace(/^[ \t]*>+[ \t]?/gm, " ")
    .replace(/^[ \t]*[-*+][ \t]+/gm, " ")
    // Emphasis / strikethrough markers.
    .replace(/[*_~]+/g, " ");
  const characters = cleaned.trim().length;
  const tokens = cleaned.trim().split(/\s+/).filter(Boolean);
  const words = tokens.length;
  const readingMinutes = words === 0 ? 0 : Math.max(1, Math.ceil(words / 225));
  return { words, characters, readingMinutes };
}

// Inline #tag matcher. Grammar: a leading `#`, then one or more of [A-Za-z0-9_/-] (supports nested
// paths like `#project/serai`), and the run MUST contain at least one non-digit so that `#1` /
// `#123` (and bare numeric anchors) are NOT treated as tags. The capture group is the tag body
// without the leading `#`. Global so callers can iterate; reset `lastIndex` before reuse.
export const TAG_RE = /#([A-Za-z0-9_/-]*[A-Za-z_/-][A-Za-z0-9_/-]*)/g;

function tagToHref(tag: string): string {
  return `/documents?tag=${encodeURIComponent(tag)}`;
}

function splitTagText(node: MdNode): MdNode[] {
  const value = node.value!;
  const nodes: MdNode[] = [];
  let last = 0;
  TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TAG_RE.exec(value)) !== null) {
    if (isMarkdownEscape(node, match.index)) continue;
    const tag = match[1] ?? "";
    if (match.index > last) nodes.push(sliceMarkdownText(node, last, match.index));
    nodes.push({ type: "link", url: tagToHref(tag), title: null, children: [{ type: "text", value: `#${tag}` }] });
    last = match.index + match[0].length;
  }
  if (nodes.length === 0) return [node];
  if (last < value.length) nodes.push(sliceMarkdownText(node, last));
  return nodes;
}

function transformTags(root: MdNode): void {
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    // Existing links own their labels; code nodes carry values, not text children.
    if (node.type === "link" || node.type === "linkReference" || !Array.isArray(node.children)) continue;
    const next: MdNode[] = [];
    const descendants: MdNode[] = [];
    for (const child of node.children) {
      if (child.type === "text" && typeof child.value === "string" && child.value.includes("#")) {
        next.push(...splitTagText(child));
      } else {
        descendants.push(child);
        next.push(child);
      }
    }
    node.children = next;
    for (let index = descendants.length - 1; index >= 0; index -= 1) stack.push(descendants[index]!);
  }
}

// remark plugin: rewrite inline #tags in text nodes into internal links to /documents?tag=...,
// without touching code spans/blocks. Mirrors remarkWikiLinks exactly. Place AFTER remark-gfm.
// NOTE: ATX heading markers (`# Title`) live on heading nodes' structure, not in text values, so a
// leading `# ` is never present as text and is never linkified.
export function remarkTags() {
  return (tree: MdNode): void => {
    transformTags(tree);
  };
}

function splitWikiText(node: MdNode): MdNode[] {
  const value = node.value!;
  const nodes: MdNode[] = [];
  let last = 0;
  WIKILINK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WIKILINK_RE.exec(value)) !== null) {
    const end = match.index + match[0].length;
    if ([match.index, match.index + 1, end - 2, end - 1].some((offset) => isMarkdownEscape(node, offset))) continue;
    if (match.index > last) nodes.push(sliceMarkdownText(node, last, match.index));
    const target = (match[1] ?? "").trim();
    const label = wikiLinkLabel(target, match[2]);
    nodes.push({ type: "link", url: wikiTargetToHref(target), title: null, children: [{ type: "text", value: label }] });
    last = match.index + match[0].length;
  }
  if (nodes.length === 0) return [node];
  if (last < value.length) nodes.push(sliceMarkdownText(node, last));
  return nodes;
}

function transformWikiLinks(root: MdNode): void {
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    // Existing links own their labels; code nodes carry values, not text children.
    if (node.type === "link" || node.type === "linkReference" || !Array.isArray(node.children)) continue;
    const next: MdNode[] = [];
    const descendants: MdNode[] = [];
    for (const child of node.children) {
      if (child.type === "text" && typeof child.value === "string" && child.value.includes("[[")) {
        next.push(...splitWikiText(child));
      } else {
        descendants.push(child);
        next.push(child);
      }
    }
    node.children = next;
    for (let index = descendants.length - 1; index >= 0; index -= 1) stack.push(descendants[index]!);
  }
}

// remark plugin: rewrite [[wikilinks]] in text nodes into internal links to /documents?path=...,
// without touching code spans/blocks. Place AFTER remark-gfm in the plugin list.
export function remarkWikiLinks() {
  return (tree: MdNode): void => {
    transformWikiLinks(tree);
  };
}

// Obsidian embed: ![[target]] / ![[target|label]] — same grammar as a wikilink with a leading `!`.
export const EMBED_RE = /!\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g;

// File extensions Obsidian treats as embedded ATTACHMENTS (images/media/PDF) rather than note
// transclusions. Vault sync only ingests **/*.md, so these targets are never stored documents — we
// render them as a clearly-labelled, non-navigable attachment chip rather than a broken doc link.
const ATTACHMENT_EXT_RE = /\.(png|jpe?g|gif|svg|webp|bmp|ico|avif|pdf|mp4|webm|mov|mp3|wav|ogg|m4a|flac)$/i;

export function isAttachmentEmbed(target: string): boolean {
  return ATTACHMENT_EXT_RE.test(splitWikiTarget(target).path);
}

// The flat list of className tokens the embed renderer emits, for the rehype-sanitize allowlist.
export const EMBED_CLASSNAMES: string[] = ["embed", "embed-note", "embed-attachment"];

function splitEmbedText(node: MdNode): MdNode[] {
  const value = node.value!;
  const nodes: MdNode[] = [];
  let last = 0;
  EMBED_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EMBED_RE.exec(value)) !== null) {
    const end = match.index + match[0].length;
    if ([match.index, match.index + 1, match.index + 2, end - 2, end - 1].some((offset) => isMarkdownEscape(node, offset))) continue;
    if (match.index > last) nodes.push(sliceMarkdownText(node, last, match.index));
    const target = (match[1] ?? "").trim();
    const explicit = match[2]?.trim();
    const attachment = isAttachmentEmbed(target);
    const child: MdNode = attachment
      ? { type: "text", value: explicit && explicit.length > 0 ? explicit : splitWikiTarget(target).path }
      : { type: "link", url: wikiTargetToHref(target), title: null, children: [{ type: "text", value: wikiLinkLabel(target, explicit) }] };
    nodes.push({
      type: "embed",
      data: { hName: "span", hProperties: { className: ["embed", attachment ? "embed-attachment" : "embed-note"] } },
      children: [child]
    });
    last = match.index + match[0].length;
  }
  if (nodes.length === 0) return [node];
  if (last < value.length) nodes.push(sliceMarkdownText(node, last));
  return nodes;
}

function transformEmbeds(root: MdNode): void {
  // Frames preserve depth-first, left-to-right traversal and replace each parent's children
  // only after its descendants are complete, without using the JavaScript call stack.
  const stack: { node: MdNode; index: number; next: MdNode[] }[] = [{ node: root, index: 0, next: [] }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    const { node, next } = frame;
    // Embed-like syntax inside an authored link is its label, not a new embedded target.
    if (node.type === "link" || node.type === "linkReference" || !Array.isArray(node.children)) {
      stack.pop();
      continue;
    }
    if (frame.index === node.children.length) {
      node.children = next;
      stack.pop();
      continue;
    }
    const child = node.children[frame.index++]!;
    // Only operate on text nodes (code spans/blocks carry text in `value`, not as type "text").
    if (child.type === "text" && typeof child.value === "string" && child.value.includes("![[")) {
      next.push(...splitEmbedText(child));
    } else {
      next.push(child);
      stack.push({ node: child, index: 0, next: [] });
    }
  }
}

// remark plugin: rewrite Obsidian embeds ![[target]] into an embed node — a navigable link to the
// embedded NOTE (with an embed affordance) or a labelled chip for an ATTACHMENT. MUST run BEFORE
// remarkWikiLinks so the `!` is consumed and the inner [[...]] is not also matched as a plain link.
export function remarkEmbeds() {
  return (tree: MdNode): void => {
    transformEmbeds(tree);
  };
}
