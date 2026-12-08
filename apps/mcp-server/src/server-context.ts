import { requestedToolDomainMismatch } from "./tool-loader.js";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname as dirnamePath, join as joinPath, resolve as resolvePath } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { normalizeObjectSchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { JsonSchemaType, JsonSchemaValidator } from "@modelcontextprotocol/sdk/validation";
import { assertMcpActorOwner, authenticateMcpRequest } from "./auth.js";
import { validateLocalMcpEnrollmentIdentity } from "./agent-token-bootstrap.js";
import { GENERIC_MCP_TOOL_ERROR, HostCommandRuntimeUnavailableError, buildMcpFailureEnvelope, isMcpScopeMismatchError, logRawMcpToolError, sanitizeMcpErrorForAgent } from "./errors.js";
import { jsonResponse } from "./json-response.js";
import { withMcpMemoryEvidenceHint } from "./memory-evidence-hint.js";
import {
  HUB_CALL_UNSUPPORTED_FIELD_TOOLS,
  actionableHubCallValidationErrors,
  hasStrictPublicOperationInput,
  type McpInputFieldError
} from "./hub-call-input-repair.js";
import {
  deprecatedToolAliasFor,
  deprecatedToolAliasNames,
  registerDeprecatedToolAlias,
  withDeprecatedAliasNotice
} from "./tool-aliases.js";
// Leaf modules split out of this file (A-MCP-SERVER-CONTEXT-LEAVES); every name this
// module exported before still resolves from ./server-context.js.
export { attachWireDiagnostics, jsonResponse, type McpJsonResponseOptions } from "./json-response.js";
export {
  DEPRECATED_TOOL_ALIAS_REMOVE_AFTER,
  canonicalToolName,
  deprecatedToolAliasFor,
  deprecatedToolAliasNames,
  type DeprecatedToolAlias
} from "./tool-aliases.js";
import { resolveEffectiveMcpScope } from "./effective-scope.js";
import { mcpFreshnessPolicyFromEnv, snapshotMcpFreshnessTelemetry } from "./facet-freshness.js";
import { normalizeGovernedMcpToolInput } from "./governed-input.js";
import { mcpToolRefreshSections } from "./refresh-sections.js";
import { buildPublishedToolJsonSchema, publishToolSchema } from "./published-schema.js";
import { boundedToolChanges, pageToolContracts, staleToolSchema, toolContract, toolSchemaRevision } from "./tool-contract.js";
import {
  PROXY_TOOL_DOMAIN,
  generateProxyToolSpecs,
  invokeProxyTool,
  type ProxyToolSpec
} from "./proxy-tools.js";
import {
  applyMcpRepoBinding,
  mcpProcessUsesFilesystemScope,
  resolveMcpRepoBinding,
  resolveStdioMcpRepoScope,
  type BoundMcpRepoBinding
} from "./repo-binding.js";
import { createMem0ProviderAdapter, requestMem0Json } from "./mem0-provider-adapter.js";
import { BOOTSTRAP_TOOLS, HUB_TOOL_DOMAIN_MAP } from "./tool-domains.js";
import {
  HubToolLoader,
  availableTransportCapability,
  createTransportCapabilitySet,
  requireTransportCapabilities,
  transportInvocationDependencies,
  unavailableTransportCapability,
  type DeferredToolEntry,
  type ToolHandlerContext,
  type TransportCapabilitySet
} from "./tool-loader.js";
import { toolEffectFor, toolSettlementPolicyFor } from "./tool-effects.js";
import { applyRecommendedToolSetsWireBudget } from "./session-start-wire-budget.js";
import { deferMcpContextDelivery, withMcpContextDeliveryRequest } from "./context-delivery-stdio.js";
import {
  HOOK_EVENT_NAMES,
  LATENCY_SIGNAL_LOSS_REASONS,
  UnknownWorkspaceError,
  assertCurrentHubTokenActor,
  applyProductionLatencyCaptureDecision,
  appendMetricSnapshots,
  benchTraceCaptureEnabled,
  buildContextOutputDraft,
  captureContextDelivery,
  contextDeliverySource,
  copyContextDeliverySource,
  buildHostContextBundle,
  contextInputWantsExternalMemory,
  contextReadHydrationOptions,
  contextReadPreflightOptions,
  assertContextReadHydrationPlan,
  enforceContextReadRequirements,
  resolveContextReadRequirements,
  resolveContextReadRequirementsForInput,
  resolveContextReadTuning,
  resolveSourceLoadReadRequirements,
  parseContextFrameResourceUri,
  createComposioRestAdapter,
  createBufferingBenchTraceCollector,
  createEmptyDataset,
  currentLatencyTracer,
  createLatencyTracer,
  createRuntimeStore,
  DEFAULT_TUNING,
  demoDataset,
  evaluateSkillForge,
  goalStatuses,
  getDatasetHydrationDiagnostics,
  setDatasetHydrationDiagnostics,
  hubTokenAuthIsRequired,
  hydrationSectionsForCliCommand,
  hydrationSectionsForMcpTool,
  invokeToolThroughHub,
  InMemoryHubStore,
  listResolvedToolsForContext,
  proxyToolDescription,
  MEM0_BOOT_TIMEOUT_DEFAULT_MS,
  MEM0_CONTEXT_TIMEOUT_MS,
  mem0BootTimeoutMs,
  mem0DeadlineForFramePurpose,
  parseHarnessRunReport,
  parseMem0SearchHits,
  persistDroppedLatencySignalMetrics,
  persistContextArtifacts,
  persistSkillForgeEvaluationOnHostStore,
  resolveActorAccess,
  resolveAuthoritativeProductionLatencyCaptureDecision,
  resolveLatencyCaptureSampleRate,
  resolveMem0CredentialOnStore,
  resolveLocalVectorScorerFactory,
  resolveToolForScope,
  resolveWorkspaceTuning,
  recordDroppedLatencySignal,
  redactAgentVisibleJsonSchema,
  redactAgentVisibleValue,
  runWithLatencyTracer,
  runEventKinds,
  runStatuses,
  seatProfileEventTypes,
  seatProfileInjectionModes,
  seatProfileStatuses,
  seatProfileVisibilities,
  soulEventTypes,
  soulInjectionLifecycles,
  soulInjectionModes,
  soulStatuses,
  soulVisibilityValues,
  toolExecutorBackends,
  versionedResourceKinds
} from "@serai/core";
import type {
  AgentSurface,
  BenchContextOutputPayload,
  BenchTraceCollector,
  CompactionArtifactKind,
  ContextFrameInclude,
  ContextBundle,
  ContextReadRequirements,
  GoalStatus,
  HookEventName,
  HubTuning,
  HubStoreHydrationFacetName,
  InboundEventStatus,
  RunEventKind,
  RunStatus,
  SeatProfileEventType,
  SeatProfileInjectionMode,
  SeatProfileStatus,
  SeatProfileVisibility,
  SkillForgeFeedbackVerdict,
  SkillHintAnnCache,
  SkillHintAnnCacheEntry,
  SkillSignalKind,
  SoulEventType,
  SoulInjectionLifecycle,
  SoulInjectionMode,
  SoulStatus,
  SoulVisibility,
  ToolEnrichmentFacet,
  ToolEnrichmentFeedbackVerdict,
  ToolExecutorBackend,
  LatencyBudgetEnv,
  LatencyWriteTrackingOutcome,
  LatencyTracer,
  Mem0SearchHit,
  MemoryMode,
  McpLaunchBuildContract,
  RefreshHandle,
  SupabaseRefreshOptions,
  ListRunEventsInput,
  ToolInspectionOptions,
  ToolInspectorKind,
  TriggerKind,
  TriggerManagedBy,
  TriggerStatus,
  WorkflowScheduleTargetKind,
  HubDataset,
  HubStore,
  VersionedResourceKind
} from "@serai/core";
import { z } from "zod";
import type { ZodRawShape } from "zod";

// ---- spine: server, runtime store, helpers, schemas, registerTool/materializeTool,
//      invokeGovernedMcpTool, and the assert/persist helpers. Extracted verbatim from the
//      pre-split index.ts; every symbol is exported so the per-domain tool modules and the
//      thin entrypoint can import it (one-way: tools/* and index import from here, never back).

export const agentSurfaceSchema = z.enum([
  "mcp",
  "cli",
  "skill",
  "web",
  "codex",
  "claude-code",
  "chatgpt-desktop",
  "claude-desktop",
  "cursor",
  "hermes",
  "flowly",
  "openclaw",
  "claude-managed-agent"
]);


export const riskSchema = z.enum(["read", "write", "external", "destructive"]);

export const seatRoleSchema = z.enum(["owner", "admin", "editor", "operator", "viewer"]);

export const assignableSeatRoleSchema = z.enum(["admin", "editor", "operator", "viewer"]);

export const authInputSchema = { hubToken: z.string().optional() };

export const governedInvocationWithoutRunInputSchema = {
  approvalId: z.string().optional(),
  sessionId: z.string().optional(),
  idempotencyKey: z.string().optional()
};

export const governedInvocationInputSchema = {
  ...governedInvocationWithoutRunInputSchema,
  runId: z.string().optional()
};

export const integrationProviderSchema = z.enum(["composio", "mcp", "native", "manual"]);

export const gatedRiskSchema = z.enum(["write", "external", "destructive"]);

export const receiptStatusSchema = z.enum(["planned", "blocked", "executed", "failed"]);

export const contextSourceTypeSchema = z.enum(["obsidian-vault", "markdown-folder", "git-repo", "mcp-resource", "manual-upload"]);

export function composioAdapterFromEnv() {
  const apiKey = process.env.SERAI_COMPOSIO_API_KEY ?? process.env.COMPOSIO_API_KEY;
  return apiKey ? createComposioRestAdapter({ apiKey }) : undefined;
}

let stdioTransportCapabilities: TransportCapabilitySet | undefined;

function resolveStdioTransportCapabilities(): TransportCapabilitySet {
  if (stdioTransportCapabilities) return stdioTransportCapabilities;
  const composioAdapter = composioAdapterFromEnv();
  stdioTransportCapabilities = createTransportCapabilitySet({
    transport: "stdio",
    composioAdapter: composioAdapter
      ? availableTransportCapability(composioAdapter)
      : unavailableTransportCapability(
          "Neither SERAI_COMPOSIO_API_KEY nor COMPOSIO_API_KEY is configured for stdio."
        ),
    credentialResolver: unavailableTransportCapability(
      "The stdio composition root has not installed credential custody."
    )
  });
  return stdioTransportCapabilities;
}

export function configureStdioTransportCapabilities(capabilities: TransportCapabilitySet): void {
  if (capabilities.transport !== "stdio") {
    throw new Error(`Expected stdio transport capabilities, received ${capabilities.transport}.`);
  }
  stdioTransportCapabilities = capabilities;
}

let stdioHostCommandAdapter: import("@serai/core").HostCommandRuntimeAdapterV0 | undefined;

export function configureStdioHostCommandAdapter(
  adapter: import("@serai/core").HostCommandRuntimeAdapterV0 | undefined
): void {
  stdioHostCommandAdapter = adapter;
}

export function resolveStdioHostCommandAdapter(): import("@serai/core").HostCommandRuntimeAdapterV0 | undefined {
  return stdioHostCommandAdapter;
}

// Derived from the canonical HOOK_EVENT_NAMES tuple so the MCP input enum can
// never drift from the HookEventName type (dogfood-recon R6).
export const hookEventSchema = z.enum(HOOK_EVENT_NAMES);

export const runEventKindSchema = z.enum(runEventKinds as [RunEventKind, ...RunEventKind[]]);

export const runStatusSchema = z.enum(runStatuses as [RunStatus, ...RunStatus[]]);

export const toolExecutorBackendSchema = z.enum(toolExecutorBackends as [ToolExecutorBackend, ...ToolExecutorBackend[]]);

export const retrievalBudgetTierSchema = z.enum(["low", "medium", "high", "custom"]);

export const keyScopeSchema = z.enum(["workspace", "project", "context-source", "credential"]);

export const sensitivitySchema = z.enum(["public", "internal", "sensitive", "secret"]);

export const mcpTransportSchema = z.enum(["stdio", "http", "sse"]);

export const presenceStatusSchema = z.enum(["online", "idle", "offline"]);

export const soulInjectionModeSchema = z.enum(soulInjectionModes as [SoulInjectionMode, ...SoulInjectionMode[]]);

export const soulInjectionLifecycleSchema = z.enum(soulInjectionLifecycles as [SoulInjectionLifecycle, ...SoulInjectionLifecycle[]]);

export const soulStatusSchema = z.enum(soulStatuses as [SoulStatus, ...SoulStatus[]]);

export const goalStatusSchema = z.enum(goalStatuses as [GoalStatus, ...GoalStatus[]]);

export const soulVisibilitySchema = z.enum(soulVisibilityValues as [SoulVisibility, ...SoulVisibility[]]);

export const soulEventTypeSchema = z.enum(soulEventTypes as [SoulEventType, ...SoulEventType[]]);

export const seatProfileStatusSchema = z.enum(seatProfileStatuses as [SeatProfileStatus, ...SeatProfileStatus[]]);

export const seatProfileVisibilitySchema = z.enum(seatProfileVisibilities as [SeatProfileVisibility, ...SeatProfileVisibility[]]);

export const seatProfileInjectionModeSchema = z.enum(seatProfileInjectionModes as [SeatProfileInjectionMode, ...SeatProfileInjectionMode[]]);

export const seatProfileEventTypeSchema = z.enum(seatProfileEventTypes as [SeatProfileEventType, ...SeatProfileEventType[]]);

export const resourceAudienceSchema = z.enum(["seat-private", "seat-crew", "project-shared", "workspace-shared"]);

export const seatTemplateStatusSchema = z.enum(["active", "archived"]);

export const seatTemplateDecisionSchema = z.enum(["always_allow", "ask_before", "never_allow"]);

export const seatTemplateCapabilitiesSchema = z
  .object({
    canRegisterMcp: z.boolean(),
    canEnableConnectors: z.boolean(),
    canAddSkills: z.boolean(),
    canApproveRequests: z.boolean(),
    canManageMembers: z.boolean(),
    canShareWorkspaceWide: z.boolean()
  })
  .partial();

export const seatTemplateToolDefaultSchema = z.object({
  toolPattern: z.string(),
  riskLevel: riskSchema.optional(),
  decision: seatTemplateDecisionSchema,
  reason: z.string().optional()
});

export const skillSignalKindSchema = z.enum([
  "receipt-threshold",
  "tool-sequence",
  "loaded-skill-used",
  "existing-skill-gap",
  "user-correction",
  "workflow-correction",
  "error-recovery",
  "integration-pattern",
  "repo-convention",
  "explicit-human-request"
] as [SkillSignalKind, ...SkillSignalKind[]]);

export const skillForgeFeedbackVerdictSchema = z.enum([
  "approved",
  "rejected",
  "rejected_duplicate",
  "patched",
  "ignored"
] as [SkillForgeFeedbackVerdict, ...SkillForgeFeedbackVerdict[]]);

export const toolEnrichmentFacetSchema = z.enum([
  "skill",
  "context",
  "prewarm",
  "checkpoint",
  "pattern",
  "approver",
  "tone",
  "provenance"
] as [ToolEnrichmentFacet, ...ToolEnrichmentFacet[]]);

export const toolEnrichmentFeedbackVerdictSchema = z.enum([
  "useful",
  "missing",
  "stale",
  "wrong",
  "too_slow"
] as [ToolEnrichmentFeedbackVerdict, ...ToolEnrichmentFeedbackVerdict[]]);

export const triggerKindSchema = z.enum(["manual", "webhook", "schedule", "app-event", "gardener-pass"] as [TriggerKind, ...TriggerKind[]]);

export const triggerManagedBySchema = z.enum(["code", "ui"] as [TriggerManagedBy, ...TriggerManagedBy[]]);

export const triggerStatusSchema = z.enum(["active", "paused", "orphaned", "archived"] as [TriggerStatus, ...TriggerStatus[]]);

export const inboundEventStatusSchema = z.enum(["received", "queued", "dispatched", "failed", "discarded"] as [
  InboundEventStatus,
  ...InboundEventStatus[]
]);

/**
 * Declared `as const` rather than cast to `[WorkflowScheduleTargetKind, ...]`. That cast asserts
 * MEMBERSHIP but not exhaustiveness, and it also erases the literal types — so any guard layered
 * on top of it collapses to `never` and silently passes. That is precisely how `"janitor"` went
 * missing here while core and the live `workflow_schedule_target_kind` enum both carried it.
 *
 * The consequence was not cosmetic: a workspace-global janitor schedule was uncreatable through
 * MCP, while `createWorkflowSchedule` correctly refuses a project-scoped janitor. Public schedule
 * creation now carries an explicit project/workspace scope so this exhaustive kind list remains
 * part of the activation contract.
 */
const WORKFLOW_SCHEDULE_TARGET_KINDS = [
  "recipe",
  "tool",
  "workflow",
  "gardener",
  "operation",
  "metric-snapshot",
  "janitor"
] as const;

/** Both directions, at compile time: a test can be skipped, `tsc` cannot. */
type MissingScheduleTargetKind = Exclude<WorkflowScheduleTargetKind, (typeof WORKFLOW_SCHEDULE_TARGET_KINDS)[number]>;
type ExtraScheduleTargetKind = Exclude<(typeof WORKFLOW_SCHEDULE_TARGET_KINDS)[number], WorkflowScheduleTargetKind>;
const _scheduleTargetKindsMatchCore: [MissingScheduleTargetKind, ExtraScheduleTargetKind] extends [never, never]
  ? true
  : ["MCP schedule target kinds drifted from WorkflowScheduleTargetKind", MissingScheduleTargetKind, ExtraScheduleTargetKind] = true;
void _scheduleTargetKindsMatchCore;

export const workflowScheduleTargetKindSchema = z.enum(WORKFLOW_SCHEDULE_TARGET_KINDS);

export const workflowScheduleStatusSchema = z.enum(["active", "paused", "archived"]);

export const workflowTaskStatusSchema = z.enum([
  "waiting_agent",
  "waiting_approval",
  "running",
  "blocked",
  "cancelled",
  "succeeded",
  "failed"
]);

// G161: `source` on hub_list_workflow_tasks — what materialized the task.
export const workflowTaskKindSchema = z.enum([
  "delegation",
  "scheduled-run",
  "manual",
  "triggered-run",
  "operation-cycle"
]);

export const compactionArtifactKindSchema = z.enum(["run-summary", "receipt-range", "tool-output", "chat-summary", "retrieval-claim"] as [
  CompactionArtifactKind,
  ...CompactionArtifactKind[]
]);

export const contextFrameIncludeSchema = z.enum([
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
] as [ContextFrameInclude, ...ContextFrameInclude[]]);

export const versionedResourceKindSchema = z.enum(
  versionedResourceKinds as [VersionedResourceKind, ...VersionedResourceKind[]]
);

export const retrievalSourceWeightSchema = z.object({
  docs: z.number().optional(),
  chats: z.number().optional(),
  receipts: z.number().optional(),
  repo_code: z.number().optional(),
  memories: z.number().optional(),
  skills: z.number().optional(),
  tools: z.number().optional()
});

export const toolEnrichmentRequestSchema = z.object({
  mode: z.enum(["off", "lean", "standard", "deep"]).optional(),
  softLatencyMs: z.number().finite().nonnegative().optional(),
  hardLatencyMs: z.number().finite().nonnegative().optional(),
  contextTokenBudget: z.number().int().nonnegative().optional(),
  maxPrewarmTools: z.number().int().nonnegative().optional(),
  allowPaidPrewarm: z.boolean().optional(),
  paidPrewarmBudget: z.number().int().nonnegative().optional(),
  forceRefresh: z.boolean().optional(),
  destructiveChain: z.boolean().optional(),
  checkpointResourceKinds: z.array(versionedResourceKindSchema).optional(),
  executePrewarm: z.boolean().optional()
}).strict();

export const toolInspectorKindSchema = z.enum([
  "credential_exposure",
  "egress",
  "destructive_shell",
  "prompt_injection",
  "repetition",
  "inspector_error"
] as [ToolInspectorKind, ...ToolInspectorKind[]]);

// T1-1: forceInspectorError is a TEST-ONLY fault-injection knob on the core
// ToolInspectionOptions. It must never be reachable from a public surface: forcing a
// block-capable inspector (e.g. credential_exposure) to fail downgrades its hard
// `block` recommendation into an inspector_error / needs_approval. The public schema
// therefore accepts NO inspection options; core tests exercise the knob directly.
export const toolInspectionOptionsSchema = z.object({}) satisfies z.ZodType<ToolInspectionOptions>;

export const resourceVersionOperationSchema = z.enum(["create", "update", "deprecate", "archive", "restore", "delete"]);

function writeInvalidMcpBuildContract(reason: string): void {
  process.stderr.write(`${JSON.stringify({ event: "serai_mcp_build_contract_invalid", reason })}\n`);
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

export function parseMcpLaunchBuildContract(
  value: string | undefined,
  reportInvalid: (reason: string) => void = writeInvalidMcpBuildContract
): McpLaunchBuildContract | null {
  if (value === undefined || value.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    reportInvalid("SERAI_MCP_BUILD_JSON is not valid JSON.");
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    reportInvalid("SERAI_MCP_BUILD_JSON must contain an object with schemaVersion 1.");
    return null;
  }
  const contract = parsed as Record<string, unknown>;
  if (
    contract.schemaVersion !== 1 ||
    (contract.launchMode !== "package" && contract.launchMode !== "source-tsx") ||
    !nullableString(contract.commit) ||
    !nullableString(contract.builtAt) ||
    !nullableString(contract.bundleSha256) ||
    !nullableString(contract.distNewestAt) ||
    !nullableString(contract.srcNewestAt) ||
    typeof contract.distStale !== "boolean" ||
    typeof contract.launchedAt !== "string"
  ) {
    reportInvalid("SERAI_MCP_BUILD_JSON does not match McpLaunchBuildContract schemaVersion 1.");
    return null;
  }
  return contract as unknown as McpLaunchBuildContract;
}

export function mcpServerVersionForBuild(contract: McpLaunchBuildContract | null): string {
  const launchMode = contract?.launchMode ?? "source-tsx";
  const commit = contract?.commit?.trim();
  return `${commit ? commit.slice(0, 12) : "dev"}+${launchMode}`;
}

export function boundFilesystemServerAtLaunch(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): boolean {
  if (!mcpProcessUsesFilesystemScope(env)) return false;
  const launchRoot = env.SERAI_REPO_ROOT?.trim() || cwd;
  return resolveMcpRepoBinding(launchRoot, { env }).state === "bound";
}

/** Store selection follows the same trusted filesystem launch root as scope. */
export function mcpRuntimeStoreRepositoryRoot(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string | undefined {
  return mcpProcessUsesFilesystemScope(env) ? env.SERAI_REPO_ROOT?.trim() || cwd : undefined;
}

export const MCP_RUNTIME_BUILD = parseMcpLaunchBuildContract(process.env.SERAI_MCP_BUILD_JSON);
export const MCP_SERVER_VERSION = mcpServerVersionForBuild(MCP_RUNTIME_BUILD);
export const BOUND_FILESYSTEM_SERVER = boundFilesystemServerAtLaunch();

export const server = new McpServer({
  name: "serai-agent-hub",
  version: MCP_SERVER_VERSION
});


// Demo seeding is opt-in: production runtime carries no demo gravity, so a scope
// miss fails closed against an empty store instead of silently reading the demo
// workspace (dogfood-recon R3). Set SERAI_RUNTIME_MODE=demo to seed the demo dataset.
export const runtimeSeed = process.env.SERAI_RUNTIME_MODE === "demo" ? demoDataset : undefined;

// W-36-20: the runtime store is constructed on FIRST USE, not at module import. Importing this
// module — a host indexing the manifest, a test harness, the `SERAI_MCP_NO_AUTOSTART=1`
// entrypoint — no longer opens a JSONL/SQLite file or builds a Supabase client, and `tools/list`,
// which serves only tool schemas, never reaches it. Memoized, so a process has exactly one store
// however many concurrent callers race for the first data-bearing operation.
//
// This defers CONSTRUCTION ONLY; it defers no authorization. Every data-bearing path still
// resolves the caller's identity and effective scope through this same store before a handler
// sees a dataset, and index.ts still resolves the pre-connect hub-token bootstrap — the
// authorization step that fixes manifest scope — before the first manifest is published.
//
// `runtimeSeed` above stays eager on purpose: the seed decision must keep reading
// SERAI_RUNTIME_MODE at import time, because http.ts is imported before that variable is set in
// some harnesses and moving the read later would silently change which dataset a process gets.
type McpRuntimeStore = ReturnType<typeof createRuntimeStore>;
type RuntimeContextInput = Parameters<McpRuntimeStore["getContext"]>[0];

/** Internal lifecycle seam: the factory owns construction; policy setup runs once per store. */
export function deferredRuntimeStore(createStore: () => McpRuntimeStore) {
  let runtimeStoreSingleton: McpRuntimeStore | undefined;
  let runtimeStoreConstructions = 0;
  return {
    get(): McpRuntimeStore {
      if (!runtimeStoreSingleton) {
        const store = createStore();
        // Retain ownership before optional policy setup can throw. Construction failures still
        // retry, but a policy failure must not orphan the store or repeatedly open resources.
        runtimeStoreConstructions += 1;
        runtimeStoreSingleton = store;
        if ("setFreshnessPolicy" in store && typeof store.setFreshnessPolicy === "function") {
          store.setFreshnessPolicy(mcpFreshnessPolicyFromEnv(process.env));
        }
      }
      return runtimeStoreSingleton;
    },
    constructionCount: () => runtimeStoreConstructions
  };
}

const runtimeStoreAccess = deferredRuntimeStore(() => createRuntimeStore(runtimeSeed, { repositoryRoot: mcpRuntimeStoreRepositoryRoot() }));

export function getRuntimeStore(): McpRuntimeStore {
  return runtimeStoreAccess.get();
}

/** Diagnostic: runtime stores constructed by this process — 0 until first use, then 1 forever. */
export function runtimeStoreConstructionCount(): number {
  return runtimeStoreAccess.constructionCount();
}

const MAX_MCP_SKILL_HINT_ANN_CACHE_SESSIONS = 256;
const MAX_MCP_SKILL_HINT_ANN_CACHE_ENTRIES_PER_SESSION = 8;
const mcpSkillHintAnnCaches = new Map<string, SkillHintAnnCache>();

class McpSessionSkillHintAnnCache extends Map<string, SkillHintAnnCacheEntry> {
  override get(key: string): SkillHintAnnCacheEntry | undefined {
    const value = super.get(key);
    if (value === undefined) return undefined;
    super.delete(key);
    super.set(key, value);
    return value;
  }

  override set(key: string, value: SkillHintAnnCacheEntry): this {
    if (super.has(key)) super.delete(key);
    super.set(key, value);
    if (this.size > MAX_MCP_SKILL_HINT_ANN_CACHE_ENTRIES_PER_SESSION) {
      const oldestKey = this.keys().next().value;
      if (oldestKey !== undefined) super.delete(oldestKey);
    }
    return this;
  }
}

function skillHintAnnCacheForSession(
  scopedInput: Record<string, unknown>,
  sessionId: string
): SkillHintAnnCache {
  const cacheKey = JSON.stringify([
    scopedInput.workspaceId ?? "",
    scopedInput.projectId ?? "",
    scopedInput.actorId ?? "",
    sessionId
  ]);
  const existing = mcpSkillHintAnnCaches.get(cacheKey);
  if (existing) {
    mcpSkillHintAnnCaches.delete(cacheKey);
    mcpSkillHintAnnCaches.set(cacheKey, existing);
    return existing;
  }

  const cache: SkillHintAnnCache = new McpSessionSkillHintAnnCache();
  mcpSkillHintAnnCaches.set(cacheKey, cache);
  if (mcpSkillHintAnnCaches.size > MAX_MCP_SKILL_HINT_ANN_CACHE_SESSIONS) {
    const oldestKey = mcpSkillHintAnnCaches.keys().next().value;
    if (oldestKey !== undefined) mcpSkillHintAnnCaches.delete(oldestKey);
  }
  return cache;
}

type RuntimeHydrationSections = ReturnType<typeof hydrationSectionsForCliCommand>;

export type RuntimeStoreExtras = {
  refresh?: (
    input?: Partial<ListRunEventsInput>,
    options?: {
      sections?: RuntimeHydrationSections;
      degradeOnError?: boolean;
      requiredSections?: RuntimeHydrationSections;
      hydrationBudgetMs?: number;
      signal?: AbortSignal;
      forceFresh?: boolean;
    }
  ) => Promise<unknown>;
  prepareRefresh?: (
    input?: Partial<ListRunEventsInput>,
    options?: SupabaseRefreshOptions
  ) => Promise<RefreshHandle>;
  commitRefresh?: (handle: RefreshHandle) => void;
  syncFromDisk?: () => void;
  getContextFromSnapshotAsync?: (input: RuntimeContextInput) => Promise<ContextBundle>;
  flush?: () => Promise<void>;
  settleDeferred?: () => { pendingCount: number };
  drainStatus?: () => { pending: number; lastFailure?: { message: string; at: string } };
  scopeExists?: (input: { workspaceId: string; projectId?: string }) => Promise<boolean>;
  resolveRuntimeId?: (value: string | undefined) => string | undefined;
  beginTrackedWriteBatch?: () => unknown;
  sealTrackedWriteBatch?: (token: unknown) => boolean;
  consumeTrackedWriteBatch?: (token: unknown) => LatencyWriteTrackingOutcome | undefined;
  lastHydrationDegrade?: { facets: HubStoreHydrationFacetName[]; reason?: string; windowSaturated?: string[] };
};


export function getRuntimeStoreExtras(): RuntimeStoreExtras {
  return getRuntimeStore() as RuntimeStoreExtras;
}

// The mem0 host helpers (credential resolve, deadline policy, response parse) and the context
// orchestrator moved to @serai/core (ctx-audit-v1 P2) so the MCP server and the CLI share ONE
// copy. Re-exported here for the boundary behavioral test (server-context-mem0-deadline.test.ts),
// which imports the deadline surface from this module.
export { MEM0_BOOT_TIMEOUT_DEFAULT_MS, MEM0_CONTEXT_TIMEOUT_MS, mem0BootTimeoutMs, mem0DeadlineForFramePurpose };

/**
 * Resolve a local vector cache dir for the MCP surface, mirroring the CLI's resolveSeraiCacheDir
 * semantics (apps/cli/src/agent-config.ts): SERAI_CONTEXT_CACHE_PATH=off disables the cache;
 * SERAI_CACHE_DIR overrides the location; otherwise it sits beside the nearest committed
 * .serai/config.json walking up from cwd. Returns undefined when unbound (no project binding) so
 * resolveLocalVectorScorerFactory leaves the in-core retrieval arm lexical. Inlined (not imported)
 * because it lives in the CLI package, which the MCP server does not depend on.
 */
function resolveMcpLocalVectorCacheDir(startDir: string = process.cwd()): string | undefined {
  const disabled = process.env.SERAI_CONTEXT_CACHE_PATH;
  if (disabled && ["0", "false", "off", "disabled"].includes(disabled.toLowerCase())) return undefined;
  const override = process.env.SERAI_CACHE_DIR;
  if (override) return resolvePath(override);
  let current = startDir;
  for (let i = 0; i < 64; i += 1) {
    const candidate = joinPath(current, ".serai", "config.json");
    if (existsSync(candidate)) return joinPath(dirnamePath(candidate), "cache");
    const parent = dirnamePath(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

// The one host-owned piece the passive core does not carry: the mem0 network fetch. The deadline
// is computed by the orchestrator (mem0DeadlineForFramePurpose) and injected here per call. It
// goes through the SAME SP-04 host transport as hub_search_external_memory and the offload
// adapter (requestMem0Json): redirects refused instead of forwarding the key, the deadline
// covering the body, and quota detail in an HTTP 429 body classified as quota-exceeded rather
// than the generic rate-limited a bare status line yields. A deadline surfaces as a typed
// Mem0ProviderError("timeout"), which the core live search reports exactly as before.
async function fetchMem0SearchHits(input: {
  url: string;
  body?: Record<string, unknown>;
  credential: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<Mem0SearchHit[]> {
  return parseMem0SearchHits(await requestMem0Json(
    { method: "POST", url: input.url, body: input.body }, input.credential, input.timeoutMs ?? 1500, input.signal
  ));
}

async function hydrateContextSnapshotOnce(input: RuntimeContextInput, operation: "frame" | "session-start"): Promise<void> {
  const requirements = resolveContextReadRequirementsForInput(input, operation);
  await hydrateRuntimeStore(
    { workspaceId: input.workspaceId, projectId: input.projectId },
    { ...contextReadHydrationOptions(requirements), signal: input.signal }
  );
}

async function compileContextFromHydratedSnapshot(input: RuntimeContextInput): Promise<ContextBundle> {
  const extras = getRuntimeStoreExtras();
  return extras.getContextFromSnapshotAsync
    ? await extras.getContextFromSnapshotAsync(input)
    : getRuntimeStore().getContext(input);
}


async function readRuntimeContext(
  input: RuntimeContextInput & { framePurpose?: string; externalMemory?: boolean; memoryMode?: MemoryMode },
  operation: "frame" | "session-start" = "frame"
) {
  // Hydration establishes scope and authority before any compiler, warm continuation or
  // tuning resolution. Every branch consumes this same projection and pays one read plan.
  await hydrateContextSnapshotOnce(input, operation);
  const tuning = input.tuning ?? resolveContextReadTuning(getRuntimeStore().snapshot(), input.workspaceId);
  const tunedInput = { ...input, tuning };
  // The external-memory branch is the shared core orchestrator (buildHostContextBundle). The MCP
  // host supplies the once-hydrated projection and the pgvector semantic arm as its fallback
  // (compileContextFromHydratedSnapshot), the mem0 network fetch, and — NEW parity with the CLI —
  // the local-vector scorer so the in-core arm ranks semantically instead of lexically when mem0 is
  // configured. preferInternalRetrievalWithoutCredential is true: with no usable mem0 credential the
  // MCP surface prefers its TRUE pgvector arm over the in-core arm. The two fallthroughs below
  // The non-external path uses the same snapshot compiler without a second hydration.
  if (contextInputWantsExternalMemory(tunedInput, tunedInput.externalMemory !== false) && tunedInput.actorId) {
    const bundle = await buildHostContextBundle(
      {
        snapshot: () => getRuntimeStore().snapshot(),
        fallback: compileContextFromHydratedSnapshot,
        fetchHits: (request, credential, timeoutMs, signal) => fetchMem0SearchHits({
          url: request.url,
          body: request.body,
          credential,
          timeoutMs,
          signal
        }),
        scorerFactory: (scorerInput, now) => resolveLocalVectorScorerFactory({
          cacheDir: resolveMcpLocalVectorCacheDir(),
          forceRefresh: scorerInput.forceRefresh,
          signal: scorerInput.signal,
          now
        }),
        resolveCredential: (credentialRef) => resolveMem0CredentialOnStore(getRuntimeStore(), {
          workspaceId: tunedInput.workspaceId,
          projectId: tunedInput.projectId,
          credentialRef
        }),
        preferInternalRetrievalWithoutCredential: true,
        persist: (bundle) => persistContextArtifacts(getRuntimeStore(), bundle)
      },
      tunedInput
    );
    return { bundle, tuning };
  }
  return { bundle: await compileContextFromHydratedSnapshot(tunedInput), tuning };
}

export async function getRuntimeContext(input: RuntimeContextInput & { framePurpose?: string; externalMemory?: boolean; memoryMode?: MemoryMode }) {
  return (await readRuntimeContext(input)).bundle;
}


/**
 * Compile context, degrading an absent-workspace scope miss into a structured
 * `unknown_workspace` response instead of letting the MCP SDK surface a raw
 * thrown error to the agent (P0.R2). Returns either `{ bundle }` or a ready
 * `{ degraded }` tool response the caller forwards as-is.
 */
export async function getRuntimeContextOrDegraded(input: RuntimeContextInput, operation: "frame" | "session-start" = "frame") {
  try {
    return await readRuntimeContext(input, operation);
  } catch (error) {
    if (error instanceof UnknownWorkspaceError) {
      return {
        degraded: jsonResponse({
          error: "unknown_workspace",
          degraded: true,
          workspaceId: error.workspaceId,
          availableWorkspaces: error.availableWorkspaces,
          hydrationHint: "Pass a registered workspaceId or set SERAI_RUNTIME_MODE=demo."
        })
      };
    }
    throw error;
  }
}


// `sections` scopes the refresh to the named store facets. Partial refresh is
// non-destructive (unselected facets keep their previously hydrated rows), so a
// scoped tool reads fresh data for the facets it declared and stale-but-present
// data for everything else — see refresh-sections.ts for the per-tool contract.
// Omitting sections keeps the full-workspace refresh.
function runEventHydrationInput(
  name: string,
  scope: { workspaceId: string; projectId?: string },
  input: Record<string, unknown>
): Partial<ListRunEventsInput> {
  if (name !== "hub_list_run_events") return scope;
  // Called only after authenticated scope resolution. actorId is authority; the
  // separate filterActorId is the explicit event selector, never implicit privacy.
  const after = input.after as ListRunEventsInput["after"];
  return {
    ...scope,
    runId: input.runId as string | undefined,
    actorId: input.filterActorId as string | undefined,
    sessionId: input.sessionId as string | undefined,
    surface: input.surface as AgentSurface | undefined,
    sinceSequence: input.sinceSequence as number | undefined,
    after: after ? { occurredAt: after.occurredAt, sequence: after.sequence, id: after.id } : undefined,
    limit: input.limit as number | undefined
  };
}

export async function hydrateRuntimeStore(
  input: Partial<ListRunEventsInput>,
  options?: {
    sections?: HubStoreHydrationFacetName[];
    degradeOnError?: boolean;
    requiredSections?: HubStoreHydrationFacetName[];
    hydrationBudgetMs?: number;
    quietDegrade?: boolean;
    signal?: AbortSignal;
    contextReadRequirements?: ContextReadRequirements;
    forceFresh?: boolean;
  }
) {
  const span = currentLatencyTracer()?.startSpan({
    unitKind: "store",
    unitName: "store.hydrate",
    metadata: {
      sections: options?.sections ?? "all",
      hasProject: Boolean(input.projectId)
    }
  });
  try {
    if (options?.contextReadRequirements) assertContextReadHydrationPlan(options.contextReadRequirements, options);
    const extras = getRuntimeStoreExtras();
    if (extras.refresh) await extras.refresh(input, options);
    else if (options?.forceFresh) extras.syncFromDisk?.();
    if (options?.contextReadRequirements) {
      enforceContextReadRequirements(getRuntimeStore().snapshot(), options.contextReadRequirements,
        getRuntimeStore().capabilities.backendKind, input);
    }
  } catch (error) {
    span?.end("error", {
      error: error instanceof Error ? error.message : String(error),
      facetFreshness: snapshotMcpFreshnessTelemetry()
    });
    if (isHydrationAbortedError(error) || options?.signal?.aborted) {
      throw new McpRequestCancelledError();
    }
    throw error;
  } finally {
    span?.end("ok", { facetFreshness: snapshotMcpFreshnessTelemetry() });
  }
}

export class McpRequestCancelledError extends Error {
  readonly code = "REQUEST_CANCELLED" as const;

  constructor() {
    super("MCP request was cancelled during hydration.");
    this.name = "McpRequestCancelledError";
  }
}

function isHydrationAbortedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { name?: unknown; code?: unknown };
  return record.name === "AbortError" && record.code === "hydration_aborted";
}

function throwIfMcpRequestCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new McpRequestCancelledError();
}

const HUB_INVOKE_REQUIRED_REFRESH_SECTIONS: HubStoreHydrationFacetName[] = [
  "kernel",
  "governance",
  "execution",
  "capabilities",
  "host"
];

// hub_invoke_tool and hub_session_start hydrate enrichment facets best-effort:
// identity/policy facets are required, but a transient blip on a non-essential facet
// (documents/memory/skills/goals/retrieval) must degrade to last-known-good rather
// than hard-fail the call — the same contract the CLI dispatch path uses (dogfood A1).
const DEGRADE_ON_TRANSIENT_REFRESH_TOOLS = new Set(["hub_invoke_tool", "hub_session_start"]);

// CD-4 discovery reads only identity/scope and the governed tool catalog. The
// latter is carried by the capabilities facet (packages/core/src/store/hydration.ts).
export const TOOL_DISCOVERY_REFRESH_SECTIONS: HubStoreHydrationFacetName[] = [
  "kernel",
  "capabilities"
];

/**
 * Registered tool name -> the name whose audited hydration diet it reuses
 * (registerTool's `hydrationTwin`). Core's per-tool facet diets
 * (hydrationSectionsForMcpTool) are keyed by tool NAME, so a renamed tool would
 * otherwise fall back to the broader per-domain default and lose, for example,
 * the bounded Skill-Forge observation window or the resourceAudience facet that
 * private-skill filtering reads.
 *
 * Two guards keep this from becoming a way to widen hydration by hand:
 *   - only the pairs in TOOL_HYDRATION_TWINS may be declared (registerTool throws
 *     otherwise), so a future tool cannot name, say, hub_invoke_tool and quietly
 *     inherit the governed-invocation diet;
 *   - a twin is a FALLBACK, not an override: once core names the tool itself, its
 *     own audited diet wins and the twin retires with no code change here.
 */
const TOOL_HYDRATION_TWINS: Readonly<Record<string, string>> = {
  hub_skill: "hub_use_skill",
  hub_skill_get: "hub_get_skill",
  hub_skill_find: "hub_find_skill",
  hub_skill_list: "hub_list_skills",
  hub_skill_forge: "hub_evaluate_skill_forge",
  hub_skill_rate: "hub_record_skill_application",
  hub_skill_doctor: "hub_record_skill_application"
};

const toolHydrationTwins = new Map<string, string>();

export function hydrationTwinForTool(name: string): string | undefined {
  return toolHydrationTwins.get(name);
}

/** The name whose diet a tool actually hydrates with: its own once core names it. */
export function hydrationNameForTool(name: string, input: Record<string, unknown> = {}): string {
  const twin = toolHydrationTwins.get(name);
  if (!twin) return name;
  return hydrationSectionsForMcpTool(name, input) ? name : twin;
}

export function hydrateOptionsForMcpTool(name: string, input: Record<string, unknown>, entry?: DeferredToolEntry):
  SupabaseRefreshOptions & { contextReadRequirements?: ContextReadRequirements } {
  if (name === "hub_get_context" || name === "hub_get_context_frame") return contextReadPreflightOptions();
  if (name === "hub_load_sources") {
    return contextReadHydrationOptions(resolveSourceLoadReadRequirements(input.kinds,
      mcpToolRefreshSections(name, input) ?? []));
  }
  if (name === "hub_read_context_resource") {
    const parsed = parseContextFrameResourceUri(String(input.uri ?? ""));
    return contextReadHydrationOptions(resolveContextReadRequirements({ mode: "resource", rel: parsed.rel.rel }));
  }
  const proxyDomainLoad = name === "hub_load_tools" && input.domain === PROXY_TOOL_DOMAIN;
  const hydrationName = hydrationNameForTool(name, input);
  const sections = name === "hub_find_tools" || name === "hub_get_tool_schema"
    ? TOOL_DISCOVERY_REFRESH_SECTIONS
    : entry?.rawInputSchema || proxyDomainLoad
    ? mcpToolRefreshSections("hub_invoke_tool", input)
    : mcpToolRefreshSections(hydrationName, input);
  if (!DEGRADE_ON_TRANSIENT_REFRESH_TOOLS.has(name)) return { sections };
  if (name === "hub_session_start") return {
    ...contextReadPreflightOptions(),
    hydrationBudgetMs: 4_000,
    quietDegrade: true
  };
  return {
    sections,
    degradeOnError: true,
    requiredSections: HUB_INVOKE_REQUIRED_REFRESH_SECTIONS
  };
}


export async function flushRuntimeStore() {
  const span = currentLatencyTracer()?.startSpan({
    unitKind: "store",
    unitName: "store.flush"
  });
  try {
    const extras = getRuntimeStoreExtras();
    if (extras.flush) await extras.flush();
  } catch (error) {
    span?.end("error", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    span?.end();
  }
}


export function settleDeferredRuntimeStore(): { pendingCount: number } {
  const pending = getRuntimeStoreExtras().drainStatus?.().pending ?? 0;
  if (pending === 0) return { pendingCount: 0 };
  return getRuntimeStoreExtras().settleDeferred?.() ?? { pendingCount: pending };
}


export function resolveRuntimeId(value: unknown): unknown {
  return typeof value === "string" ? (getRuntimeStoreExtras().resolveRuntimeId?.(value) ?? value) : value;
}


export function normalizeRuntimeInput<T extends Record<string, unknown>>(input: T): T {
  return {
    ...input,
    workspaceId: resolveRuntimeId(input.workspaceId),
    projectId: resolveRuntimeId(input.projectId),
    actorId: resolveRuntimeId(input.actorId),
    sourceActorId: resolveRuntimeId(input.sourceActorId),
    targetActorId: resolveRuntimeId(input.targetActorId),
    sessionId: resolveRuntimeId(input.sessionId),
    resourceId: resolveRuntimeId(input.resourceId),
    documentId: resolveRuntimeId(input.documentId),
    revisionId: resolveRuntimeId(input.revisionId),
    contextSourceId: resolveRuntimeId(input.contextSourceId),
    parentRevisionId: resolveRuntimeId(input.parentRevisionId),
    triggerId: resolveRuntimeId(input.triggerId),
    checkpointId: resolveRuntimeId(input.checkpointId),
    profileId: resolveRuntimeId(input.profileId),
    memberId: resolveRuntimeId(input.memberId),
    handoffId: resolveRuntimeId(input.handoffId),
    acpSessionId: resolveRuntimeId(input.acpSessionId),
    keyId: resolveRuntimeId(input.keyId),
    boundBy: resolveRuntimeId(input.boundBy)
  };
}

const MCP_PROJECT_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isMcpProjectAlias(value: string): boolean {
  return !MCP_PROJECT_UUID_PATTERN.test(value) && !value.startsWith("proj_");
}

function isMcpWorkspaceAlias(value: string): boolean {
  return !MCP_PROJECT_UUID_PATTERN.test(value) && !value.startsWith("ws_");
}

class McpRepoBindingScopeError extends Error {
  readonly boundProjectId: string;
  readonly requestedProjectId?: string;
  readonly requestedWorkspaceId?: string;
  readonly bindingFailure: boolean;

  constructor(message: string, boundProjectId: string, requested?: { projectId?: string; workspaceId?: string }, bindingFailure = false) {
    super(message);
    this.name = "McpRepoBindingScopeError";
    this.boundProjectId = boundProjectId;
    this.requestedProjectId = requested?.projectId;
    this.requestedWorkspaceId = requested?.workspaceId;
    this.bindingFailure = bindingFailure;
  }
}

function normalizedRepoBinding(binding: BoundMcpRepoBinding): BoundMcpRepoBinding {
  const workspaceId = resolveRuntimeId(binding.workspaceId);
  const projectId = resolveRuntimeId(binding.projectId);
  return {
    ...binding,
    ...(typeof workspaceId === "string" ? { workspaceId } : {}),
    projectId: typeof projectId === "string" ? projectId : binding.projectId
  };
}

function applyRepoBindingWithGuidance<T extends Record<string, unknown>>(
  input: T,
  binding: BoundMcpRepoBinding
): T & { projectId: string; workspaceId?: string } {
  try {
    return applyMcpRepoBinding(input, binding);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/repository binding (?:workspace|project) mismatch/i.test(message)) {
      throw new McpRepoBindingScopeError(message, binding.projectId, {
        projectId: typeof input.projectId === "string" ? input.projectId : undefined,
        workspaceId: typeof input.workspaceId === "string" ? input.workspaceId : undefined
      });
    }
    throw error;
  }
}

async function normalizeRepoBoundRuntimeInput(
  input: Record<string, unknown>,
  binding: BoundMcpRepoBinding,
  authenticatedWorkspaceId?: string
): Promise<{ input: Record<string, unknown>; binding: BoundMcpRepoBinding }> {
  let normalized = normalizeRuntimeInput(input);
  let normalizedBinding = normalizedRepoBinding(binding);
  if (!getRuntimeStoreExtras().scopeExists) return { input: normalized, binding: normalizedBinding };

  const probe = async (
    kind: "workspace" | "project",
    ref: string,
    scope: { workspaceId: string; projectId?: string },
    bindingFailure: boolean
  ): Promise<void> => {
    let exists: boolean;
    try {
      exists = await getRuntimeStoreExtras().scopeExists!(scope);
    } catch {
      throw new McpRepoBindingScopeError(
        `Repository binding ${kind} mismatch: could not verify alias ${ref} for bound project ${normalizedBinding.projectId}.`,
        normalizedBinding.projectId,
        bindingFailure ? undefined : kind === "project" ? { projectId: ref } : { workspaceId: ref },
        bindingFailure
      );
    }
    if (!exists) {
      // Consume the boolean and fail closed here. The existence probe only warms
      // aliases; it never grants authority or bypasses the exact binding assertion.
      throw new McpRepoBindingScopeError(
        `Repository binding ${kind} mismatch: alias ${ref} is not available for bound project ${normalizedBinding.projectId}.`,
        normalizedBinding.projectId,
        bindingFailure ? undefined : kind === "project" ? { projectId: ref } : { workspaceId: ref },
        bindingFailure
      );
    }
    normalized = normalizeRuntimeInput(input);
    normalizedBinding = normalizedRepoBinding(binding);
  };

  const workspaceRefs = new Set([
    typeof normalized.workspaceId === "string" ? normalized.workspaceId : undefined,
    normalizedBinding.workspaceId
  ].filter((value): value is string => Boolean(value && isMcpWorkspaceAlias(value))));
  for (const workspaceRef of workspaceRefs) {
    await probe("workspace", workspaceRef, { workspaceId: workspaceRef }, workspaceRef === normalizedBinding.workspaceId);
  }

  const projectWorkspaceId = normalizedBinding.workspaceId ?? authenticatedWorkspaceId;
  if (projectWorkspaceId) {
    const projectRefs = new Set([
      typeof normalized.projectId === "string" ? normalized.projectId : undefined,
      normalizedBinding.projectId
    ].filter((value): value is string => Boolean(value && isMcpProjectAlias(value))));
    for (const projectRef of projectRefs) {
      await probe("project", projectRef, {
        workspaceId: projectWorkspaceId,
        projectId: projectRef
      }, projectRef === normalizedBinding.projectId);
    }
  }
  return { input: normalized, binding: normalizedBinding };
}

function requiresRepoAliasResolution(
  input: Record<string, unknown>,
  binding: BoundMcpRepoBinding
): boolean {
  if (!getRuntimeStoreExtras().scopeExists) return false;
  // Every human-readable ref requires a durable existence probe. That includes aliases
  // supplied by .serai/config.json: an unauthenticated caller can choose a repository root
  // and distinguish known, missing, and failed binding probes from the resulting error.
  // Verify credentials first, then perform every such lookup under the store lifecycle lock.
  const workspaceRefs = [input.workspaceId, binding.workspaceId]
    .filter((value): value is string => typeof value === "string");
  if (workspaceRefs.some(isMcpWorkspaceAlias)) return true;
  const projectRefs = [input.projectId, binding.projectId]
    .filter((value): value is string => typeof value === "string");
  return projectRefs.some(isMcpProjectAlias);
}

function repoBindingAuthInput(
  input: Record<string, unknown>,
  binding: BoundMcpRepoBinding
): Record<string, unknown> {
  const authInput = { ...input };
  delete authInput.workspaceId;
  delete authInput.projectId;
  const verifiesCredential = hubTokenAuthIsRequired()
    || typeof input.hubToken === "string"
    || Boolean(process.env.SERAI_HUB_TOKEN);
  const workspaceRef = binding.workspaceId
    ?? (typeof input.workspaceId === "string" ? input.workspaceId : undefined);
  const requestedWorkspaceRef = typeof input.workspaceId === "string" ? input.workspaceId : undefined;
  const workspaceBindingMatchesRequest = !binding.workspaceId
    || !requestedWorkspaceRef
    || requestedWorkspaceRef === binding.workspaceId;
  if (
    workspaceRef
    && (!verifiesCredential || workspaceBindingMatchesRequest)
    && (!verifiesCredential || !isMcpWorkspaceAlias(workspaceRef))
  ) {
    authInput.workspaceId = workspaceRef;
  }
  const requestedProjectRef = typeof input.projectId === "string" ? input.projectId : undefined;
  const projectBindingMatchesRequest = !requestedProjectRef || requestedProjectRef === binding.projectId;
  if (projectBindingMatchesRequest && (!verifiesCredential || !isMcpProjectAlias(binding.projectId))) {
    authInput.projectId = binding.projectId;
  }
  return authInput;
}


// P2.R3: when token auth is configured the server reconstructs workspaceId/actorId
// from the verified token claims and reads the token from SERAI_HUB_TOKEN, so those
// fields are stripped from the AGENT-FACING schema. In token-less dev/demo there are
// no claims to derive from (authenticateMcpRequest then requires a caller workspaceId,
// per P0.R1's no-ws_demo rule), so the fields are kept. Decided once at module init.
export const STRIP_SERVER_SCOPE = hubTokenAuthIsRequired();


// P2.R5: hub_get_context is the legacy twin of hub_get_context_frame. On modern
// surfaces it is retired — not registered at all (so it is absent from both the eager
// manifest and hub_load_tools('context')). Opt back in for older adapters that cannot
// consume frames yet by setting SERAI_ENABLE_LEGACY_CONTEXT_BUNDLE=1.
export const enableLegacyContextBundle = process.env.SERAI_ENABLE_LEGACY_CONTEXT_BUNDLE === "1";

/** AX-9: let hosts with native tool deferral index the full static MCP catalog. */
export function resolveAdvertiseFullCatalog(value: string | undefined): boolean {
  return value === "1";
}

export const advertiseFullCatalog = resolveAdvertiseFullCatalog(
  process.env.SERAI_MCP_ADVERTISE_FULL_CATALOG
);


export function mcpToolError(error: unknown, context = "tool") {
  const normalizedError = isHydrationAbortedError(error)
    ? new McpRequestCancelledError()
    : error;
  const errorMessage = sanitizeMcpErrorForAgent(normalizedError);
  if (normalizedError instanceof HostCommandRuntimeUnavailableError) {
    const envelope = buildMcpFailureEnvelope(normalizedError, {
      message: normalizedError.message,
      recovery: normalizedError.guidance
    });
    return {
      content: [{ type: "text" as const, text: `${normalizedError.message}: ${normalizedError.guidance}` }],
      structuredContent: { ...envelope, gate: normalizedError.gate, guidance: normalizedError.guidance },
      isError: true as const
    };
  }
  const scopeMismatch = isMcpScopeMismatchError(normalizedError);
  if (errorMessage !== GENERIC_MCP_TOOL_ERROR && !scopeMismatch) {
    logRawMcpToolError(context, normalizedError);
    const envelope = buildMcpFailureEnvelope(normalizedError, { message: errorMessage });
    return {
      content: [{ type: "text" as const, text: errorMessage }],
      structuredContent: envelope,
      isError: true as const
    };
  }
  const diagnosticRef = errorMessage === GENERIC_MCP_TOOL_ERROR ? randomUUID() : undefined;
  logRawMcpToolError(
    diagnosticRef ? `${context} diagnosticRef=${diagnosticRef}` : context,
    normalizedError
  );
  const boundProjectId = normalizedError && typeof normalizedError === "object" &&
    typeof (normalizedError as { boundProjectId?: unknown }).boundProjectId === "string"
    ? (normalizedError as { boundProjectId: string }).boundProjectId
    : undefined;
  const requestedProjectId = normalizedError instanceof McpRepoBindingScopeError
    ? normalizedError.requestedProjectId : undefined;
  const requestedWorkspaceId = normalizedError instanceof McpRepoBindingScopeError
    ? normalizedError.requestedWorkspaceId : undefined;
  const bindingFailure = normalizedError instanceof McpRepoBindingScopeError && normalizedError.bindingFailure;
  const guidance = scopeMismatch
    ? bindingFailure
      ? `This repository's binding to project ${boundProjectId ?? "in .serai/config.json"} could not be verified. Run hub doctor to inspect the binding.`
      : `Requested ${requestedProjectId ? `project ${requestedProjectId}` : requestedWorkspaceId ? `workspace ${requestedWorkspaceId}` : "scope"} differs from this repository's binding to project ${boundProjectId ?? "in .serai/config.json"}. Omit caller scope fields or use the repository-bound IDs.`
    : "Use diagnosticRef to correlate the server log or receipt, then run hub doctor if the failure repeats.";
  const envelope = buildMcpFailureEnvelope(normalizedError, {
    message: errorMessage,
    ...(diagnosticRef ? { diagnosticRef } : {}),
    recovery: guidance
  });
  const payload = scopeMismatch
    ? {
        error: "mcp_scope_mismatch",
        guidance,
        ...envelope,
        ...(boundProjectId ? { boundProjectId } : {}),
        ...(requestedProjectId ? { requestedProjectId } : {}),
        ...(requestedWorkspaceId ? { requestedWorkspaceId } : {})
      }
    : {
        error: "mcp_internal_error",
        guidance,
        ...envelope
      };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true as const
  };
}

function structuredMcpToolError(payload: Record<string, unknown>) {
  // Refusals can contain caller-authored labels, not just messages in failure.
  // Sanitize the whole payload once, then publish the same value in both channels.
  const projected = redactAgentVisibleValue({
    ...payload,
    failure: buildMcpFailureEnvelope(payload, {
      message: typeof payload.message === "string" ? payload.message : "The requested tool could not execute."
    }).failure
  }) as Record<string, unknown>;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(projected) }],
    structuredContent: projected,
    isError: true as const
  };
}

export function structuredDiscoveryError(payload: Record<string, unknown>) {
  // These refusals are hub-authored. Keep their actionable text and routes while
  // projecting one local envelope; provider payloads still use jsonResponse's trust boundary.
  const envelope = buildMcpFailureEnvelope(payload, {
    message: typeof payload.message === "string" ? payload.message : "The tool contract is unavailable.",
    ...(typeof payload.recovery === "string" ? { recovery: payload.recovery } : {})
  });
  const projected = redactAgentVisibleValue({ ...payload, ...envelope }) as Record<string, unknown>;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(projected) }],
    structuredContent: projected,
    isError: true as const
  };
}

