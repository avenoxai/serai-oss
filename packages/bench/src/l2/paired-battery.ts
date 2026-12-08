import { sha256 } from "@serai/core";

import type { L2CellOutcome, L2RunReport } from "./types.js";

export const L2_PAIRED_BATTERY_DETERMINISM_ERROR =
  "bench-l2 paired battery requires identical seed and corpus hash for baseline and frame-relevance arms.";
export const L2_PAIRED_BATTERY_INPUT_ERROR =
  "bench-l2 paired battery requires identical task and repetition inputs for baseline and frame-relevance arms.";
export const L2_PAIRED_BATTERY_CONFLICT_ERROR =
  "bench-l2 paired battery requires conflict-family cells in both arms.";

export interface L2PairedBatteryArmSummary {
  arm: "hub-incumbent" | "hub-candidate";
  runId: string;
  tuningVersion: string;
  scoredCells: number;
  successRate: number | null;
  groundTruthReadRate: number | null;
}

export interface L2PairedBatteryOptionalMetricCoverage {
  eligiblePairs: number;
  matchedPairs: number;
  baselineOnlyPairs: number;
  frameRelevanceOnlyPairs: number;
  bothMissingPairs: number;
}

export interface L2PairedBatteryOptionalMetricCoverageSet {
  groundTruthReadObserved: L2PairedBatteryOptionalMetricCoverage;
  ktokInjectedUncached: L2PairedBatteryOptionalMetricCoverage;
  ktokInjectedCached: L2PairedBatteryOptionalMetricCoverage;
}

export interface L2PairedBatteryFamilyDelta {
  family: string;
  baseline: {
    scoredCells: number;
    successRate: number | null;
    groundTruthReadRate: number | null;
  };
  frameRelevance: {
    scoredCells: number;
    successRate: number | null;
    groundTruthReadRate: number | null;
  };
  deltaSuccessPp: number | null;
  deltaGroundTruthReadPp: number | null;
  deltaKtokUncached: number | null;
  deltaKtokCached: number | null;
  optionalMetricCoverage: L2PairedBatteryOptionalMetricCoverageSet;
}

export interface L2PairedBatteryIncompletePair {
  taskId: string;
  family: L2CellOutcome["family"];
  rep: number;
  baselineOutcome: L2CellOutcome["outcome"];
  frameRelevanceOutcome: L2CellOutcome["outcome"];
  reason: "baseline-infra-failure" | "frame-relevance-infra-failure" | "both-arms-infra-failure";
}

export interface L2PairedBatteryArtifact {
  schemaVersion: 1;
  kind: "bench-l2-paired-battery";
  runId: string;
  generatedAt: string;
  battery: {
    version: string;
    corpusHash: string;
  };
  determinism: {
    seed: number;
    corpusHash: string;
    binding: "seed+corpus-hash";
  };
  arms: {
    baseline: L2PairedBatteryArmSummary;
    frameRelevance: L2PairedBatteryArmSummary;
  };
  pairing: {
    expectedPairs: number;
    comparedPairs: number;
    incompletePairs: L2PairedBatteryIncompletePair[];
  };
  families: L2PairedBatteryFamilyDelta[];
  overall: Omit<L2PairedBatteryFamilyDelta, "family">;
}

export interface BuildL2PairedBatteryArtifactInput {
  baseline: L2RunReport;
  frameRelevance: L2RunReport;
  generatedAt: string;
  expectedCorpusHash?: string;
  expectedTaskIds?: readonly string[];
}

type PairedArm = "hub-incumbent" | "hub-candidate";

function reportCorpusHash(report: L2RunReport): string | undefined {
  const digest = report.batteryDigest?.trim();
  return digest && /^[0-9a-f]{64}$/i.test(digest) ? digest.toLowerCase() : undefined;
}

function armCells(report: L2RunReport, arm: PairedArm): L2CellOutcome[] {
  return report.cells.filter((cell) => cell.arm === arm);
}

function cellInputKey(cell: L2CellOutcome): string {
  return `${cell.taskId}\u0000${cell.rep}`;
}

