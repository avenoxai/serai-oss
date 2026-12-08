import { describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  assessSkillRatingDrought,
  assessSkillRatingDroughtWithStoreCounts,
  skillRatingDroughtDigest,
  SKILL_RATING_DROUGHT_WINDOW_DAYS
} from "../src/skill-adoption.js";
import { createSkillCandidate } from "../src/skills.js";
import { SKILL_RATING_DROUGHT_SDK_IMPACT } from "../src/sdk-evolution.js";
import { setDatasetHydrationDiagnostics } from "../src/store/hydration.js";
import type { HubDataset, SkillImprovementRecommendation, SkillOutcomeEvent } from "../src/types.js";

/**
 * The starved-repair alarm (wave-vq-0924, review D1/D2 and the orchestrator's redesign). It warns
 * only where a rating is wanted — a repair the gardener is waiting to confirm that has gone the
 * whole window without a rating for its skill — and it answers `unknown` whenever the snapshot
 * cannot prove it saw the window: a degraded snapshot, a runtime that loads no outcome events, or
 * a rating window that stops short of the window start. It never reads the receipt or attribution
 * windows, which cover hours and days rather than the window.
 */

const WS = "ws_demo";
const PROJECT = "proj_serai";
const NOW = "2026-09-24T12:00:00.000Z";
const DAY_MS = 24 * 60 * 60 * 1000;
const SCOPE = { workspaceId: WS, projectId: PROJECT };
const SKILL_ID = "skill_drought_repaired";
const SKILL_NAME = "Drought Repaired";

function daysBefore(days: number, minutes = 0): string {
  return new Date(Date.parse(NOW) - days * DAY_MS - minutes * 60_000).toISOString();
}

/** The row the gardener's resolve leaves for a repaired low-effectiveness skill. */
function awaitingRow(overrides: Partial<SkillImprovementRecommendation> & { repairedAt?: string } = {}): SkillImprovementRecommendation {
  const { repairedAt = daysBefore(10), ...rest } = overrides;
  return {
    id: `skill_improve_${rest.skillId ?? SKILL_ID}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    skillId: SKILL_ID,
    skillName: SKILL_NAME,
    sources: [{
      kind: "low-effectiveness",
      detail: "recorded outcomes indicate review is needed (misled 3, stale 1)",
      verification: {
        checkedAt: repairedAt,
        result: "pending-outcome-window",
        detail: "Low-effectiveness needs future outcome data after the repair before it can be confirmed.",
        pendingUntil: new Date(Date.parse(repairedAt) + 14 * DAY_MS).toISOString()
      }
    }],
    verdict: null,
    status: "resolved",
    resolvedAt: repairedAt,
    createdAt: daysBefore(30),
    updatedAt: repairedAt,
    ...rest
  };
}

let ratingCounter = 0;
function rating(at: string, overrides: Partial<SkillOutcomeEvent> = {}): SkillOutcomeEvent {
  ratingCounter += 1;
  return {
    id: `skill_outcome_drought_${ratingCounter}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    skillId: SKILL_ID,
    outcome: "neutral",
    recordedAt: at,
    sessionId: `sess-drought-${ratingCounter}`,
    inferred: false,
    createdAt: at,
    ...overrides
  } as SkillOutcomeEvent;
}

function dataset(options: { rows?: SkillImprovementRecommendation[]; ratings?: SkillOutcomeEvent[] } = {}): HubDataset {
  const data = createDemoDataset();
  // The demo fixtures carry their own outcome events and improvement rows; each case starts from
  // none and adds exactly what it needs.
  data.skillOutcomeEvents = [...(options.ratings ?? [])];
  data.skillImprovements = [...(options.rows ?? [])];
  return data;
}

function assess(data: HubDataset, overrides: { outcomeEventsHydrated?: boolean; outcomeEventCap?: number; windowDays?: number } = {}) {
  return assessSkillRatingDrought({
    dataset: data,
    scope: SCOPE,
    now: NOW,
    outcomeEventsHydrated: overrides.outcomeEventsHydrated ?? true,
    ...(overrides.outcomeEventCap !== undefined ? { outcomeEventCap: overrides.outcomeEventCap } : {}),
    ...(overrides.windowDays !== undefined ? { windowDays: overrides.windowDays } : {})
  });
}

