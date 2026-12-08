import { isBoardEnabled } from "./availability";
import { NextResponse } from "next/server";
import { authorizeWebViewer, WebAuthError } from "@/lib/actor-auth";
import { getRequestDbClient } from "@/lib/request-context";
import { scopeFromRequest } from "@/lib/request-scope";
import { loadRuntimeStoreSnapshot } from "@/lib/runtime-store";
import { requireWebScope } from "@/lib/scope-resolver";
import { buildLocalAttentionItems as buildAttentionItems, buildLocalBoardSnapshot } from "./adapter";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (!isBoardEnabled()) return NextResponse.json({ error: "Not found." }, { status: 404 });
  try {
    const requested = scopeFromRequest(request);
    const params = new URL(request.url).searchParams;
    const db = await getRequestDbClient();
    const scope = await requireWebScope(db, requested);
    const store = await loadRuntimeStoreSnapshot(scope, {
      sections: ["kernel", "execution", "approvals", "capabilities", "skills", "worklog", "receipts", "retrieval"]
    });
    const dataset = store.snapshot();
    await authorizeWebViewer(db, dataset, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      requestedActorId: params.get("actorId") ?? undefined
    });
    const boardScope = { workspaceId: scope.workspaceId, projectId: scope.projectId };
    const attention = await buildAttentionItems(store, boardScope);
    return NextResponse.json(buildLocalBoardSnapshot(store, boardScope, {
      source: db.kind === "supabase" ? "supabase" : "demo",
      attention
    }));
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    logServerError("[board route] failed to load operator board", error);
    return NextResponse.json({ error: "Failed to load operator board." }, { status: 500 });
  }
}
