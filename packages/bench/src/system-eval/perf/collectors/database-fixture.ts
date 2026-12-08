import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

/** Fixture data only; no connection string, environment or existing database is accepted. */
export const DATABASE_FIXTURE = Object.freeze({
  version: "overview-postgres-fixture.v1",
  receipts: 120,
  approvals: 120,
  actors: 12,
  reasonBytes: 96,
  hotProjectTenths: 7
});

export const DATABASE_SCOPE = Object.freeze({
  workspaceId: "10000000-0000-4000-8000-000000000001",
  projectId: "10000000-0000-4000-8000-000000000002",
  siblingProjectId: "10000000-0000-4000-8000-000000000003",
  foreignWorkspaceId: "10000000-0000-4000-8000-000000000004",
  foreignProjectId: "10000000-0000-4000-8000-000000000005"
});

const COLUMNS = {
  agent_identities: ["id", "workspace_id", "surface", "display_name"],
  approval_requests: ["id", "workspace_id", "project_id", "scope", "actor_id", "tool_name", "risk", "status", "reason", "decision_note", "requested_at"],
  tool_call_receipts: ["id", "workspace_id", "project_id", "scope", "actor_id", "tool_name", "status", "receipt_hash", "input_hash", "started_at"]
} as const;
type Table = keyof typeof COLUMNS;

export interface DatabaseQueryObservation {
  target: Table;
  method: "GET" | "HEAD";
  sqlDigest: string;
  responseBody: string | null;
  /** Actual response count metadata, including for bodyless HEAD requests. */
  contentRange: string | null;
  requestStartMs: number;
  requestEndMs: number;
  queuedAtMs: number;
  sqlStartMs: number;
  sqlEndMs: number;
  rows: number;
  jsonBytes: number;
  wallMs: number;
  sqlMs: number;
  queueMs: number;
}

export interface DatabasePathObservation {
  path: string;
  requests: number;
  sqlExecutions: number;
  returnedRows: number;
  jsonBytes: number;
  peakRequestedConcurrency: number;
  peakEngineConcurrency: number;
  wallMs: number;
  sqlMs: number;
  queueMs: number;
  queries: DatabaseQueryObservation[];
}

interface Trace extends DatabasePathObservation {
  startedAt: number;
  requested: number;
  engine: number;
  pending: Set<Promise<unknown>>;
  failures: unknown[];
}

interface FixtureEngine {
  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<unknown>;
  close(): Promise<void>;
}

