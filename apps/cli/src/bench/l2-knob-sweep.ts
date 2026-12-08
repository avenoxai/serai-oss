import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

import type { L2ArmTuningOverrideMetadata } from "@serai/bench";
import { sha256, type HubStore } from "@serai/core";

import {
  runL2FrameReport,
  type L2FrameReport,
  type L2FrameReportRunnerInput,
  type L2FrameRollup
} from "./l2-frame-report.js";
import {
  loadL2FrameCorpusIdentity,
  type L2FrameCorpusIdentity
} from "./l2-paired-battery.js";

export const L2_FRAME_SWEEP_KNOBS = [
  "retrieval.entityAnchorEnabled",
  "retrieval.entityAnchorBoost",
  "retrieval.entityAnchorBodyWeight",
  "retrieval.autocutEnabled",
  "retrieval.cosineFloor",
  "retrieval.rerankMode",
  "retrieval.relevanceFloor",
  "retrieval.collectionBudgetAllocatorEnabled",
  "retrieval.lexicalIdfEnabled",
  "retrieval.fusionMode",
  // The deprecated alias plus both successors it implies. Sweeping the alias alone cannot
  // separate demotion from annotation, which is the whole point of the split — an arm naming a
  // successor must be reachable here or the 2x2 cannot be run at L2.
  "retrieval.authorityContextEnabled",
  "retrieval.authorityDemotionEnabled",
  "retrieval.authorityAnnotationEnabled"
] as const;

export type L2FrameSweepKnob = typeof L2_FRAME_SWEEP_KNOBS[number];

export interface L2KnobSweepActivation {
  revisionId: string;
  approvalId: string;
}

export interface L2KnobSweepPoint {
  pointId: string;
  overrideHash: string;
  values: Partial<Record<L2FrameSweepKnob, unknown>>;
  activation?: L2KnobSweepActivation;
}

export interface L2KnobSweepGrid {
  schemaVersion: 1;
  sourcePath: string;
  knobs: Partial<Record<L2FrameSweepKnob, unknown[]>>;
  gridHash: string;
  points: L2KnobSweepPoint[];
}

interface FrameStageDelta {
  ownDocHitAt5Pp: number;
  ownDocHitAtSlotsPp: number;
  meanBestOwnDocRank: number | null;
  meanDecoySharePp: number;
  meanTokens: number | null;
}

export interface L2FrameRollupDelta {
  family?: string;
  taskCount: number;
  raw: FrameStageDelta;
  delivered: FrameStageDelta & {
    markerDeliveryPp: number;
    seededMarkerDeliveryPp: number;
  };
}

export interface L2KnobSweepPointResult {
  pointId: string;
  overrideHash: string;
  values: Partial<Record<L2FrameSweepKnob, unknown>>;
  tuningVersion: string;
  reportRunId: string;
  comparison: {
    families: L2FrameRollupDelta[];
    overall: L2FrameRollupDelta;
  };
}

export interface L2KnobSweepArtifact {
  schemaVersion: 1;
  kind: "bench-l2-frame-knob-sweep";
  mode: "frame-only";
  runId: string;
  generatedAt: string;
  battery: {
    path: string;
    version: string;
    corpusHash: string;
    taskCount: number;
  };
  determinism: {
    seed: number;
    corpusHash: string;
    gridHash: string;
  };
  baseline: {
    arm: "hub-incumbent";
    reportRunId: string;
    tuningVersion: string;
  };
  points: L2KnobSweepPointResult[];
  outPath?: string;
}

export interface L2KnobSweepRunnerInput {
  runtimeStore: HubStore;
  flushRuntimeStore: () => Promise<void>;
  batteryDir: string;
  surface: string;
  repoRoot: string;
  cliEntry: string;
  homeDir: string;
  grid: L2KnobSweepGrid;
  seed: number;
  outPath?: string;
  concurrency?: number;
  now?: () => string;
  loadCorpusIdentity?: (batteryDir: string) => Promise<L2FrameCorpusIdentity>;
  runFrameReportFn?: (input: L2FrameReportRunnerInput) => Promise<L2FrameReport>;
  activatePoint?: (point: L2KnobSweepPoint) => Promise<void>;
}

