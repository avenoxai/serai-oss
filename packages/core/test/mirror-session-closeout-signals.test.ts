import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import {
  CLOSEOUT_ENFORCEMENT_METADATA_KEY,
  CLOSEOUT_ENFORCEMENT_SATISFIED,
  readSessionCloseoutSignalsOnStore,
  resolveCloseoutBlockDecision,
  SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY,
  SKILL_REPAIR_CONFIRMATION_LINE_PREFIX
} from "../src/skill-closeout-enforcement.js";
import {
  compactOutboxThroughHighWater,
  createEmptyDataset,
  drainOutbox,
  InMemoryHubStore,
  invalidateMirrorSnapshotForTuningChange,
  MirrorSnapshotStore,
  persistMirrorSnapshot,
  readOutboxRecords,
  readSyncState,
  writeSyncState
} from "../src/store.js";

/**
 * Live re-fire, 2026-08-14 (session 5eaf4b96): the Stop ratings reminder kept nagging a session
 * that had already rated both its skills and recorded a Skill Forge closeout.
 *
 * Every `hook-*` command runs on the local-first mirror store, which boots from `snapshot.json`
 * alone and journals its writes to the outbox. So the closeout paid by one hook process was
 * invisible to the next hook process until the sync daemon happened to drain AND re-persist — and
 * the generic snapshot fallback called that stale, empty read `authoritative`. These tests pin the
 * cross-process contract: evidence journaled in the outbox counts, and a lagging cache claims
 * authority only for evidence it actually found.
 *
 * Real wall-clock time is deliberate (same reasoning as mirror.test.ts): nothing here asserts a
 * timestamp, the closeout-eligibility ordering comes from write order rather than arithmetic, and
 * the outbox path takes real file locks whose staleness check compares Date.now() against real
 * lockfile mtimes — fake timers would desynchronize the two and make the locking meaningless.
 */

// claude-code throughout: it is the only surface with a blocking Stop channel, so the block
// assertion below exercises the real branch instead of the surface early-return.
const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "claude-code" as const
};
const MIRROR_SCOPE = { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId };
const SESSION_ID = "sess_mirror_closeout";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-mirror-closeout-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Wait for a barrier file a child process creates.
 *
 * The directory watcher is only the fast path. On macOS it is an FSEvents stream, and while other
 * suites create and remove files under the same temp root its event for a barrier that is already
 * on disk can arrive minutes late or not at all; the reader child then sits at its barrier holding
 * the lock while this wait runs out. So the path is also polled: the file on disk is the fact being
 * waited for, and a missed event costs one poll interval instead of the whole timeout.
 */
const BARRIER_POLL_MS = 25;

async function waitForFileSignal(
  path: string,
  child: ChildProcess,
  childStderr: () => string,
  timeoutMs = 60_000,
  watchDirectory: (directory: string) => Pick<FSWatcher, "on" | "close"> = (directory) => watch(directory)
): Promise<void> {
  if (existsSync(path)) return;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let poll: NodeJS.Timeout | undefined;
    const watcher = watchDirectory(dirname(path));
    // A spawn failure (e.g. ENOENT) emits "error", not "exit": fail at once, not after the timeout.
    const onError = (error: Error) => finish(error);
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (poll) clearInterval(poll);
      watcher.close();
      child.off("exit", onExit);
      child.off("error", onError);
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      // On a loaded host the exit can be delivered before the watcher's change event for a barrier
      // the child did create; the barrier on disk is the fact being waited for.
      if (existsSync(path)) finish();
      else finish(new Error(`reader child exited ${code ?? signal}: ${childStderr()}`));
    };
    watcher.on("change", (_eventType, fileName) => {
      if ((fileName === null || fileName.toString() === basename(path)) && existsSync(path)) finish();
    });
    watcher.on("error", (error) => finish(error));
    child.once("exit", onExit);
    child.once("error", onError);
    timer = setTimeout(
      () => finish(new Error(`Timed out waiting for test barrier: ${path}`)),
      timeoutMs
    );
    poll = setInterval(() => { if (existsSync(path)) finish(); }, BARRIER_POLL_MS);
    // Close the create-between-check-and-watch-registration race at once, not a poll later.
    if (existsSync(path)) finish();
  });
}

describe("waitForFileSignal", () => {
  /** A child that creates `barrierPath` once `goPath` exists, then stays alive until killed. */
  function spawnBarrierChild(goPath: string, barrierPath: string): ChildProcess {
    return spawn(process.execPath, ["-e", `
      const fs = require("node:fs");
      const sleeper = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(process.argv[1])) Atomics.wait(sleeper, 0, 0, 5);
      fs.writeFileSync(process.argv[2], "ready");
      setInterval(() => {}, 1_000);
    `, goPath, barrierPath], { stdio: "ignore" });
  }

  /** A watcher that never reports anything: the event for the barrier was dropped. */
  const deafWatcher = () => {
    const closed = { count: 0 };
    const watcher: Pick<FSWatcher, "on" | "close"> = {
      on() { return this as FSWatcher; },
      close() { closed.count += 1; }
    };
    return { watcher, closed };
  };

  it("sees a barrier the child created when the directory watcher never reports it", async () => {
    const goPath = join(dir, "barrier.go");
    const barrierPath = join(dir, "barrier.ready");
    const child = spawnBarrierChild(goPath, barrierPath);
    const { watcher, closed } = deafWatcher();
    try {
      // The barrier appears only after the wait has registered its watcher and done its last
      // synchronous existence check, so nothing but the dropped event or a poll can report it.
      const waiting = waitForFileSignal(barrierPath, child, () => "", 5_000, () => watcher);
      expect(existsSync(barrierPath)).toBe(false);
      writeFileSync(goPath, "go");
      await expect(waiting).resolves.toBeUndefined();
      expect(existsSync(barrierPath)).toBe(true);
      expect(child.exitCode).toBeNull();
      expect(closed.count).toBe(1);
    } finally {
      child.kill("SIGKILL");
    }
  }, 30_000);

  it("still times out, naming the barrier, when the child never creates it", async () => {
    const barrierPath = join(dir, "barrier.never");
    const child = spawnBarrierChild(join(dir, "barrier.never-go"), barrierPath);
    try {
      await expect(waitForFileSignal(barrierPath, child, () => "", 200, () => deafWatcher().watcher))
        .rejects.toThrow(/^Timed out waiting for test barrier: .*barrier\.never$/);
    } finally {
      child.kill("SIGKILL");
    }
  }, 30_000);

  it("still fails at once when the child exits without creating the barrier", async () => {
    const child = spawn(process.execPath, ["-e", "process.exit(3)"], { stdio: "ignore" });
    await expect(waitForFileSignal(join(dir, "barrier.absent"), child, () => "boom", 20_000, () => deafWatcher().watcher))
      .rejects.toThrow(/^reader child exited 3: boom$/);
  }, 30_000);
});

