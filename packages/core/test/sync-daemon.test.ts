import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  acquireDaemonLock,
  assertDaemonOwnership,
  daemonPushProgressAgeMs,
  DEFAULT_DAEMON_PUSH_WEDGE_MS,
  DEFAULT_SYNC_SCOPE_REFRESH_TTL_MS,
  DEFAULT_HEARTBEAT_TTL_MS,
  groupScopesByWorkspace,
  isDaemonLive,
  isDaemonPushProgressStale,
  isDemoFixtureSyncScope,
  isProcessAlive,
  isSyncScopeRegistrationFresh,
  pruneStaleSyncScopes,
  readDaemonPidRecord,
  readSyncState,
  readSyncScopeRegistry,
  recordSyncCycleResult,
  recordSyncCycleStart,
  refreshDaemonHeartbeat,
  releaseDaemonLock,
  removeSyncScopes,
  SYNC_REGISTRY_SCHEMA_VERSION,
  upsertSyncScope,
  writeDaemonHeartbeat,
  writeSyncScopeRegistry,
  type DaemonPidRecord,
  type SyncScope
} from "../src/store.js";
import { createDemoDataset } from "../src/fixtures.js";

// Time-sensitive paths take explicit `now`/`ttl` args (no fake timers): the
// liveness probe compares against real pids, and the registry/pidfile helpers are
// pure given a clock.

// A pid far above any platform pid_max — process.kill(this, 0) reliably throws ESRCH.
const DEAD_PID = 2147483646;

let dir: string;
let pidPath: string;
let registryPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-syncd-"));
  pidPath = join(dir, "serai-sync.pid");
  registryPath = join(dir, "serai-sync.scopes.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writePid(record: DaemonPidRecord): void {
  writeFileSync(pidPath, JSON.stringify(record));
}

describe("upsertSyncScope / readSyncScopeRegistry", () => {
  const scopeA: SyncScope = { cacheDir: "/repo-a/.serai/cache", workspaceId: "ws_1", projectId: "proj_a" };
  const scopeB: SyncScope = { cacheDir: "/repo-b/.serai/cache", workspaceId: "ws_2" };

  it("inserts a scope with the resolved fields and a fresh lastSeenAt", () => {
    const now = new Date("2026-06-16T10:00:00.000Z");
    const registry = upsertSyncScope(registryPath, scopeA, now);
    expect(registry.schemaVersion).toBe(SYNC_REGISTRY_SCHEMA_VERSION);
    expect(registry.scopes).toHaveLength(1);
    expect(registry.scopes[0]).toEqual({
      cacheDir: scopeA.cacheDir,
      workspaceId: "ws_1",
      projectId: "proj_a",
      lastSeenAt: now.toISOString()
    });
  });

  it("dedups by cacheDir and refreshes lastSeenAt instead of appending a duplicate", () => {
    upsertSyncScope(registryPath, scopeA, new Date("2026-06-16T10:00:00.000Z"));
    const later = new Date("2026-06-16T10:05:00.000Z");
    const registry = upsertSyncScope(registryPath, { ...scopeA, projectId: "proj_a" }, later);
    expect(registry.scopes).toHaveLength(1);
    expect(registry.scopes[0]?.lastSeenAt).toBe(later.toISOString());
  });

  it("keeps distinct cache dirs as separate scopes", () => {
    upsertSyncScope(registryPath, scopeA, new Date("2026-06-16T10:00:00.000Z"));
    const registry = upsertSyncScope(registryPath, scopeB, new Date("2026-06-16T10:01:00.000Z"));
    expect(registry.scopes.map((entry) => entry.cacheDir)).toEqual([scopeA.cacheDir, scopeB.cacheDir]);
  });

  it("preserves an absent projectId (workspace-global binding) as undefined", () => {
    const registry = upsertSyncScope(registryPath, scopeB, new Date("2026-06-16T10:00:00.000Z"));
    expect(registry.scopes[0]?.projectId).toBeUndefined();
    // Round-trips through disk without resurrecting a null/empty projectId.
    expect(readSyncScopeRegistry(registryPath).scopes[0]?.projectId).toBeUndefined();
  });

  it("round-trips through disk", () => {
    upsertSyncScope(registryPath, scopeA, new Date("2026-06-16T10:00:00.000Z"));
    upsertSyncScope(registryPath, scopeB, new Date("2026-06-16T10:01:00.000Z"));
    const read = readSyncScopeRegistry(registryPath);
    expect(read.scopes).toHaveLength(2);
  });

  it("returns an empty registry for a missing, corrupt, or version-mismatched file", () => {
    expect(readSyncScopeRegistry(registryPath).scopes).toHaveLength(0);
    writeFileSync(registryPath, "}{ not json");
    expect(readSyncScopeRegistry(registryPath).scopes).toHaveLength(0);
    writeFileSync(registryPath, JSON.stringify({ schemaVersion: 999, scopes: [scopeA] }));
    expect(readSyncScopeRegistry(registryPath).scopes).toHaveLength(0);
  });

  it("drops malformed entries but keeps the well-formed ones", () => {
    writeSyncScopeRegistry(registryPath, {
      schemaVersion: SYNC_REGISTRY_SCHEMA_VERSION,
      scopes: [
        { cacheDir: "", workspaceId: "ws_1", lastSeenAt: "x" } as never,
        { cacheDir: "/repo-c/.serai/cache", workspaceId: "ws_3", lastSeenAt: "2026-06-16T10:00:00.000Z" }
      ]
    });
    const read = readSyncScopeRegistry(registryPath);
    expect(read.scopes.map((entry) => entry.cacheDir)).toEqual(["/repo-c/.serai/cache"]);
  });

  it("reports an exact recently refreshed scope as fresh without rewriting", () => {
    const scope: SyncScope = { cacheDir: "/repo-a/.serai/cache", workspaceId: "ws_1", projectId: "proj_a" };
    upsertSyncScope(registryPath, scope, new Date("2026-06-16T10:00:00.000Z"));

    expect(isSyncScopeRegistrationFresh(registryPath, scope, new Date("2026-06-16T10:00:20.000Z"))).toBe(true);
  });

  it("does not treat stale, missing, corrupt, or mismatched scope registrations as fresh", () => {
    const scope: SyncScope = { cacheDir: "/repo-a/.serai/cache", workspaceId: "ws_1", projectId: "proj_a" };
    upsertSyncScope(registryPath, scope, new Date("2026-06-16T10:00:00.000Z"));

    expect(isSyncScopeRegistrationFresh(
      registryPath,
      scope,
      new Date("2026-06-16T10:00:00.000Z"),
      DEFAULT_SYNC_SCOPE_REFRESH_TTL_MS
    )).toBe(true);
    expect(isSyncScopeRegistrationFresh(
      registryPath,
      scope,
      new Date("2026-06-16T10:00:31.000Z"),
      DEFAULT_SYNC_SCOPE_REFRESH_TTL_MS
    )).toBe(false);
    expect(isSyncScopeRegistrationFresh(
      registryPath,
      { ...scope, projectId: "proj_b" },
      new Date("2026-06-16T10:00:20.000Z")
    )).toBe(false);

    writeFileSync(registryPath, "}{ not json");
    expect(isSyncScopeRegistrationFresh(registryPath, scope, new Date("2026-06-16T10:00:20.000Z"))).toBe(false);
    rmSync(registryPath, { force: true });
    expect(isSyncScopeRegistrationFresh(registryPath, scope, new Date("2026-06-16T10:00:20.000Z"))).toBe(false);
  });
});

