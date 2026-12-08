import { SQLITE_IMPORT_SCHEMA_SQL } from "./sqlite-import-base.js";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { createRequire } from "node:module";
import type BetterSqlite3 from "better-sqlite3";

export const SQLITE_SCHEMA_VERSION = 6;
export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 5_000;

export interface SqliteSchemaOptions {
  busyTimeoutMs?: number;
  /**
   * When false, opening a path with no existing database file throws instead of
   * silently creating a fresh empty ledger. Runtime factories set this to false
   * so a missing/renamed store (e.g. the rollback-quarantine window) fails closed
   * rather than starting a silent split-brain ledger at sequence 1.
   * Defaults to true (tests, migration temp targets and first-run bootstrap).
   */
  createIfMissing?: boolean;
}

export type SqliteDatabase = BetterSqlite3.Database;

type BetterSqlite3Constructor = typeof BetterSqlite3;

const require = createRequire(import.meta.url);
let sqliteConstructor: BetterSqlite3Constructor | undefined;

function loadBetterSqlite3(): BetterSqlite3Constructor {
  sqliteConstructor ??= require("better-sqlite3") as BetterSqlite3Constructor;
  return sqliteConstructor;
}

function validatedBusyTimeout(value: number | undefined): number {
  const timeout = value ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 2_147_483_647) {
    throw new Error(`SQLite busy timeout must be an integer between 0 and 2147483647; got ${String(timeout)}.`);
  }
  return timeout;
}

function pragmaNumber(database: SqliteDatabase, source: string): number {
  return Number(database.pragma(source, { simple: true }));
}

const SQLITE_RETRY_SLEEP = new Int32Array(new SharedArrayBuffer(4));

function isSqliteBusy(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
}

function ensureWalJournalMode(
  database: SqliteDatabase,
  busyTimeoutMs: number
): void {
  const deadline = Date.now() + busyTimeoutMs;
  let delayMs = 5;
  while (true) {
    try {
      const current = String(database.pragma("journal_mode", { simple: true })).toLowerCase();
      const journalMode = current === "wal"
        ? current
        : String(database.pragma("journal_mode = WAL", { simple: true })).toLowerCase();
      if (journalMode !== "wal") {
        throw new Error(
          `SQLite store requires WAL journal mode; database reported ${journalMode || "unknown"}.`
        );
      }
      return;
    } catch (error) {
      if (!isSqliteBusy(error) || Date.now() >= deadline) throw error;
      Atomics.wait(SQLITE_RETRY_SLEEP, 0, 0, delayMs);
      delayMs = Math.min(delayMs * 2, 50);
    }
  }
}

/**
 * Apply the local-durable runtime profile before any transaction begins.
 *
 * WAL allows concurrent readers while BEGIN IMMEDIATE serializes writers.
 * FULL synchronous mode is intentional for governance ledgers: a successful
 * append must survive an OS crash, not merely a process restart.
 */
export function configureSqliteDatabase(
  database: SqliteDatabase,
  options: SqliteSchemaOptions = {}
): void {
  const busyTimeoutMs = validatedBusyTimeout(options.busyTimeoutMs);
  // busy_timeout must be installed before WAL negotiation because journal_mode
  // itself takes a lock during simultaneous fresh-process startup.
  database.pragma(`busy_timeout = ${busyTimeoutMs}`);
  ensureWalJournalMode(database, busyTimeoutMs);

  database.pragma("foreign_keys = ON");
  database.pragma("synchronous = FULL");

  if (pragmaNumber(database, "foreign_keys") !== 1) {
    throw new Error("SQLite foreign-key enforcement could not be enabled.");
  }
  if (pragmaNumber(database, "synchronous") !== 2) {
    throw new Error("SQLite synchronous=FULL could not be enabled.");
  }
  if (pragmaNumber(database, "busy_timeout") !== busyTimeoutMs) {
    throw new Error("SQLite busy timeout could not be applied.");
  }
}

