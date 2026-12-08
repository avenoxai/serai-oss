import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireDaemonLock,
  createDemoDataset,
  InMemoryHubStore,
  readDaemonPidRecord,
  refreshDaemonHeartbeat,
  releaseDaemonLock,
  staleLockClaimPath,
  SYNC_DAEMON_BUILD_HANDOVER_SDK_IMPACT,
  SYNC_DAEMON_MIRROR_PROTOCOL,
  type SyncScope
} from "@serai/core";
import { daemonLogPath, daemonPidfilePath } from "../src/agent-config.js";
import { runSyncDaemon, type RealtimeClientLike, type SyncDaemonController, type SyncDaemonStore } from "../src/sync-daemon.js";
import { computeSyncDaemonBuildStamp } from "../src/sync-daemon-build.js";
import { linkDirectory } from "./helpers/fixture-links.js";
import {
  describeSyncDaemonSuccessorRefusal,
  ensureSyncDaemon,
  respawnSyncDaemonAfterBuildChange,
  restartSyncDaemonAfterUpdate,
  SYNC_DAEMON_SPAWN_LIMIT,
  SYNC_DAEMON_SPAWN_WINDOW_MS,
  syncDaemonReplacementStampPath,
  syncDaemonSuccessorSpawnRefusal
} from "../src/sync-daemon-ensure.js";

/**
 * LOAD-REGRESSION-0925 review F4. A sync daemon keeps the code it booted with for days, so when a
 * hook starts depending on a new drain-side contract (the observed-closeout session-row sidecar)
 * every mirror Stop reads incomplete until something restarts it. Three paths close that window:
 * the ensure path replaces a live daemon older than the mirror protocol, a daemon hands over by
 * itself once the installed build changes, and `hub update` restarts a live one.
 *
 * The parent process stands in for a live foreign daemon. Unlike PID 1, it is a
 * portable live-process sentinel on Windows as well as POSIX (`kill(ppid, 0)` succeeds).
 * It is only ever handed to the injected `terminateDaemon` seam, never signalled.
 */

