import type { SeatRole } from "@serai/core";
import { NextResponse } from "next/server";
import { authorizeWebViewer, WebAuthError, withWebMutationAuth } from "@/lib/actor-auth";
import { createProject, listProjects, type ProjectRow } from "@/lib/dao/projects";
import { getRequestDbClient } from "@/lib/request-context";
import { scopeFromRequest } from "@/lib/request-scope";
import { loadRuntimeStoreSnapshot } from "@/lib/runtime-store";
import { requireWebScope } from "@/lib/scope-resolver";
import {
  apiSourceFromResultKind,
  projectMutationStatusFromMessage,
  resolveWorkspaceProjectMutationScope,
  trimmedScopeValue
} from "@/lib/workspace-api-services";
import { boundedIntegerParam, readBoundedJsonBody } from "@/lib/http-bounds";

export const dynamic = "force-dynamic";

function projectResponseForRole(project: ProjectRow, role: SeatRole | undefined) {
  if (role !== "viewer") return project;
  return {
    id: project.id,
    workspaceId: project.workspaceId,
    slug: project.slug,
    name: project.name,
    createdAt: project.createdAt
  };
}

export async function GET(request: Request) {
  const requestedScope = scopeFromRequest(request);
  let viewerRole: SeatRole | undefined;
  try {
    const db = await getRequestDbClient();
    // The project picker is a WORKSPACE-scoped read: it lists every project the member can
    // switch to, so it must authorize on workspace membership alone. Resolving the request's
    // project cookie here would 403 the picker whenever that cookie is stale or points at a
    // deleted project — exactly the state the picker exists to get the user out of.
    const scope = await requireWebScope(db, { workspaceId: requestedScope.workspaceId, projectId: null });
    const authStore = await loadRuntimeStoreSnapshot(scope, { sections: ["kernel"] });
    const auth = await authorizeWebViewer(db, authStore.snapshot(), {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId
    });
    viewerRole = auth.viewer.role;
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
  const params = new URL(request.url).searchParams;
  const result = await listProjects({
    workspaceId: requestedScope.workspaceId,
    limit: boundedIntegerParam(params.get("limit"), { defaultValue: 200, min: 1, max: 1000 })
  });
  if (result.kind === "error") {
    return NextResponse.json({ error: result.message }, { status: result.status ?? 400 });
  }
  return NextResponse.json({
    data: {
      source: apiSourceFromResultKind(result.kind),
      projects: result.data.map((project) => projectResponseForRole(project, viewerRole))
    }
  });
}

export async function POST(request: Request) {
  const parsed = await readBoundedJsonBody(request, { maxBytes: 64 * 1024 });
  if (parsed.error) return parsed.error;
  // Valid JSON can still be null or a scalar; treat any non-object as empty.
  const body = (parsed.body && typeof parsed.body === "object" && !Array.isArray(parsed.body) ? parsed.body : {}) as {
    name?: string;
    slug?: string;
    workspaceId?: string;
  };

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) {
    return NextResponse.json({ error: "Project name is required." }, { status: 400 });
  }

  const requestScope = scopeFromRequest(request);
  const scope = resolveWorkspaceProjectMutationScope(body, requestScope);
  if (scope.kind === "error") {
    return NextResponse.json({ error: scope.error }, { status: scope.status });
  }
  // null still reads as "no slug" (derived from the name); any other non-string is refused.
  if (body.slug !== undefined && body.slug !== null && typeof body.slug !== "string") {
    return NextResponse.json({ error: "Project slug must be a string." }, { status: 400 });
  }
  try {
    const db = await getRequestDbClient();
    const resolvedScope = await requireWebScope(db, { workspaceId: scope.workspaceId, projectId: null });
    const authStore = await loadRuntimeStoreSnapshot(resolvedScope, { sections: ["kernel"] });
    await withWebMutationAuth(db, authStore.snapshot(), {
      workspaceId: resolvedScope.workspaceId,
      projectId: resolvedScope.projectId
    });
  } catch (error) {
    if (error instanceof WebAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
  const result = await createProject({
    name,
    slug: trimmedScopeValue(body.slug),
    workspaceId: scope.workspaceId
  });
  if (result.kind === "error") {
    return NextResponse.json(
      { error: result.message },
      { status: result.status ?? projectMutationStatusFromMessage(result.message) }
    );
  }
  return NextResponse.json(
    { data: { source: apiSourceFromResultKind(result.kind), project: result.data } },
    { status: 201 }
  );
}
