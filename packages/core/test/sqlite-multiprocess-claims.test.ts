import "../src/scheduler.js";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { hashReceipt } from "../src/receipt.js";
import { createEmptyDataset } from "../src/store/empty-dataset.js";
import { SqliteHubStore } from "../src/store/sqlite.js";

const WORKERS = 20;
const ROUNDS = 50;
const WAIT_MS = 600_000;
const STOP_MS = 5_000;
const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_hermes", surface: "hermes" as const };
type Reply = { type: string; round?: number; result?: { winner: boolean; id?: string }; error?: string };
type ManagedChild = { process: ChildProcess; stderr: string };

function spawnWorker(workerEntry: string, path: string, root: string, seed: "demo" | "empty"): ManagedChild {
  const child = spawn(process.execPath, ["--enable-source-maps", workerEntry], {
    env: { PATH: process.env.PATH ?? "", HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "xdg"), TMPDIR: join(root, "tmp"), SERAI_TEST_SQLITE_PATH: path, SERAI_TEST_SEED: seed },
    stdio: ["ignore", "ignore", "pipe", "ipc"]
  });
  const managed = { process: child, stderr: "" };
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => { managed.stderr = (managed.stderr + chunk).slice(-4_096); });
  return managed;
}

function status(child: ManagedChild): string {
  const { process } = child;
  return `pid=${process.pid ?? "none"} exit=${process.exitCode ?? "none"} signal=${process.signalCode ?? "none"} stderr=${JSON.stringify(child.stderr)}`;
}

function waitFor(child: ManagedChild, type: string, round?: number, timeoutMs = WAIT_MS): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const process = child.process;
    let timer: NodeJS.Timeout;
    const cleanup = () => { clearTimeout(timer); process.off("message", onMessage); process.off("error", onError); process.off("exit", onExit); };
    const settle = (error?: Error, reply?: Reply) => { cleanup(); error ? reject(error) : resolve(reply!); };
    const onMessage = (reply: Reply) => {
      if ((reply.type !== type && reply.type !== "error") || reply.round !== round) return;
      settle(reply.error ? new Error(`${reply.error}; ${status(child)}`) : undefined, reply);
    };
    const onError = (error: Error) => settle(new Error(`worker error: ${error.message}; ${status(child)}`));
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => settle(new Error(`worker exited code=${code} signal=${signal}; ${status(child)}`));
    if (process.exitCode !== null || process.signalCode !== null) return onExit(process.exitCode, process.signalCode);
    process.on("message", onMessage); process.once("error", onError); process.once("exit", onExit);
    timer = setTimeout(() => settle(new Error(`worker timed out at ${type}:${round}; ${status(child)}`)), timeoutMs);
  });
}

async function stopChild(child: ManagedChild): Promise<void> {
  const process = child.process;
  if (process.exitCode !== null || process.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    let killTimer: NodeJS.Timeout;
    let deadline: NodeJS.Timeout;
    const cleanup = () => { clearTimeout(killTimer); clearTimeout(deadline); process.off("exit", onExit); process.off("error", onError); };
    const finish = (error?: Error) => { cleanup(); error ? reject(error) : resolve(); };
    const onExit = () => finish();
    const onError = (error: Error) => finish(new Error(`worker shutdown error: ${error.message}; ${status(child)}`));
    process.once("exit", onExit); process.once("error", onError);
    killTimer = setTimeout(() => { if (process.exitCode === null && process.signalCode === null) process.kill("SIGKILL"); }, STOP_MS);
    deadline = setTimeout(() => finish(new Error(`worker death unconfirmed; ${status(child)}`)), STOP_MS * 2);
    if (process.connected) process.send({ type: "close" }, (error) => { if (error && process.exitCode === null && process.signalCode === null) process.kill("SIGKILL"); });
    else process.kill("SIGKILL");
  });
}

