import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { buildSkillForgeDecision } from "../src/skill-forge.js";
import {
  renderSkillLessonBrief,
  renderSkillSaveLine,
  skillSaveCommand,
  SKILL_ACTION_LADDER,
  SKILL_ACTION_LADDER_RUNGS,
  SKILL_BRIEF_NO_SKILL_LINE,
  SKILL_BRIEF_READ_FIRST_LINE,
  SKILL_LESSON_LAYER_CONTRACT,
  SKILL_SAVE_EXISTING_NOTE,
  SKILL_SAVE_NEW_NOTE
} from "../src/skill-forge/lesson-layer.js";
import { renderSkillInboxStopLine } from "../src/skill-closeout-enforcement.js";
import { slugifySkillName } from "../src/skills.js";
import type { HubDataset, SkillCandidate, SkillImprovementRecommendation } from "../src/types.js";

/**
 * autoskill-0912 W3-B — the lesson-layer contract (§13 N23) and the Hermes-order ladder (§13 N24).
 *
 * These are the two pieces of the skill loop that were never written down anywhere the code could
 * read: what a skill body must contain, and which rung of the patch-over-create ladder to take.
 * The suite pins the CONTENT rules (a contract that can carry a date or a ticket id teaches the
 * exact shape it forbids) and the ladder's declared precedence.
 */

const TARGET_SKILL_NAME = "serai-skill-forge";

/** Demo dataset with no receipts, so only the inputs under test produce signals. */
function emptyReceiptsDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.receipts = [];
  return dataset;
}

function emptyReceiptsAndSkillsDataset(): HubDataset {
  const dataset = emptyReceiptsDataset();
  dataset.skills = [];
  return dataset;
}

/**
 * A dataset whose `serai-skill-forge` row is embedding-matchable, plus the provider that matches
 * it. Same construction the existing forge suite uses: a unit-ish vector on the skill and a query
 * embedding close to it, so `findBestExistingSkill` returns a real target instead of undefined.
 */
function matchableTargetDataset(): { dataset: HubDataset; embeddingProvider: { embedText(value: string): number[] } } {
  const dataset = emptyReceiptsDataset();
  const target = dataset.skills.find((skill) => skill.name === TARGET_SKILL_NAME) as SkillCandidate;
  target.embedding = [1, 0];
  return {
    dataset,
    embeddingProvider: {
      embedText(value: string): number[] {
        return value.includes(TARGET_SKILL_NAME) ? [0.9, 0.4358898944] : [0, 1];
      }
    }
  };
}

/** A workflow summary of an exact length, so the sometimes-depth boundary can be driven precisely. */
function summaryOfLength(length: number): string {
  return `${TARGET_SKILL_NAME} `.padEnd(length, "x").slice(0, length);
}

function decisionFor(input: {
  bestSkill: boolean;
  loadedMatch: boolean;
  summaryLength?: number;
}): ReturnType<typeof buildSkillForgeDecision> {
  const summary = input.summaryLength === undefined ? undefined : summaryOfLength(input.summaryLength);
  if (!input.bestSkill) {
    return buildSkillForgeDecision({
      dataset: emptyReceiptsAndSkillsDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      correction: "the previous run skipped the gate; run it before claiming green",
      ...(summary ? { workflowSummary: summary } : {})
    });
  }
  const { dataset, embeddingProvider } = matchableTargetDataset();
  return buildSkillForgeDecision({
    dataset,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    task: `upgrade ${TARGET_SKILL_NAME}`,
    correction: "the previous run skipped the gate; run it before claiming green",
    ...(input.loadedMatch ? { loadedSkillNames: [TARGET_SKILL_NAME] } : {}),
    ...(summary ? { workflowSummary: summary } : {}),
    embeddingProvider
  });
}

