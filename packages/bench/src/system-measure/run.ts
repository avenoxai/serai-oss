import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createDemoDataset, sha256 } from "@serai/core";
import { captureMeasurementIdentity } from "../measurement-identity.js";
import { loadCoreLoopCorpora, measureAdvantage } from "./corpus.js";
import { measureContextCorpusQuality, measureContextSensitivity, measureSourceHeldOut, withSourceHeldOutEligibility } from "./context-diagnostics.js";
import { measureContextLatency, measureGovernance, measureHooks, measureReceiptIntegrity, measureStore } from "./runtime.js";
import { reportHealth, SYSTEM_MEASURE_SCHEMA, SYSTEM_MEASURE_SUITE, type MeasureProbe, type SystemMeasureReport } from "./report.js";
import { attachSystemMeasureLineage, createSystemMeasureContract, type SystemMeasureContract, type SystemMeasureExecutionScope, SYSTEM_MEASURE_REQUIRED_PROBES } from "./contract.js";
import { validateMeasureConfiguration } from "./configuration.js";
import { measureColdTail } from "./tail.js";
import { measureDatabaseExecution } from "./database.js";
import { measureStoreLoad } from "./load.js";
export { validateMeasureConfiguration } from "./configuration.js";

export const DEFAULT_MEASURE_CONFIGURATION: SystemMeasureReport["configuration"] = {
  storeReceipts: 32, timingIterations: 20, warmup: 3
};

export const SYSTEM_MEASURE_GAPS = [
  "Agent task success, time saved and causal adoption/value benefit are UNKNOWN; run controlled L2/attribution separately.",
  "Remote Supabase health, provider recall, Composio and deployment health are not measured offline.",
  "Hook times cover core evaluation, not installed process startup, auth, hydration, persistence or host timeout enforcement.",
  "Stores use a small single-writer receipt workload and warm snapshot reads; not contention, SQL query scaling, crash recovery or fsync durability proof.",
  "Skill hints measure delivery against labels, not host materialization, skill application or successful closeout.",
  "Local millisecond timing varies with machine load; rerun regressions on an idle comparable host.",
  "Public golden known gaps retain their pinned verdicts and are reported explicitly; PASS means declared behavior, not absence of known gaps.",
  "Source-held-out retrieval and strength sweeps are separate diagnostics; corpus independence can remain LIMITED and measured strength characterization PARTIAL even when their declared checks pass."
];

export function systemMeasureGaps(configuration: SystemMeasureReport["configuration"], probes: readonly MeasureProbe[]): string[] {
  const tailPassed = probes.find(probe => probe.id === "runtime.cold-tail")?.status === "PASS";
  const loadPassed = ["store.load.jsonl", "store.load.sqlite"].every(id =>
    probes.find(probe => probe.id === id)?.status === "PASS");
  return SYSTEM_MEASURE_GAPS.map(gap => tailPassed && gap.startsWith("Hook times")
    ? "Cold/tail fixtures include fresh built processes and core hook bursts; installed launchers, auth, hydration, persistence, production queues and host timeout enforcement remain unmeasured."
    : configuration.storeLoad && loadPassed && gap.startsWith("Stores use")
    ? configuration.storeLoad.writers > 1
      ? "Store load fixtures cover declared receipt size/skew and observed process contention, including WAL/SHM storage; SQL query scaling, catalog scaling, crash recovery and fsync durability remain unmeasured."
      : "Store load fixtures cover declared receipt size/skew with one writer, not contention; SQL query scaling, catalog scaling, crash recovery and fsync durability remain unmeasured."
    : gap);
}

export function systemMeasureExecutionScope(root: string): SystemMeasureExecutionScope {
  try {
    const executingRoot = realpathSync(fileURLToPath(new URL("../../../../", import.meta.url)));
    const requestedRoot = realpathSync(root);
    const coreEntry = realpathSync(createRequire(import.meta.url).resolve("@serai/core"));
    return {
      entry: import.meta.url.endsWith(".ts") ? "source" : import.meta.url.endsWith(".js") ? "built" : "unknown",
      rootMatches: executingRoot === requestedRoot,
      coreMatches: coreEntry.startsWith(`${join(requestedRoot, "packages/core")}${sep}`)
    };
  } catch { return { entry: "unknown", rootMatches: false, coreMatches: false }; }
}

/** Execute one existing probe; its caller separately records provenance and admission. */
export async function runSystemMeasurementProbe(options: {
  root: string; id: string; configuration?: SystemMeasureReport["configuration"];
}): Promise<MeasureProbe> {
  const configuration = { ...(options.configuration ?? DEFAULT_MEASURE_CONFIGURATION) };
  validateMeasureConfiguration(configuration);
  if (!(SYSTEM_MEASURE_REQUIRED_PROBES as readonly string[]).includes(options.id)) throw new Error("Unknown measurement probe");
  try {
    const index = ["context.frame", "retrieval.recall", "skills.delivery", "tools.delivery"].indexOf(options.id);
    if (index >= 0) return loadCoreLoopCorpora(options.root)[index]!();
    switch (options.id) {
      case "advantage.arm-contrast": return measureAdvantage(options.root);
      case "context.corpus-quality": return measureContextCorpusQuality(options.root);
      case "retrieval.source-held-out": return measureSourceHeldOut(options.root);
      case "retrieval.sensitivity": return measureContextSensitivity(options.root);
      case "governance.decisions": return measureGovernance();
      case "receipts.integrity": return await measureReceiptIntegrity();
      case "store.jsonl": return await measureStore("jsonl", configuration);
      case "store.sqlite": return await measureStore("sqlite", configuration);
      case "context.latency": return measureContextLatency(configuration);
      case "hooks.core-latency": return await measureHooks(options.root, configuration);
      default: throw new Error("Unknown measurement probe");
    }
  } catch (error) {
    return { id: options.id, fixtureDigest: sha256({ suite: SYSTEM_MEASURE_SUITE, id: options.id, configuration, seed: createDemoDataset() }),
      status: "UNAVAILABLE", metrics: [], evidence: { error: "Probe could not complete", errorType: error instanceof Error ? error.name : "unknown" } };
  }
}

