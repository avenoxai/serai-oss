import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isoInstantToEpochNanos } from "../src/iso-instant.js";
import { createSupabaseStoreContext } from "../src/supabase/context.js";
import { assertEventKeysetProgress } from "../src/supabase/keyset.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import { chunkArray, getRowNumber, projectScopedRows } from "../src/supabase/row-mappers.js";
import type { SupabaseRefreshInput } from "../src/supabase/refresh-config.js";
import { createBudgetStore, DB_NOW, DB_SCOPE, type DbRequest } from "./helpers/db-request-recorder.js";

describe("SQL sequence keyset validation", () => {
  it.each([true, false])("accepts signed bigint values in the declared SQL order (ascending=%s)", (ascending) => {
    const sequences: Array<string | number> = ["-9223372036854775808", -2, 0, 2, "9223372036854775807"];
    if (!ascending) sequences.reverse();
    const page = sequences.map((sequence, index) => ({ id: `row-${index}`, sequence }));
    expect(() => assertEventKeysetProgress("war_room_events", page, undefined, ["sequence", "id"], ascending)).not.toThrow();
  });

  it("rejects numeric bigint values that JSON has already rounded beyond safe precision", () => {
    expect(() => assertEventKeysetProgress("run_events", [{ id: "row-1", sequence: Number.MAX_SAFE_INTEGER + 1 }],
      undefined, ["sequence", "id"], true)).toThrow(/missing its \(sequence,id\) cursor/);
  });

  it("rejects non-numeric sequence values with a descriptive error", () => {
    expect(() => assertEventKeysetProgress("run_events", [{ id: "row-2", sequence: "2" }],
      { id: "row-1", sequence: "invalid" as any }, ["sequence", "id"], true)).toThrow(/keyset cursor has an invalid sequence value/);
  });
});

describe("row-mappers boundary guards", () => {
  it("chunkArray handles NaN or non-positive sizes without losing items", () => {
    const items = [1, 2, 3];
    expect(chunkArray(items, NaN)).toEqual([[1, 2, 3]]);
    expect(chunkArray(items, 0)).toEqual([[1, 2, 3]]);
    expect(chunkArray(items, -1)).toEqual([[1, 2, 3]]);
    expect(chunkArray(items, 2)).toEqual([[1, 2], [3]]);
  });

  it("getRowNumber returns fallback for null, undefined, empty string, and boolean", () => {
    expect(getRowNumber({ val: null }, "val", 42)).toBe(42);
    expect(getRowNumber({ val: undefined }, "val", 42)).toBe(42);
    expect(getRowNumber({ val: "" }, "val", 42)).toBe(42);
    expect(getRowNumber({ val: "   " }, "val", 42)).toBe(42);
    expect(getRowNumber({ val: false }, "val", 42)).toBe(42);
    expect(getRowNumber({ val: true }, "val", 42)).toBe(42);
    expect(getRowNumber({ val: "10" }, "val", 42)).toBe(10);
    expect(getRowNumber({ val: 10 }, "val", 42)).toBe(10);
  });
});

