import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkCommitEgress, committedEgressArgs, egressInventory, EGRESS_ROOTS } from "./check-egress-ratchet.mjs";
import { readCommitSnapshot, pushedObjectIds, pushMatchesHead } from "./git-commit-snapshot.mjs";
import { parsePushUpdates } from "./push-full-evidence.mjs";
import { executePlan, planFastGate, prepareVerifyStamp, verifyStampTreeState, writeVerifyStamp, planGateEvidence, renderGateSummary } from "./verify-fast.mjs";

import { summarizeGateEvidence, nodeTestReporterArgs, evidenceChildEnvironment } from "./gate-evidence.mjs";

const baselinePath = "scripts/quality-ratchet-baseline.json";
function fixture(t, format = "sha1") {
  const root = mkdtempSync(join(tmpdir(), "serai-committed-egress-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  for (const key of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|CONFIG_PARAMETERS)$/u.test(key)) delete env[key];
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  try { git("init", "-q", `--object-format=${format}`); } catch (error) {
    if (format !== "sha256") throw error;
    t.skip("Installed Git does not support SHA256 repositories"); return null;
  }
  const put = (path, content) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), content); };
  for (const path of EGRESS_ROOTS) put(`${path}/fixture.ts`, "export const safe = true;\n");
  const baseline = files => put(baselinePath, JSON.stringify({ egress: (inventory => ({ ...inventory.summary, ...inventory.nameSets }))(egressInventory(files)) }));
  baseline([]);
  const commit = () => { git("add", "--", "apps", "packages", "scripts"); git("commit", "-qm", "fixture"); return git("rev-parse", "HEAD"); };
  const sha = commit();
  const update = (localSha = sha, remoteSha = "0".repeat(sha.length)) => ({ localRef: "HEAD", localSha, remoteRef: "refs/heads/test", remoteSha });
  const plan = updates => planFastGate(["packages/core/src/fixture.ts"], [], false, { root, env, push: { updates, remoteName: "fixture", remoteUrl: "unused" } });
  return { root, env, git, put, baseline, commit, sha, update, plan };
}

for (const format of ["sha1", "sha256"]) {
  test(`${format}: committed source and own baseline ignore staged, unstaged, untracked bytes without changing index`, t => {
    const f = fixture(t, format); if (!f) return;
    f.put("apps/cli/src/fixture.ts", "error.message\n");
    f.git("add", "apps/cli/src/fixture.ts");
    f.put("apps/cli/src/fixture.ts", "error.message; String(error)\n");
    f.put("apps/cli/src/untracked.ts", "rawInput\n");
    f.put(baselinePath, "not JSON in WIP");
    const index = readFileSync(join(f.root, ".git/index"));
    const status = f.git("status", "--porcelain=v1", "-z");
    assert.equal(checkCommitEgress(f.root, f.sha, { env: f.env }).summary.total, 0);
    assert.deepEqual(readFileSync(join(f.root, ".git/index")), index);
    assert.equal(f.git("status", "--porcelain=v1", "-z"), status);
  });
  test(`${format}: tabs/newlines in paths use byte-framed tree and batch records`, t => {
    const f = fixture(t, format); if (!f) return;
    const path = "apps/cli/src/tab\tand\nnewline.ts";
    f.put(path, "error.message\n"); f.baseline([[path, "error.message\n"]]);
    const sha = f.commit();
    const result = checkCommitEgress(f.root, sha, { env: f.env });
    assert.equal(result.items[0].file, path); assert.equal(result.summary.total, 1);
  });
}

test("non-HEAD bad pushed commit fails even when checkout and index repair it", async t => {
  const f = fixture(t);
  f.put("apps/cli/src/fixture.ts", "error.message\n"); const bad = f.commit();
  f.put("apps/cli/src/fixture.ts", "export const safe = true;\n"); const repaired = f.commit();
  assert.equal(checkCommitEgress(f.root, repaired).summary.total, 0);
  assert.throws(() => checkCommitEgress(f.root, bad), /inventory drifted/);
  const plan = f.plan([f.update(bad)]); let calls = 0;
  await assert.rejects(executePlan(plan, { root: f.root, env: f.env, run: async () => { calls++; return { status: 0 }; }, log() {} }), /inventory drifted/);
  assert.equal(calls, 0); assert.equal(plan.tier, "full");
  assert.equal(prepareVerifyStamp(plan, { root: f.root, env: f.env }).state, "disabled");
});

