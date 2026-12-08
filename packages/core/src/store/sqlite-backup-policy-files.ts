import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, unlinkSync, writeFileSync } from "node:fs";
import type { Stats } from "node:fs";
import { dirname, join, parse, resolve, sep } from "node:path";
import { fsyncDirectory } from "./file-lock.js";

/** Public failures are selected from fixed text. An exported Error class is not a trust boundary. */
const SAFE_POLICY_FAILURES: Readonly<Record<string, string>> = {
  invalid_policy: "Supply the required policy fields with positive limits and at least one retained generation; unknown fields are refused.",
  invalid_identity: "Supply an independently captured identity from the trusted source before configuring a backup policy.",
  invalid_limits: "Supply positive inspection limits; maxEntries cannot exceed 100000.",
  invalid_runtime_version: "Supply a safe immutable runtime version or revision token of at most 160 characters.",
  invalid_metadata: "Policy metadata is invalid or incomplete. Preserve it and inspect the generation before retrying.",
  invalid_evidence: "The rehearsal did not produce complete compatible evidence; no completed generation was published.",
  path_unavailable: "An explicit policy path is unavailable. Check the source and destination; no backend was selected or repaired.",
  unsafe_path: "Use real directories and regular files with no symbolic links for backup policy paths.",
  unsafe_directory: "Use a policy directory owned by this account with mode 0700; permissions were not changed.",
  unsafe_file: "A policy file is absent, linked, or not private to this account. It was preserved.",
  directory_changed: "The policy directory changed during the operation. Preserve its files and inspect it before retrying.",
  file_changed: "A policy file changed during verification. It was preserved and does not authorize retention.",
  source_changed: "The source path or file changed. Verify the source and use a new policy directory for an intentional rebind.",
  snapshot_changed: "The proven snapshot changed before completion. It was preserved and does not authorize retention.",
  identity_mismatch: "The policy belongs to another store or scope. Verify the retained identity and use a new directory for an intentional scope change.",
  untrusted_policy: "The directory has no valid owned policy descriptor. Preserve it and choose a new private directory.",
  unowned_directory: "A new policy requires an empty private directory. Existing files were preserved.",
  untrusted_lock: "The policy lock is invalid or unsafe. Preserve it until an operator confirms every policy writer has stopped.",
  policy_busy: "Another process holds the policy lock. Retry after it exits; existing recovery points were preserved.",
  lock_lost: "The policy lock changed. Further publication and retention were stopped.",
  inspection_limit: "A verification or metadata byte limit was reached. Unchecked files were preserved; increase the explicit limit if appropriate.",
  metadata_limit: "Recovery evidence exceeds the metadata limit. No completed generation was published.",
  inspection_failed: "Policy inspection could not read complete evidence. No inspection repair was performed; check paths and permissions.",
  interrupted: "The policy run was interrupted. Published partial files were preserved and do not authorize retention or cutover.",
  observer_failed: "A policy progress observer failed. Its error body was withheld and published evidence was preserved.",
  operation_failed: "The backup policy could not complete this stage. Preserve any published files; incomplete evidence does not authorize retention or cutover."
};

export function safePolicyFailure(code: unknown): { code: string; message: string } {
  const category = typeof code === "string" && Object.hasOwn(SAFE_POLICY_FAILURES, code) ? code : "operation_failed";
  return { code: category, message: SAFE_POLICY_FAILURES[category]! };
}

export class SqliteBackupPolicyError extends Error {
  readonly stage?: string;
  readonly generationId?: string;
  readonly snapshotExists?: boolean;
  readonly completedEvidenceExists?: boolean;

  constructor(readonly code: string, message: string, progress?: { stage: string; generationId?: string; snapshotExists?: boolean; completedEvidenceExists?: boolean }) {
    super(message);
    this.name = "SqliteBackupPolicyError";
    this.stage = progress?.stage;
    this.generationId = progress?.generationId;
    this.snapshotExists = progress?.snapshotExists;
    this.completedEvidenceExists = progress?.completedEvidenceExists;
  }
}

export function policyFailure(code: string, message: string): never {
  throw new SqliteBackupPolicyError(code, message);
}

