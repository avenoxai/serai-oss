import type { Node } from "@xyflow/react";
import { describe, expect, it } from "vitest";
import {
  applyDimWithReuse,
  mergeNodePositions,
  reconcileGraphNodes,
  type DimEntry
} from "../lib/graph/reconcile";

// Build a node the way buildFlowNodes does — label carries the ` · status` suffix, the border-left
// accent + boxShadow carry the live status color/glow.
function node(
  id: string,
  label: string,
  accent: string,
  position: { x: number; y: number } = { x: 0, y: 0 },
  glow?: string
): Node {
  return {
    id,
    position,
    data: { label },
    style: { borderLeft: `4px solid ${accent}`, boxShadow: glow }
  } as Node;
}

describe("reconcileGraphNodes", () => {
  it("preserves object identity for every unchanged node (React Flow skips them)", () => {
    const a = node("a", "Agent A", "#111");
    const b = node("b", "Agent B", "#222");
    const result = reconcileGraphNodes([a, b], [node("a", "Agent A", "#111"), node("b", "Agent B", "#222")]);
    expect(result[0]).toBe(a);
    expect(result[1]).toBe(b);
  });

  it("emits a new object ONLY for the node whose live status changed", () => {
    const a = node("a", "Agent A", "#111");
    const b = node("b", "Agent B · idle", "#222");
    // One war-room event flips b → running: label suffix + accent + glow change; a is untouched.
    const result = reconcileGraphNodes(
      [a, b],
      [node("a", "Agent A", "#111"), node("b", "Agent B · running", "#0f0", { x: 0, y: 0 }, "0 0 0 2px #0f03")]
    );
    expect(result[0]).toBe(a); // unchanged → reused reference
    expect(result[1]).not.toBe(b); // changed → fresh object
    expect((result[1]!.data as { label: string }).label).toBe("Agent B · running");
  });

  it("preserves the user's drag position over the recomputed lane default on a change", () => {
    const dragged = node("a", "Agent A · idle", "#111", { x: 540, y: 320 });
    const result = reconcileGraphNodes([dragged], [node("a", "Agent A · running", "#0f0", { x: 0, y: 0 })]);
    expect(result[0]).not.toBe(dragged); // visuals changed
    expect(result[0]!.position).toEqual({ x: 540, y: 320 }); // but the drag position is kept
  });

  it("reuses identity (keeping the drag position) when only the recomputed position differs", () => {
    const dragged = node("a", "Agent A", "#111", { x: 540, y: 320 });
    // Same visuals, different lane-default position — the drag must win and identity is reused.
    const result = reconcileGraphNodes([dragged], [node("a", "Agent A", "#111", { x: 0, y: 0 })]);
    expect(result[0]).toBe(dragged);
    expect(result[0]!.position).toEqual({ x: 540, y: 320 });
  });

  it("keeps a brand-new node as its freshly-computed object", () => {
    const a = node("a", "Agent A", "#111");
    const fresh = node("c", "Agent C", "#333");
    const result = reconcileGraphNodes([a], [node("a", "Agent A", "#111"), fresh]);
    expect(result[0]).toBe(a);
    expect(result[1]).toBe(fresh);
  });
});

describe("applyDimWithReuse", () => {
  const dim = 0.22;
  // base nodes are stable across hover (only the active set changes).
  const a = node("a", "A", "#111", { x: 0, y: 0 });
  const b = node("b", "B", "#222", { x: 10, y: 0 });
  const base = [a, b];

  it("dims inactive nodes and keeps active ones at full opacity", () => {
    const { rendered } = applyDimWithReuse(base, (id) => (id === "a" ? 1 : dim), new Map());
    expect(rendered[0]!.style?.opacity).toBe(1);
    expect(rendered[1]!.style?.opacity).toBe(dim);
  });

  it("reuses the SAME rendered object for nodes whose opacity is unchanged between renders", () => {
    // First render: a active, b dimmed.
    const first = applyDimWithReuse(base, (id) => (id === "a" ? 1 : dim), new Map());
    // Hover moves so b becomes active and a dims — only those two flip, but here both flip.
    const second = applyDimWithReuse(base, (id) => (id === "b" ? 1 : dim), first.next);
    // Both changed opacity → both are fresh objects.
    expect(second.rendered[0]).not.toBe(first.rendered[0]);
    expect(second.rendered[1]).not.toBe(first.rendered[1]);
    // Third render identical to second → both reused (React Flow skips them).
    const third = applyDimWithReuse(base, (id) => (id === "b" ? 1 : dim), second.next);
    expect(third.rendered[0]).toBe(second.rendered[0]);
    expect(third.rendered[1]).toBe(second.rendered[1]);
  });

  it("reuses unchanged neighbours when only one node's active state flips", () => {
    const c = node("c", "C", "#333", { x: 20, y: 0 });
    const nodes = [a, b, c];
    const first = applyDimWithReuse(nodes, () => dim, new Map()); // all dimmed
    const second = applyDimWithReuse(nodes, (id) => (id === "b" ? 1 : dim), first.next); // b lights up
    expect(second.rendered[0]).toBe(first.rendered[0]); // a unchanged → reused
    expect(second.rendered[2]).toBe(first.rendered[2]); // c unchanged → reused
    expect(second.rendered[1]).not.toBe(first.rendered[1]); // b changed → fresh
    expect(second.rendered[1]!.style?.opacity).toBe(1);
  });

  it("rebuilds a node whose base object identity changed (a drag) even at the same opacity", () => {
    const first = applyDimWithReuse(base, () => dim, new Map());
    const draggedA = node("a", "A", "#111", { x: 99, y: 99 }); // new base ref (post-drag)
    const second = applyDimWithReuse([draggedA, b], () => dim, first.next);
    expect(second.rendered[0]).not.toBe(first.rendered[0]); // base changed → fresh
    expect(second.rendered[0]!.position).toEqual({ x: 99, y: 99 });
    expect(second.rendered[1]).toBe(first.rendered[1]); // b untouched → reused
  });
});

describe("mergeNodePositions", () => {
  it("preserves the on-screen drag position over the incoming server layout", () => {
    const dragged = node("a", "A", "#111", { x: 540, y: 320 });
    const merged = mergeNodePositions([dragged], [node("a", "A", "#111", { x: 0, y: 0 })]);
    expect(merged[0]!.position).toEqual({ x: 540, y: 320 });
  });

  it("adds brand-new nodes at their server position", () => {
    const dragged = node("a", "A", "#111", { x: 540, y: 320 });
    const fresh = node("z", "Z", "#999", { x: 12, y: 34 });
    const merged = mergeNodePositions([dragged], [node("a", "A", "#111", { x: 0, y: 0 }), fresh]);
    expect(merged[0]!.position).toEqual({ x: 540, y: 320 });
    expect(merged[1]!.position).toEqual({ x: 12, y: 34 });
  });
});
