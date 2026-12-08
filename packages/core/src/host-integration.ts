import {
  buildContextFrameFromBundle,
  persistContextArtifacts,
  persistRenderedContextArtifacts,
  resolveSkillHintAnnCandidates,
  resolveSkillHintLoadPath,
  sessionSuppressedSkillSlugs,
  SKILL_HINT_DEFAULT_LOAD_ROOT,
  skillHintAnnSkipped,
  skippedSkillHintAnnExecution,
  type SkillHintAnnCache,
  type SkillHintAnnCacheEntry,
  type SkillHintAnnExecution,
  type SkillHintAnnStatus,
  type SessionHintScope
} from "./context.js";
import {
  recordContextCitationUse,
  type ContextCitationUseStore
} from "./context/exposure.js";
import { createCoachSuppression } from "./coach-suppression.js";
import { renderHarnessConfigWriteNotice } from "./path-guards.js";
import { createReceipt, sha256 } from "./receipt.js";
import { deterministicUuid } from "./ids.js";
import { isTerminalLiveStatus } from "./war-room.js";
import {
  awaitingRepairConfirmationKeys,
  CLOSEOUT_ENFORCEMENT_BLOCKED,
  CLOSEOUT_ENFORCEMENT_METADATA_KEY,
  renderSessionSkillCloseoutLines,
  renderSkillInboxStopLine,
  renderSkillRepairConfirmationLines,
  resolveSessionCloseoutEligibility,
  resolveSessionCloseoutEvidence,
  resolveSkillCloseoutEnforcementMode,
  resolveSkillRepairConfirmationAsks,
  sessionCloseoutSatisfied,
  sessionSkillFirstSeenAt,
  SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY,
  stampSatisfiedCloseoutMarker,
  type SessionCloseoutSignals,
  type SessionSkillCloseoutFact
} from "./skill-closeout-enforcement.js";
import { collectSessionLoadedSkillSlugs, createSkillLoadAttributionEvent, createSkillOfferAttributionEvent } from "./skill-attribution.js";
import {
  incrementSkillUsage,
  materializeSkillForgeRecommendationCluster,
  planSkillHintOfferOutcomes,
  planSkillRepairAskUsage,
  createSkillForgeEvaluationActionEvent,
  recordSkillForgeEvaluationAction
} from "./skill-forge.js";
import { aggregateSkillForgeObservations, emitCrossActorClusterRecommendationsOnStore } from "./skill-forge-aggregation.js";
import { inScope, skillScopePrecedence } from "./skill-forge/internal.js";
import { isSkillHintPublishableToActor, isSkillLoadableByActor, slugifySkillName } from "./skills.js";
import { storeHasLaggingSessionCloseoutView, type SessionCloseoutOverlay } from "./session-closeout-overlay.js";
import { knobNumber } from "./tuning/accessors.js";
import type { HubStore } from "./store/contract.js";
import type { HubTuning } from "./tuning/types.js";
import type {
  AgentSurface,
  ContextBundle,
  ContextFrameInclude,
  ContextFrameV1,
  ExecutorBackendStatusMap,
  HubDataset,
  HookEvaluation,
  HookEventRecord,
  SkillCandidate,
  SkillAttributionEvent,
  SkillForgeCluster,
  SkillForgeEvaluation,
  ForgeActionEvent,
  SkillForgeObservation,
  SkillImprovementRecommendation,
  SkillLoadSource,
  SkillOutcomeEvent,
  SkillUsageRecord,
  ToolCallReceipt,
  UUID
} from "./types.js";

export interface HostContextFrameReceiptInput {
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  workspaceId?: UUID;
  projectId?: UUID;
  actorId?: UUID;
  toolName: string;
  requestInput: unknown;
}

export interface HostContextFrameInput {
  bundle: ContextBundle;
  artifactStore?: Parameters<typeof persistRenderedContextArtifacts>[0];
  include?: ContextFrameInclude[];
  knownContractHash?: string;
  executorBackends?: ExecutorBackendStatusMap;
  skillHintPlanTelemetry?: ContextFrameV1["diagnostics"]["skillHintPlan"];
  tuning?: HubTuning;
  // P2.A6: opt-in global frame token cap (see buildContextFrameFromBundle).
  maxFrameTokens?: number;
  receipt?: HostContextFrameReceiptInput;
}

export interface HostContextFrameResult {
  frame: ContextFrameV1;
  receipt?: ToolCallReceipt;
}

export function compileContextFrameForHost(input: HostContextFrameInput): HostContextFrameResult {
  const frame = buildContextFrameFromBundle(input.bundle, {
    include: input.include,
    knownContractHash: input.knownContractHash,
    executorBackends: input.executorBackends,
    tuning: input.tuning,
    skillHintPlanTelemetry: input.skillHintPlanTelemetry,
    maxFrameTokens: input.maxFrameTokens
  });
  if (input.artifactStore) {
    persistContextArtifacts(input.artifactStore, input.bundle);
    persistRenderedContextArtifacts(input.artifactStore, input.bundle, frame);
  }
  const receipt = input.receipt
    ? input.receipt.appendReceipt(createReceipt({
      workspaceId: input.receipt.workspaceId ?? input.bundle.workspace.id,
      projectId: input.receipt.projectId ?? input.bundle.project?.id,
      actorId: input.receipt.actorId ?? input.bundle.actor?.id ?? "agent_unknown",
      toolName: input.receipt.toolName,
      riskLevel: "read",
      status: "executed",
      outputHash: sha256(frame),
      input: input.receipt.requestInput
    }))
    : undefined;

  return { frame, receipt };
}

// ---------------------------------------------------------------------------------------------
// skills.continuous-learning.v1 D4 — host-side skill-hint augmentation (live ANN + throttle).
//
// buildContextFrameFromBundle / evaluateHookEventFromBundle are SYNCHRONOUS: they cannot await a
// query-time embedding. This is the async host boundary a caller runs FIRST (it holds the store),
// then hands the result into the sync frame/hook builder via `skillHintAnnCandidates` +
// `suppressSkillHintSlugs` + `loadedSkillNames`. It is latency-safe by construction: the ANN arm is
// dormant unless a remote provider is configured and bounded + graceful on any failure/timeout, and
// the session-suppression walk is deterministic + lookback-bounded.
// ---------------------------------------------------------------------------------------------

export interface HostSkillHintAugmentationInput {
  store: Pick<HubStore, "searchSkillsByEmbedding" | "snapshot">;
  workspaceId: UUID;
  projectId?: UUID;
  /** Acting actor used to re-apply audience visibility to ANN candidates before hint merging. */
  actorId: UUID;
  task?: string;
  env?: Record<string, string | undefined>;
  tuning?: HubTuning;
  timeoutMs?: number;
  /** W0.3 split budget; omit to take `skillForge.annEmbedTimeoutMs` / `annSearchTimeoutMs`. */
  embedTimeoutMs?: number;
  searchTimeoutMs?: number;
  /** False when a provisional structured frame already exceeds the caller's output budget. */
  budgetAllowsHints?: boolean;
  /**
   * The caller DECLARES this event lexical-only — it has no query text to embed and never will
   * (claude-code's SessionStart payload carries no task). The arm is not attempted and reports
   * `skipped-lexical-only` instead of masquerading as a failed `skipped-no-task` semantic attempt
   * on every single boot.
   */
  lexicalOnly?: boolean;
  /**
   * W0.3 G0 off-switch, for callers that ride a HOOK. `false` reports `skipped-disabled` before any
   * budget is spent or any prompt text leaves the process. Omit (undefined) on the frame/pull paths
   * that were already live before the hook wiring — this gate exists to keep the NEW per-prompt
   * reach behind an explicit operator act, not to dark-switch the surfaces that already ran.
   * Resolve it through `skillHintAnnArmEnabled(tuning)` so every hook caller reads one knob.
   */
  annArmEnabled?: boolean;
  /**
   * W0.3 F10: the event is arm-eligible by NAME, but this caller already knows its evaluation
   * branch will discard the shortlist (compact-restore SessionStart / no harness profile). Reports
   * `skipped-unused-boot` instead of paying a full embed + ANN search for a thrown-away result.
   */
  armUnusedBoot?: boolean;
  /** Per-session query-embedding cache (keyed by normalized task text). */
  annCache?: SkillHintAnnCache;
  /**
   * Prior hook events + the session scope enable the session-adaptive throttle (a skill offered
   * earlier this session and not loaded is not re-offered). Omit for the FIRST frame (SessionStart)
   * or an arbitrary pull — the ANN arm still applies, the throttle simply yields an empty set.
   */
  sessionEvents?: readonly HookEventRecord[];
  sessionScope?: SessionHintScope;
  sessionLookback?: number;
  /** Test/host seam forwarded to resolveSkillHintAnnCandidates (bypasses the remote env gate). */
  embedQuery?: (text: string) => Promise<SkillHintAnnCacheEntry | undefined>;
}

export interface HostSkillHintAugmentation {
  skillHintAnnCandidates: SkillCandidate[];
  suppressSkillHintSlugs: string[];
  annStatus: SkillHintAnnStatus;
  annDegraded: boolean;
  annReason?: string;
  annExecution: SkillHintAnnExecution;
}

export async function resolveHostSkillHintAugmentation(input: HostSkillHintAugmentationInput): Promise<HostSkillHintAugmentation> {
  const suppressSkillHintSlugs = input.sessionEvents && input.sessionScope
    ? [...sessionSuppressedSkillSlugs(input.sessionEvents, input.sessionScope, { lookback: input.sessionLookback })]
    : [];
  // ANN repositories are scoped by workspace/project, not audience. Identity is threaded as a
  // REQUIRED field so no caller can forget it, and it is read from `input.actorId` ONLY —
  // `sessionScope` is the session-throttle key and is allowed to carry a synthetic attribution
  // placeholder, so reading identity from it would silently re-open this gate. A blank/whitespace
  // actor is "unbound" and fails closed twice over: the preflight below never spends a budget, and
  // the audience filter below that never returns a raw shortlist.
  const actorId = (input.actorId ?? "").trim();
  const skipped = (status: SkillHintAnnStatus): HostSkillHintAugmentation => ({
    skillHintAnnCandidates: [],
    suppressSkillHintSlugs,
    annStatus: status,
    annDegraded: false,
    annExecution: skippedSkillHintAnnExecution(status, {
      timeoutMs: input.timeoutMs,
      embedTimeoutMs: input.embedTimeoutMs,
      searchTimeoutMs: input.searchTimeoutMs,
      tuning: input.tuning
    })
  });
  // W0.3 G0: the workspace off-switch outranks every other preflight — a disabled arm reports the
  // budget it WOULD have spent and nothing else happens, on any event, with or without a task.
  if (input.annArmEnabled === false) return skipped("skipped-disabled");
  // A frame that cannot fit its structural floor cannot deliver ANN hints. Do this before any
  // task/provider preflight so the response explains why no remote budget was spent.
  if (input.budgetAllowsHints === false) return skipped("skipped-budget");
  // W0.3 F10: eligible by event name, but this boot's branch throws the shortlist away.
  if (input.armUnusedBoot) return skipped("skipped-unused-boot");
  // W0.3 fix 2: an explicitly lexical-only event never attempts the arm, and says so.
  if (input.lexicalOnly) return skipped("skipped-lexical-only");
  // W0.3 fix 4 (W0.7's other half): the audience filter below is the arm's ONLY actor scoping and
  // it used to be skipped wholesale when the caller supplied no actor — an unscoped shortlist that
  // could surface a seat-private skill to anyone. Fail CLOSED instead: no actor, no arm. Ordered
  // after the free `no task` preflight so a task-less event keeps its more specific skip label.
  if (input.task?.trim() && !actorId) return skipped("skipped-no-actor");
  const ann = await resolveSkillHintAnnCandidates({
    store: input.store,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    ...(actorId ? { actorId } : {}),
    task: input.task,
    env: input.env,
    tuning: input.tuning,
    timeoutMs: input.timeoutMs,
    embedTimeoutMs: input.embedTimeoutMs,
    searchTimeoutMs: input.searchTimeoutMs,
    cache: input.annCache,
    ...(input.embedQuery ? { embedQuery: input.embedQuery } : {})
  });
  // Second layer of the same invariant: every candidate must pass the same actor-derived audience
  // check as the lexical/context path, and an unbound actor gets nothing.
  const skillHintAnnCandidates = actorId
    ? (() => {
      const dataset = input.store.snapshot();
      return ann.annCandidates.filter((skill) => isSkillHintPublishableToActor({
        dataset,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId,
        skill
      }));
    })()
    : [];
  return {
    skillHintAnnCandidates,
    suppressSkillHintSlugs,
    annStatus: ann.status,
    annDegraded: ann.degraded,
    annReason: ann.reason,
    annExecution: ann.execution
  };
}

export function structuredFrameBudgetAllowsSkillHints(
  bundle: ContextBundle,
  options: Parameters<typeof buildContextFrameFromBundle>[1]
): boolean {
  if (options?.maxFrameTokens === undefined) return true;
  return buildContextFrameFromBundle(bundle, options).diagnostics.budget?.overBudget !== true;
}

