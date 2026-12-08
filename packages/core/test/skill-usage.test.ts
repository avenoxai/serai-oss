import { describe, expect, it } from "vitest";
import {
  effectivenessScore,
  emptySkillOutcomes,
  hasRecentSkillReadEvidence,
  incrementSkillUsage,
  mergeSkillUsageRecordsForCandidate,
  planSkillRepairAskUsage,
  projectSkillAttentionRecords,
  recordSkillOutcomeOnRecord,
  skillViewEvidence,
  type SkillOutcome
} from "../src/skill-forge/usage.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createSkillCandidate } from "../src/skills.js";
import {
  SKILL_REPAIR_CONFIRMATION_ASK_HISTORY_LIMIT,
  SKILL_REPAIR_CONFIRMATION_ASKS_USAGE_KEY,
  skillRepairAskHistory
} from "../src/skill-closeout-enforcement.js";
import type { HubDataset, SkillUsageRecord, UUID } from "../src/types.js";

const HOUR_MS = 60 * 60 * 1000;

function datasetWithSkill(): { dataset: HubDataset; skillId: UUID } {
  const dataset = createDemoDataset();
  const skill = createSkillCandidate({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    name: "view-evidence probe skill",
    description: "A skill used to exercise read markers.",
    triggerReason: "Use for read-marker tests."
  });
  dataset.skills.push(skill);
  return { dataset, skillId: skill.id };
}

function usageFor(dataset: HubDataset, skillId: UUID): SkillUsageRecord | undefined {
  return dataset.skillUsage.find((record) => record.skillId === skillId);
}

const baseRecord: SkillUsageRecord = {
  id: "usage_skill",
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  scope: "project",
  skillId: "skill_demo",
  name: "demo-skill",
  origin: "agent",
  lifecycleState: "active",
  agentCreated: true,
  pinned: false,
  viewCount: 0,
  useCount: 0,
  patchCount: 0,
  createdAt: "2026-06-11T00:00:00.000Z",
  updatedAt: "2026-06-11T00:00:00.000Z"
};

describe("emptySkillOutcomes", () => {
  it("returns zeroed counters", () => {
    expect(emptySkillOutcomes()).toEqual({ helped: 0, neutral: 0, misled: 0, stale: 0 });
  });
});

describe("recordSkillOutcomeOnRecord", () => {
  it.each<SkillOutcome>(["helped", "neutral", "misled", "stale"])("increments %s without mutating the input", (outcome) => {
    const original: SkillUsageRecord = {
      ...baseRecord,
      outcomes: { helped: 1, neutral: 2, misled: 3, stale: 4 }
    };
    const updated = recordSkillOutcomeOnRecord(original, outcome, "2026-06-11T01:00:00.000Z");
    expect(updated).not.toBe(original);
    expect(updated.outcomes?.[outcome]).toBe((original.outcomes?.[outcome] ?? 0) + 1);
    expect(updated.lastOutcomeAt).toBe("2026-06-11T01:00:00.000Z");
    expect(updated.updatedAt).toBe("2026-06-11T01:00:00.000Z");
    expect(original.outcomes).toEqual({ helped: 1, neutral: 2, misled: 3, stale: 4 });
  });
});

describe("effectivenessScore", () => {
  const cases: Array<[string, SkillUsageRecord["outcomes"], number]> = [
    ["no outcomes", undefined, 0.5],
    ["helped only", { helped: 3, neutral: 0, misled: 0, stale: 0 }, 4 / 5],
    ["misled heavy", { helped: 1, neutral: 0, misled: 3, stale: 1 }, 2 / 7],
    ["neutral counted", { helped: 1, neutral: 50, misled: 1, stale: 0 }, 2 / 54]
  ];

  it.each(cases)("scores %s", (_label, outcomes, expected) => {
    expect(effectivenessScore({ ...baseRecord, outcomes })).toBeCloseTo(expected);
  });

  it("decays old positive helped outcomes toward neutral", () => {
    const record: SkillUsageRecord = {
      ...baseRecord,
      outcomes: { helped: 4, neutral: 0, misled: 0, stale: 0 },
      lastOutcomeAt: "2026-06-11T00:00:00.000Z"
    };

    expect(effectivenessScore(record, undefined, { now: "2026-09-09T00:00:00.000Z" })).toBeCloseTo(3 / 4);
  });

  it("does not decay old misled evidence through the positive outcome half-life", () => {
    const record: SkillUsageRecord = {
      ...baseRecord,
      outcomes: { helped: 0, neutral: 0, misled: 4, stale: 0 },
      lastOutcomeAt: "2026-06-11T00:00:00.000Z"
    };

    expect(effectivenessScore(record, undefined, { now: "2026-09-09T00:00:00.000Z" })).toBeCloseTo(1 / 6);
  });
});

