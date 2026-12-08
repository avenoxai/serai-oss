import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { slugifyWorkspaceName } from "@/lib/dao/workspaces";
import { boundedIntegerParam } from "@/lib/http-bounds";
import {
  ownerApiErrorResponse,
  readOwnerApiJsonBody,
  recordOwnerApiKeyReceipt,
  requireOwnerApiKey,
  resolveOwnerApiScope
} from "@/lib/owner-api-key-auth";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

function ownerWorkspacesBackendError(label: string, error: unknown, message: string) {
  logServerError(label, error);
  return NextResponse.json({ error: message }, { status: 400 });
}

function workspaceRow(row: { id: string; slug: string; name: string; ownerId: string; createdAt: string }) {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    ownerId: row.ownerId,
    createdAt: row.createdAt
  };
}

function uniqueDemoSlug(existing: Set<string>, preferred: string): string {
  const base = slugifyWorkspaceName(preferred);
  for (let attempt = 0; attempt < 10; attempt++) {
    const slug = attempt === 0 ? base : `${base}-${attempt + 1}`;
    if (!existing.has(slug)) return slug;
  }
  return `${base}-${randomUUID().slice(0, 8)}`;
}

export async function GET(request: Request) {
  try {
    const auth = await requireOwnerApiKey(request);
    const listLimit = boundedIntegerParam(new URL(request.url).searchParams.get("limit"), { defaultValue: 200, min: 1, max: 1000 });
    if (auth.source === "demo") {
      const dataset = auth.store.snapshot();
      const memberWorkspaceIds = new Set(
        dataset.members
          .filter((member) => member.userId === auth.ownerId && member.status === "active")
          .map((member) => member.workspaceId)
      );
      const workspaces = dataset.workspaces
        .filter((workspace) => workspace.ownerId === auth.ownerId || memberWorkspaceIds.has(workspace.id))
        .slice(0, listLimit)
        .map(workspaceRow);
      return NextResponse.json({ data: { source: "demo", workspaces } });
    }

    const result = await auth.client
      .from("workspaces")
      .select("id, owner_id, slug, name, created_at")
      .order("created_at", { ascending: true })
      .limit(listLimit);
    if (result.error) return ownerWorkspacesBackendError("owner workspaces list failed", result.error, "Could not list workspaces.");
    const workspaces = ((result.data ?? []) as Array<{ id: string; owner_id: string; slug: string; name: string; created_at: string }>).map(
      (row) =>
        workspaceRow({
          id: row.id,
          ownerId: row.owner_id,
          slug: row.slug,
          name: row.name,
          createdAt: row.created_at
        })
    );
    return NextResponse.json({ data: { source: "supabase", workspaces } });
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const auth = await requireOwnerApiKey(request);
    const parsed = await readOwnerApiJsonBody(request);
    if (parsed.error) return parsed.error;
    const body = parsed.body as { name?: string; slug?: string };
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return NextResponse.json({ error: "Workspace name is required." }, { status: 400 });
    if (body.slug !== undefined && body.slug !== null && typeof body.slug !== "string") {
      return NextResponse.json({ error: "Workspace slug must be a string." }, { status: 400 });
    }
    const preferredSlug = body.slug?.trim() || name;

    if (auth.source === "demo") {
      const dataset = auth.store.snapshot();
      const now = new Date().toISOString();
      const workspace = {
        id: randomUUID(),
        ownerId: auth.ownerId,
        slug: uniqueDemoSlug(new Set(dataset.workspaces.map((item) => item.slug)), preferredSlug),
        name,
        createdAt: now
      };
      const defaultProject = {
        id: randomUUID(),
        workspaceId: workspace.id,
        ownerId: auth.ownerId,
        slug: "default",
        name: "Default Project",
        createdAt: now
      };
      dataset.workspaces.push(workspace);
      dataset.members.push({
        id: randomUUID(),
        workspaceId: workspace.id,
        userId: auth.ownerId,
        role: "owner",
        status: "active",
        createdAt: now
      });
      auth.store.appendProject(defaultProject);
      const scope = await resolveOwnerApiScope(auth, { workspaceId: workspace.id, projectId: defaultProject.id });
      const output = { workspace, defaultProject };
      const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
        toolName: "owner_api_create_workspace",
        request: { name, slug: workspace.slug },
        output
      });
      return NextResponse.json({ data: { source: "demo", ...output }, receipt }, { status: 201 });
    }

    const slug = slugifyWorkspaceName(preferredSlug);
    const result = await auth.client.rpc("create_workspace_with_default_project", {
      p_name: name,
      p_slug: slug
    });
    if (result.error) {
      logServerError("owner workspace create failed", result.error);
      if (result.error.code === "23505") {
        return NextResponse.json({ error: "Workspace slug already exists." }, { status: 409 });
      }
      return NextResponse.json({ error: "Could not create workspace." }, { status: 400 });
    }
    const row = Array.isArray(result.data) ? result.data[0] : result.data;
    if (!row) return NextResponse.json({ error: "Could not create workspace." }, { status: 400 });

    const workspace = workspaceRow({
      id: String(row.workspace_id),
      ownerId: String(row.owner_id ?? auth.ownerId),
      slug: String(row.workspace_slug),
      name: String(row.workspace_name),
      createdAt: String(row.workspace_created_at)
    });
    const defaultProject = {
      id: String(row.project_id),
      slug: String(row.project_slug),
      name: String(row.project_name)
    };
    const scope = await resolveOwnerApiScope(auth, { workspaceId: workspace.id, projectId: defaultProject.id });
    const output = { workspace, defaultProject };
    const receipt = await recordOwnerApiKeyReceipt(auth, scope, {
      toolName: "owner_api_create_workspace",
      request: { name, slug },
      output
    });
    return NextResponse.json({ data: { source: "supabase", ...output }, receipt }, { status: 201 });
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}
