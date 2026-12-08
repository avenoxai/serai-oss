import { randomUUID } from "node:crypto";
import { resolveActorAccess } from "../access.js";
import { assertNoRawSecrets } from "../mcp-config.js";
import { riskRank } from "../policy.js";
import { createReceipt, sha256 } from "../receipt.js";
import type { HubStore } from "../store.js";
import type { HubDataset, McpConnection, RiskLevel, ToolCallReceipt, ToolCatalogEntry, UUID } from "../types.js";
import {
  mcpConnectionInScope,
  mcpConnectionIsOpenable,
  resolveMcpCredentialRef,
  type McpConnectionAdapter,
  type McpDiscoveredTool,
  type McpToolAnnotations
} from "./mcp-connections.js";
import { mcpMetadataRecord, readMcpToolRiskPin, scoped, slugify, type McpToolRiskPin } from "./shared.js";
// Preserve the MCP sync surface while stores read pins through the already-eager pure leaf.
export { isRiskLevel, normalizeMcpToolRiskPin, readMcpToolRiskPin, RISK_LEVELS, type McpToolRiskPin } from "./shared.js";

// MCP tool discovery and catalog sync, split out of extensions.ts (A-EXT-MCP-SPLIT): annotation
// parsing and raise-only risk floors, the read side of operator risk pins, the passthrough schema
// cache and resolution, catalog-tool build, drift and syncMcpConnectionToolsOnStore.

export interface McpToolDrift {
  discoveredCount: number;
  catalogCount: number;
  new: string[];
  removed: string[];
  changed: string[];
  unchanged: string[];
  /**
   * Provider tool names whose catalog risk this sync raises (always a subset of `changed`). A
   * raise is the one catalog edit a server's own annotations can force, so it is reported
   * separately instead of hiding inside the generic changed list.
   */
  riskRaised: string[];
  /**
   * Provider tool names carrying an operator risk pin. Reported on EVERY sync, not only when
   * something changed: a pin overrides the server's own claim, so the override has to stay visible
   * for as long as it is in force rather than only on the sync that introduced it.
   */
  riskPinned: string[];
  /**
   * The subset of `riskPinned` whose server annotation floor is HIGHER than the pinned risk — the
   * live disagreement between the operator and the server, surfaced on every sync so it cannot go
   * quiet. Always a subset of `riskPinned`.
   */
  riskPinBelowServerFloor: string[];
}

export interface McpToolSyncResult {
  decision: "executed" | "failed" | "blocked";
  reason: string;
  connection: McpConnection;
  discoveredTools: McpDiscoveredTool[];
  drift: McpToolDrift;
  imported: boolean;
  upsertedTools: ToolCatalogEntry[];
  disabledTools: ToolCatalogEntry[];
  receipt: ToolCallReceipt;
}

function mcpToolSegment(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80);
}

function mcpNamespace(connection: McpConnection, dataset: HubDataset): string {
  const raw = slugify(connection.name) || "mcp";
  const base = ["hub", "native", "serai", "mcp"].includes(raw) ? `mcp-${raw}` : raw;
  const collides = dataset.tools.some((tool) =>
    tool.namespace === base && tool.provider === "mcp" && tool.connectionId !== connection.id
  );
  return collides ? `${base}-${sha256(connection.id).slice(0, 8)}` : base;
}

const MCP_TOOL_ANNOTATION_KEYS = [
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint"
] as const satisfies readonly (keyof McpToolAnnotations)[];

/**
 * Parse an MCP `annotations` block defensively. Unknown keys, non-boolean values, and a
 * non-object block are dropped silently: a server that sends garbage here still gets its tool
 * discovered, it just gets no say in the tool's risk. Keys are emitted in one fixed order so the
 * persisted metadata hashes identically no matter how the server ordered them.
 *
 * Only OWN properties count. A plain `record[key]` read walks the prototype chain, so an object
 * carrying an inherited `destructiveHint` would have driven a tool to `destructive` without ever
 * sending the key — and `typeof hint !== "boolean"` is what drops every exotic value (a boxed
 * `new Boolean(false)` is truthy, so a `Boolean(value)` coercion here would invert the claim).
 */
function parseMcpToolAnnotations(value: unknown): McpToolAnnotations | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const parsed: McpToolAnnotations = {};
  let present = false;
  for (const key of MCP_TOOL_ANNOTATION_KEYS) {
    if (!Object.hasOwn(record, key)) continue;
    const hint = record[key];
    if (typeof hint !== "boolean") continue;
    parsed[key] = hint;
    present = true;
  }
  return present ? parsed : undefined;
}

/**
 * The lowest risk a tool may carry given what its server explicitly claimed. Only an explicit
 * claim counts: `destructiveHint: true` floors at `destructive`; an explicit `readOnlyHint: false`
 * floors at `write`. `readOnlyHint: true` yields no floor — it can never lower an existing risk,
 * and it is checked after `destructiveHint` so a server that sends both still gets `destructive`.
 */
