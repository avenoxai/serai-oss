// DBPERF request-budget ratchet (DB-J). A transport-level recorder counts the PHYSICAL PostgREST
// requests (attempts including retries, RPCs, rows, bytes) that real store and runtime operations send
// to a fake Supabase origin; the budget suites compare them with per-table ceilings.
//
// Ceiling policy (applies to every dbperf-request-budgets suite):
// - Each ceiling is the count measured under pinDbBudgetEnv(), never higher. Unpinned env is not a
//   measurement: SERAI_SCHEMA_V2_WRITES alone adds two reads to a full refresh.
// - Ceilings shrink as optimizations land. The optimization lowers the ceiling in the same change;
//   assertDbRequestBudget prints a "lower ... to N" hint whenever a table runs under its ceiling.
// - A ceiling MAY be raised when a feature legitimately adds a read. The commit that raises it says
//   why in its message (which operation now reads which table, and why the read cannot be narrowed,
//   batched or deferred), and a reviewer signs off on that reason. Never raise one to silence a
//   regression you have not explained.
// - Re-measure with DBPERF_PRINT_BASELINE=1, which logs each budget's per-table counts.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { SERAI_SCHEMA_V2_WRITES_ENV } from "../../src/schema-v2.js";
import { createEmptyDataset } from "../../src/store.js";
import { SupabaseHubStore } from "../../src/supabase-store.js";

export const DB_FIXTURE_URL = "https://db-request-budget.invalid";
export const DB_FIXTURE_KEY = "FAKE_TEST_SERVICE_ROLE_KEY";
export const DB_SCOPE = {
  workspaceId: "10000000-0000-4000-8000-000000000001",
  projectId: "10000000-0000-4000-8000-000000000002"
};
export const DB_NOW = "2026-09-28T00:00:00.000Z";

export interface DbRequest {
  method: string;
  path: string;
  table: string;
  rpc: boolean;
  select: string | null;
  filters: Array<[string, string]>;
  offset: number;
  range: string | null;
  /** Ordinal of identical method + URL + body, including failed physical attempts. */
  attempt: number;
  status: number;
  rows: number;
  bytes: number;
}

type Reply = { body: unknown; status?: number; headers?: Record<string, string> };
export type DbResponder = (request: DbRequest, url: URL) => Reply | undefined;

// Independent fixture contract: these optional read functions replace three existing table reads.
// Unmodeled functions are absent, rather than silently returning [] and bypassing a table responder.
// Installed-schema budget tests opt in to empty responses and still count the real rpc/<name> path.
export const SCOPED_WINDOW_RPC_PATHS: readonly string[] = [
  "rpc/read_retrieval_receipt_window",
  "rpc/read_skill_attribution_event_window",
  "rpc/read_war_room_event_window"
];
export const emptyScopedWindowRpcResponder: DbResponder = (request) =>
  request.method === "GET" && SCOPED_WINDOW_RPC_PATHS.includes(request.table) ? { body: [] } : undefined;

const identityRows: Record<string, Record<string, unknown>[]> = {
  workspaces: [{ id: DB_SCOPE.workspaceId, owner_id: "10000000-0000-4000-8000-000000000003", slug: "budget", name: "Budget", settings: {}, created_at: DB_NOW }],
  projects: [{ id: DB_SCOPE.projectId, workspace_id: DB_SCOPE.workspaceId, owner_id: "10000000-0000-4000-8000-000000000003", slug: "budget", name: "Budget", created_at: DB_NOW, updated_at: DB_NOW }]
};

