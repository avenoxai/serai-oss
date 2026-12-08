import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runAttribution } from "./attribution.js";
import { ATTRIBUTION_LIVE_SOURCE_CONTRACTS, buildLivePaths, captureAttributionWorkloadDigest } from "./attribution-bridge.js";
import { captureMeasurementIdentity, compareMeasurementIdentity, measurementIdentityDigestV2 } from "../measurement-identity.js";
import { isMeasurementDigest, measurementSemanticsDigestV2 } from "./history-contract.js";
import type { AttributionInterpretationInput } from "./attribution-contract.js";
import type { PathInput } from "./attribution-types.js";

/**
 * Dogfood CLI for the delay / cause / performance attribution layer.
 *
 *   tsx src/system-eval/attribution-cli.ts [--root ../..] [--stamp <iso>]
 *        [--cold-start f] [--hook-latency f]   (feed the big-path totals)
 *        [--demo]                              (illustrative hand-estimate)
 *        [--paths flat.json]                   (explicit override)
 *        [--no-persist] [--regression-ms N] [--json]
 *
 * LIVE BY DEFAULT. With no flags, the CLI runs the LIVE BRIDGE (`buildLivePaths`)
 * which feeds the attribution engine REAL probe numbers — the latency
 * micro-bench p50 and the perf collectors' ms_estimate metrics — so the ledger
 * MOVES as the hub gets faster instead of printing a frozen hand-copied total.
 * Pass `--cold-start` / `--hook-latency` to also ingest the external big-path
 * warm-p50 totals (measured total + estimate sub-stage split, honestly marked
 * `[est]`).
 *
 * Precedence (highest → lowest):
 *   --paths <file>   explicit override (raw PathInput[] from a file)
 *   --demo           DEMO_FALLBACK_PATHS — illustrative ONLY, every stage [est]
 *   (default)        the live bridge — real probes
 *
 * The demo profile below is the OLD frozen hand-estimate. It is now opt-in via
 * `--demo` and every stage is tagged `source: "estimate"` so it can never be
 * mistaken for a measurement.
 */

/**
 * Illustrative hand-estimate of the hub's warm timings, decomposed into named
 * causes. Opt-in via `--demo` ONLY. Every stage is `source: "estimate"` — these
 * are NOT measurements, they exist to demonstrate the ledger's shape (the
 * session-start frame-compile path in particular).
 */
export const DEMO_FALLBACK_PATHS: PathInput[] = [
  {
    path: "session-start",
    stages: [
      { stage: "node+core import", cause: "node+@serai/core import floor", ms: 200, source: "estimate" },
      { stage: "hydrate reads", cause: "hydrate reads", ms: 520, source: "estimate" },
      { stage: "session-start frame compile", cause: "frame compile", ms: 210, source: "estimate" },
      { stage: "serialize frame", cause: "serialize 19.8KB", ms: 60, source: "estimate" }
    ]
  },
  {
    path: "hook-warm",
    stages: [
      { stage: "node+core import", cause: "node+@serai/core import floor", ms: 200, source: "estimate" },
      { stage: "hook dispatch", cause: "hook dispatch + decision", ms: 39, source: "estimate" }
    ]
  },
  {
    path: "bundle-frame",
    stages: [
      { stage: "build bundle", cause: "context bundle build", ms: 16, source: "estimate" },
      { stage: "build frame", cause: "frame compile", ms: 7, source: "estimate" },
      { stage: "trim tokenization passes", cause: "trim tokenization passes", ms: 5, source: "estimate" }
    ]
  }
];

interface CliOptions {
  pathsFile?: string;
  demo: boolean;
  coldStartPath?: string;
  hookLatencyPath?: string;
  root: string;
  stamp?: string;
  noPersist: boolean;
  regressionMs?: number;
  json: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { root: process.cwd(), demo: false, noPersist: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === "--no-persist") opts.noPersist = true;
    else if (arg === "--demo") opts.demo = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--paths") { opts.pathsFile = argv[i + 1]; i += 1; }
    else if (arg.startsWith("--paths=")) opts.pathsFile = arg.slice("--paths=".length);
    else if (arg === "--cold-start") { opts.coldStartPath = argv[i + 1]; i += 1; }
    else if (arg.startsWith("--cold-start=")) opts.coldStartPath = arg.slice("--cold-start=".length);
    else if (arg === "--hook-latency") { opts.hookLatencyPath = argv[i + 1]; i += 1; }
    else if (arg.startsWith("--hook-latency=")) opts.hookLatencyPath = arg.slice("--hook-latency=".length);
    else if (arg === "--root") { opts.root = argv[i + 1] ?? opts.root; i += 1; }
    else if (arg.startsWith("--root=")) opts.root = arg.slice("--root=".length);
    else if (arg === "--stamp") { opts.stamp = argv[i + 1]; i += 1; }
    else if (arg.startsWith("--stamp=")) opts.stamp = arg.slice("--stamp=".length);
    else if (arg === "--regression-ms") { opts.regressionMs = Number(argv[i + 1]); i += 1; }
    else if (arg.startsWith("--regression-ms=")) opts.regressionMs = Number(arg.slice("--regression-ms=".length));
  }
  return opts;
}