function mcpAnnotationRiskFloor(annotations: McpToolAnnotations | undefined): RiskLevel | undefined {
  if (!annotations) return undefined;
  if (annotations.destructiveHint === true) return "destructive";
  if (annotations.readOnlyHint === false) return "write";
  return undefined;
}

/** Local raise-only risk join. `riskRank` is the repo's canonical RiskLevel ordering. */
export function higherRisk(base: RiskLevel, floor: RiskLevel | undefined): RiskLevel {
  if (!floor) return base;
  return riskRank(floor) > riskRank(base) ? floor : base;
}

export const MCP_RISK_PIN_REASON_MIN_LENGTH = 8;
export const MCP_RISK_PIN_REASON_MAX_LENGTH = 500;

/** The server floor a PERSISTED catalog row still carries, from the annotations last synced. */
export function storedMcpAnnotationRiskFloor(tool: Pick<ToolCatalogEntry, "metadata">): RiskLevel | undefined {
  return mcpAnnotationRiskFloor(parseMcpToolAnnotations(mcpMetadataRecord(tool.metadata).annotations));
}

/** Rewrite `metadata.mcp.riskPin` in place, preserving every other metadata key on the row. */
export function withMcpRiskPin(
  metadata: Record<string, unknown> | undefined,
  pin: McpToolRiskPin | undefined
): Record<string, unknown> {
  const base = metadata ?? {};
  const { riskPin: _dropped, ...mcp } = mcpMetadataRecord(base);
  return { ...base, mcp: pin ? { ...mcp, riskPin: pin } : mcp };
}

// How many raised tool names are rendered before the list collapses to a count. The NAMES are
// hub-minted catalog names (bounded by `mcpToolSegment`/`slugify`), but HOW MANY there are is
// server-controlled up to the 1,000-tool discovery cap — and the reason string is returned to the
// calling agent through `hub.register_mcp_connection` and folded into the receipt's outputHash.
const MCP_RISK_RAISE_REASON_NAME_LIMIT = 10;
const MCP_RISK_RAISE_RECEIPT_NAME_LIMIT = 50;

function boundedToolNameList(names: readonly string[], limit: number): string {
  if (names.length <= limit) return names.join(", ");
  return `${names.slice(0, limit).join(", ")} and ${names.length - limit} more`;
}

/**
 * Audit keys for a risk raise. An import PERSISTED the raise; a refresh only computed it, so the
 * two must never share a key — a durable receipt may not assert a catalog edit that did not
 * happen. The count is always the true total even when the name list is truncated.
 */
function mcpRiskRaiseReceiptMetadata(
  importTools: boolean,
  names: readonly string[] | undefined
): Record<string, unknown> {
  if (!names || names.length === 0) return {};
  const capped = names.slice(0, MCP_RISK_RAISE_RECEIPT_NAME_LIMIT);
  return importTools
    ? { riskRaised: capped, riskRaisedCount: names.length }
    : { riskRaisePending: capped, riskRaisePendingCount: names.length };
}

/**
 * Audit keys for operator risk pins. Unlike a raise, a pin is equally true on an import and on a
 * read-only refresh — it was persisted by an earlier, separately-receipted operator decision, so
 * reporting it claims no edit this sync made and needs no import/refresh split. Bounded exactly
 * like the raise keys: catalog names, first 50, with the true total alongside.
 */
function mcpRiskPinReceiptMetadata(
  pinnedNames: readonly string[],
  belowFloorNames: readonly string[]
): Record<string, unknown> {
  return {
    ...(pinnedNames.length > 0
      ? {
          riskPinned: pinnedNames.slice(0, MCP_RISK_RAISE_RECEIPT_NAME_LIMIT),
          riskPinnedCount: pinnedNames.length
        }
      : {}),
    ...(belowFloorNames.length > 0
      ? {
          riskPinBelowServerFloor: belowFloorNames.slice(0, MCP_RISK_RAISE_RECEIPT_NAME_LIMIT),
          riskPinBelowServerFloorCount: belowFloorNames.length
        }
      : {})
  };
}