const enabledKnobs = new Set<L2FrameSweepKnob>([
  "retrieval.entityAnchorEnabled",
  "retrieval.autocutEnabled",
  "retrieval.rerankMode",
  "retrieval.collectionBudgetAllocatorEnabled",
  "retrieval.lexicalIdfEnabled",
  "retrieval.fusionMode",
  "retrieval.authorityContextEnabled",
  "retrieval.authorityDemotionEnabled",
  "retrieval.authorityAnnotationEnabled"
]);
const unitIntervalKnobs = new Set<L2FrameSweepKnob>([
  "retrieval.entityAnchorBodyWeight",
  "retrieval.cosineFloor",
  "retrieval.relevanceFloor"
]);
const allowedKnobs = new Set<string>(L2_FRAME_SWEEP_KNOBS);

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertKnobValue(knob: L2FrameSweepKnob, value: unknown): void {
  if (enabledKnobs.has(knob) && (value === 0 || value === 1)) return;
  if (unitIntervalKnobs.has(knob) && typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1) return;
  if (knob === "retrieval.entityAnchorBoost" && typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100) return;
  throw new Error(`bench-l2 knob sweep value for ${knob} is outside its declared tuning bounds: ${JSON.stringify(value)}.`);
}

function parseActivation(value: unknown, key: string): L2KnobSweepActivation {
  if (!isObject(value) || typeof value.revisionId !== "string" || !value.revisionId.trim()
    || typeof value.approvalId !== "string" || !value.approvalId.trim()) {
    throw new Error(`bench-l2 knob sweep activation ${key} requires non-empty revisionId and approvalId.`);
  }
  return { revisionId: value.revisionId.trim(), approvalId: value.approvalId.trim() };
}

export function parseL2KnobSweepGrid(value: unknown, sourcePath: string): L2KnobSweepGrid {
  if (!isObject(value) || value.schemaVersion !== 1) {
    throw new Error("bench-l2 knob sweep schemaVersion must equal 1.");
  }
  if (!isObject(value.grid) || Object.keys(value.grid).length === 0) {
    throw new Error("bench-l2 knob sweep grid must be a non-empty object.");
  }

  const knobs: Partial<Record<L2FrameSweepKnob, unknown[]>> = {};
  for (const [rawKnob, rawValues] of Object.entries(value.grid).sort(([left], [right]) => left.localeCompare(right))) {
    if (!allowedKnobs.has(rawKnob)) {
      throw new Error(`bench-l2 knob sweep does not support knob ${rawKnob}.`);
    }
    const knob = rawKnob as L2FrameSweepKnob;
    if (!Array.isArray(rawValues) || rawValues.length === 0) {
      throw new Error(`bench-l2 knob sweep grid ${knob} must be a non-empty array.`);
    }
    const seen = new Set<string>();
    for (const rawValue of rawValues) {
      assertKnobValue(knob, rawValue);
      const identity = sha256(rawValue);
      if (seen.has(identity)) throw new Error(`bench-l2 knob sweep grid ${knob} contains a duplicate value.`);
      seen.add(identity);
    }
    knobs[knob] = [...rawValues];
  }

  let valuesByPoint: Array<Partial<Record<L2FrameSweepKnob, unknown>>> = [{}];
  for (const knob of Object.keys(knobs) as L2FrameSweepKnob[]) {
    valuesByPoint = valuesByPoint.flatMap((values) => knobs[knob]!.map((knobValue) => ({
      ...values,
      [knob]: knobValue
    })));
  }
  const activations: Record<string, L2KnobSweepActivation> = {};
  if (value.activations !== undefined) {
    if (!isObject(value.activations)) {
      throw new Error("bench-l2 knob sweep activations must be an object keyed by override hash.");
    }
    for (const [key, activation] of Object.entries(value.activations)) {
      activations[key] = parseActivation(activation, key);
    }
  }
  const points = valuesByPoint.map((values) => {
    const overrideHash = sha256(values);
    return {
      pointId: `frame_knob_${overrideHash.slice(0, 16)}`,
      overrideHash,
      values,
      ...(activations[overrideHash] ? { activation: activations[overrideHash] } : {})
    };
  });
  return {
    schemaVersion: 1,
    sourcePath,
    knobs,
    gridHash: sha256(points.map((point) => point.values)),
    points
  };
}

