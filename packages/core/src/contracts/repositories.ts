// Per-capability repository contracts — each interface is ONE capability's owned
// slice of the store surface: its collection appends plus its facade reads/writes.
// A capability never sees another capability's repository; cross-capability
// composites stay kernel concerns (named soft-refs), and the kernel ledgers live in
// kernel-ledgers.ts, deliberately out of reach of any repository.
//
// Documents is the pilot carve (the largest clean single-capability slice; its pure
// functional core in documents.ts already proves the seam). The remaining
// capabilities migrate here one slice PR at a time — see
// docs/architecture/sdk-foundation-program-2026-06-10.md, Track A.
//
// This module is type-only by design: tier-0 contracts carry no runtime code.

import type { AppendPersistOptions } from "./kernel-ledgers.js";
import type { OrphanWorkflowTaskCandidateInput } from "../data-lifecycle/orphan-task-receipts.js";
import type {
  PointOpResult,
  TaskNotePointValue,
  TaskStatusPointValue,
  TaskWritePointValue
} from "../point-operations.js";

import type {
  DocumentBacklinkInput,
  DocumentBacklinkResult,
  DocumentContentResult,
  DocumentContextInput,
  DocumentContextResult,
  DocumentGardenerInput,
  DocumentGardenerPlanResult,
  DocumentGraphInput,
  DocumentGraphResult,
  DocumentHistoryInput,
  DocumentHistoryResult,
  DocumentInventoryInput,
  DocumentInventoryResult,
  DocumentLinePatchInput,
  DocumentLinePatchResult,
  DocumentLineRangeInput,
  DocumentLineRangeResult,
  DocumentMoveInput,
  DocumentMutationResult,
  DocumentProvenanceInput,
  DocumentProvenanceResult,
  DocumentReadInput,
  DocumentRestoreInput,
  DocumentSearchInput,
  DocumentSearchResult,
  DocumentSemanticSearchInput,
  DocumentWriteInput
} from "../documents.js";
import type {
  BenchExperimentEventRecord,
  BenchTraceDecisionKind,
  BenchTraceRecord
} from "../bench-trace/index.js";
import type {
  LatencySpanQuery,
  LatencySpanRecord
} from "../latency/index.js";
import type {
  ActivateWorkspaceTuningOverrideInput,
  ListWorkspaceTuningOverridesInput,
  ProposeWorkspaceTuningOverrideInput,
  WorkspaceTuningOverrideRecord
} from "../tuning/index.js";
import type {
  AcpCapabilitySnapshot,
  AcpSession,
  AgentHandoff,
  AgentHeartbeat,
  AgentHarnessProfile,
  AgentSession,
  AgentSessionIntentState,
  AgentSurface,
  ActorScopeIntentState,
  ApprovalRequest,
  AgentTemplate,
  AgentTemplateInstall,
  AgentTemplateVersion,
  CapabilityRecipe,
  CapabilityRecipeVersion,
  CoachSuppression,
  ScratchpadNote,
  ScratchpadNoteOccurrence,
  WorklogEntry,
  WorkspaceSetupStep,
  CompactionArtifact,
  ContextSource,
  DelegationMessage,
  DelegationRecord,
  DocumentChunk,
  DocumentIndexJob,
  DocumentRecord,
  DocumentRevision,
  EncryptedPayload,
  FactRecord,
  DatasetRecord,
  DatasetIngestRecord,
  DatasetRowRecord,
  DatasetQueryRequest,
  DatasetQueryResult,
  GoalProfile,
  GoalResourceLink,
  OperationRecord,
  OperationDatasetLink,
  OperationCycleRecord,
  OperationBrief,
  HookEventRecord,
  HubActor,
  InboundEventRecord,
  McpConnection,
  MemoryOffloadCandidate,
  MemoryRecord,
  ReconcileMemoryProposal,
  ReconcileMemoryResult,
  ReconcileMemoryTrustedBinding,
  OwnerApiKeyRecord,
  KeyRecord,
  Project,
  RecipeRunPlan,
  ResourceContributor,
  ResourceCrew,
  ResourceCrewMember,
  ResourceMarking,
  ResourcePromotion,
  ResourceShareGrant,
  ResourceVersionRecord,
  RetrievalReceipt,
  RetrievalUsageRecord,
  SeatProfile,
  SeatTemplate,
  HealthScoreSnapshot,
  ForgeActionEvent,
  SkillAttributionEvent,
  SkillCandidate,
  SkillEmbeddingMetadata,
  SkillForgeCluster,
  SkillForgeFeedback,
  SkillForgeObservation,
  SkillImprovementRecommendation,
  SkillOutcomeEvent,
  SkillSyncState,
  SkillTombstone,
  SkillUsageRecord,
  SoulEvolutionEvent,
  SoulProfile,
  ToolCallReceipt,
  ToolCatalogEntry,
  ToolEnrichmentFeedback,
  ToolTrustPreset,
  TriggerRegistration,
  UUID,
  WorkflowSchedule,
  WorkflowTask,
  Workspace,
  WorkspaceSettingsPatch,
  WorkspaceExtensionInstall,
  WorkspaceMember,
  ShareableResourceKind
} from "../types.js";
import type { createCoachSuppression } from "../coach-suppression.js";
import type { createScratchpadNote, resolveScratchpadNote } from "../scratchpad.js";
import type { createWorklogEntry } from "../worklog.js";
import type { LedgerWindowCountQuery, LedgerWindowCounts, MetricSnapshot } from "../metric-snapshots.js";
import type { PolicyBundleRecord, PolicyRuleRecord, SetPolicyBundleStatusInput } from "../policy-authoring.js";
import type { ContextExposurePatch, ContextExposureRecord } from "../context/exposure.js";
import type {
  AdvanceWorkspaceSetupStepStoreInput,
  advanceWorkspaceSetupStep
} from "../setup-progress.js";
import type {
  AddResourceCrewMemberInput,
  ApproveResourcePromotionInput,
  CreateResourceCrewInput,
  GrantResourceShareInput,
  MarkResourceAudienceInput,
  PromoteResourceInput,
  RecordSkillContributionResult,
  RecordSkillContributionStoreInput,
  RevokeResourceShareInput,
} from "../sharing.js";
import type {
  RecipeImportInput,
  RecipeImportResult,
  RecipePlanRunInput,
  RecipePlanRunResult,
  RecipeValidationResult
} from "../recipes.js";
import type {
  AgentTemplateImportInput,
  AgentTemplateImportResult,
  AgentTemplateInstallInput,
  AgentTemplateInstallPlan,
  AgentTemplateInstallResult,
  AgentTemplatePlanInstallInput,
  AgentTemplateUninstallInput,
  AgentTemplateUninstallResult
} from "../agent-templates.js";
import type {
  CreateWorkflowScheduleInput,
  CreateWorkflowScheduleResult,
  ListWorkflowSchedulesInput,
  PauseWorkflowScheduleInput,
  RunDueWorkflowSchedulesInput,
  RunDueWorkflowSchedulesResult,
  RunWorkflowScheduleInput,
  RunWorkflowScheduleResult
} from "../scheduler.js";
import type {
  CancelWorkflowTaskInput,
  ClaimWorkflowTaskInput,
  CompleteWorkflowTaskInput,
  CreateWorkflowTaskInput,
  CreateWorkflowTaskResult,
  JoinFanoutInput,
  JoinFanoutResult,
  ListWorkflowTasksInput,
  ReadWorkflowTaskInput,
  WidenWorkflowTaskLaneClaimsInput
} from "../workflow-runs.js";
import type {
  DelegateBatchInput,
  DelegateBatchResult,
  DelegateTaskInput,
  DelegateTaskResult,
  DelegationEffectOptions
} from "../delegation.js";
import type {
  AcknowledgeDelegationGuidanceInput,
  AcknowledgeDelegationGuidanceResult,
  AnswerDelegationQuestionInput,
  AnswerDelegationQuestionResult,
  AskDelegationQuestionInput,
  AskDelegationQuestionResult,
  ExpireDelegationQuestionInput,
  ExpireDelegationQuestionResult,
  IssueDelegationGuidanceInput,
  IssueDelegationGuidanceResult,
  ListDelegationMessagesInput,
  ListDelegationMessagesResult,
  NoteDelegationProgressInput,
  NoteDelegationProgressResult,
  ReadDelegationMessageInput
} from "../delegation-messages.js";
import type {
  CompactionArtifactResult,
  CreateCompactionArtifactInput
} from "../compaction-artifacts.js";
import type {
  CreateTriggerRegistrationInput,
  RecordInboundEventAndDispatchInput,
  RecordInboundEventAndDispatchResult,
  RecordInboundEventInput,
  RecordInboundEventOnStoreResult,
  RegisterTriggerOnStoreResult
} from "../triggers.js";
import type {
  ConfirmMemoryOffloadInput,
  Mem0ImportResult,
  Mem0ImportStoreInput,
  bootstrapMem0Agent,
  createMem0OffloadCandidate
} from "../mem0.js";
import type {
  bindAgentToSeat,
  createSeatProfile,
  recordSeatProfileEvent,
  revokeAgentRegistration
} from "../crew.js";
import type {
  createSeatTemplate,
  updateSeatTemplate,
  CreateSeatTemplateInput,
  OnboardSeatFromTemplateInput,
  OnboardSeatFromTemplateResult,
  UpdateSeatTemplateInput
} from "../seat-templates.js";
import type {
  createGoalProfile,
  linkResourceToGoal,
  unlinkResourceFromGoal,
  updateGoalProfile
} from "../goals.js";
import type {
  CreateDatasetInput,
  IngestDatasetRowsInput,
  IngestDatasetRowsResult,
  UpdateDatasetInput,
  VoidDatasetIngestInput
} from "../datasets.js";
import type {
  AbandonOperationCycleInput,
  CloseOperationCycleInput,
  CloseOperationCycleResult,
  CompileOperationBriefInput,
  CreateOperationInput,
  LinkOperationDatasetInput,
  OpenOperationCycleInput,
  OpenOperationCycleResult,
  SetOperationStatusInput,
  UpdateOperationInput
} from "../operations.js";
import type {
  activateSessionExtension as activateSessionExtensionCore,
  bindExtensionToolToProject as bindExtensionToolToProjectCore,
  disableExtensionInstall as disableExtensionInstallCore,
  installExtension as installExtensionCore,
  ExtensionActivationResource,
  ExtensionBindingResource,
  ExtensionDisableResource,
  ExtensionMutationResult
} from "../extensions.js";
import type {
  addAgentSkill,
  enableConnector,
  registerMcpConnection,
  setWorkspaceHostExecution,
  ConnectorEnablement,
  SelfServiceResult,
  SetWorkspaceHostExecutionResult
} from "../self-service.js";
import type { mergeSkills, MergeSkillsResult } from "../skills-merge.js";
import type {
  ApplyModeInput,
  ApplyModeResult,
  ClearModeInput,
  ClearModeResult
} from "../modes.js";
import type {
  ToolTrustPresetInput,
  ToolTrustPresetPlan
} from "../trust-presets.js";
import type {
  AcpDescriptorResult,
  AcpSessionResult,
  AcpToolInvocationResult,
  CreateAcpDescriptorInput,
  CreateAcpSessionInput,
  InvokeAcpToolInput
} from "../acp.js";
import type {
  activateWorkspaceMember,
  changeWorkspaceMemberRole,
  disableWorkspaceMember,
  inviteWorkspaceMember
} from "../members.js";

