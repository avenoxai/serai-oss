import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { buildSkillImprovementQueue } from "../src/skill-gardener.js";
import {
  analyzeSkillDescriptionBudget,
  analyzeSkillStaleness,
  SKILL_DESCRIPTION_ADVISORY_OFFENDER_LIMIT
} from "../src/skill-doctor.js";
import { SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS } from "../src/skill-forge/validation.js";
import { createSkillCandidate } from "../src/skills.js";
import type { SkillCandidate } from "../src/types.js";

function descriptionWithLength(length: number): string {
  const value = "a ".repeat(Math.ceil(length / 2)).slice(0, length);
  return value.endsWith(" ") ? `${value.slice(0, -1)}a` : value;
}

function skill(body: string): Pick<SkillCandidate, "id" | "draftContent" | "description" | "triggerReason" | "evidence"> {
  return {
    id: "skill_doctor",
    draftContent: body,
    description: "Doctor fixture.",
    triggerReason: "Doctor fixture.",
    evidence: {}
  };
}

describe("analyzeSkillStaleness", () => {
  it.each([
    {
      name: "path hit",
      body: "Read `docs/architecture/skills-op-v1.md`.",
      fsProbe: (path: string) => path === "docs/architecture/skills-op-v1.md",
      cliVerbs: ["status"],
      toolNames: ["hub_get_skill"],
      expected: []
    },
    {
      name: "path miss",
      body: "Read [`missing`](./docs/missing.md).",
      fsProbe: () => false,
      cliVerbs: ["status"],
      toolNames: ["hub_get_skill"],
      expected: [{ kind: "missing-path", detail: "docs/missing.md" }]
    },
    {
      name: "tool hit",
      body: "Call hub_get_skill before editing.",
      fsProbe: () => true,
      cliVerbs: ["status"],
      toolNames: ["hub_get_skill"],
      expected: []
    },
    {
      name: "tool miss",
      body: "Call hub_removed_tool before editing.",
      fsProbe: () => true,
      cliVerbs: ["status"],
      toolNames: ["hub_get_skill"],
      expected: [{ kind: "missing-tool", detail: "hub_removed_tool" }]
    },
    {
      name: "dead verb",
      body: "Run hub extinct-command --json.",
      fsProbe: () => true,
      cliVerbs: ["status"],
      toolNames: ["hub_get_skill"],
      expected: [{ kind: "dead-command", detail: "hub extinct-command" }]
    }
  ])("$name", ({ body, fsProbe, cliVerbs, toolNames, expected }) => {
    const findings = analyzeSkillStaleness({ skill: skill(body), fsProbe, cliVerbs, toolNames });
    expect(findings.map(({ kind, detail }) => ({ kind, detail }))).toEqual(expected);
  });
});

// DEC0924-C-NEW-1: every live gardener row of 2026-09-23 rested on a `missing-tool` finding for
// a tool the hub's own MCP server registers. The callers' probe only carried the governed catalog
// (or, on the CLI, only the skills domain), and those names are never in it.
describe("analyzeSkillStaleness and the hub's own MCP contract", () => {
  const catalogOnly = ["github.push_branch", "github_push_branch"];

  it.each([
    // The names the four live rows cite.
    "hub_invoke_tool",
    "hub_session_start",
    "hub_append_worklog",
    "hub_get_worklog",
    "hub_load_tools",
    "hub_get_encryption_posture",
    "hub_encrypt_payload",
    "hub_decrypt_payload",
    // Real tools outside the skills domain the CLI list carried, and outside core's domain registry.
    "hub_get_context_frame",
    "hub_find_tools",
    "hub_call",
    "hub_skill_get",
    "hub_lifecycle_inspect",
    // A dispatch-only deprecated alias is one release behind, not stale.
    "hub_get_skill",
    "hub_use_skill"
  ])("does not report %s missing when the probe carries only the governed catalog", (name) => {
    const findings = analyzeSkillStaleness({ skill: skill(`Call ${name} before editing.`), toolNames: catalogOnly });
    expect(findings).toEqual([]);
  });

  it("still reports a hub_ name the MCP server does not answer, next to real ones", () => {
    const body = "Call hub_session_start, then hub_invoke_tool, then hub_fake_tool.";
    const findings = analyzeSkillStaleness({ skill: skill(body), toolNames: catalogOnly });
    expect(findings).toEqual([
      { skillId: "skill_doctor", kind: "missing-tool", detail: "hub_fake_tool", evidence: "hub_fake_tool" }
    ]);
  });

  it("reports an unknown hub_ name with an empty catalog probe", () => {
    const findings = analyzeSkillStaleness({ skill: skill("Call hub_invoke_tool, then hub_fake_tool."), toolNames: [] });
    expect(findings.map(({ kind, detail }) => ({ kind, detail }))).toEqual([{ kind: "missing-tool", detail: "hub_fake_tool" }]);
  });

  it("still honors a catalog name the caller passes", () => {
    const findings = analyzeSkillStaleness({ skill: skill("Call hub_custom_catalog_tool."), toolNames: ["hub_custom_catalog_tool"] });
    expect(findings).toEqual([]);
  });

  it("checks unknown hub tools even when the caller passes no catalog", () => {
    expect(analyzeSkillStaleness({ skill: skill("Call hub_session_start, then hub_fake_tool.") })).toEqual([
      { skillId: "skill_doctor", kind: "missing-tool", detail: "hub_fake_tool", evidence: "hub_fake_tool" }
    ]);
  });

  it("withholds only the tool verdict when catalog hydration is explicitly unavailable", () => {
    const findings = analyzeSkillStaleness({
      skill: skill("Read `docs/missing.md`, run hub old-command, then call hub_unknown_tool."),
      toolNames: [], missingToolProbeAvailable: false, fsProbe: () => false, cliVerbs: []
    });
    expect(findings.map(({ kind, detail }) => ({ kind, detail }))).toEqual([
      { kind: "missing-path", detail: "docs/missing.md" },
      { kind: "dead-command", detail: "hub old-command" }
    ]);
  });

  it.each(["HUB_X", "HUB_FAKE_TOOL", "hub_Fake_tool"])("ignores the case-mismatched token %s", (name) => {
    expect(analyzeSkillStaleness({ skill: skill(`Call ${name}.`), toolNames: [] })).toEqual([]);
  });
});

