import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hookBudgetLedgerPath } from "../src/hook-budgets.js";
import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

// HUBREV-P4: the in-process hook deadline, end to end through BOTH real entrypoints. The host
// writes the event payload but never closes stdin — a real hang shape (the fire cannot even read
// its payload) — so the deadline deterministically wins the race. These cases pin what the
// degraded path emits, that the full `hub` adapter and the slim `hub-hook` bin stay byte-identical
// on it (the hook-parity contract), and that each fired deadline is recorded for `hub doctor`.
// (A fire that never yields to the event loop cannot be interrupted in-process at all; the host
// `timeout` written by CANONICAL_HOOKS is the backstop for that shape.)
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const indexEntry = resolve(cliRoot, "src/index.ts");
const hookEntry = resolve(cliRoot, "src/hub-hook.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
  home: string;
}

function runEntry(entry: string, args: string[], stdin: string, budget?: string, hangStdin = false, extraEnv: Record<string, string> = {}, cwd = workspaceRoot): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, SERAI_HOOK_BUDGET_MS: _inherited, ...parentEnv } = process.env;
  const home = realpathSync(mkdtempSync(join(tmpdir(), "serai-hook-deadline-")));
  return new Promise<RunResult>((resolveResult, reject) => {
    // Both entries stay on TypeScript source, never cliNodeArgs: this runner launches `hub` and
    // `hub-hook` side by side for a parity comparison, so moving only `hub` to the built entry
    // under SERAI_TEST_BUILT_CLI would compare a built process with a source one.
    const child = spawn(process.execPath, [tsxCli, entry, ...args], {
      cwd,
      env: {
        ...parentEnv,
        HOME: home,
        USERPROFILE: home,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_ENFORCEMENT: "",
        SERAI_SYNC_DAEMON: "0",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: "",
        ...(budget !== undefined ? { SERAI_HOOK_BUDGET_MS: budget } : {}),
        ...extraEnv
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`hook entrypoint timed out: ${entry} ${args.join(" ")}`));
    }, SPAWN_CHILD_WATCHDOG_MS);
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveResult({ stdout, stderr, code, home });
    });
    if (hangStdin) child.stdin.write(stdin);
    else child.stdin.end(stdin);
  });
}

function ledgerEvents(home: string): string[] {
  const path = hookBudgetLedgerPath(home);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { event: string }).event);
}

function ledgerEntries(home: string): Array<{ event: string; storeMode?: string; lastPhase?: string }> {
  const path = hookBudgetLedgerPath(home);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { event: string; storeMode?: string; lastPhase?: string });
}

const BUDGET = "250";

async function runBoth(args: string[], stdin: string): Promise<{ hub: RunResult; hook: RunResult }> {
  const [hub, hook] = await Promise.all([
    runEntry(indexEntry, args, stdin, BUDGET, true),
    runEntry(hookEntry, args, stdin, BUDGET, true)
  ]);
  return { hub, hook };
}

function cleanup(...results: RunResult[]): void {
  for (const result of results) rmSync(result.home, { recursive: true, force: true });
}

