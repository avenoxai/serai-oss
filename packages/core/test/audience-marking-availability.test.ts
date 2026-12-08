// PRLAND-0923-F10 round 2, F4 — the fail-closed audience fallback must not cost more availability
// than the evidence actually lost.
//
// - The marking horizon is decided by the resource_scope_bindings read itself. A sibling audience
//   table (here resource_contributors) timing out used to discard a complete marking set and make
//   the whole workspace owner-only.
// - Catalog and connection kinds (tool, integration, mcp-connection, context-source) are never
//   marked by any hub write path and carry no creation time; an unprovable absence keeps their
//   scope audience, so one degraded read cannot switch the tool catalog off for non-owner seats.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listToolsForContext, resolveToolAccessForActor } from "../src/context/tools.js";
import { findEffectiveResourceMarking, markingAbsenceIsConclusive, resolveResourceMarking } from "../src/sharing.js";
import type { HubDataset, ResourceMarkingHorizon } from "../src/types.js";
import {
  fillerMarkingRows,
  makeStore,
  NOTHING_VISIBLE,
  NOW,
  PROJECT,
  privateMarkingRows,
  readPathVisibility,
  SEAT_A_ACTOR,
  SEAT_B_ACTOR,
  seedWithSeatAPrivateResources,
  WORKSPACE_OWNER_ACTOR,
  WS
} from "./helpers/audience-marking-fixture.js";

const TIMEOUT = "TimeoutError: The operation was aborted due to timeout";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function toolView(dataset: HubDataset, actorId: string): { listed: number; hiddenCoreTool: boolean } {
  const surface = dataset.actors.find((actor) => actor.id === actorId)!.surface;
  const listed = listToolsForContext(dataset, { workspaceId: WS, projectId: PROJECT, actorId, surface }).length;
  const access = resolveToolAccessForActor(dataset, { workspaceId: WS, projectId: PROJECT, actorId, surface, toolName: "hub.get_context" });
  return { listed, hiddenCoreTool: access.decision === "hidden" };
}

describe("a sibling audience table failing (review probe P7)", () => {
  it("keeps the complete marking set: private rows stay hidden, the tool catalog stays visible", async () => {
    const seed = seedWithSeatAPrivateResources();
    const baseline = {
      seatA: toolView(seed, SEAT_A_ACTOR),
      seatB: toolView(seed, SEAT_B_ACTOR)
    };
    expect(baseline.seatB.listed).toBeGreaterThan(0);

    const store = makeStore(seed, {
      rows: { resource_scope_bindings: [...privateMarkingRows(), ...fillerMarkingRows(20)] },
      failTables: { resource_contributors: TIMEOUT }
    });
    const dataset = await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["resourceAudience"], degradeOnError: true });

    expect(store.lastHydrationDegrade?.facets).toContain("resourceAudience");
    expect(dataset.resourceMarkings).toHaveLength(24);
    expect(dataset.resourceMarkingHorizons).toEqual([expect.objectContaining({ workspaceId: WS, state: "complete" })]);
    expect(readPathVisibility(dataset, SEAT_B_ACTOR)).toEqual(NOTHING_VISIBLE);
    expect({ seatA: toolView(dataset, SEAT_A_ACTOR), seatB: toolView(dataset, SEAT_B_ACTOR) }).toEqual(baseline);
  });
});

describe("the markings read itself failing on a cold store", () => {
  it("fails seat A's private rows closed but keeps the tool catalog for every seat", async () => {
    const seed = seedWithSeatAPrivateResources();
    const baselineB = toolView(seed, SEAT_B_ACTOR);
    const store = makeStore(seed, {
      rows: {},
      failTables: { resource_scope_bindings: TIMEOUT }
    });
    const dataset = await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["resourceAudience"], degradeOnError: true });

    expect(dataset.resourceMarkingHorizons).toEqual([expect.objectContaining({ workspaceId: WS, state: "unavailable" })]);
    expect(readPathVisibility(dataset, SEAT_B_ACTOR)).toEqual(NOTHING_VISIBLE);
    expect(toolView(dataset, SEAT_B_ACTOR)).toEqual(baselineB);
    expect(toolView(dataset, SEAT_A_ACTOR).hiddenCoreTool).toBe(false);
    expect(toolView(dataset, WORKSPACE_OWNER_ACTOR).hiddenCoreTool).toBe(false);
  });

  it("keeps the catalog through a refresh that never read markings, too", async () => {
    const seed = seedWithSeatAPrivateResources();
    const baselineB = toolView(seed, SEAT_B_ACTOR);
    const store = makeStore(seed, { rows: {} });
    // kernel+host reads no catalog rows, so the seed's catalog stays in the snapshot.
    const dataset = await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["kernel", "host"] });

    expect(dataset.resourceMarkingHorizons).toEqual([expect.objectContaining({ workspaceId: WS, state: "unavailable" })]);
    expect(toolView(dataset, SEAT_B_ACTOR)).toEqual(baselineB);
  });
});

describe("the ceiling (truncated horizon)", () => {
  it("keeps tools, which carry no creation time, visible to non-owner seats", async () => {
    vi.stubEnv("SERAI_REFRESH_MARKING_CEILING", "10");
    const seed = seedWithSeatAPrivateResources();
    const baselineB = toolView(seed, SEAT_B_ACTOR);
    const store = makeStore(seed, { rows: { resource_scope_bindings: [...privateMarkingRows(), ...fillerMarkingRows(20)] } });
    const dataset = await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["resourceAudience"] });

    expect(dataset.resourceMarkingHorizons).toEqual([expect.objectContaining({ workspaceId: WS, state: "truncated" })]);
    expect(toolView(dataset, SEAT_B_ACTOR)).toEqual(baselineB);
  });
});

describe("the catalog-kind exemption", () => {
  const unavailable: ResourceMarkingHorizon[] = [{ workspaceId: WS, state: "unavailable" }];
  const source = { resourceMarkings: [], resourceMarkingHorizons: unavailable };

  it.each(["tool", "integration", "mcp-connection", "context-source"] as const)(
    "%s: an unprovable absence keeps the scope audience",
    (kind) => {
      expect(markingAbsenceIsConclusive(source, { workspaceId: WS }, kind)).toBe(true);
      expect(resolveResourceMarking(source, { workspaceId: WS, scope: "project", projectId: PROJECT }, kind, "r1").audience)
        .toBe("project-shared");
      expect(findEffectiveResourceMarking(source, { workspaceId: WS }, kind, "r1")).toBeUndefined();
    }
  );

  it.each(["memory", "skill", "document", "receipt", "fact"] as const)(
    "%s: an unprovable absence still fails closed",
    (kind) => {
      expect(markingAbsenceIsConclusive(source, { workspaceId: WS, createdAt: NOW }, kind)).toBe(false);
      expect(resolveResourceMarking(source, { workspaceId: WS, scope: "project", projectId: PROJECT }, kind, "r1").audience)
        .toBe("seat-private");
    }
  );

  it("still honours an explicit marking of an exempt kind", () => {
    const explicit = {
      id: "m_tool", workspaceId: WS, resourceKind: "tool" as const, resourceId: "tool_private",
      audience: "seat-private" as const, seatOwnerId: "user_ayse", createdAt: NOW, updatedAt: NOW
    };
    expect(resolveResourceMarking({ resourceMarkings: [explicit], resourceMarkingHorizons: unavailable },
      { workspaceId: WS, scope: "project", projectId: PROJECT }, "tool", "tool_private")).toBe(explicit);
  });
});