export interface EnsureDocumentEmbeddingsInput {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  documentIds: UUID[];
  // Hard token ceiling for this pass: candidates are embedded in order until the next chunk would
  // exceed it (0 = embed nothing). Omitted = embed every stale chunk of the requested documents.
  maxTokens?: number;
}

export interface BenchTraceRepository {
  appendBenchTraces(records: BenchTraceRecord[]): Promise<void>;
  appendBenchExperimentEvents(records: BenchExperimentEventRecord[]): Promise<void>;
  appendBenchLatencySpans(records: LatencySpanRecord[]): Promise<void>;
  /** Authoritative scoped row count used by the production telemetry budget ladder. */
  countBenchLatencySpans(query: { workspaceId: UUID; projectId?: UUID }): Promise<number>;
  listBenchTraces(query: {
    workspaceId: UUID;
    projectId?: UUID;
    sessionRef?: string;
    decisionKind?: BenchTraceDecisionKind;
    since?: string;
    limit?: number;
  }): Promise<BenchTraceRecord[]>;
  listBenchExperimentEvents(query: {
    workspaceId: UUID;
    scenarioId?: string;
    runId?: string;
    since?: string;
    limit?: number;
  }): Promise<BenchExperimentEventRecord[]>;
  listBenchLatencySpans(query: LatencySpanQuery): Promise<LatencySpanRecord[]>;
}

export interface TuningOverrideRepository {
  proposeWorkspaceTuningOverride(input: ProposeWorkspaceTuningOverrideInput): Promise<{
    override: WorkspaceTuningOverrideRecord;
    approval: ApprovalRequest;
    receipt: ToolCallReceipt;
  }>;
  activateWorkspaceTuningOverride(input: ActivateWorkspaceTuningOverrideInput): Promise<{
    override: WorkspaceTuningOverrideRecord;
    receipt: ToolCallReceipt;
    version: ResourceVersionRecord;
    superseded: WorkspaceTuningOverrideRecord[];
  }>;
  listWorkspaceTuningOverrides(query: ListWorkspaceTuningOverridesInput): Promise<WorkspaceTuningOverrideRecord[]>;
  getActiveWorkspaceTuningOverride(workspaceId: UUID): Promise<WorkspaceTuningOverrideRecord | undefined>;
}

export interface EnsureDocumentEmbeddingsResult {
  requestedDocuments: number;
  candidateChunks: number;
  embedded: number;
  tokensEmbedded: number;
  deferred: number;
  warnings: string[];
}

/**
 * The documents capability: revision-tracked, audience-gated markdown knowledge.
 * Owns documents, document_revisions, document_chunks, and document_index_jobs.
 */
