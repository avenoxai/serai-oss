import { NextResponse, type NextRequest } from "next/server";
import { searchDocumentsForViewer } from "../../../../lib/dao/documents";
import { WebAuthError } from "../../../../lib/actor-auth";
import { boundedIntegerParam } from "../../../../lib/http-bounds";
import { withServerTiming } from "../../../../lib/performance/server-timing";
import { scopeFromRequest } from "../../../../lib/request-scope";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

// Quick-switcher / search-pane results, audience-gated. Semantic when a vector backend is present,
// keyword otherwise. Facet syntax (author:/kind:/path:/since:/run:) is honored by the store.
export async function GET(request: NextRequest) {
  return withServerTiming("documents_search", async () => {
    const params = new URL(request.url).searchParams;
    const scope = scopeFromRequest(request);
    const query = params.get("q") ?? "";
    try {
      const result = await searchDocumentsForViewer({
        query,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        maxItems: boundedIntegerParam(params.get("maxItems"), { defaultValue: 20, min: 1, max: 50 })
      });
      return NextResponse.json(result, { status: 200 });
    } catch (error) {
      if (error instanceof WebAuthError) {
        return NextResponse.json({ error: error.message }, { status: error.status });
      }
      logServerError("[documents_search] failed", error);
      return NextResponse.json({ error: "Failed to search documents." }, { status: 500 });
    }
  });
}
