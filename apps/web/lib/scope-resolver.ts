import { cache } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { authorizeWebSession, WebAuthError } from "./actor-auth";
import type { DbClient } from "./db";
import { getVerifiedUserId } from "./request-context";
import { isUuid, normalizeWorkspaceReference, normalizeProjectReference } from "./scope-refs";
import { logServerError } from "./server-log";

export { isUuid, normalizeWorkspaceReference, normalizeProjectReference } from "./scope-refs";

export type ScopeInput = {
  workspaceId?: string;
  projectId?: string | null;
};

export type ResolvedWebScope = {
  source: "demo" | "supabase";
  workspaceId: string;
  projectId?: string;
  ownerId?: string;
  workspaceName?: string;
  workspaceSlug?: string;
  projectName?: string;
  projectSlug?: string;
};

type ScopeError = { error: string };
type WorkspaceRow = { id: string; owner_id: string; slug: string; name: string; created_at?: string };
type ProjectRow = { id: string; owner_id: string; slug: string; name: string; created_at?: string };

function isDefaultWorkspaceReference(value: string | undefined): boolean {
  const normalized = normalizeWorkspaceReference(value);
  return !normalized || normalized === "northwind";
}

function isDefaultProjectReference(value: string | undefined | null): boolean {
  const normalized = normalizeProjectReference(value);
  return value !== null && (!normalized || normalized === "serai");
}

async function getAuthenticatedUserId(client: SupabaseClient): Promise<string | ScopeError> {
  // Deduped per request (shared with the actor-auth wall when both get the same client).
  const userId = await getVerifiedUserId(client);
  if (!userId) return { error: "Authentication required." };
  return userId;
}

// Scope resolution runs Supabase reads whose raw error.message can carry schema/relation/function
// internals. Those flow requireWebScope -> WebAuthError(message) -> the route/envelope error body,
// so they must NEVER reach the client. Log the detail server-side, return a generic message.
function backendScopeError(label: string, error: unknown): ScopeError {
  logServerError(`[scope-resolver] ${label}`, error);
  return { error: "Could not resolve workspace scope." };
}

async function selectWorkspaceByReference(
  client: SupabaseClient,
  reference: string
): Promise<WorkspaceRow | null | ScopeError> {
  const result = await client
    .from("workspaces")
    .select("id, owner_id, slug, name, created_at")
    .eq(isUuid(reference) ? "id" : "slug", reference)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (result.error) return backendScopeError("workspace/project lookup failed", result.error);
  return (result.data as WorkspaceRow | null) ?? null;
}

async function selectFirstWorkspaceForUser(
  client: SupabaseClient,
  userId: string
): Promise<WorkspaceRow | null | ScopeError> {
  const memberResultPromise = client
    .from("workspace_members")
    .select("workspace_id, created_at")
    .eq("user_id", userId)
    .eq("status", "active")
    .order("created_at", { ascending: true })
    .limit(25);
  const ownedResultPromise = Promise.resolve(
    client
      .from("workspaces")
      .select("id, owner_id, slug, name, created_at")
      .eq("owner_id", userId)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle()
  );
  void ownedResultPromise.catch(() => undefined);

  const memberResult = await memberResultPromise;
  if (memberResult.error) return backendScopeError("member workspace lookup failed", memberResult.error);

  const workspaceIds = ((memberResult.data ?? []) as Array<{ workspace_id?: string }>)
    .map((row) => row.workspace_id)
    .filter((value): value is string => Boolean(value));
  if (workspaceIds.length > 0) {
    const workspaceResult = await client
      .from("workspaces")
      .select("id, owner_id, slug, name, created_at")
      .in("id", workspaceIds);
    if (workspaceResult.error) return backendScopeError("member workspace fetch failed", workspaceResult.error);
    const rows = (workspaceResult.data ?? []) as WorkspaceRow[];
    const order = new Map(workspaceIds.map((id, index) => [id, index]));
    const first = rows.sort((left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0))[0];
    if (first) return first;
  }

  const ownedResult = await ownedResultPromise;
  if (ownedResult.error) return backendScopeError("owned workspace lookup failed", ownedResult.error);
  return (ownedResult.data as WorkspaceRow | null) ?? null;
}

async function selectProjectByReference(
  client: SupabaseClient,
  workspaceId: string,
  reference: string
): Promise<ProjectRow | null | ScopeError> {
  const result = await client
    .from("projects")
    .select("id, owner_id, slug, name, created_at")
    .eq("workspace_id", workspaceId)
    .eq(isUuid(reference) ? "id" : "slug", reference)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (result.error) return backendScopeError("workspace/project lookup failed", result.error);
  return (result.data as ProjectRow | null) ?? null;
}

async function selectFirstProject(
  client: SupabaseClient,
  workspaceId: string
): Promise<ProjectRow | null | ScopeError> {
  const result = await client
    .from("projects")
    .select("id, owner_id, slug, name, created_at")
    .eq("workspace_id", workspaceId)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (result.error) return backendScopeError("workspace/project lookup failed", result.error);
  return (result.data as ProjectRow | null) ?? null;
}