const INITIAL_SCHEMA_SQL = `
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE TABLE store_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id TEXT NOT NULL CHECK (length(transaction_id) > 0),
  transaction_sequence INTEGER NOT NULL CHECK (transaction_sequence >= 0),
  event_type TEXT NOT NULL CHECK (length(event_type) > 0),
  entity_id TEXT,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  payload_hash TEXT NOT NULL CHECK (length(payload_hash) = 64),
  created_at TEXT NOT NULL,
  UNIQUE (transaction_id, transaction_sequence)
) STRICT;

CREATE INDEX store_events_type_sequence_idx
  ON store_events(event_type, sequence);

CREATE INDEX store_events_entity_sequence_idx
  ON store_events(event_type, entity_id, sequence)
  WHERE entity_id IS NOT NULL;

CREATE TRIGGER store_events_update_guard
BEFORE UPDATE ON store_events
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'store_events are append-only and cannot be updated');
END;

CREATE TRIGGER store_events_delete_guard
BEFORE DELETE ON store_events
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'store_events are append-only and cannot be deleted');
END;

CREATE TABLE tool_call_receipts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT,
  actor_id TEXT NOT NULL,
  session_id TEXT,
  approval_id TEXT,
  tool_name TEXT NOT NULL,
  risk TEXT NOT NULL CHECK (risk IN ('read', 'write', 'external', 'destructive')),
  input_hash TEXT NOT NULL,
  output_hash TEXT,
  status TEXT NOT NULL CHECK (status IN ('planned', 'blocked', 'executed', 'failed')),
  previous_receipt_hash TEXT,
  receipt_hash TEXT NOT NULL CHECK (length(receipt_hash) = 64),
  idempotency_key TEXT,
  request_hash TEXT,
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  safe_summary_json TEXT CHECK (safe_summary_json IS NULL OR json_valid(safe_summary_json)),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json)),
  started_at TEXT NOT NULL,
  completed_at TEXT,
  FOREIGN KEY (approval_id) REFERENCES approval_requests(id)
    ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE UNIQUE INDEX tool_call_receipts_ledger_sequence_uidx
  ON tool_call_receipts(
    workspace_id,
    coalesce(project_id, ''),
    actor_id,
    coalesce(session_id, ''),
    sequence
  );

CREATE UNIQUE INDEX tool_call_receipts_idempotency_uidx
  ON tool_call_receipts(
    workspace_id,
    coalesce(project_id, ''),
    actor_id,
    coalesce(session_id, ''),
    idempotency_key
  )
  WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX tool_call_receipts_workspace_hash_uidx
  ON tool_call_receipts(workspace_id, receipt_hash);

CREATE INDEX tool_call_receipts_approval_idx
  ON tool_call_receipts(approval_id)
  WHERE approval_id IS NOT NULL;

CREATE INDEX tool_call_receipts_ledger_read_idx
  ON tool_call_receipts(
    workspace_id,
    project_id,
    actor_id,
    session_id,
    sequence DESC
  );

CREATE TRIGGER tool_call_receipts_chain_guard
BEFORE INSERT ON tool_call_receipts
FOR EACH ROW
WHEN
  (NEW.sequence = 1 AND NEW.previous_receipt_hash IS NOT NULL)
  OR
  (
    NEW.sequence > 1
    AND NOT EXISTS (
      SELECT 1
      FROM tool_call_receipts AS prior
      WHERE prior.workspace_id = NEW.workspace_id
        AND prior.project_id IS NEW.project_id
        AND prior.actor_id = NEW.actor_id
        AND prior.session_id IS NEW.session_id
        AND prior.sequence = NEW.sequence - 1
    )
  )
  OR
  (
    NEW.sequence > 1
    AND NEW.previous_receipt_hash IS NOT (
      SELECT prior.receipt_hash
      FROM tool_call_receipts AS prior
      WHERE prior.workspace_id = NEW.workspace_id
        AND prior.project_id IS NEW.project_id
        AND prior.actor_id = NEW.actor_id
        AND prior.session_id IS NEW.session_id
        AND prior.sequence = NEW.sequence - 1
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'tool_call_receipts receipt-chain predecessor is missing or mismatched');
END;

CREATE TRIGGER tool_call_receipts_update_guard
BEFORE UPDATE ON tool_call_receipts
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'tool_call_receipts are WORM and cannot be updated');
END;

CREATE TRIGGER tool_call_receipts_delete_guard
BEFORE DELETE ON tool_call_receipts
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'tool_call_receipts are WORM and cannot be deleted');
END;

CREATE TABLE approval_requests (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT,
  actor_id TEXT NOT NULL,
  session_id TEXT,
  tool_name TEXT NOT NULL,
  reason TEXT NOT NULL,
  decision_note TEXT,
  risk TEXT NOT NULL CHECK (risk IN ('read', 'write', 'external', 'destructive')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  surface TEXT,
  run_id TEXT,
  policy_decision_event_id TEXT,
  request_receipt_id TEXT,
  request_hash TEXT,
  input_hash TEXT,
  reusable INTEGER NOT NULL DEFAULT 0 CHECK (reusable IN (0, 1)),
  requested_at TEXT NOT NULL,
  decided_by TEXT,
  decided_at TEXT,
  decision_reason TEXT,
  decision_receipt_id TEXT,
  expires_at TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json)),
  FOREIGN KEY (request_receipt_id) REFERENCES tool_call_receipts(id)
    ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (decision_receipt_id) REFERENCES tool_call_receipts(id)
    ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE UNIQUE INDEX approval_requests_request_hash_uidx
  ON approval_requests(workspace_id, actor_id, request_hash)
  WHERE request_hash IS NOT NULL;

CREATE INDEX approval_requests_pending_idx
  ON approval_requests(workspace_id, project_id, requested_at)
  WHERE status = 'pending';

CREATE INDEX approval_requests_expiry_idx
  ON approval_requests(expires_at)
  WHERE status = 'pending' AND expires_at IS NOT NULL;

CREATE TRIGGER approval_requests_terminal_status_guard
BEFORE UPDATE OF status ON approval_requests
FOR EACH ROW
WHEN OLD.status <> 'pending' AND NEW.status <> OLD.status
BEGIN
  SELECT RAISE(ABORT, 'approval terminal status cannot be changed');
END;

CREATE TABLE approval_reservations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  approval_id TEXT NOT NULL,
  reservation_id TEXT NOT NULL UNIQUE,
  reserved_at TEXT NOT NULL,
  released_at TEXT,
  released_by_actor_id TEXT,
  release_reason TEXT,
  UNIQUE (approval_id, reservation_id),
  FOREIGN KEY (approval_id) REFERENCES approval_requests(id) ON DELETE RESTRICT,
  CHECK (
    (released_at IS NULL AND released_by_actor_id IS NULL AND release_reason IS NULL)
    OR released_at IS NOT NULL
  )
) STRICT;

CREATE UNIQUE INDEX approval_reservations_active_uidx
  ON approval_reservations(approval_id)
  WHERE released_at IS NULL;

CREATE INDEX approval_reservations_approval_history_idx
  ON approval_reservations(approval_id, id);

CREATE TRIGGER approval_reservations_approved_guard
BEFORE INSERT ON approval_reservations
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM approval_requests AS request
  WHERE request.id = NEW.approval_id
    AND (
      request.status = 'approved'
      OR (request.status = 'pending'
          AND json_type(request.metadata_json, '$.hostExecutionTicket') = 'object')
    )
)
BEGIN
  SELECT RAISE(ABORT, 'approval reservation requires an approved request or a pending host execution ticket');
END;

CREATE TRIGGER approval_reservations_update_guard
BEFORE UPDATE ON approval_reservations
FOR EACH ROW
WHEN
  NEW.id IS NOT OLD.id
  OR NEW.approval_id IS NOT OLD.approval_id
  OR NEW.reservation_id IS NOT OLD.reservation_id
  OR NEW.reserved_at IS NOT OLD.reserved_at
  OR OLD.released_at IS NOT NULL
  OR NEW.released_at IS NULL
  OR EXISTS (
    SELECT 1
    FROM approval_consumptions AS consumption
    WHERE consumption.approval_id = OLD.approval_id
      AND consumption.reservation_id = OLD.reservation_id
  )
BEGIN
  SELECT RAISE(ABORT, 'approval reservation release refused: reservation is finalized or update is not a one-way release');
END;

CREATE TRIGGER approval_reservations_delete_guard
BEFORE DELETE ON approval_reservations
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'approval reservations are append-only and cannot be deleted');
END;

CREATE TABLE approval_consumptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  approval_id TEXT NOT NULL UNIQUE,
  reservation_id TEXT NOT NULL UNIQUE,
  receipt_id TEXT NOT NULL UNIQUE,
  consumed_at TEXT NOT NULL,
  FOREIGN KEY (approval_id, reservation_id)
    REFERENCES approval_reservations(approval_id, reservation_id)
    ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (receipt_id) REFERENCES tool_call_receipts(id)
    ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  CHECK (receipt_id = reservation_id)
) STRICT;

CREATE TRIGGER approval_consumptions_active_reservation_guard
BEFORE INSERT ON approval_consumptions
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM approval_reservations AS reservation
  WHERE reservation.approval_id = NEW.approval_id
    AND reservation.reservation_id = NEW.reservation_id
    AND reservation.released_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'approval consumption requires the matching active reservation');
END;

CREATE TRIGGER approval_consumptions_update_guard
BEFORE UPDATE ON approval_consumptions
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'approval consumptions are final and cannot be updated');
END;

CREATE TRIGGER approval_consumptions_delete_guard
BEFORE DELETE ON approval_consumptions
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'approval consumptions are final and cannot be deleted');
END;
`;

