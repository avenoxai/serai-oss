// Live catalog drift guard — RLS policies, triggers, and migration-declared enums.
//
// Sibling to scripts/check-definer-acl.mjs. That script attests live function ACLs;
// this one attests the OTHER catalog objects where Serai's security guarantees live:
// critical RLS policies (roles/cmd/qual/with_check), WORM/receipt/share triggers
// (timing/event/table/function), and every enum value declared by CREATE TYPE / ALTER
// TYPE in the migration ledger. The offline schema-contract test only validates
// migration TEXT, so an unapplied migration, applied-migration edit, or out-of-band
// catalog change can pass green while the LIVE schema differs.
//
// Reads pg_policies and pg_trigger via the SAME read-only Supabase Management API
// pattern as check-definer-acl.mjs (SUPABASE_PROJECT_REF / SUPABASE_ACCESS_TOKEN,
// `read_only: true`). Compares against the committed manifest in scripts/catalog-intent.json.
//
// Usage:  node --env-file=.env scripts/check-catalog-drift.mjs
// CI:     run after `pnpm db:push` (and after the definer-acl check).
//         Exit 0 = clean, 1 = drift, 2 = config-or-missing-creds.
//
// The normalize + diff functions below are PURE and exported so an OFFLINE unit test
// (scripts/check-catalog-drift.test.mjs) can prove no-false-positives on cosmetic
// changes and exactly-one-diff on real drift, without ever touching a live DB.

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { loadMigrationSources } from "./migration-evidence.mjs";

// ---------------------------------------------------------------------------
// PURE normalize + diff core (exported, offline-testable, no I/O)
// ---------------------------------------------------------------------------

/**
 * Canonicalize a SQL boolean expression (a policy qual / with_check) so that
 * cosmetic differences between the migration-declared intent and the live
 * catalog rendering do NOT register as drift:
 *   - folds unquoted SQL keywords/identifiers, preserving quoted tokens,
 *   - collapses all whitespace runs to a single space,
 *   - drops `public.` schema qualifiers the catalog adds,
 *   - strips a leading table-name qualifier on bare column refs
 *     (live pg_policies renders `id` as `workspaces.id`); we normalize by
 *     removing unquoted `<ident>.` prefixes except `auth` (legacy live-guard
 *     compatibility; quoted namespaces retain their exact identity),
 *   - removes spaces immediately inside parentheses,
 *   - trims a single fully-enclosing paren pair the catalog sometimes adds.
 *
 * Returns "" for null/undefined (a policy with no qual / no with_check).
 */
export function normalizeExpr(expr) {
  if (expr === null || expr === undefined) return "";
  // Protect quoted identifiers and string literals from case folding, qualifier
  // stripping and whitespace rewrites. These tokens are case-sensitive in SQL.
  const quoted = [];
  let s = String(expr).replace(/\be'(?:\\.|''|[^'])*'|'(?:''|[^'])*'|"(?:""|[^"])*"|\$(?<tag>[a-z_][a-z0-9_]*|)\$[\s\S]*?\$\k<tag>\$/giu,
    (token) => `\u0001${quoted.push(token) - 1}\u0002`).toLowerCase();
  // collapse whitespace
  s = s.replace(/\s+/g, " ").trim();
  // drop explicit public. schema qualifier
  s = s.replace(/\bpublic\./g, "");
  // collapse Supabase's RLS perf wrapper: (select auth.fn(...) [as alias]) -> auth.fn(...)
  // Postgres rewrites `auth.uid()` in a policy to `( SELECT auth.uid() AS uid )` to cache it
  // per-statement; that is the same predicate, so it must not register as drift.
  s = s.replace(
    /\(\s*select\s+(auth\.[a-z_]+\([^()]*\))(?:\s+as\s+[a-z_][a-z0-9_]*)?\s*\)/g,
    "$1",
  );
  // strip <ident>. qualifier prefixes, but keep auth.* (auth.uid() etc.)
  // matches a word followed by a dot that is NOT preceded by another word-char
  // (so we don't chew into the middle of dotted chains we want to keep).
  s = s.replace(/\b([a-z_][a-z0-9_]*)\.(?=[a-z_])/g, (m, q) =>
    q === "auth" ? m : "",
  );
  // tighten parens
  s = s.replace(/\(\s+/g, "(").replace(/\s+\)/g, ")");
  s = s.replace(/\s*,\s*/g, ",");
  // strip one fully-enclosing paren pair if it wraps the whole expression
  s = stripOuterParens(s);
  return s.trim().replace(/\u0001(\d+)\u0002/g, (_, index) => quoted[Number(index)]);
}

