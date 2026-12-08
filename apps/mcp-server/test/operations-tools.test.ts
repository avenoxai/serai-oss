import { describe, expect, it } from "vitest";

// Functional handler tests for the Operations Layer v1 MCP tools (hub_dataset_* /
// hub_operation_*, ADR adr-operations-layer-v1.md): pull each deferred handler out of the
// toolLoader and invoke it against the demo runtime store — the same wiring
// hub_load_tools("operations") materializes for a live MCP client. Writes route through
// invokeGovernedMcpTool (needs_approval → decideApproval → approvalId re-invoke); reads hit the
// store directly. Demo mode must be set BEFORE the server-context import constructs the store.
process.env.SERAI_RUNTIME_MODE = "demo";
process.env.SERAI_STORE_PATH = "";
process.env.SUPABASE_URL = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";
process.env.SUPABASE_SERVICE_ROLE_KEY = "";
process.env.SERAI_HUB_TOKEN_SECRET = "";
process.env.SUPABASE_JWT_SECRET = "";

const { toolLoader, getRuntimeStore } = await import("../src/server-context.js");
const runtimeStore = getRuntimeStore();
const { registerOperationsTools } = await import("../src/tools/operations.js");
const { registerWorkflowsTools } = await import("../src/tools/workflows.js");
registerOperationsTools();
registerWorkflowsTools();

const OPERATIONS_TOOLS = [
  "hub_dataset_list",
  "hub_dataset_describe",
  "hub_dataset_query",
  "hub_dataset_create",
  "hub_dataset_update",
  "hub_dataset_ingest",
  "hub_dataset_void_ingest",
  "hub_operation_list",
  "hub_operation_brief",
  "hub_operation_create",
  "hub_operation_update",
  "hub_operation_set_status",
  "hub_operation_link_dataset",
  "hub_operation_cycle_open",
  "hub_operation_cycle_close",
  "hub_operation_cycle_abandon"
] as const;

async function invoke(name: string, input: Record<string, unknown>): Promise<any> {
  const entry = toolLoader.getEntry(name);
  expect(entry, `tool ${name} is not registered with the loader`).toBeDefined();
  const response = await entry!.handler(input);
  return JSON.parse(response.content[0].text);
}

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

it("publishes the timestamp contract for operation cycle windows", () => {
  expect(toolLoader.getEntry("hub_operation_cycle_open")?.description).toMatch(
    /dueAt, windowStart, and windowEnd must be ISO-8601 timestamps with a zone/
  );
});

// The governed dance against the shared demo store: gate → approve (owner override) → re-invoke.
async function invokeApproved(name: string, input: Record<string, unknown>, reason: string): Promise<any> {
  const gated = await invoke(name, input);
  expect(gated.decision, JSON.stringify({ name, reason: gated.reason })).toBe("needs_approval");
  expect(gated.approval?.id).toBeDefined();
  runtimeStore.decideApproval({
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    actorId: SCOPE.actorId,
    approvalId: gated.approval.id,
    decision: "approved",
    decidedBy: "user_avenox",
    reason,
    ownerOverride: true
  });
  const executed = await invoke(name, { ...input, approvalId: gated.approval.id });
  expect(executed.decision, JSON.stringify({ name, reason: executed.reason })).toBe("executed");
  return executed;
}

async function invokeApprovedFailure(
  name: string,
  input: Record<string, unknown>,
  reason: string,
  failure: RegExp
): Promise<any> {
  const gated = await invoke(name, input);
  expect(gated.decision, JSON.stringify({ name, reason: gated.reason })).toBe("needs_approval");
  runtimeStore.decideApproval({
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    actorId: SCOPE.actorId,
    approvalId: gated.approval.id,
    decision: "approved",
    decidedBy: "user_avenox",
    reason,
    ownerOverride: true
  });
  const executed = await invoke(name, { ...input, approvalId: gated.approval.id });
  expect(executed.decision).toBe("failed");
  expect(executed.reason).toMatch(failure);
  return executed;
}

