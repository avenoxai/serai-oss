import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// Node built-ins only, on purpose: the writers that use this live in handlers and in modules the
// boot path reaches, and a helper that pulled in @serai/core for one directory flush would put the
// whole core entry behind every one of them.

export interface WriteFileDurablyOptions {
  /** Creation mode of the published file, subject to the umask like any create. Default 0o666. */
  mode?: number;
  /** Seam for the one platform rule below; defaults to the running platform. */
  platform?: NodeJS.Platform;
}

/**
 * Replace `path` with `content` so that neither a process crash nor the machine going down can
 * leave a file there that is present but cut short.
 *
 * `renameSync` alone is atomic against a process crash only: the rename is journaled, the staged
 * bytes are not, so a rename without a flush can publish a NAME whose CONTENT never arrived. For
 * state a reader cannot rebuild (a repository binding, a recorded program run, an evidence
 * bundle) that file is worse than a missing one. So: stage a sibling in the same directory,
 * fsync it, rename it over the target, then flush the directory entry.
 *
 * - The staging name is unique per write and created exclusively (`wx`), so a leftover from an
 *   earlier writer is never reopened and two writers never share a staging file.
 * - A failed write or flush throws and publishes nothing: the previous file, if any, is intact
 *   and this write's own staging file is removed.
 * - The directory flush is what makes the rename itself survive. It is attempted wherever a
 *   directory handle can be flushed and its refusal is tolerated: the published content is
 *   already whole, and the worst case is the previous whole file (or none), never a torn one.
 *   Windows cannot flush a directory handle, so the step is skipped there.
 *
 * Use this for state that is authoritative or cannot be re-derived. A cache, heartbeat or stamp
 * that the next run rebuilds should stay unflushed and say so in its own comment instead.
 */
export function writeFileDurably(
  path: string,
  content: string | Uint8Array,
  options: WriteFileDurablyOptions = {}
): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true });
  const staging = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(staging, "wx", options.mode ?? 0o666);
    writeFileSync(fd, content);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(staging, path);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* the original failure is the one to report */ }
    }
    // A no-op after a successful rename; otherwise it removes only this write's own file.
    try { rmSync(staging, { force: true }); } catch { /* never mask the original failure */ }
  }
  flushDirectoryEntry(directory, options.platform ?? process.platform);
}

function flushDirectoryEntry(directory: string, platform: NodeJS.Platform): void {
  if (platform === "win32") return;
  let fd: number | undefined;
  try {
    fd = openSync(directory, "r");
    fsyncSync(fd);
  } catch {
    // Some filesystems refuse to open or flush a directory; the content is already whole.
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* nothing left to release */ }
    }
  }
}
