// Prior-cycle failure memory, end to end: the REAL nightly program emits its
// digest through ctx.report, a fake host publishes it exactly where the fleet
// host does, and the REAL runner reader turns it back into the selector's
// memory. The fixtures in scripts/self-improve-runner.test.mjs pin the
// projection's shape; this file pins that the projection reads what the live
// loop actually writes.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  PRIOR_CYCLE_ARGS_MAX_BYTES,
  PRIOR_CYCLE_CLAIM_LIMIT,
  PRIOR_CYCLE_LIMIT,
  composeFleetRunInvocation,
  priorClaimKey,
  priorTaskKey,
  runTimer,
  summarizePriorCycles
} from "./self-improve-runner.mjs";
import selfImproveNightly, { assertPriorCycleResolution, priorCycleLines } from "../fleets/self-improve/program.mjs";

const EXECUTOR_HEAD = "1".repeat(40);
const CLAIM = "apps/cli/src/cli-help.ts";
const TITLE = "First-hour CLI help curation";
const EVIDENCE = [
  "fail-before: first-hour help omitted connect",
  "pass-after: first-hour help lists connect first",
  "workspace-suite: @serai/cli",
  "typecheck: @serai/cli"
];

function selection(overrides = {}) {
  return {
    title: TITLE,
    brief: "Add a tested first-hour help slice that teaches connect, session start, and recovery in live order.",
    acceptanceCriteria: [{ id: "AC-1", text: "First-hour help lists connect before session start." }],
    timeboxMinutes: 30,
    laneBudget: 1,
    requiredEvidenceClass: "regression",
    systemShapeChange: false,
    lanes: [{ focus: "Implement and regression-test the help slice.", claims: [CLAIM], workspaceFilters: ["@serai/cli"] }],
    ...overrides
  };
}

function laneResult(laneId, overrides = {}) {
  return {
    laneId,
    taskId: `task-${laneId}`,
    runId: `run-${laneId}`,
    claims: [],
    laneStatus: "settled",
    runStatus: "succeeded",
    summary: `${laneId} completed`,
    evidenceRefs: [],
    ...overrides
  };
}

// publishProgramReport (apps/cli/src/fleet-program-host.ts) writes
// join(dirname(manifestPath), "reports", `${name}.json`), and the program names
// that same manifest path in its digest, so the fake host derives the identical
// file. The host's safe envelope is the identity for these digest keys (none is
// a raw-payload key and no value is secret-shaped).
function publishLikeHost(root, spec, publishedAt) {
  const path = join(root, dirname(spec.data.manifestPath), "reports", `${spec.name}.json`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(spec.data, null, 2)}\n`, { mode: 0o600 });
  utimesSync(path, publishedAt, publishedAt);
  return path;
}

// One cycle of the real program. `outcome` picks where it dies:
// "selection-rejected" stops when the selector finds nothing (no task named),
// "review-rejected" stops after review, "integration-failed" stops when the
// custom integration command exits non-zero, "landed" completes.
async function runCycle(root, groupId, publishedAt, { outcome, args = {}, selected = {} } = {}) {
  const reports = [];
  const escalations = [];
  const ctx = {
    args: { timeboxMinutes: 60, maxExecutorLanes: 1, ...args },
    group: { fanOutGroupId: groupId },
    phase() {},
    log() {},
    escalate(reason) { escalations.push(reason); },
    async gate() { throw new Error("the integration program never runs an ordinary gate"); },
    async report(spec) {
      const path = publishLikeHost(root, spec, publishedAt);
      reports.push({ spec, path });
      return { path, timelineRecorded: false };
    },
    async integrate() {
      return { picked: [], skipped: [], joined: true, customCommand: { exitCode: outcome === "integration-failed" ? 1 : 0 } };
    },
    async parallel(steps) { return await Promise.all(steps.map((step) => step())); },
    async lane(spec) {
      if (spec.laneId === "selector") {
        return outcome === "selection-rejected"
          ? laneResult("selector", { runStatus: "failed", summary: "no eligible task" })
          : laneResult("selector", { summary: JSON.stringify(selection(selected)) });
      }
      if (spec.laneId === "executor-1") {
        return laneResult("executor-1", { evidenceRefs: EVIDENCE, headSha: EXECUTOR_HEAD, commits: [EXECUTOR_HEAD], claims: [CLAIM] });
      }
      return laneResult("reviewer", {
        reviewDecision: outcome === "review-rejected" ? "reject" : "approve",
        acceptanceReviews: [{ criterionId: "AC-1", verdict: "pass", evidenceRefs: [EVIDENCE[1]] }],
        summary: "Evidence reproduced.",
        evidenceRefs: [...EVIDENCE, "review-rerun: cli help suite"],
        reviewedTaskIds: ["task-executor-1"],
        reviewedHeads: { "task-executor-1": EXECUTOR_HEAD }
      });
    }
  };
  await selfImproveNightly(ctx);
  assert.equal(reports.length, 1, "every cycle publishes exactly one digest report");
  return { report: reports[0], escalations };
}

function writeIntegrationResult(root, groupId, result) {
  const directory = join(root, ".serai", "cache", "self-improve", "integration-results");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${groupId}.json`), `${JSON.stringify({ schemaVersion: 1, fanOutGroupId: groupId, ...result }, null, 2)}\n`);
}

