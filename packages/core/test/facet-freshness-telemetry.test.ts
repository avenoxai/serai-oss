import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FacetFreshnessTracker,
  snapshotProcessFacetFreshnessTelemetry
} from "../src/supabase/facet-freshness.js";

describe("FacetFreshnessTracker telemetry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-12T10:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("counts hydrate, skip, failure, and local invalidation per canonical facet", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 60_000, alwaysFresh: [] });
    const first = tracker.plan({ scopeKey: "ws/proj", sections: ["documents", "memory"] })!;
    tracker.stampHydrated("ws/proj", first.hydrate, ["memory"]);

    expect(tracker.plan({ scopeKey: "ws/proj", sections: ["documents", "memory"] })).toEqual({
      hydrate: ["kernel", "memory"],
      skippedFresh: ["kernel", "documents", "contextSources"]
    });
    tracker.invalidateTables(["documents"]);

    const snapshot = tracker.snapshotTelemetry();
    expect(snapshot.scopeKey).toBe("ws/proj");
    expect(snapshot.facets.documents).toEqual({
      hydrated: 1,
      skippedFresh: 1,
      failed: 0,
      invalidatedLocal: 1,
      lastHydratedAt: "2026-07-12T10:00:00.000Z"
    });
    expect(snapshot.facets.memory).toMatchObject({
      hydrated: 0,
      skippedFresh: 0,
      failed: 1,
      invalidatedLocal: 0
    });
  });

  it("returns immutable, fully pinned snapshots and publishes the latest process-local view", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 60_000, alwaysFresh: [] });
    tracker.stampHydrated("scope-a", ["skills"], []);
    const snapshot = tracker.snapshotTelemetry();
    snapshot.facets.skills.hydrated = 99;

    expect(tracker.snapshotTelemetry().facets.skills.hydrated).toBe(1);
    expect(snapshotProcessFacetFreshnessTelemetry().facets.skills.hydrated).toBe(1);
    expect(Object.keys(tracker.snapshotTelemetry().facets)).toContain("executionControl");
  });

  it("records completed hydration without inventing a timestamp when the clock becomes unreadable", () => {
    const base = Date.now();
    let time = base;
    const tracker = new FacetFreshnessTracker({ ttlMs: 60_000, alwaysFresh: [], now: () => time });
    tracker.stampHydrated("a", ["documents", "contextSources"], []);
    time = NaN;
    expect(() => tracker.stampHydrated("a", ["documents", "contextSources"], [])).not.toThrow();
    const snapshot = tracker.snapshotTelemetry();
    for (const section of ["documents", "contextSources"] as const) {
      expect(snapshot.facets[section]).toMatchObject({ hydrated: 2, failed: 0 });
      expect(snapshot.facets[section].lastHydratedAt).toBeUndefined();
      expect(snapshotProcessFacetFreshnessTelemetry().facets[section]).toEqual(snapshot.facets[section]);
    }
    time = base + 1;
    expect(tracker.describe("a").facets.documents.stampedAt).toBeNull();
    tracker.stampHydrated("a", ["documents"], []);
    expect(tracker.snapshotTelemetry().facets.documents.lastHydratedAt).toBe(new Date(time).toISOString());
    expect(tracker.describe("a").facets.documents.stampedAt).toBe(new Date(time).toISOString());
  });

  it("counts semantic invalidations without attributing physical kernel refreshes", () => {
    const tracker = new FacetFreshnessTracker({ ttlMs: 60_000, alwaysFresh: [] });

    tracker.invalidateSections(["memory"]);
    let facets = tracker.snapshotTelemetry().facets;
    expect(facets.memory.invalidatedLocal).toBe(1);
    expect(facets.kernel.invalidatedLocal).toBe(0);
    expect(facets.documents.invalidatedLocal).toBe(0);

    tracker.invalidateSections(["knowledge"]);
    facets = tracker.snapshotTelemetry().facets;
    expect(facets.knowledge.invalidatedLocal).toBe(1);
    expect(facets.documents.invalidatedLocal).toBe(1);
    expect(facets.memory.invalidatedLocal).toBe(2);
    expect(facets.handoffs.invalidatedLocal).toBe(1);
    expect(facets.kernel.invalidatedLocal).toBe(0);
    expect(facets.metrics.invalidatedLocal).toBe(0);

    tracker.invalidateSections(["kernel"]);
    facets = tracker.snapshotTelemetry().facets;
    expect(facets.kernel.invalidatedLocal).toBe(1);
    expect(facets.documents.invalidatedLocal).toBe(1);
    expect(facets.metrics.invalidatedLocal).toBe(0);

    tracker.invalidateSections("all");
    facets = tracker.snapshotTelemetry().facets;
    expect(facets.kernel.invalidatedLocal).toBe(2);
    expect(facets.memory.invalidatedLocal).toBe(3);
    expect(facets.metrics.invalidatedLocal).toBe(1);
  });
});
