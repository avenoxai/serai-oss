import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ABANDONED_RECLAIM_CLAIM_MS,
  RECLAIM_CLAIM_LEASE_MS,
  removeLockFileIfStale,
  staleLockClaimPath,
  tryWithPathLockAsync,
  withPathLock
} from "../src/store/file-lock.js";
import { acquireDaemonLock, readDaemonPidRecord } from "../src/store/sync-daemon.js";

// Judging a lockfile stale and unlinking its path are two steps. A second waiter that judged the
// same crashed holder used to unlink whatever was at the path by then: the lock the first waiter
// had just re-created. These tests replay that interleaving deterministically, by letting the
// "other reclaimer" act at the exact moment this one probes the dead holder's pid.

const HOUR_MS = 3_600_000;
// Never a real process: the probe for it is answered by the spy below.
const DEAD_PID = 987_654_321;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-file-lock-reclaim-"));
});

afterEach(() => {
  vi.doUnmock("node:fs");
  vi.resetModules();
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function plantLock(lockPath: string, pid: number, ageMs: number, nonce = "planted"): void {
  writeFileSync(lockPath, `${JSON.stringify({ pid, createdAt: new Date(Date.now() - ageMs).toISOString(), nonce })}\n`);
  const at = new Date(Date.now() - ageMs);
  utimesSync(lockPath, at, at);
}

function noSuchProcess(): Error {
  return Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
}

/**
 * Answer the liveness probe for the dead holder with "no such process", running `meanwhile` the
 * first time it is asked: the instant between this reclaimer's judgement and its removal.
 */
function whenDeadHolderIsProbed(meanwhile: () => void): { probes: () => number } {
  const realKill = process.kill.bind(process);
  let probes = 0;
  vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
    if (pid !== DEAD_PID) return realKill(pid, signal);
    probes += 1;
    if (probes === 1) meanwhile();
    throw noSuchProcess();
  }) as typeof process.kill);
  return { probes: () => probes };
}

function claimFiles(): string[] {
  return readdirSync(root).filter((name) => name.includes(".reclaim-"));
}

describe("two reclaimers of one crashed holder", () => {
  const target = () => join(root, "guarded");
  const lockPath = () => `${target()}.lock`;

  /** The other reclaimer wins: it removes the dead holder's lockfile and takes the lock itself. */
  const otherReclaimerTakesTheLock = (): void => {
    unlinkSync(lockPath());
    plantLock(lockPath(), process.pid, 0, "winner");
  };

  it("the single-flight variant leaves the winner's live lock in place and does not run", async () => {
    plantLock(lockPath(), DEAD_PID, 2 * HOUR_MS);
    const probe = whenDeadHolderIsProbed(otherReclaimerTakesTheLock);
    let ran = false;

    const outcome = await tryWithPathLockAsync(target(), async () => { ran = true; return "ran"; });

    expect(probe.probes()).toBeGreaterThan(0);
    expect(outcome).toBeUndefined();
    expect(ran).toBe(false);
    expect(JSON.parse(readFileSync(lockPath(), "utf8")).nonce).toBe("winner");
    expect(claimFiles()).toEqual([]);
  });

  it("the blocking variant waits behind the winner instead of walking in beside it", () => {
    plantLock(lockPath(), DEAD_PID, 2 * HOUR_MS);
    whenDeadHolderIsProbed(otherReclaimerTakesTheLock);
    let ran = false;

    expect(() => withPathLock(target(), () => { ran = true; }, { timeoutMs: 150 })).toThrow(/^Timed out waiting for lock: /);

    expect(ran).toBe(false);
    expect(JSON.parse(readFileSync(lockPath(), "utf8")).nonce).toBe("winner");
    expect(claimFiles()).toEqual([]);
  });

  it("still reclaims a crashed holder nobody else is reclaiming, and leaves no claim behind", () => {
    plantLock(lockPath(), DEAD_PID, 2 * HOUR_MS);
    whenDeadHolderIsProbed(() => undefined);

    expect(withPathLock(target(), () => "ran", { timeoutMs: 500 })).toBe("ran");

    expect(existsSync(lockPath())).toBe(false);
    expect(claimFiles()).toEqual([]);
  });

  it("the daemon pidfile is not taken from the acquirer that reclaimed it first", () => {
    const pidPath = join(root, "daemon.pid");
    const now = new Date();
    const dead = { pid: DEAD_PID, startedAt: "2026-01-01T00:00:00.000Z", heartbeatAt: "2026-01-01T00:00:00.000Z" };
    const winner = { pid: process.pid, startedAt: now.toISOString(), heartbeatAt: now.toISOString() };
    writeFileSync(pidPath, JSON.stringify(dead));
    whenDeadHolderIsProbed(() => {
      unlinkSync(pidPath);
      writeFileSync(pidPath, JSON.stringify(winner));
    });

    expect(acquireDaemonLock(pidPath, now)).toBeUndefined();

    expect(readDaemonPidRecord(pidPath)).toMatchObject({ pid: process.pid, startedAt: winner.startedAt });
    expect(claimFiles()).toEqual([]);
  });

  it("the daemon pidfile of a dead holder is still reclaimed when nobody else is on it", () => {
    const pidPath = join(root, "daemon.pid");
    const now = new Date();
    writeFileSync(pidPath, JSON.stringify({ pid: DEAD_PID, startedAt: "2026-01-01T00:00:00.000Z", heartbeatAt: "2026-01-01T00:00:00.000Z" }));
    whenDeadHolderIsProbed(() => undefined);

    const handle = acquireDaemonLock(pidPath, now);

    expect(handle).toMatchObject({ pid: process.pid, startedAt: now.toISOString() });
    expect(readDaemonPidRecord(pidPath)).toMatchObject({ pid: process.pid, startedAt: now.toISOString() });
    expect(claimFiles()).toEqual([]);
  });
});

