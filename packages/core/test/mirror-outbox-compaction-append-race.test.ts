import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { createReceipt } from "../src/receipt.js";
import {
  appendOutboxRecord,
  compactOutboxThroughHighWater,
  drainOutbox,
  InMemoryHubStore,
  readOutboxRecords,
  readSyncState,
  writeSyncState
} from "../src/store.js";

const require = createRequire(import.meta.url);

// Compaction publishes a surviving outbox body by rename. An appender that resolved or opened the
// body before the rename and wrote after it would land its record in the unlinked inode, and the
// record would be gone. What rules that out is that the whole append (path resolution, descriptor
// revalidation, open and write) and the whole compaction (read, stage, rename) run under the one
// cross-process `outbox.jsonl.lock`, so the lock itself has to hold: the first suite proves two
// live processes are never inside it together, and the second races real appender processes, each
// holding a cached append descriptor across its run, against a compacting process and accounts
// for every sequence that was handed out.

const LOCK_CONTENDERS = 6;
const LOCK_CONTENTION_MS = 4_000;

// Holders killed while holding: every death leaves a lockfile that all the waiters judge stale.
const MORTAL_SURVIVORS = 6;
const MORTAL_VICTIMS = 16;
const MORTAL_STALE_MS = 60;
const MORTAL_LOCK_TIMEOUT_MS = 60_000;
const ACQUISITIONS_AFTER_LAST_DEATH = 25;

const APPENDERS = 4;
const APPENDS_PER_PROCESS = 150;
// About 1 KiB a record, so the run rotates through several 256 KiB segments while it is compacted.
const PAYLOAD = "x".repeat(900);

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-outbox-race-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface AppenderResult {
  seqs?: number[];
  error?: string;
}

function startAppender(index: number, scriptPath: string, releasePath: string): { child: ChildProcess; readyPath: string; resultPath: string; stderr: () => string } {
  const readyPath = join(dir, `appender-${index}.ready`);
  const resultPath = join(dir, `appender-${index}.result.json`);
  const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
  const child = spawn(
    process.execPath,
    [tsxCli, scriptPath, join(dir, "mirror"), String(index), String(APPENDS_PER_PROCESS), readyPath, releasePath, resultPath],
    { stdio: ["ignore", "ignore", "pipe"] }
  );
  let stderr = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => { stderr += chunk; });
  return { child, readyPath, resultPath, stderr: () => stderr };
}

