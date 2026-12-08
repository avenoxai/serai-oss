import type {
  AgentCapability,
  AgentConnectionMode,
  AgentRuntimeFamily,
  AgentSurface,
  ExecutorBackendStatusMap,
  GoalActivationSource,
  PermissionLevel,
  ResourceScope,
  RiskLevel,
  SeatRole,
  SkillForgeRecommendedAction,
  SkillSignalKind,
  SoulInjectionLifecycle,
  UUID,
  WorkflowTaskKind
} from "./enums.js";
import type { HookEventName, RunStatus } from "./hooks.js";
import type { MetricSnapshot } from "../metric-snapshots.js";
import type { ContextExposureRecord } from "../context/exposure.js";
import type { LatencySpanRecord } from "../latency/types.js";
import type { PolicyBundleRecord, PolicyRuleRecord } from "../policy-authoring.js";
import type {
  AcpCapabilitySnapshot,
  AcpSession,
  ActorScopeIntentState,
  AgentEnrollment,
  AgentHeartbeat,
  AgentFirstContract,
  AgentRegistration,
  AgentSession,
  AgentTemplate,
  AgentTemplateInstall,
  AgentTemplateVersion,
  OwnerElevationGrant,
  ApprovalRequest,
  CapabilityRecipe,
  CapabilityRecipeVersion,
  CoachSuppression,
  CoachSuggestion,
  ScratchpadNote,
  ScratchpadNoteOccurrence,
  WorkspaceSetupStep,
  CompactionArtifact,
  ContextSource,
  ContextStack,
  DelegationMessage,
  DelegationRecord,
  DocumentChunk,
  DocumentIndexJob,
  DocumentRecord,
  DocumentRevision,
  DatasetRecord,
  DatasetIngestRecord,
  DatasetRowRecord,
  ExtensionCatalogEntry,
  FactRecord,
  GoalContext,
  GoalMismatchHint,
  GoalProfile,
  GoalResourceLink,
  HealthScoreSnapshot,
  HubActor,
  HubPackageManifest,
  InboundEventRecord,
  IntegrationConnection,
  JoinInvitationRecord,
  McpConnection,
  MemoryOffloadCandidate,
  MemoryProviderConnection,
  MemoryProviderContext,
  MemoryMode,
  MemoryProviderKind,
  MemoryProviderStatus,
  MemoryRecord,
  OperationRecord,
  OperationDatasetLink,
  OperationCycleRecord,
  OwnerApiKeyRecord,
  Project,
  ProjectToolBinding,
  RecipeRunPlan,
  ResourcePermission,
  RetrievalUsageRecord,
  ScopedResource,
  SeatProfile,
  SeatProfileContext,
  SeatProfileEvolutionEvent,
  SeatTemplate,
  SessionExtensionActivation,
  ForgeActionEvent,
  SkillAttributionEvent,
  SkillCandidate,
  SkillForgeCluster,
  SkillForgeFeedback,
  SkillForgeObservation,
  SkillImprovementRecommendation,
  SkillOutcomeEvent,
  SkillSyncState,
  SkillTombstone,
  SkillUsageRecord,
  SoulContext,
  SoulEvolutionEvent,
  SoulProfile,
  ReceiptSliceCoverage,
  ToolCallReceipt,
  ToolCatalogEntry,
  ToolEnrichmentFeedback,
  ToolInvocationOutboxRecord,
  ToolTrustPreset,
  TriggerRegistration,
  WorklogEntry,
  WorkflowSchedule,
  WorkflowTask,
  Workspace,
  WorkspaceExtensionInstall,
  WorkspaceMember
} from "./entities.js";
import type {
  AgentHandoff,
  AgentHarnessProfile,
  EncryptedPayload,
  FeatureCheckpoint,
  HookEventRecord,
  KeyRecord,
  PolicyDecisionEvent,
  ResourceContributor,
  ResourceCrew,
  ResourceCrewMember,
  ResourceMarking,
  ResourceMarkingHorizon,
  ResourcePromotion,
  ResourceShareGrant,
  ResourceVersionRecord,
  RunEventRecord,
  RunRecord,
  VersionLedgerSummary,
  WarRoomEvent,
  WorkflowLiveItem
} from "./runtime-state.js";
import type { HubTuning, WorkspaceTuningOverrideRecord } from "../tuning/types.js";
import type { HubAdoptionReadout } from "../roi.js";

export type RetrievalSourceKind = "docs" | "chats" | "receipts" | "repo_code" | "memories" | "skills" | "tools";
export type RetrievalBudgetTier = "low" | "medium" | "high" | "custom";
export type RetrievalBudgetMode = "wire" | "content";
export interface RetrievalBudgetInput {
  tier?: RetrievalBudgetTier;
  maxTokens?: number;
  maxItems?: number;
  perSourceSoftCap?: number;
  budgetMode?: RetrievalBudgetMode;
}
export interface ResolvedRetrievalBudget {
  tier: RetrievalBudgetTier;
  maxTokens: number;
  maxItems: number;
  perSourceSoftCap: number;
  budgetMode: RetrievalBudgetMode;
}
export interface RetrievalItem {
  id: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  scope: ResourceScope;
  sourceKind: RetrievalSourceKind;
  sourceId: UUID;
  title: string;
  content: string;
  score: number;
  // Raw cosine similarity (0..1) from a real vector arm (pgvector RPC / local vector cache).
  // Absent when the semantic signal was the lexical token-overlap heuristic — `score` alone is
  // an RRF rank-fusion value (typical top hit < 0.15) and must not be read as a similarity.
  semanticSimilarity?: number;
  /**
   * The source record's own date, carried from `SearchableRecord.createdAt` at item construction
   * (already `validAt ?? createdAt` for memories/facts — see `temporalCreatedAt` in
   * retrieval/records.ts; the CURRENT REVISION's `createdAt` for a `docs`/`repo_code` chunk, which
   * is when the shown content became true, not when the document row was last touched).
   *
   * The frame's `as of` line reads it AFTER explicit item metadata (`validAt`/`updatedAt`/
   * `createdAt`, which is strictly more specific) and AHEAD of the bundle lookup, so an item whose
   * collection row fell outside the per-collection truncation cap — and `repo_code`, which has no
   * collection to look up at all — still renders a real date instead of degrading to "n/a" exactly
   * on the crowded reads where conflicts happen. Absent when the record carried no date.
   *
   * This is a RETRIEVAL-RESULT field. The frame renders it into `content` and then strips it, so
   * `frame.retrieval.items` never carries the raw string: an unread field billed against the frame
   * budget evicts answer-bearing evidence (see `stripRetrievalResultOnlyFields` in context/frame.ts).
   * The projected shape is named — `FrameRetrievalItem` below — so the strip is part of the frame
   * contract rather than an invariant only runtime assertions know about.
   */
  asOf?: string;
  tokenCount: number;
  citationId: UUID;
  scopePath: string;
  semanticPath: string;
  redactedForEmbedding: boolean;
  metadata?: Record<string, unknown>;
}
/**
 * A `RetrievalItem` as it appears on a compiled frame: everything the retrieval result carried
 * MINUS `asOf`, which `stripRetrievalResultOnlyFields` (context/frame.ts) removes at the single
 * frame projection choke point after rendering the date into `content`.
 *
 * Naming the shape is what keeps the contract honest in both directions: a frame consumer cannot
 * compile against a field that is always absent at runtime, and a future projection that tries to
 * put `asOf` back on a frame item is a type error at the strip's return type instead of a silent
 * frame-budget regression that only a golden hash would catch.
 */