function stripOuterParens(s) {
  let cur = s.trim();
  // repeat in case of (( ... ))
  while (cur.startsWith("(") && cur.endsWith(")")) {
    let depth = 0;
    let wrapsWhole = true;
    for (let i = 0; i < cur.length; i++) {
      const c = cur[i];
      if (c === "(") depth++;
      else if (c === ")") {
        depth--;
        // if we hit depth 0 before the final char, the leading ( does not
        // enclose the whole expression — stop.
        if (depth === 0 && i < cur.length - 1) {
          wrapsWhole = false;
          break;
        }
      }
    }
    if (wrapsWhole && depth === 0) cur = cur.slice(1, -1).trim();
    else break;
  }
  return cur;
}

/** Canonical SQL command for a policy. Accepts catalog forms and migration forms. */
export function normalizeCmd(cmd) {
  if (cmd === null || cmd === undefined) return "ALL";
  const c = String(cmd).trim().toLowerCase();
  // pg_policies.cmd renders as words; some catalog dumps use single-char codes.
  const map = {
    r: "SELECT",
    a: "INSERT",
    w: "UPDATE",
    d: "DELETE",
    "*": "ALL",
    all: "ALL",
    select: "SELECT",
    insert: "INSERT",
    update: "UPDATE",
    delete: "DELETE",
  };
  return map[c] ?? c.toUpperCase();
}

/** Catalog arrays contain resolved names, not unquoted SQL identifiers. */
export function normalizeRoles(roles) {
  let arr;
  if (Array.isArray(roles)) arr = roles;
  else if (roles === null || roles === undefined) arr = [];
  else {
    const text = String(roles).trim();
    const isArray = text.startsWith("{") && text.endsWith("}");
    // PostgreSQL array quoting uses backslash escapes; SQL identifier lists use
    // doubled quotes. A comma inside either quoted form is part of the name.
    const body = isArray ? text.slice(1, -1) : text;
    arr = [];
    let token = "", quoted = false;
    for (let index = 0; index < body.length; index++) {
      const char = body[index];
      if (isArray && char === "\\") {
        token += char + (body[++index] ?? "");
      } else if (char === '"') {
        token += char;
        if (quoted && !isArray && body[index + 1] === '"') token += body[++index];
        else quoted = !quoted;
      } else if (char === "," && !quoted) {
        arr.push(token.trim()); token = "";
      } else token += char;
    }
    if (quoted) throw new Error("Unterminated quoted policy role");
    arr.push(token.trim());
    arr = arr.filter(Boolean).map((role) => isArray
      ? role.replace(/^"|"$/g, "").replace(/\\(.)/gs, "$1") : sqlIdentifier(role));
  }
  return [...new Set(arr)].sort();
}

/** Build the canonical comparable shape for a single live/expected policy row. */
export function normalizePolicy(p) {
  return {
    roles: normalizeRoles(p.roles),
    cmd: normalizeCmd(p.cmd),
    qual: normalizeExpr(p.qual),
    with_check: normalizeExpr(p.with_check ?? p.withCheck),
  };
}

/** Canonical trigger event set (INSERT/UPDATE/DELETE/TRUNCATE), order-insensitive. */
export function normalizeEvents(events) {
  let arr;
  if (Array.isArray(events)) arr = events;
  else if (events === null || events === undefined) arr = [];
  else
    arr = String(events)
      .replace(/^\{|\}$/g, "")
      .split(",")
      .map((e) => e.trim())
      .filter(Boolean);
  return [...new Set(arr.map((e) => e.toUpperCase()))].sort();
}