export interface DocumentsRepository {
  appendDocument(document: DocumentRecord): DocumentRecord;
  appendDocumentRevision(revision: DocumentRevision): DocumentRevision;
  appendDocumentChunk(chunk: DocumentChunk): DocumentChunk;
  appendDocumentIndexJob(job: DocumentIndexJob): DocumentIndexJob;
  listDocuments(input: Omit<DocumentInventoryInput, "dataset">): DocumentInventoryResult;
  upsertDocument(input: Omit<DocumentWriteInput, "dataset">): DocumentMutationResult & { version: ResourceVersionRecord };
  moveDocument(input: Omit<DocumentMoveInput, "dataset">): DocumentMutationResult & { version: ResourceVersionRecord };
  archiveDocument(input: Omit<DocumentWriteInput, "dataset"> & { documentId: UUID }): DocumentMutationResult & { version: ResourceVersionRecord };
  getDocumentContent(input: Omit<DocumentReadInput, "dataset"> & { surface?: AgentSurface }): DocumentContentResult;
  getDocumentContext(input: Omit<DocumentContextInput, "dataset">): DocumentContextResult;
  // Per-document Q&A over the same hybrid pipeline as searchDocumentsSemantic, scoped to one
  // document (context v3 T3). Supabase routes through the document-filtered RPC and re-applies
  // the viewer/revision gate; in-memory/JSONL runtimes degrade to the lexical getDocumentContext.
  getDocumentContextSemantic(input: Omit<DocumentContextInput, "dataset">): Promise<DocumentContextResult>;
  getDocumentLines(input: Omit<DocumentLineRangeInput, "dataset">): DocumentLineRangeResult;
  patchDocumentLines(input: Omit<DocumentLinePatchInput, "dataset">): DocumentLinePatchResult & { version: ResourceVersionRecord };
  getDocumentHistory(input: Omit<DocumentHistoryInput, "dataset">): DocumentHistoryResult;
  restoreDocumentRevision(input: Omit<DocumentRestoreInput, "dataset">): DocumentMutationResult & { version: ResourceVersionRecord };
  searchDocuments(input: Omit<DocumentSearchInput, "dataset">): DocumentSearchResult;
  // Semantic document search. Supabase routes through the Gemini + hybrid_retrieve_embeddings
  // pipeline and re-applies the per-viewer audience gate; in-memory/JSONL runtimes have no vector
  // backend and degrade to keyword searchDocuments.
  searchDocumentsSemantic(input: Omit<DocumentSemanticSearchInput, "dataset" | "hits">): Promise<DocumentSearchResult>;
  // Eagerly (re)embed semantic-retrieval rows for specific documents — the vault-sync warm path.
  // Unlike the opportunistic read-path repair (fixed per-read cap, best-effort silence), this
  // embeds every stale chunk of the requested documents up to an explicit token budget and reports
  // real counts. Optional: only stores with a vector backend implement it; in-memory/JSONL
  // runtimes retrieve via token overlap and need no embedding pass.
  ensureDocumentEmbeddings?(input: EnsureDocumentEmbeddingsInput): Promise<EnsureDocumentEmbeddingsResult>;
  // Oversight reads: inbound links and per-document provenance, both audience-gated to the viewer.
  getDocumentBacklinks(input: Omit<DocumentBacklinkInput, "dataset">): DocumentBacklinkResult;
  getDocumentProvenance(input: Omit<DocumentProvenanceInput, "dataset">): DocumentProvenanceResult;
  planDocumentGardener(input: Omit<DocumentGardenerInput, "dataset">): DocumentGardenerPlanResult;
  // Audience-gated note-link graph: nodes are documents visible to the viewer, edges are resolved
  // interlinks whose BOTH endpoints are visible. Pure rendering layout is the separate core export
  // computeDocumentGraphLayout. Like the other doc reads it is dataset-local (no vector backend).
  buildDocumentGraph(input: Omit<DocumentGraphInput, "dataset">): DocumentGraphResult;
}

// Provider acknowledgement result. `memory` remains absent until explicit reconcileMemory
// acceptance; an idempotent retry omits a new receipt and recovers the staged proposal.
export interface ConfirmMemoryOffloadStoreResult {
  memory?: MemoryRecord;
  candidate: MemoryOffloadCandidate;
  receipt?: ToolCallReceipt;
  reconciliationProposal?: ReconcileMemoryProposal;
  idempotent: boolean;
}

export interface ConfirmMemoryOffloadStoreInput extends ConfirmMemoryOffloadInput {
  actorId?: UUID;
}

/**
 * The memory capability: durable mem0-backed memory records plus the offload pipeline.
 * Owns memories, memory_offload_candidates, and the mem0 provider bootstrap/import paths.
 */
export interface MemoryRepository {
  appendFact(fact: FactRecord): FactRecord;
  /** Replay/fixture primitive. Authoritative writers use reconcileMemory. */
  appendMemory(memory: MemoryRecord): MemoryRecord;
  reconcileMemory(
    proposal: ReconcileMemoryProposal,
    binding: ReconcileMemoryTrustedBinding
  ): ReconcileMemoryResult | Promise<ReconcileMemoryResult>;
  bootstrapMem0Agent(input: Parameters<typeof bootstrapMem0Agent>[0]): ReturnType<typeof bootstrapMem0Agent>;
  createMem0OffloadCandidate(input: Parameters<typeof createMem0OffloadCandidate>[0]): ReturnType<typeof createMem0OffloadCandidate>;
  confirmMemoryOffload(input: ConfirmMemoryOffloadStoreInput): ConfirmMemoryOffloadStoreResult;
  importMem0Records(input: Mem0ImportStoreInput): Mem0ImportResult;
}

/** The session capability: per-session agent state. Owns agent_sessions. */
export interface SessionRepository {
  // M4: persist (or clear, with intent:null) the sanitized intent bound to a session under
  // AgentSession.state.intent. Upserts the session if it does not exist yet. Mints a receipt.
  setSessionIntentState(input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    sessionId: UUID;
    intent: AgentSessionIntentState | null;
    idempotencyKey?: string;
  }, options?: AppendPersistOptions): { session: AgentSession; receipt: ToolCallReceipt };
  setActorScopeIntentState(input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    intent: AgentSessionIntentState | null;
    idempotencyKey?: string;
  }, options?: AppendPersistOptions): { state?: ActorScopeIntentState; receipt: ToolCallReceipt };
}

/** The coach capability: nudge-suppression records. Owns coach_suppressions. */
export interface CoachRepository {
  appendCoachSuppression(record: CoachSuppression): CoachSuppression;
  createCoachSuppression(
    input: Parameters<typeof createCoachSuppression>[0]
  ): ReturnType<typeof createCoachSuppression>;
}

/** The scratchpad capability: internal agent friction/improvement notes. Owns scratchpad_notes. */
export type ScratchpadIntakeOutcome = "created" | "replayed" | "aggregated" | "reopened";

export interface ScratchpadIntakeRequest {
  record: ScratchpadNote;
  contentKey: string;
  normalizationVersion: number;
  occurrence: ScratchpadNoteOccurrence;
}

export interface ScratchpadIntakeResult {
  note: ScratchpadNote;
  outcome: ScratchpadIntakeOutcome;
}

