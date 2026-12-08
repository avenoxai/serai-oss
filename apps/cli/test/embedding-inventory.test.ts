import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadEmbeddingCache, writeEmbeddingCache } from "@serai/core";
import { embeddingMirrorMaxRowsFromEnv, makeEmbeddingRowFetcher, type EmbeddingAllRow } from "../src/embedding-inventory.js";
import { makeEmbeddingRowFetcher as syncFetcher, syncScopeEmbeddings } from "../src/embedding-sync.js";

type Response = { data: EmbeddingAllRow[] | null; error: { message: string } | null; count: number | null };
type Call = {
  columns: string;
  options?: { count: "exact" };
  filters: Array<[string, unknown, unknown?]>;
  orders: Array<[string, { ascending: boolean }]>;
  limit: number;
};
interface FakeQuery extends PromiseLike<Response> {
  eq(column: string, value: string): FakeQuery;
  is(column: string, value: null): FakeQuery;
  or(filter: string): FakeQuery;
  in(column: string, values: readonly string[]): FakeQuery;
  order(column: string, options: { ascending: boolean }): FakeQuery;
  limit(count: number): FakeQuery;
}
function clientFor(respond: (call: Call, index: number) => Response) {
  const calls: Call[] = [];
  return {
    calls,
    client: {
      from(table: string) {
        // The sync path probes `workspaces` first. This transport serves embedding_all only, so
        // that probe fails closed and every pass runs the full inventory these tests exercise.
        if (table !== "embedding_all") throw new Error(`fixture serves embedding_all only, not ${table}`);
        return {
          select(columns: string, options?: { count: "exact" }) {
            const call: Call = { columns, options, filters: [], orders: [], limit: 1000 };
            const query: FakeQuery = {
              eq(column, value) { call.filters.push(["eq", column, value]); return query; },
              is(column, value) { call.filters.push(["is", column, value]); return query; },
              or(filter) { call.filters.push(["or", filter]); return query; },
              in(column, values) { call.filters.push(["in", column, values]); return query; },
              order(column, options) { call.orders.push([column, options]); return query; },
              limit(count) { call.limit = count; return query; },
              then<T = Response, U = never>(
                resolve?: ((value: Response) => T | PromiseLike<T>) | null,
                reject?: ((reason: unknown) => U | PromiseLike<U>) | null
              ): Promise<T | U> {
                const index = calls.length;
                calls.push(call);
                return Promise.resolve().then(() => respond(call, index)).then(resolve, reject);
              }
            };
            return query;
          }
        };
      }
    }
  };
}

