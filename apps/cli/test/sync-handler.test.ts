import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendOutboxRecord,
  classifyWarRoomExecutionLogLevel,
  createDemoDataset,
  createReceipt,
  EMBEDDING_CACHE_SCHEMA_VERSION,
  InMemoryHubStore,
  persistMirrorSnapshot,
  readOutboxRecords,
  readSyncScopeRegistry,
  readSyncState,
  readSyncVerdictSnapshot,
  recordSyncVerdict,
  syncVerdictStatusPath,
  upsertSyncScope,
  writeEmbeddingCache,
  writeSyncState
} from "@serai/core";
import { describe, expect, it, vi } from "vitest";
import { daemonPidfilePath, syncScopeRegistryPath } from "../src/agent-config.js";
import { printHuman } from "../src/dispatch/print-human.js";
import {
  assessSyncHealth,
  autoRedriveCapacitySpills,
  emitSyncHealthWarRoomEvents,
  handleCacheDoctorCommand,
  handleSyncStatusCommand,
  handleSyncTickCommand,
  persistPushVisibleVerdict,
  recordSyncStatusSignal,
  shouldNotifyDesktop,
  syncHealthWarRoomLogLevel,
  syncVerdictNotificationText,
  type SyncHealthAssessment
} from "../src/handlers/sync.js";