export interface HostSkillHintPlanTelemetry {
  mode: "lexical" | "hybrid";
  provider: string;
  /**
   * W0.3 fix 5: did the semantic arm actually FIRE this attempt (spend an embed/search budget), or
   * was it skipped in preflight? `annExecution.status` carries the why; this is the boolean the
   * paired capture counts. False + a `skipped-*` status is a healthy dormant arm, not a failure.
   */
  annAttempted: boolean;
  degraded: boolean;
  degradedReason?: string;
  candidateCounts: {
    ann: number;
    suppressed: number;
    selected?: number;
    delivered?: number;
    dropped?: number;
  };
  selectedSkillIds?: UUID[];
  deliveredSkillIds?: UUID[];
  droppedReason?: "budget";
  annExecution?: SkillHintAnnExecution;
  selectionBasis: Array<"lexical" | "semantic-ann" | "session-throttle">;
}

export interface HostSkillHintPlan extends HostSkillHintAugmentation {
  telemetry: HostSkillHintPlanTelemetry;
}

export async function resolveSkillHintPlan(input: HostSkillHintAugmentationInput): Promise<HostSkillHintPlan> {
  const augmentation = await resolveHostSkillHintAugmentation(input);
  const provider = input.env?.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER?.trim() ||
    process.env.SERAI_SKILL_FORGE_EMBEDDING_PROVIDER?.trim() ||
    "none";
  const selectionBasis: HostSkillHintPlanTelemetry["selectionBasis"] = ["lexical"];
  if (augmentation.skillHintAnnCandidates.length > 0 || augmentation.annStatus === "ok") selectionBasis.push("semantic-ann");
  if (augmentation.suppressSkillHintSlugs.length > 0) selectionBasis.push("session-throttle");
  return {
    ...augmentation,
    telemetry: {
      mode: augmentation.skillHintAnnCandidates.length > 0 ? "hybrid" : "lexical",
      provider,
      annAttempted: !skillHintAnnSkipped(augmentation.annStatus),
      degraded: augmentation.annDegraded,
      degradedReason: augmentation.annReason ?? (augmentation.annDegraded ? augmentation.annStatus : undefined),
      annExecution: augmentation.annExecution,
      candidateCounts: {
        ann: augmentation.skillHintAnnCandidates.length,
        suppressed: augmentation.suppressSkillHintSlugs.length
      },
      selectionBasis
    }
  };
}

export function stampSkillHintPlanTelemetryOnHookEvaluation(
  evaluation: HookEvaluation,
  // Accepts either a freshly resolved plan or the frame's own (already selection-enriched) copy;
  // the frame shape is the superset, with the durability-tolerant optional fields.
  telemetry: NonNullable<ContextFrameV1["diagnostics"]["skillHintPlan"]>
): HookEvaluation {
  const metadataSkillHints = evaluation.event.metadata?.skillHints;
  const deliverySelectedSkillIds = (() => {
    const delivery = evaluation.event.metadata?.skillHintDelivery;
    if (!delivery || typeof delivery !== "object" || Array.isArray(delivery)) return undefined;
    const ids = (delivery as { selectedSkillIds?: unknown }).selectedSkillIds;
    return Array.isArray(ids) && ids.every((id) => typeof id === "string") ? ids as UUID[] : undefined;
  })();
  const selected = deliverySelectedSkillIds
    ? deliverySelectedSkillIds.length
    : Array.isArray(metadataSkillHints)
    ? metadataSkillHints.length
    : Array.isArray(evaluation.skillHints)
      ? evaluation.skillHints.length
      : undefined;
  const skillHintPlan: NonNullable<ContextFrameV1["diagnostics"]["skillHintPlan"]> = {
    ...telemetry,
    candidateCounts: {
      ...telemetry.candidateCounts,
      ...(telemetry.candidateCounts.selected === undefined && selected !== undefined ? { selected } : {})
    },
    ...(telemetry.selectedSkillIds === undefined && deliverySelectedSkillIds
      ? { selectedSkillIds: deliverySelectedSkillIds }
      : {})
  };
  evaluation.event.metadata = {
    ...(evaluation.event.metadata ?? {}),
    skillHintPlan
  };
  if (evaluation.receipt) {
    evaluation.receipt.metadata = {
      ...(evaluation.receipt.metadata ?? {}),
      skillHintPlan
    };
  }
  return evaluation;
}

export function normalizedHostSkillName(value: string): string {
  return value.trim().toLowerCase();
}

export function persistSkillForgeEvaluationOnHostStore(
  store: Pick<HubStore, "appendForgeActionEvent" | "appendReceipt" | "appendSkillForgeCluster" | "appendSkillUsage" | "snapshot">,
  result: SkillForgeEvaluation
): SkillForgeEvaluation {
  result.receipt = store.appendReceipt(result.receipt);
  recordSkillForgeEvaluationAction(store, result);
  const recommendationCluster = materializeSkillForgeRecommendationCluster(result);
  if (recommendationCluster) store.appendSkillForgeCluster(recommendationCluster);

  const targetSkillId = result.decision.targetSkillId;
  const loadedSkillNamesValue = result.decision.evidence.loadedSkillNames;
  const loadedSkillNames = new Set(
    (Array.isArray(loadedSkillNamesValue) ? loadedSkillNamesValue : []).map((name) => normalizedHostSkillName(String(name)))
  );
  for (const record of store.snapshot().skillUsage) {
    if (record.skillId === targetSkillId || loadedSkillNames.has(normalizedHostSkillName(record.name))) {
      store.appendSkillUsage(record);
    }
  }
  return result;
}

export interface HostHookCloseoutAtomicInput {
  checkpointIdempotency: string;
  receipt: ToolCallReceipt;
  skillUsage: SkillUsageRecord[];
  skillOutcomeEvents: SkillOutcomeEvent[];
  skillAttributionEvents: SkillAttributionEvent[];
  skillForgeClusters: SkillForgeCluster[];
  forgeActionEvents: ForgeActionEvent[];
  hookEvent: HookEventRecord;
}

export interface HostHookPersistenceStore extends Pick<
  HubStore,
  | "appendCoachSuppression"
  | "appendContextSource"
  | "appendContextExposures"
  | "appendDocument"
  | "appendDocumentChunk"
  | "appendDocumentIndexJob"
  | "appendDocumentRevision"
  | "appendHookEvent"
  | "appendForgeActionEvent"
  | "appendPolicyDecisionEvent"
  | "appendReceipt"
  | "appendRetrievalReceipt"
  | "appendRetrievalUsage"
  | "appendRunEvent"
  | "appendSkillForgeCluster"
  | "appendSkillForgeObservation"
  | "appendSkillOutcomeEvent"
  | "appendSkillAttributionEvent"
  | "appendSkillUsage"
  | "emitWarRoomEvent"
  | "recordRunEvent"
  | "patchContextExposures"
  | "snapshot"
> {
  appendHookCloseoutAtomic?(
    input: HostHookCloseoutAtomicInput,
    appendUnit: () => void
  ): void;
}

export interface HostSkillReflectionOutcome {
  status: "disabled" | "not-actionable" | "capped" | "delegated";
  reason: string;
  config: {
    enabled: boolean;
    maxReflectionsPerSeatPerDay: number;
  };
  idempotencyKey?: string;
  delegation?: {
    task: { id: UUID };
    run: { id: UUID };
    deduplicated?: boolean;
  };
}

export type HostSkillReflectionHandler = (
  store: HostHookPersistenceStore,
  evaluation: HookEvaluation
) => HostSkillReflectionOutcome;

export interface PersistHostHookEvaluationInput {
  store: HostHookPersistenceStore;
  evaluation: HookEvaluation;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  surface: AgentSurface;
  sessionId?: UUID;
  runId?: UUID;
  toolName?: string;
  materializeWarRoom?: boolean;
  onSkillForgeObservation?: (observation: SkillForgeObservation) => void;
  onSkillReflectionLane?: HostSkillReflectionHandler;
  // skills.continuous-learning.v1 D7 (MCP closeout parity): closeout inputs the shared spine uses to
  // shape the surface-neutral skill-outcomes reminder. `transport` picks the call form ("cli" flag vs
  // "mcp" tool param); loaded skill names/sources + `skillOutcomes` are the raw request values (kept
  // identical to the CLI's prior inline computation when only names are present). Omit on non-closeout
  // events — the reminder is Stop-only.
  transport?: "cli" | "mcp";
  loadedSkillNames?: readonly string[];
  loadedSkillSources?: readonly SkillLoadSource[];
  skillOutcomes?: readonly unknown[];
  /** Harness Stop is a turn boundary, not necessarily session end. Defer its rating reminder until
   *  a later work receipt/observation exists; explicit CLI/MCP closeouts omit this and stay final. */
  deferSkillCloseoutUntilWork?: boolean;
  /** A surface-native thread-end signal. It makes payload/current-turn loads closeout-eligible even
   *  when no later work boundary exists (Codex SessionEnd is the canonical caller). */
  genuineSessionEnd?: boolean;
  /** B-SKILLEV-ASK-CAP NIT(1): `false` when the caller's Stop output will not render the closeout
   *  reminder (the CLI harness/bare path on every surface but claude-code answers with empty
   *  stdout), so no repair ask is spent on it. Omitted: decided from the evaluation, as before. */
  closeoutReminderDelivered?: boolean;
  /** Bounded closeout evidence for this session (Supabase point read), when the caller already
   *  resolved it for the block decision. A satisfied/rated session suppresses the Stop reminder —
   *  without this the reminder re-fires on every Stop after the debt was already paid. */
  sessionCloseoutSignals?: SessionCloseoutSignals;
  /** LOAD-REGRESSION-0925 F2: this session's rows a lagging store holds outside its snapshot (the
   *  overlay a Stop/PreCompact evaluation unioned, and review F3: the one a UserPromptSubmit reads),
   *  so the native-load ledger dedupes against loads an earlier hook process already minted. */
  sessionCloseoutOverlay?: SessionCloseoutOverlay;
  // Optional resolved workspace tuning for the opportunistic-aggregation threshold knob; defaults to
  // DEFAULT_TUNING when a caller hasn't resolved a workspace override (byte-identical to the prior
  // hard-coded threshold of 6).
  tuning?: HubTuning;
}

/** Stable replay key for the one Stop closeout unit, independent of a freshly minted receipt id. */
export function hookCloseoutCheckpointIdempotency(
  event: Pick<HookEventRecord, "id" | "workspaceId" | "sessionId" | "eventName">
): string {
  return `hook-closeout:${sha256({
    workspaceId: event.workspaceId,
    sessionId: event.sessionId ?? null,
    eventName: event.eventName,
    eventId: event.id
  })}`;
}

/**
 * Point every reference a closeout evaluation holds to its (never-persisted) evaluated receipt at
 * the receipt the store actually holds, so the recorded hook event cites a real
 * `hook_events.receipt_id` and the caller reports the receipt that exists.
 */
function rebindReplayedCloseoutReceipt(evaluation: HookEvaluation, evaluatedReceiptId: UUID, stored: ToolCallReceipt): void {
  const rebind = (id: UUID): UUID => (id === evaluatedReceiptId ? stored.id : id);
  if (evaluation.event.receiptId) evaluation.event.receiptId = rebind(evaluation.event.receiptId);
  const closeout = evaluation.event.metadata?.skillForgeCloseout;
  if (closeout && typeof closeout === "object" && !Array.isArray(closeout)) {
    const closeoutRecord = closeout as Record<string, unknown>;
    if (typeof closeoutRecord.receiptId === "string") {
      evaluation.event.metadata = {
        ...evaluation.event.metadata,
        skillForgeCloseout: { ...closeoutRecord, receiptId: rebind(closeoutRecord.receiptId) }
      };
    }
  }
  if (evaluation.skillForge?.receipt.id === evaluatedReceiptId) {
    evaluation.skillForge = { ...evaluation.skillForge, receipt: stored };
  }
  if (evaluation.skillForgeObservation) {
    evaluation.skillForgeObservation = {
      ...evaluation.skillForgeObservation,
      sourceReceiptIds: evaluation.skillForgeObservation.sourceReceiptIds.map(rebind)
    };
  }
}

/**
 * CD-32: the receipt an earlier attempt of this keyed closeout already stored — matched the way the
 * stores dedupe a keyed receipt (identity first, then scope + key). The key and the derived id name
 * one closeout, so a hit means this persist is a retry of that closeout.
 */
function storedKeyedCloseoutReceipt(dataset: HubDataset, receipt: ToolCallReceipt): ToolCallReceipt | undefined {
  if (!receipt.idempotencyKey) return undefined;
  return dataset.receipts.find((candidate) =>
    candidate.id === receipt.id ||
    (candidate.workspaceId === receipt.workspaceId &&
      candidate.projectId === receipt.projectId &&
      candidate.actorId === receipt.actorId &&
      candidate.sessionId === receipt.sessionId &&
      candidate.idempotencyKey === receipt.idempotencyKey)
  );
}

