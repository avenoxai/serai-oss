import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as fs from "node:fs";

const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
const realFsyncSync = actualFs.fsyncSync;
const realRenameSync = actualFs.renameSync;

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    default: actual,
    fsyncSync: vi.fn(actual.fsyncSync),
    renameSync: vi.fn(actual.renameSync)
  };
});

// The shared setup file has already loaded `file-lock.ts` (which owns the directory flush) against
// the real `node:fs`. Reset the registry so every store module below binds the mocked one.
vi.resetModules();
const { appendOutboxRecord, compactOutboxThroughHighWater, writeSyncState, readSyncState } =
  await import("../src/store/mirror.js");
const { appendFailureSearchOutboxRecord, readFailureSearchOutboxRecords, drainFailureSearchOutbox } =
  await import("../src/store/mirror-failure-search-outbox.js");
const { directoryFsyncSupported } = await import("../src/store/file-lock.js");

const FAILURE_INPUT = {
  workspaceId: "ws",
  projectId: "prj",
  actorId: "act",
  surface: "codex",
  toolName: "hub_x",
  task: "t"
} as const;

// One durable publication = flush the staged file, rename it into place, then (where the
// platform allows it) flush the directory entry.
const FSYNCS_PER_PUBLICATION = directoryFsyncSupported() ? 2 : 1;

function stagingFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.endsWith(".tmp"));
}

/** Call order of the rename that published `fileName`, and of every flush around it. */
function publicationOrder(fileName: string): { rename: number; fsyncs: number[] } {
  const renameMock = vi.mocked(fs.renameSync).mock;
  const index = renameMock.calls.findIndex(([, to]) => String(to).endsWith(fileName));
  expect(index).toBeGreaterThanOrEqual(0);
  return {
    rename: renameMock.invocationCallOrder[index]!,
    fsyncs: [...vi.mocked(fs.fsyncSync).mock.invocationCallOrder]
  };
}

