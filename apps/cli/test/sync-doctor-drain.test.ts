import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { upsertSyncScope, writeSyncState } from "@serai/core";
import { afterEach, describe, expect, it } from "vitest";

import { syncScopeRegistryPath } from "../src/agent-config.js";
import { handleSyncStatusCommand } from "../src/handlers/sync.js";

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe("sync doctor drain diagnostics", () => {
  it("surfaces the adaptive flush ceiling and reasoned projection skips", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-doctor-drain-"));
    homes.push(home);
    const cacheDir = join(home, "repo", ".serai", "cache");
    mkdirSync(cacheDir, { recursive: true });
    upsertSyncScope(
      syncScopeRegistryPath(home),
      { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" },
      new Date("2026-08-01T12:00:00.000Z")
    );
    writeSyncState(cacheDir, {
      schemaVersion: 1,
      lastPushedSeq: 7,
      pushedKeys: [],
      lastDrainAttemptAt: "2026-08-01T12:00:00.000Z",
      lastDrainProgressAt: "2026-08-01T12:00:00.000Z",
      outboxDrain: {
        attemptedAt: "2026-08-01T12:00:00.000Z",
        completedAt: "2026-08-01T12:00:01.000Z",
        classification: "completed-with-errors",
        ackedSeq: 7,
        pushed: 1,
        skipped: 1,
        skippedByReason: { "unsupported-subagent-live-kind": 1 },
        pendingBefore: 1,
        pendingAfter: 0,
        dlqBefore: 0,
        dlqAfter: 0,
        flushBatchSize: 64,
        errors: []
      }
    });

    const result = handleSyncStatusCommand({
      flags: { homeDir: home },
      now: new Date("2026-08-01T12:00:02.000Z")
    }) as {
      scopes: Array<{
        drain: {
          flushBatchSize?: number;
          skippedByReason?: Record<string, number>;
        };
      }>;
    };

    expect(result.scopes[0]?.drain).toMatchObject({
      flushBatchSize: 64,
      skippedByReason: { "unsupported-subagent-live-kind": 1 }
    });
  });
});