const SIDECAR_SCHEMA_SQL = `
CREATE TABLE store_sidecar_records (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (
    kind IN (
      'bench-trace',
      'bench-experiment',
      'bench-latency-span',
      'workspace-tuning-override'
    )
  ),
  record_id TEXT NOT NULL CHECK (length(record_id) > 0),
  record_hash TEXT NOT NULL CHECK (length(record_hash) = 64),
  workspace_id TEXT NOT NULL CHECK (length(workspace_id) > 0),
  project_id TEXT,
  recorded_at TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  appended_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (kind, record_hash)
) STRICT;

CREATE INDEX store_sidecar_records_scope_idx
  ON store_sidecar_records(kind, workspace_id, project_id, recorded_at, record_id);

CREATE INDEX store_sidecar_records_latest_idx
  ON store_sidecar_records(kind, record_id, sequence DESC);

CREATE TRIGGER store_sidecar_records_update_guard
BEFORE UPDATE ON store_sidecar_records
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'store_sidecar_records are append-only and cannot be updated');
END;

CREATE TRIGGER store_sidecar_records_delete_guard
BEFORE DELETE ON store_sidecar_records
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'store_sidecar_records are append-only and cannot be deleted');
END;
`;

const STORE_IDENTITY_SCHEMA_SQL = `
CREATE TABLE store_seed_identity (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  seed_hash TEXT NOT NULL CHECK (length(seed_hash) = 64),
  created_at TEXT NOT NULL
) STRICT;
`;