export type FrameRetrievalItem = Omit<RetrievalItem, "asOf">;
export interface RetrievalCitation {
  id: UUID;
  sourceKind: RetrievalSourceKind;
  sourceId: UUID;
  title: string;
  // Bounded preview. Omitted when it would equal the item's full content (content ≤ 240 chars),
  // so the frame never ships the same string in both retrieval.items and retrieval.citations.
  excerpt?: string;
  scopePath: string;
  semanticPath: string;
  score: number;
  semanticSimilarity?: number;
}
export interface RetrievalReceipt extends ScopedResource {
  id: UUID;
  actorId?: UUID;
  surface: AgentSurface;
  task?: string;
  taskHint?: string;
  eventName?: HookEventName;
  query: string;
  budget: ResolvedRetrievalBudget;
  itemIds: UUID[];
  citationIds: UUID[];
  truncated: boolean;
  cacheStatus: "hit" | "miss" | "bypass";
  sourceCounts: Partial<Record<RetrievalSourceKind, number>>;
  createdAt: string;
  metadata?: Record<string, unknown>;
}
export type ContextRetrievalExecutionArm = "in_memory_token_overlap" | "supabase_pgvector_rpc" | "local_vector_cache";
export interface ContextRetrievalExecution {
  arm: ContextRetrievalExecutionArm;
  degraded: boolean;
  degradedFrom?: ContextRetrievalExecutionArm;
  reason?: string;
}
export type FrameRelevanceJudgeDecision =
  | {
      available: true;
      sufficient: boolean;
      candidates: Array<{ id: string; relevance: number }>;
      cacheHit: boolean;
    }
  | {
      /** Fixed passive-hub state for the quarantined semantic judge. */
      available: false;
      cacheHit: false;
      note: string;
    };
