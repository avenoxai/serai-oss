import {
  createReceipt,
  demoDataset,
  gardenerConfigFromWorkspace,
  hasGovernancePrivilege,
  sha256,
  type ToolCallReceipt
} from "@serai/core";
import { authorizeWebSession, authorizeWebViewer, WebAuthError } from "../actor-auth";
import { invalidateLayoutShellCache } from "../layout-shell-cache";
import { getRequestDbClient } from "../request-context";
import { isUuid } from "../scope-refs";
import { resolveWebScope } from "../scope-resolver";
import { flushRuntimeStore, loadRuntimeStore, loadRuntimeStoreSnapshot } from "../runtime-store";
import { logServerError } from "../server-log";

export type WorkspaceRow = {
  id: string;
  slug: string;
  name: string;
  ownerId: string;
  createdAt: string;
};

export type WorkspaceGardenerSettings = {
  enabled: boolean;
  intervalHours: number;
  maxRecommendations: number;
  repairAdapter: string;
};

export type WorkspaceSettingsResult =
  | { kind: "demo"; reason: "no-supabase-env" | "explicit-demo"; gardener: WorkspaceGardenerSettings }
  | { kind: "ok"; workspace: WorkspaceRow; gardener: WorkspaceGardenerSettings }
  | { kind: "error"; message: string; status?: number };

// The demo variant carries rows for the same reason listProjects does (dao/projects.ts): the
// documented `SERAI_RUNTIME_MODE=demo` path has to render a usable shell, and a payload-less
// demo flag left the workspace picker empty — which made every scoped page refuse with
// "Workspace scope is required." (FE-Q2).
export type WorkspaceListResult =
  | { kind: "demo"; reason: "no-supabase-env" | "explicit-demo"; rows: WorkspaceRow[] }
  | { kind: "ok"; rows: WorkspaceRow[] }
  | { kind: "error"; message: string; status?: number };

function logWorkspaceBackendError(area: string, error: unknown): void {
  logServerError(`[workspaces.${area}] backend failed`, error);
}

/**
 * WEB-1b: the path names the workspace, so the service-role store must not hydrate it until the
 * caller's own RLS-bound resolver can see it. A hidden and a nonexistent workspace get the same 403
 * "Workspace not found."; the id must already be canonical (a slug never hydrated a settings row).
 */
async function workspaceScopeError(
  db: Awaited<ReturnType<typeof getRequestDbClient>>,
  id: string
): Promise<{ kind: "error"; message: string; status?: number } | undefined> {
  let scope: Awaited<ReturnType<typeof resolveWebScope>>;
  try {
    scope = await resolveWebScope(db, { workspaceId: id, projectId: null });
  } catch (error) {
    if (error instanceof WebAuthError) return { kind: "error", message: error.message, status: error.status };
    throw error;
  }
  if ("error" in scope) {
    return { kind: "error", message: scope.error, status: scope.error === "Authentication required." ? 401 : 403 };
  }
  if (scope.workspaceId !== id) return { kind: "error", message: "Workspace not found.", status: 403 };
  return undefined;
}

async function workspaceSessionError(
  db: Awaited<ReturnType<typeof getRequestDbClient>>
): Promise<{ kind: "error"; message: string; status?: number } | undefined> {
  try {
    await authorizeWebSession(db);
    return undefined;
  } catch (error) {
    if (error instanceof WebAuthError) {
      return { kind: "error", message: error.message, status: error.status };
    }
    throw error;
  }
}

function demoWorkspaces(limit = 200): WorkspaceRow[] {
  return demoDataset.workspaces.slice(0, limit).map((workspace) => ({
    id: workspace.id,
    slug: workspace.slug,
    name: workspace.name,
    ownerId: workspace.ownerId,
    createdAt: workspace.createdAt
  }));
}

export async function listWorkspaces(input: { limit?: number } = {}): Promise<WorkspaceListResult> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") {
    return { kind: "demo", reason: db.reason, rows: demoWorkspaces(input.limit ?? 200) };
  }
  try {
    await authorizeWebSession(db);
  } catch (error) {
    if (error instanceof WebAuthError) {
      return { kind: "error", message: error.message, status: error.status };
    }
    throw error;
  }
  const { data, error } = await db.client
    .from("workspaces")
    .select("id, slug, name, owner_id, created_at")
    .order("created_at", { ascending: true })
    .limit(input.limit ?? 200);
  if (error) {
    logWorkspaceBackendError("list", error);
    return { kind: "error", message: "Could not load workspaces.", status: 503 };
  }
  const rows: WorkspaceRow[] = (data ?? []).map((row) => ({
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    ownerId: String(row.owner_id),
    createdAt: String(row.created_at)
  }));
  return { kind: "ok", rows };
}