export const CHECKPOINT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS store_projection_checkpoint (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  format_version INTEGER NOT NULL,
  schema_signature TEXT NOT NULL,
  seed_hash TEXT NOT NULL CHECK (length(seed_hash) = 64),
  event_sequence INTEGER NOT NULL CHECK (event_sequence >= 0),
  event_hash TEXT,
  dataset_json TEXT NOT NULL CHECK (json_valid(dataset_json)),
  dataset_hash TEXT NOT NULL CHECK (length(dataset_hash) = 64),
  created_at TEXT NOT NULL
) STRICT;
`;

const PROJECTION_HARDENING_SCHEMA_SQL = `
CREATE INDEX IF NOT EXISTS tool_call_receipts_origin_idx
  ON tool_call_receipts(origin, workspace_id, sequence);

DROP TRIGGER IF EXISTS approval_requests_terminal_status_guard;
DROP TRIGGER IF EXISTS approval_requests_transition_guard;
DROP TRIGGER IF EXISTS approval_requests_delete_guard;
DROP TRIGGER IF EXISTS store_events_receipt_projection_guard;

CREATE TRIGGER approval_requests_transition_guard
BEFORE UPDATE ON approval_requests
FOR EACH ROW
WHEN
  NEW.id IS NOT OLD.id
  OR NEW.workspace_id IS NOT OLD.workspace_id
  OR NEW.project_id IS NOT OLD.project_id
  OR NEW.actor_id IS NOT OLD.actor_id
  OR NEW.session_id IS NOT OLD.session_id
  OR NEW.tool_name IS NOT OLD.tool_name
  OR NEW.reason IS NOT OLD.reason
  OR NEW.decision_note IS NOT OLD.decision_note
  OR NEW.risk IS NOT OLD.risk
  OR NEW.surface IS NOT OLD.surface
  OR NEW.run_id IS NOT OLD.run_id
  OR NEW.policy_decision_event_id IS NOT OLD.policy_decision_event_id
  OR NEW.request_receipt_id IS NOT OLD.request_receipt_id
  OR NEW.request_hash IS NOT OLD.request_hash
  OR NEW.input_hash IS NOT OLD.input_hash
  OR NEW.reusable IS NOT OLD.reusable
  OR NEW.requested_at IS NOT OLD.requested_at
  OR NEW.expires_at IS NOT OLD.expires_at
  OR NEW.metadata_json IS NOT OLD.metadata_json
  OR NEW.metadata_present IS NOT OLD.metadata_present
  OR NEW.origin IS NOT OLD.origin
  OR NOT (
    OLD.status = 'pending'
    AND NEW.status IN ('approved', 'rejected', 'expired')
    AND NEW.status IS NOT OLD.status
    AND OLD.decided_by IS NULL
    AND OLD.decided_at IS NULL
    AND OLD.decision_receipt_id IS NULL
    AND NEW.decided_at IS NOT NULL
    AND NEW.decision_receipt_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM tool_call_receipts AS receipt
      WHERE receipt.id = NEW.decision_receipt_id
        AND receipt.approval_id = NEW.id
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'approval request projection is immutable except for one receipt-backed terminal transition');
END;

