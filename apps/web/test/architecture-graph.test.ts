import { describe, expect, it } from "vitest";
import {
  LAYER_ORDER,
  buildGraphIndex,
  computeMapStats,
  edgesBetween,
  flowsThroughNode,
  groupCoreByCluster,
  incomingEdges,
  neighborhood,
  nodeDegree,
  nodesInLayer,
  orderedLayers,
  outgoingEdges,
  visualNodeOrder
} from "../lib/architecture/graph";
import { ARCHITECTURE_MAP } from "../lib/architecture/map-data";
import { makeFixtureMap } from "./architecture-fixtures";

describe("buildGraphIndex", () => {
  it("indexes every node by id", () => {
    const map = makeFixtureMap();
    const index = buildGraphIndex(map);
    expect([...index.nodes.keys()].sort()).toEqual(map.nodes.map((node) => node.id).sort());
  });

  it("keeps each edge's position in map.edges as its stable index", () => {
    const index = buildGraphIndex(makeFixtureMap());
    expect(outgoingEdges(index, "cli").map((ref) => ref.index)).toEqual([1]);
    expect(incomingEdges(index, "ledger").map((ref) => ref.index)).toEqual([3, 4]);
  });

  it("skips edges whose endpoint is not a node instead of drawing a wire into nowhere", () => {
    const index = buildGraphIndex(makeFixtureMap());
    expect(index.validEdges.map((ref) => ref.index)).not.toContain(6);
    expect(outgoingEdges(index, "router").map((ref) => ref.edge.to)).not.toContain("ghost-node");
    expect(index.incoming.has("ghost-node")).toBe(false);
  });

  it("keeps the first node when an id is duplicated", () => {
    const map = makeFixtureMap();
    map.nodes.push({ ...map.nodes[0]!, label: { en: "Impostor", tr: "Sahte" } });
    expect(buildGraphIndex(map).nodes.get("agent")?.label.en).toBe("Coding agent");
  });

  it("returns empty adjacency for a node with no wires", () => {
    const index = buildGraphIndex(makeFixtureMap());
    expect(outgoingEdges(index, "loner")).toEqual([]);
    expect(incomingEdges(index, "loner")).toEqual([]);
    expect(nodeDegree(index, "loner")).toBe(0);
  });

  it("returns empty adjacency for an unknown id rather than throwing", () => {
    const index = buildGraphIndex(makeFixtureMap());
    expect(outgoingEdges(index, "does-not-exist")).toEqual([]);
    expect(nodeDegree(index, "does-not-exist")).toBe(0);
  });

  it("indexes the live map without dropping any edge", () => {
    // Every live edge must name real nodes; the drift suite owns the ids, this pins that the
    // page index agrees with it.
    expect(buildGraphIndex(ARCHITECTURE_MAP).validEdges).toHaveLength(ARCHITECTURE_MAP.edges.length);
  });
});

describe("nodeDegree", () => {
  it.each([
    ["router", 4],
    ["policy", 3],
    ["agent", 1],
    ["vault", 1]
  ])("counts both directions for %s", (id, degree) => {
    expect(nodeDegree(buildGraphIndex(makeFixtureMap()), id)).toBe(degree);
  });
});

describe("neighborhood", () => {
  it("collects neighbours in both directions with the connecting wires", () => {
    const index = buildGraphIndex(makeFixtureMap());
    const around = neighborhood(index, "policy");
    expect([...around.nodes].sort()).toEqual(["ledger", "router"]);
    expect([...around.edges].sort((a, b) => a - b)).toEqual([2, 3, 7]);
  });

  it("never lists the node itself as its own neighbour", () => {
    const index = buildGraphIndex(makeFixtureMap());
    expect(neighborhood(index, "router").nodes.has("router")).toBe(false);
  });

  it("ignores hidden kinds so a filtered-out wire does not light its far end", () => {
    const index = buildGraphIndex(makeFixtureMap());
    const around = neighborhood(index, "router", new Set(["external", "read"]));
    expect(around.nodes.has("saas")).toBe(false);
    expect(around.edges.has(5)).toBe(false);
    expect(around.edges.has(7)).toBe(false);
    // The governed-write wire to the same neighbour still counts.
    expect(around.nodes.has("policy")).toBe(true);
    expect(around.edges.has(2)).toBe(true);
  });

  it("is empty for an isolated or unknown node", () => {
    const index = buildGraphIndex(makeFixtureMap());
    expect(neighborhood(index, "loner").nodes.size).toBe(0);
    expect(neighborhood(index, "nope").edges.size).toBe(0);
  });
});

