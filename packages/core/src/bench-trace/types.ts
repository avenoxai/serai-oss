import type { AgentSurface, HookDecision, HookEventName, RetrievalSourceKind, UUID } from "../types/index.js";

// Bench-trace contract (hub-bench B2) — docs/architecture/adr-hub-bench-v1.md §4.
// Principle: if a hub decision is not logged replayably, it cannot be benchmarked.
// Traces carry refs + hashes + score features, NEVER resource bodies; the
// content-addressed stores remain the single source of content.

/**
 * The five capture families of B2. The 33 instrumentable decision points from the
 * R1 map fold into these: per-section frame decisions (purpose diet, include
 * sections, budget trim) ride the `frame.compile` manifest; retrieval arms
 * ride `retrieval.rank` with an `arm` discriminator.
 */
export type BenchTraceDecisionKind =
  | "retrieval.rank"
  | "frame.compile"
  | "hints.skills"
  | "hints.tools"
  | "hook.decision"
  | "context.output"
  | "context.contribution";

/** Cross-kind input references — everything replay needs to re-anchor state. */
export interface BenchTraceInputsRef {
  stateHash?: string;
  contractHash?: string;
  contextSnapshotId?: string;
  queryHash?: string;
  goalId?: UUID;
  goalVersion?: number;
  intentHash?: string;
  /** Hash of the effective knob values consumed at the decision boundary. */
  tuningContentHash?: string;
}

/** One ranked candidate with every score component that fed its final position.
 * Captured for ALL candidates (selected and dropped) — the dropped half is what
 * existing telemetry loses and what counterfactual replay needs most. */
export interface BenchRankedCandidate {
  recordId: string;
  sourceKind: RetrievalSourceKind;
  sourceId: string;
  lexicalRank?: number;
  semanticRank?: number;
  lexicalScore: number;
  semanticScore: number;
  exactMatch: boolean;
  fusedScore: number;
  /** Recency/usage-free relevance before multiplicative boosts. */
  baseScore?: number;
  linkBoost?: number;
  usageBoost?: number;
  recencyPercentile?: number;
  ageDays?: number;
  redactedForEmbedding?: boolean;
  finalScore: number;
  /** Wire-token estimate the budget-select walk consumed — required to replay selection. */
  estimatedTokens?: number;
  selected: boolean;
  /** Why a non-selected candidate fell out: "budget-truncated" | "below-floor" | "scope-filtered" | ... */
  dropReason?: string;
  /** Stable selection-contract rejection reason when a policy gate, rather than a budget, rejects it. */
  rejectReason?: "below-floor" | "zero-evidence" | "explicitly-superseded";
}

export interface BenchRetrievalRankPayload {
  kind: "retrieval.rank";
  arm: "in-memory" | "sql" | "local_vector_cache";
  queryHash: string;
  cacheStatus?: "hit" | "miss" | "bypass";
  cacheKey?: string;
  budgetTier?: string;
  maxItems?: number;
  /** Token budget the selection walk enforced, when token-bounded. */
  tokenBudget?: number;
  sourceWeights: Partial<Record<RetrievalSourceKind, number>>;
  pureSemantic: boolean;
  exactMatch: boolean;
  appliedResourceLinkCount: number;
  candidates: BenchRankedCandidate[];
  retrievalReceiptId?: UUID;
}

/** Per-collection manifest: mirrors the frame's existing collectionState shape
 * (returned ids + head hash) — trace-by-reference, no bodies. */
export interface BenchCollectionManifest {
  name: string;
  returnedIds: string[];
  head: string;
  total: number;
  returned: number;
  truncated: boolean;
  limit: number;
}

