import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { createReceipt, hashReceipt, sha256 } from "../src/receipt.js";
import { createEmptyDataset } from "../src/store/in-memory.js";
import { SqliteHubStore } from "../src/store/sqlite.js";
import { openSqliteDatabase } from "../src/store/sqlite-schema.js";

const execFileAsync = promisify(execFile);
const RECEIPTS = 50_000;
const RECEIPTS_PER_TRANSACTION = 5_000;

// Vitest 3.2.7 sends onTaskUpdate when a case starts and gives its reply 60 s; a worker whose event
// loop is blocked cannot read that reply. This case used to block for all of it: one transaction for
// every row, then two execFileSync benchmark children. FULL 38943299261 took 65 s here (cold open
// 23.9 s, checkpointed 8.2 s) and failed the shard with "Timeout calling onTaskUpdate" although every
// test passed; a 65 s execFileSync case reproduces that error and the same child awaited does not.
// So the rows go in bounded transactions with an event-loop turn between them, and the children
// are awaited while a heartbeat proves the loop kept turning.
it("opens 100k mixed audit events within the local memory/time budget, cold and checkpointed", async () => {
  const directory = mkdtempSync(join(tmpdir(), "serai-sqlite-scale-"));
  try {
    const path = join(directory, "hub.sqlite");
    new SqliteHubStore(createEmptyDataset(), path).close();
    const database = openSqliteDatabase(path);
    const event = database.prepare("INSERT INTO store_events(transaction_id,transaction_sequence,event_type,entity_id,payload_json,payload_hash,created_at) VALUES ('fixture',?,?,?,?,?,'2026-10-09T00:00:00.000Z')");
    const receiptRow = database.prepare("INSERT INTO tool_call_receipts(id,workspace_id,actor_id,tool_name,risk,input_hash,status,previous_receipt_hash,receipt_hash,sequence,metadata_json,metadata_present,request_hash,started_at,origin) VALUES (?, 'ws-scale', 'actor-scale', 'scale.probe', 'read', ?, 'executed', ?, ?, ?, '{}', 0, ?, ?, 'journal')");
    let previous: string | undefined;
    for (let first = 0; first < RECEIPTS; first += RECEIPTS_PER_TRANSACTION) {
      database.transaction(() => {
        for (let index = first; index < first + RECEIPTS_PER_TRANSACTION; index++) {
          const receipt = createReceipt({ id: `receipt-${index}`, workspaceId: "ws-scale", actorId: "actor-scale", toolName: "scale.probe", riskLevel: "read", status: "executed", input: { index } });
          receipt.startedAt = "2026-10-09T00:00:00.000Z"; receipt.sequence = index + 1; receipt.previousReceiptHash = previous;
          const { receiptHash: _previousHash, ...hashable } = receipt; receipt.receiptHash = hashReceipt(hashable); previous = receipt.receiptHash;
          const receiptEvent = { type: "receipt", record: receipt };
          receiptRow.run(receipt.id, receipt.inputHash, receipt.previousReceiptHash ?? null, receipt.receiptHash, receipt.sequence, receipt.requestHash, receipt.startedAt);
          event.run(index * 2, "receipt", receipt.id, JSON.stringify(receiptEvent), sha256(receiptEvent));
          const hook = { type: "hook_event", record: { id: `hook-${index}`, workspaceId: "ws-scale", actorId: "actor-scale", surface: "codex", eventName: "PostToolUse", occurredAt: "2026-10-09T00:00:00.000Z", metadata: { index } } };
          event.run(index * 2 + 1, "hook_event", hook.record.id, JSON.stringify(hook), sha256(hook));
        }
      })();
      await nextTurn();
    }
    database.close();
    let heartbeats = 0;
    const heartbeat = setInterval(() => { heartbeats += 1; }, 50);
    try {
      for (const phase of ["cold", "checkpointed"]) {
        const before = heartbeats;
        const { stdout } = await execFileAsync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./fixtures/sqlite-open-benchmark.ts", import.meta.url)), path], { timeout: 45_000, encoding: "utf8", maxBuffer: 4096 });
        expect(heartbeats - before, `the worker's event loop turned while the ${phase} child ran`).toBeGreaterThan(0);
        const result = JSON.parse(stdout);
        console.log(`SQLite 100k ${phase}: ${JSON.stringify(result)}`);
        expect(result.receipts).toBe(RECEIPTS); expect(result.hooks).toBe(RECEIPTS);
        expect(result.openedMs).toBeLessThan(30_000);
        expect(result.maxRssKiB).toBeLessThan(650 * 1024);
      }
    } finally { clearInterval(heartbeat); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 120_000);
