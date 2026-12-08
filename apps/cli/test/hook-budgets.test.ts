import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_AUTO_INVOKE_TIMEOUT_MS, effectiveAutoInvokeTimeoutMs } from "../src/harness-auto-invoke.js";
import { harnessEventByCommand } from "../src/harness-hook.js";
import {
  hookOverrunMetadata,
  hookOverrunStoreMode,
  armHookDeadline,
  armedHookDeadlineRemainingMs,
  awaitDeferredHookWork,
  capWaitToHookDeadline,
  GOVERNED_WAIT_DEADLINE_MARGIN_MS,
  GOVERNED_WAIT_FLOOR_MS,
  HOOK_BUDGET_ENV,
  HOOK_BUDGET_LEDGER_MAX_BYTES,
  LIFECYCLE_HYDRATION_FAILURE_LEDGER_MAX_BYTES,
  LIFECYCLE_HYDRATION_FAILURE_LEDGER_REL,
  HOOK_DEADLINE_FLOOR_MS,
  HOOK_DEFERRED_BACKSTOP_MARGIN_MS,
  HOOK_EVENT_BUDGETS,
  HOOK_STARTED_AT_ENV,
  hookBudgetEventForCommand,
  hookBudgetLedgerPath,
  hookDeadlineHoldsProcess,
  hookDeferredBackstopAtMs,
  hookProcessElapsedMs,
  markGovernedSideEffectStarted,
  raceHookDeadline,
  readHookBudgetExceeded,
  readLifecycleHydrationFailures,
  recordLifecycleHydrationFailure,
  recordHookBudgetExceeded,
  remainingHookBudgetMs,
  resetHookDeadlineStateForTests,
  resolveHookBudgetMs,
  settleDeferredHookWork,
  settleHookDeadline,
  takeHookProcessElapsedMs,
  type HookBudgetEvent,
  type HookDeadlineResult
} from "../src/hook-budgets.js";

afterEach(() => {
  resetHookDeadlineStateForTests();
});

const EVENTS = Object.keys(HOOK_EVENT_BUDGETS) as HookBudgetEvent[];