export interface ContextFrameRelevanceSummary {
  candidateIds: string[];
  judge: FrameRelevanceJudgeDecision;
  candidateDecisions?: Array<{
    id: string;
    estimatedTokens: number;
    selected: boolean;
    dropReason?: "below-floor";
    rejectReason?: "below-floor";
  }>;
}
export interface ContextRetrievalFrameCollectionTelemetry {
  candidateCount: number;
  judgeCandidateCount: number;
  slotCount: number;
  floorRejections: number;
  abstained: boolean;
  entityAnchorHits: number;
}
export interface ContextFrameCollectionDiagnostics {
  slotCount: number;
  floorRejections: number;
  abstained: boolean;
  judge: { used: boolean; sufficient: boolean; cacheHit: boolean } | null;
  entityAnchorHits: number;
}
export interface ContextRetrievalSummary {
  budget: ResolvedRetrievalBudget;
  classifierRule: string;
  exactMatch: boolean;
  pureSemantic: boolean;
  truncated: boolean;
  droppedRelevantCount: number;
  /** Relevant candidates omitted by the retrieval token/item budget. */
  budgetDroppedRelevantCount?: number;
  /** Relevant candidates rejected by relevance, admission, or autocut selection. */
  selectionRejectedRelevantCount?: number;
  /** True only when an enabled cosine floor rejects every candidate carrying a real vector score. */
  abstained?: boolean;
  /** Present only when a context-v5 judge consumer is enabled for this compile. */
  frameRelevance?: ContextFrameRelevanceSummary;
  /** Internal compile inputs for additive per-source frame telemetry. */
  frameTelemetry?: {
    collections: Partial<Record<RetrievalSourceKind, ContextRetrievalFrameCollectionTelemetry>>;
  };
  execution: ContextRetrievalExecution;
  /** Stamp health for this actor and surface; a due index can omit unembedded records. */
  retrievalMaintenance?: {
    maintenanceDue: boolean | null;
    reason?: string;
    source?: string;
    completedAtMs?: number;
  };
  cacheStatus: "hit" | "miss" | "bypass";
  sourceCounts: Partial<Record<RetrievalSourceKind, number>>;
  /** Completeness of the receipt candidates available to every retrieval arm. */
  receiptCoverage: ReceiptSliceCoverage;
  // ctx-v3 T4: boot-frame external-memory (mem0) enrichment status. "degraded" means live hits
  // were DROPPED (e.g. the bounded mem0 boot deadline fired) — the boot frame is knowingly
  // incomplete and the hits surface on the next explicit context read. Structural twin of
  // mem0-live-search's ExternalMemoryDiagnostic (kept inline to avoid an import cycle).
  externalMemory?: {
    enabled: boolean;
    status: "disabled" | "skipped" | "executed" | "degraded";
    reason?: string;
    requested?: number;
    received?: number;
    merged?: number;
  };
  goal?: {
    id: UUID;
    name: string;
    version: number;
    activeBy: GoalActivationSource;
    autoBound?: boolean;
    anchorsPreview: string[];
    sourceWeightSummary: Partial<Record<RetrievalSourceKind, number>>;
    appliedResourceLinkCount: number;
    mismatch?: GoalMismatchHint;
  };
  intent?: {
    hash: string;
    text: string;
    tokensPreview: string[];
    activeBy: SessionIntentActivationSource;
    redacted: boolean;
  };
  policy: {
    mem0MemoryOnly: true;
    skillsAndToolsStructuredPrimary: true;
    rrfK: number;
    cacheTtlSeconds: number;
  };
}
// Session intent: a free-form, ephemeral text lens an agent sets for ONE session
// (e.g. "security review", "docs only"). Normalized deterministically — never via an LLM —
// then used to bias retrieval query/budget/tool-hints. It is a soft lens, not a Goal, not a
// scope, and never grants access. See packages/core/src/session-intent.ts.
export type SessionIntentActivationSource = "argument" | "session-state" | "actor-scope";
export interface ContextSessionIntent {
  active: boolean;
  // Sanitized (secret-redacted) intent text, capped. Safe to surface and persist.
  text?: string;
  // sha256 over { text, tokens }; stable for cache/receipt correlation. Prefixed "intent_".
  hash?: string;
  tokens: string[];
  tokensPreview: string[];
  activeBy?: SessionIntentActivationSource;
  inherited?: boolean;
  redacted: boolean;
  warning?: {
    severity: "info" | "warn";
    reason: string;
  };
}
export interface HubDataset {
  workspaces: Workspace[];
  members: WorkspaceMember[];
  ownerApiKeys: OwnerApiKeyRecord[];
  resourcePermissions: ResourcePermission[];
  projects: Project[];
  actors: HubActor[];
  sessions: AgentSession[];
  actorScopeIntentStates: ActorScopeIntentState[];
  runs: RunRecord[];
  runEvents: RunEventRecord[];
  triggerRegistrations: TriggerRegistration[];
  inboundEvents: InboundEventRecord[];
  mcpConnections: McpConnection[];
  integrations: IntegrationConnection[];
  extensionCatalog: ExtensionCatalogEntry[];
  extensionInstalls: WorkspaceExtensionInstall[];
  projectToolBindings: ProjectToolBinding[];
  sessionExtensionActivations: SessionExtensionActivation[];
  contextSources: ContextSource[];
  documents: DocumentRecord[];
  documentRevisions: DocumentRevision[];
  documentChunks: DocumentChunk[];
  documentIndexJobs: DocumentIndexJob[];
  tools: ToolCatalogEntry[];
  recipes: CapabilityRecipe[];
  recipeVersions: CapabilityRecipeVersion[];
  recipeRunPlans: RecipeRunPlan[];
  agentTemplates: AgentTemplate[];
  agentTemplateVersions: AgentTemplateVersion[];
  agentTemplateInstalls: AgentTemplateInstall[];
  workflowSchedules: WorkflowSchedule[];
  workflowTasks: WorkflowTask[];
  delegationRecords: DelegationRecord[];
  delegationMessages: DelegationMessage[];
  compactionArtifacts: CompactionArtifact[];
  acpSessions: AcpSession[];
  acpCapabilitySnapshots: AcpCapabilitySnapshot[];
  approvals: ApprovalRequest[];
  toolTrustPresets: ToolTrustPreset[];
  receipts: ToolCallReceipt[];
  memories: MemoryRecord[];
  memoryProviderConnections: MemoryProviderConnection[];
  memoryOffloadCandidates: MemoryOffloadCandidate[];
  goalProfiles: GoalProfile[];
  goalResourceLinks: GoalResourceLink[];
  datasets: DatasetRecord[];
  datasetIngests: DatasetIngestRecord[];
  datasetRows: DatasetRowRecord[];
  operations: OperationRecord[];
  operationDatasetLinks: OperationDatasetLink[];
  operationCycles: OperationCycleRecord[];
  facts: FactRecord[];
  skills: SkillCandidate[];
  skillUsage: SkillUsageRecord[];
  skillOutcomeEvents: SkillOutcomeEvent[];
  skillAttributionEvents: SkillAttributionEvent[];
  forgeActionEvents: ForgeActionEvent[];
  worklogEntries: WorklogEntry[];
  metricSnapshots: MetricSnapshot[];
  contextExposures: ContextExposureRecord[];
  benchLatencySpans: LatencySpanRecord[];
  skillSyncStates: SkillSyncState[];
  skillTombstones: SkillTombstone[];
  skillImprovements: SkillImprovementRecommendation[];
  skillForgeObservations: SkillForgeObservation[];
  skillForgeClusters: SkillForgeCluster[];
  skillForgeFeedback: SkillForgeFeedback[];
  coachSuppressions: CoachSuppression[];
  scratchpadNotes: ScratchpadNote[];
  scratchpadNoteOccurrences: ScratchpadNoteOccurrence[];
  workspaceSetupSteps: WorkspaceSetupStep[];
  healthScoreSnapshots: HealthScoreSnapshot[];
  toolEnrichmentFeedback: ToolEnrichmentFeedback[];
  soulProfiles: SoulProfile[];
  soulEvents: SoulEvolutionEvent[];
  seatProfiles: SeatProfile[];
  seatProfileEvents: SeatProfileEvolutionEvent[];
  seatTemplates: SeatTemplate[];
  agentRegistrations: AgentRegistration[];
  agentEnrollments: AgentEnrollment[];
  joinInvitations: JoinInvitationRecord[];
  agentHeartbeats?: AgentHeartbeat[];
  ownerElevationGrants: OwnerElevationGrant[];
  harnessProfiles: AgentHarnessProfile[];
  hookEvents: HookEventRecord[];
  policyBundles: PolicyBundleRecord[];
  policyRules: PolicyRuleRecord[];
  policyDecisionEvents: PolicyDecisionEvent[];
  retrievalReceipts: RetrievalReceipt[];
  retrievalUsage: RetrievalUsageRecord[];
  keyRecords: KeyRecord[];
  encryptedPayloads: EncryptedPayload[];
  resourceVersions: ResourceVersionRecord[];
  checkpoints: FeatureCheckpoint[];
  handoffs: AgentHandoff[];
  resourceCrews: ResourceCrew[];
  resourceCrewMembers: ResourceCrewMember[];
  resourceMarkings: ResourceMarking[];
  /**
   * Completeness evidence for `resourceMarkings`, one row per workspace a windowed backend
   * hydrated (see ResourceMarkingHorizon). Complete-by-construction backends keep it empty, and a
   * workspace with no row has its markings whole. Required, like `resourceMarkings`, so audience
   * resolution can never be handed markings without it; every dataset seed already fills it.
   */
  resourceMarkingHorizons: ResourceMarkingHorizon[];
  resourceShareGrants: ResourceShareGrant[];
  resourcePromotions: ResourcePromotion[];
  resourceContributors: ResourceContributor[];
  workflowLiveItems: WorkflowLiveItem[];
  warRoomEvents: WarRoomEvent[];
  workspaceTuningOverrides: WorkspaceTuningOverrideRecord[];
  /**
   * R01 — durable outbox / saga ledger for governed tool invocations. Optional + additive: the
   * outbox ledger lazily initializes it on first append so existing datasets, fixtures, and the
   * JSONL/Supabase stores remain untouched. Each row is the system-of-record for one
   * side-effect → receipt → approval-consume unit and its crash-recovery state.
   */
  toolInvocationOutbox?: ToolInvocationOutboxRecord[];
}
export interface ContextBundleInput {
  /** Request-local cancellation; never serialized into a context frame or receipt. */
  signal?: AbortSignal;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  /** Fleet role supplied by a host lane when there is no linked session run yet. */
  laneRole?: string;
  surface: AgentSurface;
  framePurpose?: ContextFramePurpose;
  /** Internal context-frame latency guard; ordinary store reads retain their existing repair contract. */
  latencyCriticalRead?: boolean;
  goalId?: UUID | null;
  // Per-session intent lens. Explicit string sets it; explicit null clears a session-bound
  // intent; omitted leaves it to the caller-resolved value (session-state binding, M4).
  sessionIntent?: string | null;
  // Internal: set to "session-state" by the store-bound caller (harness) when sessionIntent
  // was resolved from sessions.state rather than passed as an argument. Labels frame.intent
  // and the receipt; never affects ACL or retrieval results.
  sessionIntentSource?: SessionIntentActivationSource;
  task?: string;
  taskHint?: string;
  eventName?: HookEventName;
  budget?: RetrievalBudgetInput | RetrievalBudgetTier;
  forceRefresh?: boolean;
  tuning?: HubTuning;
  lifecycle?: SoulInjectionLifecycle;
  limit?: number;
  collectionLimits?: ContextCollectionLimits;
  memoryMode?: MemoryMode;
  include?: ContextFrameInclude[];
  knownContractHash?: string;
  knownFacetHashes?: Partial<Record<ContextFrameFacetId, string>>;
  // P5.R5: the caller's last-seen stateHash; active-run summary entries flag drift when a
  // run's stored stateHash differs from the freshly compiled bundle (one-call resume).
  knownStateHash?: string;
}
export type ContextFramePurpose = "boot" | "reanchor" | "gate" | "delegate" | "liveness";
export type ContextCollectionName =
  | "contextSources"
  | "documents"
  | "memories"
  | "memoryProviderConnections"
  | "memoryOffloadCandidates"
  | "goalProfiles"
  | "facts"
  | "skills"
  | "skillForgeClusters"
  | "skillImprovements"
  | "soulProfiles"
  | "soulEvents"
  | "seatProfiles"
  | "seatProfileEvents"
  | "agentRegistrations"
  | "mcpConnections"
  | "latestVersions"
  | "checkpoints"
  | "tools"
  | "approvals"
  | "receipts";
