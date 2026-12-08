import type {
  L2ArmDurationSummary,
  L2ArmId,
  L2ArmContrast,
  L2ArmSpec,
  L2CellOutcome,
  L2StyleContrast,
  L2StyleMetricContrast
} from "./types.js";
import {
  L2_BOOTSTRAP_RESAMPLES,
  L2_EXACT_SIGNFLIP_MAX_TASKS,
  L2_SIGNFLIP_MONTE_CARLO_FLIPS,
  L2_U_WEIGHTS
} from "./types.js";

interface ArmTaskSummary {
  scored: number;
  successes: number;
  successRate: number;
  hasAnyTokenObservation: boolean;
  meanUncached?: number;
  meanCached?: number;
}

interface ComparedTask {
  taskId: string;
  treatment: ArmTaskSummary;
  baseline: ArmTaskSummary;
  successDeltaRate: number;
  uncachedDelta?: number;
  cachedDelta?: number;
}

interface ContrastPoint {
  deltaSuccessPp: number;
  deltaKtokUncached: number | null;
  deltaKtokCached: number | null;
  tokenEvidence: L2ArmContrast["tokenEvidence"];
  tokenEvidenceTasks: L2ArmContrast["tokenEvidenceTasks"];
  u: number | null;
}

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function computeL2ArmContrast(
  cells: L2CellOutcome[],
  arms: [L2ArmId, L2ArmId],
  opts: {
    seed: number;
    resamples?: number;
    styleExperiment?: { armSpecs: Partial<Record<L2ArmId, L2ArmSpec>> };
  }
): L2ArmContrast {
  const excludedCells = cells.filter((cell) => cell.outcome === "infra-failure").map((cell) => cell.cellId).sort();
  const scoredCells = cells.filter((cell) => cell.outcome !== "infra-failure");
  const tokenGapCells = scoredCells
    .filter((cell) => cell.ktokInjectedUncached === undefined || cell.ktokInjectedCached === undefined)
    .map((cell) => cell.cellId)
    .sort();

  const comparedTasks = buildComparedTasks(scoredCells, arms);
  if (comparedTasks.length === 0) {
    // "No comparable tasks" alone sent a live-run operator hunting task filters
    // while the hubful arm had actually contributed zero scoreable cells. Report
    // each arm's comparable-cell candidate count and name every empty arm.
    const comparableCellCounts = Object.fromEntries(
      arms.map((arm) => [arm, scoredCells.filter((cell) => cell.arm === arm).length])
    ) as Record<L2ArmId, number>;
    const infraFailureCounts = Object.fromEntries(
      arms.map((arm) => [arm, cells.filter((cell) => cell.arm === arm && cell.outcome === "infra-failure").length])
    ) as Record<L2ArmId, number>;
    const emptyArms = arms.filter((arm) => comparableCellCounts[arm] === 0);
    const firstEmptyArm = emptyArms[0];
    const firstEvidence = firstEmptyArm
      ? cells.find((cell) => cell.arm === firstEmptyArm && cell.outcome === "infra-failure")?.evidence?.[0]
      : undefined;
    throw new Error(
      `L2 contrast has no comparable tasks (comparable cells by arm: ${arms.map((arm) => `${arm}=${comparableCellCounts[arm]}`).join(", ")}; ` +
      `infra-failure cells by arm: ${arms.map((arm) => `${arm}=${infraFailureCounts[arm]}`).join(", ")})` +
      (emptyArms.length > 0 ? ` — empty arm${emptyArms.length === 1 ? "" : "s"}: ${emptyArms.join(", ")}` : "") +
      (firstEvidence ? `; first infra-failure evidence: ${firstEvidence}` : "")
    );
  }

  const point = computePoint(comparedTasks);
  const signFlip = signFlipPValue(
    comparedTasks.map((task) => task.successDeltaRate),
    opts.seed
  );
  const bootstrap = bootstrapCi(comparedTasks, opts.seed, opts.resamples ?? L2_BOOTSTRAP_RESAMPLES);
  const durationContrast = computeL2DurationContrast(cells, arms);
  const style = opts.styleExperiment
    ? computeL2StyleContrast(cells, arms, {
        seed: opts.seed,
        resamples: opts.resamples,
        armSpecs: opts.styleExperiment.armSpecs
      })
    : undefined;

  return {
    arms,
    tasksCompared: comparedTasks.length,
    deltaSuccessPp: point.deltaSuccessPp,
    deltaSuccessPpCi90: bootstrap.deltaSuccessPpCi90,
    signFlipP: signFlip.p,
    signFlipExact: signFlip.exact,
    deltaKtokUncached: point.deltaKtokUncached,
    deltaKtokCached: point.deltaKtokCached,
    tokenEvidence: point.tokenEvidence,
    tokenEvidenceTasks: point.tokenEvidenceTasks,
    u: point.u,
    uCi90: bootstrap.uCi90,
    excludedCells,
    tokenGapCells,
    ...durationContrast,
    ...(style ? { style } : {})
  };
}

