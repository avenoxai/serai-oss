import { hostFlowlyPathOptions } from "../skill-roots.js";
import { homedir } from "node:os";

import {
  assertContextFrameResourceSnapshotId,
  attachContextDeliverySource,
  benchTraceCaptureEnabled,
  buildContextBundle,
  buildContextFrameFromBundle,
  contextDeliverySourceFromFrame,
  contextResourceIsAvailable,
  copyContextDeliverySource,
  compareContextContinuationSources,
  CONTEXT_CONTINUATION_MAX_TOKENS,
  contextContinuationSourceDigests,
  countTokens,
  sha256,
  bootstrapDiagnosticsFromContext,
  classifyHarnessPreTool,
  evaluateHookEvent,
  evaluateHookEventFromBundle,
  ensureBootstrapSessionIdentity,
  finalizeSkillHintDeliveryOnHookEvaluation,
  findHarnessProfile,
  harnessEnforcementConfig,
  isAgentNativeLocalTool,
  parseEnforcementMode,
  persistHookEvaluationOnHostStore,
  persistRenderedContextArtifacts,
  renderCompactContextFrame,
  runSessionStartContextWithDeadline,
  resolveContextContinuationFromBundle,
  resolveContextFrameResourceFromBundle,
  resolveContextReadTuning,
  resolveAgentFirstContract,
  workspaceJevScorerEnabled,
  resolveSessionStartHubAdoptionWindowAuthorityCounts,
  scratchpadSessionStartNote,
  skillCloseoutUnavailableOf,
  storedSessionIntentFromValue,
  stampSkillHintPlanTelemetryOnHookEvaluation,
  structuredFrameBudgetAllowsSkillHints,
  UnknownWorkspaceError,
  resolveSessionStartInjectionMaxTokens,
  resolveSkillAdvertisementMode,
  resolveSkillHintPlan,
  validateSkillOutcomes,
  type BenchTraceCollector,
  type ContextBundle,
  type ContextBundleInput,
  type ContextFrameFacetId,
  type ContextFrameInclude,
  type ContextFrameResourceRel,
  type HarnessPreToolDecision,
  type HookEvaluation,
  type HookEvaluationInput,
  type HookEvaluationOptions,
  type HostSkillReflectionHandler,
  type HubStore,
  type MemoryMode,
  type SkillForgeObservation,
  type UUID
} from "@serai/core";
import { contextFrameIncludes, parseContextFramePurposeFlag, type ContextFramePurposeFlag } from "../cli-enums.js";
import {
  assertHookEvent,
  assertSoulInjectionLifecycle,
  assertSurface,
  parseContextCollectionLimits,
  parseContextFrameIncludes,
  parseContextFrameResourceIncludes,
  goalIdFromFlag,
  parseMaybeJson,
  parseRetrievalBudget,
  sessionIntentFromFlag
} from "../cli-validators.js";
import { resolveSeraiCacheDir } from "../agent-config.js";
import { resolveCodebaseBypass } from "../bypass-marker.js";
import { flagWasProvided, surfaceFlagWasProvided } from "../dispatch/helpers.js";
import {
  attachContextFrameOutputPlan,
  selectContextFrameOutput,
  type ContextFrameOutputPlan
} from "../dispatch/context-frame-output.js";
import { currentHydrationTiming } from "../runtime-store.js";
import { UNSET_STORE_UNKNOWN_WORKSPACE_HINT } from "../cli-problem.js";
import {
  cachedAgentFirstContractHash,
  cachedContextFrameContractHash,
  cachedContextReadRecipe,
  CONTEXT_READ_RECIPE_FLAGS,
  contextReadRecipeFlags,
  contextReadRecipeSourceIds,
  rememberContextReadRecipe,
  contextFrameContractCachePath,
  rememberContextFrameContractHash
} from "../dispatch/context-frame-cache.js";
import { enqueueFailureSearchSignatureBestEffort } from "../failure-search-queue.js";
import {
  buildHarnessContextInjectionResult,
  harnessNudgeReportsAutoUpdateIncomplete,
  persistedPrewarmSkillsFromHookMetadata,
  renderSessionStartSkillsState,
  shouldFoldTestingStageBriefing,
  stampHarnessEvidenceDelivery
} from "../harness-hook.js";
import { listInstalledSkillSlugsForSurface, skillScanRootForSurface } from "../import-scan.js";
import { buildSessionStartProxyAdvertisement, hasNoConfiguredStore, resolveToolPathResolutions } from "../harness-hook-core.js";
import { runHermesSessionGlobalSkillPull, runHubOwnedSessionSkillSync } from "../harness-session-start.js";
import { newBenchTraceCollector, persistBenchTraces } from "../bench/latency-telemetry.js";
import { writeHarnessPreviewResult } from "../harness-preview.js";
import { ensureSyncDaemon } from "../sync-daemon.js";
import { describeUnsupervisedOutbox, shouldEnsureSessionSyncDaemon } from "../sync-daemon-ensure.js";
import { resolveSessionId, resolveSessionIdentity } from "../session-attribution.js";
import type { EffectiveSurfaceResolution } from "../surface-detect.js";
import {
  createHookExecutionContext,
  planHookEvaluation,
  redactAgentVisibleText,
  type HookExecutionContext
} from "@serai/core/hook";

type SessionScope = {
  hydrated?: boolean;
};

type BuildContextWithExternalMemory = (
  input: ContextBundleInput & { framePurpose?: string; externalMemory?: boolean; memoryMode?: MemoryMode },
  collector?: BenchTraceCollector,
  options?: { skipHydrate?: boolean; persist?: boolean; shouldPersist?: () => boolean; signal?: AbortSignal; operation?: "frame" | "session-start" }
) => Promise<ContextBundle>;

// `frame.reanchorMaxTokens` is optimized for hash-only reanchors and can trim every retrieval
// item from the structured JSON frame. The legacy context bridge promises useful retrieval, so
// it gets a still-small explicit ceiling above that irreducible structured-frame floor.
const COMPACT_CONTEXT_MAX_FRAME_TOKENS = 2_000;
const CONTEXT_FRAME_BUNDLE_DEADLINE_MS = 18_000;

export interface SessionCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  scope: SessionScope;
  surfaceProvenance?: EffectiveSurfaceResolution;
  getRuntimeContext: (input: ContextBundleInput) => Promise<ContextBundle>;
  buildContextWithExternalMemory: BuildContextWithExternalMemory;
  parseKnownFacetHashes: (raw: unknown) => Partial<Record<ContextFrameFacetId, string>> | undefined;
  memoryModeFromFlag: (value: unknown) => MemoryMode;
  evaluateHookWithExternalAntiPatterns: (
    input: HookEvaluationInput,
    collector?: BenchTraceCollector,
    options?: Omit<HookEvaluationOptions, "benchTrace">
  ) => Promise<HookEvaluation>;
  loadSkillReflectionHandler: (evaluation: HookEvaluation) => Promise<HostSkillReflectionHandler | undefined>;
  persistSkillForgeObservation: (observation: SkillForgeObservation) => void;
  persistHarnessDecision: (decision: HarnessPreToolDecision) => Promise<void>;
  flushRuntimeStore?: () => Promise<void>;
  parsedFramePurpose?: ContextFramePurposeFlag;
}

const SESSION_EXECUTION_CONTEXT = Symbol("serai.sessionExecutionContext");
type SessionCommandResultWithContext = Record<string | symbol, unknown> & {
  [SESSION_EXECUTION_CONTEXT]?: HookExecutionContext;
};

function attachSessionExecutionContext<T extends Record<string, unknown>>(
  result: T,
  context: HookExecutionContext
): T {
  Object.defineProperty(result, SESSION_EXECUTION_CONTEXT, {
    value: context,
    enumerable: false,
    configurable: false,
    writable: false
  });
  return result;
}

export function sessionExecutionContextFromResult(result: unknown): HookExecutionContext | undefined {
  return result && typeof result === "object" && !Array.isArray(result)
    ? (result as SessionCommandResultWithContext)[SESSION_EXECUTION_CONTEXT]
    : undefined;
}

// Moved to sync-daemon-ensure.ts so the hot per-hook path can consult it too (it could not
// import from this module without a cycle). Re-exported here for existing callers; the
// local `import` is what keeps the call site below in scope.
export { shouldEnsureSessionSyncDaemon };

function unknownWorkspacePayload(error: UnknownWorkspaceError, noConfiguredStore = false) {
  const code = "unknown_workspace" as const;
  return {
    error: {
      code,
      message: error.message
    },
    legacyError: code,
    degraded: true as const,
    workspaceId: error.workspaceId,
    availableWorkspaces: error.availableWorkspaces,
    hydrationHint: noConfiguredStore
      ? UNSET_STORE_UNKNOWN_WORKSPACE_HINT
      : "Set SERAI_RUNTIME_MODE=demo or pass a registered --workspace id (run hub connect to bind a real workspace)."
  };
}

const WRITE_DEPENDENT_HYDRATION_FACETS = ["executionControl", "receipts"] as const;

