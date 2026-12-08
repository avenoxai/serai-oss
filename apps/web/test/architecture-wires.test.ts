import { describe, expect, it } from "vitest";
import { buildGraphIndex } from "../lib/architecture/graph";
import type { ArchEdgeKind } from "../lib/architecture/types";
import {
  EDGE_KINDS,
  EDGE_KIND_STYLE,
  computeLoopSides,
  connectorPath,
  curveBetween,
  layoutWires,
  wireSides,
  type Rect
} from "../lib/architecture/wires";
import { makeFixtureMap } from "./architecture-fixtures";

const rect = (x: number, y: number, w = 100, h = 40): Rect => ({ x, y, w, h });

/** Pull the numbers out of an `M x y C … x y` path. */
function coords(d: string): number[] {
  return (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
}

describe("EDGE_KIND_STYLE", () => {
  it("styles exactly the four edge kinds", () => {
    expect(Object.keys(EDGE_KIND_STYLE).sort()).toEqual([...EDGE_KINDS].sort());
    expect(EDGE_KINDS).toEqual(["governed-write", "read", "event", "external"]);
  });

  it("never relies on color alone: every kind has a distinct dash pattern", () => {
    const dashes = EDGE_KINDS.map((kind) => EDGE_KIND_STYLE[kind].dasharray);
    expect(new Set(dashes).size).toBe(EDGE_KINDS.length);
  });

  it("gives every kind a distinct hex color", () => {
    const colors = EDGE_KINDS.map((kind) => EDGE_KIND_STYLE[kind].color);
    expect(new Set(colors).size).toBe(EDGE_KINDS.length);
    for (const color of colors) expect(color).toMatch(/^#[0-9A-F]{6}$/i);
  });
});

describe("wireSides", () => {
  it.each([
    ["target to the right", rect(0, 0), rect(200, 0), { fromSide: "right", toSide: "left" }],
    ["target to the left", rect(200, 0), rect(0, 0), { fromSide: "left", toSide: "right" }],
    ["cards touching edge to edge", rect(0, 0), rect(100, 80), { fromSide: "right", toSide: "left" }],
    ["same column (overlapping)", rect(0, 0), rect(10, 120), { fromSide: "right", toSide: "right" }]
  ] as const)("%s", (_label, a, b, expected) => {
    expect(wireSides(a, b)).toEqual(expected);
  });

  it("loops on the requested side for stacked cards", () => {
    expect(wireSides(rect(0, 0), rect(0, 100), "left")).toEqual({ fromSide: "left", toSide: "left" });
  });
});

describe("curveBetween", () => {
  it("starts and ends exactly on the anchors", () => {
    const d = curveBetween({ x: 100, y: 20, side: "right" }, { x: 300, y: 80, side: "left" });
    expect(d.startsWith("M100 20 C")).toBe(true);
    expect(d.endsWith(" 300 80")).toBe(true);
  });

  it("pulls control points outward from each side for a left-to-right wire", () => {
    const [, , c1x, , c2x] = coords(curveBetween({ x: 100, y: 20, side: "right" }, { x: 300, y: 80, side: "left" }));
    expect(c1x).toBeGreaterThan(100);
    expect(c2x).toBeLessThan(300);
  });

  it("bulges a same-side loop beyond both anchors", () => {
    const right = coords(curveBetween({ x: 100, y: 0, side: "right" }, { x: 100, y: 200, side: "right" }));
    expect(right[2]).toBeGreaterThan(100);
    expect(right[4]).toBe(right[2]);
    const left = coords(curveBetween({ x: 0, y: 0, side: "left" }, { x: 0, y: 200, side: "left" }));
    expect(left[2]).toBeLessThan(0);
  });

  it("caps the loop bulge for very long spans", () => {
    const [, , c1x] = coords(curveBetween({ x: 0, y: 0, side: "right" }, { x: 0, y: 5000, side: "right" }));
    expect(c1x).toBeLessThanOrEqual(84);
  });

  it("rounds coordinates to one decimal to keep paths compact", () => {
    const d = curveBetween({ x: 1.23456, y: 2.98765, side: "right" }, { x: 301.11111, y: 9.99999, side: "left" });
    for (const value of d.match(/-?\d+(?:\.\d+)?/g) ?? []) expect(value).toMatch(/^-?\d+(\.\d)?$/);
  });
});

describe("connectorPath", () => {
  it("joins side midpoints", () => {
    expect(connectorPath(rect(0, 0, 100, 40), rect(200, 100, 100, 60)).startsWith("M100 20 C")).toBe(true);
    expect(connectorPath(rect(0, 0, 100, 40), rect(200, 100, 100, 60)).endsWith(" 200 130")).toBe(true);
  });
});

describe("layoutWires", () => {
  const map = makeFixtureMap();
  const index = buildGraphIndex(map);
  const rects = new Map<string, Rect>([
    ["agent", rect(0, 100)],
    ["cli", rect(200, 100)],
    ["router", rect(400, 0)],
    ["policy", rect(400, 200)],
    ["ledger", rect(400, 300)],
    ["vault", rect(600, 300)],
    ["saas", rect(800, 0)]
  ]);

  it("emits one path per measured edge, keyed by edge index", () => {
    const wires = layoutWires(rects, index.validEdges);
    expect(wires.map((wire) => wire.index).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 7]);
    expect(wires.find((wire) => wire.index === 5)).toMatchObject({ from: "router", to: "saas", kind: "external" });
  });

  it("skips edges whose card was not measured", () => {
    const partial = new Map(rects);
    partial.delete("saas");
    expect(layoutWires(partial, index.validEdges).some((wire) => wire.index === 5)).toBe(false);
  });

  it("fans anchors out when several wires share a card side", () => {
    // router → policy twice (edges 2 and 7, a same-column loop on the right) plus router → saas
    // (right side, toward the far column): three wires share router's right side.
    const wires = layoutWires(rects, index.validEdges, new Map([["router", "right"]]));
    const starts = wires.filter((wire) => wire.from === "router").map((wire) => coords(wire.d).slice(0, 2).join(","));
    expect(new Set(starts).size).toBe(starts.length);
  });

  it("keeps every anchor inside its card's vertical extent", () => {
    const wires = layoutWires(rects, index.validEdges);
    for (const wire of wires) {
      const numbers = coords(wire.d);
      const [sx, sy] = numbers;
      const [ex, ey] = numbers.slice(-2);
      const from = rects.get(wire.from)!;
      const to = rects.get(wire.to)!;
      expect(sy).toBeGreaterThanOrEqual(from.y);
      expect(sy).toBeLessThanOrEqual(from.y + from.h);
      expect(ey).toBeGreaterThanOrEqual(to.y);
      expect(ey).toBeLessThanOrEqual(to.y + to.h);
      expect([from.x, from.x + from.w]).toContain(sx);
      expect([to.x, to.x + to.w]).toContain(ex);
    }
  });

  it("orders shared-side anchors by where the far end sits, so wires do not cross at the edge", () => {
    const fan = new Map<string, Rect>([
      ["hub", rect(0, 100, 100, 100)],
      ["up", rect(300, 0)],
      ["mid", rect(300, 130)],
      ["down", rect(300, 400)]
    ]);
    const edges = (["down", "up", "mid"] as const).map((to, position) => ({
      index: position,
      edge: { from: "hub", to, kind: "read" as ArchEdgeKind, purpose: { en: to, tr: to } }
    }));
    const byTarget = new Map(layoutWires(fan, edges).map((wire) => [wire.to, coords(wire.d)[1]!]));
    expect(byTarget.get("up")!).toBeLessThan(byTarget.get("mid")!);
    expect(byTarget.get("mid")!).toBeLessThan(byTarget.get("down")!);
  });

  it("is empty with no rectangles", () => {
    expect(layoutWires(new Map(), index.validEdges)).toEqual([]);
  });
});

describe("computeLoopSides", () => {
  it("splits a two-column group into left and right halves", () => {
    const rects = new Map<string, Rect>([
      ["a", rect(0, 0)],
      ["b", rect(110, 0)],
      ["c", rect(0, 60)]
    ]);
    const sides = computeLoopSides([{ ids: ["a", "b", "c"], fallback: "right" }], rects);
    expect(Object.fromEntries(sides)).toEqual({ a: "left", b: "right", c: "left" });
  });

  it("uses the fallback side for a single-column group", () => {
    const rects = new Map<string, Rect>([
      ["x", rect(0, 0)],
      ["y", rect(0, 60)]
    ]);
    expect(Object.fromEntries(computeLoopSides([{ ids: ["x", "y"], fallback: "left" }], rects))).toEqual({ x: "left", y: "left" });
  });

  it("ignores unmeasured ids and empty groups", () => {
    expect(computeLoopSides([{ ids: ["ghost"], fallback: "right" }, { ids: [], fallback: "left" }], new Map()).size).toBe(0);
  });
});
