import { NextResponse, type NextRequest } from "next/server";
import { WebAuthError } from "../../../../lib/actor-auth";
import {
  GraphVersionHeadPageError,
  graphVersionHeadPageRecord
} from "../../../../lib/dao/graph";
import { GraphVersionHeadCursorError } from "../../../../lib/graph/version-head-cursor";
import { withServerTiming } from "../../../../lib/performance/server-timing";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";
const CONTINUATION_RETRY_AFTER_SECONDS = "1";

function retryableUnavailableResponse() {
  return NextResponse.json(
    { error: "continuation_temporarily_unavailable" },
    { status: 503, headers: { "Retry-After": CONTINUATION_RETRY_AFTER_SECONDS } }
  );
}

export async function GET(request: NextRequest) {
  return withServerTiming("graph_version_heads", async () => {
    const params = new URL(request.url).searchParams;
    const cursor = params.get("cursor")?.trim();
    const workspaceId = params.get("workspaceId")?.trim();
    const projectId = params.get("projectId")?.trim();
    if (!cursor || !workspaceId || !projectId) {
      return NextResponse.json({ error: "invalid_continuation" }, { status: 400 });
    }
    try {
      const page = await graphVersionHeadPageRecord({
        workspaceId,
        projectId,
        actorId: params.get("actorId") ?? undefined,
        cursor,
        signal: request.signal
      });
      return NextResponse.json(page, { status: 200 });
    } catch (error) {
      const shaped = error && typeof error === "object" ? error as Record<string, unknown> : undefined;
      if (error instanceof WebAuthError || (shaped?.name === "WebAuthError" && (shaped.status === 401 || shaped.status === 403))) {
        const authError = error as WebAuthError;
        return NextResponse.json({ error: authError.message }, { status: authError.status });
      }
      if (error instanceof GraphVersionHeadCursorError || shaped?.code === "invalid_continuation") {
        return NextResponse.json({ error: "invalid_continuation" }, { status: 400 });
      }
      if (error instanceof GraphVersionHeadPageError || (shaped?.kind === "stale" || shaped?.kind === "unavailable")) {
        const kind = (error as GraphVersionHeadPageError).kind;
        if (kind === "unavailable") return retryableUnavailableResponse();
        return NextResponse.json(
          { error: "stale_continuation" },
          { status: 409 }
        );
      }
      if ((error instanceof DOMException && error.name === "AbortError") || shaped?.name === "AbortError") {
        return NextResponse.json({ error: "request_cancelled" }, { status: 499 });
      }
      logServerError("[api/graph/version-heads] continuation failed", error);
      return retryableUnavailableResponse();
    }
  });
}
