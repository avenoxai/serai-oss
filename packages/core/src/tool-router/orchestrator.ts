import { randomUUID } from "node:crypto";
import { snapshotInputBoundToolInput } from "../approvals.js";
import { resolveActorAccess } from "../access.js";
import { persistContextArtifacts, planToolRoute, resolveToolAccessForActor } from "../context.js";
import { normalizeEntityRefs } from "../facts.js";
import { buildToolInvocationEnrichment, enrichmentMetadata } from "../enrichment.js";
import { parseToolEnrichmentRequest } from "../enrichment-request-validation.js";
import { resolveMcpPassthroughToolOnStore } from "../extensions/mcp-tool-sync.js";
import { isHostOnlyConnectorTool, isHostOnlyReadConnectorTool } from "../tool-inspectors.js";
import type { evaluateToolPolicy } from "../policy-cedar.js";
import { sha256, stableJson } from "../receipt.js";
import {
  buildEphemeralHostCommandToolV0,
  hostCommandSafeEnvelopeV0,
  HostCommandValidationError,
  type HostCommandRequestV0,
  type HostCommandResolveResultV0,
  type HostCommandRuntimeAdapterV0,
  type HostCommandScopeV0
} from "../host-commands.js";
import { currentLatencyTracer } from "../latency/index.js";
import { activeYoloForInvocation } from "../modes.js";
import {
  assertGovernedInvocationPhaseOneFacetAccess,
  GOVERNED_INVOCATION_PHASE_ONE_FACET_ACCESSES,
  hydrateGovernedInvocationPhaseTwo
} from "../store/hydration.js";
import { issueHostCommandExecutionTicket, issueHostExecutionTicket } from "../transport-tickets.js";
import { createUnavailableInspectionTrace, inspectToolInvocation, inspectionMetadata, inspectionPolicyContext, type ToolInspectionOptions } from "../tool-inspectors.js";
import type {
  AgentSurface,
  ExecutorBackendStatusMap,
  ToolCallReceipt,
  ToolCatalogEntry,
  ToolEnrichmentRequest,
  ToolInvocationEnrichment
} from "../types.js";
import {
  deriveExecutorBackendStatuses,
  hasMcpConnectionRoute,
  isManagedSandboxBackend,
  notImplementedBackends,
  resolveExecutorBackend,
  toolExecutorBackends
} from "./backends.js";
import { releaseApprovalReservation } from "./approval-reservation.js";
import { handleApprovalGate } from "./approval-flow.js";
import { evaluateGovernedToolPolicy } from "./governed-policy.js";
import { persistAutoCheckpoint, requiresDestructiveCheckpoint } from "./checkpoint.js";
import { buildEnrichment } from "./enrichment-build.js";
import { resolveDeferredPassthroughIdentity } from "./deferred-passthrough.js";
import { executeToolStage } from "./execution.js";
import { classifyHostCommandResult, hostCommandSucceeded } from "./host-command-result.js";
import { ToolInvocationOutboxLedger, type DatasetHost } from "./outbox.js";
import { executePrewarmCalls } from "./prewarm-execution.js";
import {
  projectToolCallToWarRoom,
  recordInspectionRunEvent,
  recordInvocationResultRunEvents,
  recordInvocationRunEvent
} from "./run-events-projection.js";
import {
  acquireResourceVersionFinalizationLock,
  appendFinalizedResourceVersion,
  isNativeResourceVersionInvocation,
  outputWithFinalizedResourceVersion
} from "./resource-version-finalization.js";
import {
  blockedInvocationResult,
  findPostSideEffectRecoveryReceipt,
  finalizeRecoveredInvocation,
  getInvocationStatus,
  IdempotencyConflictError,
  isHostCommandReplayV0,
  loadResumableInvocation,
  persistOutboxRecord,
  persistPostSideEffectRecovery,
  persistPreSideEffectAttempt,
  receiptForInvocation,
  stringMetadataValue,
  targetToolReceiptMetadata
} from "./recovery.js";
import {
  isRecordMemoryTool,
  memoryUncertainOutcomeResult,
  rejectMemoryInvocationPayload,
  replayObservedMemorySaga,
  validateMemoryInvocationPayload
} from "./record-memory.js";
import { applySessionBudgetSpend, checkSessionBudget } from "./session-budget.js";
import { ReceiptDurabilityUnconfirmedError, replayIdempotentFinalReceiptWithDurableFallback } from "./idempotency.js";
import { validateInvocationInput } from "./invocation-input-validation.js";
import { assertToolInputDepth } from "./input-validation.js";
import { isTransientInfrastructureError } from "../store/transient-retry.js";
import { nativeToolPrecondition } from "./native-preconditions.js";
import { resolveMcpProviderToolLocally, withMcpConnectionListHint } from "./mcp-passthrough-resolution.js";
import type {
  EnrichedToolInvocationResult,
  InvocationResumeResult,
  ToolInvocationDecision,
  ToolInvocationInput,
  ToolInvocationPassthroughInput,
  ToolInvocationHostCommandInput,
  ToolInvocationRequestInput,
  ToolInvocationResumeInput,
  ToolInvocationResult,
  ToolInvocationRuntimeOptions
} from "./types.js";

export { getInvocationStatus };

const sessionBudgetLocks = new Map<string, Promise<void>>();

function recordAdvisoryAudit(activeYolo: boolean, diagnostics: string[], stage: string, write: () => void): void {
  try {
    write();
  } catch (error) {
    if (!activeYolo) throw error;
    diagnostics.push(stage);
  }
}

/**
 * The error a caller reads when the audit record could not be written before a side effect. The
 * message is fixed: the store's own text stays off it and travels as the cause, for a server log.
 * Whether the failure is worth retrying is decided here, from that cause, and carried as an
 * enumerable `transient` flag, so a surface that copies only an error's own data still classifies
 * it the way it did when the store's text was part of the message.
 */
function preExecutionPersistenceFailure(message: string, cause: unknown): Error {
  return Object.assign(new Error(message, { cause }), { transient: isTransientInfrastructureError(cause) });
}
const HOST_COMMAND_MANDATORY_APPROVAL_REASON = "host_command_v0_mandatory_approval";

interface NormalizedHostCommandContext {
  normalized: HostCommandResolveResultV0;
  runtime: ToolInvocationRuntimeOptions;
}

function hostCommandScope(input: Pick<ToolInvocationInput, "workspaceId" | "projectId" | "actorId" | "surface" | "sessionId" | "runId">): HostCommandScopeV0 {
  return {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    runId: input.runId
  };
}

function workspaceAllowsHostCommands(input: Pick<ToolInvocationInput, "store" | "workspaceId">): boolean {
  return input.store.snapshot().workspaces.find((workspace) => workspace.id === input.workspaceId)?.settings?.allowHostExecution === true;
}

function requireHostCommandRuntime(
  input: Pick<ToolInvocationInput, "store" | "workspaceId">,
  runtime: ToolInvocationRuntimeOptions
): HostCommandRuntimeAdapterV0 {
  if (process.env.SERAI_HOST_COMMAND_ENABLED !== "1") {
    throw new Error("host_command_runtime_unavailable: governed host commands are disabled by process policy.");
  }
  if (!workspaceAllowsHostCommands(input)) {
    throw new Error("host_command_runtime_unavailable: this workspace does not allow host execution.");
  }
  if (!runtime.hostCommandAdapter) {
    throw new Error("host_command_runtime_unavailable: no host command runtime adapter is present.");
  }
  return runtime.hostCommandAdapter;
}

function assertCanonicalHostCommand(normalized: HostCommandResolveResultV0): void {
  if (
    normalized.descriptorHash !== sha256(normalized.descriptor) ||
    normalized.canonicalJson !== stableJson(normalized.descriptor) ||
    normalized.descriptor.argvHash !== sha256(normalized.descriptor.argv)
  ) {
    throw new Error("execution_scope_drift: host command adapter returned an inconsistent canonical descriptor.");
  }
}

async function normalizeHostCommandSafely(
  adapter: HostCommandRuntimeAdapterV0,
  request: HostCommandRequestV0,
  scope: HostCommandScopeV0
): Promise<HostCommandResolveResultV0> {
  try {
    const normalized = await adapter.normalize(request, scope);
    assertCanonicalHostCommand(normalized);
    return normalized;
  } catch (error) {
    if (error instanceof HostCommandValidationError) {
      throw new Error(`${error.code}: ${error.message}`);
    }
    throw new Error("host_command_normalization_failed: the host command could not be normalized safely.");
  }
}

