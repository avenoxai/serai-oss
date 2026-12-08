import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle, buildContextFrameFromBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { clearRetrievalCache } from "../src/retrieval.js";
import { InMemoryHubStore } from "../src/store.js";
import type { HubDataset, OperationCycleRecord, OperationRecord, WorkflowTask } from "../src/types.js";

// Operations-layer v1 (ADR adr-operations-layer-v1 §3.2 — "Pending work at session-start").
// The bundle gains a compact pendingWork section: waiting_agent workflow tasks assigned to the
// actor PLUS open operation cycles owned by the actor, each half oldest-first, capped with an
// honest truncation flag. The context frame renders it on boot only. This suite is also the
// semantics oracle for the MCP surface: hub_session_start returns `frame` =
// buildContextFrameFromBundle(bundle, { framePurpose: "boot" }), so the frame assertions below
// are exactly what a desktop/MCP agent receives.

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const OTHER_ACTOR_ID = "agent_claude_code";
const NOW = "2026-06-10T12:00:00.000Z";

function task(overrides: Partial<WorkflowTask> = {}): WorkflowTask {
  return {
    id: "task_pending_1",
    workspaceId: WORKSPACE_ID,
    scope: "project",
    projectId: PROJECT_ID,
    kind: "triggered-run",
    status: "waiting_agent",
    title: "Triggered run: hermes heartbeat",
    actorId: "agent_scheduler",
    assignedActorId: ACTOR_ID,
    assignedSurface: "codex",
    safeInput: {},
    sourceReceiptIds: [],
    createdAt: "2026-06-10T11:30:00.000Z",
    updatedAt: "2026-06-10T11:30:00.000Z",
    version: 1,
    ...overrides
  };
}

function datasetWith(tasks: WorkflowTask[]): HubDataset {
  const dataset = createDemoDataset();
  dataset.workflowTasks = tasks;
  return dataset;
}

function operation(overrides: Partial<OperationRecord> = {}): OperationRecord {
  return {
    id: "op_growth",
    workspaceId: WORKSPACE_ID,
    scope: "project",
    projectId: PROJECT_ID,
    ownerId: "user_avenox",
    name: "Serai Growth Ops",
    slug: "serai-growth-ops",
    objective: "Compound weekly loops.",
    status: "active",
    kpis: [],
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides
  };
}

function openCycle(overrides: Partial<OperationCycleRecord> = {}): OperationCycleRecord {
  return {
    id: "cycle_1",
    workspaceId: WORKSPACE_ID,
    scope: "project",
    projectId: PROJECT_ID,
    operationId: "op_growth",
    cycleNumber: 1,
    status: "open",
    openedAt: "2026-06-10T11:30:00.000Z",
    windowStart: "2026-06-03T11:30:00.000Z",
    windowEnd: "2026-06-10T11:30:00.000Z",
    actorId: ACTOR_ID,
    kpiMeasurements: {},
    createdAt: "2026-06-10T11:30:00.000Z",
    updatedAt: "2026-06-10T11:30:00.000Z",
    ...overrides
  };
}

function datasetWithCycles(
  cycles: OperationCycleRecord[],
  operations: OperationRecord[] = [operation()],
  tasks: WorkflowTask[] = []
): HubDataset {
  const dataset = datasetWith(tasks);
  dataset.operations = operations;
  dataset.operationCycles = cycles;
  return dataset;
}

const bundleInput = {
  workspaceId: WORKSPACE_ID,
  projectId: PROJECT_ID,
  actorId: ACTOR_ID,
  surface: "codex" as const
};

function bootFrame(dataset: HubDataset, extra: Record<string, unknown> = {}) {
  const bundle = buildContextBundle(dataset, { ...bundleInput, framePurpose: "boot", ...extra } as Parameters<typeof buildContextBundle>[1]);
  return buildContextFrameFromBundle(bundle, { framePurpose: "boot", ...extra } as Parameters<typeof buildContextFrameFromBundle>[1]);
}