/** No socket is opened. The real Supabase client still serializes every HTTP request. */
export function createDbRequestRecorder(respond?: DbResponder) {
  const requests: DbRequest[] = [];
  const attempts = new Map<string, number>();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== DB_FIXTURE_URL || !url.pathname.startsWith("/rest/v1/")) {
      throw new Error(`Unexpected endpoint in DB budget fixture: ${url.origin}${url.pathname}`);
    }
    const body = await request.text();
    const key = `${request.method} ${url.href} ${body}`;
    const attempt = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, attempt);
    const rpc = url.pathname.startsWith("/rest/v1/rpc/");
    const table = url.pathname.slice("/rest/v1/".length);
    const range = request.headers.get("range");
    const record: DbRequest = {
      method: request.method, path: url.pathname, table, rpc,
      select: url.searchParams.get("select"),
      filters: [...url.searchParams].filter(([name]) => !["select", "order", "limit", "offset"].includes(name)),
      offset: Number(url.searchParams.get("offset") ?? range?.split("-")[0] ?? 0),
      range, attempt, status: 0, rows: 0, bytes: 0
    };
    // Append before responding: retries and transport failures cannot disappear.
    requests.push(record);
    const override = respond?.(record, url);
    if (!override && request.method !== "GET" && request.method !== "HEAD") {
      throw new Error(`Fixture needs an explicit response for ${request.method} ${table}`);
    }
    const rows = identityRows[table] ?? [];
    const single = request.headers.get("accept")?.includes("application/vnd.pgrst.object+json");
    const missingWindowRpc = rpc && SCOPED_WINDOW_RPC_PATHS.includes(table)
      ? { status: 404, body: { code: "PGRST202", message: `Could not find the function public.${table.slice("rpc/".length)} in the schema cache` } }
      : undefined;
    const reply: Reply = override ?? missingWindowRpc ?? { body: single ? rows[0] ?? null : rows };
    // Flat table projections used by hydration: narrower SELECTs must reduce fixture bytes too.
    if (!rpc && (reply.status ?? 200) < 400 && record.select && record.select !== "*") {
      const columns = record.select.split(",").map((column) => column.trim());
      const project = (row: unknown) => row && typeof row === "object" && !Array.isArray(row)
        ? Object.fromEntries(Object.entries(row).filter(([column]) => columns.includes(column)))
        : row;
      reply.body = Array.isArray(reply.body) ? reply.body.map(project) : project(reply.body);
    }
    const wireBody = request.method === "HEAD" ? null : JSON.stringify(reply.body);
    record.status = reply.status ?? 200;
    record.bytes = wireBody === null ? 0 : new TextEncoder().encode(wireBody).byteLength;
    record.rows = record.status < 400 && wireBody !== null
      ? Array.isArray(reply.body) ? reply.body.length : reply.body === null ? 0 : 1
      : 0;
    return new Response(wireBody, {
      status: record.status,
      headers: { "content-type": "application/json", "content-range": `0-${Math.max(0, record.rows - 1)}/*`, ...reply.headers }
    });
  };
  return { requests, fetch, reset: () => { requests.length = 0; attempts.clear(); } };
}

export function createBudgetStore(respond?: DbResponder) {
  const recorder = createDbRequestRecorder(respond);
  const client = createClient(DB_FIXTURE_URL, DB_FIXTURE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: recorder.fetch }
  });
  const store = new SupabaseHubStore(createEmptyDataset(), {
    url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY, client
  });
  return { ...recorder, store, client };
}

