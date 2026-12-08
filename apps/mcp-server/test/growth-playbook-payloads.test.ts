import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { absentFromPublicExport, repoPath, requireExportedPath } from "./helpers/public-export-absent.js";

process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_STORE_PATH = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";
process.env.SERAI_HUB_TOKEN_SECRET = "";
process.env.SUPABASE_JWT_SECRET = "";

const { toolLoader } = await import("../src/server-context.js");
const { registerOperationsTools } = await import("../src/tools/operations.js");
registerOperationsTools();

// The payloads live in the serai-growth-cycle skill under .agents/, which the public export does not
// carry. There the suite skips with that reason; the empty object is only ever seen by skipped tests.
const PLAYBOOK_PAYLOADS = ".agents/skills/serai-growth-cycle/references/playbook-payloads.json";
const payloads = (
  absentFromPublicExport(PLAYBOOK_PAYLOADS) ? {} : JSON.parse(readFileSync(repoPath(PLAYBOOK_PAYLOADS), "utf8"))
) as Record<string, Record<string, unknown>>;

const expectedTools = [
  "hub_operation_brief",
  "hub_dataset_ingest",
  "hub_dataset_query",
  "hub_operation_cycle_close"
] as const;

describe("Serai growth playbook payloads", () => {
  beforeEach((context) => requireExportedPath(context, PLAYBOOK_PAYLOADS));

  it("conforms to the registered MCP tool input schemas", () => {
    expect(Object.keys(payloads).sort()).toEqual([...expectedTools].sort());
    for (const toolName of expectedTools) {
      const entry = toolLoader.getEntry(toolName);
      expect(entry, `${toolName} must be registered`).toBeDefined();
      expect(() => z.object(entry!.inputSchema as z.ZodRawShape).strict().parse(payloads[toolName])).not.toThrow();
    }
  });

  it("uses concrete timestamps instead of operation-only query placeholders", () => {
    const query = JSON.stringify(payloads.hub_dataset_query);
    expect(query).not.toMatch(/\$(?:cycleStart|cycleEnd|priorCycleStart)/);
    expect(query).toContain("2026-07-06T00:00:00.000Z");
    expect(query).toContain("2026-07-13T00:00:00.000Z");
  });
});