describe("HOOK_EVENT_BUDGETS", () => {
  it.each(EVENTS)("%s: the in-process deadline lands before the host timeout", (event) => {
    const budget = HOOK_EVENT_BUDGETS[event];
    expect(budget.internalMs).toBeGreaterThan(0);
    // The host kill is the backstop, never the first answer: at least half a second of headroom
    // for process start-up and the degraded write.
    expect(budget.harnessTimeoutSec * 1000 - budget.internalMs).toBeGreaterThanOrEqual(500);
    expect(budget.rationale.length).toBeGreaterThan(20);
  });

  it("never lets a prompt-blocking or advisory per-tool hook reach Claude's old 30 s prompt kill", () => {
    for (const event of ["UserPromptSubmit", "PreToolUse", "PostToolUse", "SessionStart"] as const) {
      expect(HOOK_EVENT_BUDGETS[event].internalMs).toBeLessThan(30_000);
    }
    for (const event of ["UserPromptSubmit", "PostToolUse", "SessionStart"] as const) {
      expect(HOOK_EVENT_BUDGETS[event].harnessTimeoutSec).toBeLessThanOrEqual(30);
    }
  });

  it("gives PreToolUse's host kill wide headroom, because it is the one binding outcome that fails open", () => {
    // Review F4: a host kill of PreToolUse falls back to the native permission flow; start-up
    // under fleet load or the tsx fallback must never let it land before the in-process ask.
    const budget = HOOK_EVENT_BUDGETS.PreToolUse;
    expect(budget.harnessTimeoutSec * 1000 - budget.internalMs).toBeGreaterThanOrEqual(30_000);
    expect(budget.harnessTimeoutSec).toBeLessThan(600);
  });

  it("sizes UserPromptSubmit from successful prompt runs, not the censored failure sample", () => {
    // Review F2: successful prompt runs in this repo are p50 5.7 s / p75 9.5 s (timed prompt to
    // injected context); 5 s failed open on 64% of them and dropped their hook records too.
    expect(HOOK_EVENT_BUDGETS.UserPromptSubmit.internalMs).toBeGreaterThanOrEqual(8_000);
    expect(HOOK_EVENT_BUDGETS.UserPromptSubmit.harnessTimeoutSec).toBe(15);
  });

  it("leaves Stop and PreCompact closeout room past the live Stop tail", () => {
    // Review F13: this repo's Stop runs reach 39.8 s before any new closeout work lands.
    for (const event of ["Stop", "PreCompact"] as const) {
      expect(HOOK_EVENT_BUDGETS[event].internalMs).toBeGreaterThanOrEqual(50_000);
      expect(HOOK_EVENT_BUDGETS[event].harnessTimeoutSec).toBe(60);
    }
  });

  it("holds the process open only for binding events", () => {
    expect(EVENTS.filter(hookDeadlineHoldsProcess).sort()).toEqual(["PermissionRequest", "PreToolUse"]);
  });

  it("keeps the binding gates off the fail-open policies", () => {
    expect(HOOK_EVENT_BUDGETS.PreToolUse.onTimeout).toBe("binding-posture");
    expect(HOOK_EVENT_BUDGETS.PermissionRequest.onTimeout).toBe("fail-closed");
    expect(HOOK_EVENT_BUDGETS.SessionStart.onTimeout).toBe("bootstrap-incomplete");
    const failOpen = EVENTS.filter((event) => HOOK_EVENT_BUDGETS[event].onTimeout === "fail-open");
    expect(failOpen).not.toContain("PreToolUse");
    expect(failOpen).not.toContain("PermissionRequest");
  });

  it("lets a binding gate's normal fleet-load tail finish instead of degrading it to an ask", () => {
    // Slowest live PreToolUse run in the operator's Claude Code transcripts, 09-18..09-24 (fleet
    // load): a deadline below it turns a correct allow into an internal-error ask.
    const LIVE_PRETOOL_TAIL_MS = 11_582;
    expect(HOOK_EVENT_BUDGETS.PreToolUse.internalMs).toBeGreaterThan(LIVE_PRETOOL_TAIL_MS);
    expect(HOOK_EVENT_BUDGETS.PermissionRequest.internalMs).toBeGreaterThan(LIVE_PRETOOL_TAIL_MS);
    // SessionStart: 8 of 37 live boots ran 12.6-26.4 s. The degraded boot hands the same work back
    // to the agent, so the deadline clears the 12-15 s band and only caps the outliers.
    const LIVE_SESSION_START_BAND_MS = 14_919;
    expect(HOOK_EVENT_BUDGETS.SessionStart.internalMs).toBeGreaterThan(LIVE_SESSION_START_BAND_MS);
  });

  it("keeps SessionEnd under Codex's hard 3 s SessionEnd cap", () => {
    expect(HOOK_EVENT_BUDGETS.SessionEnd.internalMs).toBeLessThan(3_000);
  });
});

describe("hookBudgetEventForCommand", () => {
  it("covers every harness hook command and the session-start bootstrap", () => {
    for (const command of Object.keys(harnessEventByCommand)) {
      expect(hookBudgetEventForCommand(command), command).toBeDefined();
    }
    expect(hookBudgetEventForCommand("session-start")).toBe("SessionStart");
    expect(hookBudgetEventForCommand("start")).toBe("SessionStart");
  });

  it("keeps Codex SessionEnd apart from Stop even though both record a Stop event", () => {
    expect(harnessEventByCommand["hook-session-end"]).toBe("Stop");
    expect(hookBudgetEventForCommand("hook-session-end")).toBe("SessionEnd");
    expect(hookBudgetEventForCommand("hook-stop")).toBe("Stop");
  });

  it.each(["", "doctor", "hook-", "constructor", "toString", "__proto__"])("returns undefined for %j", (command) => {
    expect(hookBudgetEventForCommand(command)).toBeUndefined();
  });
});

describe("resolveHookBudgetMs", () => {
  it("defaults to the table value", () => {
    expect(resolveHookBudgetMs("PreToolUse", {})).toBe(HOOK_EVENT_BUDGETS.PreToolUse.internalMs);
  });

  it("floors a positive override for every event", () => {
    const env = { [HOOK_BUDGET_ENV]: " 250.9 " };
    for (const event of EVENTS) expect(resolveHookBudgetMs(event, env)).toBe(250);
  });

  it.each(["", "   ", "0", "-5", "0.5", "abc", "NaN", "Infinity"])(
    "ignores the malformed override %j instead of disabling the deadline",
    (raw) => {
      expect(resolveHookBudgetMs("UserPromptSubmit", { [HOOK_BUDGET_ENV]: raw })).toBe(
        HOOK_EVENT_BUDGETS.UserPromptSubmit.internalMs
      );
    }
  );
});