/** Attribution rows are identified by id and, canonically, by their source hash. */
function attributionEventHeld(dataset: HubDataset, event: SkillAttributionEvent): boolean {
  return dataset.skillAttributionEvents.some((held) => held.id === event.id || held.sourceHash === event.sourceHash);
}

/**
 * A closeout observation is held under its own source identity, or — when a repeat folded it into
 * an earlier canonical row — as that row's provenance: the canonical row keeps the closeout
 * receipt among its source receipts (observation-ingest.ts `mergeRepeatedSkillForgeObservation`).
 */
function closeoutObservationHeld(dataset: HubDataset, observation: SkillForgeObservation, closeoutReceiptId: UUID): boolean {
  return dataset.skillForgeObservations.some((held) =>
    held.id === observation.id ||
    (observation.sourceObservationId !== undefined && held.sourceObservationId === observation.sourceObservationId) ||
    (held.workflowFingerprint === observation.workflowFingerprint &&
      held.sessionId === observation.sessionId &&
      held.sourceReceiptIds.includes(closeoutReceiptId))
  );
}

function canReflectOnSkillForgeCloseout(store: HostHookPersistenceStore): boolean {
  const candidate = store as unknown as Record<string, unknown>;
  return typeof candidate.snapshot === "function" &&
    typeof candidate.appendRun === "function" &&
    typeof candidate.appendRunEvent === "function" &&
    typeof candidate.appendWorkflowTask === "function" &&
    typeof candidate.appendDelegationRecord === "function" &&
    typeof candidate.appendReceipt === "function" &&
    typeof candidate.requestApproval === "function" &&
    typeof candidate.startRun === "function" &&
    typeof candidate.recordRunEvent === "function";
}

function reflectionMetadata(outcome: HostSkillReflectionOutcome): Record<string, unknown> {
  return {
    status: outcome.status,
    reason: outcome.reason,
    enabled: outcome.config.enabled,
    maxReflectionsPerSeatPerDay: outcome.config.maxReflectionsPerSeatPerDay,
    idempotencyKey: outcome.idempotencyKey,
    taskId: outcome.delegation?.task.id,
    runId: outcome.delegation?.run.id,
    deduplicated: outcome.delegation?.deduplicated === true,
    effect: outcome.status === "delegated" ? "candidate@seat-private" : undefined,
    mutationSite: outcome.status === "delegated" ? "governed-hub" : undefined
  };
}

function persistSkillReflectionLane(input: PersistHostHookEvaluationInput): void {
  const { store, evaluation } = input;
  if (!evaluation.skillForgeRecommendation || (evaluation.event.eventName !== "Stop" && evaluation.event.eventName !== "PreCompact")) return;
  const outcome = input.onSkillReflectionLane && canReflectOnSkillForgeCloseout(store)
    ? input.onSkillReflectionLane(store, evaluation)
    : {
        status: "disabled" as const,
        reason: input.onSkillReflectionLane
          ? "Host store does not expose delegation primitives for skill reflection."
          : "Skill reflection handler was not loaded for this closeout.",
        config: { enabled: false, maxReflectionsPerSeatPerDay: 0 }
      };
  evaluation.event.metadata = {
    ...(evaluation.event.metadata ?? {}),
    skillReflection: reflectionMetadata(outcome)
  };
}

export function runEventTypeForHookEvaluation(evaluation: HookEvaluation): "ApprovalRequired" | "ToolRequested" | "ToolResult" | "ContextCompiled" | undefined {
  return evaluation.event.eventName === "PreToolUse"
    ? evaluation.decision === "needs_approval" ? "ApprovalRequired" : "ToolRequested"
    : evaluation.event.eventName === "PostToolUse"
      ? "ToolResult"
      : evaluation.contextSnapshotId
        ? "ContextCompiled"
        : undefined;
}

type PersistedSkillHintMetadata = {
  name: string;
  skillId: UUID;
  slug: string;
  suggestionKey: string;
  basis?: "fallback";
};

function persistedSkillHints(value: unknown): PersistedSkillHintMetadata[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    if (
      typeof record.name !== "string" ||
      typeof record.skillId !== "string" ||
      typeof record.slug !== "string" ||
      typeof record.suggestionKey !== "string"
    ) return [];
    return [{
      name: record.name,
      skillId: record.skillId,
      slug: record.slug,
      suggestionKey: record.suggestionKey,
      ...(record.basis === "fallback" ? { basis: "fallback" as const } : {})
    }];
  });
}

// persistVerifiedReceiptSkillAttributions is GONE (evidence model v2, 2026-07-11):
// it minted a standalone PROMOTABLE verified_outcome for EVERY loaded skill on ANY
// PostToolUse receipt — plausible evidence with no causal link to the skill, which
// (combined with the manufactured hint-accept application) satisfied the entire
// autonomous-promotion gate from a mere load plus an unrelated tool call. Receipt
// evidence now enters only through closeout citation upgrades
// (applySkillOutcomesToDataset → resolveCitedReceipt), where the agent's own
// helped/misled declaration names the receipts that demonstrate the application.

// F-SKILL-HINT-SESSION-SCOPE-CROSSTALK-001: the loaded/offer aggregation must be scoped to
// the SAME session AND the same actor + surface. Filtering on workspace/project/session
// alone let sessionless siblings from other actors (a shared `sessionId: undefined`)
// cross-attribute accepts/ignores. Match actorId + surface too.
function sameSessionActorSurface(
  prior: Pick<HookEventRecord, "workspaceId" | "projectId" | "sessionId" | "actorId" | "surface">,
  input: Pick<PersistHostHookEvaluationInput, "workspaceId" | "projectId" | "sessionId" | "actorId" | "surface">
): boolean {
  return prior.workspaceId === input.workspaceId &&
    (prior.projectId ?? undefined) === (input.projectId ?? undefined) &&
    (prior.sessionId ?? undefined) === (input.sessionId ?? undefined) &&
    prior.actorId === input.actorId &&
    prior.surface === input.surface;
}

function matchingSkillOfferEventId(
  events: readonly SkillAttributionEvent[],
  hint: PersistedSkillHintMetadata,
  input: Pick<PersistHostHookEvaluationInput, "workspaceId" | "projectId" | "sessionId" | "actorId" | "surface">,
  loadOccurredAt: string
): UUID | undefined {
  // Sessionless evidence is intentionally excluded: an absent session cannot prove that a later
  // load came from this exact offer. Hydrated datasets are newest-first while in-memory stores are
  // append-order, so compare timestamps explicitly. Equal-time distinct offers are ambiguous and
  // fail open instead of manufacturing an identity.
  if (!input.sessionId) return undefined;
  const loadTime = Date.parse(loadOccurredAt);
  if (!Number.isFinite(loadTime)) return undefined;
  let newest: SkillAttributionEvent | undefined;
  let newestTime = Number.NEGATIVE_INFINITY;
  let ambiguous = false;
  for (const event of events) {
    if (
      event.eventKind === "offer" &&
      event.workspaceId === input.workspaceId &&
      (event.projectId ?? undefined) === (input.projectId ?? undefined) &&
      event.sessionId === input.sessionId &&
      event.skillId === hint.skillId &&
      event.metadata?.suggestionKey === hint.suggestionKey &&
      event.metadata?.actorId === input.actorId &&
      event.metadata?.surface === input.surface
    ) {
      const eventTime = Date.parse(event.occurredAt);
      if (!Number.isFinite(eventTime) || eventTime > loadTime || eventTime < newestTime) continue;
      if (eventTime > newestTime) {
        newest = event;
        newestTime = eventTime;
        ambiguous = false;
      } else if (newest?.id !== event.id) {
        ambiguous = true;
      }
    }
  }
  return ambiguous ? undefined : newest?.id;
}

const HINT_OUTCOME_KEYS_METADATA_KEY = "hintOutcomeKeys";
const HINT_OUTCOME_TIMES_METADATA_KEY = "hintOutcomeTimes";
/** Retry checkpoints kept per usage row; older ones are settled in the suppression ledger. */
const HINT_OUTCOME_CHECKPOINT_LIMIT = 16;

/** A usage row's hint-outcome retry checkpoints: outcome key -> first observation time. */
function hintOutcomeCheckpoints(metadata: Record<string, unknown> | undefined): Record<string, string> {
  const times = metadata?.[HINT_OUTCOME_TIMES_METADATA_KEY];
  const keys = metadata?.[HINT_OUTCOME_KEYS_METADATA_KEY];
  const checkpoints: Record<string, string> = {};
  // A key recorded without a time still blocks a recount; it sorts oldest.
  if (Array.isArray(keys)) for (const key of keys) if (typeof key === "string") checkpoints[key] = "";
  if (times && typeof times === "object" && !Array.isArray(times)) {
    for (const [key, value] of Object.entries(times)) if (typeof value === "string") checkpoints[key] = value;
  }
  return checkpoints;
}

function boundedHintOutcomeCheckpoints(checkpoints: Record<string, string>): Record<string, string> {
  const entries = Object.entries(checkpoints);
  if (entries.length <= HINT_OUTCOME_CHECKPOINT_LIMIT) return checkpoints;
  // Stable sort: equal times keep insertion order, so the entries just added survive.
  return Object.fromEntries(entries
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => left.entry[1].localeCompare(right.entry[1]) || left.index - right.index)
    .slice(-HINT_OUTCOME_CHECKPOINT_LIMIT)
    .map(({ entry }) => entry));
}

/**
 * ctx-audit-v1 P4 — close the skill hint feedback loops.
 *
 * Accept (P1): a hint that was OFFERED (persisted on a UserPromptSubmit event) and then
 * LOADED increments the skill's use counter and records the offer.
 *
 * Ignore (P4b): at a closeout, a hint that was OFFERED and NOT loaded records a negative
 * `hint-ignored` signal (offer + ignore counters on the usage-record metadata) that the
 * ranker derates on (skill-ranking.skillHintIgnoreDerate). Bounded + threshold-gated so a
 * popular-but-niche skill is never nuked.
 *
 * BOUNDARY (P4a): "loaded" is derived from `loadedSkillNames` — either the harness reported
 * it on the transport, OR the CLI reconstructed it from the session's own Skill-tool /
 * skill-body Read calls (harness.loadedSkillNamesFromToolCall, stamped on PostToolUse
 * metadata and aggregated here). No surface's native harness auto-emits loaded skills, so a
 * harness that surfaces NEITHER a report NOR a hook-visible load is unobservable: `reported`
 * stays false, the negative signal never fires, and its hints stay effectiveness-neutral.
 * The coach-suppression ledger doubles as the idempotency ledger, keyed by suggestionKey.
 */
