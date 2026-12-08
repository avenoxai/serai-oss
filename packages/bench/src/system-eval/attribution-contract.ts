import { compareMeasurementKeysV2 } from "../measurement-identity.js";
import type { DelayLedger, LedgerPath } from "./attribution-types.js";
import {
  compareMeasurementContexts,
  hasResolvedMeasurementContext,
  isMeasurementDigest,
  isMeasurementRecord,
  measurementSemanticsDigest,
  measurementSemanticsDigestV2,
  resolveMeasurementContext,
  type HistoryComparability,
  type MeasurementInterpretationContext,
  type ResolvedMeasurementContext
} from "./history-contract.js";

export const LEGACY_ATTRIBUTION_SCHEMA_VERSION = "serai.delay-attribution.v1";
export const ATTRIBUTION_SCHEMA_VERSION = "serai.delay-attribution.v2";

function supportedSchema(value: unknown): boolean {
  return value === ATTRIBUTION_SCHEMA_VERSION || value === LEGACY_ATTRIBUTION_SCHEMA_VERSION;
}

function semanticsDigest(schema: string | undefined) {
  return schema === LEGACY_ATTRIBUTION_SCHEMA_VERSION ? measurementSemanticsDigest : measurementSemanticsDigestV2;
}
/** The unversioned predecessor treated operation/byte proxies as measured milliseconds. */
export const ATTRIBUTION_MEASUREMENT_VERSION = "delay-attribution.v2";
export const ATTRIBUTION_ESTIMATOR_VERSION = "delay-attribution-estimators.v2";

export interface AttributionInterpretationInput extends MeasurementInterpretationContext {
  inputMode: "live" | "demo" | "explicit";
}

export interface AttributionInterpretation {
  measurementVersion: string;
  estimatorVersion: string;
  inputMode: "live" | "demo" | "explicit" | "unspecified";
  layoutDigest: string;
  observationDigest: string;
  context: ResolvedMeasurementContext;
}

function layout(paths: LedgerPath[], schema = ATTRIBUTION_SCHEMA_VERSION): unknown {
  return paths.map((path) => ({
    path: path.path,
    stages: path.stages.map((stage) => ({ stage: stage.stage, cause: stage.cause, source: stage.source }))
  })).sort((left, right) => schema === LEGACY_ATTRIBUTION_SCHEMA_VERSION ? left.path.localeCompare(right.path) : compareMeasurementKeysV2(left.path, right.path));
}

function observations(ledger: DelayLedger): unknown {
  return {
    capturedAt: ledger.capturedAt,
    totalMs: ledger.totalMs,
    paths: ledger.paths,
    rankedCauses: ledger.rankedCauses,
    antipatterns: ledger.antipatterns
  };
}

export function createAttributionInterpretation(
  ledger: DelayLedger,
  context?: AttributionInterpretationInput,
  schema = ATTRIBUTION_SCHEMA_VERSION
): AttributionInterpretation {
  if (!supportedSchema(schema)) throw new Error("Unsupported attribution schema");
  const digest = semanticsDigest(schema);
  return {
    measurementVersion: ATTRIBUTION_MEASUREMENT_VERSION,
    estimatorVersion: ATTRIBUTION_ESTIMATOR_VERSION,
    inputMode: context?.inputMode ?? "unspecified",
    layoutDigest: digest(layout(ledger.paths, schema)),
    observationDigest: digest(observations(ledger)),
    context: resolveMeasurementContext(context)
  };
}

function interpretation(value: unknown): AttributionInterpretation | null {
  if (!isMeasurementRecord(value) || !hasResolvedMeasurementContext(value.context) ||
      typeof value.measurementVersion !== "string" || typeof value.estimatorVersion !== "string" ||
      !["live", "demo", "explicit", "unspecified"].includes(String(value.inputMode)) ||
      !isMeasurementDigest(value.layoutDigest) || !isMeasurementDigest(value.observationDigest)) return null;
  return value as unknown as AttributionInterpretation;
}

function ambiguousLayout(paths: LedgerPath[]): boolean {
  if (new Set(paths.map((path) => path.path)).size !== paths.length) return true;
  // The existing numeric comparator joins by (path, cause). Two stages sharing a cause
  // cannot be compared by that join without losing one, so history names the ambiguity.
  return paths.some((path) => new Set(path.stages.map((stage) => stage.cause)).size !== path.stages.length);
}

