import { mulberry32, percentile } from "./stats.js";
import { L2_BOOTSTRAP_RESAMPLES, type L2ArmId, type L2CellOutcome } from "./types.js";

/** Operator preferences, not provider prices, the frozen U weights, or promotion inputs. */
export interface L2EconomicValuation {
  id: string;
  successValueUsd: number;
  latencyValueUsdPerSecond: number;
  /** Optional non-billing penalty for estimated first-turn injected context. Avoid double-counting its billed cost. */
  contextValueUsdPerKtok: number;
}

export const L2_ILLUSTRATIVE_VALUATIONS: readonly L2EconomicValuation[] = Object.freeze(
  [1, 10, 100].flatMap((successValueUsd) => [0, 0.001].map((latencyValueUsdPerSecond) => Object.freeze({
    id: `success-${successValueUsd}-time-${latencyValueUsdPerSecond}`,
    successValueUsd,
    latencyValueUsdPerSecond,
    contextValueUsdPerKtok: 0
  })))
);

const AXES = ["successPp", "observedCostUsd", "agentDurationSeconds", "firstTurnInjectedKtok"] as const;
type Axis = typeof AXES[number];
type Vector = [number, number, number, number];
type Interval = [number, number];
type EvidenceState = "complete" | "partial" | "unobserved";
type ParetoPoint = "treatment-dominates" | "baseline-dominates" | "tradeoff" | "equivalent" | "unavailable";

export interface L2EconomicMetric {
  unit: "percentage-points" | "USD" | "seconds" | "estimated-kTokens";
  evidence: EvidenceState;
  taskIds: string[];
  unavailableTaskIds: string[];
  gapCellIds: string[];
  treatmentMean: number | null;
  baselineMean: number | null;
  delta: number | null;
  /** Pointwise empirical task-cluster interval on this metric's named cohort, not a joint dominance interval. */
  ci90: Interval | null;
}

export interface L2EconomicBreakEven {
  /** Equality at a finite threshold is a tie. Values are restricted to nonnegative operator valuations. */
  advantageWhen: "above-threshold" | "below-threshold" | "any-nonnegative-value" | "no-nonnegative-value" | "tie-at-every-value" | "unknown";
  thresholdUsdPerSuccess: number | null;
  /** Projection of simultaneous success/burden bootstrap bounds, never ratios conditional on positive resamples. */
  thresholdCi90: Interval | null;
  uncertainty: "bounded" | "success-denominator-crosses-zero" | "zero-observed-success-lift" | "insufficient-evidence";
}

export interface L2EconomicValuationResult {
  valuation: L2EconomicValuation;
  taskIds: string[];
  netValueUsdPerTask: number | null;
  /** Bonferroni-adjusted across the entire supplied valuation grid (nominal family confidence 90%). */
  simultaneousCi90: Interval | null;
  conclusion: "positive" | "negative" | "inconclusive" | "insufficient-evidence";
  breakEven: L2EconomicBreakEven;
}

export interface L2EconomicsReport {
  schemaVersion: "serai.l2.economics.v1";
  role: "diagnostic-only";
  arms: [L2ArmId, L2ArmId];
  estimator: "paired-task-macro-scored-cell-means";
  scope: "conditional-on-scoreable-outcomes";
  cohort: {
    plannedTaskIds: string[] | null;
    expectedReps: number | null;
    scoredTaskIds: string[];
    unpairedTaskIds: string[];
    unexpectedTaskIds: string[];
    unexpectedCoordinates: string[];
    missingCoordinates: string[];
    infraFailureCellIds: string[];
    retryCostCompletenessUnknownCellIds: string[];
    planComplete: boolean;
    jointTaskIds: string[];
    jointExcludedTaskIds: string[];
    jointEvidence: EvidenceState;
  };
  uncertainty: {
    method: "paired-task-cluster-percentile-bootstrap";
    seed: number;
    resamples: number;
    minTasksForConclusion: number;
    confidence: 0.9;
    /** Small grids/resample counts may not resolve an adjusted tail. Such intervals cannot support a conclusion. */
    minimumExpectedTailDraws: 10;
  };
  metrics: Record<Axis, L2EconomicMetric>;
  pareto: {
    taskIds: string[];
    point: ParetoPoint;
    /** A joint vector and its uncertainty always use identical tasks and replicates on all four axes. */
    deltas: Record<Axis, number | null>;
    simultaneousCi90: Record<Axis, Interval | null>;
    uncertainty: "treatment-dominance-supported" | "baseline-dominance-supported" | "inconclusive" | "insufficient-evidence";
    reasons: string[];
  };
  valuationSource: "illustrative-defaults" | "operator-supplied";
  valuations: L2EconomicValuationResult[];
  sensitivity: {
    point: "positive-throughout-grid" | "negative-throughout-grid" | "valuation-dependent-or-tied" | "unavailable";
    uncertainty: "positive-throughout-grid" | "negative-throughout-grid" | "not-established";
    /** A finite grid is never a claim about valuations outside that grid. */
    scope: "supplied-grid-only";
    reasons: string[];
  };
  notes: string[];
}

