import { createDemoDataset, InMemoryHubStore } from "@serai/core";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { parseHarnessHookPayload } from "../src/harness-hook.js";
import {
  HOOK_HYDRATION_DEADLINE_MARGIN_MS,
  HOOK_HYDRATION_MAX_BUDGET_MS,
  hookHydrationDeadline,
  resolveHarnessHookOutput,
  type HookStore
} from "../src/harness-hook-core.js";
import { armHookDeadline, HOOK_EVENT_BUDGETS, readLifecycleHydrationFailures, resetHookDeadlineStateForTests, type HookBudgetEvent } from "../src/hook-budgets.js";

const HOME = mkdtempSync(join(tmpdir(), "serai-lifecycle-degraded-"));
afterAll(() => rmSync(HOME, { recursive: true, force: true }));

const FLAGS = {
  surface: "codex",
  workspace: "ws_demo",
  project: "proj_serai",
  actor: "agent_codex",
  homeDir: HOME
} as const;

function freshStore(): HookStore {
  return new InMemoryHubStore(createDemoDataset()) as HookStore;
}

async function dispatch(
  store: HookStore,
  command: "hook-start" | "hook-stop",
  hydrated: boolean
) {
  return resolveHarnessHookOutput(store, {
    command,
    surface: "codex",
    scope: {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      hydrated
    },
    payload: parseHarnessHookPayload(JSON.stringify({ session_id: "sess_lifecycle_degraded" })),
    flags: FLAGS
  });
}

