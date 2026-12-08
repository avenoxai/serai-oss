import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { createReceipt, hashReceipt } from "../src/receipt.js";
import { SUPABASE_IMPORT_DOMAINS } from "../src/supabase/import-domains.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import { importSupabaseToSqlite, SupabaseReadOnlyImportSource, verifySupabaseSqliteImport, type ReadOnlyHubImportSource } from "../src/store/supabase-sqlite-import.js";

const directories: string[] = [];
afterEach(() => { vi.useRealTimers(); directories.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })); });
function destination() { const dir = mkdtempSync(join(tmpdir(), "serai-large-import-")); directories.push(dir); return join(dir, "hub.sqlite"); }
const key = ["sk", "FAKE_TEST_TOKEN_xxxx"].join("-");

type ColumnType = "text" | "uuid" | "integer" | "boolean";
function castFilterValue(value: string, type: ColumnType): string | number | boolean {
  // Scalar filters preserve the entire value after the operator, including quotes.
  // UUID/integer input casts therefore reject JSON-style quoted scalar values.
  if (type === "uuid" && !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value)) throw new Error("invalid UUID filter");
  if (type === "integer") { if (!/^-?\d+$/.test(value)) throw new Error("invalid integer filter"); return Number(value); }
  if (type === "boolean") { if (!["true", "false"].includes(value)) throw new Error("invalid boolean filter"); return value === "true"; }
  return value;
}
function postgrestFilters(query: URLSearchParams, columns: Record<string, ColumnType>): (row: DbRecord) => boolean {
  const filters: ((row: DbRecord) => boolean)[] = [];
  const comparison = (column: string, operator: string, value: string) => {
    if (!columns[column] || !["gt", "eq"].includes(operator)) throw new Error("invalid comparison");
    const after = castFilterValue(value, columns[column]);
    return (row: DbRecord) => operator === "eq" ? row[column] === after : (row[column] as typeof after) > after;
  };
  for (const [column, filter] of query) {
    if (["select", "order", "offset", "limit"].includes(column)) continue;
    if (column !== "or") {
      const operatorEnd = filter.indexOf(".");
      filters.push(comparison(column, filter.slice(0, operatorEnd), filter.slice(operatorEnd + 1))); continue;
    }
    // Logical expressions have their own grammar: commas/parentheses delimit
    // terms, and quoted values consume escaped quotes/backslashes, not JSON.
    let index = 0;
    const group = (mode: "and" | "or"): ((row: DbRecord) => boolean) => {
      if (filter[index++] !== "(") throw new Error("missing group start");
      const terms: ((row: DbRecord) => boolean)[] = [];
      while (true) {
        if (filter.startsWith("and(", index)) { index += 3; terms.push(group("and")); }
        else if (filter.startsWith("or(", index)) { index += 2; terms.push(group("or")); }
        else {
          const token = filter.slice(index).match(/^([a-z][a-z0-9_]*)\.(gt|eq)\./);
          if (!token) throw new Error("malformed logical comparison"); index += token[0].length;
          let value = "";
          if (filter[index] === '"') {
            index++; let closed = false;
            while (index < filter.length) {
              const char = filter[index++]!;
              if (char === '"') { closed = true; break; }
              if (char === "\\") { if (index === filter.length) throw new Error("unterminated escape"); value += filter[index++]!; }
              else value += char;
            }
            if (!closed) throw new Error("unterminated quoted value");
          } else {
            while (index < filter.length && ![",", ")"].includes(filter[index]!)) value += filter[index++]!;
            if (!value || value.includes('"')) throw new Error("malformed unquoted value");
          }
          terms.push(comparison(token[1]!, token[2]!, value));
        }
        const delimiter = filter[index++];
        if (delimiter === ")") break;
        if (delimiter !== ",") throw new Error("missing group delimiter");
      }
      return (row) => mode === "and" ? terms.every((term) => term(row)) : terms.some((term) => term(row));
    };
    filters.push(group("or"));
    if (index !== filter.length) throw new Error("trailing logical input");
  }
  return (row) => filters.every((filter) => filter(row));
}