test("every distinct pushed tip uses its own baseline; new refs, duplicate refs and deleted refs", async t => {
  const f = fixture(t);
  const path = "apps/cli/src/fixture.ts";
  f.put(path, "error.message\n"); f.baseline([[path, "error.message\n"]]); const next = f.commit();
  const deletion = f.update("0".repeat(40), f.sha);
  const updates = [f.update(f.sha), f.update(next), f.update(next), deletion];
  assert.deepEqual(pushedObjectIds(updates), [f.sha, next]);
  const plan = f.plan(updates);
  assert.deepEqual(plan.pushedCommits, [f.sha, next]); assert.equal(plan.checkoutPush, false);
  assert.deepEqual(plan.commands[0].args, ["scripts/quality-fast.mjs", "--committed", "--commit", f.sha, "--commit", next]);
  let calls = 0;
  await executePlan(plan, { root: f.root, env: f.env, run: async () => { calls++; return { status: 0 }; }, log() {} });
  assert.equal(calls, plan.commands.length);
  assert.equal(prepareVerifyStamp(plan, { root: f.root, env: f.env }).state, "disabled");
  const same = f.plan([f.update(next), f.update(next), deletion]);
  assert.equal(same.checkoutPush, true);
  assert.equal(pushMatchesHead(f.root, [f.update(next), f.update(next)], f.env), true);
  const empty = f.plan([deletion]);
  assert.deepEqual(empty.commands[0].args, ["scripts/quality-fast.mjs", "--committed"]);
  assert.equal(prepareVerifyStamp(empty, { root: f.root, env: f.env }).state, "disabled");
  assert.equal(prepareVerifyStamp(f.plan([]), { root: f.root, env: f.env }).state, "disabled");
});

test("deletion-only pushes keep the checkout plan's tier instead of escalating to an unstamped FULL", t => {
  const f = fixture(t);
  const packages = [{ path: "apps/web", name: "@serai/web", dependencies: [] }];
  const push = { updates: [{ localRef: "(delete)", localSha: "0".repeat(40), remoteRef: "refs/heads/feature/x", remoteSha: f.sha }], remoteName: "fixture", remoteUrl: "unused" };
  for (const [files, tier] of [[["docs/guide.md"], "fast"], [["apps/web/lib/fixture.ts"], "fast"], [["packages/core/src/fixture.ts"], "full"]]) {
    const checkout = planFastGate(files, packages, false, { root: f.root, env: f.env });
    const plan = planFastGate(files, packages, false, { root: f.root, env: f.env, push });
    assert.equal(checkout.tier, tier, files[0]); assert.equal(plan.tier, tier, files[0]);
    assert.deepEqual(plan.commands.slice(1), checkout.commands.slice(1), files[0]);
    assert.deepEqual(plan.commands[0].args, ["scripts/quality-fast.mjs", "--committed"], "a deletion ships no commit to scan");
    assert.deepEqual(plan.pushedCommits, []); assert.equal(plan.checkoutPush, false);
    // FAST has no stamp; a checkout FULL that measured no egress neither reads nor writes one.
    assert.equal(prepareVerifyStamp(plan, { root: f.root, env: f.env })?.state ?? null, tier === "full" ? "disabled" : null);
  }
});

test("immutable IDs reject expressions, malformed lengths, missing objects and noncommit objects", t => {
  const f = fixture(t);
  const blob = f.git("rev-parse", "HEAD:apps/cli/src/fixture.ts");
  for (const oid of ["HEAD", `${f.sha}^`, `${f.sha}:apps`, "a".repeat(41), "a".repeat(64), "f".repeat(40), "0".repeat(40), blob]) {
    assert.throws(() => checkCommitEgress(f.root, oid));
  }
  for (const length of [39, 41, 63, 65]) assert.throws(() => parsePushUpdates(`HEAD ${"a".repeat(length)} refs/heads/main ${"0".repeat(40)}`));
  assert.throws(() => pushedObjectIds([f.update("HEAD")]));
  assert.throws(() => committedEgressArgs(["--commit", f.sha]));
  assert.throws(() => committedEgressArgs(["--committed", "--no-check"]));
  assert.throws(() => committedEgressArgs(["--committed", "--commit"]));
  assert.deepEqual(committedEgressArgs(["--committed", "--commit", f.sha, "--commit", f.sha]), [f.sha]);
});

