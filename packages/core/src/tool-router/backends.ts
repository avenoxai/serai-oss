import type { ExecutorBackendStatusMap, ToolCatalogEntry, ToolExecutorBackend } from "../types.js";
import type { HostCommandRuntimeAdapterV0 } from "../host-commands.js";

export const toolExecutorBackends: ToolExecutorBackend[] = [
  "direct",
  "local-mcp",
  "host-command",
  "composio",
  "cloudflare-sandbox",
  "daytona",
  "modal",
  "vercel"
];

// P5.R7/R9: the four declared-but-unwired managed sandbox backends. The SINGLE source of truth
// the capability manifest and the drift test consume, so neither can claim safe-exec we lack.
export const notImplementedBackends: ToolExecutorBackend[] = ["cloudflare-sandbox", "daytona", "modal", "vercel"];

const managedSandboxBackends: ToolExecutorBackend[] = notImplementedBackends;

export function isManagedSandboxBackend(backend: ToolExecutorBackend): boolean {
  return managedSandboxBackends.includes(backend);
}

/** Historical catalog rows may retain provider=manual while carrying an MCP route. */
export function hasMcpConnectionRoute(
  tool: Pick<ToolCatalogEntry, "connectionId" | "providerToolSlug"> | undefined
): boolean {
  return Boolean(tool?.connectionId && tool.providerToolSlug);
}

/**
 * P5.R7 — derive each executor backend's runtime status from the SAME process-level conditions
 * executeGovernedTool uses, so the capability manifest can never drift from what actually runs.
 * This status helper models the legacy local-mcp stdio gate (`SERAI_LOCAL_MCP_ENABLED=1`). The
 * CLI's separately installed SDK adapter can execute stdio and HTTP servers without that flag, so
 * this process-env-only manifest under-reports that CLI capability. Neither path drops the
 * workspace `allowHostExecution` check or the stdio allowlist. composio is live only where a
 * Composio adapter can execute (RDM1001-34): the
 * host states it through `composioAdapterAvailable` (the stdio MCP host from its resolved transport
 * capability; the HTTP tunnel and the web process pass false, because they never build one), and a
 * host that does not say falls back to the API-key env every host builds its adapter from.
 * SERAI_COMPOSIO_EXECUTION_ENABLED=1 alone is NOT live, since no host builds an adapter without a
 * key; =0 always turns it off. The four managed-sandbox backends are not_implemented. A PURE read
 * of process.env — no side effects, no secret resolution.
 */
export function deriveExecutorBackendStatuses(options: {
  hostCommandAdapter?: HostCommandRuntimeAdapterV0;
  allowHostExecution?: boolean;
  composioAdapterAvailable?: boolean;
} = {}): ExecutorBackendStatusMap {
  const localMcpEnabled = process.env.SERAI_LOCAL_MCP_ENABLED === "1";
  const composioDisabled = process.env.SERAI_COMPOSIO_EXECUTION_ENABLED === "0";
  const composioAdapterAvailable = options.composioAdapterAvailable
    ?? Boolean(process.env.SERAI_COMPOSIO_API_KEY || process.env.COMPOSIO_API_KEY);
  const map = {} as ExecutorBackendStatusMap;
  for (const backend of toolExecutorBackends) {
    if (backend === "direct") {
      map[backend] = { status: "live" };
    } else if (backend === "local-mcp") {
      map[backend] = localMcpEnabled ? { status: "live" } : { status: "flagged_off", featureFlag: "SERAI_LOCAL_MCP_ENABLED" };
    } else if (backend === "host-command") {
      map[backend] = process.env.SERAI_HOST_COMMAND_ENABLED === "1" &&
        options.allowHostExecution === true &&
        options.hostCommandAdapter !== undefined
        ? { status: "live" }
        : { status: "flagged_off", featureFlag: "SERAI_HOST_COMMAND_ENABLED" };
    } else if (backend === "composio") {
      map[backend] = !composioDisabled && composioAdapterAvailable
        ? { status: "live" }
        : { status: "flagged_off", featureFlag: "SERAI_COMPOSIO_EXECUTION_ENABLED" };
    } else {
      map[backend] = { status: "not_implemented" };
    }
  }
  return map;
}

// Resolve where a governed tool call executes. An explicit per-invocation override
// wins, then the tool's declared backend, then a provider-derived default. The hub
// keeps routing, approval consumption, and receipts regardless of the answer.
export function resolveExecutorBackend(
  tool: Pick<ToolCatalogEntry, "provider" | "executorBackend" | "connectionId" | "providerToolSlug"> | undefined,
  override?: ToolExecutorBackend
): ToolExecutorBackend {
  if (override) return override;
  if (tool?.executorBackend) return tool.executorBackend;
  if (tool?.provider === "composio") return "composio";
  if (tool?.provider === "mcp" || hasMcpConnectionRoute(tool)) return "local-mcp";
  return "direct";
}
