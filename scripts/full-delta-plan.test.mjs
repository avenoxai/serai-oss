import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";

import { changedFileImporters, classifyDifference, DELTA_CHUNKS, deltaMatrix, failedTestFiles, matchLegReports, PACKAGE_DIRECTORIES, RATCHET_TEST, TEST_READER } from "./full-delta-plan.mjs";
import { fullPackageBuildRequirements, fullRequirements } from "./full-evidence.mjs";
import { runObservedRunnerLeg } from "./gate-runner-evidence.mjs";

const { parse } = createRequire(new URL("../packages/core/package.json", import.meta.url))("yaml");
const workflow = parse(readFileSync(new URL("../.github/workflows/full.yml", import.meta.url), "utf8"));
const packageBuilds = fullPackageBuildRequirements(fullRequirements(JSON.stringify(workflow)));
const buildSteps = packageName => packageBuilds.get(packageName).map(step => ({
  name: step.name, status: "completed", conclusion: step.required ? "success" : "skipped"
}));

test("a difference of modified package test files qualifies, grouped by package", () => {
  const result = classifyDifference([
    "M\tapps/cli/test/memory-list-namespace-cli.test.ts",
    "M\tpackages/core/test/harness-bypass-false-positives.test.ts",
    "M\tpackages/bench/test/system-measure/tail.test.ts",
    ""
  ].join("\n"));
  assert.equal(result.ok, true);
  assert.deepEqual(Object.fromEntries(result.changed), {
    "apps/cli": ["test/memory-list-namespace-cli.test.ts"],
    "packages/core": ["test/harness-bypass-false-positives.test.ts"],
    "packages/bench": ["test/system-measure/tail.test.ts"]
  });
});

test("anything but a modified package test file needs a complete FULL", () => {
  for (const line of [
    "M\tapps/cli/src/index.ts",
    "M\tapps/cli/test/cli-subprocess-helpers.ts",
    "M\tapps/cli/test/helpers/workspace-build-command.ts",
    "M\tapps/cli/test/fixtures/sample.test.json",
    "A\tapps/cli/test/new-case.test.ts",
    "D\tapps/cli/test/old-case.test.ts",
    "M\tscripts/test-registry.json",
    "M\tscripts/land-queue.test.mjs",
    "M\t.github/workflows/full.yml",
    "M\tpackages/core/vitest.config.ts",
    "M\tpnpm-lock.yaml",
    "R100\tapps/cli/test/a.test.ts\tapps/cli/test/b.test.ts",
    "M\tapps/cli/test/with space.test.ts",
    "M\tapps/cli/test/$(id).test.ts"
  ]) {
    const result = classifyDifference(`M\tapps/cli/test/metrics.test.ts\n${line}\n`);
    assert.equal(result.ok, false, line);
    assert.equal(result.refusals.length, 1, line);
  }
  assert.equal(classifyDifference("").ok, false);
});

test("a failing leg names its failed files; an unexplained failure refuses", () => {
  const clean = { unhandledErrors: 0 };
  const report = {
    testResults: [
      { name: "/work/r/_work/serai/serai/apps/cli/test/a.test.ts", status: "failed", assertionResults: [{ status: "failed" }] },
      { name: "/work/r/_work/serai/serai/apps/cli/test/b.test.ts", status: "passed", assertionResults: [{ status: "passed" }] },
      { name: "/work/r/_work/serai/serai/apps/cli/test/nested/c.test.ts", status: "passed", assertionResults: [{ status: "failed" }] }
    ]
  };
  assert.deepEqual(failedTestFiles(report, { exitCode: 1, durations: clean }), { ok: true, files: ["apps/cli/test/a.test.ts", "apps/cli/test/nested/c.test.ts"] });
  assert.deepEqual(failedTestFiles(undefined, { exitCode: 0 }), { ok: true, files: [] });
  assert.equal(failedTestFiles(undefined, { exitCode: 1, durations: clean }).ok, false);
  // A non-zero exit with every file passing is an unhandled error or a setup failure.
  assert.equal(failedTestFiles({ testResults: [report.testResults[1]] }, { exitCode: 1, durations: clean }).ok, false);
  assert.equal(failedTestFiles({ testResults: [{ name: "/work/elsewhere/a.test.ts", status: "failed" }] }, { exitCode: 1, durations: clean }).ok, false);
  // Vitest lists the file that leaked an unhandled rejection as passed: the leg cannot be scoped.
  assert.equal(failedTestFiles(report, { exitCode: 1, durations: { unhandledErrors: 1 } }).ok, false);
  assert.equal(failedTestFiles(report, { exitCode: 1, durations: undefined }).ok, false);
  // 124 is the silence watchdog; a signal or crash is not "failed tests" either.
  assert.equal(failedTestFiles(report, { exitCode: 124, durations: clean }).ok, false);
  assert.equal(failedTestFiles(report, { exitCode: 137, durations: clean }).ok, false);
});