export interface BenchFrameCompilePayload {
  kind: "frame.compile";
  framePurpose?: string;
  lifecycle?: string;
  eventName?: string;
  /** Small deterministic compile options only (limits, flags, explicit caps). */
  options: Record<string, unknown>;
  contractHash: string;
  stateHash: string;
  contextSnapshotId: string;
  contextRenderId?: string;
  retrievalReceiptId?: UUID;
  collections: BenchCollectionManifest[];
  collectionRelevance?: Partial<Record<RetrievalSourceKind, {
    slotCount: number;
    floorRejections: number;
    abstained: boolean;
    judge: { used: boolean; sufficient: boolean; cacheHit: boolean } | null;
    entityAnchorHits: number;
  }>>;
  resourceVersionHeads?: Record<string, string>;
  /** bySection must decompose total (replay pins Σ(bySection) ≈ total). */
  estimatedTokens?: { total?: number; bySection?: Record<string, number> };
  /** Token cost of retrieval items the budget trim removed — dropped cost, never part of total. */
  trimmedRetrievalTokens?: number;
  overBudget?: boolean;
  droppedSections?: string[];
  renderedFrameHash?: string;
}

/** One hint candidate with its score decomposition — skill and tool hints share
 * the shape; unused components stay undefined. */
export interface BenchHintCandidate {
  id: string;
  /** Functional identifier (skill slug / tool name) — never description text. */
  ref: string;
  taskScore?: number;
  intentScore?: number;
  goalBoost?: number;
  /** Raw semantic retrieval score for the candidate (skill/tool). */
  retrievalScore?: number;
  /** Normalized + boosted retrieval component actually folded into rawRelevance — the signal
   * that decides a skill hint's "retrieval-match" why. Skill hints carry both; see
   * context/skill-hints.ts selectSkillHintCandidatesDetailed. */
  retrievalWeight?: number;
  riskPenalty?: number;
  conflictPenalty?: number;
  effectivenessScore?: number;
  indexPenalty?: number;
  totalScore: number;
  why?: string;
  selected: boolean;
  rejectReason?: string;
}

export interface BenchHintsPayload {
  kind: "hints.skills" | "hints.tools";
  limit: number;
  floor?: number;
  candidates: BenchHintCandidate[];
}

export interface BenchHookDecisionPayload {
  kind: "hook.decision";
  eventName: HookEventName;
  toolName?: string;
  /** sha256 of the sanitized input envelope. Raw toolInput/toolOutput NEVER appear
   * in a trace — hashes only; bodies stay behind the encrypted-payload store. */
  inputEnvelopeHash: string;
  toolInputHash?: string;
  toolOutputHash?: string;
  decision: HookDecision;
  reason: string;
  requiredAction?: string;
  /** Which evaluation branch produced the decision (small stable label, e.g.
   * "pretool.policy-block", "stop.closeout", "userprompt.liveness"). */
  branch: string;
  harnessProfileId?: UUID;
  policyBundleRefs?: string[];
  trustPresetIds?: UUID[];
  approvalId?: UUID;
  receiptId?: UUID;
  hookEventId?: UUID;
}

/**
 * Delivered hub output (token-accounting-coverage.md Option B). Measures the EXACT
 * serialized payload the agent receives at the surface choke point — agent-neutral
 * across wide bootstrap (`session-start`) and narrow pull (`document-context`,
 * `skill-get`, `mem0-search`, cached `context-frame`). Prices the U denominator on
 * what crossed the wire, not on which internal decision produced it; this closes the
 * narrow-pull blind spot (no `frame.compile`/`retrieval.rank` trace → U under-priced
 * to ~0) and the compact-card over-count (trace records the full frame, agent gets
 * the small card). `outputBytes` is the multiplier-free, ungameable truth.
 */
