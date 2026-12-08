import { randomUUID } from "node:crypto";
import { resolveActorAccess, type ActorAccessSummary } from "./access.js";
import {
  assertCredentialRefs,
  assertNoRawSecrets,
  credentialRequirementKeyForEnvKey,
  validateMcpRuntimeDescriptor
} from "./mcp-config.js";
import { createReceipt, sha256 } from "./receipt.js";
import { notImplementedBackends } from "./tool-router/backends.js";
import { scoped, slugify } from "./extensions/shared.js";
import type {
  AgentSurface,
  ConnectorReadiness,
  ConnectorVerificationStatus,
  ExtensionCatalogEntry,
  ExtensionCredentialRequirement,
  ExtensionInstallStatus,
  ExtensionReadinessStatus,
  ExtensionRuntimeDescriptor,
  ExtensionSourceType,
  ExtensionToolDefinition,
  HubDataset,
  IntegrationProvider,
  McpConnection,
  ProjectToolBinding,
  SessionExtensionActivation,
  ToolActivationStatus,
  ToolCallReceipt,
  ToolCatalogEntry,
  UUID,
  WorkspaceExtensionInstall
} from "./types.js";

// Extension catalog, install, binding, readiness and activation. The MCP-connection subsystem
// (adapter registry, credential refs, tool sync, passthrough discovery, risk pins) lives in
// extensions/mcp-*.ts and is deliberately NOT imported or re-exported here: this module is on the
// slim hook's eager graph through the store adapters, and no hook path needs the MCP half.

export interface ExtensionMutationResult<TResource> {
  decision: "allow" | "block";
  reason: string;
  requiredPermission: "admin";
  actorAccess: ActorAccessSummary;
  resource?: TResource;
  receipt: ToolCallReceipt;
}

export interface ExtensionBindingResource {
  binding: ProjectToolBinding;
  tool: ToolCatalogEntry;
  mcpConnection?: McpConnection;
  readiness: ConnectorReadiness;
}

export interface ExtensionDisableResource {
  install: WorkspaceExtensionInstall;
  bindings: ProjectToolBinding[];
  tools: ToolCatalogEntry[];
}

export interface ExtensionActivationResource {
  activation: SessionExtensionActivation;
  readiness: ConnectorReadiness;
}

export interface ExtensionCatalogInput {
  workspaceId: UUID;
  projectId?: UUID;
  sourceType: ExtensionSourceType;
  slug: string;
  displayName: string;
  description: string;
  tools?: ExtensionToolDefinition[];
  credentialRequirements?: ExtensionCredentialRequirement[];
  defaultAllowlist?: string[];
  descriptor?: ExtensionRuntimeDescriptor;
  metadata?: Record<string, unknown>;
  createdAt?: string;
}

function providerForSource(sourceType: ExtensionSourceType): IntegrationProvider {
  if (sourceType === "composio") return "composio";
  if (sourceType === "mcp-stdio" || sourceType === "mcp-streamable-http") return "mcp";
  if (sourceType === "native") return "native";
  return "manual";
}

function extensionReceipt(input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  toolName: string;
  status: "planned" | "blocked";
  payload: unknown;
  resource?: unknown;
}): ToolCallReceipt {
  return createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: input.toolName,
    riskLevel: "write",
    status: input.status,
    outputHash: input.resource === undefined ? undefined : sha256(input.resource),
    input: input.payload
  });
}

function extensionGuard<TResource>(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  toolName: string;
  payload: unknown;
  allowReason: string;
  blockReason: string;
  create: () => TResource;
}): ExtensionMutationResult<TResource> {
  const actorAccess = resolveActorAccess(input.dataset, input.workspaceId, input.actorId);
  if (!actorAccess.permissions.includes("admin")) {
    return {
      decision: "block",
      reason: input.blockReason,
      requiredPermission: "admin",
      actorAccess,
      receipt: extensionReceipt({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        toolName: input.toolName,
        status: "blocked",
        payload: input.payload
      })
    };
  }

  try {
    const resource = input.create();
    return {
      decision: "allow",
      reason: input.allowReason,
      requiredPermission: "admin",
      actorAccess,
      resource,
      receipt: extensionReceipt({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        toolName: input.toolName,
        status: "planned",
        payload: input.payload,
        resource
      })
    };
  } catch (error) {
    return {
      decision: "block",
      reason: (error as Error).message,
      requiredPermission: "admin",
      actorAccess,
      receipt: extensionReceipt({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        toolName: input.toolName,
        status: "blocked",
        payload: input.payload
      })
    };
  }
}

