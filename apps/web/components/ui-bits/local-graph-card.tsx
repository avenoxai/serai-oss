"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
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
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import {
  DIMMED_OPACITY,
  buildAdjacency,
  kindColor,
  sizeForDegree
} from "@/lib/graph/document-graph-view";
import { applyDimWithReuse, mergeNodePositions, type DimEntry } from "@/lib/graph/reconcile";
import { cn } from "@/lib/utils";

// A node as returned by GET /api/documents/graph?...&local=1. Already positioned (x/y) and degree-
// scored by the server, so the card is a thin renderer — no client-side layout.
type LocalGraphNode = {
  id: string;
  path: string;
  title: string;
  kind: string;
  status: string;
  degree: number;
  inDegree: number;
  outDegree: number;
  x: number;
  y: number;
};

type LocalGraphEdge = {
  id: string;
  source: string;
  target: string;
  kind: string;
};

type LocalGraphResponse = {
  source: string;
  nodes: LocalGraphNode[];
  edges: LocalGraphEdge[];
  truncated: boolean;
  focusId?: string;
  depth: number;
};

type GraphRead = {
  targetKey: string;
  requestKey: string;
  graph: LocalGraphResponse | null;
  loading: boolean;
  error: string | null;
};

const DEPTHS = [1, 2, 3] as const;
const DEFAULT_DEPTH = 2;

/**
 * Build the local-graph fetch URL for a focus document at a given BFS depth. Pure so it can be
 * unit-tested without mounting the (hook + ReactFlow) component. `scopeParams` is a pre-built
 * querystring like "workspaceId=ws&projectId=proj"; when empty, no leading "&" is emitted.
 */
export function buildLocalGraphUrl(scopeParams: string, focusId: string, depth: number): string {
  const scope = scopeParams ? `${scopeParams}&` : "";
  return `/api/documents/graph?${scope}local=1&focusDocumentId=${encodeURIComponent(focusId)}&depth=${depth}`;
}

