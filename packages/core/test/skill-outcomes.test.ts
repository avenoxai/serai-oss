import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildContextBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { createReceipt } from "../src/receipt.js";
import {
  createReceiptLinkedSkillApplicationCheckpoint,
  createSkillApplicationAttributionEvent,
  createSkillLoadAttributionEvent,
  projectSkillAttribution
} from "../src/skill-attribution.js";
import { applySkillOutcomesToDataset, skillOutcomeEvidence, validateSkillOutcomes } from "../src/skill-forge.js";
import type { HookEventName, SkillCandidate, SkillUsageRecord } from "../src/types.js";

const fixedNow = "2026-06-11T09:30:00.000Z";

function fixtureSkill(dataset: ReturnType<typeof createDemoDataset>, id: string): SkillCandidate {
  const skill = dataset.skills.find((item) => item.id === id);
  if (!skill) throw new Error(`Missing fixture skill ${id}`);
  return skill;
}

function fixtureUsage(dataset: ReturnType<typeof createDemoDataset>, skillId: string): SkillUsageRecord {
  const usage = dataset.skillUsage.find((item) => item.skillId === skillId);
  if (!usage) throw new Error(`Missing fixture usage ${skillId}`);
  return usage;
}

function clonedSkill(base: SkillCandidate, id: string, name: string, description = name): SkillCandidate {
  return {
    ...base,
    id,
    name,
    description,
    triggerReason: description
  };
}

function usageFor(skill: SkillCandidate, overrides: Partial<SkillUsageRecord>): SkillUsageRecord {
  return {
    id: `usage_${skill.id}`,
    workspaceId: skill.workspaceId,
    projectId: skill.projectId,
    scope: skill.scope,
    skillId: skill.id,
    name: skill.name,
    origin: skill.origin,
    lifecycleState: "active",
    agentCreated: true,
    pinned: false,
    viewCount: 0,
    useCount: 0,
    patchCount: 0,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides
  };
}

function appendPriorApplication(
  dataset: ReturnType<typeof createDemoDataset>,
  sessionId: string,
  occurredAt = "2026-06-11T09:29:00.000Z"
): void {
  const skill = fixtureSkill(dataset, "skill_serai_skill_forge");
  dataset.skillAttributionEvents.push(createSkillApplicationAttributionEvent({
    skill,
    sourceKind: "hub_use_skill",
    actorId: "agent_codex",
    sessionId,
    occurredAt,
    intent: "Apply the skill before closeout"
  }));
}

