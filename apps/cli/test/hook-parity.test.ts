import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

// This suite spawns the tsx CLI per case to compare hook surfaces end to end; a single child costs seconds
// under fleet load, so the package's 30s default is an arithmetic false red here, not a hang
// signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

// Load-bearing invariant for the slim-hook-entrypoint split: the full `hub` oclif CLI
// (src/index.ts) and the slim `hub-hook` bin (src/hub-hook.ts) MUST resolve a
// byte-identical governed hook decision for every hook event. They share the
// oclif-free decision core (harness-hook-core.ts) and the same flag pipeline
// (applyScopeFlagDefaults -> applyProjectBindingDefault -> normalizeRuntimeFlags), so
// any divergence in stdout/stderr/exit code here means the extraction changed behavior.
const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const indexEntry = resolve(cliRoot, "src/index.ts");
const hookEntry = resolve(cliRoot, "src/hub-hook.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

// Below Vitest's per-test timeout so a hung child surfaces with useful output here
// (and gets SIGKILLed) instead of as a bare runner timeout that orphans the process.
// Shared per-child SIGKILL watchdog; see spawn-suite-timeouts.ts for why it is 60s.
const RUN_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS;

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

function runEntry(entry: string, args: string[], stdin: string, home: string): Promise<RunResult> {
  // Strip FORCE_COLOR (agent harnesses/CI set it): with NO_COLOR set below, Node would
  // otherwise warn to stderr and break the byte-for-byte stderr comparison.
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return new Promise<RunResult>((resolveResult, reject) => {
    // Both entries stay on TypeScript source, never cliNodeArgs: this runner launches `hub` and
    // `hub-hook` side by side for a parity comparison, so moving only `hub` to the built entry
    // under SERAI_TEST_BUILT_CLI would compare a built process with a source one.
    const child = spawn(process.execPath, [tsxCli, entry, ...args], {
      cwd: workspaceRoot,
      env: {
        ...parentEnv,
        // Isolated, empty home per invocation: no agent token (so scope resolves via
        // the demo defaults, not a developer's real binding) and an isolated mirror
        // cache (so the `hub` run's writes never leak into the `hub-hook` run).
        HOME: home,
        USERPROFILE: home,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_ENFORCEMENT: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: ""
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`hook entrypoint timed out: ${entry} ${args.join(" ")}`));
    }, RUN_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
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

async function runBoth(args: string[], stdin: string): Promise<{ hub: RunResult; hook: RunResult }> {
  const hubHome = mkdtempSync(join(tmpdir(), "serai-parity-hub-"));
  const hookHome = mkdtempSync(join(tmpdir(), "serai-parity-hook-"));
  try {
    // Run concurrently so both read the same repo/git/skill filesystem state at the
    // same instant — SessionStart's drift/version nudges are filesystem-derived, and
    // a sequential pair could straddle a concurrent edit and flake. Separate homes
    // keep their writes independent.
    const [hub, hook] = await Promise.all([
      runEntry(indexEntry, args, stdin, hubHome),
      runEntry(hookEntry, args, stdin, hookHome)
    ]);
    return { hub, hook };
  } finally {
    rmSync(hubHome, { recursive: true, force: true });
    rmSync(hookHome, { recursive: true, force: true });
  }
}

const CODEX = ["--surface", "codex", "--harness"];

interface ParityScenario {
  name: string;
  args: string[];
  stdin: string;
}

// One row per hook event, spanning allow / ask-deny / lifecycle / native-tool-block so
// the parity guarantee covers the full decision surface, not just the empty-allow path.
const scenarios: ParityScenario[] = [
  {
    name: "PreToolUse allow (governed read tool)",
    args: ["hook-pretool", ...CODEX],
    stdin: JSON.stringify({ tool_name: "hub.get_context" })
  },
  {
    name: "PreToolUse allow with equals-style slim flags",
    args: ["hook-pretool", "--surface=codex", "--harness"],
    stdin: JSON.stringify({ tool_name: "hub.get_context" })
  },
  {
    name: "PreToolUse allow with explicit scope and run flags",
    args: [
      "hook-pretool",
      "--workspace=ws_demo",
      "--project=proj_serai",
      "--actor=agent_codex",
      "--session=sess_1",
      "--runId=run_1",
      "--taskId=task_1",
      "--surface=codex",
      "--harness"
    ],
    stdin: JSON.stringify({ tool_name: "hub.get_context" })
  },
  {
    name: "PreToolUse deny (gated write tool)",
    args: ["hook-pretool", ...CODEX],
    stdin: JSON.stringify({ tool_name: "github.push_branch" })
  },
  {
    name: "PreToolUse block (destructive native Bash)",
    args: ["hook-pretool", "--surface", "claude-code", "--harness"],
    stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm -rf /" } })
  },
  {
    name: "PreToolUse defer (Hermes Curator transition without canonical authority)",
    args: ["hook-pretool", "--surface", "hermes", "--harness"],
    stdin: JSON.stringify({
      session_id: "curator:parity-transition",
      tool_name: "hermes.curator.transition",
      tool_use_id: "parity-transition",
      tool_input: {
        transition_id: "parity-transition",
        skill_name: "curator-parity-missing",
        action: "archive",
        from_state: "active",
        to_state: "archived"
      }
    })
  },
  {
    name: "PermissionRequest allow",
    args: ["hook-permission-request", ...CODEX],
    stdin: JSON.stringify({ tool_name: "hub.get_context" })
  },
  {
    name: "PermissionRequest deny",
    args: ["hook-permission-request", ...CODEX],
    stdin: JSON.stringify({ tool_name: "github.push_branch" })
  },
  { name: "SessionStart", args: ["hook-start", ...CODEX], stdin: "" },
  {
    name: "UserPromptSubmit",
    args: ["hook-prompt", ...CODEX],
    stdin: JSON.stringify({ prompt: "refactor the parser" })
  },
  {
    name: "PostToolUse",
    args: ["hook-posttool", ...CODEX],
    stdin: JSON.stringify({ tool_name: "hub.get_context", tool_response: {} })
  },
  { name: "Stop", args: ["hook-stop", ...CODEX], stdin: "" },
  { name: "PreCompact", args: ["hook-precompact", ...CODEX], stdin: "" }
];

describe("hub vs hub-hook governed-decision parity", () => {
  it.each(scenarios)(
    "$name resolves byte-identically across both entrypoints",
    async ({ args, stdin }) => {
      const { hub, hook } = await runBoth(args, stdin);
      expect(hook.stdout).toBe(hub.stdout);
      expect(hook.stderr).toBe(hub.stderr);
      expect(hook.code).toBe(hub.code);
    }
  );

  it("rejects a non-hook command with a non-zero exit and nothing on stdout", async () => {
    const home = mkdtempSync(join(tmpdir(), "serai-parity-bad-"));
    try {
      const result = await runEntry(hookEntry, ["context", ...CODEX], "", home);
      expect(result.code).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(/not a harness hook command/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("accepts --goalId null as an explicit clear on both lifecycle entrypoints", async () => {
    const { hub, hook } = await runBoth(["hook-start", ...CODEX, "--goalId", "null"], "");
    expect(hub.code).toBe(0);
    expect(hook.code).toBe(0);
    expect(hook.stdout).toBe(hub.stdout);
    expect(hook.stderr).toBe("");
    expect(hook.stdout).not.toContain("Unknown active goal");
  });

  it("preserves a null goalId from the lifecycle payload on both entrypoints", async () => {
    const { hub, hook } = await runBoth(["hook-start", ...CODEX], JSON.stringify({ goalId: null }));
    expect(hub.code).toBe(0);
    expect(hook.code).toBe(0);
    expect(hook.stdout).toBe(hub.stdout);
    expect(hook.stderr).toBe("");
    expect(hook.stdout).not.toContain("Unknown active goal");
  });

  it("normalizes the --goalId alias identically on both lifecycle entrypoints", async () => {
    const { hub, hook } = await runBoth(
      ["hook-start", ...CODEX, "--goalId", "definitely_missing_goal"],
      ""
    );
    expect(hub.code).not.toBe(0);
    expect(hook.code).toBe(hub.code);
    expect(hook.stdout).toBe(hub.stdout);
    expect(hook.stderr).toBe(hub.stderr);
    expect(hook.stderr).toContain("Unknown active goal");
  });

  it("rejects missing values for non-boolean flags like --surface", async () => {
    const home = mkdtempSync(join(tmpdir(), "serai-parity-missing-flag-"));
    try {
      const result = await runEntry(
        hookEntry,
        ["hook-pretool", "--surface", "--harness"],
        JSON.stringify({ tool_name: "hub.get_context" }),
        home
      );
      expect(result.code).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(/missing value for --surface/);
      expect(result.stderr).not.toMatch(/Unknown surface/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
