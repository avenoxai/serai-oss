import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { basename, dirname, join, parse, resolve, sep } from "node:path";

import type { HubDataset } from "@serai/core";

type JsonPurpose = "identity" | "seed" | "custody" | "policy";
const METADATA_BYTES = 128 * 1024;
const SEED_BYTES = 64 * 1024 * 1024;

interface RecoveryCommandSeams {
  /** Runs after an identity file is flushed, before its final ownership check and publication. */
  beforeIdentityPublication?: (temporary: string) => void;
}

function requiredPath(flags: Record<string, unknown>, key: string, label: string): string {
  const value = flags[key];
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`Local recovery requires ${label}.`);
  return resolve(value.trim());
}

function refuseSymlinkComponents(path: string): void {
  let current = parse(path).root;
  for (const part of path.slice(current.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error("Recovery file paths must not contain symbolic links.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
}

/** Bounded, descriptor-based reads: malformed JSON never prints seed data or parser excerpts. */
function readRecoveryJson(path: string, purpose: JsonPurpose, byteLimit = METADATA_BYTES): unknown {
  let fd: number | undefined;
  try {
    refuseSymlinkComponents(path);
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > byteLimit) throw new Error("Invalid recovery input.");
    const bytes = Buffer.alloc(before.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = readSync(fd, bytes, count, bytes.length - count, null);
      if (read === 0) break;
      count += read;
    }
    const after = fstatSync(fd);
    const named = lstatSync(path);
    if (count !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs || named.dev !== before.dev || named.ino !== before.ino || named.isSymbolicLink()) {
      throw new Error("Recovery input changed.");
    }
    return JSON.parse(bytes.subarray(0, count).toString("utf8")) as unknown;
  } catch {
    throw new Error(`Recovery ${purpose} must be stable, bounded JSON in a regular file without symbolic links.`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function recoverySeed(flags: Record<string, unknown>): Promise<HubDataset> {
  const hasProfile = flags.recoverySeed !== undefined;
  const hasFile = flags.seedFile !== undefined;
  if (hasProfile === hasFile || (hasProfile && flags.recoverySeed !== "empty")) {
    throw new Error("Recovery requires exactly one of --recovery-seed empty or --seed-file with the exact original seed.");
  }
  if (hasProfile) return (await import("@serai/core")).createEmptyDataset();
  const value = readRecoveryJson(requiredPath(flags, "seedFile", "--seed-file"), "seed", SEED_BYTES);
  if (!value || typeof value !== "object" || Array.isArray(value) ||
    !["workspaces", "projects", "actors", "receipts"].every(key => Array.isArray((value as Record<string, unknown>)[key])) ||
    !Object.values(value).every(Array.isArray)) {
    throw new Error("Recovery seed must contain the exact original dataset with array-valued domains.");
  }
  // Never merge a current empty/demo dataset into a historical seed. The runtime's persisted
  // seed hash decides compatibility; shape validation here grants no identity authority.
  return value as HubDataset;
}

function optionalPositiveInteger(flags: Record<string, unknown>, key: string): number | undefined {
  const value = flags[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error("Recovery byte, entry and deadline limits must be positive safe integers.");
  }
  return value;
}

function flushDirectory(path: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function createIdentityDirectories(directory: string): void {
  const missing: string[] = [];
  for (let current = directory; ; current = dirname(current)) {
    try {
      const entry = lstatSync(current);
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("Recovery identity parent is not a regular directory.");
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (dirname(current) === current) throw new Error("Recovery identity parent is unavailable.");
      missing.unshift(current);
    }
  }
  for (const path of missing) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const entry = lstatSync(path);
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("Recovery identity parent changed.");
    flushDirectory(dirname(path));
  }
}

function publishIdentity(destination: string, identity: unknown, seams: RecoveryCommandSeams): void {
  refuseSymlinkComponents(destination);
  const directory = dirname(destination);
  createIdentityDirectories(directory);
  const originalDirectory = lstatSync(directory, { bigint: true });
  const temporary = join(directory, `.${basename(destination)}.${randomUUID()}.tmp`);
  let fd: number | undefined;
  let published = false;
  let reservation: BigIntStats | undefined;
  try {
    fd = openSync(temporary, "wx+", 0o600);
    reservation = fstatSync(fd, { bigint: true });
    const bytes = Buffer.from(`${JSON.stringify(identity, null, 2)}\n`);
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    fsyncSync(fd);
    const flushed = fstatSync(fd, { bigint: true });
    seams.beforeIdentityPublication?.(temporary);
    const observed = Buffer.alloc(bytes.length + 1);
    let count = 0;
    while (count < observed.length) {
      const read = readSync(fd, observed, count, observed.length - count, count);
      if (read === 0) break;
      count += read;
    }
    const checked = fstatSync(fd, { bigint: true });
    refuseSymlinkComponents(destination);
    const named = lstatSync(temporary, { bigint: true });
    const parent = lstatSync(directory, { bigint: true });
    if (count !== bytes.length || !observed.subarray(0, count).equals(bytes) ||
      checked.size !== flushed.size || checked.mtimeNs !== flushed.mtimeNs || checked.ctimeNs !== flushed.ctimeNs ||
      !named.isFile() || named.isSymbolicLink() || named.nlink !== 1n ||
      named.dev !== reservation.dev || named.ino !== reservation.ino ||
      named.size !== checked.size || named.mtimeNs !== checked.mtimeNs || named.ctimeNs !== checked.ctimeNs ||
      parent.dev !== originalDirectory.dev || parent.ino !== originalDirectory.ino) {
      throw new Error("Recovery identity publication reservation changed.");
    }
    linkSync(temporary, destination);
    published = true;
    flushDirectory(directory);
  } catch {
    throw Object.assign(new Error(published
      ? "Recovery identity was published, but durability confirmation failed. Preserve the destination for inspection."
      : "Recovery identity could not be published at a new destination; nothing was replaced."),
    { destinationExists: published, ...(published ? { destination } : {}) });
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      const current = lstatSync(temporary, { bigint: true });
      if (reservation && current.dev === reservation.dev && current.ino === reservation.ino) unlinkSync(temporary);
    } catch { /* Never remove an occupied destination or another process's replacement. */ }
  }
}

export async function handleLocalStoreRecoveryCommand(command: string, flags: Record<string, unknown>, seams: RecoveryCommandSeams = {}): Promise<unknown> {
  const core = await import("@serai/core");
  const sourceSnapshot = flags.snapshotSha256 === undefined && flags.snapshotBytes === undefined ? undefined
    : core.parseSqliteRecoverySnapshot({ sha256: flags.snapshotSha256, bytes: flags.snapshotBytes });
  if (sourceSnapshot && command !== "store-recovery-identity" && command !== "store-restore-rehearse") {
    throw new Error("Snapshot pins apply only to identity capture and restore rehearsal of a sealed backup.");
  }
  if (command === "store-inspect") {
    return core.inspectSqliteStore(requiredPath(flags, "source", "--source"), {
      maxDatabaseBytes: optionalPositiveInteger(flags, "databaseByteBudget"),
      maxWalBytes: optionalPositiveInteger(flags, "walByteBudget"),
      maxScanBytes: optionalPositiveInteger(flags, "scanByteBudget"),
      deadlineMs: optionalPositiveInteger(flags, "inspectionTimeoutMs")
    });
  }
  if (command === "store-recovery-identity") {
    const source = requiredPath(flags, "source", "--source");
    const destination = requiredPath(flags, "destination", "--destination");
    refuseSymlinkComponents(destination);
    try {
      lstatSync(destination);
      throw new Error("Recovery identity destination is occupied; nothing was replaced.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const identity = await core.captureSqliteRecoveryIdentity({ source, seed: await recoverySeed(flags), sourceSnapshot });
    publishIdentity(destination, identity, seams);
    return { status: "captured", destination, identity };
  }
  const expectedIdentity = core.parseSqliteRecoveryIdentity(readRecoveryJson(requiredPath(flags, "identityFile", "--identity-file"), "identity"));
  const custody = flags.custodyFile === undefined ? undefined
    : core.parseSqliteRecoveryCustodyDeclaration(readRecoveryJson(requiredPath(flags, "custodyFile", "--custody-file"), "custody"));
  if (command === "store-restore-rehearse") {
    return core.rehearseSqliteRestore({
      source: requiredPath(flags, "source", "--source"),
      destination: requiredPath(flags, "destination", "--destination"),
      seed: await recoverySeed(flags), expectedIdentity, custody, sourceSnapshot
    });
  }
  if (command === "store-backup-policy") {
    if (flags.action !== "run" && flags.action !== "status") throw new Error("store-backup-policy requires --action run or --action status.");
    const policy = core.parseSqliteBackupPolicy(readRecoveryJson(requiredPath(flags, "policyFile", "--policy-file"), "policy"));
    const limits = { maxEntries: optionalPositiveInteger(flags, "backupMaxEntries"), maxHashBytes: optionalPositiveInteger(flags, "backupMaxHashBytes") };
    if (flags.action === "status") return { action: "status", ...await core.inspectSqliteBackupPolicy({ policy, expectedIdentity, limits }) };
    return { action: "run", ...await core.runSqliteBackupPolicy({
      source: requiredPath(flags, "source", "--source"), policy, expectedIdentity,
      seed: await recoverySeed(flags), custody, limits,
      runtimeVersion: typeof flags.runtimeVersion === "string" ? flags.runtimeVersion : undefined
    }) };
  }
  throw new Error("Unknown local recovery command.");
}

/** Refined against the structured evidence contract, not success-shaped prose. */
export function localStoreRecoveryExitCode(command: string, payload: unknown): number {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return 1;
  const result = payload as Record<string, unknown>;
  if (command === "store-inspect") return result.status === "ok" ? 0 : 1;
  if (command === "store-recovery-identity") return result.status === "captured" ? 0 : 1;
  if (command === "store-restore-rehearse") return result.status === "verified" ? 0 : 1;
  if (command !== "store-backup-policy") return 1;
  const status = result.action === "run" ? result.inspection : result;
  if (!status || typeof status !== "object" || Array.isArray(status)) return 1;
  const inspection = status as Record<string, unknown>;
  const disk = inspection.disk as { overBudget?: unknown } | undefined;
  const coverage = inspection.inspection as { complete?: unknown } | undefined;
  if (result.action === "run") {
    const generation = result.generation as { generationId?: unknown } | undefined;
    const rows = inspection.generations;
    if (typeof generation?.generationId !== "string" || !Array.isArray(rows) ||
      !rows.some(row => row && typeof row === "object" && row.generationId === generation.generationId && row.status === "usable")) return 1;
  }
  return inspection.status === "ready" && disk?.overBudget === false && coverage?.complete === true ? 0 : 1;
}
