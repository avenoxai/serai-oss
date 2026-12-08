import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { dirname } from "node:path";

// Cross-process advisory lock for the local mirror artifacts (snapshot/outbox/
// sync-state), extracted from the JSONL store's `withPathLock` discipline so the
// hook-path outbox and the background sync tick share one battle-tested algorithm
// instead of growing a second convention. An `O_EXCL` sentinel file is the lock;
// a holder older than `staleMs` is reclaimed (a crashed holder must never wedge a
// hook forever); a waiter gives up after `timeoutMs`.

const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(LOCK_SLEEP, 0, 0, ms);
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

export interface PathLockOptions {
  /** A holder whose lockfile mtime is older than this is treated as crashed and reclaimed. */
  staleMs?: number;
  /** A blocking waiter throws after this long; ignored by the try-variant. */
  timeoutMs?: number;
  /**
   * Reclaim a holder older than this EVEN IF its pid is live. A crashed holder whose pid was
   * later reused by an unrelated live process otherwise wedges the lock forever. Set it well
   * above the longest legitimate hold (holders of long operations should refresh the lockfile
   * mtime). Unset keeps the pid-liveness rule absolute.
   */
  maxAgeMs?: number;
  /**
   * Called (at most once per acquisition) when this holder finds its lock was taken over by
   * another holder: on a lease refresh, or at release (which then leaves the new owner's lockfile
   * in place). Only reachable after a `maxAgeMs` reclaim of a live holder.
   */
  onLost?: (detail: string) => void;
}

/** What the async holder can do while it holds the lock. */
export interface PathLockLease {
  /**
   * Refresh the lockfile mtime (so `maxAgeMs` measures idleness, not pass length) IF this holder
   * still owns it. Returns false — and stays false — once another holder has taken it over; the
   * caller must stop writing whatever the lock protects.
   */
  refresh(): boolean;
  readonly lost: boolean;
}

const DEFAULT_STALE_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 5_000;

// Every acquisition writes a unique token, so release/refresh can tell "still mine" from "a
// holder that reclaimed me after maxAgeMs" (review R2-2: an unconditional unlink at release
// deleted the NEW holder's lock and admitted a third writer).
interface LockOwner {
  pid: number;
  createdAt: string;
  nonce: string;
}

function newLockOwner(): LockOwner {
  return { pid: process.pid, createdAt: new Date().toISOString(), nonce: randomBytes(8).toString("hex") };
}

function writeLockOwner(fd: number, owner: LockOwner): void {
  writeFileSync(fd, `${JSON.stringify(owner)}\n`);
}

function lockStillOwned(lockPath: string, owner: LockOwner): boolean {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { nonce?: unknown };
    return parsed.nonce === owner.nonce;
  } catch {
    return false;
  }
}

class OwnedLock implements PathLockLease {
  private lostFlag = false;
  private reported = false;

  constructor(private readonly lockPath: string, private readonly owner: LockOwner, private readonly onLost?: (detail: string) => void) {}

  get lost(): boolean {
    return this.lostFlag;
  }

  refresh(): boolean {
    if (this.lostFlag) return false;
    if (!lockStillOwned(this.lockPath, this.owner)) {
      this.markLost("refresh found another holder's token");
      return false;
    }
    const now = new Date();
    try { utimesSync(this.lockPath, now, now); } catch { /* best effort: only extends the max age */ }
    return true;
  }

  /** Unlink the lockfile only if it still carries this holder's token. */
  release(): void {
    if (!this.lostFlag && lockStillOwned(this.lockPath, this.owner)) {
      try { unlinkSync(this.lockPath); } catch { /* Already removed. */ }
      return;
    }
    this.markLost("release left the new holder's lockfile in place");
  }

  private markLost(how: string): void {
    this.lostFlag = true;
    if (this.reported) return;
    this.reported = true;
    this.onLost?.(`lock ${this.lockPath} was taken over by another holder (${how})`);
  }
}

function ownerPid(lockPath: string): number | undefined {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
    return typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : undefined;
  } catch {
    return undefined;
  }
}

function pidIsLive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return hasErrorCode(error, "EPERM");
  }
}

/**
 * What one attempt to take a stale lockfile out of the way found:
 * - `removed` — the lockfile was stale and this caller removed it; retry the exclusive create.
 * - `gone`    — there was no lockfile to judge (the holder released); retry the exclusive create.
 * - `live`    — the lockfile is held: it is not stale, or it is no longer the file that was judged,
 *               or it was judged stale and could not be removed (the path is still occupied).
 * - `busy`    — another process holds the right to remove this stale lockfile; wait like a waiter.
 */
