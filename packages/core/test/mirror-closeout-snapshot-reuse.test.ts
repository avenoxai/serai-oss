import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, type BigIntStats } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import {
  CLOSEOUT_ENFORCEMENT_METADATA_KEY,
  CLOSEOUT_ENFORCEMENT_SATISFIED
} from "../src/skill-closeout-enforcement.js";
import {
  compactOutboxThroughHighWater,
  createEmptyDataset,
  drainOutbox,
  InMemoryHubStore,
  loadMirrorSnapshot,
  MirrorSnapshotStore,
  persistMirrorSnapshot,
  readOutboxRecords,
  readSyncState,
  writeSyncState,
  type MirrorSnapshotFile
} from "../src/store.js";
import type { HubDataset } from "../src/types.js";

/**
 * W-36-10 — the Stop/closeout path used to parse the WHOLE `snapshot.json` a second time,
 * inside the publication lock, even though the constructor had just adopted that exact parse
 * (`mirror.ts` `resolveSnapshotForStore` -> `super(loaded.dataset, { clone: false })`). On the
 * dogfood machine that snapshot is ~54 MB / ~234 ms, so every Stop paid it twice and every other
 * hook queued behind the lock for the duration.
 *
 * The contract these tests pin is NOT "skip the read": it is
 *
 *   reuse the adopted parse ONLY while it is provably the generation on disk, and otherwise
 *   re-read exactly as before, with the union of
 *   `sidecar ∪ current snapshot ∪ adopted snapshot ∪ pending outbox` unchanged and authority
 *   still claimed only for evidence actually FOUND.
 *
 * So the read-count assertions below always travel with an evidence assertion: a store that
 * skipped the read AND lost a positive would fail the second half, which is the half that matters.
 *
 * Reads are counted by wrapping the real `fs.readFileSync` and delegating to it (the pattern
 * `mirror-preloaded-snapshot.test.ts` established), so the real parse/validation code still runs
 * end to end over a real temp dir — nothing here mocks a core internal.
 *
 * Real wall-clock time is deliberate (same reasoning as `mirror-session-closeout-signals.test.ts`):
 * nothing asserts a timestamp, and the outbox/publication paths take real file locks whose
 * staleness check compares `Date.now()` against real lockfile mtimes.
 */

const require = createRequire(import.meta.url);
const SNAPSHOT_SUFFIX = `${join("x", "snapshot.json").slice(1)}`; // path separator + file name

interface FsReadModule {
  readFileSync: (...args: unknown[]) => unknown;
}

function installSnapshotReadCounter(): { reads: () => number; restore: () => void } {
  const fs = require("node:fs") as FsReadModule;
  const original = fs.readFileSync;
  let count = 0;
  fs.readFileSync = function patched(this: unknown, ...args: unknown[]) {
    if (typeof args[0] === "string" && args[0].endsWith(SNAPSHOT_SUFFIX)) count += 1;
    return original.apply(this, args);
  };
  syncBuiltinESMExports();
  return {
    reads: () => count,
    restore: () => {
      fs.readFileSync = original;
      syncBuiltinESMExports();
    }
  };
}

async function countSnapshotReadsAsync<T>(run: () => Promise<T>): Promise<{ result: T; reads: number }> {
  const counter = installSnapshotReadCounter();
  try {
    const result = await run();
    return { result, reads: counter.reads() };
  } finally {
    counter.restore();
  }
}

const HOOK_SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  // claude-code is the only surface with a blocking Stop channel, so the closeout markers below
  // come from the real branch rather than a surface early-return.
  surface: "claude-code" as const
};
const SCOPE = { workspaceId: HOOK_SCOPE.workspaceId, projectId: HOOK_SCOPE.projectId };
const SESSION_ID = "sess_closeout_reuse";
const UNRELATED_SESSION_ID = "sess_closeout_reuse_unrelated";
const SKILL_SLUG = "serai-skill-forge";

let dir: string;
let scratchDirs: string[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-closeout-reuse-"));
  scratchDirs = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const scratch of scratchDirs) rmSync(scratch, { recursive: true, force: true });
});

function scratchDir(label: string): string {
  const created = mkdtempSync(join(tmpdir(), `serai-closeout-reuse-${label}-`));
  scratchDirs.push(created);
  return created;
}

/** Record a loaded skill and then rate it, which is what mints the SATISFIED closeout marker. */
function payCloseout(store: MirrorSnapshotStore, sessionId: string): void {
  const load = evaluateHookEvent(store.snapshot(), {
    ...HOOK_SCOPE,
    sessionId,
    eventName: "PostToolUse",
    toolName: "Bash",
    toolInput: { command: "pnpm test" },
    loadedSkillNames: [SKILL_SLUG]
  });
  persistHookEvaluationOnHostStore({
    store,
    evaluation: load,
    ...HOOK_SCOPE,
    sessionId,
    loadedSkillNames: [SKILL_SLUG]
  });
  const skillOutcomes = [{ slug: SKILL_SLUG, outcome: "helped" as const }];
  const rated = evaluateHookEvent(store.snapshot(), {
    ...HOOK_SCOPE,
    sessionId,
    eventName: "Stop",
    skillOutcomes
  });
  persistHookEvaluationOnHostStore({
    store,
    evaluation: rated,
    ...HOOK_SCOPE,
    sessionId,
    transport: "cli",
    skillOutcomes
  });
}

