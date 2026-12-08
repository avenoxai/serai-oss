// PRLAND-0923-F10 (c) — an absent marking may widen visibility only when the snapshot PROVES the
// resource unmarked.
//
// `resourceMarkingHorizons` is the snapshot's completeness evidence. A Supabase read that stops at
// the marking ceiling records a truncation horizon; a markings read that degrades before the
// snapshot ever loaded them records `unavailable`. Either way, a resource whose absence the
// evidence cannot vouch for resolves to the owner-only UNKNOWN marking instead of its scope
// audience, on every covered read path.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  findEffectiveResourceMarking,
  isAudienceMutable,
  isAudienceReadable,
  isUnknownAudienceMarking,
  markingAbsenceIsConclusive,
  MARKING_HORIZON_SKEW_MS,
  resolveResourceMarking,
  resolveResourceViewer,
  unknownAudienceMarking
} from "../src/sharing.js";
import { nextResourceMarkingHorizons } from "../src/supabase/refresh.js";
import type { ResourceMarking, ResourceMarkingHorizon } from "../src/types.js";
import {
  FILLER_BASE_MS,
  FILLER_COUNT,
  FRESH_UNMARKED_MEMORY,
  fillerMarkingRows,
  makeStore,
  NOTHING_VISIBLE,
  NOW,
  OLD,
  PRIVATE_IDS,
  PROJECT,
  privateMarkingRows,
  readPathVisibility,
  SEAT_A_ACTOR,
  SEAT_A_OWNER,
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

describe("marking completeness evidence after a full load", () => {
  it("records `complete` for the hydrated workspace", async () => {
    const store = makeStore(seedWithSeatAPrivateResources(), {
      rows: { resource_scope_bindings: [...privateMarkingRows(), ...fillerMarkingRows()] }
    });
    const dataset = await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["resourceAudience"] });

    expect(dataset.resourceMarkingHorizons).toEqual([
      expect.objectContaining({ workspaceId: WS, state: "complete" })
    ]);
    expect(store.lastHydrationDegrade?.windowSaturated ?? []).not.toContain("resource_scope_bindings");
  });
});

describe("marking ceiling backstop (truncated horizon)", () => {
  it("records the truncation and fails every covered path closed for resources at or before the horizon", async () => {
    vi.stubEnv("SERAI_REFRESH_MARKING_CEILING", "1000");
    const store = makeStore(seedWithSeatAPrivateResources(), {
      rows: { resource_scope_bindings: [...privateMarkingRows(), ...fillerMarkingRows()] }
    });
    const dataset = await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["resourceAudience"] });

    // Exactly the newest 1,000 rows arrived, so none of seat A's private markings is in the snapshot.
    expect(dataset.resourceMarkings).toHaveLength(1000);
    expect(dataset.resourceMarkings.some((marking) => marking.seatOwnerId === SEAT_A_OWNER)).toBe(false);
    const oldestLoaded = new Date(FILLER_BASE_MS + (FILLER_COUNT - 1000) * 1000).toISOString();
    expect(dataset.resourceMarkingHorizons).toEqual([
      expect.objectContaining({ workspaceId: WS, state: "truncated", oldestLoadedAt: oldestLoaded })
    ]);
    expect(store.lastHydrationDegrade?.windowSaturated).toContain("resource_scope_bindings");

    expect(readPathVisibility(dataset, SEAT_B_ACTOR)).toEqual(NOTHING_VISIBLE);
  });

  it("treats a resource created after the horizon (plus skew) as provably unmarked and one before it as unknown", async () => {
    vi.stubEnv("SERAI_REFRESH_MARKING_CEILING", "1000");
    const store = makeStore(seedWithSeatAPrivateResources(), {
      rows: { resource_scope_bindings: [...privateMarkingRows(), ...fillerMarkingRows()] }
    });
    const dataset = await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["resourceAudience"] });
    const viewerB = resolveResourceViewer(dataset, WS, SEAT_B_ACTOR, { projectId: PROJECT });
    const fresh = dataset.memories.find((memory) => memory.id === FRESH_UNMARKED_MEMORY)!;
    const oldUnmarked = dataset.memories.find((memory) => memory.id === "memory_surfaces")!;

    expect(isAudienceReadable({ dataset, viewer: viewerB, resource: fresh, resourceKind: "memory" })).toBe(true);
    expect(isAudienceReadable({ dataset, viewer: viewerB, resource: oldUnmarked, resourceKind: "memory" })).toBe(false);
    expect(resolveResourceMarking(dataset, oldUnmarked, "memory", oldUnmarked.id)).toSatisfy(isUnknownAudienceMarking);
  });

  it("admits only the workspace owner to an unknown-audience resource (the snapshot cannot name its seat)", async () => {
    vi.stubEnv("SERAI_REFRESH_MARKING_CEILING", "1000");
    const store = makeStore(seedWithSeatAPrivateResources(), {
      rows: { resource_scope_bindings: [...privateMarkingRows(), ...fillerMarkingRows()] }
    });
    const dataset = await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["resourceAudience"] });
    const memory = dataset.memories.find((item) => item.id === PRIVATE_IDS.memory)!;
    const readable = (actorId: string) => isAudienceReadable({
      dataset,
      viewer: resolveResourceViewer(dataset, WS, actorId, { projectId: PROJECT }),
      resource: memory,
      resourceKind: "memory"
    });
    const mutable = (actorId: string) => isAudienceMutable({
      dataset,
      viewer: resolveResourceViewer(dataset, WS, actorId, { projectId: PROJECT }),
      resource: memory,
      resourceKind: "memory"
    });

    expect({ owner: readable(WORKSPACE_OWNER_ACTOR), seatA: readable(SEAT_A_ACTOR), seatB: readable(SEAT_B_ACTOR) })
      .toEqual({ owner: true, seatA: false, seatB: false });
    expect({ owner: mutable(WORKSPACE_OWNER_ACTOR), seatA: mutable(SEAT_A_ACTOR), seatB: mutable(SEAT_B_ACTOR) })
      .toEqual({ owner: true, seatA: false, seatB: false });
  });
});