// A77 (syncbloat-0923): an in-process test session-start registered ws_demo/proj_serai for the main
// checkout's cache dir in the operator's registry, replacing the real uuid binding. The live daemon
// then refreshed the fixture scope ("Workspace not found ... ws_demo") for an hour.
describe("isDemoFixtureSyncScope", () => {
  const REAL_WS = "5e1a0001-0000-4000-8000-000000000001";
  const REAL_PROJECT = "5e1a0002-0000-4000-8000-000000000002";

  it("classifies every (workspace, project) pair of the demo dataset as a fixture scope", () => {
    const demo = createDemoDataset();
    expect(demo.workspaces.length).toBeGreaterThan(0);
    expect(demo.projects.length).toBeGreaterThan(0);
    for (const workspace of demo.workspaces) {
      expect(isDemoFixtureSyncScope({ workspaceId: workspace.id }), workspace.id).toBe(true);
    }
    for (const project of demo.projects) {
      expect(
        isDemoFixtureSyncScope({ workspaceId: project.workspaceId, projectId: project.id }),
        `${project.workspaceId}/${project.id}`
      ).toBe(true);
    }
  });

  // Review F3: proj_serai / proj_avenoxos normalize to the real project slugs serai / avenoxos, so a
  // real workspace uuid paired with one of them is a live binding the daemon must keep syncing.
  it("never refuses a real workspace just because its project id matches a fixture project", () => {
    for (const project of createDemoDataset().projects) {
      expect(isDemoFixtureSyncScope({ workspaceId: REAL_WS, projectId: project.id }), project.id).toBe(false);
    }
  });

  it.each([
    ["uuid workspace, no project: real", { workspaceId: REAL_WS }, false],
    ["uuid workspace and project: real", { workspaceId: REAL_WS, projectId: REAL_PROJECT }, false],
    ["fixture workspace, fixture project: demo", { workspaceId: "ws_demo", projectId: "proj_serai" }, true],
    ["fixture workspace, uuid project: demo", { workspaceId: "ws_demo", projectId: REAL_PROJECT }, true],
    ["uuid workspace, fixture project: real", { workspaceId: REAL_WS, projectId: "proj_serai" }, false],
    ["a non-fixture ws_ prefix: real", { workspaceId: "ws_1", projectId: "proj_a" }, false]
  ] as const)("%s", (_label, scope, expected) => {
    expect(isDemoFixtureSyncScope(scope)).toBe(expected);
  });
});

describe("upsertSyncScope never lets a demo-fixture scope displace a real registration", () => {
  const cacheDir = "/repo-main/.serai/cache";
  const real: SyncScope = {
    cacheDir,
    workspaceId: "5e1a0001-0000-4000-8000-000000000001",
    projectId: "5e1a0002-0000-4000-8000-000000000002"
  };
  const demo: SyncScope = { cacheDir, workspaceId: "ws_demo", projectId: "proj_serai" };

  it("keeps the real entry, including its lastSeenAt, when a demo scope targets the same cache dir", () => {
    upsertSyncScope(registryPath, real, new Date("2026-09-23T15:20:00.000Z"));
    const before = readFileSync(registryPath, "utf8");

    const returned = upsertSyncScope(registryPath, demo, new Date("2026-09-23T15:26:00.000Z"));

    expect(returned.scopes).toEqual([{ ...real, lastSeenAt: "2026-09-23T15:20:00.000Z" }]);
    expect(readFileSync(registryPath, "utf8")).toBe(before);
  });

  it("still lets a real scope replace a demo one, and a demo scope register where nothing real is bound", () => {
    upsertSyncScope(registryPath, demo, new Date("2026-09-23T15:20:00.000Z"));
    expect(readSyncScopeRegistry(registryPath).scopes).toEqual([
      { ...demo, lastSeenAt: "2026-09-23T15:20:00.000Z" }
    ]);

    upsertSyncScope(registryPath, real, new Date("2026-09-23T15:21:00.000Z"));
    expect(readSyncScopeRegistry(registryPath).scopes).toEqual([
      { ...real, lastSeenAt: "2026-09-23T15:21:00.000Z" }
    ]);

    const other: SyncScope = { ...demo, cacheDir: "/repo-fixture/.serai/cache" };
    upsertSyncScope(registryPath, other, new Date("2026-09-23T15:22:00.000Z"));
    expect(readSyncScopeRegistry(registryPath).scopes.map((entry) => entry.cacheDir)).toEqual([
      cacheDir,
      other.cacheDir
    ]);
  });
});