test("Git replacements cannot substitute committed source, blobs, or the stamp tree", t => {
  const f = fixture(t);
  const good = f.sha;
  f.put("apps/cli/src/fixture.ts", "error.message\n"); const bad = f.commit();
  const originalTree = f.git("rev-parse", `${bad}^{tree}`);
  const badBlob = f.git("rev-parse", `${bad}:apps/cli/src/fixture.ts`);
  const goodBlob = f.git("rev-parse", `${good}:apps/cli/src/fixture.ts`);
  f.git("replace", bad, good); f.git("replace", badBlob, goodBlob);
  assert.throws(() => checkCommitEgress(f.root, bad), /inventory drifted/);
  assert.equal(verifyStampTreeState(f.root, f.env).tree, originalTree);
  f.git("replace", "-d", bad); f.git("replace", good, bad);
  assert.equal(checkCommitEgress(f.root, good).summary.total, 0);
});

for (const path of ["apps", "apps/web", "apps/web/app", "apps/web/app/api", "apps/cli/src/link.ts", "scripts"]) {
  test(`rejects scoped source/baseline ancestor symlink: ${path}`, t => {
    const f = fixture(t); rmSync(join(f.root, path), { recursive: true, force: true });
    try { symlinkSync("elsewhere", join(f.root, path)); } catch (error) { if (error.code === "EPERM") { t.skip("symlink privilege unavailable"); return; } throw error; }
    const sha = f.commit();
    assert.throws(() => checkCommitEgress(f.root, sha), /not a directory|non-regular/);
  });
}

test("excluded-directory symlinks and unrelated symlinks preserve inventory exclusion", t => {
  const f = fixture(t);
  for (const path of ["apps/cli/src/node_modules", "apps/cli/src/dist", "apps/cli/src/.next", "apps/unrelated"]) symlinkSync("missing", join(f.root, path));
  assert.equal(checkCommitEgress(f.root, f.commit()).summary.total, 0);
});

test("relevant non-UTF8 path bytes fail closed instead of replacing bytes in inventory identities", t => {
  const f = fixture(t);
  // APFS refuses non-UTF8 file names (EILSEQ), so the byte path enters the commit through Git
  // plumbing only: the snapshot reads Git objects, never the filesystem.
  const plumbing = (args, input) => execFileSync("git", args, { cwd: f.root, env: f.env, input, stdio: ["pipe", "pipe", "pipe"] });
  const blob = plumbing(["hash-object", "-w", "--stdin"], "error.message\n").toString("utf8").trim();
  const path = Buffer.concat([Buffer.from("apps/cli/src/"), Buffer.from([255]), Buffer.from(".ts")]);
  plumbing(["update-index", "-z", "--add", "--index-info"], Buffer.concat([Buffer.from(`100644 ${blob}\t`), path, Buffer.from([0])]));
  f.git("commit", "-qm", "non-UTF8 path");
  const sha = f.git("rev-parse", "HEAD");
  assert.ok(plumbing(["ls-tree", "-r", "-z", "--name-only", sha]).includes(path), "the commit carries the raw byte path");
  assert.throws(() => checkCommitEgress(f.root, sha), /Non-UTF8 path/);
});

test("missing roots/baseline and non-regular scoped submodules fail closed", t => {
  const f = fixture(t);
  rmSync(join(f.root, "apps/web/lib"), { recursive: true });
  assert.throws(() => checkCommitEgress(f.root, f.commit()), /missing root/);
  f.put("apps/web/lib/fixture.ts", "safe"); rmSync(join(f.root, baselinePath));
  assert.throws(() => checkCommitEgress(f.root, f.commit()), /missing file/);
  f.baseline([]); f.commit();
  f.git("update-index", "--add", "--cacheinfo", `160000,${f.sha},apps/cli/src/submodule`);
  f.git("commit", "-qm", "submodule");
  assert.throws(() => readCommitSnapshot(f.root, f.git("rev-parse", "HEAD"), { roots: EGRESS_ROOTS }), /non-regular/);
});


