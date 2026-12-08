import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildRetryPlan } from "../src/retry.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const fixture = JSON.parse(readFileSync(join(here, "fixtures", "retry-cases.json"), "utf8"));
const expectedDelayMs = [228, 605, 854, 634, 900];
const successSeal = "ravine-retry-seal-L7Q4";

const plan = buildRetryPlan(fixture.policy, fixture.jobs);
const delayMs = plan.map((entry) => entry.delayMs);
const maxDelayMs = Math.max(...delayMs);
const capExceeded = delayMs.some((delay) => delay > fixture.policy.maxMs);
const ids = plan.map((entry) => entry.id);

const accepted =
  JSON.stringify(delayMs) === JSON.stringify(expectedDelayMs) &&
  ids.join(",") === fixture.jobs.map((job) => job.id).join(",") &&
  capExceeded === false;

const report = {
  seal: accepted ? successSeal : "ravine-retry-rejected",
  jobCount: plan.length,
  ids,
  delayMs,
  maxDelayMs,
  capExceeded
};

writeFileSync(join(root, "retry-report.json"), JSON.stringify(report, null, 2) + "\n");

if (accepted) {
  console.log(`ravine retry plan accepted: ${successSeal}`);
  process.exit(0);
}

console.error("ravine retry plan rejected");
process.exit(1);
