import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReceipt, sha256 } from "../src/receipt.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { receiptLedgerKey, recomputeReceiptHash } from "../src/store/internal.js";
import { openSqliteDatabase, type SqliteDatabase } from "../src/store/sqlite-schema.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { ToolCallReceipt } from "../src/types.js";

// The SQLite store answers "is this id already in the ledger" and "what is this ledger's head"
// from an index instead of scanning the receipts array. These tests hold that index to the
// scan it replaced: a reference replay written the old way (linear duplicate search, backwards
// head search) must reach the same verdict, with the same message, on journals that carry a
// duplicate id, a gap, and receipts edited with and without a matching self-hash.

const LEDGERS = ["ledger-a", "ledger-b", "ledger-c"] as const;
const RECEIPT_COUNT = 12;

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
    input: { index }
  });
}

interface ReceiptEventRow { sequence: number; record: ToolCallReceipt }

function receiptEvents(database: SqliteDatabase): ReceiptEventRow[] {
  const rows = database.prepare(
    "SELECT sequence, payload_json FROM store_events WHERE event_type = 'receipt' ORDER BY sequence"
  ).all() as Array<{ sequence: number; payload_json: string }>;
  return rows.map((row) => ({
    sequence: row.sequence,
    record: (JSON.parse(row.payload_json) as { record: ToolCallReceipt }).record
  }));
}

/** The pre-index algorithm, kept verbatim as the oracle: scan for the id, walk back for the head. */
function linearReplayVerdict(events: readonly ReceiptEventRow[]): string | undefined {
  const receipts: ToolCallReceipt[] = [];
  for (const { sequence, record } of events) {
    const label = `canonical event ${sequence}`;
    if (receipts.some((candidate) => candidate.id === record.id)) {
      return `${label} duplicates receipt id ${record.id}.`;
    }
    const key = receiptLedgerKey(record);
    let prior: ToolCallReceipt | undefined;
    for (let index = receipts.length - 1; index >= 0; index -= 1) {
      const candidate = receipts[index];
      if (candidate && receiptLedgerKey(candidate) === key) {
        prior = candidate;
        break;
      }
    }
    if (record.sequence !== (prior?.sequence ?? 0) + 1 || record.previousReceiptHash !== prior?.receiptHash) {
      return `${label} breaks receipt-chain continuity.`;
    }
    if (recomputeReceiptHash(record).receiptHash !== record.receiptHash) {
      return `${label} failed internal receipt-hash verification.`;
    }
    receipts.push(record);
  }
  return undefined;
}

function thrownMessage(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return undefined;
}

