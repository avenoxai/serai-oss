// Narrow hook-runtime surface for latency-sensitive CLI hook processes.
//
// This file intentionally avoids exporting the package barrel, store/runtime.ts,
// or supabase-store.ts. The slim hook bundle imports this subpath so a per-tool
// hook can load only the local policy/rendering/mirror primitives it needs.

export { AGENT_SURFACES, isAgentSurface } from "./agent-surfaces.js";

export {
  benchTraceCaptureEnabled,
  createBufferingBenchTraceCollector
} from "./bench-trace/collector.js";
export type {
  BenchTraceCollector,
  BenchTraceTuningProvenance
} from "./bench-trace/types.js";
export { buildContextOutputDraft } from "./bench-trace/measure.js";

export {
  finalEmissionChannelText,
  finalizeEmission
} from "./emission/finalizer.js";
export {
  resolveEmissionProfile,
  resolveEmissionRawTokenCap
} from "./emission/profiles.js";
export type {
  EmissionContribution,
  EmissionProjectionDraft,
  FinalEmission,
  FinalizeEmissionResult
} from "./emission/types.js";

export {
  applyEnforcementPosture,
  classifyHarnessPreTool,
  extractToolFilePaths,
  harnessEnforcementConfig,
  parseEnforcementMode,
  quickClassifyHarnessPreTool
} from "./harness-enforcement.js";
export type { HarnessPreToolDecision } from "./harness-enforcement.js";
export { harnessUnreachableDecision } from "./harness-hub-outage.js";
export {
  renderClaudeCodeStop,
  renderCodexPermissionRequest,
  renderHarnessContext,
  renderPreToolOutput
} from "./harness-hook-output.js";
export type { HarnessHookOutput } from "./harness-hook-output.js";

export { resolveActorAccess } from "./access.js";
export { agentIdentityInScope } from "./actors.js";
export { redactAgentVisibleText } from "./diagnostics-redaction.js";

export type { HookEvaluationOptions } from "./harness.js";
export {
  evaluateHookEvent,
  findHarnessProfile,
  isFailurePostToolEvent,
  planHookEvaluation,
  resolveHarnessTuningConsumer,
  // Transcript-derived skill-load capture (apps/cli transcript-skills): the CLI parses
  // harness transcripts for native Skill tool_use entries and maps them through the SAME
  // helper the PostToolUse capture uses, so slug derivation cannot drift between the two
  // channels. harness.js is already in the hook bundle — this export is free.
  resolveSessionStartHubAdoptionWindowAuthorityCounts,
  loadedSkillNamesFromToolCall
} from "./harness.js";
export {
  createHookExecutionContext,
  hookExecutionTuning,
  ownResolvedTuningSnapshot,
  withHookBenchTrace
} from "./harness-plan.js";
export type {
  HookEvaluationMode,
  HookEvaluationPlan,
  HookExecutionContext,
  HookTuningConsumer,
  OwnedResolvedTuningSnapshot
} from "./harness-plan.js";

// Expired-mode rebind for the PreToolUse posture resolution (harness-hook-core):
// a lapsed time-boxed mode (yolo TTL) must not keep the profile's advisory posture
// alive. modes.ts stays out of the barrel here — only this helper is hook-hot.
export { activeYoloForInvocation, effectiveModeEnforcement } from "./modes.js";

export {
  persistHookEvaluationOnHostStore,
  // W0.3: the installed harness hook path resolves the semantic skill-hint arm through the SAME
  // seam the hook-event verb and the MCP host use. host-integration.js is already in this bundle
  // (persistHookEvaluationOnHostStore), so these exports add no hook weight.
  resolveSkillHintPlan,
  stampSkillHintPlanTelemetryOnHookEvaluation
} from "./host-integration.js";
export type {
  HostSkillHintPlan,
  HostSkillHintPlanTelemetry,
  HostSkillReflectionHandler
} from "./host-integration.js";

// The per-event arm decision (which events, what query text, when lexical-only) — shared with the
// hook-event verb path so the two evaluators cannot drift on it.
// `skillHintAnnArmEnabled` is the W0.3 G0 off-switch (skillForge.annHintArmEnabled, default 0) —
// exported alongside the arm decision so both hook evaluators read one knob through one helper.
export { remoteSkillHintEmbeddingEnabled, resolveSkillHintArmRequest, skillHintAnnArmEnabled } from "./context/skill-hint-runtime.js";
export {
  attachContextDeliverySource,
  captureContextDelivery,
  contextDeliverySource,
  contextDeliverySourceFromFrame,
  contextDeliverySourceFromInjection,
  copyContextDeliverySource,
  isNativeContextDeliveryCapture,
  CONTEXT_DELIVERY_LIMITS
} from "./context/delivery.js";
export type { ContextDeliveryCapture, ContextDeliverySource } from "./context/delivery.js";
export type {
  SkillHintAnnCacheEntry,
  SkillHintArmRequest
} from "./context/skill-hint-runtime.js";

