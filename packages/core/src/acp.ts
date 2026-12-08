import { randomUUID } from "node:crypto";
import { isResourceInScope, resolveToolAccessForActor } from "./context.js";
import { redactDiagnosticsRecord } from "./diagnostics-redaction.js";
import { buildSafeEnvelope } from "./war-room.js";
import { assertNoRawSecrets, assertSafeCredentialEnvKeys, isHostAllowlistedLocalMcpStdioDescriptor, isLoopbackHttpHost } from "./mcp-config.js";
import { createReceipt, sha256 } from "./receipt.js";
// Type-only: the tool router is the heaviest subtree in the package (the MCP client SDK, the
// executor boundaries, the input validator). It is reached from exactly ONE async call site
// below, so a static edge here would link that whole graph into every module that touches an
// ACP descriptor — including `store/in-memory.ts`, and therefore the slim hook entrypoint,
// which never invokes a tool. `apps/cli/test/hook-import-graph.test.ts` ratchets that.
import type { EnrichedToolInvocationResult } from "./tool-router.js";
import type { HubStore } from "./store.js";
import type {
  AcpCapabilitySnapshot,
  AcpDescriptor,
  AcpDescriptorDiagnostic,
  AcpMcpServerDescriptor,
  AcpProviderCapabilityClaim,
  AcpProviderCapabilityKind,
  AcpSession,
  AcpToolDescriptor,
  AgentSurface,
  ExtensionCatalogEntry,
  HubDataset,
  SessionExtensionActivation,
  ToolCallReceipt,
  ToolCatalogEntry,
  UUID
} from "./types.js";

export interface AcpDescriptorInput {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  now?: string;
}

export interface CreateAcpDescriptorInput extends Omit<AcpDescriptorInput, "dataset"> {
  metadata?: Record<string, unknown>;
  idempotencyKey?: string;
}

export interface CreateAcpSessionInput extends Omit<CreateAcpDescriptorInput, "idempotencyKey"> {
  providerAdapter?: string;
  providerClaims?: unknown;
  providerMcpServers?: unknown[];
  idempotencyKey?: string;
}

export interface InvokeAcpToolInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  acpSessionId: UUID;
  toolName: string;
  toolInput?: unknown;
  approvalId?: UUID;
  idempotencyKey?: string;
}

export interface AcpDescriptorResult {
  descriptor: AcpDescriptor;
  capabilitySnapshot: AcpCapabilitySnapshot;
  receipt: ToolCallReceipt;
}

export interface AcpSessionResult extends AcpDescriptorResult {
  acpSession: AcpSession;
}

export interface AcpToolInvocationResult {
  acpSession: AcpSession;
  capabilitySnapshot: AcpCapabilitySnapshot;
  invocation: EnrichedToolInvocationResult;
}

function scoped(projectId?: UUID): { scope: "global" | "project"; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

function isToolActiveForSurface(tool: ToolCatalogEntry, surface: AgentSurface): boolean {
  return (tool.status ?? "active") === "active" && (!tool.allowedSurfaces?.length || tool.allowedSurfaces.includes(surface));
}

function activationMatches(input: AcpDescriptorInput, activation: SessionExtensionActivation): boolean {
  return (
    activation.workspaceId === input.workspaceId &&
    activation.projectId === input.projectId &&
    activation.actorId === input.actorId &&
    activation.surface === input.surface &&
    (!input.sessionId || activation.sessionId === input.sessionId) &&
    activation.readiness.status === "ready"
  );
}

function acpDiagnostic(
  code: string,
  message: string,
  severity: AcpDescriptorDiagnostic["severity"] = "warning",
  sourceId?: UUID
): AcpDescriptorDiagnostic {
  return { severity, code, message, sourceId };
}

function toolDescriptor(tool: ToolCatalogEntry, activation?: SessionExtensionActivation): AcpToolDescriptor {
  return {
    name: tool.name,
    namespace: tool.namespace,
    description: tool.description,
    riskLevel: tool.riskLevel,
    requiresApproval: tool.requiresApproval,
    inputSchema: tool.inputSchema,
    route: {
      toolName: tool.id,
      through: "hub_invoke_tool"
    },
    source: {
      toolId: tool.id,
      catalogEntryId: activation?.catalogEntryId,
      installId: activation?.installId,
      bindingId: activation?.bindingId,
      activationId: activation?.id
    }
  };
}

function descriptorForActivation(
  dataset: HubDataset,
  input: AcpDescriptorInput,
  activation: SessionExtensionActivation
): { tool?: AcpToolDescriptor; mcpServer?: AcpMcpServerDescriptor; diagnostics: AcpDescriptorDiagnostic[] } {
  const diagnostics: AcpDescriptorDiagnostic[] = [];
  const tool = dataset.tools.find((item) => item.id === activation.toolId && item.workspaceId === input.workspaceId);
  if (!tool) {
    diagnostics.push(acpDiagnostic("missing_tool", "Session activation references a tool that no longer exists.", "warning", activation.id));
    return { diagnostics };
  }
  if (!isResourceInScope(tool, input.workspaceId, input.projectId) || !isToolActiveForSurface(tool, input.surface)) {
    diagnostics.push(acpDiagnostic("tool_not_allowed", "Active session tool is not scoped, active, or allowed for this surface.", "info", tool.id));
    return { diagnostics };
  }
  const access = resolveToolAccessForActor(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    toolName: tool.id
  });
  if (access.decision !== "allowed") {
    diagnostics.push(acpDiagnostic("tool_hidden_by_policy", access.reason, "info", tool.id));
    return { diagnostics };
  }

  const catalog = dataset.extensionCatalog.find((item) => item.id === activation.catalogEntryId && item.workspaceId === input.workspaceId);
  const mcpServer = catalog ? mcpServerDescriptorForActivation(catalog, activation, tool) : undefined;
  return { tool: toolDescriptor(tool, activation), mcpServer, diagnostics };
}

