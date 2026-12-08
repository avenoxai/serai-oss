import {
  hubStoreHydrationFacetNames,
  normalizeTransientHydrationRetryOptions
} from "../store/hydration.js";
import {
  normalizeRefreshSections,
  shouldRefreshSection,
  type SupabaseRefreshOptions
} from "./refresh-config.js";

type HydrationFlightAbortError = Error & { code: "hydration_aborted" };

function abortError(): HydrationFlightAbortError {
  const error = new Error("Supabase hydration caller was aborted") as HydrationFlightAbortError;
  error.name = "AbortError";
  error.code = "hydration_aborted";
  return error;
}

interface HydrationFlight<T> {
  controller: AbortController;
  callers: Set<symbol>;
  promise: Promise<T>;
  settled: boolean;
}

function normalizedHydrationBudgetMs(value: number | undefined): number | null {
  return Number.isFinite(value) && Number(value) > 0
    ? Math.floor(Number(value))
    : null;
}

/** Canonical identity for every caller policy that can change one hydration's behavior. */
export function hydrationFlightPolicyKey(
  options: SupabaseRefreshOptions,
  fullRefresh: boolean
): string {
  const required = normalizeRefreshSections(options.requiredSections);
  const requiredFacets = required
    ? hubStoreHydrationFacetNames.filter((section) => shouldRefreshSection(required, section))
    : [];
  const normalizedTransientRetry = options.transientRetry
    ? normalizeTransientHydrationRetryOptions(options.transientRetry)
    : undefined;
  const transientRetry = normalizedTransientRetry && normalizedTransientRetry.retries > 0
    ? [
        Number.isFinite(normalizedTransientRetry.retries)
          ? normalizedTransientRetry.retries
          : "unbounded",
        normalizedTransientRetry.baseMs,
        normalizedTransientRetry.jitterMs
      ]
    : null;
  return JSON.stringify([
    Boolean(options.degradeOnError),
    requiredFacets,
    normalizedHydrationBudgetMs(options.hydrationBudgetMs),
    Boolean(options.quietDegrade),
    Boolean(options.skipSessionWindow),
    transientRetry,
    fullRefresh
  ]);
}

/** Shares one hydration preparation while keeping cancellation local to each joined caller. */
export class HydrationFlightRegistry {
  private readonly flights = new Map<string, HydrationFlight<unknown>>();

  run<T>(
    key: string,
    opts: { signal?: AbortSignal },
    start: (sharedSignal: AbortSignal) => Promise<T>
  ): Promise<T> {
    if (opts.signal?.aborted) return Promise.reject(abortError());

    let flight = this.flights.get(key) as HydrationFlight<T> | undefined;
    if (!flight) {
      const controller = new AbortController();
      let sharedPromise: Promise<T>;
      try {
        sharedPromise = Promise.resolve(start(controller.signal));
      } catch (error) {
        sharedPromise = Promise.reject(error);
      }
      flight = {
        controller,
        callers: new Set(),
        promise: sharedPromise,
        settled: false
      };
      this.flights.set(key, flight as HydrationFlight<unknown>);
      void sharedPromise.then(
        () => this.settle(key, flight!),
        () => this.settle(key, flight!)
      );
    }

    const caller = Symbol(key);
    flight.callers.add(caller);
    return new Promise<T>((resolve, reject) => {
      let attached = true;
      const detach = () => {
        if (!attached) return;
        attached = false;
        opts.signal?.removeEventListener("abort", onAbort);
        flight!.callers.delete(caller);
      };
      const onAbort = () => {
        detach();
        reject(abortError());
        if (!flight!.settled && flight!.callers.size === 0) {
          // The shared operation may ignore or delay its abort. Evict the now-empty flight
          // synchronously so a same-tick caller cannot attach to that doomed promise. settle()
          // remains identity-guarded, so the old promise cannot remove its replacement.
          if (this.flights.get(key) === flight) this.flights.delete(key);
          flight!.controller.abort();
        }
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      flight!.promise.then(
        (value) => {
          if (!attached) return;
          detach();
          resolve(value);
        },
        (error) => {
          if (!attached) return;
          detach();
          reject(error);
        }
      );
    });
  }

  inFlight(): number {
    return this.flights.size;
  }

  private settle<T>(key: string, flight: HydrationFlight<T>): void {
    flight.settled = true;
    if (this.flights.get(key) === flight) this.flights.delete(key);
  }
}