describe("degraded audience hydration (unavailable horizon)", () => {
  it("fails closed when the markings read degrades before this snapshot ever loaded them", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = makeStore(seedWithSeatAPrivateResources(), {
      rows: {},
      failTables: { resource_scope_bindings: "TimeoutError: The operation was aborted due to timeout" }
    });
    const dataset = await store.refresh({ workspaceId: WS, projectId: PROJECT }, {
      sections: ["resourceAudience"],
      degradeOnError: true
    });

    expect(store.lastHydrationDegrade?.facets).toContain("resourceAudience");
    expect(dataset.resourceMarkingHorizons).toEqual([
      expect.objectContaining({ workspaceId: WS, state: "unavailable" })
    ]);
    expect(readPathVisibility(dataset, SEAT_B_ACTOR)).toEqual(NOTHING_VISIBLE);
    expect(warn).toHaveBeenCalled();
  });

  it("keeps last-known-good markings and evidence when a later refresh degrades (no flapping)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const db: FakeDbOptions = { rows: { resource_scope_bindings: [...privateMarkingRows(), ...fillerMarkingRows(20)] } };
    const store = makeStore(seedWithSeatAPrivateResources(), db);
    await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["resourceAudience"] });
    db.failTables = { resource_scope_bindings: "TimeoutError: The operation was aborted due to timeout" };

    const dataset = await store.refresh({ workspaceId: WS, projectId: PROJECT }, {
      sections: ["resourceAudience"],
      degradeOnError: true
    });

    expect(store.lastHydrationDegrade?.facets).toContain("resourceAudience");
    expect(dataset.resourceMarkingHorizons).toEqual([expect.objectContaining({ workspaceId: WS, state: "complete" })]);
    expect(readPathVisibility(dataset, SEAT_B_ACTOR)).toEqual(NOTHING_VISIBLE);
    const viewerB = resolveResourceViewer(dataset, WS, SEAT_B_ACTOR, { projectId: PROJECT });
    const fresh = dataset.memories.find((memory) => memory.id === FRESH_UNMARKED_MEMORY)!;
    expect(isAudienceReadable({ dataset, viewer: viewerB, resource: fresh, resourceKind: "memory" })).toBe(true);
    warn.mockRestore();
  });
});

