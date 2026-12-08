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
import type { ScopedResource, VersionedResourceKind } from "./_base.js";

export interface IntegrationConnection extends ScopedResource {
  id: UUID;
  provider: IntegrationProvider;
  appSlug: string;
  displayName: string;
  providerAccountId?: string;
  providerConnectionId?: string;
  status: "pending_auth" | "connected" | "disabled" | "error";
  credentialRef?: string;
  metadata?: Record<string, unknown>;
}
export interface ContextSource extends ScopedResource {
  id: UUID;
  type: ContextSourceType;
  name: string;
  rootUri: string;
  alias?: string;
  launchCommand?: string;
  includeGlobs: string[];
  excludeGlobs: string[];
  indexStrategy: "watch" | "manual" | "scheduled";
  enabled: boolean;
  metadata?: Record<string, unknown>;
  lastIndexedAt?: string;
}
export type DocumentKind =
  | "markdown"
  | "text"
  | "html"
  | "json"
  | "csv"
  | "code"
  | "image"
  | "pdf"
  | "docx"
  | "binary";
export type DocumentStatus = "active" | "archived";
export type DocumentRevisionOperation = "create" | "update" | "reindex" | "archive" | "restore" | "move";
export type DocumentExtractionMode =
  | "plain-text"
  | "markdown"
  | "html-stripped"
  | "json-stringified"
  | "csv-text"
  | "svg-text"
  | "agent-provided"
  | "metadata";
export type DocumentIndexStatus = "queued" | "running" | "succeeded" | "failed" | "skipped";
export interface DocumentRecord extends ScopedResource {
  id: UUID;
  contextSourceId?: UUID;
  sourceUri: string;
  path: string;
  title: string;
  mimeType: string;
  kind: DocumentKind;
  status: DocumentStatus;
  currentRevisionId: UUID;
  currentVersion: number;
  contentHash: string;
  metadata?: Record<string, unknown>;
  createdBy: UUID;
  updatedBy: UUID;
  createdAt: string;
  updatedAt: string;
  lastIndexedAt?: string;
}
export interface DocumentRevision extends ScopedResource {
  id: UUID;
  documentId: UUID;
  version: number;
  operation: DocumentRevisionOperation;
  parentRevisionId?: UUID;
  actorId: UUID;
  sourceUri: string;
  path: string;
  title: string;
  mimeType: string;
  kind: DocumentKind;
  extractionMode: DocumentExtractionMode;
  content: string;
  contentHash: string;
  byteLength: number;
  rawContentHash?: string;
  rawContentRef?: string;
  sourceReceiptId?: UUID;
  metadata?: Record<string, unknown>;
  createdAt: string;
}
export interface DocumentChunk extends ScopedResource {
  id: UUID;
  documentId: UUID;
  revisionId: UUID;
  chunkIndex: number;
  content: string;
  contentHash: string;
  tokenCount: number;
  tokenizerName: string;
  tokenizerLibrary: string;
  tokenizerLibraryVersion: string;
  chunkerVersion: string;
  embeddingModel: string;
  embeddingDimensions: number;
  scopePath: string;
  semanticPath: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}
export interface DocumentIndexJob extends ScopedResource {
  id: UUID;
  documentId: UUID;
  revisionId: UUID;
  actorId: UUID;
  status: DocumentIndexStatus;
  reason: string;
  chunkCount: number;
  error?: string;
  metadata?: Record<string, unknown>;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
}
export interface ApprovalRequest {
  id: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  toolName: string;
  reason: string;
  details?: string;
  riskLevel: RiskLevel;
  status: ApprovalStatus;
  surface?: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  policyDecisionEventId?: UUID;
  requestReceiptId?: UUID;
  requestHash?: string;
  inputHash?: string;
  reusable?: boolean;
  requestedAt: string;
  decidedBy?: UUID;
  decidedAt?: string;
  decisionReason?: string;
  decisionReceiptId?: UUID;
  expiresAt?: string;
  consumedAt?: string;
  consumedReceiptId?: UUID;
  /**
   * Set when a two-phase consume reserves the approval before the side effect runs
   * ({@link HubStore.reserveApprovalConsumption}). It pins the reservation to the receipt id
   * that will finalize the consume so the later finalization is the same logical owner, not a
   * conflicting double-consume. Distinct from {@link consumedReceiptId}, which is only stamped
   * once the side effect actually executed and the final receipt was appended.
   */
  consumptionReservationId?: UUID;
  metadata?: Record<string, unknown>;
}
export type ToolTrustPresetDecision = "always_allow" | "ask_before" | "never_allow";
export type ToolTrustPresetScope = "workspace" | "project" | "session";
export interface ToolTrustPreset {
  id: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  scope: ToolTrustPresetScope;
  roleScope?: SeatRole;
  actorId?: UUID;
  surface?: AgentSurface;
  sessionId?: UUID;
  toolPattern: string;
  riskLevel?: RiskLevel;
  decision: ToolTrustPresetDecision;
  reason: string;
  expiresAt?: string;
  createdBy: UUID;
  createdAt: string;
  updatedAt: string;
  cedarPolicyId: string;
  policyBundleKey: string;
  policyBundleVersion: string;
  policyBundleResourceVersionId: UUID;
  receiptId: UUID;
  metadata?: Record<string, unknown>;
}
export interface ToolCallReceipt {
  id: UUID;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  sessionId?: UUID;
  toolName: string;
  riskLevel: RiskLevel;
  inputHash: string;
  outputHash?: string;
  approvalId?: UUID;
  status: "planned" | "blocked" | "executed" | "failed";
  idempotencyKey?: string;
  requestHash?: string;
  sequence?: number;
  startedAt: string;
  completedAt?: string;
  previousReceiptHash?: string;
  receiptHash?: string;
  // P1.A4: secret-scrubbed recallable substance. inputHash/outputHash prove WHAT ran;
  // safeSummary lets retrieval recall what it DID — bounded, redactDiagnosticsValue-scrubbed
  // digests of the call's decision, arguments, and result. Never raw I/O. Built by
  // buildReceiptSafeSummary (receipt.ts); stripped below the `summary` visibility tier.
  safeSummary?: {
    decision?: string;
    argDigest?: string;
    resultDigest?: string;
  };
  metadata?: Record<string, unknown>;
}
/**
 * Honest view of the receipt rows retained in a hydrated dataset. `complete` describes the
 * hydrated receipt ledger, not any later consumer-specific result cap.
 */
