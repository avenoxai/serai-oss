// Shared prelude for the dashboard read models: scope resolution, the global-or-project filter,
// and the small display helpers more than one dashboard uses. The per-dashboard modules import
// from here and never from the "../dashboard" re-export surface, so there is no import cycle.
import { WebAuthError } from "../../actor-auth";
import type { DbClient } from "../../db";
import { resolveWebScope } from "../../scope-resolver";
import { isUuid, normalizeWorkspaceReference, normalizeProjectReference } from "../../scope-refs";
import { applyGlobalOrProjectScope, type DaoResult } from "../scope-kit";

export type Result<T> = DaoResult<T, { status?: number }>;

export type ScopeInput = {
  workspaceId?: string;
  projectId?: string | null;
};

export type Scope = {
  workspaceId: string;
  projectId?: string;
  workspaceName: string;
  workspaceSlug: string;
  projectName?: string;
};

type ScopeLookup = {
  column: "id" | "slug";
  value: string;
};

export const policy = {
  encryption: [
    "Real custody uses env-master-kek: data keys are wrapped by a master key in the hub environment. Supabase Vault and external KMS providers are not implemented. local-dev keys are for development and tests only.",
    "Agents receive scoped excerpts and credential references, not durable plaintext secrets.",
    "Rotations create new key records and preserve old receipt evidence for audit."
  ],
  crew: [
    "Workspace members own access; seat profiles describe the human context only.",
    "Agent registrations are explicit Run As bindings and should be receipt-backed.",
    "Evolution events are append-only and cite receipts when agents propose changes.",
    "In multi-member workspaces, tone injection requires an explicit registration."
  ]
};

export function resolveDashboardWorkspaceLookup(value?: string): ScopeLookup {
  const reference = normalizeWorkspaceReference(value) ?? "northwind";
  return { column: isUuid(reference) ? "id" : "slug", value: reference };
}

export function resolveDashboardProjectLookup(value?: string): ScopeLookup {
  const reference = normalizeProjectReference(value) ?? "serai";
  return { column: isUuid(reference) ? "id" : "slug", value: reference };
}

export function ageMin(iso?: string): number {
  if (!iso) return 0;
  return Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
}

export function preview(value: string, max = 180): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max - 3)}...`;
}

export type LiveDbClient = Extract<DbClient, { kind: "supabase" }>;
export type DashboardScopeError = { error: string; status?: 401 | 403 };

export async function resolveScope(db: DbClient, input: ScopeInput = {}): Promise<Scope | DashboardScopeError> {
  let scope: Awaited<ReturnType<typeof resolveWebScope>>;
  try {
    scope = await resolveWebScope(db, input);
  } catch (error) {
    if (error instanceof WebAuthError) {
      return { error: error.message, status: error.status };
    }
    throw error;
  }
  if ("error" in scope) return scope;
  return {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    workspaceName: scope.workspaceName ?? "Workspace",
    workspaceSlug: scope.workspaceSlug ?? "workspace",
    projectName: scope.projectName
  };
}

export function applyDashboardProjectScope<T extends { or(filter: string): T; eq(column: string, value: string): T }>(
  query: T,
  projectId?: string
): T {
  return applyGlobalOrProjectScope(query, projectId, { unscoped: "all" });
}