/**
 * A dataset whose hookEvents/skillOutcomeEvents carry a PAID closeout for `sessionId`, built in
 * its own throwaway mirror dir so the dir under test only ever receives the published snapshot.
 */
function paidCloseoutDataset(sessionId: string): HubDataset {
  const writer = new MirrorSnapshotStore(createDemoDataset(), scratchDir("writer"));
  payCloseout(writer, sessionId);
  const dataset = writer.snapshot();
  // Fixture sanity: a drifting harness must not silently turn every assertion below vacuous.
  expect(dataset.hookEvents.some((event) =>
    event.sessionId === sessionId &&
    event.metadata?.[CLOSEOUT_ENFORCEMENT_METADATA_KEY] === CLOSEOUT_ENFORCEMENT_SATISFIED
  )).toBe(true);
  expect(dataset.skillOutcomeEvents.some((event) => event.sessionId === sessionId)).toBe(true);
  return dataset;
}

function preloadedSnapshotFile(): MirrorSnapshotFile {
  const loaded = loadMirrorSnapshot(dir, { expectedScope: SCOPE });
  if (!loaded) throw new Error("expected the persisted snapshot to load");
  return loaded;
}

describe("MirrorSnapshotStore.readSessionCloseoutSignals snapshot reuse", () => {
  it("parses snapshot.json exactly once across construction and closeout when the file is unchanged", async () => {
    persistMirrorSnapshot(dir, paidCloseoutDataset(SESSION_ID), SCOPE);

    const { result: signals, reads } = await countSnapshotReadsAsync(async () => {
      const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });
      return store.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID });
    });

    // One parse for the constructor; the closeout read reuses it because the file on disk is
    // still the very generation that parse came from.
    expect(reads, "the closeout path must not re-parse the snapshot it already adopted").toBe(1);
    expect(signals.satisfiedMarkerPresent).toBe(true);
    expect(signals.ratedOutcomesPresent).toBe(true);
    expect(signals.authoritative).toBe(true);
  });

  it("parses snapshot.json zero times on the hook hand-off shape when the file is unchanged", async () => {
    // The production Stop path: the mirror-readiness check parses the file and hands the store
    // that parse (`preloaded`), so after this change the whole hook fires on a single parse.
    persistMirrorSnapshot(dir, paidCloseoutDataset(SESSION_ID), SCOPE);
    const preloaded = preloadedSnapshotFile();

    const { result: signals, reads } = await countSnapshotReadsAsync(async () => {
      const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded });
      return store.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID });
    });

    expect(reads).toBe(0);
    expect(signals.satisfiedMarkerPresent).toBe(true);
    expect(signals.ratedOutcomesPresent).toBe(true);
    expect(signals.authoritative).toBe(true);
  });

  it("re-reads a snapshot republished after construction and still finds its positives", async () => {
    persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });
    expect(store.snapshot().hookEvents.some((event) => event.sessionId === SESSION_ID)).toBe(false);

    // A peer process (the sync daemon) publishes a newer generation carrying the paid closeout.
    // Publication checkpoints the OLD snapshot's positives and prunes anything the NEW snapshot
    // covers, so the republished file is the only place this positive now lives.
    persistMirrorSnapshot(dir, paidCloseoutDataset(SESSION_ID), SCOPE);

    const { result: signals, reads } = await countSnapshotReadsAsync(() =>
      store.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID })
    );

    expect(reads, "a republished snapshot must be re-read").toBe(1);
    expect(signals.satisfiedMarkerPresent).toBe(true);
    expect(signals.ratedOutcomesPresent).toBe(true);
    expect(signals.authoritative).toBe(true);
  });

  it("re-reads when the file was republished between the caller's parse and the hand-off", async () => {
    // The window a construction-time stat alone cannot see: the caller parsed generation 1 and the
    // store is handed THAT object, but generation 2 is already on disk. The adopted parse is only
    // reusable when its own header is still the header on disk.
    persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
    const preloaded = preloadedSnapshotFile();
    persistMirrorSnapshot(dir, paidCloseoutDataset(SESSION_ID), SCOPE);

    const { result: signals, reads } = await countSnapshotReadsAsync(async () => {
      const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded });
      expect(store.snapshot().hookEvents.some((event) => event.sessionId === SESSION_ID)).toBe(false);
      return store.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID });
    });

    expect(reads, "a stale hand-off must not suppress the closeout read").toBe(1);
    expect(signals.satisfiedMarkerPresent).toBe(true);
    expect(signals.ratedOutcomesPresent).toBe(true);
    expect(signals.authoritative).toBe(true);
  });

  it("re-reads a stale hand-off when two atomic publications share a millisecond", async () => {
    // syncedAt names a time, not a generation: concurrent writers mint their headers before
    // acquiring the publication lock and can legitimately choose the same millisecond.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date());
      persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
      const preloaded = preloadedSnapshotFile();
      const replacement = persistMirrorSnapshot(dir, paidCloseoutDataset(SESSION_ID), SCOPE);
      expect(replacement.syncedAt).toBe(preloaded.syncedAt);
      expect(replacement.contractHash).toBe(preloaded.contractHash);

      const { result: signals, reads } = await countSnapshotReadsAsync(async () => {
        const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded });
        return store.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID });
      });

      expect(signals.satisfiedMarkerPresent).toBe(true);
      expect(signals.ratedOutcomesPresent).toBe(true);
      expect(signals.authoritative).toBe(true);
      expect(reads).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not infer file provenance for a caller-created hand-off", async () => {
    persistMirrorSnapshot(dir, paidCloseoutDataset(SESSION_ID), SCOPE);
    const actual = preloadedSnapshotFile();
    // The public hand-off contract accepts a valid object, but matching header strings do not
    // prove its dataset was ever read from this file.
    const preloaded = { ...actual, dataset: createDemoDataset() };
    const { result: signals, reads } = await countSnapshotReadsAsync(async () => {
      const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded });
      return store.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID });
    });
    expect(signals.satisfiedMarkerPresent).toBe(true);
    expect(signals.authoritative).toBe(true);
    expect(reads).toBe(1);
  });

  it("re-reads once this process's own writes have diverged the adopted parse from the file", async () => {
    // The reuse precondition is "`this.dataset` IS still the parse a re-read would reproduce".
    // An in-process write to any collection the closeout predicate consults breaks that, so the
    // store owes the full read again rather than reasoning about a superset.
    persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });
    store.createScratchpadNote({
      dataset: store.snapshot(),
      ...HOOK_SCOPE,
      sessionId: UNRELATED_SESSION_ID,
      kind: "friction",
      area: "closeout",
      body: "An in-process note appended after the snapshot was adopted."
    });

    const { result: signals, reads } = await countSnapshotReadsAsync(() =>
      store.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID })
    );

    expect(reads, "a mutated in-process dataset is no longer the adopted parse").toBe(1);
    expect(signals.authoritative).toBe(false);
  });

  it("reads a snapshot that only appears after a cold-cache construction", async () => {
    expect(existsSync(join(dir, "snapshot.json"))).toBe(false);
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });
    expect(store.mirrorSyncedAt).toBeUndefined();

    persistMirrorSnapshot(dir, paidCloseoutDataset(SESSION_ID), SCOPE);

    const { result: signals, reads } = await countSnapshotReadsAsync(() =>
      store.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID })
    );

    expect(reads, "a store that adopted nothing has nothing to reuse").toBe(1);
    expect(signals.satisfiedMarkerPresent).toBe(true);
    expect(signals.authoritative).toBe(true);
  });

  it("re-reads a snapshot whose header is unchanged but whose bytes were replaced in place", async () => {
    // Defence in depth: an in-place rewrite that keeps `syncedAt`/`contractHash` still changes the
    // file's stat identity, and the store must notice. Written directly (no rename) on purpose.
    persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });
    const header = preloadedSnapshotFile();
    writeFileSync(
      join(dir, "snapshot.json"),
      JSON.stringify({
        schemaVersion: header.schemaVersion,
        projectionVersion: header.projectionVersion,
        tuningVersion: header.tuningVersion,
        syncedAt: header.syncedAt,
        scope: header.scope,
        contractHash: header.contractHash,
        dataset: paidCloseoutDataset(SESSION_ID)
      })
    );

    const { result: signals, reads } = await countSnapshotReadsAsync(() =>
      store.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID })
    );

    expect(reads).toBe(1);
    expect(signals.satisfiedMarkerPresent).toBe(true);
    expect(signals.authoritative).toBe(true);
  });
});

