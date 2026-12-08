import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpRoots: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock("node:fs");
  vi.resetModules();
  while (tmpRoots.length) rmSync(tmpRoots.pop()!, { recursive: true, force: true });
});

describe("appendOutboxRecord — O(1) append I/O", () => {
  it("does not full-read existing outbox segments when the seq sidecar is present", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-outbox-append-io-"));
    tmpRoots.push(dir);
    const segmentsDir = join(dir, "outbox.segments");
    const segmentFile = "00000000000000000001.jsonl";
    const segmentPath = join(segmentsDir, segmentFile);
    mkdirSync(segmentsDir, { recursive: true });
    writeFileSync(
      segmentPath,
      `${JSON.stringify({
        schemaVersion: 2,
        seq: 1,
        operationId: "op_existing",
        key: "op_existing",
        method: "appendReceipt",
        args: [],
        createdAt: "2026-06-22T00:00:00.000Z"
      })}\n`
    );
    writeFileSync(join(dir, "outbox.seq.json"), JSON.stringify({
      schemaVersion: 2,
      nextSeq: 2,
      committedSeq: 1,
      activeSegment: segmentFile
    }));

    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const readFileSyncSpy = vi.fn(actualFs.readFileSync);
    vi.doMock("node:fs", () => ({
      ...actualFs,
      readFileSync: readFileSyncSpy
    }));
    const { appendOutboxRecord } = await import("../src/store/mirror.js");
    readFileSyncSpy.mockClear();

    const queued = appendOutboxRecord(dir, "appendReceipt", [{ id: "receipt_append_io" }]);

    expect(queued.seq).toBe(2);
    expect(readFileSyncSpy.mock.calls.map(([path]) => String(path)).filter((path) => path.endsWith(".jsonl"))).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, "outbox.seq.json"), "utf8"))).toMatchObject({ nextSeq: 3, committedSeq: 2 });
    expect(readFileSync(segmentPath, "utf8")).toContain("\"seq\":2");
  });
});


describe("compactOutboxThroughHighWater", () => {
  it.each([
    { throughSeq: 1, readSegments: [0], pendingSeqs: [2, 3, 4, 5, 6] },
    { throughSeq: 2, readSegments: [0], pendingSeqs: [3, 4, 5, 6] },
    { throughSeq: 3, readSegments: [0, 1], pendingSeqs: [4, 5, 6] }
  ])("compaction skips segments entirely above the high-water mark $throughSeq", async ({ throughSeq, readSegments, pendingSeqs }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
    const dir = mkdtempSync(join(tmpdir(), "serai-outbox-compact-io-"));
    tmpRoots.push(dir);
    const segmentsDir = join(dir, "outbox.segments");
    mkdirSync(segmentsDir);
    const paths = [1, 3, 5].map((start) => join(segmentsDir, `${String(start).padStart(20, "0")}.jsonl`));
    const contents = paths.map((_, index) => [index * 2 + 1, index * 2 + 2].map((seq) => JSON.stringify({
      schemaVersion: 2, seq, operationId: `op_${seq}`, key: `op_${seq}`,
      method: "appendReceipt", args: [], createdAt: "2026-10-02T00:00:00.000Z"
    })).join("\n") + "\n");
    paths.forEach((path, index) => writeFileSync(path, contents[index]!));
    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const reads = vi.fn(actualFs.readFileSync);
    vi.doMock("node:fs", () => ({ ...actualFs, readFileSync: reads }));
    const { compactOutboxThroughHighWater, writeSyncState, readOutboxRecords } = await import("../src/store/mirror.js");
    writeSyncState(dir, { schemaVersion: 1, lastPushedSeq: throughSeq, pushedKeys: [] });
    reads.mockClear();
    compactOutboxThroughHighWater(dir);
    expect(reads.mock.calls.map(([path]) => String(path)).filter((path) => path.endsWith(".jsonl"))).toEqual(readSegments.map((index) => paths[index]));
    if (throughSeq === 1) expect(readFileSync(paths[0]!, "utf8")).toBe(contents[0]!.split("\n")[1] + "\n");
    else expect(existsSync(paths[0]!)).toBe(false);
    expect(readFileSync(paths[1]!, "utf8")).toBe(throughSeq === 3 ? contents[1]!.split("\n")[1] + "\n" : contents[1]);
    expect(readFileSync(paths[2]!, "utf8")).toBe(contents[2]);
    expect(readOutboxRecords(dir).map((record) => record.seq)).toEqual(pendingSeqs);
  });
});

describe("MirrorSnapshotStore.appendSkillForgeObservation", () => {
  it.each(["PostToolUse", "UserPromptSubmit", "Stop", "PreCompact"] as const)(
    "journals only the persisted embedding group for %s and returns the original observation",
    async (eventName) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
      const { createDemoDataset } = await import("../src/fixtures.js");
      const { MirrorSnapshotStore, readOutboxRecords } = await import("../src/store/mirror.js");
      const dir = mkdtempSync(join(tmpdir(), "serai-outbox-embedding-"));
      tmpRoots.push(dir);
      const base = createDemoDataset().skillForgeObservations[0];
      if (!base) throw new Error("Demo dataset must include a Skill Forge observation.");
      const observation = {
        ...base, eventName,
        workflowFingerprint: "a".repeat(64), sourceReceiptIds: [],
        embedding: Array.from({ length: 1_536 }, (_, index) => Math.sin(index)),
        embeddingProvenance: { provider: "fixture", model: "fixture", inputVersion: "fixture", dims: 1_536 },
        mintInputHash: "b".repeat(64)
      };
      const store = new MirrorSnapshotStore(createDemoDataset(), dir);
      expect(store.appendSkillForgeObservation(observation)).toBe(observation);
      const records = readOutboxRecords(dir);
      expect(records).toHaveLength(1);
      expect(records[0]?.method).toBe("appendSkillForgeObservation");
      const { embedding, embeddingProvenance, mintInputHash, ...withoutEmbedding } = observation;
      expect(records[0]?.args).toEqual([eventName === "PostToolUse" ? withoutEmbedding : observation]);
      expect(observation.embedding).toBe(embedding);
      expect(observation.embeddingProvenance).toBe(embeddingProvenance);
      expect(observation.mintInputHash).toBe(mintInputHash);
    }
  );
});
