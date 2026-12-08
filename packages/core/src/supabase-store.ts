import { compareIsoInstants } from "./iso-instant.js";
import { assertEventKeysetProgress, refreshEventPageSize } from "./supabase/keyset.js";
import type { PromoteAgentEnrollmentScopeInput } from "./agent-enrollment.js";
import { promoteAgentEnrollmentScope as promoteAgentEnrollmentScopeImpl } from "./supabase/repositories/workspace.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { StoreBackendCapabilities, StoreSchemaCompatibilityReport } from "./contracts/backend-capabilities.js";
import type { AppendPersistOptions, AppendResourceVersionOptions } from "./contracts/kernel-ledgers.js";
import { assertResourceVersionOptions } from "./store/schema-compatibility.js";
import { supabaseSchemaCompatibility } from "./supabase/schema-capabilities.js";
import {
  isSkillLoadableByActor,
  skillListSummaryFromCandidate,
  skillReadRecordFromCandidate,
  skillStatusReadRank,
  slugifySkillName,
  type SkillListSummary,
  type SkillReadRecord
} from "./skills.js";
import type { LedgerWindowCountQuery, LedgerWindowCounts, MetricSnapshot } from "./metric-snapshots.js";
import type { PolicyBundleRecord, PolicyRuleRecord, SetPolicyBundleStatusInput } from "./policy-authoring.js";
import type { ContextExposurePatch, ContextExposureRecord } from "./context/exposure.js";
import type { RunJanitorDatabaseStepInput } from "./janitor.js";
import type {
  BenchSpanRetentionScope,
  BenchSpanRetentionSelector,
  DurableLifecycleHold
} from "./data-lifecycle/bench-span-retention.js";
import type { ColdEvidenceRow } from "./data-lifecycle/cold-tier.js";
import type { ColdTierManifestLedgerInput, ColdTierManifestLedgerPage } from "./data-lifecycle/cold-evidence.js";
import { readColdTierManifestReceipts as readColdTierManifestReceiptsImpl } from "./supabase/repositories/cold-evidence.js";
import {
  selectOrphanWorkflowTaskCandidates,
  type OrphanWorkflowTaskCandidateInput,
  type WorkflowTaskHydrationWindow
} from "./data-lifecycle/orphan-task-receipts.js";
import { InMemoryHubStore } from "./store/in-memory.js";
import {
  normalizeHubDatasetSeed,
  type HubDatasetSeed
} from "./store/empty-dataset.js";
import { cloneDataset } from "./store/internal.js";
import {
  listPendingApprovalsFromDataset,
  type ApprovalInput,
  type ApprovalPlan,
  type ExpireApprovalStoreInput,
  type ListPendingApprovalsInput,
  type ListPendingApprovalsResult
} from "./approvals.js";
import type {
  BenchExperimentEventRecord,
  BenchTraceDecisionKind,
  BenchTraceRecord
} from "./bench-trace/index.js";
import type {
  LatencySpanQuery,
  LatencySpanRecord
} from "./latency/index.js";
import { buildContextBundle, judgeFrameRetrieval, persistContextArtifacts } from "./context.js";
import { normalizeContextFramePurpose, retrievalSkippedByPurpose } from "./context/purpose.js";
import { bindAgentToSeat, createSeatProfile, recordSeatProfileEvent, revokeAgentRegistration } from "./crew.js";
import {
  createSeatTemplate,
  onboardSeatFromTemplateOnStore,
  updateSeatTemplate,
  type CreateSeatTemplateInput,
  type OnboardSeatFromTemplateInput,
  type OnboardSeatFromTemplateResult,
  type UpdateSeatTemplateInput
} from "./seat-templates.js";
import {
  buildDocumentGraph as buildDocumentGraphCore,
  getDocumentBacklinks as getDocumentBacklinksCore,
  getDocumentContent as getDocumentContentCore,
  getDocumentContext as getDocumentContextCore,
  getDocumentContextFromSemanticHits,
  getDocumentHistory as getDocumentHistoryCore,
  getDocumentLines as getDocumentLinesCore,
  getDocumentProvenance as getDocumentProvenanceCore,
  listDocumentInventory as listDocumentInventoryCore,
  parseFacetQuery,
  searchDocuments as searchDocumentsCore,
  searchDocumentsFromSemanticHits
} from "./documents/queries.js";
import {
  archiveDocument as archiveDocumentCore,
  documentRecordWithWriteCompleteness,
  patchDocumentLines as patchDocumentLinesCore,
  restoreDocumentRevision as restoreDocumentRevisionCore,
  upsertDocument as upsertDocumentCore,
  withDocumentWriteDenialReceipt
} from "./documents/write.js";
import { documentMutationHookEvent } from "./documents/events.js";
import { moveDocument as moveDocumentCore } from "./documents/move.js";
import { planDocumentGardener as planDocumentGardenerCore } from "./documents/lifecycle.js";
import type {
  DocumentBacklinkInput,
  DocumentBacklinkResult,
  DocumentContentResult,
  DocumentContextInput,
  DocumentContextResult,
  DocumentGardenerInput,
  DocumentGardenerPlanResult,
  DocumentGraphInput,
  DocumentGraphResult,
  DocumentHistoryInput,
  DocumentHistoryResult,
  DocumentInventoryInput,
  DocumentInventoryResult,
  DocumentLinePatchInput,
  DocumentLinePatchResult,
  DocumentLineRangeInput,
  DocumentLineRangeResult,
  DocumentMoveInput,
  DocumentMutationResult,
  DocumentProvenanceInput,
  DocumentProvenanceResult,
  DocumentReadInput,
  DocumentRestoreInput,
  DocumentSearchInput,
  DocumentSearchResult,
  DocumentSemanticSearchInput,
  DocumentWriteInput
} from "./documents.js";
import { DEFAULT_EMBEDDING_DIMENSIONS, isEmbeddingRateLimitError, type EmbeddingProvider } from "./embedding.js";
import { clampDocumentContextMaxChunks, clampDocumentSearchMaxItems } from "./documents/internal.js";
import { redactDiagnosticsText } from "./diagnostics-redaction.js";
import type { HostHookCloseoutAtomicInput } from "./host-integration.js";
import type { CompareAndApplyToolCatalogReconcileInput } from "./tool-catalog-reconcile.js";
import {
  CLOSEOUT_ENFORCEMENT_BLOCKED,
  CLOSEOUT_ENFORCEMENT_METADATA_KEY,
  CLOSEOUT_ENFORCEMENT_SATISFIED,
  RECEIPT_SESSION_ATTRIBUTION_CAP,
  SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY,
  type SessionCloseoutSignals
} from "./skill-closeout-enforcement.js";
import {
  HYDRATE_READ_RETRIES,
  HYDRATE_RETRY_BASE_MS,
  createSupabaseRuntimeClient,
  isTransientHydrationError,
  normalizeWorkspaceReference,
  projectLookupCandidates,
  resolveSupabaseRuntimeConfig,
  retryTransientRead,
  supabaseKeyedTimeoutMs,
  supabaseHydrateConcurrency
} from "./supabase/runtime-config.js";
import type { SupabaseHubStoreOptions } from "./supabase/runtime-config.js";
import { transientErrorMessage } from "./store/transient-retry.js";
import {
  createSupabaseStoreContext,
  runWithWriteDispatchContext,
  withWriteDispatchContext,
  type SupabaseStoreContext,
  type TrackedWriteOutcome,
  type TuningActivationPersistenceAttempt
} from "./supabase/context.js";
import {
  applyPreparedHubRefresh,
  hydrationAbortError,
  prepareHubDatasetRefresh,
  type PreparedHubRefresh
} from "./supabase/refresh.js";
import { HydrationFlightRegistry, hydrationFlightPolicyKey } from "./supabase/hydration-flight.js";
import {
  appendBenchExperimentEvents,
  appendBenchLatencySpans,
  appendBenchTraces,
  countBenchLatencySpans,
  countExpiredBenchLatencySpans,
  deleteExpiredBenchLatencySpans,
  listBenchExperimentEvents,
  listBenchLatencySpans,
  listBenchTraces,
  listActiveLifecycleHolds,
  listExpiredBenchLatencySpanIds
} from "./supabase/repositories/bench-traces.js";
import {
  activateWorkspaceTuningOverride,
  getActiveWorkspaceTuningOverride,
  listWorkspaceTuningOverrides,
  proposeWorkspaceTuningOverride
} from "./supabase/repositories/tuning-overrides.js";
import {
  claimAgent,
  enrollAgent,
  listAgentEnrollments,
  reissueClaimCode,
  resolveAgentEnrollment,
  resolveAgentEnrollmentPoint,
  revokeAgentEnrollment,
  scopeExists
} from "./supabase/repositories/enrollment.js";
import {
  claimWorkflowTaskPoint as claimWorkflowTaskPointImpl,
  completeWorkflowTaskPoint as completeWorkflowTaskPointImpl,
  loadDelegationDialoguePoint as loadDelegationDialoguePointImpl,
  noteDelegationProgressPoint as noteDelegationProgressPointImpl,
  primeWorkflowTaskDialoguePoint as primeWorkflowTaskDialoguePointImpl,
  readWorkflowTaskPoint as readWorkflowTaskPointImpl
} from "./supabase/repositories/task-point-ops.js";
import { StoreTemporarilyUnavailableError } from "./store/transient-retry.js";
import { decideApproval, expireApproval, requestApproval } from "./supabase/repositories/approvals.js";
import { confirmMemoryOffload, reconcileMemory, recordMemory } from "./supabase/repositories/memory.js";
import {
  callHybridRetrievalRpc,
  ensureDocumentEmbeddingsAfterPersistence,
  noteRetrievalMaintenanceDue,
  retrieveContextViaPgvector,
  runRetrievalEmbeddingMaintenance
} from "./supabase/retrieval-runtime.js";
import type { RetrievalMaintenanceRunResult } from "./supabase/retrieval-runtime.js";
import type { RetrievalMaintenanceCheck } from "./supabase/retrieval-maintenance.js";
import type { RetrievalEmbeddingTextMemo } from "./retrieval/embedding-keys.js";
export {
  noteRetrievalMaintenanceDue,
  runRetrievalEmbeddingMaintenance
} from "./supabase/retrieval-runtime.js";
export type { RetrievalMaintenanceRunResult } from "./supabase/retrieval-runtime.js";
export {
  readRetrievalMaintenanceStamp,
  rememberRetrievalMaintenanceStamp,
  resetRetrievalMaintenanceState,
  retrievalMaintenanceScopeKey,
  writeRetrievalMaintenanceStamp,
  RETRIEVAL_MAINTENANCE_JOB,
  RETRIEVAL_MAINTENANCE_RECHECK_MS,
  RETRIEVAL_MAINTENANCE_TABLE
} from "./supabase/retrieval-maintenance.js";
export type {
  RetrievalMaintenanceCheck,
  RetrievalMaintenanceScope
} from "./supabase/retrieval-maintenance.js";
export { createSupabaseStoreContext } from "./supabase/context.js";
export type { SupabaseStoreContext } from "./supabase/context.js";
export {
  boundedNonJsonErrorBody,
  boundNonJsonErrorResponse,
  createConcurrencyGate,
  createSupabaseFetchWithTimeout,
  createSupabaseRuntimeClient,
  hasSupabaseRuntimeEnv,
  isTransientHydrationError,
  NON_JSON_ERROR_BODY_SNIPPET_LENGTH,
  projectLookupCandidates,
  resolveSupabaseRuntimeConfig,
  retryTransientRead,
  supabaseKeyedTimeoutMs,
  supabaseHydrateConcurrency,
  supabaseTimeoutMs
} from "./supabase/runtime-config.js";
export type { SupabaseHubStoreOptions, SupabaseRuntimeConfig } from "./supabase/runtime-config.js";
import {
  expandSemanticInvalidationSections,
  invalidationSectionsForTables,
  isSectionExplicitlySelected,
  KERNEL_PROJECT_COLUMNS,
  KERNEL_REUSE_MAX_AGE_MS,
  KERNEL_WORKSPACE_COLUMNS,
  normalizeRefreshSections,
  refreshDocumentRowWindow,
  shouldRefreshSection,
  refreshEventOrderColumn,
  refreshEventWindow,
  refreshRowWindowForTable,
  withResourceAudienceForGatedSections,
  refreshRowOrderColumn,
  refreshSectionsForSupabaseTable,
  refreshSectionsForSupabaseTables,
  scopeCacheKey,
  scopeCacheTtlMs,
  SUPABASE_RPC_WRITE_TABLES,
  SUPABASE_REFRESH_SECTIONS_BY_TABLE
} from "./supabase/refresh-config.js";
import type { ResolvedScopeRows, SupabaseRefreshInput, SupabaseRefreshOptions, SupabaseRefreshSectionName } from "./supabase/refresh-config.js";
import { FacetFreshnessTracker, type HubFreshnessPolicy } from "./supabase/facet-freshness.js";
export {
  isMirrorCarryForwardFacet,
  MIRROR_CARRY_FORWARD_FACET_COLLECTIONS,
  MIRROR_SYNC_REFRESH_SECTIONS,
  mirrorCarryForwardFacetsNotRefreshed,
  mirrorRefreshRequiredSections,
  REFRESH_DOCUMENT_ROW_WINDOW,
  REFRESH_EVENT_WINDOW,
  REFRESH_MARKING_CEILING,
  REFRESH_ROW_WINDOW,
  expandSemanticInvalidationSections,
  isSectionExplicitlySelected,
  invalidationSectionsForTables,
  NON_HYDRATED_WRITE_TABLES,
  refreshDocumentRowWindow,
  refreshEventOrderColumn,
  refreshEventWindow,
  refreshMarkingCeiling,
  refreshRowWindow,
  refreshRowWindowForTable,
  refreshRowOrderColumn,
  refreshSectionsForSupabaseTable,
  refreshSectionsForSupabaseTables,
  SUPABASE_RPC_WRITE_TABLES,
  SUPABASE_REFRESH_SECTIONS_BY_TABLE,
  scopeCacheTtlMs
} from "./supabase/refresh-config.js";
export type { MirrorCarryForwardFacet, SupabaseRefreshOptions, SupabaseRefreshSectionName } from "./supabase/refresh-config.js";

export interface HubStoreRefreshInput extends SupabaseRefreshInput {}

export interface RefreshHandle {
  scopeKey: string;
  sections: readonly HubStoreHydrationFacetName[];
  plannedFacets: readonly HubStoreHydrationFacetName[];
  freshnessPolicyGeneration: number;
  freshnessInvalidationGenerations: ReadonlyArray<readonly [HubStoreHydrationFacetName, number]>;
  /** Projections reused through freshness rather than supplied by this handle. */
  freshProjectionGenerations?: ReadonlyArray<readonly [HubStoreHydrationFacetName, number]>;
  fetchedAt: string;
  prepared: PreparedHubRefresh;
  /**
   * Present when committing this handle writes a complete kernel read (every kernel table,
   * sessions included) for this resolved scope; `commitRefresh` records it as reusable.
   */
  completeKernelScopeKey?: string;
  /**
   * Present when this handle read no kernel rows and relies on the ones the store already held
   * for this resolved scope; `commitRefresh` refuses it if they have been replaced since.
   */
  reusedKernelScopeKey?: string;
}

export class StaleRefreshHandleError extends Error {
  readonly code = "stale_refresh_handle";
  readonly invalidatedFacets: readonly HubStoreHydrationFacetName[];
  readonly freshnessPolicyChanged: boolean;

  constructor(input: {
    invalidatedFacets: readonly HubStoreHydrationFacetName[];
    freshnessPolicyChanged: boolean;
  }) {
    const reasons = [
      ...(input.freshnessPolicyChanged ? ["freshness policy changed"] : []),
      ...(input.invalidatedFacets.length > 0
        ? [`facets invalidated: ${input.invalidatedFacets.join(", ")}`]
        : [])
    ];
    super(`Supabase refresh handle became stale before commit (${reasons.join("; ")})`);
    this.name = "StaleRefreshHandleError";
    this.invalidatedFacets = [...input.invalidatedFacets];
    this.freshnessPolicyChanged = input.freshnessPolicyChanged;
  }
}

export { REFRESH_EVENT_PAGE_SIZE, refreshEventPageSize } from "./supabase/keyset.js";

export interface FlushOutcome {
  writtenTables: string[];
}

export interface TrackedWriteBatchOutcome {
  outcomes: Array<{
    sequence: number;
    outcome: TrackedWriteOutcome;
  }>;
}

interface TrackedWriteBatch {
  sequences: Set<number>;
  sealed: boolean;
}

export interface DeferredDrainStatus {
  pending: number;
  lastFailure?: {
    message: string;
    at: string;
  };
}

export interface ProcessExitDrainOptions {
  timeoutMs?: number;
  process?: Pick<NodeJS.Process, "once" | "off" | "kill" | "pid">;
}

export interface ProcessExitDrainHandle {
  drain(): Promise<void>;
  uninstall(): void;
}

/**
 * Opt-in host lifecycle hook for best-effort persistence on normal process exit
 * and termination. The returned drain seam is intentionally public so hosts and
 * tests can trigger the same bounded behavior without emitting a real signal.
 */
export function installProcessExitDrain(
  store: Pick<SupabaseHubStore, "flush">,
  options: ProcessExitDrainOptions = {}
): ProcessExitDrainHandle {
  const target = options.process ?? process;
  const timeoutMs = Math.max(0, options.timeoutMs ?? 5_000);
  let activeDrain: Promise<void> | undefined;

  const drain = (): Promise<void> => {
    if (activeDrain) return activeDrain;
    const run = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      void store.flush()
        .catch(() => undefined)
        .finally(() => {
          clearTimeout(timer);
          resolve();
        });
    });
    activeDrain = run;
    const clearActive = () => {
      if (activeDrain === run) activeDrain = undefined;
    };
    void run.then(clearActive, clearActive);
    return run;
  };

  const beforeExit = () => {
    void drain();
  };
  const sigterm = () => {
    void drain().finally(() => {
      uninstall();
      target.kill(target.pid, "SIGTERM");
    });
  };
  const uninstall = () => {
    target.off("beforeExit", beforeExit);
    target.off("SIGTERM", sigterm);
  };

  target.once("beforeExit", beforeExit);
  target.once("SIGTERM", sigterm);
  return { drain, uninstall };
}
import {
  buildBenchExperimentEventRow,
  buildBenchLatencySpanRow,
  buildBenchTraceRow,
  buildWorkspaceTuningOverrideRow,
  assertRowScopeUnchanged,
  deterministicUuid,
  getRowArray,
  getRowString,
  hydratePrincipalRef,
  isUuid,
  mapBenchExperimentEventRow,
  mapBenchLatencySpanRow,
  mapBenchTraceRow,
  mapWorkspaceTuningOverrideRow,
  parseSupabaseVector,
  projectScopedRows,
  rowScopeBindingRefusal,
  type ActorRefs,
  type DbRecord,
  type ScopeRefs,
  type SupabaseResult
} from "./supabase/row-mappers.js";
export {
  buildBenchExperimentEventRow,
  buildBenchLatencySpanRow,
  buildBenchTraceRow,
  buildWarRoomEventRow,
  buildWorkspaceTuningOverrideRow,
  hydratePrincipalRef,
  mapBenchExperimentEventRow,
  mapBenchLatencySpanRow,
  mapBenchTraceRow,
  mapWorkspaceTuningOverrideRow,
  parseSupabaseVector
} from "./supabase/row-mappers.js";
import {

  createRetrievalEmbeddingProvider,
  documentWriteEmbeddingBudgetTokens,
  opportunisticRetrievalRepairLimit,
  planRetrievalEmbeddingTokenBudget,
  vectorValue
} from "./supabase/retrieval-embeddings.js";
export {
  createRetrievalEmbeddingProvider,
  documentWriteEmbeddingBudgetTokens,
  planRetrievalEmbeddingTokenBudget
} from "./supabase/retrieval-embeddings.js";
import { appendCoachSuppression as appendCoachSuppressionImpl } from "./supabase/repositories/coach-suppressions.js";
import { appendContextSource as appendContextSourceImpl } from "./supabase/repositories/context-sources.js";
import {
  appendHarnessProfile as appendHarnessProfileImpl,
  mapHarnessProfileRow as mapHarnessProfileRowImpl
} from "./supabase/repositories/harness-profiles.js";
import {
  appendHookEvent as appendHookEventImpl,
  mapHookEventRow as mapHookEventRowImpl
} from "./supabase/repositories/hook-events.js";
import {
  appendPolicyBundle as appendPolicyBundleImpl,
  appendToolTrustPreset as appendToolTrustPresetImpl,
  setPolicyBundleStatus as setPolicyBundleStatusImpl,
  upsertPolicyRule as upsertPolicyRuleImpl
} from "./supabase/repositories/policy.js";
import {
  appendScratchpadNote as appendScratchpadNoteImpl,
  findCorrelationPartnerId as findCorrelationPartnerIdImpl,
  intakeScratchpadNote as intakeScratchpadNoteImpl
} from "./supabase/repositories/scratchpad.js";
import { appendToolEnrichmentFeedback as appendToolEnrichmentFeedbackImpl } from "./supabase/repositories/tool-enrichment.js";
import { appendWorklogEntry as appendWorklogEntryImpl } from "./supabase/repositories/worklog.js";
import { appendWorkspaceSetupStep as appendWorkspaceSetupStepImpl } from "./supabase/repositories/workspace-setup.js";
import { appendMetricSnapshot as appendMetricSnapshotImpl, countLedgerWindow as countLedgerWindowImpl } from "./supabase/repositories/metric-snapshots.js";
import {
  appendContextExposures as appendContextExposuresImpl,
  patchContextExposures as patchContextExposuresImpl
} from "./supabase/repositories/context-exposures.js";
import {
  consumeJoinInvitation as consumeJoinInvitationImpl,
  listJoinInvitations as listJoinInvitationsImpl,
  mintJoinInvitation as mintJoinInvitationImpl,
  revokeJoinInvitation as revokeJoinInvitationImpl
} from "./supabase/repositories/join-invitations.js";
import {
  appendActor as appendActorImpl,
  appendOwnerApiKey as appendOwnerApiKeyImpl,
  appendProject as appendProjectImpl,
  appendWorkspace as appendWorkspaceImpl,
  appendWorkspaceMember as appendWorkspaceMemberImpl,
  mapActorRow as mapActorRowImpl,
  updateOwnerApiKey as updateOwnerApiKeyImpl,
  updateWorkspaceSettings as updateWorkspaceSettingsImpl,
  updateWorkspaceMember as updateWorkspaceMemberImpl
} from "./supabase/repositories/workspace.js";
import {
  appendCompactionArtifact as appendCompactionArtifactImpl,
  appendToolInvocationAttempt as appendToolInvocationAttemptImpl,
  appendToolInvocationOutboxRecord as appendToolInvocationOutboxRecordImpl,
  assertDurableSessionBinding,
  mapCompactionArtifactRow as mapCompactionArtifactRowImpl,
  mapToolInvocationOutboxRow as mapToolInvocationOutboxRowImpl,
  setActorScopeIntentState as setActorScopeIntentStateImpl,
  setSessionIntentState as setSessionIntentStateImpl
} from "./supabase/repositories/misc-leaves-2.js";
import {
  appendDocument as appendDocumentImpl,
  appendDocumentChunk as appendDocumentChunkImpl,
  appendDocumentIndexJob as appendDocumentIndexJobImpl,
  appendDocumentRevision as appendDocumentRevisionImpl,
  appendDocumentWithNullRevisionPointer as appendDocumentWithNullRevisionPointerImpl,
  persistDocumentIndexJob as persistDocumentIndexJobImpl
} from "./supabase/repositories/documents.js";
import {
  appendGoalProfile as appendGoalProfileImpl,
  appendGoalResourceLink as appendGoalResourceLinkImpl
} from "./supabase/repositories/goals.js";
import {
  appendDataset as appendDatasetImpl,
  appendDatasetIngest as appendDatasetIngestImpl,
  appendDatasetRow as appendDatasetRowImpl
} from "./supabase/repositories/datasets.js";
import {
  appendOperation as appendOperationImpl,
  appendOperationDatasetLink as appendOperationDatasetLinkImpl,
  appendOperationCycle as appendOperationCycleImpl,
  mapOperationCycleRow as mapOperationCycleRowImpl
} from "./supabase/repositories/operations.js";
import {
  appendReceipt as appendReceiptImpl,
  appendRetrievalReceipt as appendRetrievalReceiptImpl,
  appendRetrievalUsage as appendRetrievalUsageImpl,
  ensureReceiptsLoaded as ensureReceiptsLoadedImpl,
  ensureReceiptLoadedByIdempotencyKey as ensureReceiptLoadedByIdempotencyKeyImpl,
  ensureScopedReceiptLoadedById as ensureScopedReceiptLoadedByIdImpl,
  ensureToolCatalogReconcileAttemptsLoadedByHash as ensureToolCatalogReconcileAttemptsLoadedByHashImpl,
  mapReceiptRow as mapReceiptRowImpl
} from "./supabase/repositories/receipts.js";
import {
  appendForgeActionEvent as appendForgeActionEventImpl,
  appendSkillAttributionEvent as appendSkillAttributionEventImpl,
  appendHealthScoreSnapshot as appendHealthScoreSnapshotImpl,
  appendSkillCandidate as appendSkillCandidateImpl,
  appendSkillForgeCluster as appendSkillForgeClusterImpl,
  compareAndSetSkillForgeCluster as compareAndSetSkillForgeClusterImpl,
  appendSkillForgeFeedback as appendSkillForgeFeedbackImpl,
  appendSkillForgeObservation as appendSkillForgeObservationImpl,
  appendSkillImprovement as appendSkillImprovementImpl,
  appendSkillOutcomeEvent as appendSkillOutcomeEventImpl,
  countSkillRatingsSince as countSkillRatingsSinceImpl,
  appendSkillTombstone as appendSkillTombstoneImpl,
  appendSkillUsage as appendSkillUsageImpl,
  mapSkillForgeObservationRow,
  mapSkillRow,
  SKILL_BODY_SELECT_COLUMNS,
  SKILL_LIST_SELECT_COLUMNS,
  searchSkillsByEmbedding as searchSkillsByEmbeddingImpl,
  upsertSkillSyncState as upsertSkillSyncStateImpl
} from "./supabase/repositories/skills.js";
import { persistHookCloseoutAtomic as persistHookCloseoutAtomicImpl } from "./supabase/repositories/hook-closeout.js";
import { searchSkillCandidatesByEmbedding } from "./skill-forge/retrieval.js";
import type {
  ReadAgentIdentityInput,
  ReadSeatProfileInput,
  ScratchpadIntakeRequest,
  ScratchpadIntakeResult,
  SearchSkillsByEmbeddingInput
} from "./contracts/repositories.js";
import {
  appendAgentTemplate as appendAgentTemplateImpl,
  appendAgentTemplateInstall as appendAgentTemplateInstallImpl,
  appendAgentTemplateVersion as appendAgentTemplateVersionImpl,
  appendRecipe as appendRecipeImpl,
  appendRecipeRunPlan as appendRecipeRunPlanImpl,
  appendRecipeVersion as appendRecipeVersionImpl,
  mapAgentTemplateInstallRow,
  persistAgentTemplate as persistAgentTemplateImpl,
  persistAgentTemplateVersion as persistAgentTemplateVersionImpl,
  persistRecipe as persistRecipeImpl,
  persistRecipeVersion as persistRecipeVersionImpl
} from "./supabase/repositories/recipes.js";
import {
  appendWorkflowSchedule as appendWorkflowScheduleImpl,
  appendWorkflowTask as appendWorkflowTaskImpl,
  mapWorkflowScheduleRow as mapWorkflowScheduleRowImpl,
  mapWorkflowTaskRow as mapWorkflowTaskRowImpl
} from "./supabase/repositories/workflow-tasks.js";
import {
  listAgentHeartbeats as listAgentHeartbeatsImpl,
  mapAgentHeartbeatRow as mapAgentHeartbeatRowImpl,
  upsertAgentHeartbeat as upsertAgentHeartbeatImpl
} from "./supabase/repositories/agent-heartbeats.js";
export { mapAgentHeartbeatRow, persistAgentHeartbeat } from "./supabase/repositories/agent-heartbeats.js";
import {
  appendInboundEvent as appendInboundEventImpl,
  appendTriggerRegistration as appendTriggerRegistrationImpl,
  mapInboundEventRow as mapInboundEventRowImpl
} from "./supabase/repositories/triggers.js";
export { appendCoachSuppression, persistCoachSuppression } from "./supabase/repositories/coach-suppressions.js";
export { appendContextSource, persistContextSource } from "./supabase/repositories/context-sources.js";
export { appendHarnessProfile, persistHarnessProfile } from "./supabase/repositories/harness-profiles.js";
export { appendHookEvent, mapHookEventRow, persistHookEvent } from "./supabase/repositories/hook-events.js";
export { appendToolTrustPreset, persistToolTrustPreset } from "./supabase/repositories/policy.js";
export {
  appendScratchpadNote,
  intakeScratchpadNote,
  persistScratchpadNote
} from "./supabase/repositories/scratchpad.js";
export {
  SCRATCHPAD_METADATA_REPAIR_REQUIRED_CODE,
  ScratchpadMetadataRepairRequiredError,
  ScratchpadSupabaseRpcError
} from "./supabase/repositories/scratchpad-cas.js";
export { appendToolEnrichmentFeedback, persistToolEnrichmentFeedback } from "./supabase/repositories/tool-enrichment.js";
export { appendWorklogEntry, mapWorklogEntryRow, persistWorklogEntry } from "./supabase/repositories/worklog.js";
export { appendWorkspaceSetupStep, persistWorkspaceSetupStep } from "./supabase/repositories/workspace-setup.js";
export {
  appendActor,
  appendOwnerApiKey,
  appendProject,
  appendWorkspace,
  appendWorkspaceMember,
  mapActorRow,
  persistActor,
  persistOwnerApiKey,
  persistProject,
  persistWorkspace,
  persistWorkspaceMember,
  updateOwnerApiKey,
  updateWorkspaceSettings,
  updateWorkspaceMember
} from "./supabase/repositories/workspace.js";
export {
  appendCompactionArtifact,
  appendToolInvocationAttempt,
  appendToolInvocationOutboxRecord,
  mapCompactionArtifactRow,
  mapToolInvocationOutboxRow,
  persistActorScopeIntentState,
  persistCompactionArtifact,
  persistSessionIntentState,
  persistToolInvocationAttempt,
  persistToolInvocationOutboxRecord,
  setActorScopeIntentState,
  setSessionIntentState
} from "./supabase/repositories/misc-leaves-2.js";
export {
  appendDocument,
  appendDocumentChunk,
  appendDocumentIndexJob,
  appendDocumentRevision,
  appendDocumentWithNullRevisionPointer,
  mapDocumentChunkRow,
  mapDocumentIndexJobRow,
  mapDocumentRevisionRow,
  mapDocumentRow,
  persistDocument,
  persistDocumentChunk,
  persistDocumentIndexJob,
  persistDocumentRevision
} from "./supabase/repositories/documents.js";
export {
  appendGoalProfile,
  appendGoalResourceLink,
  mapGoalProfileRow,
  mapGoalResourceLinkRow,
  persistGoalProfile,
  persistGoalResourceLink
} from "./supabase/repositories/goals.js";
export {
  appendDataset,
  appendDatasetIngest,
  appendDatasetRow,
  mapDatasetRow,
  mapDatasetIngestRow,
  mapDatasetRowRow,
  persistDataset,
  persistDatasetIngest,
  persistDatasetRow
} from "./supabase/repositories/datasets.js";
export {
  appendOperation,
  appendOperationDatasetLink,
  appendOperationCycle,
  mapOperationRow,
  mapOperationDatasetLinkRow,
  mapOperationCycleRow,
  persistOperation,
  persistOperationDatasetLink,
  persistOperationCycle
} from "./supabase/repositories/operations.js";
export {
  appendReceipt,
  appendRetrievalReceipt,
  appendRetrievalUsage,
  mapReceiptRow,
  mutateReceipt,
  persistReceipt,
  persistRetrievalReceipt,
  persistRetrievalUsage
} from "./supabase/repositories/receipts.js";
export {
  appendForgeActionEvent,
  appendSkillAttributionEvent,
  appendHealthScoreSnapshot,
  appendSkillCandidate,
  appendSkillForgeCluster,
  appendSkillForgeFeedback,
  appendSkillForgeObservation,
  appendSkillImprovement,
  appendSkillOutcomeEvent,
  appendSkillTombstone,
  appendSkillUsage,
  mapSkillImprovementRow,
  mapForgeActionEventRow,
  mapSkillRow,
  mapSkillSyncStateRow,
  mapSkillTombstoneRow,
  persistHealthScoreSnapshot,
  persistForgeActionEvent,
  persistSkillAttributionEvent,
  persistSkill,
  persistSkillForgeCluster,
  persistSkillForgeFeedback,
  persistSkillForgeObservation,
  persistSkillImprovement,
  persistSkillOutcomeEvent,
  persistSkillSyncState,
  persistSkillTombstone,
  persistSkillUsage,
  upsertSkillSyncState
} from "./supabase/repositories/skills.js";
export {
  appendAgentTemplate,
  appendAgentTemplateInstall,
  appendAgentTemplateVersion,
  appendRecipe,
  appendRecipeRunPlan,
  appendRecipeVersion,
  mapAgentTemplateInstallRow,
  mapAgentTemplateRow,
  mapAgentTemplateVersionRow,
  mapRecipeRow,
  mapRecipeRunPlanRow,
  mapRecipeVersionRow,
  persistAgentTemplate,
  persistAgentTemplateInstall,
  persistAgentTemplateVersion,
  persistRecipe,
  persistRecipeRunPlan,
  persistRecipeVersion
} from "./supabase/repositories/recipes.js";
export {
  appendWorkflowSchedule,
  appendWorkflowTask,
  mapWorkflowScheduleRow,
  mapWorkflowTaskRow,
  persistWorkflowSchedule,
  persistWorkflowTask
} from "./supabase/repositories/workflow-tasks.js";
export {
  appendInboundEvent,
  appendTriggerRegistration,
  mapInboundEventRow,
  persistInboundEvent,
  persistTriggerRegistration
} from "./supabase/repositories/triggers.js";
import {
  appendResourceVersion as appendResourceVersionImpl,
  ensureResourceVersionsLoaded as ensureResourceVersionsLoadedImpl,
  listResourceVersionHistory as listResourceVersionHistoryImpl,
  persistCheckpoint as persistCheckpointImpl,
  persistResourceVersion as persistResourceVersionImpl
} from "./supabase/repositories/versioning.js";
export {
  appendResourceVersion,
  ensureResourceVersionsLoaded,
  listResourceVersionHistory,
  mapVersionRow,
  persistCheckpoint,
  persistResourceVersion
} from "./supabase/repositories/versioning.js";
import {
  appendRun as appendRunImpl,
  appendRunEvent as appendRunEventImpl
} from "./supabase/repositories/runs.js";
export {
  appendRun,
  appendRunEvent,
  mapRunEventRow,
  mapRunRow,
  mutateRun,
  mutateRunEvent,
  persistRun,
  persistRunEvent
} from "./supabase/repositories/runs.js";
import {
  appendDelegationMessage as appendDelegationMessageImpl,
  appendDelegationRecord as appendDelegationRecordImpl,
  mapDelegationRecordRow as mapDelegationRecordRowImpl,
  readDelegationMessagePoint as readDelegationMessagePointImpl
} from "./supabase/repositories/delegation.js";
export {
  appendDelegationMessage,
  appendDelegationRecord,
  mapDelegationMessageRow,
  mapDelegationRecordRow,
  persistDelegationMessage,
  persistDelegationRecord
} from "./supabase/repositories/delegation.js";
import {
  appendWarRoomEvent as appendWarRoomEventImpl,
  appendWorkflowLiveItem as appendWorkflowLiveItemImpl
} from "./supabase/repositories/war-room.js";
export {
  appendWarRoomEvent,
  appendWorkflowLiveItem,
  persistWarRoomEvent,
  persistWorkflowLiveItem
} from "./supabase/repositories/war-room.js";
import {
  appendApproval as appendApprovalImpl,
  consumeApproval as consumeApprovalImpl,
  persistApproval as persistApprovalImpl,
  releaseApprovalConsumption as releaseApprovalConsumptionImpl,
  releaseApprovalConsumptionReservation as releaseApprovalConsumptionReservationImpl,
  reserveApprovalConsumption as reserveApprovalConsumptionImpl
} from "./supabase/repositories/approvals.js";
export {
  appendApproval,
  mapApprovalRow,
  mutateApproval,
  persistApproval,
  persistApprovalConsumption,
  releaseApprovalConsumption,
  releaseApprovalConsumptionReservation,
  reserveApprovalConsumption
} from "./supabase/repositories/approvals.js";
import { appendPolicyDecisionEvent as appendPolicyDecisionEventImpl } from "./supabase/repositories/policy.js";
export {
  appendPolicyDecisionEvent,
  appendPolicyBundle,
  mapPolicyDecisionEventRow,
  persistPolicyBundle,
  persistPolicyDecisionEvent,
  persistPolicyRule,
  setPolicyBundleStatus,
  upsertPolicyRule
} from "./supabase/repositories/policy.js";
import {
  appendOwnerElevationGrant as appendOwnerElevationGrantImpl
} from "./supabase/repositories/owner-elevation.js";
export {
  appendOwnerElevationGrant,
  persistOwnerElevationGrant
} from "./supabase/repositories/owner-elevation.js";
import {
  appendEncryptedPayload as appendEncryptedPayloadImpl,
  appendKeyRecord as appendKeyRecordImpl,
  deleteEncryptedPayload as deleteEncryptedPayloadImpl,
  deleteKeyRecord as deleteKeyRecordImpl,
  replaceEncryptedPayload as replaceEncryptedPayloadImpl
} from "./supabase/repositories/secrets.js";
export {
  appendEncryptedPayload,
  appendKeyRecord,
  deleteEncryptedPayload,
  deleteKeyRecord,
  deletePersistedEncryptedPayload,
  deletePersistedKeyRecord,
  persistEncryptedPayload,
  persistKeyRecord,
  replaceEncryptedPayload
} from "./supabase/repositories/secrets.js";
import {
  appendFact as appendFactImpl,
  appendMemory as appendMemoryImpl,
  persistMemoryOffloadCandidate as persistMemoryOffloadCandidateImpl,
  persistMemoryProviderConnection as persistMemoryProviderConnectionImpl
} from "./supabase/repositories/memory.js";
export {
  appendFact,
  appendMemory,
  persistFact,
  persistMemory,
  persistMemoryOffloadCandidate,
  persistMemoryProviderConnection
} from "./supabase/repositories/memory.js";
import {
  appendSeatTemplate as appendSeatTemplateImpl,
  appendSoulEvent as appendSoulEventImpl,
  appendSoulProfile as appendSoulProfileImpl,
  persistAgentRegistration as persistAgentRegistrationImpl,
  persistSeatProfile as persistSeatProfileImpl,
  persistSeatProfileEvent as persistSeatProfileEventImpl,
  persistSoulEvent as persistSoulEventImpl,
  persistSoulProfile as persistSoulProfileImpl,
  mapSeatProfileRow
} from "./supabase/repositories/crew-souls.js";
export {
  appendSeatTemplate,
  appendSoulEvent,
  appendSoulProfile,
  mapRegistrationRow,
  mapSeatEventRow,
  mapSeatProfileRow,
  mapSeatTemplateRow,
  mapSoulEventRow,
  mapSoulProfileRow,
  persistAgentRegistration,
  persistSeatProfile,
  persistSeatProfileEvent,
  persistSeatTemplate,
  persistSoulEvent,
  persistSoulProfile
} from "./supabase/repositories/crew-souls.js";
import {
  appendHandoff as appendHandoffImpl,
  appendResourceContributor as appendResourceContributorImpl,
  appendResourceCrew as appendResourceCrewImpl,
  appendResourceCrewMember as appendResourceCrewMemberImpl,
  appendResourceMarking as appendResourceMarkingImpl,
  appendResourcePromotion as appendResourcePromotionImpl,
  appendResourceShareGrant as appendResourceShareGrantImpl,
  markHandoffLoaded as markHandoffLoadedImpl
} from "./supabase/repositories/sharing.js";
export {
  appendHandoff,
  appendResourceContributor,
  appendResourceCrew,
  appendResourceCrewMember,
  appendResourceMarking,
  appendResourcePromotion,
  appendResourceShareGrant,
  mapHandoffRow,
  markHandoffLoaded,
  persistHandoff,
  persistResourceContributor,
  persistResourceCrew,
  persistResourceCrewMember,
  persistResourceMarking,
  persistResourcePromotion,
  persistResourceShareGrant,
  shareGrantResourceIdForDb
} from "./supabase/repositories/sharing.js";
import {
  appendAcpCapabilitySnapshot as appendAcpCapabilitySnapshotImpl,
  appendAcpSession as appendAcpSessionImpl,
  appendTool as appendToolImpl,
  compareAndApplyToolCatalogReconcile as compareAndApplyToolCatalogReconcileImpl,
  persistExtensionInstall as persistExtensionInstallImpl,
  persistIntegrationConnection as persistIntegrationConnectionImpl,
  persistMcpConnection as persistMcpConnectionImpl,
  persistProjectToolBinding as persistProjectToolBindingImpl,
  persistSessionExtensionActivation as persistSessionExtensionActivationImpl,
  persistTool as persistToolImpl
} from "./supabase/repositories/extensions.js";
export {
  appendAcpCapabilitySnapshot,
  appendAcpSession,
  appendTool,
  compareAndApplyToolCatalogReconcile,
  mapExtensionCatalogRow,
  mapExtensionInstallRow,
  mapProjectToolBindingRow,
  mapSessionExtensionActivationRow,
  mapToolRow,
  persistAcpCapabilitySnapshot,
  persistAcpSession,
  persistExtensionInstall,
  persistIntegrationConnection,
  persistMcpConnection,
  persistProjectToolBinding,
  persistSessionExtensionActivation,
  persistTool
} from "./supabase/repositories/extensions.js";
import { createGoalProfile, linkResourceToGoal, updateGoalProfile, unlinkResourceFromGoal } from "./goals.js";
import {
  createDataset,
  ingestDatasetRows,
  queryDataset as queryDatasetCore,
  resolveDataset,
  updateDataset,
  voidDatasetIngest
} from "./datasets.js";
import {
  abandonOperationCycleOnStore,
  assertOperationCycleOpenable,
  assertOperationWriteAccess,
  closeOperationCycleOnStore,
  compileOperationBrief,
  computeOperationCycleWindow,
  createOperation,
  linkOperationDataset,
  materializeOperationCycleOnStore,
  openCycleForOperation,
  openOperationCycleOnStore,
  resolveOperation,
  setOperationStatus,
  updateOperation,
  type OpenOperationCycleInput,
  type OpenOperationCycleResult
} from "./operations.js";
import { createCoachSuppression } from "./coach-suppression.js";
import { createScratchpadNote, resolveScratchpadNote } from "./scratchpad.js";
import { createWorklogEntry, settleWorklogReceipt } from "./worklog.js";
import {
  advanceWorkspaceSetupStep,
  type AdvanceWorkspaceSetupStepStoreInput
} from "./setup-progress.js";
import { readActorScopeIntent, storedSessionIntentFromValue } from "./session-intent.js";
import {
  applyMem0ImportPlan,
  assertMem0ImportApplyAuthorized,
  bootstrapMem0Agent,
  createMem0OffloadCandidate,
  planMem0Import,
  type Mem0ImportResult,
  type Mem0ImportStoreInput
} from "./mem0.js";
import {
  importRecipeOnStore,
  planRecipeRunOnStore,
  validateRecipeManifest,
  type RecipeImportInput,
  type RecipeImportResult,
  type RecipePlanRunInput,
  type RecipePlanRunResult,
  type RecipeValidationResult
} from "./recipes.js";
import {
  currentAgentTemplateVersion,
  importAgentTemplateOnStore,
  installAgentTemplateOnStore,
  planAgentTemplateInstallOnStore,
  resolveAgentTemplate,
  uninstallAgentTemplateOnStore,
  type AgentTemplateImportInput,
  type AgentTemplateImportResult,
  type AgentTemplateInstallInput,
  type AgentTemplateInstallPlan,
  type AgentTemplateInstallResult,
  type AgentTemplatePlanInstallInput,
  type AgentTemplateUninstallInput,
  type AgentTemplateUninstallResult
} from "./agent-templates.js";
import {
  createCompactionArtifactOnStore,
  type CompactionArtifactResult,
  type CreateCompactionArtifactInput
} from "./compaction-artifacts.js";
import {
  DELEGATE_TASK_MAX_GENERATION,
  delegateTaskGenerationCapError,
  delegateTaskGenerationFamilyEntries,
  delegateTaskStoredGeneration,
  delegateBatchOnStore,
  delegateBatchChildrenAtomicallyOnStore,
  delegateTaskOnStore,
  loadSourcesFromDataset,
  parseDelegateTaskGenerationKey,
  readDelegatedTaskFromDataset,
  type DelegateBatchInput,
  type DelegateBatchResult,
  type DelegationEffectOptions,
  type DelegateTaskInput,
  type DelegateTaskResult,
  type LoadSourcesInput,
  type LoadSourcesResult
} from "./delegation.js";
import {
  acknowledgeDelegationGuidanceOnStore,
  answerDelegationQuestionOnStore,
  askDelegationQuestionOnStore,
  expireDelegationQuestionWithDefaultOnStore,
  issueDelegationGuidanceOnStore,
  listDelegationMessagesFromDataset,
  noteDelegationProgressOnStore,
  readDelegationMessageFromDataset,
  type AcknowledgeDelegationGuidanceInput,
  type AcknowledgeDelegationGuidanceResult,
  type AnswerDelegationQuestionInput,
  type AnswerDelegationQuestionResult,
  type AskDelegationQuestionInput,
  type AskDelegationQuestionResult,
  type ExpireDelegationQuestionInput,
  type ExpireDelegationQuestionResult,
  type IssueDelegationGuidanceInput,
  type IssueDelegationGuidanceResult,
  type ListDelegationMessagesInput,
  type ListDelegationMessagesResult,
  type NoteDelegationProgressInput,
  type NoteDelegationProgressResult,
  type ReadDelegationMessageInput
} from "./delegation-messages.js";
import {
  createWorkflowScheduleOnStore,
  listWorkflowSchedules,
  materializeClaimedWorkflowScheduleRunViaStore,
  pauseWorkflowScheduleOnStore,
  planWorkflowScheduleRun,
  runDueWorkflowSchedulesOnStore,
  runWorkflowScheduleNowOnStore,
  type CreateWorkflowScheduleInput,
  type CreateWorkflowScheduleResult,
  type ListWorkflowSchedulesInput,
  type PauseWorkflowScheduleInput,
  type RunDueWorkflowSchedulesInput,
  type RunDueWorkflowSchedulesResult,
  type RunWorkflowScheduleInput,
  type RunWorkflowScheduleResult
} from "./scheduler.js";
import {
  cancelWorkflowTaskOnStore,
  claimWorkflowTaskOnStore,
  commitWorkflowTaskClaimOnStore,
  completeWorkflowTaskOnStore,
  createWorkflowTaskOnStore,
  joinFanoutOnStore,
  isTerminalWorkflowTaskStatus,
  listWorkflowTasksFromDataset,
  planWorkflowTaskClaim,
  readWorkflowTaskFromDataset,
  repairWorkflowTaskCreationReceipt,
  widenWorkflowTaskLaneClaimsOnStore,
  type CancelWorkflowTaskInput,
  type ClaimWorkflowTaskInput,
  type CompleteWorkflowTaskInput,
  type CreateWorkflowTaskInput,
  type CreateWorkflowTaskResult,
  type JoinFanoutInput,
  type JoinFanoutResult,
  type ListWorkflowTasksInput,
  type ReadWorkflowTaskInput,
  type WidenWorkflowTaskLaneClaimsInput
} from "./workflow-runs.js";
import {
  createAcpDescriptorOnStore,
  createAcpSessionOnStore,
  invokeAcpToolOnStore,
  type AcpDescriptorResult,
  type AcpSessionResult,
  type AcpToolInvocationResult,
  type CreateAcpDescriptorInput,
  type CreateAcpSessionInput,
  type InvokeAcpToolInput
} from "./acp.js";
import {
  activateWorkspaceMember,
  changeWorkspaceMemberRole,
  disableWorkspaceMember,
  inviteWorkspaceMember
} from "./members.js";

type StoreInviteWorkspaceMemberInput = Omit<Parameters<typeof inviteWorkspaceMember>[0], "dataset">;
type StoreActivateWorkspaceMemberInput = Omit<Parameters<typeof activateWorkspaceMember>[0], "dataset">;
type StoreChangeWorkspaceMemberRoleInput = Omit<Parameters<typeof changeWorkspaceMemberRole>[0], "dataset">;
type StoreDisableWorkspaceMemberInput = Omit<Parameters<typeof disableWorkspaceMember>[0], "dataset">;
import { buildReceiptSafeSummary, createReceipt, sha256, type ReceiptVoidOnFailureInput } from "./receipt.js";
import { createToolTrustPreset, type ToolTrustPresetInput, type ToolTrustPresetPlan } from "./trust-presets.js";
import {
  applyModeOnStore,
  clearModeOnStore,
  type ApplyModeInput,
  type ApplyModeResult,
  type ClearModeInput,
  type ClearModeResult
} from "./modes.js";
import { createDiagnosticsBundleOnStore, type DiagnosticsBundleInput, type DiagnosticsBundleResult } from "./diagnostics.js";
import { buildPolicyTimeline, type PolicyTimelineInput } from "./policy-timeline.js";
import {
  buildHybridRetrievalViewerArgs,
  classifyRetrievalQuery,
  extractSlugAnchor,
  type HybridRetrievalSqlRow
} from "./retrieval.js";
import { addAgentSkill, enableConnector, registerMcpConnection, setWorkspaceHostExecution, type ConnectorEnablement, type SelfServiceResult, type SetWorkspaceHostExecutionResult } from "./self-service.js";
import { mergeSkills as mergeSkillsCore } from "./skills-merge.js";
import {
  activateSessionExtension as activateSessionExtensionCore,
  bindExtensionToolToProject as bindExtensionToolToProjectCore,
  disableExtensionInstall as disableExtensionInstallCore,
  installExtension as installExtensionCore,
  type ExtensionActivationResource,
  type ExtensionBindingResource,
  type ExtensionDisableResource,
  type ExtensionMutationResult
} from "./extensions.js";
import {
  addResourceCrewMemberOnStore,
  approveResourcePromotionOnStore,
  autoMarkSeatPrivateOnStore,
  breakGlassReadResourceOnStore,
  createResourceCrewOnStore,
  grantResourceShareOnStore,
  markResourceAudienceOnStore,
  promoteResourceOnStore,
  recordSkillContributionOnStore,
  resolveResourceViewer,
  resolveResourceViewerByOwner,
  rehomeOffboardedSeatBindingsOnStore,
  revokeResourceShareOnStore,
  type AddResourceCrewMemberInput,
  type ApproveResourcePromotionInput,
  type BreakGlassReadResourceInput,
  type BreakGlassReadResourceResult,
  type CreateResourceCrewInput,
  type GrantResourceShareInput,
  type MarkResourceAudienceInput,
  type PromoteResourceInput,
  type PromoteResourceResult,
  type RecordSkillContributionResult,
  type RecordSkillContributionStoreInput,
  type RevokeResourceShareInput,
} from "./sharing.js";
import {
  grantOwnerElevationOnStore,
  listOwnerElevationGrants as listOwnerElevationGrantsFromDataset,
  resolveOwnerElevation as resolveOwnerElevationFromDataset,
  revokeOwnerElevationOnStore,
  type GrantOwnerElevationInput,
  type ResolvedOwnerElevation,
  type RevokeOwnerElevationOnStoreInput
} from "./owner-elevation.js";
import {
  createProjectWithElevationOnStore,
  renameProjectWithElevationOnStore,
  type CreateProjectWithElevationInput,
  type RenameProjectWithElevationInput
} from "./owner-operations.js";
import {
  emitWarRoomEventOnStore,
  type EmitWarRoomEventInput,
  type EmitWarRoomEventResult
} from "./war-room.js";
import { fanoutRunLifecycleAdmission } from "./workflow-runs.js";
import {
  buildRunTimeline,
  runEventKinds,
  cancelRunOnStore,
  failRunOnStore,
  finishRunOnStore,
  listRunEventsFromDataset,
  listRunsFromDataset,
  recordRunEventOnStore,
  startRunOnStore,
  type RunLifecycleAdmission,
  type AppendRunEventInput,
  type CancelRunInput,
  type FailRunInput,
  type FinishRunInput,
  type ListRunEventsInput,
  type ListRunsInput,
  type RunLifecycleResult,
  type RunTimeline,
  type StartRunInput
} from "./run-events.js";
import { createSoulProfile, recordSoulEvolutionEvent } from "./soul.js";
import {
  inboundEventDiagnosticReceiptIds,
  recordInboundEventAndDispatchOnStore,
  reconcileInboundDispatchResult,
  recordInboundEventOnStore,
  recordInboundEventDispatchInterruptionOnStore,
  registerTriggerOnStore,
  type CreateTriggerRegistrationInput,
  type RecordInboundEventAndDispatchInput,
  type RecordInboundEventAndDispatchResult,
  type RecordInboundEventInput,
  type RecordInboundEventOnStoreResult,
  type RegisterTriggerOnStoreResult
} from "./triggers.js";
import { createFeatureCheckpoint, createResourceVersion } from "./versioning.js";
import {
  knobNumber,
  resolveWorkspaceTuning,
  type HubTuning,
  type ActivateWorkspaceTuningOverrideInput,
  type ListWorkspaceTuningOverridesInput,
  type ProposeWorkspaceTuningOverrideInput,
  type WorkspaceTuningOverrideRecord
} from "./tuning/index.js";
import type { ConfirmMemoryOffloadStoreInput, ConfirmMemoryOffloadStoreResult, DecideApprovalStoreInput, EnsureDocumentEmbeddingsInput, EnsureDocumentEmbeddingsResult, HubStore, MemoryStoreInput } from "./store.js";
import { StoreHydrationError, hubStoreHydrationFacetNames, contextReadHydrationOptions, resolveContextReadRequirementsForInput, resolveContextReadTuning, enforceContextReadRequirements, getDatasetHydrationDiagnostics, setDatasetHydrationDiagnostics, setDatasetHydrationFailureDiagnostics, tableFromSelectError, type HubStoreHydrationFacetName, type RuntimeHydrationReadStatus } from "./store/hydration.js";
import { acquireHydrateMachineSlot, hydrationBudgetAfterSlotWait } from "./supabase/hydrate-politeness.js";
import type {
  AgentEnrollmentResult,
  ClaimAgentInput,
  ClaimAgentResult,
  EnrollAgentInput,
  ReissueClaimCodeInput,
  ReissueClaimCodeResult,
  ResolvedAgentEnrollment,
  RevokeAgentEnrollmentInput
} from "./agent-enrollment.js";
import { deriveObservedActorEnrollment } from "./agent-enrollment.js";
import type { ListAgentHeartbeatsInput } from "./agent-heartbeats.js";
import type {
  AgentEnrollment,
  AgentHeartbeat,
  AcpCapabilitySnapshot,
  AcpSession,
  AgentHandoff,
  AgentHarnessProfile,
  AgentRegistration,
  AgentSession,
  AgentSessionIntentState,
  AgentSurface,
  ActorScopeIntentState,
  AgentTemplate,
  AgentTemplateInstall,
  AgentTemplateVersion,
  ContextBundle,
  ContextBundleInput,
  ContextSource,
  CoachSuppression,
  ScratchpadNote,
  WorkspaceSetupStep,
  ToolInvocationOutboxRecord,
  DocumentChunk,
  DocumentIndexJob,
  DocumentRecord,
  DocumentRevision,
  EncryptedPayload,
  FeatureCheckpoint,
  GoalProfile,
  GoalResourceLink,
  DatasetRecord,
  DatasetIngestRecord,
  DatasetRowRecord,
  DatasetQueryRequest,
  DatasetQueryResult,
  OperationRecord,
  OperationDatasetLink,
  OperationCycleRecord,
  HealthScoreSnapshot,
  HookEventRecord,
  HubActor,
  HubDataset,
  InboundEventRecord,
  IntegrationConnection,
  FactRecord,
  CapabilityRecipe,
  CapabilityRecipeVersion,
  CompactionArtifact,
  DelegationMessage,
  DelegationRecord,
  MemoryOffloadCandidate,
  MemoryProviderConnection,
  MemoryRecord,
  ReconcileMemoryProposal,
  ReconcileMemoryResult,
  ReconcileMemoryTrustedBinding,
  McpConnection,
  KeyRecord,
  OwnerApiKeyRecord,
  PolicyDecisionEvent,
  PolicyTimeline,
  Project,
  ResourceContributor,
  ResourceCrew,
  ResourceCrewMember,
  OwnerElevationGrant,
  ResourceMarking,
  ResourcePromotion,
  ResourceShareGrant,
  ResourceVersionRecord,
  RetrievalReceipt,
  RetrievalUsageRecord,
  ProjectToolBinding,
  RecipeRunPlan,
  RunEventRecord,
  RunRecord,
  SeatProfile,
  SeatProfileEvolutionEvent,
  SeatTemplate,
  ShareableResourceKind,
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
  ToolEnrichmentFeedback,
  ToolTrustPreset,
  SessionExtensionActivation,
  SoulEvolutionEvent,
  SoulProfile,
  ToolCallReceipt,
  ToolCatalogEntry,
  ToolInvocationAttemptRecord,
  TriggerRegistration,
  UUID,
  WarRoomEvent,
  WorklogEntry,
  WorkflowSchedule,
  WorkflowTask,
  WorkflowLiveItem,
  Workspace,
  WorkspaceSettingsPatch,
  WorkspaceExtensionInstall,
  WorkspaceMember
} from "./types.js";

interface ScopeCacheEntry {
  value: ScopeRefs;
  expiresAt: number;
}

// Scope resolution is a pure DB lookup (workspace/project refs → ids + owner), independent of any
// store instance's in-memory dataset — so its TTL cache lives per CLIENT, not per store. The web
// app constructs a fresh SupabaseHubStore per request over one process-shared client; an
// instance-level cache was always cold there and every page render re-paid the 1-2 resolve
// queries. Keying by client keeps test stores (each with their own fake client) fully isolated
// while letting per-request production stores share resolutions within the TTL, and makes
// clearScopeCache() on project/member mutations invalidate across all stores on that client.
const scopeCachesByClient = new WeakMap<SupabaseClient, Map<string, ScopeCacheEntry>>();

// Scope resolution fronts EVERY refresh and flush: two tiny primary-key selects that are the
// first casualty of a saturated pool ("workspace resolve failed: TimeoutError" from verbs that
// never touch a heavy facet — 2026-07-10 fleet-load burst). They are idempotent reads on rows
// that change ~never, so short keyed timeouts get one more jittered attempt than facet reads:
// fast-fail + retry spends less time burning the queue than one long blocked request.
export const SCOPE_RESOLVE_RETRY = { retries: 4, baseMs: 500 } as const;
const WORKFLOW_TASK_NON_TERMINAL_STATUSES = ["waiting_agent", "waiting_approval", "running"];
const WORKFLOW_TASK_TERMINAL_STATUSES = ["blocked", "cancelled", "succeeded", "failed"];


function createKeyedTimeoutAbort(timeoutMs: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  }, timeoutMs);
  timer.unref?.();
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

export function isFullSupabaseRefresh(sections: SupabaseRefreshSectionName[] | undefined): boolean {
  const selected = normalizeRefreshSections(sections);
  return !selected || hubStoreHydrationFacetNames.every((section) => shouldRefreshSection(selected, section));
}

function canonicalSkillReadKeys(input: {
  workspaceId: UUID;
  projectId?: UUID;
  requested: string;
  scope?: "global" | "project";
}): string[] {
  const slug = slugifySkillName(input.requested);
  if (!slug) return [];
  const globalKey = `${input.workspaceId}:global:${slug}`;
  if (!input.projectId || input.scope === "global") return [globalKey];
  const projectKey = `${input.workspaceId}:${input.projectId}:${slug}`;
  return input.scope === "project" ? [projectKey] : [projectKey, globalKey];
}

function mergeSkillRowsById(windowRows: DbRecord[], exactRows: DbRecord[]): DbRecord[] {
  const byId = new Map(windowRows.map((row) => [String(row.id), row]));
  for (const row of exactRows) byId.set(String(row.id), row);
  return [...byId.values()];
}

function collapseSkillCandidatesForRead(candidates: SkillCandidate[]): SkillCandidate[] {
  const byCanonicalKey = new Map<string, SkillCandidate>();
  for (const candidate of candidates) {
    const key = candidate.canonicalKey?.trim().toLowerCase() ||
      `${candidate.workspaceId}:${candidate.projectId ?? "global"}:${slugifySkillName(candidate.name)}`;
    const current = byCanonicalKey.get(key);
    if (!current || skillStatusReadRank(candidate.status) < skillStatusReadRank(current.status)) {
      byCanonicalKey.set(key, candidate);
    }
  }
  return [...byCanonicalKey.values()];
}

function preferredExactSkillCandidate(candidates: SkillCandidate[], projectId?: UUID): SkillCandidate | undefined {
  let preferred: SkillCandidate | undefined;
  for (const candidate of candidates) {
    if (!preferred) {
      preferred = candidate;
      continue;
    }
    const candidateHistorical = skillStatusReadRank(candidate.status) === 2 ? 1 : 0;
    const preferredHistorical = skillStatusReadRank(preferred.status) === 2 ? 1 : 0;
    if (candidateHistorical !== preferredHistorical) {
      if (candidateHistorical < preferredHistorical) preferred = candidate;
      continue;
    }
    const candidateScopeRank = projectId && candidate.projectId === projectId ? 0 : 1;
    const preferredScopeRank = projectId && preferred.projectId === projectId ? 0 : 1;
    if (candidateScopeRank !== preferredScopeRank) {
      if (candidateScopeRank < preferredScopeRank) preferred = candidate;
      continue;
    }
    if (skillStatusReadRank(candidate.status) < skillStatusReadRank(preferred.status)) preferred = candidate;
  }
  return preferred;
}

interface SupabaseEnqueueOptions {
  nonFatal?: boolean;
  dependsOn?: number[];
  dependencyLabel?: string;
  origin?: string;
  /** Runs instead of the action when a failed prerequisite makes the write skip, so it can undo its optimistic state. */
  onSkipped?: () => void;
}

interface HookCloseoutWriteCapture {
  writes: Array<{ action: () => Promise<void>; options?: SupabaseEnqueueOptions }>;
}

const HOOK_CLOSEOUT_STATE_BOUNDED_RPC = "read_hook_closeout_state_bounded";

function mapBoundedHookCloseoutState(value: unknown): SessionCloseoutSignals | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const root = value as Record<string, unknown>;
  if (
    root.authoritative !== true
    || typeof root.blockedMarkerPresent !== "boolean"
    || typeof root.satisfiedMarkerPresent !== "boolean"
    || typeof root.ratedOutcomesPresent !== "boolean"
  ) return undefined;
  const rawAttribution = root.receiptSessionAttribution;
  if (!rawAttribution || typeof rawAttribution !== "object" || Array.isArray(rawAttribution)) return undefined;
  const attribution = rawAttribution as Record<string, unknown>;
  if (
    typeof attribution.cap !== "number"
    || !Number.isInteger(attribution.cap)
    || attribution.cap < 1
    || typeof attribution.complete !== "boolean"
    || !Array.isArray(attribution.hookEvents)
    || !Array.isArray(attribution.skillForgeObservations)
    || !Array.isArray(attribution.receipts)
  ) return undefined;
  const cap = Number(attribution.cap);
  if (
    attribution.hookEvents.length > cap
    || attribution.skillForgeObservations.length > cap
    || attribution.receipts.length > cap
  ) return undefined;
  try {
    const hookEvents = attribution.hookEvents.map((row) => mapHookEventRowImpl(row as DbRecord));
    // FU1 (review G1): only a COMPLETE session slice can rule out an earlier repair ask; a
    // truncated one leaves the ask withheld rather than risk asking the same session twice.
    const repairAskedSlugs = attribution.complete
      ? [...new Set(hookEvents.flatMap((event) => {
          const asked = event.metadata?.[SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY];
          return Array.isArray(asked) ? asked.filter((slug): slug is string => typeof slug === "string" && slug.length > 0) : [];
        }))].sort()
      : [];
    return {
      authoritative: true,
      blockedMarkerPresent: root.blockedMarkerPresent,
      satisfiedMarkerPresent: root.satisfiedMarkerPresent,
      ratedOutcomesPresent: root.ratedOutcomesPresent,
      ...(root.testingStageNotePresent === true ? { testingStageNotePresent: true as const } : {}),
      receiptSessionAttribution: {
        cap,
        complete: attribution.complete,
        hookEvents,
        skillForgeObservations: attribution.skillForgeObservations.map((row) => mapSkillForgeObservationRow(row as DbRecord)),
        receipts: attribution.receipts.map((row) => mapReceiptRowImpl(row as DbRecord))
      },
      ...(repairAskedSlugs.length > 0 ? { repairAskedSlugs } : {}),
      ...(attribution.complete ? { repairAskEvidenceComplete: true as const } : {})
    };
  } catch {
    return undefined;
  }
}

export class SupabaseHubStore implements HubStore {
  readonly capabilities: StoreBackendCapabilities = {
    backendKind: "supabase",
    approvalReservationAtomicity: "durable-global-linearizable",
    workflowClaimAtomicity: "durable-global-linearizable",
    triggerDispatchAtomicity: "durable-global-linearizable"
  };

  getSchemaCompatibility(): StoreSchemaCompatibilityReport {
    return supabaseSchemaCompatibility(this.client);
  }

  protected readonly dataset: HubDataset;
  private readonly client: SupabaseClient;
  private readonly pending = new Set<Promise<void>>();
  private readonly idAliases = new Map<string, string>();
  // Binding-scoped cache for session FK parents verified through resolveSessionId. Session ids
  // alone are never cache authorization: sibling projects/actors get distinct verification keys.
  private readonly materializedSessions = new Set<string>();
  private readonly persistedReceiptIds = new Set<string>();
  private readonly persistedWorkflowLiveItemIds = new Set<string>();
  // Synchronous ingress may mutate the optimistic projection before SQL establishes which
  // natural-key row owns a delivery. Only an async hosted adapter may open this guard.
  private readonly hostedInboundAdmission = new AsyncLocalStorage<boolean>();
  // Local completion times of the maintenance JOB, keyed by binding, actor and surface. The sync
  // daemon owns maintenance: a repeat pass inside one process short-circuits here before spending
  // the durable stamp read. Context reads never repair and never consult this map; an explicit
  // health check reads the durable stamp and reports stamp_unreadable when it cannot.
  private readonly retrievalEnsureCompletedAt = new Map<string, number>();
  private readonly seed: HubDataset;
  private readonly retrievalEmbeddingProvider: EmbeddingProvider;
  // SupabaseStoreContext captures dataset by reference; the constructor assigns this.dataset exactly once before ctx creation.
  private readonly ctx!: SupabaseStoreContext;
  private writeTail: Promise<void> = Promise.resolve();
  private readonly writeDrainStorage = new AsyncLocalStorage<AbortSignal | undefined>();
  private writeDrainController = new AbortController();
  private readonly writeDrainListeners = new Map<AbortSignal, () => void>();
  private get writeDrainSignal(): AbortSignal { return this.writeDrainController.signal; }
  private readonly writeResumeWaiters = new Set<() => void>();
  private activeFlush?: Promise<FlushOutcome>;
  private retainedSettlement?: Promise<FlushOutcome>;
  private pendingFailure: unknown;
  private settlementTail: Promise<void> = Promise.resolve();
  private deferredSettlement: Promise<void> | undefined;
  private lastDeferredFailure: DeferredDrainStatus["lastFailure"];
  private queuedWriteSequence = 0;
  private readonly tuningOverrideProposalWriteSequences = new Map<string, number>();
  // Receipt id -> the write sequence of its most recently enqueued persistReceipt. Dependent
  // rows that carry that receipt across a foreign key (delegation_messages, run_events,
  // war_room_events, workflow_live_items) enqueue with `dependsOn: [sequence]`, so a receipt
  // whose insert loses its ledger race SKIPS its dependents instead of exploding their FKs.
  private readonly receiptWriteSequences = new Map<string, number>();
  // Host-command custody chains cross otherwise-independent repositories. Keep the exact
  // in-flight key/payload write sequences so the later authorization receipt/approval writes
  // can declare durable prerequisites while they are synchronously assembled.
  private readonly keyRecordWriteSequences = new Map<string, number>();
  private readonly encryptedPayloadWriteSequences = new Map<string, number>();
  private readonly enqueueDependencyScopes: SupabaseEnqueueOptions[] = [];
  // Activation mutates the in-memory projection before its queued writes drain. Keep the
  // per-step outcomes until the final override write succeeds so a retry on this SAME store can
  // distinguish durable state from a dirty projection left behind by a failed flush.
  private readonly tuningActivationAttempts = new Map<UUID, TuningActivationPersistenceAttempt>();
  private readonly trackedWriteOutcomes = new Map<number, TrackedWriteOutcome>();
  private readonly trackedWriteOutcomeRetainers = new Map<number, number>();
  private readonly trackedWriteBatches = new Map<symbol, TrackedWriteBatch>();
  private readonly pendingWriteTables = new Set<string>();
  private freshness?: FacetFreshnessTracker;
  private freshnessPolicyGeneration = 0;
  private readonly projectionGenerations = new Map<SupabaseRefreshSectionName, number>();
  private readonly freshnessInvalidationGenerations = new Map<SupabaseRefreshSectionName, number>();
  /**
   * The newest commit that wrote a complete, undegraded kernel read, and the kernel invalidation
   * generation it was written under. Every commit that reads kernel replaces or clears it, so it
   * always describes the scope the live projection holds. Read only by `reuseKernelWithinMs`.
   * The age is kept on two clocks and both must be inside the bound: the wall clock can be set
   * back, which makes an old read look young, and the monotonic clock stops while the machine
   * sleeps, which does the same.
   */
  private lastCompleteKernelCommit: {
    scopeKey: string;
    committedAtMs: number;
    committedAtMonotonicMs: number;
    invalidationGeneration: number;
  } | undefined;
  private readonly hydrationFlights = new HydrationFlightRegistry();
  private readonly failedWriteSequences = new Set<number>();
  // B9 — set only while importRecipe() is running. The shared importRecipeOnStore() calls
  // appendRecipeVersion() THEN appendRecipe(), which on the live circular FK pair enqueues the
  // version (recipe_id FK -> absent recipe) before the recipe (current_version_id FK -> absent
  // version), so both immediate FKs fail. While capturing, appendRecipe/appendRecipeVersion record
  // their rows instead of enqueuing, and importRecipe re-enqueues them FK-safely:
  // recipe(null pointer) -> version -> recipe(real pointer).
  private recipeImportCapture: { recipe?: CapabilityRecipe; version?: CapabilityRecipeVersion } | undefined;
  // B12 — set only while importAgentTemplate() is running. The shared importAgentTemplateOnStore()
  // calls appendAgentTemplateVersion() THEN appendAgentTemplate(), which on the live circular FK
  // pair enqueues the version (template_id FK -> absent template) before the template
  // (current_version_id FK -> absent version), so both immediate FKs fail. While capturing,
  // appendAgentTemplate/appendAgentTemplateVersion record their rows instead of enqueuing, and
  // importAgentTemplate re-enqueues them FK-safely:
  // template(null pointer) -> version -> template(real pointer). Same class as B5/B9.
  private agentTemplateImportCapture: { template?: AgentTemplate; version?: AgentTemplateVersion } | undefined;
  // Set only while the shared Stop spine performs its receipt/skill/hook appends. The repository
  // callbacks become the exact deploy-behind fallback behind one atomic RPC.
  private hookCloseoutWriteCapture: HookCloseoutWriteCapture | undefined;
  lastHydrationDegrade: {
    facets: SupabaseRefreshSectionName[];
    at: string;
    reason?: string;
    windowSaturated: string[];
  } | undefined;
  lastWorkflowTaskHydrationWindow: WorkflowTaskHydrationWindow | undefined;
  private activeRefreshAbortSignal?: AbortSignal;
  private readonly refreshAbortSignalStorage = new AsyncLocalStorage<AbortSignal>();
  private activeHydrationReadStatuses?: RuntimeHydrationReadStatus[];
  private activeRefreshQuietDegrade = false;
  // A6/A9b — real per-instance store-read counter. Increments once per physical PostgREST
  // read issued through the central primitives (`.from(table).select()` via selectRows /
  // selectRowsPaged, the scope/actor resolves, and every `.rpc()`), so the bench `context`
  // collector reads a LIVE measured count instead of scanning source text for the fake
  // hydration_reads proxy. This counter is standalone: it costs one integer bump per read and
  // writes nothing durable. See `recordStoreRead` for why no latency span is emitted here.
  private storeReadCount = 0;

  constructor(seed: HubDatasetSeed | undefined, options?: SupabaseHubStoreOptions) {
    const config = resolveSupabaseRuntimeConfig(options);
    if (!config) {
      throw new Error("SupabaseHubStore requires SUPABASE_URL or NEXT_PUBLIC_SUPABASE_URL plus SUPABASE_SERVICE_ROLE_KEY.");
    }
    this.seed = normalizeHubDatasetSeed(seed);
    this.dataset = normalizeHubDatasetSeed(seed, options);
    this.retrievalEmbeddingProvider = options?.retrievalEmbeddingProvider ?? createRetrievalEmbeddingProvider();
    this.client = withWriteDispatchContext(
      options?.client ?? createSupabaseRuntimeClient(config)
    );
    this.ctx = createSupabaseStoreContext(this);
  }

  snapshot(): HubDataset {
    return this.dataset;
  }

  /** Point-read closeout state so high-churn hydration windows cannot evict session evidence. */
  async readSessionCloseoutSignals(input: { workspaceId: UUID; sessionId: UUID }): Promise<SessionCloseoutSignals> {
    const unavailable = (): SessionCloseoutSignals => ({
      authoritative: false,
      blockedMarkerPresent: false,
      satisfiedMarkerPresent: false,
      ratedOutcomesPresent: false
    });
    const keyedTimeout = createKeyedTimeoutAbort(supabaseKeyedTimeoutMs());
    try {
      if (typeof this.client.rpc === "function") {
        this.recordStoreRead(HOOK_CLOSEOUT_STATE_BOUNDED_RPC, "rpc");
        try {
          const rpcQuery = this.withActiveRefreshAbortSignal(this.client.rpc(
            HOOK_CLOSEOUT_STATE_BOUNDED_RPC,
            {
              p_workspace_id: input.workspaceId,
              p_session_id: input.sessionId,
              p_cap: RECEIPT_SESSION_ATTRIBUTION_CAP
            }
          ), keyedTimeout.signal);
          const { data, error } = await rpcQuery as SupabaseResult<unknown>;
          const returned = Array.isArray(data) ? data[0] : data;
          const bounded = !error ? mapBoundedHookCloseoutState(returned) : undefined;
          if (bounded) return bounded;
        } catch {
          // Deploy-behind, transport failure, and malformed results all retain the existing
          // three bounded point reads below.
        }
      }
      const select = async (table: string, columns: string, build: (query: any) => any): Promise<DbRecord[]> => {
        this.recordStoreRead(table, "select");
        const query = this.withActiveRefreshAbortSignal(build(this.client.from(table).select(columns)), keyedTimeout.signal);
        const { data, error } = await query as SupabaseResult<DbRecord[]>;
        if (error) throw new Error(`${table} closeout signal read failed: ${error.message}`);
        return data ?? [];
      };
      const [markerRows, outcomeRows, noteRows] = await Promise.all([
        select("hook_events", "metadata", (query) => query
          .eq("workspace_id", input.workspaceId)
          .eq("session_id", input.sessionId)
          .in(`metadata->>${CLOSEOUT_ENFORCEMENT_METADATA_KEY}`, [CLOSEOUT_ENFORCEMENT_BLOCKED, CLOSEOUT_ENFORCEMENT_SATISFIED])
          .limit(2)),
        select("skill_outcome_events", "id", (query) => query
          .eq("workspace_id", input.workspaceId)
          .eq("session_id", input.sessionId)
          .limit(1)),
        select("scratchpad_notes", "id", (query) => query
          .eq("workspace_id", input.workspaceId)
          .eq("session_id", input.sessionId)
          .limit(1))
      ]);
      const markers = new Set(markerRows.map((row) => {
        const metadata = row.metadata;
        return metadata && typeof metadata === "object" && !Array.isArray(metadata)
          ? (metadata as Record<string, unknown>)[CLOSEOUT_ENFORCEMENT_METADATA_KEY]
          : undefined;
      }));
      return {
        authoritative: true,
        blockedMarkerPresent: markers.has(CLOSEOUT_ENFORCEMENT_BLOCKED),
        satisfiedMarkerPresent: markers.has(CLOSEOUT_ENFORCEMENT_SATISFIED),
        ratedOutcomesPresent: outcomeRows.length > 0,
        ...(noteRows.length > 0 ? { testingStageNotePresent: true as const } : {})
      };
    } catch {
      return unavailable();
    } finally {
      keyedTimeout.clear();
    }
  }

  async appendBenchTraces(records: BenchTraceRecord[]): Promise<void> {
    return appendBenchTraces(this.ctx, records);
  }

  async appendBenchExperimentEvents(records: BenchExperimentEventRecord[]): Promise<void> {
    return appendBenchExperimentEvents(this.ctx, records);
  }

  async appendBenchLatencySpans(records: LatencySpanRecord[]): Promise<void> {
    return appendBenchLatencySpans(this.ctx, records);
  }

  async countBenchLatencySpans(query: { workspaceId: UUID; projectId?: UUID }): Promise<number> {
    return countBenchLatencySpans(this.ctx, query);
  }

  // HUBREV-P9 bounded bench-span retention: a backend capability the lifecycle janitor probes
  // for (`hasBenchSpanRetentionStore`), not part of the portable repository contract.
  async listActiveLifecycleHolds(scope: BenchSpanRetentionScope): Promise<DurableLifecycleHold[]> {
    return listActiveLifecycleHolds(this.ctx, scope);
  }

  async countExpiredBenchLatencySpans(selector: BenchSpanRetentionSelector): Promise<number> {
    return countExpiredBenchLatencySpans(this.ctx, selector);
  }

  async listExpiredBenchLatencySpanIds(selector: BenchSpanRetentionSelector & { limit: number }): Promise<UUID[]> {
    return listExpiredBenchLatencySpanIds(this.ctx, selector);
  }

  async deleteExpiredBenchLatencySpans(selector: BenchSpanRetentionSelector & { ids: readonly UUID[] }): Promise<number> {
    return deleteExpiredBenchLatencySpans(this.ctx, selector);
  }

  async listBenchTraces(query: {
    workspaceId: UUID;
    projectId?: UUID;
    sessionRef?: string;
    decisionKind?: BenchTraceDecisionKind;
    since?: string;
    limit?: number;
  }): Promise<BenchTraceRecord[]> {
    return listBenchTraces(this.ctx, query);
  }

  async listBenchExperimentEvents(query: {
    workspaceId: UUID;
    scenarioId?: string;
    since?: string;
    limit?: number;
  }): Promise<BenchExperimentEventRecord[]> {
    return listBenchExperimentEvents(this.ctx, query);
  }

  async listBenchLatencySpans(query: LatencySpanQuery): Promise<LatencySpanRecord[]> {
    return listBenchLatencySpans(this.ctx, query);
  }

  async proposeWorkspaceTuningOverride(input: ProposeWorkspaceTuningOverrideInput): Promise<{
    override: WorkspaceTuningOverrideRecord;
    approval: ApprovalPlan["approval"];
    receipt: ToolCallReceipt;
  }> {
    return proposeWorkspaceTuningOverride(this.ctx, input);
  }

  async activateWorkspaceTuningOverride(input: ActivateWorkspaceTuningOverrideInput): Promise<{
    override: WorkspaceTuningOverrideRecord;
    receipt: ToolCallReceipt;
    version: ResourceVersionRecord;
    superseded: WorkspaceTuningOverrideRecord[];
  }> {
    return activateWorkspaceTuningOverride(this.ctx, input);
  }

  async listWorkspaceTuningOverrides(query: ListWorkspaceTuningOverridesInput): Promise<WorkspaceTuningOverrideRecord[]> {
    return listWorkspaceTuningOverrides(this.ctx, query);
  }

  async getActiveWorkspaceTuningOverride(workspaceId: UUID): Promise<WorkspaceTuningOverrideRecord | undefined> {
    return getActiveWorkspaceTuningOverride(this.ctx, workspaceId);
  }

  private get scopeCache(): Map<string, ScopeCacheEntry> {
    let cache = scopeCachesByClient.get(this.client);
    if (!cache) {
      cache = new Map<string, ScopeCacheEntry>();
      scopeCachesByClient.set(this.client, cache);
    }
    return cache;
  }

  private clearScopeCache(): void {
    this.scopeCache.clear();
  }

  resolveRuntimeId(value: UUID | undefined): UUID | undefined {
    return value ? this.resolveAlias(value) : undefined;
  }

  private normalizeContextInput(input: ContextBundleInput): ContextBundleInput {
    return {
      ...input,
      workspaceId: this.resolveAlias(input.workspaceId),
      projectId: input.projectId ? this.resolveAlias(input.projectId) : undefined,
      actorId: input.actorId ? this.resolveAlias(input.actorId) : undefined
    };
  }

  private resolveStickyLensContextInput(input: ContextBundleInput): ContextBundleInput {
    if (input.actorId && input.sessionIntent !== undefined) {
      this.setActorScopeIntentState({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        intent: storedSessionIntentFromValue(input.sessionIntent, new Date().toISOString())
      });
      return input;
    }
    const bootLike = input.framePurpose === undefined || input.framePurpose === "boot";
    if (bootLike && input.actorId && input.sessionIntent === undefined) {
      const inherited = readActorScopeIntent(this.dataset.actorScopeIntentStates, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId
      });
      if (inherited?.text) {
        return { ...input, sessionIntent: inherited.text, sessionIntentSource: "actor-scope" };
      }
    }
    return input;
  }

  getContext(input: ContextBundleInput): ContextBundle {
    const normalizedInput = this.resolveStickyLensContextInput(this.normalizeContextInput(input));
    const bundle = buildContextBundle(this.dataset, normalizedInput);
    persistContextArtifacts(this, bundle);
    return bundle;
  }

  async getContextFromSnapshotAsync(input: ContextBundleInput, options: { shouldPersist?: () => boolean; signal?: AbortSignal } = {}): Promise<ContextBundle> {
    const throwIfBootstrapAborted = () => {
      if (input.lifecycle !== "session-start") return;
      input.signal?.throwIfAborted();
      options.signal?.throwIfAborted();
    };
    throwIfBootstrapAborted();
    const normalizedInput = this.resolveStickyLensContextInput(this.normalizeContextInput(input));
    if (retrievalSkippedByPurpose(
      normalizeContextFramePurpose(normalizedInput.framePurpose),
      normalizedInput.knownStateHash
    )) {
      const bundle = buildContextBundle(this.dataset, normalizedInput);
      throwIfBootstrapAborted();
      if (options.shouldPersist?.() !== false) persistContextArtifacts(this, bundle);
      return bundle;
    }
    const retrieval = await retrieveContextViaPgvector(this.ctx, normalizedInput, options.signal);
    throwIfBootstrapAborted();
    if (normalizedInput.latencyCriticalRead) {
      // A latency-critical frame read (`hub context-frame`) does no maintenance IO at all. The stamp
      // read would run outside the retrieval deadline and ignore the frame's cancel signal, so a
      // slow database could discard a good retrieval. `hub status` and HTTP MCP readers still
      // report the live value.
      retrieval.summary.retrievalMaintenance = { maintenanceDue: null, reason: "not_checked" };
    } else {
      // The RPC must run on the existing index before this cheap, memoized stamp read.
      // This reports the recall gap on every host, including HTTP-only scopes where
      // no sync daemon can repair it. A failed check is unknown, never healthy.
      try {
        const check = await noteRetrievalMaintenanceDue(this.ctx, normalizedInput);
        retrieval.summary.retrievalMaintenance = {
          maintenanceDue: check.due,
          ...(check.reason ? { reason: check.reason } : {}),
          source: check.source,
          ...(check.completedAtMs !== undefined ? { completedAtMs: check.completedAtMs } : {})
        };
      } catch {
        retrieval.summary.retrievalMaintenance = { maintenanceDue: null, reason: "check_failed" };
      }
    }
    throwIfBootstrapAborted();
    const judgedRetrieval = await judgeFrameRetrieval(retrieval, normalizedInput);
    throwIfBootstrapAborted();
    const bundle = buildContextBundle(this.dataset, normalizedInput, { retrieval: judgedRetrieval });
    throwIfBootstrapAborted();
    if (options.shouldPersist?.() !== false) persistContextArtifacts(this, bundle);
    return bundle;
  }

  async getContextAsync(input: ContextBundleInput): Promise<ContextBundle> {
    const requirements = resolveContextReadRequirementsForInput(input);
    // One declared read: optional context may degrade inside refresh; failed authority and
    // unclassified failures propagate instead of compiling a previous scope's projection.
    await this.refresh(
      { workspaceId: input.workspaceId, projectId: input.projectId },
      { ...contextReadHydrationOptions(requirements), signal: input.signal }
    );
    input.signal?.throwIfAborted();
    enforceContextReadRequirements(this.dataset, requirements, this.capabilities.backendKind,
      this.normalizeContextInput(input));
    return this.getContextFromSnapshotAsync({
      ...input,
      tuning: input.tuning ?? resolveContextReadTuning(this.dataset, input.workspaceId)
    });
  }

  /** Preserve the replay owner's signal for repository methods that flush internally. */
  runWithWriteDrain<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    // Direct replay RPCs (memory sagas and scratchpad intake) own durable idempotency
    // outside the write queue. Stop their next request too; replay reconciles that identity.
    const replay = () => signal ? runWithWriteDispatchContext(async (query) => {
      signal.throwIfAborted();
      const priorSignal = query.signal instanceof AbortSignal ? query.signal : undefined;
      if (typeof query.abortSignal === "function") {
        query.abortSignal(priorSignal ? AbortSignal.any([priorSignal, this.writeDrainSignal]) : this.writeDrainSignal);
      }
      const result = await query;
      signal.throwIfAborted();
      return result;
    }, run) : run();
    return this.writeDrainStorage.run(signal, replay).finally(() => {
      if (!signal?.aborted && !this.activeFlush) {
        for (const cleanup of this.writeDrainListeners.values()) cleanup();
        this.writeDrainListeners.clear();
      }
    });
  }

  /** Bind a drain before replay and report whether its abandoned predecessor needs settlement. */
  beginWriteDrain(signal?: AbortSignal): boolean {
    const interrupted = this.writeDrainSignal.aborted;
    this.resumeWriteDrain(signal);
    return this.retainedSettlement !== undefined || (interrupted && this.pending.size > 0);
  }

  private resumeWriteDrain(signal?: AbortSignal): void {
    if (this.writeDrainController.signal.aborted && !signal?.aborted) {
      for (const cleanup of this.writeDrainListeners.values()) cleanup();
      this.writeDrainListeners.clear();
      this.writeDrainController = new AbortController();
    }
    if (signal) {
      const controller = this.writeDrainController;
      const abort = () => {
        const error = new Error("Write drain aborted", { cause: signal.reason });
        error.name = "AbortError";
        controller.abort(error);
      };
      if (signal.aborted) abort();
      else if (!this.writeDrainListeners.has(signal)) {
        signal.addEventListener("abort", abort, { once: true });
        this.writeDrainListeners.set(signal, () => signal.removeEventListener("abort", abort));
      }
    }
    if (!this.writeDrainSignal.aborted) {
      for (const resume of this.writeResumeWaiters) resume();
      this.writeResumeWaiters.clear();
    }
  }

  private async waitForWriteDispatch(): Promise<void> {
    while (this.writeDrainSignal?.aborted) {
      await new Promise<void>((resolve) => this.writeResumeWaiters.add(resolve));
    }
  }

  private async dispatchWriteQuery(query: any, operation: string): Promise<any> {
    await this.waitForWriteDispatch();
    const signal = this.writeDrainSignal;
    const priorSignal = query.signal instanceof AbortSignal ? query.signal : undefined;
    const rows = Array.isArray(query.body) ? query.body : [query.body];
    // Checkpoint rows are immutable chain entries, not idempotent state replacement: after an
    // unknown outcome their database guards deliberately reject the same write a second time.
    const checkpointChainWrite = operation === "from:checkpoints" || operation === "from:checkpoint_items";
    const replaySafe = typeof query.abortSignal === "function" && (query.method === "GET" || query.method === "HEAD"
      || operation === "rpc:merge_skill_forge_observation_atomic"
      || (!checkpointChainWrite && operation.startsWith("from:") && query.method === "POST"
        && /resolution=(?:merge|ignore)-duplicates/.test(query.headers?.get?.("Prefer") ?? "")
        && rows.length > 0 && rows.every((row: any) => typeof row?.id === "string")));
    const reconcilesOutcome = operation === "from:tool_call_receipts"
      || operation === "rpc:append_tool_call_receipt_atomic"
      || operation === "rpc:append_approval_decision_atomic"
      || operation === "rpc:append_hook_closeout_atomic";
    // Do not turn a non-reconcilable insert/RPC into an unknown outcome ourselves. Its
    // caller can abandon flush immediately, but this dispatched request keeps its outcome
    // until it settles; the next request still waits at the canceled dispatch boundary.
    if ((replaySafe || reconcilesOutcome) && typeof query.abortSignal === "function") {
      query.abortSignal(priorSignal ? AbortSignal.any([priorSignal, signal]) : signal);
    }
    let result: any;
    try {
      result = await query;
    } catch (error) {
      if (!signal?.aborted) throw error;
      // Preserve the continuation: receipt persistence will reconcile the exact ID instead
      // of constructing a new append. No reconciliation traffic runs on an abandoned drain.
      await this.waitForWriteDispatch();
      if (replaySafe) {
        query.abortSignal(priorSignal);
        return this.dispatchWriteQuery(query, operation);
      }
      throw error;
    }
    if (signal?.aborted && result?.error) {
      await this.waitForWriteDispatch();
      // Idempotent upserts reconcile the same PK; observation delivery reconciles its
      // immutable source identity. Keep the original builder/payload, including its IDs.
      // Receipt/other RPC errors continue to their repository's exact-ID reconciliation.
      if (replaySafe) {
        query.abortSignal(priorSignal);
        return this.dispatchWriteQuery(query, operation);
      }
    }
    return result;
  }

  async flush(options: { signal?: AbortSignal } = {}): Promise<FlushOutcome> {
    // Concurrent waiters share the owner's drain; a later caller cannot uncancel it.
    if (this.activeFlush) return this.activeFlush;
    const replaySignal = this.writeDrainStorage.getStore();
    const signal = options.signal ?? replaySignal;
    this.resumeWriteDrain(signal);
    if (signal?.aborted) throw signal.reason ?? new DOMException("Write drain aborted", "AbortError");
    let abort: (() => void) | undefined;
    const cancellation = signal && new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason ?? new DOMException("Write drain aborted", "AbortError"));
      signal.addEventListener("abort", abort, { once: true });
    });
    const previous = this.retainedSettlement;
    const settlement = this.retainedSettlement = previous
      ? previous.then(async (confirmed) => {
          const later = await this.flushConfirmedWrites();
          return { writtenTables: [...new Set([...confirmed.writtenTables, ...later.writtenTables])] };
        })
      : this.flushConfirmedWrites();
    const drain = (cancellation ? Promise.race([settlement, cancellation]) : settlement).finally(() => {
      if (abort) signal!.removeEventListener("abort", abort);
      if (this.activeFlush === drain) this.activeFlush = undefined;
      // An abandoned caller must not consume the failure/table report of its resumed drain.
      if (!signal?.aborted && this.retainedSettlement === settlement) {
        this.retainedSettlement = undefined;
        // Internal repository flushes must leave the whole replay owner's listener live.
        if (!replaySignal) {
          for (const cleanup of this.writeDrainListeners.values()) cleanup();
          this.writeDrainListeners.clear();
        } else if (signal && signal !== replaySignal) {
          this.writeDrainListeners.get(signal)?.();
          this.writeDrainListeners.delete(signal);
        }
      }
    });
    this.activeFlush = drain;
    return drain;
  }

  private async flushConfirmedWrites(): Promise<FlushOutcome> {
    // Drain enqueued writes, swallowing each promise's own rejection: the canonical record of
    // a failed write is `pendingFailure` (set in `enqueue`'s catch), which we surface ONCE
    // below. Previously `await Promise.all(pending)` re-threw the rejection directly and
    // bypassed the `pendingFailure`-clearing block — so the failure was reported twice
    // (S1/BUG-1): a first flush threw via Promise.all, leaving `pendingFailure` set, and a
    // defensive second flush threw again off the retained value, escaping the CLI's --json
    // error catch and printing a raw stack to STDERR. Settling instead of racing the throw
    // makes a single write failure surface exactly once; a subsequent flush is a clean no-op.
    const writtenTables = await this.queueSettlement(false);
    if (this.pendingFailure) {
      const failure = this.pendingFailure;
      this.pendingFailure = undefined;
      this.lastDeferredFailure = undefined;
      throw failure;
    }
    return { writtenTables };
  }

  /**
   * Opts one caller into the existing per-enqueue outcome ledger. The token is process-local
   * and deliberately opaque: callers consume exactly the sequences enqueued while their batch
   * is active, after flush has settled them.
   */
  beginTrackedWriteBatch(): symbol {
    const token = Symbol("serai.tracked-write-batch");
    this.trackedWriteBatches.set(token, { sequences: new Set(), sealed: false });
    return token;
  }

  /**
   * Stops a batch from acquiring ownership of later enqueues without releasing the outcomes it
   * already retained. Callers seal immediately after their synchronous append, then consume only
   * after flush settles those owned sequences.
   */
  sealTrackedWriteBatch(token: unknown): boolean {
    if (typeof token !== "symbol") return false;
    const batch = this.trackedWriteBatches.get(token);
    if (!batch) return false;
    batch.sealed = true;
    return true;
  }

  consumeTrackedWriteBatch(token: unknown): TrackedWriteBatchOutcome | undefined {
    if (typeof token !== "symbol") return undefined;
    const batch = this.trackedWriteBatches.get(token);
    if (!batch) return undefined;
    this.trackedWriteBatches.delete(token);
    const outcomes = [...batch.sequences]
      .sort((left, right) => left - right)
      .map((sequence) => ({
        sequence,
        outcome: this.trackedWriteOutcomes.get(sequence) ?? "pending"
      }));
    for (const sequence of batch.sequences) this.releaseTrackedWriteOutcome(sequence);
    return { outcomes };
  }

  settleDeferred(): { pendingCount: number } {
    const pendingCount = this.pending.size;
    if (pendingCount === 0 || this.deferredSettlement) return { pendingCount };

    const settlement = this.queueSettlement(true).then(() => undefined);
    const tracked = settlement.finally(() => {
      if (this.deferredSettlement === tracked) this.deferredSettlement = undefined;
    });
    this.deferredSettlement = tracked;
    return { pendingCount };
  }

  drainStatus(): DeferredDrainStatus {
    return {
      pending: this.pending.size,
      ...(this.lastDeferredFailure ? { lastFailure: { ...this.lastDeferredFailure } } : {})
    };
  }

  async promoteAgentEnrollmentScope(input: PromoteAgentEnrollmentScopeInput): Promise<HubActor> {
    await this.flush();
    return promoteAgentEnrollmentScopeImpl(this.ctx, input);
  }

  async enrollAgent(input: EnrollAgentInput): Promise<AgentEnrollmentResult> {
    return enrollAgent(this.ctx, input);
  }

  async resolveAgentEnrollment(tokenHash: string): Promise<ResolvedAgentEnrollment | null> {
    return resolveAgentEnrollment(this.ctx, tokenHash);
  }

  async resolveAgentEnrollmentPoint(tokenHash: string) {
    return resolveAgentEnrollmentPoint(this.ctx, tokenHash);
  }

  // Stale-scope probe (dogfood F2). Reuses resolveScope (and its TTL cache); only a
  // definitive not-found maps to false — transport errors still throw so callers
  // don't mistake an outage for a wiped workspace.
  async scopeExists(input: { workspaceId: UUID | string; projectId?: UUID | string }): Promise<boolean> {
    return scopeExists(this.ctx, input);
  }

  async claimAgent(input: ClaimAgentInput): Promise<ClaimAgentResult> {
    return claimAgent(this.ctx, input);
  }

  async reissueClaimCode(input: ReissueClaimCodeInput): Promise<ReissueClaimCodeResult> {
    return reissueClaimCode(this.ctx, input);
  }

  async listAgentEnrollments(input: { workspaceId: UUID }): Promise<AgentEnrollment[]> {
    return listAgentEnrollments(this.ctx, input);
  }

  async revokeAgentEnrollment(input: RevokeAgentEnrollmentInput): Promise<AgentEnrollment> {
    return revokeAgentEnrollment(this.ctx, input);
  }

  setFreshnessPolicy(policy: HubFreshnessPolicy | undefined): void {
    this.freshness = policy ? new FacetFreshnessTracker(policy) : undefined;
    this.freshnessPolicyGeneration += 1;
  }

  private bumpFreshnessInvalidationGenerations(
    sections: Iterable<SupabaseRefreshSectionName> | "all"
  ): void {
    const affected = sections === "all"
      ? hubStoreHydrationFacetNames
      : expandSemanticInvalidationSections(sections);
    for (const section of affected) {
      this.freshnessInvalidationGenerations.set(
        section,
        (this.freshnessInvalidationGenerations.get(section) ?? 0) + 1
      );
    }
  }

  invalidateFreshness(
    input?: { tables?: string[]; sections?: SupabaseRefreshSectionName[] } | "all"
  ): void {
    if (input === undefined || input === "all") {
      this.bumpFreshnessInvalidationGenerations("all");
      this.freshness?.invalidateSections("all");
      return;
    }
    const tableInvalidation = invalidationSectionsForTables(input.tables ?? []);
    const invalidatedSections = [
      ...tableInvalidation.sections,
      ...(input.sections ?? [])
    ];
    const invalidation = tableInvalidation.clearAll
      ? "all" as const
      : [...new Set(invalidatedSections)];
    this.bumpFreshnessInvalidationGenerations(invalidation);
    this.freshness?.invalidateSections(invalidation);
  }

  async prepareRefresh(
    input: HubStoreRefreshInput = {},
    options: SupabaseRefreshOptions = {}
  ): Promise<RefreshHandle> {
    // Async functions execute through their first await synchronously. Capture every mutable
    // caller-owned container in that window so later mutation cannot rewrite this preparation's
    // scope, facets, strictness, budget, or retry identity. AbortSignal is intentionally retained
    // by identity: a later abort is the signal's contract, not caller-data mutation.
    const refreshInput: HubStoreRefreshInput = {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      runId: input.runId ? this.resolveAlias(input.runId) : undefined,
      sinceSequence: input.sinceSequence,
      actorId: input.actorId,
      sessionId: input.sessionId,
      surface: input.surface,
      after: input.after ? { ...input.after } : undefined,
      limit: input.limit,
      eventId: input.eventId
    };
    const refreshOptions: SupabaseRefreshOptions = {
      // Gated rows never hydrate without their audience markings (PRLAND-0923-F10 round 2, F2).
      sections: withResourceAudienceForGatedSections(options.sections ? [...options.sections] : undefined),
      forceFresh: options.forceFresh === true,
      signal: options.signal,
      degradeOnError: Boolean(options.degradeOnError),
      requiredSections: options.requiredSections ? [...options.requiredSections] : undefined,
      transientRetry: options.transientRetry ? { ...options.transientRetry } : undefined,
      hydrationBudgetMs: options.hydrationBudgetMs,
      quietDegrade: Boolean(options.quietDegrade),
      skipSessionWindow: Boolean(options.skipSessionWindow),
      reuseKernelWithinMs: options.reuseKernelWithinMs
    };
    const freshnessPolicyGeneration = this.freshnessPolicyGeneration;
    const freshnessInvalidationGenerations = new Map(this.freshnessInvalidationGenerations);
    const projectionGenerations = new Map(this.projectionGenerations);
    if (refreshOptions.signal?.aborted) throw hydrationAbortError();
    // The kernel facet reads the workspace and project rows scope resolution is about to read.
    // Keep the ones resolution reads for this refresh so the facet does not ask a second time.
    // Not on a full refresh: it can wait in the machine admission queue before its facets run.
    const resolvedScopeRows: ResolvedScopeRows | undefined =
      isFullSupabaseRefresh(refreshOptions.sections) ? undefined : {};
    const resolve = () => this.resolveScope(
      refreshInput.workspaceId ?? this.seed.workspaces[0]?.id ?? this.dataset.workspaces[0]?.id ?? "ws_demo",
      refreshInput.projectId,
      resolvedScopeRows
    );
    let scope: ScopeRefs;
    try {
      scope = refreshOptions.signal
        ? await this.runWithActiveRefreshAbortSignal(refreshOptions.signal, resolve)
        : await resolve();
    } catch (error) {
      if (refreshOptions.signal?.aborted) throw hydrationAbortError();
      throw error;
    }
    if (refreshOptions.signal?.aborted) throw hydrationAbortError();
    // A filtered page is a different projection from the workspace head. It cannot reuse
    // head freshness, nor share an in-flight fetch with another cursor or filter set.
    const eventReadKey = [refreshInput.runId, refreshInput.sinceSequence, refreshInput.after,
      refreshInput.actorId, refreshInput.sessionId, refreshInput.surface, refreshInput.limit, refreshInput.eventId];
    const filteredEventRead = eventReadKey.some((value) => value !== undefined);
    const scopeKey = scopeCacheKey(scope.workspaceId, scope.projectId) +
      (refreshOptions.skipSessionWindow ? ":skip-sessions" : "") +
      (filteredEventRead ? `:run-events:${JSON.stringify(eventReadKey)}` : "");
    // A context continuation promises current scoped data. A cached facet stamp cannot
    // observe an out-of-process edit, revoked restriction or changed tuning override.
    const plan = filteredEventRead ? undefined : this.freshness?.plan({
      scopeKey,
      sections: refreshOptions.sections,
      requiredSections: refreshOptions.requiredSections,
      forceFresh: refreshOptions.forceFresh
    });
    const kernelScopeKey = scopeCacheKey(scope.workspaceId, scope.projectId);
    // Decided against the sections the CALLER named: the freshness plan always adds kernel.
    const kernelReused = !filteredEventRead && !refreshOptions.forceFresh && this.holdsReusableKernel(kernelScopeKey, refreshOptions);
    const effectiveOptions: SupabaseRefreshOptions = {
      ...refreshOptions,
      ...(plan ? { sections: [...plan.hydrate] } : {}),
      ...(kernelReused ? { kernelReused: true } : {})
    };
    const selected = normalizeRefreshSections(effectiveOptions.sections);
    // The physical facet set is also the flight identity. Full history is queried only when it
    // was explicitly selected; an unsectioned refresh uses the bounded observation window.
    const fullHistoryRan = isSectionExplicitlySelected(selected, "skillForgeObservations");
    const plannedFacets = hubStoreHydrationFacetNames.filter((section) =>
      section === "skillForgeObservations"
        ? fullHistoryRan
        : section === "kernel" && kernelReused
          ? false
          : shouldRefreshSection(selected, section)
    );
    const fullRefresh = isFullSupabaseRefresh(refreshOptions.sections);
    const sortedPlannedFacets = [...plannedFacets].sort();
    // A reused kernel is a dependency this handle does not supply: a kernel invalidation between
    // prepare and commit must still reject the handle.
    const dependencies = [...new Set([
      ...sortedPlannedFacets,
      ...(plan?.skippedFresh ?? []),
      ...(kernelReused ? ["kernel" as const] : [])
    ])].sort();
    const freshProjectionGenerations = (plan?.skippedFresh ?? [])
      .filter((section) => !plannedFacets.includes(section))
      .map((section) => [section, projectionGenerations.get(section) ?? 0] as const);
    const relevantInvalidationGenerations = dependencies.map((section) => [
      section,
      freshnessInvalidationGenerations.get(section) ?? 0
    ] as const);
    const flightKey = JSON.stringify([
      scopeKey,
      sortedPlannedFacets,
      refreshInput.runId ?? null,
      refreshInput.sinceSequence ?? null,
      freshnessPolicyGeneration,
      relevantInvalidationGenerations,
      freshProjectionGenerations,
      hydrationFlightPolicyKey(effectiveOptions, fullRefresh)
    ]);

    return this.hydrationFlights.run(flightKey, { signal: refreshOptions.signal }, async (sharedSignal) => {
      // The caller's hydration budget is an end-to-end ceiling. In particular, do not let the
      // machine-wide admission queue's 15 s default outlive a hook that only has a few seconds.
      // The time spent queueing for the slot (in-process admission and the disk lease) comes out
      // of that same budget, so the refresh itself only gets what is left (I1-2).
      const slotWaitStartedAtMs = Date.now();
      const machineSlot = fullRefresh ? await acquireHydrateMachineSlot({
        signal: sharedSignal,
        ...(effectiveOptions.hydrationBudgetMs === undefined
          ? {}
          : { maxWaitMs: Math.max(0, Math.floor(effectiveOptions.hydrationBudgetMs)) })
      }) : undefined;
      try {
        const refreshBudgetOptions = machineSlot
          ? { hydrationBudgetMs: hydrationBudgetAfterSlotWait(effectiveOptions.hydrationBudgetMs, Date.now() - slotWaitStartedAtMs) }
          : {};
        const prepared = await prepareHubDatasetRefresh(
          this.ctx,
          { ...refreshInput, workspaceId: scope.workspaceId, projectId: scope.projectId },
          { ...effectiveOptions, ...refreshBudgetOptions, signal: sharedSignal, ...(resolvedScopeRows ? { resolvedScopeRows } : {}) }
        );
        return {
          scopeKey,
          sections: prepared.sections,
          plannedFacets,
          freshnessPolicyGeneration,
          freshnessInvalidationGenerations: relevantInvalidationGenerations,
          freshProjectionGenerations,
          fetchedAt: prepared.fetchedAt,
          prepared,
          ...(plannedFacets.includes("kernel") && !refreshOptions.skipSessionWindow
            ? { completeKernelScopeKey: kernelScopeKey }
            : {}),
          ...(kernelReused ? { reusedKernelScopeKey: kernelScopeKey } : {})
        };
      } finally {
        await machineSlot?.release();
      }
    });
  }

  commitRefresh(handle: RefreshHandle): void {
    const freshnessPolicyChanged = handle.freshnessPolicyGeneration !== this.freshnessPolicyGeneration;
    const invalidatedFacets = handle.freshnessInvalidationGenerations
      .filter(([section, generation]) =>
        (this.freshnessInvalidationGenerations.get(section) ?? 0) !== generation)
      .map(([section]) => section);
    for (const [section, generation] of handle.freshProjectionGenerations ?? []) {
      if ((this.projectionGenerations.get(section) ?? 0) !== generation && !invalidatedFacets.includes(section)) {
        invalidatedFacets.push(section);
      }
    }
    // A handle that reused the kernel carries rows for one scope only. If another commit has
    // since replaced or dropped the kernel it relied on, applying it would pair this scope's
    // facets with a different scope's identity rows.
    if (
      handle.reusedKernelScopeKey !== undefined &&
      this.lastCompleteKernelCommit?.scopeKey !== handle.reusedKernelScopeKey &&
      !invalidatedFacets.includes("kernel")
    ) {
      invalidatedFacets.push("kernel");
    }
    if (freshnessPolicyChanged || invalidatedFacets.length > 0) {
      throw new StaleRefreshHandleError({ invalidatedFacets, freshnessPolicyChanged });
    }
    // Applying a handle for another scope intentionally switches the live projection just like
    // refresh() did before the fetch/apply split; the scope is part of the prepared payload.
    applyPreparedHubRefresh(this.ctx, handle.prepared);
    // A skipped-fresh projection is reusable only after all generation/scope checks above.
    // Carry that backend proof into context read validation without claiming a physical read.
    const diagnostics = getDatasetHydrationDiagnostics(this.dataset);
    if (diagnostics?.readCoverage && handle.freshProjectionGenerations?.length) {
      setDatasetHydrationDiagnostics(this.dataset, {
        ...diagnostics,
        readCoverage: {
          ...diagnostics.readCoverage,
          reusedSections: [...new Set([
            ...diagnostics.readCoverage.reusedSections,
            ...handle.freshProjectionGenerations.map(([section]) => section)
          ])]
        }
      });
    }
    for (const section of handle.plannedFacets) {
      this.projectionGenerations.set(section, (this.projectionGenerations.get(section) ?? 0) + 1);
    }
    if (handle.scopeKey.includes(":run-events:") && handle.plannedFacets.includes("executionEvents")) {
      // The live projection now holds this page. A previous head stamp must not let an
      // ordinary refresh serve it as the workspace head, even inside the freshness TTL.
      this.freshness?.invalidateSections(["executionEvents"]);
    }
    this.freshness?.stampHydrated(
      handle.scopeKey,
      handle.plannedFacets,
      this.lastHydrationDegrade?.facets ?? []
    );
    if (handle.plannedFacets.includes("kernel")) {
      // This commit rewrote the kernel collections, so whatever was recorded before no longer
      // describes them. Record it only when it is a complete read that did not degrade.
      this.lastCompleteKernelCommit = handle.completeKernelScopeKey !== undefined &&
        !(this.lastHydrationDegrade?.facets ?? []).includes("kernel")
        ? {
            scopeKey: handle.completeKernelScopeKey,
            committedAtMs: Date.now(),
            committedAtMonotonicMs: performance.now(),
            invalidationGeneration: this.freshnessInvalidationGenerations.get("kernel") ?? 0
          }
        : undefined;
    }
  }

  /**
   * Whether this refresh may leave the kernel rows as the previous commit wrote them. True only
   * for a sectioned refresh that names kernel neither as a section nor as required, on the scope whose complete kernel read
   * this store committed within the caller's bound, with no kernel invalidation since.
   */
  private holdsReusableKernel(kernelScopeKey: string, options: SupabaseRefreshOptions): boolean {
    const bound = options.reuseKernelWithinMs;
    if (typeof bound !== "number" || !Number.isFinite(bound) || bound <= 0) return false;
    const requested = normalizeRefreshSections(options.sections);
    if (!requested || isSectionExplicitlySelected(requested, "kernel")) return false;
    // A caller that names kernel as required is asking for a read it can fail on. Honour that
    // here, whatever its section list says, rather than rely on callers never combining the two.
    if (isSectionExplicitlySelected(normalizeRefreshSections(options.requiredSections), "kernel")) return false;
    const held = this.lastCompleteKernelCommit;
    if (!held || held.scopeKey !== kernelScopeKey) return false;
    if (held.invalidationGeneration !== (this.freshnessInvalidationGenerations.get("kernel") ?? 0)) return false;
    const maxAgeMs = Math.min(bound, KERNEL_REUSE_MAX_AGE_MS);
    const wallAgeMs = Date.now() - held.committedAtMs;
    const monotonicAgeMs = performance.now() - held.committedAtMonotonicMs;
    return wallAgeMs >= 0 && wallAgeMs <= maxAgeMs && monotonicAgeMs >= 0 && monotonicAgeMs <= maxAgeMs;
  }

  async refresh(input: SupabaseRefreshInput = {}, options: SupabaseRefreshOptions = {}): Promise<HubDataset> {
    // Freeze before flush yields, not only when prepareRefresh starts.
    const readInput = { ...input, after: input.after ? { ...input.after } : undefined };
    await this.flush();
    try {
      const handle = await this.prepareRefresh(readInput, options);
      this.commitRefresh(handle);
      return this.dataset;
    } catch (error) {
      if (error instanceof StoreHydrationError) {
        setDatasetHydrationFailureDiagnostics(this.dataset, {
          source: "supabase",
          generatedAt: new Date().toISOString(),
          error,
          facet: error.facet,
          table: error.table ?? error.facet
        });
      }
      throw error;
    }
  }

  private withQueuedWriteDependencies<T>(
    dependencies: Array<number | undefined>,
    dependencyLabel: string,
    action: () => T
  ): T {
    const dependsOn = [...new Set(dependencies.filter((sequence): sequence is number =>
      typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence > 0
    ))];
    if (dependsOn.length === 0) return action();
    this.enqueueDependencyScopes.push({ dependsOn, dependencyLabel });
    try {
      return action();
    } finally {
      this.enqueueDependencyScopes.pop();
    }
  }

  private hostCommandPayloadWriteDependencies(metadata: Record<string, unknown> | undefined): number[] {
    if (!metadata) return [];
    const payloadIds = [metadata.hostCommandPayloadId, metadata.hostCommandResultPayloadId];
    return payloadIds
      .filter((payloadId): payloadId is string => typeof payloadId === "string")
      .map((payloadId) => this.encryptedPayloadWriteSequences.get(payloadId))
      .filter((sequence): sequence is number => sequence !== undefined);
  }

  appendReceipt(receipt: ToolCallReceipt, options?: AppendPersistOptions): ToolCallReceipt {
    return this.withQueuedWriteDependencies(
      this.hostCommandPayloadWriteDependencies(receipt.metadata),
      "host-command receipt encrypted payload",
      () => appendReceiptImpl(this.ctx, receipt, options)
    );
  }

  ensureScopedReceiptLoadedById(scope: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    receiptId: UUID;
  }): Promise<ToolCallReceipt | undefined> {
    return ensureScopedReceiptLoadedByIdImpl(this.ctx, scope);
  }

  ensureToolCatalogReconcileAttemptsLoadedByHash(scope: {
    workspaceId: UUID;
    projectId: UUID;
    actorId: UUID;
    hashField: "planHash" | "postPlanHash";
    hash: string;
    limit?: number;
  }): Promise<ToolCallReceipt[]> {
    return ensureToolCatalogReconcileAttemptsLoadedByHashImpl(this.ctx, scope);
  }

  ensureReceiptsLoaded(receiptIds: UUID[]): Promise<ToolCallReceipt[]> {
    return ensureReceiptsLoadedImpl(this.ctx, receiptIds);
  }

  ensureReceiptLoadedByIdempotencyKey(scope: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    sessionId?: UUID;
    sessionScope?: "exact" | "any";
    idempotencyKey: string;
  }): Promise<ToolCallReceipt | undefined> {
    return ensureReceiptLoadedByIdempotencyKeyImpl(this.ctx, scope);
  }

  // B6 compensation: a document mutation's success receipt persists FIRST (the revision's
  // source_receipt_id FK requires it). If a later durable write in the same batch fails, the
  // document/revision roll back but that success receipt is now an orphan attesting a doc that
  // never landed. Voiding it keeps the WORM ledger honest.
  private enqueueDocumentMutationVoidOnFailure(result: DocumentMutationResult): void {
    this.enqueueReceiptVoidOnFailure({ receipt: result.receipt, voidReason: "document-mutation-durable-write-failed" });
  }

  beginReceiptVoidGuard(): unknown {
    return this.queuedWriteSequence + 1;
  }

  // ReceiptVoidOnFailureCapable: the generic flush-settlement seam behind the document void
  // above and the secret/versioning custody guards (F-SECRET-SUPABASE-ASYNC-RECEIPT-ROLLBACK-GAP,
  // F-VERSIONING-ROLLBACK-FINAL-RECEIPT-GAP). Mutations and their receipts only ENQUEUE durable
  // writes here, so the caller's synchronous try/catch can never see a deferred persist failure —
  // e.g. an encrypted secret payload can land durably while its tool_call_receipts insert fails
  // later in the same batch, leaving custody changed with no audit receipt. Callers can pass a
  // guard token from beginReceiptVoidGuard() so this enqueues a final action that — only when one
  // of that mutation's guarded writes failed —
  // (1) re-runs the caller's custody compensation FIRST (the same body as its sync rollback,
  // re-enqueueing the durable reverts so pre-mutation custody is restored), then (2) appends a
  // chained status="failed" void receipt for the same tool, so the WORM ledger self-attests the
  // failure right after the orphan instead of silently asserting success. persistReceipt
  // re-sequences off the durable ledger at insert time, so the void receipt can land even when
  // the voided receipt's own insert is what failed. Both halves are best-effort on a fully-sick
  // DB (nonFatal); the original pendingFailure still surfaces from flush() unchanged.
  enqueueReceiptVoidOnFailure(input: ReceiptVoidOnFailureInput): void {
    const successReceipt = input.receipt;
    const guardStart = typeof input.guard === "number" && Number.isFinite(input.guard)
      ? input.guard
      : 1;
    const guardEnd = this.queuedWriteSequence;
    this.enqueue(() => {
      const guardedFailure = [...this.failedWriteSequences].some((sequence) => sequence >= guardStart && sequence <= guardEnd);
      if (!guardedFailure) return Promise.resolve();
      input.compensate?.();
      const now = new Date().toISOString();
      const voidReceipt: ToolCallReceipt = {
        ...successReceipt,
        id: randomUUID(),
        status: "failed",
        startedAt: now,
        completedAt: now,
        outputHash: undefined,
        idempotencyKey: undefined,
        sequence: undefined,
        previousReceiptHash: undefined,
        receiptHash: undefined,
        safeSummary: undefined,
        metadata: {
          ...(successReceipt.metadata ?? {}),
          voids: successReceipt.id,
          voidReason: input.voidReason
        }
      };
      this.appendReceipt(voidReceipt);
      return Promise.resolve();
    }, { nonFatal: true });
  }

  appendApproval(approval: ApprovalPlan["approval"]): ApprovalPlan["approval"] {
    const ticketMetadata = approval.metadata?.hostExecutionTicket;
    if (!ticketMetadata || typeof ticketMetadata !== "object" || Array.isArray(ticketMetadata)) {
      return appendApprovalImpl(this.ctx, approval);
    }
    const ticketPayloadId = (ticketMetadata as Record<string, unknown>).payloadId;
    if (typeof ticketPayloadId !== "string") return appendApprovalImpl(this.ctx, approval);
    const dependencies = [
      approval.requestReceiptId
        ? this.receiptWriteSequences.get(approval.requestReceiptId)
          ?? this.receiptWriteSequences.get(this.resolveAlias(approval.requestReceiptId))
        : undefined,
      this.encryptedPayloadWriteSequences.get(ticketPayloadId)
    ];
    return this.withQueuedWriteDependencies(
      dependencies,
      "approval request receipt and encrypted payload",
      () => {
        const existing = approval.requestHash
          ? this.dataset.approvals.find((candidate) =>
            candidate.id === approval.id && candidate.requestHash === approval.requestHash
          )
          : undefined;
        if (existing) {
          // A failed prerequisite leaves the optimistic ticket approval in the projection even
          // though its queued upsert was skipped. Re-appending that exact ticket must re-arm its
          // durable write instead of taking appendApproval's requestHash fast-path as success.
          const request = structuredClone(existing);
          this.enqueue(() => persistApprovalImpl(this.ctx, request));
          return existing;
        }
        return appendApprovalImpl(this.ctx, approval);
      }
    );
  }

  appendMemory(memory: MemoryRecord): MemoryRecord {
    return appendMemoryImpl(this.ctx, memory);
  }

  appendFact(fact: FactRecord): FactRecord {
    return appendFactImpl(this.ctx, fact);
  }

  appendProject(project: Project): Project {
    this.clearScopeCache();
    return appendProjectImpl(this.ctx, project);
  }

  appendWorkspace(workspace: Workspace): Workspace {
    this.clearScopeCache();
    return appendWorkspaceImpl(this.ctx, workspace);
  }

  updateWorkspaceSettings(workspaceId: UUID, patch: WorkspaceSettingsPatch): Workspace {
    return updateWorkspaceSettingsImpl(this.ctx, workspaceId, patch);
  }

  setWorkspaceHostExecution(input: Omit<Parameters<typeof setWorkspaceHostExecution>[0], "dataset">): SetWorkspaceHostExecutionResult {
    const result: SetWorkspaceHostExecutionResult = setWorkspaceHostExecution({ ...input, dataset: this.dataset });
    result.receipt = this.appendReceipt(result.receipt);
    if (result.resource) {
      result.workspace = this.updateWorkspaceSettings(input.workspaceId, { allowHostExecution: input.allowHostExecution });
    }
    return result;
  }

  appendActor(actor: HubActor): HubActor {
    this.clearScopeCache();
    return appendActorImpl(this.ctx, actor);
  }

  /**
   * Targeted, window-independent point read of ONE agent identity — the identity read that does
   * NOT go through the hydration window.
   *
   * `this.dataset.actors` is filled by `selectWindowedRows("agent_identities", …)`: a newest-first
   * slice of `refreshRowWindowForTable("agent_identities")` rows (1000 by default). A workspace
   * with more identities than the window simply does not hold its oldest seats in memory, so a
   * caller that answers "does this identity exist here?" from the snapshot answers "no" for rows
   * that exist. This is a keyed select on the primary key instead, so no window size is involved.
   *
   * Scope: `workspace_id` is re-asserted against the RESOLVED workspace ref (aliased/slug inputs
   * map to the durable uuid first) and is the read's security boundary — it can never return an
   * identity from another tenant. `project_id` is deliberately NOT filtered here; the mapped row
   * carries its own `projectId` so the caller can tell "bound to a different project" apart from
   * "does not exist" (see the contract). One row max, one table: no facet hydration, no refresh.
   */
  async readAgentIdentity(input: ReadAgentIdentityInput): Promise<HubActor | undefined> {
    const refs = await this.resolveScope(input.workspaceId);
    const actorId = this.resolveAlias(input.actorId);
    // A non-uuid id can only be a seed/demo alias that was never persisted here. PostgREST would
    // raise 22P02 (`invalid input syntax for type uuid`) on the keyed filter, which would surface
    // as a 500 on a question whose honest answer is "no such identity in this workspace".
    if (!isUuid(actorId)) return undefined;
    const row = await this.selectMaybeSingleRow(
      "agent_identities",
      (query) => query
        .select("*")
        .eq("id", actorId)
        .eq("workspace_id", refs.workspaceId)
        .maybeSingle(),
      "agent identity read failed"
    );
    return row ? mapActorRowImpl(row) : undefined;
  }

  upsertAgentHeartbeat(heartbeat: AgentHeartbeat): AgentHeartbeat {
    return upsertAgentHeartbeatImpl(this.ctx, heartbeat);
  }

  listAgentHeartbeats(input: ListAgentHeartbeatsInput): AgentHeartbeat[] {
    return listAgentHeartbeatsImpl(this.ctx, input);
  }

  setSessionIntentState(input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    sessionId: UUID;
    intent: AgentSessionIntentState | null;
    idempotencyKey?: string;
  }, options?: AppendPersistOptions): { session: AgentSession; receipt: ToolCallReceipt } {
    return setSessionIntentStateImpl(this.ctx, input, options);
  }

  setActorScopeIntentState(input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    intent: AgentSessionIntentState | null;
    idempotencyKey?: string;
  }, options?: AppendPersistOptions): { state?: ActorScopeIntentState; receipt: ToolCallReceipt } {
    return setActorScopeIntentStateImpl(this.ctx, input, options);
  }

  appendGoalProfile(goal: GoalProfile): GoalProfile {
    return appendGoalProfileImpl(this.ctx, goal);
  }

  appendDataset(record: DatasetRecord): DatasetRecord {
    return appendDatasetImpl(this.ctx, record);
  }

  appendDatasetIngest(record: DatasetIngestRecord): DatasetIngestRecord {
    return appendDatasetIngestImpl(this.ctx, record);
  }

  appendDatasetRow(record: DatasetRowRecord): DatasetRowRecord {
    return appendDatasetRowImpl(this.ctx, record);
  }

  appendOperation(record: OperationRecord): OperationRecord {
    return appendOperationImpl(this.ctx, record);
  }

  appendOperationDatasetLink(link: OperationDatasetLink): OperationDatasetLink {
    return appendOperationDatasetLinkImpl(this.ctx, link);
  }

  appendOperationCycle(cycle: OperationCycleRecord): OperationCycleRecord {
    return appendOperationCycleImpl(this.ctx, cycle);
  }

  appendCoachSuppression(record: CoachSuppression): CoachSuppression {
    return appendCoachSuppressionImpl(this.ctx, record);
  }

  createCoachSuppression(
    input: Parameters<typeof createCoachSuppression>[0]
  ): ReturnType<typeof createCoachSuppression> {
    const result = createCoachSuppression({ ...input, dataset: this.dataset });
    this.appendCoachSuppression(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  appendScratchpadNote(record: ScratchpadNote): ScratchpadNote {
    return appendScratchpadNoteImpl(this.ctx, record);
  }

  intakeScratchpadNote(request: ScratchpadIntakeRequest): Promise<ScratchpadIntakeResult> {
    return intakeScratchpadNoteImpl(this.ctx, request);
  }

  findCorrelationPartnerId(input: import("./scratchpad.js").FindCorrelationPartnerInput): Promise<UUID | undefined> {
    return findCorrelationPartnerIdImpl(this.ctx, input);
  }

  appendWorklogEntry(record: WorklogEntry): WorklogEntry {
    return appendWorklogEntryImpl(this.ctx, record);
  }

  appendMetricSnapshot(snapshot: MetricSnapshot): MetricSnapshot {
    return appendMetricSnapshotImpl(this.ctx, snapshot);
  }

  countLedgerWindow(query: LedgerWindowCountQuery): Promise<LedgerWindowCounts> {
    return countLedgerWindowImpl(this.ctx, query);
  }

  appendContextExposures(records: readonly ContextExposureRecord[]): ContextExposureRecord[] {
    return appendContextExposuresImpl(this.ctx, records);
  }

  patchContextExposures(patch: ContextExposurePatch): ContextExposureRecord[] {
    return patchContextExposuresImpl(this.ctx, patch);
  }

  mintJoinInvitation(input: Parameters<typeof mintJoinInvitationImpl>[1]) {
    return mintJoinInvitationImpl(this.ctx, input);
  }

  consumeJoinInvitation(input: Parameters<typeof consumeJoinInvitationImpl>[1]) {
    return consumeJoinInvitationImpl(this.ctx, input);
  }

  revokeJoinInvitation(input: Parameters<typeof revokeJoinInvitationImpl>[1]) {
    return revokeJoinInvitationImpl(this.ctx, input);
  }

  listJoinInvitations(input: Parameters<typeof listJoinInvitationsImpl>[1]) {
    return listJoinInvitationsImpl(this.ctx, input);
  }

  // R01-wire — durable persistence for one tool-invocation saga row. Upsert in memory on id, then
  // enqueue a durable upsert to tool_invocation_sagas so each ledger transition survives a crash.
  appendToolInvocationOutboxRecord(record: ToolInvocationOutboxRecord): ToolInvocationOutboxRecord {
    return appendToolInvocationOutboxRecordImpl(this.ctx, record);
  }

  createScratchpadNote(
    input: Parameters<typeof createScratchpadNote>[0]
  ): ReturnType<typeof createScratchpadNote> {
    const result = createScratchpadNote({ ...input, dataset: this.dataset });
    this.appendScratchpadNote(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  createWorklogEntry(
    input: Parameters<typeof createWorklogEntry>[0]
  ): ReturnType<typeof createWorklogEntry> {
    const result = createWorklogEntry({ ...input, dataset: this.dataset });
    // A84: the worklog row IS the side effect this receipt attests, so a successful append must
    // not leave a permanently-`planned` marker in the ledger. Settle it here, synchronously, so
    // the returned object — which `hub log --json` and the MCP worklog tool serialize verbatim —
    // matches both the durable ledger and InMemoryHubStore.
    //
    // Deferred-write honesty rides the canonical flush-settlement seam rather than a bespoke
    // per-sequence check: the guard opened here spans the queued worklog insert AND this
    // receipt's own insert, so if either fails at flush time the seam appends a chained
    // status="failed" void receipt behind the orphan (and flush still surfaces the original
    // error). No custody to compensate — the worklog row rolls back with its own failed write.
    const guard = this.beginReceiptVoidGuard();
    this.appendWorklogEntry(result.record);
    result.receipt = this.appendReceipt(settleWorklogReceipt(result.receipt));
    this.enqueueReceiptVoidOnFailure({
      receipt: result.receipt,
      voidReason: "worklog-append-durable-write-failed",
      guard
    });
    return result;
  }

  resolveScratchpadNote(
    input: Parameters<typeof resolveScratchpadNote>[0]
  ): ReturnType<typeof resolveScratchpadNote> {
    // appendScratchpadNote (overridden above) upserts in-memory AND enqueues persistScratchpadNote,
    // which already writes status + metadata, so a status flip is durable with no extra SQL.
    const result = resolveScratchpadNote({ ...input, dataset: this.dataset });
    this.appendScratchpadNote(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  appendWorkspaceSetupStep(record: WorkspaceSetupStep): WorkspaceSetupStep {
    return appendWorkspaceSetupStepImpl(this.ctx, record);
  }

  advanceWorkspaceSetupStep(
    input: AdvanceWorkspaceSetupStepStoreInput
  ): ReturnType<typeof advanceWorkspaceSetupStep> {
    const result = advanceWorkspaceSetupStep({ ...input, dataset: this.dataset });
    this.appendWorkspaceSetupStep(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  appendGoalResourceLink(link: GoalResourceLink): GoalResourceLink {
    return appendGoalResourceLinkImpl(this.ctx, link);
  }

  appendContextSource(source: ContextSource): ContextSource {
    return appendContextSourceImpl(this.ctx, source);
  }

  appendDocument(document: DocumentRecord): DocumentRecord {
    return appendDocumentImpl(this.ctx, document);
  }

  // Document-mutation writer helper: keep the in-memory dataset authoritative (full pointer) but
  // enqueue the DURABLE upsert with a NULL current_revision_id so the live circular FK pair is
  // satisfiable before the revision row lands. The pointer is repaired by a later appendDocument.
  private appendDocumentWithNullRevisionPointer(document: DocumentRecord): DocumentRecord {
    return appendDocumentWithNullRevisionPointerImpl(this.ctx, document);
  }

  appendDocumentRevision(revision: DocumentRevision): DocumentRevision {
    return appendDocumentRevisionImpl(this.ctx, revision);
  }

  appendDocumentChunk(chunk: DocumentChunk): DocumentChunk {
    return appendDocumentChunkImpl(this.ctx, chunk);
  }

  appendDocumentIndexJob(job: DocumentIndexJob): DocumentIndexJob {
    return appendDocumentIndexJobImpl(this.ctx, job);
  }

  appendHandoff(handoff: AgentHandoff): AgentHandoff {
    return appendHandoffImpl(this.ctx, handoff);
  }

  appendRun(run: RunRecord): RunRecord {
    return appendRunImpl(this.ctx, run);
  }

  appendRunEvent(event: RunEventRecord): RunEventRecord {
    return appendRunEventImpl(this.ctx, event);
  }

  startRun(input: StartRunInput): RunLifecycleResult {
    return startRunOnStore(this, input);
  }

  recordRunEvent(input: AppendRunEventInput, options?: AppendPersistOptions): RunEventRecord {
    return recordRunEventOnStore(this, input, options);
  }

  listRuns(input: ListRunsInput): RunRecord[] {
    return listRunsFromDataset(this.dataset, input);
  }

  listRunEvents(input: ListRunEventsInput): RunEventRecord[] {
    return listRunEventsFromDataset(this.dataset, input);
  }

  getRunTimeline(input: ListRunEventsInput): RunTimeline {
    return buildRunTimeline(this.dataset, input);
  }

  /** Declared fan-out evidence admits run transitions; the run mechanism itself stays narrow. */
  runLifecycleAdmission(): RunLifecycleAdmission {
    return fanoutRunLifecycleAdmission(this.snapshot());
  }

  finishRun(input: FinishRunInput): RunLifecycleResult {
    return finishRunOnStore(this, input);
  }

  failRun(input: FailRunInput): RunLifecycleResult {
    return failRunOnStore(this, input);
  }

  cancelRun(input: CancelRunInput): RunLifecycleResult {
    return cancelRunOnStore(this, input);
  }

  appendHookEvent(event: HookEventRecord): HookEventRecord {
    return appendHookEventImpl(this.ctx, event);
  }

  /**
   * Source-bounded read for `hub hooks`. The ordinary host hydration intentionally keeps only the
   * newest event window; applying `--since` after that snapshot can silently omit older matching
   * rows. This read pushes the lower bound into PostgREST and pages the complete selected range.
   */
  async readHooksTargeted(input: {
    workspaceId: UUID;
    projectId?: UUID;
    since?: string;
  }): Promise<{ profiles: AgentHarnessProfile[]; recentEvents: HookEventRecord[]; windowBounded: boolean }> {
    const [profileRows, eventRows] = await Promise.all([
      this.selectWindowedRows(
        "agent_harness_profiles",
        "*",
        (query) => projectScopedRows(query.eq("workspace_id", input.workspaceId), input.projectId)
      ),
      input.since
        ? this.selectRowsPaged("hook_events", "*", (query) =>
            projectScopedRows(query.eq("workspace_id", input.workspaceId), input.projectId)
              .gte("created_at", input.since)
              .order("created_at", { ascending: true })
              .order("id", { ascending: true }), refreshEventPageSize())
        : this.selectRecentEventRows(
            "hook_events",
            "*",
            (query) => projectScopedRows(query.eq("workspace_id", input.workspaceId), input.projectId)
          )
    ]);
    return {
      profiles: profileRows.map(mapHarnessProfileRowImpl),
      recentEvents: eventRows.map(mapHookEventRowImpl),
      windowBounded: !input.since && eventRows.length >= refreshEventWindow()
    };
  }

  appendHookCloseoutAtomic(input: HostHookCloseoutAtomicInput, appendUnit: () => void): void {
    if (this.hookCloseoutWriteCapture) {
      throw new Error("Atomic hook closeout capture cannot be nested.");
    }
    const capture: HookCloseoutWriteCapture = { writes: [] };
    this.hookCloseoutWriteCapture = capture;
    try {
      appendUnit();
    } finally {
      this.hookCloseoutWriteCapture = undefined;
    }

    const sequence = this.enqueue(async () => {
      await persistHookCloseoutAtomicImpl(this.ctx, input, async () => {
        for (const write of capture.writes) {
          try {
            await write.action();
          } catch (error) {
            if (!write.options?.nonFatal) throw error;
            console.warn(
              "[serai] non-fatal closeout fallback persistence action failed:",
              redactDiagnosticsText(
                transientErrorMessage(error) || "Closeout fallback failed without a safe diagnostic."
              )
            );
          }
        }
      });
    }, { origin: "appendHookCloseoutAtomic" });
    this.receiptWriteSequences.set(input.receipt.id, sequence);
    this.receiptWriteSequences.set(this.resolveAlias(input.receipt.id), sequence);
  }

  appendPolicyDecisionEvent(event: PolicyDecisionEvent): PolicyDecisionEvent {
    return appendPolicyDecisionEventImpl(this.ctx, event);
  }

  appendPolicyBundle(bundle: PolicyBundleRecord): PolicyBundleRecord {
    return appendPolicyBundleImpl(this.ctx, bundle);
  }

  upsertPolicyRule(rule: PolicyRuleRecord): PolicyRuleRecord {
    return upsertPolicyRuleImpl(this.ctx, rule);
  }

  setPolicyBundleStatus(input: SetPolicyBundleStatusInput): PolicyBundleRecord {
    return setPolicyBundleStatusImpl(this.ctx, input);
  }

  appendRetrievalReceipt(receipt: RetrievalReceipt): RetrievalReceipt {
    return appendRetrievalReceiptImpl(this.ctx, receipt);
  }

  appendRetrievalUsage(record: RetrievalUsageRecord): RetrievalUsageRecord {
    return appendRetrievalUsageImpl(this.ctx, record);
  }


  appendSkillAttributionEvent(event: SkillAttributionEvent, options?: AppendPersistOptions): SkillAttributionEvent {
    return appendSkillAttributionEventImpl(this.ctx, event, options);
  }

  appendForgeActionEvent(event: ForgeActionEvent, options?: AppendPersistOptions): ForgeActionEvent {
    return appendForgeActionEventImpl(this.ctx, event, options);
  }
  appendSkillUsage(record: SkillUsageRecord, options?: AppendPersistOptions): SkillUsageRecord {
    return appendSkillUsageImpl(this.ctx, record, options);
  }

  countSkillRatingsSince(input: { workspaceId: UUID; skillIds: UUID[]; since: string }): Promise<Map<UUID, number>> {
    return countSkillRatingsSinceImpl(this.ctx, input);
  }

  appendSkillOutcomeEvent(event: SkillOutcomeEvent, options?: AppendPersistOptions): SkillOutcomeEvent {
    return appendSkillOutcomeEventImpl(this.ctx, event, options);
  }

  appendSkillCandidate(skill: SkillCandidate): SkillCandidate {
    return appendSkillCandidateImpl(this.ctx, skill);
  }

  /**
   * Audience rows are hydrated through a bounded workspace window, while targeted skill reads
   * deliberately reach outside that window. Complete the authorization projection for exactly
   * those candidates before evaluating visibility; otherwise a missing private marking can fall
   * through to the broader legacy project/global scope.
   */
  private async hydrateTargetedSkillAudience(
    workspaceId: UUID,
    projectId: UUID | undefined,
    skills: readonly Pick<SkillCandidate, "id" | "actorId">[],
    viewerActorId?: UUID
  ): Promise<void> {
    const actorIds = [...new Set([
      ...skills.map((skill) => skill.actorId),
      viewerActorId ? this.resolveAlias(viewerActorId) : undefined
    ].filter((id): id is UUID => Boolean(id) && isUuid(id)))];
    // Same scope the windowed refresh applies to `agent_identities` (this workspace; global or this
    // project): the point read completes that projection past its row window, it never widens it
    // to an identity bound to another project. Bounded by the distinct authors of the candidates.
    const [, actorRows] = await Promise.all([
      this.hydrateTargetedAudience(workspaceId, "skill", skills.map((skill) => skill.id)),
      actorIds.length === 0
        ? Promise.resolve([])
        : this.selectRowsPaged("agent_identities", "*", (query) =>
            projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
              .in("id", actorIds))
    ]);
    if (actorRows.length === 0) return;
    // Replace only the identities the read returned. An identity the read did not return stays as
    // the snapshot holds it: `appendActor` queues its insert, so a just-registered identity is in
    // memory before its row exists and must not be evicted by a read that races that write.
    const loaded = actorRows.map(mapActorRowImpl).filter((actor) => actor.workspaceId === workspaceId);
    const loadedIds = new Set(loaded.map((actor) => actor.id));
    this.dataset.actors = this.dataset.actors
      .filter((actor) => !(actor.workspaceId === workspaceId && loadedIds.has(actor.id)))
      .concat(loaded);
  }

  /**
   * Point-read the authoritative audience rows (markings, grants, crew members) for exactly these
   * resources, replacing whatever the windowed refresh left for them. A caller about to admit a
   * resource by its audience uses this so a private marking older than the newest
   * `resource_scope_bindings` window cannot read as "unmarked" and fall back to the wider scope
   * audience. Workspace- and kind-scoped: the ids never widen the read past this tenant.
   */
  async ensureResourceAudienceLoaded(input: {
    workspaceId: UUID;
    resourceKind: ShareableResourceKind;
    resourceIds: readonly UUID[];
  }): Promise<void> {
    await this.hydrateTargetedAudience(input.workspaceId, input.resourceKind, input.resourceIds);
  }

  private async hydrateTargetedAudience(
    workspaceId: UUID,
    resourceKind: ShareableResourceKind,
    resourceIds: readonly UUID[]
  ): Promise<void> {
    const ids = [...new Set(resourceIds)].filter(Boolean);
    if (ids.length === 0) return;
    const [markingRows, grantRows] = await Promise.all([
      this.selectRowsPaged("resource_scope_bindings", "*", (query) => query
        .eq("workspace_id", workspaceId)
        .eq("resource_kind", resourceKind)
        .in("resource_id", ids)),
      this.selectRowsPaged("resource_share_grants", "*", (query) => query
        .eq("workspace_id", workspaceId)
        .eq("resource_kind", resourceKind)
        .in("resource_id", ids))
    ]);
    const markings: ResourceMarking[] = markingRows.map((row) => ({
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      resourceKind: String(row.resource_kind) as ShareableResourceKind,
      resourceId: String(row.resource_id),
      audience: String(row.audience) as ResourceMarking["audience"],
      maxAudience: getRowString(row, "max_audience") as ResourceMarking["maxAudience"],
      seatOwnerId: getRowString(row, "seat_owner_id"),
      crewId: getRowString(row, "crew_id"),
      projectId: getRowString(row, "project_id"),
      createdBy: getRowString(row, "created_by"),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    }));
    const grants: ResourceShareGrant[] = grantRows.map((row) => ({
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      resourceKind: String(row.resource_kind) as ShareableResourceKind,
      resourceId: String(row.resource_id),
      granteeWorkspaceId: String(row.grantee_workspace_id),
      granteeOwnerId: getRowString(row, "grantee_owner_id"),
      permission: String(row.permission) as ResourceShareGrant["permission"],
      status: String(row.status) as ResourceShareGrant["status"],
      grantedBy: getRowString(row, "granted_by") ?? "",
      grantedAt: String(row.granted_at),
      expiresAt: String(row.expires_at),
      revokedAt: getRowString(row, "revoked_at"),
      revokedBy: getRowString(row, "revoked_by"),
      sourceReceiptIds: getRowArray(row, "source_receipt_ids"),
      metadata: (row.metadata as Record<string, unknown> | null) ?? undefined
    }));
    const targetedIds = new Set(ids);
    this.dataset.resourceMarkings = this.dataset.resourceMarkings
      .filter((marking) => !(
        marking.workspaceId === workspaceId &&
        marking.resourceKind === resourceKind &&
        targetedIds.has(marking.resourceId)
      ))
      .concat(markings);
    this.dataset.resourceShareGrants = this.dataset.resourceShareGrants
      .filter((grant) => !(
        grant.workspaceId === workspaceId &&
        grant.resourceKind === resourceKind &&
        targetedIds.has(grant.resourceId)
      ))
      .concat(grants);

    const crewIds = [...new Set(markings.map((marking) => marking.crewId).filter((id): id is UUID => Boolean(id)))];
    if (crewIds.length === 0) return;
    const memberRows = await this.selectRowsPaged("resource_crew_members", "*", (query) => query
      .eq("workspace_id", workspaceId)
      .in("crew_id", crewIds));
    const members: ResourceCrewMember[] = memberRows.map((row) => ({
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      crewId: String(row.crew_id),
      ownerId: String(row.owner_id),
      memberId: getRowString(row, "member_id"),
      role: getRowString(row, "role") as ResourceCrewMember["role"],
      addedBy: getRowString(row, "added_by") ?? "",
      createdAt: String(row.created_at)
    }));
    const targetedCrewIds = new Set(crewIds);
    this.dataset.resourceCrewMembers = this.dataset.resourceCrewMembers
      .filter((member) => !(member.workspaceId === workspaceId && targetedCrewIds.has(member.crewId)))
      .concat(members);
  }

  // D2: store-side skill embedding ANN. Primary path is the Supabase RPC (SQL ANN over the
  // existing index, space-filtered). Any RPC failure (missing function pre-migration, permission,
  // transport) degrades to the guarded cosine scan over the hydrated dataset — the surface never
  // bricks, matching the searchDocumentsSemantic posture.
  async searchSkillsByEmbedding(input: SearchSkillsByEmbeddingInput): Promise<SkillCandidate[]> {
    if (!input.queryEmbedding?.length) return [];
    let candidates: SkillCandidate[];
    try {
      candidates = await searchSkillsByEmbeddingImpl(this.ctx, input);
    } catch {
      candidates = searchSkillCandidatesByEmbedding(this.dataset.skills, input);
    }
    await this.hydrateTargetedSkillAudience(input.workspaceId, input.projectId, candidates, input.viewerActorId);
    return candidates;
  }

  /** Targeted discovery read: one compact skill_candidates query, no body or embedding columns. */
  async listSkillSummariesTargeted(input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    scope?: "global" | "project";
    query?: string;
    limit?: number;
  }): Promise<SkillListSummary[]> {
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 50)));
    const windowRows = await this.selectRows("skill_candidates", SKILL_LIST_SELECT_COLUMNS, (query) =>
      projectScopedRows(query.eq("workspace_id", input.workspaceId), input.projectId)
        .order("updated_at", { ascending: false })
        .order("id", { ascending: true })
        .limit(200)
    );
    const exactKeys = input.query?.trim()
      ? canonicalSkillReadKeys({ ...input, requested: input.query })
      : [];
    const exactRows = exactKeys.length > 0
      ? await this.selectRows("skill_candidates", SKILL_LIST_SELECT_COLUMNS, (query) =>
          projectScopedRows(query.eq("workspace_id", input.workspaceId), input.projectId)
            .in("canonical_key", exactKeys)
            .order("updated_at", { ascending: false })
            .order("id", { ascending: true })
        )
      : [];
    const mapped = mergeSkillRowsById(windowRows, exactRows).map(mapSkillRow);
    await this.hydrateTargetedSkillAudience(input.workspaceId, input.projectId, mapped, input.actorId);
    const needle = input.query?.trim().toLowerCase();
    return collapseSkillCandidatesForRead(mapped
      .filter((skill) => isSkillLoadableByActor({ dataset: this.dataset, ...input, skill }))
      .filter((skill) => !input.scope || skill.scope === input.scope)
      .filter((skill) => !needle || [skill.name, skill.description, skill.triggerReason]
        .join(" ")
        .toLowerCase()
        .includes(needle)))
      .map((skill) => {
        const rawBodySize = skill.metadata?.bodySize;
        const bodySize = typeof rawBodySize === "number" && Number.isFinite(rawBodySize)
          ? Math.max(0, Math.floor(rawBodySize))
          : null;
        return skillListSummaryFromCandidate(skill, { bodySize });
      })
      .sort((left, right) => {
        return skillStatusReadRank(left.status) - skillStatusReadRank(right.status) ||
          left.name.localeCompare(right.name) || left.id.localeCompare(right.id);
      })
      .slice(0, limit);
  }

  /** Full bodies without vector payloads; used by explicit body-serving paths and lexical find. */
  async listSkillBodiesTargeted(input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    scope?: "global" | "project";
    query?: string;
    limit?: number;
  }): Promise<{ candidates: SkillCandidate[]; skills: SkillReadRecord[] }> {
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 50)));
    const windowRows = await this.selectRows("skill_candidates", SKILL_BODY_SELECT_COLUMNS, (query) =>
      projectScopedRows(query.eq("workspace_id", input.workspaceId), input.projectId)
        .order("updated_at", { ascending: false })
        .order("id", { ascending: true })
        .limit(200)
    );
    const exactKeys = input.query?.trim()
      ? canonicalSkillReadKeys({ ...input, requested: input.query })
      : [];
    const exactRows = exactKeys.length > 0
      ? await this.selectRows("skill_candidates", SKILL_BODY_SELECT_COLUMNS, (query) =>
          projectScopedRows(query.eq("workspace_id", input.workspaceId), input.projectId)
            .in("canonical_key", exactKeys)
            .order("updated_at", { ascending: false })
            .order("id", { ascending: true })
        )
      : [];
    const mapped = mergeSkillRowsById(windowRows, exactRows).map(mapSkillRow);
    await this.hydrateTargetedSkillAudience(input.workspaceId, input.projectId, mapped, input.actorId);
    const needle = input.query?.trim().toLowerCase();
    const candidates = collapseSkillCandidatesForRead(mapped
      .filter((skill) => isSkillLoadableByActor({ dataset: this.dataset, ...input, skill }))
      .filter((skill) => !input.scope || skill.scope === input.scope)
      .filter((skill) => !needle || [skill.name, skill.description, skill.triggerReason, skill.draftContent]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(needle)))
      .sort((left, right) =>
        skillStatusReadRank(left.status) - skillStatusReadRank(right.status) ||
        left.name.localeCompare(right.name) || left.id.localeCompare(right.id)
      )
      .slice(0, limit);
    return {
      candidates,
      skills: candidates.map((skill) => skillReadRecordFromCandidate({ skills: candidates }, skill))
    };
  }

  /** Resolve exact UUIDs directly; resolve names/slugs by canonical key before bounded summaries. */
  async getSkillTargeted(input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    requested: string;
  }): Promise<{ candidate?: SkillCandidate; skill?: SkillReadRecord; summaries: SkillListSummary[] }> {
    if (isUuid(input.requested)) {
      const rows = await this.selectRows("skill_candidates", SKILL_BODY_SELECT_COLUMNS, (query) =>
        projectScopedRows(query.eq("workspace_id", input.workspaceId), input.projectId)
          .eq("id", input.requested)
          .limit(1)
      );
      const candidate = rows[0] ? mapSkillRow(rows[0]) : undefined;
      if (candidate) await this.hydrateTargetedSkillAudience(input.workspaceId, input.projectId, [candidate], input.actorId);
      if (!candidate || !isSkillLoadableByActor({ dataset: this.dataset, ...input, skill: candidate })) {
        return { summaries: [] };
      }
      return {
        candidate,
        skill: skillReadRecordFromCandidate({ skills: [candidate] }, candidate),
        summaries: [skillListSummaryFromCandidate(candidate)]
      };
    }
    const exactKeys = canonicalSkillReadKeys({ ...input, requested: input.requested });
    const exactRows = exactKeys.length > 0
      ? await this.selectRows("skill_candidates", SKILL_BODY_SELECT_COLUMNS, (query) =>
          projectScopedRows(query.eq("workspace_id", input.workspaceId), input.projectId)
            .in("canonical_key", exactKeys)
            .order("updated_at", { ascending: false })
            .order("id", { ascending: true })
        )
      : [];
    const exactCandidates = exactRows.map(mapSkillRow);
    if (exactCandidates.length > 0) {
      await this.hydrateTargetedSkillAudience(input.workspaceId, input.projectId, exactCandidates, input.actorId);
    }
    const exactCandidate = preferredExactSkillCandidate(
      exactCandidates.filter((skill) => isSkillLoadableByActor({ dataset: this.dataset, ...input, skill })),
      input.projectId
    );
    if (exactCandidate) {
      return {
        candidate: exactCandidate,
        skill: skillReadRecordFromCandidate({ skills: [exactCandidate] }, exactCandidate),
        summaries: [skillListSummaryFromCandidate(exactCandidate)]
      };
    }
    const summaries = await this.listSkillSummariesTargeted({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      limit: 200
    });
    const requestedSlug = slugifySkillName(input.requested);
    const match = summaries.find((skill) =>
      skill.id === input.requested ||
      skill.name === input.requested ||
      skill.slug === requestedSlug
    );
    if (!match) return { summaries };
    const rows = await this.selectRows("skill_candidates", SKILL_BODY_SELECT_COLUMNS, (query) =>
      projectScopedRows(query.eq("workspace_id", input.workspaceId), input.projectId)
        .eq("id", match.id)
        .limit(1)
    );
    const candidate = rows[0] ? mapSkillRow(rows[0]) : undefined;
    if (candidate) await this.hydrateTargetedSkillAudience(input.workspaceId, input.projectId, [candidate], input.actorId);
    return candidate && isSkillLoadableByActor({ dataset: this.dataset, ...input, skill: candidate })
      ? { candidate, skill: skillReadRecordFromCandidate({ skills: [candidate] }, candidate), summaries }
      : { summaries };
  }

  upsertSkillSyncState(state: SkillSyncState): SkillSyncState {
    return upsertSkillSyncStateImpl(this.ctx, state);
  }

  listSkillSyncStates(input: { workspaceId: UUID; projectId?: UUID; scope?: SkillSyncState["scope"] }): SkillSyncState[] {
    return this.dataset.skillSyncStates.filter((item) => {
      if (item.workspaceId !== input.workspaceId) return false;
      if (input.scope && item.scope !== input.scope) return false;
      if (item.scope === "global") return true;
      return Boolean(input.projectId && item.projectId === input.projectId);
    });
  }

  appendSkillTombstone(tombstone: SkillTombstone): SkillTombstone {
    return appendSkillTombstoneImpl(this.ctx, tombstone);
  }

  listSkillTombstones(input: {
    workspaceId: UUID;
    projectId?: UUID;
    slug?: string;
    canonicalKey?: string;
    archivedSkillId?: UUID;
    cause?: SkillTombstone["cause"];
    limit?: number;
  }): SkillTombstone[] {
    const limit = input.limit === undefined ? undefined : Math.max(0, Math.floor(input.limit));
    const rows = this.dataset.skillTombstones
      .filter((item) => {
        if (item.workspaceId !== input.workspaceId) return false;
        if (item.scope === "project" && (!input.projectId || item.projectId !== input.projectId)) return false;
        if (input.slug && item.slug !== input.slug) return false;
        if (input.canonicalKey && item.canonicalKey !== input.canonicalKey) return false;
        if (input.archivedSkillId && item.archivedSkillId !== input.archivedSkillId) return false;
        if (input.cause && item.cause !== input.cause) return false;
        return true;
      })
      .sort((left, right) => compareIsoInstants(right.archivedAt, left.archivedAt) || left.id.localeCompare(right.id));
    return limit === undefined ? rows : rows.slice(0, limit);
  }

  appendSkillImprovement(recommendation: SkillImprovementRecommendation): SkillImprovementRecommendation {
    return appendSkillImprovementImpl(this.ctx, recommendation);
  }

  appendHealthScoreSnapshot(snapshot: HealthScoreSnapshot): HealthScoreSnapshot {
    return appendHealthScoreSnapshotImpl(this.ctx, snapshot);
  }

  listHealthScoreSnapshots(input: { workspaceId: UUID; projectId?: UUID; limit?: number }): HealthScoreSnapshot[] {
    const limit = input.limit === undefined ? undefined : Math.max(0, Math.floor(input.limit));
    const rows = this.dataset.healthScoreSnapshots
      .filter((item) => {
        if (item.workspaceId !== input.workspaceId) return false;
        if (input.projectId === undefined) return item.scope === "global" || !item.projectId;
        return item.projectId === input.projectId;
      })
      .sort((left, right) => compareIsoInstants(right.computedAt, left.computedAt) || compareIsoInstants(right.createdAt, left.createdAt));
    return limit === undefined ? rows : rows.slice(0, limit);
  }

  listSkillImprovements(input: { workspaceId: UUID; projectId?: UUID; status?: SkillImprovementRecommendation["status"]; limit?: number }): SkillImprovementRecommendation[] {
    const limit = input.limit === undefined ? undefined : Math.max(0, Math.floor(input.limit));
    const rows = this.dataset.skillImprovements
      .filter((item) => {
        if (item.workspaceId !== input.workspaceId) return false;
        if (input.status ? item.status !== input.status : item.status !== "open" && item.status !== "in-progress") return false;
        if (item.scope === "global") return true;
        return Boolean(input.projectId && item.projectId === input.projectId);
      })
      .sort((left, right) => compareIsoInstants(right.updatedAt, left.updatedAt));
    return limit === undefined ? rows : rows.slice(0, limit);
  }

  appendSkillForgeObservation(observation: SkillForgeObservation): SkillForgeObservation {
    return appendSkillForgeObservationImpl(this.ctx, observation);
  }

  appendSkillForgeCluster(cluster: SkillForgeCluster): SkillForgeCluster {
    return appendSkillForgeClusterImpl(this.ctx, cluster);
  }

  async compareAndSetSkillForgeCluster(cluster: SkillForgeCluster, expectedRevision: number): Promise<boolean> {
    const applied = await compareAndSetSkillForgeClusterImpl(this.ctx, cluster, expectedRevision);
    if (!applied) return false;
    const index = this.dataset.skillForgeClusters.findIndex((item) => item.id === cluster.id);
    if (index >= 0) this.dataset.skillForgeClusters[index] = cluster;
    else this.dataset.skillForgeClusters.push(cluster);
    return true;
  }

  appendSkillForgeFeedback(feedback: SkillForgeFeedback): SkillForgeFeedback {
    return appendSkillForgeFeedbackImpl(this.ctx, feedback);
  }

  appendToolEnrichmentFeedback(feedback: ToolEnrichmentFeedback): ToolEnrichmentFeedback {
    return appendToolEnrichmentFeedbackImpl(this.ctx, feedback);
  }

  appendToolTrustPreset(preset: ToolTrustPreset): ToolTrustPreset {
    return appendToolTrustPresetImpl(this.ctx, preset);
  }

  appendHarnessProfile(profile: AgentHarnessProfile): AgentHarnessProfile {
    return appendHarnessProfileImpl(this.ctx, profile);
  }

  applyMode(input: ApplyModeInput): ApplyModeResult {
    return applyModeOnStore(this, input);
  }

  clearMode(input: ClearModeInput): ClearModeResult {
    return clearModeOnStore(this, input);
  }

  appendRecipe(recipe: CapabilityRecipe): CapabilityRecipe {
    return appendRecipeImpl(this.ctx, recipe);
  }

  appendRecipeVersion(version: CapabilityRecipeVersion): CapabilityRecipeVersion {
    return appendRecipeVersionImpl(this.ctx, version);
  }

  appendRecipeRunPlan(plan: RecipeRunPlan): RecipeRunPlan {
    return appendRecipeRunPlanImpl(this.ctx, plan);
  }

  appendAgentTemplate(template: AgentTemplate): AgentTemplate {
    return appendAgentTemplateImpl(this.ctx, template);
  }

  appendAgentTemplateVersion(version: AgentTemplateVersion): AgentTemplateVersion {
    return appendAgentTemplateVersionImpl(this.ctx, version);
  }

  appendAgentTemplateInstall(install: AgentTemplateInstall): AgentTemplateInstall {
    return appendAgentTemplateInstallImpl(this.ctx, install);
  }

  importAgentTemplate(input: AgentTemplateImportInput): AgentTemplateImportResult {
    // B12 — the live agent_template/version FK pair is circular and non-deferrable:
    //   agent_templates.current_version_id    -> agent_template_versions(id)  [nullable, set null]
    //   agent_template_versions.template_id   -> agent_templates(id)          [NOT NULL, cascade]
    // The shared importer enqueues version-before-template (and the template already points at the
    // version), so both immediate FKs fail. Capture the two appends, then re-enqueue the durable
    // writes in FK-safe order: template(current_version_id=NULL) -> version -> template(real pointer).
    // The receipt/resourceVersion the importer appends BEFORE the template still enqueue normally;
    // none of them FK onto the template/version pair, so their order is unaffected. The in-memory
    // dataset is left fully consistent (real pointer) by the shared importer. Mirrors B5/B9.
    const previousCapture = this.agentTemplateImportCapture;
    const capture: { template?: AgentTemplate; version?: AgentTemplateVersion } = {};
    this.agentTemplateImportCapture = capture;
    let result: AgentTemplateImportResult;
    try {
      result = importAgentTemplateOnStore(this, input);
    } finally {
      this.agentTemplateImportCapture = previousCapture;
    }
    const { template, version } = capture;
    if (template && version) {
      // 1. template with NULL current_version_id (its only outstanding FK is satisfiable now).
      this.enqueue(() => this.persistAgentTemplate(template, { currentVersionId: null }));
      // 2. version (its template_id FK target now exists).
      this.enqueue(() => this.persistAgentTemplateVersion(version));
      // 3. template again with the real current_version_id (the version row now exists).
      this.enqueue(() => this.persistAgentTemplate(template, { currentVersionId: version.id }));
    } else {
      // Defensive: if the importer's contract changed, fall back to the plain (in-memory-faithful)
      // persists so nothing silently goes un-persisted.
      if (template) this.enqueue(() => this.persistAgentTemplate(template));
      if (version) this.enqueue(() => this.persistAgentTemplateVersion(version));
    }
    return result;
  }

  planAgentTemplateInstall(input: AgentTemplatePlanInstallInput): AgentTemplateInstallPlan {
    return planAgentTemplateInstallOnStore(this, input);
  }

  installAgentTemplate(input: AgentTemplateInstallInput): AgentTemplateInstallResult {
    return installAgentTemplateOnStore(this, input);
  }

  async installAgentTemplateAtomic(input: AgentTemplateInstallInput): Promise<AgentTemplateInstallResult> {
    const snapshot = this.snapshot();
    const template = resolveAgentTemplate(snapshot, input);
    if (!template) throw new Error("Agent template not found in this workspace/project scope.");
    const version = currentAgentTemplateVersion(snapshot, template, input.versionId);
    if (!version) throw new Error("Agent template has no version to install.");
    const plan = planAgentTemplateInstallOnStore(this, input);
    if (plan.status === "blocked") {
      throw new Error(`Agent template install is blocked: ${plan.blockedRefs.join(", ")}. Nothing was written.`);
    }
    await this.flush();
    const claimToken = randomUUID();
    const installId = deterministicUuid(`agent-template-install:${input.workspaceId}:${input.projectId ?? "global"}:${template.id}`);
    const { data, error } = await this.client.rpc("claim_agent_template_install", {
      p_install_id: installId,
      p_workspace_id: this.ctx.resolveAlias(input.workspaceId),
      p_project_id: input.projectId ? this.ctx.resolveAlias(input.projectId) : null,
      p_template_id: this.ctx.resolveAlias(template.id),
      p_template_version_id: this.ctx.resolveAlias(version.id),
      p_actor_id: this.ctx.resolveAlias(input.actorId),
      p_surface: input.surface,
      p_claim_token: claimToken
    });
    if (error) throw new Error(`claim_agent_template_install failed: ${error.message}`);
    const envelope = data as { acquired?: unknown; install?: DbRecord } | null;
    if (!envelope?.install) throw new Error("claim_agent_template_install returned no install row.");
    const claimed = mapAgentTemplateInstallRow(envelope.install);
    const claimedIndex = this.dataset.agentTemplateInstalls.findIndex((install) => install.id === claimed.id);
    if (claimedIndex >= 0) this.dataset.agentTemplateInstalls[claimedIndex] = claimed;
    else this.dataset.agentTemplateInstalls.push(claimed);
    if (envelope.acquired !== true && claimed.status === "installing") {
      throw new Error("Agent template installation is already in progress for this workspace/project scope. Retry after the active install finishes or its lease expires.");
    }
    const result = installAgentTemplateOnStore(this, input);
    await this.flush();
    return result;
  }

  uninstallAgentTemplate(input: AgentTemplateUninstallInput): AgentTemplateUninstallResult {
    return uninstallAgentTemplateOnStore(this, input);
  }

  appendWorkflowSchedule(schedule: WorkflowSchedule): WorkflowSchedule {
    return appendWorkflowScheduleImpl(this.ctx, schedule);
  }

  appendWorkflowTask(task: WorkflowTask): WorkflowTask {
    return appendWorkflowTaskImpl(this.ctx, task);
  }

  appendDelegationRecord(record: DelegationRecord): DelegationRecord {
    return appendDelegationRecordImpl(this.ctx, record);
  }

  appendTool(tool: ToolCatalogEntry): ToolCatalogEntry {
    return appendToolImpl(this.ctx, tool);
  }

  compareAndApplyToolCatalogReconcile(
    input: CompareAndApplyToolCatalogReconcileInput
  ): Promise<ToolCatalogEntry[]> {
    return compareAndApplyToolCatalogReconcileImpl(this.ctx, input);
  }

  appendDelegationMessage(message: DelegationMessage): DelegationMessage {
    return appendDelegationMessageImpl(this.ctx, message);
  }

  appendCompactionArtifact(artifact: CompactionArtifact): CompactionArtifact {
    return appendCompactionArtifactImpl(this.ctx, artifact);
  }

  appendAcpSession(session: AcpSession): AcpSession {
    return appendAcpSessionImpl(this.ctx, session);
  }

  appendAcpCapabilitySnapshot(snapshot: AcpCapabilitySnapshot): AcpCapabilitySnapshot {
    return appendAcpCapabilitySnapshotImpl(this.ctx, snapshot);
  }

  appendTriggerRegistration(registration: TriggerRegistration): TriggerRegistration {
    return appendTriggerRegistrationImpl(this.ctx, registration);
  }

  appendInboundEvent(event: InboundEventRecord): InboundEventRecord {
    return appendInboundEventImpl(this.ctx, event);
  }

  appendSoulProfile(profile: SoulProfile): SoulProfile {
    return appendSoulProfileImpl(this.ctx, profile);
  }

  appendSoulEvent(event: SoulEvolutionEvent): SoulEvolutionEvent {
    return appendSoulEventImpl(this.ctx, event);
  }

  appendWorkspaceMember(member: WorkspaceMember): WorkspaceMember {
    this.clearScopeCache();
    return appendWorkspaceMemberImpl(this.ctx, member);
  }

  updateWorkspaceMember(member: WorkspaceMember): WorkspaceMember {
    this.clearScopeCache();
    return updateWorkspaceMemberImpl(this.ctx, member);
  }

  appendOwnerApiKey(key: OwnerApiKeyRecord): OwnerApiKeyRecord {
    return appendOwnerApiKeyImpl(this.ctx, key);
  }

  updateOwnerApiKey(key: OwnerApiKeyRecord): OwnerApiKeyRecord {
    return updateOwnerApiKeyImpl(this.ctx, key);
  }

  appendKeyRecord(key: KeyRecord): KeyRecord {
    const before = this.queuedWriteSequence;
    const appended = appendKeyRecordImpl(this.ctx, key);
    if (this.queuedWriteSequence > before) {
      this.keyRecordWriteSequences.set(key.id, this.queuedWriteSequence);
    }
    return appended;
  }

  deleteKeyRecord(keyId: UUID): KeyRecord | undefined {
    return deleteKeyRecordImpl(this.ctx, keyId);
  }

  appendEncryptedPayload(payload: EncryptedPayload): EncryptedPayload {
    const before = this.queuedWriteSequence;
    const appended = this.withQueuedWriteDependencies(
      [this.keyRecordWriteSequences.get(payload.keyId)],
      "encrypted payload key",
      () => appendEncryptedPayloadImpl(this.ctx, payload)
    );
    if (this.queuedWriteSequence > before) {
      this.encryptedPayloadWriteSequences.set(payload.id, this.queuedWriteSequence);
    }
    return appended;
  }

  replaceEncryptedPayload(previousId: UUID, payload: EncryptedPayload): EncryptedPayload {
    return replaceEncryptedPayloadImpl(this.ctx, previousId, payload);
  }

  deleteEncryptedPayload(payloadId: UUID): EncryptedPayload | undefined {
    return deleteEncryptedPayloadImpl(this.ctx, payloadId);
  }

  consumeApproval(approvalId: UUID, receiptId: UUID, consumedAt = new Date().toISOString()): ApprovalPlan["approval"] | undefined {
    const resolvedReceiptId = this.resolveAlias(receiptId);
    const receipt = this.dataset.receipts.find((item) =>
      item.id === receiptId || this.resolveAlias(item.id) === resolvedReceiptId
    );
    if (
      receipt?.metadata?.hostCommand !== true
      || typeof receipt.metadata.hostCommandResultPayloadId !== "string"
    ) {
      return consumeApprovalImpl(this.ctx, approvalId, receiptId, consumedAt);
    }
    return this.withQueuedWriteDependencies(
      [
        this.receiptWriteSequences.get(receiptId)
          ?? this.receiptWriteSequences.get(resolvedReceiptId),
        this.encryptedPayloadWriteSequences.get(receipt.metadata.hostCommandResultPayloadId)
      ],
      "host-command final receipt and encrypted payload",
      () => consumeApprovalImpl(this.ctx, approvalId, receiptId, consumedAt)
    );
  }

  async reserveApprovalConsumption(approvalId: UUID, reservationId: UUID, consumedAt = new Date().toISOString()): Promise<ApprovalPlan["approval"] | undefined> {
    return reserveApprovalConsumptionImpl(this.ctx, approvalId, reservationId, consumedAt);
  }

  releaseApprovalConsumption(approvalId: UUID, receiptId: UUID): ApprovalPlan["approval"] | undefined {
    return releaseApprovalConsumptionImpl(this.ctx, approvalId, receiptId);
  }

  async releaseApprovalConsumptionReservation(approvalId: UUID, reservationId: UUID): Promise<ApprovalPlan["approval"] | undefined> {
    return releaseApprovalConsumptionReservationImpl(this.ctx, approvalId, reservationId);
  }

  listPendingApprovals(input: ListPendingApprovalsInput): ListPendingApprovalsResult {
    // P4.R5: pure scoped read of the in-memory dataset projection (no decide path).
    return listPendingApprovalsFromDataset(this.dataset, input);
  }

  decideApproval(input: DecideApprovalStoreInput): { approval: ApprovalPlan["approval"]; receipt: ToolCallReceipt } {
    // The decision and receipt commit together. A lost response can hide a committed
    // winner, so emitting a compensating void on a transport failure would be incorrect.
    return decideApproval(this.ctx, input);
  }

  expireApproval(input: ExpireApprovalStoreInput): { approval: ApprovalPlan["approval"]; receipt: ToolCallReceipt } {
    return expireApproval(this.ctx, input);
  }

  upsertToolTrustPreset(input: ToolTrustPresetInput): ToolTrustPresetPlan {
    const plan = createToolTrustPreset({ ...input, dataset: this.dataset });
    const receipt = this.appendReceipt(plan.receipt);
    const version = this.appendResourceVersion({ ...plan.version, sourceReceiptIds: [receipt.id] });
    const preset = this.appendToolTrustPreset({
      ...plan.preset,
      receiptId: receipt.id,
      policyBundleResourceVersionId: version.id
    });
    return { ...plan, preset, receipt, version };
  }

  validateRecipe(input: { manifest: unknown }): RecipeValidationResult {
    return validateRecipeManifest(input.manifest);
  }

  importRecipe(input: RecipeImportInput): RecipeImportResult {
    // B9 — the live recipe/version FK pair is circular and non-deferrable:
    //   capability_recipes.current_version_id   -> capability_recipe_versions(id)  [nullable, set null]
    //   capability_recipe_versions.recipe_id    -> capability_recipes(id)          [NOT NULL, cascade]
    // The shared importer enqueues version-before-recipe (and the recipe already points at the
    // version), so both immediate FKs fail. Capture the two appends, then re-enqueue the durable
    // writes in FK-safe order: recipe(current_version_id=NULL) -> version -> recipe(real pointer).
    // The receipt/resourceVersion the importer appends BEFORE the recipe still enqueue normally;
    // none of them FK onto the recipe/version pair, so their order is unaffected. The in-memory
    // dataset is left fully consistent (real pointer) by the shared importer. Mirrors B5.
    const previousCapture = this.recipeImportCapture;
    const capture: { recipe?: CapabilityRecipe; version?: CapabilityRecipeVersion } = {};
    this.recipeImportCapture = capture;
    let result: RecipeImportResult;
    try {
      result = importRecipeOnStore(this, input);
    } finally {
      this.recipeImportCapture = previousCapture;
    }
    const { recipe, version } = capture;
    if (recipe && version) {
      // 1. recipe with NULL current_version_id (its only outstanding FK is satisfiable now).
      this.enqueue(() => this.persistRecipe(recipe, { currentVersionId: null }));
      // 2. version (its recipe_id FK target now exists).
      this.enqueue(() => this.persistRecipeVersion(version));
      // 3. recipe again with the real current_version_id (the version row now exists).
      this.enqueue(() => this.persistRecipe(recipe, { currentVersionId: version.id }));
    } else {
      // Defensive: if the importer's contract changed, fall back to the plain (in-memory-faithful)
      // persists so nothing silently goes un-persisted.
      if (recipe) this.enqueue(() => this.persistRecipe(recipe));
      if (version) this.enqueue(() => this.persistRecipeVersion(version));
    }
    return result;
  }

  planRecipeRun(input: RecipePlanRunInput): RecipePlanRunResult {
    return planRecipeRunOnStore(this, input);
  }

  listWorkflowSchedules(input: ListWorkflowSchedulesInput): WorkflowSchedule[] {
    return listWorkflowSchedules(this.dataset, input);
  }

  createWorkflowSchedule(input: CreateWorkflowScheduleInput): CreateWorkflowScheduleResult {
    return createWorkflowScheduleOnStore(this, input);
  }

  pauseWorkflowSchedule(input: PauseWorkflowScheduleInput): CreateWorkflowScheduleResult {
    return pauseWorkflowScheduleOnStore(this, input);
  }

  runWorkflowScheduleNow(input: RunWorkflowScheduleInput): RunWorkflowScheduleResult {
    return runWorkflowScheduleNowOnStore(this, input);
  }

  async runWorkflowScheduleNowAtomic(input: RunWorkflowScheduleInput): Promise<RunWorkflowScheduleResult> {
    const claimStartedAt = performance.now();
    const plan = planWorkflowScheduleRun(this.dataset, input);
    if (plan.kind === "skipped") {
      return {
        schedule: plan.schedule,
        skipped: true,
        existing: plan.existing
      };
    }
    if (plan.kind === "existing") {
      return { schedule: plan.schedule, task: plan.task, receipt: plan.receipt, existing: true };
    }
    if (plan.kind === "missing-receipt") {
      return {
        schedule: plan.schedule,
        task: plan.task,
        receipt: repairWorkflowTaskCreationReceipt(this, plan.task),
        existing: true
      };
    }

    const refs = await this.resolveActorRefs({ workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId });
    this.recordStoreWrite("claim_workflow_schedule_once", "rpc");
    const { data, error } = await this.client.rpc("claim_workflow_schedule_once", {
      p_schedule_id: this.durableWorkflowScheduleId(plan.schedule.id),
      p_workspace_id: refs.workspaceId,
      p_project_id: refs.projectId ?? null,
      p_actor_id: refs.actorId,
      p_claim_token: plan.claimToken,
      p_claim_due_at: plan.claimedSchedule.claimDueAt,
      p_lease_expires_at: plan.claimLeaseExpiresAt,
      p_now: plan.now,
      p_expected_version: plan.schedule.version ?? 1,
      p_claim_key: plan.key
    }) as SupabaseResult<DbRecord>;
    if (error) throw new Error(`claim_workflow_schedule_once rpc failed: ${error.message}`);
    if (!data) {
      return {
        schedule: this.dataset.workflowSchedules.find((item) => item.id === plan.schedule.id) ?? plan.schedule,
        skipped: true,
        existing: true
      };
    }

    const claimedSchedule = this.appendWorkflowSchedule(this.mapWorkflowScheduleRow(data));
    // Scope resolution and the claim response spend the same lease as later admission.
    // Keep plan.now for durable event/task timestamps; only the admission clock advances.
    const admissionClock = () => new Date(Date.parse(plan.now) + Math.max(0, performance.now() - claimStartedAt)).toISOString();
    return materializeClaimedWorkflowScheduleRunViaStore(this, input, claimedSchedule, plan.key, plan.now, admissionClock);
  }

  runDueWorkflowSchedules(input: RunDueWorkflowSchedulesInput): RunDueWorkflowSchedulesResult {
    return runDueWorkflowSchedulesOnStore(this, input);
  }

  createWorkflowTask(input: CreateWorkflowTaskInput): CreateWorkflowTaskResult {
    return createWorkflowTaskOnStore(this, input);
  }

  readWorkflowTask(input: ReadWorkflowTaskInput): WorkflowTask | undefined {
    return readWorkflowTaskFromDataset(this.dataset, input);
  }

  async readWorkflowTaskPoint(input: ReadWorkflowTaskInput) {
    return readWorkflowTaskPointImpl(this.ctx, input);
  }

  listWorkflowTasks(input: ListWorkflowTasksInput): WorkflowTask[] {
    return listWorkflowTasksFromDataset(this.dataset, input);
  }

  /**
   * Targeted, complete read of the A18 orphan population — the ONE workflow-task read that does
   * not go through the hydration window.
   *
   * `listWorkflowTasks` above answers from `this.dataset`, which for terminal tasks is a
   * cutoff-filtered projection: `selectWorkflowTaskHydrationRows` fetches
   * `status IN (terminal) AND updated_at >= cutoff`, so a task that settled before the cutoff is
   * absent regardless of `SERAI_REFRESH_ROW_WINDOW_WORKFLOW_TASKS`. Every orphan is an old
   * terminal row, so the entire population lives in exactly that blind spot and no window size
   * reaches it. This select is filtered on `receipt_id IS NULL` in the database instead, and the
   * rows it returns are also what the janitor apply path re-addresses by id — a repair must be
   * able to write back a row the ambient dataset never hydrated.
   */
  async listOrphanWorkflowTaskCandidates(
    input: OrphanWorkflowTaskCandidateInput
  ): Promise<WorkflowTask[]> {
    const refs = await this.resolveScope(input.workspaceId, input.projectId);
    const rows = await this.ctx.selectOrphanWorkflowTaskRows(refs.workspaceId, refs.projectId);
    // Re-asserted against the RESOLVED refs, not the caller's scope: mapped rows carry durable
    // ids, so an alias-shaped input would filter its own result set to nothing. Pure read — the
    // ambient dataset is left alone; a caller that repairs a candidate writes it back through
    // `appendWorkflowTask`, which is what puts the row in the dataset.
    return selectOrphanWorkflowTaskCandidates(rows.map(this.mapWorkflowTaskRow), {
      workspaceId: refs.workspaceId,
      projectId: refs.projectId
    });
  }

  completeWorkflowTask(input: CompleteWorkflowTaskInput): CreateWorkflowTaskResult {
    return completeWorkflowTaskOnStore(this, input);
  }

  async completeWorkflowTaskPoint(input: CompleteWorkflowTaskInput) {
    return completeWorkflowTaskPointImpl(this.ctx, this, input);
  }

  /**
   * Keyed message prime for DIRECT (non-point) completion callers: loads the task's delegation
   * messages into the ambient dataset so the shared blocking-questions guard sees real rows.
   * Fail-closed: an unavailable read throws instead of letting the caller complete blind.
   */
  async primeWorkflowTaskDialogue(input: { workspaceId: UUID; projectId?: UUID; actorId: UUID; taskId: UUID }): Promise<void> {
    const primed = await primeWorkflowTaskDialoguePointImpl(this.ctx, input);
    if (primed.state === "unavailable") {
      throw new StoreTemporarilyUnavailableError(
        `workflow task ${input.taskId} completion could not verify blocking questions because the keyed message read failed — retry; completion was refused${primed.failure ? ` (${primed.failure})` : ""}`
      );
    }
  }

  claimWorkflowTask(input: ClaimWorkflowTaskInput): CreateWorkflowTaskResult {
    return claimWorkflowTaskOnStore(this, input);
  }

  async claimWorkflowTaskPoint(input: ClaimWorkflowTaskInput) {
    return claimWorkflowTaskPointImpl(this.ctx, this, input);
  }

  async claimWorkflowTaskAtomic(input: ClaimWorkflowTaskInput): Promise<CreateWorkflowTaskResult> {
    const plan = planWorkflowTaskClaim(this.dataset, input);
    if (plan.kind === "idempotent") {
      return {
        task: plan.task,
        receipt: this.appendReceipt(plan.receipt),
        existing: true,
        deduplicated: true
      };
    }

    const refs = await this.resolveActorRefs({ workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId });
    this.recordStoreWrite("claim_workflow_task_once", "rpc");
    const { data, error } = await this.client.rpc("claim_workflow_task_once", {
      p_task_id: this.durableWorkflowTaskId(plan.previousTask.id),
      p_workspace_id: refs.workspaceId,
      p_project_id: refs.projectId ?? null,
      p_actor_id: refs.actorId,
      p_claim_token: plan.claimToken,
      p_lease_expires_at: plan.claimLeaseExpiresAt,
      p_now: plan.now,
      p_expected_version: plan.previousTask.version ?? 1
    }) as SupabaseResult<DbRecord>;
    if (error) throw new Error(`claim_workflow_task_once rpc failed: ${error.message}`);
    if (!data) {
      throw new Error(`Workflow task ${plan.previousTask.id} was claimed by another worker before this attempt completed.`);
    }

    const receipt = this.appendReceipt(plan.receipt);
    const claimedTask = this.mapWorkflowTaskRow(data);
    return {
      task: commitWorkflowTaskClaimOnStore(this, input, { ...plan, claimedTask }, receipt),
      receipt
    };
  }

  cancelWorkflowTask(input: CancelWorkflowTaskInput): CreateWorkflowTaskResult {
    return cancelWorkflowTaskOnStore(this, input);
  }

  widenWorkflowTaskLaneClaims(input: WidenWorkflowTaskLaneClaimsInput): CreateWorkflowTaskResult {
    return widenWorkflowTaskLaneClaimsOnStore(this, input);
  }

  loadSources(input: LoadSourcesInput): LoadSourcesResult {
    return loadSourcesFromDataset(this.dataset, input);
  }

  delegateTask(input: DelegateTaskInput): DelegateTaskResult {
    return delegateTaskOnStore(this, input);
  }

  delegateBatch(input: DelegateBatchInput): DelegateBatchResult {
    // P3.R1: links one parent run + N children sharing fanOutGroupId/contextSnapshotId.
    // The fan_out_group_id / parent_task_id / context_snapshot_id columns are persisted
    // and hydrated by persistWorkflowTask / persistDelegationRecord + their row mappers
    // (migration 20260529000700), so the linkage survives a Supabase round-trip.
    return delegateBatchOnStore(this, input);
  }

  async delegateBatchAtomic(input: DelegateBatchInput, options: DelegationEffectOptions = {}): Promise<DelegateBatchResult> {
    return delegateBatchChildrenAtomicallyOnStore(this, input, async () => {
      await this.flush();
    }, options);
  }

  joinFanout(input: JoinFanoutInput): JoinFanoutResult {
    // P3.R2: pure read-aggregate + one FanoutJoined audit event over the in-memory
    // dataset projection. No task/run status mutation, so no extra Supabase persistence
    // beyond the run event recordRunEvent already flushes.
    return joinFanoutOnStore(this, input);
  }

  readDelegatedTask(input: ReadWorkflowTaskInput): WorkflowTask | undefined {
    return readDelegatedTaskFromDataset(this.dataset, input);
  }

  async loadDelegationDialoguePoint(input: Parameters<typeof loadDelegationDialoguePointImpl>[1]) {
    return loadDelegationDialoguePointImpl(this.ctx, input);
  }

  askDelegationQuestion(input: AskDelegationQuestionInput): AskDelegationQuestionResult {
    return askDelegationQuestionOnStore(this, input);
  }

  answerDelegationQuestion(input: AnswerDelegationQuestionInput): AnswerDelegationQuestionResult {
    return answerDelegationQuestionOnStore(this, input);
  }

  expireDelegationQuestionWithDefault(input: ExpireDelegationQuestionInput): ExpireDelegationQuestionResult {
    return expireDelegationQuestionWithDefaultOnStore(this, input);
  }

  issueDelegationGuidance(input: IssueDelegationGuidanceInput): IssueDelegationGuidanceResult {
    return issueDelegationGuidanceOnStore(this, input);
  }

  acknowledgeDelegationGuidance(input: AcknowledgeDelegationGuidanceInput): AcknowledgeDelegationGuidanceResult {
    return acknowledgeDelegationGuidanceOnStore(this, input);
  }

  noteDelegationProgress(input: NoteDelegationProgressInput): NoteDelegationProgressResult {
    return noteDelegationProgressOnStore(this, input);
  }

  async noteDelegationProgressPoint(input: NoteDelegationProgressInput) {
    return noteDelegationProgressPointImpl(this.ctx, this, input);
  }

  listDelegationMessages(input: ListDelegationMessagesInput): ListDelegationMessagesResult {
    return listDelegationMessagesFromDataset(this.dataset, input);
  }

  readDelegationMessage(input: ReadDelegationMessageInput): DelegationMessage | undefined {
    return readDelegationMessageFromDataset(this.dataset, input);
  }

  async readDelegationMessagePoint(input: ReadDelegationMessageInput) {
    return readDelegationMessagePointImpl(this.ctx, input);
  }

  createCompactionArtifact(input: CreateCompactionArtifactInput): CompactionArtifactResult {
    return createCompactionArtifactOnStore(this, input);
  }

  createAcpDescriptor(input: CreateAcpDescriptorInput): AcpDescriptorResult {
    return createAcpDescriptorOnStore(this, input);
  }

  createAcpSession(input: CreateAcpSessionInput): AcpSessionResult {
    return createAcpSessionOnStore(this, input);
  }

  async invokeAcpTool(input: InvokeAcpToolInput): Promise<AcpToolInvocationResult> {
    return invokeAcpToolOnStore(this, input);
  }

  markHandoffLoaded(handoffId: UUID, actorId: UUID, loadedAt = new Date().toISOString()): AgentHandoff | undefined {
    return markHandoffLoadedImpl(this.ctx, handoffId, actorId, loadedAt);
  }

  appendResourceMarking(marking: ResourceMarking, options?: { clearMaxAudience?: boolean }): ResourceMarking {
    return appendResourceMarkingImpl(this.ctx, marking, options);
  }

  appendResourceShareGrant(grant: ResourceShareGrant): ResourceShareGrant {
    return appendResourceShareGrantImpl(this.ctx, grant);
  }

  appendOwnerElevationGrant(grant: OwnerElevationGrant): OwnerElevationGrant {
    return appendOwnerElevationGrantImpl(this.ctx, grant);
  }

  appendResourcePromotion(promotion: ResourcePromotion): ResourcePromotion {
    return appendResourcePromotionImpl(this.ctx, promotion);
  }

  appendResourceContributor(contributor: ResourceContributor): ResourceContributor {
    return appendResourceContributorImpl(this.ctx, contributor);
  }

  appendResourceCrew(crew: ResourceCrew): ResourceCrew {
    return appendResourceCrewImpl(this.ctx, crew);
  }

  appendResourceCrewMember(member: ResourceCrewMember): ResourceCrewMember {
    return appendResourceCrewMemberImpl(this.ctx, member);
  }

  appendWorkflowLiveItem(item: WorkflowLiveItem): WorkflowLiveItem {
    return appendWorkflowLiveItemImpl(this.ctx, item);
  }

  appendWarRoomEvent(event: WarRoomEvent): WarRoomEvent {
    return appendWarRoomEventImpl(this.ctx, event);
  }

  appendToolInvocationAttempt(attempt: ToolInvocationAttemptRecord): ToolInvocationAttemptRecord {
    return appendToolInvocationAttemptImpl(this.ctx, attempt);
  }

  emitWarRoomEvent(input: EmitWarRoomEventInput, options?: AppendPersistOptions): EmitWarRoomEventResult {
    return emitWarRoomEventOnStore(this, input, options);
  }

  registerTrigger(input: CreateTriggerRegistrationInput): RegisterTriggerOnStoreResult {
    return registerTriggerOnStore(this, input);
  }

  recordInboundEvent(input: RecordInboundEventInput): RecordInboundEventOnStoreResult {
    if (!this.hostedInboundAdmission.getStore()) {
      throw new Error("Hosted inbound events require the async authoritative-admission adapter.");
    }
    return recordInboundEventOnStore(this, input);
  }

  recordInboundEventAndDispatch(input: RecordInboundEventAndDispatchInput): RecordInboundEventAndDispatchResult {
    // P4.R1: single-process fallback. Routed callers prefer recordInboundEventAndDispatchAtomic
    // on Supabase so the event/task/trigger triad is materialized by one database function.
    if (!this.hostedInboundAdmission.getStore()) {
      throw new Error("Hosted inbound dispatch requires the async authoritative-admission adapter.");
    }
    return recordInboundEventAndDispatchOnStore(this, input);
  }

  async recordInboundEventAtomic(input: RecordInboundEventInput): Promise<RecordInboundEventOnStoreResult> {
    await this.loadAcceptedInboundEvent(input);
    return this.hostedInboundAdmission.run(true, () => recordInboundEventOnStore(this, input));
  }

  private async loadAcceptedInboundEvent(input: RecordInboundEventInput): Promise<void> {
    // Hydration is windowed. Derive the lookup without dispatching, then read the SQL's
    // actual unique key (which omits trigger_id) before any durable proposal exists.
    // Only the two collections ingress mutates need isolation; do not clone the whole hub.
    const lookupStore = new InMemoryHubStore({ ...this.dataset, inboundEvents: [], receipts: [] }, { clone: false });
    const lookup = recordInboundEventOnStore(lookupStore, input).event;
    await this.flush();
    const scope = await this.resolveScope(input.workspaceId, input.projectId);
    let eventQuery = this.client.from("inbound_events").select("*")
      .eq("workspace_id", scope.workspaceId)
      .eq("source_provider", lookup.sourceProvider).eq("source_event", lookup.sourceEvent)
      .eq("idempotency_key", lookup.idempotencyKey);
    eventQuery = scope.projectId ? eventQuery.eq("project_id", scope.projectId) : eventQuery.is("project_id", null);
    const loaded = await eventQuery.maybeSingle() as SupabaseResult<DbRecord>;
    if (loaded.error) throw new Error(`Inbound event keyed load failed: ${loaded.error.message}`);
    if (loaded.data) {
      const accepted = this.mapInboundEventRow(loaded.data);
      const canonicalTrigger = (id: UUID | undefined): string | undefined => id
        ? isUuid(this.resolveAlias(id)) ? this.resolveAlias(id).toLowerCase() : deterministicUuid(`trigger-registration:${this.resolveAlias(id)}`)
        : undefined;
      if (accepted.workspaceId !== scope.workspaceId || accepted.projectId !== scope.projectId ||
          accepted.sourceProvider !== lookup.sourceProvider || accepted.sourceEvent !== lookup.sourceEvent ||
          accepted.idempotencyKey !== lookup.idempotencyKey) {
        throw new Error("Inbound event keyed load returned another input.");
      }
      if (canonicalTrigger(accepted.triggerId) !== canonicalTrigger(lookup.triggerId)) {
        throw new Error("Inbound event key is already bound to another registration.");
      }
      const index = this.dataset.inboundEvents.findIndex((event) => event.id === accepted.id ||
        event.workspaceId === input.workspaceId && event.projectId === input.projectId &&
        event.sourceProvider === lookup.sourceProvider && event.sourceEvent === lookup.sourceEvent &&
        event.idempotencyKey === lookup.idempotencyKey);
      if (index >= 0) this.dataset.inboundEvents[index] = accepted;
      else this.dataset.inboundEvents.push(accepted);
      await ensureReceiptsLoadedImpl(this.ctx, [
        accepted.metadata?.triggerIngressReceiptId, accepted.metadata?.triggerDispatchReceiptId,
        ...inboundEventDiagnosticReceiptIds(accepted)
      ].filter((id): id is string => typeof id === "string" && isUuid(id)), scope);
      // Load committed or partial work as well as acceptance. Absence from the task
      // window must never authorize a second materialization or hide a partial write.
      const ingress = this.dataset.receipts.find((receipt) => receipt.id === accepted.metadata?.triggerIngressReceiptId);
      const dispatchKey = ingress?.metadata?.dispatchKey;
      const target = ingress?.metadata?.target;
      if (accepted.actorId && typeof dispatchKey === "string" && /^trigger_dispatch_[\da-f]{32}$/.test(dispatchKey) &&
          target && typeof target === "object" && !Array.isArray(target) &&
          (target as Record<string, unknown>).kind === "gardener-pass") {
        // A pass may commit before event linkage. Its exact ledger key, not absence
        // from a receipt window, decides whether recovery may run it again.
        await this.ensureReceiptLoadedByIdempotencyKey({ ...scope, actorId: accepted.actorId,
          idempotencyKey: `${dispatchKey}:gardener-pass:hub_gardener_run` });
      }
      const taskPredicates = [`inbound_event_id.eq.${accepted.id}`,
        ...(accepted.workflowTaskId && isUuid(accepted.workflowTaskId) ? [`id.eq.${accepted.workflowTaskId}`] : []),
        ...(typeof dispatchKey === "string" && /^trigger_dispatch_[\da-f]{32}$/.test(dispatchKey)
          ? [`idempotency_key.eq.${dispatchKey}`] : [])];
      let taskQuery = this.client.from("workflow_tasks").select("*").eq("workspace_id", scope.workspaceId)
        .or(taskPredicates.join(","));
      taskQuery = scope.projectId ? taskQuery.eq("project_id", scope.projectId) : taskQuery.is("project_id", null);
      const tasks = await taskQuery.limit(3) as SupabaseResult<DbRecord[]>;
      if (tasks.error) throw new Error(`Inbound event task load failed: ${tasks.error.message}`);
      for (const row of tasks.data ?? []) {
        const task = this.mapWorkflowTaskRow(row);
        if (task.workspaceId !== scope.workspaceId || task.projectId !== scope.projectId) {
          throw new Error("Inbound event task load returned work outside the requested scope.");
        }
        const taskIndex = this.dataset.workflowTasks.findIndex((item) => item.id === task.id);
        if (taskIndex >= 0) this.dataset.workflowTasks[taskIndex] = task;
        else this.dataset.workflowTasks.push(task);
      }
      await this.ensureReceiptsLoaded((tasks.data ?? []).map(this.mapWorkflowTaskRow).flatMap((task) =>
        task.receiptId ? [task.receiptId] : []));
    }
  }

  async recordInboundEventAndDispatchAtomic(input: RecordInboundEventAndDispatchInput): Promise<RecordInboundEventAndDispatchResult> {
    if (!this.hostedInboundAdmission.getStore()) {
      await this.loadAcceptedInboundEvent(input);
      return this.hostedInboundAdmission.run(true, () => this.recordInboundEventAndDispatchAtomic(input));
    }
    const activeTrigger = (this.dataset.triggerRegistrations ?? []).find(
      (candidate) =>
        candidate.id === input.triggerId &&
        candidate.workspaceId === input.workspaceId &&
        (candidate.projectId ?? undefined) === (input.projectId ?? undefined) &&
        candidate.status === "active"
    );
    if (activeTrigger?.kind === "gardener-pass" && !activeTrigger.targetToolName && !activeTrigger.targetWorkflowId) {
      return recordInboundEventAndDispatchOnStore(this, input);
    }

    const planningStore = new InMemoryHubStore(cloneDataset(this.dataset), { clone: false });
    const planned = recordInboundEventAndDispatchOnStore(planningStore, input);
    if (!planned.dispatched || !planned.task || !planned.receipt) {
      return recordInboundEventAndDispatchOnStore(this, input);
    }

    // The acceptance target is evidence in its own receipt, not a caller-owned event field.
    // Keep it beside the task receipt when this planning store is committed through the RPC.
    const ingressReceipt = planned.ingressReceipt ? this.appendReceipt(planned.ingressReceipt) : undefined;
    const rejectionReceipt = planned.rejectionReceipt ? this.appendReceipt(planned.rejectionReceipt) : undefined;
    // The RPC returns an already-dispatched event early, without merging proposal metadata.
    // Retain rejection references on the actual accepted row before that replay short circuit.
    if (rejectionReceipt) recordInboundEventOnStore(this, input);
    const receipt = this.appendReceipt(planned.receipt);
    await this.flush();
    // Acceptance is a durable observation independent of task materialization. Keeping
    // the received row permits a real RPC failure to retain its interruption evidence.
    const accepted = recordInboundEventOnStore(this, input);
    await this.flush();

    // The one actor the database function writes on the event and the task is the actor the plan
    // chose (the recording agent, else the trigger's agent). `input.actorId` is a bare user id when a
    // seatless member records from the web, and the actor columns reference agent identities.
    const refs = await this.resolveActorRefs({ workspaceId: input.workspaceId, projectId: input.projectId, actorId: planned.task.actorId });
    // Receipt persistence may deduplicate a fresh plan onto an earlier durable row.
    // Copy the committed objects' IDs only after flush, never the plan's transient IDs.
    const event = { ...planned.event, metadata: { ...planned.event.metadata, ...accepted.event.metadata,
      ...(ingressReceipt ? { triggerIngressReceiptId: ingressReceipt.id } : {}),
      triggerDispatchReceiptId: receipt.id,
      ...(Array.isArray(planned.event.metadata?.triggerDiagnosticReceiptIds) ? {
        triggerDiagnosticReceiptIds: planned.event.metadata.triggerDiagnosticReceiptIds.map((id: unknown) =>
          typeof id === "string" ? this.resolveAlias(id) : id)
      } : {}) } };
    const task = { ...planned.task, receiptId: receipt.id };
    const triggerId = event.triggerId ? this.resolveAlias(event.triggerId) : undefined;
    const durableEventId = isUuid(event.id) ? event.id : deterministicUuid(`inbound-event:${event.id}`);
    const durableTaskId = isUuid(task.id) ? task.id : deterministicUuid(`workflow-task:${task.id}`);
    const durableTriggerId = triggerId
      ? isUuid(triggerId)
        ? triggerId
        : deterministicUuid(`trigger-registration:${triggerId}`)
      : undefined;
    const durableReceiptId = isUuid(receipt.id) ? receipt.id : deterministicUuid(`receipt:${receipt.id}`);
    const durableTargetWorkflowId = task.targetWorkflowId && isUuid(this.resolveAlias(task.targetWorkflowId))
      ? this.resolveAlias(task.targetWorkflowId)
      : undefined;
    const durableSourceReceiptIds = [...new Set(task.sourceReceiptIds
      .map((id) => this.resolveAlias(id))
      .filter(isUuid))];

    this.recordStoreWrite("record_inbound_event_dispatch_once", "rpc");
    const { data, error } = await this.client.rpc("record_inbound_event_dispatch_once", {
      p_event_id: durableEventId,
      p_task_id: durableTaskId,
      p_workspace_id: refs.workspaceId,
      p_project_id: refs.projectId ?? null,
      p_owner_id: refs.ownerId,
      p_actor_id: refs.actorId,
      p_assigned_actor_id: task.assignedActorId && isUuid(this.resolveAlias(task.assignedActorId)) ? this.resolveAlias(task.assignedActorId) : null,
      p_surface: event.surface,
      p_trigger_id: durableTriggerId ?? null,
      p_source_provider: event.sourceProvider,
      p_source_event: event.sourceEvent,
      p_external_event_id: event.externalEventId ?? null,
      p_idempotency_key: event.idempotencyKey,
      p_payload_hash: event.payloadHash,
      p_payload_ref: event.payloadRef && isUuid(event.payloadRef) ? event.payloadRef : null,
      p_safe_payload: event.safePayload ?? {},
      p_event_metadata: event.metadata ?? {},
      p_received_at: event.receivedAt,
      p_dispatched_at: event.dispatchedAt ?? input.now ?? new Date().toISOString(),
      p_task_title: task.title,
      p_task_description: task.description ?? null,
      p_target_tool_name: task.targetToolName ?? null,
      p_target_workflow_id: durableTargetWorkflowId ?? null,
      p_safe_input: task.safeInput ?? {},
      p_task_metadata: task.metadata ?? {},
      p_receipt_id: durableReceiptId,
      p_task_idempotency_key: task.idempotencyKey,
      p_source_receipt_ids: durableSourceReceiptIds
    }) as SupabaseResult<{ event?: DbRecord; task?: DbRecord; dispatched?: boolean }>;
    if (error || !data?.event) {
      recordInboundEventDispatchInterruptionOnStore(this, accepted.event);
      await this.flush();
      throw new Error(error ? `record_inbound_event_dispatch_once rpc failed: ${error.message}`
        : "record_inbound_event_dispatch_once rpc returned no inbound event.");
    }

    const committedEvent = this.mapInboundEventRow(data.event);
    if (committedEvent.workspaceId !== refs.workspaceId || (committedEvent.projectId ?? undefined) !== refs.projectId) {
      throw new Error("Trigger dispatch returned an inbound event outside the requested scope.");
    }
    const expectedEvent = { ...event, workspaceId: refs.workspaceId, projectId: refs.projectId };
    this.idAliases.set(event.id, committedEvent.id);
    const eventIndex = this.dataset.inboundEvents.findIndex((item) => item.id === event.id || item.id === committedEvent.id);
    if (eventIndex >= 0) this.dataset.inboundEvents[eventIndex] = committedEvent;
    else this.dataset.inboundEvents.push(committedEvent);

    if (!data.task) {
      return reconcileInboundDispatchResult(this.dataset, {
        event: committedEvent, idempotent: planned.idempotent, ingressReceipt, rejectionReceipt,
        replayConflict: planned.replayConflict, receipt, dispatched: Boolean(data.dispatched)
      }, expectedEvent);
    }

    const committedTask = this.mapWorkflowTaskRow(data.task);
    this.idAliases.set(task.id, committedTask.id);
    const taskIndex = this.dataset.workflowTasks.findIndex((item) => item.id === task.id || item.id === committedTask.id);
    if (taskIndex >= 0) this.dataset.workflowTasks[taskIndex] = committedTask;
    else this.dataset.workflowTasks.push(committedTask);

    return reconcileInboundDispatchResult(this.dataset, {
      event: committedEvent,
      idempotent: planned.idempotent || committedEvent.id !== event.id || committedTask.id !== task.id,
      task: committedTask,
      receipt,
      ingressReceipt, rejectionReceipt, replayConflict: planned.replayConflict,
      dispatched: Boolean(data.dispatched)
    }, expectedEvent);
  }

  async delegateTaskAtomic(input: DelegateTaskInput, options: DelegationEffectOptions = {}): Promise<DelegateTaskResult> {
    const receiptIdsBefore = new Set(this.dataset.receipts.map((item) => item.id));
    const approvalIdsBefore = new Set(this.dataset.approvals.map((item) => item.id));
    const runIdsBefore = new Set(this.dataset.runs.map((item) => item.id));
    const runEventIdsBefore = new Set(this.dataset.runEvents.map((item) => item.id));
    const provisionalPlanningStore = new InMemoryHubStore(cloneDataset(this.dataset), { clone: false });
    const provisionalPlan = delegateTaskOnStore(provisionalPlanningStore, input);
    const provisionalGeneration = delegateTaskStoredGeneration(provisionalPlan.task);
    if (!provisionalGeneration) {
      throw new Error("Delegation planner produced a task without a generation binding.");
    }
    const familyEntries = delegateTaskGenerationFamilyEntries(provisionalGeneration.baseKey);
    const refs = await this.resolveActorRefs({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId
    });
    options.beforeEffect?.();
    const allocation = await this.client.rpc("allocate_delegation_generation", {
      p_workspace_id: refs.workspaceId,
      p_project_id: refs.projectId ?? null,
      p_actor_id: refs.actorId,
      p_base_idempotency_key: provisionalGeneration.baseKey,
      p_family_keys: familyEntries.map((entry) => entry.key),
      p_family_generations: familyEntries.map((entry) => entry.generation)
    }) as SupabaseResult<{ baseKey?: unknown; generation?: unknown }>;
    if (allocation.error) {
      throw new Error(`allocate_delegation_generation rpc failed: ${allocation.error.message}`);
    }
    const allocatedBaseKey = allocation.data?.baseKey;
    const allocatedGeneration = allocation.data?.generation;
    if (allocatedBaseKey !== provisionalGeneration.baseKey
        || typeof allocatedGeneration !== "number"
        || !Number.isInteger(allocatedGeneration)
        || allocatedGeneration < 1
        || allocatedGeneration > DELEGATE_TASK_MAX_GENERATION) {
      throw new Error("allocate_delegation_generation rpc returned an invalid family allocation.");
    }
    options.beforeEffect?.();
    // No durable lineage artifact is appended until the authoritative family
    // generation is known. A stale snapshot can therefore never leak the
    // receipts/runs/events for a generation that Postgres has already retired.
    const planningStore = new InMemoryHubStore(cloneDataset(this.dataset), { clone: false });
    const planned = delegateTaskOnStore(planningStore, input, {
      allocatedGeneration: { baseKey: allocatedBaseKey, generation: allocatedGeneration }
    });
    // A hydrated live task is only a cache hit. The durable row may have
    // become terminal after hydration, so every Supabase delegation reaches
    // the atomic RPC before absence/idempotency is declared.

    const originalReceiptId = planned.receipt.id;
    const originalDelegationReceiptId = planned.delegationReceipt.id;
    const originalApprovalReceiptId = planned.approvalReceipt?.id;
    const plannedSnapshot = planningStore.snapshot();
    let approval = planned.approval;
    let approvalNeedsReceiptBackfill = false;
    if (planned.approval) {
      const existingApproval = this.dataset.approvals.find(
        (item) =>
          item.id === planned.approval!.id ||
          (Boolean(item.requestHash) && item.requestHash === planned.approval!.requestHash)
      );
      if (existingApproval) {
        this.idAliases.set(planned.approval.id, existingApproval.id);
        approval = existingApproval;
      } else if (!approvalIdsBefore.has(planned.approval.id)) {
        approval = this.appendApproval(planned.approval);
        approvalNeedsReceiptBackfill = true;
      }
    }

    const requiredReceiptIds = new Set(
      [planned.receipt.id, planned.delegationReceipt.id, planned.approvalReceipt?.id]
        .filter((id): id is string => Boolean(id))
    );
    const receiptByPlannedId = new Map<string, ToolCallReceipt>();
    for (const plannedReceipt of plannedSnapshot.receipts.filter((receipt) => requiredReceiptIds.has(receipt.id))) {
      const existingReceipt = this.dataset.receipts.find((item) => item.id === plannedReceipt.id);
      if (existingReceipt) {
        receiptByPlannedId.set(plannedReceipt.id, existingReceipt);
        continue;
      }
      if (!receiptIdsBefore.has(plannedReceipt.id)) {
        receiptByPlannedId.set(plannedReceipt.id, this.appendReceipt(plannedReceipt));
      }
    }
    if (approval && approvalNeedsReceiptBackfill) {
      const request = structuredClone(approval);
      this.enqueue(() => this.persistApproval(request));
    }

    for (const run of plannedSnapshot.runs.filter((item) => !runIdsBefore.has(item.id))) {
      const appended = this.appendRun(run);
      if (appended.id !== run.id) this.idAliases.set(run.id, appended.id);
    }
    for (const event of plannedSnapshot.runEvents.filter((item) => !runEventIdsBefore.has(item.id))) {
      const appended = this.appendRunEvent(event);
      if (appended.id !== event.id) this.idAliases.set(event.id, appended.id);
    }

    options.beforeEffect?.();
    await this.flush();

    const receipt = receiptByPlannedId.get(originalReceiptId) ?? planned.receipt;
    const delegationReceipt = receiptByPlannedId.get(originalDelegationReceiptId) ?? planned.delegationReceipt;
    const approvalReceipt = originalApprovalReceiptId
      ? receiptByPlannedId.get(originalApprovalReceiptId) ?? planned.approvalReceipt
      : undefined;
    const resolvedUuid = (value: UUID | undefined): UUID | null => {
      if (!value) return null;
      const resolved = this.resolveAlias(value);
      return isUuid(resolved) ? resolved : null;
    };
    const task = {
      ...planned.task,
      approvalId: approval?.id ?? planned.task.approvalId,
      receiptId: receipt.id,
      sourceReceiptIds: [...new Set(planned.task.sourceReceiptIds.map((id) => this.resolveAlias(id)).filter(isUuid))]
    };
    const delegation = {
      ...planned.delegation,
      approvalId: approval?.id ?? planned.delegation.approvalId,
      receiptId: delegationReceipt.id
    };
    const durableTaskId = this.durableWorkflowTaskId(task.id);
    const resolvedDelegationId = this.resolveAlias(delegation.id);
    const durableDelegationId = isUuid(resolvedDelegationId) ? resolvedDelegationId : deterministicUuid(`delegation-record:${resolvedDelegationId}`);
    const durableReceiptId = isUuid(receipt.id) ? receipt.id : deterministicUuid(`receipt:${receipt.id}`);
    const durableDelegationReceiptId = isUuid(delegationReceipt.id)
      ? delegationReceipt.id
      : deterministicUuid(`receipt:${delegationReceipt.id}`);

    options.beforeEffect?.();
    this.recordStoreWrite("create_delegation_task_once", "rpc");
    const { data, error } = await this.client.rpc("create_delegation_task_once", {
      p_task_id: durableTaskId,
      p_delegation_id: durableDelegationId,
      p_workspace_id: refs.workspaceId,
      p_project_id: refs.projectId ?? null,
      p_owner_id: refs.ownerId,
      p_actor_id: refs.actorId,
      p_assigned_actor_id: resolvedUuid(task.assignedActorId),
      p_assigned_surface: task.assignedSurface ?? null,
      p_provider_adapter: task.providerAdapter ?? null,
      p_run_id: resolvedUuid(task.runId),
      p_fan_out_group_id: task.fanOutGroupId && isUuid(task.fanOutGroupId) ? task.fanOutGroupId : null,
      p_parent_task_id: resolvedUuid(task.parentTaskId),
      p_context_snapshot_id: task.contextSnapshotId && isUuid(task.contextSnapshotId) ? task.contextSnapshotId : null,
      p_task_status: task.status,
      p_delegation_status: delegation.status,
      p_task_title: task.title,
      p_task_description: task.description ?? null,
      p_target_tool_name: task.targetToolName ?? null,
      p_target_recipe_id: resolvedUuid(task.targetRecipeId),
      p_target_recipe_slug: task.targetRecipeSlug ?? null,
      p_target_workflow_id: resolvedUuid(task.targetWorkflowId),
      p_approval_id: resolvedUuid(task.approvalId),
      p_receipt_id: durableReceiptId,
      p_delegation_receipt_id: durableDelegationReceiptId,
      p_task_idempotency_key: task.idempotencyKey,
      p_safe_input: task.safeInput ?? {},
      p_source_receipt_ids: task.sourceReceiptIds,
      p_lane_claims: task.laneClaims ?? [],
      p_task_metadata: task.metadata ?? {},
      p_instructions: delegation.instructions,
      p_safe_context: delegation.safeContext ?? {},
      p_delegation_metadata: delegation.metadata ?? {},
      p_created_at: task.createdAt,
      p_updated_at: task.updatedAt
    }) as SupabaseResult<{ task?: DbRecord; delegation?: DbRecord; idempotent?: boolean }>;
    if (error) throw new Error(`create_delegation_task_once rpc failed: ${error.message}`);
    if (!data?.task || !data.delegation) throw new Error("create_delegation_task_once rpc returned no delegation task.");

    const committedTask = this.mapWorkflowTaskRow(data.task);
    const committedDelegation = this.mapDelegationRecordRow(data.delegation);
    this.idAliases.set(task.id, committedTask.id);
    this.idAliases.set(delegation.id, committedDelegation.id);
    const taskIndex = this.dataset.workflowTasks.findIndex((item) => item.id === task.id || item.id === committedTask.id);
    if (taskIndex >= 0) this.dataset.workflowTasks[taskIndex] = committedTask;
    else this.dataset.workflowTasks.push(committedTask);
    const delegationIndex = this.dataset.delegationRecords.findIndex(
      (item) => item.id === delegation.id || item.id === committedDelegation.id
    );
    if (delegationIndex >= 0) this.dataset.delegationRecords[delegationIndex] = committedDelegation;
    else this.dataset.delegationRecords.push(committedDelegation);

    if (isTerminalWorkflowTaskStatus(committedTask.status)) {
      const candidateGeneration = parseDelegateTaskGenerationKey(task.idempotencyKey);
      const conflictGeneration = parseDelegateTaskGenerationKey(committedTask.idempotencyKey);
      if (!candidateGeneration || !conflictGeneration || candidateGeneration.baseKey !== conflictGeneration.baseKey) {
        throw new Error("create_delegation_task_once rpc returned an unrelated terminal idempotency conflict.");
      }
      if (conflictGeneration.generation >= DELEGATE_TASK_MAX_GENERATION) {
        throw delegateTaskGenerationCapError(candidateGeneration.baseKey);
      }
      return this.delegateTaskAtomic(input, options);
    }

    const run = committedTask.runId
      ? this.dataset.runs.find((item) => item.id === committedTask.runId) ?? planned.run
      : planned.run;
    return {
      ...planned,
      task: committedTask,
      receipt,
      approval,
      approvalReceipt,
      delegation: committedDelegation,
      run,
      delegationReceipt,
      existing: data.idempotent ? true : planned.existing,
      deduplicated: data.idempotent ? true : planned.deduplicated
    };
  }

  protected autoMarkSeatPrivate(input: {
    workspaceId: UUID;
    actorId?: UUID;
    resourceKind: ShareableResourceKind;
    resourceId: UUID;
    projectId?: UUID;
  }): void {
    autoMarkSeatPrivateOnStore(this, input);
  }

  markResourceAudience(input: MarkResourceAudienceInput): ResourceMarking {
    return markResourceAudienceOnStore(this, input);
  }

  promoteResource(input: PromoteResourceInput): PromoteResourceResult {
    return promoteResourceOnStore(this, input);
  }

  approveResourcePromotion(input: ApproveResourcePromotionInput): { promotion: ResourcePromotion; marking?: ResourceMarking; receipt: ToolCallReceipt } {
    return approveResourcePromotionOnStore(this, input);
  }

  grantResourceShare(input: GrantResourceShareInput): { grant: ResourceShareGrant; receipt: ToolCallReceipt } {
    return grantResourceShareOnStore(this, input);
  }

  revokeResourceShare(input: RevokeResourceShareInput): { grant: ResourceShareGrant; receipt: ToolCallReceipt } {
    return revokeResourceShareOnStore(this, input);
  }

  breakGlassReadResource(input: BreakGlassReadResourceInput): BreakGlassReadResourceResult {
    return breakGlassReadResourceOnStore(this, input);
  }

  grantOwnerElevation(input: Omit<GrantOwnerElevationInput, "dataset">): {
    grant: OwnerElevationGrant;
    receipt: ToolCallReceipt;
  } {
    return grantOwnerElevationOnStore(this, input);
  }

  revokeOwnerElevation(input: RevokeOwnerElevationOnStoreInput): {
    grant: OwnerElevationGrant;
    receipt: ToolCallReceipt;
  } {
    return revokeOwnerElevationOnStore(this, input);
  }

  listOwnerElevationGrants(
    workspaceId: UUID,
    options: { actorId?: UUID; activeOnly?: boolean; now?: Date } = {}
  ): OwnerElevationGrant[] {
    return listOwnerElevationGrantsFromDataset(this.dataset, workspaceId, options);
  }

  resolveOwnerElevation(workspaceId: UUID, actorId: UUID, now?: Date): ResolvedOwnerElevation {
    return resolveOwnerElevationFromDataset(this.dataset, workspaceId, actorId, now);
  }

  createProjectWithElevation(input: CreateProjectWithElevationInput): { project: Project; receipt: ToolCallReceipt } {
    return createProjectWithElevationOnStore(this, input);
  }

  renameProjectWithElevation(input: RenameProjectWithElevationInput): { project: Project; receipt: ToolCallReceipt } {
    return renameProjectWithElevationOnStore(this, input);
  }

  recordSkillContribution(input: RecordSkillContributionStoreInput): RecordSkillContributionResult {
    return recordSkillContributionOnStore(this, input);
  }

  createResourceCrew(input: CreateResourceCrewInput): { crew: ResourceCrew; receipt: ToolCallReceipt } {
    return createResourceCrewOnStore(this, input);
  }

  addResourceCrewMember(input: AddResourceCrewMemberInput): { member: ResourceCrewMember; receipt: ToolCallReceipt } {
    return addResourceCrewMemberOnStore(this, input);
  }

  private appendVersionForGoalMutation(input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    resourceKind: "goal-profile" | "goal-resource-link";
    resourceId: UUID;
    resourceName: string;
    snapshot: Record<string, unknown>;
    changeSummary: string;
    receiptId: UUID;
    operation?: "create" | "update" | "archive";
  }): ResourceVersionRecord {
    const built = createResourceVersion({
      dataset: this.dataset,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      resourceName: input.resourceName,
      operation: input.operation,
      snapshot: input.snapshot,
      changeSummary: input.changeSummary,
      sourceReceiptIds: [input.receiptId]
    });
    return this.appendResourceVersion(built.version);
  }

  private persistDocumentMutation(
    result: DocumentMutationResult,
    lifecycle: { surface?: AgentSurface; sessionId?: UUID; runId?: UUID } = {}
  ): DocumentMutationResult {
    // The success receipt persists FIRST and stays first: document_revisions.source_receipt_id is
    // an immediate FK onto tool_call_receipts(id), so the revision below cannot land until the
    // receipt row exists. (Deferring the receipt to after the write would break that FK.)
    result.receipt = this.appendReceipt(result.receipt);
    // B5 — the live document/revision FK pair is circular and non-deferrable:
    //   documents.current_revision_id  -> document_revisions(id)   [nullable]
    //   document_revisions.document_id -> documents(id)            [NOT NULL]
    // 1. Upsert the document FIRST with current_revision_id = NULL and a pending completeness
    //    marker — satisfies the document_id FK target for the revision and keeps a mid-sequence
    //    crash visible, without ever pointing at a not-yet-inserted revision.
    // 2. Persist immutable side-state (revision, chunks, index job).
    // 3. Rewrite the document last with the complete marker AND the real current_revision_id; the
    //    revision now exists so the pointer FK is satisfied. A repair sweep can roll any document
    //    still marked pending forward from its current immutable revision.
    const pendingDocument = documentRecordWithWriteCompleteness(result.document, "pending", result.document.updatedAt);
    this.appendDocumentWithNullRevisionPointer(pendingDocument);
    this.appendDocumentRevision(result.revision);
    for (const chunk of result.chunks) this.appendDocumentChunk(chunk);
    this.appendDocumentIndexJob(result.indexJob);
    this.appendDocument(result.document);
    // B6 — receipt integrity. The success receipt is already in the WORM ledger (it had to be, for
    // the revision FK). If any durable write above fails, the document/revision roll back but the
    // success receipt would otherwise be an orphan attesting a doc that never landed. Enqueue a
    // compensation LAST: when (and only when) a prior write in this batch failed, append a chained
    // status="failed" void receipt immediately after the orphan so the ledger self-attests the
    // failure instead of silently asserting a successful write.
    this.enqueueDocumentMutationVoidOnFailure(result);
    const source = result.document.contextSourceId
      ? this.dataset.contextSources.find((item) => item.id === result.document.contextSourceId)
      : undefined;
    if (source && source.lastIndexedAt !== result.document.lastIndexedAt) {
      this.appendContextSource({ ...source, lastIndexedAt: result.document.lastIndexedAt });
    }
    if (result.created) {
      this.autoMarkSeatPrivate({
        workspaceId: result.document.workspaceId,
        actorId: result.document.createdBy,
        resourceKind: "document",
        resourceId: result.document.id,
        projectId: result.document.projectId
      });
    }
    this.appendHookEvent(documentMutationHookEvent({ result, ...lifecycle }));
    return result;
  }

  private appendVersionForDocumentMutation(result: DocumentMutationResult): ResourceVersionRecord {
    const { content: _content, ...revision } = result.revision;
    const operation = result.revision.operation === "reindex" || result.revision.operation === "move" ? "update" : result.revision.operation;
    const built = createResourceVersion({
      dataset: this.dataset,
      workspaceId: result.document.workspaceId,
      projectId: result.document.projectId,
      actorId: result.revision.actorId,
      resourceKind: "document",
      resourceId: result.document.id,
      resourceName: result.document.title,
      operation,
      snapshot: {
        document: result.document,
        revision,
        chunkCount: result.chunks.length
      },
      changeSummary: `${result.revision.operation} document ${result.document.path}`,
      sourceReceiptIds: [result.receipt.id]
    });
    return this.appendResourceVersion(built.version);
  }

  private scheduleDocumentWriteEmbedding(result: DocumentMutationResult): void {
    const embeddingStatus = result.indexJob.metadata?.embeddingStatus;
    if (embeddingStatus === "pending" || embeddingStatus === "disabled") return;

    const maxTokens = documentWriteEmbeddingBudgetTokens();
    const persistEmbeddingMetadata = async (metadata: Record<string, unknown>): Promise<void> => {
      const index = this.dataset.documentIndexJobs.findIndex((item) => item.id === result.indexJob.id);
      const current = index >= 0 ? this.dataset.documentIndexJobs[index]! : result.indexJob;
      const next: DocumentIndexJob = {
        ...current,
        reason: "chunk-only",
        metadata: {
          ...(current.metadata ?? {}),
          embeddingBackend: "supabase-retrieval",
          ...metadata
        }
      };
      if (index >= 0) this.dataset.documentIndexJobs[index] = next;
      else this.dataset.documentIndexJobs.push(next);
      await this.persistDocumentIndexJob(next);
    };
    const safePersistEmbeddingMetadata = async (metadata: Record<string, unknown>): Promise<void> => {
      try {
        await persistEmbeddingMetadata(metadata);
      } catch (err) {
        console.warn(
          "[serai] document write embedding metadata update degraded:",
          err instanceof Error ? err.message : err
        );
      }
    };

    if (maxTokens <= 0) {
      this.enqueue(() => safePersistEmbeddingMetadata({
        embeddingStatus: "disabled",
        embeddingBudgetTokens: 0,
        deferred: result.chunks.length
      }));
      return;
    }

    this.enqueue(async () => {
      try {
        const outcome = await ensureDocumentEmbeddingsAfterPersistence(this.ctx, {
          workspaceId: result.document.workspaceId,
          projectId: result.document.projectId,
          actorId: result.revision.actorId,
          documentIds: [result.document.id],
          maxTokens
        });
        if (outcome.warnings.length) {
          console.warn("[serai] document write embedding degraded:", outcome.warnings.join("; "));
        }
        await safePersistEmbeddingMetadata({
          embeddingStatus: outcome.warnings.length ? "degraded" : outcome.deferred > 0 ? "partial" : "succeeded",
          embeddingBudgetTokens: maxTokens,
          requestedDocuments: outcome.requestedDocuments,
          candidateChunks: outcome.candidateChunks,
          embedded: outcome.embedded,
          tokensEmbedded: outcome.tokensEmbedded,
          deferred: outcome.deferred,
          warnings: outcome.warnings
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn("[serai] document write embedding degraded:", message);
        await safePersistEmbeddingMetadata({
          embeddingStatus: "degraded",
          embeddingBudgetTokens: maxTokens,
          requestedDocuments: 1,
          candidateChunks: result.chunks.length,
          embedded: 0,
          tokensEmbedded: 0,
          deferred: result.chunks.length,
          warnings: [message]
        });
      }
    });
  }

  /**
   * Every core document write runs through here: a DENIED write (viewer seat, no write access)
   * throws with a blocked receipt attached, and that receipt is appended before the denial
   * propagates, so a refused write still leaves an audit row (RDM1001-18).
   */
  private documentWrite<T>(write: () => T): T {
    return withDocumentWriteDenialReceipt(write, (receipt) => this.appendReceipt(receipt));
  }

  listDocuments(input: Omit<DocumentInventoryInput, "dataset">): DocumentInventoryResult {
    const result = listDocumentInventoryCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  upsertDocument(input: Omit<DocumentWriteInput, "dataset">): DocumentMutationResult & { version: ResourceVersionRecord } {
    const result = this.persistDocumentMutation(this.documentWrite(() => upsertDocumentCore({ ...input, dataset: this.dataset })), input);
    const version = this.appendVersionForDocumentMutation(result);
    this.scheduleDocumentWriteEmbedding(result);
    return { ...result, version };
  }

  moveDocument(input: Omit<DocumentMoveInput, "dataset">): DocumentMutationResult & { version: ResourceVersionRecord } {
    const result = this.persistDocumentMutation(this.documentWrite(() => moveDocumentCore({ ...input, dataset: this.dataset })), input);
    const version = this.appendVersionForDocumentMutation(result);
    this.scheduleDocumentWriteEmbedding(result);
    return { ...result, version };
  }

  archiveDocument(input: Omit<DocumentWriteInput, "dataset"> & { documentId: UUID }): DocumentMutationResult & { version: ResourceVersionRecord } {
    const result = this.persistDocumentMutation(this.documentWrite(() => archiveDocumentCore({ ...input, dataset: this.dataset })), input);
    const version = this.appendVersionForDocumentMutation(result);
    return { ...result, version };
  }

  getDocumentContent(input: Omit<DocumentReadInput, "dataset"> & { surface?: import("./types.js").AgentSurface }): DocumentContentResult {
    const result = getDocumentContentCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  getDocumentContext(input: Omit<DocumentContextInput, "dataset">): DocumentContextResult {
    const result = getDocumentContextCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  // T3 (context v3): the per-document Q&A path gets the same hybrid lexical ⊕ semantic pipeline
  // document-search uses, scoped to one document via arg_document_id (migration 20260702000200).
  // Any failure — missing embedding provider, RPC/transport error, non-UUID document id, empty
  // hits — degrades to the lexical rankChunks path so the surface never bricks.
  // getDocumentContextFromSemanticHits re-applies the full viewer/revision gate: the RPC runs as
  // service_role and its per-viewer ACL backstop is defense-in-depth, not the only gate.
  async getDocumentContextSemantic(input: Omit<DocumentContextInput, "dataset">): Promise<DocumentContextResult> {
    try {
      const retrievalText = input.query?.trim();
      if (!retrievalText) return this.getDocumentContext(input);
      const rule = classifyRetrievalQuery(retrievalText);
      const { embedQueryWithRateLimitRetry } = await import("./embedding-query-retry.js");
      const queryEmbedding = await embedQueryWithRateLimitRetry(this.retrievalEmbeddingProvider, {
        text: retrievalText,
        task: rule.name === "repo-code" || rule.name === "path" ? "code_retrieval_query" : "retrieval_query",
        dimensions: DEFAULT_EMBEDDING_DIMENSIONS
      });
      const viewer = input.actorId
        ? resolveResourceViewer(this.dataset, input.workspaceId, input.actorId, { projectId: input.projectId })
        : resolveResourceViewerByOwner(this.dataset, input.workspaceId, input.ownerId, { projectId: input.projectId });
      const maxChunks = clampDocumentContextMaxChunks(input);
      const { data, error } = await callHybridRetrievalRpc(this.ctx, {
        arg_query_text: retrievalText,
        arg_query_embedding: vectorValue(queryEmbedding.vector, DEFAULT_EMBEDDING_DIMENSIONS),
        arg_target_workspace_id: input.workspaceId,
        arg_target_project_id: input.projectId ?? null,
        arg_candidate_limit: Math.max(80, maxChunks * 6),
        arg_output_limit: Math.max(32, maxChunks * 4),
        arg_source_weights: { docs: 3 },
        arg_pure_semantic_boundary: knobNumber("retrieval.pureSemanticBoundary", input.tuning),
        arg_exact_match_score_multiplier: knobNumber("retrieval.exactMatchScoreMultiplier", input.tuning),
        arg_rrf_k: knobNumber("retrieval.rrfK", input.tuning),
        arg_slug_exact_enabled: extractSlugAnchor(retrievalText, input.tuning) !== undefined,
        arg_fusion_mode: knobNumber("retrieval.fusionMode", input.tuning),
        arg_lexical_idf_enabled: knobNumber("retrieval.lexicalIdfEnabled", input.tuning) > 0,
        arg_document_id: input.documentId,
        ...buildHybridRetrievalViewerArgs(viewer)
      });
      if (error) throw new Error(`hybrid_retrieve_embeddings rpc failed: ${error.message}`);

      const rows = (data ?? []) as unknown as HybridRetrievalSqlRow[];
      const hits = rows
        .filter((row) => row.source_kind === "docs")
        .map((row) => ({
          chunkId: String(row.source_id ?? ""),
          score: Number(row.fused_relevance ?? row.semantic_rrf ?? 0),
          ...(Number(row.semantic_score ?? 0) > 0 ? { semanticSimilarity: Number(row.semantic_score) } : {})
        }))
        .filter((hit) => hit.chunkId.length > 0);

      if (!hits.length) {
        const fallback = this.getDocumentContext(input);
        fallback.retrievalReceipt.metadata = {
          ...(fallback.retrievalReceipt.metadata ?? {}),
          mode: "document-context-semantic-empty-keyword-fallback"
        };
        return fallback;
      }

      const result = getDocumentContextFromSemanticHits({ ...input, dataset: this.dataset, hits });
      result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
      return result;
    } catch (error) {
      // No embedding provider, RPC permission/transport failure, or invalid uuid — degrade to
      // the lexical ranker (itself audience-gated) rather than failing the surface.
      if (!isEmbeddingRateLimitError(error)) return this.getDocumentContext(input);
      // A provider rate limit that outlasted the bounded retry is transient, not a missing
      // capability: say so on the receipt instead of returning an unmarked lexical answer. The
      // marker is set before the receipt is appended, so the stored receipt carries it too.
      const fallback = getDocumentContextCore({ ...input, dataset: this.dataset });
      fallback.retrievalReceipt.metadata = {
        ...(fallback.retrievalReceipt.metadata ?? {}),
        mode: "document-context-semantic-rate-limited-keyword-fallback",
        semanticFallbackReason: "embedding_rate_limited",
        embeddingAttempts: error.attempts ?? 1
      };
      fallback.retrievalReceipt = this.appendRetrievalReceipt(fallback.retrievalReceipt);
      return fallback;
    }
  }

  getDocumentLines(input: Omit<DocumentLineRangeInput, "dataset">): DocumentLineRangeResult {
    const result = getDocumentLinesCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  patchDocumentLines(input: Omit<DocumentLinePatchInput, "dataset">): DocumentLinePatchResult & { version: ResourceVersionRecord } {
    const result = this.documentWrite(() => patchDocumentLinesCore({ ...input, dataset: this.dataset }));
    this.persistDocumentMutation(result, input);
    const version = this.appendVersionForDocumentMutation(result);
    this.scheduleDocumentWriteEmbedding(result);
    return { ...result, version };
  }

  getDocumentHistory(input: Omit<DocumentHistoryInput, "dataset">): DocumentHistoryResult {
    const result = getDocumentHistoryCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  restoreDocumentRevision(input: Omit<DocumentRestoreInput, "dataset">): DocumentMutationResult & { version: ResourceVersionRecord } {
    const result = this.persistDocumentMutation(this.documentWrite(() => restoreDocumentRevisionCore({ ...input, dataset: this.dataset })), input);
    const version = this.appendVersionForDocumentMutation(result);
    this.scheduleDocumentWriteEmbedding(result);
    return { ...result, version };
  }

  searchDocuments(input: Omit<DocumentSearchInput, "dataset">): DocumentSearchResult {
    const result = searchDocumentsCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  // Semantic document search over the Gemini + hybrid_retrieve_embeddings pipeline. The RPC runs
  // as service_role and the embedding index is only workspace-scoped, so the returned chunk hits
  // are NOT audience-filtered — searchDocumentsFromSemanticHits re-applies the per-viewer document
  // audience gate before any content leaves the store. We over-fetch (output_limit > maxItems) so
  // dropping forbidden hits does not starve the result. Any backend failure degrades to keyword.
  async searchDocumentsSemantic(input: Omit<DocumentSemanticSearchInput, "dataset" | "hits">): Promise<DocumentSearchResult> {
    const maxItems = clampDocumentSearchMaxItems(input);
    try {
      // Strip oversight facet tokens (author:/kind:/since:/…) from the text used for embedding and
      // lexical retrieval so they don't pollute the vector/BM25 match. The ORIGINAL query is still
      // passed to searchDocumentsFromSemanticHits below, which re-parses it to apply the facets.
      // A facet-only query has no free text to embed — fall back to the (audience-gated, faceted)
      // keyword path rather than embedding the literal facet tokens.
      const retrievalText = parseFacetQuery(input.query).query;
      if (!retrievalText) return this.searchDocuments(input);
      const rule = classifyRetrievalQuery(retrievalText);
      const { embedQueryWithRateLimitRetry } = await import("./embedding-query-retry.js");
      const queryEmbedding = await embedQueryWithRateLimitRetry(this.retrievalEmbeddingProvider, {
        text: retrievalText,
        task: rule.name === "repo-code" || rule.name === "path" ? "code_retrieval_query" : "retrieval_query",
        dimensions: DEFAULT_EMBEDDING_DIMENSIONS
      });
      // Resolve the viewer (actor seat, else session owner) so the RPC backstop can drop rows
      // this viewer may not read. searchDocumentsFromSemanticHits + the keyword fallback both
      // re-gate via canReadDocument regardless — this is defense-in-depth, not the only gate.
      const viewer = input.actorId
        ? resolveResourceViewer(this.dataset, input.workspaceId, input.actorId, { projectId: input.projectId })
        : resolveResourceViewerByOwner(this.dataset, input.workspaceId, input.ownerId, { projectId: input.projectId });
      const { data, error } = await callHybridRetrievalRpc(this.ctx, {
        arg_query_text: retrievalText,
        arg_query_embedding: vectorValue(queryEmbedding.vector, DEFAULT_EMBEDDING_DIMENSIONS),
        arg_target_workspace_id: input.workspaceId,
        arg_target_project_id: input.projectId ?? null,
        arg_candidate_limit: Math.max(80, maxItems * 6),
        arg_output_limit: Math.max(32, maxItems * 4),
        arg_source_weights: { docs: 3, repo_code: 2 },
        // §3.4 — both arms read the SAME boundary/multiplier knobs (migration
        // 20260612000400 parameterized the SQL arm; defaults there preserve the
        // legacy `= 0` escape for callers that omit these). 20260702000300 extends
        // the same parity to the RRF damping constant.
        arg_pure_semantic_boundary: knobNumber("retrieval.pureSemanticBoundary", input.tuning),
        arg_exact_match_score_multiplier: knobNumber("retrieval.exactMatchScoreMultiplier", input.tuning),
        arg_rrf_k: knobNumber("retrieval.rrfK", input.tuning),
        arg_slug_exact_enabled: extractSlugAnchor(retrievalText, input.tuning) !== undefined,
        arg_fusion_mode: knobNumber("retrieval.fusionMode", input.tuning),
        arg_lexical_idf_enabled: knobNumber("retrieval.lexicalIdfEnabled", input.tuning) > 0,
        ...buildHybridRetrievalViewerArgs(viewer)
      });
      if (error) throw new Error(`hybrid_retrieve_embeddings rpc failed: ${error.message}`);

      const rows = (data ?? []) as unknown as HybridRetrievalSqlRow[];
      const hits = rows
        .filter((row) => row.source_kind === "docs" || row.source_kind === "repo_code")
        .map((row) => ({
          chunkId: String(row.source_id ?? ""),
          score: Number(row.fused_relevance ?? row.semantic_rrf ?? 0),
          // Thread the raw cosine (T2a score honesty): fused_relevance is an RRF value; the true
          // similarity the RPC computed must survive to the surfaced result.
          ...(Number(row.semantic_score ?? 0) > 0 ? { semanticSimilarity: Number(row.semantic_score) } : {})
        }))
        .filter((hit) => hit.chunkId.length > 0);

      if (!hits.length) {
        const fallback = this.searchDocuments(input);
        fallback.retrievalReceipt.metadata = {
          ...(fallback.retrievalReceipt.metadata ?? {}),
          mode: "document-search-semantic-empty-keyword-fallback"
        };
        return fallback;
      }

      const result = searchDocumentsFromSemanticHits({ ...input, dataset: this.dataset, hits, maxItems });
      result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
      return result;
    } catch (error) {
      // No embedding provider, RPC permission error, or transport failure — degrade to the keyword
      // ranker (which is itself audience-gated) rather than failing the surface.
      if (!isEmbeddingRateLimitError(error)) return this.searchDocuments(input);
      // Same marker as getDocumentContextSemantic: a rate limit that outlasted the bounded retry,
      // recorded before the receipt is appended.
      const fallback = searchDocumentsCore({ ...input, dataset: this.dataset });
      fallback.retrievalReceipt.metadata = {
        ...(fallback.retrievalReceipt.metadata ?? {}),
        mode: "document-search-semantic-rate-limited-keyword-fallback",
        semanticFallbackReason: "embedding_rate_limited",
        embeddingAttempts: error.attempts ?? 1
      };
      fallback.retrievalReceipt = this.appendRetrievalReceipt(fallback.retrievalReceipt);
      return fallback;
    }
  }

  getDocumentBacklinks(input: Omit<DocumentBacklinkInput, "dataset">): DocumentBacklinkResult {
    const result = getDocumentBacklinksCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  getDocumentProvenance(input: Omit<DocumentProvenanceInput, "dataset">): DocumentProvenanceResult {
    const result = getDocumentProvenanceCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  planDocumentGardener(input: Omit<DocumentGardenerInput, "dataset">): DocumentGardenerPlanResult {
    const result = planDocumentGardenerCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  // Dataset-local like the other doc reads — buildDocumentGraph derives everything from the gated
  // inventory over this.dataset, which refresh() has already hydrated. No vector backend needed.
  buildDocumentGraph(input: Omit<DocumentGraphInput, "dataset">): DocumentGraphResult {
    const result = buildDocumentGraphCore({ ...input, dataset: this.dataset });
    result.retrievalReceipt = this.appendRetrievalReceipt(result.retrievalReceipt);
    return result;
  }

  createDiagnosticsBundle(input: DiagnosticsBundleInput): DiagnosticsBundleResult {
    return createDiagnosticsBundleOnStore(this, input);
  }

  getPolicyTimeline(input: PolicyTimelineInput): PolicyTimeline {
    return buildPolicyTimeline(this.dataset, input);
  }

  createGoalProfile(input: Parameters<typeof createGoalProfile>[0]): ReturnType<typeof createGoalProfile> & { version: ResourceVersionRecord } {
    const result = createGoalProfile({ ...input, dataset: this.dataset });
    this.appendGoalProfile(result.profile);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForGoalMutation({
      workspaceId: result.profile.workspaceId,
      projectId: result.profile.projectId,
      actorId: input.actorId,
      resourceKind: "goal-profile",
      resourceId: result.profile.id,
      resourceName: result.profile.name,
      snapshot: { ...result.profile },
      changeSummary: "Created goal profile.",
      receiptId: result.receipt.id,
      operation: "create"
    });
    return { ...result, version };
  }

  updateGoalProfile(input: Parameters<typeof updateGoalProfile>[0]): ReturnType<typeof updateGoalProfile> & { version: ResourceVersionRecord } {
    const result = updateGoalProfile({ ...input, dataset: this.dataset });
    this.appendGoalProfile(result.profile);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForGoalMutation({
      workspaceId: result.profile.workspaceId,
      projectId: result.profile.projectId,
      actorId: input.actorId,
      resourceKind: "goal-profile",
      resourceId: result.profile.id,
      resourceName: result.profile.name,
      snapshot: { ...result.profile },
      changeSummary: "Updated goal profile.",
      receiptId: result.receipt.id,
      operation: result.profile.status === "archived" ? "archive" : "update"
    });
    return { ...result, version };
  }

  linkResourceToGoal(input: Parameters<typeof linkResourceToGoal>[0]): ReturnType<typeof linkResourceToGoal> & { version: ResourceVersionRecord } {
    const result = linkResourceToGoal({ ...input, dataset: this.dataset });
    this.appendGoalResourceLink(result.link);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForGoalMutation({
      workspaceId: result.link.workspaceId,
      projectId: result.link.projectId,
      actorId: input.actorId,
      resourceKind: "goal-resource-link",
      resourceId: result.link.id,
      resourceName: `${result.link.resourceKind}:${result.link.resourceId}`,
      snapshot: { ...result.link },
      changeSummary: "Linked resource to goal.",
      receiptId: result.receipt.id,
      operation: "create"
    });
    return { ...result, version };
  }

  unlinkResourceFromGoal(input: Parameters<typeof unlinkResourceFromGoal>[0]): ReturnType<typeof unlinkResourceFromGoal> & { version: ResourceVersionRecord } {
    const result = unlinkResourceFromGoal({ ...input, dataset: this.dataset });
    this.appendGoalResourceLink(result.link);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForGoalMutation({
      workspaceId: result.link.workspaceId,
      projectId: result.link.projectId,
      actorId: input.actorId,
      resourceKind: "goal-resource-link",
      resourceId: result.link.id,
      resourceName: `${result.link.resourceKind}:${result.link.resourceId}`,
      snapshot: { ...result.link },
      changeSummary: "Archived goal resource link.",
      receiptId: result.receipt.id,
      operation: "archive"
    });
    return { ...result, version };
  }

  private appendVersionForOperationsMutation(input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    resourceKind: "dataset" | "operation";
    resourceId: UUID;
    resourceName: string;
    snapshot: Record<string, unknown>;
    changeSummary: string;
    receiptId: UUID;
    operation?: "create" | "update" | "archive";
  }): ResourceVersionRecord {
    const built = createResourceVersion({
      dataset: this.dataset,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      resourceName: input.resourceName,
      operation: input.operation,
      snapshot: input.snapshot,
      changeSummary: input.changeSummary,
      sourceReceiptIds: [input.receiptId]
    });
    return this.appendResourceVersion(built.version);
  }

  createDataset(input: Omit<Parameters<typeof createDataset>[0], "dataset">): { record: DatasetRecord; receipt: ToolCallReceipt; version: ResourceVersionRecord } {
    const result = createDataset({ ...input, dataset: this.dataset });
    this.appendDataset(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForOperationsMutation({
      workspaceId: result.record.workspaceId,
      projectId: result.record.projectId,
      actorId: input.actorId,
      resourceKind: "dataset",
      resourceId: result.record.id,
      resourceName: result.record.name,
      snapshot: { ...result.record },
      changeSummary: "Created dataset.",
      receiptId: result.receipt.id,
      operation: "create"
    });
    return { ...result, version };
  }

  updateDataset(input: Omit<Parameters<typeof updateDataset>[0], "dataset">): { record: DatasetRecord; receipt: ToolCallReceipt; version: ResourceVersionRecord } {
    const result = updateDataset({ ...input, dataset: this.dataset });
    this.appendDataset(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForOperationsMutation({
      workspaceId: result.record.workspaceId,
      projectId: result.record.projectId,
      actorId: input.actorId,
      resourceKind: "dataset",
      resourceId: result.record.id,
      resourceName: result.record.name,
      snapshot: { ...result.record },
      changeSummary: "Updated dataset.",
      receiptId: result.receipt.id,
      operation: result.record.status === "archived" ? "archive" : "update"
    });
    return { ...result, version };
  }

  ingestDatasetRows(input: Omit<Parameters<typeof ingestDatasetRows>[0], "dataset">): ReturnType<typeof ingestDatasetRows> {
    const result = ingestDatasetRows({ ...input, dataset: this.dataset });
    if (!result.replayed) {
      this.appendReceipt(result.receipt);
      this.appendDatasetIngest(result.ingest);
      for (const row of result.rows) this.appendDatasetRow(row);
    }
    return result;
  }

  voidDatasetIngest(input: Omit<Parameters<typeof voidDatasetIngest>[0], "dataset">): { ingest: DatasetIngestRecord; receipt: ToolCallReceipt } {
    const result = voidDatasetIngest({ ...input, dataset: this.dataset });
    result.receipt = this.appendReceipt(result.receipt);
    this.appendDatasetIngest(result.ingest);
    return result;
  }

  // Pre-migration detection for the operations-layer schema (dataset_query /
  // operation_cycle_open_once RPCs + their tables): missing function/table → the caller degrades
  // to the in-process TS path instead of bricking (deploy-before-push tolerance).
  private isMissingOperationsLayerSchema(error: { message: string }): boolean {
    const code = String((error as { code?: unknown }).code ?? "");
    if (code === "PGRST202" || code === "42883" || code === "42P01") return true;
    return (
      /dataset_query|dataset_rows|datasets|operation_cycle_open_once|operation_cycles/i.test(error.message) &&
      /(does not exist|could not find|schema cache)/i.test(error.message)
    );
  }

  async queryDataset(input: { workspaceId: UUID; projectId?: UUID; request: DatasetQueryRequest }): Promise<DatasetQueryResult> {
    const target = resolveDataset(this.dataset, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      datasetRef: input.request.dataset
    });
    if (!target) throw new Error(`Unknown dataset: ${input.request.dataset}`);
    const refs = await this.resolveScope(input.workspaceId, input.projectId);
    const query: Record<string, unknown> = {
      where: input.request.where ?? [],
      groupBy: input.request.groupBy ?? [],
      aggregates: input.request.aggregates ?? [],
      orderBy: input.request.orderBy ?? []
    };
    if (input.request.limit !== undefined) query.limit = input.request.limit;
    const { data, error } = (await this.client.rpc("dataset_query", {
      p_dataset_id: this.resolveAlias(target.id),
      p_workspace_id: refs.workspaceId,
      p_project_id: refs.projectId ?? null,
      p_query: query
    })) as SupabaseResult<DatasetQueryResult>;
    if (error) {
      // Pre-migration (RPC/tables absent) → evaluate over the hydrated snapshot (the TS oracle).
      if (this.isMissingOperationsLayerSchema(error)) return queryDatasetCore(this.dataset, input);
      throw new Error(`dataset_query rpc failed: ${error.message}`);
    }
    return data ?? queryDatasetCore(this.dataset, input);
  }

  createOperation(input: Omit<Parameters<typeof createOperation>[0], "dataset">): { record: OperationRecord; receipt: ToolCallReceipt; version: ResourceVersionRecord } {
    const result = createOperation({ ...input, dataset: this.dataset });
    this.appendOperation(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForOperationsMutation({
      workspaceId: result.record.workspaceId,
      projectId: result.record.projectId,
      actorId: input.actorId,
      resourceKind: "operation",
      resourceId: result.record.id,
      resourceName: result.record.name,
      snapshot: { ...result.record },
      changeSummary: "Created operation.",
      receiptId: result.receipt.id,
      operation: "create"
    });
    return { ...result, version };
  }

  updateOperation(input: Omit<Parameters<typeof updateOperation>[0], "dataset">): { record: OperationRecord; receipt: ToolCallReceipt; version: ResourceVersionRecord } {
    const result = updateOperation({ ...input, dataset: this.dataset });
    this.appendOperation(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForOperationsMutation({
      workspaceId: result.record.workspaceId,
      projectId: result.record.projectId,
      actorId: input.actorId,
      resourceKind: "operation",
      resourceId: result.record.id,
      resourceName: result.record.name,
      snapshot: { ...result.record },
      changeSummary: "Updated operation.",
      receiptId: result.receipt.id,
      operation: "update"
    });
    return { ...result, version };
  }

  setOperationStatus(input: Omit<Parameters<typeof setOperationStatus>[0], "dataset">): { record: OperationRecord; receipt: ToolCallReceipt; version: ResourceVersionRecord } {
    const result = setOperationStatus({ ...input, dataset: this.dataset });
    this.appendOperation(result.record);
    result.receipt = this.appendReceipt(result.receipt);
    const version = this.appendVersionForOperationsMutation({
      workspaceId: result.record.workspaceId,
      projectId: result.record.projectId,
      actorId: input.actorId,
      resourceKind: "operation",
      resourceId: result.record.id,
      resourceName: result.record.name,
      snapshot: { ...result.record },
      changeSummary: `Set operation status to ${result.record.status}.`,
      receiptId: result.receipt.id,
      operation: result.record.status === "archived" ? "archive" : "update"
    });
    return { ...result, version };
  }

  linkOperationDataset(input: Omit<Parameters<typeof linkOperationDataset>[0], "dataset">): { link: OperationDatasetLink; receipt: ToolCallReceipt } {
    const result = linkOperationDataset({ ...input, dataset: this.dataset });
    result.receipt = this.appendReceipt(result.receipt);
    this.appendOperationDatasetLink(result.link);
    return result;
  }

  openOperationCycle(input: Parameters<typeof openOperationCycleOnStore>[1]): ReturnType<typeof openOperationCycleOnStore> {
    return openOperationCycleOnStore(this, input);
  }

  // Amendment v1.1 #2: the Supabase CAS open path. Reserves the cycle row (id + max+1 cycle_number)
  // via the `operation_cycle_open_once` SECURITY DEFINER RPC — an INSERT guarded by the
  // `operation_cycles_single_open_idx` partial unique index — BEFORE materializing the run/task/
  // receipt. The loser gets a null row and converges on the typed `cycle_already_open` outcome
  // (recording the `cycle_overrun` run event via the sync path). Pre-migration the RPC is absent
  // and this degrades to the synchronous single-writer open.
  async openOperationCycleAtomic(input: OpenOperationCycleInput): Promise<OpenOperationCycleResult> {
    assertOperationWriteAccess(this.dataset, input.workspaceId, input.actorId);
    const operation = resolveOperation(this.dataset, input);
    if (!operation) throw new Error(`Unknown operation: ${input.operationRef}`);
    assertOperationCycleOpenable(operation);
    const now = input.now ?? new Date().toISOString();

    // A locally-visible open cycle needs no round-trip: the sync path records the overrun.
    if (openCycleForOperation(this.dataset, operation.id)) return openOperationCycleOnStore(this, input);

    const { windowStart, windowEnd } = computeOperationCycleWindow(this.dataset, operation, input, now);
    const cycleId = randomUUID();
    const refs = await this.resolveScope(operation.workspaceId, operation.projectId);
    const rawActorId = input.assignedActorId ?? input.actorId;
    const actorId =
      (await this.ctx.resolveOptionalActorId({ workspaceId: operation.workspaceId, projectId: operation.projectId, actorId: rawActorId })) ??
      (isUuid(rawActorId) ? rawActorId : refs.ownerId);

    // Do not reserve a durable single-open slot behind an unrelated queued-write failure.
    await this.flush();
    this.recordStoreWrite("operation_cycle_open_once", "rpc");
    const { data, error } = (await this.client.rpc("operation_cycle_open_once", {
      p_operation_id: this.resolveAlias(operation.id),
      p_workspace_id: refs.workspaceId,
      p_project_id: refs.projectId ?? null,
      p_scope: operation.projectId ? "project" : "global",
      p_actor_id: actorId,
      p_window_start: windowStart,
      p_window_end: windowEnd,
      p_opened_at: now,
      p_cycle_id: cycleId
    })) as SupabaseResult<DbRecord>;

    if (error) {
      if (this.isMissingOperationsLayerSchema(error)) return openOperationCycleOnStore(this, input);
      throw new Error(`operation_cycle_open_once rpc failed: ${error.message}`);
    }

    if (!data || (data as { id?: unknown }).id == null) {
      // Lost the CAS: pull the winning open cycle into the local snapshot (if we don't already see
      // it), then let the sync path record the overrun against it.
      const { data: openRows } = (await this.client
        .from("operation_cycles")
        .select("*")
        .eq("operation_id", this.resolveAlias(operation.id))
        .eq("status", "open")
        .limit(1)) as SupabaseResult<DbRecord[]>;
      const openRow = openRows?.[0];
      if (openRow) this.appendOperationCycle(mapOperationCycleRowImpl(openRow));
      return openOperationCycleOnStore(this, input);
    }

    // Won the reservation: the DB allocated cycle_number under the single-open unique index. The
    // materialize step appends the FULL cycle row by the same id, so the enqueue-upsert fills the
    // run/task/receipt links onto the reserved row.
    const reservedNumber = Number((data as DbRecord).cycle_number);
    try {
      const result = materializeOperationCycleOnStore(this, operation, input, {
        cycleId,
        cycleNumber: Number.isFinite(reservedNumber) && reservedNumber >= 1 ? reservedNumber : 1,
        windowStart,
        windowEnd
      }, now);
      // Materialization is enqueue-backed; drain it here so a failed run/task/receipt/cycle write
      // is still inside the reservation's compensation boundary.
      await this.flush();
      return result;
    } catch (materializationError) {
      const materializationReason = materializationError instanceof Error
        ? materializationError.message
        : String(materializationError);
      const failureTimestamp = new Date().toISOString();
      const reservedMetadata = (data as DbRecord).metadata;
      const metadata = {
        ...(reservedMetadata && typeof reservedMetadata === "object" && !Array.isArray(reservedMetadata)
          ? reservedMetadata as Record<string, unknown>
          : {}),
        openFailure: { reason: materializationReason, timestamp: failureTimestamp }
      };

      try {
        const localCycle = this.dataset.operationCycles.find((cycle) => cycle.id === cycleId);
        const localRun = localCycle?.runId
          ? this.dataset.runs.find((run) => run.id === localCycle.runId)
          : undefined;
        const localTask = localCycle?.taskId
          ? this.dataset.workflowTasks.find((task) => task.id === localCycle.taskId)
          : undefined;

        // Materialization is a sequential application queue, not a database transaction. A late
        // cycle/receipt failure can therefore leave the earlier run and task durable. Terminalize
        // those children before reopening the cycle slot so no orphan remains runnable/claimable.
        if (localRun) {
          this.recordStoreWrite("runs", "update");
          const { error: runCompensationError } = await this.client
            .from("runs")
            .update({ status: "failed", finished_at: failureTimestamp, updated_at: failureTimestamp })
            .eq("id", this.resolveAlias(localRun.id));
          if (runCompensationError) throw new Error(`run compensation failed: ${runCompensationError.message}`);
          Object.assign(localRun, { status: "failed" as const, finishedAt: failureTimestamp, updatedAt: failureTimestamp });
        }

        if (localTask) {
          this.recordStoreWrite("workflow_tasks", "update");
          const { error: taskCompensationError } = await this.client
            .from("workflow_tasks")
            .update({
              status: "failed",
              completed_at: failureTimestamp,
              updated_at: failureTimestamp,
              error: `Operation cycle materialization failed: ${materializationReason}`
            })
            .eq("id", this.resolveAlias(localTask.id));
          if (taskCompensationError) throw new Error(`task compensation failed: ${taskCompensationError.message}`);
          Object.assign(localTask, {
            status: "failed" as const,
            completedAt: failureTimestamp,
            updatedAt: failureTimestamp,
            error: `Operation cycle materialization failed: ${materializationReason}`
          });
        }

        this.recordStoreWrite("operation_cycles", "update");
        const { error: compensationError } = await this.client
          .from("operation_cycles")
          .update({ status: "abandoned", closed_at: failureTimestamp, metadata, updated_at: failureTimestamp })
          .eq("id", this.resolveAlias(cycleId));
        if (compensationError) {
          throw new Error(compensationError.message);
        }

        if (localCycle) {
          Object.assign(localCycle, {
            status: "abandoned" as const,
            closedAt: failureTimestamp,
            metadata,
            updatedAt: failureTimestamp
          });
        }

        // The success receipt may already be durable even when the later cycle write failed.
        // Append an immutable failure/void receipt after terminalizing the children so the audit
        // chain never leaves the earlier success assertion unqualified.
        this.appendReceipt(createReceipt({
          workspaceId: operation.workspaceId,
          projectId: operation.projectId,
          actorId: input.actorId,
          toolName: "hub_operation_cycle_open_compensate",
          riskLevel: "write",
          status: "failed",
          outputHash: sha256({ cycleId, status: "abandoned", reason: materializationReason }),
          input: { operationId: operation.id, cycleId, runId: localCycle?.runId, taskId: localCycle?.taskId },
          safeSummary: buildReceiptSafeSummary({
            decision: "failed",
            result: { cycleId, status: "abandoned", reason: materializationReason }
          }),
          metadata: {
            operationCycleCompensation: true,
            cycleId,
            runId: localCycle?.runId,
            taskId: localCycle?.taskId,
            voidsReceiptId: localCycle?.receiptId,
            materializationReason
          },
          completedAt: failureTimestamp
        }));
        await this.flush();
      } catch (compensationError) {
        const compensationReason = compensationError instanceof Error ? compensationError.message : String(compensationError);
        console.error(
          `[serai] operation cycle ${cycleId} materialization failed and reservation compensation also failed:`,
          { materializationError: materializationReason, compensationError: compensationReason }
        );
        throw new Error(
          `Operation cycle open materialization failed after reservation ${cycleId}: ${materializationReason}; ` +
            `compensation also failed: ${compensationReason}. The reserved slot may remain stranded.`
        );
      }

      throw new Error(
        `Retryable operation cycle open materialization failure after reservation ${cycleId}: ${materializationReason}. ` +
          "The reservation was abandoned; retry the cycle open."
      );
    }
  }

  closeOperationCycle(input: Parameters<typeof closeOperationCycleOnStore>[1]): ReturnType<typeof closeOperationCycleOnStore> {
    return closeOperationCycleOnStore(this, input);
  }

  abandonOperationCycle(input: Parameters<typeof abandonOperationCycleOnStore>[1]): ReturnType<typeof abandonOperationCycleOnStore> {
    return abandonOperationCycleOnStore(this, input);
  }

  compileOperationBrief(input: Parameters<typeof compileOperationBrief>[1]): ReturnType<typeof compileOperationBrief> {
    return compileOperationBrief(this.dataset, input);
  }

  recordMemory(input: MemoryStoreInput): { memory: MemoryRecord; receipt: ToolCallReceipt } {
    return recordMemory(this.ctx, input);
  }

  reconcileMemory(
    proposal: ReconcileMemoryProposal,
    binding: ReconcileMemoryTrustedBinding
  ): Promise<ReconcileMemoryResult> {
    return reconcileMemory(this.ctx, proposal, binding);
  }

  requestApproval(input: ApprovalInput): ApprovalPlan {
    return requestApproval(this.ctx, input);
  }

  bootstrapMem0Agent(input: Parameters<typeof bootstrapMem0Agent>[0]): ReturnType<typeof bootstrapMem0Agent> {
    const result = bootstrapMem0Agent({ ...input, dataset: this.dataset });
    // B4: a re-bootstrap returns the pre-existing connection (already in the dataset).
    // Pushing/persisting it again would duplicate the in-memory row and re-upsert,
    // tripping memory_provider_connections_actor_provider_idx. Only the receipt is new.
    if (result.upgraded || result.reconfigured) {
      const index = this.dataset.memoryProviderConnections.findIndex((connection) => connection.id === result.connection.id);
      if (index >= 0) this.dataset.memoryProviderConnections[index] = result.connection;
      else this.dataset.memoryProviderConnections.push(result.connection);
      this.enqueue(() => this.persistMemoryProviderConnection(result.connection));
    } else if (!result.alreadyBootstrapped) {
      this.dataset.memoryProviderConnections.push(result.connection);
      this.enqueue(() => this.persistMemoryProviderConnection(result.connection));
    }
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  createMem0OffloadCandidate(input: Parameters<typeof createMem0OffloadCandidate>[0]): ReturnType<typeof createMem0OffloadCandidate> {
    const result = createMem0OffloadCandidate({ ...input, dataset: this.dataset });
    this.dataset.memoryOffloadCandidates.push(result.candidate);
    result.receipt = this.appendReceipt(result.receipt);
    this.enqueue(() => this.persistMemoryOffloadCandidate(result.candidate));
    return result;
  }

  // Provider confirmation persists candidate acknowledgement only. The returned proposal must
  // pass through governed reconcileMemory before any hub memory is accepted.
  confirmMemoryOffload(input: ConfirmMemoryOffloadStoreInput): ConfirmMemoryOffloadStoreResult {
    return confirmMemoryOffload(this.ctx, input);
  }

  // P5.R7: explicit mem0 -> hub import. Mirrors the in-memory implementation; dispatches through
  // this store's own createMem0OffloadCandidate/confirmMemoryOffload, so imported candidates and
  // their staged proposals persist without accepting hub memory. Idempotent by external mem0 id.
  importMem0Records(input: Mem0ImportStoreInput): Mem0ImportResult {
    assertMem0ImportApplyAuthorized(this.dataset, input);
    const plan = planMem0Import(this.dataset, { workspaceId: input.workspaceId, projectId: input.projectId, records: input.records });
    if (!input.apply) {
      return {
        mode: "plan",
        planned: plan.toImport.length,
        imported: 0,
        alreadyImported: plan.alreadyImported,
        skipped: plan.skipped,
        memoryIds: [],
        candidateIds: []
      };
    }
    const reconciliationProposals: ReconcileMemoryProposal[] = [];
    const applied = applyMem0ImportPlan(plan, {
      createCandidate: (item) =>
        this.createMem0OffloadCandidate({
          dataset: this.dataset,
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          namespace: item.namespace,
          subject: item.subject,
          content: item.content,
          confidence: item.confidence,
          source: item.source,
          extraMetadata: item.extraMetadata
        }).candidate,
      confirm: (candidateId) => {
        const confirmed = this.confirmMemoryOffload({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          candidateId,
          actorId: input.actorId
        });
        if (confirmed.reconciliationProposal) reconciliationProposals.push(confirmed.reconciliationProposal);
        return {};
      }
    });
    return {
      mode: "apply",
      planned: plan.toImport.length,
      imported: reconciliationProposals.length,
      alreadyImported: plan.alreadyImported,
      skipped: plan.skipped,
      memoryIds: applied.memoryIds,
      candidateIds: applied.candidateIds,
      reconciliationProposals
    };
  }

  createSoulProfile(input: Parameters<typeof createSoulProfile>[0]): ReturnType<typeof createSoulProfile> {
    const result = createSoulProfile({ ...input, dataset: this.dataset });
    this.dataset.soulProfiles.push(result.profile);
    result.receipt = this.appendReceipt(result.receipt);
    this.enqueue(() => this.persistSoulProfile(result.profile));
    return result;
  }

  recordSoulEvolutionEvent(input: Parameters<typeof recordSoulEvolutionEvent>[0]): ReturnType<typeof recordSoulEvolutionEvent> {
    const result = recordSoulEvolutionEvent({ ...input, dataset: this.dataset });
    this.dataset.soulEvents.push(result.event);
    result.receipt = this.appendReceipt(result.receipt);
    this.enqueue(() => this.persistSoulEvent(result.event));
    return result;
  }

  createSeatProfile(input: Parameters<typeof createSeatProfile>[0]): ReturnType<typeof createSeatProfile> {
    const result = createSeatProfile({ ...input, dataset: this.dataset });
    this.dataset.seatProfiles.push(result.profile);
    result.receipt = this.appendReceipt(result.receipt);
    this.enqueue(() => this.persistSeatProfile(result.profile));
    return result;
  }

  recordSeatProfileEvent(input: Parameters<typeof recordSeatProfileEvent>[0]): ReturnType<typeof recordSeatProfileEvent> {
    const result = recordSeatProfileEvent({ ...input, dataset: this.dataset });
    this.dataset.seatProfileEvents.push(result.event);
    result.receipt = this.appendReceipt(result.receipt);
    this.enqueue(() => this.persistSeatProfileEvent(result.event));
    return result;
  }

  async readSeatProfile(input: ReadSeatProfileInput): Promise<SeatProfile | undefined> {
    const refs = await this.resolveScope(input.workspaceId);
    const profileId = this.resolveAlias(input.profileId);
    if (!isUuid(profileId)) return undefined;
    const row = await this.selectMaybeSingleRow(
      "seat_profiles",
      (query) => query.select("*").eq("id", profileId).eq("workspace_id", refs.workspaceId).maybeSingle(),
      "seat profile read failed"
    );
    return row ? mapSeatProfileRow(row) : undefined;
  }

  bindAgentToSeat(input: Parameters<typeof bindAgentToSeat>[0]): ReturnType<typeof bindAgentToSeat> {
    const result = bindAgentToSeat({ ...input, dataset: this.dataset });
    this.dataset.agentRegistrations.push(result.registration);
    result.receipt = this.appendReceipt(result.receipt);
    this.enqueue(() => this.persistAgentRegistration(result.registration));
    return result;
  }

  revokeAgentRegistration(input: Parameters<typeof revokeAgentRegistration>[0]): ReturnType<typeof revokeAgentRegistration> {
    const result = revokeAgentRegistration({ ...input, dataset: this.dataset });
    const index = this.dataset.agentRegistrations.findIndex((reg) => reg.id === result.registration.id);
    if (index >= 0) this.dataset.agentRegistrations[index] = result.registration;
    result.receipt = this.appendReceipt(result.receipt);
    this.enqueue(() => this.persistAgentRegistration(result.registration));
    return result;
  }

  appendSeatTemplate(template: SeatTemplate): SeatTemplate {
    return appendSeatTemplateImpl(this.ctx, template);
  }

  createSeatTemplate(input: Omit<CreateSeatTemplateInput, "dataset">): ReturnType<typeof createSeatTemplate> {
    const result = createSeatTemplate({ ...input, dataset: this.dataset });
    this.appendSeatTemplate(result.template);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  updateSeatTemplate(input: Omit<UpdateSeatTemplateInput, "dataset">): ReturnType<typeof updateSeatTemplate> {
    const result = updateSeatTemplate({ ...input, dataset: this.dataset });
    this.appendSeatTemplate(result.template);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  onboardSeatFromTemplate(input: OnboardSeatFromTemplateInput): OnboardSeatFromTemplateResult {
    return onboardSeatFromTemplateOnStore(this, input);
  }

  inviteWorkspaceMember(input: StoreInviteWorkspaceMemberInput): ReturnType<typeof inviteWorkspaceMember> {
    const result = inviteWorkspaceMember({ ...input, dataset: this.dataset });
    this.appendWorkspaceMember(result.member);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  activateWorkspaceMember(input: StoreActivateWorkspaceMemberInput): ReturnType<typeof activateWorkspaceMember> {
    const result = activateWorkspaceMember({ ...input, dataset: this.dataset });
    this.updateWorkspaceMember(result.member);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  changeWorkspaceMemberRole(input: StoreChangeWorkspaceMemberRoleInput): ReturnType<typeof changeWorkspaceMemberRole> {
    const result = changeWorkspaceMemberRole({ ...input, dataset: this.dataset });
    this.updateWorkspaceMember(result.member);
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  disableWorkspaceMember(input: StoreDisableWorkspaceMemberInput): ReturnType<typeof disableWorkspaceMember> {
    const result = disableWorkspaceMember({ ...input, dataset: this.dataset });
    this.updateWorkspaceMember(result.member);
    result.receipt = this.appendReceipt(result.receipt);
    if (result.member.userId) {
      rehomeOffboardedSeatBindingsOnStore(this, {
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        disabledOwnerId: result.member.userId,
        reason: input.reason,
        disableReceiptId: result.receipt.id
      });
    }
    return result;
  }

  createResourceVersion(
    input: Parameters<typeof createResourceVersion>[0],
    options?: AppendResourceVersionOptions
  ): ReturnType<typeof createResourceVersion> {
    const persistenceOptions = options ? { ...options } : undefined;
    assertResourceVersionOptions(this.getSchemaCompatibility(), persistenceOptions);
    const result = createResourceVersion({ ...input, dataset: this.dataset });
    this.dataset.resourceVersions.push(result.version);
    result.receipt = this.appendReceipt(result.receipt);
    this.enqueue(() => this.persistResourceVersion(result.version, persistenceOptions));
    return result;
  }

  appendResourceVersion(
    version: ResourceVersionRecord,
    options?: AppendResourceVersionOptions
  ): ResourceVersionRecord {
    return appendResourceVersionImpl(this.ctx, version, options);
  }

  ensureResourceVersionsLoaded(versionIds: UUID[]): Promise<ResourceVersionRecord[]> {
    return ensureResourceVersionsLoadedImpl(this.ctx, versionIds);
  }

  listResourceVersionHistory(input: {
    workspaceId: UUID;
    projectId?: UUID;
    resourceKind: ResourceVersionRecord["resourceKind"];
    resourceId: UUID;
    limit?: number;
  }): Promise<ResourceVersionRecord[]> {
    return listResourceVersionHistoryImpl(this.ctx, input);
  }

  createFeatureCheckpoint(input: Parameters<typeof createFeatureCheckpoint>[0]): ReturnType<typeof createFeatureCheckpoint> {
    const result = createFeatureCheckpoint({ ...input, dataset: this.dataset });
    this.dataset.checkpoints.push(result.checkpoint);
    result.receipt = this.appendReceipt(result.receipt);
    this.enqueue(() => this.persistCheckpoint(result.checkpoint));
    return result;
  }

  installExtension(input: Parameters<typeof installExtensionCore>[0]): ExtensionMutationResult<WorkspaceExtensionInstall> {
    const result = installExtensionCore({ ...input, dataset: this.dataset });
    if (result.resource) {
      const index = this.dataset.extensionInstalls.findIndex((item) => item.id === result.resource!.id);
      if (index >= 0) this.dataset.extensionInstalls[index] = result.resource;
      else this.dataset.extensionInstalls.push(result.resource);
      this.enqueue(() => this.persistExtensionInstall(result.resource!));
    }
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  disableExtensionInstall(input: Parameters<typeof disableExtensionInstallCore>[0]): ExtensionMutationResult<ExtensionDisableResource> {
    const result = disableExtensionInstallCore({ ...input, dataset: this.dataset });
    if (result.resource) {
      const installIndex = this.dataset.extensionInstalls.findIndex((item) => item.id === result.resource!.install.id);
      if (installIndex >= 0) this.dataset.extensionInstalls[installIndex] = result.resource.install;
      for (const binding of result.resource.bindings) {
        const index = this.dataset.projectToolBindings.findIndex((item) => item.id === binding.id);
        if (index >= 0) this.dataset.projectToolBindings[index] = binding;
      }
      for (const tool of result.resource.tools) {
        const index = this.dataset.tools.findIndex((item) => item.id === tool.id);
        if (index >= 0) this.dataset.tools[index] = tool;
      }
      this.enqueue(async () => {
        await this.persistExtensionInstall(result.resource!.install);
        await Promise.all(result.resource!.bindings.map((binding) => this.persistProjectToolBinding(binding)));
        await Promise.all(result.resource!.tools.map((tool) => this.persistTool(tool)));
      });
    }
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  bindExtensionToolToProject(input: Parameters<typeof bindExtensionToolToProjectCore>[0]): ExtensionMutationResult<ExtensionBindingResource> {
    const result = bindExtensionToolToProjectCore({ ...input, dataset: this.dataset });
    if (result.resource) {
      if (result.resource.mcpConnection) {
        const index = this.dataset.mcpConnections.findIndex((item) => item.id === result.resource!.mcpConnection!.id);
        if (index >= 0) this.dataset.mcpConnections[index] = result.resource.mcpConnection;
        else this.dataset.mcpConnections.push(result.resource.mcpConnection);
      }
      const bindingIndex = this.dataset.projectToolBindings.findIndex((item) => item.id === result.resource!.binding.id);
      if (bindingIndex >= 0) this.dataset.projectToolBindings[bindingIndex] = result.resource.binding;
      else this.dataset.projectToolBindings.push(result.resource.binding);
      const toolIndex = this.dataset.tools.findIndex((item) => item.id === result.resource!.tool.id);
      if (toolIndex >= 0) this.dataset.tools[toolIndex] = result.resource.tool;
      else this.dataset.tools.push(result.resource.tool);
      this.enqueue(async () => {
        if (result.resource!.mcpConnection) await this.persistMcpConnection(result.resource!.mcpConnection);
        await this.persistTool(result.resource!.tool);
        await this.persistProjectToolBinding(result.resource!.binding);
      });
    }
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  activateSessionExtension(input: Parameters<typeof activateSessionExtensionCore>[0]): ExtensionMutationResult<ExtensionActivationResource> {
    const result = activateSessionExtensionCore({ ...input, dataset: this.dataset });
    if (result.resource) {
      this.dataset.sessionExtensionActivations.push(result.resource.activation);
      this.enqueue(() => this.persistSessionExtensionActivation(result.resource!.activation));
    }
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  registerMcpConnection(input: Parameters<typeof registerMcpConnection>[0]): SelfServiceResult<McpConnection> {
    const result = registerMcpConnection({ ...input, dataset: this.dataset });
    if (result.resource) {
      const index = this.dataset.mcpConnections.findIndex((connection) => connection.id === result.resource!.id);
      if (index >= 0) this.dataset.mcpConnections[index] = result.resource;
      else this.dataset.mcpConnections.push(result.resource);
      this.enqueue(() => this.persistMcpConnection(result.resource!), { origin: "registerMcpConnection" });
    }
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  enableConnector(input: Parameters<typeof enableConnector>[0]): SelfServiceResult<ConnectorEnablement> {
    const result = enableConnector({ ...input, dataset: this.dataset });
    if (result.resource) {
      this.dataset.integrations.push(result.resource.integration);
      this.dataset.tools.push(...result.resource.importedTools);
      this.enqueue(async () => {
        await this.persistIntegrationConnection(result.resource!.integration);
        await Promise.all(result.resource!.importedTools.map((tool) => this.persistTool(tool)));
      });
    }
    result.receipt = this.appendReceipt(result.receipt);
    return result;
  }

  addAgentSkill(input: Parameters<typeof addAgentSkill>[0]): SelfServiceResult<SkillCandidate> {
    const result = addAgentSkill({ ...input, dataset: this.dataset });
    if (result.resource) {
      this.appendSkillCandidate(result.resource);
      this.autoMarkSeatPrivate({
        workspaceId: result.resource.workspaceId,
        actorId: result.resource.actorId,
        resourceKind: "skill",
        resourceId: result.resource.id,
        projectId: result.resource.projectId
      });
    }
    for (const event of result.attributionEvents ?? []) {
      this.appendSkillAttributionEvent(event);
    }
    result.receipt = this.appendReceipt(result.receipt);
    if (result.forgeActionEvent) this.appendForgeActionEvent(result.forgeActionEvent);
    return result;
  }

  mergeSkills(input: Parameters<typeof mergeSkillsCore>[1]) {
    return mergeSkillsCore(this, input);
  }

  private readonly failedWriteCauses = new Map<number, unknown>();
  private readonly skippedWriteCauses = new Map<number, { dependencySequence: number; cause: unknown; label?: string }>();

  private retainTrackedWriteOutcome(sequence: number): void {
    this.trackedWriteOutcomeRetainers.set(
      sequence,
      (this.trackedWriteOutcomeRetainers.get(sequence) ?? 0) + 1
    );
    if (!this.trackedWriteOutcomes.has(sequence)) {
      this.trackedWriteOutcomes.set(sequence, "pending");
    }
  }

  private releaseTrackedWriteOutcome(sequence: number): void {
    const remaining = (this.trackedWriteOutcomeRetainers.get(sequence) ?? 0) - 1;
    if (remaining > 0) {
      this.trackedWriteOutcomeRetainers.set(sequence, remaining);
      return;
    }
    this.trackedWriteOutcomeRetainers.delete(sequence);
    this.trackedWriteOutcomes.delete(sequence);
  }

  private queueSettlement(retainFailure: boolean): Promise<string[]> {
    const settlement = this.settlementTail.then(() => this.settlePendingWrites(retainFailure));
    this.settlementTail = settlement.then(() => undefined, () => undefined);
    return settlement;
  }

  private async settlePendingWrites(retainFailure = false): Promise<string[]> {
    while (this.pending.size > 0) {
      await Promise.allSettled(Array.from(this.pending));
    }
    const writtenTables = [...this.pendingWriteTables];
    this.pendingWriteTables.clear();
    this.invalidateFreshness({ tables: writtenTables });
    if (retainFailure && this.pendingFailure && !this.lastDeferredFailure) {
      this.lastDeferredFailure = {
        message: this.pendingFailure instanceof Error ? this.pendingFailure.message : String(this.pendingFailure),
        at: new Date().toISOString()
      };
    }
    this.failedWriteSequences.clear();
    this.failedWriteCauses.clear();
    this.skippedWriteCauses.clear();
    // Every queued write has settled, so every recorded receipt prerequisite is now inert —
    // `dependsOn` only skips against failedWriteSequences/skippedWriteCauses, both just cleared.
    // Reclaiming here is therefore semantically free AND it is the only seam that reclaims a
    // receipt whose insert FAILED: mutateReceipt deletes on success paths only, so without this
    // a permanently-failed receipt kept its entry for the life of the process.
    this.receiptWriteSequences.clear();
    this.keyRecordWriteSequences.clear();
    this.encryptedPayloadWriteSequences.clear();
    return writtenTables;
  }

  private enqueue(action: () => Promise<void>, options?: SupabaseEnqueueOptions): number {
    const inheritedDependencies = this.enqueueDependencyScopes.flatMap((scope) => scope.dependsOn ?? []);
    const dependsOn = [...new Set([...(options?.dependsOn ?? []), ...inheritedDependencies])];
    const inheritedLabel = this.enqueueDependencyScopes.at(-1)?.dependencyLabel;
    const resolvedOptions = dependsOn.length > 0 || inheritedLabel
      ? {
          ...options,
          ...(dependsOn.length > 0 ? { dependsOn } : {}),
          dependencyLabel: options?.dependencyLabel ?? inheritedLabel
        }
      : options;
    const sequence = ++this.queuedWriteSequence;
    if (this.hookCloseoutWriteCapture) {
      this.hookCloseoutWriteCapture.writes.push({ action, ...(resolvedOptions ? { options: resolvedOptions } : {}) });
      return sequence;
    }
    for (const batch of this.trackedWriteBatches.values()) {
      if (batch.sealed) continue;
      batch.sequences.add(sequence);
      this.retainTrackedWriteOutcome(sequence);
    }
    const pending = this.writeTail
      .then(async () => {
        await this.waitForWriteDispatch();
        const failedDependency = resolvedOptions?.dependsOn?.find((dependency) =>
          this.failedWriteSequences.has(dependency) || this.skippedWriteCauses.has(dependency)
        );
        if (failedDependency !== undefined) {
          const cause = this.failedWriteCauses.get(failedDependency)
            ?? this.skippedWriteCauses.get(failedDependency)?.cause;
          if (this.trackedWriteOutcomes.has(sequence)) {
            this.trackedWriteOutcomes.set(sequence, "skipped");
          }
          this.skippedWriteCauses.set(sequence, {
            dependencySequence: failedDependency,
            cause,
            label: resolvedOptions?.dependencyLabel
          });
          resolvedOptions?.onSkipped?.();
          console.warn(
            `[serai] skipped queued write${resolvedOptions?.dependencyLabel ? ` (${resolvedOptions.dependencyLabel})` : ""} because prerequisite write ${failedDependency} failed:`,
            cause instanceof Error ? cause.message : cause
          );
          return;
        }
        await runWithWriteDispatchContext((query, operation) => this.dispatchWriteQuery(query, operation), action);
        if (this.trackedWriteOutcomes.has(sequence)) {
          this.trackedWriteOutcomes.set(sequence, "succeeded");
        }
      })
      .catch((error: unknown) => {
        const attributedError = resolvedOptions?.origin
          ? Object.assign(
              new Error(`Queued write from ${resolvedOptions.origin} failed: ${error instanceof Error ? error.message : String(error)}`),
              { cause: error, originOperation: resolvedOptions.origin }
            )
          : error;
        if (this.trackedWriteOutcomes.has(sequence)) {
          this.trackedWriteOutcomes.set(sequence, "failed");
        }
        if (resolvedOptions?.nonFatal) {
          console.warn("[serai] non-fatal persistence action failed:", attributedError instanceof Error ? attributedError.message : attributedError);
          return;
        }
        this.failedWriteSequences.add(sequence);
        this.failedWriteCauses.set(sequence, attributedError);
        // Preserve the first failure. writeTail intentionally recovers so independent later
        // writes can drain; without this guard a downstream FK cascade replaces the causal error.
        this.pendingFailure ??= attributedError;
        throw attributedError;
      })
      .finally(() => {
        this.pending.delete(pending);
      });
    this.writeTail = pending.catch(() => undefined);
    this.pending.add(pending);
    return sequence;
  }

  private resolveAlias(value: UUID): UUID {
    return this.idAliases.get(value) ?? value;
  }

  private resolvePersistedReceiptId(value: UUID): UUID | undefined {
    const resolved = this.resolveAlias(value);
    if (!isUuid(resolved)) return undefined;
    return this.persistedReceiptIds.has(resolved) ? resolved : undefined;
  }

  private resolvePersistedWorkflowLiveItemId(value: UUID): UUID | undefined {
    const resolved = this.resolveAlias(value);
    if (!isUuid(resolved)) return undefined;
    return this.persistedWorkflowLiveItemIds.has(resolved) ? resolved : undefined;
  }

  private durableWorkflowTaskId(value: UUID): UUID {
    const resolved = this.resolveAlias(value);
    return isUuid(resolved) ? resolved : deterministicUuid(`workflow-task:${resolved}`);
  }

  private durableWorkflowScheduleId(value: UUID): UUID {
    const resolved = this.resolveAlias(value);
    return isUuid(resolved) ? resolved : deterministicUuid(`workflow-schedule:${resolved}`);
  }

  private registerSeedAliases(scope: ScopeRefs) {
    for (const seedWorkspace of this.seed.workspaces) {
      const workspace = this.dataset.workspaces.find((item) => item.slug === seedWorkspace.slug) ?? this.dataset.workspaces.find((item) => item.id === scope.workspaceId);
      if (workspace) this.idAliases.set(seedWorkspace.id, workspace.id);
    }
    for (const seedProject of this.seed.projects) {
      const project = this.dataset.projects.find((item) => item.slug === seedProject.slug);
      if (project) this.idAliases.set(seedProject.id, project.id);
    }
    for (const seedActor of this.seed.actors) {
      const projectId = seedActor.projectId ? this.resolveAlias(seedActor.projectId) : undefined;
      const actor = this.dataset.actors.find(
        (item) => item.surface === seedActor.surface && (!projectId || !item.projectId || item.projectId === projectId)
      );
      if (actor) this.idAliases.set(seedActor.id, actor.id);
    }
    for (const seedMember of this.seed.members) {
      const member = this.dataset.members.find((item) => item.userId === seedMember.userId && item.role === seedMember.role);
      if (member) this.idAliases.set(seedMember.id, member.id);
    }
    for (const seedSession of this.seed.sessions) {
      const actorId = this.resolveAlias(seedSession.actorId);
      const session = this.dataset.sessions.find((item) => item.actorId === actorId && item.title === seedSession.title);
      if (session) this.idAliases.set(seedSession.id, session.id);
    }
  }

  private withActiveRefreshAbortSignal<T>(query: T, requestSignal?: AbortSignal): T {
    const activeRefreshAbortSignal = this.refreshAbortSignalStorage.getStore() ?? this.activeRefreshAbortSignal;
    const abortable = query as { abortSignal?: (signal: AbortSignal) => T };
    const signal = activeRefreshAbortSignal && requestSignal
      ? typeof AbortSignal.any === "function"
        ? AbortSignal.any([activeRefreshAbortSignal, requestSignal])
        : activeRefreshAbortSignal
      : activeRefreshAbortSignal ?? requestSignal;
    return signal && typeof abortable.abortSignal === "function"
      ? abortable.abortSignal(signal)
      : query;
  }

  private runWithActiveRefreshAbortSignal<T>(signal: AbortSignal, run: () => T): T {
    return this.refreshAbortSignalStorage.run(signal, run);
  }

  /**
   * Number of physical store reads this instance has issued since construction
   * (or since the last {@link drainStoreReadCount}). This is the real signal the
   * bench `context` collector consumes as `context.mcp.hydration_reads`.
   */
  get readCount(): number {
    return this.storeReadCount;
  }

  /** Read and reset the store-read counter. */
  drainStoreReadCount(): number {
    const count = this.storeReadCount;
    this.storeReadCount = 0;
    return count;
  }

  // Centralized read accounting: bump the in-memory counter, nothing else.
  //
  // This deliberately emits NO durable latency span. It used to open+close a zero-duration
  // `store` span per physical PostgREST read, which made every sampled request root fan out
  // into one durable `bench_latency_spans` row per read — the single largest row-growth
  // source in the database (274 MB / 445k rows, ~317k rows in 30 days). Per-operation raw
  // latency is not decision-grade signal; the request-level `store.hydrate` / `store.flush`
  // spans emitted by the host surfaces already carry the store cost of a request, and the
  // live read fan-out is served by `readCount` / `drainStoreReadCount` below, which are what
  // the bench `context` collector actually consumes as `context.mcp.hydration_reads`.
  private recordStoreRead(_table: string, _op: "select" | "rpc"): void {
    this.storeReadCount += 1;
  }

  private recordStoreWrite(table: string, op: "insert" | "upsert" | "update" | "delete" | "rpc"): void {
    if (op !== "rpc") {
      this.pendingWriteTables.add(table);
      return;
    }
    const tables = SUPABASE_RPC_WRITE_TABLES[table];
    if (tables === "*") {
      this.pendingWriteTables.add("*");
      return;
    }
    for (const writtenTable of tables ?? []) this.pendingWriteTables.add(writtenTable);
  }


  private recordHydrationTableStatus(status: RuntimeHydrationReadStatus): void {
    this.activeHydrationReadStatuses?.push(status);
  }

  private recordHydrationWindowStatus(
    table: string,
    returned: number,
    window: number,
    countsAsSaturation = true,
    reason?: string
  ): void {
    this.recordHydrationTableStatus({
      table,
      status: returned === 0 ? "empty" : returned === window ? "windowed" : "complete",
      returned,
      window,
      countsAsSaturation,
      ...(reason ? { reason } : {})
    });
  }

  private warnIfHydrationWindowFull(
    table: string,
    returned: number,
    window: number,
    warnOnFull: boolean | undefined
  ): void {
    if (this.activeRefreshQuietDegrade || warnOnFull === false || returned !== window) return;
    console.warn(`[serai] refresh ${table}: fetched ${window} rows; results may be truncated`);
  }

  /**
   * Window accounting for the keyset-paged event reads.
   *
   * recordHydrationWindowStatus classifies ANY `returned < window` as "complete" — correct only
   * when the loop ran out of rows. A loop that stopped for any other reason returned less than the
   * window while more rows exist, and reporting that as "complete" is the exact over-report these
   * helpers were paged to remove. Truncated exits are reported as "windowed" (the honest "there is
   * more behind this read" status) with the reason attached, so a hydration incident shows WHY the
   * table is short instead of claiming it is whole.
   */
  private recordHydrationPagedWindowStatus(table: string, returned: number, window: number, truncationReason?: string): void {
    if (!truncationReason) {
      this.recordHydrationWindowStatus(table, returned, window);
      return;
    }
    this.recordHydrationTableStatus({
      table,
      status: returned === 0 ? "empty" : "windowed",
      returned,
      window,
      countsAsSaturation: true,
      reason: truncationReason
    });
  }

  private recordHydrationCompleteStatus(table: string, returned: number): void {
    this.recordHydrationTableStatus({
      table,
      status: returned === 0 ? "empty" : "complete",
      returned
    });
  }
  private async selectRows(table: string, columns: string, build: (query: any) => any): Promise<DbRecord[]> {
    this.recordStoreRead(table, "select");
    const query = this.withActiveRefreshAbortSignal(build(this.client.from(table).select(columns)));
    const { data, error } = (await query) as SupabaseResult<DbRecord[]>;
    if (error) throw new Error(`${table} select failed: ${error.message}`);
    return data ?? [];
  }

  private isMissingTableError(error: unknown): boolean {
    const value = error as { code?: unknown; message?: unknown };
    const message = typeof value?.message === "string" ? value.message : String(error);
    return value?.code === "42P01" ||
      value?.code === "PGRST205" ||
      /relation .* does not exist/i.test(message) ||
      /could not find .*table/i.test(message) ||
      /schema cache/i.test(message);
  }

  private async selectWindowedRowsIfTableExists(
    table: string,
    columns: string,
    build: (query: any) => any,
    options: { limit?: number; orderColumn?: string; warnOnFull?: boolean } = {}
  ): Promise<DbRecord[]> {
    const limit = options.limit ?? refreshRowWindowForTable(table);
    this.recordStoreRead(table, "select");
    const query = this.withActiveRefreshAbortSignal(
      build(this.client.from(table).select(columns))
        .order(options.orderColumn ?? refreshRowOrderColumn(table), { ascending: false })
        .order("id", { ascending: false })
        .limit(limit)
    );
    const { data, error } = (await query) as SupabaseResult<DbRecord[]>;
    if (error) {
      if (this.isMissingTableError(error)) {
        this.recordHydrationTableStatus({
          table,
          status: "absent",
          returned: 0,
          window: limit,
          countsAsSaturation: options.warnOnFull !== false,
          reason: error.message
        });
        return [];
      }
      throw new Error(`${table} select failed: ${error.message}`);
    }
    return this.adoptWindowedRows(table, data ?? [], { limit, warnOnFull: options.warnOnFull });
  }

  /** Rows this refresh already holds: record them as the windowed read they stand in for. */
  private adoptWindowedRows(
    table: string,
    rows: DbRecord[],
    options: { limit?: number; warnOnFull?: boolean } = {}
  ): DbRecord[] {
    const limit = options.limit ?? refreshRowWindowForTable(table);
    this.recordHydrationWindowStatus(table, rows.length, limit, options.warnOnFull !== false);
    this.warnIfHydrationWindowFull(table, rows.length, limit, options.warnOnFull);
    return rows;
  }

  private async selectWindowedRows(
    table: string,
    columns: string,
    build: (query: any) => any,
    options: { limit?: number; orderColumn?: string; warnOnFull?: boolean } = {}
  ): Promise<DbRecord[]> {
    const limit = options.limit ?? refreshRowWindowForTable(table);
    const rows = await this.selectRows(table, columns, (query) =>
      build(query)
        .order(options.orderColumn ?? refreshRowOrderColumn(table), { ascending: false })
        .order("id", { ascending: false })
        .limit(limit)
    );
    this.recordHydrationWindowStatus(table, rows.length, limit, options.warnOnFull !== false);
    this.warnIfHydrationWindowFull(table, rows.length, limit, options.warnOnFull);
    return rows;
  }

  private async selectWorkflowTaskHydrationRows(workspaceId: UUID, projectId?: UUID): Promise<DbRecord[]> {
    const terminalWindow = refreshRowWindowForTable("workflow_tasks");
    const [nonTerminal, terminal] = await Promise.all([
      this.selectRowsPaged("workflow_tasks", "*", (query) =>
        projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
          .in("status", WORKFLOW_TASK_NON_TERMINAL_STATUSES)
          .order("updated_at", { ascending: true })
          .order("id", { ascending: true })
      ),
      this.selectWindowedRows("workflow_tasks", "*", (query) =>
        projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
          .in("status", WORKFLOW_TASK_TERMINAL_STATUSES),
        { limit: terminalWindow, orderColumn: "updated_at" }
      )
    ]);
    this.lastWorkflowTaskHydrationWindow = {
      nonTerminalRows: nonTerminal.length,
      terminalRows: terminal.length,
      terminalWindow,
      terminalTruncated: terminal.length === terminalWindow
    };
    const rowsById = new Map<string, DbRecord>();
    for (const row of [...nonTerminal, ...terminal]) rowsById.set(String(row.id), row);
    return [...rowsById.values()];
  }

  private async selectApprovalRequestHydrationRows(workspaceId: UUID, projectId?: UUID): Promise<DbRecord[]> {
    const terminalWindow = refreshRowWindowForTable("approval_requests");
    const [pending, terminal] = await Promise.all([
      this.selectRowsPaged("approval_requests", "*", (query) =>
        projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
          .in("status", ["pending"])
          .order("requested_at", { ascending: true })
          .order("id", { ascending: true })
      ),
      this.selectWindowedRows("approval_requests", "*", (query) =>
        projectScopedRows(query.eq("workspace_id", workspaceId), projectId)
          .in("status", ["approved", "rejected", "expired"]),
        { limit: terminalWindow, orderColumn: "requested_at" }
      )
    ]);
    const rowsById = new Map<string, DbRecord>();
    for (const row of [...pending, ...terminal]) rowsById.set(String(row.id), row);
    return [...rowsById.values()];
  }

  // Newest-first run-event window, KEYSET-paged (never offset-paged: an append-heavy table shifts
  // under OFFSET and drops/duplicates rows). Each page resumes from the previous page's last row on
  // the (occurred_at, sequence, id) cursor. That triple has to be TOTAL for the resume to be exact:
  // bulk-appended events share occurred_at and sequence repeats across runs, so `id` — ordered
  // descending like the other two — is what makes the comparison strict and lets page N+1 start
  // exactly where page N stopped. The `.or(a.lt.X, and(a.eq.X, b.lt.Y), and(a.eq.X, b.eq.Y, id.lt.Z))`
  // predicate is that strict row comparison spelled out for PostgREST.
  //
  // The loop stops at refreshEventWindow() rows; a short page ends it. See the honesty note on
  // recordHydrationPagedWindowStatus for why a truncated exit must not report "complete", and
  // refreshEventPageSize for the server page cap the page size declares.
  private async selectRecentRunEventRows(
    workspaceId: UUID, projectId?: UUID, input: SupabaseRefreshInput = {}
  ): Promise<DbRecord[]> {
    if (input.runId || input.after || input.sinceSequence !== undefined || input.actorId ||
        input.sessionId || input.surface || input.eventId || input.limit !== undefined) {
      return this.selectRunEventReadRows(workspaceId, projectId, input);
    }
    const window = refreshEventWindow();
    const pageSize = Math.min(window, refreshEventPageSize());
    const maxPages = Math.ceil(window / pageSize) + 1;
    const rows: DbRecord[] = [];
    let cursor: { occurredAt: string; sequence: string; id: string } | undefined;
    let pages = 0;
    let truncation: string | undefined;
    while (rows.length < window) {
      if (pages >= maxPages) {
        truncation = `run_events keyset paging stopped at its ${maxPages}-page ceiling with ${rows.length} of ${window} window rows`;
        break;
      }
      const limit = Math.min(pageSize, window - rows.length);
      const page = await this.selectRows("run_events", "*", (query) => {
        const scoped = projectScopedRows(query.eq("workspace_id", workspaceId), projectId);
        return (cursor
          ? scoped.lte("occurred_at", cursor.occurredAt).or(
              `occurred_at.lt.${cursor.occurredAt},and(occurred_at.eq.${cursor.occurredAt},sequence.lt.${cursor.sequence}),and(occurred_at.eq.${cursor.occurredAt},sequence.eq.${cursor.sequence},id.lt.${cursor.id})`
            )
          : scoped)
          .order("occurred_at", { ascending: false })
          .order("sequence", { ascending: false })
          .order("id", { ascending: false })
          .limit(limit);
      });
      assertEventKeysetProgress("run_events", page, cursor && {
        occurred_at: cursor.occurredAt, sequence: cursor.sequence, id: cursor.id
      }, ["occurred_at", "sequence", "id"], false);
      pages += 1;
      rows.push(...page);
      if (page.length < limit) break;
      const last = page[page.length - 1];
      const occurredAt = last?.occurred_at;
      const sequence = last?.sequence;
      const id = last?.id;
      if (
        typeof occurredAt !== "string" ||
        (typeof sequence !== "string" && typeof sequence !== "number") ||
        typeof id !== "string"
      ) {
        // Same contract as selectScratchpadNoteRowsKeyset (supabase/refresh.ts): a page that cannot
        // produce a cursor is a projection/schema bug, not a data condition. Breaking silently
        // under-hydrates and then reports the window "complete" — the strongest possible lie.
        throw new Error("run_events keyset page is missing its (occurred_at,sequence,id) cursor.");
      }
      cursor = { occurredAt, sequence: String(sequence), id };
    }
    this.recordHydrationPagedWindowStatus("run_events", rows.length, window, truncation);
    return rows;
  }

  /** Complete scoped aggregates are independent of the bounded payload projection. */
  async readRunEventScopeMetadata(input: ListRunEventsInput): Promise<Pick<RunTimeline, "counts" | "cursors">> {
    const readInput = { ...input, after: input.after ? { ...input.after } : undefined,
      runId: input.runId ? this.resolveAlias(input.runId) : undefined };
    const scope = await this.resolveScope(readInput.workspaceId, readInput.projectId);
    const columns = readInput.runId ? ["sequence", "occurred_at", "id"] : ["occurred_at", "sequence", "id"];
    const build = (query: any) => this.filterRunEventReadQuery(query, scope.workspaceId, scope.projectId, readInput);
    const [latestRows, entries] = await Promise.all([
      this.selectRows("run_events", "id,sequence,occurred_at", (query) => {
        let scoped = build(query);
        for (const column of columns) scoped = scoped.order(column, { ascending: false });
        return scoped.limit(1);
      }),
      Promise.all(runEventKinds.map(async (kind) => {
        this.recordStoreRead("run_events", "select");
        const { count, error } = await build(this.client.from("run_events")
          .select("id", { count: "exact", head: true })).eq("event_type", kind);
        if (error) throw new Error(`run_events count failed: ${error.message}`);
        if (!Number.isSafeInteger(count) || count < 0) throw new Error("run_events count did not return an exact nonnegative count.");
        return [kind, count] as const;
      }))
    ]);
    const latest = latestRows[0];
    return {
      counts: Object.fromEntries(entries) as RunTimeline["counts"],
      cursors: { latestSequence: latest ? Number(latest.sequence) : undefined,
        latestOccurredAt: latest ? String(latest.occurred_at) : undefined }
    };
  }

  /** One predicate builder for payload pages and scope aggregates (including both cursors). */
  private filterRunEventReadQuery(
    query: any, workspaceId: UUID, projectId: UUID | undefined, input: SupabaseRefreshInput,
    cursor = input.after && { occurred_at: input.after.occurredAt, sequence: input.after.sequence, id: input.after.id } as DbRecord | undefined,
    comparison: "gt" | "lt" = "gt"
  ): any {
    let scoped = projectScopedRows(query.eq("workspace_id", workspaceId), projectId);
    for (const [column, filter] of [
      ["run_id", input.runId], ["actor_id", input.actorId], ["session_id", input.sessionId],
      ["surface", input.surface], ["id", input.eventId]
    ] as const) if (filter) scoped = scoped.eq(column, filter);
    if (input.sinceSequence !== undefined) scoped = scoped.gt("sequence", input.sinceSequence);
    // Keep the public cursor's established number/nonnegative contract. Internally continued
    // DB rows have already passed the SQL-key guard and can contain any canonical signed bigint.
    if (input.after && (!Number.isSafeInteger(input.after.sequence) || input.after.sequence < 0 ||
        typeof input.after.id !== "string" || !Number.isFinite(Date.parse(input.after.occurredAt)))) {
      throw new Error("Invalid run-event cursor: expected an occurredAt timestamp, nonnegative sequence and id.");
    }
    if (cursor) {
      const columns = input.runId ? ["sequence", "occurred_at", "id"] : ["occurred_at", "sequence", "id"];
      // Quote caller-held values so punctuation cannot add PostgREST predicates.
      const value = (entry: unknown) => typeof entry === "number" ? String(entry) : JSON.stringify(String(entry));
      // The lexicographic OR implies this leading bound, exposing an index range scan.
      const leading = columns[0]!;
      scoped = comparison === "gt" ? scoped.gte(leading, cursor[leading]) : scoped.lte(leading, cursor[leading]);
      scoped = scoped.or(columns.map((column, index) => {
        const terms = columns.slice(0, index).map((previous) => `${previous}.eq.${value(cursor[previous])}`);
        terms.push(`${column}.${comparison}.${value(cursor[column])}`);
        return terms.length === 1 ? terms[0] : `and(${terms.join(",")})`;
      }).join(","));
    }
    return scoped;
  }

  /** Scoped keyset read: forward cursors start at the oldest unseen row, never at the head. */
  private async selectRunEventReadRows(
    workspaceId: UUID, projectId: UUID | undefined, input: SupabaseRefreshInput
  ): Promise<DbRecord[]> {
    const forward = input.after !== undefined || input.sinceSequence !== undefined;
    const columns = input.runId ? ["sequence", "occurred_at", "id"] : ["occurred_at", "sequence", "id"];
    const window = input.eventId ? 1 : Math.min(refreshEventWindow(),
      input.limit === undefined ? refreshEventWindow() : Math.max(1, Math.floor(input.limit)) + 1);
    const pageSize = Math.min(window, refreshEventPageSize());
    const rows: DbRecord[] = [];
    let cursor = input.after && {
      occurred_at: input.after.occurredAt, sequence: input.after.sequence, id: input.after.id
    } as DbRecord | undefined;
    while (rows.length < window) {
      const limit = Math.min(pageSize, window - rows.length);
      const page = await this.selectRows("run_events", "*", (query) => {
        let scoped = this.filterRunEventReadQuery(query, workspaceId, projectId, input, cursor, forward ? "gt" : "lt");
        for (const column of columns) scoped = scoped.order(column, { ascending: forward });
        return scoped.limit(limit);
      });
      assertEventKeysetProgress("run_events", page, cursor, columns, forward);
      rows.push(...page);
      if (page.length < limit) break;
      const last = page.at(-1);
      if (!last || typeof last.occurred_at !== "string" || typeof last.id !== "string" ||
          (typeof last.sequence !== "number" && typeof last.sequence !== "string")) {
        throw new Error("run_events keyset page is missing its (occurred_at,sequence,id) cursor.");
      }
      cursor = { occurred_at: last.occurred_at, sequence: last.sequence, id: last.id };
    }
    if (input.eventId) this.recordHydrationCompleteStatus("run_events", rows.length);
    else this.recordHydrationPagedWindowStatus("run_events", rows.length, window);
    return rows;
  }

  /**
   * Newest-first keyset read that must PROVE it saw every row (PRLAND-0923-F10 round 2, F3).
   *
   * The event-window reader stops on the first short page, which is only proof of exhaustion
   * while the page size is at or below the server's PostgREST "Max rows": a server that clips
   * responses below the page size also returns short pages, and the loop then records a partial
   * set as whole. For an ACL table that is a leak, so this reader never infers exhaustion from a
   * short page. The first request asks for an exact count (`Prefer: count=exact`, answered in
   * Content-Range on the same round trip). That count proves exhaustion only when all rows fit in
   * that first response. Across requests an insert behind the cursor can increase the remaining
   * set, so reaching the old count is not proof: continuation needs an empty tail page. The count
   * remains first-request information, never a snapshot claim. `exhausted` is false when the
   * window stopped a multi-page read with rows possibly remaining. Protected, not private: it is reached
   * only through the store context (supabase/context.ts), which a private member reads as unused.
   */
  protected async selectExhaustiveNewestRows(
    table: string,
    columns: string,
    build: (query: any) => any,
    options: { window: number }
  ): Promise<{ rows: DbRecord[]; exhausted: boolean; totalCount?: number }> {
    const window = Math.max(1, Math.floor(options.window));
    const pageSize = Math.min(window, refreshEventPageSize());
    const orderColumn = refreshEventOrderColumn(table);
    const rows: DbRecord[] = [];
    let cursor: { orderValue: string; id: string } | undefined;
    let totalCount: number | undefined;
    let exhausted = false;
    while (rows.length < window) {
      const limit = Math.min(pageSize, window - rows.length);
      const first = cursor === undefined;
      this.recordStoreRead(table, "select");
      const selected = first
        ? this.client.from(table).select(columns, { count: "exact" })
        : this.client.from(table).select(columns);
      const scoped = cursor
        ? build(selected).lte(orderColumn, cursor.orderValue).or(
            `${orderColumn}.lt.${cursor.orderValue},and(${orderColumn}.eq.${cursor.orderValue},id.lt.${cursor.id})`
          )
        : build(selected);
      const query = this.withActiveRefreshAbortSignal(
        scoped.order(orderColumn, { ascending: false }).order("id", { ascending: false }).limit(limit)
      );
      const { data, error, count } = (await query) as SupabaseResult<DbRecord[]> & { count?: number | null };
      if (error) throw new Error(`${table} select failed: ${error.message}`);
      if (first && typeof count === "number" && Number.isSafeInteger(count) && count >= 0) totalCount = count;
      const page = data ?? [];
      assertEventKeysetProgress(table, page, cursor && {
        [orderColumn]: cursor.orderValue, id: cursor.id
      }, [orderColumn, "id"], false);
      rows.push(...page);
      if (page.length === 0 || (first && totalCount !== undefined && page.length >= totalCount)) {
        exhausted = true;
        break;
      }
      const last = page[page.length - 1];
      const orderValue = last?.[orderColumn];
      const id = last?.id;
      if (typeof orderValue !== "string" || typeof id !== "string") {
        throw new Error(`${table} keyset page is missing its (${orderColumn},id) cursor.`);
      }
      cursor = { orderValue, id };
    }
    if (exhausted) {
      this.recordHydrationCompleteStatus(table, rows.length);
    } else {
      this.recordHydrationPagedWindowStatus(
        table,
        rows.length,
        window,
        `${table} read stopped at its ${window}-row ceiling${totalCount !== undefined ? ` of ${totalCount} rows` : ""}`
      );
    }
    return { rows, exhausted, ...(totalCount !== undefined ? { totalCount } : {}) };
  }

  // High-churn audit/event refresh read: deterministic newest-first order + a hard window so
  // the snapshot can never silently drop the most recent rows past the PostgREST page cap.
  // See refreshEventWindow / finding #1.
  //
  // Keyset-paged on (orderColumn, id) — `id` descending is not decoration: without it the cursor is
  // not total, and rows sharing a created_at across a page boundary would be skipped or repeated.
  // The window itself is unchanged at REFRESH_EVENT_WINDOW (2000) as of 2026-08-07: paging makes the
  // configured window actually honored instead of silently capped at the server page size, and the tuning
  // surface is the two env knobs (SERAI_REFRESH_EVENT_WINDOW, SERAI_REFRESH_EVENT_PAGE_SIZE) rather
  // than a new default. Callers passing a narrowed projection MUST include the order column and id;
  // the cursor is built from them, and their absence throws rather than truncating quietly.
  //
  // `options.window` overrides the event window for a caller that needs a different bound over the
  // same newest-first keyset read — `resource_scope_bindings` pages to REFRESH_MARKING_CEILING so an
  // ACL row is never windowed out at the generic row window.
  private async selectRecentEventRows(
    table: string,
    columns: string,
    build: (query: any) => any,
    options: { window?: number; pageSize?: number } = {}
  ): Promise<DbRecord[]> {
    const window = options.window ?? refreshEventWindow();
    const requestedPageSize = options.pageSize ?? refreshEventPageSize();
    if (!Number.isInteger(requestedPageSize) || requestedPageSize < 1) {
      throw new Error("Recent event page size must be a positive integer.");
    }
    const pageSize = Math.min(window, requestedPageSize, refreshEventPageSize());
    const maxPages = Math.ceil(window / pageSize) + 1;
    const orderColumn = refreshEventOrderColumn(table);
    const rows: DbRecord[] = [];
    let cursor: { orderValue: string; id: string } | undefined;
    let pages = 0;
    let truncation: string | undefined;
    while (rows.length < window) {
      if (pages >= maxPages) {
        truncation = `${table} keyset paging stopped at its ${maxPages}-page ceiling with ${rows.length} of ${window} window rows`;
        break;
      }
      const limit = Math.min(pageSize, window - rows.length);
      const page = await this.selectRows(table, columns, (query) =>
        (cursor
          ? build(query).lte(orderColumn, cursor.orderValue).or(
              `${orderColumn}.lt.${cursor.orderValue},and(${orderColumn}.eq.${cursor.orderValue},id.lt.${cursor.id})`
            )
          : build(query))
          .order(orderColumn, { ascending: false })
          .order("id", { ascending: false })
          .limit(limit)
      );
      assertEventKeysetProgress(table, page, cursor && {
        [orderColumn]: cursor.orderValue, id: cursor.id
      }, [orderColumn, "id"], false);
      pages += 1;
      rows.push(...page);
      if (page.length < limit) break;
      const last = page[page.length - 1];
      const orderValue = last?.[orderColumn];
      const id = last?.id;
      if (typeof orderValue !== "string" || typeof id !== "string") {
        throw new Error(`${table} keyset page is missing its (${orderColumn},id) cursor.`);
      }
      cursor = { orderValue, id };
    }
    this.recordHydrationPagedWindowStatus(table, rows.length, window, truncation);
    return rows;
  }

  private async selectRowsPaged(table: string, columns: string, build: (query: any) => any, pageSize = 1000): Promise<DbRecord[]> {
    const rows: DbRecord[] = [];
    const signal = this.refreshAbortSignalStorage.getStore() ?? this.activeRefreshAbortSignal;
    for (let from = 0; ; from += pageSize) {
      this.recordStoreRead(table, "select");
      const baseQuery = build(this.client.from(table).select(columns)).range(from, from + pageSize - 1);
      const query = signal && typeof baseQuery.abortSignal === "function" ? baseQuery.abortSignal(signal) : baseQuery;
      const { data, error } = (await query) as SupabaseResult<DbRecord[]>;
      if (error) throw new Error(`${table} select failed: ${error.message}`);
      rows.push(...(data ?? []));
      if (!data || data.length < pageSize) {
        this.recordHydrationCompleteStatus(table, rows.length);
        return rows;
      }
    }
  }

  private async selectMaybeSingleRow(
    table: string,
    build: (query: any) => any,
    errorPrefix: string,
    retry: { retries: number; baseMs: number } = { retries: HYDRATE_READ_RETRIES, baseMs: HYDRATE_RETRY_BASE_MS }
  ): Promise<DbRecord | null> {
    const activeSignal = this.refreshAbortSignalStorage.getStore() ?? this.activeRefreshAbortSignal;
    try {
      return await retryTransientRead(async () => {
        this.recordStoreRead(table, "select");
        const keyedTimeout = createKeyedTimeoutAbort(supabaseKeyedTimeoutMs());
        try {
          const query = this.withActiveRefreshAbortSignal(build(this.client.from(table)), keyedTimeout.signal);
          const { data, error } = await query as SupabaseResult<DbRecord>;
          if (error) throw error;
          return data ?? null;
        } finally {
          keyedTimeout.clear();
        }
      }, {
        ...retry,
        isAborted: () => activeSignal?.aborted === true
      });
    } catch (error) {
      const message = error instanceof Error
        ? error.message
        : error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
          ? String((error as { message: string }).message)
          : String(error);
      throw new Error(`${errorPrefix}: ${message}`);
    }
  }

  /**
   * `handOn`, when given, asks for the rows this call reads in the kernel facet's column shape and
   * receives them; it is left empty when the answer comes from the scope cache, because then
   * nothing was read on the caller's behalf. Only `prepareRefresh` passes it, for the refresh it
   * is about to run. The identity columns, filters and cardinality rule are the same either way.
   */
  private async resolveScope(workspaceRef: UUID, projectRef?: UUID, handOn?: ResolvedScopeRows): Promise<ScopeRefs> {
    const ttlMs = scopeCacheTtlMs();
    const cacheKey = scopeCacheKey(workspaceRef, projectRef);
    const now = Date.now();
    const cached = this.scopeCache.get(cacheKey);
    if (ttlMs > 0 && cached && cached.expiresAt > now) {
      return cached.value;
    }

    const workspaceLookup = normalizeWorkspaceReference(workspaceRef ? this.resolveAlias(workspaceRef) : workspaceRef);
    // An id names one row. A slug does not: `workspaces` is unique on (owner_id, slug) only, and
    // this read runs as the service role with no owner to filter by, so "oldest first" would hand
    // back another owner's workspace whenever two owners share a slug. Ask for two rows: the
    // client's maybeSingle() turns more than one into PGRST116, which is refused here. Nothing is
    // aliased or cached for an ambiguous reference.
    const bySlug = !isUuid(workspaceLookup);
    const ambiguousWorkspace = () => new Error(
      `Workspace reference ${workspaceRef} is ambiguous: more than one workspace uses that slug. Use the workspace id instead.`
    );
    let found: DbRecord | DbRecord[] | null;
    try {
      found = await this.selectMaybeSingleRow(
        "workspaces",
        (query) => query
          .select(handOn ? KERNEL_WORKSPACE_COLUMNS : "id, owner_id, slug")
          .eq(bySlug ? "slug" : "id", workspaceLookup ?? "northwind")
          .order("created_at", { ascending: true })
          .limit(bySlug ? 2 : 1)
          .maybeSingle(),
        "workspace resolve failed",
        SCOPE_RESOLVE_RETRY
      );
    } catch (error) {
      if (bySlug && error instanceof Error && /multiple \(or no\) rows returned/.test(error.message)) throw ambiguousWorkspace();
      throw error;
    }
    // A client that hands the rows back instead of enforcing the cardinality gets the same answer.
    if (Array.isArray(found) && found.length > 1) throw ambiguousWorkspace();
    const workspace = found as DbRecord | null;
    if (!workspace) throw new Error(`Workspace not found for SupabaseHubStore: ${workspaceRef}`);

    const scope: ScopeRefs = {
      workspaceId: String(workspace.id),
      ownerId: String(workspace.owner_id)
    };
    this.idAliases.set(workspaceRef, scope.workspaceId);
    if (handOn) handOn.workspace = workspace;

    if (!projectRef) {
      if (ttlMs > 0) {
        this.scopeCache.set(cacheKey, { value: scope, expiresAt: now + ttlMs });
      }
      return scope;
    }
    const projectReference = projectRef ? this.resolveAlias(projectRef) : projectRef;
    const projectLookups = projectLookupCandidates(projectReference);
    const projectCandidates = await Promise.all(projectLookups.map((projectLookup) =>
      this.selectMaybeSingleRow(
        "projects",
        (query) => query
          .select(handOn ? KERNEL_PROJECT_COLUMNS : "id, owner_id, slug")
          .eq("workspace_id", scope.workspaceId)
          .eq(isUuid(projectLookup) ? "id" : "slug", projectLookup)
          .order("created_at", { ascending: true })
          .limit(1)
          .maybeSingle(),
        "project resolve failed",
        SCOPE_RESOLVE_RETRY
      )
    ));
    const project = projectCandidates.find((candidate): candidate is DbRecord => candidate !== null) ?? null;
    if (!project) throw new Error(`Project not found for SupabaseHubStore: ${projectRef}`);
    scope.projectId = String(project.id);
    scope.ownerId = String(project.owner_id);
    this.idAliases.set(projectRef, scope.projectId);
    if (handOn) handOn.project = project;
    if (ttlMs > 0) {
      this.scopeCache.set(cacheKey, { value: scope, expiresAt: now + ttlMs });
    }
    return scope;
  }

  private async resolveActorRefs(record: { workspaceId: UUID; projectId?: UUID; actorId: UUID }): Promise<ActorRefs> {
    const scope = await this.resolveScope(record.workspaceId, record.projectId);
    if (isUuid(record.actorId)) return { ...scope, actorId: record.actorId };

    const actorReference = String(record.actorId);
    const cachedActorId = this.idAliases.get(actorReference);
    const seedActor = this.seed.actors.find((actor) => actor.id === actorReference);
    // The alias is keyed by the seed id alone, and one store can serve many workspaces. Once this
    // store has resolved the seed actor inside a workspace, the shortcut holds only for that
    // workspace; another one falls through to its own lookup (and the guarded upsert below).
    const seedActorWorkspaceKey = `seed-agent-workspace:${actorReference}`;
    const seedActorWorkspace = this.idAliases.get(seedActorWorkspaceKey);
    if (cachedActorId && isUuid(cachedActorId) && seedActor && (seedActorWorkspace === undefined || seedActorWorkspace === scope.workspaceId)) {
      return { ...scope, actorId: cachedActorId };
    }
    const scopedObservedAliasKey = `observed-agent:${scope.workspaceId}:${scope.projectId ?? "global"}:${actorReference}`;
    const scopedObservedActorId = this.idAliases.get(scopedObservedAliasKey);
    if (scopedObservedActorId && isUuid(scopedObservedActorId)) return { ...scope, actorId: scopedObservedActorId };
    const observed = seedActor ? undefined : deriveObservedActorEnrollment(actorReference);
    const querySurface = seedActor?.surface ?? (observed?.surfaceRecognized ? observed.surface : undefined);
    if (querySurface) {
      const data = await this.selectMaybeSingleRow(
        "agent_identities",
        (query) => {
          const base = query
            .select("id")
            .eq("workspace_id", scope.workspaceId)
            .eq("surface", querySurface)
            .order("created_at", { ascending: true })
            .limit(1);
          const scopedQuery = scope.projectId ? base.eq("project_id", scope.projectId) : base;
          return scopedQuery.maybeSingle();
        },
        "actor resolve failed"
      );
      if (data?.id) {
        const actorId = String(data.id);
        if (seedActor) {
          this.idAliases.set(actorReference, actorId);
          this.idAliases.set(seedActorWorkspaceKey, scope.workspaceId);
        }
        return { ...scope, actorId };
      }
    }
    if (seedActor) {
      // The seed id carries no scope, so every workspace opened over the same seed dataset derives
      // this one row id; the upsert conflicts on `id` and would hand another workspace's identity
      // (and the audit trail attached to it) to this one.
      const actorId = deterministicUuid(`agent:${seedActor.id}`);
      await assertRowScopeUnchanged(this.ctx, {
        table: "agent_identities",
        id: actorId,
        bound: { workspace_id: scope.workspaceId },
        refusal: () => rowScopeBindingRefusal("Agent identity", seedActor.id, "workspace")
      });
      await this.upsert("agent_identities", {
        id: actorId,
        workspace_id: scope.workspaceId,
        project_id: scope.projectId ?? null,
        owner_id: scope.ownerId,
        scope: scope.projectId ? "project" : "global",
        surface: seedActor.surface,
        label: seedActor.label,
        runtime_family: seedActor.runtimeFamily,
        connection_mode: seedActor.connectionMode,
        capabilities: seedActor.capabilities,
        display_name: seedActor.displayName,
        external_subject: seedActor.id,
        metadata: { seededBy: "SupabaseHubStore", semanticId: seedActor.id, ...seedActor.metadata }
      });
      this.idAliases.set(actorReference, actorId);
      this.idAliases.set(seedActorWorkspaceKey, scope.workspaceId);
      return { ...scope, actorId };
    }
    // Audit-first: an actor reference with no enrolled identity AND no seed used to throw,
    // which (because receipt persistence is enqueued) silently dropped the durable audit
    // record for any un-enrolled surface. Anchor it instead — synthesize a minimal,
    // clearly-flagged "observed" identity (valid enum surface, cli fallback) so the receipt
    // FK resolves and the trail captures who acted. The reference seeds a deterministic id,
    // so the same actor re-resolves to one identity rather than minting a row per event.
    const observedActor = observed ?? deriveObservedActorEnrollment(actorReference);
    const actorId = deterministicUuid(`agent:observed:${scope.workspaceId}:${scope.projectId ?? "global"}:${actorReference}`);
    await this.upsert("agent_identities", {
      id: actorId,
      workspace_id: scope.workspaceId,
      project_id: scope.projectId ?? null,
      owner_id: scope.ownerId,
      scope: scope.projectId ? "project" : "global",
      surface: observedActor.surface,
      label: observedActor.label,
      display_name: observedActor.displayName,
      external_subject: observedActor.externalSubject,
      metadata: observedActor.metadata
    });
    this.idAliases.set(scopedObservedAliasKey, actorId);
    return { ...scope, actorId };
  }

  private async resolveOptionalActorId(record: { workspaceId: UUID; projectId?: UUID; actorId?: UUID }): Promise<UUID | null> {
    if (!record.actorId) return null;
    const alias = this.resolveAlias(record.actorId);
    if (isUuid(alias)) return alias;
    return (await this.resolveActorRefs({ ...record, actorId: record.actorId })).actorId;
  }

  private async resolveSessionId(scope: ScopeRefs, actorId: UUID, sessionId?: UUID): Promise<UUID | undefined> {
    if (!sessionId) return undefined;
    const passthrough = isUuid(sessionId);
    // Host-native aliases (for example a reused "main" or terminal session label) are not
    // globally unique. Scope their durable identity to the full FK binding; otherwise the same
    // alias used by another actor/project collides with the first sessions row. Do not put this
    // scoped value in the process-global alias map — resolving the raw label without its binding
    // would reintroduce the cross-actor collision we are preventing here.
    const dbSessionId = passthrough
      ? sessionId
      : deterministicUuid(`session:${scope.workspaceId}:${scope.projectId ?? "global"}:${actorId}:${sessionId}`);
    const bindingKey = [dbSessionId, scope.workspaceId, scope.projectId ?? "global", actorId].join(":");
    // Create-if-absent materialization of the sessions FK parent for real and aliased ids. The
    // durable id lookup is mandatory on the first use of EACH binding tuple because project-scoped
    // hydration can hide a sibling row with the same globally-unique id. A post-upsert verification
    // catches a row won concurrently while ignoreDuplicates preserves same-scope state.intent.
    if (!this.materializedSessions.has(bindingKey)) {
      const durable = await assertDurableSessionBinding(this.ctx, {
        sessionId: dbSessionId,
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId
      });
      if (!durable) {
        const seedSession = this.seed.sessions.find((session) => session.id === sessionId);
        await this.upsert("sessions", {
          id: dbSessionId,
          workspace_id: scope.workspaceId,
          project_id: scope.projectId ?? null,
          owner_id: scope.ownerId,
          scope: scope.projectId ? "project" : "global",
          agent_id: actorId,
          title: seedSession?.title ?? sessionId,
          state: seedSession?.state ?? {},
          created_at: seedSession?.createdAt ?? new Date().toISOString(),
          updated_at: seedSession?.updatedAt ?? new Date().toISOString()
        }, "id", { ignoreDuplicates: true });
        const materialized = await assertDurableSessionBinding(this.ctx, {
          sessionId: dbSessionId,
          workspaceId: scope.workspaceId,
          projectId: scope.projectId,
          actorId
        });
        if (!materialized) {
          throw new Error(`Session ${sessionId} materialization could not verify durable workspace/actor/project ownership.`);
        }
      }
      this.materializedSessions.add(bindingKey);
    }
    return dbSessionId;
  }

  private async upsert(table: string, row: DbRecord, onConflict = "id", options: { ignoreDuplicates?: boolean } = {}) {
    this.recordStoreWrite(table, "upsert");
    const { error } = await this.client.from(table).upsert(row, { onConflict, ignoreDuplicates: options.ignoreDuplicates });
    if (error) throw new Error(`${table} upsert failed: ${error.message}`);
  }


  // Eager per-document embedding — the vault-sync warm path (PRD obsidian-vault-sync Phase 2).
  // Embeds every stale chunk of the requested documents up to input.maxTokens (one budget shared
  // across tables, hence sequential rather than Promise.all) and reports real counts; a per-table
  // failure becomes a warning so the sync receipt records the degradation without failing the sync.
  async ensureDocumentEmbeddings(input: EnsureDocumentEmbeddingsInput): Promise<EnsureDocumentEmbeddingsResult> {
    // Surface any queued persistence failure before spending embedding tokens on a sync whose
    // document rows never landed.
    await this.flush();
    return ensureDocumentEmbeddingsAfterPersistence(this.ctx, input);
  }

  /**
   * Read-only maintenance health for an explicit status request; context reads never call it.
   * `signal` cancels both of its reads (the workspace tuning override and the durable stamp): a
   * caller that stopped waiting must not leave fetches holding the process open. A cancelled
   * check rejects with the abort reason; it never falls back to default tuning or memoizes an
   * unreadable stamp.
   */
  async retrievalMaintenanceDue(input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    surface?: AgentSurface;
  }, options: { signal?: AbortSignal } = {}): Promise<RetrievalMaintenanceCheck> {
    const { signal } = options;
    const check = async (): Promise<RetrievalMaintenanceCheck> => noteRetrievalMaintenanceDue(this.ctx, {
      ...input,
      surface: input.surface ?? "cli",
      task: "retrieval-maintenance-health",
      tuning: await resolveWorkspaceTuning(this, input.workspaceId, { signal })
    }, { signal });
    // Every PostgREST builder issued inside picks the signal up via withActiveRefreshAbortSignal.
    return signal ? this.runWithActiveRefreshAbortSignal(signal, check) : check();
  }

  /**
   * Run the retrieval-index maintenance job for one scope (gptpro-0916 W-36-17). This is the work
   * the context read used to do inline; its host is the sync-daemon cycle, which calls it right
   * after refreshing this binding so the enumeration runs against a hydrated dataset.
   *
   * `actorId` is required by the enumeration, not decoration: `buildSearchableRecords` is
   * audience-gated, so an actor-less call would enumerate zero records and silently repair nothing.
   */
  async runRetrievalMaintenance(input: {
    workspaceId: UUID;
    projectId?: UUID;
    actorId: UUID;
    surface?: AgentSurface;
    force?: boolean;
    tuning?: HubTuning;
    /** In-process only: reuse redaction/cap/token work across identities of one host pass. */
    textMemo?: RetrievalEmbeddingTextMemo;
    redactionMemo?: import("./retrieval/records.js").SearchableRecordRedactionMemo;
  }): Promise<RetrievalMaintenanceRunResult> {
    return runRetrievalEmbeddingMaintenance(
      this.ctx,
      {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: input.surface ?? "cli",
        task: "retrieval-index-maintenance",
        tuning: input.tuning
      },
      {
        force: input.force === true,
        resolveTuning: () => resolveWorkspaceTuning(this, input.workspaceId),
        ...(input.textMemo ? { textMemo: input.textMemo } : {}),
        ...(input.redactionMemo ? { redactionMemo: input.redactionMemo } : {})
      }
    );
  }

  private async persistApproval(approval: ApprovalPlan["approval"]) {
    return persistApprovalImpl(this.ctx, approval);
  }

  private async persistDocumentIndexJob(job: DocumentIndexJob) {
    return persistDocumentIndexJobImpl(this.ctx, job);
  }

  private async persistMemoryProviderConnection(connection: MemoryProviderConnection) {
    return persistMemoryProviderConnectionImpl(this.ctx, connection);
  }

  private async persistMemoryOffloadCandidate(candidate: MemoryOffloadCandidate) {
    return persistMemoryOffloadCandidateImpl(this.ctx, candidate);
  }

  private async persistSoulProfile(profile: SoulProfile) {
    return persistSoulProfileImpl(this.ctx, profile);
  }

  private async persistSoulEvent(event: SoulEvolutionEvent) {
    return persistSoulEventImpl(this.ctx, event);
  }

  private async persistSeatProfile(profile: SeatProfile) {
    return persistSeatProfileImpl(this.ctx, profile);
  }

  private async persistSeatProfileEvent(event: SeatProfileEvolutionEvent) {
    return persistSeatProfileEventImpl(this.ctx, event);
  }

  private async persistAgentRegistration(registration: AgentRegistration) {
    return persistAgentRegistrationImpl(this.ctx, registration);
  }


  private async persistResourceVersion(version: ResourceVersionRecord, options?: AppendResourceVersionOptions) {
    return persistResourceVersionImpl(this.ctx, version, options);
  }

  private async persistCheckpoint(checkpoint: FeatureCheckpoint) {
    return persistCheckpointImpl(this.ctx, checkpoint);
  }

  private async persistMcpConnection(connection: McpConnection) {
    return persistMcpConnectionImpl(this.ctx, connection);
  }

  private async persistIntegrationConnection(connection: IntegrationConnection) {
    return persistIntegrationConnectionImpl(this.ctx, connection);
  }

  private async persistExtensionInstall(install: WorkspaceExtensionInstall) {
    return persistExtensionInstallImpl(this.ctx, install);
  }

  private async persistProjectToolBinding(binding: ProjectToolBinding) {
    return persistProjectToolBindingImpl(this.ctx, binding);
  }

  private async persistSessionExtensionActivation(activation: SessionExtensionActivation) {
    return persistSessionExtensionActivationImpl(this.ctx, activation);
  }

  private async persistTool(tool: ToolCatalogEntry) {
    return persistToolImpl(this.ctx, tool);
  }

  private async persistRecipe(recipe: CapabilityRecipe, options: { currentVersionId?: UUID | null } = {}) {
    return persistRecipeImpl(this.ctx, recipe, options);
  }

  private async persistRecipeVersion(version: CapabilityRecipeVersion) {
    return persistRecipeVersionImpl(this.ctx, version);
  }

  private async persistAgentTemplate(template: AgentTemplate, options: { currentVersionId?: UUID | null } = {}) {
    return persistAgentTemplateImpl(this.ctx, template, options);
  }

  private async persistAgentTemplateVersion(version: AgentTemplateVersion) {
    return persistAgentTemplateVersionImpl(this.ctx, version);
  }


  private mapWorkflowScheduleRow = (row: DbRecord): WorkflowSchedule => mapWorkflowScheduleRowImpl(row);

  private mapInboundEventRow = (row: DbRecord): InboundEventRecord => mapInboundEventRowImpl(row);

  private mapWorkflowTaskRow = (row: DbRecord): WorkflowTask => mapWorkflowTaskRowImpl(row);

  private mapDelegationRecordRow = (row: DbRecord): DelegationRecord => mapDelegationRecordRowImpl(row);

  readColdTierManifestReceipts(input: ColdTierManifestLedgerInput): Promise<ColdTierManifestLedgerPage> {
    return readColdTierManifestReceiptsImpl(this.ctx, input);
  }

  async readColdEvidencePartition(input: {
    workspaceId: UUID;
    projectId?: UUID;
    registryId: string;
    partitionKey: string;
  }): Promise<{ rows: ColdEvidenceRow[]; sourceReceiptIds: UUID[] }> {
    if (input.registryId !== "table:tool_call_receipts") {
      throw new Error(`Cold-tier source reader does not support ${input.registryId}.`);
    }
    const match = /^(\d{4})-(\d{2})$/.exec(input.partitionKey);
    if (!match) throw new Error("Cold-tier partitionKey must use YYYY-MM.");
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (month < 1 || month > 12) throw new Error("Cold-tier partitionKey month must be between 01 and 12.");
    const start = new Date(Date.UTC(year, month - 1, 1)).toISOString();
    const end = new Date(Date.UTC(year, month, 1)).toISOString();
    const workspaceId = this.ctx.resolveAlias(input.workspaceId);
    const projectId = input.projectId ? this.ctx.resolveAlias(input.projectId) : undefined;
    const rows: DbRecord[] = [];
    for (let offset = 0; ; offset += 1_000) {
      this.recordStoreRead("tool_call_receipts", "select");
      let query = this.client
        .from("tool_call_receipts")
        .select(
          "id,started_at,completed_at,tool_name,risk,status,input_hash,output_hash,previous_receipt_hash,receipt_hash,sequence"
        )
        .eq("workspace_id", workspaceId)
        .gte("started_at", start)
        .lt("started_at", end);
      query = projectId ? query.eq("project_id", projectId) : query.is("project_id", null);
      const result = await query
        .order("started_at", { ascending: true })
        .order("id", { ascending: true })
        .range(offset, offset + 999);
      if (result.error) {
        throw new Error(`Cold-tier receipt partition read failed: ${result.error.message}`);
      }
      const page = (result.data ?? []) as DbRecord[];
      rows.push(...page);
      if (page.length < 1_000) break;
    }
    return {
      rows: rows.map((row): ColdEvidenceRow => ({
        id: String(row.id),
        occurredAt: String(row.started_at),
        completedAt: row.completed_at ? String(row.completed_at) : undefined,
        toolName: String(row.tool_name),
        riskLevel: String(row.risk),
        status: String(row.status),
        inputHash: String(row.input_hash),
        outputHash: row.output_hash ? String(row.output_hash) : undefined,
        previousReceiptHash: row.previous_receipt_hash ? String(row.previous_receipt_hash) : undefined,
        receiptHash: String(row.receipt_hash),
        sequence: row.sequence === null || row.sequence === undefined ? undefined : Number(row.sequence)
      })),
      sourceReceiptIds: rows.map((row) => String(row.id))
    };
  }

  // perf-storage-v1 janitor lane: one deliberately narrow SQL capability seam. This stays
  // outside the hydration fan-out regions and is structurally consumed by janitor.ts only.
  async runJanitorRpc(input: RunJanitorDatabaseStepInput): Promise<number | Record<string, number | string | boolean>> {
    const callSummaryRpc = async (
      name: string,
      args: Record<string, unknown>,
      writesMetrics = false
    ): Promise<Record<string, number | string | boolean>> => {
      this.recordStoreRead(name, "rpc");
      if (writesMetrics) this.recordStoreWrite("metric_snapshots", "insert");
      const { data, error } = await this.client.rpc(name, args);
      if (error) throw new Error(`${name} rpc failed: ${error.message}`);
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error(`${name} rpc returned an unexpected result.`);
      }
      return Object.fromEntries(
        Object.entries(data as Record<string, unknown>).map(([key, value]) => [
          key,
          typeof value === "number" || typeof value === "string" || typeof value === "boolean"
            ? value
            : String(value ?? "")
        ])
      );
    };
    const beforeDays = (days: number): string =>
      new Date(Date.parse(input.now) - days * 24 * 60 * 60 * 1_000).toISOString();

    if (input.dryRun) {
      const observedThrough = input.observedThrough ?? input.now;
      if (input.step === "policy") {
        return callSummaryRpc("plan_frozen_policy_retention", {
          p_before: input.cutoff ?? input.now,
          p_observed_through: observedThrough
        });
      }
      if (input.step === "bench") {
        const before = beforeDays(input.benchRetentionDays);
        const args = {
          p_before: input.cutoff ?? before,
          p_observed_through: observedThrough
        };
        return callSummaryRpc("plan_bench_telemetry_compaction", args);
      }
      if (input.step === "events") {
        const before = beforeDays(input.eventRetentionDays);
        return callSummaryRpc("plan_frozen_hub_event_retention", {
          p_before: input.cutoff ?? before,
          p_observed_through: observedThrough
        });
      }
      const before = input.cutoff ??
        new Date(Date.parse(input.now) - input.enrollmentGraceMinutes * 60 * 1_000).toISOString();
      return callSummaryRpc("plan_frozen_agent_enrollment_retention", {
        p_before: before,
        p_observed_through: observedThrough
      });
    }

    if (!input.cutoff || !input.observedThrough || !input.selectorHash || !input.coverageHash) {
      throw new Error(
        "Janitor apply requires a frozen cutoff, observation boundary, selector hash, and candidate coverage hash."
      );
    }
    const frozenArgs = {
      p_before: input.cutoff,
      p_observed_through: input.observedThrough,
      p_coverage_hash: input.coverageHash
    };
    const rpc = input.step === "policy"
      ? { name: "apply_frozen_policy_retention", args: frozenArgs }
      : input.step === "bench"
        ? { name: "apply_frozen_bench_telemetry_compaction", args: frozenArgs }
      : input.step === "events"
        ? { name: "apply_frozen_hub_event_retention", args: frozenArgs }
        : input.step === "enrollments"
          ? { name: "apply_frozen_agent_enrollment_retention", args: frozenArgs }
          : undefined;
    if (!rpc) throw new Error("Janitor apply does not support the requested database step.");
    this.recordStoreRead(rpc.name, "rpc");
    this.recordStoreWrite(rpc.name, "rpc");
    const { data, error } = await this.client.rpc(rpc.name, rpc.args);
    if (error) throw new Error(`${rpc.name} rpc failed: ${error.message}`);
    if (typeof data === "number") return data;
    if (data && typeof data === "object" && !Array.isArray(data)) {
      return Object.fromEntries(
        Object.entries(data as Record<string, unknown>).map(([key, value]) => [key, Number(value ?? 0)])
      );
    }
    throw new Error(`${rpc.name} rpc returned an unexpected result.`);
  }
}
