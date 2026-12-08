import { measurementIdentityDigest, measurementIdentityDigestV2, compareMeasurementKeysV2 } from "../measurement-identity.js";
import { computeSystemEval, type SystemEvalMeasurement, type SystemEvalScore } from "./score.js";
import { SYSTEM_EVAL_SPEC } from "./spec.js";

/** Evidence/estimator versioning is independent of the frozen optimization reward. */
export const LEGACY_SYSTEM_EVAL_INTERPRETATION_SCHEMA = "serai.system-eval-interpretation.v1";
export const SYSTEM_EVAL_INTERPRETATION_SCHEMA = "serai.system-eval-interpretation.v2";
export const SYSTEM_EVAL_MEASUREMENT_VERSION = "system-eval-measurements.v1";

export interface MeasurementInterpretationContext {
  /** Fixture/task/cohort identity, excluding the candidate code and measured values. */
  workloadDigest?: string | null;
  /** Timing environment identity; a code SHA is not an environment identity. */
  environmentDigest?: string | null;
  /** Captured source/build identity. Required provenance, allowed to change between candidates. */
  codeIdentityDigest?: string | null;
  /** Named source -> estimator/schema/cohort contract, never an artifact-value hash. */
  sourceContracts?: Readonly<Record<string, string>>;
}

export interface ResolvedMeasurementContext {
  workloadDigest: string | null;
  environmentDigest: string | null;
  codeIdentityDigest: string | null;
  sourceContracts: Record<string, string>;
}

export interface HistoryComparability {
  status: "COMPARABLE" | "BREAK" | "UNKNOWN" | "NO_PREVIOUS";
  /** Stable reason codes; a break never becomes a numeric zero or a fresh baseline. */
  reasons: string[];
}

export interface SystemEvalInterpretation {
  schemaVersion: string;
  measurementVersion: string;
  rewardVersion: string;
  rewardDigest: string;
  /** Exact observations (including explicit unavailable values) that the reward consumed. */
  observationDigest: string;
  coverage: {
    axes: string[];
    floors: Array<{ key: string; outcome: "measured" | "missing" | "insufficient-data" }>;
    /** Also prevents a changed diagnostic shape from masquerading as the same report. */
    observationKeys: string[];
  };
  context: ResolvedMeasurementContext;
}

const SHA256 = /^[a-f0-9]{64}$/;

export function measurementSemanticsDigest(value: unknown): string {
  return measurementIdentityDigest(value);
}

export function measurementSemanticsDigestV2(value: unknown): string {
  return measurementIdentityDigestV2(value);
}

function supportedSchema(value: unknown): boolean {
  return value === SYSTEM_EVAL_INTERPRETATION_SCHEMA || value === LEGACY_SYSTEM_EVAL_INTERPRETATION_SCHEMA;
}

function semanticsDigest(schema: string) {
  return schema === LEGACY_SYSTEM_EVAL_INTERPRETATION_SCHEMA ? measurementSemanticsDigest : measurementSemanticsDigestV2;
}

export function isMeasurementDigest(value: unknown): value is string {
  return typeof value === "string" && SHA256.test(value);
}

export function isMeasurementRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function resolveMeasurementContext(context: MeasurementInterpretationContext = {}): ResolvedMeasurementContext {
  const contracts = Object.entries(context.sourceContracts ?? {}).filter(
    ([key, value]) => key.length > 0 && typeof value === "string" && value.trim().length > 0
  );
  return {
    workloadDigest: isMeasurementDigest(context.workloadDigest) ? context.workloadDigest : null,
    environmentDigest: isMeasurementDigest(context.environmentDigest) ? context.environmentDigest : null,
    codeIdentityDigest: isMeasurementDigest(context.codeIdentityDigest) ? context.codeIdentityDigest : null,
    sourceContracts: Object.fromEntries(contracts.sort(([left], [right]) => compareMeasurementKeysV2(left, right)))
  };
}

/** Preserve explicit missing data through JSON, which otherwise drops undefined properties. */
export function normalizeSystemEvalMeasurement(measurement: SystemEvalMeasurement): SystemEvalMeasurement {
  if (!isMeasurementRecord(measurement)) throw new Error("SystemEval measurement must be an object");
  return Object.fromEntries(Object.keys(measurement).sort().map((key) => {
    const value = measurement[key];
    if (value !== null && value !== undefined && typeof value !== "number" && typeof value !== "boolean") {
      throw new Error(`Invalid SystemEval observation: ${key}`);
    }
    return [key, typeof value === "number" && !Number.isFinite(value) ? null : value ?? null];
  }));
}

