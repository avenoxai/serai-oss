import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sha256 } from "../src/receipt.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { recomputeReceiptHash } from "../src/store/internal.js";
import { openSqliteDatabase, type SqliteDatabase } from "../src/store/sqlite-schema.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { ToolCallReceipt } from "../src/types.js";
import {
  RECEIPT_SHAPES,
  expectReceiptChain,
  expectReceiptShape,
  generatedReceiptShapes,
  jsonForm,
  shapedReceipt,
  type ReceiptShape,
  type ReceiptShapeMode
} from "./helpers/receipt-shapes.js";

// The SQLite store keeps a receipt twice: as JSON text inside the canonical `store_events`
// journal, and as a constrained `tool_call_receipts` projection row whose `metadata_json` column
// cannot be NULL (so an omitted `metadata` is recorded by `metadata_present = 0`). On open it
// re-verifies every receipt against its own hash. These tests hold both halves of that contract
// across a close-and-reopen: no signed shape may stop verifying (the audit chain stays readable),
// and no stored shape may be swapped for another one that still verifies.

const SHAPES: readonly ReceiptShape[] = [...RECEIPT_SHAPES, ...generatedReceiptShapes(40)];

function base(index: number) {
  return {
    id: `shape-${index}`,
    workspaceId: "ws-shape",
    projectId: "proj-shape",
    actorId: "actor-shape",
    sessionId: "session-shape",
    toolName: "hub.receipt_shape_probe",
    riskLevel: "write" as const,
    status: "executed" as const,
    input: { index }
  };
}

interface ProjectionRow {
  id: string;
  receipt_hash: string;
  metadata_json: string;
  metadata_present: number;
  safe_summary_json: string | null;
}

