import { randomUUID } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import {
  assertCurrentHubTokenActor,
  attachContextDeliverySource,
  benchTraceCaptureEnabled,
  buildContextFrameFromBundle,
  buildContextBundle,
  buildContextOutputDraft,
  captureContextDelivery,
  contextDeliverySource,
  contextDeliverySourceFromFrame,
  contextResourceIsAvailable,
  copyContextDeliverySource,
  createBufferingBenchTraceCollector,
  bootstrapDiagnosticsFromContext,
  buildRecipeReadiness,
  buildRecommendedToolSets,
  buildWarRoomSnapshot,
  contextCollectionNames,
  contextReadHydrationOptions,
  CONTEXT_CONTINUATION_MAX_TOKENS,
  ContextContinuationInvalidatedError,
  createReceipt,
  countTokens,
  coerceReceiptUsageReport,
  currentRecipeVersion,
  deriveExecutorBackendStatuses,
  evaluateHookEventFromBundle,
  ensureBootstrapSessionIdentity,
  enforceContextReadRequirements,
  finalizeSkillHintDeliveryOnHookEvaluation,
  HOOK_EVENT_NAMES,
  hubFailureProjection,
  hydrationSectionsForMcpTool,
  intakeObservation,
  invokeToolThroughHub,
  parseToolEnrichmentRequest,
  parseContextFrameResourceUri,
  isScratchpadEnabled,
  isHubErrorEnvelope,
  listRecipes,
  parseRecipeManifestProjection,
  persistHookEvaluationOnHostStore,
  persistRenderedContextArtifacts,
  redactAgentVisibleValue,
  redactWarRoomSnapshotForViewer,
  renderCompactContextFrame,
  resolveAgentFirstContract,
  resolveContextContinuationFromBundle,
  resolveContextFrameResourceFromBundle,
  resolveContextReadRequirements,
  resolveContextReadTuning,
  workspaceJevScorerEnabled,
  resolveActorAccess,
  resolveToolForScope,
  resolveSessionStartHubAdoptionWindowAuthorityCounts,
  resolveResourceViewer,
  runSessionStartContextWithDeadline,
  scratchpadSessionStartNote,
  sha256,
  soulInjectionLifecycles,
  storedSessionIntentFromValue,
  summarizeEnrichmentEnvelope,
  type AgentSurface,
  type ContextBundle,
  type ContextBundleInput,
  type BenchContextOutputPayload,
  type ContextFrameFacetId,
  type ContextFrameInclude,
  type ContextFramePurpose,
  type EntityRef,
  type HubStoreHydrationFacetName,
  type HubStore,
  type IntakeObservationResult,
  type HostCommandRuntimeAdapterV0,
  type MemoryMode,
  type ToolExecutorBackend,
  type ToolInspectionOptions
} from "@serai/core";
import {
  createHookExecutionContext,
  planHookEvaluation
} from "@serai/core/hook";
import { resolveTunnelOAuthConfig, validateTunnelOAuth, type TunnelOAuthConfig, type TunnelPrincipal } from "./oauth.js";
import { resolveEffectiveMcpScope } from "./effective-scope.js";
import { readNativeMemories } from "./native-memory-read.js";
import {
  GENERIC_MCP_TOOL_ERROR,
  HostCommandRuntimeUnavailableError,
  buildMcpFailureEnvelope,
  logRawMcpToolError,
  sanitizeMcpErrorForAgent,
  toolInputError,
  withLocalMcpFailureProvenance,
  withMcpFailureEnvelope
} from "./errors.js";
import { normalizeGovernedMcpToolInput } from "./governed-input.js";
import { normalizePublicInvocationIdentity } from "./public-invocation.js";
import {
  assertClosedHostCommandHttpInput,
  invokeGovernedHostCommand,
  parseHostCommandInvocationInput
} from "./tools/public-invocation.js";
import { HUB_TOOL_DOMAIN_MAP } from "./tool-domains.js";
import { toolSchemaRevision } from "./tool-contract.js";
import { applyRecommendedToolSetsWireBudget } from "./session-start-wire-budget.js";
import {
  createTransportCapabilitySet,
  transportInvocationDependencies,
  unavailableTransportCapability,
  type TransportCapabilitySet
} from "./tool-loader.js";

// H13: serialize the per-call store lifecycle. Deliberately NOT imported from
// server-context.ts — that import eagerly fixes the runtimeSeed decision, and http.ts is
// imported (e.g. by the surface-parity test) before SERAI_RUNTIME_MODE is set, which would select
// an empty seed for the deferred store. Instead reference the SAME process-wide lock registry on globalThis that
// server-context.ts uses, so stdio and tunnel calls on a shared store still serialize against
// one another while this module stays free of a server-context import.
function runExclusiveOnStore<T>(store: object, fn: () => Promise<T>): Promise<T> {
  const globalScope = globalThis as { __seraiStoreLifecycleLocks?: WeakMap<object, Promise<unknown>> };
  const locks = (globalScope.__seraiStoreLifecycleLocks ??= new WeakMap<object, Promise<unknown>>());
  const previous = locks.get(store) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  locks.set(store, run.then(() => undefined, () => undefined));
  return run;
}

// HTTP tunnel dispatcher for the Claude Managed Agents tunnel (ADR 0013). This is
// not the full MCP Streamable HTTP transport; it accepts Serai's { tool, input }
// body and the JSON-RPC tools/call request body shape. Every call still flows
// through @serai/core, so routing, approval consumption, and receipts are
// identical, while OAuth gates the transport and the managed-agent surface is
// attributed by default.

export const MANAGED_AGENT_SURFACE: AgentSurface = "claude-managed-agent";

export function createHttpTunnelTransportCapabilities(): TransportCapabilitySet {
  return createTransportCapabilitySet({
    transport: "http-tunnel",
    composioAdapter: unavailableTransportCapability(
      "The HTTP tunnel composition root does not configure connector execution."
    ),
    credentialResolver: unavailableTransportCapability(
      "The HTTP tunnel composition root does not own credential custody."
    )
  });
}

export interface TunnelHttpRequest {
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

export interface TunnelHttpResponse {
  status: number;
  body: unknown;
}

const TUNNEL_CONTEXT_OUTPUT_KINDS: Readonly<Record<string, BenchContextOutputPayload["outputKind"]>> = {
  hub_session_start: "session-start", hub_get_context_frame: "context-frame",
  hub_get_context: "context-bundle", hub_read_context_resource: "context-frame"
};
const tunnelDeliveryScopes = new WeakMap<TunnelHttpResponse, { scope: TunnelScope; toolName: string; sessionRef?: string }>();

function withTunnelContextDelivery<T extends object>(result: T, bundle: ContextBundle, compiled: unknown): T {
  return benchTraceCaptureEnabled() ? attachContextDeliverySource(result, contextDeliverySourceFromFrame(bundle, compiled)) : result;
}

/** The request handler alone is not an emitter. Only the HTTP writer calls this observer. */
async function recordTunnelContextEmission(store: HubStore, response: TunnelHttpResponse, serialized: string): Promise<void> {
  if (!benchTraceCaptureEnabled()) return;
  const observed = tunnelDeliveryScopes.get(response);
  if (!observed) return;
  try {
    const collector = createBufferingBenchTraceCollector({
      codeVersion: process.env.SERAI_COMMIT ?? "dev", tuningVersion: "unobserved-at-emitter", sessionRef: observed.sessionRef
    });
    const draft = buildContextOutputDraft({
      at: new Date().toISOString(), ...observed.scope, command: observed.toolName,
      outputKind: TUNNEL_CONTEXT_OUTPUT_KINDS[observed.toolName]!, sessionRef: observed.sessionRef,
      projection: [{ channel: "http.body", serialized, modelVisible: true }]
    });
    if (draft.payload.kind === "context.output") draft.payload.delivery = captureContextDelivery({
      source: contextDeliverySource(response), serialized, transport: "http.body"
    });
    collector.emit(draft);
    await runExclusiveOnStore(store, async () => {
      await store.appendBenchTraces(collector.drain());
      await flushTunnelStore(store);
    });
  } catch {
    // Delivery observability cannot turn an already-written response into a second error body.
  }
}

/** Confirm local write completion; a queued end() alone is not delivery evidence. */
function endTunnelResponse(res: ServerResponse, serialized: string): Promise<boolean> {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      res.off("finish", onFinish);
      res.off("close", onIncomplete);
      res.off("error", onIncomplete);
    };
    const complete = (written: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(written);
    };
    const onFinish = () => complete(res.writableFinished && !res.destroyed);
    const onIncomplete = () => complete(false);
    res.once("finish", onFinish);
    res.once("close", onIncomplete);
    res.once("error", onIncomplete);
    try {
      res.end(serialized);
    } catch (error) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(error);
      }
    }
  });
}

