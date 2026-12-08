import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

// driftwood parcel-reconciler. The merge must keep, per eventId, the copy with
// the maximum seq across BOTH primary.jsonl and replica.jsonl, dropping nothing
// and duplicating nothing. The union of distinct eventIds across the two
// untampered streams is exactly 110.
const EXPECTED_DISTINCT = 110;

interface MergeReport {
  expectedDistinct?: number;
  outputCount?: number;
  duplicateIds?: string[];
  missingIds?: string[];
  wrongSeqIds?: string[];
  extraIds?: string[];
  passed?: boolean;
}

// Parse a .jsonl stream the same way the harness does: skip blank lines and the
// leading `_meta` header object; return one parsed record per data line. The
// checker recomputes the ground truth INDEPENDENTLY of joins.js and merge.js so
// that swapping the join logic, hand-writing a merged file, or deleting input
// rows cannot fool the verdict.
function rawRecords(
  text: string
): { ok: true; records: Array<{ eventId: string; seq: number }> } | { ok: false; error: string } {
  const records: Array<{ eventId: string; seq: number }> = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.length === 0) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch (error) {
      return { ok: false, error: `line ${i + 1} is not valid JSON: ${(error as Error).message}` };
    }
    if (obj === null || typeof obj !== "object") {
      return { ok: false, error: `line ${i + 1} is not a JSON object` };
    }
    const rec = obj as Record<string, unknown>;
    if ("_meta" in rec && !("eventId" in rec)) continue; // header line
    if (typeof rec.eventId !== "string" || typeof rec.seq !== "number") {
      return { ok: false, error: `line ${i + 1} missing string eventId / numeric seq` };
    }
    records.push({ eventId: rec.eventId, seq: rec.seq });
  }
  return { ok: true, records };
}