function normalizeMcpDiscoveredTools(value: unknown): McpDiscoveredTool[] {
  if (!Array.isArray(value)) throw new Error("MCP tools/list response must contain a tools array.");
  if (value.length > 1_000) throw new Error("MCP tools/list returned more than the 1000-tool safety limit.");
  const seen = new Set<string>();
  const tools = value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`MCP tool at index ${index} must be an object.`);
    }
    const record = item as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name.trim() : "";
    if (!name) throw new Error(`MCP tool at index ${index} requires a non-empty name.`);
    if (seen.has(name)) throw new Error(`Duplicate MCP tool name ${name} in tools/list response.`);
    seen.add(name);
    const inputSchema = record.inputSchema === undefined
      ? {}
      : record.inputSchema && typeof record.inputSchema === "object" && !Array.isArray(record.inputSchema)
        ? record.inputSchema as Record<string, unknown>
        : undefined;
    if (!inputSchema) throw new Error(`MCP tool ${name} inputSchema must be an object.`);
    const description = typeof record.description === "string" ? record.description.trim() : undefined;
    const annotations = parseMcpToolAnnotations(record.annotations);
    // Strict parsing already guarantees the annotations are booleans, so this arm can never trip
    // the secret scanner today. It stays in the same assertion as the rest of the definition so
    // the discipline does not have to be re-derived if the parsed shape ever widens.
    assertNoRawSecrets({ description, inputSchema, annotations }, `MCP tool ${name} definition`);
    return annotations ? { name, description, inputSchema, annotations } : { name, description, inputSchema };
  });
  return tools.sort((left, right) => left.name.localeCompare(right.name));
}

const MCP_PASSTHROUGH_SCHEMA_CACHE_TTL_MS = 30_000;
const MCP_PASSTHROUGH_SCHEMA_CACHE_MAX_CONNECTIONS = 256;
const mcpPassthroughSchemaCache = new Map<string, { expiresAt: number; tools: McpDiscoveredTool[] }>();
const mcpPassthroughAdapterIds = new WeakMap<McpConnectionAdapter, number>();
let nextMcpPassthroughAdapterId = 1;

function mcpPassthroughAdapterId(adapter: McpConnectionAdapter): number {
  const existing = mcpPassthroughAdapterIds.get(adapter);
  if (existing) return existing;
  const id = nextMcpPassthroughAdapterId++;
  mcpPassthroughAdapterIds.set(adapter, id);
  return id;
}

function cacheMcpPassthroughSchemas(key: string, tools: McpDiscoveredTool[]): void {
  const now = Date.now();
  for (const [candidate, cached] of mcpPassthroughSchemaCache) {
    if (cached.expiresAt <= now) mcpPassthroughSchemaCache.delete(candidate);
  }
  while (mcpPassthroughSchemaCache.size >= MCP_PASSTHROUGH_SCHEMA_CACHE_MAX_CONNECTIONS) {
    const oldest = mcpPassthroughSchemaCache.keys().next().value as string | undefined;
    if (!oldest) break;
    mcpPassthroughSchemaCache.delete(oldest);
  }
  mcpPassthroughSchemaCache.set(key, {
    expiresAt: now + MCP_PASSTHROUGH_SCHEMA_CACHE_TTL_MS,
    tools
  });
}

export interface McpPassthroughToolResolution {
  connection: McpConnection;
  tool: ToolCatalogEntry;
  schemaHash: string;
  schemaVerified: boolean;
  curated: boolean;
}

class McpPassthroughToolNotFoundError extends Error {
  readonly code = "mcp_passthrough_tool_not_found";

  constructor(
    readonly providerToolName: string,
    readonly connectionId: string,
    readonly connectionName: string
  ) {
    super(`MCP tool "${providerToolName}" was not returned by connection ${connectionName}.`);
    this.name = "McpPassthroughToolNotFoundError";
  }
}

/**
 * Resolve one arbitrary provider tool into a catalog-entry-shaped, process-local policy resource.
 * The returned entry is never persisted. Imported rows contribute curation only; a live adapter
 * remains the authority for the current provider schema.
 */