interface L2CellPair {
  baseline: L2CellOutcome;
  frameRelevance: L2CellOutcome;
}

function indexArmCells(cells: readonly L2CellOutcome[]): Map<string, L2CellOutcome> {
  const indexed = new Map<string, L2CellOutcome>();
  for (const cell of cells) {
    const key = cellInputKey(cell);
    if (indexed.has(key)) throw new Error(L2_PAIRED_BATTERY_INPUT_ERROR);
    indexed.set(key, cell);
  }
  return indexed;
}

function pairArmCells(
  baselineCells: readonly L2CellOutcome[],
  frameCells: readonly L2CellOutcome[]
): L2CellPair[] {
  const baselineByInput = indexArmCells(baselineCells);
  const frameByInput = indexArmCells(frameCells);
  if (baselineByInput.size !== frameByInput.size) throw new Error(L2_PAIRED_BATTERY_INPUT_ERROR);

  const pairs = [...baselineByInput.entries()]
    .sort((left, right) =>
      (left[1].taskId < right[1].taskId ? -1 : left[1].taskId > right[1].taskId ? 1 : 0)
      || left[1].rep - right[1].rep
    )
    .map(([key, baseline]) => {
      const frameRelevance = frameByInput.get(key);
      if (!frameRelevance || baseline.family !== frameRelevance.family) {
        throw new Error(L2_PAIRED_BATTERY_INPUT_ERROR);
      }
      return { baseline, frameRelevance };
    });
  return pairs;
}

function assertCompletePairInputs(
  pairs: readonly L2CellPair[],
  taskIds: readonly string[],
  reps: number
): void {
  const observed = new Set(pairs.map((pair) => cellInputKey(pair.baseline)));
  const expected = taskIds.flatMap((taskId) =>
    Array.from({ length: reps }, (_, rep) => `${taskId}\u0000${rep}`)
  );
  if (observed.size !== expected.length || expected.some((key) => !observed.has(key))) {
    throw new Error(L2_PAIRED_BATTERY_INPUT_ERROR);
  }
}

function pairIsScored(pair: L2CellPair): boolean {
  return pair.baseline.outcome !== "infra-failure" && pair.frameRelevance.outcome !== "infra-failure";
}

function incompletePair(pair: L2CellPair): L2PairedBatteryIncompletePair {
  const baselineInfra = pair.baseline.outcome === "infra-failure";
  const frameInfra = pair.frameRelevance.outcome === "infra-failure";
  return {
    taskId: pair.baseline.taskId,
    family: pair.baseline.family,
    rep: pair.baseline.rep,
    baselineOutcome: pair.baseline.outcome,
    frameRelevanceOutcome: pair.frameRelevance.outcome,
    reason: baselineInfra && frameInfra
      ? "both-arms-infra-failure"
      : baselineInfra
        ? "baseline-infra-failure"
        : "frame-relevance-infra-failure"
  };
}