describe("SKILL_LESSON_LAYER_CONTRACT", () => {
  it("carries at most eight rules, in a stable order, with unique ids", () => {
    expect(SKILL_LESSON_LAYER_CONTRACT.length).toBeGreaterThan(0);
    expect(SKILL_LESSON_LAYER_CONTRACT.length).toBeLessThanOrEqual(8);
    const ids = SKILL_LESSON_LAYER_CONTRACT.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    // Kebab ids, so a renderer can cite one inline without quoting.
    for (const id of ids) expect(id).toMatch(/^[a-z][a-z-]*[a-z]$/);
  });

  it("carries no digit in any rule text", () => {
    // The contract forbids issue numbers, PR numbers, ticket ids and dates AS CONTENT. A contract
    // that itself carries a number models the shape it bans, and the copy rots the first time the
    // number it quotes changes. Digit-free is the mechanically checkable form of that rule.
    for (const entry of SKILL_LESSON_LAYER_CONTRACT) {
      expect(entry.rule, `rule ${entry.id} must carry no digits`).not.toMatch(/\d/);
    }
  });

  it("states every rule as a complete imperative sentence", () => {
    for (const entry of SKILL_LESSON_LAYER_CONTRACT) {
      expect(entry.rule.trim()).toBe(entry.rule);
      expect(entry.rule).toMatch(/^[A-Z]/);
      expect(entry.rule).toMatch(/\.$/);
      // Long enough to carry a rule plus its why-clause; short enough to stay a rule.
      expect(entry.rule.length).toBeGreaterThan(40);
      expect(entry.rule.length).toBeLessThan(260);
    }
  });

  it("covers the seven content rules the design names, plus read-before-write", () => {
    const ids = SKILL_LESSON_LAYER_CONTRACT.map((entry) => entry.id);
    expect(ids).toEqual([
      "procedure-first",
      "pitfall-is-a-rule",
      "no-incident-identifiers",
      "one-rule-per-lesson",
      "no-host-doc-duplication",
      "always-on-in-skill-md",
      "fix-in-place",
      "read-before-write"
    ]);
  });

  it("names no Hermes tool, file, or prompt (Serai-neutral rewrite, not a copy)", () => {
    const text = JSON.stringify(SKILL_LESSON_LAYER_CONTRACT).toLowerCase();
    for (const forbidden of ["hermes", "background_review", "_lesson_layer_block", "write_file", "agents.md"]) {
      expect(text).not.toContain(forbidden);
    }
  });
});

describe("SKILL_ACTION_LADDER", () => {
  it("declares the four rungs in Hermes order", () => {
    expect([...SKILL_ACTION_LADDER]).toEqual([
      "update-loaded-skill",
      "update-existing-skill",
      "add-support-file",
      "create-umbrella-skill"
    ]);
  });

  it("ranks patching the existing skill ABOVE adding a file beside it", () => {
    // This is N24's inversion in one assertion: the pre-alignment ladder tested the support-file
    // rung first, which read as "support file, unless the summary is short" — the inverse of
    // patch-over-create. Encoding the old order here fails.
    expect(SKILL_ACTION_LADDER.indexOf("update-existing-skill")).toBeLessThan(
      SKILL_ACTION_LADDER.indexOf("add-support-file")
    );
  });

  it("never lists record-no-skill as a rung", () => {
    // It is the no-signal outcome and the gated-umbrella deferral, not a rung an agent can take.
    expect([...SKILL_ACTION_LADDER]).not.toContain("record-no-skill");
  });

  it("describes each rung exactly once, in ladder order", () => {
    expect(SKILL_ACTION_LADDER_RUNGS.map((rung) => rung.action)).toEqual([...SKILL_ACTION_LADDER]);
    for (const rung of SKILL_ACTION_LADDER_RUNGS) {
      expect(rung.rule).toMatch(/^[A-Z]/);
      expect(rung.rule).toMatch(/\.$/);
      expect(rung.rule).not.toMatch(/\d/);
    }
  });
});

