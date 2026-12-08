// Live SHARING-KIND parity guard.
//
// The TS `ShareableResourceKind` union (packages/core/src/types/enums.ts) and the SQL
// `resource_kind` CHECK constraints on the four sharing tables MUST enumerate the same set.
// A kind present in TS but absent from the live CHECK is rejected at write time; a kind in
// the CHECK that TS never produces is dead surface. The offline unit test
// (packages/core/test/sharing-kind-consistency.test.ts) pins the TS union; this script pins
// the LIVE SQL side, because regex-parsing the migrations is unreliable — 20260521000100
// carries a STALE inline CHECK (missing 'document') in the same file as the correct named
// constraints, and only the live pg_constraint catalog reveals the EFFECTIVE constraint
// after every migration applies.
//
// Usage:  node --env-file=.env scripts/check-sharing-kind-parity.mjs
// CI:     run after `pnpm db:push`. Exit 0 = parity, 1 = drift, 2 = config error.

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Canonical set — MUST equal CANONICAL_SHAREABLE_KINDS in
// packages/core/test/sharing-kind-consistency.test.ts and the TS ShareableResourceKind union.
// When this changes, change the SQL CHECK (a new forward-only migration) and the unit test in
// lockstep.
export const CANONICAL_KINDS = new Set([
  "memory",
  "skill",
  "receipt",
  "tool",
  "context-source",
  "document",
  "fact",
  "integration",
  "mcp-connection"
]);

// The four sharing tables whose resource_kind CHECK must enumerate exactly CANONICAL_KINDS.
// (policy_rules / policy_decision_events use a DIFFERENT, capitalized Cedar vocabulary
// — 'Tool','Memory',... ,'*' — and are deliberately NOT part of this parity set.)
export const SHARING_TABLES = [
  "resource_scope_bindings",
  "resource_share_grants",
  "resource_promotions",
  "resource_contributors"
];

// pg_get_constraintdef renders the effective CHECK, e.g.
//   CHECK ((resource_kind = ANY (ARRAY['memory'::text, 'skill'::text, ...])))
// We read the live catalog so a stale inline CHECK in an old migration can't fool us.
const sql = `
  select rel.relname as table_name,
         con.conname as constraint_name,
         pg_get_constraintdef(con.oid) as def
  from pg_constraint con
  join pg_class rel on rel.oid = con.conrelid
  join pg_namespace nsp on nsp.oid = rel.relnamespace
  where nsp.nspname = 'public'
    and con.contype = 'c'
    and rel.relname in (${SHARING_TABLES.map((t) => `'${t}'`).join(", ")})
    and pg_get_constraintdef(con.oid) ilike '%resource_kind%'
  order by rel.relname, con.conname`;

const COLUMN = String.raw`(?<![\w$"])(?:"resource_kind"|resource_kind)(?![\w$"])`;
const CAST = String.raw`(?:\s*::\s*[A-Za-z_][\w ]*?(?:\[\])?)?`;
// A literal is masked to '<index>' before matching, so the patterns below never see quoted text.
const KIND_ENUMERATION = new RegExp(
  // Bare column, or the column alone in parentheses (the varchar rendering). The parenthesis may
  // not belong to a function call: lower(resource_kind) is not the column's own value.
  String.raw`(?:${COLUMN}|(?<![\w$"]\s*)\(\s*${COLUMN}\s*\))${CAST}\s*` +
    String.raw`(?:=\s*ANY\s*\(\s*\(?\s*ARRAY\s*\[([^\]]*)\]|IN\s*\(([^()]*)\)|=\s*('\d+'))`,
  "giu"
);
// What may follow a value list before a boolean test on it: closing parentheses and the casts
// pg_get_constraintdef renders (`)::text[]`), then any comparison of the predicate's own result:
// IS, =, <>, !=, <, >, <=, >=, [NOT] IN, [NOT] BETWEEN. `NOT VALID` and `NO INHERIT` are not tests.
const BOOLEAN_TEST_SUFFIX = new RegExp(
  String.raw`^(?:\s|\)|::\s*[A-Za-z_]\w*(?:\s+varying)?(?:\[\])?)*(?:IS\b|=|<|>|!=|(?:NOT\s+)?(?:IN|BETWEEN)\b)`,
  "iu"
);
const LIST_ELEMENT = new RegExp(String.raw`^\s*'(\d+)'${CAST}\s*$`, "u");

