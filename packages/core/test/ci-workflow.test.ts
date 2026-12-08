import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import { requireExportedPath } from "./helpers/public-export-absent.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const ciWorkflowPath = join(repoRoot, ".github", "workflows", "ci.yml");
const CHECKOUT_ACTION = "actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5";
const PNPM_ACTION = "pnpm/action-setup@b906affcce14559ad1aafd4ab0e942779e9f58b1";
const NODE_ACTION = "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  return value;
}

describe("CI workflow gates", () => {
  it("gives only core's test compiler enough heap for the 12 GB FULL container", (context) => {
    const manifest = JSON.parse(readFileSync(join(repoRoot, "packages/core/package.json"), "utf8"));
    for (const script of ["typecheck", "lint"]) {
      const args = manifest.scripts[script].split(" ") as string[];
      expect(args).toEqual(["node", "--max-old-space-size=6144", "../../node_modules/typescript/bin/tsc", "-p", "tsconfig.test.json"]);
      // Exercise Node's flag, rather than asserting an env var that pnpm might not forward.
      const probe = spawnSync(args[0]!, [args[1]!, "-p", "require('node:v8').getHeapStatistics().heap_size_limit"], { encoding: "utf8" });
      expect(probe.status, probe.stderr).toBe(0);
      expect(Number(probe.stdout)).toBeGreaterThanOrEqual(6144 * 1024 * 1024);
    }
    // The package.json heap flags above are checked in every tree; the workflow file only exists privately.
    requireExportedPath(context, ".github/workflows/full.yml");
    const workflow = asRecord(parseYaml(readFileSync(join(repoRoot, ".github/workflows/full.yml"), "utf8")), "FULL");
    expect(asRecord(workflow.env, "FULL env").NODE_OPTIONS).toBeUndefined();
  });

  it("runs FULL for landing candidates on parameterized runners and emits one fail-closed status", (context) => {
    requireExportedPath(context, ".github/workflows/full.yml");
    const workflow = asRecord(parseYaml(readFileSync(join(repoRoot, ".github/workflows/full.yml"), "utf8")), "FULL");
    const triggers = asRecord(workflow.on, "on");
    expect(asRecord(triggers.push, "push").branches).toEqual(["land/**"]);
    expect(triggers.pull_request).toBeUndefined();
    const jobs = asRecord(workflow.jobs, "jobs");
    for (const job of Object.values(jobs)) {
      expect(asRecord(job, "job")["runs-on"]).toBe("${{ fromJSON(inputs.runner_labels || vars.SERAI_FULL_RUNNER_LABELS || '[\"self-hosted\", \"serai-ci\"]') }}");
    }
    const ready = asRecord(jobs.ready, "ready");
    expect(ready.name).toBe("FULL ready");
    expect(ready.if).toBe("always()");
    expect(ready.needs).toEqual(["quality", "standalone", "packages"]);
    const step = asRecord((ready.steps as unknown[])[0], "ready step");
    expect(step.env).toEqual({
      QUALITY_RESULT: "${{ needs.quality.result }}",
      STANDALONE_RESULT: "${{ needs.standalone.result }}",
      PACKAGES_RESULT: "${{ needs.packages.result }}",
      CANDIDATE_SHA: "${{ github.sha }}"
    });
    const run = step.run as string;
    const env = { ...process.env, CANDIDATE_SHA: "fixture-sha", QUALITY_RESULT: "success", STANDALONE_RESULT: "success", PACKAGES_RESULT: "success" };
    expect(spawnSync("bash", ["-e", "-c", run], { env }).status).toBe(0);
    for (const key of ["QUALITY_RESULT", "STANDALONE_RESULT", "PACKAGES_RESULT"]) {
      for (const result of ["failure", "cancelled", "skipped", ""]) {
        expect(spawnSync("bash", ["-e", "-c", run], { env: { ...env, [key]: result } }).status, `${key}=${result}`).not.toBe(0);
      }
    }
    expect(asRecord(workflow.permissions, "permissions")).toEqual({ contents: "read" });
    const packages = asRecord(jobs.packages, "packages");
    expect(asRecord(packages.strategy, "matrix")["fail-fast"]).toBe(false);
    const quality = asRecord(jobs.quality, "quality");
    expect((quality.steps as Array<{ run?: string }>).some(step => step.run === "pnpm exec node scripts/quality-fast.mjs")).toBe(true);
  });

  it("proves a test-only repair with FULL delta: the base's FULL plus a planned rerun, one fail-closed FULL ready", (context) => {
    requireExportedPath(context, ".github/workflows/full.yml", ".github/workflows/full-delta.yml");
    const full = asRecord(parseYaml(readFileSync(join(repoRoot, ".github/workflows/full.yml"), "utf8")), "FULL");
    const delta = asRecord(parseYaml(readFileSync(join(repoRoot, ".github/workflows/full-delta.yml"), "utf8")), "FULL delta");
    expect(delta.name).toBe("FULL delta");
    const triggers = asRecord(delta.on, "on");
    expect(Object.keys(triggers)).toEqual(["workflow_dispatch"]);
    const inputs = asRecord(asRecord(triggers.workflow_dispatch, "dispatch").inputs, "inputs");
    expect(asRecord(inputs.base_sha, "base_sha")).toMatchObject({ required: true, type: "string" });
    expect(asRecord(delta.permissions, "permissions")).toEqual({ contents: "read" });
    const jobs = asRecord(delta.jobs, "jobs");
    const fullJobs = asRecord(full.jobs, "full jobs");
    // The quality and standalone legs are FULL's own, unchanged.
    expect(jobs.quality).toEqual(fullJobs.quality);
    expect(jobs.standalone).toEqual(fullJobs.standalone);
    for (const job of Object.values(jobs)) {
      expect(asRecord(job, "job")["runs-on"]).toBe("${{ fromJSON(inputs.runner_labels || vars.SERAI_FULL_RUNNER_LABELS || '[\"self-hosted\", \"serai-ci\"]') }}");
    }
    const plan = asRecord(jobs.plan, "plan");
    expect(asRecord(plan.permissions, "plan permissions")).toEqual({ contents: "read", actions: "read" });
    const planStep = (plan.steps as Array<{ run?: string; env?: Record<string, string> }>).find(step => step.run === "node scripts/full-delta-plan.mjs");
    expect(planStep?.env).toEqual({
      DELTA_BASE_SHA: "${{ inputs.base_sha }}",
      DELTA_HEAD_SHA: "${{ github.sha }}",
      GITHUB_TOKEN: "${{ github.token }}"
    });
    const packages = asRecord(jobs.packages, "packages");
    expect(packages.needs).toBe("plan");
    expect(asRecord(asRecord(packages.strategy, "strategy").matrix, "matrix").include).toBe("${{ fromJSON(needs.plan.outputs.matrix) }}");
    expect(asRecord(packages.strategy, "strategy")["fail-fast"]).toBe(false);
    // Package steps are FULL's, except that the test step runs the planned files as one shard.
    const fullPackageSteps = asRecord(fullJobs.packages, "full packages").steps as Array<Record<string, unknown>>;
    const deltaPackageSteps = packages.steps as Array<Record<string, unknown>>;
    expect(deltaPackageSteps.map(step => step.uses ?? step.name)).toEqual(fullPackageSteps.map(step => step.uses ?? step.name).map(name =>
      name === "Run package tests and preserve the actual exit code" ? "Run the planned package tests and preserve the actual exit code" : name));
    const deltaTestStep = deltaPackageSteps.find(step => String(step.run ?? "").includes("gate_rc=$?"));
    const fullTestStep = fullPackageSteps.find(step => String(step.run ?? "").includes("gate_rc=$?"));
    // The delta's CLI parts run the same CLI build as FULL's CLI shards.
    expect(asRecord(deltaTestStep?.env, "delta test env").SERAI_TEST_BUILT_CLI).toBe(asRecord(fullTestStep?.env, "full test env").SERAI_TEST_BUILT_CLI);
    const testRun = String(deltaTestStep?.run);
    expect(testRun).toContain("-- pnpm run test $DELTA_FILES --maxWorkers=2 --reporter=default --reporter=json");
    expect(testRun).not.toContain("--shard");
    expect(testRun).toContain('test "$gate_rc" -eq 0');
    const ready = asRecord(jobs.ready, "ready");
    expect(ready.name).toBe("FULL ready");
    expect(ready.if).toBe("always()");
    expect(ready.needs).toEqual(["plan", "quality", "standalone", "packages"]);
    const run = String(asRecord((ready.steps as unknown[])[0], "ready step").run);
    const env = { ...process.env, CANDIDATE_SHA: "fixture-sha", BASE_SHA: "base-sha", BASE_RUN_ID: "1", PLAN_RESULT: "success", QUALITY_RESULT: "success", STANDALONE_RESULT: "success", PACKAGES_RESULT: "success" };
    expect(spawnSync("bash", ["-e", "-c", run], { env }).status).toBe(0);
    for (const key of ["PLAN_RESULT", "QUALITY_RESULT", "STANDALONE_RESULT", "PACKAGES_RESULT"]) {
      for (const result of ["failure", "cancelled", "skipped", ""]) {
        expect(spawnSync("bash", ["-e", "-c", run], { env: { ...env, [key]: result } }).status, `${key}=${result}`).not.toBe(0);
      }
    }
  });

  it("retains resolved per-test timeout headroom with FULL's failure artifacts", (context) => {
    requireExportedPath(context, ".github/workflows/full.yml");
    const workflow = asRecord(parseYaml(readFileSync(join(repoRoot, ".github/workflows/full.yml"), "utf8")), "FULL");
    const packages = asRecord(asRecord(workflow.jobs, "jobs").packages, "packages");
    const steps = packages.steps as Array<{ run?: string; if?: string; uses?: string; with?: { path?: string } }>;
    const run = steps.find(step => step.run?.includes("gate_rc=$?"))?.run;
    expect(run).toContain('export SERAI_TEST_DURATIONS_PATH="$RUNNER_TEMP/serai-gate-results/tests-durations.json"');
    // The durations reporter rides inside the observed runner leg, so both artifacts describe one run.
    expect(run).toContain('gate-runner-evidence.mjs" package "$GATE_PACKAGE" "$GATE_SHARD" "$RUNNER_TEMP/serai-gate-results/evidence.json" -- pnpm run test');
    expect(run).toContain("--reporter=json --reporter=../../scripts/vitest-test-durations.mjs");
    expect(run).toContain('test "$gate_rc" -eq 0');
    const artifact = steps.find(step => step.uses?.startsWith("actions/upload-artifact@"));
    expect(artifact?.if).toBe("always()");
    expect(artifact?.with?.path).toBe("${{ runner.temp }}/serai-gate-results/");
  });

  it("runs only the CLI shards' subprocess cases on a CLI built from the same checkout before the tests", (context) => {
    requireExportedPath(context, ".github/workflows/full.yml");
    const workflow = asRecord(parseYaml(readFileSync(join(repoRoot, ".github/workflows/full.yml"), "utf8")), "FULL");
    expect(asRecord(workflow.env, "FULL env").SERAI_TEST_BUILT_CLI).toBeUndefined();
    const packages = asRecord(asRecord(workflow.jobs, "jobs").packages, "packages");
    expect(packages.env === undefined ? undefined : asRecord(packages.env, "packages env").SERAI_TEST_BUILT_CLI).toBeUndefined();
    const steps = packages.steps as Array<{ name?: string; run?: string; if?: string; env?: Record<string, unknown> }>;
    const testIndex = steps.findIndex(step => step.run?.includes("gate_rc=$?"));
    const buildIndex = steps.findIndex(step => step.run === "pnpm -r --filter '@serai/cli...' --filter '@serai/mcp-server...' --workspace-concurrency=1 build");
    expect(testIndex).toBeGreaterThan(0);
    expect(buildIndex).toBeGreaterThan(0);
    expect(buildIndex).toBeLessThan(testIndex);
    // The build runs for every CLI shard, unconditionally on anything else, and nothing between it
    // and the tests touches apps/cli/dist.
    expect(steps[buildIndex]!.if).toBe("matrix.package == '@serai/cli' || matrix.package == '@serai/mcp-server'");
    expect(steps.slice(buildIndex + 1, testIndex)).toEqual([]);
    expect(steps[testIndex]!.env?.SERAI_TEST_BUILT_CLI).toBe("${{ matrix.package == '@serai/cli' && '1' || '' }}");
    for (const [index, step] of steps.entries()) {
      if (index !== testIndex) expect(step.env?.SERAI_TEST_BUILT_CLI, step.name).toBeUndefined();
    }
  });

  it("builds every package's complete dependency closure once in FULL and FULL delta", (context) => {
    requireExportedPath(context, ".github/workflows/full.yml", ".github/workflows/full-delta.yml");
    const full = asRecord(parseYaml(readFileSync(join(repoRoot, ".github/workflows/full.yml"), "utf8")), "FULL");
    const delta = asRecord(parseYaml(readFileSync(join(repoRoot, ".github/workflows/full-delta.yml"), "utf8")), "FULL delta");
    const packages = asRecord(asRecord(full.jobs, "FULL jobs").packages, "FULL packages");
    const deltaPackages = asRecord(asRecord(delta.jobs, "delta jobs").packages, "delta packages");
    type BuildStep = { name: string; run: string; if: string };
    const builds = (packages.steps as BuildStep[]).filter(step => step.name.startsWith("Build "));
    expect((deltaPackages.steps as BuildStep[]).filter(step => step.name.startsWith("Build "))).toEqual(builds);
    expect(builds).toEqual([
      {
        name: "Build this package and its dependencies",
        if: "matrix.package == '@serai/core' || matrix.package == '@serai/bench' || matrix.package == '@serai/web'",
        run: "pnpm -r --filter '${{ matrix.package }}...' --workspace-concurrency=1 build"
      },
      {
        name: "Build the CLI and MCP server for cross-process suites",
        if: "matrix.package == '@serai/cli' || matrix.package == '@serai/mcp-server'",
        run: "pnpm -r --filter '@serai/cli...' --filter '@serai/mcp-server...' --workspace-concurrency=1 build"
      }
    ]);
    const rows = asRecord(asRecord(packages.strategy, "strategy").matrix, "matrix").include as Array<{ package: string }>;
    const fixture = mkdtempSync(join(tmpdir(), "serai-workflow-build-"));
    try {
      const bin = join(fixture, "bin");
      mkdirSync(bin);
      const log = join(fixture, "commands.jsonl");
      // Execute the workflow shell with a recording pnpm to prove argv, dispatch and exit propagation.
      writeFileSync(join(bin, "pnpm"), `#!${process.execPath}\nconst fs = require('node:fs');\nfs.appendFileSync(process.env.SERAI_WORKFLOW_BUILD_LOG, JSON.stringify(process.argv.slice(2))+'\\n');\nprocess.exit(Number(process.env.SERAI_WORKFLOW_BUILD_EXIT));\n`, { mode: 0o755 });
      for (const packageName of new Set(rows.map(row => row.package))) {
        const eligible = builds.filter(step => [...step.if.matchAll(/matrix\.package == '([^']+)'/gu)].some(match => match[1] === packageName));
        expect(eligible, packageName).toHaveLength(1);
        const run = eligible.map(step => step.run.replace("${{ matrix.package }}", packageName)).join("\n");
        const expected = ["@serai/cli", "@serai/mcp-server"].includes(packageName)
          ? ["-r", "--filter", "@serai/cli...", "--filter", "@serai/mcp-server...", "--workspace-concurrency=1", "build"]
          : ["-r", "--filter", `${packageName}...`, "--workspace-concurrency=1", "build"];
        for (const code of [0, 23]) {
          writeFileSync(log, "");
          const result = spawnSync("bash", ["-e", "-c", run], { cwd: fixture, encoding: "utf8", env: {
            ...process.env, PATH: `${bin}:${process.env.PATH}`, SERAI_WORKFLOW_BUILD_LOG: log, SERAI_WORKFLOW_BUILD_EXIT: String(code)
          } });
          expect(result.status, `${packageName}: ${result.stderr}`).toBe(code);
          expect(readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)), packageName).toEqual([expected]);
        }
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("gives FULL's quality preflight the pinned package-manager environment", async (context) => {
    requireExportedPath(context, ".github/workflows/full.yml");
    const { spawnSync: portableSpawnSync } = await import(
      new URL("../../../scripts/lib/portable-spawn.mjs", import.meta.url).href
    ) as { spawnSync: typeof spawnSync };
    const workflow = asRecord(parseYaml(readFileSync(join(repoRoot, ".github/workflows/full.yml"), "utf8")), "FULL");
    const quality = asRecord(asRecord(workflow.jobs, "jobs").quality, "quality");
    const command = (quality.steps as Array<{ run?: string }>).find(step => step.run?.endsWith("scripts/quality-fast.mjs"))?.run;
    expect(command).toBeDefined();
    // Exercise the workflow's launcher with the same package-manager guard, without recursively
    // starting quality-fast's own CI contract tests. A fresh Actions shell has no pnpm user agent.
    const env = { ...process.env };
    delete env.npm_config_user_agent;
    const args = command!.split(" ");
    args[args.length - 1] = "scripts/check-package-manager.mjs";
    const result = portableSpawnSync(args[0]!, args.slice(1), { cwd: repoRoot, env, encoding: "utf8", timeout: 30_000 });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
  }, 30_000);

  it("runs credential-free quality-ratchet tiers on main pushes and pull requests", (context) => {
    requireExportedPath(context, ".github/workflows/ci.yml");
    const workflow = asRecord(parseYaml(readFileSync(ciWorkflowPath, "utf8")), "ci workflow");
    const triggers = asRecord(workflow.on, "workflow.on");
    expect(asRecord(triggers.push, "push trigger").branches).toEqual(["main"]);
    expect(asRecord(triggers.pull_request, "pull_request trigger").branches).toEqual(["main"]);

    const jobs = asRecord(workflow.jobs, "jobs");
    const fastJob = asRecord(jobs.fast, "jobs.fast");
    const fullJob = asRecord(jobs.full, "jobs.full");
    const runtimeJob = asRecord(jobs["static-runtime"], "jobs.static-runtime");
    expect(fullJob.needs).toBe("fast");
    expect(runtimeJob.needs).toBe("fast");

    const commandsByJob = new Map<string, string[]>();
    for (const [jobName, job] of Object.entries({ fast: fastJob, full: fullJob, "static-runtime": runtimeJob })) {
      const steps = asRecord(job, `jobs.${jobName}`).steps;
      if (!Array.isArray(steps)) throw new Error(`jobs.${jobName}.steps must be an array`);
      const checkout = steps.find((step) => isRecord(step) && step.uses === CHECKOUT_ACTION);
      expect(asRecord(asRecord(checkout, `${jobName} checkout`).with, `${jobName} checkout.with`)["fetch-depth"]).toBe(0);
      expect(steps.filter((step) => isRecord(step)).map((step) => step.uses).filter(Boolean)).toEqual([
        CHECKOUT_ACTION,
        PNPM_ACTION,
        NODE_ACTION
      ]);
      commandsByJob.set(
        jobName,
        steps
          .map((step) => isRecord(step) ? step.run : undefined)
          .filter((run): run is string => typeof run === "string")
      );
    }

    expect(commandsByJob.get("fast")).toContain("pnpm install --frozen-lockfile");
    expect(commandsByJob.get("fast")).toContain("pnpm verify:fast");
    expect(commandsByJob.get("full")).toContain("pnpm verify:full");
    expect(commandsByJob.get("static-runtime")).toContain("pnpm verify:runtime --json");

    const serialized = JSON.stringify(workflow);
    expect(serialized).not.toContain("pnpm db:push");
    expect(serialized).not.toContain("verify:db:live");
    expect(serialized).not.toContain("scripts/deploy.sh");
  });
});
