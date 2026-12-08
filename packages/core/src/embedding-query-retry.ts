import {
  DEFAULT_EMBEDDING_RATE_LIMIT_BACKOFF_MS,
  DEFAULT_EMBEDDING_RATE_LIMIT_RETRIES,
  EmbeddingRateLimitError,
  isRateLimitError,
  type EmbeddingProvider,
  type EmbeddingRequest,
  type EmbeddingResult
} from "./embedding.js";

// Loaded on demand by the two document read paths (a dynamic import), so the retry is not part
// of any cold-start bundle. Keep it out of index.ts for the same reason.

// class P (protocol invariant): hard ceilings for retrying one interactive query embed. They are
// deliberately not the indexing knobs or their env overrides: a read may never wait as long as a
// background index pass is allowed to.
export const QUERY_EMBEDDING_RATE_LIMIT_MAX_RETRIES = 2;
export const QUERY_EMBEDDING_RATE_LIMIT_BUDGET_MS = 2_500;

export interface QueryEmbeddingRetryOptions {
  /** Clamped to QUERY_EMBEDDING_RATE_LIMIT_MAX_RETRIES. */
  maxRetries?: number;
  initialBackoffMs?: number;
  /** Clamped to QUERY_EMBEDDING_RATE_LIMIT_BUDGET_MS. Covers every wait plus every retried call. */
  budgetMs?: number;
  now?: () => number;
}

function abortableDelay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * One query embed for an interactive read, retried only when the provider reports a rate limit.
 * An embed is a pure read of the provider, so repeating it is safe; nothing else is retried.
 *
 * Bounded twice: at most QUERY_EMBEDDING_RATE_LIMIT_MAX_RETRIES retries, and the whole retry
 * phase (waits plus retried calls, measured from the first rate-limit answer) may not exceed the
 * budget — a retried call still in flight when the budget ends is aborted. The provider's
 * requested wait is honored: the next call never starts earlier, and when that wait does not fit
 * the remaining budget there is no retry at all. The caller's abort signal ends a wait at once.
 *
 * Goes through `provider.embed` (not the batch endpoint), so the query timeout, the caller signal
 * and any query-embedding cache in front of the provider behave exactly as for a single call.
 * On exhaustion an EmbeddingRateLimitError is thrown with `attempts` set.
 */
export async function embedQueryWithRateLimitRetry(
  provider: EmbeddingProvider,
  request: EmbeddingRequest,
  options: QueryEmbeddingRetryOptions = {}
): Promise<EmbeddingResult> {
  // A non-finite option falls back to the default rather than disabling a bound (NaN compares false).
  const finite = (value: number | undefined, fallback: number) => (Number.isFinite(value) ? value as number : fallback);
  const maxRetries = Math.max(0, Math.min(
    QUERY_EMBEDDING_RATE_LIMIT_MAX_RETRIES,
    Math.floor(finite(options.maxRetries, DEFAULT_EMBEDDING_RATE_LIMIT_RETRIES))
  ));
  const initialBackoffMs = Math.max(0, finite(options.initialBackoffMs, DEFAULT_EMBEDDING_RATE_LIMIT_BACKOFF_MS));
  const budgetMs = Math.max(0, Math.min(QUERY_EMBEDDING_RATE_LIMIT_BUDGET_MS, finite(options.budgetMs, QUERY_EMBEDDING_RATE_LIMIT_BUDGET_MS)));
  const now = options.now ?? Date.now;
  let retryPhaseStartedAt: number | undefined;
  let lastRateLimit: unknown;
  // Rethrows the provider's own rate-limit error when it has one; a provider that only signals
  // the limit in free text is wrapped (kept as `cause`) so callers get one type to test for.
  const exhausted = (calls: number): EmbeddingRateLimitError => {
    const error = lastRateLimit instanceof EmbeddingRateLimitError
      ? lastRateLimit
      : new EmbeddingRateLimitError("Query embedding was rate limited by the provider.", undefined, { cause: lastRateLimit });
    error.attempts = calls;
    return error;
  };

  for (let attempt = 0; ; attempt += 1) {
    const budget = new AbortController();
    const forward = () => budget.abort(request.signal?.reason);
    let budgetTimer: ReturnType<typeof setTimeout> | undefined;
    let signal = request.signal;
    if (retryPhaseStartedAt !== undefined) {
      const remaining = budgetMs - (now() - retryPhaseStartedAt);
      budgetTimer = setTimeout(
        () => budget.abort(new Error(`query embedding retry exceeded its ${budgetMs}ms budget`)),
        Math.max(0, remaining)
      );
      if (request.signal?.aborted) forward();
      else request.signal?.addEventListener("abort", forward, { once: true });
      signal = budget.signal;
    }
    try {
      return await provider.embed(signal === request.signal ? request : { ...request, signal });
    } catch (error) {
      request.signal?.throwIfAborted();
      // The budget ended while a retried call was in flight: still a rate-limit outcome.
      if (budget.signal.aborted && lastRateLimit !== undefined) throw exhausted(attempt + 1);
      if (!isRateLimitError(error)) throw error;
      retryPhaseStartedAt ??= now();
      const requested = error instanceof EmbeddingRateLimitError ? error.retryAfterMs : undefined;
      lastRateLimit = error;
      const delay = Math.max(initialBackoffMs * 2 ** attempt, requested ?? 0);
      const remaining = budgetMs - (now() - retryPhaseStartedAt);
      if (attempt >= maxRetries || delay >= remaining) throw exhausted(attempt + 1);
      await abortableDelay(delay, request.signal);
    } finally {
      if (budgetTimer) clearTimeout(budgetTimer);
      request.signal?.removeEventListener("abort", forward);
    }
  }
}
