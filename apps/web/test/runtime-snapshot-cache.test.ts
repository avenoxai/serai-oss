import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_COMPLETED_SNAPSHOT_ENTRIES,
  MAX_IN_FLIGHT_SNAPSHOT_ENTRIES,
  getStoreSnapshot,
  invalidateRuntimeStoreSnapshots,
  runtimeSnapshotCacheSizeForTests,
  runtimeSnapshotGeneration,
  runtimeSnapshotTtlMs
} from "../lib/runtime-snapshot-cache";
import { flushRuntimeStore, loadRuntimeStoreSnapshot } from "../lib/runtime-store";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("runtimeSnapshotTtlMs", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["absent", undefined, 10_000],
    ["blank", "  ", 10_000],
    ["non-numeric", "soon", 10_000],
    ["negative", "-5", 10_000],
    ["zero (explicit disable)", "0", 0],
    ["custom", "2500", 2500]
  ] as Array<[string, string | undefined, number]>)("resolves %s to %s", (_label, raw, expected) => {
    if (raw === undefined) {
      vi.stubEnv("SERAI_WEB_STORE_SNAPSHOT_TTL_MS", "");
      vi.unstubAllEnvs();
    } else {
      vi.stubEnv("SERAI_WEB_STORE_SNAPSHOT_TTL_MS", raw);
    }
    expect(runtimeSnapshotTtlMs()).toBe(expected);
  });
});

