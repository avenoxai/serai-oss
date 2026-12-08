import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import * as fs from "node:fs";
import { appendOutboxRecord, DEFAULT_DAEMON_PUSH_WEDGE_MS, type SyncScope } from "@serai/core";
import { daemonPidfilePath } from "../src/agent-config.js";
import { spawnLiveForeignProcess } from "./helpers/live-foreign-process.js";

const realFsyncSync = (await vi.importActual<typeof import("node:fs")>("node:fs")).fsyncSync;

vi.hoisted(() => vi.resetModules());
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    default: actual,
    openSync: vi.fn(actual.openSync),
    fsyncSync: vi.fn(actual.fsyncSync)
  };
});

const {
  ensureSyncDaemon,
  restartSyncDaemonAfterUpdate,
  respawnSyncDaemonAfterBuildChange,
  syncDaemonReplacementStampPath,
  syncDaemonSuccessorSpawnRefusal,
  describeSyncDaemonSuccessorRefusal,
  SYNC_DAEMON_SPAWN_LIMIT,
  SYNC_DAEMON_SPAWN_WINDOW_MS
} = await import("../src/sync-daemon-ensure.js");

const NOW = new Date("2026-10-05T23:00:00.000Z");
const NOW_MS = NOW.getTime();

let homeDir: string;
let stampPath: string;

function seedStamp(content: string | null): void {
  mkdirSync(dirname(stampPath), { recursive: true });
  if (content !== null) writeFileSync(stampPath, content);
}

function fullBudgetStamp(): string {
  const stamps = Array.from({ length: SYNC_DAEMON_SPAWN_LIMIT }, (_unused, index) =>
    new Date(NOW_MS - (index + 1) * 1_000).toISOString());
  return `${JSON.stringify({ spawnTimestamps: stamps })}\n`;
}

const refusal = (now: Date = NOW) => syncDaemonSuccessorSpawnRefusal({ homeDir, now, env: {} });