export type ContextCollectionLimits = Partial<Record<ContextCollectionName, number>>;
export interface ContextCollectionCount {
  returned: number;
  total: number;
  truncated: boolean;
}
export interface ContextRetrievalBudgetRequestDiagnostics {
  requested: RetrievalBudgetInput | RetrievalBudgetTier;
  effective: ResolvedRetrievalBudget;
  returned: {
    items: number;
    tokens: number;
  };
  truncated: boolean;
  droppedRelevantCount: number;
  budgetDroppedRelevantCount?: number;
  selectionRejectedRelevantCount?: number;
}
export interface ContextCollectionLimitRequestDiagnostics {
  requested: number;
  effective: number;
  returned: number;
  total: number;
  truncated: boolean;
}
export interface ContextFrameBudgetRequestDiagnostics {
  requested: {
    maxFrameTokens?: number;
    framePurpose?: ContextFramePurpose;
  };
  effective: {
    maxFrameTokens: number;
  };
  returned: {
    bodyTokens: number;
  };
  truncated: boolean;
}
export interface ContextRequestDiagnostics {
  retrieval?: ContextRetrievalBudgetRequestDiagnostics;
  frame?: ContextFrameBudgetRequestDiagnostics;
  collectionLimits?: Partial<Record<ContextCollectionName, ContextCollectionLimitRequestDiagnostics>>;
}
export type ContextHydrationStatus = "absent" | "empty" | "complete" | "windowed" | "degraded";
export interface ContextHydrationTableStatus {
  table: string;
  status: ContextHydrationStatus;
  returned: number;
  window?: number;
  countsAsSaturation?: boolean;
  reason?: string;
  facet?: string;
  collection?: ContextCollectionName;
}
export interface ContextHydrationCollectionStatus {
  status: ContextHydrationStatus;
  returned: number;
  total: number;
  window?: number;
  reason?: string;
  tables?: ContextHydrationTableStatus[];
}
export interface ContextHydrationDiagnostics {
  source: "derived" | "supabase";
  generatedAt: string;
  degraded: boolean;
  degradedFrom?: string;
  reason?: string;
  degradedFacets?: string[];
  collections: Partial<Record<ContextCollectionName, ContextHydrationCollectionStatus>>;
  tables?: ContextHydrationTableStatus[];
  /** Compact frame projection; absent from the full bundle diagnostics. */
  tableCounts?: { absent: number; windowed: number; degraded: number };
  collectionCounts?: { absent: number; windowed: number; degraded: number };
}
export interface ContextCollectionState {
  ids: UUID[];
  head: string;
  count: ContextCollectionCount;
  limit: number;
}
export interface ContextFreshnessEntry {
  itemCount: number;
  sourceIds: UUID[];
  latestAt?: string;
  ageSeconds?: number;
  head?: string;
}
export type ContextFreshnessMap = Record<ContextCollectionName | "retrieval", ContextFreshnessEntry>;
export interface ContextActorAccess {
  userId?: UUID;
  role?: SeatRole;
  permissions: PermissionLevel[];
  canRegisterMcp: boolean;
  canEnableConnectors: boolean;
  canAddSkills: boolean;
  note: string;
}
export interface ContextAgentGuide {
  firstActions: string[];
  toolNameRule: string;
  contextLimitRule: string;
}
/**
 * Push-only projection of the active operating mode (standard/dogfood/safe/read-only/yolo) so an agent
 * learns its posture from the context it already reads, instead of pull-only `hub mode`. Omitted
 * entirely when no mode is set (keeping mode-less output byte-identical). `expiresAt` is the
 * soonest still-live time-boxed preset expiry, if any; `expiredOut` is true when a time-boxed
 * mode has lapsed and the gate reverted to hub defaults. `enforcement` is the effective hook
 * posture, not the expired mode's nominal posture.
 */
export interface ContextActiveMode {
  name: string;
  scope: "workspace" | "project" | "session";
  enforcement: "advisory" | "binding";
  expiresAt?: string;
  expiredOut: boolean;
}
/**
 * Resolved internal-testing-stage posture for this scope/surface. Carried on the bundle so
 * every session-start surface (CLI harness injection, `hub session-start --json`, MCP
 * `hub_session_start`) renders the same briefing from one resolution. See `testing-stage.ts`;
 * declared here so the pure renderer module can depend on types without a cycle.
 */
export interface ContextTestingStage {
  enabled: boolean;
  label?: string;
  minNotesPerSession: number;
  nudgeEveryNToolCalls: number;
  source: "env" | "profile" | "default";
}
export interface ContextPolicySummary {
  defaultApprovalRisks: RiskLevel[];
  seatModel: SeatRole[];
  memoryRule: string;
  soulRule: string;
  crewRule: string;
  receiptRule: string;
  // The active operating mode for this scope/surface, when one is set. Rides the hashed
  // contract layer so a mode switch invalidates the contract cache (the posture changed).
  activeMode?: ContextActiveMode;
}
export interface ContextSkillForgePolicy {
  closeoutRequired: boolean;
  preferLoadedSkillUpdate: boolean;
  preferUmbrellaSkills: boolean;
  supportFileDirectories: string[];
  activationMode: "autonomous" | "manual-review";
  agentAutonomousActivation: boolean;
  humanApprovalRequired: boolean;
  noSkillReasonRequired: boolean;
  activationPolicyReason?: string;
}
export interface ContextSkillForgeSummary extends ContextSkillForgePolicy {
  clusters: Array<{
    id: UUID;
    workflowFingerprint: string;
    observationCount: number;
    sessionCount: number;
    recommendedAction: SkillForgeRecommendedAction;
    recommendedSkillId?: UUID;
    confidence: number;
    signalKinds: SkillSignalKind[];
    updatedAt: string;
  }>;
}
export interface ContextContractLayer {
  version: "context-contract.v1";
  contractHash: string;
  etag: string;
  cache: {
    cacheable: true;
    vary: string[];
    invalidatesOn: string[];
  };
  scope: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId?: UUID;
    surface: AgentSurface;
    lifecycle?: SoulInjectionLifecycle;
  };
  workspace: Workspace;
  project?: Project;
  actor?: HubActor;
  agentDirectory: AgentDirectoryEntry[];
  connectionContract: AgentConnectionContract;
  agentFirst: AgentFirstContract;
  surface: AgentSurface;
  operatingBrief: string;
  actorAccess: ContextActorAccess;
  agentGuide: ContextAgentGuide;
  policy: ContextPolicySummary;
  skillForge: ContextSkillForgePolicy;
  lazyHydration: {
    // P2.R5: modern surfaces direct agents to the lean context-frame; the legacy
    // hub_get_context twin remains a valid value for older adapters.
    primary: "hub_get_context" | "hub_get_context_frame";
    routes: Record<string, string>;
  };
}
export interface ContextMicroContractLayer {
  version: "context-contract-micro.v1";
  text: string;
  contractHash: string;
  fullBody: {
    rel: "contractBody";
    uri: string;
  };
}
export type ContextFrameContractBody = ContextContractLayer | ContextMicroContractLayer;
export interface ContextStateLayer {
  version: "context-state.v1";
  stateHash: string;
  asOf: string;
  scope: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId?: UUID;
    surface: AgentSurface;
    goalId?: UUID;
    intentHash?: string;
    task?: string;
  };
  receiptLedgerHead?: string;
  receiptCoverage: ReceiptSliceCoverage;
  resourceVersionHeads: Record<string, string>;
  retrievalReceiptId: UUID;
  collectionLimits: {
    defaultLimit: number;
    collections: Record<ContextCollectionName, number>;
  };
  collections: Record<ContextCollectionName, ContextCollectionState>;
  freshness: ContextFreshnessMap;
  retrieval: ContextRetrievalSummary;
}

