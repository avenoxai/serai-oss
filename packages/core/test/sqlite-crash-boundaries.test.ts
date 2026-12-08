import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256, stableJson } from "../src/receipt.js";
import { SUPABASE_IMPORT_DOMAINS } from "../src/supabase/import-domains.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import { createEmptyDataset } from "../src/store/empty-dataset.js";
import { openSqliteDatabase } from "../src/store/sqlite-schema.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { importSupabaseToSqlite, verifySupabaseSqliteImport, type ImportTable, type ReadOnlyHubImportSource } from "../src/store/supabase-sqlite-import.js";

const directories: string[] = [];
type Worker = { child: ChildProcess; events: EventEmitter; boundaries: string[]; stderr: string };
const workers: Worker[] = [];
afterEach(async () => {
  const stopped = await Promise.allSettled(workers.map(killWorker));
  const failures = stopped.filter((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failures.length) throw new AggregateError(failures.map(({ reason }) => reason), "Worker death unconfirmed; fixture files retained");
  workers.splice(0);
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function startWorker(path: string, directory: string): Worker {
  for (const childDirectory of ["home", "xdg", "tmp"]) mkdirSync(join(directory, childDirectory), { recursive: true });
  const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "fixtures/sqlite-crash-worker.ts")], {
    env: { PATH: process.env.PATH ?? "", HOME: join(directory, "home"), XDG_CONFIG_HOME: join(directory, "xdg"),
      TMPDIR: join(directory, "tmp"), SERAI_TEST_SQLITE_PATH: path },
    stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  const worker: Worker = { child, events: new EventEmitter(), boundaries: [], stderr: "" };
  workers.push(worker);
  let pending = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    pending += chunk;
    while (pending.includes("\n")) {
      const end = pending.indexOf("\n");
      const line = pending.slice(0, end); pending = pending.slice(end + 1);
      const boundary = (JSON.parse(line) as { type: string }).type;
      worker.boundaries.push(boundary); worker.events.emit("boundary", boundary);
    }
  });
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => { worker.stderr = (worker.stderr + chunk).slice(-8192); });
  return worker;
}

function waitBoundary(worker: Worker, expected: string): Promise<void> {
  if (worker.boundaries.includes(expected)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer); worker.events.off("boundary", onBoundary);
      worker.child.off("exit", onExit); worker.child.off("error", onError);
    };
    const finish = (error?: Error) => { cleanup(); error ? reject(error) : resolve(); };
    const onBoundary = (actual: string) => { if (actual === expected) finish(); };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => finish(new Error(`Worker died before ${expected}: code=${code} signal=${signal} ${worker.stderr}`));
    const onError = (error: Error) => finish(error);
    const timer = setTimeout(() => finish(new Error(`Worker timed out before ${expected}: ${worker.stderr}`)), 30_000);
    worker.events.on("boundary", onBoundary); worker.child.once("exit", onExit); worker.child.once("error", onError);
    if (worker.child.exitCode !== null || worker.child.signalCode !== null) onExit(worker.child.exitCode, worker.child.signalCode);
  });
}

async function killWorker(worker: Worker): Promise<void> {
  if (worker.child.exitCode !== null || worker.child.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); worker.child.off("exit", onExit); worker.child.off("error", onError); };
    const onExit = () => { cleanup(); resolve(); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const timer = setTimeout(() => { cleanup(); reject(new Error(`SIGKILL not confirmed for pid ${worker.child.pid}`)); }, 5_000);
    worker.child.once("exit", onExit); worker.child.once("error", onError); worker.child.kill("SIGKILL");
  });
}

class ImportedFixture implements ReadOnlyHubImportSource {
  readonly tables: Record<string, DbRecord[]> = Object.fromEntries([
    ...Object.values(SUPABASE_IMPORT_DOMAINS).map((domain) => domain.table).filter(Boolean),
    "checkpoint_items", "bench_traces", "bench_experiment_events"
  ].map((name) => [name, []]));