describe("removeSyncScopes", () => {
  const keep: SyncScope = { cacheDir: "/repo-a/.serai/cache", workspaceId: "ws_1", projectId: "proj_a" };
  const drop: SyncScope = { cacheDir: "/repo-b/.serai/cache", workspaceId: "ws_demo", projectId: "proj_serai" };

  it("drops only the matching registrations and persists the result", () => {
    upsertSyncScope(registryPath, keep, new Date("2026-09-23T10:00:00.000Z"));
    upsertSyncScope(registryPath, drop, new Date("2026-09-23T10:01:00.000Z"));

    const result = removeSyncScopes(registryPath, (entry) => entry.workspaceId === "ws_demo");

    expect(result.scopes.map((entry) => entry.cacheDir)).toEqual([keep.cacheDir]);
    expect(readSyncScopeRegistry(registryPath).scopes.map((entry) => entry.cacheDir)).toEqual([keep.cacheDir]);
  });

  it("leaves the file byte-identical when nothing matches, and never creates a missing registry", () => {
    expect(removeSyncScopes(registryPath, () => true).scopes).toEqual([]);
    expect(existsSync(registryPath)).toBe(false);

    upsertSyncScope(registryPath, keep, new Date("2026-09-23T10:00:00.000Z"));
    const before = readFileSync(registryPath, "utf8");
    expect(removeSyncScopes(registryPath, () => false).scopes).toHaveLength(1);
    expect(readFileSync(registryPath, "utf8")).toBe(before);
  });
});

describe("pruneStaleSyncScopes", () => {
  it("drops scopes idle past maxAgeMs and keeps recent ones", () => {
    const now = new Date("2026-06-16T12:00:00.000Z");
    const registry = {
      schemaVersion: SYNC_REGISTRY_SCHEMA_VERSION,
      scopes: [
        { cacheDir: "/fresh", workspaceId: "ws_1", lastSeenAt: new Date(now.getTime() - 60_000).toISOString() },
        { cacheDir: "/stale", workspaceId: "ws_1", lastSeenAt: new Date(now.getTime() - 7_200_000).toISOString() }
      ]
    };
    const pruned = pruneStaleSyncScopes(registry, now, 3_600_000);
    expect(pruned.scopes.map((entry) => entry.cacheDir)).toEqual(["/fresh"]);
  });

  it("drops an entry whose lastSeenAt is unparseable", () => {
    const now = new Date("2026-06-16T12:00:00.000Z");
    const registry = {
      schemaVersion: SYNC_REGISTRY_SCHEMA_VERSION,
      scopes: [{ cacheDir: "/bad", workspaceId: "ws_1", lastSeenAt: "not-a-date" }]
    };
    expect(pruneStaleSyncScopes(registry, now, 3_600_000).scopes).toHaveLength(0);
  });

  describe("isActive keeps a stale registration the host vouches for", () => {
    const now = new Date("2026-06-16T12:00:00.000Z");
    const registry = {
      schemaVersion: SYNC_REGISTRY_SCHEMA_VERSION,
      scopes: [
        { cacheDir: "/fresh", workspaceId: "ws_1", lastSeenAt: new Date(now.getTime() - 60_000).toISOString() },
        { cacheDir: "/stale-busy", workspaceId: "ws_1", lastSeenAt: new Date(now.getTime() - 7_200_000).toISOString() },
        { cacheDir: "/stale-quiet", workspaceId: "ws_1", lastSeenAt: new Date(now.getTime() - 7_200_000).toISOString() },
        { cacheDir: "/corrupt-busy", workspaceId: "ws_1", lastSeenAt: "not-a-date" }
      ]
    };

    it("keeps stale and unparseable entries only when isActive says so", () => {
      const busy = new Set(["/stale-busy", "/corrupt-busy"]);
      const pruned = pruneStaleSyncScopes(registry, now, 3_600_000, { isActive: (entry) => busy.has(entry.cacheDir) });
      expect(pruned.scopes.map((entry) => entry.cacheDir)).toEqual(["/fresh", "/stale-busy", "/corrupt-busy"]);
    });

    it("asks isActive only about registrations that are already stale", () => {
      const asked: string[] = [];
      pruneStaleSyncScopes(registry, now, 3_600_000, {
        isActive: (entry) => {
          asked.push(entry.cacheDir);
          return false;
        }
      });
      expect(asked).toEqual(["/stale-busy", "/stale-quiet", "/corrupt-busy"]);
    });

    it("treats anything but a literal true as inactive", () => {
      const pruned = pruneStaleSyncScopes(registry, now, 3_600_000, {
        isActive: () => undefined as unknown as boolean
      });
      expect(pruned.scopes.map((entry) => entry.cacheDir)).toEqual(["/fresh"]);
    });

    it("never mutates the input registry", () => {
      const before = JSON.stringify(registry);
      pruneStaleSyncScopes(registry, now, 3_600_000, { isActive: () => true });
      expect(JSON.stringify(registry)).toBe(before);
    });
  });
});

describe("groupScopesByWorkspace", () => {
  it("groups scopes by workspace preserving insertion order", () => {
    const scopes: SyncScope[] = [
      { cacheDir: "/a", workspaceId: "ws_1", projectId: "p1" },
      { cacheDir: "/b", workspaceId: "ws_2" },
      { cacheDir: "/c", workspaceId: "ws_1", projectId: "p2" }
    ];
    const grouped = groupScopesByWorkspace(scopes);
    expect([...grouped.keys()]).toEqual(["ws_1", "ws_2"]);
    expect(grouped.get("ws_1")?.map((s) => s.cacheDir)).toEqual(["/a", "/c"]);
    expect(grouped.get("ws_2")?.map((s) => s.cacheDir)).toEqual(["/b"]);
  });
});

