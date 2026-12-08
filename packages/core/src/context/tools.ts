import { resolveActorAccess } from "../access.js";
import { requiresApproval } from "../policy.js";
import { isAudienceReadable, resolveResourceViewer, resolveResourceViewerByOwner } from "../sharing.js";
import { isResourceInScope, resolveToolIntegrationConnection, resolveToolMcpConnection } from "./scope.js";
import { findProject, findWorkspace, uniqueStrings } from "./internal.js";
import type { AgentSurface, HubDataset, ToolCatalogEntry, ToolRoutePlan } from "../types.js";

export const CORE_TOOL_HINT_REFS = [
  "hub.get_agent_first_contract",
  "hub.get_context",
  "hub.get_soul_context",
  "hub.invoke_tool",
  "hub.disable_extension_install",
  "hub.install_extension",
  "hub.create_project"
] as const;

const CORE_TOOL_HINT_REF_SET = new Set<string>(CORE_TOOL_HINT_REFS);

export function compactToolLookupName(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function isCoreToolHintRef(value: string): boolean {
  return CORE_TOOL_HINT_REF_SET.has(value);
}

export function toolNameAliases(tool: ToolCatalogEntry): string[] {
  const providerSlug = tool.providerToolSlug;
  const mcpSlug = providerSlug ? providerSlug.toLowerCase() : undefined;
  const terminalName = tool.name.split(".").pop();
  return uniqueStrings([
    tool.name,
    tool.name.replace(/\./g, "_"),
    providerSlug,
    mcpSlug,
    terminalName ? `mcp__${tool.namespace}__${terminalName}` : undefined,
    providerSlug ? `mcp__${tool.namespace}__${providerSlug}` : undefined,
    mcpSlug ? `mcp__${tool.namespace}__${mcpSlug}` : undefined,
    tool.id
  ]);
}

export function isToolActive(tool: ToolCatalogEntry): boolean {
  return (tool.status ?? "active") === "active";
}

export function isToolAllowedOnSurface(tool: ToolCatalogEntry, surface: AgentSurface): boolean {
  return !tool.allowedSurfaces?.length || tool.allowedSurfaces.includes(surface);
}

export interface ToolVisibilityInput {
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  surface: AgentSurface;
}

export type ToolBindingStatus = "ready" | "disabled" | "needs_credentials" | "degraded";

export interface ToolBindingReadiness {
  status: ToolBindingStatus;
  reason: string;
}

export type ToolAccessDecision = "allowed" | "not_found" | "hidden" | "binding_blocked";

export interface ToolAccessResult {
  decision: ToolAccessDecision;
  reason: string;
  tool?: ToolCatalogEntry;
  binding: ToolBindingReadiness;
}

/**
 * The catalog's own name for a declared schedule or trigger `targetToolName`, resolved in the
 * caller's readable workspace/project catalog, or `undefined` when no single catalog entry matches.
 *
 * The catalog stores dotted names (`hub.get_context`) while agents copy the MCP-visible forms
 * (`hub_get_context`, `mcp__hub__get_context`). The alias set is the one the governed invoke path
 * uses (`toolNameAliases` + `compactToolLookupName`), so a target that resolves here is the target
 * that resolves at invoke time. An exact catalog name wins; otherwise exactly one entry must match
 * the collapsed alias form. Two different entries collapsing onto one form resolve to nothing:
 * Hidden entries behave exactly like unknown entries. A human owner id must come from an
 * authenticated principal, never an unverified request claim. Unlike
 * `resolveToolForScope` this never throws for an unknown workspace or project.
 */
export function canonicalTargetToolName(
  dataset: HubDataset,
  scope: { workspaceId: string; projectId?: string; actorId?: string; ownerId?: string },
  targetToolName: string | undefined
): string | undefined {
  const requested = targetToolName?.trim();
  if (!requested) return undefined;
  const viewer = scope.actorId
    ? resolveResourceViewer(dataset, scope.workspaceId, scope.actorId, { projectId: scope.projectId })
    : resolveResourceViewerByOwner(dataset, scope.workspaceId, scope.ownerId, { projectId: scope.projectId });
  const scoped = (dataset.tools ?? []).filter((tool) =>
    isResourceInScope(tool, scope.workspaceId, scope.projectId) &&
    isAudienceReadable({ dataset, viewer, resource: tool, resourceKind: "tool" })
  );
  const exact = scoped.find((tool) => tool.name === requested);
  if (exact) return exact.name;
  const lookup = compactToolLookupName(requested);
  if (!lookup) return undefined;
  const names = new Set(
    scoped
      .filter((tool) => toolNameAliases(tool).some((alias) => compactToolLookupName(alias) === lookup))
      .map((tool) => tool.name)
  );
  return names.size === 1 ? [...names][0] : undefined;
}

function findToolByLookup(tools: ToolCatalogEntry[], toolName: string): ToolCatalogEntry | undefined {
  const exact = tools.find((tool) => tool.name === toolName || tool.providerToolSlug === toolName || tool.id === toolName);
  if (exact) return exact;

  const lookupName = compactToolLookupName(toolName);
  return tools.find((tool) => toolNameAliases(tool).some((alias) => compactToolLookupName(alias) === lookupName));
}

export function resolveToolBindingReadiness(dataset: HubDataset, tool: ToolCatalogEntry): ToolBindingReadiness {
  const status = tool.status ?? "active";
  if (status !== "active") {
    return {
      status: status === "disabled" ? "disabled" : status === "needs_credentials" ? "needs_credentials" : "degraded",
      reason: `Tool binding is ${status}.`
    };
  }

  if (tool.connectionId) {
    // Shared with the local MCP executor so both gates accept exactly the same bindings.
    const connection = resolveToolMcpConnection(dataset, tool);
    if (!connection) return { status: "needs_credentials", reason: "MCP connection is not registered." };
    if (!connection.enabled) return { status: "disabled", reason: "MCP connection is disabled." };
  }

  const composio = tool.provider === "composio" || tool.executorBackend === "composio";
  if (tool.integrationConnectionId || composio) {
    // Shared with the Composio executor so both gates accept exactly the same bindings.
    const connection = resolveToolIntegrationConnection(dataset, tool);
    if (!connection) return { status: "needs_credentials", reason: "Integration connection is not registered." };
    const metadata = tool.metadata?.composio;
    const noAuth = composio && metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)
      && (metadata as Record<string, unknown>).noAuth === true;
    // noAuth waives provider-account authentication, not the scoped integration or tool binding.
    if (!noAuth && connection.status === "pending_auth") return { status: "needs_credentials", reason: "Integration connection needs credentials." };
    if (connection.status === "disabled") return { status: "disabled", reason: "Integration connection is disabled." };
    if (connection.status === "error") return { status: "degraded", reason: "Integration connection is degraded." };
    if (composio && !noAuth && !connection.providerConnectionId) {
      return { status: "needs_credentials", reason: "Integration connection is missing a connected account id." };
    }
  }

  return { status: "ready", reason: "Tool binding is ready." };
}

