import {
  appendFileSync,
  createWriteStream,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendOutboxRecord,
  createEmptyDataset,
  drainOutbox,
  InMemoryHubStore,
  OUTBOX_TRIAGE_TOMBSTONE_METHOD,
  readOutboxRecords,
  writeSyncState
} from "@serai/core";
import { daemonPidfilePath } from "../src/agent-config.js";
import { printHuman } from "../src/dispatch/print-human.js";
import { handleSyncTriageCommand } from "../src/handlers/sync-triage.js";

const NOW = new Date("2026-07-11T12:00:00.000Z");
const ARCHIVE_NAME = "2026-07-11T12-00-00-000Z.dropped.jsonl.gz";
const SEGMENT_ONE = "00000000000000000001.jsonl";
const SEGMENT_FOUR = "00000000000000000004.jsonl";
const SEGMENT_SEVEN = "00000000000000000007.jsonl";

function record(seq: number, method: string, marker: string): string {
  return JSON.stringify({
    schemaVersion: 2,
    seq,
    operationId: `operation-${seq}`,
    key: `key-${seq}`,
    method,
    args: [{ marker, padding: "x".repeat(900) }],
    createdAt: "2026-07-11T11:00:00.000Z"
  });
}

interface Fixture {
  root: string;
  cacheDir: string;
  homeDir: string;
  segmentsDir: string;
  lines: {
    alreadyReceipt: string;
    alreadyHook: string;
    clusterThree: string;
    keepReceipt: string;
    torn: string;
    clusterFive: string;
    keepHook: string;
    keepObservation: string;
  };
}

function createFixture(activeSegment: string = SEGMENT_ONE, sidecarSchemaVersion: 1 | 2 = 1): Fixture {
  const root = mkdtempSync(join(tmpdir(), "serai-sync-triage-"));
  const cacheDir = join(root, "cache");
  const homeDir = join(root, "home");
  const segmentsDir = join(cacheDir, "outbox.segments");
  mkdirSync(segmentsDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  const lines = {
    alreadyReceipt: record(1, "appendReceipt", "already-receipt"),
    alreadyHook: record(2, "appendHookEvent", "already-hook"),
    clusterThree: record(3, "appendSkillForgeCluster", "cluster-three"),
    keepReceipt: record(4, "appendReceipt", "keep-receipt"),
    torn: '{"schemaVersion":2,"seq":5,"method":"appendReceipt"',
    clusterFive: record(5, "appendSkillForgeCluster", "cluster-five"),
    keepHook: record(6, "appendHookEvent", "keep-hook"),
    keepObservation: record(7, "appendSkillForgeObservation", "keep-observation")
  };
  writeFileSync(join(segmentsDir, SEGMENT_ONE), `${lines.alreadyReceipt}\n${lines.alreadyHook}\n${lines.clusterThree}\n`);
  writeFileSync(join(segmentsDir, SEGMENT_FOUR), `${lines.keepReceipt}\n${lines.torn}\n${lines.clusterFive}\n${lines.keepHook}\n`);
  writeFileSync(join(segmentsDir, SEGMENT_SEVEN), `${lines.keepObservation}\n`);
  writeFileSync(join(cacheDir, "sync.state.json"), JSON.stringify({ schemaVersion: 1, lastPushedSeq: 2, pushedKeys: [] }));
  writeFileSync(join(cacheDir, "outbox.seq.json"), JSON.stringify({
    schemaVersion: sidecarSchemaVersion,
    nextSeq: 99,
    ...(sidecarSchemaVersion === 2 ? { committedSeq: 7 } : {}),
    activeSegment
  }));
  return { root, cacheDir, homeDir, segmentsDir, lines };
}

function directoryDigest(root: string): string {
  const hash = createHash("sha256");
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      const rel = relative(root, path);
      hash.update(rel);
      if (entry.isDirectory()) visit(path);
      else hash.update(readFileSync(path));
    }
  };
  visit(root);
  return hash.digest("hex");
}

function cleanup(fixture: Fixture): void {
  rmSync(fixture.root, { recursive: true, force: true });
}

function streamMilestone(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function streamLiveness<T>(pending: Promise<T>, message: string): Promise<T> {
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        watchdog = setTimeout(() => reject(new Error(message)), 2_000);
      })
    ]);
  } finally {
    clearTimeout(watchdog);
  }
}

// Observe buffer admission while preserving every real Writable write and callback.
function observeStreamAdmissions(stream: Writable, observe: (accepted: boolean) => void): void {
  const write = stream.write;
  stream.write = ((...args: unknown[]) => {
    const accepted = Reflect.apply(write, stream, args) as boolean;
    observe(accepted);
    return accepted;
  }) as Writable["write"];
}