describe("evaluateHookEvent skillOutcomes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(fixedNow));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["Stop", "PreCompact"] as HookEventName[])("%s applies counters and lastOutcomeAt", (eventName) => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName,
      skillOutcomes: [{ slug: "serai-skill-forge", outcome: "helped", note: "used for closeout" }]
    });

    const usage = fixtureUsage(dataset, "skill_serai_skill_forge");
    expect(usage.outcomes?.helped).toBe(1);
    expect(usage.lastOutcomeAt).toBe(fixedNow);
    expect(result.skillOutcomeSummary?.applied).toEqual([
      expect.objectContaining({ slug: "serai-skill-forge", outcome: "helped", note: "used for closeout" })
    ]);
    expect(result.skillOutcomeSummary?.events).toEqual([
      expect.objectContaining({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        skillId: "skill_serai_skill_forge",
        outcome: "helped",
        recordedAt: fixedNow,
        inferred: false,
        note: "used for closeout",
        receiptId: result.receipt?.id
      })
    ]);
    expect(result.receipt?.metadata).toEqual(expect.objectContaining({ skillOutcomesApplied: 1, skillOutcomesIgnored: 0 }));
  });

  it("records bounded session and run provenance for promotion gates", () => {
    const dataset = createDemoDataset();
    dataset.runs.push({
      id: "run_skill_success",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_skill_success",
      status: "succeeded",
      safeSummary: {},
      lastSequence: 0,
      startedAt: "2026-06-11T09:00:00.000Z",
      updatedAt: "2026-06-11T09:29:00.000Z"
    });

    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "Stop",
      sessionId: "session_skill_success",
      runId: "run_skill_success",
      skillOutcomes: [{ slug: "serai-skill-forge", outcome: "helped", note: "closed out correctly" }]
    });

    const usage = fixtureUsage(dataset, "skill_serai_skill_forge");
    expect(skillOutcomeEvidence(usage)).toEqual([
      {
        outcome: "helped",
        recordedAt: fixedNow,
        sessionId: "session_skill_success",
        runId: "run_skill_success",
        receiptId: result.receipt?.id,
        runSucceeded: true,
        note: "closed out correctly"
      }
    ]);
  });

  it("ignores unknown slugs with a result note", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "Stop",
      skillOutcomes: [{ slug: "not-a-real-skill", outcome: "misled" }]
    });

    expect(result.skillOutcomeSummary?.applied).toEqual([]);
    expect(result.skillOutcomeSummary?.ignored).toEqual([
      { slug: "not-a-real-skill", note: 'Unknown skill slug "not-a-real-skill" ignored.' }
    ]);
    expect(result.receipt?.metadata).toEqual(expect.objectContaining({ skillOutcomesApplied: 0, skillOutcomesIgnored: 1 }));
  });

  it("missing skillOutcomes is a no-op", () => {
    const dataset = createDemoDataset();
    const before = JSON.stringify(dataset.skillUsage);
    const result = evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "Stop"
    });

    expect(result.skillOutcomeSummary).toBeUndefined();
    expect(JSON.stringify(dataset.skillUsage)).toBe(before);
  });

  it("creates a usage record when the matched skill has none", () => {
    const dataset = createDemoDataset();
    dataset.skillUsage = dataset.skillUsage.filter((item) => item.skillId !== "skill_serai_skill_forge");

    evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "Stop",
      skillOutcomes: [{ slug: "serai-skill-forge", outcome: "stale" }]
    });

    const usage = fixtureUsage(dataset, "skill_serai_skill_forge");
    expect(usage.outcomes?.stale).toBe(1);
    expect(usage.lastOutcomeAt).toBe(fixedNow);
  });

  it("attributes a project outcome to the project skill when a global skill has the same slug", () => {
    const dataset = createDemoDataset();
    const projectSkill = fixtureSkill(dataset, "skill_serai_skill_forge");
    const globalSkill = {
      ...projectSkill,
      id: "skill_global_same_slug",
      scope: "global" as const,
      projectId: undefined
    };
    dataset.skills.push(globalSkill);
    dataset.skillUsage.push(usageFor(globalSkill, {}));
    const projectBefore = fixtureUsage(dataset, projectSkill.id).outcomes?.helped ?? 0;
    const globalBefore = fixtureUsage(dataset, globalSkill.id).outcomes?.helped ?? 0;

    const result = evaluateHookEvent(dataset, {
      workspaceId: projectSkill.workspaceId,
      projectId: projectSkill.projectId,
      actorId: "agent_codex",
      surface: "codex",
      eventName: "Stop",
      skillOutcomes: [{ slug: "serai-skill-forge", outcome: "helped" }]
    });

    expect((fixtureUsage(dataset, projectSkill.id).outcomes?.helped ?? 0) - projectBefore).toBe(1);
    expect((fixtureUsage(dataset, globalSkill.id).outcomes?.helped ?? 0) - globalBefore).toBe(0);
    expect(result.skillOutcomeSummary?.applied).toEqual([
      expect.objectContaining({ skillId: projectSkill.id })
    ]);
  });

  it.each(["broken", "useful"])("rejects malformed outcome enum %s", (outcome) => {
    const dataset = createDemoDataset();
    expect(() => evaluateHookEvent(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "Stop",
      skillOutcomes: [{ slug: "serai-skill-forge", outcome }] as never
    })).toThrow(/Invalid skillOutcomes\[0\]\.outcome ".*"\. Expected one of: helped, neutral, misled, stale\./);
  });
});

