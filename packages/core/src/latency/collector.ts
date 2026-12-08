import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type {
  LatencySpanDraft,
  LatencySpanHandle,
  LatencySpanRecord,
  LatencySpanStatus,
  LatencyTracer,
  LatencyTracerClock,
  LatencyTracerOptions
} from "./types.js";
import { formatLatencyTimestampUtc, parseLatencyTimestamp } from "./timestamp.js";

const DEFAULT_SAMPLE_RATE = 1;
export const DEFAULT_DURABLE_LATENCY_SAMPLE_RATE = 0.25;
export const DEFAULT_MAX_LATENCY_SPANS = 200;
const latencyStorage = new AsyncLocalStorage<LatencyTracer>();
let activeTracerScopes = 0;

function defaultClock(): LatencyTracerClock {
  return {
    now: () => {
      if (typeof performance !== "undefined" && typeof performance.now === "function") {
        return performance.now();
      }
      return Date.now();
    },
    isoNow: () => new Date().toISOString()
  };
}

function parseSampleRate(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return DEFAULT_SAMPLE_RATE;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_SAMPLE_RATE;
  return Math.min(1, Math.max(0, parsed));
}

export function latencyCaptureEnabled(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  if (typeof process === "undefined") return false;
  const benchTrace = process.env.SERAI_BENCH_TRACE?.trim();
  if (benchTrace === "0") return false;
  if (benchTrace === "1") return true;
  return process.env.SERAI_LATENCY_TRACE === "1";
}

export function latencySampleRate(explicit?: number): number {
  if (explicit !== undefined) return Math.min(1, Math.max(0, explicit));
  if (typeof process === "undefined") return DEFAULT_SAMPLE_RATE;
  return parseSampleRate(process.env.SERAI_LATENCY_SAMPLE_RATE);
}

/**
 * Host policy for the always-available latency tap. The explicit bench switch is
 * authoritative; otherwise durable runtimes sample one request root in four.
 * The legacy latency switch remains supported for operators who already use it.
 *
 * When `budget` is supplied the resolved rate is passed through the telemetry budget ladder,
 * so a host that knows its row budget degrades automatically (and visibly) instead of writing
 * raw spans until the table is the largest object in the database. Omitting `budget` keeps the
 * historical behaviour exactly.
 */
export function resolveLatencyCaptureSampleRate(input: {
  durableRuntime: boolean;
  env?: Partial<Pick<NodeJS.ProcessEnv, "SERAI_BENCH_TRACE" | "SERAI_LATENCY_TRACE" | "SERAI_LATENCY_SAMPLE_RATE">>;
  budget?: Omit<LatencyBudgetInput, "requestedSampleRate">;
}): number {
  const rate = resolveEnvLatencyCaptureSampleRate(input);
  if (!input.budget) return rate;
  if (rate <= 0) return 0;
  return applyLatencyBudgetLadder({ ...input.budget, requestedSampleRate: rate }).sampleRate;
}

/**
 * Resolve the complete budget posture for a host that can observe its durable row usage.
 *
 * Returning only `sampleRate` made the 70% roots-only ceiling, raw-write stop, retention posture,
 * and loss reason advisory: the production caller literally could not consume them. An explicitly
 * disabled capture returns `undefined` before entering the ladder, so an operator switch never
 * manufactures a budget-loss counter.
 */
export function resolveLatencyCaptureDecision(input: {
  durableRuntime: boolean;
  env?: Partial<Pick<NodeJS.ProcessEnv, "SERAI_BENCH_TRACE" | "SERAI_LATENCY_TRACE" | "SERAI_LATENCY_SAMPLE_RATE">>;
  budget: Omit<LatencyBudgetInput, "requestedSampleRate">;
}): LatencyBudgetDecision | undefined {
  const requestedSampleRate = resolveEnvLatencyCaptureSampleRate(input);
  if (requestedSampleRate <= 0) return undefined;
  return applyLatencyBudgetLadder({ ...input.budget, requestedSampleRate });
}

