import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import {
  classifyHubShimRepoRoot,
  effectiveHubShimTarget,
  ensureLocalHubShims,
  hubShimDoctorFixPrefix,
  hubShimRepairInvocation,
  inspectHubCommandAvailability,
  persistentPrimaryCheckoutFor,
  readManagedShimRepoRoot
} from "../src/hub-shim.js";

/**
 * The transport fixtures below deliberately run the shim against a throwaway checkout
 * under `tmpdir()`, which is exactly what the persistence guard refuses. They opt into
 * the same documented escape hatch `ConnectConfigOptions.allowTransientPaths` gives
 * hook/MCP wiring; the guard itself is exercised without it further down.
 */
const TRANSIENT_FIXTURE = { allowTransientPaths: true } as const;

function makeTempHome(): string {
  return mkdtempSync(join(tmpdir(), "serai-hub-shim-home-"));
}

/**
 * A writable fixture root that classifies like a real primary checkout.
 *
 * It cannot come from `mkdtempSync(tmpdir())`: the classifier denies `/tmp` and
 * `/var/folders` by design, and every in-repo path is denied too whenever this suite runs
 * from a fleet-lane worktree. `/var/tmp` is not an option either — it is world-writable
 * with the sticky bit, so a fixed name there is a predictable path another uid can already
 * own, turning `mkdtemp` into EACCES and the cleanup into a silent no-op. The operator's
 * own cache directory is user-owned, persistent, and matched by none of the transient
 * shapes, and the base under it is a per-run `mkdtemp` so concurrent runs cannot collide on
 * a name. The precondition assertion makes an unusual host fail loudly instead of passing
 * silently.
 */
const FIXTURE_CACHE_PARENT = join(
  process.platform === "darwin" ? join(homedir(), "Library", "Caches") : join(homedir(), ".cache"),
  "serai-hub-shim-tests"
);

/**
 * Resolved once at module load, deliberately: `withProcessHome` repoints `$HOME` (and with
 * it `homedir()`) during individual tests, and the fixture base must not follow it.
 */
function createPersistentFixtureBase(prefix: string): string {
  mkdirSync(FIXTURE_CACHE_PARENT, { recursive: true, mode: 0o700 });
  return mkdtempSync(join(FIXTURE_CACHE_PARENT, prefix));
}

const PERSISTENT_FIXTURE_BASE = createPersistentFixtureBase("unit-");

function makePersistentFixtureRoot(prefix: string): string {
  const root = mkdtempSync(join(PERSISTENT_FIXTURE_BASE, prefix));
  expect(classifyHubShimRepoRoot(root)).toBe("persistent");
  return root;
}

// Leave nothing behind: this run's base goes recursively (so a test that forgot its own
// cleanup still cannot leak), and the shared parent goes too once it is empty — a
// concurrent suite still holding its own base keeps it, and ENOTEMPTY is expected then.
afterAll(() => {
  rmSync(PERSISTENT_FIXTURE_BASE, { recursive: true, force: true });
  try {
    rmdirSync(FIXTURE_CACHE_PARENT);
  } catch {
    // Still in use by a parallel run, or never created.
  }
});

