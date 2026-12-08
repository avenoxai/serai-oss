/**
 * Exploratory L2 generalization over an already admitted run. This module is a
 * report sidecar: it neither changes stats-v1 nor supplies promotion evidence.
 * The treatment, pairing, task macro weighting and raw intervals remain those
 * of computeL2ArmContrast. Task labels are not randomized treatment factors.
 */
import { BENCH_DIAGNOSTIC_SERAI_DOMAINS, BENCH_DIAGNOSTIC_SURFACES } from "../diagnostics.js";
import { buildComparedTasks, computeL2ArmContrast } from "./stats.js";
import {
  L2_ARM_IDS,
  L2_BOOTSTRAP_RESAMPLES,
  L2_SIGNFLIP_MONTE_CARLO_FLIPS,
  type L2ArmId,
  type L2CellOutcome,
  type L2CoverageManifest,
  type L2CoverageTaskEntry
} from "./types.js";

const FAMILIES = ["fact-recall", "needle-retrieval", "procedure", "anti-pattern", "convention", "synthesis", "abstention", "conflict", "unknown"] as const;
const STRATA = ["presence", "quality", "unknown"] as const;
const PARITIES = ["workdir", "hub-only", "unknown"] as const;
const PROVENANCES = ["real-trace", "friction", "synthetic", "unknown"] as const;
/** Exploratory familywise level; not a promotion threshold. */
export const L2_GENERALIZATION_ALPHA = 0.1;
/** Ten expected resamples in each 5% tail; a computation floor, not a coverage guarantee. */
export const L2_GENERALIZATION_MIN_RESAMPLES = 200;

export type L2GeneralizationDimension = "family" | "stratum" | "parity" | "provenance" | "surface" | "domain";
export type L2GeneralizationEvidence = "helps" | "harms" | "inconclusive" | "insufficient" | "no-evidence";

export interface L2GeneralizationEstimate {
  deltaSuccessPp: number;
  /** Existing task-cluster percentile interval; pointwise, not simultaneous. */
  deltaSuccessPpCi90: [number, number];
  /** Existing stats-v1 result, including its Monte Carlo convention. */
  signFlipP: number;
  signFlipExact: boolean;
  /** (b + 1)/(B + 1) for sampled flips, raw p for exact enumeration. */
  multiplicityInputP: number;
  holmAdjustedP: number;
  /** Two-sided resolution floor given the nonzero independent task deltas. */
  minimumTwoSidedP: number;
  bootstrapDegenerate: boolean;
}

export interface L2GeneralizationRow {
  id: string;
  dimension: L2GeneralizationDimension | "pooled" | "parity-provenance" | "leave-family-out";
  value: string;
  /** Declared eligible tasks, including tasks with no scored pair. */
  taskIds: string[];
  taskCount: number;
  observedTaskCount: number;
  comparedTaskIds: string[];
  tasksCompared: number;
  /** Includes entirely absent tasks and tasks missing one scored arm. */
  unpairedTaskIds: string[];
  nonzeroTasks: number;
  observedCellsByArm: Partial<Record<L2ArmId, number>>;
  provenanceCounts: Record<string, number>;
  estimate: L2GeneralizationEstimate | null;
  /** Conditional on observed pairs, never a population or certification verdict. */
  evidence: L2GeneralizationEvidence;
  reasons: string[];
}

export interface L2GeneralizationReport {
  schemaVersion: "serai.l2.generalization.v1";
  role: "diagnostic-only";
  arms: [L2ArmId, L2ArmId];
  estimator: "paired-task-macro";
  populationScope: "observed-paired-tasks-only";
  realWorldGeneralization: "not-established";
  seed: number;
  resamples: number;
  inference: {
    interval: "pointwise-task-cluster-percentile-90";
    multiplicity: "holm";
    alpha: number;
    /** Identical declared task subsets are the same hypothesis, even under different labels. */
    hypothesisFamily: "unique-declared-task-subsets-across-all-reported-views";
    hypothesesPlanned: number;
    hypothesesTested: number;
    untestableHypotheses: "retained-at-p-one";
    minimumTasksForDirectionalTest: number;
    minimumResamplesForDirectionalLabel: number;
    monteCarloCorrection: "plus-one-for-multiplicity-only";
  };
  pooled: L2GeneralizationRow;
  strata: Record<L2GeneralizationDimension, L2GeneralizationRow[]>;
  parityProvenance: L2GeneralizationRow[];
  /** Deletes one observed task family at a time; does not rerun or hold out tasks. */
  leaveFamilyOut: L2GeneralizationRow[];
  warnings: string[];
  limitations: string[];
}

