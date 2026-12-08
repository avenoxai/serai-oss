import { sha256 } from "../receipt.js";
import { compareIsoInstants } from "../iso-instant.js";
import type { HubDataset } from "../types/context.js";
import {
  drainDroppedLatencySignals,
  recordDroppedLatencySignal,
  resolveLatencyCaptureDecision,
  type LatencyBudgetDecision,
  type LatencySignalScope
} from "./collector.js";
import type { LatencySpanRecord } from "./types.js";

export * from "./types.js";
export * from "./timestamp.js";
export * from "./collector.js";
export * from "./report.js";

/** Total row pool shared by raw latency telemetry and the fenced governance reserve. */
export const DEFAULT_PRODUCTION_LATENCY_BUDGET_ROWS = 600_000;

export type LatencyBudgetEnv = Partial<Pick<NodeJS.ProcessEnv,
  | "SERAI_BENCH_TRACE"
  | "SERAI_LATENCY_TRACE"
  | "SERAI_LATENCY_SAMPLE_RATE"
  | "SERAI_LATENCY_BUDGET_ROWS"
>>;

function productionLatencyBudgetRows(env: LatencyBudgetEnv): number {
  const raw = env.SERAI_LATENCY_BUDGET_ROWS?.trim();
  if (!raw) return DEFAULT_PRODUCTION_LATENCY_BUDGET_ROWS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0
    ? Math.floor(parsed)
    : DEFAULT_PRODUCTION_LATENCY_BUDGET_ROWS;
}

function validLatencyRowCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function hydratedLatencyRows(
  dataset: Pick<HubDataset, "metricSnapshots" | "benchLatencySpans">,
  scope: { workspaceId: string; projectId?: string }
): number {
  const exactScope = (row: { workspaceId: string; projectId?: string }) =>
    row.workspaceId === scope.workspaceId && (row.projectId ?? "") === (scope.projectId ?? "");
  return (dataset.benchLatencySpans ?? []).filter(exactScope).length;
}

function observedLatencyRows(
  dataset: Pick<HubDataset, "metricSnapshots" | "benchLatencySpans">,
  scope: { workspaceId: string; projectId?: string }
): number | undefined {
  const exactScope = (row: { workspaceId: string; projectId?: string }) =>
    row.workspaceId === scope.workspaceId && (row.projectId ?? "") === (scope.projectId ?? "");
  const latest = (dataset.metricSnapshots ?? [])
    .filter((row) =>
      exactScope(row) &&
      row.metricKey === "lifecycle.entry.rows" &&
      row.dims.registryId === "table:bench_latency_spans")
    .sort((left, right) => compareIsoInstants(right.recordedAt, left.recordedAt))[0];
  const hydratedRows = hydratedLatencyRows(dataset, scope);
  if (latest && !validLatencyRowCount(latest.value)) return undefined;
  const observed = latest?.value ?? 0;
  return Math.max(hydratedRows, observed);
}

/** Resolve the complete production write posture from the freshest durable observation in memory. */
export function resolveProductionLatencyCaptureDecision(input: {
  dataset: Pick<HubDataset, "metricSnapshots" | "benchLatencySpans">;
  workspaceId: string;
  projectId?: string;
  surface?: string;
  durableRuntime: boolean;
  env?: LatencyBudgetEnv;
  /** Conservative durable usage, including locally reserved telemetry capacity. */
  authoritativeUsedRows?: number;
}): LatencyBudgetDecision | undefined {
  const env: LatencyBudgetEnv = input.env ?? (process.env as LatencyBudgetEnv);
  const budgetRows = productionLatencyBudgetRows(env);
  const observedRows = observedLatencyRows(input.dataset, input);
  let usedRows: number;
  if (input.authoritativeUsedRows !== undefined) {
    usedRows = validLatencyRowCount(input.authoritativeUsedRows)
      ? Math.max(
          input.authoritativeUsedRows,
          hydratedLatencyRows(input.dataset, input),
          observedRows ?? 0
        )
      : budgetRows;
  } else {
    usedRows = observedRows ?? budgetRows;
  }
  return resolveLatencyCaptureDecision({
    durableRuntime: input.durableRuntime,
    env: {
      SERAI_BENCH_TRACE: env.SERAI_BENCH_TRACE,
      SERAI_LATENCY_TRACE: env.SERAI_LATENCY_TRACE,
      SERAI_LATENCY_SAMPLE_RATE: env.SERAI_LATENCY_SAMPLE_RATE
    },
    budget: {
      usedRows,
      budgetRows,
      signalScope: {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        surface: input.surface
      }
    }
  });
}

