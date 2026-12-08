// PRLAND-0923-F10 (a) — Supabase hydrates EVERY audience marking.
//
// `resource_scope_bindings` used to arrive through the generic newest-first row window (1,000 rows
// per workspace). A marking older than the window was absent from the snapshot, the resource read
// as UNMARKED, and dual-read resolved it to the resource's scope audience — wider than
// seat-private — so an old seat-private memory, document, skill or receipt leaked to every seat in
// its scope. The PostgREST double truncates exactly like the live windowed read did.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isAudienceReadable, resolveResourceViewer } from "../src/sharing.js";
import { REFRESH_MARKING_CEILING, refreshMarkingCeiling } from "../src/store/refresh-window.js";
import {
  FILLER_COUNT,
  fillerMarkingRows,
  makeStore,
  NOTHING_VISIBLE,
  NOW,
  PRIVATE_IDS,
  PROJECT,
  privateMarkingRows,
  readPathVisibility,
  SEAT_A_ACTOR,
  SEAT_B_ACTOR,
  seedWithSeatAPrivateResources,
  WORKSPACE_OWNER_ACTOR,
  WS,
  type FakeDbOptions
} from "./helpers/audience-marking-fixture.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Supabase audience hydration past the old 1,000-row window", () => {
  it("loads every marking, so seat A's old private resources stay hidden from seat B on every read path", async () => {
    const queries: NonNullable<FakeDbOptions["queries"]> = [];
    const store = makeStore(seedWithSeatAPrivateResources(), {
      rows: { resource_scope_bindings: [...privateMarkingRows(), ...fillerMarkingRows()] },
      queries
    });

    const dataset = await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["resourceAudience"] });

    // The leak itself is asserted first, so a regression reports WHICH paths expose the rows.
    expect(readPathVisibility(dataset, SEAT_B_ACTOR)).toEqual(NOTHING_VISIBLE);
    expect(dataset.resourceMarkings).toHaveLength(FILLER_COUNT + Object.keys(PRIVATE_IDS).length);
    // The markings read is keyset-paged newest-first, never the 1,000-row window.
    const markingQueries = queries.filter((query) => query.table === "resource_scope_bindings");
    expect(markingQueries.length).toBeGreaterThanOrEqual(2);
    expect(markingQueries.every((query) => query.orders.join(",") === "created_at:desc,id:desc")).toBe(true);
    expect(markingQueries.every((query) => (query.limit ?? 0) <= 1000)).toBe(true);
  });

  it("keeps the owning seat and the workspace owner reading, and genuinely unmarked resources shared", async () => {
    const store = makeStore(seedWithSeatAPrivateResources(), {
      rows: { resource_scope_bindings: [...privateMarkingRows(), ...fillerMarkingRows()] }
    });
    const dataset = await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["resourceAudience"] });

    const owningSeat = readPathVisibility(dataset, SEAT_A_ACTOR);
    expect(owningSeat.isAudienceReadable).toEqual({ memory: true, document: true, skill: true, receipt: true });
    expect(owningSeat.contextMemories).toBe(true);
    expect(owningSeat.documentInventoryAgent).toBe(true);
    expect(owningSeat.documentInventoryWebSession).toBe(true);
    expect(readPathVisibility(dataset, WORKSPACE_OWNER_ACTOR).isAudienceReadable)
      .toEqual({ memory: true, document: true, skill: true, receipt: true });

    const viewerB = resolveResourceViewer(dataset, WS, SEAT_B_ACTOR, { projectId: PROJECT });
    const unmarkedOld = dataset.memories.find((memory) => memory.scope === "project" && memory.id !== PRIVATE_IDS.memory &&
      !dataset.resourceMarkings.some((marking) => marking.resourceId === memory.id))!;
    expect(isAudienceReadable({ dataset, viewer: viewerB, resource: unmarkedOld, resourceKind: "memory" })).toBe(true);
  });

  it("ignores SERAI_REFRESH_ROW_WINDOW_RESOURCE_SCOPE_BINDINGS: narrowing the row window cannot re-window an ACL table", async () => {
    vi.stubEnv("SERAI_REFRESH_ROW_WINDOW_RESOURCE_SCOPE_BINDINGS", "10");
    vi.stubEnv("SERAI_REFRESH_ROW_WINDOW", "10");
    const store = makeStore(seedWithSeatAPrivateResources(), {
      rows: { resource_scope_bindings: [...privateMarkingRows(), ...fillerMarkingRows(50)] }
    });
    const dataset = await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["resourceAudience"] });

    expect(readPathVisibility(dataset, SEAT_B_ACTOR)).toEqual(NOTHING_VISIBLE);
    expect(dataset.resourceMarkings).toHaveLength(50 + Object.keys(PRIVATE_IDS).length);
  });
});

