import { NextResponse, type NextRequest } from "next/server";
import { authorizeDocumentWrite, saveDocument, saveDocumentFrontmatter, SourceManagedDocumentError } from "../../../lib/dao/documents";
import { authorizeWebSession, WebAuthError } from "../../../lib/actor-auth";
import { readBoundedJsonBody } from "../../../lib/http-bounds";
import { getRequestDbClient } from "../../../lib/request-context";
import { scopeFromRequest } from "../../../lib/request-scope";
import { resolveWorkspaceProjectMutationScope } from "../../../lib/workspace-api-services";

export const dynamic = "force-dynamic";
const DOCUMENT_SAVE_BODY_MAX_BYTES = 1024 * 1024;

// In-browser authoring. POST creates (no documentId) or updates (with documentId) a document. The
// write is attributed to the viewer's owned seat; the store fails closed if that seat lacks write
// access. Pass parentRevisionId when editing to get optimistic-concurrency (stale-write) protection.
// A `frontmatterEdit` body (with documentId) applies a structured frontmatter change server-side
// instead of replacing content wholesale.
export async function POST(request: NextRequest) {
  // Authorization comes before body-shape validation. The session wall needs nothing from the body,
  // so it runs before the body is read: a caller who is not signed in (or is outside the private
  // beta) gets 401/403 whatever they sent.
  try {
    await authorizeWebSession(await getRequestDbClient());
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Save failed." }, { status: 400 });
  }

  const parsed = await readBoundedJsonBody(request, { maxBytes: DOCUMENT_SAVE_BODY_MAX_BYTES });
  if (parsed.error) return parsed.error;
  // Valid JSON can still be null or a scalar; treat any non-object as empty.
  const body = (parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body)
    ? parsed.body
    : {}) as {
    workspaceId?: string;
    projectId?: string;
    documentId?: string;
    parentRevisionId?: string;
    path?: string;
    title?: string;
    content?: string;
    frontmatterEdit?: { set?: Record<string, unknown>; remove?: string[] };
  };

  try {
    const scope = resolveWorkspaceProjectMutationScope(
      {
        workspaceId: body.workspaceId,
        projectId: body.projectId
      },
      scopeFromRequest(request)
    );
    if (scope.kind === "error") return NextResponse.json({ error: scope.error }, { status: scope.status });

    // The scope wall (membership and a write-capable role) needs the scope the body names, so it
    // runs as soon as that scope is known and before any other field of the body is judged.
    await authorizeDocumentWrite({ workspaceId: scope.workspaceId, projectId: scope.projectId });

    if (body.frontmatterEdit) {
      if (!body.documentId) {
        return NextResponse.json({ error: "A frontmatter edit requires a documentId." }, { status: 400 });
      }
      const result = await saveDocumentFrontmatter({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        documentId: body.documentId,
        parentRevisionId: body.parentRevisionId,
        edit: { set: body.frontmatterEdit.set, remove: body.frontmatterEdit.remove }
      });
      return NextResponse.json(result, { status: result.created ? 201 : 200 });
    }

    if (typeof body.content !== "string") {
      return NextResponse.json({ error: "content is required." }, { status: 400 });
    }
    if (!body.documentId && !body.path) {
      return NextResponse.json({ error: "A new document requires a path." }, { status: 400 });
    }

    const result = await saveDocument({
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      documentId: body.documentId,
      parentRevisionId: body.parentRevisionId,
      path: body.path,
      title: body.title,
      content: body.content
    });
    return NextResponse.json(result, { status: result.created ? 201 : 200 });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SourceManagedDocumentError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    const message = (error as Error).message;
    // Stale-parent / optimistic-concurrency conflicts surface as a 409 so the editor can prompt a
    // reload. The conflict message is safe (it concerns revision ids the client already holds).
    if (/stale|parent revision|conflict/i.test(message)) {
      return NextResponse.json({ error: message, conflict: true }, { status: 409 });
    }
    // Otherwise return a generic failure — do not reflect raw store/SQL error text to the client.
    return NextResponse.json({ error: "Save failed." }, { status: 400 });
  }
}
