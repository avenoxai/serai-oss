import { readFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { computeSkillAdoptionFromDataset } from "../src/skill-adoption.js";
import {
  SKILL_OFFER_INTENDED_EVIDENCE_CLASS,
  SKILL_OFFER_PROVISIONAL_EVIDENCE_CLASS,
  countSkillAttributionEventKinds,
  createSkillAttributionEvent,
  createSkillLoadAttributionEvent,
  createSkillOfferAttributionEvent,
  isSkillLoadAttributionEvent,
  isSkillOfferAttributionEvent,
  skillAttributionEvidenceClasses
} from "../src/skill-attribution.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HubDataset, ResourceVersionRecord, SkillAttributionEvent, SkillCandidate } from "../src/types.js";

/**
 * autoskill-0912 W0-3 / DESIGN D17 — an offer is not an observed load.
 *
 * Live 2026-09-12: 30-day `evidence_class = hook_observed_load` counted 2,681 rows while
 * `event_kind = load` counted 162. The gap is offers: the durable enum
 * `skill_attribution_evidence_class` originally had no offer value, so every offer row was stamped
 * with the closest legal one. Anything that counted loads by evidence class therefore overstated
 * adoption 16.5x. The `hint_offer` migration gives offers their dedicated class.
 *
 * These tests pin the writer class, the read invariant (with N offers and M loads in the ledger,
 * EVERY aggregation the projection exposes reports M loads, and the number does not move when the
 * evidence class on the offer rows changes), and that the class flip leaves an offer's id and
 * source hash where the ledger already holds them.
 */

const NOW = "2026-09-12T12:00:00.000Z";
const IN_WINDOW = "2026-09-11T09:00:00.000Z";
const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SURFACE = "claude-code";

const OFFER_COUNT = 7;
const LOAD_COUNT = 2;

function skill(index: number): SkillCandidate {
  return {
    id: `skill_offer_evidence_${index}`,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    name: `Offer Evidence Skill ${index}`,
    description: "offer/load invariant fixture",
    triggerReason: "test",
    status: "candidate",
    origin: "agent",
    sourceReceiptIds: [],
    evidence: {},
    createdAt: IN_WINDOW,
    updatedAt: IN_WINDOW
  } as SkillCandidate;
}

/** A dataset with exactly OFFER_COUNT offers and LOAD_COUNT loads, one session, one actor. */
function ledgerDataset(options: { offerEvidenceClass?: SkillAttributionEvent["evidenceClass"] } = {}): {
  dataset: HubDataset;
  events: SkillAttributionEvent[];
  skills: SkillCandidate[];
} {
  const dataset = createDemoDataset();
  dataset.hookEvents = [];
  dataset.skillUsage = [];
  dataset.skillOutcomeEvents = [];
  dataset.receipts = [];
  dataset.skills = [];

  const skills = Array.from({ length: OFFER_COUNT }, (_, index) => skill(index));
  dataset.skills = skills;

  const events: SkillAttributionEvent[] = [];
  for (const [index, candidate] of skills.entries()) {
    const offer = createSkillOfferAttributionEvent({
      skill: candidate,
      sourceKind: "hook_event",
      actorId: ACTOR,
      surface: SURFACE,
      sessionId: "sess-offer-evidence",
      hookEventId: `hook_evt_offer_${index}`,
      occurredAt: IN_WINDOW,
      suggestionKey: `offer-${index}`,
      metadata: { name: candidate.name, slug: `offer-evidence-skill-${index}` }
    });
    events.push(
      options.offerEvidenceClass ? { ...offer, evidenceClass: options.offerEvidenceClass } : offer
    );
  }
  for (const candidate of skills.slice(0, LOAD_COUNT)) {
    events.push(createSkillLoadAttributionEvent({
      skill: candidate,
      sourceKind: "hook_event",
      actorId: ACTOR,
      sessionId: "sess-offer-evidence",
      occurredAt: IN_WINDOW,
      metadata: { surface: SURFACE }
    }));
  }
  dataset.skillAttributionEvents = events;
  return { dataset, events, skills };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("skill attribution event-kind predicates", () => {
  it("keys a load on the event kind, not on the evidence class", () => {
    const offer = { eventKind: "offer" as const };
    const load = { eventKind: "load" as const };
    expect(isSkillLoadAttributionEvent(load)).toBe(true);
    expect(isSkillLoadAttributionEvent(offer)).toBe(false);
    expect(isSkillOfferAttributionEvent(offer)).toBe(true);
    expect(isSkillOfferAttributionEvent(load)).toBe(false);
    for (const eventKind of ["application", "verified_outcome", "attribution"] as const) {
      expect(isSkillLoadAttributionEvent({ eventKind })).toBe(false);
      expect(isSkillOfferAttributionEvent({ eventKind })).toBe(false);
    }
  });

  it("tallies every kind with an explicit zero on an empty slice", () => {
    expect(countSkillAttributionEventKinds([])).toEqual({
      offer: 0,
      load: 0,
      application: 0,
      verified_outcome: 0,
      attribution: 0
    });
  });

  it("carries the intended offer class in the union and stamps it on offers", () => {
    expect(SKILL_OFFER_PROVISIONAL_EVIDENCE_CLASS).toBe("hook_observed_load");
    expect(skillAttributionEvidenceClasses).toContain(SKILL_OFFER_PROVISIONAL_EVIDENCE_CLASS);
    // autoskill-0912 W1-B: the union now carries `hint_offer` because migration
    // 20260912000500 declares it and schema-contract pins enum<->union parity in BOTH directions.
    expect(skillAttributionEvidenceClasses as readonly string[]).toContain(
      SKILL_OFFER_INTENDED_EVIDENCE_CLASS
    );
    // The migration that declares the class is authored in this tree. Whether a given database has
    // applied it is DB_PLAN.md's record, not something this file can prove.
    expect(
      readFileSync(new URL("../../../supabase/migrations/20260912000500_skill_attribution_evidence_hint_offer.sql", import.meta.url), "utf8")
    ).toContain("add value if not exists 'hint_offer'");
    expect(SKILL_OFFER_PROVISIONAL_EVIDENCE_CLASS).not.toBe(SKILL_OFFER_INTENDED_EVIDENCE_CLASS);
  });

  it("keeps every created offer stamped with the dedicated offer class", () => {
    const { events } = ledgerDataset();
    for (const offer of events.filter(isSkillOfferAttributionEvent)) {
      expect(offer.evidenceClass).toBe(SKILL_OFFER_INTENDED_EVIDENCE_CLASS);
      expect(offer.evidenceClass).not.toBe(SKILL_OFFER_PROVISIONAL_EVIDENCE_CLASS);
    }
  });
});

describe("the class flip does not move an offer's ledger identity", () => {
  const HOOK_EVENT_ID = "00000000-0000-4000-8000-0000000000a1";
  const OTHER_HOOK_EVENT_ID = "00000000-0000-4000-8000-0000000000a2";

  function offerFor(candidate: SkillCandidate, hookEventId: string): SkillAttributionEvent {
    return createSkillOfferAttributionEvent({
      skill: candidate,
      sourceKind: "hook_event",
      actorId: ACTOR,
      surface: SURFACE,
      sessionId: "sess-offer-identity",
      hookEventId,
      occurredAt: IN_WINDOW,
      suggestionKey: "offer-identity",
      metadata: { name: candidate.name, slug: "offer-identity-skill" }
    });
  }

  /** The row the writer produced for the same hook before the flip: provisional class, same slots. */
  function persistedBeforeFlip(candidate: SkillCandidate, hookEventId: string): SkillAttributionEvent {
    return createSkillAttributionEvent({
      workspaceId: candidate.workspaceId,
      projectId: candidate.projectId,
      scope: candidate.scope,
      skillId: candidate.id,
      eventKind: "offer",
      evidenceClass: SKILL_OFFER_PROVISIONAL_EVIDENCE_CLASS,
      sourceKind: "hook_event",
      polarity: "neutral",
      confidence: 1,
      sessionId: "sess-offer-identity",
      sourceIdentity: hookEventId,
      occurredAt: IN_WINDOW,
      metadata: {
        name: candidate.name,
        slug: "offer-identity-skill",
        actorId: ACTOR,
        surface: SURFACE,
        suggestionKey: "offer-identity",
        hookEventId
      }
    });
  }

  it("derives the id and source hash the ledger already holds for the same hook", () => {
    const candidate = skill(0);
    const before = persistedBeforeFlip(candidate, HOOK_EVENT_ID);
    const after = offerFor(candidate, HOOK_EVENT_ID);

    expect(after.evidenceClass).toBe(SKILL_OFFER_INTENDED_EVIDENCE_CLASS);
    expect(before.evidenceClass).toBe(SKILL_OFFER_PROVISIONAL_EVIDENCE_CLASS);
    expect(after.sourceHash).toBe(before.sourceHash);
    expect(after.id).toBe(before.id);
    // Everything except the stamped class is the row the old writer produced.
    expect({ ...after, evidenceClass: before.evidenceClass }).toEqual(before);
    // A different hook is still a different offer.
    expect(offerFor(candidate, OTHER_HOOK_EVENT_ID).sourceHash).not.toBe(after.sourceHash);
  });

  it("replays an offer persisted before the flip as a no-op instead of a second row", () => {
    const candidate = skill(0);
    const dataset = createDemoDataset();
    dataset.skills = [candidate];
    dataset.skillAttributionEvents = [];
    const store = new InMemoryHubStore(dataset);
    const before = store.appendSkillAttributionEvent(persistedBeforeFlip(candidate, HOOK_EVENT_ID));

    const replayed = store.appendSkillAttributionEvent(offerFor(candidate, HOOK_EVENT_ID));

    const offers = store.snapshot().skillAttributionEvents.filter(isSkillOfferAttributionEvent);
    expect(offers).toHaveLength(1);
    // Append-only: the stored row is returned untouched, class included.
    expect(replayed).toEqual(before);
    expect(offers[0]!.evidenceClass).toBe(SKILL_OFFER_PROVISIONAL_EVIDENCE_CLASS);
  });

  it("stores a first-seen offer under the dedicated class and dedupes its own replay", () => {
    const candidate = skill(0);
    const dataset = createDemoDataset();
    dataset.skills = [candidate];
    dataset.skillAttributionEvents = [];
    const store = new InMemoryHubStore(dataset);

    store.appendSkillAttributionEvent(offerFor(candidate, HOOK_EVENT_ID));
    store.appendSkillAttributionEvent(offerFor(candidate, HOOK_EVENT_ID));
    store.appendSkillAttributionEvent(offerFor(candidate, OTHER_HOOK_EVENT_ID));

    const offers = store.snapshot().skillAttributionEvents.filter(isSkillOfferAttributionEvent);
    expect(offers).toHaveLength(2);
    for (const offer of offers) expect(offer.evidenceClass).toBe(SKILL_OFFER_INTENDED_EVIDENCE_CLASS);
    expect(new Set(offers.map((offer) => offer.sourceHash)).size).toBe(2);
  });
});

describe("offers are never counted as loads", () => {
  it("stamps offers with their dedicated evidence class", () => {
    const { events } = ledgerDataset();
    const offers = events.filter(isSkillOfferAttributionEvent);
    expect(offers).toHaveLength(OFFER_COUNT);
    for (const offer of offers) {
      expect(offer.evidenceClass).toBe(SKILL_OFFER_INTENDED_EVIDENCE_CLASS);
    }
    // Grouping by the former provisional class now sees only actual observed loads.
    const byEvidenceClass = events.filter(
      (event) => event.evidenceClass === SKILL_OFFER_PROVISIONAL_EVIDENCE_CLASS
    ).length;
    expect(byEvidenceClass).toBe(LOAD_COUNT);
    expect(countSkillAttributionEventKinds(events)).toEqual({
      offer: OFFER_COUNT,
      load: LOAD_COUNT,
      application: 0,
      verified_outcome: 0,
      attribution: 0
    });
  });

  it("reports exactly M loads under every adoption aggregation for N offers and M loads", () => {
    const { dataset } = ledgerDataset();
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    expect(readout.funnel.total.offered).toBe(OFFER_COUNT);
    expect(readout.funnel.total.loaded).toBe(LOAD_COUNT);
    expect(readout.funnel.total.acceptanceRate).toBe(Number((LOAD_COUNT / OFFER_COUNT).toFixed(4)));
    expect(readout.funnel.byActorSurface).toHaveLength(1);
    expect(readout.funnel.byActorSurface[0]).toMatchObject({
      actorId: ACTOR,
      surface: SURFACE,
      offered: OFFER_COUNT,
      loaded: LOAD_COUNT
    });

    expect(readout.lifecycleCoverage.loadedCheckpoints).toBe(LOAD_COUNT);
    expect(readout.lifecycleCoverage.sessionless.loadEvents).toBe(0);
    expect(readout.lifecycleCoverage.sessionless.loadSource).toBe("ledger");
    expect(readout.outcomeCoverage.total.loadedSkillCount).toBe(LOAD_COUNT);
    expect(readout.outcomeCoverage.bySurface).toEqual([
      { surface: SURFACE, loadedSkillCount: LOAD_COUNT, ratedSkillCount: 0, coverageRate: 0 }
    ]);

    const ignoredLoaded = readout.leaderboards.mostIgnored.reduce((total, entry) => total + entry.loaded, 0);
    expect(ignoredLoaded).toBe(0);
    for (const entry of readout.leaderboards.mostIgnored) {
      expect(entry.offered).toBeGreaterThan(0);
    }

    // The three remaining sections that could conceivably absorb an offer row. None does: delivery
    // survival is hook-metadata evidence only, closeout compliance needs a Stop event, and reuse
    // needs a change row — so seven offers move none of them.
    expect(readout.deliverySurvival).toMatchObject({
      status: "insufficient-data",
      selected: 0,
      delivered: 0,
      dropped: 0,
      observedEvents: 0,
      unknownLegacyOfferEvents: 0
    });
    expect(readout.closeoutCompliance).toMatchObject({
      status: "insufficient-data",
      eligibleSessions: 0,
      compliantSessions: 0
    });
    expect(readout.reuseAfterChange).toMatchObject({ status: "insufficient-data", changedSkills: 0 });
  });

  it("counts only loads in reuse-after-change, never the offer that preceded them", () => {
    const { dataset, skills } = ledgerDataset();
    // A content change on every offered skill, before the window's evidence, so reuseAfterChange
    // actually scores and its load counter is exercised rather than short-circuited.
    dataset.resourceVersions = skills.map((candidate, index) => ({
      id: `ver_offer_evidence_${index}`,
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      resourceKind: "skill",
      resourceId: candidate.id,
      resourceName: candidate.name,
      version: 1,
      operation: "update",
      status: "active",
      sourceReceiptIds: [],
      contentHash: `hash_offer_evidence_${index}`,
      snapshot: {},
      changeSummary: "offer/load invariant fixture",
      createdAt: "2026-09-11T08:00:00.000Z"
    } as ResourceVersionRecord));

    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    expect(readout.reuseAfterChange.status).toBe("scored");
    expect(readout.reuseAfterChange.changedSkills).toBe(OFFER_COUNT);
    // Exactly the LOADED skills count as reused; the five offered-but-never-loaded skills do not,
    // even though each carries an offer row stamped `hook_observed_load` after the change.
    expect(readout.reuseAfterChange.reusedSkills).toBe(LOAD_COUNT);
    const rows = readout.reuseAfterChange.bySkill;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.loadEventsAfterChange).toBeLessThanOrEqual(1);
      expect(row.reuseAfterChange).toBe(row.loadEventsAfterChange === 1);
      expect(row.applicationEventsAfterChange).toBe(0);
    }
    const totalLoadsAfterChange = rows.reduce((total, row) => total + (row.loadEventsAfterChange ?? 0), 0);
    expect(totalLoadsAfterChange).toBeLessThanOrEqual(LOAD_COUNT);
  });

  it("does not move a single count when the evidence class on the offer rows changes", () => {
    const baseline = computeSkillAdoptionFromDataset(ledgerDataset().dataset, {
      workspaceId: WS,
      projectId: PROJECT
    });
    for (const evidenceClass of skillAttributionEvidenceClasses) {
      const readout = computeSkillAdoptionFromDataset(
        ledgerDataset({ offerEvidenceClass: evidenceClass }).dataset,
        { workspaceId: WS, projectId: PROJECT }
      );
      expect({
        offered: readout.funnel.total.offered,
        loaded: readout.funnel.total.loaded,
        acceptanceRate: readout.funnel.total.acceptanceRate,
        loadedCheckpoints: readout.lifecycleCoverage.loadedCheckpoints,
        loadedSkillCount: readout.outcomeCoverage.total.loadedSkillCount
      }).toEqual({
        offered: baseline.funnel.total.offered,
        loaded: baseline.funnel.total.loaded,
        acceptanceRate: baseline.funnel.total.acceptanceRate,
        loadedCheckpoints: baseline.lifecycleCoverage.loadedCheckpoints,
        loadedSkillCount: baseline.outcomeCoverage.total.loadedSkillCount
      });
    }
  });

  it("counts zero loads when the ledger holds offers only, whatever they are stamped with", () => {
    const { dataset, events } = ledgerDataset();
    dataset.skillAttributionEvents = events.filter(isSkillOfferAttributionEvent);
    const readout = computeSkillAdoptionFromDataset(dataset, { workspaceId: WS, projectId: PROJECT });

    expect(readout.funnel.total.offered).toBe(OFFER_COUNT);
    expect(readout.funnel.total.loaded).toBe(0);
    expect(readout.funnel.total.acceptanceRate).toBe(0);
    expect(readout.lifecycleCoverage.loadedCheckpoints).toBe(0);
    expect(readout.outcomeCoverage.total.loadedSkillCount).toBe(0);
    expect(readout.outcomeCoverage.status).toBe("insufficient-data");
  });
});
