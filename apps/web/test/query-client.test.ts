import { describe, expect, it } from "vitest";
import {
  createHubQueryClient,
  HUB_QUERY_STALE_TIME_MS,
  HUB_QUERY_GC_TIME_MS,
  HUB_SHELL_STALE_TIME_MS
} from "../lib/query/client";

describe("createHubQueryClient defaults", () => {
  const defaults = createHubQueryClient().getDefaultOptions().queries!;

  it("disables focus-refetch (redundant with live sync) but keeps reconnect-refetch as backstop", () => {
    expect(defaults.refetchOnWindowFocus).toBe(false);
    expect(defaults.refetchOnReconnect).toBe(true);
  });

  it("keeps the 15s dashboard staleTime and 5min gcTime", () => {
    expect(defaults.staleTime).toBe(HUB_QUERY_STALE_TIME_MS);
    expect(defaults.staleTime).toBe(15_000);
    expect(defaults.gcTime).toBe(HUB_QUERY_GC_TIME_MS);
  });
});

describe("HUB_SHELL_STALE_TIME_MS", () => {
  it("holds the rarely-changing shell picker far longer than the dashboard default", () => {
    expect(HUB_SHELL_STALE_TIME_MS).toBeGreaterThan(HUB_QUERY_STALE_TIME_MS);
    expect(HUB_SHELL_STALE_TIME_MS).toBe(5 * 60_000);
  });
});
