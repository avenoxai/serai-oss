import { demoDataset } from "@serai/core";
import { authorizeWebSession, WebAuthError } from "../actor-auth";
import { invalidateLayoutShellCache } from "../layout-shell-cache";
import { getRequestDbClient } from "../request-context";
import { isUuid } from "../scope-refs";
import { resolveWebScope } from "../scope-resolver";
import type { DaoResult } from "./scope-kit";
import { logServerError } from "../server-log";

// Project CRUD scoped to the authenticated caller's workspace. Project IDs are stable internal
// UUIDs decoupled from display names (Decision 6) — renaming preserves the id, so committed
// .serai/config.json markers, receipts, hooks, and skill records keep working.

export type Result<T> = DaoResult<T, { status?: number }>;

export type ProjectRow = {
  id: string;
  workspaceId: string;
  ownerId: string;
  slug: string;
  name: string;
  createdAt: string;
};

type DbProjectRow = {
  id: string;
  workspace_id: string;
  owner_id: string;
  slug: string;
  name: string;
  created_at: string;
};

type ScopeInput = { workspaceId?: string; limit?: number };

function toCamel(row: DbProjectRow): ProjectRow {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    ownerId: String(row.owner_id),
    slug: String(row.slug),
    name: String(row.name),
    createdAt: String(row.created_at)
  };
}

// Slugify a free-text project name to something the unique (workspace_id, slug) constraint will
// accept. Conservative: lowercase, kebab, max 48 chars, fallback to "project" if user input
// reduces to nothing typeable.
export function slugifyProjectName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-+)|(-+$)/g, "")
    .slice(0, 48);
  return cleaned || "project";
}

function demoProjects(workspaceId?: string, limit = 200): ProjectRow[] {
  const target = workspaceId ?? "ws_demo";
  return demoDataset.projects
    .filter((project) => project.workspaceId === target)
    .slice(0, limit)
    .map((project) => ({
      id: project.id,
      workspaceId: project.workspaceId,
      ownerId: project.ownerId,
      slug: project.slug,
      name: project.name,
      createdAt: project.createdAt
    }));
}

async function authorizeProjectSession(
  db: Extract<Awaited<ReturnType<typeof getRequestDbClient>>, { kind: "supabase" }>
): Promise<{ ownerId: string } | { error: Result<never> }> {
  try {
    const ownerId = await authorizeWebSession(db);
    if (!ownerId) {
      return { error: { kind: "error", message: "Authentication required.", status: 401 } };
    }
    return { ownerId };
  } catch (error) {
    if (error instanceof WebAuthError) {
      return { error: { kind: "error", message: error.message, status: error.status } };
    }
    throw error;
  }
}

export async function listProjects(input: ScopeInput = {}): Promise<Result<ProjectRow[]>> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") {
    return { kind: "demo", reason: db.reason, data: demoProjects(input.workspaceId, input.limit ?? 200) };
  }
  const session = await authorizeProjectSession(db);
  if ("error" in session) return session.error;
  const scope = await resolveWebScope(db, { workspaceId: input.workspaceId, projectId: null });
  if ("error" in scope) return { kind: "error", message: scope.error };

  const result = await db.client
    .from("projects")
    .select("id, workspace_id, owner_id, slug, name, created_at")
    .eq("workspace_id", scope.workspaceId)
    .order("created_at", { ascending: true })
    .limit(input.limit ?? 200);
  if (result.error) {
    // The dashboards/projects route surfaces this through dashboardResultJson, which echoes the
    // message verbatim (no allowlist, unlike the detail route's projectErrorResponse fallback).
    // A raw PostgREST string (relation/permission/schema internals) must never reach the client —
    // log it server-side and return a curated message, mirroring backendScopeError in scope-resolver.
    logServerError("[projects.list] query failed", result.error);
    return { kind: "error", message: "Could not load projects." };
  }
  return {
    kind: "ok",
    data: ((result.data ?? []) as DbProjectRow[]).map(toCamel)
  };
}