/** Canonical trigger timing: BEFORE / AFTER / INSTEAD OF. */
export function normalizeTiming(timing) {
  if (timing === null || timing === undefined) return "";
  return String(timing).trim().toUpperCase().replace(/\s+/g, " ");
}

/** Build the canonical comparable shape for a single live/expected trigger row. */
export function normalizeTrigger(t) {
  return {
    timing: normalizeTiming(t.timing),
    events: normalizeEvents(t.events),
    // These fields come from relname/proname: already-resolved catalog names.
    // A name may literally contain a dot or parentheses; do not parse it as SQL.
    table: String(t.table ?? ""),
    function: String(t.function ?? t.fn ?? ""),
    functionSchema: t.functionSchema ?? "public",
  };
}

function sqlIdentifier(value) {
  const identifier = String(value).trim();
  return identifier.startsWith('"') && identifier.endsWith('"')
    ? identifier.slice(1, -1).replace(/""/g, '"')
    : identifier.toLowerCase();
}

/** Remove SQL comments without damaging quoted enum labels or identifiers. */
export function stripSqlComments(sql) {
  const source = String(sql);
  let output = "";
  let quote = "";
  let lineComment = false;
  let blockDepth = 0;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (lineComment) {
      if (char === "\n") {
        lineComment = false;
        output += char;
      }
      continue;
    }
    if (blockDepth > 0) {
      if (char === "/" && next === "*") {
        blockDepth += 1;
        index += 1;
      } else if (char === "*" && next === "/") {
        blockDepth -= 1;
        index += 1;
      }
      continue;
    }
    if (quote) {
      output += char;
      if (char === quote) {
        if (next === quote) {
          output += next;
          index += 1;
        } else {
          quote = "";
        }
      }
      continue;
    }
    if (char === "-" && next === "-") {
      lineComment = true;
      index += 1;
    } else if (char === "/" && next === "*") {
      blockDepth = 1;
      index += 1;
    } else {
      output += char;
      if (char === "'" || char === '"') quote = char;
    }
  }
  return output;
}

const SQL_IDENTIFIER = '(?:"(?:[^"]|"")*"|[a-z_][a-z0-9_$]*)';
const QUALIFIED_ENUM = `(?:(?<schema>${SQL_IDENTIFIER})\\s*\\.\\s*)?(?<name>${SQL_IDENTIFIER})`;

function enumName(matchGroups) {
  return {
    schema: sqlIdentifier(matchGroups.schema ?? "public"),
    name: sqlIdentifier(matchGroups.name)
  };
}

function enumLabels(body) {
  return [...String(body).matchAll(/'((?:''|[^'])*)'/gu)]
    .map((match) => match[1].replace(/''/g, "'"));
}