export function loadL2KnobSweepGrid(path: string, cwd: string = process.cwd()): L2KnobSweepGrid {
  const sourcePath = isAbsolute(path) ? resolve(path) : resolve(cwd, path);
  if (!existsSync(sourcePath)) throw new Error(`bench-l2 knob sweep file not found: ${sourcePath}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(sourcePath, "utf8"));
  } catch (error) {
    throw new Error(`bench-l2 knob sweep file is not readable JSON (${sourcePath}): ${(error as Error).message}`);
  }
  return parseL2KnobSweepGrid(parsed, sourcePath);
}

function nullableDelta(candidate: number | null, baseline: number | null): number | null {
  return candidate === null || baseline === null ? null : candidate - baseline;
}

function stageDelta(
  candidate: L2FrameRollup["raw"],
  baseline: L2FrameRollup["raw"]
): FrameStageDelta {
  return {
    ownDocHitAt5Pp: (candidate.ownDocHitAt5Rate - baseline.ownDocHitAt5Rate) * 100,
    ownDocHitAtSlotsPp: (candidate.ownDocHitAtSlotsRate - baseline.ownDocHitAtSlotsRate) * 100,
    meanBestOwnDocRank: nullableDelta(candidate.meanBestOwnDocRank, baseline.meanBestOwnDocRank),
    meanDecoySharePp: (candidate.meanDecoyShare - baseline.meanDecoyShare) * 100,
    meanTokens: nullableDelta(candidate.meanTokens, baseline.meanTokens)
  };
}

function compareRollup(candidate: L2FrameRollup, baseline: L2FrameRollup): L2FrameRollupDelta {
  return {
    ...(candidate.dims.family ? { family: candidate.dims.family } : {}),
    taskCount: candidate.taskCount,
    raw: stageDelta(candidate.raw, baseline.raw),
    delivered: {
      ...stageDelta(candidate.delivered, baseline.delivered),
      markerDeliveryPp: (candidate.delivered.markerDeliveryRate - baseline.delivered.markerDeliveryRate) * 100,
      seededMarkerDeliveryPp: (candidate.delivered.seededMarkerDeliveryRate - baseline.delivered.seededMarkerDeliveryRate) * 100
    }
  };
}

function canaryFamilyOrder(left: string, right: string): number {
  if (left === "conflict") return right === "conflict" ? 0 : -1;
  if (right === "conflict") return 1;
  if (left === "needle-retrieval") return right === "needle-retrieval" ? 0 : -1;
  if (right === "needle-retrieval") return 1;
  return left.localeCompare(right);
}

function assertFrameReportCorpus(report: L2FrameReport, corpus: L2FrameCorpusIdentity): void {
  const reportTaskIds = report.tasks.map((task) => task.taskId).sort();
  if (
    report.battery.version !== corpus.version
    || reportTaskIds.length !== corpus.taskIds.length
    || reportTaskIds.some((taskId, index) => taskId !== corpus.taskIds[index])
  ) {
    throw new Error("bench-l2 knob sweep frame report does not match the declared corpus fixtures.");
  }
}

function assertFrameReportTuning(report: L2FrameReport, point: L2KnobSweepPoint): void {
  if (
    report.tuningOverride?.overrideHash !== point.overrideHash
    || report.tuningOverride.effectiveTuningVersion !== report.tuningVersion
    || sha256(report.tuningOverride.values) !== point.overrideHash
  ) {
    throw new Error("bench-l2 knob sweep frame report does not match its declared tuning point.");
  }
}

export function compareL2FrameReports(
  candidate: L2FrameReport,
  baseline: L2FrameReport
): L2KnobSweepPointResult["comparison"] {
  const baselineFamilies = new Map(baseline.rollups.families.map((rollup) => [rollup.dims.family, rollup]));
  const candidateFamilies = [...candidate.rollups.families].sort((left, right) =>
    canaryFamilyOrder(left.dims.family ?? "", right.dims.family ?? ""));
  if (!candidateFamilies.some((rollup) => rollup.dims.family === "conflict") || !baselineFamilies.has("conflict")) {
    throw new Error("bench-l2 knob sweep requires conflict-family rollups in baseline and candidate reports.");
  }
  const families = candidateFamilies.map((candidateRollup) => {
    const family = candidateRollup.dims.family;
    const baselineRollup = baselineFamilies.get(family);
    if (!family || !baselineRollup || baselineRollup.taskCount !== candidateRollup.taskCount) {
      throw new Error("bench-l2 knob sweep frame reports have mismatched family fixtures.");
    }
    return compareRollup(candidateRollup, baselineRollup);
  });
  if (families.length !== baselineFamilies.size) {
    throw new Error("bench-l2 knob sweep frame reports have mismatched family fixtures.");
  }
  return {
    families,
    overall: compareRollup(candidate.rollups.overall, baseline.rollups.overall)
  };
}

function assertGridIntegrity(grid: L2KnobSweepGrid): void {
  if (grid.points.length === 0) throw new Error("bench-l2 knob sweep grid has no points.");
  const identities = new Set<string>();
  for (const point of grid.points) {
    const overrideHash = sha256(point.values);
    const pointId = `frame_knob_${overrideHash.slice(0, 16)}`;
    if (point.overrideHash !== overrideHash || point.pointId !== pointId || identities.has(pointId)) {
      throw new Error("bench-l2 knob sweep point identity does not match its tuning values.");
    }
    identities.add(pointId);
  }
  if (grid.gridHash !== sha256(grid.points.map((point) => point.values))) {
    throw new Error("bench-l2 knob sweep grid hash does not match its points.");
  }
}

export async function runL2KnobSweep(input: L2KnobSweepRunnerInput): Promise<L2KnobSweepArtifact> {
  if (!Number.isSafeInteger(input.seed)) throw new Error("bench-l2 knob sweep seed must be a safe integer.");
  assertGridIntegrity(input.grid);
  const generatedAt = input.now?.() ?? new Date().toISOString();
  const corpus = await (input.loadCorpusIdentity ?? loadL2FrameCorpusIdentity)(input.batteryDir);
  const runFrameReportFn = input.runFrameReportFn ?? runL2FrameReport;
  const common = {
    runtimeStore: input.runtimeStore,
    flushRuntimeStore: input.flushRuntimeStore,
    batteryDir: input.batteryDir,
    surface: input.surface,
    repoRoot: input.repoRoot,
    cliEntry: input.cliEntry,
    homeDir: input.homeDir,
    concurrency: input.concurrency,
    now: () => generatedAt
  };
  const baseline = await runFrameReportFn({ ...common, arm: "hub-incumbent" });
  assertFrameReportCorpus(baseline, corpus);

  const points: L2KnobSweepPointResult[] = [];
  for (const point of input.grid.points) {
    await input.activatePoint?.(point);
    const tuningOverride: L2ArmTuningOverrideMetadata = {
      label: point.pointId,
      sourcePath: input.grid.sourcePath,
      overrideHash: point.overrideHash,
      values: point.values
    };
    const report = await runFrameReportFn({
      ...common,
      arm: "hub-candidate",
      armTuningOverrides: { "hub-candidate": tuningOverride }
    });
    assertFrameReportCorpus(report, corpus);
    assertFrameReportTuning(report, point);
    points.push({
      pointId: point.pointId,
      overrideHash: point.overrideHash,
      values: point.values,
      tuningVersion: report.tuningVersion,
      reportRunId: report.runId,
      comparison: compareL2FrameReports(report, baseline)
    });
  }

  const runId = `bench_l2_frame_sweep_${sha256({
    seed: input.seed,
    corpusHash: corpus.corpusHash,
    gridHash: input.grid.gridHash
  }).slice(0, 16)}`;
  const artifact: L2KnobSweepArtifact = {
    schemaVersion: 1,
    kind: "bench-l2-frame-knob-sweep",
    mode: "frame-only",
    runId,
    generatedAt,
    battery: {
      path: input.batteryDir,
      version: corpus.version,
      corpusHash: corpus.corpusHash,
      taskCount: corpus.taskIds.length
    },
    determinism: {
      seed: input.seed,
      corpusHash: corpus.corpusHash,
      gridHash: input.grid.gridHash
    },
    baseline: {
      arm: "hub-incumbent",
      reportRunId: baseline.runId,
      tuningVersion: baseline.tuningVersion
    },
    points,
    ...(input.outPath ? { outPath: input.outPath } : {})
  };
  if (input.outPath) {
    mkdirSync(dirname(input.outPath), { recursive: true });
    writeFileSync(input.outPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
  }
  return artifact;
}
