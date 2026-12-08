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
  OperationDatasetLinkRole,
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
  WorkflowTaskKind,
  WorkflowTaskStatus
} from "../enums.js";
import type { AgentHarnessProfile, RunRecord } from "../runtime-state.js";
import type { RetrievalSourceKind, SkillExport } from "../context.js";
import type { ScopedResource } from "./_base.js";
import type { ToolTrustPresetDecision } from "./documents-approvals-enrichment.js";
import type { DatasetRowSchema, OperationKpi } from "./operations-datasets.js";
import type { RecipeManifest } from "./triggers-tools-recipes.js";

// ---------------------------------------------------------------------------------
// serai.template.v1 — the agent-template manifest. A template is a pure AGGREGATE of
// references plus inline sub-manifests; it never executes anything. Embed-vs-reference
// rule: embed what the template AUTHORS with no independent lifecycle (soul, goal,
// trust-preset overrides, dataset containers, schedules, harness rules, inline recipes); reference what is
// a platform/workspace fixture (mode name, seat-template key, catalog entry slug,
// recipe-by-slug). The installer (plan/apply, agent-templates.ts in later PRs) walks
// the EXISTING store orchestrators in dependency order — the manifest carries no
// behavior of its own.
// ---------------------------------------------------------------------------------
/**
 * Mirror of ModeName (modes.ts — a runtime module this types layer cannot import).
 * agent-templates.test.ts pins the two unions assignable BOTH ways, so they cannot
 * drift apart silently.
 */
export type AgentTemplateModeName = "standard" | "dogfood" | "safe" | "read-only" | "yolo";
/** Template-authored Soul — materialized via createSoulProfile at install time. */
export interface TemplateSoulSpec {
  name: string;
  summary: string;
  body: string;
  toneTags?: string[];
  boundaries?: string[];
  anchors?: string[];
  injectionMode?: SoulInjectionMode;
  appliesToSurfaces?: AgentSurface[];
}
/** Template-authored Goal lens — materialized via createGoalProfile at install time. */
export interface TemplateGoalSpec {
  name: string;
  description?: string;
  anchors?: string[];
  // Soft retrieval lens. goals.ts clamps weights to [0.25, 3] on write; the validator
  // only requires finite positives so a template stays portable across clamp changes.
  sourceWeightOverrides?: Partial<Record<RetrievalSourceKind, number>>;
  toolBoosts?: Record<string, number>;
  skillBoosts?: Record<string, number>;
}
/** One Cedar-backed trust rule the template layers on top of the chosen mode/seat. */
export interface TemplateTrustPresetOverride {
  toolPattern: string;
  riskLevel?: RiskLevel;
  decision: ToolTrustPresetDecision;
  reason?: string;
}
/**
 * Credential slot on a template connection. NEVER a raw secret: either a vault://
 * reference resolved by the hub vault, or a `prompt` placeholder the install surface
 * (CLI/web wizard) collects, vaults, and substitutes BEFORE the installer runs.
 */
export type TemplateCredentialSpec =
  | { credentialRef: string }
  | { prompt: true; key: string; label?: string };
/** A connector the template needs — installed via installExtension at install time. */
export interface TemplateConnectionSpec {
  catalogEntrySlug: string;
  credentials?: Record<string, TemplateCredentialSpec>;
  config?: Record<string, unknown>;
  bindToProjectTools?: boolean;
}
/** A recipe the template ships (inline manifest) or expects in the workspace (ref). */
export type TemplateRecipeSpec = { inline: RecipeManifest } | { ref: { slug: string } };
/**
 * A template-authored dataset definition. Templates provision only the typed container:
 * rows and ingests always come from later governed runtime calls.
 */
export interface TemplateDatasetSpec {
  name: string;
  slug: string;
  description?: string;
  rowSchema: DatasetRowSchema;
  /** Ordered dimension key names; order is part of the immutable dataset contract. */
  dims?: string[];
}
/**
 * A portable inline Markdown document authored by the template. The path is the
 * stable identity used by plan/apply and by later operation runbook references.
 * Runtime history, raw-content handles, context-source bindings, and audience
 * metadata remain operator-owned and cannot be embedded in a template manifest.
 */
export interface TemplateDocumentSpec {
  path: string;
  title: string;
  content: string;
}
/** A portable dataset binding owned by one template operation. */
export interface TemplateOperationDatasetLinkSpec {
  datasetRef: string;
  role?: OperationDatasetLinkRole;
}
/**
 * A recurring operation blueprint. References stay portable (name/slug/path) in
 * the manifest and resolve to durable ids only during plan/apply.
 */
export interface TemplateOperationSpec {
  name: string;
  slug: string;
  objective: string;
  status?: "draft" | "active" | "paused";
  kpis?: OperationKpi[];
  goalRef?: string;
  recipeRef?: string;
  runbookDocumentRef?: string;
  scheduleRef?: string;
  datasetLinks?: TemplateOperationDatasetLinkSpec[];
}
/** Template schedules deliberately exclude internal janitor/metric-snapshot targets. */
export type TemplateScheduleTargetKind = "recipe" | "tool" | "workflow" | "gardener" | "operation";
/**
 * A recurring schedule the template provisions. targetRef resolves at install time:
 * a recipe slug, tool name, workflow id, or operation slug depending on targetKind.
 * Gardener schedules have no targetRef — the schedule target itself is the skill
 * gardener. Internal metric-snapshot/janitor schedules are not portable pack pieces.
 */
