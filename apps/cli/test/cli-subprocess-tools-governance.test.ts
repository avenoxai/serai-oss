import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("tools command", () => {
    it("returns scoped tool plans with requiresApproval flags", async () => {
      const result = await runHub(["tools", "--json"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { tools: Array<Record<string, unknown>> };
      expect(Array.isArray(parsed.tools)).toBe(true);
      expect(parsed.tools.length).toBeGreaterThan(0);
      for (const plan of parsed.tools) {
        expect(plan).toHaveProperty("tool");
        expect(plan).toHaveProperty("aliases");
        expect(plan).toHaveProperty("requiresApproval");
        expect(typeof plan.requiresApproval).toBe("boolean");
      }
    });
  });
describe("recipes commands", () => {
    it("exits non-zero when the manifest read from disk is invalid", async () => {
      const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-cli-invalid-recipe-")));
      const recipePath = join(tempDir, "recipe.json");
      writeFileSync(recipePath, JSON.stringify({ version: "not-a-recipe" }), "utf8");
      try {
        const result = await runHub(["recipes", "validate", "--json", "--path", recipePath]);
        expect(parseJson(result.stdout)).toMatchObject({ valid: false, errors: expect.any(Array) });
        expect((parseJson(result.stdout) as { errors: unknown[] }).errors.length).toBeGreaterThan(0);
        expect(result.code).toBe(1);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("imports, validates, shows, exports, and plans a sample recipe", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-recipes-"));
      const storePath = join(tempDir, "events.jsonl");
      const recipePath = join(tempDir, "recipe.json");
      const manifest = {
        version: "serai.recipe.v1",
        title: "CLI Recipe",
        description: "CLI smoke recipe.",
        purpose: "Prove recipe import and plan-run.",
        params: [{ name: "branch", type: "string", required: true }],
        requiredTools: [{ name: "hub.get_context", required: true }],
        approvalPolicy: { mode: "inherit" },
        receiptPolicy: { mode: "standard", required: true },
        retryPolicy: { maxAttempts: 1 },
        targetSurfaces: ["codex", "cli"],
        steps: [{ id: "load", title: "Load context", type: "context" }]
      };
      writeFileSync(recipePath, JSON.stringify(manifest), "utf8");
      const env = { SERAI_STORE_PATH: storePath };
      try {
        const validated = await runHub(["recipes", "validate", "--json", "--path", recipePath], env);
        expect(validated.code).toBe(0);
        expect(parseJson(validated.stdout)).toMatchObject({ valid: true });

        const imported = await runHub(["recipes", "import", "--json", "--path", recipePath, "--publish"], env);
        expect(imported.code).toBe(0);
        const importedPayload = parseJson(imported.stdout) as { recipe: { slug: string }; version: { status: string } };
        expect(importedPayload.recipe.slug).toBe("cli-recipe");
        expect(importedPayload.version.status).toBe("published");

        const shown = await runHub(["recipes", "show", "--json", "--slug", "cli-recipe"], env);
        expect(shown.code).toBe(0);
        expect(parseJson(shown.stdout)).toMatchObject({
          recipe: { title: "CLI Recipe" },
          readiness: {
            status: "blocked",
            checks: expect.arrayContaining([
              expect.objectContaining({ kind: "param", ref: "branch", status: "blocked" })
            ])
          }
        });

        const exported = await runHub(["recipes", "export", "--json", "--slug", "cli-recipe", "--format", "yaml"], env);
        expect(exported.code).toBe(0);
        expect((parseJson(exported.stdout) as { projection: string }).projection).toContain("version: serai.recipe.v1");

        const planned = await runHub(["recipes", "plan-run", "--json", "--slug", "cli-recipe", "--input", "{\"branch\":\"main\"}"], env);
        expect(planned.code).toBe(0);
        const plan = parseJson(planned.stdout) as { plan: { status: string }; run: { id: string }; receipt: { toolName: string } };
        expect(plan.plan.status).toBe("waiting_agent");
        expect(plan.run.id).toBeTruthy();
        expect(plan.receipt.toolName).toBe("hub_plan_recipe_run");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