/** No new reward, floor or baseline is defined here; the existing scorer supplies coverage. */
export function createSystemEvalInterpretation(
  measurement: SystemEvalMeasurement,
  context: MeasurementInterpretationContext = {},
  schemaVersion = SYSTEM_EVAL_INTERPRETATION_SCHEMA
): SystemEvalInterpretation {
  if (!supportedSchema(schemaVersion)) throw new Error("Unsupported measurement interpretation schema");
  const digest = semanticsDigest(schemaVersion);
  const normalized = normalizeSystemEvalMeasurement(measurement);
  const evaluation = computeSystemEval(normalized);
  return {
    schemaVersion,
    measurementVersion: SYSTEM_EVAL_MEASUREMENT_VERSION,
    rewardVersion: SYSTEM_EVAL_SPEC.version,
    rewardDigest: digest(SYSTEM_EVAL_SPEC),
    observationDigest: digest(normalized),
    coverage: {
      axes: evaluation.axes.filter((axis) => axis.present).map((axis) => axis.key).sort(),
      floors: evaluation.floors.filter((floor) => floor.outcome !== "pending").map((floor) => ({
        key: floor.key,
        outcome: floor.present ? "measured" as const : floor.outcome === "missing" ? "missing" as const : "insufficient-data" as const
      })).sort((left, right) => schemaVersion === LEGACY_SYSTEM_EVAL_INTERPRETATION_SCHEMA ? left.key.localeCompare(right.key) : compareMeasurementKeysV2(left.key, right.key)),
      observationKeys: Object.keys(normalized)
    },
    context: resolveMeasurementContext(context)
  };
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string") && new Set(value).size === value.length;
}

export function hasResolvedMeasurementContext(value: unknown): value is ResolvedMeasurementContext {
  if (!isMeasurementRecord(value) || !isMeasurementRecord(value.sourceContracts)) return false;
  for (const key of ["workloadDigest", "environmentDigest", "codeIdentityDigest"]) {
    if (value[key] !== null && !isMeasurementDigest(value[key])) return false;
  }
  return Object.entries(value.sourceContracts).every(
    ([key, contract]) => key.length > 0 && typeof contract === "string" && contract.trim().length > 0
  );
}

export function readSystemEvalInterpretation(value: unknown): SystemEvalInterpretation | null {
  if (!isMeasurementRecord(value) || !supportedSchema(value.schemaVersion) || !isMeasurementRecord(value.coverage) ||
      !hasResolvedMeasurementContext(value.context) ||
      !["schemaVersion", "measurementVersion", "rewardVersion"].every((key) => typeof value[key] === "string" && value[key] !== "") ||
      !isMeasurementDigest(value.rewardDigest) || !isMeasurementDigest(value.observationDigest) ||
      !stringArray(value.coverage.axes) || !stringArray(value.coverage.observationKeys) ||
      !Array.isArray(value.coverage.floors)) return null;
  const floors = value.coverage.floors;
  if (!floors.every((floor) => isMeasurementRecord(floor) && typeof floor.key === "string" &&
      ["measured", "missing", "insufficient-data"].includes(String(floor.outcome))) ||
      new Set(floors.map((floor) => (floor as { key: string }).key)).size !== floors.length) return null;
  return value as unknown as SystemEvalInterpretation;
}

export function compareMeasurementContexts(
  previous: ResolvedMeasurementContext,
  current: ResolvedMeasurementContext
): Pick<HistoryComparability, "reasons"> & { breaks: string[]; unknowns: string[] } {
  const breaks: string[] = [];
  const unknowns: string[] = [];
  for (const [key, label] of [["workloadDigest", "WORKLOAD"], ["environmentDigest", "TIMING_ENVIRONMENT"]] as const) {
    if (!previous[key] || !current[key]) unknowns.push(`${label}_IDENTITY_MISSING`);
    else if (previous[key] !== current[key]) breaks.push(`${label}_CHANGED`);
  }
  if (!previous.codeIdentityDigest || !current.codeIdentityDigest) unknowns.push("CODE_IDENTITY_MISSING");
  if (Object.keys(previous.sourceContracts).length === 0 || Object.keys(current.sourceContracts).length === 0) {
    unknowns.push("SOURCE_CONTRACTS_MISSING");
  } else if (measurementSemanticsDigestV2(previous.sourceContracts) !== measurementSemanticsDigestV2(current.sourceContracts)) {
    breaks.push("SOURCE_CONTRACTS_CHANGED");
  }
  return { breaks, unknowns, reasons: [...breaks, ...unknowns] };
}

/**
 * Historical scores are comparable only over the same meaning and coverage. Candidate code
 * identity is retained but may change: requiring equality would forbid measuring an optimization.
 */
