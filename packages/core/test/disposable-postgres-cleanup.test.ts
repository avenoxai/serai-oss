// The teardown half of the disposable PostgreSQL helper, proven without a PostgreSQL: the stale
// directory sweep runs against an injected temp root, clock, uid and liveness probe, and the
// exit/signal registry against an injected process object, so nothing here starts a server or
// signals the test runner.

import { EventEmitter } from "node:events";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createDisposableCleanupRegistry,
  STALE_DISPOSABLE_DIR_MAX_AGE_MS,
  sweepStaleDisposablePostgresDirs,
  type CleanupProcess
} from "./helpers/disposable-postgres.js";

const HOUR_MS = 60 * 60 * 1000;
const posixOnly = process.platform === "win32" ? describe.skip : describe;

let sandbox: string;
let root: string;
let outside: string;
const uid = process.getuid?.();

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "serai-sweep-unit-"));
  root = join(sandbox, "tmp-root");
  outside = join(sandbox, "outside");
  mkdirSync(root);
  mkdirSync(outside);
});
afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

/** The instant the sweep measures an entry's age from. */
function stamp(path: string): number {
  const stats = lstatSync(path);
  return Math.max(stats.mtimeMs, stats.ctimeMs);
}

function makeDir(name: string, parent = root): string {
  const path = join(parent, name);
  mkdirSync(path, { recursive: true });
  return path;
}

/** A clock safely past the one-hour threshold for everything the test just created. */
function wellAfter(...paths: string[]): number {
  return Math.max(...paths.map(stamp)) + 2 * HOUR_MS;
}