test("the rerun matrix joins changed, base-failed and ratchet files per package", () => {
  const rows = deltaMatrix({
    changed: new Map([["apps/cli", ["test/memory-list-namespace-cli.test.ts"]]]),
    failed: ["apps/cli/test/cli-subprocess-identity-3.test.ts", "packages/bench/test/system-measure/tail.test.ts"],
    ratchets: new Map([["apps/cli", ["test/hook-import-graph.test.ts"]], ["apps/web", ["test/bundle-budget.test.ts"]]])
  });
  assert.deepEqual(rows, [
    { package: "@serai/bench", directory: "packages/bench", part: "1/1", files: "test/system-measure/tail.test.ts" },
    { package: "@serai/cli", directory: "apps/cli", part: "1/1", files: "test/cli-subprocess-identity-3.test.ts test/hook-import-graph.test.ts test/memory-list-namespace-cli.test.ts" },
    { package: "@serai/web", directory: "apps/web", part: "1/1", files: "test/bundle-budget.test.ts" }
  ]);
  const many = deltaMatrix({ changed: new Map([["apps/cli", Array.from({ length: 41 }, (_, i) => `test/f${String(i).padStart(2, "0")}.test.ts`)]]), failed: [], ratchets: new Map(), chunks: { "apps/cli": 20 } });
  assert.deepEqual(many.map(row => [row.part, row.files.split(" ").length]), [["1/3", 20], ["2/3", 20], ["3/3", 1]]);
});

test("the planned packages and ratchet families match FULL's package legs and the pre-push ratchet set", () => {
  const { parse } = createRequire(new URL("../packages/core/package.json", import.meta.url))("yaml");
  const full = parse(readFileSync(new URL("../.github/workflows/full.yml", import.meta.url), "utf8"));
  const legs = new Map(full.jobs.packages.strategy.matrix.include.map(row => [row.directory, row.package]));
  assert.deepEqual(Object.fromEntries(legs), { ...PACKAGE_DIRECTORIES });
  assert.deepEqual(Object.keys(DELTA_CHUNKS).sort(), Object.keys(PACKAGE_DIRECTORIES).sort());
  for (const name of ["hook-import-graph.test.ts", "mcp-bundle-launcher.test.ts", "cli-contract-drift.test.ts", "command-inventory-contract.test.ts", "tool-registry.test.ts"]) {
    assert.equal(RATCHET_TEST.test(name), true, name);
  }
});

