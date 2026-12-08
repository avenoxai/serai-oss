import { normalizeBenchDiagnosticLabels, BENCH_DIAGNOSTIC_SURFACES, BENCH_DIAGNOSTIC_SERAI_DOMAINS } from "../diagnostics.js";
import type { BenchDiagnosticLabels } from "../types.js";
import { L2_ARM_IDS, L2_STATS_VERSION, type L2CellOutcome, type L2CoverageManifest, type L2CoverageTaskEntry, type L2RunReport } from "./types.js";

/** A single saved run supplies the plan. Returned cells never invent its denominator. */
export type L2OutcomeSource = Pick<L2RunReport,
  "runId" | "batteryVersion" | "statsVersion" | "seed" | "reps" | "arms" | "cells" | "coverage"
> & Partial<Pick<L2RunReport,
  "scoredAt" | "batteryDigest" | "codeVersion" | "adapter" | "contextDeliveryModel" | "tuningVersions" | "evidenceProfile"
>>;

const FAMILIES = ["fact-recall", "needle-retrieval", "procedure", "anti-pattern", "convention", "synthesis", "abstention", "conflict"];
const OUTCOMES = ["success", "failure", "timeout", "infra-failure"];
const USAGE_SOURCES = ["claude-stream-json", "codex-jsonl", "codex-stdout", "unavailable"];

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} must be an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be a nonempty string`);
}

function member(value: unknown, values: readonly string[], name: string): void {
  if (typeof value !== "string" || !values.includes(value)) throw new Error(`${name} has an unsupported value`);
}

function optionalNumber(value: unknown, name: string): void {
  if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
    throw new Error(`${name} must be a finite nonnegative observation or be omitted`);
  }
}

function labels(value: unknown, allowed: readonly string[]): string[] {
  if (value === undefined) return ["unknown"];
  if (!Array.isArray(value)) throw new Error("coverage surface and domain labels must be arrays when supplied");
  // A future or unrecognized label remains visible as unknown, even beside a known label.
  return [...new Set(value.length ? value.map((item) => typeof item === "string" && allowed.includes(item) ? item : "unknown") : ["unknown"])].sort();
}

/**
 * Structural validation for analysis, not cryptographic admission or certification.
 * Missing planned cells are allowed: they are outcomes to bound, not parse errors.
 * Cached headline fields and coverage counters are never used to infer lift.
 */
export function parseL2OutcomeSource(value: unknown): L2OutcomeSource {
  const source = record(value, "L2 report");
  text(source.runId, "runId");
  text(source.batteryVersion, "batteryVersion");
  if (source.statsVersion !== L2_STATS_VERSION) throw new Error(`L2 outcome analysis requires ${L2_STATS_VERSION}; cannot reinterpret a foreign estimator`);
  if (!Number.isSafeInteger(source.seed)) throw new Error("seed must be a safe integer");
  if (!Number.isSafeInteger(source.reps) || (source.reps as number) < 1) throw new Error("reps must declare a positive planned repetition count");
  if (!Array.isArray(source.arms) || source.arms.length < 2 || new Set(source.arms).size !== source.arms.length) {
    throw new Error("arms must declare at least two distinct known arms");
  }
  source.arms.forEach((arm) => member(arm, L2_ARM_IDS, "arms"));
  for (const key of ["scoredAt", "batteryDigest", "codeVersion", "adapter", "contextDeliveryModel"] as const) {
    if (source[key] !== undefined) text(source[key], key);
  }
  if (source.batteryDigest !== undefined && !/^[a-f0-9]{64}$/i.test(source.batteryDigest as string)) throw new Error("batteryDigest must be a full 64-hex SHA-256 when declared");
  if (source.evidenceProfile !== undefined) {
    const profile = record(source.evidenceProfile, "evidenceProfile");
    if (profile.protocol !== undefined) text(profile.protocol, "evidenceProfile.protocol");
    if (profile.cohort !== undefined) {
      const cohort = record(profile.cohort, "evidenceProfile.cohort");
      if (cohort.runStatus !== undefined) member(cohort.runStatus, ["completed", "incomplete", "legacy", "mixed"], "evidenceProfile.cohort.runStatus");
    }
  }
  if (source.tuningVersions !== undefined) {
    for (const [arm, version] of Object.entries(record(source.tuningVersions, "tuningVersions"))) {
      member(arm, L2_ARM_IDS, "tuningVersions arm");
      text(version, "tuningVersions value");
    }
  }
  const coverage = record(source.coverage, "coverage manifest");
  if (coverage.schemaVersion !== "serai.l2.coverage.v1") throw new Error("a serai.l2.coverage.v1 manifest is required; labels are not guessed from task names");
  if (coverage.batteryVersion !== source.batteryVersion) throw new Error("coverage battery identity disagrees with the report");
  if (!Array.isArray(coverage.tasks) || !coverage.tasks.length || coverage.taskCount !== coverage.tasks.length) {
    throw new Error("coverage taskCount must match its nonempty declared task list");
  }
  const plannedCells = coverage.tasks.length * source.arms.length * (source.reps as number);
  if (!Number.isSafeInteger(plannedCells) || plannedCells > 1_000_000) throw new Error("analysis supports at most 1000000 planned cells; split the original experiment explicitly");
  const tasks = new Map<string, L2CoverageTaskEntry>();
  for (const entry of coverage.tasks) {
    const task = record(entry, "coverage task");
    text(task.taskId, "coverage taskId");
    if (tasks.has(task.taskId)) throw new Error(`duplicate coverage taskId: ${task.taskId}`);
    member(task.family, FAMILIES, "coverage family");
    member(task.stratum, ["presence", "quality"], "coverage stratum");
    member(task.parity, ["hub-only", "workdir"], "coverage parity");
    member(task.provenance, ["synthetic", "real-trace", "friction"], "coverage provenance");
    if (task.batteryVersion !== source.batteryVersion) throw new Error(`mixed battery identity for task ${task.taskId}`);
    tasks.set(task.taskId, {
      ...task,
      ...normalizeBenchDiagnosticLabels(task as BenchDiagnosticLabels),
      surface: labels(task.surface, BENCH_DIAGNOSTIC_SURFACES),
      seraiDomain: labels(task.seraiDomain, BENCH_DIAGNOSTIC_SERAI_DOMAINS)
    } as L2CoverageTaskEntry);
  }
  if (!Array.isArray(source.cells)) throw new Error("cells must be an array (empty is valid missing evidence)");
  const coordinates = new Set<string>();
  const cellIds = new Set<string>();
  for (const entry of source.cells) {
    const cell = record(entry, "cell");
    text(cell.cellId, "cellId");
    text(cell.taskId, "cell taskId");
    if (cellIds.has(cell.cellId)) throw new Error(`duplicate cellId: ${cell.cellId}`);
    cellIds.add(cell.cellId);
    member(cell.arm, source.arms as string[], "cell arm");
    const task = tasks.get(cell.taskId);
    if (!task) throw new Error(`cell belongs to an undeclared task: ${cell.taskId}`);
    if (cell.family !== task.family || cell.stratum !== task.stratum) throw new Error(`cell metadata disagrees with coverage: ${cell.taskId}`);
    if (!Number.isSafeInteger(cell.rep) || (cell.rep as number) < 0 || (cell.rep as number) >= (source.reps as number)) {
      throw new Error(`cell replicate is outside the declared plan: ${cell.cellId}`);
    }
    const coordinate = JSON.stringify([cell.taskId, cell.arm, cell.rep]);
    if (coordinates.has(coordinate)) throw new Error(`duplicate cell coordinate: ${cell.cellId}`);
    coordinates.add(coordinate);
    member(cell.outcome, OUTCOMES, "cell outcome");
    if (cell.success !== (cell.outcome === "success")) throw new Error(`cell success contradicts its outcome: ${cell.cellId}`);
    if (typeof cell.retried !== "boolean") throw new Error(`retry evidence must be explicit: ${cell.cellId}`);
    if (cell.cacheAttribution !== undefined) member(cell.cacheAttribution, ["provider-observed", "repetition-proxy", "unknown"], "cacheAttribution");
    for (const field of ["ktokInjectedUncached", "ktokInjectedCached", "durationMs"]) optionalNumber(cell[field], `${cell.cellId}.${field}`);
    if (cell.agentUsage !== undefined) {
      const usage = record(cell.agentUsage, "agentUsage");
      member(usage.source, USAGE_SOURCES, "agentUsage source");
      for (const field of ["inputTokens", "outputTokens", "cachedInputTokens", "totalTokens", "costUsd"]) optionalNumber(usage[field], `agentUsage.${field}`);
    }
    if (cell.promptDelivery !== undefined) optionalNumber(record(cell.promptDelivery, "promptDelivery").injectedTokens, "promptDelivery.injectedTokens");
  }
  // Keep existing counter fields for type compatibility. All analysis joins use tasks/cells.
  return {
    ...source,
    cells: source.cells as L2CellOutcome[],
    coverage: { ...coverage, tasks: [...tasks.values()].sort((a, b) => a.taskId.localeCompare(b.taskId)) } as L2CoverageManifest
  } as L2OutcomeSource;
}
