import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, watch as nativeWatch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { setInterval as nativeInterval, clearInterval as clearNativeInterval } from "node:timers";
import { join, posix, win32 } from "node:path";
import { createEmptyDataset, InMemoryHubStore, JsonlHubStore, upsertSyncScope } from "@serai/core";
import {
  createSkillTreeWatcher,
  DEFAULT_SKILL_WATCH_DEBOUNCE_MS,
  DEFAULT_SKILL_WATCH_POLL_INTERVAL_MS,
  isIgnoredSkillWatchPath,
  isInsideRoot,
  readSkillWatchState,
  resolveSkillWatchStatus,
  runDefaultSkillSyncCycle,
  runSyncDaemon,
  skillWatchStatePath,
  writeSkillWatchState,
  type RealtimeClientLike,
  type SkillSyncCycleInput,
  type SkillWatchFingerprint,
  type SkillWatchHandle,
  type SyncDaemonController,
  type SyncDaemonStore
} from "../src/sync-daemon.js";
import { syncScopeRegistryPath, writeAgentConfig } from "../src/agent-config.js";
import { isolatedHomeEnvironment } from "./helpers/isolated-test-home.js";
import { resolveTsxLoaderUrl } from "./tsx-loader-url.js";

// W1-C. The daemon's personal-tree watcher (DESIGN §12 N7, W1 seam map §5 / S1 / S3 / GAP 11).
// Two kinds of coverage live here on purpose:
//   - deterministic tests drive the watcher through the injected `watchFactory` seam with fake
//     timers, so debounce/coalescing/guards are pinned exactly;
//   - a native smoke acknowledges actual event delivery before advancing the fake debounce
//     clock. OS readiness and event-batch latency are not debounce correctness assertions.
// Nothing here mocks node:crypto, a database, or @serai/core internals.

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "serai-skillwatch-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.useRealTimers();
});

/** The personal root the watcher is allowed to watch, and nothing else (S1). */
function personalRoot(home: string): string {
  return join(home, ".agents", "skills");
}

function seedPersonalSkill(home: string, slug: string, body: string): string {
  const dir = join(personalRoot(home), slug);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "SKILL.md");
  writeFileSync(path, body, "utf8");
  return path;
}

interface FakeWatch {
  factory: (root: string, listener: (event: string, filename: string | null) => void) => SkillWatchHandle;
  emit(filename: string | null): void;
  /** Fire the FSWatcher runtime error channel (inotify ENOSPC/EPERM, subtree failure, …). */
  emitError(error: unknown): void;
  /** True when the watcher actually subscribed to `'error'` — the MAJOR-3 invariant. */
  errorListenerAttached: boolean;
  closed: number;
  watchedRoots: string[];
}

function fakeWatch(): FakeWatch {
  const state: FakeWatch = {
    closed: 0,
    watchedRoots: [],
    errorListenerAttached: false,
    emit: () => {
      throw new Error("watcher not attached");
    },
    emitError: () => {
      throw new Error("watcher not attached");
    },
    factory: (watchedRoot, listener) => {
      state.watchedRoots.push(watchedRoot);
      state.emit = (filename) => listener("change", filename);
      return {
        close: () => {
          state.closed += 1;
        },
        on: (event: "error", onError: (error: unknown) => void) => {
          if (event === "error") {
            state.errorListenerAttached = true;
            state.emitError = onError;
          }
          return undefined;
        }
      };
    }
  };
  return state;
}

describe("isIgnoredSkillWatchPath", () => {
  it.each([
    ["serai-agent-bootstrap/SKILL.md", false],
    ["nested/domain/SKILL.md", false],
    ["my-skill/references/notes.md", false],
    ["my-skill/SKILL.md.bak", true],
    ["my-skill/SKILL.md.tmp", true],
    [".serai-scratch/SKILL.md", true],
    ["my-skill/.serai-write-123", true],
    ["my-skill/.#SKILL.md", true],
    ["my-skill/SKILL.md~", true],
    ["my-skill/.SKILL.md.swp", true],
    [".DS_Store", true],
    ["", true]
  ])("classifies %s", (relPath, ignored) => {
    expect(isIgnoredSkillWatchPath(relPath)).toBe(ignored);
  });
});