/** Fake HTTP server semantics; the destination and import verification use real SQLite. */
function largeHub() {
  const tables: Record<string, DbRecord[]> = Object.fromEntries([...Object.values(SUPABASE_IMPORT_DOMAINS).map((domain) => domain.table), "checkpoint_items", "bench_traces", "bench_experiment_events"].map((name) => [name, []]));
  tables.large_archive = Array.from({ length: 1_205 }, (_, id) => ({ id, payload: `row-${id}` }));
  const columns: Record<string, Record<string, ColumnType>> = Object.fromEntries(Object.keys(tables).map((name) => [name, { id: name === "acp_capability_snapshots" ? "uuid" : name === "large_archive" ? "integer" : "text" }]));
  const calls: { relation: string; query: URLSearchParams; prefer: string | null; method: string; redirect: string }[] = [];
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input)); const relation = url.pathname.split("/").at(-1)!;
    const query = url.searchParams; const prefer = new Headers(init?.headers).get("Prefer");
    calls.push({ relation, query, prefer, method: init!.method!, redirect: init!.redirect! });
    if (!relation) return Response.json({ paths: Object.fromEntries(Object.keys(tables).map((name) => [`/${name}`, {}])), definitions: Object.fromEntries(Object.keys(tables).map((name) => [name, { properties: Object.fromEntries(Object.entries(columns[name] ?? { id: "text" }).map(([column, type]) => [column, { type: type === "uuid" ? "string" : type, format: type, description: "Primary Key <pk/>" }])) }])) });
    // Model a large PostgREST source: exact counts and deep offsets time out.
    if (prefer?.includes("count=exact") || Number(query.get("offset")) >= 100 || (relation === "large_archive" && tables[relation]!.length > 100 && Number(query.get("limit")) > 100)) return Response.json({ code: "57014", message: "canceling statement due to statement timeout" }, { status: 500 });
    let rows = tables[relation]!;
    try { rows = rows.filter(postgrestFilters(query, columns[relation] ?? { id: "text" })); }
    catch { return Response.json({ code: "PGRST100", message: "malformed filter or invalid column input" }, { status: 400 }); }
    const offset = Number(query.get("offset") ?? 0); const limit = Math.min(Number(query.get("limit")), 37);
    const page = rows.slice(offset, offset + limit);
    return Response.json(page, { headers: { "Content-Range": page.length ? `${offset}-${offset + page.length - 1}/${rows.length}` : `*/${rows.length}` } });
  };
  return { tables, columns, calls, request };
}

it("completes two capped large-hub walks without exact counts or deep offsets", async () => {
  vi.useFakeTimers();
  const fixture = largeHub(); const path = destination(); const progress: string[] = [];
  const onProgress = (message: string) => { progress.push(message); };
  const pending = importSupabaseToSqlite(new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, fixture.request, { onProgress }), path, { onProgress });
  const assertion = expect(pending).resolves.toMatchObject({ status: "imported", tables: { large_archive: { count: 1_205 } } });
  await Promise.all([vi.runAllTimersAsync(), assertion]);
  expect(existsSync(path)).toBe(true);
  expect(fixture.calls.every((call) => call.method === "GET" && call.redirect === "error" && !call.prefer?.includes("count=exact") && !call.query.has("offset"))).toBe(true);
  const pages = fixture.calls.filter((call) => call.relation === "large_archive");
  expect(pages.filter((call) => call.query.get("id") === "gt.1183")).toHaveLength(2);
  expect(pages.some((call) => call.query.get("id") === "gt.1204")).toBe(false);
  expect(pages.some((call) => Number(call.query.get("limit")) <= 100)).toBe(true);
  expect(pages.filter((call) => Number(call.query.get("limit")) > 100)).toHaveLength(3);
  expect(progress).toContain("pass=1 relation=large_archive complete rows=1205");
  expect(progress).toContain("pass=2 relation=large_archive complete rows=1205");
  expect(progress).toContain("phase=verify-local receipt-chains=required");
  expect(progress.some((line) => /backoffMs=\d+/.test(line))).toBe(true);
  expect(progress.join("\n")).not.toContain(key);
});