function loadPaths(file: string): PathInput[] {
  const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (!Array.isArray(raw)) throw new Error("--paths file must be a JSON array of { path, stages }");
  return raw as PathInput[];
}

/**
 * Resolve the PathInput[] for this run per the documented precedence:
 *   --paths > --demo > live bridge (default).
 */
function resolvePaths(opts: CliOptions, root: string): PathInput[] {
  if (opts.pathsFile) return loadPaths(resolve(opts.pathsFile));
  if (opts.demo) return DEMO_FALLBACK_PATHS;
  return buildLivePaths({
    root,
    ...(opts.coldStartPath ? { coldStartPath: resolve(opts.coldStartPath) } : {}),
    ...(opts.hookLatencyPath ? { hookLatencyPath: resolve(opts.hookLatencyPath) } : {})
  }).paths;
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  const root = resolve(opts.root);
  const identityBefore = captureMeasurementIdentity(root, "system-eval");
  const workload = !opts.pathsFile && !opts.demo ? captureAttributionWorkloadDigest(root) : null;
  const paths = resolvePaths(opts, root);
  const identityAfter = captureMeasurementIdentity(root, "system-eval");
  const inputStability = compareMeasurementIdentity(identityBefore, identityAfter);
  const inputMode = opts.pathsFile ? "explicit" : opts.demo ? "demo" : "live";
  // Legacy external timing reports carry no shared cohort contract here. Their current
  // values remain useful, but this standalone path cannot establish historical continuity.
  const externalTiming = inputMode === "live" && Boolean(opts.coldStartPath || opts.hookLatencyPath);
  const interpretation: AttributionInterpretationInput = {
    inputMode,
    workloadDigest: inputMode === "demo" ? measurementSemanticsDigestV2(DEMO_FALLBACK_PATHS)
      : inputMode === "live" && !externalTiming && inputStability.stable && workload?.digest && isMeasurementDigest(identityAfter.dependencyDigest)
        ? measurementSemanticsDigestV2({ recipe: workload.digest, dependencyDigest: identityAfter.dependencyDigest }) : null,
    environmentDigest: identityBefore.environmentDigest,
    codeIdentityDigest: inputStability.stable ? measurementIdentityDigestV2(identityBefore) : null,
    sourceContracts: inputMode === "demo" ? { demo: "illustrative-hand-estimate.v1" }
      : inputMode === "live" && !externalTiming ? ATTRIBUTION_LIVE_SOURCE_CONTRACTS : {}
  };
  // The stamp is the ONLY wall-clock read, and it lives OUTSIDE the scored logic
  // (the pure builder/comparator receive it as an argument).
  const stamp = opts.stamp ?? new Date().toISOString();
  const result = runAttribution({
    paths,
    capturedAt: stamp,
    root,
    noPersist: opts.noPersist,
    interpretation,
    ...(opts.regressionMs !== undefined && Number.isFinite(opts.regressionMs) ? { regressionMs: opts.regressionMs } : {})
  });

  if (opts.json) {
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({
      ledger: result.ledger,
      comparison: result.comparison,
      historyPath: result.historyPath,
      inputIdentity: identityBefore,
      inputIdentityAfter: identityAfter,
      inputStability
    }, null, 2));
  } else {
    // eslint-disable-next-line no-console
    console.log(result.report);
    if (result.historyPath) {
      // eslint-disable-next-line no-console
      console.log(`(persisted ${result.historyPath})`);
    }
  }
}

const invokedPath = process.argv[1] ?? "";
if (invokedPath.endsWith("attribution-cli.ts") || invokedPath.endsWith("attribution-cli.js")) {
  main();
}