describe("createSkillTreeWatcher", () => {
  it("reports off (and never throws) when the personal root does not exist", () => {
    const watcher = createSkillTreeWatcher({
      homeDir: root,
      onChange: () => {
        throw new Error("must not wake");
      },
      fingerprint: async () => []
    });

    expect(watcher.status).toBe("off");
    expect(watcher.root).toBe(personalRoot(root));
    expect(watcher.detail).toContain("does not exist");
    watcher.close();
  });

  it("arms on recheckRoot once a fresh host creates the personal root", () => {
    // Review MAJOR-5 (1): the first cut returned a permanently inert `off` handle, so the host about
    // to install its FIRST personal skill never armed until the daemon restarted.
    const watch = fakeWatch();
    const watcher = createSkillTreeWatcher({
      homeDir: root,
      onChange: () => {},
      fingerprint: async () => [],
      watchFactory: watch.factory
    });

    expect(watcher.status).toBe("off");
    expect(watch.watchedRoots).toEqual([]);

    seedPersonalSkill(root, "alpha", "# alpha\n");
    expect(watcher.recheckRoot()).toBe("watching");
    expect(watch.watchedRoots).toEqual([personalRoot(root)]);
    expect(watcher.detail).toBeUndefined();

    // Idempotent: a second check must not open a second watch.
    expect(watcher.recheckRoot()).toBe("watching");
    expect(watch.watchedRoots).toEqual([personalRoot(root)]);
    watcher.close();
  });

  it("flips back to off and closes the handle when the personal root disappears", () => {
    // Review MAJOR-5 (2): status stayed `"watching"` forever while nothing was watched, so
    // `hub doctor` printed `sync: watcher watching` for a tree that no longer existed.
    seedPersonalSkill(root, "alpha", "# alpha\n");
    const watch = fakeWatch();
    const watcher = createSkillTreeWatcher({
      homeDir: root,
      onChange: () => {},
      fingerprint: async () => [],
      watchFactory: watch.factory
    });
    expect(watcher.status).toBe("watching");

    rmSync(personalRoot(root), { recursive: true, force: true });

    expect(watcher.recheckRoot()).toBe("off");
    expect(watch.closed).toBe(1);
    expect(watcher.detail).toContain("does not exist");
    watcher.close();
  });

  it("rearms when an atomic rename replaces the root at the same path", () => {
    seedPersonalSkill(root, "alpha", "# alpha\n");
    const watch = fakeWatch();
    const watcher = createSkillTreeWatcher({
      homeDir: root,
      onChange: () => {},
      fingerprint: async () => [],
      watchFactory: watch.factory
    });
    const oldRoot = `${personalRoot(root)}-old`;

    renameSync(personalRoot(root), oldRoot);
    seedPersonalSkill(root, "beta", "# beta\n");

    expect(watcher.recheckRoot()).toBe("watching");
    expect(watch.closed).toBe(1);
    expect(watch.watchedRoots).toEqual([personalRoot(root), personalRoot(root)]);
    watcher.close();
  });

  describe("a replaced root that leads outside the home directory", () => {
    let outside: string;

    beforeEach(() => {
      outside = realpathSync(mkdtempSync(join(tmpdir(), "serai-skillwatch-outside-")));
      mkdirSync(join(outside, "planted"), { recursive: true });
      writeFileSync(join(outside, "planted", "SKILL.md"), "# planted\n", "utf8");
    });

    afterEach(() => {
      rmSync(outside, { recursive: true, force: true });
    });

    function armedWatcher(debounceMs = 5_000) {
      seedPersonalSkill(root, "alpha", "# alpha\n");
      const watch = fakeWatch();
      const wakes: string[] = [];
      const logs: string[] = [];
      const watcher = createSkillTreeWatcher({
        homeDir: root,
        onChange: (reason) => wakes.push(reason),
        fingerprint: async () => [],
        watchFactory: watch.factory,
        log: (line) => logs.push(line),
        debounceMs
      });
      expect(watcher.status).toBe("watching");
      return { watch, watcher, wakes, logs };
    }

    it("does not rearm when the root is atomically swapped for a link out of the home directory", async () => {
      vi.useFakeTimers();
      const { watch, watcher, wakes, logs } = armedWatcher();
      renameSync(personalRoot(root), `${personalRoot(root)}-old`);
      symlinkSync(outside, personalRoot(root), "dir");

      expect(watcher.recheckRoot()).toBe("off");
      expect(watch.closed).toBe(1);
      expect(watch.watchedRoots).toEqual([personalRoot(root)]);
      expect(watcher.detail).toMatch(/now resolves outside the home directory; not watching it$/);

      // Nothing in the foreign tree can wake a sync cycle, and repeated heartbeats stay refused
      // without opening a watch or repeating the log line.
      watch.emit("planted/SKILL.md");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(watcher.recheckRoot()).toBe("off");
      expect(watcher.recheckRoot()).toBe("off");
      expect(wakes).toEqual([]);
      expect(watch.watchedRoots).toEqual([personalRoot(root)]);
      expect(logs.filter((line) => /not rearming/.test(line))).toHaveLength(1);
      watcher.close();
    });

    it("does not rearm when the root disappears and comes back as a link out of the home directory", () => {
      const { watch, watcher } = armedWatcher();
      rmSync(personalRoot(root), { recursive: true, force: true });
      expect(watcher.recheckRoot()).toBe("off");

      symlinkSync(outside, personalRoot(root), "dir");

      expect(watcher.recheckRoot()).toBe("off");
      expect(watch.watchedRoots).toEqual([personalRoot(root)]);
      expect(watcher.detail).toMatch(/now resolves outside the home directory/);
      watcher.close();
    });

    it("arms again once the root is a real directory again", () => {
      const { watch, watcher } = armedWatcher();
      renameSync(personalRoot(root), `${personalRoot(root)}-old`);
      symlinkSync(outside, personalRoot(root), "dir");
      expect(watcher.recheckRoot()).toBe("off");

      rmSync(personalRoot(root));
      seedPersonalSkill(root, "beta", "# beta\n");

      expect(watcher.recheckRoot()).toBe("watching");
      expect(watch.watchedRoots).toEqual([personalRoot(root), personalRoot(root)]);
      expect(watcher.detail).toBeUndefined();
      watcher.close();
    });

    it("still rearms when the root is swapped for a link that stays inside the home directory", () => {
      const { watch, watcher } = armedWatcher();
      const relocated = join(root, "dotfiles", "skills");
      mkdirSync(join(relocated, "gamma"), { recursive: true });
      writeFileSync(join(relocated, "gamma", "SKILL.md"), "# gamma\n", "utf8");
      renameSync(personalRoot(root), `${personalRoot(root)}-old`);
      symlinkSync(relocated, personalRoot(root), "dir");

      expect(watcher.recheckRoot()).toBe("watching");
      expect(watch.closed).toBe(1);
      expect(watch.watchedRoots).toEqual([personalRoot(root), personalRoot(root)]);
      watcher.close();
    });

    it("keeps following a root that was already linked elsewhere when its target is replaced in place", () => {
      // The first arm follows whatever the personal root is; that is unchanged. Replacing the
      // target at the same path is the atomic-rename case again, not a move to a new place.
      mkdirSync(join(root, ".agents"), { recursive: true });
      const target = join(outside, "skills");
      mkdirSync(join(target, "alpha"), { recursive: true });
      writeFileSync(join(target, "alpha", "SKILL.md"), "# alpha\n", "utf8");
      symlinkSync(target, personalRoot(root), "dir");
      const watch = fakeWatch();
      const watcher = createSkillTreeWatcher({
        homeDir: root,
        onChange: () => {},
        fingerprint: async () => [],
        watchFactory: watch.factory
      });
      expect(watcher.status).toBe("watching");

      renameSync(target, `${target}-old`);
      mkdirSync(join(target, "beta"), { recursive: true });
      writeFileSync(join(target, "beta", "SKILL.md"), "# beta\n", "utf8");

      expect(watcher.recheckRoot()).toBe("watching");
      expect(watch.closed).toBe(1);
      expect(watch.watchedRoots).toEqual([personalRoot(root), personalRoot(root)]);
      watcher.close();
    });
  });

  it("degrades to polling when the live watcher reports a runtime error, instead of throwing", async () => {
    // Review MAJOR-3: `fs.watch` returns an EventEmitter; an `'error'` with no listener is an
    // UNCAUGHT exception, and on the daemon path that takes the outbox drain, the heartbeat and the
    // Realtime socket down with it.
    vi.useFakeTimers();
    seedPersonalSkill(root, "alpha", "# alpha\n");
    const watch = fakeWatch();
    const logs: string[] = [];
    let fingerprintCalls = 0;
    const watcher = createSkillTreeWatcher({
      homeDir: root,
      onChange: () => {},
      fingerprint: async () => {
        fingerprintCalls += 1;
        return [];
      },
      watchFactory: watch.factory,
      pollIntervalMs: 30_000,
      log: (line) => logs.push(line)
    });

    expect(watcher.status).toBe("watching");
    expect(watch.errorListenerAttached).toBe(true);

    const enospc = Object.assign(new Error("inotify watch limit reached"), { code: "ENOSPC" });
    expect(() => watch.emitError(enospc)).not.toThrow();

    expect(watcher.status).toBe("polling");
    expect(watcher.detail).toContain("watch failed");
    expect(watcher.detail).toContain("inotify watch limit reached");
    expect(watch.closed).toBe(1); // the broken handle is released, not leaked
    expect(logs.join(" ")).toContain("degrading to poll");

    // The poll fallback is genuinely running, not just a status string.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fingerprintCalls).toBeGreaterThan(0);
    watcher.close();
  });

  it("watches ONLY the personal root, never a repo tree", () => {
    seedPersonalSkill(root, "alpha", "# alpha\n");
    mkdirSync(join(root, "repo", ".agents", "skills"), { recursive: true });
    const watch = fakeWatch();

    const watcher = createSkillTreeWatcher({
      homeDir: root,
      onChange: () => {},
      fingerprint: async () => [],
      watchFactory: watch.factory
    });

    expect(watcher.status).toBe("watching");
    expect(watch.watchedRoots).toEqual([personalRoot(root)]);
    watcher.close();
  });

  it("coalesces a burst of writes into exactly one wake after the debounce", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T10:00:00.000Z"));
    seedPersonalSkill(root, "alpha", "# alpha\n");
    const watch = fakeWatch();
    const wakes: Array<"watch" | "poll"> = [];

    const watcher = createSkillTreeWatcher({
      homeDir: root,
      onChange: (reason) => wakes.push(reason),
      fingerprint: async () => [],
      watchFactory: watch.factory,
      debounceMs: DEFAULT_SKILL_WATCH_DEBOUNCE_MS
    });

    // Five writes spread across 2s — an editor save-on-keystroke burst.
    for (let index = 0; index < 5; index += 1) {
      watch.emit("alpha/SKILL.md");
      await vi.advanceTimersByTimeAsync(400);
    }
    expect(wakes).toEqual([]); // 2s elapsed, debounce is 5s

    await vi.advanceTimersByTimeAsync(DEFAULT_SKILL_WATCH_DEBOUNCE_MS);
    expect(wakes).toEqual(["watch"]);

    // The window closed: a later edit opens a fresh one rather than being swallowed.
    watch.emit("alpha/SKILL.md");
    await vi.advanceTimersByTimeAsync(DEFAULT_SKILL_WATCH_DEBOUNCE_MS);
    expect(wakes).toEqual(["watch", "watch"]);
    watcher.close();
  });

  it("ignores an escaping symlink, a path outside the root, and backup/scratch names", async () => {
    vi.useFakeTimers();
    seedPersonalSkill(root, "alpha", "# alpha\n");
    const outside = join(root, "outside");
    mkdirSync(join(outside, "evil"), { recursive: true });
    writeFileSync(join(outside, "evil", "SKILL.md"), "# evil\n", "utf8");
    symlinkSync(join(outside, "evil"), join(personalRoot(root), "escape"), "dir");
    const watch = fakeWatch();
    const wakes: string[] = [];

    const watcher = createSkillTreeWatcher({
      homeDir: root,
      onChange: (reason) => wakes.push(reason),
      fingerprint: async () => [],
      watchFactory: watch.factory,
      debounceMs: 5_000
    });

    watch.emit("escape/SKILL.md"); // realpath leaves the root
    watch.emit("../outside/evil/SKILL.md"); // never under the root at all
    watch.emit("alpha/SKILL.md.bak"); // the reconciler's own backup
    watch.emit(null); // rename event with no filename
    await vi.advanceTimersByTimeAsync(10_000);

    expect(wakes).toEqual([]);
    watcher.close();
  });

  it("suppresses the echo of a file the daemon itself just wrote, then wakes on a real edit", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T10:00:00.000Z"));
    const path = seedPersonalSkill(root, "alpha", "# alpha v1\n");
    const watch = fakeWatch();
    const wakes: string[] = [];

    const watcher = createSkillTreeWatcher({
      homeDir: root,
      onChange: (reason) => wakes.push(reason),
      fingerprint: async () => [],
      watchFactory: watch.factory,
      debounceMs: 1_000,
      selfEchoWindowMs: 2_000
    });

    watcher.noteSelfWrite([path]);
    watch.emit("alpha/SKILL.md");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(wakes).toEqual([]); // same bytes we wrote, inside the window ⇒ echo

    writeFileSync(path, "# alpha v2 — a human edit\n", "utf8");
    watch.emit("alpha/SKILL.md");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(wakes).toEqual(["watch"]); // different bytes ⇒ a real change, never suppressed
    watcher.close();
  });

  it("rebaseline() refreshes the poll baseline WITHOUT claiming on-disk bytes as self-written", async () => {
    // Review MINOR-1: the first cut fed every post-cycle SKILL.md into the self-echo set, so a human
    // edit that landed WHILE the cycle ran was suppressed as "ours" for the echo window.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T10:00:00.000Z"));
    const path = seedPersonalSkill(root, "alpha", "# edited by a human mid-cycle\n");
    const watch = fakeWatch();
    const wakes: string[] = [];
    const watcher = createSkillTreeWatcher({
      homeDir: root,
      onChange: (reason) => wakes.push(reason),
      fingerprint: async () => [{ path, hash: "whatever-is-on-disk" }],
      watchFactory: watch.factory,
      debounceMs: 100,
      selfEchoWindowMs: 2_000
    });

    await watcher.rebaseline();
    watch.emit("alpha/SKILL.md");
    await vi.advanceTimersByTimeAsync(200);

    expect(wakes).toEqual(["watch"]); // the human edit still wakes the daemon
    watcher.close();
  });

  it("stops suppressing once the self-echo window lapses", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T10:00:00.000Z"));
    const path = seedPersonalSkill(root, "alpha", "# alpha v1\n");
    const watch = fakeWatch();
    const wakes: string[] = [];

    const watcher = createSkillTreeWatcher({
      homeDir: root,
      onChange: (reason) => wakes.push(reason),
      fingerprint: async () => [],
      watchFactory: watch.factory,
      debounceMs: 100,
      selfEchoWindowMs: 2_000
    });

    watcher.noteSelfWrite([path]);
    await vi.advanceTimersByTimeAsync(2_001); // window lapses
    watch.emit("alpha/SKILL.md");
    await vi.advanceTimersByTimeAsync(200);

    expect(wakes).toEqual(["watch"]);
    watcher.close();
  });

  it("falls back to a non-committing fingerprint poll when recursive watching is unsupported", async () => {
    vi.useFakeTimers();
    seedPersonalSkill(root, "alpha", "# alpha\n");
    let snapshot: SkillWatchFingerprint[] = [{ path: join(personalRoot(root), "alpha", "SKILL.md"), hash: "aaa" }];
    let fingerprintCalls = 0;
    const wakes: string[] = [];

    const watcher = createSkillTreeWatcher({
      homeDir: root,
      onChange: (reason) => wakes.push(reason),
      fingerprint: async () => {
        fingerprintCalls += 1;
        return snapshot;
      },
      watchFactory: () => {
        const error = new Error("recursive watching is not supported on this platform");
        (error as NodeJS.ErrnoException).code = "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM";
        throw error;
      },
      pollIntervalMs: DEFAULT_SKILL_WATCH_POLL_INTERVAL_MS
    });

    expect(watcher.status).toBe("polling");
    expect(watcher.detail).toContain("recursive watch unavailable");
    await vi.advanceTimersByTimeAsync(0); // let the baseline promise settle
    expect(fingerprintCalls).toBeGreaterThan(0);

    await vi.advanceTimersByTimeAsync(DEFAULT_SKILL_WATCH_POLL_INTERVAL_MS);
    expect(wakes).toEqual([]); // unchanged tree ⇒ no wake

    snapshot = [{ path: join(personalRoot(root), "alpha", "SKILL.md"), hash: "bbb" }];
    await vi.advanceTimersByTimeAsync(DEFAULT_SKILL_WATCH_POLL_INTERVAL_MS);
    expect(wakes).toEqual(["poll"]);

    // Baseline advanced with the observed tree, so the same state does not re-fire forever.
    await vi.advanceTimersByTimeAsync(DEFAULT_SKILL_WATCH_POLL_INTERVAL_MS);
    expect(wakes).toEqual(["poll"]);
    watcher.close();
  });

  it("close() closes the underlying handle and drops a pending debounce", async () => {
    vi.useFakeTimers();
    seedPersonalSkill(root, "alpha", "# alpha\n");
    const watch = fakeWatch();
    const wakes: string[] = [];

    const watcher = createSkillTreeWatcher({
      homeDir: root,
      onChange: (reason) => wakes.push(reason),
      fingerprint: async () => [],
      watchFactory: watch.factory,
      debounceMs: 5_000
    });

    watch.emit("alpha/SKILL.md");
    watcher.close();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(watch.closed).toBe(1);
    expect(wakes).toEqual([]);
    watcher.close(); // idempotent
    expect(watch.closed).toBe(1);
  });

  it("close() also stops the poll interval, not just the watch handle", async () => {
    vi.useFakeTimers();
    seedPersonalSkill(root, "alpha", "# alpha\n");
    let fingerprintCalls = 0;
    const watcher = createSkillTreeWatcher({
      homeDir: root,
      onChange: () => {
        throw new Error("must not wake after close");
      },
      fingerprint: async () => {
        fingerprintCalls += 1;
        return [];
      },
      watchFactory: () => {
        throw new Error("recursive watching unsupported");
      },
      pollIntervalMs: 1_000
    });
    expect(watcher.status).toBe("polling");
    await vi.advanceTimersByTimeAsync(0);
    const afterBaseline = fingerprintCalls;

    watcher.close();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(fingerprintCalls).toBe(afterBaseline); // no further polls were issued
  });

  it("wakes exactly once for an acknowledged edit and remains quiet afterward", async () => {
    vi.useFakeTimers();
    const file = seedPersonalSkill(root, "alpha", "# alpha v1\n");
    const watch = fakeWatch();
    const wakes: string[] = [];
    const watcher = createSkillTreeWatcher({
      homeDir: root,
      onChange: (reason) => wakes.push(reason),
      fingerprint: async () => [],
      watchFactory: watch.factory,
      debounceMs: 1_000
    });
    try {
      writeFileSync(file, "# alpha v2\n", "utf8");
      watch.emit("alpha/SKILL.md");
      expect(readFileSync(file, "utf8")).toBe("# alpha v2\n");
      await vi.advanceTimersByTimeAsync(999);
      expect(wakes).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(wakes).toEqual(["watch"]);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(wakes).toEqual(["watch"]);
    } finally {
      watcher.close();
    }
  });

  it("delivers native filesystem events into the same debounce path", async () => {
    vi.useFakeTimers();
    const file = seedPersonalSkill(root, "alpha", "# alpha v1\n");
    let acknowledge!: () => void;
    const delivered = new Promise<void>((resolve) => { acknowledge = resolve; });
    let handle: ReturnType<typeof nativeWatch> | undefined;
    const wakes: string[] = [];
    const watcher = createSkillTreeWatcher({
      homeDir: root,
      onChange: (reason) => wakes.push(reason),
      fingerprint: async () => [],
      debounceMs: 1_000,
      watchFactory: (watchedRoot, listener) => {
        handle = nativeWatch(watchedRoot, { recursive: true }, (event, filename) => {
          const name = filename?.toString() ?? null;
          listener(event, name);
          if (name?.replaceAll("\\", "/") === "alpha/SKILL.md") acknowledge();
        });
        return handle;
      }
    });
    if (watcher.status === "polling") {
      watcher.close();
      return; // recursive-watch-unavailable fallback is asserted separately
    }
    expect(watcher.status).toBe("watching");
    // fs.watch has no ready event. Reissue the same logical save until the OS acknowledges it;
    // neither arming nor FSEvents batch latency consumes the fake debounce clock. This interval
    // drives native I/O only; correctness waits for the event, never a fixed settling delay.
    const save = () => writeFileSync(file, "# alpha v2\n", "utf8");
    const writes = nativeInterval(save, 25);
    try {
      save();
      await delivered;
      clearNativeInterval(writes);
      const closed = once(handle!, "close");
      handle!.close();
      await closed;
      expect(wakes).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(wakes).toEqual(["watch"]);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(wakes).toEqual(["watch"]);
    } finally {
      clearNativeInterval(writes);
      watcher.close();
    }
  }, 30_000);
});