export function LocalGraphCard({ focusId, scopeParams }: { focusId?: string; scopeParams: string }) {
  const router = useRouter();

  // SSR/hydration guard, same idiom as documents-graph-client: next-themes only resolves the real
  // theme on the client, so first paint must match SSR or React throws a hydration error.
  const { resolvedTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const colorMode: "light" | "dark" = mounted && resolvedTheme === "dark" ? "dark" : "light";

  const [depth, setDepth] = useState<number>(DEFAULT_DEPTH);
  const targetKey = JSON.stringify([scopeParams, focusId ?? null]);
  const requestKey = JSON.stringify([scopeParams, focusId ?? null, depth]);
  const [read, setRead] = useState<GraphRead | null>(null);
  // Pending/error state belongs to the exact request, including the render before
  // effect cleanup. Retain same-target nodes only to preserve drag positions across depth changes.
  const graph = read?.targetKey === targetKey ? read.graph : null;
  const currentRead = read?.requestKey === requestKey ? read : null;
  const loading = Boolean(focusId) && (!currentRead || currentRead.loading);
  const error = currentRead?.error ?? null;

  // Hover highlights a note and its direct links; everything else dims. Hover (not click) so a click
  // is free to open the note.
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  // Fetch the neighborhood on focus/depth change with AbortController-on-supersede (mirrors the
  // loadDetail abort discipline in documents-browser): a slow earlier response can never overwrite
  // a newer one, and unmount aborts the in-flight request.
  useEffect(() => {
    if (!focusId) {
      setRead(null);
      return;
    }
    const controller = new AbortController();
    setRead((current) => ({
      targetKey, requestKey,
      graph: current?.targetKey === targetKey ? current.graph : null,
      loading: true, error: null
    }));
    (async () => {
      try {
        const response = await fetch(buildLocalGraphUrl(scopeParams, focusId, depth), {
          signal: controller.signal
        });
        if (!response.ok) {
          const body = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error ?? `Failed to load local graph (${response.status}).`);
        }
        const nextGraph = (await response.json()) as LocalGraphResponse;
        if (controller.signal.aborted) return;
        setRead({ targetKey, requestKey, graph: nextGraph, loading: false, error: null });
      } catch (caught) {
        if (controller.signal.aborted || (caught as Error).name === "AbortError") return;
        setRead({ targetKey, requestKey, graph: null, loading: false, error: (caught as Error).message });
      }
    })();
    return () => controller.abort();
  }, [focusId, depth, scopeParams, targetKey, requestKey]);

  // Memoize on `graph` so a null graph (loading / error / no focus) yields ONE stable empty-array
  // reference instead of a fresh literal per render. Without this, the bare `graph?.nodes ?? []`
  // re-allocated every render, re-ran the `initialNodes` memo, re-fired the setNodes sync effect
  // below, and looped to "Maximum update depth exceeded" the entire time graph stayed null.
  const graphNodes = useMemo(() => graph?.nodes ?? [], [graph]);
  const graphEdges = useMemo(() => graph?.edges ?? [], [graph]);

  // Adjacency index, memoized on edges, so the dim pass is O(1) per node rather than O(E) per tick.
  const adjacency = useMemo(() => buildAdjacency(graphEdges), [graphEdges]);

  const isActive = useCallback(
    (id: string) => !hoveredId || id === hoveredId || (adjacency.get(hoveredId)?.has(id) ?? false),
    [hoveredId, adjacency]
  );

  // Base nodes drive drag positions (cosmetic, client-only). The rendered array below layers
  // hover-dim on top so dragging and highlighting never fight.
  const initialNodes = useMemo<Node[]>(
    () =>
      graphNodes.map((node) => {
        const accent = kindColor(node.kind);
        const isFocus = focusId === node.id;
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
            padding: "4px 8px",
            fontSize: 10,
            width: sizeForDegree(node.degree),
            background: "hsl(var(--card))",
            color: "hsl(var(--card-foreground))",
            boxShadow: isFocus ? `0 0 0 2px ${accent}` : undefined
          }
        } satisfies Node;
      }),
    [graphNodes, focusId]
  );

  const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);

  const syncedNodesRef = useRef(initialNodes);
  useEffect(() => {
    // Preserve the user's drag positions across depth/hover re-renders instead of snapping every
    // node back to the server layout on each initialNodes identity change (the comment above the
    // node builder promised drag survives — this is what makes that true).
    setNodes((current) => mergeNodePositions(current, initialNodes));
    syncedNodesRef.current = initialNodes;
  }, [initialNodes, setNodes]);

  // Apply fresh labels/links immediately, before the useNodesState sync effect catches up.
  const currentNodes = useMemo(
    () => syncedNodesRef.current === initialNodes ? nodes : mergeNodePositions(nodes, initialNodes),
    [nodes, initialNodes]
  );

  // Reuse node identity for nodes whose dim opacity is unchanged, so hovering one node no longer
  // re-renders every node in the card.
  const dimPrevRef = useRef<Map<string, DimEntry>>(new Map());
  const renderedNodes = useMemo<Node[]>(() => {
    const { rendered, next } = applyDimWithReuse(
      currentNodes,
      (id) => (isActive(id) ? 1 : DIMMED_OPACITY),
      dimPrevRef.current
    );
    dimPrevRef.current = next;
    return rendered;
  }, [currentNodes, isActive]);

  const renderedEdges = useMemo<Edge[]>(
    () =>
      graphEdges.map((edge) => {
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
    [graphEdges, hoveredId]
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

  // The neighborhood is "just the focus node" when there are no links to anything else.
  const onlyFocus = graphNodes.length <= 1 && graphEdges.length === 0;

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2 py-3">
        <CardTitle className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          Local graph
        </CardTitle>
        <div className="flex items-center gap-1">
          {DEPTHS.map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={depth === value}
              onClick={() => setDepth(value)}
              disabled={!focusId}
              className={cn(
                "rounded border border-border px-1.5 py-0.5 text-[11px] tabular-nums hover:bg-muted disabled:opacity-50",
                depth === value && "bg-secondary text-secondary-foreground"
              )}
            >
              {value}
            </button>
          ))}
        </div>
      </CardHeader>
      <CardContent className="p-0">
        {!focusId ? (
          <p className="px-4 py-6 text-sm text-muted-foreground">
            Select a document to see its local graph.
          </p>
        ) : error ? (
          <p className="px-4 py-6 text-sm text-rose-600 dark:text-rose-400">{error}</p>
        ) : loading ? (
          <p className="px-4 py-6 text-sm text-muted-foreground">Loading…</p>
        ) : onlyFocus ? (
          <p className="px-4 py-6 text-sm text-muted-foreground">No links.</p>
        ) : (
          <div className="h-[280px] overflow-hidden rounded-b-md border-t border-border bg-card">
            <ReactFlow
              nodes={renderedNodes}
              edges={renderedEdges}
              onNodesChange={onNodesChange}
              onNodeClick={onNodeClick}
              onNodeMouseEnter={onNodeMouseEnter}
              onNodeMouseLeave={onNodeMouseLeave}
              colorMode={colorMode}
              fitView
              nodesConnectable={false}
              deleteKeyCode={null}
              proOptions={{ hideAttribution: true }}
            >
              <Background color="hsl(var(--border))" />
              {/* On-canvas zoom / fit controls, matching the full-page graph (scroll/pinch still work
                  too). showInteractive is off — there is no node interactivity toggle to expose. */}
              <Controls showInteractive={false} position="bottom-right" />
            </ReactFlow>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
