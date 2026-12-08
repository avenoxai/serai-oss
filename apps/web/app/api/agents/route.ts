import { NextResponse } from "next/server";
import { getAgentsDashboard } from "../../../lib/dao/agents";
import { boundedIntegerParam } from "../../../lib/http-bounds";
import { logServerError } from "@/lib/server-log";

// Lists the agents connected (claimed) into the caller's workspace for the "Connect an agent"
// panel. Never returns token or claim-code hashes.
export async function GET(request: Request) {
  const url = new URL(request.url);
  const workspaceId = url.searchParams.get("workspaceId") ?? undefined;
  const result = await getAgentsDashboard({
    workspaceId,
    limit: boundedIntegerParam(url.searchParams.get("limit"), { defaultValue: 200, min: 1, max: 1000 })
  });
  if (result.kind === "error") {
    if (
      result.status === 401 ||
      result.status === 403 ||
      result.message === "Authentication required."
    ) {
      return NextResponse.json(
        { error: result.message },
        { status: result.status ?? 401 }
      );
    }
    logServerError("[agents] failed", result.message);
    return NextResponse.json({ error: "Failed to load connected agents." }, { status: 503 });
  }
  return NextResponse.json({ data: result.data });
}
