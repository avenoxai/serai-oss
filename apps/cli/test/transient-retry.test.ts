import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isDelegationTransientRetryError,
  MAX_CONSECUTIVE_WATCH_TICK_FAILURES,
  shouldSkipWatchTickFailure,
  withDelegationTransientRetry
} from "../src/handlers/delegation.js";
import {
  POLL_REFRESH_HYDRATION_OPTIONS,
  capSessionStartSupabaseTimeout,
  sessionStartSupabaseTimeoutCapMs
} from "../src/runtime-store.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("isDelegationTransientRetryError (full transient taxonomy, 2026-07-10 fleet-load burst)", () => {
  it.each([
    ["hub hydration envelope", "store_hydration_failed: run_events select failed"],
    ["workspace resolve timeout", "workspace resolve failed: TimeoutError: The operation was aborted due to timeout"],
    ["project resolve timeout", "project resolve failed: TimeoutError: The operation was aborted due to timeout"],
    ["bare TimeoutError", new Error("TimeoutError: The operation was aborted due to timeout")],
    ["statement timeout", "canceling statement due to statement timeout"],
    ["abort", "The operation was aborted"],
    ["fetch failure", "fetch failed"],
    ["connection reset", "ECONNRESET"],
    ["service unavailable", "503 Service Unavailable"],
    ["pool pressure", "too many connections"],
    ["object with message", { message: "socket hang up" }]
  ])("classifies %s as transient", (_name, error) => {
    expect(isDelegationTransientRetryError(error)).toBe(true);
  });

  it.each([
    ["permission", "permission denied for table workflow_tasks"],
    ["missing column", "column tool_call_receipts.created_at does not exist"],
    ["separation of duties", "A distinct seat must answer"],
    ["empty", ""],
    ["null", null],
    ["undefined", undefined]
  ])("classifies %s as NOT transient", (_name, error) => {
    expect(isDelegationTransientRetryError(error)).toBe(false);
  });
});

describe("shouldSkipWatchTickFailure (a watch outlives a burst, never watches blind forever)", () => {
  const transient = new Error("store_hydration_failed: run_events select failed: TimeoutError");

  it("skips a transient tick failure under the cap", () => {
    expect(shouldSkipWatchTickFailure(transient, 1, {})).toBe(true);
    expect(shouldSkipWatchTickFailure(transient, MAX_CONSECUTIVE_WATCH_TICK_FAILURES - 1, {})).toBe(true);
  });

  it("propagates once the consecutive-failure cap is reached (a genuinely-down hub stays honest)", () => {
    expect(shouldSkipWatchTickFailure(transient, MAX_CONSECUTIVE_WATCH_TICK_FAILURES, {})).toBe(false);
  });

  it("propagates non-transient errors immediately", () => {
    expect(shouldSkipWatchTickFailure(new Error("permission denied"), 1, {})).toBe(false);
  });

  it("honors --noRetry fail-fast", () => {
    expect(shouldSkipWatchTickFailure(transient, 1, { noRetry: true })).toBe(false);
  });
});