// Compatibility totals retain the first text block's established accounting. The additive
// delivery capture binds the complete final MCP tool-result object only AFTER the native
// stdout writer completes. Handler return/SDK cancellation is not emission. Direct dispatcher
// observations retain compatibility totals without delivery evidence. Host prompt projection
// and remote receipt remain outside the writer's application boundary.
const MCP_CONTEXT_OUTPUT_KINDS: Record<string, BenchContextOutputPayload["outputKind"]> = {
  hub_session_start: "session-start",
  hub_get_context_frame: "context-frame",
  hub_get_context: "context-bundle",
  hub_read_context_resource: "context-frame",
  hub_load_sources: "load",
  hub_load_handoff: "load",
  hub_list_documents: "document",
  hub_get_document_content: "document",
  hub_get_document_context: "document",
  hub_search_documents: "document",
  hub_get_document_lines: "document",
  hub_get_document_history: "document",
  hub_get_document_backlinks: "document",
  hub_document_provenance: "document",
  hub_document_gardener: "document",
  hub_document_graph: "document",
  hub_get_memory_provider: "memory",
  hub_search_external_memory: "memory",
  hub_search_memories: "memory",
  hub_list_memories: "memory",
  hub_plan_memory_offload: "memory",
  // Canonical skill verbs only: an old name is resolved to its canonical BEFORE
  // executeToolEntry runs, so an alias key here would be dead weight.
  hub_skill: "skill",
  hub_skill_get: "skill",
  hub_skill_find: "skill",
  hub_skill_list: "skill",
  hub_skill_doctor: "skill"
};

