/**
 * Secret-free counters shared across one governed executor invocation. Resolved
 * taint values are carried separately and must never enter this object.
 */
export interface ExecutorEgressContainmentTelemetry {
  scrubCount: number;
  opaqueFallbackCount: number;
}

export const EXECUTOR_EGRESS_REDACTION = "[REDACTED]";
export const EXECUTOR_EGRESS_OPAQUE_KIND = "serai.executor-egress.opaque.v1";
export const EXECUTOR_EGRESS_ERROR_KIND = "serai.executor-egress.error.v1";

const MIN_PARTIAL_TAINT_LENGTH = 8;
const MAX_EGRESS_DEPTH = 32;
const MAX_EGRESS_NODES = 10_000;
const MAX_EGRESS_TAINTS = 1_024;
// Shared across preparation, strings, keys and Error fields. Exhaustion discards the
// whole result; inspecting only an initial subset of windows would expose tail fragments.
const MAX_EGRESS_MATCH_WORK = 16_000_000;
const MAX_EGRESS_PREPARATION_WORK = 2_000_000;
const WORK_LIMIT = Symbol("egress-work-limit");
const INVALID_TAINTS = Symbol("egress-invalid-taints");

export interface ExecutorEgressOpaqueValue {
  kind: typeof EXECUTOR_EGRESS_OPAQUE_KIND;
  reason:
    | "binary"
    | "unsupported_type"
    | "unsupported_object"
    | "accessor_property"
    | "cycle"
    | "depth_limit"
    | "node_limit"
    | "work_limit"
    | "invalid_taints";
  valueType: string;
  byteLength?: number;
}

export interface ExecutorEgressErrorValue {
  kind: typeof EXECUTOR_EGRESS_ERROR_KIND;
  name: string;
  message: string;
  stack?: string;
  cause?: unknown;
  properties?: Record<string, unknown>;
}

export interface ExecutorEgressScrubResult {
  value: unknown;
  scrubCount: number;
  opaqueFallbackCount: number;
}

interface ScrubState {
  needlesByLength: Map<number, Set<string>>;
  remainingWork: number;
  ancestors: Set<object>;
  nodes: number;
  scrubCount: number;
  opaqueFallbackCount: number;
}

function spendWork(state: ScrubState, units: number): void {
  if (units > state.remainingWork) throw WORK_LIMIT;
  state.remainingWork -= units;
}

/** Prepare every short taint/partial window once, or publish no portion of the result. */
function prepareTaintNeedles(taints: Iterable<string>, state: ScrubState): Map<number, Set<string>> {
  const needlesByLength = new Map<number, Set<string>>();
  const seen = new Set<string>();
  let count = 0;
  let preparationWork = 0;
  const prepareWork = (units: number): void => {
    preparationWork += units;
    if (preparationWork > MAX_EGRESS_PREPARATION_WORK) throw WORK_LIMIT;
    spendWork(state, units);
  };
  for (const taint of taints) {
    count += 1;
    if (count > MAX_EGRESS_TAINTS) throw WORK_LIMIT;
    if (typeof taint !== "string") throw INVALID_TAINTS;
    prepareWork(taint.length);
    if (!taint || seen.has(taint)) continue;
    seen.add(taint);
    const length = Math.min(taint.length, MIN_PARTIAL_TAINT_LENGTH);
    let needles = needlesByLength.get(length);
    if (!needles) {
      needles = new Set<string>();
      needlesByLength.set(length, needles);
    }
    const windowCount = taint.length - length + 1;
    prepareWork(windowCount * length);
    for (let index = 0; index < windowCount; index += 1) {
      needles.add(taint.slice(index, index + length));
    }
  }
  return needlesByLength;
}