describe("sync cycle health state", () => {
  it("records cycle start, success, and failure without losing outbox high-water state", () => {
    const cacheDir = join(dir, "repo", ".serai", "cache");
    recordSyncCycleStart(cacheDir, new Date("2026-07-06T10:00:00.000Z"));
    expect(readSyncState(cacheDir)).toMatchObject({
      lastPushedSeq: 0,
      lastCycleStartedAt: "2026-07-06T10:00:00.000Z"
    });

    recordSyncCycleResult(cacheDir, { ok: false, error: "refresh timeout" }, new Date("2026-07-06T10:02:00.000Z"));
    expect(readSyncState(cacheDir)).toMatchObject({
      lastCycleCompletedAt: "2026-07-06T10:02:00.000Z",
      lastError: "refresh timeout",
      consecutiveErrors: 1
    });

    recordSyncCycleResult(cacheDir, { ok: true }, new Date("2026-07-06T10:04:00.000Z"));
    expect(readSyncState(cacheDir)).toMatchObject({
      lastSuccessAt: "2026-07-06T10:04:00.000Z",
      lastError: undefined,
      consecutiveErrors: 0
    });
  });
});

describe("isProcessAlive", () => {
  it("reports the current process alive and a sentinel pid dead", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(DEAD_PID)).toBe(false);
  });

  it("rejects non-positive / non-integer pids", () => {
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
    expect(isProcessAlive(1.5)).toBe(false);
  });
});

describe("acquireDaemonLock single-flight", () => {
  it("acquires a free pidfile and records our pid + a fresh heartbeat", () => {
    const now = new Date("2026-06-16T10:00:00.000Z");
    const handle = acquireDaemonLock(pidPath, now);
    expect(handle?.pid).toBe(process.pid);
    const record = readDaemonPidRecord(pidPath);
    expect(record?.pid).toBe(process.pid);
    expect(record?.heartbeatAt).toBe(now.toISOString());
  });

  it("refuses a second acquire while a live holder (our own fresh pidfile) exists", () => {
    const now = new Date("2026-06-16T10:00:00.000Z");
    expect(acquireDaemonLock(pidPath, now)).toBeDefined();
    expect(acquireDaemonLock(pidPath, now)).toBeUndefined();
  });

  it("reclaims a pidfile whose holder pid is dead", () => {
    writePid({ pid: DEAD_PID, startedAt: "2026-06-16T09:00:00.000Z", heartbeatAt: "2026-06-16T09:59:59.000Z" });
    const handle = acquireDaemonLock(pidPath, new Date("2026-06-16T10:00:00.000Z"));
    expect(handle?.pid).toBe(process.pid);
    expect(readDaemonPidRecord(pidPath)?.pid).toBe(process.pid);
  });

  it("reclaims a pidfile whose heartbeat is stale even if the pid is alive", () => {
    // Our own (alive) pid, but a heartbeat older than the TTL ⇒ wedged ⇒ reclaimable.
    const now = new Date("2026-06-16T10:00:00.000Z");
    writePid({ pid: process.pid, startedAt: "2026-06-16T09:00:00.000Z", heartbeatAt: new Date(now.getTime() - DEFAULT_HEARTBEAT_TTL_MS - 60_000).toISOString() });
    const handle = acquireDaemonLock(pidPath, now);
    expect(handle).toBeDefined();
    expect(readDaemonPidRecord(pidPath)?.heartbeatAt).toBe(now.toISOString());
  });
});

describe("writeDaemonHeartbeat / releaseDaemonLock", () => {
  it("rewrites the heartbeat in place keeping the original startedAt", () => {
    const start = new Date("2026-06-16T10:00:00.000Z");
    const handle = acquireDaemonLock(pidPath, start);
    writeDaemonHeartbeat(pidPath, handle!.startedAt, new Date("2026-06-16T10:01:00.000Z"));
    const record = readDaemonPidRecord(pidPath);
    expect(record?.startedAt).toBe(start.toISOString());
    expect(record?.heartbeatAt).toBe("2026-06-16T10:01:00.000Z");
  });

  it("does not clobber a pidfile after another daemon reclaimed the lock", () => {
    writePid({
      pid: DEAD_PID,
      startedAt: "2026-06-16T09:55:00.000Z",
      heartbeatAt: "2026-06-16T10:00:00.000Z"
    });

    writeDaemonHeartbeat(pidPath, "2026-06-16T09:00:00.000Z", new Date("2026-06-16T10:01:00.000Z"));

    expect(readDaemonPidRecord(pidPath)).toEqual({
      pid: DEAD_PID,
      startedAt: "2026-06-16T09:55:00.000Z",
      heartbeatAt: "2026-06-16T10:00:00.000Z"
    });
  });

  it("releases only when we own the pidfile", () => {
    writePid({ pid: DEAD_PID, startedAt: "x", heartbeatAt: "y" });
    releaseDaemonLock(pidPath, "x");
    expect(existsSync(pidPath)).toBe(true); // foreign holder — left intact
    const handle = acquireDaemonLock(pidPath, new Date("2026-06-16T10:00:00.000Z"));
    releaseDaemonLock(pidPath, handle!.startedAt);
    expect(existsSync(pidPath)).toBe(false);
  });

  it("refuses to release the same pid under a different startedAt", () => {
    const handle = acquireDaemonLock(pidPath, new Date("2026-06-16T10:00:00.000Z"));
    writePid({ pid: process.pid, startedAt: "2026-06-16T10:01:00.000Z", heartbeatAt: "2026-06-16T10:01:00.000Z" });

    releaseDaemonLock(pidPath, handle!.startedAt);

    expect(existsSync(pidPath)).toBe(true);
  });
});