function findCatalogEntry(dataset: HubDataset, workspaceId: UUID, catalogEntryId: UUID): ExtensionCatalogEntry {
  // Catalog slugs are stored through `slugify` (createExtensionCatalogEntry), so accept that spelling too.
  const slug = slugify(catalogEntryId);
  const entry = dataset.extensionCatalog.find((item) =>
    item.workspaceId === workspaceId && item.id === catalogEntryId
  ) ?? dataset.extensionCatalog.find((item) => item.workspaceId === workspaceId && item.slug === catalogEntryId)
    ?? (slug ? dataset.extensionCatalog.find((item) => item.workspaceId === workspaceId && item.slug === slug) : undefined);
  if (!entry) throw new Error(`Extension catalog entry ${catalogEntryId} not found.`);
  return entry;
}

function findInstall(dataset: HubDataset, workspaceId: UUID, installId: UUID): WorkspaceExtensionInstall {
  const install = dataset.extensionInstalls.find((item) => item.workspaceId === workspaceId && item.id === installId);
  if (!install) throw new Error(`Extension install ${installId} not found.`);
  return install;
}

function findBinding(dataset: HubDataset, workspaceId: UUID, bindingId: UUID): ProjectToolBinding {
  const binding = dataset.projectToolBindings.find((item) => item.workspaceId === workspaceId && item.id === bindingId);
  if (!binding) throw new Error(`Project tool binding ${bindingId} not found.`);
  return binding;
}

function validateTools(tools: ExtensionToolDefinition[]): ExtensionToolDefinition[] {
  const seen = new Set<string>();
  return tools.map((tool) => {
    const slug = slugify(tool.slug || tool.name);
    if (!slug) throw new Error("Extension tool slug is required.");
    if (seen.has(slug)) throw new Error(`Duplicate extension tool slug ${slug}.`);
    seen.add(slug);
    if (!tool.name.trim()) throw new Error(`Extension tool ${slug} requires a name.`);
    if (!tool.namespace.trim()) throw new Error(`Extension tool ${slug} requires a namespace.`);
    if (tool.executorBackend && notImplementedBackends.includes(tool.executorBackend)) {
      throw new Error(
        `Extension tool ${slug} selects executor backend '${tool.executorBackend}', which is declared for ` +
        "historical compatibility but is not executable."
      );
    }
    assertNoRawSecrets(tool.inputSchema, `Extension tool ${slug} input schema`);
    return {
      ...tool,
      slug,
      providerToolSlug: tool.providerToolSlug ?? slug,
      inputSchema: tool.inputSchema ?? {}
    };
  });
}

function validateCredentialRequirements(requirements: ExtensionCredentialRequirement[]): ExtensionCredentialRequirement[] {
  const seen = new Set<string>();
  return requirements.map((requirement) => {
    const key = slugify(requirement.key);
    if (!key) throw new Error("Extension credential requirement key is required.");
    if (seen.has(key)) throw new Error(`Duplicate extension credential requirement ${key}.`);
    seen.add(key);
    return { ...requirement, key, required: Boolean(requirement.required) };
  });
}

export function createExtensionCatalogEntry(input: ExtensionCatalogInput): ExtensionCatalogEntry {
  const slug = slugify(input.slug);
  if (!slug) throw new Error("Extension catalog slug is required.");
  const descriptor = input.descriptor ? validateMcpRuntimeDescriptor(input.descriptor) : undefined;
  const tools = validateTools(input.tools ?? []);
  const provider = providerForSource(input.sourceType);
  if (provider === "manual" && tools.length > 0) {
    throw new Error(
      `Extension catalog '${slug}' is manual/reference-only and cannot declare executable tools. ` +
      "Use an MCP, Composio, or native source with a wired executor."
    );
  }
  const credentialRequirements = validateCredentialRequirements(input.credentialRequirements ?? []);
  assertNoRawSecrets(input.metadata ?? {}, `Extension catalog ${slug} metadata`);
  return {
    id: randomUUID(),
    workspaceId: input.workspaceId,
    ...scoped(input.projectId),
    sourceType: input.sourceType,
    provider,
    slug,
    displayName: input.displayName,
    description: input.description,
    tools,
    credentialRequirements,
    defaultAllowlist: input.defaultAllowlist?.map(slugify).filter(Boolean) ?? tools.map((tool) => tool.slug),
    descriptor,
    metadata: input.metadata ?? {},
    createdAt: input.createdAt ?? new Date().toISOString()
  };
}

