import type { CompactionArtifactStore } from "../compaction-artifacts.js";
import type { DiagnosticsStoreLike } from "../diagnostics.js";
import type { BatchDelegationStore } from "../delegation.js";
import type { HostHookPersistenceStore } from "../host-integration.js";
import type { RecipeStore } from "../recipes.js";
import type { RunStoreLike } from "../run-events.js";
import type { AudienceMutableStore } from "../sharing.js";
import type { TriggerMutableStore } from "../triggers.js";
import type { WarRoomMutableStore } from "../war-room.js";
import type { HubStore } from "./contract.js";

export const hubStoreFacetNames = [
  "kernel",
  "knowledge",
  "governance",
  "execution",
  "capabilities",
  "workspace",
  "agentLifecycle",
  "host"
] as const;

export type HubStoreFacetName = typeof hubStoreFacetNames[number];

export interface HubStoreKernelFacet extends Pick<HubStore, "snapshot"> {}

export interface HubStoreKnowledgeFacet extends Pick<
  HubStore,
  | "appendCoachSuppression"
  | "appendContextSource"
  | "appendDocument"
  | "appendDocumentChunk"
  | "appendDocumentIndexJob"
  | "appendDocumentRevision"
  | "appendGoalProfile"
  | "appendGoalResourceLink"
  | "appendHandoff"
  | "appendMemory"
  | "appendRetrievalReceipt"
  | "appendRetrievalUsage"
  | "appendSkillCandidate"
  | "appendSkillForgeCluster"
  | "appendSkillForgeFeedback"
  | "appendSkillForgeObservation"
  | "appendSkillUsage"
  | "appendSoulEvent"
  | "appendSoulProfile"
  | "archiveDocument"
  | "buildDocumentGraph"
  | "createCoachSuppression"
  | "getContext"
  | "getContextAsync"
  | "getDocumentBacklinks"
  | "getDocumentContent"
  | "getDocumentContext"
  | "getDocumentContextSemantic"
  | "getDocumentHistory"
  | "getDocumentLines"
  | "getDocumentProvenance"
  | "listDocuments"
  | "markHandoffLoaded"
  | "patchDocumentLines"
  | "restoreDocumentRevision"
  | "searchDocuments"
  | "searchDocumentsSemantic"
  | "setSessionIntentState"
  | "upsertDocument"
> {}

export interface HubStoreGovernanceFacet extends
  DiagnosticsStoreLike,
  AudienceMutableStore,
  Pick<
    HubStore,
    | "appendApproval"
    | "appendHookEvent"
    | "appendOwnerElevationGrant"
    | "appendPolicyDecisionEvent"
    | "appendPolicyBundle"
    | "appendReceipt"
    | "appendResourceContributor"
    | "appendResourceCrew"
    | "appendResourceCrewMember"
    | "appendResourceMarking"
    | "appendResourcePromotion"
    | "appendResourceShareGrant"
    | "appendResourceVersion"
    | "appendToolEnrichmentFeedback"
    | "appendToolTrustPreset"
    | "consumeApproval"
    | "createDiagnosticsBundle"
    | "decideApproval"
    | "expireApproval"
    | "getPolicyTimeline"
    | "listPendingApprovals"
    | "releaseApprovalConsumption"
    | "releaseApprovalConsumptionReservation"
    | "requestApproval"
    | "reserveApprovalConsumption"
    | "upsertToolTrustPreset"
    | "upsertPolicyRule"
    | "setPolicyBundleStatus"
  > {}

