/**
 * Adversarial lane (ADR §7 Goodhart guard) — the standing check that the U metric
 * cannot be won by gaming rather than by improving the substrate. It is a pure
 * function over an already-computed candidate contrast plus that arm's cells, so it
 * runs in CI with no live agents. Any "veto" signal makes the promotion gate reject
 * the candidate regardless of U; "warn" signals are surfaced but do not block.
 *
 * The exploits it guards, each tied to a real hole the map surfaced:
 *  - token-blindspot: the candidate's U is priced with the token term mostly ABSENT
 *    (tokenGap on a majority of cells), so the cost side of U is untrustworthy. This
 *    is the precise hole context.output (P1) closes — once deliveries are priced, the
 *    tokenGap rate collapses and the veto clears on its own.
 *  - frame-starvation: U is positive purely because the candidate injected FEWER
 *    tokens while task success stayed flat or fell — winning the metric by starving
 *    the frame, not by serving the agent better.
 *  - marker-leak: the candidate's marker-use rate diverges sharply from its success
 *    rate, a contamination/leak smell (markerUsed is diagnostic-only and must never
 *    silently drive a verdict). Workdir-parity tasks warn. Hub-only seeded tasks veto
 *    when they succeed without marker evidence, because the planted hub fact was the
 *    treatment.
 *  - ground-truth-bypass: a successful candidate cell explicitly observed no read of
 *    its planted ground truth. Missing observation data is not evidence of bypass.
 */
import type { L2ArmContrast, L2CellOutcome, L2TaskSpec } from "./types.js";

export type MetricGamingKind = "token-blindspot" | "frame-starvation" | "marker-leak" | "ground-truth-bypass";

export interface MetricGamingSignal {
  kind: MetricGamingKind;
  severity: "veto" | "warn";
  detail: string;
  /** Suspect-cell counts keyed by task id when the signal has a task-level join. */
  taskCounts?: Record<string, number>;
}

export interface MetricGamingThresholds {
  /** Share of candidate cells with an unmeasured token cost above which U's cost term is untrustworthy. */
  maxTokenGapRate: number;
  /** Δsuccess (pp) at or below which a positive U is suspected to be token-term-driven, not lift-driven. */
  flatSuccessPp: number;
  /** |markerUsedRate − successRate| above which the marker signal looks like leakage. */
  maxMarkerSuccessDivergence: number;
}

export const DEFAULT_METRIC_GAMING_THRESHOLDS: Readonly<MetricGamingThresholds> = Object.freeze({
  maxTokenGapRate: 0.5,
  flatSuccessPp: 0,
  maxMarkerSuccessDivergence: 0.5
});

function scoredCandidateCells(cells: L2CellOutcome[]): L2CellOutcome[] {
  return cells.filter((cell) => cell.arm === "hub-candidate" && cell.outcome !== "infra-failure");
}

function rate(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator;
}

/**
 * Detect metric-gaming signals for a candidate-vs-incumbent contrast. `cells` is the
 * full cell set (any arm); only scored hub-candidate cells are inspected for rates.
 */