// P5.R5: one-call resume. A compacted agent sees its own in-flight runs + pending handoffs
// in the context frame, each with a drift flag when the run's stored hash differs from the
// freshly compiled bundle. Pure summary — no run is advanced, no handoff is claimed.
export interface ActiveRunsSummaryEntry {
  runId: UUID;
  title?: string;
  status: RunStatus;
  lastSequence: number;
  latestEventTitle?: string;
  staleContractHash: boolean;
  staleStateHash: boolean;
}
export interface OpenHandoffSummaryEntry {
  handoffId: UUID;
  task: string;
  sourceActorId: UUID;
  createdAt: string;
}

// Operations-layer v1 (ADR adr-operations-layer-v1 §3.2 — "Pending work at session-start").
// A compact, budgeted queue an idle agent reads at boot to learn what is already ITS work,
// so last-mile recurrence (a fired schedule / dispatched trigger assigns a task to this actor)
// is visible without polling hub_list_workflow_tasks. Task age is coarsened to a bucket so the
// section stays byte-stable under prompt caching (no ISO timestamp churn per boot).
export type PendingWorkAgeBucket = "under an hour" | "today" | "this week" | "older";
export interface PendingWorkTaskEntry {
  id: UUID;
  title: string;
  kind: WorkflowTaskKind;
  ageBucket: PendingWorkAgeBucket;
}
/**
 * A due/open operation cycle assigned to (or opened for) the actor, surfaced at boot alongside
 * assigned tasks so last-mile recurrence (a schedule fire opens an operation cycle and assigns
 * its cycle task) is visible without polling. `id` is the cycle row id; `title` is
 * "<operation name> · cycle N". Compact by design — this rides the token-budgeted frame — so it
 * carries only the cross-references an agent needs to jump to the operation, plus the same coarse
 * age bucket the task entries use (opened-at age, byte-stable under prompt caching).
 */
export interface PendingWorkCycleEntry {
  id: UUID;
  title: string;
  operationId: UUID;
  cycleNumber: number;
  ageBucket: PendingWorkAgeBucket;
}
export interface PendingWorkSection {
  // Oldest-waiting first, capped. Longest-waiting work reads at the head so an idle agent
  // picks up the stalest item first.
  tasks: PendingWorkTaskEntry[];
  // Honest-truncation discipline: true when the assigned waiting_agent queue exceeded the cap
  // and the tail was dropped from `tasks`. `taskCount` is the true pre-cap total.
  tasksTruncated: boolean;
  taskCount: number;
  // Open operation cycles for this actor, oldest-first, capped with an honest truncation flag —
  // the same cap discipline the tasks list follows (see PendingWorkCycleEntry).
  cycles: PendingWorkCycleEntry[];
  cyclesTruncated: boolean;
}
export interface ContextDeltaDigest {
  sinceStop: {
    receiptCount: number;
    headlineReceipts: Array<{
      toolName: string;
      status: ToolCallReceipt["status"];
      safeSummaryPreview: string;
    }>;
    runs: Array<{
      runId: UUID;
      title?: string;
      status: RunStatus;
    }>;
    // Only questions whose owning workflow task is still live. A question on a
    // succeeded/failed/cancelled task is unanswerable and never lands here.
    openQuestions: Array<{
      // Resolvable handle for the question row itself — without it the frame named a task
      // but gave the agent no id to answer with (dogfood G049).
      messageId: UUID;
      taskId: UUID;
      preview: string;
      ageBucket: "earlier this session" | "last session" | "older";
    }>;
    memoryCount: number;
    factCount: number;
  };
}
export interface ContextBundle {
  generatedAt: string;
  asOf: string;
  contextRenderId: UUID;
  contextSnapshotId: UUID;
  contractHash: string;
  stateHash: string;
  livenessHash: string;
  contract: ContextContractLayer;
  state: ContextStateLayer;
  receiptLedgerHead?: string;
  receiptCoverage: ReceiptSliceCoverage;
  resourceVersionHeads: Record<string, string>;
  workspace: Workspace;
  project?: Project;
  actor?: HubActor;
  agentDirectory: AgentDirectoryEntry[];
  connectionContract: AgentConnectionContract;
  agentFirst: AgentFirstContract;
  surface: AgentSurface;
  task?: string;
  /**
   * Internal relevance lens used by retrieval-adjacent selectors. This may include
   * compact project identity/about text so generic lifecycle tasks like
   * "hub-bench L2 cell" still rank the scoped project's actual procedures.
   */
  relevanceTask?: string;
  operatingBrief: string;
  actorAccess: ContextActorAccess;
  agentGuide: ContextAgentGuide;
  policy: ContextPolicySummary;
  // Top-level mirror of policy.activeMode, attached by the harness hook-evaluation path so the
  // CLI SessionStart injection can render the mode line without reaching into policy. Omitted
  // when no mode is set.
  activeMode?: ContextActiveMode;
  // Resolved internal-testing-stage posture. Attached by the bundle builder off the same
  // harness-profile resolution activeMode uses, so session-start surfaces render the
  // briefing without re-reading the dataset. Omitted when the stage is off.
  testingStage?: ContextTestingStage;
  skillForge: ContextSkillForgeSummary;
  contextSources: ContextSource[];
  documents: DocumentRecord[];
  memories: MemoryRecord[];
  memoryProvider: MemoryProviderContext;
  goal: GoalContext;
  intent: ContextSessionIntent;
  goals: GoalProfile[];
  facts: FactRecord[];
  skills: SkillCandidate[];
  skillUsage: SkillUsageRecord[];
  skillImprovements: SkillImprovementRecommendation[];
  soul: SoulContext;
  operator: SeatProfileContext;
  registration?: AgentRegistration;
  contextStack: ContextStack;
  items: RetrievalItem[];
  citations: RetrievalCitation[];
  /**
   * Source ids explicitly retired by a live `supersedes` edge, sorted, computed ONCE by the
   * bundle builder so the frame does not walk the dataset again to mark the same rows. Present
   * only while `retrieval.authorityAnnotationEnabled` resolves on; a bundle compiled with
   * annotation dark is byte-identical to the pre-split contract.
   *
   * PRESENCE — not length — is the annotation signal: an annotated bundle with nothing retired
   * still carries `[]`. The frame reads it that way, so a bundle compiled without annotation
   * turns frame-side marking off entirely rather than marking only the `metadata`-carried
   * supersession edges (`frameAuthorityContext` in context/frame.ts).
   */
  retiredSourceIds?: string[];
  retrievalReceiptId: UUID;
  retrievalReceipt: RetrievalReceipt;
  retrieval: ContextRetrievalSummary;
  mcpConnections: McpConnection[];
  versionLedger: VersionLedgerSummary;
  tools: ToolCatalogEntry[];
  approvals: ApprovalRequest[];
  receipts: ToolCallReceipt[];
  coachSuggestions: CoachSuggestion[];
  diagnostics: {
    limit: number;
    collectionLimits: Record<ContextCollectionName, number>;
    counts: Record<ContextCollectionName, ContextCollectionCount>;
    truncatedCollections: ContextCollectionName[];
    freshness: ContextFreshnessMap;
    payloadBytes: {
      contract: number;
      state: number;
      legacy: number;
    };
    hydration: ContextHydrationDiagnostics;
  };
  // P5.R5: precomputed where the dataset is in hand (option-b), surfaced on the frame.
  worklogDigest?: string[];
  activeRunsSummary?: ActiveRunsSummaryEntry[];
  openHandoffsSummary?: OpenHandoffSummaryEntry[];
  // Operations-layer v1 (ADR §3.2): waiting_agent tasks assigned to the actor (+ operation
  // cycles once that lane lands). Omitted when the actor has no assigned pending work.
  pendingWork?: PendingWorkSection;
  hubAdoption?: HubAdoptionReadout;
  deltaDigest?: ContextDeltaDigest;
}
export type ContextFrameInclude =
  | "contractBody"
  | "tools"
  | "versionLedger"
  | "receipts"
  | "checkpoints"
  | "agentDirectory"
  | "mcpConnections"
  | "skillForgeClusters"
  | "skillImprovements"
  | "goals"
  | "documents"
  | "memories"
  | "facts"
  | "skills";