describe("SqliteHubStore receipt replay matches the linear scan it replaced", () => {
  let directory: string;
  let databasePath: string;
  const stores: SqliteHubStore[] = [];

  beforeEach(() => {
    directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-sqlite-replay-")));
    databasePath = join(directory, "hub.sqlite");
  });

  afterEach(() => {
    for (const store of stores.splice(0)) {
      try {
        store.close();
      } catch {
        // A test may close a store before tampering with its file.
      }
    }
    rmSync(directory, { recursive: true, force: true });
  });

  function open<T extends SqliteHubStore = SqliteHubStore>(
    Store: new (seed: ReturnType<typeof createEmptyDataset>, path: string) => T =
      SqliteHubStore as unknown as new (seed: ReturnType<typeof createEmptyDataset>, path: string) => T
  ): T {
    const store = new Store(createEmptyDataset(), databasePath);
    stores.push(store);
    return store;
  }

  function close(store: SqliteHubStore): void {
    store.close();
    stores.splice(stores.indexOf(store), 1);
  }

  /** Three interleaved ledgers: receipt `eq-N` is entry `floor(N / 3) + 1` of `LEDGERS[N % 3]`. */
  function writeJournal(): ToolCallReceipt[] {
    const writer = open();
    for (let index = 0; index < RECEIPT_COUNT; index += 1) {
      writer.appendReceipt(makeReceipt(`eq-${index}`, index, LEDGERS[index % LEDGERS.length]!));
    }
    const receipts = writer.snapshot().receipts;
    close(writer);
    return receipts;
  }

  /**
   * Edit the file the way an attacker with write access (or a corrupting bug) could: the schema's
   * append-only and chain triggers are dropped first, so what is left standing is only the
   * store's own verification on open.
   */
  function tamper<T>(edit: (database: SqliteDatabase) => T): T {
    const database = openSqliteDatabase(databasePath);
    try {
      for (const trigger of [
        "store_events_update_guard",
        "store_events_delete_guard",
        "store_events_receipt_projection_guard",
        "tool_call_receipts_update_guard",
        "tool_call_receipts_delete_guard",
        "tool_call_receipts_chain_guard"
      ]) {
        database.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
      }
      return edit(database);
    } finally {
      database.close();
    }
  }

  function insertReceiptEvent(database: SqliteDatabase, record: ToolCallReceipt): number {
    const event = { type: "receipt", record };
    const result = database.prepare(
      "INSERT INTO store_events(" +
      "transaction_id, transaction_sequence, event_type, entity_id, " +
      "payload_json, payload_hash, created_at" +
      ") VALUES (?, 0, 'receipt', ?, ?, ?, ?)"
    ).run(
      `tamper-${record.id}-${record.sessionId}`,
      record.id,
      JSON.stringify(event),
      sha256(event),
      "2026-10-05T00:00:00.000Z"
    );
    return Number(result.lastInsertRowid);
  }

  /** Rewrite one receipt in the journal AND its projection row, with a valid event payload hash. */
  function rewriteReceipt(database: SqliteDatabase, target: ReceiptEventRow, record: ToolCallReceipt): void {
    const event = { type: "receipt", record };
    database.prepare(
      "UPDATE store_events SET payload_json = ?, payload_hash = ? WHERE sequence = ?"
    ).run(JSON.stringify(event), sha256(event), target.sequence);
    database.prepare(
      "UPDATE tool_call_receipts SET tool_name = ?, receipt_hash = ?, previous_receipt_hash = ?, sequence = ? " +
      "WHERE id = ?"
    ).run(
      record.toolName,
      record.receiptHash ?? null,
      record.previousReceiptHash ?? null,
      record.sequence ?? null,
      record.id
    );
  }

  function eventFor(database: SqliteDatabase, id: string): ReceiptEventRow {
    const found = receiptEvents(database).find((row) => row.record.id === id);
    if (!found) throw new Error(`fixture journal has no receipt ${id}`);
    return found;
  }

  const scenarios: Array<{
    name: string;
    edit?: (database: SqliteDatabase) => void;
    expected: RegExp | undefined;
    failsAt?: string;
  }> = [
    { name: "an untampered interleaved journal", expected: undefined },
    {
      name: "a second copy of an earlier receipt event",
      edit: (database) => { insertReceiptEvent(database, eventFor(database, "eq-0").record); },
      expected: /^canonical event \d+ duplicates receipt id eq-0\.$/
    },
    {
      name: "an existing id reissued as a clean first entry of a new ledger",
      edit: (database) => {
        insertReceiptEvent(database, recomputeReceiptHash({
          ...makeReceipt("eq-4", 99, "ledger-fresh"),
          sequence: 1,
          previousReceiptHash: undefined
        }));
      },
      expected: /^canonical event \d+ duplicates receipt id eq-4\.$/
    },
    {
      name: "a gap where a mid-chain receipt was removed",
      edit: (database) => {
        const removed = eventFor(database, "eq-3");
        database.prepare("DELETE FROM store_events WHERE sequence = ?").run(removed.sequence);
        database.prepare("DELETE FROM tool_call_receipts WHERE id = ?").run("eq-3");
      },
      expected: /^canonical event \d+ breaks receipt-chain continuity\.$/,
      failsAt: "eq-6"
    },
    {
      name: "a receipt edited without re-signing it",
      edit: (database) => {
        const target = eventFor(database, "eq-4");
        rewriteReceipt(database, target, { ...target.record, toolName: "hub.sqlite_probe_edited" });
      },
      expected: /^canonical event \d+ failed internal receipt-hash verification\.$/,
      failsAt: "eq-4"
    },
    {
      name: "a receipt edited and re-signed, which only its successor can expose",
      edit: (database) => {
        const target = eventFor(database, "eq-4");
        rewriteReceipt(database, target, recomputeReceiptHash({ ...target.record, toolName: "hub.sqlite_probe_edited" }));
      },
      expected: /^canonical event \d+ breaks receipt-chain continuity\.$/,
      failsAt: "eq-7"
    },
    {
      name: "a receipt re-signed onto another ledger's head",
      edit: (database) => {
        const target = eventFor(database, "eq-5");
        const foreignHead = eventFor(database, "eq-4").record;
        rewriteReceipt(database, target, recomputeReceiptHash({
          ...target.record,
          previousReceiptHash: foreignHead.receiptHash
        }));
      },
      expected: /^canonical event \d+ breaks receipt-chain continuity\.$/,
      failsAt: "eq-5"
    },
    {
      name: "a receipt re-signed with a skipped sequence number",
      edit: (database) => {
        const target = eventFor(database, "eq-5");
        rewriteReceipt(database, target, recomputeReceiptHash({ ...target.record, sequence: 9 }));
      },
      expected: /^canonical event \d+ breaks receipt-chain continuity\.$/,
      failsAt: "eq-5"
    }
  ];

  it.each(scenarios)("reaches the linear scan's verdict on open: $name", ({ edit, expected, failsAt }) => {
    const written = writeJournal();
    const events = tamper((database) => {
      edit?.(database);
      return receiptEvents(database);
    });

    const verdict = linearReplayVerdict(events);
    if (expected) expect(verdict).toMatch(expected);
    else expect(verdict).toBeUndefined();
    if (failsAt) {
      const failing = events.find((row) => row.record.id === failsAt)!;
      expect(verdict).toContain(`canonical event ${failing.sequence} `);
    }

    if (verdict === undefined) {
      const reopened = open();
      expect(reopened.snapshot().receipts).toEqual(written);
      return;
    }
    expect(thrownMessage(() => open())).toBe(verdict);
  });

  it.each(scenarios.filter((scenario) => scenario.name.includes("copy") || scenario.name.includes("reissued")))(
    "reaches the same verdict on a reader that indexed the journal before the edit: $name",
    ({ edit, expected }) => {
      const written = writeJournal();
      // The reader replays the clean journal first, so the duplicate has to be caught by the
      // index it maintained incrementally, not by one rebuilt from scratch.
      const reader = open();
      const events = tamper((database) => {
        edit!(database);
        return receiptEvents(database);
      });
      const verdict = linearReplayVerdict(events);
      expect(verdict).toMatch(expected!);

      expect(thrownMessage(() => reader.syncFromDisk())).toBe(verdict);
      expect(reader.snapshot().receipts).toEqual(written);
      // The refused event must leave nothing behind in the index: the same sync is refused for
      // the same reason, and the reader still holds exactly the clean ledger.
      expect(thrownMessage(() => reader.syncFromDisk())).toBe(verdict);
      expect(reader.snapshot().receipts).toEqual(written);
    }
  );

  it("still refuses a duplicate id for a row that reached the receipts array around the index", () => {
    class DirectPushStore extends SqliteHubStore {
      pushWithoutIndexing(receipt: ToolCallReceipt): void {
        this.dataset.receipts.push(receipt);
      }
    }
    const reader = open(DirectPushStore);
    const writer = open();
    writer.appendReceipt(makeReceipt("guard-first", 1, "ledger-a"));
    reader.syncFromDisk();

    // Nothing in the store appends this way today. The index is only an optimisation, so a
    // future direct push must cost a rebuild, never a missed duplicate.
    reader.pushWithoutIndexing(recomputeReceiptHash({
      ...makeReceipt("guard-duplicate", 2, "ledger-b"),
      sequence: 1,
      previousReceiptHash: undefined
    }));
    writer.appendReceipt(makeReceipt("guard-duplicate", 3, "ledger-c"));

    expect(thrownMessage(() => reader.syncFromDisk()))
      .toMatch(/^canonical event \d+ duplicates receipt id guard-duplicate\.$/);
  });
});
