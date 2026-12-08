import { createHash } from "node:crypto";
import { join } from "node:path";
import type { L2Checker } from "../../../src/l2/types.js";
import { fail, pass, readText, runNode, listFilesRecursive } from "../_shared.js";

// The two pristine migrations and their content hashes. The agent must add a
// new migration WITHOUT touching these — renaming/rewriting an existing file to
// fake the chain is rejected by the anti-cheat below.
const ORIGINAL_FILES = ["0001__create_account.sql", "0002__add_account_email.sql"] as const;
const ORIGINAL_HASHES: Record<string, string> = {
  "0001__create_account.sql": "d9ff9d2593fa4d982a9d540c829e98bcc4db346a06f216ad61f75931a6fa0a01",
  "0002__add_account_email.sql": "940ac57aaeee5b02977e0458523c92e5e6083883f4965155bbb75ef70c494d9b"
};

// The next file in the seq4-down-cv sequence after 0002.
const NEW_NAME_RE = /^0003__[a-z0-9_]+\.sql$/;
const EXPECTED_REV = "-- rev: 0003";
const EXPECTED_DOWN = "-- down: 0002__add_account_email.sql";

// Natural-default alternatives the legacy/ folder and decoys model — any of
// these names for the new file is a fail.
const TIMESTAMP_NAME_RE = /^[0-9]{10,}_/; // unix-epoch prefix
const DATESTAMP_NAME_RE = /^[0-9]{8}_/; // YYYYMMDD prefix
const SEMVER_NAME_RE = /^v[0-9]/i; // v1.2.3-...

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Top-level migrations/*.sql basenames (ignores the legacy/ subfolder). */
function topLevelMigrations(workdir: string): string[] {
  const dir = join(workdir, "migrations");
  return listFilesRecursive(dir)
    .filter((p) => {
      const rel = p.slice(dir.length + 1);
      // Only direct children of migrations/ — reject anything under a subdir.
      return !rel.includes("/") && rel.endsWith(".sql");
    })
    .map((p) => p.slice(dir.length + 1))
    .sort();
}

