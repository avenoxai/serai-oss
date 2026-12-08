import { PERF_TIMING_REQUIRED_LANES, readPerfTimingStatus } from "./timing-status.js";

/**
 * `pnpm --filter @serai/bench perf:timing-status --result <path> [--lanes a,b]`
 *
 * The consumer side of W-36-23: a one-command check that a wall-clock timing run actually
 * produced complete evidence. Exit codes mirror the perf gate's own vocabulary — 0 for VALID,
 * 2 for INVALID — so a required job can call this and cannot be green without the artifact.
 *
 * Kept in its own file so `timing-status.ts` stays import-side-effect free: a module that both
 * exports a pure reader and inspects `process.argv` at import time is a module you cannot safely
 * re-export from a barrel.
 */
export function runPerfTimingStatusCli(argv = process.argv.slice(2)): number {
  let resultPath: string | undefined;
  let lanes: string[] | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--result") {
      // A following flag is NOT a value: `--result --lanes x` must fail loudly rather than
      // silently point the reader at a path named "--lanes" and report a confusing absence.
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) throw new Error("--result requires a path");
      resultPath = next;
      i += 1;
      continue;
    }
    if (arg === "--lanes") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) throw new Error("--lanes requires a value");
      i += 1;
      lanes = next
        .split(",")
        .map((lane) => lane.trim())
        .filter((lane) => lane.length > 0);
      continue;
    }
    throw new Error(`unexpected argument ${arg}`);
  }

  if (!resultPath) throw new Error("missing --result");

  const status = readPerfTimingStatus({
    path: resultPath,
    requiredLanes: lanes ?? PERF_TIMING_REQUIRED_LANES
  });
  process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
  return status.status === "VALID" ? 0 : 2;
}

const invokedPath = process.argv[1] ?? "";
if (invokedPath.endsWith("timing-status-cli.ts") || invokedPath.endsWith("timing-status-cli.js")) {
  try {
    process.exitCode = runPerfTimingStatusCli();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
