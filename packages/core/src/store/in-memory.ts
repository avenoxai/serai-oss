import { compareIsoInstants, isoInstantToEpochMs } from "../iso-instant.js";
import { UnknownWorkspaceError } from "../context/scope.js";
import { promoteAgentEnrollmentScopeInDataset, type PromoteAgentEnrollmentScopeInput } from "../agent-enrollment.js";
import { hasGovernancePrivilege, resolveActorAccess } from "../access.js";
import { hasCommittedApprovalEffect, APPROVAL_DECISION_RUN_EVENT_SKIP_KEY, approvalDecisionRunEventSkipReason, approvalLifetimeState, createApprovalPlan, findApprovalRequestReplay, isHostExecutionTicketApproval, listPendingApprovalsFromDataset, type ApprovalInput, type ApprovalPlan, type ExpireApprovalStoreInput, type ListPendingApprovalsInput, type ListPendingApprovalsResult } from "../approvals.js";
import { buildContextBundle, persistContextArtifacts } from "../context.js";
import type {
  BenchExperimentEventRecord,
  BenchTraceDecisionKind,
  BenchTraceRecord
} from "../bench-trace/index.js";
import type {
  LatencySpanQuery,
  LatencySpanRecord
} from "../latency/index.js";
import {
  buildDocumentGraph as buildDocumentGraphCore,
  getDocumentBacklinks as getDocumentBacklinksCore,
  getDocumentContent as getDocumentContentCore,
  getDocumentContext as getDocumentContextCore,
  getDocumentHistory as getDocumentHistoryCore,
  getDocumentLines as getDocumentLinesCore,
  getDocumentProvenance as getDocumentProvenanceCore,
  listDocumentInventory as listDocumentInventoryCore,
  searchDocuments as searchDocumentsCore
} from "../documents/queries.js";
import {
  archiveDocument as archiveDocumentCore,
  patchDocumentLines as patchDocumentLinesCore,
  restoreDocumentRevision as restoreDocumentRevisionCore,
  upsertDocument as upsertDocumentCore,
  withDocumentWriteDenialReceipt
} from "../documents/write.js";
import { documentMutationHookEvent } from "../documents/events.js";
import { moveDocument as moveDocumentCore } from "../documents/move.js";
import { planDocumentGardener as planDocumentGardenerCore } from "../documents/lifecycle.js";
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
import { createFeatureCheckpoint, createResourceVersion } from "../versioning.js";
import type { SkillImprovementWorkItemRecommendation } from "../skill-gardener.js";
import {
  activeWorkspaceTuningOverride,
  assertValidTuningOverrideValues,
  createWorkspaceTuningOverrideRecord,
  DEFAULT_TUNING_VERSION,
  governanceKnobsForOverrideValues,
  listWorkspaceTuningOverridesFromRecords,
  nextWorkspaceTuningRevision,
  type ActivateWorkspaceTuningOverrideInput,
  type ListWorkspaceTuningOverridesInput,
  type ProposeWorkspaceTuningOverrideInput,
  type WorkspaceTuningOverrideRecord
} from "../tuning/index.js";
import {
  applyMem0ImportPlan,
  assertMem0ImportApplyAuthorized,
  bootstrapMem0Agent,
  buildMemoryReconciliationProposalFromOffload,
  confirmMemoryOffload as confirmMemoryOffloadOnDataset,
  createMem0OffloadCandidate,
  findMemoryOffloadCandidate,
  planMem0Import,
  type ConfirmMemoryOffloadInput,
  type Mem0ImportResult,
  type Mem0ImportStoreInput
} from "../mem0.js";
import {
  applyMemorySupersession,
  createMemoryRecord,
  reconcileMemoryOnDataset,
  type MemoryDraftInput
} from "../memory.js";
import { listAgentHeartbeatsInDataset, upsertAgentHeartbeatInDataset, type ListAgentHeartbeatsInput } from "../agent-heartbeats.js";
import { applyFactSupersession, assertStorableFact } from "../facts.js";
import { createReceipt, hashReceipt, sha256 } from "../receipt.js";
import { normalizeMcpToolRiskPin } from "../extensions/shared.js";
import {
  POINT_OPERATION_MESSAGES,
  isPointOperationUnavailableError,
  type EnrollmentPointValue,
  type PointOpResult,
  type TaskNotePointValue,
  type TaskStatusPointValue,
  type TaskWritePointValue
} from "../point-operations.js";
import { readActorScopeIntent, storedSessionIntentFromValue } from "../session-intent.js";
import {
  importRecipeOnStore,
  planRecipeRunOnStore,
  validateRecipeManifest,
  type RecipeImportInput,
  type RecipeImportResult,
  type RecipePlanRunInput,
  type RecipePlanRunResult,
  type RecipeValidationResult
} from "../recipes.js";
import {
  importAgentTemplateOnStore,
  installAgentTemplateOnStore,
  planAgentTemplateInstallOnStore,
  uninstallAgentTemplateOnStore,
  type AgentTemplateImportInput,
  type AgentTemplateImportResult,
  type AgentTemplateInstallInput,
  type AgentTemplateInstallPlan,
  type AgentTemplateInstallResult,
  type AgentTemplatePlanInstallInput,
  type AgentTemplateUninstallInput,
  type AgentTemplateUninstallResult
} from "../agent-templates.js";
import {
  createCompactionArtifactOnStore,
  type CompactionArtifactResult,
  type CreateCompactionArtifactInput
} from "../compaction-artifacts.js";
import {
  delegateBatchOnStore,
  delegateTaskOnStore,
  loadSourcesFromDataset,
  readDelegatedTaskFromDataset,
  type DelegateBatchInput,
  type DelegateBatchResult,
  type DelegateTaskInput,
  type DelegateTaskResult,
  type LoadSourcesInput,
  type LoadSourcesResult
} from "../delegation.js";
import {
  acknowledgeDelegationGuidanceOnStore,
  answerDelegationQuestionOnStore,
  askDelegationQuestionOnStore,
  delegationProgressCollisionResult,
  delegationProgressReplayMatches,
  expireDelegationQuestionWithDefaultOnStore,
  issueDelegationGuidanceOnStore,
  listDelegationMessagesFromDataset,
  noteDelegationProgressOnStore,
  readDelegationMessageFromDataset,
  sweepExpiredDelegationQuestionsOnStore,
  type AcknowledgeDelegationGuidanceInput,
  type AcknowledgeDelegationGuidanceResult,
  type AnswerDelegationQuestionInput,
  type AnswerDelegationQuestionResult,
  type AskDelegationQuestionInput,
  type AskDelegationQuestionResult,
  type ExpireDelegationQuestionInput,
  type ExpireDelegationQuestionResult,
  type IssueDelegationGuidanceInput,
  type IssueDelegationGuidanceResult,
  type ListDelegationMessagesInput,
  type ListDelegationMessagesResult,
  type NoteDelegationProgressInput,
  type NoteDelegationProgressResult,
  type ReadDelegationMessageInput,
  type SweepExpiredDelegationQuestionsInput,
  type SweepExpiredDelegationQuestionsResult
} from "../delegation-messages.js";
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
import {
  createWorkflowScheduleOnStore,
  listWorkflowSchedules,
  pauseWorkflowScheduleOnStore,
  runDueWorkflowSchedulesOnStore,
  runWorkflowScheduleNowOnStore
} from "./scheduler-adapter.js";
import {
  cancelWorkflowTaskOnStore,
  claimWorkflowTaskOnStore,
  completeWorkflowTaskOnStore,
  createWorkflowTaskOnStore,
  joinFanoutOnStore,
  listWorkflowTasksFromDataset,
  readWorkflowTaskFromDataset,
  widenWorkflowTaskLaneClaimsOnStore,
  workflowTaskCompletionQuestionGuardError,
  type CancelWorkflowTaskInput,
  type ClaimWorkflowTaskInput,
  type CompleteWorkflowTaskInput,
  type CreateWorkflowTaskInput,
  type CreateWorkflowTaskResult,
  type JoinFanoutInput,
  type JoinFanoutResult,
  type ListWorkflowTasksInput,
  type ReadWorkflowTaskInput,
  type WidenWorkflowTaskLaneClaimsInput
} from "../workflow-runs.js";
import {
  createAcpDescriptorOnStore,
  createAcpSessionOnStore,
  invokeAcpToolOnStore,
  type AcpDescriptorResult,
  type AcpSessionResult,
  type AcpToolInvocationResult,
  type CreateAcpDescriptorInput,
  type CreateAcpSessionInput,
  type InvokeAcpToolInput
} from "../acp.js";
import { createToolTrustPreset, type ToolTrustPresetInput, type ToolTrustPresetPlan } from "../trust-presets.js";
import {
  applyModeOnStore,
  clearModeOnStore,
  type ApplyModeInput,
  type ApplyModeResult,
  type ClearModeInput,
  type ClearModeResult
} from "../modes.js";
import { createDiagnosticsBundleOnStore, type DiagnosticsBundleInput, type DiagnosticsBundleResult } from "../diagnostics.js";
import { buildPolicyTimeline, type PolicyTimelineInput } from "../policy-timeline.js";
import {
  authoredPolicyDecisionCache,
  type PolicyBundleRecord,
  type PolicyRuleRecord,
  type SetPolicyBundleStatusInput
} from "../policy-authoring.js";
import { createGoalProfile, linkResourceToGoal, updateGoalProfile, unlinkResourceFromGoal } from "../goals.js";
import {
  createDataset,
  ingestDatasetRows,
  queryDataset,
  updateDataset,
  voidDatasetIngest
} from "../datasets.js";
import {
  abandonOperationCycleOnStore,
  closeOperationCycleOnStore,
  compileOperationBrief,
  createOperation,
  linkOperationDataset,
  openOperationCycleOnStore,
  setOperationStatus,
  updateOperation
} from "../operations.js";
import { createCoachSuppression } from "../coach-suppression.js";
import {
  createScratchpadNote,
  normalizeScratchpadMetadata,
  normalizeScratchpadLabels,
  resolveScratchpadNote
} from "../scratchpad.js";
import { createWorklogEntry, settleWorklogReceipt } from "../worklog.js";
import type { LedgerWindowCountQuery, LedgerWindowCounts, MetricSnapshot } from "../metric-snapshots.js";
import { countHydratedLedgerWindow } from "../metric-snapshots.js";
import {
  appendContextExposuresToDataset,
  patchContextExposuresInDataset,
  type ContextExposurePatch,
  type ContextExposureRecord
} from "../context/exposure.js";
import {
  advanceWorkspaceSetupStep,
  type AdvanceWorkspaceSetupStepStoreInput
} from "../setup-progress.js";
import {
  recordInboundEventAndDispatchOnStore,
  recordInboundEventOnStore,
  registerTriggerOnStore,
  type CreateTriggerRegistrationInput,
  type RecordInboundEventAndDispatchInput,
  type RecordInboundEventAndDispatchResult,
  type RecordInboundEventInput,
  type RecordInboundEventOnStoreResult,
  type RegisterTriggerOnStoreResult
} from "../triggers.js";
import { addAgentSkill, enableConnector, registerMcpConnection, setWorkspaceHostExecution, type ConnectorEnablement, type SelfServiceResult, type SetWorkspaceHostExecutionResult } from "../self-service.js";
import { mergeSkills as mergeSkillsCore } from "../skills-merge.js";
import { searchSkillCandidatesByEmbedding } from "../skill-forge/retrieval.js";
import { coalesceRecentSkillForgeObservation } from "../skill-forge/observation-ingest.js";
import type {
  ReadAgentIdentityInput,
  ReadSeatProfileInput,
  ScratchpadIntakeRequest,
  ScratchpadIntakeResult,
  SearchSkillsByEmbeddingInput
} from "../contracts/repositories.js";
import {
  activateSessionExtension as activateSessionExtensionCore,
  bindExtensionToolToProject as bindExtensionToolToProjectCore,
  disableExtensionInstall as disableExtensionInstallCore,
  installExtension as installExtensionCore,
  type ExtensionActivationResource,
  type ExtensionBindingResource,
  type ExtensionDisableResource,
  type ExtensionMutationResult
} from "../extensions.js";
import { createSoulProfile, recordSoulEvolutionEvent } from "../soul.js";
import { bindAgentToSeat, createSeatProfile, recordSeatProfileEvent, revokeAgentRegistration } from "../crew.js";
import {
  grantOwnerElevationOnStore,
  listOwnerElevationGrants as listOwnerElevationGrantsFromDataset,
  resolveOwnerElevation as resolveOwnerElevationFromDataset,
  revokeOwnerElevationOnStore,
  type GrantOwnerElevationInput,
  type ResolvedOwnerElevation,
  type RevokeOwnerElevationOnStoreInput
} from "../owner-elevation.js";
import {
  createProjectWithElevationOnStore,
  renameProjectWithElevationOnStore,
  type CreateProjectWithElevationInput,
  type RenameProjectWithElevationInput
} from "../owner-operations.js";
import {
  createSeatTemplate,
  onboardSeatFromTemplateOnStore,
  updateSeatTemplate,
  type CreateSeatTemplateInput,
  type OnboardSeatFromTemplateInput,
  type OnboardSeatFromTemplateResult,
  type UpdateSeatTemplateInput
} from "../seat-templates.js";
import {
  addResourceCrewMemberOnStore,
  approveResourcePromotionOnStore,
  autoMarkSeatPrivateOnStore,
  breakGlassReadResourceOnStore,
  createResourceCrewOnStore,
  grantResourceShareOnStore,
  markResourceAudienceOnStore,
  promoteResourceOnStore,
  recordSkillContributionOnStore,
  rehomeOffboardedSeatBindingsOnStore,
  revokeResourceShareOnStore,
  type AddResourceCrewMemberInput,
  type ApproveResourcePromotionInput,
  type BreakGlassReadResourceInput,
  type BreakGlassReadResourceResult,
  type CreateResourceCrewInput,
  type GrantResourceShareInput,
  type MarkResourceAudienceInput,
  type PromoteResourceInput,
  type PromoteResourceResult,
  type RecordSkillContributionResult,
  type RecordSkillContributionStoreInput,
  type RevokeResourceShareInput,
} from "../sharing.js";
import {
  emitWarRoomEventOnStore,
  type EmitWarRoomEventInput,
  type EmitWarRoomEventResult
} from "../war-room.js";
import { fanoutRunLifecycleAdmission } from "../workflow-runs.js";
import {
  buildRunTimeline,
  cancelRunOnStore,
  failRunOnStore,
  finishRunOnStore,
  listRunEventsFromDataset,
  listRunsFromDataset,
  nextRunEventSequence,
  recordRunEventOnStore,
  startRunOnStore,
  type RunLifecycleAdmission,
  type AppendRunEventInput,
  type CancelRunInput,
  type FailRunInput,
  type FinishRunInput,
  type ListRunEventsInput,
  type ListRunsInput,
  type RunLifecycleResult,
  type RunTimeline,
  type StartRunInput
} from "../run-events.js";
import {
  claimAgentInDataset,
  enrollAgentInDataset,
  listAgentEnrollmentsInDataset,
  reissueClaimCodeInDataset,
  resolveAgentEnrollmentInDataset,
  revokeAgentEnrollmentInDataset,
  type AgentEnrollmentResult,
  type ClaimAgentInput,
  type ClaimAgentResult,
  type EnrollAgentInput,
  type ReissueClaimCodeInput,
  type ReissueClaimCodeResult,
  type ResolvedAgentEnrollment,
  type RevokeAgentEnrollmentInput
} from "../agent-enrollment.js";
import {
  activateWorkspaceMember,
  changeWorkspaceMemberRole,
  disableWorkspaceMember,
  inviteWorkspaceMember
} from "../members.js";

type StoreInviteWorkspaceMemberInput = Omit<Parameters<typeof inviteWorkspaceMember>[0], "dataset">;
type StoreActivateWorkspaceMemberInput = Omit<Parameters<typeof activateWorkspaceMember>[0], "dataset">;
type StoreChangeWorkspaceMemberRoleInput = Omit<Parameters<typeof changeWorkspaceMemberRole>[0], "dataset">;
type StoreDisableWorkspaceMemberInput = Omit<Parameters<typeof disableWorkspaceMember>[0], "dataset">;
import type {
  AgentHandoff,
  AcpCapabilitySnapshot,
  AcpSession,
  AgentHarnessProfile,
  AgentRegistration,
  AgentSession,
  AgentSessionIntentState,
  AgentSurface,
  ActorScopeIntentState,
  AgentTemplate,
  AgentTemplateInstall,
  AgentTemplateVersion,
  ContextBundle,
  ContextBundleInput,
  ContextSource,
  CoachSuppression,
  ScratchpadNote,
  ScratchpadNoteOccurrence,
  WorkspaceSetupStep,
  ToolInvocationOutboxRecord,
  DocumentChunk,
  DocumentIndexJob,
  DocumentRecord,
  DocumentRevision,
  EncryptedPayload,
  FeatureCheckpoint,
  GoalProfile,
  GoalResourceLink,
  DatasetRecord,
  DatasetIngestRecord,
  DatasetRowRecord,
  DatasetQueryRequest,
  DatasetQueryResult,
  OperationRecord,
  OperationDatasetLink,
  OperationCycleRecord,
  HealthScoreSnapshot,
  HookEventRecord,
  HubDataset,
  InboundEventRecord,
  IntegrationConnection,
  ExtensionCatalogEntry,
  CapabilityRecipe,
  CapabilityRecipeVersion,
  CompactionArtifact,
  DelegationMessage,
  DelegationRecord,
  ProjectToolBinding,
  RecipeRunPlan,
  SessionExtensionActivation,
  WorkspaceExtensionInstall,
  PolicyTimeline,
  MemoryOffloadCandidate,
  MemoryProviderConnection,
  MemoryRecord,
  ReconcileMemoryProposal,
  ReconcileMemoryResult,
  ReconcileMemoryTrustedBinding,
  McpConnection,
  KeyRecord,
  PolicyDecisionEvent,
  OwnerApiKeyRecord,
  OwnerElevationGrant,
  ResourceContributor,
  ResourceCrew,
  ResourceCrewMember,
  ResourceMarking,
  ResourcePromotion,
  ResourceShareGrant,
  ResourceVersionRecord,
  RetrievalReceipt,
  RunEventRecord,
  RunRecord,
  SeatProfile,
  SeatTemplate,
  ShareableResourceKind,
  SeatProfileEvolutionEvent,
  ForgeActionEvent,
  SkillAttributionEvent,
  SkillCandidate,
  RetrievalUsageRecord,
  ToolEnrichmentFeedback,
  ToolTrustPreset,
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
  TriggerRegistration,
  UUID,
  WarRoomEvent,
  WorklogEntry,
  WorkflowSchedule,
  WorkflowTask,
  WorkflowLiveItem,
  WorkspaceMember,
  Workspace,
  WorkspaceSettingsPatch,
  Project,
  HubActor,
  FactRecord,
  AgentEnrollment,
  AgentHeartbeat
} from "../types.js";
import type { StoreBackendCapabilities, StoreSchemaCompatibilityReport } from "../contracts/backend-capabilities.js";
import type { AppendResourceVersionOptions } from "../contracts/kernel-ledgers.js";
import { assertResourceVersionOptions, localSchemaCompatibility } from "./schema-compatibility.js";
import {
  buildApprovalDecidedRunEventInput,
  buildApprovalDecisionReceiptInput,
  buildApprovalExpiryReceiptInput,
  planApprovalDecision,
  planApprovalExpiry,
  type ConfirmMemoryOffloadStoreInput,
  type ConfirmMemoryOffloadStoreResult,
  type DecideApprovalStoreInput,
  type HubStore,
  type MemoryStoreInput
} from "./contract.js";
import {
  filterBenchExperimentEvents,
  filterBenchLatencySpans,
  filterBenchTraces
} from "./bench-filters.js";
import {
  normalizeHubDatasetSeed,
  type HubDatasetSeed
} from "./empty-dataset.js";
import {
  consumeJoinInvitationInDataset,
  listJoinInvitationsInDataset,
  mintJoinInvitationInDataset,
  revokeJoinInvitationInDataset,
  type ConsumeJoinInvitationInput,
  type JoinInvitationSummary,
  type ListJoinInvitationsInput,
  type MintJoinInvitationInput,
  type RevokeJoinInvitationInput
} from "../join-invitations.js";
import type { OrphanWorkflowTaskCandidateInput } from "../data-lifecycle/orphan-task-receipts.js";
import { findAgentIdentityInActors } from "../actors.js";
import {
  assertAppendOnlyResourceVersion,
  isReceiptReplayOf,
  jsonStoredForm,
  receiptLedgerKey,
  recomputeReceiptHash
} from "./internal.js";
export {
  createEmptyDataset,
  malformedHubDatasetCollection,
  normalizeHubDatasetSeed,
  type HubDatasetSeed,
  type NormalizedHubDataset
} from "./empty-dataset.js";

