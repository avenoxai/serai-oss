import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FacetFreshnessTracker } from "../src/supabase/facet-freshness.js";

describe("FacetFreshnessTracker per-scope stamps", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-27T20:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("preserves both stamp sets while alternating between two scopes", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 15_000, alwaysFresh: [] });
    tracker.stampHydrated("scope-a", ["documents"], []);
    tracker.stampHydrated("scope-b", ["documents"], []);

    expect(tracker.plan({ scopeKey: "scope-a", sections: ["documents"] })?.skippedFresh)
      .toContain("documents");
    expect(tracker.plan({ scopeKey: "scope-b", sections: ["documents"] })?.skippedFresh)
      .toContain("documents");
  });

  it("evicts the least-recently-used scope when a ninth scope is stamped", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 15_000, alwaysFresh: [], maxScopes: 8 });
    for (let index = 0; index < 8; index += 1) {
      tracker.stampHydrated(`scope-${index}`, ["documents"], []);
    }
    expect(tracker.plan({ scopeKey: "scope-0", sections: ["documents"] })?.skippedFresh)
      .toContain("documents");

    tracker.stampHydrated("scope-8", ["documents"], []);

    expect(tracker.plan({ scopeKey: "scope-0", sections: ["documents"] })?.skippedFresh)
      .toContain("documents");
    expect(tracker.plan({ scopeKey: "scope-1", sections: ["documents"] })?.hydrate)
      .toContain("documents");
  });

  it.each([NaN, Infinity, -Infinity])("bounds invalid scope capacity %s to the eight-scope default", (maxScopes) => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 15_000, alwaysFresh: [], maxScopes });
    for (let index = 0; index < 8; index += 1) tracker.stampHydrated(`scope-${index}`, ["documents"], []);
    expect(tracker.plan({ scopeKey: "scope-0", sections: ["documents"] })?.skippedFresh).toContain("documents");
    tracker.stampHydrated("scope-8", ["documents"], []);
    expect(tracker.plan({ scopeKey: "scope-0", sections: ["documents"] })?.skippedFresh).toContain("documents");
    expect(tracker.plan({ scopeKey: "scope-1", sections: ["documents"] })?.hydrate).toContain("documents");
  });

  it.each([0, -1, 1.9])("keeps the finite one-scope capacity convention for %s", (maxScopes) => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 15_000, alwaysFresh: [], maxScopes });
    tracker.stampHydrated("scope-a", ["documents"], []);
    tracker.stampHydrated("scope-b", ["documents"], []);
    expect(tracker.plan({ scopeKey: "scope-b", sections: ["documents"] })?.skippedFresh).toContain("documents");
    expect(tracker.plan({ scopeKey: "scope-a", sections: ["documents"] })?.hydrate).toContain("documents");
  });

  it("describes stamped times and ages without changing the clock", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 15_000, alwaysFresh: [] });
    tracker.stampHydrated("scope-a", ["documents"], []);

    expect(tracker.describe("scope-a")).toMatchObject({
      evaluatedAt: "2026-08-27T20:00:00.000Z",
      facets: {
        documents: {
          stampedAt: "2026-08-27T20:00:00.000Z",
          ageMs: 0,
          alwaysFresh: false
        }
      }
    });

    vi.advanceTimersByTime(1_500);
    expect(tracker.describe("scope-a").facets.documents.ageMs).toBe(1_500);
    expect(tracker.describe("unknown-scope").facets.documents).toEqual({
      stampedAt: null,
      ageMs: null,
      alwaysFresh: false
    });
  });

  it("always replans always-fresh facets even when they have a recent stamp", () => {
    const tracker = new FacetFreshnessTracker({
      ttlMs: 15_000,
      alwaysFresh: ["documents"]
    });
    tracker.stampHydrated("scope-a", ["documents"], []);

    expect(tracker.plan({ scopeKey: "scope-a", sections: ["documents"] })?.hydrate)
      .toContain("documents");
    expect(tracker.describe("scope-a").facets.documents.alwaysFresh).toBe(true);
  });
});
