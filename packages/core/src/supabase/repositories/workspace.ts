import { UnknownWorkspaceError } from "../../context/scope.js";
import type { PromoteAgentEnrollmentScopeInput } from "../../agent-enrollment.js";
import type { SupabaseStoreContext } from "../context.js";
import {
  assertRowScopeUnchanged,
  deterministicUuid,
  getRowArray,
  getRowObject,
  isUuid,
  rowScopeBindingRefusal,
  type SupabaseResult,
  type DbRecord
} from "../row-mappers.js";
import { normalizeSharingMode } from "../../sharing/modes.js";
import type {
  HubActor,
  OwnerApiKeyRecord,
  Project,
  Workspace,
  WorkspaceSettingsPatch,
  WorkspaceMember
} from "../../types.js";

/** A project row belongs to one workspace and one owner for its whole life. */
function projectBindingRefusal(project: Project): Error {
  return rowScopeBindingRefusal("Project", project.id);
}

/** A workspace row belongs to one owner for its whole life. */
function workspaceBindingRefusal(workspace: Workspace): Error {
  return rowScopeBindingRefusal("Workspace", workspace.id, "owner");
}

// Optimistic project and workspace records whose persistence failed, and the record each one replaced.
// When one process queues several writes for the same id, a failed write's "previous" may itself be an
// earlier write that failed; nothing durable ever backed that one, so the rollback walks back past it to
// the last record that was not refused, or removes the row when there is none.
//
// The state is per OBJECT, and one object can be written more than once (a caller retrying the record
// it still holds). A record therefore counts as refused only while no write of it has succeeded, and a
// failed write leaves the row alone while a later write of the same object is still queued.
const unpersistedRecords = new WeakSet<object>();
const persistedRecords = new WeakSet<object>();
const replacedRecords = new WeakMap<object, object>();
const queuedRecordWrites = new WeakMap<object, number>();

export function trackOptimisticRecord<T extends object>(record: T, previous: T | undefined): void {
  if (previous !== record) {
    if (previous) replacedRecords.set(record, previous);
    else replacedRecords.delete(record);
  } else if (!queuedRecordWrites.has(record)) {
    // Re-appending the object that already holds the row with no write of it outstanding: it is the
    // standing record (loaded, or written earlier), so a failed re-write must leave it in place.
    persistedRecords.add(record);
  }
  queuedRecordWrites.set(record, (queuedRecordWrites.get(record) ?? 0) + 1);
}

function settleOptimisticRecord<T extends object>(rows: T[], record: T, persisted: boolean): void {
  const stillQueued = (queuedRecordWrites.get(record) ?? 1) - 1;
  if (stillQueued > 0) queuedRecordWrites.set(record, stillQueued);
  else queuedRecordWrites.delete(record);
  if (persisted) {
    persistedRecords.add(record);
    unpersistedRecords.delete(record);
    return;
  }
  // A durable row already carries this object, or a later queued write of it decides the outcome.
  if (persistedRecords.has(record) || stillQueued > 0) return;
  unpersistedRecords.add(record);
  const at = rows.indexOf(record);
  if (at < 0) return;
  let restore = replacedRecords.get(record) as T | undefined;
  const seen = new Set<object>([record]);
  while (restore && unpersistedRecords.has(restore) && !seen.has(restore)) {
    seen.add(restore);
    restore = replacedRecords.get(restore) as T | undefined;
  }
  if (restore && !unpersistedRecords.has(restore)) rows[at] = restore;
  else rows.splice(at, 1);
}

/**
 * Queues the write of an optimistic record. A write the database refuses and a write skipped because
 * a prerequisite write failed both leave nothing durable behind, so both settle the record as failed.
 */
export function enqueueOptimisticWrite<T extends object>(
  ctx: SupabaseStoreContext,
  rows: T[],
  record: T,
  persist: () => Promise<void>,
  options?: { dependsOn?: number[]; dependencyLabel?: string; nonFatal?: boolean }
): void {
  ctx.enqueue(
    async () => {
      try {
        await persist();
      } catch (error) {
        // Nothing durable backs the optimistic record, so later reads in this process must not see it.
        settleOptimisticRecord(rows, record, false);
        throw error;
      }
      settleOptimisticRecord(rows, record, true);
    },
    { ...options, onSkipped: () => settleOptimisticRecord(rows, record, false) }
  );
}

