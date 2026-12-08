import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HOOK_EVENT_NAMES } from "../src/types.js";
import { runEventKinds } from "../src/run-events.js";
import { warRoomEventTypes, workflowLiveKinds } from "../src/war-room.js";
import { sharingModeValues } from "../src/sharing/modes.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createSkillCandidate } from "../src/skills.js";
import { skillAttributionEvidenceClasses } from "../src/skill-attribution.js";
import { InMemoryHubStore } from "../src/store.js";
import { dataLifecycleRegistry } from "../src/data-lifecycle/registry.js";
import { combinedStoreSource, storeEntrySource } from "./helpers/supabase-source-tree.js";

// Always-on, offline schema/store contract checks (Codex review 2026-05-21, P2 #8).
// The Supabase integration suite is environment-gated and skipped in CI, which let real
// drift (a backfill against a non-existent table, a persist writing a non-existent
// column, an enum value missing from a CHECK constraint) ship behind a green bar. These
// tests parse the canonical migrations + the SupabaseHubStore source and assert the
// store/schema contract without needing a live database.

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(here, "..", "..", "..", "supabase", "migrations");
const supabaseStoreSrc = combinedStoreSource;
const supabaseStoreEntrySrc = storeEntrySource;
const supabaseRefreshConfigSrc = readFileSync(join(here, "..", "src", "supabase", "refresh-config.ts"), "utf8");
const hostIntegrationSrc = readFileSync(join(here, "..", "src", "host-integration.ts"), "utf8");
const supabaseRetrievalEmbeddingsSrc = readFileSync(join(here, "..", "src", "supabase", "retrieval-embeddings.ts"), "utf8");
const supabaseRunEventRetriesSrc = readFileSync(join(here, "..", "src", "supabase", "run-event-retries.ts"), "utf8");
const hookCloseoutRepositorySrc = readFileSync(join(here, "..", "src", "supabase", "repositories", "hook-closeout.ts"), "utf8");
const toolExecutorsSrc = readFileSync(join(here, "..", "src", "tool-executors.ts"), "utf8");
const workflowDelegationSrc = readFileSync(join(here, "..", "src", "tool-executors", "native-handlers", "workflow-delegation.ts"), "utf8");
const cliSrc = readFileSync(join(here, "..", "..", "..", "apps", "cli", "src", "index.ts"), "utf8");
const cliDelegationHandlerSrc = readFileSync(join(here, "..", "..", "..", "apps", "cli", "src", "handlers", "delegation.ts"), "utf8");
const cliRunsHandlerSrc = readFileSync(join(here, "..", "..", "..", "apps", "cli", "src", "handlers", "runs.ts"), "utf8");
const cliRunTimelineReadSrc = readFileSync(join(here, "..", "..", "..", "apps", "cli", "src", "run-timeline-read.ts"), "utf8");
const cliTriggersSrc = readFileSync(join(here, "..", "..", "..", "apps", "cli", "src", "handlers", "triggers.ts"), "utf8");
const checkDefinerAclSrc = readFileSync(join(here, "..", "..", "..", "scripts", "check-definer-acl.mjs"), "utf8");

function stripSqlComments(sql: string): string {
  // Git for Windows may check SQL out as CRLF; keep the same LF source contracts.
  return sql.replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
}

const migrationFiles = readdirSync(migrationsDir)
  .filter((name) => name.endsWith(".sql"))
  .sort();

const allSql = stripSqlComments(
  migrationFiles.map((name) => readFileSync(join(migrationsDir, name), "utf8")).join("\n")
).toLowerCase();

const migrationSqlByName = new Map(
  migrationFiles.map((name) => [name, stripSqlComments(readFileSync(join(migrationsDir, name), "utf8")).toLowerCase()])
);

describe("schema contract: SQL reader line endings", () => {
  // The contracts below compare LF literals; a CRLF checkout must read as the same text.
  it("reads every migration identically from a CRLF checkout", () => {
    expect(migrationFiles.length).toBeGreaterThan(0);
    for (const name of migrationFiles) {
      const lf = readFileSync(join(migrationsDir, name), "utf8").replace(/\r\n/g, "\n");
      expect(stripSqlComments(lf.replace(/\n/g, "\r\n")), name).toBe(stripSqlComments(lf));
    }
  });
});

describe("G02 atomic memory migration contract", () => {
  const expand = migrationSqlByName.get("20260912135234_expand_atomic_memory_reconciliation.sql") ?? "";
  const cutover = migrationSqlByName.get("20260912135235_cutover_atomic_memory_dml_acl.sql") ?? "";

  it("uses the reserved expand/cutover order and a service-only fixed-search-path definer", () => {
    expect(expand).toContain("create or replace function public.reconcile_memory_atomic");
    expect(expand).toContain("security definer");
    expect(expand).toContain("set search_path = ''");
    expect(expand).toContain("auth.role() is distinct from 'service_role'");
    expect(migrationFiles.indexOf("20260912135235_cutover_atomic_memory_dml_acl.sql"))
      .toBeGreaterThan(migrationFiles.indexOf("20260912135234_expand_atomic_memory_reconciliation.sql"));
  });

  it("revokes table and column DML from service_role without a GUC authority escape", () => {
    expect(cutover).toMatch(/revoke insert, update, delete, truncate, references, trigger[\s\S]*service_role/);
    expect(cutover).toContain("revoke insert (%s), update (%s), references (%s)");
    expect(expand + cutover).not.toContain("set_config");
  });
});

// --- create table parsing -------------------------------------------------

interface ParsedTable {
  name: string;
  body: string;
}

function parseCreateTables(sql: string): ParsedTable[] {
  const tables: ParsedTable[] = [];
  const re = /create table\s+(?:if not exists\s+)?(?:public\.)?([a-z0-9_]+)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(sql))) {
    const name = match[1]!;
    // Walk from the opening paren to its matching close, respecting nesting + quotes.
    let depth = 0;
    let inString = false;
    let i = match.index + match[0].length - 1; // at the '('
    const start = i + 1;
    for (; i < sql.length; i++) {
      const ch = sql[i];
      if (ch === "'") inString = !inString;
      if (inString) continue;
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) break;
      }
    }
    tables.push({ name, body: sql.slice(start, i) });
  }
  return tables;
}

