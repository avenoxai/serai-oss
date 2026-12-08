import { randomUUID } from "node:crypto";
import type { SeatRole, WorkspaceMember } from "@serai/core";

export type ApiSourceKind = "demo" | "supabase";

export function apiSourceFromResultKind(kind: "demo" | "ok" | "error"): ApiSourceKind {
  return kind === "demo" ? "demo" : "supabase";
}

export function projectMutationStatusFromMessage(message: string): number {
  return /authentication required/i.test(message)
    ? 401
    : /not found|not authorized|private beta/i.test(message)
      ? 403
      : 400;
}

export interface ProjectApiRow {
  id: string;
  workspaceId: string;
  ownerId: string;
  slug: string;
  name: string;
  createdAt: string;
}

export interface DbProjectApiRow {
  id: string;
  workspace_id: string;
  owner_id: string;
  slug: string;
  name: string;
  created_at: string;
}

export function toProjectApiRow(row: ProjectApiRow): ProjectApiRow {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ownerId: row.ownerId,
    slug: row.slug,
    name: row.name,
    createdAt: row.createdAt
  };
}

export function fromDbProjectApiRow(row: DbProjectApiRow): ProjectApiRow {
  return toProjectApiRow({
    id: row.id,
    workspaceId: row.workspace_id,
    ownerId: row.owner_id,
    slug: row.slug,
    name: row.name,
    createdAt: row.created_at
  });
}

export function uniqueProjectSlug(
  existing: Set<string>,
  preferred: string,
  slugify: (value: string) => string
): string {
  const base = slugify(preferred);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const slug = attempt === 0 ? base : `${base}-${attempt + 1}`;
    if (!existing.has(slug)) return slug;
  }
  const randomId = globalThis.crypto?.randomUUID?.() ?? randomUUID();
  return `${base}-${randomId.slice(0, 8)}`;
}

export function normalizeWorkspaceMemberRole(value: unknown): Exclude<SeatRole, "owner"> {
  const role = typeof value === "string" ? value : "viewer";
  return role === "admin" || role === "editor" || role === "operator" || role === "viewer" ? role : "viewer";
}

/**
 * True only for a role a member can be changed to, spelled exactly. Use it where the role is the
 * thing being written: `normalizeWorkspaceMemberRole` reads a missing or unknown value as "viewer",
 * which on a role change is a demotion nobody asked for.
 */
export function isGrantableWorkspaceMemberRole(value: unknown): value is Exclude<SeatRole, "owner"> {
  return value === "admin" || value === "editor" || value === "operator" || value === "viewer";
}

export function toWorkspaceMemberApiRow(member: WorkspaceMember) {
  return {
    id: member.id,
    workspaceId: member.workspaceId,
    userId: member.userId,
    inviteEmail: member.inviteEmail,
    role: member.role,
    status: member.status,
    invitedBy: member.invitedBy,
    createdAt: member.createdAt,
    updatedAt: member.updatedAt,
    disabledAt: member.disabledAt
  };
}

export type DbWorkspaceMemberApiRow = {
  id: string;
  workspace_id: string;
  user_id?: string | null;
  invite_email?: string | null;
  role: SeatRole;
  status: WorkspaceMember["status"];
  invited_by?: string | null;
  created_at: string;
  updated_at?: string | null;
  disabled_at?: string | null;
};

export function fromDbWorkspaceMemberApiRow(row: DbWorkspaceMemberApiRow): ReturnType<typeof toWorkspaceMemberApiRow> {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    userId: row.user_id ?? undefined,
    inviteEmail: row.invite_email ?? undefined,
    role: row.role,
    status: row.status,
    invitedBy: row.invited_by ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? undefined,
    disabledAt: row.disabled_at ?? undefined
  };
}

export function firstRpcRow(value: unknown): { member?: unknown; receipt?: unknown } {
  if (Array.isArray(value)) return (value[0] ?? {}) as { member?: unknown; receipt?: unknown };
  return (value ?? {}) as { member?: unknown; receipt?: unknown };
}

// Takes `unknown` on purpose: callers pass fields of a request body that TypeScript only casts,
// so a JSON number or array must read as "absent" here instead of throwing on `.trim()`.
export function trimmedScopeValue(value: unknown): string | undefined {
  const trimmed = typeof value === "string" ? value.trim() : undefined;
  return trimmed ? trimmed : undefined;
}

export type WorkspaceProjectScopeInput = {
  workspaceId?: string;
  projectId?: string;
};

export type WorkspaceProjectMutationScopeResult =
  | { kind: "ok"; workspaceId?: string; projectId?: string }
  | { kind: "error"; error: string; status: 400 | 409 };

// null or absent reads as "no body scope"; any other non-string is not a scope.
function isOptionalScopeValue(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === "string";
}

// The one wording of a wrong-typed body scope, shared by the resolver and `bodyScopeTypeError`.
function scopeTypeError(body: { workspaceId?: unknown; projectId?: unknown }): string | undefined {
  if (!isOptionalScopeValue(body.workspaceId)) return "Workspace scope must be a string.";
  if (!isOptionalScopeValue(body.projectId)) return "Project scope must be a string.";
  return undefined;
}

export function resolveWorkspaceProjectMutationScope(
  body: { workspaceId?: unknown; projectId?: unknown },
  requestScope: WorkspaceProjectScopeInput
): WorkspaceProjectMutationScopeResult {
  // The body is untrusted JSON. Refuse a wrong-typed scope rather than reading it as absent,
  // which would fall back to the request scope and act on a scope the caller did not name.
  const typeError = scopeTypeError(body);
  if (typeError) return { kind: "error", error: typeError, status: 400 };
  const bodyWorkspaceId = trimmedScopeValue(body.workspaceId);
  const bodyProjectId = trimmedScopeValue(body.projectId);
  const requestWorkspaceId = trimmedScopeValue(requestScope.workspaceId);
  const requestProjectId = trimmedScopeValue(requestScope.projectId);

  if (bodyWorkspaceId && requestWorkspaceId && bodyWorkspaceId !== requestWorkspaceId) {
    return { kind: "error", error: "Workspace scope mismatch.", status: 409 };
  }

  if (bodyProjectId && requestProjectId && bodyProjectId !== requestProjectId) {
    return { kind: "error", error: "Project scope mismatch.", status: 409 };
  }

  return {
    kind: "ok",
    workspaceId: requestWorkspaceId ?? bodyWorkspaceId,
    projectId: requestProjectId ?? bodyProjectId
  };
}

// A JSON body names its scope with a string or leaves it out (absent or null). Any other value is
// not a scope. Reading it as absent would fall back to the request scope or a default workspace,
// so routes answer it with this message and 400.
export function bodyScopeTypeError(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  return scopeTypeError(body as { workspaceId?: unknown; projectId?: unknown });
}