interface TunnelToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

function toolArguments(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function headerValue(headers: TunnelHttpRequest["headers"], name: string): unknown {
  if (!headers || typeof headers !== "object") return undefined;
  const direct = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
  const value = Array.isArray(direct) && typeof direct[0] === "string" ? direct[0] : direct;
  // Preserve malformed present values for OAuth to reject, rather than turning
  // them into absent headers and enabling the explicitly optional local-dev path.
  return value;
}

// Accept either a simple { tool, input } shape or the MCP JSON-RPC tools/call shape.
function readToolCall(body: unknown): TunnelToolCall | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const record = body as Record<string, unknown>;
  if (record.method === "tools/call" && typeof record.params === "object" && record.params !== null) {
    const params = record.params as Record<string, unknown>;
    if (typeof params.name === "string") {
      const arguments_ = toolArguments(params.arguments);
      return arguments_ ? { name: params.name, arguments: arguments_ } : undefined;
    }
    return undefined;
  }
  if (typeof record.tool === "string") {
    const arguments_ = toolArguments(record.input);
    return arguments_ ? { name: record.tool, arguments: arguments_ } : undefined;
  }
  return undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// Stdio declares idempotencyKey as a string, so a wrong type is a caller error there. Dropping it here
// would run a write the caller marked replay-safe without the key that makes a retry replay.
function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return str(value);
  throw toolInputError(`${name} must be a string.`);
}

function nullableStr(value: unknown, name: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "string") return value;
  throw toolInputError(`${name} must be a string or null.`);
}

// Stdio declares these as objects; a wrong shape is a caller error there, so it is one here too
// instead of being dropped and the call carried on without the field.
function plainObject(value: unknown, name: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  throw toolInputError(`${name} must be an object.`);
}

function bool(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  throw toolInputError(`${name} must be a boolean.`);
}

// L9: the tunnel re-implements stdio input validation. Keep the context limit inputs
// aligned with tools/context.ts (positive safe integers) and the war-room maxEvents and
// sinceSequence aligned with tools/war-room.ts (a positive integer capped at 1000; a
// nonnegative integer cursor).
const TUNNEL_WAR_ROOM_MAX_EVENTS = 1000;

// Stdio declares these fields as zod enums; an unlisted value is a caller error there, so it is
// one here too instead of being cast through to the compiler.
function oneOf<T extends string>(value: unknown, name: string, allowed: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  if ((allowed as readonly unknown[]).includes(value)) return value as T;
  throw toolInputError(`${name} must be one of: ${allowed.join(", ")}.`);
}

function positiveSafeInt(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw toolInputError(`${name} must be a positive safe integer.`);
  }
  return value;
}

function positiveIntAtMost(value: unknown, name: string, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > max) {
    throw toolInputError(`${name} must be a positive integer at most ${max}.`);
  }
  return value;
}

// tools/war-room.ts `sinceSequence`: z.number().int().nonnegative().optional().
function nonNegativeInt(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw toolInputError(`${name} must be a nonnegative integer.`);
  }
  return value;
}

// Same rule as the stdio context tools (tools/context.ts `contextRequestFieldErrors`): a limit
// for a collection the hub does not compile is rejected by name, never silently ignored.
function contextCollectionLimits(value: unknown): ContextBundleInput["collectionLimits"] {
  const limits = positiveSafeIntRecord(value, "collectionLimits");
  if (!limits) return undefined;
  const supported = new Set<string>(contextCollectionNames);
  const unsupported = Object.keys(limits).filter((key) => !supported.has(key)).sort();
  if (unsupported.length > 0) {
    throw toolInputError(
      `Unsupported context collection: ${unsupported.map((key) => /^[A-Za-z0-9_-]{1,64}$/.test(key) ? key : "(invalid name)").join(", ")}. Use one of: ${contextCollectionNames.join(", ")}.`
    );
  }
  return limits;
}

function positiveSafeIntRecord(value: unknown, name: string): Record<string, number> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw toolInputError(`${name} must be an object of positive safe integers.`);
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => [key, positiveSafeInt(item, `${name}.${key}`)!] as const)
  );
}

const CONTEXT_FRAME_INCLUDES = new Set<ContextFrameInclude>([
  "contractBody",
  "tools",
  "versionLedger",
  "receipts",
  "checkpoints",
  "agentDirectory",
  "mcpConnections",
  "skillForgeClusters",
  "skillImprovements",
  "goals",
  "documents",
  "memories",
  "facts",
  "skills"
]);

const CONTEXT_FRAME_PURPOSES = new Set<ContextFramePurpose>([
  "boot",
  "reanchor",
  "gate",
  "delegate",
  "liveness"
]);

// A caller-chosen name is repeated back only when it is name-shaped; anything else (a path, markup,
// an object, an over-long string) is named generically, as contextCollectionLimits does.
function echoedName(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : "(invalid name)";
}

// These three mirror the stdio zod schemas in tools/context.ts, where a wrong shape or an unlisted
// value is a caller error. They throw toolInputError so the tunnel answers 400 INVALID_TOOL_INPUT too.
function contextFrameIncludes(value: unknown): ContextFrameInclude[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw toolInputError("include must be an array of context-frame section names.");
  return value.map((item) => {
    if (typeof item !== "string" || !CONTEXT_FRAME_INCLUDES.has(item as ContextFrameInclude)) {
      throw toolInputError(`Unsupported context-frame include: ${echoedName(item)}.`);
    }
    return item as ContextFrameInclude;
  });
}

function contextFramePurpose(value: unknown, fallback: ContextFramePurpose): ContextFramePurpose {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !CONTEXT_FRAME_PURPOSES.has(value as ContextFramePurpose)) {
    throw toolInputError(`Unsupported context-frame purpose: ${echoedName(value)}.`);
  }
  return value as ContextFramePurpose;
}

function knownFacetHashes(value: unknown): ContextBundleInput["knownFacetHashes"] | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw toolInputError("knownFacetHashes must be an object of facet id to hash.");
  }
  const allowed = new Set<ContextFrameFacetId>(["contract", "persona", "projectAbout", "toolRouteContract", "delta"]);
  const out: Partial<Record<ContextFrameFacetId, string>> = {};
  for (const [key, hash] of Object.entries(value)) {
    if (!allowed.has(key as ContextFrameFacetId)) throw toolInputError(`Unsupported context-frame facet hash id: ${echoedName(key)}.`);
    if (typeof hash !== "string" || hash.length === 0) throw toolInputError(`knownFacetHashes.${key} must be a non-empty string.`);
    out[key as ContextFrameFacetId] = hash;
  }
  return out;
}

const RETRIEVAL_BUDGET_TIERS = ["low", "medium", "high", "custom"] as const;

// tools/context.ts `retrievalBudgetInputSchema`: a tier, or an object of a tier, positive safe
// integer caps, a (0, 1] per-source ratio and a budget mode. The hub clamps the caps afterwards.
function retrievalBudget(value: unknown): ContextBundleInput["budget"] | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return oneOf(value, "budget", RETRIEVAL_BUDGET_TIERS);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw toolInputError("budget must be a retrieval tier string or budget object.");
  }
  const budget = value as Record<string, unknown>;
  const ratio = budget.perSourceSoftCap;
  if (ratio !== undefined && (typeof ratio !== "number" || !(ratio > 0 && ratio <= 1))) {
    throw toolInputError("budget.perSourceSoftCap must be a ratio in (0, 1].");
  }
  return {
    tier: oneOf(budget.tier, "budget.tier", RETRIEVAL_BUDGET_TIERS),
    maxTokens: positiveSafeInt(budget.maxTokens, "budget.maxTokens"),
    maxItems: positiveSafeInt(budget.maxItems, "budget.maxItems"),
    perSourceSoftCap: ratio as number | undefined,
    budgetMode: oneOf(budget.budgetMode, "budget.budgetMode", ["wire", "content"] as const)
  };
}