describe("removeLockFileIfStale", () => {
  const lockPath = () => join(root, "thing.lock");
  const always = (): boolean => true;
  const never = (): boolean => false;

  it("reports a missing lockfile as gone without consulting the judge", () => {
    let judged = 0;
    expect(removeLockFileIfStale(lockPath(), () => { judged += 1; return true; })).toBe("gone");
    expect(judged).toBe(0);
  });

  it("leaves a lockfile the judge calls live, and makes no claim on it", () => {
    writeFileSync(lockPath(), "held");
    expect(removeLockFileIfStale(lockPath(), never)).toBe("live");
    expect(readFileSync(lockPath(), "utf8")).toBe("held");
    expect(claimFiles()).toEqual([]);
  });

  it("removes a stale lockfile, judging it once by its path and once through the claim", () => {
    writeFileSync(lockPath(), "stale");
    const mtimeMs = statSync(lockPath()).mtimeMs;
    const seen: Array<{ path: string; mtimeMs: number; body: string }> = [];

    const outcome = removeLockFileIfStale(lockPath(), (path, at) => {
      seen.push({ path, mtimeMs: at, body: readFileSync(path, "utf8") });
      return true;
    });

    expect(outcome).toBe("removed");
    expect(existsSync(lockPath())).toBe(false);
    expect(claimFiles()).toEqual([]);
    expect(seen.map((entry) => entry.body)).toEqual(["stale", "stale"]);
    expect(seen[0]!.path).toBe(lockPath());
    expect(seen[1]!.path).toMatch(/thing\.lock\.reclaim-\d+-\d+$/);
    for (const entry of seen) expect(Math.abs(entry.mtimeMs - mtimeMs)).toBeLessThan(1);
  });

  it("backs off while another reclaimer holds the claim on the same file", () => {
    writeFileSync(lockPath(), "stale");
    const claimPath = staleLockClaimPath(lockPath(), statSync(lockPath(), { bigint: true }));
    linkSync(lockPath(), claimPath);

    expect(removeLockFileIfStale(lockPath(), always)).toBe("busy");

    expect(readFileSync(lockPath(), "utf8")).toBe("stale");
    expect(existsSync(claimPath)).toBe(true);
  });

  it("drops a claim its reclaimer died holding, so a stale lock cannot wedge every later waiter", () => {
    writeFileSync(lockPath(), "stale");
    const claimPath = staleLockClaimPath(lockPath(), statSync(lockPath(), { bigint: true }));
    linkSync(lockPath(), claimPath);
    vi.useFakeTimers({ toFake: ["Date"] });

    vi.setSystemTime(Date.now() + ABANDONED_RECLAIM_CLAIM_MS - 500);
    expect(removeLockFileIfStale(lockPath(), always)).toBe("busy");
    expect(existsSync(claimPath)).toBe(true);

    vi.setSystemTime(Date.now() + 5_000);
    expect(removeLockFileIfStale(lockPath(), always)).toBe("busy");
    expect(existsSync(claimPath)).toBe(false);
    expect(readFileSync(lockPath(), "utf8")).toBe("stale");

    expect(removeLockFileIfStale(lockPath(), always)).toBe("removed");
    expect(existsSync(lockPath())).toBe(false);
    expect(claimFiles()).toEqual([]);
  });

  it("does not remove a lock that replaced the judged file, whatever inode number it was handed", () => {
    writeFileSync(lockPath(), "stale");
    let judgements = 0;

    const outcome = removeLockFileIfStale(lockPath(), (path) => {
      judgements += 1;
      if (judgements === 1) {
        // The holder's lock is replaced between the judgement and the claim.
        unlinkSync(lockPath());
        writeFileSync(lockPath(), "live");
        return true;
      }
      return readFileSync(path, "utf8") !== "live";
    });

    expect(outcome).toBe("live");
    expect(readFileSync(lockPath(), "utf8")).toBe("live");
    expect(claimFiles()).toEqual([]);
  });

  it("does not remove a lock that turned live between the judgement and the claim (a refreshed lease)", () => {
    writeFileSync(lockPath(), "stale");
    let judgements = 0;

    expect(removeLockFileIfStale(lockPath(), () => { judgements += 1; return judgements === 1; })).toBe("live");

    expect(judgements).toBe(2);
    expect(readFileSync(lockPath(), "utf8")).toBe("stale");
    expect(claimFiles()).toEqual([]);
  });

  it("reports gone when the lockfile vanishes between the judgement and the claim", () => {
    writeFileSync(lockPath(), "stale");
    expect(removeLockFileIfStale(lockPath(), () => { unlinkSync(lockPath()); return true; })).toBe("gone");
    expect(claimFiles()).toEqual([]);
  });

  it("does not report clearance when the fallback unlink cannot remove the path", () => {
    // Directories cannot be hard-linked, so this exercises the no-hard-link fallback. They also
    // cannot be removed with unlinkSync, which must leave the waiter treating the path as held.
    mkdirSync(lockPath());

    expect(removeLockFileIfStale(lockPath(), always)).toBe("live");
    expect(existsSync(lockPath())).toBe(true);
  });

  // The second judgement reads the claim and probes a pid: the slowest step of a reclaim. A live
  // holder reclaimed past its maximum age may release during it and a new holder may take the
  // lock. The path's identity therefore has to be checked AFTER that judgement, not before it.
  it("does not remove a lock that replaced the judged file while it was being judged through the claim", () => {
    writeFileSync(lockPath(), "stale");
    let judgements = 0;

    const outcome = removeLockFileIfStale(lockPath(), () => {
      judgements += 1;
      if (judgements === 2) {
        unlinkSync(lockPath());
        writeFileSync(lockPath(), "live");
      }
      return true;
    });

    expect(judgements).toBe(2);
    expect(outcome).toBe("live");
    expect(readFileSync(lockPath(), "utf8")).toBe("live");
    expect(claimFiles()).toEqual([]);
  });
});

