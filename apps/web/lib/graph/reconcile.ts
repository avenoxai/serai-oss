import type { Node } from "@xyflow/react";

/**
 * Reconcile freshly-computed Logic Graph nodes against the ones React Flow is currently rendering.
 *
 * Two goals:
 *  1. Preserve the user's live drag position over the recomputed lane default — a war-room event
 *     must never snap a dragged node back to its lane slot.
 *  2. Reuse the EXISTING node object reference whenever nothing the user can see changed, so React
 *     Flow's `node === prevNode` identity short-circuit skips re-rendering that node. The previous
 *     code spread a brand-new object (with a fresh `style` literal) for every node on every event,
 *     defeating that skip — turning each of the up-to-250 war-room events into a full O(N) node
 *     re-render. This makes the per-event cost O(changed nodes) instead.
 *
 * Only the live status drives anything visible here: the ` · status` label suffix, the border-left
 * accent, and the focus glow (boxShadow). Everything else in the node/style is static, so those
 * three fields are a complete change signal.
 */
export function reconcileGraphNodes(current: Node[], computed: Node[]): Node[] {
  const byId = new Map(current.map((node) => [node.id, node]));
  return computed.map((next) => {
    const existing = byId.get(next.id);
    if (!existing) return next;
    const unchanged =
      existing.data?.label === next.data?.label &&
      existing.style?.borderLeft === next.style?.borderLeft &&
      existing.style?.boxShadow === next.style?.boxShadow;
    // Reuse preserves React Flow's measured internals AND the user's drag position. On a real
    // change, apply the new visuals but keep the drag position the user set.
    return unchanged ? existing : { ...next, position: existing.position };
  });
}

export type DimEntry = { base: Node; rendered: Node };

/**
 * Apply a hover/adjacency dim opacity to graph nodes while preserving object identity for any node
 * whose (base node, opacity) pair is unchanged since the previous render — so React Flow skips
 * re-rendering it instead of spreading a fresh `style` object for EVERY node on every hover (which
 * is why hovering one node re-rendered the whole graph). `prev` is the previous render's
 * id→{base,rendered} map; store the returned `next` (e.g. in a ref) to feed the following call.
 */
export function applyDimWithReuse(
  baseNodes: Node[],
  opacityOf: (id: string) => number,
  prev: Map<string, DimEntry>
): { rendered: Node[]; next: Map<string, DimEntry> } {
  const next = new Map<string, DimEntry>();
  const rendered = baseNodes.map((base) => {
    const opacity = opacityOf(base.id);
    const before = prev.get(base.id);
    if (before && before.base === base && before.rendered.style?.opacity === opacity) {
      next.set(base.id, before);
      return before.rendered;
    }
    const styled: Node = { ...base, style: { ...base.style, opacity } };
    next.set(base.id, { base, rendered: styled });
    return styled;
  });
  return { rendered, next };
}

/**
 * Merge freshly-laid-out nodes against the ones currently on screen, preserving the user's drag
 * positions (cosmetic, client-only — not persisted in v0). Used where there's no live-status overlay
 * to diff, so a depth/hover re-render no longer snaps dragged nodes back to the server layout.
 */
export function mergeNodePositions(current: Node[], next: Node[]): Node[] {
  const byId = new Map(current.map((node) => [node.id, node]));
  return next.map((node) => {
    const existing = byId.get(node.id);
    return existing ? { ...node, position: existing.position } : node;
  });
}
