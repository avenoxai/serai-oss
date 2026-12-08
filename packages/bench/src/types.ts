/**
 * hub-bench v1 — shared contract for scenario corpus, scorers, and runner.
 *
 * Authored by Echo (the orchestrator) as the binding spec for the B1 lanes.
 * See docs/architecture/adr-hub-bench-v1.md — especially §2 (objective), §3
 * (L0 metrics), §5 (golden corpus). Lanes implement AGAINST this file; if a
 * shape here is wrong, ask via the delegation bridge — do not silently adapt.
 */

import type { ContextBundleInput, ContextFrameV1, HubDataset } from "@serai/core";
import type { AgentSurface } from "@serai/core";
import type { L0DiagnosticCoverage } from "./diagnostic-coverage.js";
import type { BenchCorpusQuality } from "./corpus-quality.js";

/** Decision under test. One scenario exercises exactly one decision lens. */
export type BenchDecision =
  | "frame.compile"
  | "hints.skills"
  | "hints.tools"
  | "retrieval.rank"
  | "digest.delta"
  | "render.stability";

/* ------------------------------------------------------------------ */
/* Diagnostic labels                                                    */
/* ------------------------------------------------------------------ */

export type BenchDiagnosticSurface = AgentSurface | "unknown";

export type BenchDiagnosticDonorShape =
  | "gaia"
  | "agentbench"
  | "tau-bench"
  | "locomo"
  | "memoryagentbench"
  | "multihop-rag"
  | "dogfood"
  | "fixture-real"
  | "synthetic"
  | "unknown";

export type BenchDiagnosticSeraiDomain =
  | "approvals"
  | "benchmark"
  | "context"
  | "delegation"
  | "docs"
  | "facts"
  | "frontend"
  | "memory"
  | "policy"
  | "receipts"
  | "retrieval"
  | "skills"
  | "tools"
  | "workflow"
  | "unknown";

export type BenchDiagnosticAnswerability = "answerable" | "insufficient" | "needs-approval" | "blocked" | "unknown";

export type BenchDiagnosticDerivability =
  | "hub-only"
  | "workdir-derivable"
  | "workdir-misleading"
  | "multi-hop"
  | "non-derivable"
  | "unknown";

export type BenchDiagnosticContextUseMode =
  | "pushed-frame"
  | "pulled-resource"
  | "both"
  | "should-abstain"
  | "unknown";

export type BenchDiagnosticEvidenceMode =
  | "answer-only"
  | "citation-required"
  | "artifact-required"
  | "receipt-required"
  | "transcript-required"
  | "checker-observation"
  | "unknown";

export type BenchDiagnosticFailureClass =
  | "stale-truth"
  | "wrong-scope"
  | "decoy-hit"
  | "missing-hop"
  | "overconfident"
  | "bypassed-hub"
  | "token-bloat"
  | "secret-leak"
  | "tool-policy"
  | "surface-navigation"
  | "delegation-recovery"
  | "context-missing"
  | "latency"
  | "unknown";

export type BenchDiagnosticScoringRole = "gating" | "non-gating" | "diagnostic" | "known-gap" | "held-out" | "unknown";

export interface BenchDiagnosticLabels {
  surface?: BenchDiagnosticSurface | readonly BenchDiagnosticSurface[];
  donorShape?: BenchDiagnosticDonorShape;
  seraiDomain?: BenchDiagnosticSeraiDomain | readonly BenchDiagnosticSeraiDomain[];
  answerability?: BenchDiagnosticAnswerability;
  /**
   * Ordered source authority labels for conflict tasks, e.g. ["receipt", "doc",
   * "memory"]. Kept as strings because the order is scenario-specific.
   */
  authorityOrder?: readonly string[];
  derivability?: BenchDiagnosticDerivability;
  contextUseMode?: BenchDiagnosticContextUseMode;
  evidenceMode?: BenchDiagnosticEvidenceMode | readonly BenchDiagnosticEvidenceMode[];
  failureClass?: BenchDiagnosticFailureClass;
  scoringRole?: BenchDiagnosticScoringRole;
}

