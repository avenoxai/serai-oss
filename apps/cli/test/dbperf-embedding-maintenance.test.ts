import { existsSync, mkdtempSync, rmSync, truncateSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { legacyEmbeddingCachePath, loadEmbeddingCache, readEmbeddingCacheSyncState } from "@serai/core";
import { makeEmbeddingRowFetcher, type EmbeddingAllRow, type EmbeddingQueryClient } from "../src/embedding-inventory.js";
import { EMBEDDING_FULL_RECONCILIATION_MS, embeddingSyncDiagnosticSummary, syncScopeEmbeddings } from "../src/embedding-sync.js";

const tables: Record<string, string> = { docs: "embedding_docs", chats: "embedding_chats",
  receipts: "embedding_receipts", repo_code: "embedding_repo_chunks", skills: "skills_embeddings",
  tools: "tools_embeddings", memories: "embedding_memories" };
const header = { schemaVersion: 1, provider: "test", model: "test", dimensions: 2, inputVersion: "v1" };
const start = Date.parse("2026-09-28T00:00:00Z");
const scope = { workspaceId: "workspace-test", projectId: "project-test" };
type Row = EmbeddingAllRow & { source_kind: string; workspace_id: string; project_id: string | null; updated_at: string };
function row(id: string, kind = "docs", hash = id): Row {
  return { id, source_kind: kind, workspace_id: scope.workspaceId, project_id: scope.projectId,
    updated_at: "2026-09-27T00:00:00.000001Z", embedding: [1, 0], source_metadata: {
      embeddingInputHash: hash, embeddingProvider: header.provider, embeddingModel: header.model,
      embeddingDimensions: header.dimensions, embeddingInputVersion: header.inputVersion
    } };
}
const dirs: string[] = [];
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(start); });
afterEach(() => {
  vi.useRealTimers(); vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
// An in-memory HTTP fixture, using the real PostgREST builder. No database or core
// primitive is mocked; the fixture also exercises the emitted relationship filters.
function fixture(initial: Row[], cap = 1000) {
  const cacheDir = mkdtempSync(join(tmpdir(), "dbperf-embedding-")); dirs.push(cacheDir);
  const state = { rows: initial, failInventoryPage: -1, failInventoryMode: "status" as "status" | "network",
    failVectors: false, failProbe: false };
  const calls: URL[] = [];
  // Every request that asked PostgREST for a row count (`Prefer: count=...`). DB-F sends none.
  const counted: string[] = [];
  let inventoryPage = 0;
  const scoped = (params: URLSearchParams, table?: string) => state.rows.filter((item) => {
    const workspace = params.get(table ? "id" : "workspace_id")?.slice(3);
    const global = params.get(table ? `${table}.project_id` : "project_id") === "is.null";
    const filter = params.get(table ? `${table}.or` : "or");
    const match = filter?.match(/project_id\.eq\.("(?:[^"\\]|\\.)*")/);
    const project = match ? JSON.parse(match[1]!) as string : undefined;
    return item.workspace_id === workspace && (global ? item.project_id === null
      : item.project_id === null || item.project_id === project);
  });
  const client = createClient("https://embedding-fixture.invalid", "FAKE_TEST_TOKEN", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input, init) => {
      const url = new URL(String(input)); calls.push(url);
      if (/count=/.test(new Headers(init?.headers).get("prefer") ?? "")) counted.push(url.pathname);
      const params = url.searchParams;
      const respond = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
        status, headers: { "Content-Type": "application/json", "Content-Range": "0-0/0" }
      });
      if (url.pathname.endsWith("/workspaces")) {
        inventoryPage = 0;
        if (state.failProbe) return respond({ message: "probe unavailable" }, 500);
        const workspace: Record<string, unknown> = { id: params.get("id")?.slice(3) };
        for (const [kind, table] of Object.entries(tables)) {
          expect(params.get(`${table}.order`)).toBe("updated_at.desc");
          expect(params.get(`${table}.limit`)).toBe("1");
          const stamps = scoped(params, table).filter((item) => item.source_kind === kind)
            .map((item) => item.updated_at).sort().reverse();
          workspace[table] = stamps.length ? [{ updated_at: stamps[0] }] : [];
        }
        return respond([workspace]);
      }
      expect(url.pathname).toBe("/rest/v1/embedding_all");
      const vectors = params.get("select")!.split(",").includes("embedding");
      const page = vectors ? -1 : inventoryPage++;
      // A dropped connection outlasts postgrest-js's own GET retries; a 500 is not retried.
      const network = state.failInventoryMode === "network";
      const failPage = state.failInventoryPage >= 0
        && (network ? page >= state.failInventoryPage : page === state.failInventoryPage);
      if (failPage && network) throw new TypeError("interrupted page: connection reset");
      if (failPage || (vectors && state.failVectors)) return respond({ message: "interrupted page" }, 500);
      let rows = scoped(params);
      const ids = params.get("id");
      if (ids) {
        const allowed = ids.slice(4, -1).split(",");
        rows = rows.filter((item) => allowed.includes(item.id));
      }
      for (const filter of params.getAll("or")) {
        const cursor = filter.match(/source_kind\.gt\.("[^"]*"),and\(source_kind\.eq\."[^"]*",id\.gt\.("[^"]*")\)/);
        if (cursor) {
          const kind: string = JSON.parse(cursor[1]!); const id: string = JSON.parse(cursor[2]!);
          rows = rows.filter((item) => item.source_kind > kind || (item.source_kind === kind && item.id > id));
        }
      }
      rows.sort((a, b) => a.source_kind.localeCompare(b.source_kind) || a.id.localeCompare(b.id));
      return respond(rows.slice(0, Math.min(cap, Number(params.get("limit")))));
    } }
  });
  const fetchRows = makeEmbeddingRowFetcher(client as unknown as EmbeddingQueryClient);
  const run = (elapsed = 0, override = scope) => syncScopeEmbeddings({ cacheDir, header, scope: override,
    fetchRows, now: new Date(start + elapsed), intervalMs: 60_000, vectorBatch: 1 });
  return { cacheDir, state, calls, counted, run, fetchRows };
}
const inventories = (calls: URL[]) => calls.filter((url) => url.pathname.endsWith("/embedding_all")
  && !url.searchParams.get("select")?.split(",").includes("embedding"));

