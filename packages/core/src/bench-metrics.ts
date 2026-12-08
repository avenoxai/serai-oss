import type { BenchExperimentEventRecord } from "./bench-trace/index.js";
import type { HubDataset, UUID } from "./types.js";

export type BenchLiftContrast = "hub-incumbent_vs_hub-off" | "hub-candidate_vs_hub-incumbent";

export interface BenchLiftProjectionRow {
  runId: string;
  adapter: string;
  battery: string;
  codeVersion: string;
  treatmentTuningVersion: string;
  baselineTuningVersion: string;
  completedAt: string;
  contrast: BenchLiftContrast;
  tasksCompared: number;
  deltaSuccessPp: number;
}

export interface BenchLiftProjection {
  windowDays: number;
  windowStart: string;
  windowEnd: string;
  eventsConsidered: number;
  rows: BenchLiftProjectionRow[];
  skipped: Array<{
    runId?: string;
    adapter?: string;
    battery?: string;
    codeVersion?: string;
    contrast?: BenchLiftContrast;
    reason: string;
  }>;
}

export interface ComputeBenchLiftProjectionOptions {
  windowDays?: number;
  now?: string | Date;
  /**
   * Bench experiment events are an explicit read input because HubDataset does not hydrate
   * `bench_experiment_events`. Hosts read them through HubStore.listBenchExperimentEvents()
   * (using the projection window start as `since`) and pass the returned rows here.
   */
  events?: readonly BenchExperimentEventRecord[];
}

export interface BenchFamilyContrastCell {
  family?: unknown;
  arm: string;
  success: boolean;
  ktokInjectedUncached?: number;
  ktokInjectedCached?: number;
}

export interface BenchFamilyArmSummary {
  cellCount: number;
  successRate: number | null;
}

export interface BenchFamilyContrast {
  family: string;
  arms: readonly [treatment: string, baseline: string];
  perArm: Record<string, BenchFamilyArmSummary>;
  deltaSuccessPp: number | null;
  deltaKtokUncached: number | null;
  deltaKtokCached: number | null;
}

interface ScoredCell {
  taskId: string;
  arm: BenchExperimentEventRecord["arm"];
  tuningVersion: string;
  success: boolean;
}

