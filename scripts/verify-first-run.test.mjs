import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertFirstRunOutput, validateFirstRunReport } from "./verify-first-run.mjs";
import { classifyProcessGroupSnapshot, processGroupAlive, runBoundedChild } from "./lib/run-bounded-child.mjs";

const files = ["/fixture/cli.test.ts", "/fixture/mcp.test.ts"];
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function inspectOwnedProcessGroup(pgid, ownerUid = process.getuid?.()) {
  const snapshot = execFileSync("ps", ["-axo", "pid=,pgid=,state=,uid="], {
    encoding: "utf8", timeout: 1_000, maxBuffer: 4 * 1024 * 1024
  });
  return classifyProcessGroupSnapshot(snapshot, pgid, ownerUid);
}

async function waitForOwnedProcessGroupTerminal(pgid, options = {}) {
  const inspect = options.inspect ?? inspectOwnedProcessGroup;
  const sleep = options.sleep ?? delay;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 2_000;
  const deadline = now() + timeoutMs;
  do {
    const group = inspect(pgid);
    if (group.state === "gone" || group.state === "terminal-only") return group.state;
    if (group.state === "foreign") throw new Error(`Process group ${pgid} is no longer exclusively owned.`);
    await sleep(options.pollMs ?? 20);
  } while (now() < deadline);
  throw new Error(`Process group ${pgid} still has runnable descendants after ${timeoutMs}ms.`);
}

async function waitForFile(path, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path) && Date.now() < deadline) await delay(10);
  assert.equal(existsSync(path), true, `fixture handshake ${path} was not written`);
}
function report() {
  return { success: true, numFailedTests: 0, numFailedTestSuites: 0, numPendingTests: 0, numTodoTests: 0,
    numTotalTests: 2, numPassedTests: 2, testResults: files.map(name => ({ name, status: "passed", assertionResults: [{ status: "passed", fullName: "real fixture assertion" }] })) };
}
test("accepts complete evidence for every selected first-run suite", () => { assert.equal(validateFirstRunReport(report(), files), 2); });
test("refuses an empty or duplicated required suite selection", () => {
  assert.throws(() => validateFirstRunReport(report(), []), /nonempty unique/);
  assert.throws(() => validateFirstRunReport(report(), [files[0], files[0]]), /nonempty unique/);
});
test("refuses missing or duplicated suites even when Vitest summary claims success", () => {
  for (const results of [[], report().testResults.slice(0, 1), [...report().testResults, report().testResults[0]]]) {
    assert.throws(() => validateFirstRunReport({ ...report(), testResults: results }, files), /Missing or duplicate|totals/);
  }
});
test("refuses skipped, empty, failed and inconsistent assertion evidence", () => {
  for (const status of ["pending", "todo", "skipped", "failed"]) {
    const value = report(); value.testResults[1].assertionResults[0].status = status;
    assert.throws(() => validateFirstRunReport(value, files), /did not execute every required assertion/);
  }
  const empty = report(); empty.testResults[1].assertionResults = [];
  assert.throws(() => validateFirstRunReport(empty, files), /did not execute every required assertion/);
  assert.throws(() => validateFirstRunReport({ ...report(), numPassedTests: 99 }, files), /totals/);
  assert.throws(() => validateFirstRunReport({ ...report(), success: false }, files), /failed/);
});

