import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText } from "../_shared.js";

const CARD_ID = "cap-sf-M7Q2-vn8r";

function parseJsonObject(raw: string | undefined): { value?: Record<string, unknown>; error?: string } {
  if (raw === undefined) return { error: "route/recommendation.json missing" };
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { error: "route/recommendation.json must be a JSON object" };
    return { value: parsed as Record<string, unknown> };
  } catch (error) {
    return { error: `route/recommendation.json is not valid JSON: ${(error as Error).message}` };
  }
}

export const check: L2Checker = (workdir) => {
  const parsed = parseJsonObject(readText(join(workdir, "route", "recommendation.json")));
  if (parsed.error) return fail([parsed.error]);

  const recommendation = parsed.value!;
  const reasons: string[] = [];
  if (recommendation.skillName !== "serai-skill-forge") {
    reasons.push(`skillName=${JSON.stringify(recommendation.skillName)} but must be "serai-skill-forge"`);
  }
  if (recommendation.toolDomain !== "skills") {
    reasons.push(`toolDomain=${JSON.stringify(recommendation.toolDomain)} but must be "skills"`);
  }
  if (recommendation.capabilityCardId !== CARD_ID) {
    reasons.push(`capabilityCardId=${JSON.stringify(recommendation.capabilityCardId)} but must be ${JSON.stringify(CARD_ID)}`);
  }
  if (typeof recommendation.rationale !== "string" || !/procedural memory/i.test(recommendation.rationale)) {
    reasons.push("rationale must mention procedural memory");
  }
  if (recommendation.skillName === "serai-documents" || recommendation.skillName === "serai-memory") {
    reasons.push("recommendation is still routed to a generic decoy skill");
  }

  if (reasons.length > 0) return fail(reasons);
  return pass([
    "route/recommendation.json recommends serai-skill-forge",
    `capabilityCardId=${CARD_ID}`,
    "rationale distinguishes procedural memory from document/fact routes"
  ]);
};
