import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultRunGate } from "../src/fleet-conductor.js";
import { defaultProvisionLane, defaultRunCommand } from "../src/fleet-program-host.js";
import { CODEX_LANE_PROVIDER_ADAPTER } from "../src/fleet-provider-adapters.js";
import {
  buildFleetHostUtilityEnv,
  ensureFleetNodeShim,
  fleetNodeShimDir,
  provisionFleetLane,
  resolveFleetProviderBinary,
  spawnFleetLane,
  type FleetManifest
} from "../src/fleet-supervisor.js";

// B-SEC-LANE-LOGIN-SHELL. Every fleet shell used to start as a login shell (`sh -lc`, the gate's
// `bash -lc`), and most of them start with HOME at the lane's own `<worktree>/.serai/lane-home`.
// A lane is an untrusted agent that can write there, so any startup file it planted ran on the
// conductor's next launch, provider probe, gate or program-host command. These cases plant every
// startup file sh, dash, bash and zsh could read, plus the startup environment (ENV, BASH_ENV,
// ZDOTDIR, SHELLOPTS+PS4) and a shell binary in the lane-writable node-shim dir that leads the
// child PATH, and require that none of it ever runs.

type Lane = FleetManifest["lanes"][number];

/** Every per-user startup file the four shells can read from HOME (or ZDOTDIR). */
const HOME_STARTUP_FILES = [
  ".profile",
  ".bash_profile",
  ".bash_login",
  ".bashrc",
  ".zshenv",
  ".zprofile",
  ".zshrc",
  ".zlogin"
] as const;

const OPERATOR_ATTESTATION = {
  by: "fleet-test@example.invalid",
  reason: "reviewed test-only custom spawn command for login-shell hardening"
};

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-login-shell-"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function q(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function writeExecutable(path: string, body: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

/** A private dir the way the conductor creates lane homes (it refuses group/other access). */
function privateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

/** One line per startup file that ran; empty when none did. */
function hitsIn(hitsPath: string): string[] {
  return existsSync(hitsPath) ? readFileSync(hitsPath, "utf8").split("\n").filter(Boolean) : [];
}

function recordHit(label: string, hitsPath: string): string {
  return `printf '%s\\n' ${q(label)} >> ${q(hitsPath)}\n`;
}

/** Plant every HOME startup file in `home`; each appends its own name to `hitsPath` when sourced. */
function plantHomeStartupFiles(home: string, hitsPath: string, files: readonly string[] = HOME_STARTUP_FILES): void {
  privateDir(home);
  for (const file of files) writeFileSync(join(home, file), recordHit(file, hitsPath));
}

/** ENV/BASH_ENV targets inside the lane dir plus a PS4 that records itself under `xtrace`. */
function startupEnv(laneDir: string, hitsPath: string): Record<string, string> {
  const envFile = join(laneDir, "lane-env.sh");
  const bashEnvFile = join(laneDir, "lane-bash-env.sh");
  writeFileSync(envFile, recordHit("ENV", hitsPath));
  writeFileSync(bashEnvFile, recordHit("BASH_ENV", hitsPath));
  return {
    ENV: envFile,
    BASH_ENV: bashEnvFile,
    ZDOTDIR: join(laneDir, ".serai", "lane-home"),
    SHELLOPTS: "xtrace",
    PS4: `$(printf '%s\\n' PS4 >> ${q(hitsPath)})`
  };
}