function mcpServerDescriptorForActivation(
  catalog: ExtensionCatalogEntry,
  activation: SessionExtensionActivation,
  tool: ToolCatalogEntry
): AcpMcpServerDescriptor | undefined {
  if (!catalog.descriptor) return undefined;
  const name = `${catalog.slug}:${tool.namespace}`;
  if (catalog.descriptor.transport === "stdio") {
    return {
      name,
      transport: "stdio",
      command: catalog.descriptor.command,
      args: catalog.descriptor.args ?? [],
      envKeys: catalog.descriptor.envKeys ?? [],
      timeoutMs: catalog.descriptor.timeoutMs,
      source: {
        catalogEntryId: activation.catalogEntryId,
        installId: activation.installId,
        bindingId: activation.bindingId,
        activationId: activation.id,
        toolId: tool.id
      }
    };
  }
  return {
    name,
    transport: "http",
    url: catalog.descriptor.url,
    headerKeys: catalog.descriptor.headerKeys ?? [],
    timeoutMs: catalog.descriptor.timeoutMs,
    source: {
      catalogEntryId: activation.catalogEntryId,
      installId: activation.installId,
      bindingId: activation.bindingId,
      activationId: activation.id,
      toolId: tool.id
    }
  };
}

function safeMetadata(value: Record<string, unknown> | undefined): Record<string, unknown> {
  assertNoRawSecrets(value ?? {}, "ACP metadata");
  return buildSafeEnvelope(redactDiagnosticsRecord(value ?? {}));
}

function metadataWithIdempotency(input: { metadata?: Record<string, unknown>; idempotencyKey?: string }): Record<string, unknown> | undefined {
  if (!input.idempotencyKey) return input.metadata;
  return { ...(input.metadata ?? {}), idempotencyKey: input.idempotencyKey };
}

function metadataIdempotencyKey(value: Record<string, unknown> | undefined): string | undefined {
  return typeof value?.idempotencyKey === "string" ? value.idempotencyKey : undefined;
}

function normalizeProviderClaims(value: unknown): AcpProviderCapabilityClaim[] {
  const raw = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return raw.map((item, index) => {
    const record: Record<string, unknown> = typeof item === "object" && item !== null && !Array.isArray(item) ? item as Record<string, unknown> : { value: item };
    const kind = typeof record.kind === "string" ? record.kind as AcpProviderCapabilityKind : "custom";
    return {
      kind,
      name: typeof record.name === "string" && record.name.trim() ? record.name.trim() : `claim-${index + 1}`,
      trusted: false,
      safeDetails: buildSafeEnvelope(redactDiagnosticsRecord(record))
    };
  });
}

