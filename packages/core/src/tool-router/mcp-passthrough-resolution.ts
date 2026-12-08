import { currentMcpConnectionAdapter, mcpConnectionIsOpenable } from "../extensions/mcp-connections.js";
import { resolveMcpPassthroughToolOnStore } from "../extensions/mcp-tool-sync.js";
import { isMcpStdioHostAllowlistError, LOCAL_MCP_STDIO_ALLOWLIST_ENV, MCP_STDIO_HOST_ALLOWLIST_FAILURE, McpStdioHostAllowlistError } from "../mcp-config.js";
import { sha256 } from "../receipt.js";
import type { McpConnection, ToolCatalogEntry } from "../types.js";
import type { ToolInvocationInput, ToolInvocationPassthroughInput } from "./types.js";

// MCP passthrough identity resolution for the governed router (moved verbatim out of
// orchestrator.ts by A-TROUTER-3): the local-only phase-one resolution of a provider-tool-only call,
// the post-gate live resolution across deferred connections, and the shared error/ref helpers.

export function withMcpConnectionListHint(error: unknown, connectionRef: string): Error {
  let message = "MCP connection discovery failed with an unreadable error.";
  let original: Error | undefined;
  try {
    if (error instanceof Error) {
      const candidate = error.message;
      if (typeof candidate === "string") {
        message = candidate;
        original = error;
      }
    } else if (error === null || (typeof error !== "object" && typeof error !== "function")) {
      message = String(error);
    }
    // Unknown objects are not diagnostic text: do not execute their coercion hooks.
  } catch {
    // Even an Error's message or prototype inspection can be unreadable.
  }
  if (!message.includes(`MCP connection "${connectionRef}" was not found in this scope.`)) {
    return original ?? new Error(message);
  }
  return new Error(
    `MCP connection "${connectionRef}" was not found in this scope. ` +
    "Run `hub integrations --json` to list registered MCP connections, then pass an id or unique name."
  );
}

function mcpConnectionInInvocationScope(
  connection: McpConnection,
  input: Pick<ToolInvocationPassthroughInput, "workspaceId" | "projectId">
): boolean {
  if (connection.workspaceId !== input.workspaceId) return false;
  if (!input.projectId) return connection.scope === "global" && !connection.projectId;
  return connection.scope === "global" || connection.projectId === input.projectId;
}

function quotedConnectionRefs(connections: McpConnection[]): string {
  return [...connections]
    .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    .map((connection) => `${connection.name} (${connection.id}, ${connection.transport})`)
    .join(", ");
}

function isMcpPassthroughToolNotFoundError(
  error: unknown
): error is Error & { code: "mcp_passthrough_tool_not_found" } {
  return error instanceof Error
    && "code" in error
    && error.code === "mcp_passthrough_tool_not_found";
}

export async function resolveMcpProviderToolLocally(
  input: ToolInvocationPassthroughInput,
  providerToolName: string
): Promise<{
  connectionRef: string;
  deferredConnectionRefs?: string[];
  tool: ToolCatalogEntry;
  schemaHash: string;
  schemaVerified: boolean;
}> {
  const usablePolicyName = providerToolName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  if (!usablePolicyName) {
    throw new Error(`MCP tool ${providerToolName} has no usable policy-resource name.`);
  }

  const scopedConnections = input.store.snapshot().mcpConnections
    .filter((connection) => mcpConnectionInInvocationScope(connection, input));
  if (scopedConnections.length === 0) {
    throw new Error(
      `No MCP connections were found in this scope while resolving provider tool "${providerToolName}". ` +
      "Register a connection or pass an explicit connectionRef + providerToolName."
    );
  }
  const enabledConnections = scopedConnections.filter((connection) => connection.enabled);
  if (enabledConnections.length === 0) {
    throw new Error(
      `All MCP connections in this scope are disabled while resolving provider tool "${providerToolName}". ` +
      "Enable a connection before retrying."
    );
  }
  // A half-registered row (enabled, but no endpoint descriptor) can never be opened. On the
  // EXPLICIT connectionRef path that is an honest error about the row the caller named. HERE the
  // caller named no connection, so such a row must not fail a fan-out that a healthy sibling can
  // answer — drop it, and only complain when nothing openable is left. Live shape that forced
  // this: the endpoint-less mem0 row sitting alongside working connections.
  const openableConnections = enabledConnections.filter(mcpConnectionIsOpenable);
  if (openableConnections.length === 0) {
    throw new Error(
      `Every enabled MCP connection in this scope is missing an endpoint descriptor while resolving provider tool "${providerToolName}". ` +
      "Re-register a connection with an endpoint, or pass an explicit connectionRef + providerToolName. " +
      `Connection refs: ${quotedConnectionRefs(enabledConnections)}.`
    );
  }
  const localResolutions = await Promise.all(openableConnections.map(async (connection) => ({
    connection,
    resolution: await resolveMcpPassthroughToolOnStore(input.store, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      connectionRef: connection.id,
      providerToolName,
      adapter: undefined
    })
  })));
  const curatedMatches = localResolutions.filter((candidate) => candidate.resolution.curated);
  if (curatedMatches.length > 1) {
    throw new Error(
      `Provider tool "${providerToolName}" is exposed by multiple enabled MCP connections in this scope. ` +
      "Retry with an explicit connectionRef + providerToolName. " +
      `Candidate connection refs: ${quotedConnectionRefs(curatedMatches.map(({ connection }) => connection))}.`
    );
  }
  if (curatedMatches.length === 1 || openableConnections.length === 1) {
    const selected = curatedMatches[0] ?? localResolutions[0]!;
    return {
      connectionRef: selected.connection.id,
      tool: selected.resolution.tool,
      schemaHash: selected.resolution.schemaHash,
      schemaVerified: selected.resolution.schemaVerified
    };
  }

  const provisional = localResolutions[0]!;
  const segment = providerToolName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  const tool: ToolCatalogEntry = {
    ...provisional.resolution.tool,
    id: sha256(`mcp-provider-tool-only:${input.workspaceId}:${input.projectId ?? ""}:${providerToolName}`),
    connectionId: undefined,
    name: `mcp.${segment}`,
    namespace: "mcp",
    description: `MCP provider tool ${providerToolName}.`,
    riskLevel: "external",
    requiresApproval: true,
    inputSchema: {},
    metadata: {
      passthrough: true,
      providerToolName,
      schemaVerified: false,
      connectionResolution: "deferred"
    }
  };
  return {
    connectionRef: provisional.connection.id,
    deferredConnectionRefs: openableConnections.map((connection) => connection.id),
    tool,
    schemaHash: sha256({}),
    schemaVerified: false
  };
}

