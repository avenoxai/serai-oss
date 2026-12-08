import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { agentConfigDir, daemonLogPath, daemonPidfilePath, syncScopeRegistryPath } from "../src/agent-config.js";
import { isolatedHomeEnvironment } from "./helpers/isolated-test-home.js";

// syncbloat-0923 / A77: CLI test processes resolved the operator's real home. An in-process
// session-start registered ws_demo/proj_serai in the real ~/.serai/serai-sync.scopes.json (hijacking
// the live daemon), and a skill-watcher case logged a fake daemon into the real serai-sync.log on
// every run. test/setup-env.ts now gives each test file a throwaway HOME under the runner's per-user
// cache dir. These cases fail the moment a test process can reach the real one again.

// The passwd entry, which does not follow HOME: the operator's real home even under the override.
const operatorHome = userInfo().homedir;

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

describe("CLI test HOME isolation", () => {
  it("resolves a throwaway home under the runner's per-user cache dir, never the operator's real home", () => {
    expect(homedir()).not.toBe(operatorHome);
    const inheritedHome = process.env.CLI_TEST_INHERITED_HOME;
    expect(inheritedHome).toBeTruthy();
    expect(homedir()).not.toBe(inheritedHome);
    const base = join(
      inheritedHome!,
      ...(process.platform === "darwin" ? ["Library", "Caches"] : [".cache"]),
      "serai-cli-test-homes"
    );
    // Not under the temp dir: path classifiers treat /tmp and /var/folders as transient checkouts.
    expect(isInside(realpathSync(homedir()), realpathSync(base))).toBe(true);
  });

  it.each([
    ["agent config dir", agentConfigDir],
    ["sync-daemon scope registry", syncScopeRegistryPath],
    ["sync-daemon pidfile", daemonPidfilePath],
    ["sync-daemon log", daemonLogPath]
  ] as const)("keeps the default %s out of the operator's ~/.serai", (_label, pathFor) => {
    expect(pathFor(homedir())).not.toBe(pathFor(operatorHome));
    expect(isInside(pathFor(homedir()), join(operatorHome, ".serai"))).toBe(false);
  });

  // Issue #684: HOME is the only home variable on POSIX, but a Windows process also derives one from
  // USERPROFILE (Node's homedir()), HOMEDRIVE + HOMEPATH (Git) and APPDATA / LOCALAPPDATA.
  it("points every home-carrying variable of this platform at the throwaway home", () => {
    const home = process.env.HOME!;
    const expected = isolatedHomeEnvironment(home);
    expect(Object.keys(expected)).toContain("HOME");
    for (const [key, value] of Object.entries(expected)) expect(process.env[key], key).toBe(value);
    expect(homedir()).toBe(home);
    // Set on Windows only. Wherever one is present it resolves inside the throwaway home, never to
    // the operator's profile or its AppData.
    for (const key of ["USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
      const value = process.env[key];
      if (value === undefined) {
        expect(process.platform, key).not.toBe("win32");
        continue;
      }
      expect(isInside(value, home), key).toBe(true);
      expect(value, key).not.toBe(operatorHome);
      expect(isInside(value, join(operatorHome, "AppData")), key).toBe(false);
    }
    if (process.env.HOMEDRIVE !== undefined || process.env.HOMEPATH !== undefined) {
      expect(`${process.env.HOMEDRIVE}${process.env.HOMEPATH}`).toBe(home);
    } else {
      expect(process.platform).not.toBe("win32");
    }
  });

  it("hands every home-carrying variable to spawned children", () => {
    const keys = Object.keys(isolatedHomeEnvironment(process.env.HOME!));
    const child = spawnSync(process.execPath, ["-e", `process.stdout.write(JSON.stringify(${JSON.stringify(keys)}.map((key) => process.env[key])))`], {
      encoding: "utf8"
    });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual(keys.map((key) => process.env[key]));
  });

  it("hands the throwaway home to spawned children", () => {
    const child = spawnSync(process.execPath, ["-e", "process.stdout.write(require('node:os').homedir())"], {
      encoding: "utf8"
    });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toBe(homedir());
    expect(child.stdout).not.toBe(operatorHome);
  });

  it("reuses one throwaway home when the setup re-runs instead of leaking a new one", async () => {
    const before = homedir();
    vi.resetModules();
    await import("./setup-env.js");
    expect(homedir()).toBe(before);
  });

  it("is registered as a setup file so every CLI suite runs isolated", () => {
    const source = readFileSync(fileURLToPath(new URL("../vitest.config.ts", import.meta.url)), "utf8");
    expect(source).toMatch(/setupFiles\s*:\s*\[[^\]]*setup-env\.ts[^\]]*\]/);
  });
});

describe("CLI test temporary-directory isolation", () => {
  it("owns a separate temporary directory and moves every platform temp variable together", () => {
    expect(process.env.CLI_TEST_INHERITED_TMPDIR).toBeTruthy();
    expect(tmpdir()).not.toBe(process.env.CLI_TEST_INHERITED_TMPDIR);
    expect(isInside(tmpdir(), homedir())).toBe(false);
    expect(isInside(homedir(), tmpdir())).toBe(false);
    for (const key of ["TMPDIR", "TMP", "TEMP"]) expect(process.env[key], key).toBe(tmpdir());
  });

  it("hands its owned temporary directory to a fresh child", () => {
    const child = spawnSync(process.execPath, ["-e", "process.stdout.write(require('node:os').tmpdir())"], {
      encoding: "utf8"
    });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toBe(tmpdir());
  });

  it("reuses its temporary directory when the setup is imported again", async () => {
    const before = tmpdir();
    vi.resetModules();
    await import("./setup-env.js");
    expect(tmpdir()).toBe(before);
  });
});