posixOnly("sweepStaleDisposablePostgresDirs", () => {
  it("defaults the threshold to one hour", () => {
    expect(STALE_DISPOSABLE_DIR_MAX_AGE_MS).toBe(HOUR_MS);
  });

  it.each([
    ["cluster directory", "serai-chain-pg-Ab12Cd"],
    ["socket directory", "serai-chain-pg-s-Ab12Cd"],
    ["probe home", "serai-pg-probe-Ab12Cd"]
  ])("removes a stale %s with everything inside it", (_label, name) => {
    const path = makeDir(name);
    mkdirSync(join(path, "data", "base"), { recursive: true });
    writeFileSync(join(path, "data", "base", "1"), "page");
    writeFileSync(join(path, "postgres.log"), "log");

    const result = sweepStaleDisposablePostgresDirs({ roots: [root], now: wellAfter(path), uid, isProcessAlive: () => false });

    expect(result.removed).toEqual([path]);
    expect(result.kept).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  it("keeps an entry aged exactly the threshold and removes it one millisecond later", () => {
    const path = makeDir("serai-chain-pg-Edge00");
    const created = stamp(path);

    const atThreshold = sweepStaleDisposablePostgresDirs({ roots: [root], now: created + HOUR_MS, uid, isProcessAlive: () => false });
    expect(atThreshold.removed).toEqual([]);
    expect(atThreshold.kept).toEqual([{ path, reason: "too-recent" }]);
    expect(existsSync(path)).toBe(true);

    const justPast = sweepStaleDisposablePostgresDirs({ roots: [root], now: created + HOUR_MS + 1, uid, isProcessAlive: () => false });
    expect(justPast.removed).toEqual([path]);
    expect(existsSync(path)).toBe(false);
  });

  it("honours an injected threshold and treats a clock behind the entry as too recent", () => {
    const path = makeDir("serai-chain-pg-Clock0");
    const created = stamp(path);

    expect(sweepStaleDisposablePostgresDirs({ roots: [root], now: created - 5 * HOUR_MS, uid }).kept)
      .toEqual([{ path, reason: "too-recent" }]);
    expect(sweepStaleDisposablePostgresDirs({ roots: [root], now: Number.NaN, uid }).kept)
      .toEqual([{ path, reason: "too-recent" }]);
    expect(sweepStaleDisposablePostgresDirs({ roots: [root], now: created + 11, uid, maxAgeMs: 10, isProcessAlive: () => false }).removed)
      .toEqual([path]);
  });

  it.each([
    "serai-chain-pg-",
    "serai-chain-pg-Ab12C",
    "serai-chain-pg-Ab12Cd7",
    "serai-chain-pg-Ab12C_",
    "serai-chain-pg-x-Ab12Cd",
    "serai-chain-pg-s-Ab12Cd.bak",
    "xserai-chain-pg-Ab12Cd",
    "Serai-chain-pg-Ab12Cd",
    "serai-pg-probe-Ab12Cd-old",
    "serai-readiness-public-Ab12Cd",
    "serai-chain-pg-Ab12Cd\n"
  ])("never touches or reports a directory named %j", (name) => {
    const path = makeDir(name);
    writeFileSync(join(path, "keep"), "mine");

    const result = sweepStaleDisposablePostgresDirs({ roots: [root], now: wellAfter(path), uid, isProcessAlive: () => false });

    expect(result).toEqual({ removed: [], kept: [] });
    expect(readFileSync(join(path, "keep"), "utf8")).toBe("mine");
  });

  it("does not follow an own-named symlink, and leaves its target intact", () => {
    const target = makeDir("precious", outside);
    writeFileSync(join(target, "data"), "do not delete");
    const link = join(root, "serai-chain-pg-Link00");
    symlinkSync(target, link, "dir");

    const result = sweepStaleDisposablePostgresDirs({ roots: [root], now: wellAfter(target) + HOUR_MS, uid, isProcessAlive: () => false });

    expect(result.removed).toEqual([]);
    expect(result.kept).toEqual([{ path: link, reason: "not-a-directory" }]);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(target, "data"), "utf8")).toBe("do not delete");
  });

  it("keeps an own-named regular file", () => {
    const file = join(root, "serai-pg-probe-File00");
    writeFileSync(file, "not a directory");

    const result = sweepStaleDisposablePostgresDirs({ roots: [root], now: wellAfter(file), uid });

    expect(result.kept).toEqual([{ path: file, reason: "not-a-directory" }]);
    expect(readFileSync(file, "utf8")).toBe("not a directory");
  });

  it("removes a stale directory without following a symlink inside it", () => {
    const target = makeDir("precious", outside);
    writeFileSync(join(target, "data"), "do not delete");
    const path = makeDir("serai-chain-pg-Inner0");
    symlinkSync(target, join(path, "escape"), "dir");

    const result = sweepStaleDisposablePostgresDirs({ roots: [root], now: wellAfter(path, target), uid, isProcessAlive: () => false });

    expect(result.removed).toEqual([path]);
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(join(target, "data"), "utf8")).toBe("do not delete");
  });

  it("keeps a directory another uid owns", () => {
    const path = makeDir("serai-chain-pg-Other0");

    const result = sweepStaleDisposablePostgresDirs({ roots: [root], now: wellAfter(path), uid: (uid ?? 0) + 1, isProcessAlive: () => false });

    expect(result.removed).toEqual([]);
    expect(result.kept).toEqual([{ path, reason: "foreign-owner" }]);
    expect(existsSync(path)).toBe(true);
  });

  it("sweeps nothing when the platform reports no uid", () => {
    const path = makeDir("serai-chain-pg-NoUid0");

    expect(sweepStaleDisposablePostgresDirs({ roots: [root], now: wellAfter(path), uid: undefined })).toEqual({ removed: [], kept: [] });
    expect(existsSync(path)).toBe(true);
  });

  it("only considers direct children of a root", () => {
    const nested = makeDir("serai-chain-pg-Deep00", makeDir("unrelated"));

    const result = sweepStaleDisposablePostgresDirs({ roots: [root], now: wellAfter(nested), uid, isProcessAlive: () => false });

    expect(result).toEqual({ removed: [], kept: [] });
    expect(existsSync(nested)).toBe(true);
  });

  it("sweeps each root once and skips a root that does not exist", () => {
    const second = join(sandbox, "second-root");
    mkdirSync(second);
    const first = makeDir("serai-chain-pg-RootA0");
    const other = makeDir("serai-chain-pg-s-RootB0", second);

    const result = sweepStaleDisposablePostgresDirs({
      roots: [root, join(sandbox, "missing"), second, root],
      now: wellAfter(first, other),
      uid,
      isProcessAlive: () => false
    });

    expect(result.removed).toEqual([first, other]);
    expect(result.kept).toEqual([]);
  });

  describe("a postmaster that is still running", () => {
    it.each([
      ["the cluster's postmaster.pid", "serai-chain-pg-Live00", join("data", "postmaster.pid"), "4242\n/data\n1700000000\n"],
      ["the socket lock file", "serai-chain-pg-s-Live00", ".s.PGSQL.55432.lock", "4242\n/data\n"]
    ])("keeps a stale directory while %s names a live process", (_label, name, pidFile, body) => {
      const path = makeDir(name);
      mkdirSync(join(path, "data"), { recursive: true });
      writeFileSync(join(path, pidFile), body);
      const probed: number[] = [];
      const now = wellAfter(path, join(path, "data"));

      const whileAlive = sweepStaleDisposablePostgresDirs({
        roots: [root], now, uid, isProcessAlive: (pid) => { probed.push(pid); return pid === 4242; }
      });
      expect(whileAlive.removed).toEqual([]);
      expect(whileAlive.kept).toEqual([{ path, reason: "live-postmaster" }]);
      expect(probed).toEqual([4242]);
      expect(existsSync(join(path, pidFile))).toBe(true);

      const onceDead = sweepStaleDisposablePostgresDirs({ roots: [root], now, uid, isProcessAlive: () => false });
      expect(onceDead.removed).toEqual([path]);
      expect(existsSync(path)).toBe(false);
    });

    it.each([
      ["empty", ""],
      ["not a number", "postgres\n"],
      ["negative", "-1\n"],
      ["zero", "0\n"],
      ["a pid with trailing text", "4242 extra\n"],
      ["longer than any pid", "12345678901\n"]
    ])("does not probe a pid file whose first line is %s", (_label, body) => {
      const path = makeDir("serai-chain-pg-BadPid");
      mkdirSync(join(path, "data"));
      writeFileSync(join(path, "data", "postmaster.pid"), body);
      const probed: number[] = [];

      const result = sweepStaleDisposablePostgresDirs({
        roots: [root], now: wellAfter(path, join(path, "data")), uid, isProcessAlive: (pid) => { probed.push(pid); return true; }
      });

      expect(probed).toEqual([]);
      expect(result.removed).toEqual([path]);
    });

    it("does not read a pid through a symlinked pid file", () => {
      const realPidFile = join(outside, "someone-elses.pid");
      writeFileSync(realPidFile, "4242\n");
      const path = makeDir("serai-chain-pg-PidLnk");
      mkdirSync(join(path, "data"));
      symlinkSync(realPidFile, join(path, "data", "postmaster.pid"));
      const probed: number[] = [];

      const result = sweepStaleDisposablePostgresDirs({
        roots: [root], now: wellAfter(path, join(path, "data"), realPidFile), uid, isProcessAlive: (pid) => { probed.push(pid); return true; }
      });

      expect(probed).toEqual([]);
      expect(result.removed).toEqual([path]);
      expect(readFileSync(realPidFile, "utf8")).toBe("4242\n");
    });

    it("falls back to a real signal-0 probe: this process is alive, so its directory stays", () => {
      const path = makeDir("serai-chain-pg-Self00");
      mkdirSync(join(path, "data"));
      writeFileSync(join(path, "data", "postmaster.pid"), `${process.pid}\n`);

      const result = sweepStaleDisposablePostgresDirs({ roots: [root], now: wellAfter(path, join(path, "data")), uid });

      expect(result.kept).toEqual([{ path, reason: "live-postmaster" }]);
      expect(existsSync(path)).toBe(true);
    });
  });
});