describe("raceHookDeadline", () => {
  it("returns the work's value when it settles first", async () => {
    await expect(raceHookDeadline(Promise.resolve(7), 1_000)).resolves.toEqual({ kind: "done", value: 7 });
  });

  it("reports a timeout when the work outlives the budget", async () => {
    const never = new Promise<number>(() => undefined);
    await expect(raceHookDeadline(never, 5)).resolves.toEqual({ kind: "timeout", budgetMs: 5 });
  });

  it("propagates a rejection that lands before the deadline", async () => {
    await expect(raceHookDeadline(Promise.reject(new Error("store unavailable")), 1_000)).rejects.toThrow(/^store unavailable$/);
  });

  it("swallows a rejection that lands after the deadline (no unhandled rejection)", async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      const late = new Promise<number>((_, reject) => setTimeout(() => reject(new Error("late")), 20));
      await expect(raceHookDeadline(late, 1)).resolves.toMatchObject({ kind: "timeout" });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });
});

describe("hookProcessElapsedMs / remainingHookBudgetMs (review F4: count from process start)", () => {
  const NOW = 1_800_000_000_000;

  it("uses the process age when no launcher start time is passed", () => {
    expect(hookProcessElapsedMs({}, NOW, 1_234.5)).toBe(1_234.5);
  });

  it("uses the launcher's start time when it is older than this process", () => {
    expect(hookProcessElapsedMs({ [HOOK_STARTED_AT_ENV]: String(NOW - 3_000) }, NOW, 400)).toBe(3_000);
    // Never less than this process's own age.
    expect(hookProcessElapsedMs({ [HOOK_STARTED_AT_ENV]: String(NOW - 100) }, NOW, 400)).toBe(400);
  });

  it.each([
    ["a future start time", String(NOW + 5_000)],
    ["a leaked start time from a long-dead launcher", String(NOW - 11 * 60_000)],
    ["garbage", "soon"],
    ["zero", "0"],
    ["blank", ""]
  ])("ignores %s", (_label, raw) => {
    expect(hookProcessElapsedMs({ [HOOK_STARTED_AT_ENV]: raw }, NOW, 700)).toBe(700);
  });

  it("arms the budget minus start-up, never below the floor", () => {
    expect(remainingHookBudgetMs(20_000, 1_500)).toBe(18_500);
    expect(remainingHookBudgetMs(8_000, 7_999.4)).toBe(HOOK_DEADLINE_FLOOR_MS);
    expect(remainingHookBudgetMs(250, 5_000)).toBe(HOOK_DEADLINE_FLOOR_MS);
  });
});

describe("takeHookProcessElapsedMs (D2: the launcher start time is read once, then scrubbed)", () => {
  const NOW = 1_800_000_000_000;

  it("returns the same elapsed time as the pure reader and removes the start time from the env", () => {
    const env: NodeJS.ProcessEnv = { [HOOK_STARTED_AT_ENV]: String(NOW - 3_000), KEEP_ME: "1" };
    expect(takeHookProcessElapsedMs(env, NOW, 400)).toBe(hookProcessElapsedMs({ [HOOK_STARTED_AT_ENV]: String(NOW - 3_000) }, NOW, 400));
    expect(takeHookProcessElapsedMs({ [HOOK_STARTED_AT_ENV]: String(NOW - 3_000) }, NOW, 400)).toBe(3_000);
    // Descendants spawned with this env (auto-invoke, the detached daemon) no longer inherit it.
    expect(env[HOOK_STARTED_AT_ENV]).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(env, HOOK_STARTED_AT_ENV)).toBe(false);
    expect(env.KEEP_ME).toBe("1");
  });

  it.each([
    ["a stale start time", String(NOW - 11 * 60_000)],
    ["garbage", "soon"],
    ["blank", ""]
  ])("scrubs %s too, falling back to the process age", (_label, raw) => {
    const env: NodeJS.ProcessEnv = { [HOOK_STARTED_AT_ENV]: raw };
    expect(takeHookProcessElapsedMs(env, NOW, 700)).toBe(700);
    expect(env[HOOK_STARTED_AT_ENV]).toBeUndefined();
  });

  it("is a no-op on an env without a start time", () => {
    const env: NodeJS.ProcessEnv = { OTHER: "x" };
    expect(takeHookProcessElapsedMs(env, NOW, 120)).toBe(120);
    expect(env).toEqual({ OTHER: "x" });
  });

  it("leaves the pure reader pure", () => {
    const env: NodeJS.ProcessEnv = { [HOOK_STARTED_AT_ENV]: String(NOW - 1_000) };
    hookProcessElapsedMs(env, NOW, 10);
    expect(env[HOOK_STARTED_AT_ENV]).toBe(String(NOW - 1_000));
  });
});