export {
  finalizeSkillHintDeliveryOnHookEvaluation
} from "./skill-hint-delivery.js";
export type {
  FinalizeSkillHintDeliveryInput,
  SkillHintDeliveryChannel,
  SkillHintDeliveryV1
} from "./skill-hint-delivery.js";

// D9 closeout enforcement: the bounded block decision + marker constants for the harness Stop
// path. The module's dependency budget is skills/receipt/types only — zero extra hook weight.
export {
  CLOSEOUT_ENFORCEMENT_BLOCKED,
  CLOSEOUT_ENFORCEMENT_METADATA_KEY,
  CLOSEOUT_ENFORCEMENT_SATISFIED,
  emptySessionCloseoutEvidence,
  readSessionCloseoutSignalsOnStore,
  resolveCloseoutBlockDecision,
  resolveSessionCloseoutEvidence,
  resolveSessionlessSkillOutcomes,
  sessionCloseoutSatisfied
} from "./skill-closeout-enforcement.js";
export type {
  SessionCloseoutEvidence,
  SessionCloseoutEvidenceScope,
  SessionCloseoutSignals
} from "./skill-closeout-enforcement.js";
// LOAD-REGRESSION-0925 F2: the lagging-store session overlay the Stop/PreCompact observed-evidence
// read unions. Types-only dependencies, so it adds no hook weight.
export { readSessionCloseoutOverlayOnStore } from "./session-closeout-overlay.js";
export type { SessionCloseoutOverlay } from "./session-closeout-overlay.js";

export {
  assertActiveHubTokenEnrollment,
  assertCurrentHubTokenActor,
  assertHubTokenBinding,
  getHubTokenSecret,
  hubTokenAuthIsRequired,
  verifyHubToken
} from "./hub-token.js";

export type { Mem0SearchHit } from "./mem0.js";

// mem0-host.ts is already inside this subpath's closure (mem0-live-search reaches it),
// so naming these pure helpers here costs nothing and lets apps/cli/src/mem0-host.ts
// — which the slim hook graph loads — drop its import of the full package barrel.
export {
  Mem0ProviderError,
  mem0ProviderFailureReason,
  normalizeMem0ProviderResponse,
  parseMem0SearchHits,
  resolveMem0HostCredential
} from "./mem0-host.js";

export {
  countTokens,
  measureEmissionTokens,
  measureExactEmissionTokens
} from "./tokenizer.js";
export type {
  EmissionTokenMeasurement,
  ExactEmissionTokenMeasurement
} from "./tokenizer.js";

// Offline harness catalog snapshots project this already hook-hot lookup surface.
// Keeping aliases/scope resolution here prevents the on-disk fallback from growing a
// second, subtly different catalog matcher in the CLI package.
export {
  compactToolLookupName,
  listToolsForScope,
  resolveToolForScope,
  toolNameAliases
} from "./context/tools.js";

// SessionStart proxy advertisement (usability-w0w1 w1a): pure catalog→spec generation —
// imports only context/tools visibility helpers and types; no store, no supabase, no daemon.
export {
  generateProxyToolSpecs,
  HUB_INVOKE_TOOL_INPUT_FIELD
} from "./proxy-tools.js";

export {
  scratchpadSessionStartNote
} from "./scratchpad.js";

// Internal-testing stage: pure renderers + a snapshot filter, zero runtime dependencies —
// the hook path resolves the stage from the bundle/profile it already holds.
export {
  countTestingStageNotesForSession,
  effectiveTestingStageMinimum,
  renderTestingStageCloseout,
  testingStageActivityForSession,
  renderTestingStageFrictionNudge,
  renderTestingStageSessionStartLine,
  resolveTestingStage,
  TESTING_STAGE_OFF
} from "./testing-stage.js";
export type { TestingStageConfig } from "./testing-stage.js";

export {
  renderSoulInjection
} from "./soul.js";

export {
  renderSkillAdvertisementBlock,
  // SKR-17: the CLI SessionStart prewarm section renders through the SAME line/degradation
  // renderers as the UserPromptSubmit block instead of hand-building a weaker line.
  renderSkillHintEntryLine,
  renderSkillHintLines,
  // SKR-25-FU2: the prewarm section's per-entry pointer goes through the hint block's own
  // home-relative / withheld rule. Same module, already in the hook bundle.
  resolveMaterializedSkillLoadPath,
  resolveSkillAdvertisementMode,
  selectSkillHints,
  skillHintBodyTokens,
  SKILL_HINT_LOAD_CONTRACT
} from "./context/skill-hints.js";
export type { SkillHintLineFields, RenderedSkillHintLines } from "./context/skill-hints.js";
export type { SkillAdvertisementMode } from "./tuning/knobs/hints.js";