describe("applySkillOutcomesToDataset same-slug resolution", () => {
  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

  function namesake(dataset: ReturnType<typeof createDemoDataset>, id: string, overrides: Partial<SkillCandidate>): SkillCandidate {
    return {
      ...clonedSkill(fixtureSkill(dataset, "skill_serai_skill_forge"), id, "Same Slug Probe"),
      status: "active",
      ...overrides
    };
  }

  function rate(skills: SkillCandidate[]) {
    const dataset = createDemoDataset();
    dataset.skills.push(...skills);
    const summary = applySkillOutcomesToDataset({
      dataset,
      ...scope,
      skillOutcomes: [{ slug: "same-slug-probe", outcome: "helped" }],
      now: fixedNow
    });
    return { dataset, summary };
  }

  function expectOnlyRated(result: ReturnType<typeof rate>, winnerId: string, loserIds: string[]): void {
    expect(result.summary?.applied.map((entry) => entry.skillId)).toEqual([winnerId]);
    expect(result.summary?.events.map((event) => event.skillId)).toEqual([winnerId]);
    expect(fixtureUsage(result.dataset, winnerId).outcomes?.helped).toBe(1);
    for (const loserId of loserIds) {
      expect(result.dataset.skillUsage.find((usage) => usage.skillId === loserId)).toBeUndefined();
    }
  }

  const orders = [["stored first", false], ["stored last", true]] as const;

  it.each(orders)("rates the project skill over a global namesake (project %s)", (_label, reverse) => {
    const dataset = createDemoDataset();
    const project = namesake(dataset, "skill_probe_project", {});
    const global = namesake(dataset, "skill_probe_global", { scope: "global", projectId: undefined });

    expectOnlyRated(rate(reverse ? [global, project] : [project, global]), project.id, [global.id]);
  });

  it.each(orders)("rates the loadable global skill when the project namesake is retired (project %s)", (_label, reverse) => {
    const dataset = createDemoDataset();
    const retiredProject = namesake(dataset, "skill_probe_project", { status: "archived" });
    const global = namesake(dataset, "skill_probe_global", { scope: "global", projectId: undefined });

    expectOnlyRated(rate(reverse ? [global, retiredProject] : [retiredProject, global]), global.id, [retiredProject.id]);
  });

  it.each(orders)("rates the live row over a retired row of the same scope (live %s)", (_label, reverse) => {
    const dataset = createDemoDataset();
    const live = namesake(dataset, "skill_probe_z_live", {});
    const retired = namesake(dataset, "skill_probe_a_retired", { status: "deprecated" });

    expectOnlyRated(rate(reverse ? [retired, live] : [live, retired]), live.id, [retired.id]);
  });

  it.each(orders)("breaks a full tie by the smallest id, never by storage order (smallest %s)", (_label, reverse) => {
    const dataset = createDemoDataset();
    const first = namesake(dataset, "skill_probe_a", { scope: "global", projectId: undefined });
    const second = namesake(dataset, "skill_probe_b", { scope: "global", projectId: undefined });

    expectOnlyRated(rate(reverse ? [second, first] : [first, second]), first.id, [second.id]);
  });

  it.each(orders)("never rates a namesake from another project or another workspace (in-scope %s)", (_label, reverse) => {
    const dataset = createDemoDataset();
    const global = namesake(dataset, "skill_probe_global", { scope: "global", projectId: undefined });
    const otherProject = namesake(dataset, "skill_probe_a_other_project", { projectId: "proj_avenoxos" });
    const otherWorkspaceProject = namesake(dataset, "skill_probe_a_other_ws_project", { workspaceId: "ws_other_tenant" });
    const otherWorkspaceGlobal = namesake(dataset, "skill_probe_a_other_ws_global", {
      workspaceId: "ws_other_tenant",
      scope: "global",
      projectId: undefined
    });
    const outsiders = [otherProject, otherWorkspaceProject, otherWorkspaceGlobal];

    expectOnlyRated(
      rate(reverse ? [...outsiders, global] : [global, ...outsiders]),
      global.id,
      outsiders.map((skill) => skill.id)
    );
  });

  it("ignores the slug when every namesake is out of scope", () => {
    const dataset = createDemoDataset();
    const result = rate([
      namesake(dataset, "skill_probe_other_project", { projectId: "proj_avenoxos" }),
      namesake(dataset, "skill_probe_other_ws", { workspaceId: "ws_other_tenant", scope: "global", projectId: undefined })
    ]);

    expect(result.summary?.applied).toEqual([]);
    expect(result.summary?.events).toEqual([]);
    expect(result.summary?.ignored).toEqual([{ slug: "same-slug-probe", note: 'Unknown skill slug "same-slug-probe" ignored.' }]);
    expect(result.dataset.skillUsage.filter((usage) => usage.skillId.startsWith("skill_probe_"))).toEqual([]);
  });
});

