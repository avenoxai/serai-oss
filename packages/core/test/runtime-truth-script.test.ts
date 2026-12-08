import { execFile, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
// Pure planning only: importing this module never runs the runtime-truth entrypoint.
// @ts-expect-error Repository script is a JavaScript module without declarations.
import { planRemoteHeadCommand, runRemoteHeadCommand, splitPlainCommand } from "../../../scripts/remote-head-command.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const runtimeTruthScript = join(repoRoot, "scripts", "runtime-truth.mjs");

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeGit() {
  const root = mkdtempSync(join(tmpdir(), "serai-runtime-truth-"));
  tempDirs.push(root);
  const bin = join(root, "bin");
  const log = join(root, "git.log");
  const git = join(bin, "git");
  mkdirSync(bin);
  writeFileSync(log, "");
  writeFileSync(
    git,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$LOG_FILE"
if [ "$1" = "fetch" ] && [ "$2" = "origin" ] && [ "$3" = "+refs/heads/main:refs/remotes/origin/main" ]; then
  exit 0
fi
if [ "$1" = "rev-parse" ] && [ "$2" = "HEAD" ]; then
  printf '%s\\n' "$LOCAL_HEAD"
  exit 0
fi
if [ "$1" = "rev-parse" ] && [ "$2" = "origin/main" ]; then
  printf '%s\\n' "$ORIGIN_HEAD"
  exit 0
fi
if [ "$1" = "branch" ] && [ "$2" = "--show-current" ]; then
  printf 'main\\n'
  exit 0
fi
echo "unexpected git command: $*" >&2
exit 2
`
  );
  chmodSync(git, 0o755);
  const { SERAI_RUNTIME_PROBE_TIMEOUT_MS: _ambientTimeout, ...ambient } = process.env;
  return {
    root,
    log,
    env: {
      ...ambient,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      LOG_FILE: log,
      LOCAL_HEAD: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ORIGIN_HEAD: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    } as NodeJS.ProcessEnv
  };
}

function runWithFakeGit(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const { root, log, env } = fakeGit();
  const result = spawnSync(process.execPath, [runtimeTruthScript, ...args], {
    cwd: root,
    env: { ...env, ...extraEnv },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });

  return { result, gitLog: readFileSync(log, "utf8").trim().split("\n").filter(Boolean) };
}

/**
 * Run with `--remote-command`. `poisonSh` puts a `sh` first on PATH that records its arguments and
 * exits 9, so its log is exactly what the script handed to the shell and nothing else can have run.
 */
function runRemoteCommand(command: string, options: { poisonSh?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  const { root, env } = fakeGit();
  const shLog = join(root, "sh.log");
  writeFileSync(shLog, "");
  if (options.poisonSh) {
    const sh = join(root, "bin", "sh");
    writeFileSync(sh, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$SH_LOG"\nexit 9\n`);
    chmodSync(sh, 0o755);
  }
  const result = spawnSync(process.execPath, [runtimeTruthScript, "--remote-command", command, "--json"], {
    cwd: root,
    env: { ...env, SH_LOG: shLog, ...options.env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
  return { result, shLog: readFileSync(shLog, "utf8").trim().split("\n").filter(Boolean) };
}

/**
 * The same run without blocking this process, so a local TCP double can answer (or deliberately
 * not answer) while the script waits. `killAfterMs` is the test's own guard: a script that hangs
 * is killed and reports `status: null`, which no assertion below accepts.
 */
function runWithFakeGitAsync(args: string[], killAfterMs: number) {
  const { root, env } = fakeGit();
  const startedAt = Date.now();
  return new Promise<{ status: number | null; stdout: string; elapsedMs: number }>((resolveRun) => {
    execFile(
      process.execPath,
      [runtimeTruthScript, ...args],
      { cwd: root, env, encoding: "utf8", timeout: killAfterMs, killSignal: "SIGKILL" },
      (error, stdout) => {
        const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
        resolveRun({ status: code, stdout, elapsedMs: Date.now() - startedAt });
      }
    );
  });
}

/** A loopback listener that accepts a connection and then behaves as `onConnection` says. */
async function stallingServer(mode: "silent" | "headers-then-silence"): Promise<{ url: string; close: () => Promise<void> }> {
  const sockets = new Set<import("node:net").Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
    if (mode === "headers-then-silence") {
      // A complete response head promising a body that never arrives.
      socket.write("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 64\r\n\r\n{\"commit\":");
    }
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("stalling server did not bind a TCP port");
  return {
    url: `http://127.0.0.1:${address.port}/api/health`,
    close: () =>
      new Promise<void>((resolveClose) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolveClose());
      })
  };
}

function runWithoutGit(args: string[]) {
  const root = mkdtempSync(join(tmpdir(), "serai-runtime-truth-"));
  tempDirs.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin);

  return spawnSync(process.execPath, [runtimeTruthScript, ...args], {
    cwd: root,
    env: { ...process.env, PATH: bin },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
}

function jsonUrl(value: unknown) {
  return `data:application/json,${encodeURIComponent(JSON.stringify(value))}`;
}

const healthUrl = jsonUrl({ commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });

describe("runtime-truth script", () => {
  it("refreshes origin/main before strict origin comparison", () => {
    const { result, gitLog } = runWithFakeGit(["--expect-origin", "--json"]);

    expect(result.status).toBe(0);
    expect(gitLog[0]).toBe("fetch origin +refs/heads/main:refs/remotes/origin/main");
    expect(JSON.parse(result.stdout)).toMatchObject({
      checks: { originRefreshed: true, localMatchesOrigin: true },
      failures: []
    });
  });

  it("does not fetch origin for offline static runtime reports", () => {
    const { result, gitLog } = runWithFakeGit(["--json"]);

    expect(result.status).toBe(0);
    expect(gitLog).not.toContain("fetch origin +refs/heads/main:refs/remotes/origin/main");
    expect(JSON.parse(result.stdout)).toMatchObject({
      checks: { originRefreshed: null, localMatchesOrigin: true },
      failures: []
    });
  });

  // POSIX: the command always reaches `sh -c` verbatim, exactly as before the Windows work — a
  // plain one included. Nothing of ours classifies or re-splits it on the way.
  describe("remote head command", () => {
    const head = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    it.each([
      ["a plain command", "git rev-parse origin/main"],
      ["quoted words and repeated blanks", `git  'rev-parse'\t"origin/main"`],
      ["a pipeline", "git rev-parse origin/main | cat"],
      ["an expansion", "git rev-parse $SERAI_TEST_REMOTE_REF"],
      ["a leading assignment", "ORIGIN_HEAD=$ORIGIN_HEAD git rev-parse origin/main"],
      ["a builtin with a command list", "cd . && git rev-parse origin/main"]
    ])("evaluates %s through sh and resolves the remote head", (_label, command) => {
      const { result } = runRemoteCommand(command, { env: { SERAI_TEST_REMOTE_REF: "origin/main" } });

      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        remoteHead: head,
        checks: { remoteHeadResolved: true, remoteMatchesOrigin: true },
        failures: []
      });
    });

    it.each([
      ["a plain command", "git rev-parse origin/main"],
      ["quoted words and repeated blanks", `git  'rev-parse'\t"origin/main"`],
      ["a pipeline", "git rev-parse origin/main | cat"],
      ["a program that does not exist", "serai-no-such-remote-head-program --version"]
    ])("hands %s to sh -c verbatim and never spawns it directly", (_label, command) => {
      const { result, shLog } = runRemoteCommand(command, { poisonSh: true });

      expect(shLog).toEqual([`-c ${command}`]);
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        remoteHead: null,
        checks: { remoteHeadResolved: false, remoteMatchesOrigin: false },
        failures: ["remote head command failed"]
      });
    });

    it("reports a command whose head differs from origin/main", () => {
      const { result } = runRemoteCommand("git rev-parse HEAD", {
        env: { LOCAL_HEAD: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }
      });

      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        remoteHead: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        checks: { remoteHeadResolved: true, remoteMatchesOrigin: false },
        failures: ["remote head does not match origin/main"]
      });
    });

    it.each([
      ["a program that does not exist", "serai-no-such-remote-head-program --version"],
      ["a program that exits non-zero", "git not-a-fake-git-verb"]
    ])("fails the check for %s", (_label, command) => {
      const { result } = runRemoteCommand(command);

      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        remoteHead: null,
        checks: { remoteHeadResolved: false, remoteMatchesOrigin: false },
        failures: ["remote head command failed"]
      });
    });
  });

  // The win32 path: the only place a command is split by us rather than by a shell.
  describe("splitPlainCommand", () => {
    it.each([
      ["git rev-parse origin/main", ["git", "rev-parse", "origin/main"]],
      ["  git\trev-parse   HEAD  ", ["git", "rev-parse", "HEAD"]],
      ["ssh deploy@host.example 'git -C /srv/app rev-parse HEAD'", ["ssh", "deploy@host.example", "git -C /srv/app rev-parse HEAD"]],
      [`ssh host "cd /srv/app && git rev-parse HEAD"`, ["ssh", "host", "cd /srv/app && git rev-parse HEAD"]],
      [`/usr/bin/git --git-dir='/srv/my app'/.git rev-parse HEAD`, ["/usr/bin/git", "--git-dir=/srv/my app/.git", "rev-parse", "HEAD"]],
      ["tool '' \"\" -x=1,2", ["tool", "", "", "-x=1,2"]],
      [`tool '$HOME' 'a"b' "it's"`, ["tool", "$HOME", 'a"b', "it's"]]
    ])("splits %j into argv", (command, argv) => {
      expect(splitPlainCommand(command)).toEqual({ argv });
    });

    it.each([
      ["git rev-parse origin/main | cat", /unquoted character "\|"/u],
      ["git fetch && git rev-parse HEAD", /unquoted character "&"/u],
      ["git rev-parse HEAD; true", /unquoted character ";"/u],
      ["git rev-parse $REF", /unquoted character "\$"/u],
      ["git rev-parse `cat ref`", /unquoted character "`"/u],
      ["git rev-parse HEAD > out", /unquoted character ">"/u],
      ["~/bin/head-of main", /unquoted character "~"/u],
      ["ls *.txt", /unquoted character "\*"/u],
      ["git rev-parse HEAD # main", /unquoted character "#"/u],
      ["git rev-parse HEAD\ntrue", /unquoted character "\\n"/u],
      ["git rev\\-parse HEAD", /unquoted character "\\\\"/u],
      [`git rev-parse "$REF"`, /expansion or escape inside double quotes/u],
      [`git rev-parse "a\\"b"`, /expansion or escape inside double quotes/u],
      ["git rev-parse 'HEAD", /unterminated quote/u],
      [`git rev-parse "HEAD`, /unterminated quote/u],
      ["", /no program to run/u],
      [" \t ", /no program to run/u],
      ["'' rev-parse", /empty program name/u],
      ["GIT_DIR=/srv/app/.git git rev-parse HEAD", /leading variable assignment/u],
      ["cd /srv/app", /shell builtin or keyword "cd"/u],
      ["exec git rev-parse HEAD", /shell builtin or keyword "exec"/u],
      ["echo abc", /shell builtin or keyword "echo"/u]
    ])("defers %j to the shell", (command, reason) => {
      const split = splitPlainCommand(command);
      expect(split).not.toHaveProperty("argv");
      expect((split as { needsShell: string }).needsShell).toMatch(reason);
    });

    // First words bash (as `sh`), dash, ksh or zsh resolve themselves. A direct spawn of one of
    // these would look for a program of that name on PATH instead, so win32 refuses them.
    it.each([
      "chdir", "builtin", "select", "coproc", "pushd", "popd", "dirs", "shopt", "enable", "help", "history",
      "logout", "mapfile", "readarray", "caller", "bind", "compgen", "complete", "compopt", "disown", "suspend",
      "autoload", "whence", "print", "setopt", "unsetopt"
    ])("does not treat a command led by the shell-owned word %j as plain", (word) => {
      expect(splitPlainCommand(`${word} /srv/app`)).toEqual({ needsShell: `the shell builtin or keyword ${JSON.stringify(word)}` });
      expect(planRemoteHeadCommand(`${word} /srv/app`, "win32")).toMatchObject({ kind: "unsupported" });
    });
  });

  describe("planRemoteHeadCommand", () => {
    it.each([
      "git rev-parse origin/main",
      `git  'rev-parse'\t"origin/main"`,
      "cd /srv/app && git rev-parse HEAD",
      "GIT_DIR=/srv/app/.git git rev-parse HEAD",
      "echo abc",
      "git rev-parse 'HEAD",
      " \t ",
      ""
    ])("plans sh -c with the verbatim command %j on every POSIX platform", (command) => {
      for (const platform of ["linux", "darwin", "freebsd", "openbsd", "sunos", "aix"] as const) {
        expect(planRemoteHeadCommand(command, platform)).toEqual({ kind: "shell", file: "sh", args: ["-c", command] });
      }
    });

    it("plans sh -c on this host unless it is Windows", () => {
      const plan = planRemoteHeadCommand("git rev-parse origin/main");
      if (process.platform === "win32") expect(plan).toEqual({ kind: "argv", file: "git", args: ["rev-parse", "origin/main"] });
      else expect(plan).toEqual({ kind: "shell", file: "sh", args: ["-c", "git rev-parse origin/main"] });
    });

    it.each([
      ["git rev-parse origin/main", "git", ["rev-parse", "origin/main"]],
      [`git  'rev-parse'\t"origin/main"`, "git", ["rev-parse", "origin/main"]],
      ["ssh deploy@host.example 'cd /srv/app && git rev-parse HEAD'", "ssh", ["deploy@host.example", "cd /srv/app && git rev-parse HEAD"]]
    ])("spawns the plain command %j as argv on win32, with no shell", (command, file, args) => {
      expect(planRemoteHeadCommand(command, "win32")).toEqual({ kind: "argv", file, args });
    });

    it.each([
      ["git rev-parse origin/main | cat", `the unquoted character "|"`],
      ["git fetch && git rev-parse HEAD", `the unquoted character "&"`],
      ["git rev-parse %REF%; true", `the unquoted character ";"`],
      ["git rev-parse $REF", `the unquoted character "$"`],
      ["git rev-parse HEAD > out", `the unquoted character ">"`],
      ["git rev-parse HEAD ^& calc", `the unquoted character "^"`],
      ["git rev\\-parse HEAD", `the unquoted character "\\\\"`],
      [`git rev-parse "$REF"`, "an expansion or escape inside double quotes"],
      ["git rev-parse 'HEAD", "an unterminated quote"],
      ["GIT_DIR=C:/srv/app/.git git rev-parse HEAD", "a leading variable assignment"],
      ["cd /srv/app", `the shell builtin or keyword "cd"`],
      ["echo abc", `the shell builtin or keyword "echo"`],
      ["", "no program to run"]
    ])("refuses %j on win32 instead of reaching for sh or cmd.exe", (command, why) => {
      expect(planRemoteHeadCommand(command, "win32")).toEqual({
        kind: "unsupported",
        reason: `remote head command needs a POSIX shell (${why}), which this platform does not provide: pass one plain program with its arguments`
      });
    });
  });

  describe("runRemoteHeadCommand", () => {
    function recordingExec() {
      const calls: Array<{ file: string; args: string[] }> = [];
      const exec = (file: string, args: string[]) => {
        calls.push({ file, args });
        return { ok: true, status: 0, stdout: "head", stderr: "" };
      };
      return { calls, exec };
    }

    it("runs a plain command on win32 as one direct argv spawn and returns the exec result", () => {
      const { calls, exec } = recordingExec();
      const result = runRemoteHeadCommand("git rev-parse origin/main", { exec, platform: "win32" });

      expect(calls).toEqual([{ file: "git", args: ["rev-parse", "origin/main"] }]);
      expect(result).toEqual({ ok: true, status: 0, stdout: "head", stderr: "" });
    });

    it("never executes a shell-syntax command on win32 and names the reason", () => {
      const { calls, exec } = recordingExec();
      const result = runRemoteHeadCommand("git fetch && git rev-parse HEAD", { exec, platform: "win32" });

      expect(calls).toEqual([]);
      expect(result).toMatchObject({ ok: false, status: null, stdout: "" });
      expect(result.unsupported).toMatch(/needs a POSIX shell \(the unquoted character "&"\)/u);
      expect(result.stderr).toBe(result.unsupported);
    });

    it.each(["git fetch && git rev-parse HEAD", "git rev-parse origin/main"])("hands %j to sh -c verbatim on POSIX and returns the exec result", (command) => {
      const { calls, exec } = recordingExec();
      const result = runRemoteHeadCommand(command, { exec, platform: "linux" });

      expect(calls).toEqual([{ file: "sh", args: ["-c", command] }]);
      expect(result).toEqual({ ok: true, status: 0, stdout: "head", stderr: "" });
    });
  });

  // Every payload below is schema-tagged, so the verdicts do not depend on whether
  // scripts/ready-parse.mjs still admits legacy untagged bodies.
  const readyV1 = (overrides: Record<string, unknown> = {}) =>
    jsonUrl({ schemaVersion: "serai.ready.v1", status: "ready", checks: { database: { kind: "ok" } }, ...overrides });

  it.each([
    ["an unready status", readyV1({ status: "not_ready" }), "status-not-ready"],
    ["a bare ready flag and no status", readyV1({ status: undefined, ready: true }), "status-not-ready"],
    ["a demo-backed database", readyV1({ checks: { database: { kind: "demo" } } }), "database-not-ok"],
    ["no database check", readyV1({ checks: {} }), "database-not-ok"],
    ["an unknown schema", readyV1({ schemaVersion: "serai.ready.v2" }), "unsupported-schema"],
    ["an empty body", "data:application/json,", "empty-body"]
  ])("rejects a live ready response with %s through the shared ready contract", (_label, readyUrl, reason) => {
    const { result } = runWithFakeGit([
      "--expect-live",
      "--health-url",
      healthUrl,
      "--ready-url",
      readyUrl,
      "--json"
    ]);

    expect(result.status).toBe(1);
    const output = JSON.parse(result.stdout);
    expect(output.failures).toContain(`live ready is not ready: ${reason}`);
    expect(output.liveReadyReason).toBe(reason);
  });

  it("accepts a ready v1 payload with an ok database", () => {
    const { result } = runWithFakeGit([
      "--expect-live",
      "--health-url",
      healthUrl,
      "--ready-url",
      readyV1(),
      "--json"
    ]);

    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.failures).toEqual([]);
    expect(output).toMatchObject({ liveReadyStatus: "ready", liveReadyReason: "ok" });
  });

  it("reports an unreachable ready endpoint as unresolved", () => {
    const { result } = runWithFakeGit([
      "--expect-live",
      "--health-url",
      healthUrl,
      "--ready-url",
      "http://127.0.0.1:1/api/ready",
      "--json"
    ]);

    expect(result.status).toBe(1);
    const output = JSON.parse(result.stdout);
    expect(output.failures).toContain("live ready did not resolve");
    expect(output.liveReadyReason).toBe("unreachable");
  });

  describe("health probe deadline", () => {
    const servers: Array<{ close: () => Promise<void> }> = [];
    afterEach(async () => {
      for (const server of servers.splice(0)) await server.close();
    });

    it.each(["silent", "headers-then-silence"] as const)(
      "fails closed when the health endpoint is %s past the deadline",
      async (mode) => {
        const server = await stallingServer(mode);
        servers.push(server);

        const run = await runWithFakeGitAsync(
          ["--expect-live", "--health-url", server.url, "--ready-url", readyV1(), "--timeout-ms", "400", "--json"],
          20_000
        );

        // Exit 1 from the script's own verdict, not null from the test's kill guard.
        expect(run.status).toBe(1);
        const output = JSON.parse(run.stdout);
        expect(output.failures).toContain("live health did not resolve");
        expect(output.failures).toContain("live health commit does not match origin/main");
        expect(output).toMatchObject({
          liveHealthReason: "timeout",
          liveHealthCommit: null,
          probeTimeoutMs: 400,
          checks: { liveHealthResolved: false, liveMatchesOrigin: null }
        });
      },
      30_000
    );

    it("applies the default deadline when none is given and reports it", () => {
      const { result } = runWithFakeGit(["--expect-live", "--health-url", healthUrl, "--ready-url", readyV1(), "--json"]);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ probeTimeoutMs: 10_000, liveHealthReason: "ok", failures: [] });
    });

    it("reads the deadline from SERAI_RUNTIME_PROBE_TIMEOUT_MS and lets the flag win", () => {
      const fromEnv = runWithFakeGit(["--json"], { SERAI_RUNTIME_PROBE_TIMEOUT_MS: "2500" });
      expect(JSON.parse(fromEnv.result.stdout).probeTimeoutMs).toBe(2500);
      const flagWins = runWithFakeGit(["--timeout-ms", "700", "--json"], { SERAI_RUNTIME_PROBE_TIMEOUT_MS: "2500" });
      expect(JSON.parse(flagWins.result.stdout).probeTimeoutMs).toBe(700);
    });

    it("caps an oversized deadline", () => {
      const { result } = runWithFakeGit(["--timeout-ms", "999999999", "--json"]);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).probeTimeoutMs).toBe(120_000);
    });

    it.each(["0", "-5", "abc", "Infinity", "NaN"])(
      "refuses --timeout-ms %s instead of probing without a deadline",
      (value) => {
        const { result } = runWithFakeGit([
          "--expect-live", "--health-url", healthUrl, "--ready-url", readyV1(), `--timeout-ms=${value}`, "--json"
        ]);
        expect(result.status).toBe(1);
        const output = JSON.parse(result.stdout);
        expect(output.failures).toEqual(["--timeout-ms must be a positive number of milliseconds"]);
        expect(output.probeTimeoutMs).toBe(10_000);
      }
    );

    it("classifies a refused connection as unreachable, not as a timeout", () => {
      const { result } = runWithFakeGit([
        "--expect-live", "--health-url", "http://127.0.0.1:1/api/health", "--ready-url", readyV1(), "--json"
      ]);
      expect(result.status).toBe(1);
      const output = JSON.parse(result.stdout);
      expect(output.failures).toContain("live health did not resolve");
      expect(output.liveHealthReason).toBe("unreachable");
    });
  });

  it("reports a missing git executable as structured JSON", () => {
    const result = runWithoutGit(["--expect-origin", "--json"]);

    expect(result.status).toBe(1);
    const output = JSON.parse(result.stdout);
    expect(output.failures).toContain("origin/main could not be refreshed from origin");
    expect(output.originRefresh.stderr).toContain("ENOENT");
    expect(result.stderr).not.toContain("TypeError");
  });
});
