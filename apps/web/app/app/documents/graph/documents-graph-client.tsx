"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useTheme } from "next-themes";
import {
  Background,
  Controls,
  MarkerType,
  ReactFlow,
  useNodesState,
  type Edge,
  type Node,
  type NodeMouseHandler
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { AlertTriangle, Search, Unlink } from "lucide-react";
import type { DocumentGraphEdge, DocumentGraphNode } from "@serai/core";
import { DIMMED_OPACITY, buildAdjacency, computeGraphFilter, kindColor, sizeForDegree } from "@/lib/graph/document-graph-view";
import { applyDimWithReuse, type DimEntry } from "@/lib/graph/reconcile";
import { cn } from "@/lib/utils";

type PositionedNode = DocumentGraphNode & { x: number; y: number };

export function DocumentsGraphClient({
  nodes: graphNodes,
  edges: graphEdges,
  truncated,
  focusId
}: {
  nodes: PositionedNode[];
  edges: DocumentGraphEdge[];
  truncated: boolean;
  focusId?: string;
}) {
  const router = useRouter();

  // SSR/hydration guard, copied from the Logic Graph (graph-client.tsx): next-themes resolves the
  // real theme only on the client, so first paint must match SSR or React throws a hydration error.
  const { resolvedTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const colorMode: "light" | "dark" = mounted && resolvedTheme === "dark" ? "dark" : "light";

  // Hover highlights a note and its direct links; everything else dims. Hover (not click) so a click
  // is free to open the note — the Obsidian interaction.
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  // Global-graph filters: a highlight query, a set of hidden kinds (toggled via the legend), and an
  // orphan toggle. Applied via the pure computeGraphFilter so the visible/matched logic is testable.
  const [query, setQuery] = useState("");
  const [hiddenKinds, setHiddenKinds] = useState<ReadonlySet<string>>(new Set());
  const [hideOrphans, setHideOrphans] = useState(false);
  const toggleKind = useCallback(
    (kind: string) =>
      setHiddenKinds((current) => {
        const next = new Set(current);
        if (next.has(kind)) next.delete(kind);
        else next.add(kind);
        return next;
      }),
    []
  );

  const { visibleNodeIds, matchedNodeIds } = useMemo(
    () => computeGraphFilter(graphNodes, graphEdges, { query, hiddenKinds, hideOrphans }),
    [graphNodes, graphEdges, query, hiddenKinds, hideOrphans]
  );

  // Adjacency index, memoized on edges, so the dim pass is O(1) per node rather than O(E) per tick.
  const adjacency = useMemo(() => buildAdjacency(graphEdges), [graphEdges]);

  const isActive = useCallback(
    (id: string) => !hoveredId || id === hoveredId || (adjacency.get(hoveredId)?.has(id) ?? false),
    [hoveredId, adjacency]
  );

  // Base nodes drive drag positions (cosmetic, client-only — NOT persisted in v0). The rendered
  // array below layers hover-dim + focus styling on top so dragging and highlighting never fight.
  const initialNodes = useMemo<Node[]>(
    () =>
      graphNodes.map((node) => {
        const accent = kindColor(node.kind);
        return {
          id: node.id,
          position: { x: node.x, y: node.y },
          data: { label: node.title || node.path, path: node.path },
          draggable: true,
          connectable: false,
          selectable: true,
          style: {
            border: "1px solid hsl(var(--border))",
            borderLeft: `4px solid ${accent}`,
            borderRadius: 8,
            padding: "6px 10px",
            fontSize: 11,
            // Degree-weighted width (sub-linear) so hubs read as hubs; degree is over the gated edge set.
            width: sizeForDegree(node.degree),
            background: "hsl(var(--card))",
            color: "hsl(var(--card-foreground))",
            boxShadow: focusId && node.id === focusId ? `0 0 0 2px ${accent}` : undefined
          }
        } satisfies Node;
      }),
    // graphNodes/focusId are stable per server render; positions then live in component state.
    [graphNodes, focusId]
  );

  const [nodes, , onNodesChange] = useNodesState(initialNodes);

  // Render only the filtered-visible nodes; a node is full-opacity when it both survives the hover
  // highlight and matches the search query (an empty query matches every visible node). Identity is
  // reused for nodes whose opacity didn't change, so hovering one node no longer re-renders the rest.
  const dimPrevRef = useRef<Map<string, DimEntry>>(new Map());
  const renderedNodes = useMemo<Node[]>(() => {
    const visible = nodes.filter((node) => visibleNodeIds.has(node.id));
    const { rendered, next } = applyDimWithReuse(
      visible,
      (id) => (isActive(id) && matchedNodeIds.has(id) ? 1 : DIMMED_OPACITY),
      dimPrevRef.current
    );
    dimPrevRef.current = next;
    return rendered;
  }, [nodes, isActive, visibleNodeIds, matchedNodeIds]);

  const renderedEdges = useMemo<Edge[]>(
    () =>
      graphEdges
        .filter((edge) => visibleNodeIds.has(edge.source) && visibleNodeIds.has(edge.target))
        .map((edge) => {
          const active = !hoveredId || edge.source === hoveredId || edge.target === hoveredId;
          const stroke = "#94a3b8";
          return {
            id: edge.id,
            source: edge.source,
            target: edge.target,
            style: { stroke, strokeWidth: active ? 1.5 : 1, opacity: active ? 1 : DIMMED_OPACITY },
            markerEnd: { type: MarkerType.ArrowClosed, color: stroke }
          } satisfies Edge;
        }),
    [graphEdges, hoveredId, visibleNodeIds]
  );

  const onNodeClick = useCallback<NodeMouseHandler>(
    (_event, node) => {
      const path = (node.data as { path?: string }).path;
      if (path) router.push(`/documents?path=${encodeURIComponent(path)}`);
    },
    [router]
  );

  const onNodeMouseEnter = useCallback<NodeMouseHandler>((_event, node) => setHoveredId(node.id), []);
  const onNodeMouseLeave = useCallback(() => setHoveredId(null), []);

  // Distinct document kinds present, for a compact legend.
  const legendKinds = useMemo(() => Array.from(new Set(graphNodes.map((node) => node.kind))).sort(), [graphNodes]);

  if (graphNodes.length === 0) {
    return (
      <div className="flex min-h-[320px] flex-col items-center justify-center gap-2 rounded-xl border border-border bg-card shadow p-8 text-center text-sm text-muted-foreground">
        <p>No documents yet — nothing to graph.</p>
        <Link href="/documents" className="font-medium text-primary underline underline-offset-2">
          Go to documents
        </Link>
      </div>
    );
  }

  return (
    <div className="flex min-h-[560px] flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card shadow px-4 py-2 text-xs text-muted-foreground">
        <span>
          {visibleNodeIds.size === graphNodes.length
            ? `${graphNodes.length} note${graphNodes.length === 1 ? "" : "s"} · ${graphEdges.length} link${graphEdges.length === 1 ? "" : "s"}`
            : `${visibleNodeIds.size} / ${graphNodes.length} notes shown`}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Highlight notes…"
              aria-label="Highlight notes in the graph"
              className="w-40 rounded-md border border-border bg-background py-1 pl-6 pr-2 text-[11px] outline-none focus:ring-1 focus:ring-ring"
            />
          </div>
          <button
            type="button"
            aria-pressed={hideOrphans}
            onClick={() => setHideOrphans((value) => !value)}
            className={cn(
              "inline-flex items-center gap-1 rounded border border-border px-1.5 py-1 hover:bg-muted",
              hideOrphans && "bg-secondary text-secondary-foreground"
            )}
          >
            <Unlink className="h-3 w-3" /> {hideOrphans ? "Orphans hidden" : "Hide orphans"}
          </button>
          {/* Clickable legend doubles as a kind filter — click a kind to hide/show it. */}
          {legendKinds.map((kind) => {
            const hidden = hiddenKinds.has(kind);
            return (
              <button
                key={kind}
                type="button"
                aria-pressed={!hidden}
                onClick={() => toggleKind(kind)}
                className={cn("flex items-center gap-1 rounded px-1 py-0.5 hover:bg-muted", hidden && "opacity-40 line-through")}
              >
                <span className="inline-block h-2 w-2 rounded-full" style={{ background: kindColor(kind) }} />
                {kind}
              </button>
            );
          })}
        </div>
      </div>

      {truncated && (
        <div className="flex items-center gap-2 rounded-md border border-amber-400 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
          <AlertTriangle className="h-4 w-4" />
          Showing the {graphNodes.length} most-linked notes. Lower-degree documents are hidden.
        </div>
      )}

      <div className="min-h-[520px] flex-1 overflow-hidden rounded-xl border border-border bg-card shadow">
        <ReactFlow
          nodes={renderedNodes}
          edges={renderedEdges}
          onNodesChange={onNodesChange}
          onNodeClick={onNodeClick}
          onNodeMouseEnter={onNodeMouseEnter}
          onNodeMouseLeave={onNodeMouseLeave}
          colorMode={colorMode}
          fitView
          nodesDraggable
          nodesConnectable={false}
          elementsSelectable
          deleteKeyCode={null}
          proOptions={{ hideAttribution: true }}
        >
          <Background color="hsl(var(--border))" />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
    </div>
  );
}
