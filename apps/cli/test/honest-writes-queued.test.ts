import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEmptyDataset,
  createReceipt,
  MirrorSnapshotStore,
  readOutboxDeadLetters,
  readOutboxRecords
} from "@serai/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  executeWithHonestWrites,
  type DurableWriteState,
  type HonestWriteExecution,
  type TrackedWriteBatchSnapshot
} from "../src/dispatch/honest-writes.js";
import { printHuman } from "../src/dispatch/print-human.js";

const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "serai-honest-queued-"));
  roots.push(dir);
  return dir;
}

function receipt(metadata?: Record<string, unknown>) {
  return createReceipt({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    sessionId: "sess_queued",
    toolName: "hub.queued_test",
    riskLevel: "write",
    status: "planned",
    input: { fixture: true },
    ...(metadata ? { metadata } : {})
  });
}

function tracked(outcome: "succeeded" | "failed"): TrackedWriteBatchSnapshot {
  return { outcomes: [{ sequence: 1, outcome }] };
}

async function executionForState(state: DurableWriteState): Promise<HonestWriteExecution<unknown>> {
  if (state === "queued") {
    const store = new MirrorSnapshotStore(createEmptyDataset(), tempDir());
    return executeWithHonestWrites({
      dispatch: async () => ({ receipt: store.appendReceipt(receipt()) }),
      flushUnlessFinalized: async () => {},
      defaultKind: "receipt"
    });
  }
  if (state === "committed") {
    return executeWithHonestWrites({
      dispatch: async () => ({ receipt: { id: "receipt-committed" } }),
      flushUnlessFinalized: async () => {},
      beginTracking: () => "committed-token",
      consumeTracking: () => tracked("succeeded"),
      defaultKind: "receipt"
    });
  }
  if (state === "not-committed") {
    return executeWithHonestWrites({
      dispatch: async () => { throw new Error("write rejected before commit"); },
      flushUnlessFinalized: async () => {},
      beginTracking: () => "not-committed-token",
      consumeTracking: () => tracked("failed"),
      defaultKind: "receipt"
    });
  }
  if (state === "partial") {
    let flushCalls = 0;
    return executeWithHonestWrites({
      dispatch: async () => ({ receipt: { id: "receipt-partial" } }),
      flushUnlessFinalized: async () => {
        flushCalls += 1;
        if (flushCalls === 1) throw new Error("later flush failed");
      },
      beginTracking: () => "partial-token",
      consumeTracking: () => ({
        outcomes: [
          { sequence: 1, outcome: "succeeded" },
          { sequence: 2, outcome: "failed" }
        ]
      }),
      defaultKind: "receipt"
    });
  }
  return executeWithHonestWrites({
    dispatch: async () => ({ receipt: { id: "receipt-unknown" } }),
    flushUnlessFinalized: async () => {},
    beginTracking: () => "unknown-token",
    consumeTracking: () => ({ outcomes: [{ sequence: 1, outcome: "pending" }] }),
    defaultKind: "receipt"
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("honest mirror write envelopes", () => {
  it("reports a captured mirror write as queued with its outbox sequence", async () => {
    const dir = tempDir();
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir);

    const execution = await executeWithHonestWrites({
      dispatch: async () => ({ receipt: store.appendReceipt(receipt()) }),
      flushUnlessFinalized: async () => {},
      defaultKind: "receipt"
    });

    expect(execution.status).toBe("success");
    if (execution.status !== "success") throw new Error("unreachable");
    expect(execution.durableWrite).toEqual({
      durableWrite: "queued",
      committed: [],
      reconcile: [{
        source: "typed",
        kind: "outbox",
        id: "1",
        label: "outbox drain will apply seq 1"
      }],
      safeToRetry: false,
      outboxReconciliation: "prefix",
      outboxSeq: 1
    });
    expect(JSON.parse(JSON.stringify(execution.durableWrite))).toEqual(execution.durableWrite);
    expect(execution.payload).toMatchObject({
      durableWrite: "queued",
      safeToRetry: false,
      outboxReconciliation: "prefix",
      outboxSeq: 1
    });
    expect(execution.payload).not.toHaveProperty("retryWith");
    expect(readOutboxRecords(dir).map((record) => record.seq)).toEqual([1]);
  });

  it("reports a captured capacity spill as partial non-prefix work with redrive evidence", async () => {
    const savedOutboxMax = process.env.SERAI_OUTBOX_MAX_BYTES;
    process.env.SERAI_OUTBOX_MAX_BYTES = "1200";
    try {
      const dir = tempDir();
      const store = new MirrorSnapshotStore(createEmptyDataset(), dir);

      const execution = await executeWithHonestWrites({
        dispatch: async () => ({
          first: store.appendReceipt(receipt({ ordinal: 1, padding: "x".repeat(700) })),
          second: store.appendReceipt(receipt({ ordinal: 2, padding: "x".repeat(700) }))
        }),
        flushUnlessFinalized: async () => {},
        defaultKind: "receipt"
      });

      expect(execution.status).toBe("success");
      if (execution.status !== "success") throw new Error("unreachable");
      expect(execution.durableWrite).toEqual({
        durableWrite: "partial",
        committed: [],
        reconcile: [{
          source: "typed",
          kind: "outbox",
          id: "2",
          label: "outbox drain can apply through live seq 2, but this command is not a complete prefix"
        }, {
          source: "typed",
          kind: "outbox-dlq",
          id: "1",
          label: "capacity-spilled outbox seq 1 requires redrive"
        }],
        safeToRetry: false,
        outboxReconciliation: "non-prefix",
        capacitySpill: {
          errorKind: "capacity",
          outboxSeqs: [1],
          redriveWith: "hub cache redrive-dlq --apply --errorKind capacity"
        },
        outboxSeq: 2
      });
      expect(execution.payload).toMatchObject({
        durableWrite: "partial",
        safeToRetry: false,
        outboxReconciliation: "non-prefix",
        capacitySpill: {
          errorKind: "capacity",
          outboxSeqs: [1],
          redriveWith: "hub cache redrive-dlq --apply --errorKind capacity"
        },
        outboxSeq: 2
      });
      expect(readOutboxRecords(dir).map((record) => record.seq)).toEqual([2]);
      expect(readOutboxDeadLetters(dir)
        .filter((letter) => letter.errorKind === "capacity")
        .map((letter) => letter.seq)).toEqual([1]);
      const lines: string[] = [];
      printHuman("receipt", execution.payload, (line) => lines.push(line));
      expect(lines).toContain("partial (outbox non-prefix through live seq 2; capacity-spilled seqs 1)");
      expect(lines).toContain("redrive: hub cache redrive-dlq --apply --errorKind capacity");
    } finally {
      if (savedOutboxMax === undefined) delete process.env.SERAI_OUTBOX_MAX_BYTES;
      else process.env.SERAI_OUTBOX_MAX_BYTES = savedOutboxMax;
    }
  });

  it.each([
    "committed",
    "not-committed",
    "partial",
    "unknown",
    "queued"
  ] as const)("keeps every reconcile reference typed in the %s state", async (state) => {
    const execution = await executionForState(state);
    const references = execution.durableWrite?.reconcile ?? [];

    expect(execution.durableWrite?.durableWrite).toBe(state);
    expect(references.every((reference) => (
      typeof reference === "object"
      && reference !== null
      && reference.source === "typed"
    ))).toBe(true);
  });

  it("isolates overlapping capture windows so one command cannot claim another command's sequence", async () => {
    const firstDir = tempDir();
    const secondDir = tempDir();
    const firstStore = new MirrorSnapshotStore(createEmptyDataset(), firstDir);
    const secondStore = new MirrorSnapshotStore(createEmptyDataset(), secondDir);
    for (let index = 0; index < 6; index += 1) secondStore.appendReceipt(receipt());

    let markFirstStarted: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    let releaseFirst: (() => void) | undefined;
    const firstMayWrite = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstExecution = executeWithHonestWrites({
      dispatch: async () => {
        markFirstStarted?.();
        await firstMayWrite;
        return { receipt: firstStore.appendReceipt(receipt()) };
      },
      flushUnlessFinalized: async () => {},
      defaultKind: "receipt"
    });

    await firstStarted;
    const secondExecution = await executeWithHonestWrites({
      dispatch: async () => ({ receipt: secondStore.appendReceipt(receipt()) }),
      flushUnlessFinalized: async () => {},
      defaultKind: "receipt"
    });
    releaseFirst?.();
    const firstResult = await firstExecution;

    expect(firstResult.status).toBe("success");
    expect(secondExecution.status).toBe("success");
    if (firstResult.status !== "success" || secondExecution.status !== "success") {
      throw new Error("unreachable");
    }
    expect(firstResult.durableWrite?.outboxSeq).toBe(1);
    expect(secondExecution.durableWrite?.outboxSeq).toBe(7);
  });

  it("reports a mirror append failure as not-committed", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "outbox.segments"), "not a directory");
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir);

    const execution = await executeWithHonestWrites({
      dispatch: async () => store.appendReceipt(receipt()),
      flushUnlessFinalized: async () => {},
      defaultKind: "receipt"
    });

    expect(execution.status).toBe("failure");
    if (execution.status !== "failure") throw new Error("unreachable");
    expect(execution.durableWrite.durableWrite).toBe("not-committed");
    expect(execution.durableWrite).not.toHaveProperty("outboxSeq");
  });

  it("keeps a direct timeout not-committed and a direct success committed", async () => {
    const timeout = await executeWithHonestWrites({
      dispatch: async () => {
        throw Object.assign(new Error("direct write timed out before commit"), {
          retryDisposition: "exhausted"
        });
      },
      flushUnlessFinalized: async () => {},
      beginTracking: () => "timeout-token",
      consumeTracking: () => tracked("failed")
    });
    expect(timeout.status).toBe("failure");
    if (timeout.status !== "failure") throw new Error("unreachable");
    expect(timeout.durableWrite.durableWrite).toBe("not-committed");

    const success = await executeWithHonestWrites({
      dispatch: async () => ({ receipt: { id: "receipt-direct" } }),
      flushUnlessFinalized: async () => {},
      beginTracking: () => "success-token",
      consumeTracking: () => tracked("succeeded"),
      defaultKind: "receipt"
    });
    expect(success.status).toBe("success");
    if (success.status !== "success") throw new Error("unreachable");
    expect(success.durableWrite?.durableWrite).toBe("committed");
    expect(success.payload).not.toHaveProperty("durableWrite");
  });

  it("prints the queued outbox sequence in human output", async () => {
    const dir = tempDir();
    const store = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const execution = await executeWithHonestWrites({
      dispatch: async () => ({ receipt: store.appendReceipt(receipt()) }),
      flushUnlessFinalized: async () => {},
      defaultKind: "receipt"
    });
    if (execution.status !== "success") throw new Error("unreachable");
    const lines: string[] = [];

    printHuman("receipt", execution.payload, (line) => lines.push(line));

    expect(lines).toContain("queued (outbox seq 1)");
  });
});
