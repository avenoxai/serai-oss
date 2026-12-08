import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// F-WEB-GARDENER-SKILLS-CACHE-STALENESS-001: the gardener settings card writes gardener config that
// the Skill Forge dashboard renders, but the save path previously only did setForm/setNotice — no
// query invalidation — so the skills surface kept showing the pre-save gardener values. After a
// successful save it must invalidate the "skills" dashboard query (and only that one — workspaces
// is too high-churn to route through the sync map).
const card = readFileSync(
  fileURLToPath(new URL("../app/app/settings/gardener-settings-card.tsx", import.meta.url)),
  "utf8"
);

describe("gardener settings card cache invalidation", () => {
  it("wires the query client and hub keys", () => {
    expect(card).toContain("useQueryClient");
    expect(card).toContain('from "@/lib/query/keys"');
  });

  it("invalidates the skills dashboard query after a successful save", () => {
    const save = card.slice(card.indexOf("function save()"), card.indexOf("return (", card.indexOf("function save()")));
    expect(save).toContain("invalidateQueries");
    expect(save).toContain('hubKeys.dashboard({ workspaceId, projectId: scope.projectId }, "skills")');
  });

  it("does not blanket-invalidate the high-churn workspaces domain from this card", () => {
    expect(card).not.toContain('"workspace")');
    expect(card).not.toContain('"workspaces")');
  });

  it("only invalidates on the success branch, after the settings persist", () => {
    // The invalidate sits below the !response.ok early-return, so a failed save never invalidates.
    const okReturnIndex = card.indexOf("if (!response.ok)");
    const invalidateIndex = card.indexOf("invalidateQueries");
    expect(okReturnIndex).toBeGreaterThan(-1);
    expect(invalidateIndex).toBeGreaterThan(okReturnIndex);
  });
});