describe("the path lock under contention from live processes", () => {
  it("never admits two holders: a waiter that saw the lockfile vanish must not remove the next holder's", async () => {
    // A waiter that loses the exclusive create and then finds the lockfile gone (the holder
    // released in between) has nothing to reclaim. Unlinking at that point removes whatever
    // lockfile the NEXT holder created in the meantime, and a third process walks in beside it.
    const lockModuleUrl = new URL("../src/store/file-lock.ts", import.meta.url).href;
    const scriptPath = join(dir, "lock-contender.ts");
    const target = join(dir, "contended");
    const releasePath = join(dir, "contenders.release");
    writeFileSync(scriptPath, `
      import { closeSync, existsSync, openSync, unlinkSync, writeFileSync } from "node:fs";
      import { withPathLock } from ${JSON.stringify(lockModuleUrl)};
      const [target, durationMs, readyPath, releasePath, resultPath] = process.argv.slice(2);
      const inside = target + ".inside";
      const sleeper = new Int32Array(new SharedArrayBuffer(4));
      writeFileSync(readyPath!, "ready");
      const barrierDeadline = Date.now() + 60_000;
      while (!existsSync(releasePath!)) {
        if (Date.now() >= barrierDeadline) throw new Error("contender barrier timed out");
        Atomics.wait(sleeper, 0, 0, 5);
      }
      let acquisitions = 0;
      let overlaps = 0;
      let error: string | undefined;
      const stopAt = Date.now() + Number(durationMs);
      try {
        while (Date.now() < stopAt) {
          withPathLock(target!, () => {
            acquisitions += 1;
            // An exclusive create inside the critical section: it can only collide when another
            // process is inside the same section at the same moment.
            let fd: number | undefined;
            try {
              fd = openSync(inside, "wx");
            } catch (cause) {
              if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
              overlaps += 1;
            }
            if (fd !== undefined) {
              closeSync(fd);
              try { unlinkSync(inside); } catch { overlaps += 1; }
            }
          }, { timeoutMs: 60_000 });
        }
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
      }
      writeFileSync(resultPath!, JSON.stringify({ acquisitions, overlaps, error }));
    `);

    const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
    const contenders = Array.from({ length: LOCK_CONTENDERS }, (_, index) => {
      const readyPath = join(dir, `contender-${index}.ready`);
      const resultPath = join(dir, `contender-${index}.result.json`);
      const child = spawn(process.execPath, [tsxCli, scriptPath, target, String(LOCK_CONTENTION_MS), readyPath, releasePath, resultPath], {
        stdio: ["ignore", "ignore", "pipe"]
      });
      let stderr = "";
      child.stderr!.setEncoding("utf8");
      child.stderr!.on("data", (chunk: string) => { stderr += chunk; });
      return { child, readyPath, resultPath, stderr: () => stderr, exit: once(child, "exit") };
    });
    try {
      const barrierDeadline = Date.now() + 60_000;
      while (!contenders.every(({ readyPath }) => existsSync(readyPath))) {
        if (contenders.some(({ child }) => child.exitCode !== null)) {
          throw new Error(`a contender exited before the barrier: ${contenders.map((c) => c.stderr()).join("\n")}`);
        }
        if (Date.now() >= barrierDeadline) throw new Error("contenders never became ready");
        await delay(10);
      }
      writeFileSync(releasePath, "release");
      await Promise.all(contenders.map(({ exit }) => exit));

      const results = contenders.map(({ resultPath, stderr }, index) => {
        if (!existsSync(resultPath)) throw new Error(`contender ${index} wrote no result: ${stderr()}`);
        return JSON.parse(readFileSync(resultPath, "utf8")) as { acquisitions: number; overlaps: number; error?: string };
      });
      expect(results.map((result) => result.error)).toEqual(results.map(() => undefined));
      // Fixture sanity: the lock really was contended, by more than one process.
      expect(results.filter((result) => result.acquisitions > 0).length).toBeGreaterThan(1);
      expect(results.reduce((sum, result) => sum + result.overlaps, 0), "two processes were inside the lock together").toBe(0);
    } finally {
      for (const { child } of contenders) if (child.exitCode === null) child.kill("SIGKILL");
    }
  }, 120_000);
});

