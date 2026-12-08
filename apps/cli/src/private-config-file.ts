import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join, resolve } from "node:path";

const POSIX_PERMISSIONS = process.platform !== "win32";

function lstatIfPresent(path: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function assertOwned(stat: fs.Stats, path: string): void {
  if (POSIX_PERMISSIONS && (typeof process.getuid !== "function" || stat.uid !== process.getuid())) {
    throw new Error(`Unsafe private config ownership: ${path}. Serai will not write a credential into a location owned by another user; fix the owner (chown) or point HOME at your own home directory.`);
  }
}

function assertDirectory(stat: fs.Stats, path: string): void {
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Unsafe private config directory: ${path}: expected a real directory. Replace it with a real directory you own.`);
  }
  assertOwned(stat, path);
}

function assertRegularFile(stat: fs.Stats, path: string, replacing = false): void {
  // An atomic rename by another writer can unlink the OLD destination between
  // lstat lookup and attribute collection. It is safe to replace (never open)
  // that zero-link inode; the new staging file must always have exactly one link.
  const safeLinks = stat.nlink === 1 || (replacing && stat.nlink === 0);
  if (!stat.isFile() || stat.isSymbolicLink() || !safeLinks) {
    throw new Error(`Unsafe private config file: ${path}: expected a single-link regular file. Remove it and run the command again.`);
  }
  assertOwned(stat, path);
}

function sameInode(left: fs.Stats, right: fs.Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

/**
 * Staging stems are a FIXED, registered set rather than the target's own basename.
 *
 * Two reasons. The stem has to stay short and constant-length: surface slugs
 * (`agent.<surface>.json`) and invitation-code hashes (`<codeHash>.json`) are unbounded,
 * and a derived stem would push the staging pathname past the target's own length. And the
 * sweep only stays safe while its pattern is exact — a catch-all `<anything>.<uuid>.tmp`
 * would start reaping files no writer here owns.
 *
 * `agent.json` covers every per-surface durable credential and is the shape core's
 * `.serai/agent*.json*` secret guard already recognises. `harness.json` and `join.json`
 * were added when `~/.serai/harness.json` and the join-invitation resume state moved off
 * their predictable `<path>.tmp` staging names (PRLAND-FU1 / PR #21 MINOR-1).
 * `disconnected.json` keeps the disconnected-bindings record out of the `agent.json` family,
 * which `purgeAgentConfigStaging` reaps regardless of age: sharing it let a purge running
 * beside a disconnect unlink the record's staging file between its write and its rename.
 */
export const PRIVATE_STAGING_STEMS = ["agent.json", "disconnected.json", "harness.json", "join.json"] as const;

export type PrivateStagingStem = (typeof PRIVATE_STAGING_STEMS)[number];

const STAGING_UUID_SOURCE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** Exact staging-name pattern for a chosen stem family; anchored so it can never widen. */
export function privateStagingFilePattern(stems: readonly PrivateStagingStem[] = PRIVATE_STAGING_STEMS): RegExp {
  return new RegExp(
    `^(?:${stems.map((stem) => stem.replace(/\./g, "\\.")).join("|")})\\.${STAGING_UUID_SOURCE}\\.tmp$`
  );
}

export const PRIVATE_STAGING_FILE_PATTERN = privateStagingFilePattern();

/**
 * `stems` narrows the sweep to one writer's staging family. It matters for callers that reap
 * regardless of age: `~/.serai` hosts more than one writer now, and an age-blind stem-blind
 * sweep would unlink a SIBLING writer's in-flight staging file between its exclusive create
 * and its rename. Omitting it sweeps every registered stem, which is what a writer's own
 * ten-minute-window sweep wants.
 */
export function sweepPrivateStagingFiles(
  parent: string,
  options: { olderThanMs: number; now?: number; stems?: readonly PrivateStagingStem[] }
): string[] {
  const directoryPath = resolve(parent);
  const directory = lstatIfPresent(directoryPath);
  if (!directory) return [];
  assertDirectory(directory, directoryPath);
  const pattern = options.stems ? privateStagingFilePattern(options.stems) : PRIVATE_STAGING_FILE_PATTERN;
  const cutoff = (options.now ?? Date.now()) - options.olderThanMs;
  const removed: string[] = [];
  for (const name of fs.readdirSync(directoryPath)) {
    if (!pattern.test(name)) continue;
    const candidate = join(directoryPath, name);
    try {
      const stat = fs.lstatSync(candidate);
      assertRegularFile(stat, candidate);
      if (stat.mtimeMs > cutoff) continue;
      fs.unlinkSync(candidate);
      removed.push(candidate);
    } catch {
      // Concurrent renames (ENOENT), unreadable entries and unsafe files are left alone.
    }
  }
  return removed;
}

/**
 * Atomic replacement inside an operator-owned private directory. Never open an
 * existing temporary file, follow a final directory/file symlink, or ignore a
 * failed POSIX permission change. Serialize before calling this function.
 *
 * This is filesystem hygiene, NOT a security boundary against arbitrary code
 * under the same OS identity. Node's portable pathname APIs do not provide an
 * openat/renameat transaction against a pinned directory descriptor. Windows
 * retains exclusive creation and link checks; its ACL policy is operator-owned.
 */
export function writePrivateConfigFile(
  filePath: string,
  content: string,
  options: { stagingStem?: PrivateStagingStem } = {}
): void {
  const target = resolve(filePath);
  const parent = dirname(target);
  const existingParent = lstatIfPresent(parent);
  if (existingParent) assertDirectory(existingParent, parent);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const directory = fs.lstatSync(parent);
  assertDirectory(directory, parent);

  let directoryFd: number | undefined;
  let fileFd: number | undefined;
  let temporary: string | undefined;
  const assertParentUnchanged = () => {
    const current = fs.lstatSync(parent);
    assertDirectory(current, parent);
    if (!sameInode(directory, current)) throw new Error(`Unsafe private config directory changed during write: ${parent}. Stop concurrent directory replacement and run the command again.`);
  };
  const assertTarget = () => {
    const current = lstatIfPresent(target);
    if (current) assertRegularFile(current, target, true);
  };

  try {
    if (POSIX_PERMISSIONS) {
      directoryFd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      const opened = fs.fstatSync(directoryFd);
      assertDirectory(opened, parent);
      if (!sameInode(directory, opened)) throw new Error(`Unsafe private config directory changed during open: ${parent}. Stop concurrent directory replacement and run the command again.`);
      // A failing fchmod propagates. A successful one is not re-read: FAT/exFAT and some
      // network/WSL mounts accept chmod without changing the mode, and refusing there would
      // block enrollment on a filesystem where no mode is enforceable anyway.
      fs.fchmodSync(directoryFd, 0o700);
    }
    assertParentUnchanged();
    assertTarget();

    try { sweepPrivateStagingFiles(parent, { olderThanMs: 10 * 60_000 }); } catch {
      // Stale-file collection must not prevent the credential write.
    }

    // Fixed-length stem avoids a path-length regression for long surface slugs and
    // code hashes; see PRIVATE_STAGING_STEMS for why it is registered rather than derived.
    const candidate = join(parent, `${options.stagingStem ?? "agent.json"}.${randomUUID()}.tmp`);
    fileFd = fs.openSync(candidate, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
      | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    // Only our successful exclusive open authorizes cleanup of this pathname.
    temporary = candidate;
    if (POSIX_PERMISSIONS) fs.fchmodSync(fileFd, 0o600);
    const opened = fs.fstatSync(fileFd);
    assertRegularFile(opened, candidate);
    fs.writeFileSync(fileFd, content, "utf8");
    fs.fsyncSync(fileFd);
    fs.closeSync(fileFd);
    fileFd = undefined;

    assertParentUnchanged();
    const staged = fs.lstatSync(temporary);
    assertRegularFile(staged, temporary);
    if (!sameInode(opened, staged)) throw new Error(`Unsafe private config temporary file changed during write: ${temporary}. Stop concurrent staging-file replacement and run the command again.`);
    assertTarget();
    fs.renameSync(temporary, target);
    temporary = undefined;
    if (directoryFd !== undefined) {
      // Rename already installed the record; unsupported directory sync must not fail enrollment.
      try { fs.fsyncSync(directoryFd); } catch { /* best-effort directory durability */ }
    }
  } finally {
    try {
      if (fileFd !== undefined) fs.closeSync(fileFd);
    } finally {
      try {
        // Do not traverse a replaced parent during cleanup. Same-UID directory
        // replacement still needs OS isolation, not another pathname check.
        if (temporary) {
          const current = lstatIfPresent(parent);
          if (current?.isDirectory() && sameInode(directory, current)) fs.rmSync(temporary, { force: true });
        }
      } finally {
        if (directoryFd !== undefined) fs.closeSync(directoryFd);
      }
    }
  }
}