/**
 * "Presence provable, absence never" across every source in the union. Each case leaves the
 * positive in exactly ONE of the four, then asserts the same store both finds it for the paid
 * session and refuses to claim authority for an unrelated one.
 */
interface EvidenceSourceCase {
  name: string;
  /** Leaves the dir in the intended state and returns the reader that must find the positive. */
  arrange: () => Promise<MirrorSnapshotStore>;
}

const EVIDENCE_SOURCES: EvidenceSourceCase[] = [
  {
    name: "the snapshot this store adopted at construction",
    arrange: async () => {
      persistMirrorSnapshot(dir, paidCloseoutDataset(SESSION_ID), SCOPE);
      return new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });
    }
  },
  {
    name: "a snapshot republished after this store booted",
    arrange: async () => {
      persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
      const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });
      persistMirrorSnapshot(dir, paidCloseoutDataset(SESSION_ID), SCOPE);
      return store;
    }
  },
  {
    name: "the durable sidecar once the drain HWM ran ahead of the snapshot",
    arrange: async () => {
      const writer = new MirrorSnapshotStore(createDemoDataset(), dir);
      persistMirrorSnapshot(dir, writer.snapshot(), SCOPE);
      payCloseout(writer, SESSION_ID);
      await drainOutbox(dir, new InMemoryHubStore(createDemoDataset()));
      expect(readOutboxRecords(dir)).toHaveLength(0);
      // The daemon acknowledged the closeout but has not republished it yet: only the sidecar holds it.
      persistMirrorSnapshot(dir, createEmptyDataset(), SCOPE);
      return new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });
    }
  },
  {
    name: "a peer process's still-pending outbox record",
    arrange: async () => {
      const writer = new MirrorSnapshotStore(createDemoDataset(), dir);
      persistMirrorSnapshot(dir, writer.snapshot(), SCOPE);
      payCloseout(writer, SESSION_ID);
      expect(readOutboxRecords(dir).length).toBeGreaterThan(0);
      return new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });
    }
  }
];