export interface BenchContextOutputPayload {
  kind: "context.output";
  /** The hub command variant that produced this delivery (e.g. "session-start", "document-context"). */
  command: string;
  outputKind:
    | "session-start"
    | "context-frame"
    | "context-bundle"
    | "document"
    | "memory"
    | "fact"
    | "skill"
    | "load"
    | "mcp-manifest"
    | "other-hub-content";
  /** sha256 of the exact serialized stdout string — the cached/uncached dedup key for U. */
  outputHash: string;
  /** Byte length (UTF-8) of the delivered payload — multiplier-free, optimizer-immune. */
  outputBytes: number;
  /** Bounded evidence stages at the named final application boundary; never model receipt. */
  delivery?: import("../context/delivery.js").ContextDeliveryCapture;
  /** Model-token estimate of the delivered payload; `total` is what U prices. */
  estimatedTokens: { total: number; bySection?: Record<string, number> };
  /** Exact final-emission R. Null only for legacy/non-finalized context.output rows. */
  rawTokens?: number | null;
  emissionId?: string;
  profileId?: string;
  contextEpoch?: string;
  measurementContract?: BenchEmissionMeasurementContract;
  correlation?: BenchEmissionCorrelation;
  accounting?: BenchEmissionAccounting;
  coverage?: BenchEmissionCoverage;
  channels?: BenchEmissionChannelMeasurement[];
  providerUsage?: BenchProviderUsageEvidence;
  refs?: {
    contextSnapshotId?: string;
    retrievalReceiptId?: string;
    documentIds?: string[];
    skillIds?: string[];
  };
  cacheStatus?: "hit" | "miss" | "bypass";
}

export interface BenchEmissionMeasurementContract {
  schemaVersion: number;
  unit: "R";
  encoding: string;
  tokenizerLibrary: string;
  tokenizerLibraryVersion: string | null;
  requiredTokenizerLibraryVersion: string;
  exactness: "exact";
}

export interface BenchEmissionCorrelation {
  emissionId: string;
  hookEventId?: UUID;
  turnId?: string;
  inferenceId?: string;
  receiptId?: UUID;
  traceId?: string;
  spanId?: string;
}

export interface BenchEmissionAccounting {
  mandatoryR: number;
  optionalR: number;
  recoveryR: number;
  wrapperR: number;
  boundaryCorrectionR: number;
  finalR: number;
  residualR: 0;
}

export interface BenchEmissionCoverage {
  expectedProducers: string[];
  observedProducers: string[];
  missingProducers: string[];
  instrumentationComplete: boolean;
  eventWindowComplete: boolean;
  hostProjection: "complete" | "uncertain";
  unsupportedVisibleBlocks: number;
}

export interface BenchEmissionChannelMeasurement {
  channel: string;
  outputHash: string;
  outputBytes: number;
  rawTokens: number;
  modelVisible: boolean;
}