describe("governed waits inside the hook deadline (review F1)", () => {
  it("leaves a wait unchanged when no hook deadline is armed (outside a hook fire)", () => {
    expect(armedHookDeadlineRemainingMs()).toBeUndefined();
    expect(capWaitToHookDeadline(30_000)).toBe(30_000);
    expect(effectiveAutoInvokeTimeoutMs({})).toBe(DEFAULT_AUTO_INVOKE_TIMEOUT_MS);
  });

  it("caps the default auto-invoke wait below the PreToolUse deadline, leaving render/persist margin", () => {
    // Without the cap the 30 s auto-invoke wait outlives the 20 s deadline, which then answers
    // "internal error; retry" while the governed call is still running.
    expect(DEFAULT_AUTO_INVOKE_TIMEOUT_MS).toBeGreaterThan(HOOK_EVENT_BUDGETS.PreToolUse.internalMs);
    const now = 1_000_000;
    armHookDeadline(HOOK_EVENT_BUDGETS.PreToolUse.internalMs, now);
    const capped = effectiveAutoInvokeTimeoutMs({}, now);
    expect(capped).toBe(HOOK_EVENT_BUDGETS.PreToolUse.internalMs - GOVERNED_WAIT_DEADLINE_MARGIN_MS);
    expect(capped + GOVERNED_WAIT_DEADLINE_MARGIN_MS).toBeLessThanOrEqual(HOOK_EVENT_BUDGETS.PreToolUse.internalMs);
    // An explicit shorter auto-invoke timeout still wins.
    expect(effectiveAutoInvokeTimeoutMs({ SERAI_AUTO_INVOKE_TIMEOUT_MS: "3000" }, now)).toBe(3_000);
  });

  it("never caps below the floor, even when the deadline is almost spent", () => {
    armHookDeadline(1_500, 0);
    expect(capWaitToHookDeadline(30_000, 1_000)).toBe(GOVERNED_WAIT_FLOOR_MS);
  });

  it("defers the deadline to the work once a governed side effect has started", async () => {
    markGovernedSideEffectStarted();
    const slow = new Promise<number>((resolve) => setTimeout(() => resolve(2), 60));
    await expect(raceHookDeadline(slow, 5)).resolves.toEqual({ kind: "done", value: 2 });
  });

  it("still times out when nothing governed started", async () => {
    const slow = new Promise<number>((resolve) => setTimeout(() => resolve(2), 60));
    await expect(raceHookDeadline(slow, 5, { holdProcess: true })).resolves.toEqual({ kind: "timeout", budgetMs: 5 });
  });
});

describe("settleHookDeadline (review F6: one decision per fire)", () => {
  it("finishes with the work's own exit code when it beat the deadline", () => {
    expect(settleHookDeadline({ kind: "done", value: 2 }, { emittedExitCode: 2 }, false)).toEqual({ kind: "finished", exitCode: 2 });
  });

  it.each([
    [0, "a PreToolUse allow already written, whose late degraded render would be an ask"],
    [2, "a Codex block already written, whose late degraded render would exit 1"],
    [1, "an internal error already written"]
  ])("keeps an emitted decision (exit %i: %s) and writes nothing else", (emittedExitCode) => {
    expect(settleHookDeadline({ kind: "timeout", budgetMs: 20_000 }, { emittedExitCode }, false)).toEqual({ kind: "keep-emitted", exitCode: emittedExitCode });
    // Even with a governed side effect in flight, the emitted answer stays the only one.
    expect(settleHookDeadline({ kind: "timeout", budgetMs: 20_000 }, { emittedExitCode }, true)).toEqual({ kind: "keep-emitted", exitCode: emittedExitCode });
  });

  it("waits for the work when a governed side effect started before the deadline answered", () => {
    expect(settleHookDeadline({ kind: "timeout", budgetMs: 20_000 }, {}, true)).toEqual({ kind: "await-work" });
  });

  it("renders the degraded deadline answer only for a fire that emitted and started nothing", () => {
    expect(settleHookDeadline({ kind: "timeout", budgetMs: 20_000 }, {}, false)).toEqual({ kind: "render-deadline" });
  });

  it("reads the process-wide governed mark by default", () => {
    expect(settleHookDeadline({ kind: "timeout", budgetMs: 1 }, {})).toEqual({ kind: "render-deadline" });
    markGovernedSideEffectStarted();
    expect(settleHookDeadline({ kind: "timeout", budgetMs: 1 }, {})).toEqual({ kind: "await-work" });
  });
});

