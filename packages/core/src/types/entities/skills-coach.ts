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
  ForgeActionEventKind,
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
import type { ToolCallReceipt } from "./documents-approvals-enrichment.js";

/**
 * Lineage carried on `SkillCandidate.draftManifest` (autoskill-0912 DESIGN §12 N3).
 *
 * "Last APPROVED revision" had no representation: `SkillStatus` is per skill row, not per
 * revision, and `ResourceVersionStatus` has no `approved` member. Rather than a new enum value
 * (and the migration + catalog re-baseline it drags along), the approved revision is NAMED here:
 * `approvedVersionId` is the `resource_versions.id` a human approved. `converge-local` writes that
 * row's body when it resolves and the current head otherwise — today's behaviour when unset.
 *
 * The index signature is deliberate: `draftManifest` is a free-form blob on every backend, and
 * this type documents the two keys the reconciler reads without narrowing what callers may store.
 */
export interface SkillDraftManifestLineage {
  /** `resource_versions.id` of the approved revision. W1 reads it; W3 wires the approve verb. */
  approvedVersionId?: UUID;
  [key: string]: unknown;
}

/**
 * The shape `SkillCandidate.draftManifest` carries in practice. The field itself stays
 * `Record<string, unknown>` so no existing reader's narrowing changes; this type is the additive
 * contract new writers/readers share.
 */
export interface SkillDraftManifest {
  /** The integer sync "revision" (`hubRevision`), bumped in place for one release (N1). */
  version?: number | string;
  lineage?: SkillDraftManifestLineage;
  [key: string]: unknown;
}

export interface SkillCandidate {
  id: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  scope: ResourceScope;
  sessionId?: UUID;
  actorId?: UUID;
  name: string;
  description: string;
  triggerReason: string;
  canonicalKey?: string;
  status: SkillStatus;
  origin: SkillOrigin;
  sourceReceiptIds: UUID[];
  evidence: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  draftManifest?: Record<string, unknown>;
  draftContent?: string;
  embedding?: number[];
  embeddingMetadata?: SkillEmbeddingMetadata;
  duplicateOf?: UUID;
  modelProvider?: "connected-agent" | "none" | "external";
  modelName?: string;
  draftPromptHash?: string;
  validationResult?: SkillPackageValidationResult;
  createdAt: string;
  updatedAt: string;
}
export interface ForgeActionEvent extends ScopedResource {
  id: UUID;
  decisionKey: string;
  actionKind: ForgeActionEventKind;
  recommendationId?: UUID;
  recommendationRevision?: number;
  targetSkillId?: UUID;
  targetSkillRevision?: number;
  candidateId?: UUID;
  candidateRevision?: number;
  sourceSkillIds: UUID[];
  actorId?: UUID;
  sessionId?: UUID;
  receiptId?: UUID;
  reason: string;
  createdAt: string;
}
export interface SkillEmbeddingMetadata {
  provider: string;
  model: string;
  inputVersion: string;
  dims: number;
}
/**
 * `retired-local` (autoskill-0912 §12 N5) records that the local file was deleted, so `materialize`
 * must not resurrect it. The durable CHECK gains the value in migration
 * `20260912000100_skill_sync_state_per_install.sql`. Against an older schema without that CHECK,
 * the writer degrades it to `conflict`, which escalates to a human instead of re-planting a deleted
 * skill.
 */
export type SkillSyncStateStatus =
  | "synced"
  | "local-new"
  | "local-changed"
  | "hub-changed"
  | "conflict"
  | "queued"
  | "retired-local";
