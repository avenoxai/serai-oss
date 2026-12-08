import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { createEmptyDataset } from "../src/store.js";
import { createSupabaseStoreContext } from "../src/supabase/context.js";
import {
  selectSkillForgeObservationRowsKeyset
} from "../src/supabase/repositories/skills.js";
import { deterministicUuid, type DbRecord } from "../src/supabase/row-mappers.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { SkillOutcomeEvent, SkillUsageRecord } from "../src/types.js";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
const PROJECT_ID = "00000000-0000-4000-8000-000000000002";
const OWNER_ID = "00000000-0000-4000-8000-000000000003";

interface RecordedUpsert {
  table: string;
  row: DbRecord;
  options?: { onConflict?: string; ignoreDuplicates?: boolean };
}

function skillUsageDurableRow(record: SkillUsageRecord): DbRecord {
  return {
    id: deterministicUuid(`skill-usage:${record.id}`),
    workspace_id: WORKSPACE_ID,
    project_id: PROJECT_ID,
    owner_id: OWNER_ID,
    scope: "project",
    skill_id: deterministicUuid(`skill:${record.skillId}`),
    name: record.name,
    origin: record.origin,
    lifecycle_state: record.lifecycleState,
    agent_created: record.agentCreated,
    pinned: record.pinned,
    view_count: record.viewCount,
    use_count: record.useCount,
    patch_count: record.patchCount,
    outcomes: record.outcomes ?? {},
    last_outcome_at: record.lastOutcomeAt ?? null,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
    last_viewed_at: record.lastViewedAt ?? null,
    last_used_at: record.lastUsedAt ?? null,
    last_patched_at: record.lastPatchedAt ?? null,
    archived_at: record.archivedAt ?? null,
    metadata: record.metadata ?? {}
  };
}

function skillOutcomeDurableRow(event: SkillOutcomeEvent): DbRecord {
  return {
    id: deterministicUuid(`skill-outcome-event:${event.id}`),
    workspace_id: WORKSPACE_ID,
    project_id: PROJECT_ID,
    owner_id: OWNER_ID,
    scope: "project",
    skill_id: deterministicUuid(`skill:${event.skillId}`),
    outcome: event.outcome,
    recorded_at: event.recordedAt,
    session_id: null,
    run_id: null,
    receipt_id: null,
    inferred: event.inferred,
    note: event.note ?? null,
    created_at: event.createdAt
  };
}

