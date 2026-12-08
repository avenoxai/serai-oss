import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";

import type BetterSqlite3 from "better-sqlite3";

import { directoryFsyncSupported, fileFsyncOpenFlag } from "./file-lock.js";

type DatabaseConstructor = new (
  filename: string,
  options?: { readonly?: boolean; fileMustExist?: boolean }
) => BetterSqlite3.Database;

export interface SqliteBackupResult {
  source: string;
  destination: string;
}

export class SqliteBackupPublicationError extends Error {
  readonly destinationExists = true;

  constructor(readonly destination: string, options: ErrorOptions) {
    super(`SQLite backup was published at ${destination}, but publication durability failed.`, options);
    this.name = "SqliteBackupPublicationError";
  }
}

/**
 * Pages per backup step. The driver's default is 100 pages per event-loop turn, and SQLite
 * restarts a backup from page one whenever another connection commits between two steps. A hub
 * that keeps writing would therefore restart a multi-step backup forever. Asking for every
 * remaining page makes the copy one step under one read snapshot: it cannot be restarted, and a
 * WAL writer is not blocked by that reader.
 */
const ALL_REMAINING_PAGES = 0x7fffffff;

/**
 * Whether any directory entry holds the destination name: a file, a directory, or a symbolic link
 * whether or not it leads anywhere. A missing parent directory reads as a free name.
 */