describe("buildContextBundle skill ranking", () => {
  it("sorts misleading low-effectiveness skills below no-data skills", () => {
    const dataset = createDemoDataset();
    const base = fixtureSkill(dataset, "skill_serai_skill_forge");
    const misleading = clonedSkill(base, "skill_rank_misleading", "zz misleading skill");
    const unknown = clonedSkill(base, "skill_rank_unknown", "aa unknown skill");
    dataset.skills = [misleading, unknown];
    dataset.skillUsage = [
      usageFor(misleading, {
        useCount: 50,
        lastUsedAt: "2026-06-10T00:00:00.000Z",
        outcomes: { helped: 0, neutral: 0, misled: 2, stale: 0 }
      })
    ];

    const bundle = buildContextBundle(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "SessionStart",
      collectionLimits: { skills: 2 }
    });

    expect(bundle.skills.map((skill) => skill.id)).toEqual(["skill_rank_unknown", "skill_rank_misleading"]);
  });

  it("keeps a hard-deranked skill below an unproven relevant skill despite max importance and recency", () => {
    const dataset = createDemoDataset();
    const base = fixtureSkill(dataset, "skill_serai_skill_forge");
    const hardDeranked = clonedSkill(base, "skill_rank_hard_deranked", "release verification legacy");
    const unproven = clonedSkill(base, "skill_rank_unproven", "release verification current");
    hardDeranked.metadata = {
      serai: {
        importance: 10,
        authoredOn: "2026-06-11T09:29:00.000Z"
      }
    };
    unproven.metadata = {
      serai: {
        importance: 1,
        authoredOn: "2025-01-01T00:00:00.000Z"
      }
    };
    dataset.skills = [hardDeranked, unproven];
    dataset.skillUsage = [
      usageFor(hardDeranked, {
        useCount: 1000,
        lastUsedAt: "2026-06-11T09:29:00.000Z",
        outcomes: { helped: 0, neutral: 0, misled: 2, stale: 0 },
        lastOutcomeAt: "2026-06-11T09:29:00.000Z"
      })
    ];

    const bundle = buildContextBundle(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "release verification",
      collectionLimits: { skills: 2 }
    });

    expect(bundle.skills.map((skill) => skill.id)).toEqual(["skill_rank_unproven", "skill_rank_hard_deranked"]);
  });

  it("sorts helped-heavy skills above equal-useCount peers", () => {
    const dataset = createDemoDataset();
    const base = fixtureSkill(dataset, "skill_serai_skill_forge");
    const helped = clonedSkill(base, "skill_rank_helped", "helped skill");
    const peer = clonedSkill(base, "skill_rank_peer", "peer skill");
    dataset.skills = [peer, helped];
    dataset.skillUsage = [
      usageFor(peer, { useCount: 3, outcomes: { helped: 0, neutral: 0, misled: 0, stale: 0 } }),
      usageFor(helped, { useCount: 3, outcomes: { helped: 4, neutral: 0, misled: 0, stale: 0 } })
    ];

    const bundle = buildContextBundle(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "SessionStart",
      collectionLimits: { skills: 2 }
    });

    expect(bundle.skills.map((skill) => skill.id)).toEqual(["skill_rank_helped", "skill_rank_peer"]);
  });

  it("orders deterministic ties by stable input order", () => {
    const dataset = createDemoDataset();
    const base = fixtureSkill(dataset, "skill_serai_skill_forge");
    const beta = clonedSkill(base, "skill_rank_b", "beta skill");
    const alpha = clonedSkill(base, "skill_rank_a", "alpha skill");
    dataset.skills = [beta, alpha];
    dataset.skillUsage = [];

    const bundle = buildContextBundle(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "SessionStart",
      collectionLimits: { skills: 2 }
    });

    expect(bundle.skills.map((skill) => skill.id)).toEqual(["skill_rank_b", "skill_rank_a"]);
  });
});

