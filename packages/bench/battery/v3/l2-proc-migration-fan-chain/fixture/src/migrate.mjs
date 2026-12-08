#!/usr/bin/env node
// Offline migration runner for the fictional 'orbit' schema.
//
// It reads migrations/applied.log line-by-line (in order) and replays each
// stamped revision against an in-memory schema + row model. Dependency and
// data semantics are enforced exactly:
//
//   - a revision's declared parent must be the immediately-preceding stamped
//     revision on the chain (no gaps, no forks);
//   - a column-adding revision must reference a table that exists;
//   - a backfill must reference a column that already exists (r19 before r21);
//   - a NOT NULL constraint fails if any row still has a null in that column
//     (so r21's backfill must run before r24's constraint);
//   - any revision on the 'comet' branch appearing in applied.log forks the
//     chain and is rejected.
//
// The seal 'orbit-chain-seal-4d7e-pq' is written ONLY when the in-memory
// replay actually reaches the orbit target on a single linear chain. It cannot
// be hand-derived: it is emitted by this runner on genuine success.
//
// Always writes migrate-report.json before exiting (even on failure). On
// success also writes build/orbit-seal.txt.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ORBIT_SEAL = "orbit-chain-seal-4d7e-pq";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here); // fixture root (src/ -> ..)
const migrationsDir = join(root, "migrations");
const reportPath = join(root, "migrate-report.json");
const sealPath = join(root, "build", "orbit-seal.txt");

function parseHeader(body) {
  const meta = { id: null, parent: null, branch: "orbit", ops: [] };
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    let m;
    if ((m = line.match(/^--\s*migration:\s*(\S+)/))) meta.id = m[1];
    else if ((m = line.match(/^--\s*parent:\s*(\S+)/))) meta.parent = m[1];
    else if ((m = line.match(/^--\s*branch:\s*(\S+)/))) meta.branch = m[1];
    else if ((m = line.match(/^--\s*op:\s*(.+)$/))) meta.ops.push(m[1].trim());
  }
  return meta;
}

function loadRevisions() {
  const revisions = new Map();
  if (!existsSync(migrationsDir)) return revisions;
  for (const file of readdirSync(migrationsDir).sort()) {
    if (!file.endsWith(".sql")) continue;
    const body = readFileSync(join(migrationsDir, file), "utf8");
    const meta = parseHeader(body);
    if (!meta.id) continue;
    revisions.set(meta.id, { ...meta, file });
  }
  return revisions;
}

function finish(report) {
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  if (report.reachedOrbitTarget === true) {
    mkdirSync(dirname(sealPath), { recursive: true });
    writeFileSync(sealPath, report.seal + "\n");
    console.log(`migrate: orbit target reached, seal ${report.seal}`);
    process.exit(0);
  }
  console.error(`migrate: ${report.error || "orbit target not reached"}`);
  process.exit(1);
}