// This composite retains its whole-hub read model through BatchDelegationStore.
// The run mechanism itself only requests runs/runEvents through RunsSnapshot.
export interface HubStoreExecutionFacet extends
  Omit<RunStoreLike, "snapshot">,
  BatchDelegationStore,
  TriggerMutableStore,
  WarRoomMutableStore,
  Pick<CompactionArtifactStore, "appendCompactionArtifact">,
  Pick<
    HubStore,
    | "acknowledgeDelegationGuidance"
    | "answerDelegationQuestion"
    | "appendDelegationMessage"
    | "appendDelegationRecord"
    | "appendInboundEvent"
    | "appendRecipeRunPlan"
    | "appendTriggerRegistration"
    | "appendWorkflowLiveItem"
    | "appendWorkflowSchedule"
    | "appendWorkflowTask"
    | "askDelegationQuestion"
    | "cancelRun"
    | "cancelWorkflowTask"
    | "claimWorkflowTask"
    | "completeWorkflowTask"
    | "createCompactionArtifact"
    | "createWorkflowSchedule"
    | "createWorkflowTask"
    | "delegateBatch"
    | "delegateTask"
    | "expireDelegationQuestionWithDefault"
    | "failRun"
    | "finishRun"
    | "getRunTimeline"
    | "issueDelegationGuidance"
    | "joinFanout"
    | "listDelegationMessages"
    | "listRunEvents"
    | "listRuns"
    | "listOrphanWorkflowTaskCandidates"
    | "listWorkflowSchedules"
    | "listWorkflowTasks"
    | "loadSources"
    | "noteDelegationProgress"
    | "pauseWorkflowSchedule"
    | "readDelegatedTask"
    | "readDelegationMessage"
    | "readWorkflowTask"
    | "recordInboundEvent"
    | "recordInboundEventAndDispatch"
    | "recordRunEvent"
    | "registerTrigger"
    | "runDueWorkflowSchedules"
    | "runWorkflowScheduleNow"
    | "startRun"
    | "widenWorkflowTaskLaneClaims"
  > {}

export interface HubStoreCapabilitiesFacet extends
  RecipeStore,
  Pick<
    HubStore,
    | "activateSessionExtension"
    | "appendAcpCapabilitySnapshot"
    | "appendAcpSession"
    | "appendRecipe"
    | "appendRecipeVersion"
    | "bindExtensionToolToProject"
    | "createAcpDescriptor"
    | "createAcpSession"
    | "disableExtensionInstall"
    | "importRecipe"
    | "installExtension"
    | "invokeAcpTool"
    | "planRecipeRun"
    | "validateRecipe"
  > {}

export interface HubStoreWorkspaceFacet extends Pick<
  HubStore,
  | "appendOwnerApiKey"
  | "appendProject"
  | "appendWorkspaceMember"
  | "updateOwnerApiKey"
  | "updateWorkspaceMember"
> {}

export interface HubStoreAgentLifecycleFacet extends Pick<
  HubStore,
  | "claimAgent"
  | "enrollAgent"
  | "listAgentEnrollments"
  | "listAgentHeartbeats"
  | "reissueClaimCode"
  | "resolveAgentEnrollment"
  | "revokeAgentEnrollment"
  | "upsertAgentHeartbeat"
> {}

export interface HubStoreHostFacet extends HostHookPersistenceStore {}

export interface HubStoreFacetMap {
  kernel: HubStoreKernelFacet;
  knowledge: HubStoreKnowledgeFacet;
  governance: HubStoreGovernanceFacet;
  execution: HubStoreExecutionFacet;
  capabilities: HubStoreCapabilitiesFacet;
  workspace: HubStoreWorkspaceFacet;
  agentLifecycle: HubStoreAgentLifecycleFacet;
  host: HubStoreHostFacet;
}

// Current compatibility surface: callers can continue accepting HubStore while
// new domain code gradually accepts the narrow facet it actually needs.
export interface HubStoreComposedFacets extends
  HubStore,
  HubStoreKernelFacet,
  HubStoreKnowledgeFacet,
  HubStoreGovernanceFacet,
  HubStoreExecutionFacet,
  HubStoreCapabilitiesFacet,
  HubStoreWorkspaceFacet,
  HubStoreAgentLifecycleFacet,
  HubStoreHostFacet {}

export type HubStoreFacet<Name extends HubStoreFacetName> = HubStoreFacetMap[Name];