it.each([
  { type: "uuid" as const, ids: ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000003"] },
  { type: "text" as const, ids: ["run-001", "run-002", "run-003"] },
  { type: "text" as const, ids: ["00", 'a,b.foo:("quoted")\\?+%&=雪\n\t', "zz"] }
])("walks $type scalar keys using PostgREST values rather than JSON literals", async ({ type, ids }) => {
  const fixture = largeHub(); fixture.columns.large_archive = { id: type };
  fixture.tables.large_archive = ids.map((id) => ({ id }));
  const reader = new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, fixture.request);
  const table = { name: "large_archive", order: ["id"], keyset: true as const };
  const first = await reader.page(table, 0, 2);
  expect(first.rows.map((row) => row.id)).toEqual(ids.slice(0, 2));
  const second = await reader.page(table, 2, 2, [ids[1]!]);
  expect(second.rows.map((row) => row.id)).toEqual(ids.slice(2));
  const query = fixture.calls.at(-1)!.query;
  expect(query.get("id")).toBe(`gt.${ids[1]}`);
  expect(query.has("offset")).toBe(false);
  if (ids[1]!.includes(",")) expect(query.toString()).toContain("%2C");
  // Verify the fixture's scalar grammar independently with the installed client.
  const client = createClient("http://127.0.0.1:1", key, { global: { fetch: fixture.request }, auth: { persistSession: false, autoRefreshToken: false } });
  const reference = await client.from("large_archive").select("*").gt("id", ids[1]!).order("id").limit(2);
  expect(reference.status).toBe(200);
  expect(reference.data).toEqual(second.rows);
  expect(fixture.calls.at(-1)!.query.get("id")).toBe(query.get("id"));
});

it.each([
  "id=gt.%2200000000-0000-4000-8000-000000000001%22",
  "or=(id.gt.%22unterminated)",
  "or=(id.gt.00000000-0000-4000-8000-000000000001),garbage",
  "or=(id.gt.00000000-0000-4000-8000-000000000001,and(id.eq.00000000-0000-4000-8000-000000000001,id.gt.%22bad%22))"
])("the PostgREST fixture returns HTTP 400 for malformed filters: %s", async (filter) => {
  const fixture = largeHub();
  const response = await fixture.request(`http://127.0.0.1:1/rest/v1/acp_capability_snapshots?limit=500&${filter}`, { method: "GET", redirect: "error" });
  expect(response.status).toBe(400);
});

it("stops after the five-row ACP UUID page in each stable pass", async () => {
  const fixture = largeHub(); fixture.tables.large_archive = [];
  fixture.tables.acp_capability_snapshots = Array.from({ length: 5 }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`, workspace_id: "ws-fixture", owner_id: "owner-fixture", scope: "global", actor_id: "actor-fixture", surface: "codex", descriptor_hash: "fixture", descriptor: {}, created_at: "2026-10-09T00:00:00Z"
  }));
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/acp_capability_snapshots")) {
      if (url.searchParams.has("id")) throw new Error("terminal ACP page must not be followed by a cursor request");
      await fixture.request(input, init);
      return Response.json(fixture.tables.acp_capability_snapshots, { headers: { "Content-Range": "0-4/*" } });
    }
    return fixture.request(input, init);
  };
  const result = await importSupabaseToSqlite(new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, request), destination());
  expect(result.tables.acp_capability_snapshots?.count).toBe(5);
  expect(result.domains.acpCapabilitySnapshots?.count).toBe(5);
  expect(fixture.calls.filter((call) => call.relation === "acp_capability_snapshots")).toHaveLength(2);
});

it("continues through full timeout-reduced pages and stops on the final short page", async () => {
  vi.useFakeTimers(); const fixture = largeHub(); const cursors: (string | null)[] = []; const limits: number[] = [];
  const rows = Array.from({ length: 501 }, (_, id) => ({ id }));
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith("/large_archive")) return fixture.request(input, init);
    const limit = Number(url.searchParams.get("limit")); limits.push(limit); cursors.push(url.searchParams.get("id"));
    if (limit > 250) return Response.json({ code: "57014" }, { status: 500 });
    const page = rows.filter(postgrestFilters(url.searchParams, { id: "integer" })).slice(0, limit);
    return Response.json(page, { headers: { "Content-Range": page.length ? `0-${page.length - 1}/*` : "*/*" } });
  };
  const pending = importSupabaseToSqlite(new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, request), destination());
  await Promise.all([vi.runAllTimersAsync(), expect(pending).resolves.toMatchObject({ tables: { large_archive: { count: 501 } } })]);
  expect(limits).toEqual([500, 250, 250, 313, 156, 156, 156, 195]);
  expect(cursors).toEqual([null, null, "gt.249", "gt.499", "gt.499", null, "gt.155", "gt.311"]);
});