const ROW_SCHEMA = {
  type: "object",
  properties: {
    impressions: { type: "number" },
    posts: { type: "integer" }
  },
  required: ["impressions"]
};

function growthRows() {
  return [
    { observedAt: "2026-07-02T00:00:00.000Z", dims: { channel: "x" }, values: { impressions: 1200, posts: 3 } },
    { observedAt: "2026-07-03T00:00:00.000Z", dims: { channel: "x" }, values: { impressions: 800, posts: 2 } },
    { observedAt: "2026-07-04T00:00:00.000Z", dims: { channel: "farcaster" }, values: { impressions: 300 } }
  ];
}

describe("operations MCP tools (Operations Layer v1)", () => {
  it("registers every dataset/operation tool as a deferred member of the operations domain", () => {
    const names = toolLoader.domainNames("operations");
    for (const tool of OPERATIONS_TOOLS) {
      expect(names, `missing ${tool} in the operations domain`).toContain(tool);
    }
  });

  it("creates a dataset, ingests a governed batch, and queries aggregates end-to-end", async () => {
    const created = await invokeApproved("hub_dataset_create", {
      ...SCOPE,
      name: "MCP growth metrics",
      slug: "mcp-growth-metrics",
      description: "Weekly growth observations (MCP)",
      rowSchema: ROW_SCHEMA,
      dims: ["channel"]
    }, "create dataset");
    expect(created.record).toMatchObject({ slug: "mcp-growth-metrics", status: "active", dims: ["channel"] });
    expect(created.version).toMatchObject({ resourceKind: "dataset", resourceId: created.record.id });

    const ingested = await invokeApproved("hub_dataset_ingest", {
      ...SCOPE,
      datasetRef: "mcp-growth-metrics",
      rows: growthRows(),
      idempotencyKey: "mcp-batch-1"
    }, "ingest batch");
    expect(ingested.ingest).toMatchObject({ rowCount: 3, status: "succeeded", idempotencyKey: "mcp-batch-1" });
    expect(ingested.replayed).toBe(false);
    expect(ingested.rowCount).toBe(3);

    // Idempotent replay: a re-attempt under the SAME batch key (here with different metadata, so
    // it is a genuinely new governed invocation with its own approval) converges on the SAME
    // ingest — no duplicate rows.
    const replayed = await invokeApproved("hub_dataset_ingest", {
      ...SCOPE,
      datasetRef: "mcp-growth-metrics",
      rows: growthRows(),
      idempotencyKey: "mcp-batch-1",
      metadata: { attempt: 2 }
    }, "replay batch");
    expect(replayed.replayed).toBe(true);
    expect(replayed.ingest.id).toBe(ingested.ingest.id);

    const aggregate = await invoke("hub_dataset_query", {
      ...SCOPE,
      dataset: "mcp-growth-metrics",
      groupBy: ["dims.channel"],
      aggregates: [{ fn: "sum", field: "values.impressions", as: "total" }],
      orderBy: [{ field: "total", dir: "desc" }]
    });
    expect(aggregate.result.mode).toBe("aggregate");
    expect(aggregate.result.groups).toEqual([
      { group: { "dims.channel": "x" }, values: { total: 2000 } },
      { group: { "dims.channel": "farcaster" }, values: { total: 300 } }
    ]);

    const described = await invoke("hub_dataset_describe", { ...SCOPE, datasetRef: "mcp-growth-metrics" });
    expect(described.dataset).toMatchObject({ rowCount: 3, ingestCount: 1, lastObservedAt: "2026-07-04T00:00:00.000Z" });

    const listed = await invoke("hub_dataset_list", { ...SCOPE });
    expect(listed.datasets.some((entry: any) => entry.slug === "mcp-growth-metrics")).toBe(true);
  });

  it("rejects an invalid batch atomically with the offending row index", async () => {
    await invokeApproved("hub_dataset_create", {
      ...SCOPE,
      name: "MCP reject fixture",
      slug: "mcp-reject-fixture",
      rowSchema: ROW_SCHEMA,
      dims: ["channel"]
    }, "create reject fixture");

    await invokeApprovedFailure("hub_dataset_ingest", {
      ...SCOPE,
      datasetRef: "mcp-reject-fixture",
      rows: [
        { observedAt: "2026-07-02T00:00:00.000Z", dims: { channel: "x" }, values: { impressions: 10 } },
        { observedAt: "2026-07-03T00:00:00.000Z", dims: { region: "eu" }, values: { impressions: "lots" } }
      ],
      idempotencyKey: "mcp-bad-batch"
    }, "ingest invalid batch", /Dataset ingest rejected: 1 invalid row\(s\) at index 1/);

    const described = await invoke("hub_dataset_describe", { ...SCOPE, datasetRef: "mcp-reject-fixture" });
    expect(described.dataset.rowCount).toBe(0);
  });

  it("voids an ingest batch and excludes its rows from every subsequent query", async () => {
    await invokeApproved("hub_dataset_create", {
      ...SCOPE,
      name: "MCP void fixture",
      slug: "mcp-void-fixture",
      rowSchema: ROW_SCHEMA
    }, "create void fixture");
    const ingested = await invokeApproved("hub_dataset_ingest", {
      ...SCOPE,
      datasetRef: "mcp-void-fixture",
      rows: [{ observedAt: "2026-07-02T00:00:00.000Z", values: { impressions: 999 } }],
      idempotencyKey: "mcp-void-batch"
    }, "ingest void fixture");

    const before = await invoke("hub_dataset_query", {
      ...SCOPE,
      dataset: "mcp-void-fixture",
      aggregates: [{ fn: "sum", field: "values.impressions", as: "total" }]
    });
    expect(before.result.groups).toEqual([{ group: {}, values: { total: 999 } }]);

    const voided = await invokeApproved("hub_dataset_void_ingest", {
      ...SCOPE,
      ingestId: ingested.ingest.id,
      reason: "bad source pull"
    }, "void batch");
    expect(voided.ingest.voidedAt).toBeTruthy();

    // Post-void reads are guaranteed exclusive (amendment v1.1 #8): the sum over zero rows is a
    // null aggregate, not a fabricated zero.
    const after = await invoke("hub_dataset_query", {
      ...SCOPE,
      dataset: "mcp-void-fixture",
      aggregates: [{ fn: "sum", field: "values.impressions", as: "total" }]
    });
    expect(after.result.groups).toEqual([{ group: {}, values: { total: null } }]);
    const described = await invoke("hub_dataset_describe", { ...SCOPE, datasetRef: "mcp-void-fixture" });
    expect(described.dataset).toMatchObject({ rowCount: 0, voidedIngestCount: 1 });
  });

  it("runs the operation lifecycle: create → link → cycle open/overrun/close with computed + reported + insufficient KPIs → brief", async () => {
    await invokeApproved("hub_dataset_create", {
      ...SCOPE,
      name: "MCP ops KPI metrics",
      slug: "mcp-ops-kpi-metrics",
      rowSchema: ROW_SCHEMA,
      dims: ["channel"]
    }, "create kpi dataset");

    const operation = await invokeApproved("hub_operation_create", {
      ...SCOPE,
      name: "MCP growth ops",
      slug: "mcp-growth-ops",
      objective: "Grow reach week over week (MCP)",
      kpis: [
        {
          key: "weekly_impressions",
          label: "Weekly impressions",
          direction: "gte",
          target: 100,
          source: {
            dataset: "mcp-ops-kpi-metrics",
            aggregate: { fn: "sum", field: "values.impressions" },
            where: [
              { field: "observed_at", op: "gte", value: "$cycleStart" },
              { field: "observed_at", op: "lt", value: "$cycleEnd" }
            ]
          }
        },
        { key: "manual_score", label: "Manual score", direction: "gte", target: 10 },
        { key: "unmeasured", label: "Never measured", direction: "lte", target: 5 }
      ],
      playbookSkillSlug: "example-weekly-playbook"
    }, "create operation");
    expect(operation.record).toMatchObject({ slug: "mcp-growth-ops", status: "draft" });
    expect(operation.version).toMatchObject({ resourceKind: "operation" });

    const linked = await invokeApproved("hub_operation_link_dataset", {
      ...SCOPE,
      operationRef: "mcp-growth-ops",
      datasetRef: "mcp-ops-kpi-metrics",
      role: "write"
    }, "link dataset");
    expect(linked.link).toMatchObject({ role: "write" });

    // Cycle-open now rejects non-active operations (production-honest-v1), so the lifecycle
    // activates before opening — by ID, which both exercises the id-ref path and keeps this
    // approval's idempotency key distinct from the later slug-based set-status.
    const preActivated = await invokeApproved("hub_operation_set_status", {
      ...SCOPE,
      operationRef: operation.record.id,
      status: "active"
    }, "activate before first cycle");
    expect(preActivated.record.status).toBe("active");

    const opened = await invokeApproved("hub_operation_cycle_open", {
      ...SCOPE,
      operationRef: "mcp-growth-ops",
      windowStart: "2026-07-01T00:00:00.000Z",
      windowEnd: "2026-07-08T00:00:00.000Z"
    }, "open cycle");
    expect(opened.outcome).toBe("opened");
    expect(opened.cycle).toMatchObject({ cycleNumber: 1, status: "open" });
    expect(opened.task).toMatchObject({ kind: "operation-cycle", assignedActorId: "agent_codex" });

    // Single-open invariant: the loser converges on the typed cycle_already_open outcome. (The
    // idempotencyKey differentiates this invocation from the later reopen — approvals pin the
    // exact input hash, so identical gated inputs would converge on one consumed approval.)
    const overrun = await invokeApproved("hub_operation_cycle_open", {
      ...SCOPE,
      operationRef: "mcp-growth-ops",
      idempotencyKey: "mcp-overrun-1"
    }, "overrun open");
    expect(overrun.outcome).toBe("cycle_already_open");
    expect(overrun.overrun).toBe(true);
    expect(overrun.cycle.id).toBe(opened.cycle.id);

    await invokeApproved("hub_dataset_ingest", {
      ...SCOPE,
      datasetRef: "mcp-ops-kpi-metrics",
      rows: growthRows(),
      idempotencyKey: "mcp-kpi-batch-1"
    }, "ingest kpi rows");

    const closed = await invokeApproved("hub_operation_cycle_close", {
      ...SCOPE,
      cycleId: opened.cycle.id,
      outcomeSummary: "Shipped the weekly pass; impressions above target.",
      nextCycleNotes: "Double down on threads.",
      reportedKpis: { manual_score: 42 }
    }, "close cycle");
    expect(closed.cycle.status).toBe("completed");
    expect(closed.cycle.kpiMeasurements).toEqual({
      weekly_impressions: { value: 2300, source: "computed" },
      manual_score: { value: 42, source: "agent-reported" },
      unmeasured: { value: null, source: "insufficient-data" }
    });

    const brief = await invoke("hub_operation_brief", { ...SCOPE, operationRef: "mcp-growth-ops" });
    const impressionsKpi = brief.brief.kpis.find((kpi: any) => kpi.key === "weekly_impressions");
    expect(impressionsKpi).toMatchObject({ lastValue: 2300, lastSource: "computed", onTrack: true });
    expect(brief.brief.recentCycles).toHaveLength(1);
    expect(brief.brief.openCycle).toBeUndefined();
    expect(brief.brief.datasets).toEqual([
      expect.objectContaining({ slug: "mcp-ops-kpi-metrics", role: "write", rowCount: 3 })
    ]);

    // Abandon frees the single-open slot and the next open increments the cycle number.
    const reopened = await invokeApproved("hub_operation_cycle_open", {
      ...SCOPE,
      operationRef: "mcp-growth-ops",
      idempotencyKey: "mcp-reopen-1"
    }, "reopen cycle");
    expect(reopened.outcome).toBe("opened");
    expect(reopened.cycle.cycleNumber).toBe(2);
    const abandoned = await invokeApproved("hub_operation_cycle_abandon", {
      ...SCOPE,
      cycleId: reopened.cycle.id,
      reason: "test wind-down"
    }, "abandon cycle");
    expect(abandoned.cycle.status).toBe("abandoned");

    const activated = await invokeApproved("hub_operation_set_status", {
      ...SCOPE,
      operationRef: "mcp-growth-ops",
      status: "active"
    }, "activate operation");
    expect(activated.record.status).toBe("active");

    const listed = await invoke("hub_operation_list", { ...SCOPE });
    const row = listed.operations.find((entry: any) => entry.slug === "mcp-growth-ops");
    expect(row).toBeDefined();
    expect(row.status).toBe("active");
    expect(row.openCycle ?? undefined).toBeUndefined();
  });

  it("creates a workflow schedule targeting an operation (targetKind operation)", async () => {
    const operation = await invokeApproved("hub_operation_create", {
      ...SCOPE,
      name: "MCP scheduled ops",
      slug: "mcp-scheduled-ops",
      objective: "Recurring cycle target (MCP)"
    }, "create scheduled operation");

    const schedule = await invokeApproved("hub_create_workflow_schedule", {
      ...SCOPE,
      name: "Weekly growth cycle (MCP)",
      targetKind: "operation",
      targetOperationId: operation.record.id,
      nextRunAt: "2026-08-01T00:00:00.000Z",
      intervalMinutes: 10080
    }, "create operation schedule");
    expect(schedule.schedule).toMatchObject({
      targetKind: "operation",
      targetOperationId: operation.record.id,
      intervalMinutes: 10080
    });
  });

  it("creates an approved workspace-global janitor schedule from project governance context", async () => {
    const result = await invokeApproved("hub_create_workflow_schedule", {
      ...SCOPE,
      name: "Daily workspace janitor",
      targetKind: "janitor",
      scope: "workspace",
      nextRunAt: "2026-08-02T00:00:00.000Z",
      intervalMinutes: 1440
    }, "activate workspace janitor cadence");

    expect(result.schedule).toMatchObject({
      targetKind: "janitor",
      scope: "global",
      intervalMinutes: 1440
    });
    expect(result.schedule.projectId).toBeUndefined();
  });

  it("does not infer workspace scope or grant it to non-janitor schedules", async () => {
    const scheduleCount = runtimeStore.snapshot().workflowSchedules.length;

    await invokeApprovedFailure("hub_create_workflow_schedule", {
      ...SCOPE,
      name: "Implicit-scope janitor",
      targetKind: "janitor",
      nextRunAt: "2026-08-03T00:00:00.000Z"
    }, "exercise fail-closed janitor scope", /janitor schedules require scope=workspace/);

    await invokeApprovedFailure("hub_create_workflow_schedule", {
      ...SCOPE,
      name: "Invalid global tool schedule",
      targetKind: "tool",
      scope: "workspace",
      targetToolName: "hub.record_memory",
      nextRunAt: "2026-08-03T00:00:00.000Z"
    }, "exercise workspace scope kind guard", /scope=workspace is reserved for janitor schedules/);

    expect(runtimeStore.snapshot().workflowSchedules).toHaveLength(scheduleCount);
  });

  it("requires a bound actor for governed mutations", async () => {
    await expect(
      invoke("hub_dataset_create", {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        name: "No actor dataset",
        rowSchema: ROW_SCHEMA
      })
    ).rejects.toThrow(/actorId is required/);
  });

  it("rejects a query against an unknown dataset with a typed error", async () => {
    await expect(
      invoke("hub_dataset_query", { ...SCOPE, dataset: "does-not-exist" })
    ).rejects.toThrow(/Unknown dataset: does-not-exist/);
  });
});