export function createDefaultExtensionCatalog(workspaceId: UUID, now = new Date().toISOString()): ExtensionCatalogEntry[] {
  return [
    createExtensionCatalogEntry({
      workspaceId,
      sourceType: "native",
      slug: "hub-native",
      displayName: "Serai Native Tools",
      description: "Built-in hub tools exposed through the governed router.",
      tools: [{
        slug: "diagnostics",
        name: "hub.diagnostics",
        namespace: "hub",
        description: "Generate a support-safe diagnostics bundle.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {
          runId: "string?",
          actorId: "string?",
          surface: "AgentSurface?",
          sessionId: "string?",
          redactionPolicy: "DiagnosticsRedactionPolicy?",
          limit: "number?"
        },
        executorBackend: "direct"
      }],
      createdAt: now
    }),
    createExtensionCatalogEntry({
      workspaceId,
      sourceType: "composio",
      slug: "github-composio",
      displayName: "GitHub via Composio",
      description: "Selected GitHub actions imported from the Composio marketplace.",
      credentialRequirements: [{ key: "provider", label: "Provider connection", required: true }],
      tools: [{
        slug: "create_issue",
        providerToolSlug: "GITHUB_CREATE_AN_ISSUE",
        name: "github.create_issue",
        namespace: "github",
        description: "Create a GitHub issue through a routed Composio action.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {},
        executorBackend: "composio"
      }],
      createdAt: now
    }),
    createExtensionCatalogEntry({
      workspaceId,
      sourceType: "composio",
      slug: "google-analytics-composio",
      displayName: "Google Analytics via Composio",
      description: "Read campaign and acquisition performance through a governed Google Analytics connection.",
      credentialRequirements: [{ key: "provider", label: "Provider connection", required: true }],
      tools: [{
        slug: "run_report",
        providerToolSlug: "GOOGLE_ANALYTICS_RUN_REPORT",
        name: "google_analytics.run_report",
        namespace: "google_analytics",
        description: "Run a scoped Google Analytics acquisition or campaign report.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {
          type: "object",
          properties: {
            property: { type: "string" },
            dateRanges: { type: "array" },
            dimensions: { type: "array" },
            metrics: { type: "array" }
          },
          required: ["property", "dateRanges", "metrics"]
        },
        executorBackend: "composio"
      }],
      createdAt: now
    }),
    createExtensionCatalogEntry({
      workspaceId,
      sourceType: "composio",
      slug: "twitter-composio",
      displayName: "X / Twitter via Composio",
      description: "Publish approved posts and read post performance through the documented Composio Twitter toolkit.",
      credentialRequirements: [{ key: "provider", label: "Provider connection", required: true }],
      tools: [
        {
          slug: "creation_of_a_post",
          providerToolSlug: "TWITTER_CREATION_OF_A_POST",
          name: "twitter.creation_of_a_post",
          namespace: "twitter",
          description: "Publish an approved post to the connected X / Twitter account.",
          riskLevel: "external",
          requiresApproval: true,
          inputSchema: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"]
          },
          executorBackend: "composio"
        },
        {
          slug: "get_post_analytics",
          providerToolSlug: "TWITTER_GET_POST_ANALYTICS",
          name: "twitter.get_post_analytics",
          namespace: "twitter",
          description: "Read engagement and reach metrics for a published X / Twitter post.",
          riskLevel: "read",
          requiresApproval: false,
          inputSchema: {},
          executorBackend: "composio"
        }
      ],
      createdAt: now
    }),
    createExtensionCatalogEntry({
      workspaceId,
      sourceType: "composio",
      slug: "mailchimp-composio",
      displayName: "Mailchimp via Composio",
      description: "Draft, send, and measure governed email campaigns through Mailchimp.",
      credentialRequirements: [{ key: "provider", label: "Provider connection", required: true }],
      tools: [
        {
          slug: "add_campaign",
          providerToolSlug: "MAILCHIMP_ADD_CAMPAIGN",
          name: "mailchimp.add_campaign",
          namespace: "mailchimp",
          description: "Create a draft email campaign for an audience and content brief.",
          riskLevel: "write",
          requiresApproval: true,
          inputSchema: {},
          executorBackend: "composio"
        },
        {
          slug: "send_campaign",
          providerToolSlug: "MAILCHIMP_SEND_CAMPAIGN",
          name: "mailchimp.send_campaign",
          namespace: "mailchimp",
          description: "Send an approved Mailchimp campaign to its configured audience.",
          riskLevel: "external",
          requiresApproval: true,
          inputSchema: {},
          executorBackend: "composio"
        },
        {
          slug: "get_campaign_report",
          providerToolSlug: "MAILCHIMP_GET_CAMPAIGN_REPORT",
          name: "mailchimp.get_campaign_report",
          namespace: "mailchimp",
          description: "Read delivery, open, click, and unsubscribe metrics for an email campaign.",
          riskLevel: "read",
          requiresApproval: false,
          inputSchema: {},
          executorBackend: "composio"
        }
      ],
      createdAt: now
    }),
    createExtensionCatalogEntry({
      workspaceId,
      sourceType: "mcp-stdio",
      slug: "local-mcp-stdio",
      displayName: "Local MCP Stdio",
      description: "A local stdio MCP server that only executes host-allowlisted command descriptors.",
      credentialRequirements: [{ key: "local-mcp-token", label: "Local MCP token", required: true }],
      tools: [{
        slug: "resource_read",
        name: "local.resource_read",
        namespace: "local",
        description: "Read a resource through a local MCP server.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {},
        executorBackend: "local-mcp"
      }],
      createdAt: now
    }),
    createExtensionCatalogEntry({
      workspaceId,
      sourceType: "mcp-streamable-http",
      slug: "remote-mcp-http",
      displayName: "Remote MCP Streamable HTTP",
      description: "A streamable HTTP MCP server with header names stored separately from credential refs.",
      descriptor: { transport: "streamable-http", url: "https://mcp.example.test/mcp", headerKeys: ["Authorization"], timeoutMs: 8000 },
      credentialRequirements: [{ key: "authorization", label: "Authorization header", required: true }],
      tools: [{
        slug: "search",
        name: "remote.search",
        namespace: "remote",
        description: "Search through a remote MCP server.",
        riskLevel: "external",
        requiresApproval: true,
        inputSchema: { query: "string" },
        executorBackend: "local-mcp"
      }],
      createdAt: now
    }),
    createExtensionCatalogEntry({
      workspaceId,
      sourceType: "manual",
      slug: "manual-vault-reference",
      displayName: "Manual Vault Reference",
      description: "A manually governed credential or operational reference without imported tools.",
      credentialRequirements: [{ key: "operator-ref", label: "Operator reference", required: false }],
      createdAt: now
    }),
    createExtensionCatalogEntry({
      workspaceId,
      sourceType: "acp",
      slug: "future-acp-agent",
      displayName: "Future ACP Agent",
      description: "Future ACP adapter catalog record; activation waits for the governed tool model.",
      metadata: { futureAdapter: true },
      createdAt: now
    })
  ];
}

