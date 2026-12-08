import { createClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { createSupabaseStoreContext } from "../src/supabase/context.js";
import { projectScopedRows } from "../src/supabase/row-mappers.js";
import { selectScopedWindow, type ScopedWindowTable } from "../src/supabase/scoped-windows.js";
import { selectResourceVersionHeads } from "../src/supabase/version-heads.js";
import { createBudgetStore, DB_FIXTURE_KEY, DB_FIXTURE_URL, DB_SCOPE, type DbResponder } from "./helpers/db-request-recorder.js";

const AT = "2026-10-09T10:00:00.000123Z";
const id = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const row = (n: number) => ({ id: id(n), workspace_id: DB_SCOPE.workspaceId,
  project_id: DB_SCOPE.projectId, created_at: AT, occurred_at: AT, sequence: n });
const head = (n: number, version = 1) => ({ ...row(n + version * 10_000), resource_kind: "document",
  resource_id: id(n), version, created_at: version === 1 ? "2001-01-01T00:00:00.000000Z" : AT });

function fixture(respond: DbResponder) {
  const recorder = createBudgetStore(respond);
  const ctx = createSupabaseStoreContext(recorder.store);
  ctx.activeHydrationReadStatuses = [];
  return { ...recorder, ctx };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("scoped read RPC transport and compatibility", () => {
  it("sends one bounded GET per page, preserves microseconds, scope and narrow projection", async () => {
    vi.stubEnv("SERAI_REFRESH_EVENT_PAGE_SIZE", "2");
    const urls: URL[] = [];
    const f = fixture((request, url) => {
      expect(request.rpc).toBe(true);
      urls.push(url);
      const before = url.searchParams.get("p_before_id");
      return { body: before === null ? [row(5), row(4)] : before === id(4) ? [row(3), row(2)] : [row(1)] };
    });
    const rows = await selectScopedWindow(f.ctx, "retrieval_receipts", "id,created_at,workspace_id,project_id",
      DB_SCOPE.workspaceId, DB_SCOPE.projectId, { window: 5 }, async () => { throw new Error("unexpected fallback"); });
    expect(rows.map((r) => r.id)).toEqual([5, 4, 3, 2, 1].map(id));
    expect(f.requests.map((r) => r.method)).toEqual(["GET", "GET", "GET"]);
    expect(urls.map((url) => url.searchParams.get("p_limit"))).toEqual(["2", "2", "1"]);
    for (const url of urls) {
      expect(url.searchParams.get("p_workspace_id")).toBe(DB_SCOPE.workspaceId);
      expect(url.searchParams.get("p_project_id")).toBe(DB_SCOPE.projectId);
      expect(url.searchParams.get("order")).toBe("created_at.desc,id.desc");
      expect(url.searchParams.get("select")).toBe("id,created_at,workspace_id,project_id");
      expect(url.searchParams.has("offset")).toBe(false);
      expect(url.searchParams.has("or")).toBe(false);
    }
    expect(urls[0]!.searchParams.has("p_before_at")).toBe(false);
    expect(urls[1]!.searchParams.get("p_before_at")).toBe(AT);
    expect(f.ctx.activeHydrationReadStatuses?.at(-1)).toMatchObject({ table: "retrieval_receipts", status: "windowed", returned: 5, window: 5 });
  });

  it("uses omitted SQL-default arguments for global-only and the first cursor", async () => {
    let requested: URL | undefined;
    const f = fixture((_request, url) => { requested = url; return { body: [] }; });
    await selectScopedWindow(f.ctx, "retrieval_receipts", "id,created_at", DB_SCOPE.workspaceId, undefined,
      { window: 5 }, async () => { throw new Error("unexpected fallback"); });
    expect(requested?.searchParams.has("p_project_id")).toBe(false);
    expect(requested?.searchParams.has("p_before_at")).toBe(false);
    expect(requested?.searchParams.has("p_before_id")).toBe(false);
    expect([...requested!.searchParams.values()]).not.toContain("null");
    expect(f.ctx.activeHydrationReadStatuses?.at(-1)).toMatchObject({ status: "empty", returned: 0 });
  });

  it.each(["skill_attribution_events", "war_room_events"] as const)(
    "preserves %s's one-page budget when the event-page knob is smaller", async (table) => {
      vi.stubEnv("SERAI_REFRESH_EVENT_PAGE_SIZE", "2");
      let requested: URL | undefined;
      const f = fixture((_request, url) => { requested = url; return { body: [] }; });
      await selectScopedWindow(f.ctx, table, "*", DB_SCOPE.workspaceId, DB_SCOPE.projectId,
        { window: 1000, singlePage: true }, async () => []);
      expect(requested?.searchParams.get("p_limit")).toBe("1000");
      expect(f.requests).toHaveLength(1);
    }
  );

  it("keeps a server-clipped single-page window explicitly incomplete", async () => {
    const f = fixture(() => ({ body: Array.from({ length: 1000 }, (_, i) => row(1000 - i)) }));
    const rows = await selectScopedWindow(f.ctx, "skill_attribution_events", "*", DB_SCOPE.workspaceId,
      DB_SCOPE.projectId, { window: 1500, singlePage: true }, async () => []);
    expect(rows).toHaveLength(1000);
    expect(f.requests).toHaveLength(1);
    expect(f.ctx.activeHydrationReadStatuses?.at(-1)).toMatchObject({ status: "windowed", returned: 1000, window: 1500 });
  });

  it("falls back only for its missing RPC, memoizes by client, then discovers a newly applied schema", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-09T10:00:00Z"));
    let installed = false;
    const f = fixture((request) => request.rpc && !installed
      ? { status: 404, body: { code: "PGRST202", message: "Could not find the function public.read_retrieval_receipt_window in the schema cache" } }
      : { body: [row(1)] });
    const legacy = () => f.ctx.selectRows("retrieval_receipts", "*", (query) =>
      projectScopedRows(query.eq("workspace_id", DB_SCOPE.workspaceId), DB_SCOPE.projectId)
        .order("created_at", { ascending: false }).order("id", { ascending: false }).limit(5));
    const read = () => selectScopedWindow(f.ctx, "retrieval_receipts", "*", DB_SCOPE.workspaceId,
      DB_SCOPE.projectId, { window: 5 }, legacy);
    expect(await read()).toHaveLength(1);
    expect(f.requests.map((r) => r.rpc)).toEqual([true, false]);
    f.reset(); installed = true;
    expect(await read()).toHaveLength(1);
    expect(f.requests.map((r) => r.rpc)).toEqual([false]);
    f.reset(); vi.advanceTimersByTime(60_001);
    expect(await read()).toHaveLength(1);
    expect(f.requests.map((r) => r.rpc)).toEqual([true]);
    const another = fixture(() => ({ body: [] }));
    await selectScopedWindow(another.ctx, "retrieval_receipts", "*", DB_SCOPE.workspaceId, undefined, { window: 5 }, async () => []);
    expect(another.requests.map((r) => r.rpc)).toEqual([true]);
  });

  it.each([
    { code: "42501", message: "permission denied for function read_retrieval_receipt_window" },
    { code: "42703", message: "column read_retrieval_receipt_window.invalid does not exist" },
    { code: "PGRST202", message: "Could not find the function public.other_reader in the schema cache" },
    { code: "PGRST202", message: "Could not find the function public.read_retrieval_receipt_window_helper in the schema cache" },
    { code: "42883", message: "function public.read_retrieval_receipt_window_helper(uuid) does not exist" }
  ])("propagates $code without routing around the failed reader", async (error) => {
    const f = fixture(() => ({ status: 400, body: error }));
    let fallback = false;
    await expect(selectScopedWindow(f.ctx, "retrieval_receipts", "*", DB_SCOPE.workspaceId, DB_SCOPE.projectId,
      { window: 5 }, async () => { fallback = true; return []; })).rejects.toThrow(error.message);
    expect(fallback).toBe(false);
    expect(f.requests).toHaveLength(1);
  });

  it("discards partial new-path pages if the function disappears during continuation", async () => {
    vi.stubEnv("SERAI_REFRESH_EVENT_PAGE_SIZE", "2");
    let page = 0;
    const f = fixture(() => ++page === 1 ? { body: [row(5), row(4)] } : {
      status: 404, body: { code: "PGRST202", message: "Could not find the function public.read_retrieval_receipt_window in the schema cache" }
    });
    const result = await selectScopedWindow(f.ctx, "retrieval_receipts", "*", DB_SCOPE.workspaceId,
      DB_SCOPE.projectId, { window: 3 }, async () => [row(9), row(8), row(7)]);
    expect(result.map((r) => r.id)).toEqual([9, 8, 7].map(id));
  });

  it("rejects repeated continuations and excess rows without claiming completeness", async () => {
    vi.stubEnv("SERAI_REFRESH_EVENT_PAGE_SIZE", "2");
    const f = fixture(() => ({ body: [row(5), row(4)] }));
    await expect(selectScopedWindow(f.ctx, "retrieval_receipts", "*", DB_SCOPE.workspaceId,
      DB_SCOPE.projectId, { window: 5 }, async () => [])).rejects.toThrow(/did not advance/);
    expect(f.ctx.activeHydrationReadStatuses).toEqual([]);
    const overflow = fixture(() => ({ body: [row(5), row(4), row(3)] }));
    await expect(selectScopedWindow(overflow.ctx, "retrieval_receipts", "*", DB_SCOPE.workspaceId,
      DB_SCOPE.projectId, { window: 5 }, async () => [])).rejects.toThrow(/page budget/);
  });
});

describe("complete version-head keyset transport", () => {
  it("keeps old current heads and advances by lineage even when an earlier head gets a new version", async () => {
    const urls: URL[] = [];
    const f = fixture((_request, url) => {
      urls.push(url);
      return { body: urls.length === 1 ? [head(1), head(2)] : urls.length === 2 ? [head(3, 2), head(4)] : [] };
    });
    const rows = await selectResourceVersionHeads(f.ctx, DB_SCOPE.workspaceId, DB_SCOPE.projectId, { pageSize: 2 });
    expect(rows.map((r) => r.resource_id)).toEqual([1, 2, 3, 4].map(id));
    expect(rows[0]!.created_at).toBe("2001-01-01T00:00:00.000000Z");
    for (const url of urls) {
      expect(url.searchParams.get("order")).toBe("resource_kind.asc,resource_id.asc");
      expect(url.searchParams.has("offset")).toBe(false);
      expect(url.searchParams.get("workspace_id")).toBe(`eq.${DB_SCOPE.workspaceId}`);
      expect(url.searchParams.getAll("or")[0]).toContain(`project_id.eq.${DB_SCOPE.projectId}`);
      expect(url.searchParams.has("created_at")).toBe(false);
    }
    expect(urls[1]!.searchParams.getAll("or")[1]).toContain(`resource_id.gt.${JSON.stringify(id(2))}`);
    expect(urls[2]!.searchParams.getAll("or")[1]).toContain(`resource_id.gt.${JSON.stringify(id(4))}`);
    expect(f.ctx.activeHydrationReadStatuses?.at(-1)).toMatchObject({ table: "resource_version_heads", status: "complete", returned: 4 });
  });

  it.each(["42P01", "PGRST205"])("falls back to complete historical keysets when the view is absent (%s)", async (code) => {
    let historical = 0;
    const f = fixture((request) => request.table === "resource_version_heads" ? { status: 404, body: { code,
      message: code === "42P01" ? 'relation "public.resource_version_heads" does not exist'
        : "Could not find the table 'public.resource_version_heads' in the schema cache" } }
      : { body: historical++ === 0 ? [row(1), row(2)] : [row(3)] });
    const rows = await selectResourceVersionHeads(f.ctx, DB_SCOPE.workspaceId, undefined, { pageSize: 2 });
    expect(rows.map((r) => r.id)).toEqual([1, 2, 3].map(id));
    const reads = f.requests.filter((r) => r.table === "resource_versions");
    expect(reads).toHaveLength(2);
    expect(reads.every((r) => r.offset === 0 && r.range === null)).toBe(true);
    expect(reads.every((r) => r.filters.some(([k, v]) => k === "project_id" && v === "is.null"))).toBe(true);
    expect(f.ctx.activeHydrationReadStatuses).toEqual([
      expect.objectContaining({ table: "resource_version_heads", status: "absent" }),
      expect.objectContaining({ table: "resource_versions", status: "complete", returned: 3 })
    ]);
  });

  it.each([
    { code: "42501", message: "permission denied for relation resource_version_heads" },
    { code: "42P01", message: 'relation "serai_projection.resource_version_heads" does not exist' },
    { code: "42P01", message: 'relation "public.some_underlying_relation" does not exist' },
    { code: "42703", message: "column resource_version_heads.resource_id does not exist" }
  ])("does not hide a denied or broken heads view: $message", async (error) => {
    const f = fixture(() => ({ status: 400, body: error }));
    await expect(selectResourceVersionHeads(f.ctx, DB_SCOPE.workspaceId, DB_SCOPE.projectId)).rejects.toThrow(error.message);
    expect(f.requests).toHaveLength(1);
  });

  it("rejects repeated head pages instead of looping or calling an incomplete read complete", async () => {
    const f = fixture(() => ({ body: [head(1), head(2)] }));
    await expect(selectResourceVersionHeads(f.ctx, DB_SCOPE.workspaceId, DB_SCOPE.projectId, { pageSize: 2 }))
      .rejects.toThrow(/repeated/);
    expect(f.ctx.activeHydrationReadStatuses).toEqual([]);
  });
});

describe("selector cancellation reaches the physical request", () => {
  it.each(["scoped", "heads"])("aborts %s before converting its builder to a Promise", async (reader) => {
    const aborter = new AbortController();
    let began!: () => void;
    const started = new Promise<void>((resolve) => { began = resolve; });
    let observed: AbortSignal | undefined;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      expect(new URL(request.url).origin).toBe(DB_FIXTURE_URL);
      observed = request.signal;
      began();
      return new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener("abort", () => reject(new DOMException("fixture request aborted", "AbortError")), { once: true });
      });
    };
    const client = createClient(DB_FIXTURE_URL, DB_FIXTURE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false }, global: { fetch }
    });
    const store = new SupabaseHubStore(createDemoDataset(), { url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY, client });
    const ctx = createSupabaseStoreContext(store);
    const pending = ctx.runWithActiveReadDeadline({ signal: aborter.signal, hydrationStartedAtMs: Date.now() }, () =>
      ctx.runWithActiveRefreshAbortSignal(aborter.signal, () => reader === "heads"
        ? selectResourceVersionHeads(ctx, DB_SCOPE.workspaceId, DB_SCOPE.projectId)
        : selectScopedWindow(ctx, "retrieval_receipts" as ScopedWindowTable, "*", DB_SCOPE.workspaceId,
          DB_SCOPE.projectId, { window: 5 }, async () => [])));
    const rejected = expect(pending).rejects.toThrow(/caller-cancellation/);
    await started;
    aborter.abort();
    expect(observed?.aborted).toBe(true);
    await rejected;
  });
});