export interface ScratchpadRepository {
  appendScratchpadNote(record: ScratchpadNote): ScratchpadNote;
  intakeScratchpadNote(request: ScratchpadIntakeRequest): Promise<ScratchpadIntakeResult>;
  findCorrelationPartnerId?(input: import("../scratchpad.js").FindCorrelationPartnerInput): Promise<UUID | undefined>;
  createScratchpadNote(
    input: Parameters<typeof createScratchpadNote>[0]
  ): ReturnType<typeof createScratchpadNote>;
  resolveScratchpadNote(
    input: Parameters<typeof resolveScratchpadNote>[0]
  ): ReturnType<typeof resolveScratchpadNote>;
}

/** The worklog capability: durable decisions, milestones, and direction changes. Owns worklog_entries. */
export interface WorklogRepository {
  appendWorklogEntry(record: WorklogEntry): WorklogEntry;
  createWorklogEntry(
    input: Parameters<typeof createWorklogEntry>[0]
  ): ReturnType<typeof createWorklogEntry>;
}

/** Durable append-only metric readings used for over-time comparisons. Owns metric_snapshots. */
export interface MetricSnapshotsRepository {
  appendMetricSnapshot(snapshot: MetricSnapshot): MetricSnapshot;
  /**
   * Authoritative COUNT(*) of hook_events + tool_call_receipts inside the scoped window, used as the
   * completeness check before freezing funnel/adoption metrics. Cheap head-count on the durable
   * backend (Supabase); a full-dataset count on backends whose snapshot() is always complete
   * (in-memory/JSONL/SQLite), where hydrated == authoritative and the gate is a no-op. Read-only,
   * runtime-only (never portable template content).
   */
  countLedgerWindow(query: LedgerWindowCountQuery): Promise<LedgerWindowCounts>;
}

/** Offer-to-render-to-outcome evidence for retrieval decisions. Owns context_exposures. */
export interface ContextExposuresRepository {
  appendContextExposures(records: readonly ContextExposureRecord[]): ContextExposureRecord[];
  patchContextExposures(patch: ContextExposurePatch): ContextExposureRecord[];
}

/** Operator first-run activation progress (PRD E3). Owns workspace_setup_progress. */
export interface SetupProgressRepository {
  appendWorkspaceSetupStep(record: WorkspaceSetupStep): WorkspaceSetupStep;
  advanceWorkspaceSetupStep(
    input: AdvanceWorkspaceSetupStepStoreInput
  ): ReturnType<typeof advanceWorkspaceSetupStep>;
}

/** The context-source capability: registered external context sources. Owns context_sources. */
export interface ContextSourceRepository {
  appendContextSource(source: ContextSource): ContextSource;
}

/** The retrieval capability: retrieval receipts and usage telemetry. Owns retrieval_receipts and retrieval_usage. */
export interface RetrievalRepository {
  appendRetrievalReceipt(receipt: RetrievalReceipt): RetrievalReceipt;
  appendRetrievalUsage(record: RetrievalUsageRecord): RetrievalUsageRecord;
}

/**
 * The sharing capability: audience markings, share grants, promotions, contributors, and crews.
 * Owns resource_markings, resource_share_grants, resource_promotions, resource_contributors,
 * resource_crews, and resource_crew_members.
 */
export interface SharingRepository {
  appendResourceMarking(marking: ResourceMarking, options?: { clearMaxAudience?: boolean }): ResourceMarking;
  appendResourceShareGrant(grant: ResourceShareGrant): ResourceShareGrant;
  appendResourcePromotion(promotion: ResourcePromotion): ResourcePromotion;
  appendResourceContributor(contributor: ResourceContributor): ResourceContributor;
  appendResourceCrew(crew: ResourceCrew): ResourceCrew;
  appendResourceCrewMember(member: ResourceCrewMember): ResourceCrewMember;
  markResourceAudience(input: MarkResourceAudienceInput): ResourceMarking;
  promoteResource(input: PromoteResourceInput): { promotion: ResourcePromotion; marking?: ResourceMarking; receipt: ToolCallReceipt };
  approveResourcePromotion(input: ApproveResourcePromotionInput): { promotion: ResourcePromotion; marking?: ResourceMarking; receipt: ToolCallReceipt };
  grantResourceShare(input: GrantResourceShareInput): { grant: ResourceShareGrant; receipt: ToolCallReceipt };
  revokeResourceShare(input: RevokeResourceShareInput): { grant: ResourceShareGrant; receipt: ToolCallReceipt };
  recordSkillContribution(input: RecordSkillContributionStoreInput): RecordSkillContributionResult;
  createResourceCrew(input: CreateResourceCrewInput): { crew: ResourceCrew; receipt: ToolCallReceipt };
  addResourceCrewMember(input: AddResourceCrewMemberInput): { member: ResourceCrewMember; receipt: ToolCallReceipt };
  /**
   * Optional authoritative point read of the audience rows for specific resources. Backends that
   * hydrate `resource_scope_bindings` through a bounded window (Supabase) implement it so a caller
   * admitting a resource by audience cannot read an out-of-window private marking as "unmarked".
   * Backends whose snapshot already holds every marking omit it.
   */
  ensureResourceAudienceLoaded?(input: {
    workspaceId: UUID;
    resourceKind: ShareableResourceKind;
    resourceIds: readonly UUID[];
  }): Promise<void>;
}

/** The handoff capability: cross-seat/surface work transfer. Owns agent_handoffs. */
export interface HandoffRepository {
  appendHandoff(handoff: AgentHandoff): AgentHandoff;
  markHandoffLoaded(handoffId: UUID, actorId: UUID, loadedAt?: string): AgentHandoff | undefined;
}

/**
 * The recipes capability: validated capability recipes plus import and run-planning.
 * Owns capability_recipes, capability_recipe_versions, and recipe_run_plans.
 */
export interface RecipesRepository {
  appendRecipe(recipe: CapabilityRecipe): CapabilityRecipe;
  appendRecipeVersion(version: CapabilityRecipeVersion): CapabilityRecipeVersion;
  appendRecipeRunPlan(plan: RecipeRunPlan): RecipeRunPlan;
  validateRecipe(input: { manifest: unknown }): RecipeValidationResult;
  importRecipe(input: RecipeImportInput): RecipeImportResult;
  planRecipeRun(input: RecipePlanRunInput): RecipePlanRunResult;
}