test("a changed test file that another file imports is not a leaf; data references are not imports", () => {
  const root = mkdtempSync(join(tmpdir(), "full-delta-plan-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  mkdirSync(join(root, "apps/cli/test"), { recursive: true });
  mkdirSync(join(root, "scripts"), { recursive: true });
  writeFileSync(join(root, "apps/cli/test/shared-cases.test.ts"), "export const cases = [];\n");
  writeFileSync(join(root, "apps/cli/test/uses-cases.test.ts"), 'import { cases } from "./shared-cases.test.js";\n');
  writeFileSync(join(root, "apps/cli/test/dynamic.test.ts"), 'await import("./lazy-cases.test.ts");\n');
  writeFileSync(join(root, "apps/cli/test/lazy-cases.test.ts"), "export {};\n");
  writeFileSync(join(root, "apps/cli/test/alone.test.ts"), "export {};\n");
  writeFileSync(join(root, "scripts/hints.mjs"), 'export const cost = { "test/alone.test.ts": 3 };\n');
  git("init", "-q");
  git("-c", "user.email=t@example.test", "-c", "user.name=t", "add", ".");
  git("-c", "user.email=t@example.test", "-c", "user.name=t", "commit", "-q", "-m", "fixture");
  const head = git("rev-parse", "HEAD");
  assert.deepEqual(changedFileImporters(root, head, ["apps/cli/test/alone.test.ts"]), []);
  assert.deepEqual(changedFileImporters(root, head, ["apps/cli/test/shared-cases.test.ts"]), ["apps/cli/test/uses-cases.test.ts names apps/cli/test/shared-cases.test.ts"]);
  assert.deepEqual(changedFileImporters(root, head, ["apps/cli/test/lazy-cases.test.ts"]), ["apps/cli/test/dynamic.test.ts names apps/cli/test/lazy-cases.test.ts"]);
});

test("each latest-attempt package job is matched to its own attempt's report", () => {
  const clean = { unhandledErrors: 0 };
  const failing = { testResults: [{ name: "/w/apps/cli/test/a.test.ts", status: "failed" }] };
  const job = (name, conclusion, attempt = 2) => ({ name, conclusion, run_attempt: attempt, steps: buildSteps("@serai/cli") });
  const report = (shard, attempt, exitCode, tests) => ({ package: "@serai/cli", shard, attempt: String(attempt), exitCode, tests, durations: clean });
  // The newest attempt's own reports decide, never an earlier attempt's report under the same name.
  const ok = matchLegReports([job("@serai/cli 1/2", "failure"), job("@serai/cli 2/2", "success")],
    [report("1/2", 1, 0, { testResults: [] }), report("1/2", 2, 1, failing), report("2/2", 2, 0, { testResults: [] })], packageBuilds);
  assert.deepEqual({ ok: ok.ok, failed: ok.failed, failingLegs: ok.failingLegs }, { ok: true, failed: ["apps/cli/test/a.test.ts"], failingLegs: ["@serai/cli 1/2"] });
  // "Re-run failed jobs": GitHub reports the carried-over leg with attempt 2, but its only report is
  // attempt 1's. Such a base refuses; it needs a fresh complete FULL.
  assert.equal(matchLegReports([job("@serai/cli 1/2", "failure"), job("@serai/cli 2/2", "success")],
    [report("1/2", 2, 1, failing), report("2/2", 1, 0, { testResults: [] })], packageBuilds).ok, false);
  // A leg with no report from its own attempt, or a report that contradicts the job, refuses.
  assert.equal(matchLegReports([job("@serai/cli 1/2", "failure")], [report("1/2", 1, 1, failing)], packageBuilds).ok, false);
  assert.equal(matchLegReports([job("@serai/cli 2/2", "success")], [report("2/2", 2, 1, failing)], packageBuilds).ok, false);
  assert.equal(matchLegReports([job("@serai/cli 1/2", "failure")], [report("1/2", 2, 0, { testResults: [] })], packageBuilds).ok, false);
  assert.equal(matchLegReports([job("@serai/cli 1/2", "failure")], [report("1/2", 2, 1, failing), report("1/2", 2, 1, failing)], packageBuilds).ok, false);
});

test("a base test report cannot excuse missing, skipped, failed or duplicated required builds", () => {
  for (const packageName of packageBuilds.keys()) {
    const report = { package: packageName, shard: "1/1", attempt: "1", exitCode: 0, tests: { testResults: [] } };
    const job = { name: `${packageName} 1/1`, conclusion: "success", run_attempt: 1, steps: buildSteps(packageName) };
    assert.equal(matchLegReports([job], [report], packageBuilds).ok, true, packageName);
    const required = packageBuilds.get(packageName).find(step => step.required).name;
    for (const mutation of ["missing", "skipped", "failure", "in_progress", "duplicate"]) {
      const changed = structuredClone(job);
      const step = changed.steps.find(step => step.name === required);
      if (mutation === "missing") changed.steps = changed.steps.filter(step => step.name !== required);
      if (["skipped", "failure"].includes(mutation)) step.conclusion = mutation;
      if (mutation === "in_progress") step.status = mutation;
      if (mutation === "duplicate") changed.steps.push({ ...step });
      const result = matchLegReports([changed], [report], packageBuilds);
      assert.equal(result.ok, false, `${packageName}: ${mutation}`);
      assert.ok(result.errors.some(error => error.includes(required)), `${packageName}: ${mutation}`);
    }
  }
  assert.equal(matchLegReports([{ name: "@serai/new 1/1", steps: [] }], [], packageBuilds).ok, false);
});

test("historical FULL evidence retains every build required by its own workflow", () => {
  const historical = structuredClone(workflow);
  delete historical.jobs.packages.steps.find(step => step.name === "Build this package and its dependencies").if;
  const historicalBuilds = fullPackageBuildRequirements(fullRequirements(JSON.stringify(historical)));
  const job = { name: "@serai/cli 1/1", conclusion: "failure", run_attempt: 1, steps: buildSteps("@serai/cli") };
  const report = { package: "@serai/cli", shard: "1/1", attempt: "1", exitCode: 1, durations: { unhandledErrors: 0 },
    tests: { testResults: [{ name: "/w/apps/cli/test/a.test.ts", status: "failed" }] } };
  assert.equal(matchLegReports([job], [report], packageBuilds).ok, true);
  assert.equal(matchLegReports([job], [report], historicalBuilds).ok, false, "the old unconditional build may not be excused by the new guard");
  job.steps.find(step => step.name === "Build this package and its dependencies").conclusion = "success";
  const result = matchLegReports([job], [report], historicalBuilds);
  assert.equal(result.ok, true);
  assert.deepEqual(result.failed, ["apps/cli/test/a.test.ts"]);
  assert.deepEqual(result.failingLegs, ["@serai/cli 1/1"]);
});

function historicalBaseFixture() {
  const requirements = fullRequirements(JSON.stringify(workflow));
  const expected = {
    requirements, candidateSha: "a".repeat(40), tree: "b".repeat(40),
    runId: "1234", attempt: "2", workflowRef: "fixture/serai/.github/workflows/full.yml@refs/heads/land/base"
  };
  const jobs = requirements.filter(job => /^@serai\//u.test(job.name)).map(job => ({
    name: job.name, status: "completed", conclusion: "success", run_attempt: 2,
    steps: buildSteps(job.name.split(" ")[0])
  }));
  const reports = jobs.map((job, index) => {
    const [packageName, shard] = job.name.split(" ");
    const directory = Object.entries(PACKAGE_DIRECTORIES).find(([, name]) => name === packageName)[0];
    const candidate = { head: expected.candidateSha, tree: expected.tree, clean: true };
    return {
      package: packageName, shard, attempt: expected.attempt, exitCode: 0,
      tests: { testResults: [] }, durations: { unhandledErrors: 0 },
      evidence: {
        schema: "serai.gate-evidence.v1", lane: "runner-leg", runId: `producer-${index}`,
        startedAt: "2026-10-12T00:00:00.000Z", finishedAt: "2026-10-12T00:00:01.000Z",
        candidate: { before: { ...candidate }, after: { ...candidate } },
        metadata: { kind: "package", package: packageName, shard, directory,
          actions: { runId: expected.runId, attempt: expected.attempt, workflowRef: expected.workflowRef } },
        steps: [{ id: "tests", required: true, state: "passed", exitCode: 0, signal: null }]
      }
    };
  });
  return { jobs, reports, expected };
}