function persistSkillHintOutcomes(input: PersistHostHookEvaluationInput): void {
  const event = input.evaluation.event;
  const snapshot = input.store.snapshot();

  // Aggregate every loaded-skill signal for this session via the SHARED aggregator
  // (collectSessionLoadedSkillSlugs — same session/actor/surface matching as before;
  // the closeout application/upgrade path in applySkillOutcomesToDataset consumes the
  // identical set, so "loaded" can never mean two different things at one closeout).
  // The current event is not yet appended, so seeding from its metadata plus scanning
  // prior events never double-counts.
  const { slugs: loadedSlugs, reported } = collectSessionLoadedSkillSlugs({
    hookEvents: snapshot.hookEvents,
    currentLoadedNames: event.metadata?.loadedSkillNames,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    sessionId: input.sessionId,
    actorId: input.actorId,
    surface: input.surface
  });

  const isCloseout = event.eventName === "Stop" || event.eventName === "PreCompact";
  // Zero-report host changes nothing: no loaded slug to accept AND no closeout+report to
  // score ignores against.
  if (loadedSlugs.size === 0 && !(isCloseout && reported)) return;

  // Suppression ledger: a suggestionKey already scored (hint-loaded / hint-ignored) or
  // manually resolved (accepted / dismissed) is never re-counted.
  const scoredKeys = new Set(
    (snapshot.coachSuppressions ?? [])
      .filter((record) => record.reasonCode === "hint-loaded" || record.reasonCode === "hint-ignored" ||
        record.status === "accepted" || record.status === "dismissed")
      .map((record) => record.suggestionKey)
  );

  // Offers persisted across the session (dedup by suggestionKey = one (skill, intent) offer).
  // F-SKILL-HINT-SESSIONSTART-PREWARM-FEEDBACK-BLIND-001: SessionStart prewarm offers are
  // stamped as skillHints metadata too (harness.sessionContextEvaluation), so both the
  // UserPromptSubmit hint path and the SessionStart prewarm path are scored.
  const offeredHints = new Map<string, PersistedSkillHintMetadata>();
  for (const prior of snapshot.hookEvents) {
    if (prior.eventName !== "UserPromptSubmit" && prior.eventName !== "SessionStart") continue;
    if (!sameSessionActorSurface(prior, input)) continue;
    for (const hint of persistedSkillHints(prior.metadata?.skillHints)) {
      offeredHints.set(hint.suggestionKey, hint);
    }
  }
  if (offeredHints.size === 0) return;

  const accepted: PersistedSkillHintMetadata[] = [];
  const ignored: PersistedSkillHintMetadata[] = [];
  for (const hint of offeredHints.values()) {
    if (scoredKeys.has(hint.suggestionKey)) continue;
    const isLoaded = loadedSlugs.has(hint.slug) || loadedSlugs.has(slugifySkillName(hint.name));
    if (isLoaded) accepted.push(hint);
    else if (isCloseout && reported && hint.basis !== "fallback") ignored.push(hint);
    // else: offered, not yet loaded, mid-session — leave undecided (it may load later).
  }
  if (accepted.length === 0 && ignored.length === 0) return;

  const now = new Date().toISOString();

  // The usage checkpoint and both counter changes are one row replacement. A crash after this
  // append but before attribution/suppression must repair those rows without counting again.
  // The checkpoint only has to outlive that retry (the suppression ledger is the durable
  // idempotency record), so each row keeps the newest HINT_OUTCOME_CHECKPOINT_LIMIT entries.
  const outcomeKey = (hint: PersistedSkillHintMetadata) => sha256({
    workspaceId: input.workspaceId, projectId: input.projectId, actorId: input.actorId,
    surface: input.surface, sessionId: input.sessionId, suggestionKey: hint.suggestionKey
  });
  // The same row the planner updates (usage.ts `findUsageRecord`): workspace + skill.
  const checkpointsBySkill = new Map<UUID, Record<string, string>>();
  for (const record of snapshot.skillUsage) {
    if (record.workspaceId !== input.workspaceId || checkpointsBySkill.has(record.skillId)) continue;
    checkpointsBySkill.set(record.skillId, hintOutcomeCheckpoints(record.metadata));
  }
  const pending = [...accepted.map((hint) => ({ hint, ignored: false })), ...ignored.map((hint) => ({ hint, ignored: true }))]
    .filter(({ hint }) => checkpointsBySkill.get(hint.skillId)?.[outcomeKey(hint)] === undefined);
  const usageView = { ...snapshot, skillUsage: snapshot.skillUsage.map((record) => ({ ...record })) };
  const acceptedPending = pending.filter((entry) => !entry.ignored);
  if (acceptedPending.length) incrementSkillUsage({
    dataset: usageView, workspaceId: input.workspaceId, projectId: input.projectId,
    skillIds: acceptedPending.map(({ hint }) => hint.skillId), counter: "use", now
  });
  for (const record of planSkillHintOfferOutcomes({
    dataset: usageView, workspaceId: input.workspaceId, projectId: input.projectId,
    outcomes: pending.map(({ hint, ignored }) => ({ skillId: hint.skillId, ignored })), now
  })) {
    const checkpoints = boundedHintOutcomeCheckpoints({
      ...hintOutcomeCheckpoints(record.metadata),
      ...Object.fromEntries(pending.filter(({ hint }) => hint.skillId === record.skillId).map(({ hint }) => [outcomeKey(hint), now]))
    });
    checkpointsBySkill.set(record.skillId, checkpoints);
    record.metadata = {
      ...record.metadata,
      [HINT_OUTCOME_KEYS_METADATA_KEY]: Object.keys(checkpoints),
      [HINT_OUTCOME_TIMES_METADATA_KEY]: checkpoints
    };
    input.store.appendSkillUsage(record);
  }
  const skillsById = new Map(snapshot.skills.map((skill) => [skill.id, skill]));
  /**
   * triage-0906 L3: the attribution/coach rows recorded `.agents/skills/<slug>` for every hint,
   * including user-level skills that are only installed under `~/.claude/skills/<slug>`. The
   * ledger is what a later reader reconstructs "what was the agent told to open" from, so it gets
   * the SAME resolved pointer the hint line rendered; a hint whose skill is gone from the snapshot
   * keeps the byte-stable repo default.
   */
  const recordedLoadPath = (hint: { skillId: UUID; slug: string }): string => {
    const skill = skillsById.get(hint.skillId);
    return skill ? resolveSkillHintLoadPath(skill, hint.slug) : `${SKILL_HINT_DEFAULT_LOAD_ROOT}/${hint.slug}`;
  };
  // One counted view per (session, actor, skill). `nativeLoad` is what the attention projection
  // counts, and this loop writes one row per accepted suggestionKey: the same skill offered under
  // two intents, or loaded natively on an earlier event and offered afterwards, is still ONE load.
  // Only the first row for the skill carries the marker; later rows keep their hint lineage. A
  // retry of the row that carried it is recognised by its suggestionKey and keeps it.
  const viewRowIdentityBySkill = new Map<UUID, string>();
  for (const prior of [...snapshot.skillAttributionEvents, ...(input.sessionCloseoutOverlay?.skillAttributionEvents ?? [])]) {
    if (prior.eventKind !== "load" || prior.sourceKind !== "hook_event" || prior.metadata?.nativeLoad !== true) continue;
    if (prior.workspaceId !== input.workspaceId || viewRowIdentityBySkill.has(prior.skillId)) continue;
    if (!input.sessionId || (prior.sessionId ?? undefined) !== input.sessionId) continue;
    if (prior.metadata?.actorId !== input.actorId) continue;
    viewRowIdentityBySkill.set(prior.skillId, typeof prior.metadata?.hintSuggestionKey === "string" ? prior.metadata.hintSuggestionKey : "");
  }
  for (const hint of accepted) {
    const skill = skillsById.get(hint.skillId);
    if (!skill) continue;
    const viewRowIdentity = viewRowIdentityBySkill.get(hint.skillId);
    const countsAsView = viewRowIdentity === undefined || viewRowIdentity === hint.suggestionKey;
    viewRowIdentityBySkill.set(hint.skillId, viewRowIdentity ?? hint.suggestionKey);
    // Keep the first observation clock, even if a retry occurs after the load append succeeded.
    const loadAt = checkpointsBySkill.get(hint.skillId)?.[outcomeKey(hint)] || now;
    const offerEventId = matchingSkillOfferEventId(snapshot.skillAttributionEvents, hint, input, loadAt);
    // LOAD only (evidence model v2). This used to also mint an `application` event —
    // "followed the hint's loadPath" is a load, not an application, and the manufactured
    // twin was one half of the causal hole that made every loaded skill promotable.
    // Application events now come only from explicit checkpoints: the receipt-linked
    // checkpoint (hub_record_skill_application / skill-apply) and the closeout
    // helped/misled declaration (applySkillOutcomesToDataset).
    input.store.appendSkillAttributionEvent(createSkillLoadAttributionEvent({
      skill,
      sourceKind: "hook_event",
      actorId: input.actorId,
      sessionId: input.sessionId,
      runId: input.runId,
      receiptId: input.evaluation.receipt?.id,
      contextSnapshotId: input.evaluation.contextSnapshotId,
      occurredAt: loadAt,
      sourceIdentity: `${event.id}:${hint.suggestionKey}`,
      metadata: {
        ...(countsAsView ? { nativeLoad: true } : {}),
        hintSuggestionKey: hint.suggestionKey,
        hintName: hint.name,
        loadPath: resolveSkillHintLoadPath(skill, hint.slug),
        ...(offerEventId ? { offerEventId } : {})
      }
    }));
  }

  const sourceReceiptIds = input.evaluation.receipt?.id ? [input.evaluation.receipt.id] : [];
  for (const hint of accepted) {
    const result = createCoachSuppression({
      dataset: snapshot,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      suggestionKey: hint.suggestionKey,
      signalClass: "skill-match",
      status: "accepted",
      reasonCode: "hint-loaded",
      sourceReceiptIds,
      metadata: { skillId: hint.skillId, name: hint.name, loadPath: recordedLoadPath(hint) },
      now
    });
    input.store.appendCoachSuppression(result.record);
    input.store.appendReceipt(result.receipt);
  }
  for (const hint of ignored) {
    const result = createCoachSuppression({
      dataset: snapshot,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      suggestionKey: hint.suggestionKey,
      signalClass: "skill-match",
      status: "dismissed",
      reasonCode: "hint-ignored",
      sourceReceiptIds,
      metadata: { skillId: hint.skillId, name: hint.name, loadPath: recordedLoadPath(hint) },
      now
    });
    input.store.appendCoachSuppression(result.record);
    input.store.appendReceipt(result.receipt);
  }
}

/** What `persistNativeSkillLoads` did, for a caller that wants to observe or assert on it. */
export interface NativeSkillLoadLedgerResult {
  /** One entry per NEW load row written by this call. */
  minted: Array<{ skillId: UUID; slug: string }>;
  /** Loaded slugs that already held a load row for this (session, actor, skill). */
  alreadyRecorded: number;
  /** Loaded slugs that resolve to no in-scope hub skill — arbitrary local/user skills. */
  unresolvedNativeLoads: number;
}

/** The events on which a session's loaded set is both complete enough and cheap enough to score. */
const NATIVE_LOAD_LEDGER_EVENTS: ReadonlySet<string> = new Set(["UserPromptSubmit", "Stop", "PreCompact"]);

/**
 * The NATIVE load ledger (autoskill-0912 W0-4).
 *
 * `persistSkillHintOutcomes` above mints a load row only for a slug the hub OFFERED first: it
 * returns at its `offeredHints.size === 0` guard and every decision under it iterates the offer
 * map. A skill the model loaded on its own — the Claude Code Skill tool, or the router this repo's
 * CLAUDE.md mandates — is therefore simultaneously VISIBLE to the hub (the transcript scanner puts
 * it in `metadata.loadedSkillNames`, which is exactly what the Stop hook demands a rating for) and
 * ABSENT from the attribution ledger. That asymmetry, not agent laziness, is why
 * `createReceiptLinkedSkillApplicationCheckpoint` (`hub skill-apply`) throws `no prior load` on the
 * dominant path.
 *
 * This writer closes that one gap: ONE `load` row per (session, actor, skill) for each natively
 * loaded slug that resolves to an in-scope hub skill. It mints NO application and NO outcome —
 * see `persistVerifiedReceiptSkillAttributions is GONE` above and the LOAD-only note inside
 * `persistSkillHintOutcomes`. "Load + any later receipt ⇒ verified outcome" was deleted on
 * 2026-07-11 because it satisfied the whole autonomous-promotion gate with no causal link, and it
 * must not come back through this door. A load row says the agent opened the skill. Nothing more.
 *
 * Ordering: called AFTER `persistSkillHintOutcomes`, re-reading the store, so a slug that was BOTH
 * offered and natively loaded already holds its offer-path row and is counted as `alreadyRecorded`
 * here — one load row, never two.
 *
 * `sourceKind` stays `hook_event` because `skill_attribution_source_kind` is a Postgres ENUM
 * (`supabase/migrations/20260708000100_skill_attribution_events.sql`), so a `native_load` value
 * would need an `alter type … add value` migration for a distinction `metadata.nativeLoad` already
 * carries losslessly. `evidenceClass` is `hook_observed_load`: an observed load is exactly what
 * this is.
 *
 * Surface boundary: the loaded set comes from `metadata.loadedSkillNames` on the session's hook
 * events. Claude Code fills it from the transcript scanner (UserPromptSubmit/Stop/PreCompact) and the
 * PostToolUse capture of its `Skill` tool and skill-body `Read`s; Hermes from the PostToolUse capture
 * of `skill_view`; Codex from the PostToolUse capture of a shell read of a SKILL.md (`cat`, `sed -n`,
 * … through `shell`/`exec_command`/`local_shell`, LOADREG-F8). A surface that reports none of these
 * (a skill loaded through an unobserved channel) has an empty set, and this is a silent no-op.
 */