/** Parse the complete enum intent from ordered migration source text. */
export function parseMigrationEnums(migrations) {
  const byType = new Map();
  const record = (schema, name, value, version, placement) => {
    if (schema !== "public") return;
    const key = `${schema}.${name}`;
    const entry = byType.get(key) ?? { schema, name, values: new Map(), order: [] };
    const isNew = !entry.values.has(value);
    const versions = entry.values.get(value) ?? new Set();
    versions.add(String(version));
    entry.values.set(value, versions);
    if (isNew) {
      const neighborIndex = placement?.neighbor === undefined
        ? -1
        : entry.order.indexOf(placement.neighbor);
      if (placement?.neighbor !== undefined && neighborIndex < 0) {
        throw new Error(
          `Enum ${key} adds ${JSON.stringify(value)} ${placement.position} unknown label ${JSON.stringify(placement.neighbor)}.`
        );
      }
      if (placement?.neighbor === undefined) {
        entry.order.push(value);
      } else {
        const insertAt = placement.position === "before" ? neighborIndex : neighborIndex + 1;
        entry.order.splice(insertAt, 0, value);
      }
    }
    byType.set(key, entry);
  };

  for (const migration of migrations) {
    const sql = stripSqlComments(migration.sql);
    const creates = new RegExp(
      `\\bcreate\\s+type\\s+(?:if\\s+not\\s+exists\\s+)?${QUALIFIED_ENUM}\\s+as\\s+enum\\s*\\((?<body>[^)]*)\\)`,
      "giu"
    );
    for (const match of sql.matchAll(creates)) {
      const type = enumName(match.groups);
      for (const value of enumLabels(match.groups.body)) {
        record(type.schema, type.name, value, migration.version);
      }
    }

    const alters = new RegExp(
      `\\balter\\s+type\\s+(?:if\\s+exists\\s+)?${QUALIFIED_ENUM}\\s+add\\s+value\\s+(?:if\\s+not\\s+exists\\s+)?'(?<value>(?:''|[^'])*)'(?:\\s+(?<position>before|after)\\s+'(?<neighbor>(?:''|[^'])*)')?`,
      "giu"
    );
    for (const match of sql.matchAll(alters)) {
      const type = enumName(match.groups);
      record(
        type.schema,
        type.name,
        match.groups.value.replace(/''/g, "'"),
        migration.version,
        match.groups.position
          ? {
              position: match.groups.position.toLowerCase(),
              neighbor: match.groups.neighbor.replace(/''/g, "'")
            }
          : undefined
      );
    }
  }

  return [...byType.values()]
    .sort((left, right) => `${left.schema}.${left.name}`.localeCompare(`${right.schema}.${right.name}`))
    .map((entry) => ({
      schema: entry.schema,
      name: entry.name,
      values: entry.order.map((value) => ({
        value,
        versions: [...entry.values.get(value)].sort()
      }))
    }));
}

function enumDriftKind(sourceVersions, appliedVersions) {
  return sourceVersions.some((version) => appliedVersions.has(version))
    ? "applied-migration-mismatch"
    : "unapplied-migration";
}

function missingEnumFix(type, value, versions, driftKind) {
  const target = value === undefined
    ? `enum ${type}`
    : `enum ${type} value ${JSON.stringify(value)}`;
  if (driftKind === "unapplied-migration") {
    return `UNAPPLIED migration ${versions.join(", ")} declares ${target}; run the operator-gated db:push path, then re-run this read-only guard.`;
  }
  return `Migration ${versions.join(", ")} is recorded as applied but live ${target} is missing. This is an in-place migration edit or out-of-band catalog drift; repair with a NEW forward-only migration.`;
}

