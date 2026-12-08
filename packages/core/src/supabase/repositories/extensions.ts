import type { SupabaseStoreContext } from "../context.js";
import type { CompareAndApplyToolCatalogReconcileInput } from "../../tool-catalog-reconcile.js";
import { normalizeMcpToolRiskPin } from "../../extensions/shared.js";
import {
  deterministicUuid,
  getRowArray,
  getRowObject,
  getRowString,
  isUuid,
  rowScope,
  scopedRow,
  type DbRecord,
  type ScopeRefs,
  type SupabaseResult
} from "../row-mappers.js";
import type {
  AcpCapabilitySnapshot,
  AcpSession,
  ExtensionCatalogEntry,
  IntegrationConnection,
  McpConnection,
  ProjectToolBinding,
  SessionExtensionActivation,
  ToolCatalogEntry,
  WorkspaceExtensionInstall
} from "../../types.js";

export const TOOL_CATALOG_RECONCILE_ATOMIC_RPC = "compare_and_apply_tool_catalog_reconcile";

function durableToolId(toolId: string): string {
  return isUuid(toolId) ? toolId : deterministicUuid(`tool:${toolId}`);
}

/**
 * A valid operator pin is authoritative at the durable boundary too. Callers normally keep these
 * fields aligned, but both catalog persistence paths accept whole rows; normalizing here prevents
 * a stale or reconstructed row from persisting the pin metadata alongside a different effective
 * risk. Malformed metadata is deliberately ignored by the strict pin parser.
 */
function durableToolRisk(tool: ToolCatalogEntry): Pick<ToolCatalogEntry, "riskLevel" | "requiresApproval"> {
  // Only a row the pin verb itself can pin (`findMcpCatalogToolForPin`: an MCP tool imported from a
  // registered connection) may have its stored risk derived from pin metadata. A pin is the one
  // thing that can LOWER risk, so pin-shaped metadata on any other row must never be honored here.
  const normalized = normalizeMcpToolRiskPin(tool);
  return { riskLevel: normalized.riskLevel, requiresApproval: normalized.requiresApproval };
}

function atomicToolRow(
  scope: ScopeRefs,
  tool: ToolCatalogEntry
): DbRecord {
  const durableRisk = durableToolRisk(tool);
  return {
    id: durableToolId(tool.id),
    workspace_id: scope.workspaceId,
    project_id: tool.scope === "project" ? scope.projectId ?? null : null,
    owner_id: scope.ownerId,
    scope: tool.scope,
    connection_id: tool.connectionId && isUuid(tool.connectionId) ? tool.connectionId : null,
    integration_connection_id: tool.integrationConnectionId && isUuid(tool.integrationConnectionId)
      ? tool.integrationConnectionId
      : null,
    provider: tool.provider,
    provider_tool_slug: tool.providerToolSlug ?? null,
    namespace: tool.namespace,
    name: tool.name,
    description: tool.description,
    risk: durableRisk.riskLevel,
    requires_approval: durableRisk.requiresApproval,
    executor_backend: tool.executorBackend ?? null,
    allowed_surfaces: tool.allowedSurfaces ?? null,
    status: tool.status ?? "active",
    input_schema: tool.inputSchema,
    metadata: tool.metadata ?? {}
  };
}

