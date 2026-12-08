import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
  SQLITE_SCHEMA_VERSION,
  openSqliteDatabase,
  type SqliteDatabase
} from "../src/store/sqlite-schema.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const HASH_D = "d".repeat(64);
const NOW = "2026-07-13T05:00:00.000Z";

interface ReceiptSeed {
  id: string;
  sequence: number;
  receiptHash: string;
  previousReceiptHash?: string;
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
  sessionId?: string;
  approvalId?: string;
  idempotencyKey?: string;
}

function insertReceipt(database: SqliteDatabase, input: ReceiptSeed): void {
  database.prepare(`
    INSERT INTO tool_call_receipts (
      id,
      workspace_id,
      project_id,
      actor_id,
      session_id,
      approval_id,
      tool_name,
      risk,
      input_hash,
      output_hash,
      status,
      previous_receipt_hash,
      receipt_hash,
      idempotency_key,
      request_hash,
      sequence,
      safe_summary_json,
      metadata_json,
      started_at,
      completed_at
    ) VALUES (
      @id,
      @workspaceId,
      @projectId,
      @actorId,
      @sessionId,
      @approvalId,
      'hub.sqlite_schema_test',
      'write',
      @inputHash,
      NULL,
      'executed',
      @previousReceiptHash,
      @receiptHash,
      @idempotencyKey,
      @requestHash,
      @sequence,
      NULL,
      '{}',
      @startedAt,
      @completedAt
    )
  `).run({
    id: input.id,
    workspaceId: input.workspaceId ?? "ws-sqlite",
    projectId: input.projectId ?? "project-sqlite",
    actorId: input.actorId ?? "actor-sqlite",
    sessionId: input.sessionId ?? "session-sqlite",
    approvalId: input.approvalId ?? null,
    inputHash: HASH_A,
    previousReceiptHash: input.previousReceiptHash ?? null,
    receiptHash: input.receiptHash,
    idempotencyKey: input.idempotencyKey ?? null,
    requestHash: `request-${input.id}`,
    sequence: input.sequence,
    startedAt: NOW,
    completedAt: NOW
  });
}

function insertApproval(
  database: SqliteDatabase,
  id: string,
  status: "pending" | "approved" = "approved"
): void {
  database.prepare(`
    INSERT INTO approval_requests (
      id,
      workspace_id,
      project_id,
      actor_id,
      session_id,
      tool_name,
      reason,
      risk,
      status,
      request_hash,
      input_hash,
      requested_at,
      metadata_json
    ) VALUES (
      ?,
      'ws-sqlite',
      'project-sqlite',
      'actor-sqlite',
      'approval-session',
      'hub.sqlite_approval_test',
      'exercise one-time reservation',
      'write',
      ?,
      ?,
      ?,
      ?,
      '{}'
    )
  `).run(id, status, `request-${id}`, HASH_A, NOW);
}