/** Persist a load event, publish it to `snapshot.json`, and return a store booted from that file. */
function seedSessionWithLoads(loadedSkillNames: readonly string[]): MirrorSnapshotStore {
  const seeding = new MirrorSnapshotStore(createDemoDataset(), dir);
  const load = evaluateHookEvent(seeding.snapshot(), {
    ...SCOPE,
    sessionId: SESSION_ID,
    eventName: "PostToolUse",
    toolName: "Bash",
    toolInput: { command: "pnpm test" },
    loadedSkillNames: [...loadedSkillNames]
  });
  persistHookEvaluationOnHostStore({
    store: seeding,
    evaluation: load,
    ...SCOPE,
    sessionId: SESSION_ID,
    loadedSkillNames: [...loadedSkillNames]
  });
  persistMirrorSnapshot(dir, seeding.snapshot(), MIRROR_SCOPE);
  return seeding;
}

/** Rate the session on `store`; the write lands in the outbox, never in the already-written snapshot. */
function rateSession(store: MirrorSnapshotStore, slug: string): void {
  const outcomes = [{ slug, outcome: "helped" as const }];
  const ratedStop = evaluateHookEvent(store.snapshot(), {
    ...SCOPE,
    sessionId: SESSION_ID,
    eventName: "Stop",
    skillOutcomes: outcomes
  });
  persistHookEvaluationOnHostStore({
    store,
    evaluation: ratedStop,
    ...SCOPE,
    sessionId: SESSION_ID,
    transport: "cli",
    skillOutcomes: outcomes
  });
}

