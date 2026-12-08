import { isRawObjectJsonSchema } from "./delegation.js";
import { isToolActive, listResolvedToolsForContext } from "./context/tools.js";
import { hasMcpConnectionRoute, notImplementedBackends } from "./tool-router/backends.js";
import type { AgentSurface, HubDataset, ToolCatalogEntry } from "./types.js";

export const MCP_TOOL_NAME_MAX_LENGTH = 128;
/** Shared MCP input field for governed invocations; schema and rendered hints must use this key. */
export const HUB_INVOKE_TOOL_INPUT_FIELD = "toolInput" as const;

export function proxyToolDescription(tool: Pick<ToolCatalogEntry, "description">): string {
  return `${tool.description}\nGoverned by Serai; policy decisions and receipts are recorded.`;
}

export interface ProxyToolSpec {
  name: string;
  catalogToolName: string;
  description: string;
  rawInputSchema: Record<string, unknown>;
  connectionRef?: string;
  providerToolName?: string;
}

export interface ProxyScope {
  workspaceId: string;
  projectId?: string;
  actorId: string;
  surface: AgentSurface;
}

function sanitizeSegment(value: string): string {
  return value
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "") || "tool";
}

function nameWithSuffix(base: string, ordinal: number): string {
  const suffix = ordinal === 1 ? "" : `_${ordinal}`;
  return `${base.slice(0, MCP_TOOL_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
}

function hasExecutableCatalogRoute(tool: ToolCatalogEntry): boolean {
  // "manual" alone does not decide executability — the route does. A manual entry bound to
  // a connection executes through that connection; a governed host-command ephemeral tool
  // executes through its resolver gate. Only routeless manual entries are reference-only.
  const manualWithRoute = hasMcpConnectionRoute(tool) || tool.executorBackend === "host-command";
  return (tool.provider !== "manual" || manualWithRoute) &&
    !(tool.executorBackend && notImplementedBackends.includes(tool.executorBackend));
}

/** Build the stable proxy name/schema projection for an already-scoped tool set. */
export function generateProxyToolSpecsFromTools(
  tools: ToolCatalogEntry[],
  options: { reservedNames?: Iterable<string> } = {}
): ProxyToolSpec[] {
  // The router resolves a catalog name to its first visible row. Choose that row
  // before sorting or filtering for executable schemas, so a shadowed row can
  // never publish a different contract or manufacture an unreachable alias.
  const byName = new Map<string, ToolCatalogEntry>();
  for (const tool of tools) if (!byName.has(tool.name)) byName.set(tool.name, tool);
  const eligible = [...byName.values()]
    .filter(isToolActive)
    .filter(hasExecutableCatalogRoute)
    .filter((tool) => isRawObjectJsonSchema(tool.inputSchema))
    .sort((a, b) =>
      a.namespace.localeCompare(b.namespace) ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id)
    );
  const usedNames = new Set(options.reservedNames ?? []);

  return eligible.map((tool) => {
    // Imported MCP tools are cataloged as "<connection>.<tool>" with the connection as
    // their namespace; strip the duplicated prefix so the proxy reads hub_<conn>_<tool>.
    const bareToolName = tool.name.startsWith(`${tool.namespace}.`)
      ? tool.name.slice(tool.namespace.length + 1)
      : tool.name;
    const base = sanitizeSegment(`hub_${sanitizeSegment(tool.namespace)}_${sanitizeSegment(bareToolName)}`)
      .slice(0, MCP_TOOL_NAME_MAX_LENGTH);
    let ordinal = 1;
    let proxyName = nameWithSuffix(base, ordinal);
    while (usedNames.has(proxyName)) {
      ordinal += 1;
      proxyName = nameWithSuffix(base, ordinal);
    }
    usedNames.add(proxyName);
    return {
      name: proxyName,
      catalogToolName: tool.name,
      description: proxyToolDescription(tool),
      rawInputSchema: tool.inputSchema,
      connectionRef: tool.connectionId,
      providerToolName: tool.providerToolSlug
    };
  });
}

/** Build a stable, collision-free MCP name set from the currently visible catalog. */
export function generateProxyToolSpecs(
  dataset: HubDataset,
  scope: ProxyScope,
  options: { reservedNames?: Iterable<string> } = {}
): ProxyToolSpec[] {
  return generateProxyToolSpecsFromTools(
    listResolvedToolsForContext(dataset, scope),
    options
  );
}

/** Exact one-call spelling for an executable context-frame tool hint. */
export function executableToolInvoke(
  tool: ToolCatalogEntry,
  proxySpecs: readonly ProxyToolSpec[]
): string | undefined {
  if (!hasExecutableCatalogRoute(tool)) return undefined;
  const proxy = proxySpecs.find((candidate) => candidate.catalogToolName === tool.name);
  if (proxy) return `${proxy.name}({...})`;
  if (!tool.connectionId || !tool.providerToolSlug) return undefined;
  return `hub_invoke_tool({connectionRef:${JSON.stringify(tool.connectionId)},providerToolName:${JSON.stringify(tool.providerToolSlug)},${HUB_INVOKE_TOOL_INPUT_FIELD}:{...}})`;
}
