import { NextResponse, type NextRequest } from "next/server";
import type { AgentSurface } from "@serai/core";
import { WebAuthError } from "../../../../lib/actor-auth";
import { runTimelineRecord } from "../../../../lib/dao/run-events";
import { boundedIntegerParam, sinceSequenceParam } from "../../../../lib/http-bounds";
import { scopeFromRequest } from "../../../../lib/request-scope";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const params = new URL(request.url).searchParams;
  const scope = scopeFromRequest(request);
  const since = sinceSequenceParam(params.get("sinceSequence"));
  if ("error" in since) return NextResponse.json({ error: since.error }, { status: 400 });
  try {
    const result = await runTimelineRecord({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: params.get("actorId") ?? undefined,
      runId: params.get("runId") ?? undefined,
      sessionId: params.get("sessionId") ?? undefined,
      surface: (params.get("surface") ?? undefined) as AgentSurface | undefined,
      sinceSequence: since.value,
      limit: boundedIntegerParam(params.get("limit"), { defaultValue: 100, min: 1, max: 100 })
    });
    return NextResponse.json(result, { status: 200 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    logServerError("[runs.timeline] failed", error);
    return NextResponse.json({ error: "Failed to load run timeline." }, { status: 500 });
  }
}
