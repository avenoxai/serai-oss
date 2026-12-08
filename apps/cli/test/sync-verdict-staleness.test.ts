import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendOutboxRecord,
  recordSyncVerdict,
  syncVerdictStatusPath,
  upsertSyncScope,
  writeSyncState
} from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncScopeRegistryPath } from "../src/agent-config.js";
import { handleSyncStatusCommand } from "../src/handlers/sync.js";
import { DEFAULT_SYNC_DAEMON_CYCLE_INTERVAL_MS } from "../src/sync-daemon.js";

interface PushStateResult {
  verdict: "ok" | "warn" | "crit" | "unknown" | "unknown-stale";
  reasons: string[];
  outboxDepth: number;
  dlqCount: number;
  stale: boolean;
  staleReason?: string;
  basisShape?: "aggregate-only" | "per-scope";
  persisted?: {
    basis?: {
      scopes?: Array<{ scopeKey: string; ackedSeq: number; lastPushedSeq: number }>;
    };
  };
}

describe("sync verdict staleness", () => {
  const now = new Date("2026-08-27T21:00:00.000Z");
  let home: string;
  let cacheDir: string;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    home = mkdtempSync(join(tmpdir(), "serai-sync-verdict-staleness-"));
    cacheDir = join(home, "repo", ".serai", "cache");
    mkdirSync(cacheDir, { recursive: true });
    upsertSyncScope(
      syncScopeRegistryPath(home),
      { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" },
      now
    );
    appendOutboxRecord(cacheDir, "appendHookEvent", [{ id: "pending-1" }]);
    appendOutboxRecord(cacheDir, "appendHookEvent", [{ id: "pending-2" }]);
    writeSyncState(cacheDir, {
      schemaVersion: 1,
      lastPushedSeq: 0,
      pushedKeys: []
    });
    writeFileSync(join(cacheDir, "outbox.dlq.jsonl"), `${JSON.stringify({
      schemaVersion: 2,
      failedAt: now.toISOString(),
      seq: 3,
      key: "dead-3",
      method: "appendHookEvent",
      errorKind: "permanent",
      error: "fixture failure",
      record: {
        schemaVersion: 2,
        seq: 3,
        operationId: "dead-3",
        key: "dead-3",
        method: "appendHookEvent",
        args: [{}],
        createdAt: now.toISOString()
      }
    })}\n`);
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(home, { recursive: true, force: true });
  });

  function persistVerdict(
    evaluatedAt: Date,
    scopes: Array<{ scopeKey: string; ackedSeq: number; lastPushedSeq: number }> = [
      { scopeKey: cacheDir, ackedSeq: 0, lastPushedSeq: 0 }
    ]
  ): void {
    recordSyncVerdict({
      path: syncVerdictStatusPath(home),
      now: evaluatedAt,
      observation: {
        verdict: "crit",
        reasons: ["outbox blocked at stale seq"],
        outboxDepth: 99,
        dlqCount: 88,
        basis: {
          ackedSeq: Math.max(0, ...scopes.map((scope) => scope.ackedSeq)),
          lastPushedSeq: Math.max(0, ...scopes.map((scope) => scope.lastPushedSeq)),
          evaluatedAt: evaluatedAt.toISOString(),
          scopes
        }
      }
    });
  }

  function writeRawVerdict(basis?: unknown): void {
    writeFileSync(syncVerdictStatusPath(home), JSON.stringify({
      schemaVersion: 1,
      verdict: "crit",
      reasons: ["persisted reason must not be re-emitted"],
      outboxDepth: 99,
      dlqCount: 88,
      evaluatedAt: now.toISOString(),
      ...(basis === undefined ? {} : { basis })
    }));
  }

  function addScope(name: string, lastPushedSeq: number): string {
    const nextCacheDir = join(home, name, ".serai", "cache");
    mkdirSync(nextCacheDir, { recursive: true });
    upsertSyncScope(
      syncScopeRegistryPath(home),
      { cacheDir: nextCacheDir, workspaceId: `ws_${name}`, projectId: `proj_${name}` },
      now
    );
    writeSyncState(nextCacheDir, { schemaVersion: 1, lastPushedSeq, pushedKeys: [] });
    return nextCacheDir;
  }

  function pushState(): PushStateResult {
    return (handleSyncStatusCommand({ flags: { homeDir: home }, now }) as { pushState: PushStateResult }).pushState;
  }

  it("passes a fresh verdict through with its recorded reasons and counts", () => {
    persistVerdict(now);

    expect(pushState()).toMatchObject({
      verdict: "crit",
      reasons: ["outbox blocked at stale seq"],
      outboxDepth: 99,
      dlqCount: 88,
      stale: false,
      basisShape: "per-scope",
      persisted: {
        basis: {
          scopes: [{ scopeKey: cacheDir, ackedSeq: 0, lastPushedSeq: 0 }]
        }
      }
    });
  });

  it("expires an aged verdict and replaces stale reasons and counts with live evidence", () => {
    persistVerdict(new Date(now.getTime() - (2 * DEFAULT_SYNC_DAEMON_CYCLE_INTERVAL_MS) - 1));

    expect(pushState()).toMatchObject({
      verdict: "unknown-stale",
      reasons: [],
      outboxDepth: 2,
      dlqCount: 1,
      stale: true,
      staleReason: "evaluated-at-expired"
    });
  });

  it("expires a verdict when the live pushed sequence advances past its basis", () => {
    persistVerdict(now);
    writeSyncState(cacheDir, {
      schemaVersion: 1,
      lastPushedSeq: 1,
      pushedKeys: []
    });

    expect(pushState()).toMatchObject({
      verdict: "unknown-stale",
      reasons: [],
      outboxDepth: 1,
      dlqCount: 1,
      stale: true,
      staleReason: "last-pushed-seq-advanced"
    });
  });

  it("expires when only the lower-sequence scope advances even though the aggregate maximum is unchanged", () => {
    const lowerCacheDir = addScope("lower", 1);
    writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 10, pushedKeys: [] });
    persistVerdict(now, [
      { scopeKey: cacheDir, ackedSeq: 10, lastPushedSeq: 10 },
      { scopeKey: lowerCacheDir, ackedSeq: 1, lastPushedSeq: 1 }
    ]);
    writeSyncState(lowerCacheDir, { schemaVersion: 1, lastPushedSeq: 2, pushedKeys: [] });

    expect(pushState()).toMatchObject({
      verdict: "unknown-stale",
      reasons: [],
      stale: true,
      staleReason: "last-pushed-seq-advanced",
      basisShape: "per-scope"
    });
  });

  it("expires when a new live scope absent from the basis has push progress", () => {
    persistVerdict(now);
    addScope("new-scope", 1);

    expect(pushState()).toMatchObject({
      verdict: "unknown-stale",
      reasons: [],
      stale: true,
      staleReason: "last-pushed-seq-advanced",
      basisShape: "per-scope"
    });
  });

  it("treats a snapshot without a basis as unknown-stale and reports live numbers", () => {
    writeRawVerdict();

    expect(pushState()).toMatchObject({
      verdict: "unknown-stale",
      reasons: [],
      outboxDepth: 2,
      dlqCount: 1,
      stale: true,
      staleReason: "basis-missing"
    });
  });

  it.each([
    ["negative sequence", { ackedSeq: -1, lastPushedSeq: 0, evaluatedAt: now.toISOString(), scopes: [] }],
    ["non-ISO evaluatedAt", { ackedSeq: 0, lastPushedSeq: 0, evaluatedAt: "not-a-date", scopes: [] }]
  ])("treats a snapshot with an invalid basis (%s) as basis-missing", (_label, basis) => {
    writeRawVerdict(basis);

    expect(pushState()).toMatchObject({
      verdict: "unknown-stale",
      reasons: [],
      outboxDepth: 2,
      dlqCount: 1,
      stale: true,
      staleReason: "basis-missing"
    });
  });

  it("reports an aggregate-only basis and falls back to the aggregate sequence comparison", () => {
    writeRawVerdict({
      ackedSeq: 0,
      lastPushedSeq: 0,
      evaluatedAt: now.toISOString()
    });
    writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 1, pushedKeys: [] });

    expect(pushState()).toMatchObject({
      verdict: "unknown-stale",
      reasons: [],
      stale: true,
      staleReason: "last-pushed-seq-advanced",
      basisShape: "aggregate-only"
    });
  });

  it("reports a missing verdict as unknown rather than critical", () => {
    expect(pushState()).toMatchObject({
      verdict: "unknown",
      reasons: [],
      outboxDepth: 2,
      dlqCount: 1,
      stale: false
    });
  });
});