export async function compareAndApplyToolCatalogReconcile(
  ctx: SupabaseStoreContext,
  input: CompareAndApplyToolCatalogReconcileInput
): Promise<ToolCatalogEntry[]> {
  const scope = await ctx.resolveScope(input.workspaceId, input.projectId);
  const expectedProjection = input.expectedProjection.map((row) => ({
    ...row,
    id: durableToolId(row.id),
    projectId: row.projectId ? ctx.resolveAlias(row.projectId) : null
  }));
  const changes = input.changes.map((change) => ({
    action: change.action,
    name: change.name,
    after: atomicToolRow(scope, change.after)
  }));

  ctx.recordStoreWrite(TOOL_CATALOG_RECONCILE_ATOMIC_RPC, "rpc");
  const { data, error } = await ctx.client.rpc(TOOL_CATALOG_RECONCILE_ATOMIC_RPC, {
    p_workspace_id: scope.workspaceId,
    p_project_id: scope.projectId ?? null,
    p_owner_id: scope.ownerId,
    p_expected_plan_hash: input.expectedPlanHash,
    p_expected_projection: expectedProjection,
    p_changes: changes
  }) as SupabaseResult<unknown>;
  if (error) {
    throw new Error(`${TOOL_CATALOG_RECONCILE_ATOMIC_RPC} is unavailable or failed: ${error.message}`);
  }

  const envelope = Array.isArray(data) && data.length === 1 ? data[0] : data;
  if (!envelope || typeof envelope !== "object") {
    throw new Error(`${TOOL_CATALOG_RECONCILE_ATOMIC_RPC} returned a malformed response.`);
  }
  const result = envelope as { applied?: unknown; reason?: unknown; tools?: unknown };
  if (result.applied !== true) {
    if (result.reason === "projection_changed") {
      throw new Error(
        `Tool catalog reconcile plan hash changed after attempt receipt flush: reviewed ${input.expectedPlanHash}. Run a new dry run before apply.`
      );
    }
    throw new Error(`${TOOL_CATALOG_RECONCILE_ATOMIC_RPC} did not confirm an atomic apply.`);
  }
  if (!Array.isArray(result.tools) || result.tools.some((row) => !row || typeof row !== "object" || Array.isArray(row))) {
    throw new Error(`${TOOL_CATALOG_RECONCILE_ATOMIC_RPC} returned malformed tool rows.`);
  }

  const tools = (result.tools as DbRecord[]).map(mapToolRow);
  for (const tool of tools) {
    if (
      tool.workspaceId !== scope.workspaceId ||
      (tool.projectId !== undefined && tool.projectId !== scope.projectId)
    ) {
      throw new Error(`${TOOL_CATALOG_RECONCILE_ATOMIC_RPC} returned an out-of-scope tool row.`);
    }
    const index = ctx.dataset.tools.findIndex((candidate) => candidate.id === tool.id);
    if (index >= 0) ctx.dataset.tools[index] = tool;
    else ctx.dataset.tools.push(tool);
  }
  return tools;
}

export function appendTool(ctx: SupabaseStoreContext, tool: ToolCatalogEntry): ToolCatalogEntry {
  const normalized = normalizeMcpToolRiskPin(tool);
  const index = ctx.dataset.tools.findIndex((item) => item.id === normalized.id);
  if (index >= 0) {
    ctx.dataset.tools[index] = normalized;
  } else {
    ctx.dataset.tools.push(normalized);
  }
  ctx.enqueue(() => persistTool(ctx, normalized));
  return normalized;
}

export function appendAcpSession(ctx: SupabaseStoreContext, session: AcpSession): AcpSession {
  const index = ctx.dataset.acpSessions.findIndex((item) => item.id === session.id);
  if (index >= 0) {
    ctx.dataset.acpSessions[index] = session;
  } else {
    ctx.dataset.acpSessions.push(session);
  }
  ctx.enqueue(() => persistAcpSession(ctx, session));
  return session;
}

export function appendAcpCapabilitySnapshot(
  ctx: SupabaseStoreContext,
  snapshot: AcpCapabilitySnapshot
): AcpCapabilitySnapshot {
  const index = ctx.dataset.acpCapabilitySnapshots.findIndex((item) => item.id === snapshot.id);
  if (index >= 0) {
    ctx.dataset.acpCapabilitySnapshots[index] = snapshot;
  } else {
    ctx.dataset.acpCapabilitySnapshots.push(snapshot);
  }
  ctx.enqueue(() => persistAcpCapabilitySnapshot(ctx, snapshot));
  return snapshot;
}

export async function persistMcpConnection(ctx: SupabaseStoreContext, connection: McpConnection) {
  const scope = await ctx.resolveScope(connection.workspaceId, connection.projectId);
  await ctx.upsert("mcp_connections", {
    id: isUuid(connection.id) ? connection.id : deterministicUuid(`mcp:${connection.id}`),
    ...scopedRow(scope, connection),
    name: connection.name,
    transport: connection.transport,
    endpoint: connection.endpoint ?? null,
    credential_ref: connection.credentialRef ?? null,
    enabled: connection.enabled,
    created_at: connection.createdAt
  });
}