export function appendProject(ctx: SupabaseStoreContext, project: Project): Project {
  const index = ctx.dataset.projects.findIndex((item) => item.id === project.id);
  const previous = index >= 0 ? ctx.dataset.projects[index] : undefined;
  if (previous && previous.workspaceId !== project.workspaceId) throw projectBindingRefusal(project);
  if (index >= 0) ctx.dataset.projects[index] = project;
  else ctx.dataset.projects.push(project);
  trackOptimisticRecord(project, previous);
  enqueueOptimisticWrite(ctx, ctx.dataset.projects, project, () => persistProject(ctx, project));
  return project;
}

export function appendWorkspace(ctx: SupabaseStoreContext, workspace: Workspace): Workspace {
  const index = ctx.dataset.workspaces.findIndex((item) => item.id === workspace.id);
  const previous = index >= 0 ? ctx.dataset.workspaces[index] : undefined;
  if (previous && previous.ownerId !== workspace.ownerId) throw workspaceBindingRefusal(workspace);
  if (index >= 0) ctx.dataset.workspaces[index] = workspace;
  else ctx.dataset.workspaces.push(workspace);
  trackOptimisticRecord(workspace, previous);
  enqueueOptimisticWrite(ctx, ctx.dataset.workspaces, workspace, () => persistWorkspace(ctx, workspace));
  return workspace;
}