describe("deferred deadline backstop (D1)", () => {
  const NOW = 1_800_000_000_000;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Track a promise's settlement without awaiting it, so a never-settling race reads "pending". */
  function track<T>(promise: Promise<T>): { result: T | "pending" } {
    const state: { result: T | "pending" } = { result: "pending" };
    void promise.then((value) => { state.result = value; });
    return state;
  }

  it("ends a deferred wait whose work never settles at the backstop instead of hanging", async () => {
    markGovernedSideEffectStarted();
    const never = new Promise<number>(() => undefined);
    const raced = track(raceHookDeadline(never, 5, { backstopAtMs: NOW + 100 }));

    await vi.advanceTimersByTimeAsync(5);
    // The deadline deferred to the governed side effect: still waiting.
    expect(raced.result).toBe("pending");
    await vi.advanceTimersByTimeAsync(94);
    expect(raced.result).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(raced.result).toEqual({ kind: "deferred-timeout", budgetMs: 5 });
  });

  it("returns the deferred work's own value when it lands before the backstop", async () => {
    markGovernedSideEffectStarted();
    const late = new Promise<number>((resolve) => setTimeout(() => resolve(2), 60));
    const raced = track(raceHookDeadline(late, 5, { backstopAtMs: NOW + 1_000 }));
    await vi.advanceTimersByTimeAsync(60);
    expect(raced.result).toEqual({ kind: "done", value: 2 });
  });

  it("keeps an already-emitted decision instead of deferring to the governed side effect", async () => {
    // The governed outcome is already in the emitted answer; waiting on post-decision maintenance
    // only risks the host kill that discards it.
    markGovernedSideEffectStarted();
    const never = new Promise<number>(() => undefined);
    const onDefer = vi.fn();
    const raced = track(raceHookDeadline(never, 5, { emitted: () => true, onDefer }));
    await vi.advanceTimersByTimeAsync(5);
    expect(raced.result).toEqual({ kind: "timeout", budgetMs: 5 });
    expect(onDefer).not.toHaveBeenCalled();
    expect(settleHookDeadline(raced.result as HookDeadlineResult<number>, { emittedExitCode: 2 })).toEqual({ kind: "keep-emitted", exitCode: 2 });
  });

  it("defers while nothing was emitted yet, and reports the deferral exactly once", async () => {
    markGovernedSideEffectStarted();
    const late = new Promise<number>((resolve) => setTimeout(() => resolve(0), 30));
    const onDefer = vi.fn();
    const raced = track(raceHookDeadline(late, 5, { emitted: () => false, onDefer, backstopAtMs: NOW + 1_000 }));
    await vi.advanceTimersByTimeAsync(30);
    expect(raced.result).toEqual({ kind: "done", value: 0 });
    expect(onDefer).toHaveBeenCalledTimes(1);
  });

  it("never reports a deferral for an ordinary timeout or a fast finish", async () => {
    const onDefer = vi.fn();
    const timedOut = track(raceHookDeadline(new Promise<number>(() => undefined), 5, { onDefer, backstopAtMs: NOW + 100 }));
    const fast = track(raceHookDeadline(Promise.resolve(1), 5, { onDefer, backstopAtMs: NOW + 100 }));
    await vi.advanceTimersByTimeAsync(5);
    expect(timedOut.result).toEqual({ kind: "timeout", budgetMs: 5 });
    expect(fast.result).toEqual({ kind: "done", value: 1 });
    expect(onDefer).not.toHaveBeenCalled();
  });

  it("propagates a deferred work's rejection", async () => {
    markGovernedSideEffectStarted();
    const failing = new Promise<number>((_, reject) => setTimeout(() => reject(new Error("flush failed")), 20));
    const raced = raceHookDeadline(failing, 5, { backstopAtMs: NOW + 1_000 });
    const assertion = expect(raced).rejects.toThrow(/^flush failed$/);
    await vi.advanceTimersByTimeAsync(20);
    await assertion;
  });
});