function skillCandidateCanonicalKeyCollision(input: {
  candidate: SkillCandidate;
  skills: readonly SkillCandidate[];
}): { skill: SkillCandidate; canonicalKey: string; projectKey: string } | undefined {
  if (input.candidate.status === "archived" || input.candidate.status === "deprecated") return undefined;
  const canonicalKey = input.candidate.canonicalKey?.trim().toLowerCase();
  if (!canonicalKey) return undefined;
  const projectKey = input.candidate.projectId ?? "global";
  const collision = input.skills.find((skill) => {
    if (skill.id === input.candidate.id) return false;
    if (skill.status === "archived" || skill.status === "deprecated") return false;
    if (skill.workspaceId !== input.candidate.workspaceId) return false;
    if ((skill.projectId ?? "global") !== projectKey) return false;
    return skill.canonicalKey?.trim().toLowerCase() === canonicalKey;
  });
  return collision ? { skill: collision, canonicalKey, projectKey } : undefined;
}

const SCRATCHPAD_LABEL_LIMIT = 8;
const SCRATCHPAD_PROVENANCE_LIMIT = 64;
const SCRATCHPAD_SEVERITY_RANK: Record<NonNullable<ScratchpadNote["severity"]>, number> = {
  low: 1,
  medium: 2,
  high: 3
};

function boundedScratchpadUnion<T extends string>(values: readonly T[], limit: number): T[] {
  return [...new Set(values)].sort().slice(0, limit);
}

function maxScratchpadSeverity(
  current: ScratchpadNote["severity"],
  candidate: ScratchpadNote["severity"]
): ScratchpadNote["severity"] {
  if (!current) return candidate;
  if (!candidate) return current;
  return SCRATCHPAD_SEVERITY_RANK[candidate] > SCRATCHPAD_SEVERITY_RANK[current]
    ? candidate
    : current;
}

export class InMemoryHubStore implements HubStore {
  readonly capabilities: StoreBackendCapabilities = {
    backendKind: "in-memory",
    approvalReservationAtomicity: "process-local",
    workflowClaimAtomicity: "process-local",
    triggerDispatchAtomicity: "process-local"
  };

  getSchemaCompatibility(): StoreSchemaCompatibilityReport {
    return localSchemaCompatibility(this.capabilities.backendKind);
  }

  protected readonly dataset: HubDataset;
  protected readonly benchTraces: BenchTraceRecord[] = [];
  protected readonly benchExperimentEvents: BenchExperimentEventRecord[] = [];

  constructor(seed: HubDatasetSeed | undefined, options?: { clone?: boolean }) {
    this.dataset = normalizeHubDatasetSeed(seed, options);
  }

  snapshot(): HubDataset {
    return this.dataset;
  }

  protected appendBenchTracesCore(records: BenchTraceRecord[]): void {
    const existingIds = new Set(this.benchTraces.map((record) => record.id));
    for (const record of records) {
      if (existingIds.has(record.id)) continue;
      this.benchTraces.push(record);
      existingIds.add(record.id);
    }
  }

  async appendBenchTraces(records: BenchTraceRecord[]): Promise<void> {
    this.appendBenchTracesCore(records);
  }

  protected appendBenchExperimentEventsCore(records: BenchExperimentEventRecord[]): void {
    const existingIds = new Set(this.benchExperimentEvents.map((record) => record.id));
    for (const record of records) {
      if (existingIds.has(record.id)) continue;
      this.benchExperimentEvents.push(record);
      existingIds.add(record.id);
    }
  }

  async appendBenchExperimentEvents(records: BenchExperimentEventRecord[]): Promise<void> {
    this.appendBenchExperimentEventsCore(records);
  }

  protected appendBenchLatencySpansCore(records: LatencySpanRecord[]): void {
    const existingIds = new Set(this.dataset.benchLatencySpans.map((record) => record.id));
    for (const record of records) {
      if (existingIds.has(record.id)) continue;
      this.dataset.benchLatencySpans.push(record);
      existingIds.add(record.id);
    }
  }

  async appendBenchLatencySpans(records: LatencySpanRecord[]): Promise<void> {
    this.appendBenchLatencySpansCore(records);
  }

  async countBenchLatencySpans(query: { workspaceId: UUID; projectId?: UUID }): Promise<number> {
    return this.dataset.benchLatencySpans.filter((record) =>
      record.workspaceId === query.workspaceId &&
      (record.projectId ?? "") === (query.projectId ?? "")
    ).length;
  }

  async listBenchTraces(query: {
    workspaceId: UUID;
    projectId?: UUID;
    sessionRef?: string;
    decisionKind?: BenchTraceDecisionKind;
    since?: string;
    limit?: number;
  }): Promise<BenchTraceRecord[]> {
    return filterBenchTraces(this.benchTraces, query);
  }

  async listBenchExperimentEvents(query: {
    workspaceId: UUID;
    scenarioId?: string;
    runId?: string;
    since?: string;
    limit?: number;
  }): Promise<BenchExperimentEventRecord[]> {
    return filterBenchExperimentEvents(this.benchExperimentEvents, query);
  }

  async listBenchLatencySpans(query: LatencySpanQuery): Promise<LatencySpanRecord[]> {
    return filterBenchLatencySpans(this.dataset.benchLatencySpans, query);
  }

  protected proposeWorkspaceTuningOverrideCore(input: ProposeWorkspaceTuningOverrideInput): {
    override: WorkspaceTuningOverrideRecord;
    approval: ApprovalPlan["approval"];
    receipt: ToolCallReceipt;
  } {
    assertValidTuningOverrideValues(input.values);
    const revision = nextWorkspaceTuningRevision(this.dataset.workspaceTuningOverrides, input.workspaceId);
    const governanceKnobs = governanceKnobsForOverrideValues(input.values);
    const approvalReason = [
      input.reason?.trim() || `Activate workspace tuning override revision ${revision}.`,
      governanceKnobs.length > 0 ? "[GOVERNANCE_TUNING_OVERRIDE]" : undefined
    ].filter(Boolean).join(" ");
    const plan = createApprovalPlan({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface as AgentSurface | undefined,
      sessionId: input.sessionId,
      runId: input.runId,
      toolName: "hub_activate_tuning_override",
      riskLevel: "write",
      reason: approvalReason,
      input: {
        revision,
        values: input.values,
        reason: input.reason,
        governanceKnobs
      },
      metadata: {
        resourceKind: "workspace-tuning-override",
        revision,
        governanceTuningOverride: governanceKnobs.length > 0,
        governanceKnobs
      }
    });
    const approval = this.appendApproval(plan.approval);
    plan.receipt.approvalId = approval.id;
    const receipt = this.appendReceipt(plan.receipt);
    const override = createWorkspaceTuningOverrideRecord({
      ...input,
      revision,
      approvalId: approval.id,
      proposalReceiptId: receipt.id
    });
    this.dataset.workspaceTuningOverrides.push(override);
    return { override, approval, receipt };
  }

  async proposeWorkspaceTuningOverride(input: ProposeWorkspaceTuningOverrideInput): Promise<{
    override: WorkspaceTuningOverrideRecord;
    approval: ApprovalPlan["approval"];
    receipt: ToolCallReceipt;
  }> {
    return this.proposeWorkspaceTuningOverrideCore(input);
  }

  protected activateWorkspaceTuningOverrideCore(input: ActivateWorkspaceTuningOverrideInput): {
    override: WorkspaceTuningOverrideRecord;
    receipt: ToolCallReceipt;
    version: ResourceVersionRecord;
    superseded: WorkspaceTuningOverrideRecord[];
  } {
    const override = this.dataset.workspaceTuningOverrides.find(
      (record) =>
        record.id === input.revisionId &&
        record.workspaceId === input.workspaceId &&
        (!input.projectId || !record.projectId || record.projectId === input.projectId)
    );
    if (!override) throw new Error(`Workspace tuning override ${input.revisionId} not found in scope.`);
    if (override.approvalId !== input.approvalId) {
      throw new Error(`Workspace tuning override ${override.id} requires approval ${override.approvalId ?? "none"}, got ${input.approvalId}.`);
    }
    const approval = this.dataset.approvals.find((item) => item.id === input.approvalId);
    if (!approval) throw new Error(`Approval ${input.approvalId} not found.`);
    if (approval.status !== "approved") throw new Error(`Approval ${input.approvalId} is ${approval.status}, not approved.`);
    const voidedReceiptIds = new Set(this.dataset.receipts
      .map((receipt) => receipt.metadata?.voids)
      .filter((id): id is string => typeof id === "string"));
    const consumptionIds = new Set(
      [approval.consumedReceiptId, approval.consumptionReservationId]
        .filter((id): id is string => Boolean(id))
    );
    const retryReceipt = approval.consumedAt
      ? this.dataset.receipts.find((candidate) =>
        consumptionIds.has(candidate.id)
        && candidate.approvalId === approval.id
        && candidate.toolName === "hub_activate_tuning_override"
        && candidate.status === "executed"
        && !voidedReceiptIds.has(candidate.id)
        && candidate.metadata?.proposalReceiptId === override.proposalReceiptId
      )
      : undefined;
    if (approval.consumedAt && !retryReceipt) {
      throw new Error(`Approval ${input.approvalId} has already been consumed.`);
    }
    const lifetime = retryReceipt ? undefined : approvalLifetimeState(approval, Date.now());
    if (lifetime?.expired) {
      throw new Error(`Approval ${input.approvalId} expired at ${lifetime.deadline ?? approval.expiresAt ?? "an invalid deadline"}; request a new tuning override approval.`);
    }
    if (approval.toolName !== "hub_activate_tuning_override") {
      throw new Error(`Approval ${input.approvalId} is for ${approval.toolName}, not hub_activate_tuning_override.`);
    }
    if (override.status !== "proposed" && override.status !== "active") {
      throw new Error(`Workspace tuning override ${override.id} is already ${override.status}.`);
    }
    assertValidTuningOverrideValues(override.values);

    const previousSuperseded = this.dataset.workspaceTuningOverrides.filter(
      (record) => record.status === "superseded" && record.supersededById === override.id
    );
    const existingVersion = override.resourceVersionId
      ? this.dataset.resourceVersions.find((candidate) => candidate.id === override.resourceVersionId)
      : retryReceipt
        ? this.dataset.resourceVersions.find((candidate) =>
          candidate.resourceKind === "workspace-tuning-override"
          && candidate.resourceId === override.id
          && candidate.sourceReceiptIds.includes(retryReceipt.id)
        )
        : undefined;
    if (
      override.status === "active"
      && retryReceipt
      && override.activationReceiptId === retryReceipt.id
      && existingVersion
    ) {
      return {
        override,
        receipt: retryReceipt,
        version: existingVersion,
        superseded: previousSuperseded
      };
    }

    const now = new Date().toISOString();
    const superseded = this.dataset.workspaceTuningOverrides.filter(
      (record) => record.id !== override.id && record.workspaceId === input.workspaceId && record.status === "active"
    );
    const admissionLifetime = retryReceipt ? undefined : approvalLifetimeState(approval, Date.now());
    if (admissionLifetime?.expired) {
      throw new Error(`Approval ${input.approvalId} expired at ${admissionLifetime.deadline ?? approval.expiresAt ?? "an invalid deadline"}; request a new tuning override approval.`);
    }
    const receipt = retryReceipt ?? this.appendReceipt(createReceipt({
      workspaceId: input.workspaceId,
      projectId: override.projectId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      toolName: "hub_activate_tuning_override",
      riskLevel: "write",
      status: "executed",
      approvalId: approval.id,
      outputHash: sha256({ overrideId: override.id, revision: override.revision, status: "active" }),
      input: {
        revisionId: input.revisionId,
        approvalId: input.approvalId,
        values: override.values
      },
      metadata: {
        proposalReceiptId: override.proposalReceiptId,
        supersededIds: superseded.map((record) => record.id),
        governanceKnobs: override.governanceKnobs ?? []
      }
    }));
    if (approval.consumedReceiptId !== receipt.id) {
      try {
        if (!this.consumeApproval(approval.id, receipt.id, now)) {
          throw new Error(`Approval ${input.approvalId} could not be consumed.`);
        }
      } catch (error) {
        this.appendReceipt(createReceipt({
          workspaceId: input.workspaceId,
          projectId: override.projectId,
          actorId: input.actorId,
          sessionId: input.sessionId,
          toolName: "hub_activate_tuning_override",
          riskLevel: "write",
          status: "failed",
          approvalId: approval.id,
          input: { revisionId: input.revisionId, approvalId: input.approvalId, values: override.values },
          metadata: {
            ...receipt.metadata,
            voids: receipt.id,
            voidReason: "approval-consume-refused",
            finalizationStage: "approval_consume_refused"
          }
        }));
        throw error;
      }
    }
    for (const record of superseded) {
      record.status = "superseded";
      record.supersededAt = now;
      record.supersededById = override.id;
    }
    override.status = "active";
    override.activatedAt = now;
    override.activationReceiptId = receipt.id;
    const builtVersion = existingVersion ? undefined : createResourceVersion({
      dataset: this.dataset,
      workspaceId: input.workspaceId,
      projectId: override.projectId,
      actorId: input.actorId,
      resourceKind: "workspace-tuning-override",
      resourceId: override.id,
      resourceName: `Workspace tuning revision ${override.revision}`,
      operation: "update",
      snapshot: {
        id: override.id,
        revision: override.revision,
        values: override.values,
        status: override.status,
        tuningVersion: `${DEFAULT_TUNING_VERSION}+ws.${override.revision}`
      },
      changeSummary: `Activated workspace tuning override revision ${override.revision}.`,
      sourceReceiptIds: [override.proposalReceiptId, receipt.id].filter((id): id is string => Boolean(id))
    });
    const storedVersion = existingVersion ?? this.appendResourceVersion(builtVersion!.version);
    override.resourceVersionId = storedVersion.id;
    return { override, receipt, version: storedVersion, superseded };
  }

  async activateWorkspaceTuningOverride(input: ActivateWorkspaceTuningOverrideInput): Promise<{
    override: WorkspaceTuningOverrideRecord;
    receipt: ToolCallReceipt;
    version: ResourceVersionRecord;
    superseded: WorkspaceTuningOverrideRecord[];
  }> {
    return this.activateWorkspaceTuningOverrideCore(input);
  }

  async listWorkspaceTuningOverrides(query: ListWorkspaceTuningOverridesInput): Promise<WorkspaceTuningOverrideRecord[]> {
    return listWorkspaceTuningOverridesFromRecords(this.dataset.workspaceTuningOverrides, query);
  }

  async getActiveWorkspaceTuningOverride(workspaceId: UUID): Promise<WorkspaceTuningOverrideRecord | undefined> {
    return activeWorkspaceTuningOverride(this.dataset.workspaceTuningOverrides, workspaceId);
  }

  // Stale-scope probe (dogfood F2): id or slug, project scoped to the matched workspace.
  async scopeExists(input: { workspaceId: string; projectId?: string }): Promise<boolean> {
    const workspace = this.dataset.workspaces.find(
      (item) => item.id === input.workspaceId || item.slug === input.workspaceId
    );
    if (!workspace) return false;
    if (!input.projectId) return true;
    return this.dataset.projects.some(
      (item) =>
        item.workspaceId === workspace.id && (item.id === input.projectId || item.slug === input.projectId)
    );
  }