describe.each(EVIDENCE_SOURCES)("closeout authority with evidence in $name", ({ arrange }) => {
  it("proves the paid session's presence and never proves an unrelated session's absence", async () => {
    const store = await arrange();

    const paid = await store.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID
    });
    expect(paid.satisfiedMarkerPresent || paid.ratedOutcomesPresent).toBe(true);
    expect(paid.authoritative).toBe(true);

    const unrelated = await store.readSessionCloseoutSignals({
      workspaceId: SCOPE.workspaceId,
      sessionId: UNRELATED_SESSION_ID
    });
    expect(unrelated).toEqual({
      authoritative: false,
      blockedMarkerPresent: false,
      satisfiedMarkerPresent: false,
      ratedOutcomesPresent: false,
      // Found nothing, but read every source: no earlier FU1 ask is hiding (V1-skillev review G1).
      repairAskEvidenceComplete: true
    });
  });
});

describe("concurrent Stop processes", () => {
  it("serialize on the publication lock and neither loses a republished positive", async () => {
    // Two Stop processes armed on the SAME generation, released to read only after a third
    // writer has published the generation that carries the positive. Both must notice the
    // republish and both must find it; the reads contend on the real `closeout-evidence.json`
    // publication lock, so the reuse fast path cannot have quietly moved work out of it.
    persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
    const inProcessReader = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });
    expect(inProcessReader.snapshot().hookEvents.some((event) => event.sessionId === SESSION_ID)).toBe(false);

    const storeModuleUrl = new URL("../src/store.ts", import.meta.url).href;
    const scriptPath = join(dir, "concurrent-closeout-reader.ts");
    const readyPath = join(dir, "concurrent-closeout.ready");
    const releasePath = join(dir, "concurrent-closeout.release");
    const resultPath = join(dir, "concurrent-closeout.result.json");
    writeFileSync(scriptPath, `
      import { existsSync, writeFileSync } from "node:fs";
      import { createEmptyDataset, MirrorSnapshotStore } from ${JSON.stringify(storeModuleUrl)};
      const [mirrorDir, readyPath, releasePath, resultPath] = process.argv.slice(2);
      // Construct BEFORE the barrier so this process adopts generation 1, exactly like the
      // in-process reader above.
      const reader = new MirrorSnapshotStore(createEmptyDataset(), mirrorDir!, {
        expectedScope: ${JSON.stringify(SCOPE)}
      });
      writeFileSync(readyPath!, "ready");
      const sleeper = new Int32Array(new SharedArrayBuffer(4));
      const deadline = Date.now() + 60_000;
      while (!existsSync(releasePath!)) {
        if (Date.now() >= deadline) throw new Error("reader barrier timed out");
        Atomics.wait(sleeper, 0, 0, 10);
      }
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

    let inProcessSignals: Awaited<ReturnType<MirrorSnapshotStore["readSessionCloseoutSignals"]>> | undefined;
    try {
      await waitForBarrier(readyPath, child, () => childStderr);
      // Both readers are armed on generation 1; generation 2 is the only carrier of the positive.
      persistMirrorSnapshot(dir, paidCloseoutDataset(SESSION_ID), SCOPE);
      writeFileSync(releasePath, "release");
      inProcessSignals = await inProcessReader.readSessionCloseoutSignals({
        workspaceId: SCOPE.workspaceId,
        sessionId: SESSION_ID
      });
    } finally {
      if (!existsSync(releasePath)) writeFileSync(releasePath, "release");
      if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
    }

    const result = JSON.parse(readFileSync(resultPath, "utf8")) as {
      signals?: { authoritative: boolean; satisfiedMarkerPresent: boolean; ratedOutcomesPresent: boolean };
      error?: string;
    };
    expect(child.exitCode, childStderr || result.error).toBe(0);
    expect(result.signals?.satisfiedMarkerPresent).toBe(true);
    expect(result.signals?.ratedOutcomesPresent).toBe(true);
    expect(result.signals?.authoritative).toBe(true);

    expect(inProcessSignals?.satisfiedMarkerPresent).toBe(true);
    expect(inProcessSignals?.ratedOutcomesPresent).toBe(true);
    expect(inProcessSignals?.authoritative).toBe(true);
  }, 120_000);
});

async function waitForBarrier(
  path: string,
  child: ChildProcess,
  stderr: () => string,
  timeoutMs = 60_000
): Promise<void> {
  // A spawn failure (e.g. ENOENT) emits "error" and never sets an exit code: surface it at once
  // instead of waiting out the barrier timeout.
  let childError: Error | undefined;
  const onError = (err: Error) => { childError = err; };
  child.once("error", onError);
  try {
    const deadline = Date.now() + timeoutMs;
    while (!existsSync(path)) {
      if (childError) throw childError;
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`reader child exited ${child.exitCode ?? child.signalCode}: ${stderr()}`);
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for test barrier: ${path} ${stderr()}`);
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
  } finally {
    child.off("error", onError);
  }
}

