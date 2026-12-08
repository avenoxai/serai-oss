import { randomUUID } from "node:crypto";
import { resolveActorAccess, type ActorAccessSummary } from "./access.js";
import { clampComposioRisk, composioToolToCatalogEntry, normalizeComposioToolDefinition, type ComposioAuthLinkResult, type ComposioCatalogTool } from "./composio.js";
import { assertNoRawSecrets, containsRawSecret, isVaultCredentialRef, validateMcpRuntimeDescriptor } from "./mcp-config.js";
import { createReceipt, sha256 } from "./receipt.js";
import { resolveSkillActivationPolicy } from "./skill-activation-policy.js";
import { evaluateAutonomousSkillPromotion } from "./skill-promotion-policy.js";
import { createSkillAttributionEvent } from "./skill-attribution.js";
import { createForgeActionEvent } from "./skill-forge/action-ledger.js";
import { skillForgeDedupThresholds } from "./skill-forge/embeddings.js";
import { evaluateFirstMintBackpressure, findBestExistingSkill, type BestExistingSkillMatch } from "./skill-forge/decision.js";
import { containsSecret } from "./skill-forge/internal.js";
import { hasRecentSkillReadEvidence } from "./skill-forge/usage.js";
import { knobNumber } from "./tuning/accessors.js";
import { validateSkillCandidatePackage } from "./skill-forge/validation.js";
import { deterministicUuid } from "./ids.js";
import { approveSkillCandidate, createSkillCandidate, isSkillLoadableByActor, renderSkillMarkdown, slugifySkillName } from "./skills.js";
import type {
  AgentSurface,
  ExtensionRuntimeDescriptor,
  HubDataset,
  IntegrationConnection,
  IntegrationProvider,
  McpConnection,
  PermissionLevel,
  ResourceScope,
  RiskLevel,
  ForgeActionEvent,
  SkillAttributionEvent,
  SkillCandidate,
  SkillOrigin,
  ToolCallReceipt,
  ToolCatalogEntry,
  UUID,
  Workspace
} from "./types.js";
import type { PreparedSkillForgeEmbedding } from "./skill-forge/prepare-embeddings.js";

function sameActiveSkillSlug(dataset: HubDataset, input: { workspaceId: UUID; projectId?: UUID; actorId: UUID; name: string }): SkillCandidate | undefined {
  const slug = slugifySkillName(input.name);
  return dataset.skills.find((skill) => {
    if (skill.status !== "active") return false;
    if (slugifySkillName(skill.name) !== slug) return false;
    if (skill.workspaceId !== input.workspaceId) return false;
    if (skill.scope !== "global" && (!input.projectId || skill.projectId !== input.projectId)) return false;
    return isSkillLoadableByActor({ dataset, ...input, skill });
  });
}

function hiddenActiveSkillSlug(dataset: HubDataset, input: { workspaceId: UUID; projectId?: UUID; actorId: UUID; name: string }): boolean {
  const slug = slugifySkillName(input.name);
  return dataset.skills.some((skill) =>
    skill.status === "active" &&
    slugifySkillName(skill.name) === slug &&
    skill.workspaceId === input.workspaceId &&
    (skill.scope === "global" || Boolean(input.projectId && skill.projectId === input.projectId)) &&
    !isSkillLoadableByActor({ dataset, ...input, skill })
  );
}

const WITHHELD_SKILL_COLLISION_REASON =
  "A similar skill already exists in this scope and your seat cannot read it. Ask its owner to share it, or choose a clearly distinct skill.";

type SelfServiceDecision = "allow" | "block" | "must_read_similar" | "redirect_update" | "abandon";

export type SkillDedupDecision = "create-new" | "update-existing" | "abandon";

/**
 * D5 forced-read gate — applies ONLY to the foreground agent authoring lane. An
 * explicit-human request keeps its existing acknowledgment latitude; imported (bulk-sync
 * fork), background-review, and gardener are deterministic/curated lanes that never "read"
 * a skill on their own, so they are exempt. Only origin `agent` (the default) is gated.
 */
function forcedReadGateApplies(input: { origin?: SkillOrigin; explicitHumanRequest?: boolean }): boolean {
  if (input.explicitHumanRequest === true) return false;
  return (input.origin ?? "agent") === "agent";
}

export interface SimilarSkillRead {
  skillId: UUID;
  name: string;
  similarity: number;
  thresholdBand: "duplicate" | "merge-candidate";
  body: string;
  scope: ResourceScope;
  status: SkillCandidate["status"];
}

export interface SelfServiceResult<TResource> {
  decision: SelfServiceDecision;
  status?: "created" | "activated" | "must_read_similar" | "redirect_update" | "abandoned";
  reason: string;
  requiredPermission: PermissionLevel;
  actorAccess: ActorAccessSummary;
  resource?: TResource;
  similar?: SimilarSkillRead[];
  choices?: {
    create_new: string;
    update: string;
    abandon: string;
  };
  receipt: ToolCallReceipt;
  attributionEvents?: SkillAttributionEvent[];
  forgeActionEvent?: ForgeActionEvent;
  /** Set on a `block` that a typed rung named (today: the skill id-string rung), never with a value. */
  refusal?: { code: string; field?: string };
}

export type SkillIdStringField = "sourceReceiptIds" | "sessionId";

export interface SkillIdStringRefusal {
  /** `secret_detected` for a secret-shaped value, `validation_failed` for one that is not id-shaped. */
  code: "secret_detected" | "validation_failed";
  field: SkillIdStringField;
  /** Names the FIELD and the rule, never the value. */
  reason: string;
  /** Finding kinds; safe to persist in receipt metadata. */
  kinds: string[];
}

/**
 * What an id string on a skill write may look like: one token, bounded, from the characters the
 * ids this hub and its hosts mint use — receipt and session UUIDs, `receipt_…` / `session_…`
 * labels, host thread ids, and the `:`-joined ids the hub derives (`<session>:verdict:<seed>`).
 * No whitespace, no line breaks, nothing a sentence needs.
 */