describe("chooseAction (through buildSkillForgeDecision)", () => {
  it.each([
    { name: "loaded match, short summary", bestSkill: true, loadedMatch: true, summaryLength: 40, expected: "update-loaded-skill" },
    { name: "loaded match, sometimes-depth summary", bestSkill: true, loadedMatch: true, summaryLength: 400, expected: "update-loaded-skill" },
    { name: "target, no summary", bestSkill: true, loadedMatch: false, summaryLength: undefined, expected: "update-existing-skill" },
    { name: "target, always-on summary", bestSkill: true, loadedMatch: false, summaryLength: 40, expected: "update-existing-skill" },
    { name: "target, sometimes-depth summary", bestSkill: true, loadedMatch: false, summaryLength: 400, expected: "add-support-file" },
    { name: "no target", bestSkill: false, loadedMatch: false, summaryLength: 40, expected: "create-umbrella-skill" },
    { name: "no target, sometimes-depth summary", bestSkill: false, loadedMatch: false, summaryLength: 400, expected: "create-umbrella-skill" }
  ])("takes the $name rung → $expected", ({ bestSkill, loadedMatch, summaryLength, expected }) => {
    const decision = decisionFor({ bestSkill, loadedMatch, ...(summaryLength === undefined ? {} : { summaryLength }) });
    expect(decision.action).toBe(expected);
  });

  it("returns record-no-skill when nothing produced a signal", () => {
    const decision = buildSkillForgeDecision({
      dataset: emptyReceiptsAndSkillsDataset(),
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex"
    });
    expect(decision.action).toBe("record-no-skill");
  });

  it("puts the sometimes-depth boundary at 220 characters, exclusive", () => {
    expect(decisionFor({ bestSkill: true, loadedMatch: false, summaryLength: 220 }).action).toBe("update-existing-skill");
    expect(decisionFor({ bestSkill: true, loadedMatch: false, summaryLength: 221 }).action).toBe("add-support-file");
  });

  it("keeps the support-file rung reachable, with its draft", () => {
    // The reorder must not turn rung three into dead code: `maybeSupportFile` only fires on this
    // action, so an unreachable rung would silently delete the support-file draft feature.
    const decision = decisionFor({ bestSkill: true, loadedMatch: false, summaryLength: 400 });
    expect(decision.action).toBe("add-support-file");
    expect(decision.supportFiles).toHaveLength(1);
    expect(decision.supportFiles[0]?.path).toBe(`references/${slugifySkillName(TARGET_SKILL_NAME)}-workflow-notes.md`);
  });

  it("reaches every rung the ladder declares, and returns nothing outside it", () => {
    const observed = [
      decisionFor({ bestSkill: true, loadedMatch: true, summaryLength: 40 }),
      decisionFor({ bestSkill: true, loadedMatch: false, summaryLength: 40 }),
      decisionFor({ bestSkill: true, loadedMatch: false, summaryLength: 400 }),
      decisionFor({ bestSkill: false, loadedMatch: false, summaryLength: 40 })
    ].map((decision) => decision.action);
    // Every declared rung is reachable — the guard against a reorder that turns one into dead code.
    expect([...new Set(observed)].sort()).toEqual([...SKILL_ACTION_LADDER].sort());
  });
});

describe("renderSkillSaveLine", () => {
  it("derives the slug through the install-path slugify, never invents one", () => {
    const line = renderSkillSaveLine({ targetSkillName: "Serai Skill Forge" });
    expect(line).toContain(skillSaveCommand("serai-skill-forge"));
    expect(line).toContain(slugifySkillName("Serai Skill Forge"));
  });

  it("uses the existing-slug note for an existing target", () => {
    const line = renderSkillSaveLine({ targetSkillName: TARGET_SKILL_NAME, action: "update-existing-skill" });
    expect(line).toBe(`${skillSaveCommand(TARGET_SKILL_NAME)}  (${SKILL_SAVE_EXISTING_NOTE})`);
  });

  it("uses the new-slug note for a create-umbrella action, even with a proposed name", () => {
    const line = renderSkillSaveLine({ targetSkillName: "Deploy Gate Recovery", action: "create-umbrella-skill" });
    expect(line).toBe(`${skillSaveCommand("deploy-gate-recovery")}  (${SKILL_SAVE_NEW_NOTE})`);
  });

  it("leaves <new-slug> a placeholder when there is no name to slugify", () => {
    expect(renderSkillSaveLine()).toBe(`${skillSaveCommand("<new-slug>")}  (${SKILL_SAVE_NEW_NOTE})`);
    expect(renderSkillSaveLine({ targetSkillName: "   " })).toContain("<new-slug>");
  });

  it.each(["--workspace", "--project", "--actor", "--session", "--skillOutcomes", "helped"])(
    "never prints %s",
    (forbidden) => {
      for (const input of [
        {},
        { targetSkillName: TARGET_SKILL_NAME },
        { targetSkillName: "Deploy Gate Recovery", action: "create-umbrella-skill" as const }
      ]) {
        expect(renderSkillSaveLine(input)).not.toContain(forbidden);
      }
    }
  );
});

