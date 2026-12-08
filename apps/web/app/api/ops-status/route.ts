import { NextResponse } from "next/server";
import { authorizeWebViewer, WebAuthError } from "@/lib/actor-auth";
import { getRequestDbClient } from "@/lib/request-context";
import { scopeFromRequest } from "@/lib/request-scope";
import { loadRuntimeStoreSnapshot } from "@/lib/runtime-store";
import { requireWebScope } from "@/lib/scope-resolver";
import { buildLocalOpsStatus as buildOpsStatus } from "./adapter";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

function observedCommit(): string | undefined {
  return process.env.SERAI_COMMIT?.trim() || process.env.GIT_SHA?.trim() || process.env.VERCEL_GIT_COMMIT_SHA?.trim() || undefined;
}

export async function GET(request: Request) {
  try {
    const requested = scopeFromRequest(request);
    const params = new URL(request.url).searchParams;
    const db = await getRequestDbClient();
    const scope = await requireWebScope(db, requested);
    const store = await loadRuntimeStoreSnapshot(scope, {
      sections: ["kernel", "execution", "receipts", "retrieval"]
    });
    await authorizeWebViewer(db, store.snapshot(), {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      requestedActorId: params.get("actorId") ?? undefined
    });
    const now = new Date().toISOString();
    const rows = await buildOpsStatus(store, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      now,
      serving: { online: true, checkedAt: now, observedCommit: observedCommit() },
      readiness: db.kind === "supabase"
        ? { status: "ready", checkedAt: now, reason: "Authenticated store read succeeded." }
        : { status: "unknown", checkedAt: now, reason: "Demo mode does not probe Supabase readiness." }
    });
    return NextResponse.json({
      source: db.kind === "supabase" ? "supabase" : "demo",
      scope: { workspaceId: scope.workspaceId, projectId: scope.projectId },
      generatedAt: now,
      rows
    });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    logServerError("[ops-status route] failed to load operations status", error);
    return NextResponse.json({ error: "Failed to load operations status." }, { status: 500 });
  }
}
