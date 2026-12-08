import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const selfsyncScript = resolve(repoRoot, "scripts/fleet-host-selfsync.sh");
// A private host-operations script, excluded from the public export: the suite skips without it.
const SELFSYNC_ABSENT_REASON =
  "scripts/fleet-host-selfsync.sh is a private host-operations script excluded from the public export";

const workspaces: string[] = [];

/**
 * Materialize a throwaway git checkout that mirrors the layout the script
 * expects (`<root>/scripts/fleet-host-selfsync.sh`), since `repo_root` is
 * derived from the script's own location.
 */
function createHostCheckout(): string {
  const root = mkdtempSync(resolve(tmpdir(), "serai-selfsync-"));
  workspaces.push(root);

  mkdirSync(resolve(root, "scripts"), { recursive: true });
  copyFileSync(selfsyncScript, resolve(root, "scripts/fleet-host-selfsync.sh"));
  writeFileSync(resolve(root, "tracked.txt"), "original\n");

  for (const args of [
    ["init", "--initial-branch=main"],
    ["config", "user.email", "fleet-test@example.invalid"],
    ["config", "user.name", "fleet test"],
    ["add", "."],
    ["commit", "-m", "seed"]
  ]) {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    expect(result.status, `git ${args[0]} failed: ${result.stderr}`).toBe(0);
  }

  return root;
}

function writeConductorPidfile(root: string, group: string, contents: string): void {
  const fleetDir = resolve(root, ".serai/cache/fleets", group);
  mkdirSync(fleetDir, { recursive: true });
  writeFileSync(resolve(fleetDir, "conductor.pid"), contents);
}

