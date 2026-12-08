// Graph indexing for the public architecture map: adjacency lists, neighbor lookups, layer and
// cluster grouping, and the headline counts. Pure and DOM-free so it runs in tests and on the
// server render alike. Edges that point at an unknown node are skipped rather than trusted, so a
// content slip can never crash the page or draw a wire into nowhere.

import type {
  ArchCluster,
  ArchEdge,
  ArchEdgeKind,
  ArchFlow,
  ArchitectureMap,
  ArchLayer,
  ArchLayerId,
  ArchNode
} from "./types";

/** Left-to-right column order of the map. */
export const LAYER_ORDER: readonly ArchLayerId[] = ["agents", "surfaces", "core", "data", "external"];

export interface EdgeRef {
  /** Position of the edge in `map.edges`; the stable key for wires and highlights. */
  index: number;
  edge: ArchEdge;
}

export interface ArchGraphIndex {
  nodes: ReadonlyMap<string, ArchNode>;
  outgoing: ReadonlyMap<string, readonly EdgeRef[]>;
  incoming: ReadonlyMap<string, readonly EdgeRef[]>;
  /** Edges whose endpoints both exist, in `map.edges` order. */
  validEdges: readonly EdgeRef[];
}

const EMPTY: readonly EdgeRef[] = Object.freeze([]);

export function buildGraphIndex(map: Pick<ArchitectureMap, "nodes" | "edges">): ArchGraphIndex {
  const nodes = new Map<string, ArchNode>();
  for (const node of map.nodes) {
    if (!nodes.has(node.id)) nodes.set(node.id, node);
  }
  const outgoing = new Map<string, EdgeRef[]>();
  const incoming = new Map<string, EdgeRef[]>();
  const validEdges: EdgeRef[] = [];
  map.edges.forEach((edge, index) => {
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) return;
    const ref: EdgeRef = { index, edge };
    validEdges.push(ref);
    const out = outgoing.get(edge.from);
    if (out) out.push(ref);
    else outgoing.set(edge.from, [ref]);
    const inc = incoming.get(edge.to);
    if (inc) inc.push(ref);
    else incoming.set(edge.to, [ref]);
  });
  return { nodes, outgoing, incoming, validEdges };
}

export function outgoingEdges(index: ArchGraphIndex, nodeId: string): readonly EdgeRef[] {
  return index.outgoing.get(nodeId) ?? EMPTY;
}

export function incomingEdges(index: ArchGraphIndex, nodeId: string): readonly EdgeRef[] {
  return index.incoming.get(nodeId) ?? EMPTY;
}

/** Number of wires touching a node, in either direction. */
export function nodeDegree(index: ArchGraphIndex, nodeId: string): number {
  return outgoingEdges(index, nodeId).length + incomingEdges(index, nodeId).length;
}

/**
 * Every node one wire away from `nodeId` (either direction), plus the wires that reach them.
 * Kinds in `hiddenKinds` are ignored, so a filtered-out wire never lights its far end.
 */
export function neighborhood(
  index: ArchGraphIndex,
  nodeId: string,
  hiddenKinds: ReadonlySet<ArchEdgeKind> = new Set()
): { nodes: Set<string>; edges: Set<number> } {
  const nodes = new Set<string>();
  const edges = new Set<number>();
  for (const ref of outgoingEdges(index, nodeId)) {
    if (hiddenKinds.has(ref.edge.kind)) continue;
    edges.add(ref.index);
    if (ref.edge.to !== nodeId) nodes.add(ref.edge.to);
  }
  for (const ref of incomingEdges(index, nodeId)) {
    if (hiddenKinds.has(ref.edge.kind)) continue;
    edges.add(ref.index);
    if (ref.edge.from !== nodeId) nodes.add(ref.edge.from);
  }
  return { nodes, edges };
}

/**
 * The wires joining `a` and `b`, forward (`a → b`) ones first. Used by the flow player to decide
 * whether two consecutive steps share a direct wire.
 */
export function edgesBetween(
  index: ArchGraphIndex,
  a: string,
  b: string
): { forward: EdgeRef[]; reverse: EdgeRef[] } {
  return {
    forward: outgoingEdges(index, a).filter((ref) => ref.edge.to === b),
    reverse: outgoingEdges(index, b).filter((ref) => ref.edge.to === a)
  };
}

/** Layers in canonical left-to-right order; unknown layer ids sort last in content order. */
export function orderedLayers(map: Pick<ArchitectureMap, "layers">): ArchLayer[] {
  const rank = (id: ArchLayerId) => {
    const at = LAYER_ORDER.indexOf(id);
    return at === -1 ? LAYER_ORDER.length : at;
  };
  return map.layers
    .map((layer, position) => ({ layer, position }))
    .sort((a, b) => rank(a.layer.id) - rank(b.layer.id) || a.position - b.position)
    .map(({ layer }) => layer);
}

export function nodesInLayer(map: Pick<ArchitectureMap, "nodes">, layerId: ArchLayerId): ArchNode[] {
  return map.nodes.filter((node) => node.layer === layerId);
}

export interface ClusterGroup {
  /** `null` collects core nodes with no (or an unknown) cluster. */
  cluster: ArchCluster | null;
  nodes: ArchNode[];
}

/**
 * Core nodes grouped by cluster in the content's cluster order. Empty clusters are dropped; nodes
 * whose cluster is missing or unknown land in one trailing `cluster: null` group.
 */
export function groupCoreByCluster(map: Pick<ArchitectureMap, "nodes" | "clusters">): ClusterGroup[] {
  const core = nodesInLayer(map, "core");
  const known = new Set(map.clusters.map((cluster) => cluster.id));
  const groups: ClusterGroup[] = map.clusters
    .map((cluster) => ({ cluster, nodes: core.filter((node) => node.cluster === cluster.id) }))
    .filter((group) => group.nodes.length > 0);
  const orphans = core.filter((node) => !node.cluster || !known.has(node.cluster));
  if (orphans.length > 0) groups.push({ cluster: null, nodes: orphans });
  return groups;
}

export interface MapStats {
  layers: number;
  coreSubsystems: number;
  connections: number;
  flows: number;
}

/** Headline counts for the hero, always derived from the data — never typed in by hand. */
export function computeMapStats(map: ArchitectureMap): MapStats {
  return {
    layers: map.layers.length,
    coreSubsystems: nodesInLayer(map, "core").length,
    connections: buildGraphIndex(map).validEdges.length,
    flows: map.flows.length
  };
}

/** Flows that pass through a node at least once, in content order. */
export function flowsThroughNode(map: Pick<ArchitectureMap, "flows">, nodeId: string): ArchFlow[] {
  return map.flows.filter((flow) => flow.steps.some((step) => step.nodeId === nodeId));
}

/**
 * Node ids in the order the page shows them: layers left to right, core nodes cluster by
 * cluster (orphans last), everything else in content order. This is also the DOM order of the
 * cards, so "first match" means the first one a visitor would see.
 */
export function visualNodeOrder(map: Pick<ArchitectureMap, "layers" | "nodes" | "clusters">): string[] {
  const ids: string[] = [];
  for (const layer of orderedLayers(map)) {
    const nodes = layer.id === "core" ? groupCoreByCluster(map).flatMap((group) => group.nodes) : nodesInLayer(map, layer.id);
    for (const node of nodes) ids.push(node.id);
  }
  return ids;
}