// ---------------------------------------------------------------------------------------------
// Write paths. Owner-self-serve only — we never let a session client claim a workspace it does
// not own. The default-project auto-provision step (mirror of handle_new_user) is routed through
// the service-role client when available so workspace_members + projects insert atomically even
// if a future schema change tightens the chicken-and-egg RLS check on the freshly-created row.
// ---------------------------------------------------------------------------------------------

export type WorkspaceWriteResult<T> =
  | { kind: "ok"; data: T }
  | { kind: "error"; message: string; status?: number };

export type WorkspaceGardenerUpdateResult = WorkspaceWriteResult<{
  workspace: WorkspaceRow;
  gardener: WorkspaceGardenerSettings;
  receipt: ToolCallReceipt;
}>;

const gardenerInputKeys = new Set(["enabled", "intervalHours", "maxRecommendations", "repairAdapter"]);

function jsonRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function workspaceGardenerSettingsFromRaw(settings: unknown): WorkspaceGardenerSettings {
  const config = gardenerConfigFromWorkspace({ settings: jsonRecord(settings) });
  return {
    enabled: config.enabled,
    intervalHours: config.intervalHours,
    maxRecommendations: config.maxRecommendationsPerPass,
    repairAdapter: config.repairProviderAdapter
  };
}

export function validateWorkspaceGardenerSettings(value: unknown): WorkspaceGardenerSettings | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "gardener must be an object." };
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!gardenerInputKeys.has(key)) return { error: `Unknown gardener setting: ${key}.` };
  }
  if (typeof record.enabled !== "boolean") return { error: "gardener.enabled must be a boolean." };
  const intervalHours = Number(record.intervalHours);
  if (!Number.isFinite(intervalHours) || intervalHours <= 0) {
    return { error: "gardener.intervalHours must be a positive number." };
  }
  const maxRecommendations = Number(record.maxRecommendations);
  if (!Number.isInteger(maxRecommendations) || maxRecommendations < 0) {
    return { error: "gardener.maxRecommendations must be a non-negative integer." };
  }
  if (typeof record.repairAdapter !== "string" || !record.repairAdapter.trim()) {
    return { error: "gardener.repairAdapter must be a non-empty string." };
  }
  return {
    enabled: record.enabled,
    intervalHours,
    maxRecommendations,
    repairAdapter: record.repairAdapter.trim()
  };
}

function persistedGardenerSettings(input: WorkspaceGardenerSettings): Record<string, unknown> {
  return {
    enabled: input.enabled,
    intervalHours: input.intervalHours,
    maxRecommendationsPerPass: input.maxRecommendations,
    repairProviderAdapter: input.repairAdapter
  };
}

export function slugifyWorkspaceName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-+)|(-+$)/g, "")
    .slice(0, 48);
  return cleaned || "workspace";
}

export interface CreateWorkspaceInput {
  name: string;
  slug?: string;
}

export interface CreateWorkspaceResult {
  workspace: WorkspaceRow;
  defaultProject: { id: string; slug: string; name: string };
}

export async function createWorkspace(
  input: CreateWorkspaceInput
): Promise<WorkspaceWriteResult<CreateWorkspaceResult>> {
  const name = input.name.trim();
  if (!name) return { kind: "error", message: "Workspace name is required.", status: 400 };

  const db = await getRequestDbClient();
  if (db.kind === "demo") {
    return { kind: "error", message: "Demo mode does not persist new workspaces.", status: 503 };
  }

  let userId: string;
  try {
    const authorized = await authorizeWebSession(db);
    if (!authorized) {
      return { kind: "error", message: "Authentication required.", status: 401 };
    }
    userId = authorized;
  } catch (error) {
    if (error instanceof WebAuthError) {
      return { kind: "error", message: error.message, status: error.status };
    }
    throw error;
  }

  const slug = slugifyWorkspaceName(input.slug ?? name);
  const result = await db.client.rpc("create_workspace_with_default_project", {
    p_name: name,
    p_slug: slug
  });
  if (result.error) {
    logWorkspaceBackendError("create", result.error);
    // 23505 = unique_violation: the same answer POST /api/owner/v1/workspaces gives for a taken slug.
    if ((result.error as { code?: string | null }).code === "23505") {
      return { kind: "error", message: "Workspace slug already exists.", status: 409 };
    }
    return { kind: "error", message: "Could not create workspace.", status: 400 };
  }

  const row = Array.isArray(result.data) ? result.data[0] : result.data;
  if (!row) return { kind: "error", message: "Could not create workspace.", status: 400 };

  // The layout's picker cache must show the new workspace immediately, not after the TTL.
  invalidateLayoutShellCache();
  return {
    kind: "ok",
    data: {
      workspace: {
        id: String(row.workspace_id),
        slug: String(row.workspace_slug),
        name: String(row.workspace_name),
        ownerId: String(row.owner_id ?? userId),
        createdAt: String(row.workspace_created_at)
      },
      defaultProject: {
        id: String(row.project_id),
        slug: String(row.project_slug),
        name: String(row.project_name)
      }
    }
  };
}