export function listToolsForContext(dataset: HubDataset, input: ToolVisibilityInput): ToolCatalogEntry[] {
  findWorkspace(dataset, input.workspaceId);
  findProject(dataset, input.workspaceId, input.projectId);
  const actorAccess = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!actorAccess.role) return [];

  const viewer = resolveResourceViewer(dataset, input.workspaceId, input.actorId, { projectId: input.projectId });
  return dataset.tools.filter(
    (tool) =>
      isResourceInScope(tool, input.workspaceId, input.projectId) &&
      isAudienceReadable({ dataset, viewer, resource: tool, resourceKind: "tool" }) &&
      isToolAllowedOnSurface(tool, input.surface) &&
      resolveToolBindingReadiness(dataset, tool).status === "ready"
  );
}

/** Visible router-selected rows only. An unavailable first scoped row shadows later duplicates. */
export function listResolvedToolsForContext(dataset: HubDataset, input: ToolVisibilityInput): ToolCatalogEntry[] {
  const selected = new Map<string, ToolCatalogEntry>();
  for (const tool of listToolsForScope(dataset, input.workspaceId, input.projectId)) {
    if (!selected.has(tool.name)) selected.set(tool.name, tool);
  }
  return listToolsForContext(dataset, input).filter(tool => selected.get(tool.name) === tool);
}