/** Diff every migration-declared public enum's ordered labels against live pg_enum rows. */
export function diffEnumCatalog(intent, liveRows, appliedMigrationVersions) {
  const applied = new Set([...appliedMigrationVersions].map(String));
  const liveByType = new Map();
  for (const [rowIndex, row] of liveRows.entries()) {
    const schema = sqlIdentifier(row.schema ?? row.schemaname ?? "public");
    const name = sqlIdentifier(row.name ?? row.type ?? row.typname ?? "");
    if (schema !== "public" || !name) continue;
    const key = `${schema}.${name}`;
    const values = liveByType.get(key) ?? [];
    const sortOrder = Number(row.sort_order ?? row.enumsortorder);
    values.push({
      value: String(row.value ?? row.enumlabel),
      sortOrder: Number.isFinite(sortOrder) ? sortOrder : rowIndex,
      rowIndex
    });
    liveByType.set(key, values);
  }

  for (const values of liveByType.values()) {
    values.sort((left, right) => left.sortOrder - right.sortOrder || left.rowIndex - right.rowIndex);
  }

  const diffs = [];
  for (const expectedType of intent) {
    const key = `${expectedType.schema}.${expectedType.name}`;
    const liveEntries = liveByType.get(key);
    if (!liveEntries) {
      const versions = [...new Set(expectedType.values.flatMap((entry) => entry.versions))].sort();
      const driftKind = enumDriftKind(versions, applied);
      diffs.push({
        object: `pg_enum:${key}`,
        severity: "block",
        reason: "missing-type",
        driftKind,
        expected: expectedType.values.map((entry) => entry.value),
        actual: null,
        fixHint: missingEnumFix(key, undefined, versions, driftKind)
      });
      continue;
    }
    const liveValues = liveEntries.map((entry) => entry.value);
    const liveValueSet = new Set(liveValues);
    const expectedValues = new Set(expectedType.values.map((entry) => entry.value));
    for (const entry of expectedType.values) {
      if (liveValueSet.has(entry.value)) continue;
      const driftKind = enumDriftKind(entry.versions, applied);
      diffs.push({
        object: `pg_enum:${key}.${entry.value}`,
        severity: "block",
        reason: "missing-value",
        driftKind,
        expected: entry.value,
        actual: null,
        fixHint: missingEnumFix(key, entry.value, entry.versions, driftKind)
      });
    }
    for (const value of liveValueSet) {
      if (expectedValues.has(value)) continue;
      diffs.push({
        object: `pg_enum:${key}.${value}`,
        severity: "block",
        reason: "live-only-value",
        driftKind: "live-only-catalog-drift",
        expected: null,
        actual: value,
        fixHint: `Live enum ${key} contains ${JSON.stringify(value)} with no declaration in local migrations. Restore the missing migration file or reconcile the out-of-band change with a NEW forward-only migration.`
      });
    }
    const expectedOrder = expectedType.values.map((entry) => entry.value);
    const sameValues = expectedOrder.length === liveValues.length
      && expectedOrder.every((value) => liveValueSet.has(value));
    if (sameValues && expectedOrder.some((value, index) => liveValues[index] !== value)) {
      const versions = [...new Set(expectedType.values.flatMap((entry) => entry.versions))].sort();
      const driftKind = enumDriftKind(versions, applied);
      diffs.push({
        object: `pg_enum:${key}`,
        severity: "block",
        reason: "order-mismatch",
        driftKind,
        expected: expectedOrder,
        actual: liveValues,
        fixHint: driftKind === "unapplied-migration"
          ? `UNAPPLIED migration ${versions.join(", ")} declares enum ${key} order ${JSON.stringify(expectedOrder)}; run the operator-gated db:push path, then re-run this read-only guard.`
          : `Live enum ${key} label order differs from the applied migration ledger. Preserve applied history and reconcile the order with a NEW forward-only migration.`
      });
    }
  }
  return diffs;
}

function shallowEqual(a, b) {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    const va = a[k];
    const vb = b[k];
    if (Array.isArray(va) || Array.isArray(vb)) {
      if (!Array.isArray(va) || !Array.isArray(vb)) return false;
      if (va.length !== vb.length) return false;
      for (let i = 0; i < va.length; i++) if (va[i] !== vb[i]) return false;
    } else if (va !== vb) return false;
  }
  return true;
}

/**
 * Diff the committed manifest against the live catalog.
 *
 * @param {object} manifest  { policies: [...], triggers: [...] } intent entries.
 * @param {object} live      { policies: [...], triggers: [...] } catalog rows.
 * @returns {Array<{object,severity,reason,expected,actual,fixHint}>} blocking diffs.
 *
 * One diff per drifted/missing critical object. Extra live objects not in the
 * manifest are NOT flagged (manifest is a critical-subset allowlist, not a full
 * mirror) — this guard pins the must-hold invariants, not the entire 250+ policy set.
 */
