import { Buffer } from "node:buffer";
import { deterministicUuid, isUuid } from "../ids.js";
import {
  benchRollupCohortCosts,
  buildBenchLatencyRollups,
  latencySpanIsPinned,
  planBenchTelemetryCompaction,
  type BenchCompactionPlan,
  type BenchLatencyRollup
} from "./compaction.js";
import { latencyTimestampOrderKey } from "../latency/timestamp.js";
import type { LatencySpanRecord } from "../latency/types.js";

/** The preview refuses an oversized window whole; it never treats a sliced cohort as complete. */
export const BENCH_COMPACTION_PREVIEW_MAX_SPANS = 50_000;
/** Bound the data inspected and serialized by this read-only preview, including retained raw rows. */
export const BENCH_COMPACTION_PREVIEW_MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
const MAX_JSON_DEPTH = 32;

export interface BenchCompactionEconomics {
  /** Exact UTF-8 JSON bytes of the explicit insert projections below, not PostgreSQL disk bytes. */
  byteBasis: "insert-payload-json-utf8-v1";
  coverage: "provided-span-window";
  inputRows: number;
  retainedRawRows: number;
  retiredRows: number;
  rollupRows: number;
  netRowDelta: number;
  inputPayloadBytes: number;
  retainedRawPayloadBytes: number;
  retiredPayloadBytes: number;
  errorSamplePayloadBytes: number;
  rollupPayloadBytes: number;
  /** Rollup payload bytes minus retired raw payload bytes. Positive values mean modeled payload growth. */
  netPayloadByteDelta: number;
  /** A dense cohort may offset losing cohorts in the total; expose those losses separately. */
  payloadIncreasingCohorts: number;
  /** Includes break-even cohorts: strict byte reduction requires this to be zero too. */
  payloadNonReducingCohorts: number;
  largestCohortPayloadIncrease: number;
  verdict: "no-compaction" | "rows-and-payload-reduced" | "payload-growth" | "payload-break-even" | "mixed-cohort-economics";
  /** Heap/index/TOAST/WAL costs require backend observations. Deletion is not a disk-shrink claim. */
  physicalReclaimedBytes: null;
  /** The hosted SQL contract still enforces rows only; a preview never supplies deletion proof. */
  hostedByteEnforcement: "unverified";
}

export type BenchCompactionPreview =
  | { status: "available"; plan: BenchCompactionPlan; economics: BenchCompactionEconomics }
  | {
    status: "unavailable";
    reason: "span-limit" | "payload-byte-limit" | "invalid-input";
    inputRows: number;
    maxSpans: number;
    maxPayloadBytes: number;
  };

/**
 * A byte model must price what apply writes: eight metric insert payloads with repeated dims and
 * source hashes, rather than the single in-memory rollup object. Generated/default columns are
 * absent on both sides. This measures a serialized insert projection, deliberately not tuple or index
 * size, and excludes the plan's source-id arrays because those are not stored in metric rows.
 */
export function benchRollupMetricInsertPayloads(rollup: BenchLatencyRollup, observedThrough: string): Record<string, unknown>[] {
  const dims = {
    resolution: rollup.resolution,
    bucketStart: rollup.bucketStart,
    bucketEnd: rollup.bucketEnd,
    ...(rollup.surface === undefined ? {} : { surface: rollup.surface }),
    spanKind: rollup.spanKind,
    sourceHash: rollup.sourceHash,
    sourceCount: rollup.count
  };
  return [
    ["count", rollup.count],
    ["estimated_volume", rollup.estimatedVolume],
    ["error_rate", rollup.errorRate],
    ["p50_ms", rollup.p50Ms],
    ["p95_ms", rollup.p95Ms],
    ["p99_ms", rollup.p99Ms],
    ["min_ms", rollup.minMs],
    ["max_ms", rollup.maxMs]
  ].map(([metric, value]) => ({
    workspace_id: rollup.workspaceId,
    project_id: rollup.projectId ?? null,
    metric_key: `bench.rollup.${metric}`,
    dims,
    value,
    window: rollup.resolution,
    run_ref: `bench-rollup:${rollup.resolution}:${rollup.sourceHash}`,
    source: "bench",
    recorded_at: observedThrough
  }));
}