// A reclaimer can be stopped for longer than its claim lives (a suspended laptop, a long pause)
// between making the claim and unlinking the lock. Another reclaimer then drops the claim as
// abandoned and takes the lock; the first one must not unlink that live lock when it resumes.
describe("a reclaimer overtaken while it held its claim", () => {
  const lockPath = () => join(root, "thing.lock");
  const always = (): boolean => true;

  it("leaves the lock of the reclaimer that dropped its claim and took the lock meanwhile", () => {
    writeFileSync(lockPath(), "stale");
    const claimPath = staleLockClaimPath(lockPath(), statSync(lockPath(), { bigint: true }));
    vi.useFakeTimers({ toFake: ["Date"] });
    let judgements = 0;

    const outcome = removeLockFileIfStale(lockPath(), () => {
      judgements += 1;
      if (judgements === 2) {
        vi.setSystemTime(Date.now() + ABANDONED_RECLAIM_CLAIM_MS + 3_000);
        // The other reclaimer: drops the abandoned claim, reclaims, and holds the lock.
        unlinkSync(claimPath);
        unlinkSync(lockPath());
        writeFileSync(lockPath(), "live");
      }
      return true;
    });

    expect(judgements).toBe(2);
    expect(outcome).not.toBe("removed");
    expect(readFileSync(lockPath(), "utf8")).toBe("live");
    expect(claimFiles()).toEqual([]);
  });

  it("gives up the removal, and the claim, once it has outlived the time a claim is honoured", () => {
    writeFileSync(lockPath(), "stale");
    const claimPath = staleLockClaimPath(lockPath(), statSync(lockPath(), { bigint: true }));
    vi.useFakeTimers({ toFake: ["Date"] });
    let judgements = 0;

    // Nothing on disk tells this reclaimer's claim from the claim of one that dropped it and
    // made its own on the same file, so elapsed time is the only evidence it has.
    const outcome = removeLockFileIfStale(lockPath(), () => {
      judgements += 1;
      if (judgements === 2) vi.setSystemTime(Date.now() + RECLAIM_CLAIM_LEASE_MS);
      return true;
    });

    expect(outcome).toBe("busy");
    expect(readFileSync(lockPath(), "utf8")).toBe("stale");
    // The claim may be the other reclaimer's by now: it is left for the abandoned-claim rule.
    expect(existsSync(claimPath)).toBe(true);

    // Liveness: the stale lock is still reclaimed once the leftover claim has aged out.
    vi.setSystemTime(Date.now() + ABANDONED_RECLAIM_CLAIM_MS + 3_000);
    expect(removeLockFileIfStale(lockPath(), always)).toBe("busy");
    expect(existsSync(claimPath)).toBe(false);
    expect(removeLockFileIfStale(lockPath(), always)).toBe("removed");
    expect(existsSync(lockPath())).toBe(false);
    expect(claimFiles()).toEqual([]);
  });

  it("still removes the lock when the second judgement took less than the honoured time", () => {
    writeFileSync(lockPath(), "stale");
    vi.useFakeTimers({ toFake: ["Date"] });
    let judgements = 0;

    const outcome = removeLockFileIfStale(lockPath(), () => {
      judgements += 1;
      if (judgements === 2) vi.setSystemTime(Date.now() + RECLAIM_CLAIM_LEASE_MS - 1);
      return true;
    });

    expect(outcome).toBe("removed");
    expect(existsSync(lockPath())).toBe(false);
    expect(claimFiles()).toEqual([]);
  });

  it("honours a claim for strictly less time than it takes to be called abandoned", () => {
    expect(RECLAIM_CLAIM_LEASE_MS).toBeGreaterThan(0);
    expect(RECLAIM_CLAIM_LEASE_MS).toBeLessThan(ABANDONED_RECLAIM_CLAIM_MS);
  });

  it("gives up when the clock went backwards under the claim", () => {
    writeFileSync(lockPath(), "stale");
    vi.useFakeTimers({ toFake: ["Date"] });
    let judgements = 0;

    const outcome = removeLockFileIfStale(lockPath(), () => {
      judgements += 1;
      if (judgements === 2) vi.setSystemTime(Date.now() - 60_000);
      return true;
    });

    expect(outcome).toBe("busy");
    expect(readFileSync(lockPath(), "utf8")).toBe("stale");
  });
});

