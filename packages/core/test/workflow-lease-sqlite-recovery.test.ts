import "../src/scheduler-runners.js";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { describeWorkflowTaskRecovery, readWorkflowScheduleLease } from "../src/workflow-lease.js";
import { materializeClaimedWorkflowScheduleRunOnStore, planWorkflowScheduleRun, runWorkflowScheduleNowViaStore } from "../src/scheduler.js";
import { SqliteHubStore } from "../src/store/sqlite.js";

const NOW = "2026-10-09T12:00:00.000Z";
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "serai-lease-recovery-"));
  for (const name of ["home", "xdg", "tmp"]) mkdirSync(join(root, name));
  directories.push(root);
  return { root, path: join(root, "store.sqlite") };
}

async function loseClaimingWorker(path: string, root: string, taskId: string): Promise<{ taskId: string; claimToken: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "fixtures/workflow-lease-lost-worker.ts")], {
      env: { PATH: process.env.PATH ?? "", HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "xdg"), TMPDIR: join(root, "tmp"), SERAI_TEST_SQLITE_PATH: path, SERAI_TEST_TASK_ID: taskId },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "", stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 20_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut || code !== null || signal !== "SIGKILL") return reject(new Error(`Worker did not commit then die: timeout=${timedOut}, code=${code}, signal=${signal}, stderr=${stderr}`));
      try { resolve(JSON.parse(stdout) as { taskId: string; claimToken: string }); }
      catch (error) { reject(error); }
    });
  });
}

