import { afterEach, describe, expect, it, vi } from "vitest";
import { retryTransientRead } from "../src/supabase-store.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("retryTransientRead jitter", () => {
  const timeout = () => new Error("TimeoutError: The operation was aborted due to timeout");

  it("uses exact deterministic full-jitter increments for each retry", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const result = retryTransientRead(
      async () => {
        calls += 1;
        if (calls < 3) throw timeout();
        return "ok";
      },
      { retries: 2, baseMs: 100, random: () => 0.5 }
    );

    await vi.advanceTimersByTimeAsync(149);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(299);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe("ok");
    expect(calls).toBe(3);
  });

  it.each([
    ["lower bound", 0, 100],
    ["upper bound", 0.999_999, 199]
  ])("keeps the first retry at the %s", async (_label, random, expectedDelay) => {
    vi.useFakeTimers();
    let calls = 0;
    const result = retryTransientRead(
      async () => {
        calls += 1;
        if (calls === 1) throw timeout();
        return "ok";
      },
      { retries: 1, baseMs: 100, random: () => random }
    );

    await vi.advanceTimersByTimeAsync(expectedDelay - 1);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe("ok");
  });

  it("throws non-transient errors immediately without sleeping", async () => {
    vi.useFakeTimers();
    await expect(
      retryTransientRead(
        async () => {
          throw new Error("permission denied");
        },
        { retries: 3, baseMs: 100, random: () => 0.5 }
      )
    ).rejects.toThrow(/permission denied/);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("honors the aborted-refresh short circuit without sleeping", async () => {
    vi.useFakeTimers();
    await expect(
      retryTransientRead(
        async () => {
          throw timeout();
        },
        { retries: 3, baseMs: 100, isAborted: () => true, random: () => 0.5 }
      )
    ).rejects.toThrow(/aborted due to timeout/);
    expect(vi.getTimerCount()).toBe(0);
  });
});
