// What the map lights up right now. One pure function decides, by a fixed priority, which cards
// and wires are emphasised and everything else dims:
//
//   1. the piece under the pointer or keyboard focus (and its neighbours),
//   2. an active search (its matches),
//   3. a playing spine flow (visited, current and upcoming steps),
//   4. the piece open in the detail panel (and its neighbours),
//   5. nothing — the resting map.

import { neighborhood, type ArchGraphIndex } from "./graph";
import type { ResolvedFlowStep } from "./flows";
import type { ArchEdgeKind } from "./types";

export type NodeTone = "focus" | "lit" | "trail" | "upcoming";
export type EdgeTone = "current" | "lit" | "trail";
export type EmphasisReason = "none" | "pointer" | "search" | "flow" | "selected";

export interface MapEmphasis {
  reason: EmphasisReason;
  /** True when anything is emphasised, i.e. everything not listed below should dim. */
  active: boolean;
  nodes: ReadonlyMap<string, NodeTone>;
  edges: ReadonlyMap<number, EdgeTone>;
}

const NODE_RANK: Record<NodeTone, number> = { focus: 4, trail: 3, lit: 2, upcoming: 1 };
const EDGE_RANK: Record<EdgeTone, number> = { current: 3, lit: 2, trail: 1 };

function spotlight(index: ArchGraphIndex, nodeId: string, hiddenKinds: ReadonlySet<ArchEdgeKind>, reason: EmphasisReason): MapEmphasis {
  const { nodes, edges } = neighborhood(index, nodeId, hiddenKinds);
  const nodeTones = new Map<string, NodeTone>();
  for (const id of nodes) nodeTones.set(id, "lit");
  nodeTones.set(nodeId, "focus");
  const edgeTones = new Map<number, EdgeTone>();
  for (const edgeIndex of edges) edgeTones.set(edgeIndex, "lit");
  return { reason, active: true, nodes: nodeTones, edges: edgeTones };
}

export function computeEmphasis(input: {
  index: ArchGraphIndex;
  pointerId?: string | null;
  searchMatches?: ReadonlySet<string> | null;
  flow?: { steps: readonly ResolvedFlowStep[]; stepIndex: number } | null;
  selectedId?: string | null;
  hiddenKinds?: ReadonlySet<ArchEdgeKind>;
}): MapEmphasis {
  const hiddenKinds = input.hiddenKinds ?? new Set<ArchEdgeKind>();

  if (input.pointerId && input.index.nodes.has(input.pointerId)) {
    return spotlight(input.index, input.pointerId, hiddenKinds, "pointer");
  }

  if (input.searchMatches) {
    const nodes = new Map<string, NodeTone>();
    for (const id of input.searchMatches) if (input.index.nodes.has(id)) nodes.set(id, "lit");
    return { reason: "search", active: true, nodes, edges: new Map() };
  }

  if (input.flow && input.flow.steps.length > 0) {
    const { steps } = input.flow;
    const current = Math.min(Math.max(input.flow.stepIndex, 0), steps.length - 1);
    const nodes = new Map<string, NodeTone>();
    const edges = new Map<number, EdgeTone>();
    const raiseNode = (id: string, tone: NodeTone) => {
      const existing = nodes.get(id);
      if (!existing || NODE_RANK[tone] > NODE_RANK[existing]) nodes.set(id, tone);
    };
    const raiseEdge = (edgeIndex: number, tone: EdgeTone) => {
      const existing = edges.get(edgeIndex);
      if (existing === undefined || EDGE_RANK[tone] > EDGE_RANK[existing]) edges.set(edgeIndex, tone);
    };
    steps.forEach((step, position) => {
      if (position < current) raiseNode(step.nodeId, "trail");
      else if (position === current) raiseNode(step.nodeId, "focus");
      else raiseNode(step.nodeId, "upcoming");
      if (step.hop.kind === "direct" && position <= current) {
        raiseEdge(step.hop.edgeIndex, position === current ? "current" : "trail");
      }
    });
    return { reason: "flow", active: true, nodes, edges };
  }

  if (input.selectedId && input.index.nodes.has(input.selectedId)) {
    return spotlight(input.index, input.selectedId, hiddenKinds, "selected");
  }

  return { reason: "none", active: false, nodes: new Map(), edges: new Map() };
}