function writeRunnerDigest(root, groupId, digest) {
  const directory = join(root, ".serai", "cache", "self-improve", "digests");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${groupId}.json`), typeof digest === "string" ? digest : JSON.stringify(digest));
}

function withRoot(prefix, body) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve()
    .then(() => body(root))
    .finally(() => rmSync(root, { recursive: true, force: true }));
}

test("the memory reads the digest the live program publishes, joined with its integration result", async () => {
  await withRoot("serai-memory-live-", async (root) => {
    const reviewed = await runCycle(root, "cycle-review-0921", new Date("2026-09-21T02:00:00.000Z"), { outcome: "review-rejected" });
    assert.equal(reviewed.escalations.length, 1);
    assert.ok(reviewed.report.path.endsWith(join(".serai", "cache", "fleets", "cycle-review-0921", "reports", "self-improve-digest.json")));

    const integrated = await runCycle(root, "cycle-gate-0922", new Date("2026-09-22T02:00:00.000Z"), { outcome: "integration-failed" });
    assert.equal(integrated.escalations.length, 1);
    // The shape integrate() writes for a red full gate.
    writeIntegrationResult(root, "cycle-gate-0922", {
      status: "failed-before-push",
      landed: false,
      pushed: false,
      error: "full gate exited 1",
      failureClass: "gate-red",
      fullGate: { command: "pnpm verify:full", status: "failed", exitCode: 1 },
      cleanup: { status: "passed" }
    });
    writeRunnerDigest(root, "skipped-20260920020000", {
      schemaVersion: 1, status: "skipped", landed: false, reason: "kill switch present", createdAt: "2026-09-20T02:00:00.000Z"
    });

    const cycles = summarizePriorCycles(root);
    assert.deepEqual(cycles.map((cycle) => cycle.fanOutGroupId), ["cycle-gate-0922", "cycle-review-0921", "skipped-20260920020000"]);
    assert.deepEqual(cycles[0], {
      fanOutGroupId: "cycle-gate-0922",
      createdAt: "2026-09-22T02:00:00.000Z",
      status: "failed",
      landed: false,
      // The program tagged it integration-failed; the integration result knows the step.
      diedReason: "gate-red",
      selectedTask: TITLE,
      selectedTaskKey: priorTaskKey(TITLE),
      selectedClaims: [CLAIM],
      reason: "integration, full gate, push confirmation, or teardown failed; see integration result",
      integrationStatus: "failed-before-push",
      integrationError: "full gate exited 1"
    });
    assert.deepEqual(cycles[1], {
      fanOutGroupId: "cycle-review-0921",
      createdAt: "2026-09-21T02:00:00.000Z",
      status: "failed",
      landed: false,
      diedReason: "review-rejected",
      selectedTask: TITLE,
      selectedTaskKey: priorTaskKey(TITLE),
      selectedClaims: [CLAIM],
      reason: "reviewer rejected, acceptance coverage incomplete, or executor evidence not anchored"
    });
    assert.equal(cycles[2].status, "skipped");
  });
});

test("a landed cycle reads back as landed", async () => {
  await withRoot("serai-memory-landed-", async (root) => {
    await runCycle(root, "cycle-landed-0922", new Date("2026-09-22T03:00:00.000Z"), { outcome: "landed" });
    writeIntegrationResult(root, "cycle-landed-0922", { status: "succeeded", landed: true, pushed: true, cleanup: { status: "passed" } });
    const [cycle] = summarizePriorCycles(root);
    assert.equal(cycle.status, "succeeded");
    assert.equal(cycle.landed, true);
    assert.equal(cycle.selectedTask, TITLE);
    assert.equal(cycle.integrationStatus, "succeeded");
  });
});

test("the reader skips what is not a cycle digest and lets the program report win its group", async () => {
  await withRoot("serai-memory-skip-", async (root) => {
    const fleets = join(root, ".serai", "cache", "fleets");
    await runCycle(root, "cycle-real-0922", new Date("2026-09-22T04:00:00.000Z"), { outcome: "review-rejected" });
    // A runner digest naming the same group loses to the program's own report.
    writeRunnerDigest(root, "cycle-real-0922", {
      fanOutGroupId: "cycle-real-0922", status: "succeeded", landed: true, createdAt: "2026-09-23T00:00:00.000Z"
    });

    const put = (group, body) => {
      mkdirSync(join(fleets, group, "reports"), { recursive: true });
      if (body !== undefined) writeFileSync(join(fleets, group, "reports", "self-improve-digest.json"), body);
    };
    put("short", JSON.stringify({ status: "failed", selectedTask: "unsafe group id" }));
    put("group_with_underscore", JSON.stringify({ status: "failed", selectedTask: "unsafe group id" }));
    put("group-not-json", "{not json");
    put("group-array-json", "[]");
    put("group-oversized", JSON.stringify({ status: "failed", selectedTask: "huge", reason: "x".repeat(300 * 1024) }));
    put("group-without-report");
    put("group-symlinked-report");
    symlinkSync(join(fleets, "cycle-real-0922", "reports", "self-improve-digest.json"),
      join(fleets, "group-symlinked-report", "reports", "self-improve-digest.json"));
    writeFileSync(join(fleets, "stray-file.json"), "{}");

    const cycles = summarizePriorCycles(root);
    assert.deepEqual(cycles.map((cycle) => cycle.fanOutGroupId), ["cycle-real-0922"]);
    assert.equal(cycles[0].status, "failed");
    assert.equal(cycles[0].landed, false);
    assert.equal(cycles[0].createdAt, "2026-09-22T04:00:00.000Z");
  });
});

test("skipped nights and task-less deaths cannot push a dead task out of the memory window", async () => {
  await withRoot("serai-memory-window-", async (root) => {
    await runCycle(root, "cycle-dead-0910", new Date("2026-09-10T02:00:00.000Z"), { outcome: "review-rejected" });
    for (let night = 11; night <= 17; night += 1) {
      writeRunnerDigest(root, `skipped-202609${night}020000`, {
        schemaVersion: 1, status: "skipped", landed: false, reason: "kill switch present",
        createdAt: `2026-09-${night}T02:00:00.000Z`
      });
    }
    await runCycle(root, "cycle-noselect-0918", new Date("2026-09-18T02:00:00.000Z"), { outcome: "selection-rejected" });
    await runCycle(root, "cycle-noselect-0919", new Date("2026-09-19T02:00:00.000Z"), { outcome: "selection-rejected" });

    const cycles = summarizePriorCycles(root);
    assert.equal(cycles.length, 5);
    assert.equal(cycles.filter((cycle) => cycle.selectedTask === TITLE).length, 1);
    assert.equal(cycles.at(-1).fanOutGroupId, "cycle-dead-0910", "the dead task keeps its slot, oldest last");
    assert.deepEqual(cycles.slice(0, 4).map((cycle) => cycle.fanOutGroupId), [
      "cycle-noselect-0919", "cycle-noselect-0918", "skipped-20260917020000", "skipped-20260916020000"
    ]);
    assert.deepEqual(summarizePriorCycles(root, { limit: 1 }).map((cycle) => cycle.fanOutGroupId), ["cycle-dead-0910"]);
    assert.deepEqual(summarizePriorCycles(root, { limit: 0 }), []);
  });
});

// --- the timer hands the memory to `hub fleet run` -------------------------

const BASE_COMMIT = "0".repeat(40);

function stageTimerProject(root) {
  mkdirSync(join(root, "fleets", "self-improve"), { recursive: true });
  writeFileSync(join(root, "fleets", "self-improve", "program.mjs"), "export default async function () {}\n");
  writeFileSync(join(root, "fleets", "self-improve", "policy.json"), "{}\n");
}

// Scripts every spawn runTimer makes. Anything unexpected throws, so a new
// spawn cannot slip past the test unnoticed.
function timerRuntime(root, { attendReason = "finished", attendTimesOut = false } = {}) {
  const launches = [];
  const halts = [];
  const stdout = [];
  const stderr = [];
  const respond = (command, args) => {
    const key = [command, ...args].join(" ");
    if (args.length === 1 && args[0] === "--version") return { code: 0, stdout: `${command} 1.0.0` };
    if (key === "git rev-parse --is-inside-work-tree") return { code: 0, stdout: "true" };
    if (key === "git fetch origin main") return { code: 0, stdout: "" };
    if (key === "git rev-parse origin/main") return { code: 0, stdout: BASE_COMMIT };
    if (key === `git cat-file -e ${BASE_COMMIT}:fleets/self-improve/program.mjs`) return { code: 0, stdout: "" };
    if (command === "hub" && args[0] === "fleet" && args[1] === "run") {
      launches.push(args);
      return { code: 0, stdout: JSON.stringify({ started: true, manifestPath: join(root, ".serai", "cache", "fleets", "cycle-tonight-0923", "manifest.json") }) };
    }
    if (command === "hub" && args[0] === "fleet" && args[1] === "attend") {
      if (attendTimesOut) throw Object.assign(new Error("hub timed out"), { code: "TIMEOUT" });
      return { code: 0, stdout: JSON.stringify({ reason: attendReason }) };
    }
    if (command === "hub" && args[0] === "fleet" && args[1] === "halt") {
      halts.push(args);
      return { code: 0, stdout: "{}" };
    }
    throw new Error(`unscripted spawn: ${key}`);
  };
  return {
    launches,
    halts,
    stdout,
    stderr,
    runtime: {
      async runInvocation(command, args) {
        return { stderr: "", stdoutTruncated: false, stderrTruncated: false, ...respond(command, args) };
      },
      async runChecked(command, args) {
        const result = respond(command, args);
        if (result.code !== 0) throw new Error(`${command} exited ${result.code}`);
        return String(result.stdout ?? "").trim();
      },
      stdout(text) { stdout.push(text); },
      stderr(text) { stderr.push(text); }
    }
  };
}

function launchedArgs(launch) {
  return JSON.parse(launch[launch.indexOf("--args") + 1]);
}

test("the timer launches tonight's program with the memory the last cycles published", async () => {
  await withRoot("serai-memory-timer-", async (root) => {
    stageTimerProject(root);
    await runCycle(root, "cycle-review-0922", new Date("2026-09-22T02:00:00.000Z"), { outcome: "review-rejected" });
    const timer = timerRuntime(root);

    await runTimer({ "project-root": root, "timebox-minutes": "60", profile: "server" }, timer.runtime);

    assert.equal(timer.launches.length, 1);
    const args = launchedArgs(timer.launches[0]);
    assert.deepEqual(args.priorCycles, [{
      fanOutGroupId: "cycle-review-0922",
      createdAt: "2026-09-22T02:00:00.000Z",
      status: "failed",
      landed: false,
      diedReason: "review-rejected",
      selectedTask: TITLE,
      selectedTaskKey: priorTaskKey(TITLE),
      selectedClaims: [CLAIM],
      reason: "reviewer rejected, acceptance coverage incomplete, or executor evidence not anchored"
    }]);
    assert.equal(args.timeboxMinutes, 60);
    assert.equal(timer.launches[0][timer.launches[0].indexOf("--baseCommit") + 1], BASE_COMMIT);
    assert.deepEqual(timer.halts, []);
    assert.equal(JSON.parse(timer.stdout.at(-1)).status, "completed");
  });
});

test("the timer launches without memory when no cycle has published one", async () => {
  await withRoot("serai-memory-timer-empty-", async (root) => {
    stageTimerProject(root);
    const timer = timerRuntime(root);
    await runTimer({ "project-root": root, "timebox-minutes": "60" }, timer.runtime);
    assert.equal(timer.launches.length, 1);
    assert.equal("priorCycles" in launchedArgs(timer.launches[0]), false);
  });
});

// --- memory text can never stop a night -------------------------------------

test("a prior title spelled with a Kelvin sign is redacted, not a wedge on every later night", async () => {
  await withRoot("serai-memory-kelvin-", async (root) => {
    stageTimerProject(root);
    // U+212A KELVIN SIGN lowercases to "k", so the command guard reads "docker"
    // here while a plain /docker/gi redaction does not match it.
    const title = "Harden the doc\u212Aer probe contract";
    await runCycle(root, "cycle-kelvin-0922", new Date("2026-09-22T02:00:00.000Z"), { outcome: "review-rejected", selected: { title } });

    for (let night = 0; night < 2; night += 1) {
      const timer = timerRuntime(root);
      await runTimer({ "project-root": root, "timebox-minutes": "60" }, timer.runtime);
      assert.equal(timer.launches.length, 1, `night ${night} launched`);
      const [cycle] = launchedArgs(timer.launches[0]).priorCycles;
      assert.equal(cycle.selectedTask, "Harden the [redacted] probe contract");
      assert.equal(cycle.fanOutGroupId, "cycle-kelvin-0922");
    }
  });
});

test("a field the guard would read as a command after JSON rendering is redacted alone, never the whole cycle", async () => {
  await withRoot("serai-memory-rendered-", async (root) => {
    stageTimerProject(root);
    // JSON renders U+001D as \u001d, so U+001D followed by "eploy" reads as
    // "deploy" only in the rendered args the guard scans.
    const title = "Harden the \u001deploy probe contract";
    await runCycle(root, "cycle-rendered-0922", new Date("2026-09-22T02:00:00.000Z"), { outcome: "review-rejected", selected: { title } });

    const timer = timerRuntime(root);
    await runTimer({ "project-root": root, "timebox-minutes": "60" }, timer.runtime);
    const { priorCycles } = launchedArgs(timer.launches[0]);
    assert.equal(priorCycles.length, 1, "the cycle stays in memory");
    assert.equal(priorCycles[0].selectedTask, "[redacted]");
    assert.equal(priorCycles[0].diedReason, "review-rejected");
    assert.deepEqual(priorCycles[0].selectedClaims, [CLAIM]);
    // The title key survives the redaction, so the block still holds.
    assert.equal(priorCycles[0].selectedTaskKey, priorTaskKey(title));
    assert.throws(() => assertPriorCycleResolution({ title }, priorCycles), /died in a prior cycle \(review-rejected\)/);
  });
});

test("an unreadable memory cache launches the night without memory instead of failing it", async () => {
  await withRoot("serai-memory-unreadable-", async (root) => {
    stageTimerProject(root);
    // A file where the fleets directory belongs makes the reader's readdir throw ENOTDIR.
    mkdirSync(join(root, ".serai", "cache"), { recursive: true });
    writeFileSync(join(root, ".serai", "cache", "fleets"), "not a directory\n");
    assert.throws(() => summarizePriorCycles(root), /ENOTDIR/);

    const timer = timerRuntime(root);
    await runTimer({ "project-root": root, "timebox-minutes": "60" }, timer.runtime);
    assert.equal(timer.launches.length, 1);
    assert.equal("priorCycles" in launchedArgs(timer.launches[0]), false);
    assert.match(timer.stderr.join(""), /prior-cycle memory unavailable, launching without it: .*ENOTDIR/);
  });
});

test("a legacy report without a died reason stays untagged and never blocks", async () => {
  await withRoot("serai-memory-legacy-", async (root) => {
    // What the program published before it tagged deaths: no diedReason field.
    const reports = join(root, ".serai", "cache", "fleets", "cycle-legacy-0901", "reports");
    mkdirSync(reports, { recursive: true });
    writeFileSync(join(reports, "self-improve-digest.json"), JSON.stringify({
      status: "failed", selectedTask: TITLE, landed: false, manifestPath: ".serai/cache/fleets/cycle-legacy-0901/manifest.json",
      reason: "integration, full gate, push confirmation, or teardown failed; see integration result"
    }));
    writeIntegrationResult(root, "cycle-legacy-0901", {
      status: "failed-before-push", landed: false, pushed: false, error: "full gate exited 1", failureClass: "gate-red", cleanup: { status: "passed" }
    });
    const cycles = summarizePriorCycles(root);
    assert.equal(cycles.length, 1);
    assert.equal("diedReason" in cycles[0], false);
    assert.equal(cycles[0].integrationStatus, "failed-before-push");
    assert.doesNotThrow(() => assertPriorCycleResolution({ title: TITLE }, cycles));
  });
});

test("a cycle that landed but failed teardown reads back as landed and never blocks its task", async () => {
  await withRoot("serai-memory-teardown-", async (root) => {
    // integrate() exits 1 when teardown fails, even after the push landed, so
    // the program stops with landed:false and "integration-failed".
    const cycle = await runCycle(root, "cycle-teardown-0922", new Date("2026-09-22T02:00:00.000Z"), { outcome: "integration-failed" });
    assert.equal(cycle.report.spec.data.landed, false);
    // The integration result integrate() writes for that case.
    writeIntegrationResult(root, "cycle-teardown-0922", {
      status: "succeeded",
      landed: true,
      pushed: true,
      failureClass: "teardown-failed",
      cleanup: { status: "failed", reason: "temporary integration worktree teardown failed" }
    });

    const cycles = summarizePriorCycles(root);
    assert.equal(cycles[0].landed, true);
    assert.equal(cycles[0].diedReason, "teardown-failed");
    assert.doesNotThrow(() => assertPriorCycleResolution({ title: TITLE }, cycles));

    // Tonight's real program is not rejected for picking the landed task again.
    const tonight = await runCycle(root, "cycle-tonight-0923", new Date("2026-09-23T02:00:00.000Z"), {
      outcome: "landed",
      args: { dryRun: true, priorCycles: cycles }
    });
    assert.deepEqual(tonight.escalations, []);
    assert.equal(tonight.report.spec.data.status, "supervised-dry-run");
  });
});

test("a cycle that died before landing still blocks its task", async () => {
  await withRoot("serai-memory-still-blocks-", async (root) => {
    await runCycle(root, "cycle-origin-0922", new Date("2026-09-22T02:00:00.000Z"), { outcome: "integration-failed" });
    writeIntegrationResult(root, "cycle-origin-0922", {
      status: "failed-before-push", landed: false, pushed: false, failureClass: "origin-moved",
      error: "origin/main moved during the frozen full gate", cleanup: { status: "passed" }
    });
    const cycles = summarizePriorCycles(root);
    assert.equal(cycles[0].landed, false);
    assert.throws(() => assertPriorCycleResolution({ title: TITLE }, cycles), /died in a prior cycle \(origin-moved\)/);

    const tonight = await runCycle(root, "cycle-tonight-0923", new Date("2026-09-23T02:00:00.000Z"), {
      outcome: "landed",
      args: { dryRun: true, priorCycles: cycles }
    });
    assert.equal(tonight.escalations.length, 1);
    assert.equal(tonight.report.spec.data.diedReason, "selection-rejected");
  });
});

test("a kill-switch night spawns nothing and leaves a skipped digest tagged kill-switch", async () => {
  await withRoot("serai-memory-killswitch-", async (root) => {
    stageTimerProject(root);
    mkdirSync(join(root, ".serai"), { recursive: true });
    writeFileSync(join(root, ".serai", "runner.halt"), "");
    const timer = timerRuntime(root);

    await runTimer({ "project-root": root, "timebox-minutes": "60" }, timer.runtime);

    assert.deepEqual(timer.launches, []);
    const printed = JSON.parse(timer.stdout.at(-1));
    assert.equal(printed.status, "skipped");
    const digest = JSON.parse(readFileSync(printed.digestPath, "utf8"));
    assert.equal(digest.diedReason, "kill-switch");
    assert.equal(digest.landed, false);
    assert.match(digest.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    const [cycle] = summarizePriorCycles(root);
    assert.equal(cycle.status, "skipped");
    assert.equal(cycle.diedReason, "kill-switch");
    assert.equal("selectedTask" in cycle, false);
  });
});

// --- the memory stays small enough to launch -------------------------------

// Linux caps one argv string at 128 KiB (MAX_ARG_STRLEN); `--args` is one.
const MAX_ARG_STRLEN = 128 * 1024;

function argsOf(invocation) {
  return invocation.args[invocation.args.indexOf("--args") + 1];
}

test("an over-long claim is dropped from the memory, never clipped into a path that matches nothing", async () => {
  await withRoot("serai-memory-longclaim-", async (root) => {
    const longClaim = `apps/cli/src/${"a".repeat(9 * 1024)}.ts`;
    const selected = { lanes: [{ focus: "Implement and regression-test the help slice.", claims: [CLAIM, longClaim], workspaceFilters: ["@serai/cli"] }] };
    const cycle = await runCycle(root, "cycle-longclaim-0922", new Date("2026-09-22T02:00:00.000Z"), { outcome: "review-rejected", selected });
    assert.deepEqual(cycle.report.spec.data.selectedClaims, [CLAIM, longClaim].sort());

    const [projected] = summarizePriorCycles(root);
    assert.deepEqual(projected.selectedClaims, [CLAIM]);
  });
});

test("the --args payload stays under the argv ceiling whatever the prior cycles carry", () => {
  const root = "/tmp/serai-worker";
  const baseCommit = "0".repeat(40);
  // The shape that broke launch: five cycles of sixteen 9 KB claims.
  const huge = Array.from({ length: PRIOR_CYCLE_LIMIT }, (_, index) => ({
    createdAt: `2026-09-2${index}T02:00:00.000Z`, status: "failed", landed: false, diedReason: "gate-red",
    selectedTask: `task ${index}`,
    selectedClaims: Array.from({ length: PRIOR_CYCLE_CLAIM_LIMIT }, (_, claim) => `apps/cli/src/${String(claim).padStart(2, "0")}${"b".repeat(9 * 1024)}.ts`)
  }));
  const hugeArgs = argsOf(composeFleetRunInvocation({ projectRoot: root, baseCommit, priorCycles: huge }));
  assert.ok(Buffer.byteLength(hugeArgs, "utf8") < MAX_ARG_STRLEN, `args is ${Buffer.byteLength(hugeArgs, "utf8")} bytes`);
  assert.equal(JSON.parse(hugeArgs).priorCycles.length, PRIOR_CYCLE_LIMIT);
  assert.ok(JSON.parse(hugeArgs).priorCycles.every((cycle) => !("selectedClaims" in cycle)));

  // Claims and text at the per-string bound, in three-byte characters: every
  // entry is individually legal, together they exceed the budget, and the
  // oldest entries go first.
  const wide = "\u754c";
  const dense = Array.from({ length: PRIOR_CYCLE_LIMIT }, (_, index) => ({
    createdAt: `2026-09-2${9 - index}T02:00:00.000Z`, status: "failed", landed: false, diedReason: "review-rejected",
    selectedTask: `dense ${index} ${wide.repeat(200)}`,
    reason: wide.repeat(230),
    integrationError: wide.repeat(230),
    selectedClaims: Array.from({ length: PRIOR_CYCLE_CLAIM_LIMIT }, (_, claim) => `docs/${claim}${wide.repeat(220)}.md`)
  }));
  const denseArgs = JSON.parse(argsOf(composeFleetRunInvocation({ projectRoot: root, baseCommit, priorCycles: dense })));
  assert.ok(denseArgs.priorCycles.length >= 1 && denseArgs.priorCycles.length < PRIOR_CYCLE_LIMIT);
  assert.ok(Buffer.byteLength(JSON.stringify(denseArgs.priorCycles), "utf8") <= PRIOR_CYCLE_ARGS_MAX_BYTES);
  assert.deepEqual(
    denseArgs.priorCycles.map((cycle) => cycle.createdAt),
    dense.slice(0, denseArgs.priorCycles.length).map((cycle) => cycle.createdAt)
  );
  assert.equal(denseArgs.priorCycles[0].selectedClaims.length, PRIOR_CYCLE_CLAIM_LIMIT);
});

test("claims travel verbatim unless a spelling names a forbidden command, which is shown redacted and matched by key", () => {
  const fullwidth = "apps/\uff43\uff4c\uff49/help.ts";
  const kelvin = "scripts/doc\u212Aer-probe.mjs";
  const invocation = composeFleetRunInvocation({
    projectRoot: "/tmp/serai-worker",
    baseCommit: "0".repeat(40),
    priorCycles: [{ status: "failed", landed: false, diedReason: "gate-red", selectedTask: "T", selectedClaims: [fullwidth, kelvin, CLAIM] }]
  });
  const [cycle] = JSON.parse(argsOf(invocation)).priorCycles;
  // Never folded: the fullwidth path is not a guarded word and travels as written.
  assert.deepEqual(cycle.selectedClaims, [fullwidth, "scripts/[redacted]-probe.mjs", CLAIM]);
  assert.deepEqual(cycle.redactedClaimKeys, [priorClaimKey(kelvin)]);
  assert.throws(() => assertPriorCycleResolution({ title: "Other", lanes: [{ claims: [kelvin] }] }, [cycle]), /gate-red/);
});

test("a dead cycle's claim naming supabase still blocks the same path under a new title", async () => {
  await withRoot("serai-memory-guarded-claim-", async (root) => {
    stageTimerProject(root);
    const storeClaim = "packages/core/src/supabase-store.ts";
    const lanes = [{ focus: "Harden the store's retry path.", claims: [storeClaim], workspaceFilters: ["@serai/core"] }];
    await runCycle(root, "cycle-store-0922", new Date("2026-09-22T02:00:00.000Z"), {
      outcome: "review-rejected", selected: { title: "Harden the store retry path", lanes }
    });

    const timer = timerRuntime(root);
    await runTimer({ "project-root": root, "timebox-minutes": "60" }, timer.runtime);
    const { priorCycles } = launchedArgs(timer.launches[0]);
    // The path cannot travel verbatim past the command guard: it is shown
    // redacted and its identity travels as a key.
    assert.deepEqual(priorCycles[0].selectedClaims, ["packages/core/src/[redacted]-store.ts"]);
    assert.equal(priorCycles[0].redactedClaimKeys.length, 1);
    assert.equal(JSON.stringify(priorCycles).toLowerCase().includes("supabase"), false);

    // Tonight's real program refuses the same path under a reworded title...
    const tonight = await runCycle(root, "cycle-tonight-0923", new Date("2026-09-23T02:00:00.000Z"), {
      outcome: "landed",
      args: { dryRun: true, priorCycles },
      selected: { title: "Make store retries observable", lanes }
    });
    assert.equal(tonight.escalations.length, 1);
    assert.match(tonight.escalations[0], /died in a prior cycle \(review-rejected\)/);
    // ...and still selects a neighbouring path.
    assert.doesNotThrow(() => assertPriorCycleResolution(
      { title: "Make store retries observable", lanes: [{ claims: ["packages/core/src/supabase/repositories/hook-closeout.ts"] }] },
      priorCycles
    ));
  });
});

test("an entry the guard would still refuse is dropped, never the night", () => {
  const invocation = composeFleetRunInvocation({
    projectRoot: "/tmp/serai-worker",
    baseCommit: "0".repeat(40),
    priorCycles: [
      { status: "failed", landed: false, "deploy-note": "a key is not free text and is not redacted" },
      { status: "failed", landed: false, reason: "gate red" }
    ]
  });
  assert.deepEqual(JSON.parse(argsOf(invocation)).priorCycles, [{ status: "failed", landed: false, reason: "gate red" }]);
});

test("status fields are clipped in the projection and every row is re-bounded in the brief", async () => {
  await withRoot("serai-memory-clip-", async (root) => {
    const reports = join(root, ".serai", "cache", "fleets", "cycle-bloat-0922", "reports");
    mkdirSync(reports, { recursive: true });
    writeFileSync(join(reports, "self-improve-digest.json"), JSON.stringify({
      status: `failed ${"s".repeat(2000)}`, landed: false, selectedTask: TITLE
    }));
    writeIntegrationResult(root, "cycle-bloat-0922", { status: `failed-before-push ${"i".repeat(2000)}`, landed: false });
    const [cycle] = summarizePriorCycles(root);
    assert.ok(cycle.status.length <= 240 && cycle.status.startsWith("failed "));
    assert.ok(cycle.integrationStatus.length <= 240 && cycle.integrationStatus.startsWith("failed-before-push "));
  });

  const [, row] = priorCycleLines([{
    status: "failed", landed: false, selectedTask: "t".repeat(5000), reason: "r".repeat(5000),
    integrationError: "e".repeat(5000), selectedClaims: [CLAIM, `docs/${"x".repeat(500)}.md`]
  }]);
  const parsed = JSON.parse(row);
  for (const key of ["selectedTask", "reason", "integrationError"]) assert.ok(parsed[key].length <= 240, key);
  assert.deepEqual(parsed.selectedClaims, [CLAIM]);
  assert.ok(row.length < 1024);
});

// --- a cycle the runner had to halt is remembered too ------------------------

const SECOND_CLAIM = "apps/cli/test/cli-help.test.ts";

// What the conductor's manifest holds mid-execution: the selector and the two
// executor lanes the program delegated, with their claims.
function writeTonightManifest(root) {
  const directory = join(root, ".serai", "cache", "fleets", "cycle-tonight-0923");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "manifest.json"), JSON.stringify({
    schemaVersion: 1,
    kind: "serai-fleet-manifest",
    fanOutGroupId: "cycle-tonight-0923",
    lanes: [
      { laneId: "selector", laneClaims: [] },
      { laneId: "executor-1", laneClaims: [CLAIM] },
      { laneId: "executor-2", laneClaims: [SECOND_CLAIM] }
    ]
  }));
}

test("a cycle halted on the wall-clock timebox is remembered by its executor claims and blocks them", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-09-23T06:30:00.000Z") });
  await withRoot("serai-memory-timebox-", async (root) => {
    stageTimerProject(root);
    writeTonightManifest(root);
    // Newer task-less nights must not push the halted cycle out of the window.
    for (let hour = 7; hour <= 12; hour += 1) {
      writeRunnerDigest(root, `skipped-20260923${String(hour).padStart(2, "0")}0000`, {
        schemaVersion: 1, status: "skipped", diedReason: "kill-switch", landed: false, reason: "kill switch present",
        createdAt: `2026-09-23T${String(hour).padStart(2, "0")}:00:00.000Z`
      });
    }
    const timer = timerRuntime(root, { attendTimesOut: true });

    await assert.rejects(
      runTimer({ "project-root": root, "timebox-minutes": "60" }, timer.runtime),
      /fleet exceeded the wall-clock timebox and was halted/
    );
    assert.equal(timer.halts.length, 1);

    const digest = JSON.parse(readFileSync(join(root, ".serai", "cache", "self-improve", "digests", "cycle-tonight-0923.json"), "utf8"));
    assert.equal(digest.diedReason, "timebox");
    assert.equal(digest.status, "failed");
    assert.equal(digest.landed, false);
    assert.equal(digest.createdAt, "2026-09-23T06:30:00.000Z");
    assert.deepEqual(digest.selectedClaims, [CLAIM, SECOND_CLAIM].sort());

    const cycles = summarizePriorCycles(root);
    const halted = cycles.find((cycle) => cycle.fanOutGroupId === "cycle-tonight-0923");
    assert.ok(halted, "the halted cycle keeps its slot behind newer skipped nights");
    assert.equal(halted.diedReason, "timebox");
    assert.throws(
      () => assertPriorCycleResolution({ title: "A different title", lanes: [{ claims: [SECOND_CLAIM] }] }, cycles),
      /died in a prior cycle \(timebox\)/
    );
  });
});

test("an attention halt records attention-halt, and never overrides a digest the program published", async () => {
  await withRoot("serai-memory-attention-", async (root) => {
    stageTimerProject(root);
    writeTonightManifest(root);
    const conductorHalt = timerRuntime(root, { attendReason: "stalled" });
    await assert.rejects(runTimer({ "project-root": root, "timebox-minutes": "60" }, conductorHalt.runtime), /fleet stopped for attention: stalled/);
    const recorded = JSON.parse(readFileSync(join(root, ".serai", "cache", "self-improve", "digests", "cycle-tonight-0923.json"), "utf8"));
    assert.equal(recorded.diedReason, "attention-halt");
  });

  await withRoot("serai-memory-attention-program-", async (root) => {
    stageTimerProject(root);
    writeTonightManifest(root);
    // The program stopped on its own (review rejected) and escalated, which the
    // timer sees as an attention stop; the program's digest is the record.
    await runCycle(root, "cycle-tonight-0923", new Date("2026-09-23T02:00:00.000Z"), { outcome: "review-rejected" });
    const escalated = timerRuntime(root, { attendReason: "escalated" });
    await assert.rejects(runTimer({ "project-root": root, "timebox-minutes": "60" }, escalated.runtime), /fleet stopped for attention: escalated/);
    assert.equal(existsSync(join(root, ".serai", "cache", "self-improve", "digests", "cycle-tonight-0923.json")), false);
    const [cycle] = summarizePriorCycles(root);
    assert.equal(cycle.diedReason, "review-rejected");
    assert.equal(cycle.selectedTask, TITLE);
  });
});

// --- a cycle whose program never published its digest -----------------------
//
// The host escalates an integration failure inside ctx.integrate, before the
// program's own stop() publishes its digest, so `fleet attend` can return
// "finished" first; the daemon can then stop and refuse the late report, or
// die outright. The runner is not halting in that case, so nothing records the
// cycle except the next fire's reader.

function writeProgramRun(root, groupId, programPath = join(root, "fleets", "self-improve", "program.mjs")) {
  const directory = join(root, ".serai", "cache", "fleets", groupId);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "conductor.program.json"), JSON.stringify({ programPath, baseCommit: BASE_COMMIT, repoRoot: root }));
}

function writeManifest(root, groupId, { createdAt = "2026-09-22T02:00:00.000Z", claims = [[CLAIM]] } = {}) {
  const directory = join(root, ".serai", "cache", "fleets", groupId);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "manifest.json"), JSON.stringify({
    schemaVersion: 1,
    kind: "serai-fleet-manifest",
    createdAt,
    fanOutGroupId: groupId,
    lanes: [
      { laneId: "selector", laneClaims: [] },
      ...claims.map((laneClaims, index) => ({ laneId: `executor-${index + 1}`, laneClaims }))
    ]
  }));
}

test("a cycle that never published its digest is remembered as report-missing and blocks its claims", async () => {
  await withRoot("serai-memory-report-missing-", async (root) => {
    writeProgramRun(root, "cycle-silent-0922");
    writeManifest(root, "cycle-silent-0922", { claims: [[CLAIM], [SECOND_CLAIM]] });

    const [cycle] = summarizePriorCycles(root);
    assert.equal(cycle.fanOutGroupId, "cycle-silent-0922");
    assert.equal(cycle.status, "failed");
    assert.equal(cycle.landed, false);
    assert.equal(cycle.diedReason, "report-missing");
    assert.equal(cycle.createdAt, "2026-09-22T02:00:00.000Z");
    assert.deepEqual(cycle.selectedClaims, [CLAIM, SECOND_CLAIM].sort());
    assert.throws(
      () => assertPriorCycleResolution({ title: "Any title at all", lanes: [{ claims: [SECOND_CLAIM] }] }, [cycle]),
      /died in a prior cycle \(report-missing\)/
    );
  });
});

test("a cycle with no digest but an integration result reads the class the integration step recorded", async () => {
  await withRoot("serai-memory-report-missing-gate-", async (root) => {
    writeProgramRun(root, "cycle-gate-silent-0922");
    writeManifest(root, "cycle-gate-silent-0922");
    writeIntegrationResult(root, "cycle-gate-silent-0922", {
      status: "failed-before-push", landed: false, pushed: false, error: "full gate exited 1", failureClass: "gate-red",
      fullGate: { command: "pnpm verify:full", status: "failed", exitCode: 1 }, cleanup: { status: "passed" }
    });
    writeProgramRun(root, "cycle-landed-silent-0921");
    writeManifest(root, "cycle-landed-silent-0921", { createdAt: "2026-09-21T02:00:00.000Z" });
    writeIntegrationResult(root, "cycle-landed-silent-0921", { status: "succeeded", landed: true, pushed: true, cleanup: { status: "passed" } });

    const byId = Object.fromEntries(summarizePriorCycles(root).map((cycle) => [cycle.fanOutGroupId, cycle]));
    assert.equal(byId["cycle-gate-silent-0922"].diedReason, "gate-red");
    assert.equal(byId["cycle-gate-silent-0922"].integrationStatus, "failed-before-push");
    assert.equal(byId["cycle-landed-silent-0921"].landed, true);
    assert.equal(byId["cycle-landed-silent-0921"].diedReason, "none");
    assert.throws(() => assertPriorCycleResolution({ title: "T", lanes: [{ claims: [CLAIM] }] }, [byId["cycle-gate-silent-0922"]]), /gate-red/);
    assert.doesNotThrow(() => assertPriorCycleResolution({ title: "T", lanes: [{ claims: [CLAIM] }] }, [byId["cycle-landed-silent-0921"]]));
  });
});

test("a report published after attend returned supersedes report-missing on the next fire", async () => {
  await withRoot("serai-memory-late-report-", async (root) => {
    stageTimerProject(root);
    // Night one: attend returns "finished" before the program's report lands.
    writeProgramRun(root, "cycle-tonight-0923");
    writeTonightManifest(root);
    const nightOne = timerRuntime(root);
    await runTimer({ "project-root": root, "timebox-minutes": "60" }, nightOne.runtime);
    assert.equal(JSON.parse(nightOne.stdout.at(-1)).status, "completed");
    assert.equal(summarizePriorCycles(root)[0].diedReason, "report-missing");

    // The report lands late; the next fire reads the program's own record.
    await runCycle(root, "cycle-tonight-0923", new Date("2026-09-23T02:05:00.000Z"), { outcome: "review-rejected" });
    const nightTwo = timerRuntime(root);
    await runTimer({ "project-root": root, "timebox-minutes": "60" }, nightTwo.runtime);
    const [cycle] = launchedArgs(nightTwo.launches[0]).priorCycles;
    assert.equal(cycle.fanOutGroupId, "cycle-tonight-0923");
    assert.equal(cycle.diedReason, "review-rejected");
    assert.equal(cycle.selectedTask, TITLE);
  });
});

test("a halted cycle keeps the class the runner recorded, and other programs' fleets are not cycles", async () => {
  await withRoot("serai-memory-report-missing-scope-", async (root) => {
    stageTimerProject(root);
    writeProgramRun(root, "cycle-tonight-0923");
    writeTonightManifest(root);
    const halted = timerRuntime(root, { attendReason: "stalled" });
    await assert.rejects(runTimer({ "project-root": root, "timebox-minutes": "60" }, halted.runtime), /attention: stalled/);

    writeProgramRun(root, "fleet-other-program-0922", join(root, "fleets", "templates", "fix-fleet.mjs"));
    writeManifest(root, "fleet-other-program-0922");
    mkdirSync(join(root, ".serai", "cache", "fleets", "fleet-no-program-run-0922"), { recursive: true });

    const cycles = summarizePriorCycles(root);
    assert.deepEqual(cycles.map((cycle) => cycle.fanOutGroupId), ["cycle-tonight-0923"]);
    assert.equal(cycles[0].diedReason, "attention-halt");
  });
});

test("a malformed integration result never discards the cycle it belongs to", async () => {
  await withRoot("serai-memory-bad-integration-", async (root) => {
    // A result truncated by a killed integrate step.
    const truncate = (groupId) => {
      const directory = join(root, ".serai", "cache", "self-improve", "integration-results");
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, `${groupId}.json`), '{"status":"failed-before-push","landed":fal');
    };
    await runCycle(root, "cycle-reported-0922", new Date("2026-09-22T02:00:00.000Z"), { outcome: "integration-failed" });
    truncate("cycle-reported-0922");
    writeProgramRun(root, "cycle-silent-0921");
    writeManifest(root, "cycle-silent-0921", { createdAt: "2026-09-21T02:00:00.000Z" });
    truncate("cycle-silent-0921");

    const byId = Object.fromEntries(summarizePriorCycles(root).map((cycle) => [cycle.fanOutGroupId, cycle]));
    // The program's own tag stands when the result cannot refine it.
    assert.equal(byId["cycle-reported-0922"].diedReason, "integration-failed");
    assert.equal(byId["cycle-reported-0922"].selectedTask, TITLE);
    assert.equal("integrationStatus" in byId["cycle-reported-0922"], false);
    assert.equal(byId["cycle-silent-0921"].diedReason, "report-missing");
    assert.deepEqual(byId["cycle-silent-0921"].selectedClaims, [CLAIM]);
  });
});

test("rejected reselections and cycles that died during selection never push the dead task out of memory", async () => {
  await withRoot("serai-memory-rejections-", async (root) => {
    await runCycle(root, "cycle-dead-0910", new Date("2026-09-10T02:00:00.000Z"), { outcome: "review-rejected" });
    // Six nights where the selector re-picks the dead task without a resolution:
    // the real program rejects each one, and each rejection publishes a digest.
    for (let night = 11; night <= 16; night += 1) {
      const rejected = await runCycle(root, `cycle-rejected-09${night}`, new Date(`2026-09-${night}T02:00:00.000Z`), {
        outcome: "landed", args: { dryRun: true, priorCycles: summarizePriorCycles(root) }
      });
      assert.equal(rejected.report.spec.data.diedReason, "selection-rejected", `night ${night} was rejected`);
    }
    // Two nights whose daemon died while the selector ran: no report, no executor lanes.
    for (const night of [17, 18]) {
      writeProgramRun(root, `cycle-selector-died-09${night}`);
      writeManifest(root, `cycle-selector-died-09${night}`, { createdAt: `2026-09-${night}T02:00:00.000Z`, claims: [] });
    }

    const cycles = summarizePriorCycles(root);
    assert.equal(cycles.length, PRIOR_CYCLE_LIMIT);
    assert.equal(cycles.at(-1).fanOutGroupId, "cycle-dead-0910", "the dead task keeps its slot");
    assert.throws(() => assertPriorCycleResolution({ title: TITLE }, cycles), /died in a prior cycle \(review-rejected\)/);
  });
});