const SKILL_ID_STRING = /^[A-Za-z0-9][A-Za-z0-9._:@/+=~#-]{0,199}$/;

/**
 * The id-string rung of every skill write door (rev-skill A-7). `sourceReceiptIds` and `sessionId`
 * are stored on the skill row verbatim, and the session id also lands on the forge action event,
 * the attribution event and a save receipt's session column; no gate read either, so a
 * secret-shaped or free-text value was persisted and answered back. Returns the refusal for the
 * first offending field, or `undefined`. A secret anywhere is reported ahead of a malformed value.
 *
 * `addAgentSkill` and `saveSkillBody` both ask it before any row, receipt content, forge event or
 * embedding request can carry the value; an absent (`undefined` / `null`) field is fine.
 */
export function skillIdStringsRefusal(input: { sourceReceiptIds?: unknown; sessionId?: unknown }): SkillIdStringRefusal | undefined {
  const refusal = (field: SkillIdStringField, code: SkillIdStringRefusal["code"]): SkillIdStringRefusal => ({
    code,
    field,
    reason: code === "secret_detected"
      ? `Skill write refused: ${field} contains secret-looking material. Pass an id there, never a credential.`
      : `Skill write refused: ${field} must ${field === "sourceReceiptIds" ? "be a list of id strings" : "be an id string"} ` +
        "(letters, digits and . _ : @ / + = ~ # -, at most 200 characters).",
    kinds: [`${field}-${code === "secret_detected" ? "secret" : "malformed"}`]
  });
  const fields: Array<[SkillIdStringField, unknown]> = [
    ["sourceReceiptIds", input.sourceReceiptIds],
    ["sessionId", input.sessionId]
  ];
  for (const [field, value] of fields) {
    const strings = Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : typeof value === "string" ? [value] : [];
    if (containsRawSecret(value) || strings.some(containsSecret)) return refusal(field, "secret_detected");
  }
  for (const [field, value] of fields) {
    if (value === undefined || value === null) continue;
    const entries = field === "sourceReceiptIds" ? value : [value];
    if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== "string" || !SKILL_ID_STRING.test(entry))) {
      return refusal(field, "validation_failed");
    }
  }
  return undefined;
}

export function agentSkillProposalEmbeddingText(input: {
  name: string;
  description: string;
  triggerReason: string;
  draftContent?: string;
  surface?: AgentSurface;
  evidence?: Record<string, unknown>;
}): string {
  return [input.name, input.description, input.triggerReason, input.draftContent, JSON.stringify(input.evidence ?? {})]
    .filter(Boolean)
    .join(" ");
}

export interface ConnectorEnablement {
  integration: IntegrationConnection;
  importedTools: ToolCatalogEntry[];
  authLink?: ComposioAuthLinkResult;
}

export function createConnectorProviderAttemptReceipt(input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  provider: IntegrationProvider;
  appSlug: string;
  providerConnectionId?: string;
  toolSlugs?: string[];
  query?: string;
  maxTools?: number;
  authConfigId?: string;
  callbackUrl?: string;
  requiresToolDiscovery?: boolean;
  requiresAuthLink?: boolean;
}): ToolCallReceipt {
  const payload = {
    provider: input.provider,
    appSlug: input.appSlug,
    providerConnectionId: input.providerConnectionId,
    toolSlugs: input.toolSlugs,
    query: input.query,
    maxTools: input.maxTools,
    authConfigId: input.authConfigId,
    callbackUrl: input.callbackUrl ? "callback-url-present" : undefined,
    requiresToolDiscovery: Boolean(input.requiresToolDiscovery),
    requiresAuthLink: Boolean(input.requiresAuthLink)
  };
  return createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_enable_connector",
    riskLevel: "external",
    status: "planned",
    outputHash: sha256({
      stage: "provider_attempt",
      provider: input.provider,
      appSlug: input.appSlug,
      requiresToolDiscovery: Boolean(input.requiresToolDiscovery),
      requiresAuthLink: Boolean(input.requiresAuthLink)
    }),
    input: payload,
    metadata: {
      stage: "provider_attempt",
      externalProvider: true,
      provider: input.provider,
      appSlug: input.appSlug
    }
  });
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "").slice(0, 80);
}

function scoped(projectId?: UUID): { scope: ResourceScope; projectId?: UUID } {
  return projectId ? { scope: "project", projectId } : { scope: "global" };
}

function selfServiceReceipt(input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  toolName: string;
  riskLevel: RiskLevel;
  status: "planned" | "blocked";
  payload: unknown;
  resource?: unknown;
  metadata?: Record<string, unknown>;
}) {
  return createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: input.toolName,
    riskLevel: input.riskLevel,
    status: input.status,
    outputHash: input.resource === undefined ? undefined : sha256(input.resource),
    input: input.payload,
    metadata: input.metadata
  });
}

function guard<TResource>(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  requiredPermission: PermissionLevel;
  toolName: string;
  riskLevel: RiskLevel;
  payload: unknown;
  create: () => TResource;
  allowReason: string;
  blockReason: string;
  validate?: () => { valid: boolean; errors: string[] };
  validationFailureLabel?: string;
  receiptMetadata?: Record<string, unknown>;
}): SelfServiceResult<TResource> {
  const actorAccess = resolveActorAccess(input.dataset, input.workspaceId, input.actorId);
  const allowed = input.requiredPermission === "admin" ? actorAccess.permissions.includes("admin") : actorAccess.permissions.includes(input.requiredPermission);

  if (!allowed) {
    return {
      decision: "block",
      reason: input.blockReason,
      requiredPermission: input.requiredPermission,
      actorAccess,
      receipt: selfServiceReceipt({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        toolName: input.toolName,
        riskLevel: input.riskLevel,
        status: "blocked",
        payload: input.payload,
        metadata: input.receiptMetadata
      })
    };
  }

  const validation = input.validate?.();
  if (validation && !validation.valid) {
    return {
      decision: "block",
      reason: `${input.validationFailureLabel ?? "Skill package validation failed"}: ${validation.errors.join(" ")}`,
      requiredPermission: input.requiredPermission,
      actorAccess,
      receipt: selfServiceReceipt({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        toolName: input.toolName,
        riskLevel: input.riskLevel,
        status: "blocked",
        payload: input.payload,
        metadata: input.receiptMetadata
      })
    };
  }

  const resource = input.create();
  return {
    decision: "allow",
    reason: input.allowReason,
    requiredPermission: input.requiredPermission,
    actorAccess,
    resource,
    receipt: selfServiceReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      toolName: input.toolName,
      riskLevel: input.riskLevel,
      status: "planned",
      payload: input.payload,
      resource,
      metadata: input.receiptMetadata
    })
  };
}

