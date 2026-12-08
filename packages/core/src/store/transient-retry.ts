import type { SupabaseClient } from "@supabase/supabase-js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { PointOpResult } from "../point-operations.js";

// Every retry surface delegates to this taxonomy. It intentionally requires a concrete
// transient signal: generic wrappers such as "insert failed" or "resolve failed" are not
// enough because their cause may be an auth, schema, or contract failure.
export const TRANSIENT_STORE_ERROR_PATTERN =
  /store_hydration_failed|store temporarily unavailable|backend temporarily unavailable|timeout|timed out|\babort(?:ed|error)?\b|fetch failed|network (?:error|failure)|socket hang up|\beconnreset\b|\beconnrefused\b|\betimedout\b|\benetunreach\b|\benotfound\b|temporarily unavailable|service unavailable|\bunavailable\b|too many connections|connection terminated|rate limit(?:ed)?|\b(?:408|425|429|50[0-4])\b/i;

const TRANSIENT_CONCURRENCY_ERROR_PATTERN =
  /lock timeout|deadlock|could not serialize|serialization failure|run_events_sequence_unique|tool_call_receipts_(?:idempotency_idx|ledger_sequence_uidx)/i;

const PERMANENT_STORE_FAILURE_PATTERN =
  /permission denied|\bunauthorized\b|\bforbidden\b|invalid jwt|authentication failed|column .+ does not exist|relation .+ does not exist|syntax error|contract (?:failed|violation)|\bnot found\b/i;

const TRANSIENT_ERROR_CODES = new Set([
  "store_hydration_failed",
  "store_temporarily_unavailable",
  "backend_unavailable",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENETUNREACH",
  "ENOTFOUND",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
  "55P03",
  "40P01",
  "40001",
  "23505",
  "53300",
  "53400",
  "57P01",
  "57P02",
  "57P03"
]);

function errorRecord(error: unknown): Record<string, unknown> | undefined {
  return error && typeof error === "object" ? error as Record<string, unknown> : undefined;
}

function numericStatus(record: Record<string, unknown>): number | undefined {
  const value = record.status ?? record.statusCode;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d{3}$/.test(value)) return Number(value);
  return undefined;
}

const STORE_BUDGET_BREACH_EXHAUST_AFTER = 2;
const STORE_BUDGET_BREACH_FINGERPRINT_LIMIT = 256;

/**
 * A DETERMINISTIC breach reproduces on the very next attempt inside one retry loop — the query
 * is structurally too slow for the budget, so re-running it burns the budget again seconds
 * later. Congestion does not: it clears, and the next breach for the same fingerprint arrives
 * minutes or hours later. Without this window a single map entry would mark a table terminal
 * for the whole process lifetime, so two unrelated congestion timeouts a day apart would read
 * as one deterministic breach. Repeats are only counted while the prior sighting is fresh.
 */
export const STORE_BUDGET_BREACH_DECAY_MS = 60_000;

interface StoreBudgetBreachSighting {
  count: number;
  lastSeenAt: number;
}

const storeBudgetBreachCounts = new Map<string, StoreBudgetBreachSighting>();

interface StoreBudgetBreach {
  operation: string;
  facet: string;
  table: string;
  deadlineMs: number;
  attempt: object;
}

export type StoreDeadlineWinner =
  | "query-timeout"
  | "optional-hydration-budget"
  | "caller-cancellation"
  | "refresh-cascade";
export type StoreDeadlinePhase = "query" | "queue-wait";

export interface StoreDeadlineProvenance {
  winner: StoreDeadlineWinner;
  phase: StoreDeadlinePhase;
  elapsedMs: number;
  configuredDeadlineMs?: number;
}

interface StoreDeadlineAbortReason {
  code: "store_deadline_abort";
  winner: Exclude<StoreDeadlineWinner, "query-timeout">;
  configuredDeadlineMs?: number;
}

export interface StoreDeadlineAbortOrigin {
  signal: AbortSignal;
  winner: Exclude<StoreDeadlineWinner, "query-timeout">;
  startedAtMs: number;
  configuredDeadlineMs?: number;
}

const ownedStoreDeadlineSignals = new WeakMap<AbortSignal, {
  winner: Exclude<StoreDeadlineWinner, "query-timeout" | "caller-cancellation">;
  startedAtMs: number;
  configuredDeadlineMs?: number;
}>();

interface StoreDeadlineEvent {
  sequence: number;
  provenance: StoreDeadlineProvenance;
}

interface AuthenticatedStoreDeadlineProof {
  attempt: object;
  provenance: StoreDeadlineProvenance;
}

interface AuthenticatedStoreDeadlineErrorProof extends AuthenticatedStoreDeadlineProof {
  table: string;
}

let storeDeadlineEventSequence = 0;
const ownedStoreDeadlineSignalEvents = new WeakMap<AbortSignal, StoreDeadlineEvent>();
const ownedQueryTimeoutReasons = new WeakMap<object, StoreDeadlineEvent>();
// A timeout reason is publicly observable through Error.cause. Its identity alone
// cannot authorize a later read: bind timer registration to this select's context.
const activeStoreDeadlineAttempt = new AsyncLocalStorage<object>();
const authenticatedStoreDeadlineProjections = new WeakMap<object, AuthenticatedStoreDeadlineProof>();
const authenticatedStoreDeadlineErrors = new WeakMap<object, AuthenticatedStoreDeadlineErrorProof>();
const storeDeadlineErrorBoundaries = new WeakSet<object>();
let observedStoreDeadlineAttempts = new WeakMap<object, { fingerprint: string; count: number }>();

