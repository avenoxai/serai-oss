// Production latency and bench-trace telemetry for every CLI command (A-CLI-06): the per-command
// latency tracer, span persistence with the production capture decision and loss accounting, and the
// opt-in bench-trace collector. Kept apart from the benchmark scenario suite in ./latency.ts, which
// fabricates mem0 hits and writes vector caches; nothing here may import that half. It stays under
// bench/ so the governed-mutation inventory keeps classifying it as cli-benchmark-state-primitive.
// harness-hook-core.ts keeps its own slim collector twin on purpose (the hook import graph).
import {
  DEFAULT_TUNING,
  LATENCY_SIGNAL_LOSS_REASONS,
  applyProductionLatencyCaptureDecision,
  appendMetricSnapshots,
  benchTraceCaptureEnabled,
  createBufferingBenchTraceCollector,
  createLatencyTracer,
  persistDroppedLatencySignalMetrics,
  recordDroppedLatencySignal,
  resolveAuthoritativeProductionLatencyCaptureDecision,
  resolveLatencyCaptureSampleRate,
  resolveWorkspaceTuningWithProvenance,
  type AgentSurface,
  type BenchTraceCollector,
  type BenchTraceTuningProvenance,
  type HubStore,
  type HubTuning,
  type LatencyBudgetEnv,
  type LatencyTracer,
  type LatencyWriteTrackingOutcome
} from "@serai/core";
import { assertSurface } from "../cli-validators.js";
import { flushRuntimeStore, runtimeStore } from "../runtime-store.js";

// Bench-trace host wiring (hub-bench B2): SERAI_BENCH_TRACE=1 turns capture on.
// undefined (not a noop collector) when off, so instrumented call sites pay nothing.
export async function newBenchTraceCollector(
  workspaceId?: string,
  options: { tuning?: HubTuning; tuningProvenance?: BenchTraceTuningProvenance; sessionRef?: string } = {}
): Promise<BenchTraceCollector | undefined> {
  if (!benchTraceCaptureEnabled()) return undefined;
  if (options.tuningProvenance) {
    return createBufferingBenchTraceCollector({
      codeVersion: process.env.SERAI_COMMIT ?? "dev",
      tuningProvenance: options.tuningProvenance,
      sessionRef: options.sessionRef
    });
  }
  if (!options.tuning && workspaceId) {
    // Read with provenance, like the bench-run stamps do (GPFW2-FU-L3): the plain resolver hands
    // back DEFAULT_TUNING after a failed read, which stamped every trace with a tuning nobody read.
    // An INVALID_EVIDENCE read is stamped not-consumed instead. Deliberately one non-throwing read,
    // not resolveBenchRunTuning: that one refuses by throwing and retries with backoff, and this
    // collector runs inside ordinary commands, where capture must never break or slow the operation.
    const { provenance } = await resolveWorkspaceTuningWithProvenance(runtimeStore, workspaceId);
    return createBufferingBenchTraceCollector({
      codeVersion: process.env.SERAI_COMMIT ?? "dev",
      tuningProvenance: provenance.measurementStatus === "VALID"
        ? { kind: "consumed", tuningVersion: provenance.tuningVersion }
        : { kind: "not-consumed" },
      sessionRef: options.sessionRef
    });
  }
  return createBufferingBenchTraceCollector({
    codeVersion: process.env.SERAI_COMMIT ?? "dev",
    tuningVersion: options.tuning ? options.tuning.tuningVersion : DEFAULT_TUNING.tuningVersion,
    sessionRef: options.sessionRef
  });
}

// Capture must never break the operation: drain + append, swallow store errors.
export async function persistBenchTraces(collector: BenchTraceCollector | undefined): Promise<void> {
  if (!collector?.enabled) return;
  const records = collector.drain();
  if (!records.length) return;
  try {
    await runtimeStore.appendBenchTraces(records);
  } catch {
    // Observability exhaust is best-effort by design.
  }
}

export function latencySurfaceFromFlags(flags: Record<string, unknown>): AgentSurface | undefined {
  const raw = flags.surface;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    return assertSurface(raw);
  } catch {
    return undefined;
  }
}

export {
  DEFAULT_PRODUCTION_LATENCY_BUDGET_ROWS,
  applyProductionLatencyCaptureDecision,
  resolveAuthoritativeProductionLatencyCaptureDecision,
  resolveProductionLatencyCaptureDecision
} from "@serai/core";
export type { LatencyBudgetEnv } from "@serai/core";

export interface LatencyMetricPersistence {
  flush?: () => Promise<void>;
  beginTracking?: () => unknown;
  sealTracking?: (token: unknown) => boolean | void;
  consumeTracking?: (token: unknown) => LatencyWriteTrackingOutcome | undefined;
}

function discardUndurableMetricSnapshots(
  store: HubStore,
  appended: Readonly<ReturnType<typeof appendMetricSnapshots>>,
  indexes: readonly number[]
): void {
  const discardedIds = new Set(indexes.map((index) => appended[index]?.id).filter(Boolean));
  if (discardedIds.size === 0) return;
  const dataset = store.snapshot();
  dataset.metricSnapshots = dataset.metricSnapshots.filter((row) => !discardedIds.has(row.id));
}

