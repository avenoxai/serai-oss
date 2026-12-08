import { describe, expect, it } from "vitest";
import {
  DEFAULT_SKILL_ATTENTION_WINDOW_DAYS,
  compareSkillAttentionRecency,
  deriveSkillAttention,
  emptySkillAttention,
  projectSkillAttentionRecords,
  skillAttentionRank,
  type SkillAttentionRecord
} from "../src/skill-attention.js";
import { createDemoDataset } from "../src/fixtures.js";
import { planSkillUsageIncrement } from "../src/skill-forge/usage.js";
import { createSkillCandidate } from "../src/skills.js";
import type { HubDataset, SkillAttributionEvent, SkillOutcomeEvent, SkillUsageRecord } from "../src/types.js";

const now = "2026-06-11T05:00:00.000Z";

const DAY_MS = 24 * 60 * 60 * 1000;

function daysBefore(days: number): string {
  return new Date(Date.parse(now) - days * DAY_MS).toISOString();
}

/** `days` before `now`, nudged by `ms` (negative = a hair more recent, positive = a hair older). */
function daysBeforePlusMs(days: number, ms: number): string {
  return new Date(Date.parse(now) - days * DAY_MS - ms).toISOString();
}

function usageRecord(overrides: Partial<SkillUsageRecord> & { skillId: string }): SkillUsageRecord {
  return {
    id: `usage_${overrides.skillId}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    name: overrides.skillId,
    origin: "agent",
    lifecycleState: "active",
    agentCreated: true,
    pinned: false,
    viewCount: 0,
    useCount: 0,
    patchCount: 0,
    createdAt: daysBefore(120),
    updatedAt: now,
    ...overrides
  } as SkillUsageRecord;
}

function outcomeEvent(skillId: string, recordedAt: string): SkillOutcomeEvent {
  return {
    id: `outcome_${skillId}_${recordedAt}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    skillId,
    outcome: "helped",
    recordedAt,
    inferred: false,
    createdAt: recordedAt
  };
}