describe("SQLite application lease recovery after cold reopen", () => {
  it("reclaims one committed delegated task after worker death, rejects its old token and settles linked rows", async () => {
    const { root, path } = fixture();
    const seed = createDemoDataset();
    const setup = new SqliteHubStore(seed, path);
    const delegated = setup.delegateTask({ ...SCOPE, instructions: "Survive a worker crash", assignedActorId: SCOPE.actorId, assignedSurface: "codex", now: NOW });
    const counts = { tasks: setup.snapshot().workflowTasks.length, runs: setup.snapshot().runs.length, delegations: setup.snapshot().delegationRecords.length };
    setup.close();
    const lost = await loseClaimingWorker(path, root, delegated.task.id);
    const reopened = new SqliteHubStore(seed, path, { createIfMissing: false });
    try {
      const now = "2026-10-09T12:01:00.000Z";
      const abandoned = reopened.snapshot().workflowTasks.find((task) => task.id === delegated.task.id)!;
      expect(abandoned.claimToken).toBe(lost.claimToken);
      expect(describeWorkflowTaskRecovery(reopened.snapshot(), abandoned, { now, capabilities: reopened.capabilities })).toMatchObject({
        taskStatus: "running", lease: { state: "expired", owned: false, recoveryAction: "reclaim", claimAtomicity: "local-file-linearizable" },
        run: { id: delegated.task.runId, status: "running" }, delegation: { id: delegated.delegation.id, status: "running" }
      });
      const replacement = reopened.claimWorkflowTask({ ...SCOPE, taskId: abandoned.id, now, leaseSeconds: 60 });
      expect(replacement.task.id).toBe(abandoned.id);
      expect(replacement.task.claimToken).not.toBe(lost.claimToken);
      const beforeStale = structuredClone(reopened.snapshot());
      expect(() => reopened.completeWorkflowTask({ ...SCOPE, taskId: abandoned.id, claimToken: lost.claimToken, safeResult: { summary: "stale" }, now })).toThrow(/claim token does not match/);
      expect(reopened.snapshot()).toEqual(beforeStale);
      const completed = reopened.completeWorkflowTask({ ...SCOPE, taskId: abandoned.id, claimToken: replacement.task.claimToken, safeResult: { summary: "recovered" }, now: "2026-10-09T12:01:10.000Z" });
      expect(describeWorkflowTaskRecovery(reopened.snapshot(), completed.task, { now: "2026-10-09T12:01:10.000Z", capabilities: reopened.capabilities })).toMatchObject({
        taskStatus: "succeeded", lease: { state: "terminal", owned: false, recoveryAction: "none" }, run: { status: "succeeded" }, delegation: { status: "succeeded" }
      });
      expect({ tasks: reopened.snapshot().workflowTasks.length, runs: reopened.snapshot().runs.length, delegations: reopened.snapshot().delegationRecords.length }).toEqual(counts);
    } finally { reopened.close(); }
    const verified = new SqliteHubStore(seed, path, { createIfMissing: false });
    try {
      expect(verified.snapshot().workflowTasks.find((task) => task.id === delegated.task.id)).toMatchObject({ status: "succeeded" });
      expect(verified.snapshot().delegationRecords.find((record) => record.id === delegated.delegation.id)).toMatchObject({ status: "succeeded" });
      expect(verified.snapshot().runs.find((run) => run.id === delegated.task.runId)).toMatchObject({ status: "succeeded" });
    } finally { verified.close(); }
  }, 30_000);

  it("repairs an interrupted schedule projection from its committed task after reopening without duplicating its lifecycle", async () => {
    const { path } = fixture();
    const seed = createDemoDataset();
    const setup = new SqliteHubStore(seed, path);
    const { schedule } = setup.createWorkflowSchedule({ ...SCOPE, name: "Committed admission recovery", targetKind: "tool", targetToolName: "hub.get_context", intervalMinutes: 60, nextRunAt: NOW, now: NOW });
    const input = { ...SCOPE, scheduleId: schedule.id, dueAt: NOW, now: NOW };
    const claim = planWorkflowScheduleRun(setup.snapshot(), input);
    if (claim.kind !== "claim") throw new Error("Fixture expected a new schedule claim");
    setup.appendWorkflowSchedule(claim.claimedSchedule);
    const committed = materializeClaimedWorkflowScheduleRunOnStore(setup, input, claim.claimedSchedule, claim.key, NOW);
    // Import/fault boundary: the task and receipt committed while the visible schedule still
    // carries its original slot claim. Reopen the actual journal before recovering that state.
    setup.appendWorkflowSchedule(claim.claimedSchedule);
    const counts = { tasks: setup.snapshot().workflowTasks.length, receipts: setup.snapshot().receipts.length, runs: setup.snapshot().runs.length, delegations: setup.snapshot().delegationRecords.length };
    setup.close();
    const reopened = new SqliteHubStore(seed, path, { createIfMissing: false });
    try {
      expect(readWorkflowScheduleLease(reopened.snapshot().workflowSchedules.find((row) => row.id === schedule.id)!, { now: "2026-10-09T12:16:00.000Z", capabilities: reopened.capabilities })).toMatchObject({ state: "expired", recoveryAction: "rerun-same-slot", claimAtomicity: "local-file-linearizable" });
      const recovered = await runWorkflowScheduleNowViaStore(reopened, { ...input, now: "2026-10-09T12:16:00.000Z" });
      expect(recovered).toMatchObject({ existing: true, task: { id: committed.task!.id }, schedule: { lastTaskId: committed.task!.id, nextRunAt: "2026-10-09T13:00:00.000Z" } });
      expect(recovered.schedule.claimToken).toBeUndefined();
      expect({ tasks: reopened.snapshot().workflowTasks.length, receipts: reopened.snapshot().receipts.length, runs: reopened.snapshot().runs.length, delegations: reopened.snapshot().delegationRecords.length }).toEqual(counts);
    } finally { reopened.close(); }
  });

  it("recovers and cancels a lost quorum child after cold reopen while preserving its terminal parent", async () => {
    const { root, path } = fixture();
    const seed = createDemoDataset();
    const setup = new SqliteHubStore(seed, path);
    const batch = setup.delegateBatch({
      ...SCOPE,
      joinPolicy: "quorum:1",
      items: [{ instructions: "Finish the quorum" }, { instructions: "Worker whose claim will outlive the parent" }],
      now: NOW
    });
    const [winner, outstanding] = batch.items;
    setup.close();
    const lost = await loseClaimingWorker(path, root, outstanding!.task.id);
    const settledParentStore = new SqliteHubStore(seed, path, { createIfMissing: false });
    try {
      settledParentStore.completeWorkflowTask({ ...SCOPE, taskId: winner!.task.id, safeResult: { summary: "quorum met" }, now: "2026-10-09T12:00:30.000Z" });
    } finally { settledParentStore.close(); }

    const reopened = new SqliteHubStore(seed, path, { createIfMissing: false });
    const before = structuredClone(reopened.snapshot());
    try {
      const task = before.workflowTasks.find((row) => row.id === outstanding!.task.id)!;
      const now = "2026-10-09T12:01:00.000Z";
      expect(describeWorkflowTaskRecovery(before, task, { now, capabilities: reopened.capabilities })).toMatchObject({
        taskStatus: "running", lease: { state: "expired", recoveryAction: "reclaim", claimAtomicity: "local-file-linearizable" },
        run: { status: "succeeded" }, delegation: { status: "running" }
      });
      const replacement = reopened.claimWorkflowTask({ ...SCOPE, taskId: task.id, leaseSeconds: 60, now });
      expect(replacement.task.claimToken).not.toBe(lost.claimToken);
      expect(replacement.task.sourceReceiptIds).toContain(replacement.receipt.id);
      const beforeStale = structuredClone(reopened.snapshot());
      expect(() => reopened.cancelWorkflowTask({ ...SCOPE, taskId: task.id, claimToken: lost.claimToken, reason: "stale", now }))
        .toThrow(/claim token does not match/);
      expect(reopened.snapshot()).toEqual(beforeStale);
      const cancelled = reopened.cancelWorkflowTask({ ...SCOPE, taskId: task.id, claimToken: replacement.task.claimToken, reason: "recovered after worker loss", now: "2026-10-09T12:01:10.000Z" });
      expect(cancelled.task.status).toBe("cancelled");
      expect(reopened.snapshot().runs).toEqual(before.runs);
      expect(reopened.snapshot().runEvents).toEqual(before.runEvents);
      expect(reopened.snapshot().workflowTasks).toHaveLength(before.workflowTasks.length);
      expect(reopened.snapshot().delegationRecords).toHaveLength(before.delegationRecords.length);
    } finally { reopened.close(); }

    const verified = new SqliteHubStore(seed, path, { createIfMissing: false });
    try {
      const task = verified.snapshot().workflowTasks.find((row) => row.id === outstanding!.task.id)!;
      expect(describeWorkflowTaskRecovery(verified.snapshot(), task, { now: "2026-10-09T12:01:10.000Z", capabilities: verified.capabilities })).toMatchObject({
        taskStatus: "cancelled", lease: { state: "terminal", owned: false }, run: { status: "succeeded" }, delegation: { status: "cancelled" }
      });
      expect(verified.snapshot().runs).toEqual(before.runs);
      expect(verified.snapshot().runEvents).toEqual(before.runEvents);
    } finally { verified.close(); }
  }, 30_000);
});
