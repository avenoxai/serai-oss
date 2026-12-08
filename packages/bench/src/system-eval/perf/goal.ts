import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PERF_GOAL_SCHEMA_VERSION, type PerfGoal, type PerfMissingEvidence, type PerfProtectedArtifact } from "./types.js";

/**
 * Single source of truth for which perf goal is live. Every runnable surface
 * (package scripts, protect/compare/gate) resolves the active goal from here, and
 * the superseded-goal refusal below points callers at this exact path.
 */
export const ACTIVE_PERF_GOAL_ID = "serai-perf-v2";
/** Repo path of the active goal, relative to packages/bench (where the perf scripts run). */
export const ACTIVE_PERF_GOAL_PATH = "goals/serai-perf.v2.json";

function assertObject(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
}

function assertString(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string`);
}

function assertStringArray(value: unknown, label: string): asserts value is string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) {
    throw new Error(`${label} must be a string array`);
  }
}

// Numeric constraints are executable policy. NaN/Infinity/null or a misspelled role
// must not turn a declared bound into a comparison that silently evaluates false.
function validateMetrics(metrics: unknown[]): void {
  const keys = new Set<string>();
  for (const [index, metric] of metrics.entries()) {
    const label = `perf goal metrics[${index}]`;
    assertObject(metric, label);
    assertString(metric.key, `${label}.key`);
    if (keys.has(metric.key)) throw new Error(`${label}.key duplicate metric key: ${metric.key}`);
    keys.add(metric.key);
    if (metric.role !== "primary" && metric.role !== "protected") {
      throw new Error(`${label}.role must be primary or protected`);
    }
    if (metric.direction !== "minimize" && metric.direction !== "maximize") {
      throw new Error(`${label}.direction must be minimize or maximize`);
    }
    if (metric.required !== undefined && typeof metric.required !== "boolean") {
      throw new Error(`${label}.required must be boolean`);
    }
    if (metric.requiredProvenance !== undefined && metric.requiredProvenance !== "measured" && metric.requiredProvenance !== "structural") {
      throw new Error(`${label}.requiredProvenance must be "measured" or "structural"`);
    }
    for (const field of ["maxBaselineRatio", "absoluteMax", "minimumImprovementPct"] as const) {
      const constraint = metric[field];
      if (constraint === undefined) continue;
      if (typeof constraint !== "number" || !Number.isFinite(constraint)) {
        throw new Error(`${label}.${field} must be a finite number`);
      }
      if (field === "maxBaselineRatio" && constraint <= 0) {
        throw new Error(`${label}.${field} must be greater than zero`);
      }
      if (field === "minimumImprovementPct" && constraint < 0) {
        throw new Error(`${label}.${field} must be non-negative`);
      }
    }
  }
}

export function parsePerfGoal(value: unknown): PerfGoal {
  assertObject(value, "perf goal");
  if (value.schemaVersion !== PERF_GOAL_SCHEMA_VERSION) {
    throw new Error(`perf goal schemaVersion must be ${PERF_GOAL_SCHEMA_VERSION}`);
  }
  assertString(value.goalId, "perf goal goalId");
  assertObject(value.environment, "perf goal environment");
  if (typeof value.environment.requireExactFingerprint !== "boolean") {
    throw new Error("perf goal environment.requireExactFingerprint must be boolean");
  }
  assertObject(value.decision, "perf goal decision");
  for (const key of ["requireAllQuality", "requireAllBudgets", "requireOnePrimaryImproves"] as const) {
    if (typeof value.decision[key] !== "boolean") throw new Error(`perf goal decision.${key} must be boolean`);
  }
  assertStringArray(value.profiles, "perf goal profiles");
  if (!Array.isArray(value.metrics) || value.metrics.length === 0) throw new Error("perf goal metrics must be non-empty");
  validateMetrics(value.metrics);
  assertObject(value.quality, "perf goal quality");
  if (!Array.isArray(value.quality.absoluteFloors)) throw new Error("perf goal quality.absoluteFloors must be an array");
  if (!Array.isArray(value.quality.baselineNonRegression)) throw new Error("perf goal quality.baselineNonRegression must be an array");
  assertStringArray(value.quality.exactInvariants, "perf goal quality.exactInvariants");
  if (typeof value.quality.minimumSignalCoverageRatio !== "number") {
    throw new Error("perf goal quality.minimumSignalCoverageRatio must be a number");
  }
  if (value.status !== undefined && value.status !== "active" && value.status !== "superseded") {
    throw new Error('perf goal status must be "active" or "superseded"');
  }
  if (value.status === "superseded") assertString(value.supersededBy, "perf goal supersededBy");
  assertStringArray(value.requiredCollectors, "perf goal requiredCollectors");
  if (!Array.isArray(value.protectedArtifacts)) throw new Error("perf goal protectedArtifacts must be an array");
  return value as unknown as PerfGoal;
}

/**
 * Refuses a superseded goal. v1 is permanently red on drifted hashes by design, so
 * running protect/compare/gate against it is a false alarm rather than a signal.
 */
export function assertPerfGoalActive(goal: PerfGoal): void {
  if (goal.status !== "superseded") return;
  throw new Error(
    `perf goal "${goal.goalId}" is superseded by "${goal.supersededBy}"; run protect/compare/gate against ${ACTIVE_PERF_GOAL_PATH}`
  );
}

/** Reads a goal for RUNNING it. Superseded goals are refused. */
export function readPerfGoal(path: string): PerfGoal {
  const goal = readHistoricalPerfGoal(path);
  assertPerfGoalActive(goal);
  return goal;
}

/**
 * Reads a goal for INSPECTION (historical pins, schema comparisons, audits). Never use
 * this to drive a gate: it deliberately tolerates superseded goals.
 */
export function readHistoricalPerfGoal(path: string): PerfGoal {
  return parsePerfGoal(JSON.parse(readFileSync(path, "utf8")));
}

export function fileSha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function hashGoalArtifact(root: string, artifact: Pick<PerfProtectedArtifact, "path">): PerfProtectedArtifact {
  const absolute = resolve(root, artifact.path);
  return { path: artifact.path, sha256: fileSha256(absolute) };
}

export function protectedArtifactHashes(goal: PerfGoal, root = process.cwd()): Record<string, string> {
  return Object.fromEntries(goal.protectedArtifacts.map((artifact) => {
    const hashed = hashGoalArtifact(root, artifact);
    return [hashed.path, hashed.sha256];
  }));
}

export function verifyProtectedArtifacts(goal: PerfGoal, root = process.cwd()): PerfMissingEvidence[] {
  const missing: PerfMissingEvidence[] = [];
  for (const artifact of goal.protectedArtifacts) {
    const absolute = join(root, artifact.path);
    let actual: string;
    try {
      actual = fileSha256(absolute);
    } catch (error) {
      missing.push({ path: artifact.path, reason: `protected artifact unreadable: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    if (actual !== artifact.sha256) {
      missing.push({ path: artifact.path, reason: `protected artifact hash mismatch: expected ${artifact.sha256}, got ${actual}` });
    }
  }
  return missing;
}
