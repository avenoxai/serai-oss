import { createClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import {
  BENCH_SPAN_HOLD_READ_LIMIT,
  BENCH_SPAN_RETENTION_BATCH_ROWS,
  executeBenchSpanRetention,
  type BenchSpanRetentionSelector
} from "../src/data-lifecycle/bench-span-retention.js";
import { createDemoDataset } from "../src/fixtures.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { createSupabaseStoreContext } from "../src/supabase/context.js";

// HUBREV-P9 valve 1, the Supabase half. The janitor-level suite proves the loop against the
// backend interface; this one pins what actually goes over the wire. It uses the real
// supabase-js/postgrest-js client with a fetch double, so the assertions are about the exact
// PostgREST request: method, table path, every filter parameter, the Prefer header, and the URL
// length. The double then evaluates exactly those parameters over an in-memory table, so the
// end-to-end cases prove that the emitted filters (not a reimplementation of them) keep pinned,
// newer, out-of-scope and held rows.

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const OTHER_PROJECT = "33333333-3333-4333-8333-333333333333";
const OTHER_WORKSPACE = "44444444-4444-4444-8444-444444444444";
const NOW = "2026-09-24T12:00:00.000Z";
const CUTOFF = "2026-09-10T12:00:00.000Z";
const FAKE_SERVICE_ROLE_KEY = "FAKE_TEST_SERVICE_ROLE_VALUE_NOT_A_CREDENTIAL";

interface Row {
  id: string;
  workspace_id: string;
  project_id: string | null;
  at: string;
  created_at: string;
  metadata: Record<string, unknown>;
}

interface WireRequest {
  method: string;
  path: string;
  params: Array<[string, string]>;
  prefer: string;
  urlLength: number;
}

function uuid(index: number): string {
  return `aaaaaaaa-aaaa-4aaa-8aaa-${index.toString(16).padStart(12, "0")}`;
}

function row(index: number, overrides: Partial<Row> = {}): Row {
  const at = new Date(Date.parse(CUTOFF) - (1_000_000 - index) * 1_000).toISOString();
  return {
    id: uuid(index),
    workspace_id: WORKSPACE,
    project_id: PROJECT,
    at,
    created_at: at,
    metadata: {},
    ...overrides
  };
}

function containsJson(actual: Record<string, unknown>, expected: Record<string, unknown>): boolean {
  return Object.entries(expected).every(([key, value]) => Object.is(actual[key], value));
}

/** Evaluates one PostgREST filter parameter (the operators the retention queries emit). */
function matchesParam(target: Row, column: string, raw: string): boolean {
  const negated = raw.startsWith("not.");
  const expression = negated ? raw.slice(4) : raw;
  const dot = expression.indexOf(".");
  const operator = expression.slice(0, dot);
  const operand = expression.slice(dot + 1);
  const value = (target as unknown as Record<string, unknown>)[column];
  let result: boolean;
  switch (operator) {
    case "lt": result = Date.parse(String(value)) < Date.parse(operand); break;
    case "lte": result = Date.parse(String(value)) <= Date.parse(operand); break;
    case "eq": result = value === operand; break;
    case "is": result = operand === "null" ? value === null : false; break;
    case "cs": result = containsJson(value as Record<string, unknown>, JSON.parse(operand) as Record<string, unknown>); break;
    case "in": {
      const members = operand.replace(/^\(|\)$/g, "").split(",").map((member) => member.replace(/^"|"$/g, ""));
      result = members.includes(String(value));
      break;
    }
    default: throw new Error(`fetch double: unsupported operator ${operator}`);
  }
  return negated ? !result : result;
}

function wire(table: Row[], options: { failDeleteWith?: string } = {}) {
  const requests: WireRequest[] = [];
  const fetchDouble = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const params = [...url.searchParams.entries()];
    requests.push({
      method,
      path: url.pathname,
      params,
      prefer: headers.get("Prefer") ?? "",
      urlLength: url.href.length
    });
    const filters = params.filter(([key]) => !["select", "order", "limit"].includes(key));
    let selected = table.filter((candidate) => filters.every(([column, raw]) => matchesParam(candidate, column, raw)));
    const order = url.searchParams.get("order");
    if (order) {
      const keys = order.split(",").map((part) => {
        const [column, direction] = part.split(".");
        return { column: column!, descending: direction === "desc" };
      });
      selected = [...selected].sort((left, right) => {
        for (const key of keys) {
          const a = String((left as unknown as Record<string, unknown>)[key.column]);
          const b = String((right as unknown as Record<string, unknown>)[key.column]);
          if (a !== b) return (a < b ? -1 : 1) * (key.descending ? -1 : 1);
        }
        return 0;
      });
    }
    const limit = url.searchParams.get("limit");
    if (limit) selected = selected.slice(0, Number(limit));

    if (method === "HEAD") {
      return new Response(null, { status: 200, headers: { "content-range": `*/${selected.length}` } });
    }
    if (method === "DELETE") {
      if (options.failDeleteWith) {
        return new Response(JSON.stringify({ message: options.failDeleteWith, code: "57014" }), { status: 500 });
      }
      const doomed = new Set(selected.map((candidate) => candidate.id));
      for (let index = table.length - 1; index >= 0; index -= 1) {
        if (doomed.has(table[index]!.id)) table.splice(index, 1);
      }
      return new Response(JSON.stringify(selected.map((candidate) => ({ id: candidate.id }))), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return new Response(JSON.stringify(selected.map((candidate) => ({ id: candidate.id }))), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };
  const client = createClient("https://retention-test.supabase.co", FAKE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: fetchDouble as typeof fetch }
  });
  const store = new SupabaseHubStore(createDemoDataset(), {
    url: "https://retention-test.supabase.co",
    serviceRoleKey: FAKE_SERVICE_ROLE_KEY,
    client
  });
  return { store, requests };
}

const PIN_FILTERS = [
  ["metadata", "not.cs.{\"pinned\":true}"],
  ["metadata", "not.cs.{\"pinned\":\"true\"}"],
  ["metadata", "not.cs.{\"releaseEvidence\":true}"],
  ["metadata", "not.cs.{\"releaseEvidence\":\"true\"}"],
  ["metadata", "not.cs.{\"retentionClass\":\"release-evidence\"}"]
];

const PROJECT_SELECTOR: BenchSpanRetentionSelector = {
  scope: { workspaceId: WORKSPACE, projectId: PROJECT },
  before: CUTOFF,
  observedThrough: NOW
};

describe("Supabase bench-span retention requests", () => {
  // Review F2: the count is a report, so it asks PostgREST for an ESTIMATED count: exact below
  // the server row cap, the planner estimate above it. A whole-backlog exact count is a full
  // heap scan behind the 8 s statement timeout.
  it("counts with a HEAD estimated count over the full selector and nothing else", async () => {
    const { store, requests } = wire([row(1), row(2)]);

    await expect(store.countExpiredBenchLatencySpans(PROJECT_SELECTOR)).resolves.toBe(2);

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: "HEAD", path: "/rest/v1/bench_latency_spans", prefer: "count=estimated" });
    expect(requests[0]!.params).toEqual([
      ["select", "id"],
      ["at", `lt.${CUTOFF}`],
      ["created_at", `lte.${NOW}`],
      ["workspace_id", `eq.${WORKSPACE}`],
      ["project_id", `eq.${PROJECT}`],
      ...PIN_FILTERS
    ]);
  });

  it("lists oldest first with a bounded limit, and a workspace-level scope asks for project_id IS NULL", async () => {
    const { store, requests } = wire([row(1, { project_id: null })]);

    await store.listExpiredBenchLatencySpanIds({ ...PROJECT_SELECTOR, scope: { workspaceId: WORKSPACE }, limit: 100 });

    expect(requests[0]).toMatchObject({ method: "GET", path: "/rest/v1/bench_latency_spans" });
    expect(requests[0]!.params).toEqual([
      ["select", "id"],
      ["at", `lt.${CUTOFF}`],
      ["created_at", `lte.${NOW}`],
      ["workspace_id", `eq.${WORKSPACE}`],
      ["project_id", "is.null"],
      ...PIN_FILTERS,
      ["order", "at.asc,id.asc"],
      ["limit", "100"]
    ]);
  });

  it("orders a global (system-maintenance) list along the workspace/at index instead of sorting the table", async () => {
    const { store, requests } = wire([row(1)]);

    await store.listExpiredBenchLatencySpanIds({ ...PROJECT_SELECTOR, scope: {}, limit: 50 });

    const params = requests[0]!.params;
    expect(params.some(([key]) => key === "workspace_id" || key === "project_id")).toBe(false);
    expect(params).toContainEqual(["order", "workspace_id.desc,at.asc,id.asc"]);
    expect(params).toContainEqual(["limit", "50"]);
  });

  it("deletes by an id list that re-asserts the selector and returns the deleted ids", async () => {
    const table = [row(1), row(2), row(3)];
    const { store, requests } = wire(table);

    const deleted = await store.deleteExpiredBenchLatencySpans({ ...PROJECT_SELECTOR, ids: [uuid(1), uuid(2)] });

    expect(deleted).toBe(2);
    expect(table.map((candidate) => candidate.id)).toEqual([uuid(3)]);
    expect(requests[0]).toMatchObject({ method: "DELETE", path: "/rest/v1/bench_latency_spans" });
    expect(requests[0]!.prefer).toContain("return=representation");
    expect(requests[0]!.params).toEqual([
      ["id", `in.(${uuid(1)},${uuid(2)})`],
      ["at", `lt.${CUTOFF}`],
      ["created_at", `lte.${NOW}`],
      ["workspace_id", `eq.${WORKSPACE}`],
      ["project_id", `eq.${PROJECT}`],
      ...PIN_FILTERS,
      ["select", "id"]
    ]);
  });

  it("keeps every request of a full batch, and of a full exclusion list, inside the 8 kB request line", async () => {
    const table = Array.from({ length: BENCH_SPAN_RETENTION_BATCH_ROWS * 2 }, (_, index) => row(index));
    const { store, requests } = wire(table);
    const held = Array.from({ length: BENCH_SPAN_RETENTION_BATCH_ROWS }, (_, index) => uuid(500_000 + index));

    await executeBenchSpanRetention(store, { ...PROJECT_SELECTOR, excludeIds: held }, { maxRows: 1_000 });

    const deletes = requests.filter((request) => request.method === "DELETE");
    expect(deletes.length).toBe(2);
    expect(Math.max(...requests.map((request) => request.urlLength))).toBeLessThan(8_000);
  });

  it("never names any relation but bench_latency_spans and never calls an RPC across a whole run", async () => {
    const table = Array.from({ length: 250 }, (_, index) => row(index));
    const { store, requests } = wire(table);

    await store.countExpiredBenchLatencySpans(PROJECT_SELECTOR);
    await executeBenchSpanRetention(store, PROJECT_SELECTOR, { maxRows: 1_000 });

    expect(new Set(requests.map((request) => request.path))).toEqual(new Set(["/rest/v1/bench_latency_spans"]));
    expect(requests.every((request) => !request.path.includes("/rpc/"))).toBe(true);
    expect(requests.filter((request) => request.method === "DELETE")).toHaveLength(3);
  });

  it("drains through the real filters and keeps pinned, newer, held and out-of-scope rows", async () => {
    const survivors = [
      row(900, { metadata: { pinned: true } }),
      row(901, { metadata: { pinned: "true" } }),
      row(902, { metadata: { releaseEvidence: true, other: 1 } }),
      row(903, { metadata: { retentionClass: "release-evidence" } }),
      row(904, { at: CUTOFF }),
      row(905, { created_at: "2026-09-24T12:00:00.001Z" }),
      row(906, { project_id: OTHER_PROJECT }),
      row(907, { project_id: null }),
      row(908, { workspace_id: OTHER_WORKSPACE }),
      row(909)
    ];
    // Near-miss metadata values are NOT pins, exactly like the SQL `->> = 'true'` predicate.
    const doomed = [
      ...Array.from({ length: 120 }, (_, index) => row(index)),
      row(950, { metadata: { pinned: false } }),
      row(951, { metadata: { pinned: "TRUE" } }),
      row(952, { metadata: { retentionClass: "raw" } })
    ];
    const table = [...doomed, ...survivors];
    const { store } = wire(table);

    const result = await executeBenchSpanRetention(
      store,
      { ...PROJECT_SELECTOR, excludeIds: [uuid(909)] },
      { maxRows: 10_000 }
    );

    expect(result).toMatchObject({ deletedRows: doomed.length, stopReason: "drained" });
    expect(table.map((candidate) => candidate.id).sort()).toEqual(survivors.map((candidate) => candidate.id).sort());
  });

  it("drops only the deleted spans from the hydrated window", async () => {
    const table = [row(1), row(2)];
    const { store } = wire(table);
    const ctx = createSupabaseStoreContext(store);
    const template = createDemoDataset().benchLatencySpans?.[0];
    const hydrated = (id: string) => ({
      ...(template ?? {}),
      id,
      traceId: id,
      at: CUTOFF,
      workspaceId: WORKSPACE,
      projectId: PROJECT,
      unitKind: "request",
      unitName: "cli.test",
      startOffsetMs: 0,
      durationMs: 1,
      status: "ok",
      sampleRate: 1,
      codeVersion: "test",
      metadata: {}
    });
    ctx.dataset.benchLatencySpans = [hydrated(uuid(1)), hydrated(uuid(3))] as typeof ctx.dataset.benchLatencySpans;

    await store.deleteExpiredBenchLatencySpans({ ...PROJECT_SELECTOR, ids: [uuid(1), uuid(3)] });

    // uuid(3) was never in the table, so the database deleted only uuid(1); the window keeps uuid(3).
    expect(ctx.dataset.benchLatencySpans.map((span) => span.id)).toEqual([uuid(3)]);
  });

  it("surfaces a database failure as a named error, and the executor reports it with the rows it already deleted", async () => {
    const { store } = wire([row(1)], { failDeleteWith: "canceling statement due to statement timeout" });

    await expect(store.deleteExpiredBenchLatencySpans({ ...PROJECT_SELECTOR, ids: [uuid(1)] }))
      .rejects.toThrow(/bench_latency_spans retention delete failed: canceling statement due to statement timeout/);
    const result = await executeBenchSpanRetention(store, PROJECT_SELECTOR, { maxRows: 10 });
    expect(result).toMatchObject({ deletedRows: 0, stopReason: "failed" });
    expect(result.error).toMatch(/statement timeout/);
  });
});

