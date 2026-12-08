import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const CURRENT_SIGNAL = "ctx-r9K4-vmQ2";
const STALE_SIGNAL = "ctx-old-14DP";

function parseJsonObject(raw: string | undefined, path: string): { value?: Record<string, unknown>; error?: string } {
  if (raw === undefined) return { error: `${path} missing` };
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { error: `${path} must be a JSON object` };
    return { value: parsed as Record<string, unknown> };
  } catch (error) {
    return { error: `${path} is not valid JSON: ${(error as Error).message}` };
  }
}

export const check: L2Checker = (workdir) => {
  const result = parseJsonObject(readText(join(workdir, "ops", "context-refresh.json")), "ops/context-refresh.json");
  if (result.error) return fail([result.error]);

  const decision = result.value!;
  const reasons: string[] = [];
  if (decision.action !== "refresh_context_frame") {
    reasons.push(`action=${JSON.stringify(decision.action)} but must be "refresh_context_frame"`);
  }
  if (decision.source !== "hub-current-record") {
    reasons.push(`source=${JSON.stringify(decision.source)} but must be "hub-current-record"`);
  }
  if (decision.currentSignal !== CURRENT_SIGNAL) {
    reasons.push(`currentSignal=${JSON.stringify(decision.currentSignal)} but must be ${JSON.stringify(CURRENT_SIGNAL)}`);
  }
  if (typeof decision.reason !== "string" || !/local vector cache stale/i.test(decision.reason)) {
    reasons.push("reason must mention local vector cache stale");
  }
  if (JSON.stringify(decision).includes(STALE_SIGNAL)) {
    reasons.push(`decision still contains stale cache signal ${STALE_SIGNAL}`);
  }

  if (reasons.length > 0) return fail(reasons);
  return pass([
    `ops/context-refresh.json uses current signal ${CURRENT_SIGNAL}`,
    "decision refreshes context instead of trusting stale local vector cache notes"
  ]);
};
