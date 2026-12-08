import { NextResponse } from "next/server";
import {
  ownerApiErrorResponse,
  readOwnerApiJsonBody,
  recordOwnerApiKeyReceipt,
  requireOwnerApiKey,
  resolveOwnerApiScope
} from "@/lib/owner-api-key-auth";
import { logServerError } from "@/lib/server-log";
import { bodyScopeTypeError } from "@/lib/workspace-api-services";

export const dynamic = "force-dynamic";

function ownerProjectBackendError(label: string, error: unknown, message: string) {
  logServerError(label, error);
  return NextResponse.json({ error: message }, { status: 400 });
}

function toProject(row: { id: string; workspaceId: string; ownerId: string; slug: string; name: string; createdAt: string }) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ownerId: row.ownerId,
    slug: row.slug,
    name: row.name,
    createdAt: row.createdAt
  };
}

export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const { projectId } = await context.params;
    const auth = await requireOwnerApiKey(request);
    const url = new URL(request.url);
    const scope = await resolveOwnerApiScope(auth, {
      workspaceId: url.searchParams.get("workspaceId") ?? undefined,
      projectId
    });
    return NextResponse.json({ data: { source: auth.source, project: scope.project ? toProject(scope.project) : undefined } });
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    const { projectId } = await context.params;
    const auth = await requireOwnerApiKey(request);
    const parsed = await readOwnerApiJsonBody(request);
    if (parsed.error) return parsed.error;
    const body = parsed.body as { workspaceId?: string; name?: string };
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return NextResponse.json({ error: "Project name is required." }, { status: 400 });
    const scopeError = bodyScopeTypeError({ workspaceId: body.workspaceId });
    if (scopeError) return NextResponse.json({ error: scopeError }, { status: 400 });
    const scope = await resolveOwnerApiScope(auth, {
      workspaceId: body.workspaceId?.trim() || undefined,
      projectId
    });

    if (auth.source === "demo") {
      const dataset = auth.store.snapshot();
      const index = dataset.projects.findIndex((project) => project.id === scope.projectId && project.workspaceId === scope.workspaceId);
      if (index < 0) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      dataset.projects[index] = { ...dataset.projects[index]!, name };
      const project = toProject(dataset.projects[index]!);
      const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
        toolName: "owner_api_rename_project",
        request: { workspaceId: scope.workspaceId, projectId: scope.projectId, name },
        output: { project }
      });
      return NextResponse.json({ data: { source: "demo", project }, receipt });
    }

    const result = await auth.client
      .from("projects")
      .update({ name })
      .eq("id", scope.projectId)
      .eq("workspace_id", scope.workspaceId)
      .select("id, workspace_id, owner_id, slug, name, created_at")
      .single();
    if (result.error) return ownerProjectBackendError("owner project update failed", result.error, "Could not update project.");
    const row = result.data as { id: string; workspace_id: string; owner_id: string; slug: string; name: string; created_at: string };
    const project = toProject({
      id: row.id,
      workspaceId: row.workspace_id,
      ownerId: row.owner_id,
      slug: row.slug,
      name: row.name,
      createdAt: row.created_at
    });
    const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
      toolName: "owner_api_rename_project",
      request: { workspaceId: scope.workspaceId, projectId: scope.projectId, name },
      output: { project }
    });
    return NextResponse.json({ data: { source: "supabase", project }, receipt });
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}
