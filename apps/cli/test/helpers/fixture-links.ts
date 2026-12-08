import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Alias a directory for a fixture. Windows gets a directory junction: unlike a symlink it needs
 * neither Developer Mode nor an elevated token, `lstat` still reports it as a symbolic link and
 * `realpath` resolves through it, so a test about aliasing or about refusing a link asserts the
 * same thing on both platforms. A junction needs an absolute target, hence the `resolve`.
 */
export function linkDirectory(target: string, link: string): void {
  symlinkSync(resolve(target), link, process.platform === "win32" ? "junction" : "dir");
}

/**
 * Try one link in a throwaway directory. Only `EPERM` — the host withholding the capability —
 * reads as "cannot"; any other failure is a broken fixture and is rethrown, never a skip.
 */
export function probeFixtureLink(create: (directory: string) => void): boolean {
  const directory = mkdtempSync(join(tmpdir(), "serai-fixture-link-probe-"));
  try {
    create(directory);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
    throw error;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

let directoryLinkCapability: boolean | undefined;

/** Whether {@link linkDirectory} works here: a directory symlink, or a junction on Windows. */
export function canLinkDirectory(): boolean {
  return directoryLinkCapability ??= probeFixtureLink((directory) => {
    mkdirSync(join(directory, "target"));
    linkDirectory(join(directory, "target"), join(directory, "link"));
  });
}

let fileSymlinkCapability: boolean | undefined;

/**
 * Whether a FILE symlink can be created here. Windows has no unprivileged substitute — a
 * junction only aliases a directory — so a case about a symlinked file can run only where this
 * is true (always on POSIX; on Windows with Developer Mode or an elevated token).
 */
export function canCreateFileSymlink(): boolean {
  return fileSymlinkCapability ??= probeFixtureLink((directory) => {
    writeFileSync(join(directory, "target"), "");
    symlinkSync(join(directory, "target"), join(directory, "link"), "file");
  });
}