describe("hook deadline through the real entrypoints", () => {
  describe("store mode on a full-CLI overrun", () => {
    // A hosted runtime whose every request hangs: the store is constructed (no network at
    // construction) and the fire then waits on it past the budget, so the overrun always lands
    // after store selection. Nothing leaves the loopback interface.
    let blackHole: Server;
    let hostedEnv: Record<string, string>;
    let hostedRoot: string;

    beforeAll(async () => {
      // A hosted fixture must not inherit this checkout's declared SQLite authority.
      hostedRoot = realpathSync(mkdtempSync(join(tmpdir(), "serai-hosted-deadline-root-")));
      mkdirSync(join(hostedRoot, ".git")); mkdirSync(join(hostedRoot, ".serai"));
      writeFileSync(join(hostedRoot, ".serai", "config.json"), JSON.stringify({ schemaVersion: 1, workspace: "ws_demo", project: "proj_serai" }));
      blackHole = createServer(() => { /* never answers */ });
      await new Promise<void>((done) => blackHole.listen(0, "127.0.0.1", done));
      const { port } = blackHole.address() as AddressInfo;
      hostedEnv = {
        SERAI_RUNTIME_MODE: "",
        SUPABASE_URL: `http://127.0.0.1:${port}`,
        SUPABASE_SERVICE_ROLE_KEY: ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-"),
        SERAI_SUPABASE_TIMEOUT_MS: "60000"
      };
    });

    afterAll(async () => {
      blackHole.closeAllConnections();
      await new Promise<void>((done) => blackHole.close(() => done()));
      rmSync(hostedRoot, { recursive: true, force: true });
    });

    it.each([
      { name: "a hook fire", args: ["hook-pretool", "--surface", "claude-code", "--harness"], stdin: { tool_name: "Bash", tool_input: { command: "ls" } }, event: "PreToolUse" },
      { name: "the session-start bootstrap", args: ["session-start", "--surface", "codex", "--harness"], stdin: {}, event: "SessionStart" }
    ])("$name on the hosted runtime records the network store mode and the last phase reached", async ({ args, stdin, event }) => {
      const result = await runEntry(indexEntry, args, JSON.stringify({ ...stdin, cwd: hostedRoot }), "3000", false, hostedEnv, hostedRoot);
      try {
        const entries = ledgerEntries(result.home);
        expect(entries).toEqual([expect.objectContaining({ event, storeMode: "network" })]);
        // The same phase vocabulary the slim bin records: a lowercase phase name, never free text.
        expect(entries[0]?.lastPhase).toMatch(/^[a-z][a-z0-9.-]{0,63}$/);
        // The ledger line names the mode and nothing about where the store lives.
        const raw = readFileSync(hookBudgetLedgerPath(result.home), "utf8");
        expect(raw).not.toContain("127.0.0.1");
        expect(raw).not.toContain(hostedEnv.SUPABASE_SERVICE_ROLE_KEY);
        expect(raw).not.toContain(result.home);
      } finally {
        cleanup(result);
      }
    }, 120_000);
  });

  it("PreToolUse degrades to the internal-error ask on both entrypoints — never an allow", async () => {
    const { hub, hook } = await runBoth(
      ["hook-pretool", "--surface", "claude-code", "--harness"],
      JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } })
    );
    try {
      expect(hook.stdout).toBe(hub.stdout);
      expect(hook.stderr).toBe(hub.stderr);
      expect(hook.code).toBe(hub.code);
      expect(hub.code).toBe(0);
      const decision = JSON.parse(hub.stdout).hookSpecificOutput;
      expect(decision.permissionDecision).toBe("ask");
      expect(decision.permissionDecisionReason).toMatch(/PreToolUse hook exceeded its 250ms budget/);
      expect(ledgerEvents(hub.home)).toEqual(["PreToolUse"]);
      expect(ledgerEvents(hook.home)).toEqual(["PreToolUse"]);
    } finally {
      cleanup(hub, hook);
    }
  });

  it("Codex PreToolUse degrades to a binding block (exit 2) on both entrypoints", async () => {
    const { hub, hook } = await runBoth(
      ["hook-pretool", "--surface", "codex", "--harness"],
      JSON.stringify({ tool_name: "hub.get_context" })
    );
    try {
      expect(hook.stdout).toBe(hub.stdout);
      expect(hook.code).toBe(hub.code);
      expect(hub.code).toBe(2);
      expect(JSON.parse(hub.stdout).decision).toBe("block");
    } finally {
      cleanup(hub, hook);
    }
  });

  it("UserPromptSubmit fails open: no stdout, exit 0, a stderr note, a ledger entry", async () => {
    const { hub, hook } = await runBoth(
      ["hook-prompt", "--surface", "claude-code", "--harness"],
      JSON.stringify({ prompt: "refactor the parser" })
    );
    try {
      expect(hook.stdout).toBe(hub.stdout);
      expect(hook.stderr).toBe(hub.stderr);
      expect(hook.code).toBe(hub.code);
      expect(hub.stdout).toBe("");
      expect(hub.code).toBe(0);
      expect(hub.stderr).toContain("[serai] UserPromptSubmit hook exceeded its 250ms budget; skipped (fail-open).");
      expect(ledgerEvents(hook.home)).toEqual(["UserPromptSubmit"]);
    } finally {
      cleanup(hub, hook);
    }
  });

  it("hook-start SessionStart emits bootstrap=incomplete on both entrypoints", async () => {
    const { hub, hook } = await runBoth(["hook-start", "--surface", "codex", "--harness"], "");
    try {
      expect(hook.stdout).toBe(hub.stdout);
      expect(hook.code).toBe(hub.code);
      expect(hub.code).toBe(0);
      const context = JSON.parse(hub.stdout).hookSpecificOutput.additionalContext as string;
      expect(context).toMatch(/^Serai scope: bootstrap=incomplete/);
      expect(context).not.toContain("bootstrap=complete");
    } finally {
      cleanup(hub, hook);
    }
  });

  it("the installed `session-start --harness` bootstrap degrades the same way", async () => {
    const result = await runEntry(indexEntry, ["session-start", "--surface", "claude-code", "--harness"], "{}", BUDGET, true);
    try {
      expect(result.code).toBe(0);
      const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext as string;
      expect(context).toMatch(/^Serai scope: bootstrap=incomplete — SessionStart exceeded its 1s budget/);
      expect(context).toContain("`hub session-start --surface claude-code --json`");
      expect(ledgerEvents(result.home)).toEqual(["SessionStart"]);
    } finally {
      cleanup(result);
    }
  });

  it("a normal budget leaves the decision untouched and records nothing", async () => {
    const result = await runEntry(hookEntry, ["hook-pretool", "--surface", "codex", "--harness"], JSON.stringify({ tool_name: "hub.get_context" }));
    try {
      expect(result.code).toBe(0);
      expect(result.stderr).not.toContain("exceeded its");
      expect(ledgerEvents(result.home)).toEqual([]);
    } finally {
      cleanup(result);
    }
  });
});