describe("pendingWork — bundle assembly (ADR operations-layer §3.2)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    clearRetrievalCache();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("surfaces waiting_agent tasks assigned to the actor, oldest-first with coarse age buckets", () => {
    const dataset = datasetWith([
      task({ id: "t_recent", title: "recent", createdAt: "2026-06-10T11:45:00.000Z" }), // 15m
      task({ id: "t_old", title: "old", createdAt: "2026-06-01T12:00:00.000Z" }), // >7d
      task({ id: "t_week", title: "week", createdAt: "2026-06-07T12:00:00.000Z" }), // 3d
      task({ id: "t_today", title: "today", createdAt: "2026-06-10T02:00:00.000Z" }) // 10h
    ]);
    const bundle = buildContextBundle(dataset, bundleInput);
    const pending = bundle.pendingWork;
    expect(pending).toBeDefined();
    // Oldest-waiting first so an idle agent picks up the stalest item.
    expect(pending!.tasks.map((entry) => entry.id)).toEqual(["t_old", "t_week", "t_today", "t_recent"]);
    expect(pending!.taskCount).toBe(4);
    expect(pending!.tasksTruncated).toBe(false);
    const bucketById = Object.fromEntries(pending!.tasks.map((entry) => [entry.id, entry.ageBucket]));
    expect(bucketById).toEqual({
      t_recent: "under an hour",
      t_today: "today",
      t_week: "this week",
      t_old: "older"
    });
    // Each entry carries the ADR-required id/title/kind/ageBucket, nothing else.
    expect(pending!.tasks[0]).toEqual({ id: "t_old", title: "old", kind: "triggered-run", ageBucket: "older" });
  });

  it("caps at 8 tasks and reports honest truncation with the true pre-cap count", () => {
    const tasks = Array.from({ length: 11 }, (_, index) =>
      task({
        id: `t_${String(index).padStart(2, "0")}`,
        title: `task ${index}`,
        // ascending createdAt so slice(0,8) keeps the 8 oldest deterministically
        createdAt: `2026-06-10T10:${String(index).padStart(2, "0")}:00.000Z`
      })
    );
    const bundle = buildContextBundle(datasetWith(tasks), bundleInput);
    const pending = bundle.pendingWork!;
    expect(pending.tasks).toHaveLength(8);
    expect(pending.tasks.map((entry) => entry.id)).toEqual([
      "t_00", "t_01", "t_02", "t_03", "t_04", "t_05", "t_06", "t_07"
    ]);
    expect(pending.taskCount).toBe(11);
    expect(pending.tasksTruncated).toBe(true);
  });

  it("omits the section entirely when the actor has no assigned waiting_agent work (empty queue ≠ dropped)", () => {
    // A mix of tasks none of which belong to this actor's live queue.
    const dataset = datasetWith([
      task({ id: "t_other_actor", assignedActorId: OTHER_ACTOR_ID }),
      task({ id: "t_unassigned", assignedActorId: undefined }),
      task({ id: "t_running", status: "running" }),
      task({ id: "t_done", status: "succeeded" }),
      task({ id: "t_waiting_approval", status: "waiting_approval" })
    ]);
    const bundle = buildContextBundle(dataset, bundleInput);
    expect(bundle.pendingWork).toBeUndefined();
  });

  it("excludes out-of-scope tasks (other workspace, other project, project-scoped elsewhere)", () => {
    const dataset = datasetWith([
      task({ id: "t_in_scope" }),
      task({ id: "t_other_ws", workspaceId: "ws_other" }),
      task({ id: "t_other_proj", projectId: "proj_other" }),
      task({ id: "t_global", scope: "global", projectId: undefined })
    ]);
    const bundle = buildContextBundle(dataset, bundleInput);
    // In-scope project task + the workspace-global task; the foreign-workspace and
    // foreign-project rows are filtered out.
    expect(bundle.pendingWork!.tasks.map((entry) => entry.id).sort()).toEqual(["t_global", "t_in_scope"]);
  });

  it("scopes to the surface-inferred actor when actorId is omitted (single-actor surface)", () => {
    // When actorId is not passed, the bundle resolves the actor from the surface (effectiveActorId,
    // shared with activeRunsSummary/openHandoffsSummary). The demo codex surface resolves agent_codex,
    // so its assigned queue still surfaces.
    const dataset = datasetWith([task({ id: "t_surface_inferred" })]);
    const bundle = buildContextBundle(dataset, { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, surface: "codex" });
    expect(bundle.pendingWork?.tasks.map((entry) => entry.id)).toEqual(["t_surface_inferred"]);
  });

  it("returns no section for a surface with no resolvable actor", () => {
    // The hermes surface resolves no demo actor, so there is no queue owner and no section — even
    // though a task assigned to a DIFFERENT actor exists in scope.
    const dataset = datasetWith([task({ id: "t_codex_only" })]);
    const bundle = buildContextBundle(dataset, { workspaceId: WORKSPACE_ID, projectId: PROJECT_ID, surface: "hermes" });
    expect(bundle.pendingWork).toBeUndefined();
  });

  it("keeps cycles empty (and untruncated) when the actor has no open operation cycles", () => {
    const bundle = buildContextBundle(datasetWith([task()]), bundleInput);
    expect(bundle.pendingWork!.cycles).toEqual([]);
    expect(bundle.pendingWork!.cyclesTruncated).toBe(false);
  });
});

