import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { isolatedHomeEnvironment } from "./helpers/isolated-test-home.js";
import { copyBuildWorkspace } from "./helpers/build-workspace-fixture.js";
import { expectEventLoopTurnsThrough } from "./helpers/event-loop-turns.js";
import { useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

// This suite spawns a `node` child per case to exercise the packaged bench host command script; a
// single child costs seconds under fleet load, so the package's 30s
// default is an arithmetic false red here, not a hang signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

const SECRET_CANARY = "sk-FAKE_TEST_TOKEN";

type BenchmarkReport = {
  benchmark: string;
  mode: string;
  iterations: number;
  coldModel: {
    freshWorkerPerSample: boolean;
    freshStorePerSample: boolean;
    includesTypescriptTranspilation: boolean;
    description: string;
  };
  gate: {
    metric: string;
    definition: string;
    percentile: string;
    thresholdMs: number;
    observedMs: number;
    passed: boolean;
  };
  stages: Record<string, { p50: number; p95: number; p99: number }>;
};

const execFileAsync = promisify(execFile);
let fixtureRoot: string;
let fixtureHome: string;
let fixtureCache: string;
let buildWorkspace: string;

beforeEach(() => {
  // Use the setup file's private throwaway home: the secure config loader rejects
  // group/world-writable ancestors such as /tmp, even for a private child directory.
  fixtureRoot = mkdtempSync(join(homedir(), "bench-script-"));
  fixtureHome = join(fixtureRoot, "home");
  fixtureCache = join(fixtureRoot, "cache");
  mkdirSync(fixtureHome, { mode: 0o700 });
});

afterEach(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

beforeAll(async () => {
  const setupStarted = performance.now();
  const remainingSetupMs = () => Math.max(1, Math.floor(120_000 - 1_000 - (performance.now() - setupStarted)));
  buildWorkspace = mkdtempSync(join(homedir(), "serai-bench-host-build-"));
  // A synchronous copy here held the worker past Vitest's 60 s onTaskUpdate reply deadline on
  // FULL 10000000087 (hooks 82.6 s of a 148.7 s file): CLI 3/4 failed with every test green.
  await expectEventLoopTurnsThrough("bench host-command setup: workspace copy", () =>
    copyBuildWorkspace(resolve(process.cwd(), "../.."), buildWorkspace, { timeoutMs: remainingSetupMs() }));
  await execFileAsync("corepack", ["pnpm", "--filter", "@serai/core", "build"], {
    cwd: buildWorkspace,
    env: process.env,
    timeout: remainingSetupMs()
  });
}, 120_000);

// The copied workspace is removed asynchronously: rmSync held the loop for 18.7 s here with 80
// extra busy processes.
afterAll(async () => {
  await expectEventLoopTurnsThrough("bench host-command teardown: workspace removal", async () => {
    if (buildWorkspace) await rm(buildWorkspace, { recursive: true, force: true });
  });
});

async function runBenchmark(gateMaxMs: number, iterations: number, env: NodeJS.ProcessEnv = {}) {
  const script = join(buildWorkspace, "scripts", "bench-host-command.mjs");
  try {
    const result = await execFileAsync(
    process.execPath,
    [
      script,
      "--iterations",
      String(iterations),
      "--gate-max-ms",
      String(gateMaxMs),
      "--json"
    ],
    {
      cwd: buildWorkspace,
      // An empty env makes Node fall back to the OS account's real home. Carry
      // only fixture paths; never inherit operator credentials into the benchmark.
      env: {
        ...isolatedHomeEnvironment(fixtureHome),
        XDG_CACHE_HOME: fixtureCache,
        ...env
      },
      maxBuffer: 4 * 1024 * 1024,
      timeout: 60_000
    }
    );
    return { ...result, status: 0, error: undefined };
  } catch (error) {
    const failure = error as Error & { code?: number; stdout?: string; stderr?: string };
    return { stdout: failure.stdout ?? "", stderr: failure.stderr ?? "", status: failure.code, error: undefined };
  }
}

function expectFixtureCacheUsedAndCleaned(): void {
  const base = join(fixtureCache, "serai-host-command-fixtures");
  expect(existsSync(base), "benchmark workers must use the fixture XDG cache").toBe(true);
  expect(readdirSync(base)).toEqual([]);
  expect(existsSync(join(fixtureHome, ".cache"))).toBe(false);
}

function unavailableHomeEnvironment(): Record<string, string> {
  // A regular file makes this home unavailable even to root/container runners;
  // chmod alone would not prove that no process can write there.
  const blocker = join(fixtureRoot, "not-a-directory");
  writeFileSync(blocker, "fixture");
  return isolatedHomeEnvironment(join(blocker, "readonly"));
}

describe("host-command benchmark script", () => {
  it("reports the cold-start model and passes a permissive gate", async () => {
    const result = await runBenchmark(1_000_000, 3);

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expectFixtureCacheUsedAndCleaned();
    expect(`${result.stdout}${result.stderr}`).not.toContain(SECRET_CANARY);

    const report = JSON.parse(result.stdout) as BenchmarkReport;
    expect(report).toMatchObject({
      benchmark: "governed-host-command.v0",
      mode: "cold",
      iterations: 3,
      coldModel: {
        freshWorkerPerSample: true,
        freshStorePerSample: true,
        includesTypescriptTranspilation: true,
        description: "Each sample spawns a fresh worker process that creates a fresh in-memory store and temporary host-command config; bootstrap includes TypeScript transpilation of the CLI runtime."
      },
      gate: {
        metric: "coldStartToHostSpawn",
        definition: "fresh worker process spawn to fixture host child spawn",
        percentile: "p95",
        thresholdMs: 1_000_000,
        passed: true
      }
    });
    expect(report.gate.observedMs).toBe(report.stages.coldStartToHostSpawn?.p95);
    expect(Object.keys(report.stages)).toEqual(expect.arrayContaining([
      "bootstrap",
      "request",
      "canonicalizeResolve",
      "policyApprovalFloor",
      "ticketIssue",
      "claim",
      "preSpawn",
      "execute",
      "scrub",
      "finalize",
      "coldStartToHostSpawn",
      "requestToFinalize",
      "coldStartToFinalize"
    ]));
    for (const stage of Object.values(report.stages)) {
      expect(stage.p50).toBeGreaterThanOrEqual(0);
      expect(stage.p95).toBeGreaterThanOrEqual(stage.p50);
      expect(stage.p99).toBeGreaterThanOrEqual(stage.p95);
    }
  }, 70_000);

  it("exits with a failing gate classification when the threshold is impossible", async () => {
    const result = await runBenchmark(0, 1);

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(1);
    expectFixtureCacheUsedAndCleaned();
    expect(`${result.stdout}${result.stderr}`).not.toContain(SECRET_CANARY);

    const report = JSON.parse(result.stdout) as BenchmarkReport;
    expect(report.gate).toMatchObject({
      metric: "coldStartToHostSpawn",
      definition: "fresh worker process spawn to fixture host child spawn",
      percentile: "p95",
      thresholdMs: 0,
      passed: false
    });
    expect(report.gate.observedMs).toBeGreaterThan(0);
    expect(report.gate.observedMs).toBe(report.stages.coldStartToHostSpawn?.p95);
  }, 70_000);

  it("runs a worker with an unavailable HOME and an owned XDG cache", async () => {
    const result = await runBenchmark(1_000_000, 1, {
      ...unavailableHomeEnvironment(),
      SERAI_HOST_COMMAND_ENABLED: "1",
      SERAI_BENCH_HOST_COMMAND_WORKER: "1"
    });

    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true });
    expectFixtureCacheUsedAndCleaned();
  }, 70_000);

  it("carries the owned XDG cache into cold workers with an unavailable HOME", async () => {
    const result = await runBenchmark(1_000_000, 1, unavailableHomeEnvironment());

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ gate: { passed: true } });
    expectFixtureCacheUsedAndCleaned();
  }, 70_000);

  it.each(["", "relative-cache"])("uses the owned HOME cache when XDG_CACHE_HOME is %j", async (cacheHome) => {
    const result = await runBenchmark(1_000_000, 1, { XDG_CACHE_HOME: cacheHome });

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ gate: { passed: true } });
    const base = join(fixtureHome, ".cache", "serai-host-command-fixtures");
    expect(existsSync(base)).toBe(true);
    expect(readdirSync(base)).toEqual([]);
    expect(existsSync(fixtureCache)).toBe(false);
  }, 70_000);
});