it("refuses terminal-page evidence that contradicts a declared complete count", async () => {
  const fixture = largeHub(); const path = destination();
  const reader = new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, fixture.request);
  const source: ReadOnlyHubImportSource = {
    inventory: () => reader.inventory(),
    page: async (table, offset, limit, after) => table.name === "large_archive" ? { rows: [{ id: offset }], count: 2, hasMore: false } : reader.page(table, offset, limit, after)
  };
  await expect(importSupabaseToSqlite(source, path)).rejects.toThrow(/pass=1 relation=large_archive.*incomplete page before its declared count/);
  expect(existsSync(path)).toBe(false);
});

it("reports the failing relation and request shape after bounded 5xx retries", async () => {
  vi.useFakeTimers(); const fixture = largeHub(); const path = destination(); let attempts = 0;
  const request: typeof fetch = async (input, init) => {
    if (new URL(String(input)).pathname.endsWith("/large_archive")) { attempts++; return Response.json({ code: "57014", message: `timeout ${key}` }, { status: 500 }); }
    return fixture.request(input, init);
  };
  const pending = importSupabaseToSqlite(new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, request), path);
  const failure = pending.catch((error: Error) => error.message);
  const assertion = expect(pending).rejects.toThrow(/relation=large_archive.*request=page.*pagination=keyset.*offset=none.*limit=\d+.*HTTP 500.*attempts=8/);
  await Promise.all([vi.runAllTimersAsync(), assertion]);
  expect(attempts).toBe(8); expect(existsSync(path)).toBe(false); expect(readdirSync(join(path, ".."))).toEqual(["hub.sqlite.import-staging.sqlite"]);
  expect(await failure).not.toContain(key);
});

it("backs off transient 503 responses without reducing healthy page sizes", async () => {
  vi.useFakeTimers(); let attempts = 0; const sizes: string[] = []; const progress: string[] = [];
  const request: typeof fetch = async (input) => {
    attempts++; sizes.push(new URL(String(input)).searchParams.get("limit")!);
    return attempts < 3 ? new Response(null, { status: 503 }) : Response.json([]);
  };
  const pending = new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, request, { onProgress: (line) => { progress.push(line); } }).page({ name: "large_archive", order: ["id"], keyset: true }, 0, 500);
  await Promise.all([vi.runAllTimersAsync(), expect(pending).resolves.toEqual({ rows: [], hasMore: false })]);
  expect(attempts).toBe(3); expect(sizes).toEqual(["500", "500", "500"]);
  const delays = progress.filter((line) => line.startsWith("retry")).map((line) => Number(line.match(/backoffMs=(\d+)/)![1]));
  expect(delays).toHaveLength(2); expect(delays[0]).toBeGreaterThanOrEqual(3750); expect(delays[0]).toBeLessThanOrEqual(6250);
  expect(delays[1]).toBeGreaterThanOrEqual(7500); expect(delays[1]).toBeLessThanOrEqual(12500);
});

it("retries transport timeouts with smaller pages and sanitizes transport errors", async () => {
  vi.useFakeTimers(); let attempts = 0; const sizes: string[] = [];
  const request: typeof fetch = async (input) => {
    attempts++; sizes.push(new URL(String(input)).searchParams.get("limit")!);
    if (attempts === 1) throw new DOMException(`timeout ${key}`, "TimeoutError");
    return Response.json([]);
  };
  const pending = new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, request).page({ name: "large_archive", order: ["id"], keyset: true }, 0, 500);
  await Promise.all([vi.runAllTimersAsync(), expect(pending).resolves.toEqual({ rows: [], hasMore: false })]);
  expect(sizes).toEqual(["500", "250"]);
});

it.each([401, 403, 404, 416])("does not retry HTTP %s and includes the offset request shape", async (status) => {
  let calls = 0;
  const request: typeof fetch = async () => { calls++; return Response.json({ message: key }, { status }); };
  const pending = new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, request).page({ name: "id_view", order: ["id"] }, 1400, 500);
  await expect(pending).rejects.toThrow(new RegExp(`relation=id_view.*count=none pagination=offset offset=1400 limit=500.*HTTP ${status}.*attempts=1`));
  expect(calls).toBe(1);
});

it("reports inventory failures with the same bounded retry budget", async () => {
  vi.useFakeTimers(); let calls = 0;
  const request: typeof fetch = async () => { calls++; return new Response(null, { status: 502 }); };
  const pending = new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, request).inventory();
  await Promise.all([vi.runAllTimersAsync(), expect(pending).rejects.toThrow(/relation=inventory request=inventory.*HTTP 502.*attempts=8/)]);
  expect(calls).toBe(8);
});

