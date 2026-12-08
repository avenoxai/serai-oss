import { L2_ARM_IDS, L2_U_WEIGHTS, type L2ArmId, type L2CellOutcome } from "./types.js";

/** These are support assumptions about unobserved payloads, not provider prices. */
export interface L2MissingTokenCaps {
  uncachedKtok: number;
  cachedKtok: number;
  reason: string;
}

export interface L2AttritionOptions {
  /** The complete declared task population, including tasks with no returned cells. */
  taskIds: readonly string[];
  /** Planned replicates per task and arm; returned rows never determine this denominator. */
  reps: number;
  tokenCaps?: L2MissingTokenCaps;
}

export interface L2AttritionCoordinate {
  taskId: string;
  arm: L2ArmId;
  rep: number;
  /** Absent for a planned coordinate with no returned row. */
  cellId?: string;
}

export type L2AttritionCellStatus = "scored" | "infra-failure" | "absent";

export interface L2AttritionArm {
  arm: L2ArmId;
  plannedCells: number;
  returnedCells: number;
  scoredCells: number;
  successes: number;
  infraFailureCells: string[];
  absentCells: L2AttritionCoordinate[];
  missingOutcomeCells: number;
  missingOutcomeRate: number;
  /** Final cell flags only; a retry is not an extra observed trial. */
  retriedCells: string[];
}

export interface L2AttritionTokenArm {
  arm: L2ArmId;
  plannedCells: number;
  observedUncachedCells: number;
  observedCachedCells: number;
  observedBothCells: number;
  missingUncachedCells: L2AttritionCoordinate[];
  missingCachedCells: L2AttritionCoordinate[];
  /** Cells already marked estimated by the producer retain that limitation. */
  estimatedCells: string[];
}

/** Null means unbounded on that side, never zero or an unobserved point estimate. */
export interface L2AttritionInterval {
  lower: number | null;
  upper: number | null;
  lowerUnbounded: boolean;
  upperUnbounded: boolean;
}

export type L2AttritionConclusion =
  | "positive-for-all-completions"
  | "negative-for-all-completions"
  | "zero-for-all-completions"
  | "not-identified";

export interface L2AttritionTask {
  taskId: string;
  scoredCells: [number, number];
  successes: [number, number];
  missingOutcomeCells: [number, number];
  /** The existing estimator compares arm-specific surviving replicates within a task. */
  completeCaseDeltaSuccessPp: number | null;
  matchedScoredReps: number[];
  matchedRepDeltaSuccessPp: number | null;
  plannedSuccessBoundsPp: [number, number];
}

export interface L2AttritionTippingPoint {
  baselineMissingSuccessRate: number;
  treatmentMissingSuccessRateMustExceed: number | null;
  status: "positive-at-every-rate" | "requires-rate-above-threshold" | "positive-impossible";
}

export interface L2AttritionAnalysis {
  schemaVersion: "serai.l2.attrition.v1";
  role: "diagnostic-only";
  arms: [L2ArmId, L2ArmId];
  plannedTasks: number;
  plannedRepsPerTask: number;
  plannedPairs: number;
  perArm: [L2AttritionArm, L2AttritionArm];
  pairStatuses: Array<{ treatment: L2AttritionCellStatus; baseline: L2AttritionCellStatus; pairs: number }>;
  lostTaskIds: string[];
  /** A positive value means more treatment outcomes were lost. */
  missingOutcomeRateDifferencePp: number;
  tasks: L2AttritionTask[];
  success: {
    estimand: "planned-task-macro-success-difference";
    completeCase: { tasksCompared: number; deltaSuccessPp: number | null };
    matchedRep: { tasksCompared: number; pairsCompared: number; deltaSuccessPp: number | null };
    /** Finite-battery support bounds. These are NOT sampling confidence intervals. */
    identificationBoundsPp: [number, number];
    conclusion: L2AttritionConclusion;
    /** Successes per scheduled cell, counting infra/absent outcomes as no delivered success. */
    operationalDeltaSuccessPp: number;
    sensitivity: {
      /** delta = intercept + treatmentCoefficient * pT - baselineCoefficient * pB. */
      interceptPp: number;
      treatmentMissingCoefficientPp: number;
      baselineMissingCoefficientPp: number;
      scenarios: Array<{
        treatmentMissingSuccessRate: number;
        baselineMissingSuccessRate: number;
        deltaSuccessPp: number;
      }>;
      tippingPoints: L2AttritionTippingPoint[];
    };
  };
  tokenCensoring: {
    population: "all-planned-cells";
    support: "nonnegative-unbounded" | "operator-capped";
    tokenCaps: L2MissingTokenCaps | null;
    perArm: [L2AttritionTokenArm, L2AttritionTokenArm];
    deltaKtokUncached: L2AttritionInterval;
    deltaKtokCached: L2AttritionInterval;
    /** The same frozen weights on the planned population, never a promotion-consumable U. */
    plannedFrozenWeightUtility: L2AttritionInterval;
    conclusion: L2AttritionConclusion;
    changesHeadlineU: false;
  };
  limitations: string[];
}