export interface WorkspaceHostExecutionUpdate {
  workspaceId: UUID;
  before?: boolean;
  after: boolean;
}

export interface SetWorkspaceHostExecutionResult extends SelfServiceResult<WorkspaceHostExecutionUpdate> {
  workspace?: Workspace;
}

export function setWorkspaceHostExecution(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  allowHostExecution: boolean;
}): SelfServiceResult<WorkspaceHostExecutionUpdate> {
  const workspace = input.dataset.workspaces.find((item) => item.id === input.workspaceId);
  const before = workspace?.settings?.allowHostExecution;
  const receiptValues = { setting: "allowHostExecution", before, after: input.allowHostExecution };
  return guard({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    requiredPermission: "admin",
    toolName: "hub_workspace_settings",
    riskLevel: "write",
    payload: receiptValues,
    receiptMetadata: receiptValues,
    allowReason: "Agent has admin access and may update workspace host-execution settings.",
    blockReason: "Updating workspace settings requires an admin-capable agent identity.",
    validationFailureLabel: "Workspace settings validation failed",
    validate: () => workspace
      ? { valid: true, errors: [] }
      : { valid: false, errors: [`Unknown workspace: ${input.workspaceId}`] },
    create: () => ({
      workspaceId: input.workspaceId,
      before,
      after: input.allowHostExecution
    })
  });
}

function objectFromJson(value: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function descriptorForTransport(transport: McpConnection["transport"], endpoint: Record<string, unknown>): Record<string, unknown> {
  if ("transport" in endpoint) return endpoint;
  if (transport === "stdio") return { ...endpoint, transport: "stdio" };
  if (transport === "http") return { ...endpoint, transport: "streamable-http" };
  return endpoint;
}

function endpointUrl(value: string, transport: McpConnection["transport"]): string {
  assertNoRawSecrets(value, "MCP endpoint");
  if (value.includes("\\")) throw new Error("MCP endpoint must not contain backslashes.");
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${transport} MCP endpoint must be an http(s) URL.`);
  }
  return url.toString();
}

function serializeMcpDescriptor(descriptor: ExtensionRuntimeDescriptor): { transport: McpConnection["transport"]; endpoint: string } {
  if (descriptor.transport === "stdio") {
    return {
      transport: "stdio",
      endpoint: JSON.stringify({
        command: descriptor.command,
        args: descriptor.args ?? [],
        envKeys: descriptor.envKeys ?? [],
        timeoutMs: descriptor.timeoutMs
      })
    };
  }

  return {
    transport: "http",
    endpoint: descriptor.url
  };
}

function normalizeMcpEndpoint(input: {
  transport: McpConnection["transport"];
  endpoint?: string;
}): { transport: McpConnection["transport"]; endpoint?: string } {
  if (!input.endpoint) return { transport: input.transport };
  const endpoint = input.endpoint.trim();
  if (!endpoint) return { transport: input.transport };

  const objectEndpoint = objectFromJson(endpoint);
  if (objectEndpoint) {
    const descriptor = validateMcpRuntimeDescriptor(descriptorForTransport(input.transport, objectEndpoint));
    const normalized = serializeMcpDescriptor(descriptor);
    if (input.transport === "stdio" && normalized.transport !== "stdio") {
      throw new Error("stdio MCP registration requires a stdio descriptor.");
    }
    if (input.transport === "sse") {
      throw new Error("sse MCP registration endpoint must be an http(s) URL string.");
    }
    if (input.transport === "http" && normalized.transport !== "http") {
      throw new Error("http MCP registration requires a streamable-http descriptor.");
    }
    return normalized;
  }

  if (input.transport === "stdio") {
    throw new Error("stdio MCP registration endpoint must be a JSON descriptor with command/args/envKeys, not a raw string.");
  }

  return {
    transport: input.transport,
    endpoint: endpointUrl(endpoint, input.transport)
  };
}

function normalizeMcpCredentialRef(value?: string): string | undefined {
  if (!value) return undefined;
  assertNoRawSecrets(value, "MCP credentialRef");
  if (!isVaultCredentialRef(value)) {
    throw new Error("MCP credentialRef must be a vault:// reference.");
  }
  return value;
}

function normalizeConnectorCredentialRef(value?: string): string | undefined {
  if (!value) return undefined;
  assertNoRawSecrets(value, "connector credentialRef");
  if (!isVaultCredentialRef(value)) {
    throw new Error("Connector credentialRef must be a vault:// reference.");
  }
  return value;
}

export function registerMcpConnection(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  name: string;
  transport: McpConnection["transport"];
  endpoint?: string;
  credentialRef?: string;
}): SelfServiceResult<McpConnection> {
  const { dataset: _dataset, ...payload } = input;
  let normalizedTransport = input.transport;
  let normalizedEndpoint: string | undefined;
  let normalizedCredentialRef: string | undefined;
  return guard({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    requiredPermission: "admin",
    toolName: "hub_register_mcp_connection",
    riskLevel: "write",
    payload,
    allowReason: "Agent has admin access and may register an MCP connection candidate for this scope.",
    blockReason: "Registering MCP connections requires an admin-capable agent identity.",
    validationFailureLabel: "MCP connection validation failed",
    validate: () => {
      try {
        const endpoint = normalizeMcpEndpoint({
          transport: input.transport,
          endpoint: input.endpoint
        });
        normalizedTransport = endpoint.transport;
        normalizedEndpoint = endpoint.endpoint;
        normalizedCredentialRef = normalizeMcpCredentialRef(input.credentialRef);
        return { valid: true, errors: [] };
      } catch (error) {
        return { valid: false, errors: [error instanceof Error ? error.message : String(error)] };
      }
    },
    create: () => {
      // G204: converge on the row the natural unique index already protects
      // (mcp_connections_{global,project}_name_idx), not merely on rows that happen to carry the
      // derived id. persistMcpConnection upserts on the primary key, so a connection registered
      // before ids became deterministic still holds a random one — re-registering it would insert
      // a second row for the same scoped name and hit that index instead of being idempotent.
      const existing = input.dataset.mcpConnections.find(
        (connection) =>
          connection.workspaceId === input.workspaceId &&
          (connection.projectId ?? undefined) === (input.projectId ?? undefined) &&
          connection.name === input.name
      );
      const id = existing?.id ?? deterministicUuid(
        `mcp-connection:${input.workspaceId}:${input.projectId ?? "global"}:${input.name}`
      );
      const scope = scoped(input.projectId);
      const ownerId = resolveActorAccess(input.dataset, input.workspaceId, input.actorId).userId ?? input.actorId;
      return {
        id,
        workspaceId: input.workspaceId,
        ...scope,
        ownerId,
        name: input.name,
        transport: normalizedTransport,
        endpoint: normalizedEndpoint,
        credentialRef: normalizedCredentialRef ?? existing?.credentialRef ?? `vault://pending/mcp/${slugify(input.name)}`,
        enabled: true,
        createdAt: existing?.createdAt ?? new Date().toISOString()
      };
    }
  });
}