export interface TemplateScheduleSpec {
  name: string;
  targetKind: TemplateScheduleTargetKind;
  targetRef?: string;
  intervalMinutes: number;
  paramValues?: Record<string, unknown>;
}
/** Harness governance posture the template applies to one surface (or all). */
export interface TemplateHarnessSpec {
  surface: AgentSurface | "all";
  rules: Partial<AgentHarnessProfile["rules"]>;
}
export interface AgentTemplateManifest {
  version: "serai.template.v1";
  /** Stable template slug, e.g. "solo-crypto-operator". */
  id: string;
  /** Semver of THIS template's content — distinct from the schema version above. */
  templateVersion: string;
  displayName: string;
  description: string;
  targetSurfaces?: AgentSurface[];
  soul?: TemplateSoulSpec;
  goal?: TemplateGoalSpec;
  policy?: {
    mode?: AgentTemplateModeName;
    /** A system or workspace seat-template key (seat-templates.ts), e.g. "operator". */
    seatTemplateKey?: string;
    trustPresetOverrides?: TemplateTrustPresetOverride[];
  };
  connections?: TemplateConnectionSpec[];
  recipes?: TemplateRecipeSpec[];
  datasets?: TemplateDatasetSpec[];
  documents?: TemplateDocumentSpec[];
  operations?: TemplateOperationSpec[];
  schedules?: TemplateScheduleSpec[];
  harness?: TemplateHarnessSpec;
  metadata?: Record<string, unknown>;
}
export interface AgentTemplate extends ScopedResource {
  id: UUID;
  slug: string;
  displayName: string;
  description: string;
  status: AgentTemplateStatus;
  currentVersionId?: UUID;
  manifest: AgentTemplateManifest;
  // null = the creating principal was deleted (DB FK is ON DELETE SET NULL). Kept
  // distinct from a present id so auth/audit can tell "deleted" from a live actor;
  // never coerced to "" (which would also read as "unknown/never-set").
  createdBy: UUID | null;
  createdAt: string;
  updatedAt: string;
  publishedAt?: string;
  archivedAt?: string;
  receiptId?: UUID;
  metadata?: Record<string, unknown>;
}
export interface AgentTemplateVersion extends ScopedResource {
  id: UUID;
  templateId: UUID;
  versionNumber: number;
  status: AgentTemplateVersionStatus;
  manifestHash: string;
  manifest: AgentTemplateManifest;
  sourceFormat: "json" | "yaml" | "object";
  sourceReceiptId?: UUID;
  /** null = creating principal deleted (ON DELETE SET NULL); see AgentTemplate.createdBy. */
  createdBy: UUID | null;
  createdAt: string;
  publishedAt?: string;
}
export interface AgentTemplateInstall extends ScopedResource {
  id: UUID;
  templateId: UUID;
  templateVersionId: UUID;
  /** null = installing principal deleted (ON DELETE SET NULL); see AgentTemplate.createdBy. */
  actorId: UUID | null;
  surface: AgentSurface;
  status: AgentTemplateInstallStatus;
  resolvedResources: {
    soulProfileId?: UUID;
    goalProfileId?: UUID;
    seatMemberId?: UUID;
    harnessProfileId?: UUID;
    extensionInstallIds: UUID[];
    recipeIds: UUID[];
    /** Present on installs created by dataset-aware template installers; legacy rows may omit it. */
    datasetIds?: UUID[];
    /** Present on installs created by document-aware template installers; legacy rows may omit it. */
    documentIds?: UUID[];
    /** Operation resources and their durable dataset-link rows materialized by the template. */
    operationIds?: UUID[];
    operationDatasetLinkIds?: UUID[];
    scheduleIds: UUID[];
    trustPresetIds: UUID[];
    /**
     * The subset of resolved resources this install CREATED, as opposed to converged
     * onto (a pre-existing soul reused by name, a recipe the workspace already had).
     * Uninstall reverses ONLY these — archiving a converged-onto resource would
     * destroy something the install never owned. Nested inside resolvedResources so
     * the jsonb column round-trips it without a migration; `trustPresetIds` here
     * carries only the template's explicit overrides (seat/mode-provisioned presets
     * belong to the seat/mode lifecycle).
     */
    created?: {
      soulProfileId?: UUID;
      goalProfileId?: UUID;
      seatMemberId?: UUID;
      harnessProfileId?: UUID;
      extensionInstallIds?: UUID[];
      recipeIds?: UUID[];
      datasetIds?: UUID[];
      documentIds?: UUID[];
      operationIds?: UUID[];
      operationDatasetLinkIds?: UUID[];
      scheduleIds?: UUID[];
      trustPresetIds?: UUID[];
    };
  };
  pendingCredentials: Array<{ connectionSlug: string; key: string }>;
  installedAt?: string;
  receiptId?: UUID;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}