it("spends minutes in bounded, jittered backoff on persistent transport failures", async () => {
  vi.useFakeTimers(); let calls = 0; const lines: string[] = [];
  const request: typeof fetch = async () => { calls++; throw new TypeError(`transport ${key}`); };
  const pending = new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, request, { onProgress: (line) => lines.push(line) }).inventory();
  await Promise.all([vi.runAllTimersAsync(), expect(pending).rejects.toThrow(/transport failure.*attempts=8/)]);
  expect(calls).toBe(8);
  const delays = lines.filter((line) => line.startsWith("retry")).map((line) => Number(line.match(/backoffMs=(\d+)/)![1]));
  expect(delays).toHaveLength(7);
  delays.forEach((delay, index) => {
    const base = Math.min(60_000, 5_000 * 2 ** index);
    expect(delay).toBeGreaterThanOrEqual(base * 0.75); expect(delay).toBeLessThanOrEqual(base * 1.25);
  });
  expect(delays.reduce((sum, delay) => sum + delay, 0)).toBeGreaterThanOrEqual(191_250);
  expect(delays.reduce((sum, delay) => sum + delay, 0)).toBeLessThanOrEqual(318_750);
  expect(lines.join("\n")).not.toContain(key);
});

it("retries body-stream transport failure before accepting a page", async () => {
  vi.useFakeTimers(); let calls = 0;
  const request: typeof fetch = async () => {
    if (++calls === 1) return new Response(new ReadableStream({ start(controller) { controller.error(new TypeError(`stream ${key}`)); } }));
    return Response.json([{ id: "a" }]);
  };
  const pending = new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, request).page({ name: "archive", order: ["id"], keyset: true }, 0, 1000);
  await Promise.all([vi.runAllTimersAsync(), expect(pending).resolves.toEqual({ rows: [{ id: "a" }], hasMore: false })]);
  expect(calls).toBe(2);
});

it.each([0, 4000])("adapts page sizes from measured %s ms responses within the source cap", async (latency) => {
  vi.useFakeTimers(); const limits: number[] = []; const lines: string[] = [];
  const request: typeof fetch = async (input) => {
    const limit = Number(new URL(String(input)).searchParams.get("limit")); limits.push(limit);
    if (latency) await new Promise<void>((resolve) => setTimeout(resolve, latency));
    return Response.json(Array.from({ length: limit }, (_, id) => ({ id })));
  };
  const reader = new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, request, { maxPageSize: 700, onProgress: (line) => lines.push(line) });
  for (let index = 0; index < 6; index++) {
    const pending = reader.page({ name: "archive", order: ["id"], keyset: true }, 0, 1000);
    await Promise.all([vi.runAllTimersAsync(), pending]);
  }
  expect(limits).toEqual(latency ? [500, 500, 500, 500, 500, 500] : [500, 500, 625, 625, 700, 700]);
  if (latency) expect(lines.some((line) => line.includes("latencyMs=4000 rowsPerSecond=125.00"))).toBe(true);
});

it("detects same-count mutation and row additions between count-free passes", async () => {
  for (const mutation of ["content", "insert", "delete"] as const) {
    const fixture = largeHub(); fixture.tables.large_archive = [{ id: 0, payload: "original" }]; const path = destination(); let inventories = 0;
    const request: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/rest/v1/") && ++inventories === 2) {
        if (mutation === "content") fixture.tables.large_archive![0]!.payload = "changed";
        if (mutation === "insert") fixture.tables.large_archive!.push({ id: 1, payload: "new" });
        if (mutation === "delete") fixture.tables.large_archive = [];
      }
      return fixture.request(input, init);
    };
    await expect(importSupabaseToSqlite(new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, request), path)).rejects.toThrow(/pass=2 relation=large_archive.*source changed between passes/);
    expect(existsSync(path)).toBe(false); expect(readdirSync(join(path, ".."))).toEqual(["hub.sqlite.import-staging.sqlite"]);
  }
});

