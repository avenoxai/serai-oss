import { promoteAgentEnrollmentScopeInDataset, type PromoteAgentEnrollmentScopeInput } from "../agent-enrollment.js";
import { hasGovernancePrivilege, resolveActorAccess } from "../access.js";
import { POINT_OPERATION_MESSAGES, type EnrollmentPointValue, type PointOpResult } from "../point-operations.js";
import { createApprovalPlan, listPendingApprovalsFromDataset, type ApprovalInput, type ApprovalPlan, type ExpireApprovalStoreInput, type ListPendingApprovalsInput, type ListPendingApprovalsResult } from "../approvals.js";
import { buildContextBundle, persistContextArtifacts } from "../context.js";
import {
  archiveDocument as archiveDocumentCore,
  buildDocumentGraph as buildDocumentGraphCore,
  getDocumentBacklinks as getDocumentBacklinksCore,
  getDocumentContent as getDocumentContentCore,
  getDocumentContext as getDocumentContextCore,
  getDocumentHistory as getDocumentHistoryCore,
  getDocumentLines as getDocumentLinesCore,
  getDocumentProvenance as getDocumentProvenanceCore,
  listDocumentInventory as listDocumentInventoryCore,
  patchDocumentLines as patchDocumentLinesCore,
  restoreDocumentRevision as restoreDocumentRevisionCore,
  searchDocuments as searchDocumentsCore,
  upsertDocument as upsertDocumentCore,
  type DocumentBacklinkInput,
  type DocumentBacklinkResult,
  type DocumentContentResult,
  type DocumentContextInput,
  type DocumentContextResult,
  type DocumentGraphInput,
  type DocumentGraphResult,
  type DocumentHistoryInput,
  type DocumentHistoryResult,
  type DocumentInventoryInput,
  type DocumentInventoryResult,
  type DocumentLinePatchInput,
  type DocumentLinePatchResult,
  type DocumentLineRangeInput,
  type DocumentLineRangeResult,
  type DocumentMutationResult,
  type DocumentProvenanceInput,
  type DocumentProvenanceResult,
  type DocumentReadInput,
  type DocumentRestoreInput,
  type DocumentSearchInput,
  type DocumentSearchResult,
  type DocumentSemanticSearchInput,
  type DocumentWriteInput
} from "../documents.js";
import { createFeatureCheckpoint, createResourceVersion } from "../versioning.js";
import type { AppendResourceVersionOptions } from "../contracts/kernel-ledgers.js";
import { assertResourceVersionOptions } from "./schema-compatibility.js";
import {
  bootstrapMem0Agent,
  confirmMemoryOffload as confirmMemoryOffloadOnDataset,
  createMem0OffloadCandidate,
  findMemoryOffloadCandidate,
  type ConfirmMemoryOffloadInput
} from "../mem0.js";
import { applyMemorySupersession, createMemoryRecord, type MemoryDraftInput } from "../memory.js";
import { createReceipt, hashReceipt, sha256 } from "../receipt.js";
import type { RecipePlanRunInput, RecipePlanRunResult } from "../recipes.js";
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
  cancelWorkflowTaskOnStore,
  claimWorkflowTaskOnStore,
  completeWorkflowTaskOnStore,
  createWorkflowTaskOnStore,
  joinFanoutOnStore,
  listWorkflowTasksFromDataset,
  readWorkflowTaskFromDataset,
  type CancelWorkflowTaskInput,
  type ClaimWorkflowTaskInput,
  type CompleteWorkflowTaskInput,
  type CreateWorkflowTaskInput,
  type CreateWorkflowTaskResult,
  type JoinFanoutInput,
  type JoinFanoutResult,
  type ListWorkflowTasksInput,
  type ReadWorkflowTaskInput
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
import { createDiagnosticsBundleOnStore, type DiagnosticsBundleInput, type DiagnosticsBundleResult } from "../diagnostics.js";
import { buildPolicyTimeline, type PolicyTimelineInput } from "../policy-timeline.js";
import type { PolicyBundleRecord, PolicyRuleRecord, SetPolicyBundleStatusInput } from "../policy-authoring.js";
import { createGoalProfile, linkResourceToGoal, updateGoalProfile, unlinkResourceFromGoal } from "../goals.js";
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
import { addAgentSkill, enableConnector, registerMcpConnection, type ConnectorEnablement, type SelfServiceResult } from "../self-service.js";
import { mergeSkills as mergeSkillsCore } from "../skills-merge.js";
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
  createResourceCrewOnStore,
  grantResourceShareOnStore,
  markResourceAudienceOnStore,
  promoteResourceOnStore,
  recordSkillContributionOnStore,
  revokeResourceShareOnStore,
  type AddResourceCrewMemberInput,
  type ApproveResourcePromotionInput,
  type CreateResourceCrewInput,
  type GrantResourceShareInput,
  type MarkResourceAudienceInput,
  type PromoteResourceInput,
  type RecordSkillContributionStoreInput,
  type RevokeResourceShareInput,
  type SkillContributionResolution
} from "../sharing.js";
import {
  emitWarRoomEventOnStore,
  type EmitWarRoomEventInput,
  type EmitWarRoomEventResult
} from "../war-room.js";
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
  peekAgentEnrollmentInDataset,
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
  ActorScopeIntentState,
  AgentSurface,
  AgentTemplate,
  AgentTemplateInstall,
  AgentTemplateVersion,
  CoachSuppression,
  ScratchpadNote,
  ScratchpadNoteOccurrence,
  WorkspaceSetupStep,
  ToolInvocationOutboxRecord,
  ContextBundle,
  ContextBundleInput,
  ContextSource,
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
  RetrievalUsageRecord,
  ForgeActionEvent,
  SkillAttributionEvent,
  SkillCandidate,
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
  Project,
  HubActor,
  FactRecord,
  AgentEnrollment,
  AgentHeartbeat
} from "../types.js";
import { InMemoryHubStore } from "./in-memory.js";
import {
  consumeJoinInvitationInDataset,
  hashJoinInvitationCode,
  listJoinInvitationsInDataset,
  mintJoinInvitationInDataset,
  revokeJoinInvitationInDataset,
  type ConsumeJoinInvitationInput,
  type JoinInvitationSummary,
  type ListJoinInvitationsInput,
  type MintJoinInvitationInput,
  type RevokeJoinInvitationInput
} from "../join-invitations.js";
import type { StoreEvent } from "./jsonl-events.js";
import { cloneDataset } from "./internal.js";
import type {
  ConfirmMemoryOffloadStoreInput,
  ConfirmMemoryOffloadStoreResult,
  DecideApprovalStoreInput,
  HubStore,
  MemoryStoreInput
} from "./contract.js";

// Enrollment use is diagnostic rather than an authorization freshness boundary. Coalesce its
// high-frequency journal writes while retaining a bounded, useful "last seen" timestamp.
const AGENT_ENROLLMENT_TOUCH_WINDOW_MS = 5 * 60 * 1000;

/** A stored value the window cannot be measured from (absent, unparseable, ahead) is due. */
function agentEnrollmentTouchDue(previousLastUsedAt: string | undefined, nowMs: number): boolean {
  const previousMs = previousLastUsedAt === undefined ? Number.NaN : Date.parse(previousLastUsedAt);
  return !Number.isFinite(previousMs) || nowMs < previousMs ||
    nowMs - previousMs >= AGENT_ENROLLMENT_TOUCH_WINDOW_MS;
}

/**
 * Backend-neutral event-sourced projection layer. Concrete backends provide one
 * re-entrant mutation boundary and one durable event journal; this class owns
 * event replay plus all composite mutation/event semantics.
 */
export abstract class EventSourcedHubStore extends InMemoryHubStore {
  private scratchpadIntakeJournalSuppressed = false;

  /** Append one canonical event to the backend journal. */
  protected abstract journal(event: StoreEvent): void;

  /** Run a re-entrant outer read-modify-write boundary. */
  protected abstract mutate<T>(operation: () => T): T;

  /**
   * Fold peer-committed state into RAM ahead of a read that will not write. The default goes
   * through the mutation boundary, which every backend already catches up in; a backend with a
   * cheaper lock-free catch-up overrides it.
   */
  protected syncForRead(): void {
    this.mutate(() => undefined);
  }

