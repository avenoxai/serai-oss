import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { captureGateCandidate, createGateEvidence, declaredGateTests, evidenceChildEnvironment, fullEvidenceSteps, nodeTestReporterArgs, readEvidenceJson,
  readGateEvidence, summarizeFullReadyObservation, summarizeGateEvidence, testReporterArgs } from "./gate-evidence.mjs";
import { runFullGate } from "./quality-full.mjs";
import { aggregateReleaseEvidence } from "./check-test-registration-gates.mjs";
import { executePlan, planGateEvidence, gateCommandKey, renderGateSummary } from "./verify-fast.mjs";
import { cliShardableArgs } from "./run-cli-test-shards.mjs";
import { runObservedRunnerLeg } from "./gate-runner-evidence.mjs";
import { configuredPackageTestFiles, joinGateEvidence, readRunnerEvidenceContract } from "./gate-evidence-join.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("SERAI_GATE_") && !key.startsWith("GIT_") && key !== "NODE_TEST_CONTEXT"));
const passSource = "import test from 'node:test'; import assert from 'node:assert/strict'; test('passes', () => assert.equal(2 + 2, 4));\n";

function fixture(source = passSource, extension = "mjs") {
  const root = mkdtempSync(join(tmpdir(), "serai-gate-evidence-"));
  const env = { ...cleanEnv(), HOME: root, USERPROFILE: root, SERAI_VERIFY_STAMP: "off" };
  const file = `test/example.test.${extension}`;
  mkdirSync(join(root, "test")); mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, file), source);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "gate-evidence-fixture", type: "module" }));
  writeFileSync(join(root, ".gitignore"), "node_modules\ndist/\n");
  if (extension === "ts") writeFileSync(join(root, "vitest.config.mjs"), `export default {server:{fs:{allow:${JSON.stringify([root, repoRoot])}}}};`);
  writeFileSync(join(root, "scripts/test-registry.json"), JSON.stringify({ schemaVersion: 1, entries: { [file]: "standalone" } }));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: root, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "--quiet"); git("config", "user.email", "fixture@example.invalid"); git("config", "user.name", "Fixture");
  git("add", "test", "scripts", "package.json", ".gitignore", ...(extension === "ts" ? ["vitest.config.mjs"] : [])); git("commit", "--quiet", "-m", "fixture");
  return { root, env, file, git, output: [], sha: git("rev-parse", "HEAD"), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function observationGate(f, { lane = "verify:full", steps = fullEvidenceSteps(), output } = {}) {
  return createGateEvidence({ root: f.root, env: f.env, lane, steps, output,
    declared: declaredGateTests(f.root, ["standalone", "package", "fast", "python", "e2e"]) });
}

function drive(f, evidence, { testArgs, testEnv = {}, outcomes = {}, beforeStep } = {}) {
  for (const step of evidence.report.steps) {
    beforeStep?.(step.id);
    const childEnv = { ...f.env, ...evidence.start(step.id), ...testEnv };
    const args = step.id === "test" ? testArgs?.(childEnv) ?? ["--test", ...nodeTestReporterArgs(childEnv), f.file] : ["-e", `process.exit(${outcomes[step.id] ?? 0})`];
    const result = spawnSync(process.execPath, args, { cwd: f.root, env: childEnv, encoding: "utf8", timeout: 30_000 });
    f.output.push(`${step.id}: ${result.stdout ?? ""}${result.stderr ?? ""}`);
    assert.equal(result.error, undefined, result.stderr);
    evidence.finish(step.id, result);
  }
  return evidence.complete();
}

test("real node:test reporter joins observed assertions with the exact committed candidate", () => {
  const f = fixture();
  try {
    const evidence = observationGate(f);
    const result = drive(f, evidence);
    assert.equal(result.status, "PASSED", JSON.stringify(result) + f.output.join("\n"));
    assert.equal(result.exactCandidateComplete, true);
    assert.equal(result.landingReady, false);
    assert.equal(result.observedTestFiles.length, 1);
    assert.deepEqual(result.observedTestFiles[0].counts, { passed: 1, failed: 0, skipped: 0, todo: 0 });
    assert.equal(readGateEvidence(evidence.path, { candidateSha: f.sha }).status, "PASSED");
  } finally { f.cleanup(); }
});

test("full producer builds the actual fixture artifact before its subprocess suite and records optional prerequisite absence", () => {
  const f = fixture("import test from 'node:test'; import assert from 'node:assert/strict'; import { value } from '../dist/fixture.mjs'; test('built bytes', () => assert.equal(value, 42));\n");
  const commands = [];
  try {
    const path = runFullGate({ root: f.root, env: f.env, report() {}, execute(id, _args, options) {
      commands.push(id);
      const argv = id === "build" ? ["-e", "const fs=require('node:fs'); fs.mkdirSync('dist',{recursive:true}); fs.writeFileSync('dist/fixture.mjs','export const value=42;');"]
        : id === "test" ? ["--test", ...nodeTestReporterArgs(options.env), f.file]
        : ["-e", `process.exit(${id.startsWith("test:") ? 2 : 0})`];
      return { result: spawnSync(process.execPath, argv, { ...options, encoding: "utf8", timeout: 30_000 }), label: id };
    } });
    const result = readGateEvidence(path, { candidateSha: f.sha });
    assert.ok(commands.indexOf("build") < commands.indexOf("test"));
    assert.equal(result.requiredCommandsComplete, true);
    assert.equal(result.testInventoryComplete, true);
    assert.equal(result.status, "INCOMPLETE");
    assert.equal(result.exactCandidateComplete, false);
    assert.deepEqual(result.unavailable.map(row => row.id), ["test:python", "test:e2e"]);
  } finally { f.cleanup(); }
});

for (const [label, source] of [
  ["skipped test", "import test from 'node:test'; test.skip('unavailable', () => {});"],
  ["TODO test", "import test from 'node:test'; test.todo('future behavior');"],
  ["skipped describe", "import {describe,it} from 'node:test'; describe.skip('disabled', () => { it('never executes', () => {}); });"],
  ["empty file", "// No tests: node:test's synthetic file pass is not assertion evidence.\n"],
]) {
  test(`an all-${label} file cannot masquerade as observed passing behavior`, () => {
    const f = fixture(source);
    try {
      const result = drive(f, observationGate(f));
      assert.equal(result.exactCandidateComplete, false, JSON.stringify(result));
      assert.equal(result.testInventoryComplete, false, JSON.stringify(result));
      assert.equal(result.observedTestFiles.reduce((sum, row) => sum + row.counts.passed, 0), 0);
    } finally { f.cleanup(); }
  });
}

test("node nested hook failure remains failed even if a child assertion completed", () => {
  const f = fixture("import {describe,it,after} from 'node:test'; describe('suite', () => { after(() => { throw Error('fixture hook failure'); }); it('passes', () => {}); });");
  try {
    const evidence = observationGate(f);
    const result = drive(f, evidence);
    assert.equal(result.status, "FAILED");
    assert.equal(result.exactCandidateComplete, false);
  } finally { f.cleanup(); }
});

test("missing/suppressed reports cannot borrow a successful test command exit", () => {
  const f = fixture();
  try {
    const result = drive(f, observationGate(f), { testArgs: () => ["--test", f.file] });
    assert.equal(result.requiredCommandsComplete, true);
    assert.equal(result.testInventoryComplete, false);
    assert.deepEqual(result.missingTestFiles, [f.file]);
  } finally { f.cleanup(); }
});

test("real Vitest reporter preserves passing, skipped and TODO counts without treating skips as assertions", () => {
  const f = fixture("import {it,expect} from 'vitest'; it('passes', () => expect(2+2).toBe(4)); it.skip('skipped', () => {}); it.todo('future');\n", "ts");
  try {
    symlinkSync(join(repoRoot, "node_modules"), join(f.root, "node_modules"), "dir");
    const args = env => [join(repoRoot, "node_modules/vitest/vitest.mjs"), "run", f.file,
      ...testReporterArgs(["--maxWorkers=1", "--pool=forks", "--no-file-parallelism"], env)];
    const result = drive(f, observationGate(f), { testArgs: args });
    assert.equal(result.status, "PASSED", JSON.stringify(result) + f.output.join("\n"));
    assert.equal(result.observedTestFiles.length, 1);
    assert.deepEqual(result.observedTestFiles[0].counts, { passed: 1, failed: 0, skipped: 1, todo: 1 });
  } finally { f.cleanup(); }
});

for (const [label, source] of [
  ["all skipped", "import {describe,it} from 'vitest'; describe.skip('suite', () => { it('no assertions', () => {}); });"],
  ["all TODO", "import {it} from 'vitest'; it.todo('not exercised');"],
  ["suite collection crash", "throw new Error('fixture collection failure');"],
]) {
  test(`Vitest ${label} cannot complete observed file inventory`, () => {
    const f = fixture(source, "ts");
    try {
      symlinkSync(join(repoRoot, "node_modules"), join(f.root, "node_modules"), "dir");
      const result = drive(f, observationGate(f), { testArgs: env => [join(repoRoot, "node_modules/vitest/vitest.mjs"), "run", f.file, ...testReporterArgs(["--maxWorkers=1"], env)] });
      assert.equal(result.exactCandidateComplete, false, JSON.stringify(result));
      assert.equal(result.testInventoryComplete, false, JSON.stringify(result));
    } finally { f.cleanup(); }
  });
}

test("real interrupted child preserves completed work and never finishes the pending inventory", async () => {
  const f = fixture();
  try {
    const evidence = observationGate(f);
    const context = evidence.start("diff-check");
    const child = spawn(process.execPath, ["-e", "process.stdout.write('READY\\n'); setInterval(() => {}, 1000);"], { cwd: f.root, env: { ...f.env, ...context }, stdio: ["ignore", "pipe", "pipe"] });
    const result = await new Promise((done, reject) => {
      child.once("error", reject);
      child.stdout.once("data", () => child.kill("SIGTERM"));
      child.once("close", (status, signal) => done({ status, signal }));
    });
    evidence.finish("diff-check", result);
    const summary = evidence.complete();
    assert.equal(summary.status, "CANCELLED");
    assert.equal(summary.exactCandidateComplete, false);
    assert.equal(readEvidenceJson(evidence.path).steps[1].state, "pending");
  } finally { f.cleanup(); }
});

test("killing a real Node reporter leaves its unfinished producer visible", { skip: process.platform === "win32" }, async () => {
  const f = fixture("import test from 'node:test'; test('waits', async () => { console.log('GATE_CHILD_READY'); await new Promise(() => { setInterval(() => {}, 1000); }); });");
  let child;
  let closed = false;
  try {
    const evidence = observationGate(f);
    const context = evidence.start("test");
    const env = evidenceChildEnvironment(f.env, context);
    child = spawn(process.execPath, ["--test", ...nodeTestReporterArgs(env), f.file], { cwd: f.root, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const outcome = await new Promise((done, reject) => {
      const guard = setTimeout(() => { process.kill(-child.pid, "SIGKILL"); reject(new Error("fixture never acknowledged start")); }, 10_000);
      child.once("error", reject);
      let seen = "";
      let killed = false;
      child.stdout.on("data", chunk => { seen += chunk; if (!killed && seen.includes("GATE_CHILD_READY")) { killed = true; process.kill(-child.pid, "SIGKILL"); } });
      child.once("close", (status, signal) => { closed = true; clearTimeout(guard); done({ status, signal }); });
    });
    evidence.finish("test", outcome);
    const result = evidence.complete();
    assert.equal(result.status, "CANCELLED");
    assert.equal(evidence.report.steps.find(step => step.id === "test").observations[0].complete, false);
    assert.match(result.reasons.join(" "), /interrupted test reporter/);
    assert.equal(result.exactCandidateComplete, false);
  } finally {
    // Once the child has closed, its group id is no longer ours: the group was killed above, and the
    // number can already name another process group (EPERM) or one of this user's. Only a child
    // that never closed still needs the cleanup signal.
    if (child?.pid && !closed) { try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; } }
    f.cleanup();
  }
});

test("Vitest unhandled worker errors cannot finish the reporter after passing assertions", () => {
  const f = fixture("import {it} from 'vitest'; it('passes then rejects', async () => { Promise.reject(new Error('fixture unhandled rejection')); await new Promise(resolve => setImmediate(resolve)); });", "ts");
  try {
    symlinkSync(join(repoRoot, "node_modules"), join(f.root, "node_modules"), "dir");
    const evidence = observationGate(f);
    const result = drive(f, evidence, { testArgs: env => [join(repoRoot, "node_modules/vitest/vitest.mjs"), "run", f.file, ...testReporterArgs(["--maxWorkers=1"], env)] });
    assert.equal(result.status, "FAILED", f.output.join("\n"));
    assert.equal(result.exactCandidateComplete, false);
    assert.equal(evidence.report.steps.find(step => step.id === "test").observations[0].complete, false);
  } finally { f.cleanup(); }
});

test("exact-candidate reader rejects stale, partial, pruned and foreign reports instead of trusting their verdict", () => {
  const f = fixture();
  try {
    const evidence = observationGate(f); drive(f, evidence);
    const base = readEvidenceJson(evidence.path);
    const mutate = (change, pattern) => {
      const value = structuredClone(base); change(value);
      const result = summarizeGateEvidence(value, { candidateSha: f.sha });
      assert.equal(result.status, "INVALID", JSON.stringify(result));
      assert.match(result.reasons.join(" "), pattern);
    };
    mutate(value => value.candidate.before.head = "a".repeat(40), /different candidate/);
    mutate(value => value.declaration.files = [], /inventory was omitted/);
    mutate(value => value.declaration.registrySource += " ", /candidate registry/);
    mutate(value => value.steps.pop(), /lane inventory/);
    mutate(value => value.steps[0].required = false, /membership was weakened/);
    mutate(value => value.steps[0].exitCode = 2, /contradictory pass/);
    mutate(value => value.startedAt = "2000-01-01T00:00:00.000Z", /stale/);
    mutate(value => value.steps.find(step => step.id === "test").observations[0].runId = "foreign", /foreign/);
    mutate(value => { const step = value.steps.find(step => step.id === "test"); step.observations.push(structuredClone(step.observations[0])); }, /replayed producer/);
    mutate(value => value.steps.find(step => step.id === "test").observations[0].startedAt = "2000-01-01T00:00:00.000Z", /producer timestamps/);
    mutate(value => value.steps.find(step => step.id === "test").observations[0].files[0].counts.passed = 0, /counts contradict/);
    const unfinished = structuredClone(base); unfinished.finishedAt = null; unfinished.landingReady = true; unfinished.status = "PASSED";
    const unfinishedResult = summarizeGateEvidence(unfinished, { candidateSha: f.sha });
    assert.equal(unfinishedResult.status, "RUNNING"); assert.equal(unfinishedResult.landingReady, false);
    const changed = structuredClone(base); changed.candidate.after.clean = false;
    assert.equal(summarizeGateEvidence(changed, { candidateSha: f.sha }).exactCandidateComplete, false);
    assert.equal(readGateEvidence(join(f.root, "missing.json"), { candidateSha: f.sha }).status, "INVALID");
    assert.equal(readGateEvidence(evidence.path, {}).status, "INVALID");
    assert.equal(summarizeGateEvidence(base, { candidateSha: f.sha, now: Number.NaN }).status, "INVALID");
  } finally { f.cleanup(); }
});

for (const outcome of [1, 130, 143]) {
  test(`an optional gate exit ${outcome} cannot coexist with exact-candidate completeness`, () => {
    const f = fixture();
    try {
      const result = drive(f, observationGate(f), { outcomes: { "test:e2e": outcome } });
      assert.equal(result.requiredCommandsComplete, true);
      assert.equal(result.exactCandidateComplete, false);
      assert.ok(["FAILED", "CANCELLED"].includes(result.status));
    } finally { f.cleanup(); }
  });
}

test("overwriting an explicit output starts a fresh run without borrowing its previous observations", () => {
  const f = fixture();
  try {
    const output = join(f.root, ".git", "evidence.json");
    const first = observationGate(f, { output }); drive(f, first);
    const second = observationGate(f, { output });
    const result = drive(f, second, { testArgs: () => ["--test", f.file] });
    assert.notEqual(first.report.runId, second.report.runId);
    assert.equal(result.testInventoryComplete, false);
  } finally { f.cleanup(); }
});

test("release contains first prerequisite failure, records the unexecuted remainder, and preserves exit 2", () => {
  const f = fixture();
  try {
    const steps = ["verify:full", "test:python", "test:e2e", "check-test-registration", "verify:db:live"].map(id => ({ id, program: "pnpm", args: [id], required: true, prerequisite: id.startsWith("test:") || id === "verify:db:live" }));
    const evidence = observationGate(f, { lane: "verify:release", steps });
    const ran = [];
    const status = aggregateReleaseEvidence(steps.map(step => step.id), { evidence, report() {}, runGate(id, context) {
      ran.push(id);
      return spawnSync(process.execPath, ["-e", `process.exit(${id === "test:python" ? 2 : 0})`], { cwd: f.root, env: { ...f.env, ...context } });
    } });
    assert.equal(status, 2);
    const result = evidence.complete();
    assert.equal(result.status, "INCOMPLETE"); assert.equal(result.exactCandidateComplete, false);
    assert.deepEqual(ran, ["verify:full", "test:python"]);
    assert.equal(evidence.report.steps.find(step => step.id === "test:e2e").state, "pending");
  } finally { f.cleanup(); }
});

test("release preserves spawn-error exit 2 while recording failed, unexecuted evidence", () => {
  const f = fixture();
  try {
    const ids = ["verify:full", "test:python", "test:e2e", "check-test-registration", "verify:db:live"];
    const evidence = observationGate(f, { lane: "verify:release", steps: ids.map(id => ({ id, program: "pnpm", args: [id], required: true })) });
    const messages = [];
    const status = aggregateReleaseEvidence(ids, { evidence, report: message => messages.push(JSON.parse(message)),
      runGate: () => spawnSync(join(f.root, "missing-runner"), [], { cwd: f.root, env: f.env }) });
    assert.equal(status, 2); assert.equal(messages[0].exitCode, 2);
    assert.equal(evidence.report.steps[0].state, "failed"); assert.equal(evidence.report.steps[0].error, "ENOENT");
    assert.equal(evidence.report.steps[1].state, "pending");
    assert.equal(evidence.complete().status, "FAILED");
  } finally { f.cleanup(); }
});

test("release joins nested full evidence without letting an outer zero hide a partial, failed or cancelled child", () => {
  for (const [outcome, status] of [[0, "PASSED"], [1, "FAILED"], [143, "CANCELLED"], [2, "INCOMPLETE"]]) {
    const f = fixture();
    try {
      const ids = ["verify:full", "test:python", "test:e2e", "check-test-registration", "verify:db:live"];
      const parent = observationGate(f, { lane: "verify:release", steps: ids.map(id => ({ id, program: "pnpm", args: [id], required: true })) });
      const child = createGateEvidence({ root: f.root, lane: "verify:full", env: { ...f.env, ...parent.start("verify:full") },
        steps: fullEvidenceSteps(), declared: declaredGateTests(f.root, ["standalone", "package", "fast", "python", "e2e"]) });
      drive(f, child, { outcomes: { "test:e2e": outcome } });
      // Deliberately conflicting outer zero: the reader must still retain the child outcome.
      parent.finish("verify:full", { status: 0 });
      for (const id of ids.slice(1)) {
        parent.start(id); parent.finish(id, spawnSync(process.execPath, ["-e", "process.exit(0)"], { cwd: f.root, env: f.env }));
      }
      const result = parent.complete();
      assert.equal(result.status, status, JSON.stringify(result)); assert.equal(result.exactCandidateComplete, outcome === 0);
      const missing = structuredClone(parent.report); missing.steps[0].childEvidence = null;
      assert.equal(summarizeGateEvidence(missing, { candidateSha: f.sha }).exactCandidateComplete, false);
    } finally { f.cleanup(); }
  }
});

test("local executePlan produces observed feedback and never turns an arbitrary plan into FULL", async () => {
  const f = fixture();
  try {
    const plan = { tier: "fast", localOnly: true, tests: [f.file], packages: [], commands: [{ program: "node", args: ["--test", f.file] }] };
    const evidence = planGateEvidence(plan, { root: f.root, env: f.env });
    await executePlan(plan, { root: f.root, env: f.env, evidence, run: (command, options) => spawnSync(process.execPath, command.args, { cwd: options.root, env: { ...f.env, ...command.env }, encoding: "utf8" }) });
    const result = evidence.complete();
    assert.equal(result.status, "FEEDBACK_ONLY", JSON.stringify(result));
    assert.equal(result.observedTestFiles.length, 1); assert.equal(result.exactCandidateComplete, false);
    const hostile = structuredClone(evidence.report); hostile.metadata.tier = "full";
    assert.equal(summarizeGateEvidence(hostile, { candidateSha: f.sha }).status, "INVALID");
  } finally { f.cleanup(); }
});

test("reused FULL stamps expose their absent execution inventory without weakening reuse policy", () => {
  const f = fixture();
  try {
    const evidence = observationGate(f);
    evidence.reuse({ head: f.sha, tree: evidence.report.candidate.before.tree, at: new Date().toISOString(), fingerprint: "legacy" });
    const result = evidence.complete();
    assert.equal(result.status, "INCOMPLETE"); assert.equal(result.exactCandidateComplete, false);
    assert.equal(result.reused.length, fullEvidenceSteps().length); assert.deepEqual(result.observedTestFiles, []);
  } finally { f.cleanup(); }
});

test("reporters are an exact no-op when disabled and do not change safe CLI shard flags", () => {
  const args = ["test/example.test.ts", "--maxWorkers=1"];
  assert.equal(testReporterArgs(args, {}), args);
  assert.deepEqual(nodeTestReporterArgs({}), []);
  assert.equal(cliShardableArgs(["--reporter=default", "--reporter=./gate-vitest-reporter.mjs"]), true);
  assert.equal(evidenceChildEnvironment({ NODE_TEST_CONTEXT: "child-v8", PATH: "/fixture" }, {}).NODE_TEST_CONTEXT, undefined);
});

test("joined real runner artifacts require every shard and standalone, exact run identity, and observed assertions", () => {
  const f = fixture();
  try {
    const directory = "packages/fixture";
    mkdirSync(join(f.root, directory, "test"), { recursive: true });
    const packageFiles = ["one", "two"].map(name => `${directory}/test/${name}.test.mjs`);
    for (const file of packageFiles) writeFileSync(join(f.root, file), passSource);
    const marker = join(f.root, ".git", "unfiltered-assertion");
    writeFileSync(join(f.root, packageFiles[0]), `${passSource}import {writeFileSync} from 'node:fs'; test('unfiltered assertion', () => writeFileSync(${JSON.stringify(marker)}, 'ran'));\n`);
    writeFileSync(join(f.root, "scripts/test-registry.json"), JSON.stringify({ schemaVersion: 1, entries: {
      [f.file]: "standalone", ...Object.fromEntries(packageFiles.map(file => [file, "package"])),
    } }));
    f.git("add", "scripts/test-registry.json", "packages"); f.git("commit", "--quiet", "-m", "runner files"); f.sha = f.git("rev-parse", "HEAD");
    const actions = { runId: "1234", attempt: "1", workflowRef: "avenoxai/serai/.github/workflows/full.yml@refs/heads/land/fixture" };
    const env = { ...f.env, GITHUB_RUN_ID: actions.runId, GITHUB_RUN_ATTEMPT: actions.attempt, GITHUB_WORKFLOW_REF: actions.workflowRef, NODE_TEST_CONTEXT: "child-v8" };
    const legs = [
      { kind: "standalone", packageName: "-", shard: "1/1", cwd: f.root, file: f.file },
      ...packageFiles.map((file, index) => ({ kind: "package", packageName: "@serai/fixture", shard: `${index + 1}/2`, cwd: join(f.root, directory), file: resolve(f.root, file) })),
    ];
    const reports = legs.map((leg, index) => {
      const output = join(f.root, ".git", `runner-${index}.json`);
      const status = runObservedRunnerLeg({ ...leg, root: f.root, env, output, command: process.execPath, args: ["--test", leg.file] });
      assert.equal(status, 0);
      return readEvidenceJson(output);
    });
    const contract = { candidate: captureGateCandidate(f.root, f.env), declaration: declaredGateTests(f.root, ["standalone", "package", "fast"]), configuredTestFiles: packageFiles,
      legs: [{ kind: "standalone", directory: "", shard: "1/1", command: { program: process.execPath, args: ["--test", f.file] } },
        ...["1/2", "2/2"].map((shard, index) => ({ kind: "package", directory, package: "@serai/fixture", shard,
          command: { program: process.execPath, args: ["--test", resolve(f.root, packageFiles[index])] } }))] };
    const runnerObservation = { schema: "serai.full-ready-observation.v1", candidateSha: f.sha, actions, jobs: { quality: "success", standalone: "success", packages: "success" } };
    const input = { candidateSha: f.sha, actions, runnerObservation, contract, reports };
    const joined = joinGateEvidence(input);
    assert.equal(joined.status, "PASSED", JSON.stringify(joined));
    assert.equal(joined.fullRunnerComplete, true); assert.equal(joined.exactCandidateComplete, true); assert.equal(joined.landingReady, false);
    assert.equal(existsSync(marker), true);
    assert.deepEqual(joined.observedTestFiles.map(row => row.file).sort(), [f.file, ...packageFiles].sort());
    const missing = joinGateEvidence({ ...input, reports: reports.slice(1) });
    assert.equal(missing.status, "INCOMPLETE"); assert.deepEqual(missing.missingLegs, ["standalone"]);
    const pending = joinGateEvidence({ ...input, runnerObservation: null });
    assert.equal(pending.exactCandidateComplete, false);
    assert.equal(joinGateEvidence({ ...input, reports: [] }).fullRunnerComplete, false, "a needs:success snapshot cannot fill file evidence");
    for (const mutation of [
      value => value[1].metadata.actions.runId = "old",
      value => value[1].metadata.actions.attempt = "2",
      value => value[1].metadata.actions.workflowRef = "foreign/.github/workflows/full.yml@refs/heads/main",
      value => value[1].declaration.files.pop(),
      value => value[1].steps[0].args.push("--test-name-pattern=passes"),
      value => value[1].candidate.before.head = "d".repeat(40),
      value => value.push(structuredClone(value[0])),
    ]) {
      const changed = structuredClone(reports); mutation(changed);
      assert.equal(joinGateEvidence({ ...input, reports: changed }).status, "INVALID");
    }
    const suppressed = structuredClone(reports); suppressed[1].steps[0].observations = [];
    assert.equal(joinGateEvidence({ ...input, reports: suppressed }).exactCandidateComplete, false);
    const dirty = structuredClone(contract); dirty.candidate.clean = false;
    assert.equal(joinGateEvidence({ ...input, contract: dirty }).status, "INVALID");
    const altered = structuredClone(contract); altered.candidate.inputs["scripts/test-registry.json"] = "0".repeat(64);
    assert.equal(joinGateEvidence({ ...input, contract: altered }).status, "INVALID");
    assert.equal(joinGateEvidence({ ...input, now: Number.NaN }).status, "INVALID");
    rmSync(marker);
    const filteredPath = join(f.root, ".git", "filtered.json");
    assert.equal(runObservedRunnerLeg({ ...legs[1], root: f.root, env, output: filteredPath, command: process.execPath,
      args: ["--test", "--test-name-pattern=passes", legs[1].file] }), 0);
    assert.equal(existsSync(marker), false, "the second real assertion did not execute");
    const filtered = readEvidenceJson(filteredPath);
    assert.equal(filtered.steps[0].observations[0].files[0].counts.passed, 1);
    const narrowed = joinGateEvidence({ ...input, reports: [reports[0], filtered, reports[2]] });
    assert.equal(narrowed.status, "INVALID"); assert.match(narrowed.reasons.join(" "), /command differs/);
    const cancelled = structuredClone(runnerObservation); cancelled.jobs.packages = "cancelled";
    assert.equal(joinGateEvidence({ ...input, runnerObservation: cancelled }).status, "CANCELLED");
    const failed = structuredClone(runnerObservation); failed.jobs.quality = "failure";
    assert.equal(joinGateEvidence({ ...input, runnerObservation: failed }).status, "FAILED");
    const failedCommand = structuredClone(reports); failedCommand[1].steps[0].state = "failed"; failedCommand[1].steps[0].exitCode = 1; failedCommand[1].steps[0].observations = [];
    assert.equal(joinGateEvidence({ ...input, reports: failedCommand }).status, "FAILED");
    const cancelledCommand = structuredClone(reports); cancelledCommand[1].steps[0].state = "cancelled"; cancelledCommand[1].steps[0].exitCode = 143; cancelledCommand[1].steps[0].observations = [];
    assert.equal(joinGateEvidence({ ...input, reports: cancelledCommand }).status, "CANCELLED");
    const local = observationGate(f); local.reuse({ head: f.sha, tree: local.report.candidate.before.tree, at: new Date().toISOString() }); local.complete();
    const cannotBorrow = joinGateEvidence({ ...input, runnerObservation: null, reports: [local.report] });
    assert.equal(cannotBorrow.fullRunnerComplete, false); assert.equal(cannotBorrow.missingLegs.length, 3);
    assert.equal(cannotBorrow.supplemental[0].reused.length, fullEvidenceSteps().length);
  } finally { f.cleanup(); }
});

test("the checked-in FULL workflow satisfies the runner command contract with the durations reporter", () => {
  // The join admits one exact package recipe. FULL also carries the per-test timeout reporter, so a
  // change to either side alone must fail here instead of at the operator's join.
  const checkout = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const contract = readRunnerEvidenceContract(checkout);
  const packageLegs = contract.legs.filter(leg => leg.kind === "package");
  assert.ok(packageLegs.length > 0);
  for (const leg of packageLegs) {
    assert.deepEqual(leg.command.args.slice(3, 6), ["--maxWorkers=2", "--reporter=default", "--reporter=json"]);
    assert.equal(leg.command.args[6], "--reporter=../../scripts/vitest-test-durations.mjs");
  }
  const workflow = readFileSync(join(checkout, ".github/workflows/full.yml"), "utf8");
  assert.match(workflow, /export SERAI_TEST_DURATIONS_PATH="\$RUNNER_TEMP\/serai-gate-results\/tests-durations\.json"/u);
});

test("configured inventory includes unregistered tracked TSX files and rejects dynamic discovery", () => {
  const f = fixture();
  try {
    const directory = "packages/fixture";
    mkdirSync(join(f.root, directory, "test"), { recursive: true });
    symlinkSync(join(repoRoot, "node_modules"), join(f.root, "node_modules"), "dir");
    const file = `${directory}/test/unregistered.test.tsx`;
    writeFileSync(join(f.root, file), "// Tracked, available to Vitest, deliberately absent from registry.\n");
    writeFileSync(join(f.root, directory, "vitest.config.ts"), "export default defineConfig({test:{include:['test/**/*.test.ts','test/**/*.test.tsx']}});\n");
    f.git("add", "packages"); f.git("commit", "--quiet", "-m", "configured fixture");
    assert.deepEqual(configuredPackageTestFiles(f.root, [{ directory }]), [file]);
    writeFileSync(join(f.root, directory, "vitest.config.ts"), "export default defineConfig({test:{include:computeIncludes()}});\n");
    assert.throws(() => configuredPackageTestFiles(f.root, [{ directory }]), /unsupported include/);
  } finally { f.cleanup(); }
});

test("join retains extra executed files and exposes an unregistered configured inventory gap", () => {
  const f = fixture();
  try {
    const directory = "packages/fixture";
    const extra = `${directory}/test/unregistered.test.mjs`;
    mkdirSync(join(f.root, directory, "test"), { recursive: true });
    writeFileSync(join(f.root, extra), passSource);
    f.git("add", "packages"); f.git("commit", "--quiet", "-m", "unregistered fixture"); f.sha = f.git("rev-parse", "HEAD");
    const actions = { runId: "1234", attempt: "1", workflowRef: "avenoxai/serai/.github/workflows/full.yml@refs/heads/land/fixture" };
    const env = { ...f.env, GITHUB_RUN_ID: actions.runId, GITHUB_RUN_ATTEMPT: actions.attempt, GITHUB_WORKFLOW_REF: actions.workflowRef };
    const legs = [{ kind: "standalone", directory: "", shard: "1/1", package: "-", command: { program: process.execPath, args: ["--test", f.file] } },
      { kind: "package", directory, shard: "1/1", package: "@serai/fixture", command: { program: process.execPath, args: ["--test", resolve(f.root, extra)] } }];
    const reports = legs.map((leg, index) => {
      const output = join(f.root, ".git", `extra-${index}.json`);
      assert.equal(runObservedRunnerLeg({ ...leg, root: f.root, cwd: resolve(f.root, leg.directory), env, output,
        packageName: leg.package, command: leg.command.program, args: leg.command.args }), 0);
      return readEvidenceJson(output);
    });
    const contract = { candidate: captureGateCandidate(f.root, f.env), declaration: declaredGateTests(f.root, ["standalone", "package", "fast"]), configuredTestFiles: [extra], legs };
    const runnerObservation = { schema: "serai.full-ready-observation.v1", candidateSha: f.sha, actions, jobs: { quality: "success", standalone: "success", packages: "success" } };
    const input = { candidateSha: f.sha, actions, contract, reports, runnerObservation };
    const result = joinGateEvidence(input);
    assert.equal(result.status, "INCOMPLETE"); assert.equal(result.exactCandidateComplete, false);
    assert.deepEqual(result.extraObservedTestFiles, [extra]); assert.deepEqual(result.unregisteredTestFiles, [extra]);
    assert.ok(result.observedTestFiles.some(row => row.file === extra && row.counts.passed === 1));
    const suppressed = structuredClone(reports); suppressed[1].steps[0].observations = [];
    assert.deepEqual(joinGateEvidence({ ...input, reports: suppressed }).missingTestFiles, [extra]);
  } finally { f.cleanup(); }
});

test("join CLI ignores a manifest-supplied clock that would revive stale evidence", () => {
  const f = fixture();
  try {
    symlinkSync(join(repoRoot, "node_modules"), join(f.root, "node_modules"), "dir");
    const yaml = createRequire(join(repoRoot, "packages/core/package.json"))("yaml");
    const workflow = yaml.parse(readFileSync(join(repoRoot, ".github/workflows/full.yml"), "utf8"));
    workflow.jobs.packages.strategy.matrix.include = [{ package: "@serai/fixture", directory: "packages/fixture", shard: "1/1" }];
    mkdirSync(join(f.root, ".github/workflows"), { recursive: true }); mkdirSync(join(f.root, "packages/fixture"), { recursive: true });
    mkdirSync(join(f.root, "packages/core"));
    symlinkSync(join(repoRoot, "packages/core/node_modules"), join(f.root, "packages/core/node_modules"), "dir");
    writeFileSync(join(f.root, ".github/workflows/full.yml"), JSON.stringify(workflow));
    writeFileSync(join(f.root, "packages/fixture/vitest.config.ts"), "export default defineConfig({test:{include:['test/**/*.test.ts']}});\n");
    f.git("add", ".github", "packages"); f.git("commit", "--quiet", "-m", "fixture contract"); f.sha = f.git("rev-parse", "HEAD");
    const evidence = observationGate(f); drive(f, evidence);
    const stale = JSON.parse(JSON.stringify(evidence.report, (_key, value) => typeof value === "string" && /^\d{4}-\d\d-\d\dT/u.test(value) ? new Date(Date.parse(value) - 2 * 86400_000).toISOString() : value));
    const staleFile = join(f.root, ".git", "stale.json"); writeFileSync(staleFile, JSON.stringify(stale));
    const manifest = join(f.root, ".git", "manifest.json");
    writeFileSync(manifest, JSON.stringify({ candidateSha: f.sha, actions: { runId: "1234", attempt: "1", workflowRef: "avenoxai/serai/.github/workflows/full.yml@refs/heads/main" },
      evidenceFiles: [staleFile], now: Date.parse(stale.finishedAt) + 1000 }));
    const child = spawnSync(process.execPath, [join(here, "gate-evidence-join.mjs"), manifest, f.root], { env: f.env, encoding: "utf8" });
    assert.equal(child.status, 2, child.stderr);
    const result = JSON.parse(child.stdout); assert.equal(result.status, "INVALID"); assert.match(result.reasons.join(" "), /stale/);
  } finally { f.cleanup(); }
});

test("FULL ready emits machine-readable outcomes before unchanged fail-closed checks", () => {
  const source = readFileSync(join(repoRoot, ".github/workflows/full.yml"), "utf8");
  const command = source.slice(source.indexOf("          printf 'FULL candidate:")).split("\n").map(line => line.slice(10)).join("\n");
  const sha = "b".repeat(40);
  for (const value of ["success", "failure", "cancelled", "skipped", ""]) {
    const child = spawnSync("bash", ["-e", "-c", command], { env: { ...cleanEnv(), CANDIDATE_SHA: sha, QUALITY_RESULT: value, STANDALONE_RESULT: "success", PACKAGES_RESULT: "success" }, encoding: "utf8" });
    const observation = JSON.parse(child.stdout.split("\n").find(line => line.startsWith('{"schema":')));
    const result = summarizeFullReadyObservation(observation, { candidateSha: sha });
    assert.equal(child.status === 0, value === "success");
    assert.equal(result.status === "PASSED", value === "success");
    assert.equal(result.landingReady, false);
    assert.equal(summarizeFullReadyObservation(observation, { candidateSha: "c".repeat(40) }).status, "INVALID");
  }
});


test("reporter injection retains the planned command identity for progress summaries", async () => {
  const f = fixture();
  try {
    const command = { program: "node", args: ["--test", f.file] };
    const plan = { tier: "fast", localOnly: true, tests: [f.file], packages: [], commands: [command] };
    const evidence = planGateEvidence(plan, { root: f.root, env: f.env });
    const completed = new Set();
    await executePlan(plan, { root: f.root, env: f.env, evidence, run: (child, options) => {
      assert.ok(child.args.some(arg => arg.startsWith("--test-reporter=")));
      const result = spawnSync(process.execPath, child.args, { cwd: options.root, env: { ...f.env, ...child.env }, encoding: "utf8" });
      if (result.status === 0) completed.add(gateCommandKey(options.plannedCommand ?? child));
      return result;
    } });
    evidence.complete();
    const summary = renderGateSummary(plan, { completed, outcome: "passed" });
    assert.match(summary, /passed.*node --test/su);
    assert.ok(!summary.includes("did not finish"), summary);
  } finally { f.cleanup(); }
});

test("joined supplemental cancellation stays cancelled", () => {
  const f = fixture();
  try {
    const supplemental = observationGate(f);
    drive(f, supplemental, { outcomes: { "test:e2e": 143 } });
    const actions = { runId: "1234", attempt: "1", workflowRef: "avenoxai/serai/.github/workflows/full.yml@refs/heads/land/fixture" };
    const contract = { candidate: captureGateCandidate(f.root, f.env), declaration: declaredGateTests(f.root, ["standalone", "package", "fast"]), configuredTestFiles: [],
      legs: [{ kind: "standalone", directory: "", shard: "1/1", command: { program: "node", args: ["--test", f.file] } }] };
    const joined = joinGateEvidence({ candidateSha: f.sha, actions, contract, reports: [supplemental.report] });
    assert.equal(joined.status, "CANCELLED");
    assert.equal(joined.exactCandidateComplete, false);
  } finally { f.cleanup(); }
});


test("evidence CLIs reached through a symlink execute and fail closed", () => {
  const f = fixture();
  try {
    for (const [name, args, code] of [
      ["gate-evidence.mjs", [join(f.root, ".git", "missing.json"), f.sha], 2],
      ["gate-evidence-join.mjs", [join(f.root, ".git", "missing.json"), f.root], 2],
      ["gate-runner-evidence.mjs", [], 1],
    ]) {
      const alias = join(f.root, ".git", `alias-${name}`);
      symlinkSync(join(here, name), alias);
      const result = spawnSync(process.execPath, [alias, ...args], { env: f.env, encoding: "utf8" });
      assert.equal(result.status, code, `${name}: ${result.stdout}${result.stderr}`);
      assert.ok(result.stdout || result.stderr, "the CLI must report its error");
    }
  } finally { f.cleanup(); }
});