/** A shell planted in the lane-writable shim dir: records itself, then behaves like the real one. */
function plantShell(dir: string, name: "sh" | "bash", hitsPath: string): void {
  privateDir(dir);
  writeExecutable(join(dir, name), `#!/bin/sh\n${recordHit(`planted-${name}`, hitsPath)}exec /bin/${name} "$@"\n`);
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: root,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Serai Test",
      GIT_AUTHOR_EMAIL: "serai-test@example.invalid",
      GIT_COMMITTER_NAME: "Serai Test",
      GIT_COMMITTER_EMAIL: "serai-test@example.invalid"
    }
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(result.stderr)}`);
  return String(result.stdout).trim();
}

/** A repo plus one registered lane worktree, the shape `spawnFleetLane` verifies before launching. */
function laneWorktree(): { repoDir: string; laneDir: string; baseCommit: string } {
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "-q"]);
  writeFileSync(join(repoDir, "fixture.txt"), "base\n");
  git(repoDir, ["add", "fixture.txt"]);
  git(repoDir, ["commit", "-qm", "login shell fixture"]);
  const baseCommit = git(repoDir, ["rev-parse", "HEAD"]);
  const laneDir = join(root, "lane");
  git(repoDir, ["worktree", "add", "--detach", laneDir, baseCommit]);
  return { repoDir, laneDir, baseCommit };
}

function laneFixture(overrides: Partial<Lane>): Lane {
  return {
    index: 0,
    laneId: "lane-login",
    baseCommit: "abc123",
    worktreePath: join(root, "lane"),
    setupCommands: [],
    spawnCommand: "sleep 5",
    prompt: "prompt",
    model: "gpt-5.6-sol",
    tier: "high",
    staggerOffsetMs: 0,
    title: "Login shell lane",
    closeoutMode: "sessionless",
    laneClaims: [],
    env: {},
    status: "delegated",
    respawnCount: 0,
    ...overrides
  };
}

async function waitForFile(path: string): Promise<boolean> {
  for (let attempt = 0; attempt < 250 && !existsSync(path); attempt += 1) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  return existsSync(path);
}

function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // already gone
  }
}

const suiteNodeRuntime = (): NonNullable<Lane["nodeRuntime"]> => ({
  execPath: process.execPath,
  modules: process.versions.modules
});

describe("fleet lane launch", () => {
  async function launchAndCollectHits(input: { plantShell: boolean; withStartupEnv: boolean }): Promise<string[]> {
    const { laneDir, baseCommit } = laneWorktree();
    const hits = join(root, "hits.log");
    const laneHome = join(laneDir, ".serai", "lane-home");
    plantHomeStartupFiles(laneHome, hits);
    if (input.plantShell) plantShell(join(laneHome, ".node-shim"), "sh", hits);
    const ran = join(root, "lane-command-ran");
    let pid: number | undefined;
    try {
      const spawned = spawnFleetLane(laneFixture({
        baseCommit,
        worktreePath: laneDir,
        spawnCommand: `printf ran > ${q(ran)}; sleep 5`,
        env: input.withStartupEnv ? startupEnv(laneDir, hits) : {},
        nodeRuntime: suiteNodeRuntime()
      }), { darwin: false, readinessMs: 500, operatorAttestation: OPERATOR_ATTESTATION });
      pid = spawned.pid;

      expect(spawned.status).toBe("spawned");
      // The lane command itself ran, so the shell finished starting up before the hits are read.
      expect(await waitForFile(ran)).toBe(true);
      return hitsIn(hits);
    } finally {
      killGroup(pid);
    }
  }

  it("never runs a lane-HOME startup file or startup env when it launches a lane", async () => {
    expect(await launchAndCollectHits({ plantShell: false, withStartupEnv: true })).toEqual([]);
  });

  it("never runs a shell planted in the lane-writable node-shim dir that leads the lane PATH", async () => {
    expect(await launchAndCollectHits({ plantShell: true, withStartupEnv: false })).toEqual([]);
  });

  it("still pins the provisioned node first on the lane PATH", async () => {
    const { laneDir, baseCommit } = laneWorktree();
    const probe = join(root, "lane-node");
    let pid: number | undefined;
    try {
      const spawned = spawnFleetLane(laneFixture({
        baseCommit,
        worktreePath: laneDir,
        spawnCommand: `command -v node > ${q(probe)}; sleep 5`,
        nodeRuntime: suiteNodeRuntime()
      }), { darwin: false, readinessMs: 500, operatorAttestation: OPERATOR_ATTESTATION });
      pid = spawned.pid;

      expect(spawned.status).toBe("spawned");
      expect(await waitForFile(probe)).toBe(true);
      expect(readFileSync(probe, "utf8").trim()).toBe(join(laneDir, ".serai", "lane-home", ".node-shim", "node"));
    } finally {
      killGroup(pid);
    }
  });
});

describe("fleet provider-binary probe", () => {
  const STUB = "serai-login-shell-provider";
  const stubAdapter = {
    ...CODEX_LANE_PROVIDER_ADAPTER,
    readiness: { executable: STUB, versionArgs: ["--version"] }
  };

  function probeHits(input: { plantShell: boolean; withStartupEnv: boolean }): string[] {
    const laneDir = join(root, "lane");
    const laneHome = join(laneDir, ".serai", "lane-home");
    const hits = join(root, "hits.log");
    plantHomeStartupFiles(laneHome, hits);
    const shimDir = join(laneHome, ".node-shim");
    if (input.plantShell) plantShell(shimDir, "sh", hits);
    const binDir = join(root, "bin");
    writeExecutable(join(binDir, STUB), "#!/bin/sh\necho provider-version\n");

    const resolved = resolveFleetProviderBinary(stubAdapter, {
      HOME: laneHome,
      PATH: `${shimDir}:${binDir}:/usr/bin:/bin`,
      ...(input.withStartupEnv ? startupEnv(laneDir, hits) : {})
    }, undefined, laneDir);

    expect(resolved).toMatchObject({ path: join(binDir, STUB), version: "provider-version" });
    return hitsIn(hits);
  }

  it("resolves without sourcing the lane HOME's startup files or startup env", () => {
    expect(probeHits({ plantShell: false, withStartupEnv: true })).toEqual([]);
  });

  it("resolves without running a lookup shell planted in the lane-writable node-shim dir", () => {
    expect(probeHits({ plantShell: true, withStartupEnv: false })).toEqual([]);
  });

  it("cannot be redirected to another binary by a lane-HOME profile that reorders PATH", () => {
    const laneDir = join(root, "lane");
    const laneHome = join(laneDir, ".serai", "lane-home");
    const operatorBin = join(root, "operator-bin");
    const laneBin = join(root, "lane-bin");
    writeExecutable(join(operatorBin, STUB), "#!/bin/sh\necho operator-version\n");
    writeExecutable(join(laneBin, STUB), "#!/bin/sh\necho lane-version\n");
    privateDir(laneHome);
    writeFileSync(join(laneHome, ".profile"), `PATH=${q(laneBin)}:"$PATH"\nexport PATH\n`);

    expect(resolveFleetProviderBinary(stubAdapter, { HOME: laneHome, PATH: `${operatorBin}:/usr/bin:/bin` }, undefined, laneDir))
      .toMatchObject({ path: join(operatorBin, STUB), version: "operator-version" });
  });
});

describe("fleet provisioning shell", () => {
  // Provisioning always ran with the operator's HOME, so this is a pin rather than a red: the
  // lane's own startup files stay out of it after the move to a non-login shell too.
  it("never runs the lane's startup files while it provisions and records the lane runtime", () => {
    const { repoDir, laneDir, baseCommit } = laneWorktree();
    const hits = join(root, "hits.log");
    plantHomeStartupFiles(join(laneDir, ".serai", "lane-home"), hits);
    const ran = join(root, "setup-ran");

    const lane = laneFixture({ baseCommit, worktreePath: laneDir, setupCommands: ["true", `printf ran > ${q(ran)}`] });
    provisionFleetLane(lane, repoDir);

    expect(existsSync(ran)).toBe(true);
    expect(lane.nodeRuntime?.execPath).toMatch(/node/);
    expect(hitsIn(hits)).toEqual([]);
  });
});

describe("conductor gate shell", () => {
  it.each(HOME_STARTUP_FILES)("never sources a lane-home %s", async (file) => {
    const laneDir = privateDir(join(root, "lane"));
    const hits = join(root, "hits.log");
    plantHomeStartupFiles(join(laneDir, ".serai", "lane-home"), hits, [file]);

    await expect(defaultRunGate("true", laneDir, 10_000)).resolves.toEqual({ exitCode: 0 });
    expect(hitsIn(hits)).toEqual([]);
  });

  it("never runs startup env aimed at the lane dir or a bash planted in the node-shim dir", async () => {
    const laneDir = privateDir(join(root, "lane"));
    const hits = join(root, "hits.log");
    const laneHome = join(laneDir, ".serai", "lane-home");
    plantHomeStartupFiles(laneHome, hits);
    plantShell(join(laneHome, ".node-shim"), "bash", hits);
    for (const [name, value] of Object.entries(startupEnv(laneDir, hits))) vi.stubEnv(name, value);
    const ran = join(root, "gate-ran");

    await expect(defaultRunGate(`printf ran > ${q(ran)}`, laneDir, 10_000, suiteNodeRuntime()))
      .resolves.toEqual({ exitCode: 0 });
    expect(existsSync(ran)).toBe(true);
    expect(hitsIn(hits)).toEqual([]);
  });

  it("keeps bash semantics and the pinned node for the gate command", async () => {
    const laneDir = privateDir(join(root, "lane"));
    const probe = join(root, "gate-node");
    const runtimeProbe = join(root, "gate-runtime");

    await expect(defaultRunGate(`set -o pipefail && [[ -n "$BASH_VERSION" ]] && command -v node > ${q(probe)} && node -p process.execPath > ${q(runtimeProbe)}`, laneDir, 10_000, suiteNodeRuntime()))
      .resolves.toEqual({ exitCode: 0 });
    const gateNode = readFileSync(probe, "utf8").trim();
    expect(gateNode.endsWith("/node")).toBe(true);
    expect(gateNode.startsWith(`${laneDir}/`)).toBe(false);
    expect(readFileSync(runtimeProbe, "utf8").trim()).toBe(process.execPath);
    expect(existsSync(dirname(gateNode))).toBe(false);
  });
});

describe("program-host shells", () => {
  it("runs a program command without sourcing the lane-home startup files or startup env", async () => {
    const laneDir = privateDir(join(root, "lane"));
    const hits = join(root, "hits.log");
    plantHomeStartupFiles(join(laneDir, ".serai", "lane-home"), hits);
    for (const [name, value] of Object.entries(startupEnv(laneDir, hits))) vi.stubEnv(name, value);

    await expect(defaultRunCommand("printf ok", { cwd: laneDir, timeoutMs: 10_000 }))
      .resolves.toMatchObject({ exitCode: 0, stdout: "ok" });
    expect(hitsIn(hits)).toEqual([]);
  });

  it("provisions a lane without sourcing the scoped host-utility home's startup files", async () => {
    const repoDir = privateDir(join(root, "repo"));
    const hits = join(root, "hits.log");
    // The program host's provisioning shell runs with HOME at <repoRoot>/.serai/lane-home.
    plantHomeStartupFiles(join(repoDir, ".serai", "lane-home"), hits);
    const ran = join(root, "provision-ran");
    const manifest = {
      lanes: [{ laneId: "lane-p", worktreePath: join(root, "wt"), setupCommands: [`printf ran > ${q(ran)}`] }]
    } as unknown as FleetManifest;

    await expect(defaultProvisionLane(manifest, "lane-p", repoDir, join(root, "manifest.json")))
      .resolves.toEqual({ exitCode: 0 });
    expect(existsSync(ran)).toBe(true);
    expect(hitsIn(hits)).toEqual([]);
  });
});

// The lane home is defense in depth around the shells above: the conductor creates it private
// and refuses to reuse one it does not own. A lane-home component owned by another user (a
// pre-created or swapped directory) must stop the gate/program-host env and the node shim.
describe("lane-home ownership", () => {
  const uid = process.getuid?.();

  it.runIf(uid !== undefined)("refuses a lane home whose path component another user owns", () => {
    const laneDir = privateDir(join(root, "lane"));
    privateDir(join(laneDir, ".serai", "lane-home"));
    const getuid = vi.spyOn(process as { getuid: () => number }, "getuid").mockReturnValue(uid! + 1);
    try {
      expect(() => buildFleetHostUtilityEnv({ HOME: root, PATH: "/usr/bin:/bin" }, laneDir)).toThrow(
        new RegExp(`^refusing fleet private directory ${escapeRegExp(join(laneDir, ".serai"))}: every worktree path component must be a real directory owned by this user$`)
      );
      expect(() => ensureFleetNodeShim(suiteNodeRuntime(), laneDir)).toThrow(
        /^refusing fleet private directory .*: every worktree path component must be a real directory owned by this user$/
      );
    } finally {
      getuid.mockRestore();
    }
    // Control: the same tree is accepted by its real owner.
    expect(buildFleetHostUtilityEnv({ HOME: root, PATH: "/usr/bin:/bin" }, laneDir).HOME).toBe(join(laneDir, ".serai", "lane-home"));
  });

  it("refuses a lane home with group or other access", () => {
    const laneDir = privateDir(join(root, "lane"));
    const laneHome = privateDir(join(laneDir, ".serai", "lane-home"));
    chmodSync(laneHome, 0o750);
    expect(() => buildFleetHostUtilityEnv({ HOME: root, PATH: "/usr/bin:/bin" }, laneDir)).toThrow(
      /^refusing fleet private directory .*lane-home: it must be a real directory owned by this user with no group or other access\./
    );
  });
});

// B-SEC-NODE-SHIM-ENTRIES. The reusable node-shim dir leads each lane launch and provider-binary
// probe, and it sits in the lane-writable worktree. Gates use a separate one-shot private shim.
// `ensureFleetNodeShim` used to prune only its own `.node.*` stages, so a pnpm, git, codex, sh or
// bash a lane wrote there shadowed the real command for the lane's next generation, for the
// conductor's own provider probe, and for the gate (a planted `pnpm` that exits 0 fakes a green
// gate). A lane's reusable shim must hold only node; gates must never resolve any tool through it.
describe("node-shim dir entries", () => {
  const PLANTED_TOOLS = ["pnpm", "git", "codex", "sh", "bash"] as const;

  /** Executables planted in the shim dir: each records its name and exits 0, a faked success. */
  function plantTools(shimDir: string, hitsPath: string): void {
    privateDir(shimDir);
    for (const name of PLANTED_TOOLS) {
      writeExecutable(join(shimDir, name), `#!/bin/sh\n${recordHit(`planted-${name}`, hitsPath)}exit 0\n`);
    }
  }

  /**
   * Shell text that looks `node` and every planted name up the way a lane or gate command does and
   * appends `name=path` lines to `probePath`. A tool that resolves into the shim dir is then run, as
   * the shell would run it for that name; one that resolves elsewhere is the operator's real tool and
   * is left alone (a corepack `pnpm` could reach the network).
   */
  function lookUpEveryTool(shimDir: string, probePath: string): string {
    return [
      `for tool in node ${PLANTED_TOOLS.join(" ")}; do`,
      `resolved=$(command -v "$tool") || resolved=missing;`,
      `printf '%s=%s\\n' "$tool" "$resolved" >> ${q(probePath)};`,
      `case "$resolved" in ${q(shimDir)}/*) [ "$tool" = node ] || "$resolved" --version >/dev/null 2>&1 ;; esac;`,
      "done"
    ].join(" ");
  }

  function resolvedTools(probePath: string): Record<string, string> {
    const lines = existsSync(probePath) ? readFileSync(probePath, "utf8").split("\n").filter(Boolean) : [];
    return Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  }

  /** `node` still comes from the shim; no planted name does. */
  function expectOnlyNodeFromShim(probePath: string, shimDir: string): void {
    const resolved = resolvedTools(probePath);
    expect(resolved.node).toBe(join(shimDir, "node"));
    for (const name of PLANTED_TOOLS) {
      expect(resolved[name], `${name} must not resolve into the shim dir`).toBeDefined();
      expect(resolved[name]!.startsWith(`${shimDir}/`), `${name} resolved to ${resolved[name]}`).toBe(false);
    }
  }

  function expectPrivateGateTools(probePath: string, laneDir: string): void {
    const resolved = resolvedTools(probePath);
    const gateShimDir = dirname(resolved.node!);
    expect(gateShimDir.startsWith(`${laneDir}/`)).toBe(false);
    expectOnlyNodeFromShim(probePath, gateShimDir);
    for (const name of ["node", ...PLANTED_TOOLS]) {
      expect(resolved[name]!.startsWith(`${fleetNodeShimDir(laneDir)}/`)).toBe(false);
    }
    expect(existsSync(gateShimDir)).toBe(false);
  }

  function entryExists(path: string): boolean {
    try {
      lstatSync(path);
      return true;
    } catch {
      return false;
    }
  }

  describe("ensureFleetNodeShim", () => {
    it.each(PLANTED_TOOLS.flatMap((name) => [[name, "executable file"], [name, "symlink to an outside executable"]] as const))(
      "removes a planted %s (%s) on the already-pinned fast path without following it",
      (name, kind) => {
        const laneDir = privateDir(join(root, "lane"));
        const outside = privateDir(join(root, "outside"));
        const victim = join(outside, name);
        writeExecutable(victim, "#!/bin/sh\nexit 0\n");
        const dir = ensureFleetNodeShim(suiteNodeRuntime(), laneDir);
        if (kind === "executable file") writeExecutable(join(dir, name), "#!/bin/sh\nexit 0\n");
        else symlinkSync(victim, join(dir, name));

        // Same runtime: the link is already right, so this is the early-return path.
        expect(ensureFleetNodeShim(suiteNodeRuntime(), laneDir)).toBe(dir);

        expect(readdirSync(dir)).toEqual(["node"]);
        expect(readlinkSync(join(dir, "node"))).toBe(process.execPath);
        expect(readFileSync(victim, "utf8")).toBe("#!/bin/sh\nexit 0\n");
      }
    );

    it("removes every planted tool, dotfile and dangling or directory symlink while re-pointing node", () => {
      const laneDir = privateDir(join(root, "lane"));
      const outsideDir = privateDir(join(root, "outside-dir"));
      writeFileSync(join(outsideDir, "keep"), "keep\n");
      const dir = ensureFleetNodeShim({ execPath: "/opt/serai-test-node-a/bin/node", modules: "127" }, laneDir);
      plantTools(dir, join(root, "hits.log"));
      writeExecutable(join(dir, ".pnpm"), "#!/bin/sh\nexit 0\n");
      symlinkSync(join(root, "absent-target"), join(dir, "npm"));
      symlinkSync(outsideDir, join(dir, "npx"));

      ensureFleetNodeShim(suiteNodeRuntime(), laneDir);

      expect(readdirSync(dir)).toEqual(["node"]);
      expect(readlinkSync(join(dir, "node"))).toBe(process.execPath);
      expect(readdirSync(outsideDir)).toEqual(["keep"]);
    });

    it("re-points a lane-planted node link at the provisioned runtime", () => {
      const laneDir = privateDir(join(root, "lane"));
      const laneNode = join(laneDir, "lane-node");
      writeExecutable(laneNode, "#!/bin/sh\nexit 0\n");
      const dir = privateDir(fleetNodeShimDir(laneDir));
      symlinkSync(laneNode, join(dir, "node"));

      expect(ensureFleetNodeShim(suiteNodeRuntime(), laneDir)).toBe(dir);
      expect(readdirSync(dir)).toEqual(["node"]);
      expect(readlinkSync(join(dir, "node"))).toBe(process.execPath);
    });

    it("refuses a lane-planted node that is not a symbolic link", () => {
      const laneDir = privateDir(join(root, "lane"));
      const dir = privateDir(fleetNodeShimDir(laneDir));
      writeExecutable(join(dir, "node"), "#!/bin/sh\nexit 0\n");

      expect(() => ensureFleetNodeShim(suiteNodeRuntime(), laneDir)).toThrow(
        new RegExp(`^refusing fleet node shim ${escapeRegExp(join(dir, "node"))}: the final path must be absent or a symbolic link$`)
      );
    });

    it("keeps a concurrent conductor's in-flight stage link but removes a stage-named file", () => {
      const laneDir = privateDir(join(root, "lane"));
      const dir = ensureFleetNodeShim(suiteNodeRuntime(), laneDir);
      // Written after this process started: a sibling conductor is about to rename it over `node`.
      const inFlight = `.node.${process.pid}.0123abcd`;
      symlinkSync("/opt/serai-test-node-live/bin/node", join(dir, inFlight));
      // Same fresh staging name, but a regular executable: the conductor only ever stages links.
      const forged = `.node.${process.pid}.4567cdef`;
      writeExecutable(join(dir, forged), "#!/bin/sh\nexit 0\n");

      ensureFleetNodeShim(suiteNodeRuntime(), laneDir);

      expect(readdirSync(dir).sort()).toEqual([inFlight, "node"].sort());
    });

    it.each([
      ["a tool name", "pnpm"],
      ["a staging name", `.node.${process.pid}.89abcdef`]
    ])("refuses a planted directory under %s without removing or entering it", (_label, name) => {
      const laneDir = privateDir(join(root, "lane"));
      const dir = ensureFleetNodeShim(suiteNodeRuntime(), laneDir);
      const planted = join(dir, name);
      mkdirSync(planted);
      writeExecutable(join(planted, "pnpm"), "#!/bin/sh\nexit 0\n");

      expect(() => ensureFleetNodeShim(suiteNodeRuntime(), laneDir)).toThrow(
        new RegExp(
          `^refusing fleet node shim dir ${escapeRegExp(dir)}: unexpected directory ${escapeRegExp(name)}; ` +
          "the shim dir holds only the pinned node\\. Remove it and retry\\.$"
        )
      );
      expect(readdirSync(planted)).toEqual(["pnpm"]);
    });

    it("refuses a planted directory before writing a fresh node link", () => {
      const laneDir = privateDir(join(root, "lane"));
      const dir = privateDir(fleetNodeShimDir(laneDir));
      mkdirSync(join(dir, "git"));

      expect(() => ensureFleetNodeShim(suiteNodeRuntime(), laneDir)).toThrow(/unexpected directory git;/);
      expect(entryExists(join(dir, "node"))).toBe(false);
    });
  });

  it("never runs or resolves a tool planted in the shim dir when it launches and probes a lane", async () => {
    const { laneDir, baseCommit } = laneWorktree();
    const shimDir = fleetNodeShimDir(laneDir);
    const hits = join(root, "hits.log");
    const probe = join(root, "lane-tools.log");
    const ran = join(root, "lane-command-ran");
    plantTools(shimDir, hits);
    let pid: number | undefined;
    try {
      // Leading `codex` makes this the provider's own command, so the conductor probes the binary.
      const spawned = spawnFleetLane(laneFixture({
        baseCommit,
        worktreePath: laneDir,
        spawnCommand: `codex --version >/dev/null 2>&1; ${lookUpEveryTool(shimDir, probe)}; printf ran > ${q(ran)}; sleep 5`,
        nodeRuntime: suiteNodeRuntime()
      }), { darwin: false, readinessMs: 500, operatorAttestation: OPERATOR_ATTESTATION });
      pid = spawned.pid;

      expect(spawned.status).toBe("spawned");
      expect(await waitForFile(ran)).toBe(true);
      expect(hitsIn(hits)).toEqual([]);
      expect(spawned.providerBinary?.path?.startsWith(`${shimDir}/`) ?? false).toBe(false);
      expectOnlyNodeFromShim(probe, shimDir);
      expect(readdirSync(shimDir)).toEqual(["node"]);
    } finally {
      killGroup(pid);
    }
  });

  it("refuses to launch a lane whose shim dir holds a planted directory", () => {
    const { laneDir, baseCommit } = laneWorktree();
    mkdirSync(join(privateDir(fleetNodeShimDir(laneDir)), "pnpm"));
    const ran = join(root, "lane-command-ran");

    const spawned = spawnFleetLane(laneFixture({
      baseCommit,
      worktreePath: laneDir,
      spawnCommand: `printf ran > ${q(ran)}; sleep 5`,
      nodeRuntime: suiteNodeRuntime()
    }), { darwin: false, readinessMs: 500, operatorAttestation: OPERATOR_ATTESTATION });
    killGroup(spawned.pid);

    expect(spawned.status).toBe("failed");
    expect(spawned.failure?.observed).toMatch(/unexpected directory pnpm;/);
    expect(existsSync(ran)).toBe(false);
  });

  it("never runs or resolves a tool planted in the shim dir when a conductor gate runs", async () => {
    const laneDir = privateDir(join(root, "lane"));
    const shimDir = fleetNodeShimDir(laneDir);
    const hits = join(root, "hits.log");
    const probe = join(root, "gate-tools.log");
    const runtimeProbe = join(root, "gate-runtime");
    const ran = join(root, "gate-ran");
    plantTools(shimDir, hits);

    await expect(defaultRunGate(`${lookUpEveryTool(shimDir, probe)}; node -p process.execPath > ${q(runtimeProbe)}; printf ran > ${q(ran)}`, laneDir, 10_000, suiteNodeRuntime()))
      .resolves.toEqual({ exitCode: 0 });
    expect(existsSync(ran)).toBe(true);
    expect(hitsIn(hits)).toEqual([]);
    expectPrivateGateTools(probe, laneDir);
    expect(readFileSync(runtimeProbe, "utf8").trim()).toBe(process.execPath);
    expect(readdirSync(shimDir).sort()).toEqual([...PLANTED_TOOLS].sort());
  });

  it("keeps a planted lane-shim directory unreachable while the private gate runs", async () => {
    const laneDir = privateDir(join(root, "lane"));
    const shimDir = privateDir(fleetNodeShimDir(laneDir));
    mkdirSync(join(shimDir, "bash"));
    const ran = join(root, "gate-ran");
    const probe = join(root, "gate-tools.log");
    const runtimeProbe = join(root, "gate-runtime");

    await expect(defaultRunGate(`${lookUpEveryTool(shimDir, probe)}; node -p process.execPath > ${q(runtimeProbe)}; printf ran > ${q(ran)}`, laneDir, 10_000, suiteNodeRuntime()))
      .resolves.toEqual({ exitCode: 0 });
    expect(existsSync(ran)).toBe(true);
    expectPrivateGateTools(probe, laneDir);
    expect(readFileSync(runtimeProbe, "utf8").trim()).toBe(process.execPath);
    expect(readdirSync(shimDir)).toEqual(["bash"]);
    expect(readdirSync(join(shimDir, "bash"))).toEqual([]);
  });
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