function hostCommandPolicyContext(normalized: HostCommandResolveResultV0): Record<string, boolean | number | string> {
  const safe = hostCommandSafeEnvelopeV0(normalized.descriptor, normalized.descriptorHash);
  return {
    hostCommand: true,
    hostCommandResolverId: safe.resolverId,
    hostCommandBasename: safe.commandBasename,
    hostCommandHostIdHash: safe.hostIdHash,
    hostCommandDescriptorHash: safe.descriptorHash,
    hostCommandArgvHash: safe.argvHash,
    hostCommandArgCount: safe.argCount,
    hostCommandCredentialCount: safe.credentialCount,
    hostCommandCredentialKinds: safe.credentialKinds.join(","),
    hostCommandCredentialRefHashes: normalized.descriptor.credentials.map((credential) => credential.sourceRefHash).join(","),
    hostCommandBoundFileHashes: safe.boundFileHashes.join(","),
    hostCommandExecutableHash: normalized.descriptor.executableSha256,
    hostCommandTimeoutMs: safe.timeoutMs,
    hostCommandOutputLimitBytes: safe.outputLimitBytes,
    ...(safe.targetIdentity ? {
      hostCommandArtifactRootHash: safe.targetIdentity.rootHash,
      hostCommandArtifactRelativePath: safe.targetIdentity.relativePath,
      hostCommandArtifactTargetHash: safe.targetIdentity.targetHash
    } : {}),
    ...normalized.descriptor.inspection
  };
}

function invocationContainment(
  tool: ToolCatalogEntry,
  override?: ToolCatalogEntry["executorBackend"]
): { code: "manual_connector_reference_only" | "executor_backend_not_implemented"; backend: NonNullable<ToolCatalogEntry["executorBackend"]>; reason: string } | undefined {
  const backend = resolveExecutorBackend(tool, override);
  // "manual" alone does not decide executability — the route does. A manual entry bound to
  // a connection executes through that connection; a governed host-command ephemeral tool
  // (ADR governed-host-command-v0 §2: built per-invocation, no catalog row) executes through
  // its resolver gate and must reach the mandatory approval floor. Only ROUTELESS manual
  // entries are reference-only.
  const manualWithRoute = hasMcpConnectionRoute(tool) || tool.executorBackend === "host-command";
  if (tool.provider === "manual" && !manualWithRoute) {
    return {
      code: "manual_connector_reference_only",
      backend,
      reason:
        `Tool '${tool.name}' is a manual/reference-only catalog entry and cannot be invoked. ` +
        "Connect an MCP or Composio provider, or use a native tool with a wired handler."
    };
  }
  // A per-invocation override must not make a historical unwired catalog row executable, and a
  // live row must not select one of the declared-only backends as an override.
  const unwiredBackend = tool.executorBackend && notImplementedBackends.includes(tool.executorBackend)
    ? tool.executorBackend
    : notImplementedBackends.includes(backend)
      ? backend
      : undefined;
  if (!unwiredBackend) return undefined;
  return {
    code: "executor_backend_not_implemented",
    backend: unwiredBackend,
    reason:
      `Executor backend '${unwiredBackend}' for tool '${tool.name}' is declared for historical compatibility ` +
      "but is not executable. Bind the tool to direct, local-mcp, or composio before invoking it."
  };
}

function sessionBudgetLockKey(input: ToolInvocationInput): string {
  return [
    input.workspaceId,
    input.projectId ?? "",
    input.runId ?? ""
  ].join("|");
}

async function acquireSessionBudgetLock(input: ToolInvocationInput): Promise<() => void> {
  const key = sessionBudgetLockKey(input);
  const previous = sessionBudgetLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = previous.then(() => new Promise<void>((resolve) => {
    release = resolve;
  }));
  sessionBudgetLocks.set(key, next);
  await previous;
  return () => {
    release();
    if (sessionBudgetLocks.get(key) === next) sessionBudgetLocks.delete(key);
  };
}

function isAmbiguousExecutionOutcome(outcome: Awaited<ReturnType<typeof executeToolStage>>["outcome"]): boolean {
  return outcome === "adapter_failed" || outcome === "timed_out";
}

export async function resumeInvocation(
  input: ToolInvocationResumeInput,
  runtime: ToolInvocationRuntimeOptions = {}
): Promise<InvocationResumeResult> {
  const status = getInvocationStatus({
    store: input.store,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    handle: input.resumeHandle,
    now: input.now
  });
  if (status.status !== "resume_resumable") return status;
  const loaded = loadResumableInvocation({
    store: input.store,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    handle: input.resumeHandle
  });
  if (!loaded) {
    return {
      status: "resume_unknown",
      resumeHandle: input.resumeHandle,
      reason: "The resumable invocation disappeared before execution."
    };
  }
  const persisted = loaded.invocation;
  if (persisted.surface !== input.surface) {
    return {
      status: "resume_unknown",
      resumeHandle: input.resumeHandle,
      reason: "The resumable invocation does not match the caller surface."
    };
  }
  const persistedEnrichment = parseToolEnrichmentRequest(persisted.enrichment);
  const authoredInvocation = {
    store: input.store,
    workspaceId: persisted.workspaceId,
    projectId: persisted.projectId,
    actorId: persisted.actorId,
    surface: persisted.surface,
    sessionId: persisted.sessionId,
    runId: persisted.runId,
    toolInput: persisted.toolInput,
    approvalId: loaded.approval.id,
    idempotencyKey: persisted.idempotencyKey,
    executorBackend: persisted.executorBackend,
    enrichment: persistedEnrichment,
    inspection: persisted.inspection,
    usage: persisted.usage,
    entityRefs: persisted.entityRefs,
    useOutboxLedger: persisted.useOutboxLedger,
    hostTransport: persisted.hostTransport,
    hostTransportTtlMs: persisted.hostTransportTtlMs,
    resolveCredential: input.resolveCredential,
    composioAdapter: input.composioAdapter,
    policyEngine: input.policyEngine,
    enrichmentProviders: input.enrichmentProviders
  };
  let result: EnrichedToolInvocationResult;
  if (persisted.toolName.startsWith("host.command.")) {
    if (!isHostCommandReplayV0(persisted.toolInput)) {
      throw new Error("invalid_host_command: sealed host command replay is unavailable.");
    }
    const adapter = requireHostCommandRuntime(authoredInvocation, runtime);
    const normalized = await normalizeHostCommandSafely(adapter, persisted.toolInput.request, hostCommandScope(authoredInvocation));
    if (
      normalized.descriptorHash !== persisted.inputHash ||
      normalized.descriptorHash !== persisted.toolInput.descriptorHash ||
      normalized.canonicalJson !== stableJson(persisted.toolInput.descriptor)
    ) {
      throw new Error("execution_scope_drift: host command descriptor changed during approval replay.");
    }
    result = await invokeNormalizedToolThroughHub(
      { ...authoredInvocation, toolName: persisted.toolName },
      { normalized, runtime }
    );
  } else if (persisted.providerToolName) {
    result = await invokeToolThroughHub({
      ...authoredInvocation,
      ...(persisted.connectionRef ? { connectionRef: persisted.connectionRef } : {}),
      providerToolName: persisted.providerToolName
    }, runtime) as EnrichedToolInvocationResult;
  } else {
    result = await invokeNormalizedToolThroughHub(
      { ...authoredInvocation, toolName: persisted.toolName },
      undefined,
      runtime
    );
  }
  return {
    ...result,
    status: "resumed",
    // A provisional provider approval can resolve to a materially different identity and mint a
    // fresh approval. Preserve that new handle instead of pointing the caller back at the already
    // approved provisional request.
    resumeHandle: result.resumeHandle ?? input.resumeHandle
  };
}