const FOREIGN_PID = process.ppid;
const now = new Date("2026-09-25T09:00:00.000Z");
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture(): { homeDir: string; scope: SyncScope; pidPath: string } {
  const homeDir = mkdtempSync(join(tmpdir(), "serai-daemon-handover-"));
  homes.push(homeDir);
  return {
    homeDir,
    scope: { cacheDir: join(homeDir, "repo", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" },
    pidPath: daemonPidfilePath(homeDir)
  };
}

function writeHolder(pidPath: string, record: Record<string, unknown>): void {
  mkdirSync(join(pidPath, ".."), { recursive: true });
  writeFileSync(pidPath, JSON.stringify({ startedAt: now.toISOString(), heartbeatAt: now.toISOString(), ...record }));
}

describe("the daemon pidfile carries the mirror protocol", () => {
  it("stamps the protocol and the boot build at acquisition, and keeps both across heartbeats", () => {
    const { pidPath } = fixture();
    const handle = acquireDaemonLock(pidPath, now, { build: "build-a" });
    expect(handle).toBeDefined();
    try {
      expect(readDaemonPidRecord(pidPath)).toMatchObject({ mirrorProtocol: SYNC_DAEMON_MIRROR_PROTOCOL, build: "build-a" });
      expect(refreshDaemonHeartbeat(pidPath, handle!.startedAt, new Date(now.getTime() + 30_000))).toBe("written");
      expect(readDaemonPidRecord(pidPath)).toMatchObject({ mirrorProtocol: SYNC_DAEMON_MIRROR_PROTOCOL, build: "build-a" });
    } finally {
      releaseDaemonLock(pidPath, handle!.startedAt);
    }
  });
});

describe("ensureSyncDaemon replaces a daemon older than the mirror protocol", () => {
  it("replaces a live foreign holder whose pidfile predates the protocol", async () => {
    const { homeDir, scope, pidPath } = fixture();
    writeHolder(pidPath, { pid: FOREIGN_PID });
    const terminateDaemon = vi.fn();
    const spawnDaemon = vi.fn();
    const probeBackend = vi.fn(async () => true);

    const result = await ensureSyncDaemon({ surface: "claude-code", scope, homeDir, now, terminateDaemon, spawnDaemon, probeBackend });

    expect(result).toEqual({ registered: true, daemonLive: false, spawned: true, replacedOutdated: true });
    expect(terminateDaemon).toHaveBeenCalledWith(FOREIGN_PID);
    expect(spawnDaemon).toHaveBeenCalledOnce();
    expect(existsSync(pidPath)).toBe(false);
  });

  it("leaves a holder on the current protocol alone, without a backend probe", async () => {
    const { homeDir, scope, pidPath } = fixture();
    writeHolder(pidPath, { pid: FOREIGN_PID, mirrorProtocol: SYNC_DAEMON_MIRROR_PROTOCOL });
    const terminateDaemon = vi.fn();
    const probeBackend = vi.fn(async () => true);

    const result = await ensureSyncDaemon({ surface: "claude-code", scope, homeDir, now, terminateDaemon, spawnDaemon: vi.fn(), probeBackend });

    expect(result).toEqual({ registered: true, daemonLive: true, spawned: false });
    expect(terminateDaemon).not.toHaveBeenCalled();
    expect(probeBackend).not.toHaveBeenCalled();
  });

  it("never replaces this process", async () => {
    const { homeDir, scope, pidPath } = fixture();
    writeHolder(pidPath, { pid: process.pid });
    const terminateDaemon = vi.fn();

    await ensureSyncDaemon({ surface: "claude-code", scope, homeDir, now, terminateDaemon, spawnDaemon: vi.fn(), probeBackend: vi.fn(async () => true) });

    expect(terminateDaemon).not.toHaveBeenCalled();
  });

  it("keeps an outdated holder when the backend is unreachable", async () => {
    const { homeDir, scope, pidPath } = fixture();
    writeHolder(pidPath, { pid: FOREIGN_PID });
    const terminateDaemon = vi.fn();

    const result = await ensureSyncDaemon({
      surface: "claude-code", scope, homeDir, now, terminateDaemon, spawnDaemon: vi.fn(), probeBackend: vi.fn(async () => false)
    });

    expect(result.skippedReason).toBe("backend-unreachable");
    expect(terminateDaemon).not.toHaveBeenCalled();
    expect(readDaemonPidRecord(pidPath)?.pid).toBe(FOREIGN_PID);
  });

  it("does not probe the backend again while the replacement cooldown runs", async () => {
    const { homeDir, scope, pidPath } = fixture();
    writeHolder(pidPath, { pid: FOREIGN_PID });
    const probeBackend = vi.fn(async () => true);
    const spawnDaemon = vi.fn();
    await ensureSyncDaemon({ surface: "claude-code", scope, homeDir, now, terminateDaemon: vi.fn(), spawnDaemon, probeBackend });

    // The old daemon survived its signal and still holds a fresh pidfile.
    writeHolder(pidPath, { pid: FOREIGN_PID });
    const later = new Date(now.getTime() + 60_000);
    const result = await ensureSyncDaemon({ surface: "claude-code", scope, homeDir, now: later, terminateDaemon: vi.fn(), spawnDaemon, probeBackend });

    expect(probeBackend).toHaveBeenCalledOnce();
    expect(spawnDaemon).toHaveBeenCalledOnce();
    expect(result.replacedOutdated).toBeUndefined();
  });
});

describe("an outdated-daemon replacement never kills a daemon that took the pidfile during the probe (delta review D1)", () => {
  // The reviewer's probe P5: the backend probe awaits, and `hub update`, a self-handover or a cold
  // start can install a new daemon meanwhile. Only the exact holder judged outdated may be killed.
  it.each([
    ["a current-protocol daemon", { mirrorProtocol: SYNC_DAEMON_MIRROR_PROTOCOL, build: "fresh" }],
    ["another pre-protocol daemon", {}]
  ] as const)("leaves %s that started during the probe running", async (_label, successor) => {
    const { homeDir, scope, pidPath } = fixture();
    writeHolder(pidPath, { pid: FOREIGN_PID });
    const terminateDaemon = vi.fn();
    const spawnDaemon = vi.fn();
    const probeBackend = vi.fn(async () => {
      writeHolder(pidPath, { pid: process.ppid, startedAt: new Date(now.getTime() + 500).toISOString(), ...successor });
      return true;
    });

    const result = await ensureSyncDaemon({ surface: "claude-code", scope, homeDir, now, terminateDaemon, spawnDaemon, probeBackend });

    expect(result).toMatchObject({ spawned: false, skippedReason: "raced" });
    expect(result.replacedOutdated).toBeUndefined();
    expect(terminateDaemon).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(readDaemonPidRecord(pidPath)?.pid).toBe(process.ppid);
  });

  it("does not arm the replacement cooldown when it declines", async () => {
    const { homeDir, scope, pidPath } = fixture();
    writeHolder(pidPath, { pid: FOREIGN_PID });
    await ensureSyncDaemon({
      surface: "claude-code", scope, homeDir, now, terminateDaemon: vi.fn(), spawnDaemon: vi.fn(),
      probeBackend: vi.fn(async () => {
        writeHolder(pidPath, { pid: process.ppid, mirrorProtocol: SYNC_DAEMON_MIRROR_PROTOCOL });
        return true;
      })
    });

    // A genuinely outdated holder a minute later is still replaced: the declined race left no stamp.
    writeHolder(pidPath, { pid: FOREIGN_PID });
    const terminateDaemon = vi.fn();
    const result = await ensureSyncDaemon({
      surface: "claude-code", scope, homeDir, now: new Date(now.getTime() + 60_000), terminateDaemon, spawnDaemon: vi.fn(),
      probeBackend: vi.fn(async () => true)
    });
    expect(result.replacedOutdated).toBe(true);
    expect(terminateDaemon).toHaveBeenCalledWith(FOREIGN_PID);
  });
});

describe("restartSyncDaemonAfterUpdate", () => {
  it("does nothing when no daemon is running", async () => {
    const { homeDir } = fixture();
    const spawnDaemon = vi.fn();
    expect(await restartSyncDaemonAfterUpdate({ surface: "claude-code", homeDir, now, spawnDaemon, probeBackend: vi.fn(async () => true) }))
      .toEqual({ restarted: false, reason: "not-running" });
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it("leaves a live daemon alone when this process refuses daemon supervision", async () => {
    const { homeDir, pidPath } = fixture();
    writeHolder(pidPath, { pid: FOREIGN_PID });
    const terminateDaemon = vi.fn();
    const probeBackend = vi.fn(async () => true);
    expect(await restartSyncDaemonAfterUpdate({
      surface: "claude-code", homeDir, now, env: { SERAI_SYNC_DAEMON: "0" }, terminateDaemon, spawnDaemon: vi.fn(), probeBackend
    })).toEqual({ restarted: false, reason: "unsupervised" });
    expect(terminateDaemon).not.toHaveBeenCalled();
    expect(probeBackend).not.toHaveBeenCalled();
  });

  it.each([
    ["a current-protocol daemon on another build", { mirrorProtocol: SYNC_DAEMON_MIRROR_PROTOCOL, build: "build-old" }, "build-new"],
    ["a pre-protocol daemon, even without a stamp to compare", {}, undefined]
  ] as const)("restarts %s", async (_label, holder, currentBuild) => {
    const { homeDir, pidPath } = fixture();
    writeHolder(pidPath, { pid: FOREIGN_PID, ...holder });
    const terminateDaemon = vi.fn();
    const spawnDaemon = vi.fn();

    const result = await restartSyncDaemonAfterUpdate({
      surface: "claude-code", homeDir, now, currentBuild, terminateDaemon, spawnDaemon, probeBackend: vi.fn(async () => true)
    });

    expect(result).toEqual({ restarted: true, reason: "restarted" });
    expect(terminateDaemon).toHaveBeenCalledWith(FOREIGN_PID);
    expect(spawnDaemon).toHaveBeenCalledOnce();
  });

  // Delta review D2: `hub update` rewrites wiring, not dist, so the daemon usually runs this code.
  it.each([
    ["already runs the installed build", "build-a"],
    ["is on the current protocol and no stamp could be computed", undefined]
  ] as const)("keeps a live daemon that %s, without a backend probe", async (_label, currentBuild) => {
    const { homeDir, pidPath } = fixture();
    writeHolder(pidPath, { pid: FOREIGN_PID, mirrorProtocol: SYNC_DAEMON_MIRROR_PROTOCOL, build: "build-a" });
    const terminateDaemon = vi.fn();
    const probeBackend = vi.fn(async () => true);

    const result = await restartSyncDaemonAfterUpdate({
      surface: "claude-code", homeDir, now, currentBuild, terminateDaemon, spawnDaemon: vi.fn(), probeBackend
    });

    expect(result).toEqual({ restarted: false, reason: "unchanged" });
    expect(terminateDaemon).not.toHaveBeenCalled();
    expect(probeBackend).not.toHaveBeenCalled();
  });

  it("never kills a daemon that took the pidfile during the probe (delta review D1)", async () => {
    const { homeDir, pidPath } = fixture();
    writeHolder(pidPath, { pid: FOREIGN_PID, mirrorProtocol: SYNC_DAEMON_MIRROR_PROTOCOL, build: "build-old" });
    const terminateDaemon = vi.fn();
    const spawnDaemon = vi.fn();

    const result = await restartSyncDaemonAfterUpdate({
      surface: "claude-code", homeDir, now, currentBuild: "build-new", terminateDaemon, spawnDaemon,
      probeBackend: vi.fn(async () => {
        writeHolder(pidPath, { pid: process.ppid, mirrorProtocol: SYNC_DAEMON_MIRROR_PROTOCOL, build: "build-new" });
        return true;
      })
    });

    expect(result).toEqual({ restarted: false, reason: "raced" });
    expect(terminateDaemon).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(readDaemonPidRecord(pidPath)?.pid).toBe(process.ppid);
  });

  it.each([
    ["this process holds the pidfile", process.pid, true, "self"],
    ["the backend is unreachable", FOREIGN_PID, false, "backend-unreachable"]
  ] as const)("does not restart when %s", async (_label, pid, reachable, reason) => {
    const { homeDir, pidPath } = fixture();
    writeHolder(pidPath, { pid });
    const terminateDaemon = vi.fn();
    const result = await restartSyncDaemonAfterUpdate({
      surface: "claude-code", homeDir, now, terminateDaemon, spawnDaemon: vi.fn(), probeBackend: vi.fn(async () => reachable)
    });
    expect(result).toEqual({ restarted: false, reason });
    expect(terminateDaemon).not.toHaveBeenCalled();
  });
});

describe("runSyncDaemon hands over once the installed build changes", () => {
  let signalListenersBefore: { SIGINT: Set<unknown>; SIGTERM: Set<unknown> };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    signalListenersBefore = { SIGINT: new Set(process.listeners("SIGINT")), SIGTERM: new Set(process.listeners("SIGTERM")) };
  });
  afterEach(() => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      for (const listener of process.listeners(signal)) {
        if (!signalListenersBefore[signal].has(listener)) process.removeListener(signal, listener as (...args: unknown[]) => void);
      }
    }
    vi.useRealTimers();
  });

  function harness(stamps: { value: string | undefined }, options: {
    homeDir?: string;
    respawnAfterBuildChange?: () => boolean | void;
  } = {}) {
    const homeDir = options.homeDir ?? fixture().homeDir;
    let monotonic = 0;
    const controller: SyncDaemonController = {
      acquire: vi.fn(() => true),
      cycle: vi.fn(async () => ({ scopes: 1, idleExit: false, takenOver: false })),
      heartbeat: vi.fn(() => "written" as const),
      workspaceIds: vi.fn(() => ["ws_demo"]),
      release: vi.fn()
    };
    const channel = { on: vi.fn(() => channel), subscribe: vi.fn((callback?: (status: string) => void) => { callback?.("SUBSCRIBED"); return channel; }) };
    const realtimeClient: RealtimeClientLike = { channel: vi.fn(() => channel), removeChannel: vi.fn() } as unknown as RealtimeClientLike;
    const respawnAfterBuildChange = vi.fn(options.respawnAfterBuildChange ?? (() => undefined));
    // Never let the handover's force-exit fallback reach the real process.exit.
    const onForceExit = vi.fn();
    const daemon = runSyncDaemon({
      homeDir,
      ttlMs: 1_000,
      store: new InMemoryHubStore(createDemoDataset()) as unknown as SyncDaemonStore,
      realtimeClient,
      createController: () => controller,
      skillWatch: false,
      buildStamp: () => stamps.value,
      buildChangeSettleMs: 5_000,
      respawnAfterBuildChange,
      onForceExit,
      monotonicNowMs: () => monotonic
    });
    return {
      daemon,
      homeDir,
      controller,
      respawnAfterBuildChange,
      onForceExit,
      log: () => existsSync(daemonLogPath(homeDir)) ? readFileSync(daemonLogPath(homeDir), "utf8") : "",
      async advance(ms: number) {
        monotonic += ms;
        await vi.advanceTimersByTimeAsync(ms);
      }
    };
  }

  it("keeps running on an unchanged build, then hands over once a new one has settled", async () => {
    const stamps = { value: "build-a" as string | undefined };
    const run = harness(stamps);
    await run.advance(3_000);
    expect(run.respawnAfterBuildChange).not.toHaveBeenCalled();

    stamps.value = "build-b";
    await run.advance(1_000);
    expect(run.respawnAfterBuildChange).not.toHaveBeenCalled();
    await run.advance(6_000);

    await expect(run.daemon).resolves.toEqual({ started: true, reason: "build-changed" });
    expect(run.respawnAfterBuildChange).toHaveBeenCalledOnce();
    expect(run.controller.release).toHaveBeenCalled();
  });

  it("does not hand over for a change that reverts inside the settle window, or a stamp it cannot read", async () => {
    const stamps = { value: "build-a" as string | undefined };
    const run = harness(stamps);
    stamps.value = "build-b";
    await run.advance(2_000);
    stamps.value = "build-a";
    await run.advance(8_000);
    stamps.value = undefined;
    await run.advance(8_000);
    expect(run.respawnAfterBuildChange).not.toHaveBeenCalled();
    expect(run.controller.release).not.toHaveBeenCalled();

    // Stop the daemon the ordinary way so the test leaves nothing running.
    process.emit("SIGTERM");
    await expect(run.daemon).resolves.toEqual({ started: true });
  });

  // LOADREG-D3: stop() used to run first and the spawn's refusal was ignored, so a full spawn window
  // left the host with no daemon for up to a minute.
  it("stays on the old build while the spawn window would refuse its successor, then hands over once it rolls", async () => {
    const { homeDir } = fixture();
    const stampPath = syncDaemonReplacementStampPath(homeDir);
    mkdirSync(join(stampPath, ".."), { recursive: true });
    const recent = Array.from({ length: SYNC_DAEMON_SPAWN_LIMIT }, (_unused, index) => new Date(now.getTime() - index * 1_000).toISOString());
    writeFileSync(stampPath, JSON.stringify({ spawnTimestamps: recent }));
    const stamps = { value: "build-a" as string | undefined };
    const run = harness(stamps, { homeDir });

    // The harness moves its monotonic clock once per advance: note the change, then let it settle.
    stamps.value = "build-b";
    await run.advance(1_000);
    await run.advance(6_000);
    await run.advance(1_000);
    expect(run.respawnAfterBuildChange).not.toHaveBeenCalled();
    expect(run.controller.release).not.toHaveBeenCalled();
    expect(run.log()).toContain(
      `installed build changed (build-a -> build-b); successor spawn would be refused (spawn window: ${SYNC_DAEMON_SPAWN_LIMIT} spawns in ${SYNC_DAEMON_SPAWN_WINDOW_MS}ms); staying on the old build until the next cycle`
    );
    expect(run.log()).not.toContain("handing over");

    // The window rolls 60 s after the newest recorded spawn; the next settled cycle hands over.
    await run.advance(SYNC_DAEMON_SPAWN_WINDOW_MS);
    await expect(run.daemon).resolves.toEqual({ started: true, reason: "build-changed" });
    expect(run.respawnAfterBuildChange).toHaveBeenCalledOnce();
    expect(run.log()).toContain("installed build changed (build-a -> build-b); handing over to a successor on the new code");
  });

  it("names a successor spawn that is still refused after stop()", async () => {
    const stamps = { value: "build-a" as string | undefined };
    const run = harness(stamps, { respawnAfterBuildChange: () => false });
    stamps.value = "build-b";
    await run.advance(1_000);
    await run.advance(6_000);
    await expect(run.daemon).resolves.toEqual({ started: true, reason: "build-changed-no-successor" });
    expect(run.respawnAfterBuildChange).toHaveBeenCalledOnce();
    expect(run.log()).toContain("successor spawn refused (spawn window/lock); a supervising hook respawns the daemon");
  });

  // LOADREG-D4: a hand-started daemon in a throwaway bench HOME respawned there on every build change.
  it("stops without spawning a successor when its HOME refuses daemon supervision", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "serai-bench-home-"));
    homes.push(homeDir);
    const stamps = { value: "build-a" as string | undefined };
    const run = harness(stamps, { homeDir });
    stamps.value = "build-b";
    await run.advance(1_000);
    await run.advance(6_000);
    await expect(run.daemon).resolves.toEqual({ started: true, reason: "build-changed-unsupervised" });
    expect(run.respawnAfterBuildChange).not.toHaveBeenCalled();
    expect(run.controller.release).toHaveBeenCalled();
    expect(run.log()).toContain(
      "installed build changed (build-a -> build-b); stopping without a successor (daemon supervision refused: bench-home)"
    );
    expect(existsSync(syncDaemonReplacementStampPath(homeDir))).toBe(false);
  });
});