  protected resolveStickyLensContextInput(input: ContextBundleInput): ContextBundleInput {
    if (input.actorId && input.sessionIntent !== undefined) {
      this.setActorScopeIntentState({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        intent: storedSessionIntentFromValue(input.sessionIntent, new Date().toISOString())
      });
      return input;
    }
    const bootLike = input.framePurpose === undefined || input.framePurpose === "boot";
    if (bootLike && input.actorId && input.sessionIntent === undefined) {
      const inherited = readActorScopeIntent(this.dataset.actorScopeIntentStates, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId
      });
      if (inherited?.text) {
        return { ...input, sessionIntent: inherited.text, sessionIntentSource: "actor-scope" };
      }
    }
    return input;
  }

  getContext(input: ContextBundleInput): ContextBundle {
    const bundle = buildContextBundle(this.dataset, this.resolveStickyLensContextInput(input));
    persistContextArtifacts(this, bundle);
    return bundle;
  }

  appendReceipt(incoming: ToolCallReceipt): ToolCallReceipt {
    // Sign the receipt in the form a durable store keeps, which is JSON text. A value that
    // serialises differently from its in-memory shape (a Date, anything with toJSON, a boxed
    // primitive) would otherwise hash one way here and another way in the journal, the SQLite
    // file and the hosted ledger, and the warm mirror would hand a hook a hash no durable copy
    // of the same receipt carries. Every in-memory append passes through here, replays included.
    // An ordinary receipt is already in that form and is used as handed in.
    const receipt = jsonStoredForm(incoming);
    if (receipt.idempotencyKey) {
      const existing = this.dataset.receipts.find(
        (item) =>
          // Identity match first, mirroring SupabaseHubStore: a deliberate re-append of a receipt
          // this store already holds must return that receipt, never mint a second one.
          item.id === receipt.id ||
          (item.workspaceId === receipt.workspaceId &&
          item.projectId === receipt.projectId &&
          item.actorId === receipt.actorId &&
          item.sessionId === receipt.sessionId &&
          item.idempotencyKey === receipt.idempotencyKey)
      );
      if (existing) return existing;
    } else {
      // A keyless receipt has no ledger key to dedupe on, so a replay is recognised by identity
      // AND content: the id alone would let a different payload that reuses (or forges) an id
      // vanish behind the receipt already held, and would fold a journal that legitimately holds
      // two rows under one id into one on replay, re-sequencing every later receipt.
      const held = this.dataset.receipts.find((item) => isReceiptReplayOf(item, receipt));
      if (held) return held;
    }

    const ledgerKey = receiptLedgerKey(receipt);
    let prior: ToolCallReceipt | undefined;
    for (let index = this.dataset.receipts.length - 1; index >= 0; index -= 1) {
      const candidate = this.dataset.receipts[index];
      if (candidate && receiptLedgerKey(candidate) === ledgerKey) {
        prior = candidate;
        break;
      }
    }
    const sequenced = recomputeReceiptHash({
      ...receipt,
      previousReceiptHash: prior?.receiptHash,
      sequence: (prior?.sequence ?? 0) + 1
    });
    this.dataset.receipts.push(sequenced);
    return sequenced;
  }

  appendApproval(approval: ApprovalPlan["approval"]): ApprovalPlan["approval"] {
    const existing = this.dataset.approvals.find((item) => item.requestHash && item.requestHash === approval.requestHash);
    if (existing) return existing;
    this.dataset.approvals.push(approval);
    return approval;
  }

  appendMemory(memory: MemoryRecord): MemoryRecord {
    // P5.R4: a live prior for the same (namespace, subject) is retired (invalidAt) and linked
    // via memory.supersedes before the push. This is the chokepoint for recordMemory and for the
    // event-sourced ledger replay, where it re-runs deterministically so the file-backed store
    // self-heals. It is NOT every memory write: confirmMemoryOffload writes no memory row (it hands
    // back a reconciliation proposal), and the governed hub.record_memory path runs
    // reconcileMemoryOnDataset (memory.ts), which retires named priors only for UPDATE/DELETE.
    // ADD retains comparison priors and pushes directly, without same-subject supersession.
    applyMemorySupersession(this.dataset, memory);
    this.dataset.memories.push(memory);
    return memory;
  }

  reconcileMemory(
    proposal: ReconcileMemoryProposal,
    binding: ReconcileMemoryTrustedBinding
  ): ReconcileMemoryResult {
    return reconcileMemoryOnDataset(this.dataset, proposal, binding);
  }

  appendFact(fact: FactRecord): FactRecord {
    // Mirror appendMemory: a live prior for the same (entityType, entityId, predicate) is retired
    // (invalidAt) and linked via fact.supersedes before the push. Single chokepoint; re-runs
    // deterministically on a JSONL replay (applyFactSupersession self-excludes by id). An effective-
    // inferred fact retires nothing (INV1). A same-id re-append is now an upsert-in-place AND a
    // supersession re-derivation: replacing the row keeps the ledger replay idempotent.
    assertStorableFact(fact); // INV1: never persist an inferred fact (use InferredCorrelation)
    const index = this.dataset.facts.findIndex((item) => item.id === fact.id);
    applyFactSupersession(this.dataset, fact);
    if (index >= 0) this.dataset.facts[index] = fact;
    else this.dataset.facts.push(fact);
    return fact;
  }

  setSessionIntentState(input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    sessionId: UUID;
    intent: AgentSessionIntentState | null;
    idempotencyKey?: string;
  }): { session: AgentSession; receipt: ToolCallReceipt } {
    const now = input.intent?.updatedAt ?? new Date().toISOString();
    let session = this.dataset.sessions.find((item) => item.id === input.sessionId);
    // Tenant isolation: a session id is not an authorization boundary. Refuse to mutate a session
    // bound to a different workspace, actor, or normalized project scope rather than clobbering it.
    if (session && (
      session.workspaceId !== input.workspaceId ||
      session.actorId !== input.actorId ||
      (session.projectId ?? null) !== (input.projectId ?? null)
    )) {
      throw new Error(
        `Session ${input.sessionId} is bound to a different workspace/actor/project scope; refusing a cross-tenant session-intent write.`
      );
    }
    if (!session) {
      session = {
        id: input.sessionId,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        scope: input.projectId ? "project" : "global",
        actorId: input.actorId,
        state: {},
        createdAt: now,
        updatedAt: now
      };
      this.dataset.sessions.push(session);
    }
    const previousHash = (session.state.intent as AgentSessionIntentState | undefined)?.hash ?? null;
    const nextState: Record<string, unknown> = { ...session.state };
    if (input.intent) {
      nextState.intent = input.intent;
    } else {
      delete nextState.intent;
    }
    session.state = nextState;
    session.updatedAt = now;
    const receipt = this.appendReceipt(createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      toolName: "hub_set_session_intent",
      riskLevel: "write",
      status: "executed",
      idempotencyKey: input.idempotencyKey,
      outputHash: sha256({ sessionId: input.sessionId, intentHash: input.intent?.hash ?? null }),
      // Safe diff only (§12.2): hashes + cleared flag, never raw intent text.
      input: { sessionId: input.sessionId, cleared: input.intent === null },
      metadata: { previousIntentHash: previousHash, nextIntentHash: input.intent?.hash ?? null }
    }));
    return { session, receipt };
  }

  setActorScopeIntentState(input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    intent: AgentSessionIntentState | null;
    idempotencyKey?: string;
  }): { state?: ActorScopeIntentState; receipt: ToolCallReceipt } {
    const now = input.intent?.updatedAt ?? new Date().toISOString();
    const index = this.dataset.actorScopeIntentStates.findIndex((item) =>
      item.workspaceId === input.workspaceId &&
      item.actorId === input.actorId &&
      (item.projectId ?? "") === (input.projectId ?? "")
    );
    const existing = index >= 0 ? this.dataset.actorScopeIntentStates[index] : undefined;
    const previousHash = existing?.intent.hash ?? null;
    let state: ActorScopeIntentState | undefined;
    if (input.intent) {
      state = {
        id: existing?.id ?? `actor_intent_${sha256({ workspaceId: input.workspaceId, projectId: input.projectId ?? null, actorId: input.actorId }).slice(0, 24)}`,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        scope: input.projectId ? "project" : "global",
        actorId: input.actorId,
        intent: input.intent,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now
      };
      if (index >= 0) this.dataset.actorScopeIntentStates[index] = state;
      else this.dataset.actorScopeIntentStates.push(state);
    } else if (index >= 0) {
      this.dataset.actorScopeIntentStates.splice(index, 1);
    }
    const receipt = this.appendReceipt(createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      toolName: "hub_set_actor_scope_intent",
      riskLevel: "write",
      status: "executed",
      idempotencyKey: input.idempotencyKey,
      outputHash: sha256({
        actorId: input.actorId,
        projectId: input.projectId ?? null,
        intentHash: input.intent?.hash ?? null
      }),
      input: { actorId: input.actorId, cleared: input.intent === null },
      metadata: { previousIntentHash: previousHash, nextIntentHash: input.intent?.hash ?? null }
    }));
    return { state, receipt };
  }

  appendGoalProfile(goal: GoalProfile): GoalProfile {
    const index = this.dataset.goalProfiles.findIndex((item) => item.id === goal.id);
    if (index >= 0) {
      this.dataset.goalProfiles[index] = goal;
    } else {
      this.dataset.goalProfiles.push(goal);
    }
    return goal;
  }

  appendGoalResourceLink(link: GoalResourceLink): GoalResourceLink {
    const index = this.dataset.goalResourceLinks.findIndex((item) => item.id === link.id);
    if (index >= 0) {
      this.dataset.goalResourceLinks[index] = link;
    } else {
      this.dataset.goalResourceLinks.push(link);
    }
    return link;
  }

  appendDataset(record: DatasetRecord): DatasetRecord {
    const index = this.dataset.datasets.findIndex((item) => item.id === record.id);
    if (index >= 0) this.dataset.datasets[index] = record;
    else this.dataset.datasets.push(record);
    return record;
  }

  appendDatasetIngest(record: DatasetIngestRecord): DatasetIngestRecord {
    const index = this.dataset.datasetIngests.findIndex((item) => item.id === record.id);
    if (index >= 0) this.dataset.datasetIngests[index] = record;
    else this.dataset.datasetIngests.push(record);
    return record;
  }

  appendDatasetRow(record: DatasetRowRecord): DatasetRowRecord {
    const index = this.dataset.datasetRows.findIndex((item) => item.id === record.id);
    if (index >= 0) this.dataset.datasetRows[index] = record;
    else this.dataset.datasetRows.push(record);
    return record;
  }

  appendOperation(record: OperationRecord): OperationRecord {
    const index = this.dataset.operations.findIndex((item) => item.id === record.id);
    if (index >= 0) this.dataset.operations[index] = record;
    else this.dataset.operations.push(record);
    return record;
  }

  appendOperationDatasetLink(link: OperationDatasetLink): OperationDatasetLink {
    const index = this.dataset.operationDatasetLinks.findIndex((item) => item.id === link.id);
    if (index >= 0) this.dataset.operationDatasetLinks[index] = link;
    else this.dataset.operationDatasetLinks.push(link);
    return link;
  }

  appendOperationCycle(cycle: OperationCycleRecord): OperationCycleRecord {
    const index = this.dataset.operationCycles.findIndex((item) => item.id === cycle.id);
    if (index >= 0) this.dataset.operationCycles[index] = cycle;
    else this.dataset.operationCycles.push(cycle);
    return cycle;
  }

  appendCoachSuppression(record: CoachSuppression): CoachSuppression {
    const index = this.dataset.coachSuppressions.findIndex((item) => item.id === record.id);
    if (index >= 0) {
      this.dataset.coachSuppressions[index] = record;
    } else {
      this.dataset.coachSuppressions.push(record);
    }
    return record;
  }

  appendScratchpadNote(record: ScratchpadNote): ScratchpadNote {
    const normalized: ScratchpadNote = record.metadata === undefined
      ? { ...record }
      : { ...record, metadata: normalizeScratchpadMetadata(record.metadata) };
    const index = this.dataset.scratchpadNotes.findIndex((item) => item.id === normalized.id);
    if (index >= 0) {
      this.dataset.scratchpadNotes[index] = normalized;
    } else {
      this.dataset.scratchpadNotes.push(normalized);
    }
    return normalized;
  }

  appendScratchpadNoteOccurrence(record: ScratchpadNoteOccurrence): ScratchpadNoteOccurrence {
    this.dataset.scratchpadNoteOccurrences ??= [];
    const existing = this.dataset.scratchpadNoteOccurrences.find(
      (item) => item.workspaceId === record.workspaceId && item.occurrenceKey === record.occurrenceKey
    );
    if (existing) return existing;
    this.dataset.scratchpadNoteOccurrences.push(record);
    return record;
  }

  // R01-wire — durable persistence for one tool-invocation saga row. Upsert on id so every
  // ledger transition (pending_effect → effect_observed → finalized/compensated/needs_manual)
  // overwrites the same row. The ToolInvocationOutboxLedger mutates dataset.toolInvocationOutbox
  // in place; this method is the store-level write the orchestrator calls after each transition
  // so the row is durable (JSONL/Supabase), not in-memory only.
  appendToolInvocationOutboxRecord(record: ToolInvocationOutboxRecord): ToolInvocationOutboxRecord {
    this.dataset.toolInvocationOutbox ??= [];
    const index = this.dataset.toolInvocationOutbox.findIndex((item) => item.id === record.id);
    if (index >= 0) {
      this.dataset.toolInvocationOutbox[index] = record;
    } else {
      this.dataset.toolInvocationOutbox.push(record);
    }
    return record;
  }

  // Setup progress is keyed by (workspace, step_key) — upsert on that pair so re-advancing a
  // step updates the same row rather than appending a duplicate (one row per step per workspace).
  appendWorkspaceSetupStep(record: WorkspaceSetupStep): WorkspaceSetupStep {
    this.dataset.workspaceSetupSteps ??= [];
    const index = this.dataset.workspaceSetupSteps.findIndex(
      (item) => item.workspaceId === record.workspaceId && item.stepKey === record.stepKey
    );
    if (index >= 0) {
      this.dataset.workspaceSetupSteps[index] = record;
    } else {
      this.dataset.workspaceSetupSteps.push(record);
    }
    return record;
  }

  appendContextSource(source: ContextSource): ContextSource {
    const index = this.dataset.contextSources.findIndex((item) => item.id === source.id);
    if (index >= 0) {
      this.dataset.contextSources[index] = source;
    } else {
      this.dataset.contextSources.push(source);
    }
    return source;
  }

  appendDocument(document: DocumentRecord): DocumentRecord {
    const index = this.dataset.documents.findIndex((item) => item.id === document.id);
    if (index >= 0) {
      this.dataset.documents[index] = document;
    } else {
      this.dataset.documents.push(document);
    }
    return document;
  }

  appendDocumentRevision(revision: DocumentRevision): DocumentRevision {
    const index = this.dataset.documentRevisions.findIndex((item) => item.id === revision.id);
    if (index >= 0) {
      this.dataset.documentRevisions[index] = revision;
    } else {
      this.dataset.documentRevisions.push(revision);
    }
    return revision;
  }

  appendDocumentChunk(chunk: DocumentChunk): DocumentChunk {
    const index = this.dataset.documentChunks.findIndex((item) => item.id === chunk.id);
    if (index >= 0) {
      this.dataset.documentChunks[index] = chunk;
    } else {
      this.dataset.documentChunks.push(chunk);
    }
    return chunk;
  }

  appendDocumentIndexJob(job: DocumentIndexJob): DocumentIndexJob {
    const index = this.dataset.documentIndexJobs.findIndex((item) => item.id === job.id);
    if (index >= 0) {
      this.dataset.documentIndexJobs[index] = job;
    } else {
      this.dataset.documentIndexJobs.push(job);
    }
    return job;
  }

  appendHandoff(handoff: AgentHandoff): AgentHandoff {
    this.dataset.handoffs.push(handoff);
    return handoff;
  }

  appendRun(run: RunRecord): RunRecord {
    if (run.idempotencyKey) {
      const existing = this.dataset.runs.find(
        (item) =>
          item.workspaceId === run.workspaceId &&
          item.projectId === run.projectId &&
          item.actorId === run.actorId &&
          item.sessionId === run.sessionId &&
          item.idempotencyKey === run.idempotencyKey
      );
      if (existing && existing.id !== run.id) return existing;
    }
    const index = this.dataset.runs.findIndex((item) => item.id === run.id);
    if (index >= 0) {
      this.dataset.runs[index] = run;
    } else {
      this.dataset.runs.push(run);
    }
    return run;
  }

  appendRunEvent(event: RunEventRecord): RunEventRecord {
    if (event.idempotencyKey) {
      const existing = this.dataset.runEvents.find(
        (item) => item.runId === event.runId && item.idempotencyKey === event.idempotencyKey
      );
      if (existing && existing.id !== event.id) return existing;
    }
    const index = this.dataset.runEvents.findIndex((item) => item.id === event.id);
    if (index >= 0) {
      this.dataset.runEvents[index] = event;
    } else {
      this.dataset.runEvents.push(event);
    }
    const run = this.dataset.runs.find((item) => item.id === event.runId);
    if (run) {
      run.lastSequence = Math.max(run.lastSequence, event.sequence);
      run.updatedAt = event.occurredAt;
    }
    return event;
  }

  startRun(input: StartRunInput): RunLifecycleResult {
    return startRunOnStore(this, input);
  }

  recordRunEvent(input: AppendRunEventInput): RunEventRecord {
    return recordRunEventOnStore(this, input);
  }

  listRuns(input: ListRunsInput): RunRecord[] {
    return listRunsFromDataset(this.dataset, input);
  }

  listRunEvents(input: ListRunEventsInput): RunEventRecord[] {
    return listRunEventsFromDataset(this.dataset, input);
  }

  getRunTimeline(input: ListRunEventsInput): RunTimeline {
    return buildRunTimeline(this.dataset, input);
  }

  /** Declared fan-out evidence admits run transitions; the run mechanism itself stays narrow. */
  runLifecycleAdmission(): RunLifecycleAdmission {
    return fanoutRunLifecycleAdmission(this.snapshot());
  }

  finishRun(input: FinishRunInput): RunLifecycleResult {
    return finishRunOnStore(this, input);
  }

  failRun(input: FailRunInput): RunLifecycleResult {
    return failRunOnStore(this, input);
  }

  cancelRun(input: CancelRunInput): RunLifecycleResult {
    return cancelRunOnStore(this, input);
  }

  appendHookEvent(event: HookEventRecord): HookEventRecord {
    const index = this.dataset.hookEvents.findIndex((item) => item.id === event.id);
    if (index >= 0) {
      this.dataset.hookEvents[index] = event;
    } else {
      this.dataset.hookEvents.push(event);
    }
    return event;
  }

  appendPolicyDecisionEvent(event: PolicyDecisionEvent): PolicyDecisionEvent {
    const index = this.dataset.policyDecisionEvents.findIndex((item) => item.id === event.id);
    if (index >= 0) {
      this.dataset.policyDecisionEvents[index] = event;
    } else {
      this.dataset.policyDecisionEvents.push(event);
    }
    return event;
  }

  appendPolicyBundle(bundle: PolicyBundleRecord): PolicyBundleRecord {
    const index = this.dataset.policyBundles.findIndex((item) =>
      item.id === bundle.id || (
        item.workspaceId === bundle.workspaceId &&
        item.projectId === bundle.projectId &&
        item.bundleKey === bundle.bundleKey &&
        item.version === bundle.version
      )
    );
    const previous = index >= 0 ? this.dataset.policyBundles[index] : undefined;
    if (index >= 0) this.dataset.policyBundles[index] = bundle;
    else this.dataset.policyBundles.push(bundle);
    if (previous) authoredPolicyDecisionCache.invalidateBundle(previous.bundleKey, previous.version);
    authoredPolicyDecisionCache.invalidateBundle(bundle.bundleKey, bundle.version);
    return bundle;
  }

  upsertPolicyRule(rule: PolicyRuleRecord): PolicyRuleRecord {
    const index = this.dataset.policyRules.findIndex((item) =>
      item.id === rule.id || (item.bundleId === rule.bundleId && item.ruleKey === rule.ruleKey)
    );
    if (index >= 0) this.dataset.policyRules[index] = rule;
    else this.dataset.policyRules.push(rule);
    const bundle = this.dataset.policyBundles.find((item) => item.id === rule.bundleId);
    if (bundle) authoredPolicyDecisionCache.invalidateBundle(bundle.bundleKey, bundle.version);
    else authoredPolicyDecisionCache.invalidateAll();
    return rule;
  }

  setPolicyBundleStatus(input: SetPolicyBundleStatusInput): PolicyBundleRecord {
    const bundle = this.dataset.policyBundles.find((item) =>
      item.id === input.bundleId &&
      item.workspaceId === input.workspaceId &&
      item.projectId === input.projectId
    );
    if (!bundle) throw new Error(`Policy bundle ${input.bundleId} not found in scope.`);
    authoredPolicyDecisionCache.invalidateBundle(bundle.bundleKey, bundle.version);
    bundle.status = input.status;
    bundle.updatedAt = input.updatedAt ?? new Date().toISOString();
    authoredPolicyDecisionCache.invalidateBundle(bundle.bundleKey, bundle.version);
    return bundle;
  }

  appendRetrievalReceipt(receipt: RetrievalReceipt): RetrievalReceipt {
    const index = this.dataset.retrievalReceipts.findIndex((item) => item.id === receipt.id);
    if (index >= 0) {
      this.dataset.retrievalReceipts[index] = receipt;
    } else {
      this.dataset.retrievalReceipts.push(receipt);
    }
    return receipt;
  }

  appendRetrievalUsage(record: RetrievalUsageRecord): RetrievalUsageRecord {
    this.dataset.retrievalUsage ??= [];
    const index = this.dataset.retrievalUsage.findIndex((item) =>
      item.id === record.id
      || (item.workspaceId === record.workspaceId && item.sourceKind === record.sourceKind && item.sourceId === record.sourceId)
    );
    if (index >= 0) {
      this.dataset.retrievalUsage[index] = record;
    } else {
      this.dataset.retrievalUsage.push(record);
    }
    return record;
  }

  appendSkillUsage(record: SkillUsageRecord): SkillUsageRecord {
    const index = this.dataset.skillUsage.findIndex((item) => item.id === record.id || item.skillId === record.skillId);
    if (index >= 0) {
      this.dataset.skillUsage[index] = record;
    } else {
      this.dataset.skillUsage.push(record);
    }
    return record;
  }

  appendSkillOutcomeEvent(event: SkillOutcomeEvent): SkillOutcomeEvent {
    const index = this.dataset.skillOutcomeEvents.findIndex((item) => item.id === event.id);
    if (index >= 0) {
      const existing = this.dataset.skillOutcomeEvents[index]!;
      if (JSON.stringify(existing) !== JSON.stringify(event)) {
        throw new Error(`Skill outcome event ${event.id} already exists and cannot be mutated.`);
      }
      return existing;
    }
    this.dataset.skillOutcomeEvents.push(event);
    return event;
  }

  appendSkillAttributionEvent(event: SkillAttributionEvent): SkillAttributionEvent {
    const index = this.dataset.skillAttributionEvents.findIndex((item) =>
      item.id === event.id || item.sourceHash === event.sourceHash
    );
    if (index >= 0) {
      const existing = this.dataset.skillAttributionEvents[index]!;
      // sourceHash is the canonical immutable identity. Metadata and storage ids are excluded
      // deliberately, so replaying the same observation after richer context or Supabase UUID
      // hydration must return the original event instead of turning an idempotent hook into a
      // session-start / hook-stop failure.
      if (existing.sourceHash === event.sourceHash) return existing;
      if (JSON.stringify(existing) !== JSON.stringify(event)) {
        throw new Error(`Skill attribution event ${event.id} already exists and cannot be mutated.`);
      }
      return existing;
    }
    this.dataset.skillAttributionEvents.push(event);
    return event;
  }

  appendForgeActionEvent(event: ForgeActionEvent): ForgeActionEvent {
    const replay = this.dataset.forgeActionEvents.find((item) => item.decisionKey === event.decisionKey);
    if (replay) return replay;
    if (this.dataset.forgeActionEvents.some((item) => item.id === event.id)) {
      throw new Error(`Forge action event id ${event.id} is already bound to another decision.`);
    }
    this.dataset.forgeActionEvents.push(event);
    return event;
  }

  appendWorklogEntry(entry: WorklogEntry): WorklogEntry {
    const index = this.dataset.worklogEntries.findIndex((item) => item.id === entry.id);
    if (index >= 0) {
      const existing = this.dataset.worklogEntries[index]!;
      if (JSON.stringify(existing) !== JSON.stringify(entry)) {
        throw new Error(`Worklog entry ${entry.id} already exists and cannot be mutated.`);
      }
      return existing;
    }
    this.dataset.worklogEntries.push(entry);
    return entry;
  }

  appendMetricSnapshot(snapshot: MetricSnapshot): MetricSnapshot {
    const index = this.dataset.metricSnapshots.findIndex((item) => item.id === snapshot.id);
    if (index >= 0) {
      const existing = this.dataset.metricSnapshots[index]!;
      if (JSON.stringify(existing) !== JSON.stringify(snapshot)) {
        throw new Error(`Metric snapshot ${snapshot.id} already exists and cannot be mutated.`);
      }
      return existing;
    }
    this.dataset.metricSnapshots.push(snapshot);
    return snapshot;
  }

  // The in-memory dataset IS the complete ledger, so the authoritative count equals what a metric
  // freeze would see — the completeness gate is a no-op here (and on JSONL/SQLite, which inherit
  // this). Only the hydrating Supabase backend overrides it with a durable COUNT(*).
  async countLedgerWindow(query: LedgerWindowCountQuery): Promise<LedgerWindowCounts> {
    const sinceMs = Date.parse(query.since);
    if (!Number.isFinite(sinceMs)) throw new Error(`countLedgerWindow: unparseable since: ${query.since}`);
    const untilMs = query.until === undefined ? Date.now() : Date.parse(query.until);
    if (!Number.isFinite(untilMs)) throw new Error(`countLedgerWindow: unparseable until: ${query.until}`);
    return countHydratedLedgerWindow(this.dataset, { workspaceId: query.workspaceId, projectId: query.projectId }, sinceMs, untilMs);
  }

  appendContextExposures(records: readonly ContextExposureRecord[]): ContextExposureRecord[] {
    return appendContextExposuresToDataset(this.dataset, records);
  }

  patchContextExposures(patch: ContextExposurePatch): ContextExposureRecord[] {
    return patchContextExposuresInDataset(this.dataset, patch);
  }

  appendSkillCandidate(skill: SkillCandidate): SkillCandidate {
    const canonicalKeyCollision = skillCandidateCanonicalKeyCollision({ candidate: skill, skills: this.dataset.skills });
    if (canonicalKeyCollision) {
      const collision = canonicalKeyCollision.skill;
      throw new Error(
        `Skill candidate canonical-key collision: live candidate ${skill.id} (${skill.status}) conflicts with live candidate ${collision.id} (${collision.status})` +
        ` for workspace ${skill.workspaceId}, project ${canonicalKeyCollision.projectKey}, canonicalKey ${canonicalKeyCollision.canonicalKey}.` +
        " Archive/deprecate one candidate or update the existing id."
      );
    }
    const index = this.dataset.skills.findIndex((item) => item.id === skill.id);
    if (index >= 0) {
      this.dataset.skills[index] = skill;
    } else {
      this.dataset.skills.push(skill);
    }
    return skill;
  }

  // D2: the in-memory / JSONL backends have no pgvector, so the ANN search is a guarded cosine
  // scan over the hydrated catalog (small, byte-stable). JsonlHubStore inherits this read
  // unchanged — it only overrides mutators. Async to match the contract (Supabase runs an RPC).
  async searchSkillsByEmbedding(input: SearchSkillsByEmbeddingInput): Promise<SkillCandidate[]> {
    return searchSkillCandidatesByEmbedding(this.dataset.skills, input);
  }

  upsertSkillSyncState(state: SkillSyncState): SkillSyncState {
    const index = this.dataset.skillSyncStates.findIndex((item) =>
      item.id === state.id
      || (
        item.workspaceId === state.workspaceId
        && item.surface === state.surface
        && item.rootPath === state.rootPath
        && item.slug === state.slug
      )
    );
    if (index >= 0) {
      this.dataset.skillSyncStates[index] = state;
    } else {
      this.dataset.skillSyncStates.push(state);
    }
    return state;
  }

  listSkillSyncStates(input: { workspaceId: UUID; projectId?: UUID; scope?: SkillSyncState["scope"] }): SkillSyncState[] {
    return this.dataset.skillSyncStates.filter((item) => {
      if (item.workspaceId !== input.workspaceId) return false;
      if (input.scope && item.scope !== input.scope) return false;
      if (item.scope === "global") return true;
      return Boolean(input.projectId && item.projectId === input.projectId);
    });
  }

  appendSkillTombstone(tombstone: SkillTombstone): SkillTombstone {
    const index = this.dataset.skillTombstones.findIndex((item) => item.id === tombstone.id);
    if (index >= 0) {
      const existing = this.dataset.skillTombstones[index]!;
      if (JSON.stringify(existing) !== JSON.stringify(tombstone)) {
        throw new Error(`Skill tombstone ${tombstone.id} already exists and cannot be mutated.`);
      }
      return existing;
    }
    this.dataset.skillTombstones.push(tombstone);
    return tombstone;
  }

  listSkillTombstones(input: {
    workspaceId: UUID;
    projectId?: UUID;
    slug?: string;
    canonicalKey?: string;
    archivedSkillId?: UUID;
    cause?: SkillTombstone["cause"];
    limit?: number;
  }): SkillTombstone[] {
    const limit = input.limit === undefined ? undefined : Math.max(0, Math.floor(input.limit));
    const rows = this.dataset.skillTombstones
      .filter((item) => {
        if (item.workspaceId !== input.workspaceId) return false;
        if (item.scope === "project" && (!input.projectId || item.projectId !== input.projectId)) return false;
        if (input.slug && item.slug !== input.slug) return false;
        if (input.canonicalKey && item.canonicalKey !== input.canonicalKey) return false;
        if (input.archivedSkillId && item.archivedSkillId !== input.archivedSkillId) return false;
        if (input.cause && item.cause !== input.cause) return false;
        return true;
      })
      .sort((left, right) => compareIsoInstants(right.archivedAt, left.archivedAt) || left.id.localeCompare(right.id));
    return limit === undefined ? rows : rows.slice(0, limit);
  }

  appendSkillImprovement(recommendation: SkillImprovementRecommendation): SkillImprovementRecommendation {
    const index = this.dataset.skillImprovements.findIndex((item) => item.id === recommendation.id);
    const workItem = recommendation as SkillImprovementWorkItemRecommendation;
    const isOpenSkillWorkItem = Boolean(
      recommendation.skillId &&
      !recommendation.clusterId &&
      (recommendation.status === "open" || recommendation.status === "in-progress")
    );
    if (isOpenSkillWorkItem) {
      const normalizedKind = workItem.kind ?? "legacy";
      const conflict = this.dataset.skillImprovements.find((item) => {
        const existing = item as SkillImprovementWorkItemRecommendation;
        return item.id !== recommendation.id &&
          item.workspaceId === recommendation.workspaceId &&
          item.skillId === recommendation.skillId &&
          !item.clusterId &&
          (item.status === "open" || item.status === "in-progress") &&
          (existing.kind ?? "legacy") === normalizedKind;
      });
      if (conflict) {
        throw new Error(
          `skill_improvements_open_skill_kind_idx conflict for workspace ${recommendation.workspaceId}, skill ${recommendation.skillId}, kind ${normalizedKind}.`
        );
      }
    }
    if (index >= 0) {
      this.dataset.skillImprovements[index] = recommendation;
    } else {
      this.dataset.skillImprovements.push(recommendation);
    }
    return recommendation;
  }

  listSkillImprovements(input: { workspaceId: UUID; projectId?: UUID; status?: SkillImprovementRecommendation["status"]; limit?: number }): SkillImprovementRecommendation[] {
    const limit = input.limit === undefined ? undefined : Math.max(0, Math.floor(input.limit));
    const rows = this.dataset.skillImprovements
      .filter((item) => {
        if (item.workspaceId !== input.workspaceId) return false;
        if (input.status ? item.status !== input.status : item.status !== "open" && item.status !== "in-progress") return false;
        if (item.scope === "global") return true;
        return Boolean(input.projectId && item.projectId === input.projectId);
      })
      .sort((left, right) => compareIsoInstants(right.updatedAt, left.updatedAt));
    return limit === undefined ? rows : rows.slice(0, limit);
  }

  appendHealthScoreSnapshot(snapshot: HealthScoreSnapshot): HealthScoreSnapshot {
    const index = this.dataset.healthScoreSnapshots.findIndex((item) => item.id === snapshot.id);
    if (index >= 0) {
      const existing = this.dataset.healthScoreSnapshots[index]!;
      if (JSON.stringify(existing) !== JSON.stringify(snapshot)) {
        throw new Error(`Health score snapshot ${snapshot.id} already exists and cannot be mutated.`);
      }
      return existing;
    }
    this.dataset.healthScoreSnapshots.push(snapshot);
    return snapshot;
  }

  listHealthScoreSnapshots(input: { workspaceId: UUID; projectId?: UUID; limit?: number }): HealthScoreSnapshot[] {
    const limit = input.limit === undefined ? undefined : Math.max(0, Math.floor(input.limit));
    const rows = this.dataset.healthScoreSnapshots
      .filter((item) => {
        if (item.workspaceId !== input.workspaceId) return false;
        if (input.projectId === undefined) return item.scope === "global" || !item.projectId;
        return item.projectId === input.projectId;
      })
      .sort((left, right) => compareIsoInstants(right.computedAt, left.computedAt) || compareIsoInstants(right.createdAt, left.createdAt));
    return limit === undefined ? rows : rows.slice(0, limit);
  }

  appendSkillForgeObservation(observation: SkillForgeObservation): SkillForgeObservation {
    const index = this.dataset.skillForgeObservations.findIndex((item) => item.id === observation.id);
    if (index >= 0) {
      this.dataset.skillForgeObservations[index] = observation;
      return observation;
    }
    const coalesced = coalesceRecentSkillForgeObservation(
      this.dataset.skillForgeObservations,
      observation
    );
    if (coalesced) return coalesced;
    this.dataset.skillForgeObservations.push(observation);
    return observation;
  }

  appendSkillForgeCluster(cluster: SkillForgeCluster): SkillForgeCluster {
    const index = this.dataset.skillForgeClusters.findIndex((item) => item.id === cluster.id);
    if (index >= 0) {
      this.dataset.skillForgeClusters[index] = cluster;
    } else {
      this.dataset.skillForgeClusters.push(cluster);
    }
    return cluster;
  }

  async compareAndSetSkillForgeCluster(cluster: SkillForgeCluster, expectedRevision: number): Promise<boolean> {
    const current = this.dataset.skillForgeClusters.find((item) => item.id === cluster.id);
    if (!current || (current.revision ?? 0) !== expectedRevision) return false;
    this.appendSkillForgeCluster(cluster);
    return true;
  }

  appendSkillForgeFeedback(feedback: SkillForgeFeedback): SkillForgeFeedback {
    const index = this.dataset.skillForgeFeedback.findIndex((item) => item.id === feedback.id);
    if (index >= 0) {
      this.dataset.skillForgeFeedback[index] = feedback;
    } else {
      this.dataset.skillForgeFeedback.push(feedback);
    }
    return feedback;
  }

  appendToolEnrichmentFeedback(feedback: ToolEnrichmentFeedback): ToolEnrichmentFeedback {
    const index = this.dataset.toolEnrichmentFeedback.findIndex((item) => item.id === feedback.id);
    if (index >= 0) {
      this.dataset.toolEnrichmentFeedback[index] = feedback;
    } else {
      this.dataset.toolEnrichmentFeedback.push(feedback);
    }
    return feedback;
  }

  appendToolTrustPreset(preset: ToolTrustPreset): ToolTrustPreset {
    const index = this.dataset.toolTrustPresets.findIndex((item) => item.id === preset.id);
    if (index >= 0) {
      this.dataset.toolTrustPresets[index] = preset;
    } else {
      this.dataset.toolTrustPresets.push(preset);
    }
    return preset;
  }

  appendHarnessProfile(profile: AgentHarnessProfile): AgentHarnessProfile {
    const index = this.dataset.harnessProfiles.findIndex((item) => item.id === profile.id);
    if (index >= 0) {
      this.dataset.harnessProfiles[index] = profile;
    } else {
      this.dataset.harnessProfiles.push(profile);
    }
    return profile;
  }

  appendRecipe(recipe: CapabilityRecipe): CapabilityRecipe {
    const index = this.dataset.recipes.findIndex((item) => item.id === recipe.id);
    if (index >= 0) {
      this.dataset.recipes[index] = recipe;
    } else {
      this.dataset.recipes.push(recipe);
    }
    return recipe;
  }

  appendRecipeVersion(version: CapabilityRecipeVersion): CapabilityRecipeVersion {
    const index = this.dataset.recipeVersions.findIndex((item) => item.id === version.id);
    if (index >= 0) {
      this.dataset.recipeVersions[index] = version;
    } else {
      this.dataset.recipeVersions.push(version);
    }
    return version;
  }

  appendRecipeRunPlan(plan: RecipeRunPlan): RecipeRunPlan {
    const index = this.dataset.recipeRunPlans.findIndex((item) => item.id === plan.id);
    if (index >= 0) {
      this.dataset.recipeRunPlans[index] = plan;
    } else {
      this.dataset.recipeRunPlans.push(plan);
    }
    return plan;
  }

  appendAgentTemplate(template: AgentTemplate): AgentTemplate {
    const index = this.dataset.agentTemplates.findIndex((item) => item.id === template.id);
    if (index >= 0) {
      this.dataset.agentTemplates[index] = template;
    } else {
      this.dataset.agentTemplates.push(template);
    }
    return template;
  }

  appendAgentTemplateVersion(version: AgentTemplateVersion): AgentTemplateVersion {
    const index = this.dataset.agentTemplateVersions.findIndex((item) => item.id === version.id);
    if (index >= 0) {
      this.dataset.agentTemplateVersions[index] = version;
    } else {
      this.dataset.agentTemplateVersions.push(version);
    }
    return version;
  }

  appendAgentTemplateInstall(install: AgentTemplateInstall): AgentTemplateInstall {
    const index = this.dataset.agentTemplateInstalls.findIndex((item) => item.id === install.id);
    if (index >= 0) {
      this.dataset.agentTemplateInstalls[index] = install;
    } else {
      this.dataset.agentTemplateInstalls.push(install);
    }
    return install;
  }

  importAgentTemplate(input: AgentTemplateImportInput): AgentTemplateImportResult {
    return importAgentTemplateOnStore(this, input);
  }

  planAgentTemplateInstall(input: AgentTemplatePlanInstallInput): AgentTemplateInstallPlan {
    return planAgentTemplateInstallOnStore(this, input);
  }

  installAgentTemplate(input: AgentTemplateInstallInput): AgentTemplateInstallResult {
    return installAgentTemplateOnStore(this, input);
  }

  uninstallAgentTemplate(input: AgentTemplateUninstallInput): AgentTemplateUninstallResult {
    return uninstallAgentTemplateOnStore(this, input);
  }

  appendWorkflowSchedule(schedule: WorkflowSchedule): WorkflowSchedule {
    const index = this.dataset.workflowSchedules.findIndex((item) => item.id === schedule.id);
    if (index >= 0) {
      this.dataset.workflowSchedules[index] = schedule;
    } else {
      this.dataset.workflowSchedules.push(schedule);
    }
    return schedule;
  }

  appendWorkflowTask(task: WorkflowTask): WorkflowTask {
    const index = this.dataset.workflowTasks.findIndex((item) => item.id === task.id);
    const existing = index >= 0 ? this.dataset.workflowTasks[index] : undefined;
    // Receipt-less tasks stay appendable (legacy rows + historical event-log replays); the
    // ordering guard below only covers receipts the task actually claims to carry.
    const changedReceiptIds = [
      task.receiptId !== existing?.receiptId ? task.receiptId : undefined,
      task.resultReceiptId !== existing?.resultReceiptId ? task.resultReceiptId : undefined
    ].filter((receiptId): receiptId is string => Boolean(receiptId));
    for (const receiptId of changedReceiptIds) {
      if (!this.dataset.receipts.some((receipt) => receipt.id === receiptId)) {
        throw new Error(
          `Workflow task ${task.id} receipt dependency ${receiptId} must be appended before the task write.`
        );
      }
    }
    if (index >= 0) {
      this.dataset.workflowTasks[index] = task;
    } else {
      this.dataset.workflowTasks.push(task);
    }
    return task;
  }

  appendDelegationRecord(record: DelegationRecord): DelegationRecord {
    const index = this.dataset.delegationRecords.findIndex((item) => item.id === record.id);
    if (index >= 0) {
      this.dataset.delegationRecords[index] = record;
    } else {
      this.dataset.delegationRecords.push(record);
    }
    return record;
  }

  appendDelegationMessage(message: DelegationMessage): DelegationMessage {
    const index = this.dataset.delegationMessages.findIndex((item) => item.id === message.id);
    if (index >= 0) {
      this.dataset.delegationMessages[index] = message;
    } else {
      this.dataset.delegationMessages.push(message);
    }
    return message;
  }

  appendCompactionArtifact(artifact: CompactionArtifact): CompactionArtifact {
    const index = this.dataset.compactionArtifacts.findIndex((item) => item.id === artifact.id);
    if (index >= 0) {
      this.dataset.compactionArtifacts[index] = artifact;
    } else {
      this.dataset.compactionArtifacts.push(artifact);
    }
    return artifact;
  }

  appendAcpSession(session: AcpSession): AcpSession {
    const index = this.dataset.acpSessions.findIndex((item) => item.id === session.id);
    if (index >= 0) {
      this.dataset.acpSessions[index] = session;
    } else {
      this.dataset.acpSessions.push(session);
    }
    return session;
  }

  appendAcpCapabilitySnapshot(snapshot: AcpCapabilitySnapshot): AcpCapabilitySnapshot {
    const index = this.dataset.acpCapabilitySnapshots.findIndex((item) => item.id === snapshot.id);
    if (index >= 0) {
      this.dataset.acpCapabilitySnapshots[index] = snapshot;
    } else {
      this.dataset.acpCapabilitySnapshots.push(snapshot);
    }
    return snapshot;
  }

  appendTriggerRegistration(registration: TriggerRegistration): TriggerRegistration {
    const index = this.dataset.triggerRegistrations.findIndex((item) => item.id === registration.id);
    if (index >= 0) {
      this.dataset.triggerRegistrations[index] = registration;
    } else {
      this.dataset.triggerRegistrations.push(registration);
    }
    return registration;
  }

  appendInboundEvent(event: InboundEventRecord): InboundEventRecord {
    const index = this.dataset.inboundEvents.findIndex((item) => item.id === event.id);
    if (index >= 0) {
      this.dataset.inboundEvents[index] = event;
    } else {
      this.dataset.inboundEvents.push(event);
    }
    return event;
  }

  appendSoulProfile(profile: SoulProfile): SoulProfile {
    // Upsert by id, like appendHarnessProfile/appendToolTrustPreset and the SQL
    // backend's soul_profiles upsert — re-appending an existing id (e.g. a template
    // uninstall archiving a created soul) must not duplicate the profile.
    const index = this.dataset.soulProfiles.findIndex((item) => item.id === profile.id);
    if (index >= 0) {
      this.dataset.soulProfiles[index] = profile;
    } else {
      this.dataset.soulProfiles.push(profile);
    }
    return profile;
  }

  appendSoulEvent(event: SoulEvolutionEvent): SoulEvolutionEvent {
    this.dataset.soulEvents.push(event);
    return event;
  }

  appendWorkspaceMember(member: WorkspaceMember): WorkspaceMember {
    this.dataset.members.push(member);
    return member;
  }

  updateWorkspaceMember(member: WorkspaceMember): WorkspaceMember {
    const index = this.dataset.members.findIndex((item) => item.id === member.id);
    if (index < 0) {
      this.dataset.members.push(member);
      return member;
    }
    this.dataset.members[index] = member;
    return member;
  }

  appendOwnerApiKey(key: OwnerApiKeyRecord): OwnerApiKeyRecord {
    const index = this.dataset.ownerApiKeys.findIndex((item) => item.id === key.id);
    if (index >= 0) {
      this.dataset.ownerApiKeys[index] = key;
    } else {
      this.dataset.ownerApiKeys.push(key);
    }
    return key;
  }

  updateOwnerApiKey(key: OwnerApiKeyRecord): OwnerApiKeyRecord {
    const index = this.dataset.ownerApiKeys.findIndex((item) => item.id === key.id);
    if (index < 0) {
      throw new Error(`Unknown owner API key: ${key.id}`);
    }
    this.dataset.ownerApiKeys[index] = key;
    return key;
  }

  appendKeyRecord(key: KeyRecord): KeyRecord {
    const index = this.dataset.keyRecords.findIndex((item) => item.id === key.id);
    if (index >= 0) {
      this.dataset.keyRecords[index] = key;
    } else {
      this.dataset.keyRecords.push(key);
    }
    return key;
  }

  deleteKeyRecord(keyId: UUID): KeyRecord | undefined {
    const index = this.dataset.keyRecords.findIndex((item) => item.id === keyId);
    if (index < 0) return undefined;
    const [deleted] = this.dataset.keyRecords.splice(index, 1);
    return deleted;
  }

  appendEncryptedPayload(payload: EncryptedPayload): EncryptedPayload {
    const index = this.dataset.encryptedPayloads.findIndex((item) => item.id === payload.id);
    if (index >= 0) {
      this.dataset.encryptedPayloads[index] = payload;
    } else {
      this.dataset.encryptedPayloads.push(payload);
    }
    return payload;
  }

  replaceEncryptedPayload(previousId: UUID, payload: EncryptedPayload): EncryptedPayload {
    const index = this.dataset.encryptedPayloads.findIndex((item) => item.id === previousId);
    if (index >= 0) {
      this.dataset.encryptedPayloads.splice(index, 1, payload);
    } else {
      this.dataset.encryptedPayloads.push(payload);
    }
    return payload;
  }

  deleteEncryptedPayload(payloadId: UUID): EncryptedPayload | undefined {
    const index = this.dataset.encryptedPayloads.findIndex((item) => item.id === payloadId);
    if (index < 0) return undefined;
    const [deleted] = this.dataset.encryptedPayloads.splice(index, 1);
    return deleted;
  }

  protected reserveApprovalConsumptionSync(approvalId: UUID, reservationId: UUID, consumedAt: string): ApprovalPlan["approval"] | undefined {
    const approval = this.dataset.approvals.find(item => item.id === approvalId);
    if (!approval || (approval.consumptionReservationId !== reservationId && approvalLifetimeState(approval, Date.now()).expired)) return undefined;
    return this.consumeApproval(approvalId, reservationId, consumedAt);
  }

  async reserveApprovalConsumption(approvalId: UUID, reservationId: UUID, consumedAt = new Date().toISOString()): Promise<ApprovalPlan["approval"] | undefined> {
    // Caller timestamps cannot extend authority; journal replay uses consumeApprovalCore
    // with the historical consumption clock instead of today's clock.
    return this.reserveApprovalConsumptionSync(approvalId, reservationId, consumedAt);
  }

  consumeApproval(approvalId: UUID, receiptId: UUID, consumedAt = new Date().toISOString()): ApprovalPlan["approval"] | undefined {
    const hubClockMs = Date.now();
    const consumedAtMs = isoInstantToEpochMs(consumedAt);
    const approval = this.dataset.approvals.find((item) => item.id === approvalId);
    // Fresh authority includes the gate grant window. Replay keeps its historical predicate,
    // and an existing reservation owner can still finalize after either deadline.
    if (approval && approval.consumptionReservationId !== receiptId
      && (consumedAtMs === null || approvalLifetimeState(approval, hubClockMs).expired
        || approvalLifetimeState(approval, Math.max(hubClockMs, consumedAtMs)).expired)) return undefined;
    return this.consumeApprovalCore(approvalId, receiptId, consumedAt, Math.max(hubClockMs, consumedAtMs ?? hubClockMs));
  }

  protected consumeApprovalCore(approvalId: UUID, receiptId: UUID, consumedAt: string, expiryClockMs: number): ApprovalPlan["approval"] | undefined {
    const approval = this.dataset.approvals.find((item) => item.id === approvalId);
    if (!approval) return undefined;
    // Pending host transport tickets are internal one-time state, not human approvals.
    if (approval.status !== "approved" && !(approval.status === "pending" && isHostExecutionTicketApproval(approval))) return undefined;
    const finalizingReservation = approval.consumptionReservationId === receiptId;
    if (!finalizingReservation && approval.expiresAt !== undefined
      && !(Date.parse(approval.expiresAt) > expiryClockMs)) return undefined;
    // Two-phase consume continuity (mirrors SupabaseHubStore): an approval reserved before the
    // side effect ran is finalized by the same receipt id that took the reservation. That is the
    // same logical owner finishing its own consume, not a conflicting double-consume.
    const ownsReservation = approval.consumptionReservationId === receiptId;
    if (approval.consumedAt && approval.consumedReceiptId !== receiptId && !ownsReservation) {
      return undefined;
    }
    approval.consumedAt = ownsReservation && approval.consumedAt ? approval.consumedAt : consumedAt;
    approval.consumedReceiptId = receiptId;
    approval.consumptionReservationId = approval.consumptionReservationId ?? receiptId;
    return approval;
  }

  releaseApprovalConsumption(approvalId: UUID, receiptId: UUID): ApprovalPlan["approval"] | undefined {
    const approval = this.dataset.approvals.find((item) => item.id === approvalId);
    if (!approval) return undefined;
    // Legacy memory/JSONL reservations also stamp consumedReceiptId. The receipt ledger
    // distinguishes a held reservation from a completed effect without rewriting old journals.
    // Recovery/outbox evidence can also prove commit before that receipt exists. Check under
    // the backend mutation lock (JSONL) so a concurrent committed record wins.
    if (hasCommittedApprovalEffect(this.dataset, approval, receiptId)) {
      return undefined;
    }
    // A failed/pre-dispatch reservation remains recoverable by its owning id.
    if (approval.consumedReceiptId !== receiptId && approval.consumptionReservationId !== receiptId) {
      return undefined;
    }
    delete approval.consumedAt;
    delete approval.consumedReceiptId;
    delete approval.consumptionReservationId;
    return approval;
  }

  listPendingApprovals(input: ListPendingApprovalsInput): ListPendingApprovalsResult {
    return listPendingApprovalsFromDataset(this.dataset, input);
  }

  decideApproval(input: DecideApprovalStoreInput): { approval: ApprovalPlan["approval"]; receipt: ToolCallReceipt } {
    const plan = planApprovalDecision(this.dataset, input);
    // This backend mutates the stored approval in place.
    const approval = plan.current;
    Object.assign(approval, plan.update);
    const receipt = this.appendReceipt(createReceipt(buildApprovalDecisionReceiptInput(approval, input, plan, this.dataset)));
    approval.decisionReceiptId = receipt.id;
    // A139 — the ApprovalDecided event annotates the REQUESTER's run: it keeps the run's own
    // (actor, session) binding, and it may never veto a decision that already passed its own
    // authorization and carries its receipt. A refused annotation degrades to a recorded skip.
    // recordRunEvent is synchronous, so this catch covers the refusals it raises inline — a run
    // outside the decision's scope and a run already in a terminal status. A durable write that
    // fails later surfaces at the backend's flush(), outside this call.
    const runEvent = buildApprovalDecidedRunEventInput(this.dataset, approval, input, receipt.id, plan.decidedBy);
    if (runEvent) {
      try {
        this.recordRunEvent(runEvent);
      } catch (error) {
        approval.metadata = {
          ...(approval.metadata ?? {}),
          [APPROVAL_DECISION_RUN_EVENT_SKIP_KEY]: approvalDecisionRunEventSkipReason(error)
        };
      }
    }
    return { approval, receipt };
  }

  expireApproval(input: ExpireApprovalStoreInput): { approval: ApprovalPlan["approval"]; receipt: ToolCallReceipt } {
    const plan = planApprovalExpiry(this.dataset, input);
    // This backend mutates the stored approval in place.
    const approval = plan.current;
    Object.assign(approval, plan.update);
    const receipt = this.appendReceipt(createReceipt(buildApprovalExpiryReceiptInput(approval, input, this.dataset)));
    approval.decisionReceiptId = receipt.id;
    return { approval, receipt };
  }

  upsertToolTrustPreset(input: ToolTrustPresetInput): ToolTrustPresetPlan {
    const plan = createToolTrustPreset({ ...input, dataset: this.dataset });
    const receipt = this.appendReceipt(plan.receipt);
    const version = this.appendResourceVersion({ ...plan.version, sourceReceiptIds: [receipt.id] });
    const preset = this.appendToolTrustPreset({
      ...plan.preset,
      receiptId: receipt.id,
      policyBundleResourceVersionId: version.id
    });
    return { ...plan, preset, receipt, version };
  }

  applyMode(input: ApplyModeInput): ApplyModeResult {
    return applyModeOnStore(this, input);
  }

  clearMode(input: ClearModeInput): ClearModeResult {
    return clearModeOnStore(this, input);
  }

  validateRecipe(input: { manifest: unknown }): RecipeValidationResult {
    return validateRecipeManifest(input.manifest);
  }

  importRecipe(input: RecipeImportInput): RecipeImportResult {
    return importRecipeOnStore(this, input);
  }

  planRecipeRun(input: RecipePlanRunInput): RecipePlanRunResult {
    return planRecipeRunOnStore(this, input);
  }

  listWorkflowSchedules(input: ListWorkflowSchedulesInput): WorkflowSchedule[] {
    return listWorkflowSchedules(this.dataset, input);
  }

  createWorkflowSchedule(input: CreateWorkflowScheduleInput): CreateWorkflowScheduleResult {
    return createWorkflowScheduleOnStore(this, input);
  }

  pauseWorkflowSchedule(input: PauseWorkflowScheduleInput): CreateWorkflowScheduleResult {
    return pauseWorkflowScheduleOnStore(this, input);
  }

  runWorkflowScheduleNow(input: RunWorkflowScheduleInput): RunWorkflowScheduleResult {
    return runWorkflowScheduleNowOnStore(this, input);
  }

  runDueWorkflowSchedules(input: RunDueWorkflowSchedulesInput): RunDueWorkflowSchedulesResult {
    return runDueWorkflowSchedulesOnStore(this, input);
  }

  createWorkflowTask(input: CreateWorkflowTaskInput): CreateWorkflowTaskResult {
    return createWorkflowTaskOnStore(this, input);
  }

  readWorkflowTask(input: ReadWorkflowTaskInput): WorkflowTask | undefined {
    return readWorkflowTaskFromDataset(this.dataset, input);
  }

  async readWorkflowTaskPoint(input: ReadWorkflowTaskInput): Promise<PointOpResult<TaskStatusPointValue>> {
    try {
      const task = readWorkflowTaskFromDataset(this.dataset, input);
      if (!task) return { state: "absent" };
      return {
        state: "found",
        value: {
          task,
          delegation: this.dataset.delegationRecords.find((item) => item.taskId === task.id),
          messages: this.dataset.delegationMessages
            .filter((item) => item.taskId === task.id)
            .sort((left, right) => compareIsoInstants(left.createdAt, right.createdAt) || left.id.localeCompare(right.id))
        }
      };
    } catch (error) {
      return {
        state: "unavailable",
        retryable: true,
        failure: `${POINT_OPERATION_MESSAGES.taskUnavailable} ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  listWorkflowTasks(input: ListWorkflowTasksInput): WorkflowTask[] {
    return listWorkflowTasksFromDataset(this.dataset, input);
  }

  /**
   * In-memory parity for the targeted orphan-candidate read.
   *
   * This backend holds the whole relation, so the "targeted" read is just the shared predicate
   * over the dataset. It exists so the janitor takes the SAME code path on every backend — a
   * repair that only works on Supabase is a repair nobody tests — and so the scan can honestly
   * report `complete` coverage from provenance rather than from a backend-kind assumption.
   */
  async listOrphanWorkflowTaskCandidates(
    input: OrphanWorkflowTaskCandidateInput
  ): Promise<WorkflowTask[]> {
    const { selectOrphanWorkflowTaskCandidates } = await import("../data-lifecycle/orphan-task-receipts.js");
    return selectOrphanWorkflowTaskCandidates(this.dataset.workflowTasks, {
      workspaceId: input.workspaceId,
      projectId: input.projectId
    });
  }

  completeWorkflowTask(input: CompleteWorkflowTaskInput): CreateWorkflowTaskResult {
    return completeWorkflowTaskOnStore(this, input);
  }

  async completeWorkflowTaskPoint(input: CompleteWorkflowTaskInput): Promise<PointOpResult<TaskWritePointValue>> {
    const task = readWorkflowTaskFromDataset(this.dataset, input);
    if (!task) return { state: "absent", committed: false, idempotencyKey: input.idempotencyKey };
    if (["blocked", "cancelled", "succeeded", "failed"].includes(task.status)) {
      return {
        state: "found",
        value: { task },
        committed: true,
        failure: POINT_OPERATION_MESSAGES.alreadyTerminal,
        idempotencyKey: input.idempotencyKey
      };
    }
    const questionGuardError = workflowTaskCompletionQuestionGuardError(
      this.dataset,
      task,
      input.now ?? new Date().toISOString(),
      { status: input.status }
    );
    if (questionGuardError) {
      if (!isPointOperationUnavailableError(questionGuardError)) throw questionGuardError;
      return {
        state: "unavailable",
        committed: false,
        retryable: true,
        idempotencyKey: input.idempotencyKey,
        failure: `${POINT_OPERATION_MESSAGES.taskUnavailable} ${questionGuardError.message}`
      };
    }
    try {
      const value = this.completeWorkflowTask(input);
      return { state: "found", value, committed: true, idempotencyKey: input.idempotencyKey };
    } catch (error) {
      if (!isPointOperationUnavailableError(error)) throw error;
      return {
        state: "unavailable",
        retryable: true,
        idempotencyKey: input.idempotencyKey,
        failure: `${POINT_OPERATION_MESSAGES.taskWriteAmbiguous} ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  claimWorkflowTask(input: ClaimWorkflowTaskInput): CreateWorkflowTaskResult {
    return claimWorkflowTaskOnStore(this, input);
  }

  async claimWorkflowTaskPoint(input: ClaimWorkflowTaskInput): Promise<PointOpResult<TaskWritePointValue>> {
    if (!readWorkflowTaskFromDataset(this.dataset, input)) return { state: "absent", committed: false };
    try {
      const value = this.claimWorkflowTask(input);
      return { state: "found", value, committed: true };
    } catch (error) {
      if (!isPointOperationUnavailableError(error)) throw error;
      return {
        state: "unavailable",
        retryable: true,
        failure: `${POINT_OPERATION_MESSAGES.taskWriteAmbiguous} ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  cancelWorkflowTask(input: CancelWorkflowTaskInput): CreateWorkflowTaskResult {
    return cancelWorkflowTaskOnStore(this, input);
  }

  widenWorkflowTaskLaneClaims(input: WidenWorkflowTaskLaneClaimsInput): CreateWorkflowTaskResult {
    return widenWorkflowTaskLaneClaimsOnStore(this, input);
  }

  loadSources(input: LoadSourcesInput): LoadSourcesResult {
    return loadSourcesFromDataset(this.dataset, input);
  }

  delegateTask(input: DelegateTaskInput): DelegateTaskResult {
    return delegateTaskOnStore(this, input);
  }

  delegateBatch(input: DelegateBatchInput): DelegateBatchResult {
    return delegateBatchOnStore(this, input);
  }

  joinFanout(input: JoinFanoutInput): JoinFanoutResult {
    return joinFanoutOnStore(this, input);
  }

  readDelegatedTask(input: ReadWorkflowTaskInput): WorkflowTask | undefined {
    return readDelegatedTaskFromDataset(this.dataset, input);
  }

  askDelegationQuestion(input: AskDelegationQuestionInput): AskDelegationQuestionResult {
    return askDelegationQuestionOnStore(this, input);
  }

  answerDelegationQuestion(input: AnswerDelegationQuestionInput): AnswerDelegationQuestionResult {
    return answerDelegationQuestionOnStore(this, input);
  }

  expireDelegationQuestionWithDefault(input: ExpireDelegationQuestionInput): ExpireDelegationQuestionResult {
    return expireDelegationQuestionWithDefaultOnStore(this, input);
  }

  sweepExpiredDelegationQuestions(input: SweepExpiredDelegationQuestionsInput): SweepExpiredDelegationQuestionsResult {
    return sweepExpiredDelegationQuestionsOnStore(this, input);
  }

  issueDelegationGuidance(input: IssueDelegationGuidanceInput): IssueDelegationGuidanceResult {
    return issueDelegationGuidanceOnStore(this, input);
  }

  acknowledgeDelegationGuidance(input: AcknowledgeDelegationGuidanceInput): AcknowledgeDelegationGuidanceResult {
    return acknowledgeDelegationGuidanceOnStore(this, input);
  }

  noteDelegationProgress(input: NoteDelegationProgressInput): NoteDelegationProgressResult {
    return noteDelegationProgressOnStore(this, input);
  }

  async noteDelegationProgressPoint(input: NoteDelegationProgressInput): Promise<PointOpResult<TaskNotePointValue>> {
    const task = readWorkflowTaskFromDataset(this.dataset, input);
    if (!task) return { state: "absent", committed: false, idempotencyKey: input.idempotencyKey };
    const duplicate = input.idempotencyKey
      ? this.dataset.runEvents.find((event) => event.runId === task.runId && event.idempotencyKey === input.idempotencyKey)
      : undefined;
    if (duplicate) {
      if (!delegationProgressReplayMatches(duplicate, task, input.actorId)) {
        const value = delegationProgressCollisionResult(duplicate, task, input);
        return {
          state: "unavailable",
          value,
          committed: false,
          retryable: false,
          failure: value.failure,
          idempotencyKey: input.idempotencyKey
        };
      }
      // Re-enter the direct path even for a duplicate so a prior event-only partial write can
      // still reconcile the eligible waiting_agent -> running transition. The semantic binding
      // above makes recordRunEvent's same-key reuse safe.
      const value = this.noteDelegationProgress(input);
      return {
        state: "found",
        value: { ...value, deduplicated: true },
        committed: true,
        idempotencyKey: input.idempotencyKey
      };
    }
    try {
      const value = this.noteDelegationProgress(input);
      return { state: "found", value, committed: true, idempotencyKey: input.idempotencyKey };
    } catch (error) {
      if (!isPointOperationUnavailableError(error)) throw error;
      return {
        state: "unavailable",
        retryable: true,
        idempotencyKey: input.idempotencyKey,
        failure: `${POINT_OPERATION_MESSAGES.taskWriteAmbiguous} ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  listDelegationMessages(input: ListDelegationMessagesInput): ListDelegationMessagesResult {
    return listDelegationMessagesFromDataset(this.dataset, input);
  }

  readDelegationMessage(input: ReadDelegationMessageInput): DelegationMessage | undefined {
    return readDelegationMessageFromDataset(this.dataset, input);
  }

  async readDelegationMessagePoint(input: ReadDelegationMessageInput): Promise<PointOpResult<DelegationMessage>> {
    try {
      const message = readDelegationMessageFromDataset(this.dataset, input);
      return message ? { state: "found", value: message } : { state: "absent" };
    } catch (error) {
      return {
        state: "unavailable",
        retryable: true,
        failure: `${POINT_OPERATION_MESSAGES.taskUnavailable} ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  createCompactionArtifact(input: CreateCompactionArtifactInput): CompactionArtifactResult {
    return createCompactionArtifactOnStore(this, input);
  }

  createAcpDescriptor(input: CreateAcpDescriptorInput): AcpDescriptorResult {
    return createAcpDescriptorOnStore(this, input);
  }

  createAcpSession(input: CreateAcpSessionInput): AcpSessionResult {
    return createAcpSessionOnStore(this, input);
  }

  async invokeAcpTool(input: InvokeAcpToolInput): Promise<AcpToolInvocationResult> {
    return invokeAcpToolOnStore(this, input);
  }

  markHandoffLoaded(handoffId: UUID, actorId: UUID, loadedAt = new Date().toISOString()): AgentHandoff | undefined {
    const handoff = this.dataset.handoffs.find((item) => item.id === handoffId);
    if (!handoff) return undefined;
    handoff.status = "loaded";
    handoff.loadedAt = loadedAt;
    handoff.loadedByActorId = actorId;
    return handoff;
  }

  appendResourceMarking(marking: ResourceMarking, _options?: { clearMaxAudience?: boolean }): ResourceMarking {
    const index = this.dataset.resourceMarkings.findIndex(
      (item) => item.resourceKind === marking.resourceKind && item.resourceId === marking.resourceId
    );
    if (index >= 0) {
      this.dataset.resourceMarkings[index] = marking;
    } else {
      this.dataset.resourceMarkings.push(marking);
    }
    return marking;
  }

  appendResourceShareGrant(grant: ResourceShareGrant): ResourceShareGrant {
    const index = this.dataset.resourceShareGrants.findIndex((item) => item.id === grant.id);
    if (index >= 0) {
      this.dataset.resourceShareGrants[index] = grant;
    } else {
      this.dataset.resourceShareGrants.push(grant);
    }
    return grant;
  }

  appendOwnerElevationGrant(grant: OwnerElevationGrant): OwnerElevationGrant {
    const index = this.dataset.ownerElevationGrants.findIndex((item) => item.id === grant.id);
    if (index >= 0) {
      this.dataset.ownerElevationGrants[index] = grant;
    } else {
      this.dataset.ownerElevationGrants.push(grant);
    }
    return grant;
  }

  appendResourcePromotion(promotion: ResourcePromotion): ResourcePromotion {
    const index = this.dataset.resourcePromotions.findIndex((item) => item.id === promotion.id);
    if (index >= 0) {
      this.dataset.resourcePromotions[index] = promotion;
    } else {
      this.dataset.resourcePromotions.push(promotion);
    }
    return promotion;
  }

  appendResourceContributor(contributor: ResourceContributor): ResourceContributor {
    const index = this.dataset.resourceContributors.findIndex((item) => item.id === contributor.id);
    if (index >= 0) {
      this.dataset.resourceContributors[index] = contributor;
    } else {
      this.dataset.resourceContributors.push(contributor);
    }
    return contributor;
  }

  appendResourceCrew(crew: ResourceCrew): ResourceCrew {
    const index = this.dataset.resourceCrews.findIndex((item) => item.id === crew.id);
    if (index >= 0) {
      this.dataset.resourceCrews[index] = crew;
    } else {
      this.dataset.resourceCrews.push(crew);
    }
    return crew;
  }

  appendResourceCrewMember(member: ResourceCrewMember): ResourceCrewMember {
    const index = this.dataset.resourceCrewMembers.findIndex((item) => item.id === member.id);
    if (index >= 0) {
      this.dataset.resourceCrewMembers[index] = member;
    } else {
      this.dataset.resourceCrewMembers.push(member);
    }
    return member;
  }

  appendWorkflowLiveItem(item: WorkflowLiveItem): WorkflowLiveItem {
    const index = this.dataset.workflowLiveItems.findIndex((existing) => existing.id === item.id);
    if (index >= 0) {
      this.dataset.workflowLiveItems[index] = item;
    } else {
      this.dataset.workflowLiveItems.push(item);
    }
    return item;
  }

  appendWarRoomEvent(event: WarRoomEvent): WarRoomEvent {
    const index = this.dataset.warRoomEvents.findIndex((existing) => existing.id === event.id);
    if (index >= 0) {
      this.dataset.warRoomEvents[index] = event;
    } else {
      this.dataset.warRoomEvents.push(event);
    }
    return event;
  }

  appendResourceVersion(version: ResourceVersionRecord, options?: AppendResourceVersionOptions): ResourceVersionRecord {
    assertResourceVersionOptions(this.getSchemaCompatibility(), options);
    const existing = this.dataset.resourceVersions.find((item) => item.id === version.id);
    if (existing) return assertAppendOnlyResourceVersion(existing, version);
    this.dataset.resourceVersions.push(version);
    return version;
  }

  ensureResourceVersionsLoaded(versionIds: UUID[]): Promise<ResourceVersionRecord[]> {
    const versionsById = new Map(this.dataset.resourceVersions.map((version) => [version.id, version]));
    return Promise.resolve([...new Set(versionIds)].flatMap((id) => {
      const version = versionsById.get(id);
      return version ? [version] : [];
    }));
  }

  listResourceVersionHistory(input: {
    workspaceId: UUID;
    projectId?: UUID;
    resourceKind: ResourceVersionRecord["resourceKind"];
    resourceId: UUID;
    limit?: number;
  }): Promise<ResourceVersionRecord[]> {
    const history = this.dataset.resourceVersions
      .filter((version) =>
        version.workspaceId === input.workspaceId &&
        (input.projectId ? version.projectId === undefined || version.projectId === input.projectId : version.projectId === undefined) &&
        version.resourceKind === input.resourceKind &&
        version.resourceId === input.resourceId
      )
      .sort((left, right) => right.version - left.version);
    return Promise.resolve(input.limit === undefined ? history : history.slice(0, Math.max(0, input.limit)));
  }

  emitWarRoomEvent(input: EmitWarRoomEventInput): EmitWarRoomEventResult {
    return emitWarRoomEventOnStore(this, input);
  }

  registerTrigger(input: CreateTriggerRegistrationInput): RegisterTriggerOnStoreResult {
    return registerTriggerOnStore(this, input);
  }

  recordInboundEvent(input: RecordInboundEventInput): RecordInboundEventOnStoreResult {
    return recordInboundEventOnStore(this, input);
  }

  recordInboundEventAndDispatch(input: RecordInboundEventAndDispatchInput): RecordInboundEventAndDispatchResult {
    return recordInboundEventAndDispatchOnStore(this, input);
  }

  protected autoMarkSeatPrivate(input: {
    workspaceId: UUID;
    actorId?: UUID;
    resourceKind: ShareableResourceKind;
    resourceId: UUID;
    projectId?: UUID;
  }): void {
    autoMarkSeatPrivateOnStore(this, input);
  }

  markResourceAudience(input: MarkResourceAudienceInput): ResourceMarking {
    return markResourceAudienceOnStore(this, input);
  }

  promoteResource(input: PromoteResourceInput): PromoteResourceResult {
    return promoteResourceOnStore(this, input);
  }

  approveResourcePromotion(input: ApproveResourcePromotionInput): { promotion: ResourcePromotion; marking?: ResourceMarking; receipt: ToolCallReceipt } {
    return approveResourcePromotionOnStore(this, input);
  }

  grantResourceShare(input: GrantResourceShareInput): { grant: ResourceShareGrant; receipt: ToolCallReceipt } {
    return grantResourceShareOnStore(this, input);
  }

  revokeResourceShare(input: RevokeResourceShareInput): { grant: ResourceShareGrant; receipt: ToolCallReceipt } {
    return revokeResourceShareOnStore(this, input);
  }

  breakGlassReadResource(input: BreakGlassReadResourceInput): BreakGlassReadResourceResult {
    return breakGlassReadResourceOnStore(this, input);
  }

  grantOwnerElevation(input: Omit<GrantOwnerElevationInput, "dataset">): {
    grant: OwnerElevationGrant;
    receipt: ToolCallReceipt;
  } {
    return grantOwnerElevationOnStore(this, input);
  }

  revokeOwnerElevation(input: RevokeOwnerElevationOnStoreInput): {
    grant: OwnerElevationGrant;
    receipt: ToolCallReceipt;
  } {
    return revokeOwnerElevationOnStore(this, input);
  }

  listOwnerElevationGrants(
    workspaceId: UUID,
    options: { actorId?: UUID; activeOnly?: boolean; now?: Date } = {}
  ): OwnerElevationGrant[] {
    return listOwnerElevationGrantsFromDataset(this.dataset, workspaceId, options);
  }

  resolveOwnerElevation(workspaceId: UUID, actorId: UUID, now?: Date): ResolvedOwnerElevation {
    return resolveOwnerElevationFromDataset(this.dataset, workspaceId, actorId, now);
  }

  createProjectWithElevation(input: CreateProjectWithElevationInput): { project: Project; receipt: ToolCallReceipt } {
    return createProjectWithElevationOnStore(this, input);
  }

  renameProjectWithElevation(input: RenameProjectWithElevationInput): { project: Project; receipt: ToolCallReceipt } {
    return renameProjectWithElevationOnStore(this, input);
  }

  recordSkillContribution(input: RecordSkillContributionStoreInput): RecordSkillContributionResult {
    return recordSkillContributionOnStore(this, input);
  }

  createResourceCrew(input: CreateResourceCrewInput): { crew: ResourceCrew; receipt: ToolCallReceipt } {
    return createResourceCrewOnStore(this, input);
  }

  addResourceCrewMember(input: AddResourceCrewMemberInput): { member: ResourceCrewMember; receipt: ToolCallReceipt } {
    return addResourceCrewMemberOnStore(this, input);
  }

  private appendVersionForGoalMutation(input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    resourceKind: "goal-profile" | "goal-resource-link";
    resourceId: UUID;
    resourceName: string;
    snapshot: Record<string, unknown>;
    changeSummary: string;
    receiptId: UUID;
    operation?: "create" | "update" | "archive";
  }): ResourceVersionRecord {
    const built = createResourceVersion({
      dataset: this.dataset,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      resourceName: input.resourceName,
      operation: input.operation,
      snapshot: input.snapshot,
      changeSummary: input.changeSummary,
      sourceReceiptIds: [input.receiptId]
    });
    return this.appendResourceVersion(built.version);
  }

  private persistDocumentMutation(result: DocumentMutationResult, lifecycle?: {
    surface?: AgentSurface;
    sessionId?: UUID;
    runId?: UUID;
  }): DocumentMutationResult {
    result.receipt = this.appendReceipt(result.receipt);
    this.appendDocument(result.document);
    this.appendDocumentRevision(result.revision);
    for (const chunk of result.chunks) this.appendDocumentChunk(chunk);
    this.appendDocumentIndexJob(result.indexJob);
    const source = result.document.contextSourceId
      ? this.dataset.contextSources.find((item) => item.id === result.document.contextSourceId)
      : undefined;
    if (source && source.lastIndexedAt !== result.document.lastIndexedAt) {
      this.appendContextSource({ ...source, lastIndexedAt: result.document.lastIndexedAt });
    }
    if (result.created) {
      this.autoMarkSeatPrivate({
        workspaceId: result.document.workspaceId,
        actorId: result.document.createdBy,
        resourceKind: "document",
        resourceId: result.document.id,
        projectId: result.document.projectId
      });
    }
    this.appendHookEvent(documentMutationHookEvent({ result, ...lifecycle }));
    return result;
  }

  private appendVersionForDocumentMutation(result: DocumentMutationResult): ResourceVersionRecord {
    const { content: _content, ...revision } = result.revision;
    const operation = result.revision.operation === "reindex" || result.revision.operation === "move" ? "update" : result.revision.operation;
    const built = createResourceVersion({
      dataset: this.dataset,
      workspaceId: result.document.workspaceId,
      projectId: result.document.projectId,
      actorId: result.revision.actorId,
      resourceKind: "document",
      resourceId: result.document.id,
      resourceName: result.document.title,
      operation,
      snapshot: {
        document: result.document,
        revision,
        chunkCount: result.chunks.length
      },
      changeSummary: `${result.revision.operation} document ${result.document.path}`,
      sourceReceiptIds: [result.receipt.id]
    });
    return this.appendResourceVersion(built.version);
  }

  /**
   * Every core document write runs through here: a DENIED write (viewer seat, no write access)
   * throws with a blocked receipt attached, and that receipt is appended before the denial
   * propagates, so a refused write still leaves an audit row (RDM1001-18).
   */
  private documentWrite<T>(write: () => T): T {
    return withDocumentWriteDenialReceipt(write, (receipt) => this.appendReceipt(receipt));
  }

  listDocuments(input: Omit<DocumentInventoryInput, "dataset">): DocumentInventoryResult {
    const result = listDocumentInventoryCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  upsertDocument(input: Omit<DocumentWriteInput, "dataset">): DocumentMutationResult & { version: ResourceVersionRecord } {
    const result = this.persistDocumentMutation(this.documentWrite(() => upsertDocumentCore({ ...input, dataset: this.dataset })), input);
    const version = this.appendVersionForDocumentMutation(result);
    return { ...result, version };
  }

  moveDocument(input: Omit<DocumentMoveInput, "dataset">): DocumentMutationResult & { version: ResourceVersionRecord } {
    const result = this.persistDocumentMutation(this.documentWrite(() => moveDocumentCore({ ...input, dataset: this.dataset })), input);
    const version = this.appendVersionForDocumentMutation(result);
    return { ...result, version };
  }

  archiveDocument(input: Omit<DocumentWriteInput, "dataset"> & { documentId: UUID }): DocumentMutationResult & { version: ResourceVersionRecord } {
    const result = this.persistDocumentMutation(this.documentWrite(() => archiveDocumentCore({ ...input, dataset: this.dataset })), input);
    const version = this.appendVersionForDocumentMutation(result);
    return { ...result, version };
  }

  getDocumentContent(input: Omit<DocumentReadInput, "dataset"> & { surface?: AgentSurface }): DocumentContentResult {
    const result = getDocumentContentCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  getDocumentContext(input: Omit<DocumentContextInput, "dataset">): DocumentContextResult {
    const result = getDocumentContextCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  getDocumentLines(input: Omit<DocumentLineRangeInput, "dataset">): DocumentLineRangeResult {
    const result = getDocumentLinesCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  patchDocumentLines(input: Omit<DocumentLinePatchInput, "dataset">): DocumentLinePatchResult & { version: ResourceVersionRecord } {
    const result = this.documentWrite(() => patchDocumentLinesCore({ ...input, dataset: this.dataset }));
    this.persistDocumentMutation(result, input);
    const version = this.appendVersionForDocumentMutation(result);
    return { ...result, version };
  }

  getDocumentHistory(input: Omit<DocumentHistoryInput, "dataset">): DocumentHistoryResult {
    const result = getDocumentHistoryCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  restoreDocumentRevision(input: Omit<DocumentRestoreInput, "dataset">): DocumentMutationResult & { version: ResourceVersionRecord } {
    const result = this.persistDocumentMutation(this.documentWrite(() => restoreDocumentRevisionCore({ ...input, dataset: this.dataset })), input);
    const version = this.appendVersionForDocumentMutation(result);
    return { ...result, version };
  }

  searchDocuments(input: Omit<DocumentSearchInput, "dataset">): DocumentSearchResult {
    const result = searchDocumentsCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  // The in-memory / JSONL runtime has no pgvector backend, so semantic search degrades to the
  // keyword ranker. SupabaseHubStore overrides this with the real hybrid pipeline.
  async searchDocumentsSemantic(input: Omit<DocumentSemanticSearchInput, "dataset" | "hits">): Promise<DocumentSearchResult> {
    return this.searchDocuments(input);
  }

  // Same degrade rule for the per-document Q&A path (context v3 T3): no pgvector here, so the
  // lexical rankChunks ordering stands. SupabaseHubStore overrides with the document-scoped RPC.
  async getDocumentContextSemantic(input: Omit<DocumentContextInput, "dataset">): Promise<DocumentContextResult> {
    return this.getDocumentContext(input);
  }

  getDocumentBacklinks(input: Omit<DocumentBacklinkInput, "dataset">): DocumentBacklinkResult {
    const result = getDocumentBacklinksCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  getDocumentProvenance(input: Omit<DocumentProvenanceInput, "dataset">): DocumentProvenanceResult {
    const result = getDocumentProvenanceCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  planDocumentGardener(input: Omit<DocumentGardenerInput, "dataset">): DocumentGardenerPlanResult {
    const result = planDocumentGardenerCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  buildDocumentGraph(input: Omit<DocumentGraphInput, "dataset">): DocumentGraphResult {
    const result = buildDocumentGraphCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  createDiagnosticsBundle(input: DiagnosticsBundleInput): DiagnosticsBundleResult {
    return createDiagnosticsBundleOnStore(this, input);
  }

  getPolicyTimeline(input: PolicyTimelineInput): PolicyTimeline {
    return buildPolicyTimeline(this.dataset, input);
  }

  createGoalProfile(input: Parameters<typeof createGoalProfile>[0]): ReturnType<typeof createGoalProfile> & { version: ResourceVersionRecord } {
    const result = createGoalProfile({ ...input, dataset: this.dataset });
    this.appendGoalProfile(result.profile);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForGoalMutation({
      workspaceId: result.profile.workspaceId,
      projectId: result.profile.projectId,
      actorId: input.actorId,
      resourceKind: "goal-profile",
      resourceId: result.profile.id,
      resourceName: result.profile.name,
      snapshot: { ...result.profile },
      changeSummary: "Created goal profile.",
      receiptId: result.receipt.id,
      operation: "create"
    });
    return { ...result, version };
  }

  updateGoalProfile(input: Parameters<typeof updateGoalProfile>[0]): ReturnType<typeof updateGoalProfile> & { version: ResourceVersionRecord } {
    const result = updateGoalProfile({ ...input, dataset: this.dataset });
    this.appendGoalProfile(result.profile);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForGoalMutation({
      workspaceId: result.profile.workspaceId,
      projectId: result.profile.projectId,
      actorId: input.actorId,
      resourceKind: "goal-profile",
      resourceId: result.profile.id,
      resourceName: result.profile.name,
      snapshot: { ...result.profile },
      changeSummary: "Updated goal profile.",
      receiptId: result.receipt.id,
      operation: result.profile.status === "archived" ? "archive" : "update"
    });
    return { ...result, version };
  }

  linkResourceToGoal(input: Parameters<typeof linkResourceToGoal>[0]): ReturnType<typeof linkResourceToGoal> & { version: ResourceVersionRecord } {
    const result = linkResourceToGoal({ ...input, dataset: this.dataset });
    this.appendGoalResourceLink(result.link);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForGoalMutation({
      workspaceId: result.link.workspaceId,
      projectId: result.link.projectId,
      actorId: input.actorId,
      resourceKind: "goal-resource-link",
      resourceId: result.link.id,
      resourceName: `${result.link.resourceKind}:${result.link.resourceId}`,
      snapshot: { ...result.link },
      changeSummary: "Linked resource to goal.",
      receiptId: result.receipt.id,
      operation: "create"
    });
    return { ...result, version };
  }

  unlinkResourceFromGoal(input: Parameters<typeof unlinkResourceFromGoal>[0]): ReturnType<typeof unlinkResourceFromGoal> & { version: ResourceVersionRecord } {
    const result = unlinkResourceFromGoal({ ...input, dataset: this.dataset });
    this.appendGoalResourceLink(result.link);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForGoalMutation({
      workspaceId: result.link.workspaceId,
      projectId: result.link.projectId,
      actorId: input.actorId,
      resourceKind: "goal-resource-link",
      resourceId: result.link.id,
      resourceName: `${result.link.resourceKind}:${result.link.resourceId}`,
      snapshot: { ...result.link },
      changeSummary: "Archived goal resource link.",
      receiptId: result.receipt.id,
      operation: "archive"
    });
    return { ...result, version };
  }

  private appendVersionForOperationsMutation(input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    resourceKind: "dataset" | "operation";
    resourceId: UUID;
    resourceName: string;
    snapshot: Record<string, unknown>;
    changeSummary: string;
    receiptId: UUID;
    operation?: "create" | "update" | "archive";
  }): ResourceVersionRecord {
    const built = createResourceVersion({
      dataset: this.dataset,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      resourceName: input.resourceName,
      operation: input.operation,
      snapshot: input.snapshot,
      changeSummary: input.changeSummary,
      sourceReceiptIds: [input.receiptId]
    });
    return this.appendResourceVersion(built.version);
  }

  createDataset(input: Omit<Parameters<typeof createDataset>[0], "dataset">): { record: DatasetRecord; receipt: ToolCallReceipt; version: ResourceVersionRecord } {
    const result = createDataset({ ...input, dataset: this.dataset });
    this.appendDataset(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForOperationsMutation({
      workspaceId: result.record.workspaceId,
      projectId: result.record.projectId,
      actorId: input.actorId,
      resourceKind: "dataset",
      resourceId: result.record.id,
      resourceName: result.record.name,
      snapshot: { ...result.record },
      changeSummary: "Created dataset.",
      receiptId: result.receipt.id,
      operation: "create"
    });
    return { ...result, version };
  }

  updateDataset(input: Omit<Parameters<typeof updateDataset>[0], "dataset">): { record: DatasetRecord; receipt: ToolCallReceipt; version: ResourceVersionRecord } {
    const result = updateDataset({ ...input, dataset: this.dataset });
    this.appendDataset(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForOperationsMutation({
      workspaceId: result.record.workspaceId,
      projectId: result.record.projectId,
      actorId: input.actorId,
      resourceKind: "dataset",
      resourceId: result.record.id,
      resourceName: result.record.name,
      snapshot: { ...result.record },
      changeSummary: "Updated dataset.",
      receiptId: result.receipt.id,
      operation: result.record.status === "archived" ? "archive" : "update"
    });
    return { ...result, version };
  }

  ingestDatasetRows(input: Omit<Parameters<typeof ingestDatasetRows>[0], "dataset">): ReturnType<typeof ingestDatasetRows> {
    const result = ingestDatasetRows({ ...input, dataset: this.dataset });
    if (!result.replayed) {
      this.appendReceipt(result.receipt);
      this.appendDatasetIngest(result.ingest);
      for (const row of result.rows) this.appendDatasetRow(row);
    }
    return result;
  }

  voidDatasetIngest(input: Omit<Parameters<typeof voidDatasetIngest>[0], "dataset">): { ingest: DatasetIngestRecord; receipt: ToolCallReceipt } {
    const result = voidDatasetIngest({ ...input, dataset: this.dataset });
    result.receipt = this.appendReceipt(result.receipt);
    this.appendDatasetIngest(result.ingest);
    return result;
  }

  async queryDataset(input: { workspaceId: UUID; projectId?: UUID; request: DatasetQueryRequest }): Promise<DatasetQueryResult> {
    return queryDataset(this.dataset, input);
  }

  createOperation(input: Omit<Parameters<typeof createOperation>[0], "dataset">): { record: OperationRecord; receipt: ToolCallReceipt; version: ResourceVersionRecord } {
    const result = createOperation({ ...input, dataset: this.dataset });
    this.appendOperation(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForOperationsMutation({
      workspaceId: result.record.workspaceId,
      projectId: result.record.projectId,
      actorId: input.actorId,
      resourceKind: "operation",
      resourceId: result.record.id,
      resourceName: result.record.name,
      snapshot: { ...result.record },
      changeSummary: "Created operation.",
      receiptId: result.receipt.id,
      operation: "create"
    });
    return { ...result, version };
  }

  updateOperation(input: Omit<Parameters<typeof updateOperation>[0], "dataset">): { record: OperationRecord; receipt: ToolCallReceipt; version: ResourceVersionRecord } {
    const result = updateOperation({ ...input, dataset: this.dataset });
    this.appendOperation(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForOperationsMutation({
      workspaceId: result.record.workspaceId,
      projectId: result.record.projectId,
      actorId: input.actorId,
      resourceKind: "operation",
      resourceId: result.record.id,
      resourceName: result.record.name,
      snapshot: { ...result.record },
      changeSummary: "Updated operation.",
      receiptId: result.receipt.id,
      operation: "update"
    });
    return { ...result, version };
  }

  setOperationStatus(input: Omit<Parameters<typeof setOperationStatus>[0], "dataset">): { record: OperationRecord; receipt: ToolCallReceipt; version: ResourceVersionRecord } {
    const result = setOperationStatus({ ...input, dataset: this.dataset });
    this.appendOperation(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForOperationsMutation({
      workspaceId: result.record.workspaceId,
      projectId: result.record.projectId,
      actorId: input.actorId,
      resourceKind: "operation",
      resourceId: result.record.id,
      resourceName: result.record.name,
      snapshot: { ...result.record },
      changeSummary: `Set operation status to ${result.record.status}.`,
      receiptId: result.receipt.id,
      operation: result.record.status === "archived" ? "archive" : "update"
    });
    return { ...result, version };
  }

  linkOperationDataset(input: Omit<Parameters<typeof linkOperationDataset>[0], "dataset">): { link: OperationDatasetLink; receipt: ToolCallReceipt } {
    const result = linkOperationDataset({ ...input, dataset: this.dataset });
    result.receipt = this.appendReceipt(result.receipt);
    this.appendOperationDatasetLink(result.link);
    return result;
  }

  openOperationCycle(input: Parameters<typeof openOperationCycleOnStore>[1]): ReturnType<typeof openOperationCycleOnStore> {
    return openOperationCycleOnStore(this, input);
  }

  closeOperationCycle(input: Parameters<typeof closeOperationCycleOnStore>[1]): ReturnType<typeof closeOperationCycleOnStore> {
    return closeOperationCycleOnStore(this, input);
  }

  abandonOperationCycle(input: Parameters<typeof abandonOperationCycleOnStore>[1]): ReturnType<typeof abandonOperationCycleOnStore> {
    return abandonOperationCycleOnStore(this, input);
  }

  compileOperationBrief(input: Parameters<typeof compileOperationBrief>[1]): ReturnType<typeof compileOperationBrief> {
    return compileOperationBrief(this.dataset, input);
  }

  createCoachSuppression(
    input: Parameters<typeof createCoachSuppression>[0]
  ): ReturnType<typeof createCoachSuppression> {
    const result = createCoachSuppression({ ...input, dataset: this.dataset });
    this.appendCoachSuppression(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  createScratchpadNote(
    input: Parameters<typeof createScratchpadNote>[0]
  ): ReturnType<typeof createScratchpadNote> {
    const result = createScratchpadNote({ ...input, dataset: this.dataset });
    this.appendScratchpadNote(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  protected intakeScratchpadNoteSync(request: ScratchpadIntakeRequest): ScratchpadIntakeResult {
    const candidateLabels = normalizeScratchpadLabels(request.record.labels ?? []);
    if (
      request.occurrence.workspaceId !== request.record.workspaceId ||
      (request.occurrence.projectId ?? null) !== (request.record.projectId ?? null)
    ) {
      throw new Error("Scratchpad occurrence scope must match the candidate note scope.");
    }
    if (request.occurrence.noteId !== request.record.id) {
      throw new Error("Scratchpad occurrence noteId must be the candidate note id.");
    }

    const now = new Date().toISOString();
    const projectKey = request.record.projectId ?? null;
    const canonical = this.dataset.scratchpadNotes.find(
      (note) =>
        note.workspaceId === request.record.workspaceId &&
        (note.projectId ?? null) === projectKey &&
        note.contentKey === request.contentKey &&
        note.duplicateOfId === undefined
    );

    const replayed = this.dataset.scratchpadNoteOccurrences.find(
      (occurrence) =>
        occurrence.workspaceId === request.occurrence.workspaceId &&
        occurrence.occurrenceKey === request.occurrence.occurrenceKey
    );

    if (!canonical) {
      if (replayed) {
        const replayedNote = this.dataset.scratchpadNotes.find((note) => note.id === replayed.noteId);
        if (!replayedNote || replayedNote.contentKey !== request.contentKey) {
          throw new Error("Scratchpad occurrence key already belongs to a different content key.");
        }
        return { note: replayedNote, outcome: "replayed" };
      }

      const note: ScratchpadNote = {
        ...request.record,
        contentKey: request.contentKey,
        normalizationVersion: request.normalizationVersion,
        labels: boundedScratchpadUnion(candidateLabels, SCRATCHPAD_LABEL_LIMIT),
        occurrenceCount: 1,
        firstSeenAt: now,
        lastSeenAt: now,
        reporterActorIds: [request.occurrence.actorId],
        reporterSurfaces: [request.occurrence.surface],
        duplicateOfId: undefined,
        sourceReceiptIds: boundedScratchpadUnion(
          [
            ...request.record.sourceReceiptIds,
            ...(request.occurrence.sourceReceiptId ? [request.occurrence.sourceReceiptId] : [])
          ],
          SCRATCHPAD_PROVENANCE_LIMIT
        )
      };
      const occurrence = { ...request.occurrence, noteId: note.id };
      const saved = this.appendScratchpadNote(note);
      this.appendScratchpadNoteOccurrence(occurrence);
      return { note: saved, outcome: "created" };
    }

    // Legacy rows can predate the repository-boundary metadata guards. Prove
    // and sanitize the canonical payload before replay/occurrence decisions so
    // a failed duplicate cannot consume its retry key or journal partial state.
    const canonicalMetadata = normalizeScratchpadMetadata(canonical.metadata);

    if (replayed) {
      if (replayed.noteId !== canonical.id) {
        throw new Error("Scratchpad occurrence key already belongs to a different canonical note.");
      }
      return {
        note: canonical.metadata === undefined
          ? canonical
          : { ...canonical, metadata: canonicalMetadata },
        outcome: "replayed"
      };
    }

    const previousStatus = canonical.status;
    const occurrence = { ...request.occurrence, noteId: canonical.id };
    const note: ScratchpadNote = {
      ...canonical,
      severity: maxScratchpadSeverity(canonical.severity, request.record.severity),
      status: previousStatus === "resolved" ? "open" : previousStatus,
      labels: boundedScratchpadUnion(
        [...(canonical.labels ?? []), ...candidateLabels],
        SCRATCHPAD_LABEL_LIMIT
      ),
      occurrenceCount: (canonical.occurrenceCount ?? 1) + 1,
      lastSeenAt: now,
      reporterActorIds: boundedScratchpadUnion(
        [...(canonical.reporterActorIds ?? []), request.occurrence.actorId],
        SCRATCHPAD_PROVENANCE_LIMIT
      ),
      reporterSurfaces: boundedScratchpadUnion(
        [...(canonical.reporterSurfaces ?? []), request.occurrence.surface],
        SCRATCHPAD_PROVENANCE_LIMIT
      ),
      sourceReceiptIds: boundedScratchpadUnion(
        [
          ...canonical.sourceReceiptIds,
          ...request.record.sourceReceiptIds,
          ...(request.occurrence.sourceReceiptId ? [request.occurrence.sourceReceiptId] : [])
        ],
        SCRATCHPAD_PROVENANCE_LIMIT
      ),
      metadata: previousStatus === "resolved"
        ? {
            ...(canonicalMetadata ?? {}),
            reopen: {
              at: now,
              occurrenceKey: request.occurrence.occurrenceKey,
              previousStatus
            }
          }
        : canonicalMetadata,
      updatedAt: now
    };
    const validatedNote: ScratchpadNote = note.metadata === undefined
      ? note
      : { ...note, metadata: normalizeScratchpadMetadata(note.metadata) };
    this.appendScratchpadNoteOccurrence(occurrence);
    const saved = this.appendScratchpadNote(validatedNote);
    return { note: saved, outcome: previousStatus === "resolved" ? "reopened" : "aggregated" };
  }

  intakeScratchpadNote(request: ScratchpadIntakeRequest): Promise<ScratchpadIntakeResult> {
    try {
      return Promise.resolve(this.intakeScratchpadNoteSync(request));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  createWorklogEntry(
    input: Parameters<typeof createWorklogEntry>[0]
  ): ReturnType<typeof createWorklogEntry> {
    const result = createWorklogEntry({ ...input, dataset: this.dataset });
    this.appendWorklogEntry(result.record);
    result.receipt = this.appendReceipt(settleWorklogReceipt(result.receipt));
    return result;
  }

  resolveScratchpadNote(
    input: Parameters<typeof resolveScratchpadNote>[0]
  ): ReturnType<typeof resolveScratchpadNote> {
    // appendScratchpadNote upserts by id, so flipping status is durable through the same path as a
    // create — Jsonl replays the event and the Supabase mirror enqueues the persist (see overrides).
    const result = resolveScratchpadNote({ ...input, dataset: this.dataset });
    this.appendScratchpadNote(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  advanceWorkspaceSetupStep(
    input: AdvanceWorkspaceSetupStepStoreInput
  ): ReturnType<typeof advanceWorkspaceSetupStep> {
    const result = advanceWorkspaceSetupStep({ ...input, dataset: this.dataset });
    this.appendWorkspaceSetupStep(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  recordMemory(input: MemoryStoreInput): { memory: MemoryRecord; receipt: ToolCallReceipt } {
    const memory = createMemoryRecord(input);
    // Append first so P5.R4 supersession stamps memory.supersedes, then surface the retired
    // ids in the receipt (UUIDs only — never the memory content).
    this.appendMemory(memory);
    const supersededIds = memory.supersedes ?? [];
    const receipt = this.appendReceipt(createReceipt({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      toolName: "hub_record_memory",
      riskLevel: "write",
      status: "planned",
      outputHash: sha256(memory),
      metadata: supersededIds.length > 0 ? { supersededIds } : undefined,
      input: memory
    }));
    this.autoMarkSeatPrivate({
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      resourceKind: "memory",
      resourceId: memory.id,
      projectId: input.projectId
    });
    return { memory, receipt };
  }

  requestApproval(input: ApprovalInput): ApprovalPlan {
    const plan = createApprovalPlan(input);
    // The receipt ledger owns caller idempotency. Resolve it before appending a request whose
    // differing payload produced a different requestHash, or the two records would split.
    const replay = findApprovalRequestReplay(this.dataset, plan);
    if (replay) return replay;

    const approval = this.appendApproval(plan.approval);
    plan.receipt.approvalId = approval.id;
    const receipt = this.appendReceipt(plan.receipt);
    return { approval, receipt };
  }

  bootstrapMem0Agent(input: Parameters<typeof bootstrapMem0Agent>[0]): ReturnType<typeof bootstrapMem0Agent> {
    const result = bootstrapMem0Agent({ ...input, dataset: this.dataset });
    // B4: an idempotent re-bootstrap returns the pre-existing connection (already
    // in the dataset). Pushing it again would duplicate the in-memory row; only the
    // confirmation receipt is new. An UPGRADE reuses the existing id, so replace in place.
    if (result.upgraded || result.reconfigured) {
      const index = this.dataset.memoryProviderConnections.findIndex((connection) => connection.id === result.connection.id);
      if (index >= 0) this.dataset.memoryProviderConnections[index] = result.connection;
      else this.dataset.memoryProviderConnections.push(result.connection);
    } else if (!result.alreadyBootstrapped) {
      this.dataset.memoryProviderConnections.push(result.connection);
    }
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  createMem0OffloadCandidate(input: Parameters<typeof createMem0OffloadCandidate>[0]): ReturnType<typeof createMem0OffloadCandidate> {
    const result = createMem0OffloadCandidate({ ...input, dataset: this.dataset });
    this.dataset.memoryOffloadCandidates.push(result.candidate);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  // Provider confirmation records the acknowledgement and stages a reconciliation proposal.
  // Hub memory acceptance remains a separate reconcileMemory invocation. Idempotent retries
  // recover the same staged proposal without writing another receipt or memory.
  confirmMemoryOffload(input: ConfirmMemoryOffloadStoreInput): ConfirmMemoryOffloadStoreResult {
    const existing = findMemoryOffloadCandidate(this.dataset, input);
    if (!existing) throw new Error(`Unknown memory offload candidate in scope: ${input.candidateId}`);
    if (existing.status === "offloaded") {
      return {
        candidate: existing,
        reconciliationProposal: buildMemoryReconciliationProposalFromOffload(existing),
        idempotent: true
      };
    }
    const result = confirmMemoryOffloadOnDataset(this.dataset, input);
    const receipt = this.appendReceipt(createReceipt({
      workspaceId: result.memory.workspaceId,
      projectId: result.memory.projectId,
      actorId: input.actorId ?? result.candidate.actorId,
      toolName: "hub_confirm_memory_offload",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256({
        memoryId: undefined,
        candidateId: result.candidate.id,
        supersededIds: [],
        reconciliationRequired: true,
        providerEventId: result.candidate.metadata?.providerEventId,
        externalMemoryIds: result.candidate.metadata?.externalMemoryIds
      }),
      input: {
        candidateId: result.candidate.id,
        providerEventId: result.candidate.metadata?.providerEventId
      }
    }));
    result.candidate.metadata = {
      ...(result.candidate.metadata ?? {}),
      providerConfirmationReceiptId: receipt.id
    };
    const reconciliationProposal = buildMemoryReconciliationProposalFromOffload(result.candidate);
    return {
      memory: undefined,
      candidate: result.candidate,
      receipt,
      reconciliationProposal,
      idempotent: false
    };
  }

  // P5.R7: explicit mem0 -> hub import. Plans the batch (dedup by external mem0 id, drop
  // empty/unsafe), and on apply stages each record as a "human-import" candidate then promotes
  // it to a durable memory through the same governed offload path. Idempotent: re-importing an
  // already-staged external id is reported, not re-written. Dispatches through this.*Offload*
  // methods, so JsonlHubStore (which overrides them to persist) inherits this unchanged.
  importMem0Records(input: Mem0ImportStoreInput): Mem0ImportResult {
    assertMem0ImportApplyAuthorized(this.dataset, input);
    const plan = planMem0Import(this.dataset, { workspaceId: input.workspaceId, projectId: input.projectId, records: input.records });
    if (!input.apply) {
      return {
        mode: "plan",
        planned: plan.toImport.length,
        imported: 0,
        alreadyImported: plan.alreadyImported,
        skipped: plan.skipped,
        memoryIds: [],
        candidateIds: []
      };
    }
    const reconciliationProposals: ReconcileMemoryProposal[] = [];
    const applied = applyMem0ImportPlan(plan, {
      createCandidate: (item) =>
        this.createMem0OffloadCandidate({
          dataset: this.dataset,
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          namespace: item.namespace,
          subject: item.subject,
          content: item.content,
          confidence: item.confidence,
          source: item.source,
          extraMetadata: item.extraMetadata
        }).candidate,
      confirm: (candidateId) => {
        const confirmed = this.confirmMemoryOffload({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          candidateId,
          actorId: input.actorId
        });
        if (confirmed.reconciliationProposal) reconciliationProposals.push(confirmed.reconciliationProposal);
        return {};
      }
    });
    return {
      mode: "apply",
      planned: plan.toImport.length,
      imported: reconciliationProposals.length,
      alreadyImported: plan.alreadyImported,
      skipped: plan.skipped,
      memoryIds: applied.memoryIds,
      candidateIds: applied.candidateIds,
      reconciliationProposals
    };
  }

  createSoulProfile(input: Parameters<typeof createSoulProfile>[0]): ReturnType<typeof createSoulProfile> {
    const result = createSoulProfile({ ...input, dataset: this.dataset });
    this.dataset.soulProfiles.push(result.profile);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  recordSoulEvolutionEvent(input: Parameters<typeof recordSoulEvolutionEvent>[0]): ReturnType<typeof recordSoulEvolutionEvent> {
    const result = recordSoulEvolutionEvent({ ...input, dataset: this.dataset });
    this.dataset.soulEvents.push(result.event);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  createSeatProfile(input: Parameters<typeof createSeatProfile>[0]): ReturnType<typeof createSeatProfile> {
    const result = createSeatProfile({ ...input, dataset: this.dataset });
    this.dataset.seatProfiles.push(result.profile);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  recordSeatProfileEvent(input: Parameters<typeof recordSeatProfileEvent>[0]): ReturnType<typeof recordSeatProfileEvent> {
    const result = recordSeatProfileEvent({ ...input, dataset: this.dataset });
    this.dataset.seatProfileEvents.push(result.event);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  async readSeatProfile(input: ReadSeatProfileInput): Promise<SeatProfile | undefined> {
    return this.dataset.seatProfiles.find(
      (profile) => profile.id === input.profileId && profile.workspaceId === input.workspaceId
    );
  }

  bindAgentToSeat(input: Parameters<typeof bindAgentToSeat>[0]): ReturnType<typeof bindAgentToSeat> {
    const result = bindAgentToSeat({ ...input, dataset: this.dataset });
    this.dataset.agentRegistrations.push(result.registration);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  revokeAgentRegistration(input: Parameters<typeof revokeAgentRegistration>[0]): ReturnType<typeof revokeAgentRegistration> {
    const result = revokeAgentRegistration({ ...input, dataset: this.dataset });
    const index = this.dataset.agentRegistrations.findIndex((reg) => reg.id === result.registration.id);
    if (index >= 0) this.dataset.agentRegistrations[index] = result.registration;
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  appendSeatTemplate(template: SeatTemplate): SeatTemplate {
    const index = this.dataset.seatTemplates.findIndex((item) => item.id === template.id);
    if (index >= 0) {
      this.dataset.seatTemplates[index] = template;
    } else {
      this.dataset.seatTemplates.push(template);
    }
    return template;
  }

  createSeatTemplate(input: Omit<CreateSeatTemplateInput, "dataset">): ReturnType<typeof createSeatTemplate> {
    const result = createSeatTemplate({ ...input, dataset: this.dataset });
    this.appendSeatTemplate(result.template);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  updateSeatTemplate(input: Omit<UpdateSeatTemplateInput, "dataset">): ReturnType<typeof updateSeatTemplate> {
    const result = updateSeatTemplate({ ...input, dataset: this.dataset });
    this.appendSeatTemplate(result.template);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  onboardSeatFromTemplate(input: OnboardSeatFromTemplateInput): OnboardSeatFromTemplateResult {
    return onboardSeatFromTemplateOnStore(this, input);
  }

  inviteWorkspaceMember(input: StoreInviteWorkspaceMemberInput): ReturnType<typeof inviteWorkspaceMember> {
    const result = inviteWorkspaceMember({ ...input, dataset: this.dataset });
    this.appendWorkspaceMember(result.member);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  activateWorkspaceMember(input: StoreActivateWorkspaceMemberInput): ReturnType<typeof activateWorkspaceMember> {
    const result = activateWorkspaceMember({ ...input, dataset: this.dataset });
    this.updateWorkspaceMember(result.member);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  changeWorkspaceMemberRole(input: StoreChangeWorkspaceMemberRoleInput): ReturnType<typeof changeWorkspaceMemberRole> {
    const result = changeWorkspaceMemberRole({ ...input, dataset: this.dataset });
    this.updateWorkspaceMember(result.member);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  disableWorkspaceMember(input: StoreDisableWorkspaceMemberInput): ReturnType<typeof disableWorkspaceMember> {
    const result = disableWorkspaceMember({ ...input, dataset: this.dataset });
    this.updateWorkspaceMember(result.member);
    result.receipt = this.appendReceipt(result.receipt);
    if (result.member.userId) {
      rehomeOffboardedSeatBindingsOnStore(this, {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        disabledOwnerId: result.member.userId,
        reason: input.reason,
        disableReceiptId: result.receipt.id
      });
    }
    return result;
  }

  createResourceVersion(
    input: Parameters<typeof createResourceVersion>[0],
    options?: AppendResourceVersionOptions
  ): ReturnType<typeof createResourceVersion> {
    assertResourceVersionOptions(this.getSchemaCompatibility(), options);
    const result = createResourceVersion({ ...input, dataset: this.dataset });
    this.dataset.resourceVersions.push(result.version);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  createFeatureCheckpoint(input: Parameters<typeof createFeatureCheckpoint>[0]): ReturnType<typeof createFeatureCheckpoint> {
    const result = createFeatureCheckpoint({ ...input, dataset: this.dataset });
    this.dataset.checkpoints.push(result.checkpoint);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  installExtension(input: Parameters<typeof installExtensionCore>[0]): ExtensionMutationResult<WorkspaceExtensionInstall> {
    const result = installExtensionCore({ ...input, dataset: this.dataset });
    if (result.resource) {
      const index = this.dataset.extensionInstalls.findIndex((item) => item.id === result.resource!.id);
      if (index >= 0) this.dataset.extensionInstalls[index] = result.resource;
      else this.dataset.extensionInstalls.push(result.resource);
    }
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  disableExtensionInstall(input: Parameters<typeof disableExtensionInstallCore>[0]): ExtensionMutationResult<ExtensionDisableResource> {
    const result = disableExtensionInstallCore({ ...input, dataset: this.dataset });
    if (result.resource) {
      const installIndex = this.dataset.extensionInstalls.findIndex((item) => item.id === result.resource!.install.id);
      if (installIndex >= 0) this.dataset.extensionInstalls[installIndex] = result.resource.install;
      for (const binding of result.resource.bindings) {
        const index = this.dataset.projectToolBindings.findIndex((item) => item.id === binding.id);
        if (index >= 0) this.dataset.projectToolBindings[index] = binding;
      }
      for (const tool of result.resource.tools) {
        const index = this.dataset.tools.findIndex((item) => item.id === tool.id);
        if (index >= 0) this.dataset.tools[index] = tool;
      }
    }
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  bindExtensionToolToProject(input: Parameters<typeof bindExtensionToolToProjectCore>[0]): ExtensionMutationResult<ExtensionBindingResource> {
    const result = bindExtensionToolToProjectCore({ ...input, dataset: this.dataset });
    if (result.resource) {
      if (result.resource.mcpConnection) {
        const index = this.dataset.mcpConnections.findIndex((item) => item.id === result.resource!.mcpConnection!.id);
        if (index >= 0) this.dataset.mcpConnections[index] = result.resource.mcpConnection;
        else this.dataset.mcpConnections.push(result.resource.mcpConnection);
      }
      const bindingIndex = this.dataset.projectToolBindings.findIndex((item) => item.id === result.resource!.binding.id);
      if (bindingIndex >= 0) this.dataset.projectToolBindings[bindingIndex] = result.resource.binding;
      else this.dataset.projectToolBindings.push(result.resource.binding);
      const toolIndex = this.dataset.tools.findIndex((item) => item.id === result.resource!.tool.id);
      if (toolIndex >= 0) this.dataset.tools[toolIndex] = result.resource.tool;
      else this.dataset.tools.push(result.resource.tool);
    }
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  appendTool(tool: ToolCatalogEntry): ToolCatalogEntry {
    const normalized = normalizeMcpToolRiskPin(tool);
    const index = this.dataset.tools.findIndex((item) => item.id === normalized.id);
    if (index >= 0) this.dataset.tools[index] = normalized;
    else this.dataset.tools.push(normalized);
    return normalized;
  }

  activateSessionExtension(input: Parameters<typeof activateSessionExtensionCore>[0]): ExtensionMutationResult<ExtensionActivationResource> {
    const result = activateSessionExtensionCore({ ...input, dataset: this.dataset });
    if (result.resource) this.dataset.sessionExtensionActivations.push(result.resource.activation);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  registerMcpConnection(input: Parameters<typeof registerMcpConnection>[0]): SelfServiceResult<McpConnection> {
    const result = registerMcpConnection({ ...input, dataset: this.dataset });
    if (result.resource) {
      const index = this.dataset.mcpConnections.findIndex((connection) => connection.id === result.resource!.id);
      if (index >= 0) this.dataset.mcpConnections[index] = result.resource;
      else this.dataset.mcpConnections.push(result.resource);
    }
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  enableConnector(input: Parameters<typeof enableConnector>[0]): SelfServiceResult<ConnectorEnablement> {
    const result = enableConnector({ ...input, dataset: this.dataset });
    if (result.resource) {
      this.dataset.integrations.push(result.resource.integration);
      this.dataset.tools.push(...result.resource.importedTools);
    }
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  addAgentSkill(input: Parameters<typeof addAgentSkill>[0]): SelfServiceResult<SkillCandidate> {
    const result = addAgentSkill({ ...input, dataset: this.dataset });
    if (result.resource) {
      this.appendSkillCandidate(result.resource);
      this.autoMarkSeatPrivate({
        workspaceId: result.resource.workspaceId,
        actorId: result.resource.actorId,
        resourceKind: "skill",
        resourceId: result.resource.id,
        projectId: result.resource.projectId
      });
    }
    for (const event of result.attributionEvents ?? []) {
      this.appendSkillAttributionEvent(event);
    }
    result.receipt = this.appendReceipt(result.receipt);
    if (result.forgeActionEvent) this.appendForgeActionEvent(result.forgeActionEvent);
    return result;
  }

  mergeSkills(input: Parameters<typeof mergeSkillsCore>[1]) {
    return mergeSkillsCore(this, input);
  }

  async enrollAgent(input: EnrollAgentInput): Promise<AgentEnrollmentResult> {
    return enrollAgentInDataset(this.dataset, input);
  }

  async promoteAgentEnrollmentScope(input: PromoteAgentEnrollmentScopeInput): Promise<HubActor> {
    return promoteAgentEnrollmentScopeInDataset(this.dataset, input);
  }

  appendProject(project: Project): Project {
    const index = this.dataset.projects.findIndex((item) => item.id === project.id);
    if (index >= 0) this.dataset.projects[index] = project;
    else this.dataset.projects.push(project);
    return project;
  }

  appendWorkspace(workspace: Workspace): Workspace {
    const index = this.dataset.workspaces.findIndex((item) => item.id === workspace.id);
    if (index >= 0) this.dataset.workspaces[index] = workspace;
    else this.dataset.workspaces.push(workspace);
    return workspace;
  }

  updateWorkspaceSettings(workspaceId: UUID, patch: WorkspaceSettingsPatch): Workspace {
    const index = this.dataset.workspaces.findIndex((item) => item.id === workspaceId);
    if (index < 0) {
      throw new UnknownWorkspaceError(workspaceId, this.dataset.workspaces.map((item) => item.id));
    }
    const workspace = this.dataset.workspaces[index]!;
    const settings = { ...(workspace.settings ?? {}) };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete settings[key];
      else if (value !== undefined) settings[key] = value;
    }
    const updated = { ...workspace, settings };
    this.dataset.workspaces[index] = updated;
    return updated;
  }

  setWorkspaceHostExecution(input: Omit<Parameters<typeof setWorkspaceHostExecution>[0], "dataset">): SetWorkspaceHostExecutionResult {
    const result: SetWorkspaceHostExecutionResult = setWorkspaceHostExecution({ ...input, dataset: this.dataset });
    result.receipt = this.appendReceipt(result.receipt);
    if (result.resource) {
      result.workspace = this.updateWorkspaceSettings(input.workspaceId, { allowHostExecution: input.allowHostExecution });
    }
    return result;
  }

  appendActor(actor: HubActor): HubActor {
    const index = this.dataset.actors.findIndex((item) => item.id === actor.id);
    if (index >= 0) {
      const existing = this.dataset.actors[index]!;
      for (const field of ["workspaceId", "projectId", "ownerId", "capabilities"] as const) {
        if (JSON.stringify(existing[field]) !== JSON.stringify(actor[field])) {
          throw new Error(`Agent identity authority field ${field} cannot be changed through appendActor.`);
        }
      }
      this.dataset.actors[index] = actor;
    } else this.dataset.actors.push(actor);
    return actor;
  }

  /**
   * Dataset-backed parity for the targeted identity read (JSONL, SQLite, and the mirror snapshot
   * inherit it). These backends hold the whole `agent_identities` relation, so the "targeted" read
   * IS the relation scan — which is the point: every caller takes the same code path on every
   * backend, so an authorization decision cannot mean one thing locally and another on Supabase.
   *
   * Project scoping is the caller's, not the store's (see the contract): a project-bound identity
   * is returned here and rejected by `agentIdentityInScope` at the call site, so "in another
   * project" never collapses into "does not exist".
   */
  async readAgentIdentity(input: ReadAgentIdentityInput): Promise<HubActor | undefined> {
    return findAgentIdentityInActors(this.dataset.actors, input);
  }

  upsertAgentHeartbeat(heartbeat: AgentHeartbeat): AgentHeartbeat {
    return upsertAgentHeartbeatInDataset(this.dataset, heartbeat);
  }

  listAgentHeartbeats(input: ListAgentHeartbeatsInput): AgentHeartbeat[] {
    return listAgentHeartbeatsInDataset(this.dataset, input);
  }

  async resolveAgentEnrollmentPoint(tokenHash: string): Promise<PointOpResult<EnrollmentPointValue>> {
    try {
      const value = resolveAgentEnrollmentInDataset(this.dataset, tokenHash);
      return value ? { state: "found", value } : { state: "absent" };
    } catch (error) {
      return {
        state: "unavailable",
        retryable: true,
        failure: `${POINT_OPERATION_MESSAGES.enrollmentUnavailable} ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  async resolveAgentEnrollment(tokenHash: string): Promise<ResolvedAgentEnrollment | null> {
    const result = await this.resolveAgentEnrollmentPoint(tokenHash);
    if (result.state === "found") return result.value ?? null;
    if (result.state === "absent") return null;
    throw new Error(result.failure ?? POINT_OPERATION_MESSAGES.enrollmentUnavailable);
  }

  async claimAgent(input: ClaimAgentInput): Promise<ClaimAgentResult> {
    return claimAgentInDataset(this.dataset, input);
  }

  async reissueClaimCode(input: ReissueClaimCodeInput): Promise<ReissueClaimCodeResult> {
    return reissueClaimCodeInDataset(this.dataset, input);
  }

  async listAgentEnrollments(input: { workspaceId: UUID }): Promise<AgentEnrollment[]> {
    return listAgentEnrollmentsInDataset(this.dataset, input.workspaceId);
  }

  async revokeAgentEnrollment(input: RevokeAgentEnrollmentInput): Promise<AgentEnrollment> {
    return revokeAgentEnrollmentInDataset(this.dataset, input);
  }

  async mintJoinInvitation(input: MintJoinInvitationInput) {
    return mintJoinInvitationInDataset(this.dataset, input);
  }

  async consumeJoinInvitation(input: ConsumeJoinInvitationInput) {
    return consumeJoinInvitationInDataset(this.dataset, input);
  }

  async revokeJoinInvitation(input: RevokeJoinInvitationInput): Promise<JoinInvitationSummary> {
    return revokeJoinInvitationInDataset(this.dataset, input);
  }

  async listJoinInvitations(input: ListJoinInvitationsInput): Promise<JoinInvitationSummary[]> {
    return listJoinInvitationsInDataset(this.dataset, input);
  }
}