function createStoreDeadlineEvent(
  winner: StoreDeadlineWinner,
  phase: StoreDeadlinePhase,
  startedAtMs: number,
  configuredDeadlineMs?: number,
  now: () => number = Date.now,
  attempt?: object
): StoreDeadlineEvent {
  const deadline = boundedDeadlineMs(configuredDeadlineMs);
  const observedElapsedMs = boundedElapsedMs(now() - startedAtMs);
  // AbortSignal.timeout firing is the owned timer's proof that its configured interval elapsed.
  // Date.now() has coarser resolution than the timer and can round the same event down by 1ms.
  const elapsedMs = winner === "query-timeout" && deadline !== undefined
    ? Math.max(observedElapsedMs, deadline)
    : observedElapsedMs;
  const provenance = Object.freeze({
    winner,
    phase,
    elapsedMs,
    ...(deadline !== undefined ? { configuredDeadlineMs: deadline } : {})
  });
  if (attempt) authenticatedStoreDeadlineProjections.set(provenance, { attempt, provenance });
  return {
    sequence: ++storeDeadlineEventSequence,
    provenance
  };
}

function projectStoreDeadlineEvent(event: StoreDeadlineEvent, phase: StoreDeadlinePhase): StoreDeadlineEvent {
  if (event.provenance.phase === phase) return event;
  const provenance = Object.freeze({ ...event.provenance, phase });
  const proof = authenticatedStoreDeadlineProjections.get(event.provenance);
  if (proof) authenticatedStoreDeadlineProjections.set(provenance, { attempt: proof.attempt, provenance });
  return { sequence: event.sequence, provenance };
}

