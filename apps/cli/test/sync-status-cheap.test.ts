import { mkdirSync, mkdtempSync, readSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendOutboxRecord, createEmptyDataset, createReceipt, drainOutbox, InMemoryHubStore, upsertSyncScope, writeEmbeddingCacheSyncState, writeSyncState } from "@serai/core";
import { describe, expect, it, vi } from "vitest";
import { syncScopeRegistryPath } from "../src/agent-config.js";
import { handleAcknowledgeDlqLossCommand, handleSyncStatusCommand } from "../src/handlers/sync.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readSync: vi.fn(actual.readSync) };
});

interface CheapScopeStatus {
  snapshotSyncedAt?: string;
  snapshotAgeMs?: number;
  embeddingCacheSyncedAt?: string;
  embeddingCacheAgeMs?: number;
  outboxDepth: number;
  outboxDepthExact: boolean;
  outbox: {
    depth: number;
    legacy: { exists: boolean; bytes: number };
    segments: { count: number; bytes: number };
    totalBytes: number;
    firstPending?: { seq: number; method: string; createdAt: string };
    dlqCount: number;
    dlqBytes: number;
    dlqGenerations: number;
    dlqLoss?: {
      droppedGenerations: number;
      droppedCount: number;
      droppedSeqRange?: { first: number; last: number };
      at: string;
      acknowledgedAt?: string;
    };
    retryEntries: Array<{ seq: number; attempts: number }>;
  };
  health: { verdict: "ok" | "warn" | "crit"; reasons: string[] };
}

const OUTBOX_PREFIX_TEST_BYTES = 70 * 1024;

function statusFor(home: string, now = new Date("2026-07-06T10:05:00.000Z")): CheapScopeStatus {
  const result = handleSyncStatusCommand({ flags: { homeDir: home }, now }) as { scopes: CheapScopeStatus[] };
  return result.scopes[0]!;
}