export function attachSessionWritePosture<T extends Record<string, unknown>>(
  payload: T,
  degradedFacets: readonly string[] = currentHydrationTiming().degradedFacets
): T | (T & {
  writePosture: {
    status: "writes-degraded";
    degradedFacets: string[];
    impact: "SessionStart decision=allow reflects hook policy, not backend write availability.";
  };
}) {
  const impaired = WRITE_DEPENDENT_HYDRATION_FACETS.filter((facet) => degradedFacets.includes(facet));
  if (impaired.length === 0) return payload;
  return {
    ...payload,
    writePosture: {
      status: "writes-degraded",
      degradedFacets: impaired,
      impact: "SessionStart decision=allow reflects hook policy, not backend write availability."
    }
  };
}

export function compactHookStopEvaluation(evaluation: HookEvaluation): Record<string, unknown> {
  const closeoutValue = evaluation.event.metadata?.skillForgeCloseout;
  const persistedCloseout = closeoutValue && typeof closeoutValue === "object" && !Array.isArray(closeoutValue)
    ? closeoutValue as Record<string, unknown>
    : undefined;
  const outcomeSummary = evaluation.skillOutcomeSummary;
  const recommendation = evaluation.skillForgeRecommendation;
  // Safety-block visibility: when the caller declares their own no-skill reason it replaces the
  // "Skill recommendation validation failed: …" wording, so the compact closeout renders the block
  // BESIDE the declared sentence instead of letting it disappear underneath.
  const closeoutUnavailable = persistedCloseout?.closeoutUnavailable
    ?? (evaluation.skillForge ? skillCloseoutUnavailableOf(evaluation.skillForge.decision) : undefined);
  const validationBlocked = persistedCloseout?.validationBlocked === true
    || evaluation.skillForge?.receipt.status === "blocked";
  const validationErrorsValue = persistedCloseout?.validationErrors
    ?? evaluation.skillForge?.receipt.metadata?.validationErrors;
  const validationErrors = Array.isArray(validationErrorsValue)
    ? validationErrorsValue.filter((error): error is string => typeof error === "string")
    : [];
  return {
    decision: evaluation.decision,
    reason: evaluation.reason,
    requiredAction: evaluation.requiredAction,
    event: {
      id: evaluation.event.id,
      eventName: evaluation.event.eventName,
      decision: evaluation.event.decision,
      sessionId: evaluation.event.sessionId,
      runId: evaluation.event.runId,
      createdAt: evaluation.event.createdAt
    },
    receipt: evaluation.receipt
      ? {
          id: evaluation.receipt.id,
          toolName: evaluation.receipt.toolName,
          status: evaluation.receipt.status
        }
      : undefined,
    closeout: {
      action: persistedCloseout?.action ?? evaluation.skillForge?.decision.action ?? recommendation?.suggestedAction,
      // skr-p0-0905 SKR-2: a closeout the lane could not RATE carries its governed code here and no
      // noSkillReason — the caller reported a plumbing condition, not a verdict.
      ...(closeoutUnavailable ? { closeoutUnavailable } : {}),
      noSkillReason: persistedCloseout?.noSkillReason
        ?? evaluation.skillForge?.decision.noSkillReason
        ?? recommendation?.noSkillReason,
      shouldCreateCandidate: persistedCloseout?.shouldCreateCandidate
        ?? evaluation.skillForge?.decision.shouldCreateCandidate,
      ...(validationBlocked
        ? { validationBlocked: true, ...(validationErrors.length ? { validationErrors } : {}) }
        : {})
    },
    skillForgeRecommendation: recommendation
      ? {
          verdict: recommendation.verdict,
          revision: recommendation.revision,
          tier: recommendation.tier,
          suggestedAction: recommendation.suggestedAction,
          confidence: recommendation.confidence,
          noSkillReason: recommendation.noSkillReason,
          observationCount: recommendation.evidence.observationCount,
          sessionCount: recommendation.evidence.sessionCount
        }
      : undefined,
    skillCandidateRef: evaluation.skillCandidateRef,
    durableMemoryCandidate: evaluation.durableMemoryCandidate,
    skillOutcomeCounts: outcomeSummary
      ? {
          applied: outcomeSummary.applied.length,
          ignored: outcomeSummary.ignored.length,
          records: outcomeSummary.records.length,
          events: outcomeSummary.events.length,
          attributionEvents: outcomeSummary.attributionEvents.length
        }
      : undefined,
    skillOutcomesRecorded: outcomeSummary
      ? {
          count: outcomeSummary.applied.length,
          skillIds: outcomeSummary.applied.map((outcome) => outcome.skillId)
        }
      : undefined,
    ignoredSkills: outcomeSummary?.ignored.map(({ slug, note }) => ({ slug, note })),
    skillOutcomesReminder: evaluation.skillOutcomesReminder,
    opportunisticSkillForgeAggregation: evaluation.opportunisticSkillForgeAggregation,
    // HUBREV-P7: the closeout spine stamps this sentence when the session's hook records carry a
    // harness-config write. Counts and path classes only; absent for every other session.
    ...(typeof evaluation.event.metadata?.harnessConfigWriteNotice === "string"
      ? { harnessConfigWriteNotice: evaluation.event.metadata.harnessConfigWriteNotice }
      : {}),
    coachSuggestion: evaluation.coachSuggestion,
    contextSnapshotId: evaluation.contextSnapshotId,
    contractHash: evaluation.contractHash,
    stateHash: evaluation.stateHash
  };
}

function commandEquals(command: string, expected: string): boolean {
  return command === expected;
}

