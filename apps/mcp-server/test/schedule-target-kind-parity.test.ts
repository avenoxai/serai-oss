import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { workflowScheduleTargetKindSchema } from "../src/server-context.js";

const repoFile = (relative: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${relative}`, import.meta.url)), "utf8");

/**
 * REGRESSION. `workflowScheduleTargetKindSchema` was declared with a
 * `as [WorkflowScheduleTargetKind, ...WorkflowScheduleTargetKind[]]` cast, which asserts membership
 * but not exhaustiveness — so `"janitor"` was absent here while `packages/core/src/types/enums.ts`
 * and the live `workflow_schedule_target_kind` enum both carried it.
 *
 * That was not cosmetic. A workspace-global janitor schedule is the ONLY way to activate the
 * system-maintenance cadence (`scheduleSystemMaintenanceAuthority` refuses to elevate a schedule
 * carrying a projectId), so every public creation surface must preserve this kind and its explicit
 * workspace scope.
 */
describe("MCP workflow schedule target kinds", () => {
  /** Parsed from the canonical union so this cannot be satisfied by editing a second literal list. */
  const canonicalKinds = (() => {
    const source = repoFile("packages/core/src/types/enums.ts");
    const declaration = source.match(/export type WorkflowScheduleTargetKind\s*=\s*([^;]+);/)?.[1];
    if (!declaration) throw new Error("enums.ts no longer declares WorkflowScheduleTargetKind");
    return [...declaration.matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
  })();

  it("parses every kind the canonical union declares", () => {
    // Non-vacuity: a regex that silently matched nothing would make this test pass forever.
    expect(canonicalKinds.length).toBeGreaterThan(1);
    for (const kind of canonicalKinds) {
      expect(workflowScheduleTargetKindSchema.parse(kind)).toBe(kind);
    }
  });

  it("exposes exactly the canonical set, with no surface-only extras", () => {
    expect([...workflowScheduleTargetKindSchema.options].sort()).toEqual([...canonicalKinds].sort());
  });

  it("accepts janitor specifically, because maintenance activation depends on it", () => {
    expect(canonicalKinds).toContain("janitor");
    expect(workflowScheduleTargetKindSchema.parse("janitor")).toBe("janitor");
  });

  it("still rejects a kind the union does not declare", () => {
    expect(() => workflowScheduleTargetKindSchema.parse("sweeper")).toThrow();
    expect(() => workflowScheduleTargetKindSchema.parse("")).toThrow();
  });
});
