// The package-test runner's marker-directory janitor (scripts/run-package-tests.mjs).
//
// Every case runs the real runner as a child with TMPDIR pointed at a directory this file made, so
// nothing here reads or removes anything in the shared temporary directory, where a live gate in a
// sibling worktree keeps its own marker.
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const checkoutRoot = fileURLToPath(new URL("..", import.meta.url));
const runner = join(checkoutRoot, "scripts/run-package-tests.mjs");
const POSIX_ONLY = process.platform === "win32" ? "the package-test lock, and so its marker directory, is POSIX-only" : false;
const HOOK_LOCAL_GIT = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_IMPLICIT_WORK_TREE"];
const RUNNER_KNOBS = ["SERAI_TEST_LOCK", "SERAI_TEST_SILENCE_MS", "SERAI_CLI_TEST_SHARDS", "VITEST_MAX_FORKS", "VITEST_MIN_FORKS"];
const DAY_MS = 24 * 60 * 60_000;

// A git repository with one linked worktree, a `pnpm` that runs `body` instead of vitest, and a
// private TMPDIR. `scratch` is the only place the runner under test may leave or remove anything.
function fixture(body) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-runner-janitor-")));
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  const scratch = join(root, "tmp");
  for (const dir of [repo, bin, scratch]) mkdirSync(dir);
  writeFileSync(join(bin, "pnpm"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, "pnpm"), 0o755);
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, TMPDIR: scratch,
    TRACE: join(root, "trace"), RELEASE: join(root, "release"),
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
  };
  for (const key of [...HOOK_LOCAL_GIT, ...RUNNER_KNOBS]) delete env[key];
  const git = (cwd, ...args) => {
    const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git(repo, "init", "-q");
  writeFileSync(join(repo, "base.txt"), "fixture\n");
  git(repo, "add", "base.txt");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  git(repo, "worktree", "add", "-qb", "sibling", join(root, "sibling"));
  return {
    root, repo, sibling: join(root, "sibling"), scratch, env,
    markers: () => readdirSync(scratch).filter(name => name.startsWith("serai-test-lock-")).sort(),
    seed(name, { owner, ageMs = 0, ownerFile = "owner-pid" } = {}) {
      const dir = join(scratch, name);
      mkdirSync(dir);
      writeFileSync(join(dir, "acquired"), "");
      if (owner !== undefined) writeFileSync(join(dir, ownerFile), owner);
      if (ageMs) { const then = new Date(Date.now() - ageMs); utimesSync(dir, then, then); }
      return dir;
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function launch(fx, { cwd = fx.repo, args = [], env = {} } = {}) {
  const child = spawn(process.execPath, [runner, ...args], { cwd, env: { ...fx.env, ...env } });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk.toString(); });
  child.stderr.on("data", chunk => { output += chunk.toString(); });
  const done = new Promise((resolveDone, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolveDone(signal ?? code ?? 1));
  });
  return { child, done, output: () => output };
}

async function until(condition, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs; // Load-tolerant: node, git and lockf can start slowly.
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`package runner never reached ${label}`);
    await new Promise(resolveWait => setTimeout(resolveWait, 20));
  }
}

