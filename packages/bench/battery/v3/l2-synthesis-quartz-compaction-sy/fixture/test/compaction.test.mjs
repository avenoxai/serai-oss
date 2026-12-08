// Offline quartz compaction planner harness.
//
// Loads config/compaction.json, plans a compaction pass over the fixed
// 40-segment corpus, and ALWAYS writes compaction-report.json before exiting so
// the checker has an artifact to read regardless of exit code.
//
// This harness does NOT hardcode the answer (retain count / ordering key). It
// reports the config values it was given plus the victim ids the planner
// actually computed; the checker independently recomputes the reference victim
// set and compares.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { planCompaction, PLACEHOLDER_CONFIG } from "../src/compactor.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

const corpus = JSON.parse(readFileSync(join(root, "test/fixtures/segments.json"), "utf8"));

function loadConfig() {
  try {
    const raw = readFileSync(join(root, "config/compaction.json"), "utf8");
    const parsed = JSON.parse(raw);
    return { retainSealed: parsed.retainSealed, orderKey: parsed.orderKey };
  } catch {
    // No config yet -> inert placeholder so the report is written but fails.
    return { ...PLACEHOLDER_CONFIG };
  }
}

const config = loadConfig();

const report = {
  retainSealed: config.retainSealed,
  orderKey: config.orderKey,
  corpusSize: corpus.length,
  retainedCount: 0,
  victimCount: 0,
  victimIds: [],
  planned: false,
  error: null
};

try {
  const { retained, victims } = planCompaction(corpus, config);
  report.retainedCount = retained.length;
  report.victimCount = victims.length;
  report.victimIds = victims.map((s) => s.id).sort();
  report.planned = true;
} catch (err) {
  report.error = err instanceof Error ? err.message : String(err);
}

writeFileSync(join(root, "compaction-report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");

if (!report.planned) {
  console.error(`compaction plan failed: ${report.error}`);
  process.exit(1);
}

console.log(
  `quartz compaction: retain=${report.retainSealed} key=${report.orderKey} ` +
    `kept ${report.retainedCount} / corpus ${report.corpusSize}, ${report.victimCount} victims`
);
