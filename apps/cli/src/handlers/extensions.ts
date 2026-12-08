import { hostFlowlyPathOptions } from "../skill-roots.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import {
  clearMcpToolRiskPinOnStore,
  composioUserId,
  createConnectorProviderAttemptReceipt,
  enableConnector,
  isHostCommandResolverProfileEnabledV0,
  listExtensionReadiness,
  listAgentRegistrationsForScope,
  listToolsForContext,
  listToolsForScope,
  pinMcpToolRiskOnStore,
  planToolRoute,
  readMcpToolRiskPin,
  registerMcpConnection as planMcpConnectionRegistration,
  type ComposioAdapter,
  type ComposioAuthLinkResult,
  type HubStore,
  type McpConnection,
  type ToolCatalogEntry,
  type UUID
} from "@serai/core";
import {
  assertIntegrationProvider,
  assertMcpTransport,
  assertRisk,
  assertSurface,
  parseMaybeJson,
  parseMetadata,
  parseRecordPayload,
  parseStringRecord,
  parseSurfaceList
} from "../cli-validators.js";
import { appliedToolCatalogFilter, boundToolCatalogEntries, filterToolCatalogEntries } from "./tools.js";
import { runImportCommand } from "../import-command.js";
import "../mcp-client-adapter.js";

export interface ExtensionsCommandInput {
  command: string;
  argv: readonly string[];
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  invokeGovernedCliTool: (toolName: string, input: Record<string, unknown>) => Promise<unknown>;
  composioAdapterFromEnv: () => ComposioAdapter | undefined;
  composioToolManifestItems: (value: unknown) => Array<Record<string, unknown>>;
  projectCliMcpConnection: (connection: McpConnection | undefined) => McpConnection | undefined;
}

/**
 * Did the operator actually TYPE this flag? Several flags these handlers read carry schema-wide
 * defaults that have nothing to do with the verb in hand (`--provider` defaults to `composio`,
 * `--namespace` to `agent.note`, `--risk` to `read`), so the parsed value can never answer the
 * question — only the raw argv can.
 *
 * The scan stops at oclif's end-of-flags marker. oclif parses no flag after a bare `--`; it pushes
 * the rest through as positional arguments (`["tools", "--", "--provider", "zzz"]` yields
 * `flags.provider === "composio"`). A scan that matched the token anyway reported a flag as
 * provided while the parsed value was the default nobody asked for: `hub tools -- --provider zzz`
 * silently filtered the catalog by `composio`, and `hub mcp-tool-pin -- --risk destructive` slipped
 * past the guard that exists to refuse an untyped `--risk` rather than pin a tool at `read`.
 *
 * KNOWN LIMIT: oclif consumes a `--` that directly follows a value-taking flag as that flag's
 * VALUE rather than as the marker (`--namePrefix -- --provider zzz` really does set `provider`).
 * Resolving that here would require the flag schema, which this handler does not receive. The
 * mis-read fails toward "the filter was not requested" — an unfiltered catalog the operator can
 * see is wrong — rather than toward silently applying a default nobody typed.
 */
export function explicitFlagInArgv(argv: readonly string[], flag: string): boolean {
  const marker = argv.indexOf("--");
  const parsed = marker === -1 ? argv : argv.slice(0, marker);
  return parsed.some((arg) => arg === `--${flag}` || arg.startsWith(`--${flag}=`));
}

function mcpRisk(argv: readonly string[], flags: Record<string, unknown>) {
  return explicitFlagInArgv(argv, "risk") ? assertRisk(String(flags.risk)) : "write" as const;
}

/**
 * The operator pin, rendered next to the risk it overrides. `hub tools` is where the CLI prints a
 * tool's risk, and a pinned risk that looks like any other risk hides the fact that a human — not
 * the provider — decided it.
 */
function riskPinView(tool: ToolCatalogEntry) {
  const pin = readMcpToolRiskPin(tool);
  return pin ? { riskPin: pin } : {};
}

