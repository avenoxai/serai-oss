import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { handleRedriveDlqCommand } from "../src/handlers/sync-triage.js";

function sampleDlqLine(seq: number, method: string = "appendReceipt"): string {
  return JSON.stringify({
    schemaVersion: 2,
    seq,
    failedAt: "2026-07-11T12:00:00.000Z",
    errorKind: "capacity",
    error: "Queue capacity exceeded",
    method,
    record: {
      schemaVersion: 2,
      seq,
      operationId: `op-${seq}`,
      key: `key-${seq}`,
      method,
      args: [{ payload: "x".repeat(500) }],
      createdAt: "2026-07-11T11:00:00.000Z"
    }
  });
}

describe("sync-triage scanDlqLines benchmark", () => {
  it("measures scanDlqLines execution performance across multiple DLQ sources", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-dlq-bench-"));
    const cacheDir = join(root, "cache");
    mkdirSync(cacheDir, { recursive: true });

    // Populate outbox.dlq.jsonl.1 and outbox.dlq.jsonl with 5,000 lines each (10,000 lines total)
    const file1Lines: string[] = [];
    const file2Lines: string[] = [];
    for (let i = 1; i <= 5000; i++) {
      file1Lines.push(sampleDlqLine(i));
      file2Lines.push(sampleDlqLine(5000 + i));
    }
    writeFileSync(join(cacheDir, "outbox.dlq.jsonl.1"), file1Lines.join("\n") + "\n");
    writeFileSync(join(cacheDir, "outbox.dlq.jsonl"), file2Lines.join("\n") + "\n");

    try {
      const start = performance.now();
      const result = await handleRedriveDlqCommand({
        flags: { cacheDir }
      });
      const elapsed = performance.now() - start;

      expect(result.scanned).toBe(10000);
      console.log(`[BENCHMARK] Scanned 10000 DLQ lines across 2 files in ${elapsed.toFixed(2)}ms`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
