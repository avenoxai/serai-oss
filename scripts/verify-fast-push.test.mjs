import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { EGRESS_ROOTS, egressInventory } from "./check-egress-ratchet.mjs";
import { planFastGate, renderGateSummary, fullDeferralLines } from "./verify-fast.mjs";

const { parse } = createRequire(new URL("../packages/core/package.json", import.meta.url))("yaml");
const source = readFileSync(new URL("../.github/workflows/full.yml", import.meta.url), "utf8");
const workflow = parse(source);
const deltaSource = readFileSync(new URL("../.github/workflows/full-delta.yml", import.meta.url), "utf8");
const deltaWorkflow = parse(deltaSource);
const packages = [{ path: "packages/core", name: "@serai/core", dependencies: [] }];
function fixture(t, mode = "green") {
  const root = mkdtempSync(join(tmpdir(), "serai-push-plan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home"); mkdirSync(home);
  const bin = join(root, "bin"); mkdirSync(bin);
  const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" };
  for (const key of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|CONFIG_PARAMETERS)$/u.test(key)) delete env[key];
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  git("init", "-q"); git("remote", "add", "origin", "https://github.com/fixture/serai.git");
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, ".github/workflows/full.yml"), source);
  const candidateDeltaWorkflow = structuredClone(deltaWorkflow);
  if (mode.startsWith("delta-candidate-step")) candidateDeltaWorkflow.jobs.plan.steps.push({ name: "Candidate-only required preflight", run: "true" });
  writeFileSync(join(root, ".github/workflows/full-delta.yml"), JSON.stringify(candidateDeltaWorkflow));
  writeFileSync(join(root, ".gitignore"), "home/\nbin/\nevidence.json\ndelta.json\ngh-calls.jsonl\n");
  for (const path of EGRESS_ROOTS) {
    mkdirSync(join(root, path), { recursive: true });
    writeFileSync(join(root, path, "fixture.ts"), "export {};\n");
  }
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, "scripts/quality-ratchet-baseline.json"), JSON.stringify({ egress: egressInventory([]).summary }));
  git("add", "apps", "packages", "scripts");
  git("add", ".github", ".gitignore"); git("commit", "-qm", "chore: fixture");
  const sha = git("rev-parse", "HEAD");
  const branch = "land/reviewed";
  const jobs = Object.entries(workflow.jobs).flatMap(([id, job]) => (job.strategy?.matrix.include ?? [{}]).map(matrix => ({
    name: (job.name ?? id).replace(/\$\{\{\s*matrix\.(\w+)\s*\}\}/gu, (_, key) => matrix[key]),
    status: "completed", conclusion: "success",
    steps: job.steps.map(step => ({ name: step.name, status: "completed", conclusion: step.if?.includes("matrix.package") && ![...step.if.matchAll(/matrix\.package == '([^']+)'/gu)].some(match => match[1] === matrix.package) ? "skipped" : "success" })),
  })));
  const view = { databaseId: 7, headSha: sha, headBranch: branch, event: "push", workflowName: "FULL", status: "completed", conclusion: "success", jobs };
  if (mode === "aggregator-only") view.jobs = jobs.filter(job => job.name === "FULL ready");
  if (mode === "missing-shard") view.jobs = jobs.filter(job => job.name !== "@serai/core 2/2");
  if (mode === "skipped-step") jobs[0].steps.find(step => step.name === "pnpm typecheck").conclusion = "skipped";
  if (mode === "wrong-sha") view.headSha = "f".repeat(40);
  if (mode === "wrong-view") view.event = "workflow_dispatch";
  if (mode === "pending") view.status = "in_progress";
  if (mode === "red") view.conclusion = "failure";
  if (mode === "wrong-branch") view.headBranch = "feature/unreviewed";
  const cliJob = jobs.find(job => job.name === "@serai/cli 1/4");
  const crossBuild = "Build the CLI and MCP server for cross-process suites";
  if (mode === "missing-build") cliJob.steps = cliJob.steps.filter(step => step.name !== crossBuild);
  if (mode === "skipped-build") cliJob.steps.find(step => step.name === crossBuild).conclusion = "skipped";
  if (mode === "failed-build") cliJob.steps.find(step => step.name === crossBuild).conclusion = "failure";
  if (mode === "duplicate-build") cliJob.steps.push({ ...cliJob.steps.find(step => step.name === crossBuild) });
  writeFileSync(join(root, "evidence.json"), JSON.stringify(view));
  // FULL delta evidence: no FULL push run on the SHA, one successful delta run on land-delta/**.
  const legs = Object.fromEntries(jobs.filter(job => job.name === "quality" || job.name === "standalone").map(job => [job.name, job]));
  const evidenceWorkflow = mode === "delta-candidate-step-present" ? candidateDeltaWorkflow : deltaWorkflow;
  const deltaJobs = Object.entries(evidenceWorkflow.jobs).flatMap(([id, job]) => (id === "packages"
    ? [{ package: "@serai/cli", part: "1/1" }, { package: "@serai/core", part: "1/1" }] : [{}]).map(matrix => ({
    name: (job.name ?? id).replace(/\$\{\{\s*matrix\.(\w+)\s*\}\}/gu, (_, key) => matrix[key]),
    status: "completed", conclusion: "success",
    steps: job.steps.map(step => ({ name: step.name, status: "completed", conclusion: step.if?.includes("matrix.package")
      && ![...step.if.matchAll(/matrix\.package == '([^']+)'/gu)].some(match => match[1] === matrix.package) ? "skipped" : "success" })),
  })));
  const deltaView = { databaseId: 8, headSha: sha, headBranch: "land-delta/reviewed", event: "workflow_dispatch", workflowName: "FULL delta", status: "completed", conclusion: "success", jobs: deltaJobs };
  const deltaJob = kind => deltaView.jobs.find(job => kind === "package" ? job.name === "@serai/cli delta 1/1" : job.name === (kind === "ready" ? "FULL ready" : kind));
  const brokenSteps = /^delta-(plan|package|ready)-(empty|missing|skipped|duplicate)$/u.exec(mode);
  if (brokenSteps) {
    const job = deltaJob(brokenSteps[1]);
    if (brokenSteps[2] === "empty") job.steps = [];
    if (brokenSteps[2] === "missing") job.steps.splice(0, 1);
    if (brokenSteps[2] === "skipped") job.steps.forEach(step => { step.conclusion = "skipped"; });
    if (brokenSteps[2] === "duplicate") job.steps.push({ ...job.steps[0] });
  }
  if (mode.startsWith("delta-tests-")) {
    const job = deltaJob("package");
    const step = job.steps.find(step => step.name === "Run the planned package tests and preserve the actual exit code");
    if (mode === "delta-tests-missing") job.steps = job.steps.filter(actual => actual !== step);
    if (mode === "delta-tests-skipped") step.conclusion = "skipped";
    if (mode === "delta-tests-duplicate") job.steps.push({ ...step });
  }
  if (mode === "delta-red-leg") deltaView.jobs[3] = { ...deltaView.jobs[3], conclusion: "failure" };
  if (mode === "delta-no-plan") deltaView.jobs = deltaView.jobs.filter(job => job.name !== "plan");
  if (mode === "delta-no-package-leg") deltaView.jobs = deltaView.jobs.filter(job => !job.name.includes(" delta "));
  if (mode === "delta-skipped-typecheck") deltaView.jobs[1] = { ...legs.quality, steps: legs.quality.steps.map(step => step.name === "pnpm typecheck" ? { ...step, conclusion: "skipped" } : step) };
  if (mode === "delta-wrong-branch") deltaView.headBranch = "land/reviewed";
  if (mode === "delta-wrong-event") deltaView.event = "push";
  if (mode === "delta-extra-job") deltaView.jobs.push({ name: "something else", status: "completed", conclusion: "success", steps: [] });
  const deltaCliJob = deltaView.jobs.find(job => job.name === "@serai/cli delta 1/1");
  if (mode === "delta-missing-build") deltaCliJob.steps = deltaCliJob.steps.filter(step => step.name !== crossBuild);
  if (mode === "delta-skipped-build") deltaCliJob.steps.find(step => step.name === crossBuild).conclusion = "skipped";
  if (mode === "delta-failed-build") deltaCliJob.steps.find(step => step.name === crossBuild).conclusion = "failure";
  if (mode === "delta-duplicate-build") deltaCliJob.steps.push({ ...deltaCliJob.steps.find(step => step.name === crossBuild) });
  if (mode === "delta-unknown-package") deltaCliJob.name = "@serai/new delta 1/1";
  const deltaCoreJob = deltaView.jobs.find(job => job.name === "@serai/core delta 1/1");
  if (mode === "delta-part-missing" || mode === "delta-part-inconsistent" || mode === "delta-part-complete") deltaCoreJob.name = "@serai/core delta 1/2";
  if (mode === "delta-part-inconsistent") deltaView.jobs.push({ ...deltaCoreJob, name: "@serai/core delta 2/3" });
  if (mode === "delta-part-duplicate") deltaView.jobs.push({ ...deltaCoreJob });
  if (mode === "delta-part-complete") deltaView.jobs.push({ ...deltaCoreJob, name: "@serai/core delta 2/2" });
  writeFileSync(join(root, "delta.json"), JSON.stringify(deltaView));
  writeFileSync(join(bin, "gh"), `#!${process.execPath}\nconst fs = require('node:fs');\nconst a = process.argv.slice(2);\nfs.appendFileSync('gh-calls.jsonl', JSON.stringify(a)+'\\n');\nif (${JSON.stringify(mode)} === 'unavailable') process.exit(1);\nconst delta = ${JSON.stringify(mode)}.startsWith('delta');\nconst view = JSON.parse(fs.readFileSync('evidence.json'));\nconst deltaView = JSON.parse(fs.readFileSync('delta.json'));\nconst redFull = ${JSON.stringify(mode)} === 'delta-red-full' ? [{ ...view, databaseId: 9, conclusion: 'failure' }] : [];\nif (a[1] === 'list' && a.includes('full-delta.yml')) console.log(JSON.stringify(delta ? [deltaView] : []));\nelse if (a[1] === 'list') console.log(JSON.stringify(delta ? redFull : [view]));\nelse if (a[2] === '8') console.log(JSON.stringify(deltaView));\nelse console.log(JSON.stringify(view));\n`, { mode: 0o755 });
  env.PATH = `${bin}:${process.env.PATH}`;
  const updates = [ { localRef: "HEAD", localSha: sha, remoteRef: "refs/heads/main", remoteSha: "a".repeat(40) } ];
  const options = { root, env, push: { updates, remoteName: "origin", remoteUrl: "https://github.com/fixture/serai.git" } };
  const plan = () => planFastGate(["packages/core/src/example.ts"], packages, false, options);
  const calls = () => { try { return readFileSync(join(root, "gh-calls.jsonl"), "utf8").trim().split("\n").map(JSON.parse); } catch { return []; } };
  return { root, env, sha, jobs, view, git, options, updates, plan, calls };
}

test("land/** pushes keep cheap guardrails and defer laptop FULL without querying gh", t => {
  const f = fixture(t); f.updates[0].remoteRef = "refs/heads/land/candidate";
  const plan = f.plan();
  assert.equal(plan.tier, "full-deferred");
  assert.deepEqual(plan.commands, [{ program: "node", args: ["scripts/quality-fast.mjs", "--committed", "--commit", f.sha] }]);
  assert.match(plan.reason, /exact SHA/i);
  assert.equal(f.calls().length, 0);
  const summary = renderGateSummary(plan);
  assert.match(summary, /FULL (?:coverage is )?pending in CI/u);
  assert.doesNotMatch(summary, /FULL evidence checked|evidence.*validated/u);
  assert.doesNotMatch(summary, /--defer-full/u);
  const notice = fullDeferralLines({ GITHUB_ACTIONS: "true", SERAI_GATE_SUMMARY: "1" }, plan);
  assert.ok(notice.some(line => line.startsWith("::notice title=FULL deferred::")));
  assert.equal(f.calls().length, 0, "summary rendering does not query evidence either");
});
test("main pushes defer FULL only after hook-owned exact SHA gh validation", t => {
  const f = fixture(t); const plan = f.plan();
  assert.equal(plan.tier, "full-deferred");
  assert.match(plan.reason, /verified.*FULL/i);
  assert.equal(f.calls().length, 2);
  for (const call of f.calls()) assert.equal(call[call.indexOf("--repo") + 1], "github.com/fixture/serai");
  assert.ok(f.calls()[0].includes(f.sha));
  const summary = renderGateSummary(plan);
  assert.match(summary, /FULL evidence checked for this push/u);
  assert.doesNotMatch(summary, /pending in CI|FULL coverage is deferred|--defer-full/u);
  assert.deepEqual(fullDeferralLines({ GITHUB_ACTIONS: "true", SERAI_GATE_SUMMARY: "1" }, plan), [`verify:fast: ${plan.reason}`]);
});
for (const mode of ["aggregator-only", "missing-shard", "skipped-step", "wrong-sha", "wrong-view", "pending", "red", "wrong-branch", "unavailable", "missing-build", "skipped-build", "failed-build", "duplicate-build"]) {
  test(`main keeps local FULL for unusable CI evidence: ${mode}`, t => {
    const f = fixture(t, mode);
    assert.equal(f.plan().tier, "full");
  });
}
test("main accepts a successful FULL delta run on land-delta/** for the exact SHA", t => {
  const f = fixture(t, "delta");
  const plan = f.plan();
  assert.equal(plan.tier, "full-deferred");
  assert.match(plan.reason, /verified.*FULL/i);
  assert.ok(f.calls().some(call => call.includes("full-delta.yml") && call.includes(f.sha)));
});
for (const mode of ["delta-red-full", "delta-red-leg", "delta-no-plan", "delta-no-package-leg", "delta-skipped-typecheck", "delta-wrong-branch", "delta-wrong-event", "delta-extra-job", "delta-missing-build", "delta-skipped-build", "delta-failed-build", "delta-duplicate-build", "delta-unknown-package", "delta-candidate-step-missing", "delta-tests-missing", "delta-tests-skipped", "delta-tests-duplicate", "delta-part-missing", "delta-part-inconsistent", "delta-part-duplicate",
  ...["plan", "package", "ready"].flatMap(job => ["empty", "missing", "skipped", "duplicate"].map(kind => `delta-${job}-${kind}`))]) {
  test(`main keeps local FULL for unusable FULL delta evidence: ${mode}`, t => {
    const f = fixture(t, mode);
    assert.equal(f.plan().tier, "full");
  });
}
test("FULL delta requires and accepts additional steps from the exact candidate workflow", t => {
  const f = fixture(t, "delta-candidate-step-present");
  assert.equal(f.plan().tier, "full-deferred");
});
test("FULL delta accepts all numbered parts with consistent totals and matrix skips", t => {
  const f = fixture(t, "delta-part-complete");
  assert.equal(f.plan().tier, "full-deferred");
});
test("land-delta/** candidate pushes keep cheap guardrails without querying gh", t => {
  const f = fixture(t); f.updates[0].remoteRef = "refs/heads/land-delta/candidate";
  const plan = f.plan();
  assert.equal(plan.tier, "full-deferred");
  assert.equal(f.calls().length, 0);
});
for (const ref of ["refs/heads/feature", "refs/heads/landish/train", "refs/tags/land/train", "refs/heads/land-deltas/train"]) {
  test(`ordinary push keeps today's FULL plan: ${ref}`, t => {
    const f = fixture(t); f.updates[0].remoteRef = ref;
    assert.equal(f.plan().tier, "full"); assert.equal(f.calls().length, 0);
  });
}
test("mixed destinations, wrong pushed SHA, dirty tree and wrong remote cannot defer FULL", t => {
  const f = fixture(t);
  f.updates.push({ ...f.updates[0], remoteRef: "refs/heads/other" });
  assert.equal(f.plan().tier, "full"); f.updates.pop();
  f.updates[0].localSha = "0".repeat(39) + "1"; assert.equal(f.plan().tier, "full");
  f.updates[0].localSha = f.sha;
  f.options.push.remoteUrl = "https://github.com/other/repo.git"; assert.equal(f.plan().tier, "full");
  f.options.push.remoteUrl = "https://github.com/fixture/serai.git";
  writeFileSync(join(f.root, "dirty.txt"), "dirty"); assert.equal(f.plan().tier, "full");
  assert.equal(f.calls().length, 0);
});
test("direct verify:fast and forced FULL keep today's plan", t => {
  const f = fixture(t);
  delete f.options.push;
  assert.equal(f.plan().tier, "full");
  assert.equal(f.calls().length, 0);
});

test("pre-push parser uses all four Git fields and refuses malformed ref updates", async () => {
  const { parsePushUpdates } = await import("./push-full-evidence.mjs");
  const sha = "a".repeat(40), zero = "0".repeat(40);
  assert.deepEqual(parsePushUpdates(`HEAD ${sha} refs/heads/land/train ${zero}\n`), [{ localRef: "HEAD", localSha: sha, remoteRef: "refs/heads/land/train", remoteSha: zero }]);
  assert.deepEqual(parsePushUpdates(""), []);
  for (const line of ["HEAD bad refs/heads/main bad", `HEAD ${sha} refs/heads/main`, `HEAD ${sha} refs/heads/main ${zero} extra`]) assert.throws(() => parsePushUpdates(line));
});
test("mixed main and land destinations require hook-owned FULL evidence; deletion-only land pushes stay cheap", t => {
  const f = fixture(t);
  f.updates.push({ ...f.updates[0], remoteRef: "refs/heads/land/second" });
  assert.equal(f.plan().tier, "full-deferred"); assert.equal(f.calls().length, 2);
  f.updates.splice(0, 1); f.updates[0].localSha = "0".repeat(40);
  assert.equal(f.plan().tier, "full-deferred"); assert.equal(f.calls().length, 2);
  f.updates[0].remoteRef = "refs/heads/main";
  assert.equal(f.plan().tier, "full");
});
test("index-hidden work and an unsupported candidate workflow retain local FULL", t => {
  const f = fixture(t);
  f.git("update-index", "--assume-unchanged", ".github/workflows/full.yml");
  assert.equal(f.plan().tier, "full"); assert.equal(f.calls().length, 0);
  f.git("update-index", "--no-assume-unchanged", ".github/workflows/full.yml");
  writeFileSync(join(f.root, ".github/workflows/full.yml"), source.replace("if: always()", "if: github.ref == 'refs/heads/main'"));
  f.git("add", ".github/workflows/full.yml"); f.git("commit", "-qm", "chore: unsupported conditional job");
  f.updates[0].localSha = f.git("rev-parse", "HEAD");
  assert.equal(f.plan().tier, "full"); assert.equal(f.calls().length, 0);
});
test("CI-backed cheap guardrails retain the FAST deadline and test-lock settings", async t => {
  const { executePlan } = await import("./verify-fast.mjs");
  const f = fixture(t); f.updates[0].remoteRef = "refs/heads/land/candidate";
  const plan = f.plan(); const executions = [];
  // The pushed-commit egress check runs real Git under the same remaining budget before any
  // command, so the fake clock must leave it real time: 90 ms took 75-140 ms under ten-way load.
  await executePlan(plan, { root: f.root, env: f.env, startedAt: 0, now: () => 10, budgetMs: 60_000,
    run: async (command, settings) => { executions.push({ command, settings }); return { status: 0 }; } });
  assert.equal(executions.length, 1);
  assert.equal(executions[0].settings.timeout, 59_990);
  assert.equal(executions[0].command.env.SERAI_TEST_LOCK, "0");
  await assert.rejects(executePlan(plan, { root: f.root, env: f.env, startedAt: 0, now: () => 60_001, budgetMs: 60_000, run: () => { throw new Error("must not execute"); } }), /FAST budget exceeded/);
});