export async function handleSessionCommand(input: SessionCommandInput): Promise<unknown> {
  const {
    command,
    flags,
    runtimeStore,
    workspaceId,
    projectId,
    actorId,
    scope,
    surfaceProvenance,
    getRuntimeContext,
    buildContextWithExternalMemory,
    parseKnownFacetHashes,
    memoryModeFromFlag,
    evaluateHookWithExternalAntiPatterns,
    loadSkillReflectionHandler,
    persistSkillForgeObservation,
    persistHarnessDecision,
    flushRuntimeStore
  } = input;

  if (command === "start" || command === "session-start") {
        // P1.B1: one-call session bootstrap for filesystem surfaces — the CLI twin of
        // hub_session_start (apps/mcp-server/src/tools/context.ts). Replaces the taught
        // agent-first → identify-agent → context-frame → hook-start sequence (4 round-trips,
        // each respawning this CLI and re-passing identity) with a single call that builds
        // the context bundle ONCE and reuses it for the frame, the identity, and the
        // SessionStart hook decision. RETURNS the decision; never acts on it (hub-runs-no-LLM).
        // recommendedToolSets is deliberately omitted: lazy tool-domain loading is an
        // MCP-transport concept — every CLI verb is already available.
        try {
          const surface = assertSurface(String(flags.surface));
          // `session-start --harness --harnessPreview` (HUBREV-P1): the installed hook's render with
          // none of its writes. Every durable or cross-session side effect below is skipped on this
          // flag — context artifacts (retrieval receipt, exposures, skill view marks), the hook
          // event and receipt, bench traces, session intent, the opt-in skills sync, Hermes outbox
          // reconciliation, the on-disk contract/read-recipe caches, and the sync daemon — so a
          // preview can never change what a later SessionStart ranks or renders.
          const harnessPreview = flags.harness === true && flags.harnessPreview === true;
          const resolvedSession = resolveSessionIdentity(flags.session, process.env, flagWasProvided("session"));
          // Normal one-call bootstrap owns a durable correlation id. Filesystem lifecycle
          // hooks do not: if their host omits a session payload, preserve that absence.
          const session = flags.harness === true
            ? resolvedSession
            : ensureBootstrapSessionIdentity(resolvedSession);
          const sessionId = session.id ?? undefined;
          // A hub-minted id is NOT caller correlation: keep session-scoped side effects (intent
          // binding, the on-disk contract-hash cache) gated on a caller/host-supplied id, and stamp
          // the provenance on every durable artifact so a synthetic session stays distinguishable
          // from a real one downstream (audit, adoption funnel, DB review).
          const sessionIdSource = session.source;
          const callerSuppliedSessionId = sessionIdSource === "generated" ? undefined : sessionId;
          // Context v3 T0: session-start defaults to a real boot frame on EVERY backend. The old
          // warm-mirror `liveness` default (5e3c19a7, a first-connect-latency guard) skipped
          // retrieval by purpose and handed first-turn agents a thin freshness frame with no
          // docs/memories/skills. The latency motive no longer needs it: mirror retrieval is
          // network-free (in-memory/local-vector arm) and boot content is clamped by
          // retrieval.bootMaxTokens. Explicit --purpose liveness remains for staleness probes.
          const framePurpose = parseContextFramePurposeFlag(flags.purpose) ?? "boot";
          const sessionStartHookInput = {
            workspaceId,
            projectId,
            actorId,
            surface,
            sessionId,
            eventName: "SessionStart" as const,
            laneRole: process.env.SERAI_LANE_ROLE,
            goalId: goalIdFromFlag(flags.goal),
            task: flags.task ? String(flags.task) : undefined,
            taskHint: flags.taskHint ? String(flags.taskHint) : flags.query ? String(flags.query) : undefined,
            sessionIntent: sessionIntentFromFlag(flags.intent)
          } satisfies HookEvaluationInput;
          const executionPlan = planHookEvaluation(runtimeStore.snapshot(), sessionStartHookInput);
          const executionContext = createHookExecutionContext(
            executionPlan,
            resolveContextReadTuning(runtimeStore.snapshot(), workspaceId)
          );
          if (executionContext.tuning.kind !== "resolved") {
            throw new Error("SessionStart execution plan did not resolve tuning.");
          }
          const tuning = executionContext.tuning.value;
          const bundleInput = {
            workspaceId,
            projectId,
            actorId,
            surface,
            goalId: goalIdFromFlag(flags.goal),
            laneRole: process.env.SERAI_LANE_ROLE,
            task: flags.task ? String(flags.task) : undefined,
            taskHint: flags.taskHint ? String(flags.taskHint) : flags.query ? String(flags.query) : undefined,
            sessionIntent: sessionIntentFromFlag(flags.intent),
            budget: parseRetrievalBudget(flags),
            forceRefresh: Boolean(flags.forceRefresh),
            lifecycle: "session-start",
            limit: Number(flags.limit),
            collectionLimits: parseContextCollectionLimits(flags.collectionLimits),
            knownStateHash: flags.knownStateHash ? String(flags.knownStateHash) : undefined,
            framePurpose,
            externalMemory: !flags.noExternalMemory,
            memoryMode: memoryModeFromFlag(flags.memoryMode),
            tuning
          } as Parameters<typeof getRuntimeContext>[0] & { framePurpose: ContextFramePurposeFlag; externalMemory?: boolean; memoryMode?: MemoryMode };
          const benchCollector = await newBenchTraceCollector(workspaceId, { tuning, sessionRef: sessionId });
          // The installed hook owns its 15 s process-wide deadline and bootstrap-incomplete
          // rendering. A second 8 s timer here would preempt that contract with exit 1.
          const build = (signal: AbortSignal) =>
            buildContextWithExternalMemory({ ...bundleInput, signal }, benchCollector, {
              skipHydrate: scope.hydrated,
              operation: "session-start",
              ...(harnessPreview ? { persist: false } : {})
            });
          const contextBuild = flags.harness
            ? { status: "complete" as const, value: await build(new AbortController().signal) }
            : await runSessionStartContextWithDeadline(build);
          if (contextBuild.status === "timeout") return {
            error: "session_start_deadline_exceeded",
            degraded: true,
            phase: "context_build",
            timeoutMs: contextBuild.timeoutMs,
            retry: "hub context --query <task>"
          };
          const bundle = contextBuild.value;
          const requestedIncludes = parseContextFrameIncludes(flags.include);
          const requestedMaxFrameTokens = flags.maxFrameTokens ? Number(flags.maxFrameTokens) : undefined;
          const cacheScope = { workspaceId, projectId, actorId, surface, lifecycle: "session-start" as const, sessionId };
          const knownContractHash = flags.knownContractHash
            ? String(flags.knownContractHash)
            : callerSuppliedSessionId
              ? cachedContextFrameContractHash(cacheScope)
              : undefined;
          const knownAgentFirstHash = flags.knownAgentFirstHash
            ? String(flags.knownAgentFirstHash)
            : callerSuppliedSessionId
              ? cachedAgentFirstContractHash(cacheScope)
              : undefined;
          const budgetAllowsHints = structuredFrameBudgetAllowsSkillHints(bundle, {
            include: requestedIncludes,
            knownContractHash,
            knownFacetHashes: parseKnownFacetHashes(flags.knownFacetHashes),
            maxFrameTokens: requestedMaxFrameTokens,
            framePurpose,
            tuning
          } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: ContextFramePurposeFlag });
          const hintPlan = await resolveSkillHintPlan({
            store: runtimeStore,
            workspaceId,
            projectId: projectId ?? bundle.project?.id,
            // W0.3 fix 4: the ANN shortlist's audience filter fails CLOSED without an actor.
            actorId,
            task: flags.task ? String(flags.task) : undefined,
            tuning,
            budgetAllowsHints
          });
          // Warm-aware via the same per-session contract-hash cache as `context-frame`:
          // a repeat bootstrap within a known session omits the contract body. A hub-minted id is
          // unrepeatable across processes, so caching under it can only ever miss on read while
          // evicting genuine warm-session entries from the capped (128-entry) on-disk cache —
          // read and write only for a caller/host-supplied session.
          // ctx·A5 dual-hash: the Agent-First body suppresses on its OWN known hash, never the
          // frame's. Cold persists both (frame + agent-first) so the next warm call omits both.
          const frame = buildContextFrameFromBundle(bundle, {
            include: requestedIncludes,
            knownContractHash,
            knownFacetHashes: parseKnownFacetHashes(flags.knownFacetHashes),
            maxFrameTokens: requestedMaxFrameTokens,
            framePurpose,
            verboseHydrationDiagnostics: flags.verbose === true,
            ...(hintPlan.skillHintAnnCandidates.length ? { skillHintAnnCandidates: hintPlan.skillHintAnnCandidates } : {}),
            ...(hintPlan.suppressSkillHintSlugs.length ? { suppressSkillHintSlugs: hintPlan.suppressSkillHintSlugs } : {}),
            skillHintPlanTelemetry: hintPlan.telemetry,
            tuning
          } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose: ContextFramePurposeFlag }, benchCollector);
          const responseFrame = requestedMaxFrameTokens !== undefined &&
            (frame.diagnostics.budget?.overBudget || (frame.diagnostics.wireTokens ?? 0) > requestedMaxFrameTokens) &&
            flags.harness !== true
            ? renderCompactContextFrame(frame, framePurpose, tuning, requestedMaxFrameTokens, true)
            : frame;
          // Only the frame the caller receives renders retrieval items; the compact card carries none.
          if (!harnessPreview && responseFrame === frame) persistRenderedContextArtifacts(runtimeStore, bundle, frame);
          const bootstrapDiagnostics = bootstrapDiagnosticsFromContext(bundle, frame);
          if (callerSuppliedSessionId && !harnessPreview) rememberContextFrameContractHash(cacheScope, frame.contractHash);
          const readRecipe = harnessPreview
            ? { status: "unavailable" as const, reason: "harness-preview" }
            : rememberContextReadRecipe(
              frame.contextSnapshotId,
              cacheScope,
              contextReadRecipeFlags(bundleInput),
              tuning,
              contextReadRecipeSourceIds(bundle.items),
              sha256({ goalId: bundle.goal.profile?.id, intentHash: bundle.intent.hash }),
              contextContinuationSourceDigests(bundle.items)
            );
          // P2.B4 (lazy): advertise the snapshot id the agent can hydrate sections against,
          // WITHOUT eagerly building+persisting a full-section twin on every session-start.
          // The id is bundle-derived (frame.contextSnapshotId === bundle.contextSnapshotId), so
          // it is exact without the twin. Eager pre-warm cost one extra full frame assembly +
          // serialize + a ≤512KB disk write on EVERY bootstrap to optimize a follow-up most
          // sessions never make; the first `context-frame --contextSnapshotId …` request now
          // hydrates through the existing honest live-build fallback instead. The on-disk
          // cached frame is not live read authority; every follow-up revalidates current scope.
          let cachedHydration: { contextSnapshotId: string; sections: ContextFrameInclude[]; call: string } | undefined;
          if (contextFrameContractCachePath()) {
            cachedHydration = {
              contextSnapshotId: frame.contextSnapshotId,
              sections: [...contextFrameIncludes],
              call: ["hub", "context-frame", "--contextSnapshotId", frame.contextSnapshotId,
                "--workspace", workspaceId, ...(projectId ? ["--project", projectId] : []),
                ...(actorId ? ["--actor", actorId] : []), "--surface", surface,
                ...(sessionId ? ["--session", sessionId] : []), "--include", "<sections>", "--json"]
                .map((value) => "'" + value.replaceAll("'", "'\\''") + "'").join(" ")
            };
          }
          const snapshot = runtimeStore.snapshot();
          const harnessProfile = findHarnessProfile(snapshot, {
            workspaceId,
            projectId,
            actorId,
            sessionId,
            surface,
            eventName: "SessionStart",
            goalId: goalIdFromFlag(flags.goal),
            task: flags.task ? String(flags.task) : undefined,
            taskHint: flags.taskHint ? String(flags.taskHint) : undefined,
            sessionIntent: sessionIntentFromFlag(flags.intent)
          });
          // The opt-in skills sync pushes and pulls skill files and hub rows; a preview never runs it.
          const shouldSyncSkills = !harnessPreview
            && (flags.syncSkills === true || process.env.SERAI_SESSION_START_SYNC_SKILLS === "1");
          const skillSyncHome = flags.homeDir ? String(flags.homeDir) : homedir();
          const skills = !shouldSyncSkills
            ? undefined
            : harnessProfile?.rules.skillsMode === "hub-owned"
              ? await runHubOwnedSessionSkillSync({
                workspaceId,
                projectId,
                actorId,
                surface,
                homeDir: skillSyncHome,
                ...hostFlowlyPathOptions(flags.homeDir)
              })
              : surface === "hermes"
                ? await runHermesSessionGlobalSkillPull({
                  workspaceId,
                  projectId,
                  actorId,
                  homeDir: skillSyncHome
                })
                : undefined;
          const hubAdoptionNow = new Date();
          const windowAuthorityCounts = await resolveSessionStartHubAdoptionWindowAuthorityCounts(
            runtimeStore,
            { workspaceId, projectId },
            { now: hubAdoptionNow }
          );
          // SessionStart hook decision — reuse the pre-built bundle (no second buildContextBundle).
          const hook = stampSkillHintPlanTelemetryOnHookEvaluation(evaluateHookEventFromBundle(runtimeStore.snapshot(), {
            ...sessionStartHookInput,
            tuning
          }, bundle, {
            plan: executionPlan,
            ...(benchCollector ? { benchTrace: benchCollector } : {}),
            ...(hintPlan.skillHintAnnCandidates.length ? { skillHintAnnCandidates: hintPlan.skillHintAnnCandidates } : {}),
            hubAdoptionNow,
            ...(windowAuthorityCounts ? { windowAuthorityCounts } : {})
          }), frame.diagnostics.skillHintPlan ?? hintPlan.telemetry);
          const sessionProvenance = {
            observedMedium: surfaceProvenance?.observedMedium ?? "unknown",
            observedMedia: surfaceProvenance?.observedMedia ?? [],
            requestedSurface: surfaceProvenance?.requestedSurface ?? surface,
            effectiveSurface: surface,
            policySurface: surface,
            actorId,
            actorSurface: bundle.actor?.surface,
            surfaceSource: surfaceProvenance?.surfaceSource ?? (surfaceFlagWasProvided() ? "flag" : "default"),
            requestedSurfaceSource: surfaceProvenance?.requestedSurfaceSource ?? (surfaceFlagWasProvided() ? "flag" : "default"),
            corrected: surfaceProvenance?.corrected === true,
            ...(surfaceProvenance?.warning ? { warning: surfaceProvenance.warning } : {})
          };
          // Harness payload telemetry threaded by the --harness wrapper (hermes-w0 E2E):
          // without it the native-plugin provenance stamp (source/trigger) never reaches
          // the receipt and doctor's runtimeObserved is unfulfillable.
          const harnessTelemetryFlag = flags.harnessTelemetry;
          const harnessBlock = harnessTelemetryFlag && typeof harnessTelemetryFlag === "object" && !Array.isArray(harnessTelemetryFlag)
            && Object.values(harnessTelemetryFlag as Record<string, unknown>).every((value) => typeof value === "string")
            ? { harness: harnessTelemetryFlag as Record<string, string> }
            : {};
          hook.event.metadata = {
            ...(hook.event.metadata ?? {}),
            ...harnessBlock,
            sessionProvenance,
            bootstrapDiagnostics,
            sessionIdSource
          };
          if (hook.receipt) {
            hook.receipt.metadata = {
              ...(hook.receipt.metadata ?? {}),
              ...harnessBlock,
              sessionProvenance,
              bootstrapDiagnostics,
              sessionIdSource
            };
            const probeNonce = process.env.SERAI_PROBE_NONCE?.trim();
            if (probeNonce) hook.receipt.metadata.probeNonce = probeNonce;
          }
          // The returned channel depends on invocation mode. Filesystem --harness callers receive
          // only harnessAdditionalContext; normal CLI callers receive the structured frame. Finalize
          // before persistence so metadata.skillHints and offer-ledger rows describe visible hints.
          const skillScanHomeDir = flags.homeDir ? String(flags.homeDir) : homedir();
          const harnessSkillScanSurface =
            flags.harness === true && (surface === "claude-code" || surface === "codex" || surface === "hermes" || surface === "openclaw")
              ? surface
              : undefined;
          const harnessInstalledSkillSlugs = harnessSkillScanSurface
            ? listInstalledSkillSlugsForSurface(skillScanHomeDir, harnessSkillScanSurface, hostFlowlyPathOptions(flags.homeDir))
            : undefined;
          // G016: render the local pointer at the root the presence check above actually probed,
          // never a hardcoded repo path a HOME-only skill does not live at.
          const harnessInstalledSkillRoot = harnessSkillScanSurface
            ? skillScanRootForSurface(skillScanHomeDir, harnessSkillScanSurface, hostFlowlyPathOptions(flags.homeDir))
            : undefined;
          // Selector unification: render the prewarm line from the hints the hook PERSISTED
          // (metadata.skillHints), not a second local selection. `hintPlan.skillHintAnnCandidates`
          // is live on this path, so a local re-selection provably diverges from the persisted one
          // whenever the semantic arm fires — and the delivery finalize below maps observed slugs
          // through the persisted hints, so divergence deletes the whole boot offer ledger.
          const persistedPrewarmSkills = persistedPrewarmSkillsFromHookMetadata(hook.event.metadata);
          // W0.2 revise round 1 (review MAJOR-5). This is the path the INSTALLED hook actually
          // rides (`hub session-start --surface <s> --harness`), and it built the injection without
          // either W0.2 option — so the collapsed skills sentence stayed an unbudgeted append in
          // index.ts and the testing-stage fold never fired in production at all. Both are threaded
          // here, where the skills sync has ALREADY run (above) so hub-owned mode can hand the
          // builder the hub's own summary instead of running a local probe it must not run.
          const harnessTelemetryRecord = flags.harnessTelemetry
            && typeof flags.harnessTelemetry === "object"
            && !Array.isArray(flags.harnessTelemetry)
              ? flags.harnessTelemetry as Record<string, unknown>
              : undefined;
          const sessionStartSource = typeof harnessTelemetryRecord?.source === "string"
            ? harnessTelemetryRecord.source
            : undefined;
          // The harness self-update verdict the caller already rendered, threaded in so the state
          // sentence never recommends `hub update*` while the same injection reports it failing.
          const autoUpdateIncomplete = harnessNudgeReportsAutoUpdateIncomplete(
            typeof flags.harnessAutoUpdateNudge === "string" ? flags.harnessAutoUpdateNudge : undefined
          );
          let harnessSkillsState: string | undefined;
          if (flags.harness === true) {
            if (harnessProfile?.rules.skillsMode === "hub-owned") {
              // Hub-owned: the hub's session sync is the authority and the local drift/provenance
              // probes must not run (review MAJOR-1). `skills` is that sync's summary; when the
              // sync was not requested there is simply nothing to report.
              harnessSkillsState = skills
                ? renderSessionStartSkillsState({
                  hubOwnedSync: {
                    pushed: skills.pushed,
                    pulled: skills.pulled,
                    conflicts: skills.conflicts,
                    conflictSlugs: skills.conflictSlugs,
                    ...(skills.skillsSyncDegraded ? { skillsSyncDegraded: skills.skillsSyncDegraded } : {}),
                    // W1-C: a budget deferral must reach the state sentence, or a boot that synced
                    // nothing renders as a converged one.
                    ...(skills.deferred ? { deferred: skills.deferred } : {})
                  }
                })
                : undefined;
            } else {
              try {
                // Lazy, exactly as the hook decision core loads it: `sync-skills` is a SessionStart
                // -only module and must stay off every other command's import path.
                const skillSyncModuleName = "../" + "sync-skills.js";
                const { probeSkillSyncDrift, computeSkillSyncDrift, computeSkillProvenanceDrift } =
                  await import(skillSyncModuleName) as typeof import("../sync-skills.js");
                const probeSurface = surface === "claude-code" || surface === "codex" || surface === "hermes" || surface === "openclaw"
                  ? surface
                  : undefined;
                // The probe commits the fresh fingerprint manifest so the next boot reports clean; a
                // preview reports the same drift without committing it.
                const drift = (harnessPreview ? computeSkillSyncDrift : probeSkillSyncDrift)({ homeDir: skillSyncHome, ...hostFlowlyPathOptions(flags.homeDir), ...(probeSurface ? { surface: probeSurface } : {}) });
                const provenance = computeSkillProvenanceDrift({ homeDir: skillSyncHome, ...hostFlowlyPathOptions(flags.homeDir), ...(probeSurface ? { surface: probeSurface } : {}) });
                harnessSkillsState = renderSessionStartSkillsState({
                  ...(drift.drifted ? { localChanges: drift.changes } : {}),
                  divergedSlugs: provenance.diverged.map((entry) => entry.slug),
                  unstampedSlugs: provenance.unstamped.map((entry) => entry.slug),
                  autoUpdateIncomplete,
                  surface
                });
              } catch {
                // Fail-open: a skills probe must never break SessionStart.
              }
            }
          }
          const harnessInjectionResult = flags.harness === true
            ? buildHarnessContextInjectionResult(hook.context, {
                installedSkillSlugs: harnessInstalledSkillSlugs,
                ...(harnessInstalledSkillRoot ? { installedSkillRoot: harnessInstalledSkillRoot } : {}),
                // SKR-25-FU2: the home that root was resolved under, so the pointer renders as `~/…`.
                ...(harnessSkillScanSurface ? { installedSkillHomeDir: skillScanHomeDir } : {}),
                // hints.skillAdvertisementMode is workspace-resolved here (the same `tuning` the
                // bundle was built with), so the knob actually selects the render shape in
                // production. Its default resolves to "hints" — the incumbent bytes.
                advertisementMode: resolveSkillAdvertisementMode(tuning),
                // frame.sessionStartInjectionMaxTokens off the SAME resolved workspace tuning the
                // bundle was built with. Default equals the builder's INJECTION_TOKEN_CAP, so an
                // override-free workspace keeps the incumbent bytes.
                injectionTokenCap: resolveSessionStartInjectionMaxTokens(tuning),
                ...(harnessSkillsState ? { skillsState: harnessSkillsState } : {}),
                // `resume`/`compact` restore or summarise the transcript; `startup`/`clear` start
                // from an empty window and keep the full briefing (shouldFoldTestingStageBriefing).
                ...(shouldFoldTestingStageBriefing(sessionStartSource) ? { foldTestingStageBriefing: true } : {}),
                ...(persistedPrewarmSkills ? { prewarmSkills: persistedPrewarmSkills } : {})
              })
            : undefined;
          const frameDeliveredSkillIds = responseFrame === frame
            ? frame.diagnostics.skillHintPlan?.deliveredSkillIds ?? frame.untrustedEvidence.map((hint) => hint.skillId)
            : [];
          if (harnessInjectionResult) stampHarnessEvidenceDelivery(hook, harnessInjectionResult);
          finalizeSkillHintDeliveryOnHookEvaluation(hook, {
            channels: flags.harness === true
              ? {
                  "filesystem-injection": {
                    deliveredSkillSlugs: harnessInjectionResult?.skillHintDelivery.deliveredSkillSlugs ?? [],
                    ...(harnessInjectionResult?.skillHintDelivery.dropReason
                      ? { dropReason: harnessInjectionResult.skillHintDelivery.dropReason }
                      : {})
                  }
                }
              : {
                  "context-frame": {
                    deliveredSkillIds: frameDeliveredSkillIds,
                    ...(responseFrame !== frame || frame.diagnostics.skillHintPlan?.droppedReason
                      ? { dropReason: responseFrame !== frame ? "budget" : frame.diagnostics.skillHintPlan!.droppedReason }
                      : {})
                  }
                }
          });
          if (!harnessPreview) {
            persistHookEvaluationOnHostStore({
              store: runtimeStore,
              evaluation: hook,
              workspaceId,
              projectId,
              actorId,
              surface,
              sessionId,
              tuning,
              onSkillForgeObservation: (observation) => persistSkillForgeObservation(observation)
            });
            // Retrieval artifacts must cross the real durability barrier before a trace can refer to
            // their receipt id. The outer dispatcher may flush again for later best-effort writes.
            await flushRuntimeStore?.();
            await persistBenchTraces(benchCollector);
          }
          let hermesSkillPending: Record<string, unknown> | undefined;
          if (surface === "hermes" && hook.receipt && !harnessPreview) {
            try {
              const moduleName = "../" + "hermes-skill-loop.js";
              const {
                recoverHermesSkillPendingOutboxOnStore,
                reconcileHermesSkillPendingDecisionsOnStore
              } = await import(moduleName);
              const homeDir = flags.homeDir ? String(flags.homeDir) : homedir();
              const { hermesHome } = hostFlowlyPathOptions(flags.homeDir);
              const recovery = recoverHermesSkillPendingOutboxOnStore(runtimeStore, {
                homeDir,
                hermesHome,
                workspaceId,
                projectId,
                actorId,
                sessionId,
                sourceReceiptId: hook.receipt.id,
                modelName: flags.model ? String(flags.model) : undefined,
                limit: 20
              });
              const reconciliation = await reconcileHermesSkillPendingDecisionsOnStore(runtimeStore, {
                homeDir,
                hermesHome,
                workspaceId,
                projectId,
                actorId,
                sessionId,
                limit: 20,
                flushBeforeExecute: flushRuntimeStore
              });
              hermesSkillPending = { recovery, reconciliation };
            } catch (error) {
              // SessionStart must stay fail-open: pending JSON remains the transient outbox,
              // and the next startup retries the same bounded recovery/reconciliation pass.
              hermesSkillPending = {
                degraded: error instanceof Error ? error.message.slice(0, 500) : "Hermes pending reconciliation failed"
              };
            }
          }
          // Same explicit session-intent binding as the hook path: no CALLER sessionId, no binding.
          // A hub-minted id would mint a durable session row plus a `hub_set_session_intent` write
          // receipt keyed to a UUID nothing will ever read again (intent inheritance is actor-scoped).
          if (flags.intent !== undefined && callerSuppliedSessionId && actorId && !harnessPreview) {
            runtimeStore.setSessionIntentState({
              workspaceId,
              projectId,
              actorId,
              sessionId: callerSuppliedSessionId,
              intent: storedSessionIntentFromValue(String(flags.intent), new Date().toISOString())
            });
          }
          // Set when this process opted out of daemon supervision (SERAI_SYNC_DAEMON=0) while its
          // queued writes have nothing draining them. The note reaches the agent through the
          // harness context and the operator through stderr, so a session that inherited the
          // opt-out learns at startup, resume or compaction that its writes are stranded.
          let unsupervisedSyncNote: string | undefined;
          try {
            const cacheDir = resolveSeraiCacheDir(flags.projectRoot ? String(flags.projectRoot) : process.cwd());
            const daemonHomeDir = flags.homeDir ? String(flags.homeDir) : undefined;
            if (!harnessPreview && cacheDir && shouldEnsureSessionSyncDaemon({ homeDir: daemonHomeDir })) {
              await ensureSyncDaemon({
                surface,
                homeDir: daemonHomeDir,
                scope: { cacheDir, workspaceId, projectId }
              });
            } else if (cacheDir) {
              const note = describeUnsupervisedOutbox({
                scope: { cacheDir, workspaceId, projectId },
                homeDir: daemonHomeDir ?? homedir()
              });
              // Agent-visible, so it goes through the same redaction as the hook's copy. It sits
              // outside the budgeted injection render and appears only in the stranded state.
              unsupervisedSyncNote = note ? redactAgentVisibleText(note) : undefined;
              if (unsupervisedSyncNote) process.stderr.write(`[serai] ${unsupervisedSyncNote}\n`);
            }
          } catch {
            // Best-effort: session-start must still return even when local cache
            // maintenance cannot write its registry or spawn the daemon.
          }
          const agentFirst = resolveAgentFirstContract({
            surface,
            actorId,
            projectId,
            knownAgentFirstHash,
            knownContractHash,
            typedScorerEnabled: workspaceJevScorerEnabled(runtimeStore.snapshot(), workspaceId)
          });
          if (callerSuppliedSessionId && !harnessPreview) rememberContextFrameContractHash(cacheScope, frame.contractHash, agentFirst.contractHash);
          const metadataContext = typeof hook.event.metadata?.additionalContext === "string"
            ? hook.event.metadata.additionalContext.trim()
            : "";
          // Governed proxy advertisement (usability-w0w1 w1a): the one-call bootstrap is the
          // path installed hooks actually ride, so it must advertise the same executable proxy
          // routes as the hook-event path — same builder, same fail-silent contract.
          const proxyAdvertisement = flags.harness === true && actorId
            ? buildSessionStartProxyAdvertisement(runtimeStore, { workspaceId, projectId, actorId, surface })
            : "";
          const harnessAdditionalContext = flags.harness === true
            ? [harnessInjectionResult?.text, metadataContext, proxyAdvertisement, unsupervisedSyncNote].filter(Boolean).join("\n\n")
            : undefined;
          const { context: _context, contextArtifacts: _contextArtifacts, ...hookRest } = hook;
          const sessionStartResult = attachSessionExecutionContext({
            agentFirst,
            session,
            // F5: a `.serai-bypass` marker (or SERAI_BYPASS=1) silences every hook in this tree BEFORE
            // any hub contact, so the SessionStart decision below is not what this checkout actually
            // runs under. Surface that at bootstrap so an agent never believes it is governed when it
            // is not (no policy, no approvals, no receipts).
            bypass: resolveCodebaseBypass(flags.projectRoot ? String(flags.projectRoot) : process.cwd()),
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
                requestedMaxFrameTokens,
                structuredBodyTokens: frame.diagnostics.bodyTokens
              }
            } : {}),
            provenance: sessionProvenance,
            sessionStart: attachSessionWritePosture({
              decision: hookRest.decision,
              reason: hookRest.reason,
              contextSnapshotId: hookRest.contextSnapshotId,
              contractHash: hookRest.contractHash,
              stateHash: hookRest.stateHash,
              suggestedContextCall: hookRest.suggestedContextCall,
              bootstrapDiagnostics,
              ...(skills ? { skills } : {}),
              ...(hermesSkillPending ? { hermesSkillPending } : {}),
              ...(harnessAdditionalContext ? { harnessAdditionalContext } : {}),
              readRecipe,
              ...(cachedHydration ? { cachedHydration } : {})
            }),
            // Env-gated: tell the agent at session start that logging hub friction to the
            // scratchpad is expected (undefined → dropped from JSON when disabled). While
            // the internal-testing stage is on this carries the full briefing instead.
            scratchpad: scratchpadSessionStartNote({
              transport: "cli",
              ...(bundle.testingStage ? { testingStage: bundle.testingStage } : {})
            }),
            // The resolved stage itself, so a non-harness caller (a script, a wrapper, a
            // non-hook surface) can see the posture rather than infer it from the prose.
            ...(bundle.testingStage ? { testingStage: bundle.testingStage } : {})
          }, executionContext);
          if (benchTraceCaptureEnabled()) {
            if (flags.harness === true && harnessInjectionResult) copyContextDeliverySource(harnessInjectionResult, sessionStartResult);
            else attachContextDeliverySource(sessionStartResult, contextDeliverySourceFromFrame(bundle, frame));
          }
          if (harnessPreview) writeHarnessPreviewResult(sessionStartResult);
          return sessionStartResult;
        } catch (error) {
          if (error instanceof UnknownWorkspaceError) return unknownWorkspacePayload(error, hasNoConfiguredStore(runtimeStore));
          throw error;
        }
  }

  if (command === "context") {
        try {
          const tuning = resolveContextReadTuning(runtimeStore.snapshot(), workspaceId);
          const budget = parseRetrievalBudget(flags);
          const collectionLimits = parseContextCollectionLimits(flags.collectionLimits);
          const lifecycle = assertSoulInjectionLifecycle(String(flags.lifecycle));
          const contextInput: ContextBundleInput = {
            workspaceId,
            projectId,
            actorId,
            surface: assertSurface(String(flags.surface)),
            goalId: goalIdFromFlag(flags.goal),
            task: flags.task ? String(flags.task) : undefined,
            taskHint: flags.taskHint ? String(flags.taskHint) : flags.query ? String(flags.query) : undefined,
            sessionIntent: sessionIntentFromFlag(flags.intent),
            eventName: flags.event ? assertHookEvent(String(flags.event)) : undefined,
            budget,
            forceRefresh: Boolean(flags.forceRefresh),
            lifecycle,
            limit: Number(flags.limit),
            collectionLimits,
            memoryMode: memoryModeFromFlag(flags.memoryMode),
            tuning
          };
          const bundle = await getRuntimeContext({
            ...contextInput,
            // Default `hub context` is the retrieval-first compatibility bridge. A reanchor
            // bundle keeps retrieval live while omitting boot/full-only legacy facets.
            // `--verbose` deliberately preserves the pre-compact full-bundle build.
            ...(flags.verbose ? {} : { framePurpose: "reanchor" })
          });
          if (flags.verbose) return benchTraceCaptureEnabled()
            ? attachContextDeliverySource(bundle, contextDeliverySourceFromFrame(bundle, bundle)) : bundle;
          const frame = buildContextFrameFromBundle(bundle, {
            framePurpose: "reanchor",
            maxFrameTokens: COMPACT_CONTEXT_MAX_FRAME_TOKENS,
            include: parseContextFrameIncludes(flags.include),
            budget,
            collectionLimits,
            limit: Number(flags.limit),
            lifecycle,
            tuning
          });
          const response = frame.diagnostics.budget?.overBudget
            ? renderCompactContextFrame(frame, "reanchor", tuning, COMPACT_CONTEXT_MAX_FRAME_TOKENS, true)
            : frame;
          return benchTraceCaptureEnabled()
            ? attachContextDeliverySource(response, contextDeliverySourceFromFrame(bundle, frame)) : response;
        } catch (error) {
          // Degrade a scope miss into a structured response instead of throwing a
          // raw stack (P0.R2). Any other error still propagates.
          if (error instanceof UnknownWorkspaceError) return unknownWorkspacePayload(error, hasNoConfiguredStore(runtimeStore));
          throw error;
        }
  }

  if (command === "context-frame") {
        try {
          const surface = assertSurface(String(flags.surface));
          const lifecycle = assertSoulInjectionLifecycle(String(flags.lifecycle));
          let framePurpose = parseContextFramePurposeFlag(flags.purpose);
          const tuning = resolveContextReadTuning(runtimeStore.snapshot(), workspaceId);
          // A snapshot identifies an earlier projection, not current read authority. Reuse
          // safe read metadata across CLI restarts; always compile current scoped truth.
          const requestedSnapshotId = flags.contextSnapshotId ? String(flags.contextSnapshotId) : undefined;
          if (requestedSnapshotId) assertContextFrameResourceSnapshotId(requestedSnapshotId);
          const requestedResourceRels = requestedSnapshotId
            ? parseContextFrameResourceIncludes(flags.include)
            : undefined;
          const requestedIncludes = requestedSnapshotId
            ? requestedResourceRels?.filter((rel): rel is ContextFrameInclude => !rel.startsWith("skill/"))
            : parseContextFrameIncludes(flags.include);
          const requestedSkillRels = requestedResourceRels?.filter((rel): rel is Extract<ContextFrameResourceRel, `skill/${string}`> => rel.startsWith("skill/")) ?? [];
          const cacheSessionId = flags.session ? String(flags.session) : undefined;
          const cacheScope = { workspaceId, projectId, actorId, surface, lifecycle, sessionId: cacheSessionId };
          const bundleInputFromFlags = (readFlags: Record<string, unknown>) => ({
            workspaceId,
            projectId,
            actorId,
            surface,
            goalId: goalIdFromFlag(readFlags.goal),
            task: readFlags.task ? String(readFlags.task) : undefined,
            taskHint: readFlags.taskHint ? String(readFlags.taskHint) : readFlags.query ? String(readFlags.query) : undefined,
            sessionIntent: sessionIntentFromFlag(readFlags.intent),
            eventName: readFlags.event ? assertHookEvent(String(readFlags.event)) : undefined,
            budget: parseRetrievalBudget(readFlags),
            forceRefresh: Boolean(readFlags.forceRefresh),
            lifecycle,
            limit: Number(readFlags.limit),
            collectionLimits: parseContextCollectionLimits(readFlags.collectionLimits),
            knownStateHash: readFlags.knownStateHash ? String(readFlags.knownStateHash) : undefined,
            ...(parseContextFramePurposeFlag(readFlags.purpose) ? { framePurpose: parseContextFramePurposeFlag(readFlags.purpose) } : {}),
            externalMemory: !readFlags.noExternalMemory,
            memoryMode: memoryModeFromFlag(readFlags.memoryMode),
            tuning
          } as Parameters<typeof getRuntimeContext>[0] & { framePurpose?: ContextFramePurposeFlag; externalMemory?: boolean; memoryMode?: MemoryMode });
          const recipeFlagWasProvided = (key: string): boolean => flagWasProvided(key) ||
            (key === "goal" && (flagWasProvided("goalId") || flagWasProvided("goal-id")));
          const recipe = requestedSnapshotId ? cachedContextReadRecipe(requestedSnapshotId, cacheScope) : undefined;
          if (recipe) {
            const supplied = contextReadRecipeFlags(bundleInputFromFlags(flags));
            for (const key of CONTEXT_READ_RECIPE_FLAGS) {
              const recipeKey = key === "query" ? "taskHint" : key;
              if (recipeFlagWasProvided(key) && String(supplied[recipeKey]) !== String(recipe.flags[recipeKey])) {
                throw new Error(`context-frame snapshot conflicts with --${key}; create a new frame for different retrieval inputs.`);
              }
            }
          }
          const readFlags = recipe ? {
            ...Object.fromEntries(Object.entries(flags).filter(([key]) => !CONTEXT_READ_RECIPE_FLAGS.includes(key as typeof CONTEXT_READ_RECIPE_FLAGS[number]))),
            ...recipe.flags
          } : flags;
          if (recipe) framePurpose = parseContextFramePurposeFlag(recipe.flags.purpose);
          if (requestedSnapshotId) {
            if (!requestedResourceRels || requestedResourceRels.length === 0) {
              throw new Error("context-frame --contextSnapshotId requires --include <sections|skill/{skillId}>: it hydrates resources of an already-seen frame.");
            }
          }
          const bundleInput = bundleInputFromFlags(readFlags);
          bundleInput.latencyCriticalRead = true;
          const benchCollector = await newBenchTraceCollector(workspaceId, { tuning, sessionRef: cacheSessionId });
          const deadlineError = new Error("context-frame retrieval deadline exceeded");
          let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
          let deadlineExpired = false;
          const deadlineController = new AbortController();
          let bundle: ContextBundle;
          try {
            bundle = await Promise.race([
              buildContextWithExternalMemory(bundleInput, benchCollector, {
                skipHydrate: scope.hydrated === true,
                shouldPersist: () => !deadlineExpired,
                signal: deadlineController.signal
              }),
              new Promise<never>((_resolve, reject) => {
                deadlineTimer = setTimeout(() => {
                  deadlineExpired = true;
                  reject(deadlineError);
                  deadlineController.abort(deadlineError);
                }, CONTEXT_FRAME_BUNDLE_DEADLINE_MS);
              })
            ]);
          } catch (error) {
            if (error !== deadlineError) throw error;
            // The store owns alias and sticky-intent normalization. It also
            // persists this fallback exactly once.
            bundle = runtimeStore.getContext(bundleInput);
            bundle.retrieval.execution = {
              ...bundle.retrieval.execution,
              degraded: true,
              degradedFrom: bundleInput.externalMemory !== false && bundleInput.memoryMode !== "wiki" &&
                (bundleInput.framePurpose === "boot" || bundleInput.framePurpose === "reanchor")
                ? "local_vector_cache"
                : "supabase_pgvector_rpc",
              reason: deadlineError.message
            };
          } finally {
            if (deadlineTimer) clearTimeout(deadlineTimer);
          }
          if (recipe?.lensHash && recipe.lensHash !== sha256({ goalId: bundle.goal.profile?.id, intentHash: bundle.intent.hash })) {
            throw new Error("context-frame snapshot goal or inherited intent changed; create a new frame with explicit lens inputs.");
          }
          const hintPlan = await resolveSkillHintPlan({
            store: runtimeStore,
            workspaceId,
            projectId: projectId ?? bundle.project?.id,
            // W0.3 fix 4: the ANN shortlist's audience filter fails CLOSED without an actor.
            actorId,
            task: readFlags.task ? String(readFlags.task) : undefined,
            tuning,
            sessionEvents: runtimeStore.snapshot().hookEvents,
            ...(cacheSessionId ? {
              sessionScope: {
                workspaceId,
                projectId,
                sessionId: cacheSessionId,
                actorId,
                surface
              }
            } : {})
          });
          // Only auto-suppress the agent-first contract body on a WARM repeat within a known session.
          // A fresh or sessionless call cannot prove it already holds the contract, so it must
          // receive it — the previous machine-wide cache suppressed the body for sessions that had
          // never seen it. An explicit --knownContractHash from the agent stays authoritative.
          const knownContractHash = flags.knownContractHash
            ? String(flags.knownContractHash)
            : cacheSessionId
              ? cachedContextFrameContractHash(cacheScope)
              : undefined;
          const requestedMaxFrameTokens = flags.maxFrameTokens ? Number(flags.maxFrameTokens) : undefined;
          const frame = buildContextFrameFromBundle(bundle, {
            include: requestedIncludes,
            knownContractHash,
            knownFacetHashes: parseKnownFacetHashes(flags.knownFacetHashes),
            maxFrameTokens: requestedMaxFrameTokens,
            ...(framePurpose ? { framePurpose } : {}),
            ...(hintPlan.skillHintAnnCandidates.length ? { skillHintAnnCandidates: hintPlan.skillHintAnnCandidates } : {}),
            ...(hintPlan.suppressSkillHintSlugs.length ? { suppressSkillHintSlugs: hintPlan.suppressSkillHintSlugs } : {}),
            skillHintPlanTelemetry: hintPlan.telemetry,
            tuning
          } as Parameters<typeof buildContextFrameFromBundle>[1] & { framePurpose?: ContextFramePurposeFlag }, benchCollector);
          // P1 (ctx-v2): `--compact` renders the hook-facing text card instead of the JSON
          // frame and reports it against the resolved workspace compact-card budget. Every return
          // below hands back the compact card exactly when this holds, and only the frame the caller
          // receives renders retrieval items; the compact card carries none.
          const structuredFallback = !flags.compact && requestedMaxFrameTokens !== undefined && frame.diagnostics.budget?.overBudget === true;
          // A named-resource response is emitted in whichever representation fits (see the output
          // plan below), so its rendered-item record waits for that choice.
          const namedResourceResponse = requestedSnapshotId !== undefined && requestedSkillRels.length > 0;
          if (!flags.compact && !structuredFallback && !namedResourceResponse) persistRenderedContextArtifacts(runtimeStore, bundle, frame);
          await persistBenchTraces(benchCollector);
          if (cacheSessionId) rememberContextFrameContractHash(cacheScope, frame.contractHash);
          const readRecipe = rememberContextReadRecipe(
            frame.contextSnapshotId,
            cacheScope,
            contextReadRecipeFlags(bundleInput),
            tuning,
            contextReadRecipeSourceIds(bundle.items),
            sha256({ goalId: bundle.goal.profile?.id, intentHash: bundle.intent.hash }),
            contextContinuationSourceDigests(bundle.items)
          );
          const withDelivery = <T extends object>(result: T, compiled: unknown = frame): T => benchTraceCaptureEnabled()
            ? attachContextDeliverySource(result, contextDeliverySourceFromFrame(bundle, compiled)) : result;
          if ((flags.compact || structuredFallback) && !requestedSnapshotId) {
            return withDelivery(renderCompactContextFrame(frame, framePurpose, tuning, structuredFallback ? requestedMaxFrameTokens : undefined, structuredFallback));
          }
          // P2.B4: a requested snapshot that is no longer cached degrades honestly to a live
          // build — labeled, with the mismatch surfaced when state moved on, so the agent
          // knows these sections may differ from the teaser it saw.
          if (requestedSnapshotId) {
            const sourceIds = contextReadRecipeSourceIds(bundle.items);
            const served = {
              from: "live" as const,
              requestedContextSnapshotId: requestedSnapshotId,
              currentContextSnapshotId: frame.contextSnapshotId,
              readRecipe: recipe ? "replayed" : "unavailable",
              exactSnapshot: false,
              ...(!recipe ? {
                recipeReason: contextFrameContractCachePath() ? "missing-expired-invalid-or-scope-mismatch" : "cache-disabled",
                sourceContentDelta: compareContextContinuationSources(undefined, contextContinuationSourceDigests(bundle.items))
              } : {
                tuningChanged: recipe.tuningHash !== sha256(tuning),
                originalTuningHash: recipe.tuningHash,
                currentTuningHash: sha256(tuning),
                sourceDelta: {
                  added: sourceIds.slice(0, 128).filter((id) => !recipe.sourceIds.includes(id)),
                  removed: recipe.sourceIds.filter((id) => !sourceIds.includes(id)),
                  truncated: recipe.sourcesTruncated || sourceIds.length > 128
                },
                sourceContentDelta: compareContextContinuationSources(
                  recipe.sourceDigests, contextContinuationSourceDigests(bundle.items),
                  recipe.sourcesTruncated || recipe.sourceContentsTruncated === true)
              }),
              ...(frame.contextSnapshotId !== requestedSnapshotId ? { snapshotChanged: true as const } : {})
            };
            const compactFrame = (maxTokens: number | undefined, fallback: boolean) =>
              ({ ...renderCompactContextFrame(frame, framePurpose, tuning, maxTokens, fallback), served });
            const requestedFrame = flags.compact || structuredFallback
              ? compactFrame(structuredFallback ? requestedMaxFrameTokens : undefined, structuredFallback)
              : { ...frame, served };
            if (!requestedSkillRels.length) return withDelivery(requestedFrame);

            // An explicit frame cap governs the complete response. Without one, retain the
            // continuation API's bounded maximum so existing named reads can return their body.
            const responseMaxTokens = requestedMaxFrameTokens ?? CONTEXT_CONTINUATION_MAX_TOKENS;
            // The CLI response may legitimately have a larger budget than one resource read.
            // Keep the core resource contract bounded; the response cap is applied to the whole
            // rendered output by selectContextFrameOutput.
            const resourceMaxTokens = Math.min(responseMaxTokens, CONTEXT_CONTINUATION_MAX_TOKENS);
            const namedBundles = new Map(requestedSkillRels.map(rel => {
              const skillId = rel.slice("skill/".length);
              // Named skill continuation is an authority read, not another catalog view.
              // Recompile each requested skill from current scoped state after audience and
              // publication admission, before the ordinary ranked catalog window truncates it.
              const compiled = contextResourceIsAvailable(bundle, rel)
                ? buildContextBundle(runtimeStore.snapshot(), bundleInput, { skillResourceId: skillId })
                : bundle;
              // A named projection has its own complete collection read and must not inherit the
              // catalog presentation window. Only propagate actual host availability failures;
              // those failures prevent retained optional rows from being mislabeled as current.
              const hostSkillHydration = bundle.diagnostics.hydration.collections.skills?.status;
              if (!contextResourceIsAvailable(bundle, rel)) {
                if (compiled.diagnostics.hydration.collections.skills) {
                  compiled.diagnostics.hydration.collections.skills.status = hostSkillHydration === "absent" ? "absent" : "degraded";
                }
                if (hostSkillHydration !== "absent") {
                  compiled.diagnostics.hydration.degradedFacets = [
                    ...new Set([...(compiled.diagnostics.hydration.degradedFacets ?? []), "skills"])
                  ];
                }
              }
              return [rel, compiled] as const;
            }));
            // Core projects each resource in the three forms a response can carry: its whole body,
            // the body withheld for budget, and the body-free floor that could not fit either.
            // Which form is emitted is decided on the rendered response, never here.
            type ResourceProjection = ReturnType<typeof resolveContextContinuationFromBundle>;
            const returnsBody = (resource: ResourceProjection) => resource.continuation.completeness.returned > 0;
            const projections = new Map(requestedSkillRels.map(rel => {
              const project = (measureTokens: (candidate: unknown) => number) =>
                resolveContextContinuationFromBundle(namedBundles.get(rel)!, {
                  requestedSnapshotId, rel, tuning, served: "live", maxTokens: resourceMaxTokens, measureTokens
                });
              return [rel, {
                whole: project(candidate => countTokens(JSON.stringify(candidate), "mixed")),
                withheld: project(candidate => returnsBody(candidate as ResourceProjection) ? resourceMaxTokens + 1 : 0),
                floorOverrun: project(() => resourceMaxTokens + 1)
              }] as const;
            }));
            // Capture the admitted compiler products before either the per-resource cap or the
            // final response writer can withhold them. Delivery comparison then reports a drop
            // instead of pretending an oversized requested body was never compiled.
            const deliverySource = benchTraceCaptureEnabled()
              ? contextDeliverySourceFromFrame(bundle, { ...frame, resources: Object.fromEntries(requestedSkillRels.map(rel => {
                  const named = namedBundles.get(rel)!;
                  const status = named.diagnostics.hydration.collections.skills?.status;
                  return [rel, status === "absent" || status === "degraded"
                    ? projections.get(rel)!.whole
                    : resolveContextFrameResourceFromBundle(named, rel, tuning)];
                })) })
              : undefined;
            // The structured frame may fit by itself while the response does not. With an
            // explicit cap the compact card is the fallback frame, which can leave room for
            // every requested whole body.
            const frames = {
              structured: flags.compact || structuredFallback ? undefined : requestedFrame,
              compact: flags.compact || structuredFallback ? requestedFrame
                : requestedMaxFrameTokens !== undefined ? compactFrame(requestedMaxFrameTokens, true) : undefined
            };
            const built = new Map<string, object>();
            const plan: ContextFrameOutputPlan = {
              maxTokens: responseMaxTokens,
              frames: (["structured", "compact"] as const).filter(kind => frames[kind] !== undefined),
              bodies: requestedSkillRels.filter(rel => returnsBody(projections.get(rel)!.whole)),
              persistSelection: selection => {
                if (selection.frame === "structured") persistRenderedContextArtifacts(runtimeStore, bundle, frame);
              },
              build: (kind, withBodies, floorOverrun) => {
                const key = JSON.stringify([kind, [...withBodies].sort(), floorOverrun]);
                const known = built.get(key);
                if (known) return known;
                const resources = Object.fromEntries(requestedSkillRels.map(rel => {
                  const projection = projections.get(rel)!;
                  return [rel, floorOverrun ? projection.floorOverrun : withBodies.has(rel) ? projection.whole : projection.withheld];
                }));
                const response = attachContextFrameOutputPlan(
                  deliverySource
                    ? attachContextDeliverySource({ ...frames[kind]!, resources }, deliverySource)
                    : { ...frames[kind]!, resources }, plan);
                built.set(key, response);
                return response;
              }
            };
            // The CLI writer repeats this selection on its complete stdout and emits that result.
            // This one measures the undecorated response, for callers that have no writer.
            const selected = selectContextFrameOutput(plan, response => `${JSON.stringify(response)}\n`);
            if (flags.json !== true) plan.persistSelection?.(selected);
            return selected.payload;
          }
          return withDelivery(requestedMaxFrameTokens !== undefined && frame.diagnostics.budget?.overBudget
            ? { ...renderCompactContextFrame(frame, framePurpose, tuning, requestedMaxFrameTokens, true), readRecipe }
            : { ...frame, readRecipe });
        } catch (error) {
          if (error instanceof UnknownWorkspaceError) return unknownWorkspacePayload(error, hasNoConfiguredStore(runtimeStore));
          throw error;
        }
  }

  if (commandEquals(command, "hook-postcompact")) {
        // This handler is reachable only for `hook-postcompact`; keeping the literal type prevents
        // Stop/PreCompact-only closeout branches from being copied back into this block unnoticed.
        const eventName = "PostCompact" as const;
        const isToolEvent = command === "hook-pretool" || command === "hook-permission-request" || command === "hook-posttool";
        const toolName = flags.tool ? String(flags.tool) : undefined;
        // The --json hook path no longer substitutes a silent `hub.get_context` default when --tool
        // is omitted — it masked the operator's omission and recorded a decision on a tool the agent
        // never called. Require it explicitly; the --harness path reads tool_name from the payload.
        if (isToolEvent && !toolName) {
          throw new Error(
            `${command} requires --tool (the tool being gated/recorded). On the --harness path the tool name comes from the hook payload; on the --json path pass --tool explicitly.`
          );
        }
        // --tool-input/--tool-output are the first-class flags for the tool payload; --subject and
        // --content stay accepted as legacy aliases so existing callers keep working. The --harness
        // path takes these from the hook payload (tool_input/tool_response) and needs neither flag.
        const hookToolInput = flags.toolInput
          ? parseMaybeJson(String(flags.toolInput))
          : flags.subject
            ? parseMaybeJson(String(flags.subject))
            : undefined;
        const hookToolOutput = flags.toolOutput
          ? parseMaybeJson(String(flags.toolOutput))
          : flags.content
            ? parseMaybeJson(String(flags.content))
            : undefined;

        // Advisory --json parity with the binding --harness posture layer: an agent's own native
        // primitive (Read/Bash/Write, or a namespaced file.write/shell.bash) is a LOCAL tool, not a
        // hub-catalog tool. The raw evaluateHookEvent below catalog-miss-BLOCKS it — the exact friction
        // the Hermes report flagged. Route a recognised native primitive through classifyHarnessPreTool,
        // which fails open for a clean local tool but STILL runs the inspectors, so a destructive `Bash`
        // or a secret write is not silently allowed; map its decision back into the --json shape.
        if ((command === "hook-pretool" || command === "hook-permission-request") && toolName && isAgentNativeLocalTool(toolName)) {
          const surface = assertSurface(String(flags.surface));
          const sessionId = resolveSessionId(flags.session);
          const runId = flags.runId ? String(flags.runId) : undefined;
          const taskId = flags.taskId ? String(flags.taskId) : undefined;
          const cwd = flags.projectRoot ? String(flags.projectRoot) : undefined;
          const toolPathResolutions = resolveToolPathResolutions(hookToolInput, cwd);
          const input = { workspaceId, projectId, actorId, surface, sessionId, runId, taskId, cwd, toolPathResolutions, eventName, toolName, toolInput: hookToolInput };
          const snapshot = runtimeStore.snapshot();
          const config = harnessEnforcementConfig(findHarnessProfile(snapshot, input), {
            mode: parseEnforcementMode(process.env.SERAI_ENFORCEMENT)
          });
          const decision = classifyHarnessPreTool(snapshot, input, config);
          if (decision.persist) await persistHarnessDecision(decision);
          const mappedDecision = decision.permission === "deny" ? "block" : decision.permission === "ask" ? "needs_approval" : "allow";
          return {
            decision: mappedDecision,
            reason: decision.reason,
            requiredAction: decision.requiredAction,
            category: decision.category,
            surface,
            toolName,
            advisory: true
          };
        }

        const loadedSkillNames = flags.loadedSkill ? String(flags.loadedSkill).split(",").map((item) => item.trim()).filter(Boolean) : undefined;
        const skillOutcomes = flags.skillOutcomes ? validateSkillOutcomes(parseMaybeJson(String(flags.skillOutcomes))) : undefined;
        // skills.continuous-learning.v1 D7: the skill-outcomes reminder and the opportunistic Skill
        // Forge aggregation (+ cross-actor recommendations) now live in the shared closeout spine
        // (persistHookEvaluationOnHostStore) so the CLI and MCP surfaces run them identically. Both
        // results are stamped on the evaluation below (transport picks the reminder's call form).

        const hookEvaluationInput = {
          workspaceId,
          projectId,
          actorId,
          surface: assertSurface(String(flags.surface)),
          sessionId: flags.session ? String(flags.session) : undefined,
          runId: flags.runId ? String(flags.runId) : undefined,
          eventName,
          task: flags.task ? String(flags.task) : undefined,
          taskHint: flags.taskHint ? String(flags.taskHint) : undefined,
          goalId: goalIdFromFlag(flags.goal),
          sessionIntent: sessionIntentFromFlag(flags.intent),
          toolName,
          toolInput: hookToolInput,
          toolOutput: hookToolOutput,
          approvalId: flags.approvalId ? String(flags.approvalId) : undefined,
          loadedSkillNames,
          skillOutcomes,
          // Subagent lifecycle context (hook-subagent-start/stop); ignored by other events.
          fanOutGroupId: flags.fanOutGroupId ? String(flags.fanOutGroupId) : undefined,
          subagentSessionId: flags.subagentSessionId ? String(flags.subagentSessionId) : undefined
        } satisfies Parameters<typeof evaluateHookEvent>[1];
        const executionPlan = planHookEvaluation(runtimeStore.snapshot(), hookEvaluationInput);
        const executionContext = createHookExecutionContext(
          executionPlan,
          resolveContextReadTuning(runtimeStore.snapshot(), workspaceId)
        );
        if (executionContext.tuning.kind !== "resolved") {
          throw new Error("PostCompact execution plan did not resolve tuning.");
        }
        const tuning = executionContext.tuning.value;
        const tunedHookInput = { ...hookEvaluationInput, tuning };
        const benchCollector = await newBenchTraceCollector(workspaceId, {
          tuning,
          sessionRef: flags.session ? String(flags.session) : undefined
        });
        const evaluation = await evaluateHookWithExternalAntiPatterns(tunedHookInput, benchCollector, {
          plan: executionPlan
        });
        enqueueFailureSearchSignatureBestEffort(tunedHookInput, flags.projectRoot ? String(flags.projectRoot) : process.cwd());
        persistHookEvaluationOnHostStore({
          store: runtimeStore,
          evaluation,
          workspaceId,
          projectId,
          actorId,
          surface: assertSurface(String(flags.surface)),
          sessionId: flags.session ? String(flags.session) : undefined,
          runId: flags.runId ? String(flags.runId) : undefined,
          toolName,
          materializeWarRoom: true,
          transport: "cli",
          loadedSkillNames,
          skillOutcomes,
          tuning,
          onSkillForgeObservation: (observation) => persistSkillForgeObservation(observation),
          onSkillReflectionLane: await loadSkillReflectionHandler(evaluation)
        });
        await flushRuntimeStore?.();
        await persistBenchTraces(benchCollector);
        // skillOutcomesReminder + opportunisticSkillForgeAggregation are stamped on the evaluation by
        // the shared closeout spine, so they ride through `rest` — no per-surface assignment needed.
        const { context: _context, contextArtifacts: _contextArtifacts, ...rest } = evaluation;
        return rest;
  }

  throw new Error(`Unsupported session command: ${command}`);
}
