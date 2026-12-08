// Wire geometry and styling for the architecture map canvas. The page measures every card once
// per layout pass and hands the rectangles here; this module returns one SVG path per edge in a
// single pass. Pure — no DOM, so it is unit-tested directly.
//
// Wires leave and enter cards on their facing sides. When several wires share a side, their
// anchors fan out along it (sorted by where the far end sits) instead of piling onto one point.
// Cards stacked in the same column are joined by a loop that bulges out of the column's outer
// side, so the wire stays visible instead of hiding behind neighbouring cards.

import type { EdgeRef } from "./graph";
import type { ArchEdgeKind } from "./types";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type Side = "left" | "right";

export const EDGE_KINDS: readonly ArchEdgeKind[] = ["governed-write", "read", "event", "external"];

export interface EdgeKindStyle {
  color: string;
  /** SVG stroke-dasharray. Every kind differs here too, so color is never the only signal. */
  dasharray: string;
  linecap: "round" | "butt";
}

export const EDGE_KIND_STYLE: Record<ArchEdgeKind, EdgeKindStyle> = {
  "governed-write": { color: "#D6852F", dasharray: "none", linecap: "round" },
  read: { color: "#86A9CC", dasharray: "7 5", linecap: "butt" },
  event: { color: "#93C49E", dasharray: "0.5 5", linecap: "round" },
  external: { color: "#C997CC", dasharray: "12 4 2 4", linecap: "round" }
};

export interface WirePath {
  index: number;
  from: string;
  to: string;
  kind: ArchEdgeKind;
  d: string;
}

const EPSILON = 1;

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

function centerY(rect: Rect): number {
  return rect.y + rect.h / 2;
}

/** Which sides a wire from `a` to `b` uses. `loopSide` applies only when the cards overlap horizontally. */
export function wireSides(a: Rect, b: Rect, loopSide: Side = "right"): { fromSide: Side; toSide: Side } {
  if (b.x >= a.x + a.w - EPSILON) return { fromSide: "right", toSide: "left" };
  if (a.x >= b.x + b.w - EPSILON) return { fromSide: "left", toSide: "right" };
  return { fromSide: loopSide, toSide: loopSide };
}

function sideX(rect: Rect, side: Side): number {
  return side === "right" ? rect.x + rect.w : rect.x;
}

/** Cubic path between two anchor points leaving/entering on the given sides. */
export function curveBetween(
  start: { x: number; y: number; side: Side },
  end: { x: number; y: number; side: Side }
): string {
  const { x: sx, y: sy } = start;
  const { x: ex, y: ey } = end;
  let c1x: number;
  let c2x: number;
  if (start.side === end.side) {
    // Same-column loop: bulge out of the shared side, deeper for longer vertical spans.
    const bulge = Math.min(Math.max(28 + Math.abs(ey - sy) * 0.12, 28), 84);
    const edge = start.side === "right" ? Math.max(sx, ex) + bulge : Math.min(sx, ex) - bulge;
    c1x = edge;
    c2x = edge;
  } else {
    const dx = Math.max(24, Math.abs(ex - sx) * 0.5);
    c1x = start.side === "right" ? sx + dx : sx - dx;
    c2x = end.side === "left" ? ex - dx : ex + dx;
  }
  return `M${round(sx)} ${round(sy)} C${round(c1x)} ${round(sy)} ${round(c2x)} ${round(ey)} ${round(ex)} ${round(ey)}`;
}

/** A single wire between two cards using their side midpoints — for flow overlays and ghost hops. */
export function connectorPath(a: Rect, b: Rect, loopSide: Side = "right"): string {
  const { fromSide, toSide } = wireSides(a, b, loopSide);
  return curveBetween(
    { x: sideX(a, fromSide), y: centerY(a), side: fromSide },
    { x: sideX(b, toSide), y: centerY(b), side: toSide }
  );
}