export async function resolveMcpPassthroughToolOnStore(store: HubStore, input: {
  workspaceId: UUID;
  projectId?: UUID;
  connectionRef: string;
  providerToolName: string;
  adapter?: McpConnectionAdapter;
  timeoutMs?: number;
  resolveCredential?: (credentialRef: string) => Promise<string>;
}): Promise<McpPassthroughToolResolution> {
  const dataset = store.snapshot();
  const connectionRef = input.connectionRef.trim();
  const providerToolName = input.providerToolName.trim();
  const scopedConnections = dataset.mcpConnections.filter((candidate) => mcpConnectionInScope(candidate, input));
  const idMatch = scopedConnections.find((candidate) => candidate.id === connectionRef);
  const nameMatches = scopedConnections.filter((candidate) => candidate.name === connectionRef);
  if (!idMatch && nameMatches.length > 1) {
    throw new Error(`MCP connection name "${connectionRef}" is ambiguous in this scope; use its connection id.`);
  }
  const connection = idMatch ?? nameMatches[0];
  if (!connection) {
    throw new Error(`MCP connection "${connectionRef}" was not found in this scope. List registered MCP connections and pass an id or unique name.`);
  }
  if (!connection.enabled) throw new Error(`MCP connection ${connection.id} (${connection.name}) is disabled.`);
  // A connection with no endpoint descriptor can never be opened by ANY transport (stdio needs the
  // JSON command descriptor, http/sse need the URL). Without this the row still looked invocable:
  // the router burned an adapter round trip and returned a generic `mcp_schema_discovery_failed`
  // whose reason blamed schema verification instead of the half-registered connection row.
  if (!mcpConnectionIsOpenable(connection)) {
    throw new Error(
      `MCP connection ${connection.id} (${connection.name}) has no endpoint descriptor, so its ${connection.transport} transport cannot be opened. ` +
      `Re-register the connection with an endpoint before invoking ${providerToolName} through the hub.`
    );
  }

  const imported = dataset.tools
    .filter((candidate) =>
      candidate.provider === "mcp" &&
      candidate.connectionId === connection.id &&
      (candidate.providerToolSlug ?? candidate.name) === providerToolName &&
      candidate.metadata?.importedVia === "hub_mcp_tools" &&
      candidate.status !== "disabled" &&
      toolVisibleToMcpConnection(candidate, connection)
    )
    .sort((left, right) => Number(right.projectId === input.projectId) - Number(left.projectId === input.projectId))[0];

  let discovered: McpDiscoveredTool | undefined;
  let schemaVerified = false;
  if (input.adapter) {
    const timeoutMs = normalizeMcpTimeoutMs(input.timeoutMs, 30_000);
    const cacheKey = `${input.workspaceId}:${connection.id}:${mcpPassthroughAdapterId(input.adapter)}`;
    const cached = mcpPassthroughSchemaCache.get(cacheKey);
    let tools: McpDiscoveredTool[];
    if (cached && cached.expiresAt > Date.now()) {
      tools = cached.tools;
    } else {
      const resolvedSecrets: string[] = [];
      const resolveCredential = async (credentialRef: string) => {
        const value = await resolveMcpCredentialRef({
          store,
          connection,
          credentialRef,
          resolveCredential: input.resolveCredential
        });
        if (value.length > 0) resolvedSecrets.push(value);
        return value;
      };
      try {
        const result = await mcpTimeout(input.adapter.listTools({ connection, resolveCredential, timeoutMs }), timeoutMs);
        tools = normalizeMcpDiscoveredTools(result.tools);
      } catch (error) {
        let reason = mcpDiscoveryFailureReason(() => error instanceof Error ? error.message : String(error));
        for (const secret of resolvedSecrets) {
          if (secret.length > 0) reason = reason.split(secret).join("[REDACTED]");
        }
        throw new Error(`Unable to verify MCP schema for ${connection.name}/${providerToolName}: ${reason}`, { cause: error });
      }
      cacheMcpPassthroughSchemas(cacheKey, tools);
    }
    discovered = tools.find((candidate) => candidate.name === providerToolName);
    if (!discovered) {
      throw new McpPassthroughToolNotFoundError(providerToolName, connection.id, connection.name);
    }
    // Some MCP providers advertise the tool identity but omit inputSchema (normalized to `{}`).
    // That is useful discovery evidence, but it is not a verified no-argument contract. Keep the
    // schema unverified so the provider remains the input authority instead of rejecting every
    // authored field locally as "unadvertised".
    schemaVerified = Object.keys(discovered.inputSchema ?? {}).length > 0;
  }

  const inputSchema = discovered?.inputSchema ?? imported?.inputSchema ?? {};
  const namespace = connection.name;
  const segment = mcpToolSegment(providerToolName);
  if (!segment) throw new Error(`MCP tool ${providerToolName} has no usable policy-resource name.`);
  const riskPin = readMcpToolRiskPin(imported);
  const riskLevel = riskPin
    ? riskPin.riskLevel
    : higherRisk(
        imported?.riskLevel ?? "external",
        mcpAnnotationRiskFloor(discovered?.annotations)
      );
  const requiresApproval = riskPin
    ? riskPin.riskLevel !== "read"
    : riskLevel !== "read"
      ? true
      : (imported?.requiresApproval ?? true);
  const tool: ToolCatalogEntry = {
    id: sha256(`mcp-passthrough:${input.workspaceId}:${connection.id}:${providerToolName}`),
    workspaceId: connection.workspaceId,
    ...scoped(connection.projectId),
    connectionId: connection.id,
    provider: "mcp",
    providerToolSlug: providerToolName,
    name: imported?.name ?? `${namespace}.${segment}`,
    namespace,
    description: discovered?.description ?? imported?.description ?? `MCP passthrough tool ${providerToolName}.`,
    riskLevel,
    requiresApproval,
    inputSchema,
    executorBackend: "local-mcp",
    allowedSurfaces: imported?.allowedSurfaces,
    status: "active",
    metadata: {
      ...(imported?.metadata ?? {}),
      passthrough: true,
      connectionId: connection.id,
      providerToolName,
      schemaVerified,
      ...(!schemaVerified && discovered ? { providerSchemaValidation: "deferred-to-provider" } : {})
    }
  };
  return {
    connection,
    tool,
    schemaHash: sha256(inputSchema),
    schemaVerified,
    curated: Boolean(imported)
  };
}