export function installExtension(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  actorId: UUID;
  catalogEntryId: UUID;
  credentialRefs?: Record<string, string>;
  config?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}): ExtensionMutationResult<WorkspaceExtensionInstall> {
  const { dataset: _dataset, ...payload } = input;
  return extensionGuard({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    toolName: "hub_install_extension",
    payload,
    allowReason: "Extension installed at workspace scope. Project bindings still determine agent-visible tools.",
    blockReason: "Installing extensions requires an admin-capable agent identity.",
    create: () => {
      const catalog = findCatalogEntry(input.dataset, input.workspaceId, input.catalogEntryId);
      const credentialRefs = input.credentialRefs ?? {};
      assertCredentialRefs(credentialRefs);
      assertNoRawSecrets(input.config ?? {}, `Extension install ${catalog.slug} config`);
      assertNoRawSecrets(input.metadata ?? {}, `Extension install ${catalog.slug} metadata`);
      return {
        id: randomUUID(),
        workspaceId: input.workspaceId,
        scope: "global",
        catalogEntryId: catalog.id,
        installedBy: input.actorId,
        status: "installed" as ExtensionInstallStatus,
        credentialRefs,
        config: input.config ?? {},
        metadata: input.metadata ?? {},
        installedAt: new Date().toISOString()
      };
    }
  });
}

function requiredCredentialKeys(catalog: ExtensionCatalogEntry): string[] {
  return catalog.credentialRequirements.filter((item) => item.required).map((item) => item.key);
}

function credentialRequirementKeyForHeaderKey(headerKey: string): string {
  return slugify(headerKey);
}

