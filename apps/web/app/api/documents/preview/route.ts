import { NextResponse, type NextRequest } from "next/server";
import { getDocumentPreview } from "../../../../lib/dao/documents";
import { WebAuthError } from "../../../../lib/actor-auth";
import { scopeFromRequest } from "../../../../lib/request-scope";

export const dynamic = "force-dynamic";

// Short gated excerpt for the link hover-preview. Resolves ?path= (or ?documentId=) to a document
// VISIBLE to the viewer. NOTE: this is api/documents/preview — distinct from the unrelated
// api/agents/preview route. Any miss (not found OR not readable) returns the SAME static 404 the
// content route uses, so the popover cannot distinguish a forbidden target from a missing one.
export async function GET(request: NextRequest) {
  const params = new URL(request.url).searchParams;
  const scope = scopeFromRequest(request);
  const path = params.get("path") ?? undefined;
  const documentId = params.get("documentId") ?? undefined;
  if (!path && !documentId) {
    return NextResponse.json({ error: "path or documentId is required." }, { status: 400 });
  }
  try {
    const result = await getDocumentPreview({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      path,
      documentId
    });
    return NextResponse.json(result, { status: 200 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    // Static 404 for not-found AND not-visible — identical to the content route (no existence leak).
    return NextResponse.json({ error: "Document not found." }, { status: 404 });
  }
}