describe("pendingWork — operation cycles (ADR §2 Operations / §3.2)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    clearRetrievalCache();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("surfaces the actor's open cycles with '<operation name> · cycle N' titles, oldest-first with age buckets", () => {
    const dataset = datasetWithCycles(
      [
        openCycle({ id: "c_recent", operationId: "op_growth", cycleNumber: 4, openedAt: "2026-06-10T11:45:00.000Z" }), // 15m
        openCycle({ id: "c_old", operationId: "op_health", cycleNumber: 9, openedAt: "2026-06-01T12:00:00.000Z" }), // >7d
        openCycle({ id: "c_week", operationId: "op_aso", cycleNumber: 2, openedAt: "2026-06-07T12:00:00.000Z" }) // 3d
      ],
      [
        operation({ id: "op_growth", name: "Serai Growth Ops", slug: "serai-growth-ops" }),
        operation({ id: "op_health", name: "Connector Health", slug: "connector-health" }),
        operation({ id: "op_aso", name: "ASO Sweep", slug: "aso-sweep" })
      ]
    );
    const bundle = buildContextBundle(dataset, bundleInput);
    const pending = bundle.pendingWork;
    expect(pending).toBeDefined();
    // The cycles half stands alone: no assigned tasks, yet the section is present.
    expect(pending!.tasks).toEqual([]);
    expect(pending!.taskCount).toBe(0);
    expect(pending!.tasksTruncated).toBe(false);
    // Oldest-open first, exact compact entry shape.
    expect(pending!.cycles).toEqual([
      { id: "c_old", title: "Connector Health · cycle 9", operationId: "op_health", cycleNumber: 9, ageBucket: "older" },
      { id: "c_week", title: "ASO Sweep · cycle 2", operationId: "op_aso", cycleNumber: 2, ageBucket: "this week" },
      { id: "c_recent", title: "Serai Growth Ops · cycle 4", operationId: "op_growth", cycleNumber: 4, ageBucket: "under an hour" }
    ]);
    expect(pending!.cyclesTruncated).toBe(false);
  });

  it("caps cycles at 4 oldest-first and reports honest truncation", () => {
    // Single-open-cycle is per OPERATION, so overflow means many operations each with one open cycle.
    const operations = Array.from({ length: 6 }, (_, index) =>
      operation({ id: `op_${index}`, name: `Op ${index}`, slug: `op-${index}` })
    );
    const cycles = Array.from({ length: 6 }, (_, index) =>
      openCycle({
        id: `c_${index}`,
        operationId: `op_${index}`,
        cycleNumber: 1,
        openedAt: `2026-06-10T10:0${index}:00.000Z` // ascending: c_0 oldest
      })
    );
    const bundle = buildContextBundle(datasetWithCycles(cycles, operations), bundleInput);
    const pending = bundle.pendingWork!;
    expect(pending.cycles.map((entry) => entry.id)).toEqual(["c_0", "c_1", "c_2", "c_3"]);
    expect(pending.cyclesTruncated).toBe(true);
    expect(pending.tasksTruncated).toBe(false);
  });

  it("excludes closed/abandoned cycles, other actors' cycles, and out-of-scope cycles (empty ⇒ no section)", () => {
    const dataset = datasetWithCycles([
      openCycle({ id: "c_completed", status: "completed" }),
      openCycle({ id: "c_abandoned", status: "abandoned" }),
      openCycle({ id: "c_other_actor", actorId: OTHER_ACTOR_ID }),
      openCycle({ id: "c_other_ws", workspaceId: "ws_other" }),
      openCycle({ id: "c_other_proj", projectId: "proj_other" })
    ]);
    const bundle = buildContextBundle(dataset, bundleInput);
    // Nothing survives the filters and there are no tasks either — the section is omitted
    // entirely (empty queue ≠ dropped), matching the tasks-half convention.
    expect(bundle.pendingWork).toBeUndefined();
  });

  it("falls back to the operationId in the title when the operation record is missing", () => {
    const dataset = datasetWithCycles([openCycle({ id: "c_orphan", operationId: "op_gone", cycleNumber: 3 })], []);
    const bundle = buildContextBundle(dataset, bundleInput);
    expect(bundle.pendingWork!.cycles).toEqual([
      { id: "c_orphan", title: "op_gone · cycle 3", operationId: "op_gone", cycleNumber: 3, ageBucket: "under an hour" }
    ]);
  });

  it("carries tasks and cycles side by side with independent caps and truncation flags", () => {
    const tasks = Array.from({ length: 9 }, (_, index) =>
      task({ id: `t_${index}`, createdAt: `2026-06-10T09:0${index}:00.000Z` })
    );
    const operations = Array.from({ length: 5 }, (_, index) =>
      operation({ id: `op_${index}`, name: `Op ${index}`, slug: `op-${index}` })
    );
    const cycles = Array.from({ length: 5 }, (_, index) =>
      openCycle({ id: `c_${index}`, operationId: `op_${index}`, openedAt: `2026-06-10T10:0${index}:00.000Z` })
    );
    const bundle = buildContextBundle(datasetWithCycles(cycles, operations, tasks), bundleInput);
    const pending = bundle.pendingWork!;
    expect(pending.tasks).toHaveLength(8);
    expect(pending.taskCount).toBe(9);
    expect(pending.tasksTruncated).toBe(true);
    expect(pending.cycles).toHaveLength(4);
    expect(pending.cyclesTruncated).toBe(true);
  });

  it("surfaces a cycle opened through the real store open path (cycle + its assigned task)", () => {
    // End-to-end pin: hub.operation_cycle_open assigns the cycle to assignedActorId ?? actorId and
    // mints a waiting_agent `operation-cycle` task for the same actor — both halves of pendingWork
    // must show the same unit of work after a real open.
    const store = new InMemoryHubStore(createDemoDataset());
    store.createOperation({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      name: "Serai Growth Ops",
      slug: "serai-growth-ops",
      status: "active"
    });
    const opened = store.openOperationCycle({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      operationRef: "serai-growth-ops"
    });
    expect(opened.outcome).toBe("opened");

    const bundle = buildContextBundle(store.snapshot(), bundleInput);
    const pending = bundle.pendingWork!;
    expect(pending.cycles).toEqual([
      expect.objectContaining({
        id: opened.cycle.id,
        title: "Serai Growth Ops · cycle 1",
        operationId: opened.operation.id,
        cycleNumber: 1
      })
    ]);
    expect(pending.tasks.map((entry) => [entry.id, entry.kind])).toEqual([[opened.taskId, "operation-cycle"]]);
  });
});