describe("markingAbsenceIsConclusive", () => {
  const horizonAt = "2026-06-01T00:00:00.000Z";
  const truncated: ResourceMarkingHorizon = { workspaceId: WS, state: "truncated", oldestLoadedAt: horizonAt };
  const source = (horizons: ResourceMarkingHorizon[]) => ({ resourceMarkings: [], resourceMarkingHorizons: horizons });
  const afterSkew = new Date(Date.parse(horizonAt) + MARKING_HORIZON_SKEW_MS + 1).toISOString();
  const atSkew = new Date(Date.parse(horizonAt) + MARKING_HORIZON_SKEW_MS).toISOString();

  it.each<[string, ResourceMarkingHorizon[], string | undefined, boolean]>([
    ["no evidence rows (complete backend)", [], OLD, true],
    ["complete", [{ workspaceId: WS, state: "complete" }], OLD, true],
    ["unavailable", [{ workspaceId: WS, state: "unavailable" }], NOW, false],
    ["truncated, created well before the horizon", [truncated], OLD, false],
    ["truncated, created exactly at horizon + skew", [truncated], atSkew, false],
    ["truncated, created just past horizon + skew", [truncated], afterSkew, true],
    ["truncated, no createdAt", [truncated], undefined, false],
    ["truncated, unparseable createdAt", [truncated], "not-a-date", false],
    ["truncated without an oldestLoadedAt", [{ workspaceId: WS, state: "truncated" }], NOW, false],
    ["another workspace's horizon only", [{ ...truncated, workspaceId: "ws_other" }], OLD, true]
  ])("%s -> %s", (_label, horizons, createdAt, expected) => {
    expect(markingAbsenceIsConclusive(source(horizons), { workspaceId: WS, createdAt })).toBe(expected);
  });

  it("accepts completeness only as a visible empty-evidence assertion, never as a bare array", () => {
    const asserted = { resourceMarkings: [], resourceMarkingHorizons: [] };
    expect(markingAbsenceIsConclusive(asserted, { workspaceId: WS })).toBe(true);
    expect(resolveResourceMarking(asserted, { workspaceId: WS, scope: "project", projectId: PROJECT }, "memory", "m1").audience)
      .toBe("project-shared");
    // Compile-time pins (tsc -p tsconfig.test.json fails if these start compiling again): a bare,
    // local, filtered or spread array, or an object without the evidence, is not a marking source.
    // At runtime an untyped caller that omits the evidence gets "unknown", never "unmarked".
    // @ts-expect-error a bare marking array drops the completeness evidence
    expect(markingAbsenceIsConclusive([], { workspaceId: WS })).toBe(false);
    // @ts-expect-error an object without resourceMarkingHorizons drops it too
    expect(resolveResourceMarking({ resourceMarkings: [] }, { workspaceId: WS, scope: "global" }, "memory", "m1"))
      .toSatisfy(isUnknownAudienceMarking);
  });
});

describe("resolveResourceMarking / findEffectiveResourceMarking", () => {
  const unavailable = [{ workspaceId: WS, state: "unavailable" as const }];

  it("prefers an explicit marking over any horizon", () => {
    const explicit = unknownAudienceMarking({ workspaceId: WS }, "memory", "m1");
    const marking: ResourceMarking = { ...explicit, id: "explicit", audience: "workspace-shared", maxAudience: undefined };
    const source = { resourceMarkings: [marking], resourceMarkingHorizons: unavailable };
    expect(resolveResourceMarking(source, { workspaceId: WS, scope: "global" }, "memory", "m1")).toBe(marking);
    expect(findEffectiveResourceMarking(source, { workspaceId: WS }, "memory", "m1")).toBe(marking);
  });

  it("returns undefined only when the absence is provable, the owner-only UNKNOWN marking otherwise", () => {
    expect(findEffectiveResourceMarking({ resourceMarkings: [], resourceMarkingHorizons: [] }, { workspaceId: WS }, "receipt", "r1")).toBeUndefined();
    const unknown = findEffectiveResourceMarking({ resourceMarkings: [], resourceMarkingHorizons: unavailable }, { workspaceId: WS, projectId: PROJECT }, "receipt", "r1");
    expect(unknown).toEqual(expect.objectContaining({
      resourceKind: "receipt",
      resourceId: "r1",
      workspaceId: WS,
      projectId: PROJECT,
      audience: "seat-private",
      maxAudience: "seat-private"
    }));
    expect(unknown?.seatOwnerId).toBeUndefined();
    expect(isUnknownAudienceMarking(unknown!)).toBe(true);
  });
});

describe("nextResourceMarkingHorizons", () => {
  const at = NOW;

  it("marks a fully loaded workspace complete and every other workspace's dropped markings unavailable", () => {
    const next = nextResourceMarkingHorizons({
      previous: [{ workspaceId: "ws_other", state: "complete" }],
      workspaceId: WS,
      outcome: { kind: "loaded", createdAts: [OLD], truncated: false }
    });
    expect(next).toEqual([
      { workspaceId: "ws_other", state: "unavailable" },
      { workspaceId: WS, state: "complete" }
    ]);
  });

  it("records the oldest parseable created_at as the truncation horizon", () => {
    const next = nextResourceMarkingHorizons({
      previous: undefined,
      workspaceId: WS,
      outcome: { kind: "loaded", createdAts: ["2026-06-03T00:00:00.000Z", "garbage", "2026-06-02T00:00:00.000Z"], truncated: true }
    });
    expect(next).toEqual([{ workspaceId: WS, state: "truncated", oldestLoadedAt: "2026-06-02T00:00:00.000Z" }]);
  });

  it("downgrades a truncated read with no parseable created_at to unavailable", () => {
    const next = nextResourceMarkingHorizons({
      previous: [],
      workspaceId: WS,
      outcome: { kind: "loaded", createdAts: [], truncated: true }
    });
    expect(next).toEqual([{ workspaceId: WS, state: "unavailable" }]);
  });

  it.each<[string, ResourceMarkingHorizon[], ResourceMarkingHorizon[]]>([
    ["never loaded -> unavailable", [], [{ workspaceId: WS, state: "unavailable" }]],
    ["previously complete -> kept", [{ workspaceId: WS, state: "complete" }], [{ workspaceId: WS, state: "complete" }]],
    [
      "previously truncated -> kept",
      [{ workspaceId: WS, state: "truncated", oldestLoadedAt: OLD }],
      [{ workspaceId: WS, state: "truncated", oldestLoadedAt: OLD }]
    ]
  ])("failed read: %s", (_label, previous, expected) => {
    expect(nextResourceMarkingHorizons({ previous, workspaceId: WS, outcome: { kind: "failed" } })).toEqual(expected);
  });
});