export function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameBytes(left: Stats, right: Stats): boolean {
  return sameFile(left, right) && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

/** Walk the lexical path, never accepting a symlink in any component. */
export function checkedPath(path: string, kind: "file" | "directory", create = false): string {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  const components = absolute.slice(current.length).split(sep).filter(Boolean);
  for (let index = 0; index < components.length; index++) {
    current = join(current, components[index]!);
    let entry: Stats;
    try { entry = lstatSync(current); }
    catch (error) {
      if (!create || kind !== "directory" || (error as NodeJS.ErrnoException).code !== "ENOENT") {
        policyFailure("path_unavailable", "A policy path is unavailable. Check the explicit source and destination paths; no backend was selected or repaired.");
      }
      try { mkdirSync(current, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      entry = lstatSync(current);
      fsyncDirectory(dirname(current));
    }
    const final = index === components.length - 1;
    if (entry.isSymbolicLink() || (!final || kind === "directory" ? !entry.isDirectory() : !entry.isFile())) {
      policyFailure("unsafe_path", "Backup policy paths must use real directories and regular files, with no symbolic links.");
    }
  }
  return absolute;
}

export function checkPrivateDirectory(path: string): Stats {
  checkedPath(path, "directory");
  const entry = lstatSync(path);
  if (process.platform !== "win32" && ((entry.mode & 0o077) !== 0 || (process.getuid && entry.uid !== process.getuid()))) {
    policyFailure("unsafe_directory", "Use a backup policy directory owned by this account with mode 0700; permissions were not changed.");
  }
  return entry;
}

export function assertDirectoryUnchanged(path: string, original: Stats): void {
  if (!sameFile(checkPrivateDirectory(path), original)) policyFailure("directory_changed", "The backup directory changed during the operation; preserve the files and inspect it before retrying.");
}

export function fileEntry(path: string): Stats | undefined {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

export function checkRegularFile(path: string, maxBytes = Number.MAX_SAFE_INTEGER, allowReclaimLink = false): Stats {
  const entry = fileEntry(path);
  if (!entry?.isFile() || (entry.nlink !== 1 && !(allowReclaimLink && entry.nlink === 2))) policyFailure("unsafe_file", "A policy file is absent, linked, or is not a regular file; it was preserved.");
  if (process.platform !== "win32" && ((entry.mode & 0o077) !== 0 || (process.getuid && entry.uid !== process.getuid()))) policyFailure("unsafe_file", "A policy file is not private to its owner; it was preserved.");
  if (entry.size > maxBytes) policyFailure("inspection_limit", "A policy file exceeds the configured verification or metadata byte limit; it was preserved.");
  return entry;
}

/** A bounded descriptor read; growth after fstat cannot turn metadata into an unbounded read. */
export function readPolicyJson(path: string, maxBytes: number, allowReclaimLink = false): { value: unknown; hash: string; entry: Stats } {
  const entry = checkRegularFile(path, maxBytes, allowReclaimLink);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!sameBytes(entry, fstatSync(fd))) policyFailure("file_changed", "Policy metadata changed while it was inspected.");
    const bytes = Buffer.alloc(entry.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length);
      if (count === 0) break;
      length += count;
    }
    if (length !== entry.size || !sameBytes(entry, fstatSync(fd)) || !sameBytes(entry, lstatSync(path))) {
      policyFailure("file_changed", "Policy metadata changed while it was inspected.");
    }
    const content = bytes.subarray(0, length);
    let value: unknown;
    try { value = JSON.parse(content.toString("utf8")) as unknown; }
    catch { policyFailure("invalid_metadata", "Policy metadata is incomplete or invalid JSON; it was preserved."); }
    return { value, hash: createHash("sha256").update(content).digest("hex"), entry };
  } finally { closeSync(fd); }
}

/** Revalidate bytes, not only a stored digest or mtime. No SQLite connection is opened. */
export function hashPolicyFile(path: string, maxBytes: number, onRead?: (bytes: number) => void): { hash: string; bytes: number; entry: Stats } {
  const entry = checkRegularFile(path, maxBytes);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!sameBytes(entry, fstatSync(fd))) policyFailure("file_changed", "A backup changed while it was verified; it was preserved.");
    onRead?.(entry.size);
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    let length = 0;
    while (length < entry.size) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, entry.size - length), length);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count)); length += count;
    }
    if (length !== entry.size || !sameBytes(entry, fstatSync(fd)) || !sameBytes(entry, lstatSync(path))) {
      policyFailure("file_changed", "A backup changed while it was verified; it was preserved.");
    }
    return { hash: hash.digest("hex"), bytes: length, entry };
  } finally { closeSync(fd); }
}

export function policyJsonBytes(value: unknown, maxBytes: number): Buffer {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
  if (bytes.length > maxBytes) policyFailure("metadata_limit", "Recovery evidence exceeds the metadata limit; no completed generation was published.");
  return bytes;
}

/** Flush content before exclusive publication and flush its directory before returning. */
export function publishPolicyJson(path: string, value: unknown, maxBytes: number): string {
  const bytes = policyJsonBytes(value, maxBytes);
  const temporary = join(dirname(path), `.policy-${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  const reserved = fstatSync(fd);
  try {
    writeFileSync(fd, bytes); fsyncSync(fd);
    if (!sameFile(reserved, lstatSync(temporary))) policyFailure("file_changed", "A temporary policy file changed before publication.");
    linkSync(temporary, path);
    fsyncDirectory(dirname(path));
    return createHash("sha256").update(bytes).digest("hex");
  } finally {
    closeSync(fd);
    const remaining = fileEntry(temporary);
    if (remaining && sameFile(remaining, reserved)) unlinkSync(temporary);
  }
}

export function directoryInventory(path: string, maxEntries: number): { entries: Map<string, Stats>; truncated: boolean; observedBytes: number; unmeasuredEntries: number } {
  const entries = new Map<string, Stats>();
  let observedBytes = 0; let unmeasuredEntries = 0; let truncated = false;
  const directory = opendirSync(path);
  try {
    for (;;) {
      const next = directory.readSync();
      if (!next) break;
      if (entries.size >= maxEntries) { truncated = true; break; }
      const entry = fileEntry(join(path, next.name));
      if (!entry) continue;
      entries.set(next.name, entry);
      if (entry.isFile()) observedBytes += entry.size;
      else unmeasuredEntries++;
    }
  } finally { directory.closeSync(); }
  return { entries, observedBytes, unmeasuredEntries, truncated };
}
