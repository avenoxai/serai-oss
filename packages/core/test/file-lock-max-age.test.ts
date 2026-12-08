import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tryWithPathLockAsync, withPathLock } from "../src/store/file-lock.js";

// Review L2: a crashed holder whose pid was later reused by an unrelated LIVE process used to wedge
// the lock forever (the liveness probe says "alive"). maxAgeMs bounds that; without it the old,
// absolute pid-liveness rule is unchanged for every existing caller.

let root: string;
const HOUR_MS = 3_600_000;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-file-lock-age-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function plantLock(target: string, pid: number, ageMs: number): string {
  const lockPath = `${target}.lock`;
  writeFileSync(lockPath, `${JSON.stringify({ pid, createdAt: new Date(Date.now() - ageMs).toISOString() })}\n`);
  const at = new Date(Date.now() - ageMs);
  utimesSync(lockPath, at, at);
  return lockPath;
}

describe("path lock max age", () => {
  const target = () => join(root, "sync");

  it("keeps skipping a live-pid holder when no max age is set (unchanged default)", async () => {
    plantLock(target(), process.pid, 2 * HOUR_MS);
    expect(await tryWithPathLockAsync(target(), async () => "ran")).toBeUndefined();
  });

  it("keeps skipping a live-pid holder younger than the max age", async () => {
    plantLock(target(), process.pid, 30 * 60_000);
    expect(await tryWithPathLockAsync(target(), async () => "ran", { maxAgeMs: HOUR_MS })).toBeUndefined();
  });

  it("reclaims a live-pid holder older than the max age (pid reuse after a crash)", async () => {
    const lockPath = plantLock(target(), process.pid, 2 * HOUR_MS);
    expect(await tryWithPathLockAsync(target(), async () => "ran", { maxAgeMs: HOUR_MS })).toBe("ran");
    expect(existsSync(lockPath)).toBe(false);
  });

  it("applies the max age to the blocking variant too", () => {
    plantLock(target(), process.pid, 2 * HOUR_MS);
    expect(withPathLock(target(), () => "ran", { maxAgeMs: HOUR_MS, timeoutMs: 200 })).toBe("ran");
    plantLock(target(), process.pid, 2 * HOUR_MS);
    expect(() => withPathLock(target(), () => "ran", { timeoutMs: 100 })).toThrow(/Timed out waiting for lock/);
  });
});


// Review R2-2: after a max-age reclaim, the ORIGINAL holder's release used to unlink the NEW
// holder's lockfile, admitting a third writer. Release and refresh are now ownership-checked.
describe("ownership-checked release and refresh", () => {
  const target = () => join(root, "sync");
  const lockPath = () => `${target()}.lock`;
  const age = (ms: number) => {
    const at = new Date(Date.now() - ms);
    utimesSync(lockPath(), at, at);
  };

  it("a reclaimed holder's release leaves the new holder's lock in place, so no third writer gets in", async () => {
    const inside = new Set<string>();
    let maxConcurrent = 0;
    const enter = (name: string) => { inside.add(name); maxConcurrent = Math.max(maxConcurrent, inside.size); };
    const lostReports: string[] = [];
    let releaseA!: () => void;
    const aDone = tryWithPathLockAsync(target(), async (lease) => {
      enter("A");
      await new Promise<void>((resolve) => { releaseA = resolve; });
      inside.delete("A");
      return lease.lost;
    }, { maxAgeMs: HOUR_MS, onLost: (detail) => lostReports.push(detail) });
    await new Promise((resolve) => setImmediate(resolve));
    age(2 * HOUR_MS); // A is alive but looks idle past the max age (laptop slept mid-pass)

    let releaseB!: () => void;
    const bDone = tryWithPathLockAsync(target(), async () => {
      enter("B");
      await new Promise<void>((resolve) => { releaseB = resolve; });
      inside.delete("B");
      return "B";
    }, { maxAgeMs: HOUR_MS });
    await new Promise((resolve) => setImmediate(resolve));
    const bToken = readFileSync(lockPath(), "utf8");

    releaseA();
    expect(await aDone).toBe(false); // A never refreshed, so it learns only at release
    expect(existsSync(lockPath())).toBe(true);
    expect(readFileSync(lockPath(), "utf8")).toBe(bToken);
    expect(lostReports).toHaveLength(1);
    expect(lostReports[0]).toMatch(/taken over by another holder \(release left the new holder's lockfile in place\)/);

    expect(await tryWithPathLockAsync(target(), async () => { enter("C"); return "C"; }, { maxAgeMs: HOUR_MS })).toBeUndefined();
    expect(inside.has("C")).toBe(false);
    releaseB();
    expect(await bDone).toBe("B");
    expect(existsSync(lockPath())).toBe(false); // B still owned it, so B's release removed it
    expect(maxConcurrent).toBe(2); // A+B overlapped (by design of the max age); C never joined
  });

  it("refresh bumps the mtime while owned and turns false for good once the lock is taken over", async () => {
    const reports: string[] = [];
    const results = await tryWithPathLockAsync(target(), async (lease) => {
      age(10 * 60_000);
      const refreshed = lease.refresh();
      const freshMs = Date.now() - statSync(lockPath()).mtimeMs;
      writeFileSync(lockPath(), `${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString(), nonce: "someone-else" })}\n`);
      return { refreshed, freshMs, afterTakeover: lease.refresh(), again: lease.refresh(), lost: lease.lost };
    }, { onLost: (detail) => reports.push(detail) });
    expect(results).toMatchObject({ refreshed: true, afterTakeover: false, again: false, lost: true });
    expect(results!.freshMs).toBeLessThan(60_000);
    expect(reports).toEqual([expect.stringMatching(/refresh found another holder's token/)]);
    expect(JSON.parse(readFileSync(lockPath(), "utf8")).nonce).toBe("someone-else"); // release left it alone
  });

  it("each acquisition writes a unique token", async () => {
    const tokens: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      await tryWithPathLockAsync(target(), async () => { tokens.push(JSON.parse(readFileSync(lockPath(), "utf8")).nonce); });
    }
    expect(new Set(tokens).size).toBe(3);
    expect(tokens.every((token) => /^[a-f0-9]{16}$/.test(token))).toBe(true);
  });
});