export interface L2EconomicsOptions {
  seed: number;
  resamples?: number;
  valuations?: readonly L2EconomicValuation[];
  minTasksForConclusion?: number;
  plannedTaskIds?: readonly string[];
  expectedReps?: number;
}

interface TaskVector {
  taskId: string;
  treatment: Array<number | null>;
  baseline: Array<number | null>;
  gaps: string[][];
}

interface JointTask {
  taskId: string;
  delta: Vector;
}

function finiteNonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function finiteResult(value: number, quantity: string): number {
  if (!Number.isFinite(value)) throw new Error(`L2 economics derived ${quantity} exceeded the finite numeric range.`);
  return value;
}

function mean(values: readonly number[]): number {
  // Dividing first avoids an overflowing raw sum even when the mean is representable.
  let total = 0;
  let correction = 0;
  for (const value of values) {
    const adjusted = value / values.length - correction;
    const next = total + adjusted;
    correction = (next - total) - adjusted;
    total = next;
  }
  return finiteResult(total, "mean");
}

function interval(values: number[], tail = 0.05): Interval | null {
  return values.length === 0 ? null : [
    finiteResult(percentile(values, tail), "interval lower endpoint"),
    finiteResult(percentile(values, 1 - tail), "interval upper endpoint")
  ];
}

function named<T>(values: readonly T[]): Record<Axis, T> {
  return Object.fromEntries(AXES.map((axis, index) => [axis, values[index]!])) as Record<Axis, T>;
}

function cellValues(cell: L2CellOutcome): Array<number | null> {
  const cost = cell.agentUsage?.costUsd;
  const source = cell.agentUsage?.source;
  return [
    cell.success ? 100 : 0,
    // Retry aggregation sums the available attempts but records no attempt-level completeness.
    !cell.retried && source !== undefined && source !== "unavailable" && finiteNonnegative(cost) ? cost : null,
    finiteNonnegative(cell.durationMs) ? cell.durationMs / 1000 : null,
    finiteNonnegative(cell.promptDelivery?.injectedTokens) ? cell.promptDelivery.injectedTokens / 1000 : null
  ];
}

function validateOptions(opts: L2EconomicsOptions, arms: [L2ArmId, L2ArmId]): {
  resamples: number;
  minTasks: number;
  valuations: L2EconomicValuation[];
} {
  if (arms[0] === arms[1]) throw new Error("L2 economics requires two distinct arms.");
  if (!Number.isSafeInteger(opts.seed)) throw new Error("L2 economics seed must be a safe integer.");
  const resamples = opts.resamples ?? L2_BOOTSTRAP_RESAMPLES;
  if (!Number.isSafeInteger(resamples) || resamples < 0 || resamples > 100_000) {
    throw new Error("L2 economics resamples must be an integer between 0 and 100000.");
  }
  const minTasks = opts.minTasksForConclusion ?? 8;
  if (!Number.isSafeInteger(minTasks) || minTasks < 2) {
    throw new Error("L2 economics minTasksForConclusion must be an integer of at least 2.");
  }
  if (opts.expectedReps !== undefined && (!Number.isSafeInteger(opts.expectedReps) || opts.expectedReps < 1)) {
    throw new Error("L2 economics expectedReps must be a positive integer.");
  }
  if (opts.plannedTaskIds && new Set(opts.plannedTaskIds).size !== opts.plannedTaskIds.length) {
    throw new Error("L2 economics plannedTaskIds must be unique.");
  }
  const valuations = (opts.valuations ?? L2_ILLUSTRATIVE_VALUATIONS).map((value) => ({ ...value }));
  if (valuations.length > 64) throw new Error("L2 economics supports at most 64 declared valuation points.");
  const ids = new Set<string>();
  for (const value of valuations) {
    if (!value.id || ids.has(value.id) || !finiteNonnegative(value.successValueUsd)
      || !finiteNonnegative(value.latencyValueUsdPerSecond) || !finiteNonnegative(value.contextValueUsdPerKtok)) {
      throw new Error("L2 economic valuations need unique nonempty ids and finite nonnegative preferences.");
    }
    ids.add(value.id);
  }
  return { resamples, minTasks, valuations };
}

