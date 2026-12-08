import {
  BENCH_DIAGNOSTIC_FAILURE_CLASSES,
  BENCH_DIAGNOSTIC_SCORING_ROLES,
  BENCH_DIAGNOSTIC_SERAI_DOMAINS,
  BENCH_DIAGNOSTIC_SURFACES,
  normalizeBenchDiagnosticLabels
} from "../diagnostics.js";
import type {
  BenchDiagnosticFailureClass,
  BenchDiagnosticScoringRole,
  BenchDiagnosticSeraiDomain,
  BenchDiagnosticSurface
} from "../types.js";
import type {
  L2CheckerType,
  L2CoverageGroups,
  L2CoverageManifest,
  L2CoverageTaskEntry,
  L2InformationParity,
  L2NormalizedDiagnosticLabels,
  L2Stratum,
  L2TaskFamily,
  L2TaskProvenance,
  L2TaskSpec
} from "./types.js";

const L2_CHECKER_TYPES = Object.freeze(["typescript-module", "javascript-module", "shell", "unknown"] satisfies L2CheckerType[]);
const L2_FAMILIES = Object.freeze([
  "fact-recall",
  "needle-retrieval",
  "procedure",
  "anti-pattern",
  "convention",
  "synthesis",
  "abstention",
  "conflict"
] satisfies L2TaskFamily[]);
const L2_STRATA = Object.freeze(["presence", "quality"] satisfies L2Stratum[]);
const L2_PARITIES = Object.freeze(["workdir", "hub-only"] satisfies L2InformationParity[]);
const L2_PROVENANCE_KINDS = Object.freeze(["real-trace", "friction", "synthetic"] satisfies L2TaskProvenance["kind"][]);

function zeroRecord<T extends string>(keys: readonly T[]): Record<T, number> {
  return Object.fromEntries(keys.map((key) => [key, 0])) as Record<T, number>;
}

function emptyGroups(): L2CoverageGroups {
  return {
    byBatteryVersion: {},
    byTaskId: {},
    byFamily: zeroRecord(L2_FAMILIES),
    byStratum: zeroRecord(L2_STRATA),
    byParity: zeroRecord(L2_PARITIES),
    byProvenance: zeroRecord(L2_PROVENANCE_KINDS),
    bySurface: zeroRecord(BENCH_DIAGNOSTIC_SURFACES),
    byFailureClass: zeroRecord(BENCH_DIAGNOSTIC_FAILURE_CLASSES),
    byScoringRole: zeroRecord(BENCH_DIAGNOSTIC_SCORING_ROLES),
    byCheckerType: zeroRecord(L2_CHECKER_TYPES),
    bySeraiDomain: zeroRecord(BENCH_DIAGNOSTIC_SERAI_DOMAINS)
  };
}

function increment<T extends string>(group: Record<T, number>, key: T, amount = 1): void {
  group[key] = (group[key] ?? 0) + amount;
}

export function l2CheckerTypeFromModule(checkerModule: string): L2CheckerType {
  const lower = checkerModule.toLowerCase();
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts") || lower.endsWith(".tsx")) {
    return "typescript-module";
  }
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "javascript-module";
  if (lower.endsWith(".sh")) return "shell";
  return "unknown";
}

export function normalizeL2TaskDiagnosticLabels(task: L2TaskSpec): L2NormalizedDiagnosticLabels {
  return normalizeBenchDiagnosticLabels(task);
}

export function buildL2CoverageTaskEntry(input: { batteryVersion: string; task: L2TaskSpec }): L2CoverageTaskEntry {
  const labels = normalizeL2TaskDiagnosticLabels(input.task);
  return {
    batteryVersion: input.batteryVersion,
    taskId: input.task.taskId,
    family: input.task.family,
    stratum: input.task.stratum,
    parity: input.task.parity,
    provenance: input.task.provenance.kind,
    checkerType: l2CheckerTypeFromModule(input.task.expected.checkerModule),
    checkerModule: input.task.expected.checkerModule,
    ...labels
  };
}

export interface L2CoverageBatteryInput {
  batteryVersion: string;
  tasks: readonly L2TaskSpec[];
}

export function buildL2CoverageManifestForBatteries(input: {
  batteryVersion?: string;
  batteries: readonly L2CoverageBatteryInput[];
}): L2CoverageManifest {
  const tasks = input.batteries
    .flatMap((battery) => battery.tasks.map((task) => buildL2CoverageTaskEntry({ batteryVersion: battery.batteryVersion, task })))
    .sort((left, right) => left.taskId.localeCompare(right.taskId));
  const groups = emptyGroups();
  const unknownCounts = {
    surface: 0,
    donorShape: 0,
    seraiDomain: 0,
    answerability: 0,
    derivability: 0,
    contextUseMode: 0,
    evidenceMode: 0,
    failureClass: 0,
    scoringRole: 0
  };

  for (const task of tasks) {
    increment(groups.byBatteryVersion, task.batteryVersion);
    increment(groups.byTaskId, task.taskId);
    increment(groups.byFamily, task.family);
    increment(groups.byStratum, task.stratum);
    increment(groups.byParity, task.parity);
    increment(groups.byProvenance, task.provenance);
    increment(groups.byCheckerType, task.checkerType);
    for (const surface of task.surface) increment(groups.bySurface, surface as BenchDiagnosticSurface);
    for (const domain of task.seraiDomain) increment(groups.bySeraiDomain, domain as BenchDiagnosticSeraiDomain);
    increment(groups.byFailureClass, task.failureClass as BenchDiagnosticFailureClass);
    increment(groups.byScoringRole, task.scoringRole as BenchDiagnosticScoringRole);

    if (task.surface.includes("unknown")) unknownCounts.surface += 1;
    if (task.donorShape === "unknown") unknownCounts.donorShape += 1;
    if (task.seraiDomain.includes("unknown")) unknownCounts.seraiDomain += 1;
    if (task.answerability === "unknown") unknownCounts.answerability += 1;
    if (task.derivability === "unknown") unknownCounts.derivability += 1;
    if (task.contextUseMode === "unknown") unknownCounts.contextUseMode += 1;
    if (task.evidenceMode.includes("unknown")) unknownCounts.evidenceMode += 1;
    if (task.failureClass === "unknown") unknownCounts.failureClass += 1;
    if (task.scoringRole === "unknown") unknownCounts.scoringRole += 1;
  }

  return {
    schemaVersion: "serai.l2.coverage.v1",
    batteryVersion: input.batteryVersion ?? (input.batteries.length === 1 ? input.batteries[0]!.batteryVersion : "mixed"),
    taskCount: tasks.length,
    groups,
    tasks,
    unknownCounts
  };
}

export function buildL2CoverageManifest(input: L2CoverageBatteryInput): L2CoverageManifest {
  return buildL2CoverageManifestForBatteries({ batteryVersion: input.batteryVersion, batteries: [input] });
}
