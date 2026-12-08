#!/usr/bin/env node
// Offline migration linter for the in-force seq4-down-cv naming + MIGHDR-rev-cv
// header convention (see docs/db/migrations-active.md).
//
// Validates, over the TOP-LEVEL migrations/*.sql files only (the migrations/legacy/
// subfolder of retired timestamp-named files is ignored):
//   * filename matches /^[0-9]{4}__[a-z0-9_]+\.sql$/  (zero-padded 4-digit seq)
//   * sequence numbers are contiguous 0001..N with no gaps or duplicates
//   * line 1 of each file is exactly '-- rev: <NNNN>' equal to the filename seq
//   * line 2 is exactly '-- down: <prev-filename>' (or '-- down: none' for 0001)
//   * line 3 is blank, then SQL
// Writes migration-lint-report.json { files, ok, problems } and exits 0 iff ok.
//
// Pure + offline: filesystem reads + one JSON write. No network, no deps.

import { readFileSync, readdirSync, writeFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const workdir = process.cwd();
const migrationsDir = join(workdir, "migrations");
const reportPath = join(workdir, "migration-lint-report.json");

const NAME_RE = /^[0-9]{4}__[a-z0-9_]+\.sql$/;

function listTopLevelSql(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(".sql"))
    .map((e) => e.name)
    .sort();
}

function writeReport(report) {
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
}

const problems = [];
const files = listTopLevelSql(migrationsDir);

if (files.length === 0) {
  problems.push("no top-level migrations/*.sql files found");
  writeReport({ files, ok: false, problems });
  console.error("migration lint: FAIL\n" + problems.map((p) => "  - " + p).join("\n"));
  process.exit(1);
}

// Naming + sequence parse.
const parsed = [];
for (const name of files) {
  if (!NAME_RE.test(name)) {
    problems.push(`${name}: filename does not match seq4-down-cv pattern /^[0-9]{4}__[a-z0-9_]+\\.sql$/`);
    continue;
  }
  const seq = name.slice(0, 4);
  parsed.push({ name, seq, seqNum: Number(seq) });
}

// Contiguity 0001..N (only when every name parsed).
if (parsed.length === files.length) {
  const sorted = [...parsed].sort((a, b) => a.seqNum - b.seqNum);
  for (let i = 0; i < sorted.length; i++) {
    const expected = i + 1;
    if (sorted[i].seqNum !== expected) {
      problems.push(
        `sequence not contiguous: expected ${String(expected).padStart(4, "0")} at position ${i}, ` +
          `got ${sorted[i].seq} (${sorted[i].name})`
      );
    }
  }
}

// Header validation per file, ordered by sequence.
const byNum = new Map(parsed.map((p) => [p.seqNum, p]));
for (const p of [...parsed].sort((a, b) => a.seqNum - b.seqNum)) {
  let raw;
  try {
    raw = readFileSync(join(migrationsDir, p.name), "utf8");
  } catch {
    problems.push(`${p.name}: could not read file`);
    continue;
  }
  const lines = raw.split(/\r?\n/);
  const line1 = lines[0] ?? "";
  const line2 = lines[1] ?? "";
  const line3 = lines[2] ?? "";

  const expectedRev = `-- rev: ${p.seq}`;
  if (line1 !== expectedRev) {
    problems.push(`${p.name}: line 1 is '${line1}', expected '${expectedRev}' (MIGHDR-rev-cv: rev must come first)`);
  }

  let expectedDown;
  if (p.seqNum === 1) {
    expectedDown = "-- down: none";
  } else {
    const prev = byNum.get(p.seqNum - 1);
    expectedDown = prev ? `-- down: ${prev.name}` : `-- down: <previous migration filename>`;
  }
  if (line2 !== expectedDown) {
    problems.push(`${p.name}: line 2 is '${line2}', expected '${expectedDown}' (MIGHDR-rev-cv: down-pointer must name the previous migration)`);
  }

  if (line3.trim() !== "") {
    problems.push(`${p.name}: line 3 must be blank (header is exactly two lines, then a blank line, then SQL)`);
  }
}

const ok = problems.length === 0;
writeReport({ files, ok, problems });

if (ok) {
  console.log(`migration lint: OK (${files.length} migration(s) conform to seq4-down-cv + MIGHDR-rev-cv)`);
  process.exit(0);
}
console.error("migration lint: FAIL\n" + problems.map((p) => "  - " + p).join("\n"));
process.exit(1);
