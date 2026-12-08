"use client";

import { Children, createContext, memo, useContext, useEffect, useRef, type ReactElement } from "react";
import Link from "next/link";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import {
  Bug,
  Check,
  CircleHelp,
  CornerDownRight,
  Flame,
  Info,
  List,
  Paperclip,
  Pencil,
  Quote,
  TriangleAlert,
  X,
  Zap,
  type LucideIcon
} from "lucide-react";
import {
  EMBED_CLASSNAMES,
  createHeadingSlugger,
  normalizeWikiPath,
  remarkEmbeds,
  remarkTags,
  remarkWikiLinks,
  safeMarkdownUrl,
  stripFrontmatter,
  type DocumentHeading,
  type RenderedOutline
} from "@/lib/markdown-utils";
import { CALLOUT_CLASSNAMES, type CalloutType } from "@/lib/markdown-callouts";
import { remarkPreserveLiteralEscapes } from "@/lib/markdown-literal-escapes";
import { LinkHoverCard } from "@/components/ui-bits/link-hover-card";

// Renders agent-authored markdown safely. rehype-sanitize (GitHub schema, EXTENDED only with a fixed
// callout className allowlist) strips scripts, event handlers, and javascript: URLs — mandatory since
// document bodies are written by agents. GFM adds tables/task-lists; remarkWikiLinks rewrites
// [[links]] and remarkTags rewrites #tags into internal /documents links; remarkCallouts rewrites
// Obsidian `> [!type]` blockquotes into callout containers. YAML frontmatter is stripped before
// rendering so it does not show as a stray table/heading (the Properties card surfaces it instead).
import { remarkCallouts } from "@/lib/markdown-callouts";

// One lucide icon per callout TONE. The mdast-level calloutIcon hint is stripped by sanitize (it is
// not an allowlisted attribute), so the rendered tone is recovered from the surviving `callout-<tone>`
// className and mapped here — keeping zero injection surface (the icon is chosen from a fixed table).
const TONE_ICON: Record<CalloutType["tone"], LucideIcon> = {
  note: Pencil,
  info: Info,
  tip: Flame,
  success: Check,
  question: CircleHelp,
  warning: TriangleAlert,
  failure: X,
  danger: Zap,
  bug: Bug,
  example: List,
  quote: Quote
};
const TONES = Object.keys(TONE_ICON) as Array<CalloutType["tone"]>;

// The current callout's tone, provided by the callout container so the (context-free) callout-icon
// span can render the matching icon without re-deriving it from a parent it cannot see.
const CalloutToneContext = createContext<CalloutType["tone"]>("note");

// Additive sanitize schema: spread the GitHub default and permit ONLY our fixed callout class tokens
// on div/span (hast-util-sanitize restricts className to the listed tokens via ['className', ...tokens]).
// No new tags, no style, no data-* — so the agent body cannot smuggle anything past the GitHub schema.
const calloutSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    div: [...(defaultSchema.attributes?.div ?? []), ["className", ...CALLOUT_CLASSNAMES, ...EMBED_CLASSNAMES]],
    span: [...(defaultSchema.attributes?.span ?? []), ["className", ...CALLOUT_CLASSNAMES, ...EMBED_CLASSNAMES]]
  }
};

// Minimal hast shape for finding headings and reading their text.
type HastNode = { type?: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HastNode[] };

// Collect the visible text of a (sanitized) hast node — used to derive a heading's anchor id.
function hastText(node: HastNode | undefined): string {
  if (!node) return "";
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(hastText).join("");
}

// Normalize react-markdown's className prop (string or string[]) into a token list.
function toClassList(className: unknown): string[] {
  if (Array.isArray(className)) return className.map(String);
  if (typeof className === "string") return className.split(/\s+/).filter(Boolean);
  return [];
}

const FOOTNOTE_LABEL_ID = `${defaultSchema.clobberPrefix}footnote-label`;

// The generated GFM footer label is an accessibility target, not a document-outline heading.
function isFootnoteLabel(tagName: string | undefined, id: unknown, className: unknown): boolean {
  const isLabelId = typeof id === "string" && (id === FOOTNOTE_LABEL_ID ||
    (id.startsWith(`${FOOTNOTE_LABEL_ID}-`) && /^[1-9]\d*$/.test(id.slice(FOOTNOTE_LABEL_ID.length + 1))));
  return tagName === "h2" && isLabelId && toClassList(className).includes("sr-only");
}

function visitHast(node: HastNode, visit: (node: HastNode) => void): void {
  visit(node);
  node.children?.forEach((child) => visitHast(child, visit));
}