test("historical base reuse requires its workflow's complete unique package shard inventory", () => {
  const fixture = historicalBaseFixture();
  const match = jobs => matchLegReports(jobs, fixture.reports, packageBuilds, fixture.expected);
  assert.equal(match(fixture.jobs).ok, true);
  for (const jobs of [[], fixture.jobs.slice(1), [...fixture.jobs, fixture.jobs[0]],
    [...fixture.jobs, { ...fixture.jobs[0], name: "@serai/cli 5/4" }],
    fixture.jobs.map((job, index) => index === 0 ? { ...job, run_attempt: 1 } : job)]) {
    assert.equal(match(jobs).ok, false, JSON.stringify(jobs.map(job => job.name)));
  }
});

test("historical base reuse rejects foreign or incomplete actual gate evidence envelopes", () => {
  const fixture = historicalBaseFixture();
  for (const mutate of [
    report => delete report.evidence,
    report => report.evidence.schema = "unknown",
    report => report.evidence.lane = "verify:fast",
    report => report.evidence.candidate.before.head = "c".repeat(40),
    report => report.evidence.candidate.after.head = "c".repeat(40),
    report => report.evidence.candidate.before.tree = "c".repeat(40),
    report => report.evidence.candidate.after.clean = false,
    report => report.evidence.metadata.actions.runId = "999",
    report => report.evidence.metadata.actions.attempt = "1",
    report => report.evidence.metadata.actions.workflowRef = "fixture/serai/.github/workflows/full.yml@refs/heads/land/other",
    report => report.evidence.metadata.package = "@serai/cli",
    report => report.evidence.metadata.shard = "9/9",
    report => report.evidence.metadata.directory = "apps/cli",
    report => report.evidence.metadata.kind = "standalone",
    report => report.evidence.finishedAt = null,
    report => report.evidence.steps[0].exitCode = 1,
    report => report.evidence.steps[0].state = "running",
    report => report.evidence.steps[0].required = false,
    report => report.evidence.runId = ""
  ]) {
    const reports = structuredClone(fixture.reports);
    mutate(reports[0]);
    assert.equal(matchLegReports(fixture.jobs, reports, packageBuilds, fixture.expected).ok, false, String(mutate));
  }
  const duplicateProducer = structuredClone(fixture.reports);
  duplicateProducer[1].evidence.runId = duplicateProducer[0].evidence.runId;
  assert.equal(matchLegReports(fixture.jobs, duplicateProducer, packageBuilds, fixture.expected).ok, false);
});

