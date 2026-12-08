import type {
  HubTuning,
  HubTuningKnob,
  HubTuningKnobBounds,
  HubTuningOverrideValues,
  HubTuningValidationIssue,
  ResolvedTuningSnapshotIdentity
} from "./types.js";
import { sha256 } from "../ids.js";

// Knob keys are dot-separated camelCase segments, e.g. "retrieval.pureSemanticBoundary"
// or "skillForge.mergeCandidateThreshold". The first segment usually names the
// subsystem but is not required to (e.g. "delegate.contextTokenCap" lives in the
// delegation subsystem) — the subsystem field is authoritative, the key is an address.
const KNOB_KEY_PATTERN = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/;

/**
 * Hash the effective values a consumer can read. The revision is intentionally
 * outside the digest: two labels with identical effective knobs have the same
 * content identity, while a reused/misreported label cannot conceal changed knobs.
 */
export function resolvedTuningSnapshotIdentity(tuning: HubTuning): ResolvedTuningSnapshotIdentity {
  const values = Object.fromEntries(
    Object.entries(tuning.knobs)
      .map(([key, knob]) => [key, knob.value])
  );
  return {
    tuningVersion: tuning.tuningVersion,
    contentHash: sha256(values)
  };
}

/** Returns a human-readable violation, or undefined when the value satisfies the
 * bounds. Exported so write gates can surface the exact reason to proposers. */
export function checkKnobValueAgainstBounds(
  value: unknown,
  bounds: HubTuningKnobBounds<unknown> | undefined
): string | undefined {
  if (!bounds) return undefined;
  if (bounds.enum && !bounds.enum.includes(value)) {
    return `value must be one of: ${bounds.enum.map((entry) => JSON.stringify(entry)).join(", ")}`;
  }
  if (typeof bounds.min === "number" || typeof bounds.max === "number") {
    if (
      (typeof bounds.min === "number" && !Number.isFinite(bounds.min)) ||
      (typeof bounds.max === "number" && !Number.isFinite(bounds.max))
    ) {
      return "invalid numeric bounds";
    }
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return "numerically bounded knob requires a finite number";
    }
    if (typeof bounds.min === "number" && value < bounds.min) {
      return `value ${value} is below min ${bounds.min}`;
    }
    if (typeof bounds.max === "number" && value > bounds.max) {
      return `value ${value} is above max ${bounds.max}`;
    }
  }
  if (bounds.permutationOf) {
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
      return "permutation knob requires an array of strings";
    }
    const got = [...value].sort();
    const want = [...bounds.permutationOf].sort();
    if (got.length !== want.length || got.some((entry, index) => entry !== want[index])) {
      return `value must be a permutation of: ${bounds.permutationOf.join(", ")}`;
    }
    const tail = bounds.frozenTail ?? [];
    const end = value.slice(value.length - tail.length);
    if (tail.some((entry, index) => end[index] !== entry)) {
      return `the final ${tail.length} element(s) are frozen: ${tail.join(", ")}`;
    }
  }
  return undefined;
}

/** Structural invariants over the whole registry. The standing test pins
 * `validateTuningRegistry(DEFAULT_TUNING)` to zero issues, so every knob an
 * extraction lane adds is checked the moment it lands. */
export function validateTuningRegistry(tuning: HubTuning): HubTuningValidationIssue[] {
  const issues: HubTuningValidationIssue[] = [];
  for (const [knobKey, knob] of Object.entries(tuning.knobs)) {
    if (!KNOB_KEY_PATTERN.test(knobKey)) {
      issues.push({
        knobKey,
        code: "invalid-key",
        message: "knob keys are dot-separated camelCase segments, e.g. retrieval.pureSemanticBoundary"
      });
    }
    if (knob.mutable !== (knob.class === "T")) {
      issues.push({
        knobKey,
        code: "class-mutability-mismatch",
        message: `class ${knob.class} requires mutable: ${knob.class === "T"} (only T is optimizer-eligible in v1)`
      });
    }
    if (knob.mutable && !knob.bounds) {
      issues.push({
        knobKey,
        code: "missing-bounds",
        message: "mutable knobs must declare bounds — the hill-climb surface needs borders"
      });
    }
    if (knob.rationale.trim().length === 0) {
      issues.push({
        knobKey,
        code: "missing-rationale",
        message: "every knob carries one line of why (from the R2 inventory)"
      });
    }
    const boundsViolation = checkKnobValueAgainstBounds(knob.value, knob.bounds);
    if (boundsViolation) {
      issues.push({
        knobKey,
        code: "out-of-bounds",
        message: `default value violates own bounds: ${boundsViolation}`
      });
    }
  }
  return issues;
}

/** Write-time gate for workspace overrides: every entry must address an existing
 * knob, the knob must be mutable (class T), the value must keep the base value's
 * primitive shape, and it must sit within declared bounds. Collects ALL issues so
 * a proposer sees the full picture in one round-trip. */
export function validateTuningOverrideValues(
  values: HubTuningOverrideValues,
  base: HubTuning
): HubTuningValidationIssue[] {
  if (typeof values !== "object" || values === null || Array.isArray(values)) {
    throw new TypeError("override values must be a non-null object");
  }
  const issues: HubTuningValidationIssue[] = [];
  for (const [knobKey, value] of Object.entries(values)) {
    const knob = base.knobs[knobKey];
    if (!knob) {
      issues.push({ knobKey, code: "unknown-knob", message: "no such knob in the base tuning" });
      continue;
    }
    if (!knob.mutable) {
      issues.push({
        knobKey,
        code: "immutable-knob",
        message: `class ${knob.class} knobs cannot be overridden (mutable: false)`
      });
      continue;
    }
    const baseIsArray = Array.isArray(knob.value);
    if (baseIsArray !== Array.isArray(value) || (!baseIsArray && typeof value !== typeof knob.value)) {
      issues.push({
        knobKey,
        code: "type-mismatch",
        message: `override must match the base value shape (${baseIsArray ? "array" : typeof knob.value})`
      });
      continue;
    }
    const boundsViolation = checkKnobValueAgainstBounds(value, knob.bounds);
    if (boundsViolation) {
      issues.push({ knobKey, code: "out-of-bounds", message: boundsViolation });
    }
  }
  return issues;
}

/** Produces the effective tuning for a workspace: base knobs with override values
 * applied and the version stamped as `<base>+ws.<revision>` (any existing build
 * metadata on the base is replaced, so re-application stays deterministic).
 * Throws on any validation issue — callers gate at write time; this revalidates
 * defensively because an out-of-bounds effective tuning must be unrepresentable. */
export function applyTuningOverrides(
  base: HubTuning,
  values: HubTuningOverrideValues,
  revision: number
): HubTuning {
  if (!Number.isInteger(revision) || revision < 0) {
    throw new Error(`Tuning override revision must be a non-negative integer, got ${revision}`);
  }
  const issues = validateTuningOverrideValues(values, base);
  if (issues.length > 0) {
    throw new Error(
      `Invalid tuning override: ${issues.map((issue) => `${issue.knobKey} (${issue.code}: ${issue.message})`).join("; ")}`
    );
  }
  const knobs: Record<string, HubTuningKnob<unknown>> = {};
  for (const [knobKey, knob] of Object.entries(base.knobs)) {
    knobs[knobKey] = Object.prototype.hasOwnProperty.call(values, knobKey) ? { ...knob, value: values[knobKey] } : knob;
  }
  const baseVersion = base.tuningVersion.split("+")[0];
  return { tuningVersion: `${baseVersion}+ws.${revision}`, knobs };
}
