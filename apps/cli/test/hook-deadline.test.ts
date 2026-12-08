import { createDemoDataset, createRuntimeStore } from "@serai/core";
import type { AgentSurface } from "@serai/core";
import { describe, expect, it } from "vitest";

import { captureAuthenticatedHookAdvisory, hookDeadlineSurface, renderHarnessHookDeadline } from "../src/harness-hook-core.js";
import { harnessEventByCommand } from "../src/harness-hook.js";
import { HOOK_EVENT_BUDGETS } from "../src/hook-budgets.js";

// HUBREV-P4: what a hook emits when its in-process budget runs out. The load-bearing invariant is
// that a deadline never turns a binding gate into an allow; every advisory event fails open.

const SURFACES: AgentSurface[] = ["claude-code", "codex", "hermes"];

function parse(stdout: string): Record<string, any> {
  return JSON.parse(stdout) as Record<string, any>;
}

describe("renderHarnessHookDeadline — binding gates", () => {
  it("PreToolUse on Claude Code renders the internal-error ask, naming the blown budget", () => {
    const out = renderHarnessHookDeadline(undefined, { command: "hook-pretool", surface: "claude-code", budgetMs: 10_000 });
    expect(out.exitCode).toBe(0);
    const body = parse(out.stdout).hookSpecificOutput;
    expect(body.permissionDecision).toBe("ask");
    expect(body.permissionDecisionReason).toMatch(/^Serai harness internal error; retry or route this action through the hub\. PreToolUse hook exceeded its 10000ms budget/);
  });

  it("PreToolUse on Codex renders a binding block (Codex has no inline ask)", () => {
    const out = renderHarnessHookDeadline(undefined, { command: "hook-pretool", surface: "codex", budgetMs: 10_000 });
    expect(out.exitCode).toBe(2);
    expect(parse(out.stdout).decision).toBe("block");
    expect(out.stderr).toMatch(/PreToolUse hook exceeded its 10000ms budget/);
  });

  it("PermissionRequest fails closed with a deny", () => {
    const out = renderHarnessHookDeadline(undefined, { command: "hook-permission-request", surface: "codex", budgetMs: 10_000 });
    expect(out.exitCode).toBe(0);
    expect(parse(out.stdout).hookSpecificOutput.decision.behavior).toBe("deny");
  });

  it.each(SURFACES)("never renders an allow for a binding gate on %s", (surface) => {
    for (const command of ["hook-pretool", "hook-permission-request"]) {
      const out = renderHarnessHookDeadline(undefined, { command, surface, budgetMs: 1 });
      // An empty stdout with exit 0 is exactly what an allow looks like on every surface.
      expect(out.stdout, `${surface} ${command}`).not.toBe("");
      expect(out.stdout).not.toMatch(/"permissionDecision":"allow"|"behavior":"allow"/);
    }
  });

  it("abstains only when an active YOLO mode is provable from the store and scope", () => {
    const store = createRuntimeStore(createDemoDataset());
    const sessionId = "session_deadline_yolo";
    store.applyMode({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      mode: "yolo",
      scope: "session",
      sessionId
    });
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", sessionId, assertCurrentPrincipal: () => {} };
    const advisory = captureAuthenticatedHookAdvisory(store, scope, "codex", sessionId);
    const yolo = renderHarnessHookDeadline(store, { command: "hook-pretool", surface: "codex", budgetMs: 10_000, advisory });
    expect(yolo).toEqual({ stdout: "", exitCode: 0, stderr: "[serai] PreToolUse hook exceeded its 10000ms budget; YOLO mode active, so Serai abstains. Control-plane decision unavailable; audit may be incomplete." });

    // Same store, a session without YOLO: the stricter internal-error decision renders.
    const other = renderHarnessHookDeadline(store, { command: "hook-pretool", surface: "codex", budgetMs: 10_000, advisory: captureAuthenticatedHookAdvisory(store, scope, "codex", "another_session") });
    expect(other.exitCode).toBe(2);
    // Raw scope is not authenticated proof, even if all ids happen to match the active mode.
    expect(renderHarnessHookDeadline(store, { command: "hook-pretool", surface: "codex", budgetMs: 10_000, scope }).exitCode).toBe(2);
    // No workspace in scope: YOLO is unprovable, so it must not abstain.
    const unscoped = renderHarnessHookDeadline(store, { command: "hook-pretool", surface: "codex", budgetMs: 10_000, scope: { sessionId } });
    expect(unscoped.exitCode).toBe(2);
  });
});

