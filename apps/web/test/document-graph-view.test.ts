import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  DIMMED_OPACITY,
  FALLBACK_COLOR,
  bfsNeighborhood,
  buildAdjacency,
  computeGraphFilter,
  kindColor,
  sizeForDegree
} from "../lib/graph/document-graph-view";

const FILTER_NODES = [
  { id: "a", title: "Alpha", path: "notes/alpha.md", kind: "markdown", degree: 1 },
  { id: "b", title: "Beta", path: "notes/beta.md", kind: "markdown", degree: 1 },
  { id: "c", title: "Config", path: "config.json", kind: "json", degree: 0 }
];
const FILTER_EDGES = [{ source: "a", target: "b" }];
const NO_FILTER = { query: "", hiddenKinds: new Set<string>(), hideOrphans: false };

describe("computeGraphFilter", () => {
  it("with no filter shows every node and matches every node (nothing dimmed)", () => {
    const { visibleNodeIds, matchedNodeIds } = computeGraphFilter(FILTER_NODES, FILTER_EDGES, NO_FILTER);
    expect([...visibleNodeIds].sort()).toEqual(["a", "b", "c"]);
    expect([...matchedNodeIds].sort()).toEqual(["a", "b", "c"]);
  });

  it("hideOrphans removes nodes with no links (unlinked in the edge set)", () => {
    const { visibleNodeIds } = computeGraphFilter(FILTER_NODES, FILTER_EDGES, { ...NO_FILTER, hideOrphans: true });
    expect(visibleNodeIds.has("c")).toBe(false); // c has no edges
    expect(visibleNodeIds.has("a")).toBe(true);
    expect(visibleNodeIds.has("b")).toBe(true);
  });

  it("hiddenKinds removes nodes of the toggled-off kind", () => {
    const { visibleNodeIds } = computeGraphFilter(FILTER_NODES, FILTER_EDGES, { ...NO_FILTER, hiddenKinds: new Set(["json"]) });
    expect(visibleNodeIds.has("c")).toBe(false);
    expect(visibleNodeIds.has("a")).toBe(true);
  });

  it("a search query matches only nodes whose title or path contains it (case-insensitive)", () => {
    const byTitle = computeGraphFilter(FILTER_NODES, FILTER_EDGES, { ...NO_FILTER, query: "beta" });
    expect([...byTitle.matchedNodeIds]).toEqual(["b"]);
    // visibility is unchanged by the query — only the highlight set narrows.
    expect([...byTitle.visibleNodeIds].sort()).toEqual(["a", "b", "c"]);

    const byPath = computeGraphFilter(FILTER_NODES, FILTER_EDGES, { ...NO_FILTER, query: "CONFIG" });
    expect([...byPath.matchedNodeIds]).toEqual(["c"]);
  });

  it("only matches WITHIN the visible set (a hidden kind cannot be highlighted)", () => {
    const { matchedNodeIds } = computeGraphFilter(FILTER_NODES, FILTER_EDGES, {
      query: "config",
      hiddenKinds: new Set(["json"]),
      hideOrphans: false
    });
    expect(matchedNodeIds.has("c")).toBe(false);
    expect(matchedNodeIds.size).toBe(0);
  });
});

describe("DocumentsGraphClient filter wiring", () => {
  it("wires computeGraphFilter and renders the search + orphan + kind controls", () => {
    const source = readFileSync(
      new URL("../app/app/documents/graph/documents-graph-client.tsx", import.meta.url),
      "utf8"
    );
    expect(source).toContain("computeGraphFilter(graphNodes, graphEdges, { query, hiddenKinds, hideOrphans })");
    expect(source).toContain("setHideOrphans");
    expect(source).toContain("toggleKind");
    expect(source).toContain('placeholder="Highlight notes…"');
    // The rendered node set is narrowed to the filtered-visible set, then dim-styled with identity
    // reuse so hovering one node doesn't re-render the rest.
    expect(source).toContain("nodes.filter((node) => visibleNodeIds.has(node.id))");
    expect(source).toContain("applyDimWithReuse");
  });
});

