import { NextResponse, type NextRequest } from "next/server";
import { graphSnapshotRecord } from "../../../../lib/dao/graph";
import { WebAuthError } from "../../../../lib/actor-auth";
import { withServerTiming } from "../../../../lib/performance/server-timing";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

// Read-only, scoped, viewer-redacted derived graph snapshot. There is no write verb on
// this route in Batch 9 — editing arrives in Batch 11 via /api/graph/mutations.
export async function GET(request: NextRequest) {
  return withServerTiming("graph_snapshot", async () => {
    const params = new URL(request.url).searchParams;
    const includeLive = params.get("includeLive") !== "0";
    try {
      const result = await graphSnapshotRecord({
        workspaceId: params.get("workspaceId") ?? undefined,
        projectId: params.get("projectId") ?? undefined,
        actorId: params.get("actorId") ?? undefined,
        includeLive
      });
      return NextResponse.json(result, { status: 200 });
    } catch (error) {
      if (error instanceof WebAuthError) {
        return NextResponse.json({ error: error.message }, { status: error.status });
      }
      // Do NOT reflect raw store/SQL error text (table/column/constraint/SQLSTATE/RLS) to the
      // client. Store hydration runs before the viewer authorization gate, so any authenticated
      // caller could otherwise trigger a hydration error and read raw backend internals. Log the
      // detail server-side and return a generic message (mirrors documents/route.ts).
      logServerError("[api/graph/snapshot] snapshot failed", error);
      return NextResponse.json({ error: "Request failed." }, { status: 400 });
    }
  });
}