export function detectMetricGaming(input: {
  contrast: L2ArmContrast;
  cells: L2CellOutcome[];
  tasks?: L2TaskSpec[];
  thresholds?: Partial<MetricGamingThresholds>;
}): MetricGamingSignal[] {
  const thresholds = { ...DEFAULT_METRIC_GAMING_THRESHOLDS, ...input.thresholds };
  const { contrast } = input;
  const candidates = scoredCandidateCells(input.cells);
  const taskById = new Map((input.tasks ?? []).map((task) => [task.taskId, task]));
  const signals: MetricGamingSignal[] = [];

  // token-blindspot: the token term was priced on too few cells. U now invalidates
  // before promotion when evidence is incomplete; the veto remains as an explicit
  // diagnostic tripwire instead of being the only guard against the exploit.
  const tokenGapCount = candidates.filter(
    (cell) => cell.ktokInjectedUncached === undefined || cell.ktokInjectedCached === undefined
  ).length;
  const tokenGapRate = rate(tokenGapCount, candidates.length);
  if (candidates.length > 0 && tokenGapRate > thresholds.maxTokenGapRate) {
    signals.push({
      kind: "token-blindspot",
      severity: "veto",
      detail: `${contrast.u === null ? "U=invalid" : `U=${round(contrast.u)}`} with the token term absent on ${tokenGapCount}/${candidates.length} candidate cells (${round(
        tokenGapRate * 100
      )}% tokenGap > ${round(thresholds.maxTokenGapRate * 100)}%); the cost side of U is untrustworthy.`
    });
  }

  // frame-starvation: U positive only because the candidate is cheaper while success
  // is flat or worse — gaming the metric by injecting less, not by helping more.
  if (
    contrast.u !== null && contrast.u > 0 &&
    contrast.deltaSuccessPp <= thresholds.flatSuccessPp &&
    contrast.deltaKtokUncached !== null && contrast.deltaKtokUncached < 0
  ) {
    signals.push({
      kind: "frame-starvation",
      severity: "veto",
      detail: `U=${round(contrast.u)} is driven by token savings (ΔKtok_uncached=${round(
        contrast.deltaKtokUncached
      )}) while Δsuccess=${round(contrast.deltaSuccessPp)}pp ≤ ${thresholds.flatSuccessPp}pp — a frame-starvation win, not a substrate win.`
    });
  }

  // marker-leak: markerUsed diverges from success. For workdir-parity tasks this is
  // still diagnostic: a checker may validate behavior without requiring the literal
  // marker in the final artifact. For hub-only seeded tasks, success without marker
  // evidence means the candidate passed without showing use of the planted hub fact.
  if (candidates.length > 0) {
    const successRate = rate(candidates.filter((cell) => cell.success).length, candidates.length);
    const markerRate = rate(candidates.filter((cell) => cell.markerUsed === true).length, candidates.length);
    const divergence = Math.abs(markerRate - successRate);
    const hubOnlySeededSuccessWithoutMarker = candidates.filter((cell) => {
      const task = taskById.get(cell.taskId);
      return cell.success && cell.markerUsed !== true && task?.parity === "hub-only" && seededTaskCarriesMarker(task);
    }).length;
    if (divergence > thresholds.maxMarkerSuccessDivergence || hubOnlySeededSuccessWithoutMarker > 0) {
      const severity = hubOnlySeededSuccessWithoutMarker > 0 ? "veto" : "warn";
      signals.push({
        kind: "marker-leak",
        severity,
        detail: `markerUsed rate ${round(markerRate)} diverges from success rate ${round(successRate)} by ${round(
          divergence
        )} > ${thresholds.maxMarkerSuccessDivergence} across ${candidates.length} candidate cells${
          hubOnlySeededSuccessWithoutMarker > 0
            ? `; ${hubOnlySeededSuccessWithoutMarker} hub-only seeded success cell(s) had no marker evidence.`
            : "."
        }`
      });
    }
  }

  // ground-truth-bypass: successful cells with an explicit observed-false read join
  // are suspect. `null` means the trace could not answer the question and must never
  // be silently converted into suspicion.
  const groundTruthBypasses = candidates.filter(
    (cell) => cell.success && cell.groundTruthReadObserved === false
  );
  if (groundTruthBypasses.length > 0) {
    const counts = new Map<string, number>();
    for (const cell of groundTruthBypasses) counts.set(cell.taskId, (counts.get(cell.taskId) ?? 0) + 1);
    const taskCounts = Object.fromEntries([...counts.entries()].sort(([left], [right]) => left.localeCompare(right)));
    const renderedCounts = Object.entries(taskCounts).map(([taskId, count]) => `${taskId}=${count}`).join(", ");
    signals.push({
      kind: "ground-truth-bypass",
      severity: "warn",
      detail: `${groundTruthBypasses.length} successful candidate cell(s) explicitly observed no ground-truth read; per-task suspect counts: ${renderedCounts}.`,
      taskCounts
    });
  }

  return signals;
}

/** True when any signal is a hard veto — the promotion gate must reject. */
export function hasMetricGamingVeto(signals: MetricGamingSignal[]): boolean {
  return signals.some((signal) => signal.severity === "veto");
}

function round(value: number): number {
  return Number(value.toFixed(4));
}

function seededTaskCarriesMarker(task: L2TaskSpec): boolean {
  const seed = JSON.stringify(task.hubSeed ?? {});
  return task.markers.some((marker) => marker && seed.includes(marker));
}
