import { authenticateMcpRequest } from "../auth.js";
import { ensureDomainModule } from "../domain-modules.js";
import { HUB_TOOL_DOMAIN_MAP, HUB_TOOL_DOMAINS, type HubToolDomain } from "../tool-domains.js";
import { requestedToolDomainMismatch, type ToolHandlerContext } from "../tool-loader.js";
import { toolEffectFor } from "../tool-effects.js";
import { boundedToolChanges, pageToolContracts, staleToolSchema, toolContract, toolSchemaRevision } from "../tool-contract.js";
import {
  deriveExecutorBackendStatuses,
  isModeName,
  listExtensionReadiness,
  listModes,
  listResolvedToolsForContext,
  MODE_NAMES,
  nearMissToolNames,
  planToolRoute,
  rankToolCandidates,
  redactAgentVisibleJsonSchema,
  resolveActiveMode,
  type AgentSurface,
  type ToolCatalogEntry,
  type ToolSearchCandidate,
  type ToolSearchHit
} from "@serai/core";
import { z } from "zod";
import {
  agentSurfaceSchema,
  advertiseFullCatalog,
  authInputSchema,
  canonicalToolName,
  currentProxyToolContract,
  deprecatedToolAliasFor,
  getPublishedToolDefinition,
  getToolDefinitionForDiscovery,
  governedInvocationInputSchema,
  governedInvocationWithoutRunInputSchema,
  invokeGovernedMcpTool,
  jsonResponse,
  notifyToolListChangedForLoadBatch,
  resolveStdioHostCommandAdapter,
  registerTool,
  toolLoader,
  visibleCatalogToolsByName,
  structuredDiscoveryError
} from "../server-context.js";

/**
 * G162: the advertised domain list is DERIVED from HUB_TOOL_DOMAINS, never hand-written.
 * The old hardcoded sentence named 20 domains and silently omitted the rest (scratchpad,
 * worklog, coach, templates, operations, admin, health, lifecycle, elevation, proxies), so
 * those were discoverable only by making a failing call and reading the unknown_domain hint.
 * Deriving it means the advertised set cannot drift from the registry again.
 */
export const HUB_LOAD_TOOLS_DESCRIPTION =
  "Activate a domain; return compact descriptors (20 per page). Follow nextCursor. " +
  "Use each invokeWith route through hub_call in fixed-registry clients. " +
  "loaded/removed summarize changes; counts report totals. " +
  "Use detail=full for exact schemas; toolNames selects up to 20. " +
  `Domains (${[...HUB_TOOL_DOMAINS].join(", ")}).`;

function governedToolsIdentity(input: {
  workspaceId?: string;
  actorId?: string;
  hubToken?: string;
}): { workspaceId: string; actorId: string } {
  const auth = authenticateMcpRequest(input);
  if (!auth.actorId) throw new Error("actorId is required for governed tool mutations.");
  return { workspaceId: auth.workspaceId, actorId: auth.actorId };
}

/**
 * L5: exact/prefix catalog filters for hub_list_tools.
 *
 * Before this, the only narrowing knobs were `limit`/`cursor`, so an agent that already knew the
 * provider or name prefix ("everything under composio", "tools starting with github.") had to page
 * the whole catalog and filter client-side. `hub_find_tools` covers ranked fuzzy search; this covers
 * the exact case it is the wrong shape for.
 */
export interface ToolCatalogListFilter {
  provider?: string;
  namespace?: string;
  namePrefix?: string;
  nameContains?: string;
}

type ToolCatalogFilterFacet = { name: string; provider: string; namespace?: string };

