// Spine-flow step resolution: turns a flow's ordered node ids into playable steps, each knowing
// how it was reached from the previous one — along a real wire (either direction), as an
// indirect hop with no single wire, or by staying on the same piece.

import { edgesBetween, type ArchGraphIndex } from "./graph";
import type { ArchFlow, ArchNode, Localized } from "./types";

export type FlowHop =
  | { kind: "start" }
  | { kind: "same" }
  | { kind: "direct"; edgeIndex: number; direction: "forward" | "reverse" }
  | { kind: "indirect" };

export interface ResolvedFlowStep {
  /** Position within the resolved (playable) steps. */
  position: number;
  nodeId: string;
  node: ArchNode;
  note: Localized;
  /** The previous playable step's node; undefined for the first step. */
  fromNodeId?: string;
  hop: FlowHop;
}

/**
 * Resolve a flow into playable steps. Steps naming an unknown node are dropped so the player can
 * never land on a piece that is not on the map; hops are computed between the surviving steps.
 * A forward wire (`prev → current`) wins over a reverse one when both exist.
 */
export function resolveFlowSteps(flow: ArchFlow, index: ArchGraphIndex): ResolvedFlowStep[] {
  const resolved: ResolvedFlowStep[] = [];
  for (const step of flow.steps) {
    const node = index.nodes.get(step.nodeId);
    if (!node) continue;
    const previous = resolved[resolved.length - 1];
    let hop: FlowHop;
    if (!previous) {
      hop = { kind: "start" };
    } else if (previous.nodeId === step.nodeId) {
      hop = { kind: "same" };
    } else {
      const { forward, reverse } = edgesBetween(index, previous.nodeId, step.nodeId);
      const direct = forward[0] ?? reverse[0];
      hop = direct
        ? { kind: "direct", edgeIndex: direct.index, direction: forward[0] ? "forward" : "reverse" }
        : { kind: "indirect" };
    }
    resolved.push({
      position: resolved.length,
      nodeId: step.nodeId,
      node,
      note: step.note,
      ...(previous ? { fromNodeId: previous.nodeId } : {}),
      hop
    });
  }
  return resolved;
}

/** Clamp a step index into `[0, total - 1]`; `0` for an empty flow or a non-finite index. */
export function clampStep(stepIndex: number, total: number): number {
  if (total <= 0 || !Number.isFinite(stepIndex)) return 0;
  return Math.min(Math.max(Math.trunc(stepIndex), 0), total - 1);
}

/** Find a flow by id, case-insensitively (`?flow=a` finds flow `A`). */
export function findFlow(flows: readonly ArchFlow[], id: string | null | undefined): ArchFlow | undefined {
  if (typeof id !== "string") return undefined;
  const wanted = id.trim();
  if (!wanted) return undefined;
  return flows.find((flow) => flow.id === wanted) ?? flows.find((flow) => flow.id.toLowerCase() === wanted.toLowerCase());
}
