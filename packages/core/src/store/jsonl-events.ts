import type { ApprovalPlan } from "../approvals.js";
import type { MetricSnapshot } from "../metric-snapshots.js";
import type { ContextExposurePatch, ContextExposureRecord } from "../context/exposure.js";
import type { PolicyBundleRecord, PolicyRuleRecord } from "../policy-authoring.js";
import type {
  AgentEnrollment,
  AgentHeartbeat,
  AcpCapabilitySnapshot,
  AcpSession,
  ActorScopeIntentState,
  AgentHandoff,
  AgentHarnessProfile,
  AgentRegistration,
  AgentSession,
  AgentTemplate,
  AgentTemplateInstall,
  AgentTemplateVersion,
  CapabilityRecipe,
  CapabilityRecipeVersion,
  CoachSuppression,
  CompactionArtifact,
  ContextSource,
  DelegationMessage,
  DelegationRecord,
  DocumentChunk,
  DocumentIndexJob,
  DocumentRecord,
  DocumentRevision,
  EncryptedPayload,
  ExtensionCatalogEntry,
  FactRecord,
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
  HubActor,
  InboundEventRecord,
  IntegrationConnection,
  JoinInvitationRecord,
  KeyRecord,
  McpConnection,
  MemoryOffloadCandidate,
  MemoryProviderConnection,
  MemoryRecord,
  ReconcileMemoryResult,
  OwnerApiKeyRecord,
  OwnerElevationGrant,
  PolicyDecisionEvent,
  Project,
  ProjectToolBinding,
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
  RunEventRecord,
  RunRecord,
  ScratchpadNote,
  ScratchpadNoteOccurrence,
  SeatProfile,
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
  SoulEvolutionEvent,
  SoulProfile,
  ToolCallReceipt,
  ToolCatalogEntry,
  ToolEnrichmentFeedback,
  ToolInvocationOutboxRecord,
  ToolTrustPreset,
  TriggerRegistration,
  UUID,
  WorklogEntry,
  WarRoomEvent,
  WorkflowLiveItem,
  WorkflowSchedule,
  WorkflowTask,
  Workspace,
  WorkspaceExtensionInstall,
  WorkspaceMember,
  WorkspaceSetupStep
} from "../types.js";