export interface ContextFrameContractSummary {
  operatingBoundary: string;
  actor?: {
    id: UUID;
    label: string;
    surface: AgentSurface;
    runtimeFamily: string;
    connectionMode: string;
  };
  access: ContextActorAccess;
  approvalPosture: {
    defaultApprovalRisks: RiskLevel[];
    receiptRequired: boolean;
    skillForgeCloseoutRequired: boolean;
    // Present only when an operating mode is active for this scope/surface; omitted otherwise so
    // a mode-less frame summary stays byte-identical to prior behavior.
    activeMode?: ContextActiveMode;
  };
  routeRules: {
    context: string;
    tools: string;
    memoryProvider: string;
    versions: string;
  };
}
// Diet-purpose frames keep retrieval health; numeric drop diagnostics live only in
// ContextFrameV1.diagnostics.retrievalDrops so they cannot displace budgeted content.
export interface ContextFrameLeanRetrievalSummary {
  execution: ContextRetrievalExecution;
  cacheStatus: "hit" | "miss" | "bypass";
  sourceCounts?: Partial<Record<RetrievalSourceKind, number>>;
  receiptCoverage: Pick<ReceiptSliceCoverage, "complete">;
  truncated?: boolean;
}
export interface ContextFrameStateSummary {
  hash: string;
  asOf: string;
  counts: Partial<Record<ContextCollectionName, ContextCollectionCount>>;
  collectionHeads: Partial<Record<ContextCollectionName, string>>;
  staleFlags: {
    truncatedCollections: ContextCollectionName[];
    // P1.A2: true when retrieval fell back from its primary backend (e.g. pgvector → token
    // overlap), so agents can see recall quality dropped without digging into retrievalSummary.
    retrievalDegraded: boolean;
  };
  retrievalSummary: Omit<ContextRetrievalSummary, "droppedRelevantCount" | "budgetDroppedRelevantCount" | "selectionRejectedRelevantCount"> | ContextFrameLeanRetrievalSummary;
}
export interface ContextFrameIncluded {
  contractBody?: ContextContractLayer;
  tools?: ToolCatalogEntry[];
  versionLedger?: VersionLedgerSummary;
  receipts?: ToolCallReceipt[];
  checkpoints?: VersionLedgerSummary["checkpoints"];
  agentDirectory?: AgentDirectoryEntry[];
  mcpConnections?: McpConnection[];
  skillForgeClusters?: ContextSkillForgeSummary["clusters"];
  skillImprovements?: SkillImprovementRecommendation[];
  goals?: GoalProfile[];
  documents?: DocumentRecord[];
  memories?: MemoryRecord[];
  facts?: FactRecord[];
  skills?: ContextFrameSkillDescriptor[];
}
/**
 * SP-9 reserved-include contract. An explicitly requested `include[]` section is the LAST
 * content the frame budget touches, and it is never removed whole while a floor-sized slice
 * would fit: array-valued sections are truncated to `frame.requestedIncludeFloorItems`
 * entries first and reported here.
 */
export interface ContextFrameRequestedIncludeFloor {
  rel: ContextFrameInclude;
  /** Entries retained (the reserved floor). */
  keptItems: number;
  /** Entries removed to reach the floor. */
  droppedItems: number;
  /** Entries the section carried before flooring. */
  totalItems: number;
}
/**
 * SP-9: a requested include the budget could not deliver even at its floor.
 *
 * Two different costs are reported and they answer different questions. `neededTokens` /
 * `neededBytes` measure what the frame ACTUALLY tried to deliver — the floored slice when the
 * section was floored first, the whole section otherwise. `fullSectionTokens` measures the
 * UNTRUNCATED section. To retry and get the section back in full, raise `maxFrameTokens` to at
 * least `diagnostics.bodyTokens + fullSectionTokens`. Raising it by `neededTokens` alone only
 * pays for the floor slice, so a floored-then-dropped section is simply floored and dropped
 * again — `neededTokens` is a lower bound on the shortfall, never the retry target.
 * For a section that was never floored the two token figures coincide.
 */