export interface L2GeneralizationInput {
  cells: readonly L2CellOutcome[];
  coverage: L2CoverageManifest;
  arms: [L2ArmId, L2ArmId];
  seed: number;
  resamples?: number;
}

interface TaskLabels {
  taskId: string;
  family: string[];
  stratum: string[];
  parity: string[];
  provenance: string[];
  surface: string[];
  domain: string[];
}

const DIMENSIONS: readonly L2GeneralizationDimension[] = ["family", "stratum", "parity", "provenance", "surface", "domain"];
const LEVELS: Record<L2GeneralizationDimension, readonly string[]> = {
  family: FAMILIES,
  stratum: STRATA,
  parity: PARITIES,
  provenance: PROVENANCES,
  surface: BENCH_DIAGNOSTIC_SURFACES,
  domain: BENCH_DIAGNOSTIC_SERAI_DOMAINS
};

function one(value: unknown, allowed: readonly string[]): string[] {
  return [typeof value === "string" && allowed.includes(value) ? value : "unknown"];
}

function many(value: unknown, allowed: readonly string[]): string[] {
  if (!Array.isArray(value) || value.length === 0) return ["unknown"];
  return [...new Set(value.flatMap((item) => one(item, allowed)))].sort();
}

function normalizeTask(task: L2CoverageTaskEntry): TaskLabels {
  return {
    taskId: task.taskId,
    family: one(task.family, FAMILIES),
    stratum: one(task.stratum, STRATA),
    parity: one(task.parity, PARITIES),
    provenance: one(task.provenance, PROVENANCES),
    surface: many(task.surface, BENCH_DIAGNOSTIC_SURFACES),
    domain: many(task.seraiDomain, BENCH_DIAGNOSTIC_SERAI_DOMAINS)
  };
}

function validateInput(input: L2GeneralizationInput): void {
  if (!Array.isArray(input.arms) || input.arms.length !== 2 || input.arms[0] === input.arms[1] ||
      input.arms.some((arm) => !(L2_ARM_IDS as readonly string[]).includes(arm))) {
    throw new Error("L2 generalization requires two distinct known arms");
  }
  if (!Number.isSafeInteger(input.seed)) throw new Error("L2 generalization requires an integer seed");
  if (input.resamples !== undefined && (!Number.isSafeInteger(input.resamples) || input.resamples < 1)) {
    throw new Error("L2 generalization requires positive integer bootstrap resamples");
  }
  if (!Array.isArray(input.coverage?.tasks) || !Array.isArray(input.cells)) {
    throw new Error("L2 generalization requires coverage tasks and cells");
  }
  const tasks = new Map<string, L2CoverageTaskEntry>();
  for (const task of input.coverage.tasks) {
    if (!task || typeof task.taskId !== "string" || !task.taskId.trim()) {
      throw new Error("L2 generalization requires nonempty coverage task identities");
    }
    if (tasks.has(task.taskId)) throw new Error(`L2 generalization has duplicate coverage task: ${task.taskId}`);
    tasks.set(task.taskId, task);
  }
  const coordinates = new Set<string>();
  for (const cell of input.cells) {
    if (!input.arms.includes(cell.arm)) continue;
    const task = tasks.get(cell.taskId);
    if (!task) throw new Error(`L2 generalization has an unjoined task: ${cell.taskId}`);
    if (cell.family !== task.family || cell.stratum !== task.stratum) {
      throw new Error(`L2 generalization metadata disagrees for task: ${cell.taskId}`);
    }
    if (!Number.isSafeInteger(cell.rep) || cell.rep < 0) {
      throw new Error(`L2 generalization has an invalid replicate: ${cell.cellId}`);
    }
    const coordinate = JSON.stringify([cell.taskId, cell.arm, cell.rep]);
    if (coordinates.has(coordinate)) throw new Error(`L2 generalization has a duplicate cell coordinate: ${cell.cellId}`);
    coordinates.add(coordinate);
    if (!["success", "failure", "timeout", "infra-failure"].includes(cell.outcome) || cell.success !== (cell.outcome === "success")) {
      throw new Error(`L2 generalization has an inconsistent outcome: ${cell.cellId}`);
    }
  }
}

