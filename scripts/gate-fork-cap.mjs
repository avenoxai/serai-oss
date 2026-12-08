// The ONE definition of the gate's vitest fork cap.
//
// It lives in its own module because both gate runners need it and neither should import the
// other: `scripts/verify-fast.mjs` pulls in TypeScript and the test-registration graph, and
// `scripts/quality-lib.mjs` is imported by every quality script — making quality-lib depend on
// verify-fast would drag that whole cost into `quality-fast.mjs`, `db-quality-ratchet.mjs` and
// friends. `verify-fast.mjs` re-exports `fullTierForkCap`/`describeForkCap` so the existing
// export names keep working.
//
// Why a cap at all: the FULL gate runs `pnpm test`, which fans every workspace suite out over
// vitest's DEFAULT fork count. On the 10-core operator machine that is ~2777 s at load average
// ~150, under which the web suite's 5 s test timeouts and the CLI suite's 25 s spawn timeouts go
// red although every file passes alone — which is what taught everyone to push with --no-verify.
import { availableParallelism } from "node:os";

// Both gates announce the cap, so every line this module produces is prefixed with the gate that is
// actually running. `verify:full` (scripts/quality-full.mjs) is the cap's unlabelled caller and
// therefore the default; `verify:fast` names itself. A label that is not a plain `verify:<tier>`
// word is a programming error, not something to print.
export const FORK_CAP_DEFAULT_GATE = "verify:full";

function gateLabel(gate) {
  if (typeof gate !== "string" || !/^verify:[a-z]+$/u.test(gate)) {
    throw new TypeError(`fork cap gate label must look like "verify:<tier>", got ${JSON.stringify(gate) ?? String(gate)}`);
  }
  return gate;
}

export function fullTierForkCap(env = process.env, parallelism = availableParallelism(), gate = FORK_CAP_DEFAULT_GATE) {
  const label = gateLabel(gate);
  const cores = Number.isInteger(parallelism) && parallelism > 0 ? parallelism : 1;
  const computed = Math.max(2, Math.floor(cores / 3));
  const warnings = [];
  const explicit = key => {
    const raw = env?.[key];
    if (raw === undefined || raw === null || String(raw).trim() === "") return null;
    const text = String(raw).trim();
    if (!/^\d+$/u.test(text) || Number(text) < 1) {
      warnings.push(`${label}: ignoring ${key}=${text} (not a positive integer)`);
      return null;
    }
    return Number(text);
  };
  const explicitMax = explicit("VITEST_MAX_FORKS");
  const explicitMin = explicit("VITEST_MIN_FORKS");
  const maxForks = explicitMax ?? computed;
  let minForks = explicitMin ?? 1;
  if (minForks > maxForks) {
    warnings.push(`${label}: VITEST_MIN_FORKS=${minForks} exceeds the effective VITEST_MAX_FORKS=${maxForks}; using ${maxForks}`);
    minForks = maxForks;
  }
  return {
    maxForks, minForks, computed, cores,
    source: explicitMax === null ? "computed" : "environment",
    warnings,
    env: { VITEST_MAX_FORKS: String(maxForks), VITEST_MIN_FORKS: String(minForks) },
  };
}

export function describeForkCap(cap, gate = FORK_CAP_DEFAULT_GATE) {
  return `${gateLabel(gate)}: FULL vitest forks VITEST_MAX_FORKS=${cap.maxForks} VITEST_MIN_FORKS=${cap.minForks} (${
    cap.source === "environment" ? "from the environment" : `computed from ${cap.cores} available cores; export VITEST_MAX_FORKS to override`})`;
}