interface ExperimentCohort {
  runId: string;
  adapter: string;
  battery: string;
  codeVersion: string;
  completedAt: string;
  cells: ScoredCell[];
  observedByArm: Map<BenchExperimentEventRecord["arm"], number>;
  expectedByArm: Map<BenchExperimentEventRecord["arm"], number>;
  invalidReason?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function normalizedFamily(value: unknown): string {
  if (typeof value !== "string") return "unknown";
  const normalized = value.trim();
  return normalized.length === 0 || normalized.toLowerCase() === "unknown"
    ? "unknown"
    : normalized;
}

function meanFinite(values: readonly (number | undefined)[]): number | null {
  const finite = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (finite.length === 0) return null;
  return finite.reduce((sum, value) => sum + value, 0) / finite.length;
}

/**
 * Computes treatment-minus-baseline family contrasts without depending on the
 * L2 report implementation. Both requested arms are represented for every
 * family, including when one arm has zero cells.
 */
export function computeBenchFamilyContrasts(
  cells: readonly BenchFamilyContrastCell[],
  arms: readonly [treatment: string, baseline: string]
): BenchFamilyContrast[] {
  const grouped = new Map<string, BenchFamilyContrastCell[]>();
  for (const cell of cells) {
    const family = normalizedFamily(cell.family);
    const familyCells = grouped.get(family) ?? [];
    familyCells.push(cell);
    grouped.set(family, familyCells);
  }

  return [...grouped.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([family, familyCells]) => {
      const armCells = arms.map((arm) => familyCells.filter((cell) => cell.arm === arm));
      const perArm = Object.fromEntries(
        arms.map((arm, index) => {
          const cellsForArm = armCells[index]!;
          return [arm, {
            cellCount: cellsForArm.length,
            successRate: cellsForArm.length === 0
              ? null
              : cellsForArm.filter((cell) => cell.success).length / cellsForArm.length
          }];
        })
      );
      const treatmentRate = perArm[arms[0]]!.successRate;
      const baselineRate = perArm[arms[1]]!.successRate;
      const treatmentUncached = meanFinite(armCells[0]!.map((cell) => cell.ktokInjectedUncached));
      const baselineUncached = meanFinite(armCells[1]!.map((cell) => cell.ktokInjectedUncached));
      const treatmentCached = meanFinite(armCells[0]!.map((cell) => cell.ktokInjectedCached));
      const baselineCached = meanFinite(armCells[1]!.map((cell) => cell.ktokInjectedCached));

      return {
        family,
        arms,
        perArm,
        deltaSuccessPp: treatmentRate === null || baselineRate === null
          ? null
          : (treatmentRate - baselineRate) * 100,
        deltaKtokUncached: treatmentUncached === null || baselineUncached === null
          ? null
          : treatmentUncached - baselineUncached,
        deltaKtokCached: treatmentCached === null || baselineCached === null
          ? null
          : treatmentCached - baselineCached
      };
    });
}

function normalizeWindowDays(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 7;
  const normalized = Math.floor(value);
  return normalized >= 1 ? normalized : 7;
}

function computeContrast(
  cells: readonly ScoredCell[],
  treatment: BenchExperimentEventRecord["arm"],
  baseline: BenchExperimentEventRecord["arm"]
): {
  tasksCompared: number;
  deltaSuccessPp: number;
  treatmentTuningVersion: string;
  baselineTuningVersion: string;
} | undefined {
  const treatmentTunings = [...new Set(cells.filter((cell) => cell.arm === treatment).map((cell) => cell.tuningVersion))];
  const baselineTunings = [...new Set(cells.filter((cell) => cell.arm === baseline).map((cell) => cell.tuningVersion))];
  if (treatmentTunings.length !== 1 || baselineTunings.length !== 1) return undefined;
  const taskIds = [...new Set(cells.map((cell) => cell.taskId))].sort();
  const taskDeltas: number[] = [];

  for (const taskId of taskIds) {
    const treatmentCells = cells.filter((cell) => cell.taskId === taskId && cell.arm === treatment);
    const baselineCells = cells.filter((cell) => cell.taskId === taskId && cell.arm === baseline);
    if (treatmentCells.length === 0 || baselineCells.length === 0) continue;
    const treatmentRate = treatmentCells.filter((cell) => cell.success).length / treatmentCells.length;
    const baselineRate = baselineCells.filter((cell) => cell.success).length / baselineCells.length;
    taskDeltas.push(treatmentRate - baselineRate);
  }

  if (taskDeltas.length === 0) return undefined;
  return {
    tasksCompared: taskDeltas.length,
    deltaSuccessPp: 100 * taskDeltas.reduce((sum, value) => sum + value, 0) / taskDeltas.length,
    treatmentTuningVersion: treatmentTunings[0]!,
    baselineTuningVersion: baselineTunings[0]!
  };
}

export function computeBenchLiftProjection(
  _dataset: HubDataset,
  scope: { workspaceId: UUID; projectId?: UUID },
  options: ComputeBenchLiftProjectionOptions = {}
): BenchLiftProjection {
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.parse(options.now ?? new Date().toISOString());
  if (!Number.isFinite(nowMs)) throw new Error(`Bench lift projection now is invalid: ${String(options.now)}.`);
  const windowDays = normalizeWindowDays(options.windowDays);
  const windowStartMs = nowMs - windowDays * DAY_MS;
  const rows: BenchLiftProjectionRow[] = [];
  const skipped: BenchLiftProjection["skipped"] = [];
  const grouped = new Map<string, ExperimentCohort>();
  let eventsConsidered = 0;

  for (const event of options.events ?? []) {
    if (event.workspaceId !== scope.workspaceId) continue;
    if (scope.projectId !== undefined && event.projectId !== scope.projectId) continue;
    const completedAtMs = Date.parse(event.completedAt);
    if (!Number.isFinite(completedAtMs) || completedAtMs < windowStartMs || completedAtMs > nowMs) continue;
    eventsConsidered += 1;
    const lineage = [event.runId, event.adapter, event.battery, event.codeVersion, event.tuningVersion];
    if (
      event.runStatus !== "completed" ||
      lineage.some((value) => typeof value !== "string" || value.trim().length === 0 || value.trim().toLowerCase() === "unknown")
    ) {
      skipped.push({
        runId: event.runId,
        adapter: event.adapter,
        battery: event.battery,
        codeVersion: event.codeVersion,
        reason: "bench experiment event is missing completed structured lineage"
      });
      continue;
    }
    // Tuning is arm-specific evidence within one run cohort. Including it in the
    // cohort key would split treatment and baseline into separate experiments.
    const key = JSON.stringify([event.runId, event.adapter, event.battery, event.codeVersion]);
    const group: ExperimentCohort = grouped.get(key) ?? {
      runId: event.runId,
      adapter: event.adapter,
      battery: event.battery,
      codeVersion: event.codeVersion,
      completedAt: event.completedAt,
      cells: [],
      observedByArm: new Map<BenchExperimentEventRecord["arm"], number>(),
      expectedByArm: new Map<BenchExperimentEventRecord["arm"], number>()
    };
    if (event.completedAt.localeCompare(group.completedAt) > 0) group.completedAt = event.completedAt;
    group.observedByArm.set(event.arm, (group.observedByArm.get(event.arm) ?? 0) + 1);
    const previousExpected = group.expectedByArm.get(event.arm);
    if (previousExpected !== undefined && previousExpected !== event.expectedArmCells) {
      group.invalidReason = `${event.arm} has conflicting expected cell counts`;
    }
    group.expectedByArm.set(event.arm, event.expectedArmCells);
    if (event.metadata?.outcome !== "infra-failure") {
      group.cells.push({
        taskId: event.scenarioId,
        arm: event.arm,
        tuningVersion: event.tuningVersion,
        success: event.metadata?.success === true
      });
    }
    grouped.set(key, group);
  }

  if (eventsConsidered === 0) {
    skipped.push({ reason: `no completed bench experiment events inside the ${windowDays}d window` });
  } else if (grouped.size === 0) {
    skipped.push({ reason: `no bench experiment events with valid structured lineage inside the ${windowDays}d window` });
  }

  const contrasts = [
    ["hub-incumbent", "hub-off", "hub-incumbent_vs_hub-off"],
    ["hub-candidate", "hub-incumbent", "hub-candidate_vs_hub-incumbent"]
  ] as const;
  const cohorts = [...grouped.values()].sort((left, right) =>
    left.completedAt.localeCompare(right.completedAt) ||
    left.adapter.localeCompare(right.adapter) ||
    left.battery.localeCompare(right.battery) ||
    left.runId.localeCompare(right.runId));
  for (const group of cohorts) {
    const incompleteArm = [...group.expectedByArm.entries()].find(
      ([arm, expected]) => group.observedByArm.get(arm) !== expected
    );
    if (group.invalidReason || incompleteArm) {
      skipped.push({
        runId: group.runId,
        adapter: group.adapter,
        battery: group.battery,
        codeVersion: group.codeVersion,
        reason: group.invalidReason ??
          `${incompleteArm![0]} cohort is incomplete: observed ${group.observedByArm.get(incompleteArm![0]) ?? 0}/${incompleteArm![1]} cells`
      });
      continue;
    }
    for (const [treatment, baseline, contrast] of contrasts) {
      const result = computeContrast(group.cells, treatment, baseline);
      if (!result) {
        skipped.push({
          runId: group.runId,
          adapter: group.adapter,
          battery: group.battery,
          codeVersion: group.codeVersion,
          contrast,
          reason: `no comparable single-tuning tasks for ${contrast} in completed run ${group.runId}`
        });
        continue;
      }
      rows.push({
        runId: group.runId,
        adapter: group.adapter,
        battery: group.battery,
        codeVersion: group.codeVersion,
        completedAt: group.completedAt,
        contrast,
        ...result
      });
    }
  }

  return {
    windowDays,
    windowStart: new Date(windowStartMs).toISOString(),
    windowEnd: new Date(nowMs).toISOString(),
    eventsConsidered,
    rows,
    skipped
  };
}