describe("MirrorSnapshotStore.adoptedMirrorApprovals", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
  });
  afterEach(() => vi.useRealTimers());
  it("returns the adopted parse and its header while the generation is on disk", () => {
    persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
    const loaded = preloadedSnapshotFile();
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE, preloaded: loaded });
    const adopted = store.adoptedMirrorApprovals(SCOPE);
    expect(adopted?.approvals).toBe(loaded.dataset.approvals);
    expect(adopted?.syncedAt).toBe(loaded.syncedAt);
    store.appendHookEvent({
      ...HOOK_SCOPE, id: "hook_unrelated_approval_reuse", scope: "project",
      eventName: "PostToolUse", decision: "record", reason: "unrelated observation",
      createdAt: "2026-10-02T00:00:00.000Z"
    });
    expect(store.adoptedMirrorApprovals(SCOPE)?.approvals).toBe(loaded.dataset.approvals);
  });

  it.each(["decide", "consume", "release", "expire", "replace-element", "details"] as const)(
    "declines reuse when %s changes an adopted row without changing array identity or length",
    (mutation) => {
      const dataset = createDemoDataset();
      const base = dataset.approvals[0];
      if (!base) throw new Error("Demo dataset must include an approval.");
      dataset.approvals = [{
        ...base,
        status: mutation === "consume" || mutation === "release" ? "approved" : "pending",
        expiresAt: mutation === "expire" ? "2026-10-01T00:00:00.000Z" : "2026-10-03T00:00:00.000Z",
        ...(mutation === "release" ? {
          consumedAt: "2026-10-01T00:00:00.000Z", consumedReceiptId: "receipt_reservation",
          consumptionReservationId: "receipt_reservation"
        } : {})
      }];
      persistMirrorSnapshot(dir, dataset, SCOPE);
      const store = new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });
      const approvals = store.snapshot().approvals;
      const row = approvals[0]!;
      expect(store.adoptedMirrorApprovals(SCOPE)?.approvals).toBe(approvals);
      if (mutation === "decide") store.decideApproval({
        ...SCOPE, actorId: "agent_codex", approvalId: row.id, decision: "approved",
        decidedBy: "user_avenox", ownerOverride: true
      });
      if (mutation === "consume") expect(store.consumeApproval(row.id, "receipt_reservation")).toBe(row);
      if (mutation === "release") expect(store.releaseApprovalConsumption(row.id, "receipt_reservation")).toBe(row);
      if (mutation === "expire") store.expireApproval({ ...SCOPE, actorId: "agent_codex", approvalId: row.id });
      if (mutation === "replace-element") approvals[0] = { ...row, status: "approved" };
      if (mutation === "details") row.details = "Changed locally without publishing a snapshot.";
      expect(store.snapshot().approvals).toBe(approvals);
      expect(approvals).toHaveLength(1);
      expect(loadMirrorSnapshot(dir, { expectedScope: SCOPE })?.dataset.approvals).toEqual(dataset.approvals);
      expect(approvals).not.toEqual(dataset.approvals);
      expect(store.adoptedMirrorApprovals(SCOPE)).toBeUndefined();
    }
  );

  it.each(["scope", "peer", "append", "remove", "replace", "cold", "unproven"] as const)(
    "declines reuse after %s invalidates the adoption proof",
    (reason) => {
      if (reason !== "cold") persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
      const loaded = reason === "cold" ? undefined : preloadedSnapshotFile();
      const preloaded = reason === "unproven" && loaded ? JSON.parse(JSON.stringify(loaded)) as MirrorSnapshotFile : loaded;
      const store = new MirrorSnapshotStore(createDemoDataset(), dir, { expectedScope: SCOPE, preloaded });
      if (reason === "peer") persistMirrorSnapshot(dir, createDemoDataset(), SCOPE);
      if (reason === "append") {
        const approval = createDemoDataset().approvals[0];
        if (!approval) throw new Error("Demo dataset must include an approval.");
        store.appendApproval({ ...approval, id: "approval_in_process", requestHash: "new_approval_request" });
      }
      if (reason === "remove") store.snapshot().approvals.pop();
      if (reason === "replace") store.snapshot().approvals = [...store.snapshot().approvals];
      expect(store.adoptedMirrorApprovals(reason === "scope" ? { ...SCOPE, projectId: "proj_other" } : SCOPE)).toBeUndefined();
    }
  );
});

