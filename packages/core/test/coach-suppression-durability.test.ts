import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { createEmptyDataset } from "../src/store.js";
import { createSupabaseStoreContext, type SupabaseStoreContext } from "../src/supabase/context.js";
import { persistCoachSuppression } from "../src/supabase/repositories/coach-suppressions.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { CoachSuppression } from "../src/types.js";

const ids = {
  workspace: "11111111-1111-4111-8111-111111111111",
  project: "22222222-2222-4222-8222-222222222222",
  owner: "33333333-3333-4333-8333-333333333333",
  seat: "44444444-4444-4444-8444-444444444444",
  incoming: "55555555-5555-4555-8555-555555555555",
  durable: "66666666-6666-4666-8666-666666666666",
  winner: "77777777-7777-4777-8777-777777777777"
} as const;

const BINDING_READ_COLUMNS = "id, workspace_id";

interface RecordedFilter {
  kind: "eq" | "is";
  column: string;
  value: unknown;
}

interface RecordedQuery {
  table: string;
  operation?: "select" | "upsert";
  columns?: string;
  filters: RecordedFilter[];
  limits: number[];
}

interface PersistenceHarness {
  ctx: SupabaseStoreContext;
  queries: RecordedQuery[];
  upserts: Array<Record<string, unknown>>;
}

function createHarness(options: {
  durableLookups?: Array<Array<Record<string, unknown>>>;
  coachUpsertErrors?: Array<{ code?: string; message: string } | null>;
} = {}): PersistenceHarness {
  const queries: RecordedQuery[] = [];
  const upserts: Array<Record<string, unknown>> = [];
  let durableLookupIndex = 0;
  let coachUpsertIndex = 0;

  function makeBuilder(table: string) {
    const query: RecordedQuery = { table, filters: [], limits: [] };
    queries.push(query);
    let maybeSingle = false;
    const builder = {
      select(columns: string) {
        query.operation = "select";
        query.columns = columns;
        return builder;
      },
      eq(column: string, value: unknown) {
        query.filters.push({ kind: "eq", column, value });
        return builder;
      },
      is(column: string, value: unknown) {
        query.filters.push({ kind: "is", column, value });
        return builder;
      },
      order() {
        return builder;
      },
      limit(count: number) {
        query.limits.push(count);
        return builder;
      },
      maybeSingle() {
        maybeSingle = true;
        return builder;
      },
      upsert(row: Record<string, unknown>) {
        query.operation = "upsert";
        if (table === "coach_suppressions") {
          upserts.push(structuredClone(row));
          const error = options.coachUpsertErrors?.[coachUpsertIndex] ?? null;
          coachUpsertIndex += 1;
          return Promise.resolve({ error });
        }
        return Promise.resolve({ error: null });
      },
      then(onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
        let data: unknown = maybeSingle ? null : [];
        if (table === "workspaces") {
          data = { id: ids.workspace, owner_id: ids.owner, slug: "northwind" };
        } else if (table === "projects") {
          data = { id: ids.project, owner_id: ids.owner, slug: "serai" };
        } else if (table === "coach_suppressions" && query.columns === BINDING_READ_COLUMNS) {
          // The scope-binding read by id (assertRowScopeUnchanged): no row holds the incoming id.
          data = [];
        } else if (table === "coach_suppressions") {
          data = options.durableLookups?.[durableLookupIndex] ?? [];
          durableLookupIndex += 1;
        }
        return Promise.resolve({ data, error: null }).then(onFulfilled, onRejected);
      }
    };
    return builder;
  }

  const client = { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient;
  const store = new SupabaseHubStore(createEmptyDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client
  });
  return { ctx: createSupabaseStoreContext(store), queries, upserts };
}

function suppression(overrides: Partial<CoachSuppression> = {}): CoachSuppression {
  return {
    id: ids.incoming,
    workspaceId: ids.workspace,
    projectId: ids.project,
    scope: "project",
    ownerId: ids.owner,
    seatId: ids.seat,
    suggestionKey: "coach:skill-match:durability",
    signalClass: "skill-match",
    status: "dismissed",
    reasonCode: "not-relevant",
    createdBy: ids.owner,
    sourceReceiptIds: [],
    createdAt: "2026-07-11T08:00:00.000Z",
    updatedAt: "2026-07-12T08:00:00.000Z",
    ...overrides
  };
}

/** Natural-key lookups only; the scope-binding read by id is counted by bindingReads. */
function coachQueries(harness: PersistenceHarness): RecordedQuery[] {
  return harness.queries.filter((query) =>
    query.table === "coach_suppressions" && query.operation === "select" && query.columns !== BINDING_READ_COLUMNS);
}

function bindingReads(harness: PersistenceHarness): RecordedQuery[] {
  return harness.queries.filter((query) =>
    query.table === "coach_suppressions" && query.operation === "select" && query.columns === BINDING_READ_COLUMNS);
}

