import {
  SYSTEM_EVAL_SPEC,
  type SystemEvalAxis,
  type SystemEvalFloor,
  type SystemEvalSpec
} from "./spec.js";

/**
 * SystemEval composite scorer — pure. Maps a measurement (axis/floor key →
 * value) onto the frozen spec and returns the augmented-Tchebycheff composite
 * plus per-axis progress and the hard-floor verdict.
 *
 * The same scorer serves the fast inner loop (only micro-proxy axes present) and
 * the periodic full gate (L2/web/CLI truth axes present): weights re-normalize
 * over whichever axes are present, and missing axes/floors are reported, not
 * failed — the orchestrator is responsible for measuring the floors it needs
 * before accepting a candidate.
 */

export type SystemEvalMeasurement = Record<string, number | boolean | null | undefined>;

export interface AxisScore {
  key: string;
  label: string;
  type: SystemEvalAxis["type"];
  present: boolean;
  value: number | null;
  baseline: number;
  utopia: number;
  /** 90%-of-impossible target: T = B + 0.9·(I−B). */
  target: number;
  /** Raw progress-from-baseline (0 at baseline, 1 at utopia, <0 if worse). */
  progress: number | null;
  /** Progress clamped to [-1, 1] (what the composite consumes). */
  clampedProgress: number | null;
  weight: number;
  normWeight: number | null;
}

export interface FloorScore {
  key: string;
  label: string;
  direction: SystemEvalFloor["direction"];
  present: boolean;
  value: number | null;
  threshold: number;
  /** Missing was omitted; insufficient-data was explicitly supplied without a usable value. */
  outcome: "pass" | "fail" | "insufficient-data" | "missing" | "pending";
  /** True only when a measured value satisfies the floor. */
  ok: boolean;
}

export interface SystemEvalScore {
  version: string;
  /** Augmented-Tchebycheff composite. 0 at baseline; > 0 = net improvement. */
  score: number;
  /** The binding (worst) push axis — what to attack next. */
  worstAxisKey: string | null;
  worstAxisProgress: number | null;
  /** Weighted-sum progress (the augmentation term, pre-ρ). */
  weightedProgress: number;
  axes: AxisScore[];
  floors: FloorScore[];
  /** Every evaluated floor held. Missing floors are reported only; insufficient data fails this aggregate. */
  floorsOk: boolean;
  /** Present floors that failed. */
  floorViolations: string[];
  /** Explicitly supplied floors whose value contained no usable data. */
  insufficientDataFloors: string[];
  /**
   * Safe to ACCEPT/commit on. Requires every present floor to hold AND every
   * non-pending axis/floor to be measured (`missingAxes`/`missingFloors` empty)
   * so an accept gate cannot be bypassed by simply omitting required evidence.
   * The inner loop may steer on `score`, but a COMMIT must satisfy `commitReady`
   * (i.e. be a full-gate measurement).
   */
  commitReady: boolean;
  presentAxisCount: number;
  /** Spec axes absent from the measurement (and not pending). */
  missingAxes: string[];
  /** Spec floors absent from the measurement (and not pending). */
  missingFloors: string[];
}

const EPS = 1e-9;

function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function toNumber(v: number | boolean | null | undefined): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  return null;
}

function axisTarget(axis: SystemEvalAxis): number {
  return axis.baseline + 0.9 * (axis.utopia - axis.baseline);
}

function axisProgress(axis: SystemEvalAxis, value: number): number {
  const gap = axis.type === "minimize" ? axis.baseline - axis.utopia : axis.utopia - axis.baseline;
  if (Math.abs(gap) < EPS) return value === axis.baseline ? 0 : (axis.type === "minimize" ? (value < axis.baseline ? 1 : -1) : (value > axis.baseline ? 1 : -1));
  return axis.type === "minimize" ? (axis.baseline - value) / gap : (value - axis.baseline) / gap;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

export function computeSystemEval(
  measurement: SystemEvalMeasurement,
  spec: SystemEvalSpec = SYSTEM_EVAL_SPEC
): SystemEvalScore {
  // ── Axes ──────────────────────────────────────────────────────────────
  const rawAxes = spec.axes.map((axis) => {
    const value = toNumber(measurement[axis.key]);
    const present = !axis.pending && value !== null;
    const progress = present ? axisProgress(axis, value as number) : null;
    const clampedProgress = progress === null ? null : clamp(progress, -1, 1);
    return { axis, value, present, progress, clampedProgress };
  });

  const presentAxes = rawAxes.filter((a) => a.present);
  const weightSum = presentAxes.reduce((sum, a) => sum + a.axis.weight, 0);

  const axes: AxisScore[] = rawAxes.map((a) => ({
    key: a.axis.key,
    label: a.axis.label,
    type: a.axis.type,
    present: a.present,
    value: a.value,
    baseline: a.axis.baseline,
    utopia: a.axis.utopia,
    target: axisTarget(a.axis),
    progress: a.progress,
    clampedProgress: a.clampedProgress,
    weight: a.axis.weight,
    normWeight: a.present && weightSum > 0 ? a.axis.weight / weightSum : null
  }));

  let score = 0;
  let worstAxisKey: string | null = null;
  let worstAxisProgress: number | null = null;
  let weightedProgress = 0;
  if (presentAxes.length > 0 && weightSum > 0) {
    let minProgress = Infinity;
    for (const a of presentAxes) {
      const p = a.clampedProgress as number;
      const nw = a.axis.weight / weightSum;
      weightedProgress += nw * p;
      if (p < minProgress) {
        minProgress = p;
        worstAxisKey = a.axis.key;
        worstAxisProgress = p;
      }
    }
    score = minProgress + spec.rho * weightedProgress;
  }

  // ── Floors ────────────────────────────────────────────────────────────
  const floors: FloorScore[] = spec.floors.map((floor) => {
    const value = toNumber(measurement[floor.key]);
    const present = !floor.pending && value !== null;
    let outcome: FloorScore["outcome"];
    if (floor.pending) {
      outcome = "pending";
    } else if (!hasOwn(measurement, floor.key)) {
      outcome = "missing";
    } else if (!present) {
      outcome = "insufficient-data";
    } else {
      const v = value as number;
      const passed = floor.direction === "atLeast"
        ? v >= floor.threshold - EPS
        : floor.direction === "atMost"
          ? v <= floor.threshold + EPS
          : v >= 1 - EPS;
      outcome = passed ? "pass" : "fail";
    }
    return {
      key: floor.key,
      label: floor.label,
      direction: floor.direction,
      present,
      value,
      threshold: floor.threshold,
      outcome,
      ok: outcome === "pass"
    };
  });

  const floorViolations = floors.filter((f) => f.outcome === "fail").map((f) => f.key);
  const insufficientDataFloors = floors.filter((f) => f.outcome === "insufficient-data").map((f) => f.key);
  const floorsOk = floorViolations.length === 0 && insufficientDataFloors.length === 0;

  const missingAxes = spec.axes.filter((a) => !a.pending && toNumber(measurement[a.key]) === null).map((a) => a.key);
  const missingFloors = floors.filter((floor) => floor.outcome === "missing").map((floor) => floor.key);

  return {
    version: spec.version,
    score,
    worstAxisKey,
    worstAxisProgress,
    weightedProgress,
    axes,
    floors,
    floorsOk,
    floorViolations,
    insufficientDataFloors,
    commitReady: floorsOk && missingAxes.length === 0 && missingFloors.length === 0,
    presentAxisCount: presentAxes.length,
    missingAxes,
    missingFloors
  };
}