/**
 * P2.R2 — deterministic recommended tool sets for hub_session_start. Projects a
 * static tool-name→domain map into a grouped, sorted `[{domain, toolNames}]` with an
 * optional exclude set (e.g. already-loaded bootstrap tools). Scope-gated: an actor
 * with no workspace role gets an empty list, mirroring listToolsForContext.
 *
 * This is the Phase 2 guardrail in code — a pure scope/surface projection of the
 * static map, never a task-aware or LLM ranking; identical inputs yield identical
 * output. The map itself lives in the surface package (mcp-server) and is injected,
 * so core stays agnostic to the hub_* tool names.
 */
export function buildRecommendedToolSets(
  dataset: HubDataset,
  scope: { workspaceId: string; projectId?: string; actorId: string },
  toolDomainMap: Record<string, string>,
  options: { exclude?: Iterable<string> } = {}
): Array<{ domain: string; toolNames: string[] }> {
  const actorAccess = resolveActorAccess(dataset, scope.workspaceId, scope.actorId);
  if (!actorAccess.role) return [];
  const exclude = new Set(options.exclude ?? []);
  const byDomain = new Map<string, string[]>();
  for (const [toolName, domain] of Object.entries(toolDomainMap)) {
    if (exclude.has(toolName)) continue;
    const names = byDomain.get(domain) ?? [];
    names.push(toolName);
    byDomain.set(domain, names);
  }
  return [...byDomain.entries()]
    .map(([domain, toolNames]) => ({ domain, toolNames: [...toolNames].sort() }))
    .sort((a, b) => a.domain.localeCompare(b.domain));
}

export function resolveToolAccessForActor(dataset: HubDataset, input: ToolVisibilityInput & { toolName: string }): ToolAccessResult {
  findWorkspace(dataset, input.workspaceId);
  findProject(dataset, input.workspaceId, input.projectId);

  const actorAccess = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!actorAccess.role) {
    return {
      decision: "hidden",
      reason: "Actor has no active workspace role for tool access.",
      binding: { status: "ready", reason: "Tool access requires an active workspace role." }
    };
  }

  const scopedTools = dataset.tools.filter((tool) => isResourceInScope(tool, input.workspaceId, input.projectId));
  const scopedTool = findToolByLookup(scopedTools, input.toolName);
  if (!scopedTool) {
    return {
      decision: "not_found",
      reason: "Tool is not registered in this workspace/project scope.",
      binding: { status: "needs_credentials", reason: "No scoped tool matched the requested name." }
    };
  }

  const viewer = resolveResourceViewer(dataset, input.workspaceId, input.actorId, { projectId: input.projectId });
  if (!isAudienceReadable({ dataset, viewer, resource: scopedTool, resourceKind: "tool", requiredPermission: "use" })) {
    return {
      decision: "hidden",
      reason: "Tool is not visible to this actor in the current workspace/project.",
      tool: scopedTool,
      binding: { status: "ready", reason: "Tool binding is ready." }
    };
  }

  if (!isToolAllowedOnSurface(scopedTool, input.surface)) {
    return {
      decision: "hidden",
      reason: "Tool is not visible on the current agent surface.",
      tool: scopedTool,
      binding: { status: "ready", reason: "Tool binding is ready." }
    };
  }

  const binding = resolveToolBindingReadiness(dataset, scopedTool);
  if (binding.status !== "ready") {
    return {
      decision: "binding_blocked",
      reason: binding.reason,
      tool: scopedTool,
      binding
    };
  }

  return {
    decision: "allowed",
    reason: "Tool is visible and binding is ready.",
    tool: scopedTool,
    binding
  };
}

export function resolveToolForScope(dataset: HubDataset, workspaceId: string, projectId: string | undefined, toolName: string): ToolCatalogEntry | undefined {
  const tools = listToolsForScope(dataset, workspaceId, projectId);
  return findToolByLookup(tools, toolName);
}

export function listToolsForScope(dataset: HubDataset, workspaceId: string, projectId?: string): ToolCatalogEntry[] {
  findWorkspace(dataset, workspaceId);
  findProject(dataset, workspaceId, projectId);
  return dataset.tools.filter((item) => isResourceInScope(item, workspaceId, projectId));
}

export function planToolRoute(tool: ToolCatalogEntry): ToolRoutePlan {
  const gated = requiresApproval(tool);
  return {
    tool,
    aliases: toolNameAliases(tool),
    requiresApproval: gated,
    allowedWithoutApproval: !gated,
    reason: gated
      ? `${tool.name} is ${tool.riskLevel} risk and must pass an approval gate before execution.`
      : `${tool.name} is read-only or explicitly ungated.`
  };
}