export interface ContextFrameRequestedIncludeDrop {
  rel: ContextFrameInclude;
  reason: "budget";
  /**
   * Floor slice attempted before the drop. Absent whenever no flooring happened: object-valued
   * (atomic) sections, and array sections already at or under `frame.requestedIncludeFloorItems`
   * (an empty section included) — those are dropped at their full size.
   */
  flooredToItems?: number;
  /** Tokens the delivered attempt (floored slice, or whole section when unfloored) would have added. */
  neededTokens: number;
  /** Bytes the delivered attempt (floored slice, or whole section when unfloored) would have added. */
  neededBytes: number;
  /** Tokens the UNTRUNCATED section would have added; size a full-delivery retry against this. */
  fullSectionTokens: number;
  /** Headroom left under `maxTokens` after the drop; 0 when the frame is still over budget. */
  availableTokens: number;
}
export interface ContextFrameSkillDescriptor {
  id: UUID;
  name: string;
  slug: string;
  status: SkillCandidate["status"];
  origin: SkillCandidate["origin"];
  scope: ResourceScope;
  projectId?: UUID;
  /**
   * Sanitized one-line description (SKR-3). Always the bounded one-liner produced by the shared
   * skill-hint sanitizer — never authored body bytes, never more than one line. Absent when the
   * skill carries no description.
   */
  description?: string;
  /** Render-safe task terms this skill actually matched; absent when there is no task basis. */
  matched?: string[];
  /** Estimated cost of loading the body, in tokens; absent when the body size is unknown. */
  bodyTokens?: number;
  pointer: {
    tool: "hub_read_context_resource";
    rel: `skill/${string}`;
    cli?: string;
  };
}
export interface ContextFrameUntrustedSkillEvidence {
  kind: "skill-hint";
  name: string;
  skillId: UUID;
  slug: string;
  // "retrieval-match" is emitted when a hint was selected purely on the strength of the
  // semantic retrieval signal (no lexical task token, no active-intent token, no goal boost).
  why: "trigger-match" | "intent-match" | "goal-boost" | "retrieval-match";
  pointer: {
    tool: "hub_read_context_resource";
    rel: `skill/${string}`;
    cli?: string;
  };
  score: number;
}
/**
 * Deprecated context-frame.v1 compatibility projection. It preserves the original field's
 * metadata shape for older readers, but `loadPath` is now a governed context-resource URI and
 * authored instruction bytes are deliberately impossible to serialize here.
 */