function attributionEvent(overrides: Partial<SkillAttributionEvent> & { skillId: string }): SkillAttributionEvent {
  return {
    id: `attribution_${overrides.skillId}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    eventKind: "load",
    evidenceClass: "hook_observed_load",
    sourceKind: "hook_event",
    polarity: "positive",
    confidence: 1,
    receiptIds: [],
    sourceHash: `hash_${overrides.skillId}`,
    metadata: { nativeLoad: true },
    occurredAt: daysBefore(1),
    createdAt: daysBefore(1),
    ...overrides
  };
}

describe("deriveSkillAttention", () => {
  it("returns nothing for no records", () => {
    expect(deriveSkillAttention([], { now }).size).toBe(0);
  });

  it("counts only signals inside the window but keeps recency window-independent", () => {
    const records: SkillAttentionRecord[] = [
      { skillId: "skill_a", kind: "use", at: daysBefore(1) },
      { skillId: "skill_a", kind: "use", at: daysBefore(29) },
      { skillId: "skill_a", kind: "use", at: daysBefore(45) },
      { skillId: "skill_a", kind: "view", at: daysBefore(3) },
      { skillId: "skill_a", kind: "view", at: daysBefore(200) }
    ];
    const attention = deriveSkillAttention(records, { now });
    const entry = attention.get("skill_a");
    expect(entry).toMatchObject({
      skillId: "skill_a",
      windowDays: DEFAULT_SKILL_ATTENTION_WINDOW_DAYS,
      useCount: 2,
      viewCount: 1,
      lastUsedAt: daysBefore(1),
      lastViewedAt: daysBefore(3),
      lastTouchedAt: daysBefore(1),
      bucket: "active"
    });
    expect(entry?.idleDays).toBeCloseTo(1, 6);
  });

  it("honours a narrower window", () => {
    const records: SkillAttentionRecord[] = [
      { skillId: "skill_a", kind: "use", at: daysBefore(2) },
      { skillId: "skill_a", kind: "use", at: daysBefore(20) }
    ];
    expect(deriveSkillAttention(records, { now, windowDays: 7 }).get("skill_a")).toMatchObject({
      windowDays: 7,
      useCount: 1
    });
  });

  it("buckets by idleness: active, quiet at 14 days, dormant at 30", () => {
    const attention = deriveSkillAttention([
      { skillId: "skill_active", kind: "use", at: daysBefore(13) },
      { skillId: "skill_quiet", kind: "use", at: daysBefore(14) },
      { skillId: "skill_dormant", kind: "view", at: daysBefore(31) }
    ], { now });
    expect(attention.get("skill_active")?.bucket).toBe("active");
    expect(attention.get("skill_quiet")?.bucket).toBe("quiet");
    expect(attention.get("skill_dormant")?.bucket).toBe("dormant");
    // A dormant skill's stale signal still falls outside the 30-day counting window.
    expect(attention.get("skill_dormant")?.viewCount).toBe(0);
  });

  it.each([
    ["1 ms short of 14 idle days", "active", daysBeforePlusMs(14, -1)],
    ["exactly 14 idle days", "quiet", daysBefore(14)],
    ["1 ms short of 30 idle days", "quiet", daysBeforePlusMs(30, -1)],
    ["exactly 30 idle days", "dormant", daysBefore(30)]
  ] as const)("buckets %s as %s", (_label, bucket, at) => {
    expect(deriveSkillAttention([{ skillId: "skill_a", kind: "use", at }], { now }).get("skill_a")?.bucket).toBe(bucket);
  });

  it.each([
    ["exactly on the floor", 1, daysBefore(7)],
    ["1 ms before the floor", 0, daysBeforePlusMs(7, 1)]
  ] as const)("keeps the counting window floor inclusive: a use %s counts %i", (_label, useCount, at) => {
    expect(deriveSkillAttention([{ skillId: "skill_a", kind: "use", at }], { now, windowDays: 7 }).get("skill_a"))
      .toMatchObject({ useCount, lastUsedAt: at });
  });

  it("counts a use exactly 30 days old in the default window even though its skill is already dormant", () => {
    // The default window floor and the dormant threshold coincide at 30 days; both are inclusive.
    expect(deriveSkillAttention([{ skillId: "skill_a", kind: "use", at: daysBefore(30) }], { now }).get("skill_a"))
      .toMatchObject({ useCount: 1, bucket: "dormant" });
  });

  it("ignores unparseable timestamps and treats recency-only markers as uncounted", () => {
    const attention = deriveSkillAttention([
      { skillId: "skill_a", kind: "use", at: "not-a-date" },
      { skillId: "skill_a", kind: "use", at: daysBefore(2), counts: false }
    ], { now });
    expect(attention.get("skill_a")).toMatchObject({ useCount: 0, lastUsedAt: daysBefore(2), bucket: "active" });
  });

  it("ranks active before quiet before dormant or unknown", () => {
    expect(skillAttentionRank(emptySkillAttention("skill_a"))).toBe(2);
    expect(skillAttentionRank(undefined)).toBe(2);
    const attention = deriveSkillAttention([
      { skillId: "skill_active", kind: "use", at: daysBefore(1) },
      { skillId: "skill_quiet", kind: "use", at: daysBefore(20) }
    ], { now });
    expect(skillAttentionRank(attention.get("skill_active"))).toBe(0);
    expect(skillAttentionRank(attention.get("skill_quiet"))).toBe(1);
  });
});

describe("projectSkillAttentionRecords", () => {
  it("projects outcome events as uses, view markers as views, and lastUsedAt as recency only", () => {
    const records = projectSkillAttentionRecords({
      usage: [usageRecord({
        skillId: "skill_a",
        lastUsedAt: daysBefore(2),
        lastViewedAt: daysBefore(4),
        metadata: {
          skillViewEvidence: [
            { actorId: "agent_codex", viewedAt: daysBefore(4) },
            { actorId: "agent_codex", viewedAt: daysBefore(40) }
          ]
        }
      })],
      outcomeEvents: [outcomeEvent("skill_a", daysBefore(2)), outcomeEvent("skill_a", daysBefore(90))]
    });
    const attention = deriveSkillAttention(records, { now });
    expect(attention.get("skill_a")).toMatchObject({
      useCount: 1,
      viewCount: 1,
      lastUsedAt: daysBefore(2),
      lastViewedAt: daysBefore(4),
      bucket: "active"
    });
  });

  it("keeps recency from a usage row whose events have aged out of the bounded arrays", () => {
    const records = projectSkillAttentionRecords({
      usage: [usageRecord({ skillId: "skill_b", lastUsedAt: daysBefore(5) })]
    });
    expect(deriveSkillAttention(records, { now }).get("skill_b")).toMatchObject({
      useCount: 0,
      viewCount: 0,
      bucket: "active"
    });
  });

  it("counts native hook-observed loads as views without counting marker-stamping verb loads", () => {
    const native = attributionEvent({ skillId: "skill_native" });
    const records = projectSkillAttentionRecords({
      attributionEvents: [
        native,
        attributionEvent({ id: "verb", skillId: "skill_verb", sourceKind: "skill_read" }),
        attributionEvent({ id: "not-native", skillId: "skill_not_native", metadata: {} }),
        attributionEvent({ id: "application", skillId: "skill_observed_application", eventKind: "application", metadata: { nativeLoad: true, evidenceKind: "observed" } })
      ]
    });

    expect(records).toEqual([{ skillId: "skill_native", kind: "view", at: native.occurredAt }]);
    expect(deriveSkillAttention(records, { now }).get("skill_native")).toMatchObject({
      viewCount: 1,
      lastViewedAt: daysBefore(1),
      bucket: "active"
    });
  });

  it("counts only a literal nativeLoad flag on a hook-observed load row", () => {
    // The projection trusts the row shape the native-load writer mints, nothing looser: a truthy
    // string, a number, a different source kind or a non-load event must not become a view.
    const lookalikes = [
      attributionEvent({ id: "string-flag", skillId: "skill_string", metadata: { nativeLoad: "true" } }),
      attributionEvent({ id: "number-flag", skillId: "skill_number", metadata: { nativeLoad: 1 } }),
      attributionEvent({ id: "no-metadata", skillId: "skill_bare", metadata: undefined }),
      attributionEvent({ id: "hinted", skillId: "skill_hinted", metadata: { hintSuggestionKey: "hint" } }),
      attributionEvent({ id: "use-skill", skillId: "skill_use", sourceKind: "hub_use_skill" }),
      attributionEvent({ id: "self-report", skillId: "skill_self", sourceKind: "self_report" }),
      attributionEvent({ id: "offer", skillId: "skill_offer", eventKind: "offer" }),
      attributionEvent({ id: "outcome", skillId: "skill_outcome", eventKind: "verified_outcome" })
    ];
    expect(projectSkillAttentionRecords({ attributionEvents: lookalikes })).toEqual([]);
  });

  it("counts one view per native load row and ignores an unparseable load time", () => {
    const records = projectSkillAttentionRecords({
      attributionEvents: [
        attributionEvent({ id: "first", skillId: "skill_native", occurredAt: daysBefore(40) }),
        attributionEvent({ id: "second", skillId: "skill_native", occurredAt: daysBefore(3) }),
        attributionEvent({ id: "third", skillId: "skill_native", occurredAt: daysBefore(2) }),
        attributionEvent({ id: "broken", skillId: "skill_native", occurredAt: "not-a-date" })
      ]
    });
    // Two rows fall inside the 30-day window; the 40-day-old one only sets no newer recency.
    expect(deriveSkillAttention(records, { now }).get("skill_native")).toMatchObject({
      viewCount: 2,
      useCount: 0,
      lastViewedAt: daysBefore(2),
      bucket: "active"
    });
    // A native load never reads as a use, however many rows there are.
    expect(records.every((record) => record.kind === "view")).toBe(true);
  });

  it("projects nothing from an empty source", () => {
    expect(projectSkillAttentionRecords({})).toEqual([]);
  });
});

// PRLAND-0923-F5: context-frame assembly bumps the view counter for EVERY skill a frame serves
// (`planSkillUsageIncrement({ counter: "view" })` with no read evidence), which refreshes
// `lastViewedAt` and nothing else. Only a deliberate read (a `skillViewEvidence` marker, stamped by
// the skill-read and load verbs) or a use may move a skill's attention.
describe("context-frame exposure alone never moves attention (PRLAND-0923-F5)", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai" } as const;

  function fixture() {
    const dataset = createDemoDataset();
    const skill = createSkillCandidate({
      id: "skill_attention_exposure",
      ...scope,
      actorId: "agent_codex",
      name: "Exposure Attention Fixture",
      description: "fixture",
      triggerReason: "attention exposure fixture",
      status: "active",
      origin: "agent",
      draftContent: "# Exposure Attention Fixture\n\nSafe procedure."
    });
    dataset.skills.push(skill);
    return { dataset, skill };
  }

  /** What context-frame assembly and a skill-read verb do: the real usage writer, applied. */
  function bumpView(dataset: HubDataset, skillId: string, at: string, viewEvidence?: { actorId: string }): void {
    for (const updated of planSkillUsageIncrement({ dataset, ...scope, skillIds: [skillId], counter: "view", now: at, viewEvidence })) {
      const index = dataset.skillUsage.findIndex((row) => row.id === updated.id);
      if (index >= 0) dataset.skillUsage[index] = updated;
      else dataset.skillUsage.push(updated);
    }
  }

  function attentionOf(dataset: HubDataset, skillId: string) {
    return deriveSkillAttention(projectSkillAttentionRecords({
      usage: dataset.skillUsage,
      outcomeEvents: dataset.skillOutcomeEvents
    }), { now }).get(skillId);
  }

  it.each([
    ["no other signal", (_dataset: HubDataset, _skillId: string): void => undefined, "dormant"],
    ["a deliberate read 20 days ago", (dataset: HubDataset, skillId: string): void =>
      bumpView(dataset, skillId, daysBefore(20), { actorId: "agent_codex" }), "quiet"],
    ["a use 40 days ago", (dataset: HubDataset, skillId: string): void =>
      void dataset.skillOutcomeEvents.push(outcomeEvent(skillId, daysBefore(40))), "dormant"]
  ] as const)("keeps the bucket of a skill with %s after frames serve it", (_label, plantPriorSignal, bucket) => {
    const { dataset, skill } = fixture();
    plantPriorSignal(dataset, skill.id);
    const before = attentionOf(dataset, skill.id);

    bumpView(dataset, skill.id, daysBefore(3));
    bumpView(dataset, skill.id, daysBefore(0.01));

    const usage = dataset.skillUsage.find((row) => row.skillId === skill.id);
    expect(usage?.lastViewedAt).toBe(daysBefore(0.01));
    expect(attentionOf(dataset, skill.id)).toEqual(before);
    expect((attentionOf(dataset, skill.id) ?? emptySkillAttention(skill.id)).bucket).toBe(bucket);
  });

  it("still moves the bucket on a deliberate read through the same writer", () => {
    const { dataset, skill } = fixture();
    bumpView(dataset, skill.id, daysBefore(1), { actorId: "agent_codex" });
    expect(attentionOf(dataset, skill.id)).toMatchObject({
      viewCount: 1,
      lastViewedAt: daysBefore(1),
      bucket: "active"
    });
  });

  it("keeps the newest deliberate read as recency once older reads fall out of the bounded markers", () => {
    const { dataset, skill } = fixture();
    for (let day = 60; day >= 1; day -= 1) bumpView(dataset, skill.id, daysBefore(day), { actorId: "agent_codex" });
    bumpView(dataset, skill.id, daysBefore(0.01));
    expect(attentionOf(dataset, skill.id)).toMatchObject({ lastViewedAt: daysBefore(1), bucket: "active" });
  });
});

describe("attention recency compares instants, not strings", () => {
  // 12:30+03:00 is 09:30Z and 12:00+03:00 is 09:00Z: both sort AFTER 10:00Z as strings but happen
  // before it. The Supabase backend hydrates timestamptz as `+00:00` while app markers use `Z`.
  it("picks the later instant for last-used, last-viewed, and last-touched across mixed offsets", () => {
    const attention = deriveSkillAttention([
      { skillId: "skill_a", kind: "use", at: "2026-06-10T12:30:00+03:00" },
      { skillId: "skill_a", kind: "use", at: "2026-06-10T10:00:00.000Z" },
      { skillId: "skill_a", kind: "view", at: "2026-06-10T12:00:00+03:00" }
    ], { now });
    expect(attention.get("skill_a")).toMatchObject({
      useCount: 2,
      viewCount: 1,
      lastUsedAt: "2026-06-10T10:00:00.000Z",
      lastViewedAt: "2026-06-10T12:00:00+03:00",
      lastTouchedAt: "2026-06-10T10:00:00.000Z",
      bucket: "active"
    });
    expect(attention.get("skill_a")?.idleDays).toBeCloseTo(19 / 24, 6);
  });

  const touched = (skillId: string, at: string) => deriveSkillAttention([{ skillId, kind: "use", at }], { now }).get(skillId);

  it.each([
    ["the later instant first even when its string sorts lower", touched("a", "2026-06-10T10:00:00.000Z"), touched("b", "2026-06-10T12:00:00+03:00"), -1],
    ["the earlier instant after the later one", touched("a", "2026-06-10T12:00:00+03:00"), touched("b", "2026-06-10T10:00:00.000Z"), 1],
    ["equal instants in different notation as a tie", touched("a", "2026-06-10T10:00:00.000Z"), touched("b", "2026-06-10T10:00:00+00:00"), 0],
    ["a never-touched summary after a touched one", emptySkillAttention("a"), touched("b", "2026-01-01T00:00:00.000Z"), 1],
    ["a missing summary after a touched one", undefined, touched("b", "2026-01-01T00:00:00.000Z"), 1],
    ["two untouched summaries as a tie", undefined, emptySkillAttention("b"), 0]
  ])("orders %s", (_label, left, right, expected) => {
    expect(Math.sign(compareSkillAttentionRecency(left, right))).toBe(expected);
  });
});