/** The workflow-tasks capability: delegated/fanned-out subtask lifecycle. Owns workflow_tasks. */
export interface WorkflowTasksRepository {
  appendWorkflowTask(task: WorkflowTask): WorkflowTask;
  createWorkflowTask(input: CreateWorkflowTaskInput): CreateWorkflowTaskResult;
  readWorkflowTask(input: ReadWorkflowTaskInput): WorkflowTask | undefined;
  readWorkflowTaskPoint(input: ReadWorkflowTaskInput): Promise<PointOpResult<TaskStatusPointValue>>;
  listWorkflowTasks(input: ListWorkflowTasksInput): WorkflowTask[];
  claimWorkflowTask(input: ClaimWorkflowTaskInput): CreateWorkflowTaskResult;
  claimWorkflowTaskPoint(input: ClaimWorkflowTaskInput): Promise<PointOpResult<TaskWritePointValue>>;
  /**
   * Cross-process claim reservation — PER-BACKEND ATOMICITY CONTRACT.
   *
   * Optional async sibling of {@link claimWorkflowTask}. When present (Supabase
   * only), the claim is a versioned compare-and-swap: the `claim_workflow_task_once`
   * RPC reserves the lease with a conditional `UPDATE … WHERE version = expected`
   * BEFORE any local side effect, so a racing fleet member that lost the CAS fails
   * loudly instead of being silently clobbered by a blind primary-key upsert.
   * Routed via `claimWorkflowTaskViaStore`, which falls back to the synchronous
   * single-writer {@link claimWorkflowTask} when this is absent.
   *
   * The in-memory snapshot status/lease guard in {@link claimWorkflowTask} only
   * serializes claimers that share ONE process and ONE dataset; it provides NO
   * cross-instance mutual exclusion. Concurrent-fleet claim atomicity is guaranteed
   * ONLY on Supabase. Multi-instance deployment on the InMemory/JSONL backends is
   * unsupported for workflow-claim enforcement — the same per-backend contract as
   * {@link ApprovalLedger.reserveApprovalConsumption}.
   */
  claimWorkflowTaskAtomic?(input: ClaimWorkflowTaskInput): Promise<CreateWorkflowTaskResult>;
  /**
   * Targeted enumeration of the A18 orphan population — every task in the EXACT scope whose
   * creation-receipt pointer is null — independent of the hydration window.
   *
   * Optional because it is a BACKEND read capability, not portable desired state. It exists
   * because `listWorkflowTasks` cannot answer this question on Supabase: the hydrated dataset
   * fetches terminal tasks behind an `updated_at >= cutoff` filter, and every orphan is an old
   * terminal row, so no row-window size can reach them. A backend without this degrades the
   * lifecycle scan to an honestly-labelled `windowed` coverage rather than a false `complete`
   * (see `data-lifecycle/orphan-task-receipts.ts`).
   */
  listOrphanWorkflowTaskCandidates?(
    input: OrphanWorkflowTaskCandidateInput
  ): Promise<WorkflowTask[]>;
  completeWorkflowTask(input: CompleteWorkflowTaskInput): CreateWorkflowTaskResult;
  completeWorkflowTaskPoint(input: CompleteWorkflowTaskInput): Promise<PointOpResult<TaskWritePointValue>>;
  cancelWorkflowTask(input: CancelWorkflowTaskInput): CreateWorkflowTaskResult;
  /** Orchestrator-gated append of lane claims to a live delegated task (lane-claim guard remedy). */
  widenWorkflowTaskLaneClaims(input: WidenWorkflowTaskLaneClaimsInput): CreateWorkflowTaskResult;
}

/** The schedules capability: recurring workflow schedules and their due-firing. Owns workflow_schedules. */
export interface SchedulesRepository {
  appendWorkflowSchedule(schedule: WorkflowSchedule): WorkflowSchedule;
  listWorkflowSchedules(input: ListWorkflowSchedulesInput): WorkflowSchedule[];
  createWorkflowSchedule(input: CreateWorkflowScheduleInput): CreateWorkflowScheduleResult;
  pauseWorkflowSchedule(input: PauseWorkflowScheduleInput): CreateWorkflowScheduleResult;
  runWorkflowScheduleNow(input: RunWorkflowScheduleInput): RunWorkflowScheduleResult;
  /**
   * Cross-process schedule-run reservation — PER-BACKEND ATOMICITY CONTRACT.
   *
   * Optional async sibling of {@link runWorkflowScheduleNow}. When present (Supabase
   * only), the due-run claim is a versioned compare-and-swap via the
   * `claim_workflow_schedule_once` RPC (conditional `UPDATE … WHERE status = 'active'
   * and version = expected`) taken BEFORE the run/task is materialized, so two
   * runners firing the same due schedule cannot both win — the loser no-ops
   * (skipped/existing) instead of double-firing the schedule. Routed via
   * `runWorkflowScheduleNowViaStore`, which falls back to the synchronous
   * single-writer {@link runWorkflowScheduleNow} when this is absent.
   *
   * Cross-instance mutual exclusion is guaranteed ONLY on Supabase; the InMemory/JSONL
   * backends are single-writer-per-process and unsupported for multi-instance
   * schedule-firing — the same per-backend contract as
   * {@link ApprovalLedger.reserveApprovalConsumption}.
   */
  runWorkflowScheduleNowAtomic?(input: RunWorkflowScheduleInput): Promise<RunWorkflowScheduleResult>;
  runDueWorkflowSchedules(input: RunDueWorkflowSchedulesInput): RunDueWorkflowSchedulesResult;
}

/**
 * The triggers capability: trigger registrations plus inbound-event ingress and dispatch.
 * Owns trigger_registrations and inbound_events.
 */
export interface TriggersRepository {
  appendTriggerRegistration(registration: TriggerRegistration): TriggerRegistration;
  appendInboundEvent(event: InboundEventRecord): InboundEventRecord;
  registerTrigger(input: CreateTriggerRegistrationInput): RegisterTriggerOnStoreResult;
  recordInboundEvent(input: RecordInboundEventInput): RecordInboundEventOnStoreResult;
  recordInboundEventAndDispatch(input: RecordInboundEventAndDispatchInput): RecordInboundEventAndDispatchResult;
  /**
   * Cross-process inbound-event dispatch — PER-BACKEND ATOMICITY CONTRACT.
   *
   * Optional async sibling of {@link recordInboundEventAndDispatch}. When present
   * (Supabase only), the inbound event row and the claimable triggered-run task are
   * materialized in one database transaction keyed by the inbound idempotency key
   * and the trigger-dispatch task idempotency key. Racing redeliveries converge on
   * one event and one task instead of relying on a local snapshot followed by blind
   * upserts. Routed via `recordInboundEventAndDispatchViaStore`, which falls back to
   * the synchronous single-writer helper when this is absent.
   *
   * Cross-instance mutual exclusion is guaranteed ONLY on Supabase; InMemory/JSONL
   * remain single-writer-per-process projections and are unsupported for
   * multi-instance trigger dispatch enforcement.
   */
  recordInboundEventAndDispatchAtomic?(input: RecordInboundEventAndDispatchInput): Promise<RecordInboundEventAndDispatchResult>;
}

/**
 * The delegation capability: parent→child task delegation, fan-out joins, and the
 * delegation-bridge dialogue. Owns delegation_records and delegation_messages.
 */
export interface DelegationRepository {
  appendDelegationRecord(record: DelegationRecord): DelegationRecord;
  appendDelegationMessage(message: DelegationMessage): DelegationMessage;
  delegateTask(input: DelegateTaskInput): DelegateTaskResult;
  delegateTaskAtomic?(input: DelegateTaskInput, options?: DelegationEffectOptions): Promise<DelegateTaskResult>;
  delegateBatch(input: DelegateBatchInput): DelegateBatchResult;
  delegateBatchAtomic?(input: DelegateBatchInput, options?: DelegationEffectOptions): Promise<DelegateBatchResult>;
  joinFanout(input: JoinFanoutInput): JoinFanoutResult;
  readDelegatedTask(input: ReadWorkflowTaskInput): WorkflowTask | undefined;
  // Delegation bridge dialogue (ADR delegation-bridge.v1): mid-flight ask/answer +
  // advise/ack + progress bound to a delegation's task + run. Pure logic lives in
  // delegation-messages.ts; stores delegate to the OnStore functions.
  askDelegationQuestion(input: AskDelegationQuestionInput): AskDelegationQuestionResult;
  answerDelegationQuestion(input: AnswerDelegationQuestionInput): AnswerDelegationQuestionResult;
  expireDelegationQuestionWithDefault(input: ExpireDelegationQuestionInput): ExpireDelegationQuestionResult;
  issueDelegationGuidance(input: IssueDelegationGuidanceInput): IssueDelegationGuidanceResult;
  acknowledgeDelegationGuidance(input: AcknowledgeDelegationGuidanceInput): AcknowledgeDelegationGuidanceResult;
  noteDelegationProgress(input: NoteDelegationProgressInput): NoteDelegationProgressResult;
  noteDelegationProgressPoint(input: NoteDelegationProgressInput): Promise<PointOpResult<TaskNotePointValue>>;
  listDelegationMessages(input: ListDelegationMessagesInput): ListDelegationMessagesResult;
  readDelegationMessage(input: ReadDelegationMessageInput): DelegationMessage | undefined;
  readDelegationMessagePoint(input: ReadDelegationMessageInput): Promise<PointOpResult<DelegationMessage>>;
}