export function enableConnector(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  provider: IntegrationProvider;
  appSlug: string;
  displayName?: string;
  providerConnectionId?: string;
  providerAccountId?: string;
  credentialRef?: string;
  toolSlugs?: string[];
  toolDefinitions?: Array<ComposioCatalogTool | Record<string, unknown>>;
  riskLevel?: RiskLevel;
  requiresApproval?: boolean;
  authConfigId?: string;
  authLink?: ComposioAuthLinkResult;
  providerAttemptReceiptId?: UUID;
  status?: IntegrationConnection["status"];
}): SelfServiceResult<ConnectorEnablement> {
  const { dataset: _dataset, toolDefinitions, authLink, ...rest } = input;
  const { credentialRef: _credentialRef, ...safeRest } = rest;
  let normalizedCredentialRef: string | undefined;
  const payload = {
    ...safeRest,
    credentialRef: input.credentialRef
      ? isVaultCredentialRef(input.credentialRef)
        ? "vault-ref-present"
        : "non-vault-ref-present"
      : undefined,
    toolDefinitions: toolDefinitions?.map((tool) => {
      try {
        const normalized = normalizeComposioToolDefinition(tool);
        return { slug: normalized.slug, toolkitSlug: normalized.toolkitSlug, version: normalized.version };
      } catch {
        return { invalid: true };
      }
    }),
    authLink: authLink ? {
      connectedAccountId: authLink.connectedAccountId,
      expiresAt: authLink.expiresAt,
      hasRedirectUrl: Boolean(authLink.redirectUrl)
    } : undefined
  };
  return guard({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    requiredPermission: "admin",
    toolName: "hub_enable_connector",
    riskLevel: "write",
    payload,
    allowReason: "Agent has admin access and may enable a connector candidate for this scope.",
    blockReason: "Enabling connectors requires an admin-capable agent identity.",
    validationFailureLabel: "Connector validation failed",
    validate: () => {
      try {
        normalizedCredentialRef = normalizeConnectorCredentialRef(input.credentialRef);
        return { valid: true, errors: [] };
      } catch (error) {
        return { valid: false, errors: [error instanceof Error ? error.message : String(error)] };
      }
    },
    create: () => {
      const id = randomUUID();
      const scope = scoped(input.projectId);
      const appSlug = slugify(input.appSlug);
      const hasExecutableConnection = input.status === "connected" || Boolean(input.providerConnectionId && normalizedCredentialRef && !input.authLink?.redirectUrl);
      const connectionStatus = input.status ?? (hasExecutableConnection ? "connected" : "pending_auth");
      const integration: IntegrationConnection = {
        id,
        workspaceId: input.workspaceId,
        ...scope,
        provider: input.provider,
        appSlug,
        displayName: input.displayName ?? `${appSlug} via ${input.provider}`,
        providerAccountId: input.providerAccountId,
        providerConnectionId: input.providerConnectionId ?? input.authLink?.connectedAccountId ?? `${input.provider}://${appSlug}/pending`,
        status: connectionStatus,
        credentialRef: normalizedCredentialRef ?? `vault://pending/${input.provider}/${appSlug}`,
        metadata: {
          enabledByAgent: input.actorId,
          executableBoundary: input.provider === "composio" ? "selected-imports-only" : "reference-only",
          authRequiredBeforeExecution: connectionStatus !== "connected",
          authConfigId: input.authConfigId,
          providerAttemptReceiptId: input.providerAttemptReceiptId,
          authLinkExpiresAt: input.authLink?.expiresAt,
          authLinkProvided: Boolean(input.authLink?.redirectUrl)
        }
      };
      const importedTools = input.provider === "composio"
        ? (input.toolDefinitions ?? []).map((toolDefinition) => composioToolToCatalogEntry({
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            integrationConnectionId: id,
            appSlug,
            tool: normalizeComposioToolDefinition(toolDefinition),
            id: randomUUID(),
            riskLevel: input.riskLevel,
            requiresApproval: input.requiresApproval
          }))
        : [];
      if (input.provider === "composio" && importedTools.length === 0) for (const toolSlug of input.toolSlugs ?? []) {
        const normalizedSlug = slugify(toolSlug).replace(/-/g, "_");
        const providerToolSlug = toolSlug.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
        importedTools.push({
          id: randomUUID(),
          workspaceId: input.workspaceId,
          ...scope,
          integrationConnectionId: id,
          provider: input.provider,
          providerToolSlug,
          name: `${appSlug}.${normalizedSlug}`,
          namespace: appSlug,
          description: `Agent-enabled ${input.provider} action ${providerToolSlug}.`,
          riskLevel: clampComposioRisk({ slug: providerToolSlug }, input.riskLevel ?? "write"),
          requiresApproval: input.requiresApproval ?? true,
          inputSchema: {},
          executorBackend: input.provider === "composio" ? "composio" : undefined
        } satisfies ToolCatalogEntry);
      }

      return { integration, importedTools, authLink: input.authLink };
    }
  });
}

