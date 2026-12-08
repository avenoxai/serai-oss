import { access, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireHydrateMachineSlot,
  HYDRATE_SLOT_STALE_TTL_MS,
  hydrationBudgetAfterSlotWait
} from "../src/supabase/hydrate-politeness.js";
import { isFullSupabaseRefresh } from "../src/supabase-store.js";
import { hubStoreHydrationFacetNames } from "../src/store/hydration.js";

const tempDirs: string[] = [];

async function tempSlotDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "serai-hydrate-slots-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("acquireHydrateMachineSlot", () => {
  it("waits with deterministic polling, then rejects transiently at max-wait", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const slotDir = await tempSlotDir();
    const common = { slotDir, slots: 2, maxWaitMs: 300, random: () => 0, warn: vi.fn() };
    const first = await acquireHydrateMachineSlot(common);
    const second = await acquireHydrateMachineSlot(common);
    expect(first.acquired).toBe(true);
    expect(second.acquired).toBe(true);

    let settled = false;
    const waiting = expect(acquireHydrateMachineSlot(common).catch((error) => {
      settled = true;
      throw error;
    })).rejects.toMatchObject({ code: "supabase_admission_timeout", transient: true, waitedMs: 300 });
    await vi.advanceTimersByTimeAsync(149);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(151);
    await waiting;
    await first.release();
    await second.release();
  });

  it("reclaims a slot owned by a dead pid", async () => {
    const slotDir = await tempSlotDir();
    await mkdir(slotDir, { recursive: true });
    await writeFile(join(slotDir, "slot-0.lock"), JSON.stringify({ pid: 999_999_999, startedAt: new Date().toISOString() }));

    const handle = await acquireHydrateMachineSlot({ slotDir, slots: 1, maxWaitMs: 0, warn: vi.fn() });
    expect(handle.acquired).toBe(true);
    expect(handle.slotPath).toBe(join(slotDir, "slot-0.lock"));
    await handle.release();
  });

  it("reclaims a live-pid slot whose mtime exceeds the stale TTL", async () => {
    const slotDir = await tempSlotDir();
    await mkdir(slotDir, { recursive: true });
    const slotPath = join(slotDir, "slot-0.lock");
    await writeFile(slotPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    const staleAt = new Date(Date.now() - HYDRATE_SLOT_STALE_TTL_MS - 1_000);
    await utimes(slotPath, staleAt, staleAt);

    const handle = await acquireHydrateMachineSlot({ slotDir, slots: 1, maxWaitMs: 0, warn: vi.fn() });
    expect(handle.acquired).toBe(true);
    await handle.release();
  });

  it("releases idempotently and never throws when the file is already absent", async () => {
    const slotDir = await tempSlotDir();
    const handle = await acquireHydrateMachineSlot({ slotDir, slots: 1, warn: vi.fn() });
    expect(handle.acquired).toBe(true);
    await handle.release();
    await expect(handle.release()).resolves.toBeUndefined();
    await expect(access(handle.slotPath!)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["0", "-2"])("short-circuits without filesystem access when machine slots are %s", async (slots) => {
    const slotDir = join(await tempSlotDir(), "disabled");
    const handle = await acquireHydrateMachineSlot({
      slotDir,
      env: { SERAI_HYDRATE_MACHINE_SLOTS: slots } as NodeJS.ProcessEnv,
      warn: vi.fn()
    });
    expect(handle).toMatchObject({ acquired: false, waitedMs: 0 });
    await expect(access(slotDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(handle.release()).resolves.toBeUndefined();
  });

  it("never double-claims a slot across concurrent acquires in one process", async () => {
    const slotDir = await tempSlotDir();
    const handles = await Promise.all(
      Array.from({ length: 3 }, () => acquireHydrateMachineSlot({ slotDir, slots: 3, maxWaitMs: 0, warn: vi.fn() }))
    );
    expect(handles.every((handle) => handle.acquired)).toBe(true);
    expect(new Set(handles.map((handle) => handle.slotPath)).size).toBe(3);
    expect((await readdir(slotDir)).sort()).toEqual(["slot-0.lock", "slot-1.lock", "slot-2.lock"]);
    await Promise.all(handles.map((handle) => handle.release()));
  });
});

// Reclaiming a stale slot is serialized by a guard file, and a guard left by a reclaimer that died
// has to be removed in turn. Judging that guard and unlinking its path are two steps: a second
// reclaimer that judged the same abandoned guard used to unlink whatever was at the path by then,
// which is the guard the first reclaimer had just claimed.
describe("the reclaim guard of a stale hydrate slot", () => {
  // Never real processes: the probes for them are answered by the spy below.
  const DEAD_SLOT_PID = 987_654_321;
  const DEAD_GUARD_PID = 987_654_322;

  /** Answer the probes for both dead pids, running `meanwhile` the first time the guard's owner is probed. */
  function whenDeadGuardOwnerIsProbed(meanwhile: () => void): { probes: () => number } {
    const realKill = process.kill.bind(process);
    let probes = 0;
    vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
      if (pid !== DEAD_SLOT_PID && pid !== DEAD_GUARD_PID) return realKill(pid, signal);
      if (pid === DEAD_GUARD_PID) {
        probes += 1;
        if (probes === 1) meanwhile();
      }
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    }) as typeof process.kill);
    return { probes: () => probes };
  }

  async function plantedSlotDir(): Promise<{ slotDir: string; slotPath: string; guardPath: string; plantedSlot: string }> {
    const slotDir = await tempSlotDir();
    const slotPath = join(slotDir, "slot-0.lock");
    const plantedSlot = JSON.stringify({ pid: DEAD_SLOT_PID, startedAt: new Date().toISOString(), token: "crashed-holder" });
    await writeFile(slotPath, plantedSlot);
    return { slotDir, slotPath, guardPath: `${slotPath}.reclaim.lock`, plantedSlot };
  }

  it("does not remove the guard another reclaimer claimed after this one judged the abandoned guard", async () => {
    const { slotDir, slotPath, guardPath, plantedSlot } = await plantedSlotDir();
    await writeFile(guardPath, JSON.stringify({ pid: DEAD_GUARD_PID, token: "abandoned" }));
    const winnersGuard = JSON.stringify({ pid: process.pid, token: "winner" });
    // The other reclaimer wins: it removes the dead reclaimer's guard and claims its own.
    const probe = whenDeadGuardOwnerIsProbed(() => {
      unlinkSync(guardPath);
      writeFileSync(guardPath, winnersGuard);
    });

    await expect(acquireHydrateMachineSlot({ slotDir, slots: 1, maxWaitMs: 0, warn: vi.fn() }))
      .rejects.toMatchObject({ code: "supabase_admission_timeout", transient: true });

    expect(probe.probes()).toBe(1);
    expect(await readFile(guardPath, "utf8")).toBe(winnersGuard);
    // The slot is the winner's to reclaim under its guard, not this caller's.
    expect(await readFile(slotPath, "utf8")).toBe(plantedSlot);
    expect((await readdir(slotDir)).sort()).toEqual(["slot-0.lock", "slot-0.lock.reclaim.lock"]);
  });

  it.each([
    ["owned by a pid that is gone", { pid: DEAD_GUARD_PID, token: "abandoned" }, 0],
    ["older than the grace, whatever its pid", { pid: process.pid, token: "abandoned" }, 5_000],
    ["unreadable and older than the grace", undefined, 5_000]
  ])("still removes an abandoned guard that is %s, reclaims the slot and leaves nothing behind", async (_label, owner, ageMs) => {
    const { slotDir, slotPath, guardPath } = await plantedSlotDir();
    await writeFile(guardPath, owner ? JSON.stringify(owner) : "{");
    const at = new Date(Date.now() - ageMs);
    await utimes(guardPath, at, at);
    whenDeadGuardOwnerIsProbed(() => undefined);

    const handle = await acquireHydrateMachineSlot({ slotDir, slots: 1, maxWaitMs: 0, warn: vi.fn() });

    expect(handle).toMatchObject({ acquired: true, slotPath });
    expect(JSON.parse(await readFile(slotPath, "utf8"))).toMatchObject({ pid: process.pid });
    expect(await readdir(slotDir)).toEqual(["slot-0.lock"]);
    await handle.release();
    expect(await readdir(slotDir)).toEqual([]);
  });

  it("waits behind a reclaimer that holds a fresh guard", async () => {
    const { slotDir, slotPath, guardPath, plantedSlot } = await plantedSlotDir();
    const held = JSON.stringify({ pid: process.pid, token: "at-work" });
    await writeFile(guardPath, held);
    whenDeadGuardOwnerIsProbed(() => undefined);

    await expect(acquireHydrateMachineSlot({ slotDir, slots: 1, maxWaitMs: 0, warn: vi.fn() }))
      .rejects.toMatchObject({ code: "supabase_admission_timeout" });

    expect(await readFile(guardPath, "utf8")).toBe(held);
    expect(await readFile(slotPath, "utf8")).toBe(plantedSlot);
  });
});

