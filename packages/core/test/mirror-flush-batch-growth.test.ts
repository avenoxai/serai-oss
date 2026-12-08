import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createReceipt } from "../src/receipt.js";
import {
  appendOutboxRecord,
  createEmptyDataset,
  drainOutbox,
  InMemoryHubStore,
  readSyncState,
  writeSyncState
} from "../src/store.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-mirror-flush-growth-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function seedReceipts(count: number): void {
  for (let index = 0; index < count; index += 1) {
    appendOutboxRecord(dir, "appendReceipt", [createReceipt({
      ...SCOPE,
      sessionId: `sess_batch_growth_${index}`,
      toolName: `hub.batch-growth.${index}`,
      riskLevel: "write",
      status: "planned",
      input: { index }
    })]);
  }
}

function seedAdaptiveState(flushBatchSize: number, consecutiveSuccesses: number): void {
  const timestamp = "2026-08-27T20:00:00.000Z";
  writeSyncState(dir, {
    schemaVersion: 1,
    lastPushedSeq: 0,
    pushedKeys: [],
    outboxDrain: {
      attemptedAt: timestamp,
      completedAt: timestamp,
      classification: "success",
      ackedSeq: 0,
      pushed: 0,
      skipped: 0,
      pendingBefore: 500,
      pendingAfter: 500,
      dlqBefore: 0,
      dlqAfter: 0,
      flushBatchSize,
      consecutiveSuccesses,
      errors: []
    }
  });
}

class BatchCountingStore extends InMemoryHubStore {
  pendingSinceFlush = 0;
  batches: number[] = [];

  override appendReceipt(receipt: Parameters<InMemoryHubStore["appendReceipt"]>[0]) {
    this.pendingSinceFlush += 1;
    return super.appendReceipt(receipt);
  }

  flushBatch(): void {
    this.batches.push(this.pendingSinceFlush);
    this.pendingSinceFlush = 0;
  }
}

describe("mirror adaptive flush batch growth", () => {
  it("reaches the cap under a deep healthy backlog without requiring pendingAfter zero", async () => {
    const cap = 48;
    const maxCycles = Math.ceil(Math.log2(cap / 3)) + 1;
    seedReceipts(500);
    seedAdaptiveState(3, 0);
    const target = new BatchCountingStore(createEmptyDataset());
    const sizes: number[] = [];
    const pending: number[] = [];

    for (let cycle = 0; cycle < maxCycles; cycle += 1) {
      const drained = await drainOutbox(dir, target, async () => target.flushBatch(), {
        maxRecordsPerFlush: cap,
        maxRecordsPerDrain: 1
      });
      expect(drained.deferred).toBe(false);
      const diagnostics = readSyncState(dir).outboxDrain!;
      sizes.push(diagnostics.flushBatchSize!);
      pending.push(diagnostics.pendingAfter!);
      if (diagnostics.flushBatchSize === cap) break;
    }

    expect(sizes.at(-1)).toBe(cap);
    expect(sizes.every((size) => size <= cap)).toBe(true);
    expect(pending.every((count) => count > 0)).toBe(true);
  });

  it("halves the active batch after a retryable flush failure", async () => {
    seedReceipts(8);
    seedAdaptiveState(8, 0);
    const target = new BatchCountingStore(createEmptyDataset());

    const failed = await drainOutbox(dir, target, async () => {
      target.flushBatch();
      throw new Error("temporary network reset");
    }, { maxRecordsPerFlush: 16, maxRecordsPerDrain: 8 });

    expect(failed.deferred).toBe(true);
    expect(readSyncState(dir).outboxDrain).toMatchObject({
      classification: "flush-deferred",
      flushBatchSize: 4,
      consecutiveSuccesses: 0
    });
  });

  it("supersedes a persisted floor after three consecutive successes", async () => {
    seedReceipts(12);
    seedAdaptiveState(3, 3);
    const target = new BatchCountingStore(createEmptyDataset());

    await drainOutbox(dir, target, async () => target.flushBatch(), {
      maxRecordsPerFlush: 12,
      maxRecordsPerDrain: 12
    });

    expect(target.batches).toEqual([12]);
    expect(readSyncState(dir).outboxDrain).toMatchObject({
      flushBatchSize: 12,
      consecutiveSuccesses: 4
    });
  });
});