describe("renderHarnessHookDeadline — SessionStart", () => {
  it.each(["hook-start", "session-start"])("%s emits a bootstrap-incomplete scope line, never bootstrap=complete", (command) => {
    const out = renderHarnessHookDeadline(undefined, { command, surface: "codex", budgetMs: 12_000 });
    expect(out.exitCode).toBe(0);
    const context = parse(out.stdout).hookSpecificOutput.additionalContext as string;
    expect(context).toMatch(/^Serai scope: bootstrap=incomplete — SessionStart exceeded its 12s budget/);
    expect(context).toContain("`hub session-start --surface codex --json`");
    expect(context).not.toContain("bootstrap=complete");
    expect(out.stderr).toMatch(/SessionStart hook exceeded its 12000ms budget; bootstrap deferred to the agent\./);
  });

  it("rounds a sub-second budget up to one second in the agent-facing line", () => {
    const out = renderHarnessHookDeadline(undefined, { command: "hook-start", surface: "claude-code", budgetMs: 1 });
    expect(parse(out.stdout).hookSpecificOutput.additionalContext).toContain("exceeded its 1s budget");
  });
});

describe("renderHarnessHookDeadline — advisory events fail open", () => {
  const advisory = Object.keys(harnessEventByCommand).filter(
    (command) => !["hook-pretool", "hook-permission-request", "hook-start"].includes(command)
  );

  it.each(advisory)("%s writes nothing to stdout and exits 0", (command) => {
    for (const surface of SURFACES) {
      const out = renderHarnessHookDeadline(undefined, { command, surface, budgetMs: 5_000 });
      expect(out.stdout).toBe("");
      expect(out.exitCode).toBe(0);
      expect(out.stderr).toMatch(/hook exceeded its 5000ms budget; skipped \(fail-open\)\.$/);
    }
  });

  it("labels Codex SessionEnd as SessionEnd, not Stop", () => {
    expect(renderHarnessHookDeadline(undefined, { command: "hook-session-end", surface: "codex", budgetMs: 2_500 }).stderr)
      .toBe("[serai] SessionEnd hook exceeded its 2500ms budget; skipped (fail-open).");
  });

  it("covers every advisory event the budget table marks fail-open", () => {
    const failOpenEvents = Object.entries(HOOK_EVENT_BUDGETS).filter(([, budget]) => budget.onTimeout === "fail-open").map(([event]) => event);
    expect(failOpenEvents.sort()).toEqual(["PostCompact", "PostToolUse", "PreCompact", "SessionEnd", "Stop", "SubagentStart", "SubagentStop", "UserPromptSubmit"]);
  });
});

describe("hookDeadlineSurface", () => {
  it.each([
    [{ surface: "codex" }, "codex"],
    [{ surface: "hermes" }, "hermes"],
    [{}, "claude-code"],
    [{ surface: "not-a-surface" }, "claude-code"],
    [{ surface: 42 }, "claude-code"]
  ])("resolves %j to %s with no runtime surface in the environment", (flags, expected) => {
    expect(hookDeadlineSurface(flags as Record<string, unknown>, {})).toBe(expected);
  });

  it("falls back to the trusted runtime surface before Claude Code (review F8)", () => {
    // A Codex hook installed without --surface must get a Codex-shaped block (exit 2), not a
    // Claude-shaped ask with exit 0 that Codex would not treat as a block.
    expect(hookDeadlineSurface({}, { SERAI_INVOKING_SURFACE: "codex" })).toBe("codex");
    expect(hookDeadlineSurface({ surface: "" }, { SERAI_INVOKING_SURFACE: "codex" })).toBe("codex");
    expect(hookDeadlineSurface({ surface: "bogus" }, { SERAI_INVOKING_SURFACE: "codex" })).toBe("codex");
    // An explicit, valid --surface always wins over the environment.
    expect(hookDeadlineSurface({ surface: "claude-code" }, { SERAI_INVOKING_SURFACE: "codex" })).toBe("claude-code");
    const codexBlock = renderHarnessHookDeadline(undefined, { command: "hook-pretool", surface: hookDeadlineSurface({}, { SERAI_INVOKING_SURFACE: "codex" }), budgetMs: 20_000 });
    expect(codexBlock.exitCode).toBe(2);
  });
});
