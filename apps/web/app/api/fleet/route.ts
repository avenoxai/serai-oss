import { NextResponse, type NextRequest } from "next/server";
import { WebAuthError } from "../../../lib/actor-auth";
import { getFleetDashboard } from "../../../lib/dao/fleet";
import { boundedIntegerParam } from "../../../lib/http-bounds";
import { scopeFromRequest } from "../../../lib/request-scope";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const params = new URL(request.url).searchParams;
  const scope = scopeFromRequest(request);
  try {
    const result = await getFleetDashboard({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: params.get("actorId") ?? undefined,
      staleHours: boundedIntegerParam(params.get("staleHours"), { defaultValue: 24, min: 1, max: 720 })
    });
    return NextResponse.json(result, { status: 200 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    logServerError("Failed to load fleet dashboard", error);
    return NextResponse.json({ error: "Unable to load fleet dashboard." }, { status: 400 });
  }
}
