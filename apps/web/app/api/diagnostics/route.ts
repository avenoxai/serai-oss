import { NextResponse, type NextRequest } from "next/server";
import type { AgentSurface } from "@serai/core";
import { WebAuthError } from "../../../lib/actor-auth";
import { diagnosticsRecord } from "../../../lib/dao/diagnostics";
import { boundedIntegerParam } from "../../../lib/http-bounds";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

// T1-17: bundle creation is a durable mutation (bundle row + receipt), so it is a POST
// behind a write-capable role — never a GET that any read-only link can trigger.
export async function POST(request: NextRequest) {
  const params = new URL(request.url).searchParams;
  try {
    const result = await diagnosticsRecord({
      workspaceId: params.get("workspaceId") ?? undefined,
      projectId: params.get("projectId") ?? undefined,
      actorId: params.get("actorId") ?? undefined,
      runId: params.get("runId") ?? undefined,
      sessionId: params.get("sessionId") ?? undefined,
      surface: (params.get("surface") ?? undefined) as AgentSurface | undefined,
      limit: boundedIntegerParam(params.get("limit"), { defaultValue: 100, min: 1, max: 100 })
    });
    return NextResponse.json(result, { status: 200 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    logServerError("[diagnostics] failed", error);
    return NextResponse.json({ error: "Failed to generate diagnostics bundle." }, { status: 500 });
  }
}