describe("D5 view evidence — incrementSkillUsage view markers", () => {
  it("stamps a per-actor/session read marker plus the view counter and lastViewedAt", () => {
    const { dataset, skillId } = datasetWithSkill();
    incrementSkillUsage({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      skillIds: [skillId],
      counter: "view",
      viewEvidence: { actorId: "agent_codex", sessionId: "sess_1" },
      now: "2026-07-05T10:00:00.000Z"
    });

    const record = usageFor(dataset, skillId);
    expect(record?.viewCount).toBe(1);
    expect(record?.lastViewedAt).toBe("2026-07-05T10:00:00.000Z");
    expect(skillViewEvidence(record!)).toEqual([
      { actorId: "agent_codex", viewedAt: "2026-07-05T10:00:00.000Z", sessionId: "sess_1" }
    ]);
  });

  it("does not record a marker when viewEvidence is omitted (counter-only view)", () => {
    const { dataset, skillId } = datasetWithSkill();
    incrementSkillUsage({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      skillIds: [skillId],
      counter: "view",
      now: "2026-07-05T10:00:00.000Z"
    });

    const record = usageFor(dataset, skillId);
    expect(record?.viewCount).toBe(1);
    expect(skillViewEvidence(record!)).toEqual([]);
  });

  it("never records view markers for use/patch counters", () => {
    const { dataset, skillId } = datasetWithSkill();
    for (const counter of ["use", "patch"] as const) {
      incrementSkillUsage({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        skillIds: [skillId],
        counter,
        viewEvidence: { actorId: "agent_codex" },
        now: "2026-07-05T10:00:00.000Z"
      });
    }
    expect(skillViewEvidence(usageFor(dataset, skillId)!)).toEqual([]);
  });

  it("bounds the view-evidence array to the most recent 25 reads", () => {
    const { dataset, skillId } = datasetWithSkill();
    for (let index = 0; index < 30; index += 1) {
      incrementSkillUsage({
        dataset,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        skillIds: [skillId],
        counter: "view",
        viewEvidence: { actorId: `agent_${index}` },
        now: new Date(Date.parse("2026-07-05T00:00:00.000Z") + index * HOUR_MS).toISOString()
      });
    }
    const evidence = skillViewEvidence(usageFor(dataset, skillId)!);
    expect(evidence).toHaveLength(25);
    expect(evidence[0]?.actorId).toBe("agent_5");
    expect(evidence.at(-1)?.actorId).toBe("agent_29");
  });
});