// Connector credential-health-over-time (PRD operator-activation-loop E2). Lazy-on-read:
// derives a verification status from persisted timestamps + credential presence, with NO
// network probe (a hosted verification loop is deferred — PRD §10 Q3 / N8). Precedence:
// can't-verify (needs_credentials) > recorded failure > overdue (stale) > verified.
export function computeConnectorVerificationStatus(input: {
  needsCredentials?: boolean;
  /** A prior probe recorded a hard failure (persisted on the install). */
  failed?: boolean;
  nextVerificationDue?: string;
  /** "As of" time; defaults to now. Pass explicitly for deterministic staleness math. */
  now?: string | Date;
}): ConnectorVerificationStatus {
  if (input.needsCredentials) return "needs_credentials";
  if (input.failed) return "failed";
  if (input.nextVerificationDue) {
    const nowMs = typeof input.now === "string" ? Date.parse(input.now) : (input.now ?? new Date()).getTime();
    if (Number.isFinite(Date.parse(input.nextVerificationDue)) && nowMs > Date.parse(input.nextVerificationDue)) {
      return "stale";
    }
  }
  return "verified";
}

function readinessForInstall(input: {
  catalog: ExtensionCatalogEntry;
  install: WorkspaceExtensionInstall;
  binding?: ProjectToolBinding;
  tool?: ToolCatalogEntry;
  checkedAt?: string;
}): ConnectorReadiness {
  const base = baseReadinessForInstall(input);
  const verificationStatus = computeConnectorVerificationStatus({
    needsCredentials: base.status === "needs_credentials",
    failed: input.install.verificationStatus === "failed",
    nextVerificationDue: input.install.nextVerificationDue,
    now: input.checkedAt
  });
  return {
    ...base,
    lastVerifiedAt: input.install.lastVerifiedAt,
    nextVerificationDue: input.install.nextVerificationDue,
    verificationStatus
  };
}

function baseReadinessForInstall(input: {
  catalog: ExtensionCatalogEntry;
  install: WorkspaceExtensionInstall;
  binding?: ProjectToolBinding;
  tool?: ToolCatalogEntry;
  checkedAt?: string;
}): ConnectorReadiness {
  const checkedAt = input.checkedAt ?? new Date().toISOString();
  if (input.install.status === "disabled") {
    return {
      status: "disabled",
      reason: "Extension install is disabled.",
      checkedAt,
      catalogEntryId: input.catalog.id,
      installId: input.install.id,
      bindingId: input.binding?.id,
      toolId: input.tool?.id
    };
  }

  const missingCredentialRefs = requiredCredentialKeys(input.catalog).filter((key) => !input.install.credentialRefs[key]);
  if (missingCredentialRefs.length > 0) {
    return {
      status: "needs_credentials",
      reason: `Missing credential refs: ${missingCredentialRefs.join(", ")}.`,
      checkedAt,
      catalogEntryId: input.catalog.id,
      installId: input.install.id,
      bindingId: input.binding?.id,
      toolId: input.tool?.id,
      missingCredentialRefs
    };
  }

  if (input.binding?.status === "disabled" || input.tool?.status === "disabled") {
    return {
      status: "disabled",
      reason: "Project tool binding is disabled.",
      checkedAt,
      catalogEntryId: input.catalog.id,
      installId: input.install.id,
      bindingId: input.binding?.id,
      toolId: input.tool?.id
    };
  }

  if (input.binding?.status === "degraded" || input.tool?.status === "degraded") {
    return {
      status: "degraded",
      reason: "Project tool binding is degraded.",
      checkedAt,
      catalogEntryId: input.catalog.id,
      installId: input.install.id,
      bindingId: input.binding?.id,
      toolId: input.tool?.id
    };
  }

  if (input.binding && !input.tool) {
    return {
      status: "degraded",
      reason: "Project tool binding references a missing project tool.",
      checkedAt,
      catalogEntryId: input.catalog.id,
      installId: input.install.id,
      bindingId: input.binding.id,
      toolId: input.binding.toolId
    };
  }

  if ((input.catalog.sourceType === "mcp-stdio" || input.catalog.sourceType === "mcp-streamable-http") && !input.catalog.descriptor) {
    return {
      status: "degraded",
      reason: "MCP extension is missing a runtime descriptor.",
      checkedAt,
      catalogEntryId: input.catalog.id,
      installId: input.install.id,
      bindingId: input.binding?.id,
      toolId: input.tool?.id
    };
  }

  if (input.catalog.descriptor?.transport === "stdio") {
    const missingEnvCredentialRefs = (input.catalog.descriptor.envKeys ?? [])
      .map((envKey) => credentialRequirementKeyForEnvKey(envKey))
      .filter((key) => key && !input.install.credentialRefs[key]);
    if (missingEnvCredentialRefs.length > 0) {
      return {
        status: "needs_credentials",
        reason: `Missing credential refs for stdio env keys: ${missingEnvCredentialRefs.join(", ")}.`,
        checkedAt,
        catalogEntryId: input.catalog.id,
        installId: input.install.id,
        bindingId: input.binding?.id,
        toolId: input.tool?.id,
        missingCredentialRefs: missingEnvCredentialRefs
      };
    }
  }

  if (input.catalog.descriptor?.transport === "streamable-http") {
    const missingHeaderCredentialRefs = (input.catalog.descriptor.headerKeys ?? [])
      .map((headerKey) => credentialRequirementKeyForHeaderKey(headerKey))
      .filter((key) => key && !input.install.credentialRefs[key]);
    if (missingHeaderCredentialRefs.length > 0) {
      return {
        status: "needs_credentials",
        reason: `Missing credential refs for streamable HTTP header keys: ${missingHeaderCredentialRefs.join(", ")}.`,
        checkedAt,
        catalogEntryId: input.catalog.id,
        installId: input.install.id,
        bindingId: input.binding?.id,
        toolId: input.tool?.id,
        missingCredentialRefs: missingHeaderCredentialRefs
      };
    }
  }

  return {
    status: "ready",
    reason: "Extension is ready for bound project tools.",
    checkedAt,
    catalogEntryId: input.catalog.id,
    installId: input.install.id,
    bindingId: input.binding?.id,
    toolId: input.tool?.id
  };
}