function scrubString(value: string, state: ScrubState): string {
  if (state.needlesByLength.size === 0) return value;
  const parts: string[] = [];
  let cursor = 0;
  let runStart = -1;
  let runEnd = 0;
  const flush = (): void => {
    spendWork(state, runStart - cursor + EXECUTOR_EGRESS_REDACTION.length);
    parts.push(value.slice(cursor, runStart), EXECUTOR_EGRESS_REDACTION);
    state.scrubCount += 1;
    cursor = runEnd;
  };
  // Match against the original text once, merging overlapping/adjacent windows.
  // Never rescan inserted markers or leave the unchecked tail of a matched fragment.
  for (let index = 0; index < value.length; index += 1) {
    let end = index;
    for (const [length, needles] of state.needlesByLength) {
      if (index + length > value.length) continue;
      spendWork(state, length);
      if (needles.has(value.slice(index, index + length))) end = Math.max(end, index + length);
    }
    if (end === index) continue;
    if (runStart < 0) runStart = index;
    else if (index > runEnd) {
      flush();
      runStart = index;
    }
    runEnd = Math.max(runEnd, end);
  }
  if (runStart < 0) return value;
  flush();
  spendWork(state, value.length - cursor);
  parts.push(value.slice(cursor));
  return parts.join("");
}

function valueType(value: unknown): string {
  if (value === null) return "null";
  try {
    if (Array.isArray(value)) return "array";
    if (value instanceof Error) return "error";
    if (value instanceof Date) return "date";
    if (typeof ArrayBuffer !== "undefined" && value instanceof ArrayBuffer) return "array-buffer";
    if (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer) return "shared-array-buffer";
    if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView(value)) return "array-buffer-view";
  } catch {
    // If instanceof throws (e.g. proxy trapping getPrototypeOf), safely fallback to typeof
  }
  return typeof value;
}

function opaque(
  state: ScrubState,
  reason: ExecutorEgressOpaqueValue["reason"],
  value: unknown,
  byteLength?: number
): ExecutorEgressOpaqueValue {
  state.opaqueFallbackCount += 1;
  return {
    kind: EXECUTOR_EGRESS_OPAQUE_KIND,
    reason,
    valueType: valueType(value),
    ...(byteLength === undefined ? {} : { byteLength })
  };
}

function binaryLength(value: unknown): number | undefined {
  try {
    if (typeof ArrayBuffer !== "undefined" && value instanceof ArrayBuffer) return value.byteLength;
    if (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer) return value.byteLength;
    if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView(value)) return value.byteLength;
  } catch {
    // If inspection throws, safely treat as non-binary
  }
  return undefined;
}

function scrubError(error: Error, state: ScrubState, depth: number): ExecutorEgressErrorValue {
  const properties: Record<string, unknown> = {};
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(error))) {
    if (!descriptor.enumerable || key === "name" || key === "message" || key === "stack" || key === "cause") continue;
    const safeKey = scrubString(key, state);
    properties[safeKey] = "value" in descriptor
      ? scrubValue(descriptor.value, state, depth + 1)
      : opaque(state, "accessor_property", descriptor);
  }
  const cause = "cause" in error
    ? scrubValue((error as Error & { cause?: unknown }).cause, state, depth + 1)
    : undefined;
  return {
    kind: EXECUTOR_EGRESS_ERROR_KIND,
    name: scrubString(typeof error.name === "string" ? error.name : "Error", state),
    message: scrubString(typeof error.message === "string" ? error.message : "", state),
    ...(typeof error.stack === "string" ? { stack: scrubString(error.stack, state) } : {}),
    ...(cause === undefined ? {} : { cause }),
    ...(Object.keys(properties).length === 0 ? {} : { properties })
  };
}

function scrubArray(value: unknown[], state: ScrubState, depth: number): unknown[] {
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Array.from({ length: value.length }, (_, index) => {
    const descriptor = descriptors[String(index)];
    if (!descriptor) return opaque(state, "unsupported_type", undefined);
    return "value" in descriptor
      ? scrubValue(descriptor.value, state, depth + 1)
      : opaque(state, "accessor_property", descriptor);
  });
}

function scrubPlainObject(value: Record<string, unknown>, state: ScrubState, depth: number): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!descriptor.enumerable) continue;
    const safeKey = scrubString(key, state);
    safe[safeKey] = "value" in descriptor
      ? scrubValue(descriptor.value, state, depth + 1)
      : opaque(state, "accessor_property", descriptor);
  }
  return safe;
}