describe("exhaustion is proven by exact count, never by a short page (review F3)", () => {
  it.each<[string, { maxRows?: number; pageSize?: string; countUnsupported?: boolean; fillers: number }]>([
    ["server Max rows 500 below the default page size (largest live workspace: 754)", { maxRows: 500, fillers: 750 }],
    ["SERAI_REFRESH_EVENT_PAGE_SIZE=2000 above a server Max rows of 1000", { maxRows: 1000, pageSize: "2000", fillers: FILLER_COUNT }],
    ["server Max rows 500 and no count served: pages until an empty page", { maxRows: 500, countUnsupported: true, fillers: 750 }]
  ])("%s", async (_label, setup) => {
    if (setup.pageSize) vi.stubEnv("SERAI_REFRESH_EVENT_PAGE_SIZE", setup.pageSize);
    const queries: NonNullable<FakeDbOptions["queries"]> = [];
    const store = makeStore(seedWithSeatAPrivateResources(), {
      rows: { resource_scope_bindings: [...privateMarkingRows(), ...fillerMarkingRows(setup.fillers)] },
      maxRows: setup.maxRows,
      countUnsupported: setup.countUnsupported,
      queries
    });
    const dataset = await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["resourceAudience"] });

    expect(readPathVisibility(dataset, SEAT_B_ACTOR)).toEqual(NOTHING_VISIBLE);
    expect(dataset.resourceMarkings).toHaveLength(setup.fillers + Object.keys(PRIVATE_IDS).length);
    const markingQueries = queries.filter((query) => query.table === "resource_scope_bindings");
    // Only the first page asks for the count; it rides on the same round trip.
    expect(markingQueries.map((query) => query.countRequested)).toEqual(markingQueries.map((_, index) => index === 0));
  });

  it("treats a set that exactly fills the ceiling as complete when the count agrees", async () => {
    vi.stubEnv("SERAI_REFRESH_MARKING_CEILING", String(20 + Object.keys(PRIVATE_IDS).length));
    const store = makeStore(seedWithSeatAPrivateResources(), {
      rows: { resource_scope_bindings: [...privateMarkingRows(), ...fillerMarkingRows(20)] }
    });
    const dataset = await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["resourceAudience"] });
    expect(dataset.resourceMarkings).toHaveLength(24);
    expect(store.lastHydrationDegrade?.windowSaturated ?? []).not.toContain("resource_scope_bindings");
  });
});

describe("refreshMarkingCeiling", () => {
  it.each<[string | undefined, number]>([
    [undefined, REFRESH_MARKING_CEILING],
    ["", REFRESH_MARKING_CEILING],
    ["2500", 2500],
    ["0", REFRESH_MARKING_CEILING],
    ["-4", REFRESH_MARKING_CEILING],
    ["abc", REFRESH_MARKING_CEILING]
  ])("SERAI_REFRESH_MARKING_CEILING=%s -> %s", (raw, expected) => {
    expect(refreshMarkingCeiling(raw === undefined ? {} : { SERAI_REFRESH_MARKING_CEILING: raw })).toBe(expected);
  });

  it("is independent of the generic row window knobs", () => {
    expect(refreshMarkingCeiling({ SERAI_REFRESH_ROW_WINDOW: "5", SERAI_REFRESH_ROW_WINDOW_RESOURCE_SCOPE_BINDINGS: "5" }))
      .toBe(REFRESH_MARKING_CEILING);
  });
});