interface TokenAccumulator {
  uncachedObserved: ExactDecimal;
  cachedObserved: ExactDecimal;
  uncachedMissing: number;
  cachedMissing: number;
}

/** Canonical JSON decimal observations summed exactly before population division. */
interface ExactDecimal {
  units: bigint;
  exponent: number;
}

interface ExactInterval {
  lower: ExactDecimal | null;
  upper: ExactDecimal | null;
}

const STATUSES = ["scored", "infra-failure", "absent"] as const;

function validToken(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function cellKey(taskId: string, arm: L2ArmId, rep: number): string {
  return JSON.stringify([taskId, arm, rep]);
}

function status(cell: L2CellOutcome | undefined): L2AttritionCellStatus {
  return cell === undefined ? "absent" : cell.outcome === "infra-failure" ? "infra-failure" : "scored";
}

function meanOrNull(values: number[]): number | null {
  return values.length === 0 ? null : finite(values.reduce((sum, value) => sum + value / values.length, 0));
}

function finite(value: number): number {
  if (!Number.isFinite(value)) throw new Error("L2 attrition numeric aggregate exceeds the finite reporting range");
  return Object.is(value, -0) ? 0 : value;
}

function exactNumber(value: number): ExactDecimal {
  const [mantissa, exponent] = value.toString().split("e");
  const fractionalDigits = mantissa!.split(".")[1]?.length ?? 0;
  return { units: BigInt(mantissa!.replace(".", "")), exponent: Number(exponent ?? 0) - fractionalDigits };
}

function addExact(left: ExactDecimal, right: ExactDecimal): ExactDecimal {
  if (left.units === 0n) return { ...right };
  if (right.units === 0n) return { ...left };
  const exponent = Math.min(left.exponent, right.exponent);
  return {
    units: left.units * 10n ** BigInt(left.exponent - exponent) + right.units * 10n ** BigInt(right.exponent - exponent),
    exponent
  };
}

function multiplyExact(value: ExactDecimal, factor: ExactDecimal): ExactDecimal {
  return { units: value.units * factor.units, exponent: value.exponent + factor.exponent };
}

function negateExact(value: ExactDecimal): ExactDecimal {
  return { units: -value.units, exponent: value.exponent };
}

function exactMean(value: ExactDecimal, denominator: number): number {
  if (value.units === 0n) return 0;
  let numerator = Number(`${value.units}e${value.exponent}`);
  let divisor = denominator;
  if (!Number.isFinite(numerator)) {
    // A raw total can exceed Number.MAX_VALUE while its per-cell mean fits.
    const shift = Math.ceil(Math.log10(denominator));
    numerator = Number(`${value.units}e${value.exponent - shift}`);
    divisor /= 10 ** shift;
  }
  const mean = finite(numerator / divisor);
  if (mean === 0) throw new Error("L2 attrition nonzero aggregate is below the finite reporting precision");
  return mean;
}

function interval(lower: number | null, upper: number | null): L2AttritionInterval {
  return {
    lower: lower === null ? null : finite(lower),
    upper: upper === null ? null : finite(upper),
    lowerUnbounded: lower === null,
    upperUnbounded: upper === null
  };
}

function conclusion(bounds: Pick<L2AttritionInterval, "lower" | "upper">): L2AttritionConclusion {
  if (bounds.lower !== null && bounds.lower > 0) return "positive-for-all-completions";
  if (bounds.upper !== null && bounds.upper < 0) return "negative-for-all-completions";
  if (bounds.lower === 0 && bounds.upper === 0) return "zero-for-all-completions";
  return "not-identified";
}

function validateInput(
  cells: readonly L2CellOutcome[],
  arms: readonly [L2ArmId, L2ArmId],
  options: L2AttritionOptions
): Map<string, L2CellOutcome> {
  if (arms[0] === arms[1] || !arms.every((arm) => L2_ARM_IDS.includes(arm))) {
    throw new Error("L2 attrition requires two distinct supported arms");
  }
  const taskIds = new Set(options.taskIds);
  if (taskIds.size === 0 || taskIds.size !== options.taskIds.length || options.taskIds.some((id) => typeof id !== "string" || id.length === 0)) {
    throw new Error("L2 attrition requires a nonempty unique planned task population");
  }
  if (!Number.isSafeInteger(options.reps) || options.reps < 1 || !Number.isSafeInteger(taskIds.size * options.reps)) {
    throw new Error("L2 attrition requires a positive safe integer replicate plan");
  }
  const caps = options.tokenCaps;
  if (caps && (!validToken(caps.uncachedKtok) || !validToken(caps.cachedKtok) || typeof caps.reason !== "string" || caps.reason.trim().length === 0)) {
    throw new Error("L2 missing-token caps require finite nonnegative values and an explicit reason");
  }
  const indexed = new Map<string, L2CellOutcome>();
  const cellIds = new Set<string>();
  for (const cell of cells) {
    if (!arms.includes(cell.arm)) continue;
    if (!taskIds.has(cell.taskId) || !Number.isSafeInteger(cell.rep) || cell.rep < 0 || cell.rep >= options.reps) {
      throw new Error(`L2 attrition cell is outside the declared plan: ${cell.cellId}`);
    }
    if (!["success", "failure", "timeout", "infra-failure"].includes(cell.outcome) || cell.success !== (cell.outcome === "success")) {
      throw new Error(`L2 attrition outcome/success mismatch: ${cell.cellId}`);
    }
    const key = cellKey(cell.taskId, cell.arm, cell.rep);
    if (indexed.has(key) || cellIds.has(cell.cellId)) throw new Error(`L2 attrition duplicate cell or coordinate: ${cell.cellId}`);
    if (caps && ((validToken(cell.ktokInjectedUncached) && cell.ktokInjectedUncached > caps.uncachedKtok)
      || (validToken(cell.ktokInjectedCached) && cell.ktokInjectedCached > caps.cachedKtok))) {
      throw new Error(`L2 missing-token cap is below an observed value: ${cell.cellId}`);
    }
    indexed.set(key, cell);
    cellIds.add(cell.cellId);
  }
  return indexed;
}

function tokenDeltaBounds(
  observedTotals: [ExactDecimal, ExactDecimal],
  missing: [number, number],
  cap: number | undefined
): ExactInterval {
  const observedDifference = addExact(observedTotals[0], negateExact(observedTotals[1]));
  const capValue = exactNumber(cap ?? 0);
  const lower = missing[1] > 0 && cap === undefined
    ? null
    : addExact(observedDifference, negateExact(multiplyExact(capValue, exactNumber(missing[1]))));
  const upper = missing[0] > 0 && cap === undefined
    ? null
    : addExact(observedDifference, multiplyExact(capValue, exactNumber(missing[0])));
  return { lower, upper };
}

function reportedInterval(value: ExactInterval, planned: number): L2AttritionInterval {
  return interval(value.lower === null ? null : exactMean(value.lower, planned), value.upper === null ? null : exactMean(value.upper, planned));
}

function tippingPoint(treatment: L2AttritionArm, baseline: L2AttritionArm, pB: number): L2AttritionTippingPoint {
  // Grid pB is 0, 1/2 or 1. Integer comparisons preserve the exact boundaries
  // at 0 and 1 instead of rounding a rate of 1 down into a feasible threshold.
  const numerator = 2n * (BigInt(baseline.successes) - BigInt(treatment.successes))
    + BigInt(baseline.missingOutcomeCells) * BigInt(2 * pB);
  const denominator = 2n * BigInt(treatment.missingOutcomeCells);
  if (denominator === 0n) {
    return {
      baselineMissingSuccessRate: pB,
      treatmentMissingSuccessRateMustExceed: null,
      status: numerator < 0n ? "positive-at-every-rate" : "positive-impossible"
    };
  }
  const threshold = finite(Number(numerator) / Number(denominator));
  return {
    baselineMissingSuccessRate: pB,
    treatmentMissingSuccessRateMustExceed: threshold,
    status: numerator < 0n
      ? "positive-at-every-rate"
      : numerator >= denominator ? "positive-impossible" : "requires-rate-above-threshold"
  };
}

/**
 * Diagnose selection and token censoring without changing the locked estimator.
 * Each declared task retains equal weight and all declared replicate coordinates
 * remain in the denominator. Missing binary outcomes range over [0, 1]. Missing
 * injected-token observations range over [0, infinity) unless the caller declares
 * and records a compatible upper bound. No missing-at-random assumption is made.
 */
export function computeL2Attrition(
  cells: readonly L2CellOutcome[],
  arms: readonly [L2ArmId, L2ArmId],
  options: L2AttritionOptions
): L2AttritionAnalysis {
  const indexed = validateInput(cells, arms, options);
  const taskIds = [...options.taskIds].sort();
  const plannedPairs = taskIds.length * options.reps;
  const armSummaries = arms.map((arm): L2AttritionArm => ({
    arm, plannedCells: plannedPairs, returnedCells: 0, scoredCells: 0, successes: 0,
    infraFailureCells: [], absentCells: [], missingOutcomeCells: 0, missingOutcomeRate: 0, retriedCells: []
  })) as [L2AttritionArm, L2AttritionArm];
  const tokenArms = arms.map((arm): L2AttritionTokenArm => ({
    arm, plannedCells: plannedPairs, observedUncachedCells: 0, observedCachedCells: 0, observedBothCells: 0,
    missingUncachedCells: [], missingCachedCells: [], estimatedCells: []
  })) as [L2AttritionTokenArm, L2AttritionTokenArm];
  const tokenSums: [TokenAccumulator, TokenAccumulator] = [0, 1].map(() => ({
    uncachedObserved: exactNumber(0), cachedObserved: exactNumber(0), uncachedMissing: 0, cachedMissing: 0
  })) as [TokenAccumulator, TokenAccumulator];
  const pairStatuses = STATUSES.flatMap((treatment) => STATUSES.map((baseline) => ({ treatment, baseline, pairs: 0 })));
  const tasks: L2AttritionTask[] = [];

  for (const taskId of taskIds) {
    const scored: [number, number] = [0, 0];
    const successes: [number, number] = [0, 0];
    const matchedScoredReps: number[] = [];
    const matchedDeltas: number[] = [];
    for (let rep = 0; rep < options.reps; rep += 1) {
      const pair = arms.map((arm) => indexed.get(cellKey(taskId, arm, rep)));
      const pairStates = pair.map(status);
      pairStatuses.find((entry) => entry.treatment === pairStates[0] && entry.baseline === pairStates[1])!.pairs += 1;
      if (pairStates[0] === "scored" && pairStates[1] === "scored") {
        matchedScoredReps.push(rep);
        matchedDeltas.push(Number(pair[0]!.success) - Number(pair[1]!.success));
      }
      for (const armIndex of [0, 1] as const) {
        const cell = pair[armIndex];
        const summary = armSummaries[armIndex];
        const token = tokenArms[armIndex];
        const tokenSum = tokenSums[armIndex];
        const coordinate: L2AttritionCoordinate = {
          taskId, arm: arms[armIndex], rep, ...(cell ? { cellId: cell.cellId } : {})
        };
        if (cell) {
          summary.returnedCells += 1;
          if (cell.retried) summary.retriedCells.push(cell.cellId);
          if (cell.outcome === "infra-failure") summary.infraFailureCells.push(cell.cellId);
          else {
            summary.scoredCells += 1;
            summary.successes += Number(cell.success);
            scored[armIndex] += 1;
            successes[armIndex] += Number(cell.success);
          }
        } else summary.absentCells.push(coordinate);
        if (validToken(cell?.ktokInjectedUncached)) {
          token.observedUncachedCells += 1;
          tokenSum.uncachedObserved = addExact(tokenSum.uncachedObserved, exactNumber(cell.ktokInjectedUncached));
        } else {
          token.missingUncachedCells.push(coordinate);
          tokenSum.uncachedMissing += 1;
        }
        if (validToken(cell?.ktokInjectedCached)) {
          token.observedCachedCells += 1;
          tokenSum.cachedObserved = addExact(tokenSum.cachedObserved, exactNumber(cell.ktokInjectedCached));
        } else {
          token.missingCachedCells.push(coordinate);
          tokenSum.cachedMissing += 1;
        }
        if (validToken(cell?.ktokInjectedUncached) && validToken(cell?.ktokInjectedCached)) token.observedBothCells += 1;
        if (cell?.tokenAccounting?.completeness === "estimated") token.estimatedCells.push(cell.cellId);
      }
    }
    const missing: [number, number] = [options.reps - scored[0], options.reps - scored[1]];
    const matchedMean = meanOrNull(matchedDeltas);
    tasks.push({
      taskId,
      scoredCells: scored,
      successes,
      missingOutcomeCells: missing,
      completeCaseDeltaSuccessPp: scored[0] > 0 && scored[1] > 0
        ? 100 * (successes[0] / scored[0] - successes[1] / scored[1]) : null,
      matchedScoredReps,
      matchedRepDeltaSuccessPp: matchedMean === null ? null : 100 * matchedMean,
      plannedSuccessBoundsPp: [
        100 * ((successes[0] - successes[1] - missing[1]) / options.reps),
        100 * ((successes[0] + missing[0] - successes[1]) / options.reps)
      ]
    });
  }
  for (const summary of armSummaries) {
    summary.missingOutcomeCells = summary.plannedCells - summary.scoredCells;
    summary.missingOutcomeRate = summary.missingOutcomeCells / summary.plannedCells;
    summary.infraFailureCells.sort();
    summary.retriedCells.sort();
  }
  for (const token of tokenArms) token.estimatedCells.sort();
  const completeDeltas = tasks.flatMap((task) => task.completeCaseDeltaSuccessPp === null ? [] : [task.completeCaseDeltaSuccessPp]);
  const matchedDeltas = tasks.flatMap((task) => task.matchedRepDeltaSuccessPp === null ? [] : [task.matchedRepDeltaSuccessPp]);
  // Every planned task has the same replicate count. Compute the algebraically
  // identical task-macro bounds from integer totals so cancellation cannot turn
  // an exact zero into an apparent positive/negative identification result.
  const successBounds: [number, number] = [
    100 * ((armSummaries[0].successes - armSummaries[1].successes - armSummaries[1].missingOutcomeCells) / plannedPairs),
    100 * ((armSummaries[0].successes + armSummaries[0].missingOutcomeCells - armSummaries[1].successes) / plannedPairs)
  ];
  const intercept = 100 * ((armSummaries[0].successes - armSummaries[1].successes) / plannedPairs);
  const treatmentCoefficient = 100 * armSummaries[0].missingOutcomeRate;
  const baselineCoefficient = 100 * armSummaries[1].missingOutcomeRate;
  const uncached = tokenDeltaBounds(
    [tokenSums[0].uncachedObserved, tokenSums[1].uncachedObserved],
    [tokenSums[0].uncachedMissing, tokenSums[1].uncachedMissing], options.tokenCaps?.uncachedKtok
  );
  const cached = tokenDeltaBounds(
    [tokenSums[0].cachedObserved, tokenSums[1].cachedObserved],
    [tokenSums[0].cachedMissing, tokenSums[1].cachedMissing], options.tokenCaps?.cachedKtok
  );
  const utilityTotal = (successDifference: bigint, uncachedTotal: ExactDecimal, cachedTotal: ExactDecimal): ExactDecimal =>
    addExact(addExact(
      { units: 100n * successDifference, exponent: 0 },
      negateExact(multiplyExact(uncachedTotal, exactNumber(L2_U_WEIGHTS.uncachedKtok)))
    ), negateExact(multiplyExact(cachedTotal, exactNumber(L2_U_WEIGHTS.cachedKtok))));
  const plannedUtility = reportedInterval({
    lower: uncached.upper === null || cached.upper === null ? null : utilityTotal(
      BigInt(armSummaries[0].successes) - BigInt(armSummaries[1].successes) - BigInt(armSummaries[1].missingOutcomeCells), uncached.upper, cached.upper
    ),
    upper: uncached.lower === null || cached.lower === null ? null : utilityTotal(
      BigInt(armSummaries[0].successes) + BigInt(armSummaries[0].missingOutcomeCells) - BigInt(armSummaries[1].successes), uncached.lower, cached.lower
    )
  }, plannedPairs);
  return {
    schemaVersion: "serai.l2.attrition.v1",
    role: "diagnostic-only",
    arms: [arms[0], arms[1]],
    plannedTasks: taskIds.length,
    plannedRepsPerTask: options.reps,
    plannedPairs,
    perArm: armSummaries,
    pairStatuses,
    lostTaskIds: tasks.filter((task) => task.completeCaseDeltaSuccessPp === null).map((task) => task.taskId),
    missingOutcomeRateDifferencePp: treatmentCoefficient - baselineCoefficient,
    tasks,
    success: {
      estimand: "planned-task-macro-success-difference",
      completeCase: { tasksCompared: completeDeltas.length, deltaSuccessPp: meanOrNull(completeDeltas) },
      matchedRep: {
        tasksCompared: matchedDeltas.length,
        pairsCompared: tasks.reduce((sum, task) => sum + task.matchedScoredReps.length, 0),
        deltaSuccessPp: meanOrNull(matchedDeltas)
      },
      identificationBoundsPp: successBounds,
      conclusion: conclusion({ lower: successBounds[0], upper: successBounds[1] }),
      operationalDeltaSuccessPp: intercept,
      sensitivity: {
        interceptPp: intercept,
        treatmentMissingCoefficientPp: treatmentCoefficient,
        baselineMissingCoefficientPp: baselineCoefficient,
        scenarios: [0, 0.5, 1].flatMap((pT) => [0, 0.5, 1].map((pB) => ({
          treatmentMissingSuccessRate: pT,
          baselineMissingSuccessRate: pB,
          deltaSuccessPp: 100 * ((armSummaries[0].successes - armSummaries[1].successes
            + armSummaries[0].missingOutcomeCells * pT - armSummaries[1].missingOutcomeCells * pB) / plannedPairs)
        }))),
        tippingPoints: [0, 0.5, 1].map((pB) => tippingPoint(armSummaries[0], armSummaries[1], pB))
      }
    },
    tokenCensoring: {
      population: "all-planned-cells",
      support: options.tokenCaps ? "operator-capped" : "nonnegative-unbounded",
      tokenCaps: options.tokenCaps ? { ...options.tokenCaps } : null,
      perArm: tokenArms,
      deltaKtokUncached: reportedInterval(uncached, plannedPairs),
      deltaKtokCached: reportedInterval(cached, plannedPairs),
      plannedFrozenWeightUtility: plannedUtility,
      conclusion: conclusion(plannedUtility),
      changesHeadlineU: false
    },
    limitations: [
      "Identification bounds cover the declared finite task/replicate population; they are not confidence intervals or proof of benefit on other tasks.",
      "Complete-case and matched-replicate results condition on observed outcomes. Neither corrects selection caused by infrastructure loss.",
      "Missing outcomes include infrastructure failures and absent planned cells. The sensitivity grid assigns hypothetical missing success rates, not measured outcomes.",
      "The operational interpretation counts infrastructure failures and absent cells as no delivered success; this does not assert their counterfactual checker outcome was failure.",
      "Injected tokens are recorded payload-accounting values, not provider dollars. Estimated values and cache proxies retain their original measurement limitations.",
      "Planned token and utility bounds sum the canonical recorded decimal observations before division. Exact cancellations stay zero; no epsilon discards genuine small effects.",
      options.tokenCaps
        ? "Finite token and utility bounds depend on the recorded operator cap. The cap is an assumption, never a replacement observation or a new promotion weight."
        : "Unobserved injected-token amounts have nonnegative, unbounded support; no observed maximum is silently substituted as a cap.",
      "Only final returned cells and retry flags are available. Earlier failed attempts, their outcome populations and unrecorded usage are not reconstructed.",
      "These diagnostics do not change the locked complete-case estimator, its uncertainty, headline U, certification or promotion semantics."
    ]
  };
}
