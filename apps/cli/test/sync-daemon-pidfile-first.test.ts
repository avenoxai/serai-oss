import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonLogPath, daemonPidfilePath } from "../src/agent-config.js";
import {
  runSyncDaemon,
  type RealtimeClientLike,
  type SyncDaemonController,
  type SyncDaemonStore
} from "../src/sync-daemon.js";

describe("runSyncDaemon pidfile-first startup", () => {
  const homes: string[] = [];

  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  function homeDir(): string {
    const home = mkdtempSync(join(tmpdir(), "serai-sync-pidfile-first-"));
    homes.push(home);
    return home;
  }

  const realtimeClient: RealtimeClientLike = {
    channel: vi.fn(),
    removeChannel: vi.fn()
  };

  it("creates then removes the pidfile and rejects when the store factory throws", async () => {
    const home = homeDir();
    const events: string[] = [];

    await expect(runSyncDaemon({
      homeDir: home,
      realtimeClient,
      createStore: () => {
        events.push(existsSync(daemonPidfilePath(home)) ? "factory:pidfile-held" : "factory:no-pidfile");
        throw new TypeError("factory exploded");
      }
    })).rejects.toThrow(/factory exploded/);

    expect(events).toEqual(["factory:pidfile-held"]);
    expect(existsSync(daemonPidfilePath(home))).toBe(false);
    expect(readFileSync(daemonLogPath(home), "utf8")).toMatch(/startup failed before first cycle: TypeError/);
  });

  it("acquires before constructing the store and reaches the first cycle in that order", async () => {
    const home = homeDir();
    const events: string[] = [];
    const controller: SyncDaemonController = {
      acquire: vi.fn(() => {
        events.push("acquire");
        return true;
      }),
      cycle: vi.fn(async () => {
        events.push("cycle");
        return { scopes: 0, idleExit: true, takenOver: false };
      }),
      heartbeat: vi.fn(() => "written" as const),
      workspaceIds: vi.fn(() => []),
      release: vi.fn(() => {
        events.push("release");
      })
    };

    await expect(runSyncDaemon({
      homeDir: home,
      realtimeClient,
      createStore: () => {
        events.push("store");
        return {} as SyncDaemonStore;
      },
      createController: () => controller
    })).resolves.toEqual({ started: true });

    expect(events).toEqual(["acquire", "store", "cycle", "release"]);
  });
});
