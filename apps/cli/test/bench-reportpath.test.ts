import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { benchCellHomePrefix, defaultBenchReportPath } from "../src/handlers/bench.js";
import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case to check bench report path handling; a single child costs seconds
// under fleet load, so the package's 30s default is an arithmetic false red here, not a hang
// signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The repository root as computed by defaultRepoRoot() (source-relative, NOT cwd-relative).
const workspaceRoot = resolve(cliRoot, "../..");

// Credential-free spawns must never read the operator's real `~/.serai` enrollments:
// a divergent legacy `agent.json` on the host would otherwise print a stderr warning
// and couple the empty-stderr assertions below to machine state.
let fixtureHome = "";

beforeAll(() => {
  fixtureHome = mkdtempSync(join(tmpdir(), "serai-cli-bench-reportpath-home-"));
});

afterAll(() => {
  rmSync(fixtureHome, { recursive: true, force: true });
  fixtureHome = "";
});
const cliEntry = resolve(cliRoot, "src/index.ts");
const benchHandlerEntry = resolve(cliRoot, "src/handlers/bench.ts");
const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

// Shared per-child SIGKILL watchdog; see spawn-suite-timeouts.ts for why it is 60s.
const RUN_HUB_TIMEOUT_MS = SPAWN_CHILD_WATCHDOG_MS;

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

// Harness variant that lets each case pick its own working directory. Resolving an
// explicit --reportPath must NOT depend on cwd, so the drift regression can only be
// caught by launching the CLI from a directory that is NOT the repository root.
async function runHub(args: string[], options: { cwd: string; env?: Record<string, string> }): Promise<RunResult> {
  const { FORCE_COLOR: _forceColor, ...parentEnv } = process.env;
  return await new Promise<RunResult>((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, [tsxCli, cliEntry]), {
      cwd: options.cwd,
      env: {
        ...parentEnv,
        HOME: fixtureHome,
        USERPROFILE: fixtureHome,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_ENFORCEMENT: "",
        CLAUDECODE: "",
        CLAUDE_CODE_ENTRYPOINT: "",
        ...options.env
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`runHub timed out after ${RUN_HUB_TIMEOUT_MS}ms: hub ${args.join(" ")}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`));
    }, RUN_HUB_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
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
  });
}

interface LatencyRunPayload {
  runId: string;
  reportPath?: string;
  failedScenarioCount: number;
}

