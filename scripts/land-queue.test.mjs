import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { EGRESS_ROOTS, egressInventory } from "./check-egress-ratchet.mjs";

const script = fileURLToPath(new URL("./land-queue.mjs", import.meta.url));
const { parse } = createRequire(new URL("../packages/core/package.json", import.meta.url))("yaml");
const workflowSource = readFileSync(new URL("../.github/workflows/full.yml", import.meta.url), "utf8");
const workflow = parse(workflowSource);
const evidence = Object.entries(workflow.jobs).flatMap(([id, job]) =>
  (job.strategy?.matrix.include ?? [{}]).map(matrix => ({
    name: (job.name ?? id).replace(/\$\{\{\s*matrix\.(\w+)\s*\}\}/g, (_, key) => matrix[key]),
    status: "completed", conclusion: "success",
    steps: job.steps.map((step, index) => ({
      name: step.name ?? `Run ${(step.run ?? step.uses).split("\n")[0]}`,
      number: index + 2, status: "completed",
      conclusion: step.if?.includes("matrix.package") && ![...step.if.matchAll(/matrix\.package == '([^']+)'/gu)].some(match => match[1] === matrix.package) ? "skipped" : "success",
    })),
  })));
const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
const fakeGh = `#!/usr/bin/env node
const fs = require('node:fs');
const cp = require('node:child_process');
const a = process.argv.slice(2);
const stateFile = process.env.FIXTURE_STATE;
const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
s.calls.push(a);
const save = () => fs.writeFileSync(stateFile, JSON.stringify(s));
const value = flag => a[a.indexOf(flag) + 1];
const git = (...args) => cp.execFileSync(process.env.FIXTURE_GIT, args, { cwd: s.updater, encoding: 'utf8' }).trim();
const steps = [{ name: 'gate', status: 'completed', conclusion: 'success' }];
if (a[0] === 'run' && a[1] === 'list') {
  if (value('--workflow') !== 'full.yml' || value('--event') !== 'push' || !a.includes('--commit')) process.exit(19);
  if (!a.includes('--branch')) { save(); console.log(JSON.stringify(s.runs.map(r => ({ ...r, status: 'completed', conclusion: 'success' })))); process.exit(0); }
  const sha = value('--commit'), branch = value('--branch');
  if (git('--git-dir', s.origin, 'rev-parse', 'refs/heads/' + branch) !== sha) process.exit(20);
  let r = s.runs.find(r => r.headBranch === branch);
  if (!r) { r = { databaseId: s.runs.length + 1, headSha: sha, headBranch: branch, event: 'push', workflowName: 'FULL' }; s.runs.push(r); }
  save();
  // Wrong-SHA and wrong-branch runs must never satisfy the gate, even when returned first.
  const decoys = [{ ...r, headSha: '0'.repeat(40), databaseId: 999 }, { ...r, headBranch: 'land/other', databaseId: 998 }];
  console.log(JSON.stringify(s.mode === 'timeout' ? decoys : [...decoys, r]));
} else if (a[0] === 'run' && a[1] === 'view') {
  if (a.includes('--log-failed')) { save(); console.log(Array.from({ length: 100 }, (_, i) => 'CI failure line ' + i).join('\\n')); process.exit(0); }
  const r = s.runs.find(r => String(r.databaseId) === a[2]);
  if (!r) process.exit(21);
  if ((s.mode === 'moved' && s.runs.length === 1) || s.mode === 'exhausted') {
    git('pull', '--ff-only', 'origin', 'main');
    fs.writeFileSync(s.updater + '/race-' + s.runs.length + '.txt', 'main advanced');
    git('add', 'race-' + s.runs.length + '.txt'); git('commit', '-m', 'fix: concurrent main');
    git('push', 'origin', 'HEAD:refs/heads/main');
  }
  const red = s.mode === 'red';
  const job = (name, id) => ({ name, databaseId: id, status: 'completed', conclusion: red ? 'failure' : 'success', steps });
  let jobs = s.evidence.map((j, index) => ({ ...j, databaseId: index + 10, conclusion: red ? 'failure' : j.conclusion }));
  if (s.mode === 'aggregator-only') jobs = jobs.filter(j => j.name === 'FULL ready');
  if (s.mode === 'missing-shard') jobs = jobs.filter(j => j.name !== '@serai/cli 4/4');
  if (s.mode === 'required-skipped') jobs[0].steps.find(j => j.name.includes('typecheck')).conclusion = 'skipped';
  if (s.mode === 'missing-step') jobs[0].steps = jobs[0].steps.filter(j => !j.name.includes('typecheck'));
  if (s.mode === 'duplicate-job') jobs.push(jobs[0]);
  if (s.mode === 'empty') jobs = [];
  if (s.mode === 'skipped') jobs[0].conclusion = 'skipped';
  if (s.mode === 'zero-steps') jobs[0].steps = [];
  if (s.mode === 'all-skipped') jobs[0].steps = [{ name: 'gate', status: 'completed', conclusion: 'skipped' }];
  save();
  console.log(JSON.stringify({ ...r, headSha: s.mode === 'wrong-view' ? '0'.repeat(40) : r.headSha, status: 'completed', conclusion: red ? 'failure' : 'success', jobs, url: 'https://github.com/fixture/serai/actions/runs/' + r.databaseId }));
} else if (a[0] === 'pr' && ['comment', 'close'].includes(a[1])) {
  if (!s.runs.some(r => git('--git-dir', s.origin, 'rev-parse', 'refs/heads/main') === r.headSha)) process.exit(22);
  if (a[1] === 'comment') s.comments = [...(s.comments || []), fs.readFileSync(value('--body-file'), 'utf8')];
  save();
} else { save(); process.exit(23); }
`;