  /** Fold one durable journal event into the in-memory projection without re-journaling it. */
  protected applyJournalEvent(event: StoreEvent): void {
    switch (event.type) {
      case "receipt":
        // A backend that reads receipts from a file it does not constrain verifies each line
        // against the hash on it before handing the event here (JsonlHubStore's read path).
        super.appendReceipt(event.record);
        break;
      case "workspace":
        super.appendWorkspace(event.record);
        break;
      case "project":
        super.appendProject(event.record);
        break;
      case "actor": {
        // Durable history predates the public authority validator. Projection must
        // preserve historical full-row replacements, without exposing a write bypass.
        const index = this.dataset.actors.findIndex(actor => actor.id === event.record.id);
        if (index < 0) this.dataset.actors.push(event.record);
        else this.dataset.actors[index] = event.record;
        break;
      }
      case "agent_heartbeat":
        super.upsertAgentHeartbeat(event.record);
        break;
      case "approval":
        super.appendApproval(event.record);
        break;
      case "fact":
        super.appendFact(event.record);
        break;
      case "memory":
        super.appendMemory(event.record);
        break;
      case "memory_reconciliation": {
        if (event.result.status === "applied") {
          const applied = event.result;
          for (const retired of applied.retired) {
            const prior = this.dataset.memories.find((item) => item.id === retired.id);
            if (prior) {
              prior.invalidAt = applied.memory.createdAt;
              prior.revision = retired.revision;
            }
          }
          if (!this.dataset.memories.some((item) => item.id === applied.memory.id)) {
            this.dataset.memories.push(applied.memory);
          }
          const markingIndex = this.dataset.resourceMarkings.findIndex(
            (item) => item.resourceKind === "memory" && item.resourceId === applied.marking.resourceId
          );
          if (markingIndex >= 0) this.dataset.resourceMarkings[markingIndex] = applied.marking;
          else this.dataset.resourceMarkings.push(applied.marking);
        }
        super.appendToolInvocationOutboxRecord(event.saga);
        break;
      }
      case "memory_provider_connection": {
        const index = this.dataset.memoryProviderConnections.findIndex((connection) => connection.id === event.record.id);
        if (index >= 0) this.dataset.memoryProviderConnections[index] = event.record;
        else this.dataset.memoryProviderConnections.push(event.record);
        break;
      }
      case "memory_offload_candidate":
        this.dataset.memoryOffloadCandidates.push(event.record);
        break;
      case "memory_offload_candidate_status": {
        const candidate = this.dataset.memoryOffloadCandidates.find((item) => item.id === event.candidateId);
        if (candidate) {
          candidate.status = event.status;
          if (event.metadata) candidate.metadata = event.metadata;
        }
        break;
      }
      case "goal_profile":
        super.appendGoalProfile(event.record);
        break;
      case "goal_resource_link":
        super.appendGoalResourceLink(event.record);
        break;
      case "dataset":
        super.appendDataset(event.record);
        break;
      case "dataset_ingest":
        super.appendDatasetIngest(event.record);
        break;
      case "dataset_row":
        super.appendDatasetRow(event.record);
        break;
      case "operation":
        super.appendOperation(event.record);
        break;
      case "operation_dataset_link":
        super.appendOperationDatasetLink(event.record);
        break;
      case "operation_cycle":
        super.appendOperationCycle(event.record);
        break;
      case "session_state": {
        const index = this.dataset.sessions.findIndex((item) => item.id === event.record.id);
        if (index >= 0) this.dataset.sessions[index] = event.record;
        else this.dataset.sessions.push(event.record);
        break;
      }
      case "actor_scope_intent_state": {
        const index = this.dataset.actorScopeIntentStates.findIndex((item) =>
          item.workspaceId === event.workspaceId &&
          item.actorId === event.actorId &&
          (item.projectId ?? "") === (event.projectId ?? "")
        );
        if (event.record) {
          if (index >= 0) this.dataset.actorScopeIntentStates[index] = event.record;
          else this.dataset.actorScopeIntentStates.push(event.record);
        } else if (index >= 0) {
          this.dataset.actorScopeIntentStates.splice(index, 1);
        }
        break;
      }
      case "soul_profile":
        super.appendSoulProfile(event.record);
        break;
      case "soul_event":
        super.appendSoulEvent(event.record);
        break;
      case "seat_profile":
        this.dataset.seatProfiles.push(event.record);
        break;
      case "seat_profile_event":
        this.dataset.seatProfileEvents.push(event.record);
        break;
      case "seat_template":
        super.appendSeatTemplate(event.record);
        break;
      case "agent_harness_profile":
        super.appendHarnessProfile(event.record);
        break;
      case "agent_registration":
        this.dataset.agentRegistrations.push(event.record);
        break;
      case "agent_registration_revoked": {
        const reg = this.dataset.agentRegistrations.find((item) => item.id === event.registrationId);
        if (reg) {
          reg.status = "revoked";
          reg.revokedAt = event.revokedAt;
          reg.revokedBy = event.revokedBy;
        }
        break;
      }
      case "trigger_registration":
        super.appendTriggerRegistration(event.record);
        break;
      case "inbound_event":
        super.appendInboundEvent(event.record);
        break;
      case "workspace_member":
        super.appendWorkspaceMember(event.record);
        break;
      case "workspace_member_updated":
        super.updateWorkspaceMember(event.record);
        break;
      case "owner_api_key":
        super.appendOwnerApiKey(event.record);
        break;
      case "owner_api_key_updated":
        super.updateOwnerApiKey(event.record);
        break;
      case "key_record":
        super.appendKeyRecord(event.record);
        break;
      case "key_record_deleted":
        super.deleteKeyRecord(event.keyId);
        break;
      case "encrypted_payload":
        super.appendEncryptedPayload(event.record);
        break;
      case "encrypted_payload_replaced":
        super.replaceEncryptedPayload(event.previousId, event.record);
        break;
      case "encrypted_payload_deleted":
        super.deleteEncryptedPayload(event.payloadId);
        break;
      case "resource_version":
        super.appendResourceVersion(event.record);
        break;
      case "checkpoint":
        this.dataset.checkpoints.push(event.record);
        break;
      case "mcp_connection":
        this.dataset.mcpConnections.push(event.record);
        break;
      case "integration_connection":
        this.dataset.integrations.push(event.record);
        break;
      case "extension_catalog_entry": {
        const index = this.dataset.extensionCatalog.findIndex((item) => item.id === event.record.id);
        if (index >= 0) this.dataset.extensionCatalog[index] = event.record;
        else this.dataset.extensionCatalog.push(event.record);
        break;
      }
      case "extension_install": {
        const index = this.dataset.extensionInstalls.findIndex((item) => item.id === event.record.id);
        if (index >= 0) this.dataset.extensionInstalls[index] = event.record;
        else this.dataset.extensionInstalls.push(event.record);
        break;
      }
      case "project_tool_binding": {
        const index = this.dataset.projectToolBindings.findIndex((item) => item.id === event.record.id);
        if (index >= 0) this.dataset.projectToolBindings[index] = event.record;
        else this.dataset.projectToolBindings.push(event.record);
        break;
      }
      case "session_extension_activation":
        this.dataset.sessionExtensionActivations.push(event.record);
        break;
      case "tool":
        super.appendTool(event.record);
        break;
      case "recipe":
        super.appendRecipe(event.record);
        break;
      case "recipe_version":
        super.appendRecipeVersion(event.record);
        break;
      case "recipe_run_plan":
        super.appendRecipeRunPlan(event.record);
        break;
      case "agent_template":
        super.appendAgentTemplate(event.record);
        break;
      case "agent_template_version":
        super.appendAgentTemplateVersion(event.record);
        break;
      case "agent_template_install":
        super.appendAgentTemplateInstall(event.record);
        break;
      case "workflow_schedule":
        super.appendWorkflowSchedule(event.record);
        break;
      case "workflow_task":
        super.appendWorkflowTask(event.record);
        break;
      case "delegation_record":
        super.appendDelegationRecord(event.record);
        break;
      case "delegation_message":
        super.appendDelegationMessage(event.record);
        break;
      case "compaction_artifact":
        super.appendCompactionArtifact(event.record);
        break;
      case "acp_session":
        super.appendAcpSession(event.record);
        break;
      case "acp_capability_snapshot":
        super.appendAcpCapabilitySnapshot(event.record);
        break;
      case "tool_trust_preset":
        super.appendToolTrustPreset(event.record);
        break;
      case "skill":
        super.appendSkillCandidate(event.record);
        break;
      case "skill_usage":
        super.appendSkillUsage(event.record);
        break;
      case "skill_outcome_event":
        super.appendSkillOutcomeEvent(event.record);
        break;
      case "skill_attribution_event":
        super.appendSkillAttributionEvent(event.record);
        break;
      case "forge_action_event":
        super.appendForgeActionEvent(event.record);
        break;
      case "worklog_entry":
        super.appendWorklogEntry(event.record);
        break;
      case "metric_snapshot":
        super.appendMetricSnapshot(event.record);
        break;
      case "context_exposure_batch":
        super.appendContextExposures(event.records);
        break;
      case "context_exposure_patch":
        super.patchContextExposures(event.patch);
        break;
      case "skill_sync_state":
        super.upsertSkillSyncState(event.record);
        break;
      case "skill_tombstone":
        super.appendSkillTombstone(event.record);
        break;
      case "skill_improvement": {
        // Replay must NOT go through super.appendSkillImprovement: that write-path guard rejects a
        // second open row on the (workspace, skill, kind) natural key, and journals written before
        // the guard existed can legally hold such a pair. Folding them through the guard would turn
        // a historical duplicate into a store BOOT failure instead of a write rejection. Project
        // last-wins by id here — same shape as memory_provider_connection and session_state above —
        // so the guard stays live on new writes only.
        const index = this.dataset.skillImprovements.findIndex((item) => item.id === event.record.id);
        if (index >= 0) this.dataset.skillImprovements[index] = event.record;
        else this.dataset.skillImprovements.push(event.record);
        break;
      }
      case "health_score_snapshot":
        super.appendHealthScoreSnapshot(event.record);
        break;
      case "retrieval_usage":
        super.appendRetrievalUsage(event.record);
        break;
      case "skill_forge_observation": {
        // Replay must NOT go through super.appendSkillForgeObservation: that write path now
        // coalesces a same-session repeat into its canonical row (skill-forge/observation-ingest.ts),
        // and a journal legitimately holds several distinct committed rows that meet that predicate.
        // Folding them on load would RETROACTIVELY rewrite durable history — six committed rows
        // would boot as two, moving the corpus below SKILL_FORGE_CLUSTER_EVIDENCE_FLOOR and silently
        // changing whether a skill gets forged. It would also split the backends: Supabase hydrates
        // observations through `refresh`, not through this append seam, so the same journal would
        // read as six rows there and two here. W0.8 is an INGEST dedupe; committed evidence is
        // immutable. Project last-wins by id here — same shape as skill_improvement above — so the
        // coalescing stays live on new writes only.
        const index = this.dataset.skillForgeObservations.findIndex((item) => item.id === event.record.id);
        if (index >= 0) this.dataset.skillForgeObservations[index] = event.record;
        else this.dataset.skillForgeObservations.push(event.record);
        break;
      }
      case "skill_forge_cluster":
        super.appendSkillForgeCluster(event.record);
        break;
      case "skill_forge_feedback":
        super.appendSkillForgeFeedback(event.record);
        break;
      case "tool_enrichment_feedback":
        super.appendToolEnrichmentFeedback(event.record);
        break;
      case "context_source":
        super.appendContextSource(event.record);
        break;
      case "coach_suppression":
        super.appendCoachSuppression(event.record);
        break;
      case "scratchpad_note":
        super.appendScratchpadNote(event.record);
        break;
      case "scratchpad_note_occurrence":
        super.appendScratchpadNoteOccurrence(event.record);
        break;
      case "scratchpad_intake":
        super.appendScratchpadNote(event.note);
        super.appendScratchpadNoteOccurrence(event.occurrence);
        break;
      case "workspace_setup_step":
        super.appendWorkspaceSetupStep(event.record);
        break;
      case "tool_invocation_outbox":
        super.appendToolInvocationOutboxRecord(event.record);
        break;
      case "document":
        super.appendDocument(event.record);
        break;
      case "document_revision":
        super.appendDocumentRevision(event.record);
        break;
      case "document_chunk":
        super.appendDocumentChunk(event.record);
        break;
      case "document_index_job":
        super.appendDocumentIndexJob(event.record);
        break;
      case "handoff":
        super.appendHandoff(event.record);
        break;
      case "run":
        super.appendRun(event.record);
        break;
      case "run_event":
        super.appendRunEvent(event.record);
        break;
      case "hook_event":
        super.appendHookEvent(event.record);
        break;
      case "policy_decision_event":
        super.appendPolicyDecisionEvent(event.record);
        break;
      case "policy_bundle":
        super.appendPolicyBundle(event.record);
        break;
      case "policy_rule":
        super.upsertPolicyRule(event.record);
        break;
      case "retrieval_receipt":
        super.appendRetrievalReceipt(event.record);
        break;
      case "approval_decided": {
        const index = this.dataset.approvals.findIndex((item) => item.id === event.record.id);
        if (index >= 0) this.dataset.approvals[index] = event.record;
        else this.dataset.approvals.push(event.record);
        break;
      }
      case "approval_reserved": {
        const approval = this.dataset.approvals.find((item) => item.id === event.approvalId);
        if (approval) {
          approval.consumedAt = event.reservedAt;
          approval.consumptionReservationId = event.reservationId;
          delete approval.consumedReceiptId;
        }
        break;
      }
      case "approval_consumed":
        // A journaled consume already passed live admission. Replay restores that committed
        // one-use state rather than re-evaluating it against a later wall clock.
        super.consumeApprovalCore(event.approvalId, event.receiptId, event.consumedAt, Number.NEGATIVE_INFINITY);
        break;
      case "approval_released": {
        const approval = this.dataset.approvals.find((item) => item.id === event.approvalId);
        if (approval) {
          delete approval.consumedAt;
          delete approval.consumedReceiptId;
          delete approval.consumptionReservationId;
        }
        break;
      }
      case "handoff_loaded":
        super.markHandoffLoaded(event.handoffId, event.actorId, event.loadedAt);
        break;
      case "resource_marking":
        super.appendResourceMarking(event.record);
        break;
      case "owner_elevation_grant":
        super.appendOwnerElevationGrant(event.record);
        break;
      case "resource_share_grant":
        super.appendResourceShareGrant(event.record);
        break;
      case "resource_promotion":
        super.appendResourcePromotion(event.record);
        break;
      case "resource_contributor":
        super.appendResourceContributor(event.record);
        break;
      case "resource_crew":
        super.appendResourceCrew(event.record);
        break;
      case "resource_crew_member":
        super.appendResourceCrewMember(event.record);
        break;
      case "workflow_live_item":
        super.appendWorkflowLiveItem(event.record);
        break;
      case "war_room_event":
        super.appendWarRoomEvent(event.record);
        break;
      case "agent_enroll":
        if (!this.dataset.workspaces.some((item) => item.id === event.workspace.id)) this.dataset.workspaces.push(event.workspace);
        if (!this.dataset.projects.some((item) => item.id === event.project.id)) this.dataset.projects.push(event.project);
        if (!this.dataset.actors.some((item) => item.id === event.actor.id)) this.dataset.actors.push(event.actor);
        if (!this.dataset.agentEnrollments.some((item) => item.id === event.enrollment.id)) this.dataset.agentEnrollments.push(event.enrollment);
        break;
      case "agent_enrollment_resolved": {
        const enrollment = this.dataset.agentEnrollments.find((item) => item.id === event.enrollmentId);
        if (enrollment) enrollment.lastUsedAt = event.lastUsedAt;
        break;
      }
      case "agent_claim":
        claimAgentInDataset(this.dataset, {
          claimCodeHash: event.claimCodeHash,
          targetWorkspaceId: event.targetWorkspaceId,
          callerId: event.callerId,
          now: event.now
        });
        break;
      case "agent_revoke":
        this.applyAgentEnrollmentRevoke({
          enrollmentId: event.enrollmentId,
          callerId: event.callerId,
          tokenHash: event.tokenHash,
          now: event.now
        });
        break;
      case "agent_reissue_claim_code":
        reissueClaimCodeInDataset(this.dataset, {
          tokenHash: event.tokenHash,
          claimCodeHash: event.claimCodeHash,
          claimCodePreview: event.claimCodePreview,
          claimTtlMinutes: event.claimTtlMinutes,
          now: event.now
        });
        break;
      case "join_invitation_record": {
        const index = this.dataset.joinInvitations.findIndex((item) => item.id === event.record.id);
        if (index >= 0) this.dataset.joinInvitations[index] = event.record;
        else this.dataset.joinInvitations.push(event.record);
        if (event.pendingMember) {
          const memberIndex = this.dataset.members.findIndex((item) => item.id === event.pendingMember!.id);
          if (memberIndex >= 0) this.dataset.members[memberIndex] = event.pendingMember;
          else this.dataset.members.push(event.pendingMember);
        }
        break;
      }
    }
  }