async function bounded(run, label, timeoutMs = 30_000) {
  let timer;
  try {
    return await Promise.race([run.done, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} did not finish within ${timeoutMs}ms`)), timeoutMs); })]);
  } finally { clearTimeout(timer); }
}

async function stop(run) {
  if (!run) return;
  if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill("SIGKILL");
  await run.done.catch(() => {});
}

// A process id that named a real process a moment ago and names none now.
function deadPid() {
  const gone = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
  assert.equal(gone.status, 0);
  assert.throws(() => process.kill(gone.pid, 0), { code: "ESRCH" });
  return gone.pid;
}

const HOLD = 'printf "start\\n" >> "$TRACE"; while [ ! -f "$RELEASE" ]; do sleep 0.05; done; printf "end\\n" >> "$TRACE"';

test("a marker directory left by a SIGKILLed runner is removed by the next package-wide run", { skip: POSIX_ONLY, timeout: 90_000 }, async () => {
  const fx = fixture(HOLD);
  let killed;
  let next;
  try {
    killed = launch(fx);
    await until(() => existsSync(fx.env.TRACE), "the first suite");
    const [litter] = fx.markers();
    assert.equal(fx.markers().length, 1, "one marker directory per runner");
    assert.equal(readFileSync(join(fx.scratch, litter, "owner-pid"), "utf8"), `${killed.child.pid}\n`, "the directory records its runner");
    assert.ok(existsSync(join(fx.scratch, litter, "acquired")));

    killed.child.kill("SIGKILL");
    assert.equal(await bounded(killed, "the killed runner"), "SIGKILL");
    // The orphaned suite still holds the lock; let it finish so the next run can take it.
    writeFileSync(fx.env.RELEASE, "go\n");
    await until(() => readFileSync(fx.env.TRACE, "utf8").includes("end"), "the orphaned suite's end");
    assert.deepEqual(fx.markers(), [litter], "a killed runner cannot clean up after itself");

    next = launch(fx, { cwd: fx.sibling });
    assert.equal(await bounded(next, "the next run"), 0, next.output());
    assert.deepEqual(fx.markers(), [], "the stale directory and the next run's own are both gone");
  } finally {
    writeFileSync(fx.env.RELEASE, "go\n");
    await Promise.all([stop(killed), stop(next)]);
    fx.cleanup();
  }
});

test("a waiting sibling never removes the marker of the live run it is queued behind", { skip: POSIX_ONLY, timeout: 90_000 }, async () => {
  const fx = fixture(HOLD);
  let holder;
  let waiter;
  try {
    holder = launch(fx);
    await until(() => existsSync(fx.env.TRACE), "the holder's suite");
    const [held] = fx.markers();
    waiter = launch(fx, { cwd: fx.sibling });
    await until(() => waiter.output().includes("waiting for gate lock"), "the sibling's lock wait");
    assert.ok(fx.markers().includes(held), "the live holder's directory survives the sibling's start-up sweep");
    assert.equal(readFileSync(join(fx.scratch, held, "owner-pid"), "utf8"), `${holder.child.pid}\n`);
    assert.ok(existsSync(join(fx.scratch, held, "acquired")), "and so does the marker inside it");
    assert.equal(fx.markers().length, 2);
    writeFileSync(fx.env.RELEASE, "go\n");
    assert.equal(await bounded(holder, "the holder"), 0, holder.output());
    assert.equal(await bounded(waiter, "the waiter"), 0, waiter.output());
    assert.deepEqual(fx.markers(), []);
    assert.deepEqual(readFileSync(fx.env.TRACE, "utf8").trim().split("\n"), ["start", "end", "start", "end"]);
  } finally {
    writeFileSync(fx.env.RELEASE, "go\n");
    await Promise.all([stop(holder), stop(waiter)]);
    fx.cleanup();
  }
});

test("the sweep removes only directories whose recorded runner is gone, or unrecorded ones a day old", { skip: POSIX_ONLY, timeout: 90_000 }, async () => {
  const fx = fixture("exit 0");
  try {
    const dead = String(deadPid());
    const outside = join(fx.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "owner-pid"), dead);
    writeFileSync(join(outside, "keep.txt"), "not a marker\n");

    fx.seed("serai-test-lock-dead", { owner: `${dead}\n` });
    fx.seed("serai-test-lock-dead-old", { owner: dead, ageMs: 3 * DAY_MS });
    fx.seed("serai-test-lock-live", { owner: `${process.pid}\n` });
    fx.seed("serai-test-lock-live-old", { owner: String(process.pid), ageMs: 3 * DAY_MS });
    fx.seed("serai-test-lock-unrecorded-fresh");
    fx.seed("serai-test-lock-unrecorded-nearly", { ageMs: DAY_MS - 60 * 60_000 });
    fx.seed("serai-test-lock-unrecorded-old", { ageMs: 2 * DAY_MS });
    for (const [name, owner] of [["empty", ""], ["word", "many"], ["zero", "0"], ["negative", `-${dead}`], ["fraction", `${dead}.5`], ["two", `${dead} ${dead}`], ["long", "9".repeat(40)],
      // Past the largest process id: the liveness probe cannot be asked about it, so it is no record.
      ["huge", "2147483648"], ["huger", "9".repeat(15)]]) {
      fx.seed(`serai-test-lock-garbled-${name}`, { owner });
      fx.seed(`serai-test-lock-garbled-${name}-old`, { owner, ageMs: 2 * DAY_MS });
    }
    // A record under another name is not a record.
    fx.seed("serai-test-lock-misnamed", { owner: dead, ownerFile: "pid" });
    // A record that is a link to a dead runner's record is not trusted.
    const linkedRecord = fx.seed("serai-test-lock-linked-record");
    symlinkSync(join(outside, "owner-pid"), join(linkedRecord, "owner-pid"));
    // A link with the prefix is not a directory this runner made; neither it nor its target goes.
    symlinkSync(outside, join(fx.scratch, "serai-test-lock-link"));
    writeFileSync(join(fx.scratch, "serai-test-lock-file"), dead);
    // Other prefixes are not this janitor's, whatever they record.
    for (const name of ["serai-test-status-dead", "other-serai-test-lock-dead", "serai-test-lock"]) {
      mkdirSync(join(fx.scratch, name));
      writeFileSync(join(fx.scratch, name, "owner-pid"), dead);
    }

    const run = launch(fx);
    assert.equal(await bounded(run, "the sweeping run"), 0, run.output());
    assert.equal(run.output(), "", "the sweep is silent");
    assert.deepEqual(readdirSync(fx.scratch).sort(), [
      "other-serai-test-lock-dead",
      "serai-test-lock",
      "serai-test-lock-file",
      ...["empty", "fraction", "huge", "huger", "long", "negative", "two", "word", "zero"].map(name => `serai-test-lock-garbled-${name}`),
      "serai-test-lock-link",
      "serai-test-lock-linked-record",
      "serai-test-lock-live",
      "serai-test-lock-live-old",
      "serai-test-lock-misnamed",
      "serai-test-lock-unrecorded-fresh",
      "serai-test-lock-unrecorded-nearly",
      "serai-test-status-dead",
    ].sort());
    assert.ok(lstatSync(join(fx.scratch, "serai-test-lock-link")).isSymbolicLink());
    assert.deepEqual(readdirSync(outside).sort(), ["keep.txt", "owner-pid"], "nothing behind a link was touched");
    assert.ok(existsSync(join(fx.scratch, "serai-test-lock-live", "acquired")), "a live runner's marker is intact");
  } finally { fx.cleanup(); }
});

test("a run that takes no lock neither sweeps nor leaves a marker directory", { skip: POSIX_ONLY, timeout: 90_000 }, async () => {
  const fx = fixture("exit 0");
  try {
    fx.seed("serai-test-lock-dead", { owner: String(deadPid()) });
    for (const options of [{ args: ["--", "test/one.test.ts"] }, { env: { SERAI_TEST_LOCK: "0" } }]) {
      const run = launch(fx, options);
      assert.equal(await bounded(run, "the unlocked run"), 0, run.output());
      assert.deepEqual(fx.markers(), ["serai-test-lock-dead"]);
    }
  } finally { fx.cleanup(); }
});

test("a temporary directory that cannot be listed does not fail the sweep's caller", { skip: POSIX_ONLY || (process.getuid?.() === 0 ? "root can list any directory" : false), timeout: 90_000 }, async () => {
  const fx = fixture("exit 0");
  try {
    // Write and search without read: mkdtemp still works, listing does not.
    chmodSync(fx.scratch, 0o300);
    const run = launch(fx);
    assert.equal(await bounded(run, "the run in an unlistable TMPDIR"), 0, run.output());
    chmodSync(fx.scratch, 0o700);
    assert.deepEqual(fx.markers(), []);
  } finally { chmodSync(fx.scratch, 0o700); fx.cleanup(); }
});
