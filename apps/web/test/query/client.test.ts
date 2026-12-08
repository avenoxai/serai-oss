import { describe, expect, it } from "vitest";
import { createHubQueryClient, HUB_QUERY_GC_TIME_MS, HUB_QUERY_STALE_TIME_MS } from "../../lib/query/client";
import { normalizeDashboardParams } from "../../lib/query/hooks";
import { hubKeys } from "../../lib/query/keys";

describe("createHubQueryClient", () => {
  it("isolates shell project caches by workspace while retaining a global invalidation prefix", () => {
    expect(hubKeys.shell()).toEqual(["hub-shell"]);
    expect(hubKeys.shell("ws-1")).toEqual(["hub-shell", "ws-1"]);
    expect(hubKeys.shell("ws-2")).toEqual(["hub-shell", "ws-2"]);
    expect(hubKeys.shell("ws-1")).not.toEqual(hubKeys.shell("ws-2"));
  });

  it("sets hub query and mutation defaults", () => {
    const client = createHubQueryClient();
    expect(client.getDefaultOptions()).toMatchObject({
      queries: {
        staleTime: HUB_QUERY_STALE_TIME_MS,
        gcTime: HUB_QUERY_GC_TIME_MS,
        // Disabled: hub data is sync-driven with a short staleTime, so focus refetches were
        // redundant churn. Reconnect refetch stays on (offline→online may have missed sync events).
        refetchOnWindowFocus: false,
        refetchOnReconnect: true,
        retry: 1
      },
      mutations: {
        retry: 0
      }
    });
  });
});

describe("normalizeDashboardParams", () => {
  it("drops undefined values and preserves null as an explicit key segment", () => {
    expect(normalizeDashboardParams({ q: "echo", missing: undefined, cursor: null, page: 2 })).toEqual({
      cursor: null,
      page: 2,
      q: "echo"
    });
  });

  it("returns undefined for empty params so callers use the base dashboard key", () => {
    expect(normalizeDashboardParams({ missing: undefined })).toBeUndefined();
    expect(hubKeys.dashboard({ workspaceId: "ws-1" }, "agents")).toEqual([
      "hub",
      "ws-1",
      null,
      "dashboard",
      "agents"
    ]);
  });
});