export function persistNativeSkillLoads(input: PersistHostHookEvaluationInput): NativeSkillLoadLedgerResult {
  const result: NativeSkillLoadLedgerResult = { minted: [], alreadyRecorded: 0, unresolvedNativeLoads: 0 };
  const event = input.evaluation.event;
  if (!NATIVE_LOAD_LEDGER_EVENTS.has(event.eventName)) return result;
  // The row's identity IS (session, actor, skill). Without a session there is no key to be
  // idempotent against, and `skill-apply` — the consumer this unblocks — requires one anyway.
  const sessionId = input.sessionId;
  if (!sessionId) return result;

  const snapshot = input.store.snapshot();
  // LOAD-REGRESSION-0925 F2: on a lagging store, this session's newest hook events and load rows can
  // sit in the pending outbox or the drain sidecar; the Stop/PreCompact overlay carries them, so a
  // load an earlier hook process already minted is not minted a second time.
  const overlay = input.sessionCloseoutOverlay;
  const sessionHookEvents = overlay ? [...snapshot.hookEvents, ...overlay.hookEvents] : snapshot.hookEvents;
  const { slugs } = collectSessionLoadedSkillSlugs({
    hookEvents: sessionHookEvents,
    currentLoadedNames: event.metadata?.loadedSkillNames,
    currentLoadedSources: event.metadata?.loadedSkillSources,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    sessionId,
    actorId: input.actorId,
    surface: input.surface
  });
  if (slugs.size === 0) return result;

  // Slug → candidate rows, over the SAME scope a hint would have been ranked in: global skills
  // everywhere, a project skill only inside its own project. Restricted to the loaded slugs up
  // front so the per-actor audience predicate below runs a bounded number of times.
  const candidatesBySlug = new Map<string, SkillCandidate[]>();
  for (const skill of snapshot.skills) {
    if (!inScope(skill, input.workspaceId, input.projectId)) continue;
    const slug = slugifySkillName(skill.name);
    if (!slugs.has(slug)) continue;
    const existing = candidatesBySlug.get(slug);
    if (existing) existing.push(skill);
    else candidatesBySlug.set(slug, [skill]);
  }

  /**
   * Scope is not authority. The offer path can only ever mint a load row for a skill that already
   * passed `isSkillHintPublishableToActor` — hints are rendered through it — so a writer keyed on
   * workspace/project alone would mint durable rows the offer path never could: another seat's
   * unpublished `draft`, or an `archived`/`deprecated` skill whose evidence accrual is supposed to
   * be over. Both are reachable from an arbitrary local `~/.claude/skills/<slug>/SKILL.md` whose
   * slug happens to collide, which also makes the ledger a weak existence oracle for another
   * seat's private drafts. `isSkillLoadableByActor` is the same composed audience + SEC-05A
   * predicate, in its explicit-body-load spelling — the right one for "the agent opened this".
   *
   * A non-loadable row is counted as `unresolvedNativeLoads`, deliberately indistinguishable from
   * an unknown slug: the counter must not leak that a hidden row exists either.
   */
  const resolveLoadableSkill = (slug: string): SkillCandidate | undefined => {
    const candidates = candidatesBySlug.get(slug);
    if (!candidates) return undefined;
    // A project row outranks a same-named global one, but only if the actor may load it — a
    // shadowing draft must not hide a loadable global skill. The order is `skillScopePrecedence`,
    // the one ranking every slug resolver shares (lifecycle reuse, outcome attribution), so this
    // ledger cannot name a different row for a slug than they do. It ranks on the row's scope, not
    // on whether a project id happens to be set: a row marked global stays behind a project row.
    const ordered = [...candidates].sort(
      (left, right) => skillScopePrecedence(left, input.projectId) - skillScopePrecedence(right, input.projectId)
    );
    return ordered.find((skill) => isSkillLoadableByActor({
      dataset: snapshot,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      skill
    }));
  };

  // Idempotency ledger: the attribution rows themselves. The offer path has no suggestionKey for a
  // native load, so `scoredKeys` cannot serve here; a load row for this skill in this session by
  // this actor — from EITHER path, on any earlier event — is the proof.
  //
  // KNOWN BOUND: on Supabase this scan sees a hydrated window, not the full table — the newest
  // REFRESH_ROW_WINDOW (1000, `store/refresh-window.ts`) rows by `occurred_at` desc for the scope.
  // The window IS hydrated on all three eligible events and includes `metadata`, so the common case
  // is exact; but on a very high-churn workspace a session's earlier load row can age out of it and
  // a duplicate row is minted. The sourceHash identity below is only a backstop for a replay of the
  // SAME hook event (`sourceIdentity` is the observing event's id), so it does not cover
  // that case. Accepted: a duplicate load row is inert evidence, not a false application.
  //
  // Scope is deliberately looser here than in `collectSessionLoadedSkillSlugs` (no projectId, no
  // surface). A load row carries the SKILL's projectId, not the session's, and offer-path rows
  // carry no surface at all — matching on either would stop this from deduping against the offer
  // path, which is the collision that actually matters.
  const recordedSkillIds = new Set<UUID>();
  for (const prior of [...snapshot.skillAttributionEvents, ...(overlay?.skillAttributionEvents ?? [])]) {
    if (prior.eventKind !== "load") continue;
    if (prior.workspaceId !== input.workspaceId) continue;
    if ((prior.sessionId ?? undefined) !== sessionId) continue;
    if (prior.metadata?.actorId !== input.actorId) continue;
    recordedSkillIds.add(prior.skillId);
  }

  // LOADREG-F12: the load happened at the first session hook event that reported it (a `Skill`
  // PostToolUse, a skill-body read), not at this UserPromptSubmit/Stop/PreCompact that observed it.
  const firstSeen = sessionSkillFirstSeenAt(sessionHookEvents, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    sessionId,
    actorId: input.actorId,
    surface: input.surface
  });
  const observedAt = Date.parse(event.createdAt);

  for (const slug of [...slugs].sort()) {
    const skill = resolveLoadableSkill(slug);
    if (!skill) {
      result.unresolvedNativeLoads += 1;
      continue;
    }
    if (recordedSkillIds.has(skill.id)) {
      result.alreadyRecorded += 1;
      continue;
    }
    recordedSkillIds.add(skill.id);
    const loadedAt = firstSeen.get(slug);
    const occurredAt = loadedAt && Number.isFinite(observedAt) && loadedAt.time < observedAt
      ? loadedAt.value
      : event.createdAt;
    input.store.appendSkillAttributionEvent(createSkillLoadAttributionEvent({
      skill,
      sourceKind: "hook_event",
      actorId: input.actorId,
      sessionId,
      runId: input.runId,
      receiptId: input.evaluation.receipt?.id,
      contextSnapshotId: input.evaluation.contextSnapshotId,
      // Pinned to the session's FIRST observation of the load (LOADREG-F12) — the earlier of the
      // first hook event that reported the slug and the observing event — never `Date.now()`. The
      // load is then ordered before the work that followed it, which is what `skill-apply` and the
      // load-vs-work projections compare; stamping the observing Stop put "work before load". A
      // replay of the same evaluation re-derives the same boundary, so with sourceIdentity below it
      // produces the same sourceHash instead of a second row.
      occurredAt,
      sourceIdentity: event.id,
      metadata: {
        nativeLoad: true,
        offered: false,
        slug,
        surface: input.surface,
        loadPath: resolveSkillHintLoadPath(skill, slug)
      }
    }));
    result.minted.push({ skillId: skill.id, slug });
  }
  return result;
}

/**
 * Mirror rendered skill offers into the attribution ledger (skills adoption run,
 * 2026-07-11). Offers were persisted only as `metadata.skillHints` on SessionStart /
 * UserPromptSubmit hook events; the ledger held loads/applications/outcomes but ZERO offer
 * rows (live prod: 61 events, 0 offers), so the funnel's canonical arm had no top. One
 * ledger event per rendered hint, carrying actor/surface/session/run identity plus the
 * suggestionKey. Idempotent by construction: occurredAt is pinned to the hook event's
 * createdAt and hookEventId is included as a hash-only identity + metadata field, so a replayed
 * evaluation produces the same sourceHash without writing a hook UUID into the run_events FK.
 * The hook-event metadata stays as the compatibility fallback the projection already merges.
 */
function persistSkillOfferLedgerEvents(input: PersistHostHookEvaluationInput): void {
  const event = input.evaluation.event;
  if (event.eventName !== "SessionStart" && event.eventName !== "UserPromptSubmit") return;
  const hints = persistedSkillHints(event.metadata?.skillHints);
  if (hints.length === 0) return;
  const snapshot = input.store.snapshot();
  const skillsById = new Map(snapshot.skills.map((skill) => [skill.id, skill]));
  for (const hint of hints) {
    const skill = skillsById.get(hint.skillId);
    if (!skill) continue;
    input.store.appendSkillAttributionEvent(createSkillOfferAttributionEvent({
      skill,
      sourceKind: "hook_event",
      actorId: input.actorId,
      surface: input.surface,
      sessionId: input.sessionId,
      runId: input.runId,
      receiptId: input.evaluation.receipt?.id,
      contextSnapshotId: input.evaluation.contextSnapshotId,
      hookEventId: event.id,
      occurredAt: event.createdAt,
      suggestionKey: hint.suggestionKey,
      metadata: { name: hint.name, slug: hint.slug }
    }));
  }
}

export interface SkillOutcomesReminder {
  loadedSkills: string[];
  howTo: string;
  /** The same text pre-split, so a host renderer never has to re-parse `howTo`. */
  lines?: string[];
}

const SAFE_SESSION_ID_ATOM = /^[A-Za-z0-9._:-]+$/;

/** True when a session id can be embedded as an unquoted CLI/MCP instruction atom. */
export function isSafeSessionIdAtom(value: string | undefined): value is string {
  return Boolean(value && SAFE_SESSION_ID_ATOM.test(value));
}

/**
 * The closeout reminder, surface-neutral.
 *
 * WAS (skills.continuous-learning.v1 D7): "you loaded skills and rated none — here is a prefilled
 * `--skillOutcomes '[{"slug":…,"outcome":"helped|neutral|misled|stale"}]'` array, replace each
 * verdict". ~300 characters of ceremony for skills the ROUTER loaded on the agent's behalf, and the
 * reason the operator's own session was interrupted twice (autoskill-0912 E5/E10).
 *
 * IS (autoskill-0912 D11/S4): the hub has ALREADY recorded the closeout it observed
 * (`stampObservedCloseout`), so this is a report plus one correction verb. Render-only change: the
 * trigger, the scope, the transport split and the `loadedSkills` field are untouched, and nothing
 * here writes or infers anything. `helped` appears in one place only: the optional
 * repair-confirmation ask the caller passes in (`repairConfirmationLines`, FU1), for a skill the
 * gardener repaired and awaits ratings on — never in the report or the correction sentence. The ask
 * renders with the report when there is one, and on its own when there is not (review D4).
 */
export function skillOutcomesReminderForCloseout(input: {
  eventName: string;
  loadedSkillNames?: readonly string[];
  loadedSkillSources?: readonly SkillLoadSource[];
  skillOutcomes?: readonly unknown[];
  transport: "cli" | "mcp";
  sessionId?: string;
  /**
   * The read-time facts for this session, when the caller already computed them (it does — the
   * eligibility scan on the persist path returns them). Absent → the line degrades to the loaded
   * slugs with no work/contradiction detail, never to a false claim.
   */
  facts?: readonly SessionSkillCloseoutFact[];
  /**
   * §13 N23 — the cluster inbox, read-only. Supplied together with the scope they are filtered
   * against; either absent and the inbox line is simply not rendered. Nothing here is written.
   */
  inboxScope?: { workspaceId: UUID; projectId?: UUID };
  skillImprovements?: readonly SkillImprovementRecommendation[];
  skillForgeClusters?: readonly SkillForgeCluster[];
  /** Caller already proved the session's rating closeout is ineligible or satisfied. */
  suppressCloseoutReport?: boolean;
  /**
   * FU1 — the rendered repair-confirmation ask (`renderSkillRepairConfirmationLines`). It slots in
   * front of the correction sentence when the closeout report renders, and stands alone when the
   * report does not (a satisfied session that loaded and used a repaired skill later on, review
   * D4). Dropped when this Stop already carries the agent's own ratings.
   */
  repairConfirmationLines?: readonly string[];
}): SkillOutcomesReminder | undefined {
  if (input.eventName !== "Stop") return undefined;
  const loadedSkills = new Set<string>();
  for (const name of input.loadedSkillNames ?? []) {
    if (name.trim()) loadedSkills.add(name);
  }
  for (const source of input.loadedSkillSources ?? []) {
    const name = source.name?.trim() || source.slug?.trim();
    if (name) loadedSkills.add(name);
  }
  // Exported-surface hardening, NOT the W0-4#2 fix (review MINOR-4): the codex/hermes loaded set is
  // recovered by `sessionLedgerLoadBoundaries` inside the scan, and the spine caller below always
  // passes the scan's own `loadedSkills`, so a non-empty `facts` with an empty name set is
  // unreachable from it. This keeps a DIRECT caller of this exported builder — which may hold facts
  // and no names — from being handed silence. No load is invented: an empty scan still yields no
  // reminder.
  if (loadedSkills.size === 0) {
    for (const fact of input.facts ?? []) {
      if (fact.slug.trim()) loadedSkills.add(fact.slug);
    }
  }
  // The rating report and the Forge inbox are independent Stop consumers. A session may have no
  // loaded skill (or may already have supplied ratings) and still owe visibility to an open,
  // crossed-the-floor improvement row.
  const closeoutEligible =
    input.suppressCloseoutReport !== true &&
    loadedSkills.size > 0 &&
    !(input.skillOutcomes && input.skillOutcomes.length > 0) &&
    !(input.transport === "mcp" && input.sessionId !== undefined && !isSafeSessionIdAtom(input.sessionId));
  // One source of truth for both Stop channels: the blocking decision renders the same lines from
  // the same facts (`resolveCloseoutBlockDecision`), so the agent cannot be told two different
  // stories about the same session.
  // The degraded shape: the agent's word for the load and NOTHING ELSE. It carries no
  // `workAfterLoadCount` on purpose — hand-building a `0` here told every sessionless / codex /
  // hermes Stop "no work" as a fact about a session the hub had never scanned (SKR-38, E5/E10).
  // Absent renders "work unknown", which is what the hub actually knows.
  const facts: readonly SessionSkillCloseoutFact[] = input.facts?.length
    ? input.facts
    : [...loadedSkills].map((name) => ({
        slug: slugifySkillName(name),
        source: "declared" as const,
        loadedCount: 1
      }));
  // Two renderers, one Stop: the closeout report the hub already observed, then — when the scoped
  // inbox holds an open, crossed-the-floor Forge cluster — the single prefilled save that finally
  // gives those rows a consumer.
  const inboxLines = input.inboxScope
    ? renderSkillInboxStopLine(facts, input.skillImprovements ?? [], {
        workspaceId: input.inboxScope.workspaceId,
        ...(input.inboxScope.projectId ? { projectId: input.inboxScope.projectId } : {}),
        ...(input.skillForgeClusters ? { clusters: input.skillForgeClusters } : {})
      })
    : [];
  const closeoutLines = closeoutEligible
    ? renderSessionSkillCloseoutLines(facts, { transport: input.transport })
    : [];
  const askLines = input.skillOutcomes && input.skillOutcomes.length > 0 ? [] : [...(input.repairConfirmationLines ?? [])];
  // The correction sentence stays LAST. It is the one verb the agent owns and the line the Stop
  // exists to deliver, and it is pinned as the final line by its own test — so the ask and the
  // inbox line slot in FRONT of it rather than after. W2-C's lines are never rewritten, only
  // re-sequenced around their own terminator, so every byte of its copy is still exactly what its
  // tests pin. Without a report there is no terminator: the ask and the inbox line stand alone.
  const middleLines = [...askLines, ...inboxLines];
  const lines = closeoutLines.length > 0
    ? [...closeoutLines.slice(0, -1), ...middleLines, closeoutLines[closeoutLines.length - 1]!]
    : middleLines;
  if (lines.length === 0) return undefined;
  return {
    loadedSkills: [...loadedSkills],
    howTo: lines.join("\n"),
    lines
  };
}