export type StoreEvent =
  | { type: "receipt"; record: ToolCallReceipt }
  | { type: "workspace"; record: Workspace }
  | { type: "project"; record: Project }
  | { type: "actor"; record: HubActor }
  | { type: "agent_heartbeat"; record: AgentHeartbeat }
  | { type: "approval"; record: ApprovalPlan["approval"] }
  | { type: "fact"; record: FactRecord }
  | { type: "memory"; record: MemoryRecord }
  | { type: "memory_reconciliation"; result: ReconcileMemoryResult; saga: ToolInvocationOutboxRecord }
  | { type: "memory_provider_connection"; record: MemoryProviderConnection }
  | { type: "memory_offload_candidate"; record: MemoryOffloadCandidate }
  | { type: "memory_offload_candidate_status"; candidateId: UUID; status: "offloaded"; metadata?: Record<string, unknown> }
  | { type: "goal_profile"; record: GoalProfile }
  | { type: "goal_resource_link"; record: GoalResourceLink }
  | { type: "dataset"; record: DatasetRecord }
  | { type: "dataset_ingest"; record: DatasetIngestRecord }
  | { type: "dataset_row"; record: DatasetRowRecord }
  | { type: "operation"; record: OperationRecord }
  | { type: "operation_dataset_link"; record: OperationDatasetLink }
  | { type: "operation_cycle"; record: OperationCycleRecord }
  | { type: "coach_suppression"; record: CoachSuppression }
  | { type: "scratchpad_note"; record: ScratchpadNote }
  | { type: "scratchpad_note_occurrence"; record: ScratchpadNoteOccurrence }
  | { type: "scratchpad_intake"; note: ScratchpadNote; occurrence: ScratchpadNoteOccurrence }
  | { type: "workspace_setup_step"; record: WorkspaceSetupStep }
  | { type: "tool_invocation_outbox"; record: ToolInvocationOutboxRecord }
  | { type: "session_state"; record: AgentSession }
  | { type: "actor_scope_intent_state"; record?: ActorScopeIntentState; workspaceId: UUID; projectId?: UUID; actorId: UUID }
  | { type: "soul_profile"; record: SoulProfile }
  | { type: "soul_event"; record: SoulEvolutionEvent }
  | { type: "seat_profile"; record: SeatProfile }
  | { type: "seat_profile_event"; record: SeatProfileEvolutionEvent }
  | { type: "seat_template"; record: SeatTemplate }
  | { type: "agent_harness_profile"; record: AgentHarnessProfile }
  | { type: "agent_registration"; record: AgentRegistration }
  | { type: "agent_registration_revoked"; registrationId: UUID; revokedBy: UUID; revokedAt: string }
  | { type: "trigger_registration"; record: TriggerRegistration }
  | { type: "inbound_event"; record: InboundEventRecord }
  | { type: "workspace_member"; record: WorkspaceMember }
  | { type: "workspace_member_updated"; record: WorkspaceMember }
  | { type: "owner_api_key"; record: OwnerApiKeyRecord }
  | { type: "owner_api_key_updated"; record: OwnerApiKeyRecord }
  | { type: "key_record"; record: KeyRecord }
  | { type: "key_record_deleted"; keyId: UUID }
  | { type: "encrypted_payload"; record: EncryptedPayload }
  | { type: "encrypted_payload_replaced"; previousId: UUID; record: EncryptedPayload }
  | { type: "encrypted_payload_deleted"; payloadId: UUID }
  | { type: "resource_version"; record: ResourceVersionRecord }
  | { type: "checkpoint"; record: FeatureCheckpoint }
  | { type: "mcp_connection"; record: McpConnection }
  | { type: "integration_connection"; record: IntegrationConnection }
  | { type: "extension_catalog_entry"; record: ExtensionCatalogEntry }
  | { type: "extension_install"; record: WorkspaceExtensionInstall }
  | { type: "project_tool_binding"; record: ProjectToolBinding }
  | { type: "session_extension_activation"; record: SessionExtensionActivation }
  | { type: "tool"; record: ToolCatalogEntry }
  | { type: "recipe"; record: CapabilityRecipe }
  | { type: "recipe_version"; record: CapabilityRecipeVersion }
  | { type: "recipe_run_plan"; record: RecipeRunPlan }
  | { type: "agent_template"; record: AgentTemplate }
  | { type: "agent_template_version"; record: AgentTemplateVersion }
  | { type: "agent_template_install"; record: AgentTemplateInstall }
  | { type: "workflow_schedule"; record: WorkflowSchedule }
  | { type: "workflow_task"; record: WorkflowTask }
  | { type: "delegation_record"; record: DelegationRecord }
  | { type: "delegation_message"; record: DelegationMessage }
  | { type: "compaction_artifact"; record: CompactionArtifact }
  | { type: "acp_session"; record: AcpSession }
  | { type: "acp_capability_snapshot"; record: AcpCapabilitySnapshot }
  | { type: "tool_trust_preset"; record: ToolTrustPreset }
  | { type: "skill"; record: SkillCandidate }
  | { type: "skill_usage"; record: SkillUsageRecord }
  | { type: "skill_outcome_event"; record: SkillOutcomeEvent }
  | { type: "skill_attribution_event"; record: SkillAttributionEvent }
  | { type: "forge_action_event"; record: ForgeActionEvent }
  | { type: "worklog_entry"; record: WorklogEntry }
  | { type: "metric_snapshot"; record: MetricSnapshot }
  | { type: "context_exposure_batch"; records: ContextExposureRecord[] }
  | { type: "context_exposure_patch"; patch: ContextExposurePatch }
  | { type: "skill_sync_state"; record: SkillSyncState }
  | { type: "skill_tombstone"; record: SkillTombstone }
  | { type: "skill_improvement"; record: SkillImprovementRecommendation }
  | { type: "health_score_snapshot"; record: HealthScoreSnapshot }
  | { type: "retrieval_usage"; record: RetrievalUsageRecord }
  | { type: "skill_forge_observation"; record: SkillForgeObservation }
  | { type: "skill_forge_cluster"; record: SkillForgeCluster }
  | { type: "skill_forge_feedback"; record: SkillForgeFeedback }
  | { type: "tool_enrichment_feedback"; record: ToolEnrichmentFeedback }
  | { type: "context_source"; record: ContextSource }
  | { type: "document"; record: DocumentRecord }
  | { type: "document_revision"; record: DocumentRevision }
  | { type: "document_chunk"; record: DocumentChunk }
  | { type: "document_index_job"; record: DocumentIndexJob }
  | { type: "handoff"; record: AgentHandoff }
  | { type: "run"; record: RunRecord }
  | { type: "run_event"; record: RunEventRecord }
  | { type: "hook_event"; record: HookEventRecord }
  | { type: "policy_decision_event"; record: PolicyDecisionEvent }
  | { type: "policy_bundle"; record: PolicyBundleRecord }
  | { type: "policy_rule"; record: PolicyRuleRecord }
  | { type: "retrieval_receipt"; record: RetrievalReceipt }
  | { type: "approval_decided"; record: ApprovalPlan["approval"] }
  | { type: "approval_reserved"; approvalId: UUID; reservationId: UUID; reservedAt: string }
  | { type: "approval_consumed"; approvalId: UUID; receiptId: UUID; consumedAt: string }
  | {
      type: "approval_released";
      approvalId: UUID;
      receiptId: UUID;
      releasedAt?: string;
      reason?: string;
    }
  | { type: "handoff_loaded"; handoffId: UUID; actorId: UUID; loadedAt: string }
  | { type: "resource_marking"; record: ResourceMarking }
  | { type: "owner_elevation_grant"; record: OwnerElevationGrant }
  | { type: "resource_share_grant"; record: ResourceShareGrant }
  | { type: "resource_promotion"; record: ResourcePromotion }
  | { type: "resource_contributor"; record: ResourceContributor }
  | { type: "resource_crew"; record: ResourceCrew }
  | { type: "resource_crew_member"; record: ResourceCrewMember }
  | { type: "workflow_live_item"; record: WorkflowLiveItem }
  | { type: "war_room_event"; record: WarRoomEvent }
  | { type: "agent_enroll"; workspace: Workspace; project: Project; actor: HubActor; enrollment: AgentEnrollment }
  | { type: "agent_enrollment_resolved"; enrollmentId: UUID; lastUsedAt: string }
  | { type: "agent_claim"; claimCodeHash: string; targetWorkspaceId: UUID; callerId: UUID; now: string }
  | { type: "agent_revoke"; enrollmentId: UUID; callerId?: UUID; tokenHash?: string; now: string }
  | { type: "agent_reissue_claim_code"; tokenHash: string; claimCodeHash: string; claimCodePreview: string; claimTtlMinutes?: number; now: string }
  | { type: "join_invitation_record"; record: JoinInvitationRecord; pendingMember?: WorkspaceMember };