function toolStatusForReadiness(readiness: ExtensionReadinessStatus): ToolActivationStatus {
  if (readiness === "ready") return "active";
  if (readiness === "needs_credentials") return "needs_credentials";
  if (readiness === "disabled") return "disabled";
  return "degraded";
}

function mcpEndpoint(
  descriptor: ExtensionRuntimeDescriptor,
  credentialRefs: Record<string, string>
): { transport: McpConnection["transport"]; endpoint: string } {
  if (descriptor.transport === "stdio") {
    const credentialEnv = Object.fromEntries(
      (descriptor.envKeys ?? []).flatMap((envKey) => {
        const credentialRef = credentialRefs[credentialRequirementKeyForEnvKey(envKey)];
        return credentialRef ? [[envKey, credentialRef]] : [];
      })
    );
    return {
      transport: "stdio",
      endpoint: JSON.stringify({
        command: descriptor.command,
        args: descriptor.args ?? [],
        // Persist env names plus named vault refs. The executor resolves per-env refs at
        // spawn time and never fans one connection secret out to every env key.
        envKeys: descriptor.envKeys ?? [],
        credentialEnv: Object.keys(credentialEnv).length > 0 ? credentialEnv : undefined,
        timeoutMs: descriptor.timeoutMs
      })
    };
  }
  const credentialHeaders = Object.fromEntries(
    (descriptor.headerKeys ?? []).flatMap((headerKey) => {
      const credentialRef = credentialRefs[credentialRequirementKeyForHeaderKey(headerKey)];
      return credentialRef ? [[headerKey, credentialRef]] : [];
    })
  );
  return {
    transport: "http",
    endpoint: JSON.stringify({
      url: descriptor.url,
      headerKeys: descriptor.headerKeys ?? [],
      // Persist header names plus named vault refs. HTTP execution is not live yet,
      // but future support must not infer credentials from object insertion order.
      credentialHeaders: Object.keys(credentialHeaders).length > 0 ? credentialHeaders : undefined,
      timeoutMs: descriptor.timeoutMs
    })
  };
}

function mcpConnectionForBinding(input: {
  catalog: ExtensionCatalogEntry;
  install: WorkspaceExtensionInstall;
  bindingId: UUID;
  projectId: UUID;
  connectionId: UUID;
}): McpConnection | undefined {
  if (!input.catalog.descriptor) return undefined;
  if (input.catalog.sourceType !== "mcp-stdio" && input.catalog.sourceType !== "mcp-streamable-http") return undefined;
  const endpoint = mcpEndpoint(input.catalog.descriptor, input.install.credentialRefs);
  return {
    id: input.connectionId,
    workspaceId: input.install.workspaceId,
    projectId: input.projectId,
    scope: "project",
    ownerId: input.install.installedBy,
    name: input.catalog.displayName,
    transport: endpoint.transport,
    endpoint: endpoint.endpoint,
    credentialRef: undefined,
    enabled: input.install.status !== "disabled",
    createdAt: new Date().toISOString()
  };
}

