import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryRecord } from "../src/memory.js";
import { createReceipt, hashReceipt, sha256 } from "../src/receipt.js";
import { createSkillForgeObservation } from "../src/skill-forge.js";
import { createSkillCandidate } from "../src/skills.js";
import { createDemoDataset } from "../src/fixtures.js";
import { hashClaimCode, hashSecret, SYSTEM_OWNER_ID } from "../src/agent-enrollment.js";
import { createEmptyDataset, InMemoryHubStore } from "../src/store/in-memory.js";
import { openSqliteDatabase } from "../src/store/sqlite-schema.js";
import * as storeInternal from "../src/store/internal.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { LatencySpanRecord } from "../src/latency/index.js";
import type { StoreEvent } from "../src/store/jsonl-events.js";
import type { ToolCallReceipt } from "../src/types.js";

function makeReceipt(
  id: string,
  index: number,
  options: { sessionId?: string; idempotencyKey?: string; approvalId?: string } = {}
): ToolCallReceipt {
  return createReceipt({
    id,
    workspaceId: "ws-sqlite",
    projectId: "proj-sqlite",
    actorId: "actor-sqlite",
    sessionId: options.sessionId ?? "session-sqlite",
    approvalId: options.approvalId,
    toolName: "hub.sqlite_probe_" + index,
    riskLevel: "write",
    status: "executed",
    idempotencyKey: options.idempotencyKey,
    input: { index }
  });
}

