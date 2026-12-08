import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hubStoreHydrationFacetNames } from "../src/store/hydration.js";
import {
  ALWAYS_FRESH_REFRESH_SECTIONS,
  FacetFreshnessTracker,
  type FreshnessDecision
} from "../src/supabase/facet-freshness.js";

describe("FacetFreshnessTracker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-12T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("hydrates stale facets at the TTL boundary while always-fresh facets never skip", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 1_000 });
    const first = tracker.plan({ scopeKey: "a", sections: ["documents", "approvals"] });
    expect(first?.hydrate).toEqual(expect.arrayContaining(["kernel", "documents", "approvals"]));
    tracker.stampHydrated("a", first!.hydrate, []);

    vi.advanceTimersByTime(999);
    expect(tracker.plan({ scopeKey: "a", sections: ["documents", "approvals"] })).toEqual({
      hydrate: ["kernel", "approvals"],
      skippedFresh: ["documents", "contextSources"]
    });
    vi.advanceTimersByTime(1);
    expect(tracker.plan({ scopeKey: "a", sections: ["documents"] })?.hydrate).toContain("documents");
  });

  it("expands full and alias requests to canonical leaf facets", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 15_000 });
    expect(tracker.plan({ scopeKey: "a", sections: undefined })?.hydrate).toEqual([...hubStoreHydrationFacetNames]);
    expect(tracker.plan({ scopeKey: "a", sections: [] })?.hydrate).toEqual([...hubStoreHydrationFacetNames]);
    expect(tracker.plan({ scopeKey: "a", sections: ["knowledge"] })?.hydrate).toEqual(
      hubStoreHydrationFacetNames.filter((section) =>
        ["kernel", "knowledge", "documents", "contextSources", "retrieval", "memory", "skills", "skillUsage", "goals", "operations", "handoffs"].includes(section)
      )
    );
    expect(tracker.plan({ scopeKey: "a", sections: ["governance"] })?.hydrate).toEqual(
      expect.arrayContaining(["kernel", "approvals", "receipts", "policy", "resourceAudience", "encryption"])
    );
  });

  it("treats fresh required facets as satisfied and stale required facets as reads", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 100 });
    tracker.stampHydrated("a", ["documents", "contextSources"], []);
    expect(tracker.plan({ scopeKey: "a", sections: ["documents"], requiredSections: ["documents"] })).toEqual({
      hydrate: ["kernel"],
      skippedFresh: ["documents", "contextSources"]
    });
    vi.advanceTimersByTime(100);
    expect(tracker.plan({ scopeKey: "a", sections: ["documents"], requiredSections: ["documents"] })?.hydrate)
      .toContain("documents");
  });

  it("never stamps failed facets", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 1_000 });
    tracker.stampHydrated("a", ["documents", "contextSources", "memory"], ["memory"]);
    const plan = tracker.plan({ scopeKey: "a", sections: ["documents", "memory"] });
    expect(plan).toEqual({ hydrate: ["kernel", "memory"], skippedFresh: ["documents", "contextSources"] });
  });

  it("never stamps sources that rode a failed documents read, and counts them failed", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 1_000, alwaysFresh: [] });
    tracker.stampHydrated("a", ["documents", "contextSources", "memory"], ["documents"]);
    expect(tracker.plan({ scopeKey: "a", sections: ["contextSources", "memory"] })).toEqual({
      hydrate: ["kernel", "contextSources"],
      skippedFresh: ["memory"]
    });
    expect(tracker.snapshotTelemetry().facets.contextSources).toMatchObject({ hydrated: 0, failed: 1 });
    // A source-only failure leaves documents alone.
    tracker.stampHydrated("b", ["documents", "contextSources"], ["contextSources"]);
    expect(tracker.plan({ scopeKey: "b", sections: ["documents"] })).toEqual({
      hydrate: ["kernel", "contextSources"],
      skippedFresh: ["documents"]
    });
  });

  it("never serves full Forge history from a projection that a recent-window read may replace", () => {
    expect(ALWAYS_FRESH_REFRESH_SECTIONS).toContain("skillForgeObservations");
    const tracker = new FacetFreshnessTracker({ ttlMs: 60_000 });
    tracker.stampHydrated("a", ["skillForgeObservations"], []);

    expect(tracker.plan({ scopeKey: "a", sections: ["skillForgeObservations"] })?.hydrate)
      .toContain("skillForgeObservations");
  });

  it("invalidates the bounded projection after successful history hydration", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 60_000 });
    tracker.stampHydrated("a", ["skillForgeObservationWindow"], []);
    expect(tracker.plan({ scopeKey: "a", sections: ["skillForgeObservationWindow"] })?.skippedFresh)
      .toContain("skillForgeObservationWindow");

    tracker.stampHydrated("a", ["skillForgeObservations"], []);
    expect(tracker.plan({ scopeKey: "a", sections: ["skillForgeObservationWindow"] })?.hydrate)
      .toContain("skillForgeObservationWindow");

    // An unsectioned/full refresh reports both facets as hydrated even though it performs only
    // the history query. History must still win and leave the bounded projection unstamped.
    const boundedHydratedBeforeFull = tracker.snapshotTelemetry().facets.skillForgeObservationWindow.hydrated;
    tracker.stampHydrated("a", ["skillForgeObservationWindow", "skillForgeObservations"], []);
    expect(tracker.plan({ scopeKey: "a", sections: ["skillForgeObservationWindow"] })?.hydrate)
      .toContain("skillForgeObservationWindow");
    expect(tracker.snapshotTelemetry().facets.skillForgeObservationWindow.hydrated)
      .toBe(boundedHydratedBeforeFull);

    // The opposite ordering remains fail-safe: a later bounded projection can never satisfy
    // an explicit history request because full history is always fresh.
    tracker.stampHydrated("a", ["skillForgeObservationWindow"], []);
    expect(tracker.plan({ scopeKey: "a", sections: ["skillForgeObservations"] })?.hydrate)
      .toContain("skillForgeObservations");
  });

  it("disables gating for non-positive TTL", () => {
    expect(new FacetFreshnessTracker({ ttlMs: 0 }).plan({ scopeKey: "a", sections: undefined })).toBeNull();
  });

  it.each([NaN, Infinity, -Infinity])("disables cache gating for invalid TTL %s", (ttlMs) => {
    const tracker = new FacetFreshnessTracker({ ttlMs, alwaysFresh: [] });
    tracker.stampHydrated("a", ["documents", "contextSources"], []);
    expect(tracker.plan({ scopeKey: "a", sections: ["documents"] })).toBeNull();
  });

  it.each([NaN, Infinity, -Infinity, Number.MAX_VALUE, 8_640_000_000_000_001, -8_640_000_000_000_001])(
    "never reuses fresh facets while observation time is invalid (%s)", (invalidTime) => {
      let time = Date.now();
      const tracker = new FacetFreshnessTracker({ ttlMs: 60_000, alwaysFresh: [], now: () => time });
      tracker.stampHydrated("a", ["documents", "contextSources"], []);
      expect(tracker.plan({ scopeKey: "a", sections: ["documents"] })?.skippedFresh).toContain("documents");
      time = invalidTime;
      expect(tracker.plan({ scopeKey: "a", sections: ["documents"] })).toEqual({
        hydrate: ["kernel", "documents", "contextSources"], skippedFresh: []
      });
      // The existing string diagnostic contract cannot claim an invented observation instant.
      expect(() => tracker.describe("a")).toThrow();
    }
  );

  it.each([NaN, Infinity, -Infinity, Number.MAX_VALUE])(
    "does not retain or mint a fresh stamp after hydration at unknown time (%s)", (invalidTime) => {
      const base = Date.now();
      let time = base;
      const tracker = new FacetFreshnessTracker({ ttlMs: 60_000, alwaysFresh: [], now: () => time });
      tracker.stampHydrated("a", ["documents", "contextSources"], []);
      time = invalidTime;
      expect(() => tracker.stampHydrated("a", ["documents", "contextSources"], [])).not.toThrow();
      time = base + 1;
      expect(tracker.plan({ scopeKey: "a", sections: ["documents"] })?.hydrate)
        .toEqual(["kernel", "documents", "contextSources"]);
      expect(tracker.describe("a").facets.documents).toEqual({
        stampedAt: null, ageMs: null, alwaysFresh: false
      });
    }
  );

  it("requires hydration after a clock rollback without changing ordinary finite TTL behavior", () => {
    const base = Date.now();
    let time = base;
    const tracker = new FacetFreshnessTracker({ ttlMs: 1_000, alwaysFresh: [], now: () => time });
    tracker.stampHydrated("a", ["documents", "contextSources"], []);
    time = base - 1;
    expect(tracker.plan({ scopeKey: "a", sections: ["documents"] })?.hydrate).toContain("documents");
    time = base + 999;
    expect(tracker.plan({ scopeKey: "a", sections: ["documents"] })?.skippedFresh).toContain("documents");
    time = base + 1_000;
    expect(tracker.plan({ scopeKey: "a", sections: ["documents"] })?.hydrate).toContain("documents");
  });

  it("accepts a genuine epoch clock instead of confusing it with an unavailable clock", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 1_000, alwaysFresh: [], now: () => 0 });
    tracker.stampHydrated("a", ["documents"], []);
    expect(tracker.plan({ scopeKey: "a", sections: ["documents"] })?.skippedFresh).toContain("documents");
    expect(tracker.describe("a").facets.documents).toEqual({
      stampedAt: "1970-01-01T00:00:00.000Z", ageMs: 0, alwaysFresh: false
    });
  });

  it("preserves stamps across scope switches", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 1_000 });
    tracker.stampHydrated("a", ["documents", "contextSources"], []);
    expect(tracker.plan({ scopeKey: "a", sections: ["documents"] })?.skippedFresh).toEqual(["documents", "contextSources"]);
    expect(tracker.plan({ scopeKey: "b", sections: ["documents"] })?.hydrate).toContain("documents");
    expect(tracker.plan({ scopeKey: "a", sections: ["documents"] })?.skippedFresh).toEqual(["documents", "contextSources"]);
  });

  it("never returns an empty hydrate list", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 1_000, alwaysFresh: [] });
    tracker.stampHydrated("a", ["documents", "contextSources", "kernel"], []);
    expect(tracker.plan({ scopeKey: "a", sections: ["documents"] })?.hydrate).toEqual(["kernel"]);
  });

  it("invalidates sections and tables precisely, with conservative unknown fallback", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 1_000, alwaysFresh: [] });
    tracker.stampHydrated("a", ["documents", "contextSources", "memory", "skills"], []);
    tracker.invalidateTables([]);
    expect(tracker.plan({ scopeKey: "a", sections: ["documents", "memory", "skills"] })?.skippedFresh)
      .toEqual(["documents", "contextSources", "memory", "skills"]);
    tracker.invalidateTables(["documents", "bench_traces"]);
    expect(tracker.plan({ scopeKey: "a", sections: ["documents", "memory", "skills"] })).toEqual({
      hydrate: ["kernel", "documents", "contextSources"],
      skippedFresh: ["memory", "skills"]
    });
    tracker.invalidateSections(["knowledge"]);
    expect(tracker.plan({ scopeKey: "a", sections: ["memory", "skills"] })?.hydrate)
      .toEqual(["kernel", "memory", "skills"]);
    tracker.stampHydrated("a", ["documents", "contextSources", "memory"], []);
    tracker.invalidateTables(["future_table"]);
    expect(tracker.plan({ scopeKey: "a", sections: ["documents", "memory"] })?.hydrate)
      .toEqual(["kernel", "documents", "contextSources", "memory"]);
    tracker.stampHydrated("a", ["documents", "contextSources"], []);
    tracker.invalidateSections("all");
    expect(tracker.plan({ scopeKey: "a", sections: ["documents"] })?.hydrate).toContain("documents");
  });

  it("keeps physical kernel stamps when only semantic sibling facets are invalidated", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 60_000, alwaysFresh: [] });
    tracker.stampHydrated("a", ["kernel", "documents", "contextSources", "memory", "metrics"], []);

    tracker.invalidateSections(["memory"]);
    const afterMemory = tracker.describe("a").facets;
    expect(afterMemory.kernel.stampedAt).toBe("2026-07-12T00:00:00.000Z");
    expect(afterMemory.documents.stampedAt).toBe("2026-07-12T00:00:00.000Z");
    expect(afterMemory.memory.stampedAt).toBeNull();
    expect(afterMemory.metrics.stampedAt).toBe("2026-07-12T00:00:00.000Z");

    tracker.invalidateSections(["kernel"]);
    const afterKernel = tracker.describe("a").facets;
    expect(afterKernel.kernel.stampedAt).toBeNull();
    expect(afterKernel.documents.stampedAt).toBe("2026-07-12T00:00:00.000Z");
    expect(afterKernel.metrics.stampedAt).toBe("2026-07-12T00:00:00.000Z");
  });

  it("clears every knowledge alias stamp without clearing unrelated kernel or metrics stamps", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 60_000, alwaysFresh: [] });
    const knowledgeFacets = [
      "knowledge",
      "documents",
      "contextSources",
      "retrieval",
      "memory",
      "skills",
      "skillUsage",
      "goals",
      "operations",
      "handoffs"
    ] as const;
    tracker.stampHydrated("a", ["kernel", "metrics", ...knowledgeFacets], []);

    tracker.invalidateSections(["knowledge"]);

    const facets = tracker.describe("a").facets;
    for (const section of knowledgeFacets) expect(facets[section].stampedAt, section).toBeNull();
    expect(facets.kernel.stampedAt).toBe("2026-07-12T00:00:00.000Z");
    expect(facets.metrics.stampedAt).toBe("2026-07-12T00:00:00.000Z");
  });

  it("emits an immutable decision-shaped snapshot", () => {
    const decisions: FreshnessDecision[] = [];
    const tracker = new FacetFreshnessTracker({ ttlMs: 1_000, onDecision: (decision) => decisions.push(decision) });
    tracker.stampHydrated("a", ["documents", "contextSources"], []);
    const plan = tracker.plan({ scopeKey: "a", sections: ["documents", "approvals"] });
    expect(decisions).toEqual([{
      scopeKey: "a",
      requested: ["documents", "approvals"],
      hydrated: plan!.hydrate,
      skippedFresh: ["documents", "contextSources"]
    }]);
    expect(ALWAYS_FRESH_REFRESH_SECTIONS).toContain("kernel");
  });
});