function resolveEnvLatencyCaptureSampleRate(input: {
  durableRuntime: boolean;
  env?: Partial<Pick<NodeJS.ProcessEnv, "SERAI_BENCH_TRACE" | "SERAI_LATENCY_TRACE" | "SERAI_LATENCY_SAMPLE_RATE">>;
}): number {
  const env = input.env ?? (typeof process === "undefined" ? {} : process.env);
  const benchTrace = env.SERAI_BENCH_TRACE?.trim();
  if (benchTrace === "0") return 0;
  if (benchTrace === "1") return 1;
  if (benchTrace) return 0;

  const legacyTrace = env.SERAI_LATENCY_TRACE?.trim();
  if (legacyTrace === "0") return 0;
  if (legacyTrace === "1") return parseSampleRate(env.SERAI_LATENCY_SAMPLE_RATE);
  if (legacyTrace) return 0;

  return input.durableRuntime ? DEFAULT_DURABLE_LATENCY_SAMPLE_RATE : 0;
}

/* ------------------------------------------------------------------------------------------ *
 * Telemetry budget ladder
 *
 * Operator ruling (2026-08-24): latency telemetry MAY be lossy, governance evidence may not.
 * `bench_latency_spans` is the largest row-growth source in the database, so raw span writes
 * degrade along a fixed ladder as the telemetry share of the row budget fills up. Governance /
 * approval / receipt evidence holds a RESERVED slice of the budget that telemetry can never
 * consume: the ladder is measured against `budgetRows - reservedRows`, never against the whole
 * budget, so telemetry hits "stopped" while the reserve is still completely untouched.
 *
 * Every rung that loses signal increments a process-wide dropped-signal counter keyed by reason.
 * A silent drop would recreate exactly the blindness this ladder exists to fix, so the counter
 * is bumped inside `applyLatencyBudgetLadder` itself — a caller cannot forget to record it.
 * ------------------------------------------------------------------------------------------ */

/** At 70% of the telemetry budget: keep the request root (the aggregate), drop child spans. */
export const LATENCY_BUDGET_COARSEN_AT = 0.7;
/** At 85%: still roots-only, and the raw sample rate is cut to a fifth of what was asked for. */
export const LATENCY_BUDGET_SAMPLE_CUT_AT = 0.85;
/** At 100%: no raw rows at all. Aggregates/rollups continue; raw capture stops. */
export const LATENCY_BUDGET_STOP_AT = 1;
/** Multiplier applied to the requested sample rate on the `reduced-sample` rung. */
export const LATENCY_BUDGET_SAMPLE_CUT_FACTOR = 0.2;
/** Share of the row budget fenced off for governance/approval/receipt evidence by default. */
export const DEFAULT_GOVERNANCE_RESERVED_FRACTION = 0.25;
/** Metric key the dropped-signal counter surfaces under, so the loss is queryable, not folklore. */
export const LATENCY_DROPPED_SIGNAL_METRIC_KEY = "telemetry.latency.dropped_signals";

export type LatencyBudgetTier = "full" | "aggregate-only" | "reduced-sample" | "stopped";
export type LatencySpanRetention = "full-trace" | "roots-only" | "none";

/** Reason codes the dropped-signal counter is keyed by. One per lossy rung. */
export const LATENCY_SIGNAL_LOSS_REASONS = {
  coarsen: "budget-coarsen-to-aggregates",
  sampleCut: "budget-raw-sample-cut",
  stop: "budget-raw-writes-stopped",
  policyFailure: "latency-policy-resolution-failed",
  rawWriteFailure: "latency-raw-persistence-failed"
} as const;

export interface LatencyBudgetInput {
  /** Rows telemetry has already consumed. */
  usedRows: number;
  /** Total row budget for the telemetry + governance pool. */
  budgetRows: number;
  /** Explicit governance reserve. Wins over `reservedFraction` when both are supplied. */
  reservedRows?: number;
  /** Governance reserve as a fraction of `budgetRows`. Defaults to 25%. */
  reservedFraction?: number;
  /** Sample rate the host would use with an empty budget. */
  requestedSampleRate: number;
  /** Per-root span ceiling the host would use with an empty budget. */
  requestedMaxSpans?: number;
  /** Optional production scope used to keep failed loss-metric retries correctly attributed. */
  signalScope?: LatencySignalScope;
}