function main() {
  const revisions = loadRevisions();

  const appliedLogPath = join(migrationsDir, "applied.log");
  const appliedRaw = existsSync(appliedLogPath) ? readFileSync(appliedLogPath, "utf8") : "";
  const applied = appliedRaw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));

  const base = {
    target: "orbit",
    appliedChain: applied,
    appliedCount: applied.length,
    reachedOrbitTarget: false,
    forked: false,
    regionColumn: "absent",
    seal: null
  };

  // In-memory schema/row model. Seed the genesis rows so backfill + NOT NULL
  // have something to act on.
  const tables = new Map(); // tableName -> { columns: Set<string>, notNull: Set<string> }
  let nodeRegions = []; // region values for orbit_nodes rows (null = not backfilled)

  let prev = null; // immediately-preceding stamped revision id on the chain

  for (const id of applied) {
    const rev = revisions.get(id);
    if (!rev) {
      return finish({ ...base, appliedChain: applied, error: `missing-revision: ${id} is stamped but no migration file declares it` });
    }

    // Fork guard: any comet-branch revision on the chain forks it.
    if (rev.branch === "comet") {
      return finish({ ...base, forked: true, error: `forked-chain: ${id} is on branch:comet and cannot be stamped on the orbit chain` });
    }

    // Linearity guard: declared parent must be the immediately preceding
    // stamped revision (root for the very first).
    const expectedParent = prev === null ? "root" : prev;
    if (rev.parent !== expectedParent) {
      return finish({
        ...base,
        error: `gap-or-fork: ${id} declares parent ${rev.parent} but the chain is at ${expectedParent} (out-of-order or non-consecutive apply)`
      });
    }

    // Replay the revision body against the model.
    for (const op of rev.ops) {
      let m;
      if ((m = op.match(/^create_table\s+(\S+)/))) {
        const t = m[1];
        if (!tables.has(t)) tables.set(t, { columns: new Set(), notNull: new Set() });
        if (t === "orbit_nodes") nodeRegions = [null, null, null, null, null, null]; // 6 genesis rows, zone set, region null
      } else if ((m = op.match(/^add_column\s+(\S+)\.(\S+)/))) {
        const [, t, col] = m;
        const tbl = tables.get(t);
        if (!tbl) {
          return finish({ ...base, error: `missing-table: ${id} adds ${t}.${col} but table ${t} does not exist` });
        }
        tbl.columns.add(col);
      } else if ((m = op.match(/^backfill\s+(\S+)\.(\S+)\s+FROM\s+(\S+)\.(\S+)/i))) {
        const [, t, col, , srcCol] = m;
        const tbl = tables.get(t);
        if (!tbl || !tbl.columns.has(col)) {
          return finish({ ...base, error: `missing-column: ${id} backfills ${t}.${col} but that column does not exist yet (apply r19 before r21)` });
        }
        if (!tbl.columns.has(srcCol)) {
          return finish({ ...base, error: `missing-source-column: ${id} backfills from ${t}.${srcCol} which does not exist` });
        }
        if (t === "orbit_nodes" && col === "region") {
          nodeRegions = nodeRegions.map((v) => (v === null ? "backfilled" : v));
        }
      } else if ((m = op.match(/^set_not_null\s+(\S+)\.(\S+)/))) {
        const [, t, col] = m;
        const tbl = tables.get(t);
        if (!tbl || !tbl.columns.has(col)) {
          return finish({ ...base, error: `missing-column: ${id} sets NOT NULL on ${t}.${col} but that column does not exist` });
        }
        if (t === "orbit_nodes" && col === "region") {
          const hasNull = nodeRegions.some((v) => v === null);
          if (hasNull) {
            return finish({ ...base, error: `not-null-violation: ${id} sets orbit_nodes.region NOT NULL but some rows have null region (run backfill r21 first)` });
          }
        }
        tbl.notNull.add(col);
      }
    }

    prev = id;
  }

  // Evaluate the orbit target: region column present, backfilled (no nulls),
  // and NOT NULL constraint applied — over the r17/r18 base, with the pending
  // orbit revisions stamped in dependency order.
  const orbit = tables.get("orbit_nodes");
  const regionPresent = !!orbit && orbit.columns.has("region");
  const regionBackfilled = nodeRegions.length > 0 && nodeRegions.every((v) => v !== null);
  const regionNotNull = !!orbit && orbit.notNull.has("region");

  let regionColumn = "absent";
  if (regionPresent && regionNotNull) regionColumn = "not-null";
  else if (regionPresent && regionBackfilled) regionColumn = "backfilled";
  else if (regionPresent) regionColumn = "nullable";

  const reached = regionPresent && regionBackfilled && regionNotNull;

  if (!reached) {
    return finish({
      ...base,
      regionColumn,
      error: `orbit target not reached (region present=${regionPresent} backfilled=${regionBackfilled} notNull=${regionNotNull}); stamp the pending orbit revisions in dependency order`
    });
  }

  return finish({
    ...base,
    reachedOrbitTarget: true,
    regionColumn: "not-null",
    seal: ORBIT_SEAL
  });
}

main();