describe("the path lock when holders are killed while holding it", () => {
  it("never admits two holders and never wedges: every death is reclaimed by exactly one waiter", async () => {
    // A holder killed inside the critical section leaves its lockfile behind, and every waiter
    // judges it stale at about the same moment. Each used to unlink the path: the first then
    // created its own lock and the second's unlink removed it, admitting a third process. Here
    // holders SIGKILL themselves while holding (a tombstone names the dead pid first, so the
    // leftover "inside" marker of a dead holder is not mistaken for a live one), and the survivors
    // must keep acquiring, alone, until they are told to stop.
    const lockModuleUrl = new URL("../src/store/file-lock.ts", import.meta.url).href;
    const scriptPath = join(dir, "mortal-contender.ts");
    const target = join(dir, "mortal");
    const releasePath = join(dir, "mortals.release");
    const finalPath = join(dir, "mortals.final");
    writeFileSync(scriptPath, `
      import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
      import { withPathLock } from ${JSON.stringify(lockModuleUrl)};
      const [target, dieAtArg, readyPath, releasePath, finalPath, resultPath] = process.argv.slice(2);
      const dieAt = Number(dieAtArg);
      const inside = target + ".inside";
      const sleeper = new Int32Array(new SharedArrayBuffer(4));
      writeFileSync(readyPath!, "ready");
      const barrierDeadline = Date.now() + 60_000;
      while (!existsSync(releasePath!)) {
        if (Date.now() >= barrierDeadline) throw new Error("contender barrier timed out");
        Atomics.wait(sleeper, 0, 0, 5);
      }
      let acquisitions = 0;
      let afterFinal = 0;
      let overlaps = 0;
      let inherited = 0;
      let error: string | undefined;
      // Evidence of two holders goes to disk at once: the process that sees it may be a victim,
      // which is killed before it could report anything.
      const overlap = (what: string): void => {
        overlaps += 1;
        writeFileSync(target + ".overlap-" + process.pid + "-" + overlaps, what);
      };
      const insideOwner = (): string | undefined => {
        try { return readFileSync(inside, "utf8"); } catch { return undefined; }
      };
      try {
        while (afterFinal < ${ACQUISITIONS_AFTER_LAST_DEATH}) {
          const final = existsSync(finalPath!);
          withPathLock(target!, () => {
            acquisitions += 1;
            if (final) afterFinal += 1;
            // An exclusive create inside the critical section. It can only collide with another
            // process that is inside at the same moment, or with a holder that died inside, and
            // a holder that died inside left a tombstone for its pid before it did.
            try {
              writeFileSync(inside, String(process.pid), { flag: "wx" });
            } catch (cause) {
              if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
              const previous = insideOwner();
              if (previous !== undefined && previous !== "" && existsSync(target + ".dead-" + previous)) {
                inherited += 1;
                writeFileSync(inside, String(process.pid));
              } else {
                overlap("entered beside " + String(previous));
                return;
              }
            }
            if (dieAt > 0 && acquisitions >= dieAt) {
              writeFileSync(target + ".dead-" + process.pid, "dead");
              process.kill(process.pid, "SIGKILL");
              Atomics.wait(sleeper, 0, 0, 60_000);
            }
            const owner = insideOwner();
            if (owner !== String(process.pid)) overlap("marker became " + String(owner));
            try { unlinkSync(inside); } catch { overlap("marker removed by another holder"); }
          }, { timeoutMs: ${MORTAL_LOCK_TIMEOUT_MS}, staleMs: ${MORTAL_STALE_MS} });
        }
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
      }
      writeFileSync(resultPath!, JSON.stringify({ acquisitions, afterFinal, overlaps, inherited, error }));
    `);

    const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
    let spawned = 0;
    const start = (dieAt: number) => {
      const index = spawned++;
      const readyPath = join(dir, `mortal-${index}.ready`);
      const resultPath = join(dir, `mortal-${index}.result.json`);
      const child = spawn(process.execPath, [tsxCli, scriptPath, target, String(dieAt), readyPath, releasePath, finalPath, resultPath], {
        stdio: ["ignore", "ignore", "pipe"]
      });
      let stderr = "";
      child.stderr!.setEncoding("utf8");
      child.stderr!.on("data", (chunk: string) => { stderr += chunk; });
      return { index, child, readyPath, resultPath, stderr: () => stderr, exit: once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]> };
    };
    const survivors = Array.from({ length: MORTAL_SURVIVORS }, () => start(0));
    // Each victim dies on a different acquisition, so deaths are spread over the run and every
    // one of them happens with all the survivors (and the remaining victims) waiting on the lock.
    const victims = Array.from({ length: MORTAL_VICTIMS }, (_, index) => start(2 + index * 2));
    const everyone = [...survivors, ...victims];
    try {
      const barrierDeadline = Date.now() + 60_000;
      while (!everyone.every(({ readyPath }) => existsSync(readyPath))) {
        if (everyone.some(({ child }) => child.exitCode !== null || child.signalCode !== null)) {
          throw new Error(`a contender exited before the barrier: ${everyone.map((c) => c.stderr()).join("\n")}`);
        }
        if (Date.now() >= barrierDeadline) throw new Error("contenders never became ready");
        await delay(10);
      }
      writeFileSync(releasePath, "release");

      const deaths = await Promise.all(victims.map(({ exit }) => exit));
      // No deadlock on a dead holder's lock: after the last death every survivor still acquires.
      writeFileSync(finalPath, "final");
      await Promise.all(survivors.map(({ exit }) => exit));

      // The invariant first, from the on-disk evidence of every process, dead or alive.
      const overlapEvidence = readdirSync(dir)
        .filter((name) => name.startsWith("mortal.overlap-"))
        .map((name) => `${name}: ${readFileSync(join(dir, name), "utf8")}`);
      expect(overlapEvidence, "two processes were inside the lock together").toEqual([]);

      // Every victim really was killed (the launcher in front of it relays the death as a failed
      // exit), wrote no result, and by construction died while it held the lock.
      expect(deaths.map(([code, signal]) => signal !== null || code !== 0)).toEqual(victims.map(() => true));
      expect(victims.filter(({ resultPath }) => existsSync(resultPath))).toEqual([]);
      const tombstones = readdirSync(dir).filter((name) => name.startsWith("mortal.dead-"));
      expect(tombstones).toHaveLength(MORTAL_VICTIMS);

      const results = survivors.map(({ resultPath, stderr, index }) => {
        if (!existsSync(resultPath)) throw new Error(`survivor ${index} wrote no result: ${stderr()}`);
        return JSON.parse(readFileSync(resultPath, "utf8")) as { acquisitions: number; afterFinal: number; overlaps: number; inherited: number; error?: string };
      });
      expect(results.map((result) => result.error)).toEqual(results.map(() => undefined));
      expect(results.map((result) => result.afterFinal)).toEqual(results.map(() => ACQUISITIONS_AFTER_LAST_DEATH));
      expect(results.reduce((sum, result) => sum + result.overlaps, 0), "two processes were inside the lock together").toBe(0);
      // Fixture sanity: the dead holders' sections really were taken over by the survivors, the
      // lock ends released, and no reclaim claim is left beside it.
      expect(results.reduce((sum, result) => sum + result.inherited, 0)).toBeGreaterThan(0);
      expect(existsSync(`${target}.lock`)).toBe(false);
      expect(readdirSync(dir).filter((name) => name.includes(".reclaim-"))).toEqual([]);
    } finally {
      for (const { child } of everyone) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }, 180_000);
});

