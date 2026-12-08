import type {
  AcpMcpServerTransport,
  AcpProviderCapabilityKind,
  AcpSessionStatus,
  AgentCapability,
  AgentConnectionMode,
  AgentCreatedSkillLifecycle,
  AgentRegistrationStatus,
  AgentRuntimeFamily,
  AgentSurface,
  ScratchpadNoteKind,
  ScratchpadNoteSeverity,
  ScratchpadNoteStatus,
  SetupStepKey,
  SetupStepStatus,
  ApprovalStatus,
  AgentTemplateStatus,
  AgentTemplateVersionStatus,
  AgentTemplateInstallStatus,
  CapabilityRecipeStatus,
  CapabilityRecipeVersionStatus,
  CoachSignalClass,
  CoachSuggestionAction,
  CoachSuggestionTier,
  CoachSuppressionStatus,
  CompactionArtifactKind,
  ContextSourceType,
  ContextStackLayerKind,
  DelegationMessageKind,
  DelegationMessageResolution,
  DelegationMessageStatus,
  ConnectorVerificationStatus,
  DelegationRecordStatus,
  ExtensionInstallStatus,
  ExtensionReadinessStatus,
  ExtensionSourceType,
  GoalActivationSource,
  GoalResourceLinkSource,
  GoalResourceLinkStatus,
  GoalStatus,
  IntegrationProvider,
  LoadableSourceKind,
  MemberStatus,
  PermissionLevel,
  RecipeParamType,
  OwnerElevationStatus,
  OwnerElevationTier,
  RecipeReadinessStatus,
  RecipeRunPlanStatus,
  RecipeStepType,
  ResourceAudience,
  ResourceScope,
  SharingMode,
  RiskLevel,
  SeatProfileEventType,
  SeatProfileInjectionMode,
  SeatProfileStatus,
  SeatProfileVisibility,
  SeatRole,
  SeatTemplateSource,
  SeatTemplateStatus,
  SkillForgeAction,
  SkillForgeDedupBand,
  SkillForgeFeedbackVerdict,
  SkillForgeObservationEventName,
  SkillForgeRecommendedAction,
  SkillOrigin,
  SkillSignalKind,
  SkillStatus,
  SkillSupportFileKind,
  SoulEventType,
  SoulInjectionLifecycle,
  SoulInjectionMode,
  SoulStatus,
  SoulVisibility,
  ToolActivationStatus,
  ToolExecutorBackend,
  ToolInspectionSeverity,
  ToolInspectionSignal,
  UUID,
  WorkflowScheduleStatus,
  WorkflowScheduleTargetKind,
  WorkflowTaskKind,
  WorkflowTaskStatus
} from "../enums.js";
import type { AgentHarnessProfile, RunRecord } from "../runtime-state.js";
import type { RetrievalSourceKind, SkillExport } from "../context.js";

export type EncryptionKeyScope = "workspace" | "project" | "context-source" | "credential";
export type EncryptionProvider = "supabase-vault" | "external-kms" | "local-dev" | "env-master-kek";
export type EncryptionStatus = "active" | "rotating" | "revoked" | "disabled";
export type SensitivityLevel = "public" | "internal" | "sensitive" | "secret";
export type MemoryProviderKind = "native" | "mem0";
export type MemoryProviderStatus = "missing" | "agent-key-ready" | "owner-claim-pending" | "owner-claimed" | "error";
export type MemoryOffloadStatus = "candidate" | "offloaded" | "skipped" | "failed";
export type MemoryOffloadSource = "agent-scan" | "human-import" | "document" | "integration" | "compaction";
/**
 * "none" unless the workspace has switched on the Jev typed scorer (ADR jev-typed-scorer.v1), in which
 * case the served contract says "opt-in-shadow-numeric-scorer": hosted model inference that returns
 * numbers only, recorded in shadow, never deciding. No generative language model runs either way.
 */