describe("assertDaemonOwnership", () => {
  const FOREIGN_LIVE_PID = 1;

  it("returns held for our own lock and preserves its non-authoritative generation", () => {
    const handle = acquireDaemonLock(pidPath, new Date("2026-07-04T10:00:00.000Z"), { generation: 3 });

    expect(assertDaemonOwnership(pidPath, handle!.startedAt)).toBe("held");
    expect(refreshDaemonHeartbeat(pidPath, handle!.startedAt)).toBe("written");
    expect(readDaemonPidRecord(pidPath)?.generation).toBe(3);
    expect(statSync(pidPath).mode & 0o777).toBe(0o600);
  });

  it.each([
    {
      name: "a live foreign holder",
      record: { pid: FOREIGN_LIVE_PID, startedAt: "2026-07-04T10:01:00.000Z", heartbeatAt: "2026-07-04T10:01:00.000Z" },
      expected: "taken-over"
    },
    {
      name: "a dead foreign holder",
      record: { pid: DEAD_PID, startedAt: "2026-07-04T10:01:00.000Z", heartbeatAt: "2026-07-04T10:01:00.000Z" },
      expected: "absent"
    },
    {
      name: "the same pid with a different startedAt",
      record: { pid: process.pid, startedAt: "2026-07-04T10:01:00.000Z", heartbeatAt: "2026-07-04T10:01:00.000Z" },
      expected: "absent"
    }
  ] as const)("agrees with heartbeat classification for $name", ({ record, expected }) => {
    writePid(record);

    expect(assertDaemonOwnership(pidPath, "2026-07-04T10:00:00.000Z")).toBe(expected);
    expect(refreshDaemonHeartbeat(pidPath, "2026-07-04T10:00:00.000Z")).toBe(expected);
  });

  it("returns absent for a missing pidfile", () => {
    expect(assertDaemonOwnership(pidPath, "2026-07-04T10:00:00.000Z")).toBe("absent");
    expect(refreshDaemonHeartbeat(pidPath, "2026-07-04T10:00:00.000Z")).toBe("absent");
  });

  it("returns absent without throwing for a malformed pidfile", () => {
    writeFileSync(pidPath, "{");

    expect(assertDaemonOwnership(pidPath, "2026-07-04T10:00:00.000Z")).toBe("absent");
    expect(refreshDaemonHeartbeat(pidPath, "2026-07-04T10:00:00.000Z")).toBe("absent");
  });
});

describe("isDaemonLive", () => {
  const now = new Date("2026-06-16T10:00:00.000Z");

  it("is false for a missing pidfile", () => {
    expect(isDaemonLive(pidPath, now)).toBe(false);
  });

  it("is true for an alive pid with a fresh heartbeat", () => {
    writePid({ pid: process.pid, startedAt: now.toISOString(), heartbeatAt: now.toISOString() });
    expect(isDaemonLive(pidPath, now)).toBe(true);
  });

  it("is false for an alive pid with a stale heartbeat", () => {
    writePid({ pid: process.pid, startedAt: "x", heartbeatAt: new Date(now.getTime() - DEFAULT_HEARTBEAT_TTL_MS - 1).toISOString() });
    expect(isDaemonLive(pidPath, now)).toBe(false);
  });

  it("is false for a dead pid regardless of heartbeat", () => {
    writePid({ pid: DEAD_PID, startedAt: "x", heartbeatAt: now.toISOString() });
    expect(isDaemonLive(pidPath, now)).toBe(false);
  });

  it("treats a not-yet-heartbeated pidfile as live so a racing acquirer backs off", () => {
    writePid({ pid: process.pid, startedAt: now.toISOString(), heartbeatAt: "" });
    expect(isDaemonLive(pidPath, now)).toBe(true);
  });

  it("treats a malformed non-empty heartbeat as stale", () => {
    writePid({ pid: process.pid, startedAt: now.toISOString(), heartbeatAt: "not-a-date" });
    expect(isDaemonLive(pidPath, now)).toBe(false);
  });
});

describe("honest heartbeat — push-progress liveness", () => {
  const now = new Date("2026-06-16T10:00:00.000Z");
  const iso = (offsetMs: number) => new Date(now.getTime() + offsetMs).toISOString();

  it("markPushProgress stamps lastSuccessfulPushAt; a bare beat preserves it", () => {
    const start = new Date("2026-06-16T09:00:00.000Z");
    const handle = acquireDaemonLock(pidPath, start);
    // Progress beat: both heartbeat and push advance.
    refreshDaemonHeartbeat(pidPath, handle!.startedAt, new Date("2026-06-16T09:30:00.000Z"), { markPushProgress: true });
    expect(readDaemonPidRecord(pidPath)).toMatchObject({
      heartbeatAt: "2026-06-16T09:30:00.000Z",
      lastSuccessfulPushAt: "2026-06-16T09:30:00.000Z"
    });
    // Bare liveness beat: heartbeat advances, push timestamp is PRESERVED (not clobbered).
    refreshDaemonHeartbeat(pidPath, handle!.startedAt, new Date("2026-06-16T09:45:00.000Z"));
    expect(readDaemonPidRecord(pidPath)).toMatchObject({
      heartbeatAt: "2026-06-16T09:45:00.000Z",
      lastSuccessfulPushAt: "2026-06-16T09:30:00.000Z"
    });
  });

  it("daemonPushProgressAgeMs falls back to startedAt before the first progress beat", () => {
    expect(daemonPushProgressAgeMs({ pid: 1, startedAt: iso(-10 * 60_000), heartbeatAt: iso(0) }, now)).toBe(10 * 60_000);
    expect(daemonPushProgressAgeMs({ pid: 1, startedAt: iso(-10 * 60_000), heartbeatAt: iso(0), lastSuccessfulPushAt: iso(-60_000) }, now)).toBe(60_000);
    expect(daemonPushProgressAgeMs({ pid: 1, startedAt: "nope", heartbeatAt: "nope" }, now)).toBeUndefined();
  });

  it("flags a live daemon whose push is stale, but not one that is merely dead or fresh", () => {
    // Fresh heartbeat, stale push (the Jul 14 zombie: beating for hours, pushing nothing).
    writePid({ pid: process.pid, startedAt: iso(-4 * 60 * 60_000), heartbeatAt: now.toISOString(), lastSuccessfulPushAt: iso(-DEFAULT_DAEMON_PUSH_WEDGE_MS - 60_000) });
    expect(isDaemonPushProgressStale(pidPath, now)).toBe(true);

    // Fresh heartbeat AND fresh push → healthy.
    writePid({ pid: process.pid, startedAt: iso(-4 * 60 * 60_000), heartbeatAt: now.toISOString(), lastSuccessfulPushAt: iso(-60_000) });
    expect(isDaemonPushProgressStale(pidPath, now)).toBe(false);

    // Stale heartbeat (not live) → not our concern here (isDaemonLive already handles it).
    writePid({ pid: process.pid, startedAt: iso(-4 * 60 * 60_000), heartbeatAt: iso(-DEFAULT_HEARTBEAT_TTL_MS - 1), lastSuccessfulPushAt: iso(-DEFAULT_DAEMON_PUSH_WEDGE_MS - 60_000) });
    expect(isDaemonPushProgressStale(pidPath, now)).toBe(false);

    // Dead pid → false regardless.
    writePid({ pid: DEAD_PID, startedAt: iso(0), heartbeatAt: now.toISOString(), lastSuccessfulPushAt: iso(-DEFAULT_DAEMON_PUSH_WEDGE_MS - 60_000) });
    expect(isDaemonPushProgressStale(pidPath, now)).toBe(false);
  });

  it("treats a never-pushed daemon older than the ceiling as wedged (baseline = startedAt)", () => {
    writePid({ pid: process.pid, startedAt: iso(-DEFAULT_DAEMON_PUSH_WEDGE_MS - 60_000), heartbeatAt: now.toISOString() });
    expect(isDaemonPushProgressStale(pidPath, now)).toBe(true);
  });
});