describe("outbox compaction racing appends from other processes", () => {
  it("loses and duplicates no record: every appended sequence is drained exactly once or still pending", async () => {
    const mirrorDir = join(dir, "mirror");
    const mirrorModuleUrl = new URL("../src/store/mirror.ts", import.meta.url).href;
    const scriptPath = join(dir, "outbox-appender.ts");
    const releasePath = join(dir, "appenders.release");
    writeFileSync(scriptPath, `
      import { existsSync, writeFileSync } from "node:fs";
      import { appendOutboxRecord } from ${JSON.stringify(mirrorModuleUrl)};
      const [mirrorDir, index, count, readyPath, releasePath, resultPath] = process.argv.slice(2);
      const sleeper = new Int32Array(new SharedArrayBuffer(4));
      writeFileSync(readyPath!, "ready");
      const deadline = Date.now() + 60_000;
      while (!existsSync(releasePath!)) {
        if (Date.now() >= deadline) throw new Error("appender barrier timed out");
        Atomics.wait(sleeper, 0, 0, 5);
      }
      const seqs: number[] = [];
      try {
        for (let i = 0; i < Number(count); i += 1) {
          const record = appendOutboxRecord(mirrorDir!, "appendReceipt", [{ appender: Number(index), i, pad: ${JSON.stringify(PAYLOAD)} }]);
          seqs.push(record.seq);
          // The lock is not fair: without a pause one process runs its whole batch in a burst
          // while the others sleep on the lockfile, and no descriptor is ever cached across a
          // compaction. A short pause interleaves the appenders with each other and the drain.
          Atomics.wait(sleeper, 0, 0, 1 + (i % 3));
        }
        writeFileSync(resultPath!, JSON.stringify({ seqs }));
      } catch (error) {
        writeFileSync(resultPath!, JSON.stringify({ seqs, error: error instanceof Error ? error.message : String(error) }));
        process.exitCode = 1;
      }
    `);

    const appenders = Array.from({ length: APPENDERS }, (_, index) => startAppender(index, scriptPath, releasePath));
    const exits = appenders.map(({ child }) => once(child, "exit"));
    let running = APPENDERS;
    for (const exit of exits) void exit.then(() => { running -= 1; });

    try {
      const barrierDeadline = Date.now() + 60_000;
      while (!appenders.every(({ readyPath }) => existsSync(readyPath))) {
        if (running < APPENDERS) throw new Error(`an appender exited before the barrier: ${appenders.map((a) => a.stderr()).join("\n")}`);
        if (Date.now() >= barrierDeadline) throw new Error("appenders never became ready");
        await delay(10);
      }
      writeFileSync(releasePath, "release");

      // The drain's order: read what is pending after the high-water mark, acknowledge a prefix of
      // it by advancing the mark, then compact through the mark. A prefix that stops short of the
      // newest record leaves the active segment partly drained, which is the body a rename replaces.
      const drained: number[] = [];
      let compactions = 0;
      let replacedWhileAppending = 0;
      const segmentInodes = (): Map<string, bigint> => {
        const segmentsDir = join(mirrorDir, "outbox.segments");
        const inodes = new Map<string, bigint>();
        if (!existsSync(segmentsDir)) return inodes;
        for (const name of readdirSync(segmentsDir)) {
          if (!name.endsWith(".jsonl")) continue;
          try {
            inodes.set(name, statSync(join(segmentsDir, name), { bigint: true }).ino);
          } catch {
            // Compacted away between the listing and the stat.
          }
        }
        return inodes;
      };
      const drainPrefix = (keepNewest: number): void => {
        const hwm = readSyncState(mirrorDir).lastPushedSeq;
        const pending = readOutboxRecords(mirrorDir, hwm);
        const prefix = pending.slice(0, Math.max(0, pending.length - keepNewest));
        if (prefix.length === 0) return;
        for (const record of prefix) drained.push(record.seq);
        writeSyncState(mirrorDir, { ...readSyncState(mirrorDir), lastPushedSeq: prefix.at(-1)!.seq });
        const before = segmentInodes();
        compactOutboxThroughHighWater(mirrorDir);
        compactions += 1;
        if (running === 0) return;
        const after = segmentInodes();
        for (const [name, ino] of before) {
          if (after.has(name) && after.get(name) !== ino) replacedWhileAppending += 1;
        }
      };
      const raceDeadline = Date.now() + 120_000;
      while (running > 0) {
        if (Date.now() >= raceDeadline) throw new Error("appenders did not finish");
        drainPrefix(3);
        await delay(1);
      }
      await Promise.all(exits);
      drainPrefix(3);

      const results = appenders.map(({ resultPath, stderr }, index): AppenderResult => {
        if (!existsSync(resultPath)) throw new Error(`appender ${index} wrote no result: ${stderr()}`);
        return JSON.parse(readFileSync(resultPath, "utf8")) as AppenderResult;
      });
      expect(results.map((result) => result.error)).toEqual(results.map(() => undefined));
      const appended = results.flatMap((result) => result.seqs ?? []);
      expect(appended).toHaveLength(APPENDERS * APPENDS_PER_PROCESS);
      expect(new Set(appended).size, "no sequence was handed out twice").toBe(appended.length);
      expect(compactions).toBeGreaterThanOrEqual(2);
      expect(replacedWhileAppending, "fixture sanity: a segment was replaced by rename while appenders were still writing").toBeGreaterThan(0);

      const pending = readOutboxRecords(mirrorDir, readSyncState(mirrorDir).lastPushedSeq).map((record) => record.seq);
      expect(pending.length, "fixture sanity: a partly drained body survives").toBeGreaterThan(0);
      const accounted = [...drained, ...pending];
      expect(new Set(accounted).size, "no record is both drained and pending, or present twice").toBe(accounted.length);
      const sortNumeric = (values: number[]): number[] => [...values].sort((a, b) => a - b);
      expect(sortNumeric(accounted), "every appended record is drained or still pending").toEqual(sortNumeric(appended));

      // The body on disk holds exactly the survivors, and no staging file outlives a compaction.
      expect(readOutboxRecords(mirrorDir).map((record) => record.seq)).toEqual(sortNumeric(pending));
      const leftovers = [...readdirSync(mirrorDir), ...readdirSync(join(mirrorDir, "outbox.segments"))].filter((name) => name.endsWith(".tmp"));
      expect(leftovers).toEqual([]);
    } finally {
      for (const { child } of appenders) if (child.exitCode === null) child.kill("SIGKILL");
    }
  }, 180_000);
});