/** Drain loss counters only after their scoped metric rows are durably confirmed. */
export async function flushDroppedLatencySignalMetrics(
  store: HubStore,
  scope: { workspaceId: string; projectId?: string; surface?: AgentSurface },
  recordedAt = new Date().toISOString(),
  persistence: LatencyMetricPersistence = {}
): Promise<number> {
  return persistDroppedLatencySignalMetrics({
    append: (rows) => appendMetricSnapshots(store, scope, rows),
    discard: (appended, indexes) => discardUndurableMetricSnapshots(store, appended, indexes),
    flush: persistence.flush,
    beginTracking: persistence.beginTracking,
    sealTracking: persistence.sealTracking,
    consumeTracking: persistence.consumeTracking
  }, recordedAt, scope);
}

export async function newLatencyTracer(input: {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  surface?: AgentSurface;
  sessionRef?: string;
  requestId?: string;
  unitName: string;
  metadata?: Record<string, unknown>;
  random?: () => number;
}): Promise<LatencyTracer | undefined> {
  try {
    if (!input.workspaceId) return undefined;
    const backendKind = runtimeStore.capabilities.backendKind;
    const sampleRate = resolveLatencyCaptureSampleRate({
      durableRuntime: backendKind === "supabase" || backendKind === "jsonl"
    });
    if (sampleRate <= 0) return undefined;
    return createLatencyTracer({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: input.surface,
      sessionRef: input.sessionRef,
      requestId: input.requestId,
      unitKind: "request",
      unitName: input.unitName,
      metadata: input.metadata,
      sampleRate,
      random: input.random,
      codeVersion: process.env.SERAI_COMMIT ?? "dev"
    });
  } catch {
    return undefined;
  }
}

export interface ProductionLatencyPersistence extends LatencyMetricPersistence {
  store?: HubStore;
  env?: LatencyBudgetEnv;
}

function recordCliLatencyPersistenceFailure(
  reason: string,
  scope: { workspaceId: string; projectId?: string; surface?: AgentSurface }
): void {
  try {
    recordDroppedLatencySignal(reason, 1, scope);
  } catch {
    // Failure accounting is itself best-effort and must not affect command output.
  }
}

export async function persistLatencySpans(
  tracer: LatencyTracer | undefined,
  persistence: ProductionLatencyPersistence = {}
): Promise<void> {
  let signalScope: { workspaceId: string; projectId?: string; surface?: AgentSurface } | undefined;
  try {
    if (!tracer?.enabled) return;
    let records = tracer.drain();
    if (!records.length) return;
    // Resolve at persistence time: normal CLI startup starts capture before hydration so it can
    // measure hydration itself, while the durable lifecycle row observation is available after it.
    const first = records[0]!;
    signalScope = {
      workspaceId: first.workspaceId,
      projectId: first.projectId,
      surface: first.surface ?? "cli"
    };
    const store = persistence.store ?? runtimeStore;
    const backendKind = store.capabilities.backendKind;
    const decision = await resolveAuthoritativeProductionLatencyCaptureDecision({
      store,
      workspaceId: first.workspaceId,
      projectId: first.projectId,
      surface: signalScope.surface,
      durableRuntime: backendKind === "supabase" || backendKind === "jsonl",
      env: persistence.env
    });
    if (decision) {
      records = applyProductionLatencyCaptureDecision(records, decision);
      const useRuntimePersistence = persistence.store === undefined;
      const runtimeTrackingStore = runtimeStore as HubStore & {
        beginTrackedWriteBatch?: () => unknown;
        sealTrackedWriteBatch?: (token: unknown) => boolean;
        consumeTrackedWriteBatch?: (token: unknown) => LatencyWriteTrackingOutcome | undefined;
      };
      const beginTracking = persistence.beginTracking ?? (
        useRuntimePersistence && runtimeTrackingStore.beginTrackedWriteBatch
          ? () => runtimeTrackingStore.beginTrackedWriteBatch!()
          : undefined
      );
      const sealTracking = persistence.sealTracking ?? (
        useRuntimePersistence && runtimeTrackingStore.sealTrackedWriteBatch
          ? (token: unknown) => runtimeTrackingStore.sealTrackedWriteBatch!(token)
          : undefined
      );
      const consumeTracking = persistence.consumeTracking ?? (
        useRuntimePersistence && runtimeTrackingStore.consumeTrackedWriteBatch
          ? (token: unknown) => runtimeTrackingStore.consumeTrackedWriteBatch!(token)
          : undefined
      );
      await flushDroppedLatencySignalMetrics(store, signalScope, new Date().toISOString(), {
        flush: persistence.flush ?? (useRuntimePersistence ? flushRuntimeStore : undefined),
        beginTracking,
        sealTracking,
        consumeTracking
      });
    }
    if (!records.length) return;
    try {
      await store.appendBenchLatencySpans(records);
    } catch {
      recordCliLatencyPersistenceFailure(LATENCY_SIGNAL_LOSS_REASONS.rawWriteFailure, signalScope);
      // Latency telemetry is best-effort and must never affect command behavior.
    }
  } catch {
    if (signalScope) {
      recordCliLatencyPersistenceFailure(LATENCY_SIGNAL_LOSS_REASONS.policyFailure, signalScope);
    }
    // Snapshot, policy, count, loss-metric, and persistence failures are telemetry exhaust.
  }
}

export async function finishAndPersistLatency(
  tracer: LatencyTracer | undefined,
  status: "ok" | "error" = "ok",
  metadata?: Record<string, unknown>,
  persistence: ProductionLatencyPersistence = {}
): Promise<void> {
  try {
    if (!tracer?.enabled) return;
    tracer.finish(status, metadata);
    await persistLatencySpans(tracer, persistence);
  } catch {
    // Finishing latency telemetry must preserve both successful results and original errors.
  }
}