describe("pendingWork — context-frame rendering (boot surface, MCP-equivalent)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    clearRetrievalCache();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders pendingWork on a boot frame verbatim from the bundle", () => {
    const frame = bootFrame(datasetWith([task({ id: "t_boot" })]));
    expect(frame.pendingWork).toBeDefined();
    expect(frame.pendingWork!.tasks.map((entry) => entry.id)).toEqual(["t_boot"]);
    expect(frame.pendingWork!.taskCount).toBe(1);
  });

  it("renders cycle entries on the boot frame verbatim from the bundle", () => {
    const frame = bootFrame(datasetWithCycles([openCycle({ id: "c_boot", cycleNumber: 2 })]));
    expect(frame.pendingWork).toBeDefined();
    expect(frame.pendingWork!.cycles).toEqual([
      { id: "c_boot", title: "Serai Growth Ops · cycle 2", operationId: "op_growth", cycleNumber: 2, ageBucket: "under an hour" }
    ]);
    expect(frame.pendingWork!.cyclesTruncated).toBe(false);
  });

  it("omits pendingWork on the lean diet frames (gate/liveness/delegate/reanchor)", () => {
    const dataset = datasetWith([task({ id: "t_boot" })]);
    for (const purpose of ["gate", "liveness", "delegate", "reanchor"] as const) {
      const bundle = buildContextBundle(dataset, { ...bundleInput, framePurpose: purpose } as Parameters<typeof buildContextBundle>[1]);
      const frame = buildContextFrameFromBundle(bundle, { framePurpose: purpose } as Parameters<typeof buildContextFrameFromBundle>[1]);
      expect(frame.pendingWork, `pendingWork should be omitted on ${purpose}`).toBeUndefined();
    }
  });

  it("drops pendingWork under a hostile token budget and records it in trimmed.spineBlocks (honest truncation)", () => {
    const dataset = datasetWith([task({ id: "t_boot" })]);
    const bundle = buildContextBundle(dataset, { ...bundleInput, framePurpose: "boot" } as Parameters<typeof buildContextBundle>[1]);
    // Sanity: it IS present when the frame is not budget-starved.
    const roomy = buildContextFrameFromBundle(bundle, { framePurpose: "boot", maxFrameTokens: 999_999 } as Parameters<typeof buildContextFrameFromBundle>[1]);
    expect(roomy.pendingWork).toBeDefined();
    // ...and absence under a crushing budget is recorded, so it never reads as an empty queue.
    const starved = buildContextFrameFromBundle(bundle, { framePurpose: "boot", maxFrameTokens: 1 } as Parameters<typeof buildContextFrameFromBundle>[1]);
    expect(starved.pendingWork).toBeUndefined();
    expect(starved.diagnostics.trimmed?.spineBlocks).toContain("pendingWork");
  });
});