describe("MirrorSnapshotStore.readSessionCloseoutSignals", () => {
  it("keeps a legacy cache with no evidence marker or replicas readable as empty", async () => {
    expect(existsSync(join(dir, "closeout-evidence.required"))).toBe(false);
    expect(existsSync(join(dir, "closeout-evidence.json"))).toBe(false);
    expect(existsSync(join(dir, "closeout-evidence.backup.json"))).toBe(false);

    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    await expect(reader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    })).resolves.toEqual({
      authoritative: false,
      blockedMarkerPresent: false,
      satisfiedMarkerPresent: false,
      ratedOutcomesPresent: false,
      // Found nothing, but read every source: no earlier FU1 ask is hiding (review G1).
      repairAskEvidenceComplete: true
    });
  });

  it("surfaces closeout evidence that is only journaled in the pending outbox", async () => {
    const writer = seedSessionWithLoads(["serai-skill-forge"]);
    rateSession(writer, "serai-skill-forge");

    // A fresh hook process: same cache dir, but it can only see `snapshot.json`.
    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    expect(reader.snapshot().skillOutcomeEvents.filter((event) => event.sessionId === SESSION_ID)).toHaveLength(0);
    expect(reader.snapshot().hookEvents.some((event) =>
      event.sessionId === SESSION_ID &&
      event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY] === CLOSEOUT_ENFORCEMENT_SATISFIED
    )).toBe(false);

    const signals = await reader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    });
    expect(signals.ratedOutcomesPresent).toBe(true);
    expect(signals.satisfiedMarkerPresent).toBe(true);
    expect(signals.authoritative).toBe(true);
  });

  it("preserves scratchpad-note presence across the pending outbox and drained sidecar gap", async () => {
    const writer = seedSessionWithLoads(["serai-skill-forge"]);
    writer.createScratchpadNote({
      dataset: writer.snapshot(),
      ...SCOPE,
      sessionId: SESSION_ID,
      kind: "friction",
      area: "closeout",
      body: "The session already logged feedback before closeout."
    });

    const pendingReader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    await expect(pendingReader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    })).resolves.toMatchObject({ authoritative: true, testingStageNotePresent: true });

    const target = new InMemoryHubStore(createDemoDataset());
    await drainOutbox(dir, target);
    expect(readOutboxRecords(dir)).toHaveLength(0);
    persistMirrorSnapshot(dir, createEmptyDataset(), MIRROR_SCOPE);

    const drainedReader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    await expect(drainedReader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    })).resolves.toMatchObject({ authoritative: true, testingStageNotePresent: true });
  });

  it("retains positive closeout evidence after the drain HWM advances ahead of the snapshot", async () => {
    const writer = seedSessionWithLoads(["serai-skill-forge"]);
    rateSession(writer, "serai-skill-forge");

    const target = new InMemoryHubStore(createDemoDataset());
    const drained = await drainOutbox(dir, target);
    expect(drained.deferred).toBe(false);
    expect(drained.lastSeq).toBeGreaterThan(0);
    expect(readSyncState(dir).lastPushedSeq).toBe(drained.lastSeq);
    expect(readOutboxRecords(dir)).toHaveLength(0);
    // A concurrent/stale publisher may still write the pre-closeout projection.
    // Pruning must retain positives until the published dataset itself covers them.
    persistMirrorSnapshot(dir, createEmptyDataset(), MIRROR_SCOPE);
    const afterStaleSnapshot = JSON.parse(readFileSync(join(dir, "closeout-evidence.json"), "utf8")) as {
      entries: unknown[];
    };
    expect(afterStaleSnapshot.entries.length).toBeGreaterThan(0);

    // The daemon has acknowledged and compacted the closeout, but has not yet
    // completed its remote refresh + snapshot persist. A new hook process must
    // not reopen the already-paid reminder/block during that gap.
    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    expect(reader.snapshot().skillOutcomeEvents.filter((event) => event.sessionId === SESSION_ID)).toHaveLength(0);
    const signals = await reader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    });
    expect(signals.ratedOutcomesPresent).toBe(true);
    expect(signals.satisfiedMarkerPresent).toBe(true);
    expect(signals.authoritative).toBe(true);

    persistMirrorSnapshot(dir, target.snapshot(), MIRROR_SCOPE);
    const afterCoveredSnapshot = JSON.parse(readFileSync(join(dir, "closeout-evidence.json"), "utf8")) as {
      entries: unknown[];
    };
    expect(afterCoveredSnapshot.entries).toHaveLength(0);
  });

  it("preserves covered evidence when a later stale snapshot overwrites the fresh projection", async () => {
    const writer = seedSessionWithLoads(["serai-skill-forge"]);
    rateSession(writer, "serai-skill-forge");

    const target = new InMemoryHubStore(createDemoDataset());
    await drainOutbox(dir, target);
    expect(readOutboxRecords(dir)).toHaveLength(0);

    // The fresh snapshot absorbs the closeout and may prune its sidecar copy. A writer that
    // started earlier can still publish a stale projection afterwards; publication must first
    // checkpoint positives from the currently-visible snapshot so they survive the overwrite.
    persistMirrorSnapshot(dir, target.snapshot(), MIRROR_SCOPE, { tuningVersion: "tuning-current-v2" });
    persistMirrorSnapshot(dir, createEmptyDataset(), MIRROR_SCOPE);

    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const sameSession = await reader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    });
    expect(sameSession.satisfiedMarkerPresent).toBe(true);
    expect(sameSession.ratedOutcomesPresent).toBe(true);
    expect(sameSession.authoritative).toBe(true);

    const unrelatedSession = await reader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: "sess_unrelated_after_stale_publish"
    });
    expect(unrelatedSession).toEqual({
      authoritative: false,
      blockedMarkerPresent: false,
      satisfiedMarkerPresent: false,
      ratedOutcomesPresent: false,
      // Found nothing, but read every source: no earlier FU1 ask is hiding (review G1).
      repairAskEvidenceComplete: true
    });
  });

  it("lets a stale reader recover closeout evidence from the current on-disk snapshot", async () => {
    const writer = seedSessionWithLoads(["serai-skill-forge"]);
    const staleReader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    rateSession(writer, "serai-skill-forge");

    const target = new InMemoryHubStore(createDemoDataset());
    await drainOutbox(dir, target);
    persistMirrorSnapshot(dir, target.snapshot(), MIRROR_SCOPE);
    for (const fileName of ["closeout-evidence.json", "closeout-evidence.backup.json"]) {
      const replica = JSON.parse(readFileSync(join(dir, fileName), "utf8")) as { entries: unknown[] };
      expect(replica.entries).toHaveLength(0);
    }

    const sameSession = await staleReader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    });
    expect(sameSession.satisfiedMarkerPresent).toBe(true);
    expect(sameSession.ratedOutcomesPresent).toBe(true);
    expect(sameSession.authoritative).toBe(true);

    const unrelatedSession = await staleReader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: "sess_unrelated_stale_reader"
    });
    expect(unrelatedSession.authoritative).toBe(false);
    expect(unrelatedSession.satisfiedMarkerPresent).toBe(false);
    expect(unrelatedSession.ratedOutcomesPresent).toBe(false);
  });

  it("holds the evidence lock through the pending-outbox HWM read so drain cannot bridge the union", async () => {
    const writer = seedSessionWithLoads(["serai-skill-forge"]);
    rateSession(writer, "serai-skill-forge");

    const readyPath = join(dir, "closeout-read.ready");
    const releasePath = join(dir, "closeout-read.release");
    const resultPath = join(dir, "closeout-read.result.json");
    const scriptPath = join(dir, "closeout-read-barrier.ts");
    const storeModuleUrl = new URL("../src/store.ts", import.meta.url).href;
    writeFileSync(scriptPath, `
      import { existsSync, writeFileSync } from "node:fs";
      import { createEmptyDataset, MirrorSnapshotStore } from ${JSON.stringify(storeModuleUrl)};
      const [mirrorDir, readyPath, releasePath, resultPath] = process.argv.slice(2);
      const reader = new MirrorSnapshotStore(createEmptyDataset(), mirrorDir!);
      const internals = reader as unknown as {
        pendingOutboxCloseoutEvidence(scope: { workspaceId: string; sessionId: string }): {
          blockedMarkerPresent: boolean;
          satisfiedMarkerPresent: boolean;
          ratedOutcomesPresent: boolean;
        };
      };
      const originalPendingRead = internals.pendingOutboxCloseoutEvidence.bind(reader);
      internals.pendingOutboxCloseoutEvidence = (scope) => {
        writeFileSync(readyPath!, "ready");
        const sleeper = new Int32Array(new SharedArrayBuffer(4));
        const deadline = Date.now() + 60_000;
        while (!existsSync(releasePath!)) {
          if (Date.now() >= deadline) throw new Error("reader barrier timed out");
          Atomics.wait(sleeper, 0, 0, 10);
        }
        return originalPendingRead(scope);
      };
      void (async () => {
        try {
          const signals = await reader.readSessionCloseoutSignals({
            workspaceId: ${JSON.stringify(SCOPE.workspaceId)},
            sessionId: ${JSON.stringify(SESSION_ID)}
          });
          writeFileSync(resultPath!, JSON.stringify({ signals }));
        } catch (error) {
          writeFileSync(resultPath!, JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
          process.exitCode = 1;
        }
      })();
    `);

    const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
    const child = spawn(process.execPath, [tsxCli, scriptPath, dir, readyPath, releasePath, resultPath], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    let childStderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { childStderr += chunk; });

    try {
      await waitForFileSignal(
        readyPath,
        child,
        () => childStderr
      );
    } catch (error) {
      writeFileSync(releasePath, "release");
      if (child.exitCode === null) await once(child, "exit");
      throw error;
    }
    const lockHeldAtPendingRead = existsSync(join(dir, "closeout-evidence.json.lock"));
    try {
      if (!lockHeldAtPendingRead) {
        // This is the pre-fix bridge: the reader captured empty replicas/snapshot, released the
        // lock, then drain checkpointed and advanced the HWM before the pending scan resumed.
        await drainOutbox(dir, new InMemoryHubStore(createDemoDataset()));
      }
    } finally {
      writeFileSync(releasePath, "release");
    }
    const [exitCode] = await once(child, "exit") as [number | null, NodeJS.Signals | null];
    const result = JSON.parse(readFileSync(resultPath, "utf8")) as {
      signals?: { authoritative: boolean; satisfiedMarkerPresent: boolean; ratedOutcomesPresent: boolean };
      error?: string;
    };

    expect(lockHeldAtPendingRead, "pending HWM scan must remain inside the evidence lock").toBe(true);
    expect(exitCode, childStderr || result.error).toBe(0);
    expect(result.signals?.satisfiedMarkerPresent).toBe(true);
    expect(result.signals?.ratedOutcomesPresent).toBe(true);
    expect(result.signals?.authoritative).toBe(true);
  }, 90_000);

  it("recovers from one corrupt evidence replica and rejects when every existing replica is corrupt", async () => {
    const writer = seedSessionWithLoads(["serai-skill-forge"]);
    rateSession(writer, "serai-skill-forge");
    await drainOutbox(dir, new InMemoryHubStore(createDemoDataset()));
    expect(readSyncState(dir).lastPushedSeq).toBeGreaterThan(0);
    expect(readOutboxRecords(dir)).toHaveLength(0);

    // After the HWM advances the sidecar can be the sole positive evidence. One corrupt replica
    // must recover from its peer without inventing evidence for any unrelated session.
    writeFileSync(join(dir, "closeout-evidence.json"), "{not-json");
    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const sameSession = await reader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    });
    expect(sameSession.satisfiedMarkerPresent).toBe(true);
    expect(sameSession.ratedOutcomesPresent).toBe(true);

    const unrelatedSession = await reader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: "sess_unrelated_corruption_control"
    });
    expect(unrelatedSession.authoritative).toBe(false);
    expect(unrelatedSession.satisfiedMarkerPresent).toBe(false);
    expect(unrelatedSession.ratedOutcomesPresent).toBe(false);

    writeFileSync(join(dir, "closeout-evidence.backup.json"), "{also-not-json");
    await expect(reader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    })).rejects.toMatchObject({ code: "session_closeout_evidence_corrupt" });
    await expect(readSessionCloseoutSignalsOnStore(reader, {
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    })).rejects.toMatchObject({ code: "session_closeout_evidence_corrupt" });
  });

  it("rejects missing replicas after the durable evidence-required marker exists", async () => {
    seedSessionWithLoads(["serai-skill-forge"]);
    expect(existsSync(join(dir, "closeout-evidence.required"))).toBe(true);
    unlinkSync(join(dir, "closeout-evidence.json"));
    unlinkSync(join(dir, "closeout-evidence.backup.json"));

    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    await expect(reader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    })).rejects.toMatchObject({ code: "session_closeout_evidence_corrupt" });
  });

  it("degrades a generic evidence-lock I/O failure to a non-authoritative empty point read", async () => {
    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    rmSync(dir, { recursive: true });
    writeFileSync(dir, "regular-file-blocks-lock-directory");
    await expect(readSessionCloseoutSignalsOnStore(reader, {
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    })).resolves.toEqual({
      authoritative: false,
      blockedMarkerPresent: false,
      satisfiedMarkerPresent: false,
      ratedOutcomesPresent: false
    });
  });

  it("checkpoints covered positives before tuning invalidation removes their snapshot", async () => {
    const writer = seedSessionWithLoads(["serai-skill-forge"]);
    rateSession(writer, "serai-skill-forge");
    const target = new InMemoryHubStore(createDemoDataset());
    await drainOutbox(dir, target);
    persistMirrorSnapshot(dir, target.snapshot(), MIRROR_SCOPE);
    expect(existsSync(join(dir, "closeout-evidence.required"))).toBe(true);

    for (const fileName of ["closeout-evidence.json", "closeout-evidence.backup.json"]) {
      const replica = JSON.parse(readFileSync(join(dir, fileName), "utf8")) as { entries: unknown[] };
      expect(replica.entries).toHaveLength(0);
    }

    expect(invalidateMirrorSnapshotForTuningChange(dir, MIRROR_SCOPE)).toBe(true);
    expect(existsSync(join(dir, "snapshot.json"))).toBe(false);
    expect(existsSync(join(dir, "closeout-evidence.required"))).toBe(true);

    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const sameSession = await reader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    });
    expect(sameSession.satisfiedMarkerPresent).toBe(true);
    expect(sameSession.ratedOutcomesPresent).toBe(true);
    expect(sameSession.authoritative).toBe(true);

    const unrelatedSession = await reader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: "sess_unrelated_after_invalidation"
    });
    expect(unrelatedSession.authoritative).toBe(false);
    expect(unrelatedSession.satisfiedMarkerPresent).toBe(false);
    expect(unrelatedSession.ratedOutcomesPresent).toBe(false);
  });

  it("keeps the snapshot when invalidation cannot checkpoint its closeout positives", async () => {
    const writer = seedSessionWithLoads(["serai-skill-forge"]);
    rateSession(writer, "serai-skill-forge");
    const target = new InMemoryHubStore(createDemoDataset());
    await drainOutbox(dir, target);
    persistMirrorSnapshot(dir, target.snapshot(), MIRROR_SCOPE);
    writeFileSync(join(dir, "closeout-evidence.json"), "{not-json");
    writeFileSync(join(dir, "closeout-evidence.backup.json"), "{also-not-json");

    expect(invalidateMirrorSnapshotForTuningChange(dir, MIRROR_SCOPE)).toBe(false);
    expect(existsSync(join(dir, "snapshot.json"))).toBe(true);
  });

  it("leaves the HWM below readable outbox evidence when every positive replica is corrupt", async () => {
    const writer = seedSessionWithLoads(["serai-skill-forge"]);
    rateSession(writer, "serai-skill-forge");
    writeFileSync(join(dir, "closeout-evidence.json"), "{not-json");
    writeFileSync(join(dir, "closeout-evidence.backup.json"), "{also-not-json");

    await expect(drainOutbox(dir, new InMemoryHubStore(createDemoDataset()))).rejects.toThrow();
    expect(readSyncState(dir).lastPushedSeq).toBe(0);
    expect(readOutboxRecords(dir).length).toBeGreaterThan(0);

    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    await expect(reader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    })).rejects.toMatchObject({ code: "session_closeout_evidence_corrupt" });
  });

  it("never evicts unreflected positives at the soft compaction threshold", async () => {
    const retainedEntries = Array.from({ length: 512 }, (_, index) => ({
      workspaceId: SCOPE.workspaceId,
      sessionId: `sess_unreflected_${index}`,
      lastSeq: index + 1,
      blockedMarkerPresent: false,
      satisfiedMarkerPresent: false,
      ratedOutcomesPresent: true
    }));
    writeFileSync(join(dir, "closeout-evidence.json"), JSON.stringify({
      schemaVersion: 1,
      entries: retainedEntries
    }));
    const writer = seedSessionWithLoads(["serai-skill-forge"]);
    rateSession(writer, "serai-skill-forge");
    await drainOutbox(dir, new InMemoryHubStore(createDemoDataset()));

    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const oldest = await reader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: retainedEntries[0]!.sessionId
    });
    const newest = await reader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    });
    expect(oldest.ratedOutcomesPresent).toBe(true);
    expect(newest.ratedOutcomesPresent).toBe(true);
  });

  it("reports no authority when it found no evidence — a cache proves presence, never absence", async () => {
    seedSessionWithLoads(["serai-skill-forge"]);
    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);

    const signals = await reader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    });
    expect(signals).toEqual({
      authoritative: false,
      blockedMarkerPresent: false,
      satisfiedMarkerPresent: false,
      ratedOutcomesPresent: false,
      // Found nothing, but read every source: no earlier FU1 ask is hiding (review G1).
      repairAskEvidenceComplete: true
    });
  });

  it("ignores outbox evidence belonging to another session", async () => {
    const writer = seedSessionWithLoads(["serai-skill-forge"]);
    rateSession(writer, "serai-skill-forge");
    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);

    const signals = await reader.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: "sess_other_agent"
    });
    expect(signals.ratedOutcomesPresent).toBe(false);
    expect(signals.satisfiedMarkerPresent).toBe(false);
    expect(signals.authoritative).toBe(false);
  });

  it("routes through readSessionCloseoutSignalsOnStore instead of the stale snapshot fallback", async () => {
    const writer = seedSessionWithLoads(["serai-skill-forge"]);
    rateSession(writer, "serai-skill-forge");
    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);

    const signals = await readSessionCloseoutSignalsOnStore(reader, {
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    });
    expect(signals?.satisfiedMarkerPresent).toBe(true);
    expect(signals?.ratedOutcomesPresent).toBe(true);
  });
});