function createClient(initialRows: Record<string, DbRecord[]> = {}) {
  const tableRows = new Map(
    Object.entries(initialRows).map(([table, rows]) => [table, rows.map((row) => ({ ...row }))])
  );
  const upserts: RecordedUpsert[] = [];
  const selects: Array<{ table: string; columns: string }> = [];
  const cursorFilters: string[] = [];
  let rangeCalls = 0;

  function makeBuilder(table: string) {
    let single = false;
    let limit: number | undefined;
    const equality = new Map<string, unknown>();
    const orders: Array<{ column: string; ascending: boolean }> = [];
    let cursor: { createdAt: string; id: string } | undefined;

    const rows = () => {
      let data = (tableRows.get(table) ?? []).filter((row) =>
        [...equality.entries()].every(([column, value]) => row[column] === value)
      );
      if (cursor) {
        data = data.filter((row) => {
          const createdAt = String(row.created_at);
          return createdAt > cursor!.createdAt ||
            (createdAt === cursor!.createdAt && String(row.id) > cursor!.id);
        });
      }
      if (orders.length > 0) {
        data = [...data].sort((left, right) => {
          for (const order of orders) {
            const comparison = String(left[order.column]).localeCompare(String(right[order.column]));
            if (comparison !== 0) return order.ascending ? comparison : -comparison;
          }
          return 0;
        });
      }
      return limit === undefined ? data : data.slice(0, limit);
    };

    const result = () => {
      if (single && table === "workspaces") {
        return { data: { id: WORKSPACE_ID, owner_id: OWNER_ID, slug: "demo" }, error: null };
      }
      if (single && table === "projects") {
        return { data: { id: PROJECT_ID, workspace_id: WORKSPACE_ID, owner_id: OWNER_ID, slug: "serai" }, error: null };
      }
      return { data: single ? rows()[0] ?? null : rows(), error: null };
    };

    const builder: Record<string, unknown> = {
      select: (columns = "*") => {
        selects.push({ table, columns });
        return builder;
      },
      eq: (column: string, value: unknown) => {
        equality.set(column, value);
        return builder;
      },
      is: (column: string, value: unknown) => {
        equality.set(column, value);
        return builder;
      },
      or: (filter: string) => {
        cursorFilters.push(filter);
        const match = /^created_at\.gt\.([^,]+),and\(created_at\.eq\.([^,]+),id\.gt\.([^)]+)\)$/.exec(filter);
        if (!match || match[1] !== match[2]) throw new Error(`Unexpected keyset filter: ${filter}`);
        cursor = { createdAt: match[1]!, id: match[3]! };
        return builder;
      },
      order: (column: string, options?: { ascending?: boolean }) => {
        orders.push({ column, ascending: options?.ascending ?? true });
        return builder;
      },
      limit: (count: number) => {
        limit = count;
        return builder;
      },
      range: () => {
        rangeCalls += 1;
        return builder;
      },
      abortSignal: () => builder,
      maybeSingle: () => {
        single = true;
        return builder;
      },
      upsert: (
        row: DbRecord,
        options?: { onConflict?: string; ignoreDuplicates?: boolean }
      ) => {
        upserts.push({ table, row: { ...row }, options });
        const current = tableRows.get(table) ?? [];
        const index = table === "skill_usage_records"
          ? current.findIndex((item) =>
              item.workspace_id === row.workspace_id && item.skill_id === row.skill_id
            )
          : current.findIndex((item) => item.id === row.id);
        if (index >= 0) current[index] = { ...row };
        else current.push({ ...row });
        tableRows.set(table, current);
        return Promise.resolve({ data: row, error: null });
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(result()).then(onFulfilled, onRejected)
    };
    return builder;
  }

  return {
    client: { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient,
    upserts,
    selects,
    cursorFilters,
    rangeCalls: () => rangeCalls
  };
}

function firstSkillUsage(): SkillUsageRecord {
  const record = createDemoDataset().skillUsage[0];
  if (!record) throw new Error("Demo dataset is missing skill usage.");
  return record;
}

function createStore(client: SupabaseClient) {
  return new SupabaseHubStore(createDemoDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("skill usage durable delta guard", () => {
  it("skips identical forced replays before and after persisting a real outcome delta", async () => {
    const baseline = firstSkillUsage();
    const fake = createClient({ skill_usage_records: [skillUsageDurableRow(baseline)] });
    const store = createStore(fake.client);
    const record = store.snapshot().skillUsage[0]!;

    store.appendSkillUsage(record, { forcePersist: true });
    await store.flush();
    expect(fake.upserts.filter((call) => call.table === "skill_usage_records")).toHaveLength(0);

    record.outcomes = { helped: 0, neutral: 1, misled: 0, stale: 0 };
    record.lastOutcomeAt = "2026-07-24T00:00:00.000Z";
    record.updatedAt = "2026-07-24T00:00:00.000Z";
    store.appendSkillUsage(record, { forcePersist: true });
    await store.flush();

    const writes = fake.upserts.filter((call) => call.table === "skill_usage_records");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.row).toMatchObject({
      outcomes: { helped: 0, neutral: 1, misled: 0, stale: 0 },
      last_outcome_at: "2026-07-24T00:00:00.000Z"
    });

    store.appendSkillUsage(record, { forcePersist: true });
    await store.flush();
    expect(fake.upserts.filter((call) => call.table === "skill_usage_records")).toHaveLength(1);
  });

  it("collapses one closeout batch to the newest cumulative row per skill", async () => {
    const baseline = firstSkillUsage();
    const fake = createClient({ skill_usage_records: [skillUsageDurableRow(baseline)] });
    const store = createStore(fake.client);
    const first = {
      ...store.snapshot().skillUsage[0]!,
      outcomes: { helped: 0, neutral: 1, misled: 0, stale: 0 },
      lastOutcomeAt: "2026-07-24T00:00:00.000Z",
      updatedAt: "2026-07-24T00:00:00.000Z"
    };
    const latest = {
      ...first,
      outcomes: { helped: 1, neutral: 1, misled: 0, stale: 0 },
      lastOutcomeAt: "2026-07-24T00:01:00.000Z",
      updatedAt: "2026-07-24T00:01:00.000Z"
    };

    store.appendSkillUsage(first, { forcePersist: true });
    store.appendSkillUsage(latest, { forcePersist: true });
    await store.flush();

    const writes = fake.upserts.filter((call) => call.table === "skill_usage_records");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.row).toMatchObject({
      outcomes: { helped: 1, neutral: 1, misled: 0, stale: 0 },
      last_outcome_at: "2026-07-24T00:01:00.000Z"
    });
  });

  it("skips a durably identical outcome-event replay but restores a missing row", async () => {
    vi.stubEnv("SERAI_SCHEMA_V2_WRITES", "1");
    const event: SkillOutcomeEvent = {
      id: "skill_outcome_delta_guard",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      skillId: "skill_serai_skill_forge",
      outcome: "neutral",
      recordedAt: "2026-07-24T00:00:00.000Z",
      inferred: false,
      createdAt: "2026-07-24T00:00:00.000Z"
    };
    const seed = createDemoDataset();
    seed.skillOutcomeEvents = [event];

    const identical = createClient({ skill_outcome_events: [skillOutcomeDurableRow(event)] });
    const identicalStore = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: identical.client
    });
    identicalStore.appendSkillOutcomeEvent(event, { forcePersist: true });
    await identicalStore.flush();
    expect(identical.upserts.filter((call) => call.table === "skill_outcome_events")).toHaveLength(0);

    const missing = createClient();
    const missingStore = new SupabaseHubStore(seed, {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: missing.client
    });
    missingStore.appendSkillOutcomeEvent(event, { forcePersist: true });
    await missingStore.flush();
    expect(missing.upserts.filter((call) => call.table === "skill_outcome_events")).toHaveLength(1);
  });
});