/**
 * Computes all views before interpreting any p-value. Holm step-down correction
 * controls the displayed family of hypotheses even when surface/domain labels
 * overlap (Holm, 1979, https://www.jstor.org/stable/4615733).
 *
 * Sampled sign-flips retain stats-v1's raw p, while the multiple-testing input
 * uses (b+1)/(B+1), so zero sampled exceedances is never certainty (Phipson &
 * Smyth, 2010, https://doi.org/10.2202/1544-6115.1585). Neither adjustment is fed
 * back into L2ArmContrast, U, lift certification or promotion.
 */
export function computeL2Generalization(input: L2GeneralizationInput): L2GeneralizationReport {
  validateInput(input);
  const resamples = input.resamples ?? L2_BOOTSTRAP_RESAMPLES;
  const tasks = input.coverage.tasks.map(normalizeTask).sort((a, b) => a.taskId.localeCompare(b.taskId));
  const cells = input.cells.filter((cell) => input.arms.includes(cell.arm));
  const paired = buildComparedTasks(cells.filter((cell) => cell.outcome !== "infra-failure"), input.arms);
  const deltas = new Map(paired.map((task) => [task.taskId, task.successDeltaRate]));
  const observedTasks = new Set(cells.map((cell) => cell.taskId));
  const memo = new Map<string, L2GeneralizationEstimate | null>();
  const rows: L2GeneralizationRow[] = [];
  const minimumTasksForDirectionalTest = Math.ceil(Math.log2(2 / L2_GENERALIZATION_ALPHA));

  function row(dimension: L2GeneralizationRow["dimension"], value: string, selected: TaskLabels[]): L2GeneralizationRow {
    const taskIds = selected.map((task) => task.taskId);
    const selectedIds = new Set(taskIds);
    const comparedTaskIds = taskIds.filter((taskId) => deltas.has(taskId));
    const nonzeroTasks = comparedTaskIds.filter((taskId) => deltas.get(taskId) !== 0).length;
    const selectedCells = cells.filter((cell) => selectedIds.has(cell.taskId));
    const hypothesisKey = JSON.stringify(taskIds);
    let estimate = memo.get(hypothesisKey) ?? null;
    if (!memo.has(hypothesisKey) && comparedTaskIds.length > 0) {
      const contrast = computeL2ArmContrast(selectedCells, input.arms, { seed: input.seed, resamples });
      const b = Math.round(contrast.signFlipP * L2_SIGNFLIP_MONTE_CARLO_FLIPS);
      estimate = {
        deltaSuccessPp: contrast.deltaSuccessPp,
        deltaSuccessPpCi90: contrast.deltaSuccessPpCi90,
        signFlipP: contrast.signFlipP,
        signFlipExact: contrast.signFlipExact,
        multiplicityInputP: contrast.signFlipExact
          ? contrast.signFlipP
          : (b + 1) / (L2_SIGNFLIP_MONTE_CARLO_FLIPS + 1),
        holmAdjustedP: 1,
        minimumTwoSidedP: nonzeroTasks === 0 ? 1 : Math.min(1, 2 ** (1 - nonzeroTasks)),
        bootstrapDegenerate: contrast.deltaSuccessPpCi90[0] === contrast.deltaSuccessPpCi90[1]
      };
    }
    // The declared hypothesis survives loss of every scored pair. Reserving it
    // at p=1 prevents missingness from reducing the multiplicity correction.
    if (taskIds.length > 0 && !memo.has(hypothesisKey)) memo.set(hypothesisKey, estimate);
    const provenanceCounts: Record<string, number> = Object.fromEntries(PROVENANCES.map((kind) => [kind, 0]));
    for (const task of selected) provenanceCounts[task.provenance[0]!]! += 1;
    const result: L2GeneralizationRow = {
      id: `${dimension}:${value}`,
      dimension,
      value,
      taskIds,
      taskCount: taskIds.length,
      observedTaskCount: taskIds.filter((taskId) => observedTasks.has(taskId)).length,
      comparedTaskIds,
      tasksCompared: comparedTaskIds.length,
      unpairedTaskIds: taskIds.filter((taskId) => !deltas.has(taskId)),
      nonzeroTasks,
      observedCellsByArm: Object.fromEntries(input.arms.map((arm) => [arm, selectedCells.filter((cell) => cell.arm === arm).length])),
      provenanceCounts,
      estimate,
      evidence: "no-evidence",
      reasons: []
    };
    rows.push(result);
    return result;
  }

  const pooled = row("pooled", "observed cohort", tasks);
  const strata = Object.fromEntries(DIMENSIONS.map((dimension) => [
    dimension,
    LEVELS[dimension].map((value) => row(dimension, value, tasks.filter((task) => task[dimension].includes(value))))
  ])) as Record<L2GeneralizationDimension, L2GeneralizationRow[]>;
  const parityProvenance = PARITIES.flatMap((parity) => PROVENANCES.map((provenance) =>
    row("parity-provenance", `${parity} / ${provenance}`, tasks.filter((task) =>
      task.parity.includes(parity) && task.provenance.includes(provenance)))));
  const leaveFamilyOut = FAMILIES.filter((family) => tasks.some((task) => task.family.includes(family)))
    .map((family) => row("leave-family-out", family, tasks.filter((task) => !task.family.includes(family))));

  // Identical subsets under different labels reuse an estimate and one test.
  // Sparse, flat, incomplete and wholly unpaired declared subsets remain in the
  // family. No p-based or outcome-availability filter selects the family.
  const hypotheses = [...memo.entries()].sort(([leftKey, left], [rightKey, right]) =>
    (left?.multiplicityInputP ?? 1) - (right?.multiplicityInputP ?? 1) || leftKey.localeCompare(rightKey));
  let adjusted = 0;
  for (let index = 0; index < hypotheses.length; index += 1) {
    const estimate = hypotheses[index]![1];
    adjusted = Math.min(1, Math.max(adjusted, (hypotheses.length - index) * (estimate?.multiplicityInputP ?? 1)));
    if (estimate) estimate.holmAdjustedP = adjusted;
  }
  for (const result of rows) {
    const estimate = result.estimate;
    if (!estimate) {
      result.reasons.push(result.taskCount === 0 ? "No declared tasks in this view." : "No tasks have scored observations in both arms.");
      continue;
    }
    if (resamples < L2_GENERALIZATION_MIN_RESAMPLES) {
      result.evidence = "insufficient";
      result.reasons.push(`Only ${resamples} bootstrap resamples; directional labels require at least ${L2_GENERALIZATION_MIN_RESAMPLES} (ten expected draws in each 5% tail).`);
    } else if (result.tasksCompared < minimumTasksForDirectionalTest ||
        (result.nonzeroTasks > 0 && estimate.minimumTwoSidedP > L2_GENERALIZATION_ALPHA)) {
      result.evidence = "insufficient";
      result.reasons.push(`Too few independent informative tasks: the two-sided sign-flip resolution is ${estimate.minimumTwoSidedP}.`);
    } else if (estimate.holmAdjustedP <= L2_GENERALIZATION_ALPHA && estimate.deltaSuccessPpCi90[0] > 0) {
      result.evidence = "helps";
    } else if (estimate.holmAdjustedP <= L2_GENERALIZATION_ALPHA && estimate.deltaSuccessPpCi90[1] < 0) {
      result.evidence = "harms";
    } else {
      result.evidence = "inconclusive";
      result.reasons.push("The pointwise interval and multiplicity-adjusted test do not jointly support a direction; this is not equivalence.");
    }
    if (estimate.bootstrapDegenerate) {
      result.reasons.push("The empirical bootstrap interval collapsed; it does not prove population certainty.");
    }
    if (result.unpairedTaskIds.length > 0) {
      result.reasons.push(`${result.unpairedTaskIds.length} declared tasks have no scored pair; the estimate is conditional on surviving pairs.`);
    }
    if (Object.values(result.provenanceCounts).filter((count) => count > 0).length > 1) {
      result.reasons.push("This view mixes task provenance; its pooled estimate is not a real-work generalization claim.");
    }
    if (result.dimension === "surface") {
      result.reasons.push("Surface is declared task metadata, not proof that cells ran through this client.");
    }
  }

  const warnings: string[] = [];
  const workdir = strata.parity.find((group) => group.value === "workdir")!;
  if ((pooled.estimate?.deltaSuccessPp ?? 0) > 0 && workdir.evidence !== "helps") {
    warnings.push("Positive pooled lift does not establish benefit on tasks with workdir information parity.");
  }
  const realTrace = strata.provenance.find((group) => group.value === "real-trace")!;
  if (realTrace.tasksCompared === 0) warnings.push("No paired real-trace tasks; synthetic and friction fixtures cannot fill this evidence gap.");
  for (const dimension of DIMENSIONS) {
    const unknown = strata[dimension].find((group) => group.value === "unknown");
    if (unknown && unknown.taskCount > 0) warnings.push(`${unknown.taskCount} tasks have unknown ${dimension} metadata.`);
  }
  const fragile = leaveFamilyOut.filter((group) => (pooled.estimate?.deltaSuccessPp ?? 0) > 0 &&
    (group.estimate === null || group.estimate.deltaSuccessPp <= 0));
  if (fragile.length > 0) warnings.push(`Positive pooled lift disappears after excluding: ${fragile.map((group) => group.value).join(", ")}.`);

  return {
    schemaVersion: "serai.l2.generalization.v1",
    role: "diagnostic-only",
    arms: [...input.arms],
    estimator: "paired-task-macro",
    populationScope: "observed-paired-tasks-only",
    realWorldGeneralization: "not-established",
    seed: input.seed,
    resamples,
    inference: {
      interval: "pointwise-task-cluster-percentile-90",
      multiplicity: "holm",
      alpha: L2_GENERALIZATION_ALPHA,
      hypothesisFamily: "unique-declared-task-subsets-across-all-reported-views",
      hypothesesPlanned: hypotheses.length,
      hypothesesTested: hypotheses.filter(([, estimate]) => estimate !== null).length,
      untestableHypotheses: "retained-at-p-one",
      minimumTasksForDirectionalTest,
      minimumResamplesForDirectionalLabel: L2_GENERALIZATION_MIN_RESAMPLES,
      monteCarloCorrection: "plus-one-for-multiplicity-only"
    },
    pooled,
    strata,
    parityProvenance,
    leaveFamilyOut,
    warnings,
    limitations: [
      "All effects condition on the observed scored task pairs. Use attrition sensitivity before interpreting losses or missing task arms.",
      "Synthetic, friction and real-trace are task provenance classes. Source-derived fixtures are not a random sample of real agent work; no automatic real-world generalization follows.",
      "Families, information parity and provenance can be confounded. Marginal differences do not identify which label causes an effect; the parity-by-provenance view exposes part of this overlap.",
      "Surface and domain views overlap. Each task appears once within each view; these rows must not be summed into additional independent evidence.",
      "Surface labels describe task targets, not the observed agent adapter. A task labeled for several clients is not a cross-client experiment.",
      "The task bootstrap treats distinct task IDs as independent and representative of a target. Repeats do not add independent tasks, and related tasks can still overstate effective support.",
      "Intervals are pointwise empirical 90% intervals, not simultaneous bands. Helps/harms additionally require Holm-adjusted two-sided sign-flip evidence, conditional on exchangeable task signs under the null.",
      "Every nonempty declared task subset remains in the multiplicity family; untestable subsets reserve p=1 rather than shrinking the family after outcome loss.",
      "The 200-resample minimum for directional labels is only a computational tail-resolution floor, not a guarantee of confidence-interval coverage or adequate task diversity.",
      "Leave-family-out recomputes the same observed data after excluding a family. It is influence sensitivity, not held-out validation or an estimate for unseen families.",
      "This report changes no frozen U weight, L2ArmContrast, certification requirement or promotion decision."
    ]
  };
}
