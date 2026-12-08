import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { hookBudgetLedgerPath } from "../src/hook-budgets.js";
import { hubHookNodeArgs } from "./cli-launch.js";
import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

// HUBREV-P4 review F1 (BLOCKER): a binding PreToolUse deny/ask with an exact governed rewrite
// auto-invokes `hub invoke-tool` and waits for it. The hook deadline must never answer
// "internal error; retry" while that governed call can still complete: the agent would be told to
// retry (Codex) or asked to approve the native call (Claude Code), and one governed action could
// run twice. The auto-invoke wait is capped inside the armed deadline, with a floor that may
// defer a nearly spent deadline. In either case the auto-invoke envelope (with its exact
// idempotent retry) is what renders, through the real `hub-hook` bin.
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const hookEntry = resolve(cliRoot, "src/hub-hook.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

/**
 * A governed `hub invoke-tool` that starts, records its pid and whether it inherited the hook's
 * launcher start time (D2: it must not), and never answers.
 */
const NEVER_ANSWERING_HUB = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(process.env.FAKE_HUB_STARTED_AT_FILE, process.env.SERAI_HOOK_STARTED_AT ?? "<unset>");
writeFileSync(process.env.FAKE_HUB_PID_FILE, String(process.pid));
setInterval(() => {}, 60_000);
`;

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) {
    const pidFile = join(home, "fake-hub.pid");
    if (existsSync(pidFile)) {
      try {
        process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
      } catch {
        // already gone
      }
    }
    rmSync(home, { recursive: true, force: true });
  }
});

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
  home: string;
  governedStarted: boolean;
  /** SERAI_HOOK_STARTED_AT as the auto-invoked child saw it. */
  childStartedAt?: string;
}

function runPreTool(surface: "claude-code" | "codex", budget: string): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, SERAI_HOOK_BUDGET_MS: _inherited, SERAI_AUTO_INVOKE_TIMEOUT_MS: _aiTimeout, ...parentEnv } = process.env;
  const home = mkdtempSync(join(tmpdir(), "serai-hook-deadline-ai-"));
  homes.push(home);
  const fakeHub = join(home, "fake-hub.mjs");
  writeFileSync(fakeHub, NEVER_ANSWERING_HUB);
  chmodSync(fakeHub, 0o755);
  return new Promise<RunResult>((resolveResult, reject) => {
    // The 4 s budget counts from SERAI_HOOK_STARTED_AT, so it also pays for this launch: from
    // source, tsx transforms the hook's import graph first. On the laptop the governed child
    // started 2.5-2.9 s in from source and 0.56-0.67 s in from dist/hub-hook.js; with 40 extra
    // busy processes the source launch never reached it inside 4 s (the deadline answered the
    // internal-error ask, as FULL 38943299261 saw) while the built bin started it at 2.1-2.5 s.
    // FULL sets SERAI_TEST_BUILT_CLI=1 after building the CLI, so it runs the built bin.
    const child = spawn(
      process.execPath,
      hubHookNodeArgs(
        ["hook-pretool", "--surface", surface, "--harness", "--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--enforcement", "binding"],
        [tsxCli, hookEntry]
      ),
      {
        cwd: workspaceRoot,
        env: {
          ...parentEnv,
          HOME: home,
          USERPROFILE: home,
          NO_COLOR: "1",
          SERAI_RUNTIME_MODE: "demo",
          SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
          SUPABASE_URL: "",
          NEXT_PUBLIC_SUPABASE_URL: "",
          SUPABASE_SERVICE_ROLE_KEY: "",
          SERAI_CONTEXT_CACHE_PATH: "off",
          SERAI_SYNC_DAEMON: "0",
          SERAI_ENFORCEMENT: "",
          SERAI_AUTO_INVOKE: "",
          CLAUDECODE: "",
          CLAUDE_CODE_ENTRYPOINT: "",
          SERAI_HUB_BIN: fakeHub,
          FAKE_HUB_PID_FILE: join(home, "fake-hub.pid"),
          FAKE_HUB_STARTED_AT_FILE: join(home, "fake-hub.started-at"),
          // What the dev-hook launcher hands a tsx child: this fire's start time.
          SERAI_HOOK_STARTED_AT: String(Date.now()),
          SERAI_HOOK_BUDGET_MS: budget
        }
      }
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`hook-pretool timed out\n${stderr}`));
    }, SPAWN_CHILD_WATCHDOG_MS);
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const startedAtFile = join(home, "fake-hub.started-at");
      resolveResult({
        stdout,
        stderr,
        code,
        home,
        governedStarted: existsSync(join(home, "fake-hub.pid")),
        ...(existsSync(startedAtFile) ? { childStartedAt: readFileSync(startedAtFile, "utf8") } : {})
      });
    });
    child.stdin.end(JSON.stringify({
      session_id: "session_p4_auto_invoke",
      tool_name: "mcp__github__push_branch",
      tool_input: { repo: "avenox/serai", branch: "main", force: false },
      cwd: workspaceRoot
    }));
  });
}

function ledger(home: string): string {
  const path = hookBudgetLedgerPath(home);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function expectNoDegradedDeadline(home: string, surface: "claude-code" | "codex"): void {
  const raw = ledger(home);
  if (raw === "") return;
  // Slow startup can leave less than the governed wait's floor inside the 4 s budget. The
  // deadline then defers to the already-started action, and records that safe overrun after
  // rendering its own answer. Ordinary degradation, duplicate lines and malformed data fail.
  const entries = raw.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(entries).toEqual([{
    at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    event: "PreToolUse",
    command: "hook-pretool",
    surface,
    budgetMs: 4000,
    lastPhase: "finalize",
    deferred: true
  }]);
  expect(Number.isFinite(Date.parse(String(entries[0]!.at)))).toBe(true);
}

describe("PreToolUse deadline vs a governed auto-invoke still in flight (real hub-hook bin)", () => {
  it("Claude Code: the policy's own deny carries the auto-invoke timeout envelope, never the internal-error ask", async () => {
    const result = await runPreTool("claude-code", "4000");
    expect(result.governedStarted, `${result.stdout}\n${result.stderr}`).toBe(true);
    expect(result.code).toBe(0);
    const specific = (JSON.parse(result.stdout) as { hookSpecificOutput: Record<string, unknown> }).hookSpecificOutput;
    expect(specific.permissionDecision).toBe("deny");
    expect(specific.autoInvoke).toMatchObject({ kind: "timeout", idempotencyKey: expect.stringMatching(/^autoinvoke:session_p4_auto_invoke:/) });
    expect((specific.autoInvoke as { retryCommand: string }).retryCommand).toMatch(/ invoke-tool --tool github\.push_branch .*--idempotencyKey /);
    expect(String(specific.permissionDecisionReason)).toMatch(/^Serai auto-invoked the governed route: still running after the hook timeout\. Check receipts before retrying; the exact idempotent retry is `/);
    expect(`${result.stdout}\n${result.stderr}`).not.toMatch(/internal error|exceeded its \d+ms budget/);
    expectNoDegradedDeadline(result.home, "claude-code");
    // D2: the hook read its launcher start time once and scrubbed it before spawning the child.
    expect(result.childStartedAt).toBe("<unset>");
  });

  it("Codex: the block carries the same envelope and never tells the agent to retry through an internal error", async () => {
    const result = await runPreTool("codex", "4000");
    expect(result.governedStarted, `${result.stdout}\n${result.stderr}`).toBe(true);
    const body = JSON.parse(result.stdout) as { autoInvoke?: { kind: string; retryCommand?: string }; reason?: string };
    expect(body.autoInvoke).toMatchObject({ kind: "timeout" });
    expect(body.autoInvoke?.retryCommand).toMatch(/--idempotencyKey /);
    expect(body.reason).toMatch(/^Serai auto-invoked the governed route: still running after the hook timeout\./);
    expect(`${result.stdout}\n${result.stderr}`).not.toMatch(/internal error|exceeded its \d+ms budget/);
    expectNoDegradedDeadline(result.home, "codex");
  });
});