// B-SYNC-watchdog-respawn: the cycle watchdog reuses this contained spawner as its default
// successor spawn, so a daemon whose every successor hangs again cannot spawn without bound.
describe("respawnSyncDaemonAfterBuildChange stays inside the shared spawn window", () => {
  it("refuses the spawn after the window's limit, spawning nothing, and spawns again once it rolls", () => {
    const { homeDir } = fixture();
    const spawnDaemon = vi.fn();
    const at = (offsetMs: number) => new Date(now.getTime() + offsetMs);

    const accepted = Array.from({ length: SYNC_DAEMON_SPAWN_LIMIT }, (_unused, index) =>
      respawnSyncDaemonAfterBuildChange({ surface: "codex", homeDir, now: at(index * 1_000), spawnDaemon }));
    expect(accepted).toEqual(Array.from({ length: SYNC_DAEMON_SPAWN_LIMIT }, () => true));
    expect(spawnDaemon).toHaveBeenCalledTimes(SYNC_DAEMON_SPAWN_LIMIT);

    expect(respawnSyncDaemonAfterBuildChange({
      surface: "codex", homeDir, now: at(SYNC_DAEMON_SPAWN_LIMIT * 1_000), spawnDaemon
    })).toBe(false);
    expect(spawnDaemon).toHaveBeenCalledTimes(SYNC_DAEMON_SPAWN_LIMIT);

    expect(respawnSyncDaemonAfterBuildChange({
      surface: "codex", homeDir, now: at(SYNC_DAEMON_SPAWN_WINDOW_MS + 1_000), spawnDaemon
    })).toBe(true);
    expect(spawnDaemon).toHaveBeenCalledTimes(SYNC_DAEMON_SPAWN_LIMIT + 1);
    expect(spawnDaemon).toHaveBeenLastCalledWith("codex", homeDir);
  });
});