export interface SkillSyncState extends ScopedResource {
  id: UUID;
  surface: string;
  rootPath: string;
  slug: string;
  contentSha: string;
  hubSkillId?: UUID;
  hubRevision?: number;
  lastSyncedAt: string;
  status: SkillSyncStateStatus;
  createdAt: string;
  updatedAt: string;
  /**
   * The install (agent enrollment) that owns this base. Additive and optional: absent means the
   * install-agnostic legacy key, never a placeholder — a shared placeholder would merge two installs
   * onto one base, which is the exact oscillation A1 exists to end. Persisted to
   * `skill_sync_state.enrollment_id` (migration `20260912000100`).
   */
  installId?: UUID;
  /** Forward content digest (migration `20260912000200`). Absent ⇒ compare `contentSha`. */
  contentShaV2?: string;
  /** Hub revision the local bytes were last converged FROM. */
  baseRevision?: number;
  /** Digest of the body actually written or accepted at that convergence — the merge base. */
  baseSha?: string;
  /** Canonical skill root the projection was planted under. */
  root?: string;
}
export type SkillTombstoneCause = "unused" | "low-effectiveness" | "superseded" | "manual";
export interface SkillTombstone extends ScopedResource {
  id: UUID;
  slug: string;
  canonicalKey: string;
  archivedSkillId: UUID;
  supersededBySkillId?: UUID;
  bodySha?: string;
  cause: SkillTombstoneCause;
  reason: string;
  archivedAt: string;
  sourceReceiptIds: UUID[];
  createdAt: string;
}
export type SkillImprovementRecommendationStatus = "open" | "in-progress" | "resolved" | "dismissed";
export type SkillImprovementRecommendationSourceKind =
  | "staleness"
  | "low-effectiveness"
  | "curation"
  | "near-duplicate"
  | "safety-rescan"
  // An advisory body-budget finding from the same rescan. Not a safety finding: it does not sort
  // into the safety tier and does not reopen a resolved row.
  | "size-limit"
  | "forge-cluster";
export type SkillImprovementVerificationResult = "passed" | "failed" | "pending-outcome-window";
export interface SkillImprovementVerificationSignal {
  kind: SkillImprovementRecommendationSourceKind;
  detail: string;
  evidence?: string;
}
export interface SkillImprovementSourceVerification {
  checkedAt: string;
  result: SkillImprovementVerificationResult;
  detail: string;
  pendingUntil?: string;
  remainingSources?: SkillImprovementVerificationSignal[];
}
export interface SkillImprovementRecommendationSource {
  kind: SkillImprovementRecommendationSourceKind;
  detail: string;
  evidence?: string;
  verification?: SkillImprovementSourceVerification;
}
// ctx-audit-v1 P4c: the automated curation verdict. Formerly a dormant null-only
// column (migration 20260611011000 pinned `verdict is null`); the gardener now
// attaches a bounded verdict when its EXISTING curation/resolution logic already
// reached an equivalent decision — it never runs a new decision pass. The SPLIT
// operation itself stays unbuilt (verdict recording only). `decidedAt` is a string
// timestamp (the gardener writes ISO, but the DB CHECK + Supabase mapper only enforce
// `typeof === 'string'` — see F-SKILL-IMPROVEMENT-VERDICT-CONTRACT-WEAK-001); `reason` is
// human-readable evidence carried from the source signal.
export type SkillImprovementVerdictKind = "keep" | "split" | "deprecate" | "merge";
export interface SkillImprovementVerdict {
  kind: SkillImprovementVerdictKind;
  reason: string;
  decidedAt: string;
}
export interface SkillImprovementRecommendation extends ScopedResource {
  id: UUID;
  /** Existing skill/candidate target. Absent only for targetless Skill Forge proposals. */
  skillId?: UUID;
  /** Durable discovery cluster that opened this inbox item. Forge rows never auto-delegate. */
  clusterId?: UUID;
  /** Cluster revision captured when the inbox evidence was last refreshed. */
  clusterRevision?: number;
  /** Forge action proposed by the cluster; the connected agent authors any resulting body. */
  recommendedAction?: SkillForgeRecommendedAction;
  skillName: string;
  sources: SkillImprovementRecommendationSource[];
  verdict: SkillImprovementVerdict | null;
  status: SkillImprovementRecommendationStatus;
  createdAt: string;
  updatedAt: string;
  inProgressAt?: string;
  resolvedAt?: string;
  dismissedAt?: string;
  decisionReceiptId?: UUID;
  resolvedBy?: UUID;
  dismissReason?: string;
}
export type SkillLoadSourceKind =
  | "explicit_report"
  | "native_skill_tool"
  | "skill_body_read"
  | "hub_get_skill"
  | "hub_use_skill"
  | "manual";
