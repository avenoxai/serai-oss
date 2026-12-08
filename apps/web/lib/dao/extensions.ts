import {
  deriveExecutorBackendStatuses,
  listExtensionReadiness,
  resolveExecutorBackend,
  type ConnectorReadiness,
  type ExecutorBackendStatusMap,
  type ExtensionCatalogEntry,
  type ProjectToolBinding,
  type SessionExtensionActivation,
  type ToolCatalogEntry,
  type WorkspaceExtensionInstall
} from "@serai/core";
import { authorizeWebViewer } from "../actor-auth";
import { getRequestDbClient } from "../request-context";
import { loadRuntimeStoreSnapshot } from "../runtime-store";
import { resolveWebScope } from "../scope-resolver";

// The extensions dashboard reads only capability rows (catalog, installs, bindings, activations,
// tools) plus the always-included kernel for viewer auth — skip the other ~50 facet queries.
// Read-only: getExtensionsDashboard only projects over the snapshot and never flushes, so it is
// served from the shared read snapshot (short TTL). See lib/runtime-snapshot-cache.ts.
async function loadStore(scope: { workspaceId?: string; projectId?: string }) {
  return loadRuntimeStoreSnapshot(scope, { sections: ["capabilities"] });
}

function inScope<T extends { workspaceId: string; scope: "global" | "project"; projectId?: string }>(item: T, workspaceId: string, projectId?: string): boolean {
  if (item.workspaceId !== workspaceId) return false;
  if (item.scope === "global") return true;
  return Boolean(projectId && item.projectId === projectId);
}

export type ExtensionCatalogRow = {
  catalog: ExtensionCatalogEntry;
  install?: WorkspaceExtensionInstall;
  bindings: ProjectToolBinding[];
  tools: ToolCatalogEntry[];
  activations: SessionExtensionActivation[];
  readiness: ConnectorReadiness[];
};

export type ExtensionsDashboard = {
  source: "demo" | "supabase";
  // Identity + scope for web-native install mutations (PRD E2). Resolved server-side
  // via authorizeWebViewer so the install dialog POSTs as the real acting agent, not a
  // client-asserted id. Empty strings when the scope could not be resolved.
  actorId: string;
  workspaceId: string;
  projectId: string;
  stats: {
    catalogEntries: number;
    installed: number;
    boundTools: number;
    activeTools: number;
    needsCredentials: number;
    disabled: number;
  };
  rows: ExtensionCatalogRow[];
  tools: ToolCatalogEntry[];
  readiness: ConnectorReadiness[];
  executorBackends: ExecutorBackendStatusMap;
};

export async function getExtensionsDashboard(input: {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
} = {}): Promise<ExtensionsDashboard> {
  const db = await getRequestDbClient();
  const scope = await resolveWebScope(db, input);
  if ("error" in scope) {
    return {
      source: db.kind === "supabase" ? "supabase" : "demo",
      actorId: "",
      workspaceId: "",
      projectId: "",
      stats: { catalogEntries: 0, installed: 0, boundTools: 0, activeTools: 0, needsCredentials: 0, disabled: 0 },
      rows: [],
      tools: [],
      readiness: [],
      // The web process builds no Composio adapter and no host-command adapter, so neither runs here.
      executorBackends: deriveExecutorBackendStatuses({ allowHostExecution: false, composioAdapterAvailable: false })
    };
  }
  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId });
  const dataset = store.snapshot();
  const { actorId } = await authorizeWebViewer(db, dataset, { workspaceId, projectId, requestedActorId: input.actorId });
  // RDM1001-36: this manifest is computed in the WEB process, which builds no Composio adapter (and no
  // host-command adapter), so a Composio key in the web env must not read as live here. The agent
  // host's live manifest is the hub_list_tools MCP tool's executorBackends.
  const executorBackends = deriveExecutorBackendStatuses({
    allowHostExecution: dataset.workspaces.find((workspace) => workspace.id === workspaceId)?.settings?.allowHostExecution === true,
    composioAdapterAvailable: false
  });

  const catalog = dataset.extensionCatalog.filter((item) => inScope(item, workspaceId, projectId));
  const scopedCatalogEntryIds = new Set(catalog.map((entry) => entry.id));
  const installs = dataset.extensionInstalls.filter(
    (item) => item.workspaceId === workspaceId && scopedCatalogEntryIds.has(item.catalogEntryId)
  );
  const bindings = dataset.projectToolBindings.filter((item) => item.workspaceId === workspaceId && item.projectId === projectId);
  const activations = dataset.sessionExtensionActivations.filter((item) => item.workspaceId === workspaceId && item.projectId === projectId);
  const tools = dataset.tools.filter((item) => inScope(item, workspaceId, projectId));
  const readiness = listExtensionReadiness({ dataset, workspaceId, projectId });

  const rows = catalog.map((entry) => {
    const install = installs.find((item) => item.catalogEntryId === entry.id);
    const entryBindings = bindings.filter((binding) => binding.catalogEntryId === entry.id);
    const toolIds = new Set(entryBindings.map((binding) => binding.toolId));
    return {
      catalog: entry,
      install,
      bindings: entryBindings,
      tools: tools.filter((tool) => toolIds.has(tool.id)),
      activations: activations.filter((activation) => activation.catalogEntryId === entry.id),
      readiness: readiness.filter((item) => item.catalogEntryId === entry.id)
    };
  });

  return {
    source: db.kind === "supabase" ? "supabase" : "demo",
    actorId,
    workspaceId,
    projectId: projectId ?? "",
    stats: {
      catalogEntries: catalog.length,
      installed: installs.length,
      boundTools: bindings.length,
      activeTools: tools.filter((tool) => tool.status === undefined || tool.status === "active").length,
      needsCredentials: readiness.filter((item) => item.status === "needs_credentials").length,
      disabled: readiness.filter((item) => item.status === "disabled").length
    },
    rows,
    tools,
    readiness,
    executorBackends
  };
}

export { resolveExecutorBackend };