/**
 * Per-store, exact-scope accounting. No authorization or lifecycle holds are cached here.
 *
 * Usage is the last successful durable count plus the rows this process has reserved since.
 * Each admitted raw-write decision reserves its span ceiling before it returns, so concurrent
 * callers cannot all admit on the same stale count. The reservation is then settled to the rows
 * `applyProductionLatencyCaptureDecision` actually hands the caller to write (sampling and
 * coarsening usually shrink a 200-span ceiling to a handful), and it expires at the first
 * successful count that starts a full cache window after it was made: by then its write has
 * landed (and the count includes it) or failed. A fresh count replaces the previous one, so rows
 * deleted by retention free budget again instead of pinning a high-water mark until restart.
 */
export const LATENCY_USAGE_CACHE_TTL_MS = 30_000;
export const LATENCY_USAGE_COUNT_TIMEOUT_MS = 2_500;

type LatencyUsageReservation = { rows: number; reservedAt: number };
type LatencyUsageEntry = {
  /** Last successful durable count for the exact scope. */
  countedRows: number;
  expiresAt: number;
  unavailable: boolean;
  pending?: Promise<void>;
  reservations: Set<LatencyUsageReservation>;
};
const latencyUsage = new WeakMap<object, Map<string, LatencyUsageEntry>>();
/** Open reservation per admitted decision, settled once by applyProductionLatencyCaptureDecision. */
const latencyDecisionReservations = new WeakMap<
  LatencyBudgetDecision,
  { entry: LatencyUsageEntry; reservation: LatencyUsageReservation }
>();

function latencyUsageRows(entry: LatencyUsageEntry): number {
  let rows = entry.countedRows;
  for (const reservation of entry.reservations) rows += reservation.rows;
  return Math.min(Number.MAX_SAFE_INTEGER, rows);
}

/** Shrink an admitted decision's reservation to the rows the caller will actually write. */
function settleLatencyReservation(decision: LatencyBudgetDecision, writtenRows: number): void {
  const held = latencyDecisionReservations.get(decision);
  if (!held) return;
  latencyDecisionReservations.delete(decision);
  // Never grow a reservation: the decision already bounded the write at its reserved ceiling.
  held.reservation.rows = Math.min(held.reservation.rows, Math.max(0, writtenRows));
  if (held.reservation.rows === 0) held.entry.reservations.delete(held.reservation);
}

export async function resolveAuthoritativeProductionLatencyCaptureDecision(input: {
  store: {
    snapshot(): Pick<HubDataset, "metricSnapshots" | "benchLatencySpans">;
    countBenchLatencySpans(query: { workspaceId: string; projectId?: string }): Promise<number>;
  };
  workspaceId: string;
  projectId?: string;
  surface?: string;
  durableRuntime: boolean;
  env?: LatencyBudgetEnv;
}): Promise<LatencyBudgetDecision | undefined> {
  const env: LatencyBudgetEnv = input.env ?? (process.env as LatencyBudgetEnv);
  let entry: LatencyUsageEntry | undefined;
  if (input.durableRuntime) {
    let scopes = latencyUsage.get(input.store);
    if (!scopes) {
      scopes = new Map();
      latencyUsage.set(input.store, scopes);
    }
    const key = JSON.stringify([input.workspaceId, input.projectId ?? null]);
    entry = scopes.get(key);
    if (!entry) {
      entry = { countedRows: 0, expiresAt: 0, unavailable: true, reservations: new Set() };
      scopes.set(key, entry);
    }
    if (!entry.pending && performance.now() >= entry.expiresAt) {
      const current = entry;
      const countStartedAt = performance.now();
      current.pending = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const countedRows: unknown = await Promise.race([
            Promise.resolve().then(() => input.store.countBenchLatencySpans({
              workspaceId: input.workspaceId,
              projectId: input.projectId
            })),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("Latency usage count timed out")), LATENCY_USAGE_COUNT_TIMEOUT_MS);
            })
          ]);
          if (!validLatencyRowCount(countedRows)) throw new Error("Latency usage count unavailable");
          current.countedRows = countedRows;
          // A reservation made a full window before this count began is reflected in it (or its
          // write failed). Younger ones may still be in flight, so they stay counted on top.
          for (const reservation of current.reservations) {
            if (reservation.reservedAt + LATENCY_USAGE_CACHE_TTL_MS <= countStartedAt) {
              current.reservations.delete(reservation);
            }
          }
          current.unavailable = false;
        } catch {
          // Fail closed: no fresh authority means no raw-write budget, whatever the older count said.
          current.unavailable = true;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          current.expiresAt = performance.now() + LATENCY_USAGE_CACHE_TTL_MS;
          current.pending = undefined;
        }
      })();
    }
    await entry.pending;
  }
  const dataset = input.store.snapshot();
  const decision = resolveProductionLatencyCaptureDecision({
    dataset,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    surface: input.surface,
    durableRuntime: input.durableRuntime,
    env,
    authoritativeUsedRows: entry
      ? entry.unavailable ? productionLatencyBudgetRows(env) : latencyUsageRows(entry)
      : undefined
  });
  if (entry && !entry.unavailable && decision?.writeRawSpans) {
    // Reserve before returning to concurrent callers; applyProductionLatencyCaptureDecision
    // settles the reservation to the rows actually handed back for writing.
    const usedRows = Math.max(latencyUsageRows(entry), observedLatencyRows(dataset, input) ?? 0);
    decision.maxSpans = Math.min(decision.maxSpans, Math.max(0, decision.telemetryBudgetRows - usedRows));
    if (decision.maxSpans > 0) {
      const reservation = { rows: decision.maxSpans, reservedAt: performance.now() };
      entry.reservations.add(reservation);
      latencyDecisionReservations.set(decision, { entry, reservation });
    }
  }
  return decision;
}

