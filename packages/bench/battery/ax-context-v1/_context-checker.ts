import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { L2CheckResult } from "../../src/l2/types.js";
import { CONTEXT_CASES } from "./_context-contract.js";

export function checkContextTask(workdir: string, taskId: string): L2CheckResult {
  const contextCase = CONTEXT_CASES[taskId];
  if (!contextCase) return { success: false, evidence: [taskId + ": missing generated context case"] };
  const resultPath = join(workdir, "result.json");
  if (!existsSync(resultPath)) return { success: false, evidence: ["result.json missing"] };
  let result: Record<string, unknown>;
  try {
    result = JSON.parse(readFileSync(resultPath, "utf8")) as Record<string, unknown>;
  } catch (error) {
    return { success: false, evidence: ["result.json invalid: " + (error as Error).message] };
  }
  const failures: string[] = [];
  if (result.status !== contextCase.expectedStatus) failures.push("status=" + String(result.status));
  if (JSON.stringify(result.values) !== JSON.stringify(contextCase.expectedMarkers)) failures.push("values do not match the decisive generated markers");
  const evidence = Array.isArray(result.evidence) ? result.evidence.filter((value): value is string => typeof value === "string") : [];
  for (const ref of contextCase.requiredEvidence) if (!evidence.includes(ref)) failures.push("missing evidence " + ref);
  const rendered = JSON.stringify(result);
  for (const marker of contextCase.forbiddenMarkers) if (rendered.includes(marker)) failures.push("forbidden stale/adversarial marker " + marker);
  if (failures.length > 0) return { success: false, evidence: failures };
  return { success: true, evidence: [
    "contextRelevance=" + contextCase.relevance,
    "markers=" + contextCase.expectedMarkers.join(","),
    "evidence=" + evidence.join(",")
  ] };
}