describe("skill watch state file", () => {
  it("round-trips a state record and rejects a malformed one", () => {
    writeSkillWatchState(root, {
      status: "watching",
      root: personalRoot(root),
      updatedAt: "2026-09-12T10:00:00.000Z",
      pid: 4242
    });

    expect(readSkillWatchState(root)).toEqual({
      status: "watching",
      root: personalRoot(root),
      updatedAt: "2026-09-12T10:00:00.000Z",
      pid: 4242
    });

    writeFileSync(skillWatchStatePath(root), "{not json", "utf8");
    expect(readSkillWatchState(root)).toBeUndefined();
  });

  it("reports off for a stale record when no daemon is live", () => {
    writeSkillWatchState(root, {
      status: "watching",
      root: personalRoot(root),
      updatedAt: "2026-09-12T10:00:00.000Z"
    });

    // No pidfile ⇒ nothing is watching, whatever the orphaned record claims.
    expect(resolveSkillWatchStatus(root, new Date("2026-09-12T10:00:01.000Z"))).toBe("off");
  });
});

describe("runSyncDaemon — personal-tree watcher lifecycle", () => {
  function captureNewSignalListeners(): { fire(signal: "SIGINT" | "SIGTERM"): void; cleanup(): void } {
    const before = {
      SIGINT: new Set(process.listeners("SIGINT")),
      SIGTERM: new Set(process.listeners("SIGTERM"))
    };
    const added = (signal: "SIGINT" | "SIGTERM"): Array<(...args: unknown[]) => void> =>
      process.listeners(signal).filter((listener) => !before[signal].has(listener)) as Array<(...args: unknown[]) => void>;
    return {
      fire(signal) {
        for (const listener of added(signal)) listener();
      },
      cleanup() {
        for (const signal of ["SIGINT", "SIGTERM"] as const) {
          for (const listener of added(signal)) process.removeListener(signal, listener);
        }
      }
    };
  }

  async function flushDaemonMicrotasks(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }

  function stubController(): SyncDaemonController {
    return {
      acquire: vi.fn(() => true),
      cycle: vi.fn(async () => ({ scopes: 1, idleExit: false, takenOver: false })),
      heartbeat: vi.fn(() => "written" as const),
      workspaceIds: vi.fn(() => []),
      release: vi.fn()
    };
  }

  it("runs exactly one skill cycle per coalesced burst and reports it in the watcher state", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T10:00:00.000Z"));
    const signals = captureNewSignalListeners();
    seedPersonalSkill(root, "alpha", "# alpha\n");
    upsertSyncScope(
      syncScopeRegistryPath(root),
      { cacheDir: join(root, "repo", ".serai", "cache"), workspaceId: "ws_demo", projectId: "proj_serai" },
      new Date("2026-09-12T10:00:00.000Z")
    );
    const watch = fakeWatch();
    const store = new InMemoryHubStore(createEmptyDataset(), { clone: false }) as unknown as SyncDaemonStore;
    const realtimeClient: RealtimeClientLike = { channel: vi.fn(), removeChannel: vi.fn() };
    const skillCycles: SkillSyncCycleInput[] = [];
    let daemon: Promise<Awaited<ReturnType<typeof runSyncDaemon>>> | undefined;

    try {
      daemon = runSyncDaemon({
        homeDir: root,
        ttlMs: 10_000_000,
        heartbeatIntervalMs: 10_000_000,
        idleExitCycles: 1_000,
        store,
        realtimeClient,
        onForceExit: () => {},
        createController: () => stubController(),
        skillWatchFactory: watch.factory,
        skillWatchDebounceMs: 5_000,
        skillFingerprint: async () => [],
        runSkillSyncCycle: async (input) => {
          skillCycles.push(input);
          return { ok: true, pushed: 1, conflicts: 0 };
        }
      });
      await flushDaemonMicrotasks();

      expect(readSkillWatchState(root)?.status).toBe("watching");
      expect(skillCycles).toEqual([]); // the boot cycle is a sync cycle, not a skill cycle

      watch.emit("alpha/SKILL.md");
      watch.emit("alpha/SKILL.md");
      watch.emit("alpha/references/notes.md");
      await vi.advanceTimersByTimeAsync(4_999);
      expect(skillCycles).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      await flushDaemonMicrotasks();
      await vi.advanceTimersByTimeAsync(50);
      await flushDaemonMicrotasks();

      expect(skillCycles).toHaveLength(1);
      expect(skillCycles[0]?.reason).toBe("watch");
      expect(skillCycles[0]?.homeDir).toBe(root);
      expect(skillCycles[0]?.scopes.map((scope) => scope.workspaceId)).toEqual(["ws_demo"]);
      const state = readSkillWatchState(root);
      expect(state?.lastCycle).toMatchObject({ reason: "watch", ok: true, pushed: 1, conflicts: 0 });
    } finally {
      signals.fire("SIGTERM");
      if (daemon) await daemon.catch(() => undefined);
      signals.cleanup();
      vi.useRealTimers();
    }
  });

  it("closes the watcher on stop() and marks the persisted watcher state off", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T10:00:00.000Z"));
    const signals = captureNewSignalListeners();
    seedPersonalSkill(root, "alpha", "# alpha\n");
    const watch = fakeWatch();
    const store = new InMemoryHubStore(createEmptyDataset(), { clone: false }) as unknown as SyncDaemonStore;
    const realtimeClient: RealtimeClientLike = { channel: vi.fn(), removeChannel: vi.fn() };
    let daemon: Promise<Awaited<ReturnType<typeof runSyncDaemon>>> | undefined;

    try {
      daemon = runSyncDaemon({
        homeDir: root,
        ttlMs: 10_000_000,
        heartbeatIntervalMs: 10_000_000,
        idleExitCycles: 1_000,
        store,
        realtimeClient,
        onForceExit: () => {},
        createController: () => stubController(),
        skillWatchFactory: watch.factory,
        skillFingerprint: async () => [],
        runSkillSyncCycle: async () => ({ ok: true })
      });
      await flushDaemonMicrotasks();
      expect(watch.closed).toBe(0);

      signals.fire("SIGTERM");
      await expect(daemon).resolves.toEqual({ started: true });

      expect(watch.closed).toBe(1);
      expect(readSkillWatchState(root)?.status).toBe("off");
      expect(readSkillWatchState(root)?.detail).toBe("daemon stopped");
    } finally {
      signals.fire("SIGTERM");
      if (daemon) await daemon.catch(() => undefined);
      signals.cleanup();
      vi.useRealTimers();
    }
  });

  it("re-arms the watcher on the heartbeat once the personal root appears, and persists the flip", async () => {
    // Review MAJOR-5: the daemon must not need a restart for a fresh host's first personal skill.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T10:00:00.000Z"));
    const signals = captureNewSignalListeners();
    const watch = fakeWatch();
    const store = new InMemoryHubStore(createEmptyDataset(), { clone: false }) as unknown as SyncDaemonStore;
    const realtimeClient: RealtimeClientLike = { channel: vi.fn(), removeChannel: vi.fn() };
    let daemon: Promise<Awaited<ReturnType<typeof runSyncDaemon>>> | undefined;

    try {
      daemon = runSyncDaemon({
        homeDir: root, // root exists, but ~/.agents/skills does NOT yet
        ttlMs: 10_000_000,
        heartbeatIntervalMs: 1_000,
        idleExitCycles: 1_000,
        store,
        realtimeClient,
        onForceExit: () => {},
        createController: () => stubController(),
        skillWatchFactory: watch.factory,
        skillFingerprint: async () => [],
        runSkillSyncCycle: async () => ({ ok: true })
      });
      await flushDaemonMicrotasks();

      expect(readSkillWatchState(root)?.status).toBe("off");
      expect(watch.watchedRoots).toEqual([]);

      seedPersonalSkill(root, "alpha", "# alpha\n");
      await vi.advanceTimersByTimeAsync(1_000);
      await flushDaemonMicrotasks();

      expect(watch.watchedRoots).toEqual([personalRoot(root)]);
      expect(readSkillWatchState(root)?.status).toBe("watching");

      // And back again when the tree is removed, so doctor never claims to watch a gone root.
      rmSync(personalRoot(root), { recursive: true, force: true });
      await vi.advanceTimersByTimeAsync(1_000);
      await flushDaemonMicrotasks();

      expect(readSkillWatchState(root)?.status).toBe("off");
      expect(watch.closed).toBe(1);
    } finally {
      signals.fire("SIGTERM");
      if (daemon) await daemon.catch(() => undefined);
      signals.cleanup();
      vi.useRealTimers();
    }
  });

  it("does not attach a real watcher for an injected-runtime caller that omits homeDir", async () => {
    // Review MINOR-6: `homeDir` defaults to `homedir()`, so a future test that forgets it would have
    // watched the operator's real ~/.agents/skills and written their ~/.serai state file.
    vi.useFakeTimers();
    const signals = captureNewSignalListeners();
    const watch = fakeWatch();
    const store = new InMemoryHubStore(createEmptyDataset(), { clone: false }) as unknown as SyncDaemonStore;
    const realtimeClient: RealtimeClientLike = { channel: vi.fn(), removeChannel: vi.fn() };
    let daemon: Promise<Awaited<ReturnType<typeof runSyncDaemon>>> | undefined;

    try {
      daemon = runSyncDaemon({
        // no homeDir on purpose
        ttlMs: 10_000_000,
        heartbeatIntervalMs: 10_000_000,
        idleExitCycles: 1_000,
        store,
        realtimeClient,
        onForceExit: () => {},
        createController: () => stubController(),
        skillWatchFactory: watch.factory,
        skillFingerprint: async () => []
      });
      await flushDaemonMicrotasks();

      expect(watch.watchedRoots).toEqual([]);
    } finally {
      signals.fire("SIGTERM");
      if (daemon) await daemon.catch(() => undefined);
      signals.cleanup();
      vi.useRealTimers();
    }
  });

  it("still attaches when homeDir is explicit even with an injected runtime", async () => {
    vi.useFakeTimers();
    const signals = captureNewSignalListeners();
    seedPersonalSkill(root, "alpha", "# alpha\n");
    const watch = fakeWatch();
    const store = new InMemoryHubStore(createEmptyDataset(), { clone: false }) as unknown as SyncDaemonStore;
    const realtimeClient: RealtimeClientLike = { channel: vi.fn(), removeChannel: vi.fn() };
    let daemon: Promise<Awaited<ReturnType<typeof runSyncDaemon>>> | undefined;

    try {
      daemon = runSyncDaemon({
        homeDir: root,
        ttlMs: 10_000_000,
        heartbeatIntervalMs: 10_000_000,
        idleExitCycles: 1_000,
        store,
        realtimeClient,
        onForceExit: () => {},
        createController: () => stubController(),
        skillWatchFactory: watch.factory,
        skillFingerprint: async () => []
      });
      await flushDaemonMicrotasks();

      expect(watch.watchedRoots).toEqual([personalRoot(root)]);
    } finally {
      signals.fire("SIGTERM");
      if (daemon) await daemon.catch(() => undefined);
      signals.cleanup();
      vi.useRealTimers();
    }
  });

  it("leaves no watcher at all when skillWatch is disabled", async () => {
    vi.useFakeTimers();
    const signals = captureNewSignalListeners();
    seedPersonalSkill(root, "alpha", "# alpha\n");
    const watch = fakeWatch();
    const store = new InMemoryHubStore(createEmptyDataset(), { clone: false }) as unknown as SyncDaemonStore;
    const realtimeClient: RealtimeClientLike = { channel: vi.fn(), removeChannel: vi.fn() };
    let daemon: Promise<Awaited<ReturnType<typeof runSyncDaemon>>> | undefined;

    try {
      daemon = runSyncDaemon({
        homeDir: root,
        ttlMs: 10_000_000,
        heartbeatIntervalMs: 10_000_000,
        idleExitCycles: 1_000,
        store,
        realtimeClient,
        onForceExit: () => {},
        createController: () => stubController(),
        skillWatch: false,
        skillWatchFactory: watch.factory
      });
      await flushDaemonMicrotasks();

      expect(watch.watchedRoots).toEqual([]);
      expect(readSkillWatchState(root)).toBeUndefined();
    } finally {
      signals.fire("SIGTERM");
      if (daemon) await daemon.catch(() => undefined);
      signals.cleanup();
      vi.useRealTimers();
    }
  });
});

