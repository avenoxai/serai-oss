// The Markdown parser removes backslashes before remark transforms run. Keep the parser's actual
// escape provenance, rather than guessing from decoded text or reimplementing source/entity offsets.
type MdNode = { type: string; value?: string; children?: MdNode[] };
type Token = { type: string; start: unknown; end: unknown };
type CompileContext = {
  stack: MdNode[];
  sliceSerialize(token: Token): string;
  config: { exit: { data: (this: CompileContext, token: Token) => void } };
};
type Processor = { data(): unknown };
type Snapshot = { text: string; offsets: number[]; aligned: boolean };
const literalEscapes = new WeakMap<MdNode, number[]>();

function firstOffsetAtOrAfter(offsets: number[], target: number): number {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (offsets[middle]! < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function isMarkdownEscape(node: MdNode, offset: number): boolean {
  const offsets = literalEscapes.get(node) ?? [];
  return offsets[firstOffsetAtOrAfter(offsets, offset)] === offset;
}

// A prior embed/wiki transform may split text before the tag transform sees it. Transfer only the
// offsets in that slice, using binary search so repeated slices do not rescan every escape.
export function sliceMarkdownText(node: MdNode, start: number, end = node.value?.length ?? 0): MdNode {
  const result: MdNode = { type: "text", value: node.value?.slice(start, end) ?? "" };
  const offsets = literalEscapes.get(node) ?? [];
  const sliced: number[] = [];
  for (let index = firstOffsetAtOrAfter(offsets, start); index < offsets.length && offsets[index]! < end; index++) {
    sliced.push(offsets[index]! - start);
  }
  if (sliced.length) literalEscapes.set(result, sliced);
  return result;
}

function nodeText(node: MdNode): string {
  if (typeof node.value === "string") return node.value;
  return (node.children ?? []).map(nodeText).join("");
}

// Register before remark-gfm and the Obsidian transforms. GFM must see the original decoded text:
// splitting earlier would truncate an autolink such as `www&#46;example.com\#fragment`.
export function remarkPreserveLiteralEscapes(this: Processor) {
  const escaped = new WeakMap<MdNode, { offsets: number[]; prefix: string }>();
  const snapshots = new WeakMap<MdNode, Snapshot>();
  const data = this.data() as { fromMarkdownExtensions?: unknown[] };
  const extensions = data.fromMarkdownExtensions ?? (data.fromMarkdownExtensions = []);
  extensions.unshift({
    exit: {
      characterEscapeValue(this: CompileContext, token: Token) {
        const node = this.stack[this.stack.length - 1]!;
        // Only punctuation used by our extension delimiters needs provenance. Delegate normal
        // decoding to the parser, including escaped backslashes and all other punctuation.
        const offset = node.value?.length ?? 0;
        const tracked = "#[]!".includes(this.sliceSerialize(token));
        this.config.exit.data.call(this, token);
        if (tracked) {
          const record = escaped.get(node) ?? { offsets: [], prefix: "" };
          record.offsets.push(offset);
          record.prefix = node.value ?? "";
          escaped.set(node, record);
        }
      }
    },
    // This from-Markdown transform runs before GFM's autolink transform, which may replace a text
    // node with links and new text nodes. Save coordinates in each affected parent's decoded text;
    // GFM preserves that text even when it changes node identities or drops source positions.
    transforms: [(tree: MdNode) => {
      function capture(node: MdNode): void {
        const children = node.children;
        if (!children) return;
        if (children.some((child) => escaped.has(child))) {
          let text = "";
          const offsets: number[] = [];
          let aligned = true;
          for (const child of children) {
            const value = nodeText(child);
            const record = escaped.get(child);
            if (record) {
              // GFM removes one leading space/tab from a task item's first text node when the
              // paragraph closes. Validate the exact recorded prefix before rebasing that trim.
              const shift = value.startsWith(record.prefix) ? 0
                : /^[ \t]/.test(record.prefix) && value.startsWith(record.prefix.slice(1)) ? 1 : -1;
              if (shift < 0) aligned = false;
              else for (const offset of record.offsets) offsets.push(text.length + offset - shift);
            }
            text += value;
          }
          snapshots.set(node, { text, offsets, aligned });
        }
        children.forEach(capture);
      }
      capture(tree);
    }]
  });

  return (tree: MdNode): void => {
    function preserve(node: MdNode): void {
      const children = node.children;
      if (!children) return;
      const snapshot = snapshots.get(node);
      if (snapshot) {
        // Another parser extension could change the text. Never apply stale coordinates then:
        // preserve its text literally instead. mdast-to-hast renders value-only unknown nodes as
        // plain text, so these cannot become links, raw HTML or custom callouts.
        if (!snapshot.aligned || children.map(nodeText).join("") !== snapshot.text) {
          node.children = children.map((child) => child.type === "text"
            ? { type: "escapedLiteral", value: child.value ?? "" }
            : child);
        } else {
          let start = 0;
          let escapeIndex = 0;
          for (const child of children) {
            const value = nodeText(child);
            const end = start + value.length;
            const offsets: number[] = [];
            while (escapeIndex < snapshot.offsets.length && snapshot.offsets[escapeIndex]! < end) {
              const offset = snapshot.offsets[escapeIndex++]! - start;
              if (child.type !== "text") continue; // Existing GFM/Markdown links own their labels.
              offsets.push(offset);
            }
            if (offsets.length) literalEscapes.set(child, offsets);
            start = end;
          }
        }
      }
      node.children!.forEach(preserve);
    }
    preserve(tree);
  };
}