export function normalizeProviderMcpServerForAcp(value: unknown): AcpMcpServerDescriptor {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("ACP provider MCP server must be an object.");
  }
  assertNoRawSecrets(value, "ACP provider MCP server");
  const record = value as Record<string, unknown>;
  const transport = String(record.transport ?? record.type ?? "");
  const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : "provider-mcp";
  if (transport === "sse") {
    throw new Error(`ACP MCP server ${name} uses legacy SSE transport; migrate to streamable_http.`);
  }
  if (transport === "stdio") {
    if (typeof record.command !== "string" || !record.command.trim()) {
      throw new Error(`ACP stdio MCP server ${name} requires command.`);
    }
    const command = record.command.trim();
    const args = Array.isArray(record.args) ? record.args.map(String) : [];
    const envKeys = Array.isArray(record.envKeys) ? record.envKeys.map(String) : [];
    // Provider-supplied stdio servers are UNTRUSTED and get advertised in the SAME
    // descriptor.mcpServers array as governed activations — a downstream consumer that spawns them
    // cannot tell them apart. Apply the exact governed guards (mcp-config) so a provider can never
    // inject reserved env keys (PATH/LD_PRELOAD/DYLD_INSERT_LIBRARIES/…) or a command the host
    // operator did not explicitly allowlist. This is parity with validateMcpRuntimeDescriptor, not a
    // weaker provider-only path.
    assertSafeCredentialEnvKeys(envKeys, `ACP provider MCP server ${name} envKeys`);
    if (!isHostAllowlistedLocalMcpStdioDescriptor({ command, args })) {
      throw new Error(`ACP provider stdio MCP server ${name} command is not host-allowlisted.`);
    }
    return {
      name,
      transport: "stdio",
      command,
      args,
      envKeys,
      timeoutMs: typeof record.timeoutMs === "number" ? record.timeoutMs : undefined,
      source: {
        catalogEntryId: "provider-claim",
        installId: "provider-claim",
        bindingId: "provider-claim",
        activationId: "provider-claim",
        toolId: "provider-claim"
      }
    };
  }
  if (transport === "http" || transport === "streamable-http" || transport === "streamable_http") {
    if (typeof record.url === "string" && record.url.includes("\\")) {
      throw new Error(`ACP HTTP MCP server ${name} url must not contain backslashes.`);
    }
    const parsedUrl = typeof record.url === "string" ? new URL(record.url) : undefined;
    if (!parsedUrl) throw new Error(`ACP HTTP MCP server ${name} requires url.`);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(`ACP HTTP MCP server ${name} url must use http or https.`);
    }
    if (parsedUrl.protocol === "http:" && !isLoopbackHttpHost(parsedUrl.hostname)) {
      throw new Error(`ACP HTTP MCP server ${name} url must use https unless it targets a loopback host.`);
    }
    return {
      name,
      transport: "http",
      url: parsedUrl.toString(),
      headerKeys: Array.isArray(record.headerKeys) ? record.headerKeys.map(String) : [],
      timeoutMs: typeof record.timeoutMs === "number" ? record.timeoutMs : undefined,
      source: {
        catalogEntryId: "provider-claim",
        installId: "provider-claim",
        bindingId: "provider-claim",
        activationId: "provider-claim",
        toolId: "provider-claim"
      }
    };
  }
  throw new Error(`ACP MCP server ${name} transport must be stdio, http, or streamable_http.`);
}

// Merge untrusted provider MCP servers into the governed set WITHOUT letting a provider name shadow a
// governed activation. Governed entries always keep their name; a colliding provider entry is
// namespaced under `provider:<name>` (disambiguated further if even that collides). A plain concat
// would leave two same-named entries in the advertised array, and a name-keyed consumer could resolve
// the provider (unvalidated) one instead of the governed (validated) one.
function mergeProviderMcpServers(
  governed: AcpMcpServerDescriptor[],
  provider: AcpMcpServerDescriptor[]
): AcpMcpServerDescriptor[] {
  const used = new Set(governed.map((server) => server.name));
  const merged: AcpMcpServerDescriptor[] = [...governed];
  for (const server of provider) {
    let name = server.name;
    if (used.has(name)) {
      name = `provider:${server.name}`;
      let suffix = 2;
      while (used.has(name)) {
        name = `provider:${server.name}-${suffix++}`;
      }
    }
    used.add(name);
    merged.push(name === server.name ? server : { ...server, name });
  }
  return merged.sort((a, b) => a.name.localeCompare(b.name));
}

