import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case to drive the bench frontend verbs;
// a single child costs seconds under fleet load, so the package's 30s default is an arithmetic
// false red here, not a hang signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");

const cliEntry = resolve(cliRoot, "src/index.ts");
const benchHandlerEntry = resolve(cliRoot, "src/handlers/bench.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

async function runHub(args: string[]): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  const fixtureHome = mkdtempSync(join(tmpdir(), "serai-bench-frontend-home-"));
  return await new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
      cwd: workspaceRoot,
      env: {
        ...parentEnv,
        // Enrollment discovery falls back to HOME even after credential variables are scrubbed.
        // Keep spawned CLI assertions independent of the operator's live per-surface enrollments.
        HOME: fixtureHome,
        USERPROFILE: fixtureHome,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        // This suite never declares a surface, so it must not inherit one either: a
        // codex lane exports SERAI_INVOKING_SURFACE and Claude Code exports
        // CLAUDECODE / CLAUDE_CODE_ENTRYPOINT, which would scope the spawn to the
        // host harness and make the assertions below depend on where the suite ran.
        SERAI_INVOKING_SURFACE: "",
        SERAI_MCP_SURFACE: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: ""
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rmSync(fixtureHome, { recursive: true, force: true });
      reject(new Error(`runHub timed out: hub ${args.join(" ")}\n${stdout}\n${stderr}`));
    }, SPAWN_CHILD_WATCHDOG_MS);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      rmSync(fixtureHome, { recursive: true, force: true });
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      rmSync(fixtureHome, { recursive: true, force: true });
      resolveResult({ stdout, stderr, code });
    });
  });
}

describe("hub bench-frontend-run", () => {
  it("dry-runs discovered frontend routes without launching a browser", async () => {
    const result = await runHub([
      "bench-frontend-run",
      "--dryRun",
      "--json",
      "--routeLimit",
      "3",
      "--profiles",
      "mobile,reduced-motion",
      "--apiProbeLimit",
      "4"
    ]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const parsed = JSON.parse(result.stdout) as {
      mode: string;
      suite: string;
      routeCount: number;
      apiProbeCount: number;
      routes: Array<{ path: string; origin: string; sourceFile: string }>;
      apiProbes: Array<{ path: string; source: string }>;
      profiles: string[];
      cacheModes: string[];
      coverage: {
        routeCount: number;
        profileCount: number;
        apiProbeCount: number;
        routesByArea: Array<{ area: string; routeCount: number }>;
      };
    };
    expect(parsed).toMatchObject({ mode: "dry-run", suite: "frontend-ux", routeCount: 3, apiProbeCount: 4 });
    expect(parsed.routes.length).toBe(3);
    expect(parsed.apiProbes.length).toBe(4);
    expect(parsed.profiles).toEqual(["mobile", "reduced-motion"]);
    expect(parsed.cacheModes).toEqual(["cold", "warm"]);
    expect(parsed.routes.every((route) => route.sourceFile.endsWith("page.tsx"))).toBe(true);
    expect(parsed.coverage.routeCount).toBe(3);
    expect(parsed.coverage.profileCount).toBe(2);
    expect(parsed.coverage.apiProbeCount).toBe(4);
    expect(parsed.coverage.routesByArea.length).toBeGreaterThan(0);
  });

  it("treats a non-positive --routeLimit as no limit, as the real runner does", async () => {
    const run = async (limit: string) => {
      const result = await runHub(["bench-frontend-run", "--dryRun", "--json", `--routeLimit=${limit}`]);
      expect(result.code).toBe(0);
      return (JSON.parse(result.stdout) as { routeCount: number }).routeCount;
    };
    const all = await run("0");
    expect(all).toBeGreaterThan(1);
    // `slice(0, -1)` used to drop the last route instead of ignoring the nonsense limit.
    expect(await run("-1")).toBe(all);
    expect(await run("-1000")).toBe(all);
  });

  it("resolves explicit frontend report paths from the repository root", () => {
    const source = readFileSync(benchHandlerEntry, "utf8");

    expect(source).toContain("resolve(defaultRepoRoot(), String(flags.reportPath))");
    expect(source).toContain("defaultBenchReportPath(defaultRepoRoot(), \"bench-frontend\", result.runId)");
  });
});