describe.sequential("SQLite multiprocess workflow and trigger claims", () => {
  const directories: string[] = [];
  const children: ManagedChild[] = [];
  let workerRoot: string | undefined;
  let workerEntry: string;
  beforeAll(async () => {
    workerRoot = realpathSync(mkdtempSync(join(tmpdir(), "serai-sqlite-claim-code-")));
    // Compile the current source once, rather than resolve/transpile its graph in each
    // of 101 fresh children. Native SQLite and every package dependency stay external;
    // createRequire(import.meta.url) resolves them through the real package dependency tree.
    // This is disposable test code, never a cached or pre-existing production dist.
    symlinkSync(join(import.meta.dirname, "..", "node_modules"), join(workerRoot, "node_modules"),
      process.platform === "win32" ? "junction" : "dir");
    workerEntry = join(workerRoot, "sqlite-claim-worker.mjs");
    await build({
      entryPoints: [join(import.meta.dirname, "fixtures/sqlite-claim-worker.ts")],
      outfile: workerEntry,
      bundle: true,
      packages: "external",
      platform: "node",
      format: "esm",
      target: "node22",
      treeShaking: false,
      keepNames: true,
      sourcemap: "linked",
      sourcesContent: false,
      logLevel: "silent"
    });
  });
  afterAll(() => {
    // Match the existing fixture-retention rule if an owned worker's death is unknown.
    if (workerRoot && children.length === 0) rmSync(workerRoot, { recursive: true, force: true });
  });
  beforeEach(() => {
    if (children.length) throw new Error("Previous worker death remains unconfirmed; fixtures retained");
  });
  afterEach(async () => {
    const stopped = await Promise.allSettled(children.map(stopChild));
    const failures = stopped.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failures.length) throw new AggregateError(failures.map(({ reason }) => reason), "worker death unconfirmed; fixtures retained");
    children.splice(0);
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  function fixture(scenario: string): { root: string; path: string } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), `serai-sqlite-${scenario}-`)));
    for (const name of ["home", "xdg", "tmp"]) mkdirSync(join(root, name));
    directories.push(root);
    return { root, path: join(root, "store.sqlite") };
  }

  async function run(scenario: "claim" | "claim-point" | "schedule" | "due-schedule" | "trigger") {
    const { root, path } = fixture(scenario);
    const seed = scenario === "trigger" ? createDemoDataset() : createEmptyDataset();
    const setup = new SqliteHubStore(seed, path);
    let setupOpen = true;
    try {
      const baseline = setup.snapshot();
      const counts = { tasks: baseline.workflowTasks.length, schedules: baseline.workflowSchedules.length, triggers: baseline.triggerRegistrations.length, events: baseline.inboundEvents.length, runs: baseline.runs.length };
      const baselineIds = new Set(baseline.receipts.map(({ id }) => id));
      for (let index = 0; index < WORKERS; index++) {
        const child = spawnWorker(workerEntry, path, root, scenario === "trigger" ? "demo" : "empty"); children.push(child);
        await waitFor(child, "online");
      }
      const winningIds: string[] = [];
      for (let round = 0; round < ROUNDS; round++) {
        const ready = children.map((child) => waitFor(child, "ready", round));
        for (const { process } of children) process.send({ type: "prepare", round });
        await Promise.all(ready);
        const now = `2026-10-04T12:${String(round).padStart(2, "0")}:00.000Z`;
        let input: Record<string, unknown>;
        if (scenario === "claim" || scenario === "claim-point") {
          const task = setup.createWorkflowTask({ ...scope, kind: "manual", title: `claim-${round}`, assignedActorId: scope.actorId, now }).task;
          input = { ...scope, taskId: task.id, now, leaseSeconds: 60 };
        } else if (scenario === "schedule" || scenario === "due-schedule") {
          const schedule = setup.createWorkflowSchedule({ ...scope, name: `schedule-${round}`, targetKind: "tool", targetToolName: "hub.get_context", nextRunAt: now }).schedule;
          input = scenario === "schedule"
            ? { ...scope, scheduleId: schedule.id, dueAt: now, now }
            : { ...scope, now };
        } else {
          const trigger = setup.registerTrigger({ ...scope, ownerId: "user_avenox", kind: "webhook", managedBy: "code", name: `trigger-${round}`, sourceProvider: "github", sourceEvent: "pull_request.opened", codePath: `workflows/${round}.ts`, codeSymbol: "onPullRequestOpened", targetToolName: "my_governed_tool" }).registration;
          input = { ...scope, triggerId: trigger.id, sourceProvider: "github", sourceEvent: "pull_request.opened", externalEventId: `event-${round}`, safePayload: { round }, now };
        }
        const replies = children.map((child) => waitFor(child, "result", round));
        for (const { process } of children) process.send({ type: "go", round, scenario, input });
        const results = (await Promise.all(replies)).map((reply) => reply.result!);
        expect(results.filter(({ winner }) => winner), `${scenario} round ${round}`).toHaveLength(1);
        winningIds.push(results.find(({ winner }) => winner)!.id!);
      }
      setup.close(); setupOpen = false;
      const reopened = new SqliteHubStore(seed, path, { createIfMissing: false });
      try {
        const snapshot = reopened.snapshot();
        expect(new Set(winningIds).size).toBe(ROUNDS); expect(snapshot.runs).toHaveLength(counts.runs);
        if (scenario === "claim" || scenario === "claim-point") { expect(snapshot.workflowTasks).toHaveLength(counts.tasks + ROUNDS); expect(snapshot.workflowTasks.filter((task) => winningIds.includes(task.id) && task.status === "running")).toHaveLength(ROUNDS); }
        if (scenario === "schedule" || scenario === "due-schedule") { expect(snapshot.workflowSchedules).toHaveLength(counts.schedules + ROUNDS); expect(snapshot.workflowTasks).toHaveLength(counts.tasks + ROUNDS); expect(snapshot.workflowTasks.filter((task) => winningIds.includes(task.id) && task.scheduleId)).toHaveLength(ROUNDS); }
        if (scenario === "trigger") { expect(snapshot.triggerRegistrations).toHaveLength(counts.triggers + ROUNDS); expect(snapshot.inboundEvents).toHaveLength(counts.events + ROUNDS); expect(snapshot.workflowTasks).toHaveLength(counts.tasks + ROUNDS); expect(snapshot.inboundEvents.filter((event) => event.externalEventId?.startsWith("event-") && event.status === "dispatched")).toHaveLength(ROUNDS); expect(snapshot.workflowTasks.filter((task) => winningIds.includes(task.id) && task.kind === "triggered-run")).toHaveLength(ROUNDS); }
        const receipts = snapshot.receipts.filter(({ id }) => !baselineIds.has(id));
        // Trigger acceptance and task materialization each carry their own receipt.
        // Count both, then pin one of each to every event so duplicate dispatch cannot
        // hide behind the intentionally expanded evidence trail.
        expect(receipts).toHaveLength(ROUNDS * 2);
        if (scenario === "trigger") {
          for (const event of snapshot.inboundEvents.filter((row) => row.externalEventId?.startsWith("event-"))) {
            const ingressId = event.metadata?.triggerIngressReceiptId;
            const dispatchId = event.metadata?.triggerDispatchReceiptId;
            expect(snapshot.workflowTasks.filter((task) => task.inboundEventId === event.id)
              .map(({ id, receiptId }) => ({ id, receiptId }))).toEqual([
              { id: event.workflowTaskId, receiptId: dispatchId }
            ]);
            expect(receipts.filter((receipt) => receipt.id === ingressId || receipt.id === dispatchId)
              .map(({ id, toolName }) => ({ id, toolName }))).toEqual([
              { id: ingressId, toolName: "hub_trigger_ingress" },
              { id: dispatchId, toolName: "hub_create_workflow_task" }
            ]);
          }
        }
        for (const receipt of receipts) { const { receiptHash, ...unsigned } = receipt; expect(receiptHash).toBe(hashReceipt(unsigned)); }
      } finally { reopened.close(); }
    } finally { if (setupOpen) setup.close(); }
  }

  it("reaps a failed child and cleans every wait listener", async () => {
    const { root, path } = fixture("lifecycle");
    const setup = new SqliteHubStore(createEmptyDataset(), path); setup.close();
    const child = spawnWorker(workerEntry, path, root, "empty"); children.push(child); await waitFor(child, "online");
    const waiting = waitFor(child, "never", undefined, STOP_MS); child.process.send({ type: "fail" });
    await expect(waiting).rejects.toThrow(/code=23.*intentional lifecycle failure/);
    expect(child.process.exitCode).toBe(23);
    expect(child.process.listenerCount("message")).toBe(0); expect(child.process.listenerCount("error")).toBe(0); expect(child.process.listenerCount("exit")).toBe(0);
    expect(() => { const reopened = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false }); reopened.close(); }).not.toThrow();
  });
  it("serializes claims from stale process snapshots", () => run("claim"), WAIT_MS);
  it("serializes task-point claims from stale process snapshots", () => run("claim-point"), WAIT_MS);
  it("serializes due schedules from stale process snapshots", () => run("schedule"), WAIT_MS);
  it("serializes due-schedule entry-point claims from stale process snapshots", () => run("due-schedule"), WAIT_MS);
  it("deduplicates external event dispatch from stale process snapshots", () => run("trigger"), WAIT_MS);
});