function collectTasks(cells: readonly L2CellOutcome[], taskIds: readonly string[], arms: [L2ArmId, L2ArmId]): TaskVector[] {
  const grouped = new Map<string, L2CellOutcome[]>();
  for (const cell of cells) {
    if (cell.outcome === "infra-failure") continue;
    const key = JSON.stringify([cell.taskId, cell.arm]);
    const group = grouped.get(key) ?? [];
    group.push(cell);
    grouped.set(key, group);
  }
  return taskIds.flatMap((taskId) => {
    const armCells = arms.map((arm) => grouped.get(JSON.stringify([taskId, arm])) ?? []);
    if (armCells.some((group) => group.length === 0)) return [];
    const means = armCells.map((group) => {
      const values = group.map(cellValues);
      return AXES.map((_, axis) => values.every((row) => row[axis] !== null)
        ? mean(values.map((row) => row[axis]!)) : null);
    });
    const gaps = AXES.map((_, axis) => armCells.flat()
      .filter((cell) => cellValues(cell)[axis] === null).map((cell) => cell.cellId).sort());
    return [{ taskId, treatment: means[0]!, baseline: means[1]!, gaps }];
  });
}

function resampleMeans(values: readonly number[], seed: number, resamples: number): number[] {
  if (values.length === 0) return [];
  const rng = mulberry32(seed);
  return Array.from({ length: resamples }, () => {
    let total = 0;
    let correction = 0;
    for (let draw = 0; draw < values.length; draw += 1) {
      const adjusted = values[Math.floor(rng() * values.length)]! / values.length - correction;
      const next = total + adjusted;
      correction = (next - total) - adjusted;
      total = next;
    }
    return finiteResult(total, "resampled mean");
  });
}

function metric(tasks: readonly TaskVector[], axis: number, seed: number, resamples: number): L2EconomicMetric {
  const available = tasks.filter((task) => task.treatment[axis] !== null && task.baseline[axis] !== null);
  const deltas = available.map((task) => task.treatment[axis]! - task.baseline[axis]!);
  return {
    unit: (["percentage-points", "USD", "seconds", "estimated-kTokens"] as const)[axis]!,
    evidence: available.length === 0 ? "unobserved" : available.length === tasks.length ? "complete" : "partial",
    taskIds: available.map((task) => task.taskId),
    unavailableTaskIds: tasks.filter((task) => !available.includes(task)).map((task) => task.taskId),
    gapCellIds: tasks.flatMap((task) => task.gaps[axis]!).sort(),
    treatmentMean: available.length ? mean(available.map((task) => task.treatment[axis]!)) : null,
    baselineMean: available.length ? mean(available.map((task) => task.baseline[axis]!)) : null,
    delta: available.length ? mean(deltas) : null,
    ci90: interval(resampleMeans(deltas, seed, resamples))
  };
}

function bootstrapJoint(tasks: readonly JointTask[], seed: number, resamples: number): Vector[] {
  if (tasks.length === 0) return [];
  const rng = mulberry32(seed);
  return Array.from({ length: resamples }, () => {
    const total: Vector = [0, 0, 0, 0];
    const correction: Vector = [0, 0, 0, 0];
    for (let draw = 0; draw < tasks.length; draw += 1) {
      const delta = tasks[Math.floor(rng() * tasks.length)]!.delta;
      for (let axis = 0; axis < AXES.length; axis += 1) {
        const adjusted = delta[axis]! / tasks.length - correction[axis]!;
        const next = total[axis]! + adjusted;
        correction[axis] = (next - total[axis]!) - adjusted;
        total[axis] = next;
      }
    }
    return total.map((value) => finiteResult(value, "resampled joint mean")) as Vector;
  });
}

function paretoPoint(delta: Vector | null): ParetoPoint {
  if (!delta) return "unavailable";
  const favorable = [delta[0], -delta[1], -delta[2], -delta[3]];
  if (favorable.every((value) => value === 0)) return "equivalent";
  if (favorable.every((value) => value >= 0)) return "treatment-dominates";
  if (favorable.every((value) => value <= 0)) return "baseline-dominates";
  return "tradeoff";
}