// A claim is aged against this machine's clock. If that clock is set back after a reclaimer died
// holding a claim, the claim is dated in the future and would never age: the stale lock under it
// would wedge every waiter until the clock caught up.
describe("a dead reclaimer's claim dated in the future", () => {
  const lockPath = () => join(root, "thing.lock");
  const always = (): boolean => true;

  it("is dropped as abandoned instead of blocking the reclaim until the clock catches up", () => {
    writeFileSync(lockPath(), "stale");
    const claimPath = staleLockClaimPath(lockPath(), statSync(lockPath(), { bigint: true }));
    linkSync(lockPath(), claimPath);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() - HOUR_MS);

    expect(removeLockFileIfStale(lockPath(), always)).toBe("busy");
    expect(existsSync(claimPath)).toBe(false);
    expect(removeLockFileIfStale(lockPath(), always)).toBe("removed");
    expect(claimFiles()).toEqual([]);
  });

  it("keeps a claim dated only slightly in the future (clock granularity, a small step)", () => {
    writeFileSync(lockPath(), "stale");
    const claimPath = staleLockClaimPath(lockPath(), statSync(lockPath(), { bigint: true }));
    linkSync(lockPath(), claimPath);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() - ABANDONED_RECLAIM_CLAIM_MS + 500);

    expect(removeLockFileIfStale(lockPath(), always)).toBe("busy");
    expect(existsSync(claimPath)).toBe(true);
  });
});