/** Offline probes with bounded opt-in fixtures; no live runtime-store or credential selection. */
export async function runSystemMeasurements(options: {
  root: string;
  configuration?: SystemMeasureReport["configuration"];
}): Promise<SystemMeasureReport> {
  const configuration = structuredClone(options.configuration ?? DEFAULT_MEASURE_CONFIGURATION);
  validateMeasureConfiguration(configuration);
  const start = performance.now();
  const before = captureMeasurementIdentity(options.root, "offline-system");
  const execution = systemMeasureExecutionScope(options.root);
  let contract: SystemMeasureContract | null = null;
  try { contract = createSystemMeasureContract(options.root, configuration); }
  catch { /* Missing fixture identity must not discard independent completed probes. */ }
  const probes: MeasureProbe[] = [];
  const capture = async (id: string, run: () => MeasureProbe | Promise<MeasureProbe>) => {
    try { probes.push(await run()); }
    catch (error) {
      probes.push({ id, fixtureDigest: sha256({ suite: SYSTEM_MEASURE_SUITE, id, configuration, seed: createDemoDataset() }),
        status: "UNAVAILABLE", metrics: [], evidence: { error: "Probe could not complete", errorType: error instanceof Error ? error.name : "unknown" } });
    }
  };
  // Loading the corpus is contained too: a missing corpus cannot abort later health evidence.
  let corpusProbes: Array<() => MeasureProbe> | undefined;
  try { corpusProbes = loadCoreLoopCorpora(options.root); } catch { /* captured per required loop below */ }
  for (const [index, id] of ["context.frame", "retrieval.recall", "skills.delivery", "tools.delivery"].entries()) {
    await capture(id, () => {
      if (!corpusProbes) throw new Error("Corpus unavailable");
      return corpusProbes[index]!();
    });
  }
  await capture("advantage.arm-contrast", () => measureAdvantage(options.root));
  await capture("context.corpus-quality", () => measureContextCorpusQuality(options.root));
  await capture("retrieval.source-held-out", () => withSourceHeldOutEligibility(measureSourceHeldOut(options.root), probes.find(probe => probe.id === "context.corpus-quality")));
  await capture("retrieval.sensitivity", () => measureContextSensitivity(options.root));
  await capture("governance.decisions", measureGovernance);
  await capture("receipts.integrity", measureReceiptIntegrity);
  await capture("store.jsonl", () => measureStore("jsonl", configuration));
  await capture("store.sqlite", () => measureStore("sqlite", configuration));
  await capture("context.latency", () => measureContextLatency(configuration));
  await capture("hooks.core-latency", () => measureHooks(options.root, configuration));
  if (configuration.tail) await capture("runtime.cold-tail", () => measureColdTail(options.root, configuration.tail!));
  if (configuration.databaseFixture) await capture("database.execution", () => measureDatabaseExecution(options.root));
  if (configuration.storeLoad) {
    for (const kind of ["jsonl", "sqlite"] as const) {
      await capture(`store.load.${kind}`, () => measureStoreLoad(kind, configuration.storeLoad!, options.root));
    }
  }
  const after = captureMeasurementIdentity(options.root, "offline-system");
  // Admission requires timingClass to equal the lineage environment digest, so reuse it (as the worker does).
  const environment = { node: process.version, platform: process.platform, arch: process.arch, timingClass: after.environmentDigest };
  return attachSystemMeasureLineage({ schemaVersion: SYSTEM_MEASURE_SCHEMA, suiteId: SYSTEM_MEASURE_SUITE, offline: true,
    generatedAt: new Date().toISOString(), durationMs: performance.now() - start,
    code: { commit: after.git.head === "unknown" ? null : after.git.head, dirty: after.git.dirty },
    environment, configuration, probes, health: reportHealth(probes), agentTaskBenefit: "UNKNOWN",
    gaps: systemMeasureGaps(configuration, probes) },
  { contract, before, after, execution });
}

export function systemMeasureExitCode(report: SystemMeasureReport): number {
  if (report.health === "FAIL" || report.comparison?.verdict === "REGRESSED" || report.comparison?.coldTail?.verdict === "REGRESSED") return 1;
  if (report.health === "INCOMPLETE" || report.comparison?.verdict === "INCOMPARABLE" ||
      ["INSUFFICIENT", "INCOMPARABLE"].includes(report.comparison?.coldTail?.verdict ?? "")) return 2;
  return 0;
}
