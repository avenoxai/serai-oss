import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { slugifyProjectName } from "@/lib/dao/projects";
import { boundedIntegerParam } from "@/lib/http-bounds";
import {
  ownerApiErrorResponse,
  readOwnerApiJsonBody,
  recordOwnerApiKeyReceipt,
  requireOwnerApiKey,
  resolveOwnerApiScope
} from "@/lib/owner-api-key-auth";
import {
  bodyScopeTypeError,
  fromDbProjectApiRow,
  toProjectApiRow,
  trimmedScopeValue,
  uniqueProjectSlug,
  type DbProjectApiRow,
  type ProjectApiRow
} from "@/lib/workspace-api-services";
import { logServerError } from "@/lib/server-log";

export const dynamic = "force-dynamic";

function ownerProjectsBackendError(label: string, error: unknown, message: string) {
  logServerError(label, error);
  return NextResponse.json({ error: message }, { status: 400 });
}

export async function GET(request: Request) {
  try {
    const auth = await requireOwnerApiKey(request);
    const url = new URL(request.url);
    const listLimit = boundedIntegerParam(url.searchParams.get("limit"), { defaultValue: 200, min: 1, max: 1000 });
    const scope = await resolveOwnerApiScope(auth, {
      workspaceId: url.searchParams.get("workspaceId") ?? undefined,
      projectId: null
    });

    if (auth.source === "demo") {
      const projects = auth.store
        .snapshot()
        .projects.filter((project) => project.workspaceId === scope.workspaceId)
        .slice(0, listLimit)
        .map(toProjectApiRow);
      return NextResponse.json({ data: { source: "demo", workspaceId: scope.workspaceId, projects } });
    }

    const result = await auth.client
      .from("projects")
      .select("id, workspace_id, owner_id, slug, name, created_at")
      .eq("workspace_id", scope.workspaceId)
      .order("created_at", { ascending: true })
      .limit(listLimit);
    if (result.error) return ownerProjectsBackendError("owner projects list failed", result.error, "Could not list projects.");
    const projects = ((result.data ?? []) as DbProjectApiRow[]).map(fromDbProjectApiRow);
    return NextResponse.json({ data: { source: "supabase", workspaceId: scope.workspaceId, projects } });
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const auth = await requireOwnerApiKey(request);
    const parsed = await readOwnerApiJsonBody(request);
    if (parsed.error) return parsed.error;
    const body = parsed.body as { workspaceId?: string; name?: string; slug?: string };
    // A present non-string scope is refused: read as absent it would resolve the owner's first workspace.
    const scopeError = bodyScopeTypeError({ workspaceId: body.workspaceId });
    if (scopeError) return NextResponse.json({ error: scopeError }, { status: 400 });
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return NextResponse.json({ error: "Project name is required." }, { status: 400 });
    if (body.slug !== undefined && body.slug !== null && typeof body.slug !== "string") {
      return NextResponse.json({ error: "Project slug must be a string." }, { status: 400 });
    }
    const scope = await resolveOwnerApiScope(auth, { workspaceId: trimmedScopeValue(body.workspaceId), projectId: null });

    if (auth.source === "demo") {
      const dataset = auth.store.snapshot();
      const now = new Date().toISOString();
      const slug = uniqueProjectSlug(
        new Set(dataset.projects.filter((project) => project.workspaceId === scope.workspaceId).map((project) => project.slug)),
        trimmedScopeValue(body.slug) || name,
        slugifyProjectName
      );
      const project: ProjectApiRow = toProjectApiRow({
        id: randomUUID(),
        workspaceId: scope.workspaceId,
        ownerId: auth.ownerId,
        slug,
        name,
        createdAt: now
      });
      auth.store.appendProject(project);
      const projectScope = await resolveOwnerApiScope(auth, { workspaceId: scope.workspaceId, projectId: project.id });
      const receipt = await recordOwnerApiKeyReceipt(auth, projectScope, {
        toolName: "owner_api_create_project",
        request: { workspaceId: scope.workspaceId, name, slug },
        output: { project }
      });
      return NextResponse.json({ data: { source: "demo", project }, receipt }, { status: 201 });
    }

    const baseSlug = slugifyProjectName(body.slug?.trim() || name);
    for (let attempt = 0; attempt < 5; attempt++) {
      const slug = attempt === 0 ? baseSlug : `${baseSlug}-${attempt + 1}`;
      const result = await auth.client
        .from("projects")
        .insert({
          workspace_id: scope.workspaceId,
          owner_id: auth.ownerId,
          slug,
          name
        })
        .select("id, workspace_id, owner_id, slug, name, created_at")
        .single();
      if (!result.error && result.data) {
        const project = fromDbProjectApiRow(result.data as DbProjectApiRow);
        const projectScope = await resolveOwnerApiScope(auth, { workspaceId: scope.workspaceId, projectId: project.id });
        const receipt = await recordOwnerApiKeyReceipt(auth, projectScope, {
          toolName: "owner_api_create_project",
          request: { workspaceId: scope.workspaceId, name, slug },
          output: { project }
        });
        return NextResponse.json({ data: { source: "supabase", project }, receipt }, { status: 201 });
      }
      if (result.error?.code !== "23505") {
        if (result.error) logServerError("owner project create failed", result.error);
        return NextResponse.json({ error: "Could not create project." }, { status: 400 });
      }
    }
    return NextResponse.json({ error: "Could not pick a unique slug for that project name." }, { status: 400 });
  } catch (error) {
    return ownerApiErrorResponse(error);
  }
}
