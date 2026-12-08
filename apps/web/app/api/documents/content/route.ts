import { NextResponse, type NextRequest } from "next/server";
import { getDocumentDetail } from "../../../../lib/dao/documents";
import { WebAuthError } from "../../../../lib/actor-auth";
import { withServerTiming } from "../../../../lib/performance/server-timing";
import { scopeFromRequest } from "../../../../lib/request-scope";

export const dynamic = "force-dynamic";

// Full content + oversight (backlinks, provenance) for one document, audience-gated to the viewer.
export async function GET(request: NextRequest) {
  return withServerTiming("documents_content", async () => {
    const params = new URL(request.url).searchParams;
    const scope = scopeFromRequest(request);
    const documentId = params.get("documentId");
    if (!documentId) return NextResponse.json({ error: "documentId is required." }, { status: 400 });
    try {
      const result = await getDocumentDetail({
        documentId,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        revisionId: params.get("revisionId") ?? undefined
      });
      return NextResponse.json(result, { status: 200 });
    } catch (error) {
      if (error instanceof WebAuthError) {
        return NextResponse.json({ error: error.message }, { status: error.status });
      }
      // The store gate throws for both not-found and not-visible documents — map both to 404 with a
      // STATIC message. Echoing the raw store message ("not found in scope" vs "not readable by this
      // actor") would let a caller probe whether a forbidden document exists (existence leak).
      return NextResponse.json({ error: "Document not found." }, { status: 404 });
    }
  });
}