type AgentSkillPreSimilarityInput = Pick<
  Parameters<typeof addAgentSkill>[0],
  | "dataset" | "workspaceId" | "actorId" | "name" | "description" | "triggerReason" | "evidence" | "draftContent" | "allowOversizedBundle"
  | "sourceReceiptIds" | "sessionId"
>;

/** The body `addAgentSkill` validates and stores: the first-class draft, else the legacy evidence copy. */
function agentSkillDraftContent(input: Pick<AgentSkillPreSimilarityInput, "draftContent" | "evidence">): string | undefined {
  return input.draftContent ?? (typeof input.evidence?.draftContent === "string" ? input.evidence.draftContent : undefined);
}

function validateAgentSkillPackage(input: Omit<AgentSkillPreSimilarityInput, "dataset" | "workspaceId" | "actorId">) {
  return validateSkillCandidatePackage({
    name: input.name,
    description: input.description,
    triggerReason: input.triggerReason,
    evidence: input.evidence,
    draftContent: agentSkillDraftContent(input),
    allowOversizedBundle: input.allowOversizedBundle === true
  });
}

/**
 * True when a request clears the refusals `addAgentSkill` answers BEFORE it reads similarity
 * (and so before it reads any prepared embedding): the actor's workspace `write` seat, the
 * id-string rung over `sourceReceiptIds` / `sessionId` (when the caller passes them here), and the
 * package validation of the resolved body, which includes the secret and injection scan.
 * `addAgentSkill` runs the same two checks, so a caller that prepares embeddings asynchronously can
 * skip the provider for a request that will be refused — a rejected or unscanned body never
 * reaches an embedding provider (TIDY-0923-GPF-W1-C4).
 */
export function agentSkillClearsPreSimilarityGates(input: AgentSkillPreSimilarityInput): boolean {
  if (!resolveActorAccess(input.dataset, input.workspaceId, input.actorId).permissions.includes("write")) return false;
  if (skillIdStringsRefusal(input)) return false;
  return validateAgentSkillPackage(input).valid;
}

type AddAgentSkillInput = Parameters<typeof addAgentSkill>[0];

/** Mints the `hub_add_skill` write receipt for one `addAgentSkill` outcome over the request payload. */
type AddSkillReceipt = (status: "planned" | "blocked", resource?: unknown) => ToolCallReceipt;

/** One entry of the `similar` list an add-skill answer hands the agent to read before it writes. */
function similarSkillRead(
  skill: SkillCandidate,
  similarity: number,
  thresholdBand: SimilarSkillRead["thresholdBand"]
): SimilarSkillRead {
  return {
    skillId: skill.id,
    name: skill.name,
    similarity,
    thresholdBand,
    body: renderSkillMarkdown(skill),
    scope: skill.scope,
    status: skill.status
  };
}

/** The dedup gate let the request through; these are the values the mint path still needs. */
interface AgentSkillDedupGatePass {
  proceed: true;
  bestMatch: BestExistingSkillMatch | undefined;
  duplicateOf: UUID | undefined;
}

/**
 * The similar-skill half of `addAgentSkill`. Finds the best existing match, refuses an unknown
 * `dedupDecision` (after that lookup, as it always has), then runs the read-first protocol for a
 * match at or above the merge-candidate floor: `must_read_similar` until that skill is
 * acknowledged, then `redirect_update`, `abandon`, a missing decision, or the D5 forced-read
 * refusal. Anything else proceeds to mint, carrying `duplicateOf` for an acknowledged fork.
 */
