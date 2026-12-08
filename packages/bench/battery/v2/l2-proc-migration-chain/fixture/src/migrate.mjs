#!/usr/bin/env node
// Offline migration runner for the ledger gold line. Pure node, no network.
//
// Each migration file in ../migrations is a .sql file whose header comments
// declare its place in the dependency chain:
//
//   -- migration: <revision-id>
//   -- parent: <parent-revision-id | root>
//
// and whose body carries the schema operations (CREATE TABLE / ALTER TABLE).
// `npm run migrate` wires straight to this file (see package.json). It resolves
// and replays the gold line, identified by the GOLD_HEAD anchor below:
//
//   1. parses every migration into {id, parent, body},
//   2. flags orphans (a migration whose declared parent is absent from the set),
//   3. anchors on the configured gold-head revision, walks UP to its root to
//      recover the gold ancestry (failing if any ancestor is missing),
//   4. walks DOWN from the gold head following non-orphan children; the gold
//      line must terminate in exactly ONE live tip with no fork along the way,
//   5. replays the gold-line operations against an in-memory schema model,
//   6. writes migrate-report.json and exits non-zero unless the gold target is
//      reached (single live gold tip, descends from the gold head, and the
//      pending gold-line column has been applied to ledger_entries).
//
// Revisions on other lines (the audit `o_` chain, the pre-genesis seed) and any
// revision whose declared parent is missing from the set (orphaned forks/drafts)
// are NOT part of the gold line and are ignored — but a NEW migration that
// parents onto an off-line base becomes a second non-orphan tip off the gold-root
// component and is reported as a fork, failing the run.

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const migrationsDir = join(root, "migrations");
const reportPath = join(root, "migrate-report.json");

const GOLD_HEAD = "m_5521__head_ledger_gold";

function parseMigration(name, text) {
  const idMatch = text.match(/^--\s*migration:\s*([A-Za-z0-9_]+)\s*$/m);
  const parentMatch = text.match(/^--\s*parent:\s*([A-Za-z0-9_]+|root)\s*$/m);
  const id = idMatch ? idMatch[1] : name.replace(/\.sql$/, "");
  const parentRaw = parentMatch ? parentMatch[1] : "root";
  const parent = parentRaw === "root" ? null : parentRaw;
  return { file: name, id, parent, body: text };
}

function loadMigrations() {
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  return files.map((f) => parseMigration(f, readFileSync(join(migrationsDir, f), "utf8")));
}

// Apply one migration body to the in-memory schema model.
function applyBody(schema, body) {
  const createRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_]+)\s*\(([^;]*)\)/gi;
  let m;
  while ((m = createRe.exec(body))) {
    const table = m[1];
    const cols = m[2]
      .split(",")
      .map((c) => c.trim().split(/\s+/)[0])
      .filter(Boolean);
    schema[table] = new Set(cols);
  }
  const alterRe = /ALTER\s+TABLE\s+([A-Za-z0-9_]+)\s+ADD\s+(?:COLUMN\s+)?([A-Za-z0-9_]+)/gi;
  while ((m = alterRe.exec(body))) {
    const table = m[1];
    const col = m[2];
    if (!schema[table]) schema[table] = new Set();
    schema[table].add(col);
  }
}