// Keep headings and authored fragments unchanged. Only generated footnote targets may move when
// their sanitized id is already taken (by a heading, or by [^x] twice and a literal [^x-2]). Return
// links are paired through their definition, never through the ambiguous original reference id.
function resolveFootnoteIds(tree: HastNode): void {
  const nodes: HastNode[] = [];
  const referencesByDefinition = new Map<string, HastNode[]>();
  visitHast(tree, (node) => {
    if (node.type !== "element") return;
    nodes.push(node);
    const props = node.properties;
    if (node.tagName !== "a" || !props || typeof props.href !== "string" || !props.href.startsWith("#")) return;
    if (props.dataFootnoteRef == null && props.dataFootnoteBackref == null) return;
    // The sanitizer prefixes ids, but not hrefs. Align generated fragments once here, where their
    // final targets are allocated, rather than in the anchor renderer.
    const href = `#${defaultSchema.clobberPrefix}${props.href.slice(1)}`;
    props.href = href;
    if (props.dataFootnoteRef != null) {
      const target = href.slice(1);
      const references = referencesByDefinition.get(target) ?? [];
      references.push(node);
      referencesByDefinition.set(target, references);
    }
  });
  if (referencesByDefinition.size === 0) return;

  const definitions = new Map<string, HastNode>();
  const targets = new Set<HastNode>([...referencesByDefinition.values()].flat());
  let label: HastNode | undefined;
  for (const node of nodes) {
    const id = node.properties?.id;
    if (typeof id !== "string") continue;
    if (node.tagName === "li" && referencesByDefinition.has(id)) {
      definitions.set(id, node);
      targets.add(node);
    } else if (isFootnoteLabel(node.tagName, id, node.properties?.className)) {
      label = node;
      targets.add(node);
    }
  }

  // Reserve natural ids too: repairing one collision must not steal a later target's ordinary id.
  const reserved = new Set<string>();
  const used = new Set<string>();
  for (const node of nodes) {
    const id = node.properties?.id;
    if (typeof id !== "string") continue;
    reserved.add(id);
    if (!targets.has(node)) used.add(id);
  }
  for (const node of nodes) {
    if (!targets.has(node)) continue;
    const props = node.properties!;
    const base = props.id;
    if (typeof base !== "string") continue;
    let id = base;
    let suffix = 0;
    if (used.has(id)) {
      do { id = `${base}-${++suffix}`; } while (used.has(id) || reserved.has(id));
    }
    props.id = id;
    used.add(id);
  }

  for (const [originalId, definition] of definitions) {
    const references = referencesByDefinition.get(originalId)!;
    for (const reference of references) {
      const props = reference.properties!;
      props.href = `#${definition.properties!.id}`;
      if (label) props.ariaDescribedBy = [label.properties!.id];
    }
    let index = 0;
    visitHast(definition, (node) => {
      if (node.tagName !== "a" || node.properties?.dataFootnoteBackref == null) return;
      const reference = references[index++];
      if (reference) node.properties.href = `#${reference.properties!.id}`;
    });
  }
}

// rehype plugin, placed AFTER the sanitizer. One walk in document
// order gives every heading its anchor id (its visible text slugified, de-duplicated by an allocator
// that lives for this one parse) and hands the same list to `report`. The page's ids and the outline
// are therefore one list and cannot disagree, whatever Markdown a heading holds. A heading whose
// text leaves no id is not reported: an outline entry needs something to jump to.
function rehypeHeadingIds(report?: (headings: DocumentHeading[]) => void) {
  return () =>
    (tree: HastNode): void => {
      const headingId = createHeadingSlugger();
      const headings: DocumentHeading[] = [];
      const visit = (node: HastNode): void => {
        const depth = node.type === "element" ? /^h([1-6])$/.exec(node.tagName ?? "")?.[1] : undefined;
        if (!depth) {
          node.children?.forEach(visit);
          return;
        }
        if (isFootnoteLabel(node.tagName, node.properties?.id, node.properties?.className)) return;
        const text = hastText(node);
        const slug = headingId(text);
        node.properties = { ...node.properties, id: slug };
        const label = text.replace(/\s+/g, " ").trim();
        if (slug && label) headings.push({ depth: Number(depth), text: label, slug });
      };
      visit(tree);
      resolveFootnoteIds(tree);
      report?.(headings);
    };
}