function paretoUncertainty(bounds: Array<Interval | null>): L2EconomicsReport["pareto"]["uncertainty"] {
  if (bounds.some((value) => value === null)) return "insufficient-evidence";
  const favorable = bounds.map((bound, axis): Interval => axis === 0 ? bound! : [-bound![1], -bound![0]]);
  if (favorable.every(([low]) => low >= 0) && favorable.some(([low]) => low > 0)) return "treatment-dominance-supported";
  if (favorable.every(([, high]) => high <= 0) && favorable.some(([, high]) => high < 0)) return "baseline-dominance-supported";
  return "inconclusive";
}

function burden(delta: Vector, value: L2EconomicValuation): number {
  return finiteResult(delta[1] + value.latencyValueUsdPerSecond * delta[2]
    + value.contextValueUsdPerKtok * delta[3], "cost/time/context burden");
}

function netValue(delta: Vector, value: L2EconomicValuation): number {
  const successValue = finiteResult(value.successValueUsd * (delta[0] / 100), "valued success");
  const extraBurden = burden(delta, value);
  const net = finiteResult(successValue - extraBurden, "net value");
  // Arithmetic residue at an exact exchange-rate tie must not become a supported benefit.
  const roundingTolerance = 16 * Number.EPSILON * Math.max(Math.abs(successValue), Math.abs(extraBurden));
  return Math.abs(net) <= roundingTolerance ? 0 : net;
}

function breakEven(
  delta: Vector | null,
  value: L2EconomicValuation,
  samples: readonly Vector[],
  tail: number,
  evidenceSufficient: boolean
): L2EconomicBreakEven {
  const result: L2EconomicBreakEven = {
    advantageWhen: "unknown", thresholdUsdPerSuccess: null, thresholdCi90: null, uncertainty: "insufficient-evidence"
  };
  if (!delta) return result;
  const success = delta[0] / 100;
  const extraBurden = burden(delta, value);
  result.thresholdUsdPerSuccess = success === 0 ? null : finiteResult(extraBurden / success, "break-even threshold");
  if (success === 0) {
    result.advantageWhen = extraBurden < 0 ? "any-nonnegative-value"
      : extraBurden > 0 ? "no-nonnegative-value" : "tie-at-every-value";
  } else if (success > 0) {
    result.advantageWhen = extraBurden < 0 ? "any-nonnegative-value" : "above-threshold";
  } else {
    result.advantageWhen = extraBurden < 0 ? "below-threshold" : "no-nonnegative-value";
  }
  if (!evidenceSufficient) return result;
  if (success === 0) {
    result.uncertainty = "zero-observed-success-lift";
    return result;
  }
  const successBounds = interval(samples.map((sample) => sample[0] / 100), tail);
  const burdenBounds = interval(samples.map((sample) => burden(sample, value)), tail);
  if (!successBounds || !burdenBounds) return result;
  if (successBounds[0] <= 0 && successBounds[1] >= 0) {
    result.uncertainty = "success-denominator-crosses-zero";
    return result;
  }
  const corners = successBounds.flatMap((rate) => burdenBounds.map((amount) => finiteResult(amount / rate, "break-even interval")));
  result.thresholdCi90 = [Math.min(...corners), Math.max(...corners)];
  result.uncertainty = "bounded";
  return result;
}

/**
 * Offline outcome economics only. No provider call, price lookup, fallback pricing, or U/promotion mutation.
 * Each task has equal weight; every scored replicate in a task-arm must carry a metric before its mean is used.
 */