describe("getStoreSnapshot (cross-request read-snapshot sharing)", () => {
  beforeEach(() => {
    invalidateRuntimeStoreSnapshots();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-11T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    invalidateRuntimeStoreSnapshots();
  });

  it("shares one loader flight across concurrent and sequential calls within the TTL", async () => {
    const loader = vi.fn(async () => ({ store: "hydrated" }));

    const [a, b] = await Promise.all([
      getStoreSnapshot("ws|proj||sections", loader),
      getStoreSnapshot("ws|proj||sections", loader)
    ]);
    const c = await getStoreSnapshot("ws|proj||sections", loader);

    expect(loader).toHaveBeenCalledTimes(1);
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it("does not expire an in-flight hydration before its loader settles", async () => {
    vi.stubEnv("SERAI_WEB_STORE_SNAPSHOT_TTL_MS", "10");
    let resolveLoad!: (value: { store: string }) => void;
    const firstLoader = vi.fn(
      async () =>
        await new Promise<{ store: string }>((resolve) => {
          resolveLoad = resolve;
        })
    );
    const replacementLoader = vi.fn(async () => ({ store: "replacement" }));

    const first = getStoreSnapshot("slow", firstLoader);
    vi.advanceTimersByTime(11);
    const shared = getStoreSnapshot("slow", replacementLoader);
    resolveLoad({ store: "hydrated" });

    await expect(Promise.all([first, shared])).resolves.toEqual([
      { store: "hydrated" },
      { store: "hydrated" }
    ]);
    expect(firstLoader).toHaveBeenCalledTimes(1);
    expect(replacementLoader).not.toHaveBeenCalled();
  });

  it("does not let an invalidated loader rejection evict its newer replacement", async () => {
    let rejectFirst!: (error: Error) => void;
    const first = getStoreSnapshot(
      "key",
      async () =>
        await new Promise<never>((_resolve, reject) => {
          rejectFirst = reject;
        })
    );
    invalidateRuntimeStoreSnapshots();

    const replacement = { store: "replacement" };
    await expect(getStoreSnapshot("key", async () => replacement)).resolves.toBe(replacement);
    rejectFirst(new Error("stale hydration failed"));
    await expect(first).rejects.toThrow(/stale hydration failed/);

    const unexpectedLoader = vi.fn(async () => ({ store: "unexpected" }));
    await expect(getStoreSnapshot("key", unexpectedLoader)).resolves.toBe(replacement);
    expect(unexpectedLoader).not.toHaveBeenCalled();
  });

  it("keys strictly: a different scope or sections signature loads independently", async () => {
    const loader = vi.fn(async () => ({}));
    await getStoreSnapshot("ws1|proj||operations", loader);
    await getStoreSnapshot("ws1|proj||operations|execution", loader);
    await getStoreSnapshot("ws2|proj||operations", loader);
    expect(loader).toHaveBeenCalledTimes(3);
  });

  it("expires entries after the TTL and reloads", async () => {
    const loader = vi.fn(async () => ({}));
    await getStoreSnapshot("key", loader);
    vi.advanceTimersByTime(10_001);
    await getStoreSnapshot("key", loader);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("evicts a rejected load so the next call retries instead of being pinned to the error", async () => {
    let calls = 0;
    const loader = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("hydration timeout");
      return { recovered: true };
    });

    await expect(getStoreSnapshot("key", loader)).rejects.toThrow(/hydration timeout/);
    await expect(getStoreSnapshot("key", loader)).resolves.toEqual({ recovered: true });
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("bypasses sharing entirely when the TTL knob is 0", async () => {
    vi.stubEnv("SERAI_WEB_STORE_SNAPSHOT_TTL_MS", "0");
    const loader = vi.fn(async () => ({}));
    await getStoreSnapshot("key", loader);
    await getStoreSnapshot("key", loader);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(runtimeSnapshotCacheSizeForTests()).toBe(0);
  });

  it("invalidateRuntimeStoreSnapshots clears every entry", async () => {
    const loader = vi.fn(async () => ({}));
    await getStoreSnapshot("a", loader);
    await getStoreSnapshot("b", loader);
    expect(runtimeSnapshotCacheSizeForTests()).toBe(2);
    invalidateRuntimeStoreSnapshots();
    expect(runtimeSnapshotCacheSizeForTests()).toBe(0);
    await getStoreSnapshot("a", loader);
    expect(loader).toHaveBeenCalledTimes(3);
  });

  it("sweeps expired entries at the cap instead of growing unbounded", async () => {
    const loader = async () => ({});
    for (let i = 0; i < 200; i += 1) {
      await getStoreSnapshot(`key-${i}`, loader);
    }
    expect(runtimeSnapshotCacheSizeForTests()).toBe(200);
    vi.advanceTimersByTime(10_001);
    await getStoreSnapshot("key-fresh", loader);
    // All 200 expired entries were swept when the cap was hit; only the new one remains.
    expect(runtimeSnapshotCacheSizeForTests()).toBe(1);
  });
});

// W-36-7 — capacity must never destroy work. The pre-fix module held ONE map whose pending
// entries carried expiresAt = +Infinity, so the expired-entry sweep could not touch them and the
// capacity path fell through to snapshotCache.clear() — wiping live hydration flights the moment a
// 201st distinct scope showed up. The contract below: completed entries are a bounded LRU, flights
// live in their own bounded registry, and nothing evicts a flight.
describe("getStoreSnapshot capacity (bounded LRU + separate in-flight registry)", () => {
  const COMPLETED_CAP = 200;
  const IN_FLIGHT_CAP = 256;

  beforeEach(() => {
    invalidateRuntimeStoreSnapshots();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-16T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    invalidateRuntimeStoreSnapshots();
  });

  it("publishes the two caps it bounds, so a silent widening is caught", () => {
    expect(MAX_COMPLETED_SNAPSHOT_ENTRIES).toBe(COMPLETED_CAP);
    expect(MAX_IN_FLIGHT_SNAPSHOT_ENTRIES).toBe(IN_FLIGHT_CAP);
    // A flight registry no larger than the completed cap would make scope churn shed load before
    // it ever fills the LRU; keep the flight bound strictly above it.
    expect(MAX_IN_FLIGHT_SNAPSHOT_ENTRIES).toBeGreaterThan(MAX_COMPLETED_SNAPSHOT_ENTRIES);
  });

  it("a 201st distinct key does not cancel the 200 hydrations already in flight", async () => {
    const settle: Array<(value: { key: string }) => void> = [];
    const makeLoader = () =>
      vi.fn(
        async () =>
          await new Promise<{ key: string }>((resolve) => {
            settle.push(resolve);
          })
      );
    const firstLoader = makeLoader();
    const loaders = [firstLoader, ...Array.from({ length: COMPLETED_CAP - 1 }, makeLoader)];
    const flights = loaders.map((loader, index) => getStoreSnapshot(`cap-${index}`, loader));
    expect(runtimeSnapshotCacheSizeForTests()).toBe(COMPLETED_CAP);

    // The overflowing key resolves on its own; it must not touch anyone else's entry.
    await expect(
      getStoreSnapshot("cap-overflow", async () => ({ key: "cap-overflow" }))
    ).resolves.toEqual({ key: "cap-overflow" });

    // Re-asking for the FIRST key must join the surviving flight, never start a second hydration.
    const rejoined = getStoreSnapshot("cap-0", firstLoader);
    settle.forEach((resolve, index) => resolve({ key: `cap-${index}` }));

    await expect(rejoined).resolves.toEqual({ key: "cap-0" });
    expect(firstLoader).toHaveBeenCalledTimes(1);
    expect(settle).toHaveLength(COMPLETED_CAP);
    await Promise.all(flights);
  });

  it("evicts exactly one least-recently-used completed entry at the cap", async () => {
    const loader = vi.fn(async () => ({}));
    for (let index = 0; index < COMPLETED_CAP; index += 1) {
      await getStoreSnapshot(`lru-${index}`, loader);
    }
    expect(runtimeSnapshotCacheSizeForTests()).toBe(COMPLETED_CAP);
    expect(loader).toHaveBeenCalledTimes(COMPLETED_CAP);

    // A hit on the oldest key makes it the MOST recently used.
    await getStoreSnapshot("lru-0", loader);
    expect(loader).toHaveBeenCalledTimes(COMPLETED_CAP);

    await getStoreSnapshot("lru-overflow", loader);
    // One in, exactly one out — not a wholesale clear.
    expect(runtimeSnapshotCacheSizeForTests()).toBe(COMPLETED_CAP);
    expect(loader).toHaveBeenCalledTimes(COMPLETED_CAP + 1);

    // lru-0 survived because it was touched; lru-1 was the LRU and is gone.
    await getStoreSnapshot("lru-0", loader);
    expect(loader).toHaveBeenCalledTimes(COMPLETED_CAP + 1);
    await getStoreSnapshot("lru-1", loader);
    expect(loader).toHaveBeenCalledTimes(COMPLETED_CAP + 2);
  });

  it("still sweeps expired entries before evicting a live one", async () => {
    const loader = vi.fn(async () => ({}));
    for (let index = 0; index < COMPLETED_CAP - 1; index += 1) {
      await getStoreSnapshot(`stale-${index}`, loader);
    }
    vi.advanceTimersByTime(10_001);
    // One fresh entry, then the key that trips the cap: the 199 expired entries go first, so the
    // fresh entry is NOT evicted even though it is the least recently inserted survivor.
    await getStoreSnapshot("fresh", loader);
    await getStoreSnapshot("cap-trip", loader);
    expect(runtimeSnapshotCacheSizeForTests()).toBe(2);
    await getStoreSnapshot("fresh", loader);
    expect(loader).toHaveBeenCalledTimes(COMPLETED_CAP + 1);
  });

  it("a flight dropped from the registry does not resurrect itself on completion", async () => {
    let settle!: (value: { store: string }) => void;
    const loader = vi.fn(
      async () =>
        await new Promise<{ store: string }>((resolve) => {
          settle = resolve;
        })
    );
    const flight = getStoreSnapshot("dropped", loader);
    expect(runtimeSnapshotCacheSizeForTests()).toBe(1);

    invalidateRuntimeStoreSnapshots();
    expect(runtimeSnapshotCacheSizeForTests()).toBe(0);

    settle({ store: "late" });
    // Its own caller still gets the value it is already awaiting...
    await expect(flight).resolves.toEqual({ store: "late" });
    // ...but the dropped key is not repopulated behind the invalidation.
    expect(runtimeSnapshotCacheSizeForTests()).toBe(0);

    const replacement = vi.fn(async () => ({ store: "fresh" }));
    await expect(getStoreSnapshot("dropped", replacement)).resolves.toEqual({ store: "fresh" });
    expect(replacement).toHaveBeenCalledTimes(1);
  });

  it("applies backpressure at the flight cap instead of evicting or duplicating a flight", async () => {
    const settle: Array<(value: { index: number }) => void> = [];
    let releaseFirst!: (value: { index: number }) => void;
    const flights = Array.from({ length: IN_FLIGHT_CAP }, (_unused, index) =>
      getStoreSnapshot(
        `bp-${index}`,
        async () =>
          await new Promise<{ index: number }>((resolve) => {
            if (index === 0) releaseFirst = resolve;
            settle.push(resolve);
          })
      )
    );
    expect(settle).toHaveLength(IN_FLIGHT_CAP);
    expect(runtimeSnapshotCacheSizeForTests()).toBe(IN_FLIGHT_CAP);

    const overflowLoader = vi.fn(async () => ({ index: -1 }));
    const queued = getStoreSnapshot("bp-overflow", overflowLoader);
    // Backpressure: the caller waits for a slot rather than evicting a live flight, and no work
    // starts until one frees.
    expect(overflowLoader).not.toHaveBeenCalled();
    expect(runtimeSnapshotCacheSizeForTests()).toBe(IN_FLIGHT_CAP);

    releaseFirst({ index: 0 });
    await expect(queued).resolves.toEqual({ index: -1 });
    expect(overflowLoader).toHaveBeenCalledTimes(1);

    settle.slice(1).forEach((resolve, index) => resolve({ index: index + 1 }));
    await Promise.all(flights);
  });

  it("a queued caller joins a flight another caller started while it waited", async () => {
    const settle: Array<(value: { index: number }) => void> = [];
    let releaseFirst!: (value: { index: number }) => void;
    const flights = Array.from({ length: IN_FLIGHT_CAP }, (_unused, index) =>
      getStoreSnapshot(
        `join-${index}`,
        async () =>
          await new Promise<{ index: number }>((resolve) => {
            if (index === 0) releaseFirst = resolve;
            settle.push(resolve);
          })
      )
    );

    const firstLoader = vi.fn(async () => ({ index: 900 }));
    const secondLoader = vi.fn(async () => ({ index: 901 }));
    const first = getStoreSnapshot("join-shared", firstLoader);
    const second = getStoreSnapshot("join-shared", secondLoader);

    releaseFirst({ index: 0 });
    await expect(Promise.all([first, second])).resolves.toEqual([{ index: 900 }, { index: 900 }]);
    expect(firstLoader).toHaveBeenCalledTimes(1);
    expect(secondLoader).not.toHaveBeenCalled();

    settle.slice(1).forEach((resolve, index) => resolve({ index: index + 1 }));
    await Promise.all(flights);
  });

  it("a rejected flight frees its slot for a waiting caller", async () => {
    const settle: Array<(value: { index: number }) => void> = [];
    let rejectFirst!: (error: Error) => void;
    const flights = Array.from({ length: IN_FLIGHT_CAP }, (_unused, index) =>
      getStoreSnapshot(
        `reject-${index}`,
        async () =>
          await new Promise<{ index: number }>((resolve, reject) => {
            if (index === 0) rejectFirst = reject;
            settle.push(resolve);
          })
      )
    );
    const guarded = flights.map((flight) => flight.catch(() => undefined));

    const queuedLoader = vi.fn(async () => ({ index: -1 }));
    const queued = getStoreSnapshot("reject-overflow", queuedLoader);
    expect(queuedLoader).not.toHaveBeenCalled();

    rejectFirst(new Error("hydration timeout"));
    await expect(queued).resolves.toEqual({ index: -1 });

    settle.slice(1).forEach((resolve, index) => resolve({ index: index + 1 }));
    await Promise.all(guarded);
  });
});

// W-36-8 — invalidation is a correctness path, so it stays wholesale by default, but a caller that
// KNOWS which scope it wrote can bound the blast radius. Each invalidation also stamps a new
// dependency generation onto the affected buckets (lib/runtime-store.ts folds it into the key), so
// a post-write read is asking for a key no pre-write snapshot or flight can occupy.
describe("invalidateRuntimeStoreSnapshots (scope-targeted + dependency generations)", () => {
  beforeEach(() => invalidateRuntimeStoreSnapshots());
  afterEach(() => invalidateRuntimeStoreSnapshots());

  it("drops only the matching settled entries", async () => {
    const stale = vi.fn(async () => ({ scope: "stale" }));
    const survivor = vi.fn(async () => ({ scope: "survivor" }));
    await getStoreSnapshot("stale|a", stale);
    await getStoreSnapshot("survivor|a", survivor);

    invalidateRuntimeStoreSnapshots({
      tokens: ["stale"],
      matches: (key) => key.startsWith("stale|")
    });

    expect(runtimeSnapshotCacheSizeForTests()).toBe(1);
    await getStoreSnapshot("survivor|a", survivor);
    expect(survivor).toHaveBeenCalledTimes(1);
    await getStoreSnapshot("stale|a", stale);
    expect(stale).toHaveBeenCalledTimes(2);
  });

  it("drops a matching flight and leaves a non-matching one running", async () => {
    const settle: Array<(value: { scope: string }) => void> = [];
    const flight = (key: string) =>
      getStoreSnapshot(
        key,
        async () =>
          await new Promise<{ scope: string }>((resolve) => {
            settle.push(resolve);
          })
      );
    const stale = flight("stale|a");
    const survivor = flight("survivor|a");
    expect(runtimeSnapshotCacheSizeForTests()).toBe(2);

    invalidateRuntimeStoreSnapshots({
      tokens: ["stale"],
      matches: (key) => key.startsWith("stale|")
    });
    expect(runtimeSnapshotCacheSizeForTests()).toBe(1);

    // The surviving flight is still shared; the dropped one is not.
    const rejoinLoader = vi.fn(async () => ({ scope: "restarted" }));
    const rejoined = getStoreSnapshot("survivor|a", rejoinLoader);
    expect(rejoinLoader).not.toHaveBeenCalled();

    settle.forEach((resolve, index) => resolve({ scope: index === 0 ? "stale" : "survivor" }));
    await expect(Promise.all([stale, survivor, rejoined])).resolves.toEqual([
      { scope: "stale" },
      { scope: "survivor" },
      { scope: "survivor" }
    ]);
    // The dropped flight did not repopulate its key; only the survivor settled into the cache.
    expect(runtimeSnapshotCacheSizeForTests()).toBe(1);
  });

  it("advances only the named tokens' generations", () => {
    const before = { alpha: runtimeSnapshotGeneration("alpha"), beta: runtimeSnapshotGeneration("beta") };

    invalidateRuntimeStoreSnapshots({ tokens: ["alpha"], matches: () => false });

    expect(runtimeSnapshotGeneration("alpha")).toBe(before.alpha + 1);
    expect(runtimeSnapshotGeneration("beta")).toBe(before.beta);
  });

  it("advances every token when invalidating wholesale", () => {
    const before = { alpha: runtimeSnapshotGeneration("alpha"), beta: runtimeSnapshotGeneration("beta") };

    invalidateRuntimeStoreSnapshots();

    expect(runtimeSnapshotGeneration("alpha")).toBe(before.alpha + 1);
    expect(runtimeSnapshotGeneration("beta")).toBe(before.beta + 1);
  });

  it("keeps a scope's generation strictly increasing when the generation table folds at its cap", () => {
    const watched = "ws_watched";
    invalidateRuntimeStoreSnapshots({ tokens: [watched], matches: () => false });
    invalidateRuntimeStoreSnapshots({ tokens: [watched], matches: () => false });
    const before = runtimeSnapshotGeneration(watched);

    // One distinct bucket per write; past the cap the table folds into the wholesale counter.
    for (let index = 0; index <= 1024; index += 1) {
      invalidateRuntimeStoreSnapshots({ tokens: [`ws_fill_${index}`], matches: () => false });
    }

    // A fold must never REUSE a generation a key was already filed under.
    expect(runtimeSnapshotGeneration(watched)).toBeGreaterThan(before);
  });
});

describe("runtime-store snapshot wiring", () => {
  beforeEach(() => invalidateRuntimeStoreSnapshots());
  afterEach(() => {
    vi.unstubAllEnvs();
    invalidateRuntimeStoreSnapshots();
  });

  it("demo mode never shares stores cross-request (per-request isolation stays honest)", async () => {
    vi.unstubAllEnvs();
    const first = await loadRuntimeStoreSnapshot({ workspaceId: "ws_demo" });
    const second = await loadRuntimeStoreSnapshot({ workspaceId: "ws_demo" });
    expect(second).not.toBe(first);
    expect(runtimeSnapshotCacheSizeForTests()).toBe(0);
  });

  it("flushRuntimeStore awaits the store flush and invalidates read snapshots", async () => {
    await getStoreSnapshot("primed", async () => ({}));
    expect(runtimeSnapshotCacheSizeForTests()).toBe(1);

    const flush = vi.fn(async () => undefined);
    await flushRuntimeStore({ flush });

    expect(flush).toHaveBeenCalledTimes(1);
    expect(runtimeSnapshotCacheSizeForTests()).toBe(0);
  });

  it("flushRuntimeStore still invalidates for stores without a flush method", async () => {
    await getStoreSnapshot("primed", async () => ({}));
    await flushRuntimeStore({});
    expect(runtimeSnapshotCacheSizeForTests()).toBe(0);
  });

  it("the snapshot loader is gated on Supabase runtime env and keyed by scope + sections", async () => {
    const source = await readFile(resolve(appRoot, "lib/runtime-store.ts"), "utf8");
    const snapshotFn = source.slice(source.indexOf("export async function loadRuntimeStoreSnapshot"));
    expect(snapshotFn).toContain("hasSupabaseRuntimeEnv()");
    expect(snapshotFn).toContain("getStoreSnapshot(key");
    expect(snapshotFn).toContain("sectionSignature(options?.sections)");
  });
});