// Without hard links there is no claim to make, and the alternative to the old unconditional
// unlink is a crashed holder's lock that nobody can ever remove.
describe("where the filesystem has no hard links", () => {
  const lockPath = () => join(root, "thing.lock");

  /** The lock module as it behaves where `link` fails with `code`: the only way to stand on such a filesystem here. */
  async function lockModuleWhereLinkFailsWith(code: string): Promise<typeof import("../src/store/file-lock.js")> {
    vi.resetModules();
    vi.doMock("node:fs", async (importOriginal) => ({
      ...(await importOriginal<typeof import("node:fs")>()),
      linkSync: (): void => { throw Object.assign(new Error(`${code}: link`), { code }); }
    }));
    return import("../src/store/file-lock.js");
  }

  it.each(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"])("removes a stale lockfile unconditionally when link fails with %s", async (code) => {
    const lock = await lockModuleWhereLinkFailsWith(code);
    writeFileSync(lockPath(), "stale");
    let judgements = 0;

    expect(lock.removeLockFileIfStale(lockPath(), () => { judgements += 1; return true; })).toBe("removed");

    expect(judgements).toBe(1);
    expect(existsSync(lockPath())).toBe(false);
    expect(claimFiles()).toEqual([]);
  });

  // The fallback reports what its one unlink did. A lockfile that is still there is held as far as
  // a waiter can tell, and one that vanished first was released by its holder, not removed here.
  async function lockModuleWhereLinkAndUnlinkFailWith(unlinkCode: string): Promise<typeof import("../src/store/file-lock.js")> {
    vi.resetModules();
    vi.doMock("node:fs", async (importOriginal) => ({
      ...(await importOriginal<typeof import("node:fs")>()),
      linkSync: (): void => { throw Object.assign(new Error("ENOTSUP: link"), { code: "ENOTSUP" }); },
      unlinkSync: (): void => { throw Object.assign(new Error(`${unlinkCode}: unlink`), { code: unlinkCode }); }
    }));
    return import("../src/store/file-lock.js");
  }

  it.each(["EPERM", "EACCES", "EBUSY", "EISDIR"])("reports a stale lockfile it could not unlink (%s) as live, and leaves it", async (code) => {
    const lock = await lockModuleWhereLinkAndUnlinkFailWith(code);
    writeFileSync(lockPath(), "stale");
    let judgements = 0;

    expect(lock.removeLockFileIfStale(lockPath(), () => { judgements += 1; return true; })).toBe("live");

    expect(judgements).toBe(1);
    expect(readFileSync(lockPath(), "utf8")).toBe("stale");
    expect(claimFiles()).toEqual([]);
  });

  it("reports a stale lockfile that vanished before the fallback unlink as gone", async () => {
    const lock = await lockModuleWhereLinkAndUnlinkFailWith("ENOENT");
    writeFileSync(lockPath(), "stale");

    expect(lock.removeLockFileIfStale(lockPath(), () => true)).toBe("gone");
    expect(claimFiles()).toEqual([]);
  });

  it("the single-flight lock skips, without running, when the stale lockfile cannot be unlinked", async () => {
    const lock = await lockModuleWhereLinkAndUnlinkFailWith("EPERM");
    const target = join(root, "guarded");
    plantLock(`${target}.lock`, DEAD_PID, 2 * HOUR_MS);
    whenDeadHolderIsProbed(() => undefined);
    let ran = false;

    await expect(lock.tryWithPathLockAsync(target, async () => { ran = true; })).resolves.toBeUndefined();

    expect(ran).toBe(false);
    expect(JSON.parse(readFileSync(`${target}.lock`, "utf8")).nonce).toBe("planted");
  });

  it("still never touches a lockfile the judge calls live", async () => {
    const lock = await lockModuleWhereLinkFailsWith("EPERM");
    writeFileSync(lockPath(), "held");
    expect(lock.removeLockFileIfStale(lockPath(), () => false)).toBe("live");
    expect(readFileSync(lockPath(), "utf8")).toBe("held");
  });

  it("the blocking lock still takes over a crashed holder, and reports a vanished lockfile as gone", async () => {
    const lock = await lockModuleWhereLinkFailsWith("ENOTSUP");
    const target = join(root, "guarded");
    plantLock(`${target}.lock`, DEAD_PID, 2 * HOUR_MS);
    const probe = whenDeadHolderIsProbed(() => undefined);

    expect(lock.withPathLock(target, () => "ran", { timeoutMs: 500 })).toBe("ran");

    // One probe: no claim could be made, so there was no second judgement through one.
    expect(probe.probes()).toBe(1);
    expect(existsSync(`${target}.lock`)).toBe(false);
    expect(lock.removeLockFileIfStale(`${target}.lock`, () => true)).toBe("gone");
    expect(claimFiles()).toEqual([]);
  });
});