describe("kindColor", () => {
  it("maps a known kind to its accent and falls back to slate for unknown kinds", () => {
    expect(kindColor("markdown")).toBe("#6366f1");
    expect(kindColor("totally-new-kind")).toBe(FALLBACK_COLOR);
  });
});

describe("DIMMED_OPACITY", () => {
  it("is a fraction between 0 and 1", () => {
    expect(DIMMED_OPACITY).toBeGreaterThan(0);
    expect(DIMMED_OPACITY).toBeLessThan(1);
  });
});

describe("sizeForDegree", () => {
  it("is clamped to [140, 280]", () => {
    expect(sizeForDegree(0)).toBe(140);
    expect(sizeForDegree(100000)).toBe(280);
    for (const d of [0, 1, 5, 20, 200]) {
      const w = sizeForDegree(d);
      expect(w).toBeGreaterThanOrEqual(140);
      expect(w).toBeLessThanOrEqual(280);
    }
  });

  it("is monotonic non-decreasing in degree", () => {
    let prev = -Infinity;
    for (const d of [0, 1, 2, 4, 8, 16, 32]) {
      const w = sizeForDegree(d);
      expect(w).toBeGreaterThanOrEqual(prev);
      prev = w;
    }
  });

  it("is sub-linear (a hub does not dwarf the canvas): later increments shrink", () => {
    const low = sizeForDegree(4) - sizeForDegree(1);
    const high = sizeForDegree(64) - sizeForDegree(49);
    expect(high).toBeLessThan(low);
  });

  it("treats negative / non-finite degree as the floor", () => {
    expect(sizeForDegree(-5)).toBe(140);
    expect(sizeForDegree(Number.NaN)).toBe(140);
  });
});

describe("buildAdjacency", () => {
  it("builds a symmetric undirected index", () => {
    const adj = buildAdjacency([{ source: "a", target: "b" }, { source: "b", target: "c" }]);
    expect([...(adj.get("a") ?? [])]).toEqual(["b"]);
    expect(adj.get("b")?.has("a")).toBe(true);
    expect(adj.get("b")?.has("c")).toBe(true);
    expect(adj.get("c")?.has("b")).toBe(true);
  });

  it("returns an empty map for no edges", () => {
    expect(buildAdjacency([]).size).toBe(0);
  });
});

describe("bfsNeighborhood", () => {
  // a — b — c — d  (a chain)
  const chain = [
    { source: "a", target: "b" },
    { source: "b", target: "c" },
    { source: "c", target: "d" }
  ];

  it("depth 1 returns the focus + direct neighbors only", () => {
    expect([...bfsNeighborhood(chain, "a", 1)].sort()).toEqual(["a", "b"]);
  });

  it("depth 2 adds neighbors-of-neighbors", () => {
    expect([...bfsNeighborhood(chain, "a", 2)].sort()).toEqual(["a", "b", "c"]);
  });

  it("depth 3 reaches the far end of the chain", () => {
    expect([...bfsNeighborhood(chain, "a", 3)].sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("always includes the focus, even with no edges", () => {
    expect([...bfsNeighborhood([], "solo", 3)]).toEqual(["solo"]);
  });

  it("clamps depth to [1, 4] (0/negative behaves as 1; huge behaves as 4)", () => {
    expect([...bfsNeighborhood(chain, "a", 0)].sort()).toEqual(["a", "b"]);
    expect([...bfsNeighborhood(chain, "a", -3)].sort()).toEqual(["a", "b"]);
    // A 5-node chain at depth 99 is clamped to 4 hops.
    const long = [...chain, { source: "d", target: "e" }, { source: "e", target: "f" }];
    const reached = bfsNeighborhood(long, "a", 99);
    expect(reached.has("e")).toBe(true); // 4 hops
    expect(reached.has("f")).toBe(false); // 5 hops — beyond the clamp
  });

  it("traverses ONLY the passed (gated) edge set — an omitted edge is never crossed (leak guard)", () => {
    // c—d exists in reality but is NOT in the passed edges, so depth 99 from a never reaches d.
    const gated = [{ source: "a", target: "b" }, { source: "b", target: "c" }];
    expect(bfsNeighborhood(gated, "a", 99).has("d")).toBe(false);
  });
});