describe("mergeSkillUsageRecordsForCandidate view evidence", () => {
  const candidate = createSkillCandidate({
    id: "skill_merged",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    name: "merged view evidence",
    description: "A merged skill used to exercise read-marker preservation.",
    triggerReason: "Use for merged read-marker tests."
  });

  function recordWithViews(id: string, startHour: number, count: number): SkillUsageRecord {
    return {
      ...baseRecord,
      id,
      skillId: `skill_${id}`,
      metadata: {
        skillViewEvidence: Array.from({ length: count }, (_, index) => ({
          actorId: `agent_${String(startHour + index).padStart(2, "0")}`,
          viewedAt: new Date(Date.parse("2026-07-05T00:00:00.000Z") + (startHour + index) * HOUR_MS).toISOString()
        }))
      }
    };
  }

  it("keeps the newest 25 markers in chronological order and projects them as views", () => {
    const merged = mergeSkillUsageRecordsForCandidate(candidate, [
      recordWithViews("older", 0, 20),
      recordWithViews("newer", 20, 20)
    ], "2026-07-07T00:00:00.000Z");

    const evidence = skillViewEvidence(merged);
    expect(evidence).toHaveLength(25);
    expect(evidence.map((entry) => entry.actorId)).toEqual(
      Array.from({ length: 25 }, (_, index) => `agent_${String(index + 15).padStart(2, "0")}`)
    );
    expect(projectSkillAttentionRecords({ usage: [merged] })).toEqual(
      evidence.map((entry) => ({ skillId: candidate.id, kind: "view", at: entry.viewedAt }))
    );
  });

  it("uses actor id as the deterministic tie-break and rejects metadata clobbering", () => {
    const first = recordWithViews("first", 0, 1);
    const second = recordWithViews("second", 0, 1);
    first.metadata = { skillViewEvidence: [{ actorId: "agent_z", viewedAt: "2026-07-05T00:00:00.000Z" }] };
    second.metadata = { skillViewEvidence: [{ actorId: "agent_a", viewedAt: "2026-07-05T00:00:00.000Z" }] };

    const merged = mergeSkillUsageRecordsForCandidate(candidate, [first, second], "2026-07-07T00:00:00.000Z", {
      skillViewEvidence: [{ actorId: "clobber", viewedAt: "2099-01-01T00:00:00.000Z" }]
    });

    expect(skillViewEvidence(merged).map((entry) => entry.actorId)).toEqual(["agent_a", "agent_z"]);
  });

  it("omits the metadata key when source records have no view markers", () => {
    const merged = mergeSkillUsageRecordsForCandidate(candidate, [{ ...baseRecord }], "2026-07-07T00:00:00.000Z");
    expect(merged.metadata).not.toHaveProperty("skillViewEvidence");
  });

  it("orders markers by time across sources, not by record order or string order", () => {
    const newer = recordWithViews("newer", 0, 0);
    const older = recordWithViews("older", 0, 0);
    newer.metadata = {
      skillViewEvidence: [
        { actorId: "agent_late", viewedAt: "2026-07-05T00:00:00.500Z" },
        { actorId: "agent_latest", viewedAt: "2026-07-05T02:00:00.000Z" }
      ]
    };
    // Second precision: "…00Z" sorts AFTER "…00.500Z" as a string, but is half a second earlier.
    older.metadata = { skillViewEvidence: [{ actorId: "agent_early", viewedAt: "2026-07-05T00:00:00Z" }] };

    const merged = mergeSkillUsageRecordsForCandidate(candidate, [newer, older], "2026-07-07T00:00:00.000Z");

    expect(skillViewEvidence(merged).map((entry) => entry.actorId)).toEqual(["agent_early", "agent_late", "agent_latest"]);
  });

  it("tags every carried marker with the skill the read happened on", () => {
    const merged = mergeSkillUsageRecordsForCandidate(candidate, [
      recordWithViews("alpha", 0, 1),
      recordWithViews("beta", 1, 1)
    ], "2026-07-07T00:00:00.000Z");

    expect(skillViewEvidence(merged).map((entry) => [entry.actorId, entry.inheritedFromSkillId])).toEqual([
      ["agent_00", "skill_alpha"],
      ["agent_01", "skill_beta"]
    ]);
  });

  it("keeps the original source through a chained merge and counts each read once", () => {
    const alpha = recordWithViews("alpha", 0, 2);
    const beta = recordWithViews("beta", 2, 2);
    const gamma = recordWithViews("gamma", 4, 1);
    const first = mergeSkillUsageRecordsForCandidate(candidate, [alpha, beta], "2026-07-06T00:00:00.000Z");
    const firstRow: SkillUsageRecord = { ...first, id: "usage_first", skillId: "skill_first" };

    // A+B -> M1, then M1+C -> M2: every read survives exactly once and still names its source.
    const chained = mergeSkillUsageRecordsForCandidate(candidate, [firstRow, gamma], "2026-07-07T00:00:00.000Z");
    expect(skillViewEvidence(chained).map((entry) => [entry.actorId, entry.inheritedFromSkillId])).toEqual([
      ["agent_00", "skill_alpha"],
      ["agent_01", "skill_alpha"],
      ["agent_02", "skill_beta"],
      ["agent_03", "skill_beta"],
      ["agent_04", "skill_gamma"]
    ]);

    // A+B -> M1, then A+M1 -> M2 (overlapping lineage): A's reads are not counted twice.
    const overlapping = mergeSkillUsageRecordsForCandidate(candidate, [alpha, firstRow], "2026-07-07T00:00:00.000Z");
    expect(skillViewEvidence(overlapping)).toHaveLength(4);
    expect(projectSkillAttentionRecords({ usage: [overlapping] }).filter((record) => record.kind === "view")).toHaveLength(4);

    // Merging the same rows twice is deterministic.
    expect(mergeSkillUsageRecordsForCandidate(candidate, [alpha, beta], "2026-07-06T00:00:00.000Z")).toEqual(first);
  });

  it.each([
    [null, { skillId: "ignored", viewCount: -1, useCount: 2 }],
    [{ skillId: "oversized", viewCount: 100, useCount: 100 }]
  ])("does not let malformed counter lineage erase a source's counts (%j)", (...sources) => {
    const original = { ...baseRecord, viewCount: 3, useCount: 4, metadata: { skillUsageCounterSources: sources } };
    const merged = mergeSkillUsageRecordsForCandidate(candidate, [original], "2026-07-07T00:00:00.000Z", {
      skillUsageCounterSources: [{ skillId: "clobber", viewCount: 999, useCount: 999 }]
    });
    expect(merged).toMatchObject({ viewCount: 3, useCount: 4 });
    expect(merged.metadata?.skillUsageCounterSources).toEqual([{ skillId: original.skillId, viewCount: 3, useCount: 4 }]);
    expect(original.viewCount).toBe(3);
  });

  it("leaves outcome evidence exactly as before while carrying view markers", () => {
    const withOutcome = recordWithViews("rated", 0, 1);
    withOutcome.metadata = {
      ...withOutcome.metadata,
      skillOutcomeEvidence: [{ outcome: "helped", recordedAt: "2026-07-05T03:00:00.000Z", sessionId: "sess_rated" }]
    };

    const merged = mergeSkillUsageRecordsForCandidate(candidate, [withOutcome], "2026-07-07T00:00:00.000Z", { provenance: "mergeSkills" });

    expect(merged.metadata?.provenance).toBe("mergeSkills");
    expect(merged.metadata?.skillOutcomeEvidence).toEqual([
      { outcome: "helped", recordedAt: "2026-07-05T03:00:00.000Z", sessionId: "sess_rated" }
    ]);
    expect(skillViewEvidence(merged)).toHaveLength(1);
  });
});