it("refuses a repeated cursor rather than looping or publishing a truncated archive", async () => {
  const fixture = largeHub(); const path = destination(); let calls = 0;
  const request: typeof fetch = async (input, init) => {
    if (new URL(String(input)).pathname.endsWith("/large_archive")) { calls++; return Response.json(Array.from({ length: 500 }, (_, id) => ({ id }))); }
    return fixture.request(input, init);
  };
  await expect(importSupabaseToSqlite(new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, request), path)).rejects.toThrow(/did not advance its keyset cursor/);
  expect(calls).toBe(2); expect(existsSync(path)).toBe(false);
});

it("refuses nonempty keyless relations and unsafe numeric primary keys", async () => {
  for (const unsupported of ["keyless", "unsafe"] as const) {
    const fixture = largeHub(); const path = destination();
    const request: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/rest/v1/")) {
        const response = await fixture.request(input, init); const inventory = await response.json();
        if (unsupported === "keyless") inventory.definitions.large_archive.properties = {};
        return Response.json(inventory);
      }
      if (new URL(String(input)).pathname.endsWith("/large_archive")) return Response.json([{ id: Number.MAX_SAFE_INTEGER + 1 }]);
      return fixture.request(input, init);
    };
    await expect(importSupabaseToSqlite(new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, request), path)).rejects.toThrow(unsupported === "keyless" ? /no deterministic key/ : /unsafe pagination key/);
    expect(existsSync(path)).toBe(false);
  }
});

it("quotes reserved cursor characters and builds a lexicographic composite filter", async () => {
  const queries: URLSearchParams[] = [];
  const request: typeof fetch = async (input) => { queries.push(new URL(String(input)).searchParams); return Response.json([]); };
  const reader = new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, request);
  const reserved = 'a,b).or=(id.gt.0),"\\';
  await reader.page({ name: "text_keys", order: ["id"], keyset: true }, 500, 500, [reserved]);
  expect(queries[0]!.get("id")).toBe(`gt.${reserved}`);
  await reader.page({ name: "composite_keys", order: ["workspace_id", "sequence", "id"], keyset: true }, 1000, 500, [reserved, 7, "last"]);
  expect(queries[1]!.get("order")).toBe("workspace_id.asc,sequence.asc,id.asc");
  expect(queries[1]!.get("or")).toBe(`(workspace_id.gt.${JSON.stringify(reserved)},and(workspace_id.eq.${JSON.stringify(reserved)},sequence.gt.7),and(workspace_id.eq.${JSON.stringify(reserved)},sequence.eq.7,id.gt.last))`);
  expect(queries.every((query) => !query.has("offset"))).toBe(true);
  // Control characters remain actual characters after URL decoding, rather than
  // becoming JSON's backslash-n/backslash-t escape sequences.
  await reader.page({ name: "text_keys", order: ["id"], keyset: true }, 1000, 500, ["line\n\tend"]);
  expect(queries[2]!.get("id")).toBe('gt.line\n\tend');
});

it("walks composite keys across capped pages with repeated leading key values", async () => {
  const fixture = largeHub(); fixture.tables.large_archive = [];
  fixture.tables.composite_keys = ["a", "b"].flatMap((group_id) => [1, 2, 3].map((sequence) => ({ group_id, sequence })));
  fixture.columns.composite_keys = { group_id: "text", sequence: "integer" };
  const path = destination(); const cursors: string[] = [];
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/rest/v1/")) {
      const inventory = await (await fixture.request(input, init)).json();
      inventory.definitions.composite_keys.properties = { group_id: { description: "<pk/>" }, sequence: { description: "<pk/>" } };
      return Response.json(inventory);
    }
    if (url.pathname.endsWith("/composite_keys")) {
      expect(url.searchParams.get("order")).toBe("group_id.asc,sequence.asc"); expect(url.searchParams.has("offset")).toBe(false);
      let rows = fixture.tables.composite_keys!; const filter = url.searchParams.get("or");
      if (filter) {
        cursors.push(filter);
        try { rows = rows.filter(postgrestFilters(url.searchParams, fixture.columns.composite_keys!)); }
        catch { return Response.json({ code: "PGRST100" }, { status: 400 }); }
      }
      return Response.json(rows.slice(0, 1), { headers: { "Content-Range": rows.length ? `0-0/${rows.length}` : "*/0" } });
    }
    return fixture.request(input, init);
  };
  const result = await importSupabaseToSqlite(new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, request), path);
  expect(result.tables.composite_keys?.count).toBe(6);
  expect(cursors.filter((cursor) => cursor === '(group_id.gt.b,and(group_id.eq.b,sequence.gt.2))')).toHaveLength(2);
  expect(cursors).toHaveLength(10);
});