describe("Stop closeout on a lagging mirror", () => {
  it("keeps the ratings reminder silent on a later Stop the snapshot cannot see as satisfied", async () => {
    const writer = seedSessionWithLoads(["serai-skill-forge"]);
    rateSession(writer, "serai-skill-forge");

    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const signals = await readSessionCloseoutSignalsOnStore(reader, {
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    });
    const laterStop = evaluateHookEvent(reader.snapshot(), {
      ...SCOPE,
      sessionId: SESSION_ID,
      eventName: "Stop"
    });
    persistHookEvaluationOnHostStore({
      store: reader,
      evaluation: laterStop,
      ...SCOPE,
      sessionId: SESSION_ID,
      transport: "cli",
      sessionCloseoutSignals: signals
    });
    expect(laterStop.skillOutcomesReminder).toBeUndefined();
  });

  it("control: the same Stop without the outbox-aware signals still owes a closeout", () => {
    const writer = seedSessionWithLoads(["serai-skill-forge"]);
    rateSession(writer, "serai-skill-forge");

    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const laterStop = evaluateHookEvent(reader.snapshot(), {
      ...SCOPE,
      sessionId: SESSION_ID,
      eventName: "Stop"
    });
    persistHookEvaluationOnHostStore({
      store: reader,
      evaluation: laterStop,
      ...SCOPE,
      sessionId: SESSION_ID,
      transport: "cli"
    });
    // Proves the suppression above comes from the outbox read, not from a vacuous fixture:
    // the same store, same session, same Stop still reminds when the signals are withheld.
    expect(laterStop.skillOutcomesReminder?.loadedSkills).toEqual(["serai-skill-forge"]);
  });

  /**
   * autoskill-0912 D11: "loaded but unrated" no longer blocks — the hub records what it observed.
   * The only surviving block condition is a loaded skill whose own named tool then FAILED with no
   * rating, so the pair below has to carry that condition or the control would pass vacuously.
   */
  function withUnratedLinkedFailure(dataset: ReturnType<MirrorSnapshotStore["snapshot"]>) {
    const skill = dataset.skills.find((item) => item.name === "serai-skill-forge");
    if (!skill) throw new Error("mirror snapshot lost the serai-skill-forge demo skill");
    skill.draftContent = `${skill.draftContent ?? ""}\nRun github.push_branch to publish the candidate.`;
    const at = new Date(Date.now() + 1_000).toISOString();
    dataset.receipts.push({
      id: "rcpt_mirror_push_failed",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      sessionId: SESSION_ID,
      toolName: "github.push_branch",
      riskLevel: "write",
      inputHash: "hash_mirror_push",
      status: "failed",
      startedAt: at,
      completedAt: at
    } as typeof dataset.receipts[number]);
    return dataset;
  }

  it("does not spend a second block once the mirror's outbox proves the session is satisfied", async () => {
    const writer = seedSessionWithLoads(["serai-skill-forge"]);
    rateSession(writer, "serai-skill-forge");

    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const sessionSignals = await readSessionCloseoutSignalsOnStore(reader, {
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    });
    const decision = resolveCloseoutBlockDecision({
      dataset: withUnratedLinkedFailure(reader.snapshot()),
      scope: { ...SCOPE, sessionId: SESSION_ID },
      mode: "block_once",
      genuineSessionEnd: true,
      sessionSignals
    });
    expect(decision.blocked).toBe(false);
  });

  it("control: the same block decision still fires when the mirror evidence is withheld", () => {
    const writer = seedSessionWithLoads(["serai-skill-forge"]);
    rateSession(writer, "serai-skill-forge");

    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const decision = resolveCloseoutBlockDecision({
      dataset: withUnratedLinkedFailure(reader.snapshot()),
      scope: { ...SCOPE, sessionId: SESSION_ID },
      mode: "block_once",
      genuineSessionEnd: true
    });
    expect(decision.blocked).toBe(true);
    expect(decision.loadedSkills).toEqual(["serai-skill-forge"]);
  });
});

