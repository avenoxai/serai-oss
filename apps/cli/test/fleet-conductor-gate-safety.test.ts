import * as childProcess from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildConductorGateEnv,
  CONDUCTOR_GATE_FORCED_ENV,
  CONDUCTOR_GATE_SCRUBBED_ENV_VARS,
  createConductorGateScheduler,
  defaultRunGate,
  GATE_OUTPUT_DRAIN_MS,
  runConductorGateProcess
} from "../src/fleet-conductor.js";
import { fleetNodeShimDir, fleetPrivateDirRefusal } from "../src/fleet-supervisor.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>()
}));
vi.mock("node:os", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:os")>()
}));

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-conductor-gate-safety-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function q(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function executable(path: string, body: string): void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function keepFixtureOperatorPath(): void {
  const realSpawnSync = childProcess.spawnSync;
  // System profiles may prepend the machine's pnpm. Preserve the fixture operator PATH
  // while retaining the real shell probe, sentinel, and subsequent executable lookup.
  vi.spyOn(childProcess, "spawnSync").mockImplementation((command, args, options) =>
    realSpawnSync(command, args![0] === "-l" ? args!.slice(1) : args!, options!)
  );
}

describe("conductor gate scheduler", () => {
  it("runs two lane gate requests sequentially at the default concurrency", async () => {
    const scheduler = createConductorGateScheduler();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstPermit = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = scheduler.run(async () => {
      order.push("lane-a:start");
      await firstPermit;
      order.push("lane-a:end");
    });
    const second = scheduler.run(async () => {
      order.push("lane-b:start");
      order.push("lane-b:end");
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["lane-a:start"]);

    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(["lane-a:start", "lane-a:end", "lane-b:start", "lane-b:end"]);
  });

  it("honors an explicit concurrency override", async () => {
    const scheduler = createConductorGateScheduler(2);
    const started: string[] = [];
    let release!: () => void;
    const permit = new Promise<void>((resolve) => {
      release = resolve;
    });

    const gates = ["lane-a", "lane-b"].map((laneId) => scheduler.run(async () => {
      started.push(laneId);
      await permit;
    }));
    await Promise.resolve();
    await Promise.resolve();

    expect(started).toEqual(["lane-a", "lane-b"]);
    release();
    await Promise.all(gates);
  });

  it.each([0, -1, 1.5])("rejects malformed scheduler concurrency %s", (concurrency) => {
    expect(() => createConductorGateScheduler(concurrency)).toThrow(
      /Conductor gate concurrency must be a positive integer/
    );
  });
});

// A conductor gate needs directories it can prove no other account can write (the lane home, its
// tmp, the one-shot pinned-Node shim). On Windows that proof is not available to the guard, which
// refuses there (see "fleet private directory guard" below), so no gate can start: these suites
// have nothing to run on a Windows host, and the Windows form of the contract is asserted instead.
const WINDOWS_HOST = process.platform === "win32";

describe("fleet private directory guard", () => {
  const POSIX_REFUSAL = (path: string): string =>
    `refusing fleet private directory ${path}: it must be a real directory owned by this user with no group or other access. Remove it (or re-run as the user that owns it) and retry.`;
  const WINDOWS_UNVERIFIABLE = (path: string): string =>
    `refusing fleet private directory ${path}: Windows reports no owner or access-control information through lstat, so it cannot be established that no other account can write here. Fleet lane-private directories and conductor gates are not supported on Windows.`;
  const WINDOWS_NOT_A_DIRECTORY = (path: string): string =>
    `refusing fleet private directory ${path}: it must be a real directory, not a file, symbolic link or junction.`;

  /** What `lstat` hands back, reduced to the four fields the guard reads. */
  function entry(kind: "directory" | "file" | "link", mode: number, uid: number): Pick<Stats, "isDirectory" | "isSymbolicLink" | "mode" | "uid"> {
    return { isDirectory: () => kind === "directory", isSymbolicLink: () => kind === "link", mode, uid };
  }

  describe("POSIX", () => {
    it.each(["linux", "darwin", "freebsd"] as const)("accepts a 0700 directory owned by this uid on %s", (hostPlatform) => {
      expect(fleetPrivateDirRefusal("/tmp/sf-x", entry("directory", 0o40700, 501), { platform: hostPlatform, uid: 501 })).toBeUndefined();
    });

    it.each([
      ["group read", 0o40740],
      ["group write", 0o40720],
      ["group search", 0o40710],
      ["other read", 0o40704],
      ["other write", 0o40702],
      ["other search", 0o40701],
      ["everything", 0o40777]
    ])("refuses a directory with %s access", (_label, mode) => {
      expect(fleetPrivateDirRefusal("/tmp/sf-x", entry("directory", mode, 501), { platform: "linux", uid: 501 })).toBe(POSIX_REFUSAL("/tmp/sf-x"));
    });

    it.each([
      ["a directory owned by another uid", entry("directory", 0o40700, 502)],
      ["a regular file", entry("file", 0o100600, 501)],
      ["a symbolic link", entry("link", 0o120700, 501)]
    ])("refuses %s", (_label, candidate) => {
      expect(fleetPrivateDirRefusal("/tmp/sf-x", candidate, { platform: "linux", uid: 501 })).toBe(POSIX_REFUSAL("/tmp/sf-x"));
    });

    it("keeps the mode check when the runtime exposes no uid", () => {
      expect(fleetPrivateDirRefusal("/tmp/sf-x", entry("directory", 0o40700, 0), { platform: "linux", uid: undefined })).toBeUndefined();
      expect(fleetPrivateDirRefusal("/tmp/sf-x", entry("directory", 0o40750, 0), { platform: "linux", uid: undefined })).toBe(POSIX_REFUSAL("/tmp/sf-x"));
    });

    it.skipIf(WINDOWS_HOST)("judges real directories on this host by their real mode and owner (needs POSIX modes: not Windows)", () => {
      const dir = join(root, "private");
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, 0o700);
      expect(fleetPrivateDirRefusal(dir, lstatSync(dir))).toBeUndefined();
      chmodSync(dir, 0o750);
      expect(fleetPrivateDirRefusal(dir, lstatSync(dir))).toBe(POSIX_REFUSAL(dir));
      chmodSync(dir, 0o700);
      expect(fleetPrivateDirRefusal(dir, lstatSync(dir), { platform: process.platform, uid: process.getuid!() + 1 })).toBe(POSIX_REFUSAL(dir));
    });
  });

  describe("Windows", () => {
    const path = "C:\\Users\\dev\\AppData\\Local\\Temp\\serai-fleet-gate-node-abc";

    // What Node reports there: uid 0, no getuid, and a mode synthesized from the read-only
    // attribute alone (0o666, or 0o444 when set). None of it describes the ACL.
    it.each([
      ["a fresh directory (synthetic 0666)", 0o40666],
      ["a read-only directory (synthetic 0444)", 0o40444],
      ["a directory whose mode happens to read as private", 0o40700],
      ["a directory with no permission bits at all", 0o40000],
      ["a directory with every bit set", 0o40777]
    ])("never accepts %s: the access cannot be verified", (_label, mode) => {
      expect(fleetPrivateDirRefusal(path, entry("directory", mode, 0), { platform: "win32", uid: undefined })).toBe(WINDOWS_UNVERIFIABLE(path));
    });

    it("does not blame group or other access, or tell the operator to remove and retry", () => {
      const refusal = fleetPrivateDirRefusal(path, entry("directory", 0o40666, 0), { platform: "win32", uid: undefined })!;
      expect(refusal).not.toMatch(/group or other access/);
      expect(refusal).not.toMatch(/retry/);
      expect(refusal).toMatch(/not supported on Windows\.$/);
    });

    it.each([
      ["a symbolic link or junction", entry("link", 0o120666, 0)],
      ["a regular file", entry("file", 0o100666, 0)]
    ])("refuses %s as not a real directory", (_label, candidate) => {
      expect(fleetPrivateDirRefusal(path, candidate, { platform: "win32", uid: undefined })).toBe(WINDOWS_NOT_A_DIRECTORY(path));
    });

    it("is not talked into accepting by a matching uid", () => {
      expect(fleetPrivateDirRefusal(path, entry("directory", 0o40700, 501), { platform: "win32", uid: 501 })).toBe(WINDOWS_UNVERIFIABLE(path));
    });

    it.skipIf(WINDOWS_HOST)("refuses a real private directory of this host when asked as Windows (the POSIX host accepts the same one)", () => {
      const dir = join(root, "private");
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, 0o700);
      expect(fleetPrivateDirRefusal(dir, lstatSync(dir))).toBeUndefined();
      expect(fleetPrivateDirRefusal(dir, lstatSync(dir), { platform: "win32", uid: undefined })).toBe(WINDOWS_UNVERIFIABLE(dir));
    });

    it.runIf(WINDOWS_HOST)("refuses to build a gate environment or start a gate on a Windows host, and leaves no shim behind", async () => {
      const before = readdirSync(tmpdir()).filter((name) => name.startsWith("serai-fleet-gate-node-"));
      expect(() => buildConductorGateEnv({ HOME: root, PATH: process.env.PATH }, root))
        .toThrow(/refusing fleet private directory .*not supported on Windows\.$/);
      await expect(defaultRunGate("exit 0", root, 5_000, { execPath: process.execPath, modules: process.versions.modules }))
        .rejects.toThrow(/refusing fleet private directory .*not supported on Windows\.$/);
      expect(readdirSync(tmpdir()).filter((name) => name.startsWith("serai-fleet-gate-node-"))).toEqual(before);
    });
  });
});