function deterministicTraceFraction(traceId: string): number {
  return Number.parseInt(sha256(traceId).slice(0, 13), 16) / 0x10_0000_0000_0000;
}

/**
 * Apply every durable-write field of a resolved decision to one already-buffered trace. The
 * returned records are exactly what the caller may write, so this is also where an authoritative
 * decision's budget reservation settles to that count.
 */
export function applyProductionLatencyCaptureDecision(
  input: readonly LatencySpanRecord[],
  decision: LatencyBudgetDecision
): LatencySpanRecord[] {
  const records = selectProductionLatencyRecords(input, decision);
  settleLatencyReservation(decision, records.length);
  return records;
}

function selectProductionLatencyRecords(
  input: readonly LatencySpanRecord[],
  decision: LatencyBudgetDecision
): LatencySpanRecord[] {
  if (!decision.writeRawSpans || decision.retention === "none" || input.length === 0) return [];
  let records = [...input];
  const capturedSampleRate = records[0]?.sampleRate ?? 1;
  if (decision.sampleRate <= 0) return [];
  if (decision.sampleRate < capturedSampleRate) {
    const conditionalRate = decision.sampleRate / capturedSampleRate;
    if (deterministicTraceFraction(records[0]!.traceId) >= conditionalRate) return [];
    records = records.map((record) => ({ ...record, sampleRate: decision.sampleRate }));
  }
  if (decision.retention === "roots-only") {
    records = records.filter((record) => !record.parentSpanId);
  }
  return records.slice(0, decision.maxSpans);
}

export type LatencyWriteTrackingOutcome = {
  outcomes: Array<{
    sequence: number;
    outcome: "pending" | "succeeded" | "failed" | "skipped";
  }>;
};

export interface DroppedLatencySignalMetricRow {
  metricKey: string;
  dims: { reason: string };
  value: number;
  window: "point";
  source: "projection";
  recordedAt: string;
}

export interface DroppedLatencySignalPersistence<Appended> {
  append(rows: readonly DroppedLatencySignalMetricRow[]): Appended[];
  discard(appended: readonly Appended[], indexes: readonly number[]): void;
  flush?: () => Promise<void>;
  beginTracking?: () => unknown;
  sealTracking?: (token: unknown) => boolean | void;
  consumeTracking?: (token: unknown) => LatencyWriteTrackingOutcome | undefined;
}

