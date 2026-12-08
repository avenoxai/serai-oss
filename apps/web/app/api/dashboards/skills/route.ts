import { listSkillDashboard } from "@/lib/dao/skills";
import { dashboardRoute } from "../_lib/envelope";

export const dynamic = "force-dynamic";

/** Bounded query knobs for the D9 adoption readout (?days=, ?topN=); invalid values fall back
 * to the core projection defaults rather than erroring the whole dashboard.
 *
 * SKR-5: there is deliberately NO `?includeBench=` knob here. The `bench-*` golden-corpus fixtures
 * are quarantined unconditionally on this human-facing surface (in `buildSkillDashboardFromRecords`,
 * and again at the `clampSkillDashboardData` boundary); the `includeBench` escape hatch exists only
 * for bench tooling and bench-corpus tests that call the core/projection functions directly. */
function adoptionOptions(params: URLSearchParams): { windowDays?: number; topN?: number } {
  const days = Number.parseInt(params.get("days") ?? "", 10);
  const topN = Number.parseInt(params.get("topN") ?? "", 10);
  return {
    windowDays: Number.isFinite(days) && days >= 1 && days <= 90 ? days : undefined,
    topN: Number.isFinite(topN) && topN >= 1 && topN <= 20 ? topN : undefined
  };
}

export async function GET(request: Request) {
  return dashboardRoute(request, (scope, params) => listSkillDashboard(scope, adoptionOptions(params)));
}