describe("conductor gate shim parent", () => {
  it.each([false, true])("refuses a gate shim parent inside a lane root (symlink alias: %s)", async (alias) => {
    const parent = join(root, "unsafe-temp-parent");
    mkdirSync(parent);
    const tempRoot = alias ? join(root, "temp-alias") : parent;
    // A junction on Windows (no symbolic-link privilege needed, same alias for realpath); the
    // third argument is ignored everywhere else, where this stays the symlink it always was.
    if (alias) symlinkSync(parent, tempRoot, "junction");
    // Exercise the configurable system-temp branch without changing the real system directory.
    vi.spyOn(os, "platform").mockReturnValue("win32");
    vi.spyOn(os, "tmpdir").mockReturnValue(tempRoot);
    await expect(defaultRunGate("exit 0", root, 10_000, { execPath: process.execPath, modules: process.versions.modules }))
      .rejects.toThrow(/refusing fleet gate node shim parent.*lane-writable/);
    expect(readdirSync(parent)).toEqual([]);
    expect(existsSync(join(root, ".serai"))).toBe(false);
  });
});

describe.skipIf(WINDOWS_HOST)("conductor gate environment (not on Windows: the private-directory guard refuses every gate there)", () => {
  it("puts only the pinned-Node shim dir ahead of the inherited PATH", () => {
    const shimDir = fleetNodeShimDir(root);
    const env = buildConductorGateEnv({ HOME: root, PATH: "/wrong-node:/usr/bin:/bin" }, root, shimDir);
    expect(env.PATH).toBe(`${shimDir}:/wrong-node:/usr/bin:/bin`);
    expect(buildConductorGateEnv({ HOME: root, PATH: "/wrong-node:/usr/bin:/bin" }, root).PATH)
      .toBe("/wrong-node:/usr/bin:/bin");
  });

  it("pins gate node to the provisioned runtime without shadowing tools installed beside it", async () => {
    // The provisioned runtime's bin dir also carries a sibling tool (pnpm, codex, npm in an
    // nvm or Homebrew prefix). The gate must run the pinned node but the operator's tool.
    const runtimeBin = join(root, "runtime-bin");
    mkdirSync(runtimeBin);
    const pinnedNode = join(runtimeBin, "node");
    writeFileSync(pinnedNode, `#!/bin/sh\nprintf pinned-node > ${join(root, "node-probe.txt")}\n`);
    chmodSync(pinnedNode, 0o755);
    writeFileSync(join(runtimeBin, "serai-sibling-probe"), "#!/bin/sh\nexit 42\n");
    chmodSync(join(runtimeBin, "serai-sibling-probe"), 0o755);
    const operatorBin = join(root, "operator-bin");
    mkdirSync(operatorBin);
    writeFileSync(join(operatorBin, "node"), "#!/bin/sh\nexit 73\n");
    writeFileSync(join(operatorBin, "serai-sibling-probe"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(operatorBin, "node"), 0o755);
    chmodSync(join(operatorBin, "serai-sibling-probe"), 0o755);
    vi.stubEnv("PATH", `${operatorBin}:${process.env.PATH ?? ""}`);

    const gateShimProbe = join(root, "gate-shim-probe.txt");
    await expect(defaultRunGate(
      `printf '%s' "\${PATH%%:*}" > ${gateShimProbe}; node && serai-sibling-probe`,
      root,
      10_000,
      { execPath: pinnedNode, modules: "127" }
    ))
      .resolves.toEqual({ exitCode: 0 });
    expect(readFileSync(join(root, "node-probe.txt"), "utf8")).toBe("pinned-node");
    const gateShimDir = readFileSync(gateShimProbe, "utf8");
    expect(gateShimDir).not.toBe(fleetNodeShimDir(root));
    expect(gateShimDir.startsWith(`${root}/`)).toBe(false);
    expect(existsSync(gateShimDir)).toBe(false);
  });

  it.each([
    ["a nonzero exit", "exit 17", 10_000, 17],
    ["a timeout", "sleep 30", 25, 124]
  ])("reclaims the private gate shim after %s", async (_label, suffix, timeoutMs, exitCode) => {
    const runtimeBin = join(root, "runtime-bin");
    mkdirSync(runtimeBin);
    const pinnedNode = join(runtimeBin, "node");
    writeFileSync(pinnedNode, "#!/bin/sh\nexit 0\n");
    chmodSync(pinnedNode, 0o755);
    const probe = join(root, "cleanup-shim-probe.txt");
    const command = `printf '%s' "\${PATH%%:*}" > ${probe}; ${suffix}`;

    await expect(defaultRunGate(command, root, timeoutMs, { execPath: pinnedNode, modules: "127" }))
      .resolves.toMatchObject({ exitCode });
    const gateShimDir = readFileSync(probe, "utf8");
    expect(gateShimDir).not.toBe(fleetNodeShimDir(root));
    expect(existsSync(gateShimDir)).toBe(false);
  });

  it("creates a fresh pinned-Node shim for every gate", async () => {
    const runtimeBin = join(root, "runtime-bin");
    mkdirSync(runtimeBin);
    const pinnedNode = join(runtimeBin, "node");
    writeFileSync(pinnedNode, "#!/bin/sh\nexit 0\n");
    chmodSync(pinnedNode, 0o755);
    const probes = [join(root, "gate-one.txt"), join(root, "gate-two.txt")];

    for (const probe of probes) {
      await expect(defaultRunGate(
        `printf '%s' "\${PATH%%:*}" > ${probe}; node`,
        root,
        10_000,
        { execPath: pinnedNode, modules: "127" }
      )).resolves.toEqual({ exitCode: 0 });
    }

    const shimDirs = probes.map((probe) => readFileSync(probe, "utf8"));
    expect(new Set(shimDirs)).toHaveProperty("size", 2);
    expect(shimDirs.every((dir) => !existsSync(dir))).toBe(true);
  });

  it("ignores pnpm replanted in the reusable lane shim immediately before spawn", async () => {
    const laneShim = fleetNodeShimDir(root);
    const hostBin = join(root, "host-bin");
    const hostHit = join(root, "host-pnpm.txt");
    const laneHit = join(root, "lane-pnpm.txt");
    executable(join(hostBin, "pnpm"), `printf host > ${q(hostHit)}`);
    vi.stubEnv("PATH", `${hostBin}${delimiter}${process.env.PATH ?? ""}`);
    keepFixtureOperatorPath();
    const realSpawn = childProcess.spawn;
    let gatePath: string[] = [];
    vi.spyOn(childProcess, "spawn").mockImplementation((command, args, options) => {
      // Deterministic race seam: setup has finished; executable lookup has not begun.
      executable(join(laneShim, "pnpm"), `printf lane > ${q(laneHit)}; exit 42`);
      gatePath = (options?.env?.PATH ?? "").split(delimiter);
      return realSpawn(command, args!, options!);
    });

    await expect(defaultRunGate("pnpm", root, 10_000, { execPath: process.execPath, modules: process.versions.modules }))
      .resolves.toEqual({ exitCode: 0 });
    expect(readFileSync(hostHit, "utf8")).toBe("host");
    expect(existsSync(laneHit)).toBe(false);
    expect(gatePath).not.toContain(laneShim);
  });

  it.each([false, true])("excludes an inherited reusable lane shim (symlink alias: %s)", async (alias) => {
    const laneShim = fleetNodeShimDir(root);
    const hostBin = join(root, "host-bin");
    const hostHit = join(root, "host-pnpm.txt");
    const pathProbe = join(root, "gate-path.txt");
    executable(join(laneShim, "pnpm"), "exit 42");
    executable(join(hostBin, "pnpm"), `printf host > ${q(hostHit)}`);
    const inheritedShim = alias ? join(root, "shim-alias") : laneShim;
    if (alias) symlinkSync(laneShim, inheritedShim);
    vi.stubEnv("PATH", `${inheritedShim}${delimiter}${hostBin}${delimiter}${process.env.PATH ?? ""}`);
    keepFixtureOperatorPath();

    await expect(defaultRunGate(
      `printf '%s' "$PATH" > ${q(pathProbe)}; pnpm`, root, 10_000,
      { execPath: process.execPath, modules: process.versions.modules }
    )).resolves.toEqual({ exitCode: 0 });
    expect(readFileSync(hostHit, "utf8")).toBe("host");
    expect(readFileSync(pathProbe, "utf8").split(delimiter)).not.toContain(inheritedShim);
    expect(existsSync(join(laneShim, "pnpm"))).toBe(true);
  });

  it("keeps concurrent gate shims distinct, private, and pinned to the exact runtime", async () => {
    const realSpawn = childProcess.spawn;
    const shimDirs: string[] = [];
    const release = join(root, "release-gates");
    const runtime = { execPath: process.execPath, modules: process.versions.modules };
    vi.spyOn(childProcess, "spawn").mockImplementation((command, args, options) => {
      const shim = (options?.env?.PATH ?? "").split(delimiter)[0]!;
      shimDirs.push(shim);
      expect(readdirSync(shim)).toEqual(["node"]);
      expect(readlinkSync(join(shim, "node"))).toBe(process.execPath);
      expect(lstatSync(shim).mode & 0o777).toBe(0o700);
      if (process.getuid) expect(lstatSync(shim).uid).toBe(process.getuid());
      return realSpawn(command, args!, options!);
    });
    const probes = [join(root, "runtime-one.txt"), join(root, "runtime-two.txt")];
    const gates = probes.map((probe) => defaultRunGate(
      `while [ ! -f ${q(release)} ]; do /bin/sleep 0.01; done; node -p process.execPath > ${q(probe)}`,
      root, 10_000, runtime
    ));
    const concurrentlyPresent = shimDirs.every((dir) => existsSync(dir));
    writeFileSync(release, "release");
    expect(await Promise.all(gates)).toEqual([{ exitCode: 0 }, { exitCode: 0 }]);
    expect(new Set(shimDirs).size).toBe(2);
    expect(concurrentlyPresent).toBe(true);
    expect(probes.map((probe) => readFileSync(probe, "utf8").trim())).toEqual([process.execPath, process.execPath]);
    expect(shimDirs.every((dir) => !existsSync(dir))).toBe(true);
  });

  it.each([false, true])("reclaims a gate shim after spawn failure (synchronous: %s)", async (synchronous) => {
    const realSpawn = childProcess.spawn;
    let shimDir = "";
    vi.spyOn(childProcess, "spawn").mockImplementation((command, args, options) => {
      shimDir = (options?.env?.PATH ?? "").split(delimiter)[0]!;
      expect(existsSync(shimDir)).toBe(true);
      if (synchronous) throw new Error("fixture spawn failure");
      return realSpawn(command, args!, { ...options, cwd: join(root, "missing-cwd") });
    });
    const gate = defaultRunGate("exit 0", root, 10_000, { execPath: process.execPath, modules: process.versions.modules });
    if (synchronous) await expect(gate).rejects.toThrow("fixture spawn failure");
    else await expect(gate).resolves.toMatchObject({ exitCode: 1, outputTail: { text: expect.stringContaining("gate spawn error") } });
    expect(shimDir).not.toBe("");
    expect(existsSync(shimDir)).toBe(false);
  });

  it("removes encryption strictness and fleet attribution while preserving ordinary host variables", () => {
    const ambient: NodeJS.ProcessEnv = {
      HOME: root,
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      SERAI_ENCRYPTION_STRICT: "1",
      SERAI_RUN_ID: "run-live",
      SERAI_SESSION_ID: "session-live",
      SERAI_TASK_ID: "task-live",
      SERAI_LANE_ROLE: "executor",
      SERAI_LANE_CLAIMS: "packages/core/**",
      SERAI_FLEET_MANIFEST: "/tmp/live-manifest.json",
      SERAI_FANOUT_ID: "fanout-live",
      SERAI_SURFACE: "codex",
      SERAI_INVOKING_SURFACE: "codex",
      SERAI_ACTOR_ID: "actor-live",
      SERAI_WORKSPACE_ID: "workspace-live",
      SERAI_PROJECT_ID: "project-live",
      SERAI_STORE_MODE: "mirror"
    };

    const childEnv = buildConductorGateEnv(ambient, root);

    expect(childEnv.PATH).toBe(ambient.PATH);
    expect(childEnv.LANG).toBe("C.UTF-8");
    for (const key of CONDUCTOR_GATE_SCRUBBED_ENV_VARS) expect(childEnv[key]).toBeUndefined();
  });

  it("wires the scrubbed environment into the spawned bash gate", async () => {
    for (const key of CONDUCTOR_GATE_SCRUBBED_ENV_VARS) vi.stubEnv(key, `ambient-${key}`);
    const keys = JSON.stringify(CONDUCTOR_GATE_SCRUBBED_ENV_VARS);
    const command = `node -e 'const keys=${keys}; process.exit(keys.some((key) => process.env[key] !== undefined) ? 19 : 0)'`;

    await expect(defaultRunGate(command, root, 5_000)).resolves.toEqual({ exitCode: 0 });
  });

  // A gate queued behind a sibling's full suite would burn the conductor timeout and read as 124.
  it.each([
    ["absent", undefined],
    ["an explicit opt-in", "1"],
    ["an empty value", ""]
  ])("switches the host package-test lock off even when the ambient value is %s", (_label, ambient) => {
    const childEnv = buildConductorGateEnv({ HOME: root, PATH: process.env.PATH, SERAI_TEST_LOCK: ambient }, root);

    expect(CONDUCTOR_GATE_FORCED_ENV).toEqual({ SERAI_TEST_LOCK: "0" });
    expect(childEnv.SERAI_TEST_LOCK).toBe("0");
  });

  it("hands the lock opt-out to the spawned bash gate and every package test it runs", async () => {
    vi.stubEnv("SERAI_TEST_LOCK", "1");
    const command = `node -e 'process.exit(process.env.SERAI_TEST_LOCK === "0" ? 0 : 23)'`;

    await expect(defaultRunGate(command, root, 5_000)).resolves.toEqual({ exitCode: 0 });
  });
});

describe.skipIf(WINDOWS_HOST)("conductor gate process deadlines (not on Windows: the private-directory guard refuses every gate there)", () => {
  // Real subprocesses and OS signals are the contract here; fake timers cannot advance
  // a worker's clock or deliver SIGKILL. The short observation windows detect escaped writes.
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  const node = (): string => quote(process.execPath);
  const pidFiles = (): string[] => ["worker.pid", "gate.pid", "holder.pid"].map((name) => join(root, name));

  /** A worker that ignores TERM and ticks into the gate cwd, inheriting the gate's output pipes. */
  function writeWorker(): { script: string; ticks: string } {
    const script = join(root, "worker.cjs");
    const ticks = join(root, "ticks");
    writeFileSync(script, [
      'const fs = require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(join(root, "worker.pid"))}, String(process.pid));`,
      'process.on("SIGTERM", () => {});',
      "let tick = 0;",
      // Write-then-rename: a SIGKILL between truncate and write must not leave an empty tick file.
      `setInterval(() => { fs.writeFileSync(${JSON.stringify(`${ticks}.tmp`)}, String(++tick)); fs.renameSync(${JSON.stringify(`${ticks}.tmp`)}, ${JSON.stringify(ticks)}); }, 20);`,
      // Bound fixture lifetime even if the test runner itself is interrupted.
      "setTimeout(() => process.exit(0), 20_000);"
    ].join("\n"));
    return { script, ticks };
  }

  /**
   * A launcher that starts a pipe-holding process in its OWN session (so it leaves the gate's
   * process group) and returns. Once the gate shell exits, the gate's group is empty and its id
   * is a number the kernel may hand to anyone.
   */
  function writeEscapee(): string {
    const holder = join(root, "holder.cjs");
    const launcher = join(root, "launcher.cjs");
    writeFileSync(holder, [
      'const fs = require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(join(root, "holder.pid"))}, String(process.pid));`,
      "setTimeout(() => process.exit(0), 20_000);"
    ].join("\n"));
    writeFileSync(launcher, [
      'const { spawn } = require("node:child_process");',
      `spawn(process.execPath, [${JSON.stringify(holder)}], { detached: true, stdio: "inherit" }).unref();`
    ].join("\n"));
    return launcher;
  }

  function killFixtures(): void {
    for (const file of pidFiles()) {
      if (!existsSync(file)) continue;
      const pid = Number(readFileSync(file, "utf8"));
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  }

  /** Records every group signal; `deliver` decides whether the real signal is also sent. */
  function recordingGroupSignal(deliver: boolean): {
    calls: { pgid: number; signal: string }[];
    signalProcessGroup: (pgid: number, signal: NodeJS.Signals) => void;
  } {
    const calls: { pgid: number; signal: string }[] = [];
    return {
      calls,
      signalProcessGroup: (pgid, signal) => {
        calls.push({ pgid, signal });
        if (deliver) process.kill(-pgid, signal);
      }
    };
  }

  afterEach(() => killFixtures());

  it.runIf(process.platform !== "win32")("kills the whole group of a TERM-ignoring gate at the deadline and reports 124", async () => {
    const { script, ticks } = writeWorker();
    const recorder = recordingGroupSignal(true);
    const result = await runConductorGateProcess(
      `echo $$ > ${quote(join(root, "gate.pid"))}; ${node()} ${quote(script)} & trap '' TERM; wait`,
      root,
      2_000,
      undefined,
      { signalProcessGroup: recorder.signalProcessGroup }
    );
    expect(result.exitCode).toBe(124);
    expect(result.outputTail?.text).toContain("[gate timed out after 2000ms]");
    expect(result.warnings).toBeUndefined();
    // Exactly one group signal, aimed at the gate shell's own group, while that shell was alive.
    expect(recorder.calls).toEqual([{ pgid: Number(readFileSync(join(root, "gate.pid"), "utf8")), signal: "SIGKILL" }]);
    // Let an already-dispatched filesystem write settle, then prove the worker is no
    // longer changing the checkout after the executor returned a timeout.
    await delay(100);
    const stoppedAt = readFileSync(ticks, "utf8");
    expect(Number(stoppedAt)).toBeGreaterThan(0);
    await delay(100);
    expect(readFileSync(ticks, "utf8")).toBe(stoppedAt);
  }, 15_000);

  it.runIf(process.platform !== "win32").each([0, 7])(
    "keeps the shell's real exit code %i when a background process still holds the output pipes",
    async (code) => {
      const { script } = writeWorker();
      const recorder = recordingGroupSignal(false);
      const started = Date.now();
      const result = await runConductorGateProcess(
        `${node()} ${quote(script)} & echo gate-finished; exit ${code}`,
        root,
        10_000,
        undefined,
        { signalProcessGroup: recorder.signalProcessGroup, outputDrainMs: 300 }
      );
      const elapsed = Date.now() - started;

      // The shell finished: its code is the result, never a 124, and never after the deadline.
      expect(result.exitCode).toBe(code);
      expect(elapsed).toBeLessThan(5_000);
      expect(result.warnings).toEqual([
        `gate shell exited with code ${code} but its output pipes were still open after 300ms; a background process started by the gate is probably still running and was not signalled`
      ]);
      // Nothing was signalled after the shell exited.
      expect(recorder.calls).toEqual([]);
      if (code === 0) {
        expect(result.outputTail).toBeUndefined();
      } else {
        expect(result.outputTail?.text).toContain("gate-finished");
        expect(result.outputTail?.text).toContain("its output pipes were still open after 300ms");
        expect(result.outputTail?.text).not.toContain("gate timed out");
      }
    },
    15_000
  );

  it.runIf(process.platform !== "win32")("drains the pipes for GATE_OUTPUT_DRAIN_MS by default before reporting the real exit code", async () => {
    const { script } = writeWorker();
    expect(GATE_OUTPUT_DRAIN_MS).toBe(2_000);
    const started = Date.now();
    const result = await defaultRunGate(`${node()} ${quote(script)} & exit 0`, root, 30_000);
    const elapsed = Date.now() - started;
    expect(result.exitCode).toBe(0);
    expect(result.warnings).toHaveLength(1);
    expect(elapsed).toBeGreaterThanOrEqual(GATE_OUTPUT_DRAIN_MS - 100);
    expect(elapsed).toBeLessThan(15_000);
  }, 20_000);

  it("reports no warning when the pipes close with the shell", async () => {
    await expect(runConductorGateProcess("echo done", root, 5_000)).resolves.toEqual({ exitCode: 0 });
    const failed = await runConductorGateProcess("echo broken; exit 3", root, 5_000);
    expect(failed.exitCode).toBe(3);
    expect(failed.warnings).toBeUndefined();
    expect(failed.outputTail?.text).toBe("broken");
  });

  it.runIf(process.platform !== "win32")("never signals the gate's group id after the shell exited, even past the deadline", async () => {
    const launcher = writeEscapee();
    // Record only: on the unfixed path this call is the hazard itself (a reaped shell's pid used
    // as a group id), so the test must not deliver it.
    const recorder = recordingGroupSignal(false);
    const started = Date.now();
    const result = await runConductorGateProcess(
      `echo $$ > ${quote(join(root, "gate.pid"))}; ${node()} ${quote(launcher)}; exit 0`,
      root,
      1_500,
      undefined,
      { signalProcessGroup: recorder.signalProcessGroup, outputDrainMs: 300 }
    );
    const elapsed = Date.now() - started;
    // The holder is alive in another session and still owns the pipes; wait past the deadline.
    await vi.waitFor(() => expect(existsSync(join(root, "holder.pid"))).toBe(true), { timeout: 2_000 });
    await delay(Math.max(0, 1_900 - (Date.now() - started)));
    expect(recorder.calls).toEqual([]);
    expect(() => process.kill(Number(readFileSync(join(root, "holder.pid"), "utf8")), 0)).not.toThrow();
    // And the gate itself resolved at the drain bound with the shell's code, not at the deadline.
    expect(result.exitCode).toBe(0);
    expect(result.warnings).toHaveLength(1);
    expect(elapsed).toBeLessThan(1_400);
  }, 15_000);

  it.runIf(process.platform !== "win32")("does not signal the group when cancellation arrives after the shell exited", async () => {
    const launcher = writeEscapee();
    const recorder = recordingGroupSignal(false);
    const controller = new AbortController();
    let unconfirmed = 0;
    const pending = runConductorGateProcess(
      `${node()} ${quote(launcher)}; exit 0`,
      root,
      30_000,
      undefined,
      {
        signalProcessGroup: recorder.signalProcessGroup,
        // Longer than the test: cancellation must land inside the post-exit drain window.
        outputDrainMs: 20_000,
        cancellation: { signal: controller.signal, onUnconfirmedCleanup: () => { unconfirmed += 1; } }
      }
    );
    await vi.waitFor(() => expect(existsSync(join(root, "holder.pid"))).toBe(true), { timeout: 5_000 });
    // The launcher returned before the holder wrote its pid; give the shell time to exit.
    await delay(300);
    controller.abort();
    const result = await pending;

    expect(result.exitCode).toBe(130);
    expect(recorder.calls).toEqual([]);
    // The pipe holder could not be stopped, and the conductor is told so exactly once.
    expect(unconfirmed).toBe(1);
    expect(result.outputTail?.text).toContain("[gate cancelled after its shell exited; no signal sent;");
    expect(result.outputTail?.text).toContain("[gate cleanup unconfirmed after cancellation deadline]");
  }, 15_000);

  it.runIf(process.platform !== "win32")("still group-kills a running gate on cancellation", async () => {
    const { script, ticks } = writeWorker();
    const recorder = recordingGroupSignal(true);
    const controller = new AbortController();
    let unconfirmed = 0;
    const pending = runConductorGateProcess(
      `echo $$ > ${quote(join(root, "gate.pid"))}; ${node()} ${quote(script)} & wait`,
      root,
      30_000,
      undefined,
      {
        signalProcessGroup: recorder.signalProcessGroup,
        cancellation: { signal: controller.signal, onUnconfirmedCleanup: () => { unconfirmed += 1; } }
      }
    );
    await vi.waitFor(() => expect(existsSync(ticks)).toBe(true), { timeout: 5_000 });
    controller.abort();
    const result = await pending;

    expect(result.exitCode).toBe(130);
    expect(recorder.calls).toEqual([{ pgid: Number(readFileSync(join(root, "gate.pid"), "utf8")), signal: "SIGKILL" }]);
    expect(unconfirmed).toBe(0);
    await delay(100);
    const stoppedAt = readFileSync(ticks, "utf8");
    await delay(100);
    expect(readFileSync(ticks, "utf8")).toBe(stoppedAt);
  }, 15_000);

  it.runIf(process.platform !== "win32")("reclaims the private gate shim when a running gate is cancelled", async () => {
    const pinnedNode = join(root, "runtime-bin", "node");
    executable(pinnedNode, "exit 0");
    const probe = join(root, "cancel-shim-probe.txt");
    const controller = new AbortController();
    let unconfirmed = 0;
    const pending = runConductorGateProcess(
      `printf '%s' "\${PATH%%:*}" > ${quote(probe)}; sleep 30`,
      root,
      30_000,
      { execPath: pinnedNode, modules: "127" },
      { cancellation: { signal: controller.signal, onUnconfirmedCleanup: () => { unconfirmed += 1; } } }
    );
    await vi.waitFor(() => expect(readFileSync(probe, "utf8")).not.toBe(""), { timeout: 5_000 });
    const gateShimDir = readFileSync(probe, "utf8");
    expect(gateShimDir).not.toBe(fleetNodeShimDir(root));
    expect(gateShimDir.startsWith(`${root}/`)).toBe(false);
    expect(readdirSync(gateShimDir)).toEqual(["node"]);
    controller.abort();

    await expect(pending).resolves.toMatchObject({ exitCode: 130 });
    expect(unconfirmed).toBe(0);
    expect(existsSync(gateShimDir)).toBe(false);
  }, 15_000);
});