/** The compaction capability: pre-compaction continuity artifacts. Owns compaction_artifacts. */
export interface CompactionRepository {
  appendCompactionArtifact(artifact: CompactionArtifact): CompactionArtifact;
  createCompactionArtifact(input: CreateCompactionArtifactInput): CompactionArtifactResult;
}

/** The souls capability: persona-continuity profiles and their evolution log. Owns soul_profiles and soul_events. */
export interface SoulsRepository {
  appendSoulProfile(profile: SoulProfile): SoulProfile;
  appendSoulEvent(event: SoulEvolutionEvent): SoulEvolutionEvent;
}

/** The crew capability: seat profiles, their event log, and agent↔seat bindings. Owns seat_profiles and agent_registrations. */
export interface CrewRepository {
  createSeatProfile(input: Parameters<typeof createSeatProfile>[0]): ReturnType<typeof createSeatProfile>;
  recordSeatProfileEvent(input: Parameters<typeof recordSeatProfileEvent>[0]): ReturnType<typeof recordSeatProfileEvent>;
  readSeatProfile(input: ReadSeatProfileInput): Promise<SeatProfile | undefined>;
  bindAgentToSeat(input: Parameters<typeof bindAgentToSeat>[0]): ReturnType<typeof bindAgentToSeat>;
  revokeAgentRegistration(input: Parameters<typeof revokeAgentRegistration>[0]): ReturnType<typeof revokeAgentRegistration>;
}

export interface ReadSeatProfileInput {
  workspaceId: UUID;
  profileId: UUID;
}

/** The seat-templates capability: reusable seat blueprints and template-driven onboarding. Owns seat_templates. */
export interface SeatTemplateRepository {
  appendSeatTemplate(template: SeatTemplate): SeatTemplate;
  createSeatTemplate(input: Omit<CreateSeatTemplateInput, "dataset">): ReturnType<typeof createSeatTemplate>;
  updateSeatTemplate(input: Omit<UpdateSeatTemplateInput, "dataset">): ReturnType<typeof updateSeatTemplate>;
  onboardSeatFromTemplate(input: OnboardSeatFromTemplateInput): OnboardSeatFromTemplateResult;
}

/**
 * The goals capability: named, versioned context-lens profiles plus resource→goal links.
 * Owns goal_profiles and goal_resource_links.
 */
export interface GoalsRepository {
  appendGoalProfile(goal: GoalProfile): GoalProfile;
  appendGoalResourceLink(link: GoalResourceLink): GoalResourceLink;
  createGoalProfile(input: Parameters<typeof createGoalProfile>[0]): ReturnType<typeof createGoalProfile> & { version: ResourceVersionRecord };
  updateGoalProfile(input: Parameters<typeof updateGoalProfile>[0]): ReturnType<typeof updateGoalProfile> & { version: ResourceVersionRecord };
  linkResourceToGoal(input: Parameters<typeof linkResourceToGoal>[0]): ReturnType<typeof linkResourceToGoal> & { version: ResourceVersionRecord };
  unlinkResourceFromGoal(input: Parameters<typeof unlinkResourceFromGoal>[0]): ReturnType<typeof unlinkResourceFromGoal> & { version: ResourceVersionRecord };
}

/**
 * The datasets capability (Operations Layer v1): the typed, append-only, queryable observation
 * store. Owns datasets, dataset_ingests, dataset_rows. Query runs the safe DSL — TS evaluator on
 * the in-memory/JSONL backends, the dataset_query SECURITY DEFINER RPC on Supabase.
 */
export interface DatasetsRepository {
  appendDataset(record: DatasetRecord): DatasetRecord;
  appendDatasetIngest(record: DatasetIngestRecord): DatasetIngestRecord;
  appendDatasetRow(record: DatasetRowRecord): DatasetRowRecord;
  createDataset(input: Omit<CreateDatasetInput, "dataset">): { record: DatasetRecord; receipt: ToolCallReceipt; version: ResourceVersionRecord };
  updateDataset(input: Omit<UpdateDatasetInput, "dataset">): { record: DatasetRecord; receipt: ToolCallReceipt; version: ResourceVersionRecord };
  ingestDatasetRows(input: Omit<IngestDatasetRowsInput, "dataset">): IngestDatasetRowsResult;
  voidDatasetIngest(input: Omit<VoidDatasetIngestInput, "dataset">): { ingest: DatasetIngestRecord; receipt: ToolCallReceipt };
  queryDataset(input: { workspaceId: UUID; projectId?: UUID; request: DatasetQueryRequest }): Promise<DatasetQueryResult>;
}

/**
 * The operations capability (Operations Layer v1): the named living binding + per-cycle
 * compounding ledger. Owns operations, operation_dataset_links, operation_cycles.
 */
export interface OperationsRepository {
  appendOperation(record: OperationRecord): OperationRecord;
  appendOperationDatasetLink(link: OperationDatasetLink): OperationDatasetLink;
  appendOperationCycle(cycle: OperationCycleRecord): OperationCycleRecord;
  createOperation(input: Omit<CreateOperationInput, "dataset">): { record: OperationRecord; receipt: ToolCallReceipt; version: ResourceVersionRecord };
  updateOperation(input: Omit<UpdateOperationInput, "dataset">): { record: OperationRecord; receipt: ToolCallReceipt; version: ResourceVersionRecord };
  setOperationStatus(input: Omit<SetOperationStatusInput, "dataset">): { record: OperationRecord; receipt: ToolCallReceipt; version: ResourceVersionRecord };
  linkOperationDataset(input: Omit<LinkOperationDatasetInput, "dataset">): { link: OperationDatasetLink; receipt: ToolCallReceipt };
  openOperationCycle(input: OpenOperationCycleInput): OpenOperationCycleResult;
  /**
   * Cross-process cycle-open reservation — PER-BACKEND ATOMICITY CONTRACT (amendment v1.1 #2).
   *
   * Optional async sibling of {@link openOperationCycle}. When present (Supabase only), the open is
   * a CAS insert via the `operation_cycle_open_once` RPC: the cycle row (id + max+1 cycle_number)
   * is reserved under the `operation_cycles_single_open_idx` partial unique index BEFORE the run/
   * task/receipt are materialized, so two racing openers cannot both win — the loser converges on
   * the typed `cycle_already_open` outcome (recording the `cycle_overrun` run event) instead of a
   * second open cycle. Routed via `openOperationCycleViaStore`, which falls back to the synchronous
   * single-writer {@link openOperationCycle} when this is absent. Cross-instance mutual exclusion
   * is guaranteed ONLY on Supabase; InMemory/JSONL are single-writer-per-process — the same
   * per-backend contract as {@link WorkflowTasksRepository.claimWorkflowTaskAtomic}.
   */
  openOperationCycleAtomic?(input: OpenOperationCycleInput): Promise<OpenOperationCycleResult>;
  closeOperationCycle(input: CloseOperationCycleInput): CloseOperationCycleResult;
  abandonOperationCycle(input: AbandonOperationCycleInput): CloseOperationCycleResult;
  compileOperationBrief(input: CompileOperationBriefInput): OperationBrief;
}

