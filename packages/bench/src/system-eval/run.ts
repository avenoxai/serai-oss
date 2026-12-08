import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { measureTokenMicroBench } from "../micro/token.js";
import { measureLatencyMicroBench } from "../micro/latency.js";
import { MICRO_TASK_SET, microDataset } from "../micro/tasks.js";
import { MICRO_FROZEN_NOW, withFrozenClock } from "../micro/clock.js";
import { captureMeasurementIdentity, compareMeasurementIdentity, hashMeasurementFiles, measurementIdentityDigestV2 } from "../measurement-identity.js";
import { computeSystemEval, type SystemEvalMeasurement } from "./score.js";
import { FRONTEND_FULL_GATE_MEASUREMENT_KEYS } from "./measurements-map.js";
import { SYSTEM_EVAL_SOURCE_CONTRACTS } from "./admission.js";
import { createSystemEvalInterpretation, isMeasurementDigest, normalizeSystemEvalMeasurement } from "./history-contract.js";
import { captureTokenizerInterpretation } from "./tokenizer-interpretation.js";
import { SYSTEM_EVAL_MEANING_FILES } from "./measurement-meaning.js";

/**
 * SystemEval inner-loop runner — the fast fitness probe for the optimization
 * ratchet. Runs the deterministic token micro-bench (always) and, on request,
 * the latency micro-bench, merges any externally-measured truth axes (L2 / web /
 * CLI passed via --measurements <file.json>), computes the composite + floor
 * verdict, and prints JSON.
 *
 *   tsx src/system-eval/run.ts [--latency] [--measurements path.json] [--pretty]
 *
 * Usage in the ratchet: capture before a change, apply the change, capture
 * after; use the diagnostic score to steer. Acceptance requires the separate
 * measure-all release admission contract, even when all raw numbers are present.
 */

interface RunOptions {
  latency: boolean;
  measurementsPath?: string;
  pretty: boolean;
}

function parseArgs(argv: string[]): RunOptions {
  const opts: RunOptions = { latency: false, pretty: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === "--latency") opts.latency = true;
    else if (arg === "--pretty") opts.pretty = true;
    else if (arg === "--measurements") {
      opts.measurementsPath = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--measurements=")) {
      opts.measurementsPath = arg.slice("--measurements=".length);
    }
  }
  return opts;
}

export interface SystemEvalRunOutput {
  schemaVersion: "serai.system-eval-steering.v1";
  capturedAt: string | null;
  measurement: SystemEvalMeasurement;
  token: ReturnType<typeof measureTokenMicroBench>;
  latency: ReturnType<typeof measureLatencyMicroBench> | null;
  eval: ReturnType<typeof computeSystemEval>;
  interpretation: ReturnType<typeof createSystemEvalInterpretation>;
  inputConflicts: string[];
  certification: { mode: "steering"; commitReady: false; releaseEligible: false; reasons: string[] };
}

export function runSystemEval(options: RunOptions): SystemEvalRunOutput {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const before = captureMeasurementIdentity(root, "offline-system");
  const harness = hashMeasurementFiles(root, SYSTEM_EVAL_MEANING_FILES);
  const token = measureTokenMicroBench();
  const latency = options.latency ? measureLatencyMicroBench() : null;

  let external: SystemEvalMeasurement = {};
  if (options.measurementsPath) {
    external = normalizeSystemEvalMeasurement(JSON.parse(readFileSync(options.measurementsPath, "utf8")) as SystemEvalMeasurement);
    for (const key of FRONTEND_FULL_GATE_MEASUREMENT_KEYS) {
      delete external[key];
    }
  }

  const observed: SystemEvalMeasurement = {
    token_micro_mean: token.meanTokens,
    token_micro_median: token.medianTokens,
    token_micro_survived: token.allSurvived,
    ...(latency ? { latency_micro_p50: latency.p50Ms } : {})
  };
  const inputConflicts = Object.keys(observed).filter((key) => key in external && external[key] !== observed[key]);
  const measurement = normalizeSystemEvalMeasurement({ ...external, ...observed });
  const after = captureMeasurementIdentity(root, "offline-system");
  const stability = compareMeasurementIdentity(before, after);

  return {
    schemaVersion: "serai.system-eval-steering.v1",
    capturedAt: null, // stamped by the caller (Date is frozen inside the micro-bench)
    measurement,
    token,
    latency,
    eval: computeSystemEval(measurement),
    interpretation: createSystemEvalInterpretation(measurement, {
      workloadDigest: !options.measurementsPath && stability.stable && harness.digest && isMeasurementDigest(after.dependencyDigest)
        ? measurementIdentityDigestV2({
            harness: harness.digest, tasks: MICRO_TASK_SET,
            dataset: withFrozenClock(MICRO_FROZEN_NOW, () => microDataset()),
            dependencyDigest: after.dependencyDigest, tokenizer: captureTokenizerInterpretation()
          }) : null,
      environmentDigest: after.environmentDigest,
      codeIdentityDigest: stability.stable && !options.measurementsPath ? measurementIdentityDigestV2(after) : null,
      sourceContracts: { micro: SYSTEM_EVAL_SOURCE_CONTRACTS.micro, ...(latency ? { latency: SYSTEM_EVAL_SOURCE_CONTRACTS.latency } : {}), ...(options.measurementsPath ? { manual: "raw-values.uncertified.v1" } : {}) }
    }),
    inputConflicts,
    certification: {
      mode: "steering", commitReady: false, releaseEligible: false,
      reasons: ["eval:probe is partial steering; release claims require measure-all source admission", ...stability.reasons, ...inputConflicts.map((key) => `Raw input cannot replace observed ${key}`)]
    }
  };
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const out = runSystemEval(options);
  const summary = {
    schemaVersion: out.schemaVersion,
    score: null,
    diagnosticScore: Number(out.eval.score.toFixed(5)),
    floorsOk: out.eval.floorsOk,
    commitReady: false,
    certification: out.certification,
    interpretation: out.interpretation,
    measurement: out.measurement,
    inputConflicts: out.inputConflicts,
    floorViolations: out.eval.floorViolations,
    worstAxis: out.eval.worstAxisKey,
    worstAxisProgress: out.eval.worstAxisProgress === null ? null : Number(out.eval.worstAxisProgress.toFixed(4)),
    presentAxisCount: out.eval.presentAxisCount,
    tokenMicro: { mean: Math.round(out.token.meanTokens), median: Math.round(out.token.medianTokens), survived: out.token.allSurvived },
    ...(out.latency ? { latencyMicro: { p50Ms: Number(out.latency.p50Ms.toFixed(3)) } } : {}),
    axes: out.eval.axes
      .filter((a) => a.present)
      .map((a) => ({ key: a.key, value: a.value, progress: a.progress === null ? null : Number(a.progress.toFixed(4)) })),
    missingAxes: out.eval.missingAxes,
    missingFloors: out.eval.missingFloors
  };
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(summary, null, options.pretty ? 2 : 0));
}

// Run when invoked directly (tsx/node), not when imported.
const invokedPath = process.argv[1] ?? "";
if (invokedPath.endsWith("run.ts") || invokedPath.endsWith("run.js")) {
  main();
}