describe("SqliteHubStore", () => {
  let directory: string;
  let databasePath: string;
  const stores: SqliteHubStore[] = [];

  beforeEach(() => {
    directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-sqlite-store-")));
    databasePath = join(directory, "hub.sqlite");
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const store of stores.splice(0)) {
      try {
        store.close();
      } catch {
        // A test may close the store before reopening the same file.
      }
    }
    rmSync(directory, { recursive: true, force: true });
  });

  function openEmpty(): SqliteHubStore {
    const store = new SqliteHubStore(createEmptyDataset(), databasePath);
    stores.push(store);
    return store;
  }

  it("coalesces enrollment touches without diverging from canonical replay", async () => {
    vi.useFakeTimers();
    const tokenHash = hashSecret("sat_sqlite_enrollment_touch");
    const writer = new SqliteHubStore(createDemoDataset(), databasePath);
    stores.push(writer);
    const enrolled = await writer.enrollAgent({
      surface: "codex",
      label: "Touch probe",
      displayName: "Touch probe",
      tokenHash,
      tokenPreview: "sat_…ouch",
      claimCodeHash: hashClaimCode("SERAI-TOUC-H123-4567"),
      claimCodePreview: "…4567",
      now: "2026-10-05T01:00:00.000Z"
    });
    const countTouches = () => {
      const observer = openSqliteDatabase(databasePath, { createIfMissing: false });
      try {
        return (observer
          .prepare("SELECT count(*) AS count FROM store_events WHERE event_type = 'agent_enrollment_resolved'")
          .get() as { count: number }).count;
      } finally {
        observer.close();
      }
    };

    vi.setSystemTime(new Date("2026-10-05T02:00:00.000Z"));
    await writer.resolveAgentEnrollment(tokenHash);
    const baseline = countTouches();
    for (let minute = 1; minute < 5; minute += 1) {
      vi.setSystemTime(new Date(`2026-10-05T02:0${minute}:00.000Z`));
      await writer.resolveAgentEnrollment(tokenHash);
    }
    expect(countTouches() - baseline).toBe(0);
    expect(writer.snapshot().agentEnrollments.find((item) => item.id === enrolled.enrollment.id)?.lastUsedAt)
      .toBe("2026-10-05T02:00:00.000Z");

    // The exact boundary is outside the coalescing window.
    vi.setSystemTime(new Date("2026-10-05T02:05:00.000Z"));
    await writer.resolveAgentEnrollment(tokenHash);
    expect(countTouches() - baseline).toBe(1);

    // A backward clock must not pin a future timestamp forever.
    vi.setSystemTime(new Date("2026-10-05T02:04:00.000Z"));
    await writer.resolveAgentEnrollment(tokenHash);
    expect(countTouches() - baseline).toBe(2);
    const liveLastUsedAt = writer.snapshot().agentEnrollments
      .find((item) => item.id === enrolled.enrollment.id)?.lastUsedAt;
    writer.close();

    const reopened = new SqliteHubStore(createDemoDataset(), databasePath);
    stores.push(reopened);
    expect(reopened.snapshot().agentEnrollments.find((item) => item.id === enrolled.enrollment.id)?.lastUsedAt)
      .toBe(liveLastUsedAt);
  });

  function appendCheckpointFixture(store: SqliteHubStore, count: number, start = 0): void {
    for (let index = start; index < start + count; index += 1) {
      store.appendMemory({
        id: `checkpoint-memory-${index}`,
        workspaceId: "ws-sqlite",
        scope: "global",
        namespace: "project.fact",
        subject: `checkpoint-${index}`,
        content: `value-${index}`,
        confidence: 1,
        source: "human",
        createdAt: "2026-10-05T00:00:00.000Z"
      });
    }
  }

  function rewriteCheckpointDataset(mutator: (dataset: Record<string, unknown>) => void): void {
    const database = openSqliteDatabase(databasePath);
    const row = database.prepare(
      "SELECT dataset_json FROM store_projection_checkpoint WHERE singleton = 1"
    ).get() as { dataset_json: string };
    const dataset = JSON.parse(row.dataset_json) as Record<string, unknown>;
    mutator(dataset);
    const datasetJson = JSON.stringify(dataset);
    database.prepare(
      "UPDATE store_projection_checkpoint SET dataset_json = ?, dataset_hash = ? WHERE singleton = 1"
    ).run(datasetJson, sha256(datasetJson));
    database.close();
  }

  it("restores a verified checkpoint and replays only later real writes", () => {
    let replayedEvents = 0;
    class CountingStore extends SqliteHubStore {
      protected override applyJournalEvent(event: StoreEvent): void {
        replayedEvents += 1;
        super.applyJournalEvent(event);
      }
    }
    const writer = openEmpty();
    appendCheckpointFixture(writer, 34);
    writer.close();
    stores.splice(stores.indexOf(writer), 1);
    const checkpointWriter = new CountingStore(createEmptyDataset(), databasePath);
    stores.push(checkpointWriter);
    expect(replayedEvents).toBe(34);
    appendCheckpointFixture(checkpointWriter, 2, 34);
    const expected = structuredClone(checkpointWriter.snapshot());
    checkpointWriter.close();
    stores.splice(stores.indexOf(checkpointWriter), 1);
    replayedEvents = 0;
    const fast = new CountingStore(createEmptyDataset(), databasePath);
    stores.push(fast);
    expect(replayedEvents).toBe(2);
    expect(fast.snapshot()).toEqual(expected);
  });

  it("fails closed when a pre-checkpoint canonical payload is corrupt", () => {
    const writer = openEmpty();
    appendCheckpointFixture(writer, 33);
    writer.close();
    stores.splice(stores.indexOf(writer), 1);
    const checkpointWriter = openEmpty();
    checkpointWriter.close();
    stores.splice(stores.indexOf(checkpointWriter), 1);

    const database = openSqliteDatabase(databasePath);
    database.exec("DROP TRIGGER store_events_update_guard");
    database.prepare("UPDATE store_events SET payload_json = ? WHERE sequence = 1").run(
      JSON.stringify({ type: "memory", record: { id: "tampered-before-checkpoint" } })
    );
    database.close();

    expect(() => new SqliteHubStore(createEmptyDataset(), databasePath))
      .toThrow(/SQLite canonical event 1 failed payload hash verification/);
  });

  it.each([
    ["corrupt hash", "UPDATE store_projection_checkpoint SET dataset_hash = ?", "0".repeat(64)],
    ["unknown format", "UPDATE store_projection_checkpoint SET format_version = ?", 999]
  ])("silently rebuilds an invalid checkpoint: %s", (_label, sql, value) => {
    let replayedEvents = 0;
    class CountingStore extends SqliteHubStore {
      protected override applyJournalEvent(event: StoreEvent): void {
        replayedEvents += 1;
        super.applyJournalEvent(event);
      }
    }
    const writer = openEmpty();
    appendCheckpointFixture(writer, 33);
    writer.close();
    stores.splice(stores.indexOf(writer), 1);
    const checkpointWriter = new CountingStore(createEmptyDataset(), databasePath);
    stores.push(checkpointWriter);
    const expected = structuredClone(checkpointWriter.snapshot());
    checkpointWriter.close();
    stores.splice(stores.indexOf(checkpointWriter), 1);
    const database = openSqliteDatabase(databasePath);
    database.prepare(sql).run(value);
    database.close();
    replayedEvents = 0;
    const rebuilt = new CountingStore(createEmptyDataset(), databasePath);
    stores.push(rebuilt);
    expect(replayedEvents).toBe(33);
    expect(rebuilt.snapshot()).toEqual(expected);
  });

  it("opens a version-5 store without a checkpoint table by fully replaying", () => {
    let replayedEvents = 0;
    class CountingStore extends SqliteHubStore {
      protected override applyJournalEvent(event: StoreEvent): void {
        replayedEvents += 1;
        super.applyJournalEvent(event);
      }
    }
    const writer = openEmpty();
    appendCheckpointFixture(writer, 12);
    const expected = structuredClone(writer.snapshot());
    writer.close();
    stores.splice(stores.indexOf(writer), 1);
    const reopened = new CountingStore(createEmptyDataset(), databasePath);
    stores.push(reopened);
    expect(replayedEvents).toBe(12);
    expect(reopened.snapshot()).toEqual(expected);
  });

  it("rejects a checkpoint whose dataset has a different top-level shape", () => {
    const writer = openEmpty();
    appendCheckpointFixture(writer, 33);
    const expected = structuredClone(writer.snapshot());
    writer.close();
    stores.splice(stores.indexOf(writer), 1);
    const checkpointWriter = openEmpty();
    checkpointWriter.close();
    stores.splice(stores.indexOf(checkpointWriter), 1);
    rewriteCheckpointDataset((dataset) => { delete dataset.memories; });
    const rebuilt = openEmpty();
    expect(rebuilt.snapshot()).toEqual(expected);
  });

  it("rejects a hash-valid checkpoint with an invalid collection shape", () => {
    const writer = openEmpty();
    appendCheckpointFixture(writer, 33);
    const expected = structuredClone(writer.snapshot());
    writer.close();
    stores.splice(stores.indexOf(writer), 1);
    const checkpointWriter = openEmpty();
    checkpointWriter.close();
    stores.splice(stores.indexOf(checkpointWriter), 1);
    rewriteCheckpointDataset((dataset) => { dataset.memories = null; });
    const reopened = openEmpty();
    expect(reopened.snapshot()).toEqual(expected);
  });

  it("falls back to full replay when checkpoint catch-up fails", () => {
    const writer = openEmpty();
    appendCheckpointFixture(writer, 32);
    const first = writer.appendReceipt(makeReceipt("checkpoint-receipt-1", 1));
    writer.close();
    stores.splice(stores.indexOf(writer), 1);
    const checkpointWriter = openEmpty();
    const second = checkpointWriter.appendReceipt(makeReceipt("checkpoint-receipt-2", 2));
    const expected = structuredClone(checkpointWriter.snapshot());
    checkpointWriter.close();
    stores.splice(stores.indexOf(checkpointWriter), 1);
    rewriteCheckpointDataset((dataset) => { dataset.receipts = []; });
    const reopened = openEmpty();
    expect(first.sequence).toBe(1);
    expect(second.sequence).toBe(2);
    expect(reopened.snapshot()).toEqual(expected);
  });

  it("preserves the canonical payload error after a checkpoint when a later row is corrupt", () => {
    const writer = openEmpty();
    appendCheckpointFixture(writer, 33);
    writer.close();
    stores.splice(stores.indexOf(writer), 1);
    const checkpointWriter = openEmpty();
    checkpointWriter.close();
    stores.splice(stores.indexOf(checkpointWriter), 1);
    const database = openSqliteDatabase(databasePath);
    database.prepare("INSERT INTO store_events(transaction_id, transaction_sequence, event_type, " +
      "entity_id, payload_json, payload_hash, created_at) VALUES (?, 0, ?, NULL, ?, ?, ?)").run(
      "checkpoint-tamper", "workspace",
      JSON.stringify({ type: "workspace", record: { id: "tampered-after-checkpoint" } }),
      "0".repeat(64), "2026-10-05T00:00:00.000Z"
    );
    database.close();
    expect(() => new SqliteHubStore(createEmptyDataset(), databasePath))
      .toThrow(/canonical event 34 failed payload hash verification/);
  });

  it("keeps receipt candidate reads linear on replay, sync and rollback", () => {
    let candidateReads = 0;
    class CountingStore extends SqliteHubStore {
      protected override applyJournalEvent(event: StoreEvent): void {
        if (event.type === "receipt") {
          event = { ...event, record: new Proxy(event.record, {
            get(target, property, receiver) {
              candidateReads += 1;
              return Reflect.get(target, property, receiver);
            }
          }) };
        }
        super.applyJournalEvent(event);
      }
    }
    class FixtureWriter extends SqliteHubStore {
      seedReceipts(receipts: ToolCallReceipt[]): void {
        // Replay cost is the subject, not one rollback-image copy per seed row. Keep the
        // real public append and canonical event for every receipt in one setup transaction.
        this.mutate(() => {
          for (const receipt of receipts) this.appendReceipt(receipt);
        });
      }
    }
    const count = 256;
    const writer = new FixtureWriter(createEmptyDataset(), databasePath);
    stores.push(writer);
    // Distinct ledgers force the old backwards head search to visit every candidate.
    writer.seedReceipts(Array.from({ length: count }, (_, index) =>
      makeReceipt(`indexed-${index}`, index, { sessionId: `ledger-${index}` })
    ));
    const journal = openSqliteDatabase(databasePath);
    try {
      const rows = journal.prepare(
        "SELECT sequence, payload_json FROM store_events ORDER BY sequence"
      ).all() as Array<{ sequence: number; payload_json: string }>;
      expect(rows.map((row) => row.sequence)).toEqual(Array.from({ length: count }, (_, index) => index + 1));
      expect(rows.map((row) => JSON.parse(row.payload_json))).toEqual(
        writer.snapshot().receipts.map((record) => ({ type: "receipt", record }))
      );
    } finally {
      journal.close();
    }
    candidateReads = 0;
    const reader = new CountingStore(createEmptyDataset(), databasePath);
    stores.push(reader);
    const replayReads = candidateReads;
    expect(reader.snapshot().receipts).toHaveLength(count);
    expect(replayReads).toBeGreaterThan(count);
    expect(replayReads).toBeLessThan(count * 40);

    const first = writer.snapshot().receipts[0]!;
    expect(() => reader.appendReceipt(makeReceipt(first.id, 999))).toThrow();
    expect(reader.snapshot().receipts[0]).toEqual(first);
    const next = writer.appendReceipt(makeReceipt("indexed-next", count, { sessionId: "ledger-0" }));
    reader.syncFromDisk();
    expect(reader.snapshot().receipts.at(-1)).toEqual(next);
    const final = reader.appendReceipt(makeReceipt("indexed-final", count + 1, { sessionId: "ledger-0" }));
    expect(final.sequence).toBe(3);
    expect(final.previousReceiptHash).toBe(next.receiptHash);
    reader.close();
    stores.splice(stores.indexOf(reader), 1);
    const checkpointDatabase = openSqliteDatabase(databasePath);
    const checkpointTable = checkpointDatabase.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'store_projection_checkpoint'"
    ).get();
    if (checkpointTable) checkpointDatabase.prepare("DELETE FROM store_projection_checkpoint").run();
    checkpointDatabase.close();
    candidateReads = 0;
    const reopened = new CountingStore(createEmptyDataset(), databasePath);
    stores.push(reopened);
    const reopenedReads = candidateReads;
    expect(reopened.snapshot().receipts.at(-1)).toEqual(final);
    expect(reopenedReads).toBeGreaterThan(count);
    expect(reopenedReads - replayReads).toBeLessThan(200);
  });

  it("takes one full rollback copy per receipt append and reuses detached committed rows", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z"));
    const store = openEmpty();
    for (let index = 0; index < 32; index += 1) store.appendReceipt(makeReceipt(`copy-seed-${index}`, index));
    const cloneCopies = vi.spyOn(storeInternal, "cloneDataset");
    const serializedCopies = vi.spyOn(storeInternal, "cloneDatasetWithRowSerializations");
    const copies = {
      mock: {
        get calls(): unknown[][] {
          return [...cloneCopies.mock.calls, ...serializedCopies.mock.calls];
        }
      },
      mockRestore(): void {
        cloneCopies.mockRestore();
        serializedCopies.mockRestore();
      }
    };
    try {
      const before = copies.mock.calls.length;
      for (let index = 0; index < 8; index += 1) store.appendReceipt(makeReceipt(`copy-new-${index}`, index));
      expect(copies.mock.calls.length - before).toBe(8);
      expect(store.snapshot().receipts).toHaveLength(40);
      const peer = openEmpty();
      peer.appendReceipt(makeReceipt("copy-peer", 40));
      const beforeSync = copies.mock.calls.length;
      store.syncFromDisk();
      expect(copies.mock.calls.length - beforeSync).toBe(1);
      expect(store.snapshot().receipts.at(-1)?.id).toBe("copy-peer");
      peer.appendReceipt(makeReceipt("copy-peer-next", 41));
      const beforeCatchUpWrite = copies.mock.calls.length;
      const next = store.appendReceipt(makeReceipt("copy-after-peer", 42));
      expect(copies.mock.calls.length - beforeCatchUpWrite).toBe(1);
      expect(next.sequence).toBe(43);
      expect(store.snapshot().receipts.at(-2)?.id).toBe("copy-peer-next");
      const beforeMemory = copies.mock.calls.length;
      store.appendMemory({ id: "copy-memory", workspaceId: "ws-sqlite", scope: "global",
        namespace: "project.fact", subject: "copy", content: "journal copy probe", confidence: 1,
        source: "human", createdAt: "2026-10-05T00:00:00.000Z" });
      expect(copies.mock.calls.length - beforeMemory).toBe(2);
      expect(store.snapshot().memories[0]?.id).toBe("copy-memory");
    } finally {
      copies.mockRestore();
    }
  });

  it("rolls back real SQLite journal failures after peer catch-up and nested memory updates", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z"));
    const store = openEmpty();
    const peer = openEmpty();
    const receipt = peer.appendReceipt(makeReceipt("rollback-peer", 1));
    const memory = { id: "rollback-memory", workspaceId: "ws-sqlite", projectId: "proj-sqlite",
      scope: "project" as const, namespace: "project.fact", subject: "rollback", content: "prior",
      confidence: 1, source: "human" as const, createdAt: "2026-10-05T00:00:00.000Z" };
    peer.appendMemory(memory);
    const database = openSqliteDatabase(databasePath);
    try {
      database.exec("CREATE TRIGGER reject_probe BEFORE INSERT ON store_events " +
        "BEGIN SELECT RAISE(ABORT, 'forced journal failure'); END");
      expect(() => store.appendReceipt(makeReceipt("rollback-failed", 2))).toThrow(/forced journal failure/);
      expect(store.snapshot().receipts).toEqual([receipt]);
      const before = structuredClone(store.snapshot());
      expect(() => store.appendMemory({ ...memory, id: "rollback-new", content: "replacement" }))
        .toThrow(/forced journal failure/);
      expect(store.snapshot()).toEqual(before);
      database.exec("DROP TRIGGER reject_probe");
      const next = store.appendReceipt(makeReceipt("rollback-next", 2));
      expect(next.previousReceiptHash).toBe(receipt.receiptHash);
      expect(next.sequence).toBe(2);
      const reopened = openEmpty();
      expect(reopened.snapshot()).toEqual(store.snapshot());
    } finally {
      database.close();
    }
  });

  it.each([undefined, false] as const)("preserves cold-open rollback, retry and reopen with clone=%s", (clone) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z"));
    const writer = new SqliteHubStore(createEmptyDataset(), databasePath, { clone });
    stores.push(writer);
    const first = writer.appendReceipt({ ...makeReceipt("cold-first", 1),
      metadata: { nested: { value: "persisted" } } });
    const memory = { id: "cold-memory", workspaceId: "ws-sqlite", projectId: "proj-sqlite",
      scope: "project" as const, namespace: "project.fact", subject: "cold rollback", content: "prior",
      confidence: 1, source: "human" as const, createdAt: "2026-10-05T00:00:00.000Z" };
    writer.appendMemory(memory);
    const persisted = structuredClone(writer.snapshot());
    writer.close();

    const store = new SqliteHubStore(createEmptyDataset(), databasePath, { clone, createIfMissing: false });
    stores.push(store);
    expect(store.snapshot()).toEqual(persisted);
    const before = structuredClone(store.snapshot());
    const replacement = { ...memory, id: "cold-replacement", content: "replacement",
      createdAt: "2026-10-05T00:01:00.000Z" };
    const database = openSqliteDatabase(databasePath, { createIfMissing: false });
    try {
      database.exec("CREATE TRIGGER reject_cold_probe BEFORE INSERT ON store_events " +
        "BEGIN SELECT RAISE(ABORT, 'cold journal failure'); END");
      expect(() => store.appendReceipt({ ...makeReceipt("cold-failed", 2),
        metadata: { nested: { value: "never committed" } } })).toThrow(/cold journal failure/);
      expect(store.snapshot()).toEqual(before);
      expect(() => store.appendMemory(replacement)).toThrow(/cold journal failure/);
      expect(store.snapshot()).toEqual(before);
      expect(store.snapshot().memories[0]?.invalidAt).toBeUndefined();

      database.exec("DROP TRIGGER reject_cold_probe");
      vi.setSystemTime(new Date(replacement.createdAt));
      store.appendMemory({ ...replacement });
      const next = store.appendReceipt(makeReceipt("cold-retry", 2));
      expect(next.sequence).toBe(2);
      expect(next.previousReceiptHash).toBe(first.receiptHash);
      expect(store.snapshot().receipts.map((row) => row.id)).toEqual(["cold-first", "cold-retry"]);
      expect(store.snapshot().receipts[0]?.metadata).toEqual({ nested: { value: "persisted" } });
      expect(store.snapshot().memories.find((row) => row.id === memory.id)?.invalidAt).toBe(replacement.createdAt);
      expect(store.snapshot().memories.find((row) => row.id === replacement.id)?.supersedes).toEqual([memory.id]);
      const committed = structuredClone(store.snapshot());
      store.close();
      const reopened = new SqliteHubStore(createEmptyDataset(), databasePath, { clone, createIfMissing: false });
      stores.push(reopened);
      expect(reopened.snapshot()).toEqual(committed);
    } finally {
      database.close();
    }
  });

  it("keeps returned receipts and journaled memories separate from live and rollback state", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-05T00:00:00.000Z"));
    const store = openEmpty();
    const receipt = store.appendReceipt({ ...makeReceipt("detached-receipt", 1, { idempotencyKey: "detached" }),
      metadata: { nested: { value: "original" } } });
    const saved = structuredClone(store.snapshot().receipts);
    (receipt.metadata!.nested as { value: string }).value = "changed";
    expect(store.snapshot().receipts).toEqual(saved);
    const replay = store.appendReceipt(makeReceipt("detached-replay", 2, { idempotencyKey: "detached" }));
    expect(replay.id).toBe(receipt.id);
    (replay.metadata!.nested as { value: string }).value = "replay changed";
    expect(store.snapshot().receipts).toEqual(saved);
    const memory = store.appendMemory({ id: "detached-memory", workspaceId: "ws-sqlite", scope: "global",
      namespace: "project.fact", subject: "detached", content: "original", confidence: 1,
      source: "human", createdAt: "2026-10-05T00:00:00.000Z" });
    memory.content = "changed";
    expect(store.snapshot().memories[0]?.content).toBe("original");
    // A later re-anchor must also retain the independent committed image.
    store.appendMemory({ ...memory, id: "detached-next", subject: "next" });
    expect(store.snapshot().memories[0]?.content).toBe("original");
    expect(store.snapshot().receipts).toEqual(saved);
  });

  it("hydrates a WORM receipt chain and scopes idempotency to the full ledger", () => {
    const store = openEmpty();
    const first = store.appendReceipt(
      makeReceipt("00000000-0000-4000-8000-000000000001", 1, {
        idempotencyKey: "same-key"
      })
    );
    const replay = store.appendReceipt(
      makeReceipt("00000000-0000-4000-8000-000000000002", 2, {
        idempotencyKey: "same-key"
      })
    );
    const second = store.appendReceipt(
      makeReceipt("00000000-0000-4000-8000-000000000003", 3)
    );
    const otherSession = store.appendReceipt(
      makeReceipt("00000000-0000-4000-8000-000000000004", 4, {
        sessionId: "session-other",
        idempotencyKey: "same-key"
      })
    );

    expect(replay.id).toBe(first.id);
    expect(second.sequence).toBe(2);
    expect(second.previousReceiptHash).toBe(first.receiptHash);
    expect(otherSession.sequence).toBe(1);
    expect(otherSession.previousReceiptHash).toBeUndefined();

    store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = openEmpty();
    const chain = reopened.snapshot().receipts
      .filter((receipt) => receipt.sessionId === "session-sqlite")
      .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0));
    expect(chain.map((receipt) => receipt.id)).toEqual([first.id, second.id]);
    expect(chain[1]?.previousReceiptHash).toBe(chain[0]?.receiptHash);

    reopened.close();
    stores.splice(stores.indexOf(reopened), 1);
    const database = openSqliteDatabase(databasePath);
    try {
      expect(() => database.prepare(
        "UPDATE tool_call_receipts SET tool_name = 'tampered' WHERE id = ?"
      ).run(first.id)).toThrow(/WORM/);
    } finally {
      database.close();
    }
  });

  it("rolls a failed receipt append back in both RAM and SQLite", () => {
    const store = openEmpty();
    const first = store.appendReceipt(
      makeReceipt("05000000-0000-4000-8000-000000000001", 1)
    );
    const before = store.snapshot().receipts.map((receipt) => receipt.id);

    expect(() => store.appendReceipt(
      makeReceipt("05000000-0000-4000-8000-000000000001", 99)
    )).toThrow();

    expect(store.snapshot().receipts.map((receipt) => receipt.id)).toEqual(before);
    const second = store.appendReceipt(
      makeReceipt("05000000-0000-4000-8000-000000000002", 2)
    );
    expect(second.sequence).toBe(2);
    expect(second.previousReceiptHash).toBe(first.receiptHash);

    store.close();
    stores.splice(stores.indexOf(store), 1);
    const database = openSqliteDatabase(databasePath);
    try {
      const rows = database.prepare(
        "SELECT id, sequence FROM tool_call_receipts ORDER BY sequence"
      ).all() as Array<{ id: string; sequence: number }>;
      expect(rows).toEqual([
        { id: first.id, sequence: 1 },
        { id: second.id, sequence: 2 }
      ]);
      const failedEvents = database.prepare(
        "SELECT count(*) AS value FROM store_events WHERE entity_id = ?"
      ).get("05000000-0000-4000-8000-000000000001") as { value: number };
      expect(failedEvents.value).toBe(1);
    } finally {
      database.close();
    }
  });

  it("serializes local writers and syncs another process projection from disk", () => {
    const left = openEmpty();
    const right = openEmpty();

    const first = left.appendReceipt(
      makeReceipt("10000000-0000-4000-8000-000000000001", 1)
    );
    expect(right.snapshot().receipts).toHaveLength(0);

    right.syncFromDisk();
    expect(right.snapshot().receipts.map((receipt) => receipt.id)).toContain(first.id);

    const second = right.appendReceipt(
      makeReceipt("10000000-0000-4000-8000-000000000002", 2)
    );
    expect(second.sequence).toBe(2);
    expect(second.previousReceiptHash).toBe(first.receiptHash);

    left.syncFromDisk();
    expect(left.snapshot().receipts.map((receipt) => receipt.id)).toContain(second.id);
  });

  it("syncs child-process writes with an isolated fixture environment and preserves the receipt chain", () => {
    const reader = openEmpty();
    const fixtureHome = join(directory, "home");
    for (const path of [fixtureHome, "config", "cache", "data", "tmp"].map((name) =>
      name === fixtureHome ? name : join(directory, name)
    )) mkdirSync(path);
    const resolvedPath = realpathSync(databasePath);
    const script = `
      import { createReceipt } from "./src/receipt.js";
      import { createEmptyDataset } from "./src/store/in-memory.js";
      import { SqliteHubStore } from "./src/store/sqlite.js";
      const store = new SqliteHubStore(createEmptyDataset(), ${JSON.stringify(resolvedPath)});
      store.recordMemory({ workspaceId: "ws-sqlite", projectId: "proj-sqlite",
        actorId: "actor-sqlite", namespace: "project.fact", subject: "child refresh",
        content: "visible after sync" });
      store.appendReceipt(createReceipt({ id: "11000000-0000-4000-8000-000000000001",
        workspaceId: "ws-sqlite", projectId: "proj-sqlite", actorId: "actor-sqlite",
        sessionId: "session-sqlite", toolName: "hub.child_refresh", riskLevel: "write",
        status: "executed", input: { child: true } }));
      store.close();
    `;
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: realpathSync(join(import.meta.dirname, "..")),
      env: {
        HOME: fixtureHome,
        XDG_CONFIG_HOME: join(directory, "config"),
        XDG_CACHE_HOME: join(directory, "cache"),
        XDG_DATA_HOME: join(directory, "data"),
        TMPDIR: join(directory, "tmp")
      },
      timeout: 100_000,
      stdio: "pipe"
    });

    reader.syncFromDisk();
    expect(reader.snapshot().memories).toContainEqual(
      expect.objectContaining({ subject: "child refresh", content: "visible after sync" })
    );
    const receipt = reader.snapshot().receipts[0]!;
    expect(receipt.sequence).toBe(1);
    const { receiptHash: _, ...hashable } = receipt;
    expect(hashReceipt(hashable)).toBe(receipt.receiptHash);
  }, 120_000);

  it("refreshes a sidecar-only peer commit that a max-sequence gate would miss", async () => {
    const reader = openEmpty();
    const writer = openEmpty();
    const database = openSqliteDatabase(databasePath);
    const maxSequence = () => (database.prepare(
      "SELECT coalesce(max(sequence), 0) AS value FROM store_events"
    ).get() as { value: number }).value;
    const beforeSequence = maxSequence();
    const span: LatencySpanRecord = {
      id: "11500000-0000-4000-8000-000000000001", traceId: "sidecar-refresh",
      at: "2026-10-04T00:00:00.000Z", workspaceId: "ws-sqlite", projectId: "proj-sqlite",
      actorId: "actor-sqlite", surface: "codex", sessionRef: "sidecar-refresh",
      unitKind: "store", unitName: "sqlite.refresh", startOffsetMs: 0, durationMs: 1,
      status: "ok", codeVersion: "test", sampleRate: 1
    };
    await writer.appendBenchLatencySpans([span]);
    expect(maxSequence()).toBe(beforeSequence);
    expect(reader.snapshot().benchLatencySpans).not.toContainEqual(span);
    reader.syncFromDisk();
    expect(reader.snapshot().benchLatencySpans).toContainEqual(span);
    database.close();
  });

  it("refreshes through a writer lock while the old sync mutation would be busy", () => {
    const reader = new SqliteHubStore(createEmptyDataset(), databasePath, { busyTimeoutMs: 0 });
    stores.push(reader);
    const writer = openEmpty();
    const receipt = writer.appendReceipt(makeReceipt("12000000-0000-4000-8000-000000000001", 1));
    const lock = openSqliteDatabase(databasePath, { busyTimeoutMs: 0 });
    lock.exec("BEGIN IMMEDIATE");
    try {
      const oldSync = () => (reader as unknown as { mutate(operation: () => void): void })
        .mutate(() => undefined);
      expect(oldSync).toThrow(/locked|busy/i);
      expect(() => reader.syncFromDisk()).not.toThrow();
      expect(reader.snapshot().receipts.map((item) => item.id)).toContain(receipt.id);
    } finally {
      lock.exec("ROLLBACK");
      lock.close();
    }

    Object.defineProperty(reader.snapshot(), "toJSON", {
      configurable: true,
      value: () => { throw new Error("dataset clone attempted"); }
    });
    expect(() => reader.syncFromDisk()).not.toThrow();
    delete (reader.snapshot() as { toJSON?: unknown }).toJSON;
  });

  it("does not strand a transaction when pre-refresh serialization fails", () => {
    const reader = openEmpty();
    const peer = openEmpty();
    peer.appendReceipt(makeReceipt("12500000-0000-4000-8000-000000000001", 1));
    Object.defineProperty(reader.snapshot(), "toJSON", {
      configurable: true,
      value: () => { throw new Error("forced serialization failure"); }
    });

    expect(() => reader.syncFromDisk()).toThrow(/forced serialization failure/);
    delete (reader.snapshot() as { toJSON?: unknown }).toJSON;
    expect(() => peer.appendReceipt(
      makeReceipt("12500000-0000-4000-8000-000000000002", 2)
    )).not.toThrow();
    reader.syncFromDisk();
    expect(reader.snapshot().receipts.map((item) => item.id)).toEqual([
      "12500000-0000-4000-8000-000000000001",
      "12500000-0000-4000-8000-000000000002"
    ]);
    expect(() => reader.recordMemory({ workspaceId: "ws-sqlite", projectId: "proj-sqlite",
      actorId: "actor-sqlite", namespace: "project.fact", subject: "post-retry",
      content: "writer remains usable" })).not.toThrow();
  });

  it("keeps the prior view when refresh rejects a malformed canonical payload", () => {
    const reader = openEmpty();
    const before = structuredClone(reader.snapshot());
    const database = openSqliteDatabase(databasePath);
    try {
      database.prepare("INSERT INTO store_events(transaction_id, transaction_sequence, event_type, " +
        "entity_id, payload_json, payload_hash, created_at) VALUES (?, 0, ?, NULL, ?, ?, ?)").run(
        "refresh-tamper", "workspace",
        JSON.stringify({ type: "workspace", record: { id: "tampered-refresh" } }),
        "0".repeat(64), "2026-10-04T00:00:00.000Z"
      );
    } finally {
      database.close();
    }
    expect(() => reader.syncFromDisk()).toThrow(/payload hash verification/);
    expect(reader.snapshot()).toEqual(before);
  });

  it("reads the file again after a failed sync instead of taking it for folded in", () => {
    const reader = openEmpty();
    const before = structuredClone(reader.snapshot());
    const database = openSqliteDatabase(databasePath);
    try {
      database.prepare("INSERT INTO store_events(transaction_id, transaction_sequence, event_type, " +
        "entity_id, payload_json, payload_hash, created_at) VALUES (?, 0, ?, NULL, ?, ?, ?)").run(
        "refresh-tamper-repeat", "workspace",
        JSON.stringify({ type: "workspace", record: { id: "tampered-refresh-repeat" } }),
        "0".repeat(64), "2026-10-04T00:00:00.000Z"
      );
    } finally {
      database.close();
    }
    // A failed sync records no version, so every later call meets the same row again.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(() => reader.syncFromDisk()).toThrow(/payload hash verification/);
      expect(reader.snapshot()).toEqual(before);
    }
  });

  it("does not expose the sync as a refresh the runtimes would call mid-invocation", () => {
    // See the note on syncFromDisk: `refresh` is the name the CLI, MCP and web runtimes probe for.
    expect("refresh" in openEmpty()).toBe(false);
  });

  it("refreshes without writing to the database or its write-ahead log", async () => {
    const reader = openEmpty();
    const writer = openEmpty();
    const observer = openSqliteDatabase(databasePath);
    const walPath = `${databasePath}-wal`;
    const observedVersion = () =>
      (observer.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
    const total = () =>
      (observer.prepare("SELECT (SELECT count(*) FROM store_events) + " +
        "(SELECT count(*) FROM tool_call_receipts) AS value").get() as { value: number }).value;
    try {
      expect(String(observer.pragma("journal_mode", { simple: true })).toLowerCase()).toBe("wal");
      for (let round = 1; round <= 5; round += 1) {
        const receipt = writer.appendReceipt(
          makeReceipt(`12700000-0000-4000-8000-00000000000${round}`, round)
        );
        const versionBefore = observedVersion();
        const rowsBefore = total();
        const walBefore = existsSync(walPath) ? statSync(walPath).size : -1;
        const mainBefore = statSync(databasePath).size;

        reader.syncFromDisk();
        reader.syncFromDisk();
        reader.syncFromDisk();

        expect(reader.snapshot().receipts.map((item) => item.id)).toContain(receipt.id);
        // data_version moves for a connection whenever ANY other connection commits a change,
        // so an unchanged reading here means the three refreshes committed nothing.
        expect(observedVersion()).toBe(versionBefore);
        expect(total()).toBe(rowsBefore);
        expect(existsSync(walPath) ? statSync(walPath).size : -1).toBe(walBefore);
        expect(statSync(databasePath).size).toBe(mainBefore);
      }
    } finally {
      observer.close();
    }
  });

  it("never takes a stale snapshot for current after its own writes or a failed refresh", async () => {
    // The store's own commits do not move its data_version and its own write transactions fold
    // peers in without recording a version. Neither may leave the gate believing the file is
    // unchanged when a peer has committed since.
    const reader = openEmpty();
    const peer = openEmpty();
    const ids: string[] = [];
    for (let round = 0; round < 6; round += 1) {
      const own = reader.appendReceipt(makeReceipt(`12800000-0000-4000-8000-0000000000${round}1`, round, {
        sessionId: "session-reader"
      }));
      const foreign = peer.appendReceipt(makeReceipt(`12800000-0000-4000-8000-0000000000${round}2`, round, {
        sessionId: "session-peer"
      }));
      ids.push(own.id, foreign.id);
      expect(reader.snapshot().receipts.map((item) => item.id)).not.toContain(foreign.id);
      reader.syncFromDisk();
      expect(reader.snapshot().receipts.map((item) => item.id).sort()).toEqual([...ids].sort());
      // The peer saw the reader's receipt through its own write transaction; a refresh on an
      // already-current view must not disturb it.
      peer.syncFromDisk();
      expect(peer.snapshot().receipts.map((item) => item.id).sort()).toEqual([...ids].sort());
    }
    // Shared ledger: each store extends the chain the other one just advanced.
    for (let round = 0; round < 4; round += 1) {
      const store = round % 2 === 0 ? reader : peer;
      const other = round % 2 === 0 ? peer : reader;
      const appended = store.appendReceipt(makeReceipt(`12810000-0000-4000-8000-00000000000${round}`, round, {
        sessionId: "session-shared"
      }));
      expect(appended.sequence).toBe(round + 1);
      other.syncFromDisk();
      const chain = other.snapshot().receipts.filter((item) => item.sessionId === "session-shared");
      expect(chain.map((item) => item.sequence)).toEqual(Array.from({ length: round + 1 }, (_, i) => i + 1));
      expect(chain.at(-1)?.receiptHash).toBe(appended.receiptHash);
    }
    reader.close();
    peer.close();
    const reopened = openEmpty();
    expect(reopened.snapshot().receipts).toHaveLength(ids.length + 4);
  });

  describe("version gate after the store's own write (issue #701)", () => {
    // A sync that does not take the unchanged-version exit copies the dataset first, so a
    // dataset that refuses to serialize turns "the sync read the file again" into a throw.
    const trapFullSync = (store: SqliteHubStore) => Object.defineProperty(store.snapshot(), "toJSON", {
      configurable: true,
      value: () => { throw new Error("full sync attempted"); }
    });
    const releaseTrap = (store: SqliteHubStore) => {
      delete (store.snapshot() as { toJSON?: unknown }).toJSON;
    };
    const receiptIds = (store: SqliteHubStore) => store.snapshot().receipts.map((item) => item.id).sort();
    const span = (id: string): LatencySpanRecord => ({
      id, traceId: "version-gate", at: "2026-10-04T00:00:00.000Z", workspaceId: "ws-sqlite",
      projectId: "proj-sqlite", actorId: "actor-sqlite", surface: "codex", sessionRef: "version-gate",
      unitKind: "store", unitName: "sqlite.version_gate", startOffsetMs: 0, durationMs: 1,
      status: "ok", codeVersion: "test", sampleRate: 1
    });

    it("stays on the unchanged-version exit after a write with no peer activity", () => {
      const reader = openEmpty();
      reader.appendReceipt(makeReceipt("13000000-0000-4000-8000-000000000001", 1));
      trapFullSync(reader);
      try {
        expect(() => reader.syncFromDisk()).not.toThrow();
      } finally {
        releaseTrap(reader);
      }
    });

    it("does not read the file again after a write that already folded the peer commit in", () => {
      const reader = openEmpty();
      const peer = openEmpty();
      const foreign = peer.appendReceipt(makeReceipt("13100000-0000-4000-8000-000000000001", 1, {
        sessionId: "session-peer"
      }));
      const own = reader.appendReceipt(makeReceipt("13100000-0000-4000-8000-000000000002", 2, {
        sessionId: "session-reader"
      }));
      // The write transaction caught up on the peer, so the view is already current.
      expect(receiptIds(reader)).toEqual([foreign.id, own.id].sort());
      trapFullSync(reader);
      try {
        expect(() => reader.syncFromDisk()).not.toThrow();
      } finally {
        releaseTrap(reader);
      }
      expect(receiptIds(reader)).toEqual([foreign.id, own.id].sort());
    });

    it("still sees every peer commit made after its own write", async () => {
      const reader = openEmpty();
      const peer = openEmpty();
      const expected: string[] = [];
      for (let round = 0; round < 5; round += 1) {
        // Peer first, so the reader's write folds a peer commit and records a version each round.
        expected.push(peer.appendReceipt(makeReceipt(`13200000-0000-4000-8000-0000000000${round}1`, round, {
          sessionId: "session-peer"
        })).id);
        expected.push(reader.appendReceipt(makeReceipt(`13200000-0000-4000-8000-0000000000${round}2`, round, {
          sessionId: "session-reader"
        })).id);
        const late = peer.appendReceipt(makeReceipt(`13200000-0000-4000-8000-0000000000${round}3`, round, {
          sessionId: "session-peer"
        }));
        expected.push(late.id);
        expect(receiptIds(reader)).not.toContain(late.id);
        reader.syncFromDisk();
        expect(receiptIds(reader)).toEqual([...expected].sort());
      }
      // A sidecar-only commit moves no journal sequence; only the version gate can notice it.
      const lateSpan = span("13210000-0000-4000-8000-000000000001");
      reader.appendReceipt(makeReceipt("13220000-0000-4000-8000-000000000001", 9, { sessionId: "session-reader" }));
      await peer.appendBenchLatencySpans([lateSpan]);
      expect(reader.snapshot().benchLatencySpans).not.toContainEqual(lateSpan);
      reader.syncFromDisk();
      expect(reader.snapshot().benchLatencySpans).toContainEqual(lateSpan);
    });

    it("sees a peer commit that lands right after its own COMMIT returns", () => {
      // The gap a post-COMMIT version reading would fall into: the peer commits after this
      // store's COMMIT and before anything else runs, and nothing has read that commit yet.
      const reader = openEmpty();
      const peer = openEmpty();
      peer.appendReceipt(makeReceipt("13300000-0000-4000-8000-000000000001", 1, { sessionId: "session-peer" }));
      const database = (reader as unknown as { database: { exec(sql: string): unknown } }).database;
      const exec = database.exec.bind(database);
      let late: ToolCallReceipt | undefined;
      database.exec = (sql: string) => {
        const result = exec(sql);
        if (sql === "COMMIT" && !late) {
          late = peer.appendReceipt(makeReceipt("13300000-0000-4000-8000-000000000003", 3, {
            sessionId: "session-peer"
          }));
        }
        return result;
      };
      try {
        reader.appendReceipt(makeReceipt("13300000-0000-4000-8000-000000000002", 2, { sessionId: "session-reader" }));
      } finally {
        database.exec = exec;
      }
      expect(late).toBeDefined();
      expect(receiptIds(reader)).not.toContain(late!.id);
      reader.syncFromDisk();
      expect(receiptIds(reader)).toContain(late!.id);
      expect(reader.snapshot().receipts.filter((item) => item.sessionId === "session-peer")
        .map((item) => item.sequence)).toEqual([1, 2]);
    });

    it("does not record a version for a write that rolled back", () => {
      const reader = openEmpty();
      const peer = openEmpty();
      const before = peer.appendReceipt(makeReceipt("13400000-0000-4000-8000-000000000001", 1, {
        sessionId: "session-peer"
      }));
      const failing = () => (reader as unknown as { mutate(operation: () => void): void })
        .mutate(() => { throw new Error("forced write failure"); });
      expect(failing).toThrow(/^forced write failure$/);
      const after = peer.appendReceipt(makeReceipt("13400000-0000-4000-8000-000000000002", 2, {
        sessionId: "session-peer"
      }));
      reader.syncFromDisk();
      expect(receiptIds(reader)).toEqual([before.id, after.id].sort());
      // The failed write left the store usable and on the peer's chain.
      const own = reader.appendReceipt(makeReceipt("13400000-0000-4000-8000-000000000003", 3, {
        sessionId: "session-peer"
      }));
      expect(own.sequence).toBe(3);
      expect(own.previousReceiptHash).toBe(after.receiptHash);
    });

    it("still folds in the peer and sees its later commits when COMMIT itself fails", () => {
      const reader = openEmpty();
      const peer = openEmpty();
      const before = peer.appendReceipt(makeReceipt("13600000-0000-4000-8000-000000000001", 1, {
        sessionId: "session-peer"
      }));
      const database = (reader as unknown as { database: { exec(sql: string): unknown } }).database;
      const exec = database.exec.bind(database);
      let failed = false;
      database.exec = (sql: string) => {
        if (sql === "COMMIT" && !failed) {
          failed = true;
          throw new Error("forced commit failure");
        }
        return exec(sql);
      };
      try {
        expect(() => reader.appendReceipt(makeReceipt("13600000-0000-4000-8000-000000000002", 2, {
          sessionId: "session-reader"
        }))).toThrow(/^forced commit failure$/);
      } finally {
        database.exec = exec;
      }
      // The failed write caught up on the peer before it failed, and wrote nothing of its own.
      expect(receiptIds(reader)).toEqual([before.id]);
      const after = peer.appendReceipt(makeReceipt("13600000-0000-4000-8000-000000000003", 3, {
        sessionId: "session-peer"
      }));
      reader.syncFromDisk();
      expect(receiptIds(reader)).toEqual([before.id, after.id].sort());
      peer.syncFromDisk();
      expect(receiptIds(peer)).toEqual([before.id, after.id].sort());
    });

    it.each(["peer", "reader"] as const)(
      "sees a peer commit after the %s truncates the WAL behind a recorded version",
      (checkpointer) => {
        // A truncating checkpoint restarts the WAL, so the next commit reuses frame 1. The
        // version gate must not mistake that for the file it already folded in.
        const reader = openEmpty();
        const peer = openEmpty();
        const pragma = (store: SqliteHubStore, sql: string) =>
          (store as unknown as { database: { pragma(sql: string): unknown } }).database.pragma(sql);
        const expected: string[] = [];
        for (let round = 0; round < 3; round += 1) {
          expected.push(peer.appendReceipt(makeReceipt(`13700000-0000-4000-8000-0000000000${round}1`, round, {
            sessionId: "session-peer"
          })).id);
          expected.push(reader.appendReceipt(makeReceipt(`13700000-0000-4000-8000-0000000000${round}2`, round, {
            sessionId: "session-reader"
          })).id);
          expect(pragma(checkpointer === "peer" ? peer : reader, "wal_checkpoint(TRUNCATE)"))
            .toEqual([{ busy: 0, log: 0, checkpointed: 0 }]);
          expect(statSync(`${databasePath}-wal`).size).toBe(0);
          const late = peer.appendReceipt(makeReceipt(`13700000-0000-4000-8000-0000000000${round}3`, round, {
            sessionId: "session-peer"
          }));
          expected.push(late.id);
          expect(receiptIds(reader)).not.toContain(late.id);
          reader.syncFromDisk();
          expect(receiptIds(reader)).toEqual([...expected].sort());
        }
      }
    );

    it("sees another process's commit made between its own write and its next read", () => {
      const reader = openEmpty();
      const fixtureHome = join(directory, "home");
      for (const name of ["home", "config", "cache", "data", "tmp"]) mkdirSync(join(directory, name));
      const commitFromChild = (id: string, index: number) => {
        const script = `
          import { createReceipt } from "./src/receipt.js";
          import { createEmptyDataset } from "./src/store/in-memory.js";
          import { SqliteHubStore } from "./src/store/sqlite.js";
          const store = new SqliteHubStore(createEmptyDataset(), ${JSON.stringify(realpathSync(databasePath))});
          store.appendReceipt(createReceipt({ id: ${JSON.stringify(id)},
            workspaceId: "ws-sqlite", projectId: "proj-sqlite", actorId: "actor-sqlite",
            sessionId: "session-child", toolName: "hub.child_between", riskLevel: "write",
            status: "executed", input: { index: ${index} } }));
          store.close();
        `;
        execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
          cwd: realpathSync(join(import.meta.dirname, "..")),
          env: {
            HOME: fixtureHome,
            XDG_CONFIG_HOME: join(directory, "config"),
            XDG_CACHE_HOME: join(directory, "cache"),
            XDG_DATA_HOME: join(directory, "data"),
            TMPDIR: join(directory, "tmp")
          },
          timeout: 100_000,
          stdio: "pipe"
        });
      };
      const childChain = () => reader.snapshot().receipts.filter((item) => item.sessionId === "session-child");

      // Write, peer process commits, read.
      reader.appendReceipt(makeReceipt("13500000-0000-4000-8000-000000000001", 1, { sessionId: "session-parent" }));
      commitFromChild("13510000-0000-4000-8000-000000000001", 1);
      expect(childChain()).toHaveLength(0);
      reader.syncFromDisk();
      expect(childChain().map((item) => item.sequence)).toEqual([1]);

      // Peer process commits, write folds it in and records the version, peer commits again, read.
      commitFromChild("13510000-0000-4000-8000-000000000002", 2);
      reader.appendReceipt(makeReceipt("13500000-0000-4000-8000-000000000002", 2, { sessionId: "session-parent" }));
      expect(childChain().map((item) => item.sequence)).toEqual([1, 2]);
      commitFromChild("13510000-0000-4000-8000-000000000003", 3);
      expect(childChain().map((item) => item.sequence)).toEqual([1, 2]);
      reader.syncFromDisk();
      expect(childChain().map((item) => item.sequence)).toEqual([1, 2, 3]);
      expect(reader.snapshot().receipts.filter((item) => item.sessionId === "session-parent")).toHaveLength(2);

      // A fresh open replays the journal and re-verifies every chain and projection row.
      const live = structuredClone(reader.snapshot().receipts).sort((a, b) => a.id.localeCompare(b.id));
      reader.close();
      const reopened = openEmpty();
      expect(structuredClone(reopened.snapshot().receipts).sort((a, b) => a.id.localeCompare(b.id))).toEqual(live);
    }, 120_000);
  });

  it("holds one coherent snapshot per refresh while another process commits", async () => {
    // A child process commits receipts (journal row + constrained projection row in one
    // transaction) and sidecar rows as fast as it can while this process refreshes and writes.
    // A refresh that mixed two snapshots trips the projection-parity check and rejects; one that
    // skipped a commit ends short; a write that clobbered a peer's leaves a broken chain.
    const reader = openEmpty();
    const childReceipts = 60;
    const fixtureHome = join(directory, "home");
    for (const name of ["home", "config", "cache", "data", "tmp"]) mkdirSync(join(directory, name));
    const script = `
      import { createReceipt } from "./src/receipt.js";
      import { createEmptyDataset } from "./src/store/in-memory.js";
      import { SqliteHubStore } from "./src/store/sqlite.js";
      const store = new SqliteHubStore(createEmptyDataset(), ${JSON.stringify(realpathSync(databasePath))});
      const pad = (value) => String(value).padStart(4, "0");
      for (let index = 1; index <= ${childReceipts}; index += 1) {
        store.appendReceipt(createReceipt({ id: "12900000-0000-4000-8000-00000000" + pad(index),
          workspaceId: "ws-sqlite", projectId: "proj-sqlite", actorId: "actor-sqlite",
          sessionId: "session-child", toolName: "hub.child_writer", riskLevel: "write",
          status: "executed", input: { index } }));
        await store.appendBenchLatencySpans([{ id: "12910000-0000-4000-8000-00000000" + pad(index),
          traceId: "child-writer", at: "2026-10-04T00:00:00.000Z", workspaceId: "ws-sqlite",
          projectId: "proj-sqlite", actorId: "actor-sqlite", surface: "codex",
          sessionRef: "child-writer", unitKind: "store", unitName: "sqlite.refresh",
          startOffsetMs: 0, durationMs: index, status: "ok", codeVersion: "test", sampleRate: 1 }]);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      store.close();
    `;
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
      cwd: realpathSync(join(import.meta.dirname, "..")),
      env: {
        HOME: fixtureHome,
        XDG_CONFIG_HOME: join(directory, "config"),
        XDG_CACHE_HOME: join(directory, "cache"),
        XDG_DATA_HOME: join(directory, "data"),
        TMPDIR: join(directory, "tmp")
      },
      stdio: ["ignore", "ignore", "pipe"]
    });
    let childStderr = "";
    child.stderr.on("data", (chunk: Buffer) => { childStderr += chunk.toString("utf8"); });
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolve(code));
    });
    let childDone = false;
    void exited.then(() => { childDone = true; }, () => { childDone = true; });

    const childChain = () => reader.snapshot().receipts.filter((item) => item.sessionId === "session-child");
    let lastChildCount = 0;
    let lastSpanCount = 0;
    let refreshes = 0;
    let ownWrites = 0;
    let observedGrowth = 0;
    try {
      while (!childDone) {
        reader.syncFromDisk();
        refreshes += 1;
        const chain = childChain();
        // Every view is a gap-free prefix of the child's chain, and never moves backwards.
        expect(chain.map((item) => item.sequence)).toEqual(Array.from({ length: chain.length }, (_, i) => i + 1));
        expect(chain.length).toBeGreaterThanOrEqual(lastChildCount);
        if (chain.length > lastChildCount) observedGrowth += 1;
        lastChildCount = chain.length;
        const spans = reader.snapshot().benchLatencySpans.filter((item) => item.traceId === "child-writer").length;
        expect(spans).toBeGreaterThanOrEqual(lastSpanCount);
        // The child writes span N only after receipt N, and one snapshot covers both tables.
        expect(spans).toBeLessThanOrEqual(chain.length);
        expect(chain.length - spans).toBeLessThanOrEqual(1);
        lastSpanCount = spans;
        if (refreshes % 7 === 0 && ownWrites < 20) {
          ownWrites += 1;
          const own = reader.appendReceipt(makeReceipt(
            `12920000-0000-4000-8000-0000000000${String(ownWrites).padStart(2, "0")}`,
            ownWrites,
            { sessionId: "session-parent" }
          ));
          expect(own.sequence).toBe(ownWrites);
        }
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    } finally {
      if (!childDone) child.kill("SIGKILL");
    }
    expect(await exited, childStderr.split("\n").slice(-6).join("\n")).toBe(0);

    reader.syncFromDisk();
    expect(childChain()).toHaveLength(childReceipts);
    expect(reader.snapshot().benchLatencySpans.filter((item) => item.traceId === "child-writer"))
      .toHaveLength(childReceipts);
    // The loop has to have actually raced the writer, not read once after it finished.
    expect(observedGrowth).toBeGreaterThan(1);
    expect(reader.snapshot().receipts.filter((item) => item.sessionId === "session-parent")).toHaveLength(ownWrites);

    // A fresh open replays the journal and re-verifies every chain and projection row.
    const live = structuredClone(reader.snapshot().receipts).sort((a, b) => a.id.localeCompare(b.id));
    reader.close();
    const reopened = openEmpty();
    expect(structuredClone(reopened.snapshot().receipts).sort((a, b) => a.id.localeCompare(b.id))).toEqual(live);
  }, 120_000);

  it("deduplicates approval requests and keeps reserve-finalize-release fail-closed", async () => {
    const store = new SqliteHubStore(createDemoDataset(), databasePath);
    stores.push(store);
    const input = {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "github.push_branch",
      reason: "same SQLite approval request",
      riskLevel: "write" as const,
      input: { repo: "avenox/serai", branch: "main" }
    };

    const first = store.requestApproval(input);
    const replay = store.requestApproval(input);
    expect(replay.approval.id).toBe(first.approval.id);
    expect(store.snapshot().approvals.filter(
      (approval) => approval.requestHash === first.approval.requestHash
    )).toHaveLength(1);

    const decided = store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: first.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      reason: "SQLite gate accepted.",
      ownerOverride: true
    });
    const finalReceiptId = "30000000-0000-4000-8000-000000000001";
    const rivalReservationId = "30000000-0000-4000-8000-000000000002";

    await expect(
      store.reserveApprovalConsumption(decided.approval.id, finalReceiptId)
    ).resolves.toMatchObject({
      consumptionReservationId: finalReceiptId,
      consumedReceiptId: undefined
    });
    await expect(
      store.reserveApprovalConsumption(decided.approval.id, rivalReservationId)
    ).resolves.toBeUndefined();

    store.appendReceipt(createReceipt({
      id: finalReceiptId,
      workspaceId: decided.approval.workspaceId,
      projectId: decided.approval.projectId,
      actorId: decided.approval.actorId,
      sessionId: decided.approval.sessionId,
      approvalId: decided.approval.id,
      toolName: decided.approval.toolName,
      riskLevel: decided.approval.riskLevel,
      status: "executed",
      input: { approvalId: decided.approval.id }
    }));
    expect(store.consumeApproval(decided.approval.id, finalReceiptId)).toMatchObject({
      consumedReceiptId: finalReceiptId,
      consumptionReservationId: finalReceiptId
    });

    expect(store.releaseApprovalConsumption(decided.approval.id, finalReceiptId)).toBeUndefined();
    await expect(
      store.releaseApprovalConsumptionReservation(decided.approval.id, finalReceiptId)
    ).resolves.toBeUndefined();

    store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = new SqliteHubStore(createDemoDataset(), databasePath);
    stores.push(reopened);
    expect(reopened.snapshot().approvals.find(
      (approval) => approval.id === decided.approval.id
    )).toMatchObject({
      status: "approved",
      consumedReceiptId: finalReceiptId,
      consumptionReservationId: finalReceiptId
    });
  });

  it("records decision and expiry receipts in the same SQLite transaction as the approval transition", () => {
    const store = new SqliteHubStore(createDemoDataset(), databasePath);
    stores.push(store);
    const decisionRequest = store.requestApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "github.push_branch",
      reason: "atomic decision",
      riskLevel: "write",
      input: { case: "decision" }
    });
    const decision = store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: decisionRequest.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });

    const expiryRequest = store.requestApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "github.delete_branch",
      reason: "atomic expiry",
      riskLevel: "destructive",
      ttlMinutes: 1,
      input: { case: "expiry" }
    });
    const expiry = store.expireApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: expiryRequest.approval.id,
      now: "2099-01-02T00:00:00.000Z"
    });

    store.close();
    stores.splice(stores.indexOf(store), 1);
    const database = openSqliteDatabase(databasePath);
    try {
      const rows = database.prepare(
        "SELECT transaction_id, event_type, entity_id FROM store_events " +
        "WHERE entity_id IN (?, ?, ?, ?)"
      ).all(
        decision.approval.id,
        decision.receipt.id,
        expiry.approval.id,
        expiry.receipt.id
      ) as Array<{ transaction_id: string; event_type: string; entity_id: string }>;

      const decisionTransaction = rows.find(
        (row) => row.event_type === "approval_decided" && row.entity_id === decision.approval.id
      )?.transaction_id;
      const expiryTransaction = rows.find(
        (row) => row.event_type === "approval_decided" && row.entity_id === expiry.approval.id
      )?.transaction_id;

      expect(rows).toContainEqual({
        transaction_id: decisionTransaction,
        event_type: "receipt",
        entity_id: decision.receipt.id
      });
      expect(rows).toContainEqual({
        transaction_id: expiryTransaction,
        event_type: "receipt",
        entity_id: expiry.receipt.id
      });
    } finally {
      database.close();
    }
  });

  it("merges disjoint workspace settings from two stale SQLite writers", () => {
    const left = openEmpty();
    const right = openEmpty();
    const workspace = {
      ...createDemoDataset().workspaces[0]!,
      id: "ws-sqlite-settings-race",
      name: "SQLite Settings Race"
    };

    left.appendWorkspace(workspace);
    left.updateWorkspaceSettings(workspace.id, { theme: "dark" });
    right.updateWorkspaceSettings(workspace.id, { allowHostExecution: false });

    const reopened = openEmpty();
    const settings = reopened.snapshot().workspaces.find((item) => item.id === workspace.id)?.settings;
    expect(settings).toMatchObject({ theme: "dark", allowHostExecution: false });
  });

  it("replays the canonical full StoreEvent journal for representative domain state", () => {
    const source = createDemoDataset();
    const store = openEmpty();
    const workspace = {
      ...source.workspaces[0]!,
      id: "ws-sqlite-canonical",
      name: "SQLite Canonical"
    };
    const project = {
      ...source.projects[0]!,
      id: "proj-sqlite-canonical",
      workspaceId: workspace.id,
      name: "SQLite Canonical Project"
    };
    const memory = {
      ...source.memories[0]!,
      id: "memory-sqlite-canonical",
      workspaceId: workspace.id,
      projectId: project.id,
      scope: "project" as const,
      subject: "SQLite canonical replay"
    };
    const workflowTask = {
      id: "task-sqlite-canonical",
      workspaceId: workspace.id,
      projectId: project.id,
      scope: "project" as const,
      kind: "manual" as const,
      status: "waiting_agent" as const,
      title: "Canonical workflow task",
      actorId: "actor-sqlite",
      safeInput: { canonical: true },
      sourceReceiptIds: [],
      createdAt: "2026-07-13T00:00:00.000Z",
      updatedAt: "2026-07-13T00:00:00.000Z"
    };
    const trigger = {
      id: "trigger-sqlite-canonical",
      workspaceId: workspace.id,
      projectId: project.id,
      scope: "project" as const,
      ownerId: "owner-sqlite",
      actorId: "actor-sqlite",
      surface: "codex" as const,
      kind: "manual" as const,
      managedBy: "code" as const,
      status: "active" as const,
      name: "sqlite-canonical",
      displayName: "SQLite Canonical",
      sourceProvider: "serai",
      sourceEvent: "canonical.test",
      manualOverrideEnabled: false,
      safeConfig: { canonical: true },
      createdAt: "2026-07-13T00:00:00.000Z",
      updatedAt: "2026-07-13T00:00:00.000Z"
    };

    store.appendWorkspace(workspace);
    store.appendProject(project);
    store.appendMemory(memory);
    store.appendWorkflowTask(workflowTask);
    store.appendTriggerRegistration(trigger);

    store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = openEmpty();
    const snapshot = reopened.snapshot();

    expect(snapshot.workspaces.some((item) => item.id === workspace.id)).toBe(true);
    expect(snapshot.projects.some((item) => item.id === project.id)).toBe(true);
    expect(snapshot.memories.some((item) => item.id === memory.id)).toBe(true);
    expect(snapshot.workflowTasks.some((item) => item.id === workflowTask.id)).toBe(true);
    expect(snapshot.triggerRegistrations.some((item) => item.id === trigger.id)).toBe(true);

    reopened.close();
    stores.splice(stores.indexOf(reopened), 1);
    const database = openSqliteDatabase(databasePath);
    try {
      const rows = database.prepare(
        "SELECT event_type, payload_json, payload_hash FROM store_events ORDER BY sequence"
      ).all() as Array<{ event_type: string; payload_json: string; payload_hash: string }>;
      expect(rows.map((row) => row.event_type)).toEqual([
        "workspace",
        "project",
        "memory",
        "workflow_task",
        "trigger_registration"
      ]);
      for (const row of rows) {
        const envelope = JSON.parse(row.payload_json) as { type: string };
        expect(envelope.type).toBe(row.event_type);
        expect(row.payload_hash).toHaveLength(64);
      }
    } finally {
      database.close();
    }
  });

  it("rejects a different caller seed for an existing SQLite journal", () => {
    const store = openEmpty();
    store.appendWorkspace({
      ...createDemoDataset().workspaces[0]!,
      id: "ws-seed-policy",
      name: "Seed Policy"
    });
    store.close();
    stores.splice(stores.indexOf(store), 1);

    const divergentSeed = createEmptyDataset();
    divergentSeed.workspaces.push({
      ...createDemoDataset().workspaces[0]!,
      id: "ws-divergent-seed",
      name: "Divergent Seed"
    });
    expect(() => new SqliteHubStore(divergentSeed, databasePath)).toThrow(
      /seed does not match/
    );
  });

  it("fails closed when a canonical event payload hash does not match", () => {
    const store = openEmpty();
    store.close();
    stores.splice(stores.indexOf(store), 1);

    const database = openSqliteDatabase(databasePath);
    try {
      database.prepare(
        "INSERT INTO store_events(" +
        "transaction_id, transaction_sequence, event_type, entity_id, " +
        "payload_json, payload_hash, created_at" +
        ") VALUES (?, 0, ?, NULL, ?, ?, ?)"
      ).run(
        "tampered-event",
        "workspace",
        JSON.stringify({ type: "workspace", record: { id: "tampered" } }),
        "0".repeat(64),
        "2026-07-13T00:00:00.000Z"
      );
    } finally {
      database.close();
    }

    expect(() => openEmpty()).toThrow(/payload hash verification/);
  });

  it("materializes the normalized seed ledger and preserves receipt-chain backend parity", () => {
    const input = createReceipt({
      id: "70000000-0000-4000-8000-000000000001",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "hub.seed_parity_probe",
      riskLevel: "write",
      status: "executed",
      input: { parity: true }
    });
    const expected = new InMemoryHubStore(createDemoDataset()).appendReceipt(input);
    const sqlite = new SqliteHubStore(createDemoDataset(), databasePath);
    stores.push(sqlite);
    const actual = sqlite.appendReceipt(input);

    expect({
      sequence: actual.sequence,
      previousReceiptHash: actual.previousReceiptHash,
      receiptHash: actual.receiptHash
    }).toEqual({
      sequence: expected.sequence,
      previousReceiptHash: expected.previousReceiptHash,
      receiptHash: expected.receiptHash
    });
    expect(actual.sequence).toBe(5);
  });

  it("preserves absent receipt metadata through idempotent reopen replay", () => {
    const first = openEmpty();
    const original = first.appendReceipt(makeReceipt(
      "71000000-0000-4000-8000-000000000001",
      1,
      { idempotencyKey: "metadata-absence" }
    ));
    expect(original.metadata).toBeUndefined();
    first.close();
    stores.splice(stores.indexOf(first), 1);

    const reopened = openEmpty();
    const replayed = reopened.appendReceipt(makeReceipt(
      "71000000-0000-4000-8000-000000000002",
      2,
      { idempotencyKey: "metadata-absence" }
    ));
    const { receiptHash, ...hashable } = replayed;
    expect(replayed.id).toBe(original.id);
    expect(replayed.metadata).toBeUndefined();
    expect(hashReceipt(hashable)).toBe(receiptHash);
  });

  it("keeps approval request receipt linkage canonical across reopen", () => {
    const first = new SqliteHubStore(createDemoDataset(), databasePath);
    stores.push(first);
    const requested = first.requestApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "github.push_branch",
      reason: "audit-link-reopen",
      riskLevel: "write",
      input: { branch: "canonical-audit" }
    });
    first.close();
    stores.splice(stores.indexOf(first), 1);

    const reopened = new SqliteHubStore(createDemoDataset(), databasePath);
    stores.push(reopened);
    const approval = reopened.snapshot().approvals.find(
      (candidate) => candidate.id === requested.approval.id
    );
    expect(approval?.requestReceiptId).toBe(requested.receipt.id);
    expect(reopened.snapshot().receipts.some(
      (receipt) => receipt.id === requested.receipt.id
    )).toBe(true);
  });

  it("fails closed when an approval projection is altered without a canonical decision", () => {
    const first = new SqliteHubStore(createDemoDataset(), databasePath);
    stores.push(first);
    const requested = first.requestApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "github.delete_branch",
      reason: "must remain pending",
      riskLevel: "destructive",
      input: { branch: "protected" }
    });
    first.close();
    stores.splice(stores.indexOf(first), 1);

    const database = openSqliteDatabase(databasePath);
    try {
      database.exec("DROP TRIGGER approval_requests_transition_guard");
      database.prepare(
        "UPDATE approval_requests SET status = 'approved', reason = 'tampered' WHERE id = ?"
      ).run(requested.approval.id);
    } finally {
      database.close();
    }

    expect(() => new SqliteHubStore(createDemoDataset(), databasePath)).toThrow(
      /approval projection .* diverges from canonical state/
    );
  });

  it("restores a caller-owned seed when constructor replay fails", () => {
    const seed = createEmptyDataset();
    const initialized = new SqliteHubStore(seed, databasePath, { clone: false });
    initialized.close();

    const workspace = {
      ...createDemoDataset().workspaces[0]!,
      id: "ws-constructor-staging",
      name: "Constructor Staging"
    };
    const goodEvent = { type: "workspace" as const, record: workspace };
    const database = openSqliteDatabase(databasePath);
    try {
      const insert = database.prepare(
        "INSERT INTO store_events(" +
        "transaction_id, transaction_sequence, event_type, entity_id, " +
        "payload_json, payload_hash, created_at" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?)"
      );
      insert.run(
        "constructor-staging",
        0,
        "workspace",
        workspace.id,
        JSON.stringify(goodEvent),
        sha256(goodEvent),
        "2026-07-13T00:00:00.000Z"
      );
      insert.run(
        "constructor-staging",
        1,
        "workspace",
        "ws-invalid-after-good",
        JSON.stringify({ type: "workspace", record: { id: "ws-invalid-after-good" } }),
        "0".repeat(64),
        "2026-07-13T00:00:01.000Z"
      );
    } finally {
      database.close();
    }

    expect(() => new SqliteHubStore(seed, databasePath, { clone: false })).toThrow(
      /payload hash verification/
    );
    expect(seed.workspaces).toEqual([]);
  });

  it("journals reservation and release provenance with durable timestamps", async () => {
    const store = new SqliteHubStore(createDemoDataset(), databasePath);
    stores.push(store);
    const requested = store.requestApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      toolName: "github.push_branch",
      reason: "reserve provenance",
      riskLevel: "write",
      input: { branch: "reservation-audit" }
    });
    store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: requested.approval.id,
      decision: "approved",
      decidedBy: "user_avenox",
      ownerOverride: true
    });
    const reservationId = "72000000-0000-4000-8000-000000000001";
    await store.reserveApprovalConsumption(
      requested.approval.id,
      reservationId,
      "2026-07-13T01:00:00.000Z"
    );
    await store.releaseApprovalConsumptionReservation(requested.approval.id, reservationId);
    store.close();
    stores.splice(stores.indexOf(store), 1);

    const database = openSqliteDatabase(databasePath);
    try {
      const events = database.prepare(
        "SELECT event_type, payload_json FROM store_events " +
        "WHERE event_type IN ('approval_reserved', 'approval_released') ORDER BY sequence"
      ).all() as Array<{ event_type: string; payload_json: string }>;
      expect(events.map((event) => event.event_type)).toEqual([
        "approval_reserved",
        "approval_released"
      ]);
      expect(JSON.parse(events[0]!.payload_json)).toMatchObject({
        reservationId,
        reservedAt: "2026-07-13T01:00:00.000Z"
      });
      expect(JSON.parse(events[1]!.payload_json)).toMatchObject({
        receiptId: reservationId,
        reason: "execution-did-not-finalize"
      });
    } finally {
      database.close();
    }
  });

  // Two connections open before either writes, so `stale` decides against an out-of-date
  // projection unless the write path catches up inside its transaction first.
  describe("guarded decisions by a stale second writer", () => {
    const scope = { workspaceId: "ws-sqlite", projectId: "proj-sqlite" };

    it("supersedes the peer's memory and leaves only the latest live after reopen", () => {
      const peer = openEmpty();
      const stale = openEmpty();
      const first = createMemoryRecord({ ...scope, namespace: "project.decision", subject: "stale-db", content: "Postgres." });
      peer.appendMemory(first);
      const latest = createMemoryRecord({
        ...scope, namespace: "project.decision", subject: "stale-db", content: "Supabase Postgres."
      });
      stale.appendMemory(latest);

      const reopened = openEmpty().snapshot().memories.filter((memory) => memory.subject === "stale-db");
      expect(reopened.filter((memory) => !memory.invalidAt).map((memory) => memory.id)).toEqual([latest.id]);
      expect(reopened.find((memory) => memory.id === first.id)?.invalidAt).toBe(latest.createdAt);
      expect(reopened.find((memory) => memory.id === latest.id)?.supersedes).toEqual([first.id]);
      expect(stale.snapshot().memories).toEqual(openEmpty().snapshot().memories);
    });

    it("rejects a losing skill candidate without poisoning later writes", () => {
      const peer = openEmpty();
      const stale = openEmpty();
      const shared = {
        ...scope, name: "Guarded write race", description: "Two writers, one canonical key.",
        triggerReason: "SQLite stale-writer coverage."
      };
      const winner = createSkillCandidate(shared);
      peer.appendSkillCandidate(winner);
      const loser = createSkillCandidate(shared);
      expect(() => stale.appendSkillCandidate(loser)).toThrow(/canonical-key collision/i);
      const unrelated = createSkillCandidate({ ...shared, name: "Independent guarded write" });
      stale.appendSkillCandidate(unrelated);

      expect(openEmpty().snapshot().skills.map((skill) => skill.id).sort()).toEqual([winner.id, unrelated.id].sort());
      expect(stale.snapshot().skills.map((skill) => skill.id).sort()).toEqual([winner.id, unrelated.id].sort());
    });

    it("coalesces a repeated observation into the peer's canonical row", () => {
      const peer = openEmpty();
      const stale = openEmpty();
      const common = {
        ...scope, actorId: "agent-sqlite", sessionId: "session-stale-coalesce", surface: "codex" as const,
        eventName: "PostToolUse" as const, task: "coalesce after catch-up", toolName: "pnpm.test"
      };
      const peerObservation = createSkillForgeObservation({ ...common, sourceReceiptIds: ["receipt_peer"] });
      peer.appendSkillForgeObservation(peerObservation);
      const saved = stale.appendSkillForgeObservation(
        createSkillForgeObservation({ ...common, sourceReceiptIds: ["receipt_stale"] })
      );

      const reopened = openEmpty().snapshot().skillForgeObservations;
      expect(reopened.map((observation) => observation.id)).toEqual([peerObservation.id]);
      expect(saved.id).toBe(peerObservation.id);
      expect(reopened[0]!.sourceReceiptIds).toEqual(expect.arrayContaining(["receipt_peer", "receipt_stale"]));
      expect(reopened[0]!.metadata?.occurrenceCount).toBe(2);
    });
  });

  it("maintains receipt projection parity when revoking an enrollment with provisional receipts", async () => {
    const store = openEmpty();
    const tokenHash = sha256("test-agent-token");
    const enrolled = await store.enrollAgent({
      surface: "codex",
      label: "Codex",
      displayName: "Codex",
      tokenHash,
      tokenPreview: "sat_preview",
      claimCodeHash: sha256("test-claim-code"),
      claimCodePreview: "SERAI-TEST"
    });
    const provisionalWs = enrolled.enrollment.provisionalWorkspaceId!;

    const firstReceipt = store.appendReceipt(
      createReceipt({
        workspaceId: provisionalWs,
        actorId: enrolled.enrollment.agentId,
        toolName: "hub_hook_SessionStart",
        riskLevel: "write",
        status: "executed",
        input: { task: "init" }
      })
    );

    const { approval, receipt: approvalReceipt } = store.requestApproval({
      workspaceId: provisionalWs,
      actorId: enrolled.enrollment.agentId,
      toolName: "hub_disconnect",
      reason: "Retain the decided request after workspace retirement",
      riskLevel: "destructive",
      input: { purge: true }
    });
    const decision = store.decideApproval({
      workspaceId: provisionalWs,
      actorId: enrolled.enrollment.agentId,
      approvalId: approval.id,
      decision: "approved",
      decidedBy: SYSTEM_OWNER_ID,
      ownerOverride: true
    });
    const effectReceipt = store.appendReceipt(createReceipt({
      workspaceId: provisionalWs,
      actorId: enrolled.enrollment.agentId,
      approvalId: approval.id,
      toolName: approval.toolName,
      riskLevel: approval.riskLevel,
      status: "executed",
      input: { purge: true }
    }));
    await expect(store.reserveApprovalConsumption(approval.id, effectReceipt.id)).resolves.toBeDefined();
    const decidedApproval = store.consumeApproval(approval.id, effectReceipt.id);
    expect(decidedApproval?.consumedReceiptId).toBe(effectReceipt.id);

    // Revoke the enrollment in the holding pen
    await store.revokeAgentEnrollment({
      enrollmentId: enrolled.enrollment.id,
      tokenHash
    });

    // Appending a subsequent receipt must maintain parity and hash chain continuity
    const secondReceipt = store.appendReceipt(
      createReceipt({
        workspaceId: provisionalWs,
        actorId: enrolled.enrollment.agentId,
        toolName: "hub_disconnect",
        riskLevel: "destructive",
        status: "executed",
        input: { purge: true }
      })
    );

    expect(secondReceipt.sequence).toBe((effectReceipt.sequence ?? 0) + 1);
    expect(effectReceipt.sequence).toBe((firstReceipt.sequence ?? 0) + 3);
    expect(secondReceipt.previousReceiptHash).toBe(effectReceipt.receiptHash);

    // Close and reopen the database in a fresh store to verify startup parity checks pass
    store.close();
    stores.splice(stores.indexOf(store), 1);

    const reopened = openEmpty();
    const snapshotReceipts = reopened.snapshot().receipts;
    expect(snapshotReceipts).toHaveLength(5);
    expect(snapshotReceipts[0]!.id).toBe(firstReceipt.id);
    expect(snapshotReceipts[1]!.id).toBe(approvalReceipt.id);
    expect(snapshotReceipts[2]!.id).toBe(decision.receipt.id);
    expect(snapshotReceipts[3]!.id).toBe(effectReceipt.id);
    expect(snapshotReceipts[4]!.id).toBe(secondReceipt.id);
    expect(reopened.snapshot().approvals.find((row) => row.id === approval.id)).toEqual(decidedApproval);
    expect(reopened.snapshot().approvals.find((row) => row.id === approval.id)?.consumedReceiptId).toBe(effectReceipt.id);
  });
});