  /** Fold an ordered durable journal stream into the projection. */
  protected replayJournalEvents(events: Iterable<StoreEvent>): void {
    for (const event of events) this.applyJournalEvent(event);
  }

  override appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt {
    // Read-modify-persist: super.appendReceipt dedups on the idempotency key (or, for a keyless
    // receipt, on identity plus content) and chains the hash against prior receipts, so it must
    // see any concurrent writer's receipts first.
    return this.mutate(() => {
      const before = this.dataset.receipts.length;
      // Sign the receipt in the form the journal stores. The journal keeps JSON text, and a value
      // that serialises differently from its in-memory shape (a Date, anything with toJSON) would
      // otherwise be hashed as one thing and stored as another: the receipt could never verify
      // after a reload, and a backend that verifies on open would refuse its own file.
      const record = super.appendReceipt(JSON.parse(JSON.stringify(receipt)) as ToolCallReceipt);
      if (this.dataset.receipts.length > before) {
        try {
          this.journal({ type: "receipt", record });
        } catch (error) {
          // Do not let an unpersisted idempotency key poison this process: the next retry must
          // attempt the durable append again. A partial/complete write is reconciled by the next
          // mutate() catch-up before it makes that decision.
          this.dataset.receipts.length = before;
          throw error;
        }
      }
      return record;
    });
  }

  override appendProject(project: Project): Project {
    const record = super.appendProject(project);
    this.journal({ type: "project", record });
    return record;
  }

  override appendWorkspace(workspace: Workspace): Workspace {
    const record = super.appendWorkspace(workspace);
    this.journal({ type: "workspace", record });
    return record;
  }

  override updateWorkspaceSettings(
    workspaceId: UUID,
    patch: Parameters<InMemoryHubStore["updateWorkspaceSettings"]>[1]
  ): Workspace {
    return this.mutate(() => {
      const record = super.updateWorkspaceSettings(workspaceId, patch);
      this.journal({ type: "workspace", record });
      return record;
    });
  }

  override setWorkspaceHostExecution(
    input: Parameters<InMemoryHubStore["setWorkspaceHostExecution"]>[0]
  ): ReturnType<InMemoryHubStore["setWorkspaceHostExecution"]> {
    // Receipt + workspace setting must share the backend's outer RMW boundary.
    return this.mutate(() => super.setWorkspaceHostExecution(input));
  }

  override appendActor(actor: HubActor): HubActor {
    return this.mutate(() => {
      const record = super.appendActor(actor);
      this.journal({ type: "actor", record });
      return record;
    });
  }

  override upsertAgentHeartbeat(heartbeat: AgentHeartbeat): AgentHeartbeat {
    const record = super.upsertAgentHeartbeat(heartbeat);
    this.journal({ type: "agent_heartbeat", record });
    return record;
  }

  override appendApproval(approval: ApprovalPlan["approval"]): ApprovalPlan["approval"] {
    // Read-modify-persist: super.appendApproval dedups by id, so catch up before deciding.
    return this.mutate(() => {
      const before = this.dataset.approvals.length;
      const record = super.appendApproval(approval);
      if (this.dataset.approvals.length > before) this.journal({ type: "approval", record });
      return record;
    });
  }

  override appendMemory(memory: MemoryRecord): MemoryRecord {
    // Deliberately NOT wrapped in mutate() at this layer. Supersession is a read-modify-write
    // decision, but each backend already serializes it its own way: SQLite's journal() re-anchors
    // on the committed image and re-runs supersession for the canonical event on the caught-up
    // projection inside its transaction (its write-image contract depends on that path), and
    // JsonlHubStore.appendMemory wraps this call in its file-lock boundary.
    const record = super.appendMemory(memory);
    this.journal({ type: "memory", record });
    return record;
  }

  override reconcileMemory(
    proposal: ReconcileMemoryProposal,
    binding: ReconcileMemoryTrustedBinding
  ): ReconcileMemoryResult {
    return this.mutate(() => {
      const before = {
        memories: structuredClone(this.dataset.memories),
        resourceMarkings: structuredClone(this.dataset.resourceMarkings),
        toolInvocationOutbox: this.dataset.toolInvocationOutbox === undefined
          ? undefined
          : structuredClone(this.dataset.toolInvocationOutbox)
      };
      try {
        const result = super.reconcileMemory(proposal, binding);
        const saga = this.dataset.toolInvocationOutbox?.find((item) => item.id === binding.sagaId);
        if (!saga) throw new Error(`Memory reconciliation saga ${binding.sagaId} was not materialized.`);
        this.journal({
          type: "memory_reconciliation",
          result: structuredClone(result),
          saga: structuredClone(saga)
        });
        return result;
      } catch (error) {
        // The composite event is the authority for filesystem stores. If it cannot append,
        // restore exactly the projection slices the reconciliation planner may have touched.
        this.dataset.memories = before.memories;
        this.dataset.resourceMarkings = before.resourceMarkings;
        this.dataset.toolInvocationOutbox = before.toolInvocationOutbox;
        throw error;
      }
    });
  }

  override appendFact(fact: FactRecord): FactRecord {
    const record = super.appendFact(fact);
    this.journal({ type: "fact", record });
    return record;
  }

  override appendContextSource(source: ContextSource): ContextSource {
    const record = super.appendContextSource(source);
    this.journal({ type: "context_source", record });
    return record;
  }

  override appendGoalProfile(goal: GoalProfile): GoalProfile {
    const saved = super.appendGoalProfile(goal);
    this.journal({ type: "goal_profile", record: saved });
    return saved;
  }

  override appendGoalResourceLink(link: GoalResourceLink): GoalResourceLink {
    const saved = super.appendGoalResourceLink(link);
    this.journal({ type: "goal_resource_link", record: saved });
    return saved;
  }

  override appendDataset(record: DatasetRecord): DatasetRecord {
    const saved = super.appendDataset(record);
    this.journal({ type: "dataset", record: saved });
    return saved;
  }

  override appendDatasetIngest(record: DatasetIngestRecord): DatasetIngestRecord {
    const saved = super.appendDatasetIngest(record);
    this.journal({ type: "dataset_ingest", record: saved });
    return saved;
  }

  override appendDatasetRow(record: DatasetRowRecord): DatasetRowRecord {
    const saved = super.appendDatasetRow(record);
    this.journal({ type: "dataset_row", record: saved });
    return saved;
  }

  override appendOperation(record: OperationRecord): OperationRecord {
    const saved = super.appendOperation(record);
    this.journal({ type: "operation", record: saved });
    return saved;
  }

  override appendOperationDatasetLink(link: OperationDatasetLink): OperationDatasetLink {
    const saved = super.appendOperationDatasetLink(link);
    this.journal({ type: "operation_dataset_link", record: saved });
    return saved;
  }

  override appendOperationCycle(cycle: OperationCycleRecord): OperationCycleRecord {
    const saved = super.appendOperationCycle(cycle);
    this.journal({ type: "operation_cycle", record: saved });
    return saved;
  }

  override appendCoachSuppression(record: CoachSuppression): CoachSuppression {
    const saved = super.appendCoachSuppression(record);
    this.journal({ type: "coach_suppression", record: saved });
    return saved;
  }

  override appendScratchpadNote(record: ScratchpadNote): ScratchpadNote {
    const saved = super.appendScratchpadNote(record);
    if (!this.scratchpadIntakeJournalSuppressed) this.journal({ type: "scratchpad_note", record: saved });
    return saved;
  }