function normalizedFilterTerm(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** The filters that actually narrowed the list, normalized, for echoing back to the caller. */
export function appliedToolCatalogFilter(filter: ToolCatalogListFilter): ToolCatalogListFilter | undefined {
  const applied: ToolCatalogListFilter = {};
  const provider = normalizedFilterTerm(filter.provider);
  const namespace = normalizedFilterTerm(filter.namespace);
  const namePrefix = normalizedFilterTerm(filter.namePrefix);
  const nameContains = normalizedFilterTerm(filter.nameContains);
  if (provider) applied.provider = provider;
  if (namespace) applied.namespace = namespace;
  if (namePrefix) applied.namePrefix = namePrefix;
  if (nameContains) applied.nameContains = nameContains;
  return Object.keys(applied).length > 0 ? applied : undefined;
}

/** AND-composed, case-insensitive catalog narrowing. Applied BEFORE pagination. */
export function filterToolCatalogEntries<T>(
  entries: readonly T[],
  filter: ToolCatalogListFilter,
  select: (entry: T) => ToolCatalogFilterFacet
): T[] {
  const applied = appliedToolCatalogFilter(filter);
  if (!applied) return [...entries];
  return entries.filter((entry) => {
    const facet = select(entry);
    const name = facet.name.toLowerCase();
    if (applied.provider && String(facet.provider).toLowerCase() !== applied.provider) return false;
    if (applied.namespace && String(facet.namespace ?? "").toLowerCase() !== applied.namespace) return false;
    if (applied.namePrefix && !name.startsWith(applied.namePrefix)) return false;
    if (applied.nameContains && !name.includes(applied.nameContains)) return false;
    return true;
  });
}

function toolInputFields(schema: unknown): string[] {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return [];
  const record = schema as Record<string, unknown>;
  const properties = record.properties;
  if (properties && typeof properties === "object" && !Array.isArray(properties)) {
    return Object.keys(properties);
  }
  const schemaKeywords = new Set(["$schema", "$id", "type", "title", "description", "required", "additionalProperties"]);
  return Object.keys(record).filter((field) => !schemaKeywords.has(field));
}

type DiscoveryHit = ToolSearchHit & {
  match: "exact" | "lexical";
  descriptionTruncated?: true;
  activation?: "on-call";
  identity?: string;
  schemaRevision?: string;
  exposure?: Record<string, unknown>;
  invokeWith?: {
    tool: "hub_call" | "hub_invoke_tool";
    arguments: Record<string, unknown>;
  };
  inputSchema?: Record<string, unknown>;
};

function catalogSchemaContract(tool: ToolCatalogEntry) {
  const inputSchema = redactAgentVisibleJsonSchema(tool.inputSchema) as Record<string, unknown>;
  return { inputSchema, ...toolContract(`catalog:${tool.id}`, inputSchema) };
}

type CurrentProxy = NonNullable<ReturnType<typeof currentProxyToolContract>>;

function proxyDiscoveryState(
  name: string,
  context: ToolHandlerContext,
  visibleBySurface: Map<string, ReadonlyMap<string, ToolCatalogEntry>>
) {
  const entry = toolLoader.getEntry(name);
  const contract = entry?.options.proxyContract;
  if (!contract) return undefined;
  const surface = (entry.options.proxySurface ?? "mcp") as AgentSurface;
  const scope = {
    workspaceId: context.scopedInput.workspaceId as string,
    projectId: context.scopedInput.projectId as string | undefined,
    actorId: context.scopedInput.actorId as string,
    surface
  };
  let visible = visibleBySurface.get(surface);
  if (!visible) {
    visible = visibleCatalogToolsByName(listResolvedToolsForContext(context.dataset, scope));
    visibleBySurface.set(surface, visible);
  }
  return currentProxyToolContract(name, contract, scope, context.dataset, visible);
}

function discoveryHasAuthenticatedScope(context: { scopedInput: Record<string, unknown> }): boolean {
  const workspaceId = context.scopedInput.workspaceId;
  const actorId = context.scopedInput.actorId;
  if (typeof workspaceId !== "string" || typeof actorId !== "string") return false;
  try {
    const auth = authenticateMcpRequest(context.scopedInput);
    return auth.workspaceId === workspaceId && auth.actorId === actorId;
  } catch {
    return false;
  }
}

function unboundDiscoveryEnvelope(context: { scopedInput: Record<string, unknown> }): {
  unbound: true;
  reason: string;
  guidance: string;
} | undefined {
  if (context.scopedInput.unbound !== true) return undefined;
  return {
    unbound: true,
    reason: String(context.scopedInput.reason),
    guidance: String(context.scopedInput.guidance)
  };
}

async function ensureStaticToolInventoryRegistered(): Promise<void> {
  for (const domain of HUB_TOOL_DOMAINS) {
    if (domain === "proxies") continue;
    await ensureDomainModule(domain as HubToolDomain);
  }
}

function discoveryEffectFor(name: string): "read" | "mutate" {
  return name === "hub_find_tools" || name === "hub_get_tool_schema"
    ? "read"
    : toolEffectFor(name);
}

function hubToolCandidates(): ToolSearchCandidate[] {
  return Object.entries(HUB_TOOL_DOMAIN_MAP).flatMap(([name, domain]) => {
    const entry = toolLoader.getEntry(name);
    if (!entry) return [];
    return [{
      name,
      kind: "hub" as const,
      description: entry?.description,
      domain,
      effect: discoveryEffectFor(name)
    }];
  });
}

function catalogToolCandidates(tools: readonly ToolCatalogEntry[]): ToolSearchCandidate[] {
  return tools.map((tool) => ({
    name: tool.name,
    kind: "catalog" as const,
    description: tool.description,
    namespace: tool.namespace,
    provider: tool.provider,
    riskLevel: tool.riskLevel,
    requiresApproval: tool.requiresApproval
  }));
}

const DISCOVERY_DESCRIPTION_MAX_CHARS = 240;

/**
 * A silent mid-word cut is the same defect this tool exists to remove: the reader cannot tell a
 * short description from a truncated one. Mark it in the text AND in a field, so a machine reader
 * does not have to sniff for the ellipsis. `hub_get_tool_schema` returns the untruncated record.
 */
function discoveryDescription(description: string | undefined): { description?: string; descriptionTruncated?: true } {
  if (description === undefined) return {};
  if (description.length <= DISCOVERY_DESCRIPTION_MAX_CHARS) return { description };
  return {
    description: `${description.slice(0, DISCOVERY_DESCRIPTION_MAX_CHARS)}…`,
    descriptionTruncated: true
  };
}

function decorateDiscoveryHit(
  hit: ToolSearchHit,
  options: { query: string; includeSchema: boolean; catalogByName: ReadonlyMap<string, ToolCatalogEntry>; proxies: ReadonlyMap<string, CurrentProxy> }
): DiscoveryHit {
  if (hit.kind === "catalog") {
    const catalogTool = options.catalogByName.get(hit.name);
    const schema = catalogTool ? catalogSchemaContract(catalogTool) : undefined;
    return {
      ...hit,
      ...discoveryDescription(hit.description),
      match: hit.name === options.query ? "exact" : "lexical",
      ...(schema ? { identity: schema.identity, schemaRevision: schema.schemaRevision } : {}),
      exposure: { transport: "stdio", advertised: false, callableVia: "hub_invoke_tool", permissionCheck: "not_evaluated" },
      invokeWith: {
        tool: "hub_invoke_tool",
        arguments: { toolName: hit.name, toolInput: {} }
      },
      ...(options.includeSchema && schema ? { inputSchema: schema.inputSchema } : {})
    };
  }

  const published = getToolDefinitionForDiscovery(hit.name);
  const contract = published?._meta.serai;
  const proxy = options.proxies.get(hit.name);
  if (proxy) {
    const current = catalogSchemaContract(proxy.tool);
    return {
      ...hit,
      ...discoveryDescription(hit.description),
      match: hit.name === options.query ? "exact" : "lexical",
      identity: current.identity,
      schemaRevision: current.schemaRevision,
      exposure: { transport: "stdio", advertised: true, callableVia: proxy.current ? "hub_call" : "reload_required", permissionCheck: "not_evaluated" },
      ...(proxy.current && contract
        ? { invokeWith: { tool: "hub_call" as const, arguments: { tool: hit.name, input: {}, expectedSchemaRevision: contract.schemaRevision } } }
        : {}),
      ...(options.includeSchema ? { inputSchema: current.inputSchema } : {})
    };
  }
  return {
    ...hit,
    ...discoveryDescription(hit.description),
    match: hit.name === options.query ? "exact" : "lexical",
    ...contract,
    exposure: { transport: "stdio", advertised: toolLoader.isLoaded(hit.name), callableVia: "hub_call", permissionCheck: "not_evaluated" },
    ...(!toolLoader.isLoaded(hit.name) ? { activation: "on-call" as const } : {}),
    invokeWith: {
      tool: "hub_call",
      arguments: { tool: hit.name, input: {}, ...(contract ? { expectedSchemaRevision: contract.schemaRevision } : {}) }
    },
    ...(options.includeSchema && published
      ? { inputSchema: published.inputSchema }
      : {})
  };
}

/** tools domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerToolsTools(): void {


registerTool(
  "hub_find_tools",
  "Find hub and governed catalog tools with deterministic lexical ranking. Hub inventory discovery is process-local; catalog discovery requires authenticated scope.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    ...authInputSchema,
    query: z.string().min(1).max(200),
    limit: z.number().int().min(1).max(50).default(10),
    scope: z.enum(["hub", "catalog", "all"]).default("all"),
    includeSchema: z.boolean().default(false)
  },
  async (input, handlerContext) => {
    const unbound = unboundDiscoveryEnvelope(handlerContext);
    const wantsHub = Boolean(unbound) || input.scope === "hub" || input.scope === "all";
    const wantsCatalog = !unbound && (input.scope === "catalog" || input.scope === "all");
    if (wantsHub) await ensureStaticToolInventoryRegistered();
    const authenticated = discoveryHasAuthenticatedScope(handlerContext);
    const catalogTools = wantsCatalog && authenticated
      ? listResolvedToolsForContext(handlerContext.dataset, {
          workspaceId: handlerContext.scopedInput.workspaceId as string,
          projectId: typeof handlerContext.scopedInput.projectId === "string"
            ? handlerContext.scopedInput.projectId
            : undefined,
          actorId: handlerContext.scopedInput.actorId as string,
          surface: "mcp"
        })
      : [];
    const candidates = [
      ...(wantsHub ? hubToolCandidates() : []),
      ...catalogToolCandidates(catalogTools)
    ];
    const catalogByName = visibleCatalogToolsByName(catalogTools);
    const proxies = new Map<string, CurrentProxy>();
    if (authenticated && wantsCatalog) {
      const visibleBySurface = new Map<string, ReadonlyMap<string, ToolCatalogEntry>>([["mcp", catalogByName]]);
      for (const name of toolLoader.loadedNames()) {
        const state = proxyDiscoveryState(name, handlerContext, visibleBySurface);
        if (!state) continue;
        proxies.set(name, state);
        candidates.push({ name, kind: "hub", domain: "proxies", description: state.tool.description, effect: state.tool.riskLevel === "read" ? "read" : "mutate" });
      }
    }
    // A one-release alias is deliberately NOT a listed candidate (it is absent from
    // tools/list and from HUB_TOOL_DOMAIN_MAP by design), so discovery advertises the
    // canonical name only. But a legacy client searching for the exact retired name must
    // not get an empty page: resolve that one query to its canonical before ranking.
    const query = canonicalToolName(input.query.trim());
    const hits = rankToolCandidates(candidates, query, { limit: input.limit, relevantOnly: true })
      .map((hit) => decorateDiscoveryHit(hit, {
        query,
        includeSchema: input.includeSchema,
        catalogByName,
        proxies
      }));
    const ownedJsonSchemas = hits.flatMap((hit) =>
      hit.inputSchema && typeof hit.inputSchema === "object" ? [hit.inputSchema] : []
    );
    // Round-1 review B1, second half: an empty page used to be indistinguishable from "nothing
    // in this catalog is even close", and the caller had no way to tell that its own phrasing was
    // the problem. Names ONLY, never `hits` and never an `invokeWith` route — these did not meet
    // the relevance bar, so presenting them as usable is exactly the substitution this tool
    // rejects. They are a retry hint for the caller, and they appear only when a candidate's NAME
    // shares a query word — never on an infix or a description mention alone — best-covered first.
    const nearest = hits.length === 0 ? nearMissToolNames(candidates, query, { limit: 3 }) : [];
    const queryAlias = deprecatedToolAliasFor(input.query.trim());
    return jsonResponse({
      ...unbound,
      query,
      ...(queryAlias
        ? {
          requestedQuery: input.query,
          _deprecated: { alias: input.query.trim(), use: queryAlias.canonical, removeAfter: queryAlias.removeAfter }
        }
        : {}),
      returned: hits.length,
      hits,
      match: hits.some((hit) => hit.match === "exact") ? "exact" : hits.length ? "lexical" : "none",
      ...(nearest.length > 0
        ? {
          relevance: {
            filteredToZero: true,
            nearest,
            guidance: "No candidate cleared the relevance bar for this query. These are the closest lexical names only — not capability matches and not invocation routes. Retry with fewer, more specific capability words, or page the catalog with hub_list_tools."
          }
        }
        : {}),
      hub: { searched: wantsHub },
      proxies: { searched: wantsCatalog && authenticated },
      discoveryGuidance: "Lexical matches are candidates, not exact capability support or execution authorization. Only the process-local hub inventory and authenticated scoped catalog are searched. Host-native image generation has no hub route by design; use the host image_gen tool under its own permissions.",
      catalog: unbound
        ? { searched: false, skipped: true, reason: "unbound" }
        : wantsCatalog
        ? authenticated
          ? { searched: true }
          : { searched: false, skipped: true, reason: "authentication_required" }
        : { searched: false }
    }, undefined, { ownedJsonSchemas });
  }
);


registerTool(
  "hub_get_tool_schema",
  "Return one current hub, loaded proxy or governed catalog schema without activating it. An exact built-in lookup imports only its domain metadata.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    ...authInputSchema,
    name: z.string().min(1)
  },
  async (input, handlerContext) => {
    const unbound = unboundDiscoveryEnvelope(handlerContext);
    // A one-release alias still dispatches, so answering `tool_not_found` (category
    // `stale_catalog`) to a legacy client that probes the schema BEFORE calling would be a
    // lie. Resolve it here and hand back the CANONICAL schema plus the deprecation note —
    // the alias stays absent from tools/list and from the search listing.
    const trimmedName = input.name.trim();
    const aliasTarget = deprecatedToolAliasFor(trimmedName);
    const requestedName = aliasTarget?.canonical ?? trimmedName;
    const deprecation = aliasTarget
      ? { _deprecated: { alias: input.name, use: aliasTarget.canonical, removeAfter: aliasTarget.removeAfter } }
      : {};
    const hubDomain = Object.hasOwn(HUB_TOOL_DOMAIN_MAP, requestedName) ? HUB_TOOL_DOMAIN_MAP[requestedName] : undefined;
    if (hubDomain) await ensureDomainModule(hubDomain);
    const hubEntry = hubDomain ? toolLoader.getEntry(requestedName) : undefined;
    if (hubDomain && hubEntry) {
      const definition = getToolDefinitionForDiscovery(requestedName)!;
      const { inputSchema } = definition;
      const contract = definition._meta.serai;
      return jsonResponse({
        ...unbound,
        ...deprecation,
        name: requestedName,
        ...contract,
        kind: "hub",
        hub: { searched: true },
        catalog: { searched: false },
        domain: hubDomain,
        effect: discoveryEffectFor(requestedName),
        description: hubEntry.description,
        inputSchema,
        active: toolLoader.isLoaded(requestedName),
        exposure: { transport: "stdio", advertised: toolLoader.isLoaded(requestedName), callableVia: "hub_call", permissionCheck: "not_evaluated" },
        ...(!toolLoader.isLoaded(requestedName) ? { activation: "on-call" } : {}),
        invokeWith: { tool: "hub_call", arguments: { tool: requestedName, input: {}, expectedSchemaRevision: contract.schemaRevision } }
      }, undefined, { ownedJsonSchemas: [inputSchema] });
    }

    if (unbound) return jsonResponse({
      ...unbound,
      name: requestedName,
      hub: { searched: true },
      catalog: { searched: false, skipped: true, reason: "unbound" }
    });

    const authenticated = discoveryHasAuthenticatedScope(handlerContext);
    const catalogTools = authenticated
      ? listResolvedToolsForContext(handlerContext.dataset, {
          workspaceId: handlerContext.scopedInput.workspaceId as string,
          projectId: typeof handlerContext.scopedInput.projectId === "string"
            ? handlerContext.scopedInput.projectId
            : undefined,
          actorId: handlerContext.scopedInput.actorId as string,
          surface: "mcp"
        })
      : [];
    const catalogTool = catalogTools.find((tool) => tool.name === requestedName);
    if (catalogTool) {
      const schema = catalogSchemaContract(catalogTool);
      return jsonResponse({
        ...deprecation,
        name: catalogTool.name,
        identity: schema.identity,
        schemaRevision: schema.schemaRevision,
        kind: "catalog",
        hub: { searched: true },
        catalog: { searched: true },
        provider: catalogTool.provider,
        namespace: catalogTool.namespace,
        riskLevel: catalogTool.riskLevel,
        requiresApproval: catalogTool.requiresApproval,
        executorBackend: catalogTool.executorBackend,
        description: catalogTool.description,
        inputSchema: schema.inputSchema,
        exposure: { transport: "stdio", advertised: false, callableVia: "hub_invoke_tool", permissionCheck: "not_evaluated" },
        invokeWith: {
          tool: "hub_invoke_tool",
          arguments: { toolName: catalogTool.name, toolInput: {} }
        }
      }, undefined, { ownedJsonSchemas: [schema.inputSchema] });
    }

    const proxyEntry = toolLoader.getEntry(requestedName);
    const proxyContract = proxyEntry?.options.proxyContract;
    const proxyState = proxyContract && authenticated ? proxyDiscoveryState(requestedName, handlerContext,
      new Map([["mcp", visibleCatalogToolsByName(catalogTools)]])) : undefined;
    const proxyTool = proxyState?.tool;
    if (proxyTool && proxyEntry?.rawInputSchema) {
      // The authenticated catalog is current; a loaded proxy can still hold its old schema.
      // Return the current schema with an explicit reload requirement, never stale bytes as current.
      const currentContract = catalogSchemaContract(proxyTool);
      const loadedContract = getToolDefinitionForDiscovery(requestedName)!._meta.serai;
      const current = proxyState!.current;
      return jsonResponse({
        name: requestedName,
        kind: "proxy",
        ...currentContract,
        catalogToolName: proxyTool.name,
        hub: { searched: true },
        catalog: { searched: true },
        active: current && toolLoader.isLoaded(requestedName),
        exposure: { transport: "stdio", advertised: toolLoader.isLoaded(requestedName), callableVia: current ? "hub_call" : "reload_required", permissionCheck: "not_evaluated" },
        ...(current
          ? { invokeWith: { tool: "hub_call", arguments: { tool: requestedName, input: {}, expectedSchemaRevision: loadedContract.schemaRevision } } }
          : { reloadRequired: true, recoveryWith: { tool: "hub_load_tools", arguments: { domain: "proxies" } } })
      }, undefined, { ownedJsonSchemas: [currentContract.inputSchema] });
    }

    // A miss may need suggestions from other domains; successful exact lookups above do not.
    await ensureStaticToolInventoryRegistered();
    const suggestions = rankToolCandidates(
      [...hubToolCandidates(), ...catalogToolCandidates(catalogTools)],
      requestedName,
      { limit: 3, relevantOnly: true }
    ).map((hit) => hit.name);
    return jsonResponse({
      error: "tool_not_found",
      ...deprecation,
      name: requestedName,
      didYouMean: suggestions,
      hub: { searched: true },
      catalog: authenticated
        ? { searched: true }
        : { searched: false, skipped: true, reason: "authentication_required" }
    });
  }
);


// P2.R1/SER-H17: the lazy-load entrypoint. A bootstrap tool (always present) that
// activates a domain's deferred tools on demand. Each newly loaded tool enters the
// MCP ListTools manifest. The response is compact by default; callers can request
// exact schemas for a bounded subset. Activation and manifest publication are idempotent.
registerTool(
  "hub_load_tools",
  HUB_LOAD_TOOLS_DESCRIPTION,
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    hubToken: z.string().optional(),
    domain: z.string().describe("Tool domain to load (e.g. memory, documents, workflows)."),
    detail: z.enum(["compact", "full"]).default("compact"),
    toolNames: z.array(z.string().min(1)).max(20).optional(),
    limit: z.number().int().min(1).max(20).default(20),
    cursor: z.string().min(1).max(256).optional()
  },
  async (input, handlerContext) => {
    const domain = typeof input.domain === "string" ? input.domain.trim() : "";
    const detail = input.detail === "full" ? "full" : "compact";
    if (!toolLoader.isKnownDomain(domain)) {
      return jsonResponse({
        error: "unknown_domain",
        domain,
        knownDomains: [...HUB_TOOL_DOMAINS]
      });
    }
    // Finding #12: import + register the domain's tool module on demand (idempotent) before
    // reading/activating it. For the bootstrap-bearing domains this is a no-op (already
    // imported at startup); for the rest this is where the module is first evaluated.
    await ensureDomainModule(domain);
    const names = toolLoader.domainNames(domain);
    const requestedNames: string[] = input.toolNames ?? [];
    const mismatch = requestedToolDomainMismatch(domain, requestedNames, names);
    if (mismatch) return jsonResponse(mismatch);
    const selectedNames = input.toolNames?.length
      ? names.filter((name) => input.toolNames!.includes(name))
      : names;
    const revision = toolSchemaRevision(`domain:${domain}`, {
      tools: selectedNames.map((name) => ({ name, ...getToolDefinitionForDiscovery(name)!._meta.serai }))
    });
    const page = pageToolContracts(selectedNames, { limit: input.limit ?? 20, cursor: input.cursor, revision });
    if (!page) return structuredDiscoveryError({
      ...staleToolSchema("hub_load_tools"),
      message: "The tool page cursor is invalid or its catalog changed. Reload the first page without a cursor.",
      recoveryWith: { tool: "hub_load_tools", arguments: { domain } }
    });
    const newlyLoaded = toolLoader.loadDomain(domain);
    notifyToolListChangedForLoadBatch(newlyLoaded);
    const { values: pageNames, ...pagination } = page;
    const ownedJsonSchemas: object[] = [];
    const tools = pageNames.map((name) => {
      const published = getPublishedToolDefinition(name);
      if (!published) throw new Error(`Loaded tool ${name} is missing from the ListTools manifest.`);
      const properties = published.inputSchema.properties;
      const compact = {
        name,
        ...published._meta.serai,
        description: published.description,
        exposure: { transport: "stdio", advertised: true, callableVia: "hub_call", permissionCheck: "not_evaluated" },
        invokeWith: { tool: "hub_call", arguments: { tool: name, input: {}, expectedSchemaRevision: published._meta.serai.schemaRevision } },
        inputFields: properties && typeof properties === "object" && !Array.isArray(properties)
          ? Object.keys(properties)
          : []
      };
      if (detail === "full") ownedJsonSchemas.push(published.inputSchema);
      return detail === "full" ? { ...compact, inputSchema: published.inputSchema } : compact;
    });
    return jsonResponse({
      domain,
      detail,
      ...pagination,
      ...boundedToolChanges(newlyLoaded),
      tools,
      ...(advertiseFullCatalog ? { exposure: "full-catalog" } : {})
    }, undefined, { ownedJsonSchemas });
  }
);


// Stable-registry MCP clients cannot observe tools/list_changed after session start.
// The stable tools/call dispatcher intercepts this bootstrap tool, validates this
// envelope, then dispatches the target through the exact same target lookup, schema
// validation, governance, receipt, lifecycle, and handler path as a direct call.
registerTool(
  "hub_call",
  "Call a hub tool by exact name, activating that known built-in target if needed. Find its schema with hub_find_tools(includeSchema=true) or hub_get_tool_schema; no separate domain-load call is required. Preserves target validation, governance, approvals, and receipts. Dynamic provider tools still require explicit enablement.",
  {
    tool: z.string().min(1),
    input: z.record(z.unknown()),
    expectedSchemaRevision: z.string().regex(/^[a-f0-9]{64}$/).optional()
  },
  async () => {
    throw new Error("hub_call must be dispatched by the stable MCP tools/call router.");
  }
);


registerTool(
  "hub_list_tools",
  "List scoped tools in compact, paginated form. Narrow the catalog with provider/namespace/namePrefix/nameContains " +
    "instead of paging it all; use hub_find_tools when you need ranked fuzzy search. " +
    "Request detail=full only when the complete route plans are needed.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    hubToken: z.string().optional(),
    detail: z.enum(["compact", "full"]).default("compact"),
    limit: z.number().int().min(1).max(100).default(25),
    cursor: z.string().optional(),
    provider: z.string().optional().describe("Exact, case-insensitive tool provider filter (e.g. native, composio, mcp)."),
    namespace: z.string().optional().describe("Exact, case-insensitive tool namespace filter (e.g. hub, github)."),
    namePrefix: z.string().optional().describe("Case-insensitive prefix match on the tool name (e.g. github.)."),
    nameContains: z.string().optional().describe("Case-insensitive substring match on the tool name.")
  },
  async (input, handlerContext) => {
    const detail = input.detail === "full" ? "full" : "compact";
    const limit = Number.isInteger(input.limit) ? input.limit : 25;
    const auth = authenticateMcpRequest(input);
    const snapshot = handlerContext.store.snapshot();
    const scoped = listResolvedToolsForContext(snapshot, {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface: input.surface
    }).map((tool) => planToolRoute(tool))
      .sort((left, right) => left.tool.name.localeCompare(right.tool.name));
    const requestedFilter: ToolCatalogListFilter = {
      provider: input.provider,
      namespace: input.namespace,
      namePrefix: input.namePrefix,
      nameContains: input.nameContains
    };
    const appliedFilter = appliedToolCatalogFilter(requestedFilter);
    // Filters narrow BEFORE pagination, so the cursor walks the filtered set, not the full catalog.
    const plans = filterToolCatalogEntries(scoped, requestedFilter, (plan) => plan.tool);
    const start = input.cursor
      ? plans.findIndex((plan) => plan.tool.name.localeCompare(input.cursor!) > 0)
      : 0;
    const page = start < 0 ? [] : plans.slice(start, start + limit);
    const tools = detail === "full"
      ? page
      : page.map((plan) => {
          return {
            name: plan.tool.name,
            description: plan.tool.description.slice(0, 240),
            provider: plan.tool.provider,
            riskLevel: plan.tool.riskLevel,
            executorBackend: plan.tool.executorBackend,
            requiresApproval: plan.requiresApproval,
            inputFields: toolInputFields(plan.tool.inputSchema)
          };
        });
    const nextCursor = start >= 0 && start + page.length < plans.length
      ? page.at(-1)?.tool.name
      : undefined;
    // P5.R7: report which executor backends are actually live vs flagged-off vs unwired, so the
    // agent is never told it has safe-exec it does not. Derived at the host boundary.
    return jsonResponse({
      detail,
      total: scoped.length,
      totalMatched: plans.length,
      ...(appliedFilter ? { filters: appliedFilter } : {}),
      returned: tools.length,
      ...(nextCursor ? { nextCursor } : {}),
      tools,
      executorBackends: deriveExecutorBackendStatuses({
        hostCommandAdapter: resolveStdioHostCommandAdapter(),
        allowHostExecution: snapshot.workspaces.find((workspace) => workspace.id === auth.workspaceId)?.settings?.allowHostExecution === true,
        composioAdapterAvailable: handlerContext.transportCapabilities?.composioAdapter.state === "available"
      })
    });
  }
);


registerTool(
  "hub_list_extension_catalog",
  "List extension catalog entries, workspace installs, project bindings, activations, and readiness.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const snapshot = handlerContext.store.snapshot();
    return jsonResponse({
      catalog: snapshot.extensionCatalog.filter((item) => item.workspaceId === auth.workspaceId && (!input.projectId || item.scope === "global" || item.projectId === input.projectId)),
      installs: snapshot.extensionInstalls.filter((item) => item.workspaceId === auth.workspaceId),
      bindings: snapshot.projectToolBindings.filter((item) => item.workspaceId === auth.workspaceId && (!input.projectId || item.projectId === input.projectId)),
      activations: snapshot.sessionExtensionActivations.filter((item) => item.workspaceId === auth.workspaceId && (!input.projectId || item.projectId === input.projectId)),
      readiness: listExtensionReadiness({ dataset: snapshot, workspaceId: auth.workspaceId, projectId: input.projectId })
    });
  }
);


registerTool(
  "hub_install_extension",
  "Install a catalog extension at workspace scope. Project binding is still required before tools are visible.",
  {
    workspaceId: z.string().optional(),
    actorId: z.string().optional(),
    catalogEntryId: z.string(),
    credentialRefs: z.record(z.string()).optional(),
    config: z.record(z.unknown()).optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedToolsIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.install_extension", {
      catalogEntryId: input.catalogEntryId,
      credentialRefs: input.credentialRefs,
      config: input.config,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_disable_extension_install",
  "Disable a workspace extension install and mark its bound project tools disabled.",
  {
    workspaceId: z.string().optional(),
    actorId: z.string().optional(),
    installId: z.string(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedToolsIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.disable_extension_install", {
      installId: input.installId
    });
  }
);


registerTool(
  "hub_bind_extension_tool",
  "Bind an installed extension tool to a project and create the governed tool catalog entry.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    installId: z.string(),
    toolSlug: z.string(),
    allowedSurfaces: z.array(agentSurfaceSchema).optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedToolsIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.bind_extension_tool", {
      installId: input.installId,
      toolSlug: input.toolSlug,
      allowedSurfaces: input.allowedSurfaces,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_activate_session_extension",
  "Record a session-level extension activation with the current readiness state.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    bindingId: z.string(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    sessionId: z.string().default("session_skeleton"),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedToolsIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.activate_session_extension", {
      surface: input.surface,
      sessionId: input.sessionId,
      bindingId: input.bindingId,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_check_extension_readiness",
  "List extension readiness for workspace installs and project bindings.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse({
      readiness: listExtensionReadiness({
        dataset: handlerContext.store.snapshot(),
        workspaceId: auth.workspaceId,
        projectId: input.projectId
      })
    });
  }
);


registerTool(
  "hub_acp_descriptor",
  "Render a Serai ACP descriptor from active, scoped, allowed session tool activations.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    runId: z.string().optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationWithoutRunInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    if (!auth.actorId) throw new Error("actorId is required for governed ACP descriptor creation.");
    return invokeGovernedMcpTool({ ...input, workspaceId: auth.workspaceId, actorId: auth.actorId, sessionId: input.sessionId ?? "session_skeleton" }, "hub.acp_descriptor", {
      projectId: input.projectId,
      surface: input.surface,
      sessionId: input.sessionId ?? "session_skeleton",
      runId: input.runId,
      idempotencyKey: input.idempotencyKey,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_acp_session",
  "Create an ACP adapter session bound to a Serai actor/session/run and a capability snapshot.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    runId: z.string().optional(),
    providerAdapter: z.string().optional(),
    providerClaims: z.unknown().optional(),
    providerMcpServers: z.array(z.unknown()).optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationWithoutRunInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    if (!auth.actorId) throw new Error("actorId is required for governed ACP session creation.");
    return invokeGovernedMcpTool({ ...input, workspaceId: auth.workspaceId, actorId: auth.actorId, sessionId: input.sessionId ?? "session_skeleton" }, "hub.acp_session", {
      projectId: input.projectId,
      surface: input.surface,
      sessionId: input.sessionId ?? "session_skeleton",
      runId: input.runId,
      providerAdapter: input.providerAdapter,
      providerClaims: input.providerClaims,
      providerMcpServers: input.providerMcpServers,
      idempotencyKey: input.idempotencyKey,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_acp_invoke_tool",
  "Invoke an ACP-advertised tool through the Serai hub route; ACP capability claims never bypass policy.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    acpSessionId: z.string(),
    toolName: z.string(),
    toolInput: z.unknown().optional(),
    approvalId: z.string().optional(),
    idempotencyKey: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    if (!auth.actorId) throw new Error("hub_acp_invoke_tool requires an actor (pass actorId or a hub token bound to an actor).");
    return jsonResponse(await handlerContext.store.invokeAcpTool({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface: input.surface,
      acpSessionId: input.acpSessionId,
      toolName: input.toolName,
      toolInput: input.toolInput,
      approvalId: input.approvalId,
      idempotencyKey: input.idempotencyKey
    }));
  }
);


registerTool(
  "hub_list_modes",
  `List the prebuilt operating modes (${MODE_NAMES.join(", ")}) and the mode currently active for the given scope/surface. A mode bundles harness enforcement + tool-trust presets so usage stays simple.`,
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    scope: z.enum(["workspace", "project", "session"]).optional(),
    sessionId: z.string().optional(),
    targetActorId: z.string().optional().describe("Inspect the mode targeting one seat (actor) instead of the scope-wide mode."),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse({
      modes: listModes(),
      active: resolveActiveMode(handlerContext.store.snapshot(), {
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        surface: input.surface,
        scope: input.scope,
        sessionId: input.sessionId,
        targetActorId: input.targetActorId
      })
    });
  }
);


registerTool(
  "hub_get_active_mode",
  "Report the mode currently active for a scope/surface — nominal enforcement, the ACTUAL hook posture (hookEnforcement, which reverts to binding once a time-boxed mode expires), and whether the mode expired out. Pass targetActorId to inspect a seat-scoped mode.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    scope: z.enum(["workspace", "project", "session"]).optional(),
    sessionId: z.string().optional(),
    targetActorId: z.string().optional().describe("Inspect the mode targeting one seat (actor) instead of the scope-wide mode."),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse(resolveActiveMode(handlerContext.store.snapshot(), {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      surface: input.surface,
      scope: input.scope,
      sessionId: input.sessionId,
      targetActorId: input.targetActorId
    }));
  }
);


registerTool(
  "hub_set_mode",
  `Activate a prebuilt mode (${MODE_NAMES.join(", ")}). Covers ALL agent surfaces by default (surfaceOverride narrows to one); provisions harness posture + tool-trust presets for the scope. Modes persist until changed unless ttlHours is provided; switching modes supersedes the prior mode's presets. targetActorId gates one seat's tools only (posture stays scope-level).`,
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    mode: z.string().describe(`One of: ${MODE_NAMES.join(", ")}.`),
    scope: z.enum(["workspace", "project", "session"]).optional(),
    ttlHours: z.number().positive().optional().describe("Optional hours until the mode auto-expires."),
    targetActorId: z.string().optional().describe("Seat-scoped mode: gate only this actor's tool calls (preset layer; enforcement posture is untouched)."),
    surfaceOverride: agentSurfaceSchema.optional().describe("Restrict the mode to ONE surface instead of the all-surface default (legacy per-surface behavior)."),
    ...governedInvocationInputSchema,
    sessionId: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedToolsIdentity(input);
    if (!isModeName(input.mode)) {
      return jsonResponse({ error: "unknown_mode", mode: input.mode, available: MODE_NAMES });
    }
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.set_mode", {
      surface: input.surface,
      mode: input.mode,
      scope: input.scope,
      sessionId: input.sessionId,
      ttlMs: input.ttlHours !== undefined ? Math.round(input.ttlHours * 3_600_000) : undefined,
      targetActorId: input.targetActorId,
      surfaceOverride: input.surfaceOverride
    });
  }
);


registerTool(
  "hub_clear_mode",
  "Clear any active mode for a scope: expire its tool-trust presets (reverting to the hub default = standard), restore binding enforcement, and drop the mode marker. Default clears the all-surface activation plus legacy per-surface rows; targetActorId clears only that seat's mode. Idempotent.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    scope: z.enum(["workspace", "project", "session"]).optional(),
    targetActorId: z.string().optional().describe("Clear only this seat's mode rows."),
    surfaceOverride: agentSurfaceSchema.optional().describe("Clear only this surface's legacy per-surface mode rows."),
    ...governedInvocationInputSchema,
    sessionId: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedToolsIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.clear_mode", {
      surface: input.surface,
      scope: input.scope,
      sessionId: input.sessionId,
      targetActorId: input.targetActorId,
      surfaceOverride: input.surfaceOverride
    });
  }
);

}