describe("edgesBetween", () => {
  it("separates forward from reverse wires", () => {
    const index = buildGraphIndex(makeFixtureMap());
    expect(edgesBetween(index, "router", "policy").forward.map((ref) => ref.index)).toEqual([2, 7]);
    expect(edgesBetween(index, "router", "policy").reverse).toEqual([]);
    expect(edgesBetween(index, "ledger", "vault").forward).toEqual([]);
    expect(edgesBetween(index, "ledger", "vault").reverse.map((ref) => ref.index)).toEqual([4]);
  });

  it("is empty for unconnected pairs", () => {
    const index = buildGraphIndex(makeFixtureMap());
    expect(edgesBetween(index, "agent", "saas")).toEqual({ forward: [], reverse: [] });
  });
});

describe("orderedLayers", () => {
  it("puts layers in canonical left-to-right order whatever the content order", () => {
    expect(orderedLayers(makeFixtureMap()).map((layer) => layer.id)).toEqual([...LAYER_ORDER]);
  });

  it("orders the live map's five columns agents → external", () => {
    expect(orderedLayers(ARCHITECTURE_MAP).map((layer) => layer.id)).toEqual([...LAYER_ORDER]);
  });
});

describe("groupCoreByCluster", () => {
  it("groups core nodes in cluster order and drops empty clusters", () => {
    const groups = groupCoreByCluster(makeFixtureMap());
    expect(groups.map((group) => group.cluster?.id ?? null)).toEqual(["gov", "route", null]);
    expect(groups[0]?.nodes.map((node) => node.id)).toEqual(["policy", "ledger"]);
  });

  it("collects missing and unknown clusters into one trailing group", () => {
    const groups = groupCoreByCluster(makeFixtureMap());
    expect(groups.at(-1)?.cluster).toBeNull();
    expect(groups.at(-1)?.nodes.map((node) => node.id)).toEqual(["loner", "stray"]);
  });

  it("omits the trailing group when every core node has a known cluster", () => {
    const map = makeFixtureMap();
    map.nodes = map.nodes.filter((node) => node.id !== "loner" && node.id !== "stray");
    expect(groupCoreByCluster(map).some((group) => group.cluster === null)).toBe(false);
  });

  it("places every live core node in exactly one group", () => {
    const grouped = groupCoreByCluster(ARCHITECTURE_MAP).flatMap((group) => group.nodes.map((node) => node.id));
    expect(grouped.sort()).toEqual(nodesInLayer(ARCHITECTURE_MAP, "core").map((node) => node.id).sort());
  });
});

describe("computeMapStats", () => {
  it("derives every headline count from the data", () => {
    expect(computeMapStats(makeFixtureMap())).toEqual({ layers: 5, coreSubsystems: 5, connections: 7, flows: 2 });
  });

  it("matches the live map's own shape", () => {
    expect(computeMapStats(ARCHITECTURE_MAP)).toEqual({
      layers: ARCHITECTURE_MAP.layers.length,
      coreSubsystems: ARCHITECTURE_MAP.nodes.filter((node) => node.layer === "core").length,
      connections: ARCHITECTURE_MAP.edges.length,
      flows: ARCHITECTURE_MAP.flows.length
    });
  });

  it("is all zeros for an empty map", () => {
    expect(computeMapStats({ layers: [], clusters: [], nodes: [], edges: [], flows: [] })).toEqual({
      layers: 0,
      coreSubsystems: 0,
      connections: 0,
      flows: 0
    });
  });
});

describe("flowsThroughNode", () => {
  it("lists flows that visit the node, in content order", () => {
    const map = makeFixtureMap();
    expect(flowsThroughNode(map, "saas").map((flow) => flow.id)).toEqual(["A", "B"]);
    expect(flowsThroughNode(map, "router").map((flow) => flow.id)).toEqual(["A"]);
    expect(flowsThroughNode(map, "loner")).toEqual([]);
  });
});

describe("visualNodeOrder", () => {
  it("lists nodes column by column, core cluster by cluster, orphans last", () => {
    expect(visualNodeOrder(makeFixtureMap())).toEqual(["agent", "cli", "policy", "ledger", "router", "loner", "stray", "vault", "saas"]);
  });

  it("lists every live node exactly once", () => {
    const order = visualNodeOrder(ARCHITECTURE_MAP);
    expect(order).toHaveLength(ARCHITECTURE_MAP.nodes.length);
    expect(new Set(order)).toEqual(new Set(ARCHITECTURE_MAP.nodes.map((node) => node.id)));
  });
});