describe("sync handlers", () => {
  it("does not flush when sync-tick cannot resolve a local cache directory", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "serai-sync-handler-"));
    let flushed = false;
    try {
      const result = await handleSyncTickCommand({
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        flushRuntimeStore: async () => {
          flushed = true;
        },
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        cwd
      });
      expect(result).toEqual({ synced: false, reason: "no-cache-dir" });
      expect(flushed).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("runs the one-shot embedding sync for the resolved cache scope", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-sync-handler-"));
    const previousCacheDir = process.env.SERAI_CACHE_DIR;
    const previousCachePath = process.env.SERAI_CONTEXT_CACHE_PATH;
    try {
      mkdirSync(join(tempDir, ".git"), { recursive: true });
      mkdirSync(join(tempDir, ".serai"), { recursive: true });
      writeFileSync(
        join(tempDir, ".serai", "config.json"),
        JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 }),
        "utf8"
      );
      const cacheDir = join(tempDir, "cache");
      process.env.SERAI_CACHE_DIR = cacheDir;
      process.env.SERAI_CONTEXT_CACHE_PATH = "";
      let seenScope: unknown;

      const result = await handleSyncTickCommand({
        runtimeStore: new InMemoryHubStore(createDemoDataset()),
        flushRuntimeStore: async () => {},
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        cwd: tempDir,
        embeddingSync: async (scope) => {
          seenScope = scope;
          return { skipped: false, remote: 2, pulled: 1, total: 2 };
        }
      });

      expect(result).toMatchObject({
        synced: true,
        embeddings: { skipped: false, remote: 2, pulled: 1, total: 2 }
      });
      expect(seenScope).toEqual({ cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" });
    } finally {
      if (previousCacheDir === undefined) delete process.env.SERAI_CACHE_DIR;
      else process.env.SERAI_CACHE_DIR = previousCacheDir;
      if (previousCachePath === undefined) delete process.env.SERAI_CONTEXT_CACHE_PATH;
      else process.env.SERAI_CONTEXT_CACHE_PATH = previousCachePath;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("renders sync-status from local files without network access", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-status-"));
    const cacheDir = join(home, "repo", ".serai", "cache");
    const now = new Date("2026-07-06T10:05:00.000Z");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      upsertSyncScope(syncScopeRegistryPath(home), { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, new Date("2026-07-06T10:00:00.000Z"));
      writeFileSync(daemonPidfilePath(home), JSON.stringify({
        pid: 21441,
        startedAt: "2026-07-06T09:00:00.000Z",
        heartbeatAt: "2026-07-06T10:04:30.000Z"
      }));
      persistMirrorSnapshot(cacheDir, createDemoDataset(), { workspaceId: "ws_demo", projectId: "proj_serai" });
      writeSyncState(cacheDir, {
        schemaVersion: 1,
        lastPushedSeq: 7,
        pushedKeys: [],
        lastCycleStartedAt: "2026-07-06T10:01:00.000Z",
        lastError: "cycle exceeded 360000ms without completing",
        consecutiveErrors: 1
      });
      writeEmbeddingCache(cacheDir, {
        schemaVersion: EMBEDDING_CACHE_SCHEMA_VERSION,
        provider: "gemini",
        model: "gemini-test",
        dimensions: 2,
        inputVersion: "test",
        syncedAt: "2026-07-06T10:03:00.000Z",
        vectors: {}
      });
      writeFileSync(join(cacheDir, "failure-search.dlq.jsonl"), [
        JSON.stringify({ seq: 1, errorKind: "permanent", error: "credential detail must not surface" }),
        JSON.stringify({ seq: 2, errorKind: "attempts-exhausted", error: "backend detail must not surface" }),
        "malformed"
      ].join("\n"));
      writeFileSync(join(cacheDir, "failure-search.quarantine.jsonl"), "unclassifiable payload\n");
      recordSyncVerdict({
        path: syncVerdictStatusPath(home),
        now,
        observation: {
          verdict: "warn",
          reasons: ["cycle pending"],
          outboxDepth: 0,
          dlqCount: 0,
          basis: {
            ackedSeq: 7,
            lastPushedSeq: 7,
            evaluatedAt: now.toISOString(),
            scopes: [{ scopeKey: cacheDir, ackedSeq: 7, lastPushedSeq: 7 }]
          }
        }
      });

      const result = handleSyncStatusCommand({ flags: { homeDir: home }, now }) as {
        network: string;
        health: { verdict: string; reasons: string[]; counts: { warn: number } };
        daemon: { pid: number; heartbeatAgeMs: number; stale: boolean };
        registry: { scopeCount: number };
        freshnessTelemetry: { scope: string; snapshot: { facets: { documents: { hydrated: number } } } };
        pushState: { agreesWithPull: boolean; persisted: { verdict: string; lastNotificationAt?: string } };
        scopes: Array<{
          cacheDir: string;
          health: { verdict: string; reasons: string[] };
          cyclePending: boolean;
          lastError?: string;
          embeddingCacheAgeMs?: number;
          outbox: { depth: number; dlqCount: number; retryEntries: unknown[] };
          failureSearchDeadLetters: { count: number; byErrorKind: Record<string, number>; malformed: number; unreadable: boolean };
          failureSearchQuarantine: { count: number; unreadable: boolean };
        }>;
      };

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(result.network).toBe("not-used");
      expect(result.health.verdict).toBe("warn");
      expect(result.health.counts.warn).toBe(1);
      expect(result.daemon).toMatchObject({ pid: 21441, heartbeatAgeMs: 30_000, stale: false });
      expect(result.registry.scopeCount).toBe(1);
      expect(result.freshnessTelemetry).toMatchObject({
        scope: "process-local",
        snapshot: { facets: { documents: { hydrated: expect.any(Number) } } }
      });
      expect(result.pushState).toMatchObject({
        agreesWithPull: true,
        persisted: { verdict: "warn" }
      });
      expect(result.scopes[0]).toMatchObject({
        cacheDir,
        health: { verdict: "warn" },
        cyclePending: true,
        lastError: "cycle exceeded 360000ms without completing",
        embeddingCacheAgeMs: 120_000,
        outbox: { depth: 0, dlqCount: 0, retryEntries: [] },
        failureSearchDeadLetters: {
          count: 2,
          byErrorKind: { permanent: 1, "attempts-exhausted": 1 },
          malformed: 1,
          unreadable: false
        },
        failureSearchQuarantine: { count: 1, unreadable: false }
      });
      expect(JSON.stringify(result)).not.toContain("credential detail");
      expect(JSON.stringify(result)).not.toContain("backend detail");
      expect(JSON.stringify(result)).not.toContain("unclassifiable payload");
      expect(assessSyncHealth({ flags: { homeDir: home }, now })).toEqual({
        health: result.health,
        daemon: result.daemon,
        registry: result.registry,
        scopes: result.scopes
      });
    } finally {
      vi.unstubAllGlobals();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each([
    { label: "default budget", env: {}, budget: 4 * 1024 * 1024 },
    { label: "env override", env: { SERAI_SYNC_STATUS_BYTE_BUDGET: "256" }, budget: 256 },
    { label: "zero budget", env: { SERAI_SYNC_STATUS_BYTE_BUDGET: "0" }, budget: 0 }
  ])("bounds first-pending inspection by the $label", ({ env, budget }) => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-status-budget-"));
    const cacheDir = join(home, "repo", ".serai", "cache");
    const now = new Date("2026-07-06T10:05:00.000Z");
    try {
      upsertSyncScope(
        syncScopeRegistryPath(home),
        { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" },
        now
      );
      persistMirrorSnapshot(cacheDir, createDemoDataset(), { workspaceId: "ws_demo", projectId: "proj_serai" });
      writeEmbeddingCache(cacheDir, {
        schemaVersion: EMBEDDING_CACHE_SCHEMA_VERSION,
        provider: "gemini",
        model: "gemini-test",
        dimensions: 2,
        inputVersion: "test",
        syncedAt: now.toISOString(),
        vectors: {}
      });
      const acked = {
        schemaVersion: 2,
        seq: 1,
        operationId: "op_acked_large",
        key: "op_acked_large",
        method: "appendReceipt",
        args: ["x".repeat(4 * 1024 * 1024 + 512)],
        createdAt: "2026-07-06T10:00:00.000Z"
      };
      const pending = {
        schemaVersion: 2,
        seq: 2,
        operationId: "op_pending_late",
        key: "op_pending_late",
        method: "appendReceipt",
        args: ["pending"],
        createdAt: "2026-07-06T10:00:01.000Z"
      };
      writeFileSync(join(cacheDir, "outbox.jsonl"), `${JSON.stringify(acked)}\n${JSON.stringify(pending)}\n`);
      writeFileSync(join(cacheDir, "outbox.seq.json"), JSON.stringify({ schemaVersion: 2, nextSeq: 3 }));
      writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 1, pushedKeys: [] });

      const result = handleSyncStatusCommand({ flags: { homeDir: home }, now, env }) as {
        scopes: Array<{
          outbox: {
            depth: number;
            firstPending?: unknown;
            firstPendingUnknown?: boolean;
            inspectionByteBudget?: number;
            inspectionBytesConsumed?: number;
          };
        }>;
      };

      expect(result.scopes[0]?.outbox).toMatchObject({
        depth: 1,
        firstPendingUnknown: true,
        inspectionByteBudget: budget,
        inspectionBytesConsumed: budget
      });
      expect(result.scopes[0]?.outbox.firstPending).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("marks fallback high-water unknown when the budget ends inside an active segment", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-status-budget-fallback-"));
    const cacheDir = join(home, "repo", ".serai", "cache");
    const now = new Date("2026-07-06T10:05:00.000Z");
    const budget = 256;
    try {
      upsertSyncScope(syncScopeRegistryPath(home), { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, now);
      persistMirrorSnapshot(cacheDir, createDemoDataset(), { workspaceId: "ws_demo", projectId: "proj_serai" });
      writeEmbeddingCache(cacheDir, {
        schemaVersion: EMBEDDING_CACHE_SCHEMA_VERSION,
        provider: "gemini",
        model: "gemini-test",
        dimensions: 2,
        inputVersion: "test",
        syncedAt: now.toISOString(),
        vectors: {}
      });
      const acknowledged = {
        schemaVersion: 2,
        seq: 1,
        operationId: "op_acked_oversized",
        key: "op_acked_oversized",
        method: "appendReceipt",
        args: ["x".repeat(4 * 1024)],
        createdAt: "2026-07-06T10:00:00.000Z"
      };
      const pending = {
        schemaVersion: 2,
        seq: 2,
        operationId: "op_pending_after_budget",
        key: "op_pending_after_budget",
        method: "appendReceipt",
        args: ["pending"],
        createdAt: "2026-07-06T10:00:01.000Z"
      };
      const segmentsDir = join(cacheDir, "outbox.segments");
      mkdirSync(segmentsDir, { recursive: true });
      writeFileSync(
        join(segmentsDir, "00000000000000000001.jsonl"),
        `${JSON.stringify(acknowledged)}\n${JSON.stringify(pending)}\n`
      );
      writeFileSync(join(cacheDir, "outbox.seq.json"), "{torn");
      writeSyncState(cacheDir, {
        schemaVersion: 1,
        lastPushedSeq: 1,
        pushedKeys: [],
        lastSuccessAt: now.toISOString()
      });

      const result = handleSyncStatusCommand({
        flags: { homeDir: home },
        now,
        env: { SERAI_SYNC_STATUS_BYTE_BUDGET: String(budget) }
      }) as {
        scopes: Array<{
          outboxDepth: number;
          outboxDepthExact: boolean;
          outbox: {
            firstPending?: unknown;
            firstPendingUnknown?: boolean;
            inspectionByteBudget?: number;
            inspectionBytesConsumed?: number;
          };
          health: { verdict: string; reasons: string[] };
        }>;
      };
      const scope = result.scopes[0]!;

      expect(scope).toMatchObject({
        outboxDepth: 0,
        outboxDepthExact: false,
        outbox: {
          firstPendingUnknown: true,
          inspectionByteBudget: budget,
          inspectionBytesConsumed: budget
        },
        health: {
          verdict: "warn",
          reasons: [expect.stringMatching(/outbox depth unknown.*bounded fallback scan.*256 bytes/i)]
        }
      });
      expect(scope.outbox.firstPending).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps within-budget first-pending fields unchanged and omits inexact markers", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-status-budget-exact-"));
    const cacheDir = join(home, "repo", ".serai", "cache");
    const now = new Date("2026-07-06T10:05:00.000Z");
    try {
      upsertSyncScope(syncScopeRegistryPath(home), { cacheDir, workspaceId: "ws_demo" }, now);
      persistMirrorSnapshot(cacheDir, createDemoDataset(), { workspaceId: "ws_demo" });
      writeEmbeddingCache(cacheDir, {
        schemaVersion: EMBEDDING_CACHE_SCHEMA_VERSION,
        provider: "gemini",
        model: "gemini-test",
        dimensions: 2,
        inputVersion: "test",
        syncedAt: now.toISOString(),
        vectors: {}
      });
      const acked = {
        schemaVersion: 2,
        seq: 1,
        operationId: "op_acked",
        key: "op_acked",
        method: "appendReceipt",
        args: ["acked"],
        createdAt: "2026-07-06T10:00:00.000Z"
      };
      const pending = {
        schemaVersion: 2,
        seq: 2,
        operationId: "op_pending",
        key: "op_pending",
        method: "appendReceipt",
        args: ["pending"],
        createdAt: "2026-07-06T10:00:01.000Z"
      };
      writeFileSync(join(cacheDir, "outbox.jsonl"), `${JSON.stringify(acked)}\n${JSON.stringify(pending)}\n`);
      writeFileSync(join(cacheDir, "outbox.seq.json"), JSON.stringify({ schemaVersion: 2, nextSeq: 3 }));
      writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 1, pushedKeys: [] });

      const result = handleSyncStatusCommand({
        flags: { homeDir: home },
        now,
        env: { SERAI_SYNC_STATUS_BYTE_BUDGET: "4096" }
      }) as { scopes: Array<{ outbox: Record<string, unknown> }> };

      expect(result.scopes[0]?.outbox.firstPending).toEqual({
        seq: pending.seq,
        method: "appendReceipt",
        createdAt: pending.createdAt
      });
      expect(result.scopes[0]?.outbox).not.toHaveProperty("firstPendingUnknown");
      expect(result.scopes[0]?.outbox).not.toHaveProperty("inspectionByteBudget");
      expect(result.scopes[0]?.outbox).not.toHaveProperty("inspectionBytesConsumed");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("persists each cycle verdict and emits crit transition signals without changing sync state", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-push-status-"));
    const cacheDir = join(home, "missing", ".serai", "cache");
    const store = new InMemoryHubStore(createDemoDataset());
    const desktop = vi.fn();
    try {
      upsertSyncScope(syncScopeRegistryPath(home), { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" });
      persistPushVisibleVerdict(home, store, desktop);

      expect(readSyncVerdictSnapshot(syncVerdictStatusPath(home))).toMatchObject({
        verdict: "crit",
        lastNotificationKind: "crit"
      });
      expect(store.snapshot().warRoomEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({
          projectId: "proj_serai",
          eventType: "workflow_state_changed",
          safePayload: expect.objectContaining({ kind: "sync-health-verdict", verdict: "crit" })
        })
      ]));
      expect(desktop).toHaveBeenCalledTimes(1);
      expect(readSyncState(cacheDir)).toMatchObject({ lastPushedSeq: 0 });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // jevfix2-0920 C: the war-room level table (classifyWarRoomExecutionLogLevel) never read
  // `verdict`, so a critical sync health verdict rendered at `info` — the same level as routine
  // chatter — while the desktop was being shouted at. A verdict is a severity, not a workflow
  // status, so the emitter states its level through the table's explicit-`logLevel` rule.
  describe("sync-health war-room verdict level", () => {
    it("emits a critical verdict at error, carrying the verdict and no fabricated status", () => {
      const home = mkdtempSync(join(tmpdir(), "serai-sync-warroom-crit-"));
      const cacheDir = join(home, "missing", ".serai", "cache");
      const store = new InMemoryHubStore(createDemoDataset());
      try {
        upsertSyncScope(syncScopeRegistryPath(home), { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" });
        // Real path: a missing cache dir is a crit verdict, which fires the crit transition.
        persistPushVisibleVerdict(home, store, vi.fn());

        const emitted = store
          .snapshot()
          .warRoomEvents.filter((event) => event.safePayload.kind === "sync-health-verdict");
        expect(emitted).toHaveLength(1);
        const event = emitted[0]!;
        expect(event.eventType).toBe("workflow_state_changed");
        expect(event.safeTitle).toBe("Sync health critical");
        // Pre-fix this read "info": nothing in the payload was vocabulary the table classifies on.
        expect(classifyWarRoomExecutionLogLevel(event)).toBe("error");
        expect(event.safePayload.logLevel).toBe("error");
        // Nothing is blocked or failed when a drain is behind, so no workflow status is invented.
        expect(event.safePayload.status).toBeUndefined();
        // Added, not renamed — `verdict` and every other evidence key survive untouched.
        expect(event.safePayload).toMatchObject({
          kind: "sync-health-verdict",
          notification: "crit",
          verdict: "crit",
          outboxDepth: 0,
          dlqCount: 0
        });
        expect(Array.isArray(event.safePayload.reasons)).toBe(true);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("separates crit from warn and keeps a recovered verdict at info", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-07-16T11:00:00.000Z"));
      const home = mkdtempSync(join(tmpdir(), "serai-sync-warroom-transitions-"));
      const cacheDir = join(home, "missing", ".serai", "cache");
      const store = new InMemoryHubStore(createDemoDataset());
      try {
        upsertSyncScope(syncScopeRegistryPath(home), { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" });
        // The status payload production builds, with one project-scoped sync scope on it.
        const status = persistPushVisibleVerdict(home, store, vi.fn());
        expect(status.scopes.some((scope) => scope.projectId === "proj_serai")).toBe(true);

        const signal = (verdict: "ok" | "warn" | "crit") => ({
          verdict,
          topReasons: verdict === "ok" ? [] : ["outbox drain stalled"],
          outboxDepth: verdict === "ok" ? 0 : 12,
          dlqDepth: 0,
          lastDrainProgressAt: null,
          computedAt: new Date().toISOString()
        });
        // Exactly how persistPushVisibleVerdict wires the emitter into the verdict machinery.
        const record = (verdict: "ok" | "warn" | "crit") =>
          recordSyncStatusSignal({
            home,
            signal: signal(verdict),
            emitWarRoomEvent: (kind, snapshot) => emitSyncHealthWarRoomEvents(store, status, kind, snapshot)
          });
        const latest = () => {
          const events = store
            .snapshot()
            .warRoomEvents.filter((event) => event.safePayload.kind === "sync-health-verdict");
          return events[events.length - 1]!;
        };

        // crit → warn: a recovery that is still degraded must not drop to info, and must stay
        // distinguishable from the critical row above it.
        vi.setSystemTime(new Date("2026-07-16T11:05:00.000Z"));
        expect(record("warn").notification).toBe("recovery");
        expect(latest().safePayload).toMatchObject({ verdict: "warn", logLevel: "warn", notification: "recovery" });
        expect(latest().safePayload.status).toBeUndefined();
        expect(classifyWarRoomExecutionLogLevel(latest())).toBe("warn");

        // warn → crit fires the crit transition again, one level louder than the degraded row.
        vi.setSystemTime(new Date("2026-07-16T11:10:00.000Z"));
        expect(record("crit").notification).toBe("crit");
        expect(latest().safePayload).toMatchObject({ verdict: "crit", logLevel: "error" });
        expect(classifyWarRoomExecutionLogLevel(latest())).toBe("error");

        // …and crit → ok is the healthy twin, which carries no level key and stays info.
        vi.setSystemTime(new Date("2026-07-16T11:15:00.000Z"));
        expect(record("ok").notification).toBe("recovery");
        expect(latest().safeTitle).toBe("Sync health recovered");
        expect(latest().safePayload).toMatchObject({ verdict: "ok" });
        expect(latest().safePayload.logLevel).toBeUndefined();
        expect(latest().safePayload.status).toBeUndefined();
        expect(classifyWarRoomExecutionLogLevel(latest())).toBe("info");
      } finally {
        vi.useRealTimers();
        rmSync(home, { recursive: true, force: true });
      }
    });

    it.each([
      ["crit", "error", "error"],
      ["warn", "warn", "warn"],
      ["ok", undefined, "info"]
    ] as Array<["ok" | "warn" | "crit", string | undefined, string]>)(
      "maps the %s verdict to logLevel %s, which the table renders as %s",
      (verdict, logLevel, level) => {
        expect(syncHealthWarRoomLogLevel(verdict)).toBe(logLevel);
        // The mapping is only worth anything if the real table agrees with it. Three verdicts,
        // three distinct levels — a fabricated status could only ever produce two.
        expect(
          classifyWarRoomExecutionLogLevel({
            eventType: "workflow_state_changed",
            safePayload: {
              kind: "sync-health-verdict",
              verdict,
              ...(logLevel ? { logLevel } : {})
            }
          })
        ).toBe(level);
      }
    );

    it("emits one event per distinct project scope, not per registered scope", () => {
      const home = mkdtempSync(join(tmpdir(), "serai-sync-warroom-scopes-"));
      const store = new InMemoryHubStore(createDemoDataset());
      try {
        // Two cache dirs under the same (workspace, project), plus one scope with no project.
        upsertSyncScope(syncScopeRegistryPath(home), {
          cacheDir: join(home, "one", ".serai", "cache"),
          workspaceId: "ws_demo",
          projectId: "proj_serai"
        });
        upsertSyncScope(syncScopeRegistryPath(home), {
          cacheDir: join(home, "two", ".serai", "cache"),
          workspaceId: "ws_demo",
          projectId: "proj_serai"
        });
        upsertSyncScope(syncScopeRegistryPath(home), {
          cacheDir: join(home, "three", ".serai", "cache"),
          workspaceId: "ws_demo"
        });
        persistPushVisibleVerdict(home, store, vi.fn());

        const emitted = store
          .snapshot()
          .warRoomEvents.filter((event) => event.safePayload.kind === "sync-health-verdict");
        expect(emitted).toHaveLength(1);
        expect(emitted[0]!.projectId).toBe("proj_serai");
        expect(emitted[0]!.safePayload.logLevel).toBe("error");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  });

  it("persists every pull computation as a compact signal record", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-16T10:00:00.000Z"));
    const home = mkdtempSync(join(tmpdir(), "serai-sync-pull-status-"));
    try {
      const result = handleSyncStatusCommand({ flags: { homeDir: home } }) as {
        health: { verdict: string };
        pushState: {
          agreesWithPull: boolean;
          record: {
            verdict: string;
            topReasons: string[];
            outboxDepth: number;
            dlqDepth: number;
            lastDrainProgressAt: string | null;
            computedAt: string;
          };
        };
      };

      expect(result.pushState).toMatchObject({
        agreesWithPull: true,
        record: {
          verdict: result.health.verdict,
          topReasons: ["sync daemon pidfile absent", "sync scope registry is empty"],
          outboxDepth: 0,
          dlqDepth: 0,
          lastDrainProgressAt: null,
          computedAt: "2026-07-16T10:00:00.000Z"
        }
      });
      expect(readSyncVerdictSnapshot(syncVerdictStatusPath(home))).toMatchObject({
        verdict: result.health.verdict,
        evaluatedAt: "2026-07-16T10:00:00.000Z"
      });
    } finally {
      vi.useRealTimers();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("fires once on ok-to-crit, stays silent on crit-to-crit, and fires recovery on crit-to-ok", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-16T11:00:00.000Z"));
    const home = mkdtempSync(join(tmpdir(), "serai-sync-transition-status-"));
    const notify = vi.fn();
    const signal = (verdict: "ok" | "crit") => ({
      verdict,
      topReasons: verdict === "crit" ? ["outbox stalled", "DLQ growing", "retry pending", "omitted"] : [],
      outboxDepth: verdict === "crit" ? 1_035 : 0,
      dlqDepth: verdict === "crit" ? 6_646 : 0,
      lastDrainProgressAt: verdict === "crit" ? "2026-07-16T09:19:00.000Z" : null,
      computedAt: new Date().toISOString()
    });
    try {
      expect(recordSyncStatusSignal({ home, signal: signal("ok"), notifyDesktop: notify }).notification).toBeUndefined();
      expect(recordSyncStatusSignal({ home, signal: signal("crit"), notifyDesktop: notify }).notification).toBe("crit");
      expect(recordSyncStatusSignal({ home, signal: signal("crit"), notifyDesktop: notify }).notification).toBeUndefined();
      expect(recordSyncStatusSignal({ home, signal: signal("ok"), notifyDesktop: notify }).notification).toBe("recovery");

      expect(notify.mock.calls.map(([kind]) => kind)).toEqual(["crit", "recovery"]);
      expect(readSyncVerdictSnapshot(syncVerdictStatusPath(home))).toMatchObject({
        verdict: "ok",
        reasons: [],
        outboxDepth: 0,
        dlqCount: 0,
        lastNotificationKind: "recovery"
      });
    } finally {
      vi.useRealTimers();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reports cache-doctor dry-run fixes without pruning registry entries or compacting outbox rows", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-cache-doctor-"));
    const now = new Date("2026-07-06T12:00:00.000Z");
    const activeCacheDir = join(home, "active", ".serai", "cache");
    const missingCacheDir = join(home, "missing", ".serai", "cache");
    const staleCacheDir = join(home, "stale", ".serai", "cache");
    try {
      mkdirSync(staleCacheDir, { recursive: true });
      upsertSyncScope(syncScopeRegistryPath(home), { cacheDir: activeCacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, new Date("2026-07-06T11:55:00.000Z"));
      upsertSyncScope(syncScopeRegistryPath(home), { cacheDir: missingCacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, new Date("2026-07-06T11:55:00.000Z"));
      upsertSyncScope(syncScopeRegistryPath(home), { cacheDir: staleCacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, new Date("2026-07-06T09:00:00.000Z"));
      appendOutboxRecord(activeCacheDir, "appendReceipt", [
        createReceipt({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", sessionId: "sess_cache_doctor_1", toolName: "hub.cache.doctor.acked", riskLevel: "write", status: "planned", input: {} })
      ]);
      appendOutboxRecord(activeCacheDir, "appendReceipt", [
        createReceipt({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", sessionId: "sess_cache_doctor_2", toolName: "hub.cache.doctor.pending", riskLevel: "write", status: "planned", input: {} })
      ]);
      writeSyncState(activeCacheDir, { schemaVersion: 1, lastPushedSeq: 1, pushedKeys: [] });

      const result = handleCacheDoctorCommand({ flags: { homeDir: home }, now, cwd: home }) as {
        mode: string;
        registry: { beforeScopeCount: number; afterScopeCount: number; staleScopeCount: number; missingCacheDirScopeCount: number };
        fixes: Array<{ action: string; applied: boolean; target: string }>;
      };

      expect(result.mode).toBe("dry-run");
      expect(result.registry).toMatchObject({ beforeScopeCount: 3, afterScopeCount: 3, staleScopeCount: 1, missingCacheDirScopeCount: 1 });
      expect(result.fixes).toEqual(expect.arrayContaining([
        expect.objectContaining({ action: "prune-missing-cachedir-scope", applied: false, target: missingCacheDir }),
        expect.objectContaining({ action: "prune-stale-registry-scope", applied: false, target: staleCacheDir }),
        expect.objectContaining({ action: "compact-outbox-through-high-water", applied: false, target: activeCacheDir })
      ]));
      expect(readSyncScopeRegistry(syncScopeRegistryPath(home)).scopes).toHaveLength(3);
      expect(readOutboxRecords(activeCacheDir, 0).map((record) => record.seq)).toEqual([1, 2]);
      expect(readSyncState(activeCacheDir).lastPushedSeq).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("applies only conservative cache-doctor fixes in --fix mode", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-cache-doctor-"));
    const now = new Date("2026-07-06T12:00:00.000Z");
    const activeCacheDir = join(home, "active", ".serai", "cache");
    const missingCacheDir = join(home, "missing", ".serai", "cache");
    const staleCacheDir = join(home, "stale", ".serai", "cache");
    try {
      mkdirSync(staleCacheDir, { recursive: true });
      upsertSyncScope(syncScopeRegistryPath(home), { cacheDir: activeCacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, new Date("2026-07-06T11:55:00.000Z"));
      upsertSyncScope(syncScopeRegistryPath(home), { cacheDir: missingCacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, new Date("2026-07-06T11:55:00.000Z"));
      upsertSyncScope(syncScopeRegistryPath(home), { cacheDir: staleCacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, new Date("2026-07-06T09:00:00.000Z"));
      appendOutboxRecord(activeCacheDir, "appendReceipt", [
        createReceipt({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", sessionId: "sess_cache_fix_1", toolName: "hub.cache.fix.acked", riskLevel: "write", status: "planned", input: {} })
      ]);
      appendOutboxRecord(activeCacheDir, "appendReceipt", [
        createReceipt({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", sessionId: "sess_cache_fix_2", toolName: "hub.cache.fix.pending", riskLevel: "write", status: "planned", input: {} })
      ]);
      writeSyncState(activeCacheDir, { schemaVersion: 1, lastPushedSeq: 1, pushedKeys: [] });

      const result = handleCacheDoctorCommand({ flags: { homeDir: home, fix: true }, now, cwd: home }) as {
        mode: string;
        registry: { beforeScopeCount: number; afterScopeCount: number; staleScopeCount: number; missingCacheDirScopeCount: number };
        fixes: Array<{ action: string; applied: boolean; target: string }>;
        status: { registry: { scopeCount: number } };
      };

      expect(result.mode).toBe("fix");
      expect(result.registry).toMatchObject({ beforeScopeCount: 3, afterScopeCount: 1, staleScopeCount: 1, missingCacheDirScopeCount: 1 });
      expect(result.status.registry.scopeCount).toBe(1);
      expect(result.fixes).toEqual(expect.arrayContaining([
        expect.objectContaining({ action: "prune-missing-cachedir-scope", applied: true, target: missingCacheDir }),
        expect.objectContaining({ action: "prune-stale-registry-scope", applied: true, target: staleCacheDir }),
        expect.objectContaining({ action: "compact-outbox-through-high-water", applied: true, target: activeCacheDir })
      ]));
      expect(readSyncScopeRegistry(syncScopeRegistryPath(home)).scopes.map((scope) => scope.cacheDir)).toEqual([activeCacheDir]);
      expect(readOutboxRecords(activeCacheDir, 0).map((record) => record.seq)).toEqual([2]);
      expect(readSyncState(activeCacheDir).lastPushedSeq).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("compacts acknowledged legacy rows when a newer segmented outbox also exists", () => {
    const home = mkdtempSync(join(tmpdir(), "serai-cache-doctor-mixed-outbox-"));
    const now = new Date("2026-07-06T12:00:00.000Z");
    const cacheDir = join(home, "active", ".serai", "cache");
    try {
      mkdirSync(cacheDir, { recursive: true });
      upsertSyncScope(
        syncScopeRegistryPath(home),
        { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" },
        new Date("2026-07-06T11:55:00.000Z")
      );
      const legacy = {
        schemaVersion: 2,
        seq: 1,
        operationId: "op_legacy_acked",
        key: "op_legacy_acked",
        method: "appendReceipt",
        args: [],
        createdAt: "2026-07-06T10:00:01.000Z"
      };
      writeFileSync(join(cacheDir, "outbox.jsonl"), `${JSON.stringify(legacy)}\n`);
      const pending = appendOutboxRecord(cacheDir, "appendReceipt", []);
      expect(pending.seq).toBe(2);
      writeSyncState(cacheDir, { schemaVersion: 1, lastPushedSeq: 1, pushedKeys: [] });

      const result = handleCacheDoctorCommand({ flags: { homeDir: home, fix: true }, now, cwd: home }) as {
        fixes: Array<{ action: string; applied: boolean; target: string; details?: { compactableRecords?: number } }>;
      };

      expect(result.fixes).toContainEqual(expect.objectContaining({
        action: "compact-outbox-through-high-water",
        applied: true,
        target: cacheDir,
        details: expect.objectContaining({ compactableRecords: 1 })
      }));
      expect(readOutboxRecords(cacheDir, 0).map((record) => record.seq)).toEqual([2]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // --- Jul 14 outage visibility (the outage sat invisible for 4 days) ---------
  describe("outage visibility", () => {
    function registerScope(home: string, cacheDir: string, now: Date): void {
      mkdirSync(cacheDir, { recursive: true });
      upsertSyncScope(syncScopeRegistryPath(home), { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, now);
    }

    it("surfaces DLQ depth by errorKind and raises a crit when records spilled at the cap", () => {
      const home = mkdtempSync(join(tmpdir(), "serai-sync-cap-"));
      const cacheDir = join(home, "repo", ".serai", "cache");
      const now = new Date("2026-07-18T10:00:00.000Z");
      try {
        registerScope(home, cacheDir, now);
        writeFileSync(join(cacheDir, "outbox.dlq.jsonl"), `${JSON.stringify({
          schemaVersion: 2, failedAt: now.toISOString(), seq: 1, key: "k1", method: "appendHookEvent",
          errorKind: "capacity", error: "Outbox total cap exceeded", spilled: "outbox-cap",
          record: { schemaVersion: 2, seq: 1, operationId: "op1", key: "k1", method: "appendHookEvent", args: [{}], createdAt: now.toISOString() }
        })}\n`);

        const scope = assessSyncHealth({ flags: { homeDir: home }, now }).scopes[0]!;
        expect(scope.outbox.dlqByErrorKind).toEqual({ capacity: 1 });
        expect(scope.outbox.dlqByErrorKind.permanent ?? 0).toBe(0); // cap spills are NOT permanent
        expect(scope.health.verdict).toBe("crit");
        expect(scope.health.reasons.some((reason) => reason.includes("spilled to the DLQ at the outbox cap"))).toBe(true);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("raises a crit when the daemon heartbeat is fresh but push progress is stale with a backlog", () => {
      const home = mkdtempSync(join(tmpdir(), "serai-sync-wedge-"));
      const cacheDir = join(home, "repo", ".serai", "cache");
      const now = new Date("2026-07-18T10:00:00.000Z");
      try {
        registerScope(home, cacheDir, now);
        appendOutboxRecord(cacheDir, "appendHookEvent", [{ id: "pending-1" }]); // aggregate outbox depth > 0
        writeFileSync(daemonPidfilePath(home), JSON.stringify({
          pid: process.pid,                                       // alive
          startedAt: "2026-07-18T05:00:00.000Z",
          heartbeatAt: now.toISOString(),                         // FRESH heartbeat
          lastSuccessfulPushAt: "2026-07-18T09:20:00.000Z"        // 40 min stale push
        }));

        const assessment = assessSyncHealth({ flags: { homeDir: home }, now });
        expect(assessment.daemon.pushWedged).toBe(true);
        expect(assessment.daemon.lastSuccessfulPushAt).toBe("2026-07-18T09:20:00.000Z");
        expect(assessment.daemon.lastSuccessfulPushAgeMs).toBe(40 * 60_000);
        expect(assessment.health.verdict).toBe("crit");
        expect(assessment.health.reasons.some((reason) => reason.includes("no push progress") && reason.includes("wedged"))).toBe(true);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it("raises a crit as the outbox nears its byte cap", () => {
      const home = mkdtempSync(join(tmpdir(), "serai-sync-nearcap-"));
      const cacheDir = join(home, "repo", ".serai", "cache");
      const now = new Date("2026-07-18T10:00:00.000Z");
      try {
        registerScope(home, cacheDir, now);
        appendOutboxRecord(cacheDir, "appendReceipt", [{ id: "r", payload: "x".repeat(400) }]);
        // Probe the real byte total under the default (huge) cap, then pin the cap so the
        // queue reads at ~95% — deterministic regardless of exact record serialization.
        const totalBytes = assessSyncHealth({ flags: { homeDir: home }, now }).scopes[0]!.outbox.totalBytes;
        vi.stubEnv("SERAI_OUTBOX_MAX_BYTES", String(Math.ceil(totalBytes / 0.95)));
        try {
          const scope = assessSyncHealth({ flags: { homeDir: home }, now }).scopes[0]!;
          expect(scope.outbox.capFraction).toBeGreaterThanOrEqual(0.9);
          expect(scope.health.verdict).toBe("crit");
          expect(scope.health.reasons.some((reason) => reason.includes("byte cap"))).toBe(true);
        } finally {
          vi.unstubAllEnvs();
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  });

  // --- Who the desktop channel is allowed to interrupt ------------------------
  describe("desktop notification gating", () => {
    const REAL_HOME = homedir();

    it.each([
      { label: "a throwaway home on darwin", home: join(tmpdir(), "serai-fixture-home"), env: {}, platform: "darwin", expected: false },
      { label: "this machine's own home", home: REAL_HOME, env: {}, platform: "darwin", expected: true },
      { label: "an explicit opt-out", home: REAL_HOME, env: { SERAI_DESKTOP_NOTIFY: "0" }, platform: "darwin", expected: false },
      { label: "an explicit opt-out spelled off", home: REAL_HOME, env: { SERAI_DESKTOP_NOTIFY: "off" }, platform: "darwin", expected: false },
      { label: "a forced opt-in from a supervised home", home: join(tmpdir(), "serai-launchd-home"), env: { SERAI_DESKTOP_NOTIFY: "1" }, platform: "darwin", expected: true },
      { label: "a non-darwin box", home: REAL_HOME, env: {}, platform: "linux", expected: false }
    ])("returns $expected for $label", ({ home, env, platform, expected }) => {
      expect(shouldNotifyDesktop({ home, env, platform: platform as NodeJS.Platform })).toBe(expected);
    });

    it("never raises a desktop notification for a crit computed against a throwaway home", () => {
      // Regression: the suite itself used to fire real "Serai sync critical" popups. Every
      // fixture home produces a crit (no pidfile, no snapshot), so `pnpm test` on macOS put
      // incident-shaped alerts — "outbox 3, DLQ 0" — into the operator's Notification Center.
      const home = mkdtempSync(join(tmpdir(), "serai-sync-notify-"));
      const cacheDir = join(home, "repo", ".serai", "cache");
      const now = new Date("2026-07-25T10:00:00.000Z");
      const notifyDesktop = vi.fn();
      try {
        mkdirSync(cacheDir, { recursive: true });
        upsertSyncScope(syncScopeRegistryPath(home), { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, now);
        appendOutboxRecord(cacheDir, "appendHookEvent", [{ id: "pending-1" }]);

        const result = handleSyncStatusCommand({ flags: { homeDir: home }, now, notifyDesktop }) as {
          health: { verdict: string };
          pushState: { notification?: string };
        };

        expect(result.health.verdict).toBe("crit");        // the verdict itself is unchanged
        expect(result.pushState.notification).toBe("crit"); // durable signal still recorded
        expect(notifyDesktop).not.toHaveBeenCalled();       // ...but nobody's desktop is touched
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });

    it.each([
      {
        kind: "crit" as const,
        expected: { title: "Serai sync critical", message: "10265 record(s) spilled at the cap (outbox 142, DLQ 10290)" }
      },
      {
        kind: "crit-reminder" as const,
        expected: { title: "Serai sync critical", message: "10265 record(s) spilled at the cap (outbox 142, DLQ 10290)" }
      },
      {
        // Echoing a surviving warn under a "recovered" title reads as a fresh problem.
        kind: "recovery" as const,
        expected: { title: "Serai sync recovered", message: "sync health returned to normal (outbox 142, DLQ 10290)" }
      }
    ])("titles and phrases a $kind notification from the leading reason", ({ kind, expected }) => {
      expect(syncVerdictNotificationText(kind, {
        outboxDepth: 142,
        dlqCount: 10290,
        reasons: ["10265 record(s) spilled at the cap", "sync daemon pidfile absent"]
      })).toEqual(expected);
    });

    it("falls back to a generic crit headline when no reason was captured", () => {
      expect(syncVerdictNotificationText("crit", { outboxDepth: 0, dlqCount: 0, reasons: [] })).toEqual({
        title: "Serai sync critical",
        message: "sync health is critical (outbox 0, DLQ 0)"
      });
    });

    it("headlines the reason the verdict is critical, not the first finding collected", () => {
      // Daemon-level findings are collected first, so a cosmetic "pidfile absent" warn used to
      // become the entire body of a crit alert whose real cause was a scope-level cap spill.
      const home = mkdtempSync(join(tmpdir(), "serai-sync-order-"));
      const cacheDir = join(home, "repo", ".serai", "cache");
      const now = new Date("2026-07-25T10:00:00.000Z");
      try {
        mkdirSync(cacheDir, { recursive: true });
        upsertSyncScope(syncScopeRegistryPath(home), { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, now);
        writeFileSync(join(cacheDir, "outbox.dlq.jsonl"), `${JSON.stringify({
          schemaVersion: 2, failedAt: now.toISOString(), seq: 1, key: "k1", method: "appendHookEvent",
          errorKind: "capacity", error: "Outbox total cap exceeded", spilled: "outbox-cap",
          record: { schemaVersion: 2, seq: 1, operationId: "op1", key: "k1", method: "appendHookEvent", args: [{}], createdAt: now.toISOString() }
        })}\n`);

        const health = assessSyncHealth({ flags: { homeDir: home }, now }).health;

        expect(health.verdict).toBe("crit");
        expect(health.reasons[0]).toContain("spilled to the DLQ at the outbox cap");
        expect(health.reasons).toContain("sync daemon pidfile absent"); // still reported, just not first
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  });

  // --- Unattended recovery of recoverable cap-spills ---------------------------
  // SYNCDAEMON-0924-SEEN: `lastSeenAt` records session presence, so a scope the daemon keeps only
  // for its outbox work ages past the stale and dead thresholds while it is still being served.
  describe("registry status of a scope kept alive by outbox work", () => {
    const NOW = new Date("2026-07-06T12:00:00.000Z");
    const MINUTE = 60_000;
    const HOUR = 60 * MINUTE;
    const DAY = 24 * HOUR;
    const ago = (ms: number) => new Date(NOW.getTime() - ms);

    type Scope = {
      cacheDir: string;
      registryStatus: string;
      lastSeenAt: string;
      lastSeenAgeMs?: number;
      outboxDepth: number;
      health: { verdict: string; reasons: string[] };
    };

    function withScope<T>(
      setup: { lastSeenAgoMs: number; queued?: number; drainProgressAgoMs?: number; lastWriteAgoMs?: number; createCacheDir?: boolean },
      run: (ctx: { home: string; cacheDir: string; status: () => { scopes: Scope[]; health: { reasons: string[] } } }) => T
    ): T {
      const home = mkdtempSync(join(tmpdir(), "serai-sync-draining-"));
      const cacheDir = join(home, "repo", ".serai", "cache");
      try {
        upsertSyncScope(syncScopeRegistryPath(home), { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" }, ago(setup.lastSeenAgoMs));
        if (setup.createCacheDir !== false) {
          mkdirSync(cacheDir, { recursive: true });
          for (let index = 0; index < (setup.queued ?? 0); index += 1) {
            appendOutboxRecord(cacheDir, "appendReceipt", [
              createReceipt({ workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", sessionId: `sess_draining_${index}`, toolName: "hub.sync.draining.probe", riskLevel: "write", status: "planned", input: { index } })
            ]);
          }
          writeSyncState(cacheDir, {
            schemaVersion: 1,
            lastPushedSeq: 0,
            pushedKeys: [],
            ...(setup.drainProgressAgoMs === undefined ? {} : {
              lastDrainAttemptAt: ago(setup.drainProgressAgoMs).toISOString(),
              lastDrainProgressAt: ago(setup.drainProgressAgoMs).toISOString()
            })
          });
          // The append stamps the sequence sidecar with the real clock; pin it to the fixture's.
          const sidecar = join(cacheDir, "outbox.seq.json");
          if (existsSync(sidecar)) {
            const writtenAt = ago(setup.lastWriteAgoMs ?? 0);
            utimesSync(sidecar, writtenAt, writtenAt);
          }
        }
        return run({
          home,
          cacheDir,
          status: () => handleSyncStatusCommand({
            flags: { homeDir: home },
            now: NOW,
            env: { SERAI_DESKTOP_NOTIFY: "0" },
            notifyDesktop: () => undefined
          }) as { scopes: Scope[]; health: { reasons: string[] } }
        });
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }

    const registryReasons = (scope: Scope) => scope.health.reasons.filter((reason) => /registry scope|cache dir is missing/.test(reason));

    it.each([
      { label: "stale by age with records queued and written a minute ago", lastSeenAgoMs: 2 * HOUR, queued: 2, lastWriteAgoMs: MINUTE },
      { label: "dead by age with records queued and a drain two hours ago", lastSeenAgoMs: 8 * DAY, queued: 1, drainProgressAgoMs: 2 * HOUR, lastWriteAgoMs: 3 * DAY },
      { label: "dead by age with records queued and a write just inside the retention window", lastSeenAgoMs: 8 * DAY, queued: 1, lastWriteAgoMs: DAY - MINUTE },
      { label: "stale by age, empty outbox, drained half an hour ago", lastSeenAgoMs: 2 * HOUR, drainProgressAgoMs: 30 * MINUTE },
      { label: "dead by age, empty outbox, drained exactly at the stale window edge", lastSeenAgoMs: 8 * DAY, drainProgressAgoMs: HOUR }
    ])("reports draining when the registration is $label", (setup) => {
      withScope(setup, ({ cacheDir, status }) => {
        const scope = status().scopes[0]!;

        expect(scope.cacheDir).toBe(cacheDir);
        expect(scope.registryStatus).toBe("draining");
        expect(scope.outboxDepth).toBe(setup.queued ?? 0);
        // The verdict replaces the registration finding; it does not hide what the drain is doing.
        expect(registryReasons(scope)).toEqual([]);
      });
    });

    it.each([
      { label: "nothing queued and no drain on record", lastSeenAgoMs: 2 * HOUR, expected: "stale", reason: /^registry scope stale for 7200000ms$/ },
      { label: "nothing queued and a drain just past the stale window", lastSeenAgoMs: 2 * HOUR, drainProgressAgoMs: HOUR + 1, expected: "stale", reason: /^registry scope stale for 7200000ms$/ },
      { label: "nothing queued and long past the dead threshold", lastSeenAgoMs: 8 * DAY, expected: "dead", reason: /^registry scope is dead$/ },
      // Queued records that neither drained nor grew for a day are stuck, not draining.
      { label: "stalled records on a stale registration", lastSeenAgoMs: 2 * HOUR, queued: 1, drainProgressAgoMs: 2 * DAY, lastWriteAgoMs: 2 * DAY, expected: "stale", reason: /^registry scope stale for 7200000ms$/ },
      { label: "stalled records on a dead registration", lastSeenAgoMs: 8 * DAY, queued: 1, lastWriteAgoMs: DAY + MINUTE, expected: "dead", reason: /^registry scope is dead$/ }
    ])("keeps $expected for $label", ({ expected, reason, label: _label, ...setup }) => {
      withScope(setup, ({ status }) => {
        const scope = status().scopes[0]!;

        expect(scope.registryStatus).toBe(expected);
        expect(registryReasons(scope)).toHaveLength(1);
        expect(registryReasons(scope)[0]).toMatch(reason);
      });
    });

    it("keeps a recently seen scope active whatever its outbox holds", () => {
      withScope({ lastSeenAgoMs: 5 * MINUTE, queued: 2, lastWriteAgoMs: MINUTE }, ({ status }) => {
        expect(status().scopes[0]!.registryStatus).toBe("active");
      });
      withScope({ lastSeenAgoMs: HOUR }, ({ status }) => {
        expect(status().scopes[0]!.registryStatus).toBe("active");
      });
    });

    it("keeps a scope whose cache directory is gone dead", () => {
      withScope({ lastSeenAgoMs: 2 * HOUR, createCacheDir: false }, ({ status }) => {
        const scope = status().scopes[0]!;
        expect(scope.registryStatus).toBe("dead");
        expect(registryReasons(scope)).toEqual(["cache dir is missing"]);
      });
    });

    it("leaves lastSeenAt as registered, in the payload and on disk", () => {
      withScope({ lastSeenAgoMs: 8 * DAY, queued: 1, lastWriteAgoMs: MINUTE }, ({ home, status }) => {
        const registeredAt = ago(8 * DAY).toISOString();

        const scope = status().scopes[0]!;

        expect(scope.registryStatus).toBe("draining");
        expect(scope.lastSeenAt).toBe(registeredAt);
        expect(scope.lastSeenAgeMs).toBe(8 * DAY);
        expect(readSyncScopeRegistry(syncScopeRegistryPath(home)).scopes.map((entry) => entry.lastSeenAt)).toEqual([registeredAt]);
      });
    });

    it("names the state in the human scope row and in the aggregate reason prefix", () => {
      // An absent snapshot is a finding of its own, so the draining scope still reaches the summary.
      withScope({ lastSeenAgoMs: 2 * HOUR, queued: 1, lastWriteAgoMs: MINUTE }, ({ cacheDir, status }) => {
        const payload = status();
        const lines: string[] = [];
        printHuman("sync-status", payload, (line) => lines.push(line));

        const row = lines.find((line) => line.endsWith(` ${cacheDir}`));
        expect(row?.split(" ").slice(0, 2)).toEqual([payload.scopes[0]!.health.verdict, "draining"]);
        expect(payload.health.reasons.some((reason) => reason.startsWith(`draining scope ${cacheDir}: `))).toBe(true);
        expect(payload.health.reasons.some((reason) => /(stale|dead) scope /.test(reason))).toBe(false);
      });
    });
  });

  describe("auto-redrive of capacity spills", () => {
    const NOW = new Date("2026-07-25T10:00:00.000Z");

    function scopeWith(overrides: {
      cacheDir: string;
      registryStatus?: "active" | "draining" | "stale" | "dead";
      capacity?: number;
      capFraction?: number;
    }): SyncHealthAssessment["scopes"][number] {
      return {
        cacheDir: overrides.cacheDir,
        registryStatus: overrides.registryStatus ?? "active",
        outbox: {
          dlqByErrorKind: overrides.capacity === undefined ? {} : { capacity: overrides.capacity },
          capFraction: overrides.capFraction ?? 0
        }
      } as unknown as SyncHealthAssessment["scopes"][number];
    }

    it("re-drives only capacity spills, forcing past the live-daemon guard it is itself running under", async () => {
      const redrive = vi.fn().mockResolvedValue({ requeued: 7, skipped: 0, archived: 7 });

      const drained = await autoRedriveCapacitySpills({
        home: "/home/operator",
        scopes: [scopeWith({ cacheDir: "/repo/a/.serai/cache", capacity: 7 })],
        now: NOW,
        redrive
      });

      expect(drained).toEqual([{ cacheDir: "/repo/a/.serai/cache", requeued: 7 }]);
      expect(redrive).toHaveBeenCalledTimes(1);
      expect(redrive.mock.calls[0]![0]).toMatchObject({
        flags: {
          apply: true,
          force: true,
          cacheDir: "/repo/a/.serai/cache",
          homeDir: "/home/operator",
          errorKind: "capacity"
        }
      });
    });

    it.each([
      { label: "no capacity spills are parked", scope: { capacity: undefined } },
      { label: "the scope is not active", scope: { capacity: 7, registryStatus: "stale" as const } },
      // `draining` is a status-read verdict only: it does not widen what the daemon redrives.
      { label: "the scope is draining", scope: { capacity: 7, registryStatus: "draining" as const } },
      { label: "the outbox lacks headroom to requeue into", scope: { capacity: 7, capFraction: 0.6 } }
    ])("does nothing when $label", async ({ scope }) => {
      const redrive = vi.fn();

      const drained = await autoRedriveCapacitySpills({
        home: "/home/operator",
        scopes: [scopeWith({ cacheDir: `/repo/${Math.random()}/.serai/cache`, ...scope })],
        now: NOW,
        redrive
      });

      expect(drained).toEqual([]);
      expect(redrive).not.toHaveBeenCalled();
    });

    it("holds a per-scope cooldown so a full DLQ scan cannot run every cycle", async () => {
      const cacheDir = "/repo/cooldown/.serai/cache";
      const redrive = vi.fn().mockResolvedValue({ requeued: 1, skipped: 0, archived: 1 });
      const scopes = [scopeWith({ cacheDir, capacity: 3 })];

      await autoRedriveCapacitySpills({ home: "/home/operator", scopes, now: NOW, redrive });
      await autoRedriveCapacitySpills({
        home: "/home/operator",
        scopes,
        now: new Date(NOW.getTime() + 14 * 60_000), // inside the 15m window
        redrive
      });
      expect(redrive).toHaveBeenCalledTimes(1);

      await autoRedriveCapacitySpills({
        home: "/home/operator",
        scopes,
        now: new Date(NOW.getTime() + 16 * 60_000), // past it
        redrive
      });
      expect(redrive).toHaveBeenCalledTimes(2);
    });

    it("keeps the sync cycle alive when a re-drive throws", async () => {
      const redrive = vi.fn().mockRejectedValue(new Error("sync lock held"));
      const logged: string[] = [];

      const drained = await autoRedriveCapacitySpills({
        home: "/home/operator",
        scopes: [scopeWith({ cacheDir: "/repo/throws/.serai/cache", capacity: 4 })],
        now: NOW,
        redrive,
        log: (line) => logged.push(line)
      });

      expect(drained).toEqual([]);
      expect(logged.some((line) => line.includes("auto-redrive failed") && line.includes("sync lock held"))).toBe(true);
    });
  });
});