// A small PostgREST predicate interpreter at the HTTP boundary, shared by the old (OR-only)
// and bounded query executions. Null comparisons are SQL UNKNOWN, hence excluded by WHERE.
function split(input: string): string[] {
  let depth = 0; let quote = false; let start = 0; const parts: string[] = [];
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (c === '"' && input[i - 1] !== "\\") quote = !quote;
    if (!quote) {
      if (c === "(") depth++;
      if (c === ")") depth--;
      if (c === "," && depth === 0) { parts.push(input.slice(start, i)); start = i + 1; }
    }
  }
  return [...parts, input.slice(start)];
}
function sqlComparable(column: string, value: unknown): string | number | bigint | null {
  if (value === null || value === undefined) return null;
  if (column.endsWith("_at") || column === "at") return isoInstantToEpochNanos(value) ?? String(value);
  if (column === "sequence") return BigInt(String(value));
  return value as string | number;
}
function matches(row: DbRecord, term: string): boolean {
  if (term.startsWith("and(")) return split(term.slice(4, -1)).every((child) => matches(row, child));
  const match = /^(\w+)\.(eq|is|lt|gt|lte|gte)\.(.*)$/.exec(term);
  if (!match) throw new Error(`Unsupported predicate ${term}`);
  const [, column, op, raw] = match;
  const actual = sqlComparable(column!, row[column!]);
  const value = raw!.startsWith('"') ? JSON.parse(raw!) : raw;
  if (op === "is") return value === "null" && actual === null;
  if (actual === null || actual === undefined) return false;
  const expected = typeof actual === "number" ? Number(value) : sqlComparable(column!, value)!;
  if (op === "eq") return actual === expected;
  if (op === "lt") return actual < expected;
  if (op === "gt") return actual > expected;
  if (op === "lte") return actual <= expected;
  return actual >= expected;
}
function fixture(
  rows: DbRecord[],
  ignoreBound = false,
  before?: (request: DbRequest, url: URL) => void,
  serverCap = Number.POSITIVE_INFINITY
) {
  const urls: URL[] = [];
  const recorder = createBudgetStore((request, url) => {
    const order = url.searchParams.get("order");
    if (!order) return undefined;
    urls.push(url);
    before?.(request, url);
    const columns = order.split(",").map((part) => part.split("."));
    const filtered = rows.filter((row) => request.filters.every(([key, value]) => {
      if (ignoreBound && /^(lte|gte)\./.test(value)) return true;
      return key === "or" ? split(value.slice(1, -1)).some((term) => matches(row, term)) : matches(row, `${key}.${value}`);
    })).sort((a, b) => {
      for (const [column, direction] of columns) {
        const x = sqlComparable(column!, a[column!]); const y = sqlComparable(column!, b[column!]);
        const cmp = x === y ? 0 : x === null ? 1 : y === null ? -1 : x < y ? -1 : 1;
        if (cmp) return direction === "desc" ? -cmp : cmp;
      }
      return 0;
    });
    const page = filtered.slice(0, Math.min(serverCap, Number(url.searchParams.get("limit"))));
    return { body: page, headers: { "content-range": `0-${Math.max(0, page.length - 1)}/${filtered.length}` } };
  });
  return { ...recorder, urls };
}
const row = (index: number): DbRecord => ({
  id: `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId, receipt_id: null,
  created_at: `2026-09-28T00:00:${String(Math.floor(index / 5)).padStart(2, "0")}.000Z`,
  started_at: DB_NOW, occurred_at: DB_NOW, sequence: Math.floor(index / 2), run_id: "run-a"
});
beforeEach(() => { vi.stubEnv("SERAI_REFRESH_EVENT_PAGE_SIZE", "3"); vi.stubEnv("SERAI_REFRESH_EVENT_WINDOW", "30"); });
afterEach(() => vi.unstubAllEnvs());

function assertBounds(requests: ReturnType<typeof createBudgetStore>["requests"], column: string, bound: "lte" | "gte") {
  const pages = requests.filter((request) => request.filters.some(([key, value]) => key === "or" && value.includes(`${column}.`)));
  expect(pages.length).toBeGreaterThan(0);
  for (const page of pages) {
    const expression = page.filters.find(([key, value]) => key === "or" && value.includes(`${column}.`))![1];
    const leadingTerm = split(expression.slice(1, -1))[0]!;
    const prefix = `${column}.${bound === "lte" ? "lt" : "gt"}.`;
    expect(leadingTerm.startsWith(prefix)).toBe(true);
    const encoded = leadingTerm.slice(prefix.length);
    const cursorValue = encoded.startsWith('"') ? JSON.parse(encoded) : encoded;
    expect(page.filters).toContainEqual([column, `${bound}.${cursorValue}`]);
  }
}

describe("store continuation cursor parity", () => {
  it.each([
    { runId: "run-a" }, { actorId: "actor" }, { runId: "run-a", sinceSequence: -4 }
  ])("continues signed bigint DB keys losslessly for filtered reads: %j", async (input) => {
    const sequences = ["9223372036854775807", "9223372036854775806", "9223372036854775805", 5, 0, -1, -2,
      "-9223372036854775807", "-9223372036854775808"];
    const rows = sequences.map((sequence, index) => ({ ...row(index), sequence, actor_id: "actor" }));
    const f = fixture(rows);
    const actual = await createSupabaseStoreContext(f.store).selectRecentRunEventRows(
      DB_SCOPE.workspaceId, DB_SCOPE.projectId, input);
    const expected = input.sinceSequence === undefined ? rows : rows.filter((item) => BigInt(item.sequence) > -4n).reverse();
    expect(actual).toEqual(expected);
    expect(f.requests.length).toBeGreaterThan(2);
    expect(f.requests.every((request) => request.rows <= 3)).toBe(true);
  });

  it("retains the public cursor's existing nonnegative numeric contract", async () => {
    const f = fixture([]);
    await expect(createSupabaseStoreContext(f.store).selectRecentRunEventRows(DB_SCOPE.workspaceId, DB_SCOPE.projectId,
      { after: { occurredAt: DB_NOW, sequence: -1, id: "cursor" } })).rejects.toThrow(/Invalid run-event cursor/);
    expect(f.requests).toHaveLength(0);
  });

  it.each([
    ["hook_events", "created_at"], ["tool_call_receipts", "started_at"],
    ["retrieval_receipts", "created_at"], ["skill_forge_observation_window_projections", "created_at"]
  ])("preserves all tied rows for %s event windows", async (table, column) => {
    const rows = Array.from({ length: 11 }, (_, i) => row(i));
    const old = fixture(rows, true); const bounded = fixture(rows);
    const read = (store: typeof old.store) => createSupabaseStoreContext(store).selectRecentEventRows(table!, "*", (query) =>
      query.eq("workspace_id", DB_SCOPE.workspaceId).eq("project_id", DB_SCOPE.projectId));
    const expected = await read(old.store); const actual = await read(bounded.store);
    expect(actual).toEqual(expected);
    expect(new Set(actual.map((r) => r.id)).size).toBe(rows.length);
    expect(bounded.requests).toHaveLength(old.requests.length);
    expect(bounded.requests).toHaveLength(4);
    assertBounds(bounded.requests, column!, "lte");
  });

  it("keeps ACL exhaustion/count semantics across tied page boundaries", async () => {
    const rows = Array.from({ length: 11 }, (_, i) => row(i));
    const old = fixture(rows, true); const bounded = fixture(rows);
    const read = (store: typeof old.store) => createSupabaseStoreContext(store).selectExhaustiveNewestRows(
      "resource_scope_bindings", "*", (q) => q.eq("workspace_id", DB_SCOPE.workspaceId), { window: 20 });
    const actual = await read(bounded.store);
    expect(actual).toEqual(await read(old.store));
    expect(actual).toMatchObject({ exhausted: true, totalCount: 11 });
    expect(actual.rows).toHaveLength(11);
    // Only the empty tail proves exhaustion after continuation; the first page's count cannot
    // account for inserts behind its cursor between requests.
    expect(bounded.requests).toHaveLength(5);
    assertBounds(bounded.requests, "created_at", "lte");
  });

  it.each([
    ["head", {}, "occurred_at", "lte"],
    ["filtered descending", { actorId: "actor" }, "occurred_at", "lte"],
    ["run descending", { runId: "run-a" }, "sequence", "lte"],
    ["forward", { sinceSequence: -1 }, "occurred_at", "gte"],
    ["run forward", { sinceSequence: -1, runId: "run-a" }, "sequence", "gte"]
  ] as const)("keeps run-event ordering for %s", async (_label, input, column, bound) => {
    const rows = Array.from({ length: 11 }, (_, i) => ({ ...row(i), actor_id: "actor" }));
    const old = fixture(rows, true); const bounded = fixture(rows);
    const read = (store: typeof old.store) => createSupabaseStoreContext(store).selectRecentRunEventRows(
      DB_SCOPE.workspaceId, DB_SCOPE.projectId, input as SupabaseRefreshInput);
    const actual = await read(bounded.store);
    expect(actual).toEqual(await read(old.store));
    expect(new Set(actual.map((r) => r.id)).size).toBe(rows.length);
    expect(bounded.requests).toHaveLength(old.requests.length);
    assertBounds(bounded.requests, column, bound);
  });

  it("bounds the ascending orphan scan without losing ties or widening exact project scope", async () => {
    const rows: DbRecord[] = Array.from({ length: 1003 }, (_, i) => ({ ...row(i), created_at: DB_NOW }));
    rows.push({ ...row(1004), created_at: DB_NOW, project_id: null });
    const old = fixture(rows, true); const bounded = fixture(rows);
    const read = (store: typeof old.store) => createSupabaseStoreContext(store).selectOrphanWorkflowTaskRows(DB_SCOPE.workspaceId, DB_SCOPE.projectId);
    const actual = await read(bounded.store);
    expect(actual).toEqual(await read(old.store));
    expect(actual).toHaveLength(1003);
    expect(bounded.requests).toHaveLength(2);
    assertBounds(bounded.requests, "created_at", "gte");
  });

  it("preserves the invalid NULL cursor failure rather than silently declaring a partial page complete", async () => {
    // Production order columns are NOT NULL. A malformed adapter response must still fail
    // when its last row cannot form a cursor, instead of dropping data on continuation.
    const rows = Array.from({ length: 3 }, (_, i) => ({ ...row(i), created_at: null }));
    for (const ignoreBound of [true, false]) {
      const { store } = fixture(rows, ignoreBound);
      await expect(createSupabaseStoreContext(store).selectRecentEventRows("hook_events", "*", (q) => q))
        .rejects.toThrow(/missing its \(created_at,id\) cursor/);
    }
  });

  it("throws when orphan workflow task page is missing its cursor columns", async () => {
    const rows: DbRecord[] = Array.from({ length: 1000 }, (_, i) => ({ ...row(i), created_at: null }));
    const { store } = fixture(rows, true);
    await expect(createSupabaseStoreContext(store).selectOrphanWorkflowTaskRows(DB_SCOPE.workspaceId, DB_SCOPE.projectId))
      .rejects.toThrow("workflow_tasks orphan keyset page is missing its (created_at,id) cursor.");
  });
});

describe("stable bounded row membership", () => {
  const tables = [
    ["document_chunks", "created_at"], ["document_revisions", "created_at"],
    ["metric_snapshots", "created_at"], ["context_exposures", "created_at"],
    ["coach_suppressions", "updated_at"], ["sessions", "updated_at"]
  ] as const;

  it.each(["selectWindowedRows", "selectWindowedRowsIfTableExists"] as const)(
    "%s keeps identical timestamp ties, scope and row budgets across repeated reads", async (helper) => {
      for (const [table, column] of tables) {
        const rows: DbRecord[] = Array.from({ length: 8 }, (_, index) => ({
          ...row(index + 1), created_at: DB_NOW, updated_at: DB_NOW,
          project_id: index % 2 === 0 ? null : DB_SCOPE.projectId
        }));
        rows.push({ ...row(99), created_at: DB_NOW, updated_at: DB_NOW, project_id: row(999).id });
        rows.push({ ...row(100), created_at: DB_NOW, updated_at: DB_NOW, workspace_id: row(999).id });
        const f = fixture(rows);
        const ctx = createSupabaseStoreContext(f.store);
        const read = (projectId?: string) => ctx[helper](table, "*", (query) =>
          projectScopedRows(query.eq("workspace_id", DB_SCOPE.workspaceId), projectId),
          { limit: 3, warnOnFull: false });

        const first = await read(DB_SCOPE.projectId);
        rows.reverse(); // A different physical tie order must not change LIMIT membership.
        const repeated = await read(DB_SCOPE.projectId);
        const global = await read();

        expect(first.map((entry) => entry.id), table).toEqual([row(8).id, row(7).id, row(6).id]);
        expect(repeated, table).toEqual(first);
        expect(global.map((entry) => entry.id), table).toEqual([row(7).id, row(5).id, row(3).id]);
        expect(f.requests, table).toHaveLength(3);
        expect(f.urls.map((url) => url.searchParams.get("order")), table)
          .toEqual(Array(3).fill(`${column}.desc,id.desc`));
        expect(f.urls.every((url) => url.searchParams.get("limit") === "3"), table).toBe(true);
        expect(f.requests.every((request) => request.offset === 0 && request.rows === 3), table).toBe(true);
      }
    }
  );

  it.each(["selectWindowedRows", "selectWindowedRowsIfTableExists"] as const)(
    "%s preserves a caller's revision order before the stable suffix", async (helper) => {
      const rows = [
        { ...row(1), revision: 2, created_at: DB_NOW },
        { ...row(2), revision: 2, created_at: DB_NOW },
        { ...row(3), revision: 1, created_at: "2026-09-29T00:00:00Z" }
      ];
      const f = fixture(rows);
      const selected = await createSupabaseStoreContext(f.store)[helper]("workspace_tuning_overrides", "*", (query) =>
        query.eq("workspace_id", DB_SCOPE.workspaceId).order("revision", { ascending: false }),
        { limit: 2, warnOnFull: false });
      expect(selected.map((entry) => entry.id)).toEqual([row(2).id, row(1).id]);
      expect(f.urls[0]?.searchParams.get("order")).toBe("revision.desc,created_at.desc,id.desc");
    }
  );
});

describe("continuation under concurrent insert and repeated responses", () => {
  const tiedRows = () => [2, 4, 6, 8, 10, 12].map((index) => ({ ...row(index), created_at: DB_NOW }));
  const scoped = (query: any) => projectScopedRows(query.eq("workspace_id", DB_SCOPE.workspaceId), DB_SCOPE.projectId);

  it("keeps the cursor stable when equal-time rows are inserted on both sides of it", async () => {
    vi.stubEnv("SERAI_REFRESH_EVENT_WINDOW", "7");
    const rows = tiedRows();
    let inserted = false;
    const f = fixture(rows, false, (_request, url) => {
      if (inserted || !url.searchParams.has("created_at")) return;
      inserted = true;
      // 14 sorts ahead of the already-read cursor (8), and 7 sorts behind it.
      rows.push({ ...row(14), created_at: DB_NOW }, { ...row(7), created_at: DB_NOW });
    });
    const read = () => createSupabaseStoreContext(f.store).selectRecentEventRows("hook_events", "*", scoped);
    const first = await read();
    expect(first.map((entry) => entry.id)).toEqual([12, 10, 8, 7, 6, 4, 2].map((index) => row(index).id));
    expect(new Set(first.map((entry) => entry.id)).size).toBe(7);
    expect(f.requests).toHaveLength(3);
    expect(f.urls.map((url) => url.searchParams.get("limit"))).toEqual(["3", "3", "1"]);

    // Each request has its own SQL snapshot. A fresh read sees the new head; repeated reads of
    // the same unchanged set still agree, even if equal-time physical order differs.
    const next = await read();
    rows.reverse();
    expect(await read()).toEqual(next);
    expect(next.map((entry) => entry.id)).toEqual([14, 12, 10, 8, 7, 6, 4].map((index) => row(index).id));
  });

  it("does not use a stale first-page count to hide an original row after a tied insert", async () => {
    const rows = tiedRows();
    let inserted = false;
    const f = fixture(rows, false, (_request, url) => {
      if (inserted || !url.searchParams.has("created_at")) return;
      inserted = true;
      rows.push({ ...row(7), created_at: DB_NOW });
    });
    const result = await createSupabaseStoreContext(f.store).selectExhaustiveNewestRows(
      "resource_scope_bindings", "*", scoped, { window: 20 });

    expect(result.rows.map((entry) => entry.id)).toEqual([12, 10, 8, 7, 6, 4, 2].map((index) => row(index).id));
    expect(result).toMatchObject({ exhausted: true, totalCount: 6 });
    expect(f.requests).toHaveLength(4);
    expect(f.requests.at(-1)?.rows).toBe(0);
  });

  it("retains the same-response count optimization but never probes beyond a full multi-page ceiling", async () => {
    const small = fixture(tiedRows().slice(0, 3));
    expect(await createSupabaseStoreContext(small.store).selectExhaustiveNewestRows(
      "resource_scope_bindings", "*", scoped, { window: 3 }))
      .toMatchObject({ exhausted: true, totalCount: 3 });
    expect(small.requests).toHaveLength(1);

    const multi = fixture(tiedRows());
    const result = await createSupabaseStoreContext(multi.store).selectExhaustiveNewestRows(
      "resource_scope_bindings", "*", scoped, { window: 6 });
    expect(result).toMatchObject({ exhausted: false, totalCount: 6 });
    expect(result.rows).toHaveLength(6);
    expect(multi.requests).toHaveLength(2);
  });

  it("proves the ACL tail even when the server clips pages below the declared page size", async () => {
    const f = fixture(tiedRows(), false, undefined, 2);
    const result = await createSupabaseStoreContext(f.store).selectExhaustiveNewestRows(
      "resource_scope_bindings", "*", scoped, { window: 20 });
    expect(result.rows.map((entry) => entry.id)).toEqual([12, 10, 8, 6, 4, 2].map((index) => row(index).id));
    expect(result.exhausted).toBe(true);
    expect(f.requests).toHaveLength(4);
    expect(f.requests.at(-1)?.rows).toBe(0);
  });

  it("preserves sub-millisecond instants and lets equal instants in different zones tie on id", async () => {
    vi.stubEnv("SERAI_REFRESH_EVENT_PAGE_SIZE", "2");
    const rows = [
      { ...row(1), created_at: "2026-09-28T00:00:00.000003Z" },
      { ...row(8), created_at: "2026-09-28T00:00:00.000002Z" },
      { ...row(7), created_at: "2026-09-28T03:00:00.000002+03:00" },
      { ...row(9), created_at: "2026-09-28T00:00:00.000001Z" }
    ];
    const f = fixture(rows);
    const selected = await createSupabaseStoreContext(f.store).selectRecentEventRows("hook_events", "*", scoped);
    expect(selected.map((entry) => entry.id)).toEqual([1, 8, 7, 9].map((index) => row(index).id));
    expect(f.urls[1]?.searchParams.get("created_at")).toBe("lte.2026-09-28T00:00:00.000002Z");
    expect(f.urls[1]?.searchParams.getAll("or").at(-1)).toContain("created_at.eq.2026-09-28T00:00:00.000002Z");
  });

  const readers = ["event", "exhaustive", "run head", "run filtered", "run forward", "run sequence forward"] as const;
  for (const repeat of ["full", "short"] as const) {
    it.each(readers)(`rejects a repeated ${repeat} page in %s before recording completion`, async (reader) => {
      const forward = reader.endsWith("forward");
      const page = [2, 4, 6].map((index) => ({ ...row(index), created_at: DB_NOW }));
      if (!forward) page.reverse();
      let reads = 0;
      const f = createBudgetStore((_request, url) => {
        if (!url.searchParams.get("order")) return undefined;
        reads += 1;
        return { body: reads > 1 && repeat === "short" ? [page.at(-1)] : page };
      });
      const ctx = createSupabaseStoreContext(f.store);
      const promise = reader === "event"
        ? ctx.selectRecentEventRows("hook_events", "*", scoped)
        : reader === "exhaustive"
          ? ctx.selectExhaustiveNewestRows("resource_scope_bindings", "*", scoped, { window: 20 })
          : ctx.selectRecentRunEventRows(DB_SCOPE.workspaceId, DB_SCOPE.projectId,
            reader === "run head" ? {} : reader === "run filtered" ? { actorId: "actor" }
              : { sinceSequence: -1, ...(reader === "run sequence forward" ? { runId: "run-a" } : {}) });
      await expect(promise).rejects.toThrow(/keyset cursor did not advance/);
      expect(reads).toBe(2);
    });
  }
});

// B-REFRESH-payload-diet F1: a caller may ask for SMALLER pages over the same window. The Forge
// observation window reads with { pageSize: 250 } because one page of 1,000 rows, each carrying up
// to 2,001 source receipt ids, ran past the 8 s PostgREST timeout. Smaller pages must not shrink the
// window, and the declared server ceiling (SERAI_REFRESH_EVENT_PAGE_SIZE) must still cap them.
describe("caller page size on the newest-first event window", () => {
  const VIEW = "skill_forge_observation_window_projections";

  function limitRecordingFixture(count: number) {
    const rows: DbRecord[] = Array.from({ length: count }, (_, i) => ({
      ...row(i),
      created_at: new Date(Date.parse("2026-09-28T00:00:00.000Z") + i * 1_000).toISOString()
    }));
    const limits: number[] = [];
    const recorder = createBudgetStore((request, url) => {
      if (!url.searchParams.get("order")) return undefined;
      const limit = Number(url.searchParams.get("limit"));
      limits.push(limit);
      const page = rows
        .filter((candidate) => request.filters.every(([key, value]) => key === "or"
          ? split(value.slice(1, -1)).some((term) => matches(candidate, term))
          : matches(candidate, `${key}.${value}`)))
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || String(b.id).localeCompare(String(a.id)))
        .slice(0, limit);
      return { body: page };
    });
    return { ...recorder, limits };
  }

  const read = (store: ReturnType<typeof createBudgetStore>["store"], options?: { pageSize?: number }) =>
    createSupabaseStoreContext(store).selectRecentEventRows(VIEW, "*", (query) =>
      query.eq("workspace_id", DB_SCOPE.workspaceId).eq("project_id", DB_SCOPE.projectId), options);

  it("reads the same 2,000-row window in 250-row pages instead of 1,000-row pages", async () => {
    vi.stubEnv("SERAI_REFRESH_EVENT_PAGE_SIZE", "1000");
    vi.stubEnv("SERAI_REFRESH_EVENT_WINDOW", "2000");
    const defaultPages = limitRecordingFixture(2_100);
    const smallPages = limitRecordingFixture(2_100);

    const expected = await read(defaultPages.store);
    const actual = await read(smallPages.store, { pageSize: 250 });

    expect(defaultPages.limits).toEqual([1_000, 1_000]);
    expect(smallPages.limits).toEqual(Array.from({ length: 8 }, () => 250));
    expect(actual).toHaveLength(2_000);
    expect(actual.map((r) => r.id)).toEqual(expected.map((r) => r.id));
  });

  it("keeps the declared server page size as the ceiling under a larger caller page", async () => {
    vi.stubEnv("SERAI_REFRESH_EVENT_PAGE_SIZE", "100");
    vi.stubEnv("SERAI_REFRESH_EVENT_WINDOW", "300");
    const fixtureStore = limitRecordingFixture(400);

    const actual = await read(fixtureStore.store, { pageSize: 250 });

    expect(fixtureStore.limits).toEqual([100, 100, 100]);
    expect(actual).toHaveLength(300);
  });

  it.each([0, -5, 2.5, Number.NaN])("rejects a %s page size before issuing any request", async (pageSize) => {
    const fixtureStore = limitRecordingFixture(10);

    await expect(read(fixtureStore.store, { pageSize })).rejects.toThrow(/^Recent event page size must be a positive integer\.$/);
    expect(fixtureStore.requests).toHaveLength(0);
  });
});
