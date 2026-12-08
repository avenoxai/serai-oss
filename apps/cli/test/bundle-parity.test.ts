import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

// This suite spawns the packaged bundle and the tsx CLI per case to compare them; a single child costs seconds
// under fleet load, so the package's 30s default is an arithmetic false red here, not a hang
// signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

// Load-bearing invariant for the prebuilt slim-hook BUNDLE: dist/hub-hook.bundle.mjs (the
// esbuild single-file collapse of hub-hook.ts + its @serai/core closure, used by the
// dev-hook launcher for the ~40% startup win) MUST resolve a byte-identical governed hook
// decision to the multi-module dist/hub-hook.js for every hook event. If esbuild's bundling
// changed eval order, or cedar-wasm failed to resolve from the bundle's location (fail-closed
// BLOCK on every governed allow), the stdout/stderr/exit would diverge here.
//
// Build-gated: the bundle is a `pnpm build` artifact (tsc + scripts/build-hub-hook-bundle.mjs).
// When either dist entry is absent the latency-shaped check is skipped (never silently dropped).

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const distHubHook = join(cliRoot, "dist", "hub-hook.js");
const distBundle = join(cliRoot, "dist", "hub-hook.bundle.mjs");
const bothBuilt = existsSync(distHubHook) && existsSync(distBundle);

// Shared per-child SIGKILL watchdog; see spawn-suite-timeouts.ts for why it is 60s.
const RUN_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS;

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

function runEntry(entry: string, args: string[], stdin: string, home: string): Promise<RunResult> {
  // Strip FORCE_COLOR (agent harnesses/CI set it): with NO_COLOR below, Node would otherwise
  // warn to stderr and break the byte-for-byte comparison (mirrors hook-parity.test.ts).
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd: workspaceRoot,
      env: {
        ...parentEnv,
        HOME: home,
        USERPROFILE: home,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SERAI_ENV_FILE: "/dev/null",
        // Production hook launchers set this before importing the hook code: hook decisions
        // need bounded budgets, while durable ingestion keeps exact tokenization by default.
        SERAI_TOKENIZER_FAST_ESTIMATE: "1",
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
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => { clearTimeout(timer); resolveResult({ stdout, stderr, code }); });
    child.stdin.end(stdin);
  });
}

const CASES: Array<{ command: string; stdin: string }> = [
  { command: "hook-pretool", stdin: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "github.push_branch", tool_input: { branch: "x" }, session_id: "s1" }) },
  { command: "hook-pretool", stdin: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "read", tool_input: { path: "x" }, session_id: "s1" }) },
  { command: "hook-prompt", stdin: JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "summarize the work", session_id: "s1" }) },
  { command: "hook-posttool", stdin: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "read", tool_input: { path: "x" }, tool_response: { ok: true }, session_id: "s1" }) },
  { command: "hook-stop", stdin: JSON.stringify({ hook_event_name: "Stop", session_id: "s1" }) }
];

describe.skipIf(!bothBuilt)("hub-hook bundle ≡ dist parity", () => {
  for (const { command, stdin } of CASES) {
    it(`resolves a byte-identical decision for ${command} (${stdin.length}B payload)`, async () => {
      const homeA = mkdtempSync(join(tmpdir(), "serai-bundle-parity-a-"));
      const homeB = mkdtempSync(join(tmpdir(), "serai-bundle-parity-b-"));
      try {
        const args = [command, "--surface", "codex", "--harness"];
        const fromDist = await runEntry(distHubHook, args, stdin, homeA);
        const fromBundle = await runEntry(distBundle, args, stdin, homeB);
        expect(fromBundle.code).toBe(fromDist.code);
        expect(fromBundle.stdout).toBe(fromDist.stdout);
        expect(fromBundle.stderr).toBe(fromDist.stderr);
      } finally {
        rmSync(homeA, { recursive: true, force: true });
        rmSync(homeB, { recursive: true, force: true });
      }
    });
  }

  it("the governed-write decision is a real BLOCK (proves cedar/enforcement loads in the bundle, not fail-closed)", async () => {
    const home = mkdtempSync(join(tmpdir(), "serai-bundle-parity-c-"));
    try {
      const stdin = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "github.push_branch", tool_input: { branch: "x" }, session_id: "s1" });
      const res = await runEntry(distBundle, ["hook-pretool", "--surface", "codex", "--harness"], stdin, home);
      const decision = JSON.parse(res.stdout) as { decision?: string; reason?: string };
      expect(decision.decision).toBe("block");
      // A real governed gate, not a generic harness/internal error (the fail-closed signature
      // if cedar/enforcement could not load from the bundle).
      expect(decision.reason ?? "").toMatch(/gated|approval/i);
      expect(decision.reason ?? "").not.toMatch(/internal error/i);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