function fixture(t, mode = "green") {
  const dir = mkdtempSync(join(tmpdir(), "serai-land-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = join(dir, "origin.git"), clone = join(dir, "clone"), updater = join(dir, "updater");
  const bin = join(dir, "bin"), home = join(dir, "home"), stateFile = join(dir, "state.json"), gitLog = join(dir, "git.jsonl");
  mkdirSync(bin); mkdirSync(home);
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Train author", GIT_AUTHOR_EMAIL: "author@example.invalid", GIT_COMMITTER_NAME: "Queue tester", GIT_COMMITTER_EMAIL: "tester@example.invalid", FIXTURE_STATE: stateFile, FIXTURE_GIT: realGit, FIXTURE_GIT_LOG: gitLog, PRIVATE_ENV_SENTINEL: "must-not-be-printed", VITEST_MAX_FORKS: "2" };
  // Remove inherited Git repo/index/config selectors so fixtures cannot touch the lane.
  for (const key of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|CONFIG_PARAMETERS)$/.test(key)) delete env[key];
  const gitAt = (cwd, ...args) => execFileSync(realGit, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  gitAt(dir, "init", "--bare", "--initial-branch=main", origin);
  gitAt(dir, "clone", origin, clone);
  mkdirSync(join(clone, ".github/workflows"), { recursive: true });
  writeFileSync(join(clone, ".github/workflows/full.yml"), workflowSource);
  writeFileSync(join(clone, "shared.txt"), "base\n");
  gitAt(clone, "add", "shared.txt", ".github/workflows/full.yml"); gitAt(clone, "commit", "-m", "chore: base");
  gitAt(clone, "push", "origin", "main");
  const base = gitAt(clone, "rev-parse", "HEAD");
  gitAt(dir, "clone", origin, updater);
  gitAt(clone, "checkout", "-b", "reviewed");
  writeFileSync(join(clone, "feature.txt"), "reviewed feature\n");
  gitAt(clone, "add", "feature.txt"); gitAt(clone, "commit", "-m", "feat: reviewed one");
  writeFileSync(join(clone, "feature.txt"), "reviewed feature two\n");
  gitAt(clone, "add", "feature.txt"); gitAt(clone, "commit", "-m", "fix: reviewed two");
  const tip = gitAt(clone, "rev-parse", "HEAD");
  writeFileSync(stateFile, JSON.stringify({ mode, origin, updater, evidence, calls: [], runs: [] }));
  writeFileSync(join(bin, "gh"), fakeGh, { mode: 0o755 });
  writeFileSync(join(bin, "git"), `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.appendFileSync(process.env.FIXTURE_GIT_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');\nconst cp = require('node:child_process');\nconst state = JSON.parse(fs.readFileSync(process.env.FIXTURE_STATE, 'utf8'));\nconst args = process.argv.slice(2);\nif (state.mode === 'push-race' && args[0] === 'push' && args.at(-1).endsWith(':refs/heads/main') && !state.raced) {\n  const git = (...a) => cp.execFileSync(process.env.FIXTURE_GIT, a, { cwd: state.updater, stdio: 'pipe' });\n  git('pull', '--ff-only', 'origin', 'main');\n  fs.writeFileSync(state.updater + '/push-race.txt', 'main advanced during push');\n  git('add', 'push-race.txt'); git('commit', '-m', 'fix: main push race'); git('push', 'origin', 'HEAD:main');\n  state.raced = true; fs.writeFileSync(process.env.FIXTURE_STATE, JSON.stringify(state));\n}\nconst r = cp.spawnSync(process.env.FIXTURE_GIT, args, { stdio: 'inherit', env: process.env });\nprocess.exit(r.status ?? 1);\n`, { mode: 0o755 });
  env.PATH = `${bin}:${process.env.PATH}`;
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: clone, env, encoding: "utf8", timeout: 30_000 });
  const git = (...args) => gitAt(clone, ...args);
  const refs = () => gitAt(dir, "--git-dir", origin, "show-ref");
  const state = () => JSON.parse(readFileSync(stateFile, "utf8"));
  const calls = () => readFileSync(gitLog, "utf8").trim().split("\n").filter(Boolean).map(s => JSON.parse(s));
  const unchanged = () => {
    assert.equal(git("rev-parse", "HEAD"), tip);
    assert.equal(git("branch", "--show-current"), "reviewed");
    assert.equal(git("status", "--porcelain"), "");
    assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm).length, 1);
    assert.equal(calls().flat().some(a => ["--force", "--force-with-lease", "--no-verify"].includes(a) || a.startsWith("+")), false);
  };
  return { dir, origin, clone, updater, base, tip, env, run, git, gitAt, refs, state, calls, unchanged };
}
function succeeded(result) { assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}\n${result.error ?? ""}`); }

test("green lands the exact SHA linearly, preserves authors, confirms before deleting", t => {
  const f = fixture(t);
  succeeded(f.run("reviewed", "--apply", "--timeout", "3", "--poll", "1"));
  assert.equal(f.git("rev-parse", "origin/main"), f.tip);
  assert.equal(f.refs().includes("refs/heads/land/"), false);
  assert.equal(f.git("rev-list", "--merges", `${f.base}..origin/main`), "");
  assert.deepEqual(f.git("log", "--format=%an", `${f.base}..origin/main`).split("\n"), ["Train author", "Train author"]);
  const pushes = f.calls().filter(c => c[0] === "push");
  assert.equal(pushes.length, 3);
  assert.match(pushes[0].at(-1), /:refs\/heads\/land\/train-[0-9a-f-]+-[0-9a-f]{12}$/);
  assert.equal(pushes[1].at(-1), `${f.tip}:refs/heads/main`);
  const deletionIndex = f.calls().findIndex(c => c.includes("--delete"));
  assert.ok(f.calls().slice(0, deletionIndex).some(c => c[0] === "merge-base" && c.includes(f.tip) && c.includes("origin/main")));
  assert.equal(f.state().calls.some(c => c.includes("999") || c.includes("998")), false);
  f.unchanged();
});

test("CI red preserves complete failed-job evidence while reporting only the last 80 lines", t => {
  const f = fixture(t, "red"); const r = f.run("--apply", "--timeout", "3");
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stdout, /failing jobs: quality \(failure\)/);
  assert.match(r.stdout, /CI failure line 99/);
  assert.doesNotMatch(r.stdout, /CI failure line 19\b/);
  const saved = r.stdout.match(/Full failed-step log: (.+)/);
  assert.ok(saved, "complete failure evidence must remain available after the tail is printed");
  const savedLog = readFileSync(saved[1], "utf8");
  assert.match(savedLog, /CI failure line 0\b/);
  assert.match(savedLog, /CI failure line 19\b/);
  assert.match(savedLog, /CI failure line 99\b/);
  assert.match(f.refs(), /refs\/heads\/land\//);
  assert.equal(f.git("rev-parse", "origin/main"), f.base);
  assert.equal(f.calls().some(c => c[0] === "push" && c.at(-1).endsWith(":refs/heads/main")), false);
  f.unchanged();
});

test("main movement during CI rebases preserving every train commit and requires a new green", t => {
  const f = fixture(t, "moved");
  f.git("config", "rebase.updateRefs", "true");
  f.git("branch", "review-anchor", f.tip);
  const r = f.run(`${f.base}..${f.tip}`, "--apply", "--timeout", "3"); succeeded(r);
  assert.equal(f.state().runs.length, 2);
  const [first, second] = f.state().runs;
  assert.notEqual(first.headSha, second.headSha);
  assert.notEqual(first.headBranch, second.headBranch);
  assert.equal(f.git("rev-parse", "origin/main"), second.headSha);
  assert.equal(f.git("show", "origin/main:race-1.txt"), "main advanced");
  assert.equal(f.git("rev-parse", "review-anchor"), f.tip);
  assert.deepEqual(f.git("log", "-2", "--format=%s", "origin/main").split("\n"), ["fix: reviewed two", "feat: reviewed one"]);
  const mainPushes = f.calls().filter(c => c[0] === "push" && c.at(-1).endsWith(":refs/heads/main"));
  assert.deepEqual(mainPushes.map(c => c.at(-1)), [`${second.headSha}:refs/heads/main`]);
  assert.match(f.refs(), new RegExp(first.headBranch));
  assert.equal(f.refs().includes(second.headBranch), false);
  f.unchanged();
});

test("rebase conflict exits distinctly before any CI push and leaves original train intact", t => {
  const f = fixture(t);
  writeFileSync(join(f.clone, "shared.txt"), "train change\n"); f.git("add", "shared.txt"); f.git("commit", "-m", "fix: train shared");
  const train = f.git("rev-parse", "HEAD");
  writeFileSync(join(f.updater, "shared.txt"), "main change\n");
  f.gitAt(f.updater, "add", "shared.txt"); f.gitAt(f.updater, "commit", "-m", "fix: main shared"); f.gitAt(f.updater, "push", "origin", "main");
  const r = f.run("--apply");
  assert.equal(r.status, 2, r.stderr); assert.match(r.stderr, /shared.txt/);
  assert.equal(f.git("rev-parse", "HEAD"), train);
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(f.calls().some(c => c[0] === "push"), false);
  assert.equal(f.state().calls.length, 0);
  assert.equal(f.git("worktree", "list", "--porcelain").match(/^worktree /gm).length, 1);
});

test("dry-run makes no local or remote mutation and no gh call, even with --close", t => {
  const f = fixture(t);
  const comment = join(f.dir, "comment.md"); writeFileSync(comment, "Reviewed and landed.\n");
  const before = { refs: f.refs(), local: f.git("show-ref"), worktrees: f.git("worktree", "list", "--porcelain") };
  const r = f.run("reviewed", "--close", "10,11", "--comment-file", comment); succeeded(r);
  assert.match(r.stdout, /Dry-run/);
  assert.deepEqual({ refs: f.refs(), local: f.git("show-ref"), worktrees: f.git("worktree", "list", "--porcelain") }, before);
  assert.equal(f.state().calls.length, 0);
  assert.equal(f.calls().some(c => ["fetch", "push", "rebase", "worktree"].includes(c[0])), false);
  assert.doesNotMatch(r.stdout + r.stderr, /must-not-be-printed/);
  f.unchanged();
});

test("timeout cannot accept a green from a different SHA or branch", t => {
  const f = fixture(t, "timeout"); const r = f.run("--apply", "--timeout", "1", "--poll", "1");
  assert.equal(r.status, 4, r.stderr);
  assert.equal(f.git("rev-parse", "origin/main"), f.base);
  assert.match(f.refs(), /refs\/heads\/land\//);
  f.unchanged();
});

test("bounded retries exit main-moved-exhausted without landing either stale green", t => {
  const f = fixture(t, "exhausted"); const r = f.run("--apply", "--attempts", "2", "--timeout", "3");
  assert.equal(r.status, 5, r.stderr);
  assert.equal(f.state().runs.length, 2);
  assert.equal(f.calls().some(c => c[0] === "push" && c.at(-1).endsWith(":refs/heads/main")), false);
  f.unchanged();
});

for (const mode of ["empty", "skipped", "zero-steps", "all-skipped", "wrong-view", "aggregator-only", "missing-shard", "required-skipped", "missing-step", "duplicate-job"]) {
  test(`refuses false green (${mode})`, t => {
    const f = fixture(t, mode); const r = f.run("--apply", "--timeout", "3");
    assert.equal(r.status, mode === "wrong-view" ? 1 : 3, r.stderr);
    assert.equal(f.git("rev-parse", "origin/main"), f.base);
    f.unchanged();
  });
}

test("optional comments and PR closure happen only after confirmed landing", t => {
  const f = fixture(t); const comment = join(f.dir, "comment.md");
  writeFileSync(comment, "Train passed FULL.\nSecond line.\n");
  succeeded(f.run("--apply", "--close", "10,11,10", "--comment-file", comment));
  assert.deepEqual(f.state().calls.filter(c => c[0] === "pr").map(c => c.slice(0, 3)), [
    ["pr", "comment", "10"], ["pr", "close", "10"], ["pr", "comment", "11"], ["pr", "close", "11"]
  ]);
  assert.deepEqual(f.state().comments, ["Train passed FULL.\nSecond line.\n", "Train passed FULL.\nSecond line.\n"]);
  f.unchanged();
});

test("rejects merge trains, malformed options and dirty checkout before mutation", t => {
  const f = fixture(t);
  for (const args of [["--attempts", "0"], ["--name", "../bad"], ["--close", "10"], ["--timeout", "NaN"], [`${f.base}...${f.tip}`]]) {
    assert.equal(f.run(...args).status, 1);
  }
  writeFileSync(join(f.clone, "feature.txt"), "dirty\n");
  assert.equal(f.run("--apply").status, 1);
  f.git("restore", "feature.txt");
  f.git("checkout", "-b", "side", f.base);
  writeFileSync(join(f.clone, "side.txt"), "side\n"); f.git("add", "side.txt"); f.git("commit", "-m", "feat: side");
  f.git("checkout", "reviewed"); f.git("merge", "--no-ff", "side", "-m", "merge side");
  const r = f.run("--apply"); assert.equal(r.status, 1); assert.match(r.stderr, /merge commits/);
  assert.equal(f.calls().some(c => c[0] === "push" || c[0] === "worktree"), false);
});

test("a rejected fast-forward push race obtains new CI instead of reusing the old green", t => {
  const f = fixture(t, "push-race");
  succeeded(f.run("--apply", "--timeout", "3"));
  const [first, second] = f.state().runs;
  assert.equal(f.state().runs.length, 2);
  assert.notEqual(first.headSha, second.headSha);
  assert.equal(f.git("rev-parse", "origin/main"), second.headSha);
  assert.equal(f.git("show", "origin/main:push-race.txt"), "main advanced during push");
  const pushes = f.calls().filter(c => c[0] === "push" && c.at(-1).endsWith(":refs/heads/main"));
  assert.deepEqual(pushes.map(c => c.at(-1)), [`${first.headSha}:refs/heads/main`, `${second.headSha}:refs/heads/main`]);
  assert.equal(f.git("rev-parse", "main"), f.base);
  f.unchanged();
});

test("candidate, main and deletion pushes honor the installed pre-push hook", t => {
  const f = fixture(t);
  const hookLog = join(f.dir, "hook.log");
  writeFileSync(join(f.clone, ".git/hooks/pre-push"), `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(process.env.FIXTURE_HOOK_LOG, 'hook ran\\n');\n`, { mode: 0o755 });
  f.env.FIXTURE_HOOK_LOG = hookLog;
  succeeded(f.run("--apply", "--timeout", "3"));
  assert.equal(readFileSync(hookLog, "utf8"), "hook ran\nhook ran\nhook ran\n");
  f.unchanged();
});


test("entrypoint through a symlink cannot silently report success without running", t => {
  const f = fixture(t);
  const alias = join(f.dir, "land alias.mjs");
  symlinkSync(script, alias);
  const r = spawnSync(process.execPath, [alias, "--help"], { cwd: f.clone, env: f.env, encoding: "utf8", timeout: 30_000 });
  succeeded(r);
  assert.match(r.stdout, /Usage: pnpm land:queue/);
  assert.equal(f.state().calls.length, 0);
});

test("branch inference fetches main before selecting a train from a stale tracking ref", t => {
  const f = fixture(t);
  writeFileSync(join(f.updater, "upstream.txt"), "already upstream\n");
  f.gitAt(f.updater, "add", "upstream.txt");
  f.gitAt(f.updater, "commit", "-m", "fix: upstream before review");
  f.gitAt(f.updater, "push", "origin", "main");
  const main = f.gitAt(f.updater, "rev-parse", "HEAD");
  f.git("fetch", "origin", main); // obtain the object without refreshing origin/main
  f.git("rebase", "--onto", main, f.base, "reviewed");
  assert.equal(f.git("rev-parse", "origin/main"), f.base);
  const tip = f.git("rev-parse", "HEAD");
  succeeded(f.run("reviewed", "--apply", "--timeout", "3"));
  assert.equal(f.git("rev-parse", "origin/main"), tip);
  assert.equal(f.git("rev-list", "--count", `${main}..origin/main`), "2");
  const calls = f.calls();
  assert.ok(calls.findIndex(c => c[0] === "fetch") < calls.findIndex(c => c[0] === "merge-base" && !c.includes("--is-ancestor")));
});

test("refuses an initially empty train commit before pushing any candidate", t => {
  const f = fixture(t);
  f.git("commit", "--allow-empty", "-m", "chore: empty review");
  const r = f.run("reviewed", "--apply", "--timeout", "3");
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /empty train commit/i);
  assert.equal(f.calls().some(c => c[0] === "push"), false);
  assert.equal(f.state().calls.length, 0);
});

test("refuses commits made empty by replay and preserves explicit range endpoints", t => {
  const f = fixture(t);
  f.gitAt(f.updater, "fetch", f.clone, f.tip);
  f.gitAt(f.updater, "cherry-pick", f.git("rev-parse", `${f.tip}^`));
  f.gitAt(f.updater, "push", "origin", "main");
  const main = f.gitAt(f.updater, "rev-parse", "HEAD");
  const r = f.run(`${f.base}..${f.tip}`, "--apply", "--timeout", "3");
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /empty train commit/i);
  assert.equal(f.calls().some(c => c[0] === "push"), false);
  assert.equal(f.git("rev-parse", "origin/main"), main);
  assert.equal(f.git("rev-parse", "HEAD"), f.tip);
  assert.equal(f.git("worktree", "list", "--porcelain").match(/^worktree /gm).length, 1);
});


for (const cheapRed of [false, true]) {
test(`supported shared hook ${cheapRed ? "blocks a failed cheap check" : "executes cheap checks and independently verifies main"} in the dependency-linked worktree`, t => {
  const f = fixture(t);
  const sourceRoot = fileURLToPath(new URL("../", import.meta.url));
  cpSync(join(sourceRoot, "scripts"), join(f.clone, "scripts"), { recursive: true });
  for (const file of ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"]) cpSync(join(sourceRoot, file), join(f.clone, file));
  for (const directory of ["packages/core", "apps/cli"]) {
    mkdirSync(join(f.clone, directory), { recursive: true });
    cpSync(join(sourceRoot, directory, "package.json"), join(f.clone, directory, "package.json"));
    mkdirSync(join(f.clone, directory, "node_modules"));
    const dependency = directory === "packages/core" ? "yaml" : "tsx";
    symlinkSync(join(sourceRoot, directory, "node_modules", dependency), join(f.clone, directory, "node_modules", dependency), "dir");
  }
  mkdirSync(join(f.clone, "node_modules"));
  symlinkSync(join(sourceRoot, "node_modules/typescript"), join(f.clone, "node_modules/typescript"), "dir");
  writeFileSync(join(f.clone, ".gitignore"), "node_modules/\n");
  // The real hook measures each pushed commit's own egress roots against that commit's baseline.
  for (const root of EGRESS_ROOTS) {
    mkdirSync(join(f.clone, root), { recursive: true });
    writeFileSync(join(f.clone, root, "fixture.ts"), "export {};\n");
  }
  const baselinePath = join(f.clone, "scripts/quality-ratchet-baseline.json");
  writeFileSync(baselinePath, JSON.stringify({ ...JSON.parse(readFileSync(baselinePath, "utf8")), egress: egressInventory([]).summary }));
  f.git("add", "scripts", "package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", "packages/core/package.json", "apps/cli/package.json", ".gitignore", ...EGRESS_ROOTS);
  f.git("commit", "-m", "chore: shared hook fixture");
  const tip = f.git("rev-parse", "HEAD");
  f.git("config", "core.hooksPath", "scripts/git-hooks");
  const commandLog = join(f.dir, "hook-commands.jsonl");
  const bin = join(f.dir, "bin");
  // Only external cheap-check executors are fixtures: planner, stdin transport, GH validation,
  // dependency linkage and the actual shared hook/executePlan all run unchanged.
  writeFileSync(join(bin, "pnpm"), `#!${process.execPath}\nconst fs = require('node:fs');\nconst cp = require('node:child_process');\nconst a = process.argv.slice(2);\nfs.appendFileSync(process.env.FIXTURE_COMMAND_LOG, JSON.stringify(a)+'\\n');\nif (a[0] !== 'verify:fast' || !a.includes('--pre-push')) process.exit(91);\nconst r = cp.spawnSync(process.execPath, ['scripts/verify-fast.mjs', ...a.slice(1)], { stdio: 'inherit', env: { ...process.env, npm_config_user_agent: 'pnpm/9.15.1' } });\nprocess.exit(r.status ?? 1);\n`, { mode: 0o755 });
  writeFileSync(join(bin, "node"), `#!${process.execPath}\nconst fs = require('node:fs');\nconst cp = require('node:child_process');\nconst a = process.argv.slice(2);\nif (a[0] === 'scripts/quality-fast.mjs') {\n  if (!fs.existsSync('node_modules/typescript') || !fs.existsSync('packages/core/node_modules/yaml') || !fs.existsSync('apps/cli/node_modules/tsx')) process.exit(92);\n  const sha = cp.execFileSync(process.env.FIXTURE_GIT, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();\n  fs.appendFileSync(process.env.FIXTURE_COMMAND_LOG, JSON.stringify(['guardrails', sha, process.env.SERAI_TEST_LOCK, ...a.slice(1)])+'\\n');\n  process.exit(process.env.FIXTURE_CHEAP_RED === '1' ? 93 : 0);\n}\nconst r = cp.spawnSync(process.execPath, a, { stdio: 'inherit' }); process.exit(r.status ?? 1);\n`, { mode: 0o755 });
  f.env.FIXTURE_COMMAND_LOG = commandLog;
  f.env.FIXTURE_CHEAP_RED = cheapRed ? "1" : "0";
  delete f.env.npm_execpath;
  const r = f.run(`${f.base}..${tip}`, "--apply", "--timeout", "5");
  if (cheapRed) {
    assert.equal(r.status, 1);
    assert.equal(f.state().calls.length, 0);
    assert.equal(f.git("rev-parse", "origin/main"), f.base);
    assert.equal(f.refs().includes("refs/heads/land/"), false);
    return;
  }
  succeeded(r);
  const commands = readFileSync(commandLog, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(commands.filter(c => c[0] === "verify:fast").length, 3);
  // Candidate and main pushes scan the pushed tip's own egress; the land-branch deletion ships none.
  const committed = ["guardrails", tip, "0", "--committed", "--commit", tip];
  assert.deepEqual(commands.filter(c => c[0] === "guardrails"), [committed, committed, ["guardrails", tip, "0", "--committed"]]);
  assert.equal(f.state().calls.filter(c => c[0] === "run" && c[1] === "list" && !c.includes("--branch")).length, 1);
  assert.match(r.stdout, /Landed and confirmed/);
  assert.equal(f.git("rev-parse", "origin/main"), tip);
  assert.equal(f.git("worktree", "list", "--porcelain").match(/^worktree /gm).length, 1);
  assert.equal(existsSync(join(f.clone, ".git/serai-verify-stamps")), false);
});
}