  override appendScratchpadNoteOccurrence(record: ScratchpadNoteOccurrence): ScratchpadNoteOccurrence {
    const before = this.dataset.scratchpadNoteOccurrences.length;
    const saved = super.appendScratchpadNoteOccurrence(record);
    if (!this.scratchpadIntakeJournalSuppressed && this.dataset.scratchpadNoteOccurrences.length > before) {
      this.journal({ type: "scratchpad_note_occurrence", record: saved });
    }
    return saved;
  }

  override appendToolInvocationOutboxRecord(record: ToolInvocationOutboxRecord): ToolInvocationOutboxRecord {
    const saved = super.appendToolInvocationOutboxRecord(record);
    this.journal({ type: "tool_invocation_outbox", record: saved });
    return saved;
  }

  override appendWorkspaceSetupStep(record: WorkspaceSetupStep): WorkspaceSetupStep {
    const saved = super.appendWorkspaceSetupStep(record);
    this.journal({ type: "workspace_setup_step", record: saved });
    return saved;
  }

  override appendDocument(document: DocumentRecord): DocumentRecord {
    const record = super.appendDocument(document);
    this.journal({ type: "document", record });
    return record;
  }

  override appendDocumentRevision(revision: DocumentRevision): DocumentRevision {
    const record = super.appendDocumentRevision(revision);
    this.journal({ type: "document_revision", record });
    return record;
  }

  override appendDocumentChunk(chunk: DocumentChunk): DocumentChunk {
    const record = super.appendDocumentChunk(chunk);
    this.journal({ type: "document_chunk", record });
    return record;
  }

  override appendDocumentIndexJob(job: DocumentIndexJob): DocumentIndexJob {
    const record = super.appendDocumentIndexJob(job);
    this.journal({ type: "document_index_job", record });
    return record;
  }

  override appendHandoff(handoff: AgentHandoff): AgentHandoff {
    const record = super.appendHandoff(handoff);
    this.journal({ type: "handoff", record });
    return record;
  }

  override appendRun(run: RunRecord): RunRecord {
    // Read-modify-persist: super.appendRun upserts by id and run-event sequencing reads run
    // state, so fold in concurrent writers first.
    return this.mutate(() => {
      const before = this.dataset.runs.length;
      const record = super.appendRun(run);
      if (this.dataset.runs.length > before || record.id === run.id) this.journal({ type: "run", record });
      return record;
    });
  }

  override appendRunEvent(event: RunEventRecord): RunEventRecord {
    // mutate() catches up the run timeline (and everything else) from disk before we assign the
    // next sequence, so a stale process no longer reuses a sequence a concurrent writer took.
    // Reentrant when reached through recordRunEvent (the sequence super already computed equals
    // the recompute here, since the event is not yet in the dataset).
    return this.mutate(() => {
      const existing = this.dataset.runEvents.find((item) =>
        item.id === event.id || (event.idempotencyKey ? item.runId === event.runId && item.idempotencyKey === event.idempotencyKey : false)
      );
      const sequenced = existing ? event : { ...event, sequence: nextRunEventSequence(this.dataset, event.runId) };
      return this.appendRunEventLocked(sequenced);
    });
  }

  private appendRunEventLocked(event: RunEventRecord): RunEventRecord {
    const before = this.dataset.runEvents.length;
    const record = super.appendRunEvent(event);
    if (this.dataset.runEvents.length > before || record.id === event.id) this.journal({ type: "run_event", record });
    return record;
  }

  override recordRunEvent(input: AppendRunEventInput): RunEventRecord {
    // mutate() holds the lock and catches up the timeline; super.recordRunEvent computes the
    // sequence and reaches this.appendRun/appendRunEvent reentrantly (inline, same lock).
    return this.mutate(() => super.recordRunEvent(input));
  }

  override finishRun(input: FinishRunInput): RunLifecycleResult {
    return this.mutate(() => finishRunOnStore(this, input));
  }

  override failRun(input: FailRunInput): RunLifecycleResult {
    return this.mutate(() => failRunOnStore(this, input));
  }

  override cancelRun(input: CancelRunInput): RunLifecycleResult {
    return this.mutate(() => cancelRunOnStore(this, input));
  }

  // Sharing composites read current marking/promotion/grant state, decide, then write several
  // records. Without an enclosing lock the decision is taken against a possibly-stale in-memory
  // view and the multi-record write is not atomic. Wrap each in mutate() so catchUpFromDisk runs
  // before the snapshot-based decision and all appends land in one critical section (the inner
  // append primitives run reentrantly, inline under the same lock).
  override promoteResource(input: Parameters<InMemoryHubStore["promoteResource"]>[0]) {
    return this.mutate(() => super.promoteResource(input));
  }

  override approveResourcePromotion(input: Parameters<InMemoryHubStore["approveResourcePromotion"]>[0]) {
    return this.mutate(() => super.approveResourcePromotion(input));
  }

  override grantResourceShare(input: Parameters<InMemoryHubStore["grantResourceShare"]>[0]) {
    return this.mutate(() => super.grantResourceShare(input));
  }

  override revokeResourceShare(input: Parameters<InMemoryHubStore["revokeResourceShare"]>[0]) {
    return this.mutate(() => super.revokeResourceShare(input));
  }

  override breakGlassReadResource(input: Parameters<InMemoryHubStore["breakGlassReadResource"]>[0]) {
    return this.mutate(() => super.breakGlassReadResource(input));
  }

  // CREATE/DISPATCH composites make idempotency decisions from snapshot() before writing rows.
  // Keep the decision and the append batch in one JSONL lock so a stale process catches up before
  // minting a new random-id row for an idempotency key another process already materialized.
  override createWorkflowSchedule(input: Parameters<InMemoryHubStore["createWorkflowSchedule"]>[0]) {
    return this.mutate(() => super.createWorkflowSchedule(input));
  }

  override runWorkflowScheduleNow(input: Parameters<InMemoryHubStore["runWorkflowScheduleNow"]>[0]) {
    return this.mutate(() => super.runWorkflowScheduleNow(input));
  }

  override runDueWorkflowSchedules(input: Parameters<InMemoryHubStore["runDueWorkflowSchedules"]>[0]) {
    return this.mutate(() => super.runDueWorkflowSchedules(input));
  }

  override planRecipeRun(input: RecipePlanRunInput): RecipePlanRunResult {
    return this.mutate(() => super.planRecipeRun(input));
  }

  override createWorkflowTask(input: Parameters<InMemoryHubStore["createWorkflowTask"]>[0]) {
    return this.mutate(() => super.createWorkflowTask(input));
  }

  override recordInboundEvent(input: Parameters<InMemoryHubStore["recordInboundEvent"]>[0]) {
    return this.mutate(() => super.recordInboundEvent(input));
  }

  override recordInboundEventAndDispatch(input: Parameters<InMemoryHubStore["recordInboundEventAndDispatch"]>[0]) {
    return this.mutate(() => super.recordInboundEventAndDispatch(input));
  }

  override delegateTask(input: Parameters<InMemoryHubStore["delegateTask"]>[0]) {
    return this.mutate(() => super.delegateTask(input));
  }

  override delegateBatch(input: Parameters<InMemoryHubStore["delegateBatch"]>[0]) {
    return this.mutate(() => super.delegateBatch(input));
  }

  override askDelegationQuestion(input: Parameters<InMemoryHubStore["askDelegationQuestion"]>[0]) {
    return this.mutate(() => super.askDelegationQuestion(input));
  }

  override issueDelegationGuidance(input: Parameters<InMemoryHubStore["issueDelegationGuidance"]>[0]) {
    return this.mutate(() => super.issueDelegationGuidance(input));
  }

  // Delegation/workflow composites (finding T1-11): each inherited composite starts with
  // store.snapshot() — which in the in-memory base just returns this.dataset with NO catch-up —
  // makes a first-resolution-wins / terminal-status decision against that view, THEN writes a
  // receipt + the settling row (+ run event). The append primitives underneath re-acquire the
  // lock and catch up, but the *decision* was already taken on a stale snapshot, so two local
  // processes over the same JSONL file could both read "pending"/"waiting" and both persist a
  // conflicting answer, expiry, completion, cancellation, fanout join, or guidance ack. Wrapping
  // each in mutate() runs catchUpFromDisk() before the snapshot read, so the stale process
  // observes the peer's resolution and the existing guard ("already answered", "already
  // succeeded", "is already <status>") fires — or, for expiry, returns the peer answer as
  // alreadyResolved. The inner appends run reentrantly, inline under the same critical section.
  override answerDelegationQuestion(input: Parameters<InMemoryHubStore["answerDelegationQuestion"]>[0]) {
    return this.mutate(() => super.answerDelegationQuestion(input));
  }

  override expireDelegationQuestionWithDefault(input: Parameters<InMemoryHubStore["expireDelegationQuestionWithDefault"]>[0]) {
    return this.mutate(() => super.expireDelegationQuestionWithDefault(input));
  }

  override sweepExpiredDelegationQuestions(input: Parameters<InMemoryHubStore["sweepExpiredDelegationQuestions"]>[0]) {
    return this.mutate(() => super.sweepExpiredDelegationQuestions(input));
  }

  override acknowledgeDelegationGuidance(input: Parameters<InMemoryHubStore["acknowledgeDelegationGuidance"]>[0]) {
    return this.mutate(() => super.acknowledgeDelegationGuidance(input));
  }

  override completeWorkflowTask(input: Parameters<InMemoryHubStore["completeWorkflowTask"]>[0]) {
    return this.mutate(() => super.completeWorkflowTask(input));
  }

  override async completeWorkflowTaskPoint(input: Parameters<InMemoryHubStore["completeWorkflowTaskPoint"]>[0]) {
    return this.mutate(() => super.completeWorkflowTaskPoint(input));
  }

  override claimWorkflowTask(input: ClaimWorkflowTaskInput) {
    return this.mutate(() => claimWorkflowTaskOnStore(this, input));
  }

  override async claimWorkflowTaskPoint(input: Parameters<InMemoryHubStore["claimWorkflowTaskPoint"]>[0]) {
    return this.mutate(() => super.claimWorkflowTaskPoint(input));
  }

  override async readWorkflowTaskPoint(input: Parameters<InMemoryHubStore["readWorkflowTaskPoint"]>[0]) {
    return this.mutate(() => super.readWorkflowTaskPoint(input));
  }

  override async readDelegationMessagePoint(input: Parameters<InMemoryHubStore["readDelegationMessagePoint"]>[0]) {
    return this.mutate(() => super.readDelegationMessagePoint(input));
  }

  override async noteDelegationProgressPoint(input: Parameters<InMemoryHubStore["noteDelegationProgressPoint"]>[0]) {
    return this.mutate(() => super.noteDelegationProgressPoint(input));
  }