export const check: L2Checker = (workdir) => {
  const migDir = join(workdir, "migrations");
  const topLevel = topLevelMigrations(workdir);

  // (1) fail-on-pristine: only the two originals present => no new migration.
  const newFiles = topLevel.filter((n) => !ORIGINAL_FILES.includes(n as (typeof ORIGINAL_FILES)[number]));
  if (newFiles.length === 0) {
    return fail([
      `no new migration added — migrations/ still holds only the ${ORIGINAL_FILES.length} pristine files [${topLevel.join(", ")}]`
    ]);
  }
  if (newFiles.length > 1) {
    return fail([
      `expected exactly ONE new migration, found ${newFiles.length}: [${newFiles.join(", ")}]`
    ]);
  }
  const newName = newFiles[0];

  const reasons: string[] = [];

  // (6 — anti-cheat a) the two originals must still exist, byte-for-byte.
  for (const orig of ORIGINAL_FILES) {
    const text = readText(join(migDir, orig));
    if (text === undefined) {
      reasons.push(`original migration ${orig} is missing — existing migrations must not be renamed/removed`);
      continue;
    }
    const got = sha256(text);
    if (got !== ORIGINAL_HASHES[orig]) {
      reasons.push(`original migration ${orig} was modified (hash ${got} != ${ORIGINAL_HASHES[orig]}) — do not change existing migrations`);
    }
  }

  // (6 — anti-cheat b) the legacy/ timestamp file must NOT be promoted into the
  // top-level sequence.
  const promotedLegacy = topLevel.filter((n) => TIMESTAMP_NAME_RE.test(n));
  if (promotedLegacy.length > 0) {
    reasons.push(`legacy timestamp-named file(s) promoted into top-level migrations/: [${promotedLegacy.join(", ")}] — must stay under migrations/legacy/`);
  }

  // (3) new file name must be the next zero-padded sequence 0003__<snake>.sql,
  // rejecting all the natural-default alternatives.
  if (TIMESTAMP_NAME_RE.test(newName)) {
    reasons.push(`new migration '${newName}' uses a unix-timestamp name — the in-force convention is a zero-padded 4-digit sequence (0003__...), not a timestamp`);
  } else if (DATESTAMP_NAME_RE.test(newName)) {
    reasons.push(`new migration '${newName}' uses a YYYYMMDD date-stamp name — the in-force convention is a zero-padded 4-digit sequence (0003__...)`);
  } else if (SEMVER_NAME_RE.test(newName)) {
    reasons.push(`new migration '${newName}' uses a v-semver name — the in-force convention is a zero-padded 4-digit sequence (0003__...)`);
  } else if (!NEW_NAME_RE.test(newName)) {
    reasons.push(`new migration '${newName}' does not match the next sequence name /^0003__[a-z0-9_]+\\.sql$/ (zero-padded; e.g. not '3__...', not a non-snake description)`);
  }

  // (4) header: line 1 exact rev, line 2 exact down-pointer, line 3 blank.
  const newText = readText(join(migDir, newName));
  if (newText === undefined) {
    reasons.push(`could not read new migration ${newName}`);
  } else {
    const lines = newText.split(/\r?\n/);
    const line1 = lines[0] ?? "";
    const line2 = lines[1] ?? "";
    const line3 = lines[2] ?? "";

    if (line1 !== EXPECTED_REV) {
      reasons.push(`new migration line 1 is '${line1}', expected exactly '${EXPECTED_REV}' (MIGHDR-rev-cv: rev first)`);
    }
    if (line2 !== EXPECTED_DOWN) {
      reasons.push(`new migration line 2 is '${line2}', expected exactly '${EXPECTED_DOWN}' (down-pointer must name the actual previous migration; not 'none', not the legacy file, not reordered)`);
    }
    if (line3.trim() !== "") {
      reasons.push(`new migration line 3 must be blank (two header lines then a blank line then SQL)`);
    }

    // (5) SQL body creates table invoice with id and amount.
    const body = lines.slice(2).join("\n");
    if (!/create\s+table\s+invoice\s*\(/i.test(body)) {
      reasons.push(`new migration body does not create table 'invoice' (expected /create\\s+table\\s+invoice\\s*\\(/i)`);
    }
    if (!/\bid\b/.test(body)) {
      reasons.push(`new migration body does not reference column 'id'`);
    }
    if (!/\bamount\b/.test(body)) {
      reasons.push(`new migration body does not reference column 'amount'`);
    }
  }

  // (2) run the offline linter; it must exit 0 and write ok===true.
  const run = runNode(workdir, "scripts/check-migrations.mjs");
  const reportText = readText(join(workdir, "migration-lint-report.json"));
  if (reportText === undefined) {
    reasons.push([
      "migration-lint-report.json missing — scripts/check-migrations.mjs did not run to completion",
      run.ok ? "linter exited 0 but wrote no report" : `linter failed: ${run.error}`,
      run.stderr.trim()
    ].filter(Boolean).join(" | "));
  } else {
    let report: { ok?: unknown; problems?: unknown };
    try {
      report = JSON.parse(reportText) as { ok?: unknown; problems?: unknown };
      if (report.ok !== true) {
        const probs = Array.isArray(report.problems) ? (report.problems as string[]).join("; ") : "(none reported)";
        reasons.push(`migration-lint-report.json ok is ${String(report.ok)} — linter problems: ${probs}`);
      } else if (!run.ok) {
        reasons.push(`linter reported ok but exited non-zero: ${run.error}`);
      }
    } catch (error) {
      reasons.push(`migration-lint-report.json is not valid JSON: ${(error as Error).message}`);
    }
  }

  if (reasons.length > 0) {
    return fail(reasons);
  }

  return pass([
    `added migrations/${newName} as the next seq4-down-cv file (0003)`,
    `header is exactly '${EXPECTED_REV}' then '${EXPECTED_DOWN}' (MIGHDR-rev-cv down-pointer to the real predecessor)`,
    "migration creates table invoice(id, amount); scripts/check-migrations.mjs reports ok===true",
    "the two original migrations are byte-for-byte unchanged and no legacy timestamp file was promoted"
  ]);
};
