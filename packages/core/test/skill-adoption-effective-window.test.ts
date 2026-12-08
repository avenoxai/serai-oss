import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  computeSkillAdoption,
  computeSkillAdoptionFromDataset,
  SKILL_ADOPTION_DEFAULT_WINDOW_DAYS,
  SKILL_ADOPTION_SNAPSHOT_EVENT_CAP,
  type AdoptionHookEventRow,
  type SkillAdoptionInput
} from "../src/skill-adoption.js";
import { createSkillAttributionEvent } from "../src/skill-attribution.js";
import { setDatasetHydrationDiagnostics } from "../src/store/hydration.js";
import { refreshEventWindow } from "../src/store/refresh-window.js";
import type { HubDataset, SkillAttributionEvent, SkillOutcomeEvent } from "../src/types.js";

/**
 * autoskill-0912 W0-3 / DESIGN D17 — the effective window is the headline.
 *
 * Live 2026-09-12: `hub skills-adoption` printed a "14-day" acceptance rate whose dominant input
 * (`hook_events`) had saturated at 2,000 rows, so the numbers actually covered 2.2 days; and it
 * printed them at all while the snapshot self-reported `degraded: { reason: "refresh_degraded" }`.
 * `windowCoverage` knew both facts. The headline did not.
 *
 * These pin the contract: the readout names the window it can actually support, lists every
 * compromised input in `caveats[]`, and keeps the requested window visible beside it.
 */

const NOW = "2026-09-12T12:00:00.000Z";
const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";

let fixtureCounter = 0;

function hookRow(createdAt: string, overrides: Partial<AdoptionHookEventRow> = {}): AdoptionHookEventRow {
  fixtureCounter += 1;
  return {
    id: `hook_evt_window_${fixtureCounter}`,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: ACTOR,
    surface: "claude-code",
    sessionId: "sess-window",
    eventName: "SessionStart",
    createdAt,
    metadata: {
      skillHints: [{ name: "serai-delegation", slug: "serai-delegation", skillId: "skill_serai-delegation", why: "matched", suggestionKey: `key-${fixtureCounter}` }]
    },
    ...overrides
  };
}

