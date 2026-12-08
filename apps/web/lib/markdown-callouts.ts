// Pure Obsidian-callout support for the documents reader. Dependency-free of React/DOM so it can be
// unit-tested directly. Mirrors remarkWikiLinks in ./markdown-utils.ts: an mdast walk that skips
// code spans/blocks and rewrites recognised nodes into hast-targeted nodes (data.hName /
// data.hProperties). The plugin emits ONLY className lists (never inline styles or data-* attrs) so
// the rehype-sanitize GitHub schema keeps them — the integrator must add CALLOUT_CLASSNAMES to the
// sanitize allowlist for the classes to survive into the DOM.

// Minimal mdast shape — we avoid a hard dependency on @types/mdast.
type MdNode = {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: Record<string, unknown>;
};

export type CalloutType = {
  // Human-readable default title (used when the author writes no inline title).
  label: string;
  // A lucide-react icon NAME string (the integrator maps this to the actual icon component).
  icon: string;
  // A className-safe tone token. Drives the emitted `callout-<tone>` class.
  tone:
    | "note"
    | "info"
    | "tip"
    | "success"
    | "question"
    | "warning"
    | "failure"
    | "danger"
    | "bug"
    | "example"
    | "quote";
};

// The fixed, canonical tone tokens. Order is stable so CALLOUT_CLASSNAMES is deterministic.
const TONES: CalloutType["tone"][] = [
  "note",
  "info",
  "tip",
  "success",
  "question",
  "warning",
  "failure",
  "danger",
  "bug",
  "example",
  "quote"
];

// Known callout types + synonym aliases, mirroring Obsidian's standard set. Keys are lowercase; the
// matcher lowercases the captured word before lookup. Anything not present falls back to tone "note"
// while keeping the captured word as the title (see resolveCallout).
export const CALLOUT_TYPES: Record<string, CalloutType> = {
  // note (default)
  note: { label: "Note", icon: "Pencil", tone: "note" },
  // abstract / summary family renders as info-toned
  abstract: { label: "Abstract", icon: "ClipboardList", tone: "info" },
  summary: { label: "Summary", icon: "ClipboardList", tone: "info" },
  tldr: { label: "TL;DR", icon: "ClipboardList", tone: "info" },
  // info family
  info: { label: "Info", icon: "Info", tone: "info" },
  todo: { label: "Todo", icon: "CircleCheck", tone: "info" },
  // tip family
  tip: { label: "Tip", icon: "Flame", tone: "tip" },
  hint: { label: "Hint", icon: "Flame", tone: "tip" },
  important: { label: "Important", icon: "Flame", tone: "tip" },
  // success family
  success: { label: "Success", icon: "Check", tone: "success" },
  check: { label: "Check", icon: "Check", tone: "success" },
  done: { label: "Done", icon: "Check", tone: "success" },
  // question family
  question: { label: "Question", icon: "CircleHelp", tone: "question" },
  help: { label: "Help", icon: "CircleHelp", tone: "question" },
  faq: { label: "FAQ", icon: "CircleHelp", tone: "question" },
  // warning family
  warning: { label: "Warning", icon: "TriangleAlert", tone: "warning" },
  caution: { label: "Caution", icon: "TriangleAlert", tone: "warning" },
  attention: { label: "Attention", icon: "TriangleAlert", tone: "warning" },
  // failure family
  failure: { label: "Failure", icon: "X", tone: "failure" },
  fail: { label: "Failure", icon: "X", tone: "failure" },
  missing: { label: "Missing", icon: "X", tone: "failure" },
  // danger family
  danger: { label: "Danger", icon: "Zap", tone: "danger" },
  error: { label: "Error", icon: "Zap", tone: "danger" },
  // bug
  bug: { label: "Bug", icon: "Bug", tone: "bug" },
  issue: { label: "Bug", icon: "Bug", tone: "bug" },
  // example
  example: { label: "Example", icon: "List", tone: "example" },
  // quote
  quote: { label: "Quote", icon: "Quote", tone: "quote" },
  cite: { label: "Quote", icon: "Quote", tone: "quote" }
};

// The flat list of EVERY className the plugin can emit. The integrator copies this verbatim into the
// rehype-sanitize allowlist (attributes.div.className / span / p) so nothing is stripped. Structural
// classes first, then one `callout-<tone>` per tone.
export const CALLOUT_CLASSNAMES: string[] = [
  "callout",
  "callout-title",
  "callout-title-inner",
  "callout-icon",
  "callout-body",
  "callout-foldable",
  "callout-collapsed",
  ...TONES.map((tone) => `callout-${tone}`)
];

