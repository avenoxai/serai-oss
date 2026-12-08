import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SKILL_SYNC_BUDGET_MS,
  renderSkillsSyncSummary,
  skillSyncBudgetMs,
  withSkillSyncBudget,
  type SkillsSyncSummary
} from "../src/harness-session-start.js";
import { renderSessionStartSkillsState } from "../src/harness-hook.js";

// W1-C (DESIGN §12 N7). SessionStart's skill pull had NO time budget: `session-start` and
// `hook-start` are excluded from READ_HYDRATION_BUDGET_CLI_COMMANDS, so a slow hub held the boot
// open. `SERAI_SKILL_SYNC_BUDGET_MS` (default 1,500; `0` disables) caps it and fails OPEN — the
// injection says the sync deferred and the sync daemon's watcher picks the work up.

const CONVERGED: SkillsSyncSummary = {
  pushed: 2,
  pulled: 1,
  conflicts: 0,
  secretsExtracted: 0,
  conflictSlugs: []
};

afterEach(() => {
  vi.useRealTimers();
});

describe("skillSyncBudgetMs", () => {
  it.each([
    [undefined, DEFAULT_SKILL_SYNC_BUDGET_MS],
    ["", DEFAULT_SKILL_SYNC_BUDGET_MS],
    ["   ", DEFAULT_SKILL_SYNC_BUDGET_MS],
    ["0", 0],
    ["250", 250],
    ["2500.9", 2500],
    // A sub-millisecond budget is "as tight as possible", never a silent opt-out (review MINOR-4).
    ["0.4", 1],
    ["-1", DEFAULT_SKILL_SYNC_BUDGET_MS],
    ["soon", DEFAULT_SKILL_SYNC_BUDGET_MS]
  ])("resolves SERAI_SKILL_SYNC_BUDGET_MS=%s to %s", (raw, expected) => {
    const env = raw === undefined ? {} : { SERAI_SKILL_SYNC_BUDGET_MS: raw };
    expect(skillSyncBudgetMs(env as NodeJS.ProcessEnv)).toBe(expected);
  });

  it("defaults to 1,500ms", () => {
    expect(DEFAULT_SKILL_SYNC_BUDGET_MS).toBe(1_500);
  });
});

describe("withSkillSyncBudget", () => {
  it("returns the real summary when the sync beats the budget", async () => {
    const summary = await withSkillSyncBudget(async () => CONVERGED, 1_500);
    expect(summary).toEqual(CONVERGED);
    expect(summary.deferred).toBeUndefined();
  });

  it("returns within the budget when the pull stalls past it, and leaves the work running", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T10:00:00.000Z"));
    let settled = false;
    const pending = withSkillSyncBudget(
      () =>
        new Promise<SkillsSyncSummary>((resolve) => {
          setTimeout(() => {
            settled = true;
            resolve(CONVERGED);
          }, 60_000);
        }),
      1_500
    );

    await vi.advanceTimersByTimeAsync(1_499);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(pending).resolves.toEqual({
      pushed: 0,
      pulled: 0,
      conflicts: 0,
      secretsExtracted: 0,
      conflictSlugs: [],
      deferred: { reason: "timeout", budgetMs: 1_500 }
    });
    // Fail-open, not fail-closed: the in-flight sync was abandoned by the caller, not cancelled.
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(true);
  });

  it("returns at the budget even when the pull NEVER resolves", async () => {
    // Review MAJOR-4's explicit ask: not "resolves late", but never. SessionStart must still be
    // released at the budget, and the helper must not be what holds the process open afterwards.
    vi.useFakeTimers();
    let aborted = false;
    const pending = withSkillSyncBudget(
      (signal) =>
        new Promise<SkillsSyncSummary>(() => {
          signal.addEventListener("abort", () => {
            aborted = true;
          });
        }),
      1_500
    );

    await vi.advanceTimersByTimeAsync(1_500);

    await expect(pending).resolves.toMatchObject({ deferred: { reason: "timeout", budgetMs: 1_500 } });
    // The signal fires BEFORE the caller is released, so a runner sitting at a phase boundary has
    // already been told to stop by the time SessionStart continues.
    expect(aborted).toBe(true);
    // Nothing left armed by the helper: its deadline timer is cleared on settle.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts the signal so a multi-phase pull refuses to start its next round-trip", async () => {
    vi.useFakeTimers();
    const phases: string[] = [];
    const pending = withSkillSyncBudget(async (signal) => {
      phases.push("push");
      await new Promise((resolve) => setTimeout(resolve, 5_000)); // the push outlives the budget
      if (signal.aborted) return { pushed: 0, pulled: 0, conflicts: 0, secretsExtracted: 0, conflictSlugs: [] };
      phases.push("pull");
      return CONVERGED;
    }, 1_000);

    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toMatchObject({ deferred: { reason: "timeout", budgetMs: 1_000 } });

    await vi.advanceTimersByTimeAsync(5_000);
    // The second round-trip was never spent — the half of the work this layer can cancel.
    expect(phases).toEqual(["push"]);
  });

  it("never starts the pull when the budget is 0", async () => {
    let started = 0;
    const summary = await withSkillSyncBudget(async () => {
      started += 1;
      return CONVERGED;
    }, 0);

    expect(started).toBe(0);
    expect(summary.deferred).toEqual({ reason: "disabled", budgetMs: 0 });
  });

  it("does not turn a post-deadline rejection into an unhandled rejection", async () => {
    vi.useFakeTimers();
    let rejected = false;
    const pending = withSkillSyncBudget(
      () =>
        new Promise<SkillsSyncSummary>((_resolve, reject) => {
          setTimeout(() => {
            rejected = true;
            reject(new Error("hub unreachable"));
          }, 5_000);
        }),
      100
    );
    await vi.advanceTimersByTimeAsync(100);
    await expect(pending).resolves.toMatchObject({ deferred: { reason: "timeout", budgetMs: 100 } });

    // The abandoned pull really does reject afterwards; vitest fails this test if that rejection
    // escapes unhandled, which on the hook path would take the process down after a fail-open.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rejected).toBe(true);
  });

  it("propagates a sync failure that happens inside the budget instead of masking it as deferred", async () => {
    await expect(withSkillSyncBudget(async () => {
      throw new Error("hub unreachable");
    }, 1_500)).rejects.toThrow(/hub unreachable/);
  });
});

