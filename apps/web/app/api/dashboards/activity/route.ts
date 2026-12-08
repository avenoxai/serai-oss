import { NextResponse } from "next/server";
import type { AgentSurface } from "@serai/core";
import { runTimelineRecord } from "@/lib/dao/run-events";
import { boundedIntegerParam, sinceSequenceParam } from "@/lib/http-bounds";
import { dashboardRoute, optionalParam } from "../_lib/envelope";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  // Refused before the envelope resolves scope or authorizes, as the war room snapshot route does:
  // a malformed cursor is not "no cursor", and the answer is fixed text.
  const since = sinceSequenceParam(new URL(request.url).searchParams.get("sinceSequence"));
  if ("error" in since) return NextResponse.json({ error: since.error }, { status: 400 });
  return dashboardRoute(request, (scope, params) =>
    runTimelineRecord({
      ...scope,
      actorId: optionalParam(params.get("actorId")),
      runId: optionalParam(params.get("runId")),
      sessionId: optionalParam(params.get("sessionId")),
      surface: optionalParam(params.get("surface")) as AgentSurface | undefined,
      sinceSequence: since.value,
      limit: boundedIntegerParam(params.get("limit"), { defaultValue: 100, min: 1, max: 500 })
    })
  );
}