export type StaleLockRemoval = "removed" | "gone" | "live" | "busy";

/**
 * How long a reclaim claim may sit before it is taken to belong to a process that died between
 * making it and removing it. A live reclaimer holds its claim for three system calls, so this is
 * deliberately independent of (and far above) any caller's `staleMs`.
 */
export const ABANDONED_RECLAIM_CLAIM_MS = 2_000;

/**
 * How long a reclaimer trusts its own claim. Past this it may have been stopped (a suspended
 * laptop, a long pause) for long enough that another reclaimer dropped the claim as abandoned and
 * took the lock, so it gives the removal up. Half the abandonment age: a claim is never still
 * trusted by its owner at an age where anyone else may drop it.
 */
export const RECLAIM_CLAIM_LEASE_MS = ABANDONED_RECLAIM_CLAIM_MS / 2;

/** The claim name that carries the right to remove the lockfile with this file identity. */
export function staleLockClaimPath(lockPath: string, identity: { dev: bigint | number; ino: bigint | number }): string {
  return `${lockPath}.reclaim-${identity.dev}-${identity.ino}`;
}

/**
 * Remove `lockPath` if, and only if, the file that is there is stale by `isStale`.
 *
 * Judging a lockfile and unlinking its path are two steps, and a bare unlink removes whatever is at
 * the path by then. Two waiters that both judged a crashed holder's lockfile stale would each
 * unlink: the first then creates its own lock, and the second's unlink deletes that live lock and
 * admits a third process beside it. So the unlink is made conditional on the judged file:
 *
 *   1. Judge the file at `lockPath` and note its identity (dev/ino).
 *   2. Hard-link `lockPath` to a claim name derived from that identity. The link is exclusive: a
 *      second reclaimer of the same file gets EEXIST and backs off, and because the claim keeps the
 *      inode alive no later lockfile can be handed the same identity while the claim exists.
 *   3. Judge again THROUGH THE CLAIM. It names whichever file was at `lockPath` when it was linked,
 *      so a lock that replaced the judged one (even one handed a recycled inode number) is read as
 *      what it is, found live, and left alone.
 *   4. Then, with nothing slow left to do: check that the claim is still there, that `lockPath`
 *      still names the judged file, and that the claim is younger than
 *      {@link RECLAIM_CLAIM_LEASE_MS}; unlink `lockPath`; drop the claim.
 *
 * Between 2 and 4 no other reclaimer may take `lockPath` away (each needs the claim), and a file
 * put there by anyone else (an exclusive create after a release, a pidfile renamed into place)
 * has another identity for as long as the claim pins the judged inode.
 *
 * Limits, stated rather than hidden. A path cannot be unlinked on condition of what it names, so
 * each of these is the gap between the last check in 4 and the unlink that follows it:
 * - A reclaimer that dies between 2 and 4 leaves its claim behind. While the lockfile is still the
 *   claimed one that would block every later reclaim, so a claim older than
 *   {@link ABANDONED_RECLAIM_CLAIM_MS} is dropped. A reclaimer stopped for that long gives up by
 *   its lease, unless it was stopped after reading the clock in 4 and before the unlink.
 *   Dropping a claim is itself a judge-then-unlink (reachable only after such a death or stop).
 * - The protocol binds reclaimers. A LIVE holder that is being reclaimed (`maxAgeMs`, a stale
 *   daemon heartbeat) may release, and a new holder take the lock, inside that same gap.
 * - A claim is aged against this machine's clock; on a mount whose clock differs by more than
 *   {@link ABANDONED_RECLAIM_CLAIM_MS} every claim reads as abandoned and reclaim is unguarded.
 * - Where hard links are not available (FAT/exFAT, some network mounts) the old unconditional
 *   unlink is used: the alternative is a crashed holder's lock nobody can remove.
 */
