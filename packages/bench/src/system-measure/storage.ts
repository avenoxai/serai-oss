import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, opendirSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface InventoryLimits { maxEntries: number; maxDepth: number; maxScanMs: number }
export const DEFAULT_INVENTORY_LIMITS: InventoryLimits = { maxEntries: 4096, maxDepth: 8, maxScanMs: 1000 };
export interface StorageEntry { path: string; bytes: number; kind: "file" | "directory" | "other" }
export interface StorageInventory {
  status: "COMPLETE" | "INCOMPLETE" | "UNAVAILABLE";
  reason?: string;
  /** Lower bound unless status is COMPLETE. Directories also consume the entry limit. */
  bytes: number;
  entries: StorageEntry[];
}

export function assertPlainPath(path: string): void {
  let cursor = resolve(path);
  if (cursor.split(/[\\/]/).some(part => /^\.env/i.test(part))) throw new Error("Environment files are not measurement artifacts");
  while (true) {
    let entry: ReturnType<typeof lstatSync> | undefined;
    try { entry = lstatSync(cursor, { throwIfNoEntry: false }); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    if (entry?.isSymbolicLink()) throw new Error("Symlinked evidence path refused");
    const parent = dirname(cursor);
    if (parent === cursor) return;
    cursor = parent;
  }
}

export function bytesDigest(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }

/** Bounded reads do not allocate an arbitrarily growing file or follow a link. */
export function readEvidenceBytes(path: string, maxBytes: number): Buffer {
  assertPlainPath(path);
  const info = lstatSync(path);
  if (!info.isFile() || info.size < 1 || info.size > maxBytes) throw new Error("Missing or oversized evidence");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.ino !== info.ino || before.dev !== info.dev || before.size !== info.size) throw new Error("Evidence changed");
    const bytes = Buffer.alloc(before.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = readSync(fd, bytes, count, bytes.length - count, null);
      if (read === 0) break;
      count += read;
    }
    const after = fstatSync(fd);
    const current = lstatSync(path);
    if (count !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
        before.ino !== current.ino || before.dev !== current.dev) throw new Error("Evidence changed while reading");
    return bytes.subarray(0, count);
  } finally { closeSync(fd); }
}

/** Streams directory entries: readdir() would allocate an unbounded orphan inventory first. */
export function inventoryStorage(path: string, input: Partial<InventoryLimits> = {}, clock = () => performance.now()): StorageInventory {
  const limits: InventoryLimits = { maxEntries: input.maxEntries ?? DEFAULT_INVENTORY_LIMITS.maxEntries,
    maxDepth: input.maxDepth ?? DEFAULT_INVENTORY_LIMITS.maxDepth, maxScanMs: input.maxScanMs ?? DEFAULT_INVENTORY_LIMITS.maxScanMs };
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1 || value > (key === "maxDepth" ? 32 : key === "maxEntries" ? 100_000 : 10_000)) {
      throw new Error("Invalid inventory limit");
    }
  }
  const result: StorageInventory = { status: "COMPLETE", bytes: 0, entries: [] };
  const deadline = clock() + limits.maxScanMs;
  const stop = (reason: string): never => { result.status = "INCOMPLETE"; result.reason = reason; throw new Error(reason); };
  const check = () => { if (clock() >= deadline) stop("Inventory deadline exceeded"); };
  const walk = (relative: string, depth: number): void => {
    check();
    if (depth > limits.maxDepth) stop("Inventory depth exceeded");
    const directory = opendirSync(join(path, relative), { bufferSize: 1 });
    try {
      while (true) {
        check();
        if (result.entries.length >= limits.maxEntries) stop("Inventory entry limit exceeded");
        const entry = directory.readSync();
        if (!entry) break;
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        const info = lstatSync(join(path, name));
        const kind = info.isDirectory() ? "directory" : info.isFile() ? "file" : "other";
        const bytes = kind === "directory" ? 0 : info.size;
        result.entries.push({ path: name, kind, bytes }); result.bytes += bytes;
        if (kind === "directory") walk(name, depth + 1);
      }
    } finally { directory.closeSync(); }
  };
  try { assertPlainPath(path); if (existsSync(path)) walk("", 0); }
  catch { if (result.status === "COMPLETE") { result.status = "UNAVAILABLE"; result.reason = "Inventory could not be read safely"; } }
  return result;
}

export interface StoredFile { bytes: number; sha256: string }
/** Account parent-owned writes incrementally; no recursive inventory on each update. */
export class StorageLedger {
  constructor(public bytes: number, public entries: number, readonly maxBytes: number, readonly maxEntries: number) {}
  write(path: string, bytes: Buffer, previousBytes = 0): StoredFile {
    // Atomic replacement temporarily needs both old and new files, plus one entry.
    if (this.bytes + bytes.length > this.maxBytes || this.entries + 1 >= this.maxEntries) throw new Error("Storage budget exhausted");
    assertPlainPath(path);
    const existed = existsSync(path);
    if (existed && lstatSync(path).size !== previousBytes) throw new Error("Owned file changed outside the caller");
    const temporary = `${path}.${randomUUID()}.tmp`;
    try { writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 }); renameSync(temporary, path); }
    finally { rmSync(temporary, { force: true }); }
    this.bytes += bytes.length - previousBytes;
    if (!existed) this.entries++;
    return { bytes: bytes.length, sha256: bytesDigest(bytes) };
  }
}