CREATE TRIGGER approval_requests_delete_guard
BEFORE DELETE ON approval_requests
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'approval request projections cannot be deleted');
END;

CREATE TRIGGER store_events_receipt_projection_guard
BEFORE INSERT ON store_events
FOR EACH ROW
WHEN NEW.event_type = 'receipt' AND NOT EXISTS (
  SELECT 1 FROM tool_call_receipts AS receipt
  WHERE receipt.id = NEW.entity_id AND receipt.origin = 'journal'
)
BEGIN
  SELECT RAISE(ABORT, 'receipt event requires its constrained journal projection');
END;
`;

function hasColumn(database: SqliteDatabase, table: string, column: string): boolean {
  return (database.pragma(`table_info(${table})`) as Array<{ name: string }>).some(
    (entry) => entry.name === column
  );
}

function ensureProjectionHardeningColumns(database: SqliteDatabase): void {
  if (!hasColumn(database, "tool_call_receipts", "metadata_present")) {
    database.exec(
      "ALTER TABLE tool_call_receipts ADD COLUMN metadata_present INTEGER NOT NULL DEFAULT 1 " +
      "CHECK (metadata_present IN (0, 1))"
    );
  }
  if (!hasColumn(database, "tool_call_receipts", "origin")) {
    database.exec(
      "ALTER TABLE tool_call_receipts ADD COLUMN origin TEXT NOT NULL DEFAULT 'journal' " +
      "CHECK (origin IN ('seed', 'journal'))"
    );
  }
  if (!hasColumn(database, "approval_requests", "metadata_present")) {
    database.exec(
      "ALTER TABLE approval_requests ADD COLUMN metadata_present INTEGER NOT NULL DEFAULT 1 " +
      "CHECK (metadata_present IN (0, 1))"
    );
  }
  if (!hasColumn(database, "approval_requests", "origin")) {
    database.exec(
      "ALTER TABLE approval_requests ADD COLUMN origin TEXT NOT NULL DEFAULT 'journal' " +
      "CHECK (origin IN ('seed', 'journal'))"
    );
  }
}


/**
 * v5 — approval multi-consume parity rebuild.
 *
 * JSONL/InMemory (and the transport-ticket contract) allow ONE receipt to consume
 * TWO approvals: host finalization consumes the execution ticket and the original
 * gated approval with the same final receipt id. The v4 schema made that flow
 * structurally impossible via GLOBAL UNIQUE(reservation_id) / UNIQUE(receipt_id).
 * The real invariant is consume-once PER APPROVAL, which stays enforced through
 * UNIQUE(approval_id) on consumptions, the partial active-reservation index and
 * the guard triggers. SQLite cannot drop constraints in place, so both tables are
 * rebuilt; DROP TABLE does not fire the row-level WORM triggers, and the deferred
 * composite FK on the new consumptions table resolves at COMMIT against the
 * renamed tables.
 */
const APPROVAL_MULTI_CONSUME_SCHEMA_SQL = `
CREATE TABLE approval_reservations_v5 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  approval_id TEXT NOT NULL,
  reservation_id TEXT NOT NULL,
  reserved_at TEXT NOT NULL,
  released_at TEXT,
  released_by_actor_id TEXT,
  release_reason TEXT,
  UNIQUE (approval_id, reservation_id),
  FOREIGN KEY (approval_id) REFERENCES approval_requests(id) ON DELETE RESTRICT,
  CHECK (
    (released_at IS NULL AND released_by_actor_id IS NULL AND release_reason IS NULL)
    OR released_at IS NOT NULL
  )
) STRICT;