export function computeL2Economics(
  cells: readonly L2CellOutcome[],
  arms: [L2ArmId, L2ArmId],
  opts: L2EconomicsOptions
): L2EconomicsReport {
  const { resamples, minTasks, valuations } = validateOptions(opts, arms);
  const relevant = cells.filter((cell) => arms.includes(cell.arm))
    .sort((left, right) => left.taskId.localeCompare(right.taskId) || left.arm.localeCompare(right.arm) || left.rep - right.rep);
  const coordinates = new Set<string>();
  const cellIds = new Set<string>();
  for (const cell of relevant) {
    const key = JSON.stringify([cell.taskId, cell.arm, cell.rep]);
    if (!Number.isSafeInteger(cell.rep) || cell.rep < 0 || coordinates.has(key) || cellIds.has(cell.cellId)) {
      throw new Error("L2 economics requires unique cells and unique nonnegative task/arm/rep coordinates.");
    }
    coordinates.add(key);
    cellIds.add(cell.cellId);
  }
  const observedTaskIds = [...new Set(relevant.map((cell) => cell.taskId))].sort();
  const plannedTaskIds = opts.plannedTaskIds ? [...opts.plannedTaskIds].sort() : null;
  const taskIds = plannedTaskIds ?? observedTaskIds;
  const unexpectedTaskIds = plannedTaskIds ? observedTaskIds.filter((id) => !plannedTaskIds.includes(id)) : [];
  const unexpectedCoordinates = opts.expectedReps === undefined ? [] : relevant
    .filter((cell) => cell.rep >= opts.expectedReps!).map((cell) => `${cell.taskId}:${cell.arm}:r${cell.rep}`);
  const missingCoordinates: string[] = [];
  if (plannedTaskIds && opts.expectedReps !== undefined) {
    for (const taskId of plannedTaskIds) for (const arm of arms) for (let rep = 0; rep < opts.expectedReps; rep += 1) {
      if (!coordinates.has(JSON.stringify([taskId, arm, rep]))) missingCoordinates.push(`${taskId}:${arm}:r${rep}`);
    }
  }
  const infraFailureCellIds = relevant.filter((cell) => cell.outcome === "infra-failure").map((cell) => cell.cellId).sort();
  const tasks = collectTasks(relevant, taskIds, arms);
  const scoredTaskIds = tasks.map((task) => task.taskId);
  const joint = tasks.filter((task) => [...task.treatment, ...task.baseline].every((value) => value !== null))
    .map((task): JointTask => ({
      taskId: task.taskId,
      delta: task.treatment.map((value, axis) => value! - task.baseline[axis]!) as Vector
    }));
  const jointTaskIds = joint.map((task) => task.taskId);
  const planComplete = plannedTaskIds !== null && plannedTaskIds.length > 0 && opts.expectedReps !== undefined
    && missingCoordinates.length === 0 && unexpectedTaskIds.length === 0 && unexpectedCoordinates.length === 0
    && infraFailureCellIds.length === 0;
  const jointEvidence: EvidenceState = joint.length === 0 ? "unobserved" : joint.length === tasks.length ? "complete" : "partial";
  const reasons: string[] = [];
  if (!plannedTaskIds || opts.expectedReps === undefined) reasons.push("Planned task/rep cohort is undeclared; inference remains conditional on observed scored tasks.");
  else if (!planComplete) reasons.push("Planned cohort has missing, infrastructure-failure, or unexpected cells; consult attrition before any planned-population conclusion.");
  if (jointEvidence !== "complete") reasons.push(`Joint four-axis evidence is ${jointEvidence}; available-task success and spend are not interchangeable populations.`);
  if (joint.length < minTasks) reasons.push(`Only ${joint.length} jointly observed tasks; at least ${minTasks} are required for an uncertainty conclusion.`);
  const samplingSufficient = (tail: number) => resamples * tail >= 10;
  const sufficient = planComplete && jointEvidence === "complete" && joint.length >= minTasks;
  if (!samplingSufficient(0.05 / 4)) reasons.push("Too few bootstrap resamples to resolve the simultaneous four-axis tails.");
  const delta = joint.length ? AXES.map((_, axis) => mean(joint.map((task) => task.delta[axis]!))) as Vector : null;
  const samples = bootstrapJoint(joint, opts.seed, resamples);
  const paretoBounds = AXES.map((_, axis) => interval(samples.map((sample) => sample[axis]!), 0.05 / 4));
  const netTail = 0.05 / Math.max(1, valuations.length);
  // This family consists of one common success coordinate and one burden for each valuation.
  const thresholdTail = 0.05 / (1 + valuations.length);
  const valuationResults = valuations.map((value): L2EconomicValuationResult => {
    const bounds = interval(samples.map((sample) => netValue(sample, value)), netTail);
    return {
      valuation: value,
      taskIds: [...jointTaskIds],
      netValueUsdPerTask: delta ? netValue(delta, value) : null,
      simultaneousCi90: bounds,
      conclusion: !sufficient || !samplingSufficient(netTail) || !bounds ? "insufficient-evidence"
        : bounds[0] > 0 ? "positive" : bounds[1] < 0 ? "negative" : "inconclusive",
      breakEven: breakEven(delta, value, samples, thresholdTail, sufficient && samplingSufficient(thresholdTail))
    };
  });
  const pointValues = valuationResults.map((result) => result.netValueUsdPerTask);
  const sensitivityReasons = [...reasons];
  if (!samplingSufficient(netTail)) sensitivityReasons.push("Too few bootstrap resamples to resolve the supplied valuation grid's adjusted tails.");
  return {
    schemaVersion: "serai.l2.economics.v1",
    role: "diagnostic-only",
    arms: [...arms],
    estimator: "paired-task-macro-scored-cell-means",
    scope: "conditional-on-scoreable-outcomes",
    cohort: {
      plannedTaskIds, expectedReps: opts.expectedReps ?? null, scoredTaskIds,
      unpairedTaskIds: taskIds.filter((id) => !scoredTaskIds.includes(id)),
      unexpectedTaskIds, unexpectedCoordinates, missingCoordinates, infraFailureCellIds,
      retryCostCompletenessUnknownCellIds: relevant.filter((cell) => cell.retried).map((cell) => cell.cellId).sort(),
      planComplete, jointTaskIds,
      jointExcludedTaskIds: scoredTaskIds.filter((id) => !jointTaskIds.includes(id)), jointEvidence
    },
    uncertainty: {
      method: "paired-task-cluster-percentile-bootstrap", seed: opts.seed, resamples,
      minTasksForConclusion: minTasks, confidence: 0.9, minimumExpectedTailDraws: 10
    },
    metrics: named(AXES.map((_, axis) => metric(tasks, axis, opts.seed ^ (axis + 1), resamples))),
    pareto: {
      taskIds: jointTaskIds,
      point: paretoPoint(delta),
      deltas: named(AXES.map((_, axis) => delta?.[axis] ?? null)),
      simultaneousCi90: named(paretoBounds),
      uncertainty: sufficient && samplingSufficient(0.05 / 4) ? paretoUncertainty(paretoBounds) : "insufficient-evidence",
      reasons
    },
    valuationSource: opts.valuations === undefined ? "illustrative-defaults" : "operator-supplied",
    valuations: valuationResults,
    sensitivity: {
      point: pointValues.length === 0 || pointValues.some((value) => value === null) ? "unavailable"
        : pointValues.every((value) => value! > 0) ? "positive-throughout-grid"
          : pointValues.every((value) => value! < 0) ? "negative-throughout-grid" : "valuation-dependent-or-tied",
      uncertainty: valuationResults.length > 0 && valuationResults.every((result) => result.conclusion === "positive") ? "positive-throughout-grid"
        : valuationResults.length > 0 && valuationResults.every((result) => result.conclusion === "negative") ? "negative-throughout-grid" : "not-established",
      scope: "supplied-grid-only", reasons: sensitivityReasons
    },
    notes: [
      "Deltas are treatment minus baseline. Success is percentage points; smaller USD, agent duration, and injected context are preferable.",
      "Task-macro means preserve every scored replicate within an observed task-arm; bootstrap draws resample whole paired task vectors.",
      "Per-axis views can name different observed task subsets. Pareto, valuations, and break-even use the identical joint subset and cannot support a full-cohort conclusion when evidence is missing.",
      "Success and economics are conditional on scoreable outcomes. Infrastructure losses, missing coordinates, or an undeclared plan block uncertainty conclusions; separate attrition/sensitivity evidence is required.",
      "USD is recorded agentUsage.costUsd only, with a declared available source. No token-to-dollar conversion, current pricing, invoice verification, or total operating-cost claim is made.",
      "Retry aggregates do not attest per-attempt cost completeness, so retried cells remain cost gaps even when a positive or zero USD subtotal was recorded.",
      "Agent duration is accumulated adapter time, excluding setup, hooks, orchestration queues, and other unmeasured wall time.",
      "First-turn injected context uses promptDelivery.injectedTokens / 1000, a countTokens(mixed) estimate. It is neither provider-billed tokens nor all-session context; absent delivery is unknown even for hub-off.",
      "Bootstrap intervals have nominal coverage under task-cluster sampling assumptions, not finite-sample or out-of-battery guarantees; tiny task cohorts and unresolved resampling tails withhold conclusions.",
      "Pareto bounds adjust over four axes; valuation bounds adjust over the supplied grid; threshold bounds project a simultaneous success/burden rectangle. These are separate interval families.",
      "Compensated means limit floating-point error. Net-value cancellation within 16 machine epsilons of its components is a numeric tie; nonfinite derived arithmetic is an explicit error, never JSON null evidence.",
      "Default preferences are illustrative $1/$10/$100 per additional successful task and $0/$0.001 per second. Operators must choose their own values; the context preference is an additional non-billing burden and may double-count cost if misused.",
      "This diagnostic never changes frozen U, promotion, lift certification, or runtime behavior. Synthetic or historical cohort provenance remains a limit on economic generalization."
    ]
  };
}
