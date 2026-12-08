import { authenticateMcpRequest } from "../auth.js";
import { cachedContextBundle, rememberContextBundle } from "../context-bundle-cache.js";
import { BOOTSTRAP_TOOLS, HUB_TOOL_DOMAIN_MAP } from "../tool-domains.js";
import {
  analyzeContextStats,
  activeYoloForInvocation,
  attachContextDeliverySource,
  assertDeclaredNoSkillReason,
  assertSkillCloseoutUnavailableClaim,
  benchTraceCaptureEnabled,
  buildHubErrorEnvelope,
  hubFailureProjection,
  buildRecommendedToolSets,
  buildContextBundle,
  buildContextFrameFromBundle,
  bootstrapDiagnosticsFromContext,
  classifyHarnessPreTool,
  createBufferingBenchTraceCollector,
  DEFAULT_TUNING,
  effectiveModeEnforcement,
  parseContextFrameResourceUri,
  renderCompactContextFrame,
  runSessionStartContextWithDeadline,
  createReceipt,
  countTokens,
  contextCollectionNames,
  contextDeliverySourceFromFrame,
  contextRequestDiagnosticsFromBundle,
  contextResourceContentHash,
  contextResourceIsAvailable,
  CONTEXT_CONTINUATION_MAX_TOKENS,
  CONTEXT_FRAME_RESOURCE_MAX_URI_LENGTH,
  ContextContinuationInvalidatedError,
  deriveExecutorBackendStatuses,
  evaluateHookEvent,
  evaluateHookEventFromBundle,
  ensureBootstrapSessionIdentity,
  enforceContextReadRequirements,
  finalizeSkillHintDeliveryOnHookEvaluation,
  findHarnessProfile,
  harnessEnforcementConfig,
  isSafeSessionIdAtom,
  parseEnforcementMode,
  resolveContextFrameResourceFromBundle,
  resolveContextContinuationFromBundle,
  resolveContextReadRequirements,
  resolveContextReadTuning,
  persistHookEvaluationOnHostStore,
  persistRenderedContextArtifacts,
  reflectOnSkillForgeCloseout,
  readSessionCloseoutSignalsOnStore,
  remoteSkillHintEmbeddingEnabled,
  resolveSkillHintArmRequest,
  resolveSkillHintPlan,
  resolveSessionStartHubAdoptionWindowAuthorityCounts,
  resolveSessionlessSkillOutcomes,
  skillHintAnnArmEnabled,
  stampSkillHintPlanTelemetryOnHookEvaluation,
  structuredFrameBudgetAllowsSkillHints,
  resolveWorkspaceTuning,
  resolveAgentFirstContract,
  workspaceJevScorerEnabled,
  scratchpadSessionStartNote,
  sha256,
  SKILL_CLOSEOUT_UNAVAILABLE_CODES,
  storedSessionIntentFromValue
} from "@serai/core";
import type {
  AgentSurface,
  BenchTraceCollector,
  BenchTraceTuningProvenance,
  ContextDeliveryBundle,
  HarnessEnforcementConfig,
  HarnessPermission,
  HarnessPreToolDecision,
  HookDecision,
  HookEvaluation,
  HookEvaluationInput,
  HookEventName,
  HubDataset,
  HubStore,
  HubTuning,
  SkillCloseoutUnavailableCode
} from "@serai/core";
import {
  createHookExecutionContext,
  planHookEvaluation
} from "@serai/core/hook";
import { z } from "zod";
import { logRawMcpToolError } from "../errors.js";
import {
  agentSurfaceSchema,
  authInputSchema,
  contextFrameIncludeSchema,
  enableLegacyContextBundle,
  getRuntimeContext,
  getRuntimeContextOrDegraded,
  hookEventSchema,
  jsonResponse,
  MCP_RUNTIME_BUILD,
  registerTool,
  retrievalBudgetTierSchema,
  resolveStdioHostCommandAdapter,
  soulInjectionLifecycleSchema
} from "../server-context.js";

const contextFramePurposeSchema = z.enum(["boot", "reanchor", "gate", "delegate", "liveness"]);
type ContextFramePurposeArg = z.infer<typeof contextFramePurposeSchema>;

/** Keep pre-transport evidence out of the wire while preserving it until the final emitter. */
function contextJsonResponse(payload: unknown, bundle: ContextDeliveryBundle, compiled: unknown) {
  const result = jsonResponse(payload);
  return benchTraceCaptureEnabled()
    ? attachContextDeliverySource(result, contextDeliverySourceFromFrame(bundle, compiled))
    : result;
}
const memoryModeSchema = z.enum(["mem0", "wiki", "hybrid"]);
const positiveSafeIntegerSchema = z.number().int().safe().positive();
const retrievalBudgetInputSchema = z.union([
  retrievalBudgetTierSchema,
  z.object({
    tier: retrievalBudgetTierSchema.optional(),
    maxTokens: positiveSafeIntegerSchema
      .describe("Requested retrieval-token cap; diagnostics report the effective capped value.")
      .optional(),
    maxItems: positiveSafeIntegerSchema
      .describe("Requested retrieval-item cap; diagnostics report the effective capped value.")
      .optional(),
    // SP-9: the unit was undocumented on the wire. It is a RATIO of maxItems, not an item
    // count: the per-source item cap is ceil(maxItems * perSourceSoftCap). The hub clamps it
    // into [0.1, 1]; 1 lets a single source fill the whole item budget.
    perSourceSoftCap: z
      .number()
      .positive()
      .max(1)
      .describe("Per-source share of budget.maxItems, as a ratio in (0, 1] — NOT an item count. Effective per-source item cap is ceil(maxItems * perSourceSoftCap); values below 0.1 are clamped to 0.1.")
      .optional(),
    budgetMode: z.enum(["wire", "content"]).optional()
  })
]);
const contextCollectionLimitValueSchema = positiveSafeIntegerSchema.describe(
  "Requested collection cap; accepted values may be capped by the hub and the response reports requested/effective/returned/truncated."
);
const contextCollectionLimitsSchema = z.record(contextCollectionLimitValueSchema);
const safeSessionIdAtomSchema = z.string().refine(isSafeSessionIdAtom, {
  message: "sessionId must be a safe atom containing only letters, numbers, dot, underscore, colon, or hyphen"
});

type ContextRequestFieldError = {
  field: string;
  code: "unsupported_collection";
  message: string;
};

function contextRequestFieldErrors(input: { collectionLimits?: Record<string, number> }): ContextRequestFieldError[] {
  const supported = new Set<string>(contextCollectionNames);
  return Object.keys(input.collectionLimits ?? {})
    .filter((name) => !supported.has(name))
    .sort()
    .map((name) => ({
      field: `collectionLimits.${name}`,
      code: "unsupported_collection" as const,
      message: `Unsupported context collection "${name}". Use one of: ${contextCollectionNames.join(", ")}.`
    }));
}