function destinationEntryExists(destination: string): boolean {
  try {
    lstatSync(destination);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/**
 * The two directory operations a backup performs while creating missing destination parents.
 * Injectable so a test can prove their order and fail either one; production uses the real ones.
 */
export interface SqliteBackupDirectoryFs {
  /** Create exactly one directory, owner-only. Its parent already exists. */
  createDirectory(path: string): void;
  /** Make the entries of `path` durable. A no-op only where the platform cannot fsync a directory. */
  fsyncDirectory(path: string): void;
}

const realDirectoryFs: SqliteBackupDirectoryFs = {
  createDirectory: (path) => mkdirSync(path, { mode: 0o700 }),
  fsyncDirectory: (path) => {
    // NTFS cannot fsync a directory handle (EPERM) and journals the create itself.
    if (!directoryFsyncSupported()) return;
    const directoryFd = openSync(path, "r");
    try {
      fsyncSync(directoryFd);
    } finally {
      closeSync(directoryFd);
    }
  }
};

function isExistingPath(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Create the missing part of a directory chain one component at a time, outermost first, and flush
 * each new component's parent before the next one is created. A recursive create leaves every new
 * entry in the page cache: after a crash the published backup could sit under a directory whose
 * own name never reached the disk. A component another process creates in the meantime is used as
 * it is, and its parent is still flushed.
 */
function createMissingDirectoriesDurably(directory: string, fs: SqliteBackupDirectoryFs): void {
  const missing: string[] = [];
  for (let current = directory; !isExistingPath(current); ) {
    missing.unshift(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (missing.length === 0) {
    // Nothing to create. The recursive form stays for its verdict on a name that exists but is not
    // a directory, which it has always refused here.
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    return;
  }
  for (const component of missing) {
    try {
      fs.createDirectory(component);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !isExistingDirectory(component)) throw error;
    }
    fs.fsyncDirectory(dirname(component));
  }
}

/** Create an online SQLite snapshot without ever copying the live database file. */
export async function backupSqliteStore(
  sourcePath: string,
  destinationPath: string,
  directoryFs: SqliteBackupDirectoryFs = realDirectoryFs,
  /** Synchronously verify the reserved snapshot; failure leaves it unpublished. */
  beforePublication?: (snapshotPath: string) => void
): Promise<SqliteBackupResult> {
  const source = resolve(sourcePath);
  const destination = resolve(destinationPath);
  const destinationDirectory = dirname(destination);

  // Open the source first: a missing or unreadable source must leave nothing behind, not even
  // the destination directory.
  const Database = createRequire(import.meta.url)("better-sqlite3") as DatabaseConstructor;
  const database = new Database(source, { readonly: true, fileMustExist: true });
  let temporary: string | undefined;
  let reservationFd: number | undefined;
  let published = false;
  try {
    // An occupied destination is refused here, before a directory is created or a snapshot is
    // copied beside it. The link below stays the atomic guard for a name taken in the meantime.
    if (destinationEntryExists(destination)) {
      throw Object.assign(
        new Error(`SQLite backup destination already exists; nothing was written: ${destination}`),
        { code: "EEXIST", path: destination }
      );
    }
    createMissingDirectoriesDurably(destinationDirectory, directoryFs);

    // Reserve a private, same-directory temporary pathname. Hard-link promotion is atomic and
    // cannot replace an existing file or symlink, including one created while backup was running.
    const reserved = join(destinationDirectory, `.${basename(destination)}.${randomUUID()}.tmp`);
    reservationFd = openSync(reserved, "wx", 0o600);
    const reservation = fstatSync(reservationFd);
    temporary = reserved;
    await database.backup(reserved, { progress: () => ALL_REMAINING_PAGES });
    database.close();

    // A shared-writable parent lets another process unlink and replace the reserved name while
    // SQLite is copying or while the snapshot is being checked. The reservation descriptor stays
    // open, so its inode cannot be reused, and the name must still lead to that inode both before
    // the snapshot is opened and immediately before it is published.
    const assertReservedFileUnchanged = (): void => {
      const current = lstatSync(reserved);
      if (current.dev !== reservation.dev || current.ino !== reservation.ino) {
        throw new Error("SQLite backup temporary file changed while the snapshot was being created.");
      }
    };
    assertReservedFileUnchanged();

    // SQLite skips CHECK-constraint validation for a query-only connection. The private
    // snapshot is safe to open read/write here, and must pass the engine's real check.
    const snapshot = new Database(reserved, { fileMustExist: true });
    try {
      const integrity = snapshot.pragma("integrity_check", { simple: true });
      if (integrity !== "ok") throw new Error(`SQLite backup integrity_check failed: ${String(integrity)}`);
    } finally {
      snapshot.close();
    }

    // Application verification must inspect this exact snapshot, not the mutable source.
    // It may open the private copy normally, so flush only after that verification closes it.
    beforePublication?.(reserved);

    // The checked bytes reach the disk before any name points at them: a crash after the link
    // must not leave a published destination whose content was still only in the page cache.
    const snapshotFd = openSync(reserved, fileFsyncOpenFlag());
    try {
      fsyncSync(snapshotFd);
    } finally {
      closeSync(snapshotFd);
    }

    assertReservedFileUnchanged();
    linkSync(reserved, destination);
    published = true;
    // NTFS cannot fsync a directory handle (EPERM) and journals the link itself, so the step is
    // skipped only there; everywhere else a failure is reported as a publication error.
    if (directoryFsyncSupported()) {
      const directoryFd = openSync(destinationDirectory, "r");
      try {
        if (!fstatSync(directoryFd).isDirectory()) throw new Error("SQLite backup destination parent is not a directory.");
        fsyncSync(directoryFd);
      } finally {
        closeSync(directoryFd);
      }
    }
    return { source, destination };
  } catch (error) {
    if (published) throw new SqliteBackupPublicationError(destination, { cause: error });
    throw error;
  } finally {
    database.close();
    if (reservationFd !== undefined) closeSync(reservationFd);
    if (temporary) {
      try { unlinkSync(temporary); } catch { /* the temporary name is best-effort cleanup only */ }
      try { unlinkSync(temporary + "-wal"); } catch { /* SQLite may not have created a WAL sidecar */ }
      try { unlinkSync(temporary + "-shm"); } catch { /* SQLite may not have created an SHM sidecar */ }
    }
  }
}
