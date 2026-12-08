import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getLayoutShellData,
  invalidateLayoutShellCache,
  layoutShellCacheKey,
  layoutShellCacheSizeForTests
} from "../lib/layout-shell-cache";

type Shell = { workspaces: string[] };

function loaderOf(value: string, cacheable = true) {
  return vi.fn(async (): Promise<{ value: Shell; cacheable: boolean }> => ({
    value: { workspaces: [value] },
    cacheable
  }));
}

describe("layoutShellCacheKey", () => {
  it("separates users and scope cookies into distinct keys", () => {
    expect(layoutShellCacheKey("user-1", "ws-a", "proj-a")).not.toBe(layoutShellCacheKey("user-2", "ws-a", "proj-a"));
    expect(layoutShellCacheKey("user-1", "ws-a", "proj-a")).not.toBe(layoutShellCacheKey("user-1", "ws-b", "proj-a"));
    expect(layoutShellCacheKey("user-1", "ws-a", "proj-a")).not.toBe(layoutShellCacheKey("user-1", "ws-a", "proj-b"));
    expect(layoutShellCacheKey("user-1", null, null)).toBe("user-1||");
  });
});

describe("getLayoutShellData", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-10T12:00:00Z"));
    invalidateLayoutShellCache();
    delete process.env.SERAI_SCOPE_CACHE_TTL_MS;
  });

  afterEach(() => {
    vi.useRealTimers();
    invalidateLayoutShellCache();
    delete process.env.SERAI_SCOPE_CACHE_TTL_MS;
  });

  it("serves repeat renders within the TTL from one loader flight", async () => {
    const loader = loaderOf("northwind");
    const first = await getLayoutShellData("user-1|ws|proj", loader);
    const second = await getLayoutShellData("user-1|ws|proj", loader);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ workspaces: ["northwind"] });
    expect(second).toEqual(first);
  });

  it("re-runs the loader after the TTL expires", async () => {
    const loader = loaderOf("northwind");
    await getLayoutShellData("user-1|ws|proj", loader);
    vi.advanceTimersByTime(30_001);
    await getLayoutShellData("user-1|ws|proj", loader);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("keeps distinct keys isolated", async () => {
    const loaderA = loaderOf("a");
    const loaderB = loaderOf("b");
    const a = await getLayoutShellData("user-1|ws-a|", loaderA);
    const b = await getLayoutShellData("user-2|ws-a|", loaderB);
    expect(a).toEqual({ workspaces: ["a"] });
    expect(b).toEqual({ workspaces: ["b"] });
    expect(loaderA).toHaveBeenCalledTimes(1);
    expect(loaderB).toHaveBeenCalledTimes(1);
  });

  it("does not pin a non-cacheable (error/demo) result for the TTL window", async () => {
    const failing = loaderOf("broken", false);
    await getLayoutShellData("user-1|ws|", failing);
    const recovered = loaderOf("fixed");
    await getLayoutShellData("user-1|ws|", recovered);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(recovered).toHaveBeenCalledTimes(1);
  });

  it("evicts a rejected loader so the next render can retry", async () => {
    const boom = vi.fn(async (): Promise<{ value: Shell; cacheable: boolean }> => {
      throw new Error("supabase down");
    });
    await expect(getLayoutShellData("user-1|ws|", boom)).rejects.toThrow(/supabase down/);
    const retry = loaderOf("recovered");
    await expect(getLayoutShellData("user-1|ws|", retry)).resolves.toEqual({ workspaces: ["recovered"] });
  });

  it("bypasses caching entirely when the TTL is disabled", async () => {
    process.env.SERAI_SCOPE_CACHE_TTL_MS = "0";
    const loader = loaderOf("uncached");
    await getLayoutShellData("user-1|ws|", loader);
    await getLayoutShellData("user-1|ws|", loader);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(layoutShellCacheSizeForTests()).toBe(0);
  });

  it("invalidateLayoutShellCache clears every entry (workspace/project mutations)", async () => {
    const loader = loaderOf("stale");
    await getLayoutShellData("user-1|ws|", loader);
    expect(layoutShellCacheSizeForTests()).toBe(1);
    invalidateLayoutShellCache();
    expect(layoutShellCacheSizeForTests()).toBe(0);
    await getLayoutShellData("user-1|ws|", loader);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("sweeps expired entries instead of growing without bound", async () => {
    for (let index = 0; index < 500; index++) {
      await getLayoutShellData(`user-${index}|ws|`, loaderOf(String(index)));
    }
    expect(layoutShellCacheSizeForTests()).toBe(500);
    vi.advanceTimersByTime(30_001);
    // The insert at the cap sweeps the (now expired) entries before storing itself.
    await getLayoutShellData("user-500|ws|", loaderOf("fresh"));
    expect(layoutShellCacheSizeForTests()).toBe(1);
  });

  it("evicts only the least-recently-used live entry at capacity", async () => {
    const loaders = Array.from({ length: 500 }, (_, index) => loaderOf(String(index)));
    for (const [index, loader] of loaders.entries()) {
      await getLayoutShellData(`user-${index}|ws|`, loader);
    }

    // Refresh the oldest entry so user-1, rather than user-0, becomes the LRU entry.
    await getLayoutShellData("user-0|ws|", loaders[0]!);
    await getLayoutShellData("user-500|ws|", loaderOf("new"));

    expect(layoutShellCacheSizeForTests()).toBe(500);
    for (const index of [0, ...Array.from({ length: 498 }, (_, offset) => offset + 2)]) {
      await getLayoutShellData(`user-${index}|ws|`, loaders[index]!);
      expect(loaders[index]).toHaveBeenCalledTimes(1);
    }

    await getLayoutShellData("user-1|ws|", loaders[1]!);
    expect(loaders[1]).toHaveBeenCalledTimes(2);
    expect(layoutShellCacheSizeForTests()).toBe(500);
  });

  it("does not extend an entry's TTL when a hit refreshes its recency", async () => {
    const loader = loaderOf("northwind");
    await getLayoutShellData("user-1|ws|proj", loader);
    vi.advanceTimersByTime(20_000);
    await getLayoutShellData("user-1|ws|proj", loader);
    expect(loader).toHaveBeenCalledTimes(1);

    // 30s after the LOAD, not after the hit: the hit moved the entry, it did not renew it.
    vi.advanceTimersByTime(10_001);
    await getLayoutShellData("user-1|ws|proj", loader);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("keeps every key on its own value across hits and evictions at capacity", async () => {
    for (let index = 0; index < 500; index++) {
      await getLayoutShellData(`user-${index}|ws|`, loaderOf(String(index)));
    }
    // Reorder with hits, then push three entries out.
    for (const index of [0, 250, 499, 1]) {
      expect(await getLayoutShellData(`user-${index}|ws|`, loaderOf("wrong"))).toEqual({ workspaces: [String(index)] });
    }
    for (const index of [500, 501, 502]) {
      await getLayoutShellData(`user-${index}|ws|`, loaderOf(String(index)));
    }

    expect(layoutShellCacheSizeForTests()).toBe(500);
    for (const index of [0, 1, 5, 250, 499, 500, 501, 502]) {
      expect(await getLayoutShellData(`user-${index}|ws|`, loaderOf("wrong"))).toEqual({ workspaces: [String(index)] });
    }
    // The three coldest entries are the ones that left, and a reload is keyed to its own user.
    for (const index of [2, 3, 4]) {
      expect(await getLayoutShellData(`user-${index}|ws|`, loaderOf(`reloaded-${index}`))).toEqual({ workspaces: [`reloaded-${index}`] });
    }
  });
});