describe("coach suppression durable identity reconciliation", () => {
  it("re-dismisses an existing durable key with the durable id", async () => {
    const durableCreatedAt = "2026-07-01T08:00:00.000Z";
    const harness = createHarness({
      durableLookups: [[{ id: ids.durable, created_at: durableCreatedAt }]]
    });

    await persistCoachSuppression(harness.ctx, suppression());

    expect(harness.upserts).toHaveLength(1);
    expect(harness.upserts[0]).toMatchObject({
      id: ids.durable,
      status: "dismissed",
      created_at: durableCreatedAt,
      updated_at: "2026-07-12T08:00:00.000Z"
    });
  });

  it("preserves an accepted status flip when the durable row was dismissed", async () => {
    const harness = createHarness({
      durableLookups: [[{ id: ids.durable, created_at: "2026-07-01T08:00:00.000Z", status: "dismissed" }]]
    });

    await persistCoachSuppression(harness.ctx, suppression({ status: "accepted", reasonCode: "useful" }));

    expect(harness.upserts[0]).toMatchObject({ id: ids.durable, status: "accepted", reason_code: "useful" });
  });

  it("inserts with the incoming id when no durable row exists", async () => {
    const harness = createHarness({ durableLookups: [[]] });

    await persistCoachSuppression(harness.ctx, suppression());

    expect(harness.upserts).toHaveLength(1);
    expect(harness.upserts[0]?.id).toBe(ids.incoming);
  });

  it("reads the incoming id's scope binding once, and only when no durable row exists for the key", async () => {
    const fresh = createHarness({ durableLookups: [[]] });
    await persistCoachSuppression(fresh.ctx, suppression());
    expect(bindingReads(fresh).map((query) => query.filters)).toEqual([[{ kind: "eq", column: "id", value: ids.incoming }]]);

    const known = createHarness({ durableLookups: [[{ id: ids.durable, created_at: "2026-07-01T08:00:00.000Z" }]] });
    await persistCoachSuppression(known.ctx, suppression());
    expect(bindingReads(known)).toEqual([]);
  });

  it("heals one natural-key race by re-reading the winner and retrying once", async () => {
    const harness = createHarness({
      durableLookups: [[], [{ id: ids.winner, created_at: "2026-07-12T07:59:59.000Z" }]],
      coachUpsertErrors: [{
        code: "23505",
        message: "duplicate key value violates unique constraint \"coach_suppressions_key_unique\""
      }, null]
    });

    await persistCoachSuppression(harness.ctx, suppression({ status: "accepted" }));

    expect(coachQueries(harness)).toHaveLength(2);
    expect(harness.upserts).toHaveLength(2);
    expect(harness.upserts.map((row) => row.id)).toEqual([ids.incoming, ids.winner]);
    expect(harness.upserts[1]?.status).toBe("accepted");
  });

  it.each([
    ["a non-unique error", { code: "57014", message: "statement timeout" }],
    ["a different unique constraint", {
      code: "23505",
      message: "duplicate key value violates unique constraint \"coach_suppressions_pkey\""
    }]
  ])("rethrows %s without retrying", async (_label, error) => {
    const harness = createHarness({ durableLookups: [[]], coachUpsertErrors: [error] });

    await expect(persistCoachSuppression(harness.ctx, suppression())).rejects.toThrow(error.message);

    expect(coachQueries(harness)).toHaveLength(1);
    expect(harness.upserts).toHaveLength(1);
  });

  it.each([
    ["global and seatless", false, false],
    ["global and seat-scoped", false, true],
    ["project and seatless", true, false],
    ["project and seat-scoped", true, true]
  ])("uses the exact natural-key filters for %s", async (_label, withProject, withSeat) => {
    const harness = createHarness({ durableLookups: [[]] });
    const record = suppression({
      scope: withProject ? "project" : "global",
      ...(withProject ? { projectId: ids.project } : { projectId: undefined }),
      ...(withSeat ? { seatId: ids.seat } : { seatId: undefined })
    });

    await persistCoachSuppression(harness.ctx, record);

    const lookup = coachQueries(harness)[0];
    expect(lookup?.columns).toBe("id,created_at");
    expect(lookup?.limits).toEqual([1]);
    expect(lookup?.filters).toContainEqual({ kind: "eq", column: "workspace_id", value: ids.workspace });
    expect(lookup?.filters).toContainEqual({
      kind: withProject ? "eq" : "is",
      column: "project_id",
      value: withProject ? ids.project : null
    });
    expect(lookup?.filters).toContainEqual({ kind: "eq", column: "suggestion_key", value: record.suggestionKey });
    expect(lookup?.filters).toContainEqual({
      kind: withSeat ? "eq" : "is",
      column: "seat_id",
      value: withSeat ? ids.seat : null
    });
  });
});