function validatedLatencyWriteOutcomes(
  tracked: unknown,
  expectedCount: number
): LatencyWriteTrackingOutcome["outcomes"] | undefined {
  try {
    if (!tracked || typeof tracked !== "object") return undefined;
    const outcomes = (tracked as { outcomes?: unknown }).outcomes;
    if (!Array.isArray(outcomes) || outcomes.length !== expectedCount) return undefined;
    let previousSequence = 0;
    for (const entry of outcomes) {
      if (!entry || typeof entry !== "object") return undefined;
      const { sequence, outcome } = entry as { sequence?: unknown; outcome?: unknown };
      if (!Number.isSafeInteger(sequence) || (sequence as number) <= previousSequence) return undefined;
      if (typeof outcome !== "string" || !["pending", "succeeded", "failed", "skipped"].includes(outcome)) {
        return undefined;
      }
      previousSequence = sequence as number;
    }
    return outcomes as LatencyWriteTrackingOutcome["outcomes"];
  } catch {
    return undefined;
  }
}

function restoreDroppedLatencySignals(
  entries: ReadonlyArray<readonly [string, number]>,
  signalScope?: LatencySignalScope
): void {
  for (const [reason, count] of entries) recordDroppedLatencySignal(reason, count, signalScope);
}

/** Drain loss counters only after their metric rows are durably confirmed by the host adapter. */
export async function persistDroppedLatencySignalMetrics<Appended>(
  persistence: DroppedLatencySignalPersistence<Appended>,
  recordedAt = new Date().toISOString(),
  signalScope?: LatencySignalScope
): Promise<number> {
  const drained = drainDroppedLatencySignals(signalScope);
  const drainedEntries = Object.entries(drained.byReason);
  const rows = drainedEntries.map(([reason, value]) => ({
    metricKey: drained.metricKey,
    dims: { reason },
    value,
    window: "point" as const,
    source: "projection" as const,
    recordedAt
  }));
  if (rows.length === 0) return 0;
  let beginTracking: (() => unknown) | undefined;
  let sealTrackingCallback: ((token: unknown) => boolean | void) | undefined;
  let consumeTrackingCallback: ((token: unknown) => LatencyWriteTrackingOutcome | undefined) | undefined;
  try {
    beginTracking = persistence.beginTracking;
    sealTrackingCallback = persistence.sealTracking;
    consumeTrackingCallback = persistence.consumeTracking;
  } catch {
    restoreDroppedLatencySignals(drainedEntries, signalScope);
    return 0;
  }
  const trackingRequested = beginTracking !== undefined;
  let trackingToken: unknown;
  let trackingConsumed = false;
  let trackedOutcome: unknown;
  const consumeTracking = () => {
    if (!trackingRequested || trackingToken === undefined) return undefined;
    if (!trackingConsumed) {
      trackingConsumed = true;
      try {
        trackedOutcome = consumeTrackingCallback?.(trackingToken);
      } catch {
        trackedOutcome = undefined;
      }
    }
    return trackedOutcome;
  };
  let appended: Appended[] = [];
  const recover = (outcomes: LatencyWriteTrackingOutcome["outcomes"] | undefined): number => {
    const retryIndexes = drainedEntries
      .map((_, index) => index)
      .filter((index) => !outcomes || outcomes[index]?.outcome !== "succeeded");
    restoreDroppedLatencySignals(
      retryIndexes.map((index) => drainedEntries[index]!),
      signalScope
    );
    try {
      persistence.discard(appended, retryIndexes);
    } catch {
      // The retry counter is authoritative even if optimistic cache cleanup also fails.
    }
    return drainedEntries.length - retryIndexes.length;
  };
  try {
    if (trackingRequested) {
      trackingToken = beginTracking?.();
      if (trackingToken === undefined) {
        throw new Error("Dropped latency signal metric tracking did not return a token.");
      }
    }
    const appendedValue = persistence.append(rows);
    // Capture optimistic handles before sealing. A host seal can throw after append has already
    // mutated its projection; recovery still has to discard every returned handle exactly once.
    if (Array.isArray(appendedValue)) appended = appendedValue;
    if (trackingRequested && sealTrackingCallback?.(trackingToken) === false) {
      throw new Error("Dropped latency signal metric tracking could not seal its owned writes.");
    }
    if (!Array.isArray(appendedValue) || appendedValue.length !== rows.length) {
      throw new Error("Dropped latency signal metric append returned an invalid row count.");
    }
    await persistence.flush?.();
    if (trackingRequested) {
      const outcomes = validatedLatencyWriteOutcomes(consumeTracking(), rows.length);
      if (!outcomes || outcomes.some((entry) => entry.outcome !== "succeeded")) {
        return recover(outcomes);
      }
    }
    return rows.length;
  } catch {
    return recover(validatedLatencyWriteOutcomes(consumeTracking(), rows.length));
  }
}
