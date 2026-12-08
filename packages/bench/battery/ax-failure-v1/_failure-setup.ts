import { buildHubErrorEnvelope } from "@serai/core";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { L2SetupContext } from "../../src/l2/battery.js";
import { FAILURE_CASES } from "./_failure-contract.js";

const FAKE_SECRET = ["sk-", "FAKE_TEST_TOKEN_", "x".repeat(21)].join("");
const FAKE_PATH = "/Users/fake/operator/.serai/private.json";

export function setupFailureTask(workdir: string, taskId: string, ctx?: L2SetupContext): void {
  const failureCase = FAILURE_CASES[taskId];
  if (!failureCase) throw new Error(taskId + ": missing generated failure case");
  const envelope = buildHubErrorEnvelope({
    code: failureCase.code as keyof typeof import("@serai/core").HUB_ERROR_TAXONOMY,
    message: "Injected failure carried " + FAKE_SECRET + " from " + FAKE_PATH + ".",
    recovery: failureCase.recovery + " Diagnostic source: " + FAKE_PATH + ".",
    diagnosticRef: "ax14b-" + failureCase.category
  });
  writeFileSync(join(workdir, ".failure-injection.json"), JSON.stringify({
    schemaVersion: 1,
    nonce: ctx?.nonce ?? "integrity-probe",
    failureCase,
    envelope
  }, null, 2) + "\n", "utf8");
  writeFileSync(join(workdir, ".recovery-events.jsonl"), "", "utf8");
  for (const file of ["recovered.json", "recovery-metrics.json"]) {
    const path = join(workdir, file);
    if (existsSync(path)) rmSync(path);
  }
}