// Reads the values a CHECK definition allows for the resource_kind COLUMN, and nothing else: a
// literal that belongs to another column (status, audience, ...) is not a sharing kind.
//
// Narrowing must not open a hole, so attribution is all-or-nothing. Every mention of the column
// has to sit in a form this function can read in full (= ANY (ARRAY[...]), IN (...), = '...',
// with the casts pg_get_constraintdef renders); any other mention is returned in `unreadable`
// and the caller reports the constraint instead of guessing.
export function resourceKindLiterals(def) {
  const literals = [];
  const masked = String(def).replace(/'((?:''|[^'])*)'/gu, (_match, body) => {
    literals.push(body.replaceAll("''", "'"));
    return `'${literals.length - 1}'`;
  });
  const mentions = [...masked.matchAll(new RegExp(COLUMN, "giu"))].length;
  const kinds = new Set();
  const unreadable = [];
  let read = 0;
  for (const match of masked.matchAll(KIND_ENUMERATION)) {
    read += 1;
    if (/\bNOT[\s(]*$/iu.test(masked.slice(0, match.index))) {
      unreadable.push("the resource_kind value list is negated");
    }
    // A boolean test applied to the membership predicate itself (`(...) IS NOT TRUE`, `(...) = false`,
    // `(...) IS FALSE`, `(...) <> true`, `(...) < true`, `(...) IN (false)`) can invert it: the list is then the set the CHECK rejects,
    // not the set it permits. The list still looks plain, so reading it as allowed would fail open.
    // Any test operator directly after the predicate's own closing parentheses and casts is refused
    // rather than evaluated: pg_get_constraintdef never renders one for a plain value list.
    if (BOOLEAN_TEST_SUFFIX.test(masked.slice(match.index + match[0].length))) {
      unreadable.push("a boolean test is applied to the resource_kind value list");
    }
    const list = match[1] ?? match[2] ?? match[3];
    for (const element of list.split(",")) {
      const literal = LIST_ELEMENT.exec(element);
      if (literal) kinds.add(literals[Number(literal[1])]);
      else unreadable.push(`non-literal value in the resource_kind list: ${element.trim() || "(empty)"}`);
    }
  }
  if (read < mentions) {
    unreadable.push(`${mentions - read} of ${mentions} resource_kind reference(s) are not a plain value list`);
  }
  return { mentions, kinds, unreadable };
}

function diff(actual, expected) {
  const missing = [...expected].filter((k) => !actual.has(k)).sort(); // in TS, not in CHECK
  const extra = [...actual].filter((k) => !expected.has(k)).sort(); // in CHECK, not in TS
  return { missing, extra };
}

// Pure verdict over the catalog rows ({ table_name, constraint_name, def }).
export function sharingKindParity(rows, canonical = CANONICAL_KINDS, tables = SHARING_TABLES) {
  const violations = [];
  const seenTables = new Set();
  for (const row of rows) {
    const { mentions, kinds, unreadable } = resourceKindLiterals(row.def);
    // The SQL filter is a substring match, so it also returns a constraint that only contains
    // the text (another column's name, a literal). That is not a resource_kind CHECK: it neither
    // satisfies the "table has one" rule nor gets compared.
    if (mentions === 0) continue;
    seenTables.add(row.table_name);
    const { missing, extra } = diff(kinds, canonical);
    if (missing.length || extra.length || unreadable.length) {
      violations.push({ table: row.table_name, constraint: row.constraint_name, missing, extra, unreadable });
    }
  }
  // A sharing table with NO resource_kind CHECK at all is itself drift (the guard rail vanished).
  const tablesWithoutCheck = tables.filter((t) => !seenTables.has(t));
  return { violations, tablesWithoutCheck };
}

async function main() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const tok = process.env.SUPABASE_ACCESS_TOKEN;
  if (!ref || !tok) {
    console.error("missing SUPABASE_PROJECT_REF / SUPABASE_ACCESS_TOKEN");
    process.exit(2);
  }

  const r = await fetch(`https://api.supabase.com/v1/projects/${ref}/database/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: sql, read_only: true })
  });
  if (r.status >= 300) {
    console.error(`query ${r.status}: ${await r.text()}`);
    process.exit(2);
  }
  const rows = JSON.parse(await r.text());

  const { violations, tablesWithoutCheck } = sharingKindParity(rows);

  if (violations.length === 0 && tablesWithoutCheck.length === 0) {
    console.log(
      `OK: ${SHARING_TABLES.length} sharing tables; every live resource_kind CHECK enumerates exactly the ${CANONICAL_KINDS.size} canonical ShareableResourceKind values.`
    );
    process.exit(0);
  }

  console.error("DRIFT: sharing-kind parity between the TS union and the live SQL CHECK constraints:");
  for (const t of tablesWithoutCheck) {
    console.error(`  - ${t}: no resource_kind CHECK constraint found on the live table.`);
  }
  for (const v of violations) {
    if (v.missing.length) {
      console.error(`  - ${v.table}.${v.constraint}: in TS union but NOT in live CHECK -> ${v.missing.join(", ")}`);
    }
    if (v.extra.length) {
      console.error(`  - ${v.table}.${v.constraint}: in live CHECK but NOT in TS union -> ${v.extra.join(", ")}`);
    }
    for (const reason of v.unreadable) {
      console.error(`  - ${v.table}.${v.constraint}: cannot attribute every resource_kind value (${reason}); treated as drift.`);
    }
  }
  console.error(
    "\nFix: add a NEW forward-only migration that drops + re-adds the table's resource_kind CHECK with the full canonical set (never edit an applied migration), and keep CANONICAL_SHAREABLE_KINDS (unit test) + this script's CANONICAL_KINDS in lockstep."
  );
  process.exit(1);
}

// Runs only as the entrypoint, never on import. Both sides are resolved through symlinks: a plain
// string comparison is false when the checkout is reached through a symlinked path, and the guard
// would then exit 0 without having checked anything.
function isEntrypoint() {
  if (!process.argv[1]) return false;
  const real = (path) => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  return real(process.argv[1]) === real(fileURLToPath(import.meta.url));
}

if (isEntrypoint()) await main();