describe("SQLite durable schema", () => {
  let directory: string;
  let database: SqliteDatabase;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "serai-sqlite-schema-"));
    database = openSqliteDatabase(join(directory, "hub.sqlite"));
  });

  afterEach(() => {
    if (database.open) database.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("applies the required durability pragmas and records the schema migration", () => {
    expect(String(database.pragma("journal_mode", { simple: true })).toLowerCase()).toBe("wal");
    expect(Number(database.pragma("foreign_keys", { simple: true }))).toBe(1);
    expect(Number(database.pragma("synchronous", { simple: true }))).toBe(2);
    expect(Number(database.pragma("busy_timeout", { simple: true }))).toBe(DEFAULT_SQLITE_BUSY_TIMEOUT_MS);
    expect(Number(database.pragma("user_version", { simple: true }))).toBe(SQLITE_SCHEMA_VERSION);

    expect(
      database
        .prepare("SELECT version, name FROM schema_migrations ORDER BY version")
        .all()
    ).toEqual([
      { version: 1, name: "initial_local_durable_store" },
      { version: 2, name: "sqlite_store_seed_identity" },
      { version: 3, name: "sqlite_store_sidecar_records" },
      { version: 4, name: "sqlite_projection_hardening" },
      { version: 5, name: "sqlite_approval_multi_consume_parity" },
      { version: 6, name: "sqlite_import_genesis_archive" }
    ]);
  });

  it("migrates a version-1 database forward to the seed identity schema", () => {
    database.exec("DROP TABLE store_sidecar_records");
    database.exec("DROP TABLE store_seed_identity");
    database.prepare("DELETE FROM schema_migrations WHERE version > 1").run();
    database.pragma("user_version = 1");
    database.close();

    database = openSqliteDatabase(join(directory, "hub.sqlite"));
    expect(Number(database.pragma("user_version", { simple: true }))).toBe(SQLITE_SCHEMA_VERSION);
    expect(database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'store_seed_identity'"
    ).get()).toEqual({ name: "store_seed_identity" });
    expect(database.prepare(
      "SELECT name FROM schema_migrations WHERE version = 2"
    ).get()).toEqual({ name: "sqlite_store_seed_identity" });
  });

  it("rejects a legacy v1 event journal without advancing or stranding the schema", () => {
    const path = join(directory, "hub.sqlite");
    database.exec("DROP TABLE store_seed_identity");
    database.prepare("DELETE FROM schema_migrations WHERE version > 1").run();
    database.pragma("user_version = 1");
    database.prepare(
      "INSERT INTO store_events(" +
      "transaction_id, transaction_sequence, event_type, entity_id, " +
      "payload_json, payload_hash, created_at" +
      ") VALUES ('legacy-v1', 0, 'workspace', 'legacy-workspace', ?, ?, ?)"
    ).run(
      JSON.stringify({ type: "workspace", record: { id: "legacy-workspace" } }),
      "0".repeat(64),
      "2026-07-13T00:00:00.000Z"
    );
    database.close();

    expect(() => openSqliteDatabase(path)).toThrow(/explicit migration is required/);

    const raw = new Database(path, { readonly: true });
    try {
      expect(Number(raw.pragma("user_version", { simple: true }))).toBe(1);
      expect(raw.prepare(
        "SELECT version FROM schema_migrations ORDER BY version"
      ).all()).toEqual([{ version: 1 }]);
    } finally {
      raw.close();
    }
  });

  it("migrates a version-2 database forward to the sidecar ledger", () => {
    database.exec("DROP TABLE store_sidecar_records");
    database.prepare("DELETE FROM schema_migrations WHERE version > 2").run();
    database.pragma("user_version = 2");
    database.close();

    database = openSqliteDatabase(join(directory, "hub.sqlite"));
    expect(Number(database.pragma("user_version", { simple: true }))).toBe(SQLITE_SCHEMA_VERSION);
    expect(database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'store_sidecar_records'"
    ).get()).toEqual({ name: "store_sidecar_records" });
    expect(database.prepare(
      "SELECT name FROM schema_migrations WHERE version = 3"
    ).get()).toEqual({ name: "sqlite_store_sidecar_records" });
  });

  it("keeps sidecar versions append-only and deduplicates record hashes", () => {
    const insert = database.prepare(
      "INSERT INTO store_sidecar_records(" +
      "kind, record_id, record_hash, workspace_id, project_id, recorded_at, payload_json" +
      ") VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    insert.run(
      "bench-trace",
      "trace-1",
      HASH_A,
      "ws-sqlite",
      "project-sqlite",
      NOW,
      JSON.stringify({ id: "trace-1", workspaceId: "ws-sqlite", at: NOW })
    );

    expect(() => insert.run(
      "bench-trace",
      "trace-1",
      HASH_A,
      "ws-sqlite",
      "project-sqlite",
      NOW,
      JSON.stringify({ id: "trace-1", workspaceId: "ws-sqlite", at: NOW })
    )).toThrow();
    expect(() => database.prepare(
      "UPDATE store_sidecar_records SET recorded_at = ? WHERE record_id = ?"
    ).run("2026-07-13T05:01:00.000Z", "trace-1")).toThrow(/append-only/);
    expect(() => database.prepare(
      "DELETE FROM store_sidecar_records WHERE record_id = ?"
    ).run("trace-1")).toThrow(/append-only/);
  });

  it("makes store_events append-only", () => {
    database.prepare(`
      INSERT INTO store_events (
        transaction_id,
        transaction_sequence,
        event_type,
        entity_id,
        payload_json,
        payload_hash,
        created_at
      ) VALUES (?, 0, 'memory', 'memory-1', '{}', ?, ?)
    `).run("tx-1", HASH_A, NOW);

    expect(() =>
      database.prepare("UPDATE store_events SET payload_json = '{\"changed\":true}' WHERE sequence = 1").run()
    ).toThrow(/append-only and cannot be updated/);
    expect(() =>
      database.prepare("DELETE FROM store_events WHERE sequence = 1").run()
    ).toThrow(/append-only and cannot be deleted/);
    expect(
      database.prepare("SELECT count(*) AS count FROM store_events").get()
    ).toEqual({ count: 1 });
  });

  it("enforces receipt WORM, ledger sequence, predecessor linkage, and full-scope idempotency", () => {
    insertReceipt(database, {
      id: "receipt-1",
      sequence: 1,
      receiptHash: HASH_A,
      idempotencyKey: "shared-idempotency"
    });
    insertReceipt(database, {
      id: "receipt-2",
      sequence: 2,
      previousReceiptHash: HASH_A,
      receiptHash: HASH_B
    });

    expect(() =>
      insertReceipt(database, {
        id: "receipt-forged",
        sequence: 3,
        previousReceiptHash: HASH_D,
        receiptHash: HASH_C
      })
    ).toThrow(/receipt-chain predecessor is missing or mismatched/);

    expect(() =>
      insertReceipt(database, {
        id: "receipt-gap",
        sequence: 4,
        previousReceiptHash: HASH_B,
        receiptHash: HASH_C
      })
    ).toThrow(/receipt-chain predecessor is missing or mismatched/);

    expect(() =>
      insertReceipt(database, {
        id: "receipt-idempotent-collision",
        sequence: 3,
        previousReceiptHash: HASH_B,
        receiptHash: HASH_C,
        idempotencyKey: "shared-idempotency"
      })
    ).toThrow(/UNIQUE constraint failed/);

    insertReceipt(database, {
      id: "receipt-other-session",
      sequence: 1,
      receiptHash: HASH_D,
      sessionId: "session-other",
      idempotencyKey: "shared-idempotency"
    });

    expect(() =>
      database.prepare("UPDATE tool_call_receipts SET metadata_json = '{\"tampered\":true}' WHERE id = 'receipt-1'").run()
    ).toThrow(/WORM and cannot be updated/);
    expect(() =>
      database.prepare("DELETE FROM tool_call_receipts WHERE id = 'receipt-1'").run()
    ).toThrow(/WORM and cannot be deleted/);

    expect(
      database
        .prepare("SELECT id, sequence FROM tool_call_receipts ORDER BY id")
        .all()
    ).toEqual([
      { id: "receipt-1", sequence: 1 },
      { id: "receipt-2", sequence: 2 },
      { id: "receipt-other-session", sequence: 1 }
    ]);
  });

  it("allows only matching active reservations to finalize and refuses release after final consumption", () => {
    insertApproval(database, "approval-1");

    database.prepare(`
      INSERT INTO approval_reservations (
        approval_id,
        reservation_id,
        reserved_at
      ) VALUES (?, ?, ?)
    `).run("approval-1", "reservation-released", NOW);

    database.prepare(`
      UPDATE approval_reservations
      SET released_at = ?,
          released_by_actor_id = ?,
          release_reason = ?
      WHERE approval_id = ?
        AND reservation_id = ?
        AND released_at IS NULL
    `).run(
      "2026-07-13T05:01:00.000Z",
      "actor-sqlite",
      "executor proved no dispatch",
      "approval-1",
      "reservation-released"
    );

    database.prepare(`
      INSERT INTO approval_reservations (
        approval_id,
        reservation_id,
        reserved_at
      ) VALUES (?, ?, ?)
    `).run("approval-1", "receipt-final", "2026-07-13T05:02:00.000Z");

    insertReceipt(database, {
      id: "receipt-final",
      sequence: 1,
      receiptHash: HASH_C,
      sessionId: "approval-final-session",
      approvalId: "approval-1"
    });

    expect(() =>
      database.prepare(`
        INSERT INTO approval_consumptions (
          approval_id,
          reservation_id,
          receipt_id,
          consumed_at
        ) VALUES (?, ?, ?, ?)
      `).run(
        "approval-1",
        "reservation-released",
        "reservation-released",
        "2026-07-13T05:03:00.000Z"
      )
    ).toThrow(/matching active reservation/);

    database.prepare(`
      INSERT INTO approval_consumptions (
        approval_id,
        reservation_id,
        receipt_id,
        consumed_at
      ) VALUES (?, ?, ?, ?)
    `).run(
      "approval-1",
      "receipt-final",
      "receipt-final",
      "2026-07-13T05:03:00.000Z"
    );

    expect(() =>
      database.prepare(`
        UPDATE approval_reservations
        SET released_at = ?,
            released_by_actor_id = ?,
            release_reason = ?
        WHERE approval_id = ?
          AND reservation_id = ?
      `).run(
        "2026-07-13T05:04:00.000Z",
        "actor-sqlite",
        "unsafe reopen",
        "approval-1",
        "receipt-final"
      )
    ).toThrow(/release refused: reservation is finalized/);

    expect(() =>
      database.prepare("UPDATE approval_consumptions SET consumed_at = ? WHERE approval_id = ?").run(NOW, "approval-1")
    ).toThrow(/final and cannot be updated/);
    expect(() =>
      database.prepare("DELETE FROM approval_consumptions WHERE approval_id = ?").run("approval-1")
    ).toThrow(/final and cannot be deleted/);
    expect(() =>
      database.prepare(`
        INSERT INTO approval_reservations (
          approval_id,
          reservation_id,
          reserved_at
        ) VALUES (?, ?, ?)
      `).run("approval-1", "reservation-third", "2026-07-13T05:05:00.000Z")
    ).toThrow(/UNIQUE constraint failed/);

    expect(() =>
      database.prepare("UPDATE approval_requests SET status = 'pending' WHERE id = 'approval-1'").run()
    ).toThrow(/immutable except for one receipt-backed terminal transition/);
  });

  it("refuses reservations for approvals that are not approved", () => {
    insertApproval(database, "approval-pending", "pending");

    expect(() =>
      database.prepare(`
        INSERT INTO approval_reservations (
          approval_id,
          reservation_id,
          reserved_at
        ) VALUES (?, ?, ?)
      `).run("approval-pending", "reservation-pending", NOW)
    ).toThrow(/requires an approved request/);
  });

  it("creates missing parent directories when createIfMissing is not false", () => {
    const nested = join(directory, "nested", "deeper", "hub.sqlite");
    const db = openSqliteDatabase(nested);
    expect(db.open).toBe(true);
    db.close();
  });

  it.skipIf(process.platform === "win32")(
    "creates every missing parent directory owner-only (0700) and leaves an existing parent's mode alone",
    () => {
      const previousUmask = process.umask(0o022);
      try {
        chmodSync(directory, 0o755);
        const nested = join(directory, "private", "deeper", "hub.sqlite");
        openSqliteDatabase(nested).close();
        expect(statSync(join(directory, "private")).mode & 0o777).toBe(0o700);
        expect(statSync(join(directory, "private", "deeper")).mode & 0o777).toBe(0o700);
        expect(statSync(directory).mode & 0o777).toBe(0o755);
      } finally {
        process.umask(previousUmask);
      }
    }
  );

  it.skipIf(process.platform === "win32")(
    "creates a fresh governance ledger without group or world access under the default umask",
    () => {
      const previousUmask = process.umask(0o022);
      try {
        const path = join(realpathSync(directory), "fresh.sqlite");
        const fresh = openSqliteDatabase(path);
        expect(Number(fresh.pragma("user_version", { simple: true }))).toBe(SQLITE_SCHEMA_VERSION);
        fresh.close();

        expect(statSync(path).mode & 0o077).toBe(0);
      } finally {
        process.umask(previousUmask);
      }
    }
  );

  it.skipIf(process.platform === "win32")(
    "gives the write-ahead sidecars of a fresh ledger the same owner-only mode",
    () => {
      const previousUmask = process.umask(0o022);
      try {
        const path = join(realpathSync(directory), "sidecars.sqlite");
        const fresh = openSqliteDatabase(path);
        try {
          expect(String(fresh.pragma("journal_mode", { simple: true }))).toBe("wal");
          fresh.exec("CREATE TABLE sidecar_probe (id INTEGER PRIMARY KEY); INSERT INTO sidecar_probe DEFAULT VALUES;");
          for (const suffix of ["", "-wal", "-shm"]) {
            expect(existsSync(`${path}${suffix}`), suffix).toBe(true);
            expect(statSync(`${path}${suffix}`).mode & 0o777, suffix).toBe(0o600);
          }
        } finally {
          fresh.close();
        }
      } finally {
        process.umask(previousUmask);
      }
    }
  );

  it.skipIf(process.platform === "win32")(
    "leaves the mode of an existing ledger file alone when it is reopened",
    () => {
      const path = join(realpathSync(directory), "existing.sqlite");
      openSqliteDatabase(path).close();
      for (const mode of [0o644, 0o640]) {
        chmodSync(path, mode);
        const reopened = openSqliteDatabase(path);
        expect(Number(reopened.pragma("user_version", { simple: true }))).toBe(SQLITE_SCHEMA_VERSION);
        reopened.close();
        expect(statSync(path).mode & 0o777).toBe(mode);
      }
    }
  );

  it("does not create the parent directory when createIfMissing is false", () => {
    const missing = join(directory, "absent", "hub.sqlite");
    expect(() => openSqliteDatabase(missing, { createIfMissing: false })).toThrow(
      /SQLite store file does not exist/
    );
    expect(existsSync(join(directory, "absent"))).toBe(false);
  });

  it("fails closed when file is missing and createIfMissing is false", () => {
    const missing = join(directory, "nonexistent.sqlite");
    expect(() => openSqliteDatabase(missing, { createIfMissing: false })).toThrow(
      /SQLite store file does not exist/
    );
  });
});