test("FULL requirements expand every workflow matrix row and require conditional gates when eligible", async () => {
  const { fullRequirements } = await import("./full-evidence.mjs");
  const requirements = fullRequirements(workflowSource);
  assert.equal(requirements.length, 12);
  for (const name of ["@serai/cli 1/4", "@serai/cli 4/4", "@serai/core 1/2", "@serai/core 2/2", "quality", "FULL ready"]) assert.ok(requirements.some(job => job.name === name));
  const crossBuild = name => requirements.find(job => job.name === name).steps.find(step => step.name === "Build the CLI and MCP server for cross-process suites").required;
  assert.equal(crossBuild("@serai/cli 1/4"), true);
  assert.equal(crossBuild("@serai/mcp-server 1/1"), true);
  assert.equal(crossBuild("@serai/core 1/2"), false);
  const ownBuild = name => requirements.find(job => job.name === name).steps.find(step => step.name === "Build this package and its dependencies").required;
  for (const name of ["@serai/cli 1/4", "@serai/cli 4/4", "@serai/mcp-server 1/1"]) assert.equal(ownBuild(name), false, name);
  for (const name of ["@serai/core 1/2", "@serai/core 2/2", "@serai/bench 1/1", "@serai/web 1/1"]) assert.equal(ownBuild(name), true, name);
  for (const job of requirements.filter(job => job.name.startsWith("@serai/"))) {
    assert.equal(Number(ownBuild(job.name)) + Number(crossBuild(job.name)), 1, `${job.name} has exactly one complete build`);
  }
  assert.ok(requirements.find(job => job.name === "quality").steps.every(step => step.required));
});
for (const mutation of ["dynamic-matrix", "matrix-exclude", "conditional-job", "conditional-step", "continue-on-error", "unnamed-step", "reusable-job", "duplicate-step", "empty-jobs", "missing-builds", "build-guard-typo", "uncovered-package"]) {
  test(`FULL manifest fails closed for unsupported requirements: ${mutation}`, async () => {
    const { fullRequirements } = await import("./full-evidence.mjs");
    const changed = structuredClone(workflow);
    if (mutation === "dynamic-matrix") changed.jobs.packages.strategy.matrix = "${{ fromJSON(needs.setup.outputs.matrix) }}";
    if (mutation === "matrix-exclude") changed.jobs.packages.strategy.matrix.exclude = [];
    if (mutation === "conditional-job") changed.jobs.quality.if = "github.ref == 'refs/heads/main'";
    if (mutation === "conditional-step") changed.jobs.quality.steps[0].if = "github.event_name == 'push'";
    if (mutation === "continue-on-error") changed.jobs.quality.steps[0]["continue-on-error"] = true;
    if (mutation === "unnamed-step") delete changed.jobs.quality.steps[0].name;
    if (mutation === "reusable-job") changed.jobs.quality.uses = "./other.yml";
    if (mutation === "duplicate-step") changed.jobs.quality.steps.push(changed.jobs.quality.steps[0]);
    if (mutation === "empty-jobs") changed.jobs = {};
    if (mutation === "missing-builds") changed.jobs.packages.steps = changed.jobs.packages.steps.filter(step => !step.name.startsWith("Build "));
    if (mutation === "build-guard-typo") changed.jobs.packages.steps.find(step => step.name === "Build the CLI and MCP server for cross-process suites").if = "matrix.package == '@serai/cll' || matrix.package == '@serai/mcp-server'";
    if (mutation === "uncovered-package") changed.jobs.packages.strategy.matrix.include.push({ package: "@serai/new", directory: "packages/new", shard: "1/1" });
    assert.throws(() => fullRequirements(JSON.stringify(changed)));
  });
}