// Split a create-table body into top-level (depth-0) comma-separated segments.
function topLevelSegments(body: string): string[] {
  const segments: string[] = [];
  let depth = 0;
  let inString = false;
  let current = "";
  for (const ch of body) {
    if (ch === "'") inString = !inString;
    if (!inString) {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if (ch === "," && depth === 0) {
        segments.push(current.trim());
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

const constraintLeadKeywords = ["constraint", "primary", "unique", "foreign", "check", "exclude", "like"];

const parsedTables = parseCreateTables(allSql);
const tableNames = new Set(parsedTables.map((t) => t.name));

const tableColumns = new Map<string, Set<string>>();
for (const table of parsedTables) {
  const cols = new Set<string>();
  for (const segment of topLevelSegments(table.body)) {
    const lead = segment.split(/\s+/)[0] ?? "";
    if (constraintLeadKeywords.includes(lead)) continue;
    // Reserved-word columns are quoted in DDL (e.g. "window", "values").
    const col = segment.match(/^"?([a-z0-9_]+)"?/)?.[1];
    if (col) cols.add(col);
  }
  tableColumns.set(table.name, cols);
}

// ALTER TABLE ... ADD COLUMN [IF NOT EXISTS] <col>
for (const m of allSql.matchAll(/alter table\s+(?:public\.)?([a-z0-9_]+)\s+add column\s+(?:if not exists\s+)?([a-z0-9_]+)/g)) {
  const cols = tableColumns.get(m[1]!) ?? new Set<string>();
  cols.add(m[2]!);
  tableColumns.set(m[1]!, cols);
  tableNames.add(m[1]!);
}

// --- index parsing --------------------------------------------------------

interface ParsedIndex {
  name: string;
  table: string;
  columns: string[];
}

function parseCreateIndexes(sql: string): ParsedIndex[] {
  const indexes: ParsedIndex[] = [];
  const re =
    /create\s+(?:unique\s+)?index\s+(?:if not exists\s+)?([a-z0-9_]+)\s+on\s+(?:public\.)?([a-z0-9_]+)(?:\s+using\s+[a-z0-9_]+)?\s*\(([\s\S]*?)\)\s*(?:where|;)/g;
  for (const match of sql.matchAll(re)) {
    const columns = topLevelSegments(match[3]!)
      .map((segment) => segment.trim().match(/^([a-z0-9_]+)/)?.[1])
      .filter((column): column is string => Boolean(column));
    indexes.push({ name: match[1]!, table: match[2]!, columns });
  }
  return indexes;
}

const parsedIndexes = parseCreateIndexes(allSql);

function hasIndexWithLeadingColumns(table: string, columns: readonly string[]): boolean {
  return parsedIndexes.some(
    (index) => index.table === table && columns.every((column, offset) => index.columns[offset] === column)
  );
}

// --- security-definer function parsing -----------------------------------

interface ParsedSecurityDefinerFunction {
  schema: string;
  name: string;
  arity: number;
  index: number;
  key: string;
}

function matchingParenIndex(sql: string, openIndex: number): number {
  let depth = 0;
  let inString = false;
  for (let i = openIndex; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'") inString = !inString;
    if (inString) continue;
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function signatureArity(signature: string): number {
  return topLevelSegments(signature).filter(Boolean).length;
}

// Schema-agnostic on purpose: C3 moved the RLS helpers into the non-PostgREST-exposed
// `authz` schema, and a parser hard-coded to `public.` would silently stop covering them —
// the definer-execute lock would keep passing while eight definers went unattested.
function parseSecurityDefinerFunctions(sql: string): ParsedSecurityDefinerFunction[] {
  const defs: ParsedSecurityDefinerFunction[] = [];
  const re = /create\s+or\s+replace\s+function\s+(?:([a-z0-9_]+)\.)?([a-z0-9_]+)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(sql))) {
    const schema = match[1] ?? "public";
    // pg_temp helpers live for one session and are not a persistent security surface.
    if (schema === "pg_temp") continue;
    const openIndex = match.index + match[0].length - 1;
    const closeIndex = matchingParenIndex(sql, openIndex);
    if (closeIndex === -1) continue;
    const headerTail = sql.slice(closeIndex + 1);
    const bodyStart = headerTail.search(/\bas\s+\$[a-z0-9_]*\$/);
    const header = bodyStart === -1
      ? sql.slice(match.index, Math.min(sql.length, closeIndex + 1000))
      : sql.slice(match.index, closeIndex + 1 + bodyStart);
    if (!/\bsecurity\s+definer\b/.test(header)) continue;
    const args = sql.slice(openIndex + 1, closeIndex);
    const arity = signatureArity(args);
    defs.push({ schema, name: match[2]!, arity, index: match.index, key: `${match[2]}/${arity}` });
  }
  return defs;
}

function hasPublicExecuteRevokeAfter(sql: string, def: ParsedSecurityDefinerFunction): boolean {
  const revokeRe = new RegExp(
    `revoke\\s+(?:execute|all(?:\\s+privileges)?)\\s+on\\s+function\\s+(?:[a-z0-9_]+\\.)?${def.name}\\s*\\(([\\s\\S]*?)\\)\\s+from\\s+([^;]*\\bpublic\\b[^;]*);`,
    "g"
  );
  for (const match of sql.matchAll(revokeRe)) {
    if (match.index === undefined || match.index < def.index) continue;
    if (signatureArity(match[1]!) === def.arity) return true;
  }
  return false;
}

const CREATE_WORKSPACE_ACL_LOCK_MIGRATION = "20260528000800_lock_agent_rpc_execute.sql";
const CREATE_WORKSPACE_FUNCTION_NAME = "create_workspace_with_default_project";
const CREATE_WORKSPACE_FUNCTION_KEY = `${CREATE_WORKSPACE_FUNCTION_NAME}/2`;

function hasPreservedCreateWorkspacePublicExecuteRevoke(): boolean {
  const lockIndex = migrationFiles.indexOf(CREATE_WORKSPACE_ACL_LOCK_MIGRATION);
  if (lockIndex < 0) return false;
  const lockSql = migrationSqlByName.get(CREATE_WORKSPACE_ACL_LOCK_MIGRATION) ?? "";
  if (!lockSql.includes(
    "revoke execute on function public.create_workspace_with_default_project(text, text) from public, anon, authenticated"
  )) return false;

  const laterSql = migrationFiles.slice(lockIndex + 1).map((name) => migrationSqlByName.get(name) ?? "");
  const laterDefinitions = laterSql.filter((sql) =>
    /create\s+or\s+replace\s+function\s+public\.create_workspace_with_default_project\s*\(/.test(sql)
  );
  if (laterDefinitions.length === 0) return false;

  return !laterSql.some((sql) =>
    /drop\s+function\s+(?:if\s+exists\s+)?public\.create_workspace_with_default_project\s*(?:\(|;)/.test(sql)
  );
}

// --- enum parsing ---------------------------------------------------------

function parseEnumValues(typeName: string): Set<string> {
  const values = new Set<string>();
  const createRe = new RegExp(`create type\\s+${typeName}\\s+as enum\\s*\\(([^)]*)\\)`, "g");
  for (const m of allSql.matchAll(createRe)) {
    for (const v of m[1]!.matchAll(/'([^']+)'/g)) values.add(v[1]!);
  }
  const addRe = new RegExp(`alter type\\s+${typeName}\\s+add value\\s+(?:if not exists\\s+)?'([^']+)'`, "g");
  for (const m of allSql.matchAll(addRe)) values.add(m[1]!);
  return values;
}


describe("schema contract: skill canonical-key uniqueness", () => {
  it("adds canonical_key before the partial unique index that enforces live candidate identity", () => {
    const canonicalKeyColumnMigration = migrationFiles.findIndex((name) =>
      /alter\s+table\s+(?:public\.)?skill_candidates[\s\S]*add\s+column\s+(?:if\s+not\s+exists\s+)?canonical_key\s+text/
        .test(migrationSqlByName.get(name) ?? "")
    );
    const canonicalKeyUniqueMigration = migrationFiles.findIndex((name) =>
      /create\s+unique\s+index\s+(?:if\s+not\s+exists\s+)?skill_candidates_live_canonical_key_unique_idx[\s\S]*on\s+(?:public\.)?skill_candidates\s*\([\s\S]*workspace_id[\s\S]*coalesce\s*\(\s*project_id[\s\S]*lower\s*\(\s*canonical_key\s*\)/
        .test(migrationSqlByName.get(name) ?? "")
    );

    expect(canonicalKeyColumnMigration, "canonical_key must be present before any index references it").toBeGreaterThanOrEqual(0);
    expect(canonicalKeyUniqueMigration, "live canonical-key unique index migration").toBeGreaterThanOrEqual(0);
    expect(canonicalKeyUniqueMigration).toBeGreaterThanOrEqual(canonicalKeyColumnMigration);

    const uniqueMigrationSql = migrationSqlByName.get(migrationFiles[canonicalKeyUniqueMigration]!) ?? "";
    expect(uniqueMigrationSql).toContain("canonical_key is not null");
    expect(uniqueMigrationSql).toContain("status not in ('archived', 'deprecated')");
  });

  it("rejects a second live in-memory candidate with the same scoped canonical key under a different id", () => {
    const dataset = createDemoDataset();
    dataset.skills = [];
    const store = new InMemoryHubStore(dataset);
    const canonicalKey = "ws_demo:proj_serai:deployment-verification";
    const first = createSkillCandidate({
      id: "skill_canonical_first",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "Deployment Verification",
      description: "Verify deployment state.",
      triggerReason: "Repeated deployment checks.",
      canonicalKey
    });
    const duplicate = createSkillCandidate({
      id: "skill_canonical_second",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      name: "Deployment Verification Copy",
      description: "Same scoped canonical key under a different id.",
      triggerReason: "Duplicate candidate regression.",
      canonicalKey
    });

    store.appendSkillCandidate(first);

    expect(() => store.appendSkillCandidate(duplicate)).toThrow(/canonical[-_ ]key|duplicate/i);
    expect(store.snapshot().skills.map((skill) => skill.id)).toEqual(["skill_canonical_first"]);
  });
});

describe("schema contract: migration referential integrity", () => {
  // Catches the Batch-3 class of bug (a backfill `from skills` where the table is
  // actually skill_packages). Every DML table reference must resolve to a created table
  // or a same-statement CTE.

  // CTE names: `with [recursive] x as (` and chained `, y as (`. Retrieval RPCs lean on these.
  const cteNames = new Set<string>();
  for (const m of allSql.matchAll(
    /(?:with\s+(?:recursive\s+)?|,\s*)([a-z0-9_]+)(?:\s*\([^)]*\))?\s+as\s+(?:materialized\s+)?\(/g
  )) {
    cteNames.add(m[1]!);
  }
  // Views are valid `from` sources too (e.g. the retrieval embedding_all view).
  const viewNames = new Set<string>();
  for (const m of allSql.matchAll(/create\s+(?:or replace\s+)?view\s+([a-z0-9_]+)/g)) viewNames.add(m[1]!);
  // Statement-level trigger transition relations are valid ephemeral FROM sources. Pin names from
  // their REFERENCING clauses so a misspelled function-body alias still fails this contract.
  const transitionRelationNames = new Set<string>();
  for (const m of allSql.matchAll(/\b(?:old|new)\s+table\s+(?:as\s+)?([a-z0-9_]+)/g)) {
    transitionRelationNames.add(m[1]!);
  }
  const functionParameterNames = new Set<string>();
  for (const m of allSql.matchAll(/create\s+(?:or replace\s+)?function\s+[a-z0-9_.]+\s*\(([\s\S]*?)\)\s*returns\b/g)) {
    for (const parameter of m[1]!.split(",")) {
      const name = parameter.trim().match(/^([a-z_][a-z0-9_]*)\s+/)?.[1];
      if (name) functionParameterNames.add(name);
    }
  }

  function unqualifiedRefs(pattern: RegExp): { ref: string; ctx: string }[] {
    const out: { ref: string; ctx: string }[] = [];
    for (const m of allSql.matchAll(pattern)) {
      const ref = m[1]!;
      const before = allSql.slice(Math.max(0, m.index! - 32), m.index!);
      const after = allSql.slice(m.index! + m[0].length);
      // skip schema-qualified (realtime.broadcast, auth.users) and set-returning
      // function calls (regexp_matches(...)): next char is '.' or '('.
      if (after.startsWith(".") || after.startsWith("(")) continue;
      // `IS DISTINCT FROM value` is a comparison, not a FROM-clause table reference.
      if (/\bis\s+(?:not\s+)?distinct\s+$/.test(before)) continue;
      // skip system catalogs (pg_*, information_schema) referenced by trigger/RLS bodies.
      if (ref.startsWith("pg_") || ref === "information_schema") continue;
      // `is distinct from p_arg` inside function bodies is not a table reference.
      if (functionParameterNames.has(ref)) continue;
      // skip Postgres pseudo-role/schema references in GRANT/REVOKE statements.
      if (["public", "anon", "authenticated", "service_role"].includes(ref)) continue;
      out.push({ ref, ctx: m[0] });
    }
    return out;
  }

  const isKnown = (ref: string) =>
    tableNames.has(ref) ||
    cteNames.has(ref) ||
    viewNames.has(ref) ||
    transitionRelationNames.has(ref);

  it("every `insert into <table>` targets a created table", () => {
    const missing = unqualifiedRefs(/insert into\s+([a-z0-9_]+)/g).filter((r) => !isKnown(r.ref));
    expect(missing.map((r) => r.ctx)).toEqual([]);
  });

  it("every `from <table>` resolves to a created table or a CTE", () => {
    const missing = unqualifiedRefs(/\bfrom\s+([a-z0-9_]+)/g).filter((r) => !isKnown(r.ref));
    expect(missing.map((r) => r.ctx)).toEqual([]);
  });

  it("every `references <table>(` foreign key targets a created table", () => {
    const missing = unqualifiedRefs(/references\s+([a-z0-9_]+)\s*\(/g).filter((r) => !isKnown(r.ref));
    expect(missing.map((r) => r.ctx)).toEqual([]);
  });
});

describe("schema contract: overview rollup RPCs", () => {
  it("keeps Agents overview context and integration rollups service-role only", () => {
    const sql = migrationSqlByName.get("20260622000100_context_bundle_tile_summary.sql") ?? "";
    expect(sql).toContain("create or replace function public.context_bundle_tile_summary");
    expect(sql).toContain("from public.memories");
    expect(sql).toContain("from public.documents");
    expect(sql).toContain("from public.skill_packages");
    expect(sql).toContain("from public.soul_profiles");
    expect(sql).toContain("from public.tool_catalog_entries");
    expect(sql).toContain("create or replace function public.integration_router_summary");
    expect(sql).toContain("left join public.tool_catalog_entries");
    expect(sql).toContain("count(tool.id)::bigint as imported_tool_count");
    expect(sql).toContain("revoke execute on function public.context_bundle_tile_summary(uuid, uuid) from public, anon, authenticated");
    expect(sql).toContain("grant execute on function public.context_bundle_tile_summary(uuid, uuid) to service_role");
    expect(sql).toContain("revoke execute on function public.integration_router_summary(uuid, uuid, integer) from public, anon, authenticated");
    expect(sql).toContain("grant execute on function public.integration_router_summary(uuid, uuid, integer) to service_role");
  });

  it("pins the scope predicates that preserve per-panel DAO behavior", () => {
    const sql = migrationSqlByName.get("20260622000100_context_bundle_tile_summary.sql") ?? "";
    const countOf = (needle: string): number => sql.split(needle).length - 1;

    // Workspace scope: memory/docs/skills/tools tile reads + the active-soul CTE all
    // pin to the workspace. Soul is workspace-scoped only (CTE has no project predicate).
    expect(countOf("where workspace_id = p_workspace_id")).toBe(5);

    // Tile project scope: 4 (memory/docs/skills/tools). Soul is intentionally NOT
    // project-scoped — do not assert 5 here.
    expect(countOf("(p_project_id is null or project_id = p_project_id or project_id is null)")).toBe(4);

    // Integration router join: tool-catalog rows are scoped to the connection's
    // workspace + project on the LEFT JOIN so the per-connection tool count stays exact.
    expect(countOf("tool.workspace_id = p_workspace_id")).toBe(1);
    expect(countOf("(p_project_id is null or tool.project_id = p_project_id or tool.project_id is null)")).toBe(1);
  });
});

describe("schema contract: skill uniqueness migration", () => {
  it("guards active skill uniqueness and skips index creation when duplicates exist", () => {
    const sql = migrationSqlByName.get("20260611012000_skill_uniqueness.sql") ?? "";
    expect(sql).toContain("alter table public.skill_forge_clusters");
    expect(sql).toContain("add column if not exists revision integer not null default 0");
    expect(sql).toContain("where status = 'active'");
    expect(sql).toContain("group by workspace_id, lower(name)");
    expect(sql).toContain("create unique index if not exists skill_candidates_active_workspace_name_unique_idx");
    expect(sql).toContain("raise notice 'skipping skill_candidates active-name unique index");
    expect(sql).toContain("column_name = 'canonical_key'");
    expect(sql).toContain("raise notice 'skipping skill_candidates candidate canonical-key unique index: canonical_key column is not present.");
  });
});

describe("schema contract: skill attribution ledger and canonical skill keys", () => {
  it("stores canonical skill keys on candidates and indexes project-scoped lookup", () => {
    const columns = tableColumns.get("skill_candidates") ?? new Set<string>();
    expect(columns.has("canonical_key")).toBe(true);
    expect(allSql).toMatch(
      /create\s+(?:unique\s+)?index\s+(?:if not exists\s+)?[a-z0-9_]+\s+on\s+(?:public\.)?skill_candidates(?:\s+using\s+[a-z0-9_]+)?\s*\([^)]*workspace_id[^)]*canonical_key[^)]*\)/
    );
  });

  it("creates an append-only, RLS-protected skill_attribution_events ledger with source-hash idempotency", () => {
    const columns = tableColumns.get("skill_attribution_events") ?? new Set<string>();

    expect(tableNames.has("skill_attribution_events")).toBe(true);
    expect([...columns]).toEqual(expect.arrayContaining([
      "id",
      "workspace_id",
      "project_id",
      "scope",
      "skill_id",
      "event_kind",
      "evidence_class",
      "source_kind",
      "polarity",
      "confidence",
      "receipt_ids",
      "source_hash",
      "metadata",
      "occurred_at",
      "created_at"
    ]));
    expect(allSql).toMatch(
      /create\s+unique\s+index\s+(?:if not exists\s+)?[a-z0-9_]+\s+on\s+(?:public\.)?skill_attribution_events(?:\s+using\s+[a-z0-9_]+)?\s*\([^)]*source_hash[^)]*\)/
    );
    expect(hasIndexWithLeadingColumns("skill_attribution_events", ["workspace_id", "skill_id"])).toBe(true);
    expect(allSql).toContain("alter table public.skill_attribution_events enable row level security");
    expect(allSql).toMatch(/create policy\s+"[^"]+"\s+on\s+(?:public\.)?skill_attribution_events/);
    expect(allSql).toMatch(/create trigger [a-z0-9_]+\s+before update on public\.skill_attribution_events/);
    expect(allSql).toMatch(/create trigger [a-z0-9_]+\s+before delete on public\.skill_attribution_events/);
    expect(allSql).toMatch(/create trigger [a-z0-9_]+\s+before truncate on public\.skill_attribution_events/);
    expect(allSql).toContain("skill_attribution_events are append-only");
  });

  it("keeps both skill event ledgers rehomeable only inside a pending claim_agent transaction", () => {
    const migrationName = "20260711205000_skill_event_claim_rehome_guard.sql";
    const migration = migrationSqlByName.get(migrationName)?.replace(/\s+/g, " ").trim() ?? "";
    expect(migration, "forward-only skill event rehome guard migration").not.toEqual("");

    const functionNames = [
      "forbid_skill_outcome_event_mutation",
      "forbid_skill_attribution_event_mutation"
    ];
    for (const [index, functionName] of functionNames.entries()) {
      const start = migration.indexOf(`create or replace function public.${functionName}()`);
      expect(start, `${functionName} replacement`).toBeGreaterThanOrEqual(0);
      const next = migration.indexOf("create or replace function public.", start + 1);
      const body = migration.slice(start, next >= 0 ? next : migration.length);

      expect(body).toContain("if to_jsonb(new) = to_jsonb(old) then");
      expect(body).toContain(
        "(to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id') = (to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')"
      );
      expect(body).toContain("current_setting('serai.allow_version_ledger_rehome', true) = 'on'");
      expect(body).toContain("enrollment.provisional_workspace_id = old.workspace_id");
      expect(body).toContain("enrollment.status = 'pending'");
      expect(body).toContain("using errcode = '23514'");
      expect(body).toContain(
        `${index === 0 ? "skill_outcome_events" : "skill_attribution_events"} are append-only (only claim_agent re-home may update)`
      );
    }

    expect(migration).not.toContain("drop trigger");
  });
});

describe("schema contract: SECURITY DEFINER execute grants", () => {
  it("revokes PUBLIC execute after every latest SECURITY DEFINER definition or proves ACL-preserving replacement", () => {
    const latestBySignature = new Map<string, ParsedSecurityDefinerFunction>();
    for (const def of parseSecurityDefinerFunctions(allSql)) {
      latestBySignature.set(def.key, def);
    }
    expect(latestBySignature.size).toBeGreaterThan(0);

    const missing = [...latestBySignature.values()]
      .filter((def) =>
        !hasPublicExecuteRevokeAfter(allSql, def)
        && !(def.key === CREATE_WORKSPACE_FUNCTION_KEY && hasPreservedCreateWorkspacePublicExecuteRevoke())
      )
      .map((def) => def.key)
      .sort();

    expect(missing).toEqual([]);
  });

  it("preserves the 20260528000800 workspace-create ACL across every later CREATE OR REPLACE", () => {
    const lockIndex = migrationFiles.indexOf(CREATE_WORKSPACE_ACL_LOCK_MIGRATION);
    expect(lockIndex).toBeGreaterThanOrEqual(0);

    const laterMigrations = migrationFiles.slice(lockIndex + 1);
    const laterDefinitions = laterMigrations.filter((name) =>
      /create\s+or\s+replace\s+function\s+public\.create_workspace_with_default_project\s*\(/
        .test(migrationSqlByName.get(name) ?? "")
    );
    const laterDrops = laterMigrations.filter((name) =>
      /drop\s+function\s+(?:if\s+exists\s+)?public\.create_workspace_with_default_project\s*(?:\(|;)/
        .test(migrationSqlByName.get(name) ?? "")
    );

    expect(laterDefinitions.length).toBeGreaterThan(0);
    expect(laterDefinitions.every((name) => migrationFiles.indexOf(name) > lockIndex)).toBe(true);
    expect(laterDrops).toEqual([]);
    expect(hasPreservedCreateWorkspacePublicExecuteRevoke()).toBe(true);
  });

  it("keeps the definer-execute lock covering definers declared outside public (C3 authz move)", () => {
    // The RLS helpers now live in the non-PostgREST-exposed `authz` schema. If the parser
    // above ever narrows back to `public.`, these definitions drop out of the lock silently
    // — the failure mode this assertion exists to catch.
    const defs = parseSecurityDefinerFunctions(allSql);
    const authzDefs = defs.filter((def) => def.schema === "authz");
    expect(authzDefs.length).toBeGreaterThan(0);
    for (const def of authzDefs) {
      expect(hasPublicExecuteRevokeAfter(allSql, def), `${def.schema}.${def.key}`).toBe(true);
    }
    // Every parsed definer resolves to a real schema, and pg_temp scratch helpers stay out.
    expect(defs.every((def) => /^[a-z0-9_]+$/.test(def.schema))).toBe(true);
    expect(defs.some((def) => def.schema === "pg_temp")).toBe(false);
  });
});

function effectivePolicyTables(sql: string): Set<string> {
  const policies = new Map<string, string>();
  const identifier = '(?:"(?:[^"]|"")+"|[a-z_][a-z0-9_]*)';
  const changes = new RegExp(`(create|drop)\\s+policy\\s+(?:if\\s+exists\\s+)?(${identifier})\\s+on\\s+(?:public\\.)?(${identifier})`, "gi");
  const unquote = (name: string) => name.replace(/^"|"$/g, "").replace(/""/g, '"');
  for (const match of stripSqlComments(sql).matchAll(changes)) {
    const table = unquote(match[3]!);
    const key = `${table}:${unquote(match[2]!)}`;
    if (match[1]!.toLowerCase() === "drop") policies.delete(key);
    else policies.set(key, table);
  }
  return new Set(policies.values());
}

describe("effective policy parser", () => {
  it("recognizes quoted and unquoted policy names equally", () => {
    expect(effectivePolicyTables('create policy owner_select on public.owner_api_keys for select using (true);'))
      .toEqual(effectivePolicyTables('create policy "owner_select" on public.owner_api_keys for select using (true);'));
  });
  it("evaluates DROP/CREATE in migration order and keeps other surviving policies", () => {
    expect(effectivePolicyTables(`create policy "old" on public.secret_rows for select using (true);
      drop policy if exists old on public.secret_rows;
      create policy alive on public.other_rows for select using (true);
      create policy removed on public.other_rows for select using (true);
      drop policy removed on public.other_rows;`)).toEqual(new Set(["other_rows"]));
  });
});

describe("schema contract: RLS-enabled tables declare policies (T1-18)", () => {
  // Enabling RLS with no policy silently denies every authenticated session read — the
  // exact seat_templates bug. Every RLS-enabled table must either declare at least one
  // policy or be an EXPLICIT deny-all exception (service-role-only credential tables a
  // client must never read directly).
  const DENY_ALL_BY_DESIGN = new Set([
    "hook_closeout_checkpoints", // internal idempotency ledger; service-role Stop RPC only
    "waitlist_signups" // launch list; written by /api/waitlist + read by operator tooling, both service-role
  ]);

  it("every table that enables RLS has a policy or a documented deny-all exception", () => {
    const rlsTables = new Set(
      [...allSql.matchAll(/alter table\s+(?:if exists\s+)?(?:public\.)?([a-z0-9_]+)\s+enable row level security/g)].map(
        (match) => match[1]!
      )
    );
    const policyTables = effectivePolicyTables(allSql);
    const missing = [...rlsTables]
      .filter((table) => !policyTables.has(table) && !DENY_ALL_BY_DESIGN.has(table))
      .sort();
    expect(missing).toEqual([]);
    // The exception list must not rot: every listed table still exists and still has no policy.
    for (const table of DENY_ALL_BY_DESIGN) {
      expect(rlsTables.has(table), `${table} no longer enables RLS; prune the exception`).toBe(true);
      expect(policyTables.has(table), `${table} gained policies; prune the exception`).toBe(false);
    }
  });
});

describe("schema contract: skill event session FK soften (skills spine, 2026-07-11)", () => {
  const migrationSql =
    migrationSqlByName.get("20260711000300_skill_event_session_fk_soften.sql")?.replace(/\s+/g, " ").trim() ?? "";

  it("drops the unsatisfiable sessions FK on both skill-event audit tables", () => {
    // Harness session ids never get a sessions row (the skill-event writers bypass
    // resolveSessionId), so these FKs made real-UUID session attribution structurally
    // impossible — prod rows were 100% session_id NULL.
    expect(migrationSql).toContain(
      "alter table public.skill_outcome_events drop constraint if exists skill_outcome_events_session_id_fkey"
    );
    expect(migrationSql).toContain(
      "alter table public.skill_attribution_events drop constraint if exists skill_attribution_events_session_id_fkey"
    );
    // Soften, not drop: the columns (and their indexes) must survive.
    expect(migrationSql).not.toContain("drop column");
  });
});

describe("schema contract: atomic Stop closeout and Forge evidence", () => {
  const closeoutSql = migrationSqlByName.get("20260823210100_append_hook_closeout_atomic.sql") ?? "";
  const forgeSql = migrationSqlByName.get("20260823210300_forge_action_ledger.sql") ?? "";

  it("binds every service-role child payload to the receipt tenant and session identity", () => {
    for (const payload of [
      "p_skill_usage",
      "p_skill_outcome_events",
      "p_skill_attribution_events",
      "p_skill_forge_clusters",
      "p_forge_action_events"
    ]) {
      expect(closeoutSql).toContain(`jsonb_array_elements(${payload})`);
    }
    expect(closeoutSql).toContain("child rows must share the receipt workspace/project/owner/session identity");
    expect(closeoutSql.match(/item\.value ->> 'workspace_id'/g)).toHaveLength(5);
    expect(closeoutSql.match(/item\.value ->> 'owner_id'/g)).toHaveLength(5);
    expect(closeoutSql.match(/item\.value ->> 'session_id'/g)).toHaveLength(3);
    expect(closeoutSql).toContain("item.value ->> 'receipt_id'");
    expect(closeoutSql).toContain("insert into public.forge_action_events");
    expect(closeoutSql).toContain("'forgeactionevents', pg_catalog.jsonb_array_length(p_forge_action_events)");
  });

  it("keeps the checkpoint deny-all to clients and rehomes it before a provisional workspace is deleted", () => {
    expect(closeoutSql).toContain("revoke all on table public.hook_closeout_checkpoints from public, anon, authenticated");
    expect(forgeSql).toContain("'hook_closeout_checkpoints'");
    expect(forgeSql).toContain(
      "revoke execute on function public.agent_enrollment_rehome_tables() from public, anon, authenticated"
    );
    expect(forgeSql).toContain("grant execute on function public.agent_enrollment_rehome_tables() to service_role");
  });

  it("retains the checkpoint session FK because both atomic parent records materialize it first", () => {
    expect(closeoutSql).toContain("session_id uuid references public.sessions(id) on delete set null");
    expect(hookCloseoutRepositorySrc.match(/ctx\.resolveSessionId\(/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it("keeps Forge evidence receipt-linked and WORM except for the narrow pending-claim rehome", () => {
    expect(forgeSql).toContain("receipt_id uuid references public.tool_call_receipts(id) on delete restrict");
    expect(forgeSql).toContain("to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id'");
    expect(forgeSql).toContain("current_setting('serai.allow_version_ledger_rehome', true) = 'on'");
    expect(forgeSql).toContain("enrollment.provisional_workspace_id = old.workspace_id");
    expect(forgeSql).toContain("enrollment.status = 'pending'");
  });
});

describe("schema contract: receipt predecessor lookup rides the ledger unique index (SP-11, 2026-08-27)", () => {
  const originalSql = migrationSqlByName.get("20260823200100_receipt_sequence_atomic_allocation.sql") ?? "";
  const indexedSql = migrationSqlByName.get("20260827190000_receipt_predecessor_lookup_indexed.sql") ?? "";
  const ZERO = "'00000000-0000-0000-0000-000000000000'::uuid";
  const lookupOf = (sql: string): string => {
    const start = sql.indexOf("select prior.*");
    const end = sql.indexOf("for update;", start);
    expect(start, "predecessor lookup missing").toBeGreaterThan(-1);
    expect(end, "predecessor lookup is not row-locked").toBeGreaterThan(start);
    return sql.slice(start, end);
  };
  const withoutLookup = (sql: string): string =>
    sql.slice(sql.indexOf("do $migration$")).replace(lookupOf(sql), "<lookup>");

  it("filters project and session with the exact coalesce expressions the ledger unique index is built on", () => {
    // IS NOT DISTINCT FROM is not a btree operator, so the 20260823200100 form could only use the
    // workspace_id prefix of the unique index and sorted the whole workspace on every append
    // (1,482 ms mean, 42% of database time on 2026-08-27). The rewrite mirrors the index expressions.
    const lookup = lookupOf(indexedSql);
    expect(lookup).toContain(`coalesce(prior.project_id, ${ZERO})\n      = coalesce(p_project_id, ${ZERO})`);
    expect(lookup).toContain(`coalesce(prior.session_id, ${ZERO})\n      = coalesce(p_session_id, ${ZERO})`);
    expect(lookup).not.toContain("is not distinct from");
    expect(lookup).not.toContain("pg_catalog.coalesce");
    expect(lookup).toContain("prior.workspace_id = p_workspace_id");
    expect(lookup).toContain("prior.actor_id = p_actor_id");
    expect(lookup).toContain("and prior.sequence is not null");
    expect(lookup).toContain("order by prior.sequence desc");
    expect(lookup).toContain("limit 1");
  });

  it("targets an index that is still declared on those same expressions", () => {
    const allSql = [...migrationSqlByName.values()].join("\n").replace(/\s+/g, " ");
    expect(allSql).toContain(
      `create unique index if not exists tool_call_receipts_ledger_sequence_uidx on tool_call_receipts( workspace_id, coalesce(project_id, ${ZERO}), actor_id, coalesce(session_id, ${ZERO}), sequence ) where sequence is not null`
    );
  });

  it("changes nothing outside the lookup: the rest of the definition is byte-identical to 20260823200100", () => {
    expect(withoutLookup(indexedSql)).toBe(withoutLookup(originalSql));
    expect(lookupOf(originalSql)).toContain("is not distinct from");
  });

  it("keeps the service-role-only ACL shape and the invoker security posture", () => {
    for (const sql of [originalSql, indexedSql]) {
      expect(sql).toContain("security invoker");
      expect(sql).not.toContain("security definer");
      expect(sql).toContain("revoke execute on function public.append_tool_call_receipt_atomic(");
      expect(sql).toContain(") from public, anon, authenticated;");
      expect(sql).toContain(") to service_role;");
    }
  });
});

describe("schema contract: skill_improvements verdict (ctx-audit-v1 P4c)", () => {
  const migrationSql =
    migrationSqlByName.get("20260703000200_skill_improvements_verdict.sql")?.replace(/\s+/g, " ").trim() ?? "";

  it("retires the dormant null-only verdict constraint", () => {
    expect(migrationSql).toContain("drop constraint if exists skill_improvements_verdict_null");
  });

  it("adds a shape check admitting null or a well-formed verdict object", () => {
    expect(migrationSql).toContain("add constraint skill_improvements_verdict_shape check");
    expect(migrationSql).toContain("verdict is null");
    expect(migrationSql).toContain("jsonb_typeof(verdict) = 'object'");
    expect(migrationSql).toContain("verdict->>'kind' in ('keep', 'split', 'deprecate', 'merge')");
    expect(migrationSql).toContain("jsonb_typeof(verdict->'reason') = 'string'");
    expect(migrationSql).toContain("jsonb_typeof(verdict->'decidedat') = 'string'");
  });
});

describe("schema contract: skill_improvements verdict required fields (F-DB-VERDICT-CHECK-ALLOWS-MISSING-FIELDS-001)", () => {
  // Read RAW (NOT lowercased) so a camelCase-vs-lowercase JSON-key typo is actually caught.
  // The other verdict block scans lowercased SQL, which cannot distinguish `decidedAt` from
  // `decidedat` — the exact false confidence F-SKILL-IMPROVEMENT-VERDICT-CONTRACT-WEAK-001
  // calls out (the mapper requires the camelCase key).
  const rawNew = stripSqlComments(
    readFileSync(join(migrationsDir, "20260703000400_skill_improvement_verdict_required_fields.sql"), "utf8")
  ).replace(/\s+/g, " ").trim();
  const rawOld = stripSqlComments(
    readFileSync(join(migrationsDir, "20260703000200_skill_improvements_verdict.sql"), "utf8")
  ).replace(/\s+/g, " ").trim();

  it("re-tightens the shape check with coalesce(..., false) so missing fields yield FALSE not UNKNOWN", () => {
    expect(rawNew).toContain("drop constraint if exists skill_improvements_verdict_shape");
    expect(rawNew).toContain("add constraint skill_improvements_verdict_shape check");
    expect(rawNew).toContain("coalesce(verdict->>'kind' in ('keep', 'split', 'deprecate', 'merge'), false)");
    expect(rawNew).toContain("coalesce(jsonb_typeof(verdict->'reason') = 'string', false)");
    expect(rawNew).toContain("coalesce(jsonb_typeof(verdict->'decidedAt') = 'string', false)");
  });

  it("pins the exact camelCase decidedAt key in both verdict migrations (raw case-sensitive)", () => {
    // F-SKILL-IMPROVEMENT-VERDICT-CONTRACT-WEAK-001: the mapper requires `decidedAt`, so a
    // lowercase `decidedat` in the SQL would silently reject every real verdict. Pin the
    // camelCase key and forbid the lowercase typo — in the raw, case-preserving source.
    expect(rawOld).toContain("verdict->'decidedAt'");
    expect(rawNew).toContain("verdict->'decidedAt'");
    expect(rawNew).not.toContain("verdict->'decidedat'");
  });

  // ---- Guard TRUTH evaluation (not substring-only) -----------------------------------
  // A faithful model of Postgres three-valued CHECK semantics for the verdict shape. A
  // CHECK constraint ACCEPTS a row unless the predicate is explicitly FALSE (it passes on
  // TRUE *and* on UNKNOWN/NULL). The bug: bare `jsonb_typeof(verdict->'reason') = 'string'`
  // on a MISSING key is UNKNOWN → accepted. The fix wraps each predicate in coalesce(...,
  // false) → FALSE → rejected. This models both and pins the accept→reject flip.
  type Bool3 = true | false | null; // null = UNKNOWN
  const and3 = (...xs: Bool3[]): Bool3 => (xs.includes(false) ? false : xs.includes(null) ? null : true);
  const or3 = (...xs: Bool3[]): Bool3 => (xs.includes(true) ? true : xs.includes(null) ? null : false);
  const coalesceFalse = (x: Bool3): boolean => (x === null ? false : x);
  const ENUM = ["keep", "split", "deprecate", "merge"];

  function jsonbTypeof(v: Record<string, unknown>, key: string): string | undefined {
    if (!(key in v)) return undefined; // `verdict->'key'` is SQL NULL when the key is absent
    const val = v[key];
    if (val === null) return "null";
    if (Array.isArray(val)) return "array";
    return typeof val === "object" ? "object" : typeof val;
  }
  function kindText(v: Record<string, unknown>): string | undefined {
    if (!("kind" in v) || v.kind === null) return undefined; // `verdict->>'kind'` is SQL NULL
    return String(v.kind);
  }
  const eqStr3 = (t: string | undefined, target: string): Bool3 => (t === undefined ? null : t === target);
  const inEnum3 = (k: string | undefined): Bool3 => (k === undefined ? null : ENUM.includes(k));

  // objectBranch: jsonb_typeof(verdict)='object' AND <kind> AND <reason> AND <decidedAt>.
  const objectBranchOld = (v: Record<string, unknown>): Bool3 =>
    and3(true, inEnum3(kindText(v)), eqStr3(jsonbTypeof(v, "reason"), "string"), eqStr3(jsonbTypeof(v, "decidedAt"), "string"));
  const objectBranchNew = (v: Record<string, unknown>): Bool3 =>
    and3(
      true,
      coalesceFalse(inEnum3(kindText(v))),
      coalesceFalse(eqStr3(jsonbTypeof(v, "reason"), "string")),
      coalesceFalse(eqStr3(jsonbTypeof(v, "decidedAt"), "string"))
    );
  // Full CHECK = (verdict IS NULL) OR objectBranch. A null column always passes.
  const acceptsNew = (v: Record<string, unknown> | null): boolean =>
    or3(v === null, v === null ? false : objectBranchNew(v)) !== false;
  const acceptsOld = (v: Record<string, unknown> | null): boolean =>
    or3(v === null, v === null ? false : objectBranchOld(v)) !== false;

  it("demonstrates the OLD guard ACCEPTS a verdict missing required fields (UNKNOWN passes)", () => {
    expect(objectBranchOld({ kind: "keep" })).toBeNull(); // UNKNOWN, not FALSE
    expect(acceptsOld({ kind: "keep" })).toBe(true); // ← the bug: CHECK admits it
  });

  it("the NEW guard REJECTS a verdict missing required fields (FALSE)", () => {
    expect(objectBranchNew({ kind: "keep" })).toBe(false);
    expect(acceptsNew({ kind: "keep" })).toBe(false);
    expect(acceptsNew({ kind: "keep", reason: "r" })).toBe(false); // missing decidedAt
    expect(acceptsNew({ kind: "keep", decidedAt: "t" })).toBe(false); // missing reason
    expect(acceptsNew({ reason: "r", decidedAt: "t" })).toBe(false); // missing kind
  });

  it("the NEW guard ACCEPTS a null verdict or a well-formed object, rejects bad shapes", () => {
    expect(acceptsNew(null)).toBe(true);
    expect(acceptsNew({ kind: "deprecate", reason: "r", decidedAt: "t" })).toBe(true);
    expect(acceptsNew({ kind: "bogus", reason: "r", decidedAt: "t" })).toBe(false); // kind off-enum
    expect(acceptsNew({ kind: "keep", reason: 123, decidedAt: "t" })).toBe(false); // reason not string
    expect(acceptsNew({ kind: "keep", reason: null, decidedAt: "t" })).toBe(false); // reason JSON null
  });
});

describe("schema contract: Forge cluster improvement inbox", () => {
  const migrationSql =
    migrationSqlByName.get("20260806160000_skill_forge_cluster_improvement_inbox.sql")?.replace(/\s+/g, " ").trim() ?? "";

  it("admits targetless cluster proposals without weakening ordinary skill rows", () => {
    expect(migrationSql).toContain("alter column skill_id drop not null");
    expect(migrationSql).toContain("cluster_id uuid references public.skill_forge_clusters(id) on delete cascade");
    expect(migrationSql).toContain("cluster_revision integer");
    expect(migrationSql).toContain("recommended_action skill_forge_action");
    expect(migrationSql).toContain("cluster_id is null and skill_id is not null");
    expect(migrationSql).toContain("cluster_id is not null and cluster_revision is not null");
  });

  it("keeps actionable skill and cluster subjects independently idempotent", () => {
    expect(migrationSql).toContain("where cluster_id is null and status in ('open', 'in-progress')");
    expect(migrationSql).toContain("skill_improvements_open_cluster_idx");
    expect(migrationSql).toContain("on public.skill_improvements(workspace_id, cluster_id)");
    expect(migrationSql).toContain("where cluster_id is not null and status in ('open', 'in-progress')");
  });

  it("pins the Supabase write projection for nullable skill targets and cluster provenance", () => {
    expect(supabaseStoreSrc).toContain("skill_id: recommendation.skillId");
    expect(supabaseStoreSrc).toContain("cluster_id: recommendation.clusterId");
    expect(supabaseStoreSrc).toContain("cluster_revision: recommendation.clusterId ? recommendation.clusterRevision ?? 0 : null");
    expect(supabaseStoreSrc).toContain("recommended_action: recommendation.clusterId ? recommendation.recommendedAction ?? null : null");
  });
});

describe("schema contract: reconciler skill improvement work items", () => {
  const migrationSql =
    migrationSqlByName.get("20260814180000_skill_improvements_work_items.sql")?.replace(/\s+/g, " ").trim() ?? "";

  it("adds the complete nullable work-item payload without a new table", () => {
    for (const column of [
      "kind text",
      "owner_kind text",
      "evidence_hash text",
      "done_predicate jsonb",
      "ttl_expires_at timestamptz",
      "escalated_at timestamptz",
      "metadata jsonb not null default '{}'::jsonb"
    ]) {
      expect(migrationSql).toContain(`add column if not exists ${column}`);
    }
    expect(migrationSql).toContain("skill_improvements_kind_check");
    expect(migrationSql).toContain("skill_improvements_owner_kind_check");
    expect(migrationSql).toContain("skill_improvements_done_predicate_object");
    expect(migrationSql).toContain("skill_improvements_metadata_object");

    for (const kind of [
      "merge-authoring",
      "repair-authoring",
      "redescribe",
      "re-embed",
      "archive",
      "restore",
      "eligibility-change",
      "promote-review",
      "ingest-bridge",
      "diagnose-derank"
    ]) {
      expect(migrationSql).toContain(`'${kind}'`);
    }
    for (const owner of ["hub-auto", "delegate", "human"]) {
      expect(migrationSql).toContain(`'${owner}'`);
    }
  });

  it("replaces per-skill open uniqueness with per-kind uniqueness", () => {
    expect(migrationSql).toContain("drop index if exists public.skill_improvements_open_skill_idx");
    expect(migrationSql).toContain("create unique index skill_improvements_open_skill_kind_idx");
    expect(migrationSql).toContain("on public.skill_improvements(workspace_id, skill_id, coalesce(kind, 'legacy'))");
    expect(migrationSql).toContain("cluster_id is null and skill_id is not null and status in ('open', 'in-progress')");
    expect(migrationSql).toContain("create index if not exists skill_improvements_open_owner_idx");
    expect(migrationSql).toContain("on public.skill_improvements(workspace_id, owner_kind, status, updated_at desc)");
    expect(migrationSql).toContain("create index if not exists skill_improvements_ttl_idx");
    expect(migrationSql).toContain("on public.skill_improvements(workspace_id, ttl_expires_at)");
  });

  it("admits only ingest-bridge as a targetless work-item kind", () => {
    expect(migrationSql).toContain("drop constraint if exists skill_improvements_subject_check");
    expect(migrationSql).toContain("cluster_id is null and skill_id is null and cluster_revision is null");
    expect(migrationSql).toContain("recommended_action is null and kind = 'ingest-bridge'");
  });

  it("pins both Supabase write and read projections", () => {
    for (const projection of [
      "kind: workItem.kind",
      "owner_kind: workItem.owner",
      "evidence_hash: workItem.evidenceHash",
      "done_predicate: workItem.donePredicate",
      "ttl_expires_at: workItem.ttlExpiresAt",
      "escalated_at: workItem.escalatedAt",
      "metadata: workItem.metadata"
    ]) {
      expect(supabaseStoreSrc).toContain(projection);
    }
    for (const mapperKey of [
      'getRowString(row, "evidence_hash")',
      'getRowOptionalObject(row, "done_predicate")',
      'getRowString(row, "ttl_expires_at")',
      'getRowString(row, "escalated_at")',
      'getRowObject(row, "metadata")'
    ]) {
      expect(supabaseStoreSrc).toContain(mapperKey);
    }
  });
});

describe("schema contract: encrypted payload Data API boundary", () => {
  const migrationSql =
    migrationSqlByName.get("20260701022513_seal_encrypted_payload_table_api.sql")?.replace(/\s+/g, " ").trim() ?? "";

  it("revokes direct anon/authenticated table access to sealed payload storage", () => {
    expect(migrationSql).toContain("revoke all on table public.encrypted_payloads from public, anon, authenticated");
    expect(migrationSql).toContain("revoke all on table public.encryption_key_records from public, anon, authenticated");
    expect(migrationSql).toContain("grant select, insert, update, delete on table public.encrypted_payloads to service_role");
    expect(migrationSql).toContain("grant select, insert, update, delete on table public.encryption_key_records to service_role");
  });

  it("replaces reader-wide payload policies with admin-only defense in depth", () => {
    expect(migrationSql).toContain('drop policy if exists "read encrypted payload metadata" on public.encrypted_payloads');
    expect(migrationSql).toContain('drop policy if exists "write encrypted payloads" on public.encrypted_payloads');
    expect(migrationSql).toContain('create policy "admin read encrypted payload rows" on public.encrypted_payloads for select to authenticated using (public.can_admin_workspace(workspace_id))');
    expect(migrationSql).toContain('create policy "admin write encrypted payload rows" on public.encrypted_payloads for all to authenticated using (public.can_admin_workspace(workspace_id)) with check (public.can_admin_workspace(workspace_id))');
  });

  it("keeps operator key metadata on a self-authorizing redacted RPC", () => {
    expect(migrationSql).toContain("create or replace function public.list_encryption_key_metadata(");
    expect(migrationSql).toContain("public.can_admin_workspace(p_workspace_id)");
    expect(migrationSql).toContain("revoke execute on function public.list_encryption_key_metadata(uuid, uuid) from public, anon, authenticated");
    expect(migrationSql).toContain("grant execute on function public.list_encryption_key_metadata(uuid, uuid) to authenticated, service_role");
    expect(checkDefinerAclSrc).toContain('"list_encryption_key_metadata(p_workspace_id uuid, p_project_id uuid)"');
    expect(migrationSql).not.toContain("key_ref");
    expect(migrationSql).not.toContain("wrapped_key_material");
    expect(migrationSql).not.toContain("ciphertext");
    expect(migrationSql).not.toContain("auth_tag");
    expect(migrationSql).not.toContain("nonce");
    expect(migrationSql).not.toContain("aad");
  });
});

describe("schema contract: encrypted payload lifecycle expiry", () => {
  const migrationSql =
    migrationSqlByName.get("20260724130000_encrypted_payload_expiry.sql")?.replace(/\s+/g, " ").trim() ?? "";

  it("adds a nullable creation-time expiry boundary without expiring retained workspace secrets", () => {
    expect(migrationSql).toContain("alter table public.encrypted_payloads add column if not exists expires_at timestamptz");
    expect(migrationSql).toContain("when resource_type = 'workspace-secret' then null");
    expect(migrationSql).toContain("when sensitivity in ('secret', 'sensitive') then created_at + interval '7 days'");
    expect(migrationSql).toContain("else created_at + interval '30 days'");
  });

  it("rejects non-future expiry and indexes only expiring rows", () => {
    expect(migrationSql).toContain("check (expires_at is null or expires_at > created_at)");
    expect(migrationSql).toContain(
      "create index if not exists encrypted_payloads_workspace_expiry_idx on public.encrypted_payloads(workspace_id, expires_at) where expires_at is not null"
    );
  });
});

describe("schema contract: no duplicate constraint-name collisions", () => {
  // Catches the Batch-3 collision where an inline column `audience ... check (...)`
  // auto-names to `<table>_audience_check` and an explicit table-level constraint reused
  // that exact name, so the CREATE TABLE failed with SQLSTATE 42710.
  it("no table declares an explicit constraint matching an inline column check's auto-name", () => {
    const collisions: string[] = [];
    for (const table of parsedTables) {
      const explicitNames = new Set<string>();
      const inlineAutoNames = new Set<string>();
      for (const segment of topLevelSegments(table.body)) {
        const lead = segment.split(/\s+/)[0] ?? "";
        const named = segment.match(/^constraint\s+([a-z0-9_]+)/);
        if (named) {
          explicitNames.add(named[1]!);
          continue;
        }
        if (constraintLeadKeywords.includes(lead)) continue;
        const col = segment.match(/^([a-z0-9_]+)/)?.[1];
        if (col && /\bcheck\s*\(/.test(segment)) {
          inlineAutoNames.add(`${table.name}_${col}_check`);
        }
      }
      for (const name of inlineAutoNames) {
        if (explicitNames.has(name)) collisions.push(`${table.name}: ${name}`);
      }
    }
    expect(collisions).toEqual([]);
  });
});

describe("schema contract: agent_surface enum vs harness check", () => {
  // Catches Batch-7 drift: a new enum value (claude-managed-agent) that the
  // agent_harness_profiles.surface CHECK constraint still rejected.
  it("agent_harness_profiles_surface_check allows every agent_surface enum value", () => {
    const enumValues = parseEnumValues("agent_surface");
    expect(enumValues.size).toBeGreaterThan(0);
    expect(enumValues.has("claude-managed-agent")).toBe(true);

    // Effective check = the last definition applied across migrations.
    const checkMatches = [...allSql.matchAll(/agent_harness_profiles_surface_check\s+check\s*\(\s*surface in\s*\(([^)]*)\)/g)];
    expect(checkMatches.length).toBeGreaterThan(0);
    const lastList = checkMatches[checkMatches.length - 1]![1]!;
    const allowed = new Set([...lastList.matchAll(/'([^']+)'/g)].map((m) => m[1]!));

    const missing = [...enumValues].filter((v) => !allowed.has(v));
    expect(missing).toEqual([]);
  });
});

describe("schema contract: harness profile enforcement posture", () => {
  it("pins legacy rows to advisory before changing the default", () => {
    expect(allSql).toContain("update agent_harness_profiles");
    expect(allSql).toContain("jsonb_set(rules, '{enforcement}', '\"advisory\"'::jsonb, true)");
    expect(allSql).toContain("where not (rules ? 'enforcement')");
  });

  it("defaults new agent_harness_profiles rows to binding enforcement", () => {
    const defaultMatches = [...allSql.matchAll(/alter column rules set default '([\s\S]*?)'::jsonb/g)];
    expect(defaultMatches.length).toBeGreaterThan(0);
    const lastDefault = defaultMatches[defaultMatches.length - 1]![1]!;
    expect(lastDefault).toContain('"enforcement": "binding"');
  });
});

describe("schema contract: hook_event_name enum vs HookEventName (dogfood-recon R6)", () => {
  // Catches live drift where code emits a hook event before the durable enum can
  // persist it. allSql is lowercased, so compare lowercased.
  it("represents every HookEventName the code can emit", () => {
    const enumValues = parseEnumValues("hook_event_name");
    expect(enumValues.size).toBeGreaterThan(0);
    const missing = HOOK_EVENT_NAMES.map((v) => v.toLowerCase()).filter((v) => !enumValues.has(v));
    expect(missing).toEqual([]);
  });

  it("does not define hook_event_name enum values the TypeScript union cannot emit", () => {
    const enumValues = parseEnumValues("hook_event_name");
    const codeValues = new Set(HOOK_EVENT_NAMES.map((value) => value.toLowerCase()));
    const extra = [...enumValues].filter((value) => !codeValues.has(value)).sort();
    expect(extra).toEqual([]);
  });

  it("includes PreCompact and the Codex/subagent lifecycle events", () => {
    const enumValues = parseEnumValues("hook_event_name");
    for (const event of ["PreCompact", "PostCompact", "PermissionRequest", "SubagentStart", "SubagentStop"]) {
      expect(enumValues.has(event.toLowerCase()), `${event} missing from hook_event_name enum`).toBe(true);
    }
  });

  it("includes document lifecycle events emitted by document mutations", () => {
    const enumValues = parseEnumValues("hook_event_name");
    for (const event of ["DocumentCreated", "DocumentChanged"]) {
      expect(enumValues.has(event.toLowerCase()), `${event} missing from hook_event_name enum`).toBe(true);
    }
  });
});

describe("schema contract: skill_forge_action enum vs emitted cluster actions", () => {
  it("accepts every Skill Forge action the TypeScript aggregation can persist", () => {
    const enumValues = parseEnumValues("skill_forge_action");
    expect(enumValues.size).toBeGreaterThan(0);

    for (const action of [
      "update-loaded-skill",
      "update-existing-skill",
      "add-support-file",
      "create-umbrella-skill",
      "merge-into-umbrella",
      "create-cross-actor-skill",
      "record-no-skill"
    ]) {
      expect(enumValues.has(action), `${action} missing from skill_forge_action enum`).toBe(true);
    }
  });
});

describe("schema contract: facts supersession + provenance columns (Org-Mind keystone)", () => {
  // The forward-only migration 20260627000100 adds the supersession linkage + the agent-confirmed
  // / inferred provenance discriminator. A schema-contract assertion ships with every schema change.
  it("declares the supersedes + provenance columns on facts", () => {
    const cols = tableColumns.get("facts");
    expect(cols, "facts table should be parsed").toBeTruthy();
    expect(cols!.has("supersedes")).toBe(true);
    expect(cols!.has("provenance")).toBe(true);
  });

  it("INV3: entity_type stays open text with NO check/enum constraint", () => {
    // provenance is a closed 2-value discriminator at the DB boundary...
    expect(allSql).toContain("facts_provenance_check");
    expect(allSql).toContain("provenance in ('confirmed', 'inferred')");
    // ...but entity_type must remain a bare label (no facts_entity_type check / enum).
    expect(allSql).not.toMatch(/facts_entity_type_check/);
  });

  it("persistFact writes provenance + supersedes to columns that exist", () => {
    const anchor = combinedStoreSource.indexOf("export async function persistFact");
    expect(anchor).toBeGreaterThan(-1);
    const window = combinedStoreSource.slice(anchor, anchor + 1200);
    const upsertStart = window.indexOf('ctx.upsert("facts"');
    expect(upsertStart).toBeGreaterThan(-1);
    const upsertBlock = window.slice(upsertStart);
    expect(upsertBlock).toMatch(/provenance:/);
    expect(upsertBlock).toMatch(/supersedes:/);
    const cols = tableColumns.get("facts");
    expect(cols!.has("provenance")).toBe(true);
    expect(cols!.has("supersedes")).toBe(true);
  });

  it("Tier-2 grounding rail: facts.source_receipt_id column + persist wiring (no hardcoded null)", () => {
    const cols = tableColumns.get("facts");
    expect(cols!.has("source_receipt_id")).toBe(true);
    // FK into the receipt ledger, on delete set null so retiring a receipt never deletes the truth.
    expect(allSql).toMatch(/source_receipt_id uuid references tool_call_receipts\(id\) on delete set null/);
    // persistFact must write the FactRecord's grounding pointer, not the historical hardcoded null.
    const anchor = combinedStoreSource.indexOf("export async function persistFact");
    const upsertBlock = combinedStoreSource.slice(anchor, anchor + 1200);
    expect(upsertBlock).toMatch(/source_receipt_id: fact\.sourceReceiptId/);
  });
});

describe("schema contract: self-improvement v2 history tables (P4)", () => {
  it("declares append-only skill_outcome_events with scoped refs and outcome values", () => {
    const cols = tableColumns.get("skill_outcome_events");
    expect(cols, "skill_outcome_events table should be parsed").toBeTruthy();
    for (const col of [
      "workspace_id",
      "project_id",
      "owner_id",
      "scope",
      "skill_id",
      "outcome",
      "recorded_at",
      "session_id",
      "run_id",
      "receipt_id",
      "inferred",
      "note",
      "created_at"
    ]) {
      expect(cols!.has(col), `skill_outcome_events.${col}`).toBe(true);
    }
    expect(allSql).toContain("outcome in ('helped', 'neutral', 'misled', 'stale')");
    expect(allSql).toContain("skill_outcome_events_scope_check");
    expect(allSql).toContain("create trigger skill_outcome_events_update_guard");
    expect(allSql).toContain("create trigger skill_outcome_events_delete_guard");
    expect(allSql).toContain("create trigger skill_outcome_events_truncate_guard");
  });

  it("adds transition audit columns to skill_improvements", () => {
    const cols = tableColumns.get("skill_improvements");
    expect(cols, "skill_improvements table should be parsed").toBeTruthy();
    for (const col of ["in_progress_at", "resolved_at", "dismissed_at", "decision_receipt_id"]) {
      expect(cols!.has(col), `skill_improvements.${col}`).toBe(true);
    }
    expect(allSql).toContain("decision_receipt_id uuid references tool_call_receipts(id) on delete set null");
    expect(supabaseStoreSrc).toContain("in_progress_at: recommendation.inProgressAt");
    expect(supabaseStoreSrc).toContain("resolved_at: recommendation.resolvedAt");
    expect(supabaseStoreSrc).toContain("dismissed_at: recommendation.dismissedAt");
    expect(supabaseStoreSrc).toContain("decision_receipt_id:");
  });

  it("declares append-only health_score_snapshots with honest JSON payloads", () => {
    const cols = tableColumns.get("health_score_snapshots");
    expect(cols, "health_score_snapshots table should be parsed").toBeTruthy();
    for (const col of [
      "workspace_id",
      "project_id",
      "owner_id",
      "scope",
      "axes",
      "missing_signals",
      "score_version",
      "computed_at",
      "created_at"
    ]) {
      expect(cols!.has(col), `health_score_snapshots.${col}`).toBe(true);
    }
    expect(allSql).toContain("health_score_snapshots_axes_object");
    expect(allSql).toContain("health_score_snapshots_missing_signals_array");
    expect(allSql).toContain("create trigger health_score_snapshots_update_guard");
    expect(allSql).toContain("create trigger health_score_snapshots_delete_guard");
    expect(allSql).toContain("create trigger health_score_snapshots_truncate_guard");
  });

  it("enables RLS and refresh ordering for the v2 history tables", () => {
    expect(allSql).toContain("alter table skill_outcome_events enable row level security");
    expect(allSql).toContain('create policy "read skill outcome events" on skill_outcome_events');
    expect(allSql).toContain('create policy "write skill outcome events" on skill_outcome_events for insert');
    expect(allSql).toContain("alter table health_score_snapshots enable row level security");
    expect(allSql).toContain('create policy "read health score snapshots" on health_score_snapshots');
    expect(allSql).toContain('create policy "write health score snapshots" on health_score_snapshots for insert');
    expect(supabaseRefreshConfigSrc).toContain('skill_outcome_events: "recorded_at"');
    expect(supabaseRefreshConfigSrc).toContain('health_score_snapshots: "computed_at"');
  });

  it("keeps Supabase v2 writes default-off behind SERAI_SCHEMA_V2_WRITES", () => {
    expect(supabaseStoreSrc).toMatch(/from "\.\.?\/schema-v2\.js"/);
    expect(supabaseStoreSrc).toMatch(/if \(schemaV2WritesEnabled\(\)\) (?:this|ctx)\.enqueue\(\(\) => (?:(?:this\.)?persistSkillOutcomeEvent|persistSkillOutcomeEvent\(ctx, event\))/);
    expect(supabaseStoreSrc).toMatch(/if \(schemaV2WritesEnabled\(\)\) (?:this|ctx)\.enqueue\(\(\) => (?:(?:this\.)?persistHealthScoreSnapshot|persistHealthScoreSnapshot\(ctx, snapshot\))/);
    expect(supabaseStoreSrc).toContain("if (schemaV2WritesEnabled()) {");
    // upsert + ignoreDuplicates since the mirror-outbox capture (evidence model v2):
    // a drain retry replays the same deterministic row id and must no-op, not wedge.
    expect(supabaseStoreSrc).toMatch(/(?:this|ctx)\.client\.from\("skill_outcome_events"\)\.upsert\(row, \{ onConflict: "id", ignoreDuplicates: true \}\)/);
    expect(supabaseStoreSrc).toMatch(/(?:this|ctx)\.client\.from\("health_score_snapshots"\)\.insert\(row\)/);
    expect(hostIntegrationSrc).not.toContain("schemaV2WritesEnabled");
    expect(cliSrc).not.toContain("schemaV2WritesEnabled");
    expect(cliSrc).not.toContain("SERAI_SCHEMA_V2_WRITES_ENV");
    expect(cliSrc).toContain("runtimeStore.appendHealthScoreSnapshot(createHealthScoreSnapshot(projection))");
  });
});

describe("schema contract: worklog v1", () => {
  it("declares append-only worklog_entries with scoped refs and kind values", () => {
    const cols = tableColumns.get("worklog_entries");
    expect(cols, "worklog_entries table should be parsed").toBeTruthy();
    for (const col of [
      "workspace_id",
      "project_id",
      "owner_id",
      "scope",
      "actor_id",
      "surface",
      "session_id",
      "kind",
      "title",
      "summary",
      "refs",
      "recorded_at",
      "created_at"
    ]) {
      expect(cols!.has(col), `worklog_entries.${col}`).toBe(true);
    }
    expect(allSql).toContain("kind in ('decision', 'milestone', 'direction')");
    expect(allSql).toContain("worklog_entries_scope_check");
    expect(allSql).toContain("create trigger worklog_entries_update_guard");
    expect(allSql).toContain("create trigger worklog_entries_delete_guard");
    expect(allSql).toContain("create trigger worklog_entries_truncate_guard");
  });

  it("enables insert-only RLS and store insert persistence for worklog entries", () => {
    expect(allSql).toContain("alter table worklog_entries enable row level security");
    expect(allSql).toContain('create policy "read worklog entries" on worklog_entries for select using (can_read_workspace(workspace_id))');
    expect(allSql).toContain('create policy "write worklog entries" on worklog_entries for insert');
    expect(allSql).toContain("forbid_worklog_entry_mutation");
    expect(allSql).toContain("forbid_worklog_entry_delete");
    expect(supabaseStoreSrc).toMatch(/ctx\.client\.from\("worklog_entries"\)\.insert\(row\)/);
    expect(supabaseStoreSrc).not.toMatch(/ctx\.upsert\("worklog_entries"/);
  });
});

describe("schema contract: metric snapshot spine", () => {
  it("declares the scoped append-only table, indexes, source values, and insert-only RLS", () => {
    const cols = tableColumns.get("metric_snapshots");
    expect(cols, "metric_snapshots table should be parsed").toBeTruthy();
    for (const col of [
      "workspace_id",
      "project_id",
      "metric_key",
      "dims",
      "value",
      "window",
      "code_version",
      "tuning_version",
      "run_ref",
      "source",
      "recorded_at"
    ]) {
      expect(cols!.has(col), `metric_snapshots.${col}`).toBe(true);
    }
    expect(allSql).toContain("source in ('projection', 'bench', 'manual')");
    expect(allSql).toContain("metric_snapshots_workspace_key_recorded_idx");
    expect(allSql).toContain("metric_snapshots_dims_idx");
    expect(allSql).toContain("metric_snapshots_update_guard");
    expect(allSql).toContain("metric_snapshots_delete_guard");
    expect(allSql).toContain("metric_snapshots_truncate_guard");
    expect(allSql).toContain("alter table public.metric_snapshots enable row level security");
    expect(allSql).toContain('create policy "read metric snapshots" on public.metric_snapshots for select using (can_read_workspace(workspace_id))');
    expect(allSql).toContain('create policy "write metric snapshots" on public.metric_snapshots for insert with check (can_write_workspace(workspace_id))');
    expect(supabaseRefreshConfigSrc).toContain('metric_snapshots: "recorded_at"');
    expect(supabaseStoreSrc).toMatch(/ctx\.client\.from\("metric_snapshots"\)\.insert\(row\)/);
    expect(supabaseStoreSrc).not.toMatch(/ctx\.upsert\("metric_snapshots"/);
  });

  it("registers a real scheduler target across SQL and TypeScript surfaces", () => {
    expect(allSql).toContain("alter type workflow_schedule_target_kind add value if not exists 'metric-snapshot'");
    expect(allSql).toContain("target_kind::text = 'metric-snapshot'");
    expect(readFileSync(join(here, "..", "src", "types", "enums.ts"), "utf8")).toContain('"metric-snapshot"');
    expect(readFileSync(join(here, "..", "..", "..", "apps", "cli", "src", "cli-enums.ts"), "utf8")).toContain('"metric-snapshot"');
    expect(readFileSync(join(here, "..", "..", "..", "apps", "mcp-server", "src", "server-context.ts"), "utf8")).toContain('"metric-snapshot"');
    expect(readFileSync(join(here, "..", "src", "scheduler-runners.ts"), "utf8")).toContain('claimedSchedule.targetKind === "metric-snapshot"');
  });

  it("keeps append-only snapshots rehomeable only inside a pending claim_agent transaction", () => {
    const guard = migrationSqlByName.get("20260711195223_metric_snapshot_claim_rehome_guard.sql");
    expect(guard, "forward-only metric snapshot rehome guard migration").toBeTruthy();
    expect(guard).toContain("create or replace function public.forbid_metric_snapshot_mutation()");
    expect(guard).toContain("to_jsonb(new) - 'workspace_id' - 'project_id'");
    expect(guard).toContain("current_setting('serai.allow_version_ledger_rehome', true) = 'on'");
    expect(guard).toContain("enrollment.provisional_workspace_id = old.workspace_id");
    expect(guard).toContain("enrollment.status = 'pending'");
    expect(guard).toContain("using errcode = '23514'");
  });
});

describe("schema contract: SupabaseHubStore policy_decision_events persist", () => {
  // Catches the camelCase/snake_case drift where persistPolicyDecisionEvent wrote an
  // owner_id column that policy_decision_events does not have.
  it("policy_decision_events table has no owner_id column", () => {
    const cols = tableColumns.get("policy_decision_events");
    expect(cols, "policy_decision_events table should be parsed").toBeTruthy();
    expect(cols!.has("owner_id")).toBe(false);
  });

  it("the policy_decision_events upsert does not write owner_id", () => {
    const anchor = supabaseStoreSrc.indexOf('.from("policy_decision_events")');
    expect(anchor).toBeGreaterThan(-1);
    // The upsert object literal follows the .from(...) anchor; inspect a generous window.
    const window = supabaseStoreSrc.slice(anchor, anchor + 1600);
    const upsertStart = window.indexOf(".upsert(");
    expect(upsertStart).toBeGreaterThan(-1);
    const upsertBlock = window.slice(upsertStart, window.indexOf(".select(", upsertStart));
    expect(upsertBlock).not.toMatch(/owner_id/);
  });
});

describe("schema contract: workspace setup progress (E3)", () => {
  it("declares the workspace_setup_progress table and supported step/status values", () => {
    const cols = tableColumns.get("workspace_setup_progress");
    expect(cols, "workspace_setup_progress table should be parsed").toBeTruthy();
    for (const col of [
      "workspace_id",
      "project_id",
      "owner_id",
      "scope",
      "step_key",
      "position",
      "status",
      "completed_at",
      "receipt_id",
      "created_at",
      "updated_at"
    ]) {
      expect(cols!.has(col), `workspace_setup_progress.${col}`).toBe(true);
    }
    expect(allSql).toContain("'create_project'");
    expect(allSql).toContain("'view_receipt'");
    expect(allSql).toContain("'complete'");
    expect(allSql).toContain("workspace_setup_progress_step_unique");
  });

  it("allows setup steps in the resource-version kind enum", () => {
    expect(allSql).toContain("alter type resource_version_kind add value if not exists 'workspace-setup-step'");
  });

  it("SupabaseHubStore persists and hydrates setup progress rows", () => {
    const persistAnchor = supabaseStoreSrc.indexOf("async function persistWorkspaceSetupStep");
    expect(persistAnchor).toBeGreaterThan(-1);
    const persistBlock = supabaseStoreSrc.slice(persistAnchor, persistAnchor + 2400);
    expect(persistBlock).toContain('ctx.upsert("workspace_setup_progress"');
    for (const col of ["step_key:", "position:", "status:", "completed_at:", "receipt_id:"]) {
      expect(persistBlock, `persistWorkspaceSetupStep writes ${col}`).toContain(col);
    }

    expect(supabaseStoreSrc).toMatch(/(?:this|ctx)\.selectWindowedRows\("workspace_setup_progress"/);
    expect(supabaseStoreSrc).toMatch(/workspaceSetupSteps\.map\((?:this\.)?mapWorkspaceSetupStepRow\)/);
    expect(supabaseStoreSrc).toContain('stepKey: String(row.step_key)');
    expect(supabaseStoreSrc).toContain('receiptId: getRowString(row, "receipt_id")');
  });

  it("agent enrollment rehome registry includes setup progress", () => {
    expect(allSql).toContain("'workspace_setup_progress'");
  });
});

describe("schema contract: fan-out linkage columns persist + hydrate (P1-3)", () => {
  const linkageCols = ["fan_out_group_id", "parent_task_id", "context_snapshot_id"];

  it.each(["workflow_tasks", "delegation_records"])("%s declares the fan-out linkage columns", (table) => {
    const cols = tableColumns.get(table);
    expect(cols, `${table} table should be parsed`).toBeTruthy();
    for (const col of linkageCols) {
      expect(cols!.has(col), `${table}.${col}`).toBe(true);
    }
  });

  it("persistWorkflowTask writes the linkage columns to the upsert payload", () => {
    const anchor = supabaseStoreSrc.indexOf("export async function persistWorkflowTask");
    expect(anchor).toBeGreaterThan(-1);
    const block = supabaseStoreSrc.slice(anchor, anchor + 6500);
    for (const col of linkageCols) {
      expect(block, `workflow_tasks upsert writes ${col}`).toContain(`${col}:`);
    }
    expect(block, "workflow_tasks row is persisted").toContain('.from("workflow_tasks").upsert(row');
  });

  it("persistDelegationRecord writes the linkage columns to the upsert payload", () => {
    const anchor = supabaseStoreSrc.indexOf('ctx.upsert("delegation_records"');
    expect(anchor).toBeGreaterThan(-1);
    const block = supabaseStoreSrc.slice(anchor, anchor + 2600);
    for (const col of linkageCols) {
      expect(block, `delegation_records upsert writes ${col}`).toContain(`${col}:`);
    }
  });

  it("the row mappers hydrate the linkage fields back from the row", () => {
    expect(supabaseStoreSrc).toContain('fanOutGroupId: getRowString(row, "fan_out_group_id")');
    expect(supabaseStoreSrc).toContain('parentTaskId: getRowString(row, "parent_task_id")');
    expect(supabaseStoreSrc).toContain('contextSnapshotId: getRowString(row, "context_snapshot_id")');
  });
});

describe("schema contract: trigger dispatch linkage round-trips (T1-14)", () => {
  it("inbound_events declares the workflow_task_id dispatch back-link column", () => {
    const cols = tableColumns.get("inbound_events");
    expect(cols, "inbound_events table should be parsed").toBeTruthy();
    expect(cols!.has("workflow_task_id"), "inbound_events.workflow_task_id").toBe(true);
  });

  it("workflow_tasks declares the inbound_event_id + trigger_id ingress back-link columns", () => {
    const cols = tableColumns.get("workflow_tasks");
    expect(cols, "workflow_tasks table should be parsed").toBeTruthy();
    expect(cols!.has("inbound_event_id"), "workflow_tasks.inbound_event_id").toBe(true);
    expect(cols!.has("trigger_id"), "workflow_tasks.trigger_id").toBe(true);
  });

  it("persistInboundEvent writes workflow_task_id to the upsert payload", () => {
    const anchor = supabaseStoreSrc.indexOf("export async function persistInboundEvent");
    expect(anchor).toBeGreaterThan(-1);
    const block = supabaseStoreSrc.slice(anchor, anchor + 2600);
    expect(block, "inbound_events upsert writes workflow_task_id").toContain("workflow_task_id:");
  });

  it("persistWorkflowTask writes inbound_event_id + trigger_id to the upsert payload", () => {
    const anchor = supabaseStoreSrc.indexOf("export async function persistWorkflowTask");
    expect(anchor).toBeGreaterThan(-1);
    const block = supabaseStoreSrc.slice(anchor, anchor + 6500);
    expect(block, "workflow_tasks upsert writes inbound_event_id").toContain("inbound_event_id:");
    expect(block, "workflow_tasks upsert writes trigger_id").toContain("trigger_id:");
    expect(block, "workflow_tasks row is persisted").toContain('.from("workflow_tasks").upsert(row');
  });

  it("the row mappers hydrate the triad back from the rows", () => {
    expect(supabaseStoreSrc).toContain('workflowTaskId: getRowString(row, "workflow_task_id")');
    expect(supabaseStoreSrc).toContain('inboundEventId: getRowString(row, "inbound_event_id")');
    expect(supabaseStoreSrc).toContain('triggerId: getRowString(row, "trigger_id")');
  });

  it("the inbound_events persist path inserts once and updates dispatch state by idempotency", () => {
    // The redelivery/dispatch conflict must keep the first row id stable, then UPDATE mutable
    // dispatch columns by the inbound idempotency tuple. Pin both halves so a future refactor
    // cannot go back to primary-key-changing upserts or silent stale 'received' rows.
    const conflictTarget = '"workspace_id,project_id,source_provider,source_event,idempotency_key"';
    const anchor = supabaseStoreSrc.indexOf("export async function persistInboundEvent");
    expect(anchor).toBeGreaterThan(-1);
    const block = supabaseStoreSrc.slice(anchor, anchor + 10000);
    const targetIdx = block.indexOf(conflictTarget);
    expect(targetIdx, "inbound_events upsert pins the idempotency conflict target").toBeGreaterThan(-1);
    expect(block, "inbound_events conflict insert keeps the first row id").toContain("ignoreDuplicates: true");
    expect(block, "dispatched rows update mutable dispatch columns after insert-once").toMatch(
      /(?:this|ctx)\.client\s+\.from\("inbound_events"\)\s+\.update\(update\)/
    );
    const dispatchedStart = block.indexOf('    if (event.status === "dispatched" && accepted.data.status === "dispatched") {');
    const dispatchedEnd = block.indexOf('\n  }\n  if (event.status === "received")', dispatchedStart);
    expect(dispatchedStart).toBeGreaterThan(-1);
    expect(dispatchedEnd).toBeGreaterThan(dispatchedStart);
    expect(block.slice(dispatchedStart, dispatchedEnd).trim(), "dispatched persistence only adds evidence or atomically fills missing linkage").toBe(`if (event.status === "dispatched" && accepted.data.status === "dispatched") {
      const diagnostics = inboundEventDiagnosticReceiptIds(event);
      const references = acceptedMetadata.triggerDiagnosticReceiptIds;
      if (references !== undefined && !Array.isArray(references)) return;
      const repair: DbRecord = {};
      if (row.workflow_task_id && row.dispatched_at) {
        if (accepted.data.workflow_task_id == null) repair.workflow_task_id = row.workflow_task_id;
        if (accepted.data.dispatched_at == null) repair.dispatched_at = row.dispatched_at;
      }
      if (!diagnostics.length && !Object.keys(repair).length) return;
      const merged = [...new Set([...(references ?? []), ...diagnostics])];
      const metadata = diagnostics.length ? { ...acceptedMetadata, triggerDiagnosticReceiptIds: merged.slice(-32),
        ...(merged.length > 32 || event.metadata?.triggerDiagnosticReceiptsTruncated === true
          ? { triggerDiagnosticReceiptsTruncated: true } : {}) } : acceptedMetadata;
      // A dispatched replay may add evidence or fill missing linkage, never clear or
      // replace a committed link/time. The RPC applies the same missing-link repair.
      // Compare the entire accepted metadata inside UPDATE: a racing dispatch/diagnostic
      // writer must win without losing its receipt pointers or diagnostic references.
      ctx.recordStoreWrite("inbound_events", "update");
      let diagnosticQuery = ctx.client.from("inbound_events").update({ ...repair, metadata })
        .eq("id", row.id as string).eq("workspace_id", row.workspace_id as string)
        .eq("status", "dispatched").eq("metadata", stableJson(acceptedMetadata));
      if (repair.workflow_task_id) diagnosticQuery = diagnosticQuery.is("workflow_task_id", null);
      if (repair.dispatched_at) diagnosticQuery = diagnosticQuery.is("dispatched_at", null);
      diagnosticQuery = row.project_id === null ? diagnosticQuery.is("project_id", null)
        : diagnosticQuery.eq("project_id", row.project_id as string);
      const { error } = await diagnosticQuery;
      if (error) throw new Error(\`inbound_events diagnostic update failed: \${error.message}\`);
      return;
    }`);
    const receivedStart = block.indexOf('  if (event.status === "received") {');
    const dispatchStart = block.indexOf("\n  // Failed/discarded", receivedStart);
    expect(receivedStart).toBeGreaterThan(-1);
    expect(dispatchStart).toBeGreaterThan(receivedStart);
    expect(block.slice(receivedStart, dispatchStart).trim(), "received redeliveries only update evidence on received rows, then return").toBe(`if (event.status === "received") {
    if (!inboundEventDiagnosticReceiptIds(event).length) return;
    // Accepted bytes are immutable on this path. Only hub-owned evidence references
    // need updating when a rejected replay or interruption leaves the row received.
    ctx.recordStoreWrite("inbound_events", "update");
    let metadataQuery = ctx.client.from("inbound_events").update({ metadata: row.metadata })
      .eq("id", row.id as string).eq("workspace_id", row.workspace_id as string).eq("status", "received");
    metadataQuery = row.project_id === null ? metadataQuery.is("project_id", null)
      : metadataQuery.eq("project_id", row.project_id as string);
    const { error } = await metadataQuery;
    if (error) throw new Error(\`inbound_events diagnostic update failed: \${error.message}\`);
    return;
  }`);
    const lifecycleStart = block.indexOf("  // Failed/discarded", receivedStart);
    const lifecycleEnd = block.indexOf("\n}\n\nexport function mapInboundEventRow", lifecycleStart);
    expect(lifecycleEnd).toBeGreaterThan(lifecycleStart);
    expect(block.slice(lifecycleStart, lifecycleEnd).trim(), "lifecycle UPDATE enforces forward-only transitions atomically").toBe(`// Failed/discarded are terminal in dispatch admission; successful materialization
  // consumes received/queued rows. Dispatched linkage only permits the repair above.
  const previousStatuses = event.status === "queued" ? ["received", "queued"]
    : event.status === "dispatched" ? ["received", "queued"]
    : ["received", "queued", event.status];
  const update: DbRecord = {
    status: row.status,
    orphaned: row.orphaned,
    queued_at: row.queued_at,
    dispatched_at: row.dispatched_at,
    failed_at: row.failed_at,
    workflow_task_id: row.workflow_task_id,
    replay_of_event_id: row.replay_of_event_id,
    error: row.error,
    metadata: row.metadata
  };
  ctx.recordStoreWrite("inbound_events", "update");
  let updateQuery = ctx.client
    .from("inbound_events")
    .update(update)
    // An ignored natural-key conflict never authorizes a different proposal row to
    // rewrite acceptance. Input/registration columns are immutable on lifecycle writes.
    .eq("id", row.id as string)
    .eq("workspace_id", row.workspace_id as string)
    .eq("source_provider", row.source_provider as string)
    .eq("source_event", row.source_event as string)
    .eq("idempotency_key", row.idempotency_key as string)
    .in("status", previousStatuses);
  updateQuery = row.project_id === null
    ? updateQuery.is("project_id", null)
    : updateQuery.eq("project_id", row.project_id as string);
  const { error } = await updateQuery;
  if (error) throw new Error(\`inbound_events dispatch update failed: \${error.message}\`);`);
  });

  it("persistWorkflowTask repairs duplicate triggered-run linkage by stable idempotency", () => {
    const anchor = supabaseStoreSrc.indexOf("export async function persistWorkflowTask");
    expect(anchor).toBeGreaterThan(-1);
    const block = supabaseStoreSrc.slice(anchor, anchor + 9000);
    expect(block).toContain('task.kind !== "triggered-run"');
    expect(block).toContain("isUniqueViolationError(error)");
    expect(block).toContain('workflow_tasks idempotency lookup failed');
    expect(block).toContain("repair.inbound_event_id");
    expect(block).toContain("repair.trigger_id");
  });
});

describe("schema contract: workflow task receipt FK guard", () => {
  it("carries workflow task receipt FKs behind their ledger write dependencies", () => {
    const appendAnchor = supabaseStoreSrc.indexOf("export function appendWorkflowTask");
    const persistAnchor = supabaseStoreSrc.indexOf("export async function persistWorkflowTask");
    expect(appendAnchor).toBeGreaterThan(-1);
    expect(persistAnchor).toBeGreaterThan(-1);
    const appendBlock = supabaseStoreSrc.slice(appendAnchor, persistAnchor);
    const persistBlock = supabaseStoreSrc.slice(persistAnchor, persistAnchor + 9000);

    expect(appendBlock).toContain("receiptDependentEnqueueOptions(");
    expect(appendBlock).toContain("[task.receiptId, task.resultReceiptId]");
    expect(persistBlock).toContain("const durableReceiptColumn");
    expect(persistBlock).toContain("...(receiptId ? { receipt_id: receiptId } : {})");
    expect(persistBlock).toContain("...(resultReceiptId ? { result_receipt_id: resultReceiptId } : {})");
    // Receipt-less rows stay writable (legacy/replay tolerance) but must never fall through
    // to a write that could overwrite a durable receipt link with NULL.
    expect(persistBlock).toContain("workflow_tasks receipt-preserving upsert failed");
    expect(persistBlock).not.toContain("ctx.resolvePersistedReceiptId(task.receiptId)");
    expect(persistBlock).not.toContain("receipt_id: receiptId ?? null");
  });

  it("keeps the persisted-receipt alias mechanism alive for its remaining repository consumers", () => {
    // Restored pins (dropped by the sec1-0820 rec lane, still load-bearing): datasets.ts,
    // operations.ts, receipts.ts, and refresh.ts still route receipt aliasing through the
    // persistedReceiptIds set and resolvePersistedReceiptId.
    expect(supabaseStoreSrc).toContain("private readonly persistedReceiptIds = new Set<string>()");
    expect(supabaseStoreSrc).toContain("private resolvePersistedReceiptId(value: UUID): UUID | undefined");
    expect(supabaseStoreSrc).toMatch(/(this|ctx)\.persistedReceiptIds\.add\(stored\.id\)/);
  });
});

describe("schema contract: workflow task claim leases (SER-H9)", () => {
  const claimCols = ["version", "claimed_by_actor_id", "claim_token", "claim_lease_expires_at"];

  it("workflow_tasks declares durable claim lease columns", () => {
    const cols = tableColumns.get("workflow_tasks");
    expect(cols, "workflow_tasks table should be parsed").toBeTruthy();
    for (const col of claimCols) {
      expect(cols!.has(col), `workflow_tasks.${col}`).toBe(true);
    }
    expect(allSql).toContain("workflow_tasks_claimable_idx");
    expect(allSql).toContain("workflow_tasks_active_claim_idx");
  });

  it("SupabaseHubStore persists and hydrates claim lease fields", () => {
    const anchor = supabaseStoreSrc.indexOf("export async function persistWorkflowTask");
    expect(anchor).toBeGreaterThan(-1);
    const block = supabaseStoreSrc.slice(anchor, anchor + 6500);
    for (const col of claimCols) {
      expect(block, `workflow_tasks upsert writes ${col}`).toContain(`${col}:`);
    }
    expect(supabaseStoreSrc).toContain('claimedByActorId: getRowString(row, "claimed_by_actor_id")');
    expect(supabaseStoreSrc).toContain('claimToken: getRowString(row, "claim_token")');
    expect(supabaseStoreSrc).toContain('claimLeaseExpiresAt: getRowString(row, "claim_lease_expires_at")');
  });
});

describe("schema contract: workflow schedule run leases (SER-H22)", () => {
  const claimCols = ["version", "claimed_by_actor_id", "claim_token", "claim_lease_expires_at", "claim_due_at"];

  it("workflow_schedules declares durable run lease columns", () => {
    const cols = tableColumns.get("workflow_schedules");
    expect(cols, "workflow_schedules table should be parsed").toBeTruthy();
    for (const col of claimCols) {
      expect(cols!.has(col), `workflow_schedules.${col}`).toBe(true);
    }
    expect(allSql).toContain("workflow_schedules_due_claimable_idx");
    expect(allSql).toContain("workflow_schedules_active_claim_idx");
  });

  it("SupabaseHubStore persists and hydrates schedule lease fields", () => {
    const anchor = supabaseStoreSrc.indexOf("export async function persistWorkflowSchedule");
    expect(anchor).toBeGreaterThan(-1);
    const block = supabaseStoreSrc.slice(anchor, anchor + 4200);
    for (const col of claimCols) {
      expect(block, `workflow_schedules upsert writes ${col}`).toContain(`${col}:`);
    }
    const mapperAnchor = supabaseStoreSrc.indexOf("export function mapWorkflowScheduleRow");
    expect(mapperAnchor).toBeGreaterThan(-1);
    const mapperBlock = supabaseStoreSrc.slice(mapperAnchor, mapperAnchor + 2200);
    expect(mapperBlock).toContain('claimedByActorId: getRowString(row, "claimed_by_actor_id")');
    expect(mapperBlock).toContain('claimToken: getRowString(row, "claim_token")');
    expect(mapperBlock).toContain('claimLeaseExpiresAt: getRowString(row, "claim_lease_expires_at")');
    expect(mapperBlock).toContain('claimDueAt: getRowString(row, "claim_due_at")');
  });
});

describe("schema contract: SupabaseHubStore persists + hydrates seat_templates (P1-4)", () => {
  it("the seat_templates table exists", () => {
    expect(tableNames.has("seat_templates")).toBe(true);
  });

  it("appendSeatTemplate enqueues a durable persist (not just an in-memory push)", () => {
    expect(supabaseStoreSrc).toMatch(/(?:this\.enqueue\(\(\) => this\.persistSeatTemplate\(template\)\)|ctx\.enqueue\(\(\) => persistSeatTemplate\(ctx, template\)\))/);
  });

  it("persistSeatTemplate upserts the seat_templates row", () => {
    expect(supabaseStoreSrc).toMatch(/(?:this|ctx)\.upsert\("seat_templates"/);
  });

  it("refresh hydrates seat_templates back into the dataset", () => {
    expect(supabaseStoreSrc).toMatch(/(?:this|ctx)\.selectWindowedRows\("seat_templates"/);
    expect(supabaseStoreSrc).toMatch(/(?:this|ctx)\.dataset\.seatTemplates = seatTemplates\.map\((?:this\.)?mapSeatTemplateRow\)/);
  });
});

describe("schema contract: workspace default sharing mode (WS-B S5)", () => {
  it("declares workspaces.default_sharing_mode with a CHECK matching the mode vocabulary", () => {
    expect(tableColumns.get("workspaces")?.has("default_sharing_mode")).toBe(true);
    const matches = [
      ...allSql.matchAll(/workspaces_default_sharing_mode_check\s+check\s*\(\s*default_sharing_mode\s+in\s*\(([^)]*)\)/g)
    ];
    expect(matches.length).toBeGreaterThan(0);
    const values = [...matches[matches.length - 1]![1]!.matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(values).toEqual([...sharingModeValues]);
  });

  it("SupabaseHubStore persists and hydrates defaultSharingMode", () => {
    expect(supabaseStoreSrc).toContain("id, owner_id, slug, name, default_sharing_mode, settings, created_at");
    expect(supabaseStoreSrc).toContain("defaultSharingMode: normalizeSharingMode(row.default_sharing_mode)");
    expect(supabaseStoreSrc).toContain("default_sharing_mode: normalizeSharingMode(workspace.defaultSharingMode)");
  });
});

describe("schema contract: project-shared strict read flag (WS-B S6)", () => {
  it("requires a bound viewer project id for plain SQL project-shared narrowing", () => {
    const bodies = [
      ...allSql.matchAll(/create or replace function public\.can_read_resource\([\s\S]*?\)\s*returns boolean[\s\S]*?\$\$([\s\S]*?)\$\$/g)
    ];
    const latestBody = bodies.at(-1)?.[1] ?? "";

    expect(latestBody).toContain("public.can_admin_workspace(target_workspace_id)");
    expect(latestBody).toContain("current_setting('serai.viewer_project_id', true) = marking.project_id::text");
    expect(latestBody).not.toContain("not public.serai_strict_project_shared_reads_enabled()");
    expect(latestBody).not.toContain("project_members");
  });
});

describe("schema contract: confidential maxAudience ceiling (WS-B S7)", () => {
  it("declares resource_scope_bindings.max_audience and round-trips it through SupabaseHubStore", () => {
    expect(tableColumns.get("resource_scope_bindings")?.has("max_audience")).toBe(true);
    expect(allSql).toContain("resource_scope_bindings_max_audience_check");
    expect(allSql).toContain("resource_scope_bindings_audience_within_max_check");
    expect(supabaseStoreSrc).toContain("maxAudience: getRowString(row, \"max_audience\")");
    // The write keeps the durable ceiling: a marking without one carries the ceiling it re-read from
    // the stored row instead of nulling it, and only an explicit clear writes null.
    expect(supabaseStoreSrc).toContain("max_audience: maxAudience,");
    expect(supabaseStoreSrc).toContain("marking.maxAudience ?? (getRowString(existing ?? {}, \"max_audience\")");
  });

  it("makes the SQL read/viewer/write helpers ceiling-aware and blocks grant bypasses", () => {
    const latestCanRead = [
      ...allSql.matchAll(/create or replace function public\.can_read_resource\([\s\S]*?\)\s*returns boolean[\s\S]*?\$\$([\s\S]*?)\$\$/g)
    ].at(-1)?.[1] ?? "";
    const latestViewer = [
      ...allSql.matchAll(/create or replace function public\.can_read_resource_as_viewer\([\s\S]*?\)\s*returns boolean[\s\S]*?\$\$([\s\S]*?)\$\$/g)
    ].at(-1)?.[1] ?? "";
    const latestMutate = [
      ...allSql.matchAll(/create or replace function public\.can_mutate_resource\([\s\S]*?\)\s*returns boolean[\s\S]*?\$\$([\s\S]*?)\$\$/g)
    ].at(-1)?.[1] ?? "";
    const latestSkill = [
      ...allSql.matchAll(/create or replace function public\.can_read_skill_resource\([\s\S]*?\)\s*returns boolean[\s\S]*?\$\$([\s\S]*?)\$\$/g)
    ].at(-1)?.[1] ?? "";

    expect(latestCanRead).toContain("binding.max_audience");
    expect(latestCanRead).toContain("marking.max_audience is null or marking.max_audience = 'workspace-shared'");
    expect(latestCanRead).toContain("marking.seat_owner_id is not null");
    expect(latestCanRead).toContain("marking.seat_owner_id = auth.uid()");
    expect(latestCanRead).toContain("public.can_read_workspace(target_workspace_id)");
    expect(latestCanRead).toContain("from public.resource_share_grants grant_row");
    expect(latestCanRead).toContain("where marking.max_audience is not null");
    expect(latestViewer).toContain("viewer_privileged and (marking.max_audience is null or marking.max_audience = 'workspace-shared')");
    expect(latestViewer).toContain("and viewer_workspace_id = target_workspace_id");
    expect(latestMutate).toContain("binding.max_audience is not null");
    expect(latestMutate).toContain("binding.max_audience <> 'workspace-shared'");
    expect(latestMutate).toContain("and public.can_read_workspace(target_workspace_id)");
    expect(latestSkill).not.toContain("can_admin_workspace(target_workspace_id)");
    expect(latestSkill).toContain("public.can_read_resource(");
  });
});

describe("schema contract: confidential recovery paths (WS-B S8)", () => {
  it("lets workspace owner pierce ceilinged rows while keeping non-owner admin fallback ceiling-aware", () => {
    const latestCanRead = [
      ...allSql.matchAll(/create or replace function public\.can_read_resource\([\s\S]*?\)\s*returns boolean[\s\S]*?\$\$([\s\S]*?)\$\$/g)
    ].at(-1)?.[1] ?? "";
    const latestViewer = [
      ...allSql.matchAll(/create or replace function public\.can_read_resource_as_viewer\([\s\S]*?\)\s*returns boolean[\s\S]*?\$\$([\s\S]*?)\$\$/g)
    ].at(-1)?.[1] ?? "";
    const latestMutate = [
      ...allSql.matchAll(/create or replace function public\.can_mutate_resource\([\s\S]*?\)\s*returns boolean[\s\S]*?\$\$([\s\S]*?)\$\$/g)
    ].at(-1)?.[1] ?? "";

    expect(latestCanRead).toContain("workspace_row.owner_id = auth.uid()");
    expect(latestCanRead).toContain("and required_permission <> 'raw-io'");
    expect(latestCanRead).toContain("where (marking.max_audience is null or marking.max_audience = 'workspace-shared')");
    expect(latestViewer).toContain("workspace_row.owner_id = viewer_owner_id");
    expect(latestViewer).toContain("viewer_privileged and (marking.max_audience is null or marking.max_audience = 'workspace-shared')");
    expect(latestMutate).toContain("workspace_row.owner_id = auth.uid()");
    expect(latestMutate).toContain("binding.max_audience is not null");
    expect(latestMutate).toContain("binding.max_audience <> 'workspace-shared'");
  });
});

describe("schema contract: project-about context facet (WS-A S9)", () => {
  it("declares projects.about/updated_at and round-trips them through SupabaseHubStore", () => {
    expect(tableColumns.get("projects")?.has("about")).toBe(true);
    expect(tableColumns.get("projects")?.has("updated_at")).toBe(true);
    expect(supabaseStoreSrc).toContain("id, workspace_id, owner_id, slug, name, about, created_at, updated_at");
    expect(supabaseStoreSrc).toContain('about: getRowString(row, "about")');
    expect(supabaseStoreSrc).toContain('updatedAt: getRowString(row, "updated_at")');
    expect(supabaseStoreSrc).toContain("about: project.about ?? null");
    expect(supabaseStoreSrc).toContain("updated_at: project.updatedAt ?? null");
  });
});

describe("schema contract: inbound event idempotency", () => {
  it("scopes inbound idempotency by project inside a workspace", () => {
    const matches = [
      ...allSql.matchAll(/create unique index(?: if not exists)? inbound_events_idempotency_idx\s+on inbound_events\s*\(([\s\S]*?)\)\s*(nulls not distinct)?\s*;/g)
    ];
    expect(matches.length).toBeGreaterThan(0);
    const latestIndexColumns = matches[matches.length - 1]![1]!;
    const latestIndexNullSemantics = matches[matches.length - 1]![2];

    expect(latestIndexColumns).toContain("workspace_id");
    expect(latestIndexColumns).toMatch(/\bproject_id\b/);
    expect(latestIndexColumns).not.toContain("coalesce");
    expect(latestIndexColumns).toContain("source_provider");
    expect(latestIndexColumns).toContain("source_event");
    expect(latestIndexColumns).toContain("idempotency_key");
    expect(latestIndexColumns.indexOf("project_id")).toBeLessThan(latestIndexColumns.indexOf("source_provider"));
    expect(latestIndexNullSemantics).toBe("nulls not distinct");
    expect(supabaseStoreSrc).toContain('"workspace_id,project_id,source_provider,source_event,idempotency_key"');
  });
});

describe("schema contract: hot refresh indexes", () => {
  const workspaceProjectHotTables = [
    "agent_identities",
    "sessions",
    "resource_permissions",
    "document_revisions",
    "document_index_jobs",
    "capability_recipe_versions",
    "recipe_run_plans",
    "goal_resource_links"
  ] as const;

  it("indexes project-scoped refresh tables by workspace before project", () => {
    const missing = workspaceProjectHotTables.filter((table) => !hasIndexWithLeadingColumns(table, ["workspace_id", "project_id"]));
    expect(missing).toEqual([]);
  });

  it("indexes non-project hot filters on their leading lookup column", () => {
    const expected = [
      { table: "resource_share_grants", columns: ["workspace_id"] },
      { table: "resource_share_grants", columns: ["grantee_workspace_id"] },
      { table: "owner_api_keys", columns: ["owner_id"] }
    ] as const;

    const missing = expected.filter(({ table, columns }) => !hasIndexWithLeadingColumns(table, columns));
    expect(missing).toEqual([]);
  });
});

describe("schema contract: bench latency index retirement", () => {
  it("drops only the two repeatedly unscanned bench indexes and retains the once-measured session lookup", () => {
    const migration = migrationSqlByName.get(
      "20260823200200_drop_dead_bench_latency_spans_indexes.sql"
    );
    expect(migration, "forward-only bench index retirement migration").toBeTruthy();
    expect(migration).toContain("drop index if exists public.bench_latency_spans_trace_idx;");
    expect(migration).toContain(
      "drop index if exists public.bench_latency_spans_workspace_unit_at_idx;"
    );
    expect(migration).not.toContain("drop index if exists public.bench_latency_spans_workspace_session_ref_idx");
    expect(migration?.match(/\bdrop index if exists\b/g) ?? []).toHaveLength(2);
  });
});

describe("schema contract: receipt idempotency", () => {
  it("scopes caller-supplied receipt idempotency keys to the receipt ledger boundary", () => {
    const matches = [
      ...allSql.matchAll(/create unique index(?: if not exists)? tool_call_receipts_idempotency_idx\s+on tool_call_receipts\s*\(([\s\S]*?)\)\s*where idempotency_key is not null;/g)
    ];
    expect(matches.length).toBeGreaterThan(0);
    const latestIndexColumns = matches[matches.length - 1]![1]!.replace(/\s+/g, " ");

    expect(latestIndexColumns).toContain("workspace_id");
    expect(latestIndexColumns).toContain("coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid)");
    expect(latestIndexColumns).toContain("actor_id");
    expect(latestIndexColumns).toContain("coalesce(session_id, '00000000-0000-0000-0000-000000000000'::uuid)");
    expect(latestIndexColumns).toContain("idempotency_key");
    expect(latestIndexColumns.indexOf("coalesce(project_id")).toBeLessThan(latestIndexColumns.indexOf("actor_id"));
    expect(latestIndexColumns.indexOf("actor_id")).toBeLessThan(latestIndexColumns.indexOf("coalesce(session_id"));
  });

  it("supports project and global session-agnostic replay with ordered lookup indexes", () => {
    const migration = migrationSqlByName.get(
      "20260831020000_receipt_idempotency_replay_lookup_index.sql"
    );
    expect(migration, "forward-only cross-session receipt replay index").toBeTruthy();
    const compact = migration!.replace(/\s+/g, " ");
    expect(compact).toContain("create index if not exists tool_call_receipts_project_idempotency_replay_idx");
    expect(compact).toContain(
      "workspace_id, project_id, actor_id, idempotency_key, started_at desc, id asc ) where project_id is not null and idempotency_key is not null;"
    );
    expect(compact).toContain("create index if not exists tool_call_receipts_global_idempotency_replay_idx");
    expect(compact).toContain(
      "workspace_id, actor_id, idempotency_key, started_at desc, id asc ) where project_id is null and idempotency_key is not null;"
    );
    expect(compact).not.toContain("unique index");
  });
});

describe("schema contract: receipt ledger is delete-proof", () => {
  it("guards tool_call_receipts with a BEFORE DELETE trigger that raises append-only", () => {
    expect(allSql).toMatch(/create or replace function public\.forbid_tool_call_receipt_delete\(\)/);
    // The raise message lives in a string literal (not stripped) and is the audit-facing reason.
    expect(allSql).toContain("tool_call_receipts are append-only and cannot be deleted");
    expect(allSql).toMatch(
      /create trigger tool_call_receipts_delete_guard\s+before delete on public\.tool_call_receipts/
    );
  });

  it("also guards against TRUNCATE (row DELETE triggers do not fire on TRUNCATE)", () => {
    expect(allSql).toMatch(
      /create trigger tool_call_receipts_truncate_guard\s+before truncate on public\.tool_call_receipts/
    );
  });

  it("exposes a transaction-local bypass for deliberate teardown rather than dropping the trigger", () => {
    // The guard honors serai.allow_receipt_delete='on' so a teardown RPC can opt out in-transaction
    // (after rehoming) instead of needing to drop/recreate the trigger.
    expect(allSql).toContain("serai.allow_receipt_delete");
  });

  it("replaces the broad FOR ALL write grant with an idempotent INSERT-only policy", () => {
    // The original "write receipts" FOR ALL policy (which implicitly granted UPDATE/DELETE) must be
    // dropped and superseded by an insert-only policy, so non-service roles cannot delete receipts.
    expect(allSql).toContain('drop policy if exists "write receipts" on tool_call_receipts');
    // Re-runnable: the new policy is dropped-if-exists before create (Postgres has no
    // CREATE POLICY IF NOT EXISTS).
    expect(allSql).toContain('drop policy if exists "insert receipts" on tool_call_receipts');
    expect(allSql).toMatch(
      /create policy "insert receipts" on tool_call_receipts\s+for insert with check \(can_write_workspace\(workspace_id\)\)/
    );
    // SELECT stays available through the separate read policy.
    expect(allSql).toContain('create policy "read receipts" on tool_call_receipts for select');
  });
});

describe("schema contract: hybrid retrieval RPC", () => {
  it("keeps embedding_all invoker-safe and locks hybrid retrieval to the service role", () => {
    const viewMatches = [
      ...allSql.matchAll(/create or replace view embedding_all\s*(?:with\s*\(([^)]*)\))?\s+as/g)
    ];
    expect(viewMatches.length).toBeGreaterThan(0);
    const latestViewOptions = viewMatches[viewMatches.length - 1]?.[1] ?? "";
    expect(latestViewOptions).toContain("security_invoker = true");

    const signature = `public.hybrid_retrieve_embeddings(
  text,
  vector,
  uuid,
  uuid,
  integer,
  integer,
  jsonb,
  uuid,
  uuid,
  boolean,
  uuid[],
  text,
  double precision,
  double precision
)`.replace(/\s+/g, " ").trim();
    const sql = allSql.replace(/\s+/g, " ").trim();
    expect(sql).toContain(`revoke execute on function ${signature} from public, anon, authenticated`);
    expect(sql).toContain(`grant execute on function ${signature} to service_role`);
    expect(supabaseStoreSrc).toMatch(/(?:this|ctx)\.client\.rpc\("hybrid_retrieve_embeddings"/);
  });

  it("keeps hybrid retrieval broad enough for TS reranking and content anchors", () => {
    expect(allSql).toContain("least(raw.candidate_limit, greatest(raw.output_limit, raw.output_limit * 3)) as rerank_limit");
    expect(allSql).toContain("limit (select rerank_limit from query)");
    expect(allSql).toContain("concat_ws(' ', title, content, semantic_path, scope_path, source_id::text)");
    expect(allSql).toContain("(([[:alpha:]]{2,}[[:alnum:]]{0,12}|e)-[0-9]{2,10})");
  });

  // Context v3 T3: the per-document filter arg. The 15-arg signature (…, uuid) must carry the
  // same service-role lock as its predecessors, and the scope CTE must never let a supplied
  // document id surface sibling documents' chunks.
  it("locks the document-filtered signature to service_role and scopes by documentId metadata", () => {
    const signature15 = `public.hybrid_retrieve_embeddings(
  text, vector, uuid, uuid, integer, integer, jsonb, uuid, uuid, boolean, uuid[], text, double precision, double precision, uuid
)`.replace(/\s+/g, " ").trim();
    const sql = allSql.replace(/\s+/g, " ").trim();
    expect(sql).toContain(`revoke execute on function ${signature15} from public, anon, authenticated`);
    expect(sql).toContain(`grant execute on function ${signature15} to service_role`);
    expect(sql).toContain("arg_document_id uuid default null");
    // NOTE: the allSql corpus is lowercased by the harness — 'documentid' here is the
    // lowercased form of the source_metadata key 'documentId'.
    expect(sql).toContain(
      "and (query.document_id is null or (e.source_kind = 'docs' and e.source_metadata ->> 'documentid' = query.document_id::text))"
    );
    // The old 14-arg overload must be dropped so exactly one live function remains.
    expect(sql).toContain(
      "drop function if exists public.hybrid_retrieve_embeddings( text, vector, uuid, uuid, integer, integer, jsonb, uuid, uuid, boolean, uuid[], text, double precision, double precision )"
    );
  });

  // ctx-audit-v1 P0: the RRF damping constant K. The TS arm reads knob retrieval.rrfK
  // (engine.ts rrf()); the SQL arm hardcoded 60, so tuning the knob desynced the two arms
  // (R2 arm-divergence class). 20260702000300 parameterizes it: the fusion terms must read
  // query.rrf_k, every store call site must pass the knob, and the 16-arg signature must
  // carry the same service-role lock as its predecessors.
  it("parameterizes the RRF damping constant and locks the rrf-k signature to service_role", () => {
    const signature16 = `public.hybrid_retrieve_embeddings(
  text, vector, uuid, uuid, integer, integer, jsonb, uuid, uuid, boolean, uuid[], text, double precision, double precision, uuid, integer
)`.replace(/\s+/g, " ").trim();
    const sql = allSql.replace(/\s+/g, " ").trim();
    expect(sql).toContain(`revoke execute on function ${signature16} from public, anon, authenticated`);
    expect(sql).toContain(`grant execute on function ${signature16} to service_role`);
    expect(sql).toContain("arg_rrf_k integer default 60");
    expect(sql).toContain("least(greatest(coalesce(arg_rrf_k, 60), 1), 1000) as rrf_k");
    // Both fusion terms must use the parameter, not a literal.
    expect(sql).toContain("coalesce(l.source_weight / (query.rrf_k + l.lexical_rank), 0) as lexical_rrf");
    expect(sql).toContain("coalesce(s.source_weight / (query.rrf_k + s.semantic_rank), 0) as semantic_rrf");
    // The old 15-arg overload must be dropped so exactly one live function remains.
    expect(sql).toContain(
      "drop function if exists public.hybrid_retrieve_embeddings( text, vector, uuid, uuid, integer, integer, jsonb, uuid, uuid, boolean, uuid[], text, double precision, double precision, uuid )"
    );
    // Every hybrid-RPC call site passes the SAME knob the TS arm reads — count them so a new
    // call site that forgets the pass-through fails here instead of silently diverging. The
    // prefix match admits both the global form and the context arm's tuning-aware form
    // (arg_rrf_k: knobNumber("retrieval.rrfK", input.tuning)) pinned separately below.
    const rpcCallCount = supabaseStoreSrc.split("await callHybridRetrievalRpc(").length - 1;
    const rrfKPassCount = supabaseStoreSrc.split('arg_rrf_k: knobNumber("retrieval.rrfK"').length - 1;
    expect(rpcCallCount).toBeGreaterThanOrEqual(3);
    expect(rrfKPassCount).toBe(rpcCallCount);
  });

  // ctx-parity: the exact-anchor text split (F-CTX-SQL-EXACT-ANCHOR-DRIFT +
  // F-CTX-SQL-WEIGHTS-TUNING-DRIFT). The TS arm derives exact anchors from the BASE query only;
  // 20260703000500 gives the SQL arm the same boundary via arg_exact_anchor_text, and the
  // context call site must route through the shared resolver (tuning+intent-merged weights,
  // tuning-aware knobs) instead of a hand-rolled copy.
  it("splits SQL exact anchors from the expanded query text and locks the 17-arg signature to service_role", () => {
    const signature17 = `public.hybrid_retrieve_embeddings(
  text, vector, uuid, uuid, integer, integer, jsonb, uuid, uuid, boolean, uuid[], text, double precision, double precision, uuid, integer, text
)`.replace(/\s+/g, " ").trim();
    const sql = allSql.replace(/\s+/g, " ").trim();
    expect(sql).toContain(`revoke execute on function ${signature17} from public, anon, authenticated`);
    expect(sql).toContain(`grant execute on function ${signature17} to service_role`);
    expect(sql).toContain("arg_exact_anchor_text text default null");
    // Anchor text falls back to the query text so old callers keep byte-identical behavior.
    expect(sql).toContain("coalesce(arg_exact_anchor_text, arg_query_text, '') as anchor_q");
    // Every anchor regex reads anchor_q — none may read the expanded query text. The final
    // migration must contain zero query.q anchor extractions.
    const latestMigration = allSql.slice(allSql.lastIndexOf("arg_exact_anchor_text text default null"));
    expect(latestMigration).toContain("regexp_matches(query.anchor_q,");
    expect(latestMigration).not.toContain("regexp_matches(query.q,");
    // The old 16-arg overload must be dropped so exactly one live function remains.
    expect(sql).toContain(
      "drop function if exists public.hybrid_retrieve_embeddings( text, vector, uuid, uuid, integer, integer, jsonb, uuid, uuid, boolean, uuid[], text, double precision, double precision, uuid, integer )"
    );
    // The context arm builds its args from the shared resolver — anchors from the base query,
    // weights from the tuning+goal+intent merge, knobs tuning-aware.
    expect(supabaseStoreSrc).toMatch(/resolveRetrievalQueryContext\((?:this|ctx)\.dataset, input\)/);
    expect(supabaseStoreSrc).toContain("arg_exact_anchor_text: exactAnchorQuery");
    expect(supabaseStoreSrc).toContain("arg_source_weights: sourceWeights");
    expect(supabaseStoreSrc).toContain('arg_rrf_k: knobNumber("retrieval.rrfK", input.tuning)');
    expect(supabaseStoreSrc).toContain('arg_pure_semantic_boundary: knobNumber("retrieval.pureSemanticBoundary", input.tuning)');
  });

  it("keeps SQL slug matching on the same slug-shaped whole-query boundary as TypeScript", () => {
    const migration = migrationSqlByName.get("20260711195441_hybrid_retrieval_slug_shape_parity.sql");
    expect(migration, "forward-only SQL slug-shape parity migration").toBeTruthy();
    const sql = migration!.replace(/\s+/g, " ").trim();
    expect(sql).toContain(
      "lower(trim(coalesce(arg_exact_anchor_text, arg_query_text, ''))) ~ '^[a-z0-9]+([._-][a-z0-9]+)+$'"
    );
    expect(sql).toContain("query.slug_anchor is not null");
    expect(sql).toContain("arg_slug_exact_enabled boolean default false");
    expect(sql).toContain("revoke execute on function public.hybrid_retrieve_embeddings(");
    expect(sql).toContain("grant execute on function public.hybrid_retrieve_embeddings(");

    const rpcCallCount = (
      supabaseStoreSrc.split("await callHybridRetrievalRpc(this.ctx, {").length - 1
    ) + (
      supabaseStoreSrc.split("await callHybridRetrievalRpc(ctx, {").length - 1
    );
    expect(supabaseStoreSrc).not.toContain(
      'arg_slug_exact_enabled: knobNumber("retrieval.slugExactMatchEnabled"'
    );
    expect(
      supabaseStoreSrc.split("arg_slug_exact_enabled: extractSlugAnchor(retrievalText, input.tuning) !== undefined").length - 1
    ).toBe(2);
    expect(supabaseStoreSrc.split("arg_slug_exact_enabled: slugAnchor !== undefined").length - 1).toBe(1);
    expect(rpcCallCount).toBe(3);
  });

  // ctx-audit-v1 P3d: the seven live retrieval tables ride HNSW (IVFFlat centroids were
  // built on empty tables and never re-tuned), and the one pre-existing HNSW index — on
  // the never-written document_chunks.embedding column — is dropped as dead weight.
  it("moves every live embedding table to HNSW and drops the dead document_chunks index", () => {
    const sql = allSql.replace(/\s+/g, " ").trim();
    for (const table of [
      "embedding_docs", "embedding_chats", "embedding_receipts", "embedding_repo_chunks",
      "skills_embeddings", "tools_embeddings", "embedding_memories"
    ]) {
      expect(sql).toContain(`create index if not exists ${table}_vector_hnsw_idx on ${table} using hnsw (embedding vector_cosine_ops)`);
    }
    // The IVFFlat drops are dynamic (clone-generated index names), pinned by the discovery predicate.
    expect(sql).toContain("and indexdef ilike '%using ivfflat%'");
    expect(sql).toContain("drop index if exists public.document_chunks_embedding_hnsw_idx");
  });

  // G2: skill_candidates was skipped by the 20260703 HNSW sweep and its 20260520000300 IVFFlat
  // declaration never materialized live, so the one ANN reader had no index at all. The partial
  // predicate must mirror that reader's own `embedding is not null` filter or the planner cannot
  // use the index; skill_forge_observations is deliberately untouched (see the migration header).
  it("replaces the optional Skill Candidate IVFFlat declaration with a partial HNSW index", () => {
    const migration = migrationSqlByName.get("20260815120000_skill_candidates_hnsw.sql");
    expect(migration, "forward-only Skill Candidate HNSW migration").toBeTruthy();
    const sql = migration!.replace(/\s+/g, " ").trim();
    expect(sql).toContain("drop index if exists public.skill_candidates_embedding_idx");
    expect(sql).toContain(
      "create index if not exists skill_candidates_embedding_hnsw_idx on public.skill_candidates using hnsw (embedding vector_cosine_ops) where embedding is not null"
    );
    expect(sql).not.toContain("using ivfflat");
    expect(sql).not.toContain("skill_forge_observations_embedding_idx");
  });

  // The partial index is only reachable if the sole ANN reader still filters on the same predicate.
  // If 20260705000100 ever loses `sc.embedding is not null`, the index silently stops being used.
  it("keeps the skill-candidate ANN reader's predicate matched to the partial HNSW index", () => {
    const reader = migrationSqlByName.get("20260705000100_search_skill_candidates_by_embedding.sql");
    expect(reader, "skill-candidate ANN RPC migration").toBeTruthy();
    expect(reader!.replace(/\s+/g, " ")).toContain("and sc.embedding is not null");
  });

  // P1.A3: memories + facts (sourceKind "memories") join the embedding pipeline. The table
  // follows the federated-retrieval clone pattern, the view gains a 'memories' arm with the
  // exact same column list as every other arm (the RPC binds embedding_all by name), and the
  // store maps the source kind so runRetrievalEmbeddingMaintenance maintains it opportunistically.
  describe("embedding_memories (P1.A3)", () => {
    it("creates embedding_memories from the embedding_docs clone pattern with the named scope check", () => {
      expect(allSql).toContain("create table embedding_memories (like embedding_docs including all)");
      expect(allSql.replace(/\s+/g, " ")).toContain(
        "alter table embedding_memories add constraint embedding_memories_scope_check check ( (scope = 'global' and project_id is null) or (scope = 'project' and project_id is not null) )"
      );
    });

    it("adds a 'memories' arm to the latest embedding_all definition with identical arm columns", () => {
      const viewBodies = [...allSql.matchAll(/create or replace view embedding_all\s*(?:with\s*\([^)]*\))?\s+as([\s\S]*?);/g)]
        .map((match) => match[1] ?? "");
      const latest = viewBodies[viewBodies.length - 1] ?? "";
      expect(latest).toContain("'memories'::text as source_kind");
      expect(latest).toContain("from embedding_memories");
      // Every union arm must project the same column list (only the kind literal and the
      // source table differ) — a drifted arm breaks hybrid_retrieve_embeddings at runtime.
      const arms = latest.split(/union all/).map((arm) =>
        arm.replace(/'[a-z_]+'::text as source_kind/, "'<kind>'::text as source_kind")
          .replace(/from\s+[a-z0-9_]+\s*$/m, "from <table>")
          .replace(/\s+/g, " ")
          .trim()
      );
      expect(arms.length).toBe(7);
      for (const arm of arms.slice(1)) {
        expect(arm).toBe(arms[0]);
      }
    });

    it("enables RLS with workspace read/write policies on embedding_memories", () => {
      expect(allSql).toContain("alter table embedding_memories enable row level security");
      expect(allSql).toContain('create policy "read embedding memories" on embedding_memories for select using (can_read_workspace(workspace_id))');
      expect(allSql).toContain('create policy "write embedding memories" on embedding_memories for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id))');
    });

    it("maps the memories source kind to embedding_memories in the store", () => {
      expect(supabaseStoreSrc).toContain("retrievalEmbeddingTable");
      expect(supabaseRetrievalEmbeddingsSrc).toContain('memories: "embedding_memories"');
    });
  });

  // P1.A4: receipts carry a nullable safe_summary jsonb (secret-scrubbed recallable
  // substance) and the store round-trips it on both the insert and the row mapper.
  describe("receipt safe_summary (P1.A4)", () => {
    it("adds the nullable safe_summary column to tool_call_receipts", () => {
      expect(allSql).toContain("alter table tool_call_receipts add column safe_summary jsonb");
    });

    it("persists and hydrates safe_summary in the store", () => {
      expect(supabaseStoreSrc).toContain("safe_summary: sequenced.safeSummary ?? null");
      expect(supabaseStoreSrc).toContain('safeSummary: getRowOptionalObject(row, "safe_summary")');
    });
  });

  // P2.A5: retrieval usage-feedback loop — workspace-level (sourceKind, sourceId) usage
  // aggregates fed by `useful` enrichment feedback, plus used_items on the feedback row.
  describe("retrieval_usage_records (P2.A5)", () => {
    it("defines the aggregate table with the natural unique key and scope check", () => {
      expect(tableNames.has("retrieval_usage_records")).toBe(true);
      for (const col of [
        "workspace_id",
        "owner_id",
        "scope",
        "source_kind",
        "source_id",
        "use_count",
        "last_used_at",
        "injection_count",
        "used_after_injection_count",
        "unused_injection_count",
        "used_without_injection_count",
        "last_injected_at",
        "last_used_after_injection_at",
        "last_unused_injection_at",
        "last_used_without_injection_at",
        "updated_at"
      ]) {
        expect(tableColumns.get("retrieval_usage_records")?.has(col), `retrieval_usage_records.${col}`).toBe(true);
      }
      expect(allSql).toContain("constraint retrieval_usage_records_source_unique unique (workspace_id, source_kind, source_id)");
      expect(allSql.replace(/\s+/g, " ")).toContain(
        "constraint retrieval_usage_records_scope_check check ( (scope = 'global' and project_id is null) or (scope = 'project' and project_id is not null) )"
      );
    });

    it("enables RLS with workspace read/write policies", () => {
      expect(allSql).toContain("alter table retrieval_usage_records enable row level security");
      expect(allSql.replace(/\s+/g, " ")).toContain('create policy "read retrieval usage records" on retrieval_usage_records for select using (can_read_workspace(workspace_id))');
      expect(allSql.replace(/\s+/g, " ")).toContain('create policy "write retrieval usage records" on retrieval_usage_records for all using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id))');
    });

    it("indexes the bounded refresh window by recent use, and the store orders by it", () => {
      expect(allSql).toContain("on retrieval_usage_records(workspace_id, last_used_at desc)");
      expect(supabaseRefreshConfigSrc).toContain('retrieval_usage_records: "last_used_at"');
    });

    it("persists and hydrates the aggregate plus the feedback's used_items", () => {
      expect(tableColumns.get("tool_enrichment_feedback")?.has("used_items")).toBe(true);
      expect(supabaseStoreSrc).toContain("use_count: record.useCount");
      expect(supabaseStoreSrc).toContain("last_used_at: record.lastUsedAt");
      expect(supabaseStoreSrc).toContain("unused_injection_count: record.unusedInjectionCount ?? 0");
      expect(supabaseStoreSrc).toContain('lastUsedWithoutInjectionAt: getRowString(row, "last_used_without_injection_at")');
      expect(supabaseStoreSrc).toContain("used_items: feedback.usedItems ?? null");
      expect(supabaseStoreSrc).toMatch(/(?:this|ctx)\.selectRecentEventRows\("retrieval_usage_records"/);
    });
  });
});

describe("schema contract: run event spine", () => {
  it("defines durable runs and sequenced run_events tables", () => {
    expect(tableNames.has("runs")).toBe(true);
    expect(tableNames.has("run_events")).toBe(true);
    for (const col of ["workspace_id", "project_id", "session_id", "actor_id", "status", "last_sequence", "safe_summary", "session_budget", "session_budget_spend"]) {
      expect(tableColumns.get("runs")?.has(col), `runs.${col}`).toBe(true);
    }
    for (const col of ["run_id", "sequence", "event_type", "safe_payload", "receipt_id", "approval_id", "policy_decision_event_id"]) {
      expect(tableColumns.get("run_events")?.has(col), `run_events.${col}`).toBe(true);
    }
    expect(allSql).toContain("constraint run_events_sequence_unique unique (run_id, sequence)");
    expect(allSql).toContain("create unique index if not exists run_events_idempotency_idx");
    expect(supabaseStoreSrc).toContain("sessionBudget: getRowOptionalObject(row, \"session_budget\")");
    expect(supabaseStoreSrc).toContain("sessionBudgetSpend: getRowOptionalObject(row, \"session_budget_spend\")");
    expect(supabaseStoreSrc).toContain("session_budget: snapshot.sessionBudget ?? null");
    expect(supabaseStoreSrc).toContain("session_budget_spend: snapshot.sessionBudgetSpend ?? null");
  });

  it("run_event_type enum covers every RunEventKind, including the Phase 3 fanout events (P1-2)", () => {
    // append_run_event's p_event_type parameter is typed run_event_type; a value emitted
    // by the store (run-events.ts) but absent from the enum makes the live flush throw.
    // allSql is lowercased, so compare lowercased.
    const enumValues = parseEnumValues("run_event_type");
    const missing = runEventKinds.map((kind) => kind.toLowerCase()).filter((kind) => !enumValues.has(kind));
    expect(missing, `run_event_type enum missing: ${missing.join(", ")}`).toEqual([]);
    expect(enumValues.has("batchdelegationstarted"), "BatchDelegationStarted (hub_delegate_batch)").toBe(true);
    expect(enumValues.has("fanoutjoined"), "FanoutJoined (hub_join_fanout)").toBe(true);
    expect(enumValues.has("triggerfired"), "TriggerFired (P4.R1 trigger ingress)").toBe(true);
    expect(enumValues.has("runlivenessescalated"), "RunLivenessEscalated (P4.R6 dead-man)").toBe(true);
  });

  it("uses an append_run_event RPC with event-table sequence authority", () => {
    const sql = allSql.replace(/\s+/g, " ").trim();
    const latestAppendRunEvent = (migrationSqlByName.get("20260619000800_run_event_sequence_authority.sql") ?? "")
      .replace(/\s+/g, " ")
      .trim();

    expect(allSql).toContain("create or replace function append_run_event");
    expect(latestAppendRunEvent).toContain("pg_advisory_xact_lock");
    expect(latestAppendRunEvent).toContain("select coalesce(max(sequence), 0) + 1 into v_next_sequence from run_events where run_id = p_run_id");
    expect(latestAppendRunEvent).not.toContain("v_next_sequence := coalesce(v_run.last_sequence, 0) + 1");
    expect(sql).toContain("v_run.status in ('succeeded'::run_status, 'failed'::run_status, 'cancelled'::run_status)");
    expect(sql).toContain("when p_event_type = 'toolresult' and p_status = 'blocked'::run_status then 'blocked'::run_status");
    expect(sql).toContain("else v_run.status");
    expect(sql).toContain("set lock_timeout = '5s'");
    expect(sql).toContain("set statement_timeout = '15s'");
    expect(supabaseStoreSrc).toMatch(/(?:this|ctx)\.client\.rpc\("append_run_event"/);
    expect(supabaseStoreSrc).toMatch(/from "\.\.?\/run-event-retries\.js"/);
    expect(supabaseRunEventRetriesSrc).toContain("RUN_EVENT_APPEND_MAX_ATTEMPTS = 3");
    expect(supabaseRunEventRetriesSrc).toContain("isTransientRunEventAppendError");
    expect(supabaseRunEventRetriesSrc).toContain("run_events_sequence_unique");
    expect(supabaseStoreSrc).toContain('select("last_sequence")');
    expect(supabaseStoreSrc).toContain("Math.max(");
    expect(supabaseRunEventRetriesSrc).toContain("runEventAppendRetryDelayMs");
  });

  it("hydrates durable scoped run-event keysets before selecting timeline pages", () => {
    expect(supabaseStoreSrc).toContain("async refresh(input: SupabaseRefreshInput = {}");
    expect(supabaseRefreshConfigSrc).toContain("SupabaseRefreshInput extends Partial<ListRunEventsInput>");
    expect(supabaseRefreshConfigSrc).toContain("eventId?: UUID");
    expect(supabaseStoreSrc).toContain("selectRunEventReadRows(workspaceId, projectId, input)");
    expect(supabaseStoreSrc).toContain("ctx.selectRecentRunEventRows(workspaceId, projectId, {");
    expect(supabaseStoreSrc).toContain('["run_id", input.runId]');
    expect(supabaseStoreSrc).toContain('["actor_id", input.actorId]');
    expect(supabaseStoreSrc).toContain('["session_id", input.sessionId]');
    expect(supabaseStoreSrc).toContain('["surface", input.surface]');
    expect(supabaseStoreSrc).toContain('["id", input.eventId]');
    expect(supabaseStoreSrc).toContain('scoped.gt("sequence", input.sinceSequence)');
    expect(supabaseStoreSrc).toContain('input.runId ? ["sequence", "occurred_at", "id"] : ["occurred_at", "sequence", "id"]');
    expect(supabaseStoreSrc).toContain("Math.min(refreshEventWindow(),");
    expect(cliRunsHandlerSrc).toContain("return readRunTimelinePage(runtimeStore, timelineScope");
    expect(cliRunTimelineReadSrc).toContain("await resolveRunEventCursorForRead(runtimeStore, timelineScope");
    expect(cliRunTimelineReadSrc).toContain("timeline: await getRunTimelineForRead(runtimeStore, pageInput)");
  });

  it("locks append_run_event execution to the service role", () => {
    expect(allSql).toContain("revoke execute on function public.append_run_event");
    expect(allSql).toContain("from public, anon, authenticated");
    expect(allSql).toContain("grant execute on function public.append_run_event");
    expect(allSql).toContain("to service_role");
  });
});

describe("schema contract: war room RLS", () => {
  it("only persists war-room live_item_id when the workflow live item parent is confirmed durable", () => {
    expect(supabaseStoreSrc).toContain("private readonly persistedWorkflowLiveItemIds = new Set<string>()");
    expect(supabaseStoreSrc).toContain("private resolvePersistedWorkflowLiveItemId(value: UUID): UUID | undefined");
    expect(combinedStoreSource).toMatch(/(this|ctx)\.persistedWorkflowLiveItemIds\.add\(persistedId\)/);
    expect(combinedStoreSource).toMatch(/\(value\) => (this|ctx)\.resolvePersistedWorkflowLiveItemId\(value\)/);
  });

  it("keeps war_room_live_events as a security invoker view over the RLS-protected table", () => {
    const viewMatches = [
      ...allSql.matchAll(/create or replace view (?:public\.)?war_room_live_events\s*(?:with\s*\(([^)]*)\))?\s+as([\s\S]*?);/g)
    ];
    expect(viewMatches.length).toBeGreaterThan(0);
    const latest = viewMatches[viewMatches.length - 1];
    const latestViewOptions = latest?.[1] ?? "";
    const latestViewBody = latest?.[2] ?? "";

    expect(latestViewOptions).toContain("security_invoker = true");
    expect(latestViewBody).toContain("from public.war_room_events");
    expect(allSql).toContain("alter table war_room_events enable row level security");
    expect(allSql).toContain('create policy "read war room events"');
    expect(allSql).toContain("using (can_read_workspace(workspace_id))");
  });
});

describe("schema contract: delegation bridge (ADR delegation-bridge.v1)", () => {
  it("declares the delegation_messages table with the dialogue columns", () => {
    expect(tableNames.has("delegation_messages")).toBe(true);
    const cols = tableColumns.get("delegation_messages");
    expect(cols, "delegation_messages table should be parsed").toBeTruthy();
    for (const col of [
      "workspace_id",
      "project_id",
      "owner_id",
      "scope",
      "delegation_id",
      "task_id",
      "run_id",
      "kind",
      "status",
      "author_actor_id",
      "author_surface",
      "author_user_id",
      "body",
      "options",
      "proposed_default",
      "expires_at",
      "answer",
      "resolution",
      "resolved_by_actor_id",
      "resolved_by_user_id",
      "resolved_surface",
      "resolved_at",
      "request_receipt_id",
      "resolution_receipt_id",
      "safe_body"
    ]) {
      expect(cols!.has(col), `delegation_messages.${col}`).toBe(true);
    }
  });

  it("kind/status enums match the TS source of truth", () => {
    const kinds = parseEnumValues("delegation_message_kind");
    expect([...kinds].sort()).toEqual(["guidance", "question"]);
    const statuses = parseEnumValues("delegation_message_status");
    expect([...statuses].sort()).toEqual(["acknowledged", "answered", "expired", "pending"]);
  });

  it("run_event_type enum covers the five dialogue kinds (live flush would reject otherwise)", () => {
    const enumValues = parseEnumValues("run_event_type");
    for (const kind of [
      "delegationquestionasked",
      "delegationquestionanswered",
      "delegationguidanceissued",
      "delegationguidanceacknowledged",
      "delegationprogressnoted"
    ]) {
      expect(enumValues.has(kind), `run_event_type ${kind}`).toBe(true);
    }
  });

  it("war_room_event_type enum covers every WarRoomEventType (no offline guard existed before)", () => {
    // The live emit path inserts war_room_events.event_type typed war_room_event_type;
    // a TS-only addition (war-room.ts warRoomEventTypes) would throw on flush exactly
    // like the run_event_type drift the phase4 migration documents.
    const enumValues = parseEnumValues("war_room_event_type");
    const missing = warRoomEventTypes.map((kind) => kind.toLowerCase()).filter((kind) => !enumValues.has(kind));
    expect(missing, `war_room_event_type enum missing: ${missing.join(", ")}`).toEqual([]);
  });

  it("workflow_live_kind enum matches every WorkflowLiveKind emitted by the war room", () => {
    const enumValues = parseEnumValues("workflow_live_kind");
    expect([...enumValues].sort()).toEqual([...workflowLiveKinds].sort());
  });

  it.each(["workflow_tasks", "delegation_records"])("%s declares the advisory lane_claims column", (table) => {
    expect(tableColumns.get(table)?.has("lane_claims"), `${table}.lane_claims`).toBe(true);
  });

  it("pending poll path is indexed oldest-first and RLS is workspace-scoped", () => {
    expect(hasIndexWithLeadingColumns("delegation_messages", ["workspace_id", "run_id", "status", "created_at"])).toBe(true);
    expect(hasIndexWithLeadingColumns("delegation_messages", ["task_id"])).toBe(true);
    expect(allSql).toContain('create policy "read delegation messages" on delegation_messages for select using (can_read_workspace(workspace_id))');
    expect(allSql).toContain('create policy "write delegation messages" on delegation_messages for all using (can_write_workspace(workspace_id))');
  });
});

describe("schema contract: agent RPC execute grants", () => {
  const agentRuntimeRpcPrivileges = [
    {
      signature: `public.enroll_agent(
  agent_surface,
  text,
  text,
  agent_runtime_family,
  agent_connection_mode,
  text,
  text,
  text,
  text,
  integer,
  jsonb
)`,
      grantTo: "service_role"
    },
    { signature: "public.resolve_agent_enrollment(text)", grantTo: "service_role" },
    { signature: "public.reissue_claim_code(text, text, text, integer)", grantTo: "service_role" },
    { signature: "public.expire_stale_agent_enrollments(integer)", grantTo: "service_role" },
    { signature: "public.revoke_agent_enrollment_by_token(text)", grantTo: "service_role" },
    // The owner route authenticates the API key itself and calls through the service-role
    // client; the owner JWT bridge cannot see pending rows under RLS, so no authenticated grant.
    { signature: "public.revoke_pending_agent_enrollment(uuid, uuid)", grantTo: "service_role" },
    // Dogfood F3: claim_agent gained p_target_project_id (4-arg signature); the
    // 3-arg original is dropped by 20260610000500.
    { signature: "public.claim_agent(text, uuid, uuid, uuid)", grantTo: "authenticated, service_role" },
    { signature: "public.revoke_agent_enrollment(uuid, uuid)", grantTo: "authenticated, service_role" },
    { signature: "public.preview_agent_enrollment(text)", grantTo: "authenticated, service_role" },
    {
      signature: "public.create_workspace_with_default_project(text, text)",
      grantTo: "authenticated, service_role"
    }
  ] as const;

  function compactSql(sql: string): string {
    return sql.replace(/\s+/g, " ").trim();
  }

  it("revokes PUBLIC/anon/authenticated defaults before re-granting only intended roles", () => {
    const sql = compactSql(allSql);
    for (const rpc of agentRuntimeRpcPrivileges) {
      const signature = compactSql(rpc.signature);
      expect(sql).toContain(`revoke execute on function ${signature} from public, anon, authenticated`);
      expect(sql).toContain(`grant execute on function ${signature} to ${rpc.grantTo}`);
    }
  });
});

describe("schema contract: pending enrollment owner revoke parity", () => {
  // Codex review of bf2dbcb..48bec2a, finding 1: the owner route's pending-revoke branch
  // hand-rolled `update ... set status = 'revoked'`, leaving claim-code material and the
  // provisional pen behind and returning null through the claimed-only RLS readback. The
  // canonical pending revoke must mirror revoke_agent_enrollment_by_token's cleanup.
  const fnStart = allSql.indexOf("create or replace function public.revoke_pending_agent_enrollment");
  const fnEnd = allSql.indexOf("$$;", fnStart);
  const fnBody = fnStart === -1 ? "" : allSql.slice(fnStart, fnEnd === -1 ? undefined : fnEnd);

  it("defines revoke_pending_agent_enrollment as a SECURITY DEFINER function", () => {
    expect(fnBody).toMatch(/security\s+definer/);
  });

  it("authorizes against the enrolling owner recorded in metadata", () => {
    // allSql is lowercased, so the camelCase metadata key reads as 'enrolledby' here.
    expect(fnBody).toContain("metadata->>'enrolledby'");
  });

  it("only revokes rows that are still pending (a concurrent claim wins the race)", () => {
    expect(fnBody).toMatch(/status\s*<>\s*'pending'/);
  });

  it("clears claim-code material like the token revoke path", () => {
    expect(fnBody).toMatch(/claim_code_hash\s*=\s*null/);
    expect(fnBody).toMatch(/claim_code_preview\s*=\s*null/);
  });

  it("tears down the provisional pen with the receipt-delete-guard opt-out", () => {
    expect(fnBody).toContain("serai.allow_receipt_delete");
    expect(fnBody).toMatch(/delete\s+from\s+workspaces/);
  });

  it("returns the revoked row so callers do not depend on the claimed-only RLS readback", () => {
    expect(fnBody).toMatch(/return\s+query/);
    expect(fnBody).toContain("token_preview");
  });
});

describe("schema contract: maintenance RPC execute grants", () => {
  it("locks security-definer policy decision purge to the service role", () => {
    const sql = allSql.replace(/\s+/g, " ").trim();
    const signature = "public.purge_expired_policy_decision_events()";

    expect(sql).toContain(`revoke execute on function ${signature} from public, anon, authenticated`);
    expect(sql).toContain(`grant execute on function ${signature} to service_role`);
  });
});

describe("schema contract: append-only audit retention", () => {
  const appendOnlyOwnerTables = [
    "audit_events",
    "tool_call_receipts",
    "policy_decision_events",
    "hook_events",
    "run_events",
    "compaction_artifacts",
    "document_revisions",
    "agent_handoffs",
    // schema review 2026-06-18: the two WORM version-ledger tables carry the full
    // append-only guard set, so their owner_id FK must RESTRICT like their siblings.
    "resource_versions",
    "checkpoints",
    "skill_tombstones"
  ] as const;

  it("rewrites append-only owner auth foreign keys to restrict deletion", () => {
    expect(allSql).toContain("create or replace function public.restrict_append_only_owner_fk");
    expect(allSql).toContain("foreign key (owner_id) references auth.users(id) on delete restrict not valid");
    for (const table of appendOnlyOwnerTables) {
      expect(allSql).toContain(`select public.restrict_append_only_owner_fk('public.${table}'::regclass)`);
    }
  });
});

describe("schema contract: receipt chain integrity", () => {
  it("guards receipt predecessors in Postgres and keeps chain authority server-side", () => {
    expect(allSql).toContain("create or replace function public.assert_tool_call_receipt_chain");
    expect(allSql).toContain("tool_call_receipts chain columns are append-only");
    expect(allSql).toContain("new.sequence is null");
    expect(allSql).toContain("prior.sequence = new.sequence - 1");
    expect(allSql).toContain("new.previous_receipt_hash <> expected_previous_hash");
    expect(allSql).toContain("create trigger tool_call_receipts_chain_guard");
    expect(supabaseStoreSrc).not.toContain("explicitPreviousReceiptHash");
    expect(supabaseStoreSrc).toContain('previousReceiptHash: getRowString(data ?? {}, "receipt_hash")');
  });

  it("permits an ownership-only re-home (claim_agent) while keeping the hash chain immutable", () => {
    // claim_agent re-homes a pen's receipts by repointing ownership columns; the guard must allow
    // that without weakening the append-only guarantee. The allowance is gated on EVERY integrity
    // column being unchanged (is not distinct from old), so a tamper edit still raises.
    for (const col of ["sequence", "previous_receipt_hash", "receipt_hash", "actor_id", "session_id"]) {
      expect(allSql).toContain(`new.${col} is not distinct from old.${col}`);
    }
    // The append-only abort path is still present for any non-ownership update.
    expect(allSql).toContain("tool_call_receipts chain columns are append-only");
  });

  it("F6: narrows the receipt re-home exception to the claim_agent GUC + pending-enrollment holding pen", () => {
    // Security audit 2026-07-06 (F6): 20260610000900's UPDATE branch waved through ANY shape-only
    // ownership update (workspace_id/project_id/owner_id) with no proof it was the sanctioned
    // claim_agent re-home. 20260706173646 narrows it to mirror the version-ledger fix
    // (20260616000100): the shape-only allowance is now ANDed with BOTH the transaction-local
    // claim_agent GUC marker AND a pending-enrollment holding-pen source workspace. This asserts
    // the narrowing landed in a NEW forward-only migration (the applied 20260610000900 is untouched).
    const narrowMigration =
      migrationSqlByName.get("20260706173646_receipt_rehome_guard_narrow.sql")?.replace(/\s+/g, " ").trim() ?? "";
    expect(narrowMigration, "F6 receipt-rehome-narrow migration must exist").not.toEqual("");

    // Forward-only re-definition of the receipt chain guard.
    expect(narrowMigration).toContain("create or replace function public.assert_tool_call_receipt_chain");

    // No-op short-circuit, mirrored from the version-ledger guard.
    expect(narrowMigration).toContain("if to_jsonb(new) = to_jsonb(old) then");

    // The ownership-only shape comparison is preserved...
    expect(narrowMigration).toContain(
      "(to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id') = (to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')"
    );
    // ...but is now bound to BOTH the claim_agent GUC marker AND the pending-enrollment holding pen
    // (the exact predicate 20260616000100 uses on the version-ledger tables re-homed in the same loop).
    expect(narrowMigration).toContain("current_setting('serai.allow_version_ledger_rehome', true) = 'on'");
    expect(narrowMigration).toContain("enrollment.provisional_workspace_id = old.workspace_id");
    expect(narrowMigration).toContain("enrollment.status = 'pending'");

    // The narrowed abort message still fails-closed for every other update.
    expect(narrowMigration).toContain(
      "tool_call_receipts rows are append-only (only claim_agent re-home may update)"
    );

    // Function-body-only replacement: it re-issues the SECURITY DEFINER revoke (this is now the
    // latest definition, so the revoke-after-definition contract requires it) and does NOT drop the
    // existing tool_call_receipts_chain_guard trigger, exactly as 20260616000100 left the
    // version-ledger triggers when it re-tightened their functions.
    expect(narrowMigration).toContain(
      "revoke execute on function public.assert_tool_call_receipt_chain() from public, anon, authenticated"
    );
    expect(narrowMigration).not.toContain("drop trigger");
  });
});

describe("schema contract: version and checkpoint chains", () => {
  it("projects one immutable head row per resource-version lineage", () => {
    const migration =
      migrationSqlByName.get("20260712100000_resource_version_heads_view.sql")?.replace(/\s+/g, " ").trim() ?? "";

    expect(migration).toContain("create or replace view public.resource_version_heads");
    expect(migration).toContain("security_invoker = true");
    expect(migration).toContain("distinct on (workspace_id, resource_kind, resource_id)");
    expect(migration).toContain("order by workspace_id, resource_kind, resource_id, version desc");
    expect(migration).toContain("grant select on public.resource_version_heads to authenticated, service_role");
    expect(migration).not.toContain("create trigger");
    expect(migration).not.toContain("create or replace function");
    for (const table of ["resource_versions", "checkpoints", "checkpoint_items"]) {
      expect(migration).not.toContain(`trigger on public.${table}`);
    }
  });

  it("stores predecessor hashes and guards append-only version lineage", () => {
    expect(tableColumns.get("resource_versions")?.has("previous_content_hash")).toBe(true);
    expect(tableColumns.get("checkpoints")?.has("previous_checkpoint_hash")).toBe(true);
    expect(allSql).toContain("foreign key (parent_version_id)");
    expect(allSql).toContain("on delete restrict");
    expect(allSql).toContain("create or replace function public.assert_resource_version_chain");
    expect(allSql).toContain("resource_versions chain columns are append-only");
    expect(allSql).toContain("prior.version = new.version - 1");
    expect(allSql).toContain("new.previous_content_hash <> expected_previous_hash");
    expect(allSql).toContain("create trigger resource_versions_chain_guard");
    expect(allSql).toContain("create or replace function public.assert_checkpoint_chain");
    expect(allSql).toContain("checkpoints chain columns are append-only");
    expect(allSql).toContain("new.previous_checkpoint_hash <> expected_previous_hash");
    expect(allSql).toContain("create trigger checkpoints_chain_guard");
    expect(supabaseStoreSrc).toContain("previous_content_hash");
    expect(supabaseStoreSrc).toContain("previous_checkpoint_hash");
  });

  it("guards the version ledger as WORM rows, not only selected chain columns", () => {
    const sql = allSql.replace(/\s+/g, " ").trim();
    const rehomeGuardMigration =
      migrationSqlByName.get("20260616000100_version_ledger_rehome_guard.sql")?.replace(/\s+/g, " ").trim() ?? "";

    expect(sql).toContain("resource_versions rows are append-only (only ownership re-home may update)");
    expect(sql).toContain("checkpoints rows are append-only (only ownership re-home may update)");
    expect(sql).toContain("checkpoint_items rows are append-only (only scope re-home may update)");
    expect(sql).toContain("version ledger rows are append-only and cannot be deleted or truncated");
    expect(sql).toContain("current_setting('serai.allow_version_ledger_delete', true) = 'on'");
    expect(sql).toContain("current_setting('serai.allow_receipt_delete', true) = 'on'");
    expect(rehomeGuardMigration).toContain("current_setting('serai.allow_version_ledger_rehome', true) = 'on'");
    expect(rehomeGuardMigration).toContain("enrollment.provisional_workspace_id = old.workspace_id");
    expect(rehomeGuardMigration).toContain("enrollment.status = 'pending'");
    expect(rehomeGuardMigration).toContain("resource_versions rows are append-only (only claim_agent re-home may update)");
    expect(rehomeGuardMigration).toContain("checkpoints rows are append-only (only claim_agent re-home may update)");
    expect(rehomeGuardMigration).toContain("checkpoint_items rows are append-only (only claim_agent re-home may update)");

    expect(sql).toContain("create trigger resource_versions_chain_guard before insert or update on public.resource_versions");
    expect(sql).toContain("create trigger checkpoints_chain_guard before insert or update on public.checkpoints");
    expect(sql).toContain("create trigger checkpoint_items_worm_guard before update on public.checkpoint_items");

    for (const table of ["resource_versions", "checkpoints", "checkpoint_items"]) {
      expect(sql).toContain(`create trigger ${table}_delete_guard before delete on public.${table}`);
      expect(sql).toContain(`create trigger ${table}_truncate_guard before truncate on public.${table}`);
    }
  });
});

describe("schema contract: document audience RLS", () => {
  it("routes document-bearing reads through resource audience helpers", () => {
    const sql = allSql.replace(/\s+/g, " ").trim();
    expect(sql).toContain("create or replace function public.can_read_resource(");
    expect(sql).toContain("create or replace function public.can_read_resource_version(");
    expect(sql).toContain("public.share_permission_covers(grant_row.permission, required_permission)");
    expect(sql).toContain("drop policy if exists \"read documents\" on documents");
    expect(sql).toContain("create policy \"read documents\" on documents for select using (public.can_read_resource(workspace_id, 'document', id::text, project_id, 'read'))");
    expect(sql).toContain("drop policy if exists \"read chunks\" on document_chunks");
    expect(sql).toContain("document_row.id = document_chunks.document_id and public.can_read_resource(document_row.workspace_id, 'document', document_row.id::text, document_row.project_id, 'read')");
    expect(sql).toContain("drop policy if exists \"read document revisions\" on document_revisions");
    expect(sql).toContain("document_row.id = document_revisions.document_id and public.can_read_resource(document_row.workspace_id, 'document', document_row.id::text, document_row.project_id, 'read')");
    expect(sql).toContain("drop policy if exists \"read resource versions\" on resource_versions");
    expect(sql).toContain("public.can_read_resource_version(workspace_id, resource_kind::text, resource_id, project_id)");
  });
});

describe("schema contract: resource share grant target validation", () => {
  const validationSql = migrationSqlByName.get("20260615000300_resource_share_grant_target_validation.sql") ?? "";
  const compactSql = validationSql.replace(/\s+/g, " ").trim();

  it("installs a before-write trigger on resource_share_grants", () => {
    expect(compactSql).toContain("create or replace function public.assert_resource_share_grant_target()");
    expect(compactSql).toContain("security definer");
    expect(compactSql).toContain("create trigger resource_share_grants_target_validation before insert or update of workspace_id, resource_kind, resource_id on public.resource_share_grants");
    expect(compactSql).toContain("execute function public.assert_resource_share_grant_target()");
  });

  it("rejects nonexistent and cross-workspace targets with same-workspace existence checks", () => {
    for (const table of [
      "memories",
      "skill_candidates",
      "skill_packages",
      "tool_call_receipts",
      "tool_catalog_entries",
      "context_sources",
      "documents",
      "facts",
      "integration_connections",
      "mcp_connections"
    ]) {
      expect(compactSql).toContain(`from public.${table} target`);
      expect(compactSql).toContain("target.id = v_resource_uuid and target.workspace_id = new.workspace_id");
    }
    expect(compactSql).toContain("if not v_found then raise exception 'resource_share_grants target %.% does not exist in workspace %'");
  });

  it("lets valid same-workspace project-shared targets pass after validation", () => {
    expect(compactSql).not.toContain("new.project_id");
    expect(compactSql).not.toContain("resource_scope_bindings");
    expect(compactSql).toContain("return new; end $$");
  });
});

describe("schema contract: skill_forge_observations event names", () => {
  it("accepts PreCompact observations emitted by the hook closeout path", () => {
    expect(allSql).toContain("skill_forge_observations_event_name_check");
    expect(allSql).toContain("'precompact'");
  });
});

describe("schema contract: skill candidate audience RLS", () => {
  it("defaults web-created candidates to seat-private resource bindings", () => {
    const sql = allSql.replace(/\s+/g, " ").trim();

    expect(sql).toContain("create or replace function public.can_read_skill_resource(");
    expect(sql).toContain("create or replace function public.ensure_skill_candidate_resource_binding()");
    expect(sql).toContain("create trigger skill_candidate_resource_binding_insert after insert on public.skill_candidates");
    expect(sql).toContain("insert into public.resource_scope_bindings");
    expect(sql).toContain("'skill', candidate.id::text, 'seat-private', candidate.owner_id");
  });

  it("routes candidate-backed skill reads through resource audience helpers", () => {
    const sql = allSql.replace(/\s+/g, " ").trim();

    expect(sql).toContain("drop policy if exists \"read skill candidates\" on skill_candidates");
    expect(sql).toContain("create policy \"read skill candidates\" on skill_candidates for select using (public.can_read_skill_resource(workspace_id, id::text, project_id))");
    expect(sql).toContain("drop policy if exists \"read skill usage records\" on skill_usage_records");
    expect(sql).toContain("create policy \"read skill usage records\" on skill_usage_records for select using (public.can_read_skill_resource(workspace_id, skill_id::text, project_id))");
    expect(sql).toContain("drop policy if exists \"read skill forge reviews\" on skill_forge_reviews");
    expect(sql).toContain("candidate_id is not null and public.can_read_skill_resource(workspace_id, candidate_id::text, project_id)");
    expect(sql).toContain("target_skill_id is not null and public.can_read_skill_resource(workspace_id, target_skill_id::text, project_id)");
    expect(sql).toContain("drop policy if exists \"read skill support files\" on skill_support_files");
    expect(sql).toContain("package_id is not null and public.can_read_skill_resource(workspace_id, package_id::text, project_id)");
    expect(sql).toContain("drop policy if exists \"read skill forge feedback\" on skill_forge_feedback");
  });
});

describe("schema contract: approval consumption", () => {
  it("uses a compare-and-set RPC for one-shot approval consumption", () => {
    const compactSql = allSql.replace(/\s+/g, " ").trim();
    expect(tableColumns.get("approval_requests")?.has("consumption_reservation_id")).toBe(true);
    expect(allSql).toContain("create unique index if not exists approval_requests_consumption_reservation_idx");
    expect(allSql).toContain("create or replace function public.reserve_approval_once");
    expect(allSql).toContain("create or replace function public.consume_approval_once");
    expect(allSql).toContain("create or replace function public.release_approval_reservation");
    expect(allSql).toContain("consumption_reservation_id = coalesce(consumption_reservation_id, p_reservation_id)");
    expect(compactSql).toContain("consumption_reservation_id = p_receipt_id and consumed_receipt_id is null");
    expect(compactSql).toContain("consumed_at is null or consumed_receipt_id = p_receipt_id");
    expect(allSql).toContain("on conflict (approval_id) do update");
    expect(allSql).toContain("revoke execute on function public.reserve_approval_once");
    expect(allSql).toContain("revoke execute on function public.consume_approval_once");
    expect(allSql).toContain("revoke execute on function public.release_approval_reservation");
    expect(supabaseStoreSrc).toMatch(/(?:this|ctx)\.client\.rpc\("reserve_approval_once"/);
    expect(allSql).toContain("to service_role");
    expect(supabaseStoreSrc).toMatch(/(?:this|ctx)\.client\.rpc\("consume_approval_once"/);
    expect(supabaseStoreSrc).toMatch(/(?:this|ctx)\.client\.rpc\("release_approval_reservation"/);
  });
});

describe("schema contract: workflow claim leases", () => {
  it("uses compare-and-set RPCs for cross-process task and schedule claims", () => {
    const compactSql = allSql.replace(/\s+/g, " ").trim();

    expect(tableColumns.get("workflow_tasks")?.has("version")).toBe(true);
    expect(tableColumns.get("workflow_tasks")?.has("claim_token")).toBe(true);
    expect(tableColumns.get("workflow_tasks")?.has("claim_lease_expires_at")).toBe(true);
    expect(tableColumns.get("workflow_schedules")?.has("version")).toBe(true);
    expect(tableColumns.get("workflow_schedules")?.has("claim_due_at")).toBe(true);

    expect(allSql).toContain("create or replace function public.claim_workflow_task_once");
    expect(allSql).toContain("create or replace function public.claim_workflow_schedule_once");
    expect(compactSql).toContain("and version = p_expected_version");
    expect(compactSql).toContain("coalesce(assigned_actor_id, actor_id) = p_actor_id");
    expect(compactSql).toContain("claim_token is null or claim_lease_expires_at is null or claim_lease_expires_at <= p_now");
    expect(compactSql).toContain("metadata = (coalesce(metadata, '{}'::jsonb) - 'activerunclaim') || jsonb_build_object");
    expect(allSql).toContain("revoke execute on function public.claim_workflow_task_once(uuid, uuid, uuid, uuid, text, timestamptz, timestamptz, integer)");
    expect(allSql).toContain("grant execute on function public.claim_workflow_task_once(uuid, uuid, uuid, uuid, text, timestamptz, timestamptz, integer) to service_role");
    expect(allSql).toContain("revoke execute on function public.claim_workflow_schedule_once(uuid, uuid, uuid, uuid, text, timestamptz, timestamptz, timestamptz, integer, text)");
    expect(allSql).toContain("grant execute on function public.claim_workflow_schedule_once(uuid, uuid, uuid, uuid, text, timestamptz, timestamptz, timestamptz, integer, text) to service_role");

    expect(supabaseStoreSrc).toContain('this.client.rpc("claim_workflow_task_once"');
    expect(supabaseStoreSrc).toContain('this.client.rpc("claim_workflow_schedule_once"');
    expect(workflowDelegationSrc).toContain("claimWorkflowTaskViaStore(store");
    expect(workflowDelegationSrc).toContain("runWorkflowScheduleNowViaStore(store");
    expect(workflowDelegationSrc).toContain("runDueWorkflowSchedulesViaStore(store");
    // usability-w0w1: the CLI claim moved to the point-operation path; the invariant is
    // unchanged — claims must reach the compare-and-set RPC. Pin the full new chain:
    // handler → claimWorkflowTaskPoint → claimWorkflowTaskAtomic → claim_workflow_task_once.
    expect(cliDelegationHandlerSrc).toContain("runtimeStore.claimWorkflowTaskPoint(");
    const taskPointOpsSrc = readFileSync(
      join(here, "..", "src", "supabase", "repositories", "task-point-ops.ts"),
      "utf8"
    );
    expect(taskPointOpsSrc).toContain("store.claimWorkflowTaskAtomic");
    expect(supabaseStoreSrc).toContain("async claimWorkflowTaskAtomic(");
    expect(cliRunsHandlerSrc).toContain("runWorkflowScheduleNowViaStore(runtimeStore");
    expect(cliRunsHandlerSrc).toContain("runDueWorkflowSchedulesViaStore(runtimeStore");
  });
});

describe("schema contract: trigger dispatch materialization", () => {
  it("uses an atomic RPC for Supabase inbound event to triggered task dispatch", () => {
    const compactSql = allSql.replace(/\s+/g, " ").trim();

    expect(tableColumns.get("inbound_events")?.has("workflow_task_id")).toBe(true);
    expect(tableColumns.get("workflow_tasks")?.has("inbound_event_id")).toBe(true);
    expect(tableColumns.get("workflow_tasks")?.has("trigger_id")).toBe(true);

    expect(allSql).toContain("create or replace function public.record_inbound_event_dispatch_once");
    expect(compactSql).toContain("select * into event_row from public.inbound_events");
    expect(compactSql).toContain("for update");
    expect(compactSql).toContain("insert into public.inbound_events");
    expect(compactSql).toContain("insert into public.workflow_tasks");
    expect(compactSql).toContain("update public.inbound_events set");
    expect(compactSql).toContain("workflow_task_id = task_row.id");
    expect(compactSql).toContain("and idempotency_key = p_task_idempotency_key");
    expect(allSql).toContain("revoke execute on function public.record_inbound_event_dispatch_once");
    expect(allSql).toContain("grant execute on function public.record_inbound_event_dispatch_once");

    expect(supabaseStoreSrc).toContain('this.client.rpc("record_inbound_event_dispatch_once"');
    expect(supabaseStoreSrc).toContain("async recordInboundEventAndDispatchAtomic");
    expect(supabaseStoreSrc).toContain('activeTrigger?.kind === "gardener-pass"');
    expect(supabaseStoreSrc).toContain("return recordInboundEventAndDispatchOnStore(this, input);");
    expect(workflowDelegationSrc).toContain("recordInboundEventAndDispatchViaStore(store");
    expect(cliSrc).toContain('handleTriggersCommand({ command, flags, runtimeStore');
    expect(cliTriggersSrc).toContain("recordInboundEventAndDispatchViaStore(runtimeStore");
  });
});

describe("schema contract: delegation task materialization", () => {
  it("uses an atomic RPC for Supabase delegate task creation", () => {
    const migrationSql = migrationSqlByName.get("20260618000300_delegation_dispatch_atomic_rpc.sql") ?? "";
    const compactSql = migrationSql.replace(/\s+/g, " ").trim();
    const methodStart = supabaseStoreEntrySrc.indexOf("async delegateTaskAtomic");
    const methodEnd = supabaseStoreEntrySrc.indexOf("protected autoMarkSeatPrivate", methodStart);
    const methodSrc = supabaseStoreEntrySrc.slice(methodStart, methodEnd);

    expect(migrationSql).toContain("create or replace function public.create_delegation_task_once");
    expect(compactSql).toContain("insert into public.workflow_tasks");
    expect(compactSql).toContain("insert into public.delegation_records");
    expect(compactSql).toContain("p_receipt_id");
    expect(compactSql).toContain("p_delegation_receipt_id");
    expect(compactSql).toContain("revoke execute on function public.create_delegation_task_once");
    expect(compactSql).toContain("from public, anon, authenticated");
    expect(compactSql).toContain("grant execute on function public.create_delegation_task_once");
    expect(compactSql).toContain("to service_role");

    expect(supabaseStoreSrc).toContain('this.client.rpc("create_delegation_task_once"');
    expect(supabaseStoreSrc).toContain("async delegateTaskAtomic");
    expect(supabaseStoreSrc).toContain("async delegateBatchAtomic");
    expect(supabaseStoreSrc).toContain("delegateBatchChildrenAtomicallyOnStore");
    expect(methodSrc.indexOf("this.appendReceipt")).toBeGreaterThanOrEqual(0);
    expect(methodSrc.indexOf("this.appendReceipt")).toBeLessThan(methodSrc.indexOf("await this.flush();"));
    expect(methodSrc.indexOf("await this.flush();")).toBeLessThan(methodSrc.indexOf('this.client.rpc("create_delegation_task_once"'));
    expect(methodSrc).not.toContain("if (planned.existing) return");
    expect(methodSrc).toContain("if (isTerminalWorkflowTaskStatus(committedTask.status))");
    expect(workflowDelegationSrc).toContain("delegateTaskViaStore(store");
    expect(cliDelegationHandlerSrc).toContain("delegateTaskViaStore(runtimeStore");
  });

  it("allocates the authoritative family generation before appending lineage artifacts", () => {
    const allocationSql = migrationSqlByName.get("20260721223000_allocate_delegation_generation.sql") ?? "";
    const compactAllocationSql = allocationSql.replace(/\s+/g, " ").trim();
    const methodStart = supabaseStoreEntrySrc.indexOf("async delegateTaskAtomic");
    const methodEnd = supabaseStoreEntrySrc.indexOf("protected autoMarkSeatPrivate", methodStart);
    const methodSrc = supabaseStoreEntrySrc.slice(methodStart, methodEnd);

    expect(compactAllocationSql).toContain(
      "create or replace function public.allocate_delegation_generation("
    );
    expect(compactAllocationSql).toContain("perform pg_advisory_xact_lock(hashtextextended(");
    expect(compactAllocationSql).toContain(
      "join unnest(p_family_keys, p_family_generations) family(key, generation)"
    );
    expect(compactAllocationSql).toContain(
      "v_task.status not in ('succeeded', 'failed', 'cancelled', 'blocked')"
    );
    expect(compactAllocationSql).toContain(
      "revoke execute on function public.allocate_delegation_generation(uuid, uuid, uuid, text, text[], smallint[]) from public, anon, authenticated"
    );
    expect(compactAllocationSql).toContain(
      "grant execute on function public.allocate_delegation_generation(uuid, uuid, uuid, text, text[], smallint[]) to service_role"
    );
    expect(methodSrc.indexOf('this.client.rpc("allocate_delegation_generation"'))
      .toBeLessThan(methodSrc.indexOf("this.appendReceipt"));
    expect(methodSrc).toContain("allocatedGeneration: { baseKey: allocatedBaseKey, generation: allocatedGeneration }");
  });
});

// Dogfood F3: claim-time project choice. The LATEST claim_agent definition (the
// last create-or-replace across sorted migrations wins in Postgres) must carry the
// optional p_target_project_id, validate it inside the target workspace, and drop
// the superseded 3-arg signature so RPC dispatch stays unambiguous.
describe("schema contract: claim_agent project choice (dogfood F3)", () => {
  const definitions = allSql.split("create or replace function public.claim_agent(").slice(1);
  const latest = definitions[definitions.length - 1] ?? "";
  const latestCompact = latest.replace(/\s+/g, " ").trim();

  it("declares the optional p_target_project_id parameter on the latest definition", () => {
    expect(definitions.length).toBeGreaterThan(0);
    expect(latestCompact).toContain("p_target_project_id uuid default null");
  });

  it("validates the explicit project against the target workspace (P0005) and keeps the default fallback", () => {
    expect(latestCompact).toContain("if p_target_project_id is not null then");
    expect(latestCompact).toContain("where id = p_target_project_id and workspace_id = p_target_workspace_id");
    expect(latestCompact).toContain("'p0005'");
    // Omitted → previous default selection preserved verbatim.
    expect(latestCompact).toContain("order by (slug = 'default') desc, created_at asc");
  });

  it("drops the superseded 3-arg signature before creating the 4-arg one", () => {
    expect(allSql).toContain("drop function if exists public.claim_agent(text, uuid, uuid);");
  });

  it("threads targetProjectId through the supabase store claimAgent call", () => {
    expect(supabaseStoreSrc).toContain("p_target_project_id: input.targetProjectId");
  });

  it("opens the version-ledger re-home guard only inside the latest claim_agent implementation", () => {
    expect(latestCompact).toContain("set_config('serai.allow_version_ledger_rehome', 'on', true)");
    expect(latestCompact).toContain("set_config('serai.allow_version_ledger_rehome', 'off', true)");
    expect(latestCompact).toContain("public.agent_enrollment_rehome_tables()");
  });
});

describe("schema contract: 2026-06-18 schema-review fixes", () => {
  // migrationSqlByName values keep their original newlines; flatten whitespace so multi-line
  // statements can be asserted with single-space substrings.
  const flat = (name: string) => (migrationSqlByName.get(name) ?? "").replace(/\s+/g, " ");
  const provisionRevoke = flat("20260619000100_provision_starter_revoke.sql");
  const initplan = flat("20260619000200_rls_initplan_select_wrap.sql");
  const fnHardening = flat("20260619000300_function_search_path_and_rls_autoenable_canon.sql");
  const dupDrop = flat("20260619000500_drop_duplicate_indexes.sql");
  const embeddingFks = flat("20260619000600_embedding_tenant_fks.sql");
  const typed = flat("20260619000700_typed_integrity_additions.sql");
  const documentRevisionPair = flat("20260619000900_document_current_revision_pair_fk.sql");

  it("P0: re-issues the provision_workspace_starter_content revoke in a fresh migration", () => {
    // The original revoke was edited into an already-applied file (apply-once no-op); the
    // fix must live in a NEW migration so the live ACL actually loses anon/authenticated.
    expect(provisionRevoke).toContain(
      "revoke execute on function public.provision_workspace_starter_content(uuid, uuid) from public, anon, authenticated"
    );
    expect(provisionRevoke).toContain(
      "grant execute on function public.provision_workspace_starter_content(uuid, uuid) to service_role"
    );
  });

  it("wraps every auth.uid() call in the initplan migration in a scalar subselect", () => {
    const total = (initplan.match(/auth\.uid\(\)/g) ?? []).length;
    const wrapped = (initplan.match(/\(select auth\.uid\(\)\)/g) ?? []).length;
    expect(total).toBeGreaterThan(0);
    expect(wrapped).toBe(total); // no bare auth.uid() left behind
    // all 8 advisor-flagged policies are recreated. owner_api_keys/agent_enrollments names are
    // UNQUOTED to match their originals (and keep the deny-all-by-design heuristic intact).
    for (const name of [
      '"create workspaces"',
      '"owner delete workspaces"',
      "owner_api_keys_select_own",
      "owner_api_keys_insert_own",
      "owner_api_keys_update_own",
      "agent_enrollments_select_claimed",
      '"read skill forge reviews"',
      '"owner manages owner elevation grants"'
    ]) {
      expect(initplan).toContain(`drop policy if exists ${name}`);
      expect(initplan).toContain(`create policy ${name}`);
    }
  });

  it("pins search_path on the 5 flagged invoker functions and captures rls_auto_enable into canon", () => {
    for (const sig of [
      "alter function public.seat_role_rank(seat_role) set search_path",
      "alter function public.set_scratchpad_notes_updated_at() set search_path",
      "alter function public.set_workspace_setup_progress_updated_at() set search_path",
      "alter function public.set_workspace_tuning_overrides_updated_at() set search_path",
      "alter function public.hybrid_retrieve_embeddings("
    ]) {
      expect(fnHardening).toContain(sig);
    }
    // rls_auto_enable + ensure_rls captured so a clean rebuild ships RLS-on by default;
    // event trigger guarded so the live one is never dropped.
    expect(fnHardening).toContain("create or replace function public.rls_auto_enable()");
    expect(fnHardening).toContain("revoke execute on function public.rls_auto_enable() from public, anon, authenticated");
    expect(fnHardening).toContain("if not exists (select 1 from pg_event_trigger where evtname = 'ensure_rls')");
    expect(fnHardening).toContain("create event trigger ensure_rls");
  });

  it("drops only the two genuine duplicate indexes (keeps the unique ones)", () => {
    expect(dupDrop).toContain("drop index if exists public.run_events_run_sequence_idx");
    expect(dupDrop).toContain("drop index if exists public.resource_scope_bindings_lookup_idx");
    // the UNIQUE coverers must not be dropped anywhere
    expect(allSql).not.toContain("drop index if exists public.run_events_sequence_unique");
    expect(allSql).not.toContain("drop index if exists public.resource_scope_bindings_unique");
  });

  it("gives all clone-created embedding tables workspace+project CASCADE FKs (no orphan tenant vectors)", () => {
    const cloneTables = [
      "embedding_chats",
      "embedding_receipts",
      "embedding_repo_chunks",
      "skills_embeddings",
      "tools_embeddings"
    ];
    for (const t of cloneTables) {
      // orphans purged before the constraint is added
      expect(embeddingFks).toContain(`delete from ${t} where workspace_id not in (select id from workspaces)`);
      expect(embeddingFks).toContain(
        `add constraint ${t}_workspace_id_fkey foreign key (workspace_id) references workspaces(id) on delete cascade`
      );
      expect(embeddingFks).toContain(
        `add constraint ${t}_project_id_fkey foreign key (project_id) references projects(id) on delete cascade`
      );
    }
    // embedding_memories had only the workspace FK (20260613000200); full parity adds project.
    expect(embeddingFks).toContain(
      "add constraint embedding_memories_project_id_fkey foreign key (project_id) references projects(id) on delete cascade"
    );
    // embedding_docs is the template: it carries inline (auto-named) tenant FKs from its
    // original CREATE TABLE, so there is no `_fkey` literal to grep -- assert the source.
    expect(allSql).toContain("create table embedding_docs");
    // every clone + the memories mirror now carries an explicitly-named workspace FK in canon.
    for (const t of ["embedding_memories", ...cloneTables]) {
      expect(allSql).toContain(`${t}_workspace_id_fkey`);
    }
  });

  it("adds the verified typed-integrity constraints (matching the code unions)", () => {
    expect(typed).toContain("bench_traces_decision_kind_check");
    expect(typed).toContain("'retrieval.rank'");
    expect(typed).toContain("'context.output'");
    expect(typed).toContain("integration_connections_status_check");
    expect(typed).toContain("'pending_auth'");
    expect(documentRevisionPair).toContain("document_revisions_document_id_id_unique unique (document_id, id)");
    expect(documentRevisionPair).toContain("drop constraint if exists documents_current_revision_id_fkey");
    expect(documentRevisionPair).toContain(
      "documents_current_revision_belongs_to_document_fkey foreign key (id, current_revision_id) references public.document_revisions(document_id, id) on delete set null (current_revision_id)"
    );
    expect(documentRevisionPair).toContain("validate constraint documents_current_revision_belongs_to_document_fkey");
  });
});

// -------------------------------------------------------------------------------------------------
// Operations Layer v1 (ADR adr-operations-layer-v1 + amendments; migration 20260706180000).
// -------------------------------------------------------------------------------------------------
describe("schema contract: operations layer v1", () => {
  it("creates the six durable tables", () => {
    for (const table of [
      "datasets",
      "dataset_ingests",
      "dataset_rows",
      "operations",
      "operation_dataset_links",
      "operation_cycles"
    ]) {
      expect(tableNames.has(table)).toBe(true);
    }
  });

  it("extends resource_version_kind with dataset + operation (parity with VersionedResourceKind)", () => {
    expect(allSql).toContain("alter type resource_version_kind add value if not exists 'dataset'");
    expect(allSql).toContain("alter type resource_version_kind add value if not exists 'operation'");
    const kinds = parseEnumValues("resource_version_kind");
    expect(kinds.has("dataset")).toBe(true);
    expect(kinds.has("operation")).toBe(true);
  });

  it("adds the operation schedule target + task kind", () => {
    expect(allSql).toContain("alter type workflow_schedule_target_kind add value if not exists 'operation'");
    expect(allSql).toContain("alter type workflow_task_kind add value if not exists 'operation-cycle'");
    expect(allSql).toContain("target_kind::text = 'operation' and target_operation_id is not null");
  });

  it("pins the new closed-domain enums to their TypeScript unions", () => {
    expect([...parseEnumValues("dataset_status")].sort()).toEqual(["active", "archived"]);
    expect([...parseEnumValues("dataset_ingest_status")].sort()).toEqual(["failed", "pending", "succeeded"]);
    expect([...parseEnumValues("operation_status")].sort()).toEqual(["active", "archived", "draft", "paused"]);
    expect([...parseEnumValues("operation_cycle_status")].sort()).toEqual(["abandoned", "completed", "open"]);
    expect([...parseEnumValues("operation_dataset_link_role")].sort()).toEqual(["read", "write"]);
  });

  it("carries a scope XOR check on every scoped table", () => {
    for (const table of [
      "datasets",
      "dataset_ingests",
      "dataset_rows",
      "operations",
      "operation_dataset_links",
      "operation_cycles"
    ]) {
      expect(allSql).toContain(`constraint ${table}_scope_check check`);
    }
  });

  it("enforces single-open + monotonic cycle numbers (amendment v1.1 #2)", () => {
    expect(allSql).toContain("create unique index operation_cycles_single_open_idx");
    expect(allSql.replace(/\s+/g, " ")).toContain("on operation_cycles(operation_id) where status = 'open'");
    expect(allSql).toContain("create unique index operation_cycles_number_idx");
  });

  it("scopes the ingest idempotency index to succeeded rows (amendment v1.1 #6)", () => {
    expect(allSql.replace(/\s+/g, " ")).toContain(
      "on dataset_ingests(dataset_id, idempotency_key) where idempotency_key is not null and status = 'succeeded'"
    );
  });

  it("enforces same-workspace + project-compatible dataset links (amendment v1.1 #1)", () => {
    expect(allSql).toContain("function public.enforce_operation_dataset_link_scope()");
    expect(allSql).toContain("create trigger operation_dataset_links_scope_trg");
  });

  it("locks the dataset_query + operation_cycle_open_once RPCs to the service role", () => {
    expect(allSql).toContain("revoke execute on function public.dataset_query(uuid, uuid, uuid, jsonb) from public, anon, authenticated");
    expect(allSql).toContain("grant execute on function public.dataset_query(uuid, uuid, uuid, jsonb) to service_role");
    expect(allSql).toContain("revoke execute on function public.operation_cycle_open_once");
    expect(allSql).toContain("from public, anon, authenticated");
  });

  it("keeps the dataset_query RPC count aggregate in parity with the TS evaluator", () => {
    const restoredBaseName = "20260707020000_dataset_query_strict.sql";
    const successorName = "20260807174248_dataset_query_strict_count_field_successor.sql";
    const guardText = "if v_fn = 'count' then if v_field is not null then raise exception 'dataset_query: fn \"count\" does not take a field'";
    const restoredBaseSql = migrationSqlByName.get(restoredBaseName)?.replace(/\s+/g, " ") ?? "";
    const successorSql = migrationSqlByName.get(successorName)?.replace(/\s+/g, " ") ?? "";

    expect(migrationFiles.indexOf(successorName)).toBeGreaterThan(migrationFiles.indexOf(restoredBaseName));
    expect(restoredBaseSql).not.toContain(guardText);
    expect(successorSql, `${successorName} is the applied forward-only invariant carrier`).toContain(guardText);
  });
});

describe("schema contract: immutable durable session binding", () => {
  const sessionBindingSql = migrationSqlByName.get("20260710000400_session_binding_immutability.sql") ?? "";

  it("guards workspace/project/agent ownership at the database update boundary", () => {
    expect(sessionBindingSql).toContain("create or replace function public.guard_session_binding_immutable()");
    expect(sessionBindingSql).toContain("new.workspace_id is distinct from old.workspace_id");
    expect(sessionBindingSql).toContain("new.project_id is distinct from old.project_id");
    expect(sessionBindingSql).toContain("new.agent_id is distinct from old.agent_id");
    expect(sessionBindingSql).toContain("using errcode = '23514'");
    expect(sessionBindingSql.replace(/\s+/g, " ")).toContain(
      "create trigger sessions_binding_immutable_guard before update of workspace_id, project_id, agent_id on public.sessions"
    );
  });

  it("keeps mutable session payload columns outside the immutable binding trigger", () => {
    const triggerHeader = sessionBindingSql.match(
      /create trigger sessions_binding_immutable_guard\s+before update of ([^\n]+) on public\.sessions/
    )?.[1];
    expect(triggerHeader?.split(",").map((column) => column.trim())).toEqual([
      "workspace_id",
      "project_id",
      "agent_id"
    ]);
    expect(sessionBindingSql).not.toContain("new.state is distinct from old.state");
    expect(sessionBindingSql).not.toContain("new.updated_at is distinct from old.updated_at");
  });
});

describe("schema contract: benchmark experiment lineage", () => {
  const lineageSql = migrationSqlByName.get("20260714000100_bench_experiment_lineage.sql") ?? "";
  const compact = lineageSql.replace(/\s+/g, " ");

  it("adds structured, complete run lineage for release-grade experiment rows", () => {
    for (const column of [
      "completed_at",
      "run_id",
      "adapter",
      "battery",
      "code_version",
      "tuning_version",
      "run_status",
      "expected_arm_cells"
    ]) {
      expect(lineageSql).toContain(`add column if not exists ${column}`);
      expect(lineageSql).toContain(`alter column ${column} set not null`);
    }
    expect(compact).toContain("check (run_status in ('completed', 'legacy'))");
    expect(compact).toContain("check (expected_arm_cells > 0)");
  });

  it("keeps the compatibility input until old deployed writers are drained", () => {
    expect(lineageSql).toContain("normalize_bench_experiment_event_lineage");
    expect(lineageSql).toContain("new.run_status := coalesce(nullif(new.run_status, ''), 'legacy')");
    expect(lineageSql).toContain("before insert on public.bench_experiment_events");
    expect(lineageSql).not.toContain("drop column if exists baseline_ref");
    expect(lineageSql).not.toContain("regexp_match");
  });
});

describe("schema contract: approval consumption receipt multi-use", () => {
  const receiptMultiUseSql = migrationSqlByName.get("20260715000100_approval_consumption_receipt_multi_use.sql") ?? "";
  const compact = receiptMultiUseSql.replace(/\s+/g, " ");

  it("keeps consume-once per approval while allowing one receipt to finalize multiple approvals", () => {
    expect(compact).toContain("drop constraint if exists approval_consumptions_receipt_id_key");
    expect(compact).toContain("create index if not exists approval_consumptions_receipt_id_idx on public.approval_consumptions(receipt_id)");
    expect(receiptMultiUseSql).not.toContain("drop constraint if exists approval_consumptions_approval_id_key");
  });
});

describe("schema contract: cold-tier receipt dependency safety", () => {
  const lifecycleSql = migrationSqlByName.get("20260725190000_lifecycle_frozen_system_maintenance.sql") ?? "";
  const compactLifecycle = lifecycleSql.replace(/\s+/g, " ");
  const coldDropSql = compactLifecycle.slice(
    compactLifecycle.indexOf("create or replace function public.drop_frozen_tool_receipt_partition")
  );

  interface ReceiptForeignKey {
    relation: string;
    column: string;
    onDelete: string;
  }

  function receiptForeignKeyInventory(): ReceiptForeignKey[] {
    const inventory = new Map<string, ReceiptForeignKey>();
    const add = (relation: string, column: string, onDelete: string) => {
      inventory.set(`${relation}.${column}`, { relation, column, onDelete });
    };

    for (const sql of migrationSqlByName.values()) {
      let createRelation: string | undefined;
      let alterRelation: string | undefined;
      for (const rawLine of sql.split("\n")) {
        const line = rawLine.trim();
        const create = line.match(
          /^create table\s+(?:if not exists\s+)?(?:public\.)?([a-z0-9_]+)\s*\(/
        );
        const alter = line.match(/^alter table\s+(?:public\.)?([a-z0-9_]+)\b/);
        if (create) createRelation = create[1]!;
        if (alter) alterRelation = alter[1]!;
        const relation = createRelation ?? alterRelation;
        if (relation) {
          const inline = line.match(
            /(?:add column\s+(?:if not exists\s+)?)?([a-z0-9_]+)\s+uuid(?:\s+not null)?\s+references\s+(?:public\.)?tool_call_receipts\s*\(\s*id\s*\)\s+on delete\s+(cascade|set null|restrict|no action)/
          );
          if (inline) add(relation, inline[1]!, inline[2]!);
          const tableConstraint = line.match(
            /foreign key\s*\(\s*([a-z0-9_]+)\s*\)\s+references\s+(?:public\.)?tool_call_receipts\s*\(\s*id\s*\)\s+on delete\s+(cascade|set null|restrict|no action)/
          );
          if (tableConstraint) add(relation, tableConstraint[1]!, tableConstraint[2]!);
        }
        if (line === ");") createRelation = undefined;
        if (alterRelation && line.includes(";")) alterRelation = undefined;
      }
    }

    return [...inventory.values()].sort((left, right) =>
      `${left.relation}.${left.column}`.localeCompare(`${right.relation}.${right.column}`)
    );
  }

  it("pins every current foreign key to the receipt ledger, including its delete action", () => {
    expect(receiptForeignKeyInventory()).toEqual([
      { relation: "agent_template_installs", column: "receipt_id", onDelete: "set null" },
      { relation: "agent_template_versions", column: "source_receipt_id", onDelete: "set null" },
      { relation: "agent_templates", column: "receipt_id", onDelete: "set null" },
      { relation: "approval_consumptions", column: "receipt_id", onDelete: "cascade" },
      { relation: "approval_requests", column: "consumed_receipt_id", onDelete: "set null" },
      { relation: "approval_requests", column: "decision_receipt_id", onDelete: "set null" },
      { relation: "approval_requests", column: "request_receipt_id", onDelete: "set null" },
      { relation: "capability_recipe_versions", column: "source_receipt_id", onDelete: "set null" },
      { relation: "capability_recipes", column: "receipt_id", onDelete: "set null" },
      { relation: "compaction_artifacts", column: "receipt_id", onDelete: "set null" },
      { relation: "dataset_ingests", column: "receipt_id", onDelete: "set null" },
      { relation: "dataset_ingests", column: "source_receipt_id", onDelete: "set null" },
      { relation: "dataset_ingests", column: "voided_receipt_id", onDelete: "set null" },
      { relation: "datasets", column: "source_receipt_id", onDelete: "set null" },
      { relation: "delegation_messages", column: "request_receipt_id", onDelete: "set null" },
      { relation: "delegation_messages", column: "resolution_receipt_id", onDelete: "set null" },
      { relation: "delegation_records", column: "receipt_id", onDelete: "set null" },
      { relation: "delegation_records", column: "result_receipt_id", onDelete: "set null" },
      { relation: "document_revisions", column: "source_receipt_id", onDelete: "set null" },
      { relation: "facts", column: "source_receipt_id", onDelete: "set null" },
      { relation: "forge_action_events", column: "receipt_id", onDelete: "restrict" },
      { relation: "hook_closeout_checkpoints", column: "receipt_id", onDelete: "restrict" },
      { relation: "hook_events", column: "receipt_id", onDelete: "set null" },
      { relation: "operation_cycles", column: "receipt_id", onDelete: "set null" },
      { relation: "operations", column: "source_receipt_id", onDelete: "set null" },
      { relation: "policy_bundles", column: "source_receipt_id", onDelete: "set null" },
      { relation: "recipe_run_plans", column: "receipt_id", onDelete: "set null" },
      { relation: "run_events", column: "receipt_id", onDelete: "set null" },
      { relation: "skill_improvements", column: "decision_receipt_id", onDelete: "set null" },
      { relation: "skill_outcome_events", column: "receipt_id", onDelete: "set null" },
      { relation: "tool_enrichment_feedback", column: "source_receipt_id", onDelete: "set null" },
      { relation: "tool_invocation_attempts", column: "receipt_id", onDelete: "set null" },
      { relation: "tool_invocation_sagas", column: "final_receipt_id", onDelete: "set null" },
      { relation: "tool_trust_presets", column: "receipt_id", onDelete: "set null" },
      { relation: "war_room_events", column: "receipt_id", onDelete: "set null" },
      { relation: "workflow_live_items", column: "receipt_id", onDelete: "set null" },
      { relation: "workflow_schedules", column: "receipt_id", onDelete: "set null" },
      { relation: "workflow_tasks", column: "receipt_id", onDelete: "set null" },
      { relation: "workflow_tasks", column: "result_receipt_id", onDelete: "set null" },
      { relation: "workspace_setup_progress", column: "receipt_id", onDelete: "set null" },
      { relation: "workspace_tuning_overrides", column: "activation_receipt_id", onDelete: "set null" },
      { relation: "workspace_tuning_overrides", column: "proposal_receipt_id", onDelete: "set null" }
    ]);
  });

  it("pins the lifecycle classification of every receipt-dependent relation", () => {
    const relationClassification = [...new Set(
      receiptForeignKeyInventory().map(({ relation }) => relation)
    )].map((relation) => {
      const entry = dataLifecycleRegistry.find((candidate) => candidate.relation === relation);
      return [relation, entry?.lifecycleClass, entry?.terminalAction];
    });

    expect(relationClassification).toEqual([
      ["agent_template_installs", "user-resource", "archive"],
      ["agent_template_versions", "user-resource", "archive"],
      ["agent_templates", "user-resource", "archive"],
      ["approval_consumptions", "immutable-evidence", "tier"],
      ["approval_requests", "workflow-control", "expire-settle"],
      ["capability_recipe_versions", "user-resource", "archive"],
      ["capability_recipes", "user-resource", "archive"],
      ["compaction_artifacts", "derived-index", "rebuild-delete"],
      ["dataset_ingests", "user-resource", "archive"],
      ["datasets", "user-resource", "archive"],
      ["delegation_messages", "workflow-control", "expire-settle"],
      ["delegation_records", "workflow-control", "expire-settle"],
      ["document_revisions", "immutable-evidence", "tier"],
      ["facts", "user-resource", "archive"],
      ["forge_action_events", "immutable-evidence", "tier"],
      ["hook_closeout_checkpoints", "immutable-evidence", "tier"],
      ["hook_events", "live-projection", "delete-after-source"],
      ["operation_cycles", "workflow-control", "expire-settle"],
      ["operations", "user-resource", "archive"],
      ["policy_bundles", "user-resource", "archive"],
      ["recipe_run_plans", "workflow-control", "expire-settle"],
      ["run_events", "immutable-evidence", "tier"],
      ["skill_improvements", "user-resource", "archive"],
      ["skill_outcome_events", "immutable-evidence", "tier"],
      ["tool_enrichment_feedback", "user-resource", "archive"],
      ["tool_invocation_attempts", "immutable-evidence", "tier"],
      ["tool_invocation_sagas", "immutable-evidence", "tier"],
      ["tool_trust_presets", "user-resource", "archive"],
      ["war_room_events", "live-projection", "delete-after-source"],
      ["workflow_live_items", "live-projection", "delete-after-source"],
      ["workflow_schedules", "workflow-control", "expire-settle"],
      ["workflow_tasks", "workflow-control", "expire-settle"],
      ["workspace_setup_progress", "user-resource", "archive"],
      ["workspace_tuning_overrides", "user-resource", "archive"]
    ]);
  });

  it("catalog-locks every current dependency and refuses linked rows before receipt deletion", () => {
    expect(coldDropSql).toContain("from pg_catalog.pg_constraint fk");
    expect(coldDropSql).toContain("fk.confrelid = 'public.tool_call_receipts'::regclass");
    expect(coldDropSql).toContain("'lock table %i.%i in share row exclusive mode'");
    expect(coldDropSql).toContain("'on candidate.id = dependency.%i'");
    expect(coldDropSql.indexOf("v_dependency_references > 0"))
      .toBeLessThan(coldDropSql.indexOf("set_config('serai.allow_receipt_delete', 'on', true)"));
  });
});

describe("schema contract: live function advisor hardening", () => {
  const hardeningSql = migrationSqlByName.get("20260713003052_harden_function_acl_and_search_path.sql") ?? "";
  const compact = hardeningSql.replace(/\s+/g, " ");

  it("pins the saga timestamp trigger to an empty search path", () => {
    expect(compact).toContain("alter function public.set_tool_invocation_sagas_updated_at() set search_path = ''");
  });

  it.each([
    "has_workspace_role(uuid, public.seat_role)",
    "can_read_workspace(uuid)",
    "can_write_workspace(uuid)",
    "can_admin_workspace(uuid)",
    "can_read_resource(uuid, text, text, uuid, text)",
    "can_read_resource_version(uuid, text, uuid, uuid)",
    "can_read_skill_resource(uuid, text, uuid)"
  ])("removes unauthenticated direct execution from %s", (signature) => {
    expect(compact).toContain(`revoke execute on function public.${signature} from public, anon`);
    expect(compact).toContain(`grant execute on function public.${signature} to authenticated, service_role`);
  });

  it("keeps the enrollment rehome registry internal to service-role/definer callers", () => {
    expect(compact).toContain(
      "revoke execute on function public.agent_enrollment_rehome_tables() from public, anon, authenticated"
    );
    expect(compact).toContain("grant execute on function public.agent_enrollment_rehome_tables() to service_role");
  });
});

describe("schema contract: atomic agent-template install claim", () => {
  const statusSql = migrationSqlByName.get("20260716000100_agent_template_install_claim_status.sql") ?? "";
  const claimSql = migrationSqlByName.get("20260716000200_agent_template_install_atomic_claim.sql") ?? "";
  const compact = claimSql.replace(/\s+/g, " ");

  it("adds the claim state in its own committed migration", () => {
    expect(statusSql).toContain("add value if not exists 'installing'");
    expect(claimSql).not.toContain("alter type agent_template_install_status");
  });

  it("serializes NULL-safe active install scopes before materialization", () => {
    expect(compact).toContain("agent_template_installs_active_global_idx");
    expect(compact).toContain("where project_id is null and status <> 'uninstalled'");
    expect(compact).toContain("agent_template_installs_active_project_idx");
    expect(compact).toContain("where project_id is not null and status <> 'uninstalled'");
    expect(compact).toContain("create or replace function public.claim_agent_template_install");
    expect(compact).toContain("status = 'installing'");
    expect(compact).toContain("interval '15 minutes'");
  });

  it("keeps the claim RPC service-role only", () => {
    expect(compact).toContain("from public, anon, authenticated");
    expect(compact).toContain("to service_role");
  });
});

describe("schema contract: context-v4 exposure ledger", () => {
  const exposureSql = migrationSqlByName.get("20260716124500_context_exposures.sql") ?? "";
  const compact = exposureSql.replace(/\s+/g, " ");

  it("creates one scoped ledger with RLS, coverage indexes, and bounded evidence fields", () => {
    expect(exposureSql).toContain("create table if not exists public.context_exposures");
    expect(exposureSql).toContain("workspace_id uuid not null references public.workspaces(id) on delete cascade");
    expect(exposureSql).toContain("context_exposures_scope_check");
    expect(exposureSql).toContain("context_exposures_rendered_selected_check");
    expect(exposureSql).toContain("context_exposures_outcome_rendered_check");
    expect(exposureSql).toContain("alter table public.context_exposures enable row level security");
    expect(compact).toContain("for select using (can_read_workspace(workspace_id))");
    expect(compact).toContain("for insert with check (can_write_workspace(workspace_id))");
    expect(compact).toContain("for update using (can_write_workspace(workspace_id)) with check (can_write_workspace(workspace_id))");
  });

  it("permits monotonic render/outcome patches and provisional-agent rehome as the 2026-07-16 ledger shipped it", () => {
    expect(exposureSql).toContain("create or replace function public.guard_context_exposure_mutation()");
    expect(exposureSql).toContain("context exposure rendered state cannot be reverted");
    expect(exposureSql).toContain("context exposure outcome cannot be rewritten");
    expect(exposureSql).toContain("current_setting('serai.allow_version_ledger_rehome', true) = 'on'");
    expect(exposureSql).toContain("enrollment.provisional_workspace_id = old.workspace_id");
    expect(exposureSql).toContain("context_exposures_delete_guard");
    expect(exposureSql).toContain("context_exposures_truncate_guard");
    expect(exposureSql).toContain("'context_exposures'");
  });

  it("keeps the Supabase write path batched and the hydration path registered", () => {
    expect(supabaseStoreSrc).toContain('.from("context_exposures")');
    expect(supabaseStoreSrc).toContain('.upsert(rows, { onConflict: "id" })');
    expect(supabaseRefreshConfigSrc).toContain('context_exposures: ["retrieval"]');
  });
});

// W-37-10: citation use used to be stamped into the write-once `outcome` slot, so the first
// evidence-backed helped/misled after the sensor fired was refused at both boundaries. Use now
// has its own monotonic column; these pins keep the two evidence classes separated in SQL, in the
// guard trigger, and on both halves of the Supabase round trip.
describe("schema contract: context-exposure citation-use marker", () => {
  const useSql = migrationSqlByName.get("20260921000200_context_exposure_citation_use.sql") ?? "";
  const compact = useSql.replace(/\s+/g, " ");
  const exposureSrc = readFileSync(join(here, "..", "src", "context", "exposure.ts"), "utf8");

  it("adds a nullable used_at column that requires rendered evidence", () => {
    expect(compact).toContain("alter table public.context_exposures add column if not exists used_at timestamptz");
    expect(compact).toContain(
      "add constraint context_exposures_used_rendered_check check (used_at is null or rendered)"
    );
    // Forward-only + re-runnable: no `add constraint if not exists` exists in Postgres.
    expect(compact).toContain("drop constraint if exists context_exposures_used_rendered_check");
    expect(compact).toContain("create index if not exists context_exposures_used_idx");
    // Nullable and un-backfilled, so every row written before the apply reads as "never used".
    expect(useSql).not.toMatch(/used_at timestamptz not null/);
    expect(useSql).not.toMatch(/\bupdate public\.context_exposures\b/);
  });

  it("keeps used_at out of the immutable decision evidence and monotonic on its own", () => {
    expect(compact).toContain("create or replace function public.guard_context_exposure_mutation()");
    expect(compact).toContain(
      "(to_jsonb(new) - 'rendered' - 'used_at' - 'outcome') <> (to_jsonb(old) - 'rendered' - 'used_at' - 'outcome')"
    );
    // First-write-wins by coercion, matching patchContextExposuresInDataset: a replayed or
    // concurrent use claim keeps the first timestamp instead of failing the whole patch.
    expect(compact).toContain("if old.used_at is not null then new.used_at := old.used_at; end if;");
    expect(compact).not.toContain("citation use cannot be rewritten");
    expect(compact).toContain("context exposure citation use requires rendered evidence");
    // The replacement must not weaken the pins the original guard shipped.
    expect(compact).toContain("context exposure decision evidence is immutable");
    expect(compact).toContain("context exposure rendered state cannot be reverted");
    expect(compact).toContain("context exposure outcome cannot be rewritten");
    expect(compact).toContain("context exposure outcome requires rendered evidence");
    expect(compact).toContain("current_setting('serai.allow_version_ledger_rehome', true) = 'on'");
  });

  it("round-trips used_at through the Supabase write, patch, and read paths", () => {
    expect(supabaseStoreSrc).toContain("{ used_at: record.usedAt }");
    expect(supabaseStoreSrc).toContain('usedAt: getRowString(row, "used_at")');
    expect(supabaseStoreSrc).toContain("{ used_at: row.used_at }");
  });

  it("stops the citation sensor from writing a verdict", () => {
    expect(exposureSrc).toContain("markContextCitationUse");
    expect(exposureSrc).toContain("exposure.usedAt === undefined");
    expect(exposureSrc).not.toContain('outcome: "unknown"');
    // The write-once verdict rule itself is unchanged.
    expect(exposureSrc).toContain("already has outcome ${record.outcome} and cannot be rewritten.");
  });
});

describe("schema contract: join-invitation scope hardening", () => {
  const hardeningSql = migrationSqlByName.get("20260716150000_join_invitation_scope_hardening.sql") ?? "";
  const compact = hardeningSql.replace(/\s+/g, " ");

  it("revokes direct write DML on the governed tables from anon/authenticated", () => {
    expect(compact).toContain("revoke insert, update, delete on public.join_invitations from public, anon, authenticated");
    expect(compact).toContain("revoke insert, update, delete on public.context_exposures from public, anon, authenticated");
  });

  it("adds workspace co-tenancy to both pending-member dereferences in consume", () => {
    expect(compact).toContain("create or replace function public.consume_join_invitation");
    expect(compact).toContain("where id = v_row.pending_member_id and workspace_id = v_row.workspace_id");
    expect(compact).toContain(
      "where id = v_row.pending_member_id and status = 'invited' and workspace_id = v_row.workspace_id"
    );
    // The unqualified bare-primary-key dereference (the shipped vulnerability) is gone.
    expect(hardeningSql).not.toMatch(/where id = v_row\.pending_member_id;\s*$/m);
  });
});

describe("schema contract: invitee-owned invitation agent claim", () => {
  const inviteeClaimSql = migrationSqlByName.get("20260717133000_invitee_owned_agent_invitation_claim.sql") ?? "";
  const hardeningSql = migrationSqlByName.get("20260716150000_join_invitation_scope_hardening.sql") ?? "";
  const compact = inviteeClaimSql.replace(/\s+/g, " ");
  const hardeningCompact = hardeningSql.replace(/\s+/g, " ");

  it("adds the email-verified, invitation-authorized invitee RPC without replacing existing claim paths", () => {
    expect(compact).toContain("create or replace function public.claim_agent_with_invitation_as_invitee(");
    expect(compact).toContain("where id = p_claimant_user_id and email_confirmed_at is not null");
    expect(compact).toContain("v_verified_email <> lower(v_invitation.invite_email)");
    expect(compact).toContain("owner_id = p_claimant_user_id");
    expect(compact).toContain("from public.consume_join_invitation(");
    expect(inviteeClaimSql).not.toMatch(/create or replace function public\.claim_agent\s*\(/);
    expect(inviteeClaimSql).not.toMatch(/create or replace function public\.claim_agent_with_invitation\s*\(/);
  });

  it("keeps governed invitation DML revoked and the hardened consume co-tenancy predicates intact", () => {
    expect(hardeningCompact).toContain(
      "revoke insert, update, delete on public.join_invitations from public, anon, authenticated"
    );
    expect(hardeningCompact).toContain(
      "where id = v_row.pending_member_id and workspace_id = v_row.workspace_id"
    );
    expect(hardeningCompact).toContain(
      "where id = v_row.pending_member_id and status = 'invited' and workspace_id = v_row.workspace_id"
    );
  });

  it("re-declares service-role-only execution after the SECURITY DEFINER body", () => {
    const bodyEnd = inviteeClaimSql.lastIndexOf("$$;");
    const revoke = inviteeClaimSql.lastIndexOf(
      "revoke execute on function public.claim_agent_with_invitation_as_invitee(text, text, uuid, text, timestamptz)"
    );
    const grant = inviteeClaimSql.lastIndexOf(
      "grant execute on function public.claim_agent_with_invitation_as_invitee(text, text, uuid, text, timestamptz)"
    );
    expect(compact).toContain("security definer set search_path = public");
    expect(bodyEnd).toBeGreaterThan(0);
    expect(revoke).toBeGreaterThan(bodyEnd);
    expect(grant).toBeGreaterThan(revoke);
    expect(compact).toContain("from public, anon, authenticated");
    expect(compact).toContain("to service_role");
  });
});

describe("schema contract: scratchpad exact-dedupe occurrence substrate", () => {
  const migration = migrationSqlByName.get("20260720100000_scratchpad_unify_v1.sql") ?? "";
  const compact = migration.replace(/\s+/g, " ");

  it("adds the canonical note aggregate columns and NULL-safe partial unique identity", () => {
    for (const column of [
      "content_key text",
      "normalization_version smallint",
      "labels text[] not null default '{}'::text[]",
      "occurrence_count integer not null default 1",
      "first_seen_at timestamptz",
      "last_seen_at timestamptz",
      "reporter_actor_ids uuid[] not null default '{}'::uuid[]",
      "reporter_surfaces text[] not null default '{}'::text[]",
      "duplicate_of_id uuid references public.scratchpad_notes(id)",
      "related_note_ids uuid[] not null default '{}'::uuid[]"
    ]) {
      expect(compact).toContain(`add column if not exists ${column}`);
    }
    expect(compact).toContain("create unique index if not exists scratchpad_notes_canonical_content_key_uidx");
    expect(compact).toContain("coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid)");
    expect(compact).toContain("where content_key is not null and duplicate_of_id is null");
  });

  it("creates the janitor-exempt occurrence ledger with its exact replay key and mirrored RLS", () => {
    for (const column of [
      "workspace_id uuid not null references public.workspaces(id) on delete cascade",
      "project_id uuid references public.projects(id) on delete cascade",
      "note_id uuid not null references public.scratchpad_notes(id) on delete cascade",
      "occurrence_key text not null",
      "actor_id uuid not null",
      "surface text not null",
      "session_id text",
      "source_receipt_id uuid",
      "task_id uuid",
      "run_id uuid",
      "created_at timestamptz not null default now()"
    ]) {
      expect(compact).toContain(column);
    }
    expect(compact).toContain("unique (workspace_id, occurrence_key)");
    expect(compact).toContain("the janitor must not purge this ledger");
    expect(compact).toContain("for select using (public.can_read_workspace(workspace_id))");
    expect(compact).toContain("for all using (public.can_write_workspace(workspace_id)) with check (public.can_write_workspace(workspace_id))");
  });

  it("keeps canonical resolution, occurrence replay, aggregation, and reopen in one locked service-role RPC", () => {
    expect(compact).toContain("create or replace function public.scratchpad_intake_atomic(");
    expect(compact).toContain("returns table(note public.scratchpad_notes, outcome text)");
    expect(compact).toContain("for update");
    expect(compact).toContain("exception when unique_violation");
    expect(compact).toContain("return query select v_canonical, 'replayed'::text");
    expect(compact).toContain("occurrence_count = coalesce(current_note.occurrence_count, 1) + 1");
    expect(compact).toContain("case when current_note.status = 'resolved' then 'open' else current_note.status end");
    expect(compact).toContain("'occurrencekey', p_occurrence->>'occurrence_key'");
    expect(compact).toContain("security definer set search_path = public");
    expect(compact).toContain("revoke execute on function public.scratchpad_intake_atomic(jsonb, text, smallint, jsonb) from public, anon, authenticated");
    expect(compact).toContain("grant execute on function public.scratchpad_intake_atomic(jsonb, text, smallint, jsonb) to service_role");
  });

  it("keeps occurrence evidence on the provisional-agent rehome path", () => {
    expect(compact).toContain("'scratchpad_note_occurrences'");
  });
});

describe("schema contract: scratchpad duplicate metadata CAS intake", () => {
  const migrationName = "20260724170457_scratchpad_intake_metadata_cas.sql";
  const migration = migrationSqlByName.get(migrationName) ?? "";
  const compact = migration.replace(/\s+/g, " ");
  const rawCompact = readFileSync(join(migrationsDir, migrationName), "utf8")
    .toLowerCase()
    .replace(/--\s?/g, " ")
    .replace(/\s+/g, " ");

  it("is a new forward migration after the applied statement-level broadcast migration", () => {
    expect(migrationName.localeCompare("20260724120000_statement_level_sync_broadcast.sql"))
      .toBeGreaterThan(0);
    expect(migration, "forward-only scratchpad metadata CAS migration").not.toEqual("");
    expect(compact).not.toContain("alter table public.scratchpad_notes");
    expect(compact).not.toContain("drop table");
  });

  it("bounds metadata with one service-role-only SECURITY INVOKER validator", () => {
    expect(compact).toMatch(
      /create or replace function public\.scratchpad_assert_metadata_bounds_v1\(\s*p_metadata jsonb\s*\)/
    );
    expect(compact).toContain("language plpgsql immutable security invoker set search_path = ''");
    expect(compact).toContain("jsonb_typeof(p_metadata) <> 'object'");
    expect(compact).toContain("> 32768");
    expect(compact).toContain("> 8");
    expect(compact).toContain("where walk.depth < 9");
    expect(compact).toContain("> 128");
    expect(compact).toContain("> 4096");
    expect(compact).toContain(
      "revoke execute on function public.scratchpad_assert_metadata_bounds_v1(jsonb) from public, anon, authenticated"
    );
    expect(compact).toContain(
      "grant execute on function public.scratchpad_assert_metadata_bounds_v1(jsonb) to service_role"
    );
  });

  it("pins application-first rollout with no legacy fallback", () => {
    expect(rawCompact).toContain("rollout order is application first, migration second");
    expect(rawCompact).toContain(
      "fixed repository intentionally fails closed while these v2 rpcs are unavailable"
    );
    expect(rawCompact).toContain("do not add a fallback to the legacy rpc");
    expect(rawCompact).toContain(
      "duplicate/race calls through that wrapper fail closed with sqlstate 40001"
    );
  });

  it("probes canonical metadata by id + digest without returning oversized JSON", () => {
    expect(compact).toMatch(
      /create or replace function public\.scratchpad_intake_metadata_probe\(\s*p_workspace_id uuid,\s*p_project_id uuid,\s*p_content_key text\s*\)/
    );
    expect(compact).toMatch(
      /returns table\(\s*canonical_id uuid,\s*metadata jsonb,\s*metadata_sha256 text,\s*metadata_octets integer,\s*metadata_too_large boolean\s*\)/
    );
    expect(compact).toContain("language sql stable security invoker");
    expect(compact).toContain("extensions.digest(");
    expect(compact).toContain("convert_to(canonical.metadata::text, 'utf8')");
    expect(compact).toContain("'sha256'");
    expect(compact).toContain(
      "case when facts.metadata_octets <= 32768 then canonical.metadata else null end"
    );
    expect(compact).toContain(
      "revoke execute on function public.scratchpad_intake_metadata_probe(uuid, uuid, text) from public, anon, authenticated"
    );
    expect(compact).toContain(
      "grant execute on function public.scratchpad_intake_metadata_probe(uuid, uuid, text) to service_role"
    );
  });

  it("locks, attests, repairs, and bounds prospective reopen metadata before occurrence evidence", () => {
    expect(compact).toContain(
      "create or replace function public.scratchpad_intake_atomic_v2("
    );
    expect(compact).toContain("returns table(note public.scratchpad_notes, outcome text)");
    expect(compact).toContain("language plpgsql security invoker set search_path = public, extensions");
    expect(compact).toContain(
      "p_expected_canonical_id uuid, p_expected_metadata_sha256 text, p_safe_canonical_metadata jsonb"
    );
    expect(compact).toContain("using errcode = '40001'");
    expect(compact).toContain("v_metadata_sha256 := encode(");
    expect(compact).toContain("convert_to(v_canonical.metadata::text, 'utf8')");
    expect(compact).toContain("'hex'");
    expect(compact).toContain(
      "perform public.scratchpad_assert_metadata_bounds_v1(v_next_metadata)"
    );
    expect(compact).toContain(
      "coalesce( nullif(p_occurrence->>'created_at', '')::timestamptz, v_now )"
    );

    const canonicalLock = compact.indexOf("for update");
    const attestation = compact.indexOf("v_metadata_sha256 := encode");
    const prospectiveBounds = compact.indexOf(
      "perform public.scratchpad_assert_metadata_bounds_v1(v_next_metadata)"
    );
    const occurrenceInsert = compact.indexOf(
      "insert into public.scratchpad_note_occurrences",
      prospectiveBounds
    );
    expect(canonicalLock).toBeGreaterThan(0);
    expect(attestation).toBeGreaterThan(canonicalLock);
    expect(prospectiveBounds).toBeGreaterThan(attestation);
    expect(occurrenceInsert).toBeGreaterThan(prospectiveBounds);
  });

  it("repairs replay metadata without persisting a prospective reopen marker", () => {
    expect(compact).toContain(
      "if v_occurrence_note_id is distinct from v_canonical.id then"
    );
    expect(compact).toContain(
      "scratchpad occurrence key already belongs to a different canonical note"
    );
    expect(compact).toContain("return query select v_canonical, 'replayed'::text");
    expect(compact).toContain(
      "if v_canonical.metadata <> p_safe_canonical_metadata then"
    );
    expect(compact).toContain("set metadata = p_safe_canonical_metadata");
    expect(compact).toContain("metadata = v_next_metadata");
    expect(compact).toContain(
      "occurrence_count = coalesce(current_note.occurrence_count, 1) + 1"
    );

    const safeRepair = compact.indexOf(
      "set metadata = p_safe_canonical_metadata"
    );
    const occurrenceInsert = compact.indexOf(
      "insert into public.scratchpad_note_occurrences",
      safeRepair
    );
    const replayReturn = compact.indexOf(
      "return query select v_canonical, 'replayed'::text",
      occurrenceInsert
    );
    const successfulReopenMetadata = compact.indexOf(
      "metadata = v_next_metadata",
      replayReturn
    );
    expect(safeRepair).toBeGreaterThan(0);
    expect(occurrenceInsert).toBeGreaterThan(safeRepair);
    expect(replayReturn).toBeGreaterThan(occurrenceInsert);
    expect(successfulReopenMetadata).toBeGreaterThan(replayReturn);
  });

  it("replaces the legacy RPC with an absent-attestation wrapper that fails closed on duplicates", () => {
    expect(compact).toMatch(
      /create or replace function public\.scratchpad_intake_atomic\(\s*p_note jsonb,\s*p_content_key text,\s*p_normalization_version smallint,\s*p_occurrence jsonb\s*\)/
    );
    expect(compact).toContain("language sql security invoker set search_path = public, extensions");
    expect(compact).toContain("from public.scratchpad_intake_atomic_v2(");
    expect(compact).toContain("null::uuid, null::text, null::jsonb");
    expect(compact).toMatch(
      /revoke execute on function public\.scratchpad_intake_atomic_v2\(\s*jsonb,\s*text,\s*smallint,\s*jsonb,\s*uuid,\s*text,\s*jsonb\s*\) from public, anon, authenticated/
    );
    expect(compact).toMatch(
      /grant execute on function public\.scratchpad_intake_atomic_v2\(\s*jsonb,\s*text,\s*smallint,\s*jsonb,\s*uuid,\s*text,\s*jsonb\s*\) to service_role/
    );
    expect(compact).toContain(
      "revoke execute on function public.scratchpad_intake_atomic(jsonb, text, smallint, jsonb) from public, anon, authenticated"
    );
    expect(compact).toContain(
      "grant execute on function public.scratchpad_intake_atomic(jsonb, text, smallint, jsonb) to service_role"
    );
  });
});

describe("schema contract: scratchpad occurrence evidence is append-only", () => {
  const hardening = migrationSqlByName.get("20260721220000_scratchpad_occurrence_worm.sql") ?? "";
  const compact = hardening.replace(/\s+/g, " ");

  it("removes direct client mutation and guards update, delete, and truncate at the database boundary", () => {
    expect(compact).toContain(
      "drop policy if exists \"write scratchpad note occurrences\" on public.scratchpad_note_occurrences"
    );
    expect(compact).toContain(
      "revoke insert, update, delete, truncate on table public.scratchpad_note_occurrences from public, anon, authenticated"
    );
    expect(compact).toContain(
      "create or replace function public.forbid_scratchpad_note_occurrence_mutation()"
    );
    expect(compact).toContain(
      "create trigger scratchpad_note_occurrences_update_guard before update on public.scratchpad_note_occurrences"
    );
    expect(compact).toContain(
      "create trigger scratchpad_note_occurrences_delete_guard before delete on public.scratchpad_note_occurrences"
    );
    expect(compact).toContain(
      "create trigger scratchpad_note_occurrences_truncate_guard before truncate on public.scratchpad_note_occurrences"
    );
  });

  it("allows only byte-identical no-ops or the established provisional-agent scope rehome", () => {
    expect(compact).toContain("if to_jsonb(new) = to_jsonb(old) then return new");
    expect(compact).toContain(
      "(to_jsonb(new) - 'workspace_id' - 'project_id') = (to_jsonb(old) - 'workspace_id' - 'project_id')"
    );
    expect(compact).toContain(
      "current_setting('serai.allow_version_ledger_rehome', true) = 'on'"
    );
    expect(compact).toContain("enrollment.provisional_workspace_id = old.workspace_id");
    expect(compact).toContain("enrollment.status = 'pending'");
    expect(compact).toContain(
      "scratchpad_note_occurrences are append-only (only claim_agent re-home may update)"
    );
  });
});

describe("schema contract: scratchpad occurrence evidence is scope-consistent", () => {
  const scopeGuard = migrationSqlByName.get("20260721221000_scratchpad_occurrence_scope_guard.sql") ?? "";
  const compact = scopeGuard.replace(/\s+/g, " ");

  it("rejects missing notes and mismatched note tenancy", () => {
    expect(compact).toContain("from public.scratchpad_notes note where note.id = new.note_id");
    expect(compact).toContain("scratchpad occurrence note % does not exist");
    expect(compact).toContain("new.workspace_id <> v_note_workspace_id");
    expect(compact).toContain(
      "coalesce(new.project_id, '00000000-0000-0000-0000-000000000000'::uuid) <> coalesce(v_note_project_id, '00000000-0000-0000-0000-000000000000'::uuid)"
    );
    expect(compact).toContain("scratchpad occurrence scope must match note scope");
  });

  it("requires the optional project to belong to the occurrence workspace", () => {
    expect(compact).toContain(
      "where project.id = new.project_id and project.workspace_id = new.workspace_id"
    );
    expect(compact).toContain("scratchpad occurrence project must belong to its workspace");
  });

  it("guards normal inserts and the narrow claim rehome update", () => {
    expect(compact).toContain(
      "before insert or update of workspace_id, project_id, note_id on public.scratchpad_note_occurrences"
    );
    expect(compact).toContain(
      "revoke execute on function public.enforce_scratchpad_note_occurrence_scope() from public, anon, authenticated"
    );
  });
});

describe("schema contract: scratchpad claim rehomes scope-derived identities", () => {
  const rehome = migrationSqlByName.get("20260721222000_scratchpad_claim_rehome_keys.sql") ?? "";
  const compact = rehome.replace(/\s+/g, " ");

  it("reproduces the versioned content and occurrence key framing in Postgres", () => {
    expect(compact).toContain("create or replace function public.scratchpad_content_key_v1_sql(");
    expect(compact).toContain("to_jsonb('scratchpad-exact-v1'::text)::text");
    expect(compact).toContain("create or replace function public.scratchpad_occurrence_key_v1_sql(");
    expect(compact).toContain("to_jsonb('scratchpad-occurrence-v1'::text)::text");
    expect(compact).toContain("to_char(p_created_at at time zone 'utc', 'yyyy-mm-dd\"t\"hh24')");
    expect(compact).toContain("create or replace function public.scratchpad_deterministic_uuid(p_seed text)");
  });

  it("rekeys a moved canonical or merges it into an existing target canonical", () => {
    expect(compact).toContain("create or replace function public.rekey_scratchpad_note_on_claim()");
    expect(compact).toContain("canonical.content_key = v_new_content_key");
    expect(compact).toContain("new.duplicate_of_id := v_existing.id");
    expect(compact).toContain(
      "occurrence_count = coalesce(canonical.occurrence_count, 1) + coalesce(new.occurrence_count, 1)"
    );
    expect(compact).toContain(
      "before update of workspace_id, project_id on public.scratchpad_notes"
    );
  });

  it("reattaches moved evidence and preserves colliding historical occurrences", () => {
    expect(compact).toContain("new.note_id := v_canonical_note_id");
    expect(compact).toContain("scratchpad-rehome-collision-v1:");
    expect(compact).toContain("new.id := public.scratchpad_deterministic_uuid(v_new_occurrence_key)");
    expect(compact).toContain(
      "before update of workspace_id, project_id on public.scratchpad_note_occurrences"
    );
  });

  it("keeps the WORM exception limited to deterministic identity and scope fields", () => {
    expect(compact).toContain(
      "(to_jsonb(new) - 'id' - 'workspace_id' - 'project_id' - 'note_id' - 'occurrence_key') = (to_jsonb(old) - 'id' - 'workspace_id' - 'project_id' - 'note_id' - 'occurrence_key')"
    );
    expect(compact).toContain("enrollment.provisional_workspace_id = old.workspace_id");
    expect(compact).toContain("enrollment.status = 'pending'");
  });
});

describe("schema contract: statement-level hub sync broadcast", () => {
  const migrationName = "20260724120000_statement_level_sync_broadcast.sql";
  const migration = migrationSqlByName.get(migrationName) ?? "";
  const compact = migration.replace(/\s+/g, " ");
  const tableArray = migration.match(/v_tables constant text\[\] := array\[([\s\S]*?)\];/)?.[1] ?? "";
  const triggerTables = [...tableArray.matchAll(/'([a-z0-9_]+)'/g)].map((match) => match[1]!);

  it("uses the transport-safe DO wrapper for the replacement PL/pgSQL function", () => {
    const definition = compact.indexOf(
      "do $migration$ begin execute $definition$ create or replace function public.hub_sync_broadcast()"
    );
    const definitionEnd = compact.indexOf("$definition$;", definition);
    const revoke = compact.indexOf(
      "revoke execute on function public.hub_sync_broadcast() from public, anon, authenticated",
      definitionEnd
    );

    expect(definition, "DO-wrapped hub_sync_broadcast definition").toBeGreaterThanOrEqual(0);
    expect(definitionEnd, "end of dynamically executed function DDL").toBeGreaterThan(definition);
    expect(revoke, "PUBLIC execute revoke after function definition").toBeGreaterThan(definitionEnd);
  });

  it("pins one event-specific statement trigger to each transition-table alias", () => {
    expect(compact).toContain(
      "create trigger hub_sync_broadcast_insert after insert on public.%i referencing new table as hub_sync_new_rows for each statement execute function public.hub_sync_broadcast()"
    );
    expect(compact).toContain(
      "create trigger hub_sync_broadcast_update after update on public.%i referencing old table as hub_sync_old_rows new table as hub_sync_new_rows for each statement execute function public.hub_sync_broadcast()"
    );
    expect(compact).toContain(
      "create trigger hub_sync_broadcast_delete after delete on public.%i referencing old table as hub_sync_old_rows for each statement execute function public.hub_sync_broadcast()"
    );
    expect(migration).not.toContain("for each row");
    expect(migration).not.toMatch(/after\s+insert\s+or\s+update/i);
  });

  it("keeps the function's transition relation names aligned with the trigger DDL", () => {
    expect(migration).toContain("from hub_sync_new_rows as inserted_row");
    expect(migration).toContain("from hub_sync_new_rows as updated_row");
    expect(migration).toContain("from hub_sync_old_rows as previous_row");
    expect(migration).toContain("from hub_sync_old_rows as deleted_row");
  });

  it("converts exactly the 48 active tables and leaves the three shed tables absent", () => {
    expect(new Set(triggerTables).size).toBe(48);
    expect(triggerTables).toHaveLength(48);
    for (const shedTable of [
      "skill_usage_records",
      "skill_outcome_events",
      "agent_enrollments"
    ]) {
      expect(triggerTables).not.toContain(shedTable);
    }
  });

  it("coalesces per workspace, preserves no-op UPDATE suppression, and dedupes upsert events", () => {
    expect(migration).toContain("array_agg(distinct workspace_text order by workspace_text)");
    expect(migration).toContain("select to_jsonb(updated_row) as row_json");
    expect(migration).toContain("select to_jsonb(previous_row) as row_json");
    expect(migration.match(/\bexcept\b/g)).toHaveLength(2);
    expect(migration).toContain("statement_timestamp()::text");
    expect(migration).toContain("current_setting('serai.hub_sync_statement_dedupe', true)");
    expect(migration).toContain("v_dedupe_key := tg_table_name || ':' || v_workspace_id::text");
    expect(migration).toContain("'table', tg_table_name");
    expect(migration).toContain("'workspace_id', v_workspace_id::text");
    expect(migration).toContain("'id', null::text");
  });
});

// A row/record variable may never appear in a multiple-item PL/pgSQL INTO list —
// Postgres rejects the CREATE FUNCTION outright (SQLSTATE 42601, "record variable
// cannot be part of multiple-item INTO list"). That is a deploy-time failure the
// offline suite can catch at author time: 20260721223000 shipped with
// `select task, family.generation into v_task, v_generation` and only surfaced when
// the migration was pushed live, days after the paired TypeScript hard-dependency
// landed (every Supabase delegation throws without the function).
function rowVariableNamesIn(sql: string): Set<string> {
  const names = new Set<string>();
  const declaration = /^[ \t]*([a-z_][a-z0-9_]*)[ \t]+(?:[a-z0-9_."]+%rowtype|record)[ \t]*(?:;|:=)/gim;
  for (const match of sql.matchAll(declaration)) names.add(match[1]!.toLowerCase());
  return names;
}

function multiTargetIntoLists(sql: string): string[][] {
  const lists: string[][] = [];
  const intoList = /\binto\s+((?:[a-z_][a-z0-9_]*\s*,\s*)+[a-z_][a-z0-9_]*)\b/gi;
  for (const match of sql.matchAll(intoList)) {
    lists.push(match[1]!.split(",").map((target) => target.trim().toLowerCase()));
  }
  return lists;
}

describe("schema contract: plpgsql INTO lists", () => {
  it("detects a row variable inside a multiple-item INTO list", () => {
    const offending = `
      declare
        v_task public.workflow_tasks%rowtype;
        v_generation smallint;
      begin
        select task, family.generation
        into v_task, v_generation
        from public.workflow_tasks task;
      end;
    `;
    const rowVars = rowVariableNamesIn(offending);
    expect(rowVars.has("v_task")).toBe(true);
    const violations = multiTargetIntoLists(offending).filter((targets) =>
      targets.some((target) => rowVars.has(target))
    );
    expect(violations).toHaveLength(1);
  });

  it("accepts a single-target record INTO followed by explicit unpacking", () => {
    const repaired = `
      declare
        v_task public.workflow_tasks%rowtype;
        v_found record;
      begin
        select task as task_row, family.generation as generation
        into v_found
        from public.workflow_tasks task;
        v_task := v_found.task_row;
      end;
    `;
    const rowVars = rowVariableNamesIn(repaired);
    expect(
      multiTargetIntoLists(repaired).filter((targets) => targets.some((target) => rowVars.has(target)))
    ).toHaveLength(0);
  });

  it("holds across every canonical migration", () => {
    const offenders: string[] = [];
    for (const name of migrationFiles) {
      const sql = stripSqlComments(readFileSync(join(migrationsDir, name), "utf8"));
      const rowVars = rowVariableNamesIn(sql);
      if (rowVars.size === 0) continue;
      for (const targets of multiTargetIntoLists(sql)) {
        const offending = targets.filter((target) => rowVars.has(target));
        if (offending.length > 0) offenders.push(`${name}: into ${targets.join(", ")}`);
      }
    }
    expect(offenders, "row variables in multiple-item INTO lists").toEqual([]);
  });
});

// The delegation escalation path (`hub task ask`) writes a receipt and four dependents that
// carry its id across a foreign key. The persist layer never falsifies those references: when
// the receipt's own insert loses a ledger-sequence race the dependent is DEFERRED behind it
// (`ctx.enqueue(..., { dependsOn })`, see supabase/repositories/receipts.ts
// receiptDependentEnqueueOptions) and skipped rather than written with a NULL where a real
// receipt id belongs.
//
// Nullability still has to hold, for a different reason: a dependent may legitimately carry no
// receipt at all (pinned at delegation-ask-receipt-fk.test.ts, "keeps a null receipt reference
// null when there is no receipt id at all"). A future NOT NULL on any of these columns would
// break that legal case and re-arm the hard failure the deferral removed.
describe("schema contract: receipt-bearing FK columns on the delegation dialogue path", () => {
  const receiptReferences: Array<[string, string]> = [
    ["delegation_messages", "request_receipt_id"],
    ["delegation_messages", "resolution_receipt_id"],
    ["war_room_events", "receipt_id"],
    ["workflow_live_items", "receipt_id"],
    ["run_events", "receipt_id"]
  ];

  // Every declaration of `<table>.<column>`, taken from THAT table's own create-table body plus
  // any later `alter table <table> add column <column> ...`. Matching against the concatenated
  // corpus instead makes the assertion vacuous: one qualifying line anywhere satisfies every
  // parameterised row, and renaming the target column still passes (rev-task-ask-fk.md §8.2).
  function columnDeclarations(table: string, column: string): string[] {
    const inline = parsedTables
      .filter((parsed) => parsed.name === table)
      .flatMap((parsed) => topLevelSegments(parsed.body))
      .filter((segment) => new RegExp(`^"?${column}"?\\s`).test(segment));
    const added = [
      ...allSql.matchAll(
        new RegExp(
          `alter table\\s+(?:public\\.)?${table}\\s+add column\\s+(?:if not exists\\s+)?${column}\\b[^;,]*`,
          "g"
        )
      )
    ].map((match) => match[0]);
    return [...inline, ...added];
  }

  /** Table-scoped `foreign key (<column>) references tool_call_receipts` constraint clauses. */
  function tableScopedForeignKeyClauses(table: string, column: string): string[] {
    const fromBody = parsedTables
      .filter((parsed) => parsed.name === table)
      .flatMap((parsed) => topLevelSegments(parsed.body))
      .filter((segment) => new RegExp(`foreign key\\s*\\(\\s*${column}\\s*\\)`).test(segment));
    const fromAlter = [
      ...allSql.matchAll(
        new RegExp(
          `alter table\\s+(?:public\\.)?${table}\\b[^;]*foreign key\\s*\\(\\s*${column}\\s*\\)[^;]*`,
          "g"
        )
      )
    ].map((match) => match[0]);
    return [...fromBody, ...fromAlter];
  }

  it.each(receiptReferences)("%s.%s references tool_call_receipts in its OWN table", (table, column) => {
    expect(tableColumns.get(table)?.has(column)).toBe(true);
    const declarations = columnDeclarations(table, column);
    expect(declarations.length).toBeGreaterThan(0);
    const referencesReceipts = [...declarations, ...tableScopedForeignKeyClauses(table, column)].some(
      (clause) => /references\s+(?:public\.)?tool_call_receipts/.test(clause)
    );
    expect(referencesReceipts, `${table}.${column} must reference tool_call_receipts`).toBe(true);
  });

  it.each(receiptReferences)("%s.%s is nullable so a lost receipt cannot block the write", (table, column) => {
    // Scoped to THIS table's declarations — a global scan would pick up an unrelated table's
    // `receipt_id uuid not null` (20260518000200_runtime_store_invocation_handoffs.sql:47 has
    // exactly that) and pass or fail for the wrong reason.
    const declarations = columnDeclarations(table, column);
    expect(declarations.length).toBeGreaterThan(0);
    for (const declaration of declarations) {
      expect(declaration, `${table}.${column} must stay nullable`).not.toMatch(/not null/);
    }
    // A later `alter table <table> alter column <column> set not null` would defeat the above.
    expect(allSql).not.toMatch(
      new RegExp(`alter table\\s+(?:public\\.)?${table}\\s+alter column\\s+${column}\\s+set not null`)
    );
  });

  it("discriminates: a column absent from its own table fails the reference assertion", () => {
    // Guards the assertion itself. `war_room_events` has no `request_receipt_id`, and
    // `delegation_messages` has no bare `receipt_id` — yet both strings appear in the corpus on
    // OTHER tables. A whole-corpus scan reports both as present; the scoped one does not.
    expect(columnDeclarations("war_room_events", "request_receipt_id")).toHaveLength(0);
    expect(columnDeclarations("delegation_messages", "receipt_id")).toHaveLength(0);
    expect(allSql).toMatch(/request_receipt_id[^,\n]*references\s+(?:public\.)?tool_call_receipts/);
  });
});


describe("schema contract: authority boundary RPCs", () => {
  const sql = migrationSqlByName.get("20260908000100_authority_boundary.sql") ?? "";
  it("seals identity and approval table DML in a single transport-safe DO block", () => {
    expect(sql.match(/do \$migration\$/g)).toHaveLength(1);
    for (const table of ["agent_identities", "approval_requests"]) {
      expect(sql).toContain(`on public.${table} from public, anon, authenticated`);
    }
  });
  it.each([
    "agent_identity_self_edit(uuid, text, text)", "approval_request_create(jsonb)",
    "approval_decide(uuid, uuid, uuid, uuid, text, uuid, text, boolean)", "approval_reserve(uuid, uuid, jsonb)"
  ])("explicitly seals PUBLIC/anon and grants the checked overload %s", signature => {
    expect(sql).toContain(`revoke all on function public.${signature} from public, anon, authenticated`);
    expect(sql).toContain(`grant execute on function public.${signature} to authenticated, service_role`);
  });
  it("the decision transition binds a receipt and never updates reservation/consumption columns", () => {
    const body = sql.split("create or replace function public.approval_decide(")[1]!.split("$definition$;")[0]!;
    expect(body).toContain("decision_receipt_id = p_receipt_id");
    expect(body).toContain("where id = p_approval_id and status = 'pending'");
    expect(body).not.toMatch(/(?:consumed_at|consumed_receipt_id|consumption_reservation_id)\s*=/);
  });
  it("credential tables with actual client policies are not certified deny-all", () => {
    const tables = effectivePolicyTables(allSql);
    expect(tables.has("owner_api_keys")).toBe(true);
    expect(tables.has("agent_enrollments")).toBe(true);
  });
});

describe("schema contract: autoskill-0912 W1 migrations (authored, unapplied)", () => {
  const perInstall = migrationSqlByName.get("20260912000100_skill_sync_state_per_install.sql") ?? "";
  const dualDigest = migrationSqlByName.get("20260912000200_skill_sync_state_content_sha_v2.sql") ?? "";
  const supportContent = migrationSqlByName.get("20260912000300_skill_support_files_content.sql") ?? "";
  const versionCas = migrationSqlByName.get("20260912000400_atomic_resource_version_cas.sql") ?? "";

  it("keys skill_sync_state on the owning install and keeps the legacy index this release", () => {
    expect(perInstall, "per-install migration").not.toEqual("");
    expect(perInstall).toContain("add column if not exists enrollment_id uuid");
    expect(perInstall).toContain("create unique index if not exists skill_sync_state_install_root_slug_idx");
    expect(perInstall).toMatch(
      /on public\.skill_sync_state \(workspace_id, enrollment_id, surface, root_path, slug\)\s*nulls not distinct/
    );
    // PostgREST can only target a unique index over named columns, so the NULL fold must be the
    // index option rather than a coalesce expression — the write path depends on it.
    expect(perInstall).not.toMatch(/coalesce\(\s*enrollment_id/);
    // A5: the legacy index survives this migration; only a later one may drop it.
    expect(perInstall).not.toMatch(/drop index[\s\S]*skill_sync_state_surface_root_slug_idx/);
    expect(allSql).toContain("create unique index if not exists skill_sync_state_surface_root_slug_idx");
    // RLS and both policies stay exactly where 20260611010200 put them.
    expect(perInstall).not.toContain("policy");
    expect(perInstall).not.toContain("row level security");
  });

  it("extends the skill_sync_state status CHECK with retired-local and nothing else", () => {
    expect(perInstall).toContain("drop constraint if exists skill_sync_state_status_check");
    const check = perInstall.split("add constraint skill_sync_state_status_check")[1] ?? "";
    for (const status of ["synced", "local-new", "local-changed", "hub-changed", "conflict", "queued", "retired-local"]) {
      expect(check, `status ${status}`).toContain(`'${status}'`);
    }
    // The scope CHECK is a different constraint and must not be collateral damage.
    expect(perInstall).not.toContain("skill_sync_state_scope_check");
  });

  it("adds the dual digest and merge base as nullable columns with no backfill", () => {
    expect(dualDigest, "dual digest migration").not.toEqual("");
    for (const column of ["content_sha_v2 text", "base_revision integer", "base_sha text", "root text"]) {
      expect(dualDigest).toContain(`add column if not exists ${column}`);
    }
    expect(dualDigest).not.toContain("not null");
    expect(dualDigest).not.toContain("update public.skill_sync_state");
    // content_sha stays the authoritative NOT NULL digest this release.
    expect(dualDigest).not.toContain("alter column content_sha");
  });

  it("drops the support-file prefix allowlist while keeping a real traversal guard", () => {
    expect(supportContent, "support-file content migration").not.toEqual("");
    expect(supportContent).toContain("add column if not exists content text");
    expect(supportContent).toContain("drop constraint if exists skill_support_files_safe_path");
    const check = supportContent.split("add constraint skill_support_files_safe_path")[1] ?? "";
    // The original `'\\.\\.'` never matched `..` under standard_conforming_strings; dropping the
    // allowlist without fixing it would leave no traversal guard at all.
    expect(check).not.toContain("\\\\.");
    for (const prefix of ["references/", "templates/", "scripts/", "assets/"]) {
      expect(check, `allowlist prefix ${prefix}`).not.toContain(prefix);
    }
    // The read policy is owned by 20260529000100 and is not re-authored here.
    expect(supportContent).not.toContain("policy");
  });

  it("blocks traversal segments in skill_support_files.path without blocking ordinary dotted names", () => {
    const check = supportContent.split("add constraint skill_support_files_safe_path")[1] ?? "";
    // Both patterns are read out of the migration and EXECUTED, not string-compared: the guard's
    // value is its semantics, and a literal pin would pass on any rewrite that still contained the
    // same characters. Both are restricted to constructs POSIX ERE and JS RegExp read identically
    // (anchors, alternation, an escaped dot, a literal slash).
    const patterns = [...check.matchAll(/path !~ '((?:[^']|'')*)'/g)].map((match) => match[1]!);
    expect(patterns).toEqual(["^/", "(^|/)\\.\\.(/|$)"]);

    const absolute = new RegExp(patterns[0]!);
    expect(absolute.test("/etc/passwd")).toBe(true);
    expect(absolute.test("references/guide.md")).toBe(false);

    const traversal = new RegExp(patterns[1]!);
    for (const escaping of ["..", "../x", "x/..", "a/../b", "references/../../etc/passwd"]) {
      expect(traversal.test(escaping), `${escaping} must be blocked`).toBe(true);
    }
    // `add constraint` VALIDATES EXISTING ROWS, so over-blocking makes the operator's apply fail on
    // legitimate data and the runbook then tells them to delete it. None of these escapes anything.
    for (const ordinary of ["..x", "v1..v2.md", "notes..md", "references/..md", "SKILL.md", "a/b/c.md"]) {
      expect(traversal.test(ordinary), `${ordinary} must be allowed`).toBe(false);
    }
  });

  it("makes the resource-version CAS one unambiguous signature with a service-role-only ACL", () => {
    expect(versionCas, "resource-version CAS migration").not.toEqual("");
    // A defaulted parameter overloads rather than replaces: both signatures present would make
    // every existing 16-argument call ambiguous, so the old one is dropped in the same transaction.
    expect(versionCas).toContain("drop function if exists public.append_resource_version_atomic(");
    expect(versionCas).toContain("p_expected_parent_version integer default null");
    const seventeen =
      /uuid, uuid, uuid, uuid, public\.resource_scope, public\.resource_version_kind, uuid, text,\s*public\.resource_version_operation, public\.resource_version_status, uuid, uuid\[\], text, jsonb,\s*text, timestamptz, integer\s*\)/;
    expect(versionCas.split("revoke execute on function public.append_resource_version_atomic(")[1] ?? "").toMatch(seventeen);
    expect(versionCas).toMatch(/revoke execute on function public\.append_resource_version_atomic\([\s\S]*?\) from public, anon, authenticated/);
    expect(versionCas).toMatch(/grant execute on function public\.append_resource_version_atomic\([\s\S]*?\) to service_role/);
    expect(versionCas).not.toMatch(/grant execute on function public\.append_resource_version_atomic\([\s\S]*?\) to (?:public|anon|authenticated)/);
  });

  it("checks the expected parent inside the lineage lock, before allocation, with a non-transient errcode", () => {
    const body = versionCas.split("create or replace function public.append_resource_version_atomic(")[1] ?? "";
    const lockIndex = body.indexOf("pg_advisory_xact_lock");
    const casIndex = body.indexOf("p_expected_parent_version is not null");
    const insertIndex = body.indexOf("insert into public.resource_versions");
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(casIndex).toBeGreaterThan(lockIndex);
    expect(insertIndex).toBeGreaterThan(casIndex);
    expect(body).toContain("errcode = 'p0007'");
    // The id-replay guard keeps its own errcode and still returns BEFORE the CAS, so an idempotent
    // replay stays idempotent whatever head the caller expected.
    expect(body.indexOf("errcode = '23514'")).toBeLessThan(casIndex);
    // Neither a transient class nor the unique-violation class: a CAS loss is a caller decision.
    expect(body).not.toContain("errcode = '40001'");
    expect(body).not.toContain("errcode = '23505'");
    // Everything the original guaranteed survives.
    expect(body).toContain("security definer");
    expect(body).toContain("set search_path = ''");
    expect(body).toContain("order by version desc");
  });
});

describe("schema contract: skill attribution evidence class parity", () => {
  it("keeps the durable enum and the TypeScript union identical in both directions", () => {
    const declared = parseEnumValues("skill_attribution_evidence_class");
    expect(declared.size).toBeGreaterThan(0);
    // Both directions, like hook_event_name and skill_forge_action: a value the migrations declare
    // that TypeScript cannot express is an unreadable row, and a union member the enum rejects is
    // an insert that fails with 22P02.
    expect([...declared].sort()).toEqual([...skillAttributionEvidenceClasses].sort());
    expect(declared.has("hint_offer")).toBe(true);
    expect(allSql).toContain("alter type skill_attribution_evidence_class add value if not exists 'hint_offer'");
  });
});

describe("schema contract: graph version-head continuation", () => {
  const sql = migrationSqlByName.get("20260912021243_graph_version_head_continuation.sql") ?? "";

  it("is one transport-safe read-only migration without generation state or write triggers", () => {
    expect(sql.match(/do \$migration\$/g)).toHaveLength(1);
    expect(sql).not.toMatch(/create\s+table/);
    expect(sql).not.toMatch(/create\s+trigger/);
    expect(sql).not.toMatch(/\b(?:insert|update|delete)\s+(?:into|from)?\s*public\./);
  });

  it("resolves every versioned shareable current target and treats both skill origins as ambiguous on collision", () => {
    for (const table of [
      "memories", "skill_candidates", "skill_packages", "tool_catalog_entries", "context_sources",
      "documents", "facts", "integration_connections", "mcp_connections"
    ]) expect(sql).toContain(`from public.${table} target`);
    expect(sql).toContain("when (select candidate_count from target_resolution) > 1 then false");
    expect(sql).toContain("authz.can_admin_workspace(target_workspace_id)");
    expect(sql).toContain("exists (select 1 from explicit_binding)");
    expect(sql).toContain("from public.resource_share_grants grant_row");
    expect(sql).toContain("(select project_id from target_resolution)");
  });

  it("keeps every target branch workspace-scoped before the materialized union", () => {
    const helper = sql.split("create or replace function authz.graph_version_head_page_authorized(")[1] ?? "";
    const targets = helper.split("authorized_targets as materialized")[0] ?? "";
    expect(targets.match(/target\.workspace_id = p_workspace_id/g)).toHaveLength(9);
    expect(targets.match(/target\.scope = 'global'/g)).toHaveLength(9);
    expect(targets.match(/target\.scope = 'project' and target\.project_id = p_project_id/g)).toHaveLength(9);
  });

  it("pins invoker authority, scope validation, transaction-local project context, timeout and RPC ACL", () => {
    expect(sql).toContain("security invoker");
    expect(sql).toContain("set search_path = pg_catalog, public, authz, extensions");
    expect(sql).toContain("set statement_timeout = '1250ms'");
    expect(sql).toContain("authz.can_read_workspace(p_workspace_id)");
    expect(sql).toContain("project_row.workspace_id = p_workspace_id");
    expect(sql).toContain("set_config('serai.viewer_project_id', p_project_id::text, true)");
    expect(sql).toContain("revoke all on function public.graph_version_head_page(uuid, uuid, integer, integer, text) from public");
    expect(sql).toContain("revoke all on function public.graph_version_head_page(uuid, uuid, integer, integer, text) from anon");
    expect(sql).toContain("grant execute on function public.graph_version_head_page(uuid, uuid, integer, integer, text) to authenticated, service_role");
  });

  it("keeps the set-based definer private, directly self-authorizing, and ACL locked", () => {
    const helper = sql.split("create or replace function authz.graph_version_head_page_authorized(")[1]!.split("$definition$;")[0]!;
    expect(helper).toContain("security definer");
    expect(helper).toContain("authz.can_read_workspace(p_workspace_id)");
    expect(helper).toContain("project_row.workspace_id = p_workspace_id");
    expect(helper).toContain("viewer.is_member");
    expect(helper).toContain("viewer.project_valid");
    expect(helper).toContain("authorized_targets as materialized");
    expect(helper).not.toContain("and authz.can_read_resource(");
    expect(sql).toContain("revoke all on function authz.graph_version_head_page_authorized(uuid, uuid, integer, integer, text) from public");
    expect(sql).toContain("revoke all on function authz.graph_version_head_page_authorized(uuid, uuid, integer, integer, text) from anon");
    expect(sql).toContain("grant execute on function authz.graph_version_head_page_authorized(uuid, uuid, integer, integer, text) to authenticated, service_role");
  });

  it("materializes one visible set for canonical digest and bounded stale-safe paging", () => {
    expect(sql).toContain("current_targets as materialized");
    expect(sql).toContain("visible_heads as materialized");
    expect(sql).toContain("page_window as materialized");
    expect(sql).toContain("extensions.digest(");
    expect(sql).toContain("pg_catalog.convert_to(");
    expect(sql).toContain("pg_catalog.jsonb_build_array(resource_kind, resource_id, version_id, version)");
    expect(sql).toContain("order by resource_kind, resource_id");
    expect(sql).toContain("p_limit < 1 or p_limit > 300");
    expect(sql).toContain("p_offset < 0 or p_offset > 100000");
    expect(sql).toContain("'status', 'stale'");
    expect(sql).toContain("'heads', '{}'::jsonb");
  });
});

describe("schema contract: retained war-room WORM boundary", () => {
  const sql = migrationSqlByName.get(
    "20260912060847_war_room_worm_and_legacy_purge_fence.sql"
  ) ?? "";

  it("binds UPDATE/DELETE and TRUNCATE to unconditional rejecting triggers", () => {
    expect(sql).toContain("before update or delete on public.war_room_events");
    expect(sql).toContain("before truncate on public.war_room_events");
    expect(sql.match(/execute function public\.reject_war_room_event_mutation\(\)/g))
      .toHaveLength(2);
    expect(sql).toContain("errcode = '55000'");
    expect(sql).not.toMatch(/current_setting\s*\(|serai\.allow_war_room/);
  });

  it("keeps the legacy overload but strips its runtime ACL and DML body", () => {
    const body = sql.slice(
      sql.indexOf("create or replace function public.purge_expired_hub_events"),
      sql.indexOf("comment on function public.purge_expired_hub_events")
    );
    expect(body).toContain("errcode = '0a000'");
    expect(body).not.toMatch(/delete\s+from|update\s+public\.|truncate\s+/);
    expect(sql).toContain(
      "revoke execute on function public.purge_expired_hub_events(integer)\n  from public, anon, authenticated, service_role"
    );
  });
});

describe("schema contract: retrieval maintenance durable stamp (W-36-17)", () => {
  const sql = migrationSqlByName.get("20260921000100_retrieval_maintenance_state.sql") ?? "";

  it("creates exactly one scoped base table with the conventional scoping columns", () => {
    expect(sql).toContain("create table if not exists public.retrieval_maintenance_state");
    expect(sql.match(/create table/g)).toHaveLength(1);
    for (const column of [
      "workspace_id uuid not null references public.workspaces(id) on delete cascade",
      "project_id uuid references public.projects(id) on delete cascade",
      "owner_id uuid not null",
      "scope resource_scope not null",
      "completed_at timestamptz not null",
      "created_at timestamptz not null default now()",
      "updated_at timestamptz not null default now()"
    ]) {
      expect(sql, `${column} must be declared`).toContain(column);
    }
    expect(sql).toContain("constraint retrieval_maintenance_state_scope_check check (");
    expect(sql).toContain("(scope = 'global' and project_id is null)");
    expect(sql).toContain("(scope = 'project' and project_id is not null)");
  });

  it("splits the natural key so a NULL project_id participates in uniqueness", () => {
    expect(sql).toContain(
      "on public.retrieval_maintenance_state (workspace_id, job)\n  where project_id is null"
    );
    expect(sql).toContain(
      "on public.retrieval_maintenance_state (workspace_id, project_id, job)\n  where project_id is not null"
    );
  });

  it("enables RLS and declares both policies against the non-exposed authz helpers", () => {
    expect(sql).toContain("alter table public.retrieval_maintenance_state enable row level security");
    expect(sql).toContain('create policy "read retrieval maintenance state"');
    expect(sql).toContain('create policy "write retrieval maintenance state"');
    expect(sql).toContain("using (authz.can_read_workspace(workspace_id))");
    expect(sql).toContain("using (authz.can_write_workspace(workspace_id))");
    expect(sql).toContain("with check (authz.can_write_workspace(workspace_id))");
    // Post-20260825120300 the RLS helpers live in `authz`; a bare public.<helper> reference here
    // would resolve today and break the moment the exposure guard tightens.
    expect(sql).not.toMatch(/\bpublic\.can_(read|write)_workspace\b/);
  });

  it("adds no SECURITY DEFINER surface — the stamp is an ordinary scoped row", () => {
    expect(sql).not.toContain("security definer");
    expect(sql).not.toContain("create or replace function");
  });

  it("is the table the runtime actually stamps", () => {
    const runtime = readFileSync(join(here, "..", "src", "supabase", "retrieval-maintenance.ts"), "utf8");
    expect(runtime).toContain('export const RETRIEVAL_MAINTENANCE_TABLE = "retrieval_maintenance_state"');
    expect(runtime).toContain('export const RETRIEVAL_MAINTENANCE_JOB = "retrieval_embeddings"');
    expect(sql).toContain("default 'retrieval_embeddings'");
  });
});

// honest-0921 L3. Agent-first enrollment identifies the actor and the workspace with a durable
// token and never supplies project scope, so the observing identity is `scope='global'` /
// `project_id is null` while the observation carries the bound repository's project. The single-arm
// actor predicate that 20260912145623 shipped could never match that pair: between 2026-09-13 and
// 2026-09-21 production refused every Skill Forge observation with
// `observation_actor_authority_mismatch`, dead-lettered 6,435 of them and dropped 17,746 more.
// These pins are deliberately anchored to the NEWEST migration that defines the RPC, so a later
// redefinition that silently drops the global arm fails here instead of in production.
describe("schema contract: skill observation actor authority", () => {
  const definingMigrations = migrationFiles.filter((name) =>
    (migrationSqlByName.get(name) ?? "").includes("create or replace function public.merge_skill_forge_observation_atomic(")
  );
  const newestDefiningMigration = definingMigrations.at(-1) ?? "";
  const newest = migrationSqlByName.get(newestDefiningMigration) ?? "";
  const compact = newest.replace(/\s+/g, " ");

  it("takes its definition from a migration strictly later than the single-arm original", () => {
    expect(definingMigrations).toContain("20260912145623_expand_skill_observation_delivery_protocol.sql");
    expect(definingMigrations.length).toBeGreaterThanOrEqual(2);
    expect(newestDefiningMigration.localeCompare("20260912145623_expand_skill_observation_delivery_protocol.sql"))
      .toBeGreaterThan(0);
  });

  it("admits a workspace-global actor of the same workspace and owner", () => {
    expect(compact).toContain(
      "where a.id = v_actor_id and a.workspace_id = v_workspace_id and a.owner_id = v_owner_id "
      + "and ( (a.scope = 'global' and a.project_id is null) "
      + "or (a.project_id is not distinct from v_project_id and a.scope = v_scope) )"
    );
  });

  it("no longer carries the single-arm predicate that refused every global actor", () => {
    expect(compact).not.toContain(
      "a.owner_id = v_owner_id and a.project_id is not distinct from v_project_id and a.scope = v_scope"
    );
  });

  it("widens the actor check only — workspace, project, session and receipt authority are intact", () => {
    // Same workspace/owner pair, unchanged.
    expect(compact).toContain(
      "if not exists (select 1 from public.workspaces w where w.id = v_workspace_id and w.owner_id = v_owner_id) "
      + "then raise exception 'observation_workspace_authority_mismatch'"
    );
    // The project must still belong to the same workspace and owner, so the global arm can never
    // reach a project of another tenant.
    expect(compact).toContain(
      "select 1 from public.projects p where p.id = v_project_id and p.workspace_id = v_workspace_id "
      + "and p.owner_id = v_owner_id"
    );
    expect(compact).toContain("raise exception 'observation_project_authority_mismatch'");
    // The session still has to belong to the very actor that is observing.
    expect(compact).toContain(
      "and s.project_id is not distinct from v_project_id and s.scope = v_scope and s.agent_id = v_actor_id"
    );
    expect(compact).toContain("raise exception 'observation_session_authority_mismatch'");
    expect(compact).toContain("raise exception 'observation_receipt_authority_mismatch'");
    // The request-level scope/project agreement rule is untouched.
    expect(compact).toContain(
      "if v_scope = 'global' and v_project_id is not null or v_scope = 'project' and v_project_id is null "
      + "then raise exception 'observation_scope_invalid'"
    );
  });

  it("replaces the definer in place without touching its identity or its ACL", () => {
    expect(compact).toContain("create or replace function public.merge_skill_forge_observation_atomic(p_request jsonb)");
    expect(compact).toContain("returns jsonb language plpgsql security definer set search_path = ''");
    expect(compact).toContain("alter function public.merge_skill_forge_observation_atomic(jsonb) owner to postgres");
    expect(compact).toContain(
      "revoke execute on function public.merge_skill_forge_observation_atomic(jsonb) from public, anon, authenticated"
    );
    expect(compact).toContain(
      "grant execute on function public.merge_skill_forge_observation_atomic(jsonb) to service_role"
    );
    // No schema surface moves with a predicate fix.
    expect(compact).not.toMatch(/\bcreate table\b|\bcreate type\b|\bcreate trigger\b|\bcreate policy\b|\balter type\b/);
    expect(compact).not.toMatch(/\bdrop function\b|\bdrop table\b|\bdrop trigger\b/);
  });

  it("survives the Supabase CLI splitter as one top-level DO block", () => {
    // `…observation_atomic(` opens the splitter's BEGIN ATOMIC state (no word boundary check), so a
    // multi-statement file would reach the transport as one prepared statement (SQLSTATE 42601).
    expect(newest).toContain("do $migration$");
    expect(newest.trimEnd().endsWith("$migration$;")).toBe(true);
  });
});

// prland-0923 L7 (PRLAND-0923-F1). Five tables sit in agent_enrollment_rehome_tables() AND carried a
// BEFORE UPDATE guard that refused the claim loop's tenancy rewrite, so one such row in a provisional
// pen aborted claim_agent and both invitation claims. 20260923051500 gives each guard the pending-
// claim admission. These pins anchor on the NEWEST migration defining each guard, so a later
// redefinition that drops the admission fails here; the behaviour is proven on a disposable
// PostgreSQL by agent-claim-rehome-guards-sql.test.ts.
describe("schema contract: claim re-home admission on guarded registry tables", () => {
  const guards = [
    { fn: "guard_session_binding_immutable", table: "sessions", owned: true, refusal: "raise exception 'session % workspace/project/agent ownership is immutable', old.id using errcode = '23514'" },
    { fn: "forbid_worklog_entry_mutation", table: "worklog_entries", owned: true, refusal: "raise exception 'worklog_entries are append-only and cannot be updated'" },
    { fn: "forbid_health_score_snapshot_mutation", table: "health_score_snapshots", owned: true, refusal: "raise exception 'health_score_snapshots are append-only and cannot be updated'" },
    { fn: "reject_war_room_event_mutation", table: "war_room_events", owned: false, refusal: "errcode = '55000', message = pg_catalog.format( 'war_room_events is append-only; %s is forbidden', tg_op )" },
    { fn: "guard_memory_reconciliation_saga_transition", table: "tool_invocation_sagas", owned: true, refusal: "raise exception 'memory_reconciliation:state_conflict:trusted saga identity is immutable' using errcode = '40001'" }
  ] as const;
  const admissionMigration = "20260923051500_claim_rehome_admission_for_blocking_guards.sql";

  const newestBody = (fn: string): { migration: string; body: string } => {
    const header = `create or replace function public.${fn}()`;
    const migration = migrationFiles.filter((name) => (migrationSqlByName.get(name) ?? "").includes(header)).at(-1) ?? "";
    const compact = (migrationSqlByName.get(migration) ?? "").replace(/\s+/g, " ");
    const start = compact.indexOf(header);
    const next = compact.indexOf("create or replace function public.", start + header.length);
    return { migration, body: compact.slice(start, next >= 0 ? next : compact.length) };
  };

  const latestRegistry = (): string => {
    const header = "create or replace function public.agent_enrollment_rehome_tables()";
    const migration = migrationFiles.filter((name) => (migrationSqlByName.get(name) ?? "").includes(header)).at(-1) ?? "";
    const sql = migrationSqlByName.get(migration) ?? "";
    return sql.slice(sql.indexOf(header));
  };

  it.each(guards)("keeps $table in the claim re-home registry (the premise of the admission)", ({ table }) => {
    expect(latestRegistry()).toContain(`'${table}'`);
  });

  it.each(guards)("$fn: newest definition admits only the pending-claim re-home", ({ fn, owned, refusal }) => {
    const { migration, body } = newestBody(fn);
    expect(migration.localeCompare(admissionMigration), `${fn} newest in ${migration}`).toBeGreaterThanOrEqual(0);
    expect(body).toContain("pg_catalog.current_setting('serai.allow_version_ledger_rehome', true) = 'on'");
    expect(body).toContain("new.workspace_id is distinct from old.workspace_id");
    // Text-exact (a jsonb number rescale is a change) and schema-qualified (an exact-type
    // public.to_jsonb(<row>) cannot outrank pg_catalog.to_jsonb(anyelement)).
    expect(body).toContain(owned
      ? "(pg_catalog.to_jsonb(new) - 'workspace_id' - 'project_id' - 'owner_id')::text = (pg_catalog.to_jsonb(old) - 'workspace_id' - 'project_id' - 'owner_id')::text"
      : "(pg_catalog.to_jsonb(new) - 'workspace_id' - 'project_id')::text = (pg_catalog.to_jsonb(old) - 'workspace_id' - 'project_id')::text");
    expect(body).not.toMatch(/(?<!pg_catalog\.)\b(?:to_jsonb|current_setting|format)\s*\(/);
    // The named pen must still be owned by enroll_agent's system owner (defence in depth).
    expect(body).toContain(
      "join public.workspaces pen on pen.id = enrollment.provisional_workspace_id and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid"
    );
    expect(body).toContain("join public.agent_identities claimed_agent on claimed_agent.id = enrollment.agent_id");
    expect(body).toContain("where enrollment.provisional_workspace_id = old.workspace_id and enrollment.status = 'pending'");
    expect(body).toContain("and claimed_agent.workspace_id = new.workspace_id");
    if (owned) expect(body).toContain("and claimed_agent.owner_id = new.owner_id");
    expect(body).toContain("destination.id = new.project_id and destination.workspace_id = new.workspace_id");
    // Every other UPDATE still gets the original refusal, text and SQLSTATE unchanged.
    expect(body).toContain(refusal);
  });

  it("keeps the war-room DELETE/TRUNCATE branch unconditional", () => {
    const { body } = newestBody("reject_war_room_event_mutation");
    // The admission is nested under the UPDATE branch; DELETE and TRUNCATE fall straight through.
    // (migrationSqlByName is lower-cased, hence 'update'.)
    expect(body).toMatch(/begin if tg_op = 'update' then if pg_catalog\.current_setting\('serai\.allow_version_ledger_rehome', true\) = 'on'/);
  });

  it("pins the system owner the guards require to the one enroll_agent mints pens under", () => {
    const header = "create or replace function public.enroll_agent(";
    const newest = migrationFiles.filter((name) => (migrationSqlByName.get(name) ?? "").includes(header)).at(-1) ?? "";
    expect(migrationSqlByName.get(newest) ?? "").toContain("v_system_owner constant uuid := '00000000-0000-4000-8000-000000000001'");
  });

  it("closes the trust root: API roles lose every write privilege on agent_enrollments", () => {
    const compact = (migrationSqlByName.get(admissionMigration) ?? "").replace(/\s+/g, " ");
    expect(compact).toContain(
      "revoke insert, update, delete, truncate, references, trigger on table public.agent_enrollments from public, anon, authenticated, service_role"
    );
    // Forward ratchet: no migration at or after the revoke may hand a write privilege back.
    const regrants = migrationFiles
      .filter((name) => name.localeCompare(admissionMigration) >= 0)
      .filter((name) => /grant\s+[^;]*\b(?:all|insert|update|delete|truncate)\b[^;]*\bon\s+(?:table\s+)?(?:public\.)?agent_enrollments\b/
        .test(migrationSqlByName.get(name) ?? ""));
    expect(regrants).toEqual([]);
  });

  it("replaces function bodies and revokes table writes only: no trigger, table or grant surface moves", () => {
    const sql = migrationSqlByName.get(admissionMigration) ?? "";
    expect(sql).not.toEqual("");
    const compact = sql.replace(/\s+/g, " ");
    expect(compact).not.toMatch(/\bcreate trigger\b|\bdrop trigger\b|\bcreate table\b|\balter table\b|\bdrop function\b|\bgrant\b/);
    // The two functions whose EXECUTE had been revoked from every runtime role re-state it.
    expect(compact).toContain(
      "revoke execute on function public.reject_war_room_event_mutation() from public, anon, authenticated, service_role"
    );
    expect(compact).toContain(
      "revoke all on function public.guard_memory_reconciliation_saga_transition() from public, anon, authenticated, service_role"
    );
    expect(compact).toContain(
      "create or replace function public.guard_memory_reconciliation_saga_transition() returns trigger language plpgsql security definer set search_path = ''"
    );
  });
});

// wave2-0924 W2-DB (backlog PRLAND-0923-F18, F14, F13). The disposable-PostgreSQL proofs live in
// resource-marking-write-authority-sql.test.ts and agent-claim-rehome-guards-sql.test.ts; these are
// the offline text pins that run everywhere, including where `initdb` is absent.
describe("schema contract: marking write authority, MAINTAIN and older re-home owner checks", () => {
  const ownerCheckMigration = "20260924010000_marking_write_authority_and_rehome_owner_checks.sql";
  const enrollmentRevokeMigration = "20260923051500_claim_rehome_admission_for_blocking_guards.sql";
  const compact = (name: string): string => (migrationSqlByName.get(name) ?? "").replace(/\s+/g, " ");
  const creatorOrAdmin =
    "authz.can_admin_workspace(workspace_id) or ( authz.can_write_workspace(workspace_id) and created_by = (select auth.uid()) and (seat_owner_id is null or seat_owner_id = (select auth.uid())) )";
  const ownerJoin =
    "join public.workspaces pen on pen.id = enrollment.provisional_workspace_id and pen.owner_id = '00000000-0000-4000-8000-000000000001'::uuid";
  const olderGuards = [
    ["assert_tool_call_receipt_chain", "raise exception 'tool_call_receipts rows are append-only (only claim_agent re-home may update)'"],
    ["assert_resource_version_chain", "raise exception 'resource_versions rows are append-only (only claim_agent re-home may update)'"],
    ["assert_checkpoint_chain", "raise exception 'checkpoints rows are append-only (only claim_agent re-home may update)'"],
    ["assert_checkpoint_item_worm", "raise exception 'checkpoint_items rows are append-only (only claim_agent re-home may update)'"],
    ["assert_skill_tombstone_worm", "raise exception 'skill_tombstones rows are append-only (only claim_agent re-home may update)'"],
    ["forbid_metric_snapshot_mutation", "raise exception 'metric_snapshots are append-only (only claim_agent re-home may update)'"],
    ["forbid_skill_attribution_event_mutation", "raise exception 'skill_attribution_events are append-only (only claim_agent re-home may update)'"],
    ["forbid_skill_outcome_event_mutation", "raise exception 'skill_outcome_events are append-only (only claim_agent re-home may update)'"],
    ["forbid_scratchpad_note_occurrence_mutation", "raise exception 'scratchpad_note_occurrences are append-only (only deterministic claim re-home may update)'"],
    ["guard_context_exposure_mutation", "raise exception using errcode = '23514', message = 'context exposure decision evidence is immutable'"],
    ["forbid_forge_action_event_mutation", "raise exception 'forge_action_events are append-only (only claim_agent re-home may update)'"],
    ["guard_skill_forge_observation_delivery_immutable", "raise exception 'skill_forge_observation_deliveries rows are immutable'"],
    ["guard_skill_forge_observation_atomic_write", "raise exception 'atomic_merge_required: direct skill observation mutation is disabled'"]
  ] as const;

  const newestDefinition = (fn: string): { migration: string; body: string } => {
    const header = `create or replace function public.${fn}()`;
    const migration = migrationFiles.filter((name) => (migrationSqlByName.get(name) ?? "").includes(header)).at(-1) ?? "";
    const text = compact(migration);
    const start = text.indexOf(header);
    const end = text.indexOf("$$;", start);
    return { migration, body: text.slice(start, end >= 0 ? end : text.length) };
  };

  // Write privileges on a table, whether named or through a blanket grant on every public table.
  const namedWriteGrant = (table: string) => new RegExp(
    `grant\\s+[^;]*\\b(?:all|insert|update|delete|truncate|maintain)\\b[^;]*\\bon\\s+(?:table\\s+)?(?:public\\.)?${table}\\b[^;]*\\bto\\b`
  );
  const blanketWriteGrant =
    /grant\s+[^;]*\b(?:all|insert|update|delete|truncate|maintain)\b[^;]*\bon\s+all\s+tables\s+in\s+schema\s+public\b/;

  it("revokes every API-role write on resource_scope_bindings and leaves the service-role writer alone", () => {
    expect(compact(ownerCheckMigration)).toContain(
      "revoke insert, update, delete, truncate, references, trigger on table public.resource_scope_bindings from public, anon, authenticated;"
    );
    expect(compact(ownerCheckMigration)).not.toMatch(/revoke [^;]* on table public\.resource_scope_bindings from [^;]*service_role/);
  });

  it("replaces the editor-wide FOR ALL policy with creator-or-admin policies for authenticated only", () => {
    const text = compact(ownerCheckMigration);
    expect(text).toContain('drop policy if exists "write resource scope bindings" on public.resource_scope_bindings;');
    expect(text).toContain(
      `create policy "insert resource scope bindings as creator or admin" on public.resource_scope_bindings for insert to authenticated with check ( ${creatorOrAdmin} );`
    );
    expect(text).toContain(
      `create policy "update resource scope bindings as creator or admin" on public.resource_scope_bindings for update to authenticated using ( authz.can_admin_workspace(workspace_id) or (authz.can_write_workspace(workspace_id) and created_by = (select auth.uid())) ) with check ( ${creatorOrAdmin} );`
    );
    expect(text).toContain(
      'create policy "delete resource scope bindings as creator or admin" on public.resource_scope_bindings for delete to authenticated using ( authz.can_admin_workspace(workspace_id) or (authz.can_write_workspace(workspace_id) and created_by = (select auth.uid())) );'
    );
  });

  it("agent_enrollments stays SELECT-only: MAINTAIN dropped on a 17+ server, and no blanket write grant since the revoke", () => {
    const text = compact(ownerCheckMigration);
    expect(text).toContain("if pg_catalog.current_setting('server_version_num')::integer >= 170000 then");
    expect(text).toContain("'revoke maintain on table public.agent_enrollments from public, anon, authenticated, service_role'");
    expect(text).toContain("'revoke maintain on table public.resource_scope_bindings from public, anon, authenticated'");
    // A blanket grant re-grants agent_enrollments (and the marking table) without naming it, which
    // the name-matching ratchet in the claim re-home describe cannot see. Self-test first, so a regex
    // typo cannot turn the ratchet into a vacuous green; the first line is the blanket grant that
    // silently undid the enrollment revoke in a review cluster.
    expect(blanketWriteGrant.test("grant all on all tables in schema public to service_role")).toBe(true);
    expect(blanketWriteGrant.test("grant insert, update on all tables in schema public to authenticated")).toBe(true);
    expect(blanketWriteGrant.test("grant select on all tables in schema public to anon")).toBe(false);
    const offenders = migrationFiles
      .filter((name) => name.localeCompare(enrollmentRevokeMigration) >= 0)
      .filter((name) => blanketWriteGrant.test(migrationSqlByName.get(name) ?? ""));
    expect(offenders).toEqual([]);
  });

  it("resource_scope_bindings stays write-revoked: nothing at or after the revoke grants a marking write or restores the editor-wide policy", () => {
    const later = migrationFiles.filter((name) => name.localeCompare(ownerCheckMigration) >= 0);
    expect(later).toContain(ownerCheckMigration);
    expect(namedWriteGrant("resource_scope_bindings").test("grant update on public.resource_scope_bindings to authenticated")).toBe(true);
    expect(namedWriteGrant("resource_scope_bindings").test("grant select on table public.resource_scope_bindings to anon")).toBe(false);
    expect(later.filter((name) => namedWriteGrant("resource_scope_bindings").test(migrationSqlByName.get(name) ?? ""))).toEqual([]);
    expect(later.filter((name) => blanketWriteGrant.test(migrationSqlByName.get(name) ?? ""))).toEqual([]);
    expect(later.filter((name) => (migrationSqlByName.get(name) ?? "").includes('create policy "write resource scope bindings"')))
      .toEqual([]);
  });

  it.each(olderGuards)("%s: newest definition requires the pen to be owned by enroll_agent's system owner", (fn, refusal) => {
    const { migration, body } = newestDefinition(fn);
    expect(migration, fn).toBe(ownerCheckMigration);
    expect(body).toContain(`from public.agent_enrollments enrollment ${ownerJoin} where enrollment.provisional_workspace_id = old.workspace_id and enrollment.status = 'pending'`);
    expect(body).toContain("current_setting('serai.allow_version_ledger_rehome', true) = 'on'");
    expect(body).toContain(refusal);
  });

  it("replaces bodies, revokes table privileges and narrows one policy: no trigger, table or function ACL moves", () => {
    const text = compact(ownerCheckMigration);
    expect(text).not.toEqual("");
    expect(text).not.toMatch(/\bcreate trigger\b|\bdrop trigger\b|\bcreate table\b|\balter table\b|\bdrop function\b|\bgrant\b/);
    // The five SECURITY DEFINER guards re-state the PUBLIC revoke the house definer convention asks
    // for; production's ACL `{postgres=X, service_role=X}` already satisfies it, so nothing moves.
    expect([...text.matchAll(/revoke [^;]* on function [^;]*;/g)].map((match) => match[0])).toEqual([
      "assert_tool_call_receipt_chain", "assert_resource_version_chain", "assert_checkpoint_chain",
      "assert_checkpoint_item_worm", "assert_skill_tombstone_worm"
    ].map((fn) => `revoke execute on function public.${fn}() from public, anon, authenticated;`));
    expect([...text.matchAll(/create or replace function public\.([a-z_]+)\(\)/g)].map((match) => match[1]).sort())
      .toEqual(olderGuards.map(([fn]) => fn).sort());
  });
});

// wave2-0924 W2-DB (backlog W2DB-0924-F1): the five sibling sharing tables get the §87 treatment.
// The disposable-PostgreSQL proof is sharing-table-write-authority-sql.test.ts.
describe("schema contract: sharing table write authority", () => {
  const sharingMigration = "20260924030000_sharing_tables_write_authority.sql";
  const tables = [
    ["resource_crews", "resource crews", "as creator or admin"],
    ["resource_crew_members", "resource crew members", "as crew creator or admin"],
    ["resource_share_grants", "resource share grants", "as admin"],
    ["resource_promotions", "resource promotions", "as admin"],
    ["resource_contributors", "resource contributors", "as admin"]
  ] as const;
  const compact = (): string => (migrationSqlByName.get(sharingMigration) ?? "").replace(/\s+/g, " ");
  const namedWriteGrant = (table: string) => new RegExp(
    `grant\\s+[^;]*\\b(?:all|insert|update|delete|truncate|maintain)\\b[^;]*\\bon\\s+(?:table\\s+)?[^;]*\\b(?:public\\.)?${table}\\b[^;]*\\bto\\b`
  );
  const blanketWriteGrant =
    /grant\s+[^;]*\b(?:all|insert|update|delete|truncate|maintain)\b[^;]*\bon\s+all\s+tables\s+in\s+schema\s+public\b/;

  it("revokes every API-role write on the five tables and leaves the service-role writer alone", () => {
    expect(compact()).toContain(
      "revoke insert, update, delete, truncate, references, trigger on table public.resource_crews, public.resource_crew_members, public.resource_share_grants, public.resource_promotions, public.resource_contributors from public, anon, authenticated;"
    );
    expect(compact()).not.toMatch(/revoke [^;]* from [^;]*service_role/);
    expect(compact()).toContain("if pg_catalog.current_setting('server_version_num')::integer >= 170000 then");
    expect(compact()).toContain(
      "'revoke maintain on table public.resource_crews, public.resource_crew_members, public.resource_share_grants, public.resource_promotions, public.resource_contributors from public, anon, authenticated'"
    );
  });

  it.each(tables)("%s: the editor-wide FOR ALL policy becomes per-command policies for authenticated only", (table, label, suffix) => {
    const text = compact();
    expect(text).toContain(`drop policy if exists "write ${label}" on public.${table};`);
    for (const command of ["insert", "update", "delete"]) {
      expect(text).toContain(`create policy "${command} ${label} ${suffix}" on public.${table} for ${command} to authenticated`);
    }
  });

  it("scopes each fence to the right actor: crew creator, crew's creator, or admin/owner only", () => {
    const text = compact();
    expect(text).toContain("authz.can_admin_workspace(workspace_id) or (authz.can_write_workspace(workspace_id) and created_by = (select auth.uid()))");
    expect(text).toContain(
      "select 1 from public.resource_crews crew where crew.id = resource_crew_members.crew_id and crew.workspace_id = resource_crew_members.workspace_id and crew.created_by = (select auth.uid())"
    );
    expect(text).toContain("and resource_crew_members.added_by = (select auth.uid())");
    for (const table of ["resource_share_grants", "resource_promotions", "resource_contributors"]) {
      expect(text).toContain(
        `on public.${table} for update to authenticated using ( authz.can_admin_workspace(workspace_id) ) with check ( authz.can_admin_workspace(workspace_id) );`
      );
    }
  });

  it("forward ratchet: nothing at or after the revoke hands a write on the five tables back, named or blanket", () => {
    const later = migrationFiles.filter((name) => name.localeCompare(sharingMigration) >= 0);
    expect(later).toContain(sharingMigration);
    expect(namedWriteGrant("resource_crew_members").test("grant insert on public.resource_crew_members to authenticated")).toBe(true);
    expect(namedWriteGrant("resource_crews").test("grant select on table public.resource_crews to anon")).toBe(false);
    for (const [table, label] of tables) {
      expect(later.filter((name) => namedWriteGrant(table).test(migrationSqlByName.get(name) ?? "")), table).toEqual([]);
      expect(later.filter((name) => (migrationSqlByName.get(name) ?? "").includes(`create policy "write ${label}"`)), table)
        .toEqual([]);
    }
    expect(later.filter((name) => blanketWriteGrant.test(migrationSqlByName.get(name) ?? ""))).toEqual([]);
  });

  it("revokes table privileges and replaces policies only: no function, trigger or table moves", () => {
    const text = compact();
    expect(text).not.toEqual("");
    expect(text).not.toMatch(/\bcreate (?:or replace )?function\b|\bcreate trigger\b|\bdrop trigger\b|\bcreate table\b|\balter table\b|\bgrant\b/);
  });
});

// Ported with 20260924020000_fail_closed_rls_auto_enable.sql from gptpro-finish-0922 (W-40-8/9,
// source commit b213b5da0). The disposable-PostgreSQL proof is rls-auto-enable-fail-closed-sql.test.ts.
describe("forward RLS safety net (W-40-8/9)", () => {
  it("every created persistent public table explicitly enables RLS", () => {
    const enabled = new Set([...allSql.matchAll(/alter table\s+(?:if exists\s+)?(?:public\.)?([a-z0-9_]+)\s+enable row level security/g)].map((m) => m[1]));
    expect([...new Set(parseCreateTables(allSql).map((t) => t.name))].filter((name) => !enabled.has(name))).toEqual([]);
  });
  it("the effective trigger rethrows after logging and keeps its definer boundary", () => {
    const definitions = [...allSql.matchAll(/create or replace function public\.rls_auto_enable\(\)[\s\S]*?\$function\$;/g)];
    const effective = definitions.at(-1)?.[0] ?? "";
    expect(effective).toMatch(/security definer/);
    expect(effective).toMatch(/set search_path to 'pg_catalog'/);
    expect(effective).toMatch(/when others then[\s\S]*?sqlstate[\s\S]*?sqlerrm;\s*raise;/);
    // The source commit's last assertion stripped every `raise;` before testing for one, so it could
    // never fail. What it meant: the ported file holds the effective definition, its only bare
    // re-raise sits in the RLS-enable exception handler, and its PUBLIC revoke is re-stated.
    const newest = migrationFiles
      .filter((name) => /create or replace function public\.rls_auto_enable\(\)/.test(migrationSqlByName.get(name) ?? ""))
      .at(-1);
    expect(newest).toBe("20260924020000_fail_closed_rls_auto_enable.sql");
    expect(effective.match(/\braise;/g)).toHaveLength(1);
    expect(effective).toMatch(/exception\s+when others then\s+raise log 'rls_auto_enable: failed to enable rls on %, sqlstate %, error %', cmd\.object_identity, sqlstate, sqlerrm;\s*raise;\s*end;/);
    expect((migrationSqlByName.get(newest ?? "") ?? "").replace(/\s+/g, " "))
      .toContain("revoke execute on function public.rls_auto_enable() from public, anon, authenticated;");
  });
});

// REFRESH-TIMEOUT-0925. The behavioural proof on the real chain is
// skill-forge-observation-window-envelope-sql.test.ts; this offline pin runs on every gate, including
// hosts without initdb. It anchors on the NEWEST definition, so a later redefinition that drops the
// fence (and quietly returns to four envelope runs per row) fails here.
describe("schema contract: the Skill Forge observation window runs its envelope once per row", () => {
  const viewPattern = /create or replace view public\.skill_forge_observation_window_projections with \(security_invoker = true\) as ([\s\S]*?);/;
  const newestDefinition = (): { file: string; view: string; body: string } => {
    const file = migrationFiles
      .filter((name) => viewPattern.test((migrationSqlByName.get(name) ?? "").replace(/\s+/g, " ")))
      .at(-1) ?? "";
    const body = (migrationSqlByName.get(file) ?? "").replace(/\s+/g, " ");
    return { file, view: body.match(viewPattern)?.[1] ?? "", body };
  };

  it("fences the envelope lateral with offset 0 and calls the envelope exactly once", () => {
    const { file, view } = newestDefinition();
    expect(file >= "20260925150000", `newest window view definition is ${file}`).toBe(true);
    expect(view.match(/skill_forge_observation_projection_envelope\(/g)).toHaveLength(1);
    expect(view).toMatch(
      /cross join lateral \( select public\.skill_forge_observation_projection_envelope\(observation\.id\) as envelope offset 0 \) projection$/
    );
    for (const column of ["projection_codec", "projection_digest", "projection_order_scheme", "projection_revision"]) {
      expect(view).toMatch(new RegExp(`projection\\.envelope (?:->>|#>>) '[^']+' as ${column}\\b`));
    }
  });

  it("re-states the service-role-only boundary next to the newest definition", () => {
    const { body } = newestDefinition();
    expect(body).toContain("revoke all on public.skill_forge_observation_window_projections from public, anon, authenticated;");
    expect(body).toContain("grant select on public.skill_forge_observation_window_projections to service_role;");
  });
});

// DBPERF-0928: derive the tool-name predicate from the latest function, so changing
// a hold tool without changing the index cannot silently restore a receipt-heap scan.
describe("DBPERF lifecycle hold index", () => {
  const name = migrationFiles.find((file) => file.endsWith("_dbperf_lifecycle_hold_index.sql"));
  const sql = name ? stripSqlComments(readFileSync(join(migrationsDir, name), "utf8")) : "";
  // Preserve literal case: JSON keys are case-sensitive even though SQL identifiers are not.
  const rawSql = migrationFiles.map((file) => stripSqlComments(readFileSync(join(migrationsDir, file), "utf8"))).join("\n");
  const definitions = [...rawSql.matchAll(
    /create or replace function public\.active_lifecycle_holds\(\)([\s\S]*?)\$\$;/g
  )];
  const body = definitions.at(-1)?.[1] ?? "";

  it("indexes exactly the function's create/release tool names and shared eligibility predicate", () => {
    const tools = [...body.matchAll(/(?:hold|release)_receipt\.tool_name\s*=\s*'([^']+)'/g)]
      .map((match) => match[1]).sort();
    expect(tools).toHaveLength(2);
    const predicate = sql.match(/where\s+tool_name\s+in\s*\(([^)]+)\)/)?.[1] ?? "";
    expect([...predicate.matchAll(/'([^']+)'/g)].map((match) => match[1]).sort()).toEqual(tools);
    for (const alias of ["hold_receipt", "release_receipt"]) {
      expect(body).toContain(`${alias}.status = 'executed'`);
      expect(body).toContain(`coalesce(${alias}.metadata ->> 'origin', '') <> 'manual'`);
    }
    expect(sql).toMatch(/and\s+status = 'executed'/);
    expect(sql).toMatch(/and\s+coalesce\(metadata ->> 'origin', ''\) <> 'manual'\s*;\s*$/);
  });

  it("keys the global create scan and the workspace/hold-id release anti-join without indexing wide metadata", () => {
    const compact = sql.replace(/\s+/g, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").trim();
    expect(compact).toContain(
      "create index if not exists tool_call_receipts_lifecycle_hold_idx on public.tool_call_receipts " +
      "(tool_name, workspace_id, (metadata -> 'lifecycleHoldRelease' ->> 'holdId'), project_id)"
    );
    expect(body).toContain("release_receipt.workspace_id = active_hold.workspace_id");
    expect(body).toContain("release_receipt.project_id is not distinct from active_hold.project_id");
    expect(body).toContain("release_receipt.metadata -> 'lifecycleHoldRelease' ->> 'holdId' = active_hold.hold_id");
    expect(compact).not.toMatch(/\b(?:include|drop|alter|concurrently)\b/);
    expect(compact).toContain("set local lock_timeout = '3s'");
    expect(compact).toContain("set local statement_timeout = '2min'");
  });
});

// Delegation contract drift (B-DELEG-DRIFT). The TS union is the runtime contract; the CHECK is what
// Postgres accepts. They must list the same resolutions except for values explicitly pinned as
// pending an operator migration, so a value added to either side alone fails here.
describe("schema contract: delegation message resolutions", () => {
  // TS-only until the operator applies a migration extending delegation_messages_resolution_check
  // (operator row DELEG-RESOLUTION-CHECK). Remove the entry in the same change that adds that
  // migration; this suite fails until you do.
  const PENDING_CHECK_VALUES = ["expired-unanswerable"];
  const enumsSrc = readFileSync(join(here, "..", "src", "types", "enums.ts"), "utf8");

  function tsResolutionValues(): string[] {
    const union = enumsSrc.match(/export type DelegationMessageResolution\s*=\s*([^;]+);/);
    expect(union, "DelegationMessageResolution must stay a string-literal union in types/enums.ts").toBeTruthy();
    const members = union![1]!.split("|").map((member) => member.trim()).filter(Boolean);
    expect(members.every((member) => /^"[^"]+"$/.test(member)), `non-literal union member in ${union![1]}`).toBe(true);
    return members.map((member) => member.slice(1, -1)).sort();
  }

  function effectiveCheckValues(): string[] {
    // Every definition must be parseable: an unrecognized redefinition fails loudly instead of
    // silently leaving an older list as "effective".
    const definitions = [...allSql.matchAll(/constraint\s+delegation_messages_resolution_check\s+check\b/g)];
    const lists = [...allSql.matchAll(
      /constraint\s+delegation_messages_resolution_check\s+check\s*\(\s*(?:resolution\s+is\s+null\s+or\s+)?resolution\s+in\s*\(([^)]*)\)/g
    )];
    expect(definitions.length).toBeGreaterThan(0);
    expect(lists).toHaveLength(definitions.length);
    const last = lists.at(-1)![1]!;
    return [...last.matchAll(/'([^']+)'/g)].map((match) => match[1]!).sort();
  }

  it("parses both lists (guards the parsers, not the vocabulary)", () => {
    for (const values of [tsResolutionValues(), effectiveCheckValues()]) {
      expect(values).toEqual(expect.arrayContaining(["answered", "expired-with-default", "acknowledged"]));
    }
    // The pinned value really is emitted by the expiry path, so the exception is not dead weight.
    const delegationMessagesSrc = readFileSync(join(here, "..", "src", "delegation-messages.ts"), "utf8");
    for (const pending of PENDING_CHECK_VALUES) expect(delegationMessagesSrc).toContain(`"${pending}"`);
  });

  it("admits in the durable CHECK every TS resolution except the pinned pending value", () => {
    const check = new Set(effectiveCheckValues());
    expect(tsResolutionValues().filter((value) => !check.has(value))).toEqual(PENDING_CHECK_VALUES);
  });

  it("has no CHECK resolution the TS union cannot represent", () => {
    const ts = new Set(tsResolutionValues());
    expect(effectiveCheckValues().filter((value) => !ts.has(value))).toEqual([]);
  });
});