INSERT INTO approval_reservations_v5(id, approval_id, reservation_id, reserved_at, released_at, released_by_actor_id, release_reason)
  SELECT id, approval_id, reservation_id, reserved_at, released_at, released_by_actor_id, release_reason
  FROM approval_reservations;

CREATE TABLE approval_consumptions_v5 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  approval_id TEXT NOT NULL UNIQUE,
  reservation_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  consumed_at TEXT NOT NULL,
  UNIQUE (approval_id, reservation_id),
  FOREIGN KEY (approval_id, reservation_id)
    REFERENCES approval_reservations(approval_id, reservation_id)
    ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (receipt_id) REFERENCES tool_call_receipts(id)
    ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  CHECK (receipt_id = reservation_id)
) STRICT;

INSERT INTO approval_consumptions_v5(id, approval_id, reservation_id, receipt_id, consumed_at)
  SELECT id, approval_id, reservation_id, receipt_id, consumed_at
  FROM approval_consumptions;

DROP TABLE approval_consumptions;
DROP TABLE approval_reservations;
ALTER TABLE approval_reservations_v5 RENAME TO approval_reservations;
ALTER TABLE approval_consumptions_v5 RENAME TO approval_consumptions;

CREATE UNIQUE INDEX approval_reservations_active_uidx
  ON approval_reservations(approval_id)
  WHERE released_at IS NULL;

CREATE INDEX approval_reservations_approval_history_idx
  ON approval_reservations(approval_id, id);

CREATE TRIGGER approval_reservations_approved_guard
BEFORE INSERT ON approval_reservations
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1 FROM approval_requests AS request
  WHERE request.id = NEW.approval_id
    AND (
      request.status = 'approved'
      OR (request.status = 'pending'
          AND json_type(request.metadata_json, '$.hostExecutionTicket') = 'object')
    )
)
BEGIN
  SELECT RAISE(ABORT, 'approval reservation requires an approved request or a pending host execution ticket');
END;

CREATE TRIGGER approval_reservations_update_guard
BEFORE UPDATE ON approval_reservations
FOR EACH ROW
WHEN
  NEW.id IS NOT OLD.id
  OR NEW.approval_id IS NOT OLD.approval_id
  OR NEW.reservation_id IS NOT OLD.reservation_id
  OR NEW.reserved_at IS NOT OLD.reserved_at
  OR OLD.released_at IS NOT NULL
  OR NEW.released_at IS NULL
  OR EXISTS (
    SELECT 1
    FROM approval_consumptions AS consumption
    WHERE consumption.approval_id = OLD.approval_id
      AND consumption.reservation_id = OLD.reservation_id
  )
BEGIN
  SELECT RAISE(ABORT, 'approval reservation release refused: reservation is finalized or update is not a one-way release');
END;

CREATE TRIGGER approval_reservations_delete_guard
BEFORE DELETE ON approval_reservations
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'approval reservations are append-only and cannot be deleted');
END;

CREATE TRIGGER approval_consumptions_active_reservation_guard
BEFORE INSERT ON approval_consumptions
FOR EACH ROW
WHEN NOT EXISTS (
  SELECT 1
  FROM approval_reservations AS reservation
  WHERE reservation.approval_id = NEW.approval_id
    AND reservation.reservation_id = NEW.reservation_id
    AND reservation.released_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'approval consumption requires the matching active reservation');
END;

CREATE TRIGGER approval_consumptions_update_guard
BEFORE UPDATE ON approval_consumptions
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'approval consumptions are final and cannot be updated');
END;

