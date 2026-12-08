import type { GraphProjection } from "./graph.js";

// ---------------------------------------------------------------------------
// Authored layout (Logic Graph PRD, Batch 12 — LG1 cosmetic / LG10 governed-wins).
//
// Layout is the ONLY authored, non-derived artifact in the graph, and it is purely
// cosmetic: a map of nodeId -> {x,y}. It NEVER enforces anything and NEVER creates a
// node. Reconciliation against the live derived projection is governed-state-wins:
//   - a saved position is applied only if its backing governed node still exists
//   - a saved position whose node is gone is reported `stale` (the drawing is out of date),
//     never resurrected
//   - a governed node with no saved position is reported `unpositioned` (falls back to the
//     derived lane layout)
// Layout snapshots are persisted as `workflow-state` resource_versions, so undo/restore
// rides the existing version lineage + checkpoint machinery.
// ---------------------------------------------------------------------------

export interface GraphNodePosition {
  x: number;
  y: number;
}

export interface GraphLayout {
  positions: Record<string, GraphNodePosition>;
  savedAt: string;
}

export interface ReconciledGraphLayout {
  // Positions for nodes that still exist in the projection (governed-wins).
  positions: Record<string, GraphNodePosition>;
  // Saved positions whose backing governed node no longer exists — drawing is stale.
  staleNodeIds: string[];
  // Live governed nodes with no saved position — use the derived lane layout.
  unpositionedNodeIds: string[];
}

function isFinitePosition(value: unknown): value is GraphNodePosition {
  return (
    typeof value === "object" &&
    value !== null &&
    Number.isFinite((value as GraphNodePosition).x) &&
    Number.isFinite((value as GraphNodePosition).y)
  );
}

// Parse a persisted layout snapshot (resource_version.snapshot) defensively.
export function parseGraphLayoutSnapshot(snapshot: Record<string, unknown> | undefined | null): GraphLayout | undefined {
  if (!snapshot || typeof snapshot !== "object") return undefined;
  const rawPositions = (snapshot as { positions?: unknown }).positions;
  if (!rawPositions || typeof rawPositions !== "object") return undefined;
  const positions: Record<string, GraphNodePosition> = {};
  for (const [nodeId, value] of Object.entries(rawPositions as Record<string, unknown>)) {
    if (isFinitePosition(value)) positions[nodeId] = { x: value.x, y: value.y };
  }
  const savedAt = typeof (snapshot as { savedAt?: unknown }).savedAt === "string"
    ? (snapshot as { savedAt: string }).savedAt
    : new Date(0).toISOString();
  return { positions, savedAt };
}

export function reconcileGraphLayout(
  layout: GraphLayout | undefined,
  projection: GraphProjection
): ReconciledGraphLayout {
  const saved = layout?.positions ?? {};
  const currentIds = new Set(projection.nodes.map((node) => node.id));
  const positions: Record<string, GraphNodePosition> = {};
  for (const node of projection.nodes) {
    const savedPosition = saved[node.id];
    if (savedPosition) positions[node.id] = savedPosition;
  }
  const staleNodeIds = Object.keys(saved).filter((nodeId) => !currentIds.has(nodeId));
  const unpositionedNodeIds = projection.nodes.filter((node) => !saved[node.id]).map((node) => node.id);
  return { positions, staleNodeIds, unpositionedNodeIds };
}

// Build the snapshot persisted into a `workflow-state` resource_version. Only finite
// positions are kept, so a malformed drag can never poison the lineage.
export function buildGraphLayoutSnapshot(
  positions: Record<string, GraphNodePosition>,
  now: Date = new Date()
): { positions: Record<string, GraphNodePosition>; savedAt: string } {
  const clean: Record<string, GraphNodePosition> = {};
  for (const [nodeId, value] of Object.entries(positions)) {
    if (isFinitePosition(value)) clean[nodeId] = { x: value.x, y: value.y };
  }
  return { positions: clean, savedAt: now.toISOString() };
}

// Stable resource id for a layout lineage, so successive saves form a version chain (undo)
// rather than orphaned snapshots. Layout is per-user (PRD Batch 12 "per user/scope"): each
// seat arranges its own canvas, so one member can never overwrite another's layout — and a
// viewer saving a cosmetic layout only ever touches its own lineage. Falls back to a shared
// project lineage when no owner is known.
export function graphLayoutResourceId(projectId: string, ownerId?: string): string {
  return ownerId ? `graph-layout:${projectId}:${ownerId}` : `graph-layout:${projectId}`;
}