describe("lifecycle hydration degradation", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetHookDeadlineStateForTests();
    delete process.env.SERAI_TEST_LIFECYCLE_SECRET;
    rmSync(HOME, { recursive: true, force: true });
    mkdirSync(HOME, { recursive: true });
  });

  it("bounds a cold lifecycle hydrate by the armed hook deadline and keeps last-known-good data", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-04T12:00:00.000Z"));
    const store = freshStore();
    const knownWorkspaceId = store.snapshot().workspaces[0]?.id;
    const budgets: Array<number | undefined> = [];
    store.refresh = async (_input, options?: { hydrationBudgetMs?: number }) => {
      budgets.push(options?.hydrationBudgetMs);
      await new Promise<void>((_resolve, reject) => {
        setTimeout(() => reject(new Error("synthetic slow refresh")), options?.hydrationBudgetMs ?? 60_000);
      });
    };
    const deadlineMs = 2_000;
    armHookDeadline(deadlineMs);

    const pending = dispatch(store, "hook-stop", false);
    await vi.advanceTimersByTimeAsync(deadlineMs - HOOK_HYDRATION_DEADLINE_MARGIN_MS);
    const out = await pending;

    expect(budgets).toEqual([deadlineMs - HOOK_HYDRATION_DEADLINE_MARGIN_MS]);
    expect(JSON.parse(out.stdout)).toMatchObject({ degraded: true, reason: "hydration-failure" });
    expect(store.snapshot().workspaces[0]?.id).toBe(knownWorkspaceId);
    expect(store.snapshot().hookEvents).toContainEqual(expect.objectContaining({
      eventName: "Stop",
      metadata: expect.objectContaining({ degraded: true, reason: "hydration-failure" })
    }));
  });

  it("leaves legacy hydrate timing unchanged when no hook deadline is armed", async () => {
    vi.useFakeTimers();
    const store = freshStore();
    const budgets: Array<number | undefined> = [];
    store.refresh = async (_input, options?: { hydrationBudgetMs?: number }) => {
      budgets.push(options?.hydrationBudgetMs);
    };

    const out = await dispatch(store, "hook-stop", false);

    expect(out.exitCode).toBe(0);
    expect(budgets).toEqual([undefined]);
    expect(out.stdout).not.toContain('"degraded":true');
  });

  it("degrades without refreshing at the exact safety-margin boundary", async () => {
    vi.useFakeTimers();
    const store = freshStore();
    const refresh = vi.fn();
    store.refresh = refresh;
    armHookDeadline(HOOK_HYDRATION_DEADLINE_MARGIN_MS);

    const out = await dispatch(store, "hook-stop", false);

    expect(refresh).not.toHaveBeenCalled();
    expect(JSON.parse(out.stdout)).toMatchObject({ degraded: true, reason: "hydration-failure" });
  });

  it("caps a corrupted oversized armed deadline at Node's timer ceiling", async () => {
    vi.useFakeTimers();
    const store = freshStore();
    let hydrationBudgetMs: number | undefined;
    store.refresh = async (_input, options?: { hydrationBudgetMs?: number }) => {
      hydrationBudgetMs = options?.hydrationBudgetMs;
    };
    armHookDeadline(HOOK_HYDRATION_MAX_BUDGET_MS + HOOK_HYDRATION_DEADLINE_MARGIN_MS + 1);

    await dispatch(store, "hook-stop", false);

    expect(hydrationBudgetMs).toBe(HOOK_HYDRATION_MAX_BUDGET_MS);
  });

  // Maintainer follow-up: the deadline bound is for fail-open events only. A binding gate whose
  // hydrate is cut short would leave the deadline's internal-error ask/deny and land on the outage
  // classifier instead, which may answer a cached or native tool with an allow.
  it.each(Object.keys(HOOK_EVENT_BUDGETS) as HookBudgetEvent[])("bounds the %s hydrate only when its deadline answer is fail-open", (event) => {
    expect(hookHydrationDeadline(event)).toBe(HOOK_EVENT_BUDGETS[event].onTimeout === "fail-open" ? "bounded" : "unbounded");
  });

  it.each(["PreToolUse", "PermissionRequest", "SessionStart", "NoSuchEvent", "toString", undefined])(
    "never bounds the hydrate of %s",
    (event) => {
      expect(hookHydrationDeadline(event)).toBe("unbounded");
    }
  );

  it("keeps the PreToolUse hydrate unbounded and unskipped under an exhausted hook deadline", async () => {
    const ambientEnforcement = process.env.SERAI_ENFORCEMENT;
    delete process.env.SERAI_ENFORCEMENT;
    onTestFinished(() => {
      if (ambientEnforcement === undefined) delete process.env.SERAI_ENFORCEMENT;
      else process.env.SERAI_ENFORCEMENT = ambientEnforcement;
    });
    const pretool = async (arm: boolean) => {
      resetHookDeadlineStateForTests();
      const store = freshStore();
      const budgets: Array<number | undefined> = [];
      store.refresh = async (_input, options?: { hydrationBudgetMs?: number }) => {
        budgets.push(options?.hydrationBudgetMs);
      };
      // Inside the safety margin: a fail-open event would skip its refresh here.
      if (arm) armHookDeadline(HOOK_HYDRATION_DEADLINE_MARGIN_MS);
      const out = await resolveHarnessHookOutput(store, {
        command: "hook-pretool",
        surface: "codex",
        scope: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", hydrated: false },
        payload: parseHarnessHookPayload(JSON.stringify({
          session_id: "sess_pretool_deadline", tool_name: "mcp__codex_apps__sites_search_sites", tool_input: { query: "site" }
        })),
        flags: FLAGS
      });
      const decision = JSON.parse(out.stdout || "{}") as { decision?: string };
      return { budgets, exitCode: out.exitCode, decision: decision.decision };
    };

    const unarmed = await pretool(false);
    const armed = await pretool(true);

    expect(armed.budgets).toEqual([undefined]);
    expect(armed).toEqual(unarmed);
  });

  it("keeps Stop non-blocking while emitting and locally recording a degradation", async () => {
    const store = freshStore();
    store.refresh = async () => {
      throw new Error("store_hydration_failed: synthetic timeout");
    };

    const out = await dispatch(store, "hook-stop", false);

    expect(out.exitCode).toBe(0);
    expect(out.stdout).not.toBe("");
    expect(JSON.parse(out.stdout)).toEqual({
      degraded: true,
      eventName: "Stop",
      reason: "hydration-failure"
    });
    const event = store.snapshot().hookEvents.find((item) =>
      item.eventName === "Stop" && item.sessionId === "sess_lifecycle_degraded"
    );
    expect(event?.metadata).toMatchObject({ degraded: true, reason: "hydration-failure" });
    expect(store.snapshot().receipts.some((receipt) => receipt.id === event?.receiptId)).toBe(true);
    expect(readLifecycleHydrationFailures(HOME)).toContainEqual(expect.objectContaining({
      event: "Stop",
      surface: "codex"
    }));
  });

  it("leaves the healthy SessionStart output contract unchanged", async () => {
    const out = await dispatch(freshStore(), "hook-start", true);

    expect(out.exitCode).toBe(0);
    const body = JSON.parse(out.stdout) as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
    };
    expect(body.hookSpecificOutput?.hookEventName).toBe("SessionStart");
    expect(body.hookSpecificOutput?.additionalContext).toMatch(/governed by Serai/i);
    expect(body.hookSpecificOutput?.additionalContext).not.toContain('"degraded":true');
  });

  it("never exposes hydration errors, stack traces, or environment values", async () => {
    const store = freshStore();
    const secretValue = "synthetic-env-secret-must-not-leak";
    process.env.SERAI_TEST_LIFECYCLE_SECRET = secretValue;
    store.refresh = async () => {
      const error = new Error(`store_hydration_failed: ${secretValue}`);
      error.stack = `Error: ${secretValue}\n    at refresh (/private/runtime/hook.ts:42:7)`;
      throw error;
    };

    const out = await dispatch(store, "hook-stop", false);

    expect(out.exitCode).toBe(0);
    expect(out.stdout).not.toContain(secretValue);
    expect(out.stdout).not.toContain("/private/runtime/hook.ts");
    expect(out.stdout).not.toContain("store_hydration_failed");
    expect(JSON.parse(out.stdout)).toMatchObject({ degraded: true, reason: "hydration-failure" });
  });

  it("keeps an uncataloged native Sites read at ask when PreToolUse hydration fails", async () => {
    // Pin the built-in binding floor: an ambient SERAI_ENFORCEMENT=advisory on the host
    // would otherwise downgrade the outage ask to advisory-allow (exit 0) and hide the pin.
    const ambientEnforcement = process.env.SERAI_ENFORCEMENT;
    delete process.env.SERAI_ENFORCEMENT;
    onTestFinished(() => {
      if (ambientEnforcement === undefined) delete process.env.SERAI_ENFORCEMENT;
      else process.env.SERAI_ENFORCEMENT = ambientEnforcement;
    });
    const store = freshStore();
    store.refresh = async () => { throw new Error("fixture hydration outage"); };
    const out = await resolveHarnessHookOutput(store, {
      command: "hook-pretool",
      surface: "codex",
      scope: { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", hydrated: false },
      payload: parseHarnessHookPayload(JSON.stringify({
        tool_name: "mcp__codex_apps__sites_search_sites", tool_input: { query: "site" }
      })),
      flags: FLAGS
    });
    expect(out.exitCode).toBe(2);
    const decision = JSON.parse(out.stdout) as { decision?: string; reason?: string };
    expect(decision.decision).toBe("block");
    expect(decision.reason).toMatch(/hydration failed/);
    expect(decision.reason).not.toMatch(/native host permission flow/i);
    const event = store.snapshot().hookEvents.find((item) =>
      item.eventName === "PreToolUse" && item.toolName === "mcp__codex_apps__sites_search_sites"
    );
    expect(event?.decision).toBe("block");
    expect(event?.receiptId).toBeTruthy();
    expect(store.snapshot().receipts.some((receipt) => receipt.id === event?.receiptId)).toBe(true);
  });
});