export interface OpportunisticSkillForgeAggregationResult {
  triggered: boolean;
  reason?: string;
  observationCount: number;
  threshold?: number;
  persisted?: number;
  crossActorRecommendations?: number;
  newestObservationAt?: string;
  newestClusterAt?: string;
  previousNewestClusterAt?: string;
  degraded?: boolean;
  error?: string;
}

// skills.continuous-learning.v1 D7 — opportunistic Skill Forge aggregation at closeout, lifted from
// the CLI hook-stop handler into the shared spine so BOTH the CLI and MCP surfaces trigger it at Stop.
// When >= threshold scoped observations are newer than the newest cluster, re-aggregate them into
// clusters and (P5) emit durable, idempotent cross-actor shared-skill recommendation receipts. The
// threshold is the `skillForge.opportunisticAggregationMinObservations` knob (default 6). The store is
// snapshotted ONCE at entry so this closeout's own observation/cluster (appended later in the spine)
// never counts against the freshness gate — matching the CLI's prior pre-persist cadence snapshot.
// SERAI_TEST_THROW_OPPORTUNISTIC_SKILL_FORGE_AGGREGATE=1 forces the degraded path for tests.
export function runOpportunisticSkillForgeAggregationOnStore(
  store: Pick<HostHookPersistenceStore, "snapshot" | "appendSkillForgeCluster" | "appendReceipt">,
  input: { workspaceId: UUID; projectId?: UUID; actorId: UUID; now?: string; tuning?: HubTuning }
): OpportunisticSkillForgeAggregationResult {
  const now = input.now ?? new Date().toISOString();
  const threshold = Math.max(1, Math.floor(knobNumber("skillForge.opportunisticAggregationMinObservations", input.tuning)));
  const snapshot = store.snapshot();
  const scopedObservations = snapshot.skillForgeObservations
    .filter((observation) =>
      observation.workspaceId === input.workspaceId &&
      (observation.scope === "global" || Boolean(input.projectId && observation.projectId === input.projectId))
    )
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const newestObservation = scopedObservations.at(-1);
  const newestCluster = snapshot.skillForgeClusters
    .filter((cluster) =>
      cluster.workspaceId === input.workspaceId &&
      (cluster.scope === "global" || Boolean(input.projectId && cluster.projectId === input.projectId))
    )
    .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))
    .at(-1);
  if (scopedObservations.length < threshold) {
    return { triggered: false, reason: "below-threshold", observationCount: scopedObservations.length, threshold };
  }
  if (!newestObservation || (newestCluster && newestObservation.createdAt <= newestCluster.updatedAt)) {
    return {
      triggered: false,
      reason: "not-fresh",
      observationCount: scopedObservations.length,
      newestObservationAt: newestObservation?.createdAt,
      newestClusterAt: newestCluster?.updatedAt
    };
  }
  try {
    if (process.env.SERAI_TEST_THROW_OPPORTUNISTIC_SKILL_FORGE_AGGREGATE === "1") {
      throw new Error("forced opportunistic aggregation failure");
    }
    const clusters = aggregateSkillForgeObservations({
      dataset: snapshot,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      now
    });
    for (const cluster of clusters) store.appendSkillForgeCluster(cluster);
    // P5 cross-actor actuation on the closeout spine: N actors converging on one workflow produce ONE
    // durable shared-skill recommendation (verdict:null, no body minted), idempotent per cluster.
    const crossActorRecommendations = emitCrossActorClusterRecommendationsOnStore(store, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      now
    });
    return {
      triggered: true,
      persisted: clusters.length,
      crossActorRecommendations: crossActorRecommendations.length,
      observationCount: scopedObservations.length,
      newestObservationAt: newestObservation.createdAt,
      previousNewestClusterAt: newestCluster?.updatedAt
    };
  } catch (error) {
    return {
      triggered: false,
      degraded: true,
      reason: "aggregation-error",
      error: error instanceof Error ? error.message : String(error),
      observationCount: scopedObservations.length,
      newestObservationAt: newestObservation.createdAt,
      newestClusterAt: newestCluster?.updatedAt
    };
  }
}

/**
 * FU1: whether the non-blocking reminder on this Stop is rendered to the agent. Marking the repair
 * ask as spent on a Stop that renders nothing would drop it unseen, and the audit trail would say
 * "asked" when nothing was shown. Nothing is rendered when:
 * - a claude-code Stop spends the session's block (the block reason renders instead);
 * - Claude Code re-fired the Stop (`stop_hook_active`, carried on the receipt's harness telemetry);
 * - the installed harness hook runs for any other surface: the CLI answers a codex, hermes or
 *   openclaw harness Stop with empty stdout. Harness invocation shows as the harness telemetry on
 *   the receipt or as the turn-boundary deferral only the harness path passes. The explicit
 *   `hub hook-stop --json` and MCP closeouts return the reminder, so they keep the marker;
 * - the caller says so (`closeoutReminderDelivered: false`): the CLI hook path on any surface but
 *   claude-code, where a bare Stop carries no harness telemetry to infer it from (NIT(1)).
 */
function closeoutReminderReachesAgent(
  evaluation: HookEvaluation,
  input: Pick<PersistHostHookEvaluationInput, "surface" | "deferSkillCloseoutUntilWork" | "closeoutReminderDelivered">
): boolean {
  if (input.closeoutReminderDelivered === false) return false;
  if (evaluation.event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY] === CLOSEOUT_ENFORCEMENT_BLOCKED) return false;
  const harness = evaluation.receipt?.metadata?.harness;
  const harnessTelemetry = harness && typeof harness === "object" && !Array.isArray(harness)
    ? harness as Record<string, unknown>
    : undefined;
  if (harnessTelemetry?.stopHookActive === "true") return false;
  const harnessInvoked = harnessTelemetry !== undefined || input.deferSkillCloseoutUntilWork === true;
  if (harnessInvoked && (evaluation.event.surface ?? input.surface) !== "claude-code") return false;
  return true;
}

