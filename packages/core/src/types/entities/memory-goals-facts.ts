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
import type { ResourceMarking } from "../runtime-state.js";
import type { RetrievalSourceKind, SkillExport } from "../context.js";
import type {
  MemoryOffloadSource,
  MemoryOffloadStatus,
  MemoryProviderKind,
  MemoryProviderStatus,
  ScopedResource
} from "./_base.js";

export interface MemoryRecord extends ScopedResource {
  id: UUID;
  namespace: string;
  subject: string;
  content: string;
  source: "agent" | "document" | "human" | "integration";
  confidence: number;
  validAt?: string;
  validUntil?: string;
  invalidAt?: string;
  // P5.R4: when this record supersedes prior live (namespace, subject) records on write,
  // it links them here and stamps their invalidAt — recall then surfaces only the current one.
  supersedes?: UUID[];
  /** CAS revision for the row's mutable retirement state. */
  revision?: number;
  sourceReceiptIds?: UUID[];
  aliases?: string[];
  stableEntityRef?: { kind: string; id: string };
  relation?: MemoryPriorRelation;
  rationale?: string;
  tombstone?: boolean;
  createdAt: string;
}

export type MemoryMutationOperation = "ADD" | "UPDATE" | "DELETE" | "NOOP";
export type MemoryPriorRelation =
  | "equivalent"
  | "supersedes"
  | "contradictory"
  | "unrelated"
  | "uncertain";

export interface MemoryPriorExpectation {
  id: UUID;
  expectedRevision: number;
  relation: MemoryPriorRelation;
}

export interface MemoryWorldValidity {
  validAt?: string;
  validUntil?: string;
}

export interface MemoryAudienceTarget {
  audience: ResourceAudience;
  seatOwnerId?: UUID;
  crewId?: UUID;
  maxAudience?: ResourceAudience;
}

export interface MemoryMutationCandidate {
  namespace: string;
  subject: string;
  content: string;
  source: MemoryRecord["source"];
  confidence: number;
  aliases?: string[];
  stableEntityRef?: { kind: string; id: string };
  validity?: MemoryWorldValidity;
  audience: MemoryAudienceTarget;
}

export interface ReconcileMemoryProposal {
  operation: MemoryMutationOperation;
  candidate?: MemoryMutationCandidate;
  priors: MemoryPriorExpectation[];
  sourceReceiptIds: UUID[];
  rationale: string;
}

export interface ReconcileMemoryTrustedBinding {
  sagaId: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  sessionId?: UUID;
  invocationId: UUID;
  finalReceiptId: UUID;
  inputHash: string;
  idempotencyKey: string;
}

export type MemoryReconciliationErrorCode =
  | "invalid_proposal"
  | "unsafe_content"
  | "identity_mismatch"
  | "memory_reconciliation_unavailable"
  | "memory_reconciliation_outcome_uncertain"
  | "memory_atomic_reconciliation_required"
  | "idempotency_conflict"
  | "prior_not_found"
  | "prior_scope_mismatch"
  | "prior_audience_unknown"
  | "prior_not_readable"
  | "prior_not_mutable"
  | "source_receipt_not_found"
  | "source_receipt_scope_mismatch"
  | "source_receipt_not_readable"
  | "source_receipt_not_eligible"
  | "audience_intersection_empty"
  | "temporal_mismatch"
  | "stale_revision";

export type ReconcileMemoryResult =
  | {
      status: "applied";
      operation: "ADD" | "UPDATE" | "DELETE";
      memory: MemoryRecord;
      retired: Array<{ id: UUID; revision: number }>;
      marking: ResourceMarking;
      sagaId: UUID;
      idempotent: boolean;
    }
  | {
      status: "noop";
      operation: "NOOP";
      observed: MemoryPriorExpectation[];
      sagaId: UUID;
      idempotent: boolean;
    }
  | {
      status: "stale";
      code: "stale_revision";
      conflicts: Array<{ id: UUID; expectedRevision: number; actualRevision: number }>;
      sagaId: UUID;
      idempotent: boolean;
    };