describe("SqliteHubStore receipt shapes across close and reopen", () => {
  let directory: string;
  let databasePath: string;
  const stores: SqliteHubStore[] = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T21:33:43.120Z"));
    directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-sqlite-shape-")));
    databasePath = join(directory, "hub.sqlite");
  });

  afterEach(() => {
    for (const store of stores.splice(0)) {
      try {
        store.close();
      } catch {
        // A test may close a store before editing its file.
      }
    }
    rmSync(directory, { recursive: true, force: true });
    vi.useRealTimers();
  });

  function open(): SqliteHubStore {
    const store = new SqliteHubStore(createEmptyDataset(), databasePath);
    stores.push(store);
    return store;
  }

  function close(store: SqliteHubStore): void {
    store.close();
    stores.splice(stores.indexOf(store), 1);
  }

  function reopenedReceipts(): ToolCallReceipt[] {
    const reader = open();
    const receipts = reader.snapshot().receipts;
    close(reader);
    return receipts;
  }

  /** Edit the file with the schema's append-only and chain triggers out of the way. */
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

  function thrownMessage(run: () => unknown): string | undefined {
    try {
      run();
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    return undefined;
  }

  /** Rewrite one journaled receipt and re-seal the event's own payload hash over the edit. */
  function rewriteJournaledReceipt(
    database: SqliteDatabase,
    receiptId: string,
    edit: (record: ToolCallReceipt) => ToolCallReceipt
  ): void {
    const rows = database.prepare(
      "SELECT sequence, payload_json FROM store_events WHERE event_type = 'receipt' ORDER BY sequence"
    ).all() as Array<{ sequence: number; payload_json: string }>;
    const row = rows.find((candidate) =>
      (JSON.parse(candidate.payload_json) as { record: ToolCallReceipt }).record.id === receiptId
    );
    if (!row) throw new Error(`no journaled receipt ${receiptId}`);
    const event = JSON.parse(row.payload_json) as { type: "receipt"; record: ToolCallReceipt };
    const edited = { ...event, record: edit(event.record) };
    database.prepare("UPDATE store_events SET payload_json = ?, payload_hash = ? WHERE sequence = ?")
      .run(JSON.stringify(edited), sha256(edited), row.sequence);
  }

  it.each<ReceiptShapeMode>(["minted", "raw"])(
    "keeps every %s receipt shape verifying, chained and unchanged",
    (mode) => {
      const writer = open();
      const appended = SHAPES.map((shape, index) => shapedReceipt(base(index), shape, mode));
      const written = appended.map((receipt) => writer.appendReceipt(receipt));
      close(writer);

      // What the append handed back is already the durable receipt.
      expectReceiptChain(written);

      const reopened = reopenedReceipts();
      expect(reopened.map((receipt) => receipt.id)).toEqual(appended.map((receipt) => receipt.id));
      expectReceiptChain(reopened);
      reopened.forEach((receipt, index) => {
        const label = `${mode} / ${SHAPES[index]!.label}`;
        expect(receipt.receiptHash, `${label}: hash moved across the round trip`).toBe(written[index]!.receiptHash);
        expect(receipt, `${label}: receipt changed across the round trip`).toStrictEqual(written[index]);
        expectReceiptShape(receipt, appended[index]!, label);
      });

      // The constrained projection carries the same hashes and records omission explicitly.
      const projection = tamper((database) => database.prepare(
        "SELECT id, receipt_hash, metadata_json, metadata_present, safe_summary_json " +
        "FROM tool_call_receipts ORDER BY sequence"
      ).all() as ProjectionRow[]);
      expect(projection.map((row) => row.receipt_hash)).toEqual(reopened.map((receipt) => receipt.receiptHash));
      projection.forEach((row, index) => {
        const metadata = appended[index]!.metadata;
        const safeSummary = appended[index]!.safeSummary;
        expect(row.metadata_present).toBe(metadata === undefined ? 0 : 1);
        expect(JSON.parse(row.metadata_json)).toStrictEqual(jsonForm(metadata ?? {}));
        expect(row.safe_summary_json === null ? undefined : JSON.parse(row.safe_summary_json))
          .toStrictEqual(jsonForm(safeSummary));
      });
    }
  );

  it("signs the stored JSON form of values that serialise differently from their in-memory shape", () => {
    // A Date (or any value with toJSON) is one thing in memory and another as JSON text. The
    // receipt has to be signed over the form that is stored, or it can never verify again.
    const instant = new Date("2026-01-02T03:04:05.678Z");
    const metadata = {
      at: instant,
      nested: { at: instant, list: [instant] },
      custom: { toJSON: () => ({ rendered: true }) }
    };
    const writer = open();
    const first = writer.appendReceipt(shapedReceipt(base(0), { label: "date", metadata }, "raw"));
    const second = writer.appendReceipt(shapedReceipt(base(1), { label: "after", metadata: undefined }, "raw"));
    close(writer);

    expect(first.metadata).toStrictEqual({
      at: "2026-01-02T03:04:05.678Z",
      nested: { at: "2026-01-02T03:04:05.678Z", list: ["2026-01-02T03:04:05.678Z"] },
      custom: { rendered: true }
    });
    expectReceiptChain([first, second]);

    const reopened = reopenedReceipts();
    expectReceiptChain(reopened);
    expect(reopened).toStrictEqual([first, second]);
  });

  it("returns the held receipt when a receipt with such values is appended again", () => {
    const receipt = shapedReceipt(
      { ...base(0), idempotencyKey: "shape-replay" },
      { label: "date", metadata: { at: new Date("2026-01-02T03:04:05.678Z") } },
      "raw"
    );
    const writer = open();
    const first = writer.appendReceipt(receipt);
    const again = writer.appendReceipt(receipt);
    close(writer);

    expect(again).toStrictEqual(first);
    expect(reopenedReceipts()).toStrictEqual([first]);
  });

  describe("a stored shape cannot be swapped for another", () => {
    function writeLedger(): ToolCallReceipt[] {
      const writer = open();
      const written = [
        writer.appendReceipt(shapedReceipt(base(0), { label: "omitted", metadata: undefined }, "minted")),
        writer.appendReceipt(shapedReceipt(base(1), { label: "empty", metadata: {} }, "minted")),
        writer.appendReceipt(shapedReceipt(base(2), { label: "populated", metadata: { list: [null] } }, "minted"))
      ];
      close(writer);
      return written;
    }

    it.each([
      ["omitted metadata presented as an empty object", "shape-0", "UPDATE tool_call_receipts SET metadata_present = 1 WHERE id = ?"],
      ["empty metadata presented as omitted", "shape-1", "UPDATE tool_call_receipts SET metadata_present = 0 WHERE id = ?"],
      ["populated metadata presented as omitted", "shape-2", "UPDATE tool_call_receipts SET metadata_present = 0 WHERE id = ?"],
      ["populated metadata emptied", "shape-2", "UPDATE tool_call_receipts SET metadata_json = '{}' WHERE id = ?"],
      ["a null array member presented as absent", "shape-2", "UPDATE tool_call_receipts SET metadata_json = '{\"list\":[]}' WHERE id = ?"],
      ["an absent safe summary presented as empty", "shape-0", "UPDATE tool_call_receipts SET safe_summary_json = '{}' WHERE id = ?"]
    ])("refuses the projection when it shows %s", (_label, receiptId, statement) => {
      writeLedger();
      tamper((database) => database.prepare(statement).run(receiptId));

      expect(thrownMessage(open)).toMatch(/^SQLite (canonical receipt event \d+ does not match its constrained projection|receipt projection shape-\d diverges from canonical state)\.$/u);
    });

    it.each([
      ["omitted metadata rewritten as an empty object", "shape-0", (record: ToolCallReceipt) => ({ ...record, metadata: {} })],
      ["empty metadata rewritten as omitted", "shape-1", ({ metadata: _metadata, ...record }: ToolCallReceipt) => record as ToolCallReceipt],
      ["a null array member rewritten as absent", "shape-2", (record: ToolCallReceipt) => ({ ...record, metadata: { list: [] } })],
      ["an absent safe summary rewritten as empty", "shape-0", (record: ToolCallReceipt) => ({ ...record, safeSummary: {} })]
    ])("refuses the journal and projection when both show %s", (_label, receiptId, edit) => {
      writeLedger();
      tamper((database) => {
        rewriteJournaledReceipt(database, receiptId, edit);
        const edited = edit({ id: receiptId } as ToolCallReceipt);
        database.prepare(
          "UPDATE tool_call_receipts SET metadata_json = ?, metadata_present = ?, safe_summary_json = ? WHERE id = ?"
        ).run(
          JSON.stringify(edited.metadata ?? {}),
          edited.metadata === undefined ? 0 : 1,
          edited.safeSummary === undefined ? null : JSON.stringify(edited.safeSummary),
          receiptId
        );
      });

      expect(thrownMessage(open)).toMatch(/^canonical event \d+ failed internal receipt-hash verification\.$/u);
    });

    it("refuses a receipt re-signed over the swapped shape because the next link no longer matches", () => {
      writeLedger();
      tamper((database) => {
        rewriteJournaledReceipt(database, "shape-0", (record) => recomputeReceiptHash({ ...record, metadata: {} }));
        const resigned = (JSON.parse((database.prepare(
          "SELECT payload_json FROM store_events WHERE event_type = 'receipt' ORDER BY sequence LIMIT 1"
        ).get() as { payload_json: string }).payload_json) as { record: ToolCallReceipt }).record;
        database.prepare(
          "UPDATE tool_call_receipts SET metadata_present = 1, receipt_hash = ? WHERE id = 'shape-0'"
        ).run(resigned.receiptHash);
      });

      expect(thrownMessage(open)).toMatch(/^canonical event \d+ breaks receipt-chain continuity\.$/u);
    });
  });
});
