import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("templates commands", () => {
    it("exits non-zero when the manifest read from disk is invalid", async () => {
      const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "serai-cli-invalid-template-")));
      const templatePath = join(tempDir, "template.json");
      writeFileSync(templatePath, JSON.stringify({ version: "not-a-template" }), "utf8");
      try {
        const result = await runHub(["templates", "validate", "--json", "--path", templatePath]);
        expect(parseJson(result.stdout)).toMatchObject({ valid: false, errors: expect.any(Array) });
        expect((parseJson(result.stdout) as { errors: unknown[] }).errors.length).toBeGreaterThan(0);
        expect(result.code).toBe(1);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("validates, imports, shows, exports, plans, installs, reports status, and uninstalls an agent template", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-templates-"));
      const storePath = join(tempDir, "events.jsonl");
      const templatePath = join(tempDir, "template.json");
      // Minimal manifest: soul + goal + one inline recipe + a schedule targeting that
      // recipe's derived slug. No connections/policy — those need catalog/admin
      // fixtures the CLI demo env lacks; the heavy orchestrator semantics are pinned
      // by packages/core/test/agent-templates.test.ts. This suite proves verb wiring.
      const manifest = {
        version: "serai.template.v1",
        id: "cli-template",
        templateVersion: "1.0.0",
        displayName: "CLI Template",
        description: "CLI smoke template.",
        targetSurfaces: ["codex", "cli"],
        soul: {
          name: "CLI Template Soul",
          summary: "Operational ghost for the CLI template smoke.",
          body: "Be direct, high-signal, and audit-friendly."
        },
        goal: { name: "CLI Template Goal" },
        recipes: [
          {
            inline: {
              version: "serai.recipe.v1",
              title: "Template Recipe",
              description: "Inline recipe shipped by the CLI template.",
              purpose: "Prove inline recipe materialization.",
              params: [],
              requiredTools: [{ name: "hub.get_context", required: true }],
              approvalPolicy: { mode: "inherit" },
              receiptPolicy: { mode: "standard", required: true },
              retryPolicy: { maxAttempts: 1 },
              targetSurfaces: ["codex", "cli"],
              steps: [{ id: "load", title: "Load context", type: "context" }]
            }
          }
        ],
        schedules: [
          { name: "Template Recipe Schedule", targetKind: "recipe", targetRef: "template-recipe", intervalMinutes: 60 }
        ]
      };
      writeFileSync(templatePath, JSON.stringify(manifest), "utf8");
      const env = { SERAI_STORE_PATH: storePath };
      try {
        const validated = await runHub(["templates", "validate", "--json", "--path", templatePath], env);
        expect(validated.code).toBe(0);
        expect(parseJson(validated.stdout)).toMatchObject({ valid: true });

        const imported = await runHub(["templates", "import", "--json", "--path", templatePath, "--publish"], env);
        expect(imported.code).toBe(0);
        const importedPayload = parseJson(imported.stdout) as { template: { slug: string }; version: { versionNumber: number; status: string } };
        expect(importedPayload.template.slug).toBe("cli-template");
        expect(importedPayload.version.versionNumber).toBe(1);
        expect(importedPayload.version.status).toBe("published");

        const shown = await runHub(["templates", "show", "--json", "--slug", "cli-template"], env);
        expect(shown.code).toBe(0);
        const shownPayload = parseJson(shown.stdout) as { template: { displayName: string }; version: { versionNumber: number } | undefined };
        expect(shownPayload.template.displayName).toBe("CLI Template");
        expect(shownPayload.version?.versionNumber).toBe(1);

        const exported = await runHub(["templates", "export", "--json", "--slug", "cli-template", "--format", "yaml"], env);
        expect(exported.code).toBe(0);
        const exportedPayload = parseJson(exported.stdout) as { format: string; projection: string };
        expect(exportedPayload.format).toBe("yaml");
        expect(exportedPayload.projection).toContain("version: serai.template.v1");
        // The YAML projection round-trips back through the validator.
        const exportPath = join(tempDir, "export.yaml");
        writeFileSync(exportPath, exportedPayload.projection, "utf8");
        const revalidated = await runHub(["templates", "validate", "--json", "--path", exportPath], env);
        expect(revalidated.code).toBe(0);
        expect(parseJson(revalidated.stdout)).toMatchObject({ valid: true });

        const planned = await runHub(["templates", "plan-install", "--json", "--slug", "cli-template"], env);
        expect(planned.code).toBe(0);
        expect(parseJson(planned.stdout)).toMatchObject({ status: "ready", blockedRefs: [] });

        const installed = await runHub(["templates", "install", "--json", "--slug", "cli-template"], env);
        expect(installed.code).toBe(0);
        const installedPayload = parseJson(installed.stdout) as { install: { status: string }; failedStep?: unknown };
        expect(installedPayload.install.status).toBe("installed");
        expect(installedPayload.failedStep).toBeUndefined();

        const status = await runHub(["templates", "status", "--json", "--slug", "cli-template"], env);
        expect(status.code).toBe(0);
        expect(parseJson(status.stdout)).toMatchObject({ status: "installed" });

        const uninstalled = await runHub(["templates", "uninstall", "--json", "--slug", "cli-template"], env);
        expect(uninstalled.code).toBe(0);
        expect(parseJson(uninstalled.stdout)).toMatchObject({ install: { status: "uninstalled" } });

        const finalStatus = await runHub(["templates", "status", "--json", "--slug", "cli-template"], env);
        expect(finalStatus.code).toBe(0);
        expect(parseJson(finalStatus.stdout)).toMatchObject({ status: "uninstalled" });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