// --- D3 (2026-07-04 sync-daemon multiplication) ownership self-check ---------

describe("refreshDaemonHeartbeat ownership self-check (D3 stale-takeover)", () => {
  // An idle child of this worker stands in for a "different live pid" that reclaimed our lock.
  // pid 1 used to: init/launchd answers a signal-0 probe on POSIX, but Windows guarantees no such
  // pid, so the production probe rightly read it as dead there and the takeover cases took the
  // wrong branch. The code under test only probes this pid; it never signals it. The child also
  // exits when its stdin reaches end-of-file, so a worker that dies before afterAll leaves nothing.
  let foreignLive: ChildProcess;
  let FOREIGN_LIVE_PID: number;

  beforeAll(async () => {
    foreignLive = spawn(process.execPath, ["-e", "process.stdin.on('end', () => process.exit(0)).on('error', () => process.exit(0)).resume(); setInterval(() => {}, 60_000);"], { stdio: ["pipe", "ignore", "ignore"] });
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      foreignLive.once("spawn", () => resolveSpawn());
      foreignLive.once("error", rejectSpawn);
    });
    if (foreignLive.pid === undefined) throw new Error("live foreign process fixture started without a pid");
    FOREIGN_LIVE_PID = foreignLive.pid;
  });

  afterAll(async () => {
    if (foreignLive.exitCode !== null || foreignLive.signalCode !== null) return;
    const exited = new Promise<void>((resolveExit) => foreignLive.once("exit", () => resolveExit()));
    foreignLive.kill("SIGKILL");
    await exited;
  });

  it("uses a foreign pid that is live and is not this process", () => {
    expect(FOREIGN_LIVE_PID).not.toBe(process.pid);
    expect(() => process.kill(FOREIGN_LIVE_PID, 0)).not.toThrow();
  });

  it("writes a fresh beat and reports 'written' while we own the pidfile", () => {
    const start = new Date("2026-07-04T10:00:00.000Z");
    const handle = acquireDaemonLock(pidPath, start);
    expect(refreshDaemonHeartbeat(pidPath, handle!.startedAt, new Date("2026-07-04T10:00:30.000Z"))).toBe("written");
    expect(readDaemonPidRecord(pidPath)?.heartbeatAt).toBe("2026-07-04T10:00:30.000Z");
  });

  it("reports 'taken-over' and does NOT clobber when a different LIVE pid now holds the pidfile", () => {
    const start = new Date("2026-07-04T10:00:00.000Z");
    const handle = acquireDaemonLock(pidPath, start);
    // A live newcomer reclaimed our stale lock and rewrote the pidfile with its own pid.
    const foreign: DaemonPidRecord = { pid: FOREIGN_LIVE_PID, startedAt: "2026-07-04T10:01:00.000Z", heartbeatAt: "2026-07-04T10:01:00.000Z" };
    writePid(foreign);
    expect(refreshDaemonHeartbeat(pidPath, handle!.startedAt, new Date("2026-07-04T10:01:30.000Z"))).toBe("taken-over");
    expect(readDaemonPidRecord(pidPath)).toEqual(foreign); // never clobber a reclaimer's file
  });

  it("reports 'absent' for a missing pidfile and creates none", () => {
    expect(refreshDaemonHeartbeat(pidPath, "2026-07-04T10:00:00.000Z", new Date("2026-07-04T10:00:30.000Z"))).toBe("absent");
    expect(existsSync(pidPath)).toBe(false);
  });

  it("reports 'absent' (no takeover) for a DEAD foreign holder and leaves it intact", () => {
    const dead: DaemonPidRecord = { pid: DEAD_PID, startedAt: "2026-07-04T09:55:00.000Z", heartbeatAt: "2026-07-04T10:00:00.000Z" };
    writePid(dead);
    expect(refreshDaemonHeartbeat(pidPath, "2026-07-04T09:00:00.000Z", new Date("2026-07-04T10:01:00.000Z"))).toBe("absent");
    expect(readDaemonPidRecord(pidPath)).toEqual(dead);
  });

  it("reports 'absent' for our own pid but a mismatched startedAt (not our instance) and does not write", () => {
    writePid({ pid: process.pid, startedAt: "2026-07-04T09:00:00.000Z", heartbeatAt: "2026-07-04T09:30:00.000Z" });
    expect(refreshDaemonHeartbeat(pidPath, "2026-07-04T10:00:00.000Z", new Date("2026-07-04T10:01:00.000Z"))).toBe("absent");
    expect(readDaemonPidRecord(pidPath)?.heartbeatAt).toBe("2026-07-04T09:30:00.000Z");
  });

  it("the void writeDaemonHeartbeat wrapper still writes when owned and no-ops for a foreign holder", () => {
    const start = new Date("2026-07-04T10:00:00.000Z");
    const handle = acquireDaemonLock(pidPath, start);
    writeDaemonHeartbeat(pidPath, handle!.startedAt, new Date("2026-07-04T10:00:45.000Z"));
    expect(readDaemonPidRecord(pidPath)?.heartbeatAt).toBe("2026-07-04T10:00:45.000Z");

    const foreign: DaemonPidRecord = { pid: FOREIGN_LIVE_PID, startedAt: "2026-07-04T10:01:00.000Z", heartbeatAt: "2026-07-04T10:01:00.000Z" };
    writePid(foreign);
    writeDaemonHeartbeat(pidPath, handle!.startedAt, new Date("2026-07-04T10:01:30.000Z"));
    expect(readDaemonPidRecord(pidPath)).toEqual(foreign);
  });
});