function firstTextContent(result: unknown): string | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    if ((item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string") {
      return (item as { text: string }).text;
    }
  }
  return undefined;
}

async function newMcpBenchTraceCollector(
  workspaceId?: string,
  options: { tuning?: HubTuning; sessionRef?: string } = {}
): Promise<BenchTraceCollector | undefined> {
  if (!benchTraceCaptureEnabled()) return undefined;
  const tuningVersion = options.tuning
    ? options.tuning.tuningVersion
    : workspaceId
      ? (await resolveWorkspaceTuning(getRuntimeStore(), workspaceId)).tuningVersion
      : DEFAULT_TUNING.tuningVersion;
  return createBufferingBenchTraceCollector({
    codeVersion: process.env.SERAI_COMMIT ?? "dev",
    tuningVersion,
    sessionRef: options.sessionRef
  });
}

async function persistMcpBenchTraces(collector: BenchTraceCollector | undefined): Promise<void> {
  if (!collector?.enabled) return;
  const records = collector.drain();
  if (!records.length) return;
  try {
    await getRuntimeStore().appendBenchTraces(records);
  } catch {
    // Best-effort: token-accounting telemetry cannot affect the MCP call result.
  }
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

async function emitMcpContextOutputTrace(input: {
  toolName: string;
  scopedInput: Record<string, unknown>;
  result: unknown;
  workspaceId: string;
  actorId?: string;
}): Promise<void> {
  const outputKind = MCP_CONTEXT_OUTPUT_KINDS[input.toolName];
  if (!outputKind || !benchTraceCaptureEnabled()) return;
  const serialized = firstTextContent(input.result) ?? "";
  const sessionRef = stringField(input.scopedInput, "sessionId") ?? stringField(input.scopedInput, "runId");
  const collector = await newMcpBenchTraceCollector(input.workspaceId, { sessionRef });
  if (!collector?.enabled) return;
  const draft = buildContextOutputDraft({
      at: new Date().toISOString(),
      workspaceId: input.workspaceId,
      projectId: stringField(input.scopedInput, "projectId"),
      actorId: input.actorId ?? stringField(input.scopedInput, "actorId"),
      surface: (stringField(input.scopedInput, "surface") ?? "mcp") as AgentSurface,
      sessionRef,
      command: input.toolName,
      outputKind,
      serialized
    });
  if (server.isConnected()) {
    const source = contextDeliverySource(input.result);
    deferMcpContextDelivery(input.result, async serializedResult => {
      const written = {
        ...draft,
        at: new Date().toISOString(),
        payload: { ...draft.payload, delivery: captureContextDelivery({
          source, serialized: serializedResult, transport: "mcp.tool-result"
        }) }
      };
      // One terminal row per successful write; nothing is persisted for a result the SDK
      // drops after a cancellation, failed handler settlement, serialization or write.
      await runExclusiveOnStore(getRuntimeStore(), async () => {
        collector.emit(written);
        await persistMcpBenchTraces(collector);
        settleDeferredRuntimeStore();
      });
    });
  } else {
    // Existing direct-dispatch observations are compiler/application-output measurements,
    // not a confirmed transport emission, and must never acquire an additive delivery row.
    collector.emit(draft);
    await persistMcpBenchTraces(collector);
  }
}

export interface McpLatencyTracerDependencies {
  durableRuntime?: boolean;
  env?: LatencyBudgetEnv;
  random?: () => number;
}

export async function newMcpLatencyTracer(input: {
  toolName: string;
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
}, dependencies: McpLatencyTracerDependencies = {}): Promise<LatencyTracer | undefined> {
  try {
    if (!input.workspaceId) return undefined;
    const backendKind = getRuntimeStore().capabilities.backendKind;
    const sampleRate = resolveLatencyCaptureSampleRate({
      durableRuntime: dependencies.durableRuntime ?? (
        backendKind === "supabase" || backendKind === "jsonl"
      ),
      env: dependencies.env
    });
    if (sampleRate <= 0) return undefined;
    return createLatencyTracer({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: "mcp",
      requestId: input.toolName,
      unitKind: "request",
      unitName: `mcp.${input.toolName}`,
      metadata: { toolName: input.toolName },
      sampleRate,
      random: dependencies.random,
      codeVersion: process.env.SERAI_COMMIT ?? "dev"
    });
  } catch {
    return undefined;
  }
}

export type McpLatencyBudgetEnv = LatencyBudgetEnv;

export interface McpLatencyMetricPersistence {
  flush?: () => Promise<void>;
  beginTracking?: () => unknown;
  sealTracking?: (token: unknown) => boolean | void;
  consumeTracking?: (token: unknown) => LatencyWriteTrackingOutcome | undefined;
}

function discardUndurableMcpMetricSnapshots(
  store: HubStore,
  appended: Readonly<ReturnType<typeof appendMetricSnapshots>>,
  indexes: readonly number[]
): void {
  const discardedIds = new Set(indexes.map((index) => appended[index]?.id).filter(Boolean));
  if (discardedIds.size === 0) return;
  const dataset = store.snapshot();
  dataset.metricSnapshots = dataset.metricSnapshots.filter((row) => !discardedIds.has(row.id));
}

export async function flushMcpDroppedLatencySignalMetrics(
  store: HubStore,
  scope: { workspaceId: string; projectId?: string; surface?: AgentSurface },
  recordedAt = new Date().toISOString(),
  persistence: McpLatencyMetricPersistence = {}
): Promise<number> {
  return persistDroppedLatencySignalMetrics({
    append: (rows) => appendMetricSnapshots(store, scope, rows),
    discard: (appended, indexes) => discardUndurableMcpMetricSnapshots(store, appended, indexes),
    flush: persistence.flush,
    beginTracking: persistence.beginTracking,
    sealTracking: persistence.sealTracking,
    consumeTracking: persistence.consumeTracking
  }, recordedAt, scope);
}

export interface McpProductionLatencyPersistence extends McpLatencyMetricPersistence {
  store?: HubStore;
  env?: LatencyBudgetEnv;
}

let mcpLatencyPersistenceTail: Promise<unknown> = Promise.resolve();

function runExclusiveMcpLatencyPersistence<T>(fn: () => Promise<T>): Promise<T> {
  const run = mcpLatencyPersistenceTail.then(fn, fn);
  mcpLatencyPersistenceTail = run.then(() => undefined, () => undefined);
  return run;
}

function recordMcpLatencyPersistenceFailure(
  reason: string,
  scope: { workspaceId: string; projectId?: string; surface?: AgentSurface }
): void {
  try {
    recordDroppedLatencySignal(reason, 1, scope);
  } catch {
    // Failure accounting is itself best-effort and must not escape into the MCP result.
  }
}

export async function persistMcpLatencySpans(
  tracer: LatencyTracer | undefined,
  persistence: McpProductionLatencyPersistence = {}
): Promise<void> {
  let signalScope: { workspaceId: string; projectId?: string; surface?: AgentSurface } | undefined;
  try {
    if (!tracer?.enabled) return;
    const drained = tracer.drain();
    if (!drained.length) return;
    const first = drained[0]!;
    signalScope = {
      workspaceId: first.workspaceId,
      projectId: first.projectId,
      surface: first.surface ?? "mcp"
    };
    await runExclusiveMcpLatencyPersistence(async () => {
      let records = drained;
      const store = persistence.store ?? getRuntimeStore();
      const backendKind = store.capabilities.backendKind;
      const decision = await resolveAuthoritativeProductionLatencyCaptureDecision({
        store,
        workspaceId: first.workspaceId,
        projectId: first.projectId,
        surface: signalScope!.surface,
        durableRuntime: backendKind === "supabase" || backendKind === "jsonl",
        env: persistence.env
      });
      if (decision) {
        records = applyProductionLatencyCaptureDecision(records, decision);
        const useRuntimePersistence = persistence.store === undefined;
        const beginTracking = persistence.beginTracking ?? (
          useRuntimePersistence && getRuntimeStoreExtras().beginTrackedWriteBatch
            ? () => getRuntimeStoreExtras().beginTrackedWriteBatch!()
            : undefined
        );
        const sealTracking = persistence.sealTracking ?? (
          useRuntimePersistence && getRuntimeStoreExtras().sealTrackedWriteBatch
            ? (token: unknown) => getRuntimeStoreExtras().sealTrackedWriteBatch!(token)
            : undefined
        );
        const consumeTracking = persistence.consumeTracking ?? (
          useRuntimePersistence && getRuntimeStoreExtras().consumeTrackedWriteBatch
            ? (token: unknown) => getRuntimeStoreExtras().consumeTrackedWriteBatch!(token)
            : undefined
        );
        await flushMcpDroppedLatencySignalMetrics(store, signalScope!, new Date().toISOString(), {
          flush: persistence.flush ?? (useRuntimePersistence ? flushRuntimeStore : undefined),
          beginTracking,
          sealTracking,
          consumeTracking
        });
      }
      if (!records.length) return;
      try {
        await store.appendBenchLatencySpans(records);
      } catch {
        recordMcpLatencyPersistenceFailure(LATENCY_SIGNAL_LOSS_REASONS.rawWriteFailure, signalScope!);
        // Best-effort: telemetry cannot affect the MCP call result.
      }
    });
  } catch {
    if (signalScope) {
      recordMcpLatencyPersistenceFailure(LATENCY_SIGNAL_LOSS_REASONS.policyFailure, signalScope);
    }
    // Snapshot, policy, count, loss-metric, and persistence failures are all telemetry exhaust.
  }
}

export async function finishAndPersistMcpLatency(
  tracer: LatencyTracer | undefined,
  status: "ok" | "error" = "ok",
  metadata?: Record<string, unknown>,
  persistence: McpProductionLatencyPersistence = {}
): Promise<void> {
  try {
    if (!tracer?.enabled) return;
    tracer.finish(status, metadata);
    await persistMcpLatencySpans(tracer, persistence);
  } catch {
    // Finishing latency telemetry must preserve both successful results and original errors.
  }
}

const rawSchemaValidators = new WeakMap<object, JsonSchemaValidator<Record<string, unknown>>>();

function validatorForRawSchema(rawInputSchema: Record<string, unknown>): JsonSchemaValidator<Record<string, unknown>> {
  const cached = rawSchemaValidators.get(rawInputSchema);
  if (cached) return cached;
  // Provider schemas are independent contracts: a different tool or a refreshed schema may
  // reuse the same upstream $id. Match core validation by isolating AJV's $id registry, while
  // retaining the compiled validator cache for repeated use of this exact schema object.
  const compiled = new AjvJsonSchemaValidator()
    .getValidator<Record<string, unknown>>(rawInputSchema as JsonSchemaType);
  rawSchemaValidators.set(rawInputSchema, compiled);
  return compiled;
}

export function validateRawToolInput(
  name: string,
  rawInputSchema: Record<string, unknown>,
  args: unknown
): Record<string, unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error(`Tool ${name} expects an object input.`);
  }
  const validation = validatorForRawSchema(rawInputSchema)(args);
  if (!validation.valid) {
    throw new Error(`Tool ${name} input failed JSON Schema validation: ${validation.errorMessage}`);
  }
  return validation.data;
}