export type HubLlmExecutionMode = "none" | "opt-in-shadow-numeric-scorer";
export type HubPrimaryDriver = "connected-agent";
export type DelegatedIntelligenceProvider = "mem0" | "typesafe-jev";
export type DelegatedIntelligencePurpose = "memory-quality" | "shadow-numeric-scoring";
export type VersionedResourceKind =
  | "memory"
  | "memory-provider"
  | "fact"
  | "skill"
  | "context-source"
  | "mcp-connection"
  | "integration"
  | "extension-catalog-entry"
  | "extension-install"
  | "project-tool-binding"
  | "session-extension-activation"
  | "tool"
  | "workflow-state"
  | "workflow-schedule"
  | "workflow-task"
  | "delegation-record"
  | "compaction-artifact"
  | "acp-session"
  | "acp-capability-snapshot"
  | "harness-profile"
  | "agent-identity"
  | "soul-profile"
  | "seat-profile"
  | "seat-template"
  | "agent-registration"
  | "goal-profile"
  | "goal-resource-link"
  | "policy-bundle"
  | "recipe"
  | "agent_template"
  | "workspace-tuning-override"
  | "workspace-setup-step"
  | "dataset"
  | "operation"
  | "document";
export interface AgentFirstContract {
  primaryDriver: HubPrimaryDriver;
  /**
   * Serai hosts no model runtime and performs no generative reasoning, in every state. Hosted
   * inference a workspace admitted is declared by `hubLlmExecutionMode`, `delegatedIntelligence`
   * and `policy.hubExecutesLlmCalls`, never inferred from this field.
   */
  hubRunsLlm: false;
  hubLlmExecutionMode: HubLlmExecutionMode;
  delegatedIntelligence: Array<{
    provider: DelegatedIntelligenceProvider;
    purpose: DelegatedIntelligencePurpose;
    boundary: string;
  }>;
  agentResponsibilities: string[];
  hubResponsibilities: string[];
  managedResourceKinds: VersionedResourceKind[];
  requiredAgentRoutes: string[];
  prohibitedHubBehaviors: string[];
  policy: {
    agentMustIdentify: true;
    agentDrivesPlanning: true;
    hubAutonomyForbidden: true;
    /** True only while the workspace has opted into the Jev typed scorer (hosted inference calls). */
    hubExecutesLlmCalls: boolean;
    /** False only while the workspace has opted into the Jev typed scorer. */
    mem0OnlyDelegatedIntelligence: boolean;
    toolsRequireHubRoute: true;
    receiptsRequired: true;
    credentialsStayInHub: true;
  };
  notes: string[];
}
export type ResourceVersionOperation = "create" | "update" | "deprecate" | "archive" | "restore" | "delete";
export type ResourceVersionStatus = "active" | "superseded" | "checkpointed" | "rolled-back";
export type CheckpointStatus = "open" | "sealed" | "rolled-back";
export interface WorkspaceSettings {
  allowHostExecution?: boolean;
  [key: string]: unknown;
}
export type WorkspaceSettingsPatch = Record<string, unknown | null>;
export interface Workspace {
  id: UUID;
  ownerId: UUID;
  slug: string;
  name: string;
  defaultSharingMode?: SharingMode;
  settings?: WorkspaceSettings;
  createdAt: string;
}
export interface WorkspaceMember {
  id: UUID;
  workspaceId: UUID;
  userId?: UUID;
  inviteEmail?: string;
  role: SeatRole;
  status: MemberStatus;
  invitedBy?: UUID;
  // The position this seat was onboarded under. `seatTemplateKey` is the durable
  // link (stable across system templates, which carry synthetic ids); `seatTemplateId`
  // captures the resolved record id at onboarding time for audit.
  seatTemplateKey?: string;
  seatTemplateId?: UUID;
  createdAt: string;
  updatedAt?: string;
  disabledAt?: string;
}
export interface OwnerApiKeyRecord {
  id: UUID;
  ownerId: UUID;
  label: string;
  keyHash: string;
  keyPreview: string;
  createdAt: string;
  lastUsedAt?: string;
  expiresAt?: string;
  revokedAt?: string;
}
export interface ScopedResource {
  workspaceId: UUID;
  scope: ResourceScope;
  projectId?: UUID;
}
export interface Project {
  id: UUID;
  workspaceId: UUID;
  ownerId: UUID;
  slug: string;
  name: string;
  about?: string;
  createdAt: string;
  updatedAt?: string;
}
export interface HubActor {
  id: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  ownerId: UUID;
  surface: AgentSurface;
  label: string;
  runtimeFamily: AgentRuntimeFamily;
  connectionMode: AgentConnectionMode;
  capabilities: AgentCapability[];
  displayName: string;
  metadata?: Record<string, unknown>;
}
