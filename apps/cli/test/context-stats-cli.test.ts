import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case for context stats output; a single child costs seconds
// under fleet load, so the package's 30s default is an arithmetic false red here, not a hang
// signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
// Shared per-child SIGKILL watchdog; see spawn-suite-timeouts.ts for why it is 60s.
const RUN_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS;

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

function runHub(args: string[]): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
      cwd: resolve(cliRoot, "../.."),
      env: {
        ...parentEnv,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: ""
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`runHub timed out: hub ${args.join(" ")}\n${stdout}\n${stderr}`));
    }, RUN_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveResult({ stdout, stderr, code });
    });
  });
}

describe("hub context-stats", () => {
  it("returns the JSON report contract for the scoped demo store", async () => {
    const result = await runHub([
      "context-stats",
      "--json",
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--surface", "codex",
      "--sinceHours", "24"
    ]);
    expect(result.code).toBe(0);
    const payload = JSON.parse(result.stdout) as {
      window?: { sinceHours?: number };
      totalInjections?: number;
      distinctDocsInjected?: number;
      perDoc?: unknown[];
      neverUsedInjectedDocs?: unknown[];
      usedButNeverInjectedDocs?: unknown[];
      feedbackSignals?: unknown[];
      injectionCost?: {
        aggregate?: {
          fires?: number;
          firesWithText?: number;
          zeroSelectionFires?: number;
          zeroSelectionShare?: number;
          tokensConsumed?: { total?: number; average?: number; p50?: number; p90?: number };
          tokenBudget?: { total?: number; utilization?: number };
        };
        bySession?: unknown[];
        byHookKind?: unknown[];
        injections?: unknown[];
        coverage?: {
          complete?: boolean | "unknown";
          note?: string;
          hookEvents?: { authoritativeWindow?: number | null; truncated?: boolean | "unknown" };
          receipts?: { authoritativeWindow?: number | null; truncated?: boolean | "unknown" };
        };
      };
      suggestedThreshold?: { value?: number; direction?: string };
    };
    expect(payload.window?.sinceHours).toBe(24);
    expect(payload.totalInjections).toEqual(expect.any(Number));
    expect(payload.distinctDocsInjected).toEqual(expect.any(Number));
    expect(Array.isArray(payload.perDoc)).toBe(true);
    expect(Array.isArray(payload.neverUsedInjectedDocs)).toBe(true);
    expect(Array.isArray(payload.usedButNeverInjectedDocs)).toBe(true);
    expect(Array.isArray(payload.feedbackSignals)).toBe(true);
    expect(payload.injectionCost?.aggregate).toMatchObject({
      fires: expect.any(Number),
      firesWithText: expect.any(Number),
      zeroSelectionFires: expect.any(Number),
      zeroSelectionShare: expect.any(Number),
      tokensConsumed: {
        total: expect.any(Number),
        average: expect.any(Number),
        p50: expect.any(Number),
        p90: expect.any(Number)
      },
      tokenBudget: {
        total: expect.any(Number),
        utilization: expect.any(Number)
      }
    });
    expect(Array.isArray(payload.injectionCost?.bySession)).toBe(true);
    expect(Array.isArray(payload.injectionCost?.byHookKind)).toBe(true);
    expect(Array.isArray(payload.injectionCost?.injections)).toBe(true);
    expect(payload.injectionCost?.coverage?.complete).toEqual(expect.any(Boolean));
    expect(payload.injectionCost?.coverage?.note).toContain("fully represented");
    expect(payload.injectionCost?.coverage?.hookEvents).toMatchObject({
      authoritativeWindow: expect.any(Number),
      truncated: false
    });
    expect(payload.injectionCost?.coverage?.receipts).toMatchObject({
      authoritativeWindow: expect.any(Number),
      truncated: false
    });
    expect(payload.suggestedThreshold?.value).toEqual(expect.any(Number));
    expect(payload.suggestedThreshold?.direction).toMatch(/^(keep|raise|lower)$/);
  });

  it("renders the injection-cost aggregate and coverage in human output", async () => {
    const result = await runHub([
      "context-stats",
      "--workspace", "ws_demo",
      "--project", "proj_serai",
      "--surface", "codex",
      "--sinceHours", "24"
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/Context stats .* to .*/);
    expect(result.stdout).toMatch(
      /injection cost: \d+ fires, \d+ zero-selection \(share \d+(?:\.\d+)?\), tokens total=\d+ avg=\d+(?:\.\d+)? p50=\d+(?:\.\d+)? p90=\d+(?:\.\d+)?/
    );
    expect(result.stdout).toMatch(/injection budget utilization: \d+(?:\.\d+)?/);
    expect(result.stdout).toMatch(/injection coverage: (?:true|false|unknown); .+/);
  });
});
