import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { isOwnedBenchDaemonCommand } from "../src/handlers/bench.js";
import { daemonPidfilePath } from "../src/agent-config.js";
import {
  defaultDoctorReapDeps,
  reapOrphanBenchDaemons,
  withDoctorReap,
  type DoctorReapCensus,
  type DoctorReapDeps,
  type DoctorReapSkipReason
} from "../src/doctor-reap.js";

const HOME = "/tmp/serai-bench-home-a";

function census(overrides: Partial<DoctorReapCensus> = {}): DoctorReapCensus {
  return {
    orphanBenchHomes: [{ homeDir: HOME, pid: 4242, status: "live" }],
    unownedDetachedSyncDaemons: [{ pid: 4242 }],
    ...overrides
  };
}

function deps(overrides: Partial<DoctorReapDeps> = {}): DoctorReapDeps & { signals: Array<[number, string]> } {
  const signals: Array<[number, string]> = [];
  return {
    signals,
    readPid: () => 4242,
    isAlive: () => true,
    commandForPid: () => `node hub sync-daemon --homeDir ${HOME}`,
    isOwned: (command, homeDir) => command.includes(homeDir),
    signal: (pid, signal) => {
      signals.push([pid, signal]);
    },
    ...overrides
  };
}

describe("reapOrphanBenchDaemons", () => {
  it("sends SIGTERM once when census, pidfile, liveness and command line all agree", () => {
    const witnesses = deps();
    const report = reapOrphanBenchDaemons(census(), witnesses);
    expect(report).toEqual({
      signal: "SIGTERM",
      signalled: 1,
      skipped: 0,
      results: [{ homeDir: HOME, pid: 4242, outcome: "signalled" }]
    });
    expect(witnesses.signals).toEqual([[4242, "SIGTERM"]]);
  });

  const skipCases: Array<[string, DoctorReapCensus, Partial<DoctorReapDeps>, DoctorReapSkipReason]> = [
    ["a stale bench home", census({ orphanBenchHomes: [{ homeDir: HOME, pid: 4242, status: "stale" }] }), {}, "not-live"],
    ["a home with no pid", census({ orphanBenchHomes: [{ homeDir: HOME, status: "live" }] }), {}, "not-live"],
    ["pid 1", census({ orphanBenchHomes: [{ homeDir: HOME, pid: 1, status: "live" }], unownedDetachedSyncDaemons: [{ pid: 1 }] }), {}, "not-live"],
    ["a daemon that is not detached", census({ unownedDetachedSyncDaemons: [{ pid: 9999 }] }), {}, "not-detached"],
    ["a pidfile that now names another pid", census(), { readPid: () => 5151 }, "pidfile-changed"],
    ["a pidfile that is gone", census(), { readPid: () => undefined }, "pidfile-changed"],
    ["a pidfile read that throws", census(), { readPid: () => { throw new Error("EACCES"); } }, "pidfile-changed"],
    ["a process that already exited", census(), { isAlive: () => false }, "exited"],
    ["an unreadable command line", census(), { commandForPid: () => undefined }, "argv-unreadable"],
    ["a command line read that throws", census(), { commandForPid: () => { throw new Error("ps failed"); } }, "argv-unreadable"],
    ["a command line naming another home", census(), { commandForPid: () => "node hub sync-daemon --homeDir /tmp/other" }, "argv-not-owned"],
    ["a signal that fails", census(), { signal: () => { throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" }); } }, "signal-failed"]
  ];

  it.each(skipCases)("skips %s without signalling", (_label, input, override, reason) => {
    const signals: Array<[number, string]> = [];
    const witnesses = deps({ signal: (pid, signal) => { signals.push([pid, signal]); }, ...override });
    const report = reapOrphanBenchDaemons(input, witnesses);
    expect(report.signalled).toBe(0);
    expect(report.results).toEqual([expect.objectContaining({ homeDir: HOME, outcome: "skipped", reason })]);
    expect(signals).toEqual([]);
  });

  it.each([
    `node hub sync-daemon --homeDir ${HOME}-other`,
    `node hub sync-daemon --homeDir /tmp/other --note ${HOME}`,
    `node hub sync-daemon --note "--homeDir ${HOME}" --homeDir /tmp/other`,
    `node hub sync-daemon --homeDir ${HOME} --homeDir /tmp/other`
  ])("does not signal when the production ownership witness rejects %s", (command) => {
    const witnesses = deps({ commandForPid: () => command, isOwned: isOwnedBenchDaemonCommand });
    expect(reapOrphanBenchDaemons(census(), witnesses).results).toEqual([
      expect.objectContaining({ outcome: "skipped", reason: "argv-not-owned" })
    ]);
    expect(witnesses.signals).toEqual([]);
  });

  it("reports an empty census as nothing to do", () => {
    expect(reapOrphanBenchDaemons({ orphanBenchHomes: [], unownedDetachedSyncDaemons: [] }, deps()))
      .toEqual({ signal: "SIGTERM", signalled: 0, skipped: 0, results: [] });
  });

  it("decides each home on its own witnesses", () => {
    const report = reapOrphanBenchDaemons(census({
      orphanBenchHomes: [
        { homeDir: HOME, pid: 4242, status: "live" },
        { homeDir: "/tmp/serai-bench-home-b", pid: 4343, status: "live" }
      ],
      unownedDetachedSyncDaemons: [{ pid: 4242 }, { pid: 4343 }]
    }), deps({ readPid: (homeDir) => (homeDir === HOME ? 4242 : 4343), commandForPid: (pid) => `hub sync-daemon --homeDir ${pid === 4242 ? HOME : "/tmp/elsewhere"}` }));
    expect(report.results.map((result) => [result.pid, result.outcome, result.reason])).toEqual([
      [4242, "signalled", undefined],
      [4343, "skipped", "argv-not-owned"]
    ]);
  });
});

describe("withDoctorReap", () => {
  it("adds the report only when --reap ran", () => {
    const report = { verdict: "proceed" as const };
    expect(withDoctorReap(report, undefined)).toBe(report);
    const reap = reapOrphanBenchDaemons({ orphanBenchHomes: [], unownedDetachedSyncDaemons: [] }, deps());
    expect(withDoctorReap(report, reap)).toEqual({ verdict: "proceed", reap });
  });
});

describe("defaultDoctorReapDeps against real processes", () => {
  const children: ChildProcess[] = [];
  const roots: string[] = [];
  afterEach(() => {
    for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function benchHome(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-doctor-reap-")));
    roots.push(root);
    const home = join(root, "serai-bench-home-fixture");
    mkdirSync(home, { recursive: true });
    return home;
  }

  it("recognizes an exact home and a canonical alias, including quoted paths", () => {
    const home = benchHome();
    const alias = join(dirname(home), "alias with spaces");
    symlinkSync(home, alias, "dir");
    expect(isOwnedBenchDaemonCommand(`node hub sync-daemon --homeDir ${home}`, home)).toBe(true);
    expect(isOwnedBenchDaemonCommand(`node hub sync-daemon --homeDir="${alias}"`, home)).toBe(true);
    expect(isOwnedBenchDaemonCommand(`node hub sync-daemon --homeDir ${alias}`, alias)).toBe(false);
  });

  it("does not substitute a positional path for an empty quoted home flag", () => {
    const home = benchHome();
    expect(isOwnedBenchDaemonCommand(`node hub sync-daemon --homeDir "" ${home}`, home)).toBe(false);
  });

  async function daemonLike(homeDir: string): Promise<ChildProcess> {
    // A stand-in whose argv reads like a sync daemon for this home, and that only exits on a signal.
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "sync-daemon", "--homeDir", homeDir], { stdio: "ignore" });
    children.push(child);
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      child.once("spawn", () => resolveSpawn());
      child.once("error", rejectSpawn);
    });
    mkdirSync(dirname(daemonPidfilePath(homeDir)), { recursive: true });
    writeFileSync(daemonPidfilePath(homeDir), JSON.stringify({ pid: child.pid, startedAt: "2026-10-08T00:00:00.000Z" }));
    return child;
  }

  it("SIGTERMs a live process whose pidfile and command line name the bench home, and spares one that names another", async () => {
    const owned = benchHome();
    const other = benchHome();
    const ownedChild = await daemonLike(owned);
    const strangerChild = await daemonLike(other);
    // The second home's pidfile is rewritten to point at the first home's process: argv disagrees.
    writeFileSync(daemonPidfilePath(other), JSON.stringify({ pid: ownedChild.pid }));
    const exited = new Promise<NodeJS.Signals | null>((resolveExit) => ownedChild.once("exit", (_code, signal) => resolveExit(signal)));

    const report = reapOrphanBenchDaemons({
      orphanBenchHomes: [
        { homeDir: other, pid: ownedChild.pid!, status: "live" },
        { homeDir: owned, pid: ownedChild.pid!, status: "live" }
      ],
      unownedDetachedSyncDaemons: [{ pid: ownedChild.pid! }, { pid: strangerChild.pid! }]
    }, await defaultDoctorReapDeps());

    expect(report.results.map((result) => [result.homeDir, result.outcome, result.reason])).toEqual([
      [other, "skipped", "argv-not-owned"],
      [owned, "signalled", undefined]
    ]);
    expect(await exited).toBe("SIGTERM");
    expect(strangerChild.exitCode).toBeNull();
    expect(strangerChild.signalCode).toBeNull();
  }, 30_000);
});