export async function renameWorkspace(
  id: string,
  newName: string
): Promise<WorkspaceWriteResult<WorkspaceRow>> {
  const name = newName.trim();
  if (!name) return { kind: "error", message: "Workspace name is required.", status: 400 };

  const db = await getRequestDbClient();
  if (db.kind === "demo") {
    return { kind: "error", message: "Demo mode does not persist renames.", status: 503 };
  }

  // This direct-RLS mutation still needs the workspace-free launch wall before it reaches the
  // tenant table. RLS decides which workspace an allowed session may rename; authorizeWebSession
  // first decides whether that session may enter the closed-beta product at all.
  const sessionError = await workspaceSessionError(db);
  if (sessionError) return sessionError;
  // workspaces.id is a uuid column: a non-uuid id cannot match a row, and the update would fail with a
  // type error that the route reports as a 500. getWorkspaceSettings already answers "not found" here.
  if (!isUuid(id)) return { kind: "error", message: "Workspace not found.", status: 404 };

  // The workspaces RLS "admin update" gates this — only the owner / admin sees a row come back.
  const result = await db.client
    .from("workspaces")
    .update({ name })
    .eq("id", id)
    .select("id, slug, name, owner_id, created_at")
    .single();
  if (result.error) {
    return { kind: "error", message: result.error.message, status: 400 };
  }
  if (!result.data) {
    return { kind: "error", message: "Workspace not found.", status: 404 };
  }
  // Renames must reach the layout's picker cache immediately, not after the TTL.
  invalidateLayoutShellCache();
  return {
    kind: "ok",
    data: {
      id: String(result.data.id),
      slug: String(result.data.slug),
      name: String(result.data.name),
      ownerId: String(result.data.owner_id),
      createdAt: String(result.data.created_at)
    }
  };
}

function mapWorkspaceRow(row: Record<string, unknown>): WorkspaceRow {
  return {
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    ownerId: String(row.owner_id),
    createdAt: String(row.created_at)
  };
}

export async function getWorkspaceSettings(id: string): Promise<WorkspaceSettingsResult> {
  const db = await getRequestDbClient();
  if (db.kind === "demo") {
    return { kind: "demo", reason: db.reason, gardener: workspaceGardenerSettingsFromRaw({}) };
  }

  // authorizeWebViewer needs a service-role-backed dataset. Run the workspace-free launch wall
  // before that hydration so a closed-beta stranger cannot cause any tenant state to load.
  const sessionError = await workspaceSessionError(db);
  if (sessionError) return sessionError;
  const scopeError = await workspaceScopeError(db, id);
  if (scopeError) return scopeError;

  // App-layer read wall (F-WEB-WORKSPACE-SETTINGS-GET-AUTH-WALL-001). The runtime store runs with
  // the RLS-bypassing service-role key, so an authenticated workspace member must be verified here
  // — before the workspace row is read — instead of leaning entirely on RLS for the boundary. This
  // mirrors updateWorkspaceGardenerSettings (same service-role-backed read auth wall) and yields
  // deterministic 401/403 for unauthenticated/non-member callers. Read path: no requireWrite, so
  // read-only operator/viewer seats still load settings. The store is used only for the auth-wall
  // snapshot (never mutated, never flushed), so it is served from the shared read snapshot (short
  // TTL). See lib/runtime-snapshot-cache.ts.
  const store = await loadRuntimeStoreSnapshot({ workspaceId: id }, { sections: ["kernel"] });
  try {
    await authorizeWebViewer(db, store.snapshot(), { workspaceId: id });
  } catch (error) {
    if (error instanceof WebAuthError) return { kind: "error", message: error.message, status: error.status };
    throw error;
  }

  const result = await db.client
    .from("workspaces")
    .select("id, slug, name, owner_id, settings, created_at")
    .eq("id", id)
    .single();
  if (result.error) {
    return { kind: "error", message: result.error.message, status: 400 };
  }
  if (!result.data) {
    return { kind: "error", message: "Workspace not found.", status: 404 };
  }
  const row = result.data as Record<string, unknown>;
  return {
    kind: "ok",
    workspace: mapWorkspaceRow(row),
    gardener: workspaceGardenerSettingsFromRaw(row.settings)
  };
}