describe("analyzeSkillDescriptionBudget", () => {
  it("emits one catalog advisory with the total and deterministic top-five offenders", () => {
    const skills = [
      ["skill_alpha", "Alpha", 40],
      ["skill_bravo", "Bravo", 5],
      ["skill_charlie", "Charlie", 60],
      ["skill_delta", "Delta", 20],
      ["skill_echo", "Echo", 50],
      ["skill_foxtrot", "Foxtrot", 10],
      ["skill_golf", "Golf", 30]
    ].map(([id, name, excess]) => ({
      id: String(id),
      name: String(name),
      description: descriptionWithLength(SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + Number(excess))
    }));

    const advisories = analyzeSkillDescriptionBudget(skills);

    expect(advisories).toHaveLength(1);
    expect(advisories[0]).toEqual({
      kind: "description-budget",
      severity: "advisory",
      budgetCharacters: SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS,
      overBudgetCount: 7,
      worstOffenders: [
        { skillId: "skill_charlie", skillName: "Charlie", descriptionCharacters: SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + 60 },
        { skillId: "skill_echo", skillName: "Echo", descriptionCharacters: SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + 50 },
        { skillId: "skill_alpha", skillName: "Alpha", descriptionCharacters: SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + 40 },
        { skillId: "skill_golf", skillName: "Golf", descriptionCharacters: SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + 30 },
        { skillId: "skill_delta", skillName: "Delta", descriptionCharacters: SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + 20 }
      ],
      detail: `7 skill descriptions exceed the ${SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS}-character authoring budget; worst offenders: Charlie (${SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + 60}), Echo (${SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + 50}), Alpha (${SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + 40}), Golf (${SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + 30}), Delta (${SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + 20}).`
    });
    expect(advisories[0]?.worstOffenders).toHaveLength(SKILL_DESCRIPTION_ADVISORY_OFFENDER_LIMIT);
    expect(advisories[0]).not.toHaveProperty("skillId");
  });

  it("ignores descriptions at or under the budget and counts only the ones above it", () => {
    const compliant = [
      { id: "skill_at_budget", name: "At Budget", description: descriptionWithLength(SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS) },
      { id: "skill_under_budget", name: "Under Budget", description: descriptionWithLength(SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS - 1) },
      { id: "skill_no_description", name: "No Description", description: "" }
    ];

    expect(analyzeSkillDescriptionBudget(compliant)).toEqual([]);
    expect(analyzeSkillDescriptionBudget([
      ...compliant,
      { id: "skill_over_budget", name: "Over Budget", description: descriptionWithLength(SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + 1) }
    ])).toEqual([
      expect.objectContaining({
        overBudgetCount: 1,
        worstOffenders: [{
          skillId: "skill_over_budget",
          skillName: "Over Budget",
          descriptionCharacters: SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + 1
        }]
      })
    ]);
  });

  it("breaks equal-length ties by skill name and then by skill id", () => {
    const description = descriptionWithLength(SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + 10);
    const advisories = analyzeSkillDescriptionBudget([
      { id: "skill_zulu", name: "Bravo", description },
      { id: "skill_bravo", name: "Alpha", description },
      { id: "skill_alpha", name: "Alpha", description },
      { id: "skill_charlie", name: "Charlie", description: descriptionWithLength(SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + 11) }
    ]);

    expect(advisories[0]?.worstOffenders.map((offender) => offender.skillId)).toEqual([
      "skill_charlie",
      "skill_alpha",
      "skill_bravo",
      "skill_zulu"
    ]);
  });

  it("does not turn an existing over-budget description into staleness or gardener repair work", () => {
    const dataset = createDemoDataset();
    const legacy = createSkillCandidate({
      id: "skill_legacy_description_budget",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      name: "Legacy Description Budget",
      description: descriptionWithLength(SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS + 80),
      triggerReason: "Grandfathered doctor fixture.",
      status: "active",
      origin: "agent",
      draftContent: "# Legacy Description Budget\n\nNo repair signals."
    });
    dataset.skills.push(legacy);

    const stalenessFindings = analyzeSkillStaleness({ skill: legacy });
    const advisories = analyzeSkillDescriptionBudget([legacy]);
    const improvement = buildSkillImprovementQueue(dataset, {
      doctorFindings: stalenessFindings,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      now: "2026-08-14T12:00:00.000Z"
    }).find((item) => item.skillId === legacy.id);

    expect(stalenessFindings).toEqual([]);
    expect(advisories).toHaveLength(1);
    expect(improvement).toBeUndefined();
  });
});
