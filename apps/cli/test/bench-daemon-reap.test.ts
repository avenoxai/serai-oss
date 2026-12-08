import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonPidfilePath } from "../src/agent-config.js";
import { readProcessCommandLine, reapBenchDaemonHome, withBenchDaemonHome } from "../src/handlers/bench.js";
import { shouldEnsureSessionSyncDaemon } from "../src/handlers/session.js";

function writePidfile(homeDir: string, pid = 4242): void {
  const path = daemonPidfilePath(homeDir);
  mkdirSync(join(homeDir, ".serai"), { recursive: true });
  writeFileSync(path, JSON.stringify({
    pid,
    startedAt: "2026-07-12T00:00:00.000Z",
    heartbeatAt: "2026-07-12T00:00:00.000Z"
  }));
}

// Fixture run homes must never outlive the test that created them. The helpers under test
// delete the home themselves on the happy path (that removal is exactly what the assertions
// below pin), but a throw before that finally block — or a failure in the setup above it —
// would otherwise strand an mkdtemp directory in TMPDIR for the rest of the suite run.
const fixtureHomes: string[] = [];

function makeFixtureHome(prefix: string): string {
  const homeDir = mkdtempSync(join(tmpdir(), prefix));
  fixtureHomes.push(homeDir);
  return homeDir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const homeDir of fixtureHomes.splice(0)) {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

describe("process command line read", () => {
  // Never print or snapshot a command line: only its presence and the abstention reason are asserted.
  it.skipIf(process.platform === "win32")("reads this process and does not abstain", () => {
    const read = readProcessCommandLine(process.pid);
    expect(read.abstained).toBeUndefined();
    expect(typeof read.command).toBe("string");
    expect(read.command?.length).toBeGreaterThan(0);
  });

  it.skipIf(process.platform === "win32")("abstains as ps-rejected for a pid that has exited", () => {
    const exited = spawnSync(process.execPath, ["-e", ""]);
    expect(exited.status).toBe(0);
    expect(readProcessCommandLine(exited.pid)).toEqual({ abstained: "ps-rejected" });
  });

  // The platform is pinned so the `ps` reader is the one under test on every host; without it a
  // Windows host would take the CIM branch, which does not look at PATH.
  it("abstains as ps-unavailable when no ps is on PATH", () => {
    vi.stubEnv("PATH", makeFixtureHome("serai-bench-no-ps-"));
    expect(readProcessCommandLine(process.pid, { platform: "linux" })).toEqual({ abstained: "ps-unavailable" });
  });

  it.each([
    ["zero", 0],
    ["negative", -4242],
    ["fractional", 42.5],
    ["NaN", Number.NaN],
    ["beyond the safe integer range", Number.MAX_SAFE_INTEGER + 2]
  ])("spawns nothing and abstains for a pid that is %s", (_label, pid) => {
    const run = vi.fn();
    expect(readProcessCommandLine(pid, { platform: "linux", run })).toEqual({ abstained: "ps-rejected" });
    expect(readProcessCommandLine(pid, { platform: "win32", run })).toEqual({ abstained: "cim-rejected" });
    expect(run).not.toHaveBeenCalled();
  });

  describe.each(["linux", "darwin"] as const)("with ps on %s", (platform) => {
    it("asks ps for exactly one pid and trims the answer", () => {
      const run = vi.fn(() => ({ status: 0, stdout: "  node fixture-entry --flag\n" }));
      expect(readProcessCommandLine(4242, { platform, run })).toEqual({ command: "node fixture-entry --flag" });
      expect(run.mock.calls).toEqual([["ps", ["-p", "4242", "-o", "command="]]]);
    });

    it.each([
      ["ps cannot be started", { error: new Error("spawn ps ENOENT"), status: null, stdout: "" }, "ps-unavailable"],
      ["ps exits non-zero", { status: 1, stdout: "" }, "ps-rejected"],
      ["ps prints only whitespace", { status: 0, stdout: " \n" }, "ps-empty"]
    ] as const)("abstains when %s", (_label, result, abstained) => {
      expect(readProcessCommandLine(4242, { platform, run: () => result })).toEqual({ abstained });
    });

    it("abstains as ps-unavailable when the runner throws", () => {
      expect(readProcessCommandLine(4242, { platform, run: () => { throw new Error("EAGAIN"); } })).toEqual({ abstained: "ps-unavailable" });
    });
  });

  describe("with CIM on win32", () => {
    const platform = "win32" as const;
    const encode = (text: string): string => Buffer.from(text, "utf8").toString("base64");
    const answered = (stdout: string) => () => ({ status: 0, stdout });

    it("asks Windows PowerShell by absolute path for exactly one pid, with no profile and no prompt", () => {
      const run = vi.fn(answered(`${encode("node hub sync-daemon")}\r\n`));

      expect(readProcessCommandLine(4242, { platform, run, env: { SystemRoot: "D:\\WinNT" } })).toEqual({ command: "node hub sync-daemon" });

      expect(run).toHaveBeenCalledTimes(1);
      const [executable, args] = run.mock.calls[0] as unknown as [string, string[]];
      expect(executable).toBe("D:\\WinNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
      expect(args.slice(0, 4)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
      expect(args).toHaveLength(5);
      expect(args[4]).toContain("Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = 4242'");
      expect(args[4]).toContain("ToBase64String");
      // The script is one argv element passed without a shell; a double quote would end it early.
      expect(args[4]).not.toContain('"');
    });

    it.each([
      ["SystemRoot is unset", {}],
      ["SystemRoot is blank", { SystemRoot: " " }]
    ])("uses the default Windows directory when %s, never a PATH lookup", (_label, env) => {
      const run = vi.fn(answered(encode("node hub")));
      readProcessCommandLine(4242, { platform, run, env });
      expect((run.mock.calls[0] as unknown as [string])[0]).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    });

    // A relative SystemRoot would make the executable relative to the working directory.
    it.each([
      ["a bare name", "Windows"],
      ["the current directory", "."],
      ["a parent-relative path", "..\\Windows"],
      ["drive-relative", "D:WinNT"]
    ])("ignores a SystemRoot that is %s and uses the default Windows directory", (_label, systemRoot) => {
      const run = vi.fn(answered(encode("node hub")));
      readProcessCommandLine(4242, { platform, run, env: { SystemRoot: systemRoot } });
      expect((run.mock.calls[0] as unknown as [string])[0]).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    });

    it("honours the upper-case SYSTEMROOT spelling of a copied environment", () => {
      const run = vi.fn(answered(encode("node hub")));
      readProcessCommandLine(4242, { platform, run, env: { SYSTEMROOT: "E:\\Win" } });
      expect((run.mock.calls[0] as unknown as [string])[0]).toBe("E:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    });

    it("returns a command line with quotes, backslashes and non-ASCII characters exactly", () => {
      const command = '"C:\\Program Files\\nodejs\\node.exe" C:\\hub\\hub.mjs sync-daemon --homeDir "C:\\Users\\Zo\u00eb \u00c7elik\\serai-bench-home-1"';
      expect(readProcessCommandLine(4242, { platform, run: answered(encode(command)) })).toEqual({ command });
    });

    it.each([
      ["PowerShell cannot be started", { error: new Error("spawn ENOENT"), status: null, stdout: "" }, "cim-unavailable"],
      ["the read times out", { error: new Error("spawnSync ETIMEDOUT"), status: null, stdout: "" }, "cim-unavailable"],
      ["the CIM query fails", { status: 1, stdout: "" }, "cim-rejected"],
      ["the process is gone or its command line is withheld", { status: 0, stdout: "\r\n" }, "cim-empty"],
      ["the command line is only whitespace", { status: 0, stdout: encode("   ") }, "cim-empty"],
      ["the output is not base64", { status: 0, stdout: "node hub sync-daemon --homeDir C:\\x" }, "cim-rejected"],
      ["the output is more than one token", { status: 0, stdout: `${encode("node a")}\r\n${encode("node b")}` }, "cim-rejected"],
      ["the base64 is truncated", { status: 0, stdout: encode("node hub sync-daemon").slice(0, -3) }, "cim-rejected"],
      ["the base64 has non-canonical padding bits", { status: 0, stdout: "QR==" }, "cim-rejected"],
      ["the bytes are not UTF-8", { status: 0, stdout: Buffer.from([0x6e, 0xff, 0xfe, 0x6f]).toString("base64") }, "cim-rejected"]
    ] as const)("abstains when %s", (_label, result, abstained) => {
      expect(readProcessCommandLine(4242, { platform, run: () => result })).toEqual({ abstained });
    });

    it("abstains as cim-unavailable when the runner throws", () => {
      expect(readProcessCommandLine(4242, { platform, run: () => { throw new Error("EAGAIN"); } })).toEqual({ abstained: "cim-unavailable" });
    });
  });
});

describe("bench daemon lifecycle", () => {
  it("identity-checks the pidfile owner, escalates TERM to KILL, and removes the run home", async () => {
    const homeDir = makeFixtureHome("serai-bench-home-reap-");
    writePidfile(homeDir);
    const signals: Array<[number, NodeJS.Signals]> = [];
    let aliveChecks = 0;

    await reapBenchDaemonHome(homeDir, {
      commandForPid: () => `node hub sync-daemon --surface codex --homeDir ${homeDir}`,
      isAlive: () => {
        aliveChecks += 1;
        return aliveChecks < 5;
      },
      signal: (pid, signal) => signals.push([pid, signal]),
      sleep: async () => undefined,
      termGraceMs: 2,
      pollMs: 1
    });

    expect(signals).toEqual([[4242, "SIGTERM"], [4242, "SIGKILL"]]);
    expect(existsSync(homeDir)).toBe(false);
  });

  it.skipIf(process.platform === "win32").each([
    ["an unquoted value", (alias: string) => `--homeDir ${alias}`],
    ["a double-quoted value", (alias: string) => `--homeDir \"${alias}\"`],
    ["a single-quoted equals value", (alias: string) => `--homeDir='${alias}'`]
  ])("reaps a daemon whose %s names the run home through a symlink", async (_label, homeFlag) => {
    const homeDir = makeFixtureHome("serai-bench-home-real-");
    const aliasRoot = makeFixtureHome("serai-bench-home-alias-root-");
    const alias = join(aliasRoot, "run-home");
    symlinkSync(homeDir, alias, "dir");
    writePidfile(homeDir);
    const signals: Array<[number, NodeJS.Signals]> = [];
    let aliveChecks = 0;

    await reapBenchDaemonHome(homeDir, {
      commandForPid: () => `node hub sync-daemon ${homeFlag(alias)}`,
      isAlive: () => { aliveChecks += 1; return aliveChecks < 2; },
      signal: (pid, signal) => signals.push([pid, signal]),
      sleep: async () => undefined,
      termGraceMs: 2,
      pollMs: 1
    });

    expect(signals).toEqual([[4242, "SIGTERM"]]);
    expect(existsSync(homeDir)).toBe(false);
  });

  // The symlinked spelling widens what counts as this run's daemon, so everything that is not
  // provably the same directory must still read as foreign: nothing is signalled.
  it.skipIf(process.platform === "win32").each([
    ["a symlink to a different directory", (ctx: { alias: string }) => `node hub sync-daemon --homeDir ${ctx.alias}`, "other"],
    ["a dangling symlink", (ctx: { alias: string }) => `node hub sync-daemon --homeDir ${ctx.alias}`, "dangling"],
    // Resolves to the run home from this process's directory; the daemon's directory is unknown.
    ["a relative spelling of the symlink", (ctx: { alias: string }) => `node hub sync-daemon --homeDir ${relative(process.cwd(), ctx.alias)}`, "home"],
    ["the symlink under another flag", (ctx: { alias: string }) => `node hub sync-daemon --workDir ${ctx.alias}`, "home"],
    ["a home flag with no value", () => "node hub sync-daemon --homeDir", "home"],
    ["an empty quoted home value", () => `node hub sync-daemon --homeDir ""`, "home"],
    ["the symlink on a process that is not a sync daemon", (ctx: { alias: string }) => `node hub other-verb --homeDir ${ctx.alias}`, "home"]
  ] as const)("never signals a pid whose command line carries %s", async (_label, commandFor, aliasTarget) => {
    const homeDir = makeFixtureHome("serai-bench-home-real-");
    const otherDir = makeFixtureHome("serai-bench-home-other-");
    const aliasRoot = makeFixtureHome("serai-bench-home-alias-root-");
    const alias = join(aliasRoot, "run-home");
    symlinkSync(aliasTarget === "home" ? homeDir : aliasTarget === "other" ? otherDir : join(aliasRoot, "missing"), alias, "dir");
    writePidfile(homeDir);
    const signal = vi.fn();
    const command = commandFor({ alias });
    // The textual rule must not be what refuses these: none spells the run home literally.
    expect(command).not.toContain(homeDir);

    await reapBenchDaemonHome(homeDir, { commandForPid: () => command, isAlive: () => true, signal });

    expect(signal).not.toHaveBeenCalled();
    expect(existsSync(otherDir)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("reaps a daemon that spells the run home through a symlinked parent directory", async () => {
    const homeDir = makeFixtureHome("serai-bench-home-real-");
    const aliasRoot = makeFixtureHome("serai-bench-home-alias-root-");
    const parentAlias = join(aliasRoot, "tmp-alias");
    symlinkSync(dirname(homeDir), parentAlias, "dir");
    writePidfile(homeDir);
    const signals: Array<[number, NodeJS.Signals]> = [];
    let aliveChecks = 0;

    await reapBenchDaemonHome(homeDir, {
      commandForPid: () => `node hub sync-daemon --surface codex --homeDir ${join(parentAlias, basename(homeDir))}`,
      isAlive: () => { aliveChecks += 1; return aliveChecks < 2; },
      signal: (pid, signal) => signals.push([pid, signal]),
      sleep: async () => undefined,
      termGraceMs: 2,
      pollMs: 1
    });

    expect(signals).toEqual([[4242, "SIGTERM"]]);
    expect(existsSync(homeDir)).toBe(false);
  });

  it("never signals a pid whose command line does not belong to the run home", async () => {
    const homeDir = makeFixtureHome("serai-bench-home-mismatch-");
    writePidfile(homeDir);
    const signal = vi.fn();

    await reapBenchDaemonHome(homeDir, {
      commandForPid: () => "node unrelated-worker.js",
      isAlive: () => true,
      signal
    });

    expect(signal).not.toHaveBeenCalled();
    expect(existsSync(homeDir)).toBe(false);
  });

  // Deleting the run home is destructive, so it needs the same proof as the signal: either the
  // daemon is gone, or the pid was shown to be something else. "Could not tell" keeps the home.
  it.each([
    ["undefined", undefined],
    ["an empty string", ""]
  ])("keeps the run home and signals nothing when the live pid's command line reads as %s", async (_label, command) => {
    const homeDir = makeFixtureHome("serai-bench-home-unreadable-");
    writePidfile(homeDir);
    const signal = vi.fn();
    const removeHome = vi.fn();

    await reapBenchDaemonHome(homeDir, { commandForPid: () => command, isAlive: () => true, signal, removeHome, onHomePreserved: vi.fn() });

    expect(signal).not.toHaveBeenCalled();
    expect(removeHome).not.toHaveBeenCalled();
    expect(existsSync(daemonPidfilePath(homeDir))).toBe(true);
  });

  // A pid that exits while its command line is being read answers "unreadable" too. That daemon
  // is gone, so the home is garbage: it must not be kept, reported, or signalled.
  it("removes the run home when the pid whose command line was unreadable has exited by then", async () => {
    const homeDir = makeFixtureHome("serai-bench-home-exited-mid-read-");
    writePidfile(homeDir);
    const signal = vi.fn();
    const onHomePreserved = vi.fn();
    const isAlive = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);

    await reapBenchDaemonHome(homeDir, { commandForPid: () => undefined, isAlive, signal, onHomePreserved });

    expect(isAlive.mock.calls).toEqual([[4242], [4242]]);
    expect(signal).not.toHaveBeenCalled();
    expect(onHomePreserved).not.toHaveBeenCalled();
    expect(existsSync(homeDir)).toBe(false);
  });

  // The shapes a Windows command line takes: a quoted interpreter path, an unquoted home without
  // whitespace, and a home quoted because it contains a space. Ownership proof is platform-neutral.
  it.each([
    ["an unquoted run home", (home: string) => `"C:\\Program Files\\nodejs\\node.exe" C:\\hub\\hub.mjs sync-daemon --surface codex --homeDir ${home}`],
    ["a quoted run home", (home: string) => `"C:\\Program Files\\nodejs\\node.exe" C:\\hub\\hub.mjs sync-daemon --surface codex --homeDir "${home}"`]
  ])("reaps a daemon whose Windows-shaped command line names the run home as %s", async (_label, commandFor) => {
    const homeDir = makeFixtureHome(_label === "an unquoted run home"
      ? "serai-bench-home-win-shape-"
      : "serai-bench-home win-shape-");
    writePidfile(homeDir);
    const signals: Array<[number, NodeJS.Signals]> = [];
    let aliveChecks = 0;

    await reapBenchDaemonHome(homeDir, {
      commandForPid: () => commandFor(homeDir),
      isAlive: () => { aliveChecks += 1; return aliveChecks < 2; },
      signal: (pid, signal) => signals.push([pid, signal]),
      sleep: async () => undefined,
      termGraceMs: 2,
      pollMs: 1
    });

    expect(signals).toEqual([[4242, "SIGTERM"]]);
    expect(existsSync(homeDir)).toBe(false);
  });

  it.each([
    ["names another run home", (_home: string) => "node.exe C:\\hub\\hub.mjs sync-daemon --surface codex --homeDir C:\\Temp\\serai-bench-home-zzz"],
    ["names the run home but is not a sync daemon", (home: string) => `node.exe C:\\hub\\hub.mjs bench-run --homeDir ${home}`],
    ["only resembles the verb", (home: string) => `node.exe C:\\hub\\not-sync-daemon.mjs --homeDir ${home}`]
  ])("never signals a live pid whose command line %s", async (_label, commandFor) => {
    const homeDir = makeFixtureHome("serai-bench-home-foreign-");
    writePidfile(homeDir);
    const signal = vi.fn();

    await reapBenchDaemonHome(homeDir, { commandForPid: () => commandFor(homeDir), isAlive: () => true, signal });

    expect(signal).not.toHaveBeenCalled();
  });

  it("tells the caller which home was kept, for which pid, and nothing about the command line", async () => {
    const homeDir = makeFixtureHome("serai-bench-home-preserved-hook-");
    writePidfile(homeDir);
    const onHomePreserved = vi.fn();

    await reapBenchDaemonHome(homeDir, { commandForPid: () => undefined, isAlive: () => true, signal: vi.fn(), onHomePreserved });

    expect(onHomePreserved.mock.calls).toEqual([[{ pid: 4242, homeDir, reason: "argv-unreadable" }]]);
  });

  it("does not report a kept home when the home is removed", async () => {
    const homeDir = makeFixtureHome("serai-bench-home-preserved-silent-");
    writePidfile(homeDir);
    const onHomePreserved = vi.fn();

    await reapBenchDaemonHome(homeDir, { commandForPid: () => "node unrelated-worker.js", isAlive: () => true, signal: vi.fn(), onHomePreserved });

    expect(onHomePreserved).not.toHaveBeenCalled();
    expect(existsSync(homeDir)).toBe(false);
  });

  it("reports a kept home on stderr by default, with the default reader's abstention and no command line", async () => {
    const homeDir = makeFixtureHome("serai-bench-home-preserved-stderr-");
    // This process is the live pidfile pid; with no ps on PATH its command line cannot be read.
    writePidfile(homeDir, process.pid);
    // POSIX finds `ps` on PATH; Windows finds PowerShell under SystemRoot. Point both at an empty
    // directory so the default reader cannot start on either.
    const emptyDir = makeFixtureHome("serai-bench-no-ps-");
    vi.stubEnv("PATH", emptyDir);
    vi.stubEnv("SystemRoot", emptyDir);
    const abstained = process.platform === "win32" ? "cim-unavailable" : "ps-unavailable";
    const written: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { written.push(String(chunk)); return true; });
    const signal = vi.fn();

    await reapBenchDaemonHome(homeDir, { signal });

    expect(signal).not.toHaveBeenCalled();
    expect(existsSync(homeDir)).toBe(true);
    expect(written.filter((line) => line.startsWith("bench:"))).toEqual([
      `bench: kept run home ${homeDir}: sync daemon pid ${process.pid} is alive and its command line `
      + `could not be read (${abstained}). Remove the directory once that process has exited.\n`
    ]);
  });

  it("keeps the run home when the owned daemon survives SIGKILL, and still throws", async () => {
    const homeDir = makeFixtureHome("serai-bench-home-unkillable-");
    writePidfile(homeDir);
    const signals: NodeJS.Signals[] = [];

    await expect(reapBenchDaemonHome(homeDir, {
      commandForPid: () => `node hub sync-daemon --homeDir ${homeDir}`,
      isAlive: () => true,
      signal: (_pid, signal) => signals.push(signal),
      sleep: async () => undefined,
      termGraceMs: 2,
      pollMs: 1
    })).rejects.toThrow(/^Bench sync daemon 4242 did not exit after SIGKILL\.$/);

    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(existsSync(daemonPidfilePath(homeDir))).toBe(true);
  });

  it.each([
    ["the pidfile pid is dead", true, () => false],
    ["there is no pidfile", false, () => true]
  ])("removes the run home without reading any command line when %s", async (_label, withPidfile, isAlive) => {
    const homeDir = makeFixtureHome("serai-bench-home-gone-");
    if (withPidfile) writePidfile(homeDir);
    const commandForPid = vi.fn();
    const signal = vi.fn();

    await reapBenchDaemonHome(homeDir, { commandForPid, isAlive, signal });

    expect(commandForPid).not.toHaveBeenCalled();
    expect(signal).not.toHaveBeenCalled();
    expect(existsSync(homeDir)).toBe(false);
  });

  it("keeps the run home through withBenchDaemonHome and still returns the run's result", async () => {
    const homeDir = makeFixtureHome("serai-bench-home-wrapper-");
    writePidfile(homeDir);
    const signal = vi.fn();

    await expect(withBenchDaemonHome(homeDir, async () => "ok", {
      commandForPid: () => undefined,
      isAlive: () => true,
      signal,
      onHomePreserved: vi.fn()
    })).resolves.toBe("ok");

    expect(signal).not.toHaveBeenCalled();
    expect(existsSync(homeDir)).toBe(true);
  });

  it.each([
    ["success", async () => "ok"],
    ["bootstrap failure", async () => { throw new Error("bootstrap failed"); }],
    ["adapter failure", async () => { throw new Error("adapter failed"); }],
    ["event append failure", async () => { throw new Error("event append failed"); }],
    ["interrupt", async () => { throw Object.assign(new Error("interrupted"), { code: "SIGINT" }); }]
  ])("removes the run home after %s", async (_label, run) => {
    const homeDir = makeFixtureHome("serai-bench-home-finally-");
    await withBenchDaemonHome(homeDir, run).catch(() => undefined);
    expect(existsSync(homeDir)).toBe(false);
  });

  it("defaults daemon supervision off for store-backed tests and bench homes, with explicit opt-in", () => {
    expect(shouldEnsureSessionSyncDaemon({ env: { SERAI_STORE_PATH: "/tmp/test-store.jsonl" } })).toBe(false);
    expect(shouldEnsureSessionSyncDaemon({ env: {}, homeDir: "/tmp/serai-bench-home-run-1" })).toBe(false);
    expect(shouldEnsureSessionSyncDaemon({
      env: { SERAI_STORE_PATH: "/tmp/test-store.jsonl", SERAI_SYNC_DAEMON: "1" },
      homeDir: "/tmp/serai-bench-home-run-1"
    })).toBe(true);
    expect(shouldEnsureSessionSyncDaemon({ env: {}, homeDir: "/Users/test" })).toBe(true);
  });
});