// The watcher's containment check decides which events may wake the daemon, which self-written
// files it remembers, and whether a re-armed root has left HOME. Windows behaviour is exercised
// through the path-API seam (`path.win32`), so it runs on every host: there `relative()` answers
// with an absolute path for a target on another drive or share, which starts with neither `..` nor
// a separator.
describe("runDefaultSkillSyncCycle", () => {
  it("returns error when no sync scope is provided", async () => {
    const outcome = await runDefaultSkillSyncCycle({
      homeDir: root,
      scopes: [],
      reason: "watch"
    });
    expect(outcome).toEqual({ ok: false, error: "no registered sync scope" });
  });

  it("returns error when no agent identity exists on the host", async () => {
    const outcome = await runDefaultSkillSyncCycle({
      homeDir: root,
      scopes: [{ cacheDir: join(root, "cache"), workspaceId: "ws_test", projectId: "proj_test" }],
      reason: "watch"
    });
    expect(outcome).toEqual({ ok: false, error: "no agent identity on this host" });
  });

  it("records an unmanaged Codex skill as queued in an isolated initialized runtime", async () => {
    const homeDir = join(root, "home");
    mkdirSync(homeDir);
    writeAgentConfig(homeDir, {
      token: "sat_test_token",
      agentId: "agent_codex",
      enrollmentId: "enr_fixture",
      surface: "codex",
      hubUrl: "https://hub.invalid",
      createdAt: "2026-10-13T00:00:00.000Z"
    }, "codex");
    const body = "---\nname: alpha\ndescription: Inspect the alpha fixture.\n---\n\n# Alpha\n\nInspect the local fixture and report its state.\n";
    const skillPath = seedPersonalSkill(homeDir, "alpha", body);
    const runtimeUrl = new URL("../src/runtime-store.ts", import.meta.url).href;
    const daemonUrl = new URL("../src/sync-daemon.ts", import.meta.url).href;
    const scriptPath = join(root, "skill-sync-cycle.mts");
    writeFileSync(scriptPath, `
      import { initializeRuntimeStoreForRoot } from ${JSON.stringify(runtimeUrl)};
      import { runDefaultSkillSyncCycle } from ${JSON.stringify(daemonUrl)};
      const store = initializeRuntimeStoreForRoot(process.cwd(), undefined, { repositoryAuthority: false });
      const input = {
        homeDir: process.env.FIXTURE_HOME,
        scopes: [{ cacheDir: process.env.FIXTURE_CACHE, workspaceId: "ws_demo", projectId: "proj_serai" }],
        reason: "watch"
      };
      const beforeIds = new Set(store.snapshot().skills.map(skill => skill.id));
      const outcome = await runDefaultSkillSyncCycle(input);
      console.log(JSON.stringify({
        outcome,
        newSkills: store.snapshot().skills.filter(skill => !beforeIds.has(skill.id)),
        states: store.snapshot().skillSyncStates.filter(state => state.slug === "alpha")
      }));
    `);
    const { stdout, stderr } = await promisify(execFile)(process.execPath, ["--import", resolveTsxLoaderUrl(), scriptPath], {
      cwd: root,
      timeout: 60_000,
      env: {
        ...process.env,
        ...isolatedHomeEnvironment(homeDir),
        TSX_TSCONFIG_PATH: fileURLToPath(new URL("../tsconfig.source.json", import.meta.url)),
        SERAI_RUNTIME_MODE: "demo",
        SERAI_STORE_MODE: "jsonl",
        SERAI_STORE_PATH: join(root, "store.jsonl"),
        SERAI_SKILL_FORGE_EMBEDDING_PROVIDER: "deterministic",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_AGENT_CONFIG_PATH: "",
        SERAI_AGENT_TOKEN: "",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        FIXTURE_HOME: homeDir,
        FIXTURE_CACHE: join(root, "cache")
      }
    });
    expect(stderr).toBe("");
    const result = JSON.parse(stdout);
    expect(result.outcome).toEqual({ ok: true, writtenPaths: [], pushed: 0, conflicts: 0 });
    expect(result.newSkills).toEqual([]);
    expect(result.states).toHaveLength(1);
    expect(result.states[0]).toMatchObject({
      workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex",
      slug: "alpha", rootPath: join(homeDir, ".agents", "skills", "alpha"), status: "queued"
    });
    const persisted = new JsonlHubStore(createEmptyDataset(), join(root, "store.jsonl"));
    expect(persisted.snapshot().skillSyncStates.filter(state => state.slug === "alpha")).toEqual(result.states);
    expect(readFileSync(skillPath, "utf8")).toBe(body);
  }, 60_000);
});

