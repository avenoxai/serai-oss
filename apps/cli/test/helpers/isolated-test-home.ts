import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, win32 as win32Path } from "node:path";

/**
 * The throwaway HOME every CLI test file runs under (test/setup-env.ts, syncbloat-0923 / A77).
 *
 * The homes live under a base dir SHARED by every CLI suite on the host, and sibling worktrees run
 * their suites concurrently. Review F2 (REVIEW-B) proved a race in the first version: one run's
 * cleanup rmdir'd the momentarily empty base between another run's mkdir and mkdtemp, and that file
 * went red with ENOENT/EINVAL, a gate false-red under fleet load. So the shared base is never
 * removed (an empty dir is harmless). Creation also re-makes the base and retries if something else
 * removes it anyway.
 */

/** Per-user cache dir of `inheritedHome`, NOT the temp dir: path classifiers treat /tmp and /var/folders as transient. */
export function isolatedTestHomeBase(inheritedHome: string, platform: NodeJS.Platform = process.platform): string {
  return join(inheritedHome, ...(platform === "darwin" ? ["Library", "Caches"] : [".cache"]), "serai-cli-test-homes");
}

export interface IsolatedTestHomeFs {
  mkdirBase(base: string): void;
  mkdtempHome(prefix: string): string;
}

const nodeFs: IsolatedTestHomeFs = {
  mkdirBase: (base) => {
    mkdirSync(base, { recursive: true, mode: 0o700 });
  },
  mkdtempHome: (prefix) => mkdtempSync(prefix)
};

/** Codes mkdtemp raises when its parent vanished underneath it (macOS reports EINVAL). */
const BASE_VANISHED_CODES = new Set(["ENOENT", "EINVAL"]);

export function createIsolatedTestHome(base: string, fs: IsolatedTestHomeFs = nodeFs, attempts = 5): string {
  for (let attempt = 1; ; attempt += 1) {
    fs.mkdirBase(base);
    try {
      return fs.mkdtempHome(join(base, "home-"));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= attempts || !code || !BASE_VANISHED_CODES.has(code)) throw error;
    }
  }
}

/** Removes exactly the home this file created: never the shared base, never a sibling run's home. */
export function removeIsolatedTestHome(home: string): void {
  rmSync(home, { recursive: true, force: true });
}

/**
 * Every variable a process resolves "the user's home" from, pointed at the throwaway home.
 *
 * POSIX reads HOME and nothing else. Windows does not: Node's `os.homedir()` reads USERPROFILE and
 * ignores HOME, Git falls back to HOMEDRIVE + HOMEPATH, and per-user application state is looked up
 * through APPDATA and LOCALAPPDATA, which sit under the profile by value, not by reference. Replacing
 * HOME alone therefore left a Windows test process, and every child it spawned, on the operator's
 * real profile (issue #684). All of them move together, so no lookup can land outside the throwaway
 * home. HOME stays set on Windows as well: suites and spawned tools read it on every platform.
 */
export function isolatedHomeEnvironment(home: string, platform: NodeJS.Platform = process.platform): Record<string, string> {
  if (platform !== "win32") return { HOME: home };
  // "C:\\" for a drive path, "\\\\server\\share\\" for a UNC one; HOMEDRIVE carries it without the trailing separator.
  const drive = win32Path.parse(home).root.replace(/[\\/]+$/, "");
  return {
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: drive,
    HOMEPATH: home.slice(drive.length) || "\\",
    APPDATA: win32Path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: win32Path.join(home, "AppData", "Local")
  };
}
