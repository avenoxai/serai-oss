import { NextResponse, type NextRequest } from "next/server";
import { warRoomSnapshotRecord } from "../../../../lib/dao/war-room";
import { WebAuthError } from "../../../../lib/actor-auth";
import { boundedIntegerParam, sinceSequenceParam } from "../../../../lib/http-bounds";
import { scopeFromRequest } from "../../../../lib/request-scope";
import { logServerError } from "@/lib/server-log";
import { authenticateWebRoute } from "@/lib/web-route-auth";

export const dynamic = "force-dynamic";

function domainErrorResponse(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code?: unknown }).code) : undefined;
  if (code === "23505" || /duplicate key value violates unique constraint/i.test(message)) {
    return NextResponse.json({ error: "Resource conflict." }, { status: 409 });
  }
  if (message === "Project not found." || message === "Workspace not found.") {
    return NextResponse.json({ error: message }, { status: 400 });
  }
  return undefined;
}

export async function GET(request: NextRequest) {
  const authError = await authenticateWebRoute();
  if (authError) return authError;
  const params = new URL(request.url).searchParams;
  const scope = scopeFromRequest(request);
  const since = sinceSequenceParam(params.get("sinceSequence"));
  if ("error" in since) return NextResponse.json({ error: since.error }, { status: 400 });
  try {
    const result = await warRoomSnapshotRecord({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: params.get("actorId") ?? undefined,
      sinceSequence: since.value,
      maxEvents: boundedIntegerParam(params.get("maxEvents"), { defaultValue: 250, min: 1, max: 1000 })
    });
    return NextResponse.json(result, { status: 200 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    const domain = domainErrorResponse(error);
    if (domain) return domain;
    logServerError("[war_room_snapshot] failed", error);
    return NextResponse.json({ error: "Unable to load war room snapshot." }, { status: 500 });
  }
}