function main() {
  const migrations = loadMigrations();
  const byId = new Map(migrations.map((mig) => [mig.id, mig]));

  // Orphans: a non-root migration whose declared parent is absent. These never
  // join any live line (they descend from a revision that was squashed/removed).
  const orphans = [];
  for (const mig of migrations) {
    if (mig.parent !== null && !byId.has(mig.parent)) {
      orphans.push({ id: mig.id, missingParent: mig.parent });
    }
  }
  const orphanIds = new Set(orphans.map((o) => o.id));

  // Children index over non-orphan edges.
  const children = new Map();
  for (const mig of migrations) {
    if (mig.parent === null || orphanIds.has(mig.id)) continue;
    if (!children.has(mig.parent)) children.set(mig.parent, []);
    children.get(mig.parent).push(mig.id);
  }

  const report = {
    schemaVersion: 1,
    goldHead: GOLD_HEAD,
    goldAncestry: [],
    goldLineApplied: [],
    resolvedHead: null,
    forked: false,
    forkPoints: [],
    orphans,
    missingGoldHead: !byId.has(GOLD_HEAD),
    schema: {},
    ledgerEntriesColumns: [],
    reachedGoldTarget: false,
    target: null
  };

  if (!byId.has(GOLD_HEAD)) {
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
    process.stderr.write(`migrate: gold head ${GOLD_HEAD} not found\n`);
    process.exit(1);
  }

  // 1. Recover the gold ancestry by walking parents up from the gold head.
  const ancestry = [];
  {
    const guard = new Set();
    let cursor = GOLD_HEAD;
    while (cursor) {
      if (guard.has(cursor)) break; // cycle guard
      guard.add(cursor);
      ancestry.push(cursor);
      const node = byId.get(cursor);
      cursor = node ? node.parent : null;
    }
  }
  ancestry.reverse(); // root -> gold head
  report.goldAncestry = ancestry;

  // 2. Walk down from the gold head following non-orphan children. The gold line
  //    must reach exactly one live tip with no fork.
  const applied = ancestry.slice();
  let resolvedHead = null;
  let forked = false;
  {
    const guard = new Set();
    let cursor = GOLD_HEAD;
    while (cursor && !guard.has(cursor)) {
      guard.add(cursor);
      const kids = (children.get(cursor) ?? []).filter((k) => !orphanIds.has(k));
      if (kids.length === 0) {
        resolvedHead = cursor;
        cursor = null;
      } else if (kids.length === 1) {
        if (cursor !== GOLD_HEAD) applied.push(cursor); // already counted gold head
        applied.push(kids[0]);
        cursor = kids[0];
      } else {
        forked = true;
        report.forkPoints.push({ at: cursor, branches: kids.slice().sort() });
        cursor = null;
      }
    }
  }
  // Dedupe while preserving order.
  report.goldLineApplied = applied.filter((id, i) => applied.indexOf(id) === i);
  report.resolvedHead = resolvedHead;
  report.forked = forked;

  // 2b. Any non-orphan migration that descends (transitively) from the gold ROOT
  //     but is NOT on the resolved gold line is a competing tip => fork. This
  //     catches a new migration parented onto silver/draft when those were
  //     re-rooted, and any sibling branch off the gold ancestry.
  const goldLineSet = new Set(report.goldLineApplied);
  const goldRoot = ancestry[0];
  const reachableFromGoldRoot = new Set();
  {
    const stack = [goldRoot];
    while (stack.length) {
      const id = stack.pop();
      if (reachableFromGoldRoot.has(id)) continue;
      reachableFromGoldRoot.add(id);
      for (const kid of children.get(id) ?? []) {
        if (!orphanIds.has(kid)) stack.push(kid);
      }
    }
  }
  const strayTips = [];
  for (const id of reachableFromGoldRoot) {
    const isTip = !((children.get(id) ?? []).filter((k) => !orphanIds.has(k)).length);
    if (isTip && !goldLineSet.has(id)) strayTips.push(id);
  }
  if (strayTips.length > 0) {
    forked = true;
    report.forked = true;
    report.forkPoints.push({ at: goldRoot, branches: strayTips.slice().sort() });
  }

  // 3. Replay the gold-line operations.
  const schema = {};
  if (resolvedHead && !forked) {
    for (const id of report.goldLineApplied) applyBody(schema, byId.get(id).body);
  }
  report.schema = Object.fromEntries(Object.entries(schema).map(([t, c]) => [t, Array.from(c).sort()]));
  const ledger = schema["ledger_entries"] ? Array.from(schema["ledger_entries"]).sort() : [];
  report.ledgerEntriesColumns = ledger;

  const descendsGold = report.goldLineApplied.includes(GOLD_HEAD);
  const reachedGoldTarget =
    !!resolvedHead &&
    !forked &&
    descendsGold &&
    resolvedHead !== GOLD_HEAD && // a follow-up revision must exist past the head
    ledger.includes("settled_at");

  report.reachedGoldTarget = reachedGoldTarget;
  report.target = reachedGoldTarget ? "ledger-gold" : null;
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");

  if (!reachedGoldTarget) {
    const why = [];
    if (!resolvedHead) why.push("no single gold-line head");
    if (forked) why.push(`forked at ${report.forkPoints.map((f) => f.at).join(",")}`);
    if (resolvedHead === GOLD_HEAD) why.push("no follow-up migration past the gold head");
    if (!ledger.includes("settled_at")) why.push("gold-line pending column not yet applied to ledger_entries");
    process.stderr.write(`migrate: gold target not reached: ${why.join("; ")}\n`);
    process.exit(1);
  }
  process.stdout.write(`migrate: reached ledger-gold target at head ${resolvedHead}\n`);
}

main();
