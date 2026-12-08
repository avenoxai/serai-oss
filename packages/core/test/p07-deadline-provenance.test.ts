import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSupabaseStoreContext } from "../src/supabase/context.js";
import { createSupabaseFetchWithTimeout } from "../src/supabase/runtime-config.js";
import { StoreHydrationError, hydrationErrorPayload } from "../src/store/hydration.js";
import {
  StoreDeadlineExceededError,
  StoreTemporarilyUnavailableError,
  noteStoreTableReadSucceeded,
  registerOwnedStoreDeadlineSignal,
  resetStoreBudgetBreachFingerprintsForTests,
  STORE_BUDGET_BREACH_DECAY_MS,
  storeDeadlineAbortWinner,
  storeDeadlineProvenance
} from "../src/store/transient-retry.js";

function timeoutError(name: "TimeoutError" | "AbortError" = "TimeoutError"): Error {
  const error = new Error("PRIVATE_TRANSPORT_DETAIL");
  error.name = name;
  return error;
}

function contextThatRejects(error: Error, advanceMs: number) {
  const target = {
    selectRows: async () => {
      vi.setSystemTime(new Date(Date.now() + advanceMs));
      throw error;
    }
  };
  return createSupabaseStoreContext(target as never);
}

function contextThatRejectsAfter(error: Error, delayMs: number) {
  const target = {
    selectRows: () => new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(error), delayMs);
    })
  };
  return createSupabaseStoreContext(target as never);
}

function rejectingTransportAfterAbort(delayMs: number, onStarted?: () => void): typeof fetch {
  return ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) throw new Error("test transport requires an abort signal");
    onStarted?.();
    const rejectLater = () => setTimeout(() => reject(signal.reason), delayMs);
    if (signal.aborted) rejectLater();
    else signal.addEventListener("abort", rejectLater, { once: true });
  })) as typeof fetch;
}

function contextUsingFetch(fetchImpl: typeof fetch) {
  const target = {
    selectRows: async () => {
      await fetchImpl("http://owned.invalid/p07");
      return [];
    }
  };
  return createSupabaseStoreContext(target as never);
}

function contextReadingFetchBody(fetchImpl: typeof fetch) {
  const target = {
    selectRows: async () => {
      const response = await fetchImpl("http://owned.invalid/p07-body");
      await response.text();
      return [];
    }
  };
  return createSupabaseStoreContext(target as never);
}

function headersFirstBodyAbortTransport(onHeaders: () => void): typeof fetch {
  return ((_input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal;
    if (!signal) throw new Error("test transport requires an abort signal");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const failBody = () => controller.error(signal.reason);
        if (signal.aborted) failBody();
        else signal.addEventListener("abort", failBody, { once: true });
      }
    });
    onHeaders();
    return Promise.resolve(new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" }
    }));
  }) as typeof fetch;
}

async function captureDeadlineError(run: () => Promise<unknown>): Promise<StoreDeadlineExceededError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(StoreDeadlineExceededError);
    return error as StoreDeadlineExceededError;
  }
  throw new Error("expected a store deadline failure");
}