function runSelfsync(root: string, env?: NodeJS.ProcessEnv): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("bash", [resolve(root, "scripts/fleet-host-selfsync.sh")], {
    cwd: root,
    encoding: "utf8",
    ...(env ? { env } : {})
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/**
 * Puts a logging `git` shim ahead of the real one on PATH. Asserting on stderr
 * proves where the script STOPPED talking; this proves what it never DID — no
 * checkout, no pull — which is the property the gate actually owes.
 */
function installGitInvocationLog(root: string): { env: NodeJS.ProcessEnv; invocations: () => string[] } {
  const binDir = resolve(root, ".fake-bin");
  const logPath = resolve(root, "git-invocations.log");
  mkdirSync(binDir, { recursive: true });
  const realGit = spawnSync("bash", ["-lc", "command -v git"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(
    resolve(binDir, "git"),
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(logPath)}\nexec ${JSON.stringify(realGit)} "$@"\n`,
    { mode: 0o755 }
  );
  return {
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
    invocations: () => (existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean) : [])
  };
}

afterEach(() => {
  while (workspaces.length > 0) {
    rmSync(workspaces.pop()!, { recursive: true, force: true });
  }
});

describe("fleet-host-selfsync.sh dirty-tree guard", () => {
  beforeEach((context) => context.skip(!existsSync(selfsyncScript), SELFSYNC_ABSENT_REASON));

  const block = (body: string): string => `<!-- serai:start -->\n${body}\n<!-- serai:end -->\n`;
  const contractText = (body: string): string => `operator preface\n${block(body)}operator suffix\n`;

  /** Commits `committed` as a tracked agent-contract file and returns its path. */
  function trackContract(root: string, name: "AGENTS.md" | "CLAUDE.md", committed: string): string {
    const contract = resolve(root, name);
    writeFileSync(contract, committed);
    expect(spawnSync("git", ["add", name], { cwd: root }).status).toBe(0);
    expect(spawnSync("git", ["commit", "-m", "track contract"], { cwd: root }).status).toBe(0);
    return contract;
  }

  it.each(["AGENTS.md", "CLAUDE.md"] as const)("discards a tracked %s change confined to the managed Serai block", (name) => {
    const root = createHostCheckout();
    const contract = trackContract(root, name, contractText("old generated text"));
    writeFileSync(contract, contractText("new generated text\nwith another line"));

    const { status, stdout, stderr } = runSelfsync(root);

    // Past the guard: the run stops at the next precondition instead.
    expect(status).toBe(1);
    expect(stdout).toContain("discarded generated Serai block-only changes");
    expect(stderr).toMatch(/\.env is missing/);
    expect(readFileSync(contract, "utf8")).toBe(contractText("old generated text"));
    expect(spawnSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: root, encoding: "utf8" }).stdout).toBe("");
  });

  it.each([
    ["an edit outside the managed block", contractText("generated text"), `changed preface\n${block("generated text")}operator suffix\n`],
    ["an edit outside the block beside a block change", contractText("generated text"), `operator preface\n${block("new text")}operator suffix, edited\n`],
    ["a repeated managed block", contractText("generated text"), `operator preface\n${block("one")}${block("two")}operator suffix\n`],
    ["a block whose markers are reversed", contractText("generated text"), "operator preface\n<!-- serai:end -->\nnew\n<!-- serai:start -->\noperator suffix\n"],
    ["a block the committed file does not carry", "operator preface\noperator suffix\n", contractText("appended text")],
    ["a removed managed block", contractText("generated text"), "operator preface\noperator suffix\n"]
  ])("refuses %s in a tracked agent-contract file", (_label, committed, changed) => {
    const root = createHostCheckout();
    const contract = trackContract(root, "CLAUDE.md", committed);
    writeFileSync(contract, changed);

    const { status, stdout, stderr } = runSelfsync(root);

    expect(status).toBe(1);
    expect(stderr).toMatch(/outside a managed Serai agent-contract block/);
    expect(stderr).not.toMatch(/\.env is missing/);
    expect(stdout).not.toContain("discarded generated Serai block-only changes");
    expect(readFileSync(contract, "utf8")).toBe(changed);
  });

  it("keeps a block-only change when another tracked file is modified too", () => {
    const root = createHostCheckout();
    const contract = trackContract(root, "AGENTS.md", contractText("old generated text"));
    writeFileSync(contract, contractText("new generated text"));
    writeFileSync(resolve(root, "tracked.txt"), "operator edit\n");

    const { status, stdout, stderr } = runSelfsync(root);

    expect(status).toBe(1);
    expect(stderr).toMatch(/outside a managed Serai agent-contract block/);
    expect(stdout).not.toContain("discarded generated Serai block-only changes");
    expect(readFileSync(contract, "utf8")).toBe(contractText("new generated text"));
    expect(readFileSync(resolve(root, "tracked.txt"), "utf8")).toBe("operator edit\n");
  });

  it.each([
    ["staged", ["add", "AGENTS.md"]],
    ["staged as a deletion", ["rm", "--quiet", "--cached", "AGENTS.md"]]
  ])("refuses a block-only change that is %s", (_label, gitArgs) => {
    const root = createHostCheckout();
    const contract = trackContract(root, "AGENTS.md", contractText("old generated text"));
    writeFileSync(contract, contractText("new generated text"));
    expect(spawnSync("git", gitArgs, { cwd: root }).status).toBe(0);

    const { status, stdout, stderr } = runSelfsync(root);

    expect(status).toBe(1);
    expect(stderr).toMatch(/outside a managed Serai agent-contract block/);
    expect(stdout).not.toContain("discarded generated Serai block-only changes");
    expect(readFileSync(contract, "utf8")).toBe(contractText("new generated text"));
  });

  it("refuses a block-shaped change in a tracked file that is not an agent contract", () => {
    const root = createHostCheckout();
    writeFileSync(resolve(root, "tracked.txt"), contractText("old generated text"));
    expect(spawnSync("git", ["commit", "-am", "block in another file"], { cwd: root }).status).toBe(0);
    writeFileSync(resolve(root, "tracked.txt"), contractText("new generated text"));

    const { status, stderr } = runSelfsync(root);

    expect(status).toBe(1);
    expect(stderr).toMatch(/outside a managed Serai agent-contract block/);
    expect(readFileSync(resolve(root, "tracked.txt"), "utf8")).toBe(contractText("new generated text"));
  });

  // The discard is a write to the checkout, so it waits for the conductor gate: a run that refuses
  // under a live or indeterminate fleet leaves the refreshed block exactly as it found it.
  it.each([
    ["a live conductor", () => JSON.stringify({ pid: process.pid, startedAt: "2026-07-04T10:00:00.000Z", generation: 1 }), /fleet conductor pid \d+ from .*conductor\.pid is live/],
    ["a malformed conductor pidfile", () => "not json", /conductor pidfile .*conductor\.pid is unreadable or malformed/]
  ])("leaves a block-only change in place when the run stops at %s", (_label, pidfile, refusal) => {
    const root = createHostCheckout();
    const contract = trackContract(root, "CLAUDE.md", contractText("old generated text"));
    writeFileSync(contract, contractText("new generated text"));
    writeConductorPidfile(root, "fleet", pidfile());
    const git = installGitInvocationLog(root);

    const { status, stdout, stderr } = runSelfsync(root, git.env);

    expect(status).toBe(1);
    expect(stderr).toMatch(refusal);
    expect(stderr).not.toMatch(/outside a managed Serai agent-contract block/);
    expect(stdout).not.toContain("discarded generated Serai block-only changes");
    expect(readFileSync(contract, "utf8")).toBe(contractText("new generated text"));
    expect(git.invocations().filter((line) => line.startsWith("checkout"))).toEqual([]);
  });

  it("still names the dirty tree first when a change outside the block meets a live conductor", () => {
    const root = createHostCheckout();
    writeFileSync(resolve(root, "tracked.txt"), "operator edit\n");
    writeConductorPidfile(root, "fleet", JSON.stringify({ pid: process.pid, startedAt: "2026-07-04T10:00:00.000Z", generation: 1 }));

    const { status, stderr } = runSelfsync(root);

    expect(status).toBe(1);
    expect(stderr).toMatch(/outside a managed Serai agent-contract block/);
    expect(stderr).not.toMatch(/fleet conductor pid/);
  });

  it("fails closed when the Codex harness refresh fails", () => {
    const root = createHostCheckout();
    const binDir = resolve(root, ".sync-bin");
    const realGit = spawnSync("bash", ["-lc", "command -v git"], { encoding: "utf8" }).stdout.trim();
    mkdirSync(binDir, { recursive: true });
    writeFileSync(resolve(root, ".env"), "SERAI_RUNTIME_MODE=demo\n");
    writeFileSync(
      resolve(binDir, "git"),
      `#!/usr/bin/env bash\ncase "$1" in fetch|pull) exit 0 ;; esac\nexec ${JSON.stringify(realGit)} "$@"\n`,
      { mode: 0o755 }
    );
    writeFileSync(resolve(binDir, "corepack"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    writeFileSync(resolve(binDir, "node"), "#!/usr/bin/env bash\nexit 42\n", { mode: 0o755 });

    const result = runSelfsync(root, { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` });

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/command failed.*hub-cli\.bundle\.mjs update/);
    expect(result.stdout).toContain("refreshing the Codex harness");
    expect(result.stdout).not.toContain("host self-sync complete");
  });

  it("does not treat untracked files as dirty", () => {
    const root = createHostCheckout();
    // Serai's own agent bootstrap writes this marker into every checkout it
    // governs. Before the fix it wedged the nightly sync permanently.
    writeFileSync(resolve(root, "AGENTS.md.serai-created"), "marker\n");

    const { stderr } = runSelfsync(root);

    expect(stderr).not.toMatch(/working tree/);
    // Passing the dirty gate means execution reaches the later `.env` guard.
    expect(stderr).toMatch(/\.env is missing/);
  });

  it("still refuses to pull over modified tracked files", () => {
    const root = createHostCheckout();
    writeFileSync(resolve(root, "tracked.txt"), "local edit\n");

    const { status, stderr } = runSelfsync(root);

    expect(status).toBe(1);
    expect(stderr).toMatch(/modified tracked files/);
    expect(stderr).not.toMatch(/\.env is missing/);
  });

  it("reaches the .env guard on a clean tree", () => {
    const root = createHostCheckout();

    const { status, stderr } = runSelfsync(root);

    expect(status).toBe(1);
    expect(stderr).not.toMatch(/working tree/);
    expect(stderr).toMatch(/\.env is missing/);
  });

  it("refuses to pull under a live fleet conductor even with an untracked-only tree", () => {
    const root = createHostCheckout();
    writeFileSync(resolve(root, "AGENTS.md.serai-created"), "marker\n");

    // Match the real conductor pidfile contract. A raw-pid fixture masks the
    // production defect because conductors have always written JSON here.
    writeConductorPidfile(root, "live-fleet", JSON.stringify({
      pid: process.pid,
      startedAt: "2026-07-04T10:00:00.000Z",
      heartbeatAt: "2026-07-04T10:00:01.000Z",
      generation: 2
    }));

    const { status, stderr } = runSelfsync(root);

    expect(status).toBe(1);
    expect(stderr).toMatch(/fleet conductor pid \d+ from .*conductor\.pid is live/);
    expect(stderr).not.toMatch(/\.env is missing/);
  });

  describe("conductor pidfile gate fails closed", () => {
    it("proceeds past a stale pidfile whose pid is dead", () => {
      const root = createHostCheckout();
      // The one legitimate proceed case: a decodable record for a pid that is
      // gone. 2**30 is above any live pid on the platforms this timer runs on.
      writeConductorPidfile(root, "dead-fleet", JSON.stringify({
        pid: 2 ** 30,
        startedAt: "2026-07-04T10:00:00.000Z",
        heartbeatAt: "2026-07-04T10:00:01.000Z"
      }));

      const { status, stderr } = runSelfsync(root);

      expect(status).toBe(1);
      expect(stderr).not.toMatch(/fleet conductor pid/);
      expect(stderr).not.toMatch(/unreadable or malformed|no numeric pid/);
      // Reaching the .env guard proves the pull path was not blocked here.
      expect(stderr).toMatch(/\.env is missing/);
    });

    it.each([
      ["an empty pidfile", ""],
      ["a truncated JSON pidfile", '{"pid": 12'],
      ["a non-JSON pidfile", "not json at all\n"],
      ["a JSON array", "[]"],
      ["a JSON null", "null"]
    ])("dies on %s instead of pulling under an indeterminate fleet", (_label, contents) => {
      const root = createHostCheckout();
      writeConductorPidfile(root, "broken-fleet", contents);

      const { status, stderr } = runSelfsync(root);

      expect(status).toBe(1);
      expect(stderr).toMatch(/conductor pidfile .*conductor\.pid is unreadable or malformed/);
      // Fail closed: execution must stop BEFORE the .env/checkout/pull steps.
      expect(stderr).not.toMatch(/\.env is missing/);
    });

    it.each([
      ["a record without a pid field", JSON.stringify({ startedAt: "2026-07-04T10:00:00.000Z" })],
      ["a non-numeric pid", JSON.stringify({ pid: "1234" })],
      ["a zero pid", JSON.stringify({ pid: 0 })],
      ["a negative pid", JSON.stringify({ pid: -5 })],
      ["a fractional pid", JSON.stringify({ pid: 12.5 })]
    ])("dies on %s rather than treating it as no conductor", (_label, contents) => {
      const root = createHostCheckout();
      writeConductorPidfile(root, "no-pid-fleet", contents);

      const { status, stderr } = runSelfsync(root);

      expect(status).toBe(1);
      expect(stderr).toMatch(/conductor pidfile .*conductor\.pid is unreadable or malformed/);
      expect(stderr).not.toMatch(/\.env is missing/);
    });

    it("dies on the malformed pidfile even when another group's conductor is cleanly dead", () => {
      const root = createHostCheckout();
      writeConductorPidfile(root, "a-dead-fleet", JSON.stringify({ pid: 2 ** 30 }));
      writeConductorPidfile(root, "z-broken-fleet", "{{{");

      const { status, stderr } = runSelfsync(root);

      expect(status).toBe(1);
      expect(stderr).toMatch(/z-broken-fleet\/conductor\.pid is unreadable/);
      expect(stderr).not.toMatch(/\.env is missing/);
    });

    it("dies on a pid it is not permitted to probe rather than reading EPERM as dead", () => {
      const root = createHostCheckout();
      // pid 1 exists on every platform this timer runs on and belongs to root,
      // so an unprivileged probe answers EPERM. `kill -0` collapses that into
      // the same failure as "no such process" — the fail-OPEN case: a conductor
      // running under another uid would have been read as dead.
      writeConductorPidfile(root, "foreign-uid-fleet", JSON.stringify({ pid: 1 }));

      const { status, stderr } = runSelfsync(root);

      expect(status).toBe(1);
      expect(stderr).toMatch(/cannot probe pid 1: EPERM|is live/);
      expect(stderr).not.toMatch(/\.env is missing/);
    });

    it.each([
      ["a directory", "directory"],
      ["a symlink to a valid pidfile", "symlink"],
      // `-e` follows symlinks, so a broken link answers false. Before the fix
      // that skipped the entire gate and the script went on to pull.
      ["a DANGLING symlink", "dangling-symlink"],
      ["a symlink to /dev/null", "devnull-symlink"],
      ["a FIFO", "fifo"]
    ])("dies when the pidfile is %s rather than a regular file", (_label, kind) => {
      const root = createHostCheckout();
      const fleetDir = resolve(root, ".serai/cache/fleets/odd-node-fleet");
      mkdirSync(fleetDir, { recursive: true });
      const pidfilePath = resolve(fleetDir, "conductor.pid");
      if (kind === "directory") {
        mkdirSync(pidfilePath);
      } else if (kind === "symlink") {
        const realPath = resolve(fleetDir, "real.pid");
        writeFileSync(realPath, JSON.stringify({ pid: 2 ** 30 }));
        symlinkSync(realPath, pidfilePath);
      } else if (kind === "dangling-symlink") {
        symlinkSync(resolve(fleetDir, "gone.pid"), pidfilePath);
      } else if (kind === "devnull-symlink") {
        symlinkSync("/dev/null", pidfilePath);
      } else {
        expect(spawnSync("mkfifo", [pidfilePath]).status).toBe(0);
      }

      const git = installGitInvocationLog(root);
      const { status, stderr } = runSelfsync(root, git.env);

      expect(status).toBe(1);
      expect(stderr).toMatch(/is not a regular file/);
      expect(stderr).not.toMatch(/\.env is missing/);
      // The property that matters: nothing mutating ever ran.
      expect(git.invocations().some((line) => line.startsWith("checkout"))).toBe(false);
      expect(git.invocations().some((line) => line.startsWith("pull"))).toBe(false);
    });

    it("surfaces the decoder's own error instead of discarding it", () => {
      const root = createHostCheckout();
      writeConductorPidfile(root, "broken-fleet", "{{{");

      const { stderr } = runSelfsync(root);

      // The operator needs the reason, not just the verdict: node's stderr is
      // no longer sent to /dev/null.
      expect(stderr).toMatch(/JSON|SyntaxError/);
    });

    it("never reaches git checkout or pull when the gate dies", () => {
      const root = createHostCheckout();
      const git = installGitInvocationLog(root);
      writeConductorPidfile(root, "broken-fleet", "");

      const { status } = runSelfsync(root, git.env);

      expect(status).toBe(1);
      const invocations = git.invocations();
      // The preflight git calls still ran — proving the shim was really on PATH...
      expect(invocations.some((line) => line.startsWith("rev-parse"))).toBe(true);
      // ...and the mutating ones never did. This is the property the gate owes,
      // asserted directly rather than inferred from where stderr stopped.
      expect(invocations.some((line) => line.startsWith("checkout"))).toBe(false);
      expect(invocations.some((line) => line.startsWith("pull"))).toBe(false);
      expect(invocations.some((line) => line.startsWith("fetch"))).toBe(false);
    });

    it("lets a cleanly dead conductor through to the git phase", () => {
      const root = createHostCheckout();
      const git = installGitInvocationLog(root);
      writeConductorPidfile(root, "dead-fleet", JSON.stringify({ pid: 2 ** 30 }));

      runSelfsync(root, git.env);

      // The dead branch really is a proceed: it clears the gate and stops only
      // at the later .env guard, before any network or checkout mutation.
      const invocations = git.invocations();
      expect(invocations.some((line) => line.startsWith("status"))).toBe(true);
      expect(invocations.some((line) => line.startsWith("checkout"))).toBe(false);
    });
  });

  it("refuses while another host self-sync owns the atomic operation marker", () => {
    const root = createHostCheckout();
    const lockDir = resolve(root, ".serai/cache/fleet-host-selfsync.lock");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(resolve(lockDir, "owner.pid"), `${process.pid}\n`);

    const { status, stderr } = runSelfsync(root);

    expect(status).toBe(1);
    expect(stderr).toMatch(/fleet host operation lock/);
    expect(stderr).not.toMatch(/\.env is missing/);
  });

  it("recovers a stale host operation marker before continuing", () => {
    const root = createHostCheckout();
    const lockDir = resolve(root, ".serai/cache/fleet-host-selfsync.lock");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(resolve(lockDir, "owner.pid"), `${2 ** 30}\n`);

    const { status, stderr } = runSelfsync(root);

    expect(status).toBe(1);
    expect(stderr).not.toMatch(/fleet host operation lock/);
    expect(stderr).toMatch(/\.env is missing/);
  });

  it("refuses to steal the marker from an owner it cannot probe", () => {
    const root = createHostCheckout();
    const lockDir = resolve(root, ".serai/cache/fleet-host-selfsync.lock");
    mkdirSync(lockDir, { recursive: true });
    // pid 1 belongs to root, so an unprivileged probe answers EPERM. The old
    // `! kill -0` reclaim read that as dead: it STOLE a live owner's marker,
    // deleted it, and went on to mutate the checkout.
    writeFileSync(resolve(lockDir, "owner.pid"), "1\n");
    const git = installGitInvocationLog(root);

    const { status, stderr } = runSelfsync(root, git.env);

    expect(status).toBe(1);
    expect(stderr).toMatch(/fleet host operation lock/);
    expect(stderr).not.toMatch(/\.env is missing/);
    // The marker is intact — a live owner still holds it.
    expect(existsSync(resolve(lockDir, "owner.pid"))).toBe(true);
    // And nothing mutating ran under it.
    for (const verb of ["checkout", "pull", "fetch"]) {
      expect(git.invocations().some((line) => line.startsWith(verb))).toBe(false);
    }
  });

  it("refuses a marker whose owner.pid is unreadable rather than reclaiming it", () => {
    const root = createHostCheckout();
    const lockDir = resolve(root, ".serai/cache/fleet-host-selfsync.lock");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(resolve(lockDir, "owner.pid"), "not-a-pid\n");

    const { status, stderr } = runSelfsync(root);

    expect(status).toBe(1);
    expect(stderr).toMatch(/fleet host operation lock/);
    expect(stderr).not.toMatch(/\.env is missing/);
  });
});