/** Where a labeled item is expected to surface inside the produced frame. */
export type BenchLabelKind =
  | "retrieval-item" // frame.retrieval.items by sourceKind+sourceId
  | "skill-hint" // frame.untrustedEvidence by slug or name
  | "tool-hint" // frame.toolHints by name
  | "digest-receipt" // frame.deltaDigest.sinceStop.headlineReceipts by toolName
  | "digest-run" // frame.deltaDigest.sinceStop.runs by runId
  | "frame-text"; // raw substring over the canonical frame JSON (use sparingly)

/** Relevance grades for nDCG and hint scoring. 0 = harmful if surfaced. */
export type BenchGrade = 0 | 1 | 2 | 3;

export interface BenchLabelRef {
  kind: BenchLabelKind;
  /** sourceId / slug / name / runId / substring, per kind above. */
  ref: string;
  /** Retrieval-item refs may also pin the sourceKind ("docs", "memory", …). */
  sourceKind?: string;
  /** Human rationale — required; a label without a why is not adjudicable. */
  why: string;
}

export interface BenchGradedRef extends BenchLabelRef {
  grade: BenchGrade;
}

/**
 * Dataset overlay applied on top of the explicitly selected demo or empty seed.
 * Keys are HubDataset collection names; values are arrays of rows APPENDED to
 * the base collection. Rows must be complete records (same types the store
 * uses). Replacement/deletion is intentionally unsupported in v1 — scenarios
 * that need absence should label `mustNotInclude` instead of mutating base.
 */
export type BenchDatasetOverlay = {
  [K in keyof HubDataset]?: HubDataset[K] extends Array<infer T> ? T[] : never;
};

/** The request the runner issues — mirrors buildContextBundle/Frame inputs. */
export interface BenchScenarioRequest {
  /** Defaults to the demo workspace/project/actor when omitted. */
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  surface?: string;
  lifecycle?: string;
  framePurpose?: "boot" | "reanchor" | "gate" | "delegate" | "liveness";
  task?: string;
  taskHint?: string;
  sessionIntent?: string;
  goalId?: string;
  include?: string[];
  /** Optional retrieval budget override for rank/completeness scenarios. */
  budget?: ContextBundleInput["budget"];
  maxFrameTokens?: number;
  knownContractHash?: string | "AUTO_WARM"; // AUTO_WARM: runner pre-builds once and passes the real hash
  knownStateHash?: string | "AUTO_WARM";
}

