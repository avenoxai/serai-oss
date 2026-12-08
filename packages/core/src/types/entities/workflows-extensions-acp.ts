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
import type { ReceiptSliceCoverage } from "./documents-approvals-enrichment.js";
import type { AgentHarnessProfile, RunRecord } from "../runtime-state.js";
import type { RetrievalSourceKind, SkillExport } from "../context.js";
import type { ScopedResource } from "./_base.js";

export interface WorkflowSchedule extends ScopedResource {
  id: UUID;
  name: string;
  description?: string;
  actorId: UUID;
  surface: AgentSurface;
  status: WorkflowScheduleStatus;
  targetKind: WorkflowScheduleTargetKind;
  targetRecipeId?: UUID;
  targetRecipeSlug?: string;
  targetToolName?: string;
  targetWorkflowId?: UUID;
  targetOperationId?: UUID;
  paramValues?: Record<string, unknown>;
  toolInput?: Record<string, unknown>;
  intervalMinutes?: number;
  timezone?: string;
  nextRunAt: string;
  lastRunAt?: string;
  lastRunId?: UUID;
  lastTaskId?: UUID;
  createdBy: UUID;
  createdAt: string;
  updatedAt: string;
  version?: number;
  claimedByActorId?: UUID;
  claimToken?: string;
  claimLeaseExpiresAt?: string;
  claimDueAt?: string;
  pausedAt?: string;
  archivedAt?: string;
  receiptId?: UUID;
  metadata?: Record<string, unknown>;
}
export interface WorkflowTask extends ScopedResource {
  id: UUID;
  kind: WorkflowTaskKind;
  status: WorkflowTaskStatus;
  title: string;
  description?: string;
  runId?: UUID;
  scheduleId?: UUID;
  // Trigger ingress linkage (P4.R1): a triggered-run task points back at the inbound
  // event + trigger that materialized it (the hub materializes a claimable task; the
  // connected agent claims and acts — the hub never executes the target tool).
  inboundEventId?: UUID;
  triggerId?: UUID;
  recipeRunPlanId?: UUID;
  delegationId?: UUID;
  // Fleet linkage (P3.R1): top-level batches set fanOutGroupId on every child;
  // parentTaskId is reserved for nested fan-out (undefined for top-level batches);
  // contextSnapshotId mirrors RunRecord.contextSnapshotId so children inherit the
  // parent's already-compiled frame by reference (no per-child re-compile).
  fanOutGroupId?: UUID;
  parentTaskId?: UUID;
  contextSnapshotId?: UUID;
  // Delegation bridge: file-scope claim (path globs) declared at delegate time so
  // parallel agents can see each other's working set; binding harnesses block
  // write-shaped native tools outside these claims when the lane identity is known.
  laneClaims?: string[];
  actorId: UUID;
  assignedActorId?: UUID;
  assignedSurface?: AgentSurface;
  providerAdapter?: string;
  targetToolName?: string;
  targetRecipeId?: UUID;
  targetRecipeSlug?: string;
  targetWorkflowId?: UUID;
  approvalId?: UUID;
  receiptId?: UUID;
  resultReceiptId?: UUID;
  idempotencyKey?: string;
  safeInput: Record<string, unknown>;
  safeResult?: Record<string, unknown>;
  sourceReceiptIds: UUID[];
  createdAt: string;
  updatedAt: string;
  version?: number;
  claimedByActorId?: UUID;
  claimToken?: string;
  claimLeaseExpiresAt?: string;
  startedAt?: string;
  completedAt?: string;
  cancelledAt?: string;
  cancelReason?: string;
  error?: string;
  metadata?: Record<string, unknown>;
}
export interface DelegationRecord extends ScopedResource {
  id: UUID;
  taskId: UUID;
  runId?: UUID;
  // Fleet linkage (P3.R1): mirrors the WorkflowTask fields so the fan-out group is
  // traceable from delegation through completion without joining back to the task.
  fanOutGroupId?: UUID;
  parentTaskId?: UUID;
  contextSnapshotId?: UUID;
  // Delegation bridge: mirrors WorkflowTask.laneClaims (advisory, unenforced in v1).
  laneClaims?: string[];
  actorId: UUID;
  assignedActorId?: UUID;
  assignedSurface?: AgentSurface;
  providerAdapter?: string;
  targetToolName?: string;
  targetRecipeId?: UUID;
  targetWorkflowId?: UUID;
  status: DelegationRecordStatus;
  approvalId?: UUID;
  receiptId?: UUID;
  resultReceiptId?: UUID;
  instructions: string;
  safeContext: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  metadata?: Record<string, unknown>;
}
// Delegation bridge (ADR delegation-bridge.v1): one mid-flight dialogue message bound
// to a delegation's task + run. Questions are authored by the delegate and resolved by
// a peer (answered) or by the asker's TTL default (expired); guidance is authored by
// the orchestrator/human and acknowledged by the assigned delegate. Progress notes are
// run-events only and never materialize a row. Raw body/answer are RLS-gated like
// DelegationRecord.instructions; safeBody carries the redaction envelope.
export interface DelegationMessage extends ScopedResource {
  id: UUID;
  delegationId?: UUID;
  taskId: UUID;
  runId: UUID;
  kind: DelegationMessageKind;
  status: DelegationMessageStatus;
  authorActorId?: UUID;
  authorSurface?: AgentSurface;
  authorUserId?: UUID;
  body: string;
  options: string[];
  proposedDefault?: string;
  /** Explicit completion gate for questions. Only the literal boolean true blocks. */
  blocking?: boolean;
  expiresAt?: string;
  answer?: string;
  resolution?: DelegationMessageResolution;
  resolvedByActorId?: UUID;
  resolvedByUserId?: UUID;
  resolvedSurface?: AgentSurface;
  resolvedAt?: string;
  requestReceiptId?: UUID;
  resolutionReceiptId?: UUID;
  safeBody: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
}
export interface CompactionArtifact extends ScopedResource {
  id: UUID;
  kind: CompactionArtifactKind;
  title: string;
  summary: string;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  sourceRunId?: UUID;
  sourceEventIds: UUID[];
  sourceReceiptIds: UUID[];
  safeContent: Record<string, unknown>;
  contentHash: string;
  receiptId: UUID;
  createdAt: string;
  metadata?: Record<string, unknown>;
}
export interface LoadableSource {
  id: UUID;
  kind: LoadableSourceKind;
  title: string;
  status?: string;
  ref: string;
  updatedAt?: string;
  summary: Record<string, unknown>;
  // P5.R6: the load path expands the curated safeContent for a SELECTED compaction artifact
  // (already redaction-enveloped at create time) so resume rehydrates in one read. List
  // responses stay lean — only the selected source carries content.
  content?: Record<string, unknown>;
}
export interface ExtensionCredentialRequirement {
  key: string;
  label?: string;
  required: boolean;
  description?: string;
}
export interface ExtensionToolDefinition {
  slug: string;
  name: string;
  namespace: string;
  description: string;
  riskLevel: RiskLevel;
  requiresApproval: boolean;
  inputSchema: Record<string, unknown>;
  providerToolSlug?: string;
  executorBackend?: ToolExecutorBackend;
  defaultAllowedSurfaces?: AgentSurface[];
}
export interface McpStdioDescriptor {
  transport: "stdio";
  command: string;
  args?: string[];
  envKeys?: string[];
  timeoutMs?: number;
}
export interface McpStreamableHttpDescriptor {
  transport: "streamable-http";
  url: string;
  headerKeys?: string[];
  timeoutMs?: number;
}
export type ExtensionRuntimeDescriptor = McpStdioDescriptor | McpStreamableHttpDescriptor;
export interface ExtensionCatalogEntry extends ScopedResource {
  id: UUID;
  sourceType: ExtensionSourceType;
  provider: IntegrationProvider;
  slug: string;
  displayName: string;
  description: string;
  tools: ExtensionToolDefinition[];
  credentialRequirements: ExtensionCredentialRequirement[];
  defaultAllowlist: string[];
  descriptor?: ExtensionRuntimeDescriptor;
  metadata?: Record<string, unknown>;
  createdAt: string;
}
export interface WorkspaceExtensionInstall extends ScopedResource {
  id: UUID;
  catalogEntryId: UUID;
  installedBy: UUID;
  status: ExtensionInstallStatus;
  credentialRefs: Record<string, string>;
  config: Record<string, unknown>;
  installedAt: string;
  disabledAt?: string;
  disabledBy?: UUID;
  // Connector credential-health columns (PRD E2). Persisted verification state; a
  // health probe records timestamps + outcome here, never a raw probe response.
  lastVerifiedAt?: string;
  nextVerificationDue?: string;
  verificationStatus?: ConnectorVerificationStatus;
  metadata?: Record<string, unknown>;
}
export interface ProjectToolBinding extends ScopedResource {
  id: UUID;
  installId: UUID;
  catalogEntryId: UUID;
  toolSlug: string;
  toolId: UUID;
  allowedSurfaces: AgentSurface[];
  status: ToolActivationStatus;
  boundBy: UUID;
  boundAt: string;
  metadata?: Record<string, unknown>;
}
export interface ConnectorReadiness {
  status: ExtensionReadinessStatus;
  reason: string;
  checkedAt: string;
  catalogEntryId?: UUID;
  installId?: UUID;
  bindingId?: UUID;
  toolId?: UUID;
  missingCredentialRefs?: string[];
  // Credential-health-over-time (PRD E2). Derived lazily on read from the install's
  // persisted verification timestamps; lets an operator see a stale connector before
  // a run fails. verificationStatus is computed, never a probe-response payload.
  lastVerifiedAt?: string;
  nextVerificationDue?: string;
  verificationStatus?: ConnectorVerificationStatus;
}
export interface ToolInspectionResult {
  id: UUID;
  inspector: "credential_exposure" | "egress" | "destructive_shell" | "prompt_injection" | "repetition" | "inspector_error";
  severity: ToolInspectionSeverity;
  confidence: number;
  reason: string;
  redactedEvidence: string[];
  signal: ToolInspectionSignal;
  // P5.R10b: a STATIC per-pattern remediation hint defined at pattern-definition time
  // (never derived from tool input) — advisory only; the hub never acts on it.
  remediationHint?: string;
  createdAt: string;
}
export interface ToolInspectionTrace extends ScopedResource {
  id: UUID;
  actorId: UUID;
  surface: AgentSurface | string;
  sessionId?: UUID;
  runId?: UUID;
  toolName: string;
  toolId?: UUID;
  inputHash: string;
  results: ToolInspectionResult[];
  summary: {
    maxSeverity: ToolInspectionSeverity;
    recommendedAction: ToolInspectionSignal;
    resultCount: number;
    hasCredentialExposure: boolean;
    hasUnknownEgress: boolean;
    hasDestructiveShell: boolean;
    hasPromptInjection: boolean;
    hasRepetition: boolean;
    hasInspectorError: boolean;
    receiptCoverage?: ReceiptSliceCoverage;
    /**
     * Retrospection signal, not a security finding: the inspected command reads git history
     * (`git log`/`blame`/`show`/`reflog`, or a `git diff` naming a revision). Derived from the
     * tool INPUT rather than from `results`, so it never moves `maxSeverity`,
     * `recommendedAction`, or `resultCount` and never reaches the policy engine. Coach v2's
     * `retro-question` moment is its only consumer.
     */
    hasGitHistory: boolean;
  };
  createdAt: string;
}
export interface SessionExtensionActivation extends ScopedResource {
  id: UUID;
  installId: UUID;
  bindingId: UUID;
  catalogEntryId: UUID;
  toolId: UUID;
  sessionId: UUID;
  actorId: UUID;
  surface: AgentSurface;
  readiness: ConnectorReadiness;
  activatedAt: string;
  metadata?: Record<string, unknown>;
}
export interface AcpMcpServerDescriptor {
  name: string;
  transport: AcpMcpServerTransport;
  command?: string;
  args?: string[];
  url?: string;
  envKeys?: string[];
  headerKeys?: string[];
  timeoutMs?: number;
  source: {
    catalogEntryId: UUID;
    installId: UUID;
    bindingId: UUID;
    activationId: UUID;
    toolId: UUID;
  };
}
export interface AcpToolDescriptor {
  name: string;
  namespace: string;
  description: string;
  riskLevel: RiskLevel;
  requiresApproval: boolean;
  inputSchema: Record<string, unknown>;
  route: {
    toolName: string;
    through: "hub_invoke_tool";
  };
  source: {
    toolId: UUID;
    catalogEntryId?: UUID;
    installId?: UUID;
    bindingId?: UUID;
    activationId?: UUID;
  };
}
export interface AcpDescriptorDiagnostic {
  severity: "info" | "warning" | "error";
  code: string;
  message: string;
  sourceId?: UUID;
}
export interface AcpDescriptor {
  schemaVersion: "serai.acp.descriptor.v1";
  generatedAt: string;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  tools: AcpToolDescriptor[];
  mcpServers: AcpMcpServerDescriptor[];
  diagnostics: AcpDescriptorDiagnostic[];
  policy: {
    adapterOnly: true;
    toolCallsRouteThrough: "hub_invoke_tool";
    providerClaimsGrantPermissions: false;
    credentialsExposed: false;
  };
}
export interface AcpProviderCapabilityClaim {
  kind: AcpProviderCapabilityKind;
  name: string;
  trusted: false;
  safeDetails: Record<string, unknown>;
}
export interface AcpCapabilitySnapshot extends ScopedResource {
  id: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  descriptorHash: string;
  descriptor: AcpDescriptor;
  providerClaims: AcpProviderCapabilityClaim[];
  diagnostics: AcpDescriptorDiagnostic[];
  createdAt: string;
  metadata?: Record<string, unknown>;
}
export interface AcpSession extends ScopedResource {
  id: UUID;
  actorId: UUID;
  surface: AgentSurface;
  agentSessionId: UUID;
  runId?: UUID;
  providerAdapter?: string;
  status: AcpSessionStatus;
  capabilitySnapshotId: UUID;
  startedAt: string;
  closedAt?: string;
  metadata?: Record<string, unknown>;
}
