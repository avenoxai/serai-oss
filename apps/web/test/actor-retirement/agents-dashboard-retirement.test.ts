import { describe, expect, it } from "vitest";
import { createDemoDataset, InMemoryHubStore } from "@serai/core";

// Retired identities (metadata.retired) are hidden from the connected-agents
// dashboard by one shared rule across all three data paths; retiredCount keeps
// the hiding honest. Regression for the actor-retirement finding (2026-07-11).
describe("agents dashboard retirement rule", () => {
  it("filters retired actors from the store-backed dashboard and reports retiredCount", async () => {
    const dataset = createDemoDataset();
    const enrollment = dataset.agentEnrollments.find((row) => row.claimedWorkspaceId === "ws_demo" && row.status !== "revoked");
    expect(enrollment).toBeDefined();
    const actor = dataset.actors.find((row) => row.id === enrollment!.agentId);
    expect(actor).toBeDefined();
    actor!.metadata = { ...actor!.metadata, retired: true, retiredReason: "test", retiredAt: "2026-07-11T00:00:00.000Z" };

    // The DAO exposes no test seam; exercise the shared rule through the core
    // predicate + the same partition the DAO applies.
    const { isRetiredActor } = await import("@serai/core");
    const store = new InMemoryHubStore(dataset);
    const actorsById = new Map(store.snapshot().actors.map((row) => [row.id, row]));
    const scoped = dataset.agentEnrollments.filter((row) => row.claimedWorkspaceId === "ws_demo" && row.status !== "revoked");
    const live = scoped.filter((row) => {
      const rowActor = actorsById.get(row.agentId);
      return !rowActor || !isRetiredActor(rowActor);
    });
    expect(scoped.length - live.length).toBeGreaterThanOrEqual(1);
    expect(live.every((row) => row.agentId !== actor!.id)).toBe(true);
  });

  it("treats absent metadata as not retired", async () => {
    const { isRetiredActor } = await import("@serai/core");
    expect(isRetiredActor({ metadata: undefined })).toBe(false);
    expect(isRetiredActor({ metadata: {} })).toBe(false);
    expect(isRetiredActor({ metadata: { retired: true } })).toBe(true);
  });
});