class FakeProcess extends EventEmitter {
  readonly pid = 4711;
  readonly kills: Array<[number, NodeJS.Signals]> = [];
  kill(pid: number, signal: NodeJS.Signals): boolean {
    this.kills.push([pid, signal]);
    return true;
  }
}

function listenerCounts(target: FakeProcess): Record<string, number> {
  return { exit: target.listenerCount("exit"), SIGINT: target.listenerCount("SIGINT"), SIGTERM: target.listenerCount("SIGTERM") };
}

describe("createDisposableCleanupRegistry", () => {
  let target: FakeProcess;
  let ran: string[];
  beforeEach(() => {
    target = new FakeProcess();
    ran = [];
  });
  const registryFor = () => createDisposableCleanupRegistry(target satisfies CleanupProcess);

  it("installs nothing until a cleanup is registered, then one listener per event however many register", () => {
    const registry = registryFor();
    expect(listenerCounts(target)).toEqual({ exit: 0, SIGINT: 0, SIGTERM: 0 });

    registry.register(() => ran.push("a"));
    registry.register(() => ran.push("b"));

    expect(listenerCounts(target)).toEqual({ exit: 1, SIGINT: 1, SIGTERM: 1 });
    expect(registry.pending()).toBe(2);
    expect(ran).toEqual([]);
  });

  it("removes its listeners when the last cleanup unregisters, and reinstalls for the next one", () => {
    const registry = registryFor();
    const first = registry.register(() => ran.push("a"));
    const second = registry.register(() => ran.push("b"));

    first();
    expect(listenerCounts(target)).toEqual({ exit: 1, SIGINT: 1, SIGTERM: 1 });
    second();
    second();
    expect(listenerCounts(target)).toEqual({ exit: 0, SIGINT: 0, SIGTERM: 0 });
    expect(registry.pending()).toBe(0);

    registry.register(() => ran.push("c"));
    expect(listenerCounts(target)).toEqual({ exit: 1, SIGINT: 1, SIGTERM: 1 });
    target.emit("exit", 0);
    expect(ran).toEqual(["c"]);
  });

  it.each(["SIGINT", "SIGTERM"] as const)("on %s runs every cleanup once, in order, then re-sends the signal to itself", (signal) => {
    const registry = registryFor();
    registry.register(() => ran.push("a"));
    registry.register(() => ran.push("b"));

    target.emit(signal, signal);

    expect(ran).toEqual(["a", "b"]);
    expect(target.kills).toEqual([[4711, signal]]);
    expect(listenerCounts(target)).toEqual({ exit: 0, SIGINT: 0, SIGTERM: 0 });
    expect(registry.pending()).toBe(0);

    // The re-sent signal and the eventual exit find nothing left to do.
    target.emit(signal, signal);
    target.emit("exit", 0);
    expect(ran).toEqual(["a", "b"]);
    expect(target.kills).toHaveLength(1);
  });

  it("leaves the decision to another listener on the same signal instead of re-sending it", () => {
    const registry = registryFor();
    const other: string[] = [];
    target.on("SIGTERM", () => other.push("runner"));
    registry.register(() => ran.push("a"));

    target.emit("SIGTERM", "SIGTERM");

    expect(ran).toEqual(["a"]);
    expect(other).toEqual(["runner"]);
    expect(target.kills).toEqual([]);
    expect(target.listenerCount("SIGTERM")).toBe(1);
  });

  it("on exit runs the cleanups and sends no signal", () => {
    const registry = registryFor();
    registry.register(() => ran.push("a"));

    target.emit("exit", 0);

    expect(ran).toEqual(["a"]);
    expect(target.kills).toEqual([]);
    expect(listenerCounts(target)).toEqual({ exit: 0, SIGINT: 0, SIGTERM: 0 });
  });

  it("does not run a cleanup that already unregistered", () => {
    const registry = registryFor();
    const stopped = registry.register(() => ran.push("stopped"));
    registry.register(() => ran.push("live"));
    stopped();

    target.emit("SIGINT", "SIGINT");

    expect(ran).toEqual(["live"]);
  });

  it("keeps cleaning up after one cleanup throws, and still re-sends the signal", () => {
    const registry = registryFor();
    registry.register(() => { ran.push("a"); throw new Error("pg_ctl is gone"); });
    registry.register(() => ran.push("b"));

    expect(() => target.emit("SIGTERM", "SIGTERM")).not.toThrow();

    expect(ran).toEqual(["a", "b"]);
    expect(target.kills).toEqual([[4711, "SIGTERM"]]);
  });
});
