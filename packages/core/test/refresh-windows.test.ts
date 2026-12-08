import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { getDatasetHydrationDiagnostics, InMemoryHubStore } from "../src/store.js";
import { mergeRunEventsById } from "../src/supabase/refresh.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { HubDataset, RunEventRecord } from "../src/types.js";

interface WindowQueryTrace {
  table: string;
  filters: Array<{ method: "eq" | "gt"; column: string; value: unknown }>;
  orders: Array<{ column: string; ascending: boolean }>;
  limit?: number;
  ranges: Array<{ from: number; to: number }>;
}

function hookEventRow(index: number): Record<string, unknown> {
  return {
    id: `hook_window_${index}`,
    workspace_id: "ws_demo",
    project_id: null,
    actor_id: "agent_codex",
    surface: "codex",
    event_name: "PreToolUse",
    decision: "allow",
    reason: "test window row",
    created_at: `2026-07-11T00:00:${String(index).padStart(2, "0")}.000Z`,
    metadata: {}
  };
}

function makeWindowClient(
  rowsByTable: Record<string, Record<string, unknown>[]>,
  traces: WindowQueryTrace[] = [],
  activeTuningRows?: Record<string, unknown>[]
): SupabaseClient {
  function makeBuilder(table: string) {
    let single = false;
    const trace: WindowQueryTrace = { table, filters: [], orders: [], ranges: [] };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        trace.filters.push({ method: "eq", column, value });
        return builder;
      },
      is: () => builder,
      or: () => builder,
      gt: (column: string, value: unknown) => {
        trace.filters.push({ method: "gt", column, value });
        return builder;
      },
      in: () => builder,
      order: (column: string, options?: { ascending?: boolean }) => {
        trace.orders.push({ column, ascending: options?.ascending !== false });
        return builder;
      },
      limit: (limit: number) => {
        trace.limit = limit;
        return builder;
      },
      range: (from: number, to: number) => {
        trace.ranges.push({ from, to });
        return builder;
      },
      abortSignal: () => builder,
      maybeSingle: () => {
        single = true;
        return builder;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
        const sourceRows = table === "workspace_tuning_overrides" && activeTuningRows &&
          trace.filters.some((filter) => filter.column === "status" && filter.value === "active")
          ? activeTuningRows : rowsByTable[table] ?? [];
        // Return the order and cursor that this HTTP-builder fixture records. Previously it
        // returned seed order even for an ascending watched-run query, hiding reversed pages.
        const queriedRows = sourceRows.filter((row) => trace.filters.every((filter) => {
          const value = row[filter.column] as string | number;
          const expected = filter.value as string | number;
          return filter.method === "eq" ? value === expected : value > expected;
        })).sort((left, right) => {
          for (const order of trace.orders) {
            const a = left[order.column] as string | number;
            const b = right[order.column] as string | number;
            if (a === b) continue;
            const comparison = a < b ? -1 : 1;
            return order.ascending ? comparison : -comparison;
          }
          return 0;
        });
        const unbounded = single
          ? table === "workspaces"
            ? { id: "ws_demo", owner_id: "owner_demo", slug: "northwind" }
            : table === "projects"
              ? { id: "proj_serai", workspace_id: "ws_demo", owner_id: "owner_demo", slug: "serai" }
            : null
          : queriedRows;
        const data = !single && trace.limit !== undefined
          ? (unbounded as Record<string, unknown>[]).slice(0, trace.limit)
          : unbounded;
        traces.push(trace);
        return Promise.resolve({ data, error: null }).then(onFulfilled, onRejected);
      }
    };
    return builder;
  }

  return { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient;
}

function makeStore(
  hookEvents: Record<string, unknown>[],
  options: {
    seed?: HubDataset;
    rowsByTable?: Record<string, Record<string, unknown>[]>;
    traces?: WindowQueryTrace[];
    activeTuningRows?: Record<string, unknown>[];
  } = {}
): SupabaseHubStore {
  return new SupabaseHubStore(options.seed ?? createDemoDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: makeWindowClient({ ...options.rowsByTable, hook_events: hookEvents }, options.traces, options.activeTuningRows)
  });
}