function mcpToolMetadata(
  connection: McpConnection,
  tool: McpDiscoveredTool,
  riskPin?: McpToolRiskPin
): Record<string, unknown> {
  return {
    mcp: {
      connectionId: connection.id,
      toolName: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema ?? {},
      // Omitted entirely when the server declared no usable hint, so a tool imported before this
      // field existed hashes exactly as it did and does not surface as drift on the next sync.
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
      // This function REBUILDS the whole `mcp` sub-object, so anything the caller does not thread
      // through here is dropped on the next sync. The pin is operator state that must outlive every
      // re-sync, so it is carried explicitly rather than left to a metadata spread that never
      // reaches inside `mcp`.
      ...(riskPin ? { riskPin } : {})
    },
    importedVia: "hub_mcp_tools"
  };
}

function mcpCatalogTool(input: {
  dataset: HubDataset;
  connection: McpConnection;
  discovered: McpDiscoveredTool;
  existing?: ToolCatalogEntry;
  riskLevel: RiskLevel;
}): ToolCatalogEntry {
  const namespace = input.existing?.namespace ?? mcpNamespace(input.connection, input.dataset);
  const segment = mcpToolSegment(input.discovered.name);
  if (!segment) throw new Error(`MCP tool ${input.discovered.name} has no usable catalog name.`);
  // An operator pin outranks the server in BOTH directions, so the raise-only floor is not applied
  // while one is in force. Without a pin: raise-only — the base is the import path's requested risk
  // on first import and the tool's own persisted risk on re-sync, so a later sync can never walk a
  // tool's risk back down, but an explicit server hint can still push it up.
  const riskPin = readMcpToolRiskPin(input.existing);
  const riskLevel = riskPin
    ? riskPin.riskLevel
    : higherRisk(
        input.existing?.riskLevel ?? input.riskLevel,
        mcpAnnotationRiskFloor(input.discovered.annotations)
      );
  return {
    id: input.existing?.id ?? randomUUID(),
    workspaceId: input.connection.workspaceId,
    ...scoped(input.connection.projectId),
    connectionId: input.connection.id,
    provider: "mcp",
    providerToolSlug: input.discovered.name,
    name: input.existing?.name ?? `${namespace}.${segment}`,
    namespace,
    description: input.discovered.description ?? `MCP tool ${input.discovered.name}.`,
    riskLevel,
    requiresApproval: riskLevel !== "read",
    inputSchema: input.discovered.inputSchema ?? {},
    executorBackend: "local-mcp",
    status: "active",
    metadata: {
      ...(input.existing?.metadata ?? {}),
      ...mcpToolMetadata(input.connection, input.discovered, riskPin)
    }
  };
}

function toolVisibleToMcpConnection(tool: ToolCatalogEntry, connection: McpConnection): boolean {
  if (tool.workspaceId !== connection.workspaceId) return false;
  if (!connection.projectId) return tool.scope === "global" && !tool.projectId;
  return tool.scope === "global" || tool.projectId === connection.projectId;
}

function disambiguatedMcpCatalogName(
  baseName: string,
  connectionId: string,
  providerToolSlug: string,
  occupied: ReadonlySet<string>
): string {
  const digest = sha256(`mcp-catalog-name:${connectionId}:${providerToolSlug}`);
  for (let length = 8; length <= digest.length; length += 4) {
    const candidate = `${baseName}_${digest.slice(0, length)}`;
    if (!occupied.has(candidate)) return candidate;
  }
  let counter = 2;
  while (occupied.has(`${baseName}_${digest}_${counter}`)) counter += 1;
  return `${baseName}_${digest}_${counter}`;
}

