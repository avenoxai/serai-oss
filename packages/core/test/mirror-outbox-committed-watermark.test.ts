import { afterEach, describe, expect, it, vi } from "vitest";
import * as realFs from "node:fs";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failCommitWatermark = false;
let sidecarReplacements = 0;
let segmentReads = 0;

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    readFileSync: ((path: realFs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(path).endsWith(".jsonl")) segmentReads += 1;
      return (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof realFs.readFileSync,
    renameSync: (oldPath: realFs.PathLike, newPath: realFs.PathLike) => {
      if (failCommitWatermark && String(newPath).endsWith("outbox.seq.json")) {
        sidecarReplacements += 1;
        if (sidecarReplacements === 2) throw new Error("simulated crash before committed watermark");
      }
      return actual.renameSync(oldPath, newPath);
    }
  };
});

const { appendOutboxRecord, drainOutbox, outboxPendingDepth, readOutboxRecords } = await import("../src/store/mirror.js");
const { createDemoDataset } = await import("../src/fixtures.js");
const { createReceipt } = await import("../src/receipt.js");
const { InMemoryHubStore } = await import("../src/store.js");

const SEGMENT = "00000000000000000001.jsonl";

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

function crashBeforeCommittedWatermark(target: string, receipt: ReturnType<typeof demoReceipt>): void {
  failCommitWatermark = true;
  expect(() => appendOutboxRecord(target, "appendReceipt", [receipt]))
    .toThrow("simulated crash before committed watermark");
  failCommitWatermark = false;
}

let dir: string | undefined;

afterEach(() => {
  failCommitWatermark = false;
  sidecarReplacements = 0;
  segmentReads = 0;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("outbox committed-watermark crash recovery", () => {
  it("counts a crash-durable main outbox record when its commit watermark write did not land", () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "serai-outbox-watermark-")));
    failCommitWatermark = true;

    expect(() => appendOutboxRecord(dir!, "appendReceipt", [{ id: "receipt-after-reservation" }]))
      .toThrow("simulated crash before committed watermark");

    const records = readOutboxRecords(dir!);
    const sidecar = JSON.parse(readFileSync(join(dir!, "outbox.seq.json"), "utf8")) as {
      nextSeq: number;
      committedSeq: number;
    };
    expect(records.map(({ seq }) => seq)).toEqual([1]);
    expect(sidecar).toMatchObject({ nextSeq: 2, committedSeq: 0 });
    expect(outboxPendingDepth(dir!)).toBe(records.length);
  });

  it("keeps the steady-state estimate free of segment reads", () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "serai-outbox-watermark-steady-")));
    appendOutboxRecord(dir, "appendReceipt", [demoReceipt("hub.watermark_steady_a")]);
    appendOutboxRecord(dir, "appendReceipt", [demoReceipt("hub.watermark_steady_b")]);
    segmentReads = 0;

    // No reservation is outstanding (nextSeq - 1 === committedSeq), so the hook-path estimate
    // must stay the sidecar subtraction it was before the crash-window recovery existed.
    expect(outboxPendingDepth(dir)).toBe(2);
    expect(segmentReads).toBe(0);
  });

  it("delivers the crash-durable record exactly once and then reports an empty queue", async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "serai-outbox-watermark-drain-")));
    const committed = demoReceipt("hub.watermark_committed");
    const crashed = demoReceipt("hub.watermark_crashed");
    appendOutboxRecord(dir, "appendReceipt", [committed]);
    sidecarReplacements = 0;
    crashBeforeCommittedWatermark(dir, crashed);
    expect(outboxPendingDepth(dir)).toBe(2);

    const target = new InMemoryHubStore(createDemoDataset());
    const first = await drainOutbox(dir, target);
    const delivered = () => target.snapshot().receipts
      .filter((receipt) => receipt.id === committed.id || receipt.id === crashed.id)
      .map((receipt) => receipt.id);

    expect(first).toMatchObject({ pushed: 2, deferred: false, errors: [] });
    expect(delivered()).toEqual([committed.id, crashed.id]);
    expect(outboxPendingDepth(dir)).toBe(0);

    const second = await drainOutbox(dir, target);
    expect(second).toMatchObject({ pushed: 0, errors: [] });
    expect(delivered()).toEqual([committed.id, crashed.id]);
    expect(outboxPendingDepth(dir)).toBe(0);
  });

  it("does not count a torn body or a foreign future sequence as pending work", () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "serai-outbox-watermark-torn-")));
    const segmentsDir = join(dir, "outbox.segments");
    mkdirSync(segmentsDir, { recursive: true });
    // Reservation landed (nextSeq 2) and the process died mid-body: the line is not a record.
    writeFileSync(join(dir, "outbox.seq.json"), JSON.stringify({
      schemaVersion: 2, nextSeq: 2, committedSeq: 0, activeSegment: SEGMENT
    }));
    writeFileSync(join(segmentsDir, SEGMENT), '{"schemaVersion":2,"seq":1,"operationId":"op_torn","key":"op_to');
    expect(outboxPendingDepth(dir)).toBe(0);

    // A complete record claiming a sequence this sidecar never reserved is clamped to the
    // reserved range instead of inflating the depth to its claimed value.
    rmSync(join(segmentsDir, SEGMENT));
    appendFileSync(join(segmentsDir, SEGMENT), `${JSON.stringify({
      schemaVersion: 2, seq: 99, operationId: "op_foreign", key: "op_foreign",
      method: "appendReceipt", args: [], createdAt: "2026-10-05T00:00:00.000Z"
    })}\n`);
    expect(outboxPendingDepth(dir)).toBe(1);
  });
});
