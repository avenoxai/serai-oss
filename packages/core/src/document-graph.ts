import type { DocumentKind, DocumentStatus, UUID } from "./types.js";

// ---------------------------------------------------------------------------
// Document note-link graph — value types + PURE rendering geometry (Phase 4).
//
// This module holds ONLY the graph's value types and a deterministic layout. The
// audience-gated PROJECTION (buildDocumentGraph) lives in documents.ts beside its
// read-siblings (getDocumentBacklinks / getDocumentProvenance) so it can reuse the
// already-gated inventory and the file-private retrieval-receipt builder. Keeping the
// layout here keeps it dependency-free (no dataset, no ACL) and trivially testable.
//
// DETERMINISM CONTRACT (the test-discipline requirement): computeDocumentGraphLayout is
// PURE — no clock, no RNG, no module-level mutable state. For a given set of node ids and
// their degrees it returns bit-identical coordinates regardless of input array order,
// because it sorts by a STABLE key (degree DESC, id ASC) before placing. Adding a document
// elsewhere in the corpus never reshuffles the coordinates of the nodes that remain.
// ---------------------------------------------------------------------------

export interface DocumentGraphNode {
  id: UUID;
  path: string;
  title: string;
  kind: DocumentKind;
  status: DocumentStatus;
  // Connectivity over the EMITTED, audience-gated, deduped edge set ONLY — never the raw
  // interlink list. So a visible node's degree reflects exclusively its links to OTHER VISIBLE
  // nodes and can never reveal a hidden neighbour. degree === inDegree + outDegree.
  degree: number;
  inDegree: number;
  outDegree: number;
}

export interface DocumentGraphEdge {
  // Stable, unique id `${source}--${target}` — one edge per directed pair (React Flow requires
  // unique edge ids; parallel edges would render as overlapping lines).
  id: string;
  source: UUID;
  target: UUID;
  kind: "markdown" | "wiki";
}

export interface DocumentGraphPosition {
  x: number;
  y: number;
}

export interface DocumentGraphLayoutOptions {
  width?: number;
  height?: number;
}

// Even angular spacing within a ring: successive nodes step by the golden angle so they never
// collide and fill the ring uniformly. Math.PI/sqrt are spec-defined → identical on every engine.
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5)); // ~2.39996 rad
const HUB_RING = 0.18; // most-linked notes, innermost
const MID_RING = 0.3; // connected, non-hub
const ISOLATED_RING = 0.46; // degree-0 notes, outermost

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

// Stable comparator: most-connected first, ties broken by ascending id. Independent of the
// caller's array order, so the layout is reproducible as the corpus grows.
function byDegreeThenId(a: DocumentGraphNode, b: DocumentGraphNode): number {
  if (b.degree !== a.degree) return b.degree - a.degree;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * PURE deterministic layout: concentric rings by degree tier, golden-angle within each ring.
 * Hubs sit innermost, isolated notes outermost — the radial hierarchy a knowledge graph wants.
 * O(n log n) (one sort); no force simulation, so no O(n^2) pass and no cross-engine float drift.
 * This is a rendering helper (public so integrators can build their own renderers); it makes NO
 * audience decisions — it only positions the nodes it is handed.
 */
export function computeDocumentGraphLayout(
  nodes: DocumentGraphNode[],
  opts?: DocumentGraphLayoutOptions
): Record<UUID, DocumentGraphPosition> {
  const positions: Record<UUID, DocumentGraphPosition> = {};
  if (nodes.length === 0) return positions;

  const width = opts?.width ?? 1200;
  const height = opts?.height ?? 900;
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.min(width, height);

  // A single note has no meaningful ring — centre it.
  if (nodes.length === 1) {
    positions[nodes[0]!.id] = { x: round2(cx), y: round2(cy) };
    return positions;
  }

  // Sort a COPY so the caller's array is untouched.
  const ranked = [...nodes].sort(byDegreeThenId);
  const connectedCount = ranked.filter((node) => node.degree > 0).length;
  // Top ~15% of connected notes (at least one when any are connected) are "hubs" on the inner ring.
  const hubCount = connectedCount > 0 ? Math.max(1, Math.ceil(connectedCount * 0.15)) : 0;

  // Index within each ring so every ring is evenly golden-angle spaced.
  const ringFill: Record<"hub" | "mid" | "isolated", number> = { hub: 0, mid: 0, isolated: 0 };
  ranked.forEach((node, rank) => {
    const tier: "hub" | "mid" | "isolated" =
      node.degree === 0 ? "isolated" : rank < hubCount ? "hub" : "mid";
    const r = radius * (tier === "hub" ? HUB_RING : tier === "mid" ? MID_RING : ISOLATED_RING);
    const k = ringFill[tier]++;
    const angle = k * GOLDEN_ANGLE;
    positions[node.id] = { x: round2(cx + r * Math.cos(angle)), y: round2(cy + r * Math.sin(angle)) };
  });

  return positions;
}