describe("persistent fixture base", () => {
  it("is a per-run directory under the user's own cache, never a shared temp path", () => {
    // Two properties, both load-bearing. It has to classify `persistent`, or the guard
    // under test would refuse the fixtures themselves; and it must not be a fixed name
    // under a world-writable sticky directory, where another uid can pre-own the path and
    // turn every fixture into EACCES while the cleanup silently no-ops.
    expect(classifyHubShimRepoRoot(PERSISTENT_FIXTURE_BASE)).toBe("persistent");
    expect(resolve(PERSISTENT_FIXTURE_BASE).startsWith(`${resolve(homedir())}/`)).toBe(true);
    for (const shared of ["/tmp/", "/private/tmp/", "/var/tmp/", "/var/folders/"]) {
      expect(resolve(PERSISTENT_FIXTURE_BASE).startsWith(shared)).toBe(false);
    }
  });

  it("hands a different base to every run, so concurrent suites cannot collide", () => {
    const other = createPersistentFixtureBase("unit-");
    try {
      expect(other).not.toBe(PERSISTENT_FIXTURE_BASE);
      expect(dirname(other)).toBe(dirname(PERSISTENT_FIXTURE_BASE));
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});

/**
 * Run `fn` with the process's home pointing at `home`.
 *
 * The write guard fires only on the machine-wide entrypoint — the `~/.local/bin` under the
 * process's OWN home — so a fixture home has to BE that home for the refusal to be
 * reachable at all. `os.homedir()` reads `$HOME` on POSIX, and the previous value is
 * restored even when the body throws.
 */
function withProcessHome<T>(home: string, fn: () => T): T {
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    expect(resolve(homedir())).toBe(resolve(home));
    return fn();
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
}

function makeFallbackRepo(): string {
  const repoRoot = mkdtempSync(join(tmpdir(), "serai-hub-shim-repo-"));
  const cliDir = join(repoRoot, "apps", "cli");
  const binDir = join(cliDir, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(repoRoot, "package.json"), JSON.stringify({ private: true }));
  writeFileSync(join(repoRoot, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
  writeFileSync(
    join(cliDir, "package.json"),
    JSON.stringify({
      name: "@serai/cli",
      version: "0.0.0",
      type: "module"
    })
  );
  writeFileSync(
    join(cliDir, "emit.mjs"),
    [
      'const exitArg = process.argv.find((arg) => arg.startsWith("--exit="));',
      'const args = process.argv.slice(2);',
      'process.stdout.write(JSON.stringify({ ok: true, args, ...(args.includes("--include-cwd") ? { cwd: process.cwd() } : {}), ...(args.includes("--include-color-env") ? { forceColor: process.env.FORCE_COLOR ?? null, noColor: process.env.NO_COLOR ?? null } : {}) }));',
      'process.stderr.write("child-stderr");',
      'process.exitCode = exitArg ? Number(exitArg.slice("--exit=".length)) : 0;'
    ].join("\n")
  );
  const tsxPath = join(binDir, "tsx");
  writeFileSync(
    tsxPath,
    [
      "#!/usr/bin/env sh",
      "shift",
      "shift",
      'exec node "$(dirname "$0")/../../emit.mjs" "$@"'
    ].join("\n"),
    { mode: 0o755 }
  );
  chmodSync(tsxPath, 0o755);
  return repoRoot;
}

function writePrimaryLauncher(repoRoot: string, relativePath: string, label: string): void {
  const launcherPath = join(repoRoot, relativePath);
  mkdirSync(dirname(launcherPath), { recursive: true });
  writeFileSync(
    launcherPath,
    [
      `process.stdout.write(JSON.stringify({ launcher: ${JSON.stringify(label)}, args: process.argv.slice(2) }));`,
      `process.stderr.write(${JSON.stringify(`${label}-stderr`)});`,
      "process.exitCode = 17;"
    ].join("\n")
  );
}

function runShim(home: string, args: string[], cwd?: string, envOverrides: Record<string, string | undefined> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", ...envOverrides };
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete env[name];
  }
  return spawnSync(join(home, ".local", "bin", "hub"), args, {
    encoding: "utf8",
    ...(cwd ? { cwd } : {}),
    env
  });
}

describe("hub command shims", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
  });

  it("installs idempotent hub and hub-hook wrappers under ~/.local/bin", () => {
    const home = makeTempHome();
    tempDirs.push(home);
    const repoRoot = "/repo with spaces/serai";

    const first = ensureLocalHubShims(home, repoRoot);
    expect(first.map((item) => [item.name, item.action])).toEqual([
      ["hub", "write"],
      ["hub-hook", "write"]
    ]);

    const hubPath = join(home, ".local", "bin", "hub");
    const hookPath = join(home, ".local", "bin", "hub-hook");
    expect(existsSync(hubPath)).toBe(true);
    expect(existsSync(hookPath)).toBe(true);
    const content = readFileSync(hubPath, "utf8");
    expect(content).toContain("Managed by Serai local hub shim");
    expect(content).toContain("REPO_ROOT='/repo with spaces/serai'");
    expect(content).toContain("apps/cli/bin/dev-hook.mjs");
    expect(content).toContain('TSX_BIN="$CLI_ROOT/node_modules/.bin/tsx"');

    const second = ensureLocalHubShims(home, repoRoot);
    expect(second.every((item) => item.action === "skip-unchanged")).toBe(true);
  });

  it("does not overwrite a non-Serai command already named hub", () => {
    const home = makeTempHome();
    tempDirs.push(home);
    const hubPath = join(home, ".local", "bin", "hub");
    mkdirSync(dirname(hubPath), { recursive: true });
    writeFileSync(hubPath, "#!/bin/sh\necho foreign\n", { mode: 0o755 });
    chmodSync(hubPath, 0o755);

    const result = ensureLocalHubShims(home, "/repo");
    expect(result.find((item) => item.name === "hub")?.action).toBe("skip-existing");
    expect(readFileSync(hubPath, "utf8")).toContain("echo foreign");
    expect(result.find((item) => item.name === "hub-hook")?.action).toBe("write");
  });

  it("reports installed shims separately from PATH reachability", () => {
    const home = makeTempHome();
    tempDirs.push(home);
    ensureLocalHubShims(home, "/repo");
    const localBin = join(home, ".local", "bin");

    const missingPath = inspectHubCommandAvailability(home, dirname(localBin));
    expect(missingPath.hub.installed).toBe(true);
    expect(missingPath.hub.resolvable).toBe(false);
    expect(missingPath.pathIncludesLocalBin).toBe(false);
    expect(missingPath.remediation.join("\n")).toContain("Add");

    const presentPath = inspectHubCommandAvailability(home, `${localBin}${delimiter}${dirname(localBin)}`);
    expect(presentPath.hub.resolvable).toBe(true);
    expect(presentPath.hub.resolvedPath).toBe(join(localBin, "hub"));
    expect(presentPath.hubHook.resolvable).toBe(true);
    expect(presentPath.pathIncludesLocalBin).toBe(true);
  });

  it("keeps the source fallback stdout JSON-clean while preserving child stderr", () => {
    const home = makeTempHome();
    const repoRoot = makeFallbackRepo();
    tempDirs.push(home, repoRoot);
    ensureLocalHubShims(home, repoRoot, TRANSIENT_FIXTURE);

    const result = runShim(home, ["status", "--json"]);
    const expected = { ok: true, args: ["status", "--json"] };

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(expected);
    expect(result.stdout).toBe(JSON.stringify(expected));
    expect(result.stdout).not.toContain("@serai/cli");
    expect(result.stdout).not.toContain("child-stderr");
    expect(result.stderr).toContain("child-stderr");
  });

  it.each([
    ["NO_COLOR", ["status", "--include-color-env"], { FORCE_COLOR: "1", NO_COLOR: "1" }],
    ["--json", ["status", "--json", "--include-color-env"], { FORCE_COLOR: "1", NO_COLOR: undefined }]
  ] as const)("removes FORCE_COLOR before Node starts when %s requests clean output", (_reason, args, env) => {
    const home = makeTempHome();
    const repoRoot = makeFallbackRepo();
    tempDirs.push(home, repoRoot);
    ensureLocalHubShims(home, repoRoot, TRANSIENT_FIXTURE);

    const result = runShim(home, [...args], undefined, env);

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ forceColor: null });
    expect(result.stderr).toBe("child-stderr");
  });

  it("propagates the source fallback child exit code exactly", () => {
    const home = makeTempHome();
    const repoRoot = makeFallbackRepo();
    tempDirs.push(home, repoRoot);
    ensureLocalHubShims(home, repoRoot, TRANSIENT_FIXTURE);

    const result = runShim(home, ["status", "--json", "--exit=23"]);

    expect(result.status, result.stderr).toBe(23);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      args: ["status", "--json", "--exit=23"]
    });
    expect(result.stdout).not.toContain("child-stderr");
    expect(result.stderr).toContain("child-stderr");
  });

  it("preserves the caller cwd through the source fallback", () => {
    const home = makeTempHome();
    const repoRoot = makeFallbackRepo();
    const callerDir = mkdtempSync(join(tmpdir(), "serai-hub-shim-caller-"));
    tempDirs.push(home, repoRoot, callerDir);
    ensureLocalHubShims(home, repoRoot, TRANSIENT_FIXTURE);

    const result = runShim(home, ["status", "--json", "--include-cwd"], callerDir);

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      args: ["status", "--json", "--include-cwd"],
      cwd: realpathSync(callerDir)
    });
  });

  it.each([
    ["development launcher", "apps/cli/bin/dev-hook.mjs", "dev"],
    ["bundle launcher", "apps/cli/dist/hub-cli.bundle.mjs", "bundle"]
  ])("keeps the primary %s transport byte-identical", (_name, relativePath, label) => {
    const home = makeTempHome();
    const repoRoot = mkdtempSync(join(tmpdir(), "serai-hub-shim-primary-"));
    tempDirs.push(home, repoRoot);
    writePrimaryLauncher(repoRoot, relativePath, label);
    ensureLocalHubShims(home, repoRoot, TRANSIENT_FIXTURE);

    const result = runShim(home, ["status", "--json"]);

    expect(result.status).toBe(17);
    expect(result.stdout).toBe(JSON.stringify({ launcher: label, args: ["status", "--json"] }));
    expect(result.stderr).toBe(`${label}-stderr`);
  });
});