/**
 * The extensions capability: workspace extension installs, tool-to-project bindings,
 * session activations, plus MCP connections and Composio connector enablement.
 * Owns workspace_extension_installs, project_tool_bindings, session_extension_activations,
 * mcp_connections, and integration_connections.
 */
export interface ExtensionsRepository {
  appendTool(tool: ToolCatalogEntry): ToolCatalogEntry;
  installExtension(input: Parameters<typeof installExtensionCore>[0]): ExtensionMutationResult<WorkspaceExtensionInstall>;
  disableExtensionInstall(input: Parameters<typeof disableExtensionInstallCore>[0]): ExtensionMutationResult<ExtensionDisableResource>;
  bindExtensionToolToProject(input: Parameters<typeof bindExtensionToolToProjectCore>[0]): ExtensionMutationResult<ExtensionBindingResource>;
  activateSessionExtension(input: Parameters<typeof activateSessionExtensionCore>[0]): ExtensionMutationResult<ExtensionActivationResource>;
  registerMcpConnection(input: Parameters<typeof registerMcpConnection>[0]): SelfServiceResult<McpConnection>;
  enableConnector(input: Parameters<typeof enableConnector>[0]): SelfServiceResult<ConnectorEnablement>;
}

/**
 * The ACP capability: Agent Connect Protocol descriptors, sessions, capability snapshots,
 * and bridged tool invocation. Owns acp_sessions and acp_capability_snapshots.
 */
export interface AcpRepository {
  appendAcpSession(session: AcpSession): AcpSession;
  appendAcpCapabilitySnapshot(snapshot: AcpCapabilitySnapshot): AcpCapabilitySnapshot;
  createAcpDescriptor(input: CreateAcpDescriptorInput): AcpDescriptorResult;
  createAcpSession(input: CreateAcpSessionInput): AcpSessionResult;
  invokeAcpTool(input: InvokeAcpToolInput): Promise<AcpToolInvocationResult>;
}

/** Point-read key for {@link WorkspaceRepository.readAgentIdentity}. */
export interface ReadAgentIdentityInput {
  /** The workspace the caller is already authorized for. This is the read's security boundary. */
  workspaceId: UUID;
  /** The identity being asked about. */
  actorId: UUID;
}

/** The workspace capability: workspace, project, and agent identity records. */
export interface WorkspaceRepository {
  appendWorkspace(workspace: Workspace): Workspace;
  updateWorkspaceSettings(workspaceId: UUID, settings: WorkspaceSettingsPatch): Workspace;
  setWorkspaceHostExecution(input: Omit<Parameters<typeof setWorkspaceHostExecution>[0], "dataset">): SetWorkspaceHostExecutionResult;
  appendProject(project: Project): Project;
  appendActor(actor: HubActor): HubActor;
  /**
   * Targeted, window-independent point read of ONE agent identity inside ONE workspace.
   *
   * REQUIRED on every backend (unlike `listOrphanWorkflowTaskCandidates`, which is a backend
   * capability): an authorization decision must not silently degrade to "answered from whatever
   * happened to be hydrated" on a backend that lacks the read. On the dataset-backed backends it
   * IS the relation scan; on Supabase it is a keyed `agent_identities` select.
   *
   * It exists because `dataset.actors` is a newest-first row window (`REFRESH_ROW_WINDOW`,
   * `agent_identities` included), so a workspace with more identities than the window does not
   * hold every seat row in memory, and an older-but-legitimate identity is absent from the
   * snapshot. Answering an existence question from that snapshot returns "no" for a row that
   * exists — which is how the web run-timeline wall 403'd a real seat (FW-F2).
   *
   * Scope contract: the workspace filter is the authorization boundary and is applied by the
   * store. PROJECT scoping is deliberately NOT applied here — the row carries its own
   * `projectId`, and the caller decides with `agentIdentityInScope`, so "bound to another
   * project" stays distinguishable from "does not exist". Returns `undefined` when no identity
   * with that id exists in that workspace.
   *
   * Stays on the identity diet: it must read `agent_identities` (plus whatever scope resolution
   * the backend already caches) and never trigger a wide facet hydration.
   */
  readAgentIdentity(input: ReadAgentIdentityInput): Promise<HubActor | undefined>;
}

/** Bounded latest-presence rows, one per workspace+actor+surface. */
export interface AgentPresenceRepository {
  upsertAgentHeartbeat(heartbeat: AgentHeartbeat): AgentHeartbeat;
  listAgentHeartbeats(input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId?: UUID;
    surface?: AgentSurface;
  }): AgentHeartbeat[];
}

/**
 * The workspace-members capability: member records plus the invite/activate/role-change/disable
 * lifecycle. Owns workspace_members.
 */
export interface WorkspaceMembersRepository {
  appendWorkspaceMember(member: WorkspaceMember): WorkspaceMember;
  updateWorkspaceMember(member: WorkspaceMember): WorkspaceMember;
  inviteWorkspaceMember(input: Parameters<typeof inviteWorkspaceMember>[0]): ReturnType<typeof inviteWorkspaceMember>;
  activateWorkspaceMember(input: Parameters<typeof activateWorkspaceMember>[0]): ReturnType<typeof activateWorkspaceMember>;
  changeWorkspaceMemberRole(input: Parameters<typeof changeWorkspaceMemberRole>[0]): ReturnType<typeof changeWorkspaceMemberRole>;
  disableWorkspaceMember(input: Omit<Parameters<typeof disableWorkspaceMember>[0], "dataset">): ReturnType<typeof disableWorkspaceMember>;
}

/** The owner-API-key capability: owner-scoped API key records. Owns owner_api_keys. */
export interface OwnerApiKeyRepository {
  appendOwnerApiKey(key: OwnerApiKeyRecord): OwnerApiKeyRecord;
  updateOwnerApiKey(key: OwnerApiKeyRecord): OwnerApiKeyRecord;
}

/** The secrets capability: encrypted workspace-secret payloads plus their encryption keys. */
export interface SecretsRepository {
  appendKeyRecord(key: KeyRecord): KeyRecord;
  deleteKeyRecord(keyId: UUID): KeyRecord | undefined;
  appendEncryptedPayload(payload: EncryptedPayload): EncryptedPayload;
  replaceEncryptedPayload(previousId: UUID, payload: EncryptedPayload): EncryptedPayload;
  deleteEncryptedPayload(payloadId: UUID): EncryptedPayload | undefined;
}

