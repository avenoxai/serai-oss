#!/usr/bin/env node
import "./cli-entry-state.js";
import { hostFlowlyPathOptions, validateHermesHomeSelection, type FlowlyPathOptions } from "./skill-roots.js";
import { promoteAgentEnrollmentScope } from "@serai/core";
import {
  assertCurrentHubTokenActor,
  createHookExecutionContext,
  planHookEvaluation
} from "@serai/core/hook";
import { assertActiveHubTokenEnrollment } from "./hub-token-auth.js";
import { unresolvedAgentTokenMessage } from "./agent-token-diagnostic.js";
import "../startup-color-env.mjs";
import { homedir } from "node:os";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Args, Command, Flags, flush, handle } from "@oclif/core";
import {
  applyOnboardPlan,
  assertOnboardSurface,
  defaultRepoRoot,
  detectOnboardSurfaces,
  onboardSurfaces,
  parseConnectSurfaces,
  planConnect,
  planOnboard,
  planSkillCopy,
  skillsRootForSurface,
  summarizeOnboardPlan,
  writeSkillLayout,
  readSkillLayout,
  type OnboardSurface
} from "./onboard.js";
import { assertSkillLayoutAvailable } from "./skill-layout-gate.js";
import { planConnectSkillMirror, runConnectSkillMirror, runSyncSkillsCommand } from "./sync-skills.js";
import { dispatchScopeLookupProblem, isScopeNotFoundError, withStaleScopeHint } from "./scope-errors.js";
import { fetchMem0SearchHits, resolveMem0HostCredential } from "./mem0-host.js";
import { createMem0ProviderAdapter } from "./mem0-provider-adapter.js";
import { applyHermesRuntimeObservation, ensureClaudeMcpServer, inspectWiring, isAdvisoryWiringCheck, removeClaudeMcpServer, removeFlowlyMcpServer, renderSurfaceSkillSyncLine, restartHint, scopeWiringReportToSurface, SERAI_MCP_SERVER_NAME, seraiMcpServerEntry, type SurfaceWiring, type WiringCheck, type WiringReport, HOOK_TRUST_CHECK_NAMES } from "./wire.js";
import {
  buildDoctorExecutionPlan,
  buildDoctorIdentityReport,
  buildProbeResult,
  buildUnboundProbeResult,
  deriveDoctorRestartReport,
  doctorIdentityVerified,
  executeDoctorPlan,
  findProbeReceipt,
  hydrateDoctorStoreForPlan,
  type DoctorExecutionPlan
} from "./doctor-probe.js";
import { resolveCodebaseBypass } from "./bypass-marker.js";
import { applyConnectNever, applyConnectSuccessHygiene, purgeSeraiGlobalHookRegistrations, sessionStartOfferForUnboundRepo } from "./offered-repos.js";
import { hubCliBundleExternalRuntimeError, hubCliOclifTarget, inspectHubCliBundle, runningFromHubCliBundle } from "./bundle-info.js";
import { displayShellQuote, hookCommandNeedle, hubCommand, resolveHubDisplayInvocation, resolveHubInvocationParts } from "./hub-invocation.js";
import {
  effectiveHubShimTarget,
  ensureLocalHubShims,
  hubShimDoctorFixPrefix,
  inspectHubCommandAvailability,
  type HubCommandAvailability
} from "./hub-shim.js";
import { buildEmbeddingScopeSync, ensureSyncDaemon, type RealtimeClientLike } from "./sync-daemon.js";
import { restartSyncDaemonAfterUpdate, type RestartSyncDaemonResult } from "./sync-daemon-ensure.js";
import { computeSyncDaemonBuildStamp } from "./sync-daemon-build.js";
import { harnessRefreshSections } from "./harness-sections.js";
import { buildMcpLaunchBuildContract, mcpServerLaunchPlan, runMcpServe } from "./mcp-serve.js";
import { agentEnrollmentFallbackWarning, describeObservedRuntime, detectInvokingSurface, resolveEffectiveSurface, type EffectiveSurfaceResolution } from "./surface-detect.js";
import { captureAuthenticatedHookAdvisory, type AuthenticatedHookAdvisory, CODEX_DECLARED_CLOSEOUT_VERDICT_METADATA_KEY, codexDeclaredCloseoutVerdictDigest, codexSessionCloseoutEventId, codexVerdictCloseoutEventId, type CodexDeclaredCloseoutVerdict, doctorProbeArmPath, finalizeHookMirror, fleetHookScope, hasNoConfiguredStore, hookDeadlineSurface, hookExecutionContextFromOutput, latestHookPhase, persistSkillForgeObservationOnStore, renderHarnessHookDeadline, renderHarnessInternalError, resolveAuthenticatedScope as resolveAuthenticatedScopeCore, resolveHarnessHookOutput, resolveToolPathResolutions, startHookProfile, summarizeEscalatedPersonalSkillSync } from "./harness-hook-core.js";
import { recordHarnessContextEmission, writeContextStdout } from "./harness-context-delivery.js";
import { contextFrameOutputPlan, renderCliJsonOutput, selectContextFrameOutput, type CliJsonOutputPipeline } from "./dispatch/context-frame-output.js";
import { armHookDeadline, awaitDeferredHookWork, hookBudgetEventForCommand, hookDeadlineHoldsProcess, hookDeferredBackstopAtMs, hookOverrunMetadata, hookOverrunStoreMode, raceHookDeadline, recordHookBudgetExceeded, remainingHookBudgetMs, resolveHookBudgetMs, settleDeferredHookWork, settleHookDeadline, takeHookProcessElapsedMs, type HookDeadlineRaceOptions } from "./hook-budgets.js";
import { collectHookLatency } from "./hook-latency.js";
import { spawnAutoInvoke } from "./harness-auto-invoke.js";
import { enqueueFailureSearchSignatureBestEffort, hookMem0FailureSearchDebugEnabled } from "./failure-search-queue.js";
import { harnessSessionStartUpdate, hermesPendingOutboxSummary, readSessionStartHousekeeping, recordSessionStartHousekeeping, renderSessionStartHarnessInjection, renderSessionStartHousekeepingPointer, renderSkillsSyncSummary, runHubOwnedSessionSkillSync } from "./harness-session-start.js";
import {
  agentConfigMode,
  agentConfigPath,
  applyScopedLocalStore,
  buildClaimUrl,
  defaultHubUrl,
  listAgentConfigs,
  readAgentConfig,
  recordScopedLocalStore,
  resolveAgentToken,
  resolvePersistedAgentToken,
  writeAgentConfig,
  findGitRoot,
  findProjectConfigPath,
  projectBindingFromCwd,
  readHubInitConfig,
  applyProjectBindingDefault,
  shouldIgnoreBindingInDemoMode,
  resolveMachineLabel,
  resolveScopeDecision,
  resolveRepoBinding,
  commandExemptFromRepoUnbound,
  LOCAL_UNSCOPED_COMMANDS,
  resolveSeraiCacheDir,
  repoBindingIsUnbound,
  repoUnboundCopy,
  ensureSeraiCacheGitignore,
  seraiCacheGitignored,
  cacheGitignoreEntry,
  DEFAULT_PROJECT_FLAG,
  DEFAULT_WORKSPACE_FLAG,
  plainVerbStoreSelectionMissedSurface,
  type AgentConfig,
  type RepoUnboundScope
} from "./agent-config.js";
import {
  applyConnectRepoBinding,
  bindInitProject,
  forgetDisconnectedBinding,
  recordedBindingCandidates,
  retireRepoBinding,
  discoverGitRemoteOrigin,
  gitRemoteToSlug,
  planNewInitProject
} from "./repo-binding-init.js";
import type { PurgeIdentityProblem, PurgeRevokeOutcome } from "./disconnect-purge.js";
import {
  SERAI_BLOCK_START,
  applyConnectMemoryBlocks,
  removeConnectMemoryBlocks
} from "./memory-blocks.js";
import { resolveLocalVectorScorerFactory } from "./embedding-rank.js";
import {
  scrubCliOutputPayload,
  serializeJsonPayload,
  isErrorEnvelopePayload,
  recipeOutputRoute,
  type CliOutputScrubOptions,
  type CliIssuedCapabilityRoute
} from "./output-scrub.js";
import {
  CliProblemError,
  type CliProblem,
  asCliProblem,
  attachCliBackend,
  backendUnavailableProblem,
  bindingProblemFromCause,
  cliBackendFromStoreKind,
  cliProblemFromPayload,
  mutationCommandFor,
  isMutationCommand,
  localOnlyCliProblem,
  missingArgumentValueProblem,
  mutationBackendProblem,
  nearestFlagSuggestion,
  renderCliProblem as renderBaseCliProblem,
  renderRecoveredWriteWarning,
  renderContextSelectionPersistenceWarning,
  renderWarmupHydrationWarning,
  safeCliOutputText,
  staleBindingProblem,
  truncatedIdHintFromFlags,
  unsetStoreBindingProblem,
  unsetStoreWorkspaceProblem,
  UNSET_STORE_UNKNOWN_WORKSPACE_HINT,
  validateCliCommand
} from "./cli-problem.js";
import {
  cachedAgentFirstContractHash,
  cachedContextFrameContractHash,
  cachedHydratedContextFrame,
  contextFrameContractCachePath,
  rememberContextFrameContractHash
} from "./dispatch/context-frame-cache.js";
import {
  activeRoleKernelHydrationOptions,
  actorFlagWasProvided,
  argvRequestsJson,
  cliDispatchHydrationOptionsForLabel,
  commandVariantFor,
  compactSkillForgeAggregatePayload,
  compactSkillForgeEvaluation,
  createPollWaiter,
  flagWasProvided,
  hydrationEventNameForCliCommand,
  invocationEnvelopeExitStatus,
  manifestValidationExitStatus,
  invokeToolExitStatus,
  isArgvParseError,
  isMachineOutputRequested,
  isNonexistentFlagError,
  normalizeRuntimeFlags,
  parseErrorMessage,
  positionalAfterVerb,
  printParseError,
  projectFlagWasProvided,
  redactArgvParseError,
  resolveRuntimeId,
  surfaceFlagWasProvided,
  workspaceFlagWasProvided
} from "./dispatch/helpers.js";
import {
  finishAndPersistLatency,
  latencySurfaceFromFlags,
  newBenchTraceCollector,
  newLatencyTracer,
  persistBenchTraces
} from "./bench/latency-telemetry.js";
// Registers once at boot; the adapter defers the MCP SDK until a session opens.
import "./mcp-client-adapter.js";
import { handleLocalCacheLifecycleCommand } from "./local-cache-lifecycle.js";
import { deferUntilAfterOutput, discardPostOutputTasks, drainPostOutputTasks } from "./post-output-tasks.js";
import { flushStoreUnlessFinalized } from "./store-flush-finalization.js";
import { resolveCommandSurface } from "./surface-resolution.js";
import {
  attachCliHydrationDegradedEnvelope,
  attachHydrationEnvelope,
  buildCliHydrationDegradedEnvelope,
  markHydrationDependentResult
} from "./dispatch/honest-reads.js";
import {
  attachDurableWriteProblem,
  beginIdempotencyKeyCapture,
  consumeDeclaredIdempotencyKey,
  executeWithHonestWrites
} from "./dispatch/honest-writes.js";
import { buildDoctorRuntimeReport, collectDoctorProcessCensus, composeDoctorOperationalReport } from "./doctor-census.js";
import { collectHostResourcePressure, doctorHostResourcesFromTestEnv } from "./host-resource-pressure.js";
import {
  REDRIVABLE_DLQ_ERROR_KIND_HELP,
  ARCHIVE_RETAINED_HELP,
  DISCARD_RECOVERABLE_HELP,
  REDRIVE_ERROR_CONTAINS_HELP,
  REQUEUE_REFUSED_HELP
} from "./sync-triage-help.js";
import { evaluateHookWithLocalSkillOutcomeOverlay } from "./local-skill-outcome-overlay.js";
import { harnessUpdateCommand, hasGovernedSessionStartReceipt, isHostedEnrollmentBackend, resolveConnectState } from "./connect-state.js";
import {
  buildCanonicalSet,
  collectCrossSurfaceSkillForks,
  diffSurface,
  renderCrossSurfaceForkLines,
  SKILL_SURFACES,
  isSurfaceHarnessInstalled,
  summarizeDrift,
  surfaceHasHooksOnDisk,
  type ArtifactDiff,
  type CrossSurfaceFork,
  type SurfaceDriftSummary
} from "./harness-manifest.js";
import { loadInstalled, removeInstalled, writeInstalled } from "./harness-state.js";
import { reconcileHarness, shouldSuppressRepoDocWrites, stampBaseline } from "./harness-reconcile.js";
import {
  buildHarnessContextInjection,
  harnessEventByCommand,
  harnessTelemetry,
  isHarnessHookCommand,
  isLocalReadOnlyDiagnosticCommand,
  isLocalSurfaceTokenCommand,
  parseHarnessHookPayload,
  readHarnessStdin,
  type HarnessHookPayload
} from "./harness-hook.js";
import {
  resolveAgentFirstContract,
  buildWarRoomSnapshot,
  redactWarRoomSnapshotForViewer,
  resolveResourceViewer,
  computeCanonicalKey,
  computeGovernanceRoi,
  computeHubHealth,
  computeSkillAdoptionFromDataset,
  createHealthScoreSnapshot,
  createApprovalPlan,
  createConnectorProviderAttemptReceipt,
  createReceipt,
  createRuntimeStore,
  scopeReceipts,
  getDatasetHydrationDiagnostics,
  scratchpadSessionStartNote,
  hydrationErrorPayload,
  hydrationSectionsForCliCommand,
  contextCollectionNames,
  addAgentSkill,
  composioUserId,
  createFeatureCheckpoint,
  createComposioRestAdapter,
  type Mem0ImportRecord,
  type HubHealthProjection,
  type SkillAdoptionReadout,
  enableConnector,
  aggregateSkillForgeObservations,
  analyzeSkillStaleness,
  agentSkillProposalEmbeddingText,
  applyPreparedSkillForgeEmbeddings,
  materializeCrossActorCluster,
  slugifySkillName,
  applySkillForgeFeedback,
  classifyHarnessPreTool,
  quickClassifyHarnessPreTool,
  isAgentNativeLocalTool,
  harnessUnreachableDecision,
  applyEnforcementPosture,
  harnessEnforcementConfig,
  parseEnforcementMode,
  renderPreToolOutput,
  renderCodexPermissionRequest,
  renderHarnessContext,
  renderClaudeCodeStop,
  evaluateHookEvent,
  evaluateHookEventFromBundle,
  evaluateHookEventWithMem0FailureSearch,
  isFailurePostToolEvent,
  benchTraceCaptureEnabled,
  runWithLatencyTracer,
  buildContextOutputDraft,
  captureContextDelivery,
  contextDeliverySource,
  copyContextDeliverySource,
  evaluateSkillForge,
  buildContextFrameFromBundle,
  countTokens,
  renderCompactContextFrame,
  retrieveForContext,
  buildMem0MemorySearchRequest,
  persistHookEvaluationOnHostStore,
  readSessionCloseoutOverlayOnStore,
  readSessionCloseoutSignalsOnStore,
  remoteSkillHintEmbeddingEnabled,
  resolveSkillHintArmRequest,
  resolveSkillHintPlan,
  skillHintAnnArmEnabled,
  persistContextArtifacts,
  stampSkillHintPlanTelemetryOnHookEvaluation,
  findHarnessProfile,
  buildHostContextBundle,
  resolveWorkspaceTuning,
  contextReadHydrationOptions,
  enforceContextReadRequirements,
  resolveContextReadRequirementsForInput,
  resolveContextReadTuning,
  getRuntimeSupabaseClient,
  activateWorkspaceMember,
  assertHubTokenBinding,
  changeWorkspaceMemberRole,
  coerceReceiptUsageReport,
  invokeToolThroughHub,
  exportSkill,
  getSkill,
  getHubTokenSecret,
  listSkills,
  listExtensionReadiness,
  listToolsForScope,
  planToolRoute,
  planSkillCuration,
  parseRecipeManifestProjection,
  registerMcpConnection,
  prepareSkillForgeEmbeddings,
  advanceRecommendationRevision,
  checkRecommendationRevision,
  runEventKinds,
  runStatuses,
  skillForgeDecisionQueryText,
  skillForgeFeedbackVerdictForDismissalReason,
  toolExecutorBackends,
  resolveSkillForgeTuning,
  resolveMemoryProviderContext,
  assertMemoryMode,
  memoryModeUsesMem0,
  mergeMem0SearchHits,
  resolveMem0Connection,
  resolveMem0CredentialOnStore,
  detectMem0Signals,
  resolveActorForSurface,
  UnknownWorkspaceError,
  resolveActorAccess,
  resolveToolAccessForActor,
  resolveOwnerElevation,
  listOwnerElevationGrants,
  grantOwnerElevationOnStore,
  revokeOwnerElevationOnStore,
  sha256,
  summarizeEnrichmentEnvelope,
  validateSkillOutcomes,
  resolveSessionlessSkillOutcomes,
  incrementRetrievalUsage,
  recordToolEnrichmentFeedback,
  toolEnrichmentFacets,
  claimWorkflowTaskViaStore,
  storedSessionIntentFromValue,
  isVersionedResourceKind,
  listSkillImprovements,
  assignableSeatRoles,
  listAgentRegistrationsForScope,
  buildDelegationBrief,
  delegateTaskViaStore,
  computeDelegationWatchSignal,
  parseFleetSupervisorLanes,
  reapWorkflowRunsOnStore,
  runDueWorkflowSchedulesViaStore,
  runWorkflowScheduleNowViaStore,
  registerLocalToolOnStore,
  seatProfileEventTypes,
  seatProfileInjectionModes,
  seatProfileStatuses,
  seatProfileVisibilities,
  disableWorkspaceMember,
  goalStatuses,
  HOOK_EVENT_NAMES,
  hubTokenAuthIsRequired,
  inviteWorkspaceMember,
  soulEventTypes,
  soulInjectionLifecycles,
  soulInjectionModes,
  soulStatuses,
  soulVisibilityValues,
  validateSkillPackage,
  verifyHubToken,
  generateAgentToken,
  generateClaimCode,
  hashSecret,
  hashClaimCode,
  previewToken,
  previewClaimCode,
  resolveSkillImprovementOnStore,
  runGardenerPassOnStore,
  persistMirrorSnapshot,
  projectScopedDatasetView,
  readSyncState,
  actorSupportsSurface,
  resolveSessionStartHubAdoptionWindowAuthorityCounts,
  assertDeclaredNoSkillReason,
  assertSkillCloseoutUnavailableClaim,
  SCRATCHPAD_LABEL_GUIDANCE,
  SKILL_LAYOUTS,
  parseSkillLayout,
  type SecretMutableStore
} from "@serai/core";
import type {
  AgentSurface,
  AgentHarnessProfile,
  ContextCollectionLimits,
  ContextCollectionName,
  ContextReadRequirements,
  ContextSource,
  EncryptionKeyScope,
  HarnessHookOutput,
  HarnessPreToolDecision,
  HookEvaluation,
  HookEvaluationOptions,
  HookEvaluationInput,
  HookEventName,
  HostSkillReflectionHandler,
  HubStoreHydrationFacetName,
  IntegrationProvider,
  ContextFrameFacetId,
  ContextFrameInclude,
  BenchTraceCollector,
  BenchContextOutputPayload,
  LatencyTracer,
  ContextBundle,
  GoalStatus,
  MemoryMode,
  RetrievalUsageRecord,
  ToolEnrichmentFacet,
  ToolEnrichmentFeedbackVerdict,
  ToolEnrichmentUsedItem,
  DocumentRecord,
  DocumentRevision,
  HubDataset,
  McpConnection,
  PreparedSkillForgeEmbeddings,
  RetrievalSourceKind,
  RetrievalBudgetMode,
  ResourceAudience,
  ResourceVersionOperation,
  RiskLevel,
  RunEventKind,
  RunStatus,
  SensitivityLevel,
  SeatRole,
  SeatTemplateCapabilities,
  SeatTemplateToolDefault,
  ShareableResourceKind,
  SharePermission,
  CompactionArtifactKind,
  ComposioAuthLinkResult,
  DelegationMessageKind,
  DelegationMessageStatus,
  SeatProfileEventType,
  SeatProfileInjectionMode,
  SeatProfileStatus,
  SeatProfileVisibility,
  SoulEventType,
  SoulInjectionLifecycle,
  SoulInjectionMode,
  SoulStatus,
  SoulVisibility,
  InboundEventStatus,
  ImportSurface,
  SkillCandidate,
  SkillForgeFeedbackVerdict,
  SkillForgeObservation,
  SkillSignalKind,
  ToolExecutorBackend,
  TriggerKind,
  TriggerManagedBy,
  TriggerStatus,
  VersionedResourceKind,
  WarRoomEventType,
  WorkflowScheduleTargetKind,
  WorkflowLiveKind,
  WorkflowLiveStatus,
  WorkflowTaskStatus
} from "@serai/core";
import {
  runtimeStore,
  runtimeStoreExtras,
  initializeRuntimeStoreForRoot,
  initializePlainCommandRuntimeStore,
  currentHydrationTiming,
  getRuntimeContext,
  getRuntimeContextFromSnapshot,
  hydrateRuntimeStore,
  flushRuntimeStore,
  beginRuntimeTrackedWriteBatch,
  consumeRuntimeTrackedWriteBatch,
  persistSkillForgeEvaluation,
  refreshRuntimeStoreForPoll,
  resetHydrationTiming,
  registerConnectContextSource,
  verifyConnectSurfaceContext,
  connectSourceId,
  attachMirrorReadEnvelope,
  currentMirrorReadHydration,
  invalidateSessionStartMirrorForHarnessProfileChange,
  isSelectedMirrorFirstWrite,
  beginLiveTrackedWriteBatch,
  consumeLiveTrackedWriteBatch,
  liveStoreBackendKind,
  releaseMirrorFirstWriteSelection,
  resolveStoreForCommand
} from "./runtime-store.js";
import { applyConnectConfigs, readHermesRuntimeAttestationKey } from "./connect-config.js";
import { HOOK_FLAG_SCHEMA } from "./hook-flag-schema.js";

export interface RepoBenchRewardAdjacency {
  label: "repo bench reward (separate stream)";
  score: number;
  floorsOk?: boolean;
  commitReady?: boolean;
  presentAxisCount?: number;
  worstAxisKey?: string | null;
  scoredAt?: string;
  path: string;
  source: "benchReport" | "history";
}

export type SkillAdoptionCliPayload = SkillAdoptionReadout & {
  command: "skills-adoption";
};

export type HubHealthCliPayload = HubHealthProjection & {
  command: "health";
  lastSnapshot?: {
    id: string;
    computedAt: string;
    age: string;
    scoreVersion: string;
  };
  snapshot?: {
    id: string;
    computedAt: string;
    scoreVersion: string;
  };
  repoBenchReward?: RepoBenchRewardAdjacency;
};

function formatAge(fromIso: string, toIso: string): string {
  const from = Date.parse(fromIso);
  const to = Date.parse(toIso);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return "unknown";
  const seconds = Math.max(0, Math.floor((to - from) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function newestBenchHistoryPath(root: string): string | undefined {
  const historyDir = join(root, ".bench", "history");
  if (!existsSync(historyDir)) return undefined;
  return readdirSync(historyDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => {
      const path = join(historyDir, name);
      return { path, mtimeMs: statSync(path).mtimeMs };
    })
    .sort((left, right) => right.mtimeMs - left.mtimeMs)[0]?.path;
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanField(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseRepoBenchReward(path: string, source: RepoBenchRewardAdjacency["source"]): RepoBenchRewardAdjacency {
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`bench report is not a JSON object: ${path}`);
  }
  const record = raw as Record<string, unknown>;
  const score = numberField(record, "score") ?? (
    record.eval && typeof record.eval === "object" && !Array.isArray(record.eval)
      ? numberField(record.eval as Record<string, unknown>, "score")
      : undefined
  );
  if (score === undefined) throw new Error(`bench report missing numeric score: ${path}`);
  return {
    label: "repo bench reward (separate stream)",
    score,
    floorsOk: booleanField(record, "floorsOk"),
    commitReady: booleanField(record, "commitReady"),
    presentAxisCount: numberField(record, "presentAxisCount"),
    worstAxisKey: stringField(record, "worstAxisKey") ?? null,
    scoredAt: stringField(record, "scoredAt"),
    path,
    source
  };
}

function readRepoBenchReward(flags: Record<string, unknown>): RepoBenchRewardAdjacency | undefined {
  if (flags.benchReport) {
    const path = resolve(String(flags.benchReport));
    if (!existsSync(path)) throw new Error(`bench report not found: ${path}`);
    return parseRepoBenchReward(path, "benchReport");
  }
  const latest = newestBenchHistoryPath(process.cwd());
  if (!latest) return undefined;
  try {
    return parseRepoBenchReward(latest, "history");
  } catch {
    return undefined;
  }
}

async function loadSkillReflectionHandler(evaluation: HookEvaluation): Promise<HostSkillReflectionHandler | undefined> {
  if (!evaluation.skillForgeRecommendation || (evaluation.event.eventName !== "Stop" && evaluation.event.eventName !== "PreCompact")) {
    return undefined;
  }
  const moduleUrl = new URL(
    import.meta.url.includes("/dist/")
      ? "../../../packages/core/dist/skill-reflection.js"
      : "../../../packages/core/src/skill-reflection.ts",
    import.meta.url
  ).href;
  try {
    const module = await import(moduleUrl) as { reflectOnSkillForgeCloseout?: HostSkillReflectionHandler };
    return module.reflectOnSkillForgeCloseout;
  } catch (error) {
    if (runningFromHubCliBundle()) {
      throw hubCliBundleExternalRuntimeError("skill reflection", moduleUrl, error);
    }
    throw error;
  }
}

function requireActorForCommand(actorId: string, command: string): string {
  if (!actorId) throw new Error(`${command} requires an actor; pass --actor or use a bound agent token/surface.`);
  return actorId;
}

function composioAdapterFromEnv() {
  const apiKey = process.env.SERAI_COMPOSIO_API_KEY ?? process.env.COMPOSIO_API_KEY;
  return apiKey ? createComposioRestAdapter({ apiKey }) : undefined;
}

function composioToolManifestItems(value: unknown): Array<Record<string, unknown>> {
  let candidate: unknown[] = [];
  if (Array.isArray(value)) {
    candidate = value;
  } else if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.tools)) candidate = record.tools;
    else if (Array.isArray(record.items)) candidate = record.items;
  }
  return candidate.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)));
}

import {
  assertApprovalDecision,
  assertCompactionArtifactKind,
  assertGatedRisk,
  assertHarnessEnforcementMode,
  assertHookEvent,
  assertIntegrationProvider,
  assertMcpTransport,
  assertRunEventKind,
  assertRunStatus,
  assertSensitivity,
  assertSkillForgeFeedbackVerdict,
  assertSkillSignalKind,
  assertSoulInjectionLifecycle,
  assertSurface,
  assertToolExecutorBackend,
  assertWorkflowScheduleStatus,
  assertWorkflowScheduleTargetKind,
  parseContextCollectionLimits,
  parseContextFrameIncludes,
  goalIdFromFlag,
  parseMaybeJson,
  parseMetadata,
  parseRecordPayload,
  parseRetrievalBudget,
  sessionIntentFromFlag,
  assertStrictIsoTimestamp,
  parseStringRecord,
  parseUsedRetrievalItems,
  parseSurfaceList,
  preflightCliArguments
} from "./cli-validators.js";
import {
  contextFrameIncludes,
  parseContextFramePurposeFlag,
  workflowScheduleStatuses,
  workflowTaskStatuses,
  type ContextFramePurposeFlag
} from "./cli-enums.js";
import { buildCommandHelpPayload, buildCommandsPayload, commands, renderCommandHelp } from "./cli-help.js";
import { resolveSessionId, resolveSessionIdentity } from "./session-attribution.js";

/** Parse a `hub update --snooze` duration (e.g. "24h", "90m", "3600s") into an ISO end time. */
function parseSnoozeUntil(value: string, nowMs: number = Date.now()): string {
  const match = value.trim().match(/^(\d+)\s*([smhd]?)$/i);
  if (!match) throw new Error(`--snooze must be a duration like 24h, 90m, or 3600s (got "${value}").`);
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error(`--snooze must be a positive safe integer duration (got "${value}").`);
  }
  const unit = (match?.[2] ?? "h").toLowerCase();
  const factor = unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "d" ? 86_400_000 : 3_600_000;
  const untilMs = nowMs + amount * factor;
  if (!Number.isFinite(untilMs)) {
    throw new Error(`--snooze duration is too large (got "${value}").`);
  }
  const until = new Date(untilMs);
  if (!Number.isFinite(until.getTime())) {
    throw new Error(`--snooze duration is too large (got "${value}").`);
  }
  return until.toISOString();
}

function parseKnownFacetHashes(raw: unknown): Partial<Record<ContextFrameFacetId, string>> | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("--knownFacetHashes must be a JSON object of facet id to hash.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("--knownFacetHashes must be a JSON object of facet id to hash.");
  }
  const allowed = new Set<ContextFrameFacetId>(["contract", "persona", "projectAbout", "toolRouteContract", "delta"]);
  const out: Partial<Record<ContextFrameFacetId, string>> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!allowed.has(key as ContextFrameFacetId)) {
      throw new Error(`Unsupported context-frame facet hash id: ${key}.`);
    }
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`knownFacetHashes.${key} must be a non-empty string.`);
    }
    out[key as ContextFrameFacetId] = value;
  }
  return out;
}

function memoryModeFromFlag(value: unknown): MemoryMode {
  return assertMemoryMode(value === undefined || value === null || value === "" ? process.env.SERAI_MEMORY_MODE ?? "mem0" : String(value));
}

const CLI_L2_DEFAULT_REPS = 4;
const CLI_L2_DEFAULT_CONCURRENCY = 6;
// FW-L8-c: one default, one source. This used to be a second literal that had already drifted
// from packages/bench (`high` here, `medium` there), so `hub bench-l2` and `hub bench-l2 run`
// advertised different efforts for the same agent-under-test. The agent default is still read from
// @serai/bench itself, but only when a bench verb dispatches: the bench barrel and the bench
// handlers are loaded lazily so no other verb pays to link them (C-OPT-cli-lazy-mcp-bench).
async function loadCliL2Defaults() {
  const { L2_AGENT_DEFAULTS } = await import("@serai/bench");
  return {
    reps: CLI_L2_DEFAULT_REPS,
    concurrency: CLI_L2_DEFAULT_CONCURRENCY,
    agent: L2_AGENT_DEFAULTS
  };
}

// Delivered-output token accounting (token-accounting-coverage.md Option B): the U
// denominator must price what the hub injected into the agent, not which internal
// decision happened to create it. At the single CLI --json output choke point we count
// the EXACT serialized payload — agent-neutral across wide bootstrap (session-start) and
// narrow pull (document-context/skill-get/mem0-search), which otherwise emit no
// frame.compile/retrieval.rank and let U read the hub as ~0.
const CONTEXT_OUTPUT_KINDS: Record<string, BenchContextOutputPayload["outputKind"]> = {
  "session-start": "session-start",
  "start": "session-start",
  "context-frame": "context-frame",
  context: "context-bundle",
  load: "load",
  "handoff-load": "load",
  documents: "document",
  "document-content": "document",
  "document-context": "document",
  "document-search": "document",
  "document-lines": "document",
  "document-history": "document",
  "document-backlinks": "document",
  "document-provenance": "document",
  "document-gardener": "document",
  "document-graph": "document",
  "mem0-search": "memory",
  "mem0-status": "memory",
  "mem0-offload-plan": "memory",
  "skill-get": "skill",
  "skill-list": "skill",
  "skill-find": "skill",
  "skill-use": "skill"
};

function contextOutputKindForCommand(commandVariant: string): BenchContextOutputPayload["outputKind"] | undefined {
  return CONTEXT_OUTPUT_KINDS[commandVariant];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

const READ_TIMING_COMMANDS: Record<string, true> = {
  "context-frame": true,
  "skill-get": true,
  "skill-list": true,
  "skill-find": true
};

function isReadTimingCommand(commandVariant: string, payload: unknown): boolean {
  if (READ_TIMING_COMMANDS[commandVariant]) return true;
  if (commandVariant !== "invoke-tool" || !isPlainRecord(payload)) return false;
  const receipt = isPlainRecord(payload.receipt) ? payload.receipt : undefined;
  return receipt?.riskLevel === "read";
}

function hydrationDegradedEnvelope(commandSections?: readonly HubStoreHydrationFacetName[]) {
  if (!runtimeStoreExtras) return undefined;
  const degraded = runtimeStoreExtras.lastHydrationDegrade;
  const tableStatuses = getDatasetHydrationDiagnostics(runtimeStoreExtras.snapshot())?.tables;
  return buildCliHydrationDegradedEnvelope(
    degraded,
    tableStatuses,
    commandSections
  );
}

function renderCliProblem(
  problem: CliProblem,
  options: Parameters<typeof renderBaseCliProblem>[1]
): string {
  // A command that renders a problem failed, even though `run()` then returns normally and
  // `Hub.finally` sees no error: drop any work it deferred until after its output (the Jev shadow
  // draw beside `hub receipts`), so a failed command never runs its follow-up.
  discardPostOutputTasks();
  return renderBaseCliProblem(problem, {
    ...options,
    ...(options.json
      ? {
          decorateJsonPayload: (payload: { error: CliProblem }) =>
            attachCliHydrationDegradedEnvelope(payload, hydrationDegradedEnvelope())
        }
      : {})
  });
}

function attachReadTimings(input: { commandVariant: string; payload: unknown; startedAt: number; finishedAt?: number; commandSections?: readonly HubStoreHydrationFacetName[] }): unknown {
  const payload = attachCliHydrationDegradedEnvelope(input.payload, hydrationDegradedEnvelope(input.commandSections));
  if (
    !isReadTimingCommand(input.commandVariant, input.payload) ||
    !isPlainRecord(input.payload) ||
    !isPlainRecord(payload)
  ) return payload;
  const hydration = currentHydrationTiming();
  return {
    ...payload,
    timings: {
      totalMs: (input.finishedAt ?? Date.now()) - input.startedAt,
      hydrationMs: hydration.hydrationMs,
      degradedFacets: hydration.degradedFacets
    }
  };
}

function refreshContextFrameWireDiagnostics(commandVariant: string, payload: unknown, serialized: string): unknown {
  const isFramePayload = isPlainRecord(payload) && payload.version === "context-frame.v1";
  if ((commandVariant !== "context-frame" && commandVariant !== "context") || !isFramePayload || !isPlainRecord(payload.diagnostics)) {
    return payload;
  }
  return {
    ...payload,
    diagnostics: {
      ...payload.diagnostics,
      wireBytes: Buffer.byteLength(serialized),
      wireTokens: countTokens(serialized, "mixed")
    }
  };
}

function projectCliMcpConnection(connection: McpConnection | undefined): McpConnection | undefined {
  if (!connection || connection.transport !== "http" || typeof connection.endpoint !== "string") return connection;
  try {
    const parsed = JSON.parse(connection.endpoint) as unknown;
    if (!isPlainRecord(parsed) || typeof parsed.url !== "string" || !parsed.url.trim()) return connection;
    const credentialHeaders = isPlainRecord(parsed.credentialHeaders) ? parsed.credentialHeaders : undefined;
    const credentialRef =
      connection.credentialRef ??
      (typeof credentialHeaders?.Authorization === "string" ? credentialHeaders.Authorization : undefined) ??
      (typeof credentialHeaders?.authorization === "string" ? credentialHeaders.authorization : undefined);
    return {
      ...connection,
      endpoint: parsed.url,
      ...(credentialRef ? { credentialRef } : {})
    };
  } catch {
    return connection;
  }
}

// Emits one context.output trace for content-returning commands. Best-effort and
// gated on SERAI_BENCH_TRACE=1 — zero cost when capture is off or the command does not
// return hub content. `serialized` MUST be the exact string written to stdout.
async function emitContextOutputTrace(input: {
  commandVariant: string;
  workspaceId?: string;
  projectId?: string;
  sessionRef?: string;
  serialized: string;
  sourceCarrier?: unknown;
}): Promise<void> {
  if (!benchTraceCaptureEnabled()) return;
  const outputKind = contextOutputKindForCommand(input.commandVariant);
  if (!outputKind || !input.workspaceId) return;
  const collector = await newBenchTraceCollector(input.workspaceId, { sessionRef: input.sessionRef });
  if (!collector?.enabled) return;
  const draft = buildContextOutputDraft({
      at: new Date().toISOString(),
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      sessionRef: input.sessionRef,
      command: input.commandVariant,
      outputKind,
      serialized: input.serialized
    });
  if (draft.payload.kind === "context.output") draft.payload.delivery = captureContextDelivery({
    source: contextDeliverySource(input.sourceCarrier), serialized: `${input.serialized}\n`, transport: "cli.stdout"
  });
  collector.emit(draft);
  await persistBenchTraces(collector);
}

// Assemble a context bundle with the live mem0 enrichment leg. The shared read requirement is
// hydrated and validated first. Project relevance, connection/credential resolve, framePurpose-aware deadline,
// live search + local-vector ranking, persist — now lives in ONE core orchestrator
// (buildHostContextBundle, ctx-audit-v1 P2), shared byte-for-byte with the MCP server. This CLI
// host injects only the pieces that are genuinely host-owned: the store snapshot/hydrate/persist,
// the network fetch (fetchMem0SearchHits, wrapped with the deadline the orchestrator computes), and
// the local-vector scorer factory over the mirrored cache. The CLI does NOT opt into the internal-
// retrieval preference: without a live mem0 credential it still ranks semantically off the local
// vector cache via the mem0-live-search skip path (the MCP surface prefers its pgvector arm
// instead). The two `getRuntimeContext` fallthroughs assemble inside the
// store and do not capture retrieval.rank (v1 limit); frame/hint traces still emit downstream.
async function buildContextWithExternalMemory(
  input: Parameters<typeof getRuntimeContext>[0] & { framePurpose?: string; externalMemory?: boolean; memoryMode?: MemoryMode },
  collector?: BenchTraceCollector,
  // `persist: false` (the SessionStart harness preview) records nothing: no retrieval receipt, no
  // exposures, no skill view marks. The store's fallback arm persists inside the store itself, so a
  // non-persisting read that would reach it refuses instead of writing.
  options: { skipHydrate?: boolean; persist?: boolean; shouldPersist?: () => boolean; signal?: AbortSignal; operation?: "frame" | "session-start" } = {}
): Promise<ContextBundle> {
  const requirements = resolveContextReadRequirementsForInput(input, options.operation);
  if (!options.skipHydrate) {
    await hydrateRuntimeStore({ workspaceId: input.workspaceId, projectId: input.projectId }, {
      ...contextReadHydrationOptions(requirements), signal: input.signal ?? options.signal
    });
  } else {
    enforceContextReadRequirements(runtimeStore.snapshot(), requirements, runtimeStore.capabilities.backendKind, input);
  }
  const tuning = input.tuning ?? resolveContextReadTuning(runtimeStore.snapshot(), input.workspaceId);
  const persist = options.persist !== false;
  const tunedInput = { ...input, tuning };
  return buildHostContextBundle(
    {
      snapshot: () => runtimeStore.snapshot(),
      fallback: persist
        ? (bundleInput) => {
            if (options.shouldPersist?.() === false) throw new Error("context-frame build expired");
            return getRuntimeContextFromSnapshot(bundleInput, { shouldPersist: options.shouldPersist, signal: options.signal });
          }
        : () => {
            throw new Error(
              "A read-only context build reached the store's fallback arm, which records context artifacts. " +
              "`session-start --harnessPreview` needs the live-search boot path: a resolved actor, external memory on, a boot frame."
            );
          },
      fetchHits: (request, credential, timeoutMs, signal) => fetchMem0SearchHits({
        url: request.url,
        body: request.body,
        credential,
        timeoutMs,
        signal: options.signal && signal && typeof AbortSignal.any === "function"
          ? AbortSignal.any([options.signal, signal])
          : signal ?? options.signal
      }),
      resolveCredential: (credentialRef) => resolveMem0CredentialOnStore(runtimeStore, {
        workspaceId: tunedInput.workspaceId,
        projectId: tunedInput.projectId,
        credentialRef
      }),
      scorerFactory: (scorerInput, now) => resolveLocalVectorScorerFactory({
        cacheDir: resolveSeraiCacheDir(process.cwd()),
        forceRefresh: scorerInput.forceRefresh,
        signal: scorerInput.signal,
        now
      }),
      ...(persist ? { persist: (bundle: ContextBundle) => {
        if (options.shouldPersist?.() !== false) persistContextArtifacts(runtimeStore, bundle);
      } } : {})
    },
    tunedInput,
    collector
  );
}

// D6: failure-shaped hook events use local lexical precedents synchronously. The
// old remote mem0 semantic lookup remains available only behind an explicit debug
// flag; normal hooks enqueue a sanitized failure signature for the sync daemon.
async function evaluateHookWithExternalAntiPatterns(
  input: HookEvaluationInput,
  collector?: BenchTraceCollector,
  hookOptions: Omit<HookEvaluationOptions, "benchTrace"> = {}
): Promise<HookEvaluation> {
  const dataset = runtimeStore.snapshot();
  const options: HookEvaluationOptions = { ...hookOptions, ...(collector ? { benchTrace: collector } : {}) };
  if (!isFailurePostToolEvent(input) || !hookMem0FailureSearchDebugEnabled()) return evaluateHookEvent(dataset, input, options);
  const connection = resolveMem0Connection(dataset, input.workspaceId, input.projectId, input.actorId);
  const credential = await resolveMem0CredentialOnStore(runtimeStore, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    credentialRef: connection?.credentialRef
  });
  return evaluateHookEventWithMem0FailureSearch({
    dataset,
    hookInput: input,
    connection,
    credentialAvailable: Boolean(credential),
    enabled: process.env.SERAI_NO_EXTERNAL_MEMORY?.trim() === "1" ? false : undefined,
    options,
    fetchHits: async (request) => fetchMem0SearchHits({
      url: request.url,
      body: request.body,
      credential: credential ?? "",
      timeoutMs: 1500
    })
  });
}

/**
 * Default root for project-level writes and doctor checks: the enclosing git
 * root rather than a package cwd. `--projectRoot` remains the explicit override.
 */
function defaultProjectRoot(): string {
  const cwd = process.cwd();
  return findGitRoot(cwd) ?? cwd;
}



/**
 * Per-repo project binding (`hub init`).
 *
 * Mirrors Decision 8 + Section 15.1 of `reports/onboardingwizard.md`: auto-detect
 * the project from `git remote get-url origin` and only fall back to a prompt
 * (or, in v0, an explicit `--project` flag) when the inference is ambiguous.
 * Writes `.serai/config.json` (mode 0644 — committed to git like `.nvmrc`); with
 * `--global`, writes `~/.serai/config.json` as the user-wide default instead.
 */
interface HubInitOptions {
  cwd: string;
  homeDir: string;
  workspaceId: string;
  actorId: string;
  force: boolean;
  global: boolean;
  projectOverride?: string;
  projectName?: string;
}

interface HubInitResult {
  mode: "bound" | "created" | "rebound";
  configPath: string;
  scope: "project" | "global";
  project: { id: string; name: string; slug: string };
  gitRemote?: string;
  candidates: { id: string; name: string; slug: string }[];
  notes: string[];
}

function isSessionBootstrapCommand(command: string): boolean {
  return command === "session-start" || command === "start";
}

function surfaceMismatchError(provenance: EffectiveSurfaceResolution): Error {
  return new Error(
    [
      "Surface mismatch",
      `This session is running on ${describeObservedRuntime(provenance)}, but bootstrap requested ${provenance.requestedSurface}.`,
      "Correction was disabled by --strictSurface.",
      `Use: hub start --task "..." — or, to run as ${provenance.requestedSurface} anyway (e.g. a Codex process under a Claude Code shell), re-run with --surface ${provenance.requestedSurface} --forceSurface.`
    ].join("\n")
  );
}

// Read/write footgun guard (dogfood 2026-06-25): `version`/`receipt`/`goal` read by name to an
// agent but WRITE in reality, and they silently ignore a bare positional id — so an agent
// "inspecting" `hub version <id>` accidentally records a version/receipt/goal. Detect a
// UUID-shaped argv token that is NOT a flag value (its predecessor is not a `-…` flag).
const WRITE_VERB_STRAY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function strayPositionalId(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? "";
    if (WRITE_VERB_STRAY_UUID_RE.test(token) && (i === 0 || !(argv[i - 1] ?? "").startsWith("-"))) {
      return token;
    }
  }
  return undefined;
}

const WRITE_VERB_READER_REDIRECT: Record<string, string> = {
  version: "`hub version` prints build metadata; `hub versions` reads resource history; recording requires --operation plus --resourceId/--name/--subject.",
  receipt: "`hub receipts` reads receipts; `hub receipt` RECORDS a manual receipt (write) — pass --tool/--status/--content to record.",
  goal: "`hub goals` reads goals; `hub goal` CREATES a goal (write) — pass --name to create."
};

function actorForSurface(snapshot: ReturnType<typeof runtimeStore.snapshot>, input: {
  workspaceId: string;
  projectId?: string;
  actorId?: string;
  surface: AgentSurface;
}) {
  if (!input.actorId) return undefined;
  return snapshot.actors.find((actor) =>
    actor.id === input.actorId &&
    actor.workspaceId === input.workspaceId &&
    (!input.projectId || !actor.projectId || actor.projectId === input.projectId) &&
    // Match the actor's full registered surface set so a multi-surface actor (codex-primary, also
    // wired for claude-code) is not falsely flagged as a surface mismatch on claude-code (F1a).
    actorSupportsSurface(actor, input.surface)
  );
}

function resolveBootstrapSurfaceFlags(command: string, flags: Record<string, unknown>, options: { hookSurface?: boolean } = {}): {
  flags: Record<string, unknown>;
  provenance?: EffectiveSurfaceResolution;
} {
  if (!isSessionBootstrapCommand(command) && !options.hookSurface) return { flags };
  const requestedSurface = assertSurface(String(flags.surface ?? "codex"));
  const provenance = resolveEffectiveSurface({
    requestedSurface,
    surfaceFlagProvided: surfaceFlagWasProvided(),
    strictSurface: flags.strictSurface === true,
    forceSurface: flags.forceSurface === true,
    hookSurface: options.hookSurface,
    env: process.env
  });
  if (provenance.corrected && provenance.strict) throw surfaceMismatchError(provenance);
  return {
    flags: {
      ...flags,
      surface: provenance.effectiveSurface,
      surfaceProvenance: provenance
    },
    provenance
  };
}

/** Hard exit once every earlier `process.stdout/stderr.write` has reached its pipe (async on macOS). */
async function exitAfterStdioFlush(code: number): Promise<never> {
  await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
  await new Promise<void>((resolve) => process.stderr.write("", () => resolve()));
  process.exit(code);
}

/** What one full-CLI hook fire has resolved so far, so a budget deadline can degrade with it (HUBREV-P4). */
interface HarnessHookFireState {
  projectRoot: string;
  advisory?: AuthenticatedHookAdvisory;
  flagsForHook?: Record<string, unknown>;
  storeMode?: "mirror" | "network";
  sessionId?: string;
  /** Set once the decision reached stdout/stderr. */
  emittedExitCode?: number;
}

export class Hub extends Command {
  private preDispatchBindingValidated = false;
  /**
   * Exit status owed by the last governed tool call a verb made through `invokeGovernedCliTool`
   * (`hub dataset ingest`, `hub memory record`, `hub mode set`, ...). Undefined when the verb made
   * no governed call. Same allowlist as `hub invoke-tool` (`invokeToolExitStatus`): only a call
   * the hub actually ran keeps exit 0.
   */
  private governedCliToolExitStatus: 0 | 1 | undefined;
  private governedCliFailure?: import("@serai/core").HubErrorEnvelope;
  static description = "Operate the Serai agent hub control plane.";
  static strict = false;
  private dispatchHydrationSections?: HubStoreHydrationFacetName[];
  private parsedMemoryNamespaceProvided?: boolean;
  private parsedSurfaceProvided?: boolean;

  static flags = {
    actor: Flags.string({ description: HOOK_FLAG_SCHEMA.actor.description }),
    agentCaller: Flags.string({ description: "mem0 agent-caller value used for agent account signup." }),
    acknowledgedSimilarSkill: Flags.string({ description: "Comma-separated similar skill ids already read before an intentional create-new fork." }),
    appliesToSurface: Flags.string({ description: "Comma-separated agent surfaces a Soul profile applies to. Omit for all surfaces." }),
    approvalId: Flags.string({ description: "Approval id used to satisfy a gated hook." }),
    approvalSequence: Flags.string({
      aliases: ["approval-sequence"],
      description: "fleet remote: comma-separated exact one-time host-command approval ids in spawn order."
    }),
    approval: Flags.string({ description: "Approval id to approve or deny." }),
    apiKey: Flags.string({ description: "Test-only mem0 API key capture escape hatch. Prefer --mem0OutputPath so key material is not echoed in shell command logs." }),
    acceptSecretRisk: Flags.string({ description: "Override document content secret detection with a required risk-acceptance reason recorded on the document receipt." }),
    authConfigId: Flags.string({ description: "Composio auth config id for hosted connector auth." }),
    checkpointId: Flags.string({ description: "Checkpoint id for rollback planning." }),
    contributionReceiptId: Flags.string({ description: "Newest skill-body write receipt expected by skill rollback." }),
    confidence: Flags.string({ description: "Memory confidence between 0 and 1." }),
    content: Flags.string({ description: "Memory content, receipt output payload, or uniform text body alias for delegation task verbs." }),
    contentFile: Flags.string({ description: "Path to authored content, or - to read stdin, for scratchpad, tool-issue, intake, skill-install, skill-merge, encrypt, and other larger-body commands (keeps plaintext and shell metacharacters out of argv)." }),
    contentBase64: Flags.string({ description: "Base64 document content for document-create/document-update." }),
    contextSource: Flags.string({ description: "Context source id for a document." }),
    localIndex: Flags.string({ description: "Optional rebuildable local SQLite document index file for document-search/document-reindex." }),
    queryEmbeddingFile: Flags.string({ description: "Local JSON file with an existing query vector and exact provider/model/dimensions/inputVersion; document-search makes no provider call." }),
    embeddingFile: Flags.string({ description: "Local JSON array of up to 256 existing lineage-stamped document vectors for document-reindex --localIndex." }),
    indexCursor: Flags.string({ description: "Exact source/scope-bound JSON cursor returned by the preceding local document archive or prune batch." }),
    indexTable: Flags.string({ options: ["embedding_docs", "embedding_repo_chunks"], description: "Archived document embedding relation to index locally; defaults to embedding_docs." }),
    pruneIndex: Flags.boolean({ description: "Remove one bounded batch of stale/deleted vectors from the optional local document index." }),
    versionId: Flags.string({ description: "Newest skill-body version expected by skill rollback." }),
    sourceRevision: Flags.string({ description: "Comma-separated source revision ids distilled by document-compile." }),
    sourceChunk: Flags.string({ description: "Comma-separated source chunk ids distilled by document-compile." }),
    callbackUrl: Flags.string({ description: "Composio hosted auth callback URL." }),
    credentialRef: Flags.string({ description: "Vault/provider credential reference. Never pass raw secrets." }),
    anchor: Flags.string({ description: "Comma-separated Soul anchor phrases." }),
    reap: Flags.boolean({ description: "doctor: SIGTERM orphan bench sync daemons the census found, only when census, pidfile and command line all name the same bench home. Never SIGKILL, never deletes." }),
    abandonStalled: Flags.boolean({ aliases: ["abandon-stalled"], description: "runs reap escalation: abandon provably-dead non-terminal tasks (never-claimed or lease-less past --olderThanHours) so their runs settle. Requires --olderThanHours." }),
    apply: Flags.boolean({ description: "Apply the command's reviewed plan. Plan-capable commands default to read-only." }),
    requestApproval: Flags.boolean({ aliases: ["request-approval"], description: "skill rollback: request a one-shot approval bound to the current plan hash." }),
    drain: Flags.boolean({ description: "hermes-pending: drain the approved Hermes pending records into the Hub materialization root and terminalize them. Requires --yes." }),
    ensure: Flags.boolean({ description: "sync-daemon: register the current repository scope and ensure a detached daemon is running, then return immediately." }),
    archive: Flags.boolean({ description: "cache triage-outbox: gzip dropped records when applying (default on)." }),
    branch: Flags.string({ description: "Git branch for vault sync." }),
    corpus: Flags.string({ description: "Corpus directory for bench-run. Defaults to packages/bench/corpus/public." }),
    battery: Flags.string({ description: "Battery directory for bench-l2. Defaults to packages/bench/battery/v10." }),
    baselineReport: Flags.string({ aliases: ["baseline-report"], description: "Baseline bench-l2 report for knob-sweep or paired-battery comparison." }),
    frameReport: Flags.string({ aliases: ["frame-report"], description: "Frame report consumed by bench-l2 knob-sweep or paired-battery." }),
    candidates: Flags.string({ description: "Static self-improvement candidate manifest directory. Defaults to fleets/self-improve-tuning/candidates." }),
    cyclesRoot: Flags.string({ aliases: ["cycles-root"], description: "Self-improvement cycle artifact root. Defaults to fleets/self-improve-tuning/cycles." }),
    decisionKind: Flags.string({ description: "bench-traces filter: retrieval.rank, frame.compile, hints.skills, hints.tools, hook.decision, or context.output." }),
    arms: Flags.string({ description: "Comma-separated L2 arms: off, incumbent, candidate.", default: "off,incumbent" }),
    reps: Flags.integer({ description: "L2 repetitions per task/arm.", default: CLI_L2_DEFAULT_REPS }),
    suite: Flags.string({ description: "Benchmark suite for bench-latency-run: standard, frontend, or full.", default: "standard" }),
    baseUrl: Flags.string({ description: "Frontend benchmark hub base URL, e.g. http://app.localhost:3091." }),
    marketingUrl: Flags.string({ description: "Frontend benchmark marketing base URL, e.g. http://localhost:3091." }),
    browserPath: Flags.string({ description: "Chromium-compatible browser executable for frontend benchmarks." }),
    headful: Flags.boolean({ description: "Run frontend benchmark browser visibly instead of headless." }),
    startWeb: Flags.boolean({ description: "Start the Next.js web app in demo mode before running the frontend benchmark." }),
    webMode: Flags.string({ description: "How --startWeb boots the web app: dev (next dev, fast, default) or build (next build + next start, production-representative TTFB).", options: ["dev", "build"], default: "dev" }),
    routeLimit: Flags.integer({ description: "Limit discovered frontend routes for local smoke runs." }),
    routeFilter: Flags.string({ description: "Filter discovered frontend routes by id/path substring." }),
    cacheMode: Flags.string({ description: "Frontend cache modes to measure: cold,warm,cold-only,warm-only.", default: "cold,warm" }),
    viewport: Flags.string({ description: "Frontend benchmark viewport as WIDTHxHEIGHT.", default: "1440x1000" }),
    profiles: Flags.string({ description: "Frontend device/motion/network profiles: desktop,mobile,reduced-motion,throttled, or all." }),
    apiProbeLimit: Flags.integer({ description: "Limit frontend safe GET API probes for smoke runs." }),
    noApiProbes: Flags.boolean({ description: "Disable frontend safe GET API probes." }),
    port: Flags.integer({ description: "Port used when --startWeb starts the local web app.", default: 3091 }),
    seed: Flags.integer({ description: "Deterministic L2 shuffle/report seed.", default: 1 }),
    concurrency: Flags.integer({ description: "L2 live-run concurrency cap.", default: CLI_L2_DEFAULT_CONCURRENCY }),
    maxCellStarts: Flags.integer({ aliases: ["max-cell-starts"], description: "Run-global hard cap on new L2 cell starts.", default: 240 }),
    maxTotalTokens: Flags.integer({ aliases: ["max-total-tokens"], description: "Run-global post-cell token ceiling; exhaustion starts no further cells.", default: 4_000_000 }),
    wallClockSeconds: Flags.integer({ aliases: ["wall-clock-seconds"], description: "Run-global active wall-clock ceiling in seconds.", default: 14_400 }),
    candidateOverride: Flags.string({ description: "JSON tuning override values for bench-run L0 pair mode or candidate bench-workspace proposal/activation." }),
    proposePromotion: Flags.boolean({ description: "Create an approval-gated incumbent tuning proposal when the L2 candidate is promotion-eligible." }),
    adapter: Flags.string({ description: "L2 agent-under-test backend: codex (gpt-6-astra, default) or claude (Opus, headless). Selects which adapter drives live cells.", default: "codex" }),
    model: Flags.string({ description: "Override the fleet spawn or L2 agent model id. Fleet lanes default from their resolved provider adapter." }),
    live: Flags.boolean({ description: "Run live L2 cells through the selected adapter. Default is dry-run plan only." }),
    boundary: Flags.string({ description: "Comma-separated Soul boundaries." }),
    batchSize: Flags.integer({ description: "Documents per docs embed-repair embedding batch.", default: 50 }),
    body: Flags.string({ description: "Soul profile body/instructions." }),
    benchReport: Flags.string({ description: "Path to a measure:all JSON report to display beside `hub health` as repo bench reward (separate stream)." }),
    snapshot: Flags.boolean({ description: "Persist this hub health projection as a health_score_snapshots row when explicitly requested." }),
    spaceUnify: Flags.boolean({ aliases: ["space-unify"], description: "skill-embed-backfill: plan rows outside the current canonical embedding space; --apply performs the re-embedding." }),
    yes: Flags.boolean({ description: "Confirm an explicitly destructive operator action after reviewing its plan and recovery export." }),
    days: Flags.integer({ description: "Rolling window in days for read-side projections (skills-adoption)." }),
    topN: Flags.integer({ description: "Leaderboard size for skills-adoption." }),
    description: Flags.string({ description: "Skill or resource description." }),
    dedupDecision: Flags.string({ description: "Skill dedup decision after reading similar skills: create-new, update-existing, or abandon." }),
    decision: Flags.string({ description: "Approval decision: approve (or approved), deny (or denied), or reject (or rejected)." }),
    ownerOverride: Flags.boolean({ description: "Record an explicit owner override for a same-owner approval or delegation answer. The override is stamped on the resolution receipt; the hub cannot distinguish an assigned delegate from its orchestrator when they share an actor id." }),
    documentId: Flags.string({ description: "Document id for document read/update/archive commands." }),
    dryRun: Flags.boolean({ aliases: ["dry-run"], description: "Plan connect without writing files or registering context sources." }),
    benchPurge: Flags.string({ aliases: ["bench-purge"], description: "Janitor raw-bench posture: blocked or coverage-gated. Core validates the value, but CLI tenant authority cannot execute global SQL; configure system maintenance through server-hosted MCP." }),
    benchSpanRetention: Flags.string({ aliases: ["bench-span-retention"], description: "Janitor raw bench-span retention valve: off or bounded (default off). Read only by janitor plan/run; every other janitor subcommand rejects it by name." }),
    benchDays: Flags.integer({ aliases: ["bench-days"], description: "Janitor bench-row retention in days (default 14). Read only by janitor plan/run; every other janitor subcommand rejects it by name." }),
    eventDays: Flags.integer({ aliases: ["event-days"], description: "Janitor hub-event retention in days (default 90). Read only by janitor plan/run; every other janitor subcommand rejects it by name." }),
    expiresInMinutes: Flags.integer({ aliases: ["expires-in-minutes"], description: "Lifecycle plan expiry in minutes (default 15). Read only by janitor plan/run; every other janitor subcommand rejects it by name." }),
    planId: Flags.string({ aliases: ["plan-id"], description: "Frozen lifecycle plan id for janitor apply." }),
    planHash: Flags.string({ aliases: ["plan-hash"], description: "Frozen plan hash for guarded apply commands (for example janitor or Hermes pending recovery)." }),
    manifestId: Flags.string({ aliases: ["manifest-id"], description: "Cold-tier manifest id for lifecycle coverage, read, or isolated restore." }),
    coldCursor: Flags.string({ aliases: ["cold-cursor"], description: "Opaque continuation returned by janitor read, bound to the verified archive and filter." }),
    coldMaxBytes: Flags.integer({ aliases: ["cold-max-bytes"], description: "Maximum archive bytes janitor read may download and verify (default 16 MiB, ceiling 256 MiB)." }),
    coldBucket: Flags.string({ aliases: ["cold-bucket"], description: "Private Supabase Storage bucket for immutable lifecycle evidence." }),
    restoreTarget: Flags.string({ aliases: ["restore-target"], description: "Isolated restore-drill target id." }),
    holdId: Flags.string({ aliases: ["hold-id"], description: "Lifecycle legal-hold id to release." }),
    registryId: Flags.string({ aliases: ["registry-id"], description: "Typed lifecycle registry entry id." }),
    partitionKey: Flags.string({ aliases: ["partition-key"], description: "Closed cold-tier partition key in YYYY-MM form." }),
    schemaVersion: Flags.string({ aliases: ["schema-version"], description: "Cold-tier safe row schema version." }),
    artifactPattern: Flags.string({ aliases: ["artifact-pattern"], description: "Lifecycle hold object/artifact glob." }),
    metric: Flags.string({ description: "Dot-namespaced metric key for metrics trend." }),
    dim: Flags.string({ multiple: true, description: "Repeatable metric dimension filter as k=v." }),
    window: Flags.string({ description: "Metric snapshot window label, e.g. 7d, run, or point." }),
    fix: Flags.boolean({ description: "cache doctor: apply conservative local fixes (prune stale registry refs and compact acknowledged outbox only)." }),
    cacheDir: Flags.string({ description: "cache triage-outbox: Serai cache directory (defaults to the current repo cache)." }),
    cacheBudgetBytes: Flags.integer({ aliases: ["cache-budget-bytes"], description: "Local cache lifecycle warning budget in bytes (default 10 GiB)." }),
    dropMethods: Flags.string({ description: "cache triage-outbox: comma-separated outbox methods to archive and drop.", default: "appendSkillForgeCluster" }),
    method: Flags.string({ description: "cache redrive-dlq: only re-drive dead letters for this outbox method." }),
    errorKind: Flags.string({ aliases: ["error-kind"], description: REDRIVABLE_DLQ_ERROR_KIND_HELP }),
    errorContains: Flags.string({ aliases: ["error-contains"], description: REDRIVE_ERROR_CONTAINS_HELP }),
    requeueRefused: Flags.boolean({ aliases: ["requeue-refused"], description: REQUEUE_REFUSED_HELP }),
    archiveRetained: Flags.boolean({ aliases: ["archive-retained"], description: ARCHIVE_RETAINED_HELP }),
    discardRecoverable: Flags.boolean({ aliases: ["discard-recoverable"], description: DISCARD_RECOVERABLE_HELP }),
    noArchive: Flags.boolean({ aliases: ["no-archive"], description: "cache triage-outbox: discard dropped records instead of writing a gzip archive." }),
    noSkillImport: Flags.boolean({ aliases: ["no-skill-import"], description: "Skip the connect-time local-skill mirror pass (your on-disk skills stay local only, never staged to the hub)." }),
    skillLayout: Flags.string({ aliases: ["skill-layout"], options: [...SKILL_LAYOUTS], description: "hub connect: skill install layout. `flat` (default) installs every skill at the surface's top level; `nested` installs only the top-level four and moves the domain sub-skills under serai-agent-bootstrap/references/skills so they stop competing for the harness description budget. The persisted layout is followed by hub update and hub doctor." }),
    never: Flags.boolean({ description: "Do not connect this repo; write .serai-bypass and keep Serai silent here." }),
    adoptUnmanaged: Flags.boolean({ aliases: ["adopt-unmanaged"], description: "sync-skills: adopt unmanaged local Serai-owned skills that differ from the shipped bundle, stamping explicit local-modified provenance." }),
    endpoint: Flags.string({ description: "MCP endpoint or provider connection endpoint/reference." }),
    expectedRevision: Flags.integer({ description: "Expected recommendation revision for stale-row protection." }),
    email: Flags.string({ description: "Email address for a pending workspace invite." }),
    executorBackend: Flags.string({ description: "Executor backend for invoke-tool overrides." }),
    file: Flags.string({ description: "Path to a JSON input file." }),
    fields: Flags.string({ description: "task-status/task-claim/task claims-widen: comma-separated compact fields to return (claimToken, lease, status, laneClaims, version, receiptId, pendingMessages). Implies --compact; taskId is always included." }),
    expiresInSeconds: Flags.integer({ aliases: ["expires-in-seconds"], description: "Hub token lifetime in seconds.", default: 900 }),
    benchDrop: Flags.string({ aliases: ["bench-drop"], description: "metrics:guard — bench.hublift_pp drop (pp) treated as a regression. Default 10." }),
    healthDrop: Flags.string({ aliases: ["health-drop"], description: "metrics:guard — health.* score drop treated as a regression. Default 0.05." }),
    threshold: Flags.string({ multiple: true, description: "metrics:guard — repeatable metric=drop override, e.g. --threshold roi.executed_rate=0.1." }),
    fileRef: Flags.string({ description: "Comma-separated file references for handoffs." }),
    blockers: Flags.string({ description: "Comma-separated blockers for handoff-open. Unioned with any blockers carried in a --content package." }),
    errorRecovery: Flags.string({ description: "Non-obvious failure recovery lesson for Skill Forge." }),
    event: Flags.string({ description: "Hook event name.", default: "PreToolUse" }),
    enforcement: Flags.string({ description: "Harness enforcement posture override for hook-pretool and hook-permission-request: binding blocks/asks, advisory records recommendations only." }),
    runEvent: Flags.string({ description: "Run event type, e.g. ToolRequested, ReceiptWritten, or RunFinished." }),
    runStatus: Flags.string({ description: "Run status. runs: list only runs in this status; run-event: the status recorded on the event; both accept running, waiting_approval, blocked, succeeded, failed, or cancelled. task-complete and lane done: the terminal status to settle the task with: succeeded (default), failed, or blocked." }),
    bundle: Flags.boolean({ description: "Write a redacted diagnostics support bundle JSON file." }),
    bundleInfo: Flags.boolean({ description: "Emit hub CLI bundle provenance and dynamic-import dispositions, then exit." }),
    autoArtifact: Flags.boolean({ description: HOOK_FLAG_SCHEMA.autoArtifact.description }),
    redaction: Flags.string({ description: "Diagnostics redaction policy.", default: "support_safe" }),
    harness: Flags.boolean({ description: HOOK_FLAG_SCHEMA.harness.description }),
    harnessPreview: Flags.boolean({ description: "session-start --harness: a read-only run of the installed SessionStart hook. Reads the same stdin payload and prints the same hook envelope through the same adapter, but writes nothing: no hook event, receipt, context exposures, skill view marks, session intent, bench or latency traces, local caches, mirror, or sync daemon, and the harness self-update only detects (never writes). Set SERAI_HARNESS_PREVIEW_OUT=<file> to also receive the session handler's structured result as JSON." }),
    help: Flags.boolean({ char: HOOK_FLAG_SCHEMA.help.char, description: HOOK_FLAG_SCHEMA.help.description }),
    version: Flags.boolean({ char: "V", description: "Print CLI build version metadata and exit." }),
    probe: Flags.boolean({ description: "hub doctor: positive-probe trust check. Arms a nonce and proves a lifecycle hook actually FIRES (writes a nonce-stamped receipt), not just that it is installed (dogfood-recon R11). One-shot scan of the receipt ledger; run it again after firing a hook with SERAI_PROBE_NONCE set." }),
    deep: Flags.boolean({ description: "hub doctor: perform one authenticated hub round trip. Default doctor is local-only; --probe implies --deep and also hydrates receipts." }),
    nonce: Flags.string({ description: "hub doctor --probe: the probe nonce to scan for. Export the same value as SERAI_PROBE_NONCE in your agent session before firing a hook. Defaults to a generated UUID. NOTE: a bare `hub doctor --probe` generates a fresh nonce no running session saw, so it reports trust:failed until you arm and re-run with --nonce." }),
    eventType: Flags.string({ description: "Soul evolution event type.", default: "agent-reflection" }),
    force: Flags.boolean({ description: "Overwrite differing files during onboard. Skill files already matching the source are left alone." }),
    forceSkill: Flags.boolean({ description: "Treat this Skill Forge pass as explicitly requested by a human." }),
    format: Flags.string({ description: "Projection format for import/export operations: json or yaml.", default: "json" }),
    full: Flags.boolean({ description: "Return expanded payloads where supported; skill-list/skill-find remain summary-only. vault commands retain their existing full-manifest behavior. fleet launch: return the whole plan/localPlan/manifest/delegation payload instead of the compact per-lane summary." }),
    global: Flags.boolean({ description: HOOK_FLAG_SCHEMA.global.description }),
    head: Flags.string({ description: "Expected vault git HEAD sha passed by local hooks." }),
    homeDir: Flags.string({ description: HOOK_FLAG_SCHEMA.homeDir.description }),
    hubToken: Flags.string({ description: "Short-lived Serai/Supabase JWT bound to user, workspace, and optional actor." }),
    integrationPattern: Flags.string({ description: "Repeatable connector/tool-routing pattern for Skill Forge." }),
    json: Flags.boolean({ description: HOOK_FLAG_SCHEMA.json.description }),
    skills: Flags.boolean({ description: "hub import: include on-disk skills. With neither --skills nor --mcp, imports both." }),
    mcp: Flags.boolean({ description: "hub import: include on-disk MCP servers. With neither --skills nor --mcp, imports both." }),
    key: Flags.string({ description: "Encryption key id." }),
    keyScope: Flags.string({ description: "Encryption key scope.", default: "project" }),
    limit: Flags.integer({ description: "Maximum records to return. hub tools: bounds the scoped catalog page at 100; the shared default of 16 applies even when you do not type the flag, and a bounded page reports returned/limit/truncated. cache redrive-dlq: cap how many dead letters one invocation re-queues, oldest sequence first; the shared default is ignored unless you type the flag.", default: 16 }),
    collectionLimits: Flags.string({ description: "Comma-separated per-collection context limits, e.g. receipts=40,facts=4,tools=12." }),
    // SP-9: repeatable AND comma-joined. `multipleNonGreedy` keeps a second occurrence legal
    // without letting the flag swallow a following positional; `delimiter` splits one occurrence
    // on commas. Both forms are equivalent and may be mixed in a single invocation.
    include: Flags.string({
      multiple: true,
      multipleNonGreedy: true,
      delimiter: ",",
      description: "Context sections to hydrate in compact context/context-frame responses. Repeatable (--include goals --include skills) and comma-joined (--include goals,skills); the two forms may be mixed."
    }),
    contextSnapshotId: Flags.string({ description: "Context snapshot id linked to a run event." }),
    contractHash: Flags.string({ description: "Context contract hash linked to a run event." }),
    stateHash: Flags.string({ description: "Compiled state hash linked to a run event." }),
    knownContractHash: Flags.string({ description: "Known contract hash for warm agent-first and context-frame.v1 calls." }),
    knownAgentFirstHash: Flags.string({ description: "Known agent-first contract hash for warm session-start (ctx·A5 dual-hash); distinct from --knownContractHash (frame)." }),
    knownFacetHashes: Flags.string({ description: "JSON object of known context-frame facet hashes for per-facet warm calls." }),
    knownStateHash: Flags.string({ description: "Known context-frame state hash for reanchor/liveness calls." }),
    lifecycle: Flags.string({ description: "Context lifecycle for Soul injection.", default: "session-start" }),
    idempotencyKey: Flags.string({ description: "Idempotency key for replay-safe tool invocation or receipt append. On hub log it must be the worklog-reconcile key returned by an earlier append attempt, and it reconciles that append instead of writing a second row." }),
    input: Flags.string({ description: "JSON input payload for invoke-tool, invoke-host-command, task-complete, or additional dataset/operation fields (required flags/positionals remain; explicit flags take precedence)." }),
    ticket: Flags.string({ description: "One-time host execution ticket id." }),
    output: Flags.string({ description: "JSON host execution output for ticket-finalize." }),
    error: Flags.string({ description: "Host execution error for ticket-finalize." }),
    durationMs: Flags.integer({ aliases: ["duration-ms"], description: "Host execution duration in milliseconds.", default: 0 }),
    inputHash: Flags.string({ aliases: ["input-hash"], description: "Authorized invocation input hash echoed during ticket finalization." }),
    inputSchema: Flags.string({ description: "Raw object JSON Schema for tool registration." }),
    inputSchemaFile: Flags.string({ description: "Path to a raw object JSON Schema file for tool registration." }),
    result: Flags.string({ description: "Task completion result. JSON object values are treated like --input; plain text is a failure/result note for task-complete." }),
    strict: Flags.boolean({ description: "Delegation writes: refuse before writing when a stored input or result string exceeds the size cap." }),
    diagnostics: Flags.string({
      description: "Task completion diagnostics JSON array; merged into --result, whose diagnostics field wins on conflict."
    }),
    connection: Flags.string({ description: "MCP connection id for mcp-tools discovery and refresh." }),
    providerTool: Flags.string({
      description: "Provider tool name for invoke-tool MCP passthrough; resolves an unambiguous enabled connection when --connection is omitted."
    }),
    hostTransport: Flags.boolean({ description: "invoke-tool: offer host transport — when the hub cannot execute a policy-allowed local-mcp call, return a one-time execution ticket instead of a disabled result (finalize with ticket-finalize)." }),
    import: Flags.boolean({ description: "Import discovered MCP tool drift into the governed catalog." }),
    importTools: Flags.boolean({
      aliases: ["import-tools"],
      description: "Initialize the registered MCP server, list its tools, and import them into the governed catalog."
    }),
    timeoutSeconds: Flags.integer({
      aliases: ["timeout-seconds"],
      description: "MCP initialize/list timeout in seconds.",
      default: 30
    }),
    usage: Flags.string({ description: "JSON usage report for invoke-tool cost telemetry, e.g. '{\"inputTokens\":1200,\"outputTokens\":340,\"costUsd\":0.018}'. Stamped into the receipt's metadata.usage and summed by `hub roi`." }),
    artifactKind: Flags.string({ description: "Compaction artifact kind: run-summary, receipt-range, tool-output, chat-summary, or retrieval-claim.", default: "run-summary" }),
    assignedActor: Flags.string({ description: "Actor id assigned to a delegated workflow task." }),
    allActors: Flags.boolean({ aliases: ["all-actors"], description: "tasks-list: list workflow tasks across every assigned actor in the workspace (owner/admin only) instead of one actor's inbox." }),
    assignedSurface: Flags.string({ description: "Agent surface assigned to a delegated workflow task." }),
    intervalMinutes: Flags.integer({ aliases: ["interval-minutes"], description: "Schedule repeat interval in minutes." }),
    nextRunAt: Flags.string({ description: "ISO timestamp for the next scheduled run." }),
    scheduleId: Flags.string({ description: "Workflow schedule id." }),
    skillId: Flags.string({ description: "Skill id for skill-get / skill-use / skill-apply / skill-install." }),
    skillOutcomes: Flags.string({ aliases: ["skill-outcomes", "skill_outcomes"], description: "JSON array of closeout skill verdicts for hook-stop/hook-precompact: [{slug,outcome,note?}]." }),
    source: Flags.string({ description: "Loadable source id/ref/title, or explicit local store source path for store-backup/store-migrate." }),
    destination: Flags.string({ description: "Explicit destination path for local file output." }),
    migrationSeed: Flags.string({ aliases: ["migration-seed"], description: "store-migrate operator seed declaration; only 'empty' is supported." }),
    recoverySeed: Flags.string({ aliases: ["recovery-seed"], description: "Local recovery seed profile: 'empty', or use --seed-file for the exact historical seed." }),
    seedFile: Flags.string({ aliases: ["seed-file"], description: "Explicit private JSON file containing the exact original SQLite seed dataset." }),
    identityFile: Flags.string({ aliases: ["identity-file"], description: "Independently captured SQLite recovery identity JSON file." }),
    snapshotSha256: Flags.string({ aliases: ["snapshot-sha256"], description: "Trusted completed-backup SHA-256 for sealed-source recovery; requires --snapshot-bytes." }),
    snapshotBytes: Flags.integer({ aliases: ["snapshot-bytes"], description: "Trusted completed-backup byte count for sealed-source recovery; requires --snapshot-sha256." }),
    custodyFile: Flags.string({ aliases: ["custody-file"], description: "Private JSON custody declarations; declarations do not prove decryption or signing." }),
    policyFile: Flags.string({ aliases: ["policy-file"], description: "Explicit local SQLite backup policy JSON file." }),
    action: Flags.string({ description: "store-backup-policy action: run or status.", options: ["run", "status"] }),
    runtimeVersion: Flags.string({ aliases: ["runtime-version"], description: "Immutable runtime version or commit recorded with a backup; omitted provenance is reported unknown." }),
    databaseByteBudget: Flags.integer({ aliases: ["database-byte-budget"], description: "store-inspect main-file growth warning budget in bytes." }),
    walByteBudget: Flags.integer({ aliases: ["wal-byte-budget"], description: "store-inspect WAL growth warning budget in bytes." }),
    scanByteBudget: Flags.integer({ aliases: ["scan-byte-budget"], description: "store-inspect maximum bytes copied into isolated scratch for an engine check (up to 1 GiB)." }),
    inspectionTimeoutMs: Flags.integer({ aliases: ["inspection-timeout-ms"], description: "store-inspect hard worker deadline in milliseconds." }),
    backupMaxEntries: Flags.integer({ aliases: ["backup-max-entries"], description: "Maximum backup directory entries inspected in one policy pass." }),
    backupMaxHashBytes: Flags.integer({ aliases: ["backup-max-hash-bytes"], description: "Maximum bytes verified by one backup-policy inspection pass." }),
    sourceManifest: Flags.string({ aliases: ["source-manifest"], description: "store-import-supabase: independent complete frozen-source inventory/count/hash manifest." }),
    liveSource: Flags.boolean({ aliases: ["live-source"], description: "store-import-supabase: verify bounded relation cuts while the source remains live." }),
    acceptOperationalChurn: Flags.boolean({ aliases: ["accept-operational-churn"], description: "Live import: accept only documented enrollment/heartbeat timestamp drift." }),
    liveReadAttempts: Flags.integer({ aliases: ["live-read-attempts"], description: "Live import relation read budget, 2..10 (default 4)." }),
    integrityQuarantine: Flags.string({ aliases: ["integrity-quarantine"], description: "Live import: operator-attested JSON listing exact historical content mismatches to archive and withhold from runtime." }),
    sourceEventIds: Flags.string({ description: "Comma-separated run event ids used to create a compaction artifact." }),
    sourceRunId: Flags.string({ description: "Source run id used to create a compaction artifact." }),
    taskId: Flags.string({ description: "Workflow task id." }),
    claimToken: Flags.string({ description: "Workflow task claim token for terminal writes." }),
    add: Flags.string({ description: "Comma-separated repo-relative path globs to append to a live task's laneClaims (`task claims-widen`)." }),
    allowOverlap: Flags.boolean({ description: "Permit a widened lane claim that overlaps a sibling lane in the same fan-out group; requires --reason." }),
    leaseSeconds: Flags.integer({ aliases: ["lease-seconds"], description: "Workflow task claim lease duration in seconds." }),
    targetKind: Flags.string({ description: "Schedule target kind: recipe, tool, workflow, gardener, operation, metric-snapshot, or janitor.", default: "recipe" }),
    targetRecipe: Flags.string({ description: "Recipe id or slug targeted by a schedule or delegation." }),
    targetWorkflow: Flags.string({ description: "Workflow id targeted by a schedule or delegation." }),
    loadedSkill: Flags.string({ description: "Comma-separated loaded skill names for Skill Forge." }),
    noSkillReason: Flags.string({ aliases: ["no-skill-reason", "no_skill_reason"], description: "Skill Forge closeout: explicitly record why no reusable skill was created." }),
    skillCloseoutUnavailable: Flags.string({ aliases: ["skill-closeout-unavailable", "skill_closeout_unavailable"], description: "Skill Forge closeout: this lane could not rate skills at all. Codes: no_session_scope, no_skills_loaded, harness_unsupported. Not a no-skill verdict." }),
    metadata: Flags.string({ description: "JSON object metadata for documents, triggers, and advanced resources." }),
    kind: Flags.string({ description: "Scratchpad note kind: friction, bug, improvement, idea, or praise." }),
    area: Flags.string({ description: "Scratchpad note area — which part of the hub the note is about (e.g. approvals, memory, context-frame)." }),
    severity: Flags.string({ description: "Scratchpad note severity: low, medium, or high. Defaults: bug=medium; friction/improvement/idea=low; praise=unset." }),
    face: Flags.string({ description: "Unified intake/list face: scratchpad, tool-issue, or harness-report.", options: ["scratchpad", "tool-issue", "harness-report"] }),
    labels: Flags.string({ description: `Comma-separated scratchpad labels: ${SCRATCHPAD_LABEL_GUIDANCE}` }),
    into: Flags.string({ description: "Canonical scratchpad note id for scratchpad merge." }),
    minOccurrenceCount: Flags.integer({ description: "Minimum scratchpad occurrence count." }),
    updatedSince: Flags.string({ description: "Only scratchpad notes updated at or after this ISO timestamp." }),
    canonicalOnly: Flags.boolean({ description: "List only canonical scratchpad notes." }),
    countOnly: Flags.boolean({ description: "Return scratchpad summary counts without note DTOs." }),
    groupBy: Flags.string({ description: "Roll up matching scratchpad notes by kind, severity, area, or status.", options: ["kind", "severity", "area", "status"] }),
    mimeType: Flags.string({ description: "Document MIME type, e.g. text/markdown or image/png." }),
    mode: Flags.string({ description: "Soul injection mode.", default: "session-start" }),
    minNotes: Flags.string({ description: "hub testing-stage: scratchpad notes per session the briefing asks for (0-10)." }),
    acknowledge: Flags.string({ description: "hub jev-consent on: the disclosure version you read (jev-consent.v1); enabling without it writes nothing." }),
    nudgeEvery: Flags.string({ description: "hub testing-stage: tool calls between reinforcement nudges (1-100)." }),
    name: Flags.string({ description: "Name for a memory, skill, or source. hub tools: case-insensitive EXACT tool-name filter (an explicitly blank value matches nothing rather than widening to the catalog)." }),
    namespace: Flags.string({ description: "Memory namespace.", default: "agent.note" }),
    namePrefix: Flags.string({ aliases: ["name-prefix"], description: "hub tools: case-insensitive prefix match on the tool name (e.g. github.)." }),
    nameContains: Flags.string({ aliases: ["name-contains"], description: "hub tools: case-insensitive substring match on the tool name." }),
    now: Flags.string({ description: "Override the command clock as an ISO timestamp." }),
    acpSessionId: Flags.string({ description: "ACP adapter session id." }),
    mem0Output: Flags.string({ description: "Raw output from `mem0 init --agent ...` for controlled callers. CLI users should prefer --mem0OutputPath." }),
    mem0OutputPath: Flags.string({ description: "Path to captured `mem0 init --agent ...` output. Preferred over passing raw key material on the command line." }),
    mem0UserId: Flags.string({ description: "Existing mem0 user_id to bind this provider connection to." }),
    mem0AgentId: Flags.string({ description: "Existing mem0 agent_id to preserve for provider writes." }),
    mem0AppId: Flags.string({ description: "Existing mem0 app_id to preserve for provider writes. Defaults to serai." }),
    recordsFile: Flags.string({ description: "Path to a JSON dump of existing mem0 memories to import (a raw array, or a mem0 list/export envelope with results/memories/data). Produce it with `mem0 list --json` / `mem0 export`." }),
    observation: Flags.string({ description: "Durable observation or comma-separated observations for Skill Forge." }),
    operation: Flags.string({ description: "Memory reconciliation operation (ADD|UPDATE|NOOP|DELETE), version operation, or operation id/slug for `hub operation …` verbs.", default: "update" }),
    memoryPriors: Flags.string({ description: "Memory reconciliation priors JSON: [{id,expectedRevision,relation}]." }),
    rationale: Flags.string({ description: "Memory reconciliation rationale." }),
    validAt: Flags.string({ description: "Memory world-validity start as an ISO timestamp." }),
    validUntil: Flags.string({ description: "Memory world-validity end as an ISO timestamp." }),
    aliases: Flags.string({ description: "Comma-separated memory aliases." }),
    stableEntityRef: Flags.string({ description: "Memory stable entity reference JSON: {kind,id}." }),
    maxAudience: Flags.string({ description: "Maximum audience ceiling for a memory." }),
    // Operations Layer v1 (`hub dataset …` / `hub operation …`).
    dataset: Flags.string({ description: "Dataset id or slug for dataset/operation verbs." }),
    rowSchema: Flags.string({ description: "JSON row schema (type object + scalar properties + required[]) for dataset create." }),
    dims: Flags.string({ description: "Comma-separated dimension key names for dataset create." }),
    ingestId: Flags.string({ description: "Dataset ingest batch id (dataset void-ingest)." }),
    objective: Flags.string({ description: "Operation objective text." }),
    kpis: Flags.string({ description: "JSON array of operation KPI definitions (key/direction/target, optional dataset source)." }),
    playbookSkill: Flags.string({ description: "Playbook skill slug reference for an operation." }),
    recipe: Flags.string({ description: "Recipe id reference for an operation." }),
    cycleId: Flags.string({
      description: "Operation cycle id (cycle-close / cycle-abandon), deterministic candidate stage id, or bench-cycle run id."
    }),
    windowStart: Flags.string({ description: "Explicit data-window start (ISO timestamp) for a manual operation cycle open." }),
    windowEnd: Flags.string({ description: "Explicit data-window end (ISO timestamp) for a manual operation cycle open." }),
    dueAt: Flags.string({ description: "Schedule due time (ISO timestamp with zone) for operation cycle-open; used as window end unless --windowEnd overrides it." }),
    nextCycleNotes: Flags.string({ description: "Handoff notes to the next operation cycle, written at cycle close." }),
    reportedKpis: Flags.string({ description: "Agent-reported KPI values at cycle close: JSON [{key,value}] or {key: value}." }),
    targetOperation: Flags.string({ description: "Operation id targeted by a workflow schedule (targetKind operation)." }),
    originPath: Flags.string({ description: "Path or URI where a memory offload candidate was discovered." }),
    ownerEmail: Flags.string({ description: "Owner email used to render the mem0 claim command." }),
    olderThanHours: Flags.string({ aliases: ["older-than-hours"], description: "Age threshold in hours for stale run reaping." }),
    olderThanDays: Flags.string({ aliases: ["older-than-days"], description: "Age threshold in days for stale approval triage." }),
    parentRevision: Flags.string({ description: "Expected current document revision for stale-write protection." }),
    path: Flags.string({ description: "Hub-relative document path." }),
    project: Flags.string({ description: HOOK_FLAG_SCHEMA.project.description, default: DEFAULT_PROJECT_FLAG }),
    presence: Flags.string({ description: "Agent heartbeat presence.", default: "online" }),
    provider: Flags.string({ description: "Integration provider.", default: "composio" }),
    providerAdapter: Flags.string({ description: "Provider/model adapter label for delegated tasks or ACP sessions." }),
    laneRole: Flags.string({ description: "Fleet lane role preset for delegation: explorer, librarian, planner, metis, momus, executor, qa, code-reviewer, or gate-reviewer." }),
    fleetCategory: Flags.string({ description: "Fleet model/quality category for delegation: quick, standard, deep, or gate." }),
    category: Flags.string({ description: "Fleet program default category: quick, standard, deep, or gate." }),
    profile: Flags.string({ description: "Fleet supervisor resource profile: laptop_safe, workstation, server, or manual.", default: "laptop_safe" }),
    maxConcurrent: Flags.integer({ description: "Fleet supervisor concurrency override; still capped by resource safety checks." }),
    manifest: Flags.string({
      description: "Path to a local fleet manifest or a candidate manifest for bench-stage-candidate."
    }),
    host: Flags.string({ description: "Registered fleet execution host name." }),
    user: Flags.string({ description: "fleet onboard: owner user UUID used to mint the host token." }),
    expiresSeconds: Flags.integer({ description: "fleet onboard: minted host token lifetime in seconds.", default: 21_600 }),
    syncSkills: Flags.boolean({ description: "fleet onboard: pull hub-owned skills after harness heal; session-start: run skill sync synchronously." }),
    allowLocalStore: Flags.boolean({ description: "permit fleet run/resume without a durable store backend" }),
    require: Flags.string({ description: "fleet sync: require origin/main and final host HEAD to equal this full 40-character commit SHA." }),
    skipPushCheck: Flags.boolean({ aliases: ["skip-push-check"], description: "fleet sync: bypass the local HEAD ancestry check against origin/main." }),
    check: Flags.boolean({ description: "fleet hosts: probe registered hosts over SSH." }),
    clear: Flags.boolean({ description: "fleet halt: replace the control file with an empty v2 tombstone." }),
    cleanup: Flags.boolean({ description: "fleet resume: sweep residual lanes from a terminal journal under conductor.cleanup.pid." }),
    includeUnsettled: Flags.boolean({ aliases: ["include-unsettled"], description: "fleet collect: publish ahead lanes even when the manifest has no settledAt or terminal status." }),
    policy: Flags.string({ description: "Path to a fleet-conductor policy JSON file." }),
    resume: Flags.boolean({ description: "Resume a fleet-conductor daemon from its journal." }),
    program: Flags.string({ description: "fleet run: ESM fleet program path." }),
    args: Flags.string({ description: "fleet run --program: JSON args payload passed to the program." }),
    foreground: Flags.boolean({ description: "Run the fleet conductor in the foreground instead of detaching." }),
    seen: Flags.string({ description: "Comma-separated attention ids to skip when blocking in fleet attend." }),
    provision: Flags.boolean({ description: "fleet launch: provision lane worktrees from the local manifest. Default is dry-run commands only." }),
    spawn: Flags.boolean({ description: "fleet launch: spawn lane processes from the manifest. Default is dry-run commands only." }),
    spawnTemplate: Flags.string({ description: "fleet launch/plan: shell template for lane spawn commands. Placeholders: {laneDir}, {prompt}, {provider}, {tier}, {model}." }),
    fleetDir: Flags.string({ description: "fleet plan/launch: local directory that will hold per-lane worktrees." }),
    claimGeneration: Flags.string({ description: "fleet claim/renew/release: observed owner claim generation UUID; required for takeover, renewal and release." }),
    baseCommit: Flags.string({ description: "fleet plan/launch: base commit used for detached lane worktrees. Defaults to git rev-parse HEAD. lane diagnostics: the commit touched files are diffed against." }),
    paths: Flags.string({ description: "lane diagnostics: comma-separated repo-relative globs narrowing the touched files considered (** spans separators)." }),
    run: Flags.boolean({ description: "lane diagnostics: actually execute each owning workspace's scoped test command and record its log as the evidenceRef. Without it the plan is emitted unrun." }),
    logDir: Flags.string({ aliases: ["log-dir"], description: "lane diagnostics: directory for per-workspace command logs. Defaults to .serai/cache/lane-diagnostics." }),
    staggerMs: Flags.integer({ aliases: ["stagger-ms"], description: "fleet plan/launch: milliseconds to stagger lane spawns." }),
    styleContract: Flags.string({
      aliases: ["style-contract"],
      description: "fleet plan/launch: output-register contract for lane prompts. auto (default: on for read-only report lanes), on (force terse-v1), off.",
      options: ["auto", "on", "off"]
    }),
    reasoning: Flags.string({
      description: "fleet plan/launch: override the adapter-derived lane tier (Codex: low|medium|high|xhigh|max|ultra; Claude: default)."
    }),
    consumer: Flags.string({ description: "fleet plan/launch: package filter consumer used in per-lane setup commands.", default: "@serai/cli" }),
    only: Flags.string({ description: "fleet launch: re-arm only this lane id from an existing manifest; never re-delegates." }),
    zombieMinutes: Flags.integer({ aliases: ["zombie-minutes"], description: "fleet status: minutes without log growth and hub check-in before a spawned lane is classified dead.", default: 10 }),
    providerClaims: Flags.string({ description: "JSON provider capability claims for ACP diagnostics. They never grant permissions." }),
    providerConnectionId: Flags.string({ description: "Provider connection id/reference." }),
    providerMcpServers: Flags.string({ description: "JSON array of provider-supplied ACP MCP server descriptors." }),
    publish: Flags.boolean({ description: "Publish a recipe import as an immutable version." }),
    credentials: Flags.string({ description: "JSON record of <connectionSlug>.<key> -> vault:// credential references for template install." }),
    purge: Flags.boolean({ description: "Disconnect cleanup: also revoke the durable enrollments, delete each disconnected surface's identity file once its enrollment is revoked, and remove the Serai MCP entries, global hook registrations and harness record." }),
    query: Flags.string({ description: "Document search/context query. hub tools: case-insensitive substring match on the tool name — a synonym of --name-contains, not semantic search; supplying both AND-composes them." }),
    // Delegation bridge (ADR delegation-bridge.v1) dialogue flags.
    question: Flags.string({ description: "Question text for `task ask` (delegate → orchestrator). `--content` is accepted as the uniform task-body alias." }),
    defaultAnswer: Flags.string({ aliases: ["proposedDefault"], description: "Proposed default for `task ask`; the asker proceeds with it when --ttlMinutes lapses unanswered. (Named to avoid oclif's reserved --default.)" }),
    blocking: Flags.boolean({ description: "task ask: mark the question as completion-blocking. Requires --ttlMinutes and --defaultAnswer." }),
    answer: Flags.string({ description: "Answer text for `task answer`. `--content` is accepted as the uniform task-body alias." }),
    messageId: Flags.string({ description: "Delegation message id for `task answer` / `task ack`." }),
    messageKind: Flags.string({ description: "Delegation message kind filter for `task messages`: question or guidance." }),
    guidance: Flags.string({ description: "Guidance text for `task advise` (orchestrator → delegate). `--content` is accepted as the uniform task-body alias." }),
    note: Flags.string({ description: "Progress note for `task note`, or acknowledgment note for `task ack`. `--content` is accepted as the uniform task-body alias." }),
    noteId: Flags.string({ description: "Scratchpad note id for `scratchpad reopen --noteId <id>`." }),
    noteIds: Flags.string({ aliases: ["ids"], description: "Comma-separated scratchpad note ids for one hydrated `scratchpad resolve` batch (maximum 1000)." }),
    options: Flags.string({ description: "Comma-separated answer options for `task ask`. --defaultAnswer must be one of them." }),
    laneClaims: Flags.string({ description: "Comma-separated path globs claimed by a delegation (`delegate --laneClaims`). Required for writable fleet lanes; overlapping write claims are rejected in batch fan-outs unless explicitly allowed in metadata." }),
    dependsOn: Flags.string({ description: "Comma-separated prerequisite task ids (`delegate --dependsOn`, at most 64): tasks of the same run and scope that you created or are assigned to. Requires --runId; unknown, repeated and cyclic ids are refused." }),
    wait: Flags.boolean({ description: "task ask: block until the question is answered or the TTL lapses (then self-resolve to --defaultAnswer and exit 0)." }),
    sweep: Flags.boolean({ description: "task expire-question: sweep all expired pending delegate questions in scope instead of expiring one message." }),
    noRetry: Flags.boolean({ aliases: ["no-retry"], description: "Disable built-in transient retry for delegate and task watch." }),
    briefTimeoutMs: Flags.integer({ aliases: ["brief-timeout-ms"], description: "task brief render timeout in milliseconds.", default: 60_000 }),
    pollSeconds: Flags.string({ aliases: ["poll-seconds"], description: "Poll interval override (seconds, fractions allowed) for `task ask --wait` / `task watch`. Default: 5s for the first minute, then 15s + jitter." }),
    sinceTime: Flags.string({ description: "ISO time cursor for `task watch` (all-tasks mode): only completions/progress after this instant count as new. Defaults to watch entry time." }),
    sinceTaskCompletion: Flags.string({ description: "Task watch: opaque cursor for terminal tasks outside a sealed run's event sequence; return it alongside --sinceSequence." }),
    joinPolicy: Flags.string({ description: "Delegate-batch join declaration: all, first-success, or quorum:N." }),
    requireFleetVerification: Flags.boolean({ description: "Delegate-batch: require fleet verification for parent success; requires --joinPolicy all." }),
    since: Flags.string({ description: "ISO timestamp lower bound for observability/report queries; receipts also accepts relative values such as 24h, 7d, or 90m." }),
    until: Flags.string({ description: "ISO timestamp upper bound for observability/report queries; only receipts accepts relative values such as 24h, 7d, or 90m." }),
    checkinTimeoutMinutes: Flags.string({ aliases: ["checkin-timeout-minutes"], description: "`task watch` liveness (minutes, fractions allowed): a delegate with NO hub contact this long after delegation counts as stalled and wakes the watch (reason \"stalled\"). Off by default." }),
    silenceTimeoutMinutes: Flags.string({ aliases: ["silence-timeout-minutes"], description: "`task watch` liveness (minutes, fractions allowed): a checked-in delegate silent this long counts as stalled (kind \"silent\"). Pick a generous value — long reasoning turns are legitimately quiet. Off by default." }),
    reason: Flags.string({ description: "Approval or skill trigger reason." }),
    rawContentRef: Flags.string({ description: "Reference to raw document/blob content retained outside the extracted text." }),
    repoConvention: Flags.string({ description: "Repo or project convention learned during the workflow." }),
    repoUrl: Flags.string({ description: "Vault git repository URL. Stored as a hash only in context-source metadata." }),
    recommendationId: Flags.string({ description: "Skill Forge recommendation id for revision-checked acting commands." }),
    repoRoot: Flags.string({ description: "Override the Serai repo root used to locate skill source files (onboard). Defaults to the repo containing this CLI." }),
    projectRoot: Flags.string({ description: HOOK_FLAG_SCHEMA.projectRoot.description }),
    requiresApproval: Flags.boolean({ description: "Mark a registered or imported tool as requiring approval." }),
    resourceType: Flags.string({ description: "Encrypted resource type.", default: "context-excerpt" }),
    resourceId: Flags.string({ description: "Versioned resource id." }),
    runId: Flags.string({ description: "Run id for canonical run timeline operations." }),
    resourceKind: Flags.string({ description: "Versioned resource kind or comma-separated checkpoint kind filter." }),
    actionFamily: Flags.string({ description: "Authored policy action family (execute, write, delete, or *)." }),
    bundleId: Flags.string({ description: "Authored policy bundle id." }),
    bundleKey: Flags.string({ description: "Stable key for an auto-created authored policy draft bundle." }),
    cedarPolicy: Flags.string({ description: "Cedar permit/forbid statement for policy-rule-upsert." }),
    effect: Flags.string({ description: "Authored policy effect: permit or forbid." }),
    ruleKey: Flags.string({ description: "Stable authored policy rule key." }),
    risk: Flags.string({ description: "Risk level.", default: "read" }),
    resolution: Flags.string({ description: "Resolution for skill-improvements resolve: resolved or dismissed." }),
    scope: Flags.string({ description: "Mode activation scope for `mode set/show/clear`: workspace, project, or session. Defaults to project when a project is set, else workspace; `schedules create --targetKind janitor` requires workspace." }),
    onlySurface: Flags.string({ description: "mode set/clear: restrict the mode to ONE agent surface instead of the all-surface default (legacy per-surface behavior)." }),
    suggestionId: Flags.string({ description: "Coach suggestion key to dismiss (`coach dismiss --suggestionId <key>`)." }),
    snoozeMinutes: Flags.integer({ aliases: ["snooze-minutes"], description: "Coach: snooze a dismissed suggestion for N minutes instead of permanently." }),
    ttlHours: Flags.string({ aliases: ["ttl-hours"], description: "Optional hours until a mode auto-expires (`mode set`). Modes are persistent unless set." }),
    sensitivity: Flags.string({ description: "Payload sensitivity.", default: "sensitive" }),
    session: Flags.string({ description: HOOK_FLAG_SCHEMA.session.description }),
    fanOutGroupId: Flags.string({ description: "Fan-out group id for hook-subagent-start/stop: ties a parent's delegated subagents into one audit/war-room lane." }),
    subagentSessionId: Flags.string({ description: "Subagent session id for hook-subagent-start/stop lifecycle events." }),
    sourceProvider: Flags.string({ description: "Inbound trigger/event provider, e.g. github, hermes, openclaw, webhook." }),
    sourceEvent: Flags.string({ description: "Inbound trigger/event name, e.g. pull_request.opened or heartbeat." }),
    sourceReceipt: Flags.string({ description: "Comma-separated source receipt ids." }),
    summary: Flags.string({ description: "Free-text summary for handoff-open, log, delegation, run and operation verbs. `hub log` accepts at most 400 characters; the other verbs apply no length cap." }),
    ref: Flags.string({ multiple: true, description: "Repeatable worklog reference as receipt:<id>, commit:<sha>, doc:<path>, task:<id>, or link:<url>." }),
    surfaces: Flags.string({ description: "Comma-separated agent surfaces for connect. Use auto or all for discovery-based onboarding." }),
    lenient: Flags.boolean({ description: "hub doctor: presence-only — do not flip wired:false on harness content drift (legacy behavior)." }),
    includeLocalModified: Flags.boolean({ aliases: ["include-local-modified"], description: "hub update: also overwrite locally-modified/unmanaged hub files (each is backed up first)." }),
    skipBackup: Flags.boolean({ description: "hub update: do not back up files before overwriting (not recommended)." }),
    snooze: Flags.string({ description: "hub update: snooze the SessionStart drift nudge for a duration, e.g. 24h." }),
    archiveAfterDays: Flags.integer({ aliases: ["archive-after-days"], description: "Days before stale agent-created skills are archived.", default: 90 }),
    budget: Flags.string({ description: "Retrieval budget tier for context: low, medium, high, or custom." }),
    budgetMode: Flags.string({ description: "Retrieval budget accounting mode: wire or content.", default: "wire" }),
    candidateId: Flags.string({ description: "Skill candidate id for Skill Forge feedback." }),
    clusterId: Flags.string({ description: "Skill Forge cluster id for feedback." }),
    mergeThreshold: Flags.string({ description: "Skill Forge merge threshold override." }),
    observedLift: Flags.string({ description: "Skill Forge observed lift for feedback weight tuning." }),
    maxItems: Flags.integer({ description: "Maximum items for document search or custom context retrieval." }),
    maxBytes: Flags.integer({ description: "Per-file vault Markdown byte ceiling.", default: 1024 * 1024 }),
    maxDocuments: Flags.integer({ description: "Maximum documents for docs embed-repair to process in one invocation.", default: 500 }),
    embedBudgetTokens: Flags.integer({ description: "Token ceiling for the eager embedding pass after vault sync --apply (0 disables; default 500k)." }),
    exportNamespace: Flags.string({ description: "Hub-owned vault folder for vault export (default serai; sticky once set)." }),
    exportProfile: Flags.string({ description: "Vault export format profile: obsidian or okf. Existing exports keep their sticky profile unless overridden.", options: ["obsidian", "okf"] }),
    noPush: Flags.boolean({ description: "Skip the git push after vault export --apply (local commit only)." }),
    noExternalMemory: Flags.boolean({ description: "Disable host-side mem0 live search for boot- or reanchor-purpose context builds." }),
    memoryMode: Flags.string({ description: "Memory substrate mode: mem0 (default), wiki (document/vault memory only), or hybrid (mem0 + wiki). Env fallback: SERAI_MEMORY_MODE.", options: ["mem0", "wiki", "hybrid"] }),
    maxChunks: Flags.integer({ description: "Maximum document chunks to return." }),
    maxNodes: Flags.integer({ description: "Cap nodes in document-graph (highest-degree kept; sets truncated)." }),
    maxTokens: Flags.integer({ description: "Custom retrieval token cap for context." }),
    includeRawRef: Flags.boolean({ description: "Include rawContentRef in document-content; requires raw-io access." }),
    installHook: Flags.boolean({ description: "Install/update managed local git hooks for vault sync." }),
    startLine: Flags.integer({ description: "1-based start line for document-lines/document-edit-lines.", min: 1 }),
    endLine: Flags.integer({ description: "1-based end line for document-lines/document-edit-lines.", min: 1 }),
    replacementContent: Flags.string({ description: "Replacement text for document-edit-lines. Empty string deletes the range." }),
    replacementContentBase64: Flags.string({ description: "Base64 replacement text for document-edit-lines." }),
    targetRevision: Flags.string({ description: "Revision id to restore with document-restore." }),
    toolManifest: Flags.string({ description: "Path to a JSON Composio tool manifest or raw tool list to import." }),
    windowDays: Flags.integer({ aliases: ["window-days"], description: "Days of document history to compare for compact rollback context.", default: 3 }),
    maxChanges: Flags.integer({ description: "Maximum recent document revisions to compare for compact rollback context.", default: 5 }),
    maxDiffLines: Flags.integer({ description: "Maximum changed lines to include per document diff.", default: 80 }),
    includeArchived: Flags.boolean({ description: "Include archived documents in document inventory." }),
    perSourceSoftCap: Flags.string({ description: "Context retrieval per-source soft cap ratio (0.1-1)." }),
    forceRefresh: Flags.boolean({ description: "Bypass the context retrieval cache." }),
    goal: Flags.string({ aliases: [...(HOOK_FLAG_SCHEMA.goal.aliases ?? [])], description: HOOK_FLAG_SCHEMA.goal.description }),
    goalStatus: Flags.string({ description: "Goal profile status.", default: "active" }),
    sourceWeights: Flags.string({ description: "Comma-separated goal source multipliers, e.g. docs=1.4,memories=1.2,repo_code=0.6." }),
    toolBoosts: Flags.string({ description: "Comma-separated goal tool boosts, e.g. hub.get_context_frame=2." }),
    skillBoosts: Flags.string({ description: "Comma-separated goal skill boosts, e.g. serai-agent-bootstrap=1.5." }),
    boost: Flags.string({ description: "Goal resource link boost multiplier.", default: "2" }),
    signalKind: Flags.string({ description: "Skill Forge signal kind for feedback.", default: "tool-sequence" }),
    staleAfterDays: Flags.integer({ aliases: ["stale-after-days"], description: "Days before gardener/lifecycle surfaces mark resources stale.", default: 30 }),
    health: Flags.boolean({ description: "vault status: add a read-only health summary of the last synced notes (counts only)." }),
    soulStatus: Flags.string({ description: "Soul profile status.", default: "draft" }),
    seatStatus: Flags.string({ description: "Seat profile status.", default: "draft" }),
    status: Flags.string({ description: "Status value or filter; the accepted values depend on the verb. Receipts: planned, blocked, executed (default), or failed. Scratchpad write/resolve: open, triaged, resolved, or wontfix; scratchpad list also accepts active or all.", default: "executed" }),
    verdict: Flags.string({ description: "Skill Forge feedback verdict.", default: "approved" }),
    // P2.A5 enrichment-feedback flags.
    trace: Flags.string({ description: "Enrichment trace id the feedback refers to (enrichment-feedback)." }),
    component: Flags.string({ description: "Enrichment facet the feedback targets (enrichment-feedback)." }),
    comment: Flags.string({ description: "Free-text feedback comment (enrichment-feedback)." }),
    retrievalReceipt: Flags.string({ description: "Exact retrieval receipt id for enrichment feedback or hook used-citation attribution." }),
    usedItems: Flags.string({ description: "JSON array of { sourceKind, sourceId } retrieval items actually used; on a useful verdict these bump the workspace usage aggregates (enrichment-feedback)." }),
    usedCitationIds: Flags.string({ description: "Comma-separated citation ids the agent explicitly used in hook-posttool or hook-stop outputs." }),
    // P2.A6: opt-in global frame token cap (context-frame / session-start).
    maxFrameTokens: Flags.integer({ min: 1, max: Number.MAX_SAFE_INTEGER, description: "Structured-frame token target; sections degrade in priority order and session-start returns a compact fallback when the structural floor cannot fit." }),
    purpose: Flags.string({ description: "Context-frame purpose preset: boot, reanchor, gate, delegate, or liveness. session-start defaults to boot; context-frame stays full when omitted." }),
    compact: Flags.boolean({ description: "context-frame: render the hook-facing compact text card (context-frame.compact.v1) and report it against the resolved gate/liveness compact budget. task-status/task-claim/task claims-widen: return a small envelope with claimToken lifted to the top level of .value instead of the full task+receipt payload." }),
    memberId: Flags.string({ description: "Workspace member id to anchor a seat profile to." }),
    handle: Flags.string({ description: "Handle. invocation-resume and invocation-status: the resumeHandle a needs_approval result returned. janitor cost-snapshot: every handle its issue call returned, comma-separated. seat-profile: a short handle for a crew member (e.g. avenox)." }),
    legalName: Flags.string({ description: "Legal name on a crew profile, when relevant." }),
    pronouns: Flags.string({ description: "Pronouns string for a crew profile." }),
    role: Flags.string({ description: "Role summary for a crew profile (e.g. 'Product lead · payments')." }),
    languages: Flags.string({ description: "Comma-separated language codes for a crew profile (e.g. en,tr)." }),
    timezone: Flags.string({ description: "IANA timezone for a crew profile (e.g. UTC)." }),
    expertise: Flags.string({ description: "Comma-separated expertise tags for a crew profile." }),
    boundBy: Flags.string({ description: "User id authorizing an agent-to-seat binding; derived from the acting member, and refused when it names anyone else." }),
    expiresAt: Flags.string({ description: "Optional ISO timestamp after which a binding auto-expires." }),
    subject: Flags.string({ description: "Subject for memory, receipt, or command output." }),
    surface: Flags.string({
      description: HOOK_FLAG_SCHEMA.surface.description,
      default: async () => detectInvokingSurface() ?? "codex"
    }),
    tone: Flags.string({ description: "Comma-separated Soul tone tags." }),
    toolCount: Flags.integer({ description: "Observed tool-call count for Skill Forge." }),
    task: Flags.string({ description: "Task to compile context for." }),
    taskHint: Flags.string({ description: "Retrieval-specific context query hint." }),
    intent: Flags.string({ description: "Per-session intent lens (e.g. \"security review\", \"docs only\") to bias context compilation." }),
    targetActor: Flags.string({ description: "Target actor id (delegation handoff; seat-scoped `mode set/clear/show` — gate one seat's tools without touching the scope posture)." }),
    targets: Flags.string({ description: "Comma-separated target ids, e.g. skills to merge." }),
    targetSurface: Flags.string({ description: "Target agent surface for handoff." }),
    tool: Flags.string({ description: "Tool name. Prefer canonical names such as hub.get_context; receipts also accepts prefixes such as github." }),
    toolInput: Flags.string({ description: "JSON tool input for a --json hook-pretool/hook-posttool call. First-class alias for the overloaded --subject; the --harness path reads tool_input from the hook payload instead." }),
    toolOutput: Flags.string({ description: "JSON tool output/result for a --json hook-posttool call. First-class alias for the overloaded --content; the --harness path reads tool_response from the hook payload instead." }),
    toolSlug: Flags.string({ description: "Comma-separated provider tool slugs to import into the governed catalog." }),
    transport: Flags.string({ description: "MCP transport.", default: "stdio" }),
    userId: Flags.string({ description: "Supabase auth user id for member lifecycle or hub-token commands." }),
    uninstallHook: Flags.boolean({ description: "Remove only Serai-owned vault sync hook blocks from local git hooks." }),
    vaultRoot: Flags.string({ description: "Use an existing local vault checkout instead of the cache clone." }),
    values: Flags.string({ description: "JSON HubTuning override values for `hub tuning propose`." }),
    revisionId: Flags.string({ description: "Workspace tuning override revision id for `hub tuning activate`." }),
    visibility: Flags.string({ description: "Soul profile visibility.", default: "project" }),
    verbose: Flags.boolean({ description: "Emit full payloads for commands that default to compact JSON summaries." }),
    workspace: Flags.string({ description: HOOK_FLAG_SCHEMA.workspace.description, default: DEFAULT_WORKSPACE_FLAG }),
    toAudience: Flags.string({ description: "Target audience for a promotion: seat-private, seat-crew, project-shared, workspace-shared." }),
    crewId: Flags.string({ description: "Resource crew id for seat-crew sharing." }),
    ownerId: Flags.string({ description: "Human seat (owner) id for crew membership." }),
    grant: Flags.string({ description: "bypass: explicitly grant an owner-only bypass for a canonical repository path." }),
    grantId: Flags.string({ description: "Resource share grant id, or owner-elevation grant id to revoke." }),
    tier: Flags.string({ description: "Owner-elevation tier: build, admin, or root (full sudo)." }),
    grantedBy: Flags.string({ description: "Owner-elevation grant authorizer, confirmation only: derived from the acting member, who must be the workspace owner; a different value is refused." }),
    revokedBy: Flags.string({ description: "Owner-elevation grant revoker, confirmation only: derived from the acting member, who must be the workspace owner; a different value is refused." }),
    granteeWorkspace: Flags.string({ description: "Grantee workspace id for a cross-org/seat resource share." }),
    granteeOwner: Flags.string({ description: "Optional grantee seat (owner) id for a resource share." }),
    permission: Flags.string({ description: "Share permission: read, use, write, or raw-io.", default: "read" }),
    ttlMinutes: Flags.string({ aliases: ["ttl-minutes"], description: "TTL in minutes (fractions allowed): fleet claim requires an explicit 1–60 minutes with no default; resource share lifetime (clamped to 30 days), a delegation question's expiry — after it the asker proceeds with --defaultAnswer — or a `task watch` deadline." }),
    triggerId: Flags.string({ description: "Trigger registration id for inbound event ingestion." }),
    triggerKind: Flags.string({ description: "Trigger kind: manual, webhook, schedule, app-event, or gardener-pass." }),
    triggerManagedBy: Flags.string({ description: "Trigger owner: code or ui." }),
    triggerStatus: Flags.string({ description: "Trigger registration status filter or value." }),
    triggerReason: Flags.string({ description: "Trigger reason used to compute a skill canonical key." }),
    why: Flags.string({ description: "Why a skill outcome is being corrected (`hub skill rate <slug> misled|stale --why \"<text>\"`)." }),
    projectTree: Flags.boolean({ aliases: ["project-tree"], description: "Install a saved skill into the REPO .agents/skills tree instead of the canonical personal root. Refused from a git worktree (OD7: the repo tree is one-way from the primary checkout)." }),
    inboundStatus: Flags.string({ description: "Inbound event status filter or value." }),
    dispatch: Flags.boolean({ description: "On inbound-event/agent-event, materialize the trigger's target as a claimable waiting_agent task (P4.R1). The hub never executes the target tool." }),
    orphaned: Flags.boolean({ description: "Filter inbound events down to orphaned trigger bindings." }),
    externalEventId: Flags.string({ description: "Provider event id used for replay-safe inbound event dedupe." }),
    codePath: Flags.string({ description: "Code path that owns a code-managed trigger." }),
    codeSymbol: Flags.string({ description: "Code symbol/function that owns a code-managed trigger." }),
    codeVersion: Flags.string({ description: "Code version or commit tied to a trigger registration." }),
    targetToolName: Flags.string({ description: "Hub tool name targeted by a trigger registration." }),
    catalogEntryId: Flags.string({ description: "Extension catalog entry id or slug." }),
    installId: Flags.string({ description: "Workspace extension install id." }),
    bindingId: Flags.string({ description: "Project tool binding id." }),
    credentialRefs: Flags.string({ description: "JSON object of credential refs keyed by requirement. Values must be vault:// refs." }),
    config: Flags.string({ description: "JSON object extension config. Raw secrets are rejected." }),
    allowedSurfaces: Flags.string({ description: "Comma-separated surfaces allowed for an extension tool binding." }),
    allowHostExecution: Flags.string({ description: "Enable or disable workspace-owned host execution (true or false)." }),
    reportPath: Flags.string({ description: "Path to a harness-run-report.v1 JSON file." }),
    tools: Flags.string({ description: "Comma-separated tool sequence for a skill canonical key." }),
    compat: Flags.string({ description: "Comma-separated compatibility surfaces for a skill canonical key." }),
    supportFiles: Flags.string({ description: "Comma-separated support file paths for a skill canonical key." }),
    parentVersion: Flags.string({ description: "Parent version id for a skill contribution variant." }),
    slug: Flags.string({ description: "Slug for a resource crew, or the skill directory name under the .agents/skills root (skill-install; defaults to a slugified --name)." }),
    promotionId: Flags.string({ description: "Resource promotion id to approve." }),
    warEventType: Flags.string({ description: "War room event type (e.g. tool_call_started, approval_requested)." }),
    title: Flags.string({ description: "Safe title for a war room event/live item." }),
    liveItemKind: Flags.string({ description: "War room live item kind: session, tool_call, approval, handoff, checkpoint." }),
    liveItemStatus: Flags.string({ description: "War room live item status: open, running, waiting_approval, succeeded, failed, etc." }),
    receiptId: Flags.string({ description: "Exact receipt id for receipt audit lookup, or a receipt referenced by a war room event." }),
    payloadRef: Flags.string({ description: "Encrypted payload reference for war room raw input/output." }),
    policyDecisionEventId: Flags.string({ description: "Policy decision event id referenced by a run event." }),
    hookEventId: Flags.string({ description: "Hook event id referenced by a run event." }),
    warRoomEventId: Flags.string({ description: "War Room event id referenced by a run event." }),
    sinceSequence: Flags.integer({ description: "War room snapshot: only return events after this sequence." }),
    afterEvent: Flags.string({ description: "run-timeline: page forward from this run-event id (cross-run cursor). Take the last item's id from the previous page; without it the page is the newest events in scope." }),
    maxEvents: Flags.integer({ description: "War room snapshot: cap the number of recent events returned." }),
    label: Flags.string({ description: "Human label for a seat template (position)." }),
    template: Flags.string({ description: "Seat template key (position) to onboard a seat under or to update." }),
    baseRole: Flags.string({ description: "Base seat role for a position: admin, editor, operator, or viewer." }),
    riskCeiling: Flags.string({ description: "Highest tool risk a position may run: read, write, external, or destructive." }),
    audience: Flags.string({ description: "Default data-sharing audience for a position: seat-private, seat-crew, project-shared, or workspace-shared." }),
    strictSurface: Flags.boolean({ description: HOOK_FLAG_SCHEMA.strictSurface.description }),
    forceSurface: Flags.boolean({ description: HOOK_FLAG_SCHEMA.forceSurface.description }),
    setDefault: Flags.boolean({ description: "Mark a position as the default applied when onboarding without an explicit position." }),
    capabilities: Flags.string({ description: "JSON object of seat-template capability overrides (clamped to the base role)." }),
    toolDefaults: Flags.string({ description: "JSON array of seat-template tool defaults: [{toolPattern, riskLevel?, decision, reason?}]." }),
    sinceHours: Flags.integer({ aliases: ["since-hours"], description: "context-stats lookback window in hours.", default: 24 }),
    recordFeedback: Flags.boolean({ description: "context-stats: persist derived document injection feedback counters." }),
    stdin: Flags.boolean({ description: "Read the sensitive value from stdin (fd 0). `hub secret set` accepts stdin or SERAI_SECRET_VALUE, never `--value`; `hub encrypt` prefers stdin/file but also supports `--content`." }),
    reveal: Flags.boolean({ description: "Rejected for `hub secret get`; plaintext access must use the governed decrypt workflow." }),
    acceptLocal: Flags.boolean({ description: "sync-skills: accept queued local contribution proposals into existing hub skills." }),
    pull: Flags.boolean({ description: "sync-skills: pull hub-owned skills down to this surface's local skill root." }),
    extractSecrets: Flags.boolean({ description: "sync-skills: extract raw credential spans into hub workspace secrets before importing sanitized skill text." }),
    rewriteLocal: Flags.boolean({ description: "sync-skills: with --extractSecrets, rewrite source SKILL.md files with vault placeholders only." }),
    value: Flags.string({ description: "Rejected for `hub secret set`; use SERAI_SECRET_VALUE or --stdin so plaintext does not enter argv." }),
    arm: Flags.string({ description: "One hubful arm for bench-l2 frame-report: hub-incumbent or hub-candidate.", default: "hub-incumbent" }),
    out: Flags.string({ description: "Write bench-l2 frame-report JSON to this file." })
  };

  static args = {
    command: Args.string({
      description: `Command: ${commands.join(", ")}.`,
      required: false
    })
  };

  /**
   * Run work a command deferred until after its output was printed (post-output-tasks.ts: the Jev
   * shadow draw beside `hub receipts`). oclif calls this once `run()` has returned, and `run()`
   * prints before returning. A failed command never earned its follow-up: a thrown error drops the
   * queue here, and a failure rendered as a problem (which then returns normally) has already
   * dropped it in `renderCliProblem`.
   */
  override async finally(error: Error | undefined): Promise<unknown> {
    if (error) discardPostOutputTasks();
    else await drainPostOutputTasks();
    return super.finally(error);
  }

  async run() {
    const { args, flags, raw } = await this.parse(Hub);
    // Parsed tokens distinguish explicit filters from a string value or positional after `--`,
    // including when an earlier string flag consumes `--` as its literal value.
    this.parsedMemoryNamespaceProvided = raw?.some((token) => token.type === "flag" && token.flag === "namespace");
    this.parsedSurfaceProvided = raw?.some((token) => token.type === "flag" && token.flag === "surface");
    // Adoption documents --windowDays; its projection uses --days. Only forward an
    // explicit parsed flag: document-history owns windowDays' shared default of 3.
    // Keep existing --days callers authoritative when both spellings are present.
    if (args.command === "adoption" && flags.days === undefined && raw?.some((token) => token.type === "flag" && token.flag === "windowDays")) {
      flags.days = flags.windowDays;
    }
    if (args.command === "bypass" && flags.help !== true) {
      // Runs ahead of the dispatcher, so its failures need the same problem rendering: left to
      // oclif they printed a bare stderr line and nothing on stdout, even under --json.
      try {
        this.log(serializeJsonPayload((await import("./handlers/bypass.js")).handleBypassCommand(flags)));
      } catch (error) {
        // Local owner-consent verb: it never reaches the backend, so keep the refusal's own text.
        this.renderProblem(localOnlyCliProblem(error), flags.json === true);
      }
      return;
    }
    if (args.command === "commands") {
      const payload = buildCommandsPayload(flagCatalog());
      if (flags.json) {
        this.log(serializeJsonPayload(payload));
      } else {
        this.log(payload.commands.map((command) => command.name).join("\n"));
      }
      return;
    }
    if (flags.help === true || args.command === "help") {
      const rawHelpArgv = args.command === "help" ? this.argv.slice(1) : this.argv;
      const targetIndex = rawHelpArgv.findIndex((arg) => !arg.startsWith("-"));
      const targetArgv = targetIndex >= 0 ? rawHelpArgv.slice(targetIndex) : rawHelpArgv;
      // Bare `hub --help` / `hub help` (no verb) renders the top-level command list — NOT
      // status-specific help. Defaulting to "status" here was why `hub --help` printed
      // `Usage: hub status` with no verb list. Only an explicit verb targets one command.
      const targetCommand = args.command === "help" ? rawHelpArgv[targetIndex] : args.command;
      const payload = buildCommandHelpPayload(targetCommand ? commandVariantFor(targetCommand, targetArgv) : undefined, flagCatalog());
      if (flags.json) {
        this.log(serializeJsonPayload(payload));
      } else {
        this.log(renderCommandHelp(payload));
      }
      if (targetCommand && !payload.known) process.exitCode = 1;
      return;
    }
    if (
      flags.version === true ||
      (args.command === "version" && !strayPositionalId(this.argv) && (await import("./handlers/admin.js")).isBareCliVersionRead(flags, this.argv))
    ) {
      const payload = (await import("./handlers/admin.js")).buildCliVersionInfo();
      if (flags.json) {
        this.log(serializeJsonPayload(payload));
      } else {
        this.log((await import("./handlers/admin.js")).renderCliVersionInfo(payload));
      }
      return;
    }
    if (flags.bundleInfo === true) {
      const payload = inspectHubCliBundle(defaultRepoRoot());
      if (flags.json) {
        this.log(serializeJsonPayload(payload));
      } else {
        this.log(`hub CLI bundle: ${payload.present ? "present" : "missing"}`);
        this.log(`  path: ${payload.path}`);
        this.log(`  embeddedCommit: ${payload.embeddedCommit ?? "unknown"}`);
        this.log(`  currentHead: ${payload.currentHead ?? "unknown"}`);
        this.log(`  current: ${payload.current === null ? "unknown" : String(payload.current)}`);
        if (payload.warning) this.log(`  warning: ${payload.warning}`);
      }
      return;
    }
    // Decision 10: bare `hub` with no subcommand should never blast oclif help.
    // If both the agent token (`~/.serai/agent.json`) and a project marker
    // (`.serai/config.json` walking up from cwd) resolve, fall through to
    // `status` so the operator gets a one-glance snapshot. Otherwise print a
    // friendly nudge pointing at `hub connect`.
    if (args.command === undefined) {
        const home = flags.homeDir ? String(flags.homeDir) : homedir();
        const cwd = flags.projectRoot ? String(flags.projectRoot) : process.cwd();
        const hasAgent = listAgentConfigs(home).length > 0 || Boolean(process.env.SERAI_AGENT_TOKEN?.trim());
        const hasProject = Boolean(projectBindingFromCwd(cwd));
        if (!hasAgent || !hasProject) {
          const payload = {
            status: "not-connected",
            hasAgent,
            hasProject,
            hint: "Run `hub connect --surfaces codex` to begin (or claude-code, hermes).",
            docs: "https://serai.run/docs"
          };
          if (flags.json) {
            this.log(serializeJsonPayload(payload));
          } else {
            this.log("No Serai connection found on this machine.");
            this.log("Run `hub connect --surfaces codex` to begin (or claude-code, hermes).");
            this.log("Docs: https://serai.run/docs");
          }
          return;
        }
    }
    const command = args.command ?? "status";
    const commandVariant = commandVariantFor(command, this.argv);
    const mutationCommand = mutationCommandFor(commandVariant, this.argv);

    // Syntax failures are local facts. Resolve them before selecting a store,
    // authenticating, or hydrating so a typo can never be replaced by a backend error.
    const commandProblem = validateCliCommand(command, commandVariant, this.argv, commands);
    if (commandProblem) {
      this.renderProblem(commandProblem, flags.json === true);
      return;
    }

    // `hub mcp serve` IS the Serai MCP server (the registration `hub connect`
    // writes into ~/.claude.json / ~/.codex/config.toml). It must own stdout for
    // the stdio protocol, never print a payload, and skip scope/auth/store
    // hydration entirely — the server derives scope per call from its own env
    // and hub tokens. Short-circuit before any of the normal command plumbing.
    if (commandVariant === "mcp:serve") {
      await runMcpServe();
      return;
    }

    // Pure local fingerprinting for deploys and harness drift checks. This must
    // not hydrate the store or require hub auth; production .env files often set
    // token-required mode, while the fingerprint only reads repository artifacts.
    if (commandVariant === "harness-version") {
      const payload = (await import("./handlers/harness-version.js")).handleHarnessVersionCommand({ flags });
      // The handler reports an unreadable bundle as `{ error: <string> }`; render it as the
      // standard problem (exit 1, `{ error: { code, message, ... } }` under --json).
      // Local-only verb: the message names the paths it read, so it must not be classified as a
      // backend outage by a word in one of them.
      if (isErrorEnvelopePayload(payload)) {
        this.renderProblem(localOnlyCliProblem(new Error(String((payload as { error: unknown }).error))), flags.json === true);
        return;
      }
      await this.emitPayload(commandVariant, payload, Boolean(flags.json));
      return;
    }

    if (commandVariant === "sync-status") {
      let payload: unknown;
      try {
        payload = (await import("./handlers/sync.js")).handleSyncStatusCommand({
          flags,
          probeCaller: true,
          cwd: flags.projectRoot ? String(flags.projectRoot) : defaultProjectRoot()
        });
      } catch (error) {
        // Local-only verb (an unwritable home throws from the status signal write): render the
        // standard problem instead of leaving a bare stderr line and an empty --json stdout.
        this.renderProblem(localOnlyCliProblem(error), flags.json === true);
        return;
      }
      await this.emitPayload(commandVariant, payload, Boolean(flags.json));
      return;
    }

    // Local recovery verbs only use explicitly named files. Keep them ahead of authority/auth
    // resolution, including when a selected runtime file is missing after a storage failure.
    if (["store-inspect", "store-recovery-identity", "store-restore-rehearse", "store-backup-policy"].includes(commandVariant)) {
      try {
        const handlers = await import("./handlers/store-recovery.js");
        const payload = await handlers.handleLocalStoreRecoveryCommand(commandVariant, flags);
        await this.emitPayload(commandVariant, payload, Boolean(flags.json));
        process.exitCode = handlers.localStoreRecoveryExitCode(commandVariant, payload);
      } catch (error) {
        this.renderProblem(localOnlyCliProblem(error, { code: "store_recovery_failed" }), flags.json === true);
        process.exitCode = 1;
      }
      return;
    }

    // Both paths are explicit: backup must not consult repository bindings, identity, or HOME.
    if (commandVariant === "store-backup") {
      try {
        const payload = await (await import("./handlers/store.js")).handleStoreBackupCommand(flags);
        await this.emitPayload(commandVariant, payload, Boolean(flags.json));
      } catch (error) {
        this.renderProblem(localOnlyCliProblem(error, { code: "store_backup_failed" }), flags.json === true);
        process.exitCode = 1;
      }
      return;
    }

    // Explicit paths and declaration only: never hydrate demo data, HOME, or repository config.
    if (commandVariant === "store-import-supabase" || commandVariant === "store-verify") {
      try {
        const handlers = await import("./handlers/store.js");
        const payload = commandVariant === "store-import-supabase"
          ? await handlers.handleStoreImportSupabaseCommand(flags)
          : await handlers.handleStoreVerifyCommand(flags);
        await this.emitPayload(commandVariant, payload, Boolean(flags.json));
      } catch (error) {
        this.renderProblem(localOnlyCliProblem(error, { code: "store_import_failed" }), flags.json === true);
        process.exitCode = 1;
      }
      return;
    }

    if (commandVariant === "store-migrate") {
      try {
        const payload = await (await import("./handlers/store.js")).handleStoreMigrateCommand(flags);
        await this.emitPayload(commandVariant, payload, Boolean(flags.json));
      } catch (error) {
        this.renderProblem(localOnlyCliProblem(error, { code: "store_migration_failed" }), flags.json === true);
        process.exitCode = 1;
      }
      return;
    }

    if (commandVariant === "cache") {
      const payload = buildCommandHelpPayload("cache", flagCatalog());
      if (flags.json) {
        this.log(serializeJsonPayload(payload));
      } else {
        this.log(renderCommandHelp(payload));
      }
      return;
    }

    if (commandVariant === "cache:doctor") {
      const payload = (await import("./handlers/sync.js")).handleCacheDoctorCommand({ flags });
      await this.emitPayload(commandVariant, payload, Boolean(flags.json));
      return;
    }

    // These two run ahead of the dispatcher, so their refusals need the same problem rendering:
    // left to oclif they printed a bare stderr line and nothing on stdout, even under --json.
    if (commandVariant === "cache:triage-outbox") {
      let payload: Awaited<ReturnType<typeof import("./handlers/sync-triage.js").handleSyncTriageCommand>>;
      try {
        payload = await (await import("./handlers/sync-triage.js")).handleSyncTriageCommand({ flags });
      } catch (error) {
        this.renderProblem(localOnlyCliProblem(error), flags.json === true);
        return;
      }
      await this.emitPayload(commandVariant, payload, Boolean(flags.json));
      return;
    }

    if (commandVariant === "cache:redrive-dlq") {
      let payload: Awaited<ReturnType<typeof import("./handlers/sync-triage.js").handleRedriveDlqCommand>>;
      try {
        // argv, not just flags: `--limit` carries a shared default that must not apply here.
        payload = await (await import("./handlers/sync-triage.js")).handleRedriveDlqCommand({ flags, argv: this.argv });
      } catch (error) {
        this.renderProblem(localOnlyCliProblem(error), flags.json === true);
        return;
      }
      await this.emitPayload(commandVariant, payload, Boolean(flags.json));
      return;
    }

    if (commandVariant === "cache:ack-dlq-loss") {
      let payload: unknown;
      try {
        payload = (await import("./handlers/sync.js")).handleAcknowledgeDlqLossCommand({ flags });
      } catch (error) {
        this.renderProblem(localOnlyCliProblem(error), flags.json === true);
        return;
      }
      // No cache directory means nothing was looked at, so the verb failed: render a problem so
      // the exit status and the --json envelope say so. A cache with no recorded loss was looked
      // at and has nothing left to acknowledge; that stays the handler's own exit-0 result.
      if ((payload as { reason?: string }).reason === "no-cache-dir") {
        this.renderProblem(localOnlyCliProblem(
          new Error("Could not resolve a Serai cache directory; pass --cacheDir <dir> explicitly."),
          { code: "cache_dir_unresolved" }
        ), flags.json === true);
        return;
      }
      await this.emitPayload(commandVariant, payload, Boolean(flags.json));
      return;
    }

    // `session-start --harness --harnessPreview` is a read-only run of the installed SessionStart
    // hook: the same adapter (runSessionStartHarness) and the same handler, with every durable
    // write skipped. It means nothing on any other command, so refuse it there.
    if (flags.harnessPreview === true && !(flags.harness === true && isSessionBootstrapCommand(commandVariant))) {
      this.renderProblem(asCliProblem(new Error("--harnessPreview applies only to `session-start --harness`."), { code: "invalid_arguments" }), flags.json === true);
      return;
    }
    const harnessDispatch = flags.harness === true && (isSessionBootstrapCommand(commandVariant) || isHarnessHookCommand(commandVariant));
    // Hook payload cwd must be parsed before ambient binding. Non-hook commands
    // keep the ordinary repo-default pipeline here; hook adapters apply it after stdin.
    const flagsForSurface = harnessDispatch ? flags : applyProjectBindingDefault(flags);
    let resolvedSurface: ReturnType<typeof resolveBootstrapSurfaceFlags>;
    try {
      resolvedSurface = resolveBootstrapSurfaceFlags(commandVariant, flagsForSurface, {
        hookSurface: flags.harness === true && isHarnessHookCommand(commandVariant)
      });
    } catch (error) {
      this.renderProblem(asCliProblem(error, { code: "surface_mismatch" }), flags.json === true);
      return;
    }
    const effectiveFlags = resolvedSurface.flags;

    if (flags.harness === true && isSessionBootstrapCommand(commandVariant)) {
      await this.runSessionStartHarness(commandVariant, effectiveFlags);
      return;
    }

    if (flags.harness === true && isHarnessHookCommand(commandVariant)) {
      await this.runHarnessHook(commandVariant, effectiveFlags);
      return;
    }

    const initialProjectId = effectiveFlags.global ? undefined : effectiveFlags.project ? String(effectiveFlags.project) : undefined;
    const commandStartedAt = Date.now();
    // F6: reject locally-invalid arguments (missing required flags, bad enum, malformed
    // UUID/JSON) BEFORE any store is selected or hydrated, so a typo fails in milliseconds
    // instead of behind a ~35s backend timeout (dogfood J1/T1 BP-3). Same render+early-exit
    // shape as the mutationProblem guard below; no network is touched on the reject path.
    try {
      preflightCliArguments(commandVariant, effectiveFlags, this.argv);
      // A `hub version` write with no target is a usage error, not a backend problem: check it
      // here so a degraded or absent backend can never mask the missing --resourceId/--name.
      if (args.command === "version" && !(await import("./handlers/admin.js")).isBareCliVersionRead(effectiveFlags, this.argv)) {
        (await import("./handlers/admin.js")).assertCliVersionWriteUsage(effectiveFlags, this.argv);
      }
    } catch (error) {
      this.renderProblem(localOnlyCliProblem(error, { code: "invalid_arguments" }), flags.json === true);
      return;
    }
    if (commandVariant === "fleet:doctor") {
      try {
        const payload = (await import("./handlers/delegation.js")).inspectLocalFleetCapacity(effectiveFlags);
        await this.emitPayload(commandVariant, payload, Boolean(flags.json));
      } catch (error) {
        this.renderProblem(localOnlyCliProblem(error), flags.json === true);
      }
      return;
    }
    try {
      initializePlainCommandRuntimeStore(effectiveFlags.projectRoot ? String(effectiveFlags.projectRoot) : process.cwd());
    } catch (error) {
      // Preserve a repository's selected authority when its ledger is missing; report a
      // bounded recovery envelope rather than forwarding the adapter's raw path/stack.
      const missingSqliteLedger = process.env.SERAI_STORE_MODE === "sqlite" &&
        Boolean(process.env.SERAI_STORE_PATH?.trim()) && !existsSync(process.env.SERAI_STORE_PATH!);
      const problem = missingSqliteLedger ? new CliProblemError({
        code: "store_authority_failed",
        message: "The configured local SQLite ledger is unavailable. No replacement was created.",
        hint: "Restore the existing ledger or deliberately configure another store, then retry.",
        retryable: false
      }) : error;
      this.renderProblem(localOnlyCliProblem(problem, { code: "store_authority_failed" }), flags.json === true);
      return;
    }
    resetHydrationTiming();
    const storeResolution = resolveStoreForCommand({
      command: commandVariant,
      argv: this.argv,
      workspaceId: effectiveFlags.workspace ? String(effectiveFlags.workspace) : undefined,
      projectId: initialProjectId
    });
    const selectedBackendKind = runtimeStore.capabilities.backendKind;
    const mutationProblem = mutationBackendProblem(mutationCommand, selectedBackendKind);
    if (mutationProblem) {
      this.renderProblem(mutationProblem, flags.json === true);
      return;
    }
    const latencyTracer = await newLatencyTracer({
      workspaceId: effectiveFlags.workspace ? String(effectiveFlags.workspace) : undefined,
      projectId: initialProjectId,
      actorId: effectiveFlags.actor ? String(effectiveFlags.actor) : undefined,
      surface: latencySurfaceFromFlags(effectiveFlags),
      sessionRef: effectiveFlags.session ? String(effectiveFlags.session) : undefined,
      requestId: commandVariant,
      unitName: `cli.${commandVariant}`,
      metadata: { commandVariant, json: Boolean(flags.json) }
    });
    const executionRoot = effectiveFlags.projectRoot ? String(effectiveFlags.projectRoot) : process.cwd();
    const bindingPathForHint = findProjectConfigPath(executionRoot);
    // Scoped commands hydrate only after repository/auth validation and the
    // active-role gate. Identity/onboarding repair verbs keep their legacy warm-up.
    const skipWarmupHydrate =
      !commandExemptFromRepoUnbound(commandVariant) ||
      isSessionBootstrapCommand(commandVariant) ||
      storeResolution.servedFromMirror ||
      commandVariant === "connect" ||
      commandVariant === "disconnect" ||
      commandVariant === "init" ||
      commandVariant === "doctor" ||
      commandVariant === "update";
    try {
      if (!skipWarmupHydrate) {
        await runWithLatencyTracer(latencyTracer, () => hydrateRuntimeStore(
          { workspaceId: String(effectiveFlags.workspace), projectId: initialProjectId },
          cliDispatchHydrationOptionsForLabel(commandVariant, {
            eventName: hydrationEventNameForCliCommand(commandVariant, effectiveFlags),
            machineOutput: isMachineOutputRequested(effectiveFlags),
            verbose: effectiveFlags.verbose === true,
            include: effectiveFlags.include
          })
        ));
      }
    } catch (error) {
      // Warm-up now exists only for explicit identity/onboarding/diagnostic
      // exemptions. Preserve their stale implicit-scope recovery; scoped commands
      // do not reach the store until resolveAuthenticatedScope validates identity.
      if (workspaceFlagWasProvided() || !isScopeNotFoundError(error)) {
        await finishAndPersistLatency(latencyTracer, "error", { phase: "hydrate", error: error instanceof Error ? error.message : String(error) });
        const hydration = hydrationErrorPayload(error);
        const problem = hydration
          ? backendUnavailableProblem(typeof hydration.code === "string" ? hydration.code : undefined, error)
          : asCliProblem(error, error instanceof UnknownWorkspaceError
            // #423: with no store configured every workspace is unknown; say what is unset.
            ? { code: "unknown_workspace", hint: hasNoConfiguredStore(runtimeStore) ? UNSET_STORE_UNKNOWN_WORKSPACE_HINT : undefined }
            : {});
        this.renderProblem(problem, flags.json === true);
        return;
      }
      process.stderr.write(`${renderWarmupHydrationWarning(error, bindingPathForHint)}\n`);
    }

    const mutation = isMutationCommand(mutationCommand);
    // A mirror-first memory ADD may fall back to the live store after admission, so its
    // honest-write tracking binds to the live store up front (an admitted ADD writes nothing
    // live, and its queued outbox state takes precedence in the envelope).
    const mirrorFirstMemoryCandidate = storeResolution.servedFromMirror
      && "command" in storeResolution
      && storeResolution.command === "memory:record";
    const trackedBackendKind = mirrorFirstMemoryCandidate ? liveStoreBackendKind() : selectedBackendKind;
    let dispatchedPayload: unknown;
    const writeExecution = await executeWithHonestWrites({
      dispatch: () => runWithLatencyTracer(
        latencyTracer,
        async () => (dispatchedPayload = await this.dispatch(commandVariant, normalizeRuntimeFlags(effectiveFlags)))
      ),
      flushUnlessFinalized: (value) => flushStoreUnlessFinalized(
        value,
        () => runWithLatencyTracer(latencyTracer, () => flushRuntimeStore())
      ),
      ...(mutation && trackedBackendKind === "supabase"
        ? mirrorFirstMemoryCandidate
          ? {
              beginTracking: beginLiveTrackedWriteBatch,
              consumeTracking: consumeLiveTrackedWriteBatch
            }
          : {
              beginTracking: beginRuntimeTrackedWriteBatch,
              consumeTracking: consumeRuntimeTrackedWriteBatch
            }
        : {}),
      ...(typeof effectiveFlags.idempotencyKey === "string" && effectiveFlags.idempotencyKey.trim()
        ? { idempotencyKey: effectiveFlags.idempotencyKey }
        : {}),
      // A handler that mints its own replay key (task ask) is as safe to retry as one given
      // --idempotencyKey; without this the envelope reported safeToRetry:false on exactly the
      // escalation path a blocked delegate has to replay.
      beginIdempotencyCapture: beginIdempotencyKeyCapture,
      consumeIdempotencyCapture: consumeDeclaredIdempotencyKey,
      defaultKind: commandVariant
    });
    if (writeExecution.status === "failure") {
      const rawError = writeExecution.error;
      // Dogfood F2: scope-not-found deep in a command means a stale binding or a
      // wiped workspace — name the binding file and the remedy instead of leaving
      // a bare UUID.
      const staleScope = isScopeNotFoundError(rawError);
      const error = staleScope ? withStaleScopeHint(rawError, bindingPathForHint) : rawError;
      const hydration = hydrationErrorPayload(error);
      const baseProblem = staleScope && bindingPathForHint
        ? dispatchScopeLookupProblem(rawError, this.preDispatchBindingValidated)
        : hydration
          ? backendUnavailableProblem(typeof hydration.code === "string" ? hydration.code : undefined, error)
          : asCliProblem(error, {
              code: rawError instanceof UnknownWorkspaceError ? "unknown_workspace" : undefined,
              // #423: with no store configured every workspace is unknown; say what is unset.
              hint: rawError instanceof UnknownWorkspaceError && hasNoConfiguredStore(runtimeStore)
                ? UNSET_STORE_UNKNOWN_WORKSPACE_HINT
                : /not found|unknown/i.test(error instanceof Error ? error.message : String(error))
                  ? truncatedIdHintFromFlags(effectiveFlags)
                  : undefined
            });
      const problem = mutation
        ? attachDurableWriteProblem(baseProblem, writeExecution.durableWrite)
        : baseProblem;
      await finishAndPersistLatency(latencyTracer, "error", { phase: "dispatch", error: error instanceof Error ? error.message : String(error) });
      this.renderProblem(problem, flags.json === true);
      return;
    }
    const issuedCapabilityRoute: CliIssuedCapabilityRoute | undefined = (
      commandVariant === "task-claim" ||
      commandVariant === "hub-token" ||
      commandVariant === "connect" ||
      commandVariant === "join"
    ) ? commandVariant : undefined;
    const outputScrubOptions: CliOutputScrubOptions = {
      recipeOutputRoute: recipeOutputRoute(commandVariant),
      ...(issuedCapabilityRoute ? { issuedCapabilityRoute } : {}),
      ...((commandVariant === "approval" || commandVariant === "approvals") && !flags.json ? { approvalHumanOutput: true } : {})
    };
    const hasInvocation = invocationEnvelopeExitStatus(commandVariant, writeExecution.payload) !== undefined
      || this.governedCliToolExitStatus !== undefined;
    const projectedPayload = hasInvocation ? (await import("./failure-projection.js")).withCliInvocationFailure(writeExecution.payload, {
      nested: commandVariant === "acp:invoke" || commandVariant === "acp-invoke",
      locallyClassifiedFailure: this.governedCliFailure
    }) : writeExecution.payload;
    const payload = scrubCliOutputPayload(projectedPayload, outputScrubOptions);
    if (writeExecution.recovered && flags.json !== true) {
      process.stderr.write(`${renderRecoveredWriteWarning(payload)}\n`);
    }

    const returnedProblem = cliProblemFromPayload(payload);
    if (returnedProblem) {
      const problem = mutation && writeExecution.durableWrite
        ? attachDurableWriteProblem(returnedProblem, writeExecution.durableWrite)
        : returnedProblem;
      await finishAndPersistLatency(latencyTracer, "error", { phase: "dispatch", error: returnedProblem.message });
      this.renderProblem(problem, flags.json === true);
      return;
    }
    // Allowlist (see invokeToolExitStatus): only a decision that proves the tool ran, or was handed
    // to the host to run, keeps exit 0. The full envelope still prints below either way.
    // `hub acp invoke` nests that envelope under `invocation`; the same allowlist reads it there.
    if (invocationEnvelopeExitStatus(commandVariant, payload) === 1) process.exitCode = 1;
    if (manifestValidationExitStatus(commandVariant, payload) === 1) process.exitCode = 1;
    // The same rule for every verb that is one governed tool call under another name: a
    // `needs_approval`, `blocked` or `failed` decision did not run the tool, so the verb exits 1.
    if (commandVariant !== "invoke-tool" && this.governedCliToolExitStatus === 1) process.exitCode = 1;

    if (flags.json) {
      const outputSpan = latencyTracer?.startSpan({
        unitKind: "subsystem",
        unitName: "cli.output.serialize",
        metadata: { commandVariant }
      });
      // Read after dispatch: a mirror-first memory ADD that fell back wrote to the live store.
      const backend = isMutationCommand(mutationCommand)
        ? cliBackendFromStoreKind(runtimeStore.capabilities.backendKind)
        : undefined;
      // Every rendering below shares one clock, so each candidate carries identical decorations.
      const finishedAt = Date.now();
      const outputPipeline: CliJsonOutputPipeline = {
        scrub: outputScrubOptions,
        decorate: (scrubbedPayload) => {
          // F5: mark a read whose required facet degraded so a zero-row result is not misread as
          // authoritative absence (dogfood J8 T3, J4). Reads only — a mutation command never
          // carries resultConfidence:degraded — and a no-op when nothing degraded, so clean output
          // stays byte-identical. markHydrationDependentResult is itself a no-op for unmapped paths.
          const markedPayload = isMutationCommand(mutationCommand)
            ? scrubbedPayload
            : markHydrationDependentResult(commandVariant, scrubbedPayload);
          const backendPayload = backend
            ? issuedCapabilityRoute
              ? isPlainRecord(markedPayload)
                ? { ...markedPayload, backend }
                : { result: markedPayload, backend }
              : attachCliBackend(markedPayload, backend)
            : markedPayload;
          return attachHydrationEnvelope(
            attachMirrorReadEnvelope(
              attachReadTimings({
                commandVariant,
                payload: backendPayload,
                startedAt: commandStartedAt,
                finishedAt,
                commandSections: this.dispatchHydrationSections
              })
            )
          );
        },
        refreshWireDiagnostics: (value, text) => refreshContextFrameWireDiagnostics(commandVariant, value, text)
      };
      // A named-resource context-frame arrives with every representation it may take. The one
      // emitted is the first whose complete stdout fits the caller's cap, measured on the string
      // renderCliJsonOutput returns, and that same string is what gets written.
      const handlerPayload = dispatchedPayload;
      const outputPlan = contextFrameOutputPlan(handlerPayload);
      // A durable-write envelope is spread over the handler's result after dispatch; every
      // candidate has to carry it to be rendered as it would be written.
      const writeEnvelope = outputPlan && writeExecution.payload !== handlerPayload && isPlainRecord(handlerPayload) && isPlainRecord(writeExecution.payload)
        ? Object.fromEntries(Object.entries(writeExecution.payload).filter(([key, value]) => handlerPayload[key] !== value))
        : undefined;
      const selectedOutput = outputPlan
        ? selectContextFrameOutput(outputPlan, (candidate) => renderCliJsonOutput(
          scrubCliOutputPayload(writeEnvelope ? { ...candidate, ...writeEnvelope } : candidate, outputScrubOptions),
          outputPipeline
        ))
        : undefined;
      const output = selectedOutput?.output ?? renderCliJsonOutput(payload, outputPipeline);
      const serialized = output.slice(0, -1);
      outputSpan?.end();
      // Observe only after the final application writer accepted the redacted JSON and newline.
      await writeContextStdout(output);
      if (selectedOutput) {
        try {
          await outputPlan?.persistSelection?.(selectedOutput);
          await runWithLatencyTracer(latencyTracer, () => flushRuntimeStore());
        } catch (error) {
          process.exitCode = 1;
          process.stderr.write(`${renderContextSelectionPersistenceWarning(error)}\n`);
        }
      }
      await runWithLatencyTracer(latencyTracer, () => emitContextOutputTrace({
        commandVariant,
        workspaceId: effectiveFlags.workspace ? String(effectiveFlags.workspace) : undefined,
        projectId: initialProjectId,
        sessionRef: effectiveFlags.session ? String(effectiveFlags.session) : undefined,
        serialized,
        // Scrubbing clones the public payload. Keep the private evidence association on
        // the handler's original object while measuring only the final written bytes.
        sourceCarrier: selectedOutput?.payload ?? writeExecution.payload
      })).catch(() => { /* Optional capture cannot turn completed stdout into a command error. */ });
      await finishAndPersistLatency(latencyTracer);
      return;
    }

    if (commandVariant === "connect" && isPlainRecord(payload) && payload.mode === "never" && typeof payload.message === "string") {
      this.log(payload.message);
      await finishAndPersistLatency(latencyTracer);
      return;
    }

    await this.printHuman(commandVariant, payload);
    const mirrorHydration = currentMirrorReadHydration();
    if (mirrorHydration) this.log(`Mirror snapshot: synced ${mirrorHydration.syncedAt} (${mirrorHydration.snapshotAgeMs} ms old).`);
    await finishAndPersistLatency(latencyTracer);
  }

  // Surface-native harness hook entrypoint (Claude Code / Codex / Hermes hook protocol).
  // The governed decision is resolved by the oclif-free core (harness-hook-core.ts) — the
  // exact code the slim `hub-hook` bin runs, so both entrypoints emit a byte-identical
  // decision (apps/cli/test/hook-parity.test.ts is the load-bearing guard). This adapter
  // keeps only the oclif-side concerns the bin omits: the latency span around the dispatch,
  // the stdout/stderr write, the post-hook local-first mirror finalize, and the exit. The
  // single emit + this.exit() lives OUTSIDE the try so the oclif ExitError is not swallowed.
  private async runHarnessHook(command: string, flags: Record<string, unknown>) {
    // HUBREV-P4: the fire races its event budget exactly as the slim `hub-hook` bin does, and a
    // deadline renders through the same core helper, so hook-parity holds on the degraded path.
    const state: HarnessHookFireState = {
      projectRoot: flags.projectRoot ? String(flags.projectRoot) : process.cwd()
    };
    const budgetEvent = hookBudgetEventForCommand(command);
    if (!budgetEvent) this.exit(await this.runHarnessHookFire(command, flags, state));
    startHookProfile();
    // Counted from process start and armed before the fire, as in the slim `hub-hook` bin, with the
    // same scrubbed start time, deferred-wait backstop and deferred-overrun ledger line.
    const budgetMs = resolveHookBudgetMs(budgetEvent!);
    const elapsedMs = takeHookProcessElapsedMs();
    const deadlineMs = remainingHookBudgetMs(budgetMs, elapsedMs);
    armHookDeadline(deadlineMs);
    let deferred = false;
    const raceOptions: HookDeadlineRaceOptions = {
      holdProcess: hookDeadlineHoldsProcess(budgetEvent!),
      backstopAtMs: hookDeferredBackstopAtMs(budgetEvent!, elapsedMs),
      emitted: () => state.emittedExitCode !== undefined,
      onDefer: () => { deferred = true; }
    };
    const work = this.runHarnessHookFire(command, flags, state);
    const raced = await raceHookDeadline(work, deadlineMs, raceOptions);
    let settled = settleHookDeadline(raced, state);
    if (settled.kind === "await-work") {
      deferred = true;
      settled = settleDeferredHookWork(await awaitDeferredHookWork(work, deadlineMs, raceOptions), state);
    }
    const surface = hookDeadlineSurface(flags);
    const overrunMetadata = () => hookOverrunMetadata(state.storeMode, latestHookPhase());
    const overrun = { at: new Date().toISOString(), event: budgetEvent!, command, surface, budgetMs };
    if (deferred && settled.kind !== "render-deadline") {
      recordHookBudgetExceeded(flags.homeDir ? String(flags.homeDir) : homedir(), {
        ...overrun,
        ...overrunMetadata(),
        deferred: true
      });
    }
    if (settled.kind === "finished") this.exit(settled.exitCode);
    // The decision was already delivered and only mirror/latency maintenance was still running:
    // keep that answer (flushed first), never a second one on the same stream.
    if (settled.kind === "keep-emitted") await exitAfterStdioFlush(settled.exitCode);
    const deadline = renderHarnessHookDeadline(state.flagsForHook ? runtimeStoreExtras : undefined, {
      command,
      surface,
      budgetMs,
      advisory: state.advisory
    });
    // Synchronous fd writes: the hard exit below must not race an async pipe flush.
    if (deadline.stdout) writeSync(1, safeCliOutputText(deadline.stdout));
    if (deadline.stderr) writeSync(2, `${safeCliOutputText(deadline.stderr)}\n`);
    recordHookBudgetExceeded(flags.homeDir ? String(flags.homeDir) : homedir(), {
      ...overrun,
      ...overrunMetadata(),
      ...(deferred ? { deferred: true as const } : {})
    });
    // The abandoned fire may still hold sockets or timers; the deadline is the end of this process.
    process.exit(deadline.exitCode);
  }

  private async runHarnessHookFire(
    command: string,
    flags: Record<string, unknown>,
    state: HarnessHookFireState
  ): Promise<number> {
    let out: HarnessHookOutput = { stdout: "", exitCode: 0 };
    let surface: AgentSurface = "claude-code";
    let latencyTracer: LatencyTracer | undefined;
    let mirrorScope: { workspaceId: string; projectId?: string } | undefined;
    let executionContext: import("@serai/core/hook").HookExecutionContext | undefined;
    let projectRoot = state.projectRoot;
    try {
      // Payload cwd is authoritative and must be known before binding/auth/store work.
      const payload = parseHarnessHookPayload(await readHarnessStdin());
      // Same session identity the normal catch path proves YOLO with (fleet lanes own theirs).
      state.sessionId = fleetHookScope(payload, flags, process.env).sessionId;
      projectRoot = payload.cwd ?? projectRoot;
      const bindingHome = flags.homeDir ? String(flags.homeDir) : homedir();
      const binding = resolveRepoBinding(projectRoot, bindingHome);
      if (binding.state !== "bound") {
        if (binding.state === "unbound" && command === "hook-start") {
          const offerLine = sessionStartOfferForUnboundRepo(binding.root, bindingHome);
          if (offerLine) out = renderHarnessContext("SessionStart", offerLine);
        }
      } else {
        process.chdir(projectRoot);
        // #235: same scoped local store fallback as the slim hook bin (hub-hook.ts).
        applyScopedLocalStore(process.env, bindingHome, typeof flags.surface === "string" ? flags.surface : undefined, binding.config?.workspace);
        initializeRuntimeStoreForRoot(projectRoot);
        state.storeMode = hookOverrunStoreMode(runtimeStore.capabilities.backendKind);
        const scopedFlags = normalizeRuntimeFlags(applyProjectBindingDefault({ ...flags, projectRoot }));
        state.flagsForHook = scopedFlags;
        surface = assertSurface(String(scopedFlags.surface ?? "claude-code"));
        const eventName = harnessEventByCommand[command]!;
        const scope = await resolveAuthenticatedScopeCore(runtimeStoreExtras, command, scopedFlags, {
          sections: harnessRefreshSections(eventName),
          bestEffort: true,
          onAdmittedScope: (admitted) => {
            state.advisory = captureAuthenticatedHookAdvisory(runtimeStoreExtras, admitted, surface, state.sessionId);
          }
        });
        state.advisory = captureAuthenticatedHookAdvisory(runtimeStoreExtras, scope, surface, state.sessionId) ?? state.advisory;
        mirrorScope = { workspaceId: scope.workspaceId, projectId: scope.projectId };
        latencyTracer = await newLatencyTracer({
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          actorId: scope.actorId || undefined,
          surface,
          sessionRef: payload.sessionId ?? (scopedFlags.session ? String(scopedFlags.session) : undefined),
          requestId: command,
          unitName: `hook.${eventName}`,
          metadata: { command, eventName }
        });
        out = await runWithLatencyTracer(latencyTracer, async () =>
          resolveHarnessHookOutput(runtimeStoreExtras, {
            command,
            surface,
            scope,
            payload,
            flags: scopedFlags,
            advisory: state.advisory,
            autoInvokeExecutor: spawnAutoInvoke
          })
        );
        executionContext = hookExecutionContextFromOutput(out);
      }
    } catch (error) {
      await finishAndPersistLatency(latencyTracer, "error", { phase: "harness", error: error instanceof Error ? error.message : String(error) });
      out = renderHarnessInternalError(command, surface, error, state.advisory);
    }
    const emittedStdout = safeCliOutputText(out.stdout);
    if (emittedStdout) await writeContextStdout(emittedStdout);
    if (out.stderr) process.stderr.write(`${safeCliOutputText(out.stderr)}\n`);
    state.emittedExitCode = out.exitCode;
    if (mirrorScope) await recordHarnessContextEmission(runtimeStoreExtras, out, {
      command, surface, ...mirrorScope, sessionRef: state.sessionId, serialized: emittedStdout, executionContext
    });
    if (mirrorScope) await finalizeHookMirror(runtimeStoreExtras, command, surface, mirrorScope, projectRoot, executionContext);
    await finishAndPersistLatency(latencyTracer, out.exitCode === 0 ? "ok" : "error", { exitCode: out.exitCode });
    return out.exitCode;
  }

  // Fast SessionStart harness adapter. Installed startup hooks use the full CLI
  // `session-start --harness` path so context/identity/hook decision are compiled
  // once, while still returning the surface-native additionalContext envelope.
  private async runSessionStartHarness(command: string, flags: Record<string, unknown>) {
    // `--harnessPreview` (HUBREV-P1): the same adapter end to end, minus every write it would make.
    // The handler skips its persistence on the same flag (handlers/session.ts); the adapter forces
    // the harness self-update detect-only, never opens the latency trace, never finalizes the hook
    // mirror, and never records a budget overrun. The injection is composed exactly as the hook does.
    if (flags.harnessPreview === true) process.env.SERAI_HARNESS_AUTOUPDATE = "0";
    // HUBREV-P4: SessionStart races its budget like every hook fire. A late boot emits a
    // `bootstrap=incomplete` scope line instead of holding the session open, so the agent
    // follows the contract's fallback and runs `hub session-start` itself.
    startHookProfile();
    const state: HarnessHookFireState = {
      projectRoot: flags.projectRoot ? String(flags.projectRoot) : process.cwd()
    };
    const budgetMs = resolveHookBudgetMs("SessionStart");
    const elapsedMs = takeHookProcessElapsedMs();
    const deadlineMs = remainingHookBudgetMs(budgetMs, elapsedMs);
    armHookDeadline(deadlineMs);
    let deferred = false;
    const raceOptions: HookDeadlineRaceOptions = {
      backstopAtMs: hookDeferredBackstopAtMs("SessionStart", elapsedMs),
      emitted: () => state.emittedExitCode !== undefined,
      onDefer: () => { deferred = true; }
    };
    const work = this.runSessionStartHarnessFire(command, flags, state);
    const raced = await raceHookDeadline(work, deadlineMs, raceOptions);
    let settled = settleHookDeadline(raced, state);
    if (settled.kind === "await-work") {
      deferred = true;
      settled = settleDeferredHookWork(await awaitDeferredHookWork(work, deadlineMs, raceOptions), state);
    }
    const surface = hookDeadlineSurface({ surface: flags.surface ?? "codex" });
    const overrunMetadata = () => hookOverrunMetadata(state.storeMode, latestHookPhase());
    const overrun = { at: new Date().toISOString(), event: "SessionStart" as const, command: "session-start", surface, budgetMs };
    if (deferred && settled.kind !== "render-deadline" && flags.harnessPreview !== true) {
      recordHookBudgetExceeded(flags.homeDir ? String(flags.homeDir) : homedir(), {
        ...overrun,
        ...overrunMetadata(),
        deferred: true
      });
    }
    if (settled.kind === "finished") this.exit(settled.exitCode);
    if (settled.kind === "keep-emitted") await exitAfterStdioFlush(settled.exitCode);
    const deadline = renderHarnessHookDeadline(undefined, { command: "session-start", surface, budgetMs });
    if (deadline.stdout) writeSync(1, safeCliOutputText(deadline.stdout));
    if (deadline.stderr) writeSync(2, `${safeCliOutputText(deadline.stderr)}\n`);
    if (flags.harnessPreview !== true) {
      recordHookBudgetExceeded(flags.homeDir ? String(flags.homeDir) : homedir(), {
        ...overrun,
        ...overrunMetadata(),
        ...(deferred ? { deferred: true as const } : {})
      });
    }
    process.exit(deadline.exitCode);
  }

  private async runSessionStartHarnessFire(command: string, flags: Record<string, unknown>, state: HarnessHookFireState): Promise<number> {
    const preview = flags.harnessPreview === true;
    let out: HarnessHookOutput = { stdout: "", exitCode: 0 };
    let surface: AgentSurface = "codex";
    let latencyTracer: LatencyTracer | undefined;
    let mirrorScope: { workspaceId: string; projectId?: string } | undefined;
    let runtimeInitialized = false;
    let executionContext: import("@serai/core/hook").HookExecutionContext | undefined;
    let projectRoot = state.projectRoot;
    try {
      surface = assertSurface(String(flags.surface ?? "codex"));
      const payload = parseHarnessHookPayload(await readHarnessStdin());
      const baseTaskHint = payload.taskHint ?? payload.delegationTaskId ?? (flags.taskHint ? String(flags.taskHint) : undefined);
      const taskHint = payload.source === "compact"
        ? [baseTaskHint, "source:compact"].filter(Boolean).join(" ")
        : baseTaskHint;
      projectRoot = payload.cwd ?? projectRoot;
      const sessionStartTelemetry = harnessTelemetry(payload);
      const bootstrapFlags: Record<string, unknown> = applyProjectBindingDefault({
        ...flags,
        projectRoot,
        ...(payload.sessionId ? { session: payload.sessionId } : {}),
        ...(payload.task ? { task: payload.task } : {}),
        ...(taskHint ? { taskHint } : {}),
        ...(payload.goalId !== undefined ? { goal: payload.goalId } : {}),
        ...(payload.sessionIntent ? { intent: payload.sessionIntent } : {}),
        // Provenance thread (hermes-w0 E2E): the SessionStart receipt is built inside the
        // handler, which never sees the raw hook payload — carry the telemetry (source,
        // trigger, hookEventName, ...) so it lands under receipt metadata.harness there.
        ...(Object.keys(sessionStartTelemetry).length ? { harnessTelemetry: sessionStartTelemetry } : {})
      });
      const home = bootstrapFlags.homeDir ? String(bootstrapFlags.homeDir) : homedir();
      const flowlyPaths = hostFlowlyPathOptions(bootstrapFlags.homeDir);
      const binding = resolveRepoBinding(projectRoot, home);
      if (binding.state !== "bound") {
        if (binding.state === "unbound") {
          try {
            const offerLine = sessionStartOfferForUnboundRepo(binding.root, home, { record: !preview });
            if (offerLine) {
              const offer = renderHarnessContext("SessionStart", offerLine);
              if (offer.stdout) process.stdout.write(safeCliOutputText(offer.stdout));
            }
          } catch {
            // Silence is the safe default for unbound repos.
          }
        }
        state.emittedExitCode = 0;
        return 0;
      }
      process.chdir(projectRoot);
      // #235: same scoped local store fallback as the hub launcher and the slim hook bin.
      applyScopedLocalStore(process.env, home, typeof bootstrapFlags.surface === "string" ? bootstrapFlags.surface : undefined, binding.config?.workspace);
      initializeRuntimeStoreForRoot(projectRoot);
      state.storeMode = hookOverrunStoreMode(runtimeStore.capabilities.backendKind);
      runtimeInitialized = true;
      latencyTracer = preview ? undefined : await newLatencyTracer({
        workspaceId: bootstrapFlags.workspace ? String(bootstrapFlags.workspace) : undefined,
        projectId: bootstrapFlags.global ? undefined : bootstrapFlags.project ? String(bootstrapFlags.project) : undefined,
        actorId: bootstrapFlags.actor ? String(bootstrapFlags.actor) : undefined,
        surface,
        sessionRef: payload.sessionId ?? (bootstrapFlags.session ? String(bootstrapFlags.session) : undefined),
        requestId: command,
        unitName: "hook.SessionStart",
        metadata: { command, eventName: "SessionStart", fastBootstrap: true }
      });
      // W0.2 revise round 1 (review MAJOR-5 + MAJOR-4). The harness self-update runs BEFORE the
      // handler builds the injection, so the handler's budgeted skills-state sentence can read its
      // verdict and never recommend `hub update*` while this same injection reports it failing.
      // HUBREV-P4: the full report goes to `hub doctor` (recorded here); the injection keeps at
      // most the one-line pointer below, and only when someone must act. A preview passes no
      // source ("startup" is what lets the self-update clear a pending restart) and records nothing.
      const harnessUpdate = harnessSessionStartUpdate(home, projectRoot, surface, preview ? undefined : payload.source, flowlyPaths);
      if (!preview) recordSessionStartHousekeeping(home, surface, harnessUpdate, { projectRoot });
      const result = await runWithLatencyTracer(latencyTracer, () => this.dispatch(command, normalizeRuntimeFlags({
        ...bootstrapFlags,
        ...(harnessUpdate.report ? { harnessAutoUpdateNudge: harnessUpdate.report } : {})
      })));
      executionContext = (await import("./handlers/session.js")).sessionExecutionContextFromResult(result);
      await runWithLatencyTracer(latencyTracer, () => flushRuntimeStore());
      const resultRecord = result && typeof result === "object" && !Array.isArray(result)
        ? result as Record<string, unknown>
        : {};
      // False-green guard (F-CLI-HARNESS-SESSIONSTART-FALSE-GREEN-001): the SessionStart handler
      // RETURNS a structured error envelope for a recoverable failure (e.g. `unknown_workspace`,
      // `{error, degraded:true}`) instead of throwing. Without inspecting it here the harness went
      // straight to renderHarnessContext("SessionStart", ...) with the default exitCode 0 — a fake
      // green SessionStart, while the non-harness form exits 1. Detect the envelope and route it to
      // renderHarnessInternalError (non-zero exit, no SessionStart hookSpecificOutput on stdout).
      if (isErrorEnvelopePayload(resultRecord)) {
        const code = typeof resultRecord.error === "string" ? resultRecord.error : "session_start_failed";
        const hint = typeof resultRecord.hydrationHint === "string" ? ` ${resultRecord.hydrationHint}` : "";
        throw new Error(`SessionStart failed: ${code}.${hint}`);
      }
      const identity = resultRecord.identity && typeof resultRecord.identity === "object" && !Array.isArray(resultRecord.identity)
        ? resultRecord.identity as Record<string, unknown>
        : {};
      const actor = identity.actor && typeof identity.actor === "object" && !Array.isArray(identity.actor)
        ? identity.actor as Record<string, unknown>
        : {};
      const workspaceId = typeof actor.workspaceId === "string"
        ? actor.workspaceId
        : bootstrapFlags.workspace ? String(bootstrapFlags.workspace) : undefined;
      const projectId = bootstrapFlags.global
        ? undefined
        : bootstrapFlags.project ? String(bootstrapFlags.project) : undefined;
      if (workspaceId) mirrorScope = { workspaceId, projectId };
      const sessionStart = resultRecord.sessionStart && typeof resultRecord.sessionStart === "object" && !Array.isArray(resultRecord.sessionStart)
        ? resultRecord.sessionStart as Record<string, unknown>
        : {};
      // HUBREV-P4: the self-update report and the Hermes pending-outbox line used to be appended
      // here in full, unbudgeted — about 60% of a live SessionStart. Both live in `hub doctor` now;
      // an actionable verdict or the outbox alarm ("nothing drains it") earns one pointer line.
      // The collapsed skills-state sentence is not appended here either: the handler renders it as
      // a BUDGETED section ranked below `skill-prewarm` (handlers/session.ts). In hub-owned mode the
      // handler reads it off the hub's own sync summary, so only the summary line is appended.
      const injection = renderSessionStartHarnessInjection({
        handlerContext: typeof sessionStart.harnessAdditionalContext === "string" ? sessionStart.harnessAdditionalContext : "",
        housekeepingPointer: renderSessionStartHousekeepingPointer(harnessUpdate.attention, {
          hermesOutboxAlarm: hermesPendingOutboxSummary(home, undefined, flowlyPaths) !== undefined
        }),
        ...(sessionStart.skills && typeof sessionStart.skills === "object" && !Array.isArray(sessionStart.skills)
          ? { skillsSyncSummary: renderSkillsSyncSummary(sessionStart.skills as Parameters<typeof renderSkillsSyncSummary>[0]) }
          : {})
      });
      out = copyContextDeliverySource(result, renderHarnessContext("SessionStart", injection));
    } catch (error) {
      if (runtimeInitialized) await runWithLatencyTracer(latencyTracer, () => flushRuntimeStore());
      await finishAndPersistLatency(latencyTracer, "error", { phase: "session-start-harness", error: error instanceof Error ? error.message : String(error) });
      out = renderHarnessInternalError("hook-start", surface, error);
    }
    const emittedStdout = safeCliOutputText(out.stdout);
    if (emittedStdout) await writeContextStdout(emittedStdout);
    if (out.stderr) process.stderr.write(`${safeCliOutputText(out.stderr)}\n`);
    state.emittedExitCode = out.exitCode;
    if (mirrorScope && !preview) await recordHarnessContextEmission(runtimeStoreExtras, out, {
      command: "session-start", surface, ...mirrorScope, sessionRef: state.sessionId, serialized: emittedStdout, executionContext
    });
    if (mirrorScope && !preview) await finalizeHookMirror(runtimeStoreExtras, "hook-start", surface, mirrorScope, projectRoot, executionContext);
    await finishAndPersistLatency(latencyTracer, out.exitCode === 0 ? "ok" : "error", { exitCode: out.exitCode });
    return out.exitCode;
  }

  /**
   * Content/version-aware drift across every hub-owned artifact class, for
   * `hub doctor`. `repoRoot` is the canonical source (the checkout the CLI was
   * built from); `projectRoot` is the session cwd (where memory blocks live).
   * Fail-soft: a build error (e.g. missing template) returns an `error` field
   * rather than throwing, so doctor still reports wiring presence.
   */
  private computeHarnessDoctor(home: string, surfaces: OnboardSurface[], repoRoot: string, projectRoot: string, options: FlowlyPathOptions = {}): {
    release?: string;
    bundleVersion?: string;
    installedBundleVersion?: string;
    bundleCurrent?: boolean;
    pendingRestart?: boolean;
    surfaces: SurfaceDriftSummary[];
    /**
     * Surfaces Serai is installed on: named by the install record, or with hub-owned hooks on
     * disk. A record-less home with old hooks still loaded is installed, not "never connected".
     */
    installedSurfaces: OnboardSurface[];
    /** Whole-home same-slug byte forks. Informational: each copy still reconciles on its own status. */
    crossSurfaceForks?: CrossSurfaceFork[];
    /** One rendered line per fork, naming the exact remedy for every participating copy. */
    crossSurfaceForkNotes?: string[];
    error?: string;
  } {
    try {
      const canonical = buildCanonicalSet(repoRoot, readSkillLayout(home));
      const installed = loadInstalled(home);
      const diffsBySurface: Record<string, ArtifactDiff[]> = {};
      for (const surface of [...new Set([...surfaces, ...SKILL_SURFACES])]) {
        diffsBySurface[surface] = diffSurface(home, projectRoot, surface, canonical, installed, options);
      }
      // Forks are a whole-home fact, computed once over every skill surface and reported per
      // surface. They never rewrite a copy's status, so they never block reconciliation.
      const crossSurfaceForks = collectCrossSurfaceSkillForks(diffsBySurface);
      const summaries = surfaces.map((surface) => summarizeDrift(surface, diffsBySurface[surface] ?? [], crossSurfaceForks));
      return {
        release: canonical.release,
        bundleVersion: canonical.bundleVersion,
        installedBundleVersion: installed?.bundleVersion,
        bundleCurrent: installed?.bundleVersion === canonical.bundleVersion,
        pendingRestart: installed?.pendingRestart,
        surfaces: summaries,
        installedSurfaces: surfaces.filter((surface) => isSurfaceHarnessInstalled({
          hasInstallRecord: Boolean(installed?.perSurface?.[surface]),
          hooksOnDisk: surfaceHasHooksOnDisk(diffsBySurface[surface] ?? [])
        })),
        crossSurfaceForks,
        crossSurfaceForkNotes: renderCrossSurfaceForkLines(crossSurfaceForks)
      };
    } catch (error) {
      return { surfaces: [], installedSurfaces: [], error: (error as Error).message };
    }
  }

  /**
   * dogfood-recon R11 (Change L): positive-probe trust check for `hub doctor --probe`.
   * Static wiring confirms a hook is INSTALLED; this confirms it actually FIRES by
   * scanning the receipt ledger for a fresh receipt carrying the armed nonce (stamped
   * by resolveHarnessLifecycle when SERAI_PROBE_NONCE is set). Single ledger scan — the
   * JsonlHubStore replays the full ledger at construction, so this fresh process sees
   * receipts other processes appended before it started; there is no in-process poll.
   * Fails closed on an unauthenticated default scope (no agent token + bare ws_demo).
   */
  private async runDoctorProbe(ctx: {
    home: string;
    targetSurfaces: OnboardSurface[];
    invokingSurface?: OnboardSurface;
    cwd: string;
    workspaceId: string;
    projectId?: string;
    actorId?: string;
    authSource?: string;
    nonce: string;
    armProbe?: boolean;
    machineOutput?: boolean;
  } & FlowlyPathOptions): Promise<unknown> {
    const { home, targetSurfaces, invokingSurface, cwd, workspaceId, projectId, actorId, authSource, nonce, armProbe, machineOutput } = ctx;
    const cliCommand = inspectHubCommandAvailability(home);
    // The probe AUGMENTS the static checks — produce and return them alongside.
    // Verdict scoped to the invoking surface (lane-6); cross-surface data preserved.
    const wiring = this.doctorReportWithExecutableFixes(
      scopeWiringReportToSurface(
        await this.withDoctorHubRoundTrip(
          inspectWiring(home, targetSurfaces, {
            flowlyHome: ctx.flowlyHome,
            hermesHome: ctx.hermesHome,
            cwd,
            repoRoot: cwd,
            allowTransientPaths: process.env.SERAI_RUNTIME_MODE === "demo"
          }),
          {
            workspaceId,
            projectId,
            actorId,
            machineOutput,
            hermesHome: ctx.hermesHome
          },
          buildDoctorExecutionPlan({ deep: true, probe: true })
        ),
        invokingSurface
      ),
      cliCommand
    );
    if (armProbe) this.armDoctorProbe(home, nonce, targetSurfaces.length === 1 ? targetSurfaces[0] : undefined);
    // Single requested surface narrows the instruction/remediation; otherwise generic.
    const probeSurface = targetSurfaces.length === 1 ? targetSurfaces[0] : undefined;

    // Fail closed: refuse to confirm trust on an unauthenticated default scope
    // (no agent token AND the bare ws_demo default). No silent ws_demo scan.
    if (authSource !== "agent-token" && workspaceId === "ws_demo") {
      return { ...wiring, cliCommand, probe: buildUnboundProbeResult(nonce) };
    }

    // withDoctorHubRoundTrip hydrated kernel+host+receipts exactly once for this
    // probe. The fresh snapshot is now shared by wiring reachability and nonce scan.
    const attestationKey = probeSurface === "hermes" ? readHermesRuntimeAttestationKey(home, ctx) : undefined;
    const found = findProbeReceipt(runtimeStore.snapshot().receipts, nonce, {
      workspaceId,
      projectId,
      surface: probeSurface,
      attestationKey
    });
    const probe = buildProbeResult({ nonce, surface: probeSurface, found, attestationKey });
    return { ...wiring, cliCommand, probe };
  }


  private armDoctorProbe(home: string, nonce: string, surface: OnboardSurface | undefined): void {
    const path = doctorProbeArmPath(home);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify({ nonce, surface, createdAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
  }

  private doctorFixCommandPrefix(cliCommand: HubCommandAvailability): string {
    // A drifted shim still resolves on PATH, but it execs a transient or torn-down checkout —
    // handing back `hub ...` would route doctor's own repair through the very binary that is
    // broken. The replacement has to be a command the shim write guard will actually accept:
    // resolving away from PATH only helps when THIS CLI is in a persistent checkout, which it
    // is not when doctor was reached through the drifted shim. hubShimDoctorFixPrefix decides,
    // and returns undefined when nothing executable can be offered — then the ordinary ladder
    // below applies and the drift remediation carries the repair. Falling THROUGH the ladder
    // rather than hardcoding `hub` matters: a drifted shim that is not on PATH at all would
    // otherwise be handed back as a command-not-found instead of the installed path.
    if (effectiveHubShimTarget(cliCommand.hub).drifted) {
      const prefix = hubShimDoctorFixPrefix({
        drifted: true,
        selfRepoRoot: defaultRepoRoot(),
        selfInvocation: resolveHubDisplayInvocation({
          argv: process.argv,
          execPath: process.execPath,
          env: process.env,
          whichHub: () => null
        }),
        shimPath: cliCommand.hub.resolvedPath ?? cliCommand.hub.path,
        execPath: process.execPath
      });
      if (prefix) return prefix;
    }
    if (cliCommand.hub.resolvable) return "hub";
    if (cliCommand.hub.installed) return displayShellQuote(cliCommand.hub.path);
    // Every branch hands back text for an operator to paste, so the running CLI's own
    // invocation is rendered the same way as the two paths above.
    return resolveHubDisplayInvocation();
  }

  private doctorReportWithExecutableFixes(report: WiringReport, cliCommand: HubCommandAvailability): WiringReport {
    const prefix = this.doctorFixCommandPrefix(cliCommand);
    if (prefix === "hub") return report;
    return {
      ...report,
      surfaces: report.surfaces.map((surface) =>
        surface.fix?.startsWith("hub ")
          ? { ...surface, fix: `${prefix}${surface.fix.slice("hub".length)}` }
          : surface
      )
    };
  }


  private async withDoctorHubRoundTrip(
    wiring: WiringReport,
    ctx: { workspaceId: string; projectId?: string; actorId?: string; machineOutput?: boolean; hermesHome?: string },
    plan: DoctorExecutionPlan = buildDoctorExecutionPlan({ deep: true })
  ): Promise<WiringReport> {
    let hydrationError: string | undefined;
    try {
      await hydrateDoctorStoreForPlan(
        plan,
        { workspaceId: ctx.workspaceId, projectId: ctx.projectId },
        async (scope, options) => hydrateRuntimeStore(scope, {
          ...options,
          ...(ctx.machineOutput ? { quietDegrade: true } : {})
        })
      );
    } catch (error) {
      hydrationError = error instanceof Error ? error.message : String(error);
    }
    const surfaces = [] as SurfaceWiring[];
    for (const surface of wiring.surfaces) {
        const hubCheck = hydrationError
          ? { name: "hub-reachable", ok: false, detail: `hub round-trip failed: ${hydrationError}` }
          : await this.hubDoctorCheck(surface.surface, ctx);
        const checks = [...surface.checks, hubCheck];
        // Advisory checks report state, not wiring: W1-C's `skill-sync`, and the warning-only
        // facets inspectWiring already keeps out of `missing` (`hooks_wired_untrusted`,
        // `runtime-observed`, `skill-projections`). Re-adding them here made a correctly-wired
        // surface read unwired on the --deep path only. Hook trust still reaches the connect
        // state through `surface.hooksUntrusted`; every other failing check still unwires.
        const failedChecks = checks
          .filter((check) => !check.ok && !isAdvisoryWiringCheck(check.name))
          .map((check) => check.name);
        const missing = [...new Set([...surface.missing, ...failedChecks])];
        const incomplete = surface.wired === false || missing.length > 0;
        surfaces.push({
          ...surface,
          checks,
          missing,
          wired: !incomplete,
          restartRequired: surface.restartRequired || incomplete,
          fix: incomplete ? surface.fix ?? `hub connect --surfaces ${surface.surface}` : undefined,
          restartHint: incomplete ? surface.restartHint ?? restartHint(surface.surface) : undefined
        } satisfies SurfaceWiring);
    }
    const report = {
      ...wiring,
      surfaces,
      allWired: surfaces.every((surface) => surface.wired),
      restartRequired: surfaces.some((surface) => surface.restartRequired)
    };
    // runtimeObserved is receipt-derived truth: score it here, after hub receipt hydration,
    // so the probe and regular doctor paths read the same ledger snapshot.
    return applyHermesRuntimeObservation(report, runtimeStore.snapshot().receipts, {
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      actorId: ctx.actorId,
      hermesHome: ctx.hermesHome
    });
  }

  private async hubDoctorCheck(
    surface: OnboardSurface,
    ctx: { workspaceId: string; projectId?: string; actorId?: string; machineOutput?: boolean }
  ): Promise<WiringCheck> {
    try {
      const actorId = ctx.actorId?.trim();
      if (!actorId) {
        return {
          name: "hub-reachable",
          ok: false,
          detail: "no authenticated actor bound to this doctor run"
        };
      }
      // The quiet hydrate above already proved the live round-trip; assembling the
      // bundle from that fresh snapshot avoids getContextAsync's second, non-quiet
      // full refresh (3 surfaces x sessions/skill_attribution_events warns on doctor --json).
      const context = await getRuntimeContextFromSnapshot({
        workspaceId: ctx.workspaceId,
        projectId: ctx.projectId,
        actorId,
        surface: assertSurface(surface),
        task: "Serai doctor hub reachability check",
        framePurpose: "gate"
      });
      return {
        name: "hub-reachable",
        ok: true,
        detail: `workspace ${ctx.workspaceId}${ctx.projectId ? ` project ${ctx.projectId}` : ""}; actor ${actorId}; context ${context.contextSnapshotId}`
      };
    } catch (error) {
      return {
        name: "hub-reachable",
        ok: false,
        detail: error instanceof Error ? `hub round-trip failed: ${error.message}` : "hub round-trip failed"
      };
    }
  }

  private withDoctorLocalFirstStatus(wiring: WiringReport): WiringReport {
    const surfaces = wiring.surfaces.map((surface) => ({
      ...surface,
      checks: [
        ...surface.checks,
        {
          name: "hub-round-trip-skipped",
          ok: true,
          detail: "local-first mode; re-run with --deep to verify hub reachability"
        }
      ]
    }));
    return {
      ...wiring,
      surfaces,
      allWired: surfaces.every((surface) => surface.wired)
    };
  }



  private async persistEvaluation(evaluation: HookEvaluation) {
    persistHookEvaluationOnHostStore({
      store: runtimeStore,
      evaluation,
      workspaceId: evaluation.event.workspaceId,
      projectId: evaluation.event.projectId,
      actorId: evaluation.event.actorId,
      surface: evaluation.event.surface,
      sessionId: evaluation.event.sessionId,
      materializeWarRoom: true,
      onSkillForgeObservation: (observation) => this.persistSkillForgeObservation(observation),
      onSkillReflectionLane: await loadSkillReflectionHandler(evaluation)
    });
  }

  private persistSkillForgeObservation(observation: SkillForgeObservation) {
    persistSkillForgeObservationOnStore(runtimeStore, observation);
  }

  private async persistHarnessDecision(decision: HarnessPreToolDecision) {
    if (decision.evaluation) await this.persistEvaluation(decision.evaluation);
    else {
      if (decision.receipt) runtimeStore.appendReceipt(decision.receipt);
      if (decision.event) runtimeStore.appendHookEvent(decision.event);
    }
  }

  /**
   * Resolve or mint the durable agent identity for this machine. Idempotent by
   * design (see `docs/AUTH_SETUP.md`): a second `hub connect` on the same machine
   * never mints a duplicate identity. The plaintext claim code is printed at most
   * once per call — disk never stores it, only the hashed form kept server-side
   * and a `…` preview in `~/.serai/agent.json`.
   */
  private async ensureAgentEnrollment(ctx: {
    home: string;
    surface: OnboardSurface;
    /**
     * All surfaces wired by this connect. The minted token is persisted to each
     * one's `agent.<surface>.json` so every wired surface resolves the shared
     * identity (the documented "reuse the same identity" model). Defaults to
     * `[surface]`. A LATER, separate `hub connect <other-surface>` correctly
     * mints a *distinct* identity because that surface has no token file yet and
     * the legacy fallback only matches its own surface.
     */
    surfaces?: OnboardSurface[];
    force: boolean;
  }): Promise<{
    status: "enrolled" | "reissued" | "reused";
    agentId: string;
    enrollmentId: string;
    surface: string;
    tokenPreview: string;
    claimCodePreview?: string;
    claimExpiresAt?: string;
    claimUrl?: string;
    backend: string;
    storePath?: string;
    claimCode?: string;
    hubUrl: string;
    machineLabel: string;
    agentConfigPath: string;
    enrollmentStatus?: string;
    claimed?: boolean;
    workspaceId: string;
    agentConfigPersisted: boolean;
  }> {
    const { home, surface, force } = ctx;
    const writeSurfaces = ctx.surfaces && ctx.surfaces.length > 0 ? ctx.surfaces : [surface];
    const hubUrl = defaultHubUrl();
    const backend = runtimeStore.capabilities.backendKind;
    const storePath = backend === "jsonl" || backend === "sqlite" ? process.env.SERAI_STORE_PATH : undefined;
    // Only a hosted backend can own the corresponding browser claim. Local
    // journals retain their enrollment and owner decisions on this machine.
    const hostedEnrollment = isHostedEnrollmentBackend(backend);
    // Dogfood F5: hostname() can be the DHCP LAN IP; resolveMachineLabel falls
    // back to <username>-<platform> so the identity stays recognizable.
    const machineLabel = resolveMachineLabel();
    const filePath = agentConfigPath(home, surface);
    // Persist the resolved config to each wired surface's own token file, so
    // Codex, Claude Code, ... on this machine all resolve the shared identity.
    const persistConfig = (config: AgentConfig) => {
      for (const target of writeSurfaces) writeAgentConfig(home, { ...config, surface: target }, target);
    };
    const missingWriteSurfaces = () => writeSurfaces.filter(
      (target) => !existsSync(agentConfigPath(home, target))
    );

    const existingConfig = readAgentConfig(home, surface);
    const envToken = process.env.SERAI_AGENT_TOKEN?.trim();
    const diskToken = existingConfig?.token;
    // A durable on-disk identity owns reconnect idempotence. An unrelated
    // process env token must not replace or redirect an already-connected home.
    const candidateToken = diskToken || envToken;
    const candidateTokenSource: "disk" | "env" | undefined = diskToken
      ? "disk"
      : envToken
        ? "env"
        : undefined;

    // Resolve an existing token if present so we can decide whether to reuse,
    // reissue, or replace.
    let resolved: Awaited<ReturnType<typeof runtimeStore.resolveAgentEnrollment>> | null = null;
    let resolveError: unknown;
    if (candidateToken) {
      try {
        resolved = await runtimeStore.resolveAgentEnrollment(hashSecret(candidateToken));
      } catch (error) {
        resolveError = error;
        resolved = null;
      }
    }
    if (resolveError) {
      const message = resolveError instanceof Error ? resolveError.message : String(resolveError);
      throw new Error(`Could not resolve the existing Serai agent token; refusing to mint a replacement identity. Retry when the hub is reachable or run hub disconnect --purge if you intentionally want to remove the local identity. ${message}`);
    }

    // Explicit rotation: when the current token definitively resolves, revoke it
    // first and only then mint the replacement identity below. Claimed identities
    // prove token ownership here, so `--force` behaves like a real rotation rather
    // than silently reusing the old agent.
    if (resolved && force && (resolved.status === "claimed" || resolved.status === "pending" || resolved.status === "expired")) {
      await runtimeStore.revokeAgentEnrollment({
        enrollmentId: resolved.enrollmentId,
        token: candidateToken!,
        tokenHash: hashSecret(candidateToken!)
      });
      resolved = null;
    }

    // Already claimed → reuse silently. The token still resolves to the
    // (now owner-owned) workspace; no claim code to print, nothing to write.
    if (resolved && resolved.status === "claimed") {
      const baseConfig = existingConfig ?? {
        token: candidateToken!,
        agentId: resolved.agentId,
        enrollmentId: resolved.enrollmentId,
        surface,
        hubUrl,
        createdAt: new Date().toISOString(),
        machineLabel
      };
      const missingTargets = candidateTokenSource === "disk" ? missingWriteSurfaces() : [];
      const shouldPersist = missingTargets.length > 0;
      for (const target of missingTargets) {
        writeAgentConfig(home, { ...baseConfig, surface: target }, target);
      }
      return {
        backend,
        storePath,
        status: "reused",
        agentId: resolved.agentId,
        enrollmentId: resolved.enrollmentId,
        surface: resolved.surface,
        tokenPreview: previewToken(candidateToken!),
        hubUrl,
        machineLabel,
        agentConfigPath: filePath,
        enrollmentStatus: resolved.status,
        claimed: true,
        workspaceId: resolved.workspaceId,
        agentConfigPersisted: shouldPersist
      };
    }

    // Pending or expired with a known token → reissue a fresh claim code unless
    // --force was passed (in which case we revoke and mint a new identity).
    if (resolved && (resolved.status === "pending" || resolved.status === "expired") && !force) {
      const claimCode = generateClaimCode();
      const claimCodeHashed = hashClaimCode(claimCode);
      const reissue = await runtimeStore.reissueClaimCode({
        tokenHash: hashSecret(candidateToken!),
        claimCodeHash: claimCodeHashed,
        claimCodePreview: previewClaimCode(claimCode)
      });
      const claimUrl = hostedEnrollment ? buildClaimUrl(hubUrl, claimCode) : undefined;
      const next: AgentConfig = {
        token: candidateToken!,
        agentId: reissue.agentId,
        enrollmentId: reissue.enrollmentId,
        surface,
        claimCodePreview: previewClaimCode(claimCode),
        claimExpiresAt: reissue.claimExpiresAt,
        hubUrl,
        createdAt: existingConfig?.createdAt ?? new Date().toISOString(),
        machineLabel
      };
      const shouldPersist = candidateTokenSource === "disk";
      if (shouldPersist) persistConfig(next);
      return {
        backend,
        storePath,
        status: "reissued",
        agentId: reissue.agentId,
        enrollmentId: reissue.enrollmentId,
        surface,
        tokenPreview: previewToken(candidateToken!),
        claimCodePreview: previewClaimCode(claimCode),
        claimExpiresAt: reissue.claimExpiresAt,
        claimUrl,
        claimCode,
        hubUrl,
        machineLabel,
        agentConfigPath: filePath,
        enrollmentStatus: reissue.status,
        workspaceId: resolved.workspaceId,
        agentConfigPersisted: shouldPersist
      };
    }

    // Fresh enrollment (no token, orphaned token, revoked, or --force).
    const token = generateAgentToken();
    const claimCode = generateClaimCode();
    const claimCodeHashed = hashClaimCode(claimCode);
    const result = await runtimeStore.enrollAgent({
      surface,
      label: `agent-${surface}-${machineLabel}`,
      displayName: `Agent (${machineLabel}, ${surface})`,
      runtimeFamily: "coding-agent",
      connectionMode: "cli",
      tokenHash: hashSecret(token),
      tokenPreview: previewToken(token),
      claimCodeHash: claimCodeHashed,
      claimCodePreview: previewClaimCode(claimCode),
      claimTtlMinutes: 1440,
      // Dogfood F4: the identity is shared by every surface this connect wired —
      // record them all so the control plane can stop labeling a multi-surface
      // machine identity as just its primary surface.
      metadata: { machineLabel, surfaces: writeSurfaces }
    });
    const claimUrl = hostedEnrollment ? buildClaimUrl(hubUrl, claimCode) : undefined;
    const next: AgentConfig = {
      token,
      agentId: result.agentId,
      enrollmentId: result.enrollment.id,
      surface,
      claimCodePreview: previewClaimCode(claimCode),
      claimExpiresAt: result.claimExpiresAt,
      hubUrl,
      createdAt: new Date().toISOString(),
      machineLabel
    };
    persistConfig(next);
    return {
      backend,
      storePath,
      status: "enrolled",
      agentId: result.agentId,
      enrollmentId: result.enrollment.id,
      surface,
      tokenPreview: previewToken(token),
      claimCodePreview: previewClaimCode(claimCode),
      claimExpiresAt: result.claimExpiresAt,
      claimUrl,
      claimCode,
      hubUrl,
      machineLabel,
      agentConfigPath: filePath,
      enrollmentStatus: result.enrollment.status,
      workspaceId: result.provisionalWorkspaceId,
      agentConfigPersisted: true
    };
  }

  /**
   * Tear down the local Serai wiring for one or more surfaces. The default
   * (no `--purge`) removes the repo-local binding and strips the memory-file
   * sentinel blocks so a future agent session stops loading the router skill on
   * autopilot. The token, caches, and skill files stay on disk so a re-`connect`
   * is cheap. `--purge` also revokes the durable enrollment, removes
   * `~/.serai/agent.json`, and (for Claude Code) drops the `serai` MCP server
   * entry from `.claude.json`.
   *
   * Always emits a `hub_disconnect` receipt for the audit trail.
   */
  private async runHubDisconnect(opts: {
    home: string;
    repoRoot: string;
    global: boolean;
    surfacesArg?: string;
    workspaceId: string;
    projectId?: string;
    actorId: string;
    purge: boolean;
  } & FlowlyPathOptions) {
    const { home, repoRoot, global, surfacesArg, workspaceId, projectId, actorId, purge } = opts;
    const detected = detectOnboardSurfaces(home, opts);
    const surfaces = parseConnectSurfaces(surfacesArg, detected);

    const authoritativeConfigPath = global ? undefined : findProjectConfigPath(repoRoot);
    const normalizedRepoRoot = global
      ? resolve(repoRoot)
      : authoritativeConfigPath
        ? dirname(dirname(authoritativeConfigPath))
        : findGitRoot(repoRoot) ?? resolve(repoRoot);
    const bindingPath = global
      ? join(home, ".serai", "config.json")
      : authoritativeConfigPath ?? join(normalizedRepoRoot, ".serai", "config.json");
    // A plain disconnect remembers the binding it removes so a reconnect finds the project again.
    const repoBindingRemoved = retireRepoBinding({ home, bindingPath, global, purge });

    const memoryBlocks = removeConnectMemoryBlocks(home, normalizedRepoRoot, surfaces, {
      hermesHome: opts.hermesHome,
      ...(global ? { includeProjectTargets: false } : {})
    });

    const purgedFiles: { surface: string; path: string; action: string; reason: string }[] = [];
    let agentConfigRemoved = false;
    let revoked: PurgeRevokeOutcome | undefined;
    let revokedEnrollments: PurgeRevokeOutcome[] = [];
    let keptIdentityFiles: string[] = [];
    let problem: PurgeIdentityProblem | undefined;

    if (purge) {
      // Every cached identity for the surfaces being disconnected: the per-surface files
      // (`agent.<surface>.json`) plus the legacy `agent.json`. A file is removed only once the
      // enrollment behind its token is revoked; see purgeAgentIdentities. Loaded here so the
      // purge-only module stays out of the boot import graph.
      const { purgeAgentIdentities } = await import("./disconnect-purge.js");
      const identities = await purgeAgentIdentities({
        home,
        cached: listAgentConfigs(home).filter(
          (entry) => !entry.surface || surfaces.includes(entry.surface as OnboardSurface)
        ),
        envToken: process.env.SERAI_AGENT_TOKEN,
        resolveEnrollment: (tokenHash) => runtimeStore.resolveAgentEnrollment(tokenHash),
        revokeEnrollment: (input) => runtimeStore.revokeAgentEnrollment(input)
      });
      ({ revoked, revokedEnrollments, agentConfigRemoved, keptIdentityFiles, problem } = identities);
      if (surfaces.includes("claude-code")) {
        purgedFiles.push(removeClaudeMcpServer(home));
      }
      if (surfaces.includes("flowly")) {
        purgedFiles.push(removeFlowlyMcpServer(home, opts));
      }
      purgedFiles.push(...purgeSeraiGlobalHookRegistrations(home, { hermesHome: opts.hermesHome }));
    }

    const receipt = runtimeStore.appendReceipt(createReceipt({
      workspaceId,
      projectId,
      actorId,
      toolName: "hub_disconnect",
      riskLevel: purge ? "destructive" : "write",
      status: "executed",
      input: {
        surfaces,
        purge,
        global,
        agentConfigRemoved,
        repoBindingRemoved,
        memoryBlocksRemoved: memoryBlocks.filter((block) => block.action === "removed").length,
        revokedEnrollment: revokedEnrollments.some((item) => item.status === "revoked")
      }
    }));

    return {
      surfaces,
      purge,
      global,
      memoryBlocks,
      purgedFiles,
      agentConfigRemoved,
      repoBindingRemoved,
      revokedEnrollment: revoked,
      revokedEnrollments,
      ...(purge ? { keptIdentityFiles } : {}),
      ...(problem ? { problem } : {}),
      receipt
    };
  }

  /**
   * Bind this repo to a Serai project (Decision 8). Auto-resolves from
   * `git remote get-url origin` against existing workspace projects; if no
   * match exists we create a fresh `proj_<slug>` in the runtime store. The
   * interactive picker is intentionally
   * minimal in v0 — when multiple projects share a slug we fall back to
   * `--project <id>` rather than block on TTY input.
   */
  private async runHubInit(opts: HubInitOptions): Promise<HubInitResult> {
    const { cwd, homeDir, workspaceId, actorId, force, global, projectOverride, projectName } = opts;
    const gitRoot = global ? undefined : findGitRoot(cwd);
    if (!global && !gitRoot) {
      throw new Error("`hub init` requires a git repository for project scope. Use `hub init --global` only for explicit machine management state.");
    }
    const bindingRoot = global ? resolve(cwd) : gitRoot!;
    const configPath = global ? join(homeDir, ".serai", "config.json") : join(bindingRoot, ".serai", "config.json");
    const scope: "project" | "global" = global ? "global" : "project";
    const notes: string[] = [];

    const existing = readHubInitConfig(configPath);
    if (existing && !force) {
      const project = runtimeStore.snapshot().projects.find((item) => item.id === existing.project);
      const display = project ? `${project.name} (${project.id})` : existing.project;
      throw new Error(`Project already bound to ${display}. Re-run with --force to rebind.`);
    }

    const gitRemoteUrl = global ? undefined : discoverGitRemoteOrigin(bindingRoot);
    const slugFromRemote = gitRemoteUrl ? gitRemoteToSlug(gitRemoteUrl) : undefined;

    const workspaceProjects = runtimeStore.snapshot().projects.filter((item) => item.workspaceId === workspaceId);
    const namedCandidates = projectOverride
      ? workspaceProjects.filter((item) => item.id === projectOverride)
      : slugFromRemote
        ? workspaceProjects.filter((item) => item.slug === slugFromRemote)
        : [];
    // A repository with no `origin` has nothing in the store that names it: fall back to the
    // project `hub disconnect` recorded for this very repository, if that record still holds.
    // One with an origin whose slug matches no project gets a project of its own, as before.
    const recordedCandidates = namedCandidates.length > 0 || projectOverride || global || existing || slugFromRemote
      ? []
      : recordedBindingCandidates({ home: homeDir, repoRoot: bindingRoot, workspaceId, workspaceProjects, originSlug: slugFromRemote });
    const candidates = namedCandidates.length > 0 ? namedCandidates : recordedCandidates;
    if (recordedCandidates.length > 0) {
      notes.push(`Reused project ${recordedCandidates[0]!.id}, which this repository was disconnected from.`);
    }
    if (projectOverride && candidates.length === 0) {
      throw new Error(`Project ${projectOverride} does not belong to workspace ${workspaceId}.`);
    }

    let project = candidates[0];
    let createProject: { append: () => void; flush: () => Promise<void> } | undefined;
    if (candidates.length > 1) {
      throw new Error(
        `Multiple projects match git remote ${gitRemoteUrl ?? "(unknown)"} in workspace ${workspaceId}: ` +
          `${candidates.map((item) => item.id).join(", ")}. Re-run with --project <id> to disambiguate.`
      );
    }

    if (!project) {
      const desiredSlug = slugFromRemote ?? gitRemoteToSlug(basename(bindingRoot));
      // A hosted store (Supabase, or a mirror that writes through to it) needs a real UUID so
      // the binding file and the store agree on the project id; see planNewInitProject.
      const planned = planNewInitProject({
        workspaceId,
        desiredSlug,
        workspaceProjects,
        hostedStore: isHostedEnrollmentBackend(runtimeStore.capabilities.backendKind),
        newUuid: randomUUID
      });
      const workspaceOwner = runtimeStore.snapshot().workspaces.find((item) => item.id === workspaceId)?.ownerId ?? actorId;
      const created = {
        id: planned.id,
        workspaceId,
        ownerId: workspaceOwner,
        slug: planned.slug,
        name: projectName ?? basename(bindingRoot) ?? desiredSlug,
        createdAt: new Date().toISOString()
      };
      project = created;
      createProject = { append: () => { runtimeStore.appendProject(created); }, flush: flushRuntimeStore };
      notes.push(`Created new project ${created.id} ("${created.name}") in workspace ${workspaceId}.`);
    }

    // The binding is written only after the project write is durable; see bindInitProject.
    await bindInitProject({
      configPath,
      config: { workspace: workspaceId, project: project.id, schemaVersion: 1 },
      create: createProject
    });
    // The binding file is the authority again; a record from an earlier disconnect is spent.
    if (!global) forgetDisconnectedBinding(homeDir, bindingRoot);

    return {
      mode: existing ? "rebound" : (candidates.length === 0 ? "created" : "bound"),
      configPath,
      scope,
      project: { id: project.id, name: project.name, slug: project.slug },
      gitRemote: gitRemoteUrl,
      candidates: candidates.map((item) => ({ id: item.id, name: item.name, slug: item.slug })),
      notes
    };
  }

  /**
   * Resolve and verify the caller's identity. Two token shapes are accepted:
   *
   *  1. **Hub token** (short-lived JWT, `--hubToken` / `$SERAI_HUB_TOKEN`).
   *     Verified against the configured secret and bound to {workspace, actor}.
   *  2. **Agent token** (durable `sat_…`, `$SERAI_AGENT_TOKEN` or
   *     `~/.serai/agent.json`). Resolved via the runtime store's
   *     `resolveAgentEnrollment` so harness hooks (hook-start, hook-pretool,
   *     ...) work without env shimming when the agent is already enrolled.
   *
   * The function returns whatever auth context the resolution produced (the
   * verified JWT claims, or an enrollment-shaped claim with `sub`), or
   * `undefined` when no token is available and auth is not required.
   */
  private async authenticateRequest(command: string, flags: Record<string, unknown>, workspaceId: string, projectId: string | undefined, actorId: string | undefined, homeDir: string) {
    if (command === "hub-token") return undefined;

    // 1) Hub JWT path (explicit --hubToken / SERAI_HUB_TOKEN).
    const hubToken = flags.hubToken ? String(flags.hubToken) : process.env.SERAI_HUB_TOKEN;
    const secret = getHubTokenSecret();
    const required = hubTokenAuthIsRequired();

    if (hubToken) {
      if (!secret) {
        throw new Error("Cannot verify hub token because SERAI_HUB_TOKEN_SECRET or SUPABASE_JWT_SECRET is not configured.");
      }
      const claims = verifyHubToken(hubToken, secret);
      // Project authority is resolved and repository conflicts are rejected before
      // credential selection, so every credential path authenticates the same scope.
      const effectiveProjectId = flags.global ? undefined : projectId;
      if (claims.project_id && effectiveProjectId && effectiveProjectId !== claims.project_id) {
        throw new Error(`Hub token project mismatch: token is bound to ${claims.project_id}, but repository/CLI scope resolves ${effectiveProjectId}.`);
      }
      if (claims.project_id && flags.global === true) {
        throw new Error(`--global conflicts with hub token project ${claims.project_id}. Use a workspace-scoped hub token for global commands.`);
      }
      const boundProjectId = flags.global ? undefined : effectiveProjectId ?? claims.project_id;
      assertHubTokenBinding(claims, { workspaceId, projectId: boundProjectId, actorId });
      await assertActiveHubTokenEnrollment(runtimeStore, claims, boundProjectId);
      const actor = runtimeStore.snapshot().actors.find((item) => item.workspaceId === workspaceId && item.id === actorId);
      if (actor && actor.ownerId !== claims.sub) {
        throw new Error(`Hub token user does not own actor ${actorId}.`);
      }
      return claims;
    }

    // 2) Agent token path — env first, then the per-surface token file
    //    (`agent.<surface>.json`). Resolving by the calling surface is what keeps
    //    Codex and Claude Code on the same machine from colliding on one identity.
    //    The EXPLICIT `--surface` (always passed by harness hooks) strictly selects
    //    a surface. Without the flag, an env-detected harness surface (CLAUDECODE=1
    //    → claude-code) is PREFERRED but falls back to machine-level so generic
    //    commands like `doctor`/`status` still work on a box connected under a
    //    different surface. The flag's "codex" default never selects a surface.
    //    We never THROW on a bad token: a stale file must not brick read-only
    //    commands.
    const explicitSurface = surfaceFlagWasProvided() && typeof flags.surface === "string" ? flags.surface : undefined;
    const detectedSurface = explicitSurface ?? detectInvokingSurface();
    const persistedAgentToken = explicitSurface
      ? resolvePersistedAgentToken(homeDir, explicitSurface)
      : detectedSurface
        ? resolvePersistedAgentToken(homeDir, detectedSurface) ?? resolvePersistedAgentToken(homeDir)
        : resolvePersistedAgentToken(homeDir);
    const agentToken = command === "connect"
      ? persistedAgentToken ?? process.env.SERAI_AGENT_TOKEN?.trim()
      : explicitSurface
        ? resolveAgentToken(homeDir, explicitSurface)
        : detectedSurface
          ? resolveAgentToken(homeDir, detectedSurface) ?? resolveAgentToken(homeDir)
          : resolveAgentToken(homeDir);
    if (agentToken) {
      try {
        const resolved = await runtimeStore.resolveAgentEnrollment(hashSecret(agentToken));
        if (resolved) {
          const fallbackWarning = agentEnrollmentFallbackWarning(detectedSurface, explicitSurface, resolved);
          if (fallbackWarning) process.stderr.write(fallbackWarning);
          return {
            sub: resolved.ownerId,
            workspaceId: resolved.workspaceId,
            projectId: resolved.projectId,
            surface: resolved.surface,
            actorId: resolved.agentId,
            source: "agent-token" as const,
            enrollmentStatus: resolved.status
          };
        }
      } catch (error) {
        // A PRESENT token whose enrollment lookup died on a transient store error must not
        // be misreported as a missing credential: under the 2026-07-10 fleet-load burst the
        // fall-through below answered "Hub token is required" while ~/.serai/agent.json was
        // intact, sending agents down a rotate-credentials rabbit hole. Fail truthfully and
        // retryably; only genuinely unresolvable lookups (bad/unknown token, non-transient
        // store errors) keep the best-effort fall-through.
        if ((await import("./handlers/delegation.js")).isDelegationTransientRetryError(error)) {
          throw new Error(
            `agent token enrollment resolve failed on a transient store error: ${error instanceof Error ? error.message : String(error)}. ` +
            "The agent token IS present — retry shortly; do not rotate credentials."
          );
        }
        // Best-effort. Fall through to the "required" check below.
      }
    }

    if (required) {
      // A present surface agent token is a valid credential; on the local-first mirror backend
      // its enrollment may not have synced/resolved locally yet. Local-only verbs (session
      // bootstrap + the hook/skill-forge/scratchpad closeout family) then proceed in degraded
      // identity mode instead of demanding a SECOND credential (a hub JWT) for a local op. This
      // is what stopped the MANDATORY hook-stop closeout from dead-ending (dogfood F6).
      if (isLocalSurfaceTokenCommand(command) && runtimeStore.capabilities.backendKind === "mirror" && agentToken) {
        return undefined;
      }
      // G128: an explicit demo runtime selects in-memory fixtures with no durable enrollment
      // scope to protect, so a machine-level token on disk must not block the fixture smoke.
      // The exemption lives HERE, on the rejections it was reported against, and NOT in
      // hubTokenAuthIsRequired(): that predicate also decides whether the MCP server enforces
      // token auth and strips server scope keys from published schemas, so widening it would
      // let a store-selection env var switch off authentication for a running hub.
      if (process.env.SERAI_RUNTIME_MODE === "demo") {
        return undefined;
      }
      // A present token that resolved to nothing against a non-Supabase live store is an
      // ENVIRONMENT problem, not a credential problem: enrollment rows live only in the real
      // backend, so a process whose SUPABASE_* env never loaded (detached fleet worktrees
      // whose shim doesn't source the repo .env — three lanes hit this 2026-07-11) resolves
      // every valid durable token to null. Say that, instead of sending the agent to mint
      // or rotate credentials it already has.
      if (agentToken && runtimeStore.capabilities.backendKind !== "supabase") {
        throw new Error(
          "A durable agent token is present, but this process has no hub backend credentials " +
          `(runtime backend: ${runtimeStore.capabilities.backendKind}; SUPABASE_* env not loaded — common in a detached worktree whose .env was never sourced). ` +
          "This is not a missing or invalid token: load the repo .env (e.g. --env-file-if-exists=<repo>/.env) or export SERAI_HUB_TOKEN, then retry."
        );
      }
      if (agentToken) {
        throw new Error(unresolvedAgentTokenMessage({
          agentToken,
          homeDir,
          detectedSurface,
          command,
          persistedAgentToken
        }));
      }
      throw new Error("Hub token is required. Pass --hubToken or set SERAI_HUB_TOKEN.");
    }
    return undefined;
  }

  private async resolveAuthenticatedScope(
    command: string,
    flags: Record<string, unknown>,
    // Harness hooks scope the agent-token hydrate to the event's facet diet and
    // degrade (hydrated: false) instead of throwing when the hub is unreachable,
    // so an outage lands on the designed hub-unreachable decision path rather
    // than the internal-error fallback. Human commands omit this and keep the
    // full hydrate + hard failure.
    hydration?: { sections?: HubStoreHydrationFacetName[]; bestEffort?: boolean; degradeOnError?: boolean; requiredSections?: HubStoreHydrationFacetName[]; hydrationBudgetMs?: number; quietDegrade?: boolean; skipSessionWindow?: boolean; contextReadRequirements?: ContextReadRequirements; forceFresh?: boolean }
  ): Promise<{ workspaceId: string; projectId?: string; actorId?: string; auth?: { sub?: string; surface?: AgentSurface }; hydrated?: boolean; repoUnbound?: RepoUnboundScope; identityUnbound?: { code: "identity_unbound"; surface: AgentSurface; reason: "no-actor" | "ambiguous"; candidates: string[]; hint: string } }> {
    this.preDispatchBindingValidated = false;
    this.governedCliToolExitStatus = undefined;
    this.governedCliFailure = undefined;
    let workspaceId = String(flags.workspace);
    let projectId = flags.global ? undefined : flags.project ? String(flags.project) : undefined;
    // No hardcoded actor default (P0.R1): omitting --actor leaves the identity
    // unresolved so it can be derived from --surface below, rather than silently
    // attributing the session to agent_codex.
    let actorId = flags.actor ? String(flags.actor) : undefined;
    // An explicitly-passed but blank scope flag is a missing ARGUMENT. Reject it here, before
    // the repo-binding comparison below, so `--workspace ""` stops being misreported as
    // `stale_binding` (whose only advice, `hub connect`, cannot fix an empty flag).
    if (workspaceFlagWasProvided() && !String(flags.workspace ?? "").trim()) {
      throw new CliProblemError(missingArgumentValueProblem("workspace"));
    }
    if (projectFlagWasProvided() && !String(flags.project ?? "").trim()) {
      throw new CliProblemError(missingArgumentValueProblem("project"));
    }
    const authHome = flags.homeDir ? String(flags.homeDir) : homedir();
    const cwd = flags.projectRoot ? String(flags.projectRoot) : process.cwd();
    const ambientBinding = resolveRepoBinding(cwd, authHome);
    const onboardingCommand = commandExemptFromRepoUnbound(command) || command === "join";
    const inactiveBinding = onboardingCommand
      ? undefined
      : ambientBinding.state === "bypassed"
        ? ambientBinding
        : repoBindingIsUnbound(flags, cwd, authHome);
    const inactiveManagementBinding =
      (command === "doctor" || command === "update") && ambientBinding.state !== "bound"
        ? ambientBinding
        : undefined;
    const blockedBinding = inactiveManagementBinding ?? inactiveBinding;
    if (blockedBinding) {
      return {
        workspaceId,
        projectId,
        actorId,
        hydrated: false,
        repoUnbound: {
          code: "repo_unbound",
          reason: blockedBinding.reason,
          root: blockedBinding.root,
          tokenPresent: blockedBinding.tokenPresent,
          insideGitRepo: blockedBinding.insideGitRepo,
          hint: repoUnboundCopy(blockedBinding.reason).hint
        }
      };
    }
    const discoveredRepoBinding = flags.global === true ? undefined : projectBindingFromCwd(cwd);
    const repoBinding = discoveredRepoBinding && !shouldIgnoreBindingInDemoMode(discoveredRepoBinding)
      ? discoveredRepoBinding
      : undefined;
    const rebindsRepository = command === "connect" || command === "init" || command === "join";
    const authoritativeRepoBinding = rebindsRepository ? undefined : repoBinding;
    if (authoritativeRepoBinding) {
      if (
        workspaceFlagWasProvided() &&
        authoritativeRepoBinding.workspace &&
        workspaceId !== authoritativeRepoBinding.workspace
      ) {
        throw new CliProblemError(staleBindingProblem({
          source: "repo-binding",
          field: "workspace",
          observed: workspaceId,
          expected: authoritativeRepoBinding.workspace
        }));
      }
      if (projectFlagWasProvided() && projectId !== authoritativeRepoBinding.project) {
        throw new CliProblemError(staleBindingProblem({
          source: "repo-binding",
          field: "project",
          observed: projectId,
          expected: authoritativeRepoBinding.project
        }));
      }
      workspaceId = authoritativeRepoBinding.workspace ?? workspaceId;
      projectId = authoritativeRepoBinding.project;
    }
    const validatedProjectId = flags.global
      ? undefined
      : authoritativeRepoBinding?.project ?? (projectFlagWasProvided() ? projectId : undefined);
    let hydrated = false;
    // Local diagnostics remain usable during an identity outage. The classifier is intentionally
    // strict: deep/probe doctor modes and fleet checks that can reach a host still authenticate.
    const localReadOnlyDiagnostic = isLocalReadOnlyDiagnosticCommand(command, flags);
    const skipsScopedAuthentication = localReadOnlyDiagnostic || LOCAL_UNSCOPED_COMMANDS.has(command) || command === "join";
    const auth = skipsScopedAuthentication
      ? undefined
      : await this.authenticateRequest(command, flags, workspaceId, validatedProjectId, actorId, authHome);
    if (auth && typeof auth === "object" && "source" in auth && auth.source === "agent-token") {
      if (workspaceFlagWasProvided() && workspaceId !== auth.workspaceId) {
        throw new Error(`--workspace ${workspaceId} conflicts with resolved agent token workspace ${auth.workspaceId}.`);
      }
      if (authoritativeRepoBinding?.workspace && authoritativeRepoBinding.workspace !== auth.workspaceId) {
        throw new CliProblemError(staleBindingProblem({
          source: "token-claim",
          field: "workspace",
          observed: authoritativeRepoBinding.workspace,
          expected: auth.workspaceId
        }));
      }
      if (actorFlagWasProvided() && actorId !== auth.actorId) {
        process.stderr.write(
          `${safeCliOutputText(`[serai] --actor ${actorId} does not match the resolved agent token actor ${auth.actorId}; using the token-resolved actor ${auth.actorId}. Drop --actor (or re-run "hub connect") to silence this.`)}\n`
        );
      }
      workspaceId = auth.workspaceId;
      projectId = flags.global ? undefined : authoritativeRepoBinding?.project ?? validatedProjectId;
      actorId = auth.actorId;

      if (authoritativeRepoBinding && runtimeStore.scopeExists) {
        let bindingAlive: boolean;
        try {
          bindingAlive = await runtimeStore.scopeExists({ workspaceId, projectId: authoritativeRepoBinding.project });
        } catch (error) {
          throw new CliProblemError(bindingProblemFromCause(error), { cause: error });
        }
        if (!bindingAlive) {
          const mismatch = {
            source: "scope-lookup",
            field: authoritativeRepoBinding.project ? "project" : "workspace",
            observed: authoritativeRepoBinding.project ?? workspaceId
          } as const;
          // #330: with no store configured every lookup fails; name the unset store, as the hook does.
          throw new CliProblemError(hasNoConfiguredStore(runtimeStore)
            ? unsetStoreBindingProblem(mismatch, {
                noSurfaceSelectedStore: plainVerbStoreSelectionMissedSurface()
              })
            : staleBindingProblem(mismatch));
        }
        this.preDispatchBindingValidated = true;
      }

    } else if (auth && typeof auth === "object" && "workspace_id" in auth) {
      const projectClaim = "project_id" in auth && typeof auth.project_id === "string" ? auth.project_id : undefined;
      const actorClaim = "actor_id" in auth && typeof auth.actor_id === "string" && auth.actor_id ? auth.actor_id : undefined;
      if (!flags.global) projectId = validatedProjectId ?? projectClaim ?? projectId;
      if (!actorId && actorClaim) actorId = actorClaim;
    }

    // Doctor owns its one explicit hydrate inside withDoctorHubRoundTrip. The default
    // path is fully local; --deep authenticates above, then hydrates kernel+host once.
    const requiresActiveRole = !onboardingCommand && command !== "doctor" && command !== "fleet:doctor";
    let kernelHydrated = false;
    if (requiresActiveRole) {
      try {
        await hydrateRuntimeStore(
          { workspaceId, projectId },
          activeRoleKernelHydrationOptions(hydration)
        );
        hydrated = true;
        kernelHydrated = true;
      } catch (error) {
        if (authoritativeRepoBinding) {
          throw new CliProblemError(bindingProblemFromCause(error), { cause: error });
        }
        throw error;
      }
    }
    if (requiresActiveRole) {
      const availableWorkspaces = runtimeStore.snapshot().workspaces.map((item) => item.id);
      if (!availableWorkspaces.includes(workspaceId)) {
        // #330, cold enrollment cache: the same unset store stops the run here, before the scope lookup.
        if (authoritativeRepoBinding?.workspace === workspaceId && hasNoConfiguredStore(runtimeStore)) {
          throw new CliProblemError(unsetStoreWorkspaceProblem(workspaceId, availableWorkspaces, {
            noSurfaceSelectedStore: plainVerbStoreSelectionMissedSurface()
          }));
        }
        throw new UnknownWorkspaceError(workspaceId, availableWorkspaces);
      }
    }

    if (isSessionBootstrapCommand(command) && runtimeStore.capabilities.backendKind === "mirror" && actorFlagWasProvided() && flags.surface) {
      const resolution = resolveActorForSurface(runtimeStore.snapshot(), {
        workspaceId,
        projectId,
        surface: assertSurface(String(flags.surface))
      });
      if ("actorId" in resolution && actorId && resolution.actorId !== actorId) {
        process.stderr.write(
          `${safeCliOutputText(`[serai] --actor ${actorId} does not match the warm mirror actor for surface ${String(flags.surface)}; using ${resolution.actorId}. Drop --actor (or re-run "hub connect") to silence this.`)}\n`
        );
        actorId = resolution.actorId;
      }
    }

    // Surface-driven single-match (P0.R1): when --actor was omitted and no token
    // bound an identity, resolve the actor from --surface. Exactly one actor for
    // the surface → bind it; zero or many → leave unbound (the hub never
    // mis-attributes or *chooses* an identity beyond a deterministic 1:1 match).
    // buildContextBundle applies the same rule for read paths.
    let identityUnbound: { code: "identity_unbound"; surface: AgentSurface; reason: "no-actor" | "ambiguous"; candidates: string[]; hint: string } | undefined;
    if (!actorFlagWasProvided() && !actorId && flags.surface) {
      const resolution = resolveActorForSurface(runtimeStore.snapshot(), {
        workspaceId,
        projectId,
        surface: assertSurface(String(flags.surface))
      });
      if ("actorId" in resolution) {
        actorId = resolution.actorId;
      } else {
        identityUnbound = {
          code: "identity_unbound",
          surface: resolution.surface,
          reason: resolution.reason,
          candidates: resolution.candidates,
          hint:
            resolution.reason === "ambiguous"
              ? `Multiple actors match surface ${resolution.surface}; pass --actor to disambiguate.`
              : `No actor is registered for surface ${resolution.surface} in ${workspaceId}; pass --actor or run hub connect.`
        };
      }
    }
    const scopedActor = actorId
      ? runtimeStore.snapshot().actors.find((item) => item.workspaceId === workspaceId && item.id === actorId)
      : undefined;
    if (requiresActiveRole) {
      if (!actorId || !scopedActor) {
        throw new Error(
          `Scoped command ${command} requires a registered actor in workspace ${workspaceId}. ` +
          "Pass --actor or run `hub connect` to repair identity."
        );
      }
      if (auth && typeof auth === "object" && "workspace_id" in auth) {
        const claimActorId = "actor_id" in auth && typeof auth.actor_id === "string" && auth.actor_id ? auth.actor_id : undefined;
        if (claimActorId && claimActorId !== actorId) {
          throw new Error(`Hub token actor mismatch: expected ${actorId}.`);
        }
        if (typeof auth.sub !== "string" || scopedActor.ownerId !== auth.sub) {
          throw new Error(`Hub token user does not own resolved actor ${actorId}.`);
        }
      }
      const actorAccess = resolveActorAccess(runtimeStore.snapshot(), workspaceId, actorId);
      if (!actorAccess.role) {
        throw new Error(
          `Actor ${actorId} has no active workspace role in ${workspaceId}. ` +
          "Reconnect or ask a workspace owner to reactivate the actor's member seat."
        );
      }
      if (auth && typeof auth === "object" && "workspace_id" in auth && auth.actor_id) {
        assertCurrentHubTokenActor(auth, { workspaceId, projectId, actorId }, actorAccess, "repo-binding");
      }
    }

    const agentTokenAuthenticated =
      auth && typeof auth === "object" && "source" in auth && auth.source === "agent-token";
    if ((requiresActiveRole || agentTokenAuthenticated) && command !== "doctor") {
      // Context authority is checked as one complete declaration after the kernel-only auth
      // gate. Keep its freshness/validation fields and full selected set intact: claiming
      // `hydrated` after forwarding only sections bypasses the runtime compiler guard.
      const contextHydration = hydration?.contextReadRequirements ? hydration : undefined;
      const requestedSections = !contextHydration && kernelHydrated && hydration?.sections
        ? hydration.sections.filter((section) => section !== "kernel")
        : hydration?.sections;
      const requiredSections = !contextHydration && kernelHydrated && hydration?.requiredSections
        ? hydration.requiredSections.filter((section) => section !== "kernel")
        : hydration?.requiredSections;
      const requestedHydrationNeeded = hydration?.sections === undefined || Boolean(requestedSections?.length);
      if (requestedHydrationNeeded) {
        if (hydration?.bestEffort) {
          try {
            await hydrateRuntimeStore(
              { workspaceId, projectId },
              contextHydration ?? {
                sections: requestedSections,
                ...(hydration.hydrationBudgetMs ? { hydrationBudgetMs: hydration.hydrationBudgetMs } : {}),
                ...(hydration.quietDegrade ? { quietDegrade: true } : {})
              }
            );
            hydrated = true;
          } catch {
            hydrated = false;
          }
        } else {
          try {
            await hydrateRuntimeStore(
              { workspaceId, projectId },
              contextHydration ?? {
                sections: requestedSections,
                degradeOnError: hydration?.degradeOnError,
                requiredSections,
                ...(hydration?.hydrationBudgetMs ? { hydrationBudgetMs: hydration.hydrationBudgetMs } : {}),
                ...(hydration?.quietDegrade ? { quietDegrade: true } : {})
              }
            );
            hydrated = true;
          } catch (error) {
            if (authoritativeRepoBinding) {
              throw new CliProblemError(bindingProblemFromCause(error), { cause: error });
            }
            throw error;
          }
        }
      }
    }

    if (requiresActiveRole && hydrated && auth && typeof auth === "object" && "workspace_id" in auth && auth.actor_id) {
      assertCurrentHubTokenActor(auth, { workspaceId, projectId, actorId }, resolveActorAccess(runtimeStore.snapshot(), workspaceId, actorId), "repo-binding");
    }
    return { workspaceId, projectId, actorId, auth: auth as { sub?: string; surface?: AgentSurface } | undefined, hydrated, identityUnbound };
  }

  private async dispatch(command: string, flags: Record<string, unknown>): Promise<unknown> {
    const machineOutput = isMachineOutputRequested(flags);
    if (command === "start" || command === "session-start") {
      const projectRoot = flags.projectRoot ? String(flags.projectRoot) : process.cwd();
      const bypass = resolveCodebaseBypass(projectRoot);
      if (bypass.active) {
        return {
          bypass,
          governed: false,
          message: `Serai is bypassed for ${projectRoot}; no project context, policy, approvals, or receipts were loaded.`
        };
      }
    }
    // Read/write footgun guard (dogfood 2026-06-25): reject a "looks-like-a-getter-but-writes"
    // misuse BEFORE any hydration or ledger write, pointing at the real reader/decider — so an
    // agent inspecting state never accidentally records a version/receipt/goal or a stray approval.
    const readerRedirect = WRITE_VERB_READER_REDIRECT[command];
    if (readerRedirect) {
      const stray = strayPositionalId(this.argv);
      if (stray) {
        throw new Error(`\`hub ${command} ${stray}\` does not read ${stray}: ${readerRedirect}`);
      }
    }
    if (command === "approval" && flags.decision !== undefined) {
      throw new Error(
        `\`hub approval\` REQUESTS a new approval and ignores --decision (this would create a NEW pending row). ` +
        `To approve/deny an existing approval use: \`hub approval:decide --approval <id> --decision ${String(flags.decision)}\`.`
      );
    }
    const hydrationCommand = mutationCommandFor(command, this.argv);
    const hydrationOptions = cliDispatchHydrationOptionsForLabel(hydrationCommand, {
      eventName: hydrationEventNameForCliCommand(hydrationCommand, flags),
      lifecycle: typeof flags.lifecycle === "string" ? flags.lifecycle : undefined,
      machineOutput,
      verbose: flags.verbose === true,
      include: flags.include,
      resourceKind: flags.resourceKind,
      contextSnapshotId: flags.contextSnapshotId,
      noSkillReason: flags.noSkillReason,
      skillCloseoutUnavailable: flags.skillCloseoutUnavailable,
      // A taskId makes this a keyed point read rather than a workspace window scan.
      taskScoped: typeof flags.taskId === "string" && flags.taskId.trim() !== ""
    });
    this.dispatchHydrationSections = hydrationOptions.sections;
    const scope = await this.resolveAuthenticatedScope(
      command,
      flags,
      // Per-command facet diet + a transient-degrade contract: identity/policy facets are
      // required, enrichment facets degrade to last-known-good instead of hard-failing the
      // command (notably session-start). Mirrors MCP hub_invoke_tool (dogfood A1 follow-up).
      // ForLabel applies a bounded fallback diet so a subcommand label with no core diet entry
      // never falls through to full-workspace hydration (F-CLI-DISPATCH-MISSING-HYDRATION-DIETS-001).
      hydrationOptions
    );
    if (scope.repoUnbound?.reason === "bypass-marker" && command === "status") {
      const home = flags.homeDir ? String(flags.homeDir) : homedir();
      const root = scope.repoUnbound.root;
      const requestedSurface = String(flags.surface ?? detectInvokingSurface() ?? "codex");
      const localIdentity = readAgentConfig(home, requestedSurface);
      const payload = {
        // Same marker `session-start` returns under a bypass: exit status stays 0 for a diagnostic,
        // so the payload itself has to say that nothing here is governed.
        governed: false,
        repository: { root, binding: "bypassed" },
        bypass: resolveCodebaseBypass(flags.projectRoot ? String(flags.projectRoot) : process.cwd(), process.env, home),
        identity: localIdentity
          ? {
              // Field set of `hub doctor`'s identity report, picked by name: the enrollment file also
              // holds the token, enrollment id, hub URL and machine label, and none belong here.
              configured: true,
              agentId: localIdentity.agentId,
              surface: localIdentity.surface ?? requestedSurface,
              createdAt: localIdentity.createdAt
            }
          : { configured: false, surface: requestedSurface }
      };
      if (flags.json) {
        this.log(serializeJsonPayload(payload));
      } else {
        const source = payload.bypass.source === "marker"
          ? payload.bypass.markerPath
          : payload.bypass.source === "env"
            ? "SERAI_BYPASS=1"
            : "unknown";
        this.log([
          "Serai repository status",
          `repo root: ${root}`,
          "binding: bypassed",
          "governed: no (no project context, policy, approvals, or receipts were loaded)",
          `bypass: active (${source})`,
          `agent: ${localIdentity ? `${localIdentity.agentId} (${localIdentity.surface ?? requestedSurface})` : `not configured (${requestedSurface})`}`
        ].join("\n"));
      }
      return;
    }
    if (scope.repoUnbound && command !== "doctor" && command !== "update") {
      const payload = {
        ok: false,
        error: {
          code: "repo_unbound",
          message: repoUnboundCopy(scope.repoUnbound.reason).message,
          hint: scope.repoUnbound.hint,
          reason: scope.repoUnbound.reason,
          root: scope.repoUnbound.root,
          tokenPresent: scope.repoUnbound.tokenPresent
        }
      };
      process.exitCode = 1;
      if (flags.json) {
        this.log(serializeJsonPayload(payload));
      } else {
        this.log(`${payload.error.message} ${payload.error.hint}`);
      }
      return;
    }
    const { workspaceId, projectId, auth } = scope;
    // Surface precedence: explicit --surface > observed invocation runtime > agent-token
    // enrollment > flag default. The enrollment identifies the credential; the runtime identifies
    // the current caller. Fleet lanes stamp their own invoking surface, so nested lanes remain
    // deterministic without letting a fallback machine enrollment overwrite the observed caller.
    const commandSurface = resolveCommandSurface({
      explicitSurface: surfaceFlagWasProvided()
        ? assertSurface(String(flags.surface))
        : undefined,
      enrollmentSurface: auth?.surface,
      env: process.env,
      defaultSurface: assertSurface(String(flags.surface ?? "codex"))
    });
    flags = { ...flags, surface: commandSurface.surface };
    // actorId is resolved by surface single-match in resolveAuthenticatedScope
    // (P0.R1). It is "" only when genuinely unbound (no surface actor + no token);
    // downstream id lookups then correctly match no actor, and read paths
    // (context/context-frame) re-run the same 1:1 surface match in core.
    const actorId = scope.actorId ?? "";
    const surfaceProvenance = flags.surfaceProvenance as EffectiveSurfaceResolution | undefined;
    if (isSessionBootstrapCommand(command) && surfaceProvenance?.corrected) {
      const compatibleActor = actorForSurface(runtimeStore.snapshot(), {
        workspaceId,
        projectId,
        actorId,
        surface: surfaceProvenance.effectiveSurface
      });
      if (!compatibleActor) {
        throw new Error(
          [
            "Surface correction unsafe",
            `Observed runtime resolved to ${surfaceProvenance.effectiveSurface}, but actor ${actorId || "(unbound)"} is not compatible with that surface.`,
            `Requested surface was ${surfaceProvenance.requestedSurface}.`,
            "Use `hub start --task \"...\"` with a matching agent token, or pass the correct --actor.",
            `If you really are ${surfaceProvenance.requestedSurface} running under a Claude Code shell (CLAUDECODE=1), re-run with --surface ${surfaceProvenance.requestedSurface} --forceSurface to honor the explicit surface.`
          ].join("\n")
        );
      }
    }

    const invokeGovernedCliTool = async (toolName: string, toolInput: Record<string, unknown>) => {
      const result = await invokeToolThroughHub({
        store: runtimeStore,
        workspaceId,
        projectId,
        actorId,
        surface: assertSurface(String(flags.surface)),
        sessionId: resolveSessionId(flags.session),
        runId: flags.runId ? String(flags.runId) : undefined,
        toolName,
        toolInput,
        resolveCredential: async (credentialRef) => {
          const credential = resolveMem0HostCredential(credentialRef, process.env, workspaceId);
          if (!credential) throw new Error("No host credential is available for this vault reference.");
          return credential;
        },
        approvalId: flags.approvalId ? String(flags.approvalId) : undefined,
        idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined
      }, { mem0Adapter: createMem0ProviderAdapter() });
      // Read from the invocation envelope itself, before any handler reshapes the result.
      this.governedCliToolExitStatus = invokeToolExitStatus(result);
      this.governedCliFailure = (await import("./failure-projection.js")).cliInvocationFailure(result);
      if (result.decision === "executed" && result.output && typeof result.output === "object" && !Array.isArray(result.output)) {
        return {
          ...(result.output as Record<string, unknown>),
          decision: result.decision,
          reason: result.reason,
          inputHash: result.inputHash,
          receipt: result.receipt,
          // P1.B3 parity with the MCP wire: implicit allow-path calls carry the compact
          // enrichment summary; non-executed decisions keep the full envelope below.
          enrichment: summarizeEnrichmentEnvelope(result.enrichment),
          inspection: result.inspection
        };
      }
      return result;
    };
    const actorOwnerId = () => {
      const access = resolveActorAccess(runtimeStore.snapshot(), workspaceId, actorId);
      if (!access.userId) throw new Error(`Actor ${actorId} does not resolve to an owning user.`);
      return access.userId;
    };
    const assertImportSurface = (value: string): ImportSurface => {
      if (
        value === "claude-code" || value === "codex" || value === "hermes" ||
        value === "flowly" || value === "openclaw"
      ) return value;
      throw new Error(`Unsupported skill sync surface "${value}". Supported: claude-code, codex, hermes, flowly, openclaw.`);
    };

    const flowlyPaths = hostFlowlyPathOptions(flags.homeDir);
    switch (command) {
      case "hub-token":
      case "status":
      case "whoami":
      case "agent-first":
      case "agents":
      case "identify-agent":
      case "agent-heartbeat":
        return await (await import("./handlers/identity.js")).handleIdentityCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, invokeGovernedCliTool, resolveInvitedBy: actorOwnerId });

      case "versions":
      case "version":
      case "checkpoint":
      case "rollback-plan":
        return await (await import("./handlers/admin.js")).handleAdminCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, argv: this.argv, invokeGovernedCliTool });

      case "start":
      case "session-start": {
        // Context v3 T0: boot on every backend (see handlers/session.ts, the consuming twin).
        const framePurpose = parseContextFramePurposeFlag(flags.purpose) ?? "boot";
        return await (await import("./handlers/session.js")).handleSessionCommand({
          command,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          scope,
          surfaceProvenance,
          getRuntimeContext: getRuntimeContextFromSnapshot,
          buildContextWithExternalMemory,
          parseKnownFacetHashes,
          memoryModeFromFlag,
          evaluateHookWithExternalAntiPatterns,
          loadSkillReflectionHandler,
          persistSkillForgeObservation: (observation) => this.persistSkillForgeObservation(observation),
          persistHarnessDecision: (decision) => this.persistHarnessDecision(decision),
          flushRuntimeStore,
          parsedFramePurpose: framePurpose
        });
      }

      case "context":
        return await (await import("./handlers/session.js")).handleSessionCommand({
          command,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          scope,
          surfaceProvenance,
          getRuntimeContext: getRuntimeContextFromSnapshot,
          buildContextWithExternalMemory,
          parseKnownFacetHashes,
          memoryModeFromFlag,
          evaluateHookWithExternalAntiPatterns,
          loadSkillReflectionHandler,
          persistSkillForgeObservation: (observation) => this.persistSkillForgeObservation(observation),
          persistHarnessDecision: (decision) => this.persistHarnessDecision(decision)
        });

      case "context-frame": {
        const framePurpose = parseContextFramePurposeFlag(flags.purpose);
        return await (await import("./handlers/session.js")).handleSessionCommand({
          command,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          scope,
          surfaceProvenance,
          getRuntimeContext: getRuntimeContextFromSnapshot,
          buildContextWithExternalMemory,
          parseKnownFacetHashes,
          memoryModeFromFlag,
          evaluateHookWithExternalAntiPatterns,
          loadSkillReflectionHandler,
          persistSkillForgeObservation: (observation) => this.persistSkillForgeObservation(observation),
          persistHarnessDecision: (decision) => this.persistHarnessDecision(decision),
          parsedFramePurpose: framePurpose
        });
      }

      case "reconcile-delegation":
      case "runs:reap":
        return await (await import("./handlers/flywheel.js")).handleFlywheelCommand({
          command,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          argv: this.argv,
          invokeGovernedTool: invokeGovernedCliTool,
          withDoctorHubRoundTrip: (wiring, ctx) => this.withDoctorHubRoundTrip(wiring, ctx)
        });

      case "runs":
      case "run-start":
      case "run-event":
      case "run-timeline":
      case "policy-timeline":
      case "diagnostics":
      case "run-finish":
      case "run-fail":
      case "run-cancel":
      case "load":
        return await (await import("./handlers/runs.js")).handleRunsCommand({
          command,
          flags,
          surfaceProvided: this.parsedSurfaceProvided,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          argv: this.argv,
          invokeGovernedTool: invokeGovernedCliTool,
          withDoctorHubRoundTrip: (wiring, ctx) => this.withDoctorHubRoundTrip(wiring, ctx)
        });

      case "delegate":
      case "delegate-batch": {
        return await (await import("./handlers/delegation.js")).handleDelegationCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, argv: this.argv, flushRuntimeStore, refreshRuntimeStoreForPoll });
      }

      case "fleet": {
        throw new Error("hub fleet requires a subcommand: plan, launch, run, attend, resume, halt, claim, renew, release, status, doctor, hosts, sync, onboard, remote, or collect.");
      }

      case "fleet:plan":
      case "fleet:launch":
      case "fleet:claim":
      case "fleet:renew":
      case "fleet:release":
      case "fleet:status":
      case "fleet:doctor": {
        return await (await import("./handlers/delegation.js")).handleDelegationCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, argv: this.argv, flushRuntimeStore, refreshRuntimeStoreForPoll });
      }

      case "fleet:conductor-daemon": {
        return await (await import("./handlers/fleet-conductor-daemon.js")).handleConductorDaemonCommand({ flags, runtimeStore, workspaceId, projectId, actorId, refreshRuntimeStoreForPoll });
      }

      case "fleet:run":
      case "fleet:attend":
      case "fleet:resume":
      case "fleet:halt": {
        return await (await import("./handlers/fleet-conductor.js")).handleFleetConductorCommand({ command, flags, workspaceId, projectId, actorId, store: runtimeStore });
      }

      case "fleet:hosts":
      case "fleet:sync":
      case "fleet:onboard":
      case "fleet:remote":
      case "fleet:collect": {
        return await (await import("./handlers/fleet-remote.js")).handleFleetRemoteCommand({
          command,
          flags,
          workspaceId,
          projectId,
          actorId,
          argv: this.argv,
          runtimeStore,
          requireHostCommandGovernance: true
        });
      }

      case "lane": {
        throw new Error("hub lane requires a subcommand: env, status, note, artifact, diagnostics, or done.");
      }

      case "lane:diagnostics":
      case "lane:env":
      case "lane:status":
      case "lane:note":
      case "lane:artifact":
      case "lane:done":
      case "task-status":
      case "task-claim":
      case "task-complete":
      case "task-cancel": {
        return await (await import("./handlers/delegation.js")).handleDelegationCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, argv: this.argv, flushRuntimeStore, refreshRuntimeStoreForPoll });
      }

      // --- Delegation bridge dialogue verbs (ADR delegation-bridge.v1) ---------
      case "task": {
        throw new Error("hub task requires a subcommand: ask, expire-question, answer, advise, ack, note, watch, messages, brief, claims-widen, complete, status, claim, or cancel.");
      }

      case "task:ask":
      case "task:expire-question":
      case "task:watch":
      case "task:answer":
      case "task:advise":
      case "task:ack":
      case "task:note":
      case "task:messages":
      case "task:brief":
      case "task:claims-widen":
      case "tasks-list":
      case "tasks:list": {
        return await (await import("./handlers/delegation.js")).handleDelegationCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, argv: this.argv, flushRuntimeStore, refreshRuntimeStoreForPoll });
      }

      case "schedules":
      case "schedules-list":
      case "schedules:list":
      case "schedules-create":
      case "schedules:create":
      case "schedules-pause":
      case "schedules:pause":
      case "schedules-run-now":
      case "schedules:run-now":
      case "schedules-due":
      case "schedules:due":
      case "compaction-artifact":
        return await (await import("./handlers/runs.js")).handleRunsCommand({
          command,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          argv: this.argv,
          invokeGovernedTool: invokeGovernedCliTool,
          withDoctorHubRoundTrip: (wiring, ctx) => this.withDoctorHubRoundTrip(wiring, ctx)
        });

      case "acp":
      case "acp-descriptor":
      case "acp:descriptor":
      case "acp-session":
      case "acp:session":
      case "acp-invoke":
      case "acp:invoke":
        return await (await import("./handlers/acp.js")).handleAcpCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId });

      // Bare topic (F-CLI-ADVERTISED-TOPIC-COMMANDS-UNKNOWN-001): `docs` is advertised but is only
      // a prefix for `docs:embed-repair`. Point at the document CRUD verbs + the one docs subcommand
      // rather than dispatching to Unknown command.
      case "docs": {
        throw new Error("hub docs requires a subcommand: embed-repair. For document CRUD use hub documents / document-* verbs.");
      }

      case "documents":
      case "document-create":
      case "document-update":
      case "document-move":
      case "document-content":
      case "document-context":
      case "document-search":
      case "document-reindex":
      case "docs-embed-repair":
      case "docs:embed-repair":
      case "document-compile":
      case "document-lines":
      case "document-edit-lines":
      case "document-history":
      case "document-restore":
      case "document-archive":
      case "document-backlinks":
      case "document-provenance":
      case "document-gardener":
      case "document-graph":
        return await (await import("./handlers/documents.js")).handleDocumentsCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId });

      // --- Operations Layer v1: datasets + operations (ADR adr-operations-layer-v1.md) ---------
      case "dataset": {
        throw new Error("hub dataset requires a subcommand: create, list, describe, ingest, void-ingest, query, or update.");
      }

      case "datasets":
      case "dataset:list":
      case "dataset:describe":
      case "dataset:query":
      case "dataset:create":
      case "dataset:update":
      case "dataset:ingest":
      case "dataset:void-ingest":
        return await (await import("./handlers/datasets.js")).handleDatasetsCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, argv: this.argv, invokeGovernedCliTool });

      case "operation": {
        throw new Error("hub operation requires a subcommand: create, update, set-status, link-dataset, brief, cycle-open, cycle-close, or cycle-abandon.");
      }

      case "operations":
      case "operation:brief":
      case "operation:create":
      case "operation:update":
      case "operation:set-status":
      case "operation:link-dataset":
      case "operation:cycle-open":
      case "operation:cycle-close":
      case "operation:cycle-abandon":
        return await (await import("./handlers/operations.js")).handleOperationsCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, argv: this.argv, invokeGovernedCliTool });

      case "goals": {
        return (await import("./handlers/goals.js")).handleGoalsCommand({
          command,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          goalStatusProvided: this.argv.some((arg) => arg === "--goalStatus" || arg.startsWith("--goalStatus="))
        });
      }
      case "goal":
      case "goal-update":
      case "goal-link":
      case "goal-unlink":
        return (await import("./handlers/goals.js")).handleGoalsCommand({
          command,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          goalStatusProvided: this.argv.some((arg) => arg === "--goalStatus" || arg.startsWith("--goalStatus="))
        });

      case "souls":
      case "soul":
      case "soul-event":
        return await (await import("./handlers/identity.js")).handleIdentityCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, invokeGovernedCliTool, resolveInvitedBy: actorOwnerId });

      case "crew":
      case "seat-profiles":
      case "seat-profile":
      case "seat-profile-event":
        return await (await import("./handlers/crew.js")).handleCrewCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, invokeGovernedCliTool });

      case "seat-templates":
      case "seat-template:list":
      case "seat-template":
      case "seat-template:create":
      case "seat-template:update":
      case "seat-onboard": {
        return await (await import("./handlers/identity.js")).handleIdentityCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, invokeGovernedCliTool, resolveInvitedBy: actorOwnerId });
      }

      case "mode":
      case "mode:list":
      case "mode:show":
      case "mode:set":
      case "mode:clear":
        return (await import("./handlers/mode.js")).handleModeCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, invokeGovernedCliTool });

      case "coach":
      case "coach:list":
      case "coach:cards":
      case "coach:card":
      case "coach:adoption":
      case "coach:dismiss":
      case "coach:off":
      case "coach:on":
        return (await import("./handlers/coach.js")).handleCoachCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, argv: this.argv });

      case "skills-mode":
      case "external-mcp-posture":
      case "testing-stage":
        return (await import("./handlers/harness-profile-mode.js")).handleHarnessProfileModeCommand({
          command,
          argv: this.argv,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          projectRoot: flags.projectRoot ? String(flags.projectRoot) : defaultProjectRoot(),
          actorId: requireActorForCommand(actorId, command),
          invalidateSessionStartMirror: invalidateSessionStartMirrorForHarnessProfileChange
        });

      case "bind-agent":
      case "revoke-binding":
        return await (await import("./handlers/crew.js")).handleCrewCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, invokeGovernedCliTool });

      case "promote-resource":
      case "approve-promotion":
      case "grant-share":
      case "revoke-share":
        return (await import("./handlers/sharing.js")).handleSharingCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId });

      case "record-contribution":
        return (await import("./handlers/skills.js")).handleSkillsCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, argv: this.argv, requireActorForCommand, assertImportSurface, persistSkillForgeEvaluation, flushRuntimeStore });

      case "create-crew":
      case "add-crew-member":
        return await (await import("./handlers/crew.js")).handleCrewCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, invokeGovernedCliTool });

      case "war-room-emit":
      case "war-room-snapshot":
        return await (await import("./handlers/runs.js")).handleRunsCommand({
          command,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          argv: this.argv,
          invokeGovernedTool: invokeGovernedCliTool,
          withDoctorHubRoundTrip: (wiring, ctx) => this.withDoctorHubRoundTrip(wiring, ctx)
        });

      case "triggers":
      case "trigger-register":
      case "inbound-events":
      case "inbound-event":
      case "agent-event":
        return (await import("./handlers/triggers.js")).handleTriggersCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, invokeGovernedCliTool });

      case "harness-report":
        return (await import("./handlers/harness-report.js")).handleHarnessReportCommand({ flags, runtimeStore, workspaceId, projectId, actorId });

      case "roi":
      case "governance-roi":
      case "policy-rule-upsert":
      case "policy-bundle-set-status":
        return await (await import("./handlers/governance.js")).handleGovernanceCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, authSub: auth?.sub });

      case "adoption":
      case "metrics:snapshot":
      case "metrics:trend":
      case "metrics:guard":
        return await (await import("./handlers/metrics.js")).handleMetricsCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId });

      case "janitor":
        // Growth samples are an explicit read requirement of status only. Planning and apply keep
        // their existing lean diet, and this read never captures metrics or starts maintenance.
        if (this.argv?.[1] === "status") {
          await hydrateRuntimeStore({ workspaceId, projectId }, {
            sections: ["kernel", "approvals", "receipts", "executionControl", "metrics"],
            ...(machineOutput ? { quietDegrade: true } : {})
          });
        }
        // `janitor cost-snapshot` is the only janitor verb that routes a GOVERNED HOST COMMAND
        // (`db-cost-snapshot-v1` -> `scripts/db-q.mjs`) and then writes `lifecycle.entry.*` metric
        // snapshots. The `janitor` hydration diet is kernel/approvals/receipts/executionControl —
        // it carries neither the governed-invoke facets policy/capabilities/resourceAudience are
        // evaluated against, nor `metrics`, which is where the prior `logical_bytes` samples that
        // back the seven-day derivative live. On the hydrating Supabase store an unhydrated
        // `metrics` facet reads as EMPTY, which would silently mean "no baseline" forever. Top the
        // diet up here rather than widening the shared `janitor` diet for the other eight verbs.
        if (this.argv?.[1] === "cost-snapshot") {
          // A33: cost-snapshot is intercepted before (await import("./handlers/janitor.js")).handleJanitorCommand, so it needs the same
          // refusal — a destructive-scope flag must never be accepted and dropped on the floor.
          if (flags.benchPurge !== undefined) throw new Error((await import("./handlers/janitor.js")).benchPurgeUnsupportedError("cost-snapshot"));
          // A33-b: same refusal for the retention/expiry/replay windows, which cost-snapshot also
          // never reads.
          (await import("./handlers/janitor.js")).assertJanitorPlanningOnlyFlags(flags, "cost-snapshot");
          await hydrateRuntimeStore({ workspaceId, projectId }, {
            sections: [
              "kernel",
              "workspace",
              "capabilities",
              "policy",
              "resourceAudience",
              "approvals",
              "receipts",
              "executionControl",
              "metrics"
            ],
            ...(machineOutput ? { quietDegrade: true } : {})
          });
          return await (await import("./handlers/lifecycle-cost-snapshot.js")).handleLifecycleCostSnapshotCommand({
            flags,
            runtimeStore,
            workspaceId,
            projectId,
            actorId
          });
        }
        return await (await import("./handlers/janitor.js")).handleJanitorCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, argv: this.argv });

      case "cache:lifecycle-inspect":
      case "cache:lifecycle-plan":
      case "cache:lifecycle-apply":
      case "cache:lifecycle-status":
        return await handleLocalCacheLifecycleCommand({
          command,
          flags,
          cwd: process.cwd(),
          runtimeStore,
          workspaceId,
          projectId,
          actorId
        });

      case "skills-adoption": {
        const readout = computeSkillAdoptionFromDataset(runtimeStore.snapshot(), { workspaceId, projectId }, {
          windowDays: typeof flags.days === "number" ? flags.days : undefined,
          topN: typeof flags.topN === "number" ? flags.topN : undefined
        });
        return { command: "skills-adoption", ...readout } satisfies SkillAdoptionCliPayload;
      }

      case "health":
      case "hub-health": {
        const projection = computeHubHealth(runtimeStore.snapshot(), { workspaceId, projectId });
        const snapshot = flags.snapshot
          ? runtimeStore.appendHealthScoreSnapshot(createHealthScoreSnapshot(projection))
          : undefined;
        const latestSnapshot = runtimeStore.listHealthScoreSnapshots({ workspaceId, projectId, limit: 1 })[0];
        const repoBenchReward = readRepoBenchReward(flags);
        return {
          command: "health",
          ...projection,
          ...(latestSnapshot ? {
            lastSnapshot: {
              id: latestSnapshot.id,
              computedAt: latestSnapshot.computedAt,
              age: formatAge(latestSnapshot.computedAt, projection.computedAt),
              scoreVersion: latestSnapshot.scoreVersion
            }
          } : {}),
          ...(snapshot ? {
            snapshot: {
              id: snapshot.id,
              computedAt: snapshot.computedAt,
              scoreVersion: snapshot.scoreVersion
            }
          } : {}),
          ...(repoBenchReward ? { repoBenchReward } : {})
        } satisfies HubHealthCliPayload;
      }

      case "bench-stage-candidate": {
        const benchActorId = requireActorForCommand(actorId, command);
        const { handleBenchCandidateCommand } = await import("./handlers/bench-candidate.js");
        return handleBenchCandidateCommand({
          flags,
          runtimeStore,
          workspaceId,
          actorId: benchActorId,
          flushRuntimeStore
        });
      }
      case "bench-cycle":
        return {
          commands: ["bench-cycle run"],
          defaults: {
            candidates: "fleets/self-improve-tuning/candidates",
            cyclesRoot: "fleets/self-improve-tuning/cycles",
            maxCellStarts: 240,
            maxTotalTokens: 4_000_000,
            wallClockSeconds: 14_400
          }
        };

      case "bench-cycle:run":
      case "bench-cycle-run": {
        const benchActorId = requireActorForCommand(actorId, command);
        const { assertBenchmarkWriteAccess } = await import("./handlers/bench-candidate.js");
        assertBenchmarkWriteAccess({
          runtimeStore,
          workspaceId,
          actorId: benchActorId,
          command
        });
        const { createBenchCycleDependencies, handleBenchCycleCommand } = await import("./handlers/bench-cycle.js");
        const benchCycleDependencies = createBenchCycleDependencies({
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId: benchActorId,
          argv: this.argv,
          flushRuntimeStore,
          requireActorForCommand,
          l2Defaults: await loadCliL2Defaults()
        });
        return handleBenchCycleCommand({
          command,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId: benchActorId,
          dependencies: benchCycleDependencies
        });
      }

      case "bench-run":
      case "bench-l2":
      case "bench-l2:seed":
      case "bench-l2-seed":
      case "bench-l2:run":
      case "bench-l2-run":
      case "bench-l2:report":
      case "bench-l2-report":
      case "bench-l2:promotion-record":
      case "bench-l2-promotion-record":
      case "bench-l2:frame-report":
      case "bench-l2-frame-report":
      case "bench-l2:knob-sweep":
      case "bench-l2-knob-sweep":
      case "bench-l2:paired-battery":
      case "bench-l2-paired-battery":
      case "bench-latency-run":
      case "bench-frontend-run":
      case "latency-report":
      case "bench-latency-report":
      case "bench-frontend-report":
      case "bench-traces":
      case "bench-latency-overhead": {
        const { handleBenchCommand } = await import("./handlers/bench.js");
        return handleBenchCommand({
          command,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          argv: this.argv,
          flushRuntimeStore,
          requireActorForCommand,
          l2Defaults: await loadCliL2Defaults()
        });
      }

      case "registrations":
      case "tools":
        return (await import("./handlers/extensions.js")).handleExtensionsCommand({
          command,
          argv: this.argv,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          invokeGovernedCliTool,
          composioAdapterFromEnv,
          composioToolManifestItems,
          projectCliMcpConnection
        });

      case "recipes":
      case "recipes-list":
      case "recipes:list":
      case "recipes-show":
      case "recipes:show":
      case "recipes-validate":
      case "recipes:validate":
      case "recipes-import":
      case "recipes:import":
      case "recipes-export":
      case "recipes:export":
      case "recipes-plan-run":
      case "recipes:plan-run":
        return (await import("./handlers/recipes.js")).handleRecipesCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId });

      case "templates":
      case "templates-list":
      case "templates:list":
      case "templates-show":
      case "templates:show":
      case "templates-validate":
      case "templates:validate":
      case "templates-import":
      case "templates:import":
      case "templates-export":
      case "templates:export":
      case "templates-plan-install":
      case "templates:plan-install":
      case "templates-install":
      case "templates:install":
      case "templates-upgrade":
      case "templates:upgrade":
      case "templates-uninstall":
      case "templates:uninstall":
      case "templates-status":
      case "templates:status":
        return (await import("./handlers/templates.js")).handleTemplatesCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId });

      case "invoke-tool":
        return await (await import("./handlers/governance.js")).handleGovernanceCommand({
          command,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          authSub: auth?.sub,
          composioAdapter: composioAdapterFromEnv()
        });

      case "invoke-host-command": {
        const hostCommand = await import("./handlers/host-command.js");
        const hostCommandPayload = await hostCommand.handleHostCommandCommand({
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          argv: this.argv
        });
        // One governed call under its own name: a command that did not run exits 1, like invoke-tool.
        this.governedCliToolExitStatus = hostCommand.hostCommandExitStatus(hostCommandPayload);
        return hostCommandPayload;
      }

      case "invocation-resume":
      case "invocation-status":
        return await (await import("./handlers/invocation-resume.js")).handleInvocationResumeCommand({
          command,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          composioAdapter: composioAdapterFromEnv(),
          resolveCredential: async (credentialRef) => {
            const credential = resolveMem0HostCredential(credentialRef, process.env, workspaceId);
            if (!credential) throw new Error("No host credential is available for this vault reference.");
            return credential;
          },
          mem0Adapter: createMem0ProviderAdapter()
        });

      case "ticket-finalize":
      case "ticket-show":
        return await (await import("./handlers/ticket-finalize.js")).handleTicketCommand({
          command,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId
        });

      case "enrichment-feedback":
        return (await import("./handlers/skills.js")).handleSkillsCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, argv: this.argv, requireActorForCommand, assertImportSurface, persistSkillForgeEvaluation, flushRuntimeStore });

      case "handoffs":
      case "handoff-open":
      case "handoff-load":
        return (await import("./handlers/handoffs.js")).handleHandoffsCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId });

      case "approvals":
        return await (await import("./handlers/governance.js")).handleGovernanceCommand({
          command,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          authSub: auth?.sub,
          statusFlagProvided: flagWasProvided("status")
        });

      case "tuning":
      case "tuning:show":
      case "tuning:propose":
      case "tuning:activate":
      case "tuning:revisions":
        return await (await import("./handlers/admin.js")).handleAdminCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, argv: this.argv, invokeGovernedCliTool });

      // Bare topic (F-CLI-ADVERTISED-TOPIC-COMMANDS-UNKNOWN-001): `tool` is advertised in the
      // command inventory but is only a prefix for `tool:register`. Route it to explicit
      // subcommand guidance (like fleet/lane/task) instead of falling through to Unknown command.
      case "tool": {
        throw new Error("hub tool requires a subcommand: register.");
      }

      case "tool:register":
        return (await import("./handlers/extensions.js")).handleExtensionsCommand({
          command,
          argv: this.argv,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          invokeGovernedCliTool,
          composioAdapterFromEnv,
          composioToolManifestItems,
          projectCliMcpConnection
        });

      case "workspace-settings":
        return (await import("./handlers/workspace-settings.js")).handleWorkspaceSettingsCommand({ flags, runtimeStore, workspaceId, projectId, actorId });

      case "receipts":
        return (await import("./handlers/receipts-listing.js")).handleReceiptsCommand({
          argv: this.argv,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          now: new Date(),
          flush: flushRuntimeStore,
          fetch: globalThis.fetch,
          deferShadow: deferUntilAfterOutput
        });

      case "jev-consent":
        return (await import("./handlers/jev-consent.js")).handleJevConsentCommand({
          argv: this.argv,
          flags,
          runtimeStore,
          workspaceId,
          actorId,
          flush: flushRuntimeStore,
          projectRoot: flags.projectRoot ? String(flags.projectRoot) : defaultProjectRoot(),
          invalidateSessionStartMirror: invalidateSessionStartMirrorForHarnessProfileChange
        });

      case "approval":
      case "approval:sweep":
      case "approval:deny-stale":
      case "approval:decide":
      case "approval:release-reservation":
      case "receipt":
        return await (await import("./handlers/governance.js")).handleGovernanceCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, authSub: auth?.sub, sessionFlagProvided: flagWasProvided("session") });

      case "memory":
      case "memory:record":
      case "memory:search":
      case "memory:list":
      case "memory:delete":
        return (await import("./handlers/memory.js")).handleMemoryCommand({
          command,
          argv: this.argv,
          flags,
          namespaceProvided: this.parsedMemoryNamespaceProvided,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          mirrorFirstWrite: isSelectedMirrorFirstWrite("memory:record")
            ? {
                useLiveStore: async () => {
                  releaseMirrorFirstWriteSelection();
                  const hydrationCommand = mutationCommandFor(command, this.argv);
                  await hydrateRuntimeStore(
                    { workspaceId, projectId },
                    cliDispatchHydrationOptionsForLabel(hydrationCommand, {
                      eventName: hydrationEventNameForCliCommand(hydrationCommand, flags),
                      machineOutput: isMachineOutputRequested(flags),
                      verbose: flags.verbose === true,
                      include: flags.include
                    })
                  );
                }
              }
            : undefined,
          invokeGovernedCliTool
        });

      case "mem0-status":
      case "mem0-bootstrap":
      case "mem0-offload-plan":
      case "mem0-offload":
      case "mem0-search":
      case "mem0-detect":
      case "mem0-import":
        return (await import("./handlers/mem0.js")).handleMem0Command({
          command,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          memoryModeFromFlag,
          fetchMem0SearchHits,
          invokeGovernedCliTool
        });

      case "skill":
      case "add-skill":
      // D9/A14: the nine reserved `skill <sub>` labels. All but `save` and `rate` (new with A14)
      // delegate to an existing dashed verb with identical semantics and JSON.
      case "skill:get":
      case "skill:save":
      case "skill:rate":
      case "skill:find":
      case "skill:sync":
      case "skill:forge":
      case "skill:list":
      case "skill:doctor":
      case "skill:rollback":
      case "skill-get":
      case "skill-list":
      case "skill-find":
      case "skill-use":
      case "skill-apply":
        return (await import("./handlers/skills.js")).handleSkillsCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, argv: this.argv, requireActorForCommand, assertImportSurface, persistSkillForgeEvaluation, flushRuntimeStore });

      case "skill-activation-mode":
        return (await import("./handlers/harness-profile-mode.js")).handleHarnessProfileModeCommand({
          command,
          argv: this.argv,
          runtimeStore,
          workspaceId,
          projectId,
          projectRoot: flags.projectRoot ? String(flags.projectRoot) : defaultProjectRoot(),
          actorId: requireActorForCommand(actorId, command),
          invalidateSessionStartMirror: invalidateSessionStartMirrorForHarnessProfileChange
        });

      case "skill-autonomy-mode":
        return (await import("./handlers/skill-autonomy-mode.js")).handleSkillAutonomyModeCommand({ command, argv: this.argv, runtimeStore, workspaceId, actorId, requireActorForCommand });

      case "skill-closeout-enforcement":
        return (await import("./handlers/skill-closeout-enforcement.js")).handleSkillCloseoutEnforcementCommand({ command, argv: this.argv, runtimeStore, workspaceId, actorId, requireActorForCommand });

      case "skill-forge":
      case "skill-forge-aggregate":
      case "skill-forge-feedback":
      case "skill-forge-dismiss":
      case "skill-curation":
      case "skill-doctor":
      case "skill-rollback":
      case "skill-improvements:list":
      case "skill-improvements":
      case "skill-improvements:resolve":
      case "gardener-run":
      case "skill-validate":
      case "skill-merge":
      case "skill-install":
        return (await import("./handlers/skills.js")).handleSkillsCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, argv: this.argv, requireActorForCommand, assertImportSurface, persistSkillForgeEvaluation, flushRuntimeStore });

      case "import":
        return (await import("./handlers/extensions.js")).handleExtensionsCommand({
          command,
          argv: this.argv,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          invokeGovernedCliTool,
          composioAdapterFromEnv,
          composioToolManifestItems,
          projectCliMcpConnection
        });

      case "sync-skills":
      case "skill-embed-backfill":
        return (await import("./handlers/skills.js")).handleSkillsCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, argv: this.argv, requireActorForCommand, assertImportSurface, persistSkillForgeEvaluation, flushRuntimeStore });

      case "hermes-pending": {
        const { handleHermesPendingCommand } = await import("./handlers/hermes-pending.js");
        return handleHermesPendingCommand({
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          projectRoot: flags.projectRoot ? String(flags.projectRoot) : defaultProjectRoot(),
          flushRuntimeStore
        });
      }

      case "sources":
        return (await import("./handlers/extensions.js")).handleExtensionsCommand({
          command,
          argv: this.argv,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          invokeGovernedCliTool,
          composioAdapterFromEnv,
          composioToolManifestItems,
          projectCliMcpConnection
        });

      // Bare topic (F-CLI-ADVERTISED-TOPIC-COMMANDS-UNKNOWN-001): `vault` is advertised but is only
      // a prefix for vault:connect/sync/status/export. Guide to a subcommand instead of Unknown.
      case "vault": {
        throw new Error("hub vault requires a subcommand: connect, sync, status, or export.");
      }

      case "vault-connect":
      case "vault:connect":
      case "vault-sync":
      case "vault:sync":
      case "vault-export":
      case "vault:export":
      case "vault-status":
      case "vault:status":
        return (await import("./handlers/vault.js")).handleVaultCommand({ command, argv: this.argv, flags, runtimeStore, workspaceId, projectId, actorId });

      // Bare `extensions` is the read-only scoped connection inventory. Mutation and catalog
      // lifecycle actions remain explicit subcommands below.
      case "extensions":
        return (await import("./handlers/extensions.js")).handleExtensionsCommand({
          command: "integrations",
          argv: this.argv,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          invokeGovernedCliTool,
          composioAdapterFromEnv,
          composioToolManifestItems,
          projectCliMcpConnection
        });

      case "integrations":
      case "catalog":
      case "extensions-catalog":
      case "extensions:catalog":
      case "extensions-install":
      case "extensions:install":
      case "extensions-disable":
      case "extensions:disable":
      case "extensions-bind":
      case "extensions:bind":
      case "extensions-activate":
      case "extensions:activate":
      case "extensions-readiness":
      case "extensions:readiness":
      case "register-mcp":
      case "mcp-tools":
      case "mcp-tool-pin":
      case "mcp-tool-unpin":
      case "enable-connector":
        return (await import("./handlers/extensions.js")).handleExtensionsCommand({
          command,
          argv: this.argv,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          invokeGovernedCliTool,
          composioAdapterFromEnv,
          composioToolManifestItems,
          projectCliMcpConnection
        });

      case "seats":
      case "members":
      case "invite-member":
      case "activate-member":
      case "change-role":
      case "disable-member":
        return (await import("./handlers/members.js")).handleMembersCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, resolveInvitedBy: actorOwnerId });

      case "projects":
        return await (await import("./handlers/admin.js")).handleAdminCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, argv: this.argv, invokeGovernedCliTool });

      case "elevation":
      case "elevation-grant":
      case "elevation-revoke":
        return await (await import("./handlers/governance.js")).handleGovernanceCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, authSub: auth?.sub, invokeGovernedCliTool });

      case "create-project":
      case "rename-project":
        return await (await import("./handlers/admin.js")).handleAdminCommand({ command, flags, runtimeStore, workspaceId, projectId, actorId, argv: this.argv, invokeGovernedCliTool });

      case "hooks":
        return await (await import("./handlers/hooks.js")).handleHooksCommand({ runtimeStore, workspaceId, projectId, since: flags.since === undefined ? undefined : String(flags.since) });

      case "hooks:count":
        return await (await import("./handlers/hooks.js")).handleHookEventCountCommand({
          runtimeStore,
          workspaceId,
          projectId,
          since: flags.since === undefined ? undefined : String(flags.since),
          until: flags.until === undefined ? undefined : String(flags.until)
        });

      case "sync-tick": {
        const embeddingSync = (() => {
          try {
            return buildEmbeddingScopeSync(getRuntimeSupabaseClient() as unknown as RealtimeClientLike, () => {});
          } catch {
            return undefined;
          }
        })();
        return await (await import("./handlers/sync.js")).handleSyncTickCommand({ runtimeStore, flushRuntimeStore, workspaceId, projectId, embeddingSync });
      }

      case "sync-daemon": {
        if (flags.ensure === true) {
          return await (await import("./handlers/sync.js")).handleSyncDaemonEnsureCommand({
            flags,
            workspaceId,
            projectId,
            surface: assertSurface(String(flags.surface))
          });
        }
        return await (await import("./handlers/sync.js")).handleSyncDaemonCommand({ flags });
      }

      case "sync-status": {
        return (await import("./handlers/sync.js")).handleSyncStatusCommand({
          flags,
          probeCaller: true,
          cwd: flags.projectRoot ? String(flags.projectRoot) : defaultProjectRoot()
        });
      }

      case "hook-postcompact":
        return await (await import("./handlers/session.js")).handleSessionCommand({
          command,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          scope,
          surfaceProvenance,
          getRuntimeContext: getRuntimeContextFromSnapshot,
          buildContextWithExternalMemory,
          parseKnownFacetHashes,
          memoryModeFromFlag,
          evaluateHookWithExternalAntiPatterns,
          loadSkillReflectionHandler,
          persistSkillForgeObservation: (observation) => this.persistSkillForgeObservation(observation),
          persistHarnessDecision: (decision) => this.persistHarnessDecision(decision),
          flushRuntimeStore
        });

      case "hook-start":
      case "hook-prompt":
      case "hook-pretool":
      case "hook-permission-request":
      case "hook-posttool":
      case "hook-stop":
      case "hook-session-end":
      case "hook-precompact":
      case "hook-subagent-start":
      case "hook-subagent-stop": {
        const eventName = harnessEventByCommand[command] ?? assertHookEvent(String(flags.event));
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
        //
        // G173: the same is true of an UNGOVERNED EXTERNAL name (a direct `mcp__*` connector
        // call). The old condition covered only native primitives, so an external MCP name fell
        // through to the raw evaluateHookEvent path and was catalog-miss-BLOCKED here — while the
        // installed harness applied the active mode posture and downgraded that ordinary case to
        // advisory-allow under yolo. The two paths disagreed on exactly that case. Classify first,
        // then take the posture-aware decision for native AND ungoverned-external; a real
        // hub-catalog PreToolUse still falls through to the governed policy read below, unchanged.
        // PermissionRequest is render-only, so its governed result must return directly from this
        // classifier instead of entering the generic hook recorder.
        if ((command === "hook-pretool" || command === "hook-permission-request") && toolName) {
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
          // Under an advisory posture the decision arrives as `advisory-allow`, carrying the
          // recommendation it downgraded — so check both the live and the recommended category.
          const ungovernedExternal =
            decision.category === "ungoverned-external" || decision.recommendedCategory === "ungoverned-external";
          // A terminal policy/user denial must also return through the posture classifier for
          // PreToolUse. PermissionRequest must do the same for every governed category: the generic
          // evaluator treats that event as a record and persists a second audit for a decision that
          // PreToolUse already owns.
          const terminalGovernedBlock = decision.category === "governed-block";
          const governedPermissionRequest =
            command === "hook-permission-request" &&
            (decision.category === "governed-allow" || decision.category === "governed-needs-approval");
          const advisoryGovernedPermissionRequest =
            command === "hook-permission-request" &&
            decision.category === "advisory-allow" &&
            (decision.recommendedCategory === "governed-block" ||
              decision.recommendedCategory === "governed-needs-approval");
          const canonicalGovernedDecision = terminalGovernedBlock || governedPermissionRequest;
          if (
            isAgentNativeLocalTool(toolName) ||
            ungovernedExternal ||
            decision.category === "host-native-allow" ||
            canonicalGovernedDecision ||
            advisoryGovernedPermissionRequest
          ) {
            // PermissionRequest reuses the PreToolUse decision solely to answer Codex's native
            // prompt. Persisting it here would append a second PreToolUse receipt/event for the
            // same call; the installed --harness path is intentionally render-only as well.
            if (decision.persist && command === "hook-pretool") {
              await this.persistHarnessDecision(decision);
            }
            const mappedDecision = decision.permission === "deny" ? "block" : decision.permission === "ask" ? "needs_approval" : "allow";
            return {
              decision: mappedDecision,
              reason: decision.reason,
              category: decision.category,
              surface,
              toolName,
              ...(canonicalGovernedDecision
                ? { requiredAction: decision.requiredAction, advisory: false }
                : { requiredAction: decision.requiredAction, advisory: true })
            };
          }
        }

        const loadedSkillNames = flags.loadedSkill ? String(flags.loadedSkill).split(",").map((item) => item.trim()).filter(Boolean) : undefined;
        const usedCitationIds = flags.usedCitationIds ? String(flags.usedCitationIds).split(",").map((item) => item.trim()).filter(Boolean) : undefined;
        const skillOutcomes = flags.skillOutcomes ? validateSkillOutcomes(parseMaybeJson(String(flags.skillOutcomes))) : undefined;
        const hookSurface = assertSurface(String(flags.surface));
        const hookSessionId = resolveSessionId(flags.session);
        const genuineSessionEnd = command === "hook-session-end";
        if (genuineSessionEnd && hookSurface !== "codex") {
          throw new Error("hook-session-end is Codex-only; pass --surface codex.");
        }
        if (genuineSessionEnd && !hookSessionId) {
          throw new Error("hook-session-end requires --session with the Codex session id.");
        }
        const sessionlessOutcomes = resolveSessionlessSkillOutcomes({
          eventName,
          skillOutcomes,
          sessionId: hookSessionId,
          transport: "cli"
        });
        if (!sessionlessOutcomes.ok) throw new Error(sessionlessOutcomes.remediation);
        // skills.continuous-learning.v1 D7: the skill-outcomes reminder and the opportunistic Skill
        // Forge aggregation (+ cross-actor recommendations) now live in the shared closeout spine
        // (persistHookEvaluationOnHostStore) so the CLI and MCP surfaces run them identically. Both
        // results are stamped on the evaluation and ride through `rest` below (transport picks the
        // reminder's call form); the spine gates both on eventName === "Stop".

        // The closeout id is derived from the SESSION, not from which verb asked for the closeout.
        // `hub hook-stop --json` is the closeout the agent contract (and every fleet lane brief)
        // tells an agent to run, and on codex it does a complete genuine closeout — so keying the
        // id on `hook-session-end` alone let the documented agent closeout and Codex's own
        // SessionEnd both run in full for one session: two Skill Forge receipts, two reflection
        // lanes, duplicate outcome/attribution rows. Nothing linked them, because the checkpoint
        // idempotency key is itself derived from the event id.
        //
        // Sharing the id makes the pair one closeout unit. A sessionless closeout (fleet lanes with
        // no session scope) keeps a random id and still closes out — it has no session to collapse.
        //
        // Only a Stop may hold the slot (`hook-session-end` maps to Stop too). The id is derived from
        // the session alone, so without the event gate ANY codex hook event carrying the session id
        // (a PostToolUse, a SubagentStop) was persisted under it: the real `hub hook-stop` then hit
        // the "first closeout wins" short circuit below and no-oped, and a tool event arriving after
        // the closeout was swallowed as a replay instead of being recorded.
        const sessionCloseoutEventId = eventName === "Stop" && hookSurface === "codex" && hookSessionId
          ? codexSessionCloseoutEventId({
              workspaceId,
              projectId,
              actorId,
              sessionId: hookSessionId,
              surface: hookSurface
            })
          : undefined;
        const priorCloseout = sessionCloseoutEventId
          ? runtimeStore.snapshot().hookEvents.find((event) => event.id === sessionCloseoutEventId)
          : undefined;
        // The declared verdict picks the closeout slot, so it is validated before the replay check.
        // "Could not rate" outranks "no skill", as in the evaluation.
        const declaredNoSkillReason = flags.noSkillReason ? assertDeclaredNoSkillReason(String(flags.noSkillReason)) : undefined;
        const declaredCloseoutUnavailable = flags.skillCloseoutUnavailable
          ? assertSkillCloseoutUnavailableClaim({
              code: String(flags.skillCloseoutUnavailable),
              sessionId: hookSessionId,
              sessionIdSource: resolveSessionIdentity(flags.session, process.env, flagWasProvided("session")).source
            })
          : undefined;
        const declaredVerdict: CodexDeclaredCloseoutVerdict | undefined = declaredCloseoutUnavailable
          ? { kind: "unavailable", code: declaredCloseoutUnavailable }
          : declaredNoSkillReason ? { kind: "no-skill", reason: declaredNoSkillReason } : undefined;
        const closeoutEventId = codexVerdictCloseoutEventId({
          workspaceId,
          projectId,
          actorId,
          sessionId: hookSessionId,
          surface: hookSurface,
          sessionCloseoutEventId,
          priorCloseout,
          verdict: genuineSessionEnd ? undefined : declaredVerdict
        });
        const persistedCloseout = closeoutEventId
          ? runtimeStore.snapshot().hookEvents.find((event) => event.id === closeoutEventId)
          : undefined;
        // Repeat the same closeout idempotently. A later explicit, different verdict gets a
        // deterministic checkpoint id, while SessionEnd still collapses against the first slot.
        if (persistedCloseout) {
          return {
            decision: "record",
            reason: genuineSessionEnd
              ? "Codex SessionEnd replayed; the genuine closeout is already persisted."
              : "Session closeout already persisted for this session; not closing out twice.",
            replayed: true,
            eventId: closeoutEventId,
            lifecycleKind: "session.closeout"
          };
        }
        const hookEvaluationInput = {
          workspaceId,
          projectId,
          actorId,
          surface: hookSurface,
          sessionId: hookSessionId,
          runId: flags.runId ? String(flags.runId) : undefined,
          eventName,
          task: flags.task ? String(flags.task) : undefined,
          taskHint: flags.taskHint ? String(flags.taskHint) : undefined,
          goalId: goalIdFromFlag(flags.goal),
          sessionIntent: sessionIntentFromFlag(flags.intent),
          toolName,
          toolInput: hookToolInput,
          toolOutput: hookToolOutput,
          usedCitationIds,
          retrievalReceiptId: flags.retrievalReceipt ? String(flags.retrievalReceipt) : undefined,
          approvalId: flags.approvalId ? String(flags.approvalId) : undefined,
          loadedSkillNames,
          skillOutcomes,
          // hub-tool-issue 47584369: `hook-stop --noSkillReason "<reason>"` (the form the fleet
          // sessionless closeout brief hands out) parsed the flag and then dropped it, so the
          // closeout recorded the evaluator's generic "no repeatable workflow" line instead of the
          // caller's sentence. Thread it: the agent owns the judgement, the hub records it verbatim.
          // skr-p0-0905 SKR-2: the floor keeps `--noSkillReason` a real verdict ("nothing", "n/a")
          // and points an unratable lane at --skillCloseoutUnavailable instead.
          noSkillReason: declaredNoSkillReason,
          // The claim is checked against the scope the caller ASSERTED: `no_session_scope` next to an
          // explicit --session (or SERAI_SESSION_ID) is a contradiction, and accepting it would make
          // the cheapest closeout (fixed token, no ledger row, counted nowhere) also the least
          // visible one. The carrier matters: a codex lane always inherits CODEX_THREAD_ID and
          // Claude Code always exports CLAUDE_CODE_SESSION_ID, so an `env-host` id must NOT reject
          // the exact command the sessionless fleet brief hands every lane.
          skillCloseoutUnavailable: declaredCloseoutUnavailable,
          // Subagent lifecycle context (hook-subagent-start/stop); ignored by other events.
          fanOutGroupId: flags.fanOutGroupId ? String(flags.fanOutGroupId) : undefined,
          subagentSessionId: flags.subagentSessionId ? String(flags.subagentSessionId) : undefined,
          // CD-32: the evaluator keys the declared-verdict Forge receipt on the id this closeout is
          // persisted under, so it has to know that id before it evaluates, not after.
          ...(closeoutEventId ? { closeoutEventId } : {})
        } satisfies HookEvaluationInput;
        const hookSnapshot = runtimeStore.snapshot();
        const executionPlan = planHookEvaluation(hookSnapshot, hookEvaluationInput);
        const resolvedTuning = executionPlan.tuningNeed.kind === "consume"
          ? await resolveWorkspaceTuning(runtimeStore, workspaceId)
          : undefined;
        const executionContext = createHookExecutionContext(executionPlan, resolvedTuning);
        const executionTuning = executionContext.tuning.kind === "resolved"
          ? executionContext.tuning.value
          : undefined;
        const tunedHookInput = executionTuning
          ? { ...hookEvaluationInput, tuning: executionTuning }
          : hookEvaluationInput;
        const benchCollector = await newBenchTraceCollector(workspaceId, {
          tuningProvenance: executionTuning
            ? { kind: "consumed", tuningVersion: executionTuning.tuningVersion }
            : { kind: "not-consumed" },
          sessionRef: hookSessionId
        });
        // W0.3: the arm decision (eligible events, query text, lexical-only boots) is shared with
        // the installed harness hook path via resolveSkillHintArmRequest — the two evaluators must
        // not drift on it. actorId is threaded so the audience filter fails CLOSED (fix 4).
        const hookSkillHintArm = resolveSkillHintArmRequest({
          eventName,
          task: flags.task ? String(flags.task) : undefined,
          taskHint: flags.taskHint ? String(flags.taskHint) : undefined
        });
        // W0.3 G0: the off-switch (`skillForge.annHintArmEnabled`, default 0) is consulted through
        // the same core helper the installed harness path uses, and only once the free provider env
        // gate has passed — so an unconfigured host keeps the more specific `skipped-no-provider`
        // label. This verb is an explicit invocation, not a wire hook, so the tuning read stays on
        // every eligible event exactly as before (the budget knobs are reported either way).
        const hookArmProviderReady = hookSkillHintArm.eligible && remoteSkillHintEmbeddingEnabled();
        const hookArmTuning = hookSkillHintArm.eligible ? executionTuning : undefined;
        const hookHintPlan = hookSkillHintArm.eligible
          ? await resolveSkillHintPlan({
              store: runtimeStore,
              workspaceId,
              projectId,
              actorId,
              ...(hookSkillHintArm.task ? { task: hookSkillHintArm.task } : {}),
              ...(hookSkillHintArm.lexicalOnly ? { lexicalOnly: true } : {}),
              ...(hookArmProviderReady ? { annArmEnabled: skillHintAnnArmEnabled(hookArmTuning) } : {}),
              tuning: hookArmTuning,
              sessionEvents: runtimeStore.snapshot().hookEvents,
              ...(eventName === "UserPromptSubmit" && hookSessionId ? {
                sessionScope: {
                  workspaceId,
                  projectId,
                  sessionId: hookSessionId,
                  actorId,
                  surface: hookSurface
                }
              } : {})
            })
          : undefined;
        // LOAD-REGRESSION-0925 F2 — see the twin in harness-hook-core.ts: the manual closeout on a
        // lagging store (the local mirror) unions this session's unsynced rows, and fails closed.
        // UserPromptSubmit mints native load rows too (review F3): only its ledger dedupe reads it.
        const sessionRowsOverlay = eventName === "Stop" || eventName === "PreCompact" || eventName === "UserPromptSubmit"
          ? readSessionCloseoutOverlayOnStore(runtimeStore, { workspaceId, sessionId: hookSessionId })
          : undefined;
        const sessionCloseoutOverlay = eventName === "Stop" || eventName === "PreCompact" ? sessionRowsOverlay : undefined;
        const overlaidEvaluation = skillOutcomes && (eventName === "Stop" || eventName === "PreCompact")
          ? evaluateHookWithLocalSkillOutcomeOverlay({
              dataset: runtimeStore.snapshot(),
              hookInput: tunedHookInput,
              homeDir: flags.homeDir ? String(flags.homeDir) : homedir(),
              repoRoot: flags.projectRoot ? String(flags.projectRoot) : process.cwd(),
              ...(sessionCloseoutOverlay ? { hookOptions: { sessionCloseoutOverlay } } : {}),
              // SKR-6 adoption call site — see the twin in harness-hook-core.ts.
              store: runtimeStore,
              benchTrace: benchCollector
            })
          : undefined;
        let evaluation: HookEvaluation;
        if (overlaidEvaluation) {
          evaluation = overlaidEvaluation;
        } else {
          // A14 parity: the generic/manual hook dispatch supplies the same bounded, fail-open
          // adoption authority counts as the installed SessionStart paths, so this route cannot
          // silently regress the banner into a measurement gap.
          const hubAdoptionNow = eventName === "SessionStart" ? new Date() : undefined;
          const windowAuthorityCounts = hubAdoptionNow
            ? await resolveSessionStartHubAdoptionWindowAuthorityCounts(runtimeStore, { workspaceId, projectId }, { now: hubAdoptionNow })
            : undefined;
          evaluation = await evaluateHookWithExternalAntiPatterns(
            tunedHookInput,
            benchCollector,
            {
              ...(hookHintPlan?.skillHintAnnCandidates.length ? { skillHintAnnCandidates: hookHintPlan.skillHintAnnCandidates } : {}),
              plan: executionPlan,
              ...(hubAdoptionNow ? { hubAdoptionNow } : {}),
              ...(windowAuthorityCounts ? { windowAuthorityCounts } : {}),
              ...(sessionCloseoutOverlay ? { sessionCloseoutOverlay } : {})
            }
          );
        }
        // Stamp the shared id on BOTH verbs' closeouts, not just the genuine one — otherwise a
        // hook-stop closeout persists under a random id, the next call cannot find it, and the
        // pair de-duplicates against nothing. `genuineSessionEnd` stays honest about WHICH signal
        // produced the row, so a later real SessionEnd can tell a provisional closeout from its own
        // and supersede it.
        if (closeoutEventId) {
          evaluation.event.id = closeoutEventId;
          evaluation.event.metadata = {
            ...(evaluation.event.metadata ?? {}),
            lifecycleKind: "session.closeout",
            ...(genuineSessionEnd ? { genuineSessionEnd: true } : {}),
            // Which verdict this slot holds, so a later turn can tell a retry from a new verdict.
            ...(declaredVerdict
              ? { [CODEX_DECLARED_CLOSEOUT_VERDICT_METADATA_KEY]: codexDeclaredCloseoutVerdictDigest(declaredVerdict) }
              : {})
          };
        }
        if (hookHintPlan) evaluation = stampSkillHintPlanTelemetryOnHookEvaluation(evaluation, hookHintPlan.telemetry);
        // Generic hook-event SessionStart (no --harness renderer) cannot observe whether the host
        // presented the selected hints: leave the selection unclassified instead of asserting an
        // all-dropped delivery, which would lie AND strip the hints from the response the host uses.
        enqueueFailureSearchSignatureBestEffort(tunedHookInput, flags.projectRoot ? String(flags.projectRoot) : process.cwd());
        // Manual `hub hook-stop --json` lives in this inline dispatch branch (the
        // extracted session handler currently owns only hook-postcompact). Resolve
        // the same bounded point-read evidence as the installed wire hook before
        // the shared closeout spine decides whether the session still owes ratings.
        const sessionCloseoutSignals = eventName === "Stop"
          ? await readSessionCloseoutSignalsOnStore(runtimeStore, {
              workspaceId,
              sessionId: hookSessionId
            })
          : undefined;
        persistHookEvaluationOnHostStore({
          store: runtimeStore,
          evaluation,
          workspaceId,
          projectId,
          actorId,
          surface: hookSurface,
          sessionId: hookSessionId,
          sessionCloseoutSignals,
          sessionCloseoutOverlay: sessionRowsOverlay,
          runId: flags.runId ? String(flags.runId) : undefined,
          toolName,
          materializeWarRoom: true,
          transport: "cli",
          loadedSkillNames,
          skillOutcomes,
          genuineSessionEnd,
          tuning: executionTuning,
          onSkillForgeObservation: (observation) => this.persistSkillForgeObservation(observation),
          onSkillReflectionLane: await loadSkillReflectionHandler(evaluation)
        });
        // Persist and flush retrieval artifacts before any trace can reference their receipt id.
        await flushRuntimeStore();
        await persistBenchTraces(benchCollector);
        // P5.R6 (host cadence): opt-in auto-snapshot of the active run on PreCompact, even if the
        // agent never asks. The PURE aggregator createCompactionArtifactOnStore does the redaction;
        // the cadence lives here in the host hook — packages/core stays a passive library (no poller).
        let autoArtifact: ReturnType<typeof runtimeStore.createCompactionArtifact> | undefined;
        if (flags.autoArtifact && eventName === "PreCompact" && flags.runId) {
          const runId = String(flags.runId);
          const snapshot = runtimeStore.snapshot();
          const recentEventIds = snapshot.runEvents
            .filter((event) => event.runId === runId)
            .slice(-25)
            .map((event) => event.id);
          const sourceReceiptIds = [evaluation.receipt?.id].filter((id): id is string => Boolean(id));
          try {
            autoArtifact = runtimeStore.createCompactionArtifact({
              workspaceId,
              projectId,
              actorId,
              surface: assertSurface(String(flags.surface)),
              kind: "run-summary",
              title: "Pre-compaction snapshot",
              summary: evaluation.reason,
              runId,
              sourceRunId: runId,
              sourceReceiptIds,
              sourceEventIds: recentEventIds
            });
          } catch {
            // No source receipts to snapshot yet — skip silently; the hook must never fail on this.
          }
        }
        // skillOutcomesReminder + opportunisticSkillForgeAggregation are stamped on the evaluation by
        // the shared closeout spine, so they ride through `rest` — no per-surface assignment needed.
        const { context: _context, contextArtifacts: _contextArtifacts, ...rest } = evaluation;
        const baseResponse = eventName === "Stop" && flags.verbose !== true
          ? (await import("./handlers/session.js")).compactHookStopEvaluation(evaluation)
          : rest;
        const response: Record<string, unknown> = autoArtifact
          ? { ...baseResponse, autoArtifact }
          : baseResponse;
        return response;
      }

      case "encryption":
        return (await import("./handlers/encryption.js")).handleEncryptionCommand({ runtimeStore, workspaceId, projectId });

      case "encrypt": {
        return (await import("./handlers/encryption.js")).handleEncryptCommand({ flags, runtimeStore, workspaceId, projectId, actorId });
      }

      case "decrypt": {
        return await (await import("./handlers/encryption.js")).handleDecryptCommand({ flags, invokeGovernedCliTool });
      }

      case "join": {
        const home = flags.homeDir ? String(flags.homeDir) : homedir();
        const requestedProjectRoot = flags.projectRoot ? String(flags.projectRoot) : defaultProjectRoot();
        const projectRoot = findGitRoot(requestedProjectRoot);
        if (!projectRoot) {
          throw new Error("`hub join` requires a git repository so .serai/config.json has an unambiguous authority boundary. Run `git init` first, then retry.");
        }
        const requestedSurface = assertOnboardSurface(String(flags.surface ?? "codex"));
        const codeOrUrl = positionalAfterVerb(this.argv, command);
        if (!codeOrUrl) throw new Error("Usage: hub join <code-or-url>");
        return await (await import("./handlers/join.js")).handleJoinCommand({
          codeOrUrl,
          homeDir: home,
          ...flowlyPaths,
          projectRoot,
          repoRoot: flags.repoRoot ? String(flags.repoRoot) : defaultRepoRoot(),
          requestedSurface,
          allowTransientPaths: process.env.SERAI_RUNTIME_MODE === "demo",
          ensureEnrollment: async (surface) => this.ensureAgentEnrollment({
            home,
            surface,
            surfaces: [surface],
            force: false
          }),
          hasSessionStartReceipt: async (receiptScope) => {
            try {
              await hydrateRuntimeStore(
                { workspaceId: receiptScope.workspaceId, projectId: receiptScope.projectId },
                {
                  sections: ["kernel", "receipts"],
                  ...(machineOutput ? { quietDegrade: true } : {})
                }
              );
            } catch {
              // The consume response remains authoritative for enrollment/binding.
              // A refresh miss simply means this run cannot yet prove ready.
            }
            return hasGovernedSessionStartReceipt(runtimeStore.snapshot().receipts, receiptScope);
          }
        });
      }

      case "connect": {
        // Fail closed before any write or read: an unusable HERMES_HOME is an error here, never a
        // silently skipped surface or a fallback to ~/.hermes (issue #249).
        if (flowlyPaths.hermesHome) validateHermesHomeSelection(flowlyPaths.hermesHome);
        const home = flags.homeDir ? String(flags.homeDir) : homedir();
        const repoRoot = flags.repoRoot ? String(flags.repoRoot) : defaultRepoRoot();
        // Project activation is always rooted at the nearest git repository.
        // `repoRoot` remains the canonical skill source checkout.
        const requestedProjectRoot = flags.projectRoot ? String(flags.projectRoot) : defaultProjectRoot();
        const nearestGitRoot = findGitRoot(requestedProjectRoot);
        const connectGitRoot = nearestGitRoot ?? resolve(requestedProjectRoot);
        const projectRoot = flags.global === true ? resolve(requestedProjectRoot) : connectGitRoot;
        if (flags.never === true) {
          const never = applyConnectNever(connectGitRoot, home);
          return {
            mode: "never",
            repoRoot: never.root,
            marker: never.bypassMarker,
            bypassRegistry: never.bypassGrant?.registryPath,
            offeredPath: never.offeredPath,
            enrollmentSkipped: true,
            message: `Serai will stay silent in ${never.root} (.serai-bypass + owner grant in ${never.bypassGrant?.registryPath ?? "~/.serai/bypass.json"}).`
          };
        }
        if (flags.global !== true && !nearestGitRoot) {
          throw new Error("`hub connect` requires a git repository so .serai/config.json has an unambiguous authority boundary. Run `git init` first, then retry.");
        }
        const surfacesArg = flags.surfaces
          ? String(flags.surfaces)
          : surfaceFlagWasProvided()
            ? String(flags.surface)
            : undefined;
        // SKR-9 / P1.5: an explicit --skillLayout wins for this run; otherwise the machine keeps
        // whatever it already installed under (default `flat`), so an unrelated connect never
        // silently re-shapes a home.
        const requestedSkillLayout = assertSkillLayoutAvailable(flags.skillLayout ? parseSkillLayout(String(flags.skillLayout)) : undefined);
        const plan = planConnect({
          homeDir: home,
          ...flowlyPaths,
          repoRoot,
          projectRoot,
          surfaces: surfacesArg,
          force: flags.force === true,
          skillLayout: requestedSkillLayout
        });
        // D6 mirror-on-connect: the seat-private local-skill mirror pass. Plan-by-default like the
        // rest of connect — the dry run shows exactly which local skills would be staged (consent),
        // and the apply path below runs the mirror unless --no-skill-import opts out.
        const skillMirrorPlan = planConnectSkillMirror({ homeDir: home, ...flowlyPaths, disabled: flags.noSkillImport === true });

        if (flags.dryRun === true) {
          return { mode: "plan", ...plan, skillMirror: skillMirrorPlan, cliCommand: inspectHubCommandAvailability(home) };
        }

        // Agent-first enrollment: mint (or recover) the durable agent token + a one-time
        // claim code BEFORE we plant skills or wire hooks. The token persists past the
        // claim, so multi-surface connects on the same machine reuse the same identity.
        const primarySurface = plan.surfaces[0] ?? "codex";
        const enrollment = await this.ensureAgentEnrollment({
          home,
          surface: primarySurface,
          surfaces: plan.surfaces,
          force: flags.force === true
        });
        const connectWorkspaceId = enrollment.workspaceId;
        const connectActorId = enrollment.agentId;
        // Enrollment authenticates workspace + actor only. Load workspace project
        // metadata without accepting the enrollment's historical projectId.
        await hydrateRuntimeStore(
          { workspaceId: connectWorkspaceId },
          {
            sections: hydrationSectionsForCliCommand("connect"),
            ...(machineOutput ? { quietDegrade: true } : {})
          }
        );
        const enrolledActor = runtimeStore.snapshot().actors.find(
          (item) => item.workspaceId === connectWorkspaceId && item.id === connectActorId
        );
        let actorPromotedToWorkspace = false;
        if (enrolledActor?.projectId) {
          const connectToken = readAgentConfig(home, primarySurface)?.token || process.env.SERAI_AGENT_TOKEN?.trim();
          if (!connectToken) throw new Error("Enrollment scope transition requires the durable agent token.");
          await promoteAgentEnrollmentScope(runtimeStore, {
            tokenHash: hashSecret(connectToken), workspaceId: connectWorkspaceId, actorId: connectActorId
          });
          actorPromotedToWorkspace = true;
        }

        let connectProjectId: string | undefined;
        let projectSelection: HubInitResult | undefined;
        if (flags.global !== true) {
          const bindingPath = join(projectRoot, ".serai", "config.json");
          const existingBinding = readHubInitConfig(bindingPath);
          const explicitProject = projectFlagWasProvided() ? String(flags.project) : undefined;
          const bindingWorkspaceChanged = Boolean(
            existingBinding?.workspace && existingBinding.workspace !== connectWorkspaceId
          );
          if (existingBinding) {
            const existingProject = runtimeStore.snapshot().projects.find(
              (item) => item.workspaceId === connectWorkspaceId && item.id === existingBinding.project
            );
            if (!bindingWorkspaceChanged && !existingProject && flags.force !== true) {
              throw new Error(
                `Repo binding ${connectWorkspaceId}/${existingBinding.project} is stale or unavailable. ` +
                "Run `hub init --force` to select a live project, then re-run `hub connect`."
              );
            }
            if (!bindingWorkspaceChanged && explicitProject && explicitProject !== existingBinding.project && flags.force !== true) {
              throw new Error(
                `Repo is already bound to ${existingBinding.project}; refusing to replace it with ${explicitProject}. ` +
                "Run `hub init --force --project <id>` first when an intentional rebind is required."
              );
            }
            if (bindingWorkspaceChanged || !existingProject || (explicitProject && explicitProject !== existingBinding.project)) {
              projectSelection = await this.runHubInit({
                cwd: projectRoot,
                homeDir: home,
                workspaceId: connectWorkspaceId,
                actorId: connectActorId,
                force: true,
                global: false,
                projectOverride: explicitProject,
                projectName: flags.name ? String(flags.name) : undefined
              });
              connectProjectId = projectSelection.project.id;
            } else {
              connectProjectId = existingBinding.project;
            }
          } else {
            projectSelection = await this.runHubInit({
              cwd: projectRoot,
              homeDir: home,
              workspaceId: connectWorkspaceId,
              actorId: connectActorId,
              force: false,
              global: false,
              projectOverride: explicitProject,
              projectName: flags.name ? String(flags.name) : undefined
            });
            connectProjectId = projectSelection.project.id;
          }
        }

        const persistedRepoBinding = applyConnectRepoBinding({
          projectRoot,
          global: flags.global === true,
          workspaceId: connectWorkspaceId,
          projectId: connectProjectId,
          ...(enrollment.backend === "sqlite" ? { localStore: { mode: "sqlite" as const } } : {})
        });
        // #235: harness hooks launched outside this shell (Dock, Finder) inherit no store env.
        // Record a local store on each wired surface's own identity file, scoped to the workspace
        // just bound; a hosted store drops any earlier record so it can never shadow the backend.
        recordScopedLocalStore(
          home,
          plan.surfaces,
          (enrollment.backend === "sqlite" || enrollment.backend === "jsonl") && enrollment.storePath
            ? { mode: enrollment.backend, path: resolve(enrollment.storePath), workspaceId: connectWorkspaceId }
            : undefined
        );
        const repoBinding = projectSelection && persistedRepoBinding.action === "skip-unchanged"
          ? { ...persistedRepoBinding, action: "write" as const }
          : persistedRepoBinding;

        // Persist the layout BEFORE the copy so a crash mid-install leaves doctor able to name
        // the shape the installer was aiming for, rather than reporting the old one as correct.
        if (requestedSkillLayout) writeSkillLayout(home, requestedSkillLayout);
        const appliedSurfaces = plan.surfaces.map((surface) => {
          const onboardPlan = planOnboard({
            surface,
            homeDir: home,
            ...flowlyPaths,
            repoRoot,
            force: flags.force === true,
            skillLayout: plan.skillLayout
          });
          return applyOnboardPlan(onboardPlan);
        });
        // Hermes global wiring carries identity only. Runtime payload cwd and
        // repo config resolve workspace/project for every hook fire.
        const hermesActor = runtimeStore.snapshot().actors.find(
          (item) =>
            item.workspaceId === connectWorkspaceId &&
            item.surface === "hermes" &&
            (!connectProjectId || !item.projectId || item.projectId === connectProjectId)
        );
        const configFiles = applyConnectConfigs(
          home,
          plan.surfaces,
          {
            actorId: hermesActor?.id ?? connectActorId,
            enforcement: parseEnforcementMode(process.env.SERAI_ENFORCEMENT) ?? "binding"
          },
          { allowTransientPaths: process.env.SERAI_RUNTIME_MODE === "demo", ...flowlyPaths }
        );
        const memoryBlocks = applyConnectMemoryBlocks(
          home,
          projectRoot,
          plan.surfaces,
          repoRoot,
          { includeProjectTargets: flags.global !== true, hermesHome: flowlyPaths.hermesHome }
        );
        // Ensure the local-first hook cache is gitignored so snapshot/outbox/sync-state
        // never get committed (the committed surface stays .serai/config.json). Project
        // bindings only — a --global connect plants no in-repo cache. The entry is
        // derived from the *resolved* cache dir so a SERAI_CACHE_DIR override pointing at
        // an in-repo path is ignored too (falls back to the default when out-of-tree).
        const cacheGitignore = flags.global === true
          ? undefined
          : ensureSeraiCacheGitignore(
              connectGitRoot,
              cacheGitignoreEntry(connectGitRoot, resolveSeraiCacheDir(projectRoot))
            );
        const cliShims = ensureLocalHubShims(home, repoRoot, {
          allowTransientPaths: process.env.SERAI_RUNTIME_MODE === "demo"
        });
        const cliCommand = inspectHubCommandAvailability(home);
        const contextSources = flags.global === true
          ? []
          : plan.contextSources.map((source) => ({
              candidate: source,
              ...registerConnectContextSource({
                source,
                workspaceId: connectWorkspaceId,
                projectId: connectProjectId,
                actorId: connectActorId
              })
            }));
        const verification = plan.surfaces.map((surface) => {
          const actorForSurface = runtimeStore.snapshot().actors.find(
            (item) => item.workspaceId === connectWorkspaceId && item.surface === surface && (!connectProjectId || !item.projectId || item.projectId === connectProjectId)
          );
          const surfaceActorId = actorForSurface?.id ?? connectActorId;
          return verifyConnectSurfaceContext({
            workspaceId: connectWorkspaceId,
            projectId: connectProjectId,
            actorId: surfaceActorId,
            actorFound: Boolean(actorForSurface),
            surface: assertSurface(surface),
            enrollmentClaimed: enrollment.claimed === true || enrollment.enrollmentStatus === "claimed"
          });
        });

        // Stamp the harness baseline from the now-on-disk bytes so `hub update` /
        // `hub doctor` have a provenance record on the next run. Non-destructive and
        // best-effort: a stamp failure must never fail a connect.
        try {
          stampBaseline({
            homeDir: home,
            ...flowlyPaths,
            repoRoot,
            projectRoot,
            surfaces: plan.surfaces,
            nowMs: Date.now(),
            hubUrl: (readAgentConfig(home) ?? listAgentConfigs(home)[0]?.config)?.hubUrl ?? defaultHubUrl()
          });
        } catch { /* best-effort baseline stamp */ }

        const restart = {
          required:
            appliedSurfaces.some((surface) => surface.written.length > 0) ||
            configFiles.some((file) => file.action === "write") ||
            memoryBlocks.some((block) => block.action !== "skip-unchanged") ||
            repoBinding.action === "write",
          hints: plan.surfaces.map((surface) => ({ surface, hint: restartHint(surface) }))
        };

        // D6 mirror-on-connect: stage the user's local skills as seat-private hub candidates (origin
        // imported, secrets extracted). Serai's own hub-provided skills are excluded. Best-effort —
        // a mirror failure must never fail an otherwise-successful connect. Idempotent on re-connect
        // (sync ledger + dedup suppress already-mirrored skills). Skipped entirely by --no-skill-import.
        let skillMirror: unknown = { ...skillMirrorPlan, applied: false as const };
        try {
          const mirrorResult = await runConnectSkillMirror({
            workspaceId: connectWorkspaceId,
            projectId: connectProjectId,
            actorId: connectActorId,
            homeDir: home,
            ...flowlyPaths,
            apply: true,
            disabled: flags.noSkillImport === true
          });
          skillMirror = mirrorResult.skipped
            ? { ...skillMirrorPlan, applied: false as const }
            : { consent: skillMirrorPlan.consent, count: skillMirrorPlan.count, applied: true as const, result: mirrorResult };
        } catch (error) {
          skillMirror = { ...skillMirrorPlan, applied: false as const, error: (error as Error).message };
        }

        const connectHygiene = applyConnectSuccessHygiene(connectGitRoot, home);
        const primaryWiring = inspectWiring(home, [primarySurface], {
          ...flowlyPaths,
          cwd: projectRoot,
          repoRoot: projectRoot,
          allowTransientPaths: process.env.SERAI_RUNTIME_MODE === "demo"
        }).surfaces[0];
        const primaryMissing = primaryWiring?.missing ?? ["surface-wiring"];
        const connectEnrollment = runtimeStore.snapshot().agentEnrollments.find(
          (item) => item.agentId === connectActorId
        );
        const connectState = resolveConnectState({
          surface: primarySurface,
          claimed: enrollment.claimed === true || enrollment.enrollmentStatus === "claimed",
          claimRequired: isHostedEnrollmentBackend(runtimeStore.capabilities.backendKind),
          wiringComplete: primaryMissing.filter((name) => !HOOK_TRUST_CHECK_NAMES.has(name)).length === 0,
          restartRequired: restart.required,
          hooksUntrusted: primaryWiring?.hooksUntrusted === true || primaryMissing.some((name) => HOOK_TRUST_CHECK_NAMES.has(name)),
          hasSessionStartReceipt: hasGovernedSessionStartReceipt(runtimeStore.snapshot().receipts, {
            workspaceId: connectWorkspaceId,
            projectId: connectProjectId,
            actorId: connectActorId,
            surface: primarySurface,
            after: connectEnrollment?.claimedAt
          }),
          claimAction: {
            label: "Claim this agent",
            instruction: "Complete the one-time workspace claim shown by hub connect."
          }
        });

        return {
          mode: "apply",
          ...plan,
          restart,
          enrollment,
          skillMirror,
          cliCommand,
          workspaceId: connectWorkspaceId,
          projectId: connectProjectId,
          scope: { workspaceId: connectWorkspaceId, projectId: connectProjectId },
          actorScope: { projectNeutral: true, promoted: actorPromotedToWorkspace },
          connectState,
          projectSelection,
          applied: {
            surfaces: appliedSurfaces,
            configFiles,
            memoryBlocks,
            repoBinding,
            connectHygiene,
            cacheGitignore,
            cliShims,
            contextSources,
            verification
          }
        };
      }

      case "init": {
        const cwd = flags.projectRoot ? String(flags.projectRoot) : defaultProjectRoot();
        const home = flags.homeDir ? String(flags.homeDir) : homedir();
        return this.runHubInit({
          cwd,
          homeDir: home,
          workspaceId,
          actorId,
          force: flags.force === true,
          global: flags.global === true,
          projectOverride: projectFlagWasProvided() ? String(flags.project) : undefined,
          projectName: flags.name ? String(flags.name) : undefined
        });
      }

      case "disconnect": {
        // Fail closed before any write or read: an unusable HERMES_HOME is an error here, never a
        // silently skipped surface or a fallback to ~/.hermes (issue #249).
        if (flowlyPaths.hermesHome) validateHermesHomeSelection(flowlyPaths.hermesHome);
        const home = flags.homeDir ? String(flags.homeDir) : homedir();
        const projectRoot = flags.projectRoot ? String(flags.projectRoot) : defaultProjectRoot();
        const surfacesArg = flags.surfaces
          ? String(flags.surfaces)
          : surfaceFlagWasProvided()
            ? String(flags.surface)
            : undefined;
        const disconnectResult = await this.runHubDisconnect({
          ...flowlyPaths,
          home,
          repoRoot: projectRoot,
          global: flags.global === true,
          surfacesArg,
          workspaceId,
          projectId,
          actorId,
          purge: flags.purge === true
        });
        // A revoke that failed left a live enrollment behind: the command did not do its job.
        if (disconnectResult.problem) process.exitCode = 1;
        // --purge returns the home to a pre-connect state, so drop the harness
        // baseline record too. Plain disconnect keeps it for a cheap reconnect.
        if (flags.purge === true) {
          const harnessRecordRemoved = removeInstalled(home);
          return { ...(disconnectResult as unknown as Record<string, unknown>), harnessRecordRemoved };
        }
        return disconnectResult;
      }

      case "doctor": {
        // Fail closed before any write or read: an unusable HERMES_HOME is an error here, never a
        // silently skipped surface or a fallback to ~/.hermes (issue #249).
        if (flowlyPaths.hermesHome) validateHermesHomeSelection(flowlyPaths.hermesHome);
        const home = flags.homeDir ? String(flags.homeDir) : homedir();
        const invokingOnboardSurface = onboardSurfaces.find(
          (surface) => surface === detectInvokingSurface()
        );
        const surfacesArg = flags.surfaces
          ? String(flags.surfaces)
          : surfaceFlagWasProvided()
            ? String(flags.surface)
            // AgentSurface is wider than the installable OnboardSurface domain.
            // A non-onboard runtime falls back to the installed-surface census.
            : invokingOnboardSurface;
        const targetSurfaces = parseConnectSurfaces(surfacesArg, detectOnboardSurfaces(home, flowlyPaths));
        const cwd = flags.projectRoot ? String(flags.projectRoot) : defaultProjectRoot();
        const repoBinding = resolveRepoBinding(cwd, home);
        const connected = repoBinding.state === "bound";
        const wiring = inspectWiring(home, targetSurfaces, {
          ...flowlyPaths,
          cwd,
          repoRoot: cwd,
          allowTransientPaths: process.env.SERAI_RUNTIME_MODE === "demo"
        });
        const harness = this.computeHarnessDoctor(home, targetSurfaces, defaultRepoRoot(), cwd, flowlyPaths);
        // "Installed" comes from the record OR from hooks on disk (see installedSurfaces): keyed
        // on the record alone, a home whose harness.json is missing or unreadable would report
        // its still-loaded stale hooks as a surface that was never connected.
        const installedSurfaces = new Set<string>(harness.installedSurfaces);
        const lenient = flags.lenient === true;
        if (!lenient && !harness.error) {
          const bySurface = new Map(harness.surfaces.map((entry) => [entry.surface, entry]));
          for (const surface of wiring.surfaces) {
            const drift = bySurface.get(surface.surface as OnboardSurface);
            const isInstalled = installedSurfaces.has(surface.surface);
            if (drift && !drift.current) {
              surface.wired = false;
              if (isInstalled) {
                surface.restartRequired = true;
              }
              for (const artifact of drift.staleArtifacts) surface.missing.push(`stale:${artifact}`);
              for (const artifact of drift.missing) surface.missing.push(`missing:${artifact}`);
              for (const artifact of drift.unmanaged) surface.missing.push(`drifted:${artifact}`);
              for (const artifact of drift.legacyLayout) surface.missing.push(`legacy-layout:${artifact}`);
              for (const artifact of drift.needsProvenance) surface.missing.push(`provenance:${artifact}`);
              for (const artifact of drift.duplicated) surface.missing.push(`duplicate:${artifact}`);
              // Harness drift NEVER outranks a wiring fix. An unwired home (no agent token,
              // no project binding) needs `hub connect` — `hub update` can neither mint a
              // token nor bind a repo, so overwriting it loops the operator. Only fill an
              // empty fix, or upgrade the generic update command to its drift-aware form.
              if (
                !surface.fix ||
                surface.fix === harnessUpdateCommand(surface.surface as OnboardSurface)
              ) {
                surface.fix = isInstalled && connected
                  ? harnessUpdateCommand(surface.surface as OnboardSurface, drift.unmanaged.length > 0 || drift.locallyModified.length > 0)
                  : `hub connect --surfaces ${surface.surface}`;
              }
            }
          }
          wiring.allWired = wiring.surfaces.every((surface) => surface.wired);
          wiring.restartRequired = wiring.surfaces.some((surface) => surface.restartRequired);
        }
        const cliCommand = inspectHubCommandAvailability(home);
        // HUBREV-P4: what SessionStart no longer injects (the harness self-update report per
        // surface, the Hermes pending outbox) and the real hook wall times, red when budgets blow.
        const hermesPendingOutbox = hermesPendingOutboxSummary(home, undefined, flowlyPaths);
        const sessionStartHousekeeping = {
          surfaces: readSessionStartHousekeeping(home),
          ...(hermesPendingOutbox ? { hermesPendingOutbox } : {})
        };
        // Operator notices stay out of every hook; loaded in the doctor arm only.
        const { buildDoctorNotices } = await import("./doctor-notices.js");
        const doctorNotices = buildDoctorNotices({
          env: process.env,
          cacheDir: resolveSeraiCacheDir(cwd),
          hookEvents: runtimeStore.snapshot().hookEvents,
          receipts: runtimeStore.snapshot().receipts,
          workspaceId,
          projectId,
          actorId,
          surfaces: targetSurfaces
        });
        const hookLatency = collectHookLatency({ projectRoot: findGitRoot(cwd) ?? cwd, homeDir: home });
        const syncHealth = (await import("./handlers/sync.js")).assessSyncHealth({ flags: { homeDir: home }, probeCaller: true, cwd });
        // W1-C: one `sync:` line per surface — the daemon's personal-tree watcher status and the
        // escalations waiting on a human. Attached as a check (so it renders for a WIRED surface
        // too) and as structured `skillSync`; deliberately NOT a `missing` entry, because a sync
        // escalation is not a wiring defect and must never flip `wired`.
        {
          const personalSkillRoot = skillsRootForSurface(home, "codex");
          const escalated = personalSkillRoot
            ? summarizeEscalatedPersonalSkillSync(runtimeStore.snapshot().skillSyncStates ?? [], {
              personalRoot: personalSkillRoot,
              workspaceId,
              projectId
            })
            : undefined;
          for (const surface of wiring.surfaces) {
            const skillSync = {
              watcher: syncHealth.daemon.skillWatch.status,
              escalated: escalated?.count ?? 0,
              ...(escalated?.oldestAt ? { oldestEscalatedAt: escalated.oldestAt } : {}),
              line: renderSurfaceSkillSyncLine({
                watcher: syncHealth.daemon.skillWatch.status,
                escalated: escalated?.count ?? 0,
                ...(escalated?.oldestAt ? { oldestEscalatedAt: escalated.oldestAt } : {})
              })
            };
            surface.skillSync = skillSync;
            // Revise round 1 (review MINOR-2): `ok` is ALWAYS true. Human doctor renders
            // `[${check.ok ? "x" : " "}]`, so an `ok: false` informational check printed
            // `[ ] skill-sync …` directly beneath a surface that also says `wired` — to the operator,
            // exactly the wiring defect this line must never look like. The escalation signal lives
            // in `surface.skillSync.escalated` (machine) and in the rendered detail (human);
            // INFORMATIONAL_CHECK_NAMES stays as the second guard on the `--deep` missing derivation.
            surface.checks.push({
              name: "skill-sync",
              ok: true,
              detail: skillSync.line
            });
          }
        }
        const processCensus = collectDoctorProcessCensus({
          homeDir: home,
          cwd,
          projectRoot: cwd,
          env: process.env
        });
        // `--reap` is the one doctor path that acts: SIGTERM only, each witness re-read at signal time.
        const doctorReap = flags.reap === true
          ? await (async () => {
            const { defaultDoctorReapDeps, reapOrphanBenchDaemons } = await import("./doctor-reap.js");
            return reapOrphanBenchDaemons(processCensus, await defaultDoctorReapDeps());
          })()
          : undefined;
        const hostResources = doctorHostResourcesFromTestEnv(process.env) ?? collectHostResourcePressure();
        const cliBundle = inspectHubCliBundle(defaultRepoRoot());
        const mcpLaunch = buildMcpLaunchBuildContract(
          mcpServerLaunchPlan(defaultRepoRoot()),
          cliBundle
        );
        const runtime = buildDoctorRuntimeReport({
          cliCurrent: cliBundle.current,
          launch: mcpLaunch,
          processCensus
        });
        // Lane-6 contract-drift: the gate VERDICT is scoped to the invoking surface — a healthy
        // codex seat must not be told to stop for a broken claude-code wiring. Cross-surface
        // data stays in the payload (scopeWiringReportToSurface demotes foreign issues to info).
        const invokingSurface = targetSurfaces.find((surface) => surface === String(flags.surface));
        const stateSurface = invokingSurface ?? targetSurfaces[0] ?? "codex";
        const relevantSurfaces = invokingSurface
          ? harness.surfaces.filter((surface) => surface.surface === invokingSurface)
          : harness.surfaces;
        const hookBundleStale = relevantSurfaces.some((surface) => {
          if (!installedSurfaces.has(surface.surface)) return false;
          return [...surface.staleArtifacts, ...surface.missing, ...surface.unmanaged, ...surface.duplicated]
            .some((artifact) => artifact.startsWith("hook:"));
        });
        const restart = deriveDoctorRestartReport({
          harnessArtifactsRewritten: harness.pendingRestart === true,
          mcpDistStale: runtime.mcp.distStale,
          mcpProcesses: runtime.mcp.processes,
          hookBundleStale,
          srcNewestAt: runtime.mcp.srcNewestAt
        });
        // A local SQLite ledger its group or other accounts can reach: reported as a warning with
        // the chmod that closes it. Read-only — doctor never changes a mode.
        // Loaded in the doctor arm only: hub boot stays free of it.
        const { inspectSqliteLedgerPermissions, withSqliteLedgerPermissions } = await import("./doctor-ledger-permissions.js");
        const sqliteLedger = inspectSqliteLedgerPermissions({
          storeMode: process.env.SERAI_STORE_MODE,
          storePath: process.env.SERAI_STORE_PATH
        });
        // Advisory findings never mark wiring unhealthy; loaded in the doctor arm only, like the ledger check.
        const { hostCommandConfigDirectoryFindings, reservedSkillSlugFindings, withDoctorAdvisories } = await import("./doctor-advisories.js");
        const { withDoctorReap } = await import("./doctor-reap.js");
        const advisories = [
          ...reservedSkillSlugFindings(runtimeStore.snapshot(), { workspaceId, projectId, actorId }),
          ...hostCommandConfigDirectoryFindings(process.env.SERAI_HOST_COMMAND_CONFIG_PATH)
        ];
        const storeAuthority = {
          backend: runtimeStore.capabilities.backendKind,
          authority: runtimeStore.capabilities.backendKind === "mirror" ? "supabase" : runtimeStore.capabilities.backendKind,
          localPath: process.env.SERAI_STORE_PATH
        };
        const composeOperationalReport = <Report extends { verdict?: "proceed" | "proceed-with-info" | "stop" }>(report: Report) => {
          const annotated = withDoctorReap(withDoctorAdvisories(withSqliteLedgerPermissions({ ...report, store: storeAuthority }, sqliteLedger), advisories), doctorReap);
          return flags.verbose === true
            ? composeDoctorOperationalReport(annotated, { syncHealth, processCensus, hostResources })
            : composeDoctorOperationalReport(annotated, { syncHealth, processCensus, hostResources }, { compact: true });
        };
        const activation = connected
          ? undefined
          : {
              connected: false,
              root: repoBinding.root,
              hint: "Run `hub connect` to govern this repository, or `hub connect --never` to keep Serai silent here."
            };
        const executionPlan = buildDoctorExecutionPlan(flags);
        const identityEntries = listAgentConfigs(home);
        const identityFor = (verified: boolean) => buildDoctorIdentityReport(
          identityEntries,
          stateSurface,
          verified
        );
        const localIdentityConfig = identityEntries.find((entry) => entry.surface === stateSurface)
          ?? identityEntries.find((entry) => entry.surface === undefined);
        const hubRoundTripVerified = (report: WiringReport): boolean => executionPlan.roundTrip && report.surfaces.every(
          (surface) => surface.checks.some((check) => check.name === "hub-reachable" && check.ok)
        ) && doctorIdentityVerified(identityFor(false), actorId, true);
        const resolveDoctorConnectState = (report: WiringReport) => {
          const surfaceReport = report.surfaces.find((surface) => surface.surface === stateSurface);
          const missing = surfaceReport?.missing ?? ["surface-wiring"];
          if (connected && !executionPlan.roundTrip) {
            return {
              state: "unverified",
              verified: false,
              nextAction: {
                label: "Verify hub state",
                command: `hub doctor --surface ${stateSurface} --deep`
              }
            };
          }
          const authRecord = isPlainRecord(auth) ? auth as unknown as Record<string, unknown> : undefined;
          const enrollmentStatus = typeof authRecord?.enrollmentStatus === "string"
            ? authRecord.enrollmentStatus
            : undefined;
          const enrollment = runtimeStore.snapshot().agentEnrollments.find((item) =>
            item.id === localIdentityConfig?.config.enrollmentId || item.agentId === actorId
          );
          const resolvedEnrollmentStatus = enrollmentStatus ?? enrollment?.status;
          const claimed = connected
            && localIdentityConfig !== undefined
            && (resolvedEnrollmentStatus === undefined || resolvedEnrollmentStatus === "claimed");
          return resolveConnectState({
            surface: stateSurface,
            claimed,
            // Only a connected local identity skips the claim; an unconnected surface keeps "Connect this repository".
            claimRequired: !(connected && localIdentityConfig !== undefined && !isHostedEnrollmentBackend(runtimeStore.capabilities.backendKind)),
            wiringComplete: connected && missing.filter((name) => !HOOK_TRUST_CHECK_NAMES.has(name)).length === 0,
            restartRequired: restart.restartRequired,
            hooksUntrusted: surfaceReport?.hooksUntrusted === true || missing.some((name) => HOOK_TRUST_CHECK_NAMES.has(name)),
            hasSessionStartReceipt: Boolean(actorId) && hasGovernedSessionStartReceipt(runtimeStore.snapshot().receipts, {
              workspaceId,
              projectId,
              actorId,
              surface: stateSurface,
              after: enrollment?.claimedAt
            }),
            claimAction: connected
              ? {
                  label: "Claim this agent",
                  instruction: "Complete the pending workspace claim for this agent."
                }
              : {
                  label: "Connect this repository",
                  command: `hub connect --surfaces ${stateSurface}`
                }
          });
        };
        // dogfood-recon R11: --probe augments the static checks with a positive-probe trust
        // verdict (does a hook actually FIRE?). Reuses dispatch's already-resolved scope — no
        // second auth round-trip; an unbound repo returns the structured unbound probe result.
        if (flags.probe === true) {
          const nonce = flags.nonce ? String(flags.nonce) : randomUUID();
          if (!connected) {
            const doctorBase = this.doctorReportWithExecutableFixes(scopeWiringReportToSurface(wiring, invokingSurface), cliCommand);
            return composeOperationalReport({
              ...doctorBase,
              ...restart,
              identity: identityFor(false),
              runtime,
              connectState: resolveDoctorConnectState(doctorBase),
              connected: false,
              activation,
              harness,
              sessionStartHousekeeping,
              doctorNotices,
              hookLatency,
              cliCommand,
              probe: buildUnboundProbeResult(nonce),
              bypass: resolveCodebaseBypass(cwd),
              cliBundle
            });
          }
          const authSource = auth && typeof auth === "object" && "source" in auth && typeof auth.source === "string"
            ? auth.source
            : undefined;
          const probeReport = await this.runDoctorProbe({
            ...flowlyPaths,
            home,
            targetSurfaces,
            invokingSurface,
            cwd,
            workspaceId,
            projectId,
            authSource,
            actorId,
            nonce,
            armProbe: !flags.nonce,
            machineOutput
          });
          if (!isPlainRecord(probeReport)) return probeReport;
          const probeWiring = probeReport as unknown as WiringReport;
          return composeOperationalReport(
            { ...probeReport, ...restart, identity: identityFor(hubRoundTripVerified(probeWiring)), runtime, connectState: resolveDoctorConnectState(probeWiring), connected: true, sessionStartHousekeeping, doctorNotices, hookLatency, cliBundle } as Record<string, unknown> & {
              verdict?: "proceed" | "proceed-with-info" | "stop";
            }
          );
        }

        const doctorBase = this.doctorReportWithExecutableFixes(
          scopeWiringReportToSurface(
            connected
              ? await executeDoctorPlan(executionPlan, {
                  local: () => this.withDoctorLocalFirstStatus(wiring),
                  roundTrip: (plan) => this.withDoctorHubRoundTrip(
                    wiring,
                    { workspaceId, projectId, actorId, machineOutput, hermesHome: flowlyPaths.hermesHome },
                    plan
                  )
                })
              : wiring,
            invokingSurface
          ),
          cliCommand
        );
        return composeOperationalReport({
          ...doctorBase,
          ...restart,
          identity: identityFor(hubRoundTripVerified(doctorBase)),
          runtime,
          connectState: resolveDoctorConnectState(doctorBase),
          connected,
          activation,
          harness,
          sessionStartHousekeeping,
          doctorNotices,
          hookLatency,
          cliCommand,
          bypass: resolveCodebaseBypass(cwd),
          cliBundle,
          harnessCurrent: harness.error ? undefined : harness.surfaces.every((surface) => surface.current),
          localCacheGitignored: connected
            ? ((): boolean => {
                const doctorGitRoot = findGitRoot(cwd) ?? cwd;
                return seraiCacheGitignored(
                  doctorGitRoot,
                  cacheGitignoreEntry(doctorGitRoot, resolveSeraiCacheDir(cwd))
                );
              })()
            : undefined
        });
      }

      case "update": {
        // Fail closed before any write or read: an unusable HERMES_HOME is an error here, never a
        // silently skipped surface or a fallback to ~/.hermes (issue #249).
        if (flowlyPaths.hermesHome) validateHermesHomeSelection(flowlyPaths.hermesHome);
        const home = flags.homeDir ? String(flags.homeDir) : homedir();
        const repoRoot = flags.repoRoot ? String(flags.repoRoot) : defaultRepoRoot();
        const projectRoot = flags.projectRoot ? String(flags.projectRoot) : defaultProjectRoot();
        const projectConnected = resolveRepoBinding(projectRoot, home).state === "bound";
        const surfacesArg = flags.surfaces
          ? String(flags.surfaces)
          : surfaceFlagWasProvided()
            ? String(flags.surface)
            : undefined;
        const targetSurfaces = parseConnectSurfaces(surfacesArg, detectOnboardSurfaces(home, flowlyPaths));
        const hubUrl = (readAgentConfig(home) ?? listAgentConfigs(home)[0]?.config)?.hubUrl ?? defaultHubUrl();
        // Snooze: just record the snooze window on the installed record and return.
        if (flags.snooze) {
          const installed = loadInstalled(home);
          if (installed) {
            const until = parseSnoozeUntil(String(flags.snooze));
            installed.snoozedUntil = until;
            try { writeInstalled(home, installed); } catch { /* best-effort */ }
            return { mode: "snooze", snoozedUntil: until };
          }
          return { mode: "snooze", snoozedUntil: undefined, note: "no installed harness record to snooze" };
        }
        let result;
        try {
          result = reconcileHarness({
            homeDir: home,
            ...flowlyPaths,
            repoRoot,
            projectRoot,
            surfaces: targetSurfaces,
            auto: false,
            includeLocalModified: flags.includeLocalModified === true,
            backup: flags.skipBackup !== true,
            dryRun: flags.dryRun === true,
            suppressRepoDocWrites: shouldSuppressRepoDocWrites(projectRoot),
            nowMs: Date.now(),
            rand: randomUUID().slice(0, 8),
            hubUrl,
            projectConnected
          });
        } catch (error) {
          return { mode: "error", error: (error as Error).message };
        }
        const cliShims = flags.dryRun === true
          ? []
          : ensureLocalHubShims(home, repoRoot, {
              allowTransientPaths: process.env.SERAI_RUNTIME_MODE === "demo"
            });
        const cliCommand = inspectHubCommandAvailability(home);
        const failedSurface = result.surfaceResults.some((surface) => surface.status === "failed");
        const protectedDriftSkipped = result.skipped.some(
          (item) => item.status === "unmanaged" || item.status === "locally-modified"
        );
        // A cross-surface fork no longer produces a problem of its own: every copy was
        // reconciled under its own status, so whatever is still outstanding already appears
        // in skipped[] with the exact command that resolves it.
        const updateProblem = result.outcome === "partial" || result.outcome === "failed"
          ? {
              code: result.outcome === "partial" ? "harness_reconcile_partial" : "harness_reconcile_failed",
              message: result.outcome === "partial"
                ? failedSurface
                  ? "Hub update applied some surfaces, but at least one surface failed."
                  : "Hub update refreshed safe state, but protected local or unmanaged drift still requires an explicit adoption decision."
                : "Hub update could not apply any requested surface.",
              hint: protectedDriftSkipped && !failedSurface
                ? "Inspect skipped[] and run its authenticated --include-local-modified command only after reviewing the local content and backup behavior."
                : "Inspect surfaceResults, resolve each reported surface/step, then rerun hub update.",
              retryable: false
            }
          : undefined;
        if (updateProblem) process.exitCode = 1;
        // LOAD-REGRESSION-0925 review F4: a long-lived sync daemon keeps the code it booted with, so
        // an update restarts a live one whose build differs from the installed one. Best-effort:
        // never fails the update.
        let syncDaemon: RestartSyncDaemonResult | { restarted: false; reason: "error" } | undefined;
        if (flags.dryRun !== true) {
          try {
            syncDaemon = await restartSyncDaemonAfterUpdate({
              homeDir: home,
              surface: resolveCommandSurface({}).surface,
              // Delta review D2: a daemon already on this build keeps running.
              currentBuild: computeSyncDaemonBuildStamp()
            });
          } catch {
            syncDaemon = { restarted: false, reason: "error" };
          }
        }
        return {
          mode: flags.dryRun === true ? "plan" : "apply",
          ...(syncDaemon ? { syncDaemon } : {}),
          connected: projectConnected,
          surfaces: targetSurfaces,
          release: result.release,
          bundleVersion: result.bundleVersion,
          installedBundleVersion: result.installedBundleVersion,
          changed: result.changed,
          noop: result.noop,
          outcome: result.outcome,
          healed: result.healed,
          skipped: result.skipped,
          surfaceResults: result.surfaceResults,
          crossSurfaceForks: result.crossSurfaceForks,
          crossSurfaceForkNotes: renderCrossSurfaceForkLines(result.crossSurfaceForks),
          cliShims,
          cliCommand,
          backupDir: result.backupDir,
          ...(updateProblem ? { problem: updateProblem } : {}),
          restart: result.restartRequired
            ? { required: true, hints: targetSurfaces.map((surface) => ({ surface, hint: restartHint(surface) })) }
            : { required: false, hints: [] }
        };
      }

      case "onboard": {
        return (await import("./handlers/onboard.js")).handleOnboardCommand({ flags });
      }

      case "context-stats": {
        return await (await import("./handlers/context-stats.js")).handleContextStatsCommand({
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          actorFlagProvided: actorFlagWasProvided()
        });
      }

      case "intake": {
        return await (await import("./handlers/intake.js")).handleIntakeCommandWithPersistence({
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          flushRuntimeStore,
          surfaceResolution: commandSurface
        });
      }

      case "scratchpad": {
        return await (await import("./handlers/scratchpad.js")).handleScratchpadCommandWithPersistence({
          argv: this.argv,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          flushRuntimeStore,
          surfaceResolution: commandSurface
        });
      }

      case "report-tool-issue": {
        return await (await import("./handlers/scratchpad.js")).handleReportToolIssueCommandWithPersistence({
          argv: this.argv,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId,
          flushRuntimeStore,
          surfaceResolution: commandSurface
        });
      }

      case "log":
      case "worklog": {
        return (await import("./handlers/worklog.js")).handleWorklogCommand({
          command,
          flags,
          runtimeStore,
          workspaceId,
          projectId,
          actorId
        });
      }

      case "secret": {
        return (await import("./handlers/secret.js")).handleSecretCommand({
          argv: this.argv,
          flags,
          runtimeStore: runtimeStore as typeof runtimeStore & SecretMutableStore,
          workspaceId,
          projectId,
          actorId
        });
      }

      default:
        // W-36-14: the last-resort unknown-command answer. The authoritative refusal happens
        // in run() BEFORE store selection, authentication, or any hydration — `validateCliCommand`
        // rejects a label the registry does not carry, so a typo can never be charged a
        // full-workspace read first. This branch is only reachable for a label the registry DOES
        // advertise but the switch never routed (command-inventory-contract.test.ts pins that set
        // to empty). It emits the SAME `unknown_command` envelope, verbatim, so the CLI has
        // exactly one spelling of "unknown command" instead of a second, divergent one that
        // agents would have to pattern-match separately.
        return {
          error: {
            code: "unknown_command",
            message: `Unknown command "${command}".`,
            hint: "Run 'hub commands' to list commands.",
            retryable: false
          },
          commands
        };
    }
  }

  /** A local verb's one emit: the compact JSON document under --json, else its human rendering. */
  private async emitPayload(commandVariant: string, payload: unknown, json: boolean): Promise<void> {
    if (json) {
      this.log(serializeJsonPayload(payload));
      return;
    }
    await this.printHuman(commandVariant, payload);
  }

  /** Render a CLI problem as the JSON error envelope on stdout under --json, else as human text. */
  private renderProblem(problem: CliProblem, json: boolean): void {
    renderCliProblem(problem, {
      json,
      ...(json ? { write: (output) => this.log(output) } : {})
    });
  }

  private async printHuman(command: string, payload: unknown) {
    const { printHumanForCommand } = await import("./dispatch/print-human.js");
    printHumanForCommand(command, payload, (line) => this.log(line));
  }
}

function flagCatalog() {
  return Object.entries(Hub.flags)
    .map(([name, flag]) => {
      const record = flag as { description?: string; default?: unknown; aliases?: string[]; char?: string };
      return {
        name,
        ...(record.char ? { char: record.char } : {}),
        ...(record.aliases?.length ? { aliases: record.aliases } : {}),
        ...(record.description ? { description: record.description } : {}),
        ...(record.default !== undefined && typeof record.default !== "function" ? { default: record.default } : {})
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}


Hub.run(process.argv.slice(2), {
  root: import.meta.dirname,
  pjson: {
    name: "hub",
    version: "0.0.0",
    oclif: {
      commands: {
        strategy: "single",
        target: hubCliOclifTarget()
      }
    }
  }
}).then(
  async () => {
    await flush();
  },
  async (error) => {
    // Both the stderr lines and the envelope below quote the argv; neither may echo a credential.
    if (isArgvParseError(error)) redactArgvParseError(error);
    const suggestion = isNonexistentFlagError(error) ? nearestFlagSuggestion(error.message, Object.keys(Hub.flags)) : undefined;
    // Under --json, argv the CLI cannot parse still returns the problem envelope on stdout. The
    // human lines on stderr and oclif's exit status stay as they were.
    if (isArgvParseError(error) && argvRequestsJson(process.argv.slice(2))) {
      const output = renderCliProblem(
        {
          code: "invalid_arguments",
          message: parseErrorMessage(error),
          retryable: false,
          ...(suggestion ? { hint: `Did you mean --${suggestion}?` } : {})
        },
        { json: true, setExitCode: () => undefined, write: () => undefined }
      );
      await new Promise<void>((resolve) => process.stdout.write(`${output}\n`, () => resolve()));
    }
    if (isNonexistentFlagError(error)) {
      printParseError(error, suggestion);
      await flush();
      return;
    }
    await handle(error);
  }
);
