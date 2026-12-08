import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { sha256 } from "../src/receipt.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { openSqliteDatabase } from "../src/store/sqlite-schema.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import type { HubActor } from "../src/types.js";
import { RECEIPT_SHAPES, generatedReceiptShapes, jsonForm } from "./helpers/receipt-shapes.js";

// The SQLite journal keeps each canonical event as JSON text beside a hash of its payload, and
// every open recomputes that hash from the stored text. An event written inside an open
// transaction reaches the journal as the caller's live object, so the hash has to be taken over
// the JSON form that is stored: otherwise a value that serialises differently from its in-memory
// shape leaves a row the file's own verifier refuses, and the store can no longer be opened.

interface EventRow { sequence: number; event_type: string; payload_json: string; payload_hash: string }

function actor(index: number, metadata?: Record<string, unknown>): HubActor {
  return {
    id: `actor-${index}`,
    workspaceId: "ws-event",
    ownerId: "owner-event",
    surface: "cli",
    label: `Actor ${index}`,
    runtimeFamily: "coding-agent",
    connectionMode: "cli",
    capabilities: [],
    displayName: `Actor ${index}`,
    ...(metadata === undefined ? {} : { metadata })
  };
}

class FixtureStore extends SqliteHubStore {
  seedActors(actors: HubActor[]): void {
    // Exercise every real append and its live, transaction-bound journal payload. This
    // corpus checks event JSON/hashes, not repeated full rollback copies during setup.
    this.mutate(() => {
      for (const record of actors) this.appendActor(record);
    });
  }
}

describe("SqliteHubStore canonical event payload hashes", () => {
  let directory: string;
  let databasePath: string;
  const stores: SqliteHubStore[] = [];

  beforeEach(() => {
    directory = realpathSync(mkdtempSync(join(tmpdir(), "serai-sqlite-event-form-")));
    databasePath = join(directory, "hub.sqlite");
  });

  afterEach(() => {
    for (const store of stores.splice(0)) {
      try {
        store.close();
      } catch {
        // Already closed by the test before it reopened the file.
      }
    }
    rmSync(directory, { recursive: true, force: true });
  });

  function open(): FixtureStore {
    const store = new FixtureStore(createEmptyDataset(), databasePath);
    stores.push(store);
    return store;
  }

  function eventRows(): EventRow[] {
    const database = openSqliteDatabase(databasePath);
    try {
      return database.prepare(
        "SELECT sequence, event_type, payload_json, payload_hash FROM store_events ORDER BY sequence"
      ).all() as unknown as EventRow[];
    } finally {
      database.close();
    }
  }

  const instant = new Date("2026-01-02T03:04:05.678Z");
  it.each<[string, () => Record<string, unknown>]>([
    ["a Date", () => ({ at: instant })],
    ["a nested Date", () => ({ outer: { list: [instant] } })],
    ["a toJSON", () => ({ custom: { hidden: 1, toJSON: () => ({ rendered: true }) } })],
    ["a toJSON that renders nothing", () => ({ kept: 1, gone: { toJSON: () => undefined } })],
    ["boxed primitives", () => ({ number: new Number(7), text: new String("seven") })],
    // JSON.stringify consults toJSON on a function too; the live hash would keep its key order.
    ["a function whose toJSON renders an unsorted record", () => ({ call: Object.assign(() => 1, { toJSON: () => ({ b: 1, a: 2 }) }) })]
  ])("reopens a journal whose transaction-bound event carried %s", (_label, metadata) => {
    const writer = open();
    // appendActor journals inside the store's own transaction: the public path that hands the
    // journal a live record rather than a detached copy.
    writer.appendActor(actor(0, metadata()));
    writer.appendActor(actor(1));
    writer.close();

    const rows = eventRows();
    expect(rows.map((row) => row.event_type)).toEqual(["actor", "actor"]);
    for (const row of rows) {
      expect(sha256(JSON.parse(row.payload_json)), `event ${row.sequence}`).toBe(row.payload_hash);
    }

    const reopened = open();
    expect(reopened.snapshot().actors).toEqual([jsonForm(actor(0, metadata())), actor(1)]);
    // And it stays writable: the next event chains onto a journal that verifies.
    reopened.appendActor(actor(2));
    reopened.close();
    expect(open().snapshot().actors.map((item) => item.id)).toEqual(["actor-0", "actor-1", "actor-2"]);
  });

  it("hashes every JSON-stable event exactly as before", () => {
    const shapes = [...RECEIPT_SHAPES, ...generatedReceiptShapes(120)];
    const actors = shapes.map((shape, index) => actor(index, shape.metadata));
    const writer = open();
    writer.seedActors(actors);
    writer.close();

    const rows = eventRows();
    expect(rows).toHaveLength(actors.length);
    rows.forEach((row, index) => {
      const label = shapes[index]!.label;
      expect(row.sequence, label).toBe(index + 1);
      expect(row.event_type, label).toBe("actor");
      // The hash this store recorded before: one taken over the live event object as handed in.
      expect(row.payload_hash, label).toBe(sha256({ type: "actor", record: actors[index] }));
      expect(row.payload_json, label).toBe(JSON.stringify({ type: "actor", record: actors[index] }));
      expect(sha256(JSON.parse(row.payload_json)), label).toBe(row.payload_hash);
    });
    expect(open().snapshot().actors).toEqual(jsonForm(actors));
  });
});