CREATE TRIGGER approval_consumptions_delete_guard
BEFORE DELETE ON approval_consumptions
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'approval consumptions are final and cannot be deleted');
END;
`;

function migrationMarker(database: SqliteDatabase, version: number): unknown {
  return database
    .prepare("SELECT version FROM schema_migrations WHERE version = ?")
    .get(version);
}

/**
 * Apply forward-only schema migrations under an exclusive transaction.
 * A database whose user_version is newer than this binary fails closed.
 */
export function applySqliteSchema(database: SqliteDatabase): void {
  // The version read belongs inside the exclusive transaction. Otherwise two
  // fresh processes can both cache version 0 and the second one replays v1 DDL
  // after the first process has already committed it.
  const migrate = database.transaction(() => {
    const currentVersion = pragmaNumber(database, "user_version");
    if (currentVersion > SQLITE_SCHEMA_VERSION) {
      throw new Error(
        `SQLite schema version ${currentVersion} is newer than supported version ${SQLITE_SCHEMA_VERSION}.`
      );
    }
    if (currentVersion > 0 && !migrationMarker(database, currentVersion)) {
      throw new Error(
        `SQLite schema claims version ${currentVersion} but its migration marker is missing.`
      );
    }
    if (currentVersion === SQLITE_SCHEMA_VERSION) return;

    let version = currentVersion;
    if (version < 1) {
      database.exec(INITIAL_SCHEMA_SQL);
      database
        .prepare("INSERT INTO schema_migrations(version, name) VALUES (?, ?)")
        .run(1, "initial_local_durable_store");
      database.pragma("user_version = 1");
      version = 1;
    }
    if (version < 2) {
      database.exec(STORE_IDENTITY_SCHEMA_SQL);
      database
        .prepare("INSERT INTO schema_migrations(version, name) VALUES (?, ?)")
        .run(2, "sqlite_store_seed_identity");
      database.pragma("user_version = 2");
      version = 2;
    }
    if (version < 3) {
      database.exec(SIDECAR_SCHEMA_SQL);
      database
        .prepare("INSERT INTO schema_migrations(version, name) VALUES (?, ?)")
        .run(3, "sqlite_store_sidecar_records");
      database.pragma("user_version = 3");
      version = 3;
    }
    if (version < 4) {
      ensureProjectionHardeningColumns(database);
      database.exec(PROJECTION_HARDENING_SCHEMA_SQL);
      database
        .prepare("INSERT INTO schema_migrations(version, name) VALUES (?, ?)")
        .run(4, "sqlite_projection_hardening");
      database.pragma("user_version = 4");
      version = 4;
    }
    if (version < 5) {
      database.exec(APPROVAL_MULTI_CONSUME_SCHEMA_SQL);
      database
        .prepare("INSERT INTO schema_migrations(version, name) VALUES (?, ?)")
        .run(5, "sqlite_approval_multi_consume_parity");
      database.pragma("user_version = 5");
    }
    if (version < 6) {
      database.exec(SQLITE_IMPORT_SCHEMA_SQL);
      database.prepare("INSERT INTO schema_migrations(version, name) VALUES (?, ?)").run(6, "sqlite_import_genesis_archive");
      database.pragma("user_version = 6");
    }
  });
  migrate.exclusive();
}

function assertLegacySchemaCanAutoMigrate(database: SqliteDatabase): void {
  const version = pragmaNumber(database, "user_version");
  if (version !== 1) return;
  const events = database.prepare("SELECT count(*) AS value FROM store_events").get() as {
    value: number;
  };
  if (events.value > 0) {
    throw new Error(
      "SQLite v1 store has canonical events but no seed identity; explicit migration is required."
    );
  }
}

/**
 * Lazily load the native addon only when SQLite is explicitly opened.
 * Merely importing @serai/core therefore does not evaluate better-sqlite3.
 */
export function openSqliteDatabase(
  filePath: string,
  options: SqliteSchemaOptions = {}
): SqliteDatabase {
  if (!filePath.trim()) throw new Error("SQLite store path is required.");
  if (options.createIfMissing === false && !existsSync(filePath)) {
    throw new Error(
      `SQLite store file does not exist: ${filePath}. Refusing to create a fresh empty ` +
      "governance ledger at runtime (fail-closed). If this is an intentional first-run " +
      "bootstrap, set SERAI_SQLITE_CREATE_IF_MISSING=1."
    );
  }
  if (options.createIfMissing !== false) {
    // Owner-only like the migration's store directories: this directory holds the governance
    // ledger. Existing directories and ledger files keep their operator-selected permissions.
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    try {
      closeSync(openSync(filePath, "wx", 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const Database = loadBetterSqlite3();
  const database = new Database(filePath);
  try {
    // Set this before any lock-taking pragma. configureSqliteDatabase verifies it.
    database.pragma(`busy_timeout = ${validatedBusyTimeout(options.busyTimeoutMs)}`);
    configureSqliteDatabase(database, options);
    assertLegacySchemaCanAutoMigrate(database);
    applySqliteSchema(database);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}
