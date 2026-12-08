import { ContextDeliveryStdioTransport } from "./context-delivery-stdio.js";
import { installProcessExitDrain, mem0CredentialRefWorkspace, resolveMem0HostCredential } from "@serai/core";
import { createHttpTunnelTransportCapabilities, startTunnelMcpServer } from "./http.js";
import {
  composioAdapterFromEnv,
  configureStdioTransportCapabilities,
  advertiseFullCatalog,
  enableLegacyContextBundle,
  server,
  toolLoader,
  getRuntimeStore
} from "./server-context.js";
import { createProductionMcpHostCommandAdapters } from "./host-command-runtime.js";
import { ensureMcpHubTokenFromAgentConfig } from "./agent-token-bootstrap.js";
import { BOOTSTRAP_DOMAINS, ensureDomainModule, prefetchDomainModules } from "./domain-modules.js";
import { PROXY_TOOL_DOMAIN } from "./proxy-tools.js";
import { HUB_TOOL_DOMAIN_MAP, HUB_TOOL_DOMAINS, type HubToolDomain } from "./tool-domains.js";
import {
  availableTransportCapability,
  createTransportCapabilitySet,
  unavailableTransportCapability
} from "./tool-loader.js";

const stdioComposioAdapter = composioAdapterFromEnv();
// W-36-20: the adapter factory only reads `store` when SERAI_HOST_COMMAND_ENABLED=1 gates the
// host-command runtime on, so the store is reached through a getter — a disabled host-command
// runtime must not be the thing that constructs the store at module import.
const hostCommandAdapters = await createProductionMcpHostCommandAdapters({
  get store() { return getRuntimeStore(); }
});
configureStdioTransportCapabilities(createTransportCapabilitySet({
  transport: "stdio",
  composioAdapter: stdioComposioAdapter
    ? availableTransportCapability(stdioComposioAdapter)
    : unavailableTransportCapability(
        "Neither SERAI_COMPOSIO_API_KEY nor COMPOSIO_API_KEY is configured for stdio."
      ),
  credentialResolver: availableTransportCapability(async (credentialRef) => {
    // Core validates the connection workspace before this transport callback is reached. Thread
    // the full-form ref's workspace into the host resolver so the legacy env fallback remains
    // usable without weakening the resolver for unscoped callers.
    const credential = resolveMem0HostCredential(
      credentialRef,
      process.env,
      mem0CredentialRefWorkspace(credentialRef)
    );
    if (!credential) throw new Error("No host credential is available for this vault reference.");
    return credential;
  })
}));
const httpTunnelTransportCapabilities = createHttpTunnelTransportCapabilities();

function scheduleBootstrappedHubTokenRefresh(delayMs: number | undefined): void {
  const timer = setTimeout(async () => {
    try {
      const refreshed = await ensureMcpHubTokenFromAgentConfig({ store: getRuntimeStore(), forceRefresh: true });
      if (refreshed.status === "minted" || refreshed.status === "unavailable") {
        scheduleBootstrappedHubTokenRefresh(refreshed.refreshAfterMs ?? 60_000);
      }
    } catch {
      scheduleBootstrappedHubTokenRefresh(60_000);
    }
  }, delayMs ?? 60_000);
  timer.unref?.();
}

// Finding #12: lazy mode imports only the bootstrap-bearing domain modules before connect.
// AX-9's explicit full-catalog mode imports every static domain so a host can index and defer
// the schemas itself. The catalog-hydrated proxies domain remains dynamic in both modes.
if (process.env.SERAI_MCP_NO_AUTOSTART !== "1") {
  // W-36-20: this is the first deliberate construction of the runtime store on the autostart
  // path. It stays BEFORE connect: the hub-token bootstrap resolves the agent enrollment that
  // fixes this process's authorized workspace/actor, and that authorization must not slide past
  // the point where the first manifest is published.
  const store = getRuntimeStore();
  if (store.flush) {
    installProcessExitDrain({ flush: store.flush.bind(store) });
  }
  const bootstrap = await ensureMcpHubTokenFromAgentConfig({ store });
  if (bootstrap.status === "minted") scheduleBootstrappedHubTokenRefresh(bootstrap.refreshAfterMs);
}

const startupDomains: readonly HubToolDomain[] = advertiseFullCatalog
  ? HUB_TOOL_DOMAINS.filter((domain): domain is HubToolDomain => domain !== PROXY_TOOL_DOMAIN)
  : BOOTSTRAP_DOMAINS;
// W-36-19: pay every startup domain's module import concurrently, then register them one at a
// time in the deterministic startupDomains order. Registration order fixes the byte order of the
// first tools/list response, so it must not inherit whichever dynamic import resolved first.
await prefetchDomainModules(startupDomains);
for (const domain of startupDomains) {
  await ensureDomainModule(domain);
}
// Full-catalog publication happens before connect. Clearing this attribution batch
// keeps the first compatibility hub_load_tools call an honest idempotent no-op.
toolLoader.drainPendingPublished();

export function mcpCatalogExposureStartupFields(): {
  exposureMode: "full-catalog" | "lazy";
  advertisedCount: number;
  deferredCount: number;
} {
  const eligibleNames = Object.keys(HUB_TOOL_DOMAIN_MAP).filter(
    (name) => enableLegacyContextBundle || name !== "hub_get_context"
  );
  const advertisedCount = eligibleNames.filter((name) => toolLoader.isLoaded(name)).length;
  return {
    exposureMode: advertiseFullCatalog ? "full-catalog" : "lazy",
    advertisedCount,
    deferredCount: eligibleNames.length - advertisedCount
  };
}


// P2.R1: the auto-start is guarded so the module can be imported (e.g. by tests) to
// exercise the real bootstrap tool set without opening a stdio transport. In normal
// operation the guard is absent and the server connects exactly as before. The eager
// bootstrap registration above already ran at module load, so capabilities
// ({tools:{listChanged:true}}) are advertised before this connect.
if (process.env.SERAI_MCP_NO_AUTOSTART !== "1") {
  process.stderr.write(`${JSON.stringify({
    event: "serai_mcp_catalog_exposure",
    ...mcpCatalogExposureStartupFields()
  })}\n`);
  const transport = new ContextDeliveryStdioTransport();
  await server.connect(transport);

  // Optional Claude Managed Agents tunnel target (ADR 0013): serve the same governed
  // hub surface over OAuth-gated HTTP alongside stdio when a port is configured.
  const tunnelPort = process.env.SERAI_MCP_HTTP_PORT ? Number(process.env.SERAI_MCP_HTTP_PORT) : undefined;
  if (tunnelPort && Number.isFinite(tunnelPort)) {
    startTunnelMcpServer({
      store: getRuntimeStore(),
      port: tunnelPort,
      host: process.env.SERAI_MCP_HTTP_HOST,
      transportCapabilities: httpTunnelTransportCapabilities,
      hostCommandAdapter: hostCommandAdapters.http
    });
  }
}

// P2.R1/AX-9: exported for in-process tests of both bootstrap-only and full-catalog manifests.
// Not used by the stdio entrypoint.
export { server, toolLoader };