function rate(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function booleanRate(values: readonly boolean[]): number | null {
  if (values.length === 0) return null;
  return values.filter(Boolean).length / values.length;
}

interface OptionalPairValues<T> {
  baseline: T[];
  frameRelevance: T[];
  coverage: L2PairedBatteryOptionalMetricCoverage;
}

function optionalPairValues<T>(
  pairs: readonly L2CellPair[],
  readValue: (cell: L2CellOutcome) => unknown,
  isPresent: (value: unknown) => value is T
): OptionalPairValues<T> {
  const baseline: T[] = [];
  const frameRelevance: T[] = [];
  let baselineOnlyPairs = 0;
  let frameRelevanceOnlyPairs = 0;
  let bothMissingPairs = 0;
  for (const pair of pairs) {
    const baselineValue = readValue(pair.baseline);
    const frameValue = readValue(pair.frameRelevance);
    const baselinePresent = isPresent(baselineValue);
    const framePresent = isPresent(frameValue);
    if (baselinePresent && framePresent) {
      baseline.push(baselineValue);
      frameRelevance.push(frameValue);
    } else if (baselinePresent) {
      baselineOnlyPairs += 1;
    } else if (framePresent) {
      frameRelevanceOnlyPairs += 1;
    } else {
      bothMissingPairs += 1;
    }
  }
  return {
    baseline,
    frameRelevance,
    coverage: {
      eligiblePairs: pairs.length,
      matchedPairs: baseline.length,
      baselineOnlyPairs,
      frameRelevanceOnlyPairs,
      bothMissingPairs
    }
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function familyDelta(
  family: string,
  pairs: readonly L2CellPair[]
): L2PairedBatteryFamilyDelta {
  const baselineCells = pairs.map((pair) => pair.baseline);
  const frameCells = pairs.map((pair) => pair.frameRelevance);
  const baselineSuccessRate = rate(baselineCells.filter((cell) => cell.success).length, baselineCells.length);
  const frameSuccessRate = rate(frameCells.filter((cell) => cell.success).length, frameCells.length);
  const groundTruth = optionalPairValues(pairs, (cell) => cell.groundTruthReadObserved, isBoolean);
  const uncached = optionalPairValues(pairs, (cell) => cell.ktokInjectedUncached, isFiniteNumber);
  const cached = optionalPairValues(pairs, (cell) => cell.ktokInjectedCached, isFiniteNumber);
  const baselineGroundTruthRate = booleanRate(groundTruth.baseline);
  const frameGroundTruthRate = booleanRate(groundTruth.frameRelevance);
  const baselineUncached = mean(uncached.baseline);
  const frameUncached = mean(uncached.frameRelevance);
  const baselineCached = mean(cached.baseline);
  const frameCached = mean(cached.frameRelevance);
  return {
    family,
    baseline: {
      scoredCells: baselineCells.length,
      successRate: baselineSuccessRate,
      groundTruthReadRate: baselineGroundTruthRate
    },
    frameRelevance: {
      scoredCells: frameCells.length,
      successRate: frameSuccessRate,
      groundTruthReadRate: frameGroundTruthRate
    },
    deltaSuccessPp: baselineSuccessRate === null || frameSuccessRate === null
      ? null
      : (frameSuccessRate - baselineSuccessRate) * 100,
    deltaGroundTruthReadPp: baselineGroundTruthRate === null || frameGroundTruthRate === null
      ? null
      : (frameGroundTruthRate - baselineGroundTruthRate) * 100,
    deltaKtokUncached: baselineUncached === null || frameUncached === null
      ? null
      : frameUncached - baselineUncached,
    deltaKtokCached: baselineCached === null || frameCached === null
      ? null
      : frameCached - baselineCached,
    optionalMetricCoverage: {
      groundTruthReadObserved: groundTruth.coverage,
      ktokInjectedUncached: uncached.coverage,
      ktokInjectedCached: cached.coverage
    }
  };
}

function canaryFamilyOrder(left: string, right: string): number {
  if (left === "conflict") return right === "conflict" ? 0 : -1;
  if (right === "conflict") return 1;
  if (left === "needle-retrieval") return right === "needle-retrieval" ? 0 : -1;
  if (right === "needle-retrieval") return 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

function tuningVersion(report: L2RunReport, arm: PairedArm): string {
  return report.tuningVersions[arm] ?? "unknown";
}

function armSummary(
  report: L2RunReport,
  arm: PairedArm,
  cells: readonly L2CellOutcome[],
  groundTruthReadRate: number | null
): L2PairedBatteryArmSummary {
  return {
    arm,
    runId: report.runId,
    tuningVersion: tuningVersion(report, arm),
    scoredCells: cells.length,
    successRate: rate(cells.filter((cell) => cell.success).length, cells.length),
    groundTruthReadRate
  };
}

export function buildL2PairedBatteryArtifact(
  input: BuildL2PairedBatteryArtifactInput
): L2PairedBatteryArtifact {
  const baselineHash = reportCorpusHash(input.baseline);
  const frameHash = reportCorpusHash(input.frameRelevance);
  const expectedHash = input.expectedCorpusHash?.trim().toLowerCase();
  if (
    !Number.isSafeInteger(input.baseline.seed)
    || input.baseline.seed !== input.frameRelevance.seed
    || !baselineHash
    || baselineHash !== frameHash
    || (expectedHash !== undefined && baselineHash !== expectedHash)
  ) {
    throw new Error(L2_PAIRED_BATTERY_DETERMINISM_ERROR);
  }

  const baselineCells = armCells(input.baseline, "hub-incumbent");
  const frameCells = armCells(input.frameRelevance, "hub-candidate");
  if (
    !Number.isSafeInteger(input.baseline.reps)
    || input.baseline.reps < 1
    || input.baseline.reps !== input.frameRelevance.reps
  ) {
    throw new Error(L2_PAIRED_BATTERY_INPUT_ERROR);
  }
  const pairs = pairArmCells(baselineCells, frameCells);
  const observedTaskIds = [...new Set(baselineCells.map((cell) => cell.taskId))].sort();
  if (input.expectedTaskIds) {
    const expectedTaskIds = [...input.expectedTaskIds].sort();
    if (
      observedTaskIds.length !== expectedTaskIds.length
      || observedTaskIds.some((taskId, index) => taskId !== expectedTaskIds[index])
    ) {
      throw new Error(L2_PAIRED_BATTERY_INPUT_ERROR);
    }
  }
  assertCompletePairInputs(
    pairs,
    input.expectedTaskIds ? [...input.expectedTaskIds].sort() : observedTaskIds,
    input.baseline.reps
  );

  const comparablePairs = pairs.filter(pairIsScored);
  const comparableBaselineCells = comparablePairs.map((pair) => pair.baseline);
  const comparableFrameCells = comparablePairs.map((pair) => pair.frameRelevance);
  const incompletePairs = pairs.filter((pair) => !pairIsScored(pair)).map(incompletePair);
  const families = [...new Set(pairs.map((pair) => pair.baseline.family))].sort(canaryFamilyOrder);
  if (!families.includes("conflict")) throw new Error(L2_PAIRED_BATTERY_CONFLICT_ERROR);
  const familyDeltas = families.map((family) => familyDelta(
    family,
    comparablePairs.filter((pair) => pair.baseline.family === family)
  ));
  const overall = familyDelta("overall", comparablePairs);
  const runId = `bench_l2_paired_${sha256({
    seed: input.baseline.seed,
    corpusHash: baselineHash,
    baselineRunId: input.baseline.runId,
    frameRunId: input.frameRelevance.runId,
    baselineTuning: tuningVersion(input.baseline, "hub-incumbent"),
    frameTuning: tuningVersion(input.frameRelevance, "hub-candidate")
  }).slice(0, 16)}`;

  return {
    schemaVersion: 1,
    kind: "bench-l2-paired-battery",
    runId,
    generatedAt: input.generatedAt,
    battery: {
      version: input.frameRelevance.batteryVersion,
      corpusHash: baselineHash
    },
    determinism: {
      seed: input.baseline.seed,
      corpusHash: baselineHash,
      binding: "seed+corpus-hash"
    },
    arms: {
      baseline: armSummary(
        input.baseline,
        "hub-incumbent",
        comparableBaselineCells,
        overall.baseline.groundTruthReadRate
      ),
      frameRelevance: armSummary(
        input.frameRelevance,
        "hub-candidate",
        comparableFrameCells,
        overall.frameRelevance.groundTruthReadRate
      )
    },
    pairing: {
      expectedPairs: pairs.length,
      comparedPairs: comparablePairs.length,
      incompletePairs
    },
    families: familyDeltas,
    overall: {
      baseline: overall.baseline,
      frameRelevance: overall.frameRelevance,
      deltaSuccessPp: overall.deltaSuccessPp,
      deltaGroundTruthReadPp: overall.deltaGroundTruthReadPp,
      deltaKtokUncached: overall.deltaKtokUncached,
      deltaKtokCached: overall.deltaKtokCached,
      optionalMetricCoverage: overall.optionalMetricCoverage
    }
  };
}