function evaluateAgentSkillDedupGate(
  input: AddAgentSkillInput,
  context: { actorAccess: ActorAccessSummary; receiptFor: AddSkillReceipt }
): SelfServiceResult<SkillCandidate> | AgentSkillDedupGatePass {
  const { actorAccess, receiptFor } = context;
  const bestMatch = findBestExistingSkill({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: "skill",
    task: input.name,
    workflowSummary: input.description,
    correction: input.triggerReason,
    includeArchivedSkills: true,
    candidateAudience: "readable",
    preparedQueryEmbedding: input.preparedQueryEmbedding,
    preparedSkillEmbeddings: input.preparedSkillEmbeddings,
    preparedEmbeddingsLowConfidence: input.preparedEmbeddingsLowConfidence
  });
  const hiddenMatch = findBestExistingSkill({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: "skill",
    task: input.name,
    workflowSummary: input.description,
    correction: input.triggerReason,
    includeArchivedSkills: true,
    candidateAudience: "unreadable",
    preparedQueryEmbedding: input.preparedQueryEmbedding,
    preparedSkillEmbeddings: input.preparedSkillEmbeddings,
    preparedEmbeddingsLowConfidence: input.preparedEmbeddingsLowConfidence
  });
  const acknowledged = new Set(input.acknowledgedSimilarSkillIds ?? []);
  if (input.dedupDecision && input.dedupDecision !== "create-new" && input.dedupDecision !== "update-existing" && input.dedupDecision !== "abandon") {
    return {
      decision: "block",
      reason: "Skill dedup decision must be one of: create-new, update-existing, abandon.",
      requiredPermission: "write",
      actorAccess,
      receipt: receiptFor("blocked")
    };
  }
  if (hiddenMatch && hiddenMatch.similarity >= skillForgeDedupThresholds.mergeCandidate) {
    return {
      decision: "must_read_similar",
      status: "must_read_similar",
      reason: WITHHELD_SKILL_COLLISION_REASON,
      requiredPermission: "write",
      actorAccess,
      receipt: receiptFor("planned", { status: "must_read_similar", neighbourWithheld: true })
    };
  }
  if (bestMatch && bestMatch.similarity >= skillForgeDedupThresholds.mergeCandidate) {
    const similar: SimilarSkillRead[] = [
      similarSkillRead(
        bestMatch.skill,
        Number(bestMatch.similarity.toFixed(4)),
        bestMatch.band === "duplicate" ? "duplicate" : "merge-candidate"
      )
    ];
    if (!acknowledged.has(bestMatch.skill.id)) {
      return {
        decision: "must_read_similar",
        status: "must_read_similar",
        reason: "This resembles existing skill(s). Read them, then choose whether to create-new, update, or abandon.",
        requiredPermission: "write",
        actorAccess,
        similar,
        choices: {
          create_new: "Re-call with acknowledgedSimilarSkillIds and dedupDecision=create-new.",
          update: "Call hub_record_skill_contribution against the similar skillId with your changes.",
          abandon: "Do nothing, or dismiss the recommendation with a reason."
        },
        receipt: receiptFor("planned", { status: "must_read_similar", similar })
      };
    }
    if (input.dedupDecision === "update-existing") {
      return {
        decision: "redirect_update",
        status: "redirect_update",
        reason: "Similar skill was acknowledged; update the existing skill via hub_record_skill_contribution instead of creating a duplicate candidate.",
        requiredPermission: "write",
        actorAccess,
        similar,
        receipt: receiptFor("planned", { status: "redirect_update", targetSkillId: bestMatch.skill.id, similar })
      };
    }
    if (input.dedupDecision === "abandon") {
      const reason = "Similar skill was acknowledged; new skill creation was abandoned.";
      const receipt = receiptFor("planned", { status: "abandoned", targetSkillId: bestMatch.skill.id, similar });
      const forgeActionEvent = createForgeActionEvent({
        dataset: input.dataset,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actionKind: "abandon",
        decisionIdentity: input.recommendationId
          ? { recommendationId: input.recommendationId }
          : {
              actorId: input.actorId,
              sessionId: input.sessionId,
              name: input.name,
              targetSkillId: bestMatch.skill.id,
              dedupDecision: "abandon"
            },
        recommendationId: input.recommendationId,
        expectedRecommendationRevision: input.expectedRevision,
        targetSkillId: bestMatch.skill.id,
        actorId: input.actorId,
        sessionId: input.sessionId,
        receiptId: receipt.id,
        reason,
        now: input.now
      });
      return {
        decision: "abandon",
        status: "abandoned",
        reason,
        requiredPermission: "write",
        actorAccess,
        similar,
        receipt,
        forgeActionEvent
      };
    }
    if (!input.dedupDecision) {
      return {
        decision: "must_read_similar",
        status: "must_read_similar",
        reason: "Similar skill was acknowledged, but no dedupDecision was provided. Choose create-new, update-existing, or abandon.",
        requiredPermission: "write",
        actorAccess,
        similar,
        choices: {
          create_new: "Re-call with dedupDecision=create-new to intentionally fork.",
          update: "Call hub_record_skill_contribution against the similar skillId with your changes.",
          abandon: "Re-call with dedupDecision=abandon or stop without writing."
        },
        receipt: receiptFor("planned", { status: "must_read_similar", similar })
      };
    }
    // D5 forced-read gate — the acknowledgment FLAG alone is no longer enough to fork a
    // near-duplicate. The foreground agent must demonstrably have READ the similar skill
    // (a hub_get_skill / hub skill-get view marker by this actor, same session or inside the
    // recency window). Absent that evidence, the fork is REJECTED with an instructive
    // read-then-retry error. Human-origin/explicit requests keep their acknowledgment latitude.
    if (input.dedupDecision === "create-new" && forcedReadGateApplies(input)) {
      const windowMs = Math.max(0, knobNumber("skillForge.forcedReadRecencyWindowHours")) * 60 * 60 * 1000;
      const readRecently = hasRecentSkillReadEvidence({
        dataset: input.dataset,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        skillId: bestMatch.skill.id,
        actorId: input.actorId,
        sessionId: input.sessionId,
        windowMs,
        now: input.now
      });
      if (!readRecently) {
        return {
          decision: "must_read_similar",
          status: "must_read_similar",
          reason: `Refusing to fork a near-duplicate of "${bestMatch.skill.name}" (${bestMatch.skill.id}) without read evidence. Read that skill first via hub_get_skill / hub skill-get, then re-call with dedupDecision=create-new to fork, or choose update-existing.`,
          requiredPermission: "write",
          actorAccess,
          similar,
          choices: {
            create_new: `Read skill ${bestMatch.skill.id} via hub_get_skill (or hub skill-get --skillId ${bestMatch.skill.id}) this session, then re-call with acknowledgedSimilarSkillIds and dedupDecision=create-new.`,
            update: "Call hub_record_skill_contribution against the similar skillId with your changes.",
            abandon: "Re-call with dedupDecision=abandon or stop without writing."
          },
          receipt: receiptFor("planned", { status: "must_read_similar", readEvidenceRequired: true, similarSkillId: bestMatch.skill.id, similar })
        };
      }
    }
  }

  const duplicateOf = bestMatch &&
    bestMatch.similarity >= skillForgeDedupThresholds.mergeCandidate &&
    input.dedupDecision === "create-new" &&
    acknowledged.has(bestMatch.skill.id)
    ? bestMatch.skill.id
    : undefined;
  return { proceed: true, bestMatch, duplicateOf };
}

/**
 * The virtual promotion projection the autonomous promotion gate reads: every in-scope attribution
 * event of a promotion source, re-keyed onto the new candidate (ids suffixed `:promotion:<id>`).
 * Returns the caller's dataset itself when nothing projects.
 */
