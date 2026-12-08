import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { computeSkillAdoption, type SkillAdoptionInput, computeSkillAdoptionFromDataset } from "../src/skill-adoption.js";

import { createSkillAttributionEvent } from "../src/skill-attribution.js";
import { SKILL_HINT_DELIVERY_SCHEMA_VERSION } from "../src/skill-hint-delivery.js";
import type { SkillCandidate, SkillOutcomeEvent } from "../src/types.js";

const CHARACTERIZATION = JSON.parse(readFileSync(
  new URL("./fixtures/skill-adoption-characterization.json", import.meta.url),
  "utf8"
)) as unknown;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-07-06T12:00:00.000Z"));
});
afterEach(() => vi.useRealTimers());

describe("skill adoption phase characterization", () => {
  it("preserves the complete readout across phase extraction", () => {
    const readout = computeSkillAdoptionFromDataset(
      createDemoDataset(),
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      { now: "2026-07-06T12:00:00.000Z", topN: 10, includeBench: true }
    );

    expect(readout).toEqual(CHARACTERIZATION);
  });
});

// Rich input mirrors the existing adoption fixtures, with deterministic identities and time.
const NOW = "2026-07-06T12:00:00.000Z";
const CHANGE = "2026-07-05T10:00:00.000Z";
const LATER = "2026-07-05T11:00:00.000Z";
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };
function richInput(): SkillAdoptionInput {
  const candidate = (id: string, name: string, bench = false): SkillCandidate => ({
    id, ...SCOPE, scope: "project", name, description: "phase contract fixture",
    triggerReason: "test", status: "active", origin: "agent", sourceReceiptIds: [],
    evidence: bench ? { bench: true } : {},
    ...(bench ? { metadata: { bench: true, source: "bench" } } : {}),
    createdAt: CHANGE, updatedAt: CHANGE
  });
  const candidates = [
    candidate("skill_real", "shared-name"), candidate("skill_fixture", "shared-name", true),
    candidate("skill_unreused", "Unreused"), candidate("skill_unknown", "Unknown")
  ];
  const event = (id: string, skillId: string, eventKind: "load" | "application" | "verified_outcome", occurredAt: string, metadata = {}) =>
    createSkillAttributionEvent({
      id, ...SCOPE, skillId, eventKind, occurredAt, sourceIdentity: id, sessionId: "session_phase",
      evidenceClass: "environment_receipt", sourceKind: "tool_receipt", polarity: "positive",
      metadata: { actorId: "agent_codex", surface: "claude-code", ...metadata }
    });
  const rating = event("rating", "skill_real", "verified_outcome", LATER);
  const raw = (id: string, skillId: string, outcome: SkillOutcomeEvent["outcome"], recordedAt = LATER, sessionId: string | undefined = "session_phase"): SkillOutcomeEvent => ({
    id, ...SCOPE, scope: "project", skillId, outcome, recordedAt, createdAt: recordedAt,
    sessionId, inferred: false
  });
  const hook = (id: string, eventName: string, metadata: Record<string, unknown>, sessionId = "session_phase") => ({
    id, ...SCOPE, actorId: "agent_codex", surface: "claude-code", sessionId,
    eventName, createdAt: LATER, metadata
  });
  return {
    source: "dao", forgeBasis: "forge-review-log",
    caps: { hookEvents: 2000, skillAttributionEvents: 1000, skillOutcomeEvents: 2000, receipts: 2000 },
    candidates, usageRecords: [], applicationReceipts: [], forgeActions: [], noSkillCloseouts: [],
    hookEvents: [
      hook("delivery", "SessionStart", {
        skillHints: [{ name: "shared-name", slug: "shared-name", skillId: "skill_real", suggestionKey: "real-offer" }],
        skillHintDelivery: {
          schemaVersion: SKILL_HINT_DELIVERY_SCHEMA_VERSION,
          selectedSkillIds: ["skill_real", "skill_unreused"], deliveredSkillIds: ["skill_real"], droppedSkillIds: ["skill_unreused"],
          channels: {
            "hook-additional-context": { deliveredSkillIds: ["skill_real"], droppedSkillIds: [] },
            "filesystem-injection": { deliveredSkillIds: [], droppedSkillIds: ["skill_unreused"], dropReason: "budget" }
          }
        }
      }),
      hook("legacy", "UserPromptSubmit", { skillHints: [{ name: "Unknown", slug: "unknown", skillId: "skill_unknown", suggestionKey: "unknown-offer" }] }),
      hook("bench-load", "PostToolUse", { loadedSkillSources: [{ name: "shared-name", slug: "shared-name", sourceKind: "native_skill_tool", metadata: { bench: true } }] }, "session_bench"),
      hook("closeout", "Stop", { loadedSkillNames: ["shared-name"] })
    ],
    skillAttributionEvents: [
      event("at-change", "skill_real", "load", CHANGE),
      event("load", "skill_real", "load", LATER),
      event("application", "skill_real", "application", LATER),
      rating, event("rating-duplicate", "skill_real", "verified_outcome", LATER),
      event("observed-application", "skill_unknown", "application", LATER, { evidenceKind: "observed" }),
      event("observed-outcome", "skill_unknown", "verified_outcome", LATER, { evidenceKind: "observed" })
    ],
    outcomeEvents: [
      raw("raw-twin", "skill_real", "misled"),
      raw("raw-neutral", "skill_unreused", "neutral", "2026-07-05T11:01:00.000Z"),
      { ...raw("raw-sessionless", "skill_unknown", "stale"), sessionId: undefined },
      raw("raw-bench", "skill_fixture", "helped")
    ],
    resourceVersions: ["skill_real", "skill_unreused"].map((resourceId): NonNullable<SkillAdoptionInput["resourceVersions"]>[number] => ({
      id: `version_${resourceId}`, ...SCOPE, scope: "project", resourceKind: "skill", resourceId,
      resourceName: resourceId, version: 1, operation: "update", status: "active", sourceReceiptIds: [],
      contentHash: "fixture-hash", snapshot: {}, changeSummary: "content change", createdAt: "2026-07-05T09:00:00.000Z"
    })),
    resourceContributors: [{
      id: "contribution", workspaceId: SCOPE.workspaceId, resourceKind: "skill", resourceId: "skill_real",
      canonicalKey: "shared-name", contributorOwnerId: "user_fixture", contributorActorId: "agent_codex",
      contentHash: "fixture-new-hash", contributionKind: "variant", sourceReceiptIds: [], createdAt: CHANGE
    }]
  };
}