// F-WEB-GARDENER-SETTINGS-WRITE-BEFORE-RECEIPT-001: the workspaces.settings row is committed via
// the durable db client before the audit receipt is flushed to the runtime store. If that flush
// fails, the settings change would otherwise survive with no receipt. Persist the receipt; on a
// flush failure roll the settings write back so a settings change never outlives its audit record.
// Extracted so the compensation path is unit-testable without standing up the full auth stack.
export async function flushGardenerReceiptOrRollback(deps: {
  flush: () => Promise<void>;
  rollbackSettings: () => Promise<void>;
}): Promise<{ ok: true } | { ok: false; message: string; status: number }> {
  try {
    await deps.flush();
    return { ok: true };
  } catch (flushError) {
    logWorkspaceBackendError("gardener.receipt-flush", flushError);
    try {
      await deps.rollbackSettings();
    } catch (rollbackError) {
      logWorkspaceBackendError("gardener.settings-rollback", rollbackError);
      return {
        ok: false,
        message: "Could not record the gardener settings change, and rolling it back also failed. Re-check the setting.",
        status: 503
      };
    }
    return {
      ok: false,
      message: "Could not record the gardener settings change; no changes were applied.",
      status: 503
    };
  }
}

export async function updateWorkspaceGardenerSettings(
  id: string,
  value: unknown
): Promise<WorkspaceGardenerUpdateResult> {
  const gardener = validateWorkspaceGardenerSettings(value);
  if ("error" in gardener) return { kind: "error", message: gardener.error, status: 400 };

  const db = await getRequestDbClient();
  if (db.kind === "demo") {
    return { kind: "error", message: "Demo mode does not persist gardener settings.", status: 503 };
  }

  // The gardener path performs both a service-role hydration and tenant reads. Neither may happen
  // until the workspace-free launch wall admits the verified session.
  const sessionError = await workspaceSessionError(db);
  if (sessionError) return sessionError;
  const scopeError = await workspaceScopeError(db, id);
  if (scopeError) return scopeError;

  const store = await loadRuntimeStore({ workspaceId: id }, { sections: ["kernel", "receipts"] });
  let viewerAuth: Awaited<ReturnType<typeof authorizeWebViewer>>;
  try {
    viewerAuth = await authorizeWebViewer(db, store.snapshot(), {
      workspaceId: id
    });
  } catch (error) {
    if (error instanceof WebAuthError) return { kind: "error", message: error.message, status: error.status };
    throw error;
  }
  const { viewer, actorId } = viewerAuth;
  if (!hasGovernancePrivilege(viewer.role)) {
    return { kind: "error", message: "You need an owner or admin seat to update gardener settings.", status: 403 };
  }

  const existing = await db.client
    .from("workspaces")
    .select("id, slug, name, owner_id, settings, created_at")
    .eq("id", id)
    .single();
  if (existing.error) return { kind: "error", message: existing.error.message, status: 400 };
  if (!existing.data) return { kind: "error", message: "Workspace not found.", status: 404 };

  const existingRow = existing.data as Record<string, unknown>;
  const priorSettings = jsonRecord(existingRow.settings);
  const nextSettings = {
    ...priorSettings,
    gardener: persistedGardenerSettings(gardener)
  };
  const updated = await db.client
    .from("workspaces")
    .update({ settings: nextSettings })
    .eq("id", id)
    .select("id, slug, name, owner_id, settings, created_at")
    .single();
  if (updated.error) return { kind: "error", message: updated.error.message, status: 400 };
  if (!updated.data) return { kind: "error", message: "Workspace not found.", status: 404 };

  const receipt = store.appendReceipt(createReceipt({
    workspaceId: id,
    actorId,
    toolName: "hub_update_workspace_gardener_settings",
    riskLevel: "write",
    status: "executed",
    input: {
      workspaceId: id,
      gardener
    },
    outputHash: sha256({
      workspaceId: id,
      gardener: persistedGardenerSettings(gardener)
    }),
    metadata: {
      settingsKey: "gardener",
      enabled: gardener.enabled,
      maxRecommendations: gardener.maxRecommendations,
      hubGeneratesSkillBody: false
    }
  }));
  const persisted = await flushGardenerReceiptOrRollback({
    flush: () => flushRuntimeStore(store),
    rollbackSettings: async () => {
      const reverted = await db.client.from("workspaces").update({ settings: priorSettings }).eq("id", id);
      if (reverted.error) throw new Error(reverted.error.message);
    }
  });
  if (!persisted.ok) return { kind: "error", message: persisted.message, status: persisted.status };
  invalidateLayoutShellCache();
  return {
    kind: "ok",
    data: {
      workspace: mapWorkspaceRow(updated.data as Record<string, unknown>),
      gardener,
      receipt
    }
  };
}