export function removeLockFileIfStale(lockPath: string, isStale: (path: string, mtimeMs: number) => boolean): StaleLockRemoval {
  let judged: BigIntStats;
  try {
    judged = statSync(lockPath, { bigint: true });
  } catch {
    // Vanished between EEXIST and stat: the holder released, so there is nothing to reclaim and
    // the caller simply retries the exclusive create. Unlinking here would remove the lockfile
    // of whichever process created one in the meantime (its owner token may not be written yet,
    // so it would not even read as live) and admit a second holder beside it.
    return "gone";
  }
  if (!isStale(lockPath, Number(judged.mtimeMs))) return "live";
  const claimPath = staleLockClaimPath(lockPath, judged);
  const claimedAtMs = Date.now();
  try {
    linkSync(lockPath, claimPath);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return "gone";
    if (hasErrorCode(error, "EEXIST")) {
      dropAbandonedClaim(claimPath);
      return "busy";
    }
    // No hard links here (or not on this file): fall back to the unconditional unlink. Only
    // report clearance when the path was actually removed; an access/type error must leave the
    // waiter treating the path as held instead of admitting a second writer beside it.
    try {
      unlinkSync(lockPath);
      return "removed";
    } catch (unlinkError) {
      return hasErrorCode(unlinkError, "ENOENT") ? "gone" : "live";
    }
  }
  // Whether the claim at `claimPath` can still be taken for this reclaimer's own: it was there
  // when last looked at, and it is inside the time other reclaimers honour it for.
  let claimSeen = false;
  const leaseHeld = (): boolean => {
    const heldMs = Date.now() - claimedAtMs;
    return heldMs >= 0 && heldMs < RECLAIM_CLAIM_LEASE_MS;
  };
  let removed = false;
  try {
    const claimed = statSync(claimPath, { bigint: true });
    claimSeen = true;
    if (sameFile(claimed, judged) && isStale(claimPath, Number(claimed.mtimeMs))) {
      // The judgement above reads a file and probes a pid, so everything that can take time is
      // behind us. Whatever it allowed to happen meanwhile is looked for now, immediately before
      // the unlink: the claim must still be there, the path must still name the judged file (the
      // claim keeps that inode alive, so no file created meanwhile can share its identity), and
      // the claim must still be inside its lease. The clock is read last.
      claimSeen = false;
      const claimNow = statSync(claimPath, { bigint: true });
      claimSeen = true;
      const current = statSync(lockPath, { bigint: true });
      if (sameFile(claimNow, judged) && sameFile(current, judged) && leaseHeld()) {
        unlinkSync(lockPath);
        removed = true;
      }
    }
  } catch {
    // The lockfile or the claim changed under us: nothing was proven stale, so nothing is removed.
  }
  // A claim that was dropped, or held past its lease, may by now be another reclaimer's (it has
  // the same name and the same inode), so it is left to the abandoned-claim rule, not unlinked.
  const overtaken = !claimSeen || !leaseHeld();
  if (!overtaken) {
    try { unlinkSync(claimPath); } catch { /* Dropped as abandoned by another reclaimer. */ }
  }
  if (removed) return "removed";
  return overtaken ? "busy" : "live";
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function dropAbandonedClaim(claimPath: string): void {
  try {
    // ctime, not mtime: the claim shares the lockfile's inode, whose mtime is the (old) lock time,
    // while making the link is what last changed the inode.
    // The distance either way: a claim dated in the future (the clock was set back after its
    // owner died) would otherwise never age, and the stale lock under it would never be removed.
    if (Math.abs(Date.now() - statSync(claimPath).ctimeMs) > ABANDONED_RECLAIM_CLAIM_MS) unlinkSync(claimPath);
  } catch {
    // Already dropped by its owner or another reclaimer.
  }
}

/** Reclaim the lockfile if its holder is older than `staleMs` and is not a live process. */
function reclaimIfStale(lockPath: string, staleMs: number, maxAgeMs?: number): StaleLockRemoval {
  return removeLockFileIfStale(lockPath, (path, mtimeMs) => {
    const ageMs = Date.now() - mtimeMs;
    if (ageMs <= staleMs) return false;
    const pid = ownerPid(path);
    const beyondMaxAge = maxAgeMs !== undefined && ageMs > maxAgeMs;
    return !(pid && pidIsLive(pid) && !beyondMaxAge);
  });
}

/**
 * Run `operation` while holding an exclusive lock on `targetPath`, blocking (with
 * a bounded busy-wait) until the lock is acquired. Throws on timeout. Synchronous
 * so the hook hot path can append to the outbox without an event-loop turn.
 */
export function withPathLock<T>(targetPath: string, operation: () => T, options: PathLockOptions = {}): T {
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs)) {
    throw new TypeError(`Invalid timeoutMs: ${timeoutMs}`);
  }
  mkdirSync(dirname(targetPath), { recursive: true });
  const lockPath = `${targetPath}.lock`;
  const startedAt = Date.now();
  // Whether the exclusive create that just failed was the retry granted by a reported clearance.
  let retriedAfterClearance = false;
  for (;;) {
    let fd: number;
    // Only acquiring the sentinel can mean lock contention. Callback failures (including
    // EEXIST from an application write) must propagate without replaying the operation.
    try {
      fd = openSync(lockPath, "wx");
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) throw error;
      const removal = reclaimIfStale(lockPath, staleMs, options.maxAgeMs);
      // A reported clearance earns one immediate retry of the create, whatever the clock says: the
      // waiter that removed a crashed holder's lockfile just past its deadline still takes the lock.
      // It earns only one. "removed" and "gone" say what the removal saw, not that the path is free:
      // a dangling symlink reads as gone on every pass. (A directory or an undeletable file is
      // reported live and waited on directly.) A second clearance in a row is therefore waited on
      // like a held lock, so the loop sleeps and gives up at the timeout instead of spinning on
      // the create.
      if ((removal === "removed" || removal === "gone") && !retriedAfterClearance) {
        retriedAfterClearance = true;
        continue;
      }
      retriedAfterClearance = false;
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`Timed out waiting for lock: ${lockPath}`);
      }
      sleepSync(25);
      continue;
    }
    const owner = newLockOwner();
    const lock = new OwnedLock(lockPath, owner, options.onLost);
    try {
      writeLockOwner(fd, owner);
      return operation();
    } finally {
      try { closeSync(fd); }
      finally { lock.release(); }
    }
  }
}

