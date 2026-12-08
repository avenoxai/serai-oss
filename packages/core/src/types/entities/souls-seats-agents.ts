import type {
  AcpMcpServerTransport,
  AcpProviderCapabilityKind,
  AcpSessionStatus,
  AgentCapability,
  AgentConnectionMode,
  AgentCreatedSkillLifecycle,
  AgentPresenceStatus,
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
import type { ScopedResource, WorkspaceMember } from "./_base.js";
import type { ToolTrustPresetDecision } from "./documents-approvals-enrichment.js";

export interface SoulProfile extends ScopedResource {
  id: UUID;
  ownerId: UUID;
  name: string;
  summary: string;
  body: string;
  status: SoulStatus;
  visibility: SoulVisibility;
  injectionMode: SoulInjectionMode;
  appliesToSurfaces: AgentSurface[];
  toneTags: string[];
  boundaries: string[];
  anchors: string[];
  evolveFromMemory: boolean;
  sourceReceiptIds: UUID[];
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}
export interface SoulEvolutionEvent extends ScopedResource {
  id: UUID;
  ownerId: UUID;
  profileId: UUID;
  actorId?: UUID;
  eventType: SoulEventType;
  summary: string;
  body?: string;
  sourceReceiptIds: UUID[];
  createdAt: string;
}
export interface SoulContext {
  profile?: SoulProfile;
  recentEvents: SoulEvolutionEvent[];
  injection: {
    enabled: boolean;
    mode: SoulInjectionMode;
    lifecycle: SoulInjectionLifecycle;
    lifecycleTriggers: SoulInjectionLifecycle[];
    instruction: string;
    surfaces: AgentSurface[];
  };
  policy: {
    optional: true;
    userControlled: true;
    separateFromMemory: true;
    separateFromSkills: true;
    neverOverridesSystemOrSafety: true;
    transferAcrossAgents: boolean;
    evolutionRequiresReceipt: boolean;
  };
}
export interface SeatProfile extends ScopedResource {
  id: UUID;
  memberId: UUID;
  ownerId: UUID;
  preferredName: string;
  legalName?: string;
  handle?: string;
  pronouns?: string;
  avatar?: string;
  roleSummary?: string;
  languages: string[];
  timezone?: string;
  briefing: string;
  toneTags: string[];
  expertiseTags: string[];
  boundaries: string[];
  anchors: string[];
  status: SeatProfileStatus;
  visibility: SeatProfileVisibility;
  injectionMode: SeatProfileInjectionMode;
  appliesToSurfaces: AgentSurface[];
  sourceReceiptIds: UUID[];
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}
export interface SeatProfileEvolutionEvent extends ScopedResource {
  id: UUID;
  ownerId: UUID;
  profileId: UUID;
  actorId?: UUID;
  eventType: SeatProfileEventType;
  summary: string;
  body?: string;
  sourceReceiptIds: UUID[];
  createdAt: string;
}

// A single tool allow/ask/deny default carried by a seat template. Materialised into
// role-scoped ToolTrustPresets when a seat is onboarded under the template, so it is
// enforced by the existing policy engine at the wire.
export interface SeatTemplateToolDefault {
  toolPattern: string; // glob — "*", "github.*", "slack.post_message"
  riskLevel?: RiskLevel; // optional risk scoping; omit to match on pattern alone
  decision: ToolTrustPresetDecision; // always_allow | ask_before | never_allow
  reason?: string;
}

// Capability grants a position confers. These intersect with (never exceed) what the
// base role already permits — a template can only tighten, never escalate.
export interface SeatTemplateCapabilities {
  canRegisterMcp: boolean;
  canEnableConnectors: boolean;
  canAddSkills: boolean;
  canApproveRequests: boolean;
  canManageMembers: boolean;
  canShareWorkspaceWide: boolean;
}

// An owner-defined (or built-in system) position. Bundles every default a new seat
// inherits at onboarding. Workspace-scoped; `key` is unique per workspace.
export interface SeatTemplate extends ScopedResource {
  id: UUID;
  key: string;
  label: string;
  description?: string;
  source: SeatTemplateSource;
  status: SeatTemplateStatus;
  baseRole: SeatRole; // owner is never assignable via a template
  riskCeiling: RiskLevel; // highest tool risk this position may run by default
  defaultAudience: ResourceAudience; // how resources this seat creates are shared
  capabilities: SeatTemplateCapabilities;
  toolDefaults: SeatTemplateToolDefault[];
  isDefault?: boolean; // applied when a seat is onboarded without an explicit position
  createdBy?: UUID;
  createdAt: string;
  updatedAt: string;
  sourceReceiptIds?: UUID[];
  metadata?: Record<string, unknown>;
}

// Resolved, denormalised view of "what can this seat do" — role permissions, the
// capability grants, the risk ceiling, the default sharing audience, and the tool
// defaults. Surfaced to the UI and read tools; not persisted.
export interface EffectiveSeatPolicy {
  workspaceId: UUID;
  memberId?: UUID;
  seatTemplateKey?: string;
  seatTemplateLabel?: string;
  templateSource?: SeatTemplateSource;
  role: SeatRole;
  permissions: PermissionLevel[];
  riskCeiling: RiskLevel;
  defaultAudience: ResourceAudience;
  capabilities: SeatTemplateCapabilities;
  toolDefaults: SeatTemplateToolDefault[];
  resolvedFromTemplate: boolean;
}
export interface AgentRegistration extends ScopedResource {
  id: UUID;
  actorId: UUID;
  seatProfileId: UUID;
  ownerId: UUID;
  sessionId?: UUID;
  boundBy: UUID;
  boundAt: string;
  expiresAt?: string;
  revokedAt?: string;
  revokedBy?: UUID;
  status: AgentRegistrationStatus;
  sourceReceiptIds: UUID[];
  metadata?: Record<string, unknown>;
}
// Owner elevation grant ("sudo key"): an owner-authorized capability grant that unlocks
// account-owner-level operations for a specific agent actor. Minted only at the auth.uid()
// boundary by the workspace owner (never self-granted by an agent), persistent until revoked,
// and carried as a tenant anchor (never re-homed from a provisional pen). `tier` selects the
// inclusive capability set; the resolved grant is consumed by both the policy gate and the
// owner-level store operations, each of which hard-blocks without a live grant.
export interface OwnerElevationGrant {
  id: UUID;
  workspaceId: UUID;
  actorId: UUID;
  ownerId: UUID;
  tier: OwnerElevationTier;
  status: OwnerElevationStatus;
  // The human userId that authorized the grant; MUST be the workspace owner.
  grantedBy: UUID;
  grantedAt: string;
  // Reserved for future TTL grants. Persistent grants omit it (never auto-expire).
  expiresAt?: string;
  revokedAt?: string;
  revokedBy?: UUID;
  lastUsedAt?: string;
  reason?: string;
  sourceReceiptIds?: UUID[];
  metadata?: Record<string, unknown>;
}
export type AgentEnrollmentStatus = "pending" | "claimed" | "revoked" | "expired";

// An agent-first enrollment: the bootstrap record created when an agent connects to the hub
// before any human owns it. Carries the DURABLE agent token (hash only, never the raw value)
// and a one-time claim code; survives the claim that re-homes the agent into the owner's hub.
export interface AgentEnrollment {
  id: UUID;
  agentId: UUID;
  // The holding-pen workspace before the claim; cleared once the pen is retired.
  provisionalWorkspaceId?: UUID;
  tokenHash: string; // sha256 hex — never the raw `sat_...` token
  tokenPreview: string;
  claimCodeHash?: string; // sha256 hex — burned (undefined) on claim
  claimCodePreview?: string;
  status: AgentEnrollmentStatus;
  claimExpiresAt: string;
  claimedBy?: UUID;
  claimedWorkspaceId?: UUID;
  createdAt: string;
  claimedAt?: string;
  lastUsedAt?: string;
  revokedAt?: string;
  metadata?: Record<string, unknown>;
}
export interface SeatProfileContext {
  profile?: SeatProfile;
  member?: WorkspaceMember;
  registration?: AgentRegistration;
  recentEvents: SeatProfileEvolutionEvent[];
  injection: {
    enabled: boolean;
    mode: SeatProfileInjectionMode;
    lifecycle: SoulInjectionLifecycle;
    lifecycleTriggers: SoulInjectionLifecycle[];
    instruction: string;
    surfaces: AgentSurface[];
  };
  policy: {
    optional: true;
    userControlled: true;
    separateFromSoul: true;
    separateFromMemory: true;
    neverOverridesSystemOrSafety: true;
    inheritsSeatRolePermissions: true;
    evolutionRequiresReceipt: boolean;
  };
}
export interface ContextStackLayer {
  kind: ContextStackLayerKind;
  label: string;
  detail?: string;
  sourceId?: UUID;
  enabled: boolean;
}
export interface ContextStack {
  layers: ContextStackLayer[];
  resolutionOrder: ContextStackLayerKind[];
  summary: string;
}
export interface SkillCurationAction {
  type: "keep" | "mark-stale" | "archive" | "merge-into-umbrella";
  skillId: UUID;
  skillName: string;
  targetSkillId?: UUID;
  targetSkillName?: string;
  reason: string;
  requiresApproval: boolean;
}
export interface SkillCurationPlan {
  generatedAt: string;
  workspaceId: UUID;
  projectId?: UUID;
  actions: SkillCurationAction[];
  summary: {
    agentCreated: number;
    pinned: number;
    stale: number;
    archive: number;
    mergeCandidates: number;
  };
  policy: {
    humanAuthoredSkillsUntouched: boolean;
    pinnedUntouched: boolean;
    deleteNeverAutomatic: boolean;
    autoTransitionOrigins: string[];
    staleAfterDays: number;
    archiveAfterDays: number;
  };
}
export interface HubPackageManifest {
  name: string;
  version: string | number;
  description: string;
  triggers?: string[];
  tags?: string[];
  relatedSkills?: string[];
  category?: string;
  scope?: ResourceScope;
  workspaceId?: UUID;
  projectId?: UUID;
  source: {
    type: "git" | "local" | "registry";
    uri: string;
    commit?: string;
  };
  compatibility: AgentSurface[];
  requiredSecrets: string[];
  requiredTools: string[];
  riskLevel: RiskLevel;
  status?: SkillStatus;
  origin?: SkillOrigin;
  sourceReceiptIds?: UUID[];
  license?: string;
  lineage?: {
    candidateId: UUID;
    previousStatus: SkillStatus;
    testingAt?: string;
    approvedAt?: string;
    action?: string;
    targetSkillId?: UUID;
    sourceReceiptIds: UUID[];
  };
}
export interface ResourcePermission {
  id: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  resourceType: string;
  resourceId: UUID;
  userId: UUID;
  permission: PermissionLevel;
  grantedBy: UUID;
  createdAt: string;
}

/** Latest bounded presence observation for one agent surface. */
export interface AgentHeartbeat extends ScopedResource {
  id: UUID;
  ownerId: UUID;
  actorId: UUID;
  sessionId?: UUID;
  surface: AgentSurface;
  status: AgentPresenceStatus;
  connectionContract: Record<string, unknown>;
  metadata: Record<string, unknown>;
  observedAt: string;
}