describe("assessSkillRatingDrought", () => {
  it.each([[0, "drought"], [3, "ok"]] as const)("uses a server count of %s beyond a 2,000-rating hydration window (%s)", (count, status) => {
    const data = dataset({ rows: [awaitingRow()], ratings: Array.from({ length: 2000 }, () => rating(daysBefore(1), { skillId: "other" })) });
    const result = assessSkillRatingDrought({ dataset: data, scope: SCOPE, now: NOW, outcomeEventsHydrated: true,
      serverRatingCounts: new Map([[SKILL_ID, count]]) });
    expect(result.status).toBe(status);
    expect(result.coverage).toMatchObject({ complete: false, serverCounted: true });
  });

  it("matches same-slug siblings only within the repaired skill's workspace", () => {
    const data = dataset({ rows: [awaitingRow()], ratings: [rating(daysBefore(1), { skillId: "sibling" })] });
    const seed = createSkillCandidate({ workspaceId: WS, projectId: PROJECT, name: SKILL_NAME,
      description: "Rating sibling fixture", triggerReason: "Test sibling matching" });
    data.skills = [{ ...seed, id: SKILL_ID }, { ...seed, id: "sibling", name: "drought-repaired" }];
    expect(assess(data).status).toBe("ok");
    data.skills[1]!.workspaceId = "other-workspace";
    expect(assess(data).status).toBe("drought");
  });

  it("requires counts for every sibling and awaiting skill, never treating missing or invalid counts as zero", () => {
    const data = dataset({ rows: [awaitingRow(), awaitingRow({ skillId: "another", skillName: "Unrelated repaired" })],
      ratings: [rating(daysBefore(1), { skillId: "other" })] });
    const seed = createSkillCandidate({ workspaceId: WS, name: SKILL_NAME, description: "Sibling", triggerReason: "Test" });
    data.skills = [{ ...seed, id: SKILL_ID }, { ...seed, id: "sibling" }];
    for (const counts of [new Map([[SKILL_ID, 0]]), new Map([[SKILL_ID, 0], ["another", 0]]),
      new Map([[SKILL_ID, 0], ["another", 0], ["sibling", -1]])]) {
      expect(assessSkillRatingDrought({ dataset: data, scope: SCOPE, now: NOW, outcomeEventsHydrated: true,
        outcomeEventCap: 1, serverRatingCounts: counts }).status).toBe("unknown");
    }
    expect(assessSkillRatingDrought({ dataset: data, scope: SCOPE, now: NOW, outcomeEventsHydrated: true,
      outcomeEventCap: 1, serverRatingCounts: new Map([[SKILL_ID, 0], ["another", 0], ["sibling", 1]]) }).starvedRepairs.map(row => row.skillId)).toEqual(["another"]);
  });

  it("uses a seven-day window", () => {
    expect(SKILL_RATING_DROUGHT_WINDOW_DAYS).toBe(7);
  });

  it("warns when a repair awaiting confirmation got no rating for its skill in the window", () => {
    const result = assess(dataset({ rows: [awaitingRow()], ratings: [rating(daysBefore(12))] }));

    expect(result).toMatchObject({
      status: "drought",
      windowDays: 7,
      since: daysBefore(7),
      awaitingRepairs: 1,
      ratingsInWindow: 0,
      lastRatingAt: daysBefore(12),
      coverage: { outcomeEventsHydrated: true, complete: true, hydratedRatings: 1 }
    });
    expect(result.starvedRepairs).toEqual([{ skillId: SKILL_ID, skillName: SKILL_NAME, repairedAt: daysBefore(10), lastRatingAt: daysBefore(12) }]);
    expect(result.message).toBe(
      `skill ratings: 1 repaired skill(s) await confirmation with no rating in 7 days — ${SKILL_NAME} (repaired ${daysBefore(10).slice(0, 10)}); the gardener cannot confirm or reopen them without ratings`
    );
  });

  it("stays idle with no repair awaiting, however long ratings have been silent (a healthy hub)", () => {
    // Under "owe no ratings call", no ratings is what a hub with nothing to confirm looks like.
    const result = assess(dataset({ ratings: [rating(daysBefore(40))] }));

    expect(result).toMatchObject({ status: "idle", awaitingRepairs: 0, starvedRepairs: [], ratingsInWindow: 0 });
    expect(result.message).toBeUndefined();
  });

  it.each([
    ["an open row", awaitingRow({ status: "open" })],
    ["a confirmed repair", awaitingRow({
      sources: [{ kind: "low-effectiveness", detail: "confirmed", verification: { checkedAt: daysBefore(10), result: "passed", detail: "confirmed" } }]
    })],
    ["a Forge cluster row", awaitingRow({ clusterId: "cluster_drought" })],
    ["a row in another project", awaitingRow({ projectId: "proj_other" })],
    ["a row in another workspace", awaitingRow({ workspaceId: "ws_other" })]
  ])("stays idle for %s", (_label, row) => {
    expect(assess(dataset({ rows: [row] })).status).toBe("idle");
  });

  it.each([
    ["a rating for the skill inside the window", [rating(daysBefore(2))], "ok"],
    ["a rating for the skill exactly at the window start", [rating(daysBefore(7))], "ok"],
    ["a rating for the skill a minute before the window", [rating(daysBefore(7, 1))], "drought"],
    ["only a rating for another skill", [rating(daysBefore(1), { skillId: "skill_other" })], "drought"],
    ["only a future-dated rating", [rating(new Date(Date.parse(NOW) + 60_000).toISOString())], "drought"],
    ["a rating for the skill in another workspace", [rating(daysBefore(1), { workspaceId: "ws_other" })], "drought"],
    ["a workspace-global rating for the skill", [rating(daysBefore(1), { projectId: undefined, scope: "global" })], "ok"]
  ] as const)("reads %s as %s", (_label, ratings, status) => {
    const result = assess(dataset({ rows: [awaitingRow()], ratings: [...ratings] }));

    expect(result.status).toBe(status);
    if (status === "ok") {
      expect(result.starvedRepairs).toEqual([]);
      expect(result.message).toBeUndefined();
    }
  });

  it("gives a repair younger than the window time to collect ratings", () => {
    const result = assess(dataset({ rows: [awaitingRow({ repairedAt: daysBefore(3) })] }));

    expect(result).toMatchObject({ status: "ok", awaitingRepairs: 1, starvedRepairs: [] });
  });

  it("names only the starved repairs, oldest first, and counts every awaiting one", () => {
    const rows = [
      awaitingRow({ skillId: "skill_rated", skillName: "Rated", repairedAt: daysBefore(20) }),
      awaitingRow({ skillId: "skill_starved_new", skillName: "Starved New", repairedAt: daysBefore(9) }),
      awaitingRow({ skillId: "skill_starved_old", skillName: "Starved Old", repairedAt: daysBefore(15) })
    ];
    const result = assess(dataset({ rows, ratings: [rating(daysBefore(1), { skillId: "skill_rated" })] }));

    expect(result.status).toBe("drought");
    expect(result.awaitingRepairs).toBe(3);
    expect(result.ratingsInWindow).toBe(1);
    expect(result.starvedRepairs.map((repair) => repair.skillId)).toEqual(["skill_starved_old", "skill_starved_new"]);
  });

  it("leaves a repair on a skill the reader cannot load out of the count, the names and the message", () => {
    const rows = [
      awaitingRow({ skillId: "skill_readable_starved", skillName: "Readable Starved", repairedAt: daysBefore(12) }),
      awaitingRow({ skillId: "skill_hidden_starved", skillName: "Hidden Starved", repairedAt: daysBefore(15) })
    ];
    const data = dataset({ rows });
    const result = assessSkillRatingDrought({ dataset: data, scope: SCOPE, now: NOW, outcomeEventsHydrated: true,
      isSkillReadable: (skillId) => skillId !== "skill_hidden_starved" });

    expect(result.status).toBe("drought");
    expect(result.awaitingRepairs).toBe(1);
    expect(result.starvedRepairs.map((repair) => repair.skillId)).toEqual(["skill_readable_starved"]);
    expect(result.message).toContain("Readable Starved");
    expect(JSON.stringify(result)).not.toContain("Hidden Starved");
    expect(JSON.stringify(result)).not.toContain("skill_hidden_starved");
    // Without a readership predicate both repairs are counted, as before.
    expect(assess(data).starvedRepairs.map((repair) => repair.skillId)).toEqual(["skill_hidden_starved", "skill_readable_starved"]);
    // A reader who can load none of the repaired skills is owed no rating: idle, nothing named.
    expect(assessSkillRatingDrought({ dataset: data, scope: SCOPE, now: NOW, outcomeEventsHydrated: true,
      isSkillReadable: () => false })).toMatchObject({ status: "idle", awaitingRepairs: 0, starvedRepairs: [] });
  });

  it("reports unknown, never a verdict, when this runtime does not load outcome events", () => {
    // A Supabase runtime without SERAI_SCHEMA_V2_WRITES hydrates no skill_outcome_events at all.
    const result = assess(dataset({ rows: [awaitingRow()] }), { outcomeEventsHydrated: false });

    expect(result.status).toBe("unknown");
    expect(result.starvedRepairs).toEqual([]);
    expect(result.message).toMatch(/SERAI_SCHEMA_V2_WRITES is off/);
  });

  it("reports unknown when the hydrated ratings hit their cap without reaching the window start", () => {
    const ratings = Array.from({ length: 4 }, (_, index) => rating(daysBefore(0, 10 + index), { skillId: "skill_other" }));

    const result = assess(dataset({ rows: [awaitingRow()], ratings }), { outcomeEventCap: 4 });

    expect(result).toMatchObject({ status: "unknown", coverage: { complete: false, hydratedRatings: 4, cap: 4 } });
    expect(result.message).toMatch(/holds only the newest 4 ratings, back to .* which does not reach the 7-day window/);
  });

  it.each([
    ["fewer ratings than the cap came back (all of them)", 5],
    ["the capped ratings reach back past the window start", 4]
  ])("treats the window as covered when %s", (_label, cap) => {
    const ratings = [
      ...Array.from({ length: 3 }, (_, index) => rating(daysBefore(0, 10 + index), { skillId: "skill_other" })),
      rating(daysBefore(8), { skillId: "skill_other" })
    ];

    const result = assess(dataset({ rows: [awaitingRow()], ratings }), { outcomeEventCap: cap });

    expect(result.coverage.complete).toBe(true);
    expect(result.status).toBe("drought");
  });

  it("reports unknown when the snapshot arrived degraded", () => {
    const data = dataset({ rows: [awaitingRow()] });
    setDatasetHydrationDiagnostics(data, {
      source: "supabase",
      generatedAt: NOW,
      degraded: true,
      reason: "refresh_degraded",
      degradedFacets: ["skillUsage"],
      tables: []
    });

    const result = assess(data);

    expect(result.status).toBe("unknown");
    expect(result.message).toBe("skill ratings: unknown — the snapshot arrived degraded");
  });

  it("stays idle without outcome events when nothing awaits (no rating is wanted)", () => {
    expect(assess(dataset(), { outcomeEventsHydrated: false }).status).toBe("idle");
  });

  it("honours a custom window", () => {
    const data = dataset({ rows: [awaitingRow({ repairedAt: daysBefore(10) })], ratings: [rating(daysBefore(3))] });

    expect(assess(data, { windowDays: 2 }).status).toBe("drought");
    expect(assess(data, { windowDays: 4 }).status).toBe("ok");
  });

  it("rejects a now that is not a timestamp", () => {
    expect(() => assessSkillRatingDrought({ dataset: dataset(), scope: SCOPE, now: "not-a-time", outcomeEventsHydrated: true }))
      .toThrow(/^assessSkillRatingDrought: now is not a timestamp: not-a-time$/);
  });
});

