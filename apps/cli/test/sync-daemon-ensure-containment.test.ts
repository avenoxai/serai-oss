import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  appendOutboxRecord,
  DEFAULT_DAEMON_PUSH_WEDGE_MS,
  readSyncScopeRegistry,
  type SyncScope
} from "@serai/core";
import { daemonPidfilePath, syncScopeRegistryPath } from "../src/agent-config.js";
import {
  ensureSyncDaemon,
  probeSyncDaemonBackendReachable,
  syncDaemonReplacementStampPath
} from "../src/sync-daemon-ensure.js";

describe("ensureSyncDaemon forkbomb containment", () => {
  const baseNow = new Date("2026-07-26T10:00:00.000Z");
  let homeDir: string;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(baseNow);
    homeDir = mkdtempSync(join(tmpdir(), "serai-sync-containment-"));
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(homeDir, { recursive: true, force: true });
  });

  function scopeWithPendingOutbox(): SyncScope {
    const scope: SyncScope = {
      cacheDir: join(homeDir, "repo", ".serai", "cache"),
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    };
    mkdirSync(scope.cacheDir, { recursive: true });
    appendOutboxRecord(scope.cacheDir, "appendReceipt", [{ id: "pending-hook-event" }]);
    return scope;
  }

  function emptyScope(): SyncScope {
    return {
      cacheDir: join(homeDir, "repo", ".serai", "cache"),
      workspaceId: "ws_demo",
      projectId: "proj_serai"
    };
  }

  function writeWedgedPidRecord(now: Date): void {
    const pidPath = daemonPidfilePath(homeDir);
    mkdirSync(dirname(pidPath), { recursive: true });
    writeFileSync(pidPath, JSON.stringify({
      pid: process.pid,
      startedAt: new Date(now.getTime() - 5 * 60 * 60_000).toISOString(),
      heartbeatAt: now.toISOString(),
      lastSuccessfulPushAt: new Date(
        now.getTime() - DEFAULT_DAEMON_PUSH_WEDGE_MS - 60_000
      ).toISOString()
    }));
  }

  it("treats every HTTP response as reachable, including 401", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 401 })) as unknown as typeof fetch;

    await expect(probeSyncDaemonBackendReachable({
      SUPABASE_URL: "https://supabase.example/"
    }, fetchImpl)).resolves.toBe(true);

    expect(fetchImpl).toHaveBeenCalledWith(
      "https://supabase.example/auth/v1/health",
      expect.objectContaining({ method: "GET", signal: expect.any(AbortSignal) })
    );
  });

  it("treats a backend probe timeout as unreachable", async () => {
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) => (
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("timed out", "AbortError")),
          { once: true }
        );
      })
    )) as unknown as typeof fetch;

    const result = probeSyncDaemonBackendReachable({
      NEXT_PUBLIC_SUPABASE_URL: "https://supabase.example"
    }, fetchImpl);
    await vi.advanceTimersByTimeAsync(1_500);

    await expect(result).resolves.toBe(false);
  });

  it("keeps the healthy holder when the backend is unreachable and still registers the scope", async () => {
    const scope = scopeWithPendingOutbox();
    writeWedgedPidRecord(baseNow);
    const terminateDaemon = vi.fn();
    const spawnDaemon = vi.fn();
    const probeBackend = vi.fn(async () => false);

    const result = await ensureSyncDaemon({
      surface: "codex",
      scope,
      homeDir,
      now: baseNow,
      probeBackend,
      terminateDaemon,
      spawnDaemon
    });

    expect(result).toEqual({
      registered: true,
      daemonLive: true,
      spawned: false,
      replacedWedged: false,
      skippedReason: "backend-unreachable"
    });
    expect(probeBackend).toHaveBeenCalledOnce();
    expect(terminateDaemon).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(existsSync(daemonPidfilePath(homeDir))).toBe(true);
    expect(
      readSyncScopeRegistry(syncScopeRegistryPath(homeDir)).scopes.map((entry) => entry.cacheDir)
    ).toContain(scope.cacheDir);
  });

  it("replaces a wedged holder when the backend is reachable and writes the stamp", async () => {
    const scope = scopeWithPendingOutbox();
    writeWedgedPidRecord(baseNow);
    const terminateDaemon = vi.fn();
    const spawnDaemon = vi.fn();

    const result = await ensureSyncDaemon({
      surface: "codex",
      scope,
      homeDir,
      now: baseNow,
      probeBackend: async () => true,
      terminateDaemon,
      spawnDaemon
    });

    expect(result).toEqual({
      registered: true,
      daemonLive: false,
      spawned: true,
      replacedWedged: true
    });
    expect(terminateDaemon).toHaveBeenCalledWith(process.pid);
    expect(spawnDaemon).toHaveBeenCalledOnce();
    expect(existsSync(daemonPidfilePath(homeDir))).toBe(false);
    expect(JSON.parse(readFileSync(syncDaemonReplacementStampPath(homeDir), "utf8"))).toEqual({
      lastWedgeReplacementAt: baseNow.toISOString(),
      spawnTimestamps: [baseNow.toISOString()]
    });
  });

  it("skips a second wedge replacement inside the cooldown", async () => {
    const scope = scopeWithPendingOutbox();
    const terminateDaemon = vi.fn();
    const spawnDaemon = vi.fn();
    const probeBackend = vi.fn(async () => true);
    writeWedgedPidRecord(baseNow);

    await ensureSyncDaemon({
      surface: "codex",
      scope,
      homeDir,
      now: baseNow,
      probeBackend,
      terminateDaemon,
      spawnDaemon
    });

    const secondNow = new Date(baseNow.getTime() + 60_000);
    vi.setSystemTime(secondNow);
    writeWedgedPidRecord(secondNow);
    const result = await ensureSyncDaemon({
      surface: "codex",
      scope,
      homeDir,
      now: secondNow,
      probeBackend,
      terminateDaemon,
      spawnDaemon
    });

    expect(result).toEqual({
      registered: true,
      daemonLive: true,
      spawned: false,
      skippedReason: "cooldown"
    });
    expect(terminateDaemon).toHaveBeenCalledTimes(1);
    expect(spawnDaemon).toHaveBeenCalledTimes(1);
    expect(existsSync(daemonPidfilePath(homeDir))).toBe(true);
  });

  it("blocks the fourth spawn inside the rolling 60-second window", async () => {
    const scope = emptyScope();
    const spawnDaemon = vi.fn();
    const results = [];

    for (let index = 0; index < 4; index += 1) {
      const now = new Date(baseNow.getTime() + index * 1_000);
      vi.setSystemTime(now);
      results.push(await ensureSyncDaemon({
        surface: "codex",
        scope,
        homeDir,
        now,
        spawnDaemon
      }));
    }

    expect(results.slice(0, 3).map((result) => result.spawned)).toEqual([true, true, true]);
    expect(results[3]).toEqual({
      registered: true,
      daemonLive: false,
      spawned: false,
      skippedReason: "cooldown"
    });
    expect(spawnDaemon).toHaveBeenCalledTimes(3);
  });

  it("fails open when the replacement stamp is corrupt", async () => {
    const scope = scopeWithPendingOutbox();
    const stampPath = syncDaemonReplacementStampPath(homeDir);
    mkdirSync(dirname(stampPath), { recursive: true });
    writeFileSync(stampPath, "{ definitely-not-json");
    writeWedgedPidRecord(baseNow);
    const terminateDaemon = vi.fn();
    const spawnDaemon = vi.fn();

    const result = await ensureSyncDaemon({
      surface: "codex",
      scope,
      homeDir,
      now: baseNow,
      probeBackend: async () => true,
      terminateDaemon,
      spawnDaemon
    });

    expect(result.replacedWedged).toBe(true);
    expect(terminateDaemon).toHaveBeenCalledOnce();
    expect(spawnDaemon).toHaveBeenCalledOnce();
    expect(() => JSON.parse(readFileSync(stampPath, "utf8"))).not.toThrow();
  });

  it("keeps the ordinary not-live spawn behavior when below the ceiling", async () => {
    const scope = emptyScope();
    const spawnDaemon = vi.fn();

    const result = await ensureSyncDaemon({
      surface: "codex",
      scope,
      homeDir,
      now: baseNow,
      spawnDaemon
    });

    expect(result).toEqual({ registered: true, daemonLive: false, spawned: true });
    expect(spawnDaemon).toHaveBeenCalledWith("codex", homeDir);
  });
});
