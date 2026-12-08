import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { SCOPE_RESOLVE_RETRY, SupabaseHubStore } from "../src/supabase-store.js";

afterEach(() => vi.useRealTimers());

// Scope resolution (workspaces/projects primary-key selects) fronts EVERY refresh and
// flush; under the 2026-07-10 fleet-load burst it was the first casualty ("workspace
// resolve failed: TimeoutError") with only the default single 100ms retry behind it.
// These tests pin the stronger transient budget: a burst-length blip is absorbed, a
// non-transient error still fails fast on the first attempt.
//
// Only maybeSingle() lookups are counted — the resolveScope shape. The kernel facet ALSO
// legitimately list-reads the workspaces table during refresh; counting raw builder
// creations would conflate the two and pin an unrelated hydration detail.
function makeScopeFailingClient(options: { failuresBeforeSuccess: number; failureMessage: string }) {
  const scopeAttemptsByTable = new Map<string, number>();
  function makeBuilder(table: string) {
    let single = false;
    let scopeAttempt = 0;
    const result = () => {
      if (table === "workspaces" && single && scopeAttempt <= options.failuresBeforeSuccess) {
        return { data: null, error: { message: options.failureMessage } };
      }
      return {
        data: single ? { id: "ws_demo", owner_id: "owner_demo", slug: "northwind" } : [],
        error: null
      };
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      is: () => builder,
      or: () => builder,
      gt: () => builder,
      in: () => builder,
      order: () => builder,
      limit: () => builder,
      range: () => builder,
      maybeSingle: () => {
        single = true;
        scopeAttempt = (scopeAttemptsByTable.get(table) ?? 0) + 1;
        scopeAttemptsByTable.set(table, scopeAttempt);
        return builder;
      },
      abortSignal: () => builder,
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(result()).then(onFulfilled, onRejected)
    };
    return builder;
  }
  const client = { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient;
  return { client, scopeAttemptsByTable };
}

function makeStore(client: SupabaseClient) {
  return new SupabaseHubStore(createDemoDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client
  });
}

describe("SCOPE_RESOLVE_RETRY", () => {
  it("carries a stronger budget than the single default facet-read retry", () => {
    expect(SCOPE_RESOLVE_RETRY.retries).toBe(4);
    expect(SCOPE_RESOLVE_RETRY.baseMs).toBeGreaterThanOrEqual(500);
  });
});

describe("SupabaseHubStore.resolveScope transient resilience", () => {
  it("absorbs transient workspace-resolve failures within the retry budget", async () => {
    vi.useFakeTimers();
    const { client, scopeAttemptsByTable } = makeScopeFailingClient({
      failuresBeforeSuccess: 2,
      failureMessage: "TimeoutError: The operation was aborted due to timeout"
    });
    const store = makeStore(client);

    const refresh = store.refresh(
      { workspaceId: "ws_demo" },
      { sections: ["kernel"], degradeOnError: true, requiredSections: ["kernel"] }
    );
    await vi.runAllTimersAsync();
    const dataset = await refresh;

    expect(dataset).toBeDefined();
    expect(scopeAttemptsByTable.get("workspaces")).toBe(3);
  }, 15_000);

  it("fails fast on the first attempt for a non-transient workspace-resolve error", async () => {
    const { client, scopeAttemptsByTable } = makeScopeFailingClient({
      failuresBeforeSuccess: Number.POSITIVE_INFINITY,
      failureMessage: "permission denied for table workspaces"
    });
    const store = makeStore(client);

    await expect(
      store.refresh({ workspaceId: "ws_demo" }, { sections: ["kernel"], degradeOnError: true, requiredSections: ["kernel"] })
    ).rejects.toThrow(/workspace resolve failed: permission denied/);
    expect(scopeAttemptsByTable.get("workspaces")).toBe(1);
  });

  it("still fails (honestly) when the burst outlasts the whole retry budget", async () => {
    vi.useFakeTimers();
    const { client, scopeAttemptsByTable } = makeScopeFailingClient({
      failuresBeforeSuccess: Number.POSITIVE_INFINITY,
      failureMessage: "TimeoutError: The operation was aborted due to timeout"
    });
    const store = makeStore(client);

    const refresh = store.refresh(
      { workspaceId: "ws_demo" },
      { sections: ["kernel"], degradeOnError: true, requiredSections: ["kernel"] }
    );
    const rejected = expect(refresh).rejects.toThrow(/workspace resolve failed:.*timeout/i);
    await vi.runAllTimersAsync();
    await rejected;
    expect(scopeAttemptsByTable.get("workspaces")).toBe(SCOPE_RESOLVE_RETRY.retries + 1);
  }, 20_000);
});