// ---------------------------------------------------------------------------------------------
// Hermetic env. Every knob below can change which PostgREST reads a hydration issues or how many,
// so a budget is only reproducible with all of them pinned. SERAI_HYDRATE_SLOT_DIR is deliberately
// absent: the core setup file points it at a per-file temp dir, and the slot never issues a request.
// ---------------------------------------------------------------------------------------------
export const DB_BUDGET_READ_SHAPE_ENV: readonly string[] = [
  // schema-v2.ts: gates the skill_outcome_events and health_score_snapshots reads (refresh.ts:755,975,1079).
  SERAI_SCHEMA_V2_WRITES_ENV,
  // refresh-config.ts: 0 disables the per-store scope cache, so every hydration re-resolves workspace/project.
  "SERAI_SCOPE_CACHE_TTL_MS",
  // Deadlines: a tight one degrades facets and drops their reads (runtime-config.ts, hydration.ts,
  // apps/cli runtime-store.ts, which also rewrites SERAI_SUPABASE_TIMEOUT_MS for session-start).
  "SERAI_SUPABASE_TIMEOUT_MS",
  "SERAI_SUPABASE_KEYED_TIMEOUT_MS",
  "SERAI_READ_HYDRATION_BUDGET_MS",
  "SERAI_SESSION_START_SUPABASE_TIMEOUT_MS",
  // Admission and fan-out: slot waits can time a hydration out; concurrency reorders reads.
  "SERAI_SUPABASE_HYDRATE_CONCURRENCY",
  "SERAI_HYDRATE_MACHINE_SLOTS",
  "SERAI_HYDRATE_SLOT_MAX_WAIT_MS",
  // context.ts: the terminal window bounds the execution-control and delegation reads.
  "SERAI_EXECUTION_CONTROL_TERMINAL_WINDOW_MS",
  // store/runtime.ts: backend selection for the runtime-wired (CLI and web) budgets.
  "SERAI_DEPLOYMENT_CONCURRENCY",
  "SERAI_STORE_MODE",
  "SERAI_STORE_PATH",
  "SERAI_RUNTIME_MODE",
  "SERAI_FORCE_DEMO"
];
/** SERAI_REFRESH_{EVENT,ROW,DOCUMENT_ROW}_WINDOW[_<TABLE>], _MARKING_CEILING and _EVENT_PAGE_SIZE. */
export const DB_BUDGET_READ_SHAPE_ENV_PREFIXES: readonly string[] = ["SERAI_REFRESH_"];

/**
 * Both states run in production: docs/DB_PLAN.md records SERAI_SCHEMA_V2_WRITES=1 on the laptop
 * runtime (which runs the sync daemon), while the default, and docker-compose.yml's `:-` default for
 * the deployed container, leave it unset. Each budget is pinned under both.
 */
export const DB_BUDGET_SCHEMA_MODES = ["schema-v2-off", "schema-v2-on"] as const;
export type DbBudgetSchemaMode = (typeof DB_BUDGET_SCHEMA_MODES)[number];
/** The only reads SERAI_SCHEMA_V2_WRITES adds, each at most once per hydration. */
export const SCHEMA_V2_GATED_TABLES = ["health_score_snapshots", "skill_outcome_events"] as const;

