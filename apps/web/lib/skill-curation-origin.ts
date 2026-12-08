import type { SkillOrigin } from "@serai/core";

// RDM1001-43: the one predicate for "the dashboard can approve, archive or restore this skill".
// The /skills client gates its action buttons on it and the skills DAO refuses every other origin
// with 403, so the two can no longer drift. Client-safe: type-only import from @serai/core.
export const DASHBOARD_CURATABLE_SKILL_ORIGINS = ["agent", "background-review"] as const;

export function isDashboardCuratableOrigin(origin: SkillOrigin): boolean {
  return (DASHBOARD_CURATABLE_SKILL_ORIGINS as readonly SkillOrigin[]).includes(origin);
}