export function benchSpanInsertPayload(span: LatencySpanRecord): Record<string, unknown> {
  // Keep identity normalization and timestamp spelling identical to buildBenchLatencySpanRow.
  // Workspace/project/actor aliases are the supplied window's IDs; this pure preview cannot
  // resolve hosted aliases or claim to know database-generated created_at values.
  latencyTimestampOrderKey(span.at);
  return {
    id: isUuid(span.id) ? span.id : deterministicUuid(`bench-latency-span:${span.id}`),
    trace_id: isUuid(span.traceId) ? span.traceId : deterministicUuid(`bench-latency-trace:${span.traceId}`),
    parent_span_id: span.parentSpanId && isUuid(span.parentSpanId) ? span.parentSpanId : null,
    at: span.at,
    workspace_id: span.workspaceId,
    project_id: span.projectId || null,
    actor_id: span.actorId || null,
    surface: span.surface ?? null,
    session_ref: span.sessionRef ?? null,
    request_id: span.requestId ?? null,
    unit_kind: span.unitKind,
    unit_name: span.unitName,
    start_offset_ms: span.startOffsetMs,
    duration_ms: span.durationMs,
    status: span.status,
    sample_rate: span.sampleRate,
    code_version: span.codeVersion,
    metadata: span.metadata ?? {}
  };
}

class PayloadLimit extends Error {}

/** Count bounded JSON without allocating a JSON string for an arbitrarily large metadata blob. */
function payloadBytes(value: unknown, remaining: number, depth = 0, ancestors = new Set<object>()): number {
  if (remaining < 0) throw new PayloadLimit();
  if (depth > MAX_JSON_DEPTH) throw new Error("Unsupported preview metadata depth.");
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
    if (bytes > remaining) throw new PayloadLimit();
    return bytes;
  }
  if (typeof value === "string") {
    // Each UTF-16 code unit needs at least one UTF-8 JSON byte. This early check prevents an
    // oversized leaf from being serialized before its budget is tested.
    if (value.length + 2 > remaining) throw new PayloadLimit();
    const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
    if (bytes > remaining) throw new PayloadLimit();
    return bytes;
  }
  if (typeof value !== "object" || ancestors.has(value)) throw new Error("Unsupported preview payload.");
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    throw new Error("Preview payloads must be plain JSON.");
  }
  ancestors.add(value);
  let bytes = 2;
  let count = 0;
  try {
    if (Array.isArray(value)) {
      if (value.length > remaining) throw new PayloadLimit();
      for (const item of value) {
        if (count++ > 0) bytes += 1;
        bytes += payloadBytes(item === undefined ? null : item, remaining - bytes, depth + 1, ancestors);
      }
    } else {
      for (const key in value) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
        const item = (value as Record<string, unknown>)[key];
        if (item === undefined) continue;
        if (count++ > 0) bytes += 1;
        bytes += payloadBytes(key, remaining - bytes, depth + 1, ancestors) + 1;
        bytes += payloadBytes(item, remaining - bytes, depth + 1, ancestors);
      }
    }
  } finally {
    ancestors.delete(value);
  }
  if (bytes > remaining) throw new PayloadLimit();
  return bytes;
}

/**
 * Cheap offline preview for the current provided window. It reads no backend and writes nothing.
 * Whole-window refusal preserves frozen cohort completeness: raising an inspection limit needs
 * another explicitly complete window, not continuation over an arbitrary slice of a day cohort.
 * The hosted planner/apply remains the authority for its frozen SQL snapshot and legal holds.
 */
