import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReceipt } from "../src/receipt.js";
import { hashClaimCode, hashSecret } from "../src/agent-enrollment.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { LatencySpanRecord } from "../src/latency/index.js";
import type { HookEventRecord, HubDataset, MemoryRecord, ToolCallReceipt } from "../src/types.js";

// A SQLite write keeps three images of the dataset: the live one, the image it rolls back to,
// and the committed image the next journaled write re-anchors on. They used to be independent
// full JSON copies. The committed image is now assembled from the rollback image's rows, so
// these tests hold it to what the full copy produced: byte-for-byte the JSON of the live
// dataset, sharing no object with it, after successful writes, peer catch-up, refresh and
// writes that fail in the middle of their transaction.

function makeReceipt(id: string, index: number, sessionId: string): ToolCallReceipt {
  return createReceipt({
    id,
    workspaceId: "ws-sqlite",
    projectId: "proj-sqlite",
    actorId: "actor-sqlite",
    sessionId,
    toolName: "hub.sqlite_probe_" + index,
    riskLevel: "write",
    status: "executed",
    metadata: { nested: { value: "original-" + index, list: [index, { deep: true }] } },
    input: { index }
  });
}

function makeMemory(id: string, content: string): MemoryRecord {
  return {
    id,
    workspaceId: "ws-sqlite",
    scope: "global",
    namespace: "project.fact",
    subject: "subject-" + id,
    content,
    confidence: 1,
    source: "human",
    createdAt: "2026-10-05T00:00:00.000Z"
  };
}

function makeSpan(id: string): LatencySpanRecord {
  return {
    id, traceId: "image-" + id, at: "2026-10-04T00:00:00.000Z", workspaceId: "ws-sqlite",
    projectId: "proj-sqlite", actorId: "actor-sqlite", surface: "codex", sessionRef: "image-" + id,
    unitKind: "store", unitName: "sqlite.image", startOffsetMs: 0, durationMs: 1,
    status: "ok", codeVersion: "test", sampleRate: 1
  };
}

/** What a caller holding live rows, or a write that dies half-way, can do to the live dataset. */
function scribble(dataset: HubDataset, mark: string): void {
  for (const receipt of dataset.receipts) {
    const nested = (receipt.metadata as { nested: { value: string; list: unknown[] } }).nested;
    nested.value = mark;
    nested.list.push(mark);
  }
  for (const memory of dataset.memories) memory.content = mark;
  dataset.memories.push(makeMemory("scribbled-" + mark, mark));
  dataset.receipts.reverse();
}

class ProbeStore extends SqliteHubStore {
  live(): HubDataset {
    return this.dataset;
  }

  /** The private committed image; read, never written, to compare it with the live dataset. */
  committed(): HubDataset {
    return (this as unknown as { committedProjection: HubDataset }).committedProjection;
  }

  /** Edit existing rows in place, put a real row in the journal, then fail before COMMIT. */
  failMidTransaction(mark: string): void {
    this.mutate(() => {
      scribble(this.dataset, mark);
      this.journal({ type: "memory", record: makeMemory("mid-transaction-" + mark, mark) });
      throw new Error(`mid-transaction failure ${mark}`);
    });
  }
}

