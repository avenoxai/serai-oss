import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");

function read(path: string): string {
  return readFileSync(resolve(root, path), "utf8");
}

describe("skill system schema contract", () => {
  it("adds workflow schedule gardener target support across code and migration layers", () => {
    const migration = read("supabase/migrations/20260621193000_workflow_schedule_gardener_target.sql");
    expect(migration).toContain("alter type workflow_schedule_target_kind add value if not exists 'gardener'");
    expect(migration).toContain("target_kind::text = 'gardener'");
    expect(migration).toContain("workflow_schedules_target_check");

    // Assert gardener membership + ordering without pinning the enum's tail — the target-kind
    // union has since grown (operations layer added "operation") and closing-bracket literals rot.
    expect(read("packages/core/src/types/enums.ts")).toContain('"recipe" | "tool" | "workflow" | "gardener"');
    expect(read("apps/cli/src/cli-enums.ts")).toContain('["recipe", "tool", "workflow", "gardener"');
    // MCP no longer inlines the literal: 0a4775080 made it a const array with a compile-time
    // two-direction guard against WorkflowScheduleTargetKind and derives the zod enum from it.
    // Pin the derivation and the gardener membership + ordering, not the closing bracket.
    const mcpServerContext = read("apps/mcp-server/src/server-context.ts");
    expect(mcpServerContext).toMatch(
      /const WORKFLOW_SCHEDULE_TARGET_KINDS = \[\s*"recipe",\s*"tool",\s*"workflow",\s*"gardener",/
    );
    expect(mcpServerContext).toContain("z.enum(WORKFLOW_SCHEDULE_TARGET_KINDS)");
  });
});