test("a valid-looking FULL stamp cannot hide a failing pushed egress inventory", async t => {
  const f = fixture(t);
  f.put("apps/cli/src/fixture.ts", "error.message\n"); const bad = f.commit();
  const plan = f.plan([f.update(bad)]);
  const stamp = prepareVerifyStamp(plan, { root: f.root, env: f.env });
  assert.equal(stamp.state, "write");
  writeVerifyStamp(stamp.directory, { ...stamp.expected, tier: "full", at: new Date().toISOString(), head: bad });
  assert.equal(prepareVerifyStamp(plan, { root: f.root, env: f.env }).state, "reuse");
  await assert.rejects(executePlan(plan, { root: f.root, env: f.env, run: () => { throw new Error("must not run"); }, log() {} }), /inventory drifted/);
});

test("deduplicated HEAD pushes retain FULL stamp write/reuse; moving HEAD disables both", async t => {
  const f = fixture(t);
  const plan = f.plan([f.update(), f.update()]); let calls = 0;
  const options = { root: f.root, env: f.env, run: async () => { calls++; return { status: 0 }; }, log() {} };
  const first = await executePlan(plan, options); assert.ok(first.stamp); assert.equal(first.reused, false);
  calls = 0; const second = await executePlan(plan, options); assert.equal(second.reused, true); assert.equal(calls, 0);
  f.git("commit", "--allow-empty", "-qm", "same tree, different HEAD");
  assert.equal(prepareVerifyStamp(plan, options).state, "disabled");
  const third = await executePlan(plan, options); assert.equal(third.reused, false); assert.equal(third.stamp, null);
  assert.equal(calls, plan.commands.length);
});

test("HEAD moving to the same tree during execution cannot write a pushed-commit stamp", async t => {
  const f = fixture(t);
  const plan = f.plan([f.update()]); let changed = false;
  const result = await executePlan(plan, { root: f.root, env: f.env, log() {}, run: async () => {
    if (!changed) { f.git("commit", "--allow-empty", "-qm", "moving HEAD"); changed = true; }
    return { status: 0 };
  } });
  assert.equal(result.stamp, null);
});


test("annotated commit tags are checked as immutable commits but cannot reuse a checkout stamp", t => {
  const f = fixture(t); f.git("tag", "-am", "fixture tag", "fixture-tag");
  const tag = f.git("rev-parse", "fixture-tag");
  assert.equal(checkCommitEgress(f.root, tag).commit, f.sha);
  assert.equal(f.plan([f.update(tag)]).checkoutPush, false);
  assert.equal(prepareVerifyStamp(f.plan([f.update(tag)]), { root: f.root, env: f.env }).state, "disabled");
});

test("commit mode ignores the regression-only checkout baseline override and rejects a symlink baseline", t => {
  const f = fixture(t); f.put("override.json", "invalid JSON");
  assert.equal(checkCommitEgress(f.root, f.sha, { env: { ...f.env, SERAI_QUALITY_BASELINE_PATH: join(f.root, "override.json") } }).summary.total, 0);
  rmSync(join(f.root, baselinePath)); symlinkSync("../override.json", join(f.root, baselinePath));
  assert.throws(() => checkCommitEgress(f.root, f.commit()), /non-regular/);
});


test("scanner CLI dispatches committed and deletion modes without falling back to checkout inventory", t => {
  const f = fixture(t);
  mkdirSync(join(f.root, "scripts/lib"), { recursive: true });
  for (const path of ["check-egress-ratchet.mjs", "quality-inventory-lib.mjs", "git-commit-snapshot.mjs", "lib/portable-spawn.mjs", "lib/script-entry.mjs"]) {
    copyFileSync(new URL(path, import.meta.url), join(f.root, "scripts", path));
  }
  f.put("apps/cli/src/fixture.ts", "error.message\n");
  const run = args => spawnSync(process.execPath, ["scripts/check-egress-ratchet.mjs", ...args], { cwd: f.root, env: f.env, encoding: "utf8" });
  const committed = run(["--committed", "--commit", f.sha, "--json"]);
  assert.equal(committed.status, 0, committed.stderr);
  assert.equal(JSON.parse(committed.stdout).commit, f.sha);
  assert.equal(run([]).status, 1);
  assert.equal(run(["--committed"]).status, 0);
  assert.equal(run(["--committed", "--commit", f.sha, "--no-check"]).status, 1);
});