describe("machine-wide shim persistence guard", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
  });

  const FLEET_ROOT = "/Users/tester/vegrun/.serai/cache/fleets/demo-group/worktrees/lane-1";
  const AGENT_WORKTREE_ROOT = "/Users/tester/vegrun/.claude/worktrees/agent-demo";

  it.each([
    ["a fleet lane worktree", FLEET_ROOT, /a fleet lane worktree under \.serai\/cache\/fleets/],
    ["a /tmp checkout", "/tmp/serai-throwaway/serai", /a temporary directory/],
    ["the macOS realpath of /tmp", "/private/tmp/serai-throwaway/serai", /a temporary directory/],
    ["a /var/folders checkout", "/var/folders/ab/cd0000gn/T/serai-throwaway/serai", /a temporary directory/],
    ["an agent worktree", AGENT_WORKTREE_ROOT, /an agent worktree under \.claude\/worktrees/]
  ])("refuses %s and writes nothing", (_label, repoRoot, expected) => {
    const home = makeTempHome();
    tempDirs.push(home);

    withProcessHome(home, () => {
      expect(() => ensureLocalHubShims(home, repoRoot)).toThrowError(expected);
      expect(() => ensureLocalHubShims(home, repoRoot))
        .toThrowError(/Refusing to point the machine-wide hub shim/);
      expect(existsSync(join(home, ".local", "bin", "hub"))).toBe(false);
      expect(existsSync(join(home, ".local", "bin", "hub-hook"))).toBe(false);
    });
  });

  it("says what a refusal did and did not undo", () => {
    // The guard fires at the shim write, by which point connect/update have already applied
    // hook, MCP and skill wiring. Without that sentence the operator reads the refusal as a
    // whole-command abort and re-runs from the primary checkout expecting a clean slate.
    const home = makeTempHome();
    tempDirs.push(home);

    withProcessHome(home, () => {
      expect(() => ensureLocalHubShims(home, FLEET_ROOT))
        .toThrowError(/already wired \(hooks, MCP entries, skills, repo binding\) stays applied/);
    });
  });

  it("refuses a linked git worktree parked at an ordinary path", () => {
    const home = makeTempHome();
    // A linked worktree at a path no denylist covers: `.git` is a `gitdir:` FILE, while a
    // primary checkout's `.git` is a directory. This is the shape `forbiddenGeneratedPath`
    // alone misses, and the reason the guard needs a positive primary-checkout probe.
    const worktree = makePersistentFixtureRoot("linked-");
    tempDirs.push(home, worktree);
    writeFileSync(join(worktree, ".git"), "gitdir: /Users/tester/vegrun/.git/worktrees/lane-1\n");

    expect(classifyHubShimRepoRoot(worktree)).toBe("linked-worktree");
    withProcessHome(home, () => {
      expect(() => ensureLocalHubShims(home, worktree)).toThrowError(/a linked git worktree/);
      expect(existsSync(join(home, ".local", "bin", "hub"))).toBe(false);
    });
  });

  it.each(["temp", "physical-temp", "fleet-cache", "linked-worktree", "persistent"])(
    "classifies a stable symlink and a nested symlink by their %s target",
    (kind) => {
      const home = makeTempHome();
      const aliases = makePersistentFixtureRoot("aliases-");
      const primary = makePersistentFixtureRoot("alias-primary-");
      // Exercise the classifier's known transient path shape, independent of
      // TMPDIR (fleet executable tests deliberately use a private persistent path).
      const temporary = mkdtempSync("/tmp/serai-hub-shim-transient-");
      tempDirs.push(home, aliases, primary, temporary);
      const target = kind === "temp" ? temporary
        : kind === "physical-temp" ? realpathSync(temporary)
        : kind === "fleet-cache" ? join(primary, ".serai", "cache", "fleets", "lane")
        : join(primary, "checkout");
      mkdirSync(target, { recursive: true });
      if (kind === "linked-worktree") {
        writeFileSync(join(target, ".git"), `gitdir: ${primary}/.git/worktrees/lane\n`);
      } else {
        mkdirSync(join(target, ".git"), { recursive: true });
      }
      const direct = join(aliases, "direct");
      const nested = join(aliases, "nested");
      symlinkSync(target, direct, "dir");
      symlinkSync(direct, nested, "dir");
      const expected = kind === "physical-temp" ? "temp" : kind;
      for (const alias of [direct, nested]) {
        expect(classifyHubShimRepoRoot(alias)).toBe(expected);
        withProcessHome(home, () => {
          if (kind === "persistent") {
            expect(ensureLocalHubShims(home, alias).every((result) => result.action === "write")).toBe(true);
          } else {
            expect(() => ensureLocalHubShims(home, alias)).toThrowError(/Refusing to point the machine-wide hub shim/);
            expect(existsSync(join(home, ".local", "bin", "hub"))).toBe(false);
          }
        });
      }
      if (kind !== "persistent") {
        // Existing managed shims receive the same physical-target drift verdict as new installs.
        ensureLocalHubShims(home, nested, TRANSIENT_FIXTURE);
        expect(inspectHubCommandAvailability(home).hub.shim).toEqual({ managed: true, drifted: true, repoRootClass: expected });
      }
    }
  );

  it("installs from a persistent checkout", () => {
    const home = makeTempHome();
    const repoRoot = makePersistentFixtureRoot("primary-");
    tempDirs.push(home, repoRoot);

    const result = withProcessHome(home, () => ensureLocalHubShims(home, repoRoot));
    expect(result.map((item) => [item.name, item.action])).toEqual([
      ["hub", "write"],
      ["hub-hook", "write"]
    ]);
    expect(readFileSync(join(home, ".local", "bin", "hub"), "utf8")).toContain(`REPO_ROOT='${repoRoot}'`);
  });

  it("still installs when the repoRoot does not exist yet (only transient SHAPES are refused)", () => {
    const home = makeTempHome();
    tempDirs.push(home);

    expect(classifyHubShimRepoRoot("/repo/not-materialized")).toBe("missing");
    const result = withProcessHome(home, () => ensureLocalHubShims(home, "/repo/not-materialized"));
    expect(result.every((item) => item.action === "write")).toBe(true);
  });

  it("honors the allowTransientPaths escape hatch", () => {
    const home = makeTempHome();
    tempDirs.push(home);

    const result = withProcessHome(home, () => ensureLocalHubShims(home, FLEET_ROOT, { allowTransientPaths: true }));
    expect(result.every((item) => item.action === "write")).toBe(true);
    expect(readFileSync(join(home, ".local", "bin", "hub"), "utf8")).toContain(`REPO_ROOT='${FLEET_ROOT}'`);
  });

  it("leaves an already-installed shim byte-identical when it refuses", () => {
    const home = makeTempHome();
    const repoRoot = makePersistentFixtureRoot("primary-");
    tempDirs.push(home, repoRoot);

    withProcessHome(home, () => {
      ensureLocalHubShims(home, repoRoot);
      const before = readFileSync(join(home, ".local", "bin", "hub"), "utf8");
      expect(() => ensureLocalHubShims(home, FLEET_ROOT)).toThrowError(/Refusing to point/);
      expect(readFileSync(join(home, ".local", "bin", "hub"), "utf8")).toBe(before);
    });
  });

  it("does not police a --homeDir the process does not call home", () => {
    // The rule protects the process's own ~/.local/bin, not every shim ever written. The CLI
    // suite passes `--homeDir <throwaway>` constantly while $HOME points elsewhere, and that
    // binary is on nobody's PATH. Regression for cli-problem.test.ts's JSONL-backend connect
    // case, which runs `connect --homeDir <projectRoot>/home` outside demo mode.
    const home = makeTempHome();
    tempDirs.push(home);
    expect(resolve(home)).not.toBe(resolve(homedir()));

    const result = ensureLocalHubShims(home, FLEET_ROOT);
    expect(result.every((item) => item.action === "write")).toBe(true);
  });

  it("keys the machine-wide rule on the process home, not on how the home path looks", () => {
    // Inferring "machine-wide" from the home path's SHAPE gets both directions wrong and
    // couples the guard to wherever TMPDIR points: under a TMPDIR inside the operator's home
    // a throwaway home would start classifying persistent and the rule would invert.
    const persistentShapedHome = makePersistentFixtureRoot("home-");
    tempDirs.push(persistentShapedHome);
    expect(classifyHubShimRepoRoot(persistentShapedHome)).toBe("persistent");
    expect(ensureLocalHubShims(persistentShapedHome, FLEET_ROOT).every((item) => item.action === "write"))
      .toBe(true);

    const transientShapedHome = mkdtempSync("/tmp/serai-hub-shim-transient-home-");
    tempDirs.push(transientShapedHome);
    expect(classifyHubShimRepoRoot(transientShapedHome)).not.toBe("persistent");
    withProcessHome(transientShapedHome, () => {
      expect(() => ensureLocalHubShims(transientShapedHome, FLEET_ROOT))
        .toThrowError(/Refusing to point/);
    });
  });

  it.each([
    [FLEET_ROOT, "fleet-cache"],
    [AGENT_WORKTREE_ROOT, "agent-worktree"],
    ["/tmp/serai-throwaway", "temp"],
    ["/private/tmp/serai-throwaway", "temp"],
    ["/var/folders/ab/cd0000gn/T/serai-throwaway", "temp"],
    // The temp roots themselves, not just their children: forbiddenGeneratedPath matches
    // "/tmp/" with the trailing slash, so these used to classify persistent.
    ["/tmp", "temp"],
    ["/private/tmp", "temp"],
    ["/var/folders", "temp"],
    // Temp roots the shared denylist did not name before: these classified `missing`.
    ["/var/tmp/serai-throwaway", "temp"],
    ["/private/var/tmp/serai-throwaway", "temp"],
    ["/private/var/folders/ab/cd0000gn/T/serai-throwaway", "temp"],
    ["/dev/shm/serai-throwaway", "temp"],
    ["/var/tmp", "temp"],
    ["/private/var/folders", "temp"],
    ["/dev/shm", "temp"],
    // A Windows-spelled lane: the container markers are matched on the separator-normalized copy.
    ["/repo/primary\\.serai\\cache\\fleets\\g\\worktrees\\lane-1", "fleet-cache"],
    ["/repo/primary\\.claude\\worktrees\\agent-demo", "agent-worktree"],
    ["/repo/not-materialized", "missing"]
  ])("classifies %s as %s", (repoRoot, expected) => {
    expect(classifyHubShimRepoRoot(repoRoot)).toBe(expected);
  });
});