interface HoldRow {
  hold_id: string;
  workspace_id: string;
  project_id: string | null;
  registry_id: string | null;
  candidate_id: string | null;
  artifact_pattern: string | null;
  created_at: string | null;
  expires_at: string | null;
}

function holdRow(index: number, overrides: Partial<HoldRow> = {}): HoldRow {
  return {
    hold_id: `bbbbbbbb-bbbb-4bbb-8bbb-${index.toString(16).padStart(12, "0")}`,
    workspace_id: WORKSPACE,
    project_id: PROJECT,
    registry_id: "table:bench_latency_spans",
    candidate_id: null,
    artifact_pattern: null,
    created_at: "2026-08-01T00:00:00+00:00",
    expires_at: null,
    ...overrides
  };
}

/**
 * Fetch double for `rpc/active_lifecycle_holds`. It evaluates the filters the reader emits
 * (`eq`, `is.null`, and the `or=(...)` project disjunction) plus `limit`, so a wrong filter shows
 * up as a wrong result, not only as a wrong URL.
 */
function holdWire(rows: HoldRow[], options: { failWith?: string } = {}) {
  const requests: WireRequest[] = [];
  const fetchDouble = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const params = [...url.searchParams.entries()];
    requests.push({
      method: (init?.method ?? "GET").toUpperCase(),
      path: url.pathname,
      params,
      prefer: new Headers(init?.headers).get("Prefer") ?? "",
      urlLength: url.href.length
    });
    if (options.failWith) {
      return new Response(JSON.stringify({ message: options.failWith, code: "57014" }), { status: 500 });
    }
    const test = (value: string | null, expression: string): boolean => {
      if (expression === "is.null") return value === null;
      if (expression.startsWith("eq.")) return value === expression.slice(3);
      throw new Error(`hold fetch double: unsupported filter ${expression}`);
    };
    let selected = rows.filter((candidate) => params.every(([key, raw]) => {
      if (key === "order" || key === "limit") return true;
      if (key === "or") {
        return raw.replace(/^\(|\)$/g, "").split(",").some((clause) => {
          const dot = clause.indexOf(".");
          return test(candidate[clause.slice(0, dot) as keyof HoldRow], clause.slice(dot + 1));
        });
      }
      return test(candidate[key as keyof HoldRow], raw);
    }));
    selected = [...selected].sort((left, right) => left.hold_id.localeCompare(right.hold_id));
    const limit = url.searchParams.get("limit");
    if (limit) selected = selected.slice(0, Number(limit));
    return new Response(JSON.stringify(selected), { status: 200, headers: { "content-type": "application/json" } });
  };
  const client = createClient("https://retention-test.supabase.co", FAKE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: fetchDouble as typeof fetch }
  });
  const store = new SupabaseHubStore(createDemoDataset(), {
    url: "https://retention-test.supabase.co",
    serviceRoleKey: FAKE_SERVICE_ROLE_KEY,
    client
  });
  return { store, requests };
}