export async function getProject(id: string, input: ScopeInput = {}): Promise<Result<ProjectRow>> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") {
    const targetWorkspaceId = input.workspaceId ?? "ws_demo";
    const project = demoDataset.projects.find((entry) => entry.id === id && entry.workspaceId === targetWorkspaceId);
    if (!project) return { kind: "error", message: "Project not found." };
    return {
      kind: "demo",
      reason: db.reason,
      data: {
        id: project.id,
        workspaceId: project.workspaceId,
        ownerId: project.ownerId,
        slug: project.slug,
        name: project.name,
        createdAt: project.createdAt
      }
    };
  }
  const session = await authorizeProjectSession(db);
  if ("error" in session) return session.error;
  const scope = await resolveWebScope(db, { workspaceId: input.workspaceId, projectId: null });
  if ("error" in scope) return { kind: "error", message: scope.error };
  // projects.id is a uuid column: a non-uuid id cannot match a row, and the query would fail with a
  // type error that the route reports as a 500. Answer what the demo store answers for an unknown id.
  if (!isUuid(id)) return { kind: "error", message: "Project not found." };
  const result = await db.client
    .from("projects")
    .select("id, workspace_id, owner_id, slug, name, created_at")
    .eq("id", id)
    .eq("workspace_id", scope.workspaceId)
    .maybeSingle();
  if (result.error) return { kind: "error", message: result.error.message };
  if (!result.data) return { kind: "error", message: "Project not found." };
  return { kind: "ok", data: toCamel(result.data as DbProjectRow) };
}

export interface CreateProjectInput {
  workspaceId?: string;
  name: string;
  slug?: string;
}

export async function createProject(input: CreateProjectInput): Promise<Result<ProjectRow>> {
  const name = input.name.trim();
  if (!name) return { kind: "error", message: "Project name is required." };

  const db = await getRequestDbClient();
  if (db.kind === "demo") {
    return { kind: "error", message: "Demo mode does not persist new projects." };
  }

  const session = await authorizeProjectSession(db);
  if ("error" in session) return session.error;

  const scope = await resolveWebScope(db, { workspaceId: input.workspaceId, projectId: null });
  if ("error" in scope) return { kind: "error", message: scope.error };

  const baseSlug = slugifyProjectName(input.slug ?? name);
  // Try the requested slug first; if it collides, append a short suffix until insert succeeds.
  for (let attempt = 0; attempt < 5; attempt++) {
    const slug = attempt === 0 ? baseSlug : `${baseSlug}-${attempt + 1}`;
    const insert = await db.client
      .from("projects")
      .insert({
        workspace_id: scope.workspaceId,
        owner_id: session.ownerId,
        slug,
        name
      })
      .select("id, workspace_id, owner_id, slug, name, created_at")
      .single();
    if (!insert.error && insert.data) {
      // The layout's picker cache must show the new project immediately, not after the TTL.
      invalidateLayoutShellCache();
      return { kind: "ok", data: toCamel(insert.data as DbProjectRow) };
    }
    // 23505 = unique_violation. Other insert failures are logged and sanitized below.
    if (insert.error?.code !== "23505") {
      // POST /api/projects echoes this message, so log the raw PostgREST text and answer a fixed one.
      if (insert.error) logServerError("[projects.create] insert failed", insert.error);
      return { kind: "error", message: "Could not create project." };
    }
  }
  return { kind: "error", message: "Could not pick a unique slug for that project name." };
}

export async function renameProject(id: string, newName: string, input: ScopeInput = {}): Promise<Result<ProjectRow>> {
  const name = newName.trim();
  if (!name) return { kind: "error", message: "Project name is required." };

  const db = await getRequestDbClient();
  if (db.kind === "demo") {
    return { kind: "error", message: "Demo mode does not persist renames." };
  }
  const session = await authorizeProjectSession(db);
  if ("error" in session) return session.error;
  const scope = await resolveWebScope(db, { workspaceId: input.workspaceId, projectId: null });
  if ("error" in scope) return { kind: "error", message: scope.error };
  if (!isUuid(id)) return { kind: "error", message: "Project not found." };
  // Stable id is preserved across renames (Decision 6); we only touch `name`. Slug and id stay
  // pinned so receipts, hooks, and committed .serai/config.json markers keep resolving.
  const result = await db.client
    .from("projects")
    .update({ name })
    .eq("id", id)
    .eq("workspace_id", scope.workspaceId)
    .select("id, workspace_id, owner_id, slug, name, created_at")
    .single();
  if (result.error) return { kind: "error", message: result.error.message };
  if (!result.data) return { kind: "error", message: "Project not found." };
  // Renames must reach the layout's picker cache immediately, not after the TTL.
  invalidateLayoutShellCache();
  return { kind: "ok", data: toCamel(result.data as DbProjectRow) };
}