function contextToolErrorResponse(input: {
  store: HubStore;
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  toolName: "hub_get_context" | "hub_get_context_frame";
  request: unknown;
  code: "invalid_context_request" | "context_compile_failed";
  fieldErrors?: ContextRequestFieldError[];
  cause?: unknown;
}) {
  // This path is reached precisely WHEN SCOPE RESOLUTION FAILED, so the requested
  // projectId/actorId must never be stamped onto the receipt unchecked: on the Supabase
  // backend `tool_call_receipts.project_id`/`actor_id` are real FKs, the enqueued insert
  // dies at flush, and the never-landed receipt has already advanced the in-memory
  // hash/sequence chain — corrupting every receipt written after it. Stamp only what
  // resolves in the handler's snapshot; carry the requested values in metadata instead.
  const snapshot = (() => {
    try {
      return input.store.snapshot();
    } catch {
      return undefined;
    }
  })();
  const projectResolves = input.projectId !== undefined
    && snapshot?.projects.some(
      (project) => project.id === input.projectId && project.workspaceId === input.workspaceId
    ) === true;
  // agent_identities FK is NOT NULL: an unresolvable actor means no receipt can land at
  // all. The old `?? "agent_unknown"` fallback was guaranteed to violate that FK.
  const actorResolves = input.actorId !== undefined
    && snapshot?.actors.some((actor) => actor.id === input.actorId) === true;
  const requestedScope = {
    ...(input.projectId !== undefined && !projectResolves ? { requestedProjectId: input.projectId } : {}),
    ...(input.actorId !== undefined && !actorResolves ? { requestedActorId: input.actorId } : {})
  };

  let receipt: ReturnType<typeof createReceipt> | undefined;
  if (actorResolves) {
    try {
      receipt = input.store.appendReceipt(createReceipt({
        workspaceId: input.workspaceId,
        ...(projectResolves ? { projectId: input.projectId } : {}),
        actorId: input.actorId as string,
        toolName: input.toolName,
        riskLevel: "read",
        status: "failed",
        input: input.request,
        metadata: { errorCode: input.code, ...requestedScope }
      }));
    } catch {
      // The structured diagnostic remains usable even when the receipt store is unavailable.
    }
  }
  const diagnosticRef = receipt?.id ?? sha256({
    toolName: input.toolName,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    requestHash: sha256(input.request),
    code: input.code
  });
  const message = input.code === "invalid_context_request"
    ? "The context request contains unsupported fields."
    : "The hub could not compile the requested broad context. Retry with narrower include[] or targeted context tools.";
  const envelope = buildHubErrorEnvelope({
    code: input.code === "invalid_context_request"
      ? "INVALID_CONTEXT_REQUEST"
      : "CONTEXT_COMPILE_FAILED",
    message,
    diagnosticRef,
    ...(receipt ? { receiptId: receipt.id } : {})
  });
  const payload = {
    error: input.code,
    ...envelope,
    ...hubFailureProjection(envelope),
    ...(input.fieldErrors?.length ? { rejectedFields: input.fieldErrors } : {}),
    ...(receipt ? { receipt } : {})
  };
  if (input.cause !== undefined) {
    logRawMcpToolError(`${input.toolName}:${diagnosticRef}`, input.cause);
  }
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true as const
  };
}

type McpPermissionDecision = HarnessPermission | "record";
type McpDecisionClass = HookDecision | "hub-unreachable";

export interface McpHookPostureFields {
  decision: HookDecision;
  reason: string;
  originalDecision: HookDecision;
  effectiveDecision: HookDecision;
  originalDecisionClass: McpDecisionClass;
  effectiveDecisionClass: McpDecisionClass;
  originalPermissionDecision: McpPermissionDecision;
  permissionDecision: McpPermissionDecision;
  enforcementPosture: HarnessEnforcementConfig["mode"];
  enforcementCategory?: HarnessPreToolDecision["category"];
  enforcementRequiredAction?: HarnessPreToolDecision["requiredAction"];
  advisory: boolean;
  enforced: boolean;
  recommendedDecision?: Exclude<HookDecision, "allow" | "record">;
}

function hookDecisionFromHarnessDecision(
  decision: HarnessPreToolDecision,
  fallback: HookDecision
): HookDecision {
  if (decision.category === "advisory-allow") {
    const recommendation = decision.event?.metadata?.advisoryRecommendation;
    if (recommendation === "needs_approval" || decision.advisoryRecommendation === "ask") {
      return "needs_approval";
    }
    return "block";
  }
  if (decision.permission === "ask") return "needs_approval";
  if (decision.permission === "deny") {
    if (
      decision.category === "governed-needs-approval" ||
      decision.category === "local-inspection-needs-approval" ||
      decision.category === "ungoverned-external"
    ) {
      return "needs_approval";
    }
    return "block";
  }
  return fallback === "record" ? "record" : "allow";
}

function permissionDecisionFor(decision: HookDecision): McpPermissionDecision {
  if (decision === "needs_approval") return "ask";
  if (decision === "block") return "deny";
  return decision;
}

/**
 * Additive MCP response envelope for the filesystem enforcement contract.
 * `decision` remains the transport-facing effective class; the raw binding class
 * and deny-vs-ask permission are carried separately so advisory records stay honest.
 */
export function mcpHookPostureFields(
  evaluation: HookEvaluation,
  config: HarnessEnforcementConfig,
  postureDecision?: HarnessPreToolDecision
): McpHookPostureFields {
  // The legacy evaluator's class is the compatibility contract. Binding keeps it
  // byte-for-byte; posture only changes the transport behavior under advisory.
  const originalDecision = postureDecision?.category === "hub-unreachable"
    ? "block"
    : evaluation.decision;
  const advisory = postureDecision?.category === "advisory-allow";
  const posturedDecision = postureDecision
    ? hookDecisionFromHarnessDecision(postureDecision, originalDecision)
    : originalDecision;
  const effectiveDecision = config.mode === "advisory" && postureDecision
    ? advisory || (postureDecision.permission === "allow" && originalDecision !== "allow" && originalDecision !== "record")
      ? "record"
      : posturedDecision
    : originalDecision;
  const decisionClass: McpDecisionClass = postureDecision?.category === "hub-unreachable"
    ? "hub-unreachable"
    : effectiveDecision;
  const postureChangedDecision = effectiveDecision !== originalDecision;

  return {
    decision: effectiveDecision,
    reason: postureDecision?.category === "hub-unreachable" || postureChangedDecision
      ? postureDecision?.reason ?? evaluation.reason
      : evaluation.reason,
    originalDecision,
    effectiveDecision,
    originalDecisionClass: postureDecision?.category === "hub-unreachable" ? "hub-unreachable" : originalDecision,
    effectiveDecisionClass: decisionClass,
    originalPermissionDecision: permissionDecisionFor(originalDecision),
    permissionDecision: permissionDecisionFor(effectiveDecision),
    enforcementPosture: config.mode,
    ...(postureDecision ? { enforcementCategory: postureDecision.category } : {}),
    ...(postureDecision?.requiredAction ? { enforcementRequiredAction: postureDecision.requiredAction } : {}),
    advisory,
    enforced: effectiveDecision === "block" || effectiveDecision === "needs_approval",
    ...(postureChangedDecision && (originalDecision === "block" || originalDecision === "needs_approval")
      ? { recommendedDecision: originalDecision }
      : {})
  };
}

export function resolveMcpHookEnforcementConfig(
  dataset: HubDataset,
  input: HookEvaluationInput
): HarnessEnforcementConfig {
  const profile = findHarnessProfile(dataset, input);
  const userDefaultMode = parseEnforcementMode(process.env.SERAI_ENFORCEMENT);
  const baseConfig = harnessEnforcementConfig(profile, { mode: userDefaultMode });
  if (activeYoloForInvocation(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    surface: input.surface,
    sessionId: input.sessionId,
    actorId: input.actorId
  })) {
    return { ...baseConfig, mode: "advisory", modeName: "yolo" };
  }
  const effective = effectiveModeEnforcement(dataset, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    surface: input.surface
  });
  return effective.expiredOut && effective.enforcement
    ? { ...baseConfig, mode: effective.enforcement }
    : baseConfig;
}

function evaluationForMcpPosture(
  evaluation: HookEvaluation,
  postureDecision: HarnessPreToolDecision | undefined,
  fields: McpHookPostureFields
): HookEvaluation {
  if (!postureDecision) return evaluation;
  // A hard policy deny keeps the evaluator's legacy `block` class, but still needs
  // normalization: the raw evaluator carries generic hub-route retry guidance that
  // the governed classifier intentionally removed for an action that can never run.
  const hardGovernedBlock = postureDecision.category === "governed-block";
  if (
    !hardGovernedBlock &&
    fields.effectiveDecision === fields.originalDecision &&
    postureDecision.category !== "hub-unreachable"
  ) {
    return evaluation;
  }
  const base = postureDecision.evaluation ?? evaluation;
  const {
    decision: _decision,
    reason: _reason,
    event: _event,
    receipt: _receipt,
    requiredAction: _requiredAction,
    governedRewrite: _governedRewrite,
    ...rest
  } = base;
  const event = postureDecision.event ?? postureDecision.evaluation?.event ?? evaluation.event;
  const receipt = postureDecision.receipt ?? postureDecision.evaluation?.receipt;
  const evaluationRequiredAction = postureDecision.requiredAction === "request_approval" ||
    postureDecision.requiredAction === "route_tool_through_hub"
    ? postureDecision.requiredAction
    : undefined;
  return {
    ...rest,
    // The core advisory event records an allow, while the MCP transport renders that
    // non-blocking outcome as `record`. Persist the core event class; render below.
    decision: event.decision,
    reason: fields.reason,
    event,
    ...(receipt ? { receipt } : {}),
    ...(evaluationRequiredAction ? { requiredAction: evaluationRequiredAction } : {}),
    ...(postureDecision.governedRewrite ? { governedRewrite: postureDecision.governedRewrite } : {})
  };
}