export interface SkillLoadSource {
  name: string;
  slug: string;
  sourceKind: SkillLoadSourceKind;
  toolName?: string;
  path?: string;
  command?: string;
  metadata?: Record<string, unknown>;
}

export type SkillAttributionEventKind = "offer" | "load" | "application" | "verified_outcome" | "attribution";
export type SkillAttributionEvidenceClass =
  | "self_report"
  | "hook_observed_load"
  | "environment_receipt"
  | "user_acceptance"
  | "approval_resolution"
  | "counterfactual_eval"
  | "delegated_verifier"
  /**
   * An offer is not an observed load (autoskill-0912 D17). The durable enum gains this value in
   * `20260912000500_skill_attribution_evidence_hint_offer.sql`, and `createSkillOfferAttributionEvent`
   * stamps it. Offer rows written before that flip keep `SKILL_OFFER_PROVISIONAL_EVIDENCE_CLASS`
   * (no backfill), so an offer is still identified by its event kind, never by this class.
   */
  | "hint_offer";
export type SkillAttributionSourceKind =
  | "context_frame"
  | "hook_event"
  | "skill_read"
  | "hub_use_skill"
  | "tool_receipt"
  | "approval"
  | "delegation"
  | "self_report"
  | "manual";
export type SkillAttributionPolarity = "positive" | "neutral" | "negative";
export interface SkillAttributionEvent extends ScopedResource {
  id: UUID;
  skillId: UUID;
  eventKind: SkillAttributionEventKind;
  evidenceClass: SkillAttributionEvidenceClass;
  sourceKind: SkillAttributionSourceKind;
  polarity: SkillAttributionPolarity;
  confidence: number;
  receiptIds: UUID[];
  sessionId?: UUID;
  runId?: UUID;
  contextSnapshotId?: string;
  contextRenderId?: string;
  sourceEventId?: UUID;
  sourceHash: string;
  metadata?: Record<string, unknown>;
  occurredAt: string;
  createdAt: string;
}
export type SkillOutcomeEventOutcome = "helped" | "neutral" | "misled" | "stale";
export interface SkillOutcomeEvent extends ScopedResource {
  id: UUID;
  skillId: UUID;
  outcome: SkillOutcomeEventOutcome;
  recordedAt: string;
  sessionId?: UUID;
  runId?: UUID;
  receiptId?: UUID;
  inferred: boolean;
  note?: string;
  createdAt: string;
}
export interface SkillCandidateReference {
  id: UUID;
  name: string;
  displayLabel: string;
  description: string;
  triggerReason: string;
  status: SkillStatus;
  action?: SkillForgeAction;
  targetSkillName?: string;
}
export interface SkillForgeSignal {
  kind: SkillSignalKind;
  weight: number;
  description: string;
  sourceReceiptIds: UUID[];
  metadata?: Record<string, unknown>;
}
export interface SkillSupportFileDraft {
  path: string;
  kind: SkillSupportFileKind;
  purpose: string;
  content?: string;
  sourceReceiptIds?: UUID[];
}
export interface SkillForgeDecision {
  shouldCreateCandidate: boolean;
  action: SkillForgeAction;
  targetSkillId?: UUID;
  targetSkillName?: string;
  candidateName?: string;
  description?: string;
  triggerReason?: string;
  confidence: number;
  rationale: string;
  sourceReceiptIds: UUID[];
  signals: SkillForgeSignal[];
  supportFiles: SkillSupportFileDraft[];
  dedup?: SkillForgeDedupMatch;
  draftScaffold?: SkillDraftScaffold;
  evidence: Record<string, unknown>;
  noSkillReason?: string;
}
export type SkillForgeRecommendationTier = "live-observation" | "cluster-backed";
export interface SkillForgeRecommendation {
  verdict: null;
  revision?: number;
  tier: SkillForgeRecommendationTier;
  suggestedAction: SkillForgeAction;
  confidence: number;
  candidateName?: string;
  description?: string;
  triggerReason?: string;
  evidence: {
    observationCount: number;
    sessionCount: number;
    actorIds: UUID[];
    signals: Array<Pick<SkillForgeSignal, "kind" | "weight" | "description">>;
    sourceReceiptIds: UUID[];
  };
  dedup?: SkillForgeDedupMatch & {
    embeddingProvider?: string;
    embeddingModel?: string;
    embeddingInputVersion?: string;
    lowConfidence?: boolean;
  };
  howTo: {
    ifSimilar: string;
    ifNew: string;
    readFirst: string;
    /**
     * autoskill-0912 N22: the shipped save verb. Was pinned to `hub_propose_skill`, an MCP-era
     * spelling that this recommendation copies into durable cluster metadata.
     */
    tool: "hub_skill_save";
    /** The explicit close-out-with-nothing path, so "no skill" is as invocable as "save one". */
    noSkill: string;
    requiredFields: string[];
    validationRules: string;
    slug: string;
    scope: string;
  };
  noSkillReason?: string;
}

