import { NextResponse, type NextRequest } from "next/server";
import { getDocumentGraph, getDocumentLocalGraph } from "../../../../lib/dao/documents";
import { WebAuthError } from "../../../../lib/actor-auth";
import { boundedIntegerParam } from "../../../../lib/http-bounds";
import { withServerTiming } from "../../../../lib/performance/server-timing";
import { scopeFromRequest } from "../../../../lib/request-scope";

export const dynamic = "force-dynamic";

// The audience-gated note-link graph for the viewer. Nodes/edges narrow to what the viewer can see
// and can never widen. focusDocumentId is echoed back only when it resolves to a visible document.
// With `local=1` + a focus, returns the neighborhood subgraph (BFS to `depth`) instead of the full graph.
function clampGraphResult<T extends { nodes: Array<{ id: string }>; edges: Array<{ source: string; target: string }>; truncated: boolean }>(
  graph: T,
  limit: number
): T {
  const nodes = graph.nodes.slice(0, limit);
  const kept = new Set(nodes.map((node) => node.id));
  const edges = graph.edges.filter((edge) => kept.has(edge.source) && kept.has(edge.target)).slice(0, limit);
  return {
    ...graph,
    nodes,
    edges,
    truncated: graph.truncated || graph.nodes.length > limit || graph.edges.length > edges.length
  };
}

export async function GET(request: NextRequest) {
  return withServerTiming("documents_graph", async () => {
    const params = new URL(request.url).searchParams;
    const scope = scopeFromRequest(request);
    const workspaceId = scope.workspaceId;
    const projectId = scope.projectId;
    const focusDocumentId = params.get("focusDocumentId") ?? undefined;
    const limit = boundedIntegerParam(params.get("limit"), { defaultValue: 200, min: 1, max: 1000 });
    try {
      if (params.get("local") === "1" && focusDocumentId) {
        const depthRaw = Number.parseInt(params.get("depth") ?? "", 10);
        const result = await getDocumentLocalGraph({
          workspaceId,
          projectId,
          focusDocumentId,
          depth: Number.isFinite(depthRaw) ? depthRaw : undefined
        });
        return NextResponse.json(clampGraphResult(result, limit), { status: 200 });
      }
      const result = await getDocumentGraph({ workspaceId, projectId, focusDocumentId });
      return NextResponse.json(clampGraphResult(result, limit), { status: 200 });
    } catch (error) {
      if (error instanceof WebAuthError) {
        return NextResponse.json({ error: error.message }, { status: error.status });
      }
      // Gating throws are WebAuthError (above); a missing/forbidden focus returns 200 with an empty
      // graph (no throw). So this path is a genuinely-unexpected store/config fault — a server error,
      // not a bad request. Return a STATIC message so internal details (e.g. a data-source
      // misconfiguration string) are never echoed to the client.
      return NextResponse.json({ error: "Failed to build the document graph." }, { status: 500 });
    }
  });
}