function boundedElapsedMs(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function boundedDeadlineMs(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

export function storeDeadlineAbortReason(
  winner: StoreDeadlineAbortReason["winner"],
  configuredDeadlineMs?: number
): StoreDeadlineAbortReason {
  const deadline = boundedDeadlineMs(configuredDeadlineMs);
  return Object.freeze({
    code: "store_deadline_abort" as const,
    winner,
    ...(deadline !== undefined ? { configuredDeadlineMs: deadline } : {})
  });
}

export function registerOwnedStoreDeadlineSignal(
  signal: AbortSignal,
  winner: Exclude<StoreDeadlineWinner, "query-timeout" | "caller-cancellation">,
  startedAtMs: number,
  configuredDeadlineMs?: number
): StoreDeadlineAbortOrigin {
  const deadline = boundedDeadlineMs(configuredDeadlineMs);
  const attempt = Object.freeze({});
  ownedStoreDeadlineSignals.set(signal, {
    winner,
    startedAtMs,
    ...(deadline !== undefined ? { configuredDeadlineMs: deadline } : {})
  });
  const recordAbort = () => {
    if (!ownedStoreDeadlineSignalEvents.has(signal)) {
      ownedStoreDeadlineSignalEvents.set(
        signal,
        createStoreDeadlineEvent(winner, "query", startedAtMs, deadline, Date.now, attempt)
      );
    }
  };
  if (signal.aborted) recordAbort();
  else signal.addEventListener("abort", recordAbort, { once: true });
  return Object.freeze({
    signal,
    winner,
    startedAtMs,
    ...(deadline !== undefined ? { configuredDeadlineMs: deadline } : {})
  });
}

export function registerOwnedQueryTimeoutSignal(
  signal: AbortSignal,
  startedAtMs: number,
  configuredDeadlineMs: number
): void {
  const attempt = activeStoreDeadlineAttempt.getStore();
  const recordAbort = () => {
    const reason = signal.reason;
    if (!reason || typeof reason !== "object" || ownedQueryTimeoutReasons.has(reason)) return;
    ownedQueryTimeoutReasons.set(
      reason,
      createStoreDeadlineEvent(
        "query-timeout",
        "query",
        startedAtMs,
        configuredDeadlineMs,
        Date.now,
        attempt
      )
    );
  };
  if (signal.aborted) recordAbort();
  else signal.addEventListener("abort", recordAbort, { once: true });
}

export function callerStoreDeadlineOrigin(signal: AbortSignal, startedAtMs: number): StoreDeadlineAbortOrigin {
  return Object.freeze({ signal, winner: "caller-cancellation" as const, startedAtMs });
}

export function storeDeadlineAbortWinner(signal: AbortSignal): {
  winner: StoreDeadlineAbortReason["winner"];
  configuredDeadlineMs?: number;
} {
  const owned = ownedStoreDeadlineSignals.get(signal);
  if (owned) {
    return {
      winner: owned.winner,
      ...(owned.configuredDeadlineMs !== undefined
        ? { configuredDeadlineMs: owned.configuredDeadlineMs }
        : {})
    };
  }
  return { winner: "caller-cancellation" };
}

function safeRead<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function ownedQueryTimeoutEvent(error: unknown, depth = 0): StoreDeadlineEvent | undefined {
  if (depth > 6 || !error || typeof error !== "object") return undefined;
  const direct = ownedQueryTimeoutReasons.get(error);
  if (direct) return direct;
  const cause = safeRead(() => (error as { cause?: unknown }).cause);
  return cause === undefined ? undefined : ownedQueryTimeoutEvent(cause, depth + 1);
}

export interface StoreDeadlineRace {
  run<T>(callback: () => T): T;
  provenance(): StoreDeadlineProvenance | undefined;
  failureFallback(error?: unknown): StoreDeadlineProvenance;
  cleanup(): void;
}

export function createStoreDeadlineRace(input: {
  phase: StoreDeadlinePhase;
  abortOrigins: readonly StoreDeadlineAbortOrigin[];
  queryTimeoutMs?: number;
  queryStartedAtMs?: number;
  now?: () => number;
}): StoreDeadlineRace {
  const now = input.now ?? Date.now;
  const attempt = Object.freeze({});
  let first: StoreDeadlineEvent | undefined;
  const listeners: Array<{ signal: AbortSignal; listener: () => void }> = [];
  const choose = (event: StoreDeadlineEvent) => {
    if (!first || event.sequence < first.sequence) first = event;
  };
  const latch = (
    winner: StoreDeadlineWinner,
    startedAtMs: number,
    configuredDeadlineMs?: number
  ) => {
    choose(createStoreDeadlineEvent(winner, input.phase, startedAtMs, configuredDeadlineMs, now));
  };
  for (const origin of input.abortOrigins) {
    const owned = ownedStoreDeadlineSignals.get(origin.signal);
    const internalClaim = origin.winner !== "caller-cancellation";
    const winner = internalClaim && owned ? owned.winner : "caller-cancellation";
    const startedAtMs = internalClaim && owned ? owned.startedAtMs : origin.startedAtMs;
    const configuredDeadlineMs = internalClaim && owned ? owned.configuredDeadlineMs : undefined;
    const listener = () => {
      const ownedEvent = internalClaim ? ownedStoreDeadlineSignalEvents.get(origin.signal) : undefined;
      if (ownedEvent) {
        choose(projectStoreDeadlineEvent(ownedEvent, input.phase));
      } else {
        latch(winner, startedAtMs, configuredDeadlineMs);
      }
    };
    if (origin.signal.aborted) listener();
    else {
      origin.signal.addEventListener("abort", listener, { once: true });
      listeners.push({ signal: origin.signal, listener });
    }
  }
  const queryTimeoutMs = boundedDeadlineMs(input.queryTimeoutMs);
  const queryStartedAtMs = input.queryStartedAtMs ?? now();
  const cleanup = () => {
    for (const { signal, listener } of listeners) signal.removeEventListener("abort", listener);
  };
  return {
    run: (callback) => activeStoreDeadlineAttempt.run(attempt, callback),
    provenance: () => first?.provenance,
    failureFallback: (error) => {
      const queryEvent = ownedQueryTimeoutEvent(error);
      if (queryEvent && authenticatedStoreDeadlineProjections.get(queryEvent.provenance)?.attempt === attempt) {
        choose(queryEvent);
      }
      if (!first) latch("query-timeout", queryStartedAtMs, queryTimeoutMs);
      return first!.provenance;
    },
    cleanup
  };
}

export class StoreDeadlineExceededError extends Error {
  readonly code = "store_deadline_exceeded";
  readonly deadlineProvenance: StoreDeadlineProvenance;
  override readonly cause?: unknown;

  constructor(input: {
    table: string;
    winner: StoreDeadlineWinner;
    phase: StoreDeadlinePhase;
    elapsedMs: number;
    configuredDeadlineMs?: number;
    provenanceSource?: StoreDeadlineProvenance;
    cause?: unknown;
  }) {
    const elapsedMs = boundedElapsedMs(input.elapsedMs);
    const configuredDeadlineMs = boundedDeadlineMs(input.configuredDeadlineMs);
    const budget = configuredDeadlineMs === undefined
      ? ""
      : input.winner === "query-timeout"
        ? ` with configured Supabase timeout budget ${configuredDeadlineMs}ms`
        : ` with configured optional hydration budget ${configuredDeadlineMs}ms`;
    super(`${input.table} select failed: ${input.winner} won during ${input.phase} after ${elapsedMs}ms${budget}`);
    this.name = "StoreDeadlineExceededError";
    storeDeadlineErrorBoundaries.add(this);
    this.deadlineProvenance = Object.freeze({
      winner: input.winner,
      phase: input.phase,
      elapsedMs,
      ...(configuredDeadlineMs !== undefined ? { configuredDeadlineMs } : {})
    });
    const proof = input.provenanceSource
      ? authenticatedStoreDeadlineProjections.get(input.provenanceSource)
      : undefined;
    if (proof
      && proof.provenance.winner === this.deadlineProvenance.winner
      && proof.provenance.phase === this.deadlineProvenance.phase
      && proof.provenance.elapsedMs === this.deadlineProvenance.elapsedMs
      && proof.provenance.configuredDeadlineMs === this.deadlineProvenance.configuredDeadlineMs) {
      authenticatedStoreDeadlineErrors.set(this, {
        attempt: proof.attempt,
        provenance: this.deadlineProvenance,
        table: input.table
      });
    }
    if (input.cause !== undefined) this.cause = input.cause;
  }
}

function authenticatedStoreDeadlineProof(
  error: unknown,
  depth = 0
): AuthenticatedStoreDeadlineErrorProof | undefined {
  if (depth > 8 || !error || typeof error !== "object") return undefined;
  const direct = authenticatedStoreDeadlineErrors.get(error);
  if (direct) return direct;
  // A new read owns its deadline decision. Its caller-cancellation result must
  // not inherit private proof from a previous read replayed through cause.
  if (storeDeadlineErrorBoundaries.has(error)) return undefined;
  const cause = safeRead(() => (error as { cause?: unknown }).cause);
  return cause === undefined ? undefined : authenticatedStoreDeadlineProof(cause, depth + 1);
}

export function storeDeadlineProvenance(error: unknown, depth = 0): StoreDeadlineProvenance | undefined {
  if (depth > 6 || !error || typeof error !== "object") return undefined;
  const record = error as Record<string, unknown>;
  const candidate = safeRead(() => record.deadlineProvenance);
  if (candidate && typeof candidate === "object") {
    const value = candidate as Record<string, unknown>;
    const winner = safeRead(() => value.winner);
    const phase = safeRead(() => value.phase);
    const elapsedMs = safeRead(() => value.elapsedMs);
    const configuredDeadlineMs = safeRead(() => value.configuredDeadlineMs);
    if ((winner === "query-timeout" || winner === "optional-hydration-budget"
      || winner === "caller-cancellation" || winner === "refresh-cascade")
      && (phase === "query" || phase === "queue-wait")
      && typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs >= 0
      && (configuredDeadlineMs === undefined
        || (typeof configuredDeadlineMs === "number" && Number.isFinite(configuredDeadlineMs) && configuredDeadlineMs > 0))) {
      return {
        winner,
        phase,
        elapsedMs: Math.floor(elapsedMs),
        ...(configuredDeadlineMs !== undefined ? { configuredDeadlineMs: Math.floor(configuredDeadlineMs) } : {})
      };
    }
  }
  const cause = safeRead(() => record.cause);
  return cause === undefined ? undefined : storeDeadlineProvenance(cause, depth + 1);
}

function storeBudgetBreachFingerprint(breach: StoreBudgetBreach): string {
  return JSON.stringify([breach.operation, breach.facet, breach.table, breach.deadlineMs]);
}

/**
 * Admits only a privately authenticated owned query attempt to the deterministic latch. Public
 * deadline projections and legacy timeout prose stay useful diagnostics, but neither can prove
 * which timer fired. The proof also binds the table and survives only through the real cause
 * chain; cloning or reconstructing the diagnostic shape intentionally drops latch eligibility.
 */
function parseStoreBudgetBreach(detail: string | undefined, cause: unknown, operation: string | undefined): StoreBudgetBreach | undefined {
  const proof = authenticatedStoreDeadlineProof(cause);
  if (!proof) return undefined;
  const typed = proof.provenance;
  if (typed.winner !== "query-timeout"
    || typed.phase !== "query"
    || typed.configuredDeadlineMs === undefined
    || typed.elapsedMs < typed.configuredDeadlineMs) {
    return undefined;
  }
  const hydration = (detail ?? "").match(/store hydrate failed for facet ([a-z0-9_-]+)(?: table ([a-z0-9_.-]+))?/i);
  const facet = hydration?.[1];
  const table = hydration?.[2];
  if (!facet || !table || table !== proof.table) return undefined;
  return {
    operation: operation?.trim() || "store-hydration",
    facet,
    table,
    deadlineMs: typed.configuredDeadlineMs,
    attempt: proof.attempt
  };
}

function recordStoreBudgetBreach(breach: StoreBudgetBreach, now: number = Date.now()): number {
  const fingerprint = storeBudgetBreachFingerprint(breach);
  const observed = observedStoreDeadlineAttempts.get(breach.attempt);
  if (observed) return observed.fingerprint === fingerprint ? observed.count : 0;
  const previous = storeBudgetBreachCounts.get(fingerprint);
  // A stale sighting decays instead of accumulating: this breach starts a fresh streak.
  const streak = previous !== undefined && now - previous.lastSeenAt <= STORE_BUDGET_BREACH_DECAY_MS
    ? previous.count
    : 0;
  const count = streak + 1;
  if (previous === undefined && storeBudgetBreachCounts.size >= STORE_BUDGET_BREACH_FINGERPRINT_LIMIT) {
    const oldest = storeBudgetBreachCounts.keys().next().value as string | undefined;
    if (oldest !== undefined) storeBudgetBreachCounts.delete(oldest);
  }
  // Refresh insertion order when a fingerprint repeats so the bounded map evicts cold entries.
  storeBudgetBreachCounts.delete(fingerprint);
  storeBudgetBreachCounts.set(fingerprint, { count, lastSeenAt: now });
  observedStoreDeadlineAttempts.set(breach.attempt, { fingerprint, count });
  return count;
}

/**
 * A completed read on `table` is positive proof that nothing about it is deterministically
 * unservable, so every breach streak recorded against that table is dropped. This is the
 * success half of the decay: `withSelectTimeoutContext` calls it on every successful bounded
 * select, and the time window above only has to cover tables that never succeed again.
 * The empty-map fast path keeps this free on the hot read path.
 */
export function noteStoreTableReadSucceeded(table: string): void {
  if (storeBudgetBreachCounts.size === 0) return;
  const normalized = table.trim().toLowerCase();
  if (!normalized) return;
  for (const fingerprint of [...storeBudgetBreachCounts.keys()]) {
    const parsed = JSON.parse(fingerprint) as [string, string, string, number];
    if (parsed[2]?.toLowerCase() === normalized) storeBudgetBreachCounts.delete(fingerprint);
  }
}

/** Test isolation for the intentionally process-local deterministic-breach tracker. */
export function resetStoreBudgetBreachFingerprintsForTests(): void {
  storeBudgetBreachCounts.clear();
  observedStoreDeadlineAttempts = new WeakMap();
}

export function transientErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return error == null ? "" : String(error);
}

function withoutDiagnosticPaths(message: string): string {
  return message
    // Node and database errors quote paths that contain spaces. Consume through the matching
    // quote before applying the bare-path fallback, otherwise a segment such as "timeout 503"
    // survives and is mistaken for infrastructure prose.
    .replace(/(^|[\s(=:])(["'])(?:\/|~\/|[A-Za-z]:\\).*?\2/g, "$1$2<path>$2")
    .replace(/(^|[\s'"=:])\((?:\/|~\/|[A-Za-z]:\\)[^)]*\)/g, "$1(<path>)")
    .replace(/(^|[\s'"(=:])(?:\/|~\/|[A-Za-z]:\\)[^\s'")]+/g, "$1<path>");
}

/**
 * The authoritative retry verdict for infrastructure-facing errors.
 *
 * Typed producers may explicitly set `transient`; otherwise the verdict comes from stable
 * error names/codes, HTTP status, the cause chain, or concrete transient prose. Caller-stamped
 * `retryable` is deliberately ignored so a stale envelope cannot override the root cause.
 */
export function isTransientInfrastructureError(error: unknown, seen = new Set<object>()): boolean {
  const record = errorRecord(error);
  if (record) {
    if (seen.has(record)) return false;
    seen.add(record);

    if (record.retryDisposition === "exhausted") return false;
    if (typeof record.transient === "boolean") return record.transient;

    const status = numericStatus(record);
    if (status !== undefined) {
      if (status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599)) return true;
      if (status >= 400 && status < 500) return false;
    }

    const name = typeof record.name === "string" ? record.name : "";
    if (name === "TimeoutError" || name === "AbortError") return true;

    const code = typeof record.code === "string" ? record.code : "";
    if (
      code === "store_hydration_failed" &&
      PERMANENT_STORE_FAILURE_PATTERN.test(transientErrorMessage(error))
    ) {
      return false;
    }
    if (TRANSIENT_ERROR_CODES.has(code.toUpperCase()) || TRANSIENT_ERROR_CODES.has(code)) return true;

    if (record.cause !== undefined && isTransientInfrastructureError(record.cause, seen)) return true;
  }

  // Paths are diagnostic context, not infrastructure signals; preserve the original for display.
  const message = withoutDiagnosticPaths(transientErrorMessage(error));
  if (!message) return false;
  if (record && TRANSIENT_CONCURRENCY_ERROR_PATTERN.test(message)) return true;
  return TRANSIENT_STORE_ERROR_PATTERN.test(message);
}

/** Backward-compatible domain name; all store callers use the authoritative taxonomy. */
export function isTransientStoreError(error: unknown): boolean {
  return isTransientInfrastructureError(error);
}

export const STORE_TEMPORARILY_UNAVAILABLE_CODE = "store_temporarily_unavailable";

/**
 * The honest error a read path throws when retries EXHAUST on the transient class. It exists
 * so a degraded/timed-out hydration is NEVER surfaced as "task not found": the message names
 * the hydration timeout explicitly and the error is marked retryable so the agent retries
 * instead of chasing a phantom scope miss (5eac01df: `task brief`/`task messages` reported a
 * false "not found in scope" while the same task's keyed `task-status` succeeded).
 */
export class StoreTemporarilyUnavailableError extends Error {
  readonly code = STORE_TEMPORARILY_UNAVAILABLE_CODE;
  readonly retryable: boolean;
  readonly transient: boolean;
  readonly retryDisposition: "retryable" | "exhausted";
  override readonly cause?: unknown;

  constructor(detail?: string, options: { cause?: unknown; operation?: string } = {}) {
    super(`store temporarily unavailable (hydration timeout)${detail ? `: ${detail}` : ""}`);
    this.name = "StoreTemporarilyUnavailableError";
    if (options.cause !== undefined) this.cause = options.cause;
    const breach = parseStoreBudgetBreach(detail, options.cause, options.operation);
    const exhausted = breach !== undefined && recordStoreBudgetBreach(breach) >= STORE_BUDGET_BREACH_EXHAUST_AFTER;
    this.retryDisposition = exhausted ? "exhausted" : "retryable";
    this.retryable = !exhausted;
    this.transient = !exhausted;
  }
}

export function isStoreTemporarilyUnavailableError(error: unknown): error is StoreTemporarilyUnavailableError {
  return (
    error instanceof StoreTemporarilyUnavailableError ||
    Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === STORE_TEMPORARILY_UNAVAILABLE_CODE)
  );
}

export const DEFAULT_TRANSIENT_RETRY_ATTEMPTS = 3;
export const DEFAULT_TRANSIENT_RETRY_BASE_MS = 200;

export interface TransientRetryOptions {
  /** Total attempts including the first (default 3). Values < 1 clamp to 1 (no retry). */
  attempts?: number;
  /** Base backoff; the delay grows exponentially per attempt plus one full-jitter increment. */
  baseMs?: number;
  random?: () => number;
  /** Injected for instant tests; production uses setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  isTransient?: (error: unknown) => boolean;
  /** Awaited before each backoff — the seam a caller uses to re-hydrate between attempts. */
  beforeRetry?: (info: { attempt: number; attempts: number; error: unknown }) => void | Promise<void>;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value >= 1 ? 0.999_999_999_999_999_9 : value;
}

function normalizeBaseMs(baseMs: number | undefined): number {
  if (baseMs === undefined) return DEFAULT_TRANSIENT_RETRY_BASE_MS;
  return Number.isFinite(baseMs) && baseMs >= 0 ? baseMs : DEFAULT_TRANSIENT_RETRY_BASE_MS;
}

// Exponential base delay with one full-jitter increment (spreads synchronized callers so a
// fleet burst does not re-collide on every retry — same jitter shape as the delegation retry).
export function transientRetryDelayMs(baseMs: number, attempt: number, random: () => number = Math.random): number {
  const safeBaseMs = normalizeBaseMs(baseMs);
  const safeAttempt = Number.isFinite(attempt) && attempt >= 1 ? Math.floor(attempt) : 1;
  const exponential = safeBaseMs === 0 ? 0 : safeBaseMs * 2 ** (safeAttempt - 1);
  const jitter = Math.floor(clamp01(random()) * safeBaseMs);
  // Node timers coerce overflowing delays to 1ms, reversing the intended backoff.
  return Math.min(2 ** 31 - 1, exponential + jitter);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeAttempts(attempts: number | undefined): number {
  if (attempts === undefined) return DEFAULT_TRANSIENT_RETRY_ATTEMPTS;
  return attempts >= 1 ? Math.floor(attempts) : 1;
}

/**
 * Retry a throwing async read through the transient class only. A non-transient error (a real
 * not-found, a permission or contract failure) propagates on the FIRST attempt, unchanged.
 */
export async function retryTransient<T>(run: () => Promise<T>, options: TransientRetryOptions = {}): Promise<T> {
  const inheritedOwner = retryOwner.getStore();
  const owner = inheritedOwner ?? { transportSeen: false, unsafeWriteDispatched: false };
  const attempts = inheritedOwner ? 1 : normalizeAttempts(options.attempts);
  const baseMs = normalizeBaseMs(options.baseMs);
  const isTransient = options.isTransient ?? isTransientStoreError;
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await retryOwner.run(owner, run);
    } catch (error) {
      lastError = error;
      if (attempt >= attempts || retryOwnerExhausted(owner, attempt) || !isTransient(error)) throw error;
      if (options.beforeRetry) await options.beforeRetry({ attempt, attempts, error });
      if (baseMs > 0) await sleep(transientRetryDelayMs(baseMs, attempt, options.random));
    }
  }
  throw lastError;
}

// A point-op result is a self-describing outcome: `found` (authoritative hit), `absent`
// (authoritative miss — NEVER retried), or `unavailable` (a transient blip that returned a
// typed result instead of throwing). Only the last, and only when safe, is replayed.
export type PointRetryPredicate = (result: PointOpResult<unknown>) => boolean;

/** Reads/enrollment: any retryable `unavailable` is safe to replay (nothing was written). */
export const retryReadUnavailable: PointRetryPredicate = (result) =>
  result.state === "unavailable" && result.retryable !== false;

/**
 * Writes: ONLY a load-phase `unavailable` (the write was never dispatched, so `committed` is
 * explicitly false) is safe to replay. A write-ambiguous result (the write left the process,
 * outcome unknown, `committed` omitted) must never be replayed — the idempotency key, not a
 * blind retry, resolves that.
 */
export const retryWriteLoadUnavailable: PointRetryPredicate = (result) =>
  result.state === "unavailable" && result.retryable !== false && result.committed === false;

export interface TransientPointRetryOptions extends TransientRetryOptions {
  shouldRetry?: PointRetryPredicate;
}

/**
 * Retry a point-op through the transient class. Retries on a thrown transient (a path that
 * raised instead of returning `unavailable`) AND on a returned `unavailable` result that the
 * predicate deems safe. An `absent` or `found` result is authoritative and returned as-is; a
 * thrown non-transient propagates unchanged. The default predicate is read-safe; write callers
 * pass `retryWriteLoadUnavailable`.
 */
export async function retryTransientPoint<T>(
  run: () => Promise<PointOpResult<T>>,
  options: TransientPointRetryOptions = {}
): Promise<PointOpResult<T>> {
  const inheritedOwner = retryOwner.getStore();
  const owner = inheritedOwner ?? { transportSeen: false, unsafeWriteDispatched: false };
  const attempts = inheritedOwner ? 1 : normalizeAttempts(options.attempts);
  const baseMs = normalizeBaseMs(options.baseMs);
  const isTransient = options.isTransient ?? isTransientStoreError;
  const sleep = options.sleep ?? defaultSleep;
  const shouldRetry = options.shouldRetry ?? retryReadUnavailable;
  let result: PointOpResult<T> | undefined;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      result = await retryOwner.run(owner, run);
    } catch (error) {
      if (attempt >= attempts || retryOwnerExhausted(owner, attempt) || !isTransient(error)) throw error;
      if (options.beforeRetry) await options.beforeRetry({ attempt, attempts, error });
      if (baseMs > 0) await sleep(transientRetryDelayMs(baseMs, attempt, options.random));
      continue;
    }
    if (attempt >= attempts || retryOwnerExhausted(owner, attempt) || !shouldRetry(result)) return result;
    if (options.beforeRetry) await options.beforeRetry({ attempt, attempts, error: result });
    if (baseMs > 0) await sleep(transientRetryDelayMs(baseMs, attempt, options.random));
  }
  return result as PointOpResult<T>;
}

/** Admission and breaker state is process-local, keyed by backend origin, never by credentials. */
export class SupabaseAdmissionTimeoutError extends Error {
  readonly code = "supabase_admission_timeout";
  readonly dispatched = false;
  readonly transient = true;
  readonly retryable = true;
  constructor(readonly waitedMs: number, options?: ErrorOptions) {
    // Keep the integer message contract recognized after PostgREST wraps the error.
    super(`Supabase admission timeout after ${Math.ceil(waitedMs)}ms`, options);
    this.name = "SupabaseAdmissionTimeoutError";
  }
}

export class SupabaseCircuitOpenError extends Error {
  readonly code = "supabase_circuit_open";
  readonly dispatched = false;
  readonly transient = true;
  readonly retryable = true;
  constructor() {
    super("Supabase backend temporarily unavailable: transport circuit open");
    this.name = "SupabaseCircuitOpenError";
  }
}

/** Preserve pre-dispatch identity through PostgREST's plain-object error conversion
 * and repositories that wrap its message field. Do not classify ordinary backend timeouts. */
export function isSupabasePreDispatchError(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 8) return false;
  const value = error as { dispatched?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
  if (Array.isArray(value.errors)) return value.errors.length > 0 && value.errors.every((item) => isSupabasePreDispatchError(item, depth + 1));
  if (value.dispatched === false) return true;
  if (value.cause && value.cause !== error && isSupabasePreDispatchError(value.cause, depth + 1)) return true;
  return typeof value.message === "string" && (value.message.startsWith("[serai:pre-dispatch] ") ||
    /(?:^|: )Supabase(?:AdmissionTimeoutError: Supabase admission timeout after \d+ms|CircuitOpenError: Supabase backend temporarily unavailable: transport circuit open)$/.test(value.message));
}

export type SupabaseRequestPriority = "interactive" | "background";
const requestPriority = new AsyncLocalStorage<SupabaseRequestPriority>();
export function withSupabaseRequestPriority<T>(priority: SupabaseRequestPriority, run: () => T): T {
  return requestPriority.run(priority, run);
}
export function currentSupabaseRequestPriority(): SupabaseRequestPriority {
  return requestPriority.getStore() ?? (process.argv.includes("sync-daemon") ? "background" : "interactive");
}

interface SupabaseRetryOwner { transportSeen: boolean; unsafeWriteDispatched: boolean }
const retryOwner = new AsyncLocalStorage<SupabaseRetryOwner>();
function retryOwnerExhausted(owner: SupabaseRetryOwner, attempt: number): boolean {
  return owner.unsafeWriteDispatched || (owner.transportSeen && attempt >= 2);
}
/** Preserve local retry contracts; Supabase requests get one owner and at most two attempts. */
export function noteSupabaseTransportAttempt(method: string, pathname: string): void {
  const owner = retryOwner.getStore();
  if (!owner) return;
  owner.transportSeen = true;
  // Enrollment resolution only repeats its last_used_at stamp. Every other POST/RPC
  // is conservatively write-ambiguous once dispatched, regardless of transient taxonomy.
  if (!["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())
    && pathname !== "/rest/v1/rpc/resolve_agent_enrollment") owner.unsafeWriteDispatched = true;
}
/** Enrollment owns its retry; its authorization selects must not add another retry layer. */
export function withSingleRetryOwner<T>(run: () => T): T {
  return retryOwner.run(retryOwner.getStore() ?? { transportSeen: false, unsafeWriteDispatched: false }, run);
}
export function hasSingleRetryOwner(): boolean { return retryOwner.getStore() !== undefined; }

export function createSupabaseTransportAdmission(options: {
  limit?: number; maxWaitMs?: number; failureThreshold?: number; cooldownMs?: number; now?: () => number;
} = {}) {
  const limit = Number.isFinite(options.limit)
    ? Math.max(1, Math.floor(options.limit!))
    : 2;
  const now = options.now ?? (() => performance.now());
  const cooldownMs = options.cooldownMs ?? 5_000;
  const threshold = options.failureThreshold ?? 5;
  let active = 0;
  let failures = 0;
  let openedAt: number | undefined;
  let probing = false;
  let generation = 0;
  const probeWaiters = new Set<() => void>();
  type Waiter = { priority: SupabaseRequestPriority; start: () => void };
  const waiters: Waiter[] = [];
  const drain = () => {
    while (active < limit && waiters.length) {
      const index = waiters.findIndex((waiter) => waiter.priority === "interactive");
      waiters.splice(index < 0 ? 0 : index, 1)[0]!.start();
    }
  };
  return {
    async acquire(signal?: AbortSignal, priority = currentSupabaseRequestPriority(), maxWaitMs = options.maxWaitMs ?? 15_000) {
      // Node converts non-finite and negative timer delays into immediate deadlines.
      // Normalize once so queueing and half-open dispatch use the same wait budget.
      maxWaitMs = Number.isFinite(maxWaitMs) && maxWaitMs >= 0
        ? Math.min(maxWaitMs, 2 ** 31 - 1)
        : 15_000;
      const started = now();
      const checkCircuit = () => {
        if (openedAt !== undefined && (now() - openedAt < cooldownMs)) {
          throw new SupabaseCircuitOpenError();
        }
      };
      signal?.throwIfAborted();
      checkCircuit();
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
        const remove = () => { const index = waiters.indexOf(waiter); if (index >= 0) waiters.splice(index, 1); };
        const abort = () => { remove(); cleanup(); reject(signal!.reason); };
        const waiter: Waiter = { priority, start: () => { cleanup(); active++; resolve(); } };
        if (active < limit && !waiters.length) waiter.start();
        else {
          waiters.push(waiter);
          timer = setTimeout(() => { remove(); cleanup(); reject(new SupabaseAdmissionTimeoutError(now() - started)); }, maxWaitMs);
          signal?.addEventListener("abort", abort, { once: true });
        }
      });
      // Recheck after queueing: a preceding request may have opened the circuit.
      try { signal?.throwIfAborted(); checkCircuit(); }
      catch (error) { active--; drain(); throw error; }
      let probe = false;
      let dispatched = false;
      let admittedGeneration = generation;
      let released = false;
      const release = (outcome: "success" | "failure" | "cancelled") => {
        if (released) return;
        released = true;
        if (dispatched && admittedGeneration === generation) {
          if (probe) {
            probing = false;
            // Cancellation is not backend failure; leave the cooldown elapsed so
            // another admitted request can probe immediately.
            if (outcome !== "cancelled") {
              failures = outcome === "success" ? 0 : threshold;
              openedAt = outcome === "success" ? undefined : now();
              generation++;
            }
          } else if (outcome === "success") failures = 0;
          else if (outcome === "failure" && ++failures >= threshold) {
            openedAt = now();
            generation++;
          }
        }
        active--;
        for (const wake of probeWaiters) wake();
        drain();
      };
      return Object.assign(release, {
        // Called only after BOTH process and machine admission, immediately before fetch.
        async dispatch() {
          signal?.throwIfAborted();
          while (probing) {
            await new Promise<void>((resolve, reject) => {
              const cleanup = () => { clearTimeout(timer); probeWaiters.delete(wake); signal?.removeEventListener("abort", abort); };
              const wake = () => { cleanup(); resolve(); };
              const abort = () => { cleanup(); reject(signal!.reason); };
              const timer = setTimeout(() => { cleanup(); reject(new SupabaseAdmissionTimeoutError(now() - started)); },
                Math.max(0, maxWaitMs - (now() - started)));
              probeWaiters.add(wake);
              signal?.addEventListener("abort", abort, { once: true });
              if (signal?.aborted) abort();
            });
          }
          signal?.throwIfAborted();
          if (released) throw new Error("Supabase admission already released");
          checkCircuit();
          probe = openedAt !== undefined;
          if (probe) probing = true;
          dispatched = true;
          admittedGeneration = generation;
        }
      });
    }
  };
}

const backendAdmissions = new Map<string, ReturnType<typeof createSupabaseTransportAdmission>>();
export function supabaseTransportAdmission(backend: string) {
  const origin = new URL(backend).origin;
  let admission = backendAdmissions.get(origin);
  if (!admission) {
    admission = createSupabaseTransportAdmission();
    backendAdmissions.set(origin, admission);
  }
  return admission;
}
/** Test isolation only; never reset live circuit state between web requests. */
export function resetSupabaseTransportAdmissionForTests(): void { backendAdmissions.clear(); }

// supabase-js 2.106 does not forward a db.retry option. Its protected REST client
// exposes retry publicly; isolate this pinned-SDK seam instead of patching query builders.
export class SingleAttemptSupabaseClient {
  static configure(client: SupabaseClient): SupabaseClient {
    const rest = (client as unknown as { rest?: { retry: boolean } }).rest;
    if (rest) rest.retry = false;
    return client;
  }
}