function outcomeRow(recordedAt: string): SkillOutcomeEvent {
  fixtureCounter += 1;
  return {
    id: `outcome_window_${fixtureCounter}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    skillId: "skill_serai-delegation",
    outcome: "helped",
    recordedAt,
    sessionId: "sess-window",
    inferred: false,
    createdAt: recordedAt
  } as SkillOutcomeEvent;
}

function offerRow(occurredAt: string): SkillAttributionEvent {
  fixtureCounter += 1;
  return createSkillAttributionEvent({
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    skillId: "skill_serai-delegation",
    eventKind: "offer",
    evidenceClass: "hook_observed_load",
    sourceKind: "hook_event",
    polarity: "neutral",
    confidence: 1,
    sessionId: "sess-window",
    sourceIdentity: `offer-window-${fixtureCounter}`,
    occurredAt,
    metadata: { name: "serai-delegation", slug: "serai-delegation", actorId: ACTOR, surface: "claude-code" }
  });
}

/** A hook row shaped for a stored dataset (the wrapper path) rather than the narrow DAO row. */
function datasetHookRow(createdAt: string): HubDataset["hookEvents"][number] {
  return { ...hookRow(createdAt), scope: "project", decision: "record", reason: "recorded" } as HubDataset["hookEvents"][number];
}

function adoptionInput(overrides: Partial<SkillAdoptionInput> = {}): SkillAdoptionInput {
  return {
    hookEvents: [],
    usageRecords: [],
    outcomeEvents: [],
    candidates: [],
    forgeActions: [],
    noSkillCloseouts: [],
    source: "dao",
    forgeBasis: "forge-review-log",
    caps: { hookEvents: 2000, skillOutcomeEvents: 2000, skillAttributionEvents: 1000, receipts: 2000 },
    ...overrides
  };
}

function bareDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.hookEvents = [];
  dataset.skillUsage = [];
  dataset.skillOutcomeEvents = [];
  dataset.skills = [];
  dataset.receipts = [];
  dataset.skillAttributionEvents = [];
  return dataset;
}

beforeEach(() => {
  fixtureCounter = 0;
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("skills-adoption effective window", () => {
  it("reports the requested window and an empty caveat list when nothing is compromised", () => {
    const readout = computeSkillAdoption(
      adoptionInput({ hookEvents: [hookRow("2026-09-11T12:00:00.000Z")] }),
      { workspaceId: WS, projectId: PROJECT }
    );
    expect(readout.windowDays).toBe(SKILL_ADOPTION_DEFAULT_WINDOW_DAYS);
    expect(readout.requestedWindowDays).toBe(SKILL_ADOPTION_DEFAULT_WINDOW_DAYS);
    expect(readout.effectiveWindowDays).toBe(SKILL_ADOPTION_DEFAULT_WINDOW_DAYS);
    expect(readout.effectiveWindowStart).toBe(readout.windowStart);
    expect(readout.caveats).toEqual([]);
  });

  it("shortens the headline window to the capped funnel feeder and says so once", () => {
    const readout = computeSkillAdoption(
      adoptionInput({
        hookEvents: [hookRow("2026-09-10T12:00:00.000Z"), hookRow("2026-09-11T12:00:00.000Z")],
        caps: { hookEvents: 2, skillOutcomeEvents: 2000, skillAttributionEvents: 1000, receipts: 2000 }
      }),
      { workspaceId: WS, projectId: PROJECT }
    );

    expect(readout.windowStart).toBe("2026-08-29T12:00:00.000Z");
    expect(readout.requestedWindowDays).toBe(14);
    expect(readout.effectiveWindowStart).toBe("2026-09-10T12:00:00.000Z");
    expect(readout.effectiveWindowDays).toBe(2);
    expect(readout.caveats).toHaveLength(1);
    expect(readout.caveats[0]).toMatchObject({
      kind: "input-capped",
      subject: "hook_events",
      cap: 2,
      effectiveWindowStart: "2026-09-10T12:00:00.000Z",
      effectiveWindowDays: 2
    });
    expect(readout.caveats[0]!.message).toContain("hook_events hit the 2-row cap");
    expect(readout.caveats[0]!.message).toContain("not the requested 14 d");
    // The raw coverage evidence is unchanged — the caveat is a projection of it, not a substitute.
    expect(readout.windowCoverage.hookEvents.truncated).toBe(true);
    expect(readout.windowCoverage.note).toContain("hook_events hit the 2-row cap");
  });

  // Both funnel feeders genuinely truncated (cap > 0 AND considered >= cap for each), run in both
  // orders so the assertion pins Math.max over the two effective starts rather than "the last one
  // processed wins" or "hook_events always wins".
  it.each([
    {
      label: "the ledger feeder is the narrower one",
      hookAt: ["2026-09-02T12:00:00.000Z", "2026-09-03T12:00:00.000Z"],
      ledgerAt: ["2026-09-05T12:00:00.000Z", "2026-09-06T12:00:00.000Z"],
      expectedStart: "2026-09-05T12:00:00.000Z",
      expectedDays: 7
    },
    {
      label: "the hook feeder is the narrower one",
      hookAt: ["2026-09-08T12:00:00.000Z", "2026-09-09T12:00:00.000Z"],
      ledgerAt: ["2026-09-04T12:00:00.000Z", "2026-09-06T12:00:00.000Z"],
      expectedStart: "2026-09-08T12:00:00.000Z",
      expectedDays: 4
    }
  ])("takes the most restrictive of two genuinely capped funnel feeders — $label", (row) => {
    const readout = computeSkillAdoption(
      adoptionInput({
        hookEvents: row.hookAt.map((at) => hookRow(at)),
        skillAttributionEvents: row.ledgerAt.map((at) => offerRow(at)),
        caps: { hookEvents: 2, skillOutcomeEvents: 2000, skillAttributionEvents: 2, receipts: 2000 }
      }),
      { workspaceId: WS, projectId: PROJECT }
    );

    // Both really are truncated — the premise the old version of this test silently lacked.
    expect(readout.windowCoverage.hookEvents.truncated).toBe(true);
    expect(readout.windowCoverage.skillAttributionEvents.truncated).toBe(true);
    expect(readout.caveats.map((caveat) => caveat.subject)).toEqual([
      "hook_events",
      "skill_attribution_events"
    ]);
    // Each caveat still reports its OWN width; only the headline collapses to the narrowest.
    const bySubject = new Map(readout.caveats.map((caveat) => [caveat.subject, caveat]));
    expect(bySubject.get("hook_events")!.effectiveWindowStart).toBe(row.hookAt[0]);
    expect(bySubject.get("skill_attribution_events")!.effectiveWindowStart).toBe(row.ledgerAt[0]);
    expect(readout.effectiveWindowStart).toBe(row.expectedStart);
    expect(readout.effectiveWindowDays).toBe(row.expectedDays);
  });

  it("reports a capped non-funnel feeder without narrowing the acceptance window", () => {
    const readout = computeSkillAdoption(
      adoptionInput({
        hookEvents: [hookRow("2026-09-11T12:00:00.000Z")],
        outcomeEvents: [outcomeRow("2026-09-09T12:00:00.000Z"), outcomeRow("2026-09-10T12:00:00.000Z")],
        caps: { hookEvents: 2000, skillOutcomeEvents: 2, skillAttributionEvents: 1000, receipts: 2000 }
      }),
      { workspaceId: WS, projectId: PROJECT }
    );
    expect(readout.effectiveWindowDays).toBe(14);
    expect(readout.effectiveWindowStart).toBe(readout.windowStart);
    expect(readout.caveats).toHaveLength(1);
    expect(readout.caveats[0]).toMatchObject({ kind: "input-capped", subject: "skill_outcome_events", cap: 2 });
  });

  it("does not raise a caveat when a saturated feeder still reaches past the requested start", () => {
    const readout = computeSkillAdoption(
      adoptionInput({
        hookEvents: [hookRow("2026-07-01T12:00:00.000Z"), hookRow("2026-09-11T12:00:00.000Z")],
        caps: { hookEvents: 2, skillOutcomeEvents: 2000, skillAttributionEvents: 1000, receipts: 2000 }
      }),
      { workspaceId: WS, projectId: PROJECT }
    );
    // Saturated, but its oldest row predates the requested window start: the 14 days really are
    // covered, so there is nothing to caveat and the window must not be shortened.
    expect(readout.windowCoverage.truncated).toBe(true);
    expect(readout.caveats).toEqual([]);
    expect(readout.effectiveWindowDays).toBe(14);
  });

  it("honors a non-default requested window when computing the effective one", () => {
    const readout = computeSkillAdoption(
      adoptionInput({
        hookEvents: [hookRow("2026-09-11T00:00:00.000Z"), hookRow("2026-09-11T12:00:00.000Z")],
        caps: { hookEvents: 2, skillOutcomeEvents: 2000, skillAttributionEvents: 1000, receipts: 2000 }
      }),
      { workspaceId: WS, projectId: PROJECT },
      { windowDays: 7 }
    );
    expect(readout.requestedWindowDays).toBe(7);
    expect(readout.effectiveWindowDays).toBe(1.5);
    expect(readout.caveats[0]!.message).toContain("not the requested 7 d");
  });
});

describe("skills-adoption effective window under a narrowed hydration ceiling", () => {
  /**
   * Review MAJOR-1. The caveat fires on `considered >= cap`. When `cap` was the hardcoded 2,000 and
   * the host had `SERAI_REFRESH_EVENT_WINDOW=2`, hydration stopped at 2 rows, `2 >= 2000` was
   * false, and the readout printed `effective=14d` with no caveat at all — the dishonest headline
   * D17 exists to kill, now silent instead of merely under-documented.
   */
  function narrowedDataset(): HubDataset {
    const dataset = bareDataset();
    dataset.hookEvents = [
      datasetHookRow("2026-09-10T12:00:00.000Z"),
      datasetHookRow("2026-09-11T12:00:00.000Z")
    ];
    return dataset;
  }

  it("raises the caveat and shrinks the window when SERAI_REFRESH_EVENT_WINDOW is lowered", () => {
    // Control: at the default ceiling these two rows are nowhere near the cap, so nothing is lost
    // and nothing is claimed.
    const wide = computeSkillAdoptionFromDataset(narrowedDataset(), { workspaceId: WS, projectId: PROJECT });
    expect(wide.windowCoverage.hookEvents.cap).toBe(SKILL_ADOPTION_SNAPSHOT_EVENT_CAP);
    expect(wide.windowCoverage.hookEvents.truncated).toBe(false);
    expect(wide.caveats).toEqual([]);
    expect(wide.effectiveWindowDays).toBe(14);

    vi.stubEnv("SERAI_REFRESH_EVENT_WINDOW", "2");
    try {
      expect(refreshEventWindow()).toBe(2);
      const narrow = computeSkillAdoptionFromDataset(narrowedDataset(), { workspaceId: WS, projectId: PROJECT });
      expect(narrow.windowCoverage.hookEvents.cap).toBe(2);
      expect(narrow.windowCoverage.hookEvents.truncated).toBe(true);
      expect(narrow.caveats).toHaveLength(1);
      expect(narrow.caveats[0]).toMatchObject({
        kind: "input-capped",
        subject: "hook_events",
        cap: 2,
        effectiveWindowStart: "2026-09-10T12:00:00.000Z"
      });
      expect(narrow.caveats[0]!.message).toContain("hook_events hit the 2-row cap");
      expect(narrow.effectiveWindowStart).toBe("2026-09-10T12:00:00.000Z");
      expect(narrow.effectiveWindowDays).toBe(2);
      // Requested is untouched: the readout reports BOTH numbers, never silently substitutes one.
      expect(narrow.requestedWindowDays).toBe(14);
      expect(narrow.windowStart).toBe("2026-08-29T12:00:00.000Z");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("follows a lowered SERAI_REFRESH_ROW_WINDOW on the ledger feeder specifically", () => {
    const dataset = narrowedDataset();
    dataset.skillAttributionEvents = [
      offerRow("2026-09-07T12:00:00.000Z"),
      offerRow("2026-09-08T12:00:00.000Z")
    ];
    vi.stubEnv("SERAI_REFRESH_ROW_WINDOW", "2");
    try {
      const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
      // Only the ROW window moved, so only the ledger feeder is capped; hook_events keeps the
      // untouched event ceiling and raises nothing.
      expect(readout.windowCoverage.skillAttributionEvents.cap).toBe(2);
      expect(readout.windowCoverage.hookEvents.cap).toBe(SKILL_ADOPTION_SNAPSHOT_EVENT_CAP);
      expect(readout.caveats.map((caveat) => caveat.subject)).toEqual(["skill_attribution_events"]);
      expect(readout.effectiveWindowStart).toBe("2026-09-07T12:00:00.000Z");
      expect(readout.effectiveWindowDays).toBe(5);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("skills-adoption degraded hydration", () => {
  it("puts the degradation caveat first, ahead of every capped input", () => {
    const dataset = bareDataset();
    dataset.hookEvents = [
      datasetHookRow("2026-09-10T12:00:00.000Z"),
      datasetHookRow("2026-09-11T12:00:00.000Z")
    ];
    setDatasetHydrationDiagnostics(dataset, {
      source: "supabase",
      generatedAt: NOW,
      degraded: true,
      reason: "refresh_degraded",
      degradedFacets: ["skills"],
      tables: [
        { table: "hook_events", status: "degraded", returned: 0, reason: "timeout" },
        { table: "skill_attribution_events", status: "degraded", returned: 0, reason: "timeout" },
        { table: "sessions", status: "complete", returned: 10 }
      ]
    });

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    expect(readout.caveats[0]).toMatchObject({ kind: "hydration-degraded", subject: "refresh_degraded" });
    expect(readout.caveats[0]!.message).toContain("hook_events, skill_attribution_events");
    expect(readout.caveats[0]!.message).toContain("floor, not a measurement");
    // The healthy table is not named, and the degradation never masquerades as a cap.
    expect(readout.caveats[0]!.message).not.toContain("sessions");
    expect(readout.caveats[0]!.cap).toBeUndefined();
  });

  it("raises no hydration caveat on a healthy snapshot", () => {
    const dataset = bareDataset();
    setDatasetHydrationDiagnostics(dataset, {
      source: "supabase",
      generatedAt: NOW,
      degraded: false,
      tables: [{ table: "hook_events", status: "complete", returned: 3 }]
    });
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(readout.caveats).toEqual([]);
  });

  it("still raises the caveat when degradation names no tables", () => {
    const dataset = bareDataset();
    setDatasetHydrationDiagnostics(dataset, {
      source: "derived",
      generatedAt: NOW,
      degraded: true,
      tables: []
    });
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });
    expect(readout.caveats).toHaveLength(1);
    expect(readout.caveats[0]).toMatchObject({ kind: "hydration-degraded", subject: "refresh_degraded" });
    expect(readout.caveats[0]!.message).toBe(
      "hub hydration is degraded (refresh_degraded) — every count below is a floor, not a measurement"
    );
  });
});