function promotionAttributionDataset(
  dataset: HubDataset,
  candidate: SkillCandidate,
  promotionSourceSkillIds: UUID[] | undefined
): HubDataset {
  const promotionSourceIds = new Set(promotionSourceSkillIds ?? []);
  const promotionSourceAttributionEvents = promotionSourceIds.size
    ? dataset.skillAttributionEvents
        .filter((event) =>
          event.workspaceId === candidate.workspaceId &&
          promotionSourceIds.has(event.skillId) &&
          (candidate.scope === "global" || event.projectId === candidate.projectId)
        )
        .map((event) => ({
          ...event,
          id: `${event.id}:promotion:${candidate.id}`,
          skillId: candidate.id,
          // The virtual promotion projection remaps event ids; retain exact
          // application-to-load lineage within that same projected identity.
          metadata: {
            ...event.metadata,
            ...(typeof event.metadata?.loadEventId === "string"
              ? { loadEventId: `${event.metadata.loadEventId}:promotion:${candidate.id}` }
              : {})
          }
        }))
    : [];
  return promotionSourceAttributionEvents.length
    ? {
        ...dataset,
        skillAttributionEvents: [...dataset.skillAttributionEvents, ...promotionSourceAttributionEvents]
      }
    : dataset;
}

export function addAgentSkill(input: {
  dataset: HubDataset;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  name: string;
  description: string;
  triggerReason: string;
  surface?: AgentSurface;
  sourceReceiptIds?: UUID[];
  evidence?: Record<string, unknown>;
  // P1.R2: first-class authored SKILL.md body so a governed candidate is the
  // loadable candidate. The agent authors it (connectedAgentMustAuthorBody); the
  // hub only persists+exports it. Falls back to the legacy evidence.draftContent.
  draftContent?: string;
  // Provenance of the candidate. Defaults to "agent" in createSkillCandidate; the
  // `hub import` path passes "imported" so onboarded on-disk skills are tagged and
  // protected from curation. Never set a Skill-Forge scaffold draftManifest here.
  origin?: SkillOrigin;
  /**
   * Escape from the skill BODY budget for a passive import boundary.
   *
   * `hub sync-skills` importing an on-disk file is not authoring: the file already exists, the
   * budget is already reported to the operator as a `size-limit` warn finding on the plan, and
   * refusing here made the dry-run ("autoApply: true") lie to the apply ("block") — it also
   * hard-refused the shipped `serai-agent-bootstrap` router skill, which imported fine before the
   * budget landed. Authoring seams (`hub_add_skill` with no importer, `hub skill-validate`) leave
   * this unset and are still refused above budget.
   *
   * NOT caller-settable through the graph-mutation envelope: `safeParams`
   * (`graph-mutations/shared.ts`) strips it, so an `add_skill` mutation cannot buy the escape.
   */
  allowOversizedBundle?: boolean;
  acknowledgedSimilarSkillIds?: UUID[];
  dedupDecision?: SkillDedupDecision;
  // D5 forced-read gate: session/clock context for the read-evidence recency check, and the
  // human-latitude escape hatch. A same-session read of the similar skill always satisfies the
  // gate; explicitHumanRequest exempts the request from the gate entirely.
  sessionId?: UUID;
  now?: string;
  explicitHumanRequest?: boolean;
  recommendationId?: UUID;
  expectedRevision?: number;
  preparedQueryEmbedding?: PreparedSkillForgeEmbedding;
  preparedSkillEmbeddings?: Map<UUID, PreparedSkillForgeEmbedding>;
  preparedEmbeddingsLowConfidence?: boolean;
  promotionSourceSkillIds?: UUID[];
}): SelfServiceResult<SkillCandidate> {
  const {
    dataset: _dataset,
    preparedQueryEmbedding: _preparedQueryEmbedding,
    preparedSkillEmbeddings: _preparedSkillEmbeddings,
    preparedEmbeddingsLowConfidence: _preparedEmbeddingsLowConfidence,
    ...payload
  } = input;
  const draftContent = agentSkillDraftContent(input);
  const activationPolicy = resolveSkillActivationPolicy(input.dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface
  });
  const actorAccess = resolveActorAccess(input.dataset, input.workspaceId, input.actorId);
  const receiptFor: AddSkillReceipt = (status, resource) => selfServiceReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_add_skill",
    riskLevel: "write",
    status,
    payload,
    resource
  });
  const allowed = actorAccess.permissions.includes("write");
  if (!allowed) {
    return {
      decision: "block",
      reason: "Adding skills requires an editor-capable agent identity.",
      requiredPermission: "write",
      actorAccess,
      receipt: receiptFor("blocked")
    };
  }

  // rev-skill A-7. Both fields are stored verbatim below (row, forge action event, attribution
  // event), so they are judged here, after the seat (a seat without `write` keeps its own answer)
  // and before anything is composed. The blocked receipt is built from the name alone: neither the
  // request payload nor the offending value is hashed into or stored on it.
  const idStrings = skillIdStringsRefusal(input);
  if (idStrings) {
    return {
      decision: "block",
      reason: idStrings.reason,
      requiredPermission: "write",
      actorAccess,
      refusal: { code: idStrings.code, field: idStrings.field },
      receipt: selfServiceReceipt({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        toolName: "hub_add_skill",
        riskLevel: "write",
        status: "blocked",
        payload: { name: input.name },
        metadata: { refusal: idStrings.code, kinds: idStrings.kinds }
      })
    };
  }

  const validation = validateAgentSkillPackage(input);
  if (!validation.valid) {
    return {
      decision: "block",
      reason: `Skill package validation failed: ${validation.errors.join(" ")}`,
      requiredPermission: "write",
      actorAccess,
      receipt: receiptFor("blocked")
    };
  }

  const dedupGate = evaluateAgentSkillDedupGate(input, { actorAccess, receiptFor });
  if (!("proceed" in dedupGate)) return dedupGate;
  const { bestMatch, duplicateOf } = dedupGate;

  const activeSameSlug = sameActiveSkillSlug(input.dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    name: input.name
  });
  if (activeSameSlug) {
    const similar: SimilarSkillRead[] = [similarSkillRead(activeSameSlug, 1, "duplicate")];
    return {
      decision: "must_read_similar",
      status: "must_read_similar",
      reason: "An active skill with this slug already exists. Read it and update the existing skill instead of inserting another active-slug candidate.",
      requiredPermission: "write",
      actorAccess,
      similar,
      choices: {
        create_new: "Unavailable while an active same-slug skill exists.",
        update: "Call hub_record_skill_contribution against the existing skillId with your changes.",
        abandon: "Do nothing, or dismiss the recommendation with a reason."
      },
      receipt: receiptFor("planned", { status: "must_read_similar", similar, activeSlugGuard: true })
    };
  }
  if (hiddenActiveSkillSlug(input.dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    name: input.name
  })) {
    return {
      decision: "must_read_similar",
      status: "must_read_similar",
      reason: WITHHELD_SKILL_COLLISION_REASON,
      requiredPermission: "write",
      actorAccess,
      receipt: receiptFor("planned", { status: "must_read_similar", activeSlugGuard: true, neighbourWithheld: true })
    };
  }

  const autonomousOrigin = input.origin === "background-review" || input.origin === "gardener";
  if (autonomousOrigin && (!bestMatch || bestMatch.band === "new")) {
    const firstMintBackpressure = evaluateFirstMintBackpressure({
      dataset: input.dataset,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      name: input.name,
      description: input.description,
      triggerReason: input.triggerReason
    });
    if (firstMintBackpressure.blocked) {
      return {
        decision: "block",
        reason: firstMintBackpressure.reason,
        requiredPermission: "write",
        actorAccess,
        receipt: receiptFor("blocked", { status: "first_mint_backpressure", firstMintBackpressure })
      };
    }
  }

  const candidate = createSkillCandidate({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    name: input.name,
    description: input.description,
    triggerReason: input.triggerReason,
    origin: input.origin,
    sessionId: input.sessionId,
    sourceReceiptIds: input.sourceReceiptIds,
    draftContent,
    embedding: input.preparedQueryEmbedding?.vector,
    embeddingMetadata: input.preparedQueryEmbedding?.metadata,
    duplicateOf,
    evidence: {
      ...input.evidence,
      addedByPermissionedAgent: true,
      activationPolicy,
      promotionSourceSkillIds: input.promotionSourceSkillIds,
      dedup: bestMatch
        ? {
            skillId: bestMatch.skill.id,
            skillName: bestMatch.skill.name,
            similarity: Number(bestMatch.similarity.toFixed(4)),
            thresholdBand: bestMatch.band,
            acknowledgedSimilarSkillIds: input.acknowledgedSimilarSkillIds,
            dedupDecision: input.dedupDecision
          }
        : undefined
    }
  });
  const promotionGate = evaluateAutonomousSkillPromotion({
    dataset: promotionAttributionDataset(input.dataset, candidate, input.promotionSourceSkillIds),
    candidate
  });
  const dedupDispositionProof = bestMatch
    ? {
        disposition: duplicateOf ? "create-new-fork" : "no-fork",
        targetSkillId: bestMatch.skill.id,
        targetCanonicalKey: bestMatch.skill.canonicalKey,
        candidateCanonicalKey: candidate.canonicalKey,
        similarity: Number(bestMatch.similarity.toFixed(4)),
        thresholdBand: bestMatch.band,
        acknowledgedSimilarSkillIds: input.acknowledgedSimilarSkillIds ?? [],
        dedupDecision: input.dedupDecision ?? "not-required",
        readEvidenceRequired: Boolean(duplicateOf && forcedReadGateApplies(input)),
        readEvidenceSatisfied: duplicateOf ? true : undefined,
        source: "addAgentSkill"
      }
    : undefined;
  let resource: SkillCandidate = {
    ...candidate,
    evidence: {
      ...(candidate.evidence ?? {}),
      autonomousPromotionGate: promotionGate,
      dedupDispositionProof
    }
  };
  const canAutonomouslyActivate = activationPolicy.mode === "autonomous" && Boolean(draftContent?.trim()) && promotionGate.allowed;
  if (canAutonomouslyActivate) {
    resource = approveSkillCandidate(resource).updated;
  }
  const receipt = receiptFor("planned", resource);
  const attributionEvents = dedupDispositionProof
    ? [createSkillAttributionEvent({
        workspaceId: resource.workspaceId,
        projectId: resource.projectId,
        scope: resource.scope,
        skillId: resource.id,
        eventKind: "attribution",
        evidenceClass: "environment_receipt",
        sourceKind: "manual",
        polarity: "neutral",
        confidence: 1,
        receiptIds: [receipt.id],
        sessionId: input.sessionId,
        occurredAt: input.now,
        metadata: { dedupDispositionProof }
      })]
    : [];
  const forgeActionEvent = createForgeActionEvent({
    dataset: input.dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actionKind: "create",
    decisionIdentity: input.recommendationId
      ? { recommendationId: input.recommendationId }
      : {
          actorId: input.actorId,
          sessionId: input.sessionId,
          name: input.name,
          description: input.description,
          triggerReason: input.triggerReason,
          draftContentHash: draftContent ? sha256(draftContent) : null
        },
    recommendationId: input.recommendationId,
    expectedRecommendationRevision: input.expectedRevision,
    candidateId: resource.id,
    candidateRevision: 0,
    sourceSkillIds: duplicateOf ? [duplicateOf] : [],
    actorId: input.actorId,
    sessionId: input.sessionId,
    receiptId: receipt.id,
    reason: canAutonomouslyActivate
      ? "Created and activated an authored skill from the Forge decision."
      : "Created an authored skill candidate from the Forge decision.",
    now: input.now ?? resource.createdAt
  });
  return {
    decision: "allow",
    status: canAutonomouslyActivate ? "activated" : "created",
    reason: canAutonomouslyActivate
      ? "Agent has write access and bounded autonomous promotion evidence activated the authored skill for this scope."
      : activationPolicy.mode === "manual-review"
        ? "Agent has write access and created a skill candidate; this scope requires manual review before activation."
        : `Agent has write access and created a skill candidate; ${promotionGate.reason}`,
    requiredPermission: "write",
    actorAccess,
    resource,
    forgeActionEvent,
    receipt,
    attributionEvents
  };
}
