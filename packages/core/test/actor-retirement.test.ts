import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isRetiredActor } from "../src/actors.js";
import { buildContextBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import type { HubDataset } from "../src/types.js";

function datasetWithRetiredCodex(): HubDataset {
  const dataset = createDemoDataset();
  const active = dataset.actors.find((actor) => actor.id === "agent_codex");
  if (!active) throw new Error("demo dataset is missing the Codex actor");

  dataset.actors.push({
    ...active,
    id: "agent_codex_retired",
    displayName: "Retired Codex",
    metadata: {
      ...active.metadata,
      retired: true,
      retiredReason: "duplicate B1 identity",
      retiredAt: "2026-07-11T00:00:00.000Z"
    }
  });
  return dataset;
}

describe("retired actor resolution", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-11T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("excludes retired identities from implicit surface resolution without affecting the active actor", () => {
    const dataset = datasetWithRetiredCodex();
    const bundle = buildContextBundle(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      surface: "codex"
    });
    expect(bundle.actor?.id).toBe("agent_codex");
  });

  it("recognizes only truthy retirement metadata", () => {
    const dataset = datasetWithRetiredCodex();
    const active = dataset.actors.find((actor) => actor.id === "agent_codex")!;
    const retired = dataset.actors.find((actor) => actor.id === "agent_codex_retired")!;

    expect(isRetiredActor(active)).toBe(false);
    expect(isRetiredActor(retired)).toBe(true);
  });

  it("still hydrates a retired identity when it is explicitly addressed by actorId", () => {
    const bundle = buildContextBundle(datasetWithRetiredCodex(), {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex_retired",
      surface: "codex"
    });

    expect(bundle.actor).toMatchObject({
      id: "agent_codex_retired",
      displayName: "Retired Codex",
      metadata: { retired: true }
    });
    expect(bundle.connectionContract.actorId).toBe("agent_codex_retired");
  });
});

describe("resolveActorForSurface retirement", () => {
  it("resolves the active actor when a retired identity shares the surface", async () => {
    const { resolveActorForSurface } = await import("../src/context/scope.js");
    const dataset = datasetWithRetiredCodex();
    const resolution = resolveActorForSurface(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex" });
    // Without the retirement filter this is `ambiguous` (two codex-surface actors)
    // and implicit resolution returns NO actor.
    expect(resolution).toEqual({ actorId: "agent_codex" });
  });

  it("keeps surface resolution unbound-ambiguous for two ACTIVE same-surface actors", async () => {
    const { resolveActorForSurface } = await import("../src/context/scope.js");
    const dataset = datasetWithRetiredCodex();
    const retired = dataset.actors.find((actor) => actor.id === "agent_codex_retired")!;
    retired.metadata = { ...retired.metadata, retired: false };
    const resolution = resolveActorForSurface(dataset, { workspaceId: "ws_demo", projectId: "proj_serai", surface: "codex" });
    expect(resolution).toMatchObject({ unbound: true, reason: "ambiguous" });
  });
});