export interface ContextFrameLegacySkillHint {
  name: string;
  skillId: UUID;
  slug: string;
  why: ContextFrameUntrustedSkillEvidence["why"];
  loadPath: string;
  instructionExcerpt?: never;
  score: number;
}
export interface ContextFrameResourceLink {
  rel: ContextFrameInclude;
  uri: string;
}
export interface ContextFrameResourceResolver {
  tool: "hub_read_context_resource";
  uriTemplate: "serai://context/{contextSnapshotId}/{rel}";
  rels: ContextFrameInclude[];
}
export type ContextFrameFacetId = "contract" | "persona" | "projectAbout" | "toolRouteContract" | "delta";
export type ContextFrameFacetStatus = "included" | "known" | "changed";
export interface ContextFrameFacetEnvelope {
  status: ContextFrameFacetStatus;
  hash: string;
  micro: string;
  fullBody?: ContextFrameResourceLink;
}
export interface ContextFrameV1 {
  version: "context-frame.v1";
  scope: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId?: UUID;
    surface: AgentSurface;
    lifecycle?: SoulInjectionLifecycle;
  };
  contextSnapshotId: UUID;
  contractHash: string;
  stateHash: string;
  livenessHash?: string;
  facetHashes?: Partial<Record<ContextFrameFacetId, string>>;
  facetStatus?: Partial<Record<ContextFrameFacetId, ContextFrameFacetStatus>>;
  contract: {
    hash: string;
    status: "included" | "known" | "changed";
    summary: ContextFrameContractSummary;
    body?: ContextFrameContractBody;
  };
  projectAbout?: ContextFrameFacetEnvelope;
  toolRouteContract?: ContextFrameFacetEnvelope;
  state: ContextFrameStateSummary;
  retrieval: {
    header?: string;
    // `FrameRetrievalItem`, not `RetrievalItem`: the frame projection strips `asOf` (see the field
    // doc on RetrievalItem), so advertising it here would promise a field that is never present.
    items: FrameRetrievalItem[];
    citations: RetrievalCitation[];
    abstention?: string;
    warning?: string;
  };
  goal: {
    active: boolean;
    id?: UUID;
    name?: string;
    scope?: ResourceScope;
    version?: number;
    activeBy?: GoalActivationSource;
    autoBound?: boolean;
    description?: string;
    anchorsPreview: string[];
    sourceWeightSummary: Partial<Record<RetrievalSourceKind, number>>;
    appliedResourceLinkCount?: number;
    warning?: GoalMismatchHint;
    /** Lean truth signal only; detailed receipt-window diagnostics live in bundle/state metadata. */
    receiptCoverage?: Pick<ReceiptSliceCoverage, "complete">;
  };
  intent: {
    active: boolean;
    text?: string;
    hash?: string;
    tokensPreview: string[];
    activeBy?: SessionIntentActivationSource;
    inherited?: boolean;
    redacted: boolean;
    appliedTo: Array<"retrieval-query" | "retrieval-budget" | "tool-hints" | "skill-hints">;
    warning?: { severity: "info" | "warn"; reason: string };
  };
  memoryProvider: {
    provider: MemoryProviderKind;
    mode: MemoryMode;
    capabilities: {
      mem0: boolean;
      wiki: boolean;
    };
    status?: MemoryProviderStatus;
    credentialResolved?: boolean;
    offloadRequired: boolean;
    credentialRef?: string;
  };
  operator?: {
    profileId: UUID;
    preferredName: string;
    handle?: string;
    roleSummary?: string;
    languages: string[];
    timezone?: string;
  };
  soul?: {
    profileId: UUID;
    name: string;
    summary: string;
    body: string;
    toneTags: string[];
    boundaries: string[];
    anchors: string[];
  };
  toolHints: Array<{
    name: string;
    risk: RiskLevel;
    route: "hub" | "native";
    /** Exact executable call spelling (proxy or passthrough form) when the tool is
     *  governed-invocable — the hint teaches the route instead of only naming it. */
    invoke?: string;
  }>;
  /** @deprecated Read `untrustedEvidence` and follow its governed pointer instead. */
  skillHints: ContextFrameLegacySkillHint[];
  /**
   * Passive, non-authoritative discovery evidence. This field is intentionally incapable of
   * carrying authored skill bytes: an explicit governed resource read is the only body path.
   */
  untrustedEvidence: ContextFrameUntrustedSkillEvidence[];
  included?: ContextFrameIncluded;
  resourceResolver?: ContextFrameResourceResolver;
  hydrationHints?: string[];
  // P5.R5: in-flight runs + open handoffs for one-call resume (non-included summary block).
  worklogDigest?: string[];
  activeRunsSummary?: ActiveRunsSummaryEntry[];
  openHandoffsSummary?: OpenHandoffSummaryEntry[];
  // Operations-layer v1 (ADR §3.2): compact pending-work queue (tasks assigned to the actor).
  // Spine block — omitted when empty; if dropped under a token budget it is recorded in
  // diagnostics.trimmed.spineBlocks, so absence never silently reads as "empty queue".
  pendingWork?: PendingWorkSection;
  deltaDigest?: ContextDeltaDigest;
  // P5.R7: which executor backends are actually live vs flagged-off vs unwired.
  executorBackends?: ExecutorBackendStatusMap;
  diagnostics: {
    bodyBytes: number;
    bodyTokens: number;
    /** Drop telemetry is outside the body budget. Budget drops = total - selection rejects. */
    retrievalDrops: {
      droppedRelevantCount: number;
      selectionRejectedRelevantCount: number;
    };
    truncatedCollections: ContextCollectionName[];
    // P1.A2: structured recall-quality signal — which retrieval arm served this frame and
    // whether it silently degraded (pgvector failure → in-memory token overlap). Mirrors
    // state.retrievalSummary.execution as a first-class diagnostic instead of a buried field.
    retrievalQuality: ContextRetrievalExecution;
    /** Same scope as retrievalQuality, checked without starting index repair. */
    retrievalMaintenance?: ContextRetrievalSummary["retrievalMaintenance"];
    // ctx-v3 T4: present ONLY when external-memory (mem0) hits were dropped from this frame
    // (boot deadline / provider failure) — the frame is honest about its own incompleteness.
    externalMemoryPending?: { reason: string; retry: string };
    relevanceJudge?: {
      used: boolean;
      available: boolean;
      sufficient?: boolean;
      cacheHit: boolean;
      candidateIds: string[];
      note?: string;
    };
    collections?: Partial<Record<RetrievalSourceKind, ContextFrameCollectionDiagnostics>>;
    /**
     * Explicit caller budgets/caps, kept separate from the legacy frame-only `budget`
     * fields so retrieval `budget.maxTokens` cannot be mistaken for `maxFrameTokens`.
     */
    requestDiagnostics?: ContextRequestDiagnostics;
    // Volatile render time lives in the diagnostics tail so boot-frame prefixes remain
    // byte-stable for prompt-cache reuse.
    renderedAsOf?: string;
    skillHintPlan?: {
      mode: "lexical" | "hybrid";
      provider: string;
      /** W0.3: did the semantic arm actually run, or was it skipped in preflight? */
      annAttempted?: boolean;
      degraded: boolean;
      degradedReason?: string;
      /** Secret-free execution telemetry for distinguishing ANN preflight/embed/search failures. */
      annExecution?: {
        status:
          | "skipped-budget"
          | "skipped-no-task"
          | "skipped-no-provider"
          | "skipped-no-actor"
          | "skipped-lexical-only"
          | "skipped-disabled"
          | "skipped-unused-boot"
          | "ok"
          | "empty"
          | "timeout"
          | "error";
        stage: "preflight" | "embedding" | "search" | "complete";
        elapsedMs: number;
        /** Whole-arm bound: an explicit caller override, else embed + search. */
        timeoutMs: number;
        /**
         * W0.3 split budgets — a timeout is attributable to the stage that owned it. OPTIONAL
         * because this is a DURABLE shape: rows persisted before the split (~3.5k of them) carry
         * only `timeoutMs`, and a reader that trusts a `required` annotation would be wrong about
         * every one of them.
         */
        embedTimeoutMs?: number;
        searchTimeoutMs?: number;
        embedMs?: number;
        searchMs?: number;
        searchLimit: number;
        cacheStatus: "not-checked" | "disabled" | "hit" | "miss";
      };
      candidateCounts: {
        ann: number;
        suppressed: number;
        /** Candidates scored after sourcing and session suppression, before score/limit rejection. */
        evaluated?: number;
        selected?: number;
        /** Scored candidates rejected before rendering; distinct from post-selection budget drops. */
        rejected?: number;
        delivered?: number;
        dropped?: number;
      };
      /** Why evaluated candidates did not enter the selected set. Budget trimming is `droppedReason`. */
      rejectionCounts?: {
        belowFloor: number;
        belowDominance: number;
        overLimit: number;
        belowSemanticQuality?: number;
        roleMismatch?: number;
      };
      /** Candidate identities before and after frame-budget trimming. */
      selectedSkillIds?: UUID[];
      deliveredSkillIds?: UUID[];
      /** Present only when selected hints were removed by the frame budget. */
      droppedReason?: "budget";
      selectionBasis: Array<"lexical" | "semantic-ann" | "session-throttle">;
    };
    // P2.A6/P1: present when the caller set maxFrameTokens or selected a purpose preset.
    // Retrieval trims first by item token estimate, followed by lazy pointers/spine blocks
    // and included sections; overBudget stays true if the irreducible frame still exceeds.
    budget?: {
      /** Compatibility fields remain below; these additive fields name the frame unit. */
      scope: "frame";
      requested: ContextFrameBudgetRequestDiagnostics["requested"];
      effective: ContextFrameBudgetRequestDiagnostics["effective"];
      returned: ContextFrameBudgetRequestDiagnostics["returned"];
      truncated: boolean;
      maxTokens: number;
      bodyTokens: number;
      droppedSections: ContextFrameInclude[];
      overBudget: boolean;
      /**
       * SP-9: sections the caller named in `include[]` that the budget could not deliver even
       * at their reserved floor. Present ONLY when at least one requested section was dropped,
       * so a frame with no explicit include stays byte-identical. `overBudget: true` with an
       * explicit ask therefore always names what was lost and what it would have cost.
       */
      droppedRequested?: ContextFrameRequestedIncludeDrop[];
    };
    trimmed?: {
      retrievalItems: Array<{
        id: UUID;
        sourceKind: RetrievalSourceKind;
        sourceId: UUID;
        estimatedTokens: number;
      }>;
      pointers: string[];
      spineBlocks: string[];
      includedSections: ContextFrameInclude[];
      /**
       * SP-9: requested array sections truncated to their reserved floor instead of dropped.
       * Present only when at least one requested section was floored.
       */
      requestedFloors?: ContextFrameRequestedIncludeFloor[];
    };
    wireBytes?: number;
    wireTokens?: number;
    hydration: ContextHydrationDiagnostics;
  };
}
export interface AgentDirectoryEntry {
  actorId: UUID;
  label: string;
  displayName: string;
  surface: AgentSurface;
  runtimeFamily: AgentRuntimeFamily;
  connectionMode: AgentConnectionMode;
  projectId?: UUID;
  capabilities: AgentCapability[];
}
export interface AgentConnectionContract {
  actorId?: UUID;
  label: string;
  displayName?: string;
  surface: AgentSurface;
  runtimeFamily: AgentRuntimeFamily;
  primaryMode: AgentConnectionMode;
  fallbackModes: AgentConnectionMode[];
  hooks: {
    sessionStart: string;
    preToolUse: string;
    postToolUse: string;
    stop: string;
  };
  heartbeat: {
    recommended: boolean;
    required: boolean;
    intervalSeconds?: number;
    reason: string;
  };
  webhook: {
    recommended: boolean;
    required: boolean;
    endpointName: string;
    reason: string;
  };
  consistencyRule: string;
}
export interface ToolRoutePlan {
  tool: ToolCatalogEntry;
  aliases: string[];
  requiresApproval: boolean;
  allowedWithoutApproval: boolean;
  reason: string;
}
export interface SkillExport {
  manifest: HubPackageManifest;
  markdown: string;
}
