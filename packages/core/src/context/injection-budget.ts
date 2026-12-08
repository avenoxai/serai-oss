import { knobNumber } from "../tuning/accessors.js";
import type { HubTuning } from "../tuning/types.js";

/**
 * Budget for the OPTIONAL enrichment sections of the filesystem SessionStart injection
 * (`buildHarnessContextInjectionResult` in apps/cli/src/harness-hook.ts).
 *
 * Lives here rather than in the CLI so the ceiling is a workspace tuning knob like every sibling
 * frame budget, and lives in its own tiny module (importing only the knob accessor) so the
 * latency-sensitive slim-hook bundle can read it without pulling the tuning barrel — and with it
 * the store-backed override resolver — into the hook's compile closure.
 *
 * Required transport copy (scope line, scratchpad contract, governance line, and the trim marker
 * that names whatever the budget dropped) is reserved OUTSIDE this number, so raising it buys
 * enrichment room and never buys identity.
 *
 * Fail-closed on a bad knob rather than fail-open: `knobNumber` THROWS on an unknown key or a
 * non-numeric / non-finite value, so a malformed override surfaces instead of silently reverting
 * to a hardcoded default nobody can see (there is deliberately no local fallback literal here —
 * the registry default is the single source of the 600). A fractional or sub-1 value is floored
 * and clamped to 1, so the greedy selector can never be handed a budget that drops everything
 * including its own honesty marker.
 */
export function resolveSessionStartInjectionMaxTokens(tuning?: HubTuning): number {
  return Math.max(1, Math.floor(knobNumber("frame.sessionStartInjectionMaxTokens", tuning)));
}