export interface MemoryProviderConnection extends ScopedResource {
  id: UUID;
  provider: MemoryProviderKind;
  actorId: UUID;
  ownerId: UUID;
  agentCaller: string;
  credentialRef?: string;
  keyPreview?: string;
  status: MemoryProviderStatus;
  claimCommand: string;
  claimUrl?: string;
  lastSyncedAt?: string;
  createdAt: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
}
export interface MemoryOffloadCandidate extends ScopedResource {
  id: UUID;
  ownerId: UUID;
  providerConnectionId?: UUID;
  actorId: UUID;
  namespace: string;
  subject: string;
  content: string;
  source: MemoryOffloadSource;
  confidence: number;
  status: MemoryOffloadStatus;
  originPath?: string;
  sourceReceiptIds: UUID[];
  createdAt: string;
  metadata?: Record<string, unknown>;
}
export interface GoalProfile extends ScopedResource {
  id: UUID;
  ownerId: UUID;
  name: string;
  description: string;
  anchors: string[];
  sourceWeightOverrides: Partial<Record<RetrievalSourceKind, number>>;
  toolBoosts: Record<string, number>;
  skillBoosts: Record<string, number>;
  status: GoalStatus;
  sourceReceiptIds: UUID[];
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}
export interface GoalResourceLink extends ScopedResource {
  id: UUID;
  goalId: UUID;
  resourceKind: string;
  resourceId: UUID;
  boost: number;
  status: GoalResourceLinkStatus;
  source: GoalResourceLinkSource;
  createdBy: UUID;
  sourceReceiptIds: UUID[];
  createdAt: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
}
export interface GoalMismatchHint {
  severity: "warn";
  taskClassifierRule: string;
  reason: string;
}
export interface GoalContext {
  active: boolean;
  activeBy?: GoalActivationSource;
  autoBound?: boolean;
  profile?: GoalProfile;
  version?: number;
  resourceLinks: GoalResourceLink[];
  linkHash?: string;
  anchorsPreview: string[];
  sourceWeightSummary: Partial<Record<RetrievalSourceKind, number>>;
  mismatch?: GoalMismatchHint;
  /** Receipt-linked anchors may be incomplete when the hydrated audit ledger is retention-bounded. */
  receiptCoverage?: ReceiptSliceCoverage;
}
export type MemoryMode = "mem0" | "wiki" | "hybrid";

export interface MemoryProviderContext {
  provider: MemoryProviderKind;
  mode: MemoryMode;
  capabilities: {
    mem0: boolean;
    wiki: boolean;
  };
  connection?: MemoryProviderConnection;
  /** Host-resolved availability; absent when no credential lookup was attempted. */
  credentialResolved?: boolean;
  offloadRequired: boolean;
  offloadCandidates: MemoryOffloadCandidate[];
  offloadPlan: {
    instruction: string;
    scanTargets: string[];
    excludeGlobs: string[];
    maxCandidates: number;
    commands: {
      bootstrapAgent: string;
      status: string;
      offloadPlan: string;
      offloadCandidate: string;
      ownerClaim: string;
    };
  };
  agedCandidates: {
    count: number;
    oldestAgeMs: number | null;
  };
  candidateConversion: {
    totalCount: number;
    confirmedCount: number;
    conversionRate: number;
  };
  policy: {
    agentCanBootstrap: boolean;
    keyStoredInHub: boolean;
    ownerCanClaimLater: boolean;
    providerOwnsQuality: boolean;
    secretsForbidden: boolean;
    receiptsRequired: boolean;
    rawKeyVisibleToAgent: false;
  };
}
export interface FactRecord extends ScopedResource {
  id: UUID;
  entityType: string;
  entityId: string;
  predicate: string;
  value: string;
  source: "agent" | "document" | "human" | "integration";
  confidence: number;
  // INV1: provenance discriminator. ABSENT ⇒ treated as "confirmed" (legacy/demo rows).
  // The ONLY mint path (createFactRecord) always stamps "confirmed"; "inferred" is reachable
  // on a FactRecord only by hand-construction (tests) — no production path emits it.
  provenance?: "confirmed" | "inferred";
  validAt?: string;
  invalidAt?: string;
  // P-facts: links the live priors this fact retired (mirror of MemoryRecord.supersedes).
  // In-memory/JSONL only until the forward-only migration adds the column.
  supersedes?: UUID[];
  // Crypto-shred seam (reserved; unused today): when PII rides an encrypted payload instead of
  // an inline `value`, this points at the per-subject key so a shred destroys recoverability.
  subjectKeyId?: UUID;
  // Tier-2 grounding rail: the tool-call receipt whose action established this fact — the evidence
  // it was read from or written by. Mirror of DocumentRevision.sourceReceiptId; FK `on delete set
  // null` at the DB so retiring a receipt never deletes the truth it grounded. Optional: a fact
  // asserted out of band (human statement) has no grounding receipt.
  sourceReceiptId?: UUID;
  createdAt: string;
}

/**
 * INV1: a retrieval-backfilled correlation the hub SUGGESTS but never records as truth.
 * A distinct interface (NOT a FactRecord) so the type system forbids appendFact(inferred):
 * a consumer that ignores a single `metadata` flag still cannot mistake this for recorded truth,
 * because it is structurally a different shape that has no path into `dataset.facts`.
 */
export interface InferredCorrelation {
  kind: "inferred-correlation"; // structural marker; no overlap with FactRecord
  workspaceId: UUID;
  projectId?: UUID;
  entityType: string;
  entityId: string;
  predicate: string;
  value: string;
  confidence: number;
  rationale: string; // why the hub thinks this; never authoritative
  proposedAt: string;
}

/**
 * An agent-confirmed reference to an org entity that a governed action touched. The Tier-2 grounding
 * rail: normalized + stamped onto a tool-call receipt's `metadata.entityRefs` (and surfaced on the
 * result run event) so the substrate can answer "which actions touched entity X", and a recorded
 * fact's {@link FactRecord.sourceReceiptId} can be cross-checked against the action that grounds it.
 * `entityType` is an OPEN label (INV3), identical to {@link FactRecord.entityType} — the hub never
 * closes the entity ontology. The hub records what the agent confirms; it infers no references.
 */
export interface EntityRef {
  entityType: string;
  entityId: string;
}