describe("SqliteHubStore write images match the full copies they replaced", () => {
  let directory: string;
  let databasePath: string;
  const stores: SqliteHubStore[] = [];

  beforeEach(() => {
    directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-sqlite-image-")));
    databasePath = join(directory, "hub.sqlite");
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const store of stores.splice(0)) {
      try {
        store.close();
      } catch {
        // Already closed by the test.
      }
    }
    rmSync(directory, { recursive: true, force: true });
  });

  function track<T extends SqliteHubStore>(store: T): T {
    stores.push(store);
    return store;
  }

  function reopenedSnapshot(): HubDataset {
    const reopened = new SqliteHubStore(createEmptyDataset(), databasePath);
    try {
      return reopened.snapshot();
    } finally {
      reopened.close();
    }
  }

  function expectDetachedFullCopy(store: ProbeStore): void {
    const live = store.live() as unknown as Record<string, unknown>;
    const committed = store.committed() as unknown as Record<string, unknown>;
    // The old committed image was cloneDataset(live): the same JSON, key for key and row for row.
    expect(JSON.stringify(committed)).toBe(JSON.stringify(live));
    expect(committed).not.toBe(live);
    for (const [key, rows] of Object.entries(live)) {
      if (!Array.isArray(rows)) continue;
      const committedRows = committed[key] as unknown[];
      expect(committedRows, `${key} array is shared with the live dataset`).not.toBe(rows);
      rows.forEach((row, index) => {
        if (row !== null && typeof row === "object") {
          expect(committedRows[index], `${key}[${index}] is shared with the live dataset`).not.toBe(row);
        }
      });
    }
  }

  let probeCount = 0;
  /**
   * The state a fresh process reads from the file is the ground truth. After `step` the store
   * must show exactly that; then live rows are scribbled on and one journaled write re-anchors
   * on the committed image, which must bring back exactly that again.
   */
  function expectImageSurvives(store: ProbeStore, step: string): void {
    expect(store.snapshot(), `${step}: in-memory dataset differs from a fresh reopen`).toEqual(reopenedSnapshot());
    expectDetachedFullCopy(store);

    probeCount += 1;
    scribble(store.live(), `leak-${probeCount}`);
    store.appendMemory(makeMemory(`probe-${probeCount}`, `probe after ${step}`));
    const reopened = reopenedSnapshot();
    expect(store.snapshot(), `${step}: live edits leaked into the committed image`).toEqual(reopened);
    expect(JSON.stringify(reopened)).not.toContain("leak-");
    expect(JSON.stringify(reopened)).not.toContain("scribbled-");
    expectDetachedFullCopy(store);
  }

  it("keeps the in-memory dataset equal to a fresh reopen through successes, peers and mid-transaction failures", async () => {
    const store = track(new ProbeStore(createEmptyDataset(), databasePath));
    const peer = track(new SqliteHubStore(createEmptyDataset(), databasePath));
    for (let index = 0; index < 4; index += 1) {
      store.appendReceipt(makeReceipt(`seed-${index}`, index, `ledger-${index % 2}`));
    }
    for (let index = 0; index < 3; index += 1) store.appendMemory(makeMemory(`seed-memory-${index}`, "seeded"));
    expectImageSurvives(store, "seeding");

    store.appendReceipt(makeReceipt("own-receipt", 10, "ledger-0"));
    expectImageSurvives(store, "a successful receipt append");

    expect(() => store.failMidTransaction("first")).toThrow("mid-transaction failure first");
    expect(reopenedSnapshot().memories.map((memory) => memory.id)).not.toContain("mid-transaction-first");
    expectImageSurvives(store, "a write that failed mid-transaction");

    peer.appendReceipt(makeReceipt("peer-receipt-1", 11, "ledger-peer"));
    peer.appendMemory(makeMemory("peer-memory-1", "from the peer"));
    const afterPeer = store.appendReceipt(makeReceipt("own-after-peer", 12, "ledger-peer"));
    expect(afterPeer.sequence).toBe(2);
    expectImageSurvives(store, "a write that first caught up a peer");

    peer.appendReceipt(makeReceipt("peer-receipt-2", 13, "ledger-peer"));
    expect(() => store.failMidTransaction("second")).toThrow("mid-transaction failure second");
    // The peer's committed receipt stays; only the failed write's own edits are undone.
    expect(store.snapshot().receipts.map((receipt) => receipt.id)).toContain("peer-receipt-2");
    expectImageSurvives(store, "a failed write that had caught up a peer");

    await peer.appendBenchLatencySpans([makeSpan("21500000-0000-4000-8000-000000000001")]);
    expect(() => store.failMidTransaction("third")).toThrow("mid-transaction failure third");
    expect(store.snapshot().benchLatencySpans.map((span) => span.id))
      .toContain("21500000-0000-4000-8000-000000000001");
    expectImageSurvives(store, "a failed write that had hydrated a peer's sidecar rows");

    peer.appendReceipt(makeReceipt("peer-receipt-3", 14, "ledger-0"));
    store.syncFromDisk();
    expectImageSurvives(store, "a refresh from disk");

    expect(() => store.appendReceipt(makeReceipt("own-receipt", 15, "ledger-1"))).toThrow();
    expectImageSurvives(store, "a receipt append refused by the ledger");

    const next = store.appendReceipt(makeReceipt("own-last", 16, "ledger-0"));
    const ledgerZero = reopenedSnapshot().receipts.filter((receipt) => receipt.sessionId === "ledger-0");
    expect(next.sequence).toBe(ledgerZero.length);
    expect(ledgerZero.map((receipt) => receipt.sequence)).toEqual(ledgerZero.map((_, index) => index + 1));
  });

  it("copies what a full JSON copy would when a top-level collection is present but undefined", () => {
    // Not a state the store produces today (construction normalises the optional collections).
    // It is the one input on which a per-key copy and a whole-dataset JSON copy can disagree:
    // JSON omits the key, so the write must commit and the committed image must omit it too.
    const store = track(new ProbeStore(createEmptyDataset(), databasePath));
    const first = store.appendReceipt(makeReceipt("undefined-key-1", 1, "ledger-0"));
    store.live().toolInvocationOutbox = undefined;
    expect("toolInvocationOutbox" in store.live()).toBe(true);

    const second = store.appendReceipt(makeReceipt("undefined-key-2", 2, "ledger-0"));

    expect(second.previousReceiptHash).toBe(first.receiptHash);
    expect("toolInvocationOutbox" in store.committed()).toBe(false);
    expectDetachedFullCopy(store);
    expect(store.snapshot().receipts).toEqual(reopenedSnapshot().receipts);
  });

  it("preserves an in-place enrollment resolution across the next journal re-anchor", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-10-05T01:00:00.000Z");
    const store = track(new SqliteHubStore(createEmptyDataset(), databasePath));
    const token = ["sk", "FAKE_TEST_TOKEN_sqlite_image_direct"].join("-");
    const enrolled = await store.enrollAgent({
      surface: "codex", label: "Direct", displayName: "Direct",
      tokenHash: hashSecret(token), tokenPreview: "fake…direct",
      claimCodeHash: hashClaimCode("SERAI-DIRECT-TEST-CODE"), claimCodePreview: "…CODE",
      now: "2026-10-05T00:00:00.000Z"
    });
    await store.resolveAgentEnrollment(hashSecret(token));
    store.appendMemory(makeMemory("after-direct-resolve", "force journal re-anchor"));
    const live = store.snapshot().agentEnrollments.find((row) => row.id === enrolled.enrollment.id);
    const disk = reopenedSnapshot().agentEnrollments.find((row) => row.id === enrolled.enrollment.id);
    expect(live?.lastUsedAt).toBe("2026-10-05T01:00:00.000Z");
    expect(live?.lastUsedAt).toBe(disk?.lastUsedAt);
  });

  it("preserves a peer enrollment resolution caught up during mutate across the next journal re-anchor", async () => {
    vi.useFakeTimers();
    const writer = track(new SqliteHubStore(createEmptyDataset(), databasePath));
    const token = ["sk", "FAKE_TEST_TOKEN_sqlite_image_peer"].join("-");
    const enrolled = await writer.enrollAgent({
      surface: "codex", label: "Peer", displayName: "Peer", tokenHash: hashSecret(token),
      tokenPreview: "fake…peer", claimCodeHash: hashClaimCode("SERAI-PEER-TEST-CODE"),
      claimCodePreview: "…CODE", now: "2026-10-05T00:00:00.000Z"
    });
    const reader = track(new SqliteHubStore(createEmptyDataset(), databasePath));
    vi.setSystemTime("2026-10-05T02:00:00.000Z");
    await writer.resolveAgentEnrollment(hashSecret(token));
    reader.appendMemory(makeMemory("catch-up-peer-resolve", "catch up inside mutate"));
    reader.appendMemory(makeMemory("after-peer-resolve", "force journal re-anchor"));
    const live = reader.snapshot().agentEnrollments.find((row) => row.id === enrolled.enrollment.id);
    const disk = reopenedSnapshot().agentEnrollments.find((row) => row.id === enrolled.enrollment.id);
    expect(live?.lastUsedAt).toBe("2026-10-05T02:00:00.000Z");
    expect(live?.lastUsedAt).toBe(disk?.lastUsedAt);
  });

  it("keeps peer sidecar rows JSON-equal in committed and reopened images after a write", async () => {
    const store = track(new ProbeStore(createEmptyDataset(), databasePath));
    const peer = track(new SqliteHubStore(createEmptyDataset(), databasePath));
    await peer.appendBenchLatencySpans([makeSpan("21500000-0000-4000-8000-000000000002")]);
    store.appendMemory(makeMemory("after-sidecar-only-peer", "hydrate sidecar inside mutate"));
    const live = store.snapshot().benchLatencySpans;
    const committed = store.committed().benchLatencySpans;
    const reopened = reopenedSnapshot().benchLatencySpans;
    expect(JSON.stringify(committed)).toBe(JSON.stringify(live));
    expect(JSON.stringify(reopened)).toBe(JSON.stringify(live));
  });

  it("serializes each existing row twice while cloning and assembling a committed image", () => {
    const measure = (size: number): number => {
      const path = join(directory, `two-pass-${size}.sqlite`);
      const memories = Array.from({ length: size }, (_, index) => makeMemory(`bulk-${index}`, `bulk-${index}`));
      const seed = createEmptyDataset();
      // Measure one write over existing rows, not the quadratic cost of building the fixture
      // through size separate transactions. Keep one real append so the measured write still
      // re-anchors on a journaled committed image rather than only the constructor's image.
      seed.memories = memories.slice(0, -1);
      const store = track(new SqliteHubStore(seed, path));
      store.appendMemory(memories[memories.length - 1]!);
      expect(store.snapshot().memories).toEqual(memories);
      const original = JSON.stringify;
      let calls = 0;
      JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
        calls += 1;
        return original(...args);
      }) as typeof JSON.stringify;
      try {
        const hook: HookEventRecord = {
          id: `two-pass-hook-${size}`, workspaceId: "ws-sqlite", projectId: "proj-sqlite",
          scope: "project", actorId: "actor-sqlite", surface: "codex", eventName: "PostToolUse",
          decision: "record", reason: "serialization probe", createdAt: "2026-10-05T00:00:00.000Z"
        };
        store.appendHookEvent(hook);
        return calls;
      } finally {
        JSON.stringify = original;
      }
    };
    const small = measure(4);
    const large = measure(1_000);
    const addedRows = 1_000 - 4;
    expect(large - small).toBeGreaterThanOrEqual(addedRows * 2);
    expect(large - small).toBeLessThanOrEqual(addedRows * 2 + 10);
  }, 15_000);
});