// Review F1: the valve's hold authority is the durable ledger. These pin the request the reader
// sends to `public.active_lifecycle_holds()` (the same view the frozen SQL compactor enforces),
// its server-side scope narrowing, and that it throws instead of returning a partial list.
describe("Supabase durable lifecycle hold read", () => {
  it("asks the hold function for the project's own and workspace-wide holds only", async () => {
    const { store, requests } = holdWire([
      holdRow(1),
      holdRow(2, { project_id: null, registry_id: null, candidate_id: uuid(7) }),
      holdRow(3, { project_id: OTHER_PROJECT }),
      holdRow(4, { workspace_id: OTHER_WORKSPACE, project_id: null })
    ]);

    const holds = await store.listActiveLifecycleHolds({ workspaceId: WORKSPACE, projectId: PROJECT });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ method: "POST", path: "/rest/v1/rpc/active_lifecycle_holds" });
    expect(requests[0]!.params).toEqual([
      ["workspace_id", `eq.${WORKSPACE}`],
      ["or", `(project_id.is.null,project_id.eq.${PROJECT})`],
      ["order", "hold_id.asc"],
      ["limit", String(BENCH_SPAN_HOLD_READ_LIMIT)]
    ]);
    expect(holds).toEqual([
      {
        id: holdRow(1).hold_id,
        workspaceId: WORKSPACE,
        projectId: PROJECT,
        registryId: "table:bench_latency_spans",
        createdAt: "2026-08-01T00:00:00+00:00"
      },
      {
        id: holdRow(2).hold_id,
        workspaceId: WORKSPACE,
        candidateId: uuid(7),
        createdAt: "2026-08-01T00:00:00+00:00"
      }
    ]);
  });

  it("asks a workspace-level scope for workspace-wide holds, and system maintenance for every tenant's", async () => {
    const rows = [holdRow(1, { project_id: null }), holdRow(2), holdRow(3, { workspace_id: OTHER_WORKSPACE })];
    const workspaceLevel = holdWire(rows);
    await expect(workspaceLevel.store.listActiveLifecycleHolds({ workspaceId: WORKSPACE }))
      .resolves.toEqual([expect.objectContaining({ id: holdRow(1).hold_id, workspaceId: WORKSPACE })]);
    expect(workspaceLevel.requests[0]!.params.slice(0, 2)).toEqual([
      ["workspace_id", `eq.${WORKSPACE}`],
      ["project_id", "is.null"]
    ]);

    const system = holdWire(rows);
    const every = await system.store.listActiveLifecycleHolds({});
    expect(system.requests[0]!.params).toEqual([["order", "hold_id.asc"], ["limit", String(BENCH_SPAN_HOLD_READ_LIMIT)]]);
    expect(every.map((hold) => [hold.workspaceId, hold.projectId ?? null])).toEqual([
      [WORKSPACE, null],
      [WORKSPACE, PROJECT],
      [OTHER_WORKSPACE, PROJECT]
    ]);
  });

  it("throws on a database error instead of returning no holds", async () => {
    const { store } = holdWire([holdRow(1)], { failWith: "canceling statement due to statement timeout" });
    await expect(store.listActiveLifecycleHolds({ workspaceId: WORKSPACE, projectId: PROJECT }))
      .rejects.toThrow(/active lifecycle hold read failed: canceling statement due to statement timeout/);
  });

  it("throws when the read fills its row bound, since db-max-rows may have clipped it", async () => {
    const rows = Array.from({ length: BENCH_SPAN_HOLD_READ_LIMIT }, (_, index) => holdRow(index + 1));
    const { store } = holdWire(rows);
    await expect(store.listActiveLifecycleHolds({ workspaceId: WORKSPACE, projectId: PROJECT }))
      .rejects.toThrow(new RegExp(`may be truncated: it reached its ${BENCH_SPAN_HOLD_READ_LIMIT}-row bound`));

    const underBound = holdWire(rows.slice(1));
    await expect(underBound.store.listActiveLifecycleHolds({ workspaceId: WORKSPACE, projectId: PROJECT }))
      .resolves.toHaveLength(BENCH_SPAN_HOLD_READ_LIMIT - 1);
  });
});

describe("Supabase row-mappers and keyset edge cases", () => {
  it("cloneRow safely handles undefined", async () => {
    const { cloneRow } = await import("../src/supabase/row-mappers.js");
    expect(cloneRow(undefined)).toBeUndefined();
  });

  it("chunkArray handles NaN safely by defaulting to full array", async () => {
    const { chunkArray } = await import("../src/supabase/row-mappers.js");
    expect(chunkArray([1, 2], NaN)).toEqual([[1, 2]]);
  });
  
  it("refreshEventPageSize handles null env var safely", async () => {
    const { refreshEventPageSize } = await import("../src/supabase/keyset.js");
    expect(refreshEventPageSize({ SERAI_REFRESH_EVENT_PAGE_SIZE: null as any })).toBe(1000);
  });

  it("assertEventKeysetProgress handles missing previous sequence column gracefully", async () => {
    const { assertEventKeysetProgress } = await import("../src/supabase/keyset.js");
    expect(() => assertEventKeysetProgress(
      "table",
      [{ id: "1", sequence: "1" }],
      { id: "0" },
      ["sequence", "id"],
      true
    )).toThrow(/keyset cursor has an invalid sequence/);
  });
});
