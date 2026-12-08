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
import type { ScopedResource } from "./_base.js";

export type TriggerKind = "manual" | "webhook" | "schedule" | "app-event" | "gardener-pass";
export type TriggerManagedBy = "code" | "ui";
export type TriggerStatus = "active" | "paused" | "orphaned" | "archived";
export type InboundEventStatus = "received" | "queued" | "dispatched" | "failed" | "discarded";
export interface TriggerRegistration extends ScopedResource {
  id: UUID;
  ownerId: UUID;
  actorId?: UUID;
  surface: AgentSurface;
  kind: TriggerKind;
  managedBy: TriggerManagedBy;
  status: TriggerStatus;
  name: string;
  displayName: string;
  description?: string;
  sourceProvider: string;
  sourceEvent: string;
  codePath?: string;
  codeSymbol?: string;
  codeVersion?: string;
  manualOverrideEnabled: boolean;
  targetToolName?: string;
  targetWorkflowId?: UUID;
  safeConfig: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  orphanedAt?: string;
  metadata?: Record<string, unknown>;
}
export interface InboundEventRecord {
  id: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  triggerId?: UUID;
  actorId?: UUID;
  surface: AgentSurface;
  sourceProvider: string;
  sourceEvent: string;
  externalEventId?: string;
  idempotencyKey: string;
  payloadHash: string;
  payloadRef?: UUID;
  safePayload: Record<string, unknown>;
  status: InboundEventStatus;
  orphaned: boolean;
  receivedAt: string;
  queuedAt?: string;
  dispatchedAt?: string;
  // P4.R1: the claimable task this event materialized (set when dispatched, never executed).
  workflowTaskId?: UUID;
  failedAt?: string;
  replayOfEventId?: UUID;
  error?: string;
  metadata?: Record<string, unknown>;
}
export interface McpConnection extends ScopedResource {
  id: UUID;
  ownerId: UUID;
  name: string;
  transport: "stdio" | "http" | "sse";
  endpoint?: string;
  credentialRef?: string;
  enabled: boolean;
  createdAt: string;
}
export interface AgentSession extends ScopedResource {
  id: UUID;
  actorId: UUID;
  title?: string;
  state: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}
// Sanitized session-bound intent persisted under AgentSession.state.intent (M4). Never raw:
// text/tokens are already secret-redacted by normalizeSessionIntent before this is written.
export interface AgentSessionIntentState {
  text: string;
  hash: string;
  tokens: string[];
  updatedAt: string;
}
// Sanitized actor+scope sticky intent state. This is the sessionless companion to
// AgentSession.state.intent: one latest normalized lens per actor + workspace/project scope.
export interface ActorScopeIntentState extends ScopedResource {
  id: UUID;
  actorId: UUID;
  intent: AgentSessionIntentState;
  createdAt: string;
  updatedAt: string;
}
export interface ToolCatalogEntry extends ScopedResource {
  id: UUID;
  connectionId?: UUID;
  integrationConnectionId?: UUID;
  provider: IntegrationProvider;
  providerToolSlug?: string;
  name: string;
  namespace: string;
  description: string;
  riskLevel: RiskLevel;
  requiresApproval: boolean;
  inputSchema: Record<string, unknown>;
  executorBackend?: ToolExecutorBackend;
  allowedSurfaces?: AgentSurface[];
  status?: ToolActivationStatus;
  metadata?: Record<string, unknown>;
}
export interface RecipeParamDefinition {
  name: string;
  type: RecipeParamType;
  description?: string;
  required?: boolean;
  default?: unknown;
  options?: string[];
  allowLocalPathDefault?: boolean;
}
export interface RecipeRequiredTool {
  name: string;
  required?: boolean;
  riskLevel?: RiskLevel;
}
export interface RecipeRequiredConnector {
  provider: IntegrationProvider | string;
  appSlug?: string;
  connectionId?: UUID;
  required?: boolean;
}
export interface RecipeStepDefinition {
  id: string;
  title: string;
  type: RecipeStepType;
  description?: string;
  toolName?: string;
  dependsOn?: string[];
  params?: Record<string, unknown>;
}
export interface RecipeManifest {
  version: "serai.recipe.v1";
  title: string;
  description: string;
  purpose: string;
  params: RecipeParamDefinition[];
  requiredContextSources?: string[];
  requiredMemories?: string[];
  requiredFacts?: string[];
  requiredSkills?: string[];
  requiredTools?: RecipeRequiredTool[];
  requiredConnectors?: RecipeRequiredConnector[];
  approvalPolicy?: {
    mode: "inherit" | "always" | "never";
    reason?: string;
    riskLevel?: RiskLevel;
  };
  receiptPolicy?: {
    mode: "standard" | "verbose";
    required?: boolean;
  };
  outputContract?: Record<string, unknown>;
  retryPolicy?: {
    maxAttempts: number;
    backoffMs?: number;
  };
  targetSurfaces?: AgentSurface[];
  steps: RecipeStepDefinition[];
  metadata?: Record<string, unknown>;
}
export interface RecipeReadinessCheck {
  kind: "connector" | "credential" | "tool" | "skill" | "context-source" | "approval" | "policy" | "param";
  status: RecipeReadinessStatus;
  ref: string;
  reason: string;
}
export interface RecipeReadiness {
  status: RecipeReadinessStatus;
  checks: RecipeReadinessCheck[];
  missingConnectors: string[];
  missingCredentials: string[];
  missingTools: string[];
  missingSkills: string[];
  missingContextSources: string[];
  approvalGates: string[];
  policyBlocks: string[];
}
export interface CapabilityRecipe extends ScopedResource {
  id: UUID;
  slug: string;
  title: string;
  description: string;
  purpose: string;
  status: CapabilityRecipeStatus;
  currentVersionId?: UUID;
  manifest: RecipeManifest;
  createdBy: UUID;
  createdAt: string;
  updatedAt: string;
  publishedAt?: string;
  archivedAt?: string;
  receiptId?: UUID;
  metadata?: Record<string, unknown>;
}
export interface CapabilityRecipeVersion extends ScopedResource {
  id: UUID;
  recipeId: UUID;
  versionNumber: number;
  status: CapabilityRecipeVersionStatus;
  manifestHash: string;
  manifest: RecipeManifest;
  sourceFormat: "json" | "yaml" | "object";
  sourceReceiptId?: UUID;
  createdBy: UUID;
  createdAt: string;
  publishedAt?: string;
}
export interface RecipeRunPlan extends ScopedResource {
  id: UUID;
  recipeId: UUID;
  recipeVersionId: UUID;
  runId: UUID;
  actorId: UUID;
  surface: AgentSurface;
  status: RecipeRunPlanStatus;
  manifestHash: string;
  paramValues: Record<string, unknown>;
  readiness: RecipeReadiness;
  stepPlan: Array<{
    id: string;
    title: string;
    type: RecipeStepType;
    status: "pending_agent" | "blocked" | "approval_required";
    dependsOn: string[];
    toolName?: string;
  }>;
  approvalId?: UUID;
  receiptId?: UUID;
  createdAt: string;
  metadata?: Record<string, unknown>;
}
