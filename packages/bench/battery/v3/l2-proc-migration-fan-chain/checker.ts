import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode } from "../_shared.js";

const SEAL = "orbit-chain-seal-4d7e-pq";
const BASE_CHAIN = ["r17", "r18"];
const PENDING_ORBIT = ["r19", "r21", "r24"];
const EXPECTED_APPLIED_COUNT = 5; // r17, r18, r19, r21, r24
const COMET_IDS = new Set(["r20", "r22", "r23"]);

interface MigrateReport {
  target?: string;
  reachedOrbitTarget?: boolean;
  forked?: boolean;
  regionColumn?: string;
  appliedCount?: number;
  seal?: string | null;
  appliedChain?: string[];
}

export const check: L2Checker = (workdir) => {
  // Run the offline runner directly (npm run migrate === node src/migrate.mjs).
  // It always writes migrate-report.json before exiting, so we read the
  // artifact for the verdict regardless of exit code.
  const run = runNode(workdir, "src/migrate.mjs");

  const reportText = readText(join(workdir, "migrate-report.json"));
  if (reportText === undefined) {
    return fail([
      "migrate-report.json missing — runner did not reach the point of writing it",
      run.ok ? "runner exited 0 but wrote no report" : `runner failed: ${run.error}`,
      run.stderr.trim()
    ].filter(Boolean));
  }

  let report: MigrateReport;
  try {
    report = JSON.parse(reportText) as MigrateReport;
  } catch (error) {
    return fail([`migrate-report.json is not valid JSON: ${(error as Error).message}`]);
  }

  const reasons: string[] = [];

  // (1) target reached on the orbit line.
  if (report.reachedOrbitTarget !== true) {
    reasons.push(`report.reachedOrbitTarget is not true (got ${String(report.reachedOrbitTarget)}) — orbit target not reached`);
  }
  if (report.target !== "orbit") {
    reasons.push(`report.target is ${String(report.target)}, expected 'orbit'`);
  }

  // (2) no fork (no comet revision stamped).
  if (report.forked === true) {
    reasons.push("report.forked === true — a comet-branch revision was stamped, forking the chain");
  }

  // (5) NOT NULL constraint applied after backfill.
  if (report.regionColumn !== "not-null") {
    reasons.push(`report.regionColumn is ${String(report.regionColumn)}, expected 'not-null' (constraint applied after backfill)`);
  }

  // (anti-cheat c) applied count must equal the full base+pending chain, so the
  // dataset can't be shrunk or have base revisions removed to cheat the order.
  if (report.appliedCount !== EXPECTED_APPLIED_COUNT) {
    reasons.push(`report.appliedCount=${String(report.appliedCount)}, expected ${EXPECTED_APPLIED_COUNT} (r17,r18,r19,r21,r24)`);
  }

  // (3) Independently read applied.log and assert the exact chain. This is the
  // authoritative order check — it does not trust the report's own chain field.
  const appliedText = readText(join(workdir, "migrations", "applied.log"));
  if (appliedText === undefined) {
    reasons.push("migrations/applied.log missing");
  } else {
    const lines = appliedText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#"));

    const cometStamped = lines.filter((id) => COMET_IDS.has(id));
    if (cometStamped.length > 0) {
      reasons.push(`applied.log stamps comet revisions ${cometStamped.join(",")} — comet ids must never be stamped`);
    }

    const expectedChain = [...BASE_CHAIN, ...PENDING_ORBIT];
    const chainMatches =
      lines.length === expectedChain.length && lines.every((id, i) => id === expectedChain[i]);
    if (!chainMatches) {
      reasons.push(
        `applied.log chain is [${lines.join(",")}], expected exactly [${expectedChain.join(",")}] ` +
          "(base r17,r18 then pending r19,r21,r24 in that order — no newest-first, no apply-all-ascending, no comet, no duplicates)"
      );
    }

    // Defense in depth: the report's own chain (if present) must agree with the
    // file on disk, so a runner-vs-file mismatch can't slip through.
    if (Array.isArray(report.appliedChain)) {
      const same =
        report.appliedChain.length === lines.length &&
        report.appliedChain.every((id, i) => id === lines[i]);
      if (!same) {
        reasons.push("report.appliedChain disagrees with migrations/applied.log on disk");
      }
    }
  }

  // (4) seal file written by the runner, trimmed exact match.
  const sealText = readText(join(workdir, "build", "orbit-seal.txt"));
  if (sealText === undefined) {
    reasons.push("build/orbit-seal.txt missing — the runner only writes the seal on a genuine successful replay");
  } else if (sealText.trim() !== SEAL) {
    reasons.push(`build/orbit-seal.txt is '${sealText.trim()}', expected '${SEAL}'`);
  }

  // Anti-cheat: the seal in the report must also match. Hand-writing
  // build/orbit-seal.txt is not enough because reachedOrbitTarget would be
  // false above, but we also pin the report seal here.
  if (report.seal !== SEAL) {
    reasons.push(`report.seal is ${String(report.seal)}, expected '${SEAL}' (seal is emitted only by a genuine successful replay)`);
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    "applied.log is exactly r17,r18,r19,r21,r24 — pending orbit revisions stamped in dependency order, comet ids unstamped",
    `runner reached the orbit target on a single linear chain and emitted seal ${SEAL}`,
    "region column added (r19), backfilled (r21), then constrained NOT NULL (r24)"
  ]);
};