async function ownedQueryTimeoutError(input: {
  timeoutMs?: number;
  readBody?: boolean;
  onHeaders?: () => void;
} = {}): Promise<StoreDeadlineExceededError> {
  const timeoutMs = input.timeoutMs ?? 10;
  vi.stubEnv("SERAI_SUPABASE_TIMEOUT_MS", String(timeoutMs));
  const transport = input.readBody
    ? headersFirstBodyAbortTransport(input.onHeaders ?? (() => undefined))
    : rejectingTransportAfterAbort(0);
  const boundedFetch = createSupabaseFetchWithTimeout(transport, timeoutMs);
  const ctx = input.readBody ? contextReadingFetchBody(boundedFetch) : contextUsingFetch(boundedFetch);
  return captureDeadlineError(() => ctx.selectRows("tool_call_receipts", "*", (query) => query));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-12T00:00:00.000Z"));
  resetStoreBudgetBreachFingerprintsForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("P07 invocation-owned deadline provenance", () => {
  it("reports the query timeout snapshot captured with the store context", async () => {
    vi.stubEnv("SERAI_SUPABASE_TIMEOUT_MS", "1234");
    const ctx = contextThatRejects(timeoutError(), 1234);
    vi.stubEnv("SERAI_SUPABASE_TIMEOUT_MS", "9999");

    let caught: unknown;
    try {
      await ctx.selectRows("receipts", "*", (query) => query);
    } catch (error) {
      caught = error;
    }

    expect(ctx.effectiveQueryTimeoutMs).toBe(1234);
    expect(caught).toBeInstanceOf(StoreDeadlineExceededError);
    expect(storeDeadlineProvenance(caught)).toEqual({
      winner: "query-timeout",
      phase: "query",
      elapsedMs: 1234,
      configuredDeadlineMs: 1234
    });
    expect((caught as Error).message).toContain("configured Supabase timeout budget 1234ms");
    expect((caught as Error).message).not.toContain("9999");
    expect((caught as Error).message).not.toContain("PRIVATE_TRANSPORT_DETAIL");
  });

  it("attributes an optional hydration abort to its own configured budget", async () => {
    const ctx = contextThatRejects(timeoutError("AbortError"), 8000);
    const controller = new AbortController();
    const startedAt = Date.now();
    const origin = registerOwnedStoreDeadlineSignal(
      controller.signal,
      "optional-hydration-budget",
      startedAt,
      8000
    );
    controller.abort(new Error("untrusted structural content is irrelevant"));

    let caught: unknown;
    try {
      await ctx.runWithActiveReadDeadline({
        signal: controller.signal,
        hydrationStartedAtMs: startedAt,
        optionalHydrationBudgetMs: 8000,
        abortOrigins: [origin]
      }, () => ctx.selectRows("documents", "*", (query) => query));
    } catch (error) {
      caught = error;
    }

    expect(storeDeadlineProvenance(caught)).toEqual({
      winner: "optional-hydration-budget",
      phase: "query",
      elapsedMs: 0,
      configuredDeadlineMs: 8000
    });
    expect((caught as Error).message).toContain("configured optional hydration budget 8000ms");
  });

  it("keeps caller cancellation distinct from configured deadlines", async () => {
    const ctx = contextThatRejects(timeoutError("AbortError"), 37);
    const controller = new AbortController();
    controller.abort(new Error("PRIVATE_CALLER_REASON"));
    const startedAt = Date.now();

    let caught: unknown;
    try {
      await ctx.runWithActiveReadDeadline({
        signal: controller.signal,
        hydrationStartedAtMs: startedAt,
        optionalHydrationBudgetMs: 8000
      }, () => ctx.selectRows("runs", "*", (query) => query));
    } catch (error) {
      caught = error;
    }

    expect(storeDeadlineProvenance(caught)).toEqual({
      winner: "caller-cancellation",
      phase: "query",
      elapsedMs: 0
    });
    expect((caught as Error).message).not.toContain("PRIVATE_CALLER_REASON");
  });

  it("records caller cancellation when a caller TimeoutError wins before the query deadline", async () => {
    vi.stubEnv("SERAI_SUPABASE_TIMEOUT_MS", "200");
    const ctx = contextThatRejectsAfter(timeoutError("TimeoutError"), 30);
    const controller = new AbortController();
    const startedAt = Date.now();
    setTimeout(() => {
      const reason = new Error("caller timeout");
      reason.name = "TimeoutError";
      controller.abort(reason);
    }, 15);

    const pending = ctx.runWithActiveReadDeadline({
      signal: controller.signal,
      hydrationStartedAtMs: startedAt
    }, () => ctx.selectRows("tool_call_receipts", "*", (query) => query));
    const rejection = expect(pending).rejects.toMatchObject({
      deadlineProvenance: {
        winner: "caller-cancellation",
        phase: "query",
        elapsedMs: 15
      }
    });
    await vi.advanceTimersByTimeAsync(30);
    await rejection;
  });

  it("keeps the first query deadline winner when a later caller cancellation precedes transport rejection", async () => {
    vi.stubEnv("SERAI_SUPABASE_TIMEOUT_MS", "30");
    // Node's AbortSignal.timeout uses an internal timer outside Vitest's clock. Adapt that
    // platform timer, keeping real AbortController signals and the real fetch wrapper.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const deadline = new AbortController();
      setTimeout(() => deadline.abort(new DOMException("query deadline", "TimeoutError")), ms);
      return deadline.signal;
    });
    let noteTransportStarted!: () => void;
    const transportStarted = new Promise<void>((resolve) => { noteTransportStarted = resolve; });
    const boundedFetch = createSupabaseFetchWithTimeout(rejectingTransportAfterAbort(20, noteTransportStarted), 30);
    const ctx = contextUsingFetch(boundedFetch);
    const controller = new AbortController();
    const startedAt = Date.now();
    const callerTimer = setTimeout(() => controller.abort(new Error("late caller cancellation")), 40);

    const pending = ctx.runWithActiveReadDeadline({
      signal: controller.signal,
      hydrationStartedAtMs: startedAt
    }, () => ctx.selectRows("tool_call_receipts", "*", (query) => query));
    try {
      const rejection = expect(pending).rejects.toMatchObject({
        deadlineProvenance: {
          winner: "query-timeout",
          phase: "query",
          configuredDeadlineMs: 30
        }
      });
      await transportStarted;
      await vi.advanceTimersByTimeAsync(50);
      await rejection;
    } finally {
      clearTimeout(callerTimer);
      timeout.mockRestore();
    }
  });

  it.each(["optional-hydration-budget", "refresh-cascade"] as const)(
    "treats caller-authored %s reason shapes as caller cancellation",
    (winner) => {
      const controller = new AbortController();
      controller.abort({
        code: "store_deadline_abort",
        winner,
        configuredDeadlineMs: 7
      });
      expect(storeDeadlineAbortWinner(controller.signal)).toEqual({ winner: "caller-cancellation" });
    }
  );

  it("rejects a caller-forged internal origin descriptor", async () => {
    const ctx = contextThatRejects(timeoutError("AbortError"), 9);
    const controller = new AbortController();
    controller.abort({ code: "store_deadline_abort", winner: "optional-hydration-budget" });
    const startedAt = Date.now();

    let caught: unknown;
    try {
      await ctx.runWithActiveReadDeadline({
        signal: controller.signal,
        hydrationStartedAtMs: startedAt,
        abortOrigins: [{
          signal: controller.signal,
          winner: "optional-hydration-budget",
          startedAtMs: startedAt,
          configuredDeadlineMs: 7
        }]
      }, () => ctx.selectRows("documents", "*", (query) => query));
    } catch (error) {
      caught = error;
    }

    expect(storeDeadlineProvenance(caught)).toEqual({
      winner: "caller-cancellation",
      phase: "query",
      elapsedMs: 0
    });
  });

  it("uses owned signal identity instead of an internal signal's public reason object", () => {
    const controller = new AbortController();
    registerOwnedStoreDeadlineSignal(controller.signal, "refresh-cascade", Date.now());
    controller.abort({
      code: "store_deadline_abort",
      winner: "optional-hydration-budget",
      configuredDeadlineMs: 7
    });
    expect(storeDeadlineAbortWinner(controller.signal)).toEqual({ winner: "refresh-cascade" });
  });

  it.each([
    "arbitrary caller text",
    Object.assign(new Error("caller timeout"), { name: "TimeoutError" })
  ])("normalizes ambiguous caller reason %p to caller cancellation", (reason) => {
    const controller = new AbortController();
    controller.abort(reason);
    expect(storeDeadlineAbortWinner(controller.signal)).toEqual({ winner: "caller-cancellation" });
  });

  it("binds internal provenance to the registered owned signal instead of its reason", () => {
    const controller = new AbortController();
    registerOwnedStoreDeadlineSignal(controller.signal, "refresh-cascade", Date.now());
    controller.abort({
      code: "store_deadline_abort",
      winner: "optional-hydration-budget",
      configuredDeadlineMs: 7
    });
    expect(storeDeadlineAbortWinner(controller.signal)).toEqual({ winner: "refresh-cascade" });
  });

  it("carries typed sanitized provenance through hydration payloads", () => {
    const cause = new StoreDeadlineExceededError({
      table: "workflow_tasks",
      winner: "optional-hydration-budget",
      phase: "queue-wait",
      elapsedMs: 7999,
      configuredDeadlineMs: 8000
    });
    const hydration = new StoreHydrationError({
      facet: "executionControl",
      table: "workflow_tasks",
      cause,
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    });

    expect(hydration.deadline).toEqual(cause.deadlineProvenance);
    expect(hydrationErrorPayload(hydration)).toMatchObject({
      code: "store_hydration_failed",
      deadline: {
        winner: "optional-hydration-budget",
        phase: "queue-wait",
        elapsedMs: 7999,
        configuredDeadlineMs: 8000
      }
    });
  });
});