export async function persistIntegrationConnection(ctx: SupabaseStoreContext, connection: IntegrationConnection) {
  const scope = await ctx.resolveScope(connection.workspaceId, connection.projectId);
  await ctx.upsert("integration_connections", {
    id: isUuid(connection.id) ? connection.id : deterministicUuid(`integration:${connection.id}`),
    ...scopedRow(scope, connection),
    provider: connection.provider,
    app_slug: connection.appSlug,
    display_name: connection.displayName,
    provider_account_id: connection.providerAccountId ?? null,
    provider_connection_id: connection.providerConnectionId ?? null,
    status: connection.status,
    credential_ref: connection.credentialRef ?? null,
    metadata: connection.metadata ?? {}
  });
}

export async function persistExtensionInstall(ctx: SupabaseStoreContext, install: WorkspaceExtensionInstall) {
  const scope = await ctx.resolveScope(install.workspaceId, undefined);
  await ctx.upsert("workspace_extension_installs", {
    id: isUuid(install.id) ? install.id : deterministicUuid(`extension-install:${install.id}`),
    ...scopedRow(scope, install),
    catalog_entry_id: isUuid(install.catalogEntryId) ? install.catalogEntryId : deterministicUuid(`extension-catalog:${install.catalogEntryId}`),
    installed_by: isUuid(install.installedBy) ? install.installedBy : null,
    status: install.status,
    credential_refs: install.credentialRefs,
    config: install.config,
    metadata: install.metadata ?? {},
    installed_at: install.installedAt,
    disabled_at: install.disabledAt ?? null,
    disabled_by: install.disabledBy && isUuid(install.disabledBy) ? install.disabledBy : null
  });
}

export async function persistProjectToolBinding(ctx: SupabaseStoreContext, binding: ProjectToolBinding) {
  const scope = await ctx.resolveScope(binding.workspaceId, binding.projectId);
  await ctx.upsert("project_tool_bindings", {
    id: isUuid(binding.id) ? binding.id : deterministicUuid(`project-tool-binding:${binding.id}`),
    ...scopedRow(scope, binding),
    install_id: isUuid(binding.installId) ? binding.installId : deterministicUuid(`extension-install:${binding.installId}`),
    catalog_entry_id: isUuid(binding.catalogEntryId) ? binding.catalogEntryId : deterministicUuid(`extension-catalog:${binding.catalogEntryId}`),
    tool_slug: binding.toolSlug,
    tool_id: isUuid(binding.toolId) ? binding.toolId : deterministicUuid(`tool:${binding.toolId}`),
    allowed_surfaces: binding.allowedSurfaces,
    status: binding.status,
    bound_by: isUuid(binding.boundBy) ? binding.boundBy : null,
    bound_at: binding.boundAt,
    metadata: binding.metadata ?? {}
  });
}

export async function persistSessionExtensionActivation(
  ctx: SupabaseStoreContext,
  activation: SessionExtensionActivation
) {
  const scope = await ctx.resolveScope(activation.workspaceId, activation.projectId);
  await ctx.upsert("session_extension_activations", {
    id: isUuid(activation.id) ? activation.id : deterministicUuid(`session-extension-activation:${activation.id}`),
    ...scopedRow(scope, activation),
    install_id: isUuid(activation.installId) ? activation.installId : deterministicUuid(`extension-install:${activation.installId}`),
    binding_id: isUuid(activation.bindingId) ? activation.bindingId : deterministicUuid(`project-tool-binding:${activation.bindingId}`),
    catalog_entry_id: isUuid(activation.catalogEntryId) ? activation.catalogEntryId : deterministicUuid(`extension-catalog:${activation.catalogEntryId}`),
    tool_id: isUuid(activation.toolId) ? activation.toolId : deterministicUuid(`tool:${activation.toolId}`),
    session_id: isUuid(activation.sessionId) ? activation.sessionId : null,
    actor_id: isUuid(activation.actorId) ? activation.actorId : null,
    surface: activation.surface,
    readiness: activation.readiness,
    metadata: activation.metadata ?? {},
    activated_at: activation.activatedAt
  });
}

