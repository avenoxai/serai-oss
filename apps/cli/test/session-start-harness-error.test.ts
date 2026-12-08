import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case to reach real harness error paths; a single child costs seconds
// under fleet load, so the package's 30s default is an arithmetic false red here, not a hang
// signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const indexEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
// Shared per-child SIGKILL watchdog; see spawn-suite-timeouts.ts for why it is 60s.
const RUN_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS;

const homes: string[] = [];
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

function runCli(args: string[], stdin: string): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  const home = mkdtempSync(join(tmpdir(), "serai-harness-err-home-"));
  homes.push(home);
  return new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, indexEntry]), {
      cwd: cliRoot,
      env: {
        ...parentEnv,
        HOME: home,
        USERPROFILE: home,
        NO_COLOR: "1",
        SERAI_AUTH_MODE: "local",
        SERAI_RUNTIME_MODE: "demo",
        SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO: "1",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        // Deterministic surface: pass --surface explicitly and neutralize ambient markers.
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: ""
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`cli timed out: ${args.join(" ")}`));
    }, RUN_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveResult({ stdout, stderr, code });
    });
    child.stdin.end(stdin);
  });
}

// F-CLI-HARNESS-SESSIONSTART-FALSE-GREEN-001: harness `session-start` against an unknown workspace
// used to exit 0 and render a fake SessionStart hookSpecificOutput (the handler RETURNS a structured
// `{error:"unknown_workspace",degraded:true}` envelope instead of throwing, and the harness branch
// never inspected it), while the non-harness form exits 1. The harness must instead emit a harness
// error: non-zero exit and NO SessionStart output on stdout.
describe("session-start --harness against an unknown workspace", () => {
  it("exits non-zero and renders NO SessionStart hookSpecificOutput on stdout", async () => {
    const result = await runCli(
      ["session-start", "--workspace", "missing_ws", "--surface", "claude-code", "--harness", "--json"],
      "{}"
    );
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stdout).not.toContain("hookSpecificOutput");
    expect(result.stdout).not.toContain("SessionStart");
    // The failure is surfaced (on stderr) rather than swallowed as a green session.
    expect(result.stderr).toMatch(/unknown[_ ]workspace|SessionStart failed/i);
  });

  it("still renders a green SessionStart for a valid workspace (no over-correction)", async () => {
    const result = await runCli(
      ["session-start", "--workspace", "ws_demo", "--surface", "claude-code", "--harness", "--json"],
      "{}"
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("hookSpecificOutput");
    expect(result.stdout).toContain("SessionStart");
  });

  it("lets an explicit payload null clear an invalid fallback goal", async () => {
    const result = await runCli(
      [
        "session-start",
        "--workspace",
        "ws_demo",
        "--surface",
        "claude-code",
        "--harness",
        "--goal",
        "definitely_missing_goal",
        "--json"
      ],
      JSON.stringify({ goalId: null })
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("hookSpecificOutput");
    expect(result.stdout).toContain("SessionStart");
    expect(result.stdout).not.toContain("Unknown active goal");
  });
});

// F-CLI-TASK-WATCH-GUIDANCE-OMITTED-001: bare `task` guidance omitted `watch`, though `task:watch`
// is a real dispatched command.
describe("bare `task` subcommand guidance", () => {
  it("lists watch among the available subcommands", async () => {
    const result = await runCli(["task", "--workspace", "ws_demo", "--surface", "claude-code", "--json"], "");
    expect(result.code).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/hub task requires a subcommand:[^"]*\bwatch\b/);
  });
});