function isReadShapeEnv(key: string): boolean {
  return DB_BUDGET_READ_SHAPE_ENV.includes(key) || DB_BUDGET_READ_SHAPE_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * Clears every read-shape knob, then sets only what `mode` requires. The returned restore puts the
 * pre-pin values back and removes any knob the code under test set in the meantime. Call it after
 * vi.unstubAllEnvs() when a suite also uses vi.stubEnv on the same keys.
 */
export function pinDbBudgetEnv(mode: DbBudgetSchemaMode): () => void {
  const saved = Object.entries(process.env).filter(([key]) => isReadShapeEnv(key));
  const clear = () => { for (const key of Object.keys(process.env)) if (isReadShapeEnv(key)) delete process.env[key]; };
  clear();
  if (mode === "schema-v2-on") process.env[SERAI_SCHEMA_V2_WRITES_ENV] = "1";
  return () => {
    clear();
    for (const [key, value] of saved) process.env[key] = value;
  };
}

/** A ceiling map plus the reads that exist only under SERAI_SCHEMA_V2_WRITES=1. */
export function budgetForMode(
  base: Readonly<Record<string, number>>,
  schemaV2Reads: Readonly<Record<string, number>>,
  mode: DbBudgetSchemaMode
): Record<string, number> {
  const gated: readonly string[] = SCHEMA_V2_GATED_TABLES;
  for (const table of gated) {
    if (table in base) throw new Error(`Budget base map must not carry flag-gated table ${table}; declare it in schemaV2Reads`);
  }
  for (const table of Object.keys(schemaV2Reads)) {
    if (!gated.includes(table)) throw new Error(`${table} is not gated by ${SERAI_SCHEMA_V2_WRITES_ENV}; keep it in the base map`);
  }
  return mode === "schema-v2-on" ? { ...base, ...schemaV2Reads } : { ...base };
}

// ---------------------------------------------------------------------------------------------
// Budget assertion.
// ---------------------------------------------------------------------------------------------
export function summarizeDbRequests(requests: readonly DbRequest[]) {
  const tables: Record<string, number> = {};
  for (const request of requests) tables[request.table] = (tables[request.table] ?? 0) + 1;
  return {
    total: requests.length,
    tables: Object.fromEntries(Object.entries(tables).sort(([a], [b]) => a.localeCompare(b))),
    rows: requests.reduce((sum, request) => sum + request.rows, 0),
    bytes: requests.reduce((sum, request) => sum + request.bytes, 0),
    rpcs: requests.filter((request) => request.rpc).length
  };
}

/** Opt-in measurement output (DBPERF_PRINT_BASELINE=1) for re-pinning ceilings; silent otherwise. */
export function reportDbBaseline(label: string, requests: readonly DbRequest[]): void {
  if (process.env.DBPERF_PRINT_BASELINE !== "1") return;
  console.log(`DB_BASELINE ${label}`, JSON.stringify(summarizeDbRequests(requests)));
  console.log(`DB_SHAPES ${label}`, JSON.stringify({ vectorStar: vectorStarReads(requests), wholeCorpusOffset: wholeCorpusOffsetReads(requests) }));
}

export const DB_BUDGET_REMEDY = "Lower a ceiling when an optimization removes a read. Raise one only when a feature legitimately"
  + " adds a read: state the reason in the same commit and get reviewer sign-off. Never raise one to silence an unexplained regression.";

/** Ratchet ceilings are intentionally independent of production facet definitions. */
export function assertDbRequestBudget(requests: readonly DbRequest[], ceiling: Record<string, number>, label: string) {
  const actual = summarizeDbRequests(requests);
  const names = [...new Set([...Object.keys(ceiling), ...Object.keys(actual.tables)])].sort();
  const rows = names.map((name) => ({ name, count: actual.tables[name] ?? 0, limit: ceiling[name] ?? 0 }));
  const line = ({ name, count, limit }: (typeof rows)[number]) => `${name}: ${count}/${limit} (${count - limit >= 0 ? "+" : ""}${count - limit})`;
  const over = rows.filter((row) => row.count > row.limit);
  const under = rows.filter((row) => row.count < row.limit);
  const totalCeiling = Object.values(ceiling).reduce((sum, count) => sum + count, 0);
  if (actual.total > totalCeiling || over.length) {
    throw new Error([
      `${label}: physical requests ${actual.total}/${totalCeiling}`,
      `over ceiling (${over.length}):`, ...over.map(line),
      ...(under.length ? [`under ceiling (${under.length}):`, ...under.map(line)] : []),
      `at ceiling: ${rows.length - over.length - under.length} tables`,
      DB_BUDGET_REMEDY
    ].join("\n"));
  }
  if (under.length) {
    console.warn(`${label}: ${under.length} ceiling(s) now have slack; lower them in this change: `
      + under.map(({ name, count, limit }) => `${name} ${limit} -> ${count}`).join(", "));
  }
}

// ---------------------------------------------------------------------------------------------
// Vector-bearing relations, derived from the migration chain instead of a hand-kept list.
// ---------------------------------------------------------------------------------------------
const MIGRATIONS_DIR = fileURLToPath(new URL("../../../../supabase/migrations/", import.meta.url));
const VECTOR_TYPE = /^(?:(?:public|extensions)\.)?"?(?:vector|halfvec|sparsevec)"?(?![a-z0-9_$.])/;
const NAME = String.raw`(?:(?:public|extensions)\.)?"?([a-z_][a-z0-9_]*)"?`;
const STATEMENT = new RegExp(String.raw`\b(create\s+table(?:\s+if\s+not\s+exists)?|alter\s+table(?:\s+if\s+exists)?(?:\s+only)?`
  + String.raw`|drop\s+(?:table|view)(?:\s+if\s+exists)?|create\s+(?:or\s+replace\s+)?view)\s+${NAME}`, "g");

export function readMigrationSources(dir: string = MIGRATIONS_DIR): string[] {
  return readdirSync(dir).filter((file) => file.endsWith(".sql")).sort().map((file) => readFileSync(`${dir}${file}`, "utf8"));
}

/** Contents of the parenthesized group opening at the first "(" of `text`. */
function parenthesized(text: string): string | undefined {
  const start = text.indexOf("(");
  if (start < 0 || text.slice(0, start).trim() !== "") return undefined;
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    if (text[index] === ")" && --depth === 0) return text.slice(start + 1, index);
  }
  return undefined;
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    else if (text[index] === ")") depth -= 1;
    else if (text[index] === "," && depth === 0) { parts.push(text.slice(start, index).trim()); start = index + 1; }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

/**
 * Relation -> its pgvector columns, replayed in migration order: CREATE TABLE column types,
 * LIKE clones, ALTER TABLE add/drop/retype/rename, DROP, and views whose select list projects a
 * vector column of a vector-bearing source. Statements inside EXECUTE $stmt$ wrappers count; plpgsql
 * variables such as `v_embedding public.vector(1536)` do not, because they are not table columns.
 */
export function vectorRelationsFromMigrations(sources: readonly string[] = readMigrationSources()): Map<string, Set<string>> {
  const relations = new Map<string, Set<string>>();
  const put = (name: string, columns: Set<string>) => { if (columns.size) relations.set(name, columns); else relations.delete(name); };
  for (const source of sources) {
    const sql = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ").toLowerCase();
    for (const match of sql.matchAll(STATEMENT)) {
      const verb = match[1]!.replace(/\s+/g, " ");
      const name = match[2]!;
      const rest = sql.slice(match.index! + match[0].length);
      const clause = rest.slice(0, rest.search(/;|$/));
      if (verb.startsWith("drop")) {
        const listed = clause.split(",").slice(1).map((part) => /^\s*(?:public\.)?"?([a-z_][a-z0-9_]*)/.exec(part)?.[1]);
        for (const dropped of [name, ...listed]) if (dropped) relations.delete(dropped);
      } else if (verb.startsWith("create table")) {
        const body = parenthesized(rest);
        if (body === undefined) continue;
        const columns = new Set<string>();
        for (const definition of splitTopLevel(body)) {
          const like = /^like\s+(?:public\.)?"?([a-z_][a-z0-9_]*)"?/.exec(definition)?.[1];
          if (like) for (const column of relations.get(like) ?? []) columns.add(column);
          const column = /^"?([a-z_][a-z0-9_]*)"?\s+([\s\S]*)$/.exec(definition);
          if (!like && column && VECTOR_TYPE.test(column[2]!)) columns.add(column[1]!);
        }
        put(name, columns);
      } else if (verb.startsWith("alter table")) {
        let current = name;
        const columns = new Set(relations.get(name));
        for (const action of splitTopLevel(clause)) {
          const added = /^add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?"?([a-z_][a-z0-9_]*)"?\s+([\s\S]*)$/.exec(action);
          const dropped = /^drop\s+(?:column\s+)?(?:if\s+exists\s+)?"?([a-z_][a-z0-9_]*)"?/.exec(action);
          const retyped = /^alter\s+(?:column\s+)?"?([a-z_][a-z0-9_]*)"?\s+(?:set\s+data\s+)?type\s+([\s\S]*)$/.exec(action);
          const renamedColumn = /^rename\s+(?:column\s+)?"?([a-z_][a-z0-9_]*)"?\s+to\s+"?([a-z_][a-z0-9_]*)"?/.exec(action);
          const renamedTable = /^rename\s+to\s+"?([a-z_][a-z0-9_]*)"?/.exec(action);
          if (added && !["constraint", "primary", "unique", "foreign", "check", "exclude"].includes(added[1]!)) {
            if (VECTOR_TYPE.test(added[2]!)) columns.add(added[1]!);
          } else if (dropped && !["constraint", "default", "not"].includes(dropped[1]!)) columns.delete(dropped[1]!);
          else if (retyped) { if (VECTOR_TYPE.test(retyped[2]!)) columns.add(retyped[1]!); else columns.delete(retyped[1]!); }
          else if (renamedTable) { relations.delete(current); current = renamedTable[1]!; }
          else if (renamedColumn && columns.delete(renamedColumn[1]!)) columns.add(renamedColumn[2]!);
        }
        put(current, columns);
      } else {
        const columns = new Set<string>();
        for (const select of clause.matchAll(/\bselect\b([\s\S]*?)\bfrom\s+(?:public\.)?"?([a-z_][a-z0-9_]*)"?/g)) {
          const vectorColumns = relations.get(select[2]!);
          if (!vectorColumns) continue;
          const list = select[1]!;
          for (const column of vectorColumns) {
            if (/(?:^|[\s,])(?:[a-z_][a-z0-9_]*\.)?\*/.test(list) || new RegExp(String.raw`(?<![a-z0-9_$])${column}(?![a-z0-9_])`).test(list)) columns.add(column);
          }
        }
        put(name, columns);
      }
    }
  }
  return relations;
}

let migrationVectorRelations: ReadonlySet<string> | undefined;
/** Relations with a vector column in the checked-in migration chain (tables and views). */
export function vectorRelations(): ReadonlySet<string> {
  migrationVectorRelations ??= new Set(vectorRelationsFromMigrations().keys());
  return migrationVectorRelations;
}

export function vectorStarReads(requests: readonly DbRequest[]): string[] {
  const vectorTables = vectorRelations();
  return [...new Set(requests.filter((r) => r.method === "GET" && vectorTables.has(r.table)
    && (r.select === null || r.select.split(",").some((column) => column.trim() === "*"))).map((r) => r.table))].sort();
}

/** Scope filters alone do not bound a whole-corpus offset scan; key/seek filters do. */
export function wholeCorpusOffsetReads(requests: readonly DbRequest[]): string[] {
  return [...new Set(requests.filter((r) => r.method === "GET" && r.offset > 0
    && !r.filters.some(([key, value]) => !["workspace_id", "project_id"].includes(key)
      && (key !== "or" || /\.(?:gt|gte|lt|lte|in)\./.test(value))))
    .map((r) => r.table))].sort();
}

/**
 * Known offenders are explicit allowlists that may only shrink. An allowlisted table that is not an
 * offender fails too: a stale or false entry would silently admit a future regression on that table.
 */
export function assertDbReadShapes(requests: readonly DbRequest[], vectorAllowlist: readonly string[], offsetAllowlist: readonly string[] = []) {
  const vectors = vectorStarReads(requests);
  const offsets = wholeCorpusOffsetReads(requests);
  const unexpectedVectors = vectors.filter((table) => !vectorAllowlist.includes(table));
  const unexpectedOffsets = offsets.filter((table) => !offsetAllowlist.includes(table));
  const staleVectors = vectorAllowlist.filter((table) => !vectors.includes(table));
  const staleOffsets = offsetAllowlist.filter((table) => !offsets.includes(table));
  if (unexpectedVectors.length || unexpectedOffsets.length) {
    throw new Error(`DB read-shape regression: vector SELECT *: [${unexpectedVectors.join(", ")}]; whole-corpus OFFSET: [${unexpectedOffsets.join(", ")}]. Known-offender allowlists may only shrink.`);
  }
  if (staleVectors.length || staleOffsets.length) {
    throw new Error(`DB read-shape allowlist is stale: vector SELECT *: [${staleVectors.join(", ")}]; whole-corpus OFFSET: [${staleOffsets.join(", ")}] are not offenders here. Remove them from the allowlist.`);
  }
}