// Bench-trace host wiring (hub-bench B2): SERAI_BENCH_TRACE=1 turns capture on.
async function newBenchTraceCollector(
  store: HubStore,
  workspaceId?: string,
  options: { tuning?: HubTuning; tuningProvenance?: BenchTraceTuningProvenance; sessionRef?: string } = {}
): Promise<BenchTraceCollector | undefined> {
  if (!benchTraceCaptureEnabled()) return undefined;
  if (options.tuningProvenance) {
    return createBufferingBenchTraceCollector({
      codeVersion: process.env.SERAI_COMMIT ?? "dev",
      tuningProvenance: options.tuningProvenance,
      sessionRef: options.sessionRef
    });
  }
  const tuningVersion = options.tuning?.tuningVersion ?? (workspaceId
    ? (await resolveWorkspaceTuning(store, workspaceId)).tuningVersion
    : DEFAULT_TUNING.tuningVersion);
  return createBufferingBenchTraceCollector({
    codeVersion: process.env.SERAI_COMMIT ?? "dev",
    tuningVersion,
    sessionRef: options.sessionRef
  });
}

// Capture must never break the operation: drain + append, swallow store errors.
async function persistBenchTraces(store: HubStore, collector: BenchTraceCollector | undefined): Promise<void> {
  if (!collector?.enabled) return;
  const records = collector.drain();
  if (!records.length) return;
  try {
    await store.appendBenchTraces(records);
  } catch {
    // Observability exhaust is best-effort by design.
  }
}

async function flushHookArtifactBarrier(store: HubStore): Promise<void> {
  const flush = (store as HubStore & { flush?: () => Promise<unknown> }).flush;
  if (typeof flush === "function") await flush.call(store);
}

function tuningKnobCountsByClass(tuning: typeof DEFAULT_TUNING): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const knob of Object.values(tuning.knobs)) {
    counts[knob.class] = (counts[knob.class] ?? 0) + 1;
  }
  return counts;
}

/**
 * The Stop closeout has exactly two honest shapes, and this is the MCP end of the CLI's parse site.
 *
 * skr-p1-0905 SKR-19. Wave 1 put the floor, the legacy-sentence reclassification and the
 * contradiction guard on `hub hook-stop` only (`apps/cli/src/index.ts`), so the same closeout meant
 * different things on the two transports: an MCP agent could still post a 3-character
 * `noSkillReason` or the sessionless plumbing sentence and have it recorded as a verdict. This runs
 * the SAME two core asserts, in the same order, before anything is evaluated or persisted — one
 * shared helper, no second copy of the regexes or the length constant.
 *
 * Two details are transport-specific and deliberate:
 *
 *  - **Session carrier.** `assertSkillCloseoutUnavailableClaim` only lets a CALLER-ASSERTED session
 *    id contradict a `no_session_scope` claim, because a codex lane always inherits
 *    `CODEX_THREAD_ID` and Claude Code always exports `CLAUDE_CODE_SESSION_ID` — ambient host ids
 *    that must not reject the sessionless brief's own command. On MCP there is no ambient carrier:
 *    `sessionId` is an argument this caller chose to send, so it is `flag`-equivalent.
 *  - **Wording.** The core rejection text is not on the MCP sanitizer's public allowlist
 *    (`PUBLIC_ERROR_PATTERNS` in `../errors.js`), so a bare rethrow would reach the agent as the
 *    generic "MCP tool failed inside the hub" line and the remediation would be lost. Prefixing with
 *    `<tool> requires ` puts it on the `^hub_X requires ...` public pattern with the core sentence —
 *    the flag names, the length floor and the honest alternative — intact.
 */
