import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDemoDataset, sha256 } from "@serai/core";
import type { SystemMeasureProbeContract } from "./contract.js";
import { metric, type MeasureMetric, type MeasureProbe, type SystemMeasureReport } from "./report.js";
import { TAIL_CONTEXT_INPUT, TAIL_HOOK_INPUT, TAIL_SCENARIOS, type TailScenario, type TailWorkerResult } from "./tail-fixture.js";
import { compareTailSeries, summarizeTail, TAIL_INFERENCE, type TailSeriesComparison } from "./tail-statistics.js";
import { compareSystemMeasurementLineage } from "./admission.js";

export interface TailConfiguration {
  /** Independent non-overlapping waves per scenario; workers within a wave are correlated. */
  samples: number;
  concurrency: number;
  timeoutMs: number;
  maxDurationMs: number;
}

export const DEFAULT_TAIL_CONFIGURATION: TailConfiguration = {
  samples: 256, concurrency: 1, timeoutMs: 30_000, maxDurationMs: 600_000
};
export const COLD_TAIL_PROBE_ID = "runtime.cold-tail";
const EVIDENCE_VERSION = "serai.cold-tail.v1";
const FAMILY_SIZE = TAIL_SCENARIOS.length * 2;
const OUTPUT_LIMIT = 16 * 1024;

export interface TailChildObservation {
  index: number;
  startOffsetMs: number;
  wallMs: number;
  outcome: "completed" | "operation-error" | "timeout" | "budget-exhausted" | "spawn-error" | "process-error" | "invalid-output";
  exitCode: number | null;
  /** Validated operation report, retained even if the process later times out. */
  result: TailWorkerResult | null;
}

export interface TailWave {
  index: number;
  startOffsetMs: number;
  children: TailChildObservation[];
}

export interface ColdTailEvidence {
  version: typeof EVIDENCE_VERSION;
  configuration: TailConfiguration;
  entry: "built";
  sampleUnit: "non-overlapping-wave-maximum";
  workerEnvironment: { policy: "fixture-home-no-inherited-loader.v1"; tokenizerFastEstimate: boolean };
  scenarios: Array<{ id: TailScenario; waves: TailWave[] }>;
  exhausted: boolean;
  unavailableReason?: "worker-missing" | "root-mismatch";
  boundary: string;
  limits: string[];
}

export interface ColdTailComparison {
  verdict: "REGRESSED" | "NO_SIGNAL" | "INSUFFICIENT" | "INCOMPARABLE";
  inference: typeof TAIL_INFERENCE;
  familySize: number;
  rows: Array<TailSeriesComparison & { id: string }>;
  reasons: string[];
}