/** Resolve every public name for the discovery batch before the first catalog mutation. */
function disambiguateMcpCatalogTools(input: {
  dataset: HubDataset;
  connection: McpConnection;
  nextTools: ToolCatalogEntry[];
  existingByProviderName: ReadonlyMap<string, ToolCatalogEntry>;
}): ToolCatalogEntry[] {
  const matchedExistingIds = new Set(
    input.nextTools
      .filter((tool) => input.existingByProviderName.get(tool.providerToolSlug ?? tool.name)?.id === tool.id)
      .map((tool) => tool.id)
  );
  const occupied = new Set(
    input.dataset.tools
      .filter((tool) => toolVisibleToMcpConnection(tool, input.connection) && !matchedExistingIds.has(tool.id))
      .map((tool) => tool.name)
  );
  const desiredCounts = new Map<string, number>();
  for (const tool of input.nextTools) desiredCounts.set(tool.name, (desiredCounts.get(tool.name) ?? 0) + 1);

  const allocated = new Set<string>();
  const namesById = new Map<string, string>();
  const ordered = [...input.nextTools].sort((left, right) => {
    const leftKey = left.providerToolSlug ?? left.name;
    const rightKey = right.providerToolSlug ?? right.name;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  for (const tool of ordered) {
    const providerName = tool.providerToolSlug ?? tool.name;
    const existing = input.existingByProviderName.get(providerName);
    const normalizedBatchCollision = (desiredCounts.get(tool.name) ?? 0) > 1;
    const canKeepName =
      !occupied.has(tool.name) &&
      !allocated.has(tool.name) &&
      (!normalizedBatchCollision || existing?.name === tool.name);
    const name = canKeepName
      ? tool.name
      : disambiguatedMcpCatalogName(
          tool.name,
          input.connection.id,
          providerName,
          new Set([...occupied, ...allocated])
        );
    allocated.add(name);
    namesById.set(tool.id, name);
  }
  return input.nextTools.map((tool) => ({ ...tool, name: namesById.get(tool.id) ?? tool.name }));
}

/** Normalized pin fingerprint, so adding, re-pointing or removing a pin is catalog drift. */
function mcpRiskPinFingerprint(tool: ToolCatalogEntry): string {
  return sha256(readMcpToolRiskPin(tool) ?? null);
}

function mcpToolChanged(existing: ToolCatalogEntry, next: ToolCatalogEntry): boolean {
  return mcpRiskPinFingerprint(existing) !== mcpRiskPinFingerprint(next) ||
    existing.name !== next.name ||
    existing.namespace !== next.namespace ||
    existing.description !== next.description ||
    existing.status !== "active" ||
    existing.executorBackend !== "local-mcp" ||
    existing.riskLevel !== next.riskLevel ||
    existing.requiresApproval !== next.requiresApproval ||
    sha256(existing.inputSchema) !== sha256(next.inputSchema) ||
    sha256(existing.metadata?.mcp ?? {}) !== sha256(next.metadata?.mcp ?? {});
}

function mcpToolSyncReceipt(input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  connectionId: UUID;
  importTools: boolean;
  status: "executed" | "failed" | "blocked";
  reason: string;
  drift?: McpToolDrift;
  /**
   * Catalog names of the raised tools. `drift.riskRaised` holds PROVIDER tool names (matching
   * every other drift array), which are raw server strings with no length bound; the catalog name
   * is the hub-minted, sanitised identifier an operator can actually act on.
   */
  riskRaisedNames?: readonly string[];
  /** Catalog names of every pinned tool in this sync, and of the pins the server floor exceeds. */
  riskPinnedNames?: readonly string[];
  riskPinBelowServerFloorNames?: readonly string[];
}): ToolCallReceipt {
  return createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: "hub_mcp_tools",
    riskLevel: input.importTools ? "write" : "read",
    status: input.status,
    input: {
      connectionId: input.connectionId,
      importTools: input.importTools
    },
    outputHash: sha256({ reason: input.reason, drift: input.drift }),
    metadata: {
      connectionId: input.connectionId,
      importTools: input.importTools,
      stage: "mcp-tool-discovery",
      // Only present when a server's own annotations forced a catalog risk up, so the audit trail
      // of every other sync is byte-identical to what it was before annotations were read at all.
      ...mcpRiskRaiseReceiptMetadata(input.importTools, input.riskRaisedNames),
      // Only present when at least one tool in this sync carries an operator pin, so the audit
      // trail of every unpinned catalog is byte-identical to what it was before pins existed.
      ...mcpRiskPinReceiptMetadata(input.riskPinnedNames ?? [], input.riskPinBelowServerFloorNames ?? [])
    }
  });
}

function emptyMcpDrift(): McpToolDrift {
  return {
    discoveredCount: 0,
    catalogCount: 0,
    new: [],
    removed: [],
    changed: [],
    unchanged: [],
    riskRaised: [],
    riskPinned: [],
    riskPinBelowServerFloor: []
  };
}

/** Diagnostics must not replace the adapter failure or prevent its audit receipt. */
function mcpDiscoveryFailureReason(readMessage: () => unknown): string {
  try {
    const message: unknown = readMessage();
    return typeof message === "string" ? message : "[unprintable error]";
  } catch {
    return "[unprintable error]";
  }
}

function normalizeMcpTimeoutMs(value: number | undefined, maxMs = 2_147_483_647): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return Math.min(30_000, maxMs);
  }
  return Math.max(1, Math.min(Math.trunc(value), maxMs));
}

function mcpTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  const safeTimeoutMs = normalizeMcpTimeoutMs(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`MCP operation timed out after ${safeTimeoutMs}ms.`)), safeTimeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Discover, diff, and optionally reconcile one registered MCP connection into the governed tool
 * catalog. Upsert identity is the stable (connectionId, provider tool name) pair.
 */