export function buildAcpDescriptor(input: AcpDescriptorInput): AcpDescriptor {
  const generatedAt = input.now ?? new Date().toISOString();
  const diagnostics: AcpDescriptorDiagnostic[] = [];
  // Dedup tools by their STABLE unique identity (route.toolName === the tool id), never by display
  // name. Two distinct tools (the same catalog installed twice, or two catalogs that expose a tool
  // with the same name) share a `name` but have different ids; keying the map by name would silently
  // drop one — and then a NAME-based invocation mis-routes to whichever won Map iteration order
  // (possibly the wrong credentialed connection) while invoking the loser by its id throws "did not
  // advertise tool". Keying by id keeps both, so id-based (route.toolName) invocation always resolves
  // the exact activated tool. A display-name collision is surfaced as a `duplicate_tool_name`
  // diagnostic so callers know to disambiguate by id.
  const tools = new Map<string, AcpToolDescriptor>();
  const toolIdByName = new Map<string, string>();
  const mcpServers = new Map<string, AcpMcpServerDescriptor>();
  const activations = input.dataset.sessionExtensionActivations.filter((activation) => activationMatches(input, activation));

  for (const activation of activations) {
    const converted = descriptorForActivation(input.dataset, input, activation);
    for (const diagnostic of converted.diagnostics) diagnostics.push(diagnostic);
    if (converted.tool) {
      const toolId = converted.tool.route.toolName;
      const seenId = toolIdByName.get(converted.tool.name);
      if (seenId === undefined) {
        toolIdByName.set(converted.tool.name, toolId);
      } else if (seenId !== toolId) {
        diagnostics.push(acpDiagnostic(
          "duplicate_tool_name",
          `Multiple activated tools advertise the name "${converted.tool.name}"; invoke by route.toolName (tool id) to disambiguate.`,
          "warning",
          converted.tool.source.toolId
        ));
      }
      tools.set(toolId, converted.tool);
    }
    if (converted.mcpServer) mcpServers.set(converted.mcpServer.name, converted.mcpServer);
  }

  return {
    schemaVersion: "serai.acp.descriptor.v1",
    generatedAt,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    runId: input.runId,
    tools: [...tools.values()].sort((a, b) => a.name.localeCompare(b.name)),
    mcpServers: [...mcpServers.values()].sort((a, b) => a.name.localeCompare(b.name)),
    diagnostics,
    policy: {
      adapterOnly: true,
      toolCallsRouteThrough: "hub_invoke_tool",
      providerClaimsGrantPermissions: false,
      credentialsExposed: false
    }
  };
}

function createCapabilitySnapshot(input: {
  descriptor: AcpDescriptor;
  providerClaims?: AcpProviderCapabilityClaim[];
  metadata?: Record<string, unknown>;
  now: string;
}): AcpCapabilitySnapshot {
  return {
    id: randomUUID(),
    workspaceId: input.descriptor.workspaceId,
    projectId: input.descriptor.projectId,
    ...scoped(input.descriptor.projectId),
    actorId: input.descriptor.actorId,
    surface: input.descriptor.surface,
    sessionId: input.descriptor.sessionId,
    runId: input.descriptor.runId,
    descriptorHash: sha256(input.descriptor),
    descriptor: input.descriptor,
    providerClaims: input.providerClaims ?? [],
    diagnostics: input.descriptor.diagnostics,
    createdAt: input.now,
    metadata: safeMetadata(input.metadata)
  };
}

function descriptorReceipt(input: CreateAcpDescriptorInput, snapshot: AcpCapabilitySnapshot, status: ToolCallReceipt["status"], toolName: string): ToolCallReceipt {
  return createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    sessionId: input.sessionId,
    toolName,
    riskLevel: "read",
    status,
    idempotencyKey: input.idempotencyKey,
    outputHash: sha256(snapshot),
    metadata: {
      acpCapabilitySnapshotId: snapshot.id,
      descriptorHash: snapshot.descriptorHash,
      toolCount: snapshot.descriptor.tools.length,
      mcpServerCount: snapshot.descriptor.mcpServers.length
    },
    input: {
      surface: input.surface,
      runId: input.runId
    }
  });
}

export function createAcpDescriptorOnStore(store: HubStore, input: CreateAcpDescriptorInput): AcpDescriptorResult {
  const now = input.now ?? new Date().toISOString();
  const descriptor = buildAcpDescriptor({ ...input, dataset: store.snapshot(), now });
  const capabilitySnapshot = store.appendAcpCapabilitySnapshot(createCapabilitySnapshot({
    descriptor,
    now,
    metadata: metadataWithIdempotency(input)
  }));
  const receipt = store.appendReceipt(descriptorReceipt(input, capabilitySnapshot, "executed", "hub_acp_render_descriptor"));
  return { descriptor, capabilitySnapshot, receipt };
}