export function validateTailConfiguration(value: unknown): asserts value is TailConfiguration {
  if (!record(value) || Object.keys(value).sort().join(",") !== "concurrency,maxDurationMs,samples,timeoutMs") {
    throw new Error("Tail configuration requires samples, concurrency, timeoutMs and maxDurationMs only");
  }
  for (const [key, minimum, maximum] of [
    ["samples", 1, 2048], ["concurrency", 1, 8], ["timeoutMs", 100, 60_000], ["maxDurationMs", 1, 600_000]
  ] as const) {
    if (!Number.isInteger(value[key]) || Number(value[key]) < minimum || Number(value[key]) > maximum) {
      throw new Error(`Tail ${key} must be an integer in ${minimum}..${maximum}`);
    }
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function fixtureDigest(configuration: TailConfiguration): string {
  return sha256({ version: EVIDENCE_VERSION, configuration, entry: "built", seed: createDemoDataset(),
    inputs: [TAIL_CONTEXT_INPUT, TAIL_HOOK_INPUT], sampleUnit: "non-overlapping-wave-maximum" });
}

function descriptors(configuration: TailConfiguration): Array<Omit<MeasureMetric, "value">> {
  return TAIL_SCENARIOS.flatMap(scenario => [
    ...["wall", "operation"].flatMap(kind => [50, 95, 99].map(percentile => {
      const { value: ignored, ...descriptor } = metric(`${scenario}.wave_${kind}_p${percentile}`, 0, "ms", "informational", configuration.samples);
      void ignored; return descriptor;
    })),
    ...["completed_waves", "completed_workers", "timed_out_workers", "failed_workers"].map(id => {
      const { value: ignored, ...descriptor } = metric(`${scenario}.${id}`, 0, "count", "informational", configuration.samples);
      void ignored; return descriptor;
    })
  ]);
}

export function tailProbeContract(configuration: TailConfiguration): SystemMeasureProbeContract {
  validateTailConfiguration(configuration);
  return {
    id: COLD_TAIL_PROBE_ID, estimator: TAIL_INFERENCE.version,
    boundary: "fresh-built-node-core-fixture-wave-maxima; no-installed-launcher-auth-hydration-or-page-cache-flush",
    fixtureDigest: fixtureDigest(configuration), cohort: [...TAIL_SCENARIOS], metrics: descriptors(configuration)
  };
}

function workerResult(value: unknown, scenario: TailScenario): value is TailWorkerResult {
  return record(value) && value.version === "serai.cold-tail-worker.v1" && value.scenario === scenario &&
    Number.isInteger(value.pid) && Number(value.pid) > 0 &&
    ["completed", "operation-error"].includes(String(value.outcome)) && typeof value.functionalOk === "boolean" &&
    (value.operationMs === null || nonnegative(value.operationMs)) &&
    (value.outputBytes === null || nonnegative(value.outputBytes) && Number.isInteger(value.outputBytes)) &&
    [value.cpuUserMs, value.cpuSystemMs, value.maxRssBytes].every(nonnegative) && Number.isInteger(value.maxRssBytes) &&
    (value.outcome !== "completed" || value.operationMs !== null && Number(value.outputBytes) > 0) &&
    (value.outcome !== "operation-error" || value.functionalOk === false);
}

function completeWave(wave: TailWave): boolean {
  return wave.children.length > 0 && wave.children.every(child => child.outcome === "completed" && child.result?.functionalOk === true);
}

function waveSamples(waves: TailWave[], kind: "wall" | "operation"): number[] {
  return waves.filter(completeWave).map(wave => Math.max(...wave.children.map(child => kind === "wall"
    ? child.startOffsetMs - wave.startOffsetMs + child.wallMs : child.result!.operationMs!)));
}

function observedStatus(evidence: ColdTailEvidence): MeasureProbe["status"] {
  const children = evidence.scenarios.flatMap(scenario => scenario.waves.flatMap(wave => wave.children));
  if (children.some(child => child.outcome === "operation-error" || child.result?.functionalOk === false)) return "FAIL";
  if (evidence.exhausted || evidence.scenarios.some(scenario => scenario.waves.length !== evidence.configuration.samples ||
      scenario.waves.some(wave => wave.children.length !== evidence.configuration.concurrency || !completeWave(wave)))) return "UNAVAILABLE";
  return "PASS";
}

function observationMetrics(evidence: ColdTailEvidence): MeasureMetric[] {
  return evidence.scenarios.flatMap(scenario => {
    const children = scenario.waves.flatMap(wave => wave.children);
    const values = new Map<string, number>();
    for (const kind of ["wall", "operation"] as const) {
      const summary = summarizeTail(waveSamples(scenario.waves, kind), FAMILY_SIZE);
      for (const p of [50, 95, 99] as const) {
        const value = summary[`p${p}Ms`];
        if (value !== null) values.set(`${scenario.id}.wave_${kind}_p${p}`, value);
      }
    }
    values.set(`${scenario.id}.completed_waves`, scenario.waves.filter(completeWave).length);
    values.set(`${scenario.id}.completed_workers`, children.filter(child => child.outcome === "completed" && child.result?.functionalOk).length);
    values.set(`${scenario.id}.timed_out_workers`, children.filter(child => ["timeout", "budget-exhausted"].includes(child.outcome)).length);
    values.set(`${scenario.id}.failed_workers`, children.filter(child => !["completed", "timeout", "budget-exhausted"].includes(child.outcome) || child.result?.functionalOk === false).length);
    return descriptors(evidence.configuration).filter(descriptor => values.has(descriptor.id)).map(descriptor => {
      const samples = descriptor.unit === "ms" ? scenario.waves.filter(completeWave).length : Math.max(1, scenario.waves.length);
      return { ...descriptor, samples, value: values.get(descriptor.id)! };
    });
  });
}

/** Replays the raw evidence, including failures. Cached summaries never supply observations. */
export function tailProbeObservationIssues(probe: MeasureProbe, configuration: TailConfiguration): string[] {
  const issues: string[] = [];
  try { validateTailConfiguration(configuration); } catch { return ["TAIL_CONFIGURATION_INVALID"]; }
  const evidence = probe.evidence;
  if (probe.id !== COLD_TAIL_PROBE_ID || probe.fixtureDigest !== fixtureDigest(configuration)) issues.push("TAIL_FIXTURE_MISMATCH");
  if (!record(evidence) || evidence.version !== EVIDENCE_VERSION || !record(evidence.configuration) || sha256(evidence.configuration) !== sha256(configuration) ||
      evidence.entry !== "built" || evidence.sampleUnit !== "non-overlapping-wave-maximum" ||
      !record(evidence.workerEnvironment) || evidence.workerEnvironment.policy !== "fixture-home-no-inherited-loader.v1" ||
      typeof evidence.workerEnvironment.tokenizerFastEstimate !== "boolean" || typeof evidence.exhausted !== "boolean" ||
      !(evidence.unavailableReason === undefined || ["worker-missing", "root-mismatch"].includes(String(evidence.unavailableReason))) ||
      !Array.isArray(evidence.scenarios) || evidence.scenarios.length !== TAIL_SCENARIOS.length ||
      typeof evidence.boundary !== "string" || !Array.isArray(evidence.limits) || !evidence.limits.every(limit => typeof limit === "string")) {
    return [...issues, "TAIL_OBSERVATION_SHAPE_INVALID"];
  }
  for (const [position, scenario] of evidence.scenarios.entries()) {
    if (!record(scenario) || scenario.id !== TAIL_SCENARIOS[position] || !Array.isArray(scenario.waves) || scenario.waves.length > configuration.samples) {
      issues.push("TAIL_OBSERVATION_COHORT_MISMATCH"); continue;
    }
    let lastEnd = 0;
    for (const [index, wave] of scenario.waves.entries()) {
      if (!record(wave) || wave.index !== index || !nonnegative(wave.startOffsetMs) || wave.startOffsetMs < lastEnd ||
          !Array.isArray(wave.children) || wave.children.length !== configuration.concurrency) {
        issues.push("TAIL_OBSERVATION_SHAPE_INVALID"); continue;
      }
      for (const [childIndex, child] of wave.children.entries()) {
        if (!record(child) || child.index !== childIndex || !nonnegative(child.startOffsetMs) || child.startOffsetMs < wave.startOffsetMs ||
            !nonnegative(child.wallMs) || !(child.exitCode === null || Number.isInteger(child.exitCode)) ||
            !["completed", "operation-error", "timeout", "budget-exhausted", "spawn-error", "process-error", "invalid-output"].includes(String(child.outcome)) ||
            (child.result !== null && !workerResult(child.result, scenario.id as TailScenario))) {
          issues.push("TAIL_OBSERVATION_SHAPE_INVALID"); continue;
        }
        lastEnd = Math.max(lastEnd, child.startOffsetMs + child.wallMs);
        if (["completed", "operation-error"].includes(String(child.outcome)) && (!child.result ||
            (child.result as TailWorkerResult).outcome !== child.outcome ||
            child.exitCode !== (child.outcome === "completed" && (child.result as TailWorkerResult).functionalOk ? 0 : 1))) {
          issues.push("TAIL_OBSERVATION_VALUE_MISMATCH");
        }
        if (child.result !== null && nonnegative((child.result as TailWorkerResult).operationMs) && (child.result as TailWorkerResult).operationMs! > child.wallMs) {
          issues.push("TAIL_OBSERVATION_VALUE_MISMATCH");
        }
        if (child.result !== null && !["completed", "operation-error", "process-error", "timeout", "budget-exhausted"].includes(String(child.outcome)) ||
            child.outcome === "timeout" && child.wallMs + 2 < configuration.timeoutMs ||
            child.outcome === "budget-exhausted" && (!evidence.exhausted || child.startOffsetMs + child.wallMs + 2 < configuration.maxDurationMs)) {
          issues.push("TAIL_OBSERVATION_VALUE_MISMATCH");
        }
      }
    }
  }
  if (issues.some(issue => ["TAIL_OBSERVATION_SHAPE_INVALID", "TAIL_OBSERVATION_COHORT_MISMATCH"].includes(issue))) return [...new Set(issues)];
  const typed = evidence as unknown as ColdTailEvidence;
  if (typed.unavailableReason && typed.scenarios.some(scenario => scenario.waves.length !== 0)) issues.push("TAIL_OBSERVATION_VALUE_MISMATCH");
  // A wave from another scenario must not overlap either: the inference unit is a wave,
  // not an arbitrary row relabelled after concurrent execution.
  const waves = typed.scenarios.flatMap(scenario => scenario.waves).sort((a, b) => a.startOffsetMs - b.startOffsetMs);
  for (let index = 1; index < waves.length; index++) {
    const previousEnd = Math.max(...waves[index - 1]!.children.map(child => child.startOffsetMs + child.wallMs));
    if (waves[index]!.startOffsetMs < previousEnd) issues.push("TAIL_WAVES_OVERLAP");
  }
  if (probe.status !== observedStatus(typed)) issues.push("TAIL_PROBE_STATUS_CONTRADICTION");
  if (sha256(probe.metrics) !== sha256(observationMetrics(typed))) issues.push("TAIL_OBSERVATION_VALUE_MISMATCH");
  return [...new Set(issues)];
}

function runChild(options: {
  root: string; worker: string; home: string; scenario: TailScenario;
  index: number; started: number; deadline: number; configuration: TailConfiguration; fastEstimate: boolean;
}): Promise<TailChildObservation> {
  const start = performance.now();
  const startOffsetMs = start - options.started;
  const remaining = options.deadline - start;
  if (remaining <= 0) return Promise.resolve({ index: options.index, startOffsetMs, wallMs: 0, outcome: "budget-exhausted", exitCode: null, result: null });
  return new Promise(resolve => {
    let output = "";
    let outputBytes = 0;
    let outcome: TailChildObservation["outcome"] | undefined;
    const child = spawn(process.execPath, [options.worker, options.scenario], {
      cwd: join(options.root, "packages/bench"), stdio: ["ignore", "pipe", "ignore"],
      env: { HOME: options.home, TMPDIR: options.home, LANG: "C", TZ: "UTC", SERAI_RUNTIME_MODE: "demo",
        ...(options.fastEstimate ? { SERAI_TOKENIZER_FAST_ESTIMATE: "1" } : {}) }
    });
    const timer = setTimeout(() => {
      outcome ??= remaining < options.configuration.timeoutMs ? "budget-exhausted" : "timeout";
      child.kill("SIGKILL");
    }, Math.max(1, Math.min(remaining, options.configuration.timeoutMs)));
    child.stdout!.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > OUTPUT_LIMIT) { outcome = "invalid-output"; child.kill("SIGKILL"); }
      else output += chunk.toString("utf8");
    });
    child.once("error", () => { outcome = "spawn-error"; });
    child.once("close", exitCode => {
      clearTimeout(timer);
      let result: TailWorkerResult | null = null;
      // Process termination and the operation report are independent evidence.
      // A watchdog must not erase a functional failure already written to stdout.
      if (outputBytes <= OUTPUT_LIMIT && outcome !== "spawn-error" && outcome !== "invalid-output") {
        try {
          const parsed: unknown = JSON.parse(output);
          if (workerResult(parsed, options.scenario)) {
            result = parsed;
            outcome ??= exitCode === (parsed.outcome === "completed" && parsed.functionalOk ? 0 : 1) ? parsed.outcome : "process-error";
          } else outcome ??= "invalid-output";
        } catch { outcome ??= exitCode === 0 ? "invalid-output" : "process-error"; }
      }
      outcome ??= exitCode === 0 ? "invalid-output" : "process-error";
      resolve({ index: options.index, startOffsetMs, wallMs: performance.now() - start, outcome, exitCode, result });
    });
  });
}