export interface ReceiptSliceCoverage {
  basis: "retained-records";
  complete: boolean;
  observedSpan?: {
    from: string;
    to: string;
  };
}
/**
 * The canonical shape an executor / provider adapter / reporting caller writes into
 * `ToolCallReceipt.metadata.usage` at finalization, so the receipt-native cost rollup
 * (computeGovernanceRoi) can sum real token/$ cost without the hub ever running or
 * pricing a model itself. All fields optional; readers and the coercion helper
 * (coerceReceiptUsageReport in receipt.ts) tolerate partial reports and alias names.
 */
export interface ReceiptUsageReport {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  costUsd?: number;
  provider?: string;
}
export interface ToolInvocationAttemptRecord extends ScopedResource {
  id: UUID;
  actorId: UUID;
  sessionId?: UUID;
  toolName: string;
  canonicalToolId?: UUID;
  provider: string;
  inputHash: string;
  approvalId?: UUID;
  receiptId?: UUID;
  status: ToolCallReceipt["status"];
  idempotencyKey?: string;
  providerTraceId?: string;
  metadata?: Record<string, unknown>;
  startedAt: string;
  completedAt?: string;
}
/**
 * R01 — durable outbox / saga state for the side-effect → receipt → approval-consume unit.
 *
 * The lifecycle of a single governed tool invocation, recorded as ONE durable ledger row written
 * BEFORE the external side effect runs. It is the transactional-outbox backbone: durably record
 * intent, run the (ideally idempotent) side effect, observe the effect, then finalize the receipt
 * and consume the approval — each transition is a separate durable write so a crash at any seam
 * leaves a recoverable, terminal-convergent record rather than an orphaned effect or a lost
 * approval consume.
 *
 *   pending_effect   — intent durable, side effect NOT yet known to have run (reserved/executing)
 *   effect_observed  — the side effect committed; finalization (final receipt + consume) pending
 *   finalized        — final receipt appended and (if gated) approval consumed; terminal success
 *   compensated      — the side effect never ran (or was rolled back); approval released; terminal
 *   needs_manual     — non-idempotent effect crashed mid-flight; cannot auto-replay; terminal-stuck
 */
export type ToolInvocationOutboxState =
  | "pending_effect"
  | "effect_observed"
  | "no_effect_observed"
  | "finalized"
  | "compensated"
  | "needs_manual";
export interface ToolInvocationOutboxRecord extends ScopedResource {
  id: UUID;
  actorId: UUID;
  sessionId?: UUID;
  toolName: string;
  provider: string;
  inputHash: string;
  /**
   * Whether the side effect is safe to re-execute / reconcile by provider lookup. Drives the
   * recovery branch: idempotent effects can be reconciled to a terminal state automatically; a
   * non-idempotent effect that crashed after the side effect started degrades to needs_manual
   * rather than being blindly replayed.
   */
  idempotent: boolean;
  /** Pre-allocated final receipt id. Pins the approval reservation to the same logical owner. */
  finalReceiptId: UUID;
  /** Approval being consumed exactly once, when the call is gated. */
  approvalId?: UUID;
  /** Stable provider-side dedupe key (idempotency key / provider trace id) when available. */
  providerIdempotencyKey?: string;
  providerTraceId?: string;
  outputHash?: string;
  /** Exact safe tool input for operations whose database RPC revalidates proposal meaning. */
  inputPayload?: Record<string, unknown>;
  /** Bounded result used to recover applied and definitive no-effect outcomes. */
  resultEnvelope?: Record<string, unknown>;
  state: ToolInvocationOutboxState;
  attemptCount: number;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}