describe("handleSyncTriageCommand", () => {
  it("renders the operator summary instead of raw JSON in human mode", async () => {
    const fixture = createFixture();
    try {
      const result = await handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir },
        now: NOW
      });
      const lines: string[] = [];

      printHuman("cache:triage-outbox", result, (line) => lines.push(line));

      expect(lines).toEqual(result.humanLines);
      expect(lines[0]).toMatch(/^Outbox triage dry-run:/);
      expect(lines.join("\n")).not.toContain('"humanLines"');
    } finally {
      cleanup(fixture);
    }
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("scans in dry-run mode with exact counts and changes nothing on disk", async () => {
    const fixture = createFixture();
    try {
      const before = directoryDigest(fixture.root);
      const result = await handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir },
        now: NOW
      });

      expect(result).toMatchObject({
        mode: "dry-run",
        lastPushedSeq: 2,
        scanned: 8,
        kept: 4,
        keptUnparseable: 1,
        dropped: {
          total: 4,
          alreadyPushed: 2,
          byMethod: { appendSkillForgeCluster: 2 }
        },
        segments: { before: 3, after: 3, deleted: 0, plannedAfter: 3, wouldDelete: 0 }
      });
      expect(result.bytes.after).toBe(result.bytes.before);
      expect(result.bytes.projectedAfter).toBeLessThan(result.bytes.before);
      expect(result.humanLines[1]).toBe("Segments: 3 unchanged; apply would keep 3 and delete 0.");
      expect(result.archivePath).toBeUndefined();
      expect(directoryDigest(fixture.root)).toBe(before);
    } finally {
      cleanup(fixture);
    }
  });

  it("applies a streaming rewrite and preserves pending sequence continuity with tombstones", async () => {
    const fixture = createFixture();
    try {
      const result = await handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true },
        now: NOW
      });

      expect(result.mode).toBe("apply");
      expect(readdirSync(fixture.segmentsDir).sort()).toEqual([SEGMENT_ONE, SEGMENT_FOUR, SEGMENT_SEVEN]);
      expect(JSON.parse(readFileSync(join(fixture.segmentsDir, SEGMENT_ONE), "utf8"))).toMatchObject({
        seq: 3,
        method: OUTBOX_TRIAGE_TOMBSTONE_METHOD,
        args: [{ droppedMethod: "appendSkillForgeCluster" }]
      });
      const segmentFourLines = readFileSync(join(fixture.segmentsDir, SEGMENT_FOUR), "utf8").split("\n").filter(Boolean);
      expect(segmentFourLines).toHaveLength(4);
      expect(readFileSync(join(fixture.segmentsDir, SEGMENT_FOUR), "utf8")).toBe(
        `${fixture.lines.keepReceipt}\n${fixture.lines.torn}\n${JSON.stringify({
          schemaVersion: 2,
          seq: 5,
          operationId: "operation-5",
          key: "operation-5",
          method: OUTBOX_TRIAGE_TOMBSTONE_METHOD,
          args: [{ droppedMethod: "appendSkillForgeCluster" }],
          createdAt: "2026-07-11T11:00:00.000Z"
        })}\n${fixture.lines.keepHook}\n`
      );
      expect(readFileSync(join(fixture.segmentsDir, SEGMENT_SEVEN), "utf8")).toBe(`${fixture.lines.keepObservation}\n`);
      expect(JSON.parse(readFileSync(join(fixture.cacheDir, "outbox.seq.json"), "utf8"))).toEqual({
        schemaVersion: 1,
        nextSeq: 99,
        activeSegment: SEGMENT_ONE
      });
      expect(JSON.parse(readFileSync(join(fixture.cacheDir, "sync.state.json"), "utf8"))).toMatchObject({ lastPushedSeq: 2 });
      expect(result.keptUnparseable).toBe(1);
      expect(result.dropped.tombstoned).toBe(2);
    } finally {
      cleanup(fixture);
    }
  });

  it("archives exactly the dropped lines in segment order", async () => {
    const fixture = createFixture();
    try {
      const result = await handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true },
        now: NOW
      });

      // The archive name is a file name, not a wire value: the instant is spelled without `:`,
      // which NTFS reads as the alternate-data-stream separator (a raw ISO name fails ENOENT there).
      expect(result.archivePath).toBe(join(fixture.cacheDir, "outbox.archive", ARCHIVE_NAME));
      expect(readdirSync(join(fixture.cacheDir, "outbox.archive"))).toEqual([ARCHIVE_NAME]);
      const archived = gunzipSync(readFileSync(result.archivePath!)).toString("utf8");
      expect(archived).toBe(
        `${fixture.lines.alreadyReceipt}\n${fixture.lines.alreadyHook}\n${fixture.lines.clusterThree}\n${fixture.lines.clusterFive}\n`
      );
    } finally {
      cleanup(fixture);
    }
  });

  it.each([
    ["an instant with milliseconds", new Date("2026-07-11T12:00:00.000Z"), "2026-07-11T12-00-00-000Z.dropped.jsonl.gz"],
    ["the last millisecond of a year", new Date("2026-12-31T23:59:59.999Z"), "2026-12-31T23-59-59-999Z.dropped.jsonl.gz"]
  ])("names the archive for %s with no character Windows reserves in a file name", async (_label, now, expected) => {
    const fixture = createFixture();
    try {
      const result = await handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true },
        now
      });

      const name = basename(result.archivePath!);
      expect(name).toBe(expected);
      expect(name).not.toMatch(/[<>:"/\\|?*\u0000-\u001f]/);
      expect(name).not.toMatch(/[ .]$/);
      // Still the same instant, and still sortable by name in time order.
      const stamp = name.slice(0, -".dropped.jsonl.gz".length);
      expect(stamp.replace(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3}Z)$/, "$1:$2:$3.$4")).toBe(now.toISOString());
    } finally {
      cleanup(fixture);
    }
  });

  it("refuses to overwrite an archive already holding this instant's name and changes nothing", async () => {
    const fixture = createFixture();
    const archiveDir = join(fixture.cacheDir, "outbox.archive");
    const existing = join(archiveDir, ARCHIVE_NAME);
    try {
      mkdirSync(archiveDir, { recursive: true });
      writeFileSync(existing, "existing archive");
      const before = directoryDigest(fixture.root);

      await expect(handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true },
        now: NOW
      })).rejects.toThrow(`Refusing to overwrite an existing outbox triage archive: ${existing}`);

      expect(readFileSync(existing, "utf8")).toBe("existing archive");
      expect(directoryDigest(fixture.root)).toBe(before);
    } finally {
      cleanup(fixture);
    }
  });

  it("triages the legacy outbox before segmented files without losing malformed evidence", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-sync-triage-legacy-"));
    const cacheDir = join(root, "cache");
    const homeDir = join(root, "home");
    const legacyPath = join(cacheDir, "outbox.jsonl");
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    const acknowledged = record(1, "appendReceipt", "legacy-acknowledged");
    const derived = record(2, "appendSkillForgeCluster", "legacy-derived");
    const authoritative = record(3, "appendReceipt", "legacy-authoritative");
    const malformed = '{"schemaVersion":2,"seq":4,"method":"appendReceipt"';
    writeFileSync(legacyPath, `${acknowledged}\n${derived}\n${authoritative}\n${malformed}\n`);
    writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 1, pushedKeys: [] });
    try {
      const beforeBytes = statSync(legacyPath).size;
      const result = await handleSyncTriageCommand({
        flags: { cacheDir, homeDir, apply: true },
        now: NOW
      });

      expect(result).toMatchObject({
        scanned: 4,
        kept: 2,
        keptUnparseable: 1,
        dropped: { total: 2, alreadyPushed: 1, byMethod: { appendSkillForgeCluster: 1 } },
        legacy: { existsBefore: true, existsAfter: true, bytesBefore: beforeBytes },
        segments: { before: 0, after: 0, deleted: 0 }
      });
      const rewrittenLegacy = readFileSync(legacyPath, "utf8");
      const [tombstoneLine] = rewrittenLegacy.split("\n");
      expect(JSON.parse(tombstoneLine!)).toMatchObject({
        seq: 2,
        method: OUTBOX_TRIAGE_TOMBSTONE_METHOD,
        args: [{ droppedMethod: "appendSkillForgeCluster" }]
      });
      expect(rewrittenLegacy.endsWith(`${authoritative}\n${malformed}\n`)).toBe(true);
      expect(result.dropped.tombstoned).toBe(1);
      expect(result.legacy.bytesAfter).toBe(statSync(legacyPath).size);
      expect(result.bytes.after).toBe(result.legacy.bytesAfter);
      expect(gunzipSync(readFileSync(result.archivePath!)).toString("utf8")).toBe(`${acknowledged}\n${derived}\n`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rolls back a failed legacy rewrite byte-for-byte", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-sync-triage-legacy-failure-"));
    const cacheDir = join(root, "cache");
    const homeDir = join(root, "home");
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(join(cacheDir, "outbox.jsonl"), `${record(1, "appendReceipt", "legacy-keep")}\n`);
    writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 0, pushedKeys: [] });
    try {
      const before = directoryDigest(root);

      await expect(handleSyncTriageCommand({
        flags: { cacheDir, homeDir, apply: true, noArchive: true },
        now: NOW,
        createOutputStream: (path, kind) => {
          if (kind !== "legacy") return createWriteStream(path, { flags: "a" });
          return new Writable({
            write(_chunk, _encoding, callback) {
              callback(new Error("injected legacy write failure"));
            }
          });
        }
      })).rejects.toThrow(/injected legacy write failure/);

      expect(directoryDigest(root)).toBe(before);
      expect(readdirSync(cacheDir).some((file) => file.includes(".triage."))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps post-triage appends visible after replacing the cached active segment inode", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-sync-triage-append-"));
    const cacheDir = join(root, "cache");
    const homeDir = join(root, "home");
    mkdirSync(homeDir, { recursive: true });
    try {
      const dropped = appendOutboxRecord(cacheDir, "appendSkillForgeCluster", [{ marker: "drop" }]);
      const kept = appendOutboxRecord(cacheDir, "appendReceipt", [{ marker: "keep" }]);
      writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 0, pushedKeys: [] });

      await handleSyncTriageCommand({
        flags: { cacheDir, homeDir, apply: true, noArchive: true },
        now: NOW
      });
      const appended = appendOutboxRecord(cacheDir, "appendReceipt", [{ marker: "after-triage" }]);

      expect(dropped.seq).toBe(1);
      expect(readOutboxRecords(cacheDir).map((record) => record.seq)).toEqual([dropped.seq, kept.seq, appended.seq]);
      expect(readOutboxRecords(cacheDir)[0]?.method).toBe(OUTBOX_TRIAGE_TOMBSTONE_METHOD);
      expect(JSON.parse(readFileSync(join(cacheDir, "outbox.seq.json"), "utf8"))).toMatchObject({ nextSeq: 4 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lets the drain ACK an all-dropped tail through sequence tombstones", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-sync-triage-tombstone-drain-"));
    const cacheDir = join(root, "cache");
    const homeDir = join(root, "home");
    mkdirSync(homeDir, { recursive: true });
    try {
      appendOutboxRecord(cacheDir, "appendSkillForgeCluster", [{ marker: "derived-flood" }]);
      writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 0, pushedKeys: [] });

      const triaged = await handleSyncTriageCommand({
        flags: { cacheDir, homeDir, apply: true, noArchive: true },
        now: NOW
      });
      expect(triaged.dropped).toMatchObject({ total: 1, tombstoned: 1 });
      expect(readOutboxRecords(cacheDir)).toMatchObject([{ seq: 1, method: OUTBOX_TRIAGE_TOMBSTONE_METHOD }]);

      const drained = await drainOutbox(cacheDir, new InMemoryHubStore(createEmptyDataset()));
      expect(drained).toMatchObject({ pushed: 0, skipped: 1, lastSeq: 1, deferred: false });
      expect(readOutboxRecords(cacheDir)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves every original byte intact and cleans transaction files when a later segment stream fails", async () => {
    const fixture = createFixture();
    try {
      const before = directoryDigest(fixture.root);
      await expect(handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true },
        now: NOW,
        createOutputStream: (path, kind, segmentFile) => {
          if (kind === "segment" && segmentFile === SEGMENT_FOUR) {
            return new Writable({
              write(_chunk, _encoding, callback) {
                callback(new Error("injected later-segment write failure"));
              }
            });
          }
          return createWriteStream(path, { flags: "a" });
        }
      })).rejects.toThrow(/injected later-segment write failure/);

      expect(directoryDigest(fixture.root)).toBe(before);
      expect(existsSync(join(fixture.cacheDir, "outbox.archive"))).toBe(false);
      expect(readdirSync(fixture.segmentsDir).some((file) => file.includes(".triage."))).toBe(false);
    } finally {
      cleanup(fixture);
    }
  });

  it.each(["close", "callback-error", "write-throw"] as const)("rolls back a real Writable %s without waiting forever for drain", async failure => {
    vi.useRealTimers();
    const fixture = createFixture();
    try {
      const before = directoryDigest(fixture.root);
      const pending = handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true }, now: NOW,
        createOutputStream: (path, kind, segmentFile) => {
          if (kind !== "segment" || segmentFile !== SEGMENT_FOUR) return createWriteStream(path, { flags: "a" });
          return new Writable({
            highWaterMark: 1,
            write(_chunk, _encoding, callback) {
              if (failure === "write-throw") throw new Error("synchronous write failure");
              if (failure === "callback-error") queueMicrotask(() => callback(new Error("asynchronous callback failure")));
              else queueMicrotask(() => this.destroy());
            }
          });
        }
      }).then(() => "unexpected success", (error: unknown) => error);
      // Bound the assertion so a close-without-callback bug cannot leave the test
      // awaiting an unresolved write forever. This is a liveness guard, not a speed target.
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        pending,
        new Promise(resolve => { watchdog = setTimeout(() => resolve("write remained pending after close"), 2_000); })
      ]).finally(() => clearTimeout(watchdog));
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toMatch(/premature close|synchronous write failure|asynchronous callback failure/i);
      expect(directoryDigest(fixture.root)).toBe(before);
      expect(existsSync(join(fixture.cacheDir, "outbox.archive"))).toBe(false);
    } finally { cleanup(fixture); }
  });

  it("preserves all staged bytes through actual Writable backpressure", async () => {
    const fixture = createFixture();
    let drains = 0;
    try {
      const result = await handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true }, now: NOW,
        createOutputStream: path => {
          const stream = new Writable({
            highWaterMark: 1,
            write(chunk, _encoding, callback) {
              appendFileSync(path, chunk);
              queueMicrotask(callback);
            }
          });
          stream.on("drain", () => { drains++; });
          return stream;
        }
      });
      expect(drains).toBeGreaterThan(0);
      expect(readFileSync(join(fixture.segmentsDir, SEGMENT_FOUR), "utf8")).toContain(`${fixture.lines.keepReceipt}\n`);
      expect(gunzipSync(readFileSync(result.archivePath!)).toString("utf8")).toContain(`${fixture.lines.clusterFive}\n`);
      expect(result.scanned).toBe(8);
    } finally { cleanup(fixture); }
  });

  describe("accepted-write streaming contract", () => {
    it.each(["true", "false"] as const)("respects real write(%s) admission before delayed callbacks settle", async admission => {
      vi.useRealTimers();
      const fixture = createFixture();
      const firstAdmission = streamMilestone();
      const secondAdmission = streamMilestone();
      const returns: boolean[] = [];
      const drainsAtAdmission: number[] = [];
      let drains = 0;
      let releaseFirst: (() => void) | undefined;
      let output: Writable | undefined;
      const pending = handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true }, now: NOW,
        createOutputStream: (path, kind, segmentFile) => {
          if (kind !== "segment" || segmentFile !== SEGMENT_FOUR) return createWriteStream(path, { flags: "a" });
          let first = true;
          output = new Writable({
            highWaterMark: admission === "true" ? 1024 * 1024 : 1,
            write(chunk, _encoding, callback) {
              appendFileSync(path, chunk);
              if (first) {
                first = false;
                releaseFirst = () => callback();
              } else callback();
            }
          });
          output.on("drain", () => { drains++; });
          observeStreamAdmissions(output, accepted => {
            returns.push(accepted);
            drainsAtAdmission.push(drains);
            firstAdmission.resolve();
            if (returns.length === 2) secondAdmission.resolve();
          });
          return output;
        }
      }).then(result => ({ result }), (error: unknown) => ({ error }));
      try {
        await streamLiveness(firstAdmission.promise, "first output write was not admitted");
        if (admission === "true") {
          await streamLiveness(secondAdmission.promise, "accepted write waited for its callback before admitting the next chunk");
          expect(returns.length).toBeGreaterThanOrEqual(2);
          expect(returns.every(Boolean)).toBe(true);
          expect(output!.writableLength).toBeGreaterThan(Buffer.byteLength(`${fixture.lines.keepReceipt}\n`));
        } else {
          // One event-loop turn allows a wrongly unbounded reader to admit more lines.
          await new Promise<void>(resolve => setImmediate(resolve));
          expect(returns).toEqual([false]);
        }
        releaseFirst!();
        releaseFirst = undefined;
        const outcome = await streamLiveness(pending, "output did not finish after releasing its callback");
        expect(outcome).toHaveProperty("result");
        if (!("result" in outcome)) throw outcome.error;
        expect(readFileSync(join(fixture.segmentsDir, SEGMENT_FOUR), "utf8")).toBe([
          fixture.lines.keepReceipt, fixture.lines.torn,
          JSON.stringify({
            schemaVersion: 2, seq: 5, operationId: "operation-5", key: "operation-5",
            method: OUTBOX_TRIAGE_TOMBSTONE_METHOD,
            args: [{ droppedMethod: "appendSkillForgeCluster" }],
            createdAt: "2026-07-11T11:00:00.000Z"
          }),
          fixture.lines.keepHook, ""
        ].join("\n"));
        expect(readOutboxRecords(fixture.cacheDir).map(record => record.seq)).toEqual([3, 4, 5, 6, 7]);
        if (admission === "false") {
          expect(drains).toBeGreaterThan(0);
          expect(drainsAtAdmission[1]).toBeGreaterThanOrEqual(1);
        }
        expect(gunzipSync(readFileSync(outcome.result.archivePath!)).toString("utf8")).toContain(`${fixture.lines.clusterFive}\n`);
      } finally {
        releaseFirst?.();
        await streamLiveness(pending, "output cleanup did not settle");
        cleanup(fixture);
      }
    });

    it("waits for actual drain after true admission transitions to false", async () => {
      vi.useRealTimers();
      const fixture = createFixture();
      const highWaterMark = Buffer.byteLength(`${fixture.lines.keepReceipt}\n`) + 1;
      // Holding the first real callback accumulates accepted bytes: the next
      // original fixture line crosses the same stream's high-water mark.
      const secondAdmission = streamMilestone();
      const returns: boolean[] = [];
      const drainsAtAdmission: number[] = [];
      let drains = 0;
      let releaseFirst: (() => void) | undefined;
      const pending = handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true }, now: NOW,
        createOutputStream: (path, kind, segmentFile) => {
          if (kind !== "segment" || segmentFile !== SEGMENT_FOUR) return createWriteStream(path, { flags: "a" });
          let writes = 0;
          const stream = new Writable({
            highWaterMark,
            write(chunk, _encoding, callback) {
              appendFileSync(path, chunk);
              if (++writes === 1) releaseFirst = () => callback();
              else callback();
            }
          });
          stream.on("drain", () => { drains++; });
          observeStreamAdmissions(stream, accepted => {
            returns.push(accepted);
            drainsAtAdmission.push(drains);
            if (returns.length === 2) secondAdmission.resolve();
          });
          return stream;
        }
      }).then(result => ({ result }), (error: unknown) => ({ error }));
      try {
        await streamLiveness(secondAdmission.promise, "mixed-admission output did not reach its second write");
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(returns).toEqual([true, false]);
        expect(drains).toBe(0);
        releaseFirst!();
        releaseFirst = undefined;
        const outcome = await streamLiveness(pending, "mixed-admission output did not finish after drain");
        expect(outcome).toHaveProperty("result");
        if (!("result" in outcome)) throw outcome.error;
        expect(drains).toBeGreaterThan(0);
        expect(drainsAtAdmission[2]).toBeGreaterThanOrEqual(1);
        expect(readFileSync(join(fixture.segmentsDir, SEGMENT_FOUR), "utf8")).toBe([
          fixture.lines.keepReceipt, fixture.lines.torn,
          JSON.stringify({
            schemaVersion: 2, seq: 5, operationId: "operation-5", key: "operation-5",
            method: OUTBOX_TRIAGE_TOMBSTONE_METHOD,
            args: [{ droppedMethod: "appendSkillForgeCluster" }],
            createdAt: "2026-07-11T11:00:00.000Z"
          }),
          fixture.lines.keepHook, ""
        ].join("\n"));
        expect(readOutboxRecords(fixture.cacheDir).map(record => record.seq)).toEqual([3, 4, 5, 6, 7]);
        expect(gunzipSync(readFileSync(outcome.result.archivePath!)).toString("utf8")).toBe([
          fixture.lines.alreadyReceipt, fixture.lines.alreadyHook,
          fixture.lines.clusterThree, fixture.lines.clusterFive, ""
        ].join("\n"));
      } finally {
        releaseFirst?.();
        await streamLiveness(pending, "mixed-admission output cleanup did not settle");
        cleanup(fixture);
      }
    });

    it.each(["callback-error", "close"] as const)("never publishes accepted writes after delayed %s", async failure => {
      vi.useRealTimers();
      const fixture = createFixture();
      const before = directoryDigest(fixture.root);
      const secondAdmission = streamMilestone();
      let releaseFirst: ((error?: Error) => void) | undefined;
      let output: Writable | undefined;
      let admissions = 0;
      const pending = handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true }, now: NOW,
        createOutputStream: (path, kind, segmentFile) => {
          if (kind !== "segment" || segmentFile !== SEGMENT_FOUR) return createWriteStream(path, { flags: "a" });
          output = new Writable({
            highWaterMark: 1024 * 1024,
            write(chunk, _encoding, callback) {
              appendFileSync(path, chunk);
              releaseFirst = callback;
            }
          });
          observeStreamAdmissions(output, accepted => {
            expect(accepted).toBe(true);
            if (++admissions === 2) secondAdmission.resolve();
          });
          return output;
        }
      }).then(() => undefined, (error: unknown) => error);
      try {
        await streamLiveness(secondAdmission.promise, "accepted writes did not pipeline before delayed failure");
        if (failure === "callback-error") releaseFirst!(new Error("delayed accepted-write failure"));
        else output!.destroy();
        releaseFirst = undefined;
        const outcome = await streamLiveness(pending, "accepted-write failure did not settle");
        expect(outcome).toBeInstanceOf(Error);
        if (failure === "callback-error") expect((outcome as Error).message).toBe("delayed accepted-write failure");
        else expect((outcome as Error).message).toMatch(/premature close/i);
        expect(directoryDigest(fixture.root)).toBe(before);
        expect(existsSync(join(fixture.cacheDir, "outbox.archive"))).toBe(false);
      } finally {
        if (output && !output.destroyed) output.destroy();
        await streamLiveness(pending, "failed output cleanup did not settle");
        cleanup(fixture);
      }
    });

    it("waits for real output finalization before publishing accepted writes", async () => {
      vi.useRealTimers();
      const fixture = createFixture();
      const finalization = streamMilestone();
      let releaseFinal: (() => void) | undefined;
      const original = readFileSync(join(fixture.segmentsDir, SEGMENT_FOUR));
      const originalSidecar = readFileSync(join(fixture.cacheDir, "outbox.seq.json"));
      let settled = false;
      const pending = handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true }, now: NOW,
        createOutputStream: (path, kind, segmentFile) => {
          if (kind !== "segment" || segmentFile !== SEGMENT_FOUR) return createWriteStream(path, { flags: "a" });
          return new Writable({
            highWaterMark: 1024 * 1024,
            write(chunk, _encoding, callback) { appendFileSync(path, chunk); callback(); },
            final(callback) {
              releaseFinal = () => callback();
              finalization.resolve();
            }
          });
        }
      }).then(result => { settled = true; return { result }; }, (error: unknown) => { settled = true; return { error }; });
      try {
        await streamLiveness(finalization.promise, "output did not reach finalization");
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(settled).toBe(false);
        expect(readFileSync(join(fixture.segmentsDir, SEGMENT_FOUR))).toEqual(original);
        expect(readFileSync(join(fixture.cacheDir, "outbox.seq.json"))).toEqual(originalSidecar);
        expect(existsSync(join(fixture.cacheDir, "outbox.archive", ARCHIVE_NAME))).toBe(false);
        releaseFinal!();
        releaseFinal = undefined;
        const outcome = await streamLiveness(pending, "finalized output did not settle");
        expect(outcome).toHaveProperty("result");
        if (!("result" in outcome)) throw outcome.error;
        expect(gunzipSync(readFileSync(outcome.result.archivePath!)).toString("utf8")).toContain(`${fixture.lines.clusterFive}\n`);
      } finally {
        releaseFinal?.();
        await streamLiveness(pending, "finalization cleanup did not settle");
        cleanup(fixture);
      }
    });
  });

  it("keeps originals byte-identical and removes a partial gzip when archive finalization fails", async () => {
    const fixture = createFixture();
    try {
      const before = directoryDigest(fixture.root);
      await expect(handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true },
        now: NOW,
        createOutputStream: (path, kind) => {
          if (kind !== "archive") return createWriteStream(path, { flags: "a" });
          return new Writable({
            write(chunk, _encoding, callback) {
              appendFileSync(path, chunk);
              callback();
            },
            final(callback) {
              callback(new Error("injected archive finalization failure"));
            }
          });
        }
      })).rejects.toThrow(/injected archive finalization failure/);

      expect(directoryDigest(fixture.root)).toBe(before);
      expect(existsSync(join(fixture.cacheDir, "outbox.archive"))).toBe(false);
      expect(readdirSync(fixture.segmentsDir).some((file) => file.includes(".triage."))).toBe(false);
    } finally {
      cleanup(fixture);
    }
  });

  it.each(["appendReceipt", "appendHookEvent", "appendSkillForgeObservation"])(
    "rejects authoritative --dropMethods=%s without touching the queue",
    async (method) => {
      const fixture = createFixture();
      try {
        const before = directoryDigest(fixture.root);

        await expect(handleSyncTriageCommand({
          flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true, dropMethods: method },
          now: NOW
        })).rejects.toThrow(new RegExp(`Refusing to drop authoritative outbox method\\(s\\): ${method}`));

        expect(directoryDigest(fixture.root)).toBe(before);
      } finally {
        cleanup(fixture);
      }
    }
  );

  it.each(["", " , "])("rejects an empty drop-method set (%j)", async (dropMethods) => {
    const fixture = createFixture();
    try {
      await expect(handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, dropMethods },
        now: NOW
      })).rejects.toThrow(/--dropMethods must name at least one derived method/);
    } finally {
      cleanup(fixture);
    }
  });

  it("preserves non-positive sequences and blank methods as unparseable evidence", async () => {
    const fixture = createFixture();
    try {
      const invalidLines = [
        record(0, "appendSkillForgeCluster", "zero-seq"),
        record(-1, "appendSkillForgeCluster", "negative-seq"),
        record(8, "   ", "blank-method")
      ];
      const path = join(fixture.segmentsDir, SEGMENT_SEVEN);
      writeFileSync(path, `${readFileSync(path, "utf8")}${invalidLines.join("\n")}\n`);

      const result = await handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true, noArchive: true },
        now: NOW
      });

      expect(result.keptUnparseable).toBe(4);
      const rewritten = readFileSync(path, "utf8");
      for (const line of invalidLines) expect(rewritten).toContain(`${line}\n`);
    } finally {
      cleanup(fixture);
    }
  });

  it("supports --no-archive without changing the rewrite result", async () => {
    const fixture = createFixture();
    try {
      const result = await handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true, noArchive: true },
        now: NOW
      });

      expect(result.archivePath).toBeUndefined();
      expect(existsSync(join(fixture.cacheDir, "outbox.archive"))).toBe(false);
      expect(readdirSync(fixture.segmentsDir).sort()).toEqual([SEGMENT_ONE, SEGMENT_FOUR, SEGMENT_SEVEN]);
    } finally {
      cleanup(fixture);
    }
  });

  it("preserves activeSegment when that segment survives", async () => {
    const fixture = createFixture(SEGMENT_SEVEN);
    try {
      await handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true, noArchive: true },
        now: NOW
      });

      expect(JSON.parse(readFileSync(join(fixture.cacheDir, "outbox.seq.json"), "utf8"))).toEqual({
        schemaVersion: 1,
        nextSeq: 99,
        activeSegment: SEGMENT_SEVEN
      });
    } finally {
      cleanup(fixture);
    }
  });

  it("preserves a v2 sidecar version when invalidating its deleted active segment", async () => {
    const fixture = createFixture(SEGMENT_ONE, 2);
    try {
      writeSyncState(fixture.cacheDir, { schemaVersion: 1, lastPushedSeq: 3, pushedKeys: [] });
      await handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true, noArchive: true },
        now: NOW
      });

      expect(JSON.parse(readFileSync(join(fixture.cacheDir, "outbox.seq.json"), "utf8"))).toEqual({
        schemaVersion: 2,
        nextSeq: 99,
        committedSeq: 7
      });
    } finally {
      cleanup(fixture);
    }
  });

  it("refuses apply for a live daemon unless forced, while dry-run ignores it", async () => {
    const fixture = createFixture();
    try {
      const pidPath = daemonPidfilePath(fixture.homeDir);
      mkdirSync(join(fixture.homeDir, ".serai"), { recursive: true });
      writeFileSync(pidPath, JSON.stringify({ pid: process.pid, startedAt: NOW.toISOString(), heartbeatAt: NOW.toISOString() }));

      await expect(handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true },
        now: NOW
      })).rejects.toThrow(/sync daemon is live.*stop the daemon first/i);

      const dryRun = await handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir },
        now: NOW
      });
      expect(dryRun.mode).toBe("dry-run");

      const forced = await handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir, apply: true, force: true, noArchive: true },
        now: NOW
      });
      expect(forced.mode).toBe("apply");
    } finally {
      cleanup(fixture);
    }
  });

  it("handles a missing segments directory as an empty backlog", async () => {
    const fixture = createFixture();
    try {
      rmSync(fixture.segmentsDir, { recursive: true, force: true });
      const result = await handleSyncTriageCommand({
        flags: { cacheDir: fixture.cacheDir, homeDir: fixture.homeDir },
        now: NOW
      });
      expect(result).toMatchObject({
        scanned: 0,
        kept: 0,
        keptUnparseable: 0,
        dropped: { total: 0, alreadyPushed: 0, byMethod: {} },
        segments: { before: 0, after: 0, deleted: 0 },
        bytes: { before: 0, after: 0 }
      });
    } finally {
      cleanup(fixture);
    }
  });
});
