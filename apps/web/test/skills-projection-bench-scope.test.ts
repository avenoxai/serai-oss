import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSkillLoadAttributionEvent, type SkillCandidate, type SkillUsageRecord } from "@serai/core";
import { buildSkillDashboardFromRecords } from "../lib/dao/skills-projection";

// SKR-5 — the skills dashboard is the operator's picture of real procedural memory. The `hub
// bench-l2` golden corpus seeds `bench-*` skills into a REAL workspace and every battery load mints
// a real usage row, so on 2026-09-05 46.5% of skill_candidates and 51.9% of all skill loads were
// synthetic (reports/skill-system-review-0905/lanes/L4-live-flywheel-numbers.md §1–2, finding F).
// These pin that the projection counts real skills by default and that bench tooling can opt back in.

const NOW = "2026-09-05T12:00:00.000Z";
const IN_WINDOW = "2026-09-04T09:00:00.000Z";

const scope = {
  workspaceId: "00000000-0000-4000-8000-000000000001",
  projectId: "00000000-0000-4000-8000-000000000002",
  ownerId: "00000000-0000-4000-8000-000000000003",
  workspaceName: "Northwind",
  projectName: "Serai Agent Hub"
};

const REAL_SKILLS = [
  { id: "00000000-0000-4000-8000-000000000101", name: "serai-memory" },
  { id: "00000000-0000-4000-8000-000000000102", name: "example-export-skill" },
  { id: "00000000-0000-4000-8000-000000000103", name: "exa-research" }
];
// All three discriminator paths: legacy prefix only, prefix + seeder stamp, stamp only.
const BENCH_SKILLS = [
  { id: "00000000-0000-4000-8000-000000000201", name: "bench-release-nightly", metadata: undefined },
  { id: "00000000-0000-4000-8000-000000000202", name: "bench-build-docs", metadata: { bench: true, source: "bench" } },
  { id: "00000000-0000-4000-8000-000000000203", name: "l2-seeded-ritual", metadata: { bench: true } }
];
const ALL_SKILLS = [...REAL_SKILLS, ...BENCH_SKILLS];

function candidate(skill: { id: string; name: string; metadata?: Record<string, unknown> }): SkillCandidate {
  return {
    id: skill.id,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    name: skill.name,
    description: "bench-scope fixture",
    triggerReason: "Fixture.",
    status: "approved",
    origin: "agent",
    sourceReceiptIds: [],
    evidence: {},
    metadata: skill.metadata,
    draftManifest: {},
    draftContent: "# fixture",
    createdAt: IN_WINDOW,
    updatedAt: IN_WINDOW
  };
}

function usage(skill: { id: string; name: string; metadata?: Record<string, unknown> }): SkillUsageRecord {
  return {
    id: `usage_${skill.id}`,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    scope: "project",
    skillId: skill.id,
    name: skill.name,
    origin: "agent",
    lifecycleState: "active",
    agentCreated: true,
    pinned: false,
    viewCount: 1_711,
    useCount: 2,
    patchCount: 0,
    outcomes: { helped: 2, neutral: 0, misled: 0, stale: 0 },
    lastOutcomeAt: IN_WINDOW,
    lastUsedAt: IN_WINDOW,
    metadata: skill.metadata,
    createdAt: IN_WINDOW,
    updatedAt: IN_WINDOW
  };
}

function dashboard(overrides: Record<string, unknown> = {}) {
  return buildSkillDashboardFromRecords({
    source: "supabase",
    scope,
    candidates: ALL_SKILLS.map(candidate),
    usage: ALL_SKILLS.map(usage),
    ...overrides
  });
}

describe("skill dashboard projection — bench-fixture quarantine (SKR-5)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders only real skills in the catalog rows by default", () => {
    const rows = dashboard().skills;
    expect(rows.map((row) => row.name).sort()).toEqual(REAL_SKILLS.map((skill) => skill.name).sort());
  });

  it("counts only real skills in the dashboard stat tiles", () => {
    const stats = dashboard().stats;
    const byLabel = Object.fromEntries(stats.map((stat) => [stat.label, stat.value]));
    expect(byLabel.Active).toBe(String(REAL_SKILLS.length));
    expect(byLabel["Agent-created"]).toBe(String(REAL_SKILLS.length));
  });

  it("counts only real skills in the embedded adoption readout", () => {
    const adoption = dashboard().skillAdoption;
    expect(adoption.forgeActivity.newCandidateCount).toBe(REAL_SKILLS.length);
    expect(adoption.leaderboards.bestHelped.map((entry) => entry.name).sort()).toEqual(
      REAL_SKILLS.map((skill) => skill.name).sort()
    );
  });

  it("puts every skill back when bench tooling passes includeBench", () => {
    const data = dashboard({ includeBench: true });
    expect(data.skills).toHaveLength(ALL_SKILLS.length);
    expect(data.skills.map((row) => row.name)).toContain("bench-release-nightly");
    expect(data.skillAdoption.forgeActivity.newCandidateCount).toBe(ALL_SKILLS.length);
  });

  // Regression for the feed decision inside buildSkillDashboardFromRecords: the adoption call gets
  // the UNFILTERED scoped rows on purpose. A bench load arriving through the attribution ledger
  // carries a skillId and no name, so computeSkillAdoption can only recognise it if it was shown
  // the bench rows. Pre-filtering the adoption feed would silently let bench loads back in.
  it("excludes a bench load that reaches the readout through the attribution ledger", () => {
    const real = candidate(REAL_SKILLS[0]!);
    const bench = candidate(BENCH_SKILLS[1]!);
    const skillAttributionEvents = [real, bench].map((skill) =>
      createSkillLoadAttributionEvent({
        skill,
        sourceKind: "hub_use_skill",
        actorId: "00000000-0000-4000-8000-000000000009",
        sessionId: "00000000-0000-4000-8000-00000000000a",
        occurredAt: IN_WINDOW
      })
    );

    expect(dashboard({ skillAttributionEvents }).skillAdoption.outcomeCoverage.total.loadedSkillCount).toBe(1);
    expect(
      dashboard({ skillAttributionEvents, includeBench: true }).skillAdoption.outcomeCoverage.total.loadedSkillCount
    ).toBe(2);
  });

  it("renders an empty catalog rather than throwing when every skill in scope is a bench fixture", () => {
    const data = dashboard({ candidates: BENCH_SKILLS.map(candidate), usage: BENCH_SKILLS.map(usage) });
    expect(data.skills).toEqual([]);
    expect(data.skillAdoption.forgeActivity.newCandidateCount).toBe(0);
  });

  it("leaves a bench-free workspace untouched", () => {
    const data = dashboard({ candidates: REAL_SKILLS.map(candidate), usage: REAL_SKILLS.map(usage) });
    expect(data.skills.map((row) => row.name).sort()).toEqual(REAL_SKILLS.map((skill) => skill.name).sort());
  });
});