export function persistHookEvaluationOnHostStore(input: PersistHostHookEvaluationInput): HookEvaluation {
  const { store, evaluation } = input;
  const closeoutMetadata = evaluation.event.metadata?.skillForgeCloseout;
  const explicitNoSkillCloseout =
    evaluation.event.eventName === "Stop" &&
    (evaluation.skillForge?.decision.evidence.explicitNoSkillCloseout === true ||
      (typeof closeoutMetadata === "object" &&
        closeoutMetadata !== null &&
        !Array.isArray(closeoutMetadata) &&
        (closeoutMetadata as Record<string, unknown>).explicitNoSkillCloseout === true));

  // skills.continuous-learning.v1 D7 (shared closeout spine): opportunistic aggregation runs FIRST at
  // Stop, against the store as it enters the closeout — before this event's own receipt/observation/
  // cluster are appended below — so the freshness gate matches the CLI's prior pre-persist cadence.
  // A caller-declared no-skill closeout is an explicit mutation boundary: record that closeout only,
  // without opportunistically aggregating unrelated global history or emitting recommendations.
  if (evaluation.event.eventName === "Stop") {
    evaluation.opportunisticSkillForgeAggregation =
      explicitNoSkillCloseout
        ? { triggered: false, reason: "explicit-no-skill-closeout", observationCount: 0 }
        : runOpportunisticSkillForgeAggregationOnStore(store, {
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            actorId: input.actorId,
            tuning: input.tuning
          });
  }
  // Surface-neutral skill-outcomes reminder (Stop + loaded-but-unrated); transport picks the call form.
  // D9: closeoutEnforcement "off" suppresses it on every surface (this spine is shared by CLI --json,
  // the harness path, and MCP). The snapshot cost is only paid when a reminder would actually fire.
  const loadedNamesForEligibility = [
    ...(input.loadedSkillNames ?? []),
    ...(input.loadedSkillSources ?? []).map((source) => source.name?.trim() || source.slug?.trim()).filter(Boolean)
  ];
  // Resolve persisted session loads for every session-bound Stop. Supabase supplies a capped,
  // complete-flagged session attribution slice so this decision never depends on a large global
  // hydration window; full-snapshot backends keep using their local dataset.
  const boundedAttribution = input.sessionCloseoutSignals?.receiptSessionAttribution;
  // autoskill-0912 S3 review MAJOR-1 — the bounded slice is a SESSION-EVENT cap: `ReceiptSessionAttribution`
  // carries hookEvents / skillForgeObservations / receipts and NO skill families. The ledger load rows
  // and the skill rows that name them come from the local hydration either way (the hook diet
  // hydrates `skill_attribution_events`), and `harness.stampObservedSkillCloseout` already scans the
  // full snapshot — so without this overlay the Stop RECEIPT would see a session's ledger loads while
  // the LINE THE AGENT READS stayed silent about the same session. That is not "detail differs"
  // (loadedCount, linkedFailure): it is the loaded SET differing between two renderers of one scan,
  // which `resolveSessionCloseoutEligibility` exists to prevent. Snapshot is taken at most once.
  let localSnapshot: HubDataset | undefined;
  const snapshotForEligibility = (): HubDataset => (localSnapshot ??= store.snapshot());
  const resolveCloseoutEligibility = (
    dataset: Pick<HubDataset, "hookEvents" | "skillForgeObservations" | "receipts">
  ) => resolveSessionCloseoutEligibility({
        dataset: {
          ...dataset,
          skills: snapshotForEligibility().skills,
          skillAttributionEvents: snapshotForEligibility().skillAttributionEvents
        },
        scope: {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          sessionId: input.sessionId ?? evaluation.event.sessionId,
          actorId: input.actorId,
          surface: input.surface
        },
        payloadLoadedSkillNames: loadedNamesForEligibility,
        genuineSessionEnd: input.genuineSessionEnd
      });
  const boundedEligibility = evaluation.event.eventName === "Stop" && (input.sessionId ?? evaluation.event.sessionId)
    ? resolveCloseoutEligibility(boundedAttribution ?? snapshotForEligibility())
    : undefined;
  // A truncated bounded slice can prove eligibility positively, but it cannot prove the negative:
  // the oldest load/work boundary may be just beyond the cap. Retry the local snapshot for a
  // positive proof; if neither retained view proves eligibility, keep the result unknown and do
  // not stamp an automatic Forge closeout as satisfied.
  const fallbackEligibility = boundedAttribution?.complete === false
    && boundedEligibility !== undefined
    && boundedEligibility.eligible !== true
    ? resolveCloseoutEligibility(snapshotForEligibility())
    : undefined;
  const closeoutEligibility = boundedAttribution?.complete === false
    ? boundedEligibility?.eligible === true
      ? boundedEligibility
      : fallbackEligibility?.eligible === true
        ? fallbackEligibility
        : undefined
    : boundedEligibility;
  const turnBoundaryEligible = input.deferSkillCloseoutUntilWork === true
    ? closeoutEligibility?.eligible ?? boundedAttribution?.complete !== false
    : true;
  // Once-per-session debt, not once-per-Stop: a session that already recorded rated outcomes or a
  // satisfied closeout marker owes nothing, so later turn-boundary Stops must not re-fire the
  // reminder. Prefer the caller's bounded signals (authoritative on Supabase, where the local
  // snapshot may not hydrate outcome events); fall back to a same-session snapshot scan mirroring
  // resolveCloseoutBlockDecision's rated/satisfied checks.
  const reminderSessionId = input.sessionId ?? evaluation.event.sessionId;
  const sessionCloseoutAlreadySatisfied = evaluation.event.eventName === "Stop" &&
    reminderSessionId !== undefined &&
    (
      (input.sessionCloseoutSignals?.authoritative === true && sessionCloseoutSatisfied(input.sessionCloseoutSignals)) ||
      sessionCloseoutSatisfied(resolveSessionCloseoutEvidence(store.snapshot(), {
        workspaceId: input.workspaceId,
        sessionId: reminderSessionId,
        projectId: input.projectId
      }))
    );
  // FU1 (wave-vq-0924): at most one optional verdict ask per (session, skill), for a skill the
  // gardener repaired and awaits ratings on, made at the first Stop where this closeout's scan shows
  // governed work after its load. Read off the same scan the report renders from; the marker below
  // spends a skill's ask only when its line actually reaches the agent.
  // Review G1: every installed hook is a fresh process, and on the local mirror a peer Stop's marker
  // sits in the pending outbox or the drain sidecar until the daemon re-persists the snapshot. A
  // store with a point read must therefore prove it looked everywhere (`repairAskEvidenceComplete`),
  // or the ask is withheld: asking twice costs the agent a model turn per Stop, not asking costs a
  // rating that the next session can still give.
  const storeHasCloseoutPointRead =
    typeof (store as { readSessionCloseoutSignals?: unknown }).readSessionCloseoutSignals === "function";
  const repairAskEvidenceReliable = !storeHasCloseoutPointRead ||
    input.sessionCloseoutSignals?.repairAskEvidenceComplete === true;
  const repairConfirmationAsks = evaluation.event.eventName === "Stop" &&
    repairAskEvidenceReliable &&
    closeoutEligibility?.eligible === true &&
    closeoutEligibility.facts.length > 0
    ? resolveSkillRepairConfirmationAsks({
        facts: closeoutEligibility.facts,
        skills: snapshotForEligibility().skills,
        skillImprovements: snapshotForEligibility().skillImprovements ?? [],
        skillOutcomeEvents: snapshotForEligibility().skillOutcomeEvents,
        skillAttributionEvents: snapshotForEligibility().skillAttributionEvents ?? [],
        priorHookEvents: [...(boundedAttribution?.hookEvents ?? []), ...snapshotForEligibility().hookEvents],
        alreadyAskedSlugs: input.sessionCloseoutSignals?.repairAskedSlugs ?? [],
        // B-SKILLEV-ASK-CAP: stop asking this actor after two ignored asks about the same repair.
        actorId: input.actorId,
        skillUsage: snapshotForEligibility().skillUsage,
        scope: {
          workspaceId: input.workspaceId,
          ...(input.projectId ? { projectId: input.projectId } : {}),
          ...(reminderSessionId ? { sessionId: reminderSessionId } : {})
        }
      })
    : [];
  const renderedRepairAsks = repairConfirmationAsks.flatMap((ask) => {
    const [line] = renderSkillRepairConfirmationLines(ask.slug, { transport: input.transport ?? "cli" });
    return line ? [{ slug: ask.slug, line }] : [];
  });
  const repairConfirmationLines = renderedRepairAsks.map((ask) => ask.line);
  const skillOutcomesReminder = skillOutcomesReminderForCloseout({
    eventName: evaluation.event.eventName,
        // Native Claude Code Stop payloads and direct session-bound hook-stop
        // calls carry no loaded-skill field. Reuse the session-exact scan that
        // already found the stored loads instead of silently dropping the reminder.
        loadedSkillNames: closeoutEligibility?.loadedSkills ?? input.loadedSkillNames,
        loadedSkillSources: closeoutEligibility ? undefined : input.loadedSkillSources,
        skillOutcomes: input.skillOutcomes,
        transport: input.transport ?? "cli",
        sessionId: input.sessionId ?? evaluation.event.sessionId,
        // The same facts the observed stamp recorded on this Stop's receipt — one scan, one story.
        ...(closeoutEligibility?.facts?.length ? { facts: closeoutEligibility.facts } : {}),
        // §13 N23 — the cluster inbox finally gets a reader. Read-only: the rows and the clusters
        // come off the same snapshot the rest of this closeout reads, and the renderer returns
        // strings. Nothing on this path appends an observation, an outcome, or an attribution row.
        ...(() => {
          const snapshot = store.snapshot();
          return {
            inboxScope: {
              workspaceId: input.workspaceId,
              ...(input.projectId ? { projectId: input.projectId } : {})
            },
            skillImprovements: snapshot.skillImprovements ?? [],
            skillForgeClusters: snapshot.skillForgeClusters ?? []
          };
        })(),
    suppressCloseoutReport: !(turnBoundaryEligible && !sessionCloseoutAlreadySatisfied),
    ...(repairConfirmationLines.length > 0 ? { repairConfirmationLines } : {})
  });
  // B-SKILLEV-ASK-CAP: one usage-metadata ask entry per delivered ask — the durable, cross-session
  // half of the cap (the hook-event marker above only bounds one session, and the hook window holds a
  // Stop for hours). Written with this Stop's closeout unit, below.
  const repairAskUsageRecords: SkillUsageRecord[] = [];
  if (
    skillOutcomesReminder &&
    resolveSkillCloseoutEnforcementMode(store.snapshot(), evaluation.event.workspaceId) !== "off"
  ) {
    evaluation.skillOutcomesReminder = skillOutcomesReminder;
    const askedSlugs = renderedRepairAsks
      .filter((ask) => skillOutcomesReminder.lines?.includes(ask.line))
      .map((ask) => ask.slug);
    if (askedSlugs.length > 0 && closeoutReminderReachesAgent(evaluation, input)) {
      evaluation.event.metadata = {
        ...(evaluation.event.metadata ?? {}),
        [SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY]: askedSlugs
      };
      if (reminderSessionId) {
        const dataset = snapshotForEligibility();
        const repairKeys = awaitingRepairConfirmationKeys(dataset.skillImprovements ?? [], {
          workspaceId: input.workspaceId,
          ...(input.projectId ? { projectId: input.projectId } : {})
        });
        for (const ask of repairConfirmationAsks) {
          if (!askedSlugs.includes(ask.slug)) continue;
          const skill = dataset.skills.find((item) => item.id === ask.skillId);
          const repairKey = repairKeys.get(ask.skillId);
          if (!skill || !repairKey) continue;
          repairAskUsageRecords.push(planSkillRepairAskUsage({
            dataset,
            skill,
            actorId: input.actorId,
            sessionId: reminderSessionId,
            repairKey,
            now: evaluation.event.createdAt,
            base: evaluation.skillOutcomeSummary?.records.find((record) => record.skillId === ask.skillId)
          }));
        }
      }
    }
  }

  // HUBREV-P7 loud line: a session whose hook records carry `harnessConfigWrite` says so at its
  // closeout, in one plain line of counts and path classes (never a path or content). Read from
  // every view of this session's events the closeout already holds; stamped on the Stop event so
  // each closeout renderer (and the stored record) carries the same sentence.
  if (evaluation.event.eventName === "Stop" && reminderSessionId !== undefined) {
    const harnessConfigWriteNotice = renderHarnessConfigWriteNotice(
      [
        ...(boundedAttribution?.hookEvents ?? []),
        ...(input.sessionCloseoutOverlay?.hookEvents ?? []),
        ...snapshotForEligibility().hookEvents
      ],
      { workspaceId: input.workspaceId, sessionId: reminderSessionId }
    );
    if (harnessConfigWriteNotice) {
      evaluation.event.metadata = { ...(evaluation.event.metadata ?? {}), harnessConfigWriteNotice };
    }
  }

  // Shared by CLI, harness, and MCP closeouts. Overlay-only applied counts still exist on the
  // evaluation after their durable outcome rows are stripped. Never overwrite a blocked event.
  // A turn-boundary Stop that merely observed a preload is not a genuine closeout yet. Preserve
  // explicit outcome satisfaction, but do not let its automatically-evaluated forge action pay the
  // debt before later work makes the mandatory rating/forge checkpoint eligible.
  stampSatisfiedCloseoutMarker(evaluation, {
    allowForgeCloseout: input.deferSkillCloseoutUntilWork !== true || turnBoundaryEligible
  });

  const contextArtifacts = evaluation.contextArtifacts ?? evaluation.context;
  if (contextArtifacts) persistContextArtifacts(store, contextArtifacts);
  const usedCitationIds = evaluation.event.metadata?.usedCitationIds;
  const retrievalReceiptId = evaluation.event.metadata?.retrievalReceiptId;
  if (Array.isArray(usedCitationIds) && typeof retrievalReceiptId === "string") {
    try {
      const contextCitationUse = recordContextCitationUse(store as ContextCitationUseStore, {
        workspaceId: input.workspaceId,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        retrievalReceiptId,
        citationIds: usedCitationIds.filter((id): id is string => typeof id === "string"),
        usedAt: evaluation.event.createdAt
      });
      evaluation.event.metadata = { ...evaluation.event.metadata, contextCitationUse };
    } catch (error) {
      // Lifecycle hooks remain fail-open for telemetry. The exact receipt/citations stay on the
      // event so a later repair can replay them without inventing attribution.
      evaluation.event.metadata = {
        ...evaluation.event.metadata,
        contextCitationUse: {
          status: "degraded",
          error: error instanceof Error ? error.message : String(error)
        }
      };
    }
  }
  if (evaluation.policyDecisionEvent) evaluation.policyDecisionEvent = store.appendPolicyDecisionEvent(evaluation.policyDecisionEvent);
  const recommendationCluster = evaluation.skillForge && !explicitNoSkillCloseout
    ? materializeSkillForgeRecommendationCluster(evaluation.skillForge)
    : undefined;
  const atomicCloseout = evaluation.event.eventName === "Stop" &&
    evaluation.receipt !== undefined &&
    store.appendHookCloseoutAtomic !== undefined;
  const createForgeActionEvent = () => evaluation.skillForge
    ? createSkillForgeEvaluationActionEvent(store.snapshot(), evaluation.skillForge)
    : undefined;
  // A keyed closeout re-mints it once the receipt it cites is settled (see below).
  const forgeActionEvent = createForgeActionEvent();
  persistSkillReflectionLane(input);

  // DEC0924-C-NEW-2: the observed closeout's labeled evidence rows ride the same unit as the
  // closeout receipt they cite, after any verdict rows (which always win over them).
  // LOAD-REGRESSION-0925 F2: a lagging store (the local hook mirror) writes them only when the
  // evaluation proved it read this session's rows everywhere they can sit. Any caller that evaluated
  // without the overlay, or with an incomplete one, writes none — the G1 fail-closed rule.
  if (
    evaluation.observedSkillEvidence &&
    storeHasLaggingSessionCloseoutView(store) &&
    evaluation.observedSkillEvidenceCoverage !== "complete"
  ) {
    evaluation.observedSkillEvidence = undefined;
  }
  const observedSkillEvidence = evaluation.observedSkillEvidence ?? [];
  // The closeout unit's usage rows: the outcome summary's, with a repair-ask entry folded into the
  // record of the same skill (the ask record was planned from it), then the other ask records.
  const askUsageBySkill = new Map(repairAskUsageRecords.map((record) => [record.skillId, record]));
  const summaryUsage = evaluation.skillOutcomeSummary?.records ?? [];
  const closeoutSkillUsage = [
    ...summaryUsage.map((record) => askUsageBySkill.get(record.skillId) ?? record),
    ...repairAskUsageRecords.filter((record) => !summaryUsage.some((summary) => summary.skillId === record.skillId))
  ];

  // CD-32 on a store without the atomic closeout (in-memory, JSONL, mirror, SQLite). A KEYED closeout
  // (a stable closeout id, with or without a declared verdict) can be retried after an attempt that stored its
  // receipt and then died partway through the rest — each row is its own append there. The unit is
  // therefore replay-idempotent per row, not all-or-nothing:
  //   - every row has a replay-stable identity: the receipt id derives from the closeout key, and a
  //     retry re-evaluates as the first attempt did (harness.ts `replayableCloseout`), so ratings,
  //     evidence, the forge action and the observations re-derive with the same ids and bytes;
  //   - a retry that finds the stored receipt writes only the rows the store does not hold yet (an
  //     already-counted rating never reaches `skillOutcomeSummary.records`, see usage.ts);
  //   - the hook event is the completion marker, written LAST — after the closeout's observations —
  //     so a closeout whose event exists is complete, and the CLI may treat it as replayed.
  const keyedCloseout = !atomicCloseout && Boolean(evaluation.receipt?.idempotencyKey);
  // B-C3-CLOSEOUT-TAIL-REPLAY: the CLI treats a keyed closeout whose hook event exists as complete,
  // so on a store without the atomic closeout (in-memory, JSONL, mirror) the hint outcomes, native
  // loads and offer rows of a keyed Stop are written BEFORE that marker — a retry after a partial
  // attempt then repairs them. Bounded to exactly that case: every other event, and every backend
  // with the atomic closeout, writes its hook event first as before. The run annotation is never
  // part of the tail (see recordHookRunEvent).
  const tailBeforeMarker = keyedCloseout &&
    evaluation.event.eventName === "Stop" &&
    store.appendHookCloseoutAtomic === undefined;
  let replayedCloseout = false;
  let closeoutObservationsPersisted = false;
  const persistCloseoutObservations = (): void => {
    closeoutObservationsPersisted = true;
    const held = replayedCloseout ? store.snapshot() : undefined;
    const closeoutReceiptId = evaluation.receipt?.id;
    const missing = (observation: SkillForgeObservation): boolean =>
      !held || !closeoutReceiptId || !closeoutObservationHeld(held, observation, closeoutReceiptId);
    // Outcome corrections use the store's canonical observation-ingest path exactly once. They are
    // deliberately outside the closeout planner snapshot and the current atomic RPC contract: only
    // the repository response can establish admission/coalescing and accepted projection metadata.
    for (const observation of evaluation.skillOutcomeSummary?.observations ?? []) {
      if (missing(observation)) store.appendSkillForgeObservation(observation);
    }
    if (evaluation.skillForgeObservation && missing(evaluation.skillForgeObservation)) {
      if (input.onSkillForgeObservation) input.onSkillForgeObservation(evaluation.skillForgeObservation);
      else store.appendSkillForgeObservation(evaluation.skillForgeObservation);
    }
  };
  const persistAncillaryEffects = (): void => {
    persistSkillHintOutcomes(input);
    // After the offer path, deliberately: it re-reads the store, so an offered-AND-loaded slug keeps
    // the offer-path row and is not minted twice.
    const nativeSkillLoads = persistNativeSkillLoads(input);
    // Observable rather than discarded: the counts are the offer→load denominator W2 needs, and a
    // silent `unresolvedNativeLoads` is how "my skill never got recorded" stays invisible.
    // Stamped on the evaluation the caller inspects (CLI/MCP `--json`). A keyed local closeout
    // stamps it before its hook row is appended. Everywhere else the row was already appended, so
    // this is NOT a second durable write — on the in-memory/JSONL stores the appended row is the
    // same object and therefore carries it; on Supabase it stays in-process.
    // Written only when there was something to say, so no existing event shape changes.
    if (
      nativeSkillLoads.minted.length > 0 ||
      nativeSkillLoads.alreadyRecorded > 0 ||
      nativeSkillLoads.unresolvedNativeLoads > 0
    ) {
      evaluation.event.metadata = {
        ...(evaluation.event.metadata ?? {}),
        nativeSkillLoads: {
          minted: nativeSkillLoads.minted.map((entry) => entry.slug),
          alreadyRecorded: nativeSkillLoads.alreadyRecorded,
          unresolved: nativeSkillLoads.unresolvedNativeLoads
        }
      };
    }
    persistSkillOfferLedgerEvents(input);
  };
  // run_events.hook_event_id is an immediate foreign key to hook_events(id), and the mirror outbox
  // replays calls in the order they were made: the run annotation always FOLLOWS its hook event,
  // on every backend and for every event.
  const recordHookRunEvent = (): void => {
    if (input.runId) {
      const runEventType = runEventTypeForHookEvaluation(evaluation);
      if (runEventType) {
        store.recordRunEvent({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          runId: input.runId,
          actorId: input.actorId,
          surface: input.surface,
          sessionId: input.sessionId,
          eventType: runEventType,
          status: evaluation.decision === "needs_approval" ? "waiting_approval" : evaluation.decision === "block" ? "blocked" : undefined,
          title: `${evaluation.event.eventName}: ${evaluation.reason}`,
          toolName: input.toolName,
          receiptId: evaluation.receipt?.id,
          approvalId: evaluation.event.approvalId,
          policyDecisionEventId: evaluation.policyDecisionEvent?.id,
          hookEventId: evaluation.event.id,
          contextSnapshotId: evaluation.contextSnapshotId,
          contractHash: evaluation.contractHash,
          stateHash: evaluation.stateHash,
          safePayload: {
            eventName: evaluation.event.eventName,
            decision: evaluation.decision,
            reason: evaluation.reason
          },
          idempotencyKey: `${evaluation.event.id}:${runEventType}`
        });
      }
    }
  };
  const persistCloseoutUnit = (): void => {
    if (evaluation.receipt) {
      const evaluatedReceiptId = evaluation.receipt.id;
      const stored = keyedCloseout ? storedKeyedCloseoutReceipt(store.snapshot(), evaluation.receipt) : undefined;
      evaluation.receipt = stored ?? store.appendReceipt(evaluation.receipt);
      if (keyedCloseout && (stored || evaluation.receipt.id !== evaluatedReceiptId)) {
        replayedCloseout = true;
        // The derived id makes the stored receipt THIS receipt. A store that deduped onto another id
        // (no derived-id receipt does) still gets its event and Forge rows pointed at the row that
        // exists, as before.
        if (evaluation.receipt.id !== evaluatedReceiptId) {
          rebindReplayedCloseoutReceipt(evaluation, evaluatedReceiptId, evaluation.receipt);
        }
      }
    }
    const held = replayedCloseout ? store.snapshot() : undefined;
    const unitForgeActionEvent = keyedCloseout ? createForgeActionEvent() : forgeActionEvent;
    if (recommendationCluster && !held?.skillForgeClusters.some((cluster) => cluster.id === recommendationCluster.id)) {
      store.appendSkillForgeCluster(recommendationCluster);
    }
    for (const record of closeoutSkillUsage) {
      store.appendSkillUsage(record, { forcePersist: true });
    }
    if (evaluation.skillOutcomeSummary) {
      for (const event of evaluation.skillOutcomeSummary.events) {
        if (held?.skillOutcomeEvents.some((heldEvent) => heldEvent.id === event.id)) continue;
        store.appendSkillOutcomeEvent(event);
      }
      for (const event of evaluation.skillOutcomeSummary.attributionEvents) {
        if (held && attributionEventHeld(held, event)) continue;
        store.appendSkillAttributionEvent(event);
      }
    }
    for (const event of observedSkillEvidence) {
      if (held && attributionEventHeld(held, event)) continue;
      store.appendSkillAttributionEvent(event);
    }
    if (
      unitForgeActionEvent &&
      !held?.forgeActionEvents.some((event) => event.decisionKey === unitForgeActionEvent.decisionKey)
    ) {
      store.appendForgeActionEvent(unitForgeActionEvent, { forcePersist: true });
    }
    if (keyedCloseout) persistCloseoutObservations();
    if (tailBeforeMarker) persistAncillaryEffects();
    try {
      store.appendHookEvent(evaluation.event);
    } catch (error) {
      // Local stores cannot commit the evaluated receipt and its hook event atomically. If the
      // receipt landed but the event did not, the stored receipt alone reads as a complete
      // decision, so leave a failed correction receipt beside it naming the incomplete receipt.
      // It records only that persistence failed: whether the caller then denies depends on its
      // posture, which this layer does not know. Diagnostic fields are static (backend errors and
      // hook input may hold secrets), and the caller always sees the original failure. A keyed
      // closeout is excluded: its retry re-derives the same receipt and writes the missing marker
      // (CD-32), so its receipt is not left incomplete and the retry must add nothing else.
      if (!atomicCloseout && !keyedCloseout && evaluation.receipt) {
        try {
          store.appendReceipt(createReceipt({
            workspaceId: input.workspaceId,
            ...(input.projectId ? { projectId: input.projectId } : {}),
            actorId: input.actorId,
            sessionId: input.sessionId,
            toolName: "hub_hook_closeout_event_persistence",
            riskLevel: "write",
            status: "failed",
            completedAt: new Date().toISOString(),
            input: { operation: "persist_hook_closeout_event" },
            metadata: {
              auditDowngrade: true,
              incompleteReceiptId: evaluation.receipt.id,
              reason: "The hook event for this receipt was not persisted."
            }
          }));
        } catch {
          // The ledger itself is failing; the original failure below is the one to surface.
        }
      }
      throw error;
    }
  };

  if (atomicCloseout && evaluation.receipt && store.appendHookCloseoutAtomic) {
    const checkpointIdempotency = hookCloseoutCheckpointIdempotency(evaluation.event);
    evaluation.receipt.idempotencyKey = checkpointIdempotency;
    store.appendHookCloseoutAtomic({
      checkpointIdempotency,
      receipt: evaluation.receipt,
      skillUsage: closeoutSkillUsage,
      skillOutcomeEvents: evaluation.skillOutcomeSummary?.events ?? [],
      skillAttributionEvents: [...(evaluation.skillOutcomeSummary?.attributionEvents ?? []), ...observedSkillEvidence],
      skillForgeClusters: recommendationCluster ? [recommendationCluster] : [],
      forgeActionEvents: forgeActionEvent ? [forgeActionEvent] : [],
      hookEvent: evaluation.event
    }, persistCloseoutUnit);
  } else {
    persistCloseoutUnit();
  }
  // Outcome corrections of every other closeout: see persistCloseoutObservations.
  if (!closeoutObservationsPersisted) {
    for (const observation of evaluation.skillOutcomeSummary?.observations ?? []) {
      store.appendSkillForgeObservation(observation);
    }
  }
  // Every event but a keyed local closeout keeps the order it always had: hook event first, then
  // its side writes (on the atomic backend they stay outside the frozen RPC unit).
  if (!tailBeforeMarker) persistAncillaryEffects();
  recordHookRunEvent();

  // A keyed closeout wrote its Forge observation inside its unit, before its completion marker.
  if (evaluation.skillForgeObservation && !closeoutObservationsPersisted) {
    if (input.onSkillForgeObservation) input.onSkillForgeObservation(evaluation.skillForgeObservation);
    else store.appendSkillForgeObservation(evaluation.skillForgeObservation);
  }

  if (input.materializeWarRoom && evaluation.warRoomLiveItemDescriptor && input.projectId && store.emitWarRoomEvent) {
    const descriptor = evaluation.warRoomLiveItemDescriptor;
    const eventName = evaluation.event.eventName;
    // Only `subagentSessionId` names the CHILD: `fanOutGroupId` is a label siblings share, and the
    // installed hook commands pass neither. The two keyings below differ for that reason.
    //
    // Identified child: the key is `${liveItemId}:${eventName}`, so Start and Stop are two audit
    // events on ONE row. The old `${group}:${child}:subagent` key was shared by both, so a Stop
    // deduped against its own Start and the row never left `running`, and one child id under two
    // parents collided. The row id hashes the child's scope identity but NOT the group label, so a
    // Start and Stop that disagree on the label still land on one row.
    //
    // Anonymous child (the installed-hook default): keep main's session-shared key and minted row.
    // Without a child id a Stop cannot tell which sibling finished; per-event keys would turn N
    // Start/Stop pairs into 2N rows (N stuck `running`). Resolving an anonymous Stop to a running
    // sibling is deferred with the rest of GPF A4, as is a Supabase insert-only Start.
    const childSessionId = descriptor.subagentSessionId;
    const liveItemId = childSessionId
      ? deterministicUuid(`subagent:${sha256({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          surface: input.surface,
          parentSessionId: input.sessionId ?? null,
          subagentSessionId: childSessionId
        })}`)
      : undefined;
    // A Start that arrives after its child's Stop keeps the terminal row rather than regressing it to
    // `running`. REACH: this (like `buildWorkflowLiveItem` preserving `startedAt`) only holds where the
    // Stop's row is in THIS process's snapshot: JSONL/in-memory, MCP (its diet hydrates execution) and
    // a republished CLI mirror. The CLI subagent hook diets do not select `executionControl`, so on a
    // direct Supabase refresh `workflowLiveItems` is empty here: a late Start upserts `running` over
    // the terminal row, and a Stop's upsert overwrites the Start row's `started_at`. The real fix is
    // the deferred Supabase insert-only Start / started_at-preserving Stop.
    const existing = liveItemId
      ? store.snapshot().workflowLiveItems.find((item) =>
          item.id === liveItemId && item.workspaceId === input.workspaceId && item.projectId === input.projectId)
      : undefined;
    const lateStart = eventName === "SubagentStart" && existing !== undefined && isTerminalLiveStatus(existing.status);
    store.emitWarRoomEvent({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      eventType: "workflow_state_changed",
      surface: input.surface,
      actorId: input.actorId,
      sessionId: input.sessionId,
      title: descriptor.title,
      safePayload: descriptor.safeSummary,
      liveItem: {
        ...(liveItemId ? { id: liveItemId } : {}),
        kind: descriptor.kind,
        status: lateStart ? existing.status : descriptor.status,
        title: lateStart ? existing.title : descriptor.title,
        safeSummary: lateStart ? existing.safeSummary : descriptor.safeSummary,
        fanOutGroupId: descriptor.fanOutGroupId
      },
      idempotencyKey: liveItemId
        ? `${liveItemId}:${eventName}`
        : `${descriptor.fanOutGroupId ?? "nogroup"}:${input.sessionId ?? "nosession"}:subagent`
    });
  }

  return evaluation;
}