test("complete historical evidence still admits ordinary failed tests for a delta repair", () => {
  const fixture = historicalBaseFixture();
  const report = fixture.reports[0];
  fixture.jobs[0].conclusion = "failure";
  report.exitCode = 1;
  report.evidence.steps[0].exitCode = 1;
  report.evidence.steps[0].state = "failed";
  const file = `${report.evidence.metadata.directory}/test/failed.test.ts`;
  report.tests = { testResults: [{ name: `/fixture/${file}`, status: "failed" }] };
  const result = matchLegReports(fixture.jobs, fixture.reports, packageBuilds, fixture.expected);
  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.deepEqual(result.failed, [file]);
  assert.deepEqual(result.failingLegs, [fixture.jobs[0].name]);
});

test("historical base identity accepts the real runner emitter's completed clean envelope", () => {
  const root = mkdtempSync(join(tmpdir(), "full-delta-emitter-"));
  const outputs = mkdtempSync(join(tmpdir(), "full-delta-evidence-"));
  try {
    const directory = "packages/core";
    const cwd = join(root, directory);
    mkdirSync(join(cwd, "test"), { recursive: true });
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "package.json"), '{}\n');
    writeFileSync(join(root, "scripts/test-registry.json"), JSON.stringify({ schemaVersion: 1, entries: { "packages/core/test/fixture.test.mjs": "package" } }));
    writeFileSync(join(cwd, "test/fixture.test.mjs"), 'import { test } from "node:test"; test("fixture", () => {});\n');
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", ".");
    git("-c", "user.email=t@example.test", "-c", "user.name=t", "commit", "-q", "-m", "fixture");
    const historical = structuredClone(workflow);
    historical.jobs.packages.strategy.matrix.include = [{ package: "@serai/core", directory, shard: "1/1" }];
    const requirements = fullRequirements(JSON.stringify(historical));
    const expected = { requirements, candidateSha: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"),
      runId: "1234", attempt: "1", workflowRef: "fixture/serai/.github/workflows/full.yml@refs/heads/land/base" };
    const output = join(outputs, "evidence.json");
    const env = { ...process.env, HOME: outputs, GITHUB_RUN_ID: expected.runId, GITHUB_RUN_ATTEMPT: expected.attempt,
      GITHUB_WORKFLOW_REF: expected.workflowRef };
    delete env.NODE_TEST_CONTEXT;
    delete env.SERAI_GATE_PARENT_CONTEXT;
    assert.equal(runObservedRunnerLeg({ root, cwd, kind: "package", packageName: "@serai/core", shard: "1/1", output,
      command: process.execPath, args: ["--test", "test/fixture.test.mjs"], env }), 0);
    const evidence = JSON.parse(readFileSync(output, "utf8"));
    const jobs = [{ name: "@serai/core 1/1", status: "completed", conclusion: "success", run_attempt: 1, steps: buildSteps("@serai/core") }];
    const reports = [{ package: "@serai/core", shard: "1/1", attempt: "1", exitCode: 0, evidence }];
    const result = matchLegReports(jobs, reports, fullPackageBuildRequirements(requirements), expected);
    assert.equal(result.ok, true, result.errors.join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outputs, { recursive: true, force: true });
  }
});

test("tests that read other test files are selected by content", () => {
  for (const name of ["apps/cli/test/spawn-suite-timeouts.test.ts", "apps/cli/test/perf-timing-evidence.test.ts"]) {
    assert.equal(TEST_READER.test(readFileSync(new URL(`../${name}`, import.meta.url), "utf8")), true, name);
  }
  for (const text of ['"hook-perf.test.ts"', "/\\.test\\.ts$/u", "scripts/test-registry.json", 'readdirSync(join(root, "test"))', "**/*.test.ts"]) {
    assert.equal(TEST_READER.test(text), true, text);
  }
  assert.equal(TEST_READER.test("readdirSync(tempDirectory)"), false);
});