// Matches an Obsidian callout marker at the start of a blockquote's first text line:
//   [!type]        — default fold state (not foldable)
//   [!type]+       — foldable, open by default
//   [!type]-       — foldable, collapsed by default
//   [!type] Title  — inline title after the marker
// Group 1: type word, Group 2: fold flag (+/-/empty), Group 3: trailing inline title.
export const CALLOUT_RE = /^\[!(\w+)\]([+-]?)\s*(.*)$/;

export type ResolvedCallout = {
  // The lowercased captured type word (e.g. "warning", "frobnicate").
  word: string;
  // The resolved tone — known type's tone, or "note" for unknown types.
  tone: CalloutType["tone"];
  // The title to render: inline title if present, else the known label, else the captured word.
  title: string;
  // null = not foldable; true = foldable + open; false = foldable + collapsed.
  foldable: boolean | null;
};

// Resolve a captured marker into tone/title/fold metadata. Unknown types fall back to tone "note"
// and use the captured word (never the raw "[!frobnicate]" marker) as the title.
export function resolveCallout(word: string, foldFlag: string, inlineTitle: string): ResolvedCallout {
  const key = word.toLowerCase();
  const known = CALLOUT_TYPES[key];
  const tone = known ? known.tone : "note";
  const trimmedInline = inlineTitle.trim();
  const title = trimmedInline.length > 0 ? trimmedInline : known ? known.label : word;
  const foldable = foldFlag === "+" ? true : foldFlag === "-" ? false : null;
  return { word: key, tone, title, foldable };
}

// Read the marker from the first text node. The rest of the title can span more inline nodes.
// Returns null when the first child is not a paragraph whose first child is a plain text node — this
// is the code-skip invariant: inlineCode/code carry their text in `value` but are NOT type "text",
// so a marker typed inside code never matches here.
function firstTextLine(blockquote: MdNode): { line: string; paragraph: MdNode } | null {
  const paragraph = blockquote.children?.[0];
  if (!paragraph || paragraph.type !== "paragraph") return null;
  const firstChild = paragraph.children?.[0];
  if (!firstChild || firstChild.type !== "text" || typeof firstChild.value !== "string") return null;
  const value = firstChild.value;
  const nl = value.indexOf("\n");
  const line = nl === -1 ? value : value.slice(0, nl);
  return { line, paragraph };
}

// A title ends at the first soft or hard line break, not the end of the marker's text node.
// Split nested formatting too, preserving its wrapper on both sides when it crosses that line.
function splitFirstLine(nodes: MdNode[]): { title: MdNode[]; body: MdNode[]; ended: boolean } {
  type Frame = { nodes: MdNode[]; index: number; title: MdNode[]; owner?: MdNode };
  const frames: Frame[] = [{ nodes, index: 0, title: [] }];
  // Unwind only the ancestor chain crossed by the first line break, retaining
  // formatting wrappers on each side without consuming the JavaScript call stack.
  const finish = (body: MdNode[]): { title: MdNode[]; body: MdNode[]; ended: boolean } => {
    let completed = frames.pop()!;
    let split = { title: completed.title, body, ended: true };
    while (frames.length > 0) {
      const parent = frames.pop()!;
      const wrapper = completed.owner!;
      if (split.title.length) parent.title.push({ ...wrapper, children: split.title });
      split = {
        title: parent.title,
        body: [...(split.body.length ? [{ ...wrapper, children: split.body }] : []), ...parent.nodes.slice(parent.index)],
        ended: true
      };
      completed = parent;
    }
    return split;
  };
  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!;
    if (frame.index >= frame.nodes.length) {
      frames.pop();
      if (frames.length === 0) return { title: frame.title, body: [], ended: false };
      frames[frames.length - 1]!.title.push(frame.owner!);
      continue;
    }
    const node = frame.nodes[frame.index++]!;
    if (node.type === "break") return finish(frame.nodes.slice(frame.index));
    if (node.type === "text" && typeof node.value === "string") {
      const newline = /\r?\n|\r/.exec(node.value);
      if (newline) {
        const before = node.value.slice(0, newline.index);
        const after = node.value.slice(newline.index + newline[0].length);
        if (before) frame.title.push({ ...node, value: before });
        return finish([...(after ? [{ ...node, value: after }] : []), ...frame.nodes.slice(frame.index)]);
      }
    }
    if (node.children) frames.push({ nodes: node.children, index: 0, title: [], owner: node });
    else frame.title.push(node);
  }
  return { title: [], body: [], ended: false };
}