// Headings arrive carrying the id rehypeHeadingIds gave them; the renderer adds none of its own.
const heading = (Tag: "h1" | "h2" | "h3" | "h4" | "h5" | "h6") =>
  function HeadingRenderer({ id, className, children }: { id?: string; className?: string; children?: React.ReactNode }) {
    return (
      <Tag id={id} className={isFootnoteLabel(Tag, id, className) ? "sr-only" : undefined}>
        {children}
      </Tag>
    );
  };
const HEADING_RENDERERS = { h1: heading("h1"), h2: heading("h2"), h3: heading("h3"), h4: heading("h4"), h5: heading("h5"), h6: heading("h6") };

type MarkdownArticleProps = {
  content: string;
  scopeParams?: string;
  unresolvedPaths?: ReadonlySet<string>;
};

// scopeParams (a pre-built `workspaceId=…&projectId=…` querystring) enables the link hover-preview on
// internal [[wikilink]] anchors. Omitted in the editor preview (no scope) — links stay plain there.
// unresolvedPaths is the viewer's audience-gated set of dangling wikilink targets (normalized keys);
// links whose target is in it render with a distinct dangling treatment. It carries no new existence
// info — it is the same per-viewer set the UnresolvedLinks sidebar card already shows.
// onHeadings is called while the body is parsed, with the headings exactly as they render (text, depth
// and the id each element carries). It runs during render, so it is not a place to set state.
export function MarkdownArticle({
  content,
  scopeParams,
  unresolvedPaths,
  onHeadings
}: MarkdownArticleProps & { onHeadings?: (headings: DocumentHeading[]) => void }) {
  const { body } = stripFrontmatter(content);

  return (
    <article className="prose prose-sm max-w-none dark:prose-invert prose-headings:scroll-mt-20 prose-pre:bg-muted prose-pre:text-foreground prose-code:before:content-none prose-code:after:content-none">
      <ReactMarkdown
        remarkPlugins={[remarkPreserveLiteralEscapes, remarkGfm, remarkEmbeds, remarkWikiLinks, remarkTags, remarkCallouts]}
        // Sanitization owns the footnote ID prefix. Applying it here as well would double-prefix
        // IDs without updating hrefs. The post-sanitize id pass aligns generated footnote fragments.
        remarkRehypeOptions={{ clobberPrefix: "" }}
        rehypePlugins={[[rehypeSanitize, calloutSchema], rehypeHeadingIds(onHeadings)]}
        // Defense-in-depth on top of rehype-sanitize: only internal (/…), http(s), and schemeless
        // relative links survive. mailto:/data:/tel:/other schemes are dropped so agent-authored
        // content can't surface surprising external handlers.
        urlTransform={safeMarkdownUrl}
        components={{
          ...HEADING_RENDERERS,
          a({ node, href, id, children, "aria-describedby": ariaDescribedBy, "aria-label": ariaLabel }) {
            const url = typeof href === "string" ? href : "";
            if (url.startsWith("/")) {
              // Drop any heading #fragment before reading the query so the preview/resolution keys on
              // the base path (a [[doc#heading]] href is `/documents?path=doc#heading-slug`).
              let previewPath: string | null = null;
              if (url.startsWith("/documents?path=")) {
                const noHash = url.includes("#") ? url.slice(0, url.indexOf("#")) : url;
                previewPath = new URLSearchParams(noHash.slice(noHash.indexOf("?") + 1)).get("path");
              }
              const unresolved = previewPath != null && unresolvedPaths?.has(normalizeWikiPath(previewPath)) === true;
              const link = (
                <Link
                  href={url}
                  className={
                    unresolved
                      ? "font-medium text-muted-foreground underline decoration-dashed underline-offset-2"
                      : "font-medium text-primary underline underline-offset-2"
                  }
                  title={unresolved ? "Unresolved link — no matching document" : undefined}
                >
                  {children}
                </Link>
              );
              // A resolved wikilink gets a gated hover-preview when a scope is set. Skip it for a
              // dangling link (the preview would render nothing anyway).
              if (!unresolved && scopeParams && previewPath) {
                return (
                  <LinkHoverCard path={previewPath} scopeParams={scopeParams}>
                    {link}
                  </LinkHoverCard>
                );
              }
              return link;
            }
            if (url.startsWith("#")) {
              const isFootnoteRef = node?.properties.dataFootnoteRef != null;
              const isFootnoteBackref = node?.properties.dataFootnoteBackref != null;
              const isFootnote = isFootnoteRef || isFootnoteBackref;
              return (
                <a
                  href={url}
                  id={isFootnote ? id : undefined}
                  data-footnote-ref={isFootnoteRef ? true : undefined}
                  data-footnote-backref={isFootnoteBackref ? "" : undefined}
                  aria-describedby={isFootnote ? ariaDescribedBy : undefined}
                  aria-label={isFootnote ? ariaLabel : undefined}
                  className="font-medium text-primary underline underline-offset-2"
                >
                  {children}
                </a>
              );
            }
            return (
              <a href={url} target="_blank" rel="noopener noreferrer" className="font-medium text-primary underline underline-offset-2">
                {children}
              </a>
            );
          },
          // Callout container: recovered from the surviving className. Wraps the (already-rendered)
          // title + body subtree and seeds the tone context so the icon span can render its glyph.
          div({ node, className, children, ...props }) {
            const classes = toClassList(className);
            if (classes.includes("callout")) {
              const tone = TONES.find((candidate) => classes.includes(`callout-${candidate}`)) ?? "note";
              // Foldable callout ([!type]+/-): render native <details>/<summary> so it folds with no
              // JS and serializes statically. The first child is the title (-> summary), the rest is
              // the body. `open` defaults true unless the parser flagged a default-collapsed callout.
              if (classes.includes("callout-foldable")) {
                const [title, ...body] = Children.toArray(children);
                return (
                  <CalloutToneContext.Provider value={tone}>
                    <details className={["callout", `callout-${tone}`, "callout-foldable"].join(" ")} open={!classes.includes("callout-collapsed")}>
                      <summary className="callout-summary">{title}</summary>
                      {body}
                    </details>
                  </CalloutToneContext.Provider>
                );
              }
              return (
                <CalloutToneContext.Provider value={tone}>
                  <div className={["callout", `callout-${tone}`].join(" ")}>{children}</div>
                </CalloutToneContext.Provider>
              );
            }
            // Non-callout divs keep only their sanitized className (never spread arbitrary props that
            // sanitize already vetted away — but className is safe and may matter for GFM structures).
            return <div className={typeof className === "string" ? className : undefined}>{children}</div>;
          },
          // Callout title parts and body are plain divs; the icon span renders the tone glyph.
          span({ node, className, children, ...props }) {
            const classes = toClassList(className);
            if (classes.includes("callout-icon")) {
              return <CalloutIcon />;
            }
            // Obsidian embed (![[...]]): a navigable note link or a labelled attachment chip, rendered
            // as a dashed inline container so it reads as embedded content — never a stray "!" + link.
            if (classes.includes("embed")) {
              const attachment = classes.includes("embed-attachment");
              const EmbedGlyph = attachment ? Paperclip : CornerDownRight;
              const kindClass = attachment ? "embed embed-attachment" : "embed embed-note";
              return (
                <span className={`${kindClass} mx-0.5 inline-flex max-w-full items-baseline gap-1 rounded border border-dashed border-border bg-muted/40 px-1.5 py-0.5 align-baseline text-[0.95em] text-muted-foreground`}>
                  <EmbedGlyph className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  {children}
                </span>
              );
            }
            return <span className={typeof className === "string" ? className : undefined}>{children}</span>;
          }
        }}
      >
        {body}
      </ReactMarkdown>
    </article>
  );
}