  override async resolveAgentEnrollmentPoint(tokenHash: string): Promise<PointOpResult<EnrollmentPointValue>> {
    try {
      // The nullable resolver owns the synchronous mutation + journal boundary.
      // Await only after that boundary, so point reads cannot leave repairs only in RAM.
      const value = await this.resolveAgentEnrollment(tokenHash);
      return value ? { state: "found", value } : { state: "absent" };
    } catch (error) {
      return {
        state: "unavailable",
        retryable: true,
        failure: `${POINT_OPERATION_MESSAGES.enrollmentUnavailable} ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  override cancelWorkflowTask(input: Parameters<InMemoryHubStore["cancelWorkflowTask"]>[0]) {
    return this.mutate(() => super.cancelWorkflowTask(input));
  }

  override widenWorkflowTaskLaneClaims(input: Parameters<InMemoryHubStore["widenWorkflowTaskLaneClaims"]>[0]) {
    return this.mutate(() => super.widenWorkflowTaskLaneClaims(input));
  }

  override joinFanout(input: Parameters<InMemoryHubStore["joinFanout"]>[0]) {
    return this.mutate(() => super.joinFanout(input));
  }

  override appendHookEvent(event: HookEventRecord): HookEventRecord {
    const record = super.appendHookEvent(event);
    this.journal({ type: "hook_event", record });
    return record;
  }

  override appendPolicyDecisionEvent(event: PolicyDecisionEvent): PolicyDecisionEvent {
    const record = super.appendPolicyDecisionEvent(event);
    this.journal({ type: "policy_decision_event", record });
    return record;
  }

  override appendPolicyBundle(bundle: PolicyBundleRecord): PolicyBundleRecord {
    const record = super.appendPolicyBundle(bundle);
    this.journal({ type: "policy_bundle", record });
    return record;
  }

  override upsertPolicyRule(rule: PolicyRuleRecord): PolicyRuleRecord {
    const record = super.upsertPolicyRule(rule);
    this.journal({ type: "policy_rule", record });
    return record;
  }

  override setPolicyBundleStatus(input: SetPolicyBundleStatusInput): PolicyBundleRecord {
    const record = super.setPolicyBundleStatus(input);
    this.journal({ type: "policy_bundle", record });
    return record;
  }

  override appendRetrievalReceipt(receipt: RetrievalReceipt): RetrievalReceipt {
    const record = super.appendRetrievalReceipt(receipt);
    this.journal({ type: "retrieval_receipt", record });
    return record;
  }

  override appendSkillUsage(record: SkillUsageRecord): SkillUsageRecord {
    const saved = super.appendSkillUsage(record);
    this.journal({ type: "skill_usage", record: saved });
    return saved;
  }

  override appendSkillOutcomeEvent(event: SkillOutcomeEvent): SkillOutcomeEvent {
    const record = super.appendSkillOutcomeEvent(event);
    this.journal({ type: "skill_outcome_event", record });
    return record;
  }

  override appendSkillAttributionEvent(event: SkillAttributionEvent): SkillAttributionEvent {
    const existed = this.snapshot().skillAttributionEvents.some((item) =>
      item.id === event.id || item.sourceHash === event.sourceHash
    );
    const record = super.appendSkillAttributionEvent(event);
    if (!existed) this.journal({ type: "skill_attribution_event", record });
    return record;
  }

  override appendForgeActionEvent(event: ForgeActionEvent): ForgeActionEvent {
    const existed = this.snapshot().forgeActionEvents.some((item) =>
      item.id === event.id || item.decisionKey === event.decisionKey
    );
    const record = super.appendForgeActionEvent(event);
    if (!existed) this.journal({ type: "forge_action_event", record });
    return record;
  }

  override appendWorklogEntry(entry: WorklogEntry): WorklogEntry {
    const record = super.appendWorklogEntry(entry);
    this.journal({ type: "worklog_entry", record });
    return record;
  }

  override appendMetricSnapshot(snapshot: import("../metric-snapshots.js").MetricSnapshot): import("../metric-snapshots.js").MetricSnapshot {
    const record = super.appendMetricSnapshot(snapshot);
    this.journal({ type: "metric_snapshot", record });
    return record;
  }

  override appendContextExposures(
    records: readonly import("../context/exposure.js").ContextExposureRecord[]
  ): import("../context/exposure.js").ContextExposureRecord[] {
    return this.mutate(() => {
      const saved = super.appendContextExposures(records);
      this.journal({ type: "context_exposure_batch", records: saved });
      return saved;
    });
  }

  override patchContextExposures(
    patch: import("../context/exposure.js").ContextExposurePatch
  ): import("../context/exposure.js").ContextExposureRecord[] {
    return this.mutate(() => {
      const saved = super.patchContextExposures(patch);
      this.journal({ type: "context_exposure_patch", patch });
      return saved;
    });
  }

  override appendRetrievalUsage(record: RetrievalUsageRecord): RetrievalUsageRecord {
    const saved = super.appendRetrievalUsage(record);
    this.journal({ type: "retrieval_usage", record: saved });
    return saved;
  }

  override appendSkillCandidate(skill: SkillCandidate): SkillCandidate {
    return this.mutate(() => {
      const record = super.appendSkillCandidate(skill);
      this.journal({ type: "skill", record });
      return record;
    });
  }

  override upsertSkillSyncState(state: SkillSyncState): SkillSyncState {
    const record = super.upsertSkillSyncState(state);
    this.journal({ type: "skill_sync_state", record });
    return record;
  }

  override appendSkillTombstone(tombstone: SkillTombstone): SkillTombstone {
    const record = super.appendSkillTombstone(tombstone);
    this.journal({ type: "skill_tombstone", record });
    return record;
  }

  override appendSkillImprovement(recommendation: SkillImprovementRecommendation): SkillImprovementRecommendation {
    const record = super.appendSkillImprovement(recommendation);
    this.journal({ type: "skill_improvement", record });
    return record;
  }

  override appendHealthScoreSnapshot(snapshot: HealthScoreSnapshot): HealthScoreSnapshot {
    const record = super.appendHealthScoreSnapshot(snapshot);
    this.journal({ type: "health_score_snapshot", record });
    return record;
  }

  override appendSkillForgeObservation(observation: SkillForgeObservation): SkillForgeObservation {
    return this.mutate(() => {
      const record = super.appendSkillForgeObservation(observation);
      this.journal({ type: "skill_forge_observation", record });
      return record;
    });
  }

  override appendSkillForgeCluster(cluster: SkillForgeCluster): SkillForgeCluster {
    const record = super.appendSkillForgeCluster(cluster);
    this.journal({ type: "skill_forge_cluster", record });
    return record;
  }

  override async compareAndSetSkillForgeCluster(cluster: SkillForgeCluster, expectedRevision: number): Promise<boolean> {
    // Compare inside the backend's write isolation: `mutate` folds in what other local writers
    // appended (JSONL file lock, SQLite write transaction) before the revision is read, so a
    // second process that still holds the old revision in memory is refused instead of winning.
    return this.mutate(() => {
      const current = this.dataset.skillForgeClusters.find((item) => item.id === cluster.id);
      if (!current || (current.revision ?? 0) !== expectedRevision) return false;
      this.appendSkillForgeCluster(cluster);
      return true;
    });
  }

  override appendSkillForgeFeedback(feedback: SkillForgeFeedback): SkillForgeFeedback {
    const record = super.appendSkillForgeFeedback(feedback);
    this.journal({ type: "skill_forge_feedback", record });
    return record;
  }

  override appendToolEnrichmentFeedback(feedback: ToolEnrichmentFeedback): ToolEnrichmentFeedback {
    const record = super.appendToolEnrichmentFeedback(feedback);
    this.journal({ type: "tool_enrichment_feedback", record });
    return record;
  }

  override appendToolTrustPreset(preset: ToolTrustPreset): ToolTrustPreset {
    const record = super.appendToolTrustPreset(preset);
    this.journal({ type: "tool_trust_preset", record });
    return record;
  }

  override appendRecipe(recipe: CapabilityRecipe): CapabilityRecipe {
    const record = super.appendRecipe(recipe);
    this.journal({ type: "recipe", record });
    return record;
  }

  override appendRecipeVersion(version: CapabilityRecipeVersion): CapabilityRecipeVersion {
    const record = super.appendRecipeVersion(version);
    this.journal({ type: "recipe_version", record });
    return record;
  }

  override appendRecipeRunPlan(plan: RecipeRunPlan): RecipeRunPlan {
    const record = super.appendRecipeRunPlan(plan);
    this.journal({ type: "recipe_run_plan", record });
    return record;
  }

  override appendAgentTemplate(template: AgentTemplate): AgentTemplate {
    const record = super.appendAgentTemplate(template);
    this.journal({ type: "agent_template", record });
    return record;
  }

  override appendAgentTemplateVersion(version: AgentTemplateVersion): AgentTemplateVersion {
    const record = super.appendAgentTemplateVersion(version);
    this.journal({ type: "agent_template_version", record });
    return record;
  }

  override appendAgentTemplateInstall(install: AgentTemplateInstall): AgentTemplateInstall {
    const record = super.appendAgentTemplateInstall(install);
    this.journal({ type: "agent_template_install", record });
    return record;
  }

  override appendWorkflowSchedule(schedule: WorkflowSchedule): WorkflowSchedule {
    const record = super.appendWorkflowSchedule(schedule);
    this.journal({ type: "workflow_schedule", record });
    return record;
  }

  override appendWorkflowTask(task: WorkflowTask): WorkflowTask {
    const record = super.appendWorkflowTask(task);
    this.journal({ type: "workflow_task", record });
    return record;
  }

  override appendDelegationRecord(record: DelegationRecord): DelegationRecord {
    const saved = super.appendDelegationRecord(record);
    this.journal({ type: "delegation_record", record: saved });
    return saved;
  }

  override appendDelegationMessage(message: DelegationMessage): DelegationMessage {
    const saved = super.appendDelegationMessage(message);
    this.journal({ type: "delegation_message", record: saved });
    return saved;
  }

  override appendTool(tool: ToolCatalogEntry): ToolCatalogEntry {
    const saved = super.appendTool(tool);
    this.journal({ type: "tool", record: saved });
    return saved;
  }

  override appendCompactionArtifact(artifact: CompactionArtifact): CompactionArtifact {
    const record = super.appendCompactionArtifact(artifact);
    this.journal({ type: "compaction_artifact", record });
    return record;
  }

  override appendAcpSession(session: AcpSession): AcpSession {
    const record = super.appendAcpSession(session);
    this.journal({ type: "acp_session", record });
    return record;
  }

  override appendAcpCapabilitySnapshot(snapshot: AcpCapabilitySnapshot): AcpCapabilitySnapshot {
    const record = super.appendAcpCapabilitySnapshot(snapshot);
    this.journal({ type: "acp_capability_snapshot", record });
    return record;
  }

  override appendTriggerRegistration(registration: TriggerRegistration): TriggerRegistration {
    const record = super.appendTriggerRegistration(registration);
    this.journal({ type: "trigger_registration", record });
    return record;
  }

  override appendInboundEvent(event: InboundEventRecord): InboundEventRecord {
    const record = super.appendInboundEvent(event);
    this.journal({ type: "inbound_event", record });
    return record;
  }

  override appendSoulProfile(profile: SoulProfile): SoulProfile {
    const record = super.appendSoulProfile(profile);
    this.journal({ type: "soul_profile", record });
    return record;
  }

  // Promise-shaped tuning composites are intentionally excluded from this synchronous
  // boundary. SqliteHubStore owns their Promise-aware transaction + rollback semantics;
  // a synchronous mutate(() => Promise) here would commit before a later rejection.
  override getContext(input: ContextBundleInput): ContextBundle {
    return this.mutate(() => super.getContext(input));
  }

  override requestApproval(input: ApprovalInput): ApprovalPlan {
    return this.mutate(() => super.requestApproval(input));
  }

  override upsertToolTrustPreset(input: Parameters<InMemoryHubStore["upsertToolTrustPreset"]>[0]): ReturnType<InMemoryHubStore["upsertToolTrustPreset"]> {
    return this.mutate(() => super.upsertToolTrustPreset(input));
  }

  override upsertDocument(input: Parameters<InMemoryHubStore["upsertDocument"]>[0]): ReturnType<InMemoryHubStore["upsertDocument"]> {
    return this.mutate(() => super.upsertDocument(input));
  }

  override moveDocument(input: Parameters<InMemoryHubStore["moveDocument"]>[0]): ReturnType<InMemoryHubStore["moveDocument"]> {
    return this.mutate(() => super.moveDocument(input));
  }

  override archiveDocument(input: Parameters<InMemoryHubStore["archiveDocument"]>[0]): ReturnType<InMemoryHubStore["archiveDocument"]> {
    return this.mutate(() => super.archiveDocument(input));
  }

  override patchDocumentLines(input: Parameters<InMemoryHubStore["patchDocumentLines"]>[0]): ReturnType<InMemoryHubStore["patchDocumentLines"]> {
    return this.mutate(() => super.patchDocumentLines(input));
  }

  override restoreDocumentRevision(input: Parameters<InMemoryHubStore["restoreDocumentRevision"]>[0]): ReturnType<InMemoryHubStore["restoreDocumentRevision"]> {
    return this.mutate(() => super.restoreDocumentRevision(input));
  }

  override createGoalProfile(input: Parameters<InMemoryHubStore["createGoalProfile"]>[0]): ReturnType<InMemoryHubStore["createGoalProfile"]> {
    return this.mutate(() => super.createGoalProfile(input));
  }

  override updateGoalProfile(input: Parameters<InMemoryHubStore["updateGoalProfile"]>[0]): ReturnType<InMemoryHubStore["updateGoalProfile"]> {
    return this.mutate(() => super.updateGoalProfile(input));
  }

  override linkResourceToGoal(input: Parameters<InMemoryHubStore["linkResourceToGoal"]>[0]): ReturnType<InMemoryHubStore["linkResourceToGoal"]> {
    return this.mutate(() => super.linkResourceToGoal(input));
  }

  override unlinkResourceFromGoal(input: Parameters<InMemoryHubStore["unlinkResourceFromGoal"]>[0]): ReturnType<InMemoryHubStore["unlinkResourceFromGoal"]> {
    return this.mutate(() => super.unlinkResourceFromGoal(input));
  }

  override createDataset(input: Parameters<InMemoryHubStore["createDataset"]>[0]): ReturnType<InMemoryHubStore["createDataset"]> {
    return this.mutate(() => super.createDataset(input));
  }

  override updateDataset(input: Parameters<InMemoryHubStore["updateDataset"]>[0]): ReturnType<InMemoryHubStore["updateDataset"]> {
    return this.mutate(() => super.updateDataset(input));
  }

  override ingestDatasetRows(input: Parameters<InMemoryHubStore["ingestDatasetRows"]>[0]): ReturnType<InMemoryHubStore["ingestDatasetRows"]> {
    return this.mutate(() => super.ingestDatasetRows(input));
  }

  override voidDatasetIngest(input: Parameters<InMemoryHubStore["voidDatasetIngest"]>[0]): ReturnType<InMemoryHubStore["voidDatasetIngest"]> {
    return this.mutate(() => super.voidDatasetIngest(input));
  }

  override createOperation(input: Parameters<InMemoryHubStore["createOperation"]>[0]): ReturnType<InMemoryHubStore["createOperation"]> {
    return this.mutate(() => super.createOperation(input));
  }

  override updateOperation(input: Parameters<InMemoryHubStore["updateOperation"]>[0]): ReturnType<InMemoryHubStore["updateOperation"]> {
    return this.mutate(() => super.updateOperation(input));
  }

  override setOperationStatus(input: Parameters<InMemoryHubStore["setOperationStatus"]>[0]): ReturnType<InMemoryHubStore["setOperationStatus"]> {
    return this.mutate(() => super.setOperationStatus(input));
  }

  override linkOperationDataset(input: Parameters<InMemoryHubStore["linkOperationDataset"]>[0]): ReturnType<InMemoryHubStore["linkOperationDataset"]> {
    return this.mutate(() => super.linkOperationDataset(input));
  }

  override createCoachSuppression(input: Parameters<InMemoryHubStore["createCoachSuppression"]>[0]): ReturnType<InMemoryHubStore["createCoachSuppression"]> {
    return this.mutate(() => super.createCoachSuppression(input));
  }

  override createScratchpadNote(input: Parameters<InMemoryHubStore["createScratchpadNote"]>[0]): ReturnType<InMemoryHubStore["createScratchpadNote"]> {
    return this.mutate(() => super.createScratchpadNote(input));
  }

  override intakeScratchpadNote(
    request: Parameters<InMemoryHubStore["intakeScratchpadNote"]>[0]
  ): ReturnType<InMemoryHubStore["intakeScratchpadNote"]> {
    try {
      return Promise.resolve(this.mutate(() => {
        const notesBefore = [...this.dataset.scratchpadNotes];
        const occurrencesBefore = [...this.dataset.scratchpadNoteOccurrences];
        this.scratchpadIntakeJournalSuppressed = true;
        try {
          const result = this.intakeScratchpadNoteSync(request);
          if (result.outcome !== "replayed") {
            const occurrence = this.dataset.scratchpadNoteOccurrences.find((candidate) =>
              candidate.workspaceId === request.occurrence.workspaceId &&
              candidate.occurrenceKey === request.occurrence.occurrenceKey
            );
            if (!occurrence) throw new Error("Scratchpad intake did not materialize its occurrence evidence.");
            this.journal({ type: "scratchpad_intake", note: result.note, occurrence });
          }
          return result;
        } catch (error) {
          this.dataset.scratchpadNotes = notesBefore;
          this.dataset.scratchpadNoteOccurrences = occurrencesBefore;
          throw error;
        } finally {
          this.scratchpadIntakeJournalSuppressed = false;
        }
      }));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  override createWorklogEntry(input: Parameters<InMemoryHubStore["createWorklogEntry"]>[0]): ReturnType<InMemoryHubStore["createWorklogEntry"]> {
    return this.mutate(() => super.createWorklogEntry(input));
  }

  override resolveScratchpadNote(input: Parameters<InMemoryHubStore["resolveScratchpadNote"]>[0]): ReturnType<InMemoryHubStore["resolveScratchpadNote"]> {
    return this.mutate(() => super.resolveScratchpadNote(input));
  }

  override advanceWorkspaceSetupStep(input: Parameters<InMemoryHubStore["advanceWorkspaceSetupStep"]>[0]): ReturnType<InMemoryHubStore["advanceWorkspaceSetupStep"]> {
    return this.mutate(() => super.advanceWorkspaceSetupStep(input));
  }

  override recordMemory(input: MemoryStoreInput): ReturnType<InMemoryHubStore["recordMemory"]> {
    return this.mutate(() => super.recordMemory(input));
  }

  override importMem0Records(input: Parameters<InMemoryHubStore["importMem0Records"]>[0]): ReturnType<InMemoryHubStore["importMem0Records"]> {
    return this.mutate(() => super.importMem0Records(input));
  }

  override createSeatTemplate(input: Parameters<InMemoryHubStore["createSeatTemplate"]>[0]): ReturnType<InMemoryHubStore["createSeatTemplate"]> {
    return this.mutate(() => super.createSeatTemplate(input));
  }

  override updateSeatTemplate(input: Parameters<InMemoryHubStore["updateSeatTemplate"]>[0]): ReturnType<InMemoryHubStore["updateSeatTemplate"]> {
    return this.mutate(() => super.updateSeatTemplate(input));
  }

  override setSessionIntentState(input: Parameters<InMemoryHubStore["setSessionIntentState"]>[0]): ReturnType<InMemoryHubStore["setSessionIntentState"]> {
    return this.mutate(() => {
      // super mints + persists the receipt via the overridden appendReceipt; we persist the
      // resulting session so state.intent survives a JSONL replay.
      const result = super.setSessionIntentState(input);
      this.journal({ type: "session_state", record: result.session });
      return result;
    });
  }

  override setActorScopeIntentState(input: Parameters<InMemoryHubStore["setActorScopeIntentState"]>[0]): ReturnType<InMemoryHubStore["setActorScopeIntentState"]> {
    return this.mutate(() => {
      const result = super.setActorScopeIntentState(input);
      this.journal({
        type: "actor_scope_intent_state",
        record: result.state,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId
      });
      return result;
    });
  }

  override appendSoulEvent(event: SoulEvolutionEvent): SoulEvolutionEvent {
    const record = super.appendSoulEvent(event);
    this.journal({ type: "soul_event", record });
    return record;
  }

  override appendSeatTemplate(template: SeatTemplate): SeatTemplate {
    const record = super.appendSeatTemplate(template);
    this.journal({ type: "seat_template", record });
    return record;
  }

  override appendHarnessProfile(profile: AgentHarnessProfile): AgentHarnessProfile {
    const record = super.appendHarnessProfile(profile);
    this.journal({ type: "agent_harness_profile", record });
    return record;
  }

  override appendWorkspaceMember(member: WorkspaceMember): WorkspaceMember {
    const record = super.appendWorkspaceMember(member);
    this.journal({ type: "workspace_member", record });
    return record;
  }

  override updateWorkspaceMember(member: WorkspaceMember): WorkspaceMember {
    const record = super.updateWorkspaceMember(member);
    this.journal({ type: "workspace_member_updated", record });
    return record;
  }

  override appendOwnerApiKey(key: OwnerApiKeyRecord): OwnerApiKeyRecord {
    const record = super.appendOwnerApiKey(key);
    this.journal({ type: "owner_api_key", record });
    return record;
  }

  override updateOwnerApiKey(key: OwnerApiKeyRecord): OwnerApiKeyRecord {
    const record = super.updateOwnerApiKey(key);
    this.journal({ type: "owner_api_key_updated", record });
    return record;
  }

  override appendKeyRecord(key: KeyRecord): KeyRecord {
    const record = super.appendKeyRecord(key);
    this.journal({ type: "key_record", record });
    return record;
  }

  override deleteKeyRecord(keyId: UUID): KeyRecord | undefined {
    const record = super.deleteKeyRecord(keyId);
    if (record) this.journal({ type: "key_record_deleted", keyId });
    return record;
  }

  override appendEncryptedPayload(payload: EncryptedPayload): EncryptedPayload {
    const record = super.appendEncryptedPayload(payload);
    this.journal({ type: "encrypted_payload", record });
    return record;
  }

  override replaceEncryptedPayload(previousId: UUID, payload: EncryptedPayload): EncryptedPayload {
    const record = super.replaceEncryptedPayload(previousId, payload);
    this.journal({ type: "encrypted_payload_replaced", previousId, record });
    return record;
  }

  override deleteEncryptedPayload(payloadId: UUID): EncryptedPayload | undefined {
    const record = super.deleteEncryptedPayload(payloadId);
    if (record) this.journal({ type: "encrypted_payload_deleted", payloadId });
    return record;
  }

  override consumeApproval(approvalId: UUID, receiptId: UUID, consumedAt = new Date().toISOString()): ApprovalPlan["approval"] | undefined {
    // Approval consumption is a state transition that must observe a concurrent writer's
    // prior consume/release before flipping the flag.
    return this.mutate(() => {
      const approval = super.consumeApproval(approvalId, receiptId, consumedAt);
      if (approval) this.journal({ type: "approval_consumed", approvalId, receiptId, consumedAt });
      return approval;
    });
  }

  override releaseApprovalConsumption(approvalId: UUID, receiptId: UUID): ApprovalPlan["approval"] | undefined {
    return this.mutate(() => {
      const approval = super.releaseApprovalConsumption(approvalId, receiptId);
      if (approval) this.journal({ type: "approval_released", approvalId, receiptId });
      return approval;
    });
  }

  async reserveApprovalConsumption(approvalId: UUID, reservationId: UUID, consumedAt = new Date().toISOString()): Promise<ApprovalPlan["approval"] | undefined> {
    return this.consumeApproval(approvalId, reservationId, consumedAt);
  }

  async releaseApprovalConsumptionReservation(approvalId: UUID, reservationId: UUID): Promise<ApprovalPlan["approval"] | undefined> {
    return this.releaseApprovalConsumption(approvalId, reservationId);
  }

  override decideApproval(input: DecideApprovalStoreInput): { approval: ApprovalPlan["approval"]; receipt: ToolCallReceipt } {
    // Composite: super.decideApproval reaches this.appendReceipt reentrantly under the one lock.
    return this.mutate(() => {
      const result = super.decideApproval(input);
      this.journal({ type: "approval_decided", record: result.approval });
      return result;
    });
  }

  override expireApproval(input: ExpireApprovalStoreInput): { approval: ApprovalPlan["approval"]; receipt: ToolCallReceipt } {
    return this.mutate(() => {
      const result = super.expireApproval(input);
      this.journal({ type: "approval_decided", record: result.approval });
      return result;
    });
  }

  override markHandoffLoaded(handoffId: UUID, actorId: UUID, loadedAt = new Date().toISOString()): AgentHandoff | undefined {
    return this.mutate(() => {
      const handoff = super.markHandoffLoaded(handoffId, actorId, loadedAt);
      if (handoff) this.journal({ type: "handoff_loaded", handoffId, actorId, loadedAt });
      return handoff;
    });
  }

  override appendResourceMarking(marking: ResourceMarking, options?: { clearMaxAudience?: boolean }): ResourceMarking {
    const record = super.appendResourceMarking(marking, options);
    this.journal({ type: "resource_marking", record });
    return record;
  }

  override appendResourceShareGrant(grant: ResourceShareGrant): ResourceShareGrant {
    const record = super.appendResourceShareGrant(grant);
    this.journal({ type: "resource_share_grant", record });
    return record;
  }

  override appendOwnerElevationGrant(grant: OwnerElevationGrant): OwnerElevationGrant {
    const record = super.appendOwnerElevationGrant(grant);
    this.journal({ type: "owner_elevation_grant", record });
    return record;
  }

  override grantOwnerElevation(input: Parameters<InMemoryHubStore["grantOwnerElevation"]>[0]) {
    return this.mutate(() => super.grantOwnerElevation(input));
  }

  override revokeOwnerElevation(input: Parameters<InMemoryHubStore["revokeOwnerElevation"]>[0]) {
    return this.mutate(() => super.revokeOwnerElevation(input));
  }

  override createProjectWithElevation(input: Parameters<InMemoryHubStore["createProjectWithElevation"]>[0]) {
    return this.mutate(() => super.createProjectWithElevation(input));
  }

  override renameProjectWithElevation(input: Parameters<InMemoryHubStore["renameProjectWithElevation"]>[0]) {
    return this.mutate(() => super.renameProjectWithElevation(input));
  }

  override appendResourcePromotion(promotion: ResourcePromotion): ResourcePromotion {
    const record = super.appendResourcePromotion(promotion);
    this.journal({ type: "resource_promotion", record });
    return record;
  }

  override appendResourceContributor(contributor: ResourceContributor): ResourceContributor {
    const record = super.appendResourceContributor(contributor);
    this.journal({ type: "resource_contributor", record });
    return record;
  }

  override appendResourceCrew(crew: ResourceCrew): ResourceCrew {
    const record = super.appendResourceCrew(crew);
    this.journal({ type: "resource_crew", record });
    return record;
  }

  override appendResourceCrewMember(member: ResourceCrewMember): ResourceCrewMember {
    const record = super.appendResourceCrewMember(member);
    this.journal({ type: "resource_crew_member", record });
    return record;
  }

  override appendWorkflowLiveItem(item: WorkflowLiveItem): WorkflowLiveItem {
    const record = super.appendWorkflowLiveItem(item);
    this.journal({ type: "workflow_live_item", record });
    return record;
  }

  override appendWarRoomEvent(event: WarRoomEvent): WarRoomEvent {
    const record = super.appendWarRoomEvent(event);
    this.journal({ type: "war_room_event", record });
    return record;
  }

  override bootstrapMem0Agent(input: Parameters<typeof bootstrapMem0Agent>[0]): ReturnType<typeof bootstrapMem0Agent> {
    return this.mutate(() => {
      const result = super.bootstrapMem0Agent(input);
      // B4: idempotent re-bootstrap returns the existing connection — re-persisting it
      // to the append-log would replay a duplicate on hydration. Skip the write.
      if (result.upgraded || result.reconfigured || !result.alreadyBootstrapped) {
        this.journal({ type: "memory_provider_connection", record: result.connection });
      }
      return result;
    });
  }

  override createMem0OffloadCandidate(input: Parameters<typeof createMem0OffloadCandidate>[0]): ReturnType<typeof createMem0OffloadCandidate> {
    return this.mutate(() => {
      const result = super.createMem0OffloadCandidate(input);
      this.journal({ type: "memory_offload_candidate", record: result.candidate });
      return result;
    });
  }

  override confirmMemoryOffload(input: ConfirmMemoryOffloadStoreInput): ConfirmMemoryOffloadStoreResult {
    return this.mutate(() => {
      const result = super.confirmMemoryOffload(input);
      if (!result.idempotent) {
        this.journal({
          type: "memory_offload_candidate_status",
          candidateId: result.candidate.id,
          status: "offloaded",
          metadata: result.candidate.metadata
        });
      }
      return result;
    });
  }

  override createSoulProfile(input: Parameters<typeof createSoulProfile>[0]): ReturnType<typeof createSoulProfile> {
    return this.mutate(() => {
      const result = super.createSoulProfile(input);
      this.journal({ type: "soul_profile", record: result.profile });
      return result;
    });
  }

  override recordSoulEvolutionEvent(input: Parameters<typeof recordSoulEvolutionEvent>[0]): ReturnType<typeof recordSoulEvolutionEvent> {
    return this.mutate(() => {
      const result = super.recordSoulEvolutionEvent(input);
      this.journal({ type: "soul_event", record: result.event });
      return result;
    });
  }

  override createSeatProfile(input: Parameters<typeof createSeatProfile>[0]): ReturnType<typeof createSeatProfile> {
    return this.mutate(() => {
      const result = super.createSeatProfile(input);
      this.journal({ type: "seat_profile", record: result.profile });
      return result;
    });
  }

  override recordSeatProfileEvent(input: Parameters<typeof recordSeatProfileEvent>[0]): ReturnType<typeof recordSeatProfileEvent> {
    return this.mutate(() => {
      const result = super.recordSeatProfileEvent(input);
      this.journal({ type: "seat_profile_event", record: result.event });
      return result;
    });
  }

  override bindAgentToSeat(input: Parameters<typeof bindAgentToSeat>[0]): ReturnType<typeof bindAgentToSeat> {
    return this.mutate(() => {
      const result = super.bindAgentToSeat(input);
      this.journal({ type: "agent_registration", record: result.registration });
      return result;
    });
  }

  override revokeAgentRegistration(input: Parameters<typeof revokeAgentRegistration>[0]): ReturnType<typeof revokeAgentRegistration> {
    return this.mutate(() => {
      const result = super.revokeAgentRegistration(input);
      this.journal({
        type: "agent_registration_revoked",
        registrationId: result.registration.id,
        // Core always stamps the revoker from the acting actor's member (resolveCrewAuthorizer);
        // the caller's value is only ever an equal confirmation, so it is not a fallback here.
        revokedBy: result.registration.revokedBy as string,
        revokedAt: result.registration.revokedAt ?? new Date().toISOString()
      });
      return result;
    });
  }

  override inviteWorkspaceMember(input: StoreInviteWorkspaceMemberInput): ReturnType<typeof inviteWorkspaceMember> {
    return this.mutate(() => super.inviteWorkspaceMember(input));
  }

  override activateWorkspaceMember(input: StoreActivateWorkspaceMemberInput): ReturnType<typeof activateWorkspaceMember> {
    return this.mutate(() => super.activateWorkspaceMember(input));
  }

  override changeWorkspaceMemberRole(input: StoreChangeWorkspaceMemberRoleInput): ReturnType<typeof changeWorkspaceMemberRole> {
    return this.mutate(() => super.changeWorkspaceMemberRole(input));
  }

  override disableWorkspaceMember(input: StoreDisableWorkspaceMemberInput): ReturnType<typeof disableWorkspaceMember> {
    return this.mutate(() => super.disableWorkspaceMember(input));
  }

  override createResourceVersion(
    input: Parameters<typeof createResourceVersion>[0],
    options?: AppendResourceVersionOptions
  ): ReturnType<typeof createResourceVersion> {
    assertResourceVersionOptions(this.getSchemaCompatibility(), options);
    return this.mutate(() => {
      const result = super.createResourceVersion(input, options);
      this.journal({ type: "resource_version", record: result.version });
      return result;
    });
  }

  override appendResourceVersion(version: ResourceVersionRecord, options?: AppendResourceVersionOptions): ResourceVersionRecord {
    const before = this.dataset.resourceVersions.length;
    const record = super.appendResourceVersion(version, options);
    if (this.dataset.resourceVersions.length > before) {
      this.journal({ type: "resource_version", record });
    }
    return record;
  }

  override createFeatureCheckpoint(input: Parameters<typeof createFeatureCheckpoint>[0]): ReturnType<typeof createFeatureCheckpoint> {
    return this.mutate(() => {
      const result = super.createFeatureCheckpoint(input);
      this.journal({ type: "checkpoint", record: result.checkpoint });
      return result;
    });
  }

  override installExtension(input: Parameters<typeof installExtensionCore>[0]): ExtensionMutationResult<WorkspaceExtensionInstall> {
    return this.mutate(() => {
      const result = super.installExtension(input);
      if (result.resource) this.journal({ type: "extension_install", record: result.resource });
      return result;
    });
  }

  override disableExtensionInstall(input: Parameters<typeof disableExtensionInstallCore>[0]): ExtensionMutationResult<ExtensionDisableResource> {
    return this.mutate(() => {
      const result = super.disableExtensionInstall(input);
      if (result.resource) {
        this.journal({ type: "extension_install", record: result.resource.install });
        for (const binding of result.resource.bindings) this.journal({ type: "project_tool_binding", record: binding });
        for (const tool of result.resource.tools) this.journal({ type: "tool", record: tool });
      }
      return result;
    });
  }

  override bindExtensionToolToProject(input: Parameters<typeof bindExtensionToolToProjectCore>[0]): ExtensionMutationResult<ExtensionBindingResource> {
    return this.mutate(() => {
      const result = super.bindExtensionToolToProject(input);
      if (result.resource) {
        if (result.resource.mcpConnection) this.journal({ type: "mcp_connection", record: result.resource.mcpConnection });
        this.journal({ type: "project_tool_binding", record: result.resource.binding });
        this.journal({ type: "tool", record: result.resource.tool });
      }
      return result;
    });
  }

  override activateSessionExtension(input: Parameters<typeof activateSessionExtensionCore>[0]): ExtensionMutationResult<ExtensionActivationResource> {
    return this.mutate(() => {
      const result = super.activateSessionExtension(input);
      if (result.resource) this.journal({ type: "session_extension_activation", record: result.resource.activation });
      return result;
    });
  }

  override registerMcpConnection(input: Parameters<typeof registerMcpConnection>[0]): SelfServiceResult<McpConnection> {
    return this.mutate(() => {
      const result = super.registerMcpConnection(input);
      if (result.resource) this.journal({ type: "mcp_connection", record: result.resource });
      return result;
    });
  }

  override enableConnector(input: Parameters<typeof enableConnector>[0]): SelfServiceResult<ConnectorEnablement> {
    return this.mutate(() => {
      const result = super.enableConnector(input);
      if (result.resource) {
        this.journal({ type: "integration_connection", record: result.resource.integration });
        for (const tool of result.resource.importedTools) this.journal({ type: "tool", record: tool });
      }
      return result;
    });
  }

  override addAgentSkill(input: Parameters<typeof addAgentSkill>[0]): SelfServiceResult<SkillCandidate> {
    return this.mutate(() => {
      const result = super.addAgentSkill(input);
      if (result.resource) this.journal({ type: "skill", record: result.resource });
      return result;
    });
  }

  override mergeSkills(input: Parameters<typeof mergeSkillsCore>[1]) {
    return this.mutate(() => super.mergeSkills(input));
  }

  override async promoteAgentEnrollmentScope(input: PromoteAgentEnrollmentScopeInput): Promise<HubActor> {
    return this.mutate(() => {
      const actor = promoteAgentEnrollmentScopeInDataset(this.dataset, input);
      // Never journal the authorization token hash in an actor event.
      this.journal({ type: "actor", record: actor });
      return actor;
    });
  }

  override async enrollAgent(input: EnrollAgentInput): Promise<AgentEnrollmentResult> {
    // The dataset core is synchronous; the async shape is contract-only. Mutation and
    // journal must share one transaction boundary: an await gap between them lets any
    // interleaved journaled write erase the un-journaled enrollment under SQLite's
    // depth-0 re-anchor (RAM reset to the committed projection).
    return this.mutate(() => {
      const result = enrollAgentInDataset(this.dataset, input);
      const workspace = this.dataset.workspaces.find((item) => item.id === result.provisionalWorkspaceId);
      const project = this.dataset.projects.find((item) => item.id === result.provisionalProjectId);
      const actor = this.dataset.actors.find((item) => item.id === result.agentId);
      if (!workspace || !project || !actor) {
        throw new Error("Agent enrollment did not materialize its workspace, project and actor.");
      }
      // Capture before journal/backend re-anchor; all rows share the enrollment boundary.
      const tools = this.dataset.tools.filter(tool => tool.workspaceId === result.provisionalWorkspaceId);
      this.journal({ type: "agent_enroll", workspace, project, actor, enrollment: result.enrollment });
      for (const tool of tools) this.journal({ type: "tool", record: tool });
      return result;
    });
  }

  override async resolveAgentEnrollment(tokenHash: string): Promise<ResolvedAgentEnrollment | null> {
    // The in-memory implementation is async in shape but mutates lastUsedAt synchronously.
    // Resolve inside the backend boundary and journal only the safe enrollment id + timestamp;
    // the durable token hash must never enter an action event.
    //
    // Most resolves fall inside the touch window and have nothing to persist. Fold peer writes
    // in first (a peer's revoke or claim must be seen), then answer from the current state
    // without opening a write boundary. The decision is advisory only: when a write is due the
    // boundary below recomputes it from the state it catches up to, so two processes that both
    // see a touch as due still coalesce to one.
    this.syncForRead();
    const peeked = peekAgentEnrollmentInDataset(this.dataset, tokenHash);
    if (!peeked.resolved) return null;
    if (!peeked.nativeToolsMissing &&
        !agentEnrollmentTouchDue(peeked.lastUsedAt, Date.parse(new Date().toISOString()))) {
      return peeked.resolved;
    }
    const result = this.mutate(() => {
      const existingToolIds = new Set(this.dataset.tools.map(tool => tool.id));
      const enrollmentBeforeResolve = this.dataset.agentEnrollments.find((item) => item.tokenHash === tokenHash);
      const previousLastUsedAt = enrollmentBeforeResolve?.lastUsedAt;
      const now = new Date().toISOString();
      const shouldTouch = agentEnrollmentTouchDue(previousLastUsedAt, Date.parse(now));
      const resolved = resolveAgentEnrollmentInDataset(
        this.dataset,
        tokenHash,
        shouldTouch ? now : previousLastUsedAt
      );
      if (!resolved) return null;
      const addedTools = this.dataset.tools.filter(tool => !existingToolIds.has(tool.id));
      for (const tool of addedTools) this.journal({ type: "tool", record: tool });
      const enrollment = this.dataset.agentEnrollments.find((item) => item.id === resolved.enrollmentId);
      if (shouldTouch && enrollment?.lastUsedAt) {
        this.journal({
          type: "agent_enrollment_resolved",
          enrollmentId: enrollment.id,
          lastUsedAt: enrollment.lastUsedAt
        });
      }
      return resolved;
    });
    return result;
  }

  override async claimAgent(input: ClaimAgentInput): Promise<ClaimAgentResult> {
    const now = input.now ?? new Date().toISOString();
    return this.mutate(() => {
      const result = claimAgentInDataset(this.dataset, { ...input, now });
      this.journal({
        type: "agent_claim",
        claimCodeHash: input.claimCodeHash,
        targetWorkspaceId: input.targetWorkspaceId,
        callerId: input.callerId,
        now
      });
      return result;
    });
  }

  override async reissueClaimCode(input: ReissueClaimCodeInput): Promise<ReissueClaimCodeResult> {
    const now = input.now ?? new Date().toISOString();
    return this.mutate(() => {
      const result = reissueClaimCodeInDataset(this.dataset, { ...input, now });
      this.journal({
        type: "agent_reissue_claim_code",
        tokenHash: input.tokenHash,
        claimCodeHash: input.claimCodeHash,
        claimCodePreview: input.claimCodePreview,
        claimTtlMinutes: input.claimTtlMinutes,
        now
      });
      return result;
    });
  }

  /**
   * The one place a revoke changes the in-memory projection, shared by the live call and by
   * journal replay so both always agree. A backend whose audit tables cannot follow the
   * holding-pen cascade overrides this (see SqliteHubStore).
   */
  protected applyAgentEnrollmentRevoke(input: RevokeAgentEnrollmentInput): AgentEnrollment {
    return revokeAgentEnrollmentInDataset(this.dataset, input);
  }

  override async revokeAgentEnrollment(input: RevokeAgentEnrollmentInput): Promise<AgentEnrollment> {
    const now = input.now ?? new Date().toISOString();
    return this.mutate(() => {
      const result = this.applyAgentEnrollmentRevoke({ ...input, now });
      this.journal({ type: "agent_revoke", enrollmentId: input.enrollmentId, callerId: input.callerId, tokenHash: input.tokenHash, now });
      return result;
    });
  }

  override async mintJoinInvitation(input: MintJoinInvitationInput) {
    return this.mutate(() => {
      const result = mintJoinInvitationInDataset(this.dataset, input);
      const record = this.dataset.joinInvitations.find((item) => item.id === result.id)!;
      const pendingMember = record.pendingMemberId
        ? this.dataset.members.find((member) => member.id === record.pendingMemberId)
        : undefined;
      this.journal({
        type: "join_invitation_record",
        record: structuredClone(record),
        pendingMember: pendingMember ? structuredClone(pendingMember) : undefined
      });
      return result;
    });
  }

  override async consumeJoinInvitation(input: ConsumeJoinInvitationInput) {
    let failure: unknown;
    const result = this.mutate(() => {
      const record = this.dataset.joinInvitations.find(
        (candidate) => candidate.codeHash === hashJoinInvitationCode(input.code)
      );
      try {
        return consumeJoinInvitationInDataset(this.dataset, input);
      } catch (error) {
        failure = error;
        return undefined;
      } finally {
        if (record) {
          const pendingMember = record.pendingMemberId
            ? this.dataset.members.find((member) => member.id === record.pendingMemberId)
            : undefined;
          this.journal({
            type: "join_invitation_record",
            record: structuredClone(record),
            pendingMember: pendingMember ? structuredClone(pendingMember) : undefined
          });
        }
      }
    });
    if (failure) throw failure;
    return result!;
  }

  override async revokeJoinInvitation(input: RevokeJoinInvitationInput): Promise<JoinInvitationSummary> {
    let failure: unknown;
    const result = this.mutate(() => {
      const record = this.dataset.joinInvitations.find((candidate) => candidate.id === input.invitationId);
      try {
        return revokeJoinInvitationInDataset(this.dataset, input);
      } catch (error) {
        failure = error;
        return undefined;
      } finally {
        if (record) this.journal({ type: "join_invitation_record", record: structuredClone(record) });
      }
    });
    if (failure) throw failure;
    return result!;
  }

  override async listJoinInvitations(input: ListJoinInvitationsInput): Promise<JoinInvitationSummary[]> {
    return listJoinInvitationsInDataset(this.dataset, input);
  }
}