/**
 * Single-flight variant for the async background sync tick: acquire the lock once
 * (reclaiming a stale holder), run the async `operation`, and release. Returns
 * `undefined` WITHOUT running `operation` when the lock is already held by a live
 * holder — so a hook that spawns a tick while one is already draining simply
 * no-ops instead of piling up redundant Supabase round-trips.
 */
export async function tryWithPathLockAsync<T>(
  targetPath: string,
  operation: (lease: PathLockLease) => Promise<T>,
  options: PathLockOptions = {}
): Promise<T | undefined> {
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  mkdirSync(dirname(targetPath), { recursive: true });
  const lockPath = `${targetPath}.lock`;
  let fd: number;
  try {
    fd = openSync(lockPath, "wx");
  } catch (error) {
    if (!hasErrorCode(error, "EEXIST")) throw error;
    const removal = reclaimIfStale(lockPath, staleMs, options.maxAgeMs);
    if (removal !== "removed" && removal !== "gone") return undefined; // live holder, or its reclaim is another tick's — single-flight skip
    try {
      fd = openSync(lockPath, "wx");
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) throw error;
      return undefined; // lost the reclaim race to another tick
    }
  }
  const owner = newLockOwner();
  const lock = new OwnedLock(lockPath, owner, options.onLost);
  try {
    writeLockOwner(fd, owner);
    return await operation(lock);
  } finally {
    closeSync(fd);
    lock.release(); // ownership-checked: never deletes a holder that reclaimed us
  }
}

// ---------------------------------------------------------------------------------------------
// Durability primitives. They live in this node-only leaf (already linked wherever the mirror,
// the migration or the JSONL store load) so the one platform rule for directory fsync is shared
// by the mirror, the JSONL -> SQLite migration and the embedding cache without adding a module
// to the hook/CLI eager import graphs.
// ---------------------------------------------------------------------------------------------

/**
 * Whether a directory handle can be fsynced on this platform. NTFS rejects it with EPERM (the
 * rename that precedes the call is journaled there), so on win32 the directory step is skipped;
 * without this the warm-mirror snapshot could never be published on Windows.
 */
export function directoryFsyncSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32";
}

/**
 * Fsync a directory so a preceding create/rename inside it is durable. Skipped only where
 * {@link directoryFsyncSupported} says the platform cannot do it. Everywhere else it is strict:
 * `openSync` sits outside the `try`, and no errno (EPERM included) is tolerated, so a real
 * denial or I/O fault surfaces instead of silently dropping the durability step.
 */
export function fsyncDirectory(path: string, platform: NodeJS.Platform = process.platform): void {
  if (!directoryFsyncSupported(platform)) return;
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Open flag for fsyncing an existing regular file. Windows flushes through FlushFileBuffers,
 * which needs write access on the handle, so a read-only descriptor fails there with EPERM.
 * POSIX keeps the read-only open it has always used.
 */
export function fileFsyncOpenFlag(platform: NodeJS.Platform = process.platform): "r" | "r+" {
  return platform === "win32" ? "r+" : "r";
}
