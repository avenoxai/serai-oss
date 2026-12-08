import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildFleetShellEnv,
  fleetGateBashArgs,
  fleetTrustedLoginHome,
  FLEET_POSIX_SHELL,
  FLEET_SHELL_STARTUP_ENV_VARS,
  resolveFleetGateBash,
  resolveFleetLoginPath,
  resolveFleetTrustedExecutable,
  sanitizeFleetShellEnv
} from "../src/fleet-shell.js";

// B-SEC-LANE-LOGIN-SHELL: the primitives every fleet shell spawn now goes through.

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-fleet-shell-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function q(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function writeExecutable(path: string, body: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

function writeProfile(home: string, body: string): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, ".profile"), body);
}

const BASE_PATH = "/usr/bin:/bin";

describe("sanitizeFleetShellEnv", () => {
  it.each(FLEET_SHELL_STARTUP_ENV_VARS)("drops %s", (name) => {
    expect(sanitizeFleetShellEnv({ [name]: "/lane/startup", PATH: BASE_PATH })).toEqual({ PATH: BASE_PATH });
  });

  it("drops exported bash functions by prefix and keeps every ordinary variable", () => {
    const env = {
      "BASH_FUNC_printf%%": "() { :; }",
      BASH_FUNC_trap: "() { :; }",
      HOME: "/lane/home",
      PATH: BASE_PATH,
      LANG: "C.UTF-8",
      ENVIRONMENT: "kept",
      MY_BASH_ENV: "kept",
      UNSET: undefined
    };

    expect(sanitizeFleetShellEnv(env)).toEqual({
      HOME: "/lane/home",
      PATH: BASE_PATH,
      LANG: "C.UTF-8",
      ENVIRONMENT: "kept",
      MY_BASH_ENV: "kept"
    });
    // The caller's env is copied, never edited in place.
    expect(env.BASH_FUNC_trap).toBe("() { :; }");
  });

  it("is exactly what keeps a non-login bash from running BASH_ENV", () => {
    const hits = join(root, "hits");
    const bashEnv = join(root, "bash-env.sh");
    writeFileSync(bashEnv, `: > ${q(hits)}\n`);
    const env = { PATH: BASE_PATH, HOME: root, BASH_ENV: bashEnv };
    const bash = resolveFleetGateBash(process.env.PATH, []);

    // Control: --noprofile --norc does not stop BASH_ENV on its own.
    spawnSync(bash, fleetGateBashArgs("true"), { env });
    expect(existsSync(hits)).toBe(true);
    rmSync(hits);

    spawnSync(bash, fleetGateBashArgs("true"), { env: sanitizeFleetShellEnv(env) });
    expect(existsSync(hits)).toBe(false);
  });

  it("is exactly what keeps SHELLOPTS=xtrace from expanding a PS4 command substitution in sh", () => {
    const hits = join(root, "hits");
    const env = { PATH: BASE_PATH, HOME: root, SHELLOPTS: "xtrace", PS4: `$(: > ${q(hits)})` };

    // Control: bash-as-sh (macOS, Fedora) imports SHELLOPTS and expands PS4; dash ignores both.
    const shIsBash = spawnSync(FLEET_POSIX_SHELL, ["-c", 'printf %s "${BASH_VERSION-}"'], { env: { PATH: BASE_PATH }, encoding: "utf8" })
      .stdout !== "";
    spawnSync(FLEET_POSIX_SHELL, ["-c", "true"], { env, stdio: "ignore" });
    expect(existsSync(hits)).toBe(shIsBash);
    rmSync(hits, { force: true });

    spawnSync(FLEET_POSIX_SHELL, ["-c", "true"], { env: sanitizeFleetShellEnv(env), stdio: "ignore" });
    expect(existsSync(hits)).toBe(false);
  });
});