describe("awaitDeferredHookWork / settleDeferredHookWork (the entrypoints' await-work path)", () => {
  const NOW = 1_800_000_000_000;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("bounds the wait at the absolute backstop", async () => {
    let result: HookDeadlineResult<number> | "pending" = "pending";
    void awaitDeferredHookWork(new Promise<number>(() => undefined), 250, { backstopAtMs: NOW + 40 }).then((value) => { result = value; });
    await vi.advanceTimersByTimeAsync(39);
    expect(result).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toEqual({ kind: "deferred-timeout", budgetMs: 250 });
  });

  it("answers at once when the backstop already passed", async () => {
    let result: HookDeadlineResult<number> | "pending" = "pending";
    void awaitDeferredHookWork(new Promise<number>(() => undefined), 250, { backstopAtMs: NOW - 10 }).then((value) => { result = value; });
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toEqual({ kind: "deferred-timeout", budgetMs: 250 });
  });

  it("keeps the unbounded wait when no backstop is given", async () => {
    let result: HookDeadlineResult<number> | "pending" = "pending";
    void awaitDeferredHookWork(new Promise<number>((resolve) => setTimeout(() => resolve(3), 5_000)), 250).then((value) => { result = value; });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(result).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toEqual({ kind: "done", value: 3 });
  });

  it.each<[HookDeadlineResult<number>, { emittedExitCode?: number }, ReturnType<typeof settleDeferredHookWork>]>([
    [{ kind: "done", value: 2 }, {}, { kind: "finished", exitCode: 2 }],
    [{ kind: "done", value: 0 }, { emittedExitCode: 0 }, { kind: "finished", exitCode: 0 }],
    [{ kind: "deferred-timeout", budgetMs: 250 }, { emittedExitCode: 2 }, { kind: "keep-emitted", exitCode: 2 }],
    [{ kind: "deferred-timeout", budgetMs: 250 }, {}, { kind: "render-deadline" }],
    [{ kind: "timeout", budgetMs: 250 }, {}, { kind: "render-deadline" }]
  ])("settles %j with state %j as %j, never await-work", (raced, state, expected) => {
    expect(settleDeferredHookWork(raced, state)).toEqual(expected);
  });

  it("settles a deferred-timeout without sending it back to await-work, even with the governed mark set", () => {
    markGovernedSideEffectStarted();
    expect(settleHookDeadline({ kind: "deferred-timeout", budgetMs: 1 }, {})).toEqual({ kind: "render-deadline" });
    expect(settleHookDeadline({ kind: "deferred-timeout", budgetMs: 1 }, { emittedExitCode: 0 })).toEqual({ kind: "keep-emitted", exitCode: 0 });
  });
});

describe("hookDeferredBackstopAtMs", () => {
  const NOW = 1_800_000_000_000;

  it.each(EVENTS)("%s: answers before the host timeout, counted from process start", (event) => {
    const hostMs = HOOK_EVENT_BUDGETS[event].harnessTimeoutSec * 1000;
    expect(hookDeferredBackstopAtMs(event, 0, NOW)).toBe(NOW + hostMs - HOOK_DEFERRED_BACKSTOP_MARGIN_MS);
    expect(hookDeferredBackstopAtMs(event, 700, NOW)).toBe(NOW + hostMs - HOOK_DEFERRED_BACKSTOP_MARGIN_MS - 700);
    // Always strictly before the host kill.
    expect(hookDeferredBackstopAtMs(event, 0, NOW)).toBeLessThan(NOW + hostMs);
  });

  it("never schedules the backstop in the past", () => {
    expect(hookDeferredBackstopAtMs("PreToolUse", 10 * 60_000, NOW)).toBe(NOW);
  });

  it("leaves the governed tail room past the in-process deadline for every event whose host timeout allows it", () => {
    for (const event of EVENTS) {
      const budget = HOOK_EVENT_BUDGETS[event];
      if (budget.harnessTimeoutSec * 1000 - HOOK_DEFERRED_BACKSTOP_MARGIN_MS < budget.internalMs) continue;
      expect(hookDeferredBackstopAtMs(event, 0, NOW) - NOW, event).toBeGreaterThanOrEqual(budget.internalMs);
    }
    // The binding gates, where a deferral matters, always have that room.
    for (const event of ["PreToolUse", "PermissionRequest"] as const) {
      expect(hookDeferredBackstopAtMs(event, 0, NOW) - NOW).toBeGreaterThan(HOOK_EVENT_BUDGETS[event].internalMs);
    }
  });
});