describe("renderSkillsSyncSummary — deferral", () => {
  it("names the budget and the cause, and points at the daemon", () => {
    const line = renderSkillsSyncSummary({
      ...CONVERGED,
      pushed: 0,
      pulled: 0,
      deferred: { reason: "timeout", budgetMs: 1_500 }
    });

    expect(line).toContain("deferred (budget 1500ms, timeout)");
    expect(line).toContain("sync daemon");
    // A deferral must never render as counts from a sync that did not run.
    expect(line).not.toContain("pushed");
  });

  it("keeps the converged rendering untouched when nothing deferred", () => {
    expect(renderSkillsSyncSummary(CONVERGED)).toBe(
      "skills sync: pushed 2, pulled 1, conflicts 0, secretsExtracted 0"
    );
  });
});

describe("renderSessionStartSkillsState — hub-owned deferral clause", () => {
  it("reports the deferral through the existing state sentence", () => {
    const line = renderSessionStartSkillsState({
      hubOwnedSync: {
        pushed: 0,
        pulled: 0,
        conflicts: 0,
        deferred: { reason: "timeout", budgetMs: 1_500 }
      }
    });

    expect(line).toContain("skills: sync deferred (budget)");
    expect(line).toContain("hub sync-skills");
  });

  it("outranks conflict counts from a sync that never completed", () => {
    const line = renderSessionStartSkillsState({
      hubOwnedSync: {
        pushed: 0,
        pulled: 0,
        conflicts: 3,
        conflictSlugs: ["alpha", "beta", "gamma"],
        deferred: { reason: "disabled", budgetMs: 0 }
      }
    });

    expect(line).toContain("skills: sync deferred (budget)");
    expect(line).not.toContain("conflict");
  });

  it("leaves a completed hub-owned sync rendering exactly as before", () => {
    expect(
      renderSessionStartSkillsState({ hubOwnedSync: { pushed: 1, pulled: 2, conflicts: 0 } })
    ).toBeUndefined();
    expect(
      renderSessionStartSkillsState({ hubOwnedSync: { pushed: 0, pulled: 0, conflicts: 1, conflictSlugs: ["alpha"] } })
    ).toContain("1 hub-owned sync conflict (alpha)");
  });
});