export type ToolEnrichmentMode = "off" | "lean" | "standard" | "deep";
export type ToolEnrichmentFacet =
  | "skill"
  | "context"
  | "prewarm"
  | "checkpoint"
  | "pattern"
  | "approver"
  | "tone"
  | "provenance";
export type ToolEnrichmentStatus = "ready" | "degraded" | "blocked" | "skipped";
export type EnrichmentComponentStatus = "ready" | "cached" | "skipped" | "omitted" | "blocked";
export interface ToolEnrichmentRequest {
  mode?: ToolEnrichmentMode;
  softLatencyMs?: number;
  hardLatencyMs?: number;
  contextTokenBudget?: number;
  maxPrewarmTools?: number;
  allowPaidPrewarm?: boolean;
  paidPrewarmBudget?: number;
  forceRefresh?: boolean;
  destructiveChain?: boolean;
  checkpointResourceKinds?: VersionedResourceKind[];
  // P5.R11: opt-in execution of the read-only/no-approval prewarm calls the facet already
  // selected. Strictly opt-in + read-only + pre-selected — the hub never chooses what to warm
  // and never runs anything that writes or needs approval.
  executePrewarm?: boolean;
}
export interface ToolEnrichmentBudget {
  mode: ToolEnrichmentMode;
  softLatencyMs: number;
  hardLatencyMs: number;
  contextTokenBudget: number;
  maxPrewarmTools: number;
  paidPrewarmBudget: number;
  allowPaidPrewarm: boolean;
}
export interface ToolEnrichmentOmission {
  facet: ToolEnrichmentFacet;
  code: "provider_error" | "paid_prewarm_disallowed" | "budget_exhausted" | "hard_latency_exceeded" | "not_applicable";
  message: string;
  failOpen: boolean;
}
export interface ToolEnrichmentCacheRef {
  key: string;
  hit: boolean;
  ttlSeconds?: number;
  ttlScope?: "session";
  expiresAt?: string;
  resourceVersionHead: string;
}
export interface EnrichmentComponent<T = unknown> {
  facet: ToolEnrichmentFacet;
  status: EnrichmentComponentStatus;
  reason: string;
  data?: T;
  cache?: ToolEnrichmentCacheRef;
}
export interface ToolInvocationEnrichment {
  status: ToolEnrichmentStatus;
  mode: ToolEnrichmentMode;
  requested: boolean;
  traceId: UUID;
  budget: ToolEnrichmentBudget;
  budgetReport: {
    softLatencyMs: number;
    hardLatencyMs: number;
    elapsedMs: number;
    softExceeded: boolean;
    hardExceeded: boolean;
  };
  cache: {
    key: string;
    resourceVersionHead: string;
  };
  omissions: ToolEnrichmentOmission[];
  components: Record<ToolEnrichmentFacet, EnrichmentComponent>;
  trace: {
    startedAt: string;
    completedAt: string;
    steps: Array<{
      facet: ToolEnrichmentFacet;
      status: EnrichmentComponentStatus;
      elapsedMs: number;
      cacheHit: boolean;
    }>;
  };
}
export type ToolEnrichmentFeedbackVerdict = "useful" | "missing" | "stale" | "wrong" | "too_slow";
// P2.A5: a positive-feedback pointer at the retrieval items the agent actually used —
// (sourceKind, sourceId) pairs the agent already holds from the frame's retrieval.items.
export interface ToolEnrichmentUsedItem {
  sourceKind: RetrievalSourceKind;
  sourceId: string;
}
export interface ToolEnrichmentFeedback extends ScopedResource {
  id: UUID;
  traceId: UUID;
  actorId: UUID;
  sessionId?: UUID;
  component?: ToolEnrichmentFacet;
  verdict: ToolEnrichmentFeedbackVerdict;
  comment?: string;
  goalId?: UUID;
  retrievalReceiptId?: UUID;
  contextSnapshotId?: UUID;
  sourceReceiptId?: UUID;
  usedItems?: ToolEnrichmentUsedItem[];
  createdAt: string;
}
// P2.A5: workspace-level usage aggregate per retrieved source. Mirrors SkillUsageRecord —
// `useful` enrichment feedback increments it, and retrieval ranking applies a bounded,
// recency-decayed boost so proven-useful sources surface earlier without entrenching
// popular-but-wrong items (the boost is capped, never a gate).
export interface RetrievalUsageRecord extends ScopedResource {
  id: UUID;
  sourceKind: RetrievalSourceKind;
  sourceId: string;
  useCount: number;
  lastUsedAt: string;
  injectionCount?: number;
  usedAfterInjectionCount?: number;
  unusedInjectionCount?: number;
  usedWithoutInjectionCount?: number;
  lastInjectedAt?: string;
  lastUsedAfterInjectionAt?: string;
  lastUnusedInjectionAt?: string;
  lastUsedWithoutInjectionAt?: string;
  createdAt: string;
  updatedAt: string;
}