describe("mirror sidecar durability", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "serai-mirror-durability-"));
    vi.mocked(fs.fsyncSync).mockClear();
    vi.mocked(fs.renameSync).mockClear();
  });
  afterEach(() => {
    vi.mocked(fs.fsyncSync).mockReset();
    vi.mocked(fs.fsyncSync).mockImplementation(realFsyncSync);
    vi.mocked(fs.renameSync).mockReset();
    vi.mocked(fs.renameSync).mockImplementation(realRenameSync);
    rmSync(dir, { recursive: true, force: true });
  });

  describe("writeSyncState", () => {
    it("flushes the staged bytes before the rename publishes them, then the directory entry", () => {
      writeSyncState(dir, { ...readSyncState(dir), lastPushedSeq: 7 });

      const order = publicationOrder("sync.state.json");
      expect(order.fsyncs).toHaveLength(FSYNCS_PER_PUBLICATION);
      // The data flush is on the staged descriptor, strictly before the rename.
      expect(order.fsyncs[0]!).toBeLessThan(order.rename);
      if (directoryFsyncSupported()) expect(order.fsyncs[1]!).toBeGreaterThan(order.rename);
      expect(readSyncState(dir).lastPushedSeq).toBe(7);
      expect(stagingFiles(dir)).toEqual([]);
    });

    it("reports a flush failure, publishes nothing, and removes its staging file", () => {
      writeSyncState(dir, { ...readSyncState(dir), lastPushedSeq: 2 });
      vi.mocked(fs.renameSync).mockClear();
      vi.mocked(fs.fsyncSync).mockImplementationOnce(() => {
        throw new Error("injected sidecar sync failure");
      });

      expect(() => writeSyncState(dir, { ...readSyncState(dir), lastPushedSeq: 3 })).toThrow(
        /injected sidecar sync failure/
      );

      // The unflushed bytes never replaced the previous durable state.
      expect(vi.mocked(fs.renameSync)).not.toHaveBeenCalled();
      expect(readSyncState(dir).lastPushedSeq).toBe(2);
      expect(stagingFiles(dir)).toEqual([]);
    });

    it("removes its staging file when the publishing rename fails", () => {
      vi.mocked(fs.renameSync).mockImplementationOnce(() => {
        throw new Error("injected sidecar rename failure");
      });

      expect(() => writeSyncState(dir, { ...readSyncState(dir), lastPushedSeq: 4 })).toThrow(
        /injected sidecar rename failure/
      );

      expect(existsSync(join(dir, "sync.state.json"))).toBe(false);
      expect(stagingFiles(dir)).toEqual([]);
    });

    it.skipIf(!directoryFsyncSupported())(
      "surfaces a directory flush failure instead of swallowing it",
      () => {
        vi.mocked(fs.fsyncSync)
          .mockImplementationOnce(realFsyncSync)
          .mockImplementationOnce(() => {
            throw Object.assign(new Error("injected directory sync failure"), { code: "EINVAL" });
          });

        expect(() => writeSyncState(dir, { ...readSyncState(dir), lastPushedSeq: 5 })).toThrow(
          /injected directory sync failure/
        );

        // The rename already landed, so the new state is visible; only its durability is unproven.
        expect(readSyncState(dir).lastPushedSeq).toBe(5);
        expect(stagingFiles(dir)).toEqual([]);
      }
    );

    it("never touches a crashed writer's leftover at the old pid-only staging name", () => {
      // The previous writer staged on `<file>.<pid>.tmp` with a truncating open, so a process
      // that reused the pid overwrote this file and then renamed it away.
      const orphanName = `sync.state.json.${process.pid}.tmp`;
      const orphan = join(dir, orphanName);
      writeFileSync(orphan, '{"orphan":true}');

      writeSyncState(dir, { ...readSyncState(dir), lastPushedSeq: 1 });

      expect(stagingFiles(dir)).toEqual([orphanName]);
      expect(readFileSync(orphan, "utf8")).toBe('{"orphan":true}');
      expect(readSyncState(dir).lastPushedSeq).toBe(1);
    });

    it.skipIf(process.platform === "win32")("publishes the sidecar owner-only", () => {
      writeSyncState(dir, { ...readSyncState(dir), lastPushedSeq: 1 });
      expect(statSync(join(dir, "sync.state.json")).mode & 0o777).toBe(0o600);
    });
  });

  describe("appendOutboxRecord", () => {
    const seqFile = "outbox.seq.json";

    it("pays for no flush on the per-append sequence publications", () => {
      const a = appendOutboxRecord(dir, "appendReceipt", [{ n: 1 }]);

      expect(a.seq).toBe(1);
      // Hot-path ratchet: this runs on every mirrored store write, and its sidecar is re-derived
      // from sync state and the body when lost. A flush appearing here is a latency regression.
      expect(vi.mocked(fs.fsyncSync)).not.toHaveBeenCalled();
      // Reservation and commit are still two atomic publications of the sidecar.
      const published = vi.mocked(fs.renameSync).mock.calls.filter(([, to]) => String(to).endsWith(seqFile));
      expect(published).toHaveLength(2);
      expect(JSON.parse(readFileSync(join(dir, seqFile), "utf8"))).toMatchObject({ nextSeq: 2, committedSeq: 1 });
      expect(stagingFiles(dir)).toEqual([]);
    });

    it.skipIf(process.platform === "win32")("publishes the per-append sidecar owner-only", () => {
      appendOutboxRecord(dir, "appendReceipt", [{ n: 1 }]);
      expect(statSync(join(dir, seqFile)).mode & 0o777).toBe(0o600);
    });

    it("never touches a crashed writer's leftover at the old pid-only staging name", () => {
      const orphanName = `${seqFile}.${process.pid}.tmp`;
      writeFileSync(join(dir, orphanName), '{"orphan":true}');

      appendOutboxRecord(dir, "appendReceipt", [{ n: 1 }]);

      expect(stagingFiles(dir)).toEqual([orphanName]);
      expect(readFileSync(join(dir, orphanName), "utf8")).toBe('{"orphan":true}');
    });

    it("writes no body and leaves no staging file when the reservation cannot be published", () => {
      const first = appendOutboxRecord(dir, "appendReceipt", [{ n: 1 }]);
      vi.mocked(fs.renameSync).mockImplementationOnce(() => {
        throw new Error("injected reservation rename failure");
      });

      expect(() => appendOutboxRecord(dir, "appendReceipt", [{ n: 2 }])).toThrow(
        /injected reservation rename failure/
      );

      expect(stagingFiles(dir)).toEqual([]);
      // Nothing was reserved and nothing was written, so the sequence is handed out exactly once.
      const next = appendOutboxRecord(dir, "appendReceipt", [{ n: 3 }]);
      expect(next.seq).toBe(first.seq + 1);
    });

    it("leaves no staging file when the commit publication fails after the body landed", () => {
      appendOutboxRecord(dir, "appendReceipt", [{ n: 1 }]);
      vi.mocked(fs.renameSync)
        .mockImplementationOnce(realRenameSync)
        .mockImplementationOnce(() => {
          throw new Error("injected commit rename failure");
        });

      expect(() => appendOutboxRecord(dir, "appendReceipt", [{ n: 2 }])).toThrow(/injected commit rename failure/);

      expect(stagingFiles(dir)).toEqual([]);
      // The reservation was published, so seq 2 is spent and is not handed out again.
      expect(appendOutboxRecord(dir, "appendReceipt", [{ n: 3 }]).seq).toBe(3);
    });

    // The declared loss contract of the unflushed writer: with sync state and the body intact, a
    // lost or unreadable sequence sidecar is re-derived and no sequence is handed out twice.
    it.each([
      ["missing", (path: string) => rmSync(path)],
      ["empty (name published, content lost)", (path: string) => writeFileSync(path, "")],
      ["truncated mid-write", (path: string) => writeFileSync(path, '{"schemaVersion":')],
      ["rolled back to an older reservation shape that fails validation", (path: string) => writeFileSync(path, '{"nextSeq":0}')]
    ])("re-derives the next sequence from the body when the sidecar is %s", (_label, damage) => {
      const issued = [1, 2, 3].map((n) => appendOutboxRecord(dir, "appendReceipt", [{ n }]).seq);
      damage(join(dir, seqFile));

      const next = appendOutboxRecord(dir, "appendReceipt", [{ n: 4 }]);

      expect(issued).toEqual([1, 2, 3]);
      expect(next.seq).toBe(4);
    });

    it.each([
      ["missing", (path: string) => rmSync(path)],
      ["empty (name published, content lost)", (path: string) => writeFileSync(path, "")]
    ])(
      "re-derives the next sequence from sync state once compaction drained the body and the sidecar is %s",
      (_label, damage) => {
        const a = appendOutboxRecord(dir, "appendReceipt", [{ n: 1 }]);
        const b = appendOutboxRecord(dir, "appendReceipt", [{ n: 2 }]);
        const c = appendOutboxRecord(dir, "appendReceipt", [{ n: 3 }]);
        // Acknowledge the first two; the third stays pending in the body.
        writeSyncState(dir, { ...readSyncState(dir), lastPushedSeq: b.seq });
        compactOutboxThroughHighWater(dir);
        damage(join(dir, seqFile));

        expect(appendOutboxRecord(dir, "appendReceipt", [{ n: 4 }]).seq).toBe(c.seq + 1);

        // Fully drained body: sync state alone carries the high-water mark.
        writeSyncState(dir, { ...readSyncState(dir), lastPushedSeq: c.seq + 1 });
        compactOutboxThroughHighWater(dir);
        damage(join(dir, seqFile));
        expect(appendOutboxRecord(dir, "appendReceipt", [{ n: 5 }]).seq).toBe(c.seq + 2);
        expect(a.seq).toBe(1);
      }
    );

    it("still flushes the sequence sidecar that compaction publishes, before its rename", () => {
      const a = appendOutboxRecord(dir, "appendReceipt", [{ n: 1 }]);
      writeSyncState(dir, { ...readSyncState(dir), lastPushedSeq: a.seq });
      vi.mocked(fs.fsyncSync).mockClear();
      vi.mocked(fs.renameSync).mockClear();

      compactOutboxThroughHighWater(dir);

      const order = publicationOrder(seqFile);
      expect(order.fsyncs.some((call) => call < order.rename)).toBe(true);
      expect(appendOutboxRecord(dir, "appendReceipt", [{ n: 2 }]).seq).toBe(2);
    });
  });

  describe("appendFailureSearchOutboxRecord", () => {
    it("flushes the sequence sidecar before the rename, once per append", async () => {
      appendFailureSearchOutboxRecord(dir, FAILURE_INPUT);

      const order = publicationOrder("failure-search.outbox.seq.json");
      expect(order.fsyncs).toHaveLength(FSYNCS_PER_PUBLICATION);
      expect(order.fsyncs[0]!).toBeLessThan(order.rename);

      // Drain compacts the body, which is what makes the sidecar the only remaining record of the
      // high-water sequence: the next append must continue from it, not restart at 1.
      await drainFailureSearchOutbox(dir, async () => undefined);
      expect(readFailureSearchOutboxRecords(dir)).toEqual([]);
      expect(appendFailureSearchOutboxRecord(dir, FAILURE_INPUT).seq).toBe(2);
    });

    it("publishes no body when the reservation flush fails and burns no sequence", () => {
      appendFailureSearchOutboxRecord(dir, { ...FAILURE_INPUT, toolName: "head" });
      vi.mocked(fs.fsyncSync).mockImplementationOnce(() => {
        throw new Error("injected sidecar sync failure");
      });

      expect(() => appendFailureSearchOutboxRecord(dir, { ...FAILURE_INPUT, toolName: "lost" })).toThrow(
        /injected sidecar sync failure/
      );

      expect(readFailureSearchOutboxRecords(dir).map((record) => record.toolName)).toEqual(["head"]);
      expect(stagingFiles(dir)).toEqual([]);
      expect(appendFailureSearchOutboxRecord(dir, { ...FAILURE_INPUT, toolName: "tail" }).seq).toBe(2);
    });

    it.skipIf(!directoryFsyncSupported())(
      "burns the sequence, and never reissues it, when only the directory flush fails",
      () => {
        appendFailureSearchOutboxRecord(dir, { ...FAILURE_INPUT, toolName: "head" });
        vi.mocked(fs.fsyncSync)
          .mockImplementationOnce(realFsyncSync)
          .mockImplementationOnce(() => {
            throw new Error("injected directory sync failure");
          });

        expect(() => appendFailureSearchOutboxRecord(dir, { ...FAILURE_INPUT, toolName: "lost" })).toThrow(
          /injected directory sync failure/
        );

        // The reservation landed before the failure, so the body was never written and the gap
        // is skipped rather than handed out again.
        expect(readFailureSearchOutboxRecords(dir).map((record) => [record.seq, record.toolName])).toEqual([
          [1, "head"]
        ]);
        expect(appendFailureSearchOutboxRecord(dir, { ...FAILURE_INPUT, toolName: "tail" }).seq).toBe(3);
      }
    );
  });
});
