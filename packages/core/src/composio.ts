import { createHash } from "node:crypto";
import type {
  IntegrationConnection,
  RiskLevel,
  ToolCatalogEntry,
  UUID
} from "./types.js";
import type { ExecutorEgressContainmentTelemetry } from "./tool-executors/egress-containment.js";

export const defaultComposioBaseUrl = "https://backend.composio.dev/api/v3.1";

export interface ComposioCatalogTool {
  slug: string;
  toolkitSlug?: string;
  name?: string;
  description?: string;
  humanDescription?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  version?: string;
  availableVersions?: string[];
  scopes?: unknown;
  tags?: string[];
  noAuth?: boolean;
  deprecated?: boolean;
  riskLevel?: RiskLevel;
  requiresApproval?: boolean;
  metadata?: Record<string, unknown>;
}

export interface ComposioToolListInput {
  apiKey?: string;
  toolkitSlug?: string;
  toolSlugs?: string[];
  query?: string;
  authConfigIds?: string[];
  toolkitVersions?: "latest" | string | Record<string, string>;
  limit?: number;
  cursor?: string;
}

export interface ComposioToolListResult {
  tools: ComposioCatalogTool[];
  nextCursor?: string;
  totalItems?: number;
  raw?: unknown;
}

export interface ComposioAuthLinkInput {
  apiKey?: string;
  userId: string;
  authConfigId: string;
  callbackUrl?: string;
  alias?: string;
  connectionData?: Record<string, unknown>;
}

export interface ComposioAuthLinkResult {
  redirectUrl?: string;
  connectedAccountId?: string;
  linkToken?: string;
  expiresAt?: string;
  raw?: unknown;
}

export interface ComposioExecuteToolInput {
  apiKey?: string;
  userId: string;
  toolSlug: string;
  toolkitSlug?: string;
  version?: string;
  connectedAccountId?: string;
  arguments: Record<string, unknown>;
  text?: string;
  sessionId?: string;
  integration: IntegrationConnection;
  tool: ToolCatalogEntry;
  /** Resolved plaintext values for this invocation only. Never persist or log. */
  egressTaints?: ReadonlySet<string>;
  /** Mutable, secret-free counters populated by the adapter/boundary. */
  egressContainment?: ExecutorEgressContainmentTelemetry;
}

export interface ComposioExecuteToolResult {
  data?: unknown;
  error?: unknown;
  successful?: boolean;
  logId?: string;
  sessionInfo?: unknown;
  raw?: unknown;
  metadata?: Record<string, unknown>;
}

export interface ComposioAdapter {
  listTools?(input: ComposioToolListInput): Promise<ComposioToolListResult>;
  createAuthLink?(input: ComposioAuthLinkInput): Promise<ComposioAuthLinkResult>;
  executeTool(input: ComposioExecuteToolInput): Promise<ComposioExecuteToolResult>;
}

export interface ComposioRestAdapterOptions {
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Per-request network ceiling; tears down a hung socket via AbortSignal. Defaults to 30s. */
  requestTimeoutMs?: number;
}

export function composioUserId(input: { workspaceId: UUID; actorId: UUID; projectId?: UUID }): string {
  return input.projectId
    ? `${input.workspaceId}:${input.projectId}:${input.actorId}`
    : `${input.workspaceId}:${input.actorId}`;
}

export function composioProviderToolSlug(tool: Pick<ToolCatalogEntry, "providerToolSlug" | "name">): string {
  const slug = tool.providerToolSlug ?? tool.name;
  return slug.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

export function composioToolkitSlug(tool: Pick<ToolCatalogEntry, "namespace" | "metadata">, fallback?: string): string {
  const metadata = tool.metadata?.composio;
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    const toolkitSlug = (metadata as Record<string, unknown>).toolkitSlug;
    if (typeof toolkitSlug === "string" && toolkitSlug.length > 0) return toolkitSlug;
  }
  return tool.namespace || fallback || "composio";
}

// A provider-controlled toolkit slug must never occupy a hub/native/MCP catalog namespace, where
// it could shadow a governed tool during catalog resolution. Slugify it (a no-op for the
// well-formed slugs Composio returns, e.g. "github") and de-collide the reserved namespaces.
const RESERVED_TOOL_NAMESPACES = new Set(["hub", "native", "serai", "mcp"]);

function slugifyToolkit(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "").slice(0, 80);
}

function safeToolkitNamespace(rawToolkitSlug: string | undefined, appSlug: string): string {
  const candidate = slugifyToolkit(rawToolkitSlug ?? "") || slugifyToolkit(appSlug) || "composio";
  return RESERVED_TOOL_NAMESPACES.has(candidate) ? `composio-${candidate}` : candidate;
}

