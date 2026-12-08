"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTheme } from "next-themes";
import { useQueryClient } from "@tanstack/react-query";
import {
  Background,
  Controls,
  MarkerType,
  ReactFlow,
  useNodesState,
  type Edge,
  type Node
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { AlertTriangle, Plus, Radio, Save, Wifi, WifiOff } from "lucide-react";
import type { GraphNode, GraphNodeLane } from "@serai/core";
import type { GraphSnapshot } from "@/lib/dao/graph";
import { useWarRoomRealtime } from "../activity/use-war-room-realtime";
import { GateEditor } from "./gate-editor";
import { useHubScope } from "@/components/app-shell/hub-scope-context";
import { hubKeys } from "@/lib/query/keys";
import { logClientError } from "@/lib/client-error-log";
import {
  initGraphOverlay,
  reduceGraphOverlay,
  toolCallKey,
  type GraphOverlayState
} from "@/lib/graph/overlay";
import { reconcileGraphNodes } from "@/lib/graph/reconcile";
import {
  GraphVersionHeadMergeConflict,
  isGraphVersionHeadPageEnvelope,
  mergeGraphVersionHeads
} from "@/lib/graph/version-head-pages";

// Visual lane order, left → right. Layout is derived (LG1): nodes are placed by lane,
// not authored. Authored layout persistence is a later batch (cosmetic only).
const LANES: GraphNodeLane[] = [
  "identity",
  "connectivity",
  "tools",
  "governance",
  "context",
  "skills",
  "collaboration",
  "audit"
];

const LANE_LABEL: Record<GraphNodeLane, string> = {
  identity: "Identity",
  connectivity: "Connectivity",
  tools: "Tools",
  governance: "Governance",
  context: "Context",
  skills: "Skills",
  collaboration: "Collaboration",
  audit: "Audit"
};

const COLUMN_WIDTH = 240;
const ROW_HEIGHT = 78;

const STATUS_COLOR: Record<string, string> = {
  running: "#2563eb",
  working: "#2563eb",
  succeeded: "#16a34a",
  approved: "#16a34a",
  online: "#16a34a",
  failed: "#dc2626",
  blocked: "#dc2626",
  denied: "#dc2626",
  pending: "#d97706",
  handoff: "#d97706",
  idle: "#64748b"
};

function laneTone(lane: GraphNodeLane): string {
  switch (lane) {
    case "identity":
      return "#6366f1";
    case "connectivity":
      return "#0891b2";
    case "tools":
      return "#7c3aed";
    case "governance":
      return "#d97706";
    case "context":
      return "#0d9488";
    case "skills":
      return "#db2777";
    case "collaboration":
      return "#2563eb";
    case "audit":
      return "#64748b";
    default:
      return "#64748b";
  }
}

// Resolve the live status for a node from the overlay (agents + approvals carry live state).
function nodeStatus(node: GraphNode, overlay: GraphOverlayState): string | undefined {
  if (node.kind === "agent") return overlay.agentStatus[node.entityId];
  if (node.kind === "approval") return overlay.approvalStatus[node.entityId];
  return undefined;
}

function buildFlowNodes(snapshot: GraphSnapshot, overlay: GraphOverlayState): Node[] {
  const rowByLane = new Map<GraphNodeLane, number>();
  const saved = snapshot.layout?.positions ?? {};
  return snapshot.nodes.map((node) => {
    const column = Math.max(0, LANES.indexOf(node.lane));
    const row = rowByLane.get(node.lane) ?? 0;
    rowByLane.set(node.lane, row + 1);
    const live = nodeStatus(node, overlay);
    const accent = live ? STATUS_COLOR[live] ?? laneTone(node.lane) : laneTone(node.lane);
    // Authored layout (Batch 12) wins for position when present; otherwise fall back to the
    // derived lane layout. Position is cosmetic only — it never affects governed state.
    const position = saved[node.id] ?? { x: column * COLUMN_WIDTH, y: row * ROW_HEIGHT };
    return {
      id: node.id,
      position,
      data: { label: `${node.label}${live ? ` · ${live}` : node.status ? ` · ${node.status}` : ""}` },
      draggable: true,
      connectable: false,
      selectable: true,
      style: {
        border: "1px solid hsl(var(--border))",
        borderLeft: `4px solid ${accent}`,
        borderRadius: 8,
        padding: "6px 10px",
        fontSize: 11,
        width: 200,
        background: "hsl(var(--card))",
        color: "hsl(var(--card-foreground))",
        boxShadow: live ? `0 0 0 2px ${accent}33` : undefined
      }
    } satisfies Node;
  });
}

function buildFlowEdges(snapshot: GraphSnapshot, overlay: GraphOverlayState): Edge[] {
  return snapshot.edges.map((edge) => {
    // Theme-neutral default (slate-500): legible on both the light card and the near-black
    // dark card. A concrete hex (not a CSS var) keeps the SVG arrow marker color reliable.
    let stroke = "#64748b";
    let animated = false;
    if (edge.kind === "agent_tool" && edge.label) {
      const actorId = edge.source.startsWith("agent:") ? edge.source.slice("agent:".length) : edge.source;
      const live = overlay.toolCallStatus[toolCallKey(actorId, edge.label)];
      if (live) {
        stroke = STATUS_COLOR[live] ?? stroke;
        animated = live === "running";
      }
    }
    return {
      id: edge.id,
      source: edge.source,
      target: edge.target,
      label: edge.label,
      animated,
      style: { stroke, strokeWidth: animated ? 2 : 1 },
      markerEnd: { type: MarkerType.ArrowClosed, color: stroke }
    } satisfies Edge;
  });
}

type GraphHeadCompletionResult =
  | { status: "complete"; snapshot: GraphSnapshot }
  | { status: "partial" | "cancelled" };

async function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

export async function completeGraphVersionHeads(input: {
  base: GraphSnapshot;
  actorId?: string;
  signal: AbortSignal;
  fetcher?: typeof fetch;
  onRestart?: (snapshot: GraphSnapshot) => void;
}): Promise<GraphHeadCompletionResult> {
  const fetcher = input.fetcher ?? fetch;
  let current = input.base;
  let heads = { ...current.head.resourceVersionHeads };
  let cursor = current.head.resourceVersionHeadsContinuation?.nextCursor;
  let fullRestarts = 0;
  if (current.head.resourceVersionHeadsContinuation?.status !== "incomplete") {
    return current.head.resourceVersionHeadsContinuation?.status === "complete"
      ? { status: "complete", snapshot: current }
      : { status: "partial" };
  }
  if (!cursor) return { status: "partial" };

  while (cursor) {
    if (input.signal.aborted) return { status: "cancelled" };
    const continuationCursor = cursor;
    let response: Response | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const params = new URLSearchParams({
        workspaceId: current.workspaceId,
        projectId: current.projectId,
        cursor: continuationCursor
      });
      if (input.actorId) params.set("actorId", input.actorId);
      try {
        response = await fetcher(`/api/graph/version-heads?${params.toString()}`, { cache: "no-store", signal: input.signal });
      } catch (error) {
        if ((error as Error).name === "AbortError" || input.signal.aborted) return { status: "cancelled" };
        response = undefined;
      }
      if (response !== undefined && response.status !== 429 && response.status !== 503) break;
      if (attempt === 2) return { status: "partial" };
      const retryAfterSeconds = Number(response?.headers.get("Retry-After"));
      const waitMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0
        ? Math.min(250, retryAfterSeconds * 1000)
        : 25 * (attempt + 1);
      await abortableDelay(waitMs, input.signal);
    }
    if (!response || input.signal.aborted) return input.signal.aborted ? { status: "cancelled" } : { status: "partial" };

    let restart = response.status === 409;
    if (!restart) {
      if (!response.ok) return { status: "partial" };
      const page = await response.json();
      if (!isGraphVersionHeadPageEnvelope(page)) return { status: "partial" };
      try {
        heads = mergeGraphVersionHeads(heads, page.resourceVersionHeads);
      } catch (error) {
        if (!(error instanceof GraphVersionHeadMergeConflict)) return { status: "partial" };
        restart = true;
      }
      if (!restart) {
        cursor = page.resourceVersionHeadsContinuation.nextCursor;
        if (page.resourceVersionHeadsContinuation.status === "complete") {
          if (cursor || page.resourceVersionHeadsAuthority.status !== "complete") return { status: "partial" };
          return {
            status: "complete",
            snapshot: {
              ...current,
              head: {
                ...current.head,
                resourceVersionHeads: heads,
                resourceVersionHeadsAuthority: page.resourceVersionHeadsAuthority,
                resourceVersionHeadsContinuation: page.resourceVersionHeadsContinuation
              }
            }
          };
        }
        continue;
      }
    }

    if (fullRestarts >= 2) return { status: "partial" };
    fullRestarts += 1;
    const params = new URLSearchParams({ workspaceId: current.workspaceId, projectId: current.projectId, includeLive: "0" });
    if (input.actorId) params.set("actorId", input.actorId);
    let replacement: Response;
    try {
      replacement = await fetcher(`/api/graph/snapshot?${params.toString()}`, { cache: "no-store", signal: input.signal });
    } catch (error) {
      if ((error as Error).name === "AbortError" || input.signal.aborted) return { status: "cancelled" };
      return { status: "partial" };
    }
    if (!replacement.ok) return { status: "partial" };
    const body = await replacement.json() as { snapshot?: GraphSnapshot };
    if (!body.snapshot) return { status: "partial" };
    current = body.snapshot;
    heads = { ...current.head.resourceVersionHeads };
    cursor = current.head.resourceVersionHeadsContinuation?.nextCursor;
    input.onRestart?.(current);
    if (current.head.resourceVersionHeadsContinuation?.status === "complete") {
      return { status: "complete", snapshot: current };
    }
    if (!cursor) return { status: "partial" };
  }
  return { status: "partial" };
}