// A Serai Coach suggestion. Computed deterministically on read from existing hub
// signals (Skill Forge clusters, checkpoint counts, receipts, capability cards) — it is NOT a stored
// resource. `verdict` stays null by contract: the hub surfaces evidence + a durable
// invocation path, the connected agent decides and acts. `suggestionKey` is the
// stable identity used to anti-join the CoachSuppression store so a dismissed
// suggestion is never regenerated.
export interface CoachSuggestion {
  verdict: null;
  suggestionKey: string;
  signalClass: CoachSignalClass;
  tier: CoachSuggestionTier;
  action: CoachSuggestionAction;
  title: string;
  reason: string;
  confidence: number;
  // Expected-value gate output, in work-seconds-equivalent units:
  // P(accept) * utility - interruption cost. Surfaced only when >= the show threshold.
  expectedValue: number;
  evidence: {
    observationCount?: number;
    sessionCount?: number;
    actorIds?: UUID[];
    sourceReceiptIds: UUID[];
    metrics?: Record<string, number>;
  };
  howTo: {
    durablePath: string;
    cli?: string;
    tool: string;
    requiredFields: string[];
    note: string;
  };
  workspaceId: UUID;
  projectId?: UUID;
}

// The durable training signal behind Coach. When an agent/operator dismisses (or
// accepts) a suggestion, a CoachSuppression is recorded so the generator never
// re-surfaces the same suggestionKey. `dismissed`/`accepted` are permanent;
// `snoozed` lapses at ttlExpiresAt. Operational/mutable (status flips) — modelled
// like goal_profiles (upsert-in-place, updated_at), not append-only like receipts.
export interface CoachSuppression extends ScopedResource {
  id: UUID;
  ownerId: UUID;
  // Optional seat/actor targeting so one operator's dismissal never hides another
  // seat's suggestions (scope stays global|project; seat-targeting is a column).
  seatId?: UUID;
  actorId?: UUID;
  suggestionKey: string;
  signalClass: CoachSignalClass;
  status: CoachSuppressionStatus;
  reasonCode?: string;
  ttlExpiresAt?: string;
  createdBy: UUID;
  sourceReceiptIds: UUID[];
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}
// Agent scratchpad note: an internal, durable jot an agent makes about hub friction or
// an improvement idea while it works (dogfood signal). Operational/mutable (status flips
// open→triaged→resolved), modelled like CoachSuppression (upsert by id, updated_at).
// `surface` + `runtimeFamily` record the harness/platform + agent-type the note came
// from so the operator can slice friction by where it actually happened.
export interface ScratchpadNote extends ScopedResource {
  id: UUID;
  ownerId: UUID;
  createdBy: UUID;
  surface: AgentSurface;
  runtimeFamily: AgentRuntimeFamily;
  agentLabel?: string;
  sessionId?: string;
  kind: ScratchpadNoteKind;
  area?: string;
  severity?: ScratchpadNoteSeverity;
  status: ScratchpadNoteStatus;
  title: string;
  body: string;
  sourceReceiptIds: UUID[];
  contentKey?: string;
  normalizationVersion?: number;
  labels?: string[];
  occurrenceCount?: number;
  firstSeenAt?: string;
  lastSeenAt?: string;
  reporterActorIds?: UUID[];
  reporterSurfaces?: string[];
  duplicateOfId?: UUID;
  relatedNoteIds?: UUID[];
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface ScratchpadNoteOccurrence {
  id: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  noteId: UUID;
  occurrenceKey: string;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: string;
  sourceReceiptId?: UUID;
  taskId?: UUID;
  runId?: UUID;
  createdAt: string;
}
// Operator first-run activation progress (PRD operator-activation-loop E3). One row per
// (workspace, step_key): the durable, resumable record of where the operator is in the
// 7-step first run. Workspace-scoped (scope is always 'global'); `position` mirrors the
// canonical SETUP_STEP_SEQUENCE order; `receiptId` links the resulting receipt for the
// steps that produce one (e.g. first_approval → view_receipt). Modelled on ScratchpadNote
// (upsert-in-place with updated_at), but keyed by step_key not id.
export interface WorkspaceSetupStep extends ScopedResource {
  id: UUID;
  ownerId: UUID;
  stepKey: SetupStepKey;
  position: number;
  status: SetupStepStatus;
  completedAt?: string;
  receiptId?: UUID;
  createdAt: string;
  updatedAt: string;
}
export interface HealthScoreSnapshot extends ScopedResource {
  id: UUID;
  axes: Record<string, unknown>;
  missingSignals: Record<string, unknown>[];
  scoreVersion: string;
  computedAt: string;
  createdAt: string;
}
export interface SkillForgeEvaluation {
  generatedAt: string;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  task?: string;
  policy: {
    preferLoadedSkillUpdate: boolean;
    preferUmbrellaSkill: boolean;
    activationMode: "autonomous" | "manual-review";
    agentAutonomousActivation: boolean;
    humanApprovalRequired: boolean;
    hubGeneratesSkillBody: false;
    connectedAgentDraftRequired: boolean;
    embeddingOnlyDedup: boolean;
    secretsAllowed: false;
    receiptsRequired: boolean;
    noSkillReasonRequired: boolean;
  };
  decision: SkillForgeDecision;
  recommendation?: SkillForgeRecommendation;
  /** @deprecated Hook paths should use recommendation and let the connected agent decide. */
  candidate?: SkillCandidate;
  /** @deprecated Hook paths should use recommendation and let the connected agent decide. */
  candidateRef?: SkillCandidateReference;
  /** @deprecated Hook paths should use recommendation and let the connected agent decide. */
  skill?: SkillExport;
  receipt: ToolCallReceipt;
}
export interface SkillForgeDedupMatch {
  skillId: UUID;
  skillName: string;
  similarity: number;
  thresholdBand: SkillForgeDedupBand;
  recommendedAction: "force-update" | "review-merge" | "create-new";
  embeddingProvider?: string;
  embeddingModel?: string;
  embeddingInputVersion?: string;
  lowConfidence?: boolean;
}
export interface SkillDraftScaffold {
  kind: "connected-agent-draft-scaffold";
  action: SkillForgeAction;
  name?: string;
  description?: string;
  triggerReason?: string;
  targetSkillId?: UUID;
  targetSkillName?: string;
  evidenceReceiptIds: UUID[];
  evidence: Record<string, unknown>;
  supportFiles: SkillSupportFileDraft[];
  instructions: string[];
  policy: {
    hubMayCallGenerativeModel: false;
    connectedAgentMustAuthorBody: true;
    validationRequired: true;
  };
}
export interface SkillPackageValidationResult {
  valid: boolean;
  normalizedName: string;
  errors: string[];
  warnings: string[];
  findings?: SkillPackageValidationFinding[];
  allowedSupportDirectories: string[];
  policy: {
    maxNameLength: number;
    maxSkillContentLength: number;
    maxSupportFileBytes: number;
    allowedSupportDirectories: string[];
    forbidsSecrets: boolean;
  };
}
export interface SkillPackageValidationFinding {
  kind:
    | "prompt-injection"
    | "destructive-command"
    | "base64-blob"
    | "symlink-escape"
    | "invisible-unicode"
    | "secret"
    | "path-escape"
    | "size-limit"
    | "scan-count";
  severity: "block" | "warn";
  detail: string;
}
export interface SkillUsageRecord extends ScopedResource {
  id: UUID;
  skillId: UUID;
  name: string;
  origin: SkillOrigin;
  lifecycleState: AgentCreatedSkillLifecycle;
  agentCreated: boolean;
  pinned: boolean;
  viewCount: number;
  useCount: number;
  patchCount: number;
  outcomes?: {
    helped: number;
    neutral: number;
    misled: number;
    stale: number;
  };
  lastOutcomeAt?: string;
  createdAt: string;
  updatedAt: string;
  lastViewedAt?: string;
  lastUsedAt?: string;
  lastPatchedAt?: string;
  archivedAt?: string;
  metadata?: Record<string, unknown>;
}
export interface SkillForgeObservation extends ScopedResource {
  id: UUID;
  /** Immutable producer delivery identity, minted before any local coalescing. */
  sourceObservationId?: string;
  actorId: UUID;
  /** Exact producer session bytes. UUID and opaque values are both first-class. */
  sessionId?: UUID;
  /** Database FK identity resolved from `sessionId`; populated only on durable reads. */
  durableSessionId?: UUID;
  /** Durable classification; absent on historical rows written before DB02. */
  sessionRefKind?: "uuid" | "opaque" | "unknown";
  /** Authoritative accepted-only cache ordering. Absent means legacy order is unknown. */
  acceptedProjection?: {
    codec: "postgres-jsonb-text.v1";
    scheme: "accepted-delivery-cardinality.v1";
    revision: string;
    digest: string;
    /** Present on atomic-write and explicit-history responses; bounded windows carry digest/order only. */
    canonical?: string;
  };
  surface: AgentSurface;
  eventName: SkillForgeObservationEventName;
  workflowFingerprint: string;
  correctionHash?: string;
  summary: string;
  signalKinds: SkillSignalKind[];
  sourceReceiptIds: UUID[];
  embedding?: number[];
  embeddingProvenance?: SkillEmbeddingMetadata;
  mintInputHash?: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
}
export interface SkillForgeClusterMetadata extends Record<string, unknown> {
  /** Durable identity of the one cross-actor recommendation emitted for this cluster. */
  crossActorRecommendationReceiptId?: UUID;
}

export interface SkillForgeCluster extends ScopedResource {
  id: UUID;
  revision?: number;
  workflowFingerprint: string;
  correctionHash?: string;
  observationIds: UUID[];
  observationCount: number;
  sessionCount: number;
  actorIds: UUID[];
  signalKinds: SkillSignalKind[];
  centroidEmbedding?: number[];
  recommendedAction: SkillForgeRecommendedAction;
  recommendedSkillId?: UUID;
  confidence: number;
  createdAt: string;
  updatedAt: string;
  metadata?: SkillForgeClusterMetadata;
}
export interface SkillForgeFeedback extends ScopedResource {
  id: UUID;
  clusterId?: UUID;
  candidateId?: UUID;
  signalKind: SkillSignalKind;
  verdict: SkillForgeFeedbackVerdict;
  oldWeight: number;
  newWeight: number;
  mergeThreshold: number;
  reasonCode?: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
}
