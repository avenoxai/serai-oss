import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSupabaseStoreContext } from "../src/supabase/context.js";
import { createSupabaseFetchWithTimeout } from "../src/supabase/runtime-config.js";
import { runSessionStartContextWithDeadline } from "../src/context.js";
import {
  CLI_HYDRATION_BUDGET_OVERRIDES_MS,
  CLI_HYDRATION_BUDGET_EXEMPT,
  StoreHydrationError,
  cliDispatchHydrationOptions,
  cliHydrationBudgetMsForCommand,
  isReadShapedHydrationCommand,
  retryTransientHydration,
  type HydrationAttemptContext,
  type TransientHydrationRetryOptions
} from "../src/store/hydration.js";
import {
  StoreDeadlineExceededError,
  StoreTemporarilyUnavailableError,
  registerOwnedStoreDeadlineSignal,
  resetStoreBudgetBreachFingerprintsForTests,
  storeDeadlineProvenance
} from "../src/store/transient-retry.js";

/**
 * W-36-16 — every read-shaped command gets a hydration deadline, and that deadline means one
 * operation, not one attempt.
 *
 * The finding: the 8 s read budget covered 11 of 339 verbs, and the retry wrapper re-invoked
 * `store.refresh` with the SAME budget — so a verb with one jittered retry could spend
 * 8 s + up to 5 s of backoff + a fresh 8 s while its caller believed it had asked for 8 s.
 */

const DEFAULT_BUDGET_MS = 8_000;

function timeoutError(name: "TimeoutError" | "AbortError" = "TimeoutError"): Error {
  const error = new Error("PRIVATE_TRANSPORT_DETAIL");
  error.name = name;
  return error;
}

/** A store context whose select advances the clock and then fails, like a real aborted read. */
function contextThatRejects(error: Error, advanceMs: number) {
  const target = {
    selectRows: async () => {
      vi.setSystemTime(new Date(Date.now() + advanceMs));
      throw error;
    }
  };
  return createSupabaseStoreContext(target as never);
}

function rejectingTransportAfterAbort(delayMs: number): typeof fetch {
  return ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) throw new Error("test transport requires an abort signal");
    const rejectLater = () => setTimeout(() => reject(signal.reason), delayMs);
    if (signal.aborted) rejectLater();
    else signal.addEventListener("abort", rejectLater, { once: true });
  })) as typeof fetch;
}

function contextUsingFetch(fetchImpl: typeof fetch) {
  const target = {
    selectRows: async () => {
      await fetchImpl("http://owned.invalid/w36-16");
      return [];
    }
  };
  return createSupabaseStoreContext(target as never);
}

/** A genuine, privately-authenticated owned query-timeout breach — the only latch-eligible kind. */
async function ownedQueryTimeoutError(timeoutMs = 10): Promise<StoreDeadlineExceededError> {
  vi.stubEnv("SERAI_SUPABASE_TIMEOUT_MS", String(timeoutMs));
  const boundedFetch = createSupabaseFetchWithTimeout(rejectingTransportAfterAbort(0), timeoutMs);
  const ctx = contextUsingFetch(boundedFetch);
  try {
    await ctx.selectRows("tool_call_receipts", "*", (query) => query);
  } catch (error) {
    expect(error).toBeInstanceOf(StoreDeadlineExceededError);
    return error as StoreDeadlineExceededError;
  }
  throw new Error("expected a store deadline failure");
}

function unavailableFrom(cause: unknown): StoreTemporarilyUnavailableError {
  const hydration = new StoreHydrationError({ facet: "receipts", table: "tool_call_receipts", cause });
  return new StoreTemporarilyUnavailableError(hydration.message, { cause: hydration, operation: "task-status" });
}

/** A manual clock so budget arithmetic is exact instead of racing the host. */
function manualClock(startMs = 0) {
  let nowMs = startMs;
  return {
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    }
  };
}

const ONE_RETRY: TransientHydrationRetryOptions = { retries: 1, baseMs: 0, jitterMs: 0 };

