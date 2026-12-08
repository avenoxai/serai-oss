import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDemoDataset, createSkillCandidate, SKILL_DESCRIPTION_HARD_CAP_CHARACTERS, SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS, JsonlHubStore, type SkillImprovementRecommendation } from "@serai/core";
import { workspaceRoot, runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("gardener commands", () => {
    it("skill-doctor emits findings and records exactly one read receipt", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-skill-doctor-"));
      try {
        const storePath = join(tempDir, "store.jsonl");
        const result = await runHub(["skill-doctor", "--json", "--repoRoot", workspaceRoot], { SERAI_STORE_PATH: storePath });
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as { findings: unknown[]; receipt: { toolName: string; riskLevel: string } };
        expect(Array.isArray(parsed.findings)).toBe(true);
        expect(parsed.receipt.toolName).toBe("hub_skill_doctor");
        expect(parsed.receipt.riskLevel).toBe("read");

        const lines = readFileSync(storePath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string; record?: { toolName?: string } });
        expect(lines.filter((line) => line.type === "receipt" && line.record?.toolName === "hub_skill_doctor")).toHaveLength(1);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    // Word-shaped text: an unbroken run of 120+ alphanumerics trips the base64-blob finding,
    // which would mask the budget assertions being made here.
    const budgetDescription = (length: number): string => {
      const value = "ab ".repeat(Math.ceil(length / 3)).slice(0, length);
      return value.endsWith(" ") ? `${value.slice(0, -1)}c` : value;
    };

    it("skill-doctor reports one aggregated description-budget advisory for the catalog", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-skill-doctor-budget-"));
      try {
        const storePath = join(tempDir, "store.jsonl");
        const seeded = new JsonlHubStore(createDemoDataset(), storePath);
        const overBudget = budgetDescription(SKILL_DESCRIPTION_HARD_CAP_CHARACTERS + 200);
        seeded.appendSkillCandidate(createSkillCandidate({
          id: "skill_cli_description_budget",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          name: "CLI Description Budget Fixture",
          description: overBudget,
          triggerReason: "Description budget CLI fixture.",
          status: "active",
          draftContent: "# CLI Description Budget Fixture\n\nNo staleness signals."
        }));

        const result = await runHub(["skill-doctor", "--json", "--repoRoot", workspaceRoot], { SERAI_STORE_PATH: storePath });
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as {
          findings: Array<{ skillId: string }>;
          advisories: Array<{
            kind: string;
            severity: string;
            budgetCharacters: number;
            overBudgetCount: number;
            worstOffenders: Array<{ skillId: string; descriptionCharacters: number }>;
          }>;
        };

        expect(parsed.advisories).toHaveLength(1);
        expect(parsed.advisories[0]).toMatchObject({
          kind: "description-budget",
          severity: "advisory",
          budgetCharacters: SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS
        });
        expect(parsed.advisories[0]!.overBudgetCount).toBeGreaterThanOrEqual(1);
        expect(parsed.advisories[0]!.worstOffenders.length).toBeLessThanOrEqual(5);
        expect(parsed.advisories[0]!.worstOffenders[0]).toMatchObject({
          skillId: "skill_cli_description_budget",
          descriptionCharacters: overBudget.length
        });
        // The advisory never becomes per-skill repair work.
        expect(parsed.findings.filter((finding) => finding.skillId === "skill_cli_description_budget")).toEqual([]);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("skill-validate refuses an oversized new description and grandfathers the stored one", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-skill-validate-budget-"));
      try {
        const storePath = join(tempDir, "store.jsonl");
        const seeded = new JsonlHubStore(createDemoDataset(), storePath);
        const storedDescription = budgetDescription(SKILL_DESCRIPTION_HARD_CAP_CHARACTERS + 120);
        seeded.appendSkillCandidate(createSkillCandidate({
          id: "skill_cli_validate_budget",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          name: "CLI Validate Budget Fixture",
          description: storedDescription,
          triggerReason: "Description budget validate fixture.",
          status: "active",
          draftContent: "# CLI Validate Budget Fixture\n\nBody."
        }));
        const env = { SERAI_STORE_PATH: storePath };

        const oversizedNew = await runHub([
          "skill-validate",
          "--json",
          "--name",
          "Brand New Budget Skill",
          "--description",
          budgetDescription(SKILL_DESCRIPTION_HARD_CAP_CHARACTERS + 1)
        ], env);
        // An invalid package is a failed gate: the verb exits 1 (the payload still prints).
        expect(oversizedNew.code).toBe(1);
        const oversizedPayload = parseJson(oversizedNew.stdout) as { valid: boolean; errors: string[] };
        expect(oversizedPayload.valid).toBe(false);
        expect(oversizedPayload.errors.join(" ")).toMatch(
          new RegExp(`exceeds the ${SKILL_DESCRIPTION_HARD_CAP_CHARACTERS}-character hard cap`)
        );

        const grandfathered = await runHub([
          "skill-validate",
          "--json",
          "--name",
          "CLI Validate Budget Fixture",
          "--description",
          storedDescription
        ], env);
        expect(grandfathered.code).toBe(0);
        const grandfatheredPayload = parseJson(grandfathered.stdout) as { valid: boolean; errors: string[]; warnings: string[] };
        expect(grandfatheredPayload.valid).toBe(true);
        expect(grandfatheredPayload.errors).toEqual([]);
        expect(grandfatheredPayload.warnings.join(" ")).toMatch(/grandfathered because it does not grow/);

        const compliantNew = await runHub([
          "skill-validate",
          "--json",
          "--name",
          "Compliant Budget Skill",
          "--description",
          budgetDescription(SKILL_DESCRIPTION_SOFT_BUDGET_CHARACTERS)
        ], env);
        expect(compliantNew.code).toBe(0);
        const compliantPayload = parseJson(compliantNew.stdout) as { valid: boolean; warnings: string[] };
        expect(compliantPayload.valid).toBe(true);
        expect(compliantPayload.warnings).toEqual([]);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("lists and dismisses skill improvement rows through the CLI, requiring a reason", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-skill-improvements-"));
      try {
        const storePath = join(tempDir, "store.jsonl");
        const seeded = new JsonlHubStore(createDemoDataset(), storePath);
        const now = "2026-06-11T01:10:00.000Z";
        const row: SkillImprovementRecommendation = {
          id: "skill_improvement_cli_reason",
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          scope: "project",
          skillId: "skill_serai_skill_forge",
          skillName: "Serai Skill Forge",
          sources: [{ kind: "staleness", detail: "missing path docs/missing.md", evidence: "`docs/missing.md`" }],
          verdict: null,
          status: "open",
          createdAt: now,
          updatedAt: now
        };
        seeded.appendSkillImprovement(row);

        const env = { SERAI_STORE_PATH: storePath };
        const listed = await runHub(["skill-improvements", "list", "--json"], env);
        expect(listed.code).toBe(0);
        const listedPayload = parseJson(listed.stdout) as { improvements: Array<{ id: string; verdict: unknown; status: string }> };
        expect(listedPayload.improvements).toEqual(expect.arrayContaining([expect.objectContaining({ id: row.id, verdict: null, status: "open" })]));

        const missingReason = await runHub([
          "skill-improvements",
          "resolve",
          "--json",
          "--global",
          "--actor",
          "agent_codex",
          "--resourceId",
          row.id,
          "--resolution",
          "dismissed",
          "--reason",
          "should not reach project row"
        ], env);
        expect(missingReason.code).not.toBe(0);
        expect((parseJson(missingReason.stdout) as { error?: { message?: string } }).error?.message).toMatch(/not found/);

        const missingDismissReason = await runHub([
          "skill-improvements",
          "resolve",
          "--json",
          "--resourceId",
          row.id,
          "--resolution",
          "dismissed"
        ], env);
        expect(missingDismissReason.code).not.toBe(0);
        expect((parseJson(missingDismissReason.stdout) as { error?: { message?: string } }).error?.message).toMatch(/Dismissal requires a reason/);

        const dismissed = await runHub([
          "skill-improvements",
          "resolve",
          "--json",
          "--resourceId",
          row.id,
          "--resolution",
          "dismissed",
          "--reason",
          "superseded by maintained skill"
        ], env);
        expect(dismissed.code).toBe(0);
        const dismissedPayload = parseJson(dismissed.stdout) as { improvement: { id: string; status: string; dismissReason?: string; resolvedBy?: string } };
        expect(dismissedPayload.improvement).toMatchObject({
          id: row.id,
          status: "dismissed",
          dismissReason: "superseded by maintained skill",
          resolvedBy: "agent_codex"
        });

        const defaultAfterDismiss = await runHub(["skill-improvements", "list", "--json"], env);
        expect(defaultAfterDismiss.code).toBe(0);
        expect((parseJson(defaultAfterDismiss.stdout) as { improvements: Array<{ id: string }> }).improvements.map((item) => item.id)).not.toContain(row.id);

        const dismissedList = await runHub(["skill-improvements", "list", "--status", "dismissed", "--json"], env);
        expect(dismissedList.code).toBe(0);
        expect((parseJson(dismissedList.stdout) as { improvements: Array<{ id: string; status: string }> }).improvements).toEqual([
          expect.objectContaining({ id: row.id, status: "dismissed" })
        ]);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("gardener-run is dry-run by default and persists nothing while disabled", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-gardener-disabled-"));
      try {
        const storePath = join(tempDir, "store.jsonl");
        const result = await runHub(["gardener-run", "--json", "--repoRoot", workspaceRoot], { SERAI_STORE_PATH: storePath });
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as { mode: string; config: { enabled: boolean }; recommendations: unknown[]; receipt?: unknown };
        expect(parsed.mode).toBe("dry-run");
        expect(parsed.config.enabled).toBe(false);
        expect(parsed.recommendations).toEqual([]);
        expect(parsed.receipt).toBeUndefined();
        expect(existsSync(storePath)).toBe(false);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