export function previewBenchTelemetryCompaction(input: {
  spans: readonly LatencySpanRecord[];
  cutoff: string;
  /** Frozen observation timestamp used by the SQL metric inserts; defaults to cutoff for modeling. */
  observedThrough?: string;
  maxSpans?: number;
  maxPayloadBytes?: number;
}): BenchCompactionPreview {
  const maxSpans = input.maxSpans ?? BENCH_COMPACTION_PREVIEW_MAX_SPANS;
  const maxPayloadBytes = input.maxPayloadBytes ?? BENCH_COMPACTION_PREVIEW_MAX_PAYLOAD_BYTES;
  if (!Number.isSafeInteger(maxSpans) || maxSpans < 1 || maxSpans > BENCH_COMPACTION_PREVIEW_MAX_SPANS ||
    !Number.isSafeInteger(maxPayloadBytes) || maxPayloadBytes < 1 || maxPayloadBytes > BENCH_COMPACTION_PREVIEW_MAX_PAYLOAD_BYTES) {
    throw new Error("Bench compaction preview limits must be positive safe integers within the hard ceilings.");
  }
  const unavailable = (reason: Extract<BenchCompactionPreview, { status: "unavailable" }>["reason"]): BenchCompactionPreview => ({
    status: "unavailable", reason, inputRows: input.spans.length, maxSpans, maxPayloadBytes
  });
  if (input.spans.length > maxSpans) return unavailable("span-limit");

  try {
    const cutoffKey = latencyTimestampOrderKey(input.cutoff);
    const observedThrough = input.observedThrough ?? input.cutoff;
    latencyTimestampOrderKey(observedThrough);
    const bytesById = new Map<string, number>();
    let inputPayloadBytes = 0;
    for (const span of input.spans) {
      if (bytesById.has(span.id)) return unavailable("invalid-input");
      const bytes = payloadBytes(benchSpanInsertPayload(span), maxPayloadBytes - inputPayloadBytes);
      bytesById.set(span.id, bytes);
      inputPayloadBytes += bytes;
    }
    const eligible = input.spans.filter((span) => latencyTimestampOrderKey(span.at) < cutoffKey && !latencySpanIsPinned(span));
    const rollups = (["hour", "day"] as const).flatMap((resolution) => buildBenchLatencyRollups(eligible, resolution));
    const plan = planBenchTelemetryCompaction({ spans: input.spans, rollups, cutoff: input.cutoff });
    const selectedRollups = new Set(plan.rollupIds);
    const candidateIds = new Set(plan.rawCandidateIds);
    const cohortBySpan = new Map<string, number>();
    const compactedCohorts = new Set<number>();
    const cohortByteDeltas = benchRollupCohortCosts(eligible).map((cohort, index) => {
      let bytes = 0;
      for (const id of cohort.spanIds) {
        cohortBySpan.set(id, index);
        if (candidateIds.has(id)) bytes -= bytesById.get(id)!;
      }
      return bytes;
    });
    let rollupPayloadBytes = 0;
    for (const rollup of rollups) {
      if (!selectedRollups.has(rollup.id)) continue;
      let bytes = 0;
      for (const row of benchRollupMetricInsertPayloads(rollup, observedThrough)) {
        bytes += payloadBytes(row, maxPayloadBytes - inputPayloadBytes - rollupPayloadBytes - bytes);
      }
      rollupPayloadBytes += bytes;
      const cohort = cohortBySpan.get(rollup.sourceSpanIds[0]!);
      if (cohort === undefined) return unavailable("invalid-input");
      compactedCohorts.add(cohort);
      cohortByteDeltas[cohort]! += bytes;
    }
    const retiredPayloadBytes = plan.rawCandidateIds.reduce((sum, id) => sum + bytesById.get(id)!, 0);
    const netPayloadByteDelta = rollupPayloadBytes - retiredPayloadBytes;
    const payloadIncreasingCohorts = cohortByteDeltas.filter((bytes) => bytes > 0).length;
    const payloadNonReducingCohorts = [...compactedCohorts].filter((index) => cohortByteDeltas[index]! >= 0).length;
    return {
      status: "available",
      plan,
      economics: {
        byteBasis: "insert-payload-json-utf8-v1",
        coverage: "provided-span-window",
        inputRows: input.spans.length,
        retainedRawRows: input.spans.length - plan.retiredRowCount,
        retiredRows: plan.retiredRowCount,
        rollupRows: plan.rollupRowCost,
        netRowDelta: plan.netRowDelta,
        inputPayloadBytes,
        retainedRawPayloadBytes: inputPayloadBytes - retiredPayloadBytes,
        retiredPayloadBytes,
        errorSamplePayloadBytes: plan.errorSampleIds.reduce((sum, id) => sum + bytesById.get(id)!, 0),
        rollupPayloadBytes,
        netPayloadByteDelta,
        payloadIncreasingCohorts,
        payloadNonReducingCohorts,
        largestCohortPayloadIncrease: cohortByteDeltas.reduce((largest, bytes) => Math.max(largest, bytes), 0),
        verdict: plan.retiredRowCount === 0 ? "no-compaction" : netPayloadByteDelta > 0 ? "payload-growth" :
          netPayloadByteDelta === 0 ? "payload-break-even" :
            payloadNonReducingCohorts > 0 ? "mixed-cohort-economics" : "rows-and-payload-reduced",
        physicalReclaimedBytes: null,
        hostedByteEnforcement: "unverified"
      }
    };
  } catch (error) {
    return unavailable(error instanceof PayloadLimit ? "payload-byte-limit" : "invalid-input");
  }
}