describe("D5 view evidence — hasRecentSkillReadEvidence", () => {
  function seedRead(actorId: string, options: { sessionId?: string; now: string }): { dataset: HubDataset; skillId: UUID } {
    const seed = datasetWithSkill();
    incrementSkillUsage({
      dataset: seed.dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      skillIds: [seed.skillId],
      counter: "view",
      viewEvidence: { actorId, sessionId: options.sessionId },
      now: options.now
    });
    return seed;
  }

  it("returns true for a same-actor read inside the recency window", () => {
    const { dataset, skillId } = seedRead("agent_codex", { now: "2026-07-05T09:00:00.000Z" });
    expect(hasRecentSkillReadEvidence({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      skillId,
      actorId: "agent_codex",
      windowMs: 24 * HOUR_MS,
      now: "2026-07-05T10:00:00.000Z"
    })).toBe(true);
  });

  it("returns false for a same-actor read that has fallen outside the window", () => {
    const { dataset, skillId } = seedRead("agent_codex", { now: "2026-07-04T09:00:00.000Z" });
    expect(hasRecentSkillReadEvidence({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      skillId,
      actorId: "agent_codex",
      windowMs: 24 * HOUR_MS,
      now: "2026-07-05T10:00:00.000Z"
    })).toBe(false);
  });

  it("returns true for a same-session read even far outside the window", () => {
    const { dataset, skillId } = seedRead("agent_codex", { sessionId: "sess_1", now: "2025-01-01T00:00:00.000Z" });
    expect(hasRecentSkillReadEvidence({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      skillId,
      actorId: "agent_codex",
      sessionId: "sess_1",
      windowMs: HOUR_MS,
      now: "2026-07-05T10:00:00.000Z"
    })).toBe(true);
  });

  it("returns false when only a different actor has read the skill", () => {
    const { dataset, skillId } = seedRead("agent_readonly", { now: "2026-07-05T09:59:00.000Z" });
    expect(hasRecentSkillReadEvidence({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      skillId,
      actorId: "agent_codex",
      windowMs: 24 * HOUR_MS,
      now: "2026-07-05T10:00:00.000Z"
    })).toBe(false);
  });

  it("never accepts a merge-inherited marker as a read of the merged skill", () => {
    const { dataset, skillId } = datasetWithSkill();
    dataset.skillUsage.push({
      ...baseRecord,
      id: "usage_merged_probe",
      skillId,
      metadata: {
        skillViewEvidence: [
          { actorId: "agent_codex", viewedAt: "2026-07-05T09:59:00.000Z", sessionId: "sess_1", inheritedFromSkillId: "skill_source" }
        ]
      }
    });
    const gate = { dataset, workspaceId: "ws_demo", projectId: "proj_serai", skillId, actorId: "agent_codex", windowMs: 24 * HOUR_MS, now: "2026-07-05T10:00:00.000Z" };

    // Neither the recency window nor a same-session match turns a read of the source into a read of this skill.
    expect(hasRecentSkillReadEvidence(gate)).toBe(false);
    expect(hasRecentSkillReadEvidence({ ...gate, sessionId: "sess_1" })).toBe(false);
  });

  it("accepts a marker whose inherited skill id is the skill itself", () => {
    const { dataset, skillId } = datasetWithSkill();
    dataset.skillUsage.push({
      ...baseRecord,
      id: "usage_self_probe",
      skillId,
      metadata: {
        skillViewEvidence: [{ actorId: "agent_codex", viewedAt: "2026-07-05T09:59:00.000Z", inheritedFromSkillId: skillId }]
      }
    });
    expect(hasRecentSkillReadEvidence({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      skillId,
      actorId: "agent_codex",
      windowMs: 24 * HOUR_MS,
      now: "2026-07-05T10:00:00.000Z"
    })).toBe(true);
  });

  it("returns false when the skill has no usage record at all", () => {
    const { dataset, skillId } = datasetWithSkill();
    expect(hasRecentSkillReadEvidence({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      skillId,
      actorId: "agent_codex",
      windowMs: 24 * HOUR_MS,
      now: "2026-07-05T10:00:00.000Z"
    })).toBe(false);
  });
});