/** Provider unit P stays distinct from exact emitted R and attaches by inference correlation only. */
export interface BenchProviderUsageEvidence {
  unit: "P";
  correlatedInferenceId: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface BenchContextContributionPayload {
  kind: "context.contribution";
  emissionId: string;
  profileId: string;
  contextEpoch: string;
  contributionId: string;
  contributionKind: string;
  producer: string;
  channel: string;
  sourceRefHash: string;
  sourceVersionHash?: string;
  sourceHash: string;
  artifactHash?: string;
  deliveredHash?: string;
  disposition: "ineligible" | "duplicate" | "selected" | "degraded" | "dropped";
  variantId?: string;
  survivingEntryIds: string[];
  dropReason?: "ineligible" | "context-epoch-mismatch" | "same-epoch-duplicate" | "budget-exceeded";
  recovery?: { kind: string; routeHash: string; sourceRefHash?: string };
  outputBytes: number;
  rawTokens: number;
  budgetDeltaR: number;
  cacheClass: "stable" | "session" | "volatile" | "unknown";
  repeatContent: boolean;
  cacheEligibility: "eligible" | "ineligible" | "unknown";
  /** Provider-observed only; local repeat hashes never set this to hit. */
  observedCache: "hit" | "miss" | "write" | "unknown";
  operationTimingMs: number;
  coverageComplete: boolean;
}

export type BenchTracePayload =
  | BenchRetrievalRankPayload
  | BenchFrameCompilePayload
  | BenchHintsPayload
  | BenchHookDecisionPayload
  | BenchContextOutputPayload
  | BenchContextContributionPayload;

/** What a capture point emits. The collector stamps identity + versions by default. */
export interface BenchTraceDraft {
  at: string;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  surface?: AgentSurface;
  /** Session/run/render correlation handle — whatever the shell has in hand. */
  sessionRef?: string;
  /**
   * Decision-local tuning identity. Retrieval sets this from the exact snapshot it consumed so a
   * host collector configured for another/default snapshot cannot mislabel the ranking record.
   * Other decision families omit it and retain the collector-level default.
   */
  tuningVersion?: string;
  decisionKind: BenchTraceDecisionKind;
  inputsRef: BenchTraceInputsRef;
  payload: BenchTracePayload;
  timingMs: number;
}

/** The durable row (table `bench_traces`; JSONL/in-memory mirror the shape). */
export interface BenchTraceRecord extends BenchTraceDraft {
  id: UUID;
  /**
   * HubTuning semver actually consumed by the decision, the explicit `not-consumed`
   * host provenance for planned hook nonconsumers, or the collector default for
   * standalone/direct callers that do not declare provenance.
   */
  tuningVersion: string;
  /** SERAI_COMMIT or "dev". */
  codeVersion: string;
}

/**
 * Host-owned tuning provenance for a trace-producing operation. This is separate
 * from the collector's legacy/default configuration: a planned hook nonconsumer
 * must remain observable without pretending that it consumed DEFAULT_TUNING.
 */
export type BenchTraceTuningProvenance =
  | { kind: "consumed"; tuningVersion: string }
  | { kind: "not-consumed" };

/** L2 ablation assignment record (table `bench_experiment_events`).
 * Every row carries structured experiment lineage; display-oriented run ids are
 * never parsed to recover adapter, battery, code, or tuning identity. */
export interface BenchExperimentEventRecord {
  id: UUID;
  at: string;
  completedAt: string;
  workspaceId: UUID;
  projectId?: UUID;
  runId: string;
  adapter: string;
  battery: string;
  codeVersion: string;
  tuningVersion: string;
  /** `legacy` rows were written by a pre-lineage runtime and are never release evidence. */
  runStatus: "completed" | "legacy";
  expectedArmCells: number;
  scenarioId: string;
  arm: "hub-off" | "hub-incumbent" | "hub-candidate";
  scorerVersion: string;
  seed?: string;
  traceRefs?: UUID[];
  metadata?: Record<string, unknown>;
}

/**
 * The capture seam. Decision shells call `emit` with a draft; pure decision
 * functions never see the collector — they only widen their returned results so
 * the shell has the features to emit. A disabled collector is a no-op and the
 * hot path must pay nothing beyond one boolean check.
 *
 * Persistence is NOT the collector's job: hosts drain after the operation and
 * hand the records to the store. This keeps core pure and storage swappable.
 */
export interface BenchTraceCollector {
  readonly enabled: boolean;
  emit(draft: BenchTraceDraft): void;
  drain(): BenchTraceRecord[];
}

export interface BenchTraceCollectorOptions {
  /** Explicit host execution provenance. When present it wins over tuningVersion. */
  tuningProvenance?: BenchTraceTuningProvenance;
  tuningVersion?: string;
  codeVersion?: string;
  /**
   * Host-known session/run correlation handle stamped onto every emitted draft that
   * does not already carry its own `sessionRef`. Lets a host group a whole session's
   * traces (retrieval.rank, frame.compile, hints, context.output) for L1 replay
   * without threading the id through every pure decision signature — same layering as
   * `tuningVersion`/`codeVersion`. `hook.decision` sets its own and is preserved.
   */
  sessionRef?: string;
  /** 0..1 — fraction of emits kept. Defaults to 1 (dogfood scopes capture all). */
  sampleRate?: number;
  /** Injectable for deterministic tests; defaults to Math.random. */
  random?: () => number;
  /** Injectable id factory; defaults to crypto.randomUUID. */
  idFactory?: () => string;
}