test("package build requirements refuse missing or inconsistent shard builds", async () => {
  const { fullPackageBuildRequirements, fullRequirements } = await import("./full-evidence.mjs");
  const requirements = fullRequirements(workflowSource);
  const builds = fullPackageBuildRequirements(requirements);
  assert.equal(builds.size, 5);
  assert.deepEqual(builds.get("@serai/cli"), [
    { name: "Build this package and its dependencies", required: false },
    { name: "Build the CLI and MCP server for cross-process suites", required: true }
  ]);
  const changed = structuredClone(requirements);
  const ownBuild = changed.find(job => job.name === "@serai/cli 2/4").steps.find(step => step.name === "Build this package and its dependencies");
  ownBuild.required = true;
  assert.throws(() => fullPackageBuildRequirements(changed), /inconsistent shard build requirements/u);
  const missing = structuredClone(requirements);
  for (const step of missing.find(job => job.name === "@serai/cli 1/4").steps) step.required = false;
  assert.throws(() => fullPackageBuildRequirements(missing), /no required package build/u);
});

test("temporary dependency reuse refuses lockfile drift before linking", async t => {
  const { linkLandingDependencies } = await import("./land-queue.mjs");
  const f = fixture(t);
  mkdirSync(join(f.clone, "node_modules"));
  const candidate = join(f.dir, "candidate"); mkdirSync(candidate);
  writeFileSync(join(f.clone, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  writeFileSync(join(candidate, "pnpm-lock.yaml"), "lockfileVersion: '9.1'\n");
  await assert.rejects(linkLandingDependencies(f.clone, candidate), /Candidate lockfile differs/);
  assert.equal(existsSync(join(candidate, "node_modules")), false);
});