export function updateWorkspaceSettings(
  ctx: SupabaseStoreContext,
  workspaceId: string,
  patch: WorkspaceSettingsPatch
): Workspace {
  const index = ctx.dataset.workspaces.findIndex((item) => item.id === workspaceId);
  if (index < 0) {
    throw new UnknownWorkspaceError(workspaceId, ctx.dataset.workspaces.map((item) => item.id));
  }
  const workspace = ctx.dataset.workspaces[index]!;
  const settings = { ...(workspace.settings ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete settings[key];
    else if (value !== undefined) settings[key] = value;
  }
  const updated = { ...workspace, settings };
  ctx.dataset.workspaces[index] = updated;
  trackOptimisticRecord(updated, workspace);
  enqueueOptimisticWrite(ctx, ctx.dataset.workspaces, updated, () => persistWorkspace(ctx, updated));
  return updated;
}

export function appendActor(ctx: SupabaseStoreContext, actor: HubActor): HubActor {
  const index = ctx.dataset.actors.findIndex((item) => item.id === actor.id);
  if (index >= 0) {
    const existing = ctx.dataset.actors[index]!;
    for (const field of ["workspaceId", "projectId", "ownerId", "capabilities"] as const) {
      if (JSON.stringify(existing[field]) !== JSON.stringify(actor[field])) {
        throw new Error(`Agent identity authority field ${field} cannot be changed through appendActor.`);
      }
    }
    if (JSON.stringify(existing) === JSON.stringify(actor)) return existing;
    ctx.dataset.actors[index] = actor;
  } else {
    ctx.dataset.actors.push(actor);
  }
  ctx.enqueue(() => persistActor(ctx, actor, index < 0));
  return actor;
}

export function appendWorkspaceMember(ctx: SupabaseStoreContext, member: WorkspaceMember): WorkspaceMember {
  ctx.dataset.members.push(member);
  ctx.enqueue(() => persistWorkspaceMember(ctx, member));
  return member;
}

export function updateWorkspaceMember(ctx: SupabaseStoreContext, member: WorkspaceMember): WorkspaceMember {
  const index = ctx.dataset.members.findIndex((item) => item.id === member.id);
  if (index < 0) {
    ctx.dataset.members.push(member);
  } else {
    ctx.dataset.members[index] = member;
  }
  ctx.enqueue(() => persistWorkspaceMember(ctx, member));
  return member;
}

export function appendOwnerApiKey(ctx: SupabaseStoreContext, key: OwnerApiKeyRecord): OwnerApiKeyRecord {
  const index = ctx.dataset.ownerApiKeys.findIndex((item) => item.id === key.id);
  if (index < 0) {
    ctx.dataset.ownerApiKeys.push(key);
  } else {
    ctx.dataset.ownerApiKeys[index] = key;
  }
  ctx.enqueue(() => persistOwnerApiKey(ctx, key));
  return key;
}

export function updateOwnerApiKey(ctx: SupabaseStoreContext, key: OwnerApiKeyRecord): OwnerApiKeyRecord {
  const index = ctx.dataset.ownerApiKeys.findIndex((item) => item.id === key.id);
  if (index < 0) {
    throw new Error(`Unknown owner API key: ${key.id}`);
  }
  ctx.dataset.ownerApiKeys[index] = key;
  ctx.enqueue(() => persistOwnerApiKey(ctx, key));
  return key;
}

export async function persistWorkspaceMember(ctx: SupabaseStoreContext, member: WorkspaceMember) {
  const scope = await ctx.resolveScope(member.workspaceId);
  await ctx.upsert("workspace_members", {
    id: isUuid(member.id) ? member.id : deterministicUuid(`member:${member.id}`),
    workspace_id: scope.workspaceId,
    user_id: member.userId && isUuid(member.userId) ? member.userId : null,
    invite_email: member.inviteEmail ?? null,
    role: member.role,
    status: member.status,
    invited_by: member.invitedBy && isUuid(member.invitedBy) ? member.invitedBy : null,
    seat_template_key: member.seatTemplateKey ?? null,
    seat_template_id: member.seatTemplateId && isUuid(member.seatTemplateId) ? member.seatTemplateId : null,
    created_at: member.createdAt,
    updated_at: member.updatedAt ?? new Date().toISOString(),
    disabled_at: member.disabledAt ?? null
  });
}

export async function persistOwnerApiKey(ctx: SupabaseStoreContext, key: OwnerApiKeyRecord) {
  await ctx.upsert("owner_api_keys", {
    id: isUuid(key.id) ? key.id : deterministicUuid(`owner-api-key:${key.id}`),
    owner_id: isUuid(key.ownerId) ? key.ownerId : deterministicUuid(`owner:${key.ownerId}`),
    label: key.label,
    key_hash: key.keyHash,
    key_preview: key.keyPreview,
    created_at: key.createdAt,
    last_used_at: key.lastUsedAt ?? null,
    expires_at: key.expiresAt ?? null,
    revoked_at: key.revokedAt ?? null
  });
}

export async function persistProject(ctx: SupabaseStoreContext, project: Project) {
  const scope = await ctx.resolveScope(project.workspaceId);
  // The seed has no workspace in it (changing it would orphan every live row), so the same
  // non-UUID id presented by two workspaces lands on one row id. The service role bypasses RLS and
  // the upsert conflicts on `id`, so without this read the second writer would move the row.
  const projectId = isUuid(project.id) ? project.id : deterministicUuid(`project:${project.id}`);
  const ownerId = isUuid(project.ownerId) ? project.ownerId : scope.ownerId;
  await assertRowScopeUnchanged(ctx, {
    table: "projects",
    id: projectId,
    bound: { workspace_id: scope.workspaceId, owner_id: ownerId },
    refusal: () => projectBindingRefusal(project)
  });
  await ctx.upsert("projects", {
    id: projectId,
    workspace_id: scope.workspaceId,
    owner_id: ownerId,
    slug: project.slug,
    name: project.name,
    about: project.about ?? null,
    updated_at: project.updatedAt ?? null,
    created_at: project.createdAt
  });
  ctx.idAliases.set(project.id, projectId);
}

export async function persistWorkspace(ctx: SupabaseStoreContext, workspace: Workspace) {
  // Same shape as persistProject: the seed has no owner in it and the upsert conflicts on `id`, so
  // a workspace id another owner already holds would hand that workspace (and every row scoped to
  // it) to the caller.
  const workspaceId = isUuid(workspace.id) ? workspace.id : deterministicUuid(`workspace:${workspace.id}`);
  const ownerId = isUuid(workspace.ownerId) ? workspace.ownerId : deterministicUuid(`owner:${workspace.ownerId}`);
  await assertRowScopeUnchanged(ctx, {
    table: "workspaces",
    id: workspaceId,
    bound: { owner_id: ownerId },
    refusal: () => workspaceBindingRefusal(workspace)
  });
  await ctx.upsert("workspaces", {
    id: workspaceId,
    owner_id: ownerId,
    slug: workspace.slug,
    name: workspace.name,
    default_sharing_mode: normalizeSharingMode(workspace.defaultSharingMode),
    settings: workspace.settings ?? {},
    created_at: workspace.createdAt
  });
  ctx.idAliases.set(workspace.id, workspaceId);
}

export async function persistActor(ctx: SupabaseStoreContext, actor: HubActor, register = false) {
  const scope = await ctx.resolveScope(actor.workspaceId, actor.projectId);
  const actorId = isUuid(actor.id) ? actor.id : deterministicUuid(`agent:${actor.id}`);
  if (!register) {
    ctx.recordStoreWrite("agent_identity_self_edit", "rpc");
    const { error } = await ctx.client.rpc("agent_identity_self_edit", {
      p_actor_id: actorId, p_label: actor.label, p_display_name: actor.displayName
    });
    if (error) throw new Error(`agent_identity_self_edit rpc failed: ${error.message}`);
    ctx.idAliases.set(actor.id, actorId);
    return;
  }
  ctx.recordStoreWrite("agent_identity_register", "rpc");
  const { error } = await ctx.client.rpc("agent_identity_register", { p_identity: {
    id: actorId,
    workspace_id: scope.workspaceId,
    project_id: actor.projectId ? scope.projectId ?? null : null,
    owner_id: isUuid(actor.ownerId) ? actor.ownerId : scope.ownerId,
    scope: actor.projectId ? "project" : "global",
    surface: actor.surface,
    label: actor.label,
    runtime_family: actor.runtimeFamily,
    connection_mode: actor.connectionMode,
    capabilities: actor.capabilities,
    display_name: actor.displayName,
    external_subject: actor.id,
    metadata: actor.metadata ?? {}
  } }) as SupabaseResult<DbRecord>;
  if (error) throw new Error(`agent_identity_register rpc failed: ${error.message}`);
  ctx.idAliases.set(actor.id, actorId);
}

export function mapActorRow(row: DbRecord): HubActor {
  return {
    id: String(row.id),
    workspaceId: String(row.workspace_id),
    projectId: row.project_id ? String(row.project_id) : undefined,
    ownerId: String(row.owner_id),
    surface: String(row.surface) as HubActor["surface"],
    label: String(row.label),
    runtimeFamily: String(row.runtime_family) as HubActor["runtimeFamily"],
    connectionMode: String(row.connection_mode) as HubActor["connectionMode"],
    capabilities: getRowArray(row, "capabilities") as HubActor["capabilities"],
    displayName: String(row.display_name),
    metadata: getRowObject(row, "metadata")
  };
}

/** The RPC owns token verification and the durable transition; do not trust hydration. */
export async function promoteAgentEnrollmentScope(ctx: SupabaseStoreContext, input: PromoteAgentEnrollmentScopeInput): Promise<HubActor> {
  ctx.recordStoreWrite("agent_enrollment_promote_scope", "rpc");
  const { data, error } = await ctx.client.rpc("agent_enrollment_promote_scope", {
    p_token_hash: input.tokenHash, p_workspace_id: input.workspaceId, p_actor_id: input.actorId
  }) as SupabaseResult<DbRecord>;
  if (error) throw new Error(`Enrollment scope transition is not authorized: ${error.message}`);
  if (!data) throw new Error("Enrollment scope transition returned no identity.");
  const actor = mapActorRow(data);
  if (actor.id !== input.actorId || actor.workspaceId !== input.workspaceId || actor.projectId) {
    throw new Error("Enrollment scope transition returned an invalid identity binding.");
  }
  const index = ctx.dataset.actors.findIndex(item => item.id === actor.id);
  if (index < 0) ctx.dataset.actors.push(actor);
  else ctx.dataset.actors[index] = actor;
  return actor;
}