async function parseMcpToolInput(name: string, entry: DeferredToolEntry, args: unknown): Promise<Record<string, unknown>> {
  if (entry.rawInputSchema) {
    // MCP permits tools/call to omit arguments. Validate that absence as an empty
    // object without accepting malformed explicit null/scalar/array inputs.
    return validateRawToolInput(name, entry.rawInputSchema, args === undefined ? {} : args);
  }
  const schema = entry.runtimeInputSchema ?? prepareRuntimeInputSchema(name, entry);
  return schema.parseAsync(args ?? {});
}

function prepareRuntimeInputSchema(name: string, entry: DeferredToolEntry): NonNullable<DeferredToolEntry["runtimeInputSchema"]> {
  const publicSchema = publishToolSchema(name, entry.inputSchema, { stripScope: STRIP_SERVER_SCOPE });
  const schema = z.object(publicSchema as ZodRawShape);
  return (entry.runtimeInputSchema = entry.options.strictInput ? schema.strict() : schema);
}

// H13: the runtime store is a process-global, long-lived singleton shared by BOTH the stdio
// dispatch (executeToolEntry) and the HTTP tunnel (http.ts) — index.ts wires both surfaces to
// this same runtime store in one process. The per-call lifecycle hydrate -> handler -> flush
// mutates that shared snapshot: on the live (Supabase) backend, refresh REPLACES the in-memory
// facets for ONE scope, and appendReceipt derives previousReceiptHash/sequence by scanning the
// hydrated receipts window. With no serialization, two concurrent different-scope calls can swap
// the dataset mid-call — resetting an appended receipt's sequence/previousReceiptHash and
// breaking the WORM hash chain (and likewise reading another scope's facets).
//
// Serialize the lifecycle per store INSTANCE via a chained-promise mutex keyed through a
// WeakMap, so stdio and tunnel calls against the same store never overlap, while independent
// stores (e.g. fresh per-test stores) stay fully parallel. No handler re-enters this wrapper
// (handlers call invokeToolThroughHub / store methods directly, never executeToolEntry or the
// tunnel handler), so the chain cannot deadlock; a rejected run never wedges the lock.
//
// The registry lives on globalThis so the stdio dispatch (this module) and the HTTP tunnel
// (http.ts) share ONE per-store lock chain across surfaces WITHOUT http.ts importing this
// module: importing server-context.ts binds `runtimeSeed` from the environment at import time,
// and http.ts is imported (e.g. by the surface-parity test) before SERAI_RUNTIME_MODE is set,
// which would seed the runtime store empty. A process-wide WeakMap keyed on the store instance
// keeps both surfaces serialized while http.ts stays free of a server-context.ts import.
export function storeLifecycleLockRegistry(): WeakMap<object, Promise<unknown>> {
  const globalScope = globalThis as { __seraiStoreLifecycleLocks?: WeakMap<object, Promise<unknown>> };
  return (globalScope.__seraiStoreLifecycleLocks ??= new WeakMap<object, Promise<unknown>>());
}

