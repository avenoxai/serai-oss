// Shared, pure (no React/DOM) view helpers for the document note-link graphs. Extracted from
// documents-graph-client.tsx so the full-page global graph and the compact local-graph card render
// identically — one source of truth for colours, sizing, adjacency, and neighbourhood selection.

// Accent a node by its document kind. Concrete hex (not a CSS var) keeps the SVG legible in both
// themes. Unknown kinds fall back to slate so a new DocumentKind never renders invisibly.
export const KIND_COLOR: Record<string, string> = {
  markdown: "#6366f1",
  text: "#64748b",
  code: "#7c3aed",
  html: "#0891b2",
  json: "#0d9488",
  csv: "#0d9488",
  image: "#db2777",
  pdf: "#d97706",
  docx: "#2563eb",
  binary: "#64748b"
};

export const FALLBACK_COLOR = "#64748b";

export function kindColor(kind: string): string {
  return KIND_COLOR[kind] ?? FALLBACK_COLOR;
}

// Opacity applied to nodes/edges outside the hovered node's neighbourhood.
export const DIMMED_OPACITY = 0.22;

// Node width as a function of link degree: sub-linear (sqrt) so a hub note stands out without
// dwarfing the canvas, clamped to a sane range. Degree is computed over the EMITTED (gated) edge set
// upstream, so this never reflects hidden neighbours.
const MIN_NODE_WIDTH = 140;
const MAX_NODE_WIDTH = 280;
export function sizeForDegree(degree: number): number {
  const safe = Number.isFinite(degree) && degree > 0 ? degree : 0;
  const width = MIN_NODE_WIDTH + Math.sqrt(safe) * 18;
  return Math.round(Math.min(MAX_NODE_WIDTH, Math.max(MIN_NODE_WIDTH, width)));
}

type GraphEdgeLike = { source: string; target: string };
type GraphNodeLike = { id: string; title?: string; path: string; kind: string; degree: number };

// Global-graph filter controls: a free-text highlight query, a set of HIDDEN document kinds, and an
// orphan toggle (hide nodes with no links). Pure so it is unit-testable without mounting ReactFlow.
export type GraphFilterInput = { query: string; hiddenKinds: ReadonlySet<string>; hideOrphans: boolean };

export type GraphFilterResult = {
  // Nodes that survive the kind + orphan filters and should be rendered at all.
  visibleNodeIds: Set<string>;
  // Visible nodes that match the search query (used to highlight; the rest dim). With an empty
  // query this equals visibleNodeIds (nothing is dimmed for search).
  matchedNodeIds: Set<string>;
};

// Apply the kind/orphan filters and the highlight query to a graph. A node is VISIBLE when its kind
// is not hidden and (orphans shown OR it has at least one link). Among visible nodes, MATCHED nodes
// are those whose title or path contains the (case-insensitive) query; an empty query matches all
// visible nodes. Orphan-ness is computed from the passed edge set so it respects the gated graph.
export function computeGraphFilter(
  nodes: readonly GraphNodeLike[],
  edges: readonly GraphEdgeLike[],
  filter: GraphFilterInput
): GraphFilterResult {
  const linked = new Set<string>();
  for (const edge of edges) {
    linked.add(edge.source);
    linked.add(edge.target);
  }
  const visibleNodeIds = new Set<string>();
  for (const node of nodes) {
    if (filter.hiddenKinds.has(node.kind)) continue;
    if (filter.hideOrphans && !linked.has(node.id)) continue;
    visibleNodeIds.add(node.id);
  }
  const needle = filter.query.trim().toLowerCase();
  const matchedNodeIds = new Set<string>();
  for (const node of nodes) {
    if (!visibleNodeIds.has(node.id)) continue;
    if (needle.length === 0 || `${node.title ?? ""} ${node.path}`.toLowerCase().includes(needle)) {
      matchedNodeIds.add(node.id);
    }
  }
  return { visibleNodeIds, matchedNodeIds };
}

// Undirected adjacency index: nodeId -> set of directly-linked nodeIds. Built once per render so the
// hover-dim pass and neighbourhood BFS are O(1) per lookup.
export function buildAdjacency(edges: GraphEdgeLike[]): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    const set = map.get(a) ?? new Set<string>();
    set.add(b);
    map.set(a, set);
  };
  for (const edge of edges) {
    link(edge.source, edge.target);
    link(edge.target, edge.source);
  }
  return map;
}

// The set of node ids within `depth` undirected hops of `focusId` (inclusive of focusId). Operates
// ONLY over the passed (already audience-gated) edge set, so it can never expand into a node the
// viewer cannot see — the BFS is the local-graph's audience boundary. depth is clamped to [1, 4].
export function bfsNeighborhood(edges: GraphEdgeLike[], focusId: string, depth: number): Set<string> {
  const maxDepth = Math.max(1, Math.min(4, Math.trunc(Number.isFinite(depth) ? depth : 2)));
  const adjacency = buildAdjacency(edges);
  const visited = new Set<string>([focusId]);
  let frontier: string[] = [focusId];
  for (let hop = 0; hop < maxDepth; hop += 1) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const neighbor of adjacency.get(id) ?? []) {
        if (!visited.has(neighbor)) {
          visited.add(neighbor);
          next.push(neighbor);
        }
      }
    }
    if (next.length === 0) break;
    frontier = next;
  }
  return visited;
}
