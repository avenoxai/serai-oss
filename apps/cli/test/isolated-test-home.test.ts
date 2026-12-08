import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 as win32Path } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createIsolatedTestHome,
  isolatedHomeEnvironment,
  isolatedTestHomeBase,
  removeIsolatedTestHome,
  type IsolatedTestHomeFs
} from "./helpers/isolated-test-home.js";

// Review F2 (REVIEW-B): the base dir of the per-file throwaway HOMEs is shared by every CLI suite on
// the host. The first version rmdir'd it in afterAll. A concurrent suite's file could then lose the
// base between its mkdir and mkdtemp, and fail with ENOENT/EINVAL: a gate false-red under fleet
// load. These cases replay that interleaving deterministically.

let root: string;
let base: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-isolated-home-"));
  base = join(root, "serai-cli-test-homes");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const realFs: IsolatedTestHomeFs = {
  mkdirBase: (dir) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  },
  mkdtempHome: (prefix) => mkdtempSync(prefix)
};

/** The race: another run's cleanup removes the base right after this run's mkdir, before its mkdtemp. */
function baseRemovedBeforeFirstMkdtemp(): { fs: IsolatedTestHomeFs; errors: string[]; mkdtemps: () => number } {
  const errors: string[] = [];
  let calls = 0;
  return {
    errors,
    mkdtemps: () => calls,
    fs: {
      mkdirBase: realFs.mkdirBase,
      mkdtempHome: (prefix) => {
        calls += 1;
        if (calls === 1) rmSync(dirname(prefix), { recursive: true, force: true });
        try {
          return realFs.mkdtempHome(prefix);
        } catch (error) {
          errors.push(String((error as NodeJS.ErrnoException).code));
          throw error;
        }
      }
    }
  };
}

describe("createIsolatedTestHome", () => {
  it("creates a private home under the shared base", () => {
    const home = createIsolatedTestHome(base);
    expect(dirname(home)).toBe(base);
    expect(statSync(home).isDirectory()).toBe(true);
  });

  it("survives the base vanishing between mkdir and mkdtemp by re-making it and retrying", () => {
    const race = baseRemovedBeforeFirstMkdtemp();

    const home = createIsolatedTestHome(base, race.fs);

    // The first attempt really hit the race the old setup lost to...
    expect(race.errors).toHaveLength(1);
    expect(["ENOENT", "EINVAL"]).toContain(race.errors[0]);
    // ...and the retry re-made the base and landed the home.
    expect(race.mkdtemps()).toBe(2);
    expect(dirname(home)).toBe(base);
    expect(existsSync(home)).toBe(true);
  });

  it("fails on that interleaving when it may not retry, as the first setup did", () => {
    const race = baseRemovedBeforeFirstMkdtemp();
    expect(() => createIsolatedTestHome(base, race.fs, 1)).toThrow(/ENOENT|EINVAL/);
  });

  it.each(["EACCES", "EROFS", undefined])("rethrows an unrelated failure (%s) without retrying", (code) => {
    let calls = 0;
    const failure = Object.assign(new Error(`mkdtemp failed ${code ?? "without a code"}`), code ? { code } : {});
    const fs: IsolatedTestHomeFs = {
      mkdirBase: realFs.mkdirBase,
      mkdtempHome: () => {
        calls += 1;
        throw failure;
      }
    };

    expect(() => createIsolatedTestHome(base, fs)).toThrow(failure);
    expect(calls).toBe(1);
  });

  it("gives up after the attempt budget when the base keeps vanishing", () => {
    let calls = 0;
    const fs: IsolatedTestHomeFs = {
      mkdirBase: realFs.mkdirBase,
      mkdtempHome: (prefix) => {
        calls += 1;
        rmSync(dirname(prefix), { recursive: true, force: true });
        return realFs.mkdtempHome(prefix);
      }
    };

    expect(() => createIsolatedTestHome(base, fs, 3)).toThrow(/ENOENT|EINVAL/);
    expect(calls).toBe(3);
  });
});

describe("removeIsolatedTestHome", () => {
  it("removes only its own home: the shared base and a concurrent run's home stay", () => {
    const mine = createIsolatedTestHome(base);
    const sibling = createIsolatedTestHome(base);
    mkdirSync(join(mine, ".serai"), { recursive: true });

    removeIsolatedTestHome(mine);

    expect(existsSync(mine)).toBe(false);
    expect(existsSync(sibling)).toBe(true);
    removeIsolatedTestHome(sibling);
    // Even with no home left, the base stays for the next file of any concurrent run.
    expect(statSync(base).isDirectory()).toBe(true);
  });
});

describe("isolatedTestHomeBase", () => {
  it.each([
    ["darwin", ["Library", "Caches", "serai-cli-test-homes"]],
    ["linux", [".cache", "serai-cli-test-homes"]]
  ] as const)("uses the per-user cache dir on %s, never the temp dir", (platform, parts) => {
    expect(isolatedTestHomeBase("/home/runner", platform)).toBe(join("/home/runner", ...parts));
  });
});

// Issue #684: Node resolves homedir() from USERPROFILE on Windows, so replacing HOME alone left the
// suite on the operator's profile. Every variable a Windows process derives a home from moves together.
describe("isolatedHomeEnvironment", () => {
  it.each(["darwin", "linux"] as const)("sets HOME and nothing else on %s", (platform) => {
    expect(isolatedHomeEnvironment("/home/runner/.cache/serai-cli-test-homes/home-a", platform))
      .toEqual({ HOME: "/home/runner/.cache/serai-cli-test-homes/home-a" });
  });

  it("moves every home-carrying variable into the throwaway home on win32", () => {
    const home = "C:\\Users\\runner\\.cache\\serai-cli-test-homes\\home-a";
    const env = isolatedHomeEnvironment(home, "win32");
    expect(env).toEqual({
      HOME: home,
      USERPROFILE: home,
      HOMEDRIVE: "C:",
      HOMEPATH: "\\Users\\runner\\.cache\\serai-cli-test-homes\\home-a",
      APPDATA: `${home}\\AppData\\Roaming`,
      LOCALAPPDATA: `${home}\\AppData\\Local`
    });
    // The invariant behind the literals: nothing resolves outside the throwaway home.
    expect(`${env.HOMEDRIVE}${env.HOMEPATH}`).toBe(home);
    for (const key of ["APPDATA", "LOCALAPPDATA"] as const) {
      expect(win32Path.relative(home, env[key]!)).not.toMatch(/^\.\.|^[A-Za-z]:|^\\\\/);
    }
  });

  it.each([
    ["a home on another drive", "D:\\ci\\home-b", "D:", "\\ci\\home-b"],
    ["a home at a drive root", "E:\\", "E:", "\\"],
    ["a UNC home", "\\\\server\\share\\home-c", "\\\\server\\share", "\\home-c"]
  ])("splits %s into HOMEDRIVE and HOMEPATH that rejoin to it", (_label, home, drive, path) => {
    const env = isolatedHomeEnvironment(home, "win32");
    expect(env.HOMEDRIVE).toBe(drive);
    expect(env.HOMEPATH).toBe(path);
    expect(win32Path.resolve(`${env.HOMEDRIVE}${env.HOMEPATH}`)).toBe(win32Path.resolve(home));
    expect(env.USERPROFILE).toBe(home);
  });
});