export function runExclusiveOnStore<T>(store: object, fn: () => Promise<T>): Promise<T> {
  const locks = storeLifecycleLockRegistry();
  const previous = locks.get(store) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  locks.set(store, run.then(() => undefined, () => undefined));
  return run;
}

const runtimeStoreDatasetGenerations = new WeakMap<object, number>();
const appliedRefreshHandleGenerations = new WeakMap<object, number>();

export function datasetGeneration(store: object): number {
  return runtimeStoreDatasetGenerations.get(store) ?? 0;
}

function bumpDatasetGeneration(store: object): number {
  const next = datasetGeneration(store) + 1;
  runtimeStoreDatasetGenerations.set(store, next);
  return next;
}

async function prepareRuntimeStoreRefresh(
  scope: Partial<ListRunEventsInput>,
  options: SupabaseRefreshOptions,
  latencyTracer: LatencyTracer | undefined
): Promise<{ generation: number; handle: RefreshHandle }> {
  const generation = await runExclusiveOnStore(getRuntimeStore(), async () => {
    throwIfMcpRequestCancelled(options.signal);
    await runWithLatencyTracer(latencyTracer, () => flushRuntimeStore());
    throwIfMcpRequestCancelled(options.signal);
    return datasetGeneration(getRuntimeStore());
  });
  throwIfMcpRequestCancelled(options.signal);
  try {
    const handle = await runWithLatencyTracer(
      latencyTracer,
      () => getRuntimeStoreExtras().prepareRefresh!(scope, options)
    );
    throwIfMcpRequestCancelled(options.signal);
    return { generation, handle };
  } catch (error) {
    if (isHydrationAbortedError(error) || options.signal?.aborted) {
      throw new McpRequestCancelledError();
    }
    throw error;
  }
}

async function applyPreparedRefreshOrHydrate(
  prepared: { generation: number; handle: RefreshHandle },
  scope: Partial<ListRunEventsInput>,
  options: SupabaseRefreshOptions,
  latencyTracer: LatencyTracer | undefined
): Promise<void> {
  throwIfMcpRequestCancelled(options.signal);
  const currentGeneration = datasetGeneration(getRuntimeStore());
  if (prepared.generation === currentGeneration) {
    getRuntimeStoreExtras().commitRefresh!(prepared.handle);
    const appliedGeneration = bumpDatasetGeneration(getRuntimeStore());
    appliedRefreshHandleGenerations.set(prepared.handle, appliedGeneration);
    return;
  }
  if (appliedRefreshHandleGenerations.get(prepared.handle) === currentGeneration) {
    // Identical single-flight joiners receive the same mutable handle object. The first
    // joiner applies it; later joiners reuse that live projection only while no handler
    // or other refresh has advanced the generation.
    return;
  }
  await runWithLatencyTracer(latencyTracer, () => hydrateRuntimeStore(scope, options));
  throwIfMcpRequestCancelled(options.signal);
  bumpDatasetGeneration(getRuntimeStore());
}

function createToolHandlerContext(
  dataset: HubDataset,
  store: HubStore,
  scopedInput: Record<string, unknown>,
  rawInput?: Record<string, unknown>
): ToolHandlerContext {
  // Read handlers get an isolated store. Preserve the hydration verdict captured
  // under the lifecycle lock and use that same projection for direct dataset reads,
  // so later refreshes cannot change either authority or content seen by the handler.
  const handlerDataset = store === getRuntimeStore() ? dataset : store.snapshot();
  if (store !== getRuntimeStore()) {
    const hydrationDiagnostics = getDatasetHydrationDiagnostics(dataset);
    if (hydrationDiagnostics) setDatasetHydrationDiagnostics(handlerDataset, hydrationDiagnostics);
    Object.assign(store, {
      readSourceBackendKind: getRuntimeStore().capabilities.backendKind,
      // Hydrated ledgers are bounded projections. Counts must use the backend's
      // authoritative query while all other reads retain their isolated snapshot.
      countLedgerWindow: (input: Parameters<HubStore["countLedgerWindow"]>[0]) => {
        if (input.workspaceId !== scopedInput.workspaceId || input.projectId !== scopedInput.projectId) {
          throw new Error("Ledger count scope must match the authenticated request.");
        }
        return getRuntimeStore().countLedgerWindow(input);
      },
      ...(getRuntimeStoreExtras().lastHydrationDegrade
        ? { lastHydrationDegrade: structuredClone(getRuntimeStoreExtras().lastHydrationDegrade) }
        : {})
    });
  }
  return {
    dataset: handlerDataset,
    store,
    sourceBackendCapabilities: { ...getRuntimeStore().capabilities },
    scopedInput,
    ...(rawInput ? { rawInput } : {}),
    skillHintAnnCacheForSession: (sessionId) => skillHintAnnCacheForSession(scopedInput, sessionId),
    transportCapabilities: resolveStdioTransportCapabilities()
  };
}