function registerCache(home: string): string {
  const cacheDir = join(home, "repo", ".serai", "cache");
  mkdirSync(cacheDir, { recursive: true });
  upsertSyncScope(
    syncScopeRegistryPath(home),
    { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" },
    new Date("2026-07-06T10:04:00.000Z")
  );
  return cacheDir;
}

function outboxLine(seq: number): string {
  return JSON.stringify({
    schemaVersion: 2,
    seq,
    method: "appendReceipt",
    args: [],
    createdAt: `2026-07-06T10:00:${String(seq).padStart(2, "0")}.000Z`
  });
}

describe("sync-status bounded metadata reads", () => {
  it("warns when a real drain reports that concurrent writes kept the backlog from shrinking", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "serai-sync-status-falling-behind-")));
    try {
      const cacheDir = registerCache(home);
      const syncedAt = "2026-07-06T10:04:00.000Z";
      writeFileSync(join(cacheDir, "snapshot.json"), JSON.stringify({
        schemaVersion: 1, syncedAt, dataset: {}
      }));
      mkdirSync(join(cacheDir, "embeddings"), { recursive: true });
      writeFileSync(join(cacheDir, "embeddings", "vectors.json"), JSON.stringify({
        schemaVersion: 1, syncedAt, vectors: {}
      }));
      writeSyncState(cacheDir, {
        schemaVersion: 1,
        lastPushedSeq: 0,
        pushedKeys: [],
        lastSyncedAt: syncedAt,
        lastSuccessAt: syncedAt
      });
      const appendReceipts = (start: number) => {
        for (let index = start; index < start + 12; index += 1) {
          appendOutboxRecord(cacheDir, "appendReceipt", [createReceipt({
            workspaceId: "ws_demo",
            projectId: "proj_serai",
            actorId: "agent_codex",
            sessionId: `sess_sync_status_${index}`,
            toolName: `hub.sync-status.${index}`,
            riskLevel: "write",
            status: "planned",
            input: { index }
          })]);
        }
      };
      appendReceipts(0);
      const flush = vi.fn(async () => {
        if (flush.mock.calls.length === 1) appendReceipts(12);
      });

      await drainOutbox(cacheDir, new InMemoryHubStore(createEmptyDataset()), flush, {
        maxRecordsPerFlush: 12,
        maxRecordsPerDrain: 12
      });

      expect(statusFor(home).health).toEqual({
        verdict: "warn",
        reasons: ["outbox drain falling-behind"]
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("drops stale retry-ledger critical health after one drain cycle", async () => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-status-cheap-"));
    try {
      const cacheDir = registerCache(home);
      writeFileSync(join(cacheDir, "snapshot.json"), JSON.stringify({
        schemaVersion: 1,
        syncedAt: "2026-07-06T10:04:00.000Z",
        dataset: {}
      }));
      mkdirSync(join(cacheDir, "embeddings"), { recursive: true });
      writeFileSync(join(cacheDir, "embeddings", "vectors.json"), JSON.stringify({
        schemaVersion: 1,
        syncedAt: "2026-07-06T10:04:00.000Z",
        vectors: {}
      }));
      writeFileSync(join(cacheDir, "outbox.seq.json"), JSON.stringify({ schemaVersion: 2, nextSeq: 6, committedSeq: 5 }));
      writeFileSync(join(cacheDir, "outbox.retry.json"), JSON.stringify({
        schemaVersion: 1,
        entries: [
          { seq: 2, key: "stale", method: "flush", classification: "flush", attempts: 338, lastError: "old conflict", lastAttemptAt: "2026-07-05T00:00:00.000Z" }
        ]
      }));
      writeSyncState(cacheDir, {
        schemaVersion: 1,
        lastPushedSeq: 5,
        pushedKeys: [],
        lastSyncedAt: "2026-07-06T10:04:00.000Z",
        lastSuccessAt: "2026-07-06T10:04:00.000Z",
        lastCycleStartedAt: "2026-07-06T10:04:00.000Z",
        lastCycleCompletedAt: "2026-07-06T10:04:00.000Z"
      });

      const before = statusFor(home);
      expect(before.outbox.retryEntries).toMatchObject([{ seq: 2, attempts: 338 }]);
      expect(before.health).toMatchObject({ verdict: "crit", reasons: ["1 outbox retry record(s) pending"] });

      await drainOutbox(cacheDir, new InMemoryHubStore(createEmptyDataset()));
      const after = statusFor(home);

      expect(after.outbox.retryEntries).toEqual([]);
      expect(after.health).toEqual({ verdict: "ok", reasons: [] });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("includes a legacy-only outbox in depth, first-pending, and byte inventory", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-status-cheap-"));
    try {
      const cacheDir = registerCache(home);
      const legacyPath = join(cacheDir, "outbox.jsonl");
      writeFileSync(legacyPath, `${outboxLine(1)}\n${outboxLine(2)}\n`);
      writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 0, pushedKeys: [] });

      const scope = statusFor(home);

      expect(scope).toMatchObject({
        outboxDepth: 2,
        outboxDepthExact: false,
        outbox: {
          depth: 2,
          legacy: { exists: true, bytes: statSync(legacyPath).size },
          segments: { count: 0, bytes: 0 },
          totalBytes: statSync(legacyPath).size,
          firstPending: { seq: 1, method: "appendReceipt" }
        }
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reports DLQ bytes, active generations, and cumulative loss receipt", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-status-cheap-"));
    try {
      const cacheDir = registerCache(home);
      const dlq = JSON.stringify({
        schemaVersion: 2,
        failedAt: "2026-07-06T10:00:00.000Z",
        seq: 7,
        key: "dead-7",
        method: "appendReceipt",
        errorKind: "permanent",
        error: "test",
        record: { seq: 7, key: "dead-7", method: "appendReceipt", args: [], createdAt: "2026-07-06T10:00:00.000Z" }
      });
      const currentPath = join(cacheDir, "outbox.dlq.jsonl");
      const rotatedPath = `${currentPath}.1`;
      writeFileSync(currentPath, `${dlq}\n`);
      writeFileSync(rotatedPath, `${dlq}\n`);
      writeFileSync(join(cacheDir, "outbox.dlq.meta.json"), JSON.stringify({
        schemaVersion: 1,
        droppedGenerations: 2,
        droppedCount: 9,
        droppedSeqRange: { first: 1, last: 6 },
        at: "2026-07-06T09:59:00.000Z"
      }));

      const scope = statusFor(home);

      expect(scope.outbox).toMatchObject({
        dlqCount: 2,
        dlqBytes: statSync(currentPath).size + statSync(rotatedPath).size,
        dlqGenerations: 2,
        dlqLoss: {
          droppedGenerations: 2,
          droppedCount: 9,
          droppedSeqRange: { first: 1, last: 6 }
        }
      });
      expect(scope.health.reasons).toContain("outbox DLQ dropped 2 generation(s)");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps unacknowledged DLQ drops warning and treats acknowledged loss evidence as informational", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-status-dlq-ack-"));
    try {
      const cacheDir = registerCache(home);
      const metaPath = join(cacheDir, "outbox.dlq.meta.json");
      const loss = {
        schemaVersion: 1,
        droppedGenerations: 1,
        droppedCount: 3,
        droppedSeqRange: { first: 1, last: 3 },
        at: "2026-07-06T09:59:00.000Z"
      };
      writeFileSync(metaPath, JSON.stringify(loss));
      const unacknowledged = statusFor(home);
      expect(unacknowledged.health.reasons).toContain("outbox DLQ dropped 1 generation(s)");

      writeFileSync(metaPath, JSON.stringify({
        ...loss,
        acknowledgedAt: "2026-07-06T10:04:00.000Z"
      }));
      const acknowledged = statusFor(home);
      expect(acknowledged.health.reasons).not.toContain("outbox DLQ dropped 1 generation(s)");
      expect(acknowledged.health.reasons).toContain("outbox DLQ drop acknowledged (1 generation(s))");
      expect(acknowledged.outbox.dlqLoss).toMatchObject({
        droppedGenerations: 1,
        acknowledgedAt: "2026-07-06T10:04:00.000Z"
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("exposes a local command handler that acknowledges loss while preserving its evidence", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-status-dlq-ack-command-"));
    try {
      const cacheDir = registerCache(home);
      writeFileSync(join(cacheDir, "outbox.dlq.meta.json"), JSON.stringify({
        schemaVersion: 1,
        droppedGenerations: 2,
        droppedCount: 9,
        droppedSeqRange: { first: 1, last: 9 },
        at: "2026-07-06T09:59:00.000Z"
      }));
      const result = handleAcknowledgeDlqLossCommand({
        flags: { cacheDir },
        now: new Date("2026-07-06T10:04:00.000Z")
      });
      expect(result).toMatchObject({
        acknowledged: true,
        cacheDir,
        loss: {
          droppedGenerations: 2,
          droppedCount: 9,
          droppedSeqRange: { first: 1, last: 9 },
          acknowledgedAt: "2026-07-06T10:04:00.000Z"
        }
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not scan a multi-megabyte tail merely to decide sidecar depth exactness", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-status-cheap-"));
    try {
      const cacheDir = registerCache(home);
      const segmentsDir = join(cacheDir, "outbox.segments");
      const segmentPath = join(segmentsDir, "00000000000000000500.jsonl");
      mkdirSync(segmentsDir, { recursive: true });
      writeFileSync(segmentPath, `${outboxLine(500)}\n${"x".repeat(4 * 1024 * 1024)}`);
      writeFileSync(join(cacheDir, "outbox.seq.json"), JSON.stringify({ schemaVersion: 1, nextSeq: 1001 }));
      writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 499, pushedKeys: [] });

      const snapshotSyncedAt = "2026-07-06T10:03:00.000Z";
      writeFileSync(
        join(cacheDir, "snapshot.json"),
        `{"schemaVersion":1,"syncedAt":"${snapshotSyncedAt}","scope":{},"dataset":"${"s".repeat(5 * 1024 * 1024)}"}`
      );
      const embeddingDir = join(cacheDir, "embeddings");
      mkdirSync(embeddingDir, { recursive: true });
      writeFileSync(
        join(embeddingDir, "vectors.json"),
        `{"schemaVersion":1,"provider":"test","syncedAt":"2026-07-06T10:04:00.000Z","vectors":{"filler":"${"v".repeat(2 * 1024 * 1024)}"}}`
      );

      const readSpy = vi.mocked(readSync);
      readSpy.mockClear();
      const scope = statusFor(home);
      const readCalls = readSpy.mock.calls as unknown as Array<unknown[]>;
      const requestedBytes = readCalls.reduce((total, call) => (
        total + (typeof call[3] === "number" ? call[3] : 0)
      ), 0);

      expect(scope).toMatchObject({
        snapshotSyncedAt,
        snapshotAgeMs: 120_000,
        embeddingCacheSyncedAt: "2026-07-06T10:04:00.000Z",
        embeddingCacheAgeMs: 60_000,
        outboxDepth: 501,
        outboxDepthExact: false,
        outbox: {
          depth: 501,
          segments: { count: 1, bytes: statSync(segmentPath).size }
        }
      });
      expect(scope.outbox.firstPending).toMatchObject({ seq: 500, method: "appendReceipt" });
      expect(requestedBytes).toBeLessThan(128 * 1024);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("falls back to segment names plus only the last segment body", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-status-cheap-"));
    try {
      const cacheDir = registerCache(home);
      const segmentsDir = join(cacheDir, "outbox.segments");
      mkdirSync(segmentsDir, { recursive: true });
      writeFileSync(join(segmentsDir, "00000000000000000001.jsonl"), "x".repeat(4 * 1024 * 1024));
      writeFileSync(
        join(segmentsDir, "00000000000000000100.jsonl"),
        `${outboxLine(100)}\n${outboxLine(101)}\n`
      );
      writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 99, pushedKeys: [] });

      const readSpy = vi.mocked(readSync);
      readSpy.mockClear();
      const scope = statusFor(home);
      const requestedBytes = (readSpy.mock.calls as unknown as Array<unknown[]>).reduce((total, call) => (
        total + (typeof call[3] === "number" ? call[3] : 0)
      ), 0);

      expect(scope.outboxDepthExact).toBe(false);
      expect(scope.outboxDepth).toBe(2);
      expect(scope.outbox.firstPending).toMatchObject({ seq: 100, method: "appendReceipt" });
      expect(scope.outbox.segments.count).toBe(2);
      expect(requestedBytes).toBeLessThan(256 * 1024);

      writeFileSync(join(cacheDir, "outbox.seq.json"), "{torn");
      const invalidSidecar = statusFor(home);
      expect(invalidSidecar.outboxDepthExact).toBe(false);
      expect(invalidSidecar.outboxDepth).toBe(2);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("finds firstPending in the containing segment and omits it when drained", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-status-cheap-"));
    try {
      const cacheDir = registerCache(home);
      const segmentsDir = join(cacheDir, "outbox.segments");
      mkdirSync(segmentsDir, { recursive: true });
      writeFileSync(join(segmentsDir, "00000000000000000001.jsonl"), `${outboxLine(1)}\n${outboxLine(2)}\n${outboxLine(3)}\n`);
      writeFileSync(join(segmentsDir, "00000000000000000004.jsonl"), `${outboxLine(4)}\n${outboxLine(5)}\n${outboxLine(6)}\n`);
      writeFileSync(join(cacheDir, "outbox.seq.json"), JSON.stringify({ schemaVersion: 1, nextSeq: 7 }));
      writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 4, pushedKeys: [] });

      expect(statusFor(home).outbox.firstPending).toMatchObject({ seq: 5, method: "appendReceipt" });

      writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 6, pushedKeys: [] });
      const drained = statusFor(home);
      expect(drained.outboxDepth).toBe(0);
      expect(drained.outboxDepthExact).toBe(true);
      expect(drained.outbox.firstPending).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("scans beyond a 64KiB acknowledged prefix and into the next segment for firstPending", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-status-cheap-"));
    try {
      const cacheDir = registerCache(home);
      const segmentsDir = join(cacheDir, "outbox.segments");
      mkdirSync(segmentsDir, { recursive: true });
      const oversizedAcknowledged = JSON.stringify({
        schemaVersion: 2,
        seq: 1,
        method: "appendReceipt",
        args: [{ padding: "x".repeat(OUTBOX_PREFIX_TEST_BYTES) }],
        createdAt: "2026-07-06T10:00:01.000Z"
      });
      writeFileSync(join(segmentsDir, "00000000000000000001.jsonl"), `${oversizedAcknowledged}\n`);
      writeFileSync(join(segmentsDir, "00000000000000000003.jsonl"), `${outboxLine(3)}\n`);
      writeFileSync(join(cacheDir, "outbox.seq.json"), JSON.stringify({ schemaVersion: 1, nextSeq: 4 }));
      writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 1, pushedKeys: [] });

      expect(statusFor(home).outbox.firstPending).toMatchObject({ seq: 3, method: "appendReceipt" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("names an embedding cache frozen at the byte ceiling as a warn finding", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-status-cheap-"));
    try {
      const cacheDir = registerCache(home);
      writeFileSync(join(cacheDir, "outbox.seq.json"), JSON.stringify({ schemaVersion: 1, nextSeq: 1 }));
      const frozen = "embedding cache frozen: ceiling 2147483648 bytes reached; raise SERAI_EMBEDDING_CACHE_MAX_BYTES";
      expect(statusFor(home).health.reasons).not.toContain(frozen);
      writeEmbeddingCacheSyncState(cacheDir, {
        schemaVersion: 1, lastAttemptAt: "2026-07-06T10:04:00.000Z", outcome: "ceiling", consecutiveFailures: 1, ceilingBytes: 2_147_483_648
      });
      const scope = statusFor(home) as CheapScopeStatus & { embeddingCacheIssue?: string };
      expect(scope.embeddingCacheIssue).toBe(frozen);
      expect(scope.health.reasons).toContain(frozen);
      expect(scope.health.verdict).not.toBe("ok");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("falls back to snapshot and embedding mtimes when bounded headers are invalid", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-status-cheap-"));
    try {
      const cacheDir = registerCache(home);
      const snapshotPath = join(cacheDir, "snapshot.json");
      const embeddingPath = join(cacheDir, "embeddings", "vectors.json");
      mkdirSync(join(cacheDir, "embeddings"), { recursive: true });
      writeFileSync(snapshotPath, "{\"dataset\":{}}");
      writeFileSync(embeddingPath, "{\"vectors\":{}}");
      writeFileSync(join(cacheDir, "outbox.seq.json"), JSON.stringify({ schemaVersion: 1, nextSeq: 1 }));
      const mtime = new Date("2026-07-06T10:00:00.000Z");
      utimesSync(snapshotPath, mtime, mtime);
      utimesSync(embeddingPath, mtime, mtime);

      const scope = statusFor(home);

      expect(scope).toMatchObject({
        snapshotSyncedAt: mtime.toISOString(),
        snapshotAgeMs: 300_000,
        embeddingCacheSyncedAt: mtime.toISOString(),
        embeddingCacheAgeMs: 300_000
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("accepts v2 seq sidecars while keeping every positive high-water span explicitly inexact", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-status-cheap-"));
    try {
      const cacheDir = registerCache(home);
      const segmentsDir = join(cacheDir, "outbox.segments");
      const segmentPath = join(segmentsDir, "00000000000000000001.jsonl");
      mkdirSync(segmentsDir, { recursive: true });
      writeFileSync(segmentPath, `${outboxLine(1)}\n${outboxLine(3)}\n`);
      writeFileSync(join(cacheDir, "outbox.seq.json"), JSON.stringify({ schemaVersion: 2, nextSeq: 4 }));
      writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 0, pushedKeys: [] });

      const gapped = statusFor(home);
      expect(gapped).toMatchObject({
        outboxDepth: 3,
        outboxDepthExact: false,
        outbox: { depth: 3, firstPending: { seq: 1 } }
      });

      writeFileSync(segmentPath, `${outboxLine(1)}\n${outboxLine(2)}\n${outboxLine(3)}\n`);
      const contiguous = statusFor(home);
      expect(contiguous).toMatchObject({ outboxDepth: 3, outboxDepthExact: false });

      writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 3, pushedKeys: [] });
      const drained = statusFor(home);
      expect(drained).toMatchObject({ outboxDepth: 0, outboxDepthExact: true });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