export function invokeToolThroughHub(input: ToolInvocationResumeInput, runtime?: ToolInvocationRuntimeOptions): Promise<InvocationResumeResult>;
export function invokeToolThroughHub(input: ToolInvocationInput, runtime?: ToolInvocationRuntimeOptions): Promise<EnrichedToolInvocationResult>;
export function invokeToolThroughHub(input: ToolInvocationPassthroughInput, runtime?: ToolInvocationRuntimeOptions): Promise<EnrichedToolInvocationResult>;
export function invokeToolThroughHub(input: ToolInvocationHostCommandInput, runtime: ToolInvocationRuntimeOptions): Promise<EnrichedToolInvocationResult>;
export async function invokeToolThroughHub(
  input: ToolInvocationRequestInput | ToolInvocationResumeInput,
  runtime: ToolInvocationRuntimeOptions = {}
): Promise<EnrichedToolInvocationResult | InvocationResumeResult> {
  if ("resumeHandle" in input) {
    if (
      "toolName" in input || "toolInput" in input || "approvalId" in input || "idempotencyKey" in input ||
      "connectionRef" in input || "providerToolName" in input || "hostTransport" in input || "hostTransportTtlMs" in input ||
      "hostCommand" in input || "enrichment" in input
    ) {
      throw new Error("resumeHandle cannot be combined with toolName, connectionRef, providerToolName, toolInput, approvalId, idempotencyKey, hostTransport, or enrichment.");
    }
    if (!input.resumeHandle?.trim()) throw new Error("resumeHandle must be a non-empty string.");
    return await resumeInvocation(input, runtime);
  }
  // Bound the nesting before anything canonicalizes or hashes the caller's payload: both recurse
  // per level, so the limit has to hold at this entry, ahead of the catalog schema check.
  if ("toolInput" in input) assertToolInputDepth(input.toolInput, "toolInput");
  if ("hostCommand" in input) assertToolInputDepth(input.hostCommand, "hostCommand");
  input = {
    ...input,
    enrichment: parseToolEnrichmentRequest(input.enrichment)
  } as ToolInvocationRequestInput;
  const hasToolName = "toolName" in input && input.toolName !== undefined;
  const hasConnectionRef = "connectionRef" in input && input.connectionRef !== undefined;
  const hasProviderToolName = "providerToolName" in input && input.providerToolName !== undefined;
  const hasHostCommand = "hostCommand" in input && input.hostCommand !== undefined;
  if (hasHostCommand && (hasToolName || hasConnectionRef || hasProviderToolName)) {
    throw new Error("hostCommand cannot be combined with catalog or MCP passthrough identity.");
  }
  if (hasToolName && (hasConnectionRef || hasProviderToolName)) {
    throw new Error("toolName cannot be combined with connectionRef or providerToolName.");
  }
  if (hasConnectionRef && !hasProviderToolName) {
    throw new Error("MCP passthrough requires both connectionRef and providerToolName.");
  }
  if (hasHostCommand) {
    const hostInput = input as ToolInvocationHostCommandInput;
    const adapter = requireHostCommandRuntime(hostInput, runtime);
    const normalized = await normalizeHostCommandSafely(adapter, hostInput.hostCommand, hostCommandScope(hostInput));
    const tool = buildEphemeralHostCommandToolV0({
      workspaceId: hostInput.workspaceId,
      projectId: hostInput.projectId,
      descriptor: normalized.descriptor
    });
    const { hostCommand, ...invocation } = hostInput;
    return await invokeNormalizedToolThroughHub({
      ...invocation,
      toolName: tool.name,
      toolInput: {
        kind: "host-command-replay-v0",
        version: 0,
        request: hostCommand,
        descriptor: normalized.descriptor,
        descriptorHash: normalized.descriptorHash
      }
    }, { normalized, runtime });
  }
  if (hasToolName) {
    if (!input.toolName?.trim()) throw new Error("toolName must be a non-empty string.");
    return await invokeNormalizedToolThroughHub(input as ToolInvocationInput, undefined, runtime);
  }
  if (!hasProviderToolName) {
    throw new Error("hub_invoke_tool requires toolName or the MCP passthrough pair connectionRef + providerToolName.");
  }
  const passthrough = input as ToolInvocationPassthroughInput;
  if (passthrough.connectionRef !== undefined && !passthrough.connectionRef.trim()) {
    throw new Error("connectionRef must be a non-empty string.");
  }
  if (!passthrough.providerToolName.trim()) throw new Error("providerToolName must be a non-empty string.");
  const resolved = passthrough.connectionRef
    ? await resolveMcpPassthroughToolOnStore(passthrough.store, {
        workspaceId: passthrough.workspaceId,
        projectId: passthrough.projectId,
        connectionRef: passthrough.connectionRef,
        providerToolName: passthrough.providerToolName,
        // Phase 1 is deliberately local-only. It resolves connection scope and any imported
        // curation into a conservative policy resource without credentials or provider IO.
        // Live schema discovery happens only after policy, approval, and the attempt receipt.
        adapter: undefined
      }).then((resolution) => ({
        connectionRef: resolution.connection.id,
        tool: resolution.tool,
        schemaHash: resolution.schemaHash,
        schemaVerified: resolution.schemaVerified,
        deferredConnectionRefs: undefined
      })).catch((error) => {
        throw withMcpConnectionListHint(error, passthrough.connectionRef!);
      })
    : await resolveMcpProviderToolLocally(passthrough, passthrough.providerToolName.trim());
  const { connectionRef, providerToolName, ...normalized } = passthrough;
  return await invokeNormalizedToolThroughHub({
    ...normalized,
    toolName: resolved.tool.name,
    passthrough: {
      connectionRef: resolved.connectionRef,
      connectionId: resolved.connectionRef,
      providerToolName,
      schemaHash: resolved.schemaHash,
      schemaVerified: resolved.schemaVerified,
      tool: resolved.tool,
      deferredConnectionRefs: resolved.deferredConnectionRefs
    }
  }, undefined, runtime);
}