// One scope resolution per render per (client, refs). A single hub navigation used to resolve
// the same scope up to three times — the layout's listProjects, the page DAO's
// requireWebScope, and the runtime store's internal resolveScope — each paying 1-4 Supabase
// queries. React cache() memoizes per server request keyed on the client instance plus the
// NORMALIZED primitive refs, so the layout and page segments rendering in parallel share one
// resolution. Distinct clients (every test's fake, every separate request's SSR client) keep
// distinct entries; outside a React request scope (plain unit tests) cache() simply doesn't
// memoize, preserving today's behavior. `projectRef` keeps resolveSupabaseScope's null
// semantics: null = explicitly no project, undefined = default project for the workspace.
const resolveSupabaseScopeMemo = cache(
  (client: SupabaseClient, workspaceRef: string | undefined, projectRef: string | null | undefined) =>
    resolveSupabaseScopeUncached(client, { workspaceId: workspaceRef, projectId: projectRef })
);

export async function resolveSupabaseScope(
  client: SupabaseClient,
  input: ScopeInput = {}
): Promise<Omit<ResolvedWebScope, "source"> | ScopeError> {
  return resolveSupabaseScopeMemo(
    client,
    normalizeWorkspaceReference(input.workspaceId),
    input.projectId === null ? null : normalizeProjectReference(input.projectId)
  );
}

async function resolveSupabaseScopeUncached(
  client: SupabaseClient,
  input: ScopeInput = {}
): Promise<Omit<ResolvedWebScope, "source"> | ScopeError> {
  const workspaceRef = normalizeWorkspaceReference(input.workspaceId);
  const projectRef = input.projectId === null ? undefined : normalizeProjectReference(input.projectId);
  const userIdPromise = getAuthenticatedUserId(client);
  const workspaceByRefPromise = workspaceRef ? selectWorkspaceByReference(client, workspaceRef) : undefined;
  void workspaceByRefPromise?.catch(() => undefined);
  const projectByRefPromise =
    workspaceRef && projectRef && isUuid(workspaceRef) && isUuid(projectRef)
      ? selectProjectByReference(client, workspaceRef, projectRef)
      : undefined;
  void projectByRefPromise?.catch(() => undefined);

  const userId = await userIdPromise;
  if (typeof userId !== "string") return userId;

  let workspace: WorkspaceRow | null | ScopeError = workspaceByRefPromise
    ? await workspaceByRefPromise
    : null;
  if (workspace && "error" in workspace) return workspace;
  if (!workspace && isDefaultWorkspaceReference(input.workspaceId)) {
    workspace = await selectFirstWorkspaceForUser(client, userId);
    if (workspace && "error" in workspace) return workspace;
  }
  if (!workspace) return { error: "Workspace not found." };

  let project: ProjectRow | null | ScopeError = null;
  if (projectRef) {
    project = projectByRefPromise
      ? await projectByRefPromise
      : await selectProjectByReference(client, workspace.id, projectRef);
    if (project && "error" in project) return project;
  }
  if (!project && isDefaultProjectReference(input.projectId)) {
    project = await selectFirstProject(client, workspace.id);
    if (project && "error" in project) return project;
  }
  if (input.projectId && !isDefaultProjectReference(input.projectId) && !project) {
    return { error: "Project not found." };
  }

  return {
    workspaceId: workspace.id,
    projectId: project?.id,
    ownerId: project?.owner_id ?? workspace.owner_id,
    workspaceName: workspace.name,
    workspaceSlug: workspace.slug,
    projectName: project?.name,
    projectSlug: project?.slug
  };
}

export async function resolveWebScope(
  db: DbClient,
  input: ScopeInput = {}
): Promise<ResolvedWebScope | ScopeError> {
  if (db.kind === "demo") {
    return {
      source: "demo",
      workspaceId: input.workspaceId ?? "ws_demo",
      projectId: input.projectId === undefined ? "proj_serai" : input.projectId ?? undefined
    };
  }
  // API middleware deliberately bypasses the presentation gate. Every production web scope
  // resolution therefore carries the workspace-free private-beta wall itself, before the
  // low-level resolver can issue any direct-RLS workspace/project query. Keeping this in
  // resolveWebScope (rather than only in requireWebScope) also protects DAOs that need to
  // return typed errors instead of throwing.
  await authorizeWebSession(db);
  const scope = await resolveSupabaseScope(db.client, input);
  if ("error" in scope) return scope;
  return { source: "supabase", ...scope };
}

export async function requireWebScope(db: DbClient, input: ScopeInput = {}): Promise<ResolvedWebScope> {
  // resolveWebScope owns the session wall; this wrapper only converts a missing/invalid scope
  // into the throwing contract used by route envelopes and server-rendered pages.
  const scope = await resolveWebScope(db, input);
  if (!("error" in scope)) return scope;
  if (scope.error === "Authentication required.") {
    throw new WebAuthError(401, scope.error);
  }
  throw new WebAuthError(403, scope.error);
}