export function GraphClient({
  initialSnapshot,
  projectId,
  actorId
}: {
  initialSnapshot: GraphSnapshot;
  projectId: string;
  actorId?: string;
}) {
  // The graph is now editable, so the snapshot is stateful: every governed mutation routes
  // through /api/graph/mutations (the sole write path) and returns a fresh snapshot we
  // reconcile here. The live war-room overlay still streams via Batch 8 realtime.
  const [graph, setGraph] = useState<GraphSnapshot>(initialSnapshot);
  const [conflict, setConflict] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newSourceName, setNewSourceName] = useState("");
  const versionHeadLoadId = useRef(0);
  const versionHeadAbort = useRef<AbortController | null>(null);
  const refetchTarget = useMemo(
    () => ({ workspaceId: initialSnapshot.workspaceId, projectId, actorId }),
    [initialSnapshot.workspaceId, projectId, actorId]
  );
  const currentRefetchTarget = useRef<typeof refetchTarget | null>(null);
  const addingSource = useRef<typeof refetchTarget | null>(null);
  const mutationOwner = useRef<object | null>(null);
  // Commit target ownership before passive cleanup, without letting an abandoned render
  // invalidate the committed graph's callbacks. Returning A after B is a fresh incarnation.
  useLayoutEffect(() => {
    currentRefetchTarget.current = refetchTarget;
    mutationOwner.current = null;
    setBusy(false);
    return () => {
      currentRefetchTarget.current = null;
      mutationOwner.current = null;
    };
  }, [refetchTarget]);

  const queryClient = useQueryClient();
  const scope = useHubScope();
  const dashboardScope = useMemo(
    () => ({ workspaceId: scope.workspaceId ?? "", projectId: scope.projectId }),
    [scope.workspaceId, scope.projectId]
  );
  const invalidateGraphDashboard = useCallback(() => {
    if (!dashboardScope.workspaceId) return;
    void queryClient.invalidateQueries({ queryKey: hubKeys.dashboard(dashboardScope, "graph") });
  }, [dashboardScope, queryClient]);

  const installSnapshot = useCallback((base: GraphSnapshot) => {
    const loadId = ++versionHeadLoadId.current;
    versionHeadAbort.current?.abort();
    const controller = new AbortController();
    versionHeadAbort.current = controller;
    setGraph(base);
    if (base.head.resourceVersionHeadsContinuation?.status === "incomplete"
      && base.head.resourceVersionHeadsContinuation.nextCursor) {
      void completeGraphVersionHeads({
        base,
        actorId,
        signal: controller.signal,
        onRestart: (replacement) => {
          if (loadId === versionHeadLoadId.current) setGraph(replacement);
        }
      }).then((result) => {
        if (result.status === "complete" && loadId === versionHeadLoadId.current) setGraph(result.snapshot);
      }).catch((completionError) => {
        if ((completionError as Error).name !== "AbortError") {
          logClientError("[graph-client] version-head continuation failed", completionError);
        }
      });
    }
  }, [actorId]);

  useEffect(() => {
    installSnapshot(initialSnapshot);
    setConflict(null);
    setError(null);
    return () => {
      versionHeadLoadId.current += 1;
      versionHeadAbort.current?.abort();
    };
  }, [initialSnapshot, installSnapshot, projectId]);

  // Sync React Flow's color mode to the app theme. The CSS-variable overrides in globals.css
  // already pull the canvas into the app palette in both themes; this also flips xyflow's own
  // internals (selection box, handles). Guard with `mounted` so SSR/first paint match (avoids
  // a hydration mismatch) — next-themes resolves the real theme only on the client.
  const { resolvedTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const colorMode: "light" | "dark" = mounted && resolvedTheme === "dark" ? "dark" : "light";

  const { snapshot: live, realtimeHealthy, caughtUp } = useWarRoomRealtime({
    projectId,
    actorId,
    initialSnapshot: initialSnapshot.live
  });

  const overlay = useMemo(
    () => reduceGraphOverlay(live.events, initGraphOverlay(initialSnapshot.head.latestWarRoomSequence)),
    [live.events, initialSnapshot.head.latestWarRoomSequence]
  );

  const computedNodes = useMemo(() => buildFlowNodes(graph, overlay), [graph, overlay]);
  const [nodes, setNodes, onNodesChange] = useNodesState(computedNodes);
  // Re-derive nodes when the snapshot/overlay changes, but PRESERVE the user's current drag
  // positions — a live war-room event must not snap a dragged node back to its lane default.
  useEffect(() => {
    setNodes((current) => reconcileGraphNodes(current, computedNodes));
  }, [computedNodes, setNodes]);
  const edges = useMemo(() => buildFlowEdges(graph, overlay), [graph, overlay]);

  const refetch = useCallback(async () => {
    // A gate save can finish after navigation/unmount and retain the previous onSaved callback.
    if (currentRefetchTarget.current !== refetchTarget) return;
    const loadId = ++versionHeadLoadId.current;
    versionHeadAbort.current?.abort();
    const controller = new AbortController();
    versionHeadAbort.current = controller;
    const isCurrent = () => currentRefetchTarget.current === refetchTarget
      && !controller.signal.aborted && loadId === versionHeadLoadId.current;
    const params = new URLSearchParams({ projectId, includeLive: "0" });
    if (actorId) params.set("actorId", actorId);
    let snapshot: GraphSnapshot;
    try {
      const res = await fetch(`/api/graph/snapshot?${params.toString()}`, { cache: "no-store", signal: controller.signal });
      if (!res.ok || !isCurrent()) return;
      const body = (await res.json()) as { snapshot: GraphSnapshot };
      snapshot = body.snapshot;
    } catch (error) {
      if (isCurrent()) throw error;
      return;
    }
    // A newer dashboard, mutation or refresh owns the graph even when the old transport
    // ignores cancellation or its JSON body finishes after the newer snapshot installs.
    if (isCurrent()) installSnapshot(snapshot);
  }, [projectId, actorId, installSnapshot, refetchTarget]);
  const refetchAndInvalidate = useCallback(async () => {
    await refetch();
    invalidateGraphDashboard();
  }, [refetch, invalidateGraphDashboard]);

  // Every editing gesture funnels through here → POST /api/graph/mutations. On a 409 the
  // client's parentVersionId was stale (an agent changed the node): surface it and reload.
  const mutate = useCallback(
    async (mutationType: string, mutationParams: Record<string, unknown>, target?: { kind?: string; id?: string }, parentVersionId?: string) => {
      // Submitted writes may still commit on the server after navigation. Only their
      // owning committed target may publish completion state to this component.
      const isCurrent = () => currentRefetchTarget.current === refetchTarget;
      if (!isCurrent() || mutationOwner.current) return false;
      const owner = {};
      mutationOwner.current = owner;
      setBusy(true);
      setConflict(null);
      setError(null);
      try {
        const res = await fetch("/api/graph/mutations", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ projectId, actorId, mutationType, params: mutationParams, target, parentVersionId })
        });
        if (!isCurrent()) return false;
        const body = await res.json();
        if (!isCurrent()) return false;
        if (res.status === 409) {
          setConflict(body.error ?? "An agent changed this node — reloaded the latest state.");
          await refetch();
          if (isCurrent()) invalidateGraphDashboard();
          return false;
        }
        if (!res.ok) {
          setError(body.error ?? "Mutation failed.");
          return false;
        }
        installSnapshot(body.snapshot as GraphSnapshot);
        invalidateGraphDashboard();
        return true;
      } catch (e) {
        if (isCurrent()) setError((e as Error).message);
        return false;
      } finally {
        if (mutationOwner.current === owner) {
          mutationOwner.current = null;
          if (isCurrent()) setBusy(false);
        }
      }
    },
    [projectId, actorId, refetch, invalidateGraphDashboard, installSnapshot, refetchTarget]
  );

  // Persist the current (possibly dragged) node positions as a cosmetic layout version.
  const saveLayout = useCallback(async () => {
    const positions: Record<string, { x: number; y: number }> = {};
    for (const node of nodes) positions[node.id] = { x: node.position.x, y: node.position.y };
    await mutate("save_layout", { positions });
  }, [nodes, mutate]);

  const connection = !realtimeHealthy ? "delayed" : caughtUp ? "live" : "catching-up";
  const staleLayoutCount = graph.layout?.staleNodeIds.length ?? 0;

  return (
    <div className="flex min-h-[560px] flex-1 flex-col gap-3">
      <div className="flex items-center justify-between rounded-xl border border-border bg-card shadow px-4 py-2 text-xs text-muted-foreground">
        <div className="flex items-center gap-2">
          {connection === "live" ? (
            <Wifi className="h-4 w-4 text-emerald-600" />
          ) : connection === "catching-up" ? (
            <Radio className="h-4 w-4 text-amber-500" />
          ) : (
            <WifiOff className="h-4 w-4 text-amber-500" />
          )}
          <span className="font-medium text-foreground">
            {connection === "live" ? "Live" : connection === "catching-up" ? "Catching up" : "Delayed"}
          </span>
          <span>
            {graph.nodes.length} nodes · {graph.edges.length} edges · head #{live.latestSequence}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {LANES.map((lane) => (
            <span key={lane} className="flex items-center gap-1">
              <span className="inline-block h-2 w-2 rounded-full" style={{ background: laneTone(lane) }} />
              {LANE_LABEL[lane]}
            </span>
          ))}
        </div>
      </div>

      {conflict && (
        <div className="flex items-center gap-2 rounded-md border border-amber-400 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
          <AlertTriangle className="h-4 w-4" />
          {conflict}
        </div>
      )}
      {error && (
        <div className="rounded-md border border-red-400 bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/40 dark:text-red-300">
          {error}
        </div>
      )}

      <div className="grid flex-1 gap-3 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-h-[520px] overflow-hidden rounded-xl border border-border bg-card shadow">
          <ReactFlow
            nodes={nodes}
            edges={edges}
            onNodesChange={onNodesChange}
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

        <aside className="space-y-4 rounded-xl border border-border bg-card shadow p-4 text-sm">
          <div>
            <h3 className="text-sm font-semibold text-foreground">Edit graph</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              Every change is governed: it writes a receipt, a version, and a war-room event through one envelope.
            </p>
          </div>

          <div className="space-y-2">
            <label className="text-xs font-medium text-foreground">Add context source</label>
            <input
              value={newSourceName}
              onChange={(e) => setNewSourceName(e.target.value)}
              placeholder="e.g. Runbook vault"
              className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs"
            />
            <button
              type="button"
              disabled={busy || newSourceName.trim().length === 0}
              onClick={async () => {
                const submittedName = newSourceName;
                if (currentRefetchTarget.current !== refetchTarget || busy || addingSource.current === refetchTarget || !submittedName.trim()) return;
                addingSource.current = refetchTarget;
                try {
                  const ok = await mutate("register_context_source", { name: submittedName.trim(), type: "manual-upload" });
                  // Keep any next-source draft entered while this request was pending.
                  if (ok && currentRefetchTarget.current === refetchTarget) setNewSourceName((current) => current === submittedName ? "" : current);
                } finally {
                  if (addingSource.current === refetchTarget) addingSource.current = null;
                }
              }}
              className="flex items-center gap-1 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" /> Add source
            </button>
          </div>

          <GateEditor projectId={projectId} actorId={actorId} busy={busy} onSaved={refetchAndInvalidate} onError={setError} />

          <div className="space-y-2 border-t border-border pt-3">
            <label className="text-xs font-medium text-foreground">Layout</label>
            <p className="text-[11px] text-muted-foreground">
              Drag nodes to arrange, then save. Layout is cosmetic — governed state always wins on reload.
            </p>
            <button
              type="button"
              disabled={busy}
              onClick={() => void saveLayout()}
              className="flex items-center gap-1 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" /> Save layout
            </button>
            {staleLayoutCount > 0 && (
              <p className="text-[11px] text-amber-600">
                {staleLayoutCount} saved position{staleLayoutCount === 1 ? "" : "s"} point to objects that no longer exist (ignored).
              </p>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