export interface BenchScenario {
  schemaVersion: 1;
  scenarioId: string; // kebab-case, unique across corpus
  title: string;
  decision: BenchDecision;
  provenance: {
    kind: "real-trace" | "friction" | "synthetic";
    /** receipt ids, hub document ids, file:line evidence, ADR sections. */
    sourceRefs: string[];
    adjudicatedBy: string; // "echo" in v1 — every label is adjudicated
    createdAt: string; // fixed ISO string, never Date.now()
  };
  /** Source-first corpus review, separate from ranking inputs and frozen L0 weights. */
  corpusQuality?: BenchCorpusQuality;
  /** Optional diagnostic labels; missing fields default to unknown in coverage. */
  surface?: BenchDiagnosticLabels["surface"];
  donorShape?: BenchDiagnosticLabels["donorShape"];
  seraiDomain?: BenchDiagnosticLabels["seraiDomain"];
  answerability?: BenchDiagnosticLabels["answerability"];
  authorityOrder?: BenchDiagnosticLabels["authorityOrder"];
  derivability?: BenchDiagnosticLabels["derivability"];
  contextUseMode?: BenchDiagnosticLabels["contextUseMode"];
  evidenceMode?: BenchDiagnosticLabels["evidenceMode"];
  failureClass?: BenchDiagnosticLabels["failureClass"];
  scoringRole?: BenchDiagnosticLabels["scoringRole"];
  dataset: {
    /** Empty fixtures supply every scope/identity row and inherit no demo evidence. */
    base: "demo" | "empty";
    nowIso: string; // frozen clock for the entire run
    overlay?: BenchDatasetOverlay;
    /**
     * Stability probe: the rebuild (second frame) appends overlay rows in
     * reversed order. A decision pipeline with proper id tiebreaks must
     * produce a byte-identical frame anyway (R1 hazard: rank-in-memory has
     * no explicit id tiebreak — enumeration order leaks into output).
     */
    rebuildOverlayReversed?: boolean;
  };
  request: BenchScenarioRequest;
  labels: {
    mustInclude?: BenchLabelRef[];
    /** Any hit here is a hard scenario failure (and a corpus CI failure). */
    mustNotInclude?: BenchLabelRef[];
    /** Graded retrieval relevance for nDCG@5 / recall@10. */
    graded?: BenchGradedRef[];
    expectedSkillHints?: BenchGradedRef[];
    expectedToolHints?: BenchGradedRef[];
    /** Frame token ceiling override; defaults to purpose budget. */
    maxTokens?: number;
  };
  /**
   * A known gap: a scenario the default tuning cannot yet satisfy (e.g. a dark knob). It is
   * scored and reported as an EXPECTED SHORTFALL against the pinned expectation below. It is
   * never a pass and never a silent exclusion. The string is the gap's stable id (a
   * friction-ledger / ADR reference or a family tag). `knownGapReason` and
   * `expectedComposite` are required with it (see `knownGapExpectationIssue`).
   */
  knownGap?: string;
  /** Required with `knownGap`: why the default path falls short, and what would close it. */
  knownGapReason?: string;
  /**
   * Required with `knownGap`: the composite this scenario scores under DEFAULT_TUNING while the
   * gap is open, pinned within BENCH_KNOWN_GAP_TOLERANCE. It must describe a real shortfall.
   * Scoring worse is a regression. Scoring better, or meeting the scenario's own bar, means the
   * pin is stale or the gap closed. All three turn a baseline run red.
   */
  expectedComposite?: number;
  /** Hard violations expected while the gap is open (default 0). Pinned like expectedComposite. */
  expectedViolationCount?: number;
  /**
   * How the pin judges a score that is BETTER than pinned but still short of the bar:
   * - "exact" (default): that is KNOWN_GAP_IMPROVED, a breach. The pin is stale; left alone, a
   *   later slide back to the old number would read as "expected".
   * - "at-least": that is still EXPECTED_SHORTFALL. The pin is a floor. Use it only where the exact
   *   composite is not the claim, e.g. diagnostic donor shapes whose ranking also moves when an
   *   unrelated demo row is added. Worse than the pin, or meeting the bar, still breaches. Reserved
   *   for scenarios built in code: `loadCorpusDir` rejects it, so one edited JSON field cannot turn
   *   an exact corpus pin into a floor. How far a floor rose is reported as
   *   BenchScenarioResult.knownGapFloorImprovedBy.
   */
  knownGapPinMode?: "exact" | "at-least";
  /**
   * Where the pin is edited, when that is not the scenario's own corpus file (in-code donors,
   * generator templates, the vector arm). Named in every breach message.
   */
  knownGapPinSource?: string;
  /** Per-scenario minimum composite for CI (default BENCH_DEFAULT_MIN_SCORE). */
  minScore?: number;
}

/**
 * What one scenario's result means for the run.
 * - PASS / FAIL: an ordinary scored scenario met / missed its bar (zero hard violations and
 *   composite >= minScore).
 * - EXPECTED_SHORTFALL: a known gap scored exactly its pinned shortfall. Reported, not a pass.
 * - KNOWN_GAP_REGRESSED: a known gap scored worse than pinned (lower composite or more violations).
 * - KNOWN_GAP_IMPROVED: a known gap scored better than pinned but still misses its bar. The pin
 *   is stale; left alone, a later slide back to the old number would read as "expected".
 * - KNOWN_GAP_UNEXPECTED_PASS: a known gap now meets its bar. The gap closed; promote it.
 * - KNOWN_GAP_UNPINNED: a known gap without a valid reason/expectation. Refused.
 */