describe("cliHydrationBudgetMsForCommand", () => {
  it.each(["acp-session", "log"])("preserves the explicit deadline exemption for %s", (command) => {
    expect(CLI_HYDRATION_BUDGET_EXEMPT[command]?.trim().length).toBeGreaterThan(0);
    expect(isReadShapedHydrationCommand(command)).toBe(false);
    expect(cliDispatchHydrationOptions(command).hydrationBudgetMs).toBeUndefined();
  });

  it("bounds session-start hydration without requiring optional facets", () => {
    expect(CLI_HYDRATION_BUDGET_EXEMPT["session-start"]).toBeUndefined();
    expect(cliDispatchHydrationOptions("session-start").hydrationBudgetMs).toBe(DEFAULT_BUDGET_MS);
  });

  it("returns a typed timeout when context retrieval never settles", async () => {
    vi.useFakeTimers();
    try {
      let observedSignal: AbortSignal | undefined;
      const pending = runSessionStartContextWithDeadline((signal) => {
        observedSignal = signal;
        return new Promise<string>(() => {});
      }, 25);
      await vi.advanceTimersByTimeAsync(25);
      await expect(pending).resolves.toEqual({ status: "timeout", timeoutMs: 25 });
      expect(observedSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([NaN, Infinity, -Infinity, -1, 2_147_483_648, "25", null])("uses the actual default deadline for invalid context timeout %s", async (timeoutMs) => {
    vi.useFakeTimers();
    try {
      let observedSignal: AbortSignal | undefined;
      const onAbort = vi.fn();
      let settled = false;
      const pending = runSessionStartContextWithDeadline((signal) => {
        observedSignal = signal;
        signal.addEventListener("abort", onAbort);
        return new Promise<string>(() => {});
      }, timeoutMs as number);
      void pending.then(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(false);
      expect(observedSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(DEFAULT_BUDGET_MS - 2);
      expect(settled).toBe(false);
      expect(onAbort).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({ status: "timeout", timeoutMs: DEFAULT_BUDGET_MS });
      expect(observedSignal?.aborted).toBe(true);
      expect(onAbort).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("preserves an explicit zero context deadline", async () => {
    vi.useFakeTimers();
    try {
      let observedSignal: AbortSignal | undefined;
      const pending = runSessionStartContextWithDeadline((signal) => {
        observedSignal = signal;
        return new Promise<string>(() => {});
      }, 0);
      await vi.advanceTimersByTimeAsync(0);
      await expect(pending).resolves.toEqual({ status: "timeout", timeoutMs: 0 });
      expect(observedSignal?.aborted).toBe(true);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("clears the context timer after completion and preserves a genuine build rejection", async () => {
    vi.useFakeTimers();
    try {
      let completedSignal: AbortSignal | undefined;
      await expect(runSessionStartContextWithDeadline(async (signal) => {
        completedSignal = signal;
        return "compiled frame";
      }, 25)).resolves.toEqual({ status: "complete", value: "compiled frame" });
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(25);
      expect(completedSignal?.aborted).toBe(false);
      const failure = new Error("context compilation failed");
      await expect(runSessionStartContextWithDeadline(async () => { throw failure; }, 25)).rejects.toBe(failure);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("defensively bounds synthetic unknown hook events (not dispatchable today) without hiding degradation", () => {
    const options = cliDispatchHydrationOptions("hook-unknown", { eventName: "SomethingNew" });
    expect(options.sections).toEqual(cliDispatchHydrationOptions("context-frame").sections);
    expect(options.hydrationBudgetMs).toBe(8_000);
    expect(options.degradeOnError).toBe(true);
    expect(options.quietDegrade).toBeUndefined();
  });

  it.each([
    "context",
    "context-frame",
    "context-stats",
    "status",
    "doctor",
    "diagnostics",
    "runs",
    "run-timeline",
    "policy-timeline",
    "task:messages",
    "task:brief",
    "task:watch",
    "tasks-list",
    "documents",
    "document-search",
    "receipts",
    "approvals",
    "goals",
    "skill-list",
    "skill-get",
    "skill-find",
    "scratchpad:list",
    "memory:search",
    "memory:list",
    "metrics:trend",
    "invoke-tool"
  ])("gives read-shaped verb %s the default deadline", (command) => {
    expect(isReadShapedHydrationCommand(command), command).toBe(true);
    expect(cliHydrationBudgetMsForCommand(command), command).toBe(DEFAULT_BUDGET_MS);
    expect(cliDispatchHydrationOptions(command).hydrationBudgetMs, command).toBe(DEFAULT_BUDGET_MS);
  });

  it.each([
    "document-create",
    "document-update",
    "document-archive",
    "run-finish",
    "run-cancel",
    "delegate",
    "task:answer",
    "task:claims-widen",
    "approval:decide",
    "goal-update",
    "version",
    "checkpoint",
    "scratchpad:resolve",
    "scratchpad:merge",
    "scratchpad:reconcile-audits",
    "skill-forge-aggregate",
    "gardener-run",
    "sync-tick",
    "janitor",
    "connect"
  ])("leaves write-shaped verb %s unbounded, exactly as before", (command) => {
    expect(isReadShapedHydrationCommand(command), command).toBe(false);
    expect(cliHydrationBudgetMsForCommand(command), command).toBeUndefined();
    expect(cliDispatchHydrationOptions(command).hydrationBudgetMs, command).toBeUndefined();
  });

  it("gives an unmapped label no deadline (it is refused before it hydrates)", () => {
    expect(cliHydrationBudgetMsForCommand("definitely-not-a-hub-verb")).toBeUndefined();
    expect(cliHydrationBudgetMsForCommand("")).toBeUndefined();
  });

  it("honors the env override for the shared default", () => {
    expect(cliHydrationBudgetMsForCommand("status", { SERAI_READ_HYDRATION_BUDGET_MS: "4321" })).toBe(4321);
    expect(cliHydrationBudgetMsForCommand("status", { SERAI_READ_HYDRATION_BUDGET_MS: "1" })).toBe(1);
  });

  it.each([
    ["0", DEFAULT_BUDGET_MS],
    ["-5", DEFAULT_BUDGET_MS],
    ["", DEFAULT_BUDGET_MS],
    ["not-a-number", DEFAULT_BUDGET_MS],
    ["Infinity", DEFAULT_BUDGET_MS],
    ["12.9", 12]
  ])("treats SERAI_READ_HYDRATION_BUDGET_MS=%j as %i", (raw, expected) => {
    expect(cliHydrationBudgetMsForCommand("status", { SERAI_READ_HYDRATION_BUDGET_MS: raw })).toBe(expected);
  });

  describe("per-command overrides", () => {
    it("ships no overrides today, so the default governs every read-shaped verb", () => {
      expect(CLI_HYDRATION_BUDGET_OVERRIDES_MS).toEqual({});
    });

    it("applies an override to a verb that would otherwise have no deadline", () => {
      expect(cliHydrationBudgetMsForCommand("document-create", {}, { "document-create": 30_000 })).toBe(30_000);
    });

    it("may only WIDEN — an override shorter than the default is raised to it", () => {
      // The invariant that makes universalizing the default safe: no existing budget shrinks, and
      // an override cannot be used to quietly starve a read below the shared floor.
      expect(cliHydrationBudgetMsForCommand("context-frame", {}, { "context-frame": 250 })).toBe(DEFAULT_BUDGET_MS);
      expect(cliHydrationBudgetMsForCommand("context-frame", {}, { "context-frame": 12_000 })).toBe(12_000);
    });

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
      "ignores the non-positive/non-finite override %p and falls back to the read-shaped default",
      (value) => {
        expect(cliHydrationBudgetMsForCommand("status", {}, { status: value as number })).toBe(DEFAULT_BUDGET_MS);
      }
    );

    it("floors a fractional override", () => {
      expect(cliHydrationBudgetMsForCommand("status", {}, { status: 9_000.9 })).toBe(9_000);
    });
  });

  describe("existing explicit budgets are never reduced", () => {
    const explicitlyBudgetedBefore = [
      "context-frame",
      "invoke-tool",
      "scratchpad",
      "scratchpad:write",
      "report-tool-issue",
      "memory:search",
      "memory:list",
      "skill-get",
      "skill-list",
      "skill-find",
      "metrics:trend"
    ];

    it.each(explicitlyBudgetedBefore)("%s keeps the exact budget it had", (command) => {
      const options = cliDispatchHydrationOptions(command);
      expect(options.hydrationBudgetMs).toBe(DEFAULT_BUDGET_MS);
      // ...and keeps its quiet-degrade posture. quietDegrade is deliberately NOT extended to the
      // newly-budgeted verbs: muting ~50 verbs' degrade warnings is a separate change.
      expect(options.quietDegrade).toBe(true);
    });

    it("does not mute a newly-budgeted verb's degrade warning", () => {
      const status = cliDispatchHydrationOptions("status");
      expect(status.hydrationBudgetMs).toBe(DEFAULT_BUDGET_MS);
      expect(status.quietDegrade).toBeUndefined();
      expect(status.sections).toEqual(expect.arrayContaining(["receipts", "memory", "capabilities", "host"]));
      // ...unless the caller asked for machine output, which was already the rule.
      expect(cliDispatchHydrationOptions("status", { machineOutput: true }).quietDegrade).toBe(true);
    });
  });
});

describe("retryTransientHydration shares ONE budget across attempts", () => {
  function transientError(message = "store temporarily unavailable (hydration timeout)"): Error {
    return new Error(message);
  }

  it("hands each attempt only what is LEFT of the operation budget", async () => {
    const clock = manualClock();
    const seen: HydrationAttemptContext[] = [];

    await expect(retryTransientHydration(
      async (attempt) => {
        seen.push({ ...attempt });
        clock.advance(3_000);
        throw transientError();
      },
      { retries: 2, baseMs: 0, jitterMs: 0, budgetMs: DEFAULT_BUDGET_MS },
      clock
    )).rejects.toThrow(/store temporarily unavailable/);

    expect(seen).toEqual([
      { attempt: 1, remainingBudgetMs: 8_000 },
      { attempt: 2, remainingBudgetMs: 5_000 },
      { attempt: 3, remainingBudgetMs: 2_000 }
    ]);
  });

  it("refuses a retry once the budget is spent, instead of buying a fresh one", async () => {
    const clock = manualClock();
    let attempts = 0;

    await expect(retryTransientHydration(
      async () => {
        attempts++;
        clock.advance(DEFAULT_BUDGET_MS);
        throw transientError();
      },
      // Three retries are configured; the budget, not the retry count, is what stops this.
      { retries: 3, baseMs: 0, jitterMs: 0, budgetMs: DEFAULT_BUDGET_MS },
      clock
    )).rejects.toThrow(/store temporarily unavailable/);

    expect(attempts).toBe(1);
  });

  it("charges the backoff to the same budget", async () => {
    const clock = manualClock();
    const sleeps: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      sleeps.push(ms ?? 0);
      clock.advance(ms ?? 0);
      return realSetTimeout(fn, 0);
    }) as typeof setTimeout);

    try {
      let attempts = 0;
      await expect(retryTransientHydration(
        async () => {
          attempts++;
          clock.advance(2_000);
          throw transientError();
        },
        // 6s of backoff would exceed the remaining 6s after the first 2s attempt, so it is capped
        // to the remainder and the budget is then spent — no second full attempt.
        { retries: 3, baseMs: 6_000, jitterMs: 0, budgetMs: DEFAULT_BUDGET_MS },
        clock
      )).rejects.toThrow(/store temporarily unavailable/);

      expect(sleeps).toEqual([6_000]);
      expect(attempts).toBe(1);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("leaves an operation with no declared budget exactly as it was", async () => {
    const clock = manualClock();
    const seen: HydrationAttemptContext[] = [];
    let attempts = 0;

    await expect(retryTransientHydration(
      async (attempt) => {
        seen.push({ ...attempt });
        attempts++;
        clock.advance(60_000);
        throw transientError();
      },
      ONE_RETRY,
      clock
    )).rejects.toThrow(/store temporarily unavailable/);

    expect(attempts).toBe(2);
    expect(seen).toEqual([{ attempt: 1 }, { attempt: 2 }]);
  });

  it("returns the first successful attempt's value and never consults the budget again", async () => {
    const clock = manualClock();
    const value = await retryTransientHydration(
      async ({ attempt }) => `ok-${attempt}`,
      { ...ONE_RETRY, budgetMs: 1 },
      clock
    );
    expect(value).toBe("ok-1");
  });

  it("propagates a NON-transient error on the first attempt regardless of remaining budget", async () => {
    const clock = manualClock();
    let attempts = 0;
    await expect(retryTransientHydration(
      async () => {
        attempts++;
        throw new Error("permission denied for table workflow_tasks");
      },
      { retries: 3, baseMs: 0, jitterMs: 0, budgetMs: 60_000 },
      clock
    )).rejects.toThrow(/permission denied/);
    expect(attempts).toBe(1);
  });

  it.each([0, -1, Number.NaN])("treats budgetMs=%p as no budget at all", async (budgetMs) => {
    const clock = manualClock();
    let attempts = 0;
    await expect(retryTransientHydration(
      async () => {
        attempts++;
        clock.advance(120_000);
        throw new Error("fetch failed");
      },
      { ...ONE_RETRY, budgetMs: budgetMs as number },
      clock
    )).rejects.toThrow(/fetch failed/);
    expect(attempts).toBe(2);
  });
});

describe("a deterministic breach is not retried", () => {
  beforeEach(() => {
    resetStoreBudgetBreachFingerprintsForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetStoreBudgetBreachFingerprintsForTests();
  });

  it("stops after the second authenticated breach of the same table instead of burning the budget again", async () => {
    const first = unavailableFrom(await ownedQueryTimeoutError());
    const second = unavailableFrom(await ownedQueryTimeoutError());

    expect(first.retryDisposition).toBe("retryable");
    expect(first.transient).toBe(true);
    // Two authenticated query-timeout breaches of the same table/facet/deadline inside the decay
    // window mean the query is structurally too slow for the budget. Re-running it only burns the
    // budget again seconds later, so the retry class drops it.
    expect(second.retryDisposition).toBe("exhausted");
    expect(second.transient).toBe(false);
    expect(second.retryable).toBe(false);

    const clock = manualClock();
    let attempts = 0;
    await expect(retryTransientHydration(
      async () => {
        attempts++;
        throw second;
      },
      { retries: 3, baseMs: 0, jitterMs: 0, budgetMs: DEFAULT_BUDGET_MS },
      clock
    )).rejects.toBe(second);

    expect(attempts).toBe(1);
  });

  it("still retries the FIRST, merely-congested breach", async () => {
    const congested = unavailableFrom(await ownedQueryTimeoutError());
    expect(congested.retryDisposition).toBe("retryable");

    const clock = manualClock();
    let attempts = 0;
    await expect(retryTransientHydration(
      async () => {
        attempts++;
        throw congested;
      },
      { retries: 1, baseMs: 0, jitterMs: 0, budgetMs: DEFAULT_BUDGET_MS },
      clock
    )).rejects.toBe(congested);

    expect(attempts).toBe(2);
  });
});

describe("the operation deadline outranks the per-query timeout", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-16T00:00:00.000Z"));
    resetStoreBudgetBreachFingerprintsForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("does not let a 45 s per-query env override beat an 8 s operation deadline", async () => {
    // SERAI_SUPABASE_TIMEOUT_MS governs ONE select. The operation budget governs the whole
    // hydration, and it must win: otherwise raising the per-query timeout silently raises the
    // command's wall-clock latency past the deadline its caller asked for.
    vi.stubEnv("SERAI_SUPABASE_TIMEOUT_MS", "45000");
    const ctx = contextThatRejects(timeoutError("AbortError"), DEFAULT_BUDGET_MS);
    expect(ctx.effectiveQueryTimeoutMs).toBe(45_000);

    const controller = new AbortController();
    const startedAt = Date.now();
    const origin = registerOwnedStoreDeadlineSignal(
      controller.signal,
      "optional-hydration-budget",
      startedAt,
      DEFAULT_BUDGET_MS
    );
    controller.abort(new Error("budget expired"));

    let caught: unknown;
    try {
      await ctx.runWithActiveReadDeadline({
        signal: controller.signal,
        hydrationStartedAtMs: startedAt,
        optionalHydrationBudgetMs: DEFAULT_BUDGET_MS,
        abortOrigins: [origin]
      }, () => ctx.selectRows("documents", "*", (query) => query));
    } catch (error) {
      caught = error;
    }

    expect(storeDeadlineProvenance(caught)).toEqual({
      winner: "optional-hydration-budget",
      phase: "query",
      elapsedMs: 0,
      configuredDeadlineMs: DEFAULT_BUDGET_MS
    });
    const message = (caught as Error).message;
    expect(message).toContain("configured optional hydration budget 8000ms");
    expect(message).not.toContain("45000");
    expect(message).not.toContain("PRIVATE_TRANSPORT_DETAIL");
  });

  it("keeps a sibling cancellation distinguishable from the owner's timeout", async () => {
    // A cancelled sibling read must not be reported as "the budget expired": the two have
    // different remedies (retry vs. raise the deadline), and conflating them is how a cancellation
    // storm reads as a hub outage.
    vi.stubEnv("SERAI_SUPABASE_TIMEOUT_MS", "45000");
    const cancelledCtx = contextThatRejects(timeoutError("AbortError"), 37);
    const cancelled = new AbortController();
    cancelled.abort(new Error("PRIVATE_CALLER_REASON"));
    const startedAt = Date.now();

    let cancellation: unknown;
    try {
      await cancelledCtx.runWithActiveReadDeadline({
        signal: cancelled.signal,
        hydrationStartedAtMs: startedAt,
        optionalHydrationBudgetMs: DEFAULT_BUDGET_MS
      }, () => cancelledCtx.selectRows("runs", "*", (query) => query));
    } catch (error) {
      cancellation = error;
    }

    expect(storeDeadlineProvenance(cancellation)).toEqual({
      winner: "caller-cancellation",
      phase: "query",
      elapsedMs: 0
    });
    const cancellationMessage = (cancellation as Error).message;
    // No budget is claimed, because none expired — and the caller's private reason never leaks.
    expect(cancellationMessage).toContain("caller-cancellation");
    expect(cancellationMessage).not.toContain("optional hydration budget");
    expect(cancellationMessage).not.toContain("configured Supabase timeout budget");
    expect(cancellationMessage).not.toContain("PRIVATE_CALLER_REASON");
  });

  it("names the per-query timeout when the query genuinely is what expired", async () => {
    // The differential: with no operation deadline in play, the SAME machinery reports the query
    // timeout and its configured budget, so the two verdicts are told apart by provenance rather
    // than by prose.
    vi.stubEnv("SERAI_SUPABASE_TIMEOUT_MS", "1234");
    const ctx = contextThatRejects(timeoutError(), 1234);

    let caught: unknown;
    try {
      await ctx.selectRows("receipts", "*", (query) => query);
    } catch (error) {
      caught = error;
    }

    expect(storeDeadlineProvenance(caught)).toEqual({
      winner: "query-timeout",
      phase: "query",
      elapsedMs: 1234,
      configuredDeadlineMs: 1234
    });
    expect((caught as Error).message).toContain("configured Supabase timeout budget 1234ms");
  });
});