/**
 * Review G1 (wave-vq-0924 V1-skillev, final delta): the FU1 repair-confirmation ask is bounded to
 * once per (session, skill) by a marker on the Stop hook event that showed it. On the laptop every
 * hook is a fresh process on this mirror, so that marker sits in the pending outbox — then in the
 * drain sidecar — until the daemon re-persists the snapshot. Read only from the snapshot, the ask
 * re-rendered on every later Stop, and each render cost Claude Code an extra model turn (the
 * STOP-REM-1 re-wake class). These cases run the reviewer's shape: a fresh store per turn over one
 * mirror directory.
 */
describe("FU1 repair ask across hook processes on a lagging mirror (review G1)", () => {
  const REPAIRED_SLUG = "serai-skill-forge";

  /** A repaired skill the gardener awaits ratings on, loaded in the session and followed by work. */
  function seedRepairedSession(): void {
    const dataset = createDemoDataset();
    const skill = dataset.skills.find((item) => item.name === REPAIRED_SLUG);
    if (!skill) throw new Error("the demo catalog lost the serai-skill-forge skill");
    const repairedAt = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    dataset.skillImprovements = [...(dataset.skillImprovements ?? []), {
      id: "skill_improve_mirror_repaired",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      scope: "project",
      skillId: skill.id,
      skillName: skill.name,
      sources: [{
        kind: "low-effectiveness",
        detail: "recorded outcomes indicate review is needed (misled 3, stale 1)",
        verification: { checkedAt: repairedAt, result: "pending-outcome-window", detail: "awaiting ratings", pendingUntil: repairedAt }
      }],
      verdict: null,
      status: "resolved",
      resolvedAt: repairedAt,
      createdAt: repairedAt,
      updatedAt: repairedAt
    }];
    const seeding = new MirrorSnapshotStore(dataset, dir);
    const load = evaluateHookEvent(seeding.snapshot(), {
      ...SCOPE,
      sessionId: SESSION_ID,
      eventName: "PostToolUse",
      toolName: "Bash",
      toolInput: { command: "pnpm test" },
      loadedSkillNames: [REPAIRED_SLUG]
    });
    persistHookEvaluationOnHostStore({ store: seeding, evaluation: load, ...SCOPE, sessionId: SESSION_ID, loadedSkillNames: [REPAIRED_SLUG] });
    const snapshot = seeding.snapshot();
    const workAt = new Date(Date.now() + 1_000).toISOString();
    snapshot.receipts.push({
      id: "rcpt_mirror_work_after_repaired_load",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      sessionId: SESSION_ID,
      toolName: "github.push_branch",
      riskLevel: "write",
      inputHash: "hash_mirror_work",
      status: "executed",
      startedAt: workAt,
      completedAt: workAt
    } as typeof snapshot.receipts[number]);
    persistMirrorSnapshot(dir, snapshot, MIRROR_SCOPE);
  }

  /** One user turn's Stop, in a fresh hook process: returns the ask lines the agent was shown. */
  async function stopTurn(options: { withSignals?: boolean } = {}): Promise<string[]> {
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const signals = options.withSignals === false
      ? undefined
      : await readSessionCloseoutSignalsOnStore(store, { workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID });
    const stop = evaluateHookEvent(store.snapshot(), { ...SCOPE, sessionId: SESSION_ID, eventName: "Stop" });
    persistHookEvaluationOnHostStore({
      store,
      evaluation: stop,
      ...SCOPE,
      sessionId: SESSION_ID,
      transport: "cli",
      ...(signals ? { sessionCloseoutSignals: signals } : {})
    });
    return (stop.skillOutcomesReminder?.lines ?? []).filter((line) => line.startsWith(SKILL_REPAIR_CONFIRMATION_LINE_PREFIX));
  }

  const askMarkersInOutbox = () => readOutboxRecords(dir).filter((record) => {
    const value = record.args?.[0] as { metadata?: Record<string, unknown> } | undefined;
    return record.method === "appendHookEvent" && Array.isArray(value?.metadata?.[SKILL_REPAIR_CONFIRMATION_ASKED_METADATA_KEY]);
  });

  it("asks on the first turn only, though no later process's snapshot has seen the first Stop", async () => {
    seedRepairedSession();

    const turns = [await stopTurn(), await stopTurn(), await stopTurn()];

    expect(turns[0]).toHaveLength(1);
    expect(turns[0]![0]).toContain(`hub skill rate ${REPAIRED_SLUG} helped|neutral|misled|stale`);
    expect(turns.slice(1)).toEqual([[], []]);
    expect(askMarkersInOutbox()).toHaveLength(1);
  });

  it("still does not ask again once the daemon drained the ask ahead of the snapshot", async () => {
    seedRepairedSession();
    expect(await stopTurn()).toHaveLength(1);

    await drainOutbox(dir, new InMemoryHubStore(createDemoDataset()));
    expect(readOutboxRecords(dir)).toHaveLength(0);
    const sidecar = JSON.parse(readFileSync(join(dir, "closeout-repair-asks.json"), "utf8")) as { entries: Array<{ sessionId: string; slugs: string[] }> };
    expect(sidecar.entries).toEqual([expect.objectContaining({ sessionId: SESSION_ID, slugs: [REPAIRED_SLUG] })]);

    expect(await stopTurn()).toEqual([]);
  });

  it("does not ask again when an old-build daemon advances past the hook record", async () => {
    seedRepairedSession();
    expect(await stopTurn()).toHaveLength(1);
    const [marker] = askMarkersInOutbox();

    // Model an old-build daemon: it pushes everything, advances its HWM past the Stop's record and
    // never writes the ask sidecar. The hook process must already have stamped the marker itself,
    // whatever build the long-lived daemon runs.
    const drainedThrough = Math.max(...readOutboxRecords(dir).map((record) => record.seq));
    writeSyncState(dir, { ...readSyncState(dir), lastPushedSeq: drainedThrough });
    expect(readOutboxRecords(dir, drainedThrough)).toHaveLength(0);
    expect(await stopTurn()).toEqual([]);

    // ...and still after it compacts the drained segments away.
    compactOutboxThroughHighWater(dir);
    expect(await stopTurn()).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, "closeout-repair-asks.json"), "utf8"))).toEqual({
      schemaVersion: 1,
      entries: [expect.objectContaining({ sessionId: SESSION_ID, slugs: [REPAIRED_SLUG], lastSeq: marker!.seq })]
    });
  });

  it("stamps the ask sidecar under the closeout-evidence lock the drain checkpoints under", async () => {
    seedRepairedSession();
    expect(await stopTurn()).toHaveLength(1);
    const marker = askMarkersInOutbox()[0]!.args[0] as Parameters<MirrorSnapshotStore["appendHookEvent"]>[0];

    // A peer holds the evidence lock and rewrites the sidecar just before releasing it, the way a
    // drain checkpoint does. A hook-side write that skipped the lock would land first and be
    // clobbered; one that takes it waits, then merges onto the peer's file.
    const foreignEntry = { workspaceId: SCOPE.workspaceId, sessionId: "sess_peer_drain", slugs: ["peer-skill"], lastSeq: 1 };
    const readyPath = join(dir, "evidence-lock.ready");
    const scriptPath = join(dir, "evidence-lock-holder.ts");
    const fileLockModuleUrl = new URL("../src/store/file-lock.ts", import.meta.url).href;
    writeFileSync(scriptPath, `
      import { writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { withPathLock } from ${JSON.stringify(fileLockModuleUrl)};
      const [mirrorDir, readyPath, sidecar] = process.argv.slice(2);
      withPathLock(join(mirrorDir!, "closeout-evidence.json"), () => {
        writeFileSync(readyPath!, "ready");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 750);
        writeFileSync(join(mirrorDir!, "closeout-repair-asks.json"), sidecar!);
      });
    `);
    const tsxCli = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));
    const child = spawn(process.execPath, [
      tsxCli,
      scriptPath,
      dir,
      readyPath,
      JSON.stringify({ schemaVersion: 1, entries: [foreignEntry] })
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let childStderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { childStderr += chunk; });
    const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;

    await waitForFileSignal(readyPath, child, () => childStderr);
    new MirrorSnapshotStore(createEmptyDataset(), dir).appendHookEvent(marker);
    const [exitCode] = await exited;

    expect(exitCode, childStderr).toBe(0);
    const sidecar = JSON.parse(readFileSync(join(dir, "closeout-repair-asks.json"), "utf8")) as {
      entries: Array<{ sessionId: string; slugs: string[] }>;
    };
    expect(sidecar.entries.map((entry) => entry.sessionId).sort()).toEqual([SESSION_ID, "sess_peer_drain"].sort());
    expect(existsSync(join(dir, "closeout-evidence.json.lock"))).toBe(false);
  }, 90_000);

  it("keeps the hook event durable when stamping the ask sidecar fails", async () => {
    seedRepairedSession();
    expect(await stopTurn()).toHaveLength(1);
    const marker = askMarkersInOutbox()[0]!.args[0] as Parameters<MirrorSnapshotStore["appendHookEvent"]>[0];
    // A directory squatting on the sidecar path: the read is unreadable and the atomic rename fails.
    rmSync(join(dir, "closeout-repair-asks.json"), { force: true });
    mkdirSync(join(dir, "closeout-repair-asks.json"));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const writer = new MirrorSnapshotStore(createEmptyDataset(), dir);
      expect(() => writer.appendHookEvent(marker)).not.toThrow();

      expect(askMarkersInOutbox()).toHaveLength(2);
      const failures = stderr.mock.calls.filter(([line]) => String(line).includes("mirror repair-ask sidecar write failed"));
      expect(failures).toHaveLength(1);
      expect(String(failures[0]![0])).toMatch(/the durable outbox record remains available\n$/);
    } finally {
      stderr.mockRestore();
    }
    // The failed stamp only falls back to the pending-outbox read: the session is still not re-asked.
    expect(await stopTurn()).toEqual([]);
  });

  it("does not stamp the ask sidecar for a hook event that carries no ask marker", async () => {
    seedRepairedSession();
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const stop = evaluateHookEvent(store.snapshot(), { ...SCOPE, sessionId: SESSION_ID, eventName: "Stop" });
    // No closeout signals: the Stop withholds the ask, so its hook event carries no marker.
    persistHookEvaluationOnHostStore({ store, evaluation: stop, ...SCOPE, sessionId: SESSION_ID, transport: "cli" });

    expect(readOutboxRecords(dir).some((record) => record.method === "appendHookEvent")).toBe(true);
    expect(askMarkersInOutbox()).toHaveLength(0);
    expect(existsSync(join(dir, "closeout-repair-asks.json"))).toBe(false);
  });

  it("withholds complete ask evidence for 24 hours after replacing a corrupt sidecar", async () => {
    seedRepairedSession();
    expect(await stopTurn()).toHaveLength(1);
    writeFileSync(join(dir, "closeout-repair-asks.json"), "{ not json");

    await drainOutbox(dir, new InMemoryHubStore(createDemoDataset()));
    const replacement = JSON.parse(readFileSync(join(dir, "closeout-repair-asks.json"), "utf8")) as {
      coverageResetAt?: string;
      entries: unknown[];
    };
    expect(replacement.coverageResetAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const read = () => reader.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID });
    const resetAgo = (ms: number) => writeFileSync(join(dir, "closeout-repair-asks.json"), JSON.stringify({
      ...replacement,
      coverageResetAt: new Date(Date.now() - ms).toISOString()
    }));
    expect((await read()).repairAskEvidenceComplete).toBeUndefined();

    // Real wall clock (see the file header): a one-minute margin either side of the 24 h hold.
    resetAgo(24 * 60 * 60 * 1000 - 60_000);
    expect((await read()).repairAskEvidenceComplete).toBeUndefined();
    resetAgo(24 * 60 * 60 * 1000 + 60_000);
    expect((await read()).repairAskEvidenceComplete).toBe(true);
  });

  it("does not repeat an earlier session's ask after a corrupt sidecar was replaced without it", async () => {
    seedRepairedSession();
    expect(await stopTurn()).toHaveLength(1);
    const marker = askMarkersInOutbox()[0]!.args[0] as Parameters<MirrorSnapshotStore["appendHookEvent"]>[0];
    await drainOutbox(dir, new InMemoryHubStore(createDemoDataset()));
    // The ask now lives only in the sidecar, which then rots.
    expect(readOutboxRecords(dir, readSyncState(dir).lastPushedSeq)).toHaveLength(0);
    writeFileSync(join(dir, "closeout-repair-asks.json"), "{ not json");

    // Another session's ask is stamped and drained: the unreadable sidecar is replaced with only
    // that session's entry, so this session's earlier ask is gone from every source.
    new MirrorSnapshotStore(createEmptyDataset(), dir).appendHookEvent({
      ...marker,
      id: `${marker.id}_peer`,
      sessionId: "sess_peer_after_corruption"
    });
    await drainOutbox(dir, new InMemoryHubStore(createDemoDataset()));
    const replacement = JSON.parse(readFileSync(join(dir, "closeout-repair-asks.json"), "utf8")) as {
      coverageResetAt?: string;
      entries: Array<{ sessionId: string }>;
    };
    expect(replacement.entries.map((entry) => entry.sessionId)).toEqual(["sess_peer_after_corruption"]);

    // Withheld, not repeated, while the replacement cannot vouch for pre-corruption history.
    expect(await stopTurn()).toEqual([]);

    // Control: the hold is what withholds it. Past the hold this cache asks once more (in practice a
    // re-pulled snapshot carries the old marker by then).
    writeFileSync(join(dir, "closeout-repair-asks.json"), JSON.stringify({
      ...replacement,
      coverageResetAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
    }));
    expect(await stopTurn()).toHaveLength(1);
  });

  it.each([
    ["a number", 42],
    ["null", null],
    ["an unparseable string", "not-a-timestamp"]
  ])("treats a sidecar whose coverageResetAt is %s as unreadable and does not ask", async (_label, coverageResetAt) => {
    seedRepairedSession();
    writeFileSync(join(dir, "closeout-repair-asks.json"), JSON.stringify({ schemaVersion: 1, entries: [], coverageResetAt }));

    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const signals = await reader.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID });
    expect(signals.repairAskEvidenceComplete).toBeUndefined();
    expect(await stopTurn()).toEqual([]);
  });

  it("fails toward not asking when the ask sidecar cannot be read", async () => {
    seedRepairedSession();
    writeFileSync(join(dir, "closeout-repair-asks.json"), "{ not json");

    const store = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const signals = await readSessionCloseoutSignalsOnStore(store, { workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID });
    expect(signals?.repairAskEvidenceComplete).toBeUndefined();
    expect(await stopTurn()).toEqual([]);

    // Control: the same session asks once the sidecar is readable again.
    unlinkSync(join(dir, "closeout-repair-asks.json"));
    expect(await stopTurn()).toHaveLength(1);
  });

  it("fails toward not asking when the Stop could not read the session's closeout evidence at all", async () => {
    seedRepairedSession();

    expect(await stopTurn({ withSignals: false })).toEqual([]);
    expect(askMarkersInOutbox()).toHaveLength(0);
  });

  it("reports every source it read: the pending outbox proves an earlier ask", async () => {
    seedRepairedSession();
    await stopTurn();

    const reader = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const signals = await reader.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID });

    expect(signals.repairAskedSlugs).toEqual([REPAIRED_SLUG]);
    expect(signals.repairAskEvidenceComplete).toBe(true);
  });
});