describe("managed shim drift", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
  });

  const FLEET_ROOT = "/Users/tester/vegrun/.serai/cache/fleets/demo-group/worktrees/lane-1";

  function localBinPath(home: string): string {
    return join(home, ".local", "bin");
  }

  function writeForeignHub(dir: string, name = "hub"): string {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, "#!/bin/sh\necho foreign\n", { mode: 0o755 });
    chmodSync(path, 0o755);
    return path;
  }

  it("reads the baked REPO_ROOT back, including a path carrying a single quote", () => {
    const home = makeTempHome();
    tempDirs.push(home);
    const repoRoot = "/repo/o'brien/serai";
    ensureLocalHubShims(home, repoRoot);

    expect(readManagedShimRepoRoot(join(localBinPath(home), "hub"))).toBe(repoRoot);
  });

  it.each([
    ["a foreign command", "#!/bin/sh\necho foreign\n"],
    ["a missing file", undefined]
  ])("returns no REPO_ROOT for %s", (_label, content) => {
    const home = makeTempHome();
    tempDirs.push(home);
    const hubPath = join(localBinPath(home), "hub");
    if (content !== undefined) {
      mkdirSync(dirname(hubPath), { recursive: true });
      writeFileSync(hubPath, content, { mode: 0o755 });
    }

    expect(readManagedShimRepoRoot(hubPath)).toBeUndefined();
  });

  it("flags a shim pointing into a fleet lane worktree, with the class and a repair fix", () => {
    const home = makeTempHome();
    tempDirs.push(home);
    // Exactly the pre-guard state DB31-7 recorded: a managed shim already baked with a
    // fleet-lane REPO_ROOT. Planting it needs the escape hatch; detecting it must not.
    ensureLocalHubShims(home, FLEET_ROOT, { allowTransientPaths: true });

    const report = inspectHubCommandAvailability(home, localBinPath(home));
    expect(report.hub.installed).toBe(true);
    expect(report.hub.resolvable).toBe(true);
    expect(report.hub.shim).toEqual({ managed: true, repoRootClass: "fleet-cache", drifted: true });
    expect(report.hub.resolvedShim).toBeUndefined();
    expect(effectiveHubShimTarget(report.hub).drifted).toBe(true);
    expect(report.hubHook.shim.drifted).toBe(true);
    const bothDrifted = report.remediation.join("\n");
    // Both managed files are drifted here, and each is named for itself: an operator told
    // only about `hub` would leave the hook shim — the one every PreToolUse call goes
    // through — pointing at the dead lane.
    expect(bothDrifted).toContain("Managed hub shim points at a fleet lane worktree");
    expect(bothDrifted).toContain("Managed hub-hook shim points at a fleet lane worktree");
    // The class is the reportable fact; the lane path itself never reaches the readout.
    expect(JSON.stringify(report)).not.toContain(FLEET_ROOT);
  });

  it("flags a shim whose checkout was torn down, which stays installed and resolvable", () => {
    const home = makeTempHome();
    tempDirs.push(home);
    const repoRoot = makePersistentFixtureRoot("torn-down-");
    ensureLocalHubShims(home, repoRoot);
    rmSync(repoRoot, { recursive: true, force: true });

    const report = inspectHubCommandAvailability(home, localBinPath(home));
    expect(report.hub.installed).toBe(true);
    expect(report.hub.resolvable).toBe(true);
    expect(report.hub.shim.repoRootClass).toBe("missing");
    expect(report.hub.shim.drifted).toBe(true);
    expect(report.remediation.join("\n")).toContain("a checkout that no longer exists");
  });

  it("reports no drift for a persistent shim and none for a foreign command", () => {
    const home = makeTempHome();
    const repoRoot = makePersistentFixtureRoot("primary-");
    tempDirs.push(home, repoRoot);
    ensureLocalHubShims(home, repoRoot);

    const healthy = inspectHubCommandAvailability(home, localBinPath(home));
    expect(healthy.hub.shim).toEqual({ managed: true, repoRootClass: "persistent", drifted: false });
    expect(healthy.remediation.join("\n")).not.toContain("Managed hub shim points at");

    const foreignHome = makeTempHome();
    tempDirs.push(foreignHome);
    writeForeignHub(localBinPath(foreignHome));

    const foreign = inspectHubCommandAvailability(foreignHome, localBinPath(foreignHome));
    expect(foreign.hub.shim).toEqual({ managed: false, drifted: false });
    expect(foreign.remediation.join("\n")).not.toContain("Managed hub shim points at");
  });

  it("names hub-hook, not hub, when the hook shim is the only drifted one", () => {
    // `hub` and `hub-hook` are written independently, so a foreign binary already occupying
    // `hub` (skip-existing) leaves the managed hook shim as the sole drifted file. A
    // remediation line that says "Managed hub shim ..." then sends the operator to inspect a
    // file that is not a Serai shim at all, while the broken one goes unnamed.
    const home = makeTempHome();
    tempDirs.push(home);
    const foreignHub = writeForeignHub(localBinPath(home));
    ensureLocalHubShims(home, FLEET_ROOT, { allowTransientPaths: true });

    const report = inspectHubCommandAvailability(home, localBinPath(home));
    expect(report.hub.shim).toEqual({ managed: false, drifted: false });
    expect(report.hubHook.shim).toEqual({ managed: true, repoRootClass: "fleet-cache", drifted: true });
    expect(readFileSync(foreignHub, "utf8")).toContain("echo foreign");

    const remediation = report.remediation.join("\n");
    expect(remediation).toContain("Managed hub-hook shim points at a fleet lane worktree");
    expect(remediation).not.toContain("Managed hub shim points at");
  });

  it("still reports a drifted managed shim that another hub shadows on PATH", () => {
    // The npm -g / homebrew shape: a foreign `hub` earlier on PATH. `hub.shim` is published
    // under `hub.path`, so it must describe THAT file — computing it from the PATH-resolved
    // binary said the managed shim was not a Serai shim at all and offered no repair, which
    // is the same installed:true/resolvable:true/empty-remediation blindness one PATH entry over.
    const home = makeTempHome();
    const foreignDir = mkdtempSync(join(tmpdir(), "serai-foreign-bin-"));
    tempDirs.push(home, foreignDir);
    ensureLocalHubShims(home, FLEET_ROOT, { allowTransientPaths: true });
    const foreignHub = writeForeignHub(foreignDir);

    const report = inspectHubCommandAvailability(home, `${foreignDir}${delimiter}${localBinPath(home)}`);
    expect(report.hub.resolvedPath).toBe(foreignHub);
    expect(report.hub.shim).toEqual({ managed: true, repoRootClass: "fleet-cache", drifted: true });
    expect(report.hub.resolvedShim).toEqual({ managed: false, drifted: false });
    // What actually runs is the foreign binary, so doctor must not route its fixes away from it.
    expect(effectiveHubShimTarget(report.hub).drifted).toBe(false);

    const remediation = report.remediation.join("\n");
    expect(remediation).toContain("Managed hub shim points at a fleet lane worktree");
    expect(remediation).toContain(`${foreignHub} shadows ${join(localBinPath(home), "hub")}`);
    // hub-hook is not shadowed, so its own entry carries no resolvedShim.
    expect(report.hubHook.resolvedShim).toBeUndefined();
    expect(report.hubHook.shim.drifted).toBe(true);
  });

  it("names the shim PATH actually runs when a drifted one shadows a healthy managed shim", () => {
    const home = makeTempHome();
    const staleHome = makeTempHome();
    const repoRoot = makePersistentFixtureRoot("primary-");
    tempDirs.push(home, staleHome, repoRoot);
    ensureLocalHubShims(home, repoRoot);
    ensureLocalHubShims(staleHome, FLEET_ROOT, { allowTransientPaths: true });

    const report = inspectHubCommandAvailability(
      home,
      `${localBinPath(staleHome)}${delimiter}${localBinPath(home)}`
    );
    expect(report.hub.shim.drifted).toBe(false);
    expect(report.hub.resolvedShim).toEqual({ managed: true, repoRootClass: "fleet-cache", drifted: true });
    expect(effectiveHubShimTarget(report.hub).drifted).toBe(true);

    const remediation = report.remediation.join("\n");
    expect(remediation).toContain(`The hub on PATH (${join(localBinPath(staleHome), "hub")})`);
    expect(remediation).toContain("a fleet lane worktree");
  });

  it("repairs a drifted shim on the next install from a persistent checkout", () => {
    const home = makeTempHome();
    const repoRoot = makePersistentFixtureRoot("primary-");
    tempDirs.push(home, repoRoot);
    ensureLocalHubShims(home, FLEET_ROOT, { allowTransientPaths: true });
    expect(inspectHubCommandAvailability(home, localBinPath(home)).hub.shim.drifted).toBe(true);

    const repaired = ensureLocalHubShims(home, repoRoot);
    expect(repaired.map((item) => [item.name, item.action, item.reason])).toEqual([
      ["hub", "write", "repaired managed shim drift (fleet-cache)"],
      ["hub-hook", "write", "repaired managed shim drift (fleet-cache)"]
    ]);

    const report = inspectHubCommandAvailability(home, localBinPath(home));
    expect(report.hub.shim.drifted).toBe(false);
    expect(report.hubHook.shim.drifted).toBe(false);
    expect(report.remediation).toEqual([]);
  });

  it("still refuses to touch a foreign hub while repairing the managed hook shim", () => {
    const home = makeTempHome();
    const repoRoot = makePersistentFixtureRoot("primary-");
    tempDirs.push(home, repoRoot);
    const hubPath = writeForeignHub(localBinPath(home));

    const result = ensureLocalHubShims(home, repoRoot);
    expect(result.find((item) => item.name === "hub")?.action).toBe("skip-existing");
    expect(readFileSync(hubPath, "utf8")).toContain("echo foreign");
    expect(result.find((item) => item.name === "hub-hook")?.action).toBe("write");
  });
});