export async function persistTool(ctx: SupabaseStoreContext, tool: ToolCatalogEntry) {
  const scope = await ctx.resolveScope(tool.workspaceId, tool.projectId);
  const durableRisk = durableToolRisk(tool);
  await ctx.upsert("tool_catalog_entries", {
    id: isUuid(tool.id) ? tool.id : deterministicUuid(`tool:${tool.id}`),
    ...scopedRow(scope, tool),
    connection_id: tool.connectionId && isUuid(tool.connectionId) ? tool.connectionId : null,
    integration_connection_id: tool.integrationConnectionId && isUuid(tool.integrationConnectionId) ? tool.integrationConnectionId : null,
    provider: tool.provider,
    provider_tool_slug: tool.providerToolSlug ?? null,
    namespace: tool.namespace,
    name: tool.name,
    description: tool.description,
    risk: durableRisk.riskLevel,
    requires_approval: durableRisk.requiresApproval,
    executor_backend: tool.executorBackend ?? null,
    allowed_surfaces: tool.allowedSurfaces ?? null,
    status: tool.status ?? "active",
    input_schema: tool.inputSchema,
    metadata: tool.metadata ?? {}
  });
}

export async function persistAcpCapabilitySnapshot(ctx: SupabaseStoreContext, snapshot: AcpCapabilitySnapshot) {
  const refs = await ctx.resolveActorRefs({ workspaceId: snapshot.workspaceId, projectId: snapshot.projectId, actorId: snapshot.actorId });
  await ctx.upsert("acp_capability_snapshots", {
    id: isUuid(snapshot.id) ? snapshot.id : deterministicUuid(`acp-capability-snapshot:${snapshot.id}`),
    ...scopedRow(refs, snapshot),
    owner_id: refs.ownerId,
    actor_id: refs.actorId,
    surface: snapshot.surface,
    session_id: snapshot.sessionId && isUuid(ctx.resolveAlias(snapshot.sessionId)) ? ctx.resolveAlias(snapshot.sessionId) : null,
    run_id: snapshot.runId && isUuid(ctx.resolveAlias(snapshot.runId)) ? ctx.resolveAlias(snapshot.runId) : null,
    descriptor_hash: snapshot.descriptorHash,
    descriptor: snapshot.descriptor,
    provider_claims: snapshot.providerClaims,
    diagnostics: snapshot.diagnostics,
    created_at: snapshot.createdAt,
    metadata: snapshot.metadata ?? {}
  });
}

export async function persistAcpSession(ctx: SupabaseStoreContext, session: AcpSession) {
  const refs = await ctx.resolveActorRefs({ workspaceId: session.workspaceId, projectId: session.projectId, actorId: session.actorId });
  await ctx.upsert("acp_sessions", {
    id: isUuid(session.id) ? session.id : deterministicUuid(`acp-session:${session.id}`),
    ...scopedRow(refs, session),
    owner_id: refs.ownerId,
    actor_id: refs.actorId,
    surface: session.surface,
    agent_session_id: isUuid(ctx.resolveAlias(session.agentSessionId)) ? ctx.resolveAlias(session.agentSessionId) : null,
    run_id: session.runId && isUuid(ctx.resolveAlias(session.runId)) ? ctx.resolveAlias(session.runId) : null,
    provider_adapter: session.providerAdapter ?? null,
    status: session.status,
    capability_snapshot_id: isUuid(ctx.resolveAlias(session.capabilitySnapshotId)) ? ctx.resolveAlias(session.capabilitySnapshotId) : deterministicUuid(`acp-capability-snapshot:${session.capabilitySnapshotId}`),
    started_at: session.startedAt,
    closed_at: session.closedAt ?? null,
    metadata: session.metadata ?? {}
  });
}