// A-STORE-4 pin, written before the closeout-evidence family left store/mirror.ts: a snapshot
// republish touches the closeout sidecars exactly as the publication protocol says, under the same
// on-disk names and formats. The repair-ask sidecar is not the publisher's to rewrite; the
// session-row sidecar loses only the rows the published candidate covers.
describe("snapshot republish and the closeout sidecars", () => {
  const AT = "2026-09-25T14:00:00.000Z";
  const LATER = "2026-09-25T14:05:00.000Z";

  function hookEventRow(id: string, createdAt: string): HubDataset["hookEvents"][number] {
    return {
      id,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      scope: "project",
      actorId: HOOK_SCOPE.actorId,
      surface: HOOK_SCOPE.surface,
      sessionId: SESSION_ID,
      eventName: "PostToolUse",
      toolName: "Bash",
      decision: "allow",
      reason: "pinned",
      createdAt
    };
  }

  it("keeps the repair-ask sidecar byte-identical and prunes only the session rows the candidate covers", () => {
    const asks = `${JSON.stringify({
      schemaVersion: 1,
      entries: [{ workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID, slugs: [SKILL_SLUG], lastSeq: 3 }]
    })}`;
    writeFileSync(join(dir, "closeout-repair-asks.json"), asks);
    const covered = hookEventRow("hook_pin_covered", AT);
    const uncovered = hookEventRow("hook_pin_uncovered", LATER);
    const sessionRow = (row: HubDataset["hookEvents"][number], seq: number) => ({
      collection: "hookEvents",
      workspaceId: SCOPE.workspaceId,
      sessionId: SESSION_ID,
      row,
      seq,
      drainedAt: LATER
    });
    writeFileSync(join(dir, "closeout-session-rows.json"), JSON.stringify({
      schemaVersion: 1,
      coveredOnceSyncedAt: new Date(0).toISOString(),
      carriedThroughSeq: 9,
      entries: [sessionRow(covered, 2), sessionRow(uncovered, 9)]
    }));
    const candidate = createDemoDataset();
    candidate.hookEvents = [covered];

    persistMirrorSnapshot(dir, candidate, SCOPE);

    expect(readFileSync(join(dir, "closeout-repair-asks.json"), "utf8")).toBe(asks);
    const rows = JSON.parse(readFileSync(join(dir, "closeout-session-rows.json"), "utf8")) as {
      schemaVersion: number;
      coveredOnceSyncedAt: string;
      carriedThroughSeq: number;
      entries: Array<{ row: { id: string }; seq: number }>;
    };
    expect(rows).toMatchObject({ schemaVersion: 1, coveredOnceSyncedAt: new Date(0).toISOString(), carriedThroughSeq: 9 });
    expect(rows.entries.map((entry) => [entry.row.id, entry.seq])).toEqual([["hook_pin_uncovered", 9]]);
    // The publication protocol's evidence replicas and durability marker, under their names.
    for (const name of ["closeout-evidence.json", "closeout-evidence.backup.json", "closeout-evidence.required"]) {
      expect(existsSync(join(dir, name)), name).toBe(true);
    }
    expect(JSON.parse(readFileSync(join(dir, "closeout-evidence.json"), "utf8"))).toEqual({ schemaVersion: 1, entries: [] });
    expect(loadMirrorSnapshot(dir, { expectedScope: SCOPE })!.dataset.hookEvents.map((event) => event.id)).toEqual(["hook_pin_covered"]);
  });
});

/**
 * C-OPT-pending-scan-memo — a Stop reads the pending outbox twice under the closeout-evidence lock:
 * the observed-evidence overlay, then the closeout signals. Each read used to parse every pending
 * line. The store now parses it once per on-disk outbox state, so these tests pin both halves of
 * that contract: the second read of an unchanged outbox opens no outbox file, and any state change
 * between the reads (an append, a drain checkpoint, a peer publication) is read fresh, with results
 * identical to a twin store that never had a cached parse.
 */
