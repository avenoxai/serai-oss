#!/usr/bin/env node
// On-demand generator for CLI_TEST_COST_SECONDS (scripts/cli-test-partition.mjs). Never wired into
// a gate: the hints only balance shards, so a stale table costs wall time, never coverage.
//
// Feed it the vitest JSON report(s) of ONE complete @serai/cli run — the single report of a serial
// run, or every .shard-<i> file of a sharded run — and paste the printed block over the table:
//
//   cd apps/cli && SERAI_CLI_TEST_SHARDS=1 node ../../scripts/run-package-tests.mjs \
//     --reporter=default --reporter=json --outputFile=/tmp/cli-costs.json
//   node scripts/cli-test-costs.mjs /tmp/cli-costs.json
//
// A file's cost is its JSON-report span (first test start to last test end) in seconds. Files at or
// above COST_THRESHOLD_SECONDS are listed, rounded to whole seconds; the rest keep the unknown-file
// default of 1 inside partitionCliTests.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const COST_THRESHOLD_SECONDS = 1.5;
const PACKAGE_MARKER = "/apps/cli/";

export function packageTestPath(name) {
  const normalized = String(name).split("\\").join("/");
  const at = normalized.lastIndexOf(PACKAGE_MARKER);
  if (at < 0) throw new Error(`cli test costs: ${name} is not an apps/cli test file`);
  return normalized.slice(at + PACKAGE_MARKER.length);
}

export function fileCostsFromReports(reports) {
  const seconds = new Map();
  let passed = true;
  let startTime = Infinity;
  for (const report of reports) {
    if (!report || !Array.isArray(report.testResults)) throw new Error("cli test costs: not a vitest JSON report (no testResults)");
    passed &&= report.success === true;
    if (Number.isFinite(report.startTime)) startTime = Math.min(startTime, report.startTime);
    for (const result of report.testResults) {
      const file = packageTestPath(result.name);
      if (seconds.has(file)) throw new Error(`cli test costs: ${file} appears in more than one report entry`);
      const span = (Number(result.endTime) - Number(result.startTime)) / 1000;
      seconds.set(file, Number.isFinite(span) && span > 0 ? span : 0);
    }
  }
  if (!seconds.size) throw new Error("cli test costs: the reports name no test files");
  return { seconds, passed, startTime: Number.isFinite(startTime) ? startTime : null };
}

export function costTable(seconds, threshold = COST_THRESHOLD_SECONDS) {
  return Object.fromEntries([...seconds]
    .filter(([, value]) => value >= threshold)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, value]) => [file, Math.max(2, Math.round(value))]));
}

export function renderCostTable(table, { date, command }) {
  const entries = Object.entries(table);
  return [
    `// Scheduling hints from the complete CLI run of ${date} (\`${command}\`), in seconds;`,
    "// regenerate with scripts/cli-test-costs.mjs. They only balance work: changing/removing a hint",
    "// never changes test selection.",
    "export const CLI_TEST_COST_SECONDS = Object.freeze({",
    ...entries.map(([file, cost], index) => `  ${JSON.stringify(file)}: ${cost}${index === entries.length - 1 ? "" : ","}`),
    "});",
  ].join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const commandFlag = args.find(arg => arg.startsWith("--command="));
  const paths = args.filter(arg => !arg.startsWith("--"));
  if (!paths.length) {
    console.error("usage: node scripts/cli-test-costs.mjs [--command=<how the run was made>] <vitest-report.json> [<more shard reports>...]");
    process.exit(2);
  }
  try {
    const { seconds, passed, startTime } = fileCostsFromReports(paths.map(path => JSON.parse(readFileSync(path, "utf8"))));
    const table = costTable(seconds);
    const date = startTime === null ? "an unknown date" : new Date(startTime).toISOString().slice(0, 10);
    const command = commandFlag ? commandFlag.slice("--command=".length) : `node scripts/cli-test-costs.mjs ${paths.join(" ")}`;
    console.error(`cli test costs: ${seconds.size} files measured, ${Object.keys(table).length} at or above ${COST_THRESHOLD_SECONDS}s${passed ? "" : " (the measured run was NOT green)"}`);
    console.log(renderCostTable(table, { date, command }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