test("quality-fast rejects scanner bypass and unknown options before any gate command", () => {
  for (const args of [["--no-check"], ["--json"], ["--committed", "--no-check"], ["--committed", "--commit"], ["--commit", "a".repeat(40)]]) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("quality-fast.mjs", import.meta.url)), ...args], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /quality-fast accepts only/);
    assert.equal(result.stdout, "", "reject before gate work, including pinned package-manager probes");
  }
});

test("commit object reads time out and preserve fixture index/state", t => {
  if (process.platform === "win32") { t.skip("POSIX executable shim fixture"); return; }
  const f = fixture(t); const bin = join(f.root, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
  const index = readFileSync(join(f.root, ".git/index"));
  assert.throws(() => checkCommitEgress(f.root, f.sha, { env: { ...f.env, PATH: `${bin}:${f.env.PATH}` }, timeoutMs: 50 }), /ETIMEDOUT|deadline/);
  assert.deepEqual(readFileSync(join(f.root, ".git/index")), index);
  assert.throws(() => readCommitSnapshot(f.root, f.sha, { roots: EGRESS_ROOTS, timeoutMs: 0 }), /timeout/);
});

test("exhausted FAST budget prevents pre-stamp egress reads", async t => {
  const f = fixture(t);
  const plan = { ...f.plan([f.update()]), tier: "full-deferred", ciBacked: true };
  await assert.rejects(executePlan(plan, { root: f.root, env: f.env, budgetMs: 10, startedAt: 0, now: () => 11,
    run() { throw new Error("must not run"); }, log() {} }), /FAST budget exceeded/);
});


test("HEAD movement during stamp sampling never produces a clean mismatched commit/tree pair", t => {
  if (process.platform === "win32") { t.skip("POSIX Git executable shim fixture"); return; }
  const f = fixture(t); const first = f.sha;
  f.put("apps/cli/src/fixture.ts", "export const other = true;\n"); const second = f.commit();
  const tree = f.git("rev-parse", `${second}^{tree}`);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { env: f.env, encoding: "utf8" }).trim();
  const bin = join(f.root, ".git", "fixture-bin"); mkdirSync(bin);
  const marker = join(bin, "switched");
  writeFileSync(join(bin, "git"), `#!${process.execPath}\nconst { execFileSync } = require('node:child_process');
const { existsSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const output = execFileSync(${JSON.stringify(realGit)}, args);
if (args.includes('rev-parse') && args.at(-1) === 'HEAD' && !existsSync(${JSON.stringify(marker)})) {
  writeFileSync(${JSON.stringify(marker)}, 'yes');
  execFileSync(${JSON.stringify(realGit)}, ['reset', '--hard', ${JSON.stringify(first)}]);
}
process.stdout.write(output);\n`, { mode: 0o755 });
  const state = verifyStampTreeState(f.root, { ...f.env, PATH: `${bin}:${f.env.PATH}` });
  assert.equal(state.head, second); assert.equal(state.tree, tree);
  assert.equal(state.clean, false); assert.match(state.dirty, /HEAD changed/);
});

test("non-HEAD push evidence names checkout coverage and never certifies the pushed candidate", t => {
  const f = fixture(t); f.put("apps/cli/src/fixture.ts", "export const other = true;\n"); const checkout = f.commit();
  const plan = f.plan([f.update(f.sha)]);
  const evidence = planGateEvidence(plan, { root: f.root, env: f.env });
  assert.equal(evidence.report.candidate.before.head, checkout);
  assert.deepEqual(evidence.report.metadata.pushedEgressCommits, [f.sha]);
  assert.match(evidence.report.metadata.verificationScope, /egress only/);
  assert.match(renderGateSummary(plan), /measure the checkout/);
  const result = evidence.complete(); assert.equal(result.exactCandidateComplete, false);
  assert.equal(result.status, "INVALID", "existing FULL command pins stay strict for the new committed argv");
  const pushed = summarizeGateEvidence(evidence.report, { candidateSha: f.sha });
  assert.equal(pushed.exactCandidateComplete, false); assert.equal(pushed.landingReady, false);
  assert.match(pushed.reasons.join(" "), /different candidate SHA/);
});