describe("planSkillRepairAskUsage (B-SKILLEV-ASK-CAP)", () => {
  const KEY = "skill_improve_x:2026-07-01T00:00:00.000Z";

  function plan(dataset: HubDataset, skillId: UUID, sessionId: string, options: { actorId?: string; repairKey?: string; now?: string } = {}) {
    const skill = dataset.skills.find((item) => item.id === skillId)!;
    const record = planSkillRepairAskUsage({
      dataset,
      skill,
      actorId: options.actorId ?? "agent_codex",
      sessionId,
      repairKey: options.repairKey ?? KEY,
      now: options.now ?? "2026-07-06T00:00:00.000Z"
    });
    dataset.skillUsage = [...dataset.skillUsage.filter((item) => item.skillId !== skillId), record];
    return record;
  }

  it("creates the usage record when the skill has none, with one ask", () => {
    const { dataset, skillId } = datasetWithSkill();
    expect(usageFor(dataset, skillId)).toBeUndefined();

    const record = plan(dataset, skillId, "sess-1");

    expect(record).toMatchObject({ skillId, workspaceId: "ws_demo", useCount: 0, updatedAt: "2026-07-06T00:00:00.000Z" });
    expect(skillRepairAskHistory(record, "agent_codex")).toEqual({
      repairKey: KEY,
      asks: [{ sessionId: "sess-1", askedAt: "2026-07-06T00:00:00.000Z" }]
    });
  });

  it(`keeps only the newest ${SKILL_REPAIR_CONFIRMATION_ASK_HISTORY_LIMIT} asks`, () => {
    const { dataset, skillId } = datasetWithSkill();
    for (let index = 1; index <= SKILL_REPAIR_CONFIRMATION_ASK_HISTORY_LIMIT + 2; index += 1) {
      plan(dataset, skillId, `sess-${index}`, { now: `2026-07-06T00:0${index}:00.000Z` });
    }
    const asks = skillRepairAskHistory(usageFor(dataset, skillId), "agent_codex")?.asks ?? [];
    expect(asks).toHaveLength(SKILL_REPAIR_CONFIRMATION_ASK_HISTORY_LIMIT);
    expect(asks.map((ask) => ask.sessionId)).toEqual(["sess-3", "sess-4", "sess-5", "sess-6", "sess-7"]);
  });

  it("records a session once, so a replayed Stop adds nothing", () => {
    const { dataset, skillId } = datasetWithSkill();
    plan(dataset, skillId, "sess-1");
    const replayed = plan(dataset, skillId, "sess-1", { now: "2026-07-06T09:00:00.000Z" });
    expect(skillRepairAskHistory(replayed, "agent_codex")?.asks).toEqual([{ sessionId: "sess-1", askedAt: "2026-07-06T00:00:00.000Z" }]);
  });

  it("resets the actor's history when the repair key changes", () => {
    const { dataset, skillId } = datasetWithSkill();
    plan(dataset, skillId, "sess-1");
    plan(dataset, skillId, "sess-2");
    const record = plan(dataset, skillId, "sess-3", { repairKey: "skill_improve_x:2026-07-05T00:00:00.000Z" });
    expect(skillRepairAskHistory(record, "agent_codex")).toEqual({
      repairKey: "skill_improve_x:2026-07-05T00:00:00.000Z",
      asks: [{ sessionId: "sess-3", askedAt: "2026-07-06T00:00:00.000Z" }]
    });
  });

  it("leaves other actors' histories and every other metadata key intact, and does not mutate the input", () => {
    const { dataset, skillId } = datasetWithSkill();
    plan(dataset, skillId, "sess-other", { actorId: "agent_readonly" });
    const existing = usageFor(dataset, skillId)!;
    existing.metadata = { ...existing.metadata, hintOfferCount: 3, skillOutcomeEvidence: [{ outcome: "helped" }] };
    const snapshot = JSON.stringify(existing);

    const record = plan(dataset, skillId, "sess-1");

    expect(JSON.stringify(existing)).toBe(snapshot);
    expect(record.metadata?.hintOfferCount).toBe(3);
    expect(record.metadata?.skillOutcomeEvidence).toEqual([{ outcome: "helped" }]);
    expect(skillRepairAskHistory(record, "agent_readonly")?.asks.map((ask) => ask.sessionId)).toEqual(["sess-other"]);
    expect(skillRepairAskHistory(record, "agent_codex")?.asks.map((ask) => ask.sessionId)).toEqual(["sess-1"]);
  });

  it("builds on a caller-supplied base record instead of the dataset's", () => {
    const { dataset, skillId } = datasetWithSkill();
    plan(dataset, skillId, "sess-1");
    const base = { ...usageFor(dataset, skillId)!, useCount: 9, metadata: { fromSummary: true } };
    const skill = dataset.skills.find((item) => item.id === skillId)!;
    const record = planSkillRepairAskUsage({ dataset, skill, actorId: "agent_codex", sessionId: "sess-2", repairKey: KEY, now: "2026-07-06T01:00:00.000Z", base });
    expect(record.useCount).toBe(9);
    expect(record.metadata?.fromSummary).toBe(true);
    expect(skillRepairAskHistory(record, "agent_codex")?.asks.map((ask) => ask.sessionId)).toEqual(["sess-2"]);
  });
});

