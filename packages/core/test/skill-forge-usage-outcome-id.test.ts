import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { applySkillOutcomesToDataset } from "../src/skill-forge.js";
import { slugifySkillName } from "../src/skills.js";
import { InMemoryHubStore } from "../src/store/in-memory.js";
import type { HubDataset, SkillCandidate, SkillOutcomeEvent } from "../src/types.js";

const NOW = "2026-09-12T04:00:00.000Z";
const ACTOR_A = "agent_codex";
const ACTOR_B = "agent_claude";

/** A live, in-scope skill from the fresh fixture — never the shared `demoDataset` singleton. */
function targetSkill(dataset: HubDataset): SkillCandidate {
  const skill = dataset.skills.find((candidate) => candidate.status !== "archived");
  if (!skill) throw new Error("demo dataset carries no usable skill candidate");
  return skill;
}

function rate(
  dataset: HubDataset,
  skill: SkillCandidate,
  overrides: { actorId: string; sessionId?: string; note?: string; outcome?: "helped" | "misled" | "stale" }
) {
  const summary = applySkillOutcomesToDataset({
    dataset,
    workspaceId: skill.workspaceId,
    projectId: skill.projectId,
    actorId: overrides.actorId,
    skillOutcomes: [{
      slug: slugifySkillName(skill.name),
      outcome: overrides.outcome ?? "misled",
      ...(overrides.note ? { note: overrides.note } : {})
    }],
    sessionId: overrides.sessionId,
    now: NOW
  });
  if (!summary) throw new Error("applySkillOutcomesToDataset returned no summary");
  return summary;
}

describe("applySkillOutcomesToDataset — outcome-event id identity (W2-A#6)", () => {
  it("keeps the skill prefix and the `${now}_${index}` tail", () => {
    const dataset = createDemoDataset();
    const skill = targetSkill(dataset);

    const summary = rate(dataset, skill, { actorId: ACTOR_A, sessionId: "session_one" });

    expect(summary.events).toHaveLength(1);
    expect(summary.events[0]!.id.startsWith(`skill_outcome_${skill.id}_`)).toBe(true);
    expect(summary.events[0]!.id.endsWith(`_${NOW}_0`)).toBe(true);
  });

  it("is deterministic for identical inputs, so a replay is byte-identical", () => {
    const first = createDemoDataset();
    const second = createDemoDataset();
    const skill = targetSkill(first);

    const a = rate(first, skill, { actorId: ACTOR_A, sessionId: "session_one", note: "stale anchors" });
    const b = rate(second, targetSkill(second), { actorId: ACTOR_A, sessionId: "session_one", note: "stale anchors" });

    expect(a.events[0]!.id).toBe(b.events[0]!.id);
    expect(a.events[0]).toEqual(b.events[0]);
  });

  it("separates two actors rating the same skill at the same instant", () => {
    const dataset = createDemoDataset();
    const skill = targetSkill(dataset);

    const a = rate(dataset, skill, { actorId: ACTOR_A, sessionId: "session_one" });
    const b = rate(dataset, skill, { actorId: ACTOR_B, sessionId: "session_two" });

    expect(a.events[0]!.id).not.toBe(b.events[0]!.id);
  });

  it("separates two sessions of the SAME actor at the same instant", () => {
    const dataset = createDemoDataset();
    const skill = targetSkill(dataset);

    const a = rate(dataset, skill, { actorId: ACTOR_A, sessionId: "session_one" });
    const b = rate(dataset, skill, { actorId: ACTOR_A, sessionId: "session_two" });

    expect(a.events[0]!.id).not.toBe(b.events[0]!.id);
  });

  it("separates distinct ratings from the same actor and session at the same instant", () => {
    const dataset = createDemoDataset();
    const skill = targetSkill(dataset);

    const misled = rate(dataset, skill, {
      actorId: ACTOR_A,
      sessionId: "session_one",
      outcome: "misled",
      note: "the command was wrong"
    });
    const stale = rate(dataset, skill, {
      actorId: ACTOR_A,
      sessionId: "session_one",
      outcome: "stale",
      note: "the command has since changed"
    });

    expect(misled.events[0]!.id).not.toBe(stale.events[0]!.id);
  });

  it("carries no reversible actor or session handle in the id", () => {
    const dataset = createDemoDataset();
    const skill = targetSkill(dataset);

    const id = rate(dataset, skill, { actorId: ACTOR_A, sessionId: "session_one" }).events[0]!.id;

    expect(id).not.toContain(ACTOR_A);
    expect(id).not.toContain("session_one");
  });

  it("lets both actors' verdicts persist through the append-only store", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const skill = targetSkill(dataset);
    const before = store.snapshot().skillOutcomeEvents.length;

    const a = rate(dataset, skill, { actorId: ACTOR_A, sessionId: "session_one", note: "a" });
    const b = rate(dataset, skill, { actorId: ACTOR_B, sessionId: "session_two", note: "b" });

    // Before the fix the second append threw "already exists and cannot be mutated" and that
    // actor's verdict was dropped on the floor.
    for (const event of [...a.events, ...b.events]) {
      expect(() => store.appendSkillOutcomeEvent(event)).not.toThrow();
    }
    const stored = store.snapshot().skillOutcomeEvents;
    expect(stored.length).toBe(before + 2);
    expect(new Set(stored.slice(before).map((event) => event.id)).size).toBe(2);
  });

  it("stays idempotent when the SAME call is replayed", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const skill = targetSkill(dataset);
    const before = store.snapshot().skillOutcomeEvents.length;

    const first = rate(dataset, skill, { actorId: ACTOR_A, sessionId: "session_one", note: "same note" });
    store.appendSkillOutcomeEvent(first.events[0]!);
    const replay = rate(dataset, skill, { actorId: ACTOR_A, sessionId: "session_one", note: "same note" });

    expect(() => store.appendSkillOutcomeEvent(replay.events[0]!)).not.toThrow();
    expect(store.snapshot().skillOutcomeEvents.length).toBe(before + 1);
  });

  it("still accepts a row minted under the LEGACY id shape (ids are opaque, nothing parses them)", () => {
    const dataset = createDemoDataset();
    const store = new InMemoryHubStore(dataset);
    const skill = targetSkill(dataset);
    const legacy: SkillOutcomeEvent = {
      id: `skill_outcome_${skill.id}_${NOW}_0`,
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      scope: skill.scope,
      skillId: skill.id,
      outcome: "helped",
      recordedAt: NOW,
      inferred: false,
      createdAt: NOW
    };

    const stored = store.appendSkillOutcomeEvent(legacy);
    expect(stored).toEqual(legacy);
    // Re-appending the untouched legacy row is still a no-op, and the new shape does not collide
    // with it: no backfill is implied by the id change.
    expect(() => store.appendSkillOutcomeEvent(legacy)).not.toThrow();
    const fresh = rate(dataset, skill, { actorId: ACTOR_A, sessionId: "session_one", outcome: "helped" });
    expect(fresh.events[0]!.id).not.toBe(legacy.id);
    expect(store.snapshot().skillOutcomeEvents.filter((event) => event.id === legacy.id)).toHaveLength(1);
  });
});