function sortedCellIds(cells: readonly L2CellOutcome[]): string[] {
  return cells.map((cell) => cell.cellId).sort();
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function styleApplicationMatches(
  cell: L2CellOutcome,
  armSpecs: Partial<Record<L2ArmId, L2ArmSpec>>
): boolean {
  const expected = armSpecs[cell.arm]?.promptFragment ?? "control";
  if (expected === "control") return cell.styleApplication === undefined;
  return cell.styleApplication?.promptFragment === expected && cell.styleApplication.applied === true;
}

export function computeL2StyleContrast(
  cells: readonly L2CellOutcome[],
  arms: [L2ArmId, L2ArmId],
  opts: {
    seed: number;
    resamples?: number;
    armSpecs: Partial<Record<L2ArmId, L2ArmSpec>>;
  }
): L2StyleContrast {
  const relevant = cells.filter((cell) => cell.arm === arms[0] || cell.arm === arms[1]);
  const gatePassing = relevant.filter((cell) => cell.success);
  const gateFailedCells = sortedCellIds(relevant.filter((cell) => !cell.success));
  const applicationGaps = gatePassing.filter((cell) => !styleApplicationMatches(cell, opts.armSpecs));
  const applicationGapCells = sortedCellIds(applicationGaps);
  const applicationGapSet = new Set(applicationGapCells);
  const eligible = gatePassing.filter((cell) => !applicationGapSet.has(cell.cellId));

  const outputTokenGapCells = sortedCellIds(
    eligible.filter((cell) => !isFiniteNonNegative(cell.agentUsage?.outputTokens))
  );
  const durationGapCells = sortedCellIds(
    eligible.filter((cell) => !isFiniteNonNegative(cell.durationMs))
  );
  const fidelityGapCells = sortedCellIds(
    eligible.filter((cell) => cell.fidelityJudge?.status !== "scored")
  );

  return {
    role: "scored-style-only",
    arms,
    gateFailedCells,
    applicationGapCells,
    outputTokenGapCells,
    durationGapCells,
    fidelityGapCells,
    outputTokens: computeStyleMetric(
      eligible,
      arms,
      (cell) => cell.agentUsage?.outputTokens,
      opts.seed ^ 0x4f555450,
      opts.resamples ?? L2_BOOTSTRAP_RESAMPLES
    ),
    durationMs: computeStyleMetric(
      eligible,
      arms,
      (cell) => cell.durationMs,
      opts.seed ^ 0x44555241,
      opts.resamples ?? L2_BOOTSTRAP_RESAMPLES
    ),
    fidelityScore: computeStyleMetric(
      eligible,
      arms,
      (cell) => cell.fidelityJudge?.status === "scored" ? cell.fidelityJudge.score : undefined,
      opts.seed ^ 0x46494445,
      opts.resamples ?? L2_BOOTSTRAP_RESAMPLES,
      false
    )
  };
}

function computeStyleMetric(
  cells: readonly L2CellOutcome[],
  arms: [L2ArmId, L2ArmId],
  select: (cell: L2CellOutcome) => number | undefined,
  seed: number,
  resamples: number,
  includePercent = true
): L2StyleMetricContrast {
  const withMetric = cells.filter((cell) => isFiniteNonNegative(select(cell)));
  const taskIds = [...new Set(withMetric.map((cell) => cell.taskId))].sort();
  const taskDeltas: number[] = [];
  const taskPercentDeltas: number[] = [];
  const unpairedCells: L2CellOutcome[] = [];

  for (const taskId of taskIds) {
    const treatmentCells = withMetric.filter((cell) => cell.taskId === taskId && cell.arm === arms[0]);
    const baselineCells = withMetric.filter((cell) => cell.taskId === taskId && cell.arm === arms[1]);
    if (treatmentCells.length === 0 || baselineCells.length === 0) {
      unpairedCells.push(...treatmentCells, ...baselineCells);
      continue;
    }
    const treatment = median(treatmentCells.map((cell) => select(cell)!));
    const baseline = median(baselineCells.map((cell) => select(cell)!));
    const delta = treatment - baseline;
    taskDeltas.push(delta);
    if (includePercent && baseline !== 0) taskPercentDeltas.push(100 * delta / baseline);
  }

  if (taskDeltas.length === 0) {
    return {
      estimator: "paired-task-median",
      tasksCompared: 0,
      unpairedCells: sortedCellIds(unpairedCells)
    };
  }

  const signFlip = signFlipMedianPValue(taskDeltas, seed);
  const medianDelta = median(taskDeltas);
  const result: L2StyleMetricContrast = {
    estimator: "paired-task-median",
    tasksCompared: taskDeltas.length,
    medianDelta,
    medianDeltaCi90: bootstrapMedianCi(taskDeltas, seed, resamples),
    taskDeltaRange: [Math.min(...taskDeltas), Math.max(...taskDeltas)],
    signFlipP: signFlip.p,
    signFlipExact: signFlip.exact,
    unpairedCells: sortedCellIds(unpairedCells)
  };
  if (taskPercentDeltas.length > 0) {
    result.percentTasksCompared = taskPercentDeltas.length;
    result.medianPercentDelta = median(taskPercentDeltas);
    result.medianPercentDeltaCi90 = bootstrapMedianCi(taskPercentDeltas, seed ^ 0x50435444, resamples);
    result.taskPercentDeltaRange = [
      Math.min(...taskPercentDeltas),
      Math.max(...taskPercentDeltas)
    ];
  }
  return result;
}

function bootstrapMedianCi(values: number[], seed: number, resamples: number): [number, number] {
  const point = median(values);
  if (resamples <= 0) return [point, point];
  const rng = mulberry32(seed);
  const estimates: number[] = [];
  for (let sampleIndex = 0; sampleIndex < resamples; sampleIndex += 1) {
    const sample: number[] = [];
    for (let draw = 0; draw < values.length; draw += 1) {
      sample.push(values[Math.floor(rng() * values.length)]!);
    }
    estimates.push(median(sample));
  }
  return [percentile(estimates, 0.05), percentile(estimates, 0.95)];
}

export function signFlipMedianPValue(deltas: number[], seed: number): { p: number; exact: boolean } {
  if (deltas.every((delta) => delta === 0)) {
    return { p: 1, exact: deltas.length <= L2_EXACT_SIGNFLIP_MAX_TASKS };
  }
  const observed = Math.abs(median(deltas));
  if (deltas.length <= L2_EXACT_SIGNFLIP_MAX_TASKS) {
    const total = 2 ** deltas.length;
    let count = 0;
    for (let mask = 0; mask < total; mask += 1) {
      const signed = deltas.map((delta, index) => (mask & (1 << index) ? 1 : -1) * delta);
      if (Math.abs(median(signed)) >= observed) count += 1;
    }
    return { p: count / total, exact: true };
  }
  const rng = mulberry32(seed);
  let count = 0;
  for (let flip = 0; flip < L2_SIGNFLIP_MONTE_CARLO_FLIPS; flip += 1) {
    const signed = deltas.map((delta) => (rng() < 0.5 ? -1 : 1) * delta);
    if (Math.abs(median(signed)) >= observed) count += 1;
  }
  return { p: count / L2_SIGNFLIP_MONTE_CARLO_FLIPS, exact: false };
}

function isDurationMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function summarizeL2ArmDuration(cells: readonly L2CellOutcome[]): L2ArmDurationSummary {
  const scoreable = cells.filter((cell) => cell.outcome !== "infra-failure");
  const durations = scoreable
    .map((cell) => cell.durationMs)
    .filter(isDurationMs);

  return {
    ...(durations.length === 0
      ? {}
      : {
          meanMs: mean(durations),
          p50Ms: percentile(durations, 0.5),
          p95Ms: percentile(durations, 0.95)
        }),
    cellsWithDuration: durations.length,
    missingDurationCells: scoreable.length - durations.length
  };
}

export function computeL2DurationContrast(
  cells: readonly L2CellOutcome[],
  arms: [L2ArmId, L2ArmId]
): Pick<L2ArmContrast, "deltaDurationMs" | "duration"> {
  const relevant = cells.filter((cell) => cell.arm === arms[0] || cell.arm === arms[1]);
  const infraFailureCells = relevant.filter((cell) => cell.outcome === "infra-failure");
  const scoreable = relevant.filter((cell) => cell.outcome !== "infra-failure");
  const cellsWithDuration = scoreable.filter((cell) => isDurationMs(cell.durationMs));
  const missingDurationCells = scoreable.length - cellsWithDuration.length;
  const taskIds = [...new Set(cellsWithDuration.map((cell) => cell.taskId))].sort();
  const taskDeltas: number[] = [];

  for (const taskId of taskIds) {
    const treatment = cellsWithDuration
      .filter((cell) => cell.taskId === taskId && cell.arm === arms[0])
      .map((cell) => cell.durationMs);
    const baseline = cellsWithDuration
      .filter((cell) => cell.taskId === taskId && cell.arm === arms[1])
      .map((cell) => cell.durationMs);
    if (treatment.length === 0 || baseline.length === 0) continue;
    taskDeltas.push(mean(treatment) - mean(baseline));
  }

  return {
    ...(taskDeltas.length === 0 ? {} : { deltaDurationMs: mean(taskDeltas) }),
    duration: {
      role: "diagnostic-only",
      tasksCompared: taskDeltas.length,
      cellsWithDuration: cellsWithDuration.length,
      infraFailureCells: infraFailureCells.length,
      missingDurationCells
    }
  };
}

export function buildComparedTasks(cells: L2CellOutcome[], arms: [L2ArmId, L2ArmId]): ComparedTask[] {
  const taskIds = [...new Set(cells.map((cell) => cell.taskId))].sort();
  const compared: ComparedTask[] = [];

  for (const taskId of taskIds) {
    const treatment = summarizeTaskArm(cells, taskId, arms[0]);
    const baseline = summarizeTaskArm(cells, taskId, arms[1]);
    if (!treatment || !baseline) {
      continue;
    }
    compared.push({
      taskId,
      treatment,
      baseline,
      successDeltaRate: treatment.successRate - baseline.successRate,
      uncachedDelta:
        treatment.meanUncached === undefined || baseline.meanUncached === undefined
          ? undefined
          : treatment.meanUncached - baseline.meanUncached,
      cachedDelta:
        treatment.meanCached === undefined || baseline.meanCached === undefined
          ? undefined
          : treatment.meanCached - baseline.meanCached
    });
  }

  return compared;
}

function summarizeTaskArm(cells: L2CellOutcome[], taskId: string, arm: L2ArmId): ArmTaskSummary | undefined {
  const taskArmCells = cells.filter((cell) => cell.taskId === taskId && cell.arm === arm);
  if (taskArmCells.length === 0) {
    return undefined;
  }
  const successes = taskArmCells.filter((cell) => cell.success).length;
  const uncached = taskArmCells.map((cell) => cell.ktokInjectedUncached);
  const cached = taskArmCells.map((cell) => cell.ktokInjectedCached);
  return {
    scored: taskArmCells.length,
    successes,
    successRate: successes / taskArmCells.length,
    hasAnyTokenObservation: uncached.some((value) => value !== undefined) || cached.some((value) => value !== undefined),
    // A task-arm mean is priced only when every scored replicate contributes.
    // Averaging the available subset would conceal a cell-level telemetry gap.
    meanUncached: uncached.every((value) => value !== undefined) ? mean(uncached) : undefined,
    meanCached: cached.every((value) => value !== undefined) ? mean(cached) : undefined
  };
}

function computePoint(tasks: ComparedTask[]): ContrastPoint {
  const deltaSuccessPp = 100 * mean(tasks.map((task) => task.successDeltaRate));
  const uncachedDeltas = tasks.map((task) => task.uncachedDelta);
  const cachedDeltas = tasks.map((task) => task.cachedDelta);
  const withUncachedDelta = uncachedDeltas.filter((delta) => delta !== undefined).length;
  const withCachedDelta = cachedDeltas.filter((delta) => delta !== undefined).length;
  const withBothDeltas = tasks.filter((task) => task.uncachedDelta !== undefined && task.cachedDelta !== undefined).length;
  const hasAnyTokenObservation = tasks.some((task) =>
    task.treatment.hasAnyTokenObservation || task.baseline.hasAnyTokenObservation
  );
  const tokenEvidenceTasks = {
    compared: tasks.length,
    withUncachedDelta,
    withCachedDelta,
    withBothDeltas
  };
  const tokenEvidence: ContrastPoint["tokenEvidence"] = withBothDeltas === tasks.length
    ? "complete"
    : !hasAnyTokenObservation
      ? "missing"
      : "partial";
  const deltaKtokUncached = meanDefined(uncachedDeltas) ?? null;
  const deltaKtokCached = meanDefined(cachedDeltas) ?? null;
  // A partially or wholly unpriced contrast may still report success lift and
  // observed token deltas, but it cannot emit a promotion-consumable utility.
  // Treating an absent term as zero rewards missing telemetry.
  const u = tokenEvidence === "complete" && deltaKtokUncached !== null && deltaKtokCached !== null
    ? deltaSuccessPp -
      L2_U_WEIGHTS.uncachedKtok * deltaKtokUncached -
      L2_U_WEIGHTS.cachedKtok * deltaKtokCached
    : null;
  return { deltaSuccessPp, deltaKtokUncached, deltaKtokCached, tokenEvidence, tokenEvidenceTasks, u };
}

export function signFlipPValue(deltas: number[], seed: number): { p: number; exact: boolean } {
  if (deltas.every((delta) => delta === 0)) {
    return { p: 1, exact: deltas.length <= L2_EXACT_SIGNFLIP_MAX_TASKS };
  }

  if (deltas.length <= L2_EXACT_SIGNFLIP_MAX_TASKS) {
    return { p: exactSignFlipPValue(deltas), exact: true };
  }

  return { p: monteCarloSignFlipPValue(deltas, seed, L2_SIGNFLIP_MONTE_CARLO_FLIPS), exact: false };
}

function exactSignFlipPValue(deltas: number[]): number {
  const observed = Math.abs(mean(deltas));
  const total = 2 ** deltas.length;
  let count = 0;

  for (let mask = 0; mask < total; mask += 1) {
    let signedSum = 0;
    for (let index = 0; index < deltas.length; index += 1) {
      signedSum += (mask & (1 << index) ? 1 : -1) * deltas[index]!;
    }
    // Locked convention: compare with >= and exact float equality as-is.
    if (Math.abs(signedSum / deltas.length) >= observed) {
      count += 1;
    }
  }

  return count / total;
}

function monteCarloSignFlipPValue(deltas: number[], seed: number, flips: number): number {
  const rng = mulberry32(seed);
  const observed = Math.abs(mean(deltas));
  let count = 0;

  for (let flip = 0; flip < flips; flip += 1) {
    let signedSum = 0;
    for (const delta of deltas) {
      signedSum += (rng() < 0.5 ? -1 : 1) * delta;
    }
    if (Math.abs(signedSum / deltas.length) >= observed) {
      count += 1;
    }
  }

  return count / flips;
}

function bootstrapCi(
  tasks: ComparedTask[],
  seed: number,
  resamples: number
): { deltaSuccessPpCi90: [number, number]; uCi90: [number, number] | null } {
  const point = computePoint(tasks);
  if (resamples <= 0) {
    return {
      deltaSuccessPpCi90: [point.deltaSuccessPp, point.deltaSuccessPp],
      uCi90: point.u === null ? null : [point.u, point.u]
    };
  }

  const rng = mulberry32(seed);
  const deltaSuccessPps: number[] = [];
  const us: number[] = [];

  for (let sampleIndex = 0; sampleIndex < resamples; sampleIndex += 1) {
    const sample: ComparedTask[] = [];
    for (let draw = 0; draw < tasks.length; draw += 1) {
      sample.push(tasks[Math.floor(rng() * tasks.length)]!);
    }
    const samplePoint = computePoint(sample);
    deltaSuccessPps.push(samplePoint.deltaSuccessPp);
    if (samplePoint.u !== null) us.push(samplePoint.u);
  }

  return {
    deltaSuccessPpCi90: [percentile(deltaSuccessPps, 0.05), percentile(deltaSuccessPps, 0.95)],
    // The point estimate's evidence state governs the interval. A bootstrap
    // resample that happens to draw only priced tasks cannot rehabilitate a
    // partially-priced original comparison.
    uCi90: point.u === null ? null : [percentile(us, 0.05), percentile(us, 0.95)]
  };
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) {
    throw new Error("percentile requires at least one value");
  }
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) {
    return sorted[0]!;
  }
  // Linear interpolation between adjacent order statistics, h = (n - 1) * p.
  const position = (sorted.length - 1) * p;
  const lowerIndex = Math.floor(position);
  const upperIndex = Math.ceil(position);
  const weight = position - lowerIndex;
  return sorted[lowerIndex]! + (sorted[upperIndex]! - sorted[lowerIndex]!) * weight;
}

function mean(values: number[]): number {
  if (values.length === 0) {
    throw new Error("mean requires at least one value");
  }
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function median(values: number[]): number {
  return percentile(values, 0.5);
}

function meanDefined(values: Array<number | undefined>): number | undefined {
  const defined = values.filter((value): value is number => value !== undefined);
  if (defined.length === 0) {
    return undefined;
  }
  return mean(defined);
}