  constructor(name: string) {
    this.tables.workspaces = [{
      id: "ws-import", owner_id: "owner-fixture", slug: "import", name,
      settings: {}, created_at: "2026-10-09T00:00:00Z"
    }];
  }

  async inventory(): Promise<ImportTable[]> {
    return Object.keys(this.tables).sort().map((name) => ({ name, order: ["id"] }));
  }

  async page(table: ImportTable, offset: number, limit: number) {
    const rows = this.tables[table.name]!;
    return { rows: structuredClone(rows.slice(offset, offset + limit)), count: rows.length };
  }
}

function makeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "serai-crash-boundaries-"));
  directories.push(directory);
  return directory;
}

async function checkpointedImport(path: string, name: string, journalFlavor = "shared"): Promise<void> {
  await importSupabaseToSqlite(new ImportedFixture(name), path);
  const store = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false });
  try {
    for (let index = 0; index < 32; index++) {
      store.appendWorklogEntry({
        id: `shared-worklog-${index}`, workspaceId: "ws-import", scope: "global",
        actorId: "fixture-actor", surface: "codex", kind: "milestone",
        title: `Journal entry ${index}`, summary: index === 31 ? "Identical journal boundary" : journalFlavor,
        recordedAt: "2026-10-09T01:00:00.000Z", createdAt: "2026-10-09T01:00:00.000Z"
      });
    }
  } finally { store.close(); }
  // A cold reopen validates all events and writes the ordinary acceleration checkpoint.
  new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false }).close();
}

function transplantCheckpoint(left: string, right: string): void {
  const source = openSqliteDatabase(left, { createIfMissing: false });
  const destination = openSqliteDatabase(right, { createIfMissing: false });
  try {
    const checkpoint = source.prepare("SELECT * FROM store_projection_checkpoint WHERE singleton=1").get() as Record<string, string | number | null>;
    expect(checkpoint.event_sequence).toBe(32);
    const boundary = "SELECT payload_hash FROM store_events WHERE sequence=32";
    expect(source.prepare(boundary).get()).toEqual(destination.prepare(boundary).get());
    destination.prepare(
      "UPDATE store_projection_checkpoint SET format_version=?, schema_signature=?, seed_hash=?, event_sequence=?, event_hash=?, dataset_json=?, dataset_hash=?, created_at=? WHERE singleton=1"
    ).run(checkpoint.format_version, checkpoint.schema_signature, checkpoint.seed_hash, checkpoint.event_sequence,
      checkpoint.event_hash, checkpoint.dataset_json, checkpoint.dataset_hash, checkpoint.created_at);
  } finally { source.close(); destination.close(); }
}

function matchJournalEnvelopes(left: string, right: string): void {
  const source = openSqliteDatabase(left, { createIfMissing: false });
  const destination = openSqliteDatabase(right, { createIfMissing: false });
  try {
    const rows = source.prepare("SELECT sequence, transaction_id, transaction_sequence, created_at FROM store_events ORDER BY sequence")
      .all() as { sequence: number; transaction_id: string; transaction_sequence: number; created_at: string }[];
    const guard = destination.prepare("SELECT sql FROM sqlite_schema WHERE name='store_events_update_guard'")
      .get() as { sql: string };
    // Fixture-only normalization isolates imported genesis from the independent journal
    // prefix binding: all canonical bytes, including random transaction IDs, must match.
    destination.transaction(() => {
      destination.exec("DROP TRIGGER store_events_update_guard");
      const update = destination.prepare("UPDATE store_events SET transaction_id=?, transaction_sequence=?, created_at=? WHERE sequence=?");
      for (const row of rows) update.run(row.transaction_id, row.transaction_sequence, row.created_at, row.sequence);
      destination.exec(guard.sql);
    })();
    expect(destination.prepare("SELECT * FROM store_events ORDER BY sequence").all())
      .toEqual(source.prepare("SELECT * FROM store_events ORDER BY sequence").all());
  } finally { source.close(); destination.close(); }
}