// "removed" and "gone" report what one removal attempt saw, not that the lock path is free. Where
// the path cannot be cleared, the waiter must treat it as held and continue to honour its timeout.
describe("a lock path that cannot be cleared", () => {
  const target = () => join(root, "guarded");
  const lockPath = () => `${target()}.lock`;
  const TIMEOUT = /^Timed out waiting for lock: .*guarded\.lock$/;

  function expectTimesOut(lock: Pick<typeof import("../src/store/file-lock.js"), "withPathLock">, options: { staleMs?: number } = {}): void {
    let ran = false;
    const startedAt = Date.now();
    expect(() => lock.withPathLock(target(), () => { ran = true; }, { timeoutMs: 120, ...options })).toThrow(TIMEOUT);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(120);
    expect(ran).toBe(false);
  }

  it("times out on a directory planted at the lock path, and leaves it there", () => {
    mkdirSync(lockPath());
    const old = new Date(Date.now() - 2 * HOUR_MS);
    utimesSync(lockPath(), old, old);
    // The stale directory cannot be hard-linked or unlinked, so it must not be reported as clear.
    expect(removeLockFileIfStale(lockPath(), () => true)).toBe("live");

    expectTimesOut({ withPathLock });

    expect(lstatSync(lockPath()).isDirectory()).toBe(true);
    expect(claimFiles()).toEqual([]);
  });

  it("times out on a young directory at the lock path as it always did", () => {
    mkdirSync(lockPath());

    expectTimesOut({ withPathLock });

    expect(lstatSync(lockPath()).isDirectory()).toBe(true);
  });

  it("times out on a dangling symlink at the lock path, and neither follows nor removes it", () => {
    const missing = join(root, "nowhere");
    symlinkSync(missing, lockPath());
    // The spin this guards against: there is no file behind the link to judge, so it reads as gone.
    expect(removeLockFileIfStale(lockPath(), () => true)).toBe("gone");

    expectTimesOut({ withPathLock });

    expect(lstatSync(lockPath()).isSymbolicLink()).toBe(true);
    expect(existsSync(missing)).toBe(false);
    expect(claimFiles()).toEqual([]);
  });

  it("times out on a stale lockfile that can be neither claimed nor unlinked", async () => {
    vi.resetModules();
    vi.doMock("node:fs", async (importOriginal) => ({
      ...(await importOriginal<typeof import("node:fs")>()),
      linkSync: (): void => { throw Object.assign(new Error("EPERM: link"), { code: "EPERM" }); },
      unlinkSync: (): void => { throw Object.assign(new Error("EPERM: unlink"), { code: "EPERM" }); }
    }));
    const lock = await import("../src/store/file-lock.js");
    plantLock(lockPath(), DEAD_PID, 2 * HOUR_MS);
    whenDeadHolderIsProbed(() => undefined);

    expectTimesOut(lock);

    expect(JSON.parse(readFileSync(lockPath(), "utf8")).nonce).toBe("planted");
  });

  it("still takes a crashed holder's lock on the retry its removal earns, even past the deadline", () => {
    plantLock(lockPath(), DEAD_PID, 2 * HOUR_MS);
    whenDeadHolderIsProbed(() => undefined);

    // A negative timeout has always already expired: only the retry after the removal can acquire.
    expect(withPathLock(target(), () => "ran", { timeoutMs: -1 })).toBe("ran");

    expect(existsSync(lockPath())).toBe(false);
    expect(claimFiles()).toEqual([]);
  });

  it("throws immediately on non-finite timeoutMs in withPathLock", () => {
    expect(() => withPathLock(target(), () => "ran", { timeoutMs: NaN })).toThrow(/Invalid timeoutMs/);
  });

  it("an uncontended acquire and release makes exactly the calls it always made", async () => {
    const calls: string[] = [];
    vi.resetModules();
    vi.doMock("node:fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs")>();
      const recorded: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(actual)) {
        recorded[name] = typeof value === "function" && name.endsWith("Sync")
          ? (...args: unknown[]) => { calls.push(name); return (value as (...inner: unknown[]) => unknown)(...args); }
          : value;
      }
      return recorded;
    });
    const lock = await import("../src/store/file-lock.js");

    expect(lock.withPathLock(target(), () => { calls.push("operation"); return "ran"; })).toBe("ran");

    expect(calls).toEqual(["mkdirSync", "openSync", "writeFileSync", "operation", "closeSync", "readFileSync", "unlinkSync"]);
    expect(existsSync(lockPath())).toBe(false);
  });
});
