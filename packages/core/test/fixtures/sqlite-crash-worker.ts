import { writeSync } from "node:fs";
import { createEmptyDataset } from "../../src/store/empty-dataset.js";
import { SqliteHubStore } from "../../src/store/sqlite.js";
import type { SqliteDatabase } from "../../src/store/sqlite-schema.js";

const path = process.env.SERAI_TEST_SQLITE_PATH;
if (!path || !process.send) throw new Error("Crash worker requires a fixture path and IPC");
const store = new SqliteHubStore(createEmptyDataset(), path, { createIfMissing: false });

function announce(type: string): void {
  // A synchronous pipe write makes the SQL boundary observable before this process blocks.
  writeSync(1, `${JSON.stringify({ type })}\n`);
}

type Command = { scenario: "memory" | "document" | "worklog" | "sidecar"; id: "doomed" | "committed" };
process.on("message", async (command: Command) => {
  try {
    if (command.id === "doomed") {
      // This is a real SQLite transaction and a TEMP trigger on its actual connection, not
      // a database mock. SIGKILL occurs after the journal INSERT and before its COMMIT.
      const database = (store as unknown as { database: SqliteDatabase }).database;
      database.function("serai_test_crash_barrier", (id: string) => {
        if (id === "doomed") {
          announce("journal-inserted-uncommitted");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        return 0;
      });
      database.exec("CREATE TEMP TRIGGER crash_barrier AFTER INSERT ON main.store_events BEGIN SELECT serai_test_crash_barrier(NEW.entity_id); END");
      database.exec("CREATE TEMP TRIGGER sidecar_crash_barrier AFTER INSERT ON main.store_sidecar_records BEGIN SELECT serai_test_crash_barrier(NEW.record_id); END");
    }
    announce("attempting-write");
    const common = { id: command.id, workspaceId: "ws-import", scope: "global" as const };
    const now = "2026-10-09T02:00:00.000Z";
    if (command.scenario === "memory") {
      store.appendMemory({ ...common, namespace: "crash", subject: command.id,
        content: `Memory ${command.id}`, source: "agent", confidence: 1, createdAt: now });
    } else if (command.scenario === "document") {
      store.appendDocument({ ...common, sourceUri: `fixture://${command.id}`, path: `${command.id}.md`,
        title: command.id, mimeType: "text/markdown", kind: "markdown", status: "active",
        currentRevisionId: `revision-${command.id}`, currentVersion: 1, contentHash: command.id,
        createdBy: "fixture-actor", updatedBy: "fixture-actor", createdAt: now, updatedAt: now });
    } else if (command.scenario === "sidecar") {
      await store.appendBenchLatencySpans([{ id: command.id, workspaceId: "ws-import", traceId: command.id,
        at: now, unitKind: "store", unitName: "crash-fixture", startOffsetMs: 0,
        durationMs: 1, status: "ok", codeVersion: "fixture", sampleRate: 1 }]);
    } else {
      store.appendWorklogEntry({ ...common, actorId: "fixture-actor", surface: "codex", kind: "milestone",
        title: command.id, summary: `Worklog ${command.id}`, recordedAt: now, createdAt: now });
    }
    announce("committed");
    // Keep WAL and the connection open. The parent kills this process instead of close().
  } catch (error) {
    writeSync(2, `${error instanceof Error ? error.stack : String(error)}\n`);
    process.exit(23);
  }
});
announce("online");