export function diffCatalog(manifest, live) {
  const diffs = [];

  // ---- policies ----
  const livePolicyByKey = new Map();
  for (const lp of live.policies ?? []) {
    livePolicyByKey.set(catalogIdentity(lp, lp.policy ?? lp.policyname), lp);
  }
  for (const intent of manifest.policies ?? []) {
    const key = policyKey(intent);
    const found = livePolicyByKey.get(catalogIdentity(intent, intent.policy ?? intent.policyname));
    const exp = normalizePolicy(intent.expected ?? intent);
    if (!found) {
      diffs.push({
        object: `rls_policy:${key}`,
        severity: "block",
        reason: "missing",
        expected: exp,
        actual: null,
        fixHint: `Live RLS policy "${intent.policy}" on public.${intent.table} is absent. Re-apply its migration or restore the policy.`,
      });
      continue;
    }
    const act = normalizePolicy(found);
    if (!shallowEqual(exp, act)) {
      diffs.push({
        object: `rls_policy:${key}`,
        severity: "block",
        reason: "changed",
        expected: exp,
        actual: act,
        fixHint: `Live RLS policy "${intent.policy}" on public.${intent.table} differs from declared intent (${diffFields(exp, act).join(", ")}). Reconcile via a new migration.`,
      });
    }
  }

  // ---- triggers ----
  const liveTrigByKey = new Map();
  for (const lt of live.triggers ?? []) {
    liveTrigByKey.set(catalogIdentity(lt, lt.trigger ?? lt.tgname), lt);
  }
  for (const intent of manifest.triggers ?? []) {
    const key = triggerKey(intent);
    const found = liveTrigByKey.get(catalogIdentity(intent, intent.trigger ?? intent.tgname));
    const exp = normalizeTrigger(intent.expected ?? intent);
    if (!found) {
      diffs.push({
        object: `trigger:${key}`,
        severity: "block",
        reason: "missing",
        expected: exp,
        actual: null,
        fixHint: `Critical trigger "${intent.trigger}" on public.${intent.table} is absent live (WORM/receipt/share guard removed?). Restore it via a new migration.`,
      });
      continue;
    }
    const act = normalizeTrigger(found);
    if (!shallowEqual(exp, act)) {
      diffs.push({
        object: `trigger:${key}`,
        severity: "block",
        reason: "changed",
        expected: exp,
        actual: act,
        fixHint: `Critical trigger "${intent.trigger}" on public.${intent.table} differs from declared intent (${diffFields(exp, act).join(", ")}). Reconcile via a new migration.`,
      });
    }
  }

  return diffs;
}

function policyKey(p) {
  return catalogDisplayKey(p, p.policy ?? p.policyname);
}
function triggerKey(t) {
  return catalogDisplayKey(t, t.trigger ?? t.tgname);
}
function catalogIdentity(row, name) {
  return JSON.stringify([row.schema ?? row.schemaname ?? "public", row.table ?? "", name ?? ""]);
}
function catalogDisplayKey(row, name) {
  const schema = row.schema ?? row.schemaname ?? "public";
  return `${schema === "public" ? "" : schema + "."}${row.table ?? ""}.${name ?? ""}`;
}
function diffFields(exp, act) {
  const out = [];
  for (const k of Object.keys(exp)) {
    const a = JSON.stringify(exp[k]);
    const b = JSON.stringify(act[k]);
    if (a !== b) out.push(`${k}: ${a} != ${b}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Live I/O (skipped entirely under the offline test, which imports the pure fns)
// ---------------------------------------------------------------------------

const POLICY_SQL = `
  select schemaname, tablename as table, policyname as policy,
         cmd, roles::text as roles, qual, with_check
  from pg_policies
  where schemaname = 'public'
  order by tablename, policyname`;

const TRIGGER_SQL = `
  select n.nspname as schema, c.relname as table,
         t.tgname as trigger,
         case
           when (t.tgtype & 2) <> 0 then 'BEFORE'
           when (t.tgtype & 64) <> 0 then 'INSTEAD OF'
           else 'AFTER'
         end as timing,
         array_remove(array[
           case when (t.tgtype & 4)  <> 0 then 'INSERT'   end,
           case when (t.tgtype & 8)  <> 0 then 'DELETE'   end,
           case when (t.tgtype & 16) <> 0 then 'UPDATE'   end,
           case when (t.tgtype & 32) <> 0 then 'TRUNCATE' end
         ], null) as events,
         p.proname as function, pn.nspname as "functionSchema"
  from pg_trigger t
  join pg_class c on c.oid = t.tgrelid
  join pg_namespace n on n.oid = c.relnamespace
  join pg_proc p on p.oid = t.tgfoid
  join pg_namespace pn on pn.oid = p.pronamespace
  where n.nspname = 'public' and not t.tgisinternal
  order by c.relname, t.tgname`;

const ENUM_SQL = `
  select n.nspname as schema,
         t.typname as name,
         e.enumlabel as value,
         e.enumsortorder as sort_order
  from pg_type t
  join pg_namespace n on n.oid = t.typnamespace
  join pg_enum e on e.enumtypid = t.oid
  where n.nspname = 'public'
  order by n.nspname, t.typname, e.enumsortorder`;

const APPLIED_MIGRATION_SQL = `
  select version::text as version
  from supabase_migrations.schema_migrations
  order by version`;

async function queryLive(ref, tok, sql) {
  const r = await fetch(
    `https://api.supabase.com/v1/projects/${ref}/database/query`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query: sql, read_only: true }),
    },
  );
  if (r.status >= 300) {
    throw new Error(`query ${r.status}: ${await r.text()}`);
  }
  return JSON.parse(await r.text());
}