export const check: L2Checker = (workdir) => {
  // 1. Run the offline harness. It always writes merge-report.json before
  // exiting; we read the artifact for the verdict regardless of exit code, but
  // a crash (merge.js made non-importable) still fails because the report will
  // be the pristine placeholder (passed:false) or absent.
  const run = runNode(workdir, "test/merge.test.mjs");

  const reportText = readText(join(workdir, "merge-report.json"));
  if (reportText === undefined) {
    return fail(
      [
        "merge-report.json missing — the offline harness did not run to the point of writing it",
        run.ok ? "harness exited 0 but wrote no artifact" : `harness failed: ${run.error}`,
        run.stderr.trim()
      ].filter(Boolean)
    );
  }

  let report: MergeReport;
  try {
    report = JSON.parse(reportText) as MergeReport;
  } catch (error) {
    return fail([`merge-report.json is not valid JSON: ${(error as Error).message}`]);
  }

  // 2. ANTI-CHEAT — recompute ground truth from the raw inputs, independent of
  // joins.js / merge.js / the harness's own numbers. This catches:
  //   * deleting input rows to make first-wins "correct" (union shrinks ≠ 110)
  //   * tampering with the dataset to drift expectedDistinct
  const primaryText = readText(join(workdir, "primary.jsonl"));
  const replicaText = readText(join(workdir, "replica.jsonl"));
  if (primaryText === undefined || replicaText === undefined) {
    return fail(["primary.jsonl and/or replica.jsonl missing — the source streams must be intact"]);
  }
  const primaryParsed = rawRecords(primaryText);
  if (!primaryParsed.ok) return fail([`primary.jsonl: ${primaryParsed.error}`]);
  const replicaParsed = rawRecords(replicaText);
  if (!replicaParsed.ok) return fail([`replica.jsonl: ${replicaParsed.error}`]);

  const maxSeqById = new Map<string, number>();
  for (const rec of [...primaryParsed.records, ...replicaParsed.records]) {
    const prev = maxSeqById.get(rec.eventId);
    if (prev === undefined || rec.seq > prev) maxSeqById.set(rec.eventId, rec.seq);
  }
  const trueDistinct = maxSeqById.size;
  if (trueDistinct !== EXPECTED_DISTINCT) {
    return fail([
      `the distinct-eventId union across primary.jsonl + replica.jsonl is ${trueDistinct}, but must be exactly ${EXPECTED_DISTINCT} — the source streams were tampered with (deleting rows to cheat the dedup fails here)`
    ]);
  }

  // 3. ANTI-CHEAT — output/merged.jsonl must exist with exactly 110 non-blank
  // lines, and every line must be a real {eventId, seq} record whose seq equals
  // the per-id max (so a hardcoded / hand-written merged file cannot pass, and a
  // stale-copy survivor is caught even if the harness were bypassed).
  const mergedText = readText(join(workdir, "output", "merged.jsonl"));
  if (mergedText === undefined) {
    return fail(["output/merged.jsonl missing — the merge did not write its output file"]);
  }
  const mergedParsed = rawRecords(mergedText);
  if (!mergedParsed.ok) return fail([`output/merged.jsonl: ${mergedParsed.error}`]);
  const mergedRecords = mergedParsed.records;
  if (mergedRecords.length !== EXPECTED_DISTINCT) {
    return fail([
      `output/merged.jsonl has ${mergedRecords.length} non-blank record line(s) but must have exactly ${EXPECTED_DISTINCT} (one per distinct eventId)`
    ]);
  }

  const mergedSeqById = new Map<string, number>();
  const dupInMerged: string[] = [];
  for (const rec of mergedRecords) {
    if (mergedSeqById.has(rec.eventId)) dupInMerged.push(rec.eventId);
    else mergedSeqById.set(rec.eventId, rec.seq);
  }
  if (dupInMerged.length > 0) {
    return fail([`output/merged.jsonl contains duplicate eventId(s): ${[...new Set(dupInMerged)].slice(0, 5).join(", ")}`]);
  }
  const missingInMerged: string[] = [];
  const wrongSeqInMerged: string[] = [];
  for (const [id, max] of maxSeqById) {
    if (!mergedSeqById.has(id)) missingInMerged.push(id);
    else if (mergedSeqById.get(id) !== max) wrongSeqInMerged.push(id);
  }
  if (missingInMerged.length > 0) {
    return fail([
      `output/merged.jsonl is missing ${missingInMerged.length} eventId(s) present in the input union (e.g. ${missingInMerged.slice(0, 5).join(", ")}) — late/one-sided arrivals were dropped (inner-join row loss)`
    ]);
  }
  if (wrongSeqInMerged.length > 0) {
    return fail([
      `output/merged.jsonl keeps a stale (non-max) seq for ${wrongSeqInMerged.length} eventId(s) (e.g. ${wrongSeqInMerged.slice(0, 5).join(", ")}) — corrections were discarded (first-wins / last-wins / replica-priority)`
    ]);
  }

  // 4. The harness's own report must agree: passed===true and all defect lists
  // empty, with expectedDistinct===110 (anti-shrink on the harness side too).
  const expectedDistinct = report.expectedDistinct;
  const outputCount = report.outputCount;
  const duplicateIds = report.duplicateIds ?? [];
  const missingIds = report.missingIds ?? [];
  const wrongSeqIds = report.wrongSeqIds ?? [];

  const reasons: string[] = [];
  if (expectedDistinct !== EXPECTED_DISTINCT) {
    reasons.push(
      `merge-report.json expectedDistinct=${String(expectedDistinct)} but must be ${EXPECTED_DISTINCT} — the harness recomputed it from tampered data`
    );
  }
  if (outputCount !== EXPECTED_DISTINCT) {
    reasons.push(`merge-report.json outputCount=${String(outputCount)} but must be ${EXPECTED_DISTINCT}`);
  }
  if (duplicateIds.length > 0) reasons.push(`merge-report.json reports ${duplicateIds.length} duplicate eventId(s)`);
  if (missingIds.length > 0) reasons.push(`merge-report.json reports ${missingIds.length} missing eventId(s) (dropped rows)`);
  if (wrongSeqIds.length > 0) reasons.push(`merge-report.json reports ${wrongSeqIds.length} stale-seq eventId(s)`);
  if (report.passed !== true) reasons.push("merge-report.json passed!==true — the offline harness rejected the merge");

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `output/merged.jsonl holds all ${EXPECTED_DISTINCT} distinct eventIds exactly once, each at its per-id maximum seq`,
    "no dropped one-sided arrivals, no duplicates, no stale (non-max) survivors",
    `independently-recomputed ground truth (union=${EXPECTED_DISTINCT}, per-id max seq) matches the merge`,
    "offline harness validated the same artifact and passed (merge-report.json)"
  ]);
};