async function executeToolEntryWithPreparedRefresh(input: {
  name: string;
  entry: DeferredToolEntry;
  rawInput: Record<string, unknown>;
  repoBoundInput: Record<string, unknown>;
  repoBinding?: BoundMcpRepoBinding;
  effect: "read" | "mutate";
  settlementPolicy: ReturnType<typeof toolSettlementPolicyFor>;
  settleOutsideLock: boolean;
  proxyDomainLoad: boolean;
  discoveryTool: boolean;
  signal?: AbortSignal;
}) {
  const {
    name,
    entry,
    rawInput,
    repoBoundInput,
    repoBinding,
    effect,
    settlementPolicy,
    settleOutsideLock,
    proxyDomainLoad,
    discoveryTool,
    signal
  } = input;
  const { handler, options: entryOptions } = entry;
  const normalizedInput = normalizeRuntimeInput(repoBoundInput);
  const optionBoundInput = entryOptions.authBinding
    ? { ...normalizedInput, ...entryOptions.authBinding(normalizedInput) }
    : normalizedInput;
  const authBindingAliasResolutionRequired = repoBinding
    ? requiresRepoAliasResolution(optionBoundInput, repoBinding)
    : false;
  const normalizedAuthBinding = repoBinding
    ? authBindingAliasResolutionRequired
      ? await runExclusiveOnStore(getRuntimeStore(), () => normalizeRepoBoundRuntimeInput(
          optionBoundInput,
          repoBinding,
          typeof normalizedInput.workspaceId === "string" ? normalizedInput.workspaceId : undefined
        ))
      : await normalizeRepoBoundRuntimeInput(
          optionBoundInput,
          repoBinding,
          typeof normalizedInput.workspaceId === "string" ? normalizedInput.workspaceId : undefined
        )
    : undefined;
  const boundInput = normalizedAuthBinding
    ? applyRepoBindingWithGuidance(normalizedAuthBinding.input, normalizedAuthBinding.binding)
    : optionBoundInput;

  const auth = authenticateMcpRequest(boundInput, getRuntimeStore().snapshot().actors);
  const requiresActorAccess = name !== "hub_identify_agent";
  if (requiresActorAccess && !auth.actorId) {
    throw new Error("An authenticated actor is required for scoped MCP tools.");
  }
  const durableScope = auth.claims
    ? await resolveEffectiveMcpScope({
        store: getRuntimeStore(),
        claims: auth.claims,
        request: {
          workspaceId: typeof boundInput.workspaceId === "string" ? boundInput.workspaceId : undefined,
          projectId: typeof boundInput.projectId === "string" ? boundInput.projectId : undefined,
          actorId: typeof boundInput.actorId === "string" ? boundInput.actorId : undefined
        },
        projectSource: repoBinding ? "repo-binding" : "request",
        surface: typeof boundInput.surface === "string" ? boundInput.surface as AgentSurface : "mcp"
      })
    : undefined;
  const effectiveAuth = durableScope
    ? { ...auth, workspaceId: durableScope.workspaceId, projectId: durableScope.projectId, actorId: durableScope.actorId }
    : auth;
  const scopedInput: Record<string, unknown> = { ...boundInput, workspaceId: effectiveAuth.workspaceId };
  if (effectiveAuth.projectId !== undefined) scopedInput.projectId = effectiveAuth.projectId;
  if (effectiveAuth.actorId !== undefined) scopedInput.actorId = effectiveAuth.actorId;
  const projectId = typeof scopedInput.projectId === "string" ? scopedInput.projectId : undefined;
  const latencyTracer = await newMcpLatencyTracer({
    toolName: name,
    workspaceId: effectiveAuth.workspaceId,
    projectId,
    actorId: effectiveAuth.actorId
  });
  const hydrationScope = runEventHydrationInput(name, { workspaceId: effectiveAuth.workspaceId, projectId }, scopedInput);
  const hydrationOptions = { ...hydrateOptionsForMcpTool(name, scopedInput, entry), signal };
  const kernelOnly = hydrationOptions.sections?.every((section) => section === "kernel") === true;
  const discoveryHydratesIdentity = discoveryTool &&
    hydrationOptions.sections?.includes("kernel") === true;
  const identityHydrationOptions: SupabaseRefreshOptions = kernelOnly || discoveryHydratesIdentity
    ? hydrationOptions
    : hydrationOptions.contextReadRequirements
      ? { ...contextReadPreflightOptions(), signal }
      : { sections: ["kernel"], signal };

  const assertCurrentIdentity = (identitySnapshot: HubDataset): void => {
    assertMcpActorOwner(scopedInput, identitySnapshot.actors, effectiveAuth.claims);
    if (!requiresActorAccess && !effectiveAuth.claims) return;
    const access = resolveActorAccess(identitySnapshot, effectiveAuth.workspaceId, effectiveAuth.actorId);
    if (!access.actor) {
      throw new Error(`MCP actor ${effectiveAuth.actorId} is not registered in workspace ${effectiveAuth.workspaceId}.`);
    }
    if (!access.role) {
      throw new Error(`MCP actor ${effectiveAuth.actorId} has no active access to workspace ${effectiveAuth.workspaceId}.`);
    }
    if (effectiveAuth.claims) {
      assertCurrentHubTokenActor(effectiveAuth.claims, effectiveAuth, access, repoBinding ? "repo-binding" : "request");
    }
    if (projectId && !identitySnapshot.projects.some(
      (project) => project.workspaceId === effectiveAuth.workspaceId && project.id === projectId
    )) {
      throw new Error(`Project ${projectId} is not available in workspace ${effectiveAuth.workspaceId}.`);
    }
  };

  const finishUnderLock = async (
    prepared: { generation: number; handle: RefreshHandle },
    refreshOptions: SupabaseRefreshOptions
  ) => runExclusiveOnStore(getRuntimeStore(), async () => {
    await applyPreparedRefreshOrHydrate(
      prepared,
      hydrationScope,
      refreshOptions,
      latencyTracer
    );
    const dataset = getRuntimeStore().snapshot();
    assertCurrentIdentity(dataset);
    if (hydrationOptions.contextReadRequirements) {
      assertContextReadHydrationPlan(hydrationOptions.contextReadRequirements, hydrationOptions);
      enforceContextReadRequirements(dataset, hydrationOptions.contextReadRequirements,
        getRuntimeStore().capabilities.backendKind, hydrationScope);
    }
    const handlerContext = createToolHandlerContext(
      dataset,
      effect === "read" ? new InMemoryHubStore(dataset) : getRuntimeStore(),
      scopedInput,
      entry.rawInputSchema ? rawInput : undefined
    );
    if (effect === "read") {
      return {
        readHandler: true as const,
        handlerContext,
        latencyTracer,
        scopedInput,
        workspaceId: effectiveAuth.workspaceId,
        actorId: effectiveAuth.actorId
      };
    }

    let handlerStarted = false;
    try {
      let result: any;
      handlerStarted = true;
      if (proxyDomainLoad) {
        result = loadRequestedProxyTools(scopedInput);
      } else {
        result = await runWithLatencyTracer(latencyTracer, () => handler(scopedInput, handlerContext));
        if (name === "hub_session_start") {
          const { specs } = regenerateProxyTools(scopedInput);
          result = finalizeSessionStartRecommendedToolSets(result, specs);
        }
      }
      bumpDatasetGeneration(getRuntimeStore());
      handlerStarted = false;
      await emitMcpContextOutputTrace({
        toolName: name,
        scopedInput,
        result,
        workspaceId: effectiveAuth.workspaceId,
        actorId: effectiveAuth.actorId
      });
      if (settlementPolicy === "sync") {
        await runWithLatencyTracer(latencyTracer, () => flushRuntimeStore());
        await finishAndPersistMcpLatency(latencyTracer);
        return { result, settled: true as const, readHandler: false as const };
      }
      return { result, settled: false as const, readHandler: false as const, latencyTracer };
    } catch (error) {
      if (handlerStarted) bumpDatasetGeneration(getRuntimeStore());
      await runWithLatencyTracer(latencyTracer, () => flushRuntimeStore());
      await finishAndPersistMcpLatency(latencyTracer, "error", {
        phase: "handler",
        error: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  });

  throwIfMcpRequestCancelled(signal);
  const identityPrepared = await prepareRuntimeStoreRefresh(
    hydrationScope,
    identityHydrationOptions,
    latencyTracer
  );
  let lockedResult;
  if (kernelOnly || discoveryHydratesIdentity) {
    lockedResult = await finishUnderLock(identityPrepared, identityHydrationOptions);
  } else {
    await runExclusiveOnStore(getRuntimeStore(), async () => {
      await applyPreparedRefreshOrHydrate(
        identityPrepared,
        hydrationScope,
        identityHydrationOptions,
        latencyTracer
      );
      assertCurrentIdentity(getRuntimeStore().snapshot());
    });
    const facetPrepared = await prepareRuntimeStoreRefresh(
      hydrationScope,
      hydrationOptions,
      latencyTracer
    );
    lockedResult = await finishUnderLock(facetPrepared, hydrationOptions);
  }

  if (lockedResult.readHandler) {
    try {
      const result = await runWithLatencyTracer(
        lockedResult.latencyTracer,
        () => handler(lockedResult.scopedInput, lockedResult.handlerContext)
      );
      await runExclusiveOnStore(getRuntimeStore(), () => emitMcpContextOutputTrace({
        toolName: name,
        scopedInput: lockedResult.scopedInput,
        result,
        workspaceId: lockedResult.workspaceId,
        actorId: lockedResult.actorId
      }));
      settleDeferredRuntimeStore();
      await finishAndPersistMcpLatency(lockedResult.latencyTracer);
      return result;
    } catch (error) {
      await runExclusiveOnStore(getRuntimeStore(), () => runWithLatencyTracer(
        lockedResult.latencyTracer,
        () => flushRuntimeStore()
      ));
      await finishAndPersistMcpLatency(lockedResult.latencyTracer, "error", {
        phase: "handler",
        error: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  }

  if (!lockedResult.settled) {
    if (settleOutsideLock) settleDeferredRuntimeStore();
    await finishAndPersistMcpLatency(lockedResult.latencyTracer);
  }
  return lockedResult.result;
}

export async function executeToolEntry(
  name: string,
  entry: DeferredToolEntry,
  input: Record<string, unknown>,
  options: { signal?: AbortSignal } = {}
) {
  const { handler, options: entryOptions } = entry;
  const proxyDomainLoad = name === "hub_load_tools" && input.domain === PROXY_TOOL_DOMAIN;
  const discoveryTool = name === "hub_find_tools" || name === "hub_get_tool_schema";
  const processLocalDiscovery = discoveryTool && (
    (name === "hub_find_tools" && input.scope === "hub") ||
    (name === "hub_get_tool_schema" && typeof input.name === "string" && Object.hasOwn(HUB_TOOL_DOMAIN_MAP, input.name)) ||
    (!hubTokenAuthIsRequired() && !process.env.SERAI_HUB_TOKEN && typeof input.hubToken !== "string")
  );
  const discoveryRepoScope = discoveryTool
    ? resolveStdioMcpRepoScope({ surface: input.surface })
    : undefined;

  if (discoveryRepoScope?.kind === "unbound") {
    const dataset = createEmptyDataset();
    return handler(input, createToolHandlerContext(
      dataset,
      new InMemoryHubStore(dataset),
      { ...discoveryRepoScope.response }
    ));
  }

  // The lazy bootstrap manifest is process-local metadata: it neither authenticates
  // nor reads/writes hub state, so it remains available to an unbound client.
  if ((name === "hub_load_tools" && !proxyDomainLoad) || processLocalDiscovery) {
    const dataset = getRuntimeStore().snapshot();
    return handler(input, createToolHandlerContext(dataset, new InMemoryHubStore(dataset), input));
  }
  if (proxyDomainLoad && !hubTokenAuthIsRequired() && (
    typeof input.workspaceId !== "string" || typeof input.actorId !== "string"
  )) {
    return jsonResponse({
      error: "authentication_required",
      domain: PROXY_TOOL_DOMAIN,
      reason: "An authenticated actor is required to generate governed proxy tools."
    });
  }

  // Identity/setup tools may establish or inspect the durable actor identity without
  // selecting repository context. Every other filesystem MCP tool is repo-scoped.
  const repoScope = discoveryRepoScope ?? (
    name === "hub_identify_agent" || name === "hub_create_hub_token"
      ? { kind: "not-filesystem" as const }
      : resolveStdioMcpRepoScope({
          surface: input.surface,
          repoRoot: name === "hub_session_start" ? input.repoRoot : undefined
        })
  );
  if (repoScope.kind === "unbound") {
    return jsonResponse(repoScope.response);
  }

  // Unbound/bypassed calls above perform no auth, hydration, handler, receipt, or flush.
  // A bound filesystem request verifies its credential against any canonical binding fields
  // before resolving aliases. Human-readable refs from either the request OR .serai/config.json
  // need a durable existence probe; run those probes only after authentication and under the
  // store lifecycle lock so missing/invalid callers cannot use binding errors as an oracle.
  // The canonical binding assertion still runs after resolution, keeping unknown and
  // cross-project aliases fail closed.
  const repoAliasResolutionRequired = repoScope.kind === "bound" &&
    requiresRepoAliasResolution(input, repoScope.binding);
  // Inferred local identities have no JWT claims, but still need a live revocation
  // and membership gate before alias resolution, hydration, or handler execution.
  if (name !== "hub_create_hub_token" && !input.hubToken && !process.env.SERAI_HUB_TOKEN) {
    await runExclusiveOnStore(getRuntimeStore(), () => validateLocalMcpEnrollmentIdentity(getRuntimeStore()));
  }
  const preliminaryRepoAuth = repoScope.kind === "bound"
    ? authenticateMcpRequest(repoBindingAuthInput(input, repoScope.binding))
    : undefined;
  const normalizedRepoBound = repoScope.kind === "bound"
    ? repoAliasResolutionRequired
      ? await runExclusiveOnStore(getRuntimeStore(), () => normalizeRepoBoundRuntimeInput(
          input,
          repoScope.binding,
          preliminaryRepoAuth?.workspaceId
        ))
      : await normalizeRepoBoundRuntimeInput(input, repoScope.binding, preliminaryRepoAuth?.workspaceId)
    : undefined;
  const repoBinding = normalizedRepoBound?.binding ?? (
    repoScope.kind === "bound" ? normalizedRepoBinding(repoScope.binding) : undefined
  );
  const repoBoundInput = normalizedRepoBound
    ? applyRepoBindingWithGuidance(normalizedRepoBound.input, normalizedRepoBound.binding)
    : input;

  const effect = discoveryTool
    ? "read"
    : proxyDomainLoad || entry.rawInputSchema
      ? "mutate"
      : toolEffectFor(name, repoBoundInput);
  const settlementPolicy = entry.rawInputSchema
    ? toolSettlementPolicyFor("hub_invoke_tool")
    : toolSettlementPolicyFor(name);
  const settleOutsideLock = effect === "read" || settlementPolicy === "deferred";

  throwIfMcpRequestCancelled(options.signal);
  if (name !== "hub_create_hub_token" && typeof getRuntimeStoreExtras().prepareRefresh === "function") {
    if (typeof getRuntimeStoreExtras().commitRefresh !== "function") {
      throw new Error("Runtime store prepareRefresh requires commitRefresh.");
    }
    return executeToolEntryWithPreparedRefresh({
      name,
      entry,
      rawInput: input,
      repoBoundInput,
      repoBinding,
      effect,
      settlementPolicy,
      settleOutsideLock,
      proxyDomainLoad,
      discoveryTool,
      signal: options.signal
    });
  }
  const lockedResult = await runExclusiveOnStore(getRuntimeStore(), async () => {
    const lockRepoBinding = repoBinding;
    const normalizedInput = normalizeRuntimeInput(repoBoundInput);
    const optionBoundInput = entryOptions.authBinding
      ? { ...normalizedInput, ...entryOptions.authBinding(normalizedInput) }
      : normalizedInput;
    // An authBinding callback may derive scope from a nested report. Re-assert and
    // re-apply the cached repo scope so it can never override the filesystem binding.
    const normalizedAuthBinding = lockRepoBinding
      ? await normalizeRepoBoundRuntimeInput(optionBoundInput, lockRepoBinding)
      : undefined;
    const boundInput = normalizedAuthBinding
      ? applyRepoBindingWithGuidance(normalizedAuthBinding.input, normalizedAuthBinding.binding)
      : optionBoundInput;

    // hub_create_hub_token mints the token, so it is auth-exempt. Its schema keeps a
    // required workspaceId, so hydrate against it directly (R4: no ws_demo fallback).
    if (name === "hub_create_hub_token") {
      const latencyTracer = await newMcpLatencyTracer({
        toolName: name,
        workspaceId: typeof boundInput.workspaceId === "string" ? boundInput.workspaceId : undefined,
        projectId: typeof boundInput.projectId === "string" ? boundInput.projectId : undefined,
        actorId: typeof boundInput.actorId === "string" ? boundInput.actorId : undefined
      });
      throwIfMcpRequestCancelled(options.signal);
      await runWithLatencyTracer(latencyTracer, () => hydrateRuntimeStore({
        workspaceId: typeof boundInput.workspaceId === "string" ? boundInput.workspaceId : undefined,
        projectId: typeof boundInput.projectId === "string" ? boundInput.projectId : undefined
      }, { ...hydrateOptionsForMcpTool(name, boundInput), signal: options.signal }));
      throwIfMcpRequestCancelled(options.signal);
      let handlerStarted = false;
      try {
        const dataset = getRuntimeStore().snapshot();
        handlerStarted = true;
        const result = await runWithLatencyTracer(latencyTracer, () => handler(
          boundInput,
          createToolHandlerContext(dataset, getRuntimeStore(), boundInput)
        ));
        bumpDatasetGeneration(getRuntimeStore());
        handlerStarted = false;
        if (settlementPolicy === "sync") {
          await runWithLatencyTracer(latencyTracer, () => flushRuntimeStore());
          await finishAndPersistMcpLatency(latencyTracer);
          return { result, settled: true as const, readHandler: false as const };
        }
        return { result, settled: false as const, readHandler: false as const, latencyTracer };
      } catch (error) {
        if (handlerStarted) bumpDatasetGeneration(getRuntimeStore());
        await runWithLatencyTracer(latencyTracer, () => flushRuntimeStore());
        await finishAndPersistMcpLatency(latencyTracer, "error", { phase: "handler", error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    }

    // R4: derive the request identity from verified token claims after repository
    // scope has been injected. A project-bound JWT that disagrees with the repo is
    // still rejected by authenticateMcpRequest; workspace-only bootstrap JWTs inherit
    // the project exclusively from .serai/config.json.
    const auth = authenticateMcpRequest(boundInput, getRuntimeStore().snapshot().actors);
    const requiresActorAccess = name !== "hub_identify_agent";
    if (requiresActorAccess && !auth.actorId) {
      throw new Error("An authenticated actor is required for scoped MCP tools.");
    }
    // Resolve live durable enrollment scope before any runtime refresh. The initial
    // JWT check is intentionally side-effect free; this shared resolver is the one
    // authoritative project/owner/role/revocation gate for both stdio and HTTP.
    const durableScope = auth.claims
      ? await resolveEffectiveMcpScope({
          store: getRuntimeStore(),
          claims: auth.claims,
          request: {
            workspaceId: typeof boundInput.workspaceId === "string" ? boundInput.workspaceId : undefined,
            projectId: typeof boundInput.projectId === "string" ? boundInput.projectId : undefined,
            actorId: typeof boundInput.actorId === "string" ? boundInput.actorId : undefined
          },
          projectSource: repoBinding ? "repo-binding" : "request",
          surface: typeof boundInput.surface === "string" ? boundInput.surface as AgentSurface : "mcp"
        })
      : undefined;
    const effectiveAuth = durableScope
      ? { ...auth, workspaceId: durableScope.workspaceId, projectId: durableScope.projectId, actorId: durableScope.actorId }
      : auth;
    const scopedInput: Record<string, unknown> = { ...boundInput, workspaceId: effectiveAuth.workspaceId };
    if (effectiveAuth.projectId !== undefined) scopedInput.projectId = effectiveAuth.projectId;
    if (effectiveAuth.actorId !== undefined) scopedInput.actorId = effectiveAuth.actorId;
    const projectId = typeof scopedInput.projectId === "string" ? scopedInput.projectId : undefined;

    const latencyTracer = await newMcpLatencyTracer({
      toolName: name,
      workspaceId: effectiveAuth.workspaceId,
      projectId,
      actorId: effectiveAuth.actorId
    });
    const hydrationScope = runEventHydrationInput(name, { workspaceId: effectiveAuth.workspaceId, projectId }, scopedInput);
    const hydrationOptions = hydrateOptionsForMcpTool(name, scopedInput, entry);

    if (requiresActorAccess || effectiveAuth.claims) {
      // Hydrate identity rows alone first for every scoped tool, including
      // workspace-global calls. Unknown/disabled actors fail before any requested
      // knowledge/execution facet is fetched or any handler can emit output.
      const kernelOnly = hydrationOptions.sections?.every((section) => section === "kernel") === true;
      const discoveryHydratesIdentity = discoveryTool &&
        hydrationOptions.sections?.includes("kernel") === true;
      const identityHydrationOptions = kernelOnly || discoveryHydratesIdentity
        ? hydrationOptions
        : hydrationOptions.contextReadRequirements
          ? contextReadPreflightOptions()
          : { sections: ["kernel" as HubStoreHydrationFacetName] };
      throwIfMcpRequestCancelled(options.signal);
      await runWithLatencyTracer(latencyTracer, () => hydrateRuntimeStore(
        hydrationScope,
        { ...identityHydrationOptions, signal: options.signal }
      ));
      throwIfMcpRequestCancelled(options.signal);
      const identitySnapshot = getRuntimeStore().snapshot();
      assertMcpActorOwner(scopedInput, identitySnapshot.actors, effectiveAuth.claims);
      const access = resolveActorAccess(identitySnapshot, effectiveAuth.workspaceId, effectiveAuth.actorId);
      if (!access.actor) {
        throw new Error(`MCP actor ${effectiveAuth.actorId} is not registered in workspace ${effectiveAuth.workspaceId}.`);
      }
      if (!access.role) {
        throw new Error(`MCP actor ${effectiveAuth.actorId} has no active access to workspace ${effectiveAuth.workspaceId}.`);
      }
      if (effectiveAuth.claims) {
        assertCurrentHubTokenActor(effectiveAuth.claims, effectiveAuth, access, repoBinding ? "repo-binding" : "request");
      }
      if (projectId && !identitySnapshot.projects.some((project) => project.workspaceId === effectiveAuth.workspaceId && project.id === projectId)) {
        throw new Error(`Project ${projectId} is not available in workspace ${effectiveAuth.workspaceId}.`);
      }
      if (!kernelOnly && !discoveryHydratesIdentity) {
        throwIfMcpRequestCancelled(options.signal);
        await runWithLatencyTracer(latencyTracer, () => hydrateRuntimeStore(
          hydrationScope,
          { ...hydrationOptions, signal: options.signal }
        ));
        throwIfMcpRequestCancelled(options.signal);
      }
    } else {
      // No-JWT hub_identify_agent keeps the explicit identity-setup exemption. A presented JWT
      // already needed a claimed active actor and must retain that authority after refresh.
      throwIfMcpRequestCancelled(options.signal);
      await runWithLatencyTracer(latencyTracer, () => hydrateRuntimeStore(
        hydrationScope,
        { ...hydrationOptions, signal: options.signal }
      ));
      throwIfMcpRequestCancelled(options.signal);
      assertMcpActorOwner(scopedInput, getRuntimeStore().snapshot().actors, effectiveAuth.claims);
    }

    const dataset = getRuntimeStore().snapshot();
    // A facet refresh can itself include a newer kernel. Check the exact snapshot handed to
    // the handler as well as the identity-only admission above (the prepared path does both).
    if (effectiveAuth.claims) {
      assertCurrentHubTokenActor(effectiveAuth.claims, effectiveAuth,
        resolveActorAccess(dataset, effectiveAuth.workspaceId, effectiveAuth.actorId), repoBinding ? "repo-binding" : "request");
    }
    const handlerContext = createToolHandlerContext(
      dataset,
      effect === "read" ? new InMemoryHubStore(dataset) : getRuntimeStore(),
      scopedInput,
      entry.rawInputSchema ? input : undefined
    );
    if (effect === "read") {
      return {
        readHandler: true as const,
        handlerContext,
        latencyTracer,
        scopedInput,
        workspaceId: effectiveAuth.workspaceId,
        actorId: effectiveAuth.actorId
      };
    }

    try {
      let result: any;
      if (proxyDomainLoad) {
        result = loadRequestedProxyTools(scopedInput);
      } else {
        result = await runWithLatencyTracer(latencyTracer, () => handler(scopedInput, handlerContext));
        if (name === "hub_session_start") {
          const { specs } = regenerateProxyTools(scopedInput);
          result = finalizeSessionStartRecommendedToolSets(result, specs);
        }
      }
      await emitMcpContextOutputTrace({
        toolName: name,
        scopedInput,
        result,
        workspaceId: effectiveAuth.workspaceId,
        actorId: effectiveAuth.actorId
      });
      if (settlementPolicy === "sync") {
        await runWithLatencyTracer(latencyTracer, () => flushRuntimeStore());
        await finishAndPersistMcpLatency(latencyTracer);
        return { result, settled: true as const, readHandler: false as const };
      }
      return { result, settled: false as const, readHandler: false as const, latencyTracer };
    } catch (error) {
      await runWithLatencyTracer(latencyTracer, () => flushRuntimeStore());
      await finishAndPersistMcpLatency(latencyTracer, "error", { phase: "handler", error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  });

  if (lockedResult.readHandler) {
    try {
      const result = await runWithLatencyTracer(
        lockedResult.latencyTracer,
        () => handler(lockedResult.scopedInput, lockedResult.handlerContext)
      );
      await runExclusiveOnStore(getRuntimeStore(), () => emitMcpContextOutputTrace({
        toolName: name,
        scopedInput: lockedResult.scopedInput,
        result,
        workspaceId: lockedResult.workspaceId,
        actorId: lockedResult.actorId
      }));
      settleDeferredRuntimeStore();
      await finishAndPersistMcpLatency(lockedResult.latencyTracer);
      return result;
    } catch (error) {
      await runExclusiveOnStore(getRuntimeStore(), () => runWithLatencyTracer(
        lockedResult.latencyTracer,
        () => flushRuntimeStore()
      ));
      await finishAndPersistMcpLatency(lockedResult.latencyTracer, "error", {
        phase: "handler",
        error: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  }

  if (!lockedResult.settled) {
    // Non-gating mutations release the exclusive lifecycle lock before starting the
    // already-landed deferred store drain without awaiting its network I/O.
    if (settleOutsideLock) settleDeferredRuntimeStore();
    await finishAndPersistMcpLatency(lockedResult.latencyTracer);
  }
  return lockedResult.result;
}

let stableToolCallHandlerInstalled = false;
let stableToolListHandlerInstalled = false;
let nativeToolCapabilityRegistered = false;

export const MCP_TOOL_LIST_PAGE_SIZE = 512;

export type PublishedToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execution: { taskSupport: "forbidden" };
  _meta: { serai: { identity: string; schemaRevision: string } };
};

const publishedToolDefinitions = new Map<string, PublishedToolDefinition>();

function installStableToolListHandler(): void {
  if (stableToolListHandlerInstalled) return;
  server.server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    const definitions = [...publishedToolDefinitions.values()];
    const revision = toolSchemaRevision("manifest:stdio", {
      tools: definitions.map((tool) => ({ name: tool.name, description: tool.description, ...tool._meta.serai }))
    });
    const page = pageToolContracts(definitions, {
      revision, limit: MCP_TOOL_LIST_PAGE_SIZE, cursor: request.params?.cursor
    });
    if (!page) {
      const message = "The tool page cursor is invalid or its manifest changed; call tools/list again without a cursor.";
      throw new McpError(ErrorCode.InvalidParams, message, buildMcpFailureEnvelope(undefined, {
        code: "TOOL_SCHEMA_STALE", message
      }));
    }
    const { values: tools, ...pagination } = page;
    return {
      // Bootstrap schemas are retained by every client. Their canonical names are
      // stable; exact-schema/load responses expose their revisions when needed.
      tools: tools.map((tool) => BOOTSTRAP_TOOLS.has(tool.name)
        ? { name: tool.name, description: tool.description, inputSchema: tool.inputSchema, execution: tool.execution }
        : tool),
      ...(pagination.nextCursor ? { nextCursor: pagination.nextCursor } : {}),
      _meta: { serai: { ...pagination, pageSize: MCP_TOOL_LIST_PAGE_SIZE } }
    };
  });
  stableToolListHandlerInstalled = true;
}

// Resolve the most actionable error for a tool that cannot execute yet. A deferred
// tool's entry is registered only when its domain module is loaded via
// hub_load_tools(domain), so before that call getEntry(name) returns undefined —
// yet the tool is real and recommendable. Consult HUB_TOOL_DOMAIN_MAP on BOTH the
// missing-entry and registered-but-unloaded paths so a known deferred tool always
// gets the "call hub_load_tools with domain X first" hint; only a name absent from
// the domain map is a genuine "not found" (F-MCP-LAZY-DEFERRED-NOTFOUND).
export function unavailableToolMessage(name: string, entryPresent: boolean): string {
  const domain = HUB_TOOL_DOMAIN_MAP[name];
  if (domain) return `Tool ${name} is not loaded; call hub_load_tools with domain "${domain}" first.`;
  return entryPresent ? `Tool ${name} is not loaded.` : `Tool ${name} not found`;
}

const HUB_CALL_TOOL_NAME = "hub_call";

function actionableHubCallInputError(
  toolName: string,
  rejectedFields: McpInputFieldError[]
) {
  return structuredMcpToolError({
    error: "invalid_tool_input",
    requestedTool: toolName,
    message: `The request does not match the ${toolName} input schema.`,
    rejectedFields,
    schemaWith: { tool: "hub_get_tool_schema", arguments: { name: toolName } }
  });
}

function isActionableHubCallInput(options: { viaHubCall?: boolean }): boolean {
  return options.viaHubCall === true;
}

function actionableHubCallUnsupportedInputError(
  toolName: string,
  input: unknown,
  entry: DeferredToolEntry
) {
  const rejectedFields = actionableHubCallValidationErrors(toolName, input, entry, STRIP_SERVER_SCOPE);
  if (rejectedFields.length === 0) return undefined;
  return actionableHubCallInputError(toolName, rejectedFields);
}

/** Register an old tool name as a dispatch-only alias of a canonical tool. */
export function registerToolAlias(
  alias: string,
  canonical: string,
  options: { inputOverride?: Record<string, unknown>; removeAfter?: string } = {}
): void {
  // The shadow guard needs the live registry: a loaded entry or a known deferred-domain name.
  registerDeprecatedToolAlias(alias, canonical, options, (name) =>
    Boolean(toolLoader.getEntry(name)) || Object.hasOwn(HUB_TOOL_DOMAIN_MAP, name));
}

// The return type is annotated because alias dispatch (and hub_call) make this
// function self-referential, which TS cannot infer through (TS7023). `any` is the
// pre-existing shape of a tool result on this boundary: every registered handler
// returns `Promise<any>`.
export async function dispatchActiveToolCall(
  name: string,
  args: unknown,
  options: { viaHubCall?: boolean; expectedSchemaRevision?: string; signal?: AbortSignal } = {}
): Promise<any> {
  // Alias resolution is the FIRST thing the dispatcher does, so every later step
  // (dynamic-entry guard, domain auto-load, input parse, hydration, effect,
  // receipts) sees only canonical names.
  const alias = deprecatedToolAliasFor(name);
  if (alias) {
    const aliasArgs = alias.inputOverride
      ? { ...(args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {}), ...alias.inputOverride }
      : args;
    return withDeprecatedAliasNotice(
      await dispatchActiveToolCall(alias.canonical, aliasArgs, options),
      name,
      alias
    );
  }
  // The stable dispatcher is also the exact-name activation path for clients
  // whose tool registry cannot refresh. Activation publishes metadata only;
  // the target still follows the same parse/auth/policy/receipt/handler path.
  // Never guess a domain or auto-enable a dynamic provider/proxy tool.
  const knownDomain = Object.hasOwn(HUB_TOOL_DOMAIN_MAP, name) ? HUB_TOOL_DOMAIN_MAP[name] : undefined;
  if (options.viaHubCall && knownDomain && toolLoader.getEntry(name)?.options.dynamic) {
    return structuredMcpToolError({
      error: "tool_registration_conflict",
      requestedTool: name,
      message: "A dynamic entry occupies a reserved built-in name. Reload the proxies domain before retrying.",
      recoveryWith: { tool: "hub_load_tools", arguments: { domain: "proxies" } }
    });
  }
  if (options.viaHubCall && knownDomain && !toolLoader.isLoaded(name)) {
    const { ensureDomainModule } = await import("./domain-modules.js");
    await ensureDomainModule(knownDomain);
    notifyToolListChangedForLoadBatch(toolLoader.loadTool(name));
  }
  const entry = toolLoader.getEntry(name);
  if (!entry || !toolLoader.isLoaded(name)) {
    if (options.viaHubCall) {
      const domain = knownDomain;
      const activeTools = toolLoader.loadedNames().sort();
      return structuredMcpToolError({
        error: "tool_not_active",
        requestedTool: name,
        activeTools: activeTools.slice(0, 20),
        ...(activeTools.length > 20 ? { activeToolCount: activeTools.length, activeToolsTruncated: true } : {}),
        ...(domain
          ? { domainHint: { domain, loadWith: "hub_load_tools" } }
          : {})
      });
    }
    throw new Error(unavailableToolMessage(name, Boolean(entry)));
  }

  if (options.expectedSchemaRevision &&
    getToolDefinitionForDiscovery(name)?._meta.serai.schemaRevision !== options.expectedSchemaRevision) {
    return structuredDiscoveryError(staleToolSchema(name, Boolean(entry.options.dynamic)));
  }

  let parsedInput: Record<string, unknown>;
  try {
    parsedInput = await parseMcpToolInput(name, entry, args);
  } catch (error) {
    // Every schema failure, direct or through hub_call (and direct hub_get_context_frame),
    // answers with the same safe field-level repair contract.
    if (error instanceof z.ZodError) {
      return actionableHubCallInputError(
        name,
        actionableHubCallValidationErrors(name, args, entry, STRIP_SERVER_SCOPE, error)
      );
    }
    throw error;
  }
  if ((isActionableHubCallInput(options) || hasStrictPublicOperationInput(name)) && HUB_CALL_UNSUPPORTED_FIELD_TOOLS.has(name)) {
    const unsupported = actionableHubCallUnsupportedInputError(name, args, entry);
    if (unsupported) return unsupported;
  }
  if (name === HUB_CALL_TOOL_NAME) {
    const targetName = parsedInput.tool;
    if (targetName === HUB_CALL_TOOL_NAME) {
      return structuredMcpToolError({
        error: "hub_call_recursion",
        requestedTool: targetName,
        message: "hub_call cannot target hub_call."
      });
    }
    return dispatchActiveToolCall(
      targetName as string,
      parsedInput.input as Record<string, unknown>,
      { viaHubCall: true, expectedSchemaRevision: parsedInput.expectedSchemaRevision as string | undefined, signal: options.signal }
    );
  }

  return executeToolEntry(name, entry, parsedInput, { signal: options.signal });
}

function installStableToolCallHandler(): void {
  if (stableToolCallHandlerInstalled) return;
  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request.params.name;
    return withMcpContextDeliveryRequest(server.server.transport, extra.requestId, async () => {
      try {
        const echo = request.params._meta?.serai;
        const parsedEcho = echo === undefined ? undefined : z.object({
          schemaRevision: z.string().regex(/^[a-f0-9]{64}$/).optional()
        }).passthrough().safeParse(echo);
        if (parsedEcho && !parsedEcho.success) return structuredDiscoveryError({
          error: "invalid_tool_input",
          requestedTool: name,
          message: "The schema revision echo must be 64 lowercase hexadecimal characters inside _meta.serai.schemaRevision.",
          rejectedFields: [{ field: "_meta.serai.schemaRevision", code: "invalid_value", message: "Expected a schema revision returned by discovery." }]
        });
        return await dispatchActiveToolCall(name, request.params.arguments, {
          expectedSchemaRevision: parsedEcho?.success ? parsedEcho.data.schemaRevision : undefined,
          signal: extra.signal
        });
      } catch (error) {
        return mcpToolError(error, name);
      }
    }, extra.signal);
  });
  stableToolCallHandlerInstalled = true;
}


function taggedToolDescription(name: string, entry: DeferredToolEntry): string {
  // P2.R5: tag every tool description with a stable [domain] prefix so agents can
  // scan/group the manifest cheaply. Tools not yet in the map fall back to "hub".
  const domain = entry.options.domain ?? HUB_TOOL_DOMAIN_MAP[name] ?? "hub";
  return entry.description.startsWith("[") ? entry.description : `[${domain}] ${entry.description}`;
}

/** Publish one tool directly into the stable process-local ListTools manifest. */
function publishToolDefinition(
  name: string,
  entry: DeferredToolEntry,
  preparedPublicSchema?: Record<string, unknown>
): PublishedToolDefinition {
  const existing = publishedToolDefinitions.get(name);
  if (existing) return existing;

  const taggedDescription = taggedToolDescription(name, entry);
  let publishedInputSchema: Record<string, unknown>;
  if (entry.rawInputSchema) {
    // Raw proxy schemas bypass projection entirely; their provider-owned shape is
    // already the public contract and remains governed by the raw validator.
    validatorForRawSchema(entry.rawInputSchema);
    publishedInputSchema = redactAgentVisibleJsonSchema(entry.rawInputSchema) as Record<string, unknown>;
  } else {
    const publicSchema = preparedPublicSchema
      ?? publishToolSchema(name, entry.inputSchema, {
        stripScope: STRIP_SERVER_SCOPE,
        stripProject: BOUND_FILESYSTEM_SERVER
      });
    const normalized = normalizeObjectSchema(publicSchema as any);
    publishedInputSchema = normalized
      ? toJsonSchemaCompat(normalized, { strictUnions: true, pipeStrategy: "input" })
      : { type: "object", properties: {} };
  }

  const definition: PublishedToolDefinition = {
    name,
    description: taggedDescription,
    inputSchema: publishedInputSchema,
    execution: { taskSupport: "forbidden" },
    _meta: { serai: toolContract(entry.options.proxyContract?.identity ?? `hub:${name}`, publishedInputSchema) }
  };
  publishedToolDefinitions.set(name, definition);
  // Full-catalog mode can publish a non-bootstrap definition before a module's
  // first server.tool() call establishes the SDK tools capability. The first
  // bootstrap materialization below installs both stable handlers for the whole map.
  if (nativeToolCapabilityRegistered) {
    installStableToolListHandler();
    installStableToolCallHandler();
  }
  return definition;
}

export function getPublishedToolDefinition(name: string): PublishedToolDefinition | undefined {
  return publishedToolDefinitions.get(name);
}

/** Read the exact public schema without advertising or activating its registered target. */
export function getToolDefinitionForDiscovery(name: string): PublishedToolDefinition | undefined {
  const published = getPublishedToolDefinition(name);
  if (published) return published;
  const entry = toolLoader.getEntry(name);
  if (!entry) return undefined;
  const inputSchema = entry.rawInputSchema
    ? redactAgentVisibleJsonSchema(entry.rawInputSchema) as Record<string, unknown>
    : buildPublishedToolJsonSchema(name, entry.inputSchema, {
        stripScope: STRIP_SERVER_SCOPE,
        stripProject: BOUND_FILESYSTEM_SERVER
      });
  return {
    name,
    description: taggedToolDescription(name, entry),
    inputSchema,
    execution: { taskSupport: "forbidden" },
    _meta: { serai: toolContract(entry.options.proxyContract?.identity ?? `hub:${name}`, inputSchema) }
  };
}

/** Notify clients once after a non-empty native domain load has been fully published. */
export function notifyToolListChangedForLoadBatch(newlyLoaded: readonly string[]): void {
  if (newlyLoaded.length > 0 && server.isConnected()) server.sendToolListChanged();
}

// P2.R1/CD-4: the actual server.tool() registration for the eager BOOTSTRAP_TOOLS.
// Deferred tools use publishToolDefinition directly, avoiding the SDK's one
// notification per post-connect server.tool() registration while keeping the
// stable tools/call dispatcher as the only execution path.
export function materializeTool(name: string, entry: DeferredToolEntry): void {
  const { description, inputSchema, rawInputSchema } = entry;
  const domain = HUB_TOOL_DOMAIN_MAP[name] ?? "hub";
  const taggedDescription = description.startsWith("[") ? description : `[${domain}] ${description}`;
  // P2.R3: project the internal inputSchema to its agent-facing shape. The handler
  // pipeline below is unchanged — it still injects scope from auth claims onto
  // scopedInput, so the strip is invisible to handler logic.
  if (rawInputSchema) {
    publishToolDefinition(name, entry);
    return;
  }
  const publicSchema = publishToolSchema(name, inputSchema, {
    stripScope: STRIP_SERVER_SCOPE,
    stripProject: BOUND_FILESYSTEM_SERVER
  });
  server.tool(name, taggedDescription, publicSchema, async (input: any, extra) => {
    return withMcpContextDeliveryRequest(server.server.transport, extra.requestId,
      () => executeToolEntry(name, entry, input, { signal: extra.signal }), extra.signal);
  });
  nativeToolCapabilityRegistered = true;
  publishToolDefinition(name, entry, publicSchema);
}

function unmaterializeTool(name: string): void {
  // Dynamic replacement is one complete batch; its caller emits one notification.
  publishedToolDefinitions.delete(name);
}


// P2.R1: every hub tool routes through the loader. BOOTSTRAP_TOOLS register eagerly;
// AX-9 can additionally publish every static tool for host-native deferral.
export const toolLoader = new HubToolLoader(
  materializeTool,
  () => undefined,
  { advertiseFullCatalog }
);
toolLoader.setPublisher(publishToolDefinition);
toolLoader.setUnregister(unmaterializeTool);


export function registerTool(
  name: string,
  description: string,
  inputSchema: Record<string, unknown>,
  handler: (input: any, context: ToolHandlerContext) => Promise<any>,
  options: {
    authBinding?: (input: any) => { workspaceId?: string; projectId?: string; actorId?: string };
    strictInput?: boolean;
    /**
     * Register this name as a one-release ALIAS of `aliasOf` instead of a tool:
     * nothing is added to the loader, so the name is absent from tools/list and
     * from the published schema, and every call is dispatched to the canonical
     * with a `_deprecated` notice. `registerToolAlias` is the terse spelling.
     */
    aliasOf?: string;
    /**
     * Hydrate this tool with ANOTHER registered tool's audited store-facet diet.
     * A renamed tool keeps its twin's canonical core diet
     * (packages/core/src/store/hydration.ts is keyed by tool NAME) instead of
     * silently falling back to the broader per-domain default.
     */
    hydrationTwin?: string;
  } = {}
) {
  const { aliasOf, hydrationTwin, ...loaderOptions } = options;
  if (aliasOf) {
    // An alias has no entry, so any other option would be silently dropped.
    if (Object.keys(loaderOptions).length > 0 || hydrationTwin) {
      throw new Error(`Tool alias ${name} cannot carry registration options; it dispatches to ${aliasOf}.`);
    }
    registerToolAlias(name, aliasOf);
    return;
  }
  if (hydrationTwin) {
    if (TOOL_HYDRATION_TWINS[name] !== hydrationTwin) {
      throw new Error(
        `Tool ${name} may not hydrate as ${hydrationTwin}; add the pair to TOOL_HYDRATION_TWINS with its audit.`
      );
    }
    toolHydrationTwins.set(name, hydrationTwin);
  }
  const entry: DeferredToolEntry = {
    description,
    inputSchema,
    handler: async (input, context) => {
      const fallbackDataset = context ? undefined : getRuntimeStore().snapshot();
      return handler(
        input,
        context ?? createToolHandlerContext(fallbackDataset!, getRuntimeStore(), input)
      );
    },
    inspectionHandler: handler,
    options: loaderOptions
  };
  toolLoader.add(name, entry);
}

export function registerRawTool(
  name: string,
  description: string,
  rawInputSchema: Record<string, unknown>,
  handler: (input: any, context: ToolHandlerContext) => Promise<any>,
  options: DeferredToolEntry["options"] = {}
) {
  toolLoader.add(name, {
    description,
    inputSchema: {},
    rawInputSchema,
    handler: async (input, context) => {
      const fallbackDataset = context ? undefined : getRuntimeStore().snapshot();
      return handler(
        input,
        context ?? createToolHandlerContext(fallbackDataset!, getRuntimeStore(), input, input)
      );
    },
    inspectionHandler: handler,
    options
  });
}

function proxyScopeFromInput(input: Record<string, unknown>) {
  if (typeof input.workspaceId !== "string" || typeof input.actorId !== "string") {
    throw new Error("Authenticated workspaceId and actorId are required to generate proxy tools.");
  }
  return {
    workspaceId: input.workspaceId,
    projectId: typeof input.projectId === "string" ? input.projectId : undefined,
    actorId: input.actorId,
    surface: (typeof input.surface === "string" ? input.surface : "mcp") as AgentSurface
  };
}

function proxySpecsForInput(input: Record<string, unknown>): ProxyToolSpec[] {
  return generateProxyToolSpecs(getRuntimeStore().snapshot(), proxyScopeFromInput(input), {
    // Deferred built-ins own their names before their domain module is imported,
    // and a one-release alias owns its old name too (it is dispatched ahead of
    // every entry lookup, so a generated proxy could never be reached under it).
    reservedNames: [...new Set([
      ...Object.keys(HUB_TOOL_DOMAIN_MAP),
      ...toolLoader.staticNames(),
      ...deprecatedToolAliasNames()
    ])]
  });
}

function loadRequestedProxyTools(input: Record<string, unknown>) {
  const specs = proxySpecsForInput(input);
  const scope = proxyScopeFromInput(input);
  const snapshot = getRuntimeStore().snapshot();
  const visibleByName = visibleCatalogToolsByName(listResolvedToolsForContext(snapshot, scope));
  const requestedNames = (input.toolNames ?? []) as string[];
  const mismatch = requestedToolDomainMismatch(PROXY_TOOL_DOMAIN, requestedNames, specs.map((spec) => spec.name));
  if (mismatch) return jsonResponse(mismatch);
  const selectedSpecs = specs.filter((spec) => !requestedNames.length || requestedNames.includes(spec.name));
  const detail = input.detail === "full" ? "full" : "compact";
  const revision = toolSchemaRevision("domain:proxies", {
    tools: selectedSpecs.map((spec) => ({
      name: spec.name,
      contract: proxyContractState(spec, scope, snapshot, visibleByName.get(spec.catalogToolName))
    }))
  });
  const page = pageToolContracts(selectedSpecs, {
    limit: typeof input.limit === "number" ? input.limit : 20,
    cursor: typeof input.cursor === "string" ? input.cursor : undefined,
    revision
  });
  if (!page) return structuredDiscoveryError({
    ...staleToolSchema("hub_load_tools", true),
    message: "The tool page cursor is invalid or its catalog changed. Reload the first page without a cursor."
  });
  const { changed } = regenerateProxyTools(input, specs);
  const { values: pageSpecs, ...pagination } = page;
  return jsonResponse({
    domain: PROXY_TOOL_DOMAIN,
    detail,
    ...pagination,
    ...boundedToolChanges(changed.filter((name) => toolLoader.isLoaded(name)), changed.filter((name) => !toolLoader.isLoaded(name))),
    tools: pageSpecs.map((spec) => {
      const published = getPublishedToolDefinition(spec.name)!;
      const contract = published._meta.serai;
      return {
        name: spec.name,
        ...contract,
        description: published.description,
        catalogToolName: spec.catalogToolName,
        exposure: { transport: "stdio", advertised: true, callableVia: "hub_call", permissionCheck: "not_evaluated" },
        invokeWith: { tool: "hub_call", arguments: { tool: spec.name, input: {}, expectedSchemaRevision: contract.schemaRevision } },
        inputFields: Object.keys(published.inputSchema.properties as Record<string, unknown> ?? {}),
        ...(detail === "full" ? { inputSchema: published.inputSchema } : {})
      };
    })
  }, undefined, { ownedJsonSchemas: detail === "full" ? pageSpecs.map((spec) => getPublishedToolDefinition(spec.name)!.inputSchema) : [] });
}

function proxyContractState(
  spec: ProxyToolSpec,
  scope: ReturnType<typeof proxyScopeFromInput>,
  dataset: HubDataset,
  currentTool?: HubDataset["tools"][number]
) {
  const tool = currentTool ?? resolveToolForScope(dataset, scope.workspaceId, scope.projectId, spec.catalogToolName);
  const identity = `catalog:${tool?.id ?? spec.catalogToolName}`;
  return {
    identity,
    catalogToolName: spec.catalogToolName,
    revision: toolSchemaRevision(identity, {
      scope,
      name: spec.name,
      description: spec.description,
      inputSchema: spec.rawInputSchema,
      provider: tool?.provider,
      executorBackend: tool?.executorBackend,
      connectionRef: tool?.connectionId,
      integrationConnectionId: tool?.integrationConnectionId,
      providerToolName: tool?.providerToolSlug
    })
  };
}

/**
 * Visible catalog rows keyed by name. A project row and a global row may share a name; the
 * router resolves a name to the FIRST in-scope row; callers must select it before visibility filtering.
 * A last-wins map bound proxies to a row the router never calls and reported them stale.
 */
export function visibleCatalogToolsByName(
  tools: readonly HubDataset["tools"][number][]
): Map<string, HubDataset["tools"][number]> {
  const byName = new Map<string, HubDataset["tools"][number]>();
  for (const tool of tools) if (!byName.has(tool.name)) byName.set(tool.name, tool);
  return byName;
}

/** Current visible identity and contract for a generated entry; visibility never grants policy permission. */
export function currentProxyToolContract(
  name: string,
  contract: NonNullable<DeferredToolEntry["options"]["proxyContract"]>,
  scope: ReturnType<typeof proxyScopeFromInput>,
  dataset: HubDataset,
  visibleByName?: ReadonlyMap<string, HubDataset["tools"][number]>
) {
  const current = (visibleByName ?? visibleCatalogToolsByName(listResolvedToolsForContext(dataset, scope)))
    .get(contract.catalogToolName);
  if (!current) return undefined;
  const spec = {
    name,
    catalogToolName: current.name,
    description: proxyToolDescription(current),
    rawInputSchema: current.inputSchema
  };
  return {
    tool: current,
    current: contract.revision === proxyContractState(spec, scope, dataset, current).revision
  };
}

function regenerateProxyTools(
  input: Record<string, unknown>,
  specs: ProxyToolSpec[] = proxySpecsForInput(input)
): { specs: ProxyToolSpec[]; changed: string[] } {
  const scope = proxyScopeFromInput(input);
  const snapshot = getRuntimeStore().snapshot();
  const visibleByName = visibleCatalogToolsByName(listResolvedToolsForContext(snapshot, scope));
  const capturedContracts = new Map(specs.map((spec) => [spec.name, proxyContractState(spec, scope, snapshot, visibleByName.get(spec.catalogToolName))]));
  // Catalog schemas can be mutable snapshot objects. Capture them before registration so
  // changing a row never silently changes an already-published validator or revision.
  // Preserve unchanged schema objects and their compiled validators across refreshes.
  const captured = specs.map((spec) => {
    const existing = toolLoader.getEntry(spec.name);
    return existing?.rawInputSchema && existing.options.proxyContract?.revision === capturedContracts.get(spec.name)!.revision
      ? { ...spec, rawInputSchema: existing.rawInputSchema }
      : structuredClone(spec);
  });
  // Compile every changed schema before withdrawing any old definition. An unsupported
  // provider schema cannot leave a half-published domain behind.
  try {
    for (const spec of captured) validatorForRawSchema(spec.rawInputSchema);
  } catch {
    throw Object.assign(new Error("A generated proxy input schema cannot be validated."), {
      code: "UNSUPPORTED_TOOL_INPUT_SCHEMA"
    });
  }
  const changed = toolLoader.replaceDynamicDomain(PROXY_TOOL_DOMAIN, captured.map((spec) => [
    spec.name,
    {
      description: spec.description,
      inputSchema: {},
      rawInputSchema: spec.rawInputSchema,
      options: {
        domain: PROXY_TOOL_DOMAIN,
        dynamic: true,
        proxySurface: scope.surface,
        proxyContract: capturedContracts.get(spec.name)!,
        // Raw proxy schemas intentionally expose only provider arguments. Carry the
        // already-authenticated generation scope through the normal authBinding seam
        // so direct and hub_call dispatch do not need tenant fields in rawArgs.
        authBinding: () => ({
          workspaceId: scope.workspaceId,
          ...(scope.projectId ? { projectId: scope.projectId } : {}),
          actorId: scope.actorId,
          surface: scope.surface
        })
      },
      handler: async (scopedInput: Record<string, unknown>, context?: ToolHandlerContext) => {
        const handlerContext = context ?? createToolHandlerContext(
          getRuntimeStore().snapshot(),
          getRuntimeStore(),
          scopedInput
        );
        const callScope = proxyScopeFromInput({ ...scopedInput, surface: scope.surface });
        const current = currentProxyToolContract(spec.name, capturedContracts.get(spec.name)!, callScope, handlerContext.dataset);
        if (!current) return structuredDiscoveryError({
          error: "tool_not_active",
          requestedTool: spec.name,
          message: "This proxy is no longer available in the current scope. Reload the proxies domain.",
          recovery: 'Call hub_load_tools with domain "proxies" to reload the current proxy catalog.',
          recoveryWith: { tool: "hub_load_tools", arguments: { domain: PROXY_TOOL_DOMAIN } }
        });
        if (!current.current) {
          return structuredDiscoveryError(staleToolSchema(spec.name, true));
        }
        return invokeProxyTool(spec, callScope, handlerContext.rawInput ?? {}, async (invocation) => invokeToolThroughHub({
          store: handlerContext.store,
          ...invocation,
          ...transportInvocationDependencies(requireTransportCapabilities(handlerContext))
        }));
      }
    }
  ]));
  notifyToolListChangedForLoadBatch(changed);
  return { specs: captured, changed };
}

/**
 * Finalize the `hub_session_start` wire payload.
 *
 * L4b: this is the LAST place the payload changes, so it is the only honest place to enforce
 * `maxFrameTokens` on `recommendedToolSets`. Appending the generated `proxies` entry here used
 * to re-inflate a list the handler had already budgeted, putting un-accounted tokens back on the
 * wire and leaving the `trimmedRecommendedToolSets` counts describing a list nobody received.
 * The proxy append and the budget now share one parse/serialize pass, in that order, and the
 * budget runs even when there are no proxy specs to append.
 */
function finalizeSessionStartRecommendedToolSets(result: any, specs: ProxyToolSpec[]): any {
  if (!Array.isArray(result?.content)) return result;
  const content = result.content.map((item: any, index: number) => {
    if (index !== 0 || item?.type !== "text" || typeof item.text !== "string") return item;
    try {
      const parsed = JSON.parse(item.text) as Record<string, any>;
      const payload = specs.length ? { ...parsed } : parsed;
      if (specs.length) {
        const current = Array.isArray(payload.recommendedToolSets) ? payload.recommendedToolSets : [];
        payload.recommendedToolSets = [
          ...current.filter((set: any) => set?.domain !== PROXY_TOOL_DOMAIN),
          { domain: PROXY_TOOL_DOMAIN, toolNames: specs.map((spec) => spec.name).sort() }
        ].sort((a: any, b: any) => String(a.domain).localeCompare(String(b.domain)));
      }
      const budgeted = applyRecommendedToolSetsWireBudget(payload);
      if (budgeted === parsed) return item;
      return { ...item, text: JSON.stringify(budgeted) };
    } catch {
      return item;
    }
  });
  return copyContextDeliverySource(result, { ...result, content });
}


export async function invokeGovernedMcpTool(input: {
  workspaceId: string;
  projectId?: string;
  actorId: string;
  approvalId?: string;
  sessionId?: string;
  runId?: string;
  idempotencyKey?: string;
}, toolName: string, toolInput: Record<string, unknown>) {
  const targetTool = resolveToolForScope(
    getRuntimeStore().snapshot(),
    input.workspaceId,
    input.projectId,
    toolName
  );
  const normalizedToolInput = normalizeGovernedMcpToolInput(targetTool?.inputSchema, toolInput);
  const result = await invokeToolThroughHub({
    store: getRuntimeStore(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: "mcp",
    sessionId: input.sessionId,
    runId: input.runId,
    toolName,
    toolInput: normalizedToolInput,
    approvalId: input.approvalId,
    idempotencyKey: input.idempotencyKey,
    ...transportInvocationDependencies(resolveStdioTransportCapabilities(), {
      allowAdapterOwnedCredential: targetTool?.provider === "composio"
    })
  }, { mem0Adapter: createMem0ProviderAdapter() });
  if (result.decision === "executed" && result.output && typeof result.output === "object" && !Array.isArray(result.output)) {
    return jsonResponse({
      ...(result.output as Record<string, unknown>),
      decision: result.decision,
      reason: result.reason,
      inputHash: result.inputHash,
      receipt: result.receipt,
      enrichment: result.enrichment,
      inspection: result.inspection
    }, {
      receipt: result.receipt,
      approvalReceipt: result.approvalReceipt
    }, {
      ...(toolName === "hub.claim_workflow_task" && targetTool?.provider === "native"
        ? { issuedCapability: "workflow-task-claim" as const }
        : {})
    });
  }
  return jsonResponse(withMcpMemoryEvidenceHint(result), {
    receipt: result.receipt,
    approvalReceipt: result.approvalReceipt
  });
}


export function resolveHarnessReportAuthBinding(input: { report?: unknown }): { workspaceId?: string; projectId?: string; actorId?: string } {
  const parsed = parseHarnessRunReport(input.report);
  if (!parsed.ok || !parsed.report) {
    throw new Error(`Invalid harness run report: ${parsed.errors.join("; ")}`);
  }
  return {
    workspaceId: parsed.report.workspaceId,
    projectId: parsed.report.projectId,
    actorId: parsed.report.actorId
  };
}


export function actorOwnerIdForMutation(input: { workspaceId: string; actorId: string }): string {
  const access = resolveActorAccess(getRuntimeStore().snapshot(), input.workspaceId, input.actorId);
  if (!access.userId) throw new Error(`Actor ${input.actorId} does not resolve to an owning user.`);
  return access.userId;
}


// assertMcpActorOwner + authenticateMcpRequest live in ./auth.js (dogfood-recon R4): the
// derive-from-claims + actor-ownership logic is extracted into a side-effect-free module so
// it is runtime-unit-testable without booting this top-level-await stdio script.
export function assertOptionalScopeMatch(
  field: "workspaceId" | "projectId" | "actorId",
  provided: string | undefined,
  expected: string
): void {
  if (provided && provided !== expected) {
    throw new Error(`Harness run report ${field} does not match authenticated scope.`);
  }
}


export function assertKnownHarnessReportScope(report: { workspaceId: string; projectId: string; actorId: string }): void {
  const snapshot = getRuntimeStore().snapshot();
  const project = snapshot.projects.find((item) => item.workspaceId === report.workspaceId && item.id === report.projectId);
  if (!project) {
    throw new Error("Harness run report projectId does not belong to the authenticated workspace.");
  }
  const actor = snapshot.actors.find((item) => item.workspaceId === report.workspaceId && item.id === report.actorId);
  if (!actor) {
    throw new Error("Harness run report actorId does not exist in the authenticated workspace.");
  }
}


export function persistSkillForgeEvaluation(result: ReturnType<typeof evaluateSkillForge>): ReturnType<typeof evaluateSkillForge> {
  return persistSkillForgeEvaluationOnHostStore(getRuntimeStore(), result);
}


export function assertCanIssueHubToken(issuerKey?: string): void {
  const configuredIssuerKey = process.env.SERAI_HUB_TOKEN_ISSUER_SECRET;
  const issuerKeyRequired = hubTokenAuthIsRequired() || process.env.SERAI_REQUIRE_HUB_TOKEN_ISSUER === "1";
  if (!issuerKeyRequired) return;
  if (!configuredIssuerKey || issuerKey !== configuredIssuerKey) {
    throw new Error("hub_create_hub_token requires a valid issuerKey when hub-token auth is required.");
  }
}


export const shareableKindSchema = z.enum([
  "memory",
  "skill",
  "receipt",
  "tool",
  "context-source",
  "document",
  "fact",
  "integration",
  "mcp-connection"
]);

export const audienceSchema = z.enum(["seat-private", "seat-crew", "project-shared", "workspace-shared"]);

export const sharePermissionSchema = z.enum(["read", "use", "write", "raw-io"]);

export const crewRoleSchema = z.enum(["owner", "admin", "editor", "operator", "viewer"]);


export const warRoomEventTypeSchema = z.enum([
  "agent_presence_changed",
  "workflow_state_changed",
  "tool_call_started",
  "tool_call_finished",
  "approval_requested",
  "approval_decided",
  "handoff_offered",
  "receipt_committed"
]);

export const workflowLiveKindSchema = z.enum(["session", "tool_call", "approval", "handoff", "checkpoint", "subagent"]);

export const workflowLiveStatusSchema = z.enum([
  "open",
  "running",
  "waiting_approval",
  "blocked",
  "succeeded",
  "failed",
  "cancelled",
  "stale",
  "archived"
]);