export interface LatencySignalScope {
  workspaceId: string;
  projectId?: string;
  surface?: string;
}

export interface LatencyBudgetDecision {
  tier: LatencyBudgetTier;
  /** usedRows / telemetryBudgetRows. 1 (stopped) when telemetry has no budget at all. */
  usedRatio: number;
  /** Budget telemetry may actually consume: `budgetRows - reservedRows`, floored at zero. */
  telemetryBudgetRows: number;
  /** Rows fenced off for governance evidence. Telemetry never draws from these. */
  reservedRows: number;
  sampleRate: number;
  maxSpans: number;
  retention: LatencySpanRetention;
  writeRawSpans: boolean;
  /** Aggregates/rollups survive every rung — they are the signal that outlives the raw rows. */
  writeAggregates: true;
  /** Reason code recorded for this decision, or undefined on the lossless `full` rung. */
  lossReason?: string;
  /** Process-wide dropped-signal total AFTER this decision was recorded. */
  droppedSignalCount: number;
  reason: string;
}

const UNSCOPED_LATENCY_SIGNAL_KEY = "unscoped";
const droppedLatencySignals = new Map<string, Map<string, number>>();

export interface DroppedLatencySignalSnapshot {
  metricKey: string;
  total: number;
  byReason: Record<string, number>;
}

function latencySignalScopeKey(scope: LatencySignalScope | undefined): string {
  return scope
    ? JSON.stringify([scope.workspaceId, scope.projectId ?? null, scope.surface ?? null])
    : UNSCOPED_LATENCY_SIGNAL_KEY;
}

function snapshotDroppedSignals(
  scope?: LatencySignalScope,
  allScopes = false
): DroppedLatencySignalSnapshot {
  const byReason: Record<string, number> = {};
  let total = 0;
  const selectedKey = latencySignalScopeKey(scope);
  for (const [scopeKey, reasons] of droppedLatencySignals) {
    if (!allScopes && scopeKey !== selectedKey) continue;
    for (const [reason, count] of reasons) {
      byReason[reason] = (byReason[reason] ?? 0) + count;
      total += count;
    }
  }
  return {
    metricKey: LATENCY_DROPPED_SIGNAL_METRIC_KEY,
    total,
    byReason: Object.fromEntries(Object.entries(byReason).sort(([left], [right]) => left.localeCompare(right)))
  };
}

/**
 * Record telemetry that was deliberately not written. Returns the new process-wide total so a
 * caller can surface it immediately; loss is never allowed to be silent.
 */
export function recordDroppedLatencySignal(
  reason: string,
  count = 1,
  scope?: LatencySignalScope
): number {
  if (!Number.isFinite(count)) throw new Error("Dropped latency signal count must be finite.");
  const increment = Math.max(0, Math.floor(count));
  if (increment === 0) return snapshotDroppedSignals(undefined, true).total;
  const scopeKey = latencySignalScopeKey(scope);
  const reasons = droppedLatencySignals.get(scopeKey) ?? new Map<string, number>();
  reasons.set(reason, (reasons.get(reason) ?? 0) + increment);
  droppedLatencySignals.set(scopeKey, reasons);
  return snapshotDroppedSignals(undefined, true).total;
}

/** Read the dropped-signal counter without clearing it. */
export function droppedLatencySignalSnapshot(scope?: LatencySignalScope): DroppedLatencySignalSnapshot {
  return snapshotDroppedSignals(scope, scope === undefined);
}

/** Read and reset exactly one scope; no scope means the legacy unscoped bucket only. */
export function drainDroppedLatencySignals(scope?: LatencySignalScope): DroppedLatencySignalSnapshot {
  const snapshot = snapshotDroppedSignals(scope);
  droppedLatencySignals.delete(latencySignalScopeKey(scope));
  return snapshot;
}