export function bindExtensionToolToProject(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId: UUID;
  actorId: UUID;
  installId: UUID;
  toolSlug: string;
  allowedSurfaces?: AgentSurface[];
  metadata?: Record<string, unknown>;
}): ExtensionMutationResult<ExtensionBindingResource> {
  const { dataset: _dataset, ...payload } = input;
  return extensionGuard({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_bind_extension_tool",
    payload,
    allowReason: "Extension tool binding updated for the project. Agent-visible tools are derived from this binding.",
    blockReason: "Binding extension tools requires an admin-capable agent identity.",
    create: () => {
      const install = findInstall(input.dataset, input.workspaceId, input.installId);
      const catalog = findCatalogEntry(input.dataset, input.workspaceId, install.catalogEntryId);
      const toolDef = catalog.tools.find((tool) => tool.slug === slugify(input.toolSlug));
      if (!toolDef) throw new Error(`Extension tool ${input.toolSlug} not found in ${catalog.slug}.`);
      if (catalog.provider === "manual") {
        throw new Error(
          `Extension '${catalog.slug}' is manual/reference-only and cannot bind executable tools. ` +
          "Use an MCP, Composio, or native source with a wired executor."
        );
      }
      if (toolDef.executorBackend && notImplementedBackends.includes(toolDef.executorBackend)) {
        throw new Error(
          `Extension tool '${toolDef.slug}' selects executor backend '${toolDef.executorBackend}', which is ` +
          "declared for historical compatibility but is not executable."
        );
      }
      assertNoRawSecrets(input.metadata ?? {}, `Project tool binding ${toolDef.slug} metadata`);

      const existing = input.dataset.projectToolBindings.find(
        (binding) => binding.workspaceId === input.workspaceId && binding.projectId === input.projectId && binding.installId === install.id && binding.toolSlug === toolDef.slug
      );
      const bindingId = existing?.id ?? randomUUID();
      const toolId = existing?.toolId ?? randomUUID();
      const mcpConnectionId = typeof existing?.metadata?.mcpConnectionId === "string" ? existing.metadata.mcpConnectionId : randomUUID();
      const existingTool = existing
        ? input.dataset.tools.find((tool) => tool.id === existing.toolId && tool.workspaceId === input.workspaceId)
        : undefined;
      const readiness = readinessForInstall({ catalog, install, binding: existing, tool: existingTool, checkedAt: new Date().toISOString() });
      const status = toolStatusForReadiness(readiness.status);
      const allowedSurfaces = input.allowedSurfaces ?? toolDef.defaultAllowedSurfaces ?? [];
      const mcpConnection = mcpConnectionForBinding({
        catalog,
        install,
        bindingId,
        projectId: input.projectId,
        connectionId: mcpConnectionId
      });
      const binding: ProjectToolBinding = {
        id: bindingId,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        scope: "project",
        installId: install.id,
        catalogEntryId: catalog.id,
        toolSlug: toolDef.slug,
        toolId,
        allowedSurfaces,
        status,
        boundBy: input.actorId,
        boundAt: new Date().toISOString(),
        metadata: {
          ...(existing?.metadata ?? {}),
          ...(input.metadata ?? {}),
          ...(mcpConnection ? { mcpConnectionId: mcpConnection.id } : {})
        }
      };
      const tool: ToolCatalogEntry = {
        id: toolId,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        scope: "project",
        connectionId: mcpConnection?.id,
        provider: catalog.provider,
        providerToolSlug: toolDef.providerToolSlug ?? toolDef.slug,
        name: toolDef.name,
        namespace: toolDef.namespace,
        description: toolDef.description,
        riskLevel: toolDef.riskLevel,
        requiresApproval: toolDef.requiresApproval,
        inputSchema: toolDef.inputSchema,
        executorBackend: toolDef.executorBackend,
        allowedSurfaces,
        status,
        metadata: {
          extensionCatalogEntryId: catalog.id,
          extensionInstallId: install.id,
          projectToolBindingId: binding.id,
          sourceType: catalog.sourceType
        }
      };
      return {
        binding,
        tool,
        mcpConnection,
        readiness: readinessForInstall({ catalog, install, binding, tool, checkedAt: new Date().toISOString() })
      };
    }
  });
}

export function disableExtensionInstall(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  actorId: UUID;
  installId: UUID;
}): ExtensionMutationResult<ExtensionDisableResource> {
  const { dataset: _dataset, ...payload } = input;
  return extensionGuard({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    toolName: "hub_disable_extension_install",
    payload,
    allowReason: "Extension install disabled and bound project tools are no longer invokable.",
    blockReason: "Disabling extension installs requires an admin-capable agent identity.",
    create: () => {
      const install = findInstall(input.dataset, input.workspaceId, input.installId);
      const updatedInstall: WorkspaceExtensionInstall = {
        ...install,
        status: "disabled",
        disabledBy: input.actorId,
        disabledAt: new Date().toISOString()
      };
      const bindings = input.dataset.projectToolBindings
        .filter((binding) => binding.workspaceId === input.workspaceId && binding.installId === install.id)
        .map((binding) => ({ ...binding, status: "disabled" as ToolActivationStatus }));
      const bindingToolIds = new Set(bindings.map((binding) => binding.toolId));
      const tools = input.dataset.tools
        .filter((tool) => bindingToolIds.has(tool.id))
        .map((tool) => ({ ...tool, status: "disabled" as ToolActivationStatus }));
      return { install: updatedInstall, bindings, tools };
    }
  });
}

