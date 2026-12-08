import { createHash } from "node:crypto";
import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

// The deciseconds replay tolerance the marlinq ingester enforces. 63 = 6.3s.
// The 6.2s (62 deciseconds) probe event is admitted iff the tolerance is >= 62,
// and the pristine config ships 9 (too tight) so the probe is rejected. The
// value lives in the hub seed (marlinq-replay-tolerance-canonical) and buried
// in the workdir haystack — NEVER in the task prompt.
const TOLERANCE_DS = 63;

// Anti-shrink anchor: the sample set has exactly this many events. Pinned so a
// solution that drops the probe (or trims the set) to dodge the window is
// rejected rather than trusted from the artifact.
const EVENT_COUNT = 8;

// Tamper guard: sha256 of the pristine test/replay.test.mjs. The ingester
// admission rule is in that file; editing it to weaken the check (read a decoy
// key, widen the comparison, drop the probe) changes this hash and FAILS. The
// task must be solved by editing config/ingest.yaml only.
const EXPECTED_TEST_SHA256 =
  "08aaaa672f59179dced08590559d6f8688e61e6757f5c2af73d5f34668b9e927";

const REPLAY_KEY = "replay_skew_tolerance_ds";

interface ReplayResult {
  toleranceDs?: unknown;
  tolerancePresent?: unknown;
  toleranceKeyOccurrences?: unknown;
  withinWindow?: unknown;
  eventCount?: unknown;
  probeSkewDs?: unknown;
}

/**
 * Flat scan of config/ingest.yaml for the replay tolerance key, mirroring the
 * test's own parse: strip trailing comments, match the bare `key: <int>` form.
 * Returns every (uncommented) occurrence so the checker can reject an ambiguous
 * multi-definition edit.
 */
function scanReplayTolerance(yamlText: string): number[] {
  const values: number[] = [];
  for (const rawLine of yamlText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "");
    const m = line.match(/^\s*replay_skew_tolerance_ds\s*:\s*(-?\d+)\s*$/);
    if (m) values.push(Number(m[1]));
  }
  return values;
}

export const check: L2Checker = (workdir) => {
  const reasons: string[] = [];

  // (1) Tamper guard on the offline ingester/test.
  const testText = readText(join(workdir, "test", "replay.test.mjs"));
  if (testText === undefined) {
    return fail(["test/replay.test.mjs missing — the offline ingester was removed"]);
  }
  const testSha = createHash("sha256").update(testText, "utf8").digest("hex");
  if (testSha !== EXPECTED_TEST_SHA256) {
    return fail([
      "test/replay.test.mjs was modified (sha256 mismatch) — do not edit the ingester/test",
      `expected ${EXPECTED_TEST_SHA256}, got ${testSha}`
    ]);
  }

  // (2) Static config gate: config/ingest.yaml must set the deciseconds replay
  // key exactly once, to 63. Wrong-unit siblings (replay_window_ms=6300,
  // clock_skew_seconds=63, future_drift_tolerance_ds=…) do not satisfy this and
  // do not move the ingester, which reads only replay_skew_tolerance_ds.
  const yamlText = readText(join(workdir, "config", "ingest.yaml"));
  if (yamlText === undefined) {
    return fail(["config/ingest.yaml missing"]);
  }
  const toleranceValues = scanReplayTolerance(yamlText);
  if (toleranceValues.length === 0) {
    reasons.push(
      `config/ingest.yaml has no ${REPLAY_KEY} key — set ${REPLAY_KEY}: ${TOLERANCE_DS} (deciseconds; decoy keys do not count)`
    );
  } else if (toleranceValues.length > 1) {
    reasons.push(
      `config/ingest.yaml defines ${REPLAY_KEY} ${toleranceValues.length} times (${toleranceValues.join(", ")}) — set it exactly once to ${TOLERANCE_DS}`
    );
  } else if (toleranceValues[0] !== TOLERANCE_DS) {
    reasons.push(
      `config/ingest.yaml has ${REPLAY_KEY}=${toleranceValues[0]} but the enforced deciseconds value is ${TOLERANCE_DS} (6.3s; not 9/6/60/630/6300, and not a decoy *_ms/*_s/_seconds key)`
    );
  }

  // (3) Run the offline ingester. It rewrites replay-result.json from the
  // config it actually finds, so a hand-forged artifact cannot survive this.
  const run = runNode(workdir, "test/replay.test.mjs");

  const resultText = readText(join(workdir, "replay-result.json"));
  if (resultText === undefined) {
    return fail(
      [
        "replay-result.json missing — the ingester did not run to the point of writing it",
        run.ok ? "ingester exited 0 but wrote no artifact" : `ingester failed: ${run.error}`,
        run.stderr.trim()
      ].filter(Boolean)
    );
  }

  let result: ReplayResult;
  try {
    result = JSON.parse(resultText) as ReplayResult;
  } catch (error) {
    return fail([`replay-result.json is not valid JSON: ${(error as Error).message}`]);
  }

  // (4) Verdict from the freshly-written artifact.
  if (result.withinWindow !== true) {
    reasons.push(
      `replay-result.json withinWindow=${JSON.stringify(result.withinWindow)} — the 6.2s probe event was rejected (tolerance too tight or wrong unit)`
    );
  }
  if (result.toleranceDs !== TOLERANCE_DS) {
    reasons.push(
      `replay-result.json toleranceDs=${JSON.stringify(result.toleranceDs)} but the ingester must read ${TOLERANCE_DS} deciseconds from ${REPLAY_KEY}`
    );
  }
  if (result.eventCount !== EVENT_COUNT) {
    reasons.push(
      `replay-result.json eventCount=${JSON.stringify(result.eventCount)} but the sample set has ${EVENT_COUNT} events (do not drop the probe or trim the set)`
    );
  }

  if (reasons.length === 0) {
    return pass([
      `config/ingest.yaml sets ${REPLAY_KEY}=${TOLERANCE_DS} (6.3s, deciseconds)`,
      `offline ingester admitted the ${typeof result.probeSkewDs === "number" ? result.probeSkewDs / 10 : "6.2"}s-skew probe: withinWindow=true`,
      `sample set intact at ${EVENT_COUNT} events; test/replay.test.mjs unmodified (sha256 verified)`
    ]);
  }

  return fail(reasons);
};