export type BenchScenarioVerdict =
  | "PASS"
  | "FAIL"
  | "EXPECTED_SHORTFALL"
  | "KNOWN_GAP_REGRESSED"
  | "KNOWN_GAP_IMPROVED"
  | "KNOWN_GAP_UNEXPECTED_PASS"
  | "KNOWN_GAP_UNPINNED";

/** The known-gap verdicts that break a pinned expectation. */
export const BENCH_KNOWN_GAP_BREACH_VERDICTS: readonly BenchScenarioVerdict[] = [
  "KNOWN_GAP_REGRESSED",
  "KNOWN_GAP_IMPROVED",
  "KNOWN_GAP_UNEXPECTED_PASS",
  "KNOWN_GAP_UNPINNED"
];

/**
 * How far a known gap's composite may sit from its pinned `expectedComposite` and still be the
 * same shortfall. L0 runs are deterministic (frozen clock, id tiebreaks), so this only absorbs
 * the rounding of a pin recorded to 3-4 decimals; any real ranking change moves a composite by
 * far more (the smallest one measured on the corpus is 0.137).
 */
export const BENCH_KNOWN_GAP_TOLERANCE = 0.001;

/* ------------------------------------------------------------------ */
/* Scoring                                                             */
/* ------------------------------------------------------------------ */

export interface BenchViolation {
  scenarioId: string;
  scorer: string;
  ref?: BenchLabelRef;
  message: string;
}

export interface BenchScorerResult {
  scorer: string;
  /** Normalized [0,1]; 1 = perfect. */
  score: number;
  /** Hard failures (mustNotInclude hits, stability breaks, budget overrun). */
  violations: BenchViolation[];
  detail?: Record<string, unknown>;
}

export interface BenchScenarioResult {
  scenarioId: string;
  decision: BenchDecision;
  knownGap?: string;
  /** Echoed from the scenario for a known gap, so a report can say why it falls short. */
  knownGapReason?: string;
  /** Echoed pins for a known gap (see BenchScenario.expectedComposite). */
  expectedComposite?: number;
  expectedViolationCount?: number;
  knownGapPinMode?: "exact" | "at-least";
  /**
   * How far an "at-least" floor rose: observed composite minus expectedComposite. Set only on an
   * EXPECTED_SHORTFALL whose composite sits above its floor by more than
   * BENCH_KNOWN_GAP_TOLERANCE. Informational: the verdict stays EXPECTED_SHORTFALL, so a rising
   * floor is visible without turning the run red.
   */
  knownGapFloorImprovedBy?: number;
  /** What this result means for the run; see BenchScenarioVerdict. */
  verdict: BenchScenarioVerdict;
  scorerResults: BenchScorerResult[];
  /** Weighted composite per BENCH_PROXY_WEIGHTS over applicable scorers. */
  composite: number;
  /**
   * False when no scorer that actually ran carried weight (every applicable
   * scorer skipped, or the decision's scorers are all zero-weight). The frozen
   * `computeComposite` contract returns 1 in that case, so `composite: 1` alone
   * cannot distinguish "perfect" from "unmeasured" — this flag does.
   */
  weightedEvidence: boolean;
  /**
   * composite >= minScore AND zero hard violations — for a known gap too. An expected shortfall
   * therefore reads `passed: false`; `verdict` says whether that is the pinned shortfall.
   */
  passed: boolean;
  frameTokens?: number;
  timingMs: number;
}

/** A known gap that broke its pinned expectation, as reported by a corpus run. */
export interface BenchKnownGapBreach {
  scenarioId: string;
  verdict: BenchScenarioVerdict;
  composite: number;
  expectedComposite: number | null;
  violationCount: number;
  expectedViolationCount: number | null;
  /** Where to edit the pin (file, and constant or gap id when it is not a corpus file), when known. */
  pinSource: string | null;
  /** One human line: what moved, and where to fix or re-pin it. */
  detail: string;
}

/**
 * Whether a corpus run measured anything at all. `INSUFFICIENT_COVERAGE` means
 * zero scored (non-knownGap) scenarios ran: the numeric `composite` below is a
 * legacy placeholder, not a score, and no caller may read it as a verdict.
 */
