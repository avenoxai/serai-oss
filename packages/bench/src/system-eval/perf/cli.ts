import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { comparePerfCaptures } from "./compare.js";
import { createPerfCapture, readPerfCapture } from "./capture.js";
import { readPerfGoal, verifyProtectedArtifacts } from "./goal.js";
import { PERF_WEB_METRIC_KEY } from "./types.js";
import type { PerfCollectorEvidence, PerfMetricProvenance, PerfQualityEvidence } from "./types.js";
import type { PerfReleaseCertificationContext } from "./certification.js";

type Command = "capture" | "compare" | "gate" | "protect";

type Args = { command: Command; values: Record<string, string | boolean> };

function parseArgs(argv: string[]): Args {
  const command = argv[0] as Command | undefined;
  if (!command || !["capture", "compare", "gate", "protect"].includes(command)) {
    throw new Error("expected command: capture | compare | gate | protect");
  }
  const values: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (!arg?.startsWith("--")) throw new Error(`unexpected argument ${arg}`);
    const key = arg.slice(2);
    if (key.includes("=")) {
      const name = key.split("=")[0];
      throw new Error(["require-release", "database-fixture"].includes(name!)
        ? `use --${name} without a value`
        : `use --${name} <value>`);
    }
    const next = argv[i + 1];
    if (["require-release", "database-fixture"].includes(key) && next !== undefined && !next.startsWith("--")) {
      throw new Error(`--${key} takes no value`);
    }
    if (!next || next.startsWith("--")) {
      values[key] = true;
    } else {
      values[key] = next;
      i += 1;
    }
  }
  return { command, values };
}

function stringArg(args: Args, key: string, required = true): string | undefined {
  const value = args.values[key];
  if (typeof value === "string" && value.length > 0) return value;
  if (required) throw new Error(`missing --${key}`);
  return undefined;
}

function writeJson(path: string | undefined, value: unknown) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (!path) {
    process.stdout.write(text);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function readEvidence(path: string | undefined): {
  metrics?: Record<string, number>;
  /** Supplied metrics are recorded as structural unless the file declares otherwise. */
  metricProvenance?: Record<string, PerfMetricProvenance>;
  /** Live per-trace store-read count from a hydration measurement run (W-36-4). */
  measuredReadCount?: number;
  quality?: Partial<PerfQualityEvidence>;
  collectors?: Record<string, PerfCollectorEvidence>;
  artifactPaths?: string[];
} {
  if (!path) return {};
  return JSON.parse(readFileSync(path, "utf8"));
}

function releaseCertificationContext(args: Args): PerfReleaseCertificationContext | undefined {
  const harnessRoot = stringArg(args, "harness-root", false);
  const baselineRoot = stringArg(args, "baseline-root", false);
  const candidateRoot = stringArg(args, "candidate-root", false);
  const baselineReportPath = stringArg(args, "baseline-web-budget", false);
  const candidateReportPath = stringArg(args, "candidate-web-budget", false);
  if (!harnessRoot || !baselineRoot || !candidateRoot || !baselineReportPath || !candidateReportPath) return undefined;
  return {
    harnessRoot,
    baseline: { root: baselineRoot, reportPath: baselineReportPath },
    candidate: { root: candidateRoot, reportPath: candidateReportPath }
  };
}

export function runPerfCli(argv = process.argv.slice(2)): number {
  const args = parseArgs(argv);
  if (args.command === "protect") {
    const goal = readPerfGoal(stringArg(args, "goal")!);
    const missing = verifyProtectedArtifacts(goal, stringArg(args, "root", false) ?? process.cwd());
    writeJson(stringArg(args, "out", false), { ok: missing.length === 0, missing });
    return missing.length === 0 ? 0 : 2;
  }

  if (args.command === "capture") {
    const goal = readPerfGoal(stringArg(args, "goal")!);
    const evidence = readEvidence(stringArg(args, "measurements", false));
    const webBudgetPath = stringArg(args, "web-budget", false);
    const capture = createPerfCapture({
      goal,
      ref: stringArg(args, "ref", false) ?? "working-tree",
      profile: stringArg(args, "profile", false) ?? goal.profiles[0] ?? "fast",
      root: stringArg(args, "root", false) ?? process.cwd(),
      databaseFixture: args.values["database-fixture"] === true,
      metrics: evidence.metrics,
      metricProvenance: evidence.metricProvenance,
      measuredReadCount: evidence.measuredReadCount,
      quality: evidence.quality,
      collectors: evidence.collectors,
      artifactPaths: evidence.artifactPaths,
      ...(webBudgetPath ? { webBudgetReport: { path: resolve(webBudgetPath) } } : {})
    });
    writeJson(stringArg(args, "out", false), capture);
    const webMetricRejected = capture.rejectedMetricOverrides?.some((item) => item.key === PERF_WEB_METRIC_KEY) === true &&
      !capture.metricEvidence?.[PERF_WEB_METRIC_KEY];
    const databaseStatus = capture.collectors["database-execution"]?.status;
    return databaseStatus === "failed" ? 1 : webMetricRejected || (args.values["database-fixture"] === true && databaseStatus !== "ok") ? 2 : 0;
  }

  const goal = readPerfGoal(stringArg(args, "goal")!);
  const baselinePath = stringArg(args, "baseline", args.command === "compare");
  const candidatePath = stringArg(args, "candidate", args.command === "compare");
  if (!baselinePath || !candidatePath) {
    // Thread root through both placeholder captures (mirror the capture verb above) so
    // collectors resolve fixtures against the real repo root instead of doubling the
    // packages/bench-relative path under process.cwd() and throwing ENOENT.
    const root = stringArg(args, "root", false) ?? process.cwd();
    const placeholder = createPerfCapture({ goal, ref: stringArg(args, "baseline-ref", false) ?? "baseline", profile: goal.profiles[0] ?? "fast", root });
    const candidate = createPerfCapture({ goal, ref: stringArg(args, "candidate-ref", false) ?? "candidate", profile: goal.profiles[0] ?? "fast", root });
    const verdict = comparePerfCaptures(goal, placeholder, candidate, releaseCertificationContext(args));
    writeJson(stringArg(args, "out", false), verdict);
    return 2;
  }
  const verdict = comparePerfCaptures(
    goal,
    readPerfCapture(baselinePath),
    readPerfCapture(candidatePath),
    releaseCertificationContext(args)
  );
  writeJson(stringArg(args, "out", false), verdict);
  if (verdict.verdict !== "ACCEPT") return verdict.verdict === "REJECT" ? 1 : 2;
  // A debt-paying ACCEPT is progress. Release invocations must also meet the ceiling.
  const requireRelease = args.command === "gate" || args.values["require-release"] === true;
  return requireRelease && !verdict.releaseQualified ? 3 : 0;
}

const invokedPath = process.argv[1] ?? "";
if (invokedPath.endsWith("cli.ts") || invokedPath.endsWith("cli.js")) {
  try {
    process.exitCode = runPerfCli();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
