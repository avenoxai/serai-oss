import { NextResponse } from "next/server";
import { readBoundedJsonBody } from "@/lib/http-bounds";
import { getProject, renameProject } from "@/lib/dao/projects";
import { scopeFromRequest } from "@/lib/request-scope";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

function projectErrorResponse(message: string, input: { label: string; fallback: string; status?: number }) {
  if (input.status === 401 || input.status === 403) {
    return NextResponse.json({ error: message }, { status: input.status });
  }
  if (message === "Project not found.") {
    return NextResponse.json({ error: message }, { status: 404 });
  }
  // The scope resolver's refusal of a ?workspaceId= the caller cannot see (or that does not exist).
  // requireWebScope answers it 403 for every other route; here it carries no status of its own.
  if (message === "Workspace not found.") {
    return NextResponse.json({ error: message }, { status: 403 });
  }
  if (message === "Project name is required.") {
    return NextResponse.json({ error: message }, { status: 400 });
  }
  if (/authentication required/i.test(message)) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }
  if (/not authorized/i.test(message)) {
    return NextResponse.json({ error: message }, { status: 403 });
  }
  if (/demo mode/i.test(message)) {
    return NextResponse.json({ error: message }, { status: 400 });
  }

  logServerError(input.label, message);
  return NextResponse.json({ error: input.fallback }, { status: 500 });
}

export async function GET(_request: Request, context: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await context.params;
  const scope = scopeFromRequest(_request);
  const result = await getProject(projectId, { workspaceId: scope.workspaceId });
  if (result.kind === "error") {
    return projectErrorResponse(result.message, {
      label: "[projects.detail.GET] failed",
      fallback: "Failed to load project.",
      status: result.status
    });
  }
  return NextResponse.json({ data: { source: result.kind === "demo" ? "demo" : "supabase", project: result.data } });
}

export async function PATCH(request: Request, context: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await context.params;
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return parsed.error;
  // Valid JSON can still be null or a scalar; treat any non-object like POST /api/workspaces does.
  const body = parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body)
    ? parsed.body as Record<string, unknown>
    : {};
  if (body.name !== undefined && typeof body.name !== "string") {
    return NextResponse.json({ error: "Project name must be a string." }, { status: 400 });
  }
  const name = (body.name ?? "").trim();
  if (!name) {
    return NextResponse.json({ error: "Project name is required." }, { status: 400 });
  }

  // Renaming preserves the stable id (Decision 6). Routes are not allowed to mutate slug, id,
  // workspace_id, or owner_id from this surface — those are durable scope keys.
  const scope = scopeFromRequest(request);
  const result = await renameProject(projectId, name, { workspaceId: scope.workspaceId });
  if (result.kind === "error") {
    return projectErrorResponse(result.message, {
      label: "[projects.detail.PATCH] failed",
      fallback: "Failed to update project.",
      status: result.status
    });
  }
  return NextResponse.json({ data: { source: result.kind === "demo" ? "demo" : "supabase", project: result.data } });
}