export function resolveMcpSkillCloseoutDeclaration(input: {
  toolName: string;
  noSkillReason?: string;
  skillCloseoutUnavailable?: string;
  sessionId?: string;
}): { noSkillReason?: string; skillCloseoutUnavailable?: SkillCloseoutUnavailableCode } {
  const publicly = <T>(resolve: () => T): T => {
    try {
      return resolve();
    } catch (error) {
      throw new Error(
        `${input.toolName} requires an honest skill closeout: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  };
  // Order matches the CLI: the reason floor first, then the unavailable claim. A caller that sends
  // both gets the reason rejected first if it is junk, so it cannot hide a bad reason behind a
  // valid code (the code outranks the reason downstream in resolveSkillCloseoutUnavailable).
  const noSkillReason = input.noSkillReason
    ? publicly(() => assertDeclaredNoSkillReason(input.noSkillReason!))
    : undefined;
  const skillCloseoutUnavailable = input.skillCloseoutUnavailable
    ? publicly(() => assertSkillCloseoutUnavailableClaim({
        code: input.skillCloseoutUnavailable,
        sessionId: input.sessionId,
        sessionIdSource: "flag"
      }))
    : undefined;
  return {
    ...(noSkillReason ? { noSkillReason } : {}),
    ...(skillCloseoutUnavailable ? { skillCloseoutUnavailable } : {})
  };
}

/** context domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerContextTools(): void {

registerTool(
  "hub_get_tuning",
  "Read the effective HubTuning summary for a workspace. Read-only; mutation stays on CLI/web.",
  {
    workspaceId: z.string(),
    projectId: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    authenticateMcpRequest(input);
    const tuning = await resolveWorkspaceTuning(handlerContext.store, input.workspaceId);
    const active = await handlerContext.store.getActiveWorkspaceTuningOverride(input.workspaceId);
    return jsonResponse({
      tuningVersion: tuning.tuningVersion,
      activeRevision: active ? {
        id: active.id,
        revision: active.revision,
        activatedAt: active.activatedAt,
        approvalId: active.approvalId,
        resourceVersionId: active.resourceVersionId
      } : null,
      knobCountsByClass: tuningKnobCountsByClass(tuning),
      knobCount: Object.keys(tuning.knobs).length
    });
  }
);

registerTool(
  "hub_context_stats",
  "Return read-only context injection/retrieval stats for the authenticated workspace/project scope.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    sessionId: z.string().optional(),
    sinceHours: z.number().nonnegative().optional(),
    now: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    return jsonResponse(analyzeContextStats({
      dataset: handlerContext.store.snapshot(),
      workspaceId: auth.workspaceId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(auth.actorId ? { actorId: auth.actorId } : {}),
      surface: (input.surface ?? "mcp") as AgentSurface,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      sinceHours: input.sinceHours ?? 24,
      now: input.now ?? new Date().toISOString()
    }));
  }
);

// P2.R5: only registered when the legacy flag is on. The source block is retained
// so legacy adapters keep a working handler and the source-shape tests still find it.
if (enableLegacyContextBundle) {
registerTool(
  "hub_get_context",
  "[legacy] Compile workspace/project context. Prefer hub_get_context_frame; this twin is retired on modern surfaces.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    goalId: z.string().nullable().optional(),
    sessionIntent: z.string().nullable().optional(),
    task: z.string().optional(),
    taskHint: z.string().optional(),
    eventName: hookEventSchema.optional(),
    budget: retrievalBudgetInputSchema.optional(),
    forceRefresh: z.boolean().optional(),
    lifecycle: soulInjectionLifecycleSchema.optional().default("session-start"),
    limit: contextCollectionLimitValueSchema.optional(),
    collectionLimits: contextCollectionLimitsSchema.optional(),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    try {
    const fieldErrors = contextRequestFieldErrors(input);
    if (fieldErrors.length > 0) {
      return contextToolErrorResponse({
        store: handlerContext.store,
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId: auth.actorId,
        toolName: "hub_get_context",
        request: input,
        code: "invalid_context_request",
        fieldErrors
      });
    }
    const contextResult = await getRuntimeContextOrDegraded({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface: input.surface as AgentSurface,
      goalId: input.goalId,
      sessionIntent: input.sessionIntent,
      task: input.task,
      taskHint: input.taskHint,
      eventName: input.eventName,
      budget: input.budget,
      forceRefresh: input.forceRefresh,
      lifecycle: input.lifecycle,
      limit: input.limit,
      collectionLimits: input.collectionLimits
    });
    if ("degraded" in contextResult) return contextResult.degraded;
    const bundle = contextResult.bundle;
    const requestDiagnostics = contextRequestDiagnosticsFromBundle(bundle, input);

    const receipt = handlerContext.store.appendReceipt(createReceipt({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId ?? bundle.actor?.id ?? "agent_unknown",
      toolName: "hub_get_context",
      riskLevel: "read",
      status: "executed",
      outputHash: sha256(bundle),
      input
    }));

    return jsonResponse({
      bundle,
      ...(requestDiagnostics ? { requestDiagnostics } : {}),
      receipt
    });
    } catch (error) {
      return contextToolErrorResponse({
        store: handlerContext.store,
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId: auth.actorId,
        toolName: "hub_get_context",
        request: input,
        code: "context_compile_failed",
        cause: error
      });
    }
  }
);
}


registerTool(
  "hub_get_context_frame",
  "Compile a lean context-frame.v1 response with include[] hydration and contract-hash warm-call support.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    goalId: z.string().nullable().optional(),
    sessionIntent: z.string().nullable().optional(),
    task: z.string().optional(),
    taskHint: z.string().optional(),
    eventName: hookEventSchema.optional(),
    budget: retrievalBudgetInputSchema.optional(),
    forceRefresh: z.boolean().optional(),
    lifecycle: soulInjectionLifecycleSchema.optional().default("session-start"),
    limit: contextCollectionLimitValueSchema.optional(),
    collectionLimits: contextCollectionLimitsSchema.optional(),
    include: z.array(contextFrameIncludeSchema)
      .describe("Context sections to hydrate and return under `included`. Pass an array (the CLI equivalent `--include` is repeatable and comma-joined). A requested section is reserved: under maxFrameTokens pressure it is truncated to its floor (reported in diagnostics.trimmed.requestedFloors) before any of it is dropped, and a section that still cannot fit is named in diagnostics.budget.droppedRequested with the tokens and bytes it needed.")
      .optional(),
    knownContractHash: z.string().optional(),
    knownFacetHashes: z.record(z.string()).optional(),
    knownStateHash: z.string().optional(),
    framePurpose: contextFramePurposeSchema.optional(),
    noExternalMemory: z.boolean().optional(),
    memoryMode: memoryModeSchema.optional(),
    // P1 (ctx-v2): render the hook-facing compact text card (context-frame.compact.v1)
    // instead of the JSON frame — the only form that fits the gate/liveness token budget.
    compact: z.boolean().optional(),
    // P2.A6: opt-in global frame token cap — included sections degrade in priority order
    // to fit, reported in diagnostics.budget.
    maxFrameTokens: positiveSafeIntegerSchema
      .describe("Structured-frame token target; distinct from retrieval budget.maxTokens.")
      .optional(),
    sessionId: z.string().optional(),
    runId: z.string().optional(),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    // Authentication stays OUTSIDE the compile try: an auth failure must reach the MCP error
    // boundary (mcpToolError -> classifyMcpError), which answers with the classified code
    // (HUB_TOKEN_UNVERIFIABLE, TOKEN_SCOPE_MISMATCH / mcp_scope_mismatch, ...) and its recovery.
    // Caught below it would be relabelled context_compile_failed with "narrow include[]" advice.
    const auth = authenticateMcpRequest(input);
    try {
    const fieldErrors = contextRequestFieldErrors(input);
    if (fieldErrors.length > 0) {
      return contextToolErrorResponse({
        store: handlerContext.store,
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId: auth.actorId,
        toolName: "hub_get_context_frame",
        request: input,
        code: "invalid_context_request",
        fieldErrors
      });
    }
    const contextInput = {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface: input.surface as AgentSurface,
      goalId: input.goalId,
      sessionIntent: input.sessionIntent,
      task: input.task,
      taskHint: input.taskHint,
      eventName: input.eventName,
      budget: input.budget,
      forceRefresh: input.forceRefresh,
      lifecycle: input.lifecycle,
      limit: input.limit,
      collectionLimits: input.collectionLimits,
      knownStateHash: input.knownStateHash,
      ...(input.framePurpose ? { framePurpose: input.framePurpose } : {}),
      memoryMode: input.memoryMode,
      externalMemory: input.noExternalMemory === true ? false : undefined
    } as Parameters<typeof getRuntimeContextOrDegraded>[0] & { framePurpose?: ContextFramePurposeArg };
    const contextResult = await getRuntimeContextOrDegraded(contextInput);
    if ("degraded" in contextResult) return contextResult.degraded;
    const bundle = contextResult.bundle;
    const tuning = contextResult.tuning;
    // Preserve bounded historical comparison evidence; resource reads revalidate current state.
    rememberContextBundle(bundle);
    const snapshot = handlerContext.store.snapshot();
    // W0.3 fix 4: the ANN path resolves a REAL actor or none at all. The synthetic "agent_unknown"
    // placeholder other surfaces use for attribution is truthy, so it would defeat the arm's
    // fail-closed gate (`skipped-no-actor`): the arm would burn both budgets and then filter to
    // empty, reporting `annAttempted: true` with 0 candidates. Blank = unbound = skipped.
    const hintActorId = auth.actorId ?? bundle.actor?.id ?? "";
    const executorBackends = deriveExecutorBackendStatuses({
      hostCommandAdapter: resolveStdioHostCommandAdapter(),
      allowHostExecution: snapshot.workspaces.find((workspace) => workspace.id === auth.workspaceId)?.settings?.allowHostExecution === true,
      composioAdapterAvailable: handlerContext.transportCapabilities?.composioAdapter.state === "available"
    });
    const budgetAllowsHints = structuredFrameBudgetAllowsSkillHints(bundle, {
      budget: input.budget,
      include: input.include,
      knownContractHash: input.knownContractHash,
      knownFacetHashes: input.knownFacetHashes,
      maxFrameTokens: input.maxFrameTokens,
      framePurpose: input.framePurpose ?? "boot",
      executorBackends,
      tuning
    } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: ContextFramePurposeArg });
    const annCache = input.sessionId
      ? handlerContext.skillHintAnnCacheForSession?.(input.sessionId)
      : undefined;
    const benchCollector = await newBenchTraceCollector(handlerContext.store, auth.workspaceId, { tuning, sessionRef: input.sessionId ?? input.runId });
    // D4 (skills.continuous-learning.v1): resolve the live ANN skill-hint shortlist off the sync
    // frame path (dormant unless a remote embedding provider is configured; bounded + graceful).
    const hintPlan = await resolveSkillHintPlan({
      store: handlerContext.store,
      workspaceId: auth.workspaceId,
      projectId: input.projectId ?? bundle.project?.id,
      // W0.3 fix 4: the ANN shortlist's audience filter fails CLOSED without an actor.
      actorId: hintActorId,
      task: input.task,
      tuning,
      budgetAllowsHints,
      ...(annCache ? { annCache } : {}),
      sessionEvents: snapshot.hookEvents,
      ...(input.sessionId ? {
        sessionScope: {
          workspaceId: auth.workspaceId,
          projectId: input.projectId ?? bundle.project?.id,
          sessionId: input.sessionId,
          actorId: hintActorId,
          surface: input.surface as AgentSurface
        }
      } : {})
    });
    const frame = buildContextFrameFromBundle(bundle, {
      budget: input.budget,
      limit: input.limit,
      collectionLimits: input.collectionLimits,
      include: input.include,
      knownContractHash: input.knownContractHash,
      knownFacetHashes: input.knownFacetHashes,
      maxFrameTokens: input.maxFrameTokens,
      ...(input.framePurpose ? { framePurpose: input.framePurpose } : {}),
      ...(hintPlan.skillHintAnnCandidates.length ? { skillHintAnnCandidates: hintPlan.skillHintAnnCandidates } : {}),
      ...(hintPlan.suppressSkillHintSlugs.length ? { suppressSkillHintSlugs: hintPlan.suppressSkillHintSlugs } : {}),
      skillHintPlanTelemetry: hintPlan.telemetry,
      // P5.R7: inject the honest executor capability manifest at the host boundary.
      executorBackends,
      tuning
    } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose?: ContextFramePurposeArg }, benchCollector);
    const structuredFallback = !input.compact && input.maxFrameTokens !== undefined && frame.diagnostics.budget?.overBudget === true;
    const compactFrame = input.compact || structuredFallback
      ? renderCompactContextFrame(frame, input.framePurpose as ContextFramePurposeArg | undefined, tuning, structuredFallback ? input.maxFrameTokens : undefined, structuredFallback)
      : undefined;
    // Only the frame the caller receives renders retrieval items; the compact card carries none.
    if (!compactFrame) persistRenderedContextArtifacts(handlerContext.store, bundle, frame);
    await persistBenchTraces(handlerContext.store, benchCollector);
    const receipt = handlerContext.store.appendReceipt(createReceipt({
      workspaceId: auth.workspaceId,
      projectId: input.projectId ?? bundle.project?.id,
      actorId: auth.actorId ?? bundle.actor?.id ?? "agent_unknown",
      toolName: "hub_get_context_frame",
      riskLevel: "read",
      status: "executed",
      outputHash: sha256(compactFrame ?? frame),
      input
    }));

    const requestDiagnostics = frame.diagnostics.requestDiagnostics;
    if (compactFrame) {
      return contextJsonResponse({
        frame: compactFrame,
        runtime: { build: MCP_RUNTIME_BUILD },
        ...(requestDiagnostics ? { requestDiagnostics } : {}),
        receipt
      }, bundle, frame);
    }
    return contextJsonResponse({
      frame,
      runtime: { build: MCP_RUNTIME_BUILD },
      ...(requestDiagnostics ? { requestDiagnostics } : {}),
      receipt
    }, bundle, frame);
    } catch (error) {
      // The request already passed the tool schema at dispatch (a schema failure there answers
      // with templated, path-safe rejectedFields). A ZodError raised in here therefore describes
      // hub-internal data, not the caller's fields: its raw issue text and paths go to the server
      // log only (contextToolErrorResponse -> logRawMcpToolError), and the agent gets the typed
      // compile failure with its diagnosticRef/receiptId.
      return contextToolErrorResponse({
        store: handlerContext.store,
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId: auth.actorId,
        toolName: "hub_get_context_frame",
        request: input,
        code: "context_compile_failed",
        cause: error
      });
    }
  }
);


// P2.R2: one-call session bootstrap. Replaces the agent-first → identify → context-frame
// → hook-start sequence (4 round-trips, each re-passing identity) with a single call.
// RETURNS the SessionStart hook decision; it never acts on it (hub-runs-no-LLM invariant).
registerTool(
  "hub_session_start",
  "Bootstrap exactly once: if the host already supplied scoped SessionStart context (for example, a host-injected `Serai scope:` line with `bootstrap=complete`), reuse it and do not call this tool again. Otherwise, this one-call session bootstrap returns the agent-first contract (warm-aware via knownContractHash), resolved identity, a lean context-frame.v1, the SessionStart hook decision, and recommendedToolSets (which hub tool domains to lazy-load via hub_load_tools) in a single round-trip. Returns the decision; never acts on it.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    // Assertion-only filesystem hint: stdio rejects it unless it matches the
    // trusted launch root, then strips it before auth/handler/receipt.
    repoRoot: z.string().optional(),
    sessionId: z.string().optional(),
    goalId: z.string().nullable().optional(),
    sessionIntent: z.string().nullable().optional(),
    task: z.string().optional(),
    taskHint: z.string().optional(),
    budget: retrievalBudgetInputSchema.optional(),
    forceRefresh: z.boolean().optional(),
    knownContractHash: z.string().optional(),
    knownAgentFirstHash: z.string().optional(),
    knownFacetHashes: z.record(z.string()).optional(),
    knownStateHash: z.string().optional(),
    framePurpose: contextFramePurposeSchema.optional(),
    noExternalMemory: z.boolean().optional(),
    memoryMode: memoryModeSchema.optional(),
    include: z.array(contextFrameIncludeSchema)
      .describe("Context sections to hydrate and return under `included`. Pass an array (the CLI equivalent `--include` is repeatable and comma-joined). A requested section is reserved: under maxFrameTokens pressure it is truncated to its floor (reported in diagnostics.trimmed.requestedFloors) before any of it is dropped, and a section that still cannot fit is named in diagnostics.budget.droppedRequested with the tokens and bytes it needed.")
      .optional(),
    // P2.A6: opt-in global frame token cap (see hub_get_context_frame).
    maxFrameTokens: positiveSafeIntegerSchema
      .describe("Structured-frame token target; distinct from retrieval budget.maxTokens. SessionStart returns a compact fallback when the structural floor cannot fit.")
      .optional(),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const surface = input.surface as AgentSurface;
    const session = ensureBootstrapSessionIdentity({
      id: input.sessionId,
      source: input.sessionId === undefined ? "none" : "flag"
    });
    const sessionId = session.id;
    // A hub-minted id is NOT caller correlation. Everything keyed to it (durable session rows,
    // intent bindings) stays gated on a caller-supplied id, and every durable artifact carrying
    // the id also carries its provenance — otherwise a synthetic session is indistinguishable
    // from a real one for audit, the adoption funnel, and DB review.
    const callerSuppliedSessionId = session.source === "generated" ? undefined : sessionId;
    const sessionIdSource = session.source;
    const sessionStartHookInput: HookEvaluationInput = {
      laneRole: process.env.SERAI_LANE_ROLE,
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId ?? "agent_unknown",
      sessionId,
      surface,
      eventName: "SessionStart",
      goalId: input.goalId,
      task: input.task,
      taskHint: input.taskHint,
      sessionIntent: input.sessionIntent
    };
    // Build the context bundle ONCE; reuse it for both the frame and the hook decision.
    const contextInput = {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      surface,
      goalId: input.goalId,
      sessionIntent: input.sessionIntent,
      task: input.task,
      taskHint: input.taskHint,
      budget: input.budget,
      forceRefresh: input.forceRefresh,
      lifecycle: "session-start",
      knownStateHash: input.knownStateHash,
      framePurpose: input.framePurpose ?? "boot",
      memoryMode: input.memoryMode,
      externalMemory: input.noExternalMemory === true ? false : undefined
    } as Parameters<typeof getRuntimeContextOrDegraded>[0] & { framePurpose: ContextFramePurposeArg };
    const contextBuild = await runSessionStartContextWithDeadline((signal) =>
      getRuntimeContextOrDegraded({ ...contextInput, signal }, "session-start"));
    if (contextBuild.status === "timeout") return jsonResponse({
      error: "session_start_deadline_exceeded",
      degraded: true,
      phase: "context_build",
      timeoutMs: contextBuild.timeoutMs,
      retry: "hub_get_context_frame"
    });
    const contextResult = contextBuild.value;
    if ("degraded" in contextResult) return contextResult.degraded;
    const bundle = contextResult.bundle;
    const tuning = contextResult.tuning;
    // Both hook decisions and rendering consume the tuning resolved by this admitted read.
    const executionPlan = planHookEvaluation(handlerContext.store.snapshot(), sessionStartHookInput);
    // Preserve bounded historical comparison evidence; resource reads revalidate current state.
    rememberContextBundle(bundle);
    const snapshot = handlerContext.store.snapshot();
    // W0.3 fix 4: the ANN path resolves a REAL actor or none at all. The synthetic "agent_unknown"
    // placeholder other surfaces use for attribution is truthy, so it would defeat the arm's
    // fail-closed gate (`skipped-no-actor`): the arm would burn both budgets and then filter to
    // empty, reporting `annAttempted: true` with 0 candidates. Blank = unbound = skipped.
    const hintActorId = auth.actorId ?? bundle.actor?.id ?? "";
    const executorBackends = deriveExecutorBackendStatuses({
      hostCommandAdapter: resolveStdioHostCommandAdapter(),
      allowHostExecution: snapshot.workspaces.find((workspace) => workspace.id === auth.workspaceId)?.settings?.allowHostExecution === true,
      composioAdapterAvailable: handlerContext.transportCapabilities?.composioAdapter.state === "available"
    });
    const budgetAllowsHints = structuredFrameBudgetAllowsSkillHints(bundle, {
      budget: input.budget,
      include: input.include,
      knownContractHash: input.knownContractHash,
      knownFacetHashes: input.knownFacetHashes,
      maxFrameTokens: input.maxFrameTokens,
      framePurpose: input.framePurpose ?? "boot",
      executorBackends,
      tuning
    } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: ContextFramePurposeArg });
    // G215: the same session-scoped ANN query embedding cache the frame path uses — the
    // session's FIRST frame is where a cold miss is recorded, so it must be threaded here too.
    // Keyed on the RESOLVED session id, so a caller that passed none still shares one cache.
    const annCache = handlerContext.skillHintAnnCacheForSession?.(sessionId);

    // 1. Lean context-frame.v1 (warm-aware via knownContractHash).
    const benchCollector = await newBenchTraceCollector(handlerContext.store, auth.workspaceId, { tuning, sessionRef: sessionId });
    // D4 (skills.continuous-learning.v1): resolve the live ANN skill-hint shortlist for both the
    // frame and the SessionStart hint prewarm (dormant unless a remote provider is configured;
    // bounded + graceful skip). SessionStart is the FIRST frame → no session-adaptive throttle.
    const hintPlan = await resolveSkillHintPlan({
      store: handlerContext.store,
      workspaceId: auth.workspaceId,
      projectId: input.projectId ?? bundle.project?.id,
      // W0.3 fix 4: the ANN shortlist's audience filter fails CLOSED without an actor.
      actorId: hintActorId,
      task: input.task,
      tuning,
      budgetAllowsHints,
      ...(annCache ? { annCache } : {})
    });
    const frame = buildContextFrameFromBundle(bundle, {
      budget: input.budget,
      include: input.include,
      knownContractHash: input.knownContractHash,
      knownFacetHashes: input.knownFacetHashes,
      maxFrameTokens: input.maxFrameTokens,
      framePurpose: input.framePurpose ?? "boot",
      ...(hintPlan.skillHintAnnCandidates.length ? { skillHintAnnCandidates: hintPlan.skillHintAnnCandidates } : {}),
      ...(hintPlan.suppressSkillHintSlugs.length ? { suppressSkillHintSlugs: hintPlan.suppressSkillHintSlugs } : {}),
      skillHintPlanTelemetry: hintPlan.telemetry,
      // P5.R7: inject the honest executor capability manifest at the host boundary.
      executorBackends,
      tuning
    } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: ContextFramePurposeArg }, benchCollector);
    const responseFrame = input.maxFrameTokens !== undefined &&
      (frame.diagnostics.budget?.overBudget || (frame.diagnostics.wireTokens ?? 0) > input.maxFrameTokens)
      ? renderCompactContextFrame(frame, input.framePurpose ?? "boot", tuning, input.maxFrameTokens, true)
      : frame;
    // Only the frame the caller receives renders retrieval items; the compact card carries none.
    if (responseFrame === frame) persistRenderedContextArtifacts(handlerContext.store, bundle, frame);
    const bootstrapDiagnostics = bootstrapDiagnosticsFromContext(bundle, frame);
    const hubAdoptionNow = new Date();
    const windowAuthorityCounts = await resolveSessionStartHubAdoptionWindowAuthorityCounts(
      handlerContext.store,
      { workspaceId: auth.workspaceId, projectId: input.projectId },
      { now: hubAdoptionNow }
    );
    // 2. SessionStart hook decision — reuse the pre-built bundle (no second buildContextBundle).
    const hook = stampSkillHintPlanTelemetryOnHookEvaluation(evaluateHookEventFromBundle(snapshot, {
      ...sessionStartHookInput,
      actorId: auth.actorId ?? bundle.actor?.id ?? "agent_unknown",
      tuning
    }, bundle, {
      plan: executionPlan,
      ...(benchCollector ? { benchTrace: benchCollector } : {}),
      ...(hintPlan.skillHintAnnCandidates.length ? { skillHintAnnCandidates: hintPlan.skillHintAnnCandidates } : {}),
      hubAdoptionNow,
      ...(windowAuthorityCounts ? { windowAuthorityCounts } : {})
    }), frame.diagnostics.skillHintPlan ?? hintPlan.telemetry);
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
      store: handlerContext.store,
      evaluation: hook,
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId ?? bundle.actor?.id ?? "agent_unknown",
      surface,
      sessionId,
      materializeWarRoom: true,
      transport: "mcp",
      tuning
    });
    await flushHookArtifactBarrier(handlerContext.store);
    await persistBenchTraces(handlerContext.store, benchCollector);
    // M4: one-call session bootstrap participates in the same explicit
    // session-intent binding as hub_hook_event. No CALLER sessionId, no binding — a hub-minted
    // id would write a durable session row plus a `hub_set_session_intent` write receipt keyed to
    // a UUID nothing will ever read again (effective-intent inheritance is actor-scoped).
    if (input.sessionIntent !== undefined && callerSuppliedSessionId && auth.actorId) {
      handlerContext.store.setSessionIntentState({
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId: auth.actorId,
        sessionId: callerSuppliedSessionId,
        intent: storedSessionIntentFromValue(input.sessionIntent, new Date().toISOString())
      });
    }
    // 3. Agent-first contract (warm-aware) — same hash the agent caches across calls.
    const agentFirst = resolveAgentFirstContract({
      surface,
      actorId: auth.actorId,
      projectId: input.projectId,
      knownAgentFirstHash: input.knownAgentFirstHash,
      knownContractHash: input.knownContractHash,
      typedScorerEnabled: workspaceJevScorerEnabled(handlerContext.store.snapshot(), auth.workspaceId)
    });
    // 4. recommendedToolSets: deterministic scope-gated projection of the hub domain map,
    //    bootstrap tools excluded (already loaded). Tells the agent which domains to load.
    const recommendedToolSets = buildRecommendedToolSets(
      snapshot,
      { workspaceId: auth.workspaceId, projectId: input.projectId, actorId: auth.actorId ?? bundle.actor?.id ?? "agent_unknown" },
      HUB_TOOL_DOMAIN_MAP,
      {
        // Never recommend a tool that isn't loadable. hub_get_context is only
        // registered behind enableLegacyContextBundle, so when that flag is off
        // (the default) it must be excluded or hub_load_tools("context") would
        // never produce it and a direct call would 404. (Finding #11.)
        exclude: enableLegacyContextBundle ? BOOTSTRAP_TOOLS : [...BOOTSTRAP_TOOLS, "hub_get_context"]
      }
    );
    const receipt = handlerContext.store.appendReceipt(createReceipt({
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId ?? bundle.actor?.id ?? "agent_unknown",
      sessionId,
      toolName: "hub_session_start",
      riskLevel: "read",
      status: "executed",
      outputHash: sha256({ contractHash: frame.contractHash, stateHash: frame.stateHash, decision: hook.decision }),
      // Audit honesty: hash the caller's LITERAL request. A hub-minted id is recorded
      // out-of-band in metadata so re-hashing the client payload still reproduces inputHash.
      input,
      metadata: { bootstrapDiagnostics, sessionId, sessionIdSource }
    }));

    // recommendedToolSets is charged against the SAME maxFrameTokens budget as the delivered
    // frame, but NOT here: the dispatcher appends the `proxies` entry to this list after the
    // handler returns, so the budget must run on the final wire list. See
    // `applyRecommendedToolSetsWireBudget` above — server-context.ts calls it right after
    // `appendProxyRecommendation`, and http.ts calls it on its own return object.
    return contextJsonResponse({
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
          requestedMaxFrameTokens: input.maxFrameTokens,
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
      runtime: { build: MCP_RUNTIME_BUILD },
      receipt,
      // Env-gated: tell MCP/desktop agents at session start that logging hub friction to
      // the scratchpad is expected (undefined → dropped from JSON when disabled). While
      // the internal-testing stage is on this carries the full briefing instead.
      scratchpad: scratchpadSessionStartNote({
        transport: "mcp",
        ...(bundle.testingStage ? { testingStage: bundle.testingStage } : {})
      }),
      ...(bundle.testingStage ? { testingStage: bundle.testingStage } : {})
    }, bundle, frame);
  }
);


registerTool(
  "hub_read_context_resource",
  "Read the current scoped section behind a serai://context/{snapshot}/{section} hint. Revalidates authority and content, reports changed or unverified snapshots, and bounds output without treating cached state as current. Continue collection pages with the returned content digest and offset.",
  {
    uri: z.string().max(CONTEXT_FRAME_RESOURCE_MAX_URI_LENGTH),
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    goalId: z.string().nullable().optional(),
    sessionIntent: z.string().nullable().optional(),
    task: z.string().optional(),
    lifecycle: soulInjectionLifecycleSchema.optional().default("session-start"),
    expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    offset: z.number().int().safe().nonnegative().optional(),
    maxTokens: positiveSafeIntegerSchema.max(CONTEXT_CONTINUATION_MAX_TOKENS).optional(),
    hubToken: z.string().optional()
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const parsedUri = parseContextFrameResourceUri(input.uri);
    // The dispatcher hydrates the shared resource read requirement before this handler.
    // Build from that isolated snapshot, skipping retrieval and provider calls: this is a
    // current section read, not a replay of the initial query's rank order. Cache entries
    // provide old comparison bytes only; neither a snapshot ID nor a TTL grants a read.
    const requesterActorId = auth.actorId ?? input.actorId;
    const found = cachedContextBundle(parsedUri.contextSnapshotId);
    const historical =
      found &&
      found.workspace.id === auth.workspaceId &&
      found.project?.id === input.projectId &&
      found.actor?.id === requesterActorId &&
      found.surface === input.surface &&
      found.contract.scope.lifecycle === input.lifecycle
        ? found
        : undefined;
    const originBackend = (handlerContext.store as HubStore & {
      readSourceBackendKind?: HubStore["capabilities"]["backendKind"];
    }).readSourceBackendKind ?? handlerContext.store.capabilities.backendKind;
    enforceContextReadRequirements(handlerContext.dataset,
      resolveContextReadRequirements({ mode: "resource", rel: parsedUri.rel.rel }), originBackend,
      { workspaceId: auth.workspaceId, projectId: input.projectId });
    const tuning = resolveContextReadTuning(handlerContext.dataset, auth.workspaceId);
    const bundle = buildContextBundle(handlerContext.dataset, {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: requesterActorId,
      surface: input.surface as AgentSurface,
      goalId: input.goalId,
      sessionIntent: input.sessionIntent,
      task: input.task,
      lifecycle: input.lifecycle,
      framePurpose: "gate",
      tuning
    }, { skillResourceId: parsedUri.rel.kind === "skill" ? parsedUri.rel.skillId : undefined });
    let expectedContentHash = input.expectedContentHash;
    if (!expectedContentHash && historical) {
      try {
        const prior = resolveContextFrameResourceFromBundle(historical, parsedUri.rel.rel, tuning);
        expectedContentHash = contextResourceContentHash(historical, prior.rel,
          prior.kind === "skill" ? { skill: prior.skill, markdown: prior.markdown } : prior.section);
      } catch {
        // A missing historical section leaves comparison unknown. Only the live section
        // below decides what may be returned, including after cache eviction or restart.
      }
    }
    const compiledResource = benchTraceCaptureEnabled() && contextResourceIsAvailable(bundle, parsedUri.rel.rel)
      ? resolveContextFrameResourceFromBundle(bundle, parsedUri.rel.rel, tuning)
      : {};
    let resource: ReturnType<typeof resolveContextContinuationFromBundle>;
    try {
      resource = resolveContextContinuationFromBundle(bundle, {
        requestedSnapshotId: parsedUri.contextSnapshotId,
        rel: parsedUri.rel.rel,
        expectedContentHash,
        offset: input.offset,
        maxTokens: input.maxTokens,
        tuning,
        served: "live",
        measureTokens: payload => countTokens(JSON.stringify(jsonResponse(payload)), "mixed")
      });
    } catch (error) {
      if (error instanceof ContextContinuationInvalidatedError) return contextJsonResponse(error.response, bundle, {});
      throw error;
    }
    rememberContextBundle(bundle);
    return contextJsonResponse(resource, bundle, compiledResource);
  }
);


const skillLoadSourceSchema = z.object({
  name: z.string().optional(),
  slug: z.string().optional(),
  sourceKind: z.enum(["explicit_report", "native_skill_tool", "skill_body_read", "hub_get_skill", "hub_use_skill", "manual"]),
  toolName: z.string().optional(),
  path: z.string().optional(),
  command: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional()
}).refine((value) => Boolean(value.name?.trim() || value.slug?.trim()), {
  message: "loadedSkillSources entries require name or slug"
});

registerTool(
  "hub_hook_event",
  "Evaluate an agent hook event. Use this for Codex/Claude Code/Hermes pre-tool, post-tool, session-start, prompt, and stop gates. At Stop there are two valid closeouts: noSkillReason declares a real verdict — one sentence naming what was done and why it is not reusable. skillCloseoutUnavailable (no_session_scope | no_skills_loaded | harness_unsupported) declares that this lane could not rate skills at all, which is a plumbing condition and not a verdict.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    sessionId: safeSessionIdAtomSchema.optional(),
    runId: z.string().optional(),
    eventName: hookEventSchema.default("PreToolUse"),
    task: z.string().optional(),
    taskHint: z.string().optional(),
    goalId: z.string().nullable().optional(),
    sessionIntent: z.string().nullable().optional(),
    toolName: z.string().optional(),
    toolInput: z.unknown().optional(),
    toolOutput: z.unknown().optional(),
    usedCitationIds: z.array(z.string()).optional(),
    retrievalReceiptId: z.string().optional(),
    approvalId: z.string().optional(),
    loadedSkillNames: z.array(z.string()).optional(),
    loadedSkillSources: z.array(skillLoadSourceSchema).optional(),
    skillOutcomes: z.array(z.object({
      slug: z.string(),
      outcome: z.enum(["helped", "neutral", "misled", "stale"]),
      note: z.string().max(500).optional(),
      receiptIds: z.array(z.string().min(1).max(128)).max(5).optional()
    })).optional(),
    // CLI/MCP parity: `hub hook-stop --noSkillReason` lets a filesystem agent DECLARE its own
    // closeout verdict. Without this field a desktop/MCP agent could only take the evaluator's
    // derived sentence, so the same closeout meant different things on the two transports.
    // SKR-19: the CLI's floor now runs here too — see resolveMcpSkillCloseoutDeclaration.
    noSkillReason: z.string().optional(),
    // The OTHER honest closeout: this lane could not rate skills at all. Governed codes, never free
    // text, so it records `closeout-unavailable`, writes no forge-action ledger row and is never
    // counted as a no-skill verdict. Enumerated in the published schema so the model reads the
    // allowed values off the tool definition instead of guessing and being rejected.
    skillCloseoutUnavailable: z.enum(SKILL_CLOSEOUT_UNAVAILABLE_CODES).optional(),
    // P3.R5: SubagentStart/SubagentStop carry the parent fan-out group + the sub-agent's
    // session id so the hub can key a war-room lane.
    fanOutGroupId: z.string().optional(),
    subagentSessionId: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const sessionlessOutcomes = resolveSessionlessSkillOutcomes({
      eventName: input.eventName,
      skillOutcomes: input.skillOutcomes,
      sessionId: input.sessionId,
      transport: "mcp"
    });
    if (!sessionlessOutcomes.ok) {
      // Worded to match the sanitizer's public `^hub_X requires ...` pattern (errors.ts) so the
      // remediation reaches the agent instead of the generic internal-error message.
      throw new Error(sessionlessOutcomes.remediation);
    }
    // Validate the declared closeout BEFORE any store read, bench collector or embedding spend:
    // a rejected closeout must cost nothing and record nothing, exactly as on the CLI where the
    // asserts run at the flag parse site.
    const declaredCloseout = resolveMcpSkillCloseoutDeclaration({
      toolName: "hub_hook_event",
      noSkillReason: input.noSkillReason,
      skillCloseoutUnavailable: input.skillCloseoutUnavailable,
      sessionId: input.sessionId
    });
    const surface = input.surface as AgentSurface;
    const actorId = auth.actorId ?? "agent_unknown";
    // W0.3 fix 4: the hook RECORD keeps the synthetic placeholder for attribution continuity, but
    // the ANN path must never see it — a truthy sentinel defeats the arm's fail-closed gate
    // (`skipped-no-actor`), burning both budgets and reporting `annAttempted: true` with 0
    // candidates. Blank = unbound = the arm is skipped before any budget is spent.
    const hintActorId = auth.actorId ?? "";
    // Supabase hydration is windowed, so a cold snapshot may omit an older rating/satisfied
    // marker. Read the bounded session closeout point before persistence and let the shared
    // spine suppress reminders from authoritative evidence instead of snapshot luck.
    const sessionCloseoutSignals = input.eventName === "Stop"
      ? await readSessionCloseoutSignalsOnStore(handlerContext.store, {
          workspaceId: auth.workspaceId,
          sessionId: input.sessionId
        })
      : undefined;
    const snapshot = handlerContext.store.snapshot();
    // W0.3: `hub_hook_event` is the THIRD hook evaluator, and it used to open-code the arm decision
    // (`eventName === "SessionStart" || "UserPromptSubmit"`) instead of deriving it from the shared
    // helper. That drift cost it every fix the other two got: a task-less MCP boot still logged the
    // `skipped-no-task` label fix 2 exists to retire, and — the reason this is a gate blocker — the
    // G0 off-switch was never consulted here at all, so a desktop client self-reporting a
    // UserPromptSubmit would POST the user's task text to the embedding provider with the
    // operator's off-switch sitting at 0. This seam rides a hook; it is gated like one.
    const hookArm = resolveSkillHintArmRequest({
      eventName: input.eventName,
      task: input.task,
      taskHint: input.taskHint
    });
    // Same ordering as the two CLI evaluators: the free provider env gate decides whether the
    // tuning round-trip is worth paying, and only a provider-ready arm consults the off-switch, so
    // an unconfigured host keeps the more specific `skipped-no-provider` label.
    const hookArmProviderReady = hookArm.eligible && remoteSkillHintEmbeddingEnabled();
    // F10 parity with the harness path: an event that is arm-eligible by NAME but whose evaluation
    // branch discards the shortlist (compact restore, no matching harness profile) must not pay a
    // remote embed + ANN search for a thrown-away result. `isCompactSessionStart` reads the
    // `source:compact` marker off the task hint, which is the only compact signal an MCP caller has.
    const hookArmUnusedBoot = hookArm.eligible && (
      (input.eventName === "SessionStart" && /\bsource:compact\b/.test(input.taskHint ?? "")) ||
      !findHarnessProfile(snapshot, {
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId,
        surface,
        eventName: input.eventName as HookEventName
      })
    );
    const hookInput: HookEvaluationInput = {
      laneRole: process.env.SERAI_LANE_ROLE,
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId,
      surface,
      sessionId: input.sessionId,
      runId: input.runId,
      eventName: input.eventName as HookEventName,
      task: input.task,
      taskHint: input.taskHint,
      goalId: input.goalId,
      sessionIntent: input.sessionIntent,
      toolName: input.toolName,
      toolInput: input.toolInput,
      toolOutput: input.toolOutput,
      usedCitationIds: input.usedCitationIds,
      retrievalReceiptId: input.retrievalReceiptId,
      approvalId: input.approvalId,
      loadedSkillNames: input.loadedSkillNames,
      loadedSkillSources: input.loadedSkillSources,
      skillOutcomes: input.skillOutcomes,
      // Both closeout carriers come from the validated declaration, never from the raw input.
      noSkillReason: declaredCloseout.noSkillReason,
      skillCloseoutUnavailable: declaredCloseout.skillCloseoutUnavailable,
      fanOutGroupId: input.fanOutGroupId,
      subagentSessionId: input.subagentSessionId
    };
    const executionPlan = planHookEvaluation(snapshot, hookInput);
    const resolvedTuning = executionPlan.tuningNeed.kind === "consume"
      ? await resolveWorkspaceTuning(handlerContext.store, auth.workspaceId)
      : undefined;
    const executionContext = createHookExecutionContext(executionPlan, resolvedTuning);
    const executionTuning = executionContext.tuning.kind === "resolved"
      ? executionContext.tuning.value
      : undefined;
    const tunedHookInput = executionTuning ? { ...hookInput, tuning: executionTuning } : hookInput;
    const benchCollector = await newBenchTraceCollector(handlerContext.store, auth.workspaceId, {
      tuningProvenance: executionTuning
        ? { kind: "consumed", tuningVersion: executionTuning.tuningVersion }
        : { kind: "not-consumed" },
      sessionRef: input.sessionId ?? input.runId
    });
    const hookArmTuning = hookArm.eligible ? executionTuning : undefined;
    const hookHintPlan = hookArm.eligible
      ? await resolveSkillHintPlan({
          store: handlerContext.store,
          workspaceId: auth.workspaceId,
          projectId: input.projectId,
          actorId: hintActorId,
          ...(hookArm.task ? { task: hookArm.task } : {}),
          ...(hookArm.lexicalOnly ? { lexicalOnly: true } : {}),
          ...(hookArmUnusedBoot ? { armUnusedBoot: true } : {}),
          ...(hookArmProviderReady ? { annArmEnabled: skillHintAnnArmEnabled(hookArmTuning) } : {}),
          tuning: hookArmTuning,
          sessionEvents: snapshot.hookEvents,
          ...(input.eventName === "UserPromptSubmit" && input.sessionId ? {
            sessionScope: {
              workspaceId: auth.workspaceId,
              projectId: input.projectId,
              sessionId: input.sessionId,
              actorId,
              surface
            }
          } : {})
        })
      : undefined;
    // Resolved BEFORE the evaluation, not after: an unpaired PostToolUse re-classifies its
    // capability gap inside evaluateHookEvent, and that classification must read this caller's
    // host-command state rather than the built-in default.
    const enforcementConfig = resolveMcpHookEnforcementConfig(snapshot, hookInput);
    // The shared classifier is the filesystem hook's posture funnel: every soft/hard
    // branch is routed through core applyEnforcementPosture with this resolved config.
    const postureDecision = input.eventName === "PreToolUse"
      ? classifyHarnessPreTool(snapshot, tunedHookInput, enforcementConfig, {
          plan: executionPlan,
          ...(benchCollector ? { benchTrace: benchCollector } : {})
        })
      : undefined;
    let evaluation = postureDecision?.evaluation ?? evaluateHookEvent(handlerContext.store.snapshot(), tunedHookInput, {
      plan: executionPlan,
      enforcementConfig,
      ...(benchCollector ? { benchTrace: benchCollector } : {}),
      ...(hookHintPlan?.skillHintAnnCandidates.length ? { skillHintAnnCandidates: hookHintPlan.skillHintAnnCandidates } : {})
    });
    if (hookHintPlan) evaluation = stampSkillHintPlanTelemetryOnHookEvaluation(evaluation, hookHintPlan.telemetry);
    const postureFields = mcpHookPostureFields(evaluation, enforcementConfig, postureDecision);
    evaluation = evaluationForMcpPosture(evaluation, postureDecision, postureFields);
    // Generic MCP SessionStart returns no frame and no filesystem prewarm renderer, so the hub
    // CANNOT observe whether the caller presented the selected hints. An unclassified selection
    // is the truthful record (adoption reports it as unknown-delivery); stamping an all-dropped
    // delivery here would both lie and strip the hints the caller consumes.
    // M4: persist (or clear with null) an explicitly-supplied session intent on a lifecycle
    // event so a later hook with no intent reuses the bound value (AD2).
    if (input.sessionIntent !== undefined && input.sessionId && auth.actorId
      && (input.eventName === "SessionStart" || input.eventName === "UserPromptSubmit")) {
      handlerContext.store.setSessionIntentState({
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId: auth.actorId,
        sessionId: input.sessionId,
        intent: storedSessionIntentFromValue(input.sessionIntent, new Date().toISOString())
      });
    }
    // D7 MCP closeout parity: run the identical shared closeout spine the CLI runs — the surface-neutral
    // skill-outcomes reminder (transport picks the call form), opportunistic Skill Forge aggregation +
    // cross-actor recommendations at Stop, and the store-backed reflection lane. The reflection handler
    // is the same core primitive the CLI wires (same per-seat/day cap + Cedar-sandboxed allowlist); the
    // in-memory/JSONL/Supabase runtime store exposes the delegation primitives it needs. The reminder +
    // aggregation results are stamped on the evaluation, so they ride through the response spread below.
    persistHookEvaluationOnHostStore({
      store: handlerContext.store,
      evaluation,
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId,
      surface,
      sessionId: input.sessionId,
      runId: input.runId,
      toolName: input.toolName,
      materializeWarRoom: true,
      transport: "mcp",
      loadedSkillNames: input.loadedSkillNames,
      loadedSkillSources: input.loadedSkillSources,
      skillOutcomes: input.skillOutcomes,
      sessionCloseoutSignals,
      tuning: executionTuning,
      onSkillReflectionLane: (store, hookEvaluation) =>
        reflectOnSkillForgeCloseout(store as unknown as Parameters<typeof reflectOnSkillForgeCloseout>[0], hookEvaluation)
    });
    await flushHookArtifactBarrier(handlerContext.store);
    await persistBenchTraces(handlerContext.store, benchCollector);

    const { context: _context, contextArtifacts: _contextArtifacts, ...response } = evaluation;
    return jsonResponse({ ...response, ...postureFields });
  }
);

}