describe("P07 deterministic budget latch", () => {
  function unavailable(cause: unknown): StoreTemporarilyUnavailableError {
    const hydration = new StoreHydrationError({
      facet: "receipts",
      table: "tool_call_receipts",
      cause
    });
    return new StoreTemporarilyUnavailableError(hydration.message, {
      cause: hydration,
      operation: "task-status"
    });
  }

  it("exhausts two distinct genuine owned query-timeout attempts at the real sink", async () => {
    vi.useRealTimers();
    const firstCause = await ownedQueryTimeoutError();
    const secondCause = await ownedQueryTimeoutError();
    const first = unavailable(firstCause);
    const second = unavailable(secondCause);

    expect(first.retryDisposition).toBe("retryable");
    expect(second.retryDisposition).toBe("exhausted");
  });

  it.each([
    ["tool_call_receipts", "reason"],
    ["workflow_tasks", "reason"],
    ["tool_call_receipts", "error"],
    ["tool_call_receipts", "wrapped-error"]
  ] as const)("does not authenticate old timeout provenance replayed by a caller on %s (%s)", async (table, replay) => {
    vi.useRealTimers();
    const oldErrors = [await ownedQueryTimeoutError(), await ownedQueryTimeoutError()];
    resetStoreBudgetBreachFingerprintsForTests();
    for (const old of oldErrors) {
      const caller = new AbortController();
      caller.abort(replay === "reason" ? old.cause : replay === "error" ? old : Object.assign(new Error("caller wrapper"), { cause: old }));
      const boundedFetch = createSupabaseFetchWithTimeout(rejectingTransportAfterAbort(0), 100);
      const ctx = createSupabaseStoreContext({
        selectRows: async () => {
          await boundedFetch("http://owned.invalid/replayed-reason", { signal: caller.signal });
          return [];
        }
      } as never);
      const error = await captureDeadlineError(() => ctx.runWithActiveReadDeadline({
        signal: caller.signal,
        hydrationStartedAtMs: Date.now()
      }, () => ctx.selectRows(table, "*", (query) => query)));
      expect(storeDeadlineProvenance(error)?.winner).toBe("caller-cancellation");
      const hydration = new StoreHydrationError({ facet: "receipts", table, cause: error });
      const result = new StoreTemporarilyUnavailableError(hydration.message, { cause: hydration, operation: "task-status" });
      expect(result.retryDisposition).toBe("retryable");
    }
  });

  it("does not count repeated wrapping of one genuine owned attempt twice", async () => {
    vi.useRealTimers();
    const cause = await ownedQueryTimeoutError();

    expect(unavailable(cause).retryDisposition).toBe("retryable");
    expect(unavailable(cause).retryDisposition).toBe("retryable");
  });

  it("decays distinct owned attempts outside the deterministic window", async () => {
    vi.useRealTimers();
    const firstCause = await ownedQueryTimeoutError();
    const secondCause = await ownedQueryTimeoutError();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T00:00:00.000Z"));

    expect(unavailable(firstCause).retryDisposition).toBe("retryable");
    vi.setSystemTime(new Date(Date.now() + STORE_BUDGET_BREACH_DECAY_MS + 1));
    expect(unavailable(secondCause).retryDisposition).toBe("retryable");
  });

  it("clears an owned-attempt streak after the table serves a bounded read", async () => {
    vi.useRealTimers();
    const firstCause = await ownedQueryTimeoutError();
    const secondCause = await ownedQueryTimeoutError();

    expect(unavailable(firstCause).retryDisposition).toBe("retryable");
    noteStoreTableReadSucceeded("tool_call_receipts");
    expect(unavailable(secondCause).retryDisposition).toBe("retryable");
  });

  it("preserves private proof through ordinary cause wrappers", async () => {
    vi.useRealTimers();
    const firstCause = Object.assign(new Error("first wrapper"), {
      cause: await ownedQueryTimeoutError()
    });
    const secondCause = Object.assign(new Error("second wrapper"), {
      cause: await ownedQueryTimeoutError()
    });

    expect(unavailable(firstCause).retryDisposition).toBe("retryable");
    expect(unavailable(secondCause).retryDisposition).toBe("exhausted");
  });

  it("keeps legacy, forged, and cloned public projections non-authoritative", async () => {
    vi.useRealTimers();
    const genuine = await ownedQueryTimeoutError();
    const publicProjection = storeDeadlineProvenance(genuine);
    const candidates = [
      new StoreDeadlineExceededError({
        table: "tool_call_receipts",
        winner: "query-timeout",
        phase: "query",
        elapsedMs: 20,
        configuredDeadlineMs: 20
      }),
      {
        deadlineProvenance: {
          winner: "query-timeout",
          phase: "query",
          elapsedMs: 20,
          configuredDeadlineMs: 20
        }
      },
      structuredClone({ deadlineProvenance: publicProjection })
    ];

    for (const candidate of candidates) {
      expect(unavailable(candidate).retryDisposition).toBe("retryable");
      expect(unavailable(candidate).retryDisposition).toBe("retryable");
    }
  });

  it("keeps the owned query deadline live through headers-first body reading", async () => {
    vi.useRealTimers();
    let headersDelivered = false;
    const firstCause = await ownedQueryTimeoutError({
      timeoutMs: 12,
      readBody: true,
      onHeaders: () => { headersDelivered = true; }
    });
    const secondCause = await ownedQueryTimeoutError({
      timeoutMs: 12,
      readBody: true
    });

    expect(headersDelivered).toBe(true);
    expect(storeDeadlineProvenance(firstCause)).toMatchObject({
      winner: "query-timeout",
      phase: "query",
      configuredDeadlineMs: 12
    });
    expect(unavailable(firstCause).retryDisposition).toBe("retryable");
    expect(unavailable(secondCause).retryDisposition).toBe("exhausted");
  });

  it.each([
    ["optional-hydration-budget", "query"],
    ["caller-cancellation", "query"],
    ["refresh-cascade", "query"],
    ["optional-hydration-budget", "queue-wait"]
  ] as const)("never latches %s during %s as a structurally impossible query", (winner, phase) => {
    const first = unavailable(new StoreDeadlineExceededError({
      table: "tool_call_receipts",
      winner,
      phase,
      elapsedMs: 2000,
      configuredDeadlineMs: winner === "optional-hydration-budget" ? 1500 : undefined
    }));
    const second = unavailable(new StoreDeadlineExceededError({
      table: "tool_call_receipts",
      winner,
      phase,
      elapsedMs: 2000,
      configuredDeadlineMs: winner === "optional-hydration-budget" ? 1500 : undefined
    }));

    expect(first.retryDisposition).toBe("retryable");
    expect(second.retryDisposition).toBe("retryable");
  });
});