export class UnsupportedDatabaseFixtureQuery extends Error {
  constructor() { super("The DAO requested a query shape outside the explicit PostgreSQL fixture contract."); }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function databaseFixtureDigest(): string {
  return digest(JSON.stringify({ fixture: DATABASE_FIXTURE, scope: DATABASE_SCOPE, columns: COLUMNS }));
}

function column(table: Table, value: string): string {
  if (!(COLUMNS[table] as readonly string[]).includes(value)) throw new UnsupportedDatabaseFixtureQuery();
  return '"' + value + '"';
}

/**
 * Closed read-only request subset used by the shared DAO. This is NOT PostgREST:
 * supabase-js builds the actual request, PostgreSQL executes its supported filters,
 * projection, order, count and limit. Unknown fields/verbs fail rather than fake a row.
 */
function compile(request: Request): { table: Table; method: "GET" | "HEAD"; sql: string; params: unknown[]; counted: boolean } {
  const url = new URL(request.url);
  const table = url.pathname.slice("/rest/v1/".length) as Table;
  if (url.origin !== "http://fixture.invalid" || url.pathname !== "/rest/v1/" + table ||
      !Object.hasOwn(COLUMNS, table) || !["GET", "HEAD"].includes(request.method) || request.body !== null) {
    throw new UnsupportedDatabaseFixtureQuery();
  }
  // The real builder may supply these transport headers. Other representation/role
  // requests would change semantics and must not silently become our supported form.
  if (request.headers.has("range") || request.headers.has("range-unit") ||
      (request.headers.has("accept-profile") && request.headers.get("accept-profile") !== "public") || request.headers.has("content-profile") ||
      (request.headers.has("accept") && request.headers.get("accept") !== "*/*" && request.headers.get("accept") !== "application/json")) {
    throw new UnsupportedDatabaseFixtureQuery();
  }
  const preference = request.headers.get("prefer");
  if (preference !== null && preference !== "count=exact") throw new UnsupportedDatabaseFixtureQuery();
  const params: unknown[] = [];
  const bind = (value: string): string => { params.push(value); return "$" + params.length; };
  const conditions: string[] = [];
  const reserved = new Set(["select", "order", "limit", "or"]);
  const seen = new Set<string>();
  for (const [name, value] of url.searchParams) {
    if (seen.has(name)) throw new UnsupportedDatabaseFixtureQuery();
    seen.add(name);
    if (reserved.has(name)) continue;
    const match = /^(eq|neq)\.(.+)$/u.exec(value);
    if (!match) throw new UnsupportedDatabaseFixtureQuery();
    conditions.push(column(table, name) + (match[1] === "eq" ? " = " : " <> ") + bind(match[2]!));
  }
  const disjunction = url.searchParams.get("or");
  if (disjunction !== null) {
    const match = /^\(scope\.eq\.global,project_id\.eq\.([0-9a-f-]{36})\)$/iu.exec(disjunction);
    if (!match) throw new UnsupportedDatabaseFixtureQuery();
    conditions.push("(" + column(table, "scope") + " = 'global' OR " + column(table, "project_id") + " = " + bind(match[1]!) + ")");
  }
  const selection = url.searchParams.get("select");
  if (!selection) throw new UnsupportedDatabaseFixtureQuery();
  const selected = selection.split(",").map(value => column(table, value.trim()));
  if (new Set(selected).size !== selected.length) throw new UnsupportedDatabaseFixtureQuery();
  let order = "";
  const ordering = url.searchParams.get("order");
  if (ordering !== null) {
    const match = /^([a-z_]+)\.(asc|desc)(?:\.(nullsfirst|nullslast))?$/u.exec(ordering);
    if (!match) throw new UnsupportedDatabaseFixtureQuery();
    order = " ORDER BY " + column(table, match[1]!) + (match[2] === "asc" ? " ASC" : " DESC") +
      (match[3] === "nullsfirst" ? " NULLS FIRST" : match[3] === "nullslast" ? " NULLS LAST" : "");
  }
  let limit = "";
  const requestedLimit = url.searchParams.get("limit");
  if (requestedLimit !== null) {
    if (!/^\d+$/u.test(requestedLimit) || Number(requestedLimit) > 1000) throw new UnsupportedDatabaseFixtureQuery();
    params.push(Number(requestedLimit));
    limit = " LIMIT $" + params.length;
  }
  const filtered = 'SELECT * FROM "' + table + '"' + (conditions.length ? " WHERE " + conditions.join(" AND ") : "");
  const counted = preference === "count=exact";
  const sql = request.method === "HEAD"
    ? "WITH filtered AS (" + filtered + ") SELECT count(*) AS total FROM filtered"
    : "WITH filtered AS (" + filtered + "), page AS (SELECT " + selected.join(", ") + " FROM filtered" + order + limit +
      ") SELECT COALESCE((SELECT json_agg(page) FROM page), '[]'::json) AS body, " +
      (counted ? "(SELECT count(*) FROM filtered)" : "NULL") + " AS total";
  if (request.method === "HEAD" && (!counted || ordering !== null || requestedLimit !== null)) throw new UnsupportedDatabaseFixtureQuery();
  return { table, method: request.method as "GET" | "HEAD", sql, params, counted };
}

function identity(index: number): string {
  return "20000000-0000-4000-8000-" + String(index + 1).padStart(12, "0");
}

function scopeFor(index: number) {
  const bucket = index % 10;
  const foreign = bucket === 0;
  return {
    workspace_id: foreign ? DATABASE_SCOPE.foreignWorkspaceId : DATABASE_SCOPE.workspaceId,
    project_id: foreign ? DATABASE_SCOPE.foreignProjectId : bucket === 1 ? DATABASE_SCOPE.siblingProjectId : bucket === 2 ? null : DATABASE_SCOPE.projectId,
    scope: bucket === 2 ? "global" : "project"
  };
}

function fixtureRows() {
  const actors = Array.from({ length: DATABASE_FIXTURE.actors + 2 }, (_, index) => ({
    id: identity(index), workspace_id: index < DATABASE_FIXTURE.actors ? DATABASE_SCOPE.workspaceId : DATABASE_SCOPE.foreignWorkspaceId,
    surface: index % 2 ? "codex" : "cli", display_name: "Fixture actor " + index
  }));
  const receipts = Array.from({ length: DATABASE_FIXTURE.receipts }, (_, index) => ({
    id: "receipt-" + index, ...scopeFor(index), actor_id: identity(index % DATABASE_FIXTURE.actors),
    tool_name: "fixture.read." + index % 4, status: "executed", receipt_hash: digest("receipt-" + index),
    input_hash: digest("input-" + index), started_at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()
  }));
  const approvals = Array.from({ length: DATABASE_FIXTURE.approvals }, (_, index) => ({
    id: "approval-" + index, ...scopeFor(index), actor_id: identity(index % DATABASE_FIXTURE.actors),
    tool_name: "fixture.write." + index % 3, risk: "write", status: index % 5 ? "pending" : "approved",
    reason: "r".repeat(DATABASE_FIXTURE.reasonBytes) + " ölçüm", decision_note: null,
    requested_at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()
  }));
  return { actors, receipts, approvals };
}

async function seed(db: FixtureEngine): Promise<void> {
  await db.exec(`
    CREATE TABLE agent_identities (id text PRIMARY KEY, workspace_id uuid NOT NULL, surface text, display_name text);
    CREATE TABLE approval_requests (id text PRIMARY KEY, workspace_id uuid NOT NULL, project_id uuid, scope text,
      actor_id text, tool_name text, risk text, status text, reason text, decision_note text, requested_at timestamptz);
    CREATE TABLE tool_call_receipts (id text PRIMARY KEY, workspace_id uuid NOT NULL, project_id uuid, scope text,
      actor_id text, tool_name text, status text, receipt_hash text, input_hash text, started_at timestamptz);
    CREATE INDEX fixture_approvals_scope ON approval_requests(workspace_id, status, requested_at DESC);
    CREATE INDEX fixture_receipts_scope ON tool_call_receipts(workspace_id, started_at DESC);
  `);
  const rows = fixtureRows();
  for (const [table, records] of [
    ["agent_identities", rows.actors], ["approval_requests", rows.approvals], ["tool_call_receipts", rows.receipts]
  ] as const) {
    await db.query('INSERT INTO "' + table + '" SELECT * FROM json_populate_recordset(NULL::"' + table + '", $1::json)', [JSON.stringify(records)]);
  }
}

/** Counts expected fixture output independently of the SQL/DAO query implementation. */
export function databaseFixtureExpectations(projectId?: string) {
  const rows = fixtureRows();
  const visible = (row: { workspace_id: string; project_id: string | null; scope: string }) =>
    row.workspace_id === DATABASE_SCOPE.workspaceId && (!projectId || row.scope === "global" || row.project_id === projectId);
  const receipts = rows.receipts.filter(visible).reverse();
  const approvals = rows.approvals.filter(row => visible(row) && row.status === "pending").reverse();
  const actorRows = rows.actors.filter(row => row.workspace_id === DATABASE_SCOPE.workspaceId)
    .map(row => ({ id: row.id, surface: row.surface, displayName: row.display_name }));
  const surfaces = new Map(actorRows.map(row => [row.id, row.surface]));
  return {
    actors: actorRows.length, actorRows,
    actorInputRows: rows.actors.filter(row => row.workspace_id === DATABASE_SCOPE.workspaceId)
      .map(({ id, surface, display_name }) => ({ id, surface, display_name })),
    receiptTotal: receipts.length, receiptIds: receipts.slice(0, 4).map(row => row.id),
    pendingTotal: approvals.length, approvalIds: approvals.slice(0, 3).map(row => row.id),
    receiptInputRows: receipts.slice(0, 4).map(({ id, actor_id, tool_name, scope, status, receipt_hash }) =>
      ({ id, actor_id, tool_name, scope, status, receipt_hash })),
    approvalInputRows: approvals.slice(0, 3).map(({ id, workspace_id, project_id, actor_id, tool_name, risk, status, reason, decision_note }) =>
      ({ id, workspace_id, project_id, actor_id, tool_name, risk, status, reason, decision_note })),
    receiptRows: receipts.slice(0, 4).map(row => ({ id: row.id, actorId: row.actor_id, actorSurface: surfaces.get(row.actor_id),
      toolName: row.tool_name, scope: row.scope, status: row.status, hash: row.receipt_hash.slice(0, 4) + "." + row.receipt_hash.slice(-4) })),
    approvalRows: approvals.slice(0, 3).map(row => ({ id: row.id, workspaceId: row.workspace_id, projectId: row.project_id ?? undefined,
      agentId: row.actor_id, agentSurface: surfaces.get(row.actor_id), toolName: row.tool_name, riskLevel: row.risk,
      status: row.status, details: row.reason }))
  };
}

export interface ExecutedDatabaseFixture {
  client: SupabaseClient;
  engineVersion: string;
  measure<T>(path: string, run: (client: SupabaseClient) => Promise<T>): Promise<{ result: T; observation: DatabasePathObservation }>;
  close(): Promise<void>;
}

export async function createExecutedDatabaseFixture(): Promise<ExecutedDatabaseFixture> {
  const [{ PGlite }, { createClient }] = await Promise.all([
    import("@electric-sql/pglite"), import("@supabase/supabase-js")
  ]);
  const db: FixtureEngine = await PGlite.create();
  try {
    await seed(db);
    const engineVersion = String((await db.query("SELECT version() AS version")).rows[0]?.version ?? "unknown");
    const current = new AsyncLocalStorage<Trace>();
    // PGlite is one connection. Explicit serialization exposes queue time separately
    // from db.query time; requested fanout cannot masquerade as parallel PostgreSQL.
    let queue: Promise<unknown> = Promise.resolve();
    const execute = async (request: Request, trace: Trace): Promise<Response> => {
      const start = performance.now();
      const query = compile(request);
      if (++trace.requests > 64) throw new Error("Database fixture request budget exceeded");
      trace.requested++;
      trace.peakRequestedConcurrency = Math.max(trace.peakRequestedConcurrency, trace.requested);
      const waiting = performance.now();
      const submitted = queue.then(async () => {
        const entered = performance.now();
        const queueMs = entered - waiting;
        trace.engine++;
        trace.peakEngineConcurrency = Math.max(trace.peakEngineConcurrency, trace.engine);
        trace.sqlExecutions++;
        try {
          const result = await db.query<{ body?: unknown[]; total: string | number | null }>(query.sql, query.params);
          const sqlEnded = performance.now();
          const sqlMs = sqlEnded - entered;
          const body = query.method === "HEAD" ? undefined : result.rows[0]?.body;
          if (query.method === "GET" && !Array.isArray(body)) throw new Error("PostgreSQL fixture returned no row array");
          const text = body === undefined ? null : JSON.stringify(body);
          const rows = body?.length ?? 0;
          const jsonBytes = text === null ? 0 : Buffer.byteLength(text);
          if (jsonBytes > 128 * 1024) throw new Error("Database fixture response capture budget exceeded");
          const headers: Record<string, string> = { "content-type": "application/json" };
          if (query.counted) {
            const total = Number(result.rows[0]?.total);
            if (!Number.isSafeInteger(total) || total < 0) throw new Error("PostgreSQL fixture returned an invalid exact count");
            headers["content-range"] = (rows ? "0-" + (rows - 1) : "*") + "/" + total;
          }
          trace.returnedRows += rows;
          trace.jsonBytes += jsonBytes;
          trace.sqlMs += sqlMs;
          trace.queueMs += queueMs;
          const response = new Response(text, { status: 200, headers });
          const completed = performance.now();
          trace.queries.push({
            target: query.table, method: query.method, sqlDigest: digest(query.sql), rows, jsonBytes,
            responseBody: text, contentRange: response.headers.get("content-range"),
            requestStartMs: start - trace.startedAt, requestEndMs: completed - trace.startedAt,
            queuedAtMs: waiting - trace.startedAt, sqlStartMs: entered - trace.startedAt, sqlEndMs: sqlEnded - trace.startedAt,
            wallMs: completed - start, sqlMs, queueMs
          });
          return response;
        } finally { trace.engine--; }
      });
      queue = submitted.catch(() => undefined);
      try { return await submitted; }
      finally { trace.requested--; }
    };
    const client = createClient("http://fixture.invalid", "fixture-only", {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: {
        fetch: (input, init) => {
          const trace = current.getStore();
          if (!trace) return Promise.reject(new Error("Database request occurred outside an attributed fixture path"));
          const pending = execute(new Request(input, init), trace);
          trace.pending.add(pending);
          void pending.then(() => trace.pending.delete(pending), error => { trace.failures.push(error); trace.pending.delete(pending); });
          return pending;
        }
      }
    });
    // This closed local transport cannot recover from a rejected shape, SQL error or
    // budget violation. Disable the SDK's network backoff without changing real
    // request construction, fetch attribution or successful PostgreSQL execution.
    const database = client.schema("public");
    database.retry = false;
    client.from = database.from.bind(database);
    client.rpc = database.rpc.bind(database);
    let closed = false;
    return {
      client, engineVersion,
      measure: async (path, run) => {
        if (closed || !path) throw new Error("Database fixture is closed or lacks a path identity");
        const start = performance.now();
        const trace: Trace = {
          startedAt: start,
          path, requests: 0, sqlExecutions: 0, returnedRows: 0, jsonBytes: 0,
          peakRequestedConcurrency: 0, peakEngineConcurrency: 0, wallMs: 0, sqlMs: 0, queueMs: 0, queries: [],
          requested: 0, engine: 0, pending: new Set(), failures: []
        };
        let result;
        let failure;
        try { result = await current.run(trace, () => run(client)); }
        catch (error) { failure = error; }
        while (trace.pending.size) await Promise.allSettled([...trace.pending]);
        trace.wallMs = performance.now() - start;
        // Supabase converts fetch rejections into an error response, and the real
        // readers wrap its message. Recover only that linked unsupported cause;
        // unrelated reader errors and genuine transport/SQL errors still fail.
        const executionFailure = trace.failures.find(error => !(error instanceof UnsupportedDatabaseFixtureQuery));
        if (executionFailure) throw executionFailure;
        const unsupported = trace.failures.find(error => error instanceof UnsupportedDatabaseFixtureQuery);
        if (unsupported && (!failure || failure === unsupported || failure instanceof Error &&
            failure.message.endsWith(`: ${unsupported.name}: ${unsupported.message}`))) throw unsupported;
        if (failure || trace.failures.length) throw failure ?? trace.failures[0];
        if (trace.sqlExecutions === 0) throw new Error("The path completed without executing a database query");
        const { pending, failures, requested, engine, startedAt, ...observation } = trace;
        void pending; void failures; void requested; void engine; void startedAt;
        return { result: result!, observation };
      },
      close: async () => {
        if (closed) return;
        closed = true;
        await queue;
        await db.close();
      }
    };
  } catch (error) {
    await db.close();
    throw error;
  }
}