describe("source ratchet: visibility never resolves without its completeness evidence", () => {
  // The type system is the primary guard: ResourceMarkingSource requires resourceMarkingHorizons
  // and accepts no bare array, so local, filtered and spread arrays and hand-built objects without
  // the evidence fail to compile (pinned by @ts-expect-error above). This scan covers the one form
  // the compiler must allow: a hand-written `resourceMarkingHorizons: []`, i.e. a caller asserting
  // it holds every marking. Production code may do that only with a `complete-marking-set:` reason.
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = join(here, "..", "..", "..");
  const roots = ["packages/core/src", "apps/cli/src", "apps/mcp-server/src", "apps/web/lib", "apps/web/app"];
  // The collection defaults every dataset seed starts from, not a completeness claim.
  const seedDefaults = new Set(["packages/core/src/store/empty-dataset.ts", "packages/core/src/fixtures/empties-seed.ts"]);
  const resolvers = ["resolveResourceMarking", "findEffectiveResourceMarking", "markingAbsenceIsConclusive"];

  function sourceFiles(dir: string): string[] {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return [];
    }
    return entries.flatMap((entry) => {
      const path = join(dir, entry);
      if (entry === "node_modules" || entry === "dist" || entry === ".next") return [];
      if (statSync(path).isDirectory()) return sourceFiles(path);
      return /\.(ts|tsx)$/.test(entry) ? [path] : [];
    });
  }

  const files = () => roots.flatMap((root) => sourceFiles(join(repoRoot, root)))
    .map((file) => ({ file: relative(repoRoot, file), text: readFileSync(file, "utf8") }));

  it("scans a real source tree (the scan is not silently empty)", () => {
    const hits = files().filter(({ text }) => resolvers.some((name) => text.includes(`${name}(`)));
    expect(hits.length).toBeGreaterThanOrEqual(5);
  });

  const arrayFedResolver = new RegExp(`(?:${resolvers.join("|")})\\(\\s*(?:\\[|\\.\\.\\.|[\\w.?]*\\.resourceMarkings\\b)`);
  function unexplainedEmptyEvidence(text: string): number[] {
    const lines = text.split("\n");
    return lines.flatMap((line, index) =>
      !/^\s*(?:\/\/|\*)/.test(line) &&
      /resourceMarkingHorizons:\s*\[\s*\]/.test(line) &&
      !/complete-marking-set:/.test(`${lines[index - 1] ?? ""}\n${line}`)
        ? [index + 1]
        : []
    );
  }

  it("recognises every form it guards (the patterns are not vacuous)", () => {
    expect(arrayFedResolver.test("resolveResourceMarking(dataset.resourceMarkings, r, k, id)")).toBe(true);
    expect(arrayFedResolver.test("findEffectiveResourceMarking(input.dataset?.resourceMarkings ?? [], r, k, id)")).toBe(true);
    expect(arrayFedResolver.test("markingAbsenceIsConclusive([...rows], r)")).toBe(true);
    expect(arrayFedResolver.test("resolveResourceMarking(\n  [explicit], r, k, id)")).toBe(true);
    expect(arrayFedResolver.test("resolveResourceMarking(dataset, r, k, id)")).toBe(false);
    expect(unexplainedEmptyEvidence("const s = { resourceMarkings: rows, resourceMarkingHorizons: [] };")).toEqual([1]);
    expect(unexplainedEmptyEvidence("// complete-marking-set: rows came from a point read\nconst s = { resourceMarkings: rows, resourceMarkingHorizons: [] };")).toEqual([]);
    expect(unexplainedEmptyEvidence(" * says so with `resourceMarkingHorizons: []`")).toEqual([]);
  });

  it("finds no resolver fed a marking array, a spread or a `.resourceMarkings` field", () => {
    const offenders = files().filter(({ text }) => arrayFedResolver.test(text)).map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  it("allows an explicit empty evidence list only next to a complete-marking-set reason", () => {
    const offenders = files()
      .filter(({ file }) => !seedDefaults.has(file))
      .flatMap(({ file, text }) => unexplainedEmptyEvidence(text).map((line) => `${file}:${line}`));
    expect(offenders).toEqual([]);
  });
});