/** Opt-in cold/burst collector under the existing measure:system report and contract. */
export async function measureColdTail(root: string, configuration: TailConfiguration): Promise<MeasureProbe> {
  validateTailConfiguration(configuration);
  const fastEstimate = process.env.SERAI_TOKENIZER_FAST_ESTIMATE === "1";
  const evidence: ColdTailEvidence = {
    version: EVIDENCE_VERSION, configuration: { ...configuration }, entry: "built", sampleUnit: "non-overlapping-wave-maximum",
    workerEnvironment: { policy: "fixture-home-no-inherited-loader.v1", tokenizerFastEstimate: fastEstimate },
    scenarios: TAIL_SCENARIOS.map(id => ({ id, waves: [] })), exhausted: false,
    boundary: "Fresh built Node process import plus fixed core fixture; operation span separately excludes imports and serialization",
    limits: [
      "OS page cache is not flushed. This is process/module/cache coldness, not a cold disk or installed launcher measurement.",
      "No installed hook authentication, hydration, persistence, remote provider, or host deadline enforcement executes.",
      "The watchdog belongs to this collector; censored and failed waves cannot become successful zero-duration samples.",
      "Inference assumes independent identically distributed waves; environment hashes do not control shared-host load or temporal drift.",
      "Worker CPU and peak RSS are raw per-process observations; overlapping RSS maxima are not aggregate physical memory."
    ]
  };
  const finish = (): MeasureProbe => ({ id: COLD_TAIL_PROBE_ID, fixtureDigest: fixtureDigest(configuration), status: observedStatus(evidence),
    metrics: observationMetrics(evidence), evidence: evidence as unknown as Record<string, unknown> });
  let requestedRoot: string;
  try { requestedRoot = realpathSync(root); }
  catch { evidence.unavailableReason = "root-mismatch"; return finish(); }
  if (requestedRoot !== realpathSync(fileURLToPath(new URL("../../../../", import.meta.url)))) {
    evidence.unavailableReason = "root-mismatch"; return finish();
  }
  // measure:system already prepares both packages. Missing build evidence is not
  // permission to silently switch the measured path to a tsx/source process.
  const worker = join(requestedRoot, "packages/bench/dist/system-measure/tail-worker.js");
  if (!existsSync(worker)) { evidence.unavailableReason = "worker-missing"; return finish(); }
  const home = mkdtempSync(join(tmpdir(), "serai-cold-tail-"));
  const started = performance.now();
  const deadline = started + configuration.maxDurationMs;
  try {
    outer: for (let index = 0; index < configuration.samples; index++) {
      const ordered = index % 2 === 0 ? evidence.scenarios : [...evidence.scenarios].reverse();
      for (const scenario of ordered) {
        if (performance.now() >= deadline) { evidence.exhausted = true; break outer; }
        const startOffsetMs = performance.now() - started;
        const children = await Promise.all(Array.from({ length: configuration.concurrency }, (_, childIndex) => runChild({
          root: requestedRoot, worker, home, scenario: scenario.id, index: childIndex, started, deadline, configuration, fastEstimate
        })));
        scenario.waves.push({ index, startOffsetMs, children });
      }
    }
    if (performance.now() >= deadline && evidence.scenarios.some(scenario => scenario.waves.length !== configuration.samples ||
        scenario.waves.some(wave => wave.children.some(child => child.outcome === "budget-exhausted")))) evidence.exhausted = true;
    return finish();
  } finally { rmSync(home, { recursive: true, force: true }); }
}

