import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { captureMeasurementIdentity } from "../measurement-identity.js";
import { readSystemMeasureReport } from "./report.js";
import { DEFAULT_MEASURE_CONFIGURATION, runSystemMeasurements, systemMeasureExitCode } from "./run.js";
import { admitSystemMeasurementReport, compareSystemMeasurementLineage } from "./admission.js";
import { createSystemMeasureContract, type SystemMeasureContract } from "./contract.js";
import { compareColdTailMeasurements, DEFAULT_TAIL_CONFIGURATION, validateTailConfiguration } from "./tail.js";
import { databaseExecutionSourceDigest } from "./database.js";
import { DEFAULT_STORE_LOAD_CONFIGURATION, validateStoreLoadConfiguration } from "./load-fixture.js";

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    root: { type: "string" }, output: { type: "string" }, baseline: { type: "string" },
    tail: { type: "boolean", default: false }, "tail-config": { type: "string" }, "tail-compare": { type: "boolean", default: false },
    "store-load": { type: "boolean", default: false }, "store-load-config": { type: "string" },
    "database-fixture": { type: "boolean", default: false },
    json: { type: "boolean", default: false }, help: { type: "boolean", default: false }
  }, strict: true, allowPositionals: false });
  if (values.help) {
    process.stdout.write("pnpm measure:system [--output <report.json>] [--baseline <report.json>] [--json] [--store-load [--store-load-config <config.json>]] [--database-fixture] [--tail [--tail-config <config.json>] [--tail-compare]]\nOffline core loops; exit 0=declared behavior/no regression, 1=failure/regression, 2=incomplete/incomparable. No schedule is created.\nCold-tail collection is opt-in; comparison needs --baseline and enough independent waves. See docs/SYSTEM_MEASUREMENT_TAIL.md.\n");
    return;
  }
  const root = resolve(values.root ?? fileURLToPath(new URL("../../../../", import.meta.url)));
  if (values["store-load-config"] && !values["store-load"]) throw new Error("Load configuration requires --store-load");
  if ((values["tail-config"] || values["tail-compare"]) && !values.tail) throw new Error("Tail options require --tail");
  if (values["tail-compare"] && !values.baseline) throw new Error("Tail comparison requires a baseline");
  const configuration = { ...DEFAULT_MEASURE_CONFIGURATION, ...(values["database-fixture"] ? { databaseFixture: true as const } : {}) };
  if (values.tail) {
    const tail: unknown = values["tail-config"]
      ? JSON.parse(readFileSync(resolve(root, values["tail-config"]), "utf8")) : { ...DEFAULT_TAIL_CONFIGURATION };
    validateTailConfiguration(tail);
    configuration.tail = tail;
  }
  if (values["store-load"]) {
    const storeLoad: unknown = values["store-load-config"]
      ? JSON.parse(readFileSync(resolve(root, values["store-load-config"]), "utf8")) : { ...DEFAULT_STORE_LOAD_CONFIGURATION };
    validateStoreLoadConfiguration(storeLoad);
    configuration.storeLoad = storeLoad;
  }
  // pnpm --filter changes cwd to packages/bench; report arguments still refer to the repo.
  const output = resolve(root, values.output ?? "reports/system-measure/latest.json");
  const baselinePath = values.baseline ? resolve(root, values.baseline) : undefined;
  if (baselinePath && (baselinePath === output || existsSync(output) && realpathSync(output) === realpathSync(baselinePath))) {
    throw new Error("Output must differ from the baseline; preserve the before report");
  }
  const baseline = baselinePath ? readSystemMeasureReport(JSON.parse(readFileSync(baselinePath, "utf8"))) : undefined;
  const report = await runSystemMeasurements({ root, configuration });
  if (baseline) {
    const { comparison, ...lineage } = compareSystemMeasurementLineage(baseline, report);
    report.comparison = { ...comparison, lineage };
    if (values["tail-compare"]) report.comparison.coldTail = compareColdTailMeasurements(baseline, report);
  }
  let expectedContract: SystemMeasureContract | undefined;
  try { expectedContract = createSystemMeasureContract(root, configuration); }
  catch { /* Missing contract leaves explicit incomplete admission and keeps independent probe evidence. */ }
  let expectedDatabaseSourceDigest: string | undefined;
  if (configuration.databaseFixture) {
    try { expectedDatabaseSourceDigest = databaseExecutionSourceDigest(root); }
    catch { /* Keep independent observations and publish the missing candidate identity. */ }
  }
  const admission = admitSystemMeasurementReport(report, {
    expectedContract, expectedIdentity: captureMeasurementIdentity(root, "offline-system"), expectedDatabaseSourceDigest
  });
  report.admission = admission;
  mkdirSync(dirname(output), { recursive: true });
  const temporary = `${output}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
    renameSync(temporary, output);
  } finally { rmSync(temporary, { force: true }); }
  if (values.json) process.stdout.write(`${JSON.stringify(report)}\n`);
  else {
    process.stdout.write(`System health: ${report.health}; agent task benefit: UNKNOWN; ${report.probes.length} probes in ${(report.durationMs / 1000).toFixed(2)}s\nReport: ${output}\n`);
    process.stdout.write(`Evidence admission: ${admission.status} (${admission.trust}); offline diagnostics only\n`);
    for (const issue of admission.issues) process.stdout.write(`  ${issue.code}: ${issue.obligation}\n`);
    for (const probe of report.probes.filter(row => row.status !== "PASS")) process.stdout.write(`  ${probe.status}: ${probe.id}\n`);
    const corpusQuality = report.probes.find(row => row.id === "context.corpus-quality")?.evidence.audit as { status?: string } | undefined;
    const sensitivity = report.probes.find(row => row.id === "retrieval.sensitivity")?.evidence.sensitivity as { status?: string; unresolved?: string[] } | undefined;
    process.stdout.write(`Corpus independence: ${corpusQuality?.status ?? "UNAVAILABLE"}; strength diagnostics: ${sensitivity?.status ?? "UNAVAILABLE"}\n`);
    if (sensitivity?.unresolved?.length) process.stdout.write(`  Unresolved strength conditions: ${sensitivity.unresolved.join(", ")}\n`);
    if (report.comparison) {
      process.stdout.write(`Comparison: ${report.comparison.verdict}\n`);
      process.stdout.write(`Comparison lineage: ${report.comparison.lineage?.comparability ?? "LEGACY"}\n`);
      if (report.comparison.coldTail) process.stdout.write(`Cold-tail comparison: ${report.comparison.coldTail.verdict}; independent wave maxima, opt-in inference\n`);
      for (const row of report.comparison.rows.filter(row => ["REGRESSED", "INCOMPARABLE"].includes(row.verdict))) {
        process.stdout.write(`  ${row.verdict}: ${row.id} (${row.reason ?? `${row.before} -> ${row.after}`})\n`);
      }
    }
  }
  const observedExit = systemMeasureExitCode(report);
  process.exitCode = observedExit === 1 ? 1 : admission.status !== "ADMITTED" || report.comparison?.lineage?.comparability === "BREAK" ? 2 : observedExit;
}

main().catch(() => {
  // Baselines may be untrusted: avoid printing file contents or arbitrary parser errors.
  process.stderr.write("System measurement could not start or write its report. Check arguments, baseline schema and output permissions.\n");
  process.exitCode = 2;
});