describe("skill forge observation keyset paging", () => {
  it("returns the same rows in the same order as the old OFFSET fixture", async () => {
    const fixture: DbRecord[] = [
      { id: "obs_d", workspace_id: WORKSPACE_ID, created_at: "2026-07-24T00:02:00.000Z" },
      { id: "obs_b", workspace_id: WORKSPACE_ID, created_at: "2026-07-24T00:01:00.000Z" },
      { id: "obs_a", workspace_id: WORKSPACE_ID, created_at: "2026-07-24T00:01:00.000Z" },
      { id: "obs_e", workspace_id: WORKSPACE_ID, created_at: "2026-07-24T00:03:00.000Z" },
      { id: "obs_c", workspace_id: WORKSPACE_ID, created_at: "2026-07-24T00:02:00.000Z" }
    ];
    const expectedOffsetOrder = [...fixture].sort((left, right) =>
      String(left.created_at).localeCompare(String(right.created_at)) ||
      String(left.id).localeCompare(String(right.id))
    );
    const fake = createClient({ skill_forge_observations: fixture });
    const store = new SupabaseHubStore(createEmptyDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: fake.client
    });

    const rows = await selectSkillForgeObservationRowsKeyset(
      createSupabaseStoreContext(store),
      "*",
      (query) => query.eq("workspace_id", WORKSPACE_ID),
      2
    );

    expect(rows).toEqual(expectedOffsetOrder);
    expect(fake.rangeCalls()).toBe(0);
    expect(fake.cursorFilters).toHaveLength(2);
    expect(fake.selects.filter((call) => call.table === "skill_forge_observations"))
      .toEqual([{ table: "skill_forge_observations", columns: "*" }, { table: "skill_forge_observations", columns: "*" }, { table: "skill_forge_observations", columns: "*" }]);
  });
});