describe("hookOverrunStoreMode", () => {
  it.each([
    ["mirror", "mirror"],
    ["supabase", "network"]
  ] as const)("%s is recorded as %s", (backendKind, mode) => {
    expect(hookOverrunStoreMode(backendKind)).toBe(mode);
  });

  // The slim hook bin's rule: a local store is neither the mirror nor the network fallback, so
  // `hub doctor` never counts its overruns as a cold mirror.
  it.each(["in-memory", "jsonl", "sqlite", "", "network", "MIRROR", undefined])("%s carries no store mode", (backendKind) => {
    expect(hookOverrunStoreMode(backendKind)).toBeUndefined();
  });
});

describe("hookOverrunMetadata", () => {
  it("keeps the full-CLI store mode and last completed phase together", () => {
    expect(hookOverrunMetadata("network", "hydrate")).toEqual({
      storeMode: "network",
      lastPhase: "hydrate"
    });
  });

  it("does not manufacture diagnostics before store selection or a phase boundary", () => {
    expect(hookOverrunMetadata(undefined, undefined)).toEqual({});
  });
});

describe("hook budget ledger", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "serai-hook-budget-ledger-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("round-trips entries and filters by time", () => {
    recordHookBudgetExceeded(home, { at: "2026-09-20T00:00:00.000Z", event: "UserPromptSubmit", command: "hook-prompt", surface: "claude-code", budgetMs: 5000 });
    recordHookBudgetExceeded(home, { at: "2026-09-24T00:00:00.000Z", event: "PreToolUse", command: "hook-pretool", surface: "codex", budgetMs: 10000 });
    expect(readHookBudgetExceeded(home).map((entry) => entry.event)).toEqual(["UserPromptSubmit", "PreToolUse"]);
    expect(readHookBudgetExceeded(home, Date.parse("2026-09-22T00:00:00.000Z"))).toEqual([
      { at: "2026-09-24T00:00:00.000Z", event: "PreToolUse", command: "hook-pretool", surface: "codex", budgetMs: 10000 }
    ]);
  });

  it("skips torn, foreign, and unknown-event lines", () => {
    recordHookBudgetExceeded(home, { at: "2026-09-24T00:00:00.000Z", event: "Stop", command: "hook-stop", budgetMs: 45000 });
    const path = hookBudgetLedgerPath(home);
    writeFileSync(path, `${readFileSync(path, "utf8")}{"at":"2026-09-24T01:00:00.000Z","event":"Nope"}\nnot json\n{"at":"bad","event":"Stop"}\n{"event":"Stop"}\n{"at":"2026-09-24T02:00`);
    expect(readHookBudgetExceeded(home).map((entry) => entry.event)).toEqual(["Stop"]);
  });

  it("writes the ledger owner-only", () => {
    recordHookBudgetExceeded(home, { at: "2026-09-24T00:00:00.000Z", event: "Stop", command: "hook-stop", budgetMs: 1 });
    expect(statSync(hookBudgetLedgerPath(home)).mode & 0o777).toBe(0o600);
  });

  it.each(["constructor", "toString", "__proto__", "hasOwnProperty"])("rejects the prototype key %j as an event", (event) => {
    const path = hookBudgetLedgerPath(home);
    recordHookBudgetExceeded(home, { at: "2026-09-24T00:00:00.000Z", event: "Stop", command: "hook-stop", budgetMs: 1 });
    writeFileSync(path, `${readFileSync(path, "utf8")}${JSON.stringify({ at: "2026-09-24T01:00:00.000Z", event, command: "x", budgetMs: 1 })}\n`);
    expect(readHookBudgetExceeded(home).map((entry) => entry.event)).toEqual(["Stop"]);
  });

  it("round-trips a deferred overrun and keeps the flag only when it is literally true", () => {
    recordHookBudgetExceeded(home, { at: "2026-09-24T00:00:00.000Z", event: "PreToolUse", command: "hook-pretool", surface: "codex", budgetMs: 20_000, deferred: true });
    const path = hookBudgetLedgerPath(home);
    writeFileSync(path, `${readFileSync(path, "utf8")}${JSON.stringify({ at: "2026-09-24T01:00:00.000Z", event: "Stop", command: "hook-stop", budgetMs: 1, deferred: "yes" })}\n`);
    expect(readHookBudgetExceeded(home)).toEqual([
      { at: "2026-09-24T00:00:00.000Z", event: "PreToolUse", command: "hook-pretool", surface: "codex", budgetMs: 20_000, deferred: true },
      { at: "2026-09-24T01:00:00.000Z", event: "Stop", command: "hook-stop", budgetMs: 1 }
    ]);
  });

  it("reads an absent ledger as empty", () => {
    expect(readHookBudgetExceeded(join(home, "missing"))).toEqual([]);
  });

  it("keeps the newest half once it outgrows its cap", () => {
    const big = "x".repeat(2_000);
    for (let index = 0; index < Math.ceil(HOOK_BUDGET_LEDGER_MAX_BYTES / 2_000) + 5; index += 1) {
      recordHookBudgetExceeded(home, { at: new Date(Date.UTC(2026, 8, 1, 0, 0, index)).toISOString(), event: "PostToolUse", command: big, budgetMs: index });
    }
    const size = readFileSync(hookBudgetLedgerPath(home), "utf8").length;
    expect(size).toBeLessThanOrEqual(HOOK_BUDGET_LEDGER_MAX_BYTES);
    const entries = readHookBudgetExceeded(home);
    expect(entries.length).toBeGreaterThan(0);
    // The newest record always survives the trim.
    expect(entries.at(-1)?.budgetMs).toBe(Math.ceil(HOOK_BUDGET_LEDGER_MAX_BYTES / 2_000) + 4);
    // The rotation goes through a temp file + rename: nothing is left behind, and the mode holds.
    expect(readdirSync(join(home, ".serai")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(statSync(hookBudgetLedgerPath(home)).mode & 0o777).toBe(0o600);
    expect(existsSync(hookBudgetLedgerPath(home))).toBe(true);
  });

  it("keeps the lifecycle hydration-failure ledger under its cap, newest entry last, mode 0600", () => {
    const big = "x".repeat(2_000);
    const total = Math.ceil(LIFECYCLE_HYDRATION_FAILURE_LEDGER_MAX_BYTES / 2_000) + 5;
    for (let index = 0; index < total; index += 1) {
      recordLifecycleHydrationFailure(home, { at: new Date(Date.UTC(2026, 8, 1, 0, 0, index)).toISOString(), event: "Stop", command: big, surface: `s${index}` });
    }
    const path = join(home, LIFECYCLE_HYDRATION_FAILURE_LEDGER_REL);
    expect(readFileSync(path, "utf8").length).toBeLessThanOrEqual(LIFECYCLE_HYDRATION_FAILURE_LEDGER_MAX_BYTES);
    const entries = readLifecycleHydrationFailures(home);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.at(-1)?.surface).toBe(`s${total - 1}`);
    expect(readdirSync(join(home, ".serai")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("never throws when the hydration-failure ledger cannot be written", () => {
    // A regular file where the .serai directory should be makes every write fail.
    writeFileSync(join(home, ".serai"), "not a directory");
    expect(() => recordLifecycleHydrationFailure(home, { at: "2026-09-24T01:00:00.000Z", event: "Stop" })).not.toThrow();
    expect(readLifecycleHydrationFailures(home)).toEqual([]);
  });

  it("rotates through a staging name no other hook process with this process id can share", () => {
    mkdirSync(join(home, ".serai"), { recursive: true });
    // The name the rotation used to stage under: one per process id.
    const pidOnlyStaging = `${hookBudgetLedgerPath(home)}.${process.pid}.tmp`;
    writeFileSync(pidOnlyStaging, "another hook's staging bytes");
    const big = "x".repeat(2_000);
    const total = Math.ceil(HOOK_BUDGET_LEDGER_MAX_BYTES / 2_000) + 5;
    for (let index = 0; index < total; index += 1) {
      recordHookBudgetExceeded(home, { at: new Date(Date.UTC(2026, 8, 1, 0, 0, index)).toISOString(), event: "PostToolUse", command: big, budgetMs: index });
    }

    expect(readFileSync(pidOnlyStaging, "utf8")).toBe("another hook's staging bytes");
    // The ledger was rotated (it is under its cap) and still ends with the newest record.
    expect(readFileSync(hookBudgetLedgerPath(home), "utf8").length).toBeLessThanOrEqual(HOOK_BUDGET_LEDGER_MAX_BYTES);
    expect(readHookBudgetExceeded(home).at(-1)?.budgetMs).toBe(total - 1);
    expect(readdirSync(join(home, ".serai")).filter((name) => name.endsWith(".tmp")))
      .toEqual([`hook-budget-exceeded.jsonl.${process.pid}.tmp`]);
  });

  it("never throws when the home cannot be written", () => {
    const fileAsHome = join(home, "file");
    writeFileSync(fileAsHome, "not a directory");
    expect(() => recordHookBudgetExceeded(fileAsHome, { at: new Date().toISOString(), event: "Stop", command: "hook-stop", budgetMs: 1 })).not.toThrow();
  });
});