/** Separate opt-in inference; the existing numerical comparator and frozen score are unchanged. */
export function compareColdTailMeasurements(before: SystemMeasureReport, after: SystemMeasureReport): ColdTailComparison {
  const result: ColdTailComparison = { verdict: "INCOMPARABLE", inference: TAIL_INFERENCE, familySize: FAMILY_SIZE, rows: [], reasons: [] };
  try {
    if (compareSystemMeasurementLineage(before, after).comparability !== "COMPARABLE") {
      result.reasons.push("Complete comparable system-measurement lineage is required for tail inference"); return result;
    }
  } catch {
    result.reasons.push("Malformed system-measurement lineage or report"); return result;
  }
  const oldConfiguration = (before.configuration as SystemMeasureReport["configuration"] & { tail?: TailConfiguration }).tail;
  const nextConfiguration = (after.configuration as SystemMeasureReport["configuration"] & { tail?: TailConfiguration }).tail;
  const oldProbe = before.probes.find(probe => probe.id === COLD_TAIL_PROBE_ID);
  const nextProbe = after.probes.find(probe => probe.id === COLD_TAIL_PROBE_ID);
  if (!oldConfiguration || !nextConfiguration || !oldProbe || !nextProbe) { result.reasons.push("Cold/tail collection is absent from an artifact"); return result; }
  if (before.environment.timingClass !== after.environment.timingClass) result.reasons.push("Timing environment changed");
  if (sha256(oldConfiguration) !== sha256(nextConfiguration)) result.reasons.push("Cold/tail workload changed");
  if ([oldProbe, nextProbe].some(probe => probe.status !== "PASS")) result.reasons.push("Incomplete, censored or failed waves prevent inference");
  if (tailProbeObservationIssues(oldProbe, oldConfiguration).length || tailProbeObservationIssues(nextProbe, nextConfiguration).length) {
    result.reasons.push("Raw cold/tail evidence does not reproduce its observation contract");
  }
  if (result.reasons.length) return result;
  const old = oldProbe.evidence as unknown as ColdTailEvidence;
  const next = nextProbe.evidence as unknown as ColdTailEvidence;
  if (old.entry !== next.entry || sha256(old.workerEnvironment) !== sha256(next.workerEnvironment)) result.reasons.push("Worker execution mode or environment changed");
  if (result.reasons.length) return result;
  for (const scenario of TAIL_SCENARIOS) {
    for (const kind of ["wall", "operation"] as const) result.rows.push({
      id: `${scenario}.wave_${kind}_p95`,
      ...compareTailSeries(waveSamples(old.scenarios.find(row => row.id === scenario)!.waves, kind),
        waveSamples(next.scenarios.find(row => row.id === scenario)!.waves, kind), FAMILY_SIZE)
    });
  }
  result.verdict = result.rows.some(row => row.verdict === "REGRESSED") ? "REGRESSED"
    : result.rows.some(row => row.verdict === "INSUFFICIENT") ? "INSUFFICIENT" : "NO_SIGNAL";
  result.reasons.push("99% familywise p95 interval rule, conditional on independent stable waves; p99 is descriptive only");
  return result;
}