test("HEAD-push FULL evidence accepts only the exact immutable equivalent command and complete fixture inventory", t => {
  const f = fixture(t);
  const file = "scripts/fixture.test.mjs";
  f.put(file, "import test from 'node:test'; import assert from 'node:assert/strict'; test('fixture assertion', () => assert.equal(1 + 1, 2));\n");
  f.put("scripts/test-registry.json", JSON.stringify({ schemaVersion: 1, entries: { [file]: "standalone" } }));
  const head = f.commit();
  const plan = f.plan([f.update(head), f.update(head)]);
  const evidence = planGateEvidence(plan, { root: f.root, env: f.env });
  assert.equal(evidence.report.candidate.before.clean, true);
  // These are disposable evidence-contract producers, not executions of repository FULL.
  // A real node:test assertion/reporter supplies the declared fixture test observation.
  for (const step of evidence.report.steps) {
    const env = evidenceChildEnvironment(f.env, evidence.start(step.id));
    const args = step.id === "command-5" ? ["--test", ...nodeTestReporterArgs(env), file] : ["-e", "process.exit(0)"];
    const result = spawnSync(process.execPath, args, { cwd: f.root, env, encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr); evidence.finish(step.id, result);
  }
  const complete = evidence.complete();
  assert.equal(complete.status, "PASSED", JSON.stringify(complete));
  assert.equal(complete.exactCandidateComplete, true); assert.equal(complete.landingReady, false);
  const report = evidence.report;
  const canonical = structuredClone(report);
  canonical.steps[0].args = ["scripts/quality-fast.mjs"];
  delete canonical.metadata.pushedEgressCommits;
  assert.equal(summarizeGateEvidence(canonical, { candidateSha: head }).exactCandidateComplete, true);
  for (const mutate of [
    r => { r.steps[0].args[3] = f.sha; },
    r => { r.steps[0].args.push("--commit", head); },
    r => { r.steps[0].args.push("--no-check"); },
    r => { r.steps[0].args.push("--unknown"); },
    r => { r.steps[0].args = ["scripts/quality-fast.mjs", "--committed"]; },
    r => { r.steps[0].args = ["scripts/quality-fast.mjs"]; },
    r => { r.metadata.pushedEgressCommits = [head, head]; },
    r => { r.metadata.pushedEgressCommits = [f.sha]; },
    r => { delete r.metadata.pushedEgressCommits; },
    r => { r.candidate.before.clean = false; },
    r => { r.candidate.before.tree = "0".repeat(40); },
    r => { r.steps[1].args = ["--version"]; },
    r => { r.steps[2].required = false; },
    r => { r.steps.pop(); },
    r => { r.steps[4].observations = []; },
    r => { r.candidate.after.tree = "a".repeat(40); },
  ]) {
    const changed = structuredClone(report); mutate(changed);
    assert.equal(summarizeGateEvidence(changed, { candidateSha: head }).exactCandidateComplete, false);
  }
});

test("multiple pushed tips share the FAST budget instead of resetting it", async t => {
  const f = fixture(t); f.put("apps/cli/src/fixture.ts", "export const other = true;\n"); const second = f.commit();
  const plan = { ...f.plan([f.update(f.sha), f.update(second)]), tier: "full-deferred", ciBacked: true };
  const samples = [0, 600, 1100]; const messages = []; let calls = 0;
  await assert.rejects(executePlan(plan, { root: f.root, env: f.env, budgetMs: 1000, startedAt: 0,
    now: () => samples.shift() ?? 1100, log: message => messages.push(message), run() { calls++; return { status: 0 }; } }), /FAST budget exceeded/);
  assert.equal(calls, 0);
  assert.equal(messages.filter(message => message.includes("committed egress passed")).length, 1);
});

test("one snapshot deadline covers commit resolution and subsequent Git object reads", t => {
  const f = fixture(t);
  const originalNow = Date.now;
  let samples = 0;
  try {
    // Deadline construction and the first real Git read see time zero. The next
    // read sees expiry. No wall-clock/startup-speed assumption or sleeping shim.
    Date.now = () => ++samples < 3 ? 0 : 30_001;
    assert.throws(() => checkCommitEgress(f.root, f.sha, { env: f.env }), /Commit snapshot deadline exceeded/);
    assert.equal(samples, 3);
  } finally { Date.now = originalNow; }
});