describe("crashed-daemon liveness stays finite (D3 single-flight preserved)", () => {
  it("a daemon that stops beating ages past the TTL and is reclaimable", () => {
    // Healthy at first: our (genuinely alive) pid + a fresh beat.
    const start = new Date("2026-07-04T10:00:00.000Z");
    expect(acquireDaemonLock(pidPath, start)).toBeDefined();
    expect(isDaemonLive(pidPath, start)).toBe(true);

    // It crashes — no more beats. Within the TTL it still reads live (missed beats are
    // tolerated), so the fix does NOT make liveness infinite…
    expect(isDaemonLive(pidPath, new Date(start.getTime() + DEFAULT_HEARTBEAT_TTL_MS - 1))).toBe(true);
    // …but once the last beat ages past the TTL it is declared dead and taken over.
    const pastTtl = new Date(start.getTime() + DEFAULT_HEARTBEAT_TTL_MS + 1);
    expect(isDaemonLive(pidPath, pastTtl)).toBe(false);
    const reclaimed = acquireDaemonLock(pidPath, pastTtl);
    expect(reclaimed?.pid).toBe(process.pid);
    expect(readDaemonPidRecord(pidPath)?.heartbeatAt).toBe(pastTtl.toISOString());
  });
});

describe("loss semantics of the supervision files (declared, not flushed)", () => {
  const scope: SyncScope = { cacheDir: "/repo/a/.serai/cache", workspaceId: "ws_1", projectId: "proj_a" };
  const now = new Date("2026-07-04T10:00:00.000Z");
  const SENTINEL = "another writer's staging bytes";

  /** The staging name both writers used before: one per process, reopened by whoever reuses the pid. */
  const pidOnlyStaging = (path: string): string => `${path}.${process.pid}.tmp`;

  it.each([
    ["an empty file (the name survived, the content did not)", ""],
    ["a truncated document", '{"schemaVersion":1,"scopes":[{"cacheDir":"/repo/a']
  ])("a torn registry reads as empty and the next registration rebuilds it: %s", (_label, torn) => {
    writeFileSync(registryPath, torn);

    expect(readSyncScopeRegistry(registryPath)).toEqual({ schemaVersion: SYNC_REGISTRY_SCHEMA_VERSION, scopes: [] });
    expect(isSyncScopeRegistrationFresh(registryPath, scope, now)).toBe(false);

    const healed = upsertSyncScope(registryPath, scope, now);
    expect(healed.scopes).toEqual([{ ...scope, lastSeenAt: now.toISOString() }]);
    // The file on disk is a whole document again, not the torn bytes with an entry appended.
    expect(JSON.parse(readFileSync(registryPath, "utf8"))).toEqual(healed);
    expect(isSyncScopeRegistrationFresh(registryPath, scope, now)).toBe(true);
  });

  it("stages the registry under a name no other writer of this process id can share", () => {
    writeFileSync(pidOnlyStaging(registryPath), SENTINEL);

    upsertSyncScope(registryPath, scope, now);
    writeSyncScopeRegistry(registryPath, { schemaVersion: SYNC_REGISTRY_SCHEMA_VERSION, scopes: [] });

    expect(readFileSync(pidOnlyStaging(registryPath), "utf8")).toBe(SENTINEL);
    expect(readSyncScopeRegistry(registryPath).scopes).toEqual([]);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([`serai-sync.scopes.json.${process.pid}.tmp`]);
  });

  it.each([
    ["an empty file", ""],
    ["a truncated record", '{"pid":']
  ])("a torn pidfile is no live daemon, is never rewritten by a beat, and is reclaimed: %s", (_label, torn) => {
    writeFileSync(pidPath, torn);

    expect(readDaemonPidRecord(pidPath)).toBeUndefined();
    expect(isDaemonLive(pidPath, now)).toBe(false);
    expect(refreshDaemonHeartbeat(pidPath, now.toISOString(), now)).toBe("absent");
    expect(readFileSync(pidPath, "utf8")).toBe(torn);

    const handle = acquireDaemonLock(pidPath, now);
    expect(handle).toMatchObject({ pid: process.pid, startedAt: now.toISOString() });
    expect(readDaemonPidRecord(pidPath)).toMatchObject({ pid: process.pid, heartbeatAt: now.toISOString() });
    // Push progress is measured from the new daemon's own start, not carried over.
    expect(readDaemonPidRecord(pidPath)).not.toHaveProperty("lastSuccessfulPushAt");
    expect(isDaemonLive(pidPath, now)).toBe(true);
  });

  it("stages the heartbeat under a name no other writer of this process id can share", () => {
    const handle = acquireDaemonLock(pidPath, now);
    expect(handle).toBeDefined();
    writeFileSync(pidOnlyStaging(pidPath), SENTINEL);

    const beat = new Date(now.getTime() + 1_000);
    expect(refreshDaemonHeartbeat(pidPath, handle!.startedAt, beat)).toBe("written");

    expect(readFileSync(pidOnlyStaging(pidPath), "utf8")).toBe(SENTINEL);
    expect(readDaemonPidRecord(pidPath)?.heartbeatAt).toBe(beat.toISOString());
    expect(statSync(pidPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([`serai-sync.pid.${process.pid}.tmp`]);
  });
});

// A registry that read as empty after a crash dropped every scope at once: the daemon stopped
// visiting outboxes that still held queued writes until each repository happened to fire a hook
// again, and `hub sync status` (which walks the same registry) stopped counting them.
describe("an unreadable registry falls back to the last flushed membership", () => {
  const scopeA: SyncScope = { cacheDir: "/repo/a/.serai/cache", workspaceId: "ws_1", projectId: "proj_a" };
  const scopeB: SyncScope = { cacheDir: "/repo/b/.serai/cache", workspaceId: "ws_1" };
  const t0 = new Date("2026-07-04T10:00:00.000Z");
  const t1 = new Date("2026-07-04T10:00:05.000Z");
  const t2 = new Date("2026-07-04T10:00:10.000Z");
  const TORN: ReadonlyArray<[string, string]> = [
    ["an empty file (the name survived, the content did not)", ""],
    ["a truncated document", '{"schemaVersion":1,"scopes":[{"cacheDir":"/repo/a'],
    ["a document that is not an object", "null"]
  ];
  const lastGoodPath = (): string => `${registryPath}.last-good`;
  const bindings = (path: string = registryPath): Array<[string, string, string | undefined]> =>
    readSyncScopeRegistry(path).scopes.map((entry) => [entry.cacheDir, entry.workspaceId, entry.projectId]);

  it.each(TORN)("still answers every scope registered before the crash: %s", (_label, torn) => {
    upsertSyncScope(registryPath, scopeA, t0);
    upsertSyncScope(registryPath, scopeB, t1);

    writeFileSync(registryPath, torn);

    expect(bindings()).toEqual([
      [scopeA.cacheDir, "ws_1", "proj_a"],
      [scopeB.cacheDir, "ws_1", undefined]
    ]);
  });

  it.each(TORN)("is never fresh while unreadable, and the next registration makes the file whole again: %s", (_label, torn) => {
    upsertSyncScope(registryPath, scopeA, t0);
    upsertSyncScope(registryPath, scopeB, t1);
    writeFileSync(registryPath, torn);

    // scopeB was seen 5 s ago, well inside the refresh window, yet the file it was recorded in is
    // gone: a hook must register again rather than trust the fallback.
    expect(isSyncScopeRegistrationFresh(registryPath, scopeB, t2)).toBe(false);

    const healed = upsertSyncScope(registryPath, scopeB, t2);

    expect(healed.scopes.map((entry) => entry.cacheDir)).toEqual([scopeA.cacheDir, scopeB.cacheDir]);
    expect(JSON.parse(readFileSync(registryPath, "utf8"))).toEqual(JSON.parse(JSON.stringify(healed)));
    expect(isSyncScopeRegistrationFresh(registryPath, scopeB, t2)).toBe(true);
  });

  it("rewrites the flushed copy only when the set of bindings changes, not on a refresh", () => {
    upsertSyncScope(registryPath, scopeA, t0);
    const copy = readFileSync(lastGoodPath(), "utf8");
    const inode = statSync(lastGoodPath()).ino;

    upsertSyncScope(registryPath, scopeA, t1);
    upsertSyncScope(registryPath, scopeA, t2);

    expect(readSyncScopeRegistry(registryPath).scopes[0]?.lastSeenAt).toBe(t2.toISOString());
    expect(readFileSync(lastGoodPath(), "utf8")).toBe(copy);
    expect(statSync(lastGoodPath()).ino).toBe(inode);

    upsertSyncScope(registryPath, scopeB, t2);
    expect(bindings(lastGoodPath()).map(([cacheDir]) => cacheDir)).toEqual([scopeA.cacheDir, scopeB.cacheDir]);
  });

  it("does not bring back a scope that was removed", () => {
    upsertSyncScope(registryPath, scopeA, t0);
    upsertSyncScope(registryPath, scopeB, t1);
    removeSyncScopes(registryPath, (entry) => entry.cacheDir === scopeB.cacheDir);

    writeFileSync(registryPath, "");

    expect(bindings()).toEqual([[scopeA.cacheDir, "ws_1", "proj_a"]]);
  });

  it("answers a rebound cache dir under its current binding only", () => {
    upsertSyncScope(registryPath, scopeA, t0);
    upsertSyncScope(registryPath, { ...scopeA, workspaceId: "ws_2", projectId: "proj_z" }, t1);

    writeFileSync(registryPath, "");

    expect(bindings()).toEqual([[scopeA.cacheDir, "ws_2", "proj_z"]]);
  });

  it("follows a whole-registry replacement, including one that empties it", () => {
    upsertSyncScope(registryPath, scopeA, t0);
    writeSyncScopeRegistry(registryPath, { schemaVersion: SYNC_REGISTRY_SCHEMA_VERSION, scopes: [] });

    writeFileSync(registryPath, "");

    expect(bindings()).toEqual([]);
  });

  it("keeps an absent registry empty: a removed file is a reset, not damage", () => {
    upsertSyncScope(registryPath, scopeA, t0);
    rmSync(registryPath);

    expect(existsSync(lastGoodPath())).toBe(true);
    expect(bindings()).toEqual([]);
    expect(removeSyncScopes(registryPath, () => true).scopes).toEqual([]);
    expect(existsSync(registryPath)).toBe(false);
  });

  it("keeps a whole document of another schema version empty", () => {
    upsertSyncScope(registryPath, scopeA, t0);
    writeFileSync(registryPath, JSON.stringify({ schemaVersion: 999, scopes: [{ ...scopeA, lastSeenAt: t0.toISOString() }] }));

    expect(bindings()).toEqual([]);
  });

  it.each([
    ["missing", (path: string) => rmSync(path)],
    ["unreadable too", (path: string) => writeFileSync(path, '{"schemaVersion":1,"sco')]
  ])("is empty when the flushed copy is %s, and the next registration rebuilds both files", (_label, damage) => {
    upsertSyncScope(registryPath, scopeA, t0);
    writeFileSync(registryPath, "");
    damage(lastGoodPath());

    expect(bindings()).toEqual([]);

    upsertSyncScope(registryPath, scopeB, t1);

    expect(bindings()).toEqual([[scopeB.cacheDir, "ws_1", undefined]]);
    expect(bindings(lastGoodPath())).toEqual([[scopeB.cacheDir, "ws_1", undefined]]);
  });

  it("leaves no staging file beside either document", () => {
    upsertSyncScope(registryPath, scopeA, t0);
    upsertSyncScope(registryPath, scopeB, t1);
    removeSyncScopes(registryPath, (entry) => entry.cacheDir === scopeA.cacheDir);

    expect(readdirSync(dir).sort()).toEqual(["serai-sync.scopes.json", "serai-sync.scopes.json.last-good"]);
  });
});