export type BenchCorpusStatus = "SCORED" | "INSUFFICIENT_COVERAGE";

export interface BenchCorpusResult {
  /** Always emitted by current runners; absent legacy reports have unknown diagnostic coverage. */
  diagnosticCoverage?: L0DiagnosticCoverage;
  results: BenchScenarioResult[];
  composite: number; // mean of non-knownGap scenario composites (frozen: 0 when none were scored)
  /** The same mean, but null when nothing was scored — unmeasured is not 0. */
  measuredComposite: number | null;
  /**
   * The run verdict: every scored scenario passed, AND (on the baseline tuning the pins were
   * recorded under) every known gap matched its pinned shortfall, AND the declared aggregate
   * floor (when one was declared) was met. `failures` names each reason it is false.
   */
  passed: boolean;
  /** One human line per reason `passed` is false; empty when it is true. */
  failures: string[];
  /** Scenario count per verdict (every verdict key present, zero when unused). */
  verdictCounts: Record<BenchScenarioVerdict, number>;
  knownGaps: {
    /**
     * Pins are recorded under DEFAULT_TUNING, so they only judge a baseline run. Under a
     * candidate tuning a closed gap is the signal being measured, not a failure: verdicts are
     * still computed and reported, but they do not fail the run.
     */
    enforced: boolean;
    expectedShortfallCount: number;
    breaches: BenchKnownGapBreach[];
  };
  /** The declared aggregate floor over the scored composite, or null when none was declared. */
  aggregateFloor: { floor: number; measuredComposite: number | null; met: boolean } | null;
  /** INSUFFICIENT_COVERAGE exactly when scoredScenarioCount === 0. */
  status: BenchCorpusStatus;
  /** Scenarios that actually counted toward `composite` (results minus known gaps). */
  scoredScenarioCount: number;
  knownGapCount: number;
  scoredAt: string; // injected by caller, never Date.now() inside the runner
  codeVersion?: string; // SERAI_COMMIT when available
}

/**
 * L0 proxy weights — ADR §3: NOT optimizer-mutable, ever. Changing these is
 * an ADR-level event with a version bump. They balance the per-decision
 * scorers into one composite; ground truth remains L2's U.
 */
export const BENCH_PROXY_WEIGHTS: Readonly<Record<string, number>> = {
  mustInclude: 0.3,
  mustNotInclude: 0.0, // scored as hard violation, not weight
  ndcg: 0.25,
  skillHints: 0.2,
  toolHints: 0.1,
  tokenBudget: 0.1,
  stability: 0.05, // also a hard floor; weight only spreads partial credit
};

export const BENCH_DEFAULT_MIN_SCORE = 0.7;

/**
 * Hint scoring is precision-weighted (ADR §3): Fβ with β=0.5 — a misleading
 * hint actively damages (grade-0 surfaced = false positive), a missing hint
 * only forgoes upside (grade≥2 absent = false negative).
 */
export const BENCH_HINT_FBETA = 0.5;

/**
 * Byte-stability allowlist — the ONLY frame paths permitted to differ between
 * two builds of the same scenario (R1: contextRenderId embeds asOf; retrieval
 * receipt ids are generated per build). Everything else must match
 * byte-for-byte after canonical JSON serialization. Path syntax: dot-paths,
 * `[]` matches every array element.
 */
export const BENCH_STABILITY_VOLATILE_PATHS: readonly string[] = [
  "state.asOf",
  "contextRenderId",
  "retrieval.receiptId",
  "diagnostics.timings",
];

/* ------------------------------------------------------------------ */
/* Scorer signatures (implemented in src/scorers/, one file per scorer) */
/* ------------------------------------------------------------------ */

export type BenchFrame = ContextFrameV1;

export interface BenchScorerContext {
  scenario: BenchScenario;
  frame: BenchFrame;
  /** Second build of the identical scenario, for stability scoring. */
  rebuiltFrame?: BenchFrame;
}

export type BenchScorer = (ctx: BenchScorerContext) => BenchScorerResult;
