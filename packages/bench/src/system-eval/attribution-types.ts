import type { AttributionInterpretation } from "./attribution-contract.js";
import type { HistoryComparability } from "./history-contract.js";

/**
 * Types for the delay / cause / performance attribution layer.
 *
 * The attribution layer turns the harness's existing scalar latency numbers
 * (session-start warm p50, hook warm p50, context.bundle-frame p50, the perf
 * collectors' ms_estimate fields, and per-decision `bench_trace` timing.ms)
 * into a per-stage, named-CAUSE delay ledger: where the hub spends time, WHY,
 * and which causes are known anti-patterns. It is PURE — every timestamp and
 * clock value is injected, never read from wall-clock inside scored logic.
 */

/** A single attributable cause inside one path. Operator-named, not synthetic. */
export interface StageInput {
  /** Ordered, human-named stage within the path, e.g. "hydrate reads". */
  stage: string;
  /**
   * Named concrete CAUSE of the delay, e.g.
   * "node+@serai/core import floor", "trim tokenization passes", "serialize NKB".
   * When omitted, falls back to `stage`.
   */
  cause?: string;
  /** Measured/estimated milliseconds this stage cost. Must be >= 0. */
  ms: number;
  /**
   * Provenance of this stage's ms: "measured" when it came from a live probe
   * (a timed micro-bench p50 or an external timed report total), "estimate"
   * when it is a byte/operation-count proxy, hand-derived split or illustrative number. Omitted
   * defaults to "estimate" — fabricated numbers are NEVER silently presented as
   * measurements. The ledger marks estimate stages with a trailing ` [est]`.
   */
  source?: "measured" | "estimate";
  /**
   * Optional explicit anti-pattern flag. When unset, the attributor still
   * runs signature detection (e.g. the session-start double frame-compile)
   * and may set it. An explicit `true` always wins.
   */
  knownAntipattern?: boolean;
  /** Optional free-form note carried through to the report. */
  note?: string;
}

/** One named delay path (e.g. "session-start") with its ordered stages. */
export interface PathInput {
  /** Path identity, e.g. "session-start" | "hook-warm" | "bundle-frame". */
  path: string;
  stages: StageInput[];
}

/** A resolved stage in the ledger: ms + share of its path. */
export interface LedgerStage {
  stage: string;
  cause: string;
  ms: number;
  /** Share of this stage's ms within its OWN path total, in [0,1]. */
  pctOfPath: number;
  /** Provenance of this stage's ms; defaults to "estimate" when not supplied. */
  source: "measured" | "estimate";
  knownAntipattern: boolean;
  note?: string;
}

/** A resolved path: ordered stages plus the path's total ms. */
export interface LedgerPath {
  path: string;
  totalMs: number;
  stages: LedgerStage[];
}

/** A hub-wide ranked cause: aggregated across every path. */
export interface RankedCause {
  cause: string;
  /** Sum of ms attributed to this cause across all paths. */
  ms: number;
  /** Share of this cause's ms within the hub-wide total ms, in [0,1]. */
  pctOfHub: number;
  /** Paths this cause appears in (ordered by first appearance). */
  paths: string[];
  /**
   * The SUBSET of `paths` on which a contributing stage was actually flagged as
   * an anti-pattern. The anti-pattern flag is (path, cause)-specific — it does
   * NOT smear across every path that shares the cause name. Empty when this
   * cause is never flagged anywhere.
   */
  antipatternPaths: string[];
  /** True iff `antipatternPaths.length > 0` (i.e. flagged on at least one path). */
  knownAntipattern: boolean;
}

/** A path-qualified anti-pattern entry: which path the flagged cause is in. */
export interface AntipatternEntry {
  /** The path the flagged stage lives in (e.g. "session-start"). */
  path: string;
  /** The flagged cause (e.g. "frame compile"). */
  cause: string;
  /** Human-readable signature label that fired. */
  label: string;
}

/** The full delay ledger for one run. */
export interface DelayLedger {
  /** Absent only on historical, unversioned ledgers; those remain inspectable. */
  schemaVersion?: string;
  interpretation?: AttributionInterpretation;
  /** Stamp passed in by the caller — never Date.now() inside pure code. */
  capturedAt: string;
  /** Total ms summed across every path. */
  totalMs: number;
  paths: LedgerPath[];
  /** Top delay causes across all paths, ms desc. */
  rankedCauses: RankedCause[];
  /**
   * Path-qualified anti-patterns: every (path, cause) pair where a signature
   * fired. NOT cause-global — a cause that is legitimate on one path (e.g.
   * bundle-frame's single "frame compile") and pathological on another (the
   * session-start double-compile) only appears for the path where it fired.
   */
  antipatterns: AntipatternEntry[];
}

/** Per-stage regression entry comparing this run's ledger to the previous. */
export interface StageDelta {
  path: string;
  stage: string;
  cause: string;
  prevMs: number | null;
  currMs: number;
  deltaMs: number;
  /** (curr-prev)/prev, null when prev is 0/absent. */
  deltaPct: number | null;
  /** True when deltaMs exceeds the regression threshold (slower). */
  regressed: boolean;
}

/** Per-PATH total delta comparing this run's ledger to the previous. */
export interface PathDelta {
  path: string;
  /** Previous path total ms, null when the path is new this run. */
  prevMs: number | null;
  currMs: number;
  /** currMs - (prevMs ?? 0); a positive value means the path got slower. */
  deltaMs: number;
}

/** Rolling compare of a ledger against the immediately-previous ledger. */
export interface LedgerComparison {
  hasPrevious: boolean;
  prevCapturedAt: string | null;
  totalMsDelta: number;
  /**
   * Per-path total deltas so a per-path regression can't hide behind a hub-wide
   * net-zero (path A +50ms cancelled by path B -50ms). Sorted by deltaMs desc.
   */
  pathDeltas: PathDelta[];
  /** Per-stage deltas, regressions first (largest deltaMs desc). */
  stageDeltas: StageDelta[];
  /** Stages that regressed past the threshold. */
  regressions: StageDelta[];
}

/** Historical admission is separate from the unchanged low-level numeric comparator. */
export interface LedgerHistoryComparison extends Omit<LedgerComparison, "totalMsDelta"> {
  comparability: HistoryComparability;
  /** Null across a break/unknown/first run, never a synthetic zero-baseline delta. */
  totalMsDelta: number | null;
}