export function mapExtensionCatalogRow(row: DbRecord): ExtensionCatalogEntry {
  return {
    ...rowScope(row),
    id: String(row.id),
    sourceType: String(row.source_type) as ExtensionCatalogEntry["sourceType"],
    provider: String(row.provider) as ExtensionCatalogEntry["provider"],
    slug: String(row.slug),
    displayName: String(row.display_name),
    description: String(row.description ?? ""),
    tools: getRowArray(row, "tools") as unknown as ExtensionCatalogEntry["tools"],
    credentialRequirements: getRowArray(row, "credential_requirements") as unknown as ExtensionCatalogEntry["credentialRequirements"],
    defaultAllowlist: getRowArray(row, "default_allowlist") as string[],
    descriptor: Object.keys(getRowObject(row, "descriptor")).length > 0 ? getRowObject(row, "descriptor") as unknown as ExtensionCatalogEntry["descriptor"] : undefined,
    metadata: getRowObject(row, "metadata"),
    createdAt: String(row.created_at)
  };
}

export function mapExtensionInstallRow(row: DbRecord): WorkspaceExtensionInstall {
  return {
    ...rowScope(row),
    id: String(row.id),
    catalogEntryId: String(row.catalog_entry_id),
    installedBy: String(row.installed_by),
    status: String(row.status) as WorkspaceExtensionInstall["status"],
    credentialRefs: getRowObject(row, "credential_refs") as Record<string, string>,
    config: getRowObject(row, "config"),
    installedAt: String(row.installed_at),
    disabledAt: getRowString(row, "disabled_at"),
    disabledBy: getRowString(row, "disabled_by"),
    metadata: getRowObject(row, "metadata")
  };
}

export function mapProjectToolBindingRow(row: DbRecord): ProjectToolBinding {
  return {
    ...rowScope(row),
    id: String(row.id),
    installId: String(row.install_id),
    catalogEntryId: String(row.catalog_entry_id),
    toolSlug: String(row.tool_slug),
    toolId: String(row.tool_id),
    allowedSurfaces: getRowArray(row, "allowed_surfaces") as ProjectToolBinding["allowedSurfaces"],
    status: String(row.status) as ProjectToolBinding["status"],
    boundBy: String(row.bound_by),
    boundAt: String(row.bound_at),
    metadata: getRowObject(row, "metadata")
  };
}

export function mapSessionExtensionActivationRow(row: DbRecord): SessionExtensionActivation {
  return {
    ...rowScope(row),
    id: String(row.id),
    installId: String(row.install_id),
    bindingId: String(row.binding_id),
    catalogEntryId: String(row.catalog_entry_id),
    toolId: String(row.tool_id),
    sessionId: String(row.session_id),
    actorId: String(row.actor_id),
    surface: String(row.surface) as SessionExtensionActivation["surface"],
    readiness: getRowObject(row, "readiness") as unknown as SessionExtensionActivation["readiness"],
    activatedAt: String(row.activated_at),
    metadata: getRowObject(row, "metadata")
  };
}

export function mapToolRow(row: DbRecord): ToolCatalogEntry {
  return {
    ...rowScope(row),
    id: String(row.id),
    connectionId: getRowString(row, "connection_id"),
    integrationConnectionId: getRowString(row, "integration_connection_id"),
    provider: String(row.provider) as ToolCatalogEntry["provider"],
    providerToolSlug: getRowString(row, "provider_tool_slug"),
    name: String(row.name),
    namespace: String(row.namespace),
    description: String(row.description ?? ""),
    riskLevel: String(row.risk) as ToolCatalogEntry["riskLevel"],
    requiresApproval: Boolean(row.requires_approval),
    executorBackend: getRowString(row, "executor_backend") as ToolCatalogEntry["executorBackend"],
    allowedSurfaces: getRowArray(row, "allowed_surfaces") as ToolCatalogEntry["allowedSurfaces"],
    status: (getRowString(row, "status") ?? "active") as ToolCatalogEntry["status"],
    inputSchema: getRowObject(row, "input_schema"),
    metadata: getRowObject(row, "metadata")
  };
}