interface Attachment {
  edgeIndex: number;
  end: "from" | "to";
  otherY: number;
}

/**
 * Lay out every wire in one pass. Edges whose endpoints have no measured rectangle (a hidden or
 * not-yet-rendered card) are skipped. `loopSides` says which side a card's same-column loops use.
 */
export function layoutWires(
  rects: ReadonlyMap<string, Rect>,
  edges: readonly EdgeRef[],
  loopSides: ReadonlyMap<string, Side> = new Map()
): WirePath[] {
  type Planned = { ref: EdgeRef; a: Rect; b: Rect; fromSide: Side; toSide: Side };
  const planned: Planned[] = [];
  const attachments = new Map<string, Attachment[]>();
  const attach = (key: string, attachment: Attachment) => {
    const list = attachments.get(key);
    if (list) list.push(attachment);
    else attachments.set(key, [attachment]);
  };

  for (const ref of edges) {
    const a = rects.get(ref.edge.from);
    const b = rects.get(ref.edge.to);
    if (!a || !b || ref.edge.from === ref.edge.to) continue;
    const { fromSide, toSide } = wireSides(a, b, loopSides.get(ref.edge.from) ?? "right");
    planned.push({ ref, a, b, fromSide, toSide });
    attach(`${ref.edge.from}:${fromSide}`, { edgeIndex: ref.index, end: "from", otherY: centerY(b) });
    attach(`${ref.edge.to}:${toSide}`, { edgeIndex: ref.index, end: "to", otherY: centerY(a) });
  }

  // Fan anchors out along each card side, ordered by where the far end sits, so wires leave a
  // card without crossing each other right at the edge.
  const anchorY = new Map<string, number>();
  for (const [key, list] of attachments) {
    const nodeId = key.slice(0, key.lastIndexOf(":"));
    const rect = rects.get(nodeId);
    if (!rect) continue;
    list.sort((p, q) => p.otherY - q.otherY || p.edgeIndex - q.edgeIndex || (p.end === q.end ? 0 : p.end === "from" ? -1 : 1));
    const inset = Math.min(8, rect.h / 4);
    const span = rect.h - inset * 2;
    list.forEach((attachment, position) => {
      anchorY.set(`${attachment.edgeIndex}:${attachment.end}`, rect.y + inset + (span * (position + 1)) / (list.length + 1));
    });
  }

  return planned.map(({ ref, a, b, fromSide, toSide }) => ({
    index: ref.index,
    from: ref.edge.from,
    to: ref.edge.to,
    kind: ref.edge.kind,
    d: curveBetween(
      { x: sideX(a, fromSide), y: anchorY.get(`${ref.index}:from`) ?? centerY(a), side: fromSide },
      { x: sideX(b, toSide), y: anchorY.get(`${ref.index}:to`) ?? centerY(b), side: toSide }
    )
  }));
}

/**
 * Pick the loop side for every card: cards in the left half of a multi-column group loop left,
 * cards in the right half loop right, and single-column groups use their `fallback` side.
 */
export function computeLoopSides(
  groups: ReadonlyArray<{ ids: readonly string[]; fallback: Side }>,
  rects: ReadonlyMap<string, Rect>
): Map<string, Side> {
  const sides = new Map<string, Side>();
  for (const group of groups) {
    const measured = group.ids.flatMap((id) => {
      const rect = rects.get(id);
      return rect ? [{ id, rect }] : [];
    });
    if (measured.length === 0) continue;
    const minX = Math.min(...measured.map(({ rect }) => rect.x));
    const maxX = Math.max(...measured.map(({ rect }) => rect.x + rect.w));
    const mid = (minX + maxX) / 2;
    for (const { id, rect } of measured) {
      const center = rect.x + rect.w / 2;
      sides.set(id, center < mid - EPSILON ? "left" : center > mid + EPSILON ? "right" : group.fallback);
    }
  }
  return sides;
}
