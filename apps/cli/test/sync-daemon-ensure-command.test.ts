import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readSyncScopeRegistry } from "@serai/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCommandHelpPayload } from "../src/cli-help.js";
import { daemonLogPath, daemonPidfilePath, syncScopeRegistryPath } from "../src/agent-config.js";
import { handleSyncDaemonEnsureCommand } from "../src/handlers/sync.js";
import { ensureSyncDaemon, syncDaemonReplacementStampPath } from "../src/sync-daemon-ensure.js";

const roots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("sync-daemon --ensure", () => {
  it("advertises the ensure flag and immediate-return invocation", () => {
    const payload = buildCommandHelpPayload("sync-daemon", [
      { name: "ensure", description: "ensure" },
      { name: "homeDir", description: "home" },
      { name: "projectRoot", description: "root" },
      { name: "surface", description: "surface" },
      { name: "json", description: "json" }
    ]);

    expect(payload.flags.map((flag) => flag.name)).toContain("ensure");
    expect(payload.detail?.examples).toContain("hub sync-daemon --ensure --json");
  });

  it("registers the canonically resolved repository scope through the detached ensure path", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-sync-daemon-ensure-")));
    roots.push(root);
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, ".serai"));
    writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({
      workspace: "5e1a0000-0000-4000-8000-00000000a001",
      project: "5e1a0000-0000-4000-8000-00000000b002",
      schemaVersion: 1
    }));
    vi.stubEnv("SERAI_CONTEXT_CACHE_PATH", "");
    const homeDir = realpathSync(mkdtempSync(join(root, "home-")));
    const ensure = vi.fn(async () => ({ registered: true, daemonLive: false, spawned: true }));

    const result = await handleSyncDaemonEnsureCommand({
      flags: { ensure: true, homeDir, projectRoot: root },
      workspaceId: "5e1a0000-0000-4000-8000-00000000a001",
      projectId: "5e1a0000-0000-4000-8000-00000000b002",
      surface: "codex",
      ensure
    });

    expect(result).toEqual({ registered: true, daemonLive: false, spawned: true });
    expect(ensure).toHaveBeenCalledWith({
      surface: "codex",
      homeDir,
      scope: {
        cacheDir: join(root, ".serai", "cache"),
        workspaceId: "5e1a0000-0000-4000-8000-00000000a001",
        projectId: "5e1a0000-0000-4000-8000-00000000b002"
      }
    });
  });

  it("returns without spawning when the requested project root is unbound", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-sync-daemon-unbound-")));
    roots.push(root);
    const ensure = vi.fn();

    await expect(handleSyncDaemonEnsureCommand({
      flags: { ensure: true, projectRoot: root },
      workspaceId: "5e1a0000-0000-4000-8000-00000000a001",
      surface: "codex",
      ensure
    })).resolves.toEqual({ registered: false, daemonLive: false, spawned: false, skippedReason: "no-cache-dir" });
    expect(ensure).not.toHaveBeenCalled();
  });

  const WS = "5e1a0000-0000-4000-8000-00000000a001";
  const PROJECT = "5e1a0000-0000-4000-8000-00000000b002";

  /** A bound repository and a HOME that both live under one temporary root. */
  function boundRepo(homeName = "home-") {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-sync-daemon-ensure-")));
    roots.push(root);
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, ".serai"));
    writeFileSync(join(root, ".serai", "config.json"), JSON.stringify({ workspace: WS, project: PROJECT, schemaVersion: 1 }));
    vi.stubEnv("SERAI_CONTEXT_CACHE_PATH", "");
    vi.stubEnv("SERAI_CACHE_DIR", "");
    const homeDir = realpathSync(mkdtempSync(join(root, homeName)));
    return { root, homeDir };
  }

  it.each([
    ["env-opt-out", { SERAI_SYNC_DAEMON: "0" }, "home-", /SERAI_SYNC_DAEMON=0/],
    ["store-path", { SERAI_STORE_PATH: "/nonexistent/store.jsonl" }, "home-", /SERAI_STORE_PATH/],
    ["bench-home", {}, "serai-bench-home-", /serai-bench-home-\*/]
  ] as const)("starts and registers nothing when this process refuses supervision (%s)", async (refusal, env, homeName, hint) => {
    const { root } = boundRepo();
    // The bench case needs a HOME whose own name carries the prefix.
    const homeDir = join(root, `${homeName}fixture`);
    mkdirSync(homeDir);
    const ensure = vi.fn();

    const result = await handleSyncDaemonEnsureCommand({
      flags: { ensure: true, homeDir, projectRoot: root }, workspaceId: WS, projectId: PROJECT, surface: "codex", env, ensure
    });

    expect(result).toEqual({
      registered: false, daemonLive: false, spawned: false,
      skippedReason: "supervision-refused", refusal, hint: expect.stringMatching(hint)
    });
    expect(ensure).not.toHaveBeenCalled();
    expect(existsSync(syncScopeRegistryPath(homeDir))).toBe(false);
    expect(existsSync(daemonPidfilePath(homeDir))).toBe(false);
  });

  it("lets an explicit SERAI_SYNC_DAEMON=1 override a file-store or bench-home refusal", async () => {
    const { root, homeDir } = boundRepo("serai-bench-home-");
    const ensure = vi.fn(async () => ({ registered: true, daemonLive: true, spawned: false }));

    await expect(handleSyncDaemonEnsureCommand({
      flags: { ensure: true, homeDir, projectRoot: root }, workspaceId: WS, projectId: PROJECT, surface: "codex",
      env: { SERAI_SYNC_DAEMON: "1", SERAI_STORE_PATH: "/nonexistent/store.jsonl" }, ensure
    })).resolves.toEqual({ registered: true, daemonLive: true, spawned: false });
    expect(ensure).toHaveBeenCalledTimes(1);
  });

  it("does not echo environment values or the home path in a refusal", async () => {
    const { root, homeDir } = boundRepo();
    const marker = ["sk", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("-");
    const result = await handleSyncDaemonEnsureCommand({
      flags: { ensure: true, homeDir, projectRoot: root }, workspaceId: WS, projectId: PROJECT, surface: "codex",
      env: { SERAI_SYNC_DAEMON: "0", SERAI_STORE_PATH: `/tmp/${marker}`, SUPABASE_SERVICE_ROLE_KEY: marker },
      // Injected so this case can never reach the real process start, whatever the handler does.
      ensure: vi.fn()
    });
    const printed = JSON.stringify(result);
    expect(printed).not.toContain(marker);
    expect(printed).not.toContain(homeDir);
  });

  describe("through the real ensure path, with the process start replaced by a spy", () => {
    // The handler passes only surface, home and scope, so the spawn seam is bound here. Nothing
    // in these cases can start a process: the spy is the only spawn action that can run.
    function realEnsure(spawnDaemon: () => void) {
      return (input: Parameters<typeof ensureSyncDaemon>[0]) =>
        ensureSyncDaemon({ ...input, spawnDaemon, probeBackend: async () => true, terminateDaemon: () => undefined });
    }

    function writePidRecord(homeDir: string, pid: number, heartbeatAt: Date) {
      const pidPath = daemonPidfilePath(homeDir);
      mkdirSync(dirname(pidPath), { recursive: true });
      writeFileSync(pidPath, JSON.stringify({
        pid, startedAt: heartbeatAt.toISOString(), heartbeatAt: heartbeatAt.toISOString(),
        lastSuccessfulPushAt: heartbeatAt.toISOString()
      }));
    }

    it("starts one daemon for a cold home, registers the scope, and writes nothing to the log itself", async () => {
      const { root, homeDir } = boundRepo();
      const spawnDaemon = vi.fn();
      const result = await handleSyncDaemonEnsureCommand({
        flags: { ensure: true, homeDir, projectRoot: root }, workspaceId: WS, projectId: PROJECT, surface: "codex",
        env: {}, ensure: realEnsure(spawnDaemon)
      });

      expect(result).toEqual({ registered: true, daemonLive: false, spawned: true });
      expect(spawnDaemon).toHaveBeenCalledTimes(1);
      expect(spawnDaemon).toHaveBeenCalledWith("codex", homeDir);
      expect(readSyncScopeRegistry(syncScopeRegistryPath(homeDir)).scopes.map((scope) => scope.cacheDir))
        .toEqual([join(root, ".serai", "cache")]);
      expect(existsSync(daemonLogPath(homeDir))).toBe(false);
    });

    it("never starts a second daemon while a live one holds the pidfile", async () => {
      const { root, homeDir } = boundRepo();
      writePidRecord(homeDir, process.pid, new Date());
      const spawnDaemon = vi.fn();
      const run = () => handleSyncDaemonEnsureCommand({
        flags: { ensure: true, homeDir, projectRoot: root }, workspaceId: WS, projectId: PROJECT, surface: "codex",
        env: {}, ensure: realEnsure(spawnDaemon)
      });

      const results = await Promise.all([run(), run(), run(), run()]);
      expect(results.every((result) => result.daemonLive && !result.spawned)).toBe(true);
      expect(spawnDaemon).not.toHaveBeenCalled();
    });

    it("bounds repeated and concurrent calls on a cold home to the spawn limit", async () => {
      const { root, homeDir } = boundRepo();
      const spawnDaemon = vi.fn();
      const run = () => handleSyncDaemonEnsureCommand({
        flags: { ensure: true, homeDir, projectRoot: root }, workspaceId: WS, projectId: PROJECT, surface: "codex",
        env: {}, ensure: realEnsure(spawnDaemon)
      });

      // The spy never writes a pidfile, so every call sees a cold home: the worst case.
      const results = [...await Promise.all([run(), run(), run(), run()]), await run(), await run(), await run(), await run()];
      const spawned = results.filter((result) => result.spawned).length;
      expect(spawned).toBe(spawnDaemon.mock.calls.length);
      expect(spawned).toBeGreaterThanOrEqual(1);
      expect(spawned).toBeLessThanOrEqual(3);
      expect(results.filter((result) => !result.spawned).every((result) => result.skippedReason === "cooldown")).toBe(true);
      expect(existsSync(syncDaemonReplacementStampPath(homeDir))).toBe(true);
    });

    it("does not treat a pidfile whose heartbeat went stale as a running daemon", async () => {
      const { root, homeDir } = boundRepo();
      // A pid that is certainly alive (this process) but silent for a day: stale, not live.
      writePidRecord(homeDir, process.pid, new Date(Date.now() - 24 * 60 * 60_000));
      const spawnDaemon = vi.fn();
      const result = await handleSyncDaemonEnsureCommand({
        flags: { ensure: true, homeDir, projectRoot: root }, workspaceId: WS, projectId: PROJECT, surface: "codex",
        env: {}, ensure: realEnsure(spawnDaemon)
      });
      expect(result).toMatchObject({ registered: true, spawned: true });
      expect(spawnDaemon).toHaveBeenCalledTimes(1);
    });
  });
});
