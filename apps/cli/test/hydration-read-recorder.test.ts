import { describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";

import { commandVariantFor } from "../src/dispatch/helpers.js";
import { hydrationCollectionFacets, hydrationDispatchSpellings, recordHydrationReads } from "./helpers/hydration-read-recorder.js";

// GPF A3 (re-ported onto main 2026-09-26): self-tests for the hydration read recorder that
// hydration-dispatch-observed.test.ts and the recovery proofs in invocation-resume.test.ts use.

describe("hydration read recorder", () => {
  it("derives collection ownership from the production Supabase refresh, not from command diets", () => {
    const ownership = hydrationCollectionFacets();
    expect([...ownership.get("actors") ?? []]).toEqual(["kernel"]);
    expect([...ownership.get("memories") ?? []]).toEqual(["memory"]);
    // A derived guard (`applyExecutionControl`) resolves through its initializer.
    expect([...ownership.get("workflowTasks") ?? []]).toEqual(["executionControl"]);
    // Both window and full observation reads own the same resident collection.
    expect([...ownership.get("skillForgeObservations") ?? []].sort()).toEqual(["skillForgeObservationWindow", "skillForgeObservations"]);
  });

  it("maps a guarded assignment and ignores an unguarded one", () => {
    const ownership = hydrationCollectionFacets([
      "const applyThing = apply.goals || apply.memory;",
      "if (apply.kernel) ctx.dataset.actors = [];",
      "if (applyThing) { ctx.dataset.goalProfiles = []; }",
      "if (shouldRefreshSection(selectedSections, \"resourceAudience\")) ctx.dataset.horizons = []; else ctx.dataset.horizons = [];",
      "ctx.dataset.unguarded = [];"
    ].join("\n"));
    expect([...ownership.get("actors") ?? []]).toEqual(["kernel"]);
    expect([...ownership.get("goalProfiles") ?? []].sort()).toEqual(["goals", "memory"]);
    expect([...ownership.get("horizons") ?? []]).toEqual(["resourceAudience"]);
    expect(ownership.has("unguarded")).toBe(false);
  });

  it("models the live refresh adding resourceAudience to a diet that hydrates gated rows", () => {
    const recorder = recordHydrationReads(new InMemoryHubStore(createDemoDataset()));
    try {
      void recorder.store.snapshot().resourceMarkings;
      expect(recorder.violations(["kernel"])).toEqual([expect.stringContaining("resourceMarkings:")]);
      // `skills` is audience-gated: the live refresh reads markings alongside it.
      expect(recorder.violations(["kernel", "skills"])).toEqual([]);
      expect(recorder.violations(["kernel", "capabilities"])).toEqual([expect.stringContaining("resourceMarkings:")]);
    } finally { recorder.restore(); }
  });

  it("observes a deliberate out-of-diet read, fails closed on an undeclared diet and on an unmapped collection", () => {
    const recorder = recordHydrationReads(new InMemoryHubStore(createDemoDataset()));
    try {
      void recorder.store.snapshot().memories;
      expect([...recorder.reads]).toEqual(["memories"]);
      expect(recorder.violations(["kernel"])).toEqual([expect.stringMatching(/^memories: observed memory outside declared kernel$/)]);
      expect(recorder.violations(["kernel", "memory"])).toEqual([]);
      // An alias facet selects its children exactly as the live refresh does.
      recorder.reset();
      void recorder.store.snapshot().workflowTasks;
      expect(recorder.violations(["kernel", "execution"])).toEqual([]);
      expect(recorder.violations(["kernel", "executionEvents"])).toEqual([expect.stringContaining("workflowTasks:")]);
      expect(recorder.violations(undefined)).toEqual(["command has no declared hydration diet"]);
      recorder.reset();
      void (recorder.store.snapshot() as unknown as Record<string, unknown>).futureUnmappedCollection;
      expect(recorder.violations(["kernel"])).toEqual(["futureUnmappedCollection: no production hydration ownership mapping"]);
      // A resident adapter read is excluded only when named explicitly.
      expect(recorder.violations(["kernel"], ["futureUnmappedCollection"])).toEqual([]);
    } finally { recorder.restore(); }
  });

  it("restores the real backing dataset so later reads are no longer recorded", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const recorder = recordHydrationReads(store);
    recorder.restore();
    void store.snapshot().memories;
    expect([...recorder.reads]).toEqual([]);
  });

  it("derives colon verbs' argv spellings from the real parser only", () => {
    const spellings = hydrationDispatchSpellings(["memory:list", "whoami"], commandVariantFor);
    expect(spellings.map((row) => row.label)).toEqual(["memory:list", "memory list", "whoami"]);
  });
});