// LOADREG-D3/D4: the dry check a daemon runs before it hands over, and the supervision refusal the
// contained successor spawn itself now honours.
describe("syncDaemonSuccessorSpawnRefusal / respawnSyncDaemonAfterBuildChange refusals", () => {
  const at = (offsetMs: number) => new Date(now.getTime() + offsetMs);

  function benchHome(): string {
    const homeDir = mkdtempSync(join(tmpdir(), "serai-bench-home-"));
    homes.push(homeDir);
    return homeDir;
  }

  it("answers undefined when a successor would spawn, and writes nothing", () => {
    const { homeDir } = fixture();
    expect(syncDaemonSuccessorSpawnRefusal({ homeDir, now, env: {} })).toBeUndefined();
    expect(existsSync(syncDaemonReplacementStampPath(homeDir))).toBe(false);
    expect(existsSync(`${syncDaemonReplacementStampPath(homeDir)}.lock`)).toBe(false);
  });

  it("reports the spawn limit exactly when the contained spawn would refuse it", () => {
    const { homeDir } = fixture();
    const spawnDaemon = vi.fn();
    for (let index = 0; index < SYNC_DAEMON_SPAWN_LIMIT; index += 1) {
      expect(syncDaemonSuccessorSpawnRefusal({ homeDir, now: at(index * 1_000), env: {} })).toBeUndefined();
      expect(respawnSyncDaemonAfterBuildChange({ surface: "codex", homeDir, now: at(index * 1_000), env: {}, spawnDaemon })).toBe(true);
    }
    const full = at(SYNC_DAEMON_SPAWN_LIMIT * 1_000);
    expect(syncDaemonSuccessorSpawnRefusal({ homeDir, now: full, env: {} })).toEqual({ kind: "spawn-limit" });
    expect(respawnSyncDaemonAfterBuildChange({ surface: "codex", homeDir, now: full, env: {}, spawnDaemon })).toBe(false);
    expect(describeSyncDaemonSuccessorRefusal({ kind: "spawn-limit" }))
      .toBe(`spawn window: ${SYNC_DAEMON_SPAWN_LIMIT} spawns in ${SYNC_DAEMON_SPAWN_WINDOW_MS}ms`);
    // The window rolls for the dry check exactly as it does for the spawn.
    expect(syncDaemonSuccessorSpawnRefusal({ homeDir, now: at(SYNC_DAEMON_SPAWN_WINDOW_MS + 1_000), env: {} })).toBeUndefined();
    expect(spawnDaemon).toHaveBeenCalledTimes(SYNC_DAEMON_SPAWN_LIMIT);
  });

  it("reports a live spawn-stamp lock as busy and leaves that lock in place", () => {
    const { homeDir } = fixture();
    const lockPath = `${syncDaemonReplacementStampPath(homeDir)}.lock`;
    mkdirSync(join(lockPath, ".."), { recursive: true });
    writeFileSync(lockPath, "");
    utimesSync(lockPath, now, now);
    expect(syncDaemonSuccessorSpawnRefusal({ homeDir, now: at(1_000), env: {} })).toEqual({ kind: "stamp-lock-busy" });
    expect(existsSync(lockPath)).toBe(true);
    expect(describeSyncDaemonSuccessorRefusal({ kind: "stamp-lock-busy" })).toBe("spawn stamp lock busy");
  });

  // A lock left by a hook that died is older than the spawn window for every later hook at once.
  // Each used to remove the path and take the lock, so the second removed the lock the first had
  // just taken and both spent the same spawn window.
  function plantStaleStampLock(homeDir: string): string {
    const lockPath = `${syncDaemonReplacementStampPath(homeDir)}.lock`;
    mkdirSync(join(lockPath, ".."), { recursive: true });
    writeFileSync(lockPath, "");
    const old = at(-SYNC_DAEMON_SPAWN_WINDOW_MS);
    utimesSync(lockPath, old, old);
    return lockPath;
  }

  it("takes over a spawn-stamp lock exactly as old as the spawn window, leaving no lock or claim behind", () => {
    const { homeDir } = fixture();
    const lockPath = plantStaleStampLock(homeDir);
    expect(syncDaemonSuccessorSpawnRefusal({ homeDir, now, env: {} })).toBeUndefined();
    expect(existsSync(lockPath)).toBe(false);
    expect(readdirSync(join(lockPath, "..")).filter((name) => name.includes(".reclaim-"))).toEqual([]);
  });

  it("does not remove a stale spawn-stamp lock that another process is already taking over", () => {
    const { homeDir } = fixture();
    const lockPath = plantStaleStampLock(homeDir);
    const identity = statSync(lockPath, { bigint: true });
    const otherReclaimersClaim = staleLockClaimPath(lockPath, identity);
    linkSync(lockPath, otherReclaimersClaim);

    expect(syncDaemonSuccessorSpawnRefusal({ homeDir, now, env: {} })).toEqual({ kind: "stamp-lock-busy" });

    const after = statSync(lockPath, { bigint: true });
    expect([after.dev, after.ino]).toEqual([identity.dev, identity.ino]);
  });

  it.each([
    ["bench-home", () => benchHome(), {} as NodeJS.ProcessEnv],
    ["env-opt-out", () => fixture().homeDir, { SERAI_SYNC_DAEMON: "0" } as NodeJS.ProcessEnv],
    ["store-path", () => fixture().homeDir, { SERAI_STORE_PATH: "/tmp/serai-store.jsonl" } as NodeJS.ProcessEnv]
  ] as const)("refuses an unsupervised (%s) successor in the dry check and in the spawn itself", (reason, home, env) => {
    const homeDir = home();
    const spawnDaemon = vi.fn();
    expect(syncDaemonSuccessorSpawnRefusal({ homeDir, now, env })).toEqual({ kind: "unsupervised", reason });
    expect(respawnSyncDaemonAfterBuildChange({ surface: "codex", homeDir, now, env, spawnDaemon })).toBe(false);
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(existsSync(syncDaemonReplacementStampPath(homeDir))).toBe(false);
    expect(describeSyncDaemonSuccessorRefusal({ kind: "unsupervised", reason })).toBe(`daemon supervision refused: ${reason}`);
  });

  it("lets an explicit SERAI_SYNC_DAEMON=1 supervise even from a bench home", () => {
    const homeDir = benchHome();
    const spawnDaemon = vi.fn();
    expect(syncDaemonSuccessorSpawnRefusal({ homeDir, now, env: { SERAI_SYNC_DAEMON: "1" } })).toBeUndefined();
    expect(respawnSyncDaemonAfterBuildChange({ surface: "codex", homeDir, now, env: { SERAI_SYNC_DAEMON: "1" }, spawnDaemon })).toBe(true);
    expect(spawnDaemon).toHaveBeenCalledOnce();
  });
});