describe("withDelegationTransientRetry", () => {
  it("retries transient failures and returns the eventual success", async () => {
    vi.stubEnv("SERAI_DELEGATION_RETRY_BACKOFF_MS", "0");
    let attempts = 0;
    const result = await withDelegationTransientRetry(async () => {
      attempts += 1;
      if (attempts < 3) throw new Error("workspace resolve failed: TimeoutError: The operation was aborted due to timeout");
      return "ok";
    }, { onRetry: () => undefined });
    expect(result).toBe("ok");
    expect(attempts).toBe(3);
  });

  it("throws immediately on a non-transient failure", async () => {
    vi.stubEnv("SERAI_DELEGATION_RETRY_BACKOFF_MS", "0");
    let attempts = 0;
    await expect(
      withDelegationTransientRetry(async () => {
        attempts += 1;
        throw new Error("A distinct seat must answer");
      }, { onRetry: () => undefined })
    ).rejects.toThrow(/distinct seat/);
    expect(attempts).toBe(1);
  });

  it("exhausts its attempts and rethrows the last transient error", async () => {
    vi.stubEnv("SERAI_DELEGATION_RETRY_BACKOFF_MS", "0");
    let attempts = 0;
    await expect(
      withDelegationTransientRetry(async () => {
        attempts += 1;
        throw new Error("store_hydration_failed: still saturated");
      }, { attempts: 2, onRetry: () => undefined })
    ).rejects.toThrow(/still saturated/);
    expect(attempts).toBe(2);
  });

  it("uses exact deterministic full-jitter increments for each retry", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const result = withDelegationTransientRetry(async () => {
      attempts += 1;
      if (attempts < 3) throw new Error("store_hydration_failed: saturated");
      return "ok";
    }, { attempts: 3, backoffMs: 100, random: () => 0.5, onRetry: () => undefined });

    await vi.advanceTimersByTimeAsync(149);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(299);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe("ok");
  });

  it.each([
    ["lower bound", 0, 100],
    ["upper bound", 0.999_999, 199]
  ])("keeps delegation jitter at the %s", async (_label, random, expectedDelay) => {
    vi.useFakeTimers();
    let attempts = 0;
    const result = withDelegationTransientRetry(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("store_hydration_failed: saturated");
      return "ok";
    }, { attempts: 2, backoffMs: 100, random: () => random, onRetry: () => undefined });

    await vi.advanceTimersByTimeAsync(expectedDelay - 1);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe("ok");
  });

  it("does not sleep after a non-transient delegation failure", async () => {
    vi.useFakeTimers();
    await expect(
      withDelegationTransientRetry(
        async () => {
          throw new Error("A distinct seat must answer");
        },
        { attempts: 3, backoffMs: 100, random: () => 0.5, onRetry: () => undefined }
      )
    ).rejects.toThrow(/distinct seat/);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("POLL_REFRESH_HYDRATION_OPTIONS (per-tick watch refresh degrades instead of dying)", () => {
  it("scopes the tick to the execution facet with a degrade contract and no hard-required facets", () => {
    expect(POLL_REFRESH_HYDRATION_OPTIONS.sections).toEqual(["execution"]);
    expect(POLL_REFRESH_HYDRATION_OPTIONS.degradeOnError).toBe(true);
    expect("requiredSections" in POLL_REFRESH_HYDRATION_OPTIONS).toBe(false);
  });
});

describe("sessionStartSupabaseTimeoutCapMs", () => {
  it("defaults to a 4000ms cap", () => {
    expect(sessionStartSupabaseTimeoutCapMs({} as NodeJS.ProcessEnv)).toBe(4_000);
  });

  it("preserves a positive environment override", () => {
    expect(sessionStartSupabaseTimeoutCapMs({ SERAI_SESSION_START_SUPABASE_TIMEOUT_MS: "5250.8" } as NodeJS.ProcessEnv)).toBe(5_250);
  });

  it.each(["garbage", "0", "-1", ""])("falls back for invalid input %j", (raw) => {
    expect(sessionStartSupabaseTimeoutCapMs({ SERAI_SESSION_START_SUPABASE_TIMEOUT_MS: raw } as NodeJS.ProcessEnv)).toBe(4_000);
  });
});

describe("capSessionStartSupabaseTimeout", () => {
  it.each([
    [["start", "--json"], "4000"],
    [["session-start", "--json"], "4000"],
    [["memory", "add", "--text", "start"], "9000"],
    [["fleet", "remote", "--", "start"], "9000"]
  ] as const)("classifies only the command-position token in %j", (argv, expected) => {
    const env = { SERAI_SUPABASE_TIMEOUT_MS: "9000" } as NodeJS.ProcessEnv;

    capSessionStartSupabaseTimeout(argv, env);

    expect(env.SERAI_SUPABASE_TIMEOUT_MS).toBe(expected);
  });

  // Maintainer follow-up to #479: the argv shapes the classifier must not be fooled by.
  it.each([
    ["repeated flags after the command", ["session-start", "--surface", "codex", "--surface", "claude-code", "--json", "--json"], "4000"],
    ["a flag=value form after the command", ["start", "--surface=codex"], "4000"],
    ["a repeated flag whose values are both verbs", ["memory", "add", "--text", "start", "--text", "session-start"], "9000"],
    ["a verb as a flag=value", ["memory", "add", "--text=session-start"], "9000"],
    ["a verb after a bare -- behind another command", ["fleet", "remote", "--", "session-start", "--json"], "9000"],
    ["a verb as a positional operand", ["skill", "get", "start"], "9000"],
    ["a verb-like value of a flag placed before the command", ["--text", "start", "memory", "add"], "9000"],
    ["no arguments at all", [], "9000"]
  ] as const)("handles %s", (_label, argv, expected) => {
    const env = { SERAI_SUPABASE_TIMEOUT_MS: "9000" } as NodeJS.ProcessEnv;

    capSessionStartSupabaseTimeout(argv, env);

    expect(env.SERAI_SUPABASE_TIMEOUT_MS).toBe(expected);
  });

  // Which flags take a value is not knowable here, so a command behind leading flags is not
  // guessed at: `--text start memory add` and `--json start` look the same. Such a run only misses
  // the SessionStart optimisation (the cap and the warm mirror); it is never put on a mirror or a
  // short timeout that belongs to another command. Hook installs and docs put the command first.
  it.each([
    [["--json", "session-start"]],
    [["--surface", "codex", "start"]],
    [["--", "start"]]
  ] as const)("leaves a command behind leading flags unclassified: %j", (argv) => {
    const env = { SERAI_SUPABASE_TIMEOUT_MS: "9000" } as NodeJS.ProcessEnv;

    capSessionStartSupabaseTimeout(argv, env);

    expect(env.SERAI_SUPABASE_TIMEOUT_MS).toBe("9000");
  });

  it.each([
    ["keeps a configured timeout already under the cap", "2000", "2000"],
    ["lowers a timeout above the cap", "60000", "4000"],
    ["replaces a blank timeout", "", "4000"],
    ["replaces a non-numeric timeout", "soon", "4000"],
    ["replaces a non-positive timeout", "0", "4000"]
  ])("%s", (_label, configured, expected) => {
    const env = { SERAI_SUPABASE_TIMEOUT_MS: configured } as NodeJS.ProcessEnv;

    capSessionStartSupabaseTimeout(["session-start", "--json"], env);

    expect(env.SERAI_SUPABASE_TIMEOUT_MS).toBe(expected);
  });

  it("reads the cap from the injected env and never writes process.env", () => {
    vi.stubEnv("SERAI_SUPABASE_TIMEOUT_MS", "7777");
    const env = { SERAI_SESSION_START_SUPABASE_TIMEOUT_MS: "1500" } as NodeJS.ProcessEnv;

    capSessionStartSupabaseTimeout(["session-start"], env);

    expect(env.SERAI_SUPABASE_TIMEOUT_MS).toBe("1500");
    expect(process.env.SERAI_SUPABASE_TIMEOUT_MS).toBe("7777");
  });
});