// Rewrite a single blockquote into a callout div in place. Returns true when it transformed the node
// (i.e. the marker matched), false when the blockquote was left untouched.
function transformBlockquote(blockquote: MdNode): boolean {
  const first = firstTextLine(blockquote);
  if (!first) return false;
  const match = CALLOUT_RE.exec(first.line);
  if (!match) return false;

  const resolved = resolveCallout(match[1] ?? "", match[2] ?? "", match[3] ?? "");

  const paragraphChildren = first.paragraph.children!;
  const marker = paragraphChildren[0]!;
  const markerLength = first.line.length - (match[3]?.length ?? 0);
  const split = splitFirstLine([
    { ...marker, value: marker.value!.slice(markerLength) },
    ...paragraphChildren.slice(1)
  ]);
  // Keep the established trimming for plain titles without deleting spaces between inline nodes.
  const titleChildren = split.title;
  for (const edge of ["start", "end"] as const) {
    const index = edge === "start" ? 0 : titleChildren.length - 1;
    const node = titleChildren[index];
    if (node?.type !== "text") continue;
    const value = edge === "start" ? node.value?.trimStart() : node.value?.trimEnd();
    if (value) titleChildren[index] = { ...node, value };
    else titleChildren.splice(index, 1);
  }

  // Keep the rest of the first paragraph and subsequent blocks in the body.
  const bodyChildren: MdNode[] = [];
  if (split.body.length > 0) {
    bodyChildren.push({ type: "paragraph", children: split.body });
  }
  bodyChildren.push(...(blockquote.children ?? []).slice(1));

  const className = ["callout", `callout-${resolved.tone}`];
  if (resolved.foldable !== null) className.push("callout-foldable");
  // `[!type]-` is foldable AND collapsed by default; the renderer reads this surviving class to emit
  // a <details> with no `open` attribute (fold state cannot ride along as data-* under the GH schema).
  if (resolved.foldable === false) className.push("callout-collapsed");

  const titleNode: MdNode = {
    type: "calloutTitle",
    data: {
      hName: "div",
      hProperties: { className: ["callout-title"] }
    },
    children: [
      {
        type: "calloutIcon",
        data: { hName: "span", hProperties: { className: ["callout-icon"] } },
        children: []
      },
      {
        type: "calloutTitleInner",
        data: { hName: "span", hProperties: { className: ["callout-title-inner"] } },
        children: titleChildren.length ? titleChildren : [{ type: "text", value: resolved.title }]
      }
    ]
  };

  const bodyNode: MdNode = {
    type: "calloutBody",
    data: { hName: "div", hProperties: { className: ["callout-body"] } },
    children: bodyChildren
  };

  // Mutate the blockquote into the container div, carrying tone + fold metadata on hProperties as
  // className-only data (the GitHub sanitize schema strips data-*, so fold state lives in classes).
  blockquote.type = "callout";
  blockquote.data = {
    hName: "div",
    hProperties: {
      className,
      // Captured for the integrator's renderer (lucide icon name + fold default). These ride along on
      // node.data but are NOT emitted as DOM attributes — they are mdast-level metadata only.
      calloutTone: resolved.tone,
      calloutIcon: CALLOUT_TYPES[resolved.word]?.icon ?? CALLOUT_TYPES.note!.icon,
      calloutFoldable: resolved.foldable !== null,
      calloutOpen: resolved.foldable === null ? true : resolved.foldable
    }
  };
  blockquote.children = [titleNode, bodyNode];
  return true;
}

// Walk in document order without recursion. A transformed callout owns its body;
// untouched blockquotes are still traversed so nested callouts can convert.
function walk(root: MdNode): void {
  const stack = Array.isArray(root.children) ? [...root.children].reverse() : [];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "blockquote" && transformBlockquote(node)) continue;
    if (!Array.isArray(node.children)) continue;
    for (let index = node.children.length - 1; index >= 0; index -= 1) stack.push(node.children[index]!);
  }
}

// remark plugin: rewrite Obsidian `> [!type]` callout blockquotes into callout container divs,
// without touching code spans/blocks (markers inside inlineCode/code never match — they aren't text
// nodes). Plain blockquotes with no marker are left untouched. Place AFTER remark-gfm.
export function remarkCallouts() {
  return (tree: MdNode): void => {
    walk(tree);
  };
}