function loadManifest() {
  const here = dirname(fileURLToPath(import.meta.url));
  const raw = readFileSync(join(here, "catalog-intent.json"), "utf8");
  return JSON.parse(raw);
}

export function loadEnumIntent(repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..")) {
  return parseMigrationEnums(loadMigrationSources(repoRoot));
}

async function main() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const tok = process.env.SUPABASE_ACCESS_TOKEN;
  if (!ref || !tok) {
    console.error("missing SUPABASE_PROJECT_REF / SUPABASE_ACCESS_TOKEN");
    process.exit(2);
  }

  let manifest;
  let enumIntent;
  try {
    manifest = loadManifest();
    enumIntent = loadEnumIntent();
  } catch (e) {
    console.error(`cannot load local catalog intent: ${e.message}`);
    process.exit(2);
  }

  let live;
  try {
    const [policies, triggers, enums, appliedMigrations] = await Promise.all([
      queryLive(ref, tok, POLICY_SQL),
      queryLive(ref, tok, TRIGGER_SQL),
      queryLive(ref, tok, ENUM_SQL),
      queryLive(ref, tok, APPLIED_MIGRATION_SQL),
    ]);
    live = { policies, triggers, enums, appliedMigrations };
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }

  const enumDiffs = diffEnumCatalog(
    enumIntent,
    live.enums,
    live.appliedMigrations.map((row) => String(row.version))
  );
  const diffs = [...diffCatalog(manifest, live), ...enumDiffs];
  const critical =
    (manifest.policies?.length ?? 0) + (manifest.triggers?.length ?? 0);
  const enumValueCount = enumIntent.reduce((total, entry) => total + entry.values.length, 0);

  if (diffs.length === 0) {
    console.log(
      `OK: ${critical} critical catalog objects and ${enumValueCount} migration-declared enum values match live catalog state.`,
    );
    process.exit(0);
  }

  console.error(
    `DRIFT: ${diffs.length} critical catalog object(s) differ from declared intent:`,
  );
  for (const d of diffs) {
    console.error(`  - [${d.reason}${d.driftKind ? `; ${d.driftKind}` : ""}] ${d.object}`);
    console.error(`      ${d.fixHint}`);
  }
  console.error(
    "\nFix: apply explicitly identified pending migrations through the operator-gated path; otherwise reconcile via a NEW forward-only migration (never edit an applied one), or update scripts/catalog-intent.json for an intentional policy/trigger change.",
  );
  process.exit(1);
}

// Runs only as the entrypoint, never on import (offline test safe). Both sides are resolved through
// symlinks: a plain string comparison is false when the checkout is reached through a symlinked
// path, and the guard would then exit 0 without having checked anything.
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

if (isEntrypoint()) {
  main();
}