describe("bench --reportPath resolves from the repository root, not process.cwd()", () => {
  let cwdDir: string;
  let storeDir: string;
  let storePath: string;
  // Unique per test run so concurrent agents / repeat runs never collide, and so cleanup
  // targets only the artifacts this suite produced.
  const uniqueToken = `${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
  const relativeReportDirName = `__reportpath_cwd_drift_test__-${uniqueToken}`;
  const relativeReportPath = `reports/${relativeReportDirName}/latency.json`;
  const repoRootReportPath = resolve(workspaceRoot, relativeReportPath);

  beforeEach(() => {
    // A working directory that is deliberately NOT the repo root: buggy cwd-relative
    // resolution would land the report here instead of under the repo.
    cwdDir = mkdtempSync(join(tmpdir(), "serai-cli-bench-cwd-"));
    storeDir = mkdtempSync(join(tmpdir(), "serai-cli-bench-store-"));
    storePath = join(storeDir, "store.jsonl");
  });

  afterEach(() => {
    rmSync(cwdDir, { recursive: true, force: true });
    rmSync(storeDir, { recursive: true, force: true });
    // Remove the report artifact written under the repo root by the relative-path case.
    rmSync(resolve(workspaceRoot, "reports", relativeReportDirName), { recursive: true, force: true });
  });

  it("resolves a relative bench-latency-run --reportPath against defaultRepoRoot(), not cwd", async () => {
    const runId = `bench_latency_reportpath_rel_${uniqueToken}`;
    const result = await runHub(
      [
        "bench-latency-run",
        "--json",
        "--workspace", "ws_demo",
        "--project", "proj_serai",
        "--actor", "agent_codex",
        "--runId", runId,
        "--reps", "1",
        "--reportPath", relativeReportPath
      ],
      { cwd: cwdDir, env: { SERAI_STORE_PATH: storePath } }
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");

    const parsed = JSON.parse(result.stdout) as LatencyRunPayload;
    expect(parsed.runId).toBe(runId);
    expect(parsed.failedScenarioCount).toBe(0);

    const wrongCwdPath = resolve(cwdDir, relativeReportPath);
    // The resolved path the handler reports must be anchored at the repo root...
    expect(parsed.reportPath).toBe(repoRootReportPath);
    expect(parsed.reportPath).not.toBe(wrongCwdPath);
    // ...and the file must physically land there, never under the invoking cwd.
    expect(existsSync(repoRootReportPath)).toBe(true);
    expect(existsSync(wrongCwdPath)).toBe(false);

    const written = JSON.parse(readFileSync(repoRootReportPath, "utf8")) as LatencyRunPayload;
    expect(written.runId).toBe(runId);
  });

  it("passes an absolute bench-latency-run --reportPath through unchanged", async () => {
    const runId = `bench_latency_reportpath_abs_${uniqueToken}`;
    const absoluteReportPath = join(storeDir, "absolute-latency-report.json");
    const result = await runHub(
      [
        "bench-latency-run",
        "--json",
        "--workspace", "ws_demo",
        "--project", "proj_serai",
        "--actor", "agent_codex",
        "--runId", runId,
        "--reps", "1",
        "--reportPath", absoluteReportPath
      ],
      { cwd: cwdDir, env: { SERAI_STORE_PATH: storePath } }
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");

    const parsed = JSON.parse(result.stdout) as LatencyRunPayload;
    expect(parsed.runId).toBe(runId);
    // resolve(base, absolute) returns the absolute path unchanged: it must not be
    // re-anchored under the repo root or the cwd.
    expect(parsed.reportPath).toBe(absoluteReportPath);
    expect(parsed.reportPath).not.toBe(resolve(workspaceRoot, absoluteReportPath.slice(1)));
    expect(existsSync(absoluteReportPath)).toBe(true);
  });
});

// bench-l2-run's report write lives on the --live path (it spawns real codex cells), so it
// cannot be exercised in isolation here. Pin its resolution invariant by source text, the
// same way bench-frontend.test.ts pins the frontend site, so the cwd-drift cannot regress.
describe("bench-l2-run --reportPath resolution invariant (source-pinned)", () => {
  it("resolves the explicit l2 report path from defaultRepoRoot()", () => {
    const source = readFileSync(benchHandlerEntry, "utf8");
    expect(source).toContain(
      "flags.reportPath ? resolve(defaultRepoRoot(), String(flags.reportPath)) : defaultBenchReportPath(defaultRepoRoot(), \"bench-l2\", runId)"
    );
    // Guard against the reintroduction of the bare cwd-relative form on any bench site.
    expect(source).not.toContain("? resolve(String(flags.reportPath))");
  });
});

describe("default bench report path stays inside reports/", () => {
  const hostile = ["x/../../y", "../../etc/passwd", "a/b", "..\\..\\win", "/abs/path", ".."];

  it.each(["bench-l2", "bench-frontend"] as const)("keeps a %s report under <repoRoot>/reports for hostile run ids", (prefix) => {
    const repoRoot = mkdtempSync(join(tmpdir(), "serai-bench-report-root-"));
    try {
      const reportsDir = resolve(repoRoot, "reports");
      for (const runId of hostile) {
        const path = defaultBenchReportPath(repoRoot, prefix, runId);
        expect(dirname(path), runId).toBe(reportsDir);
        expect(path.startsWith(`${reportsDir}${sep}`), runId).toBe(true);
      }
      // Pre-fix form: the raw interpolation escapes reports/ (this is the path the old code wrote to).
      expect(dirname(resolve(repoRoot, "reports", `${prefix}-x/../../y.json`))).not.toBe(reportsDir);
      expect(defaultBenchReportPath(repoRoot, prefix, "x/../../y")).toBe(resolve(reportsDir, `${prefix}-x_.._.._y.json`));
      // Ordinary ids are unchanged.
      expect(defaultBenchReportPath(repoRoot, prefix, "bench_l2_0123abcd-1.2")).toBe(resolve(reportsDir, `${prefix}-bench_l2_0123abcd-1.2.json`));
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe("bench cell home stays directly inside the temp directory", () => {
  it("creates the per-run home in the base directory for hostile run ids", () => {
    const base = mkdtempSync(join(tmpdir(), "serai-bench-home-base-"));
    try {
      for (const runId of ["x/../../y", "../../etc/passwd", "a/b", "..\\..\\win", "/abs/path", ".."]) {
        const prefix = benchCellHomePrefix(base, runId);
        expect(dirname(prefix), runId).toBe(base);
        const home = mkdtempSync(prefix);
        expect(dirname(home), runId).toBe(base);
      }
      // Pre-fix form: the raw interpolation leaves the base directory.
      expect(dirname(join(base, "serai-bench-home-x/../../y-"))).not.toBe(base);
      expect(benchCellHomePrefix(base, "bench_l2_0123abcd-1.2")).toBe(join(base, "serai-bench-home-bench_l2_0123abcd-1.2-"));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("is the prefix the bench-l2 run handler passes to mkdtemp (source-pinned)", () => {
    const source = readFileSync(resolve(cliRoot, "src/handlers/bench.ts"), "utf8");
    expect(source).toContain("mkdtempSync(benchCellHomePrefix(tmpdir(), runId))");
    expect(source).not.toMatch(/serai-bench-home-\$\{runId\}/);
  });
});