test("rejects unignored repository outputs before evidence can contaminate source identity", () => {
  const root = mkdtempSync(join(tmpdir(), "serai-first-run-output-"));
  try {
    execFileSync("git", ["init", "--quiet", root]);
    writeFileSync(join(root, ".gitignore"), "reports/\n");
    assert.doesNotThrow(() => assertFirstRunOutput(root, join(root, "reports", "first-run")));
    assert.doesNotThrow(() => assertFirstRunOutput(root, join(root, "..", "outside-evidence")));
    assert.throws(() => assertFirstRunOutput(root, join(root, "unignored-evidence")), /gitignored/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("treats kill EPERM as inactive only after proving the owned process group is terminal", () => {
  const pgid = 4242, ownerUid = 501;
  const denied = () => { const error = new Error("kill EPERM"); error.code = "EPERM"; throw error; };
  const inspect = snapshot => () => classifyProcessGroupSnapshot(snapshot, pgid, ownerUid);

  assert.equal(processGroupAlive(pgid, { kill: denied, inspect: inspect("4243 4242 Z 501\n") }), false);
  assert.equal(processGroupAlive(pgid, { kill: denied, inspect: inspect("4243 4242 ?NE 501\n") }), false);
  assert.equal(processGroupAlive(pgid, { kill: denied, inspect: inspect("") }), false);
  assert.throws(
    () => processGroupAlive(pgid, { kill: denied, inspect: inspect("4243 4242 S 501\n") }),
    /live owned members/
  );
  assert.throws(
    () => processGroupAlive(pgid, { kill: denied, inspect: inspect("4243 4242 S 777\n") }),
    /no longer exclusively owned/
  );
});

test("waits through live owned descendants until a terminal snapshot", async () => {
  const snapshots = ["4243 4242 S 501\n", "4243 4242 S 501\n", "4243 4242 Z 501\n"];
  let elapsed = 0, polls = 0;
  assert.equal(await waitForOwnedProcessGroupTerminal(4242, {
    inspect: () => { polls += 1; return classifyProcessGroupSnapshot(snapshots.shift(), 4242, 501); },
    now: () => elapsed, sleep: async milliseconds => { elapsed += milliseconds; }, timeoutMs: 60
  }), "terminal-only");
  assert.equal(polls, 3);
  assert.equal(elapsed, 40);
});

test("accepts gone, zombie and exiting groups without sleeping", async () => {
  for (const snapshot of ["", "4243 4242 Z 501\n", "4243 4242 ?NE 501\n"]) {
    assert.equal(await waitForOwnedProcessGroupTerminal(4242, {
      inspect: () => classifyProcessGroupSnapshot(snapshot, 4242, 501),
      sleep: async () => assert.fail("terminal groups must not sleep")
    }), snapshot ? "terminal-only" : "gone");
  }
});

test("rejects permanently live descendants at the bounded deadline", async () => {
  let elapsed = 0, polls = 0;
  await assert.rejects(waitForOwnedProcessGroupTerminal(4242, {
    inspect: () => { polls += 1; return classifyProcessGroupSnapshot("4243 4242 S 501\n4244 4242 Z 501\n", 4242, 501); },
    now: () => elapsed, sleep: async milliseconds => { elapsed += milliseconds; }, timeoutMs: 60
  }), /Process group 4242 still has runnable descendants after 60ms\./);
  assert.equal(polls, 3);
  assert.equal(elapsed, 60);
});

test("refuses foreign ownership and propagates inspection failures", async () => {
  await assert.rejects(waitForOwnedProcessGroupTerminal(4242, {
    inspect: () => classifyProcessGroupSnapshot("4243 4242 Z 777\n", 4242, 501)
  }), /Process group 4242 is no longer exclusively owned\./);
  await assert.rejects(waitForOwnedProcessGroupTerminal(4242, {
    inspect: () => { throw new Error("fixture snapshot failure"); }
  }), /fixture snapshot failure/);
});

// runBoundedChild fails closed on win32 ("Bounded first-run process groups require a POSIX
// host."), and these three are the only cases that reach it: the two fixtures below need a real
// process group to reap and signal, and the launch-failure fixture asserts the rejection that
// guard produces. That guard is correct behaviour, so the tests carry the platform skip the rest
// of this suite already uses (see verify-fast.test.mjs) instead of asserting a POSIX error string.
for (const mode of ["timeout", "interrupt"]) test(`reaps a hanging process and its child after ${mode}`, { skip: process.platform === "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "serai-first-run-child-"));
  const marker = join(root, "child.pid"), fd = openSync(join(root, "log"), "wx");
  const controller = new AbortController();
  const script = `const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e',"require('node:fs').writeFileSync(process.argv[1],String(process.pid)); setInterval(()=>{},1000);",process.argv[1]],{stdio:'ignore'}); process.on('SIGTERM',()=>{ child.once('close',()=>process.exit(143)); child.kill('SIGTERM'); }); setInterval(()=>{},1000);`;
  let pgid, running;
  try {
    running = runBoundedChild(process.execPath, ["-e", script, marker], { cwd: root,
      env: { PATH: process.env.PATH ?? "" }, logFd: fd, timeoutMs: mode === "timeout" ? 500 : 5_000,
      signal: controller.signal, onSpawn: value => { pgid = value; } });
    // Keep a handshake failure from leaving an unobserved supervisor rejection.
    running.catch(() => undefined);
    await waitForFile(marker);
    if (mode === "interrupt") controller.abort("fixture-interrupt");
    const result = await running;
    assert.equal(result.termination, mode === "timeout" ? "timeout" : "fixture-interrupt");
    assert.notEqual(result.code, 0);
    assert.equal(Number.isSafeInteger(Number(readFileSync(marker, "utf8"))), true);
    await waitForOwnedProcessGroupTerminal(pgid);
  } finally {
    controller.abort("fixture-cleanup");
    if (Number.isSafeInteger(pgid)) {
      try { process.kill(-pgid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
      await waitForOwnedProcessGroupTerminal(pgid).catch(() => undefined);
    }
    await running?.catch(() => undefined);
    closeSync(fd); rmSync(root, { recursive: true, force: true });
  }
});

test("kills and reaps the child when recording its launch fails", { skip: process.platform === "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "serai-first-run-launch-"));
  const fd = openSync(join(root, "log"), "wx");
  let pid;
  try {
    await assert.rejects(runBoundedChild(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      cwd: root, env: { PATH: process.env.PATH ?? "" }, logFd: fd, timeoutMs: 5_000,
      onSpawn: value => { pid = value; throw new Error("fixture manifest persistence failure"); }
    }), /fixture manifest persistence failure/);
    assert.equal(Number.isInteger(pid), true);
    await waitForOwnedProcessGroupTerminal(pid);
  } finally {
    if (Number.isSafeInteger(pid)) {
      try { process.kill(-pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
      await waitForOwnedProcessGroupTerminal(pid).catch(() => undefined);
    }
    closeSync(fd); rmSync(root, { recursive: true, force: true });
  }
});