describe("isFullSupabaseRefresh", () => {
  it("treats unsectioned and empty diets as full hydrations", () => {
    expect(isFullSupabaseRefresh(undefined)).toBe(true);
    expect(isFullSupabaseRefresh([])).toBe(true);
  });

  it("skips lean diets but recognizes an explicitly complete resolved diet", () => {
    expect(isFullSupabaseRefresh(["execution"])).toBe(false);
    expect(isFullSupabaseRefresh([...hubStoreHydrationFacetNames])).toBe(true);
  });
});

describe("hydrationBudgetAfterSlotWait", () => {
  it.each([
    [8_000, 0, 8_000],
    [8_000, 2_750, 5_250],
    [8_000, -5, 8_000],
    [8_000, Number.NaN, 8_000],
    [8_000, 8_000, 1],
    [8_000, 9_000, 1],
    [12.9, 2.1, 10]
  ])("leaves a %d ms budget with %d ms of slot wait as %d ms", (budget, waited, expected) => {
    expect(hydrationBudgetAfterSlotWait(budget, waited)).toBe(expected);
  });

  it.each([undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY])("keeps the unbounded budget %s unbounded", (budget) => {
    expect(hydrationBudgetAfterSlotWait(budget, 5_000)).toBe(budget);
  });
});