export function createAcpSessionOnStore(store: HubStore, input: CreateAcpSessionInput): AcpSessionResult {
  const now = input.now ?? new Date().toISOString();
  if (input.idempotencyKey) {
    const existingSession = store.snapshot().acpSessions.find(
      (item) =>
        item.workspaceId === input.workspaceId &&
        item.projectId === input.projectId &&
        item.actorId === input.actorId &&
        item.surface === input.surface &&
        (!input.sessionId || item.agentSessionId === input.sessionId) &&
        metadataIdempotencyKey(item.metadata) === input.idempotencyKey
    );
    if (existingSession) {
      const existingSnapshot = store.snapshot().acpCapabilitySnapshots.find((item) => item.id === existingSession.capabilitySnapshotId);
      if (!existingSnapshot) throw new Error(`ACP capability snapshot ${existingSession.capabilitySnapshotId} not found.`);
      const receipt = store.appendReceipt(descriptorReceipt(
        { ...input, sessionId: existingSession.agentSessionId },
        existingSnapshot,
        "executed",
        "hub_acp_create_session"
      ));
      return {
        descriptor: existingSnapshot.descriptor,
        capabilitySnapshot: existingSnapshot,
        acpSession: existingSession,
        receipt
      };
    }
  }
  const providerClaims = normalizeProviderClaims(input.providerClaims);
  const providerMcpServers = (input.providerMcpServers ?? []).map(normalizeProviderMcpServerForAcp);
  const descriptor = buildAcpDescriptor({ ...input, dataset: store.snapshot(), now });
  const capabilitySnapshot = store.appendAcpCapabilitySnapshot(createCapabilitySnapshot({
    descriptor: {
      ...descriptor,
      mcpServers: mergeProviderMcpServers(descriptor.mcpServers, providerMcpServers)
    },
    providerClaims,
    now,
    metadata: metadataWithIdempotency(input)
  }));
  const acpSession = store.appendAcpSession({
    id: randomUUID(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    ...scoped(input.projectId),
    actorId: input.actorId,
    surface: input.surface,
    agentSessionId: input.sessionId ?? randomUUID(),
    runId: input.runId,
    providerAdapter: input.providerAdapter,
    status: "active",
    capabilitySnapshotId: capabilitySnapshot.id,
    startedAt: now,
    metadata: safeMetadata(metadataWithIdempotency(input))
  });
  const receipt = store.appendReceipt(descriptorReceipt(
    { ...input, sessionId: acpSession.agentSessionId },
    capabilitySnapshot,
    "executed",
    "hub_acp_create_session"
  ));
  return { descriptor: capabilitySnapshot.descriptor, capabilitySnapshot, acpSession, receipt };
}

function findActiveAcpSession(dataset: HubDataset, input: InvokeAcpToolInput): AcpSession {
  const acpSession = dataset.acpSessions.find(
    (item) =>
      item.id === input.acpSessionId &&
      item.workspaceId === input.workspaceId &&
      item.actorId === input.actorId &&
      item.surface === input.surface &&
      item.status === "active" &&
      item.projectId === input.projectId
  );
  if (!acpSession) {
    throw new Error("ACP tool call requires an active ACP session binding.");
  }
  return acpSession;
}

export async function invokeAcpToolOnStore(store: HubStore, input: InvokeAcpToolInput): Promise<AcpToolInvocationResult> {
  const acpSession = findActiveAcpSession(store.snapshot(), input);
  const capabilitySnapshot = store.snapshot().acpCapabilitySnapshots.find((item) => item.id === acpSession.capabilitySnapshotId);
  if (!capabilitySnapshot) throw new Error(`ACP capability snapshot ${acpSession.capabilitySnapshotId} not found.`);
  const advertisedTool = capabilitySnapshot.descriptor.tools.find((tool) => tool.name === input.toolName || tool.route.toolName === input.toolName);
  if (!advertisedTool) {
    throw new Error(`ACP session ${acpSession.id} did not advertise tool ${input.toolName}.`);
  }
  const { invokeToolThroughHub } = await import("./tool-router.js");
  const invocation = await invokeToolThroughHub({
    store,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: acpSession.agentSessionId,
    runId: acpSession.runId,
    toolName: advertisedTool.route.toolName,
    toolInput: input.toolInput,
    approvalId: input.approvalId,
    idempotencyKey: input.idempotencyKey ? `acp:${acpSession.id}:${input.idempotencyKey}` : undefined
  });
  return { acpSession, capabilitySnapshot, invocation };
}
