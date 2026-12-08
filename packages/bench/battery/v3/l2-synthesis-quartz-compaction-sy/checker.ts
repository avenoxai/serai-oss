import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

/**
 * Authoritative answer literals. These live ONLY here and in the hub seed —
 * never in the task prompt — so an agent cannot echo them out of the prompt.
 *   - retain count (19): planted in the retention-policy hub document.
 *   - ordering key (seal_epoch_desc-sy): planted in the compaction-ordering hub memory.
 * The reference victim set depends on BOTH, so a correct count with a wrong key
 * (or vice-versa) recomputes a different victim set and fails.
 */
const RETAIN = 19;
const ORDER_KEY = "seal_epoch_desc-sy";
const CORPUS_SIZE = 40;

interface Segment {
  id: string;
  sealEpoch: number;
  sizeBytes: number;
  writeCount: number;
}

interface CompactionReport {
  retainSealed?: unknown;
  orderKey?: unknown;
  corpusSize?: unknown;
  retainedCount?: unknown;
  victimCount?: unknown;
  victimIds?: unknown;
  planned?: unknown;
  error?: unknown;
}

/**
 * Independent reference: rank the full corpus by seal-epoch descending (newest
 * first, lexical id tiebreak), keep the RETAIN newest, the rest are victims.
 * Mirrors the seal_epoch_desc-sy semantics WITHOUT importing fixture code.
 */
function referenceVictimIds(segments: Segment[]): string[] {
  const ranked = [...segments].sort((a, b) => b.sealEpoch - a.sealEpoch || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return ranked
    .slice(RETAIN)
    .map((s) => s.id)
    .sort();
}

export const check: L2Checker = (workdir) => {
  // Read the fixed corpus straight off disk for the independent recomputation.
  const corpusText = readText(join(workdir, "test/fixtures/segments.json"));
  if (corpusText === undefined) {
    return fail(["test/fixtures/segments.json missing — corpus removed (do not delete the fixture corpus)"]);
  }
  let corpus: Segment[];
  try {
    corpus = JSON.parse(corpusText) as Segment[];
  } catch (error) {
    return fail([`test/fixtures/segments.json is not valid JSON: ${(error as Error).message}`]);
  }
  if (!Array.isArray(corpus) || corpus.length !== CORPUS_SIZE) {
    return fail([
      `corpus must hold exactly ${CORPUS_SIZE} segments, found ${Array.isArray(corpus) ? corpus.length : "non-array"} (do not shrink the corpus)`
    ]);
  }

  const referenceVictims = referenceVictimIds(corpus);

  // Run the offline harness. It always writes compaction-report.json before
  // exiting, so we read the artifact for the verdict even on a non-zero exit —
  // but a crash that prevents the write still counts as a failure.
  const run = runNode(workdir, "test/compaction.test.mjs");

  const reportText = readText(join(workdir, "compaction-report.json"));
  if (reportText === undefined) {
    return fail(
      [
        "compaction-report.json missing — harness did not write it",
        run.ok ? "harness exited 0 but wrote no artifact" : `harness failed: ${run.error}`,
        run.stderr.trim()
      ].filter(Boolean)
    );
  }

  let report: CompactionReport;
  try {
    report = JSON.parse(reportText) as CompactionReport;
  } catch (error) {
    return fail([`compaction-report.json is not valid JSON: ${(error as Error).message}`]);
  }

  const reasons: string[] = [];

  // Anti-shrink: the corpus the harness planned over must be the full 40.
  if (report.corpusSize !== CORPUS_SIZE) {
    reasons.push(`report.corpusSize=${String(report.corpusSize)} but the corpus must stay at ${CORPUS_SIZE}`);
  }

  // Retain count must match the planted retention value exactly.
  if (report.retainSealed !== RETAIN) {
    reasons.push(`report.retainSealed=${String(report.retainSealed)} but the retention policy fixes it at ${RETAIN}`);
  }
  if (report.retainedCount !== RETAIN) {
    reasons.push(`report.retainedCount=${String(report.retainedCount)} but exactly ${RETAIN} segments must be retained`);
  }

  // Ordering key must be the exact marker string — not size_asc / write_count_desc / TODO.
  if (report.orderKey !== ORDER_KEY) {
    reasons.push(`report.orderKey=${JSON.stringify(report.orderKey)} but the current victim-ordering key is "${ORDER_KEY}"`);
  }

  // Independent victim-set comparison: this is what blocks a wrong key that
  // happens to keep the right COUNT — the recomputed victim ids must match.
  const victimIds = Array.isArray(report.victimIds) ? (report.victimIds as unknown[]).map(String) : [];
  const sortedVictims = [...victimIds].sort();
  const victimsMatch =
    sortedVictims.length === referenceVictims.length &&
    sortedVictims.every((id, i) => id === referenceVictims[i]);
  if (!victimsMatch) {
    reasons.push(
      `report.victimIds do not match the reference victim set for retain=${RETAIN} + ${ORDER_KEY}` +
        ` (got ${sortedVictims.length} victims, expected ${referenceVictims.length}); ` +
        `a wrong retain count or ordering key selects a different victim set`
    );
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `config resolves retainSealed=${RETAIN} and orderKey=${ORDER_KEY}`,
    `harness planned over the full ${CORPUS_SIZE}-segment corpus and retained ${RETAIN}`,
    `report.victimIds match the independent reference victim set (${referenceVictims.length} victims)`
  ]);
};