// Memoized so unrelated parent re-renders (the documents browser's search/pin/hover state) don't
// re-run the whole remark/rehype pipeline; props (content/scopeParams strings, the memoized
// unresolvedPaths Set, a stable onOutline) are stable, so the shallow compare skips the re-parse.
// onOutline receives the headings of the body this component has put on the page.
export const MarkdownDocument = memo(function MarkdownDocument({
  content,
  scopeParams,
  unresolvedPaths,
  onOutline
}: MarkdownArticleProps & { onOutline?: (outline: RenderedOutline) => void }) {
  // The body is parsed while <MarkdownArticle> renders. What that parse reported is handed on only
  // after React has committed the render, when the headings it names are in the document.
  const parsed = useRef<RenderedOutline | null>(null);
  useEffect(() => {
    if (onOutline && parsed.current) onOutline(parsed.current);
  }, [content, onOutline]);

  return (
    <MarkdownArticle
      content={content}
      scopeParams={scopeParams}
      unresolvedPaths={unresolvedPaths}
      onHeadings={(headings) => {
        parsed.current = { content, headings };
      }}
    />
  );
});

function CalloutIcon(): ReactElement {
  const tone = useContext(CalloutToneContext);
  const Icon = TONE_ICON[tone] ?? Pencil;
  return (
    <span className="callout-icon" aria-hidden>
      <Icon className="h-4 w-4" />
    </span>
  );
}