/** Admission wrapper only; compareLedgers retains its existing numeric semantics. */
export function attributionHistoryComparability(current: DelayLedger, previous: DelayLedger | null): HistoryComparability {
  if (!previous) return { status: "NO_PREVIOUS", reasons: ["NO_PREVIOUS_LEDGER"] };
  const before = interpretation(previous.interpretation);
  const after = interpretation(current.interpretation);
  if (!before || !after || !previous.schemaVersion || !current.schemaVersion) {
    return { status: "UNKNOWN", reasons: ["ATTRIBUTION_LEGACY_OR_INVALID_INTERPRETATION"] };
  }
  const { breaks, unknowns } = compareMeasurementContexts(before.context, after.context);
  if (previous.schemaVersion !== current.schemaVersion) breaks.push("ATTRIBUTION_SCHEMA_CHANGED");
  if (!supportedSchema(previous.schemaVersion) || !supportedSchema(current.schemaVersion)) {
    unknowns.push("ATTRIBUTION_SCHEMA_UNSUPPORTED");
  }
  if (before.measurementVersion !== after.measurementVersion) breaks.push("ATTRIBUTION_MEASUREMENT_VERSION_CHANGED");
  if (before.estimatorVersion !== after.estimatorVersion) breaks.push("ATTRIBUTION_ESTIMATOR_CHANGED");
  if (before.measurementVersion !== ATTRIBUTION_MEASUREMENT_VERSION || after.measurementVersion !== ATTRIBUTION_MEASUREMENT_VERSION ||
      before.estimatorVersion !== ATTRIBUTION_ESTIMATOR_VERSION || after.estimatorVersion !== ATTRIBUTION_ESTIMATOR_VERSION) {
    unknowns.push("ATTRIBUTION_INTERPRETATION_UNSUPPORTED");
  }
  if (before.inputMode !== after.inputMode) breaks.push("ATTRIBUTION_INPUT_MODE_CHANGED");
  if (before.inputMode === "unspecified" || after.inputMode === "unspecified") unknowns.push("ATTRIBUTION_INPUT_MODE_MISSING");
  if (before.layoutDigest !== after.layoutDigest) breaks.push("ATTRIBUTION_LAYOUT_CHANGED");
  for (const [ledger, stamp] of [[previous, before], [current, after]] as const) {
    if (ledger.paths.length === 0 || ledger.paths.every((path) => path.stages.length === 0)) unknowns.push("ATTRIBUTION_OBSERVATIONS_MISSING");
    if (stamp.layoutDigest !== semanticsDigest(ledger.schemaVersion)(layout(ledger.paths, ledger.schemaVersion)) ||
        stamp.observationDigest !== semanticsDigest(ledger.schemaVersion)(observations(ledger))) {
      unknowns.push("ATTRIBUTION_OBSERVATION_IDENTITY_MISMATCH");
    }
    if (ambiguousLayout(ledger.paths)) unknowns.push("ATTRIBUTION_LAYOUT_AMBIGUOUS");
  }
  const previousAt = Date.parse(previous.capturedAt);
  const currentAt = Date.parse(current.capturedAt);
  if (!Number.isFinite(previousAt) || !Number.isFinite(currentAt)) unknowns.push("ATTRIBUTION_TIMESTAMP_UNVERIFIABLE");
  else if (previousAt >= currentAt) breaks.push("ATTRIBUTION_PREVIOUS_NOT_EARLIER");
  return {
    status: breaks.length > 0 ? "BREAK" : unknowns.length > 0 ? "UNKNOWN" : "COMPARABLE",
    reasons: [...new Set([...breaks, ...unknowns])]
  };
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function nonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function strings(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** Read current and the last unversioned shape for inspection. A missing stamp is never inferred. */
export function readDelayLedger(value: unknown): DelayLedger | null {
  if (!isMeasurementRecord(value) || (value.schemaVersion !== undefined && !supportedSchema(value.schemaVersion)) || !nonEmpty(value.capturedAt) || !nonNegative(value.totalMs) ||
      !Array.isArray(value.paths) || !Array.isArray(value.rankedCauses) || !Array.isArray(value.antipatterns)) return null;
  for (const path of value.paths) {
    if (!isMeasurementRecord(path) || !nonEmpty(path.path) || !nonNegative(path.totalMs) || !Array.isArray(path.stages)) return null;
    for (const stage of path.stages) {
      if (!isMeasurementRecord(stage) || !nonEmpty(stage.stage) || !nonEmpty(stage.cause) || !nonNegative(stage.ms) ||
          !nonNegative(stage.pctOfPath) || stage.pctOfPath > 1 || !["measured", "estimate"].includes(String(stage.source)) ||
          typeof stage.knownAntipattern !== "boolean" || (stage.note !== undefined && typeof stage.note !== "string")) return null;
    }
    const total = path.stages.reduce((sum: number, stage: { ms: number }) => sum + stage.ms, 0);
    // Stored stage values are rounded individually; the path total was rounded after summing.
    if (Math.abs(path.totalMs - total) > 0.001 * Math.max(1, path.stages.length)) return null;
  }
  const total = value.paths.reduce((sum: number, path: { totalMs: number }) => sum + path.totalMs, 0);
  if (Math.abs(value.totalMs - total) > 0.001 * Math.max(1, value.paths.length)) return null;
  if (!value.rankedCauses.every((cause) => isMeasurementRecord(cause) && nonEmpty(cause.cause) && nonNegative(cause.ms) &&
      nonNegative(cause.pctOfHub) && cause.pctOfHub <= 1 && strings(cause.paths) && strings(cause.antipatternPaths) &&
      typeof cause.knownAntipattern === "boolean")) return null;
  if (!value.antipatterns.every((entry) => isMeasurementRecord(entry) && nonEmpty(entry.path) && nonEmpty(entry.cause) && nonEmpty(entry.label))) return null;
  return value as unknown as DelayLedger;
}