/** Diagnostic/test reset across every scope. Never use this result for tenant persistence. */
export function drainAllDroppedLatencySignals(): DroppedLatencySignalSnapshot {
  const snapshot = snapshotDroppedSignals(undefined, true);
  droppedLatencySignals.clear();
  return snapshot;
}

function requirePositiveBudget(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Latency budget ${label} must be a finite non-negative number.`);
  }
  return value;
}

/**
 * Resolve the telemetry write posture for the current budget position and record any loss.
 *
 * Thresholds are inclusive at the rung boundary: exactly 70% coarsens, exactly 85% cuts the
 * sample rate, exactly 100% stops raw writes.
 */
export function applyLatencyBudgetLadder(input: LatencyBudgetInput): LatencyBudgetDecision {
  const usedRows = requirePositiveBudget(input.usedRows, "usedRows");
  const budgetRows = requirePositiveBudget(input.budgetRows, "budgetRows");
  const reservedFraction = input.reservedFraction ?? DEFAULT_GOVERNANCE_RESERVED_FRACTION;
  if (!Number.isFinite(reservedFraction) || reservedFraction < 0 || reservedFraction > 1) {
    throw new Error("Latency budget reservedFraction must be between 0 and 1.");
  }
  const reservedRows = Math.min(
    budgetRows,
    input.reservedRows === undefined
      ? Math.ceil(budgetRows * reservedFraction)
      : requirePositiveBudget(input.reservedRows, "reservedRows")
  );
  const telemetryBudgetRows = Math.max(0, budgetRows - reservedRows);
  const requestedSampleRate = Math.min(1, Math.max(0, input.requestedSampleRate));
  const requestedMaxSpans = input.requestedMaxSpans === undefined || !Number.isFinite(input.requestedMaxSpans)
    ? DEFAULT_MAX_LATENCY_SPANS
    : Math.max(1, Math.floor(input.requestedMaxSpans));
  const usedRatio = telemetryBudgetRows > 0 ? usedRows / telemetryBudgetRows : 1;

  const base = { usedRatio, telemetryBudgetRows, reservedRows, writeAggregates: true as const };

  if (usedRatio >= LATENCY_BUDGET_STOP_AT) {
    const droppedSignalCount = recordDroppedLatencySignal(
      LATENCY_SIGNAL_LOSS_REASONS.stop,
      1,
      input.signalScope
    );
    return {
      ...base,
      tier: "stopped",
      sampleRate: 0,
      maxSpans: requestedMaxSpans,
      retention: "none",
      writeRawSpans: false,
      lossReason: LATENCY_SIGNAL_LOSS_REASONS.stop,
      droppedSignalCount,
      reason: `telemetry used ${usedRows}/${telemetryBudgetRows} rows: raw latency writes stopped, ` +
        `${reservedRows} governance rows stay reserved`
    };
  }
  if (usedRatio >= LATENCY_BUDGET_SAMPLE_CUT_AT) {
    const droppedSignalCount = recordDroppedLatencySignal(
      LATENCY_SIGNAL_LOSS_REASONS.sampleCut,
      1,
      input.signalScope
    );
    return {
      ...base,
      tier: "reduced-sample",
      sampleRate: requestedSampleRate * LATENCY_BUDGET_SAMPLE_CUT_FACTOR,
      maxSpans: 1,
      retention: "roots-only",
      writeRawSpans: true,
      lossReason: LATENCY_SIGNAL_LOSS_REASONS.sampleCut,
      droppedSignalCount,
      reason: `telemetry used ${usedRows}/${telemetryBudgetRows} rows: raw sampling cut to ` +
        `${LATENCY_BUDGET_SAMPLE_CUT_FACTOR}x and traces coarsened to request roots`
    };
  }
  if (usedRatio >= LATENCY_BUDGET_COARSEN_AT) {
    const droppedSignalCount = recordDroppedLatencySignal(
      LATENCY_SIGNAL_LOSS_REASONS.coarsen,
      1,
      input.signalScope
    );
    return {
      ...base,
      tier: "aggregate-only",
      sampleRate: requestedSampleRate,
      maxSpans: 1,
      retention: "roots-only",
      writeRawSpans: true,
      lossReason: LATENCY_SIGNAL_LOSS_REASONS.coarsen,
      droppedSignalCount,
      reason: `telemetry used ${usedRows}/${telemetryBudgetRows} rows: traces coarsened to ` +
        "request roots, child spans dropped"
    };
  }
  return {
    ...base,
    tier: "full",
    sampleRate: requestedSampleRate,
    maxSpans: requestedMaxSpans,
    retention: "full-trace",
    writeRawSpans: true,
    droppedSignalCount: snapshotDroppedSignals(undefined, true).total,
    reason: `telemetry used ${usedRows}/${telemetryBudgetRows} rows: full traces retained`
  };
}

export function createLatencyTracer(options: LatencyTracerOptions): LatencyTracer | undefined {
  const sampleRate = latencySampleRate(options.sampleRate);
  if (sampleRate <= 0) return undefined;
  const random = options.random ?? Math.random;
  if (sampleRate < 1 && random() >= sampleRate) return undefined;
  return createBufferingLatencyTracer({ ...options, sampleRate });
}

export function currentLatencyTracer(): LatencyTracer | undefined {
  if (activeTracerScopes <= 0) return undefined;
  return latencyStorage.getStore();
}

export function runWithLatencyTracer<T>(tracer: LatencyTracer | undefined, fn: () => T): T {
  if (!tracer) return fn();
  activeTracerScopes += 1;
  let result: T;
  try {
    result = latencyStorage.run(tracer, fn);
  } catch (error) {
    activeTracerScopes -= 1;
    throw error;
  }
  if (result && typeof (result as unknown as PromiseLike<unknown>).then === "function") {
    return Promise.resolve(result).finally(() => {
      activeTracerScopes -= 1;
    }) as T;
  }
  activeTracerScopes -= 1;
  return result;
}

interface OpenSpan {
  id: string;
  parentSpanId?: string;
  unitKind: LatencySpanDraft["unitKind"];
  unitName: string;
  metadata?: Record<string, unknown>;
  startMs: number;
  at: string;
}

export function createBufferingLatencyTracer(options: LatencyTracerOptions): LatencyTracer {
  const clock = options.clock ?? defaultClock();
  const idFactory = options.idFactory ?? randomUUID;
  const codeVersion = options.codeVersion ?? "dev";
  const sampleRate = latencySampleRate(options.sampleRate);
  const maxSpans = options.maxSpans === undefined || !Number.isFinite(options.maxSpans)
    ? DEFAULT_MAX_LATENCY_SPANS
    : Math.max(1, Math.floor(options.maxSpans));
  const buffer: LatencySpanRecord[] = [];
  const stack: OpenSpan[] = [];
  const requestStartMs = clock.now();
  const requestAt = clock.isoNow();
  const requestTimestamp = parseLatencyTimestamp(requestAt);
  const traceId = idFactory();
  let overheadMs = 0;
  let droppedSpans = 0;
  let finished = false;

  function wallAt(startMs: number): string {
    const offsetMs = startMs - requestStartMs;
    const offsetMicroseconds = Math.trunc(offsetMs * 1_000);
    if (!Number.isSafeInteger(offsetMicroseconds)) {
      throw new Error("Latency monotonic clock offset must resolve to safe microseconds.");
    }
    return formatLatencyTimestampUtc(
      requestTimestamp.epochMicroseconds + BigInt(offsetMicroseconds)
    );
  }

  function stamp(input: OpenSpan, status: LatencySpanStatus, endMs: number, metadata?: Record<string, unknown>): void {
    const rootSpan = input.id === root.id;
    const capacity = rootSpan ? maxSpans : Math.max(0, maxSpans - 1);
    if (buffer.length >= capacity) {
      droppedSpans += 1;
      return;
    }
    const combinedMetadata = {
      ...(input.metadata ?? {}),
      ...(metadata ?? {}),
      ...(rootSpan && droppedSpans > 0 ? { droppedSpans } : {})
    };
    buffer.push({
      id: input.id,
      traceId,
      ...(input.parentSpanId ? { parentSpanId: input.parentSpanId } : {}),
      at: input.at,
      workspaceId: options.workspaceId,
      ...(options.projectId ? { projectId: options.projectId } : {}),
      ...(options.actorId ? { actorId: options.actorId } : {}),
      ...(options.surface ? { surface: options.surface } : {}),
      ...(options.sessionRef ? { sessionRef: options.sessionRef } : {}),
      ...(options.requestId ? { requestId: options.requestId } : {}),
      unitKind: input.unitKind,
      unitName: input.unitName,
      startOffsetMs: input.startMs - requestStartMs,
      durationMs: Math.max(0, endMs - input.startMs),
      status,
      ...(Object.keys(combinedMetadata).length > 0 ? { metadata: combinedMetadata } : {}),
      codeVersion,
      sampleRate
    });
  }

  function closeSpan(open: OpenSpan, status: LatencySpanStatus, metadata?: Record<string, unknown>): void {
    const overheadStartMs = clock.now();
    const endMs = overheadStartMs;
    stamp(open, status, endMs, metadata);
    overheadMs += clock.now() - overheadStartMs;
  }

  const root: OpenSpan = {
    id: idFactory(),
    unitKind: options.unitKind ?? "request",
    unitName: options.unitName ?? "request",
    metadata: options.metadata,
    startMs: requestStartMs,
    at: requestAt
  };
  stack.push(root);

  return {
    enabled: true,
    traceId,
    startSpan(input): LatencySpanHandle {
      const overheadStartMs = clock.now();
      const parent = stack[stack.length - 1];
      const open: OpenSpan = {
        id: idFactory(),
        ...(parent ? { parentSpanId: parent.id } : {}),
        unitKind: input.unitKind,
        unitName: input.unitName,
        metadata: input.metadata,
        startMs: overheadStartMs,
        at: wallAt(overheadStartMs)
      };
      stack.push(open);
      let ended = false;
      overheadMs += clock.now() - overheadStartMs;
      return {
        id: open.id,
        end(status: LatencySpanStatus = "ok", metadata?: Record<string, unknown>): void {
          if (ended) return;
          ended = true;
          const index = stack.findIndex((item) => item.id === open.id);
          if (index >= 0) stack.splice(index, 1);
          closeSpan(open, status, metadata);
        }
      };
    },
    finish(status: LatencySpanStatus = "ok", metadata?: Record<string, unknown>): void {
      if (finished) return;
      finished = true;
      while (stack.length > 1) {
        const open = stack.pop();
        if (open) closeSpan(open, "error", { unfinished: true });
      }
      const openRoot = stack.pop();
      if (openRoot) closeSpan(openRoot, status, metadata);
    },
    drain(): LatencySpanRecord[] {
      this.finish();
      if (overheadMs > 0 && buffer.length < maxSpans) {
        buffer.push({
          id: idFactory(),
          traceId,
          parentSpanId: root.id,
          at: wallAt(clock.now()),
          workspaceId: options.workspaceId,
          ...(options.projectId ? { projectId: options.projectId } : {}),
          ...(options.actorId ? { actorId: options.actorId } : {}),
          ...(options.surface ? { surface: options.surface } : {}),
          ...(options.sessionRef ? { sessionRef: options.sessionRef } : {}),
          ...(options.requestId ? { requestId: options.requestId } : {}),
          unitKind: "telemetry",
          unitName: "latency.collector.overhead",
          startOffsetMs: 0,
          durationMs: overheadMs,
          status: "ok",
          metadata: { measured: "collector-bookkeeping" },
          codeVersion,
          sampleRate
        });
      }
      return buffer.splice(0, buffer.length);
    }
  };
}