describe("renderSkillLessonBrief", () => {
  it("renders every contract rule, every ladder rung, and the save block", () => {
    const lines = renderSkillLessonBrief({ targetSkillName: TARGET_SKILL_NAME, action: "update-existing-skill" });
    const joined = lines.join("\n");
    for (const entry of SKILL_LESSON_LAYER_CONTRACT) {
      expect(joined).toContain(entry.id);
      expect(joined).toContain(entry.rule);
    }
    for (const [index, rung] of SKILL_ACTION_LADDER_RUNGS.entries()) {
      expect(joined).toContain(`${index + 1}. ${rung.action}`);
      expect(joined).toContain(rung.rule);
    }
    expect(joined).toContain(SKILL_BRIEF_READ_FIRST_LINE);
    expect(joined).toContain(skillSaveCommand(TARGET_SKILL_NAME));
    expect(joined).toContain(SKILL_BRIEF_NO_SKILL_LINE);
  });

  it("renders the ladder rungs in declared order", () => {
    const joined = renderSkillLessonBrief().join("\n");
    const positions = SKILL_ACTION_LADDER.map((action) => joined.indexOf(action));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((left, right) => left - right)).toEqual(positions);
  });

  it("advertises no MCP-era verb the CLI does not have", () => {
    const joined = renderSkillLessonBrief({ targetSkillName: TARGET_SKILL_NAME }).join("\n");
    for (const stale of ["hub_propose_skill", "hub_record_skill_contribution", "record-contribution"]) {
      expect(joined).not.toContain(stale);
    }
  });

  it("never prints a scope flag", () => {
    const joined = renderSkillLessonBrief({ targetSkillName: TARGET_SKILL_NAME }).join("\n");
    for (const flag of ["--workspace", "--project", "--actor", "--session"]) {
      expect(joined).not.toContain(flag);
    }
  });
});

describe("save-command copy, across the two modules that emit it", () => {
  it("renders the identical command in the brief and on the Stop line", () => {
    // `skill-closeout-enforcement.ts` sits on the slim hook closure, which is AT its pinned module
    // ceiling, so it keeps a local copy of this command instead of importing the brief. That is a
    // drift risk by construction, and this is the pin that catches it.
    const row: SkillImprovementRecommendation = {
      id: "skill_improve_forge_copydrift",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      clusterId: "cluster_copydrift",
      skillName: TARGET_SKILL_NAME,
      sources: [{ kind: "forge-cluster", detail: "update-existing-skill: evidence" }],
      verdict: null,
      status: "open",
      createdAt: "2026-09-12T10:00:00.000Z",
      updatedAt: "2026-09-12T10:00:00.000Z"
    };
    const [stopLine] = renderSkillInboxStopLine([], [row], { workspaceId: "ws_demo", projectId: "proj_serai" });
    expect(stopLine).toBeDefined();
    expect(stopLine).toContain(skillSaveCommand(TARGET_SKILL_NAME));
    expect(renderSkillSaveLine({ targetSkillName: TARGET_SKILL_NAME })).toContain(
      skillSaveCommand(TARGET_SKILL_NAME)
    );
  });
});