it.each(["", 'a,b.:()"\\', "line\n\tend", "00000000-0000-4000-8000-000000000001"])("round-trips composite filter values through the logical grammar: %j", async (group_id) => {
  const fixture = largeHub(); fixture.tables.large_archive = [];
  const groupType = group_id.startsWith("00000000-") ? "uuid" : "text";
  fixture.columns.composite_keys = { group_id: groupType, sequence: "integer" };
  fixture.tables.composite_keys = [1, 2, 3].map((sequence) => ({ group_id, sequence }));
  const reader = new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, fixture.request);
  const table = { name: "composite_keys", order: ["group_id", "sequence"], keyset: true as const };
  const first = await reader.page(table, 0, 2);
  expect(first.rows).toEqual(fixture.tables.composite_keys.slice(0, 2));
  const second = await reader.page(table, 2, 2, [group_id, 2]);
  expect(second.rows).toEqual([{ group_id, sequence: 3 }]);
  expect(second.hasMore).toBe(false);
});

it("verifies receipt chains after keyset capture in primary-key order rather than chain order", async () => {
  const fixture = largeHub(); fixture.tables.large_archive = []; let prior: string | undefined;
  fixture.tables.tool_call_receipts = Array.from({ length: 3 }, (_, index) => {
    const receipt = createReceipt({ id: `receipt-${3 - index}`, workspaceId: "ws-fixture", actorId: "actor-fixture", toolName: "fixture.read", riskLevel: "read", status: "executed", input: { index } });
    receipt.startedAt = "2026-10-09T00:00:00.000Z"; receipt.sequence = index + 1; receipt.previousReceiptHash = prior;
    const { receiptHash: _hash, ...hashable } = receipt; receipt.receiptHash = hashReceipt(hashable); prior = receipt.receiptHash;
    return { id: receipt.id, workspace_id: receipt.workspaceId, actor_id: receipt.actorId, tool_name: receipt.toolName, risk: receipt.riskLevel, status: receipt.status, input_hash: receipt.inputHash, request_hash: receipt.requestHash, sequence: receipt.sequence, previous_receipt_hash: receipt.previousReceiptHash, receipt_hash: receipt.receiptHash, started_at: "2026-10-09T00:00:00+00:00", metadata: {} };
  }).sort((a, b) => a.id.localeCompare(b.id));
  const request: typeof fetch = async (input, init) => {
    const response = await fixture.request(input, init);
    if (new URL(String(input)).pathname.endsWith("/tool_call_receipts")) {
      const rows = await response.json() as DbRecord[];
      const query = new URL(String(input)).searchParams;
      const remaining = fixture.tables.tool_call_receipts!.filter(postgrestFilters(query, { id: "text" }));
      return Response.json(rows.slice(0, 1), { headers: { "Content-Range": rows.length ? `0-0/${remaining.length}` : "*/0" } });
    }
    return response;
  };
  const path = destination();
  const result = await importSupabaseToSqlite(new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, request), path);
  expect(result).toMatchObject({ receiptsVerified: 3, chainsVerified: 1, tables: { tool_call_receipts: { count: 3 } } });
  expect(Object.keys(result.domains).sort()).toEqual(Object.keys(SUPABASE_IMPORT_DOMAINS).sort());
  expect(verifySupabaseSqliteImport(path)).toMatchObject({ receiptsVerified: 3, currentReceiptsVerified: 3 });
});

it("requires two stable source walks on an existing destination and preserves it on refusal", async () => {
  const fixture = largeHub(); fixture.tables.large_archive = [{ id: 0, payload: "original" }]; const path = destination();
  await importSupabaseToSqlite(new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, fixture.request), path);
  let inventories = 0;
  const request: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/rest/v1/") && ++inventories === 2) fixture.tables.large_archive![0]!.payload = "changed";
    return fixture.request(input, init);
  };
  await expect(importSupabaseToSqlite(new SupabaseReadOnlyImportSource("http://127.0.0.1:1", key, request), path)).rejects.toThrow(/pass=2 relation=large_archive.*source changed between passes/);
  expect(inventories).toBe(2);
  expect(verifySupabaseSqliteImport(path).tables.large_archive).toMatchObject({ count: 1 });
});