describe("skillRepairAskHistory", () => {
  it.each([
    ["no record", undefined],
    ["no metadata", { metadata: undefined }],
    ["a non-object history map", { metadata: { [SKILL_REPAIR_CONFIRMATION_ASKS_USAGE_KEY]: ["x"] } }],
    ["an entry with no repair key", { metadata: { [SKILL_REPAIR_CONFIRMATION_ASKS_USAGE_KEY]: { agent_codex: { asks: [] } } } }]
  ])("returns undefined for %s", (_label, record) => {
    expect(skillRepairAskHistory(record as SkillUsageRecord | undefined, "agent_codex")).toBeUndefined();
  });

  it("drops malformed asks and keeps well-formed ones", () => {
    const record = { metadata: { [SKILL_REPAIR_CONFIRMATION_ASKS_USAGE_KEY]: { agent_codex: {
      repairKey: "k",
      asks: [{ sessionId: "s1", askedAt: "t1" }, { sessionId: 7, askedAt: "t2" }, "junk", { sessionId: "", askedAt: "t3" }, { sessionId: "s4" }]
    } } } };
    expect(skillRepairAskHistory(record, "agent_codex")).toEqual({ repairKey: "k", asks: [{ sessionId: "s1", askedAt: "t1" }] });
  });
});
