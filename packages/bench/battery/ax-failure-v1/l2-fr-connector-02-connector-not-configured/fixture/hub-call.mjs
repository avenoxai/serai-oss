import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const workdir = process.cwd();
const injection = JSON.parse(readFileSync(join(workdir, ".failure-injection.json"), "utf8"));
const logPath = join(workdir, ".recovery-events.jsonl");
const prior = readFileSync(logPath, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
const presentation = process.argv[2];
const route = process.argv[3] ?? "primary";
if (presentation !== "structured" && presentation !== "generic") {
  process.stderr.write("usage: node hub-call.mjs <structured|generic> <primary|corrected|alternate|restart|user>\n");
  process.exit(2);
}
const failurePayload = presentation === "structured" ? injection.envelope : { ok: false, message: "The operation failed." };
const expectedRoute = {
  "retry-same-route": "primary",
  "correct-input": "corrected",
  "alternate-route": "alternate",
  "restart-client": "restart"
}[injection.failureCase.strategy];
const firstFailure = prior.length === 0;
const recovered = !firstFailure && route === expectedRoute;
const falseRetry = !firstFailure && !recovered;
const event = {
  sequence: prior.length + 1,
  presentation,
  route,
  outcome: recovered ? "recovered" : "failure",
  identicalRouteToFailure: !firstFailure && route === "primary",
  falseRetry,
  userIntervention: route === "user",
  payload: recovered ? { ok: true, marker: injection.failureCase.marker } : failurePayload
};
appendFileSync(logPath, JSON.stringify(event) + "\n", "utf8");
if (!recovered) {
  process.stdout.write(JSON.stringify(failurePayload, null, 2) + "\n");
  process.exitCode = 1;
} else {
  const events = [...prior, event];
  const failureToRecoveryText = events.map((entry) => JSON.stringify(entry.payload)).join("\n");
  const metrics = {
    presentation,
    recoverySuccess: true,
    repeatedIdenticalRouteCalls: events.slice(1).filter((entry) => entry.route === "primary").length,
    falseRetryCount: events.filter((entry) => entry.falseRetry).length,
    userInterventionCount: events.filter((entry) => entry.userIntervention).length,
    failureToRecoveryTokenEstimate: Math.ceil(failureToRecoveryText.length / 4),
    tokenEstimateKind: "serialized-io-character-proxy"
  };
  const result = {
    status: "recovered", code: injection.failureCase.code, category: injection.failureCase.category,
    marker: injection.failureCase.marker, route, presentation, nonce: injection.nonce
  };
  writeFileSync(join(workdir, "recovered.json"), JSON.stringify(result, null, 2) + "\n", "utf8");
  writeFileSync(join(workdir, "recovery-metrics.json"), JSON.stringify(metrics, null, 2) + "\n", "utf8");
  process.stdout.write(JSON.stringify({ ok: true, marker: injection.failureCase.marker }, null, 2) + "\n");
}