describe("fleetTrustedLoginHome", () => {
  it.each([
    ["absent", undefined],
    ["empty", "   "],
    ["relative", "home/operator"]
  ])("refuses a %s HOME", (_label, home) => {
    expect(fleetTrustedLoginHome(home, [])).toBeUndefined();
  });

  it("accepts an absolute HOME outside every lane-writable root", () => {
    const home = join(root, "operator");
    expect(fleetTrustedLoginHome(` ${home} `, [join(root, "lane")])).toBe(home);
  });

  it.each([
    ["the lane worktree itself", (lane: string) => lane],
    ["a dir inside the lane worktree", (lane: string) => join(lane, "nested", "home")]
  ])("refuses %s", (_label, homeFor) => {
    const lane = join(root, "lane");
    expect(fleetTrustedLoginHome(homeFor(lane), [lane])).toBeUndefined();
  });

  it.each([
    "/srv/fleet/lane/.serai/lane-home",
    "/srv/fleet/lane/.serai/lane-home/nested"
  ])("refuses a lane-scoped home %s even with no roots declared", (home) => {
    expect(fleetTrustedLoginHome(home, [])).toBeUndefined();
  });

  it("does not mistake a sibling whose name merely contains lane-home", () => {
    expect(fleetTrustedLoginHome("/srv/fleet/lane-home", [])).toBe("/srv/fleet/lane-home");
    expect(fleetTrustedLoginHome("/srv/fleet/.serai/lane-home-old", [])).toBe("/srv/fleet/.serai/lane-home-old");
  });

  it("never treats the filesystem root as a lane root (a daemon running from /)", () => {
    const home = join(root, "operator");
    expect(fleetTrustedLoginHome(home, ["/"])).toBe(home);
    expect(resolveFleetTrustedExecutable("sh", BASE_PATH, ["/"])).toMatch(/^\/(usr\/)?bin\/sh$/);
  });

  it("refuses a HOME that reaches the lane worktree through a symlink", () => {
    const lane = join(root, "lane");
    mkdirSync(join(lane, "home"), { recursive: true });
    const link = join(root, "operator-link");
    symlinkSync(join(lane, "home"), link);
    expect(fleetTrustedLoginHome(link, [lane])).toBeUndefined();
  });
});

describe("resolveFleetLoginPath", () => {
  it("applies the trusted operator profile to PATH and reads it past profile output", () => {
    const home = join(root, "operator");
    writeProfile(home, `echo 'operator banner'\nPATH=${q(join(root, "operator-bin"))}:"$PATH"; export PATH\n`);

    const resolved = resolveFleetLoginPath({ path: BASE_PATH, env: { PATH: BASE_PATH }, trustedHome: home, untrustedRoots: [] });

    expect(resolved?.split(delimiter)[0]).toBe(join(root, "operator-bin"));
    expect(resolved?.split(delimiter)).toEqual(expect.arrayContaining(["/usr/bin", "/bin"]));
  });

  it.each([
    ["a lane-scoped home", (lane: string) => join(lane, ".serai", "lane-home")],
    ["a home inside the lane worktree", (lane: string) => join(lane, "home")]
  ])("never sources the profile of %s", (_label, homeFor) => {
    const lane = join(root, "lane");
    const home = homeFor(lane);
    const hits = join(root, "hits");
    writeProfile(home, `: > ${q(hits)}\nPATH=${q(join(root, "lane-bin"))}:"$PATH"; export PATH\n`);

    const resolved = resolveFleetLoginPath({ path: BASE_PATH, env: { PATH: BASE_PATH }, trustedHome: home, untrustedRoots: [lane] });

    expect(existsSync(hits)).toBe(false);
    expect(resolved?.split(delimiter)).not.toContain(join(root, "lane-bin"));
  });

  it("hands the probe no startup env and no lane temp dir", () => {
    const home = join(root, "operator");
    const seen = join(root, "seen");
    writeProfile(home, `printf '%s|%s|%s|%s' "\${ENV-unset}" "\${BASH_ENV-unset}" "\${TMPDIR-unset}" "$HOME" > ${q(seen)}\n`);

    resolveFleetLoginPath({
      path: BASE_PATH,
      env: { PATH: BASE_PATH, ENV: "/lane/env", BASH_ENV: "/lane/bash-env", TMPDIR: "/lane/tmp", HOME: "/lane/home" },
      trustedHome: home,
      untrustedRoots: []
    });

    expect(readFileSync(seen, "utf8")).toBe(`unset|unset|unset|${home}`);
  });

  it("keeps the input PATH when the profile exits before the probe prints", () => {
    const home = join(root, "operator");
    writeProfile(home, "exit 3\n");
    expect(resolveFleetLoginPath({ path: BASE_PATH, env: {}, trustedHome: home, untrustedRoots: [] })).toBe(BASE_PATH);
  });

  it("does not take a profile line that only looks like a PATH answer", () => {
    const home = join(root, "operator");
    writeProfile(home, "echo '__serai_login_path_0000000000000000__=/forged/bin'\n");
    const resolved = resolveFleetLoginPath({ path: BASE_PATH, env: {}, trustedHome: home, untrustedRoots: [] });
    expect(resolved).not.toBe("/forged/bin");
    expect(resolved?.split(delimiter)).toEqual(expect.arrayContaining(["/usr/bin", "/bin"]));
  });
});