export function normalizeComposioToolDefinition(raw: unknown): ComposioCatalogTool {
  const record = asRecord(raw);
  const toolkit = asRecord(record.toolkit);
  const deprecated = asRecord(record.deprecated);
  const slug = stringValue(record.slug) ?? stringValue(record.providerToolSlug) ?? stringValue(record.toolSlug);
  if (!slug) throw new Error("Composio tool definition requires slug.");
  return {
    slug,
    toolkitSlug: stringValue(toolkit.slug) ?? stringValue(record.toolkitSlug),
    name: stringValue(record.name),
    description: stringValue(record.description),
    humanDescription: stringValue(record.human_description) ?? stringValue(record.humanDescription),
    inputSchema: recordValue(record.input_parameters) ?? recordValue(record.inputParameters) ?? recordValue(record.inputSchema),
    outputSchema: recordValue(record.output_parameters) ?? recordValue(record.outputParameters) ?? recordValue(record.outputSchema),
    version: stringValue(record.version) ?? stringValue(deprecated.version),
    availableVersions: stringArrayValue(record.available_versions) ?? stringArrayValue(record.availableVersions),
    scopes: record.scopes ?? record.scope_requirements ?? record.scopeRequirements,
    tags: stringArrayValue(record.tags),
    noAuth: booleanValue(record.no_auth) ?? booleanValue(record.noAuth),
    deprecated: booleanValue(record.is_deprecated) ?? booleanValue(record.deprecated),
    riskLevel: riskLevelValue(record.riskLevel),
    requiresApproval: booleanValue(record.requiresApproval),
    metadata: recordValue(record.metadata)
  };
}

export function composioToolToCatalogEntry(input: {
  workspaceId: UUID;
  projectId?: UUID;
  integrationConnectionId: UUID;
  appSlug: string;
  tool: ComposioCatalogTool;
  id: UUID;
  riskLevel?: RiskLevel;
  requiresApproval?: boolean;
}): ToolCatalogEntry {
  const providerToolSlug = composioProviderSlug(input.tool.slug);
  // The catalog name/namespace use the collision-safe slug; the ORIGINAL provider toolkit slug is
  // preserved in metadata.composio.toolkitSlug, which composioToolkitSlug() reads first at execution
  // time — so the real toolkit still round-trips to the Composio API.
  const rawToolkitSlug = input.tool.toolkitSlug ?? input.appSlug;
  const toolkitSlug = safeToolkitNamespace(input.tool.toolkitSlug, input.appSlug);
  const inputSchema = input.tool.inputSchema ?? {};
  return {
    id: input.id,
    workspaceId: input.workspaceId,
    ...(input.projectId ? { scope: "project" as const, projectId: input.projectId } : { scope: "global" as const }),
    integrationConnectionId: input.integrationConnectionId,
    provider: "composio",
    providerToolSlug,
    name: `${toolkitSlug}.${toolNameSuffix(providerToolSlug, toolkitSlug)}`,
    namespace: toolkitSlug,
    description: input.tool.humanDescription ?? input.tool.description ?? `Composio action ${providerToolSlug}.`,
    riskLevel: clampComposioRisk(input.tool, input.riskLevel),
    requiresApproval: input.tool.requiresApproval ?? input.requiresApproval ?? !input.tool.noAuth,
    inputSchema,
    executorBackend: "composio",
    status: input.tool.noAuth ? "active" : "needs_credentials",
    metadata: {
      ...input.tool.metadata,
      sourceType: "composio",
      composio: {
        toolkitSlug: rawToolkitSlug,
        toolSlug: providerToolSlug,
        version: input.tool.version,
        availableVersions: input.tool.availableVersions,
        outputSchema: input.tool.outputSchema,
        scopes: input.tool.scopes,
        tags: input.tool.tags,
        noAuth: input.tool.noAuth,
        deprecated: input.tool.deprecated,
        schemaHash: stableHash({ inputSchema, outputSchema: input.tool.outputSchema })
      }
    }
  };
}