function workspaceMemberRow(index = 0): Record<string, unknown> {
  return {
    id: `member_window_${index}`,
    workspace_id: "ws_demo",
    user_id: "user_demo",
    invite_email: null,
    role: "owner",
    status: "active",
    invited_by: null,
    seat_template_key: null,
    seat_template_id: null,
    created_at: "2026-07-11T00:00:00.000Z",
    updated_at: "2026-07-11T00:00:00.000Z",
    disabled_at: null
  };
}

function workspaceRow(): Record<string, unknown> {
  return {
    id: "ws_demo",
    owner_id: "owner_demo",
    slug: "northwind",
    name: "Northwind",
    default_sharing_mode: "restricted",
    settings: {},
    created_at: "2026-07-11T00:00:00.000Z"
  };
}

function runEventRow(event: RunEventRecord): Record<string, unknown> {
  return {
    id: event.id,
    workspace_id: event.workspaceId,
    project_id: event.projectId ?? null,
    scope: event.scope,
    run_id: event.runId,
    sequence: event.sequence,
    actor_id: event.actorId ?? null,
    surface: event.surface ?? null,
    event_type: event.eventType,
    occurred_at: event.occurredAt,
    safe_payload: event.safePayload ?? {},
    metadata: event.metadata ?? {}
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Supabase hydration window saturation", () => {
  it("hydrates a watched run from its cursor with the established hard event bound", async () => {
    vi.stubEnv("SERAI_REFRESH_EVENT_WINDOW", "2");
    const memory = new InMemoryHubStore(createDemoDataset());
    const started = memory.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "Bound one run-scoped watch refresh"
    });
    for (const eventType of ["ContextCompiled", "ToolRequested", "ToolResult"] as const) {
      memory.recordRunEvent({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        runId: started.run.id,
        actorId: "agent_codex",
        surface: "codex",
        eventType
      });
    }
    const seed = memory.snapshot();
    const authoritativeEvents = seed.runEvents
      .filter((event) => event.runId === started.run.id)
      .sort((left, right) => right.sequence - left.sequence);
    const foreignEventIds = seed.runEvents
      .filter((event) => event.runId !== started.run.id)
      .map((event) => event.id);
    expect(foreignEventIds.length).toBeGreaterThan(0);
    const traces: WindowQueryTrace[] = [];
    const store = makeStore([], {
      seed,
      rowsByTable: { run_events: authoritativeEvents.map(runEventRow) },
      traces
    });

    const dataset = await store.refresh(
      { workspaceId: "ws_demo", projectId: "proj_serai", runId: started.run.id, sinceSequence: 1 },
      { sections: ["executionEvents"] }
    );

    // The READ stays inside the hard bound...
    const runEventTrace = traces.find((trace) => trace.table === "run_events");
    expect(runEventTrace).toMatchObject({
      filters: expect.arrayContaining([
        { method: "eq", column: "run_id", value: started.run.id },
        { method: "gt", column: "sequence", value: 1 }
      ]),
      orders: [
        { column: "sequence", ascending: true },
        { column: "occurred_at", ascending: true },
        { column: "id", ascending: true }
      ],
      limit: 2,
      ranges: []
    });
    // ...and every windowed row lands in the snapshot exactly once.
    const windowedIds = authoritativeEvents.filter((event) => event.sequence > 1)
      .sort((left, right) => left.sequence - right.sequence).slice(0, 2).map((event) => event.id);
    for (const id of windowedIds) {
      expect(dataset.runEvents.filter((event) => event.id === id)).toHaveLength(1);
    }
    // A run-scoped read is a bounded suffix for ONE run, not a workspace
    // window: it must never delete another run's rows from the snapshot.
    // Replacing the facet here is a silent data loss, not a refresh.
    for (const id of foreignEventIds) {
      expect(dataset.runEvents.some((event) => event.id === id)).toBe(true);
    }
  });

  it("keeps an unscoped run_events read authoritative — it still replaces the facet", async () => {
    const memory = new InMemoryHubStore(createDemoDataset());
    const started = memory.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      task: "Unscoped refresh replaces"
    });
    memory.recordRunEvent({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      runId: started.run.id,
      actorId: "agent_codex",
      surface: "codex",
      eventType: "ContextCompiled"
    });
    const seed = memory.snapshot();
    const survivor = seed.runEvents.find((event) => event.runId === started.run.id)!;
    const store = makeStore([], { seed, rowsByTable: { run_events: [runEventRow(survivor)] } });

    const dataset = await store.refresh(
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      { sections: ["executionEvents"] }
    );

    // Without a runId the read IS the workspace window, so it stays the whole
    // truth — merging there would resurrect rows the window deliberately drops.
    expect(dataset.runEvents.map((event) => event.id)).toEqual([survivor.id]);
  });

  it("flags a facet table that returns exactly the resolved window", async () => {
    vi.stubEnv("SERAI_REFRESH_EVENT_WINDOW", "3");
    const store = makeStore(Array.from({ length: 3 }, (_unused, index) => hookEventRow(index)));

    const dataset = await store.refresh({ workspaceId: "ws_demo" }, { sections: ["host"] });

    expect(store.lastHydrationDegrade).toMatchObject({
      facets: [],
      windowSaturated: ["hook_events"]
    });
    expect(getDatasetHydrationDiagnostics(dataset)?.tables).toContainEqual(expect.objectContaining({
      table: "hook_events",
      status: "windowed",
      returned: 3,
      window: 3
    }));
  });

  it("does not flag an under-limit facet and reports it complete", async () => {
    vi.stubEnv("SERAI_REFRESH_EVENT_WINDOW", "3");
    const store = makeStore(Array.from({ length: 2 }, (_unused, index) => hookEventRow(index)));

    const dataset = await store.refresh({ workspaceId: "ws_demo" }, { sections: ["host"] });

    expect(store.lastHydrationDegrade).toBeUndefined();
    expect(getDatasetHydrationDiagnostics(dataset)?.tables).toContainEqual(expect.objectContaining({
      table: "hook_events",
      status: "complete",
      returned: 2,
      window: 3
    }));
  });

  it("does not count a full point-read limit as hydration window saturation", async () => {
    const store = makeStore([], {
      rowsByTable: { workspaces: [workspaceRow()] }
    });

    const dataset = await store.refresh({ workspaceId: "ws_demo" }, { sections: ["kernel"] });

    expect(store.lastHydrationDegrade).toBeUndefined();
    expect(getDatasetHydrationDiagnostics(dataset)?.tables).toContainEqual(expect.objectContaining({
      table: "workspaces",
      status: "windowed",
      returned: 1,
      window: 1,
      countsAsSaturation: false
    }));
  });

  it("still counts a full windowed read when warnOnFull is unset", async () => {
    vi.stubEnv("SERAI_REFRESH_ROW_WINDOW", "1");
    const store = makeStore([], {
      rowsByTable: { workspace_members: [workspaceMemberRow()] }
    });

    const dataset = await store.refresh(
      { workspaceId: "ws_demo" },
      { sections: ["kernel"], quietDegrade: true }
    );

    expect(store.lastHydrationDegrade).toMatchObject({
      facets: [],
      windowSaturated: ["workspace_members"]
    });
    expect(getDatasetHydrationDiagnostics(dataset)?.tables).toContainEqual(expect.objectContaining({
      table: "workspace_members",
      status: "windowed",
      returned: 1,
      window: 1,
      countsAsSaturation: true
    }));
  });
});