const RICH_CHARACTERIZATION = JSON.parse(readFileSync(
  new URL("./fixtures/skill-adoption-phases-rich.json", import.meta.url), "utf8"
)) as unknown;

describe("phase contracts through the public adoption projection", () => {
  it("pins the full mixed-evidence readout and preserves its inputs", () => {
    const input = richInput();
    const before = structuredClone(input);
    const readout = computeSkillAdoption(input, SCOPE, { now: NOW, topN: 10 });
    expect(readout).toEqual(RICH_CHARACTERIZATION);
    expect(JSON.stringify(readout)).toBe(JSON.stringify(RICH_CHARACTERIZATION));
    expect(input).toEqual(before);
  });

  it("unions ratings with ledger precedence, eclipse counts, sessionless evidence and bench quarantine", () => {
    const readout = computeSkillAdoption(richInput(), SCOPE, { now: NOW });
    expect(readout.outcomeCoverage).toMatchObject({
      outcomeMix: { helped: 1, neutral: 1, misled: 0, stale: 1 },
      discardedRawOutcomeEvents: 1, discardedLedgerOutcomeEvents: 1, unattributedOutcomeEvents: 1
    });
    expect(readout.observedCloseoutEvidence).toMatchObject({ applicationCheckpoints: 1, outcomeCheckpoints: 1 });
  });

  it("scores event-level delivery, sorts channels and leaves legacy offers unknown", () => {
    const readout = computeSkillAdoption(richInput(), SCOPE, { now: NOW });
    expect(readout.deliverySurvival).toEqual({
      status: "scored", selected: 2, delivered: 1, dropped: 1, observedEvents: 1,
      survivalRate: 0.5, unknownLegacyOfferEvents: 1,
      byChannel: [
        { channel: "filesystem-injection", selected: 1, delivered: 0, dropped: 1, survivalRate: 0 },
        { channel: "hook-additional-context", selected: 1, delivered: 1, dropped: 0, survivalRate: 1 }
      ]
    });
  });

  it.each([false, true])("resolves names by provenance with includeBench=%s", (includeBench) => {
    const input = richInput();
    input.skillAttributionEvents = [];
    input.outcomeEvents = [];
    input.hookEvents = input.hookEvents.filter((event) => event.id === "bench-load");
    const readout = computeSkillAdoption(input, SCOPE, { now: NOW, includeBench });
    expect(readout.outcomeCoverage.total.loadedSkillCount).toBe(includeBench ? 1 : 0);
    expect(readout.outcomeCoverage.unresolvedLoadedSlugs).toBe(includeBench ? 0 : 1);
    expect(readout.lifecycleCoverage.loadedCheckpoints).toBe(includeBench ? 1 : 0);
    // An application of the production namesake must never join the fixture's load.
    input.skillAttributionEvents = [createSkillAttributionEvent({
      id: "namesake-application", ...SCOPE, skillId: "skill_real", eventKind: "application",
      evidenceClass: "self_report", sourceKind: "self_report", polarity: "neutral",
      sessionId: "session_bench", occurredAt: LATER,
      metadata: { actorId: "agent_codex", surface: "claude-code" }
    })];
    const applied = computeSkillAdoption(input, SCOPE, { now: NOW, includeBench });
    expect(applied.lifecycleCoverage.appliedCheckpoints).toBe(1);
    expect(applied.lifecycleCoverage.appliedAfterLoadCheckpoints).toBe(0);
  });

  it("uses the latest content change, strict time boundaries and significance ordering before topN", () => {
    const full = computeSkillAdoption(richInput(), SCOPE, { now: NOW, topN: 10 });
    const capped = computeSkillAdoption(richInput(), SCOPE, { now: NOW, topN: 1 });
    expect(full.reuseAfterChange).toEqual({
      status: "scored", changedSkills: 2, reusedSkills: 1, reuseRate: 0.5,
      bySkill: [
        { skillId: "skill_unreused", name: "Unreused", latestChangeAt: "2026-07-05T09:00:00.000Z", reuseAfterChange: false, loadEventsAfterChange: 0, applicationEventsAfterChange: 0 },
        { skillId: "skill_real", name: "shared-name", latestChangeAt: CHANGE, reuseAfterChange: true, loadEventsAfterChange: 1, applicationEventsAfterChange: 1 },
        { skillId: "skill_unknown", name: "Unknown", latestChangeAt: null, reuseAfterChange: null, loadEventsAfterChange: null, applicationEventsAfterChange: null }
      ]
    });
    expect(capped.reuseAfterChange).toEqual({ ...full.reuseAfterChange, bySkill: full.reuseAfterChange.bySkill.slice(0, 1) });
  });

  it("keeps delivery and reuse missing signals in their original order for malformed or absent evidence", () => {
    const input = richInput();
    input.hookEvents = [{ ...input.hookEvents[0]!, metadata: { skillHintDelivery: { schemaVersion: "invalid" } } }];
    input.skillAttributionEvents = [];
    input.outcomeEvents = [];
    delete input.resourceVersions;
    delete input.resourceContributors;
    const readout = computeSkillAdoption(input, SCOPE, { now: NOW });
    expect(readout.missingSignals.slice(0, 2).map((signal) => signal.section)).toEqual(["deliverySurvival", "reuseAfterChange"]);
    expect(readout.deliverySurvival.survivalRate).toBeNull();
    expect(readout.reuseAfterChange.bySkill.every((row) => row.reuseAfterChange === null)).toBe(true);
  });
});
