import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  acquireDaemonLock,
  appendOutboxRecord,
  DEFAULT_DAEMON_PUSH_WEDGE_MS,
  releaseDaemonLock,
  type DaemonLockHandle,
  type SyncScope
} from "@serai/core";
import { daemonPidfilePath } from "../src/agent-config.js";
import {
  DEFAULT_SYNC_DAEMON_BACKEND_COOLDOWN_MS,
  ensureSyncDaemon,
  syncDaemonReplacementStampPath
} from "../src/sync-daemon-ensure.js";
import { spawnLiveForeignProcess, type LiveForeignProcess } from "./helpers/live-foreign-process.js";

describe("ensureSyncDaemon cold-start backend cooldown", () => {
  const homes: string[] = [];
  const handles: DaemonLockHandle[] = [];
  const now = new Date("2026-08-27T21:00:00.000Z");

  afterEach(() => {
    for (const handle of handles.splice(0)) releaseDaemonLock(handle.pidPath, handle.startedAt);
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  function fixture(): { homeDir: string; scope: SyncScope } {
    const homeDir = mkdtempSync(join(tmpdir(), "serai-sync-ensure-cooldown-"));
    homes.push(homeDir);
    return {
      homeDir,
      scope: {
        cacheDir: join(homeDir, "repo", ".serai", "cache"),
        workspaceId: "ws_demo",
        projectId: "proj_serai"
      }
    };
  }

  it("coalesces five concurrent failing probes into zero spawns and one recorded failure", async () => {
    const { homeDir, scope } = fixture();
    const spawnDaemon = vi.fn();
    const probeBackend = vi.fn(async () => false);

    const results = await Promise.all(Array.from({ length: 5 }, () => ensureSyncDaemon({
      surface: "codex",
      scope,
      homeDir,
      now,
      probeBackend,
      spawnDaemon
    })));

    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(probeBackend).toHaveBeenCalledOnce();
    expect(results.filter((result) => result.skippedReason === "backend-unreachable")).toHaveLength(1);
    expect(results.filter((result) => result.skippedReason === "cooldown")).toHaveLength(4);
  });

  it("spawns once after a healthy probe and lets the pidfile make the second call already-running", async () => {
    const { homeDir, scope } = fixture();
    const probeBackend = vi.fn(async () => true);
    const spawnDaemon = vi.fn(() => {
      const handle = acquireDaemonLock(daemonPidfilePath(homeDir), now);
      if (!handle) throw new Error("test spawn could not acquire pidfile");
      handles.push(handle);
    });

    const first = await ensureSyncDaemon({
      surface: "codex",
      scope,
      homeDir,
      now,
      probeBackend,
      spawnDaemon
    });
    const second = await ensureSyncDaemon({
      surface: "codex",
      scope,
      homeDir,
      now,
      probeBackend,
      spawnDaemon
    });

    expect(first).toEqual({ registered: true, daemonLive: false, spawned: true });
    expect(second).toEqual({ registered: true, daemonLive: true, spawned: false });
    expect(probeBackend).toHaveBeenCalledOnce();
    expect(spawnDaemon).toHaveBeenCalledOnce();
  });
});

// LOADREG-D6: the outdated-holder and push-wedge branches probe the backend before replacing a live
// daemon. Unlike the cold start they had no cooldown, so an unreachable backend cost every hook fire
// a full probe deadline (up to 1.5 s).
describe("ensureSyncDaemon replacement branches cool down an unreachable backend", () => {
  const homes: string[] = [];
  const now = new Date("2026-09-25T09:00:00.000Z");
  const at = (offsetMs: number): Date => new Date(now.getTime() + offsetMs);

  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  function fixture(): { homeDir: string; scope: SyncScope; pidPath: string } {
    const homeDir = mkdtempSync(join(tmpdir(), "serai-sync-ensure-d6-"));
    homes.push(homeDir);
    return {
      homeDir,
      scope: { cacheDir: join(homeDir, "repo", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" },
      pidPath: daemonPidfilePath(homeDir)
    };
  }

  function writeHolder(pidPath: string, record: Record<string, unknown>): void {
    mkdirSync(dirname(pidPath), { recursive: true });
    writeFileSync(pidPath, JSON.stringify(record));
  }

  // A real idle child stands in for a live foreign daemon that predates the mirror protocol. Its pid
  // answers the production liveness probe on every platform (pid 1 does not on Windows), and it
  // only ever reaches the injected terminate seam, so no case here signals it.
  let foreign: LiveForeignProcess;
  beforeAll(async () => {
    foreign = await spawnLiveForeignProcess();
  });
  afterAll(async () => {
    await foreign?.stop();
  });
  const outdatedHolder = (heartbeatAt: Date) => ({ pid: foreign.pid, startedAt: now.toISOString(), heartbeatAt: heartbeatAt.toISOString() });

  it("probes once for two consecutive ensures against an outdated holder, then again after the cooldown", async () => {
    const { homeDir, scope, pidPath } = fixture();
    const probeBackend = vi.fn(async () => false);
    const spawnDaemon = vi.fn();
    const terminateDaemon = vi.fn();
    const ensure = (when: Date) => {
      writeHolder(pidPath, outdatedHolder(when));
      return ensureSyncDaemon({ surface: "codex", scope, homeDir, now: when, probeBackend, spawnDaemon, terminateDaemon });
    };

    const first = await ensure(now);
    const second = await ensure(at(1_000));
    expect(first).toEqual({ registered: true, daemonLive: true, spawned: false, skippedReason: "backend-unreachable" });
    expect(second).toEqual(first);
    expect(probeBackend).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(syncDaemonReplacementStampPath(homeDir), "utf8"))).toMatchObject({
      lastBackendUnreachableAt: now.toISOString()
    });

    // Still inside the window one millisecond before it ends; probed again once it has passed.
    await ensure(at(DEFAULT_SYNC_DAEMON_BACKEND_COOLDOWN_MS - 1));
    expect(probeBackend).toHaveBeenCalledOnce();
    await ensure(at(DEFAULT_SYNC_DAEMON_BACKEND_COOLDOWN_MS));
    expect(probeBackend).toHaveBeenCalledTimes(2);
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(terminateDaemon).not.toHaveBeenCalled();
  });

  it("replaces the outdated holder once the backend answers again, which clears the marker", async () => {
    const { homeDir, scope, pidPath } = fixture();
    const reachable = { value: false };
    const probeBackend = vi.fn(async () => reachable.value);
    const spawnDaemon = vi.fn();
    const terminateDaemon = vi.fn();
    writeHolder(pidPath, outdatedHolder(now));
    await ensureSyncDaemon({ surface: "codex", scope, homeDir, now, probeBackend, spawnDaemon, terminateDaemon });

    reachable.value = true;
    const later = at(DEFAULT_SYNC_DAEMON_BACKEND_COOLDOWN_MS + 1);
    writeHolder(pidPath, outdatedHolder(later));
    const result = await ensureSyncDaemon({ surface: "codex", scope, homeDir, now: later, probeBackend, spawnDaemon, terminateDaemon });
    expect(result).toEqual({ registered: true, daemonLive: false, spawned: true, replacedOutdated: true });
    expect(terminateDaemon).toHaveBeenCalledWith(foreign.pid);
    expect(spawnDaemon).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(syncDaemonReplacementStampPath(homeDir), "utf8"))).not.toHaveProperty("lastBackendUnreachableAt");
  });

  it("probes once for two consecutive ensures against a push-wedged holder", async () => {
    const { homeDir, scope, pidPath } = fixture();
    mkdirSync(scope.cacheDir, { recursive: true });
    appendOutboxRecord(scope.cacheDir, "appendReceipt", [{ id: "pending-hook-event" }]);
    const probeBackend = vi.fn(async () => false);
    const terminateDaemon = vi.fn();
    const spawnDaemon = vi.fn();
    const ensure = (when: Date) => {
      writeHolder(pidPath, {
        pid: process.pid,
        startedAt: new Date(when.getTime() - 5 * 60 * 60_000).toISOString(),
        heartbeatAt: when.toISOString(),
        lastSuccessfulPushAt: new Date(when.getTime() - DEFAULT_DAEMON_PUSH_WEDGE_MS - 60_000).toISOString()
      });
      return ensureSyncDaemon({ surface: "codex", scope, homeDir, now: when, probeBackend, spawnDaemon, terminateDaemon });
    };

    const first = await ensure(now);
    const second = await ensure(at(30_000));
    expect(first).toMatchObject({ registered: true, spawned: false, replacedWedged: false, skippedReason: "backend-unreachable" });
    expect(second).toEqual(first);
    expect(probeBackend).toHaveBeenCalledOnce();
    expect(terminateDaemon).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it("shares the marker with the cold start: a failed cold-start probe also silences the replacement branches", async () => {
    const { homeDir, scope, pidPath } = fixture();
    const probeBackend = vi.fn(async () => false);
    // No daemon: the cold start probes and records the failure.
    await ensureSyncDaemon({ surface: "codex", scope, homeDir, now, probeBackend, spawnDaemon: vi.fn() });
    expect(probeBackend).toHaveBeenCalledOnce();

    writeHolder(pidPath, outdatedHolder(at(5_000)));
    const result = await ensureSyncDaemon({
      surface: "codex", scope, homeDir, now: at(5_000), probeBackend, spawnDaemon: vi.fn(), terminateDaemon: vi.fn()
    });
    expect(result.skippedReason).toBe("backend-unreachable");
    expect(probeBackend).toHaveBeenCalledOnce();
  });
});