describe("pending-outbox parse memo across a Stop's overlay and signals reads", () => {
  const SESSION_SCOPE = { workspaceId: SCOPE.workspaceId, sessionId: SESSION_ID };

  function installOutboxReadCounter(): { reads: () => number; restore: () => void } {
    const fs = require("node:fs") as FsReadModule;
    const original = fs.readFileSync;
    let count = 0;
    fs.readFileSync = function patched(this: unknown, ...args: unknown[]) {
      const path = typeof args[0] === "string" ? args[0] : "";
      if (path.endsWith("outbox.jsonl") || path.includes("outbox.segments")) count += 1;
      return original.apply(this, args);
    };
    syncBuiltinESMExports();
    return {
      reads: () => count,
      restore: () => {
        fs.readFileSync = original;
        syncBuiltinESMExports();
      }
    };
  }

  async function countOutboxReads<T>(run: () => Promise<T> | T): Promise<{ result: T; reads: number }> {
    const counter = installOutboxReadCounter();
    try {
      const result = await run();
      return { result, reads: counter.reads() };
    } finally {
      counter.restore();
    }
  }

  /** A published snapshot plus a peer's still-pending closeout rows for this and another session. */
  function arrangePendingBacklog(): MirrorSnapshotStore {
    const writer = new MirrorSnapshotStore(createDemoDataset(), dir);
    persistMirrorSnapshot(dir, writer.snapshot(), SCOPE);
    payCloseout(writer, SESSION_ID);
    payCloseout(writer, UNRELATED_SESSION_ID);
    expect(readOutboxRecords(dir).length).toBeGreaterThan(0);
    return writer;
  }

  function reader(): MirrorSnapshotStore {
    return new MirrorSnapshotStore(createEmptyDataset(), dir, { expectedScope: SCOPE });
  }

  function overlayRows(overlay: ReturnType<MirrorSnapshotStore["readSessionCloseoutOverlay"]>): Array<{ sessionId?: string }> {
    return [
      ...overlay.hookEvents,
      ...overlay.receipts,
      ...overlay.skillAttributionEvents,
      ...overlay.skillOutcomeEvents,
      ...overlay.skillForgeObservations
    ];
  }

  it("parses an unchanged pending outbox once and yields the overlay and signals a cold reader does", async () => {
    arrangePendingBacklog();
    const subject = reader();
    const overlayTwin = reader();
    const signalsTwin = reader();

    const single = await countOutboxReads(() => overlayTwin.readSessionCloseoutOverlay(SESSION_SCOPE));
    expect(single.reads, "fixture sanity: one cold overlay read opens the pending outbox").toBeGreaterThan(0);

    const both = await countOutboxReads(async () => ({
      overlay: subject.readSessionCloseoutOverlay(SESSION_SCOPE),
      signals: await subject.readSessionCloseoutSignals(SESSION_SCOPE)
    }));
    expect(both.reads, "the Stop's second read must reuse the first read's parse").toBe(single.reads);

    expect(both.result.overlay).toEqual(single.result);
    expect(both.result.signals).toEqual(await signalsTwin.readSessionCloseoutSignals(SESSION_SCOPE));
    // The reused parse still answers per session: this session's rows, never the other session's.
    expect(both.result.signals.satisfiedMarkerPresent).toBe(true);
    expect(overlayRows(both.result.overlay).length).toBeGreaterThan(0);
    expect(overlayRows(both.result.overlay).every((row) => row.sessionId === SESSION_ID)).toBe(true);
    const unrelated = await subject.readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: UNRELATED_SESSION_ID });
    expect(unrelated).toEqual(await reader().readSessionCloseoutSignals({ workspaceId: SCOPE.workspaceId, sessionId: UNRELATED_SESSION_ID }));
  });

  it("re-reads after an append between the two reads and sees the appended evidence", async () => {
    const writer = new MirrorSnapshotStore(createDemoDataset(), dir);
    persistMirrorSnapshot(dir, writer.snapshot(), SCOPE);
    payCloseout(writer, UNRELATED_SESSION_ID);
    const subject = reader();
    const overlayBefore = subject.readSessionCloseoutOverlay(SESSION_SCOPE);
    expect(overlayRows(overlayBefore)).toEqual([]);

    // A peer appends this session's paid closeout between the overlay and the signals read.
    payCloseout(writer, SESSION_ID);
    const twin = reader();
    const after = await countOutboxReads(() => subject.readSessionCloseoutSignals(SESSION_SCOPE));

    expect(after.reads, "an appended outbox is a new state and must be parsed again").toBeGreaterThan(0);
    expect(after.result.satisfiedMarkerPresent).toBe(true);
    expect(after.result).toEqual(await twin.readSessionCloseoutSignals(SESSION_SCOPE));
    expect(subject.readSessionCloseoutOverlay(SESSION_SCOPE)).toEqual(reader().readSessionCloseoutOverlay(SESSION_SCOPE));
  });

  it("re-reads after a drain checkpoint between the two reads", async () => {
    arrangePendingBacklog();
    const subject = reader();
    const twin = reader();
    subject.readSessionCloseoutOverlay(SESSION_SCOPE);

    // The daemon drains: the HWM advances and the positives move to the durable sidecar.
    await drainOutbox(dir, new InMemoryHubStore(createDemoDataset()));
    expect(readOutboxRecords(dir)).toHaveLength(0);

    const signals = await subject.readSessionCloseoutSignals(SESSION_SCOPE);
    expect(signals).toEqual(await twin.readSessionCloseoutSignals(SESSION_SCOPE));
    expect(signals.satisfiedMarkerPresent).toBe(true);
    expect(subject.readSessionCloseoutOverlay(SESSION_SCOPE)).toEqual(twin.readSessionCloseoutOverlay(SESSION_SCOPE));
  });

  /** The single active outbox segment of the directory under test. */
  function onlySegmentPath(): string {
    const segmentsDir = join(dir, "outbox.segments");
    const segments = readdirSync(segmentsDir).filter((name) => name.endsWith(".jsonl"));
    expect(segments, "fixture sanity: the backlog fits one segment").toHaveLength(1);
    return join(segmentsDir, segments[0]!);
  }

  /** A backlog whose first record is already acknowledged but not yet compacted away. */
  function arrangeAcknowledgedButUncompacted(): { writer: MirrorSnapshotStore; acknowledgedSeq: number } {
    const writer = new MirrorSnapshotStore(createDemoDataset(), dir);
    persistMirrorSnapshot(dir, writer.snapshot(), SCOPE);
    payCloseout(writer, UNRELATED_SESSION_ID);
    const pending = readOutboxRecords(dir);
    expect(pending.length, "fixture sanity: a drained record and a survivor").toBeGreaterThan(1);
    const acknowledgedSeq = pending[0]!.seq;
    // The drain advances the high-water mark first and compacts afterwards, so this is the state
    // every reader can observe between those two steps.
    writeSyncState(dir, { ...readSyncState(dir), lastPushedSeq: acknowledgedSeq });
    return { writer, acknowledgedSeq };
  }

  it("re-reads after a compaction and an append that leave size and change times unchanged", async () => {
    const { writer } = arrangeAcknowledgedButUncompacted();
    const segment = onlySegmentPath();
    const subject = reader();
    const before = await subject.readSessionCloseoutSignals(SESSION_SCOPE);
    expect(before.satisfiedMarkerPresent).toBe(false);
    const memoized = statSync(segment, { bigint: true });

    // The drain compacts the acknowledged record away and a peer journals this session's paid
    // closeout into the same segment, with the high-water mark unchanged throughout.
    compactOutboxThroughHighWater(dir);
    payCloseout(writer, SESSION_ID);
    expect(onlySegmentPath()).toBe(segment);

    // Model the coarse inode clock deterministically: the shrink and the append cancelled out in
    // size and landed in the tick that stamped the memoized state, so only the file's node
    // identity can still tell the two bodies apart.
    const fs = require("node:fs") as { statSync: (...args: unknown[]) => unknown };
    const original = fs.statSync;
    fs.statSync = function patched(this: unknown, ...args: unknown[]) {
      const stat = original.apply(this, args);
      const wantsBigint = typeof args[1] === "object" && args[1] !== null && (args[1] as { bigint?: boolean }).bigint === true;
      if (args[0] !== segment || !wantsBigint) return stat;
      const racy = stat as BigIntStats;
      racy.size = memoized.size;
      racy.mtimeNs = memoized.mtimeNs;
      racy.ctimeNs = memoized.ctimeNs;
      return racy;
    };
    syncBuiltinESMExports();
    let after: Awaited<ReturnType<MirrorSnapshotStore["readSessionCloseoutSignals"]>>;
    try {
      after = await subject.readSessionCloseoutSignals(SESSION_SCOPE);
    } finally {
      fs.statSync = original;
      syncBuiltinESMExports();
    }

    expect(after.satisfiedMarkerPresent, "the appended closeout must not hide behind the earlier parse").toBe(true);
    expect(after).toEqual(await reader().readSessionCloseoutSignals(SESSION_SCOPE));
  });

  it("publishes a compacted segment under a new inode and leaves an untouched one in place", () => {
    const { acknowledgedSeq } = arrangeAcknowledgedButUncompacted();
    const segment = onlySegmentPath();
    const before = statSync(segment, { bigint: true });
    const survivors = readOutboxRecords(dir, acknowledgedSeq).map((record) => record.seq);

    compactOutboxThroughHighWater(dir);

    const compacted = statSync(segment, { bigint: true });
    expect(compacted.ino).not.toBe(before.ino);
    expect(compacted.size).toBeLessThan(before.size);
    expect(readOutboxRecords(dir).map((record) => record.seq)).toEqual(survivors);
    expect(readdirSync(join(dir, "outbox.segments")), "no staging file is left beside the segment").toEqual([segment.split(/[\\/]/).pop()]);

    // Nothing more is acknowledged: a second pass has nothing to drop and replaces nothing.
    compactOutboxThroughHighWater(dir);
    expect(statSync(segment, { bigint: true }).ino).toBe(compacted.ino);
  });

  it("publishes a compacted legacy outbox under a new inode and leaves an unchanged one in place", () => {
    const { acknowledgedSeq } = arrangeAcknowledgedButUncompacted();
    const legacy = join(dir, "outbox.jsonl");
    // The pre-segment layout: the same journaled lines in the single legacy file.
    renameSync(onlySegmentPath(), legacy);
    const before = statSync(legacy, { bigint: true });
    const survivors = readOutboxRecords(dir, acknowledgedSeq).map((record) => record.seq);
    expect(survivors.length).toBeGreaterThan(0);

    compactOutboxThroughHighWater(dir);

    const compacted = statSync(legacy, { bigint: true });
    expect(compacted.ino).not.toBe(before.ino);
    expect(compacted.size).toBeLessThan(before.size);
    expect(readOutboxRecords(dir).map((record) => record.seq)).toEqual(survivors);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    compactOutboxThroughHighWater(dir);
    expect(statSync(legacy, { bigint: true }).ino).toBe(compacted.ino);
  });

  it("answers like a cold reader after a peer publication between the two reads", async () => {
    arrangePendingBacklog();
    const subject = reader();
    const twin = reader();
    subject.readSessionCloseoutOverlay(SESSION_SCOPE);

    persistMirrorSnapshot(dir, paidCloseoutDataset(SESSION_ID), SCOPE);

    expect(await subject.readSessionCloseoutSignals(SESSION_SCOPE)).toEqual(await twin.readSessionCloseoutSignals(SESSION_SCOPE));
    expect(subject.readSessionCloseoutOverlay(SESSION_SCOPE)).toEqual(twin.readSessionCloseoutOverlay(SESSION_SCOPE));
  });

  it("keys the parse per store and per directory: a second store pays its own first read", async () => {
    arrangePendingBacklog();
    const first = reader();
    first.readSessionCloseoutOverlay(SESSION_SCOPE);
    const second = await countOutboxReads(() => reader().readSessionCloseoutOverlay(SESSION_SCOPE));
    expect(second.reads).toBeGreaterThan(0);
  });
});