type TransportRow = EmbeddingAllRow & { workspace_id: string; project_id: string | null };
function row(index: number): TransportRow {
  return { id: `row_${String(index).padStart(5, "0")}`, source_kind: "memories",
    workspace_id: "ws_demo", project_id: "proj_demo", source_metadata: {
      embeddingInputHash: `hash_${index}`, embeddingProvider: "gemini", embeddingInputVersion: "test-v1"
    }, embedding: [0.25, 0.75] };
}
// Interpret filters, sort the current dataset, and apply a server ceiling independently of
// the requested limit. Unordered/no-limit queries also work, reproducing main's truncation.
function pageFor(call: Call, source: TransportRow[], serverCeiling = 1000): Response {
  let rows = [...source];
  for (const [op, column, value] of call.filters) {
    if (op === "eq") rows = rows.filter((item) => item[column as keyof TransportRow] === value);
    else if (op === "is") rows = rows.filter((item) => item[column as keyof TransportRow] === null);
    else if (op === "in") rows = rows.filter((item) => (value as string[]).includes(item.id));
    else if (op === "or" && String(column).startsWith("project_id")) {
      const raw = String(column).slice("project_id.is.null,project_id.eq.".length);
      const project: string = raw.startsWith('"') ? JSON.parse(raw) : raw;
      rows = rows.filter((item) => item.project_id === null || item.project_id === project);
    } else if (op === "or") {
      const match = /^source_kind\.gt\.("(?:[^"\\]|\\.)*"),and\(source_kind\.eq\.("(?:[^"\\]|\\.)*"),id\.gt\.("(?:[^"\\]|\\.)*")\)$/.exec(String(column));
      expect(match, `keyset filter: ${String(column)}`).not.toBeNull();
      const kind: string = JSON.parse(match![1]!);
      expect(JSON.parse(match![2]!)).toBe(kind);
      const id: string = JSON.parse(match![3]!);
      rows = rows.filter((item) => item.source_kind! > kind || (item.source_kind === kind && item.id > id));
    }
  }
  for (const [column, { ascending }] of [...call.orders].reverse()) {
    expect(ascending).toBe(true);
    rows.sort((a, b) => {
      const left = String(a[column as keyof TransportRow]);
      const right = String(b[column as keyof TransportRow]);
      return left < right ? -1 : left > right ? 1 : 0;
    });
  }
  return { data: rows.slice(0, Math.min(call.limit, serverCeiling)), count: call.options ? rows.length : null, error: null };
}
const scope = { workspaceId: "ws_demo", projectId: "proj_demo", withVectors: false };
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("complete embedding inventory transport", () => {
  it("crosses a smaller server ceiling with one keyset scan and no count", async () => {
    const rows = Array.from({ length: 1205 }, (_, index) => row(index));
    const fake = clientFor((call) => pageFor(call, rows, 73));
    expect(await makeEmbeddingRowFetcher(fake.client)(scope)).toEqual(rows);
    // Every capped 73-row page is short of the 1000 requested and none ends the scan: the only
    // EOF is the empty page after the 37-row tail. No page asks PostgREST for an exact count.
    expect(fake.calls).toHaveLength(Math.ceil(rows.length / 73) + 1);
    expect(fake.calls.every((call) => call.options === undefined)).toBe(true);
    for (const call of fake.calls) {
      expect(call.orders).toEqual([["source_kind", { ascending: true }], ["id", { ascending: true }]]);
      expect(call.filters).toContainEqual(["eq", "workspace_id", "ws_demo"]);
      expect(call.filters).toContainEqual(["or", 'project_id.is.null,project_id.eq."proj_demo"']);
      expect(call.limit).toBe(1000);
      expect(call.columns).toBe("id, source_kind, source_metadata");
    }
  });

  it("retains every persistent identity through concurrent inserts, deletes and metadata changes", async () => {
    const rows = Array.from({ length: 2500 }, (_, i) => row(i));
    const persistent = rows.slice(1);
    const fake = clientFor((call, index) => {
      if (index === 1) {
        rows.shift(); // deleting behind an offset cursor would skip a persistent row
        rows.push({ ...row(9999), id: "row_00000_inserted" });
        rows[1500]!.source_metadata = { ...rows[1500]!.source_metadata, revision: "updated" };
      }
      return pageFor(call, rows);
    });
    const actual = await makeEmbeddingRowFetcher(fake.client)(scope);
    expect(actual.map((item) => item.id)).toEqual([row(0).id, ...persistent.map((item) => item.id)]);
    expect(new Set(actual.map((item) => item.id)).size).toBe(2500);
    expect(fake.calls).toHaveLength(4);
  });

  it("keeps workspace-global and ID restrictions on every vector page", async () => {
    const rows = [row(1), row(2), row(3)].map((item) => ({ ...item, project_id: null }));
    const fake = clientFor((call) => pageFor(call, rows, 1));
    expect(await makeEmbeddingRowFetcher(fake.client)({ workspaceId: "ws_demo", ids: [row(1).id, row(2).id], withVectors: true })).toEqual(rows.slice(0, 2));
    expect(fake.calls).toHaveLength(3);
    for (const call of fake.calls) {
      expect(call.filters).toContainEqual(["is", "project_id", null]);
      expect(call.filters).toContainEqual(["in", "id", [row(1).id, row(2).id]]);
      expect(call.columns).toBe("id, source_kind, source_metadata, embedding");
      expect(call.options).toBeUndefined();
    }
  });

  it("quotes project and keyset values without rejecting legitimate punctuation", async () => {
    const projectId = 'proj.:/,("\\x)';
    const rows = [1, 2].map((i) => ({ ...row(i), project_id: projectId, source_kind: 'kind,"\\', id: `id,"\\${i}` }));
    const fake = clientFor((call) => pageFor(call, [...rows, row(3)], 1));
    expect(await makeEmbeddingRowFetcher(fake.client)({ ...scope, projectId })).toEqual(rows);
  });

  it("does not turn an empty missing set into an unrestricted SELECT", async () => {
    const fake = clientFor(() => { throw new Error("must not query"); });
    expect(await makeEmbeddingRowFetcher(fake.client)({ ...scope, ids: [], withVectors: true })).toEqual([]);
    expect(fake.calls).toHaveLength(0);
  });

  it("accepts an empty inventory in one request", async () => {
    const fake = clientFor(() => ({ data: [], count: 0, error: null }));
    expect(await makeEmbeddingRowFetcher(fake.client)(scope)).toEqual([]);
    expect(fake.calls).toHaveLength(1);
  });

  it("allows the same id in different union arms across pages", async () => {
    const rows = [row(1), { ...row(1), source_kind: "skills" }];
    const fake = clientFor((call) => pageFor(call, rows, 1));
    expect(await makeEmbeddingRowFetcher(fake.client)(scope)).toEqual(rows);
  });

  // A count is never requested, so whatever count a transport volunteers must not change the
  // result: completeness and the ceiling come from the rows the page loop actually read.
  it.each([
    ["missing", null], ["negative", -1], ["fractional", 1.5], ["over-ceiling", 100001], ["understated", 0]
  ] satisfies Array<[string, number | null]>)("ignores a %s count and returns the complete scan", async (_name, count) => {
    const rows = [row(1), row(2), row(3)];
    const fake = clientFor((call) => ({ ...pageFor(call, rows, 2), count }));
    expect(await makeEmbeddingRowFetcher(fake.client)(scope)).toEqual(rows);
    expect(fake.calls).toHaveLength(3);
    expect(fake.calls.every((call) => call.options === undefined)).toBe(true);
  });

  it("rejects a scope above the mirror ceiling from the rows it read, with scope and remedy", async () => {
    vi.stubEnv("SERAI_EMBEDDING_MIRROR_MAX_ROWS", "2");
    const rows = [row(1), row(2), row(3)];
    // The transport volunteers a count under the ceiling; the rows read still decide.
    const fake = clientFor((call) => ({ ...pageFor(call, rows), count: 1 }));
    const promise = makeEmbeddingRowFetcher(fake.client)(scope);
    await expect(promise).rejects.toThrow(/has 3 rows, above the 2 mirror ceiling; raise SERAI_EMBEDDING_MIRROR_MAX_ROWS or narrow the mirror scope/);
    await expect(promise).rejects.toThrow(/workspace "ws_demo", project "proj_demo"/);
    expect(fake.calls.every((call) => call.options === undefined)).toBe(true);
  });

  it.each([
    ["missing row array", { data: null, count: 0, error: null }, /no row array/],
    ["duplicate rows", { data: [row(1), row(1)], count: 2, error: null }, /repeated a row identity/],
    ["missing source kind", { data: [{ ...row(1), source_kind: undefined }], count: 1, error: null }, /invalid row identity/],
    ["query error", { data: null, count: null, error: { message: "test transport failure" } }, /select failed: test transport failure/]
  ] satisfies Array<[string, Response, RegExp]>)("rejects %s with scope and remedy", async (_name, response, message) => {
    const fake = clientFor(() => response);
    const promise = makeEmbeddingRowFetcher(fake.client)(scope);
    await expect(promise).rejects.toThrow(message);
    await expect(promise).rejects.toThrow(/workspace "ws_demo", project "proj_demo"/);
    await expect(promise).rejects.toThrow(/retry|raise/);
  });

  it("rejects a failing later page instead of returning a partial inventory", async () => {
    const fake = clientFor((call, index) => index === 1
      ? { data: null, count: null, error: { message: "later page failed" } }
      : pageFor(call, [row(1), row(2)], 1));
    await expect(makeEmbeddingRowFetcher(fake.client)(scope)).rejects.toThrow(/later page failed; restore transport and retry/);
  });

  it("ignores count drift rather than rejecting concurrent writes", async () => {
    const fake = clientFor((_call, index) => ({ data: index < 2 ? [row(index)] : [], count: index ? 99 : 2, error: null }));
    expect(await makeEmbeddingRowFetcher(fake.client)(scope)).toEqual([row(0), row(1)]);
  });

  it("derives the page budget from the configured ceiling", async () => {
    vi.stubEnv("SERAI_EMBEDDING_MIRROR_MAX_ROWS", "1001");
    const fake = clientFor((_call, index) => ({ data: [row(index)], count: 1001, error: null }));
    // The budget (ceil(1001/1000) + 2) is the invariant here; the remedy text is pinned below.
    await expect(makeEmbeddingRowFetcher(fake.client)(scope)).rejects.toThrow(/page budget \(4\)/);
    expect(fake.calls).toHaveLength(4);
  });

  it("blames the server row cap, not the mirror ceiling, when every page comes back short", async () => {
    vi.stubEnv("SERAI_EMBEDDING_MIRROR_MAX_ROWS", "1001");
    // A moving cursor plus pages far below the requested 1000 rows is a server-side cap.
    const fake = clientFor((_call, index) => ({ data: [row(index)], count: 1001, error: null }));
    const promise = makeEmbeddingRowFetcher(fake.client)(scope);
    await expect(promise).rejects.toThrow(/page budget \(4\)/);
    await expect(promise).rejects.toThrow(/widest page the server returned was 1 of the 1000 rows requested/);
    await expect(promise).rejects.toThrow(/db-max-rows/);
    await expect(promise).rejects.not.toThrow(/SERAI_EMBEDDING_MIRROR_MAX_ROWS/);
  });

  it("reports the widest page it saw rather than claiming a uniform cap", async () => {
    vi.stubEnv("SERAI_EMBEDDING_MIRROR_MAX_ROWS", "1001");
    // A real PostgREST cap is uniform, but the fail-closed message is also the operator's only
    // view of what the server actually returned. `widestPage` is a MAXIMUM: with pages of
    // 300/700/500/400 rows, "capped every page at 700" is false twice over — no page was capped
    // at 700 except one, and the pages were not uniform at all. The whole point of this branch is
    // naming the cause correctly, so it must not overstate what it observed.
    const widths = [300, 700, 500, 400];
    let cursor = 0;
    const fake = clientFor((_call, index) => {
      const data = Array.from({ length: widths[index] ?? 1 }, () => row(cursor++));
      return { data, count: 1001, error: null };
    });
    const promise = makeEmbeddingRowFetcher(fake.client)(scope);
    await expect(promise).rejects.toThrow(/page budget \(4\)/);
    await expect(promise).rejects.toThrow(/widest page the server returned was 700 of the 1000 rows requested/);
    await expect(promise).rejects.toThrow(/db-max-rows/);
    await expect(promise).rejects.not.toThrow(/every page/);
    await expect(promise).rejects.not.toThrow(/SERAI_EMBEDDING_MIRROR_MAX_ROWS/);
  });

  it("blames the mirror ceiling when full pages exhaust the page budget", async () => {
    vi.stubEnv("SERAI_EMBEDDING_MIRROR_MAX_ROWS", "1001");
    // Full 1000-row pages prove the server honours the limit, so the client ceiling is the cause.
    const fake = clientFor((_call, index) => ({
      data: Array.from({ length: 1000 }, (_, offset) => row(index * 1000 + offset)),
      count: 1001, error: null
    }));
    const promise = makeEmbeddingRowFetcher(fake.client)(scope);
    await expect(promise).rejects.toThrow(/page budget \(4\) on full 1000-row pages/);
    await expect(promise).rejects.toThrow(/more rows than the 1001 mirror ceiling/);
    await expect(promise).rejects.toThrow(/raise SERAI_EMBEDDING_MIRROR_MAX_ROWS or narrow the mirror scope/);
    await expect(promise).rejects.not.toThrow(/db-max-rows/);
  });

  it("uses the configured row ceiling", async () => {
    vi.stubEnv("SERAI_EMBEDDING_MIRROR_MAX_ROWS", "3");
    const rows = [row(1), row(2), row(3)];
    // Exactly at the configured ceiling is accepted; one row more is refused.
    expect(await makeEmbeddingRowFetcher(clientFor((call) => pageFor(call, rows, 2)).client)(scope)).toEqual(rows);
    await expect(makeEmbeddingRowFetcher(clientFor((call) => pageFor(call, [...rows, row(4)], 2)).client)(scope))
      .rejects.toThrow(/has 4 rows, above the 3 mirror ceiling/);
  });

  it.each([undefined, "", "0", "-1", "1.5", "NaN", "Infinity", "1e6", "9007199254740992"])("defaults an invalid ceiling %s", (value) => {
    expect(embeddingMirrorMaxRowsFromEnv({ SERAI_EMBEDDING_MIRROR_MAX_ROWS: value })).toBe(100000);
  });

  it("rejects a missing workspace before querying", async () => {
    const fake = clientFor(() => { throw new Error("must not query"); });
    await expect(makeEmbeddingRowFetcher(fake.client)({ ...scope, workspaceId: "" })).rejects.toThrow(/requires a workspace ID.*retry/);
    expect(fake.calls).toHaveLength(0);
  });

  it.each(["query error", "over ceiling", "later request", "duplicate", "page budget"])("keeps the cache byte-identical on inventory %s failure", async (failure) => {
    const dir = mkdtempSync(join(tmpdir(), "serai-embedding-inventory-failure-"));
    dirs.push(dir);
    const header = { schemaVersion: 1, provider: "gemini", model: "test-model", dimensions: 2, inputVersion: "test-v1" };
    writeEmbeddingCache(dir, { ...header, syncedAt: "2026-09-20T00:00:00.000Z", vectors: { held: [1, 0] } });
    // The published generation (manifest + shards); the attempt cursor may advance by design.
    const generation = () => {
      const shardDir = join(dir, "embeddings/shards");
      return JSON.stringify([readFileSync(join(dir, "embeddings/manifest.json"), "utf8"),
        ...readdirSync(shardDir).sort().map((file) => [file, readFileSync(join(shardDir, file)).toString("base64")])]);
    };
    const before = generation();
    vi.stubEnv("SERAI_EMBEDDING_MIRROR_MAX_ROWS", "1");
    const fake = clientFor((_call, index) => {
      if (failure === "query error") return { data: null, count: null, error: { message: "test transport failure" } };
      // Two rows read against a one-row ceiling, then EOF: refused before anything is pruned.
      if (failure === "over ceiling") return { data: index === 0 ? [row(0), row(1)] : [], count: null, error: null };
      if (failure === "later request" && index === 1) throw new Error("connection lost");
      if (failure === "duplicate") return { data: [row(0), row(0)], count: 1, error: null };
      return { data: [row(index)], count: 1, error: null };
    });
    const messages: Record<string, RegExp> = {
      "query error": /select failed: test transport failure/,
      "over ceiling": /2 rows, above the 1 mirror ceiling/,
      "later request": /connection lost/,
      duplicate: /repeated a row identity/,
      "page budget": /page budget \(3\)/
    };
    await expect(syncScopeEmbeddings({ cacheDir: dir, scope, header, fetchRows: syncFetcher(fake.client),
      now: new Date("2026-09-21T00:00:00.000Z"), intervalMs: 600000 })).rejects.toThrow(messages[failure]);
    expect(generation()).toBe(before);
    expect(loadEmbeddingCache(dir)?.vectors).toEqual({ held: [1, 0] });
    expect(fake.calls.every((call) => !call.columns.includes("embedding"))).toBe(true);
  });

  it("never prunes held vectors for rows 1001..2500 after a 2500-row paginated inventory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-embedding-pages-"));
    dirs.push(dir);
    const header = { schemaVersion: 1, provider: "gemini", model: "test-model", dimensions: 2, inputVersion: "test-v1" };
    const rows = Array.from({ length: 2500 }, (_, i) => row(i + 1));
    const held = Object.fromEntries(rows.slice(1000).map((item) => [item.source_metadata!.embeddingInputHash, [1, 0]]));
    writeEmbeddingCache(dir, { ...header, syncedAt: "2026-09-20T00:00:00.000Z", vectors: held });
    const fake = clientFor((call) => pageFor(call, rows));
    const outcome = await syncScopeEmbeddings({ cacheDir: dir, scope, header, fetchRows: syncFetcher(fake.client),
      now: new Date("2026-09-21T00:00:00.000Z"), intervalMs: 600000 });
    const cached = loadEmbeddingCache(dir)!;
    expect(Object.keys(cached.vectors)).toHaveLength(2500);
    for (const [hash, vector] of Object.entries(held)) expect(cached.vectors[hash], hash).toEqual(vector);
    expect(outcome).toMatchObject({ pulled: 1000, remote: 2500, total: 2500 });
    expect(fake.calls.filter((call) => !call.columns.includes("embedding"))).toHaveLength(4);
  });
});