export async function resolveMcpProviderToolAcrossConnections(
  input: ToolInvocationInput,
  providerToolName: string,
  connectionRefs: string[]
): Promise<Awaited<ReturnType<typeof resolveMcpPassthroughToolOnStore>>> {
  const adapter = currentMcpConnectionAdapter();
  const connectionRefSet = new Set(connectionRefs);
  const candidateConnections = input.store.snapshot().mcpConnections
    .filter((connection) => connectionRefSet.has(connection.id));
  if (!adapter) {
    throw new Error(
      `Provider tool "${providerToolName}" cannot be resolved across multiple enabled MCP connections because ` +
      "live schema discovery is unavailable. Retry with an explicit connectionRef + providerToolName. " +
      `Enabled connection refs: ${quotedConnectionRefs(candidateConnections)}.`
    );
  }

  const probes = await Promise.all(connectionRefs.map(async (connectionRef) => {
    try {
      const resolution = await resolveMcpPassthroughToolOnStore(input.store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        connectionRef,
        providerToolName,
        adapter,
        resolveCredential: input.resolveCredential
      });
      return { connectionRef, resolution, matches: true as const };
    } catch (error) {
      return {
        connectionRef,
        matches: false as const,
        ...(isMcpPassthroughToolNotFoundError(error) ? {} : {
          discoveryError: true as const,
          hostAllowlistFailure: isMcpStdioHostAllowlistError(error)
        })
      };
    }
  }));
  const matches = probes.filter((probe) => probe.matches);
  if (matches.length > 1) {
    throw new Error(
      `Provider tool "${providerToolName}" is exposed by multiple enabled MCP connections in this scope. ` +
      "Retry with an explicit connectionRef + providerToolName. " +
      `Candidate connection refs: ${quotedConnectionRefs(candidateConnections.filter((connection) => matches.some((match) => match.connectionRef === connection.id)))}.`
    );
  }
  const discoveryFailures = probes.filter((probe) => "discoveryError" in probe);
  if (discoveryFailures.length > 0) {
    const allowlistRemediation = discoveryFailures.some((probe) => "hostAllowlistFailure" in probe && probe.hostAllowlistFailure)
      ? ` ${MCP_STDIO_HOST_ALLOWLIST_FAILURE}; configure ${LOCAL_MCP_STDIO_ALLOWLIST_ENV} on the host with the exact command and args.`
      : "";
    const message =
      `Provider tool "${providerToolName}" could not be resolved unambiguously because live schema discovery failed ` +
      `for connection refs: ${quotedConnectionRefs(candidateConnections.filter((connection) => discoveryFailures.some((failure) => failure.connectionRef === connection.id)))}. ` +
      `Retry with an explicit connectionRef + providerToolName.${allowlistRemediation}`;
    throw allowlistRemediation ? new McpStdioHostAllowlistError(message) : new Error(message);
  }
  if (matches.length === 1) return matches[0]!.resolution;
  throw new Error(
    `MCP tool "${providerToolName}" was not returned by any enabled connection in this scope. ` +
    "Run `hub integrations --json` to inspect registered connections, then retry with an explicit connectionRef if needed."
  );
}