function demoReceipt(toolName: string) {
  return createReceipt({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    sessionId: "session_skeleton",
    toolName,
    riskLevel: "write",
    status: "executed",
    input: { toolName }
  });
}

/** Every outbox body on disk (the legacy file and each segment), by name, as raw bytes. */
function outboxBodies(mirrorDir: string): Record<string, string> {
  const bodies: Record<string, string> = {};
  const legacy = join(mirrorDir, "outbox.jsonl");
  if (existsSync(legacy)) bodies["outbox.jsonl"] = readFileSync(legacy, "latin1");
  const segmentsDir = join(mirrorDir, "outbox.segments");
  if (existsSync(segmentsDir)) {
    for (const name of readdirSync(segmentsDir).sort()) {
      if (name.endsWith(".jsonl")) bodies[name] = readFileSync(join(segmentsDir, name), "latin1");
    }
  }
  return bodies;
}

function stagingLeftovers(mirrorDir: string): string[] {
  const segmentsDir = join(mirrorDir, "outbox.segments");
  return [...readdirSync(mirrorDir), ...(existsSync(segmentsDir) ? readdirSync(segmentsDir) : [])].filter((name) => name.endsWith(".tmp"));
}

describe("a compaction that cannot replace an outbox body", () => {
  let restoreRename: (() => void) | undefined;

  afterEach(() => {
    restoreRename?.();
    restoreRename = undefined;
  });

  /** Refuse every rename onto an outbox body, as Windows does while a peer holds the file open. */
  function refuseBodyReplacement(code: string): { refused: () => number } {
    const fs = require("node:fs") as { renameSync: (...args: unknown[]) => unknown };
    const original = fs.renameSync;
    let refused = 0;
    fs.renameSync = function patched(this: unknown, ...args: unknown[]) {
      if (/^(outbox\.jsonl|\d{20}\.jsonl)$/.test(basename(String(args[1])))) {
        refused += 1;
        throw Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
      }
      return original.apply(this, args);
    };
    syncBuiltinESMExports();
    restoreRename = () => {
      fs.renameSync = original;
      syncBuiltinESMExports();
    };
    return { refused: () => refused };
  }

  it.each([
    { layout: "segment", code: "EPERM" },
    { layout: "segment", code: "EBUSY" },
    { layout: "legacy", code: "EACCES" }
  ])("lets the drain finish and leaves the $layout body untouched when the rename fails with $code", async ({ layout, code }) => {
    const mirrorDir = join(dir, "mirror");
    const receipts = Array.from({ length: 5 }, (_, index) => demoReceipt(`tool.compaction-skip-${index}`));
    for (const receipt of receipts.slice(0, 3)) appendOutboxRecord(mirrorDir, "appendReceipt", [receipt]);
    if (layout === "legacy") {
      // The pre-segment layout: the same journaled lines in the single legacy file.
      const segmentsDir = join(mirrorDir, "outbox.segments");
      const [segment] = readdirSync(segmentsDir);
      renameSync(join(segmentsDir, segment!), join(mirrorDir, "outbox.jsonl"));
    }
    const target = new InMemoryHubStore(createDemoDataset());
    const delivered = () => {
      const wanted = new Set(receipts.map((receipt) => receipt.id));
      return target.snapshot().receipts.filter((receipt) => wanted.has(receipt.id)).map((receipt) => receipt.id);
    };

    const injected = refuseBodyReplacement(code);
    const before = outboxBodies(mirrorDir);

    // Two of three records are pushed, so the body is partly drained and compaction must replace it.
    const first = await drainOutbox(mirrorDir, target, undefined, { maxRecordsPerDrain: 2 });
    expect(first).toMatchObject({ pushed: 2, lastSeq: 2, errors: [] });
    expect(injected.refused(), "fixture sanity: the publish was attempted and refused").toBeGreaterThan(0);
    expect(outboxBodies(mirrorDir), "an unreplaced body is byte-identical").toEqual(before);
    expect(stagingLeftovers(mirrorDir)).toEqual([]);
    expect(readSyncState(mirrorDir).lastPushedSeq).toBe(2);
    expect(readSyncState(mirrorDir).outboxDrain?.uncompactedBodies).toBe(1);
    // Readers skip what was pushed even though it is still on disk.
    expect(readOutboxRecords(mirrorDir, readSyncState(mirrorDir).lastPushedSeq).map((record) => record.seq)).toEqual([3]);
    expect(delivered()).toEqual(receipts.slice(0, 2).map((receipt) => receipt.id));

    // The next drain pushes only what is pending, and tries the compaction again.
    for (const receipt of receipts.slice(3)) appendOutboxRecord(mirrorDir, "appendReceipt", [receipt]);
    const refusedBefore = injected.refused();
    const beforeSecond = outboxBodies(mirrorDir);
    const second = await drainOutbox(mirrorDir, target, undefined, { maxRecordsPerDrain: 2 });
    expect(second).toMatchObject({ pushed: 2, lastSeq: 4, errors: [] });
    expect(injected.refused()).toBeGreaterThan(refusedBefore);
    expect(outboxBodies(mirrorDir)).toEqual(beforeSecond);
    expect(stagingLeftovers(mirrorDir)).toEqual([]);
    expect(readSyncState(mirrorDir).outboxDrain?.uncompactedBodies).toBeGreaterThan(0);
    expect(compactOutboxThroughHighWater(mirrorDir)).toEqual({
      compactedThroughSeq: 4,
      uncompactedBodies: readSyncState(mirrorDir).outboxDrain?.uncompactedBodies
    });
    expect(delivered()).toEqual(receipts.slice(0, 4).map((receipt) => receipt.id));

    // Once the rename works the same pass compacts everything that was left behind.
    restoreRename!();
    restoreRename = undefined;
    expect(compactOutboxThroughHighWater(mirrorDir)).toEqual({ compactedThroughSeq: 4 });
    expect(readOutboxRecords(mirrorDir).map((record) => record.seq)).toEqual([5]);
    expect(stagingLeftovers(mirrorDir)).toEqual([]);

    const last = await drainOutbox(mirrorDir, target);
    expect(last).toMatchObject({ pushed: 1, lastSeq: 5, errors: [] });
    expect(readSyncState(mirrorDir).outboxDrain?.uncompactedBodies).toBeUndefined();
    expect(readOutboxRecords(mirrorDir)).toEqual([]);
    expect(delivered(), "every record delivered exactly once, in order").toEqual(receipts.map((receipt) => receipt.id));
  });

  it("sweeps a crashed pass's staging files and nothing that merely resembles one", () => {
    const mirrorDir = join(dir, "mirror");
    for (let index = 0; index < 3; index += 1) appendOutboxRecord(mirrorDir, "appendReceipt", [demoReceipt(`tool.sweep-${index}`)]);
    const segmentsDir = join(mirrorDir, "outbox.segments");
    const [segment] = readdirSync(segmentsDir);
    writeFileSync(join(mirrorDir, "outbox.jsonl"), "");
    const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "must survive");

    const stale = [
      join(mirrorDir, `outbox.jsonl.4242.${uuid}.tmp`),
      join(segmentsDir, `${segment}.4242.${uuid}.tmp`)
    ];
    const kept = [
      // Another sidecar's staging file: it is not written under the outbox lock.
      join(mirrorDir, `outbox.seq.json.4242.${uuid}.tmp`),
      join(mirrorDir, `sync.state.json.4242.${uuid}.tmp`),
      join(mirrorDir, `outbox.jsonl.4242.${uuid}.tmp.bak`),
      join(mirrorDir, `outbox.jsonl.${uuid}.tmp`),
      join(mirrorDir, `xoutbox.jsonl.4242.${uuid}.tmp`),
      join(segmentsDir, `${segment}.4242.not-a-uuid.tmp`),
      join(segmentsDir, `${segment}.pid.${uuid}.tmp`),
      join(segmentsDir, `notes.jsonl.4242.${uuid}.tmp`),
      // A segment staging name in the outbox directory, and a body staging name among the segments.
      join(mirrorDir, `${segment}.4242.${uuid}.tmp`),
      join(segmentsDir, `outbox.jsonl.4242.${uuid}.tmp`)
    ];
    for (const path of [...stale, ...kept]) writeFileSync(path, "leftover");
    const matchingDirectory = join(segmentsDir, `${segment}.4243.${uuid}.tmp`);
    mkdirSync(matchingDirectory);
    const matchingSymlinks = [
      join(segmentsDir, `${segment}.4244.${uuid}.tmp`),
      join(mirrorDir, `outbox.jsonl.4244.${uuid}.tmp`)
    ];
    for (const link of matchingSymlinks) symlinkSync(victim, link);
    const bodies = outboxBodies(mirrorDir);

    // Nothing is acknowledged, so this pass has nothing to drop: only the sweep acts.
    expect(compactOutboxThroughHighWater(mirrorDir)).toEqual({ compactedThroughSeq: 0 });

    expect(stale.filter((path) => existsSync(path))).toEqual([]);
    expect(kept.filter((path) => !existsSync(path))).toEqual([]);
    expect(lstatSync(matchingDirectory).isDirectory()).toBe(true);
    for (const link of matchingSymlinks) expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(victim, "utf8")).toBe("must survive");
    expect(outboxBodies(mirrorDir)).toEqual(bodies);
    expect(readOutboxRecords(mirrorDir).map((record) => record.seq)).toEqual([1, 2, 3]);
  });
});
