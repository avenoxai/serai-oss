import { createDefaultExtensionCatalog } from "../extensions.js";
import { createDefaultCapabilityRecipeManifest } from "../starter-content.js";
import type {
  AgentSurface,
  ExtensionCatalogEntry,
  ProjectToolBinding,
  RecipeManifest,
  ToolCatalogEntry,
  WorkspaceExtensionInstall
} from "../types.js";

interface DemoExtensions {
  extensionCatalog: ExtensionCatalogEntry[];
  nativeExtension: ExtensionCatalogEntry;
  extensionInstalls: WorkspaceExtensionInstall[];
  projectToolBindings: ProjectToolBinding[];
  extensionTools: ToolCatalogEntry[];
  sampleRecipeManifest: RecipeManifest;
}

export function createDemoExtensions(now: string): DemoExtensions {
  const extensionCatalog = createDefaultExtensionCatalog("ws_demo", now).map((entry) => ({
    ...entry,
    id: `ext_cat_${entry.slug.replace(/[^a-z0-9]+/g, "_")}`
  }));
  const extensionCatalogBySlug = new Map(extensionCatalog.map((entry) => [entry.slug, entry]));
  const nativeExtension = extensionCatalogBySlug.get("hub-native")!;
  const githubExtension = extensionCatalogBySlug.get("github-composio")!;
  const localMcpExtension = extensionCatalogBySlug.get("local-mcp-stdio")!;
  const remoteMcpExtension = extensionCatalogBySlug.get("remote-mcp-http")!;
  const extensionInstalls: WorkspaceExtensionInstall[] = [
    {
      id: "ext_install_native",
      workspaceId: "ws_demo",
      scope: "global" as const,
      catalogEntryId: nativeExtension.id,
      installedBy: "agent_codex",
      status: "installed" as const,
      credentialRefs: {},
      config: {},
      installedAt: now
    },
    {
      id: "ext_install_local_mcp_missing",
      workspaceId: "ws_demo",
      scope: "global" as const,
      catalogEntryId: localMcpExtension.id,
      installedBy: "agent_codex",
      status: "installed" as const,
      credentialRefs: {},
      config: {},
      installedAt: now
    },
    {
      id: "ext_install_github_disabled",
      workspaceId: "ws_demo",
      scope: "global" as const,
      catalogEntryId: githubExtension.id,
      installedBy: "agent_codex",
      status: "disabled" as const,
      credentialRefs: { provider: "vault://supabase/github/demo" },
      config: {},
      installedAt: now,
      disabledAt: now,
      disabledBy: "agent_codex"
    },
    {
      id: "ext_install_remote_degraded",
      workspaceId: "ws_demo",
      scope: "global" as const,
      catalogEntryId: remoteMcpExtension.id,
      installedBy: "agent_codex",
      status: "installed" as const,
      credentialRefs: { authorization: "vault://supabase/mcp/remote-http" },
      config: {},
      installedAt: now
    }
  ];
  const projectToolBindings: ProjectToolBinding[] = [
    {
      id: "ext_binding_native_diagnostics",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project" as const,
      installId: "ext_install_native",
      catalogEntryId: nativeExtension.id,
      toolSlug: "diagnostics",
      toolId: "tool_ext_diagnostics",
      allowedSurfaces: ["codex", "cli", "mcp", "web"],
      status: "active" as const,
      boundBy: "agent_codex",
      boundAt: now
    },
    {
      id: "ext_binding_local_mcp_missing",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project" as const,
      installId: "ext_install_local_mcp_missing",
      catalogEntryId: localMcpExtension.id,
      toolSlug: "resource_read",
      toolId: "tool_ext_local_resource_read",
      allowedSurfaces: ["codex", "cli", "mcp"],
      status: "needs_credentials" as const,
      boundBy: "agent_codex",
      boundAt: now,
      metadata: { mcpConnectionId: "mcp_ext_local_missing" }
    },
    {
      id: "ext_binding_github_disabled",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project" as const,
      installId: "ext_install_github_disabled",
      catalogEntryId: githubExtension.id,
      toolSlug: "create_issue",
      toolId: "tool_ext_github_create_issue",
      allowedSurfaces: ["codex", "cli", "mcp"],
      status: "disabled" as const,
      boundBy: "agent_codex",
      boundAt: now
    },
    {
      id: "ext_binding_remote_degraded",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project" as const,
      installId: "ext_install_remote_degraded",
      catalogEntryId: remoteMcpExtension.id,
      toolSlug: "search",
      toolId: "tool_ext_remote_search",
      allowedSurfaces: ["codex", "cli", "mcp"],
      status: "degraded" as const,
      boundBy: "agent_codex",
      boundAt: now,
      metadata: { mcpConnectionId: "mcp_ext_remote_degraded" }
    }
  ];
  const extensionTools: ToolCatalogEntry[] = [
    {
      id: "tool_ext_diagnostics",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project" as const,
      provider: "native" as const,
      providerToolSlug: "diagnostics",
      name: "hub.diagnostics",
      namespace: "hub",
      description: "Generate a support-safe diagnostics bundle.",
      riskLevel: "read" as const,
      requiresApproval: false,
      executorBackend: "direct" as const,
      allowedSurfaces: ["codex", "cli", "mcp", "web"] satisfies AgentSurface[],
      status: "active" as const,
      inputSchema: {
        runId: "string?",
        actorId: "string?",
        surface: "AgentSurface?",
        sessionId: "string?",
        redactionPolicy: "DiagnosticsRedactionPolicy?",
        limit: "number?"
      },
      metadata: {
        extensionCatalogEntryId: nativeExtension.id,
        extensionInstallId: "ext_install_native",
        projectToolBindingId: "ext_binding_native_diagnostics",
        sourceType: "native"
      }
    },
    {
      id: "tool_ext_local_resource_read",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project" as const,
      connectionId: "mcp_ext_local_missing",
      provider: "mcp" as const,
      providerToolSlug: "resource_read",
      name: "local.resource_read",
      namespace: "local",
      description: "Read a resource through a local MCP server.",
      riskLevel: "read" as const,
      requiresApproval: false,
      executorBackend: "local-mcp" as const,
      allowedSurfaces: ["codex", "cli", "mcp"] satisfies AgentSurface[],
      status: "needs_credentials" as const,
      inputSchema: {},
      metadata: {
        extensionCatalogEntryId: localMcpExtension.id,
        extensionInstallId: "ext_install_local_mcp_missing",
        projectToolBindingId: "ext_binding_local_mcp_missing",
        sourceType: "mcp-stdio"
      }
    },
    {
      id: "tool_ext_github_create_issue",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project" as const,
      provider: "composio" as const,
      providerToolSlug: "create_issue",
      name: "github.create_issue",
      namespace: "github",
      description: "Create a GitHub issue through a routed Composio action.",
      riskLevel: "write" as const,
      requiresApproval: true,
      executorBackend: "composio" as const,
      allowedSurfaces: ["codex", "cli", "mcp"] satisfies AgentSurface[],
      status: "disabled" as const,
      inputSchema: {},
      metadata: {
        extensionCatalogEntryId: githubExtension.id,
        extensionInstallId: "ext_install_github_disabled",
        projectToolBindingId: "ext_binding_github_disabled",
        sourceType: "composio"
      }
    },
    {
      id: "tool_ext_remote_search",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project" as const,
      connectionId: "mcp_ext_remote_degraded",
      provider: "mcp" as const,
      providerToolSlug: "search",
      name: "remote.search",
      namespace: "remote",
      description: "Search through a remote MCP server.",
      riskLevel: "external" as const,
      requiresApproval: true,
      executorBackend: "local-mcp" as const,
      allowedSurfaces: ["codex", "cli", "mcp"] satisfies AgentSurface[],
      status: "degraded" as const,
      inputSchema: { query: "string" },
      metadata: {
        extensionCatalogEntryId: remoteMcpExtension.id,
        extensionInstallId: "ext_install_remote_degraded",
        projectToolBindingId: "ext_binding_remote_degraded",
        sourceType: "mcp-streamable-http"
      }
    }
  ];
  // Single source of truth: the demo dataset and first-run provisioning both derive
  // the starter recipe from createDefaultCapabilityRecipeManifest (PRD E1, §4 g1).
  const sampleRecipeManifest: RecipeManifest = createDefaultCapabilityRecipeManifest();

  return {
    extensionCatalog,
    nativeExtension,
    extensionInstalls,
    projectToolBindings,
    extensionTools,
    sampleRecipeManifest
  };
}
