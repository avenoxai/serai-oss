import { NextResponse, type NextRequest } from "next/server";
import { WebAuthError } from "../../../lib/actor-auth";
import { getWorklogDashboard, isWorklogKind, WORKLOG_PAGE_LIMIT, WORKLOG_PAGE_CAP } from "../../../lib/dao/worklog";
import { boundedIntegerParam } from "../../../lib/http-bounds";
import { scopeFromRequest } from "../../../lib/request-scope";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const params = new URL(request.url).searchParams;
  const scope = scopeFromRequest(request);
  const rawKind = params.get("kind");
  try {
    const dashboard = await getWorklogDashboard({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      kind: isWorklogKind(rawKind) ? rawKind : undefined,
      limit: boundedIntegerParam(params.get("limit"), {
        defaultValue: WORKLOG_PAGE_LIMIT,
        min: 1,
        max: WORKLOG_PAGE_CAP
      })
    });
    return NextResponse.json(dashboard, { status: 200 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    logServerError("[worklog] failed", error);
    return NextResponse.json({ error: "Failed to load worklog." }, { status: 500 });
  }
}