describe("DB-F embedding maintenance", () => {
  it("uses one scoped probe and no inventory, vectors or count for an unchanged successful scope", async () => {
    const f = fixture([row("a"), row("b")]);
    expect(await f.run()).toMatchObject({ pulled: 2, total: 2 });
    // The first pass (probe, inventory and vector batches) requested no count either.
    expect(inventories(f.calls).length).toBeGreaterThan(0);
    expect(f.counted).toEqual([]);
    f.calls.length = 0;
    expect(await f.run(60_000)).toMatchObject({ skipped: true, reason: "unchanged", total: 2 });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.pathname).toBe("/rest/v1/workspaces");
    expect(f.calls[0]!.searchParams.get("select")).not.toContain("source_metadata");
    expect(f.counted).toEqual([]);
  });

  it("reports legacy removal even when the remote inventory is unchanged", async () => {
    const f = fixture([row("a")]);
    mkdirSync(join(f.cacheDir, "embeddings"), { recursive: true });
    writeFileSync(legacyEmbeddingCachePath(f.cacheDir), JSON.stringify({
      ...header, syncedAt: new Date(start - 60_000).toISOString(), vectors: { a: [1, 0] }
    }));
    await f.run(); // Converts and checkpoints, but a non-daemon caller keeps the legacy file.
    expect(existsSync(legacyEmbeddingCachePath(f.cacheDir))).toBe(true);
    f.calls.length = 0;

    const outcome = await syncScopeEmbeddings({ cacheDir: f.cacheDir, scope, header,
      fetchRows: f.fetchRows, now: new Date(start + 60_000), intervalMs: 60_000, legacyOwner: true });

    expect(outcome).toMatchObject({ reason: "unchanged", total: 1,
      migrated: { status: "superseded", legacyRemoved: true } });
    expect(existsSync(legacyEmbeddingCachePath(f.cacheDir))).toBe(false);
    expect(inventories(f.calls)).toEqual([]);
    expect(embeddingSyncDiagnosticSummary(outcome)).toContain("legacyRemoved");
  });

  it("checkpoints an empty scope and falls back when its probe becomes unavailable", async () => {
    const f = fixture([]);
    expect(await f.run()).toMatchObject({ total: 0, pulled: 0 });
    f.calls.length = 0;
    expect(await f.run(60_000)).toMatchObject({ reason: "unchanged", total: 0 });
    expect(f.calls).toHaveLength(1);
    f.state.failProbe = true; f.calls.length = 0;
    expect(await f.run(120_000)).toMatchObject({ skipped: false, total: 0 });
    expect(inventories(f.calls)).toHaveLength(1);
  });

  it("does not checkpoint an unembeddable identity as fully mirrored", async () => {
    const f = fixture([{ ...row("a"), embedding: null }]);
    expect(await f.run()).toMatchObject({ diagnostics: { unembeddable: 1 } });
    f.state.rows[0]!.embedding = [1, 0]; f.calls.length = 0;
    expect(await f.run(60_000)).toMatchObject({ skipped: false, pulled: 1 });
    expect(inventories(f.calls).length).toBeGreaterThan(0);
  });

  it("invalidates the last successful checkpoint before a failed reconciliation", async () => {
    const f = fixture([row("a"), row("b")]);
    await f.run();
    const oldRows = f.state.rows;
    f.state.rows = [{ ...row("b"), updated_at: "2026-09-28T00:00:00Z" }];
    f.state.failInventoryPage = 0;
    await expect(f.run(60_000)).rejects.toThrow(/interrupted page/);

    // Restore the previously successful watermark. The failed pass must have invalidated that
    // checkpoint, otherwise it can suppress the repair even though the local cache is stale.
    f.state.rows = oldRows;
    f.state.failInventoryPage = -1;
    f.calls.length = 0;
    expect(await f.run(120_000)).toMatchObject({ skipped: false, total: 2 });
    expect(inventories(f.calls).length).toBeGreaterThan(0);
  });

  it("fully reconciles when the clock moves behind the cached checkpoint", async () => {
    const f = fixture([row("a"), row("b")]);
    await f.run();
    f.calls.length = 0;

    expect(await f.run(-60_000)).toMatchObject({ skipped: false, total: 2 });
    expect(inventories(f.calls).length).toBeGreaterThan(0);
  });

  it("inventories a changed timestamp and pulls only the stale identity, preserving microseconds", async () => {
    const f = fixture([row("a"), row("b")]); await f.run(); f.calls.length = 0;
    f.state.rows[1] = { ...row("b", "docs", "replacement"), updated_at: "2026-09-27T00:00:00.000002Z" };
    expect(await f.run(60_000)).toMatchObject({ skipped: false, pulled: 1, total: 2 });
    expect(inventories(f.calls).length).toBeGreaterThan(0);
    expect(f.calls.filter((url) => url.searchParams.get("select")?.split(",").includes("embedding"))
      .every((url) => url.searchParams.get("id") === "in.(b)")).toBe(true);
    expect(Object.keys(loadEmbeddingCache(f.cacheDir)!.vectors).sort()).toEqual(["a", "replacement"]);
    expect(f.counted).toEqual([]);
  });

  it.each(["status", "network"] as const)("does not prune or mark an inventory interrupted by a %s failure complete, and retries it", async (mode) => {
    const f = fixture([row("a"), row("b")], 1); await f.run();
    f.state.rows = [{ ...row("b"), updated_at: "2026-09-28T00:00:00Z" }];
    // Page 0 is a capped 1-row page and page 1 fails. With no count to cross-check against,
    // the scan must take neither the short page nor the failure for its end.
    f.state.failInventoryPage = 1; f.state.failInventoryMode = mode;
    let settled = false;
    const failure = f.run(60_000).then(
      () => { settled = true; return undefined; },
      (error: unknown) => { settled = true; return error; });
    // postgrest-js backs off between GET retries of a network error; drive it on the fake clock.
    while (!settled) await vi.advanceTimersByTimeAsync(1_000);
    expect(String(await failure)).toMatch(/interrupted page/);
    expect(Object.keys(loadEmbeddingCache(f.cacheDir)!.vectors).sort()).toEqual(["a", "b"]);
    expect(readEmbeddingCacheSyncState(f.cacheDir)?.outcome).toBe("failed");
    f.state.failInventoryPage = -1; f.calls.length = 0;
    // The failed pass left no checkpoint, so the retry is a full inventory, and only it prunes.
    expect(await f.run(120_000)).toMatchObject({ skipped: false, total: 1 });
    expect(inventories(f.calls).length).toBeGreaterThan(0);
    expect(Object.keys(loadEmbeddingCache(f.cacheDir)!.vectors)).toEqual(["b"]);
    expect(f.counted).toEqual([]);
  });

  it("never ends a scan on a server-capped page, below or at the requested page size", async () => {
    // Below the 1000-row limit: every 2-row page is short, and none of them is the end.
    const small = fixture(["a", "b", "c", "d", "e"].map((id) => row(id)), 2);
    expect(await small.run()).toMatchObject({ pulled: 5, total: 5, remote: 5 });
    expect(inventories(small.calls)).toHaveLength(4); // 2 + 2 + 1, then the empty EOF page
    small.state.rows[4] = { ...row("e"), updated_at: "2026-09-28T00:00:00Z" }; small.calls.length = 0;
    // A changed scope re-inventories across the cap and prunes nothing.
    expect(await small.run(60_000)).toMatchObject({ skipped: false, pulled: 0, remote: 5, total: 5 });
    expect(inventories(small.calls)).toHaveLength(4);
    expect(small.counted).toEqual([]);
    // At the requested page size (Supabase's default max rows is 1000), full pages continue.
    const rows = Array.from({ length: 2001 }, (_, i) => row(`id-${String(i).padStart(4, "0")}`));
    const capped = fixture(rows, 1000);
    expect(await capped.fetchRows({ ...scope, withVectors: false })).toHaveLength(2001);
    expect(inventories(capped.calls)).toHaveLength(4); // 1000 + 1000 + 1, then the empty EOF page
    expect(capped.counted).toEqual([]);
  });

  it("holds an update stamped no later than the watermark until the full reconciliation", async () => {
    // The documented probe blind spot: a writer stamping from a lagging clock leaves every
    // table's newest timestamp unchanged. The 24 h reconciliation is the bound.
    const f = fixture([row("a"), row("b")]); await f.run();
    f.state.rows[1] = row("b", "docs", "replacement");
    expect(await f.run(60_000)).toMatchObject({ reason: "unchanged", total: 2 });
    expect(Object.keys(loadEmbeddingCache(f.cacheDir)!.vectors).sort()).toEqual(["a", "b"]);
    // Still inside the bound (one TTL short of it, so the next pass is not merely "fresh").
    expect(await f.run(EMBEDDING_FULL_RECONCILIATION_MS - 60_000)).toMatchObject({ reason: "unchanged", total: 2 });
    expect(await f.run(EMBEDDING_FULL_RECONCILIATION_MS)).toMatchObject({ skipped: false, pulled: 1, total: 2 });
    expect(Object.keys(loadEmbeddingCache(f.cacheDir)!.vectors).sort()).toEqual(["a", "replacement"]);
  });

  it("periodically reconciles deletions even when the newest timestamp is unchanged", async () => {
    const f = fixture([row("a"), row("b")]); await f.run();
    f.state.rows = [row("b")];
    expect(await f.run(60_000)).toMatchObject({ reason: "unchanged", total: 2 });
    f.calls.length = 0;
    expect(await f.run(EMBEDDING_FULL_RECONCILIATION_MS)).toMatchObject({ skipped: false, total: 1 });
    expect(inventories(f.calls).length).toBeGreaterThan(0);
    expect(Object.keys(loadEmbeddingCache(f.cacheDir)!.vectors)).toEqual(["b"]);
  });

  it("respects server caps and mixed source identities while completing both hashes", async () => {
    const f = fixture([row("shared", "docs", "doc"), row("shared", "skills", "skill")], 1);
    expect(await f.run()).toMatchObject({ pulled: 2, total: 2 });
    expect(inventories(f.calls)).toHaveLength(3);
    expect(Object.keys(loadEmbeddingCache(f.cacheDir)!.vectors).sort()).toEqual(["doc", "skill"]);
  });

  it("does not checkpoint a partially fetched vector set", async () => {
    const f = fixture([row("a")]); f.state.failVectors = true;
    expect(await f.run()).toMatchObject({ diagnostics: { transportFailures: 1 } });
    expect(readEmbeddingCacheSyncState(f.cacheDir)?.outcome).toBe("partial");
    f.state.failVectors = false; f.calls.length = 0;
    expect(await f.run(60_000)).toMatchObject({ skipped: false, pulled: 1 });
    expect(inventories(f.calls).length).toBeGreaterThan(0);
  });

  it("reports probe fallback, repairs the cache, and re-establishes the cheap path after recovery", async () => {
    const f = fixture([row("a")]); await f.run(); f.state.failProbe = true; f.calls.length = 0;
    f.state.rows = [row("replacement")];
    const outcome = await f.run(60_000);
    expect(outcome).toMatchObject({ skipped: false, pulled: 1, total: 1, diagnostics: { probeFailures: 1 } });
    expect(inventories(f.calls).length).toBeGreaterThan(0);
    expect(Object.keys(loadEmbeddingCache(f.cacheDir)!.vectors)).toEqual(["replacement"]);
    expect(readEmbeddingCacheSyncState(f.cacheDir)?.outcome).toBe("complete");
    expect(embeddingSyncDiagnosticSummary(outcome)).toContain("probeFailures=1");

    f.state.failProbe = false; f.calls.length = 0;
    const recovered = await f.run(120_000);
    expect(recovered).toMatchObject({ skipped: false, pulled: 0, total: 1 });
    expect(recovered.diagnostics?.probeFailures).toBeUndefined();
    expect(inventories(f.calls).length).toBeGreaterThan(0);
    f.calls.length = 0;
    expect(await f.run(180_000)).toMatchObject({ reason: "unchanged", total: 1 });
    expect(inventories(f.calls)).toEqual([]);
  });

  it("repairs damaged local shards despite an unchanged remote probe", async () => {
    const f = fixture([row("a")]); await f.run();
    const shardDir = join(f.cacheDir, "embeddings", "shards");
    truncateSync(join(shardDir, readdirSync(shardDir)[0]!), 0);
    expect(await f.run(60_000)).toMatchObject({ skipped: false, pulled: 1, total: 1 });
  });

  it("isolates workspace-global, project and sibling workspace probes", async () => {
    const global = { ...row("global"), project_id: null };
    const sibling = { ...row("sibling"), project_id: "other-project" };
    const other = { ...row("other"), workspace_id: "other-workspace" };
    const f = fixture([row("a"), global, sibling, other]); await f.run();
    sibling.updated_at = "2026-09-29T00:00:00Z"; other.updated_at = sibling.updated_at;
    expect(await f.run(60_000)).toMatchObject({ reason: "unchanged", total: 2 });
    const projectStamp = await f.fetchRows.probeScope!(scope);
    const globalStamp = await f.fetchRows.probeScope!({ workspaceId: scope.workspaceId });
    global.updated_at = "2026-09-30T00:00:00Z";
    expect(await f.fetchRows.probeScope!(scope)).not.toBe(projectStamp);
    expect(await f.fetchRows.probeScope!({ workspaceId: scope.workspaceId })).not.toBe(globalStamp);
  });
});