function scrubValue(value: unknown, state: ScrubState, depth: number): unknown {
  state.nodes += 1;
  if (state.nodes > MAX_EGRESS_NODES) return opaque(state, "node_limit", value);
  if (depth > MAX_EGRESS_DEPTH) return opaque(state, "depth_limit", value);
  if (typeof value === "string") return scrubString(value, state);
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : opaque(state, "unsupported_type", value);
  }
  if (value === undefined || typeof value === "bigint" || typeof value === "function" || typeof value === "symbol") {
    return opaque(state, "unsupported_type", value);
  }

  const byteLength = binaryLength(value);
  if (byteLength !== undefined) return opaque(state, "binary", value, byteLength);
  try {
    if (value instanceof Date) return Number.isFinite(value.getTime())
      ? value.toISOString()
      : opaque(state, "unsupported_object", value);
  } catch {
    return opaque(state, "unsupported_object", value);
  }
  if (state.ancestors.has(value)) return opaque(state, "cycle", value);

  state.ancestors.add(value);
  try {
    if (value instanceof Error) return scrubError(value, state, depth);
    if (Array.isArray(value)) {
      return value.length > MAX_EGRESS_NODES
        ? opaque(state, "node_limit", value)
        : scrubArray(value, state, depth);
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      return scrubPlainObject(value as Record<string, unknown>, state, depth);
    }
    return opaque(state, "unsupported_object", value);
  } catch (error) {
    if (error === WORK_LIMIT) throw error;
    return opaque(state, "unsupported_object", value);
  } finally {
    state.ancestors.delete(value);
  }
}

/**
 * Produce a JSON-safe executor representation with invocation taints removed.
 * Unsupported/binary/cyclic values are replaced with typed opaque markers.
 */
export function scrubExecutorEgressValue(
  value: unknown,
  taints: Iterable<string> = [],
  telemetry?: ExecutorEgressContainmentTelemetry
): ExecutorEgressScrubResult {
  const state: ScrubState = {
    needlesByLength: new Map(),
    remainingWork: MAX_EGRESS_MATCH_WORK,
    ancestors: new Set<object>(),
    nodes: 0,
    scrubCount: 0,
    opaqueFallbackCount: 0
  };
  let safe: unknown;
  try {
    try {
      state.needlesByLength = prepareTaintNeedles(taints, state);
    } catch (error) {
      if (error === WORK_LIMIT) throw error;
      throw INVALID_TAINTS;
    }
    safe = scrubValue(value, state, 0);
  } catch (error) {
    safe = opaque(state, error === WORK_LIMIT ? "work_limit" : "invalid_taints", value);
  }
  if (telemetry) {
    telemetry.scrubCount += state.scrubCount;
    telemetry.opaqueFallbackCount += state.opaqueFallbackCount;
  }
  return {
    value: safe,
    scrubCount: state.scrubCount,
    opaqueFallbackCount: state.opaqueFallbackCount
  };
}

/** Scrub an exception while preserving an Error for existing catch contracts. */
export function scrubExecutorEgressError(
  error: unknown,
  taints: Iterable<string> = [],
  telemetry?: ExecutorEgressContainmentTelemetry
): Error {
  const scrubbed = scrubExecutorEgressValue(error, taints, telemetry).value;
  if (scrubbed && typeof scrubbed === "object" && !Array.isArray(scrubbed)) {
    const record = scrubbed as Partial<ExecutorEgressErrorValue>;
    if (record.kind === EXECUTOR_EGRESS_ERROR_KIND && typeof record.message === "string") {
      const safe = new Error(record.message);
      safe.name = typeof record.name === "string" ? record.name : "Error";
      if (typeof record.stack === "string") safe.stack = record.stack;
      if (record.cause !== undefined) (safe as Error & { cause?: unknown }).cause = record.cause;
      return safe;
    }
  }
  if (typeof scrubbed === "string") return new Error(scrubbed);
  return new Error("External connector returned an opaque error.");
}