describe("SKILL_RATING_DROUGHT_SDK_IMPACT", () => {
  it("classifies the alarm as a runtime-only read", () => {
    expect(SKILL_RATING_DROUGHT_SDK_IMPACT.ownerCapabilities).toEqual(["skills"]);
    expect(SKILL_RATING_DROUGHT_SDK_IMPACT.skillDoctorRatingDrought.disposition).toBe("runtime-only");
    expect(SKILL_RATING_DROUGHT_SDK_IMPACT.skillDoctorRatingDrought.reason).toMatch(/writes nothing beyond the doctor's existing read receipt/);
  });
});


describe("bounded server-side skill rating counts", () => {
  it("issues HEAD exact counts with workspace, aliased skill and inclusive since filters; caps and deduplicates ids", async () => {
    const { countSkillRatingsSince } = await import("../src/supabase/repositories/skills.js");
    expect(typeof countSkillRatingsSince).toBe("function");
    const queries: Array<Array<unknown>> = [];
    const ctx = {
      resolveScope: vi.fn(async () => ({ workspaceId: "durable-workspace" })),
      resolveAlias: (id: string) => id,
      recordStoreRead: vi.fn(),
      withActiveRefreshAbortSignal: (query: unknown) => query,
      client: { from: (table: string) => {
        const calls: Array<unknown> = [["from", table]]; queries.push(calls);
        const query = {
          select: (...args: unknown[]) => { calls.push(["select", ...args]); return query; },
          eq: (...args: unknown[]) => { calls.push(["eq", ...args]); return query; },
          gte: (...args: unknown[]) => { calls.push(["gte", ...args]); return query; },
          then: (resolve: (value: unknown) => unknown) => Promise.resolve({ count: queries.length, error: null }).then(resolve)
        };
        return query;
      } }
    } as unknown as import("../src/supabase/context.js").SupabaseStoreContext;
    const ids = Array.from({ length: 25 }, (_, i) => `11111111-1111-4111-8111-${String(i).padStart(12, "0")}`);
    const counts = await countSkillRatingsSince(ctx, { workspaceId: WS, skillIds: [ids[0]!, ...ids], since: daysBefore(7) });
    expect(queries).toHaveLength(20);
    expect(counts.size).toBe(20);
    expect([...counts.keys()]).toEqual(ids.slice(0, 20));
    expect(queries[0]).toEqual([["from", "skill_outcome_events"], ["select", "id", { count: "exact", head: true }],
      ["eq", "workspace_id", "durable-workspace"], ["eq", "skill_id", ids[0]], ["gte", "recorded_at", daysBefore(7)]]);
    expect(ctx.recordStoreRead).toHaveBeenCalledTimes(20);
  });

  it.each([{ count: null, error: null }, { count: 0, error: { message: "fixture failure" } }])(
    "does not turn a failed or missing count into a zero", async (response) => {
      const { countSkillRatingsSince } = await import("../src/supabase/repositories/skills.js");
      const query = { select: () => query, eq: () => query, gte: () => query,
        then: (resolve: (value: unknown) => unknown) => Promise.resolve(response).then(resolve) };
      const ctx = { resolveScope: async () => ({ workspaceId: WS }), resolveAlias: (id: string) => id,
        recordStoreRead: () => undefined, withActiveRefreshAbortSignal: (value: unknown) => value,
        client: { from: () => query } } as unknown as import("../src/supabase/context.js").SupabaseStoreContext;
      await expect(countSkillRatingsSince(ctx, { workspaceId: WS, skillIds: [SKILL_ID], since: daysBefore(7) })).rejects.toThrow();
    }
  );
});


describe("doctor server-count fallback", () => {
  it("requests every sibling only when window coverage is unknown; reuses the receipt digest contract", async () => {
    const data = dataset({ rows: [awaitingRow()], ratings: [rating(daysBefore(1), { skillId: "other" })] });
    const seed = createSkillCandidate({ workspaceId: WS, name: SKILL_NAME, description: "Sibling", triggerReason: "Test" });
    data.skills = [{ ...seed, id: SKILL_ID }, { ...seed, id: "sibling" }];
    const countSkillRatingsSince = vi.fn(async () => new Map([[SKILL_ID, 0], ["sibling", 1]]));
    const input = { dataset: data, scope: SCOPE, now: NOW, outcomeEventsHydrated: true, outcomeEventCap: 1,
      store: { countSkillRatingsSince } };
    const counted = await assessSkillRatingDroughtWithStoreCounts(input);
    expect(counted.status).toBe("ok");
    expect(countSkillRatingsSince).toHaveBeenCalledExactlyOnceWith({ workspaceId: WS, skillIds: [SKILL_ID, "sibling"], since: daysBefore(7) });
    expect(skillRatingDroughtDigest(counted)).toEqual({ status: "ok", awaitingRepairs: 1, starvedRepairs: [], ratingsInWindow: 1, lastRatingAt: daysBefore(1) });
    countSkillRatingsSince.mockClear();
    await assessSkillRatingDroughtWithStoreCounts({ ...input, outcomeEventCap: 2 });
    await assessSkillRatingDroughtWithStoreCounts({ ...input, outcomeEventsHydrated: false });
    data.skillImprovements = [];
    await assessSkillRatingDroughtWithStoreCounts(input);
    expect(countSkillRatingsSince).not.toHaveBeenCalled();
  });

  it("asks the server only about repairs on skills the reader can load", async () => {
    const data = dataset({
      rows: [awaitingRow(), awaitingRow({ skillId: "skill_hidden", skillName: "Hidden" })],
      ratings: [rating(daysBefore(1), { skillId: "other" })]
    });
    data.skills = [];
    const countSkillRatingsSince = vi.fn(async () => new Map([[SKILL_ID, 0]]));
    const result = await assessSkillRatingDroughtWithStoreCounts({ dataset: data, scope: SCOPE, now: NOW,
      outcomeEventsHydrated: true, outcomeEventCap: 1, store: { countSkillRatingsSince },
      isSkillReadable: (skillId) => skillId !== "skill_hidden" });
    expect(countSkillRatingsSince).toHaveBeenCalledExactlyOnceWith({ workspaceId: WS, skillIds: [SKILL_ID], since: daysBefore(7) });
    expect(result).toMatchObject({ status: "drought", awaitingRepairs: 1 });
    expect(result.starvedRepairs.map((repair) => repair.skillId)).toEqual([SKILL_ID]);
  });

  it("keeps unknown on count errors and skips reads for degraded snapshots or more than 20 siblings", async () => {
    const data = dataset({ rows: [awaitingRow()], ratings: [rating(daysBefore(1), { skillId: "other" })] });
    const countSkillRatingsSince = vi.fn(async (): Promise<Map<string, number>> => { throw new Error("fixture count failure"); });
    const input = { dataset: data, scope: SCOPE, now: NOW, outcomeEventsHydrated: true, outcomeEventCap: 1,
      store: { countSkillRatingsSince } };
    expect((await assessSkillRatingDroughtWithStoreCounts(input)).status).toBe("unknown");
    countSkillRatingsSince.mockClear();
    const seed = createSkillCandidate({ workspaceId: WS, name: SKILL_NAME, description: "Sibling", triggerReason: "Test" });
    data.skills = Array.from({ length: 21 }, (_, i) => ({ ...seed, id: `sibling_${i}` }));
    expect((await assessSkillRatingDroughtWithStoreCounts(input)).status).toBe("unknown");
    data.skills = [];
    setDatasetHydrationDiagnostics(data, { source: "supabase", generatedAt: NOW, degraded: true,
      reason: "refresh_degraded", degradedFacets: ["skillUsage"], tables: [] });
    expect((await assessSkillRatingDroughtWithStoreCounts(input)).status).toBe("unknown");
    expect(countSkillRatingsSince).not.toHaveBeenCalled();
  });
});