describe("repairing a drifted shim from the checkout it was cut from", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
  });

  /** A primary checkout plus the lane worktree path a shim would be baked with. */
  function makeLaneUnderPrimary(container: string[], withCliEntry = true): { primary: string; lane: string } {
    const primary = makePersistentFixtureRoot("primary-");
    tempDirs.push(primary);
    const lane = join(primary, ...container);
    mkdirSync(lane, { recursive: true });
    if (withCliEntry) {
      mkdirSync(join(primary, "apps", "cli", "bin"), { recursive: true });
      writeFileSync(join(primary, "apps", "cli", "bin", "dev-hook.mjs"), "// fixture launcher\n");
    }
    return { primary, lane };
  }

  it("derives the primary checkout a fleet lane was cut from", () => {
    const { primary, lane } = makeLaneUnderPrimary([".serai", "cache", "fleets", "g", "worktrees", "lane-1"]);
    expect(classifyHubShimRepoRoot(lane)).toBe("fleet-cache");
    expect(persistentPrimaryCheckoutFor(lane)).toBe(primary);
  });

  it("derives the primary checkout an agent worktree was cut from", () => {
    const { primary, lane } = makeLaneUnderPrimary([".claude", "worktrees", "agent-demo"]);
    expect(classifyHubShimRepoRoot(lane)).toBe("agent-worktree");
    expect(persistentPrimaryCheckoutFor(lane)).toBe(primary);
  });

  // A backslash is an ordinary filename character on POSIX and the separator on win32. Marker
  // matching runs on a separator-normalized copy; the checkout handed back must be the path as the
  // host spells it, or it names a directory that does not exist (POSIX) or a `C:/…` spelling that
  // no caller's `resolve()` produces (win32, PR #301). Not creatable on win32, so POSIX-only here.
  describe.skipIf(process.platform === "win32")("native spelling of the derived primary", () => {
    function makeBackslashPrimary(): string {
      const primary = mkdtempSync(join(PERSISTENT_FIXTURE_BASE, "pri\\mary-"));
      tempDirs.push(primary);
      expect(primary).toContain("\\");
      expect(classifyHubShimRepoRoot(primary)).toBe("persistent");
      return primary;
    }

    it.each([
      ["a fleet lane", [".serai", "cache", "fleets", "g", "worktrees", "lane-1"]],
      ["an agent worktree", [".claude", "worktrees", "agent-demo"]]
    ])("hands back the primary of %s byte for byte", (_label, container) => {
      const primary = makeBackslashPrimary();
      const lane = join(primary, ...container);
      mkdirSync(lane, { recursive: true });
      expect(persistentPrimaryCheckoutFor(lane)).toBe(primary);
    });

    it("hands back a gitdir-derived primary byte for byte", () => {
      const primary = makeBackslashPrimary();
      const worktree = makePersistentFixtureRoot("linked-");
      tempDirs.push(worktree);
      writeFileSync(join(worktree, ".git"), `gitdir: ${join(primary, ".git", "worktrees", "lane-1")}\n`);
      expect(persistentPrimaryCheckoutFor(worktree)).toBe(primary);
    });

    it("renders the repair invocation with that path as one single-quoted sh word", () => {
      const primary = makeBackslashPrimary();
      const lane = join(primary, ".serai", "cache", "fleets", "g", "worktrees", "lane-1");
      mkdirSync(lane, { recursive: true });
      mkdirSync(join(primary, "apps", "cli", "bin"), { recursive: true });
      const entry = join(primary, "apps", "cli", "bin", "dev-hook.mjs");
      writeFileSync(entry, "// fixture launcher\n");
      const home = makeTempHome();
      tempDirs.push(home);
      ensureLocalHubShims(home, lane, { allowTransientPaths: true });

      const repair = hubShimRepairInvocation(join(home, ".local", "bin", "hub"), "/usr/bin/node");
      expect(repair).toBe(`/usr/bin/node '${entry}'`);
      const run = spawnSync("sh", ["-c", `printf '%s\\n' ${repair}`], { encoding: "utf8" });
      expect(run.stdout).toBe(`/usr/bin/node\n${entry}\n`);
    });
  });

  it("follows a linked worktree's gitdir pointer back to its primary", () => {
    const primary = makePersistentFixtureRoot("primary-");
    const worktree = makePersistentFixtureRoot("linked-");
    tempDirs.push(primary, worktree);
    writeFileSync(join(worktree, ".git"), `gitdir: ${join(primary, ".git", "worktrees", "lane-1")}\n`);

    expect(classifyHubShimRepoRoot(worktree)).toBe("linked-worktree");
    expect(persistentPrimaryCheckoutFor(worktree)).toBe(primary);
  });

  it.each([
    ["a /tmp copy with no parent checkout", "/tmp/serai-throwaway/serai"],
    ["a lane whose primary no longer exists", "/Users/tester/vegrun/.serai/cache/fleets/g/worktrees/lane-1"],
    ["a persistent checkout that was never a worktree", undefined]
  ])("derives nothing from %s", (_label, repoRoot) => {
    const target = repoRoot ?? makePersistentFixtureRoot("primary-");
    if (repoRoot === undefined) tempDirs.push(target);
    expect(persistentPrimaryCheckoutFor(target)).toBeUndefined();
  });

  const REPAIR_MISS_CASES: [string, (dir: string) => void][] = [
    ["a foreign command", (dir: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "hub"), "#!/bin/sh\necho foreign\n", { mode: 0o755 });
    }],
    ["a missing file", () => undefined]
  ];

  it.each(REPAIR_MISS_CASES)("offers no repair invocation for %s", (_label, plant) => {
    const home = makeTempHome();
    tempDirs.push(home);
    plant(join(home, ".local", "bin"));
    expect(hubShimRepairInvocation(join(home, ".local", "bin", "hub"), "/usr/bin/node")).toBeUndefined();
  });

  it("leaves doctor's fixes alone when nothing is drifted", () => {
    expect(hubShimDoctorFixPrefix({
      drifted: false,
      selfRepoRoot: "/repo/serai",
      selfInvocation: "/usr/bin/node /repo/serai/apps/cli/bin/dev-hook.mjs",
      execPath: "/usr/bin/node"
    })).toBeUndefined();
  });

  it("uses the running CLI's own invocation when that CLI sits in a persistent checkout", () => {
    const primary = makePersistentFixtureRoot("primary-");
    tempDirs.push(primary);
    const selfInvocation = `/usr/bin/node ${join(primary, "apps", "cli", "bin", "dev-hook.mjs")}`;

    expect(hubShimDoctorFixPrefix({
      drifted: true,
      selfRepoRoot: primary,
      selfInvocation,
      execPath: "/usr/bin/node"
    })).toBe(selfInvocation);
  });

  it("never hands back a command rooted in the transient checkout doctor is running from", () => {
    // Reached THROUGH the drifted shim, doctor IS the lane's CLI: resolving away from PATH
    // lands right back in the checkout the write guard refuses, so the emitted fix could
    // never succeed and an agent acting on the machine-readable `fix` would loop on it.
    const { primary, lane } = makeLaneUnderPrimary([".serai", "cache", "fleets", "g", "worktrees", "lane-1"]);
    const home = makeTempHome();
    tempDirs.push(home);
    ensureLocalHubShims(home, lane, { allowTransientPaths: true });

    const prefix = hubShimDoctorFixPrefix({
      drifted: true,
      selfRepoRoot: lane,
      selfInvocation: `/usr/bin/node ${join(lane, "apps", "cli", "bin", "dev-hook.mjs")}`,
      shimPath: join(home, ".local", "bin", "hub"),
      execPath: "/usr/bin/node"
    });

    expect(prefix).toBe(`/usr/bin/node ${join(primary, "apps", "cli", "bin", "dev-hook.mjs")}`);
    expect(prefix).not.toContain(lane);
    // The whole point: the guard would accept the command doctor just handed back.
    expect(classifyHubShimRepoRoot(primary)).toBe("persistent");
  });

  it("prefers the dev launcher and falls back to the built bundle", () => {
    const { primary, lane } = makeLaneUnderPrimary([".serai", "cache", "fleets", "g", "worktrees", "lane-1"], false);
    const home = makeTempHome();
    tempDirs.push(home);
    ensureLocalHubShims(home, lane, { allowTransientPaths: true });
    const shimPath = join(home, ".local", "bin", "hub");
    mkdirSync(join(primary, "apps", "cli", "dist"), { recursive: true });
    writeFileSync(join(primary, "apps", "cli", "dist", "hub-cli.bundle.mjs"), "// fixture bundle\n");

    expect(hubShimRepairInvocation(shimPath, "/usr/bin/node"))
      .toBe(`/usr/bin/node ${join(primary, "apps", "cli", "dist", "hub-cli.bundle.mjs")}`);

    mkdirSync(join(primary, "apps", "cli", "bin"), { recursive: true });
    writeFileSync(join(primary, "apps", "cli", "bin", "dev-hook.mjs"), "// fixture launcher\n");
    expect(hubShimRepairInvocation(shimPath, "/usr/bin/node"))
      .toBe(`/usr/bin/node ${join(primary, "apps", "cli", "bin", "dev-hook.mjs")}`);
  });

  it("offers no prefix at all when the primary checkout carries no runnable CLI", () => {
    const { lane } = makeLaneUnderPrimary([".serai", "cache", "fleets", "g", "worktrees", "lane-1"], false);
    const home = makeTempHome();
    tempDirs.push(home);
    ensureLocalHubShims(home, lane, { allowTransientPaths: true });

    // No usable command exists: doctor falls back to its ordinary prefix ladder and the
    // drift remediation is the only repair instruction, rather than inventing a command
    // that cannot run.
    expect(hubShimDoctorFixPrefix({
      drifted: true,
      selfRepoRoot: lane,
      selfInvocation: `/usr/bin/node ${join(lane, "apps", "cli", "bin", "dev-hook.mjs")}`,
      shimPath: join(home, ".local", "bin", "hub"),
      execPath: "/usr/bin/node"
    })).toBeUndefined();
  });

  it("names the repair command in the drift remediation once it is derivable", () => {
    const { primary, lane } = makeLaneUnderPrimary([".serai", "cache", "fleets", "g", "worktrees", "lane-1"]);
    const home = makeTempHome();
    tempDirs.push(home);
    ensureLocalHubShims(home, lane, { allowTransientPaths: true });

    const report = inspectHubCommandAvailability(home, join(home, ".local", "bin"), "/usr/bin/node");
    expect(report.remediation.join("\n"))
      .toContain(`/usr/bin/node ${join(primary, "apps", "cli", "bin", "dev-hook.mjs")} connect`);
    // The drifted lane path is still never printed — only the checkout to repair from.
    expect(JSON.stringify(report)).not.toContain(lane);
  });

  it("formats the repair command per platform when injected", () => {
    const { primary, lane } = makeLaneUnderPrimary([".serai", "cache", "fleets", "g", "worktrees", "lane-1"]);
    const home = makeTempHome();
    tempDirs.push(home);
    ensureLocalHubShims(home, lane, { allowTransientPaths: true });
    const shimPath = join(home, ".local", "bin", "hub");
    const devHook = join(primary, "apps", "cli", "bin", "dev-hook.mjs");

    // win32 leaves the native path unquoted (safe in cmd.exe and PowerShell):
    expect(hubShimRepairInvocation(shimPath, "/usr/bin/node", { platform: "win32" }))
      .toBe(`/usr/bin/node ${devHook}`);

    // Off-win32 uses sh single-quoting whenever a token contains a backslash:
    const expectedPosix = devHook.includes("\\")
      ? `/usr/bin/node '${devHook}'`
      : `/usr/bin/node ${devHook}`;
    expect(hubShimRepairInvocation(shimPath, "/usr/bin/node", { platform: "linux" }))
      .toBe(expectedPosix);
  });

  it("double-quotes a node path with a space on win32 and single-quotes it elsewhere", () => {
    const { primary, lane } = makeLaneUnderPrimary([".serai", "cache", "fleets", "g", "worktrees", "lane-1"]);
    const home = makeTempHome();
    tempDirs.push(home);
    ensureLocalHubShims(home, lane, { allowTransientPaths: true });
    const shimPath = join(home, ".local", "bin", "hub");
    const devHook = join(primary, "apps", "cli", "bin", "dev-hook.mjs");
    const node = "C:\\Program Files\\nodejs\\node.exe";

    expect(hubShimRepairInvocation(shimPath, node, { platform: "win32" })).toBe(`"${node}" ${devHook}`);
    expect(hubShimRepairInvocation(shimPath, node, { platform: "linux" })).toBe(`'${node}' ${devHook}`);
  });

  it.each([
    ["a PowerShell variable", "C:\\Users\\$env:USERNAME\\node.exe"],
    ["a PowerShell subexpression", "C:\\x\\$(calc)\\node.exe"],
    ["a backtick", "C:\\x\\`n\\node.exe"],
    ["a line break", "C:\\x\nrmdir\\node.exe"]
  ])("offers no repair command on win32 when the node path carries %s", (_label, node) => {
    const { primary, lane } = makeLaneUnderPrimary([".serai", "cache", "fleets", "g", "worktrees", "lane-1"]);
    const home = makeTempHome();
    tempDirs.push(home);
    ensureLocalHubShims(home, lane, { allowTransientPaths: true });
    const shimPath = join(home, ".local", "bin", "hub");
    const devHook = join(primary, "apps", "cli", "bin", "dev-hook.mjs");

    // No rendering is inert in both cmd.exe and PowerShell, so nothing pasteable is printed.
    expect(hubShimRepairInvocation(shimPath, node, { platform: "win32" })).toBeUndefined();
    expect(hubShimDoctorFixPrefix({
      drifted: true,
      selfRepoRoot: lane,
      selfInvocation: "unused",
      shimPath,
      execPath: node,
      platform: "win32"
    })).toBeUndefined();
    const report = inspectHubCommandAvailability(home, join(home, ".local", "bin"), node, { platform: "win32" });
    expect(report.remediation.join("\n")).not.toContain(node);
    expect(report.remediation.join("\n")).not.toContain("(e.g.");
    // sh has a quoting that covers every one of these, so POSIX output is unchanged.
    expect(hubShimRepairInvocation(shimPath, node, { platform: "linux" }))
      .toBe(`'${node}' ${devHook}`);
  });
});