export {
  resolveSessionStartInjectionMaxTokens
} from "./context/injection-budget.js";

export {
  renderExternalMemoryDegradationHint
} from "./context/external-memory.js";

// slugifySkillName is hook-hot: the CLI harness prewarm line slugs prewarmed skill names to check
// them against the on-disk materialized set (D6 materialization-pointer honesty). skills.js is
// already in the hook bundle (skill-hints imports it), so this export is free.
export { slugifySkillName } from "./skills.js";

// The installed-skill probe (apps/cli/src/installed-skill-paths.ts) runs on every prompt to map
// materialized skills to their SKILL.md pointers, and reads the install-layout contract to find
// nested sub-skills. skills-manifest.js is already on this subpath's eager closure
// (store/in-memory -> sharing -> skill-forge/validation), so these exports add no module.
export {
  DEFAULT_SKILL_LAYOUT,
  isSkillLayout,
  nestedSubSkills,
  skillInstallRelativeDir
} from "./skills-manifest.js";
export type { SkillLayout } from "./skills-manifest.js";
export type { ImportSurface } from "./import-normalize.js";

export {
  resolveActorForSurface
} from "./context/scope.js";

export {
  createReceipt,
  hookReceiptProvenance,
  sha256
} from "./receipt.js";

export {
  hashSecret
} from "./agent-enrollment.js";

export {
  storedSessionIntentFromValue
} from "./session-intent.js";

export {
  validateSkillOutcomes
} from "./skill-forge/usage.js";

export {
  aggregateSkillForgeObservations
} from "./skill-forge-aggregation.js";

export {
  DEFAULT_TUNING
} from "./tuning/defaults.js";
export {
  resolveWorkspaceTuning
} from "./tuning/resolve.js";
export type { HubTuning } from "./tuning/types.js";

export {
  createEmptyDataset,
  InMemoryHubStore,
  malformedHubDatasetCollection
} from "./store/in-memory.js";
export {
  isSyncScopeRegistrationFresh,
  isDaemonLive,
  isDaemonPushProgressStale,
  readDaemonPidRecord,
  SYNC_DAEMON_MIRROR_PROTOCOL,
  upsertSyncScope
} from "./store/sync-daemon.js";
export type { SyncScope } from "./store/sync-daemon.js";
export { removeLockFileIfStale } from "./store/file-lock.js";
export {
  JsonlHubStore
} from "./store/jsonl.js";
export {
  SqliteHubStore
} from "./store/sqlite.js";
export {
  appendFailureSearchOutboxRecord,
  loadMirrorSnapshot,
  mirrorSnapshotContractHash,
  MIRROR_PROJECTION_VERSION,
  MirrorSnapshotStore,
  outboxPendingDepth,
  persistMirrorSnapshot,
  readMirrorSnapshotStaleFacets
} from "./store/mirror.js";
export type {
  MirrorSnapshotFile,
  MirrorSnapshotStoreOptions
} from "./store/mirror.js";
export type { HubStore } from "./store/contract.js";
export type {
  CapabilityPresence,
  CapabilityEnforcement,
  CompatibilityEvidence,
  SchemaCapabilityCompatibility,
  StoreSchemaCompatibilityReport
} from "./contracts/backend-capabilities.js";
export { enforceContextReadRequirements, hydrationSectionsForHookEvent, MIRROR_CARRY_FORWARD_FACETS } from "./store/hydration.js";
export type { HubStoreHydrationFacetName } from "./store/hydration.js";
export {
  assertContextReadHydrationPlan,
  contextReadHydrationOptions,
  contextReadRequirementsForCliCommand,
  resolveContextReadRequirements,
  resolveContextReadTuning
} from "./context/read-requirements.js";
export type { ContextReadRequirements } from "./context/read-requirements.js";

export type {
  AgentSurface,
  ContextActiveMode,
  ContextBundle,
  ContextFrameInclude,
  HookEvaluation,
  HookEvaluationInput,
  HookEventName,
  HubDataset,
  RiskLevel,
  SkillForgeEvaluation,
  SkillForgeObservation,
  SkillLoadSource,
  ToolCallReceipt,
  ToolCatalogEntry
} from "./types.js";

export { applyRepositoryStoreAuthority } from "./store/local-authority.js";
