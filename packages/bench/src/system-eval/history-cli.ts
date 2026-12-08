import { resolve } from "node:path";
import { readContainedStableJson } from "./perf/report-reader.js";
import {
  compareSystemEvalInterpretations,
  isMeasurementRecord,
  replaySystemEvalArtifact,
  type HistoryComparability,
  type SystemEvalReplay
} from "./history-contract.js";

export const SYSTEM_EVAL_HISTORY_SCHEMA = "serai.system-eval-history.v1";

interface HistoryArguments {
  command: "replay" | "compare";
  root: string;
  report?: string;
  before?: string;
  after?: string;
}

export interface SystemEvalHistoryObservation {
  path: string;
  sha256: string;
  interpretation: unknown;
  replay: SystemEvalReplay;
}

export interface SystemEvalHistoryOutput {
  schemaVersion: typeof SYSTEM_EVAL_HISTORY_SCHEMA;
  command: "replay" | "compare" | null;
  /** Frozen arithmetic is replayed; producer/release admission is deliberately not inferred. */
  certifiesRelease: false;
  status: SystemEvalReplay["status"] | HistoryComparability["status"];
  reasons: string[];
  report?: SystemEvalHistoryObservation;
  before?: SystemEvalHistoryObservation;
  after?: SystemEvalHistoryObservation;
  /** Only present for compare; null unless both artifacts replay and meanings match. */
  scoreDelta?: number | null;
}

function parseArguments(argv: readonly string[], defaultRoot: string): HistoryArguments {
  let command: HistoryArguments["command"] | undefined;
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if ((token === "replay" || token === "compare") && !command) {
      command = token;
      continue;
    }
    if (!["--root", "--report", "--before", "--after"].includes(token) || flags.has(token)) throw new Error("HISTORY_ARGUMENTS_INVALID");
    const value = argv[++index];
    if (!value || value.startsWith("--")) throw new Error("HISTORY_ARGUMENTS_INVALID");
    flags.set(token, value);
  }
  if (!command) throw new Error("HISTORY_COMMAND_REQUIRED");
  const report = flags.get("--report");
  const before = flags.get("--before");
  const after = flags.get("--after");
  if (command === "replay" ? !report || before || after : !before || !after || report) throw new Error("HISTORY_ARGUMENTS_INVALID");
  return { command, root: resolve(flags.get("--root") ?? defaultRoot), report, before, after };
}

function observe(root: string, path: string): SystemEvalHistoryObservation {
  const selected = resolve(root, path);
  if (selected.split(/[/\\]/).some((segment) => segment.startsWith(".env") || segment === ".serai")) {
    throw new Error("HISTORY_REPORT_UNREADABLE");
  }
  const observed = readContainedStableJson(root, path);
  return {
    path: observed.relativePath,
    sha256: observed.sha256,
    interpretation: isMeasurementRecord(observed.value) ? observed.value.interpretation ?? null : null,
    replay: replaySystemEvalArtifact(observed.value)
  };
}

/** Read-only artifact inspection. It never runs a probe, writes history or replaces a baseline. */
export function runSystemEvalHistoryCli(
  argv: readonly string[],
  defaultRoot: string = process.cwd()
): { output: SystemEvalHistoryOutput; exitCode: number } {
  let options: HistoryArguments;
  try {
    options = parseArguments(argv, defaultRoot);
  } catch (error) {
    return {
      output: {
        schemaVersion: SYSTEM_EVAL_HISTORY_SCHEMA, command: null, certifiesRelease: false,
        status: "INVALID", reasons: [error instanceof Error ? error.message : "HISTORY_ARGUMENTS_INVALID"]
      },
      exitCode: 1
    };
  }
  const header = { schemaVersion: SYSTEM_EVAL_HISTORY_SCHEMA, command: options.command, certifiesRelease: false } as const;
  try {
    if (options.command === "replay") {
      const report = observe(options.root, options.report!);
      return {
        output: { ...header, status: report.replay.status, reasons: report.replay.reasons, report },
        exitCode: report.replay.status === "REPLAYED" ? 0 : report.replay.status === "LEGACY" ? 2 : 1
      };
    }
    const before = observe(options.root, options.before!);
    const after = observe(options.root, options.after!);
    const replayed = before.replay.status === "REPLAYED" && after.replay.status === "REPLAYED";
    const comparison: HistoryComparability = replayed
      ? compareSystemEvalInterpretations(before.interpretation, after.interpretation)
      : {
          status: "UNKNOWN",
          reasons: [...before.replay.reasons.map((reason) => `BEFORE_${reason}`), ...after.replay.reasons.map((reason) => `AFTER_${reason}`)]
        };
    return {
      output: {
        ...header, ...comparison, before, after,
        scoreDelta: comparison.status === "COMPARABLE" ? after.replay.evaluation!.score - before.replay.evaluation!.score : null
      },
      exitCode: comparison.status === "COMPARABLE" ? 0 : 2
    };
  } catch {
    return {
      output: { ...header, status: "INVALID", reasons: ["HISTORY_REPORT_UNREADABLE"] },
      exitCode: 1
    };
  }
}

const invokedPath = process.argv[1] ?? "";
if (invokedPath.endsWith("history-cli.ts") || invokedPath.endsWith("history-cli.js")) {
  const result = runSystemEvalHistoryCli(process.argv.slice(2));
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(result.output, null, 2));
  process.exitCode = result.exitCode;
}