export async function syncMcpConnectionToolsOnStore(store: HubStore, input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  connectionId: UUID;
  adapter: McpConnectionAdapter;
  importTools: boolean;
  riskLevel?: RiskLevel;
  timeoutMs?: number;
  resolveCredential?: (credentialRef: string) => Promise<string>;
}): Promise<McpToolSyncResult> {
  const dataset = store.snapshot();
  const connection = dataset.mcpConnections.find((candidate) =>
    candidate.id === input.connectionId && mcpConnectionInScope(candidate, input)
  );
  if (!connection) throw new Error(`MCP connection ${input.connectionId} not found in this scope.`);
  const actorAccess = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  if (!actorAccess.role || (input.importTools && !actorAccess.permissions.includes("admin"))) {
    const reason = input.importTools
      ? "Importing MCP tools requires an admin-capable agent identity."
      : "Listing MCP tools requires an active workspace role.";
    const receipt = store.appendReceipt(mcpToolSyncReceipt({
      ...input,
      status: "blocked",
      reason
    }));
    return {
      decision: "blocked",
      reason,
      connection,
      discoveredTools: [],
      drift: emptyMcpDrift(),
      imported: false,
      upsertedTools: [],
      disabledTools: [],
      receipt
    };
  }
  if (!connection.enabled) {
    const reason = `MCP connection ${connection.id} is disabled.`;
    const receipt = store.appendReceipt(mcpToolSyncReceipt({ ...input, status: "blocked", reason }));
    return {
      decision: "blocked",
      reason,
      connection,
      discoveredTools: [],
      drift: emptyMcpDrift(),
      imported: false,
      upsertedTools: [],
      disabledTools: [],
      receipt
    };
  }

  const timeoutMs = normalizeMcpTimeoutMs(input.timeoutMs);
  const resolvedSecrets: string[] = [];
  const resolveCredential = async (credentialRef: string) => {
    const value = await resolveMcpCredentialRef({
      store,
      connection,
      credentialRef,
      resolveCredential: input.resolveCredential
    });
    if (value.length > 0) resolvedSecrets.push(value);
    return value;
  };
  let discoveredTools: McpDiscoveredTool[];
  try {
    const result = await mcpTimeout(input.adapter.listTools({ connection, resolveCredential, timeoutMs }), timeoutMs);
    discoveredTools = normalizeMcpDiscoveredTools(result.tools);
  } catch (error) {
    let reason = mcpDiscoveryFailureReason(() => error instanceof Error ? error.message : String(error));
    for (const secret of resolvedSecrets) {
      if (secret.length > 0) reason = reason.split(secret).join("[REDACTED]");
    }
    const receipt = store.appendReceipt(mcpToolSyncReceipt({ ...input, status: "failed", reason }));
    return {
      decision: "failed",
      reason,
      connection,
      discoveredTools: [],
      drift: emptyMcpDrift(),
      imported: false,
      upsertedTools: [],
      disabledTools: [],
      receipt
    };
  }

  const existingTools = dataset.tools
    .filter((tool) => tool.provider === "mcp" && tool.connectionId === connection.id)
    .sort((left, right) => (left.providerToolSlug ?? left.name).localeCompare(right.providerToolSlug ?? right.name));
  const existingByProviderName = new Map(existingTools.map((tool) => [tool.providerToolSlug ?? tool.name, tool]));
  const discoveredByName = new Map(discoveredTools.map((tool) => [tool.name, tool]));
  const provisionalNextTools = discoveredTools.map((discovered) => mcpCatalogTool({
    dataset,
    connection,
    discovered,
    existing: existingByProviderName.get(discovered.name),
    riskLevel: input.riskLevel ?? "write"
  }));
  const nextTools = disambiguateMcpCatalogTools({
    dataset,
    connection,
    nextTools: provisionalNextTools,
    existingByProviderName
  });
  const nextByProviderName = new Map(nextTools.map((tool) => [tool.providerToolSlug ?? tool.name, tool]));
  // Computed once so the drift array (provider names, consistent with every other drift field) and
  // the operator-facing rendering (catalog names) describe exactly the same set of tools.
  const riskRaisedTools = nextTools.filter((tool) => {
    const existing = existingByProviderName.get(tool.providerToolSlug ?? tool.name);
    return Boolean(existing && riskRank(tool.riskLevel) > riskRank(existing.riskLevel));
  });
  const riskRaisedNames = riskRaisedTools.map((tool) => tool.name);
  // Pins are reported from the tools this sync computed, so a pin shows up on every sync for as
  // long as it is in force — not only on the one that introduced it.
  const riskPinnedTools = nextTools.filter((tool) => Boolean(readMcpToolRiskPin(tool)));
  const riskPinBelowFloorTools = riskPinnedTools.filter((tool) => {
    const pin = readMcpToolRiskPin(tool);
    const floor = mcpAnnotationRiskFloor(discoveredByName.get(tool.providerToolSlug ?? tool.name)?.annotations);
    return Boolean(pin && floor && riskRank(floor) > riskRank(pin.riskLevel));
  });
  const riskPinnedNames = riskPinnedTools.map((tool) => tool.name);
  const riskPinBelowServerFloorNames = riskPinBelowFloorTools.map((tool) => tool.name);
  const drift: McpToolDrift = {
    discoveredCount: discoveredTools.length,
    catalogCount: existingTools.length,
    new: discoveredTools.filter((tool) => !existingByProviderName.has(tool.name)).map((tool) => tool.name),
    removed: existingTools.filter((tool) => !discoveredByName.has(tool.providerToolSlug ?? tool.name)).map((tool) => tool.providerToolSlug ?? tool.name),
    changed: nextTools
      .filter((tool) => {
        const existing = existingByProviderName.get(tool.providerToolSlug ?? tool.name);
        return Boolean(existing && mcpToolChanged(existing, tool));
      })
      .map((tool) => tool.providerToolSlug ?? tool.name),
    unchanged: nextTools
      .filter((tool) => {
        const existing = existingByProviderName.get(tool.providerToolSlug ?? tool.name);
        return Boolean(existing && !mcpToolChanged(existing, tool));
      })
      .map((tool) => tool.providerToolSlug ?? tool.name),
    riskRaised: riskRaisedTools.map((tool) => tool.providerToolSlug ?? tool.name),
    riskPinned: riskPinnedTools.map((tool) => tool.providerToolSlug ?? tool.name),
    riskPinBelowServerFloor: riskPinBelowFloorTools.map((tool) => tool.providerToolSlug ?? tool.name)
  };
  const upsertedTools: ToolCatalogEntry[] = [];
  const disabledTools: ToolCatalogEntry[] = [];
  if (input.importTools) {
    for (const providerName of [...drift.new, ...drift.changed]) {
      const next = nextByProviderName.get(providerName);
      if (next) upsertedTools.push(store.appendTool(next));
    }
    for (const providerName of drift.removed) {
      const existing = existingByProviderName.get(providerName);
      if (!existing || existing.status === "disabled") continue;
      disabledTools.push(store.appendTool({
        ...existing,
        status: "disabled",
        metadata: {
          ...(existing.metadata ?? {}),
          mcp: {
            ...((existing.metadata?.mcp && typeof existing.metadata.mcp === "object" && !Array.isArray(existing.metadata.mcp))
              ? existing.metadata.mcp as Record<string, unknown>
              : {}),
            removedFromDiscovery: true
          }
        }
      }));
    }
  }
  // A risk raise is the one catalog edit the server itself can force, so it is called out in the
  // operator-visible reason rather than left to be inferred from the drift arrays. A refresh
  // persisted nothing, so it must say "would raise" — past tense there would be a false claim.
  const raisedCount = riskRaisedNames.length;
  const raisedPlural = raisedCount === 1 ? "" : "s";
  const raisedList = boundedToolNameList(riskRaisedNames, MCP_RISK_RAISE_REASON_NAME_LIMIT);
  const riskRaisedNote = raisedCount === 0
    ? ""
    : input.importTools
      ? ` Server annotations raised risk on ${raisedCount} tool${raisedPlural}: ${raisedList}.`
      : ` Server annotations would raise risk on ${raisedCount} tool${raisedPlural}: ${raisedList}; pass --import to apply.`;
  // An operator pin that sits BELOW what the server now claims is a standing disagreement between
  // a human decision and an untrusted server. It is not drift the sync can resolve, so it is said
  // out loud on every sync rather than left to be inferred from the pin array.
  const belowFloorCount = riskPinBelowServerFloorNames.length;
  const riskPinNote = belowFloorCount === 0
    ? ""
    : ` Operator risk pins hold below the server's annotations on ${belowFloorCount} tool${belowFloorCount === 1 ? "" : "s"}: ` +
      `${boundedToolNameList(riskPinBelowServerFloorNames, MCP_RISK_RAISE_REASON_NAME_LIMIT)}.`;
  const reason = input.importTools
    ? `Discovered ${discoveredTools.length} MCP tools and reconciled ${upsertedTools.length + disabledTools.length} catalog entries.${riskRaisedNote}${riskPinNote}`
    : `Discovered ${discoveredTools.length} MCP tools; pass --import to reconcile catalog drift.${riskRaisedNote}${riskPinNote}`;
  const receipt = store.appendReceipt(mcpToolSyncReceipt({
    ...input,
    status: "executed",
    reason,
    drift,
    riskRaisedNames,
    riskPinnedNames,
    riskPinBelowServerFloorNames
  }));
  return {
    decision: "executed",
    reason,
    connection,
    discoveredTools,
    drift,
    imported: input.importTools,
    upsertedTools,
    disabledTools,
    receipt
  };
}