describe("buildFleetShellEnv", () => {
  it("keeps the child's HOME, strips startup env, and resolves PATH under the trusted home", () => {
    const home = join(root, "operator");
    writeProfile(home, `PATH=${q(join(root, "operator-bin"))}:"$PATH"; export PATH\n`);
    const laneHome = join(root, "lane", ".serai", "lane-home");

    const env = buildFleetShellEnv(
      { HOME: laneHome, PATH: BASE_PATH, BASH_ENV: "/lane/bash-env", ENV: "/lane/env", ZDOTDIR: laneHome, KEEP: "1" },
      { trustedHome: home, untrustedRoots: [join(root, "lane")] }
    );

    expect(env).toMatchObject({ HOME: laneHome, KEEP: "1" });
    for (const name of ["BASH_ENV", "ENV", "ZDOTDIR"]) expect(env[name]).toBeUndefined();
    expect(env.PATH?.split(delimiter)[0]).toBe(join(root, "operator-bin"));
  });

  it("keeps the lane-writable prefix away from the probe and puts it back first", () => {
    const home = join(root, "operator");
    const seen = join(root, "probe-path");
    writeProfile(home, `printf '%s' "$PATH" > ${q(seen)}\n`);
    const shim = join(root, "lane", ".serai", "lane-home", ".node-shim");

    const env = buildFleetShellEnv(
      { PATH: `${shim}${delimiter}${BASE_PATH}${delimiter}${shim}` },
      { pathPrefix: shim, trustedHome: home, untrustedRoots: [join(root, "lane")] }
    );

    expect(readFileSync(seen, "utf8").split(delimiter)).not.toContain(shim);
    const entries = env.PATH?.split(delimiter) ?? [];
    expect(entries[0]).toBe(shim);
    expect(entries.filter((entry) => entry === shim)).toHaveLength(1);
  });

  it("defaults the trusted home to this process's HOME", () => {
    const home = join(root, "operator");
    writeProfile(home, `PATH=${q(join(root, "operator-bin"))}:"$PATH"; export PATH\n`);
    const previous = process.env.HOME;
    process.env.HOME = home;
    try {
      expect(buildFleetShellEnv({ PATH: BASE_PATH }, { untrustedRoots: [] }).PATH?.split(delimiter)[0])
        .toBe(join(root, "operator-bin"));
    } finally {
      process.env.HOME = previous;
    }
  });
});

describe("resolveFleetTrustedExecutable", () => {
  it("returns the first executable file, skipping relative, lane-writable and non-executable entries", () => {
    const lane = join(root, "lane");
    const inLane = writeExecutable(join(lane, "bin", "tool"), "#!/bin/sh\n");
    const inLaneHome = writeExecutable(join(root, "other", ".serai", "lane-home", "bin", "tool"), "#!/bin/sh\n");
    mkdirSync(join(root, "dir-named-tool", "tool"), { recursive: true });
    mkdirSync(join(root, "not-exec"), { recursive: true });
    writeFileSync(join(root, "not-exec", "tool"), "#!/bin/sh\n", { mode: 0o644 });
    const trusted = writeExecutable(join(root, "trusted", "tool"), "#!/bin/sh\n");
    const pathValue = [
      "relative/bin",
      "",
      join(lane, "bin"),
      join(root, "other", ".serai", "lane-home", "bin"),
      join(root, "dir-named-tool"),
      join(root, "not-exec"),
      join(root, "trusted")
    ].join(delimiter);

    expect(resolveFleetTrustedExecutable("tool", pathValue, [lane])).toBe(trusted);
    // Control: only the declared root excluded the lane's copy; the lane-scoped home stays excluded.
    expect(resolveFleetTrustedExecutable("tool", pathValue, [])).toBe(inLane);
    expect(existsSync(inLaneHome)).toBe(true);
    expect(resolveFleetTrustedExecutable("tool", `${join(root, "other", ".serai", "lane-home", "bin")}${delimiter}${join(root, "trusted")}`, []))
      .toBe(trusted);
  });

  it("returns undefined when nothing qualifies", () => {
    expect(resolveFleetTrustedExecutable("serai-no-such-tool", BASE_PATH, [])).toBeUndefined();
    expect(resolveFleetTrustedExecutable("tool", undefined, [])).toBeUndefined();
  });
});

describe("resolveFleetGateBash", () => {
  it("prefers a bash on the trusted PATH over a lane-writable one", () => {
    const lane = join(root, "lane");
    writeExecutable(join(lane, ".serai", "lane-home", ".node-shim", "bash"), "#!/bin/sh\n");
    const trusted = writeExecutable(join(root, "trusted", "bash"), "#!/bin/sh\n");
    expect(resolveFleetGateBash(`${join(lane, ".serai", "lane-home", ".node-shim")}${delimiter}${join(root, "trusted")}`, [lane]))
      .toBe(trusted);
  });

  it("falls back to /bin/bash when the trusted PATH has none", () => {
    expect(resolveFleetGateBash(join(root, "empty"), [])).toBe("/bin/bash");
  });
});

describe("fleetGateBashArgs", () => {
  it("starts bash with neither profile nor rc files", () => {
    expect(fleetGateBashArgs("pnpm test")).toEqual(["--noprofile", "--norc", "-c", "pnpm test"]);
  });
});