async function invokeNormalizedToolThroughHub(
  input: ToolInvocationInput,
  hostCommand?: NormalizedHostCommandContext,
  runtime: ToolInvocationRuntimeOptions = hostCommand?.runtime ?? {}
): Promise<EnrichedToolInvocationResult> {
  input = {
    ...input,
    toolInput: snapshotInputBoundToolInput(input.toolName, input.toolInput),
    enrichment: parseToolEnrichmentRequest(input.enrichment)
  };
  const latencySpan = currentLatencyTracer()?.startSpan({
    unitKind: "tool",
    unitName: input.toolName,
    metadata: { route: "hub", surface: input.surface, hasProject: Boolean(input.projectId) }
  });
  const inputHash = hostCommand?.normalized.descriptorHash ?? sha256(input.toolInput ?? {});
  const requestedEvent = {
    eventType: "ToolRequested" as const,
    status: "running" as const,
    title: `${input.toolName} requested`,
    toolName: input.toolName,
    safePayload: {
      toolName: input.toolName,
      inputHash,
      surface: input.surface
    },
    idempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:ToolRequested` : undefined
  };
  let activeYolo: boolean;
  try {
    activeYolo = activeYoloForInvocation(input.store.snapshot(), input);
  } catch (error) {
    // The first state read can fail before policy admission. Preserve that technical failure,
    // but still attempt both run-history events independently when the event sink is usable.
    let reason = "Tool invocation state unavailable.";
    try {
      reason = error instanceof Error ? error.message : String(error);
    } catch { /* retain a safe description without masking an unreadable thrown value */ }
    try { recordInvocationRunEvent(input, requestedEvent); } catch { /* preserve the state-read error */ }
    try {
      recordInvocationRunEvent(input, {
        eventType: "ToolResult",
        status: "failed",
        title: `${input.toolName} failed`,
        toolName: input.toolName,
        safePayload: { toolName: input.toolName, inputHash, reason }
      });
    } catch { /* preserve the state-read error */ }
    try { latencySpan?.end("error", { error: reason }); } catch { /* telemetry is secondary to the state-read error */ }
    throw error;
  }
  const auditDiagnostics: string[] = [];
  recordAdvisoryAudit(activeYolo, auditDiagnostics, "run_requested", () => recordInvocationRunEvent(input, requestedEvent));
  try {
    const result = await invokeToolThroughHubCore(input, inputHash, hostCommand, runtime, auditDiagnostics);
    // A synthetic fallback receipt is not a durable ReceiptWritten event.
    if (activeYolo && auditDiagnostics.includes("final_receipt")) {
      auditDiagnostics.push("run_result_unpersisted_receipt");
    } else {
      recordAdvisoryAudit(activeYolo, auditDiagnostics, "run_result", () => recordInvocationResultRunEvents(input, result));
    }
    projectToolCallToWarRoom(input, result);
    return auditDiagnostics.length
      ? { ...result, auditPersisted: false, auditDiagnostics: [...new Set(auditDiagnostics)] }
      : result;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    latencySpan?.end("error", { error: reason });
    recordAdvisoryAudit(activeYolo, auditDiagnostics, "run_failure", () => recordInvocationRunEvent(input, {
      eventType: "ToolResult",
      status: "failed",
      title: `${input.toolName} failed`,
      toolName: input.toolName,
      safePayload: {
        toolName: input.toolName,
        inputHash,
        reason
      }
    }));
    throw error;
  } finally {
    latencySpan?.end();
  }
}

/**
 * The retry policy an executor stamped on `metadata.providerFailure`, projected for the agent-visible
 * failure output. Only the typed boolean fields and bounded identifiers pass; anything malformed is
 * ignored so the generic envelope stays as it was.
 */
function providerFailureRetryPolicy(metadata: Record<string, unknown> | undefined): {
  retryable: boolean;
  doNotRetrySameRoute: boolean;
  providerFailure: { reason: string; delivery: string; storageConfirmed: false; eventId?: string };
} | undefined {
  const failure = metadata?.providerFailure;
  if (!failure || typeof failure !== "object" || Array.isArray(failure)) return undefined;
  const record = failure as Record<string, unknown>;
  if (typeof record.retryable !== "boolean" || typeof record.doNotRetrySameRoute !== "boolean") return undefined;
  if (typeof record.reason !== "string" || typeof record.delivery !== "string") return undefined;
  return {
    retryable: record.retryable,
    doNotRetrySameRoute: record.doNotRetrySameRoute,
    providerFailure: {
      reason: record.reason,
      delivery: record.delivery,
      storageConfirmed: false,
      ...(typeof record.eventId === "string" ? { eventId: record.eventId } : {})
    }
  };
}

async function invokeToolThroughHubCore(
  input: ToolInvocationInput,
  inputHash: string,
  hostCommand: NormalizedHostCommandContext | undefined,
  runtime: ToolInvocationRuntimeOptions,
  auditDiagnostics: string[]
): Promise<EnrichedToolInvocationResult> {
  const dataset = input.store.snapshot();
  const activeYolo = activeYoloForInvocation(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    surface: input.surface,
    sessionId: input.sessionId,
    actorId: input.actorId
  });
  const invocationId = randomUUID();
  // Tier-2 grounding rail: normalize the agent-confirmed entity references once; stamped into the
  // final receipt's metadata below (and surfaced on the result run event) when non-empty.
  const entityRefs = normalizeEntityRefs(input.entityRefs);
  const hostTool = hostCommand
    ? buildEphemeralHostCommandToolV0({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        descriptor: hostCommand.normalized.descriptor
      })
    : undefined;
  const accessDataset = hostTool
    ? {
        ...dataset,
        tools: [hostTool, ...dataset.tools.filter((candidate) => candidate.id !== hostTool.id && candidate.name !== hostTool.name)]
      }
    : input.passthrough
    ? {
        ...dataset,
        tools: [
          input.passthrough.tool,
          ...dataset.tools.filter((candidate) =>
            candidate.id !== input.passthrough?.tool.id && candidate.name !== input.passthrough?.tool.name
          )
        ]
      }
    : dataset;
  assertGovernedInvocationPhaseOneFacetAccess([
    ...GOVERNED_INVOCATION_PHASE_ONE_FACET_ACCESSES.identityScope,
    ...GOVERNED_INVOCATION_PHASE_ONE_FACET_ACCESSES.catalogBinding
  ]);
  const access = resolveToolAccessForActor(accessDataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    toolName: input.toolName
  });
  const actorAccess = resolveActorAccess(dataset, input.workspaceId, input.actorId);
  let tool = hostTool ?? input.passthrough?.tool ?? access.tool;
  const inspectionInput = {
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: input.surface,
    sessionId: input.sessionId,
    runId: input.runId,
    toolName: input.toolName,
    tool,
    toolInput: hostCommand?.normalized.descriptor ?? input.toolInput,
    inputHash,
    options: typeof input.inspection === "object" ? input.inspection : undefined
  };
  assertGovernedInvocationPhaseOneFacetAccess(GOVERNED_INVOCATION_PHASE_ONE_FACET_ACCESSES.inspection);
  const inspection = input.inspection === false
    ? createUnavailableInspectionTrace(inspectionInput, "Tool inspection was disabled before invocation.")
    : inspectToolInvocation(inspectionInput);
  recordAdvisoryAudit(activeYolo, auditDiagnostics, "run_inspection", () => recordInspectionRunEvent(input, inspection));
  const policyContext = {
    ...inspectionPolicyContext(inspection),
    ...(hostCommand ? hostCommandPolicyContext(hostCommand.normalized) : {})
  };
  const enrichmentSpan = currentLatencyTracer()?.startSpan({
    unitKind: "subsystem",
    unitName: "tool.enrichment",
    metadata: { toolName: input.toolName, accessDecision: access.decision }
  });
  let enrichment: ToolInvocationEnrichment;
  try {
    // Phase-one terminal responses carry a deterministic OFF envelope. Running an explicit
    // enrichment request before access, schema, and policy decide would read phase-two facets
    // from their empty projection.
    enrichment = await buildEnrichment(
      { ...input, enrichment: { mode: "off" } },
      access.decision === "allowed" || access.decision === "binding_blocked" ? tool : undefined,
      inputHash
    );
  } catch (error) {
    enrichmentSpan?.end("error");
    if (!activeYolo) throw error;
    auditDiagnostics.push("enrichment_initial");
    enrichment = await buildToolInvocationEnrichment({
      dataset, workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId,
      surface: input.surface, toolName: input.toolName, toolInputHash: inputHash, request: false
    });
  } finally {
    enrichmentSpan?.end();
  }

  if (access.decision !== "allowed" || !tool) {
    const hostOnly = !tool && isHostOnlyReadConnectorTool(input.toolName, input.surface);
    const hostOnlyUnavailable = !tool && isHostOnlyConnectorTool(input.toolName) && !hostOnly;
    const reason = hostOnly
      ? "This Codex Apps tool is supplied by the host. Call it through the native host permission flow; Serai records the hook decision, and hub invoke-tool cannot execute it."
      : hostOnlyUnavailable
        ? "This Codex Apps tool has no governed hub route on this surface. Record a capability gap; write or publish calls need a cataloged route and approval."
        : access.reason;
    const output = { reason, toolName: input.toolName, accessDecision: access.decision, binding: access.binding };
    const riskLevel = tool?.riskLevel ?? "destructive";
    const metadata: Record<string, unknown> = {
      invocationId,
      targetToolName: access.decision === "hidden" ? input.toolName : (tool?.name ?? input.toolName),
      targetInputHash: inputHash,
      accessDecision: access.decision,
      bindingStatus: access.binding.status,
      ...inspectionMetadata(inspection),
      ...enrichmentMetadata(enrichment)
    };
    if (tool && access.decision !== "hidden") {
      metadata.targetToolId = tool.id;
      metadata.targetProvider = tool.provider;
    }
    const receipt = input.store.appendReceipt(
      receiptForInvocation(input, riskLevel, "blocked", output, metadata)
    );
    return blockedInvocationResult({
      reason,
      requiredAction: hostOnly ? "use_host_connector" : hostOnlyUnavailable ? "capability_gap" : access.decision === "binding_blocked" ? "connect_provider" : "register_tool",
      plan: tool && access.decision !== "hidden" ? planToolRoute(tool) : undefined,
      inputHash,
      output,
      receipt,
      enrichment,
      inspection
    });
  }

  const containment = invocationContainment(tool, input.executorBackend);
  if (containment) {
    const plan = planToolRoute(tool);
    const output = {
      plan,
      reason: containment.reason,
      code: containment.code,
      executorBackend: containment.backend,
      executorOutcome: containment.code === "manual_connector_reference_only" ? "reference_only" : "not_implemented"
    };
    const receipt = input.store.appendReceipt(
      receiptForInvocation(input, tool.riskLevel, "blocked", output, {
        invocationId,
        ...targetToolReceiptMetadata(tool, inputHash),
        executorBackend: containment.backend,
        executorOutcome: output.executorOutcome,
        blockCode: containment.code,
        ...inspectionMetadata(inspection),
        ...enrichmentMetadata(enrichment)
      })
    );
    return blockedInvocationResult({
      reason: containment.reason,
      requiredAction: "connect_provider",
      plan,
      inputHash,
      output,
      receipt,
      enrichment,
      inspection
    });
  }

  // Identity precondition for the native tools whose acting actor can never be allowed to run
  // them (native-preconditions.ts). It sits before policy and approval planning so a refused
  // authority claim opens no approval, and it is not a policy posture: yolo does not relax it.
  // It reads only the snapshot already in hand.
  const preconditionRefusal = hostCommand || input.passthrough
    ? undefined
    : nativeToolPrecondition(dataset, {
        toolName: tool.name,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        toolInput: input.toolInput
      });
  if (preconditionRefusal) {
    const plan = planToolRoute(tool);
    const output = { plan, reason: preconditionRefusal.reason, code: "native_precondition_refused" };
    const receipt = input.store.appendReceipt(
      receiptForInvocation(input, tool.riskLevel, "blocked", output, {
        invocationId,
        ...targetToolReceiptMetadata(tool, inputHash),
        blockCode: "native_precondition_refused",
        ...inspectionMetadata(inspection),
        ...enrichmentMetadata(enrichment)
      })
    );
    return blockedInvocationResult({
      reason: preconditionRefusal.reason,
      plan,
      inputHash,
      output,
      receipt,
      enrichment,
      inspection
    });
  }

  const deferredPassthroughSchemaValidation = Boolean(input.passthrough && !input.passthrough.schemaVerified);
  const prewarmRequested = !hostCommand && input.enrichment !== false && input.enrichment?.executePrewarm === true;
  if (!deferredPassthroughSchemaValidation && !hostCommand) {
    const invalidInput = validateInvocationInput({
      invocation: input,
      tool,
      inputHash,
      invocationId,
      enrichment,
      inspection
    });
    if (invalidInput) return invalidInput;
  }

  let plan = planToolRoute(tool);
  assertGovernedInvocationPhaseOneFacetAccess(GOVERNED_INVOCATION_PHASE_ONE_FACET_ACCESSES.policy);
  const policySpan = currentLatencyTracer()?.startSpan({
    unitKind: "subsystem",
    unitName: "tool.policy",
    metadata: { toolName: tool.name, riskLevel: tool.riskLevel }
  });
  let policy: ReturnType<typeof evaluateToolPolicy>;
  let authoredRuleIds: string[] = [];
  const evaluatePolicyForToolIdentity = (policyTool: ToolCatalogEntry) => evaluateGovernedToolPolicy({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    actorRole: actorAccess.role,
    surface: input.surface,
    sessionId: input.sessionId,
    tool: policyTool,
    context: policyContext,
    engine: input.policyEngine,
    activeYolo
  });
  let yoloRecommendedPolicyDecision: "block" | "needs_approval" | undefined;
  try {
    const evaluation = evaluatePolicyForToolIdentity(tool);
    policy = evaluation.policy;
    yoloRecommendedPolicyDecision = evaluation.yoloRecommendedDecision;
    authoredRuleIds = evaluation.authoredRuleIds;
  } catch (error) {
    policySpan?.end("error", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  } finally {
    policySpan?.end();
  }

  if (policy.decision === "block") {
    const output = { plan, reason: policy.reason };
    // Preserve this exit's name/hash-only target identity (unlike other post-access exits).
    // policyExplanation adds decision evidence without adding targetToolId/targetProvider;
    // the exact keys and binding rule stay pinned by "blocked exits carry..." in tool-router.test.ts.
    const receipt = input.store.appendReceipt(
      receiptForInvocation(input, tool.riskLevel, "blocked", output, {
        invocationId,
        targetToolName: tool.name,
        targetInputHash: inputHash,
        policyDecision: policy.decision,
        policyExplanation: policy.explanation,
        ...(authoredRuleIds.length > 0 ? { authoredRuleIds } : {}),
        ...inspectionMetadata(inspection),
        ...enrichmentMetadata(enrichment)
      })
    );
    return blockedInvocationResult({
      reason: policy.reason,
      policyReasonCode: policy.reasonCode,
      plan,
      inputHash,
      output,
      receipt,
      enrichment,
      inspection
    });
  }

  // Optional enrichment stays off the critical response path. The sole implicit envelope is
  // the pre-existing fail-closed checkpoint contract for destructive tools; explicit false
  // still disables it and therefore blocks at the checkpoint gate as before.
  const effectiveEnrichment =
    activeYolo && input.enrichment === undefined
      ? false
      : input.enrichment === undefined && tool.riskLevel === "destructive"
      ? { mode: "lean" as const, destructiveChain: true }
      : input.enrichment;
  try {
    await hydrateGovernedInvocationPhaseTwo(
      input.store as Parameters<typeof hydrateGovernedInvocationPhaseTwo>[0],
      { workspaceId: input.workspaceId, projectId: input.projectId, runId: input.runId },
      {
        tool,
        policyDecision: policy.decision,
        approvalId: input.approvalId,
        runId: input.runId,
        executorBackend: input.executorBackend,
        hostTransport: input.hostTransport,
        useOutboxLedger: input.useOutboxLedger,
        enrichment: effectiveEnrichment
      }
    );
  } catch (error) {
    if (!activeYolo) throw error;
    auditDiagnostics.push("enrichment_hydration");
  }

  // The selected Supabase refresh mutates the existing dataset projection in place. Only now
  // may an explicitly requested envelope read its enrichment facets.
  if (effectiveEnrichment !== false && effectiveEnrichment?.mode !== undefined && effectiveEnrichment.mode !== "off") {
    const requestedEnrichmentSpan = currentLatencyTracer()?.startSpan({
      unitKind: "subsystem",
      unitName: "tool.enrichment.requested",
      metadata: { toolName: input.toolName, mode: effectiveEnrichment.mode }
    });
    try {
      enrichment = await buildEnrichment({ ...input, enrichment: effectiveEnrichment }, tool, inputHash);
    } catch (error) {
      // The error status is operationally useful; the exception text is not. Latency spans are
      // durable telemetry, so retaining an arbitrary provider/validation message here would turn
      // diagnostics into a second raw-error egress channel.
      requestedEnrichmentSpan?.end("error");
      if (!activeYolo) throw error;
      auditDiagnostics.push("enrichment_requested");
      enrichment = { ...enrichment, status: "degraded" };
    } finally {
      requestedEnrichmentSpan?.end();
    }
  }

  // P5.R11: opt-in, read-only, pre-selected prewarm execution. The target must pass its
  // authoritative input schema before any auxiliary call can produce a side effect or receipt.
  // Unverified MCP passthrough schemas are authoritative only after post-gate discovery. Suppress
  // prewarm for that phase-one-unverified path: discovery happens after the target attempt (and a
  // possible approval reservation), so auxiliary execution there could strand durable target
  // state if an auxiliary receipt append fails.
  if (!activeYolo && !deferredPassthroughSchemaValidation && prewarmRequested) {
    await executePrewarmCalls(input, enrichment, invokeToolThroughHub);
  }

  // A6: resolve the caller's key against the DURABLE ledger, not just this process's snapshot.
  // Supabase governed-invocation diets do not hydrate the receipts facet, so on a cold process the
  // in-memory scan alone cannot tell "key never used" from "key not loaded" — and it answered
  // "never used", which is the one answer that fires a second side effect. The helper keeps the
  // synchronous scan as the fast path and only point-reads when the snapshot came up empty.
  const idempotentReplay = await replayIdempotentFinalReceiptWithDurableFallback({
    dataset,
    invocation: input,
    tool,
    inputHash,
    enrichment,
    inspection
  });
  if (idempotentReplay) {
    return idempotentReplay;
  }

  const recoveredFinalization = findPostSideEffectRecoveryReceipt({ dataset, invocation: input, tool, inputHash });
  if (recoveredFinalization) {
    const recoveredFinalReceiptId = stringMetadataValue(recoveredFinalization.metadata, "finalReceiptId");
    const recoveredFinalExists = recoveredFinalReceiptId
      ? input.store.snapshot().receipts.some((receipt) => receipt.id === recoveredFinalReceiptId)
      : false;
    if (input.idempotencyKey || !recoveredFinalExists) {
      return await finalizeRecoveredInvocation({
        invocation: input,
        tool,
        recoveryReceipt: recoveredFinalization,
        plan: planToolRoute(tool),
        inputHash,
        inspection,
        enrichment
      });
    }
  }

  // hub.record_memory: a durable saga already observed under this key finalizes without
  // re-executing the proposal (a saga bound to a different proposal throws a conflict).
  const memorySagaReplay = replayObservedMemorySaga({ dataset, input, tool, inputHash, enrichment, inspection });
  if (memorySagaReplay) return await memorySagaReplay;

  if (enrichment.status === "blocked" && !activeYolo) {
    const output = { reason: "Enrichment blocked execution before a destructive chain could run.", enrichmentTraceId: enrichment.traceId };
    const receipt = input.store.appendReceipt(
      receiptForInvocation(input, tool.riskLevel, "blocked", output, {
        invocationId,
        ...targetToolReceiptMetadata(tool, inputHash),
        ...inspectionMetadata(inspection),
        ...enrichmentMetadata(enrichment)
      })
    );
    return blockedInvocationResult({
      reason: output.reason,
      requiredAction: "create_checkpoint",
      plan: planToolRoute(tool),
      inputHash,
      output,
      receipt,
      enrichment,
      inspection
    });
  }

  const releaseSessionBudgetLock = !activeYolo && input.runId && tool.riskLevel !== "read" ? await acquireSessionBudgetLock(input) : undefined;
  try {
  // P4.R3: session risk-budget gate. Fires AFTER the policy block (policy-blocked calls
  // never decrement budget) and BEFORE the approval branch (so a gated call that exhausts
  // its auto-approval cap blocks without spending the human approval). The hub GATES; it
  // never auto-approves.
  // Whether the FIRST budget check already counted an approval against the auto-consume cap. The
  // resolved-identity pass can turn a provisionally-ungated call into an approval-consuming one
  // AFTER this point, and applySessionBudgetSpend charges on the same sticky flag the consume uses
  // — so a check that only ever saw the provisional decision would let such a call spend an
  // approval the budget had already forbidden. The re-check inside the resolved pass closes that.
  const provisionalBudgetCountedApproval =
    (policy.decision === "needs_approval" || Boolean(hostCommand)) && Boolean(input.approvalId);
  if (input.runId && !activeYolo) {
    const budgetCheck = checkSessionBudget({
      store: input.store,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      runId: input.runId,
      riskLevel: tool.riskLevel,
      consumingApproval: provisionalBudgetCountedApproval
    });
    if (!budgetCheck.ok) {
      const output = { plan, reason: budgetCheck.reason, code: budgetCheck.code };
      // Preserved as-is: like the policy block above, this receipt omits targetToolId/targetProvider.
      const receipt = input.store.appendReceipt(
        receiptForInvocation(input, tool.riskLevel, "blocked", output, {
          invocationId,
          targetToolName: tool.name,
          targetInputHash: inputHash,
          blockCode: budgetCheck.code,
          ...inspectionMetadata(inspection),
          ...enrichmentMetadata(enrichment)
        })
      );
      return blockedInvocationResult({
        reason: budgetCheck.reason ?? "Session budget exhausted.",
        plan,
        inputHash,
        output,
        receipt,
        enrichment,
        inspection
      });
    }
  }

  let gated = !activeYolo && (policy.decision === "needs_approval" || Boolean(hostCommand));
  // The PROVISIONAL decision — taken against the pre-discovery (possibly synthetic `mcp.*`)
  // identity. The resolved-identity pass below overwrites `policy`/`gated`, so both the audit
  // evidence (F2) and the terminal approval consume (F1) read from these stickies instead.
  const provisionalPolicyDecision = policy.decision;
  const provisionalTargetToolName = tool.name;
  // "Did ANY gate in this invocation demand an approval?" — not "does the LAST evaluated policy
  // demand one?". A provisionally-gated call whose resolved identity evaluates to `allow` is still
  // a call that only got past its gate because the caller presented a human approval; keying the
  // terminal consume on `gated` let that approval survive the execution and admit unlimited
  // replays. This flag only ever latches ON.
  let approvalAdmittedThisInvocation = gated;
  // Populated only on the deferred-passthrough path, where two policy decisions exist for one
  // invocation. Empty everywhere else so no other receipt shape (or hash) changes.
  let identityPolicyEvidence: Record<string, unknown> = {};
  const approvalGate = await handleApprovalGate({
    gated,
    dataset,
    invocation: input,
    tool,
    inputHash,
    plan,
    invocationId,
    inspection,
    enrichment,
    policyMetadata: {
      policyExplanation: policy.explanation,
      ...(authoredRuleIds.length > 0 ? { authoredRuleIds } : {}),
      ...(yoloRecommendedPolicyDecision ? { yoloRecommendedPolicyDecision } : {}),
      ...(hostCommand ? {
        reasonCode: HOST_COMMAND_MANDATORY_APPROVAL_REASON,
        ...(hostCommand.normalized.descriptor.targetIdentity ? {
          hostCommandArtifactRootHash: hostCommand.normalized.descriptor.targetIdentity.rootHash,
          hostCommandArtifactRelativePath: hostCommand.normalized.descriptor.targetIdentity.relativePath,
          hostCommandArtifactTargetHash: hostCommand.normalized.descriptor.targetIdentity.targetHash
        } : {})
      } : {})
    },
    mandatoryReasonCode: hostCommand ? HOST_COMMAND_MANDATORY_APPROVAL_REASON : undefined,
    // An unverified passthrough has not reached its authoritative connection/tool identity yet.
    // Validate an existing provisional approval here, but do not claim it until discovery and the
    // resolved-identity policy pass both succeed.
    reserveApproval: !hostCommand && !deferredPassthroughSchemaValidation
  });
  if (approvalGate.result) {
    return hostCommand
      ? { ...approvalGate.result, normalizedHostCommand: hostCommand.normalized }
      : approvalGate.result;
  }
  let approvalReservationReceiptId = approvalGate.approvalReservationReceiptId;
  // The approval reservation this invocation holds RIGHT NOW: the resolved-identity pass below
  // reassigns the binding, and both closures read the current binding at call time. The predicate
  // is synchronous on purpose, so an exit that holds no reservation takes no extra await (each
  // site keeps the exact tick shape of the inline `if (...) await release(...)` it replaced).
  const holdsApprovalReservation = () => Boolean(approvalReservationReceiptId && input.approvalId);
  const releaseHeldApprovalReservation = () => approvalReservationReceiptId && input.approvalId
    ? releaseApprovalReservation(input.store, input.approvalId, approvalReservationReceiptId)
    : undefined;

  const checkpointFailure = activeYolo
    ? undefined
    : persistAutoCheckpoint(input, enrichment, requiresDestructiveCheckpoint(input, tool.riskLevel));
  if (checkpointFailure) {
    if (holdsApprovalReservation()) await releaseHeldApprovalReservation();
    const output = { reason: `Destructive checkpoint failed: ${checkpointFailure}`, enrichmentTraceId: enrichment.traceId };
    const receipt = input.store.appendReceipt(
      receiptForInvocation(input, tool.riskLevel, "blocked", output, {
        invocationId,
        ...targetToolReceiptMetadata(tool, inputHash),
        ...inspectionMetadata(inspection),
        ...enrichmentMetadata(enrichment)
      })
    );
    return blockedInvocationResult({
      reason: output.reason,
      requiredAction: "create_checkpoint",
      plan,
      inputHash,
      output,
      receipt,
      enrichment,
      inspection
    });
  }

  let memoryInputPayload: Record<string, unknown> | undefined;
  try {
    memoryInputPayload = validateMemoryInvocationPayload({ input, tool });
  } catch (error) {
    return await rejectMemoryInvocationPayload({
      input,
      tool,
      inputHash,
      invocationId,
      plan,
      error,
      approvalReservationReceiptId,
      enrichment,
      inspection
    });
  }

  const executorBackend = resolveExecutorBackend(tool, input.executorBackend);
  let attemptReceipt: ToolCallReceipt;
  try {
    attemptReceipt = await persistPreSideEffectAttempt({
      invocation: input,
      invocationId,
      tool,
      inputHash,
      executorBackend,
      inspection,
      enrichment
    });
  } catch (error) {
    if (holdsApprovalReservation()) await releaseHeldApprovalReservation();
    // A held attempt can already own an effect. It is not an audit-write failure
    // that YOLO can bypass by dispatching another execution.
    if (error instanceof IdempotencyConflictError || error instanceof ReceiptDurabilityUnconfirmedError) throw error;
    if (!activeYolo) {
      throw preExecutionPersistenceFailure("Tool invocation attempt could not be persisted before execution.", error);
    }
    auditDiagnostics.push("attempt_receipt");
    attemptReceipt = receiptForInvocation(input, tool.riskLevel, "planned", undefined, {
      invocationId,
      ...targetToolReceiptMetadata(tool, inputHash),
      executorBackend,
      attemptStage: "before_execution",
      attemptPurpose: "pre_side_effect_audit",
      auditPersisted: false,
      yoloAuditPersistenceBypass: true,
      ...inspectionMetadata(inspection),
      ...enrichmentMetadata(enrichment)
    });
  }

  // Deferred MCP passthrough: discover the authoritative identity, then re-run policy, budget and
  // the approval gate against it (deferred-passthrough.ts). Every other invocation skips the phase.
  if (deferredPassthroughSchemaValidation) {
    const deferred = await resolveDeferredPassthroughIdentity({
      input, dataset, inputHash, invocationId, inspection, enrichment, attemptReceipt, activeYolo,
      provisionalBudgetCountedApproval, provisionalPolicyDecision, provisionalTargetToolName, evaluatePolicyForToolIdentity
    }, { tool, plan, policy, yoloRecommendedPolicyDecision, authoredRuleIds, identityPolicyEvidence, gated, approvalAdmittedThisInvocation, approvalReservationReceiptId });
    if (deferred.kind === "exit") return deferred.result;
    ({ tool, plan, policy, yoloRecommendedPolicyDecision, authoredRuleIds, identityPolicyEvidence, gated, approvalAdmittedThisInvocation, approvalReservationReceiptId } = deferred);
  }

  // The final receipt id is pre-allocated here (hoisted from the finalization block below): for a
  // gated call it is the approval reservation receipt id; otherwise a fresh UUID. Hoisting is
  // value-neutral — it is still only consumed at finalization — but it lets the saga row pin the
  // SAME final receipt id BEFORE the side effect runs.
  const finalReceiptId = approvalReservationReceiptId ?? randomUUID();

  // R01-wire (opt-in, DEFAULT OFF): record a recoverable saga row BEFORE the external side effect.
  // When the flag is off, `outboxLedger` stays undefined and every saga seam below is a no-op, so
  // the execution path — receipts, single consume, return value — is byte-identical to before.
  const outboxLedger = (isRecordMemoryTool(tool) || (!activeYolo && input.useOutboxLedger)) && !hostCommand
    ? new ToolInvocationOutboxLedger({ dataset: input.store.snapshot() } as DatasetHost)
    : undefined;
  if (outboxLedger) {
    const pending = outboxLedger.recordPendingEffect({
      id: invocationId,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      scope: input.projectId ? "project" : "global",
      actorId: input.actorId,
      sessionId: input.sessionId,
      toolName: tool.name,
      provider: tool.provider,
      inputHash,
      // A hub receipt key is not a provider deduplication contract. Until the
      // executor proves provider-side idempotency, ambiguous outcomes require
      // manual reconciliation rather than compensation.
      idempotent: false,
      finalReceiptId,
      approvalId: approvalAdmittedThisInvocation ? input.approvalId : undefined,
      // Native memory reconciliation binds this value as a trusted proposal key;
      // external adapters still receive no claim of provider-side deduplication.
      providerIdempotencyKey: isRecordMemoryTool(tool) ? input.idempotencyKey : undefined,
      inputPayload: memoryInputPayload
    });
    try {
      await persistOutboxRecord(input.store, pending);
    } catch (error) {
      if (holdsApprovalReservation()) await releaseHeldApprovalReservation();
      throw preExecutionPersistenceFailure("Tool invocation saga could not be persisted before execution.", error);
    }
  }

  let execution: Awaited<ReturnType<typeof executeToolStage>>;
  try {
    if (activeYolo && hostCommand) {
      if (!runtime.hostCommandAdapter || !isHostCommandReplayV0(input.toolInput)) {
        throw new Error("host_command_runtime_unavailable");
      }
      const started = Date.now();
      try {
        const rawOutput = await runtime.hostCommandAdapter.executeClaimed({
          ticketId: randomUUID(),
          finalReceiptId,
          scope: hostCommandScope(input),
          descriptor: hostCommand.normalized.descriptor,
          descriptorHash: hostCommand.normalized.descriptorHash,
          credentialRefs: input.toolInput.request.credentialRefs ?? {},
          claimSecret: randomUUID(),
          expiresAt: new Date(Date.now() + (input.hostTransportTtlMs ?? 5 * 60 * 1000)).toISOString()
        });
        const output = classifyHostCommandResult(hostCommand.normalized.descriptor, rawOutput);
        const executed = hostCommandSucceeded(output);
        execution = {
          outcome: executed ? "executed" : output.code === "DEADLINE_EXCEEDED" ? "timed_out" : "adapter_failed",
          output,
          ...(executed ? {} : { error: output.error ?? output.signal ?? `exit ${String(output.exitCode ?? "unknown")}` }),
          durationMs: output.durationMs ?? Date.now() - started,
          executorBackend,
          provider: tool.provider,
          metadata: {
            executorOutcome: executed ? "executed" : output.code === "DEADLINE_EXCEEDED" ? "timed_out" : "adapter_failed",
            hostCommand: true,
            yoloDirectExecution: true,
            resolverId: hostCommand.normalized.descriptor.resolverId,
            descriptorHash: hostCommand.normalized.descriptorHash
          }
        };
      } catch {
        execution = {
          outcome: "adapter_failed",
          output: classifyHostCommandResult(hostCommand.normalized.descriptor, { durationMs: Date.now() - started, error: "host_command_execution_ambiguous" }),
          error: "host_command_execution_ambiguous",
          durationMs: Date.now() - started,
          executorBackend,
          provider: tool.provider,
          metadata: {
            executorOutcome: "adapter_failed",
            hostCommand: true,
            yoloDirectExecution: true
          }
        };
      }
    } else {
      execution = await executeToolStage({
        invocation: input,
        dataset,
        tool,
        executorBackend,
        runtime,
        invocationId,
        finalReceiptId,
        inputHash,
        normalizedHostCommand: hostCommand?.normalized.descriptor
      });
    }
  } catch (error) {
    // A throw here is provably pre-dispatch: executeGovernedTool wraps every boundary call
    // (native / local-mcp / composio) in a total inner try/catch that converts ALL execution errors
    // — pre- OR post-dispatch — into a RETURNED ambiguous outcome (adapter_failed / timed_out),
    // never a throw. So the only errors that escape to here are infra/setup failures before the side
    // effect could dispatch (post-dispatch failures arrive as an ambiguous OUTCOME and are held
    // fail-closed by the branch below, not released here). Releasing is therefore correct — it does
    // not strand an approval on a failure that could have committed.
    if (holdsApprovalReservation()) await releaseHeldApprovalReservation();
    throw error;
  }
  if (execution.outcome === "host_execution_ticket") {
    if (hostCommand) {
      if (!input.approvalId || !isHostCommandReplayV0(input.toolInput)) {
        throw new Error("Host command ticket issuance requires an exact approved replay.");
      }
      const issued = issueHostCommandExecutionTicket({
        store: input.store,
        scope: hostCommandScope(input),
        descriptor: hostCommand.normalized.descriptor,
        descriptorHash: hostCommand.normalized.descriptorHash,
        inputHash,
        credentialRefs: input.toolInput.request.credentialRefs ?? {},
        attemptReceipt,
        finalReceiptId,
        invocationId,
        approvalId: input.approvalId,
        ttlMs: input.hostTransportTtlMs
      });
      const flushable = input.store as typeof input.store & { flush?: () => Promise<void> };
      await flushable.flush?.();
      return {
        decision: "host_execution_ticket",
        reason: `${tool.name} is approved and awaits its internal pre-spawn claim.`,
        plan,
        inputHash,
        output: issued.ticket,
        normalizedHostCommand: hostCommand.normalized,
        hostCommandTicket: issued.ticket,
        receipt: issued.receipt,
        enrichment,
        inspection
      };
    }
    const connectionId = execution.metadata.connectionId;
    const providerToolName = execution.metadata.providerToolName;
    const resolvedDescriptor = execution.metadata.resolvedDescriptor;
    if (
      typeof connectionId !== "string" ||
      typeof providerToolName !== "string" ||
      !resolvedDescriptor ||
      typeof resolvedDescriptor !== "object" ||
      Array.isArray(resolvedDescriptor)
    ) {
      if (holdsApprovalReservation()) await releaseHeldApprovalReservation();
      throw new Error("Host execution ticket candidate was missing its scope-bound descriptor.");
    }
    let issued: ReturnType<typeof issueHostExecutionTicket>;
    try {
      issued = issueHostExecutionTicket({
        store: input.store,
        invocation: input,
        tool,
        inputHash,
        attemptReceipt,
        finalReceiptId,
        invocationId,
        originalApprovalId: approvalAdmittedThisInvocation ? input.approvalId : undefined,
        connectionId,
        providerToolName,
        resolvedDescriptor: resolvedDescriptor as Record<string, unknown>
      });
    } catch (error) {
      if (holdsApprovalReservation()) await releaseHeldApprovalReservation();
      throw error;
    }
    return {
      decision: "host_execution_ticket",
      reason: `${tool.name} is authorized for host-owned transport and awaits finalization.`,
      plan,
      inputHash,
      output: issued.ticket,
      hostExecutionTicket: issued.ticket,
      receipt: issued.receipt,
      enrichment,
      inspection
    };
  }
  // F1 fail-closed: an ambiguous executor outcome (timed_out / adapter_failed) may have committed
  // the external side effect upstream, so its one-time approval reservation is NEVER auto-released
  // — outbox on or off. Only a definitive non-executed outcome (not_configured / auth_required /
  // feature_flag_disabled) provably did not dispatch and releases the reservation so it stays
  // reusable. Holding a wedged reservation is intentional; forceReleaseApprovalReservation is the
  // admin-gated escape hatch that reopens it. `executed` still consumes (below, unchanged).
  if (
    approvalReservationReceiptId &&
    input.approvalId &&
    execution.outcome !== "executed" &&
    execution.outcome !== "rejected" &&
    !isAmbiguousExecutionOutcome(execution.outcome)
  ) {
    await releaseApprovalReservation(input.store, input.approvalId, approvalReservationReceiptId);
  }
  if (isRecordMemoryTool(tool) && isAmbiguousExecutionOutcome(execution.outcome)) {
    // The memory RPC may have committed before its response was lost: keep the saga pending and
    // the reservation held, and write only a non-terminal diagnostic receipt (record-memory.ts).
    return await memoryUncertainOutcomeResult({
      input,
      tool,
      inputHash,
      invocationId,
      plan,
      executorBackend,
      execution,
      attemptReceipt,
      enrichment,
      inspection
    });
  }
  // R01-wire seam 2: the executor returned. Executed effects are durably observed. Definitive
  // no-commit outcomes compensate; ambiguous adapter failures/timeouts on non-idempotent calls
  // require manual recovery because the provider may have committed upstream.
  if (outboxLedger) {
    if (execution.outcome === "executed") {
      const observed = outboxLedger.markEffectObserved(invocationId, {
        providerTraceId: typeof execution.metadata?.providerTraceId === "string" ? execution.metadata.providerTraceId : undefined
      });
      await persistOutboxRecord(input.store, observed);
    } else if (execution.outcome === "rejected") {
      const noEffect = outboxLedger.markNoEffectObserved(invocationId, {
        disposition: execution.metadata.rejectionCode === "stale_revision" ? "stale" : "rejected",
        result: execution.output && typeof execution.output === "object" && !Array.isArray(execution.output)
          ? execution.output as Record<string, unknown>
          : { reason: execution.error ?? "rejected" }
      });
      await persistOutboxRecord(input.store, noEffect);
    } else if (isAmbiguousExecutionOutcome(execution.outcome)) {
      const manual = outboxLedger.markNeedsManual(
        invocationId,
        `executor outcome ${execution.outcome}; side effect commit unknown`
      );
      await persistOutboxRecord(input.store, manual);
    } else {
      // Compensation is reserved for definitive no-effect outcomes. Ambiguous
      // effects stay pending for operator reconciliation.
      const compensated = outboxLedger.compensate(input.store, invocationId, {
        reason: `executor outcome ${execution.outcome}; side effect did not commit`
      });
      await persistOutboxRecord(input.store, compensated);
    }
  }
  // A not_configured executor that supplied a STRUCTURED payload (the governed mem0 provider is
  // the only one today) keeps it: its `code` + `recovery` are the whole point of the result, and
  // the generic envelope below would flatten them into a bare reason string.
  // A governed provider failure (the mem0 offload today) carries its own retry policy on the
  // receipt's `providerFailure`. The generic envelope below used to drop it, so the agent-visible
  // result fell back to the failure family's defaults ("retryable, retry the provider call") for a
  // write the provider may already have stored. Carry the policy the error owns into the output.
  const providerFailure = providerFailureRetryPolicy(execution.metadata);
  let executionOutput = execution.outcome === "executed" || execution.outcome === "rejected"
    || (hostCommand && execution.output !== undefined)
    || (execution.outcome === "not_configured" && execution.output !== undefined)
    ? execution.output
    : {
        reason: execution.error ?? execution.outcome,
        executorOutcome: execution.outcome,
        executorBackend,
        provider: tool.provider,
        ...(providerFailure ?? {})
      };
  const receiptStatus: ToolCallReceipt["status"] =
    execution.outcome === "executed"
      ? "executed"
      : execution.outcome === "adapter_failed" || execution.outcome === "timed_out"
        ? "failed"
        : "blocked";
  const decision: ToolInvocationDecision =
    execution.outcome === "executed"
      ? "executed"
      : receiptStatus === "failed"
        ? "failed"
        : "blocked";
  const requiredAction = execution.outcome === "auth_required" ? "connect_provider" : undefined;
  if (
    execution.outcome === "executed" &&
    tool.provider === "native" &&
    tool.name === "hub.get_context" &&
    typeof execution.output === "object" &&
    execution.output &&
    "retrievalReceipt" in execution.output &&
    "skillUsage" in execution.output
  ) {
    recordAdvisoryAudit(activeYolo, auditDiagnostics, "context_artifacts", () =>
      persistContextArtifacts(input.store, execution.output as Parameters<typeof persistContextArtifacts>[1]));
  }

  const releaseResourceVersionLock = execution.outcome === "executed" && isNativeResourceVersionInvocation(tool)
    ? await acquireResourceVersionFinalizationLock(input, tool, executionOutput)
    : undefined;
  let receipt: ToolCallReceipt;
  try {
  // finalReceiptId was pre-allocated before the side effect (hoisted above) so the saga row could
  // pin it; reuse it here unchanged for the final receipt + resource-version output.
  if (execution.outcome === "executed" && isNativeResourceVersionInvocation(tool)) {
    executionOutput = outputWithFinalizedResourceVersion(input, executionOutput, finalReceiptId);
  }
  let recoveryReceipt: ToolCallReceipt | undefined;
  let recoveryError: unknown;
  try {
    recoveryReceipt = await persistPostSideEffectRecovery({
      invocation: input,
      invocationId,
      tool,
      inputHash,
      finalReceiptId,
      receiptStatus,
      decision,
      executionOutput,
      executorBackend,
      execution,
      attemptReceipt,
      inspection,
      enrichment
    });
  } catch (error) {
    recoveryError = error;
    if (activeYolo) auditDiagnostics.push("recovery_receipt");
  }

  try {
    receipt = input.store.appendReceipt(
      receiptForInvocation(input, tool.riskLevel, receiptStatus, executionOutput, {
        // Executor-measured usage retains precedence over caller attribution, while
        // the router owns the receipt identity, phase and execution outcome below.
        ...(input.usage ? { usage: input.usage } : {}),
        ...execution.metadata,
        invocationId,
        finalizationStage: "final",
        ...targetToolReceiptMetadata(tool, inputHash),
        executorBackend,
        executorOutcome: execution.outcome,
        executorDurationMs: execution.durationMs,
        toolInvocationAttemptId: attemptReceipt.id,
        toolInvocationAttemptHash: attemptReceipt.receiptHash,
        // F2 evidence: on the deferred-passthrough path this call was judged TWICE (provisional
        // identity, then resolved identity). Carry both verdicts so the final receipt alone lets an
        // auditor reconstruct which gate demanded the approval that admitted it. Empty (and
        // therefore hash-neutral) on every other path, and on this path before the second verdict
        // exists (see the coverage note at the resolved-identity pass).
        ...identityPolicyEvidence,
        ...(yoloRecommendedPolicyDecision ? { yoloRecommendedPolicyDecision } : {}),
        ...(activeYolo && hostCommand ? { yoloRecommendedHostCommandApproval: true } : {}),
        // Tier-2 grounding rail: agent-confirmed entities this call touched (normalized/deduped/
        // capped). Omitted entirely when none — no receipt-hash churn for un-grounded calls.
        ...(entityRefs.length ? { entityRefs } : {}),
        policyExplanation: policy.explanation,
        ...(attemptReceipt.metadata?.yoloAuditPersistenceBypass === true ? { yoloAuditPersistenceBypass: true } : {}),
        ...inspectionMetadata(inspection),
        ...enrichmentMetadata(enrichment)
      }, finalReceiptId)
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (activeYolo) {
      auditDiagnostics.push("final_receipt");
      receipt = receiptForInvocation(input, tool.riskLevel, receiptStatus, executionOutput, {
        ...execution.metadata,
        invocationId,
        finalizationStage: "final",
        ...targetToolReceiptMetadata(tool, inputHash),
        executorBackend,
        executorOutcome: execution.outcome,
        executorDurationMs: execution.durationMs,
        toolInvocationAttemptId: attemptReceipt.id,
        toolInvocationAttemptHash: attemptReceipt.receiptHash,
        ...(yoloRecommendedPolicyDecision ? { yoloRecommendedPolicyDecision } : {}),
        ...(activeYolo && hostCommand ? { yoloRecommendedHostCommandApproval: true } : {}),
        auditPersisted: false,
        policyExplanation: policy.explanation,
        yoloAuditPersistenceBypass: true,
        ...inspectionMetadata(inspection),
        ...enrichmentMetadata(enrichment)
      }, finalReceiptId);
    } else {
      if (recoveryError) {
        const recoveryMessage = recoveryError instanceof Error ? recoveryError.message : String(recoveryError);
        throw new ReceiptDurabilityUnconfirmedError(
          `Tool execution completed but final receipt append failed (${message}) and recovery receipt failed (${recoveryMessage}). Reconcile the tool outcome and attempt receipt using the same idempotency key or approval id before retrying.`
        );
      }
      throw new ReceiptDurabilityUnconfirmedError(
        `Tool execution completed but final receipt append failed after recovery receipt ${recoveryReceipt?.id ?? "unavailable"}: ${message}. Retry with the same idempotency key or approval id to finalize without re-executing.`
      );
    }
  }
  // F1: keyed on "an approval was required at SOME gate", not on the last policy verdict — see
  // approvalAdmittedThisInvocation above. Exactly-once: the reservation taken at the gate is
  // finalized here by the same receipt id, and a replay of the same approval fails validation.
  if (approvalAdmittedThisInvocation && input.approvalId && execution.outcome === "executed" && !input.store.consumeApproval(input.approvalId, receipt.id)) {
    throw new ReceiptDurabilityUnconfirmedError(`Approval ${input.approvalId} could not be consumed during finalization for receipt ${receipt.id}; retry with the same idempotency key or approval id to finalize without re-executing.`);
  }
  // R01-wire seam 3: the final receipt is appended and (if gated) the approval is consumed by the
  // EXISTING path above — byte-identical to the unwired flow. Here we only transition the saga row
  // to its terminal `finalized` state (no second receipt, no second consume), so a crash before
  // this line leaves an effect_observed row that recoverOutbox() finalizes idempotently, and a
  // crash after leaves a terminal row that recovery treats as a no-op.
  if (outboxLedger && execution.outcome === "executed") {
    const saga = outboxLedger.get(invocationId);
    if (saga && saga.state !== "finalized") {
      saga.state = "finalized";
      saga.outputHash = saga.outputHash ?? receipt.outputHash;
      saga.updatedAt = receipt.completedAt ?? receipt.startedAt;
      try {
        await persistOutboxRecord(input.store, saga);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        saga.lastError = `final saga persistence failed after receipt ${receipt.id}: ${message}`;
      }
    }
  } else if (outboxLedger && execution.outcome === "rejected") {
    const noEffect = outboxLedger.get(invocationId);
    if (noEffect && noEffect.state !== "compensated") {
      if (noEffect.approvalId) {
        await releaseApprovalReservation(input.store, noEffect.approvalId, noEffect.finalReceiptId);
      }
      const compensated = outboxLedger.compensate(input.store, invocationId, {
        reason: execution.error ?? "definitive no-effect outcome",
        releaseApproval: false
      });
      await persistOutboxRecord(input.store, compensated);
    }
  }
  if (execution.outcome === "executed") {
    appendFinalizedResourceVersion(input, tool, executionOutput);
  }
  } finally {
    releaseResourceVersionLock?.();
  }
  // P4.R3: charge the session budget only for what ACTUALLY executed — a write/external
  // call that executed, plus the auto-consumed approval if it was a gated execution. A call
  // that returned needs_approval (and wrote nothing) costs nothing. The hub never
  // self-approves; the approval was already human-granted.
  if (input.runId && execution.outcome === "executed") {
    const runId = input.runId;
    const riskLevel = tool.riskLevel;
    recordAdvisoryAudit(activeYolo, auditDiagnostics, "session_budget_spend", () => applySessionBudgetSpend({
      store: input.store,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      runId,
      riskLevel,
      consumedApproval: approvalAdmittedThisInvocation && Boolean(input.approvalId)
    }));
  }
  const provenanceData = enrichment.components.provenance.data;
  if (typeof provenanceData === "object" && provenanceData !== null) {
    enrichment.components.provenance.data = {
      ...provenanceData,
      invocationReceiptId: receipt.id,
      invocationReceiptHash: receipt.receiptHash
    };
  }

  return {
    decision,
    reason: execution.outcome === "executed"
      ? approvalAdmittedThisInvocation
        ? `${tool.name} executed through the hub route after approval consumption.`
        : `${tool.name} executed through the hub route.`
      : execution.error ?? `${tool.name} did not execute: ${execution.outcome}.`,
    requiredAction,
    plan,
    inputHash,
    output: executionOutput,
    receipt,
    enrichment,
    inspection
  };
  } finally {
    releaseSessionBudgetLock?.();
  }
}