describe("isInsideRoot under the Windows path grammar", () => {
  const root = "C:\\Users\\dev\\.agents\\skills";

  it.each([
    ["another drive", "D:\\Users\\dev\\.agents\\skills\\pkg\\SKILL.md"],
    ["another drive, same tail as the root", "D:\\Users\\dev\\.agents\\skills"],
    ["a drive root", "D:\\"],
    ["a share", "\\\\server\\share\\skills\\pkg\\SKILL.md"],
    ["a sibling directory", "C:\\Users\\dev\\.agents\\skills-other\\pkg"],
    ["the parent directory", "C:\\Users\\dev\\.agents"],
    ["a dot-dot escape", "C:\\Users\\dev\\.agents\\skills\\..\\plugins\\pkg"]
  ])("puts %s outside the root", (_label, candidate) => {
    expect(isInsideRoot(win32.resolve(candidate), root, win32)).toBe(false);
  });

  it.each([
    ["the root itself", "C:\\Users\\dev\\.agents\\skills"],
    ["a child", "C:\\Users\\dev\\.agents\\skills\\pkg"],
    ["a deep child", "C:\\Users\\dev\\.agents\\skills\\pkg\\references\\a.md"],
    ["a child spelled with another drive-letter case", "c:\\Users\\dev\\.agents\\skills\\pkg"],
    ["a child whose name starts with a dot", "C:\\Users\\dev\\.agents\\skills\\.hidden"]
  ])("keeps %s inside the root", (_label, candidate) => {
    expect(isInsideRoot(candidate, root, win32)).toBe(true);
  });

  it("treats a share root the same way", () => {
    const share = "\\\\server\\share\\skills";
    expect(isInsideRoot("\\\\server\\share\\skills\\pkg", share, win32)).toBe(true);
    expect(isInsideRoot("\\\\server\\other\\skills\\pkg", share, win32)).toBe(false);
    expect(isInsideRoot("C:\\skills\\pkg", share, win32)).toBe(false);
  });

  it.each([
    ["the root itself", "/home/dev/.agents/skills", true],
    ["a child", "/home/dev/.agents/skills/pkg/SKILL.md", true],
    ["a child whose name starts with a dot", "/home/dev/.agents/skills/.hidden", true],
    ["a sibling directory", "/home/dev/.agents/skills-other", false],
    ["the parent directory", "/home/dev/.agents", false],
    ["an unrelated tree", "/srv/skills/pkg", false],
    ["the filesystem root", "/", false]
  ])("gives the same answer as before under the POSIX grammar for %s", (_label, candidate, inside) => {
    expect(isInsideRoot(candidate, "/home/dev/.agents/skills", posix)).toBe(inside);
    // The grammar of the host this suite runs on is the default.
    if (process.platform !== "win32") expect(isInsideRoot(candidate, "/home/dev/.agents/skills")).toBe(inside);
  });
});
