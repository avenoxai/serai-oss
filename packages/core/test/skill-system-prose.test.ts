import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { EXPECTED_SUBSKILLS } from "../src/skills-manifest.js";
import { requireExportedPath } from "./helpers/public-export-absent.js";

function readRepoFile(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(`../../../${relativePath}`, import.meta.url)), "utf8");
}

describe("skill system prose", () => {
  it("keeps the shipped manifest explanation aligned with the sub-skill roster", () => {
    const manifestSource = readRepoFile("packages/core/src/skills-manifest.ts");

    expect(manifestSource).toContain(`The router, the ${EXPECTED_SUBSKILLS.length} sub-skills, and the closeout skill`);
  });

  it("tells operators that oversized skill merges land with a warning", (context) => {
    requireExportedPath(context, ".agents/skills/serai-skill-forge/SKILL.md", "docs/CLI_REFERENCE.md");
    const forgeSkill = readRepoFile(".agents/skills/serai-skill-forge/SKILL.md");

    expect(forgeSkill).toMatch(/hub skill-merge[^\n]+lands[^\n]+size-limit[^\n]+warning/i);
    expect(readRepoFile("apps/cli/src/cli-help.ts")).toMatch(
      /skill-merge[\s\S]{0,300}oversized merged body lands with a warning instead of being refused/i
    );
    expect(readRepoFile("docs/CLI_REFERENCE.md")).toMatch(/oversized merged body lands with a warning instead of being refused/i);
  });

  it("scopes the oversized validation option to on-disk imports, as the callers in the code do", (context) => {
    requireExportedPath(context, ".agents/skills/serai-skill-forge/SKILL.md");
    const forgeSkill = readRepoFile(".agents/skills/serai-skill-forge/SKILL.md");

    // The prose: on-disk imports pass the option (any file, not only the shipped bundle); merge does not.
    expect(forgeSkill).toMatch(/only the on-disk import paths pass it[^\n]+shipped bundle or not/i);
    expect(forgeSkill).toMatch(/`hub skill-merge` does not take that option/i);
    expect(forgeSkill).not.toMatch(/allowOversizedBundle[^\n]+merging bodies/i);
    expect(forgeSkill).not.toMatch(/shipped-bundle imports alone/i);

    // The code the prose describes. `skill-body-budget.test.ts` proves the behaviour (an over-budget
    // local file that is not a shipped skill imports with a warn finding); this pins who opts in.
    const passesOption = /allowOversizedBundle: true/;
    expect(readRepoFile("packages/core/src/skill-sync.ts")).toMatch(passesOption);
    expect(readRepoFile("packages/core/src/skill-sync/reconcile.ts")).toMatch(passesOption);
    expect(readRepoFile("packages/core/src/skills-merge.ts")).not.toMatch(/allowOversizedBundle/);
  });
});