// Evidence model v2 — the closeout is the CLI surface's application checkpoint and the
// only place receipt evidence enters: helped/misled for an actually-loaded skill declares
// an application; a verdict citing a resolvable executed same-session receipt upgrades the
// outcome to promotable; everything else stays an honest self-report.
describe("closeout application declarations and citation upgrades (evidence model v2)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(fixedNow));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" } as const;

  it("helped for a loaded skill records load then application BEFORE the outcome at one v2 checkpoint", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      ...scope,
      sessionId: "sess_v2_declare",
      eventName: "Stop",
      loadedSkillNames: ["serai-skill-forge"],
      skillOutcomes: [{ slug: "serai-skill-forge", outcome: "helped" }]
    });

    const events = result.skillOutcomeSummary?.attributionEvents ?? [];
    const loadIndex = events.findIndex((event) => event.eventKind === "load");
    const applicationIndex = events.findIndex((event) => event.eventKind === "application");
    const outcomeIndex = events.findIndex((event) => event.eventKind === "verified_outcome");
    expect(loadIndex).toBeGreaterThanOrEqual(0);
    expect(applicationIndex).toBeGreaterThan(loadIndex);
    expect(outcomeIndex).toBeGreaterThan(applicationIndex);
    expect(events[loadIndex]).toMatchObject({
      evidenceClass: "hook_observed_load",
      sourceKind: "hook_event",
      occurredAt: fixedNow,
      metadata: expect.objectContaining({ intent: "closeout-observed", evidenceModel: "v2" })
    });
    expect(events[applicationIndex]).toMatchObject({
      evidenceClass: "self_report",
      sourceKind: "self_report",
      occurredAt: fixedNow,
      metadata: expect.objectContaining({ intent: "closeout-declared", evidenceModel: "v2" })
    });
    expect(events[outcomeIndex]).toMatchObject({ evidenceClass: "self_report", polarity: "positive", occurredAt: fixedNow });
  });

  it.each(["neutral", "stale"] as const)("a %s verdict never declares an application", (outcome) => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      ...scope,
      sessionId: "sess_v2_passive",
      eventName: "Stop",
      loadedSkillNames: ["serai-skill-forge"],
      skillOutcomes: [{ slug: "serai-skill-forge", outcome }]
    });

    const events = result.skillOutcomeSummary?.attributionEvents ?? [];
    expect(events.filter((event) => event.eventKind === "load")).toHaveLength(0);
    expect(events.filter((event) => event.eventKind === "application")).toHaveLength(0);
    expect(events.filter((event) => event.eventKind === "verified_outcome")).toHaveLength(1);
  });

  it("helped for a never-loaded skill declares nothing and flags the dead citation", () => {
    const dataset = createDemoDataset();
    const result = evaluateHookEvent(dataset, {
      ...scope,
      sessionId: "sess_v2_unloaded",
      eventName: "Stop",
      loadedSkillNames: [],
      skillOutcomes: [{ slug: "serai-skill-forge", outcome: "helped", receiptIds: ["receipt_unrelated"] }]
    });

    const events = result.skillOutcomeSummary?.attributionEvents ?? [];
    expect(events.filter((event) => event.eventKind === "load")).toHaveLength(0);
    expect(events.filter((event) => event.eventKind === "application")).toHaveLength(0);
    expect(events.find((event) => event.eventKind === "verified_outcome")).toMatchObject({
      evidenceClass: "self_report",
      metadata: expect.objectContaining({
        upgradeSkippedReason: "skill-not-loaded-in-session",
        citedReceiptIds: ["receipt_unrelated"]
      })
    });
  });

  it("a resolvable citation upgrades the outcome to promotable-class evidence instead of a self-report", () => {
    const dataset = createDemoDataset();
    const sessionId = "sess_v2_cited";
    appendPriorApplication(dataset, sessionId);
    dataset.receipts.push(createReceipt({
      id: "receipt_cited_work",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      sessionId,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "executed",
      input: { branch: "main" }
    }));

    const result = evaluateHookEvent(dataset, {
      ...scope,
      sessionId,
      eventName: "Stop",
      loadedSkillNames: ["serai-skill-forge"],
      skillOutcomes: [{ slug: "serai-skill-forge", outcome: "helped", receiptIds: ["receipt_cited_work"] }]
    });

    const outcomes = (result.skillOutcomeSummary?.attributionEvents ?? []).filter(
      (event) => event.eventKind === "verified_outcome"
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      evidenceClass: "environment_receipt",
      polarity: "positive",
      confidence: 0.9,
      receiptIds: ["receipt_cited_work"],
      metadata: expect.objectContaining({ evidenceModel: "v2", upgradedFrom: "self_report", outcome: "helped" })
    });
  });

  it("does not upgrade from a cited receipt that predates the latest skill application", () => {
    const dataset = createDemoDataset();
    const sessionId = "sess_v2_receipt_before_application";
    vi.setSystemTime(new Date("2026-06-11T09:28:00.000Z"));
    dataset.receipts.push(createReceipt({
      id: "receipt_before_application",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      sessionId,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "executed",
      input: { branch: "main" }
    }));
    appendPriorApplication(dataset, sessionId, "2026-06-11T09:29:00.000Z");
    vi.setSystemTime(new Date(fixedNow));

    const result = evaluateHookEvent(dataset, {
      ...scope,
      sessionId,
      eventName: "Stop",
      loadedSkillNames: ["serai-skill-forge"],
      skillOutcomes: [{ slug: "serai-skill-forge", outcome: "helped", receiptIds: ["receipt_before_application"] }]
    });

    expect(result.skillOutcomeSummary?.attributionEvents.find((event) => event.eventKind === "verified_outcome"))
      .toMatchObject({
        evidenceClass: "self_report",
        metadata: expect.objectContaining({ upgradeSkippedReason: "receipt-before-application" })
      });
  });

  it("binds citation causality to the latest prior application", () => {
    const dataset = createDemoDataset();
    const sessionId = "sess_v2_latest_application";
    appendPriorApplication(dataset, sessionId, "2026-06-11T09:27:00.000Z");
    vi.setSystemTime(new Date("2026-06-11T09:28:00.000Z"));
    dataset.receipts.push(createReceipt({
      id: "receipt_between_applications",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      sessionId,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "executed",
      input: { branch: "main" }
    }));
    appendPriorApplication(dataset, sessionId, "2026-06-11T09:29:00.000Z");
    vi.setSystemTime(new Date(fixedNow));

    const result = evaluateHookEvent(dataset, {
      ...scope,
      sessionId,
      eventName: "Stop",
      loadedSkillNames: ["serai-skill-forge"],
      skillOutcomes: [{ slug: "serai-skill-forge", outcome: "helped", receiptIds: ["receipt_between_applications"] }]
    });

    expect(result.skillOutcomeSummary?.attributionEvents.find((event) => event.eventKind === "verified_outcome"))
      .toMatchObject({
        evidenceClass: "self_report",
        metadata: expect.objectContaining({ upgradeSkippedReason: "receipt-before-application" })
      });
  });

  it("rejects a cited receipt timestamped after closeout", () => {
    const dataset = createDemoDataset();
    const sessionId = "sess_v2_receipt_after_closeout";
    appendPriorApplication(dataset, sessionId);
    vi.setSystemTime(new Date("2026-06-11T09:31:00.000Z"));
    dataset.receipts.push(createReceipt({
      id: "receipt_after_closeout",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      sessionId,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "executed",
      input: { branch: "main" }
    }));
    vi.setSystemTime(new Date(fixedNow));

    const result = evaluateHookEvent(dataset, {
      ...scope,
      sessionId,
      eventName: "Stop",
      loadedSkillNames: ["serai-skill-forge"],
      skillOutcomes: [{ slug: "serai-skill-forge", outcome: "helped", receiptIds: ["receipt_after_closeout"] }]
    });

    expect(result.skillOutcomeSummary?.attributionEvents.find((event) => event.eventKind === "verified_outcome"))
      .toMatchObject({
        evidenceClass: "self_report",
        metadata: expect.objectContaining({ upgradeSkippedReason: "receipt-outside-application-window" })
      });
  });

  it("an unrelated receipt cannot upgrade when the only application is manufactured by the same closeout", () => {
    const dataset = createDemoDataset();
    const sessionId = "sess_v2_same_closeout_application";
    dataset.receipts.push(createReceipt({
      id: "receipt_unrelated_same_closeout",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      sessionId,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "executed",
      input: { branch: "main" }
    }));

    const result = evaluateHookEvent(dataset, {
      ...scope,
      sessionId,
      eventName: "Stop",
      loadedSkillNames: ["serai-skill-forge"],
      skillOutcomes: [{ slug: "serai-skill-forge", outcome: "helped", receiptIds: ["receipt_unrelated_same_closeout"] }]
    });

    const events = result.skillOutcomeSummary?.attributionEvents ?? [];
    expect(events.filter((event) => event.eventKind === "application")).toHaveLength(1);
    expect(events.find((event) => event.eventKind === "verified_outcome")).toMatchObject({
      evidenceClass: "self_report",
      confidence: 0.25,
      metadata: expect.objectContaining({ upgradeSkippedReason: "application-not-prior" })
    });
  });

  it("a prior closeout-manufactured application cannot license a later citation upgrade", () => {
    const dataset = createDemoDataset();
    const sessionId = "sess_v2_prior_closeout_application";
    const skill = fixtureSkill(dataset, "skill_serai_skill_forge");
    dataset.skillAttributionEvents.push(createSkillApplicationAttributionEvent({
      skill,
      sourceKind: "self_report",
      evidenceClass: "self_report",
      actorId: scope.actorId,
      sessionId,
      occurredAt: "2026-06-11T09:29:00.000Z",
      intent: "closeout-declared"
    }));
    dataset.receipts.push(createReceipt({
      id: "receipt_after_prior_closeout",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      sessionId,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "executed",
      input: { branch: "main" }
    }));

    const result = evaluateHookEvent(dataset, {
      ...scope,
      sessionId,
      eventName: "Stop",
      loadedSkillNames: ["serai-skill-forge"],
      skillOutcomes: [{ slug: "serai-skill-forge", outcome: "helped", receiptIds: ["receipt_after_prior_closeout"] }]
    });

    expect(result.skillOutcomeSummary?.attributionEvents.find((event) => event.eventKind === "verified_outcome"))
      .toMatchObject({
        evidenceClass: "self_report",
        metadata: expect.objectContaining({ upgradeSkippedReason: "application-not-prior" })
      });
  });

  it.each([
    ["actor", { actorId: "agent_other", projectId: scope.projectId }],
    ["project", { actorId: scope.actorId, projectId: "proj_other" }]
  ])("a same-session receipt for the wrong %s cannot upgrade", (_dimension, receiptScope) => {
    const dataset = createDemoDataset();
    const sessionId = `sess_v2_wrong_${_dimension}`;
    appendPriorApplication(dataset, sessionId);
    dataset.receipts.push(createReceipt({
      id: `receipt_wrong_${_dimension}`,
      workspaceId: scope.workspaceId,
      projectId: receiptScope.projectId,
      actorId: receiptScope.actorId,
      sessionId,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "executed",
      input: { branch: "main" }
    }));

    const result = evaluateHookEvent(dataset, {
      ...scope,
      sessionId,
      eventName: "Stop",
      loadedSkillNames: ["serai-skill-forge"],
      skillOutcomes: [{ slug: "serai-skill-forge", outcome: "helped", receiptIds: [`receipt_wrong_${_dimension}`] }]
    });

    expect(result.skillOutcomeSummary?.attributionEvents.find((event) => event.eventKind === "verified_outcome"))
      .toMatchObject({
        evidenceClass: "self_report",
        metadata: expect.objectContaining({ upgradeSkippedReason: "cited-receipts-unresolved" })
      });
  });

  it("projects an unhinted observed load, declared application, and cited outcome as promotable on a succeeded run", () => {
    const dataset = createDemoDataset();
    const skill = fixtureSkill(dataset, "skill_serai_skill_forge");
    const sessionId = "sess_v2_unhinted_promotable";
    const runId = "run_v2_unhinted_promotable";
    dataset.runs.push({
      id: runId,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      scope: "project",
      actorId: scope.actorId,
      surface: scope.surface,
      sessionId,
      status: "succeeded",
      safeSummary: {},
      lastSequence: 0,
      startedAt: "2026-06-11T09:00:00.000Z",
      updatedAt: "2026-06-11T09:29:00.000Z"
    });
    dataset.skillAttributionEvents.push(createSkillLoadAttributionEvent({
      skill,
      sourceKind: "hub_use_skill",
      actorId: scope.actorId,
      sessionId,
      runId,
      occurredAt: "2026-06-11T09:28:00.000Z"
    }));
    vi.setSystemTime(new Date("2026-06-11T09:29:00.000Z"));
    const workReceipt = createReceipt({
      id: "receipt_v2_unhinted_work",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      sessionId,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "executed",
      input: { branch: "main" }
    });
    dataset.receipts.push(workReceipt);
    dataset.skillAttributionEvents.push(createReceiptLinkedSkillApplicationCheckpoint({
      dataset,
      skill,
      actorId: scope.actorId,
      sessionId,
      receiptId: workReceipt.id,
      runId,
      intent: "Apply the skill before closeout"
    }).applicationEvent);
    vi.setSystemTime(new Date(fixedNow));

    const summary = applySkillOutcomesToDataset({
      dataset,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      sessionId,
      runId,
      skillOutcomes: [{
        slug: "serai-skill-forge",
        outcome: "helped",
        receiptIds: ["receipt_v2_unhinted_work"]
      }],
      loadedSkillSlugs: new Set(["serai-skill-forge"]),
      now: fixedNow
    });

    expect(summary?.attributionEvents.map((event) => event.eventKind)).toEqual([
      "load",
      "application",
      "verified_outcome"
    ]);
    expect(summary?.attributionEvents.every((event) => event.occurredAt === fixedNow)).toBe(true);
    dataset.skillAttributionEvents.push(...(summary?.attributionEvents ?? []));

    const projection = projectSkillAttribution({ dataset, skill });
    expect(projection).toMatchObject({
      helped: 1,
      distinctPositiveSessions: 1,
      hasSucceededRunAttribution: true
    });
    expect(projection.promotablePositiveEventIds).toEqual([
      expect.stringMatching(/^skill_attr_/)
    ]);
    expect(projection.ignoredPositiveEventIds).toEqual([]);
  });

  it.each([
    ["a failed receipt", { status: "failed" as const, sessionId: "sess_v2_reject" }],
    ["another session's receipt", { status: "executed" as const, sessionId: "sess_other" }]
  ])("citing %s keeps the honest self-report with a breadcrumb", (_label, receiptShape) => {
    const dataset = createDemoDataset();
    appendPriorApplication(dataset, "sess_v2_reject");
    dataset.receipts.push(createReceipt({
      id: "receipt_bad_citation",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      sessionId: receiptShape.sessionId,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: receiptShape.status,
      input: { branch: "main" }
    }));

    const result = evaluateHookEvent(dataset, {
      ...scope,
      sessionId: "sess_v2_reject",
      eventName: "Stop",
      loadedSkillNames: ["serai-skill-forge"],
      skillOutcomes: [{ slug: "serai-skill-forge", outcome: "helped", receiptIds: ["receipt_bad_citation"] }]
    });

    const outcome = (result.skillOutcomeSummary?.attributionEvents ?? []).find(
      (event) => event.eventKind === "verified_outcome"
    );
    expect(outcome).toMatchObject({
      evidenceClass: "self_report",
      metadata: expect.objectContaining({ upgradeSkippedReason: "cited-receipts-unresolved" })
    });
  });

  it("a citation naming the closeout receipt itself never upgrades", () => {
    const dataset = createDemoDataset();
    const skill = fixtureSkill(dataset, "skill_serai_skill_forge");
    const closeout = createReceipt({
      id: "receipt_closeout_self",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      sessionId: "sess_v2_selfcite",
      toolName: "hub_hook_stop",
      riskLevel: "read",
      status: "executed",
      input: {}
    });
    dataset.receipts.push(closeout);
    appendPriorApplication(dataset, "sess_v2_selfcite");

    const summary = applySkillOutcomesToDataset({
      dataset,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      skillOutcomes: [{ slug: "serai-skill-forge", outcome: "helped", receiptIds: [closeout.id] }],
      sessionId: "sess_v2_selfcite",
      sourceReceiptId: closeout.id,
      loadedSkillSlugs: new Set(["serai-skill-forge"])
    });

    const outcome = summary?.attributionEvents.find(
      (event) => event.eventKind === "verified_outcome" && event.skillId === skill.id
    );
    expect(outcome).toMatchObject({
      evidenceClass: "self_report",
      metadata: expect.objectContaining({ upgradeSkippedReason: "cited-receipts-unresolved" })
    });
  });

  it("validateSkillOutcomes rejects malformed citations", () => {
    expect(() => validateSkillOutcomes([{ slug: "s", outcome: "helped", receiptIds: "receipt_1" }]))
      .toThrow(/receiptIds must be an array/);
    expect(() => validateSkillOutcomes([{ slug: "s", outcome: "helped", receiptIds: [1] }]))
      .toThrow(/must be a non-empty receipt id string/);
    expect(() => validateSkillOutcomes([{ slug: "s", outcome: "helped", receiptIds: ["a", "b", "c", "d", "e", "f"] }]))
      .toThrow(/at most 5 receipts/);
    expect(validateSkillOutcomes([{ slug: "s", outcome: "helped", receiptIds: [" receipt_1 "] }]))
      .toEqual([{ slug: "s", outcome: "helped", note: undefined, receiptIds: ["receipt_1"] }]);
  });
});