describe("computeSyncDaemonBuildStamp (delta review D5: runtime content, not git state)", () => {
  function checkout(): { repo: string; cli: string; core: string; stamp: () => string | undefined } {
    const repo = mkdtempSync(join(tmpdir(), "serai-build-stamp-"));
    homes.push(repo);
    const cli = join(repo, "apps", "cli");
    const core = join(repo, "packages", "core");
    for (const dir of [join(cli, "dist"), join(cli, "src"), join(core, "dist"), join(core, "src"), join(repo, "docs"), join(cli, "node_modules", "@serai")]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(cli, "package.json"), "{\"name\":\"@serai/cli\"}");
    writeFileSync(join(cli, "dist", "index.js"), "export const cli = 1;\n");
    writeFileSync(join(cli, "src", "index.ts"), "export const cli = 1;\n");
    writeFileSync(join(core, "package.json"), "{\"name\":\"@serai/core\"}");
    writeFileSync(join(core, "dist", "index.js"), "export const core = 1;\n");
    writeFileSync(join(core, "src", "index.ts"), "export const core = 1;\n");
    linkDirectory(core, join(cli, "node_modules", "@serai", "core"));
    mkdirSync(join(repo, ".git", "refs", "heads"), { recursive: true });
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(repo, ".git", "refs", "heads", "main"), `${"a".repeat(40)}\n`);
    const cache = new Map();
    return { repo, cli, core, stamp: () => computeSyncDaemonBuildStamp(cli, { cache }) };
  }

  it("does not move for a docs-only or backlog commit, or a byte-identical rebuild", () => {
    const { repo, cli, stamp } = checkout();
    const first = stamp();
    expect(first).toMatch(/^[0-9a-f]{16}$/);

    writeFileSync(join(repo, ".git", "refs", "heads", "main"), `${"b".repeat(40)}\n`);
    writeFileSync(join(repo, "docs", "ARCHITECTURE.md"), "# moved\n");
    expect(stamp()).toBe(first);

    const later = new Date(Date.now() + 120_000);
    writeFileSync(join(cli, "dist", "index.js"), "export const cli = 1;\n");
    utimesSync(join(cli, "dist", "index.js"), later, later);
    expect(stamp()).toBe(first);
  });

  it.each([
    ["the CLI's built entry", (paths: { cli: string; core: string }) => join(paths.cli, "dist", "index.js")],
    ["a nested built CLI module", (paths: { cli: string; core: string }) => join(paths.cli, "dist", "handlers", "sync.js")],
    ["the core build the CLI resolves", (paths: { cli: string; core: string }) => join(paths.core, "dist", "store", "mirror.js")],
    ["the CLI source the dev launcher runs through tsx", (paths: { cli: string; core: string }) => join(paths.cli, "src", "index.ts")],
    ["the core source", (paths: { cli: string; core: string }) => join(paths.core, "src", "store", "mirror.ts")],
    ["a package manifest", (paths: { cli: string; core: string }) => join(paths.core, "package.json")]
  ])("moves when %s changes", (_label, target) => {
    const paths = checkout();
    const first = paths.stamp();
    const file = target(paths);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "export const changed = true;\n");
    expect(paths.stamp()).not.toBe(first);
  });

  it("ignores source maps and declaration files", () => {
    const { cli, core, stamp } = checkout();
    const first = stamp();
    writeFileSync(join(cli, "dist", "index.js.map"), "{}");
    writeFileSync(join(cli, "dist", "index.d.ts"), "export {};\n");
    writeFileSync(join(core, "src", "types.d.ts"), "export {};\n");
    expect(stamp()).toBe(first);
  });

  it("masks the build commit the CLI bundle bakes in, but not the bundle's code", () => {
    const { cli, stamp } = checkout();
    const bundle = join(cli, "dist", "hub-cli.bundle.mjs");
    writeFileSync(bundle, `const a=1;case"commit":return"SERAI_HUB_CLI_BUNDLE_COMMIT:${"1".repeat(40)}";\n`);
    const first = stamp();
    writeFileSync(bundle, `const a=1;case"commit":return"SERAI_HUB_CLI_BUNDLE_COMMIT:${"2".repeat(40)}";\n`);
    expect(stamp()).toBe(first);
    writeFileSync(bundle, `const a=2;case"commit":return"SERAI_HUB_CLI_BUNDLE_COMMIT:${"2".repeat(40)}";\n`);
    expect(stamp()).not.toBe(first);
  });

  it("invalidates its digest memo after a same-inode, same-size, same-mtime rewrite", () => {
    const { cli, stamp } = checkout();
    const bundle = join(cli, "dist", "hub-cli.bundle.mjs");
    const fixedTime = new Date("2026-10-05T12:34:56.000Z");
    writeFileSync(bundle, "export const runtime = 1;\n");
    utimesSync(bundle, fixedTime, fixedTime);
    const first = stamp();
    const before = statSync(bundle);
    writeFileSync(bundle, "export const runtime = 2;\n");
    utimesSync(bundle, fixedTime, fixedTime);
    const after = statSync(bundle);
    expect({ ino: after.ino, size: after.size, mtimeMs: after.mtimeMs }).toEqual({
      ino: before.ino,
      size: before.size,
      mtimeMs: before.mtimeMs
    });
    expect(stamp()).not.toBe(first);
  });

  it("does not trust a matching digest memo while its inode identity is racily clean", () => {
    const { cli } = checkout();
    const target = join(cli, "dist", "index.js");
    const stat = statSync(target, { bigint: true });
    const signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    const observedMs = Number((stat.ctimeNs > stat.mtimeNs ? stat.ctimeNs : stat.mtimeNs) / 1_000_000n);
    vi.spyOn(Date, "now").mockReturnValue(observedMs);
    const clean = computeSyncDaemonBuildStamp(cli, { cache: new Map() });
    const poisoned = new Map([[target, { signature, digest: "0".repeat(64) }]]);
    expect(computeSyncDaemonBuildStamp(cli, { cache: poisoned })).toBe(clean);
    expect(poisoned.has(target)).toBe(false);
  });

  it("answers undefined when nothing identifying can be read", () => {
    const empty = mkdtempSync(join(tmpdir(), "serai-build-stamp-empty-"));
    homes.push(empty);
    expect(computeSyncDaemonBuildStamp(join(empty, "apps", "cli"), { cache: new Map() })).toBeUndefined();
  });
});

describe("SYNC_DAEMON_BUILD_HANDOVER_SDK_IMPACT", () => {
  it("classifies the daemon protocol and the build handover as runtime-only", () => {
    expect(SYNC_DAEMON_BUILD_HANDOVER_SDK_IMPACT.ownerCapabilities).toEqual(["kernel", "harness"]);
    for (const piece of ["daemonMirrorProtocol", "daemonBuildHandover"] as const) {
      expect(SYNC_DAEMON_BUILD_HANDOVER_SDK_IMPACT[piece].disposition).toBe("runtime-only");
      expect(SYNC_DAEMON_BUILD_HANDOVER_SDK_IMPACT[piece].reason.length).toBeGreaterThan(80);
    }
  });
});