function inspectionOptions(value: unknown): ToolInspectionOptions | undefined {
  if (value === false) {
    throw new Error("inspection:false is not accepted on the public HTTP tunnel.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if ("knownDomains" in record) {
    throw new Error("Caller-provided inspection knownDomains are not accepted on the public HTTP tunnel.");
  }
  // T1-1: forceInspectorError is a test-only fault-injection knob; on the public tunnel
  // it could downgrade a block-capable inspector's hard block into needs_approval.
  if ("forceInspectorError" in record) {
    throw new Error("Caller-provided inspection forceInspectorError is not accepted on the public HTTP tunnel.");
  }
  return {};
}

interface TunnelScope {
  workspaceId: string;
  // JWT scope is finalized by the shared durable resolver; static/local calls retain
  // their configured binding and never default to a demo project.
  projectId?: string;
  actorId: string;
  surface: AgentSurface;
}

// Bind the effective scope to the authenticated principal before any hub call.
// A JWT principal is authoritative: request args may NOT select a different
// workspace, actor, or surface than the token authorizes — this mirrors the stdio
// path's assertHubTokenBinding + actor-ownership check (apps/mcp-server/src/index.ts).
// Static-token mode is treated as a scoped tunnel credential too: config pins one
// workspace/actor onto the principal, and request args may only repeat that binding.
// Neither mode may re-attribute work to a surface other than the authenticated
// managed-tunnel surface.
function resolveTunnelScopeBinding(
  args: Record<string, unknown>,
  principal: TunnelPrincipal,
  tunnelSurface: AgentSurface
): TunnelScope {
  const projectId = str(args.projectId);
  const requestedSurface = str(args.surface);
  if (requestedSurface && requestedSurface !== tunnelSurface) {
    throw new Error(`Tunnel surface override is not permitted (authenticated surface is ${tunnelSurface}).`);
  }

  if (principal.authMode === "jwt") {
    const workspaceId = principal.workspaceId;
    if (!workspaceId) throw new Error("Tunnel token is missing a workspace binding.");
    const requestedWorkspace = str(args.workspaceId);
    if (requestedWorkspace && requestedWorkspace !== workspaceId) {
      throw new Error(`Tunnel token workspace mismatch: token is bound to ${workspaceId}.`);
    }
    if (!principal.actorId) {
      throw new Error("Tunnel JWT token is missing an actor binding.");
    }
    const requestedActor = str(args.actorId);
    if (requestedActor) {
      if (requestedActor !== principal.actorId) {
        throw new Error(`Tunnel token actor mismatch: token is bound to ${principal.actorId}.`);
      }
    }
    // A signed project claim is authoritative here. Tokens without one continue
    // to the shared durable resolver, which derives the actor project or requires
    // the explicit workspace-global token mode plus reviewed actor capability.
    if (principal.projectId && projectId && projectId !== principal.projectId) {
      throw new Error(`Tunnel token project mismatch: token is bound to ${principal.projectId}.`);
    }
    return {
      workspaceId,
      projectId: projectId ?? principal.projectId,
      actorId: principal.actorId,
      surface: tunnelSurface
    };
  }

  const workspaceId = principal.workspaceId;
  const actorId = principal.actorId;
  if (!workspaceId || !actorId) throw new Error("Static tunnel token is missing a configured workspace or actor binding.");
  const requestedWorkspace = str(args.workspaceId);
  if (requestedWorkspace && requestedWorkspace !== workspaceId) {
    throw new Error(`Static tunnel token workspace mismatch: token is bound to ${workspaceId}.`);
  }
  const requestedActor = str(args.actorId);
  if (requestedActor && requestedActor !== actorId) {
    throw new Error(`Static tunnel token actor mismatch: token is bound to ${actorId}.`);
  }
  return { workspaceId, projectId, actorId, surface: tunnelSurface };
}

function assertTunnelActorBinding(store: HubStore, scope: TunnelScope, principal: TunnelPrincipal): void {
  const dataset = store.snapshot();
  const actor = dataset.actors.find((item) => item.workspaceId === scope.workspaceId && item.id === scope.actorId);
  if (!actor) {
    const mode = principal.authMode === "jwt" ? "Tunnel JWT token" : "Static tunnel token";
    throw new Error(`${mode} is bound to unknown actor ${scope.actorId}.`);
  }
  if (principal.authMode === "jwt" && actor.ownerId !== principal.subject) {
    throw new Error(`Tunnel token user does not own actor ${scope.actorId}.`);
  }
  const access = resolveActorAccess(dataset, scope.workspaceId, scope.actorId);
  if (!access.role) {
    throw new Error(`Tunnel actor ${scope.actorId} has no active access to workspace ${scope.workspaceId}.`);
  }
  if (principal.authMode === "jwt" && principal.claims) {
    assertCurrentHubTokenActor(principal.claims, scope, access, "request");
  }
}

type TunnelLifecycleStore = HubStore & {
  refresh?: (
    input?: { workspaceId?: string; projectId?: string },
    options?: {
      sections?: HubStoreHydrationFacetName[];
      requiredSections?: HubStoreHydrationFacetName[];
      degradeOnError?: boolean;
      hydrationBudgetMs?: number;
    }
  ) => Promise<unknown>;
  syncFromDisk?: () => void;
  flush?: () => Promise<void>;
};

async function refreshTunnelStore(store: HubStore, scope: TunnelScope, toolName: string, args: Record<string, unknown>): Promise<void> {
  const lifecycle = store as TunnelLifecycleStore;
  const requirements = toolName === "hub_read_context_resource"
    ? resolveContextReadRequirements({ mode: "resource", rel: parseContextFrameResourceUri(
        typeof args.uri === "string" ? args.uri : "").rel.rel })
    : ["hub_get_context", "hub_get_context_frame", "hub_session_start"].includes(toolName)
      ? toolName === "hub_session_start"
        ? resolveContextReadRequirements({ mode: "bootstrap" })
        : resolveContextReadRequirements()
      : undefined;
  if (lifecycle.refresh) {
    await lifecycle.refresh(
      { workspaceId: scope.workspaceId, projectId: scope.projectId },
      requirements ? contextReadHydrationOptions(requirements) : { sections: hydrationSectionsForMcpTool(toolName, args) }
    );
  } else if (requirements) {
    // Local primary stores deliberately do not expose refresh(): context reads may
    // catch up peer commits here without changing governed invocation phase isolation.
    lifecycle.syncFromDisk?.();
  }
  if (requirements) enforceContextReadRequirements(store.snapshot(), requirements, store.capabilities.backendKind, scope);
}

async function flushTunnelStore(store: HubStore): Promise<void> {
  const lifecycle = store as TunnelLifecycleStore;
  if (lifecycle.flush) await lifecycle.flush();
}

function tunnelIntakeResponse(result: IntakeObservationResult, key: "note" | "issue") {
  if (result.audit.status === "recorded") {
    return { [key]: result.note, receipt: result.audit.receipt };
  }
  const markerFailurePrefix = "pending audit marker persistence failed: ";
  const markerFailed = result.audit.reason.startsWith(markerFailurePrefix);
  const reason = markerFailed
    ? result.audit.reason.slice(markerFailurePrefix.length)
    : result.audit.reason;
  return {
    [key]: result.note,
    receipt: null,
    warning:
      `${key} persisted; receipt append failed: ${reason}; ` +
      (markerFailed
        ? "pending audit marker persistence also failed; reconciliation discovery is not confirmed."
        : "pending audit marker retained for `scratchpad reconcile-audits`.")
  };
}

function scopedContextInput(
  args: Record<string, unknown>,
  scope: TunnelScope,
  framePurpose: ContextFramePurpose
): ContextBundleInput & { externalMemory?: boolean } {
  return {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId,
    surface: scope.surface,
    framePurpose,
    goalId: nullableStr(args.goalId, "goalId"),
    sessionIntent: nullableStr(args.sessionIntent, "sessionIntent"),
    task: str(args.task),
    taskHint: str(args.taskHint),
    budget: retrievalBudget(args.budget),
    forceRefresh: bool(args.forceRefresh, "forceRefresh"),
    lifecycle: "session-start",
    limit: positiveSafeInt(args.limit, "limit"),
    collectionLimits: contextCollectionLimits(args.collectionLimits),
    // Same accepted values as the stdio schema (tools/context.ts memoryModeSchema).
    memoryMode: oneOf<MemoryMode>(args.memoryMode, "memoryMode", ["mem0", "wiki", "hybrid"]),
    // The tunnel compiles from the store and never runs the live external-memory search, so this
    // restricts nothing today; it is validated and carried so a live-search branch cannot ignore it.
    externalMemory: bool(args.noExternalMemory, "noExternalMemory") === true ? false : undefined,
    knownStateHash: str(args.knownStateHash)
  };
}

// The request wrapper prepares one shared context read before this compiler. Resolve
// tuning from that same current projection and avoid a second backend hydration.
async function compileTunnelContextBundle(store: HubStore, input: ContextBundleInput): Promise<ContextBundle> {
  const tunedInput = { ...input, tuning: input.tuning ?? resolveContextReadTuning(store.snapshot(), input.workspaceId) };
  const ctxStore = store as HubStore & { getContextFromSnapshotAsync?: (i: ContextBundleInput) => Promise<ContextBundle> };
  return ctxStore.getContextFromSnapshotAsync ? await ctxStore.getContextFromSnapshotAsync(tunedInput) : store.getContext(tunedInput);
}

function scopedReceiptInput(args: Record<string, unknown>, scope: TunnelScope): Record<string, unknown> {
  return {
    ...args,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId,
    surface: scope.surface
  };
}

function withWireEnrichment(result: Record<string, any>, wireEnrichment: unknown): Record<string, any> {
  return { ...result, enrichment: wireEnrichment };
}

export async function invokeGovernedTransportTool(input: {
  store: HubStore;
  scope: {
    workspaceId: string;
    projectId?: string;
    actorId: string;
    surface: AgentSurface;
  };
  args: Record<string, any>;
  capabilities: TransportCapabilitySet;
}): Promise<any> {
  const { store, scope, args, capabilities } = input;
  const identity = normalizePublicInvocationIdentity(args);
  const targetTool = identity.kind === "catalog"
    ? resolveToolForScope(store.snapshot(), scope.workspaceId, scope.projectId, identity.toolName)
    : undefined;
  const dependencies = transportInvocationDependencies(capabilities, {
    // A configured Composio adapter may own its API key (the stdio REST adapter
    // does). Absence of a transport vault resolver must not erase that separate,
    // explicitly configured adapter capability.
    allowAdapterOwnedCredential: identity.kind === "resume" || targetTool?.provider === "composio"
  });
  const enrichment = parseToolEnrichmentRequest(args.enrichment, { allowFalse: false });

  if (identity.kind === "resume") {
    const resumed = await invokeToolThroughHub({
      store,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      surface: scope.surface,
      resumeHandle: identity.resumeHandle,
      ...dependencies
    });
    if (resumed.status !== "resumed") {
      return withLocalMcpFailureProvenance(resumed, {
        receiptId: resumed.finalReceiptId
          ?? resumed.decisionReceiptId
          ?? resumed.consumedReceiptId
          ?? resumed.reservationReceiptId
          ?? resumed.requestReceiptId,
        receiptReferences: {
          requestReceiptId: resumed.requestReceiptId,
          decisionReceiptId: resumed.decisionReceiptId,
          consumedReceiptId: resumed.consumedReceiptId,
          reservationReceiptId: resumed.reservationReceiptId,
          finalReceiptId: resumed.finalReceiptId
        }
      });
    }
    const resumedEnrichment = args.enrichment === undefined && resumed.decision === "executed"
      ? summarizeEnrichmentEnvelope(resumed.enrichment)
      : resumed.enrichment;
    return withLocalMcpFailureProvenance(
      { ...resumed, enrichment: resumedEnrichment },
      { receipt: resumed.receipt, approvalReceipt: resumed.approvalReceipt }
    );
  }

  const authoredInvocation = {
    store,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    actorId: scope.actorId,
    surface: scope.surface,
    sessionId: str(args.sessionId),
    runId: str(args.runId),
    toolInput: args.toolInput,
    approvalId: str(args.approvalId),
    idempotencyKey: optionalString(args.idempotencyKey, "idempotencyKey"),
    executorBackend: str(args.executorBackend) as ToolExecutorBackend | undefined,
    enrichment,
    inspection: args.inspection as ToolInspectionOptions | undefined,
    usage: coerceReceiptUsageReport(args.usage),
    entityRefs: args.entityRefs as EntityRef[] | undefined,
    hostTransport: identity.hostTransport,
    hostTransportTtlMs: identity.hostTransportTtlMs,
    ...dependencies
  };
  const result = identity.kind === "catalog"
    ? await invokeToolThroughHub({ ...authoredInvocation, toolName: identity.toolName })
    : await invokeToolThroughHub({
        ...authoredInvocation,
        ...(identity.connectionRef ? { connectionRef: identity.connectionRef } : {}),
        providerToolName: identity.providerToolName
      });
  const wireEnrichment = args.enrichment === undefined && result.decision === "executed"
    ? summarizeEnrichmentEnvelope(result.enrichment)
    : result.enrichment;
  const wireResult = withWireEnrichment(result, wireEnrichment);
  return withLocalMcpFailureProvenance(
    wireResult,
    { receipt: result.receipt, approvalReceipt: result.approvalReceipt }
  );
}

// P2.R1 audit (Context Economics): this tunnel dispatch is an independent handler map
// keyed by call.name (via invokeToolThroughHub) — it does NOT go through the stdio
// McpServer's registerTool/materializeTool path. So the lazy-load tool deferral (the eager
// BOOTSTRAP_TOOLS set, the rest behind hub_load_tools) is a STDIO/ListTools-surface property
// only; over the HTTP tunnel every tool with a handler below stays callable regardless of stdio
// load state. That asymmetry is intended — the token-reduction claim is scoped to the stdio
// manifest, not the OAuth tunnel, which is accessed per-request rather than via a manifest.
async function dispatchTunnelTool(
  store: HubStore,
  call: TunnelToolCall,
  scope: TunnelScope,
  capabilities: TransportCapabilitySet,
  hostCommandAdapter?: HostCommandRuntimeAdapterV0,
  legacyContextBundleEnabled = false
): Promise<unknown> {
  // Stdio registers hub_get_context only behind SERAI_ENABLE_LEGACY_CONTEXT_BUNDLE (index.ts,
  // tools/context.ts). With the flag off the retired bundle is not a tunnel tool either, and it
  // is refused with the same answer as any other name the tunnel does not serve.
  if (call.name === "hub_get_context" && !legacyContextBundleEnabled) {
    throw unsupportedTunnelToolError(call.name);
  }

  const handler = Object.hasOwn(TUNNEL_TOOL_HANDLERS, call.name) ? TUNNEL_TOOL_HANDLERS[call.name] : undefined;
  if (!handler) throw unsupportedTunnelToolError(call.name);
  return handler({ store, call, scope, capabilities, hostCommandAdapter });
}

type TunnelToolHandlerInput = {
  store: HubStore;
  call: TunnelToolCall;
  scope: TunnelScope;
  capabilities: TransportCapabilitySet;
  hostCommandAdapter?: HostCommandRuntimeAdapterV0;
};

// The handlers ARE the callable inventory. No separately maintained switch-name list.
const TUNNEL_TOOL_HANDLERS: Record<string, (input: TunnelToolHandlerInput) => Promise<unknown>> = {
  hub_read_context_resource: async ({ store, call, scope }) => {
const args = call.arguments;
const { workspaceId, projectId, actorId } = scope;
const parsed = parseContextFrameResourceUri(typeof args.uri === "string" ? args.uri : "");
const maxTokens = positiveIntAtMost(args.maxTokens, "maxTokens", CONTEXT_CONTINUATION_MAX_TOKENS);
const offset = nonNegativeInt(args.offset, "offset");
if (offset !== undefined && !Number.isSafeInteger(offset))
    throw toolInputError("offset must be a nonnegative safe integer.");
if (args.expectedContentHash !== undefined && (typeof args.expectedContentHash !== "string" || !/^[a-f0-9]{64}$/.test(args.expectedContentHash))) {
    throw toolInputError("expectedContentHash must be a SHA-256 digest.");
}
const tuning = resolveContextReadTuning(store.snapshot(), workspaceId);
// refreshTunnelStore prepared the shared narrow resource diet. Gate purpose skips
// retrieval/provider work and resolves all visible rows through the existing compiler.
const bundle = buildContextBundle(store.snapshot(), {
    workspaceId, projectId, actorId, surface: scope.surface,
    lifecycle: oneOf(args.lifecycle, "lifecycle", soulInjectionLifecycles) ?? "session-start",
    goalId: nullableStr(args.goalId, "goalId"),
    sessionIntent: nullableStr(args.sessionIntent, "sessionIntent"),
    task: str(args.task),
    framePurpose: "gate",
    tuning
}, { skillResourceId: parsed.rel.kind === "skill" ? parsed.rel.skillId : undefined });
const compiledResource = benchTraceCaptureEnabled() && contextResourceIsAvailable(bundle, parsed.rel.rel)
    ? resolveContextFrameResourceFromBundle(bundle, parsed.rel.rel, tuning)
    : {};
let resource: ReturnType<typeof resolveContextContinuationFromBundle>;
try {
    resource = resolveContextContinuationFromBundle(bundle, {
        requestedSnapshotId: parsed.contextSnapshotId,
        rel: parsed.rel.rel,
        expectedContentHash: args.expectedContentHash as string | undefined,
        offset, maxTokens, tuning, served: "live",
        measureTokens: payload => countTokens(JSON.stringify(redactAgentVisibleValue({ ok: true, surface: scope.surface, result: withMcpFailureEnvelope(payload) })), "mixed")
    });
}
catch (error) {
    if (error instanceof ContextContinuationInvalidatedError)
        return withTunnelContextDelivery(error.response, bundle, {});
    throw error;
}
const result = withTunnelContextDelivery(resource, bundle, compiledResource);
const safe = redactAgentVisibleValue(result);
return safe && typeof safe === "object" && !Array.isArray(safe)
    ? copyContextDeliverySource(result, safe)
    : safe;
},
  hub_search_memories: async ({ store, call, scope }) => {
    const args = call.arguments;
    return readNativeMemories(store, scope, "search", args);
  },
  hub_list_memories: async ({ store, call, scope }) => {
    const args = call.arguments;
    return readNativeMemories(store, scope, "list", args);
  },
  hub_get_context: async ({ store, call, scope }) => {
    const args = call.arguments;
    const input: ContextBundleInput = {
    ...scopedContextInput(args, scope, "boot"),
    framePurpose: undefined,
    knownStateHash: undefined,
    eventName: oneOf(args.eventName, "eventName", HOOK_EVENT_NAMES),
    lifecycle: oneOf(args.lifecycle, "lifecycle", soulInjectionLifecycles) ?? "session-start"
    };
    const bundle = await compileTunnelContextBundle(store, input);
    return withTunnelContextDelivery(bundle, bundle, bundle);
  },
  hub_get_context_frame: async ({ store, call, scope, hostCommandAdapter }) => {
    const args = call.arguments;
    const { workspaceId, projectId, actorId } = scope;
    const framePurpose = contextFramePurpose(args.framePurpose, "boot");
    const maxFrameTokens = positiveSafeInt(args.maxFrameTokens, "maxFrameTokens");
    // Judged before the compile, like every other frame input: a caller mistake costs no build.
    const include = contextFrameIncludes(args.include);
    const facetHashes = knownFacetHashes(args.knownFacetHashes);
    const tuning = resolveContextReadTuning(store.snapshot(), workspaceId);
    const bundle = await compileTunnelContextBundle(store, { ...scopedContextInput(args, scope, framePurpose), tuning });
    const snapshot = store.snapshot();
    const frame = buildContextFrameFromBundle(bundle, {
    include,
    knownContractHash: str(args.knownContractHash),
    knownFacetHashes: facetHashes,
    maxFrameTokens,
    framePurpose,
    executorBackends: deriveExecutorBackendStatuses({
    hostCommandAdapter,
    allowHostExecution: snapshot.workspaces.find((workspace) => workspace.id === workspaceId)?.settings?.allowHostExecution === true,
    // The HTTP tunnel composition root builds no Composio adapter.
    composioAdapterAvailable: false
    }),
    tuning
    });
    const compact = bool(args.compact, "compact");
    const structuredFallback = !compact && maxFrameTokens !== undefined && frame.diagnostics.budget?.overBudget === true;
    const responseFrame = compact || structuredFallback
    ? renderCompactContextFrame(frame, framePurpose, tuning, structuredFallback ? maxFrameTokens : undefined, structuredFallback)
    : frame;
    // Only the frame the caller receives renders retrieval items; the compact card carries none.
    if (responseFrame === frame) persistRenderedContextArtifacts(store, bundle, frame);
    const receipt = store.appendReceipt(createReceipt({
    workspaceId,
    projectId,
    actorId,
    toolName: "hub_get_context_frame",
    riskLevel: "read",
    status: "executed",
    outputHash: sha256(responseFrame),
    input: scopedReceiptInput(args, scope)
    }));
    return withTunnelContextDelivery({ frame: responseFrame, receipt }, bundle, frame);
  },
  hub_session_start: async ({ store, call, scope, hostCommandAdapter }) => {
    const args = call.arguments;
    const { workspaceId, projectId, actorId } = scope;
    const framePurpose = contextFramePurpose(args.framePurpose, "boot");
    // Judged before the session identity and the compile, like the frame tool does.
    const include = contextFrameIncludes(args.include);
    const facetHashes = knownFacetHashes(args.knownFacetHashes);
    const session = ensureBootstrapSessionIdentity({
    id: str(args.sessionId),
    source: args.sessionId === undefined ? "none" : "flag"
    });
    const sessionId = session.id;
    // A hub-minted id is NOT caller correlation. Everything keyed to it (durable session rows,
    // intent bindings) must stay gated on a caller-supplied id, and every durable artifact that
    // carries the id also carries where it came from — otherwise a synthetic session is
    // indistinguishable from a real one for audit, funnel, and DB review.
    const callerSuppliedSessionId = session.source === "generated" ? undefined : sessionId;
    const sessionIdSource = session.source;
    const goalId = nullableStr(args.goalId, "goalId");
    const sessionIntent = nullableStr(args.sessionIntent, "sessionIntent");
    const sessionStartHookInput = {
    workspaceId,
    projectId,
    actorId,
    sessionId,
    surface: scope.surface,
    eventName: "SessionStart" as const,
    goalId,
    task: str(args.task),
    taskHint: str(args.taskHint),
    sessionIntent
    };
    const executionPlan = planHookEvaluation(store.snapshot(), sessionStartHookInput);
    const executionContext = createHookExecutionContext(
    executionPlan,
    resolveContextReadTuning(store.snapshot(), workspaceId)
    );
    if (executionContext.tuning.kind !== "resolved") {
    throw new Error("HTTP SessionStart execution plan did not resolve tuning.");
    }
    const tuning = executionContext.tuning.value;
    const contextInput = { ...scopedContextInput(args, scope, framePurpose), tuning };
    const contextBuild = await runSessionStartContextWithDeadline((signal) =>
    compileTunnelContextBundle(store, { ...contextInput, signal }));
    if (contextBuild.status === "timeout") return {
    error: "session_start_deadline_exceeded",
    degraded: true,
    phase: "context_build",
    timeoutMs: contextBuild.timeoutMs,
    retry: "hub_get_context_frame"
    };
    const bundle = contextBuild.value;
    const snapshot = store.snapshot();
    const maxFrameTokens = positiveSafeInt(args.maxFrameTokens, "maxFrameTokens");
    const frame = buildContextFrameFromBundle(bundle, {
    include,
    knownContractHash: str(args.knownContractHash),
    knownFacetHashes: facetHashes,
    maxFrameTokens,
    framePurpose,
    executorBackends: deriveExecutorBackendStatuses({
    hostCommandAdapter,
    allowHostExecution: snapshot.workspaces.find((workspace) => workspace.id === workspaceId)?.settings?.allowHostExecution === true,
    // The HTTP tunnel composition root builds no Composio adapter.
    composioAdapterAvailable: false
    }),
    tuning
    });
    const responseFrame = maxFrameTokens !== undefined &&
    (frame.diagnostics.budget?.overBudget || (frame.diagnostics.wireTokens ?? 0) > maxFrameTokens)
    ? renderCompactContextFrame(frame, framePurpose, tuning, maxFrameTokens, true)
    : frame;
    // Only the frame the caller receives renders retrieval items; the compact card carries none.
    if (responseFrame === frame) persistRenderedContextArtifacts(store, bundle, frame);
    const hubAdoptionNow = new Date();
    const windowAuthorityCounts = await resolveSessionStartHubAdoptionWindowAuthorityCounts(
    store,
    { workspaceId, projectId },
    { now: hubAdoptionNow }
    );
    const bootstrapDiagnostics = bootstrapDiagnosticsFromContext(bundle, frame);
    const hook = evaluateHookEventFromBundle(snapshot, {
    ...sessionStartHookInput,
    tuning
    }, bundle, {
    plan: executionPlan,
    hubAdoptionNow,
    ...(windowAuthorityCounts ? { windowAuthorityCounts } : {})
    });
    hook.event.metadata = {
    ...(hook.event.metadata ?? {}),
    bootstrapDiagnostics,
    sessionIdSource
    };
    if (hook.receipt) {
    hook.receipt.metadata = {
    ...(hook.receipt.metadata ?? {}),
    bootstrapDiagnostics,
    sessionIdSource
    };
    }
    // Transport parity with the stdio twin (tools/context.ts): the tunnel returns the frame, so
    // the frame IS this transport's hint channel. Finalize against the frame's REAL delivered set
    // (a trimmed frame delivers fewer hints than were selected) so offers are minted only for
    // hints the caller can actually see. No blind `{channels:{}}` stamp: an observation-free
    // finalize would record every selected hint as dropped and poison deliverySurvival.
    finalizeSkillHintDeliveryOnHookEvaluation(hook, {
    channels: {
    "context-frame": {
    deliveredSkillIds: responseFrame === frame
    ? frame.diagnostics.skillHintPlan?.deliveredSkillIds ?? frame.untrustedEvidence.map((hint) => hint.skillId)
    : [],
    ...(responseFrame !== frame || frame.diagnostics.skillHintPlan?.droppedReason
    ? { dropReason: responseFrame !== frame ? "budget" : frame.diagnostics.skillHintPlan!.droppedReason }
    : {})
    }
    }
    });
    persistHookEvaluationOnHostStore({
    store,
    evaluation: hook,
    workspaceId,
    projectId,
    actorId,
    surface: scope.surface,
    sessionId,
    materializeWarRoom: true,
    transport: "mcp",
    tuning
    });
    await flushTunnelStore(store);
    // M4: bind an explicit session intent only when the CALLER supplied the session. Binding a
    // hub-minted id writes a durable session row plus a `hub_set_session_intent` write receipt
    // keyed to a UUID nothing will ever read again (the effective-intent read path is
    // actor-scoped, not session-scoped).
    if (sessionIntent !== undefined && callerSuppliedSessionId) {
    store.setSessionIntentState({
    workspaceId,
    projectId,
    actorId,
    sessionId: callerSuppliedSessionId,
    intent: storedSessionIntentFromValue(sessionIntent, new Date().toISOString())
    });
    }
    const agentFirst = resolveAgentFirstContract({
    surface: scope.surface,
    actorId,
    projectId,
    knownAgentFirstHash: str(args.knownAgentFirstHash),
    knownContractHash: str(args.knownContractHash),
    typedScorerEnabled: workspaceJevScorerEnabled(store.snapshot(), workspaceId)
    });
    const recommendedToolSets = buildRecommendedToolSets(
    snapshot,
    { workspaceId, projectId, actorId },
    Object.fromEntries(tunnelToolExposure(false).callableTools.map((name) => [name, HUB_TOOL_DOMAIN_MAP[name] ?? "invocations"]))
    );
    const receipt = store.appendReceipt(createReceipt({
    workspaceId,
    projectId,
    actorId,
    sessionId,
    toolName: "hub_session_start",
    riskLevel: "read",
    status: "executed",
    outputHash: sha256({ contractHash: frame.contractHash, stateHash: frame.stateHash, decision: hook.decision }),
    // Audit honesty: hash the caller's LITERAL request. A hub-minted id is recorded
    // out-of-band in metadata so re-hashing the client payload still reproduces inputHash.
    input: scopedReceiptInput(args, scope),
    metadata: { bootstrapDiagnostics, sessionId, sessionIdSource }
    }));
    // Transport parity with the stdio twin: `recommendedToolSets` rides the same response as
    // the frame, so when the caller sets `maxFrameTokens` it is charged against the SAME
    // budget with the SAME estimator, and the trim lands in `frame.diagnostics.budget`.
    // Without this the tunnel kept the trim lie the stdio path no longer has.
    return withTunnelContextDelivery(applyRecommendedToolSetsWireBudget({
    agentFirst,
    session,
    identity: {
    actor: bundle.actor,
    actorAccess: bundle.actorAccess,
    contract: bundle.connectionContract
    },
    frame: responseFrame,
    ...(responseFrame !== frame ? {
    frameFallback: {
    reason: frame.diagnostics.budget?.overBudget
    ? "structured-frame-floor-exceeds-maxFrameTokens"
    : "diagnostics-envelope-exceeds-maxFrameTokens",
    requestedMaxFrameTokens: maxFrameTokens,
    structuredBodyTokens: frame.diagnostics.bodyTokens
    }
    } : {}),
    sessionStart: {
    decision: hook.decision,
    reason: hook.reason,
    contextSnapshotId: hook.contextSnapshotId,
    contractHash: hook.contractHash,
    stateHash: hook.stateHash,
    suggestedContextCall: hook.suggestedContextCall,
    bootstrapDiagnostics
    },
    recommendedToolSets,
    receipt,
    scratchpad: scratchpadSessionStartNote({
    transport: "mcp",
    ...(bundle.testingStage ? { testingStage: bundle.testingStage } : {})
    }),
    ...(bundle.testingStage ? { testingStage: bundle.testingStage } : {})
    }), bundle, frame);
  },
  hub_invoke_tool: async ({ store, call, scope, capabilities }) => {
    const args = call.arguments;
    return await invokeGovernedTransportTool({
      store,
      scope,
      args: {
        ...args,
        inspection: inspectionOptions(args.inspection)
      },
      capabilities
    });
  },
  hub_invoke_host_command: async ({ store, call, scope, hostCommandAdapter }) => {
    const args = call.arguments;
    assertClosedHostCommandHttpInput(args);
    const invocation = parseHostCommandInvocationInput(args);
    return await invokeGovernedHostCommand({
      store,
      scope,
      ...("request" in invocation
        ? { request: invocation.request }
        : { resumeHandle: invocation.resumeHandle }),
      sessionId: str(args.sessionId),
      runId: str(args.runId),
      idempotencyKey: optionalString(args.idempotencyKey, "idempotencyKey"),
      adapter: hostCommandAdapter
    });
  },
  hub_report_tool_issue: async ({ store, call, scope }) => {
    const args = call.arguments;
    const { workspaceId, projectId, actorId } = scope;
    if (!isScratchpadEnabled()) {
      throw new Error("Scratchpad is disabled (SERAI_SCRATCHPAD_ENABLED=0). Set it to 1 or unset it to report tool issues.");
    }
    const toolName = str(args.toolName);
    if (!toolName) throw new Error("hub_report_tool_issue requires a non-empty toolName.");
    const report = str(args.report);
    if (!report) throw new Error("hub_report_tool_issue requires a non-empty report.");
    const severity = oneOf(args.severity, "severity", ["low", "medium", "high"] as const);
    const result = await intakeObservation({
      dataset: store.snapshot(),
      repository: {
        intakeScratchpadNote: (request) => store.intakeScratchpadNote(request),
        appendScratchpadNote: (record) => store.appendScratchpadNote(record),
        appendReceipt: (receipt) => store.appendReceipt(receipt),
        flush: () => flushTunnelStore(store)
      },
      workspaceId,
      projectId,
      actorId,
      surface: scope.surface
    }, {
      body: report,
      toolName,
      severity,
      sessionId: str(args.sessionId),
      idempotencyKey: optionalString(args.idempotencyKey, "idempotencyKey"),
      metadata: plainObject(args.metadata, "metadata")
    }, { face: "tool-issue" });
    return tunnelIntakeResponse(result, "issue");
  },
  hub_list_recipes: async ({ store, scope }) => {
    const { workspaceId, projectId, actorId } = scope;
    const dataset = store.snapshot();
    return {
      recipes: listRecipes(dataset, { workspaceId, projectId }).map((recipe) => {
        const version = currentRecipeVersion(dataset, recipe);
        const readiness = version
          ? buildRecipeReadiness({
              dataset,
              workspaceId,
              projectId,
              actorId,
              surface: scope.surface,
              manifest: version.manifest
            })
          : undefined;
        return {
          id: recipe.id,
          slug: recipe.slug,
          title: recipe.title,
          status: recipe.status,
          currentVersionId: recipe.currentVersionId,
          version: version?.versionNumber,
          readiness: readiness?.status
        };
      })
    };
  },
  hub_validate_recipe: async ({ store, call }) => {
    const args = call.arguments;
    // Stdio: `format: z.enum(["json", "yaml"]).optional().default("json")`. Only omission asks
    // for the default; an empty string, another case and a non-string are refused like "toml".
    const format = oneOf(args.format, "format", ["json", "yaml"] as const) ?? "json";
    // Stdio: `source: z.string().optional()`, then exactly one of manifest / source. A present
    // value counts even when it is empty or null, so an empty source is the selected
    // representation (and fails to parse) rather than a silent fall-through to the manifest.
    if (args.source !== undefined && typeof args.source !== "string") {
      throw toolInputError("source must be a string.");
    }
    if ((args.source === undefined) === (args.manifest === undefined)) {
      throw toolInputError("hub_validate_recipe requires exactly one of manifest or source.");
    }
    const manifest = args.source !== undefined ? parseRecipeManifestProjection(args.source, format) : args.manifest;
    return store.validateRecipe({ manifest });
  },
  hub_plan_recipe_run: async ({ store, call, scope, capabilities }) => {
    const args = call.arguments;
    const { workspaceId, projectId } = scope;
    const enrichment = parseToolEnrichmentRequest(args.enrichment, { allowFalse: false });
    const targetTool = resolveToolForScope(store.snapshot(), workspaceId, projectId, "hub.plan_recipe_run");
    return await invokeGovernedTransportTool({
      store,
      scope,
      capabilities,
      args: {
        sessionId: str(args.sessionId),
        runId: str(args.runId),
        toolName: "hub.plan_recipe_run",
        toolInput: normalizeGovernedMcpToolInput(targetTool?.inputSchema, {
          projectId,
          surface: scope.surface,
          sessionId: str(args.sessionId),
          recipeId: str(args.recipeId),
          slug: str(args.slug),
          versionId: str(args.versionId),
          paramValues: plainObject(args.paramValues, "paramValues"),
          idempotencyKey: optionalString(args.idempotencyKey, "idempotencyKey")
        }),
        approvalId: str(args.approvalId),
        idempotencyKey: optionalString(args.idempotencyKey, "idempotencyKey"),
        enrichment,
        inspection: inspectionOptions(args.inspection)
      }
    });
  },
  hub_war_room_snapshot: async ({ store, call, scope }) => {
    const args = call.arguments;
    const { workspaceId, projectId, actorId } = scope;
    // War-room snapshots are inherently project-scoped. R4: rather than silently
    // defaulting an absent projectId to the demo project, fail closed and require it.
    if (!projectId) {
      throw new Error("hub_war_room_snapshot requires a projectId.");
    }
    const maxEvents = positiveIntAtMost(args.maxEvents, "maxEvents", TUNNEL_WAR_ROOM_MAX_EVENTS);
    const sinceSequence = nonNegativeInt(args.sinceSequence, "sinceSequence");
    const dataset = store.snapshot();
    const snapshot = buildWarRoomSnapshot(dataset, {
      workspaceId,
      projectId,
      sinceSequence,
      maxEvents
    });
    const viewer = resolveResourceViewer(dataset, workspaceId, actorId, { projectId });
    return redactWarRoomSnapshotForViewer(snapshot, viewer, { grants: dataset.resourceShareGrants });
  }
};

class UnsupportedTunnelToolError extends Error {
  constructor(name: string) {
    super(`Unknown or unsupported tunnel tool: ${name}`);
    this.name = "UnsupportedTunnelToolError";
  }
}

function unsupportedTunnelToolError(name: string): Error {
  return new UnsupportedTunnelToolError(name);
}

/** Public runtime exposure, derived from dispatch keys rather than the stdio catalog. */
export function tunnelToolExposure(enableLegacyContextBundle = false) {
  const callableTools = Object.keys(TUNNEL_TOOL_HANDLERS)
    .filter((name) => enableLegacyContextBundle || name !== "hub_get_context")
    .sort();
  return {
    kind: "http-tunnel" as const,
    callableTools,
    manifestRevision: toolSchemaRevision("transport:http-tunnel", { callableTools }),
    permissionCheck: "not_evaluated" as const,
    genericCatalogRoute: { tool: "hub_invoke_tool", toolNameField: "toolName", inputField: "toolInput" },
    guidance: "Only callableTools are direct tunnel operations. Catalog tools use hub_invoke_tool with their catalog name. Stdio domain loading does not add tunnel routes. Direct tunnel JSON Schemas are not published by this endpoint."
  };
}

// Read per handler, not from server-context.ts: this module must stay free of that import (see
// runExclusiveOnStore above). The same variable, and the same "1", gate the stdio registration.
function legacyContextBundleEnabledFromEnv(): boolean {
  return process.env.SERAI_ENABLE_LEGACY_CONTEXT_BUNDLE === "1";
}

export interface TunnelMcpHandlerOptions {
  store: HubStore;
  config?: TunnelOAuthConfig;
  surface?: AgentSurface;
  transportCapabilities?: TransportCapabilitySet;
  hostCommandAdapter?: HostCommandRuntimeAdapterV0;
  /**
   * Serve the retired hub_get_context bundle. Defaults to the deployment's
   * SERAI_ENABLE_LEGACY_CONTEXT_BUNDLE=1 opt-in, the same switch that registers it on stdio.
   * Set by the embedding process only; nothing in a request can turn it on.
   */
  enableLegacyContextBundle?: boolean;
}

export function createTunnelMcpHandler(
  options: TunnelMcpHandlerOptions
): (request: TunnelHttpRequest) => Promise<TunnelHttpResponse> {
  const config = options.config ?? resolveTunnelOAuthConfig();
  const surface = options.surface ?? MANAGED_AGENT_SURFACE;
  const transportCapabilities = options.transportCapabilities ?? createHttpTunnelTransportCapabilities();
  const legacyContextBundleEnabled = options.enableLegacyContextBundle ?? legacyContextBundleEnabledFromEnv();
  return async (request: TunnelHttpRequest): Promise<TunnelHttpResponse> => {
    const auth = validateTunnelOAuth(headerValue(request.headers, "authorization"), config);
    if (!auth.ok) {
      return {
        status: auth.status,
        body: {
          error: auth.error,
          ...buildMcpFailureEnvelope(auth.error, {
            code: "TUNNEL_AUTH_REJECTED",
            message: auth.error
          })
        }
      };
    }
    const call = readToolCall(request.body);
    if (!call) {
      const error = "Expected { tool, input } or a JSON-RPC tools/call request.";
      return {
        status: 400,
        body: {
          error,
          ...buildMcpFailureEnvelope(error, { code: "MALFORMED_REQUEST_BODY", message: error })
        }
      };
    }
    // H13: serialize the store-touching lifecycle (refresh -> dispatch -> flush) per store
    // INSTANCE against the same in-process mutex the stdio path uses, so a concurrent stdio or
    // tunnel call on the shared runtime singleton cannot swap the in-memory snapshot mid-call
    // and corrupt the WORM receipt chain. OAuth validation and body parsing above touch no
    // store state, so they stay outside the lock.
    return runExclusiveOnStore(options.store, async () => {
      let needsFlush = false;
      try {
        const preliminaryScope = resolveTunnelScopeBinding(call.arguments, auth.principal, surface);
        // JWT calls share the same durable enrollment/actor resolver as stdio.
        // HTTP project values remain request-selected and fail closed for
        // project-scoped, projectless actors before tenant hydration or side effects.
        const scope: TunnelScope = auth.principal.authMode === "jwt" && auth.principal.claims
          ? await resolveEffectiveMcpScope({
              store: options.store,
              claims: auth.principal.claims,
              request: {
                workspaceId: str(call.arguments.workspaceId),
                projectId: str(call.arguments.projectId),
                actorId: str(call.arguments.actorId)
              },
              projectSource: "request",
              surface
            })
          : preliminaryScope;
        await refreshTunnelStore(options.store, scope, call.name, call.arguments);
        needsFlush = true;
        // Recheck after refresh as a TOCTOU guard: the shared resolver is the
        // mandatory pre-refresh authority, while this snapshot check catches an
        // actor or role revoked by the refresh that just completed.
        assertTunnelActorBinding(options.store, scope, auth.principal);
        const result = await dispatchTunnelTool(options.store, call, scope, transportCapabilities, options.hostCommandAdapter, legacyContextBundleEnabled);
        needsFlush = false;
        await flushTunnelStore(options.store);
        const classifiedResult = withMcpFailureEnvelope(result);
        const failure = isHubErrorEnvelope(classifiedResult) ? hubFailureProjection(classifiedResult) : {};
        const projectedResult = isHubErrorEnvelope(classifiedResult) ? { ...classifiedResult, ...failure } : classifiedResult;
        const response: TunnelHttpResponse = copyContextDeliverySource(result, {
          status: 200,
          body: { ok: true, surface,
            ...(call.name === "hub_session_start" ? { transport: tunnelToolExposure(legacyContextBundleEnabled) } : {}),
            result: projectedResult, ...failure }
        });
        if (benchTraceCaptureEnabled() && TUNNEL_CONTEXT_OUTPUT_KINDS[call.name]) tunnelDeliveryScopes.set(response, {
          scope, toolName: call.name, sessionRef: str(call.arguments.sessionId) ?? str(call.arguments.runId)
        });
        return response;
      } catch (error) {
        // The tunnel boundary sanitizes like the stdio one, but a generic body told the
        // caller to "check server logs" while naming no findable line — the stdio path
        // has carried a correlating `diagnosticRef` since G066 and this one did not.
        // Mint the ref only when the message is non-actionable: a public error already
        // names its own cause, and an unconditional ref would be noise.
        const errorMessage = sanitizeMcpErrorForAgent(error);
        const diagnosticRef = errorMessage === GENERIC_MCP_TOOL_ERROR ? randomUUID() : undefined;
        logRawMcpToolError(
          diagnosticRef ? `tunnel:${call.name} diagnosticRef=${diagnosticRef}` : `tunnel:${call.name}`,
          error
        );
        if (needsFlush) {
          try {
            await flushTunnelStore(options.store);
          } catch (flushError) {
            // alwaysInternal: the flush message is always generic, so it always needs a ref.
            const flushRef = randomUUID();
            logRawMcpToolError(`tunnel:${call.name}:flush diagnosticRef=${flushRef}`, flushError);
            const flushMessage = sanitizeMcpErrorForAgent(flushError, { alwaysInternal: true });
            return {
              status: 400,
              body: {
                error: flushMessage,
                diagnosticRef: flushRef,
                ...buildMcpFailureEnvelope(flushError, {
                  code: "DURABLE_WRITE_UNCONFIRMED",
                  message: flushMessage,
                  diagnosticRef: flushRef,
                  retryable: true
                })
              }
            };
          }
        }
        return {
          status: 400,
          body: {
            ...(error instanceof UnsupportedTunnelToolError
              ? { transport: tunnelToolExposure(legacyContextBundleEnabled) } : {}),
            error: error instanceof HostCommandRuntimeUnavailableError
              ? `${errorMessage}: ${error.guidance}` : errorMessage,
            ...(diagnosticRef ? { diagnosticRef } : {}),
            ...buildMcpFailureEnvelope(error, {
              message: errorMessage,
              ...(error instanceof HostCommandRuntimeUnavailableError ? { recovery: error.guidance } : {}),
              ...(diagnosticRef ? { diagnosticRef } : {})
            }),
            ...(error instanceof HostCommandRuntimeUnavailableError
              ? { gate: error.gate, guidance: error.guidance } : {})
          }
        };
      }
    });
  };
}

// Real Node HTTP transport for in-perimeter deployment behind the Anthropic tunnel
// gateway. Delivery tests also exercise its actual response writer over local TCP.
export function startTunnelMcpServer(options: TunnelMcpHandlerOptions & { port: number; host?: string }): Server {
  const handle = createTunnelMcpHandler(options);
  const server = createServer((req, res) => {
    if (req.method !== "POST") {
      const error = "Use POST for the tunnel MCP transport.";
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({
        error,
        ...buildMcpFailureEnvelope(error, { code: "MALFORMED_REQUEST_BODY", message: error })
      }));
      return;
    }
    const chunks: Buffer[] = [];
    let bodyBytes = 0;
    req.on("data", (chunk: Buffer) => {
      if (req.destroyed) return;
      bodyBytes += chunk.length;
      if (bodyBytes > 2_000_000) {
        chunks.length = 0;
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (req.destroyed) return;
      // Decode once: a network chunk may end inside a UTF-8 code point.
      const raw = Buffer.concat(chunks, bodyBytes).toString("utf8");
      let body: unknown = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        const error = "Invalid JSON body.";
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({
          error,
          ...buildMcpFailureEnvelope(error, { code: "MALFORMED_REQUEST_BODY", message: error })
        }));
        return;
      }
      handle({ headers: req.headers as Record<string, string | string[] | undefined>, body })
        .then(async (response) => {
          const serialized = JSON.stringify(response.body);
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(response.status, { "content-type": "application/json" });
          if (await endTunnelResponse(res, serialized)) {
            await recordTunnelContextEmission(options.store, response, serialized);
          }
        })
        .catch((error) => {
          // alwaysInternal: the transport message is always generic, so it always needs a ref.
          const diagnosticRef = randomUUID();
          logRawMcpToolError(`tunnel:transport diagnosticRef=${diagnosticRef}`, error);
          if (res.headersSent || res.writableEnded || res.destroyed) {
            if (!res.destroyed) res.destroy();
            return;
          }
          const errorMessage = sanitizeMcpErrorForAgent(error, { alwaysInternal: true });
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({
            error: errorMessage,
            diagnosticRef,
            ...buildMcpFailureEnvelope(error, {
              code: "INTERNAL_ERROR",
              message: errorMessage,
              diagnosticRef
            })
          }));
        });
    });
  });
  server.listen(options.port, options.host);
  return server;
}