/** The modes capability: apply/clear the active operating mode on a scope. */
export interface ModesRepository {
  applyMode(input: ApplyModeInput): ApplyModeResult;
  clearMode(input: ClearModeInput): ClearModeResult;
}

/** The harness capability: per-session agent harness profiles. Owns harness_profiles. */
export interface HarnessRepository {
  appendHarnessProfile(profile: AgentHarnessProfile): AgentHarnessProfile;
}

/** The trust-preset capability: per-tool trust presets and their planning. Owns tool_trust_presets. */
export interface TrustPresetRepository {
  appendToolTrustPreset(preset: ToolTrustPreset): ToolTrustPreset;
  upsertToolTrustPreset(input: ToolTrustPresetInput): ToolTrustPresetPlan;
}

/** Authored Cedar policy rows and their runtime activation state. */
export interface PolicyAuthoringRepository {
  appendPolicyBundle(bundle: PolicyBundleRecord): PolicyBundleRecord;
  upsertPolicyRule(rule: PolicyRuleRecord): PolicyRuleRecord;
  setPolicyBundleStatus(input: SetPolicyBundleStatusInput): PolicyBundleRecord;
}

/** The enrichment-feedback capability: tool-enrichment feedback signals. Owns tool_enrichment_feedback. */
export interface EnrichmentFeedbackRepository {
  appendToolEnrichmentFeedback(feedback: ToolEnrichmentFeedback): ToolEnrichmentFeedback;
}

/** The host-hook capability: inbound host hook events. Owns hook_events. */
export interface HostHookRepository {
  appendHookEvent(event: HookEventRecord): HookEventRecord;
}

/**
 * Store-side skill embedding ANN search (skills.continuous-learning.v1 D2). A query embedding
 * plus its exact embedding space (provider/model/inputVersion/dims) and workspace/project scope;
 * the store returns the nearest skill candidates by cosine distance. The space fields are
 * load-bearing: the search MUST only rank skills whose embedding lives in the query's space, so a
 * remote (openai-compatible) query never ranks a legacy gemini/lexical vector and vice versa.
 */
export interface SearchSkillsByEmbeddingInput {
  workspaceId: UUID;
  projectId?: UUID;
  queryEmbedding: number[];
  queryEmbeddingMetadata: SkillEmbeddingMetadata;
  /** Top-K; the store clamps this to `skillForge.annCandidateLimit`. Defaults to the cap. */
  limit?: number;
  /** Include `archived`/`deprecated` skills (default false). */
  includeArchived?: boolean;
  /**
   * The actor the caller will apply audience and pre-publication visibility for. It never narrows
   * or widens the search: a store that hydrates identities through a bounded window uses it to
   * point-read that one identity (inside this same workspace/project scope) alongside the
   * candidates' authors, so a viewer outside the window is not left unresolved and failed closed
   * against their own drafts (SEC-1.c). Stores that hold every identity ignore it.
   */
  viewerActorId?: UUID;
}

/**
 * The skills capability: skill usage/candidates, the Skill Forge observation/cluster/feedback
 * loop, and self-service skill onboarding. Owns skill_usage, skill_candidates, and the
 * skill_forge_* collections.
 */
export interface SkillsRepository {
  /**
   * Nearest skill candidates to a query embedding, ranked by ascending cosine distance and
   * space-filtered to the query's embedding space (D2). Supabase runs this as a SQL ANN over the
   * existing `skill_candidates_embedding_idx`; in-memory/JSONL run a guarded cosine scan. Async
   * across all backends (mirrors `searchDocumentsSemantic`) so the Supabase RPC can stay off the
   * hot hydrate path.
   */
  searchSkillsByEmbedding(input: SearchSkillsByEmbeddingInput): Promise<SkillCandidate[]>;
  appendSkillUsage(record: SkillUsageRecord, options?: AppendPersistOptions): SkillUsageRecord;
  appendSkillOutcomeEvent(event: SkillOutcomeEvent, options?: AppendPersistOptions): SkillOutcomeEvent;
  appendSkillAttributionEvent(event: SkillAttributionEvent, options?: AppendPersistOptions): SkillAttributionEvent;
  appendForgeActionEvent(event: ForgeActionEvent, options?: AppendPersistOptions): ForgeActionEvent;
  appendSkillCandidate(skill: SkillCandidate): SkillCandidate;
  upsertSkillSyncState(state: SkillSyncState): SkillSyncState;
  listSkillSyncStates(input: { workspaceId: UUID; projectId?: UUID; scope?: SkillSyncState["scope"] }): SkillSyncState[];
  appendSkillTombstone(tombstone: SkillTombstone): SkillTombstone;
  listSkillTombstones(input: {
    workspaceId: UUID;
    projectId?: UUID;
    slug?: string;
    canonicalKey?: string;
    archivedSkillId?: UUID;
    cause?: SkillTombstone["cause"];
    limit?: number;
  }): SkillTombstone[];
  appendSkillImprovement(recommendation: SkillImprovementRecommendation): SkillImprovementRecommendation;
  listSkillImprovements(input: { workspaceId: UUID; projectId?: UUID; status?: SkillImprovementRecommendation["status"]; limit?: number }): SkillImprovementRecommendation[];
  appendHealthScoreSnapshot(snapshot: HealthScoreSnapshot): HealthScoreSnapshot;
  listHealthScoreSnapshots(input: { workspaceId: UUID; projectId?: UUID; limit?: number }): HealthScoreSnapshot[];
  appendSkillForgeObservation(observation: SkillForgeObservation): SkillForgeObservation;
  appendSkillForgeCluster(cluster: SkillForgeCluster): SkillForgeCluster;
  compareAndSetSkillForgeCluster(cluster: SkillForgeCluster, expectedRevision: number): Promise<boolean>;
  appendSkillForgeFeedback(feedback: SkillForgeFeedback): SkillForgeFeedback;
  addAgentSkill(input: Parameters<typeof addAgentSkill>[0]): SelfServiceResult<SkillCandidate>;
  mergeSkills(input: Parameters<typeof mergeSkills>[1]): MergeSkillsResult;
}

/**
 * The agent-templates capability: reusable agent setups (soul + goal + policy + recipes
 * + connections + schedules + harness) authored once and installed onto a surface.
 * Owns agent_templates, agent_template_versions, agent_template_installs.
 */
export interface AgentTemplatesRepository {
  appendAgentTemplate(template: AgentTemplate): AgentTemplate;
  appendAgentTemplateVersion(version: AgentTemplateVersion): AgentTemplateVersion;
  appendAgentTemplateInstall(install: AgentTemplateInstall): AgentTemplateInstall;
  importAgentTemplate(input: AgentTemplateImportInput): AgentTemplateImportResult;
  planAgentTemplateInstall(input: AgentTemplatePlanInstallInput): AgentTemplateInstallPlan;
  installAgentTemplate(input: AgentTemplateInstallInput): AgentTemplateInstallResult;
  installAgentTemplateAtomic?(input: AgentTemplateInstallInput): Promise<AgentTemplateInstallResult>;
  uninstallAgentTemplate(input: AgentTemplateUninstallInput): AgentTemplateUninstallResult;
}