describe("SupabaseHubStore.refresh", () => {
  it("uses the sessions table override ahead of the global row window", async () => {
    vi.stubEnv("SERAI_REFRESH_ROW_WINDOW", "7");
    vi.stubEnv("SERAI_REFRESH_ROW_WINDOW_SESSIONS", "5");
    const traces: WindowQueryTrace[] = [];
    const store = makeStore([], { traces });

    await store.refresh(
      { workspaceId: "ws_demo" },
      { sections: ["kernel"], quietDegrade: true }
    );

    expect(traces.find((trace) => trace.table === "sessions")?.limit).toBe(5);
    expect(traces.find((trace) => trace.table === "workspace_members")?.limit).toBe(7);
  });

  it("keeps truncation bookkeeping but suppresses the warning for a quiet refresh", async () => {
    vi.stubEnv("SERAI_REFRESH_ROW_WINDOW", "1");
    const store = makeStore([], {
      rowsByTable: { workspace_members: [workspaceMemberRow()] }
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await store.refresh(
        { workspaceId: "ws_demo" },
        { sections: ["kernel"], quietDegrade: true }
      );

      expect(warn).not.toHaveBeenCalled();
      expect(store.lastHydrationDegrade).toMatchObject({
        facets: [],
        windowSaturated: ["workspace_members"]
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("restores truncation warnings after a quiet refresh on the same store", async () => {
    vi.stubEnv("SERAI_REFRESH_ROW_WINDOW", "1");
    const store = makeStore([], {
      rowsByTable: { workspace_members: [workspaceMemberRow()] }
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await store.refresh(
        { workspaceId: "ws_demo" },
        { sections: ["kernel"], quietDegrade: true }
      );
      expect(warn).not.toHaveBeenCalled();

      await store.refresh({ workspaceId: "ws_demo" }, { sections: ["kernel"] });

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        "[serai] refresh workspace_members: fetched 1 rows; results may be truncated"
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("warns when a non-quiet refresh fills the row window", async () => {
    vi.stubEnv("SERAI_REFRESH_ROW_WINDOW", "1");
    const store = makeStore([], {
      rowsByTable: { workspace_members: [workspaceMemberRow()] }
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await store.refresh({ workspaceId: "ws_demo" }, { sections: ["kernel"] });

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        "[serai] refresh workspace_members: fetched 1 rows; results may be truncated"
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("does not warn when a non-quiet refresh stays below the row window", async () => {
    vi.stubEnv("SERAI_REFRESH_ROW_WINDOW", "2");
    const store = makeStore([], {
      rowsByTable: { workspace_members: [workspaceMemberRow()] }
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await store.refresh({ workspaceId: "ws_demo" }, { sections: ["kernel"] });

      expect(warn).not.toHaveBeenCalled();
      expect(store.lastHydrationDegrade).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("mergeRunEventsById", () => {
  const event = (id: string, runId: string, sequence: number, eventType = "ContextCompiled"): RunEventRecord => ({
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    runId,
    sequence,
    actorId: "agent_codex",
    surface: "codex",
    eventType: eventType as RunEventRecord["eventType"],
    status: "running",
    safePayload: {},
    occurredAt: `2026-07-11T00:00:0${sequence}.000Z`
  });

  it("returns a copy of the existing rows when nothing arrives", () => {
    const existing = [event("a", "run-a", 1)];
    const merged = mergeRunEventsById(existing, []);
    expect(merged).toEqual(existing);
    expect(merged).not.toBe(existing);
  });

  it("appends genuinely new rows in read order", () => {
    const merged = mergeRunEventsById([event("a", "run-a", 1)], [event("b", "run-a", 2), event("c", "run-a", 3)]);
    expect(merged.map((item) => item.id)).toEqual(["a", "b", "c"]);
  });

  it("upserts a same-id row in place rather than duplicating or reordering it", () => {
    const merged = mergeRunEventsById(
      [event("a", "run-a", 1), event("b", "run-a", 2), event("c", "run-a", 3)],
      [event("b", "run-a", 2, "ToolResult")]
    );
    expect(merged.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(merged[1]!.eventType).toBe("ToolResult");
  });

  it("never drops another run's rows — the whole point of the merge", () => {
    const merged = mergeRunEventsById(
      [event("x", "run-other", 7), event("a", "run-a", 1)],
      [event("b", "run-a", 2)]
    );
    expect(merged.map((item) => item.id)).toEqual(["x", "a", "b"]);
  });

  it("keeps the scoped run's rows at or below the caller cursor", () => {
    // A cursor-bounded read returns only sequence > cursor; the earlier rows
    // are still real history and must survive the refresh.
    const merged = mergeRunEventsById([event("a", "run-a", 1)], [event("b", "run-a", 2)]);
    expect(merged.find((item) => item.sequence === 1)).toBeDefined();
  });

  it("is idempotent across a repeated identical read", () => {
    const existing = [event("a", "run-a", 1)];
    const incoming = [event("b", "run-a", 2)];
    const once = mergeRunEventsById(existing, incoming);
    const twice = mergeRunEventsById(once, incoming);
    expect(twice).toEqual(once);
  });

  it("survives iterated repairs of different runs — iteration N keeps iteration N-1", () => {
    // The conductor repairs several gapped lane runs in one tick. Replacing the
    // facet made each iteration destroy the previous one's repair.
    let dataset: RunEventRecord[] = [event("seed", "run-parent", 1)];
    dataset = mergeRunEventsById(dataset, [event("a1", "run-a", 4), event("a2", "run-a", 5)]);
    dataset = mergeRunEventsById(dataset, [event("b1", "run-b", 9)]);
    dataset = mergeRunEventsById(dataset, [event("c1", "run-c", 2)]);
    expect(dataset.map((item) => item.id)).toEqual(["seed", "a1", "a2", "b1", "c1"]);
    expect(new Set(dataset.map((item) => item.runId))).toEqual(
      new Set(["run-parent", "run-a", "run-b", "run-c"])
    );
  });

  it("deduplicates a row repeated inside one incoming batch", () => {
    const merged = mergeRunEventsById([], [event("a", "run-a", 1), event("a", "run-a", 1, "ToolResult")]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.eventType).toBe("ToolResult");
  });
});


describe("cold workspace tuning hydration", () => {
  it.each(["tuning", "governance"] as const)("%s preserves an active revision outside the history window", async (section) => {
    vi.stubEnv("SERAI_REFRESH_ROW_WINDOW_WORKSPACE_TUNING_OVERRIDES", "2");
    const row = (id: string, revision: number, status: string, workspace = "ws_demo") => ({
      id, workspace_id: workspace, revision, status,
      values: { "approvals.gateRequestTtlMinutes": 20, "approvals.gateGrantTtlMinutes": 10 },
      proposed_by: "agent_codex", proposed_at: "2026-09-22T00:00:00.000Z"
    });
    const traces: WindowQueryTrace[] = [];
    const store = makeStore([], { traces, rowsByTable: { workspace_tuning_overrides: [
      row("newest", 5, "proposed"), row("newer", 4, "rejected"),
      row("active", 1, "active"), row("other-workspace", 8, "active", "ws_other")
    ] } });
    const snapshot = await store.refresh({ workspaceId: "ws_demo" }, { sections: [section] });
    expect(snapshot.workspaceTuningOverrides.map((item) => item.id)).toEqual(["newest", "newer", "active"]);
    expect(snapshot.workspaceTuningOverrides.find((item) => item.id === "active")?.values)
      .toMatchObject({ "approvals.gateRequestTtlMinutes": 20 });
    const activeRead = traces.find((trace) => trace.table === "workspace_tuning_overrides" &&
      trace.filters.some((filter) => filter.column === "status" && filter.value === "active"));
    expect(activeRead?.limit).toBe(1);
    if (section === "tuning") expect(traces.some((trace) => trace.table === "tool_call_receipts")).toBe(false);
  });

  it("deduplicates the active row when it is also inside the history window", async () => {
    const store = makeStore([], { rowsByTable: { workspace_tuning_overrides: [{
      id: "active", workspace_id: "ws_demo", revision: 1, status: "active", values: {},
      proposed_by: "agent_codex", proposed_at: "2026-09-22T00:00:00.000Z"
    }] } });
    const snapshot = await store.refresh({ workspaceId: "ws_demo" }, { sections: ["tuning"] });
    expect(snapshot.workspaceTuningOverrides.map((item) => item.id)).toEqual(["active"]);
  });

  it.each([false, true])(
    "uses the active point read after activation changes during hydration (cleared=%s)",
    async (cleared) => {
      const row = (id: string, revision: number) => ({
        id, workspace_id: "ws_demo", revision, status: "active", values: {},
        proposed_by: "agent_codex", proposed_at: "2026-09-22T00:00:00.000Z"
      });
      const store = makeStore([], {
        rowsByTable: { workspace_tuning_overrides: [row("previous", 5)] },
        activeTuningRows: cleared ? [] : [row("current", 1)]
      });
      const snapshot = await store.refresh({ workspaceId: "ws_demo" }, { sections: ["tuning"] });
      expect(snapshot.workspaceTuningOverrides.map((item) => item.id)).toEqual(cleared ? [] : ["current"]);
    }
  );
});