describe("spawn containment stamp", () => {
  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "serai-stamp-durability-"));
    stampPath = syncDaemonReplacementStampPath(homeDir);
    vi.mocked(fs.fsyncSync).mockClear();
  });
  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
    vi.mocked(fs.fsyncSync).mockReset();
    vi.mocked(fs.fsyncSync).mockImplementation(realFsyncSync);
  });

  it("treats an ABSENT stamp as first run, because nothing has been spent yet", () => {
    expect(refusal()).toBeUndefined();
    expect(existsSync(stampPath)).toBe(false);
  });

  it("refuses a spent window while the stamp is intact", () => {
    seedStamp(fullBudgetStamp());
    expect(refusal()).toEqual({ kind: "spawn-limit" });
  });

  it("refuses rather than spawning without bound when the stamp is present but empty", () => {
    // A `renameSync` with no flush leaves the NAME journaled and the CONTENT lost, so this is a
    // state the stamp writer itself can produce. Reading it as "nothing spent" is the failure.
    seedStamp("");
    expect(readFileSync(stampPath).length).toBe(0);
    expect(refusal()).toEqual({ kind: "stamp-unreadable" });
    expect(describeSyncDaemonSuccessorRefusal({ kind: "stamp-unreadable" }))
      .toBe("spawn containment stamp is unreadable; refusing rather than respawning without bound");
  });

  it("refuses on a half-written stamp too, not only on an empty one", () => {
    seedStamp(fullBudgetStamp().slice(0, 30));
    expect(refusal()).toEqual({ kind: "stamp-unreadable" });
  });

  it("spawns no SUCCESSOR when the stamp is unreadable, not just its preview", () => {
    seedStamp("");
    const spawnDaemon = vi.fn();
    for (let index = 0; index < SYNC_DAEMON_SPAWN_LIMIT * 2; index += 1) {
      expect(respawnSyncDaemonAfterBuildChange({ surface: "codex", homeDir, now: NOW, env: {}, spawnDaemon })).toBe(false);
    }
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it("still spawns once a healthy stamp rolls the window, so the guard is not a permanent block", () => {
    seedStamp(fullBudgetStamp());
    expect(refusal()).toEqual({ kind: "spawn-limit" });
    const spawnDaemon = vi.fn();
    const later = new Date(NOW_MS + SYNC_DAEMON_SPAWN_WINDOW_MS + 1_000);
    expect(refusal(later)).toBeUndefined();
    expect(respawnSyncDaemonAfterBuildChange({ surface: "codex", homeDir, now: later, env: {}, spawnDaemon })).toBe(true);
    expect(spawnDaemon).toHaveBeenCalledTimes(1);
  });

  it("flushes the stamp before its rename publishes it", () => {
    const spawnDaemon = vi.fn();
    expect(respawnSyncDaemonAfterBuildChange({ surface: "codex", homeDir, now: NOW, env: {}, spawnDaemon })).toBe(true);
    expect(vi.mocked(fs.fsyncSync)).toHaveBeenCalled();
  });

  it("never reuses a staging path, so a crashed writer's leftover cannot be truncated", () => {
    const orphan = `${stampPath}.99999.deadbeef-0000-4000-8000-000000000000.tmp`;
    mkdirSync(dirname(orphan), { recursive: true });
    writeFileSync(orphan, '{"crashed":true}');
    const spawnDaemon = vi.fn();
    respawnSyncDaemonAfterBuildChange({ surface: "codex", homeDir, now: NOW, env: {}, spawnDaemon });
    const survivors = readdirSync(dirname(stampPath)).filter((name) => name.endsWith(".tmp"));
    expect(survivors).toEqual(["serai-sync.replace-cooldown.json.99999.deadbeef-0000-4000-8000-000000000000.tmp"]);
    expect(readFileSync(orphan, "utf8")).toBe('{"crashed":true}');
  });

  it("does not persist the in-memory unreadable marker into the next stamp", () => {
    seedStamp("");
    const spawnDaemon = vi.fn();
    // The unreadable stamp refuses the successor and is replaced by a spent window. What lands on
    // disk is a plain stamp: were the marker written, the reader would ignore it and the file would
    // read as an empty, unspent one.
    respawnSyncDaemonAfterBuildChange({ surface: "codex", homeDir, now: NOW, env: {}, spawnDaemon });
    const written = JSON.parse(readFileSync(stampPath, "utf8")) as Record<string, unknown>;
    expect(written).not.toHaveProperty("unreadable");
    expect(written.spawnTimestamps).toEqual(Array.from({ length: SYNC_DAEMON_SPAWN_LIMIT }, () => NOW.toISOString()));
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  // Valid JSON is not a valid stamp. Each of these used to be read with the bad part dropped,
  // which refunds the spawn budget exactly like the empty file does.
  it.each([
    ["an empty object", "{}"],
    ["null", "null"],
    ["an array", "[]"],
    ["a bare string", '"spent"'],
    ["whitespace only", " \n"],
    ["a non-array spawnTimestamps", '{"spawnTimestamps":"2026-10-05T22:59:59.000Z"}'],
    ["a null spawnTimestamps", '{"spawnTimestamps":null}'],
    ["a numeric spawn timestamp", '{"spawnTimestamps":[1791241199000]}'],
    ["a spawn timestamp that is not a date", '{"spawnTimestamps":["2026-10-05T22:59:59.000Z","soon"]}'],
    ["a numeric lastWedgeReplacementAt", '{"spawnTimestamps":[],"lastWedgeReplacementAt":1791241199000}'],
    ["a lastBackendUnreachableAt that is not a date", '{"spawnTimestamps":[],"lastBackendUnreachableAt":"never"}']
  ])("refuses a wrong-typed stamp: %s", (_label, content) => {
    seedStamp(content);
    expect(refusal()).toEqual({ kind: "stamp-unreadable" });
    const spawnDaemon = vi.fn();
    expect(respawnSyncDaemonAfterBuildChange({ surface: "codex", homeDir, now: NOW, env: {}, spawnDaemon })).toBe(false);
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it("still reads a healthy stamp that carries every field", () => {
    const earlier = new Date(NOW_MS - 5 * 60_000).toISOString();
    seedStamp(JSON.stringify({ lastWedgeReplacementAt: earlier, lastBackendUnreachableAt: earlier, spawnTimestamps: [earlier] }));
    expect(refusal()).toBeUndefined();
    // A healthy stamp is only read by the dry check, never rewritten.
    expect(JSON.parse(readFileSync(stampPath, "utf8"))).toEqual({
      lastWedgeReplacementAt: earlier,
      lastBackendUnreachableAt: earlier,
      spawnTimestamps: [earlier]
    });
  });

  it("refuses a stamp that exists but cannot be opened, instead of reading it as absent", () => {
    // A directory at the stamp's name: present, and readFileSync fails with EISDIR, not ENOENT.
    mkdirSync(stampPath, { recursive: true });
    expect(refusal()).toEqual({ kind: "stamp-unreadable" });
    const spawnDaemon = vi.fn();
    expect(respawnSyncDaemonAfterBuildChange({ surface: "codex", homeDir, now: NOW, env: {}, spawnDaemon })).toBe(false);
    expect(spawnDaemon).not.toHaveBeenCalled();
    // The quarantine cannot replace a directory and must not remove one; it keeps refusing.
    expect(lstatSync(stampPath).isDirectory()).toBe(true);
    expect(refusal(new Date(NOW_MS + 10 * SYNC_DAEMON_SPAWN_WINDOW_MS))).toEqual({ kind: "stamp-unreadable" });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "refuses a stamp whose permissions deny reading",
    () => {
      seedStamp(fullBudgetStamp());
      chmodSync(stampPath, 0o000);
      expect(refusal()).toEqual({ kind: "stamp-unreadable" });
    }
  );

  it.skipIf(process.platform === "win32")("does not read a stamp through a symlink, and never writes through one", () => {
    // The link target is a well-formed, unspent stamp somebody else chose. Followed, it would hand
    // the host a fresh budget; and a write through the link would land outside the stamp directory.
    const target = join(homeDir, "elsewhere.json");
    const targetContent = `${JSON.stringify({ spawnTimestamps: [] })}\n`;
    writeFileSync(target, targetContent);
    mkdirSync(dirname(stampPath), { recursive: true });
    symlinkSync(target, stampPath);
    expect(refusal()).toEqual({ kind: "stamp-unreadable" });
    expect(readFileSync(target, "utf8")).toBe(targetContent);
    expect(lstatSync(stampPath).isSymbolicLink()).toBe(false);
    expect(lstatSync(stampPath).isFile()).toBe(true);
  });

  it.skipIf(process.platform === "win32")("treats a dangling stamp symlink as unreadable, not as first run", () => {
    mkdirSync(dirname(stampPath), { recursive: true });
    symlinkSync(join(homeDir, "missing.json"), stampPath);
    expect(refusal()).toEqual({ kind: "stamp-unreadable" });
    expect(existsSync(join(homeDir, "missing.json"))).toBe(false);
  });

  it("refuses an oversized stamp without parsing it", () => {
    const spent = new Date(NOW_MS - 1_000).toISOString();
    seedStamp(JSON.stringify({ spawnTimestamps: [], padding: "x".repeat(64 * 1024), ignored: [spent] }));
    expect(refusal()).toEqual({ kind: "stamp-unreadable" });
  });

  describe("recovery from an unreadable stamp", () => {
    const afterWindow = new Date(NOW_MS + SYNC_DAEMON_SPAWN_WINDOW_MS + 1_000);

    function emptyScope(): SyncScope {
      return { cacheDir: join(homeDir, "repo", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" };
    }

    it("keeps refusing for one full window, then lets the successor spawn within the normal budget", () => {
      seedStamp("");
      expect(refusal()).toEqual({ kind: "stamp-unreadable" });
      // The refusal replaced the file with a spent window dated now: still closed, but it expires.
      const lastInside = new Date(NOW_MS + SYNC_DAEMON_SPAWN_WINDOW_MS - 1);
      expect(refusal(new Date(NOW_MS + 1_000))).toEqual({ kind: "spawn-limit" });
      expect(refusal(lastInside)).toEqual({ kind: "spawn-limit" });
      const spawnDaemon = vi.fn();
      expect(respawnSyncDaemonAfterBuildChange({ surface: "codex", homeDir, now: lastInside, env: {}, spawnDaemon })).toBe(false);
      expect(spawnDaemon).not.toHaveBeenCalled();

      expect(refusal(afterWindow)).toBeUndefined();
      const outcomes = Array.from({ length: SYNC_DAEMON_SPAWN_LIMIT + 2 }, () =>
        respawnSyncDaemonAfterBuildChange({ surface: "codex", homeDir, now: afterWindow, env: {}, spawnDaemon }));
      // Recovery restores the ordinary limit, not an unlimited budget.
      expect(outcomes.filter(Boolean)).toHaveLength(SYNC_DAEMON_SPAWN_LIMIT);
      expect(spawnDaemon).toHaveBeenCalledTimes(SYNC_DAEMON_SPAWN_LIMIT);
    });

    it("does not leave a daemon-less host without a daemon forever on the cold-start path", async () => {
      seedStamp("{ torn");
      const spawnDaemon = vi.fn();
      const probeBackend = vi.fn(async () => true);
      const first = await ensureSyncDaemon({ surface: "codex", scope: emptyScope(), homeDir, now: NOW, spawnDaemon, probeBackend });
      expect(first).toMatchObject({ spawned: false, daemonLive: false, skippedReason: "cooldown" });
      // Refused before the probe: an unreadable stamp costs a hook nothing but the refusal.
      expect(probeBackend).not.toHaveBeenCalled();
      const inside = await ensureSyncDaemon({
        surface: "codex", scope: emptyScope(), homeDir, now: new Date(NOW_MS + 30_000), spawnDaemon, probeBackend
      });
      expect(inside).toMatchObject({ spawned: false, skippedReason: "cooldown" });
      expect(spawnDaemon).not.toHaveBeenCalled();

      const later = await ensureSyncDaemon({ surface: "codex", scope: emptyScope(), homeDir, now: afterWindow, spawnDaemon, probeBackend });
      expect(later).toMatchObject({ spawned: true });
      expect(spawnDaemon).toHaveBeenCalledTimes(1);
    });

    it("does not leave a daemon-less host without a daemon forever on the probe-less spawn path", async () => {
      seedStamp("");
      const spawnDaemon = vi.fn();
      const first = await ensureSyncDaemon({ surface: "codex", scope: emptyScope(), homeDir, now: NOW, spawnDaemon });
      expect(first).toMatchObject({ spawned: false, skippedReason: "cooldown" });
      const later = await ensureSyncDaemon({ surface: "codex", scope: emptyScope(), homeDir, now: afterWindow, spawnDaemon });
      expect(later).toMatchObject({ spawned: true });
      expect(spawnDaemon).toHaveBeenCalledTimes(1);
    });

    it("refuses a `hub update` restart on an unreadable stamp without touching the running daemon", async () => {
      seedStamp("");
      const pidPath = daemonPidfilePath(homeDir);
      mkdirSync(dirname(pidPath), { recursive: true });
      // A real idle child stands in for a live foreign daemon (pid 1 is not probeable on Windows);
      // it only ever reaches the injected terminate seam.
      const foreign = await spawnLiveForeignProcess();
      try {
        writeFileSync(pidPath, JSON.stringify({ pid: foreign.pid, startedAt: NOW.toISOString(), heartbeatAt: NOW.toISOString() }));
        const terminateDaemon = vi.fn();
        const spawnDaemon = vi.fn();
        const result = await restartSyncDaemonAfterUpdate({
          surface: "codex", homeDir, now: NOW, env: {}, spawnDaemon, terminateDaemon, probeBackend: async () => true
        });
        expect(result).toEqual({ restarted: false, reason: "spawn-limit" });
        expect(terminateDaemon).not.toHaveBeenCalled();
        expect(spawnDaemon).not.toHaveBeenCalled();
        expect(existsSync(pidPath)).toBe(true);
      } finally {
        await foreign.stop();
      }
    });

    it("does not launder an unreadable stamp into an empty one when a wedge probe fails", async () => {
      // The wedge branch records a failed backend probe by rewriting the stamp. Spreading the
      // unreadable in-memory stamp into that write would publish `spawnTimestamps: []`, and the
      // next successor would find a readable, unspent stamp.
      seedStamp("{ torn");
      const scope = emptyScope();
      mkdirSync(scope.cacheDir, { recursive: true });
      appendOutboxRecord(scope.cacheDir, "appendReceipt", [{ id: "pending-hook-event" }]);
      const pidPath = daemonPidfilePath(homeDir);
      mkdirSync(dirname(pidPath), { recursive: true });
      writeFileSync(pidPath, JSON.stringify({
        pid: process.pid,
        startedAt: new Date(NOW_MS - 5 * 60 * 60_000).toISOString(),
        heartbeatAt: NOW.toISOString(),
        lastSuccessfulPushAt: new Date(NOW_MS - DEFAULT_DAEMON_PUSH_WEDGE_MS - 60_000).toISOString()
      }));
      const spawnDaemon = vi.fn();
      const terminateDaemon = vi.fn();
      const result = await ensureSyncDaemon({
        surface: "codex", scope, homeDir, now: NOW, spawnDaemon, terminateDaemon, probeBackend: async () => false
      });
      expect(result).toMatchObject({ spawned: false, skippedReason: "backend-unreachable" });
      expect(terminateDaemon).not.toHaveBeenCalled();

      const written = JSON.parse(readFileSync(stampPath, "utf8")) as Record<string, unknown>;
      expect(written).not.toHaveProperty("unreadable");
      expect(written.lastBackendUnreachableAt).toBe(NOW.toISOString());
      expect(refusal(new Date(NOW_MS + 1_000))).toEqual({ kind: "spawn-limit" });
      expect(respawnSyncDaemonAfterBuildChange({
        surface: "codex", homeDir, now: new Date(NOW_MS + 1_000), env: {}, spawnDaemon
      })).toBe(false);
      expect(spawnDaemon).not.toHaveBeenCalled();
    });
  });

  it("still publishes the stamp on a filesystem that refuses fsync", () => {
    // Without a stamp there is no containment at all, so a refused flush must not cost the write.
    vi.mocked(fs.fsyncSync).mockImplementation(() => {
      throw Object.assign(new Error("fsync is not supported here"), { code: "EINVAL" });
    });
    const spawnDaemon = vi.fn();
    const outcomes = Array.from({ length: SYNC_DAEMON_SPAWN_LIMIT + 2 }, () =>
      respawnSyncDaemonAfterBuildChange({ surface: "codex", homeDir, now: NOW, env: {}, spawnDaemon }));
    expect(vi.mocked(fs.fsyncSync)).toHaveBeenCalled();
    expect(outcomes.filter(Boolean)).toHaveLength(SYNC_DAEMON_SPAWN_LIMIT);
    expect(spawnDaemon).toHaveBeenCalledTimes(SYNC_DAEMON_SPAWN_LIMIT);
    expect(readdirSync(dirname(stampPath)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});