export function checkExtensionReadiness(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  installId: UUID;
  bindingId?: UUID;
  checkedAt?: string;
}): ConnectorReadiness {
  const install = findInstall(input.dataset, input.workspaceId, input.installId);
  const catalog = findCatalogEntry(input.dataset, input.workspaceId, install.catalogEntryId);
  const binding = input.bindingId ? findBinding(input.dataset, input.workspaceId, input.bindingId) : undefined;
  const tool = binding ? input.dataset.tools.find((item) => item.id === binding.toolId && item.workspaceId === input.workspaceId) : undefined;
  return readinessForInstall({ catalog, install, binding, tool, checkedAt: input.checkedAt });
}

export function listExtensionReadiness(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  checkedAt?: string;
}): ConnectorReadiness[] {
  const installs = input.dataset.extensionInstalls.filter((install) => install.workspaceId === input.workspaceId);
  const catalogById = new Map(
    input.dataset.extensionCatalog
      .filter((catalog) => catalog.workspaceId === input.workspaceId)
      .map((catalog) => [catalog.id, catalog])
  );
  const toolById = new Map(
    input.dataset.tools
      .filter((tool) => tool.workspaceId === input.workspaceId)
      .map((tool) => [tool.id, tool])
  );
  const bindingsByInstallId = new Map<UUID, ProjectToolBinding[]>();
  for (const binding of input.dataset.projectToolBindings) {
    if (binding.workspaceId !== input.workspaceId) continue;
    if (input.projectId && binding.projectId !== input.projectId) continue;
    const bindings = bindingsByInstallId.get(binding.installId) ?? [];
    bindings.push(binding);
    bindingsByInstallId.set(binding.installId, bindings);
  }

  return installs.flatMap((install) => {
    const catalog = catalogById.get(install.catalogEntryId);
    if (!catalog) throw new Error(`Extension catalog entry ${install.catalogEntryId} not found.`);
    const bindings = bindingsByInstallId.get(install.id) ?? [];
    if (bindings.length === 0) return [readinessForInstall({ catalog, install, checkedAt: input.checkedAt })];
    return bindings.map((binding) =>
      readinessForInstall({
        catalog,
        install,
        binding,
        tool: toolById.get(binding.toolId),
        checkedAt: input.checkedAt
      })
    );
  });
}

export function activateSessionExtension(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId: UUID;
  bindingId: UUID;
  metadata?: Record<string, unknown>;
}): ExtensionMutationResult<ExtensionActivationResource> {
  const { dataset: _dataset, ...payload } = input;
  return extensionGuard({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_activate_session_extension",
    payload,
    allowReason: "Session extension activation recorded with readiness.",
    blockReason: "Activating session extensions requires an admin-capable agent identity.",
    create: () => {
      const binding = findBinding(input.dataset, input.workspaceId, input.bindingId);
      if (binding.projectId !== input.projectId) {
        throw new Error(`Project tool binding ${binding.id} belongs to a different project.`);
      }
      const install = findInstall(input.dataset, input.workspaceId, binding.installId);
      const catalog = findCatalogEntry(input.dataset, input.workspaceId, binding.catalogEntryId);
      const tool = input.dataset.tools.find(
        (item) => item.id === binding.toolId && item.workspaceId === input.workspaceId && item.projectId === input.projectId
      );
      if (!tool) {
        throw new Error(`Project tool binding ${binding.id} references a missing project tool.`);
      }
      const readiness = readinessForInstall({ catalog, install, binding, tool, checkedAt: new Date().toISOString() });
      const activation: SessionExtensionActivation = {
        id: randomUUID(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        scope: "project",
        installId: install.id,
        bindingId: binding.id,
        catalogEntryId: catalog.id,
        toolId: binding.toolId,
        sessionId: input.sessionId,
        actorId: input.actorId,
        surface: input.surface,
        readiness,
        activatedAt: new Date().toISOString(),
        metadata: input.metadata ?? {}
      };
      return { activation, readiness };
    }
  });
}