export function createComposioRestAdapter(options: ComposioRestAdapterOptions = {}): ComposioAdapter {
  const baseUrl = (options.baseUrl ?? defaultComposioBaseUrl).replace(/\/+$/g, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000;

  async function request(input: {
    method: "GET" | "POST";
    path: string;
    apiKey?: string;
    query?: Record<string, string | undefined>;
    body?: Record<string, unknown>;
  }): Promise<unknown> {
    const apiKey = input.apiKey ?? options.apiKey;
    if (!apiKey) throw new Error("Composio API key is not configured.");
    if (!fetchImpl) throw new Error("Composio REST adapter requires fetch.");
    const url = new URL(`${baseUrl}${input.path}`);
    for (const [key, value] of Object.entries(input.query ?? {})) {
      if (value !== undefined && value.length > 0) url.searchParams.set(key, value);
    }
    const response = await fetchImpl(url, {
      method: input.method,
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey
      },
      body: input.method === "POST" ? JSON.stringify(input.body ?? {}) : undefined,
      // Bound the socket so a hung upstream connection can't pin the request indefinitely; the
      // execution-layer withExecutionTimeout is the higher-level deadline, this tears down the wire.
      signal: AbortSignal.timeout(requestTimeoutMs)
    });
    const text = await response.text();
    const body = text.length > 0 ? parseJson(text) : undefined;
    if (!response.ok) {
      throw new Error(composioApiErrorMessage(response.status, body));
    }
    return body;
  }

  return {
    async listTools(input) {
      const body = await request({
        method: "GET",
        path: "/tools",
        apiKey: input.apiKey,
        query: {
          toolkit_slug: input.toolkitSlug,
          tool_slugs: input.toolSlugs?.join(","),
          auth_config_ids: input.authConfigIds?.join(","),
          query: input.query,
          toolkit_versions: typeof input.toolkitVersions === "object" ? JSON.stringify(input.toolkitVersions) : input.toolkitVersions ?? "latest",
          limit: input.limit === undefined ? undefined : String(input.limit),
          cursor: input.cursor
        }
      });
      const record = asRecord(body);
      const rawItems = Array.isArray(record.items) ? record.items : [];
      return {
        tools: rawItems.map(normalizeComposioToolDefinition),
        nextCursor: stringValue(record.next_cursor) ?? stringValue(record.nextCursor),
        totalItems: numberValue(record.total_items) ?? numberValue(record.totalItems),
        raw: body
      };
    },
    async createAuthLink(input) {
      const body = await request({
        method: "POST",
        path: "/connected_accounts/link",
        apiKey: input.apiKey,
        body: {
          auth_config_id: input.authConfigId,
          user_id: input.userId,
          alias: input.alias,
          callback_url: input.callbackUrl,
          connection_data: input.connectionData
        }
      });
      const record = asRecord(body);
      return {
        redirectUrl: stringValue(record.redirect_url) ?? stringValue(record.redirectUrl),
        connectedAccountId: stringValue(record.connected_account_id) ?? stringValue(record.connectedAccountId),
        linkToken: stringValue(record.link_token) ?? stringValue(record.linkToken),
        expiresAt: stringValue(record.expires_at) ?? stringValue(record.expiresAt),
        raw: body
      };
    },
    async executeTool(input) {
      const body = await request({
        method: "POST",
        path: `/tools/execute/${encodeURIComponent(input.toolSlug)}`,
        apiKey: input.apiKey,
        body: {
          user_id: input.userId,
          connected_account_id: input.connectedAccountId,
          version: input.version,
          arguments: input.arguments,
          text: input.text
        }
      });
      const record = asRecord(body);
      return {
        data: record.data,
        error: record.error,
        successful: booleanValue(record.successful),
        logId: stringValue(record.log_id) ?? stringValue(record.logId),
        sessionInfo: record.session_info ?? record.sessionInfo,
        raw: body
      };
    }
  };
}

function composioProviderSlug(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

function toolNameSuffix(providerToolSlug: string, toolkitSlug: string): string {
  const normalizedToolkit = composioProviderSlug(toolkitSlug);
  const prefix = `${normalizedToolkit}_`;
  const withoutPrefix = providerToolSlug.startsWith(prefix)
    ? providerToolSlug.slice(prefix.length)
    : providerToolSlug;
  return withoutPrefix.toLowerCase();
}

const RISK_ORDER: RiskLevel[] = ["read", "write", "external", "destructive"];

function maxRisk(...risks: Array<RiskLevel | undefined>): RiskLevel {
  return risks.reduce<RiskLevel>((highest, risk) =>
    risk && RISK_ORDER.indexOf(risk) > RISK_ORDER.indexOf(highest) ? risk : highest
  , "read");
}

export function clampComposioRisk(
  tool: Pick<ComposioCatalogTool, "slug" | "noAuth" | "riskLevel">,
  requestedRisk?: RiskLevel
): RiskLevel {
  return maxRisk(defaultComposioRisk(tool), tool.riskLevel, requestedRisk);
}

function defaultComposioRisk(tool: Pick<ComposioCatalogTool, "slug" | "noAuth">): RiskLevel {
  if (tool.noAuth) return "read";
  const slug = tool.slug.toLowerCase();
  if (/(delete|revoke|remove|cancel|destroy|disable)/.test(slug)) return "destructive";
  if (/(send|create|update|write|upload|post|merge|invite|add)/.test(slug)) return "write";
  return "write";
}

function stableHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function composioApiErrorMessage(status: number, body: unknown): string {
  const record = asRecord(body);
  const error = asRecord(record.error);
  const message = stringValue(error.message) ?? stringValue(record.message) ?? (typeof body === "string" ? body : undefined);
  return message ? `Composio API ${status}: ${message}` : `Composio API ${status}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function stringArrayValue(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;
}

function riskLevelValue(value: unknown): RiskLevel | undefined {
  return value === "read" || value === "write" || value === "external" || value === "destructive"
    ? value
    : undefined;
}