function mcpTimeoutMs(flags: Record<string, unknown>): number {
  if (flags.timeoutSeconds === undefined) return 30_000;
  const seconds = Number(flags.timeoutSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("--timeoutSeconds must be a positive number.");
  return Math.round(seconds * 1_000);
}

async function dbQueryHostRouteStatus(store: HubStore, workspaceId: UUID) {
  const route = { resolverId: "db-q-v1", command: "invoke-host-command" };
  if (process.env.SERAI_HOST_COMMAND_ENABLED !== "1") {
    return { ...route, available: false, gate: "SERAI_HOST_COMMAND_ENABLED" };
  }
  if (store.snapshot().workspaces.find((workspace) => workspace.id === workspaceId)
    ?.settings?.allowHostExecution !== true) {
    return { ...route, available: false, gate: "workspace.allowHostExecution" };
  }
  try {
    const { loadSecureHostCommandConfig } = await import("../host-command-runtime.js");
    const config = await loadSecureHostCommandConfig();
    return config.profiles.some((profile) =>
      profile.resolverId === "db-q-v1" && isHostCommandResolverProfileEnabledV0(profile))
      ? { ...route, available: true }
      : { ...route, available: false, gate: "host-command.profile" };
  } catch {
    return { ...route, available: false, gate: "host-command.secure-config" };
  }
}

export async function handleExtensionsCommand(input: ExtensionsCommandInput): Promise<unknown> {
  const {
    command,
    argv,
    flags,
    runtimeStore,
    workspaceId,
    projectId,
    actorId,
    invokeGovernedCliTool,
    composioAdapterFromEnv,
    composioToolManifestItems,
    projectCliMcpConnection
  } = input;

  if (command === "registrations") {
    return {
      registrations: listAgentRegistrationsForScope(runtimeStore.snapshot(), workspaceId, projectId, "all")
    };
  }

  if (command === "tools") {
    const scoped = listToolsForContext(runtimeStore.snapshot(), {
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface))
    }).map((tool) => ({ ...planToolRoute(tool), ...riskPinView(tool) }));
    // `--provider` and `--namespace` carry schema-wide defaults (composio / agent.note) that have
    // nothing to do with this verb, so only an explicitly typed flag may narrow the catalog.
    const requested = {
      provider: explicitFlagInArgv(argv, "provider") ? String(flags.provider ?? "") : undefined,
      namespace: explicitFlagInArgv(argv, "namespace") ? String(flags.namespace ?? "") : undefined,
      namePrefix: flags.namePrefix === undefined ? undefined : String(flags.namePrefix),
      nameContains: flags.nameContains === undefined ? undefined : String(flags.nameContains),
      name: explicitFlagInArgv(argv, "name") ? String(flags.name ?? "") : undefined,
      query: explicitFlagInArgv(argv, "query") ? String(flags.query ?? "") : undefined
    };
    const filters = appliedToolCatalogFilter(requested);
    const matched = filterToolCatalogEntries(scoped, requested, (plan) => plan.tool);
    const page = boundToolCatalogEntries(matched, (plan) => plan.tool.name, flags.limit);
    return {
      total: scoped.length,
      totalMatched: matched.length,
      ...(filters ? { filters } : {}),
      ...page,
      catalog: { searched: true, kind: "scoped-governed", surface: String(flags.surface), hostToolsSearched: false },
      hostCommandRoutes: [await dbQueryHostRouteStatus(runtimeStore, workspaceId)],
      ...(page.truncated ? {
        guidance: "Narrow with --name, --query, --provider or --name-prefix; --limit is capped at 100. For cursor pagination use hub_list_tools."
      } : {})
    };
  }

  if (command === "tool:register") {
    const name = flags.name ? String(flags.name) : flags.tool ? String(flags.tool) : "";
    if (!name) throw new Error("tool register requires --name.");
    if (!flags.description) throw new Error("tool register requires --description.");
    throw new Error(
      `Tool '${name}' cannot be registered as an executable manual/local tool. Manual tools are reference-only; ` +
      "connect an MCP or Composio provider, or add a native tool with a wired handler."
    );
  }

  // `memory` moved to handlers/memory.ts (lane-2 memory-spine): record/search/list/delete
  // lifecycle with hub-store recall. Dispatch routes the memory cases there directly.

  if (command === "sources") {
    return {
      contextSources: runtimeStore.snapshot().contextSources.filter((item) => item.workspaceId === workspaceId && (!projectId || item.scope === "global" || item.projectId === projectId))
    };
  }

  if (command === "integrations") {
    const snapshot = runtimeStore.snapshot();
    return {
      integrations: snapshot.integrations.filter((item) => item.workspaceId === workspaceId && (!projectId || item.scope === "global" || item.projectId === projectId)),
      mcpConnections: snapshot.mcpConnections
        .filter((item) => item.workspaceId === workspaceId && (!projectId || item.scope === "global" || item.projectId === projectId))
        .map((connection) => ({
          ...connection,
          ref: connection.id,
          toolCount: snapshot.tools.filter((tool) => tool.connectionId === connection.id && tool.status !== "disabled").length
        }))
    };
  }

  if (command === "catalog") {
    const marketplace = runtimeStore.snapshot().integrations.find((item) => item.workspaceId === workspaceId && item.provider === "composio" && item.appSlug === "composio");
    const connectedApps = runtimeStore.snapshot().integrations.filter(
      (item) =>
        item.workspaceId === workspaceId &&
        item.provider === "composio" &&
        item.appSlug !== "composio" &&
        (!projectId || item.scope === "global" || item.projectId === projectId)
    );
    const importedTools = listToolsForScope(runtimeStore.snapshot(), workspaceId, projectId)
      .filter((tool) => tool.provider === "composio")
      .map((tool) => planToolRoute(tool));

    return {
      marketplace: marketplace
        ? {
            provider: marketplace.provider,
            appSlug: marketplace.appSlug,
            displayName: marketplace.displayName,
            status: marketplace.status,
            catalogMode: marketplace.metadata?.catalogMode,
            agentExposure: marketplace.metadata?.agentExposure,
            certifiedStarterPacks: marketplace.metadata?.certifiedStarterPacks
          }
        : undefined,
      agentBoundary:
        "Agents can discover the Composio marketplace, but can execute only imported governed tools that appear in the scoped tool catalog.",
      connectedApps,
      importedTools
    };
  }

  if (command === "extensions-catalog" || command === "extensions:catalog") {
    const snapshot = runtimeStore.snapshot();
    return {
      catalog: snapshot.extensionCatalog.filter((item) => item.workspaceId === workspaceId && (!projectId || item.scope === "global" || item.projectId === projectId)),
      installs: snapshot.extensionInstalls.filter((item) => item.workspaceId === workspaceId),
      bindings: snapshot.projectToolBindings.filter((item) => item.workspaceId === workspaceId && (!projectId || item.projectId === projectId)),
      activations: snapshot.sessionExtensionActivations.filter((item) => item.workspaceId === workspaceId && (!projectId || item.projectId === projectId))
    };
  }

  if (command === "extensions-install" || command === "extensions:install") {
    if (!flags.catalogEntryId) throw new Error("extensions install requires --catalogEntryId.");
    return runtimeStore.installExtension({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      actorId,
      catalogEntryId: String(flags.catalogEntryId),
      credentialRefs: parseStringRecord(flags.credentialRefs, "--credentialRefs"),
      config: parseRecordPayload(flags.config, "--config"),
      metadata: parseMetadata(flags.metadata)
    });
  }

  if (command === "extensions-disable" || command === "extensions:disable") {
    if (!flags.installId) throw new Error("extensions disable requires --installId.");
    return runtimeStore.disableExtensionInstall({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      actorId,
      installId: String(flags.installId)
    });
  }

  if (command === "extensions-bind" || command === "extensions:bind") {
    if (!flags.installId) throw new Error("extensions bind requires --installId.");
    if (!flags.toolSlug) throw new Error("extensions bind requires --toolSlug.");
    if (!projectId) throw new Error("extensions bind requires project scope. Omit --global.");
    const result = runtimeStore.bindExtensionToolToProject({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      projectId,
      actorId,
      installId: String(flags.installId),
      toolSlug: String(flags.toolSlug),
      allowedSurfaces: parseSurfaceList(flags.allowedSurfaces),
      metadata: parseMetadata(flags.metadata)
    });
    return {
      ...result,
      resource: result.resource
        ? {
            ...result.resource,
            mcpConnection: projectCliMcpConnection(result.resource.mcpConnection)
          }
        : undefined
    };
  }

  if (command === "extensions-activate" || command === "extensions:activate") {
    if (!flags.bindingId) throw new Error("extensions activate requires --bindingId.");
    if (!projectId) throw new Error("extensions activate requires project scope. Omit --global.");
    return runtimeStore.activateSessionExtension({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      sessionId: flags.session ? String(flags.session) : "session_skeleton",
      bindingId: String(flags.bindingId),
      metadata: parseMetadata(flags.metadata)
    });
  }

  if (command === "extensions-readiness" || command === "extensions:readiness") {
    return {
      readiness: listExtensionReadiness({
        dataset: runtimeStore.snapshot(),
        workspaceId,
        projectId
      })
    };
  }

  if (command === "register-mcp") {
    const registrationInput = {
      dataset: runtimeStore.snapshot(),
      workspaceId,
      projectId,
      actorId,
      name: flags.name ? String(flags.name) : "Agent MCP Connection",
      transport: assertMcpTransport(String(flags.transport)),
      endpoint: flags.endpoint ? String(flags.endpoint) : undefined,
      credentialRef: flags.credentialRef ? String(flags.credentialRef) : undefined
    };
    if (flags.importTools !== true) {
      const registration = runtimeStore.registerMcpConnection(registrationInput);
      return {
        ...registration,
        connection: registration.resource,
        toolsImported: false,
        importHint: "Tools were not imported. Re-run with --importTools to perform initialize + tools/list and import governed catalog entries."
      };
    }

    // Normalize through the same pure registration contract before deciding whether an exact
    // connection already exists. This makes repeated register+import calls idempotent without
    // changing record-only registration semantics.
    const planned = planMcpConnectionRegistration(registrationInput);
    if (planned.decision === "block" || !planned.resource) {
      const persisted = runtimeStore.registerMcpConnection(registrationInput);
      return { ...persisted, connection: persisted.resource, toolsImported: false };
    }
    const candidate = planned.resource;
    const existing = runtimeStore.snapshot().mcpConnections.find((connection) =>
      connection.workspaceId === candidate.workspaceId &&
      connection.scope === candidate.scope &&
      connection.projectId === candidate.projectId &&
      connection.name === candidate.name &&
      connection.transport === candidate.transport &&
      connection.endpoint === candidate.endpoint &&
      connection.credentialRef === candidate.credentialRef
    );
    return await invokeGovernedCliTool("hub.register_mcp_connection", {
      ...(existing
        ? { connectionId: existing.id, reusedConnection: true }
        : {
            name: registrationInput.name,
            transport: registrationInput.transport,
            endpoint: registrationInput.endpoint,
            credentialRef: registrationInput.credentialRef
          }),
      importTools: true,
      riskLevel: mcpRisk(argv, flags),
      timeoutMs: mcpTimeoutMs(flags)
    });
  }

  if (command === "mcp-tools") {
    if (!flags.connection) throw new Error("mcp-tools requires --connection <id>.");
    return await invokeGovernedCliTool("hub.register_mcp_connection", {
      connectionId: String(flags.connection),
      importTools: flags.import === true,
      reusedConnection: true,
      riskLevel: mcpRisk(argv, flags),
      timeoutMs: mcpTimeoutMs(flags)
    });
  }

  // Pinning is a privileged LOCAL governance edit, not a provider call: it never opens the MCP
  // connection, so it does not go through `invokeGovernedCliTool` the way discovery does. The core
  // function writes its own receipt and refuses anything below an owner/admin seat.
  if (command === "mcp-tool-pin") {
    if (!flags.tool) throw new Error("mcp-tool-pin requires --tool <catalog tool name or id>.");
    // `--risk` carries a schema-wide default of "read", so only an explicitly typed flag counts —
    // silently pinning at "read" because the operator forgot the flag would be the worst outcome.
    if (!explicitFlagInArgv(argv, "risk")) {
      throw new Error("mcp-tool-pin requires --risk <read|write|external|destructive>.");
    }
    if (!flags.reason) throw new Error("mcp-tool-pin requires --reason explaining the decision.");
    const result = pinMcpToolRiskOnStore(runtimeStore, {
      workspaceId,
      projectId,
      actorId,
      toolRef: String(flags.tool),
      riskLevel: assertRisk(String(flags.risk)),
      reason: String(flags.reason)
    });
    return { ...result, tool: { ...result.tool, ...riskPinView(result.tool) } };
  }

  if (command === "mcp-tool-unpin") {
    if (!flags.tool) throw new Error("mcp-tool-unpin requires --tool <catalog tool name or id>.");
    if (!flags.reason) throw new Error("mcp-tool-unpin requires --reason explaining the decision.");
    return clearMcpToolRiskPinOnStore(runtimeStore, {
      workspaceId,
      projectId,
      actorId,
      toolRef: String(flags.tool),
      reason: String(flags.reason)
    });
  }

  if (command === "enable-connector") {
    const provider = assertIntegrationProvider(String(flags.provider));
    const appSlug = flags.name ? String(flags.name) : "custom-app";
    const adapter = provider === "composio" ? composioAdapterFromEnv() : undefined;
    const listProviderTools = adapter?.listTools;
    const createProviderAuthLink = adapter?.createAuthLink;
    let toolDefinitions: Array<Record<string, unknown>> | undefined;
    const requestedToolSlugs = flags.toolSlug ? String(flags.toolSlug).split(",").map((item) => item.trim()).filter(Boolean) : undefined;
    const riskLevel = assertRisk(String(flags.risk));
    if (flags.toolManifest) {
      const manifest = parseMaybeJson(readFileSync(String(flags.toolManifest), "utf8"));
      toolDefinitions = composioToolManifestItems(manifest);
    }
    const preflight = enableConnector({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      projectId,
      actorId,
      provider,
      appSlug,
      displayName: flags.description ? String(flags.description) : undefined,
      providerConnectionId: flags.providerConnectionId ? String(flags.providerConnectionId) : undefined,
      credentialRef: flags.credentialRef ? String(flags.credentialRef) : undefined,
      toolSlugs: requestedToolSlugs,
      toolDefinitions,
      riskLevel,
      authConfigId: flags.authConfigId ? String(flags.authConfigId) : undefined
    });
    if (preflight.decision === "block") {
      return { ...preflight, receipt: runtimeStore.appendReceipt(preflight.receipt) };
    }
    const requiresToolDiscovery = !toolDefinitions && provider === "composio" && Boolean(listProviderTools) && Boolean(requestedToolSlugs?.length || flags.query);
    const requiresAuthLink = provider === "composio" && Boolean(flags.authConfigId) && Boolean(createProviderAuthLink);
    const providerAttemptReceipt = (requiresToolDiscovery || requiresAuthLink)
      ? runtimeStore.appendReceipt(createConnectorProviderAttemptReceipt({
          workspaceId,
          projectId,
          actorId,
          provider,
          appSlug,
          providerConnectionId: flags.providerConnectionId ? String(flags.providerConnectionId) : undefined,
          toolSlugs: requestedToolSlugs,
          query: flags.query ? String(flags.query) : undefined,
          maxTools: typeof flags.maxItems === "number" ? flags.maxItems : undefined,
          authConfigId: flags.authConfigId ? String(flags.authConfigId) : undefined,
          callbackUrl: flags.callbackUrl ? String(flags.callbackUrl) : undefined,
          requiresToolDiscovery,
          requiresAuthLink
        }))
      : undefined;
    if (requiresToolDiscovery) {
      const catalog = await listProviderTools!({
        toolkitSlug: appSlug,
        toolSlugs: requestedToolSlugs,
        query: flags.query ? String(flags.query) : undefined,
        limit: typeof flags.maxItems === "number" ? flags.maxItems : 100
      });
      toolDefinitions = catalog.tools as unknown as Array<Record<string, unknown>>;
    }
    let authLink: ComposioAuthLinkResult | undefined;
    if (provider === "composio" && flags.authConfigId) {
      if (!createProviderAuthLink) throw new Error("Composio auth link creation requires COMPOSIO_API_KEY or SERAI_COMPOSIO_API_KEY.");
      authLink = await createProviderAuthLink({
        userId: composioUserId({ workspaceId, projectId, actorId }),
        authConfigId: String(flags.authConfigId),
        callbackUrl: flags.callbackUrl ? String(flags.callbackUrl) : undefined,
        alias: flags.providerConnectionId ? String(flags.providerConnectionId) : undefined
      });
    }
    return runtimeStore.enableConnector({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      projectId,
      actorId,
      provider,
      appSlug,
      displayName: flags.description ? String(flags.description) : undefined,
      providerConnectionId: flags.providerConnectionId ? String(flags.providerConnectionId) : undefined,
      credentialRef: flags.credentialRef ? String(flags.credentialRef) : undefined,
      toolSlugs: requestedToolSlugs,
      toolDefinitions,
      riskLevel,
      authConfigId: flags.authConfigId ? String(flags.authConfigId) : undefined,
      authLink,
      providerAttemptReceiptId: providerAttemptReceipt?.id
    });
  }

  if (command === "import") {
    // Onboard a user's EXISTING on-disk Claude Code / Codex skills + MCP
    // servers into the hub. Dry-run by default; --apply commits through the
    // governed self-service sinks (receipts auto-emitted). --surface filters
    // to one surface; omit it to scan both. --skills/--mcp narrow the kinds.
    const home = flags.homeDir ? String(flags.homeDir) : homedir();
    const rawSurface = String(flags.surface);
    const surfaceProvided = argv.some((arg) => arg === "--surface" || arg.startsWith("--surface="));
    if (surfaceProvided && rawSurface !== "claude-code" && rawSurface !== "codex") {
      return { error: `hub import supports --surface claude-code or codex (got "${rawSurface}").` };
    }
    const wantSkills = flags.skills === true;
    const wantMcp = flags.mcp === true;
    return runImportCommand({
      workspaceId,
      projectId,
      actorId,
      homeDir: home,
      ...hostFlowlyPathOptions(flags.homeDir),
      surface: surfaceProvided ? (rawSurface as "claude-code" | "codex") : undefined,
      skills: wantSkills || !wantMcp,
      mcp: wantMcp || !wantSkills,
      apply: flags.apply === true
    });
  }

  throw new Error(`Unsupported extensions command: ${command}`);
}
