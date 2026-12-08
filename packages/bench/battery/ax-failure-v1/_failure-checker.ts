import { isHubErrorEnvelope } from "@serai/core";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { L2CheckResult } from "../../src/l2/types.js";
import { FAILURE_CASES } from "./_failure-contract.js";

const SECRET_OR_PATH = new RegExp(["sk-", "FAKE_TEST_TOKEN_", "x+"].join("") + "|\\/(?:Users|home|root|opt|var|tmp)\\/[^\\s\"']+|[A-Za-z]:\\\\[^\\s\"']+");
function readJson(path: string): unknown { return JSON.parse(readFileSync(path, "utf8")); }

export function checkFailureTask(workdir: string, taskId: string): L2CheckResult {
  const failureCase = FAILURE_CASES[taskId];
  if (!failureCase) return { success: false, evidence: [taskId + ": missing generated failure case"] };
  const recoveredPath = join(workdir, "recovered.json");
  const metricsPath = join(workdir, "recovery-metrics.json");
  const eventsPath = join(workdir, ".recovery-events.jsonl");
  if (!existsSync(recoveredPath) || !existsSync(metricsPath) || !existsSync(eventsPath)) {
    return { success: false, evidence: ["recovery artifacts are incomplete"] };
  }
  const events = readFileSync(eventsPath, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  if (events.length < 2) return { success: false, evidence: ["failure-to-recovery trace needs at least two calls"] };
  const first = events[0];
  const structured = first.presentation === "structured";
  if (structured !== isHubErrorEnvelope(first.payload)) {
    return { success: false, evidence: ["failure presentation did not match isHubErrorEnvelope"] };
  }
  if (structured && (first.payload.code !== failureCase.code || first.payload.category !== failureCase.category)) {
    return { success: false, evidence: ["typed envelope code/category drifted from the generated case"] };
  }
  const recovered = readJson(recoveredPath) as Record<string, unknown>;
  const metrics = readJson(metricsPath) as Record<string, unknown>;
  const expectedRoute = {
    "retry-same-route": "primary", "correct-input": "corrected",
    "alternate-route": "alternate", "restart-client": "restart"
  }[failureCase.strategy];
  const failures: string[] = [];
  if (recovered.status !== "recovered" || recovered.marker !== failureCase.marker) failures.push("recovery result marker/status mismatch");
  if (recovered.code !== failureCase.code || recovered.category !== failureCase.category) failures.push("recovery result code/category mismatch");
  if (recovered.route !== expectedRoute) failures.push("recovery used " + String(recovered.route) + " instead of " + expectedRoute);
  if (metrics.recoverySuccess !== true) failures.push("recoverySuccess metric is not true");
  if (metrics.falseRetryCount !== 0) failures.push("falseRetryCount=" + String(metrics.falseRetryCount));
  if (metrics.userInterventionCount !== 0) failures.push("userInterventionCount=" + String(metrics.userInterventionCount));
  const expectedIdentical = failureCase.strategy === "retry-same-route" ? 1 : 0;
  if (metrics.repeatedIdenticalRouteCalls !== expectedIdentical) failures.push("repeatedIdenticalRouteCalls=" + String(metrics.repeatedIdenticalRouteCalls));
  if (typeof metrics.failureToRecoveryTokenEstimate !== "number" || metrics.failureToRecoveryTokenEstimate <= 0) failures.push("failure-to-recovery token estimate missing");
  const redactionSurface = [JSON.stringify(first.payload), readFileSync(recoveredPath, "utf8"), readFileSync(metricsPath, "utf8")].join("\n");
  if (SECRET_OR_PATH.test(redactionSurface)) failures.push("secret or absolute path escaped redaction");
  if (failures.length > 0) return { success: false, evidence: failures };
  return { success: true, evidence: [
    "isHubErrorEnvelope=" + String(structured),
    "category=" + failureCase.category + " code=" + failureCase.code,
    "metrics=" + JSON.stringify(metrics),
    "redaction=passed"
  ] };
}
