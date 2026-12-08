import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { SupabaseHubStore, supabaseKeyedTimeoutMs } from "../src/supabase-store.js";

type RecordedSignal = { table: string; single: boolean; signal: AbortSignal };

function makeSignalRecorder(options: { waitForSingleAbort?: boolean } = {}) {
  const signals: RecordedSignal[] = [];
  function makeBuilder(table: string) {
    let single = false;
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      order: () => builder,
      limit: () => builder,
      maybeSingle: () => {
        single = true;
        return builder;
      },
      abortSignal: (signal: AbortSignal) => {
        signals.push({ table, single, signal });
        return builder;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
        const signal = signals.at(-1)?.signal;
        const result = options.waitForSingleAbort && single && signal
          ? new Promise((resolve) => {
              const settle = () => resolve({ data: null, error: { message: "The operation was aborted due to timeout" } });
              if (signal.aborted) settle();
              else signal.addEventListener("abort", settle, { once: true });
            })
          : Promise.resolve({ data: single ? { id: "row-1" } : [], error: null });
        return result.then(onFulfilled, onRejected);
      }
    };
    return builder;
  }
  return {
    client: { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient,
    signals
  };
}

function makeStore(client: SupabaseClient) {
  return new SupabaseHubStore(createDemoDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client
  });
}

type TimeoutTestStore = {
  activeRefreshAbortSignal?: AbortSignal;
  selectMaybeSingleRow: (
    table: string,
    build: (query: any) => any,
    errorPrefix: string,
    retry?: { retries: number; baseMs: number }
  ) => Promise<Record<string, unknown> | null>;
  selectRows: (table: string, columns: string, build: (query: any) => any) => Promise<Record<string, unknown>[]>;
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("supabaseKeyedTimeoutMs", () => {
  it("defaults to 3000ms", () => {
    expect(supabaseKeyedTimeoutMs({} as NodeJS.ProcessEnv)).toBe(3_000);
  });

  it("honors a positive integer override", () => {
    expect(supabaseKeyedTimeoutMs({ SERAI_SUPABASE_KEYED_TIMEOUT_MS: "2750.9" } as NodeJS.ProcessEnv)).toBe(2_750);
  });

  it.each(["garbage", "0", "0.5", "-1", ""])("falls back for invalid input %j", (raw) => {
    expect(supabaseKeyedTimeoutMs({ SERAI_SUPABASE_KEYED_TIMEOUT_MS: raw } as NodeJS.ProcessEnv)).toBe(3_000);
  });
});

describe("SupabaseHubStore keyed timeout class", () => {
  it("aborts a maybeSingle lookup at the keyed timeout", async () => {
    vi.useFakeTimers();
    vi.stubEnv("SERAI_SUPABASE_KEYED_TIMEOUT_MS", "50");
    const recorder = makeSignalRecorder({ waitForSingleAbort: true });
    const store = makeStore(recorder.client) as unknown as TimeoutTestStore;

    const result = store.selectMaybeSingleRow(
      "workspaces",
      (query) => query.select("id").maybeSingle(),
      "workspace resolve failed",
      { retries: 0, baseMs: 0 }
    );
    const rejection = expect(result).rejects.toThrow(/workspace resolve failed:.*aborted due to timeout/i);
    await Promise.resolve();
    const signal = recorder.signals.at(-1)?.signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(49);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    await rejection;
  });

  it("composes the active-refresh abort with the keyed timeout", async () => {
    vi.useFakeTimers();
    vi.stubEnv("SERAI_SUPABASE_KEYED_TIMEOUT_MS", "1000");
    const recorder = makeSignalRecorder();
    const store = makeStore(recorder.client) as unknown as TimeoutTestStore;
    const refreshAbort = new AbortController();
    store.activeRefreshAbortSignal = refreshAbort.signal;

    await store.selectMaybeSingleRow("projects", (query) => query.select("id").maybeSingle(), "project resolve failed");
    const signal = recorder.signals.at(-1)?.signal;
    expect(signal?.aborted).toBe(false);
    refreshAbort.abort();
    expect(signal?.aborted).toBe(true);
  });

  it("leaves windowed/list reads on the active-refresh signal without a keyed timer", async () => {
    vi.useFakeTimers();
    vi.stubEnv("SERAI_SUPABASE_KEYED_TIMEOUT_MS", "50");
    const recorder = makeSignalRecorder();
    const store = makeStore(recorder.client) as unknown as TimeoutTestStore;
    const refreshAbort = new AbortController();
    store.activeRefreshAbortSignal = refreshAbort.signal;

    await store.selectRows("receipts", "*", (query) => query.limit(2_000));
    const record = recorder.signals.at(-1);
    expect(record?.single).toBe(false);
    expect(record?.signal).toBe(refreshAbort.signal);
    await vi.advanceTimersByTimeAsync(50);
    expect(record?.signal.aborted).toBe(false);
  });
});
