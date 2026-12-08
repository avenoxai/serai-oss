import { NextResponse } from "next/server";
import {
  ownerApiErrorResponse,
  readOwnerApiJsonBody,
  recordOwnerApiKeyReceipt,
  requireOwnerApiKey,
  resolveOwnerApiScope
} from "@/lib/owner-api-key-auth";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

function ownerWorkspaceBackendError(label: string, error: unknown, message: string) {
  logServerError(label, error);
  return NextResponse.json({ error: message }, { status: 400 });
}

function toWorkspace(row: { id: string; ownerId: string; slug: string; name: string; createdAt: string }) {
  return {
    id: row.id,
    ownerId: row.ownerId,
    slug: row.slug,
    name: row.name,
    createdAt: row.createdAt
  };
}

export async function GET(request: Request, context: { params: Promise<{ workspaceId: string }> }) {
  try {
    const { workspaceId } = await context.params;
    const auth = await requireOwnerApiKey(request);
    const scope = await resolveOwnerApiScope(auth, { workspaceId, projectId: null });
    return NextResponse.json({ data: { source: auth.source, workspace: scope.workspace ? toWorkspace(scope.workspace) : undefined } });
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ workspaceId: string }> }) {
  try {
    const { workspaceId } = await context.params;
    const auth = await requireOwnerApiKey(request);
    const parsed = await readOwnerApiJsonBody(request);
    if (parsed.error) return parsed.error;
    const body = parsed.body as { name?: string };
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return NextResponse.json({ error: "Workspace name is required." }, { status: 400 });
    const scope = await resolveOwnerApiScope(auth, { workspaceId, projectId: null });

    if (auth.source === "demo") {
      const dataset = auth.store.snapshot();
      const index = dataset.workspaces.findIndex((workspace) => workspace.id === scope.workspaceId);
      if (index < 0) return NextResponse.json({ error: "Workspace not found." }, { status: 404 });
      dataset.workspaces[index] = { ...dataset.workspaces[index]!, name };
      const workspace = toWorkspace(dataset.workspaces[index]!);
      const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
        toolName: "owner_api_rename_workspace",
        request: { workspaceId: scope.workspaceId, name },
        output: { workspace }
      });
      return NextResponse.json({ data: { source: "demo", workspace }, receipt });
    }

    const result = await auth.client
      .from("workspaces")
      .update({ name })
      .eq("id", scope.workspaceId)
      .select("id, owner_id, slug, name, created_at")
      .single();
    if (result.error) return ownerWorkspaceBackendError("owner workspace update failed", result.error, "Could not update workspace.");
    const row = result.data as { id: string; owner_id: string; slug: string; name: string; created_at: string };
    const workspace = toWorkspace({
      id: row.id,
      ownerId: row.owner_id,
      slug: row.slug,
      name: row.name,
      createdAt: row.created_at
    });
    const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
      toolName: "owner_api_rename_workspace",
      request: { workspaceId: scope.workspaceId, name },
      output: { workspace }
    });
    return NextResponse.json({ data: { source: "supabase", workspace }, receipt });
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}
