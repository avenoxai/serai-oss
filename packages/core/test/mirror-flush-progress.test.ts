import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createReceipt } from "../src/receipt.js";
import {
  appendOutboxRecord,
  createEmptyDataset,
  drainOutbox,
  InMemoryHubStore,
  readOutboxRecords,
  readSyncState
} from "../src/store.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-mirror-flush-progress-"));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe("mirror deferred-flush progress", () => {
  it("retains a deadline-safe prefix and advances monotonically across later drains", async () => {
    vi.useFakeTimers();
    const receipts = Array.from({ length: 12 }, (_, index) =>
      createReceipt({
        ...SCOPE,
        sessionId: `sess_flush_progress_${index}`,
        toolName: `hub.flush-progress.${index}`,
        riskLevel: "write",
        status: "planned",
        input: { index }
      })
    );
    for (const receipt of receipts) appendOutboxRecord(dir, "appendReceipt", [receipt]);

    class ThroughputBoundStore extends InMemoryHubStore {
      pendingSinceFlush = 0;

      override appendReceipt(receipt: Parameters<InMemoryHubStore["appendReceipt"]>[0]) {
        this.pendingSinceFlush += 1;
        return super.appendReceipt(receipt);
      }

      takePending(): number {
        const pending = this.pendingSinceFlush;
        this.pendingSinceFlush = 0;
        return pending;
      }
    }

    const target = new ThroughputBoundStore(createEmptyDataset());
    let rejectOversizedBootstrap = true;
    const flush = async (signal: AbortSignal) => {
      const pending = target.takePending();
      if (!rejectOversizedBootstrap || pending <= 3) return;
      rejectOversizedBootstrap = false;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 90_001);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(signal.reason);
        }, { once: true });
      });
    };

    // The first six-record batch exceeds one deadline's worth of throughput and
    // establishes an adaptive three-record ceiling without advancing the HWM.
    const oversizedPromise = drainOutbox(dir, target, flush, {
      maxRecordsPerFlush: 6,
      maxRecordsPerDrain: 6,
      flushTimeoutMs: 90_000
    });
    await vi.advanceTimersByTimeAsync(90_000);
    const oversized = await oversizedPromise;
    expect(oversized).toMatchObject({ deferred: true, lastSeq: 0, pushed: 0 });
    expect(readSyncState(dir).outboxDrain).toMatchObject({
      classification: "flush-deferred",
      ackedSeq: 0,
      flushBatchSize: 3
    });

    const highWaterMarks: number[] = [];
    const flushBatchSizes: Array<number | undefined> = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const drained = await drainOutbox(dir, target, flush, {
        maxRecordsPerFlush: 6,
        maxRecordsPerDrain: 4
      });
      highWaterMarks.push(drained.lastSeq);
      expect(drained.deferred).toBe(false);
      flushBatchSizes.push(readSyncState(dir).outboxDrain?.flushBatchSize);
    }

    expect(highWaterMarks).toEqual([4, 8, 12]);
    // Any healthy drain grows immediately, even while backlog remains. The configured
    // cap is reached on the first recovery and is never exceeded on later drains.
    expect(flushBatchSizes).toEqual([6, 6, 6]);
    expect(readOutboxRecords(dir)).toEqual([]);
    expect(target.snapshot().receipts.map((receipt) => receipt.id)).toEqual(receipts.map((receipt) => receipt.id));
  });
});