export function compareSystemEvalInterpretations(previousValue: unknown, currentValue: unknown): HistoryComparability {
  const previous = readSystemEvalInterpretation(previousValue);
  const current = readSystemEvalInterpretation(currentValue);
  if (!previous || !current) return { status: "UNKNOWN", reasons: ["SYSTEM_EVAL_INTERPRETATION_MISSING_OR_INVALID"] };
  const { breaks, unknowns } = compareMeasurementContexts(previous.context, current.context);
  for (const [key, label] of [
    ["schemaVersion", "REPORT_SCHEMA"], ["measurementVersion", "MEASUREMENT_VERSION"],
    ["rewardVersion", "REWARD_VERSION"], ["rewardDigest", "REWARD_DEFINITION"]
  ] as const) {
    if (previous[key] !== current[key]) breaks.push(`${label}_CHANGED`);
  }
  if (measurementSemanticsDigestV2(previous.coverage) !== measurementSemanticsDigestV2(current.coverage)) breaks.push("MEASUREMENT_COVERAGE_CHANGED");
  if (previous.coverage.axes.length === 0 || current.coverage.axes.length === 0) unknowns.push("SYSTEM_EVAL_PUSH_OBSERVATIONS_MISSING");
  if (!supportedSchema(previous.schemaVersion) || !supportedSchema(current.schemaVersion)) {
    unknowns.push("REPORT_SCHEMA_UNSUPPORTED");
  }
  if (previous.measurementVersion !== SYSTEM_EVAL_MEASUREMENT_VERSION || current.measurementVersion !== SYSTEM_EVAL_MEASUREMENT_VERSION) {
    unknowns.push("MEASUREMENT_VERSION_UNSUPPORTED");
  }
  if (previous.rewardVersion !== SYSTEM_EVAL_SPEC.version || current.rewardVersion !== SYSTEM_EVAL_SPEC.version ||
      previous.rewardDigest !== semanticsDigest(previous.schemaVersion)(SYSTEM_EVAL_SPEC) || current.rewardDigest !== semanticsDigest(current.schemaVersion)(SYSTEM_EVAL_SPEC)) {
    unknowns.push("REWARD_DEFINITION_UNSUPPORTED");
  }
  return { status: breaks.length > 0 ? "BREAK" : unknowns.length > 0 ? "UNKNOWN" : "COMPARABLE", reasons: [...breaks, ...unknowns] };
}

export interface SystemEvalReplay {
  status: "REPLAYED" | "LEGACY" | "INVALID";
  reasons: string[];
  evaluation: SystemEvalScore | null;
}

/** Recompute an artifact under its recorded frozen reward; no admission or baseline promotion. */
export function replaySystemEvalArtifact(value: unknown): SystemEvalReplay {
  if (!isMeasurementRecord(value)) return { status: "INVALID", reasons: ["SYSTEM_EVAL_ARTIFACT_INVALID"], evaluation: null };
  if (!Object.hasOwn(value, "interpretation")) return { status: "LEGACY", reasons: ["SYSTEM_EVAL_INTERPRETATION_MISSING"], evaluation: null };
  const interpretation = readSystemEvalInterpretation(value.interpretation);
  if (!interpretation || !isMeasurementRecord(value.measurement)) {
    return { status: "INVALID", reasons: ["SYSTEM_EVAL_ARTIFACT_INVALID"], evaluation: null };
  }
  if (!supportedSchema(interpretation.schemaVersion) ||
      interpretation.measurementVersion !== SYSTEM_EVAL_MEASUREMENT_VERSION ||
      interpretation.rewardVersion !== SYSTEM_EVAL_SPEC.version ||
      interpretation.rewardDigest !== semanticsDigest(interpretation.schemaVersion)(SYSTEM_EVAL_SPEC)) {
    return { status: "INVALID", reasons: ["SYSTEM_EVAL_INTERPRETATION_UNSUPPORTED"], evaluation: null };
  }
  try {
    const measurement = normalizeSystemEvalMeasurement(value.measurement as SystemEvalMeasurement);
    const reconstructed = createSystemEvalInterpretation(measurement, interpretation.context, interpretation.schemaVersion);
    if (semanticsDigest(interpretation.schemaVersion)(reconstructed) !== semanticsDigest(interpretation.schemaVersion)(interpretation)) {
      return { status: "INVALID", reasons: ["SYSTEM_EVAL_OBSERVATIONS_OR_COVERAGE_CHANGED"], evaluation: null };
    }
    return { status: "REPLAYED", reasons: [], evaluation: computeSystemEval(measurement) };
  } catch {
    return { status: "INVALID", reasons: ["SYSTEM_EVAL_OBSERVATIONS_INVALID"], evaluation: null };
  }
}