describe("SQLite imported genesis and checkpoint boundaries", () => {
  it("replays its own imported genesis after a valid checkpoint from another import is copied in", async () => {
    const directory = makeDirectory();
    const left = join(directory, "left.sqlite");
    const right = join(directory, "right.sqlite");
    await checkpointedImport(left, "Left imported workspace");
    await checkpointedImport(right, "Right imported workspace");
    matchJournalEnvelopes(left, right);
    transplantCheckpoint(left, right);
    const reopened = new SqliteHubStore(createEmptyDataset(), right, { createIfMissing: false });
    try {
      expect(reopened.snapshot().workspaces[0]!.name).toBe("Right imported workspace");
      expect(reopened.snapshot().worklogEntries).toHaveLength(32);
    } finally { reopened.close(); }
  });

  it("discards checkpoint-only latency spans when the entire imported genesis and canonical journal match", async () => {
    const directory = makeDirectory();
    const left = join(directory, "left.sqlite");
    const right = join(directory, "right.sqlite");
    await checkpointedImport(left, "Same imported workspace");
    // Copy a closed database before the sidecar histories diverge. This keeps the manifest,
    // genesis and every journal envelope byte identical, so the checkpoint is otherwise valid.
    copyFileSync(left, right);
    const writer = new SqliteHubStore(createEmptyDataset(), left, { createIfMissing: false });
    await writer.appendBenchLatencySpans([{ id: "left-only-span", workspaceId: "ws-import", traceId: "fixture-trace",
      at: "2026-10-09T02:00:00.000Z", unitKind: "store", unitName: "foreign-checkpoint",
      startOffsetMs: 0, durationMs: 2, status: "ok", codeVersion: "fixture", sampleRate: 1 }]);
    writer.close();
    const reset = openSqliteDatabase(left, { createIfMissing: false });
    reset.prepare("DELETE FROM store_projection_checkpoint").run(); reset.close();
    new SqliteHubStore(createEmptyDataset(), left, { createIfMissing: false }).close();
    transplantCheckpoint(left, right);
    const inspector = openSqliteDatabase(right, { createIfMissing: false });
    expect(inspector.prepare("SELECT count(*) AS n FROM store_sidecar_records").get()).toEqual({ n: 0 });
    inspector.close();
    const reopened = new SqliteHubStore(createEmptyDataset(), right, { createIfMissing: false });
    try {
      expect(reopened.snapshot().benchLatencySpans).toEqual([]);
      expect(reopened.snapshot().worklogEntries).toHaveLength(32);
    } finally { reopened.close(); }
  });

  it("replays its own non-hot journal prefix when another checkpoint shares its genesis and final event", async () => {
    const directory = makeDirectory();
    const left = join(directory, "left.sqlite");
    const right = join(directory, "right.sqlite");
    await checkpointedImport(left, "Same imported workspace", "Left journal content");
    await checkpointedImport(right, "Same imported workspace", "Right journal content");
    transplantCheckpoint(left, right);
    const reopened = new SqliteHubStore(createEmptyDataset(), right, { createIfMissing: false });
    try {
      expect(reopened.snapshot().worklogEntries[0]!.summary).toBe("Right journal content");
      expect(reopened.snapshot().worklogEntries).toHaveLength(32);
    } finally { reopened.close(); }
  });

  it.each(["memory", "document", "worklog", "sidecar"] as const)(
    "publishes only the committed %s mutation after competing processes are killed on opposite commit boundaries",
    async (scenario) => {
      const directory = makeDirectory(); const path = join(directory, "hub.sqlite");
      await importSupabaseToSqlite(new ImportedFixture("Crash fixture"), path);
      const observer = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false });
      const inspector = openSqliteDatabase(path, { createIfMissing: false, busyTimeoutMs: 0 });
      const collection = scenario === "memory" ? "memories" : scenario === "document" ? "documents" : scenario === "sidecar" ? "benchLatencySpans" : "worklogEntries";
      const table = scenario === "sidecar" ? "store_sidecar_records" : "store_events";
      const idColumn = scenario === "sidecar" ? "record_id" : "entity_id";
      try {
        const doomed = startWorker(path, join(directory, "doomed"));
        const survivor = startWorker(path, join(directory, "survivor"));
        await Promise.all([waitBoundary(doomed, "online"), waitBoundary(survivor, "online")]);
        doomed.child.send!({ scenario, id: "doomed" });
        await waitBoundary(doomed, "journal-inserted-uncommitted");
        expect(inspector.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
        expect(() => inspector.exec("BEGIN IMMEDIATE")).toThrow(/locked|busy/i);
        survivor.child.send!({ scenario, id: "committed" });
        await waitBoundary(survivor, "attempting-write");
        await killWorker(doomed);
        expect(doomed.child.signalCode).toBe("SIGKILL");
        await waitBoundary(survivor, "committed");
        await killWorker(survivor);
        expect(survivor.child.signalCode).toBe("SIGKILL");
        observer.syncFromDisk();
        expect(observer.snapshot()[collection].map(({ id }) => id)).toEqual(["committed"]);
        expect(inspector.prepare(`SELECT ${idColumn} AS id FROM ${table} ORDER BY sequence`).all()).toEqual([{ id: "committed" }]);
      } finally { inspector.close(); observer.close(); }
      const reopened = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false });
      try {
        expect(reopened.snapshot()[collection].map(({ id }) => id)).toEqual(["committed"]);
        expect(reopened.snapshot().workspaces[0]!.name).toBe("Crash fixture");
      } finally { reopened.close(); }
    }, 45_000
  );

  it("refuses persisted import rows without a completed genesis manifest", () => {
    const path = join(makeDirectory(), "partial.sqlite");
    const database = openSqliteDatabase(path);
    const workspace = { id: "ws-import", ownerId: "fixture", slug: "partial", name: "Unsealed",
      createdAt: "2026-10-09T00:00:00.000Z" };
    database.prepare("INSERT INTO store_import_rows VALUES (?, ?, ?, ?)")
      .run("workspaces", 0, stableJson(workspace), sha256(workspace));
    database.close();
    expect(() => new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false })).toThrow(/no completed manifest/);
    expect(() => verifySupabaseSqliteImport(path)).toThrow(/no completed manifest/);
  });

  it.each([false, true])("reconciles a committed sidecar after checkpoint, and refuses hash drift (corrupt=%s)", async (corrupt) => {
    const path = join(makeDirectory(), "sidecar.sqlite");
    await checkpointedImport(path, "Sidecar fixture");
    const writer = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false });
    const record = { id: "post-checkpoint-span", workspaceId: "ws-import", traceId: "fixture-trace",
      at: "2026-10-09T02:00:00.000Z", unitKind: "store" as const, unitName: "after-checkpoint",
      startOffsetMs: 0, durationMs: 2, status: "ok" as const, codeVersion: "fixture", sampleRate: 1 };
    await writer.appendBenchLatencySpans([record]); writer.close();
    if (corrupt) {
      const database = openSqliteDatabase(path, { createIfMissing: false });
      database.exec("DROP TRIGGER store_sidecar_records_update_guard");
      database.prepare("UPDATE store_sidecar_records SET record_hash=? WHERE record_id=?").run("0".repeat(64), record.id);
      database.close();
      expect(() => new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false })).toThrow(/sidecar.*hash/);
    } else {
      const reopened = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false });
      try {
        expect(reopened.snapshot().benchLatencySpans).toEqual([record]);
        expect(reopened.snapshot().worklogEntries).toHaveLength(32);
      } finally { reopened.close(); }
    }
  });
});
