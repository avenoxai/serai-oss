import "../src/scheduler-runners.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendMetricSnapshots,
  buildMetricSnapshotBatch,
  countHydratedLedgerWindow,
  evaluateMetricSnapshotRegressions,
  listMetricSnapshots,
  normalizeMetricWindowDays,
  type LedgerWindowCounts
} from "../src/metric-snapshots.js";
import {
  materializeClaimedWorkflowScheduleRunOnStore,
  materializeClaimedWorkflowScheduleRunViaStore,
  planWorkflowScheduleRun
} from "../src/scheduler.js";
import { createDemoDataset } from "../src/fixtures.js";
import { computeHubAdoption } from "../src/roi.js";
import { SCRATCHPAD_LABEL_VOCABULARY } from "../src/scratchpad.js";
import { createReceipt, sha256 } from "../src/receipt.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import { hydrationSectionsForCliCommand } from "../src/store/hydration.js";
import type { LatencySpanRecord } from "../src/latency/index.js";
import type { BenchExperimentEventRecord } from "../src/bench-trace/index.js";
import type { HookEventRecord, ToolCallReceipt } from "../src/types.js";

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };
const NOW = "2026-07-10T00:00:00.000Z";
const migration = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "../../../supabase/migrations/20260710000200_metric_snapshots.sql"),
  "utf8"
);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("metric snapshots persistence", () => {
  it("pins the scoped RLS and update/delete/truncate append-only migration contract", () => {
    expect(migration).toContain("create table if not exists public.metric_snapshots");
    expect(migration).toContain("workspace_id uuid not null references public.workspaces(id) on delete cascade");
    expect(migration).toContain("project_id uuid references public.projects(id) on delete cascade");
    expect(migration).toContain("alter table public.metric_snapshots enable row level security");
    expect(migration).toContain("for select using (can_read_workspace(workspace_id))");
    expect(migration).toContain("for insert with check (can_write_workspace(workspace_id))");
    expect(migration).toContain("metric_snapshots_update_guard");
    expect(migration).toContain("metric_snapshots_delete_guard");
    expect(migration).toContain("metric_snapshots_truncate_guard");
  });

  it("appends and lists newest-first with metric, dims, window, and since filters", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    appendMetricSnapshots(store, SCOPE, [
      { id: "metric_old", metricKey: "hub.bypass_rate", dims: { surface: "codex" }, value: 0.5, window: "7d", recordedAt: "2026-07-08T00:00:00.000Z" },
      { id: "metric_new", metricKey: "hub.bypass_rate", dims: { surface: "codex", kind: "external-mcp" }, value: 0.25, window: "7d", recordedAt: "2026-07-09T00:00:00.000Z" },
      { id: "metric_other", metricKey: "hub.routed_rate", dims: { surface: "codex" }, value: 0.75, window: "7d", recordedAt: "2026-07-09T00:00:00.000Z" }
    ]);

    expect(listMetricSnapshots(store, SCOPE, {
      metricKey: "hub.bypass_rate",
      dims: { surface: "codex" },
      window: "7d",
      since: "2026-07-08T12:00:00.000Z"
    }).map((row) => row.id)).toEqual(["metric_new"]);
  });

  it("is append-only at the module/store boundary", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const row = {
      id: "metric_immutable",
      metricKey: "roi.executed_rate",
      value: 0.8,
      window: "7d",
      recordedAt: NOW
    } as const;
    appendMetricSnapshots(store, SCOPE, [row]);
    appendMetricSnapshots(store, SCOPE, [row]);
    expect(listMetricSnapshots(store, SCOPE, { metricKey: row.metricKey })).toHaveLength(1);
    expect(() => appendMetricSnapshots(store, SCOPE, [{ ...row, value: 0.9 }]))
      .toThrow(/already exists and cannot be mutated/);
    expect(() => appendMetricSnapshots(store, SCOPE, [{ metricKey: "not_namespaced", value: 1, window: "point" }]))
      .toThrow(/must be dot-namespaced lowercase text/);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "rejects non-finite numeric dimensions before they can alias JSON null (%s)",
    (cohort) => {
      const store = new InMemoryHubStore(createDemoDataset());
      expect(() => appendMetricSnapshots(store, SCOPE, [{
        metricKey: "health.composite",
        dims: { cohort },
        value: 0.8,
        window: "point",
        recordedAt: NOW
      }])).toThrow(/dimension "cohort" must be finite/);
    }
  );

  it("replays appended snapshots through the JSONL dogfood store", () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-metric-snapshots-"));
    const file = join(dir, "store.jsonl");
    try {
      const writer = new JsonlHubStore(createDemoDataset(), file);
      appendMetricSnapshots(writer, SCOPE, [{
        id: "metric_jsonl",
        metricKey: "health.composite",
        value: 0.72,
        window: "point",
        recordedAt: NOW
      }]);
      const reader = new JsonlHubStore(createDemoDataset(), file);
      expect(listMetricSnapshots(reader, SCOPE, { metricKey: "health.composite" }))
        .toEqual([expect.objectContaining({ id: "metric_jsonl", value: 0.72 })]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("buildMetricSnapshotBatch", () => {
  it.each([
    { value: undefined, expected: 7 },
    { value: 0.5, expected: 7 },
    { value: 0, expected: 7 },
    { value: -1, expected: 7 },
    { value: Number.NaN, expected: 7 },
    { value: Number.POSITIVE_INFINITY, expected: 7 },
    { value: 1.9, expected: 1 }
  ])("normalizes windowDays=$value to $expected whole days", ({ value, expected }) => {
    expect(normalizeMetricWindowDays(value)).toBe(expected);
  });

  it("never emits a zero-day window for a positive sub-day request", () => {
    const dataset = createDemoDataset();
    dataset.benchLatencySpans.push({
      id: "subday-window-span",
      traceId: "trace-subday-window-span",
      at: NOW,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      unitKind: "hook",
      unitName: "hook.Stop",
      startOffsetMs: 0,
      durationMs: 12,
      status: "ok",
      sampleRate: 1,
      codeVersion: "window-test"
    });
    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(dataset), SCOPE, {
      now: NOW,
      windowDays: 0.5
    });

    expect(batch.rows.some((row) => row.window === "0d")).toBe(false);
    expect(batch.rows.find((row) => row.metricKey === "latency.hook_ms_p50")?.window).toBe("7d");
  });

  it("projects sampled latency p50/p95 by span kind from the active window", () => {
    const dataset = createDemoDataset();
    const latencySpan = (
      id: string,
      unitKind: LatencySpanRecord["unitKind"],
      unitName: string,
      durationMs: number,
      at = "2026-07-09T00:00:00.000Z"
    ): LatencySpanRecord => ({
      id,
      traceId: `trace-${id}`,
      at,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      unitKind,
      unitName,
      startOffsetMs: 0,
      durationMs,
      status: "ok",
      sampleRate: 0.25,
      codeVersion: "latency-test"
    });
    dataset.benchLatencySpans.push(
      latencySpan("session-1", "request", "hook.SessionStart", 10),
      latencySpan("session-2", "request", "cli.session-start", 20),
      latencySpan("session-3", "request", "hook.SessionStart", 30),
      latencySpan("hook-1", "hook", "hook.PreToolUse", 4),
      latencySpan("hook-2", "request", "hook.Stop", 8),
      latencySpan("store-1", "store", "supabase.select", 12),
      latencySpan("stale", "hook", "hook.PreToolUse", 999, "2026-06-01T00:00:00.000Z"),
      { ...latencySpan("other-project", "hook", "hook.PreToolUse", 777), projectId: "other-project" }
    );

    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(dataset), SCOPE, { now: NOW });
    const value = (metricKey: string) => batch.rows.find((row) => row.metricKey === metricKey)?.value;

    expect(value("latency.session_start_ms_p50")).toBe(20);
    expect(value("latency.session_start_ms_p95")).toBe(30);
    expect(value("latency.hook_ms_p50")).toBe(4);
    expect(value("latency.hook_ms_p95")).toBe(8);
    expect(value("latency.store_ms_p50")).toBe(12);
    expect(batch.rows.filter((row) => row.metricKey.startsWith("latency.")).every((row) => row.source === "bench")).toBe(true);
    expect(batch.rows.find((row) => row.metricKey === "latency.hook_ms_p50")?.dims).toEqual({ spanKind: "hook" });
  });

  it("stamps every skill-adoption entry, emitted or skipped, with the bench-scope dimension", () => {
    const dataset = createDemoDataset();
    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(dataset), SCOPE, { now: NOW });
    const adoptionEntries = [...batch.rows, ...batch.skipped].filter((entry) => entry.metricKey.startsWith("adoption."));

    // The two totals are always reported: as a row when the window has offers/loads, otherwise as a skip.
    expect(adoptionEntries.map((entry) => entry.metricKey)).toEqual(
      expect.arrayContaining(["adoption.acceptance_rate", "adoption.outcome_coverage"])
    );
    for (const entry of adoptionEntries) {
      expect(entry.dims?.benchScope).toBe("excluded");
    }
    const totalAcceptance = adoptionEntries.find(
      (entry) => entry.metricKey === "adoption.acceptance_rate" && entry.dims?.actor === "total"
    );
    expect(totalAcceptance?.dims).toEqual({ actor: "total", surface: "all", benchScope: "excluded" });
    const totalCoverage = adoptionEntries.find(
      (entry) => entry.metricKey === "adoption.outcome_coverage" && entry.dims?.surface === "all"
    );
    expect(totalCoverage?.dims).toEqual({ surface: "all", benchScope: "excluded" });
  });

  it("skips required latency percentiles with reasons when no spans exist", () => {
    const dataset = createDemoDataset();
    dataset.benchLatencySpans = [];
    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(dataset), SCOPE, { now: NOW });

    expect(batch.rows.some((row) => row.metricKey === "latency.session_start_ms_p50")).toBe(false);
    expect(batch.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ metricKey: "latency.session_start_ms_p50", dims: { spanKind: "session_start" }, reason: expect.stringMatching(/no session_start latency spans/) }),
      expect.objectContaining({ metricKey: "latency.hook_ms_p95", dims: { spanKind: "hook" }, reason: expect.stringMatching(/no hook latency spans/) })
    ]));
  });

  it("projects persisted session bootstrap degradation into guarded health metrics", () => {
    const dataset = createDemoDataset();
    const bootstrapEvent = (
      id: string,
      surface: HookEventRecord["surface"],
      bootstrapDiagnostics: Record<string, unknown>
    ): HookEventRecord => ({
      id,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      scope: "project",
      actorId: "agent_codex",
      surface,
      eventName: "SessionStart",
      decision: "allow",
      reason: "bootstrap metric fixture",
      createdAt: NOW,
      metadata: { bootstrapDiagnostics }
    });
    dataset.hookEvents.push(
      bootstrapEvent("bootstrap-healthy", "codex", {
        hydrationDegraded: false,
        degradedFacets: [],
        droppedRelevantCount: 0,
        retrievalTruncated: false
      }),
      bootstrapEvent("bootstrap-hydration-degraded", "codex", {
        hydrationDegraded: true,
        degradedFacets: ["documents"],
        droppedRelevantCount: 0,
        retrievalTruncated: false
      }),
      bootstrapEvent("bootstrap-budget-degraded", "mcp", {
        hydrationDegraded: false,
        degradedFacets: [],
        droppedRelevantCount: 2,
        retrievalTruncated: true
      })
    );

    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(dataset), SCOPE, { now: NOW });
    const metric = (metricKey: string, surface: string) =>
      batch.rows.find((row) => row.metricKey === metricKey && row.dims?.surface === surface)?.value;

    expect(metric("health.bootstrap", "all")).toBe(1 / 3);
    expect(metric("health.bootstrap", "codex")).toBe(0.5);
    expect(metric("context.bootstrap_degraded_rate", "all")).toBe(2 / 3);
    expect(metric("context.bootstrap_dropped_relevant_avg", "all")).toBe(0.666667);
    expect(metric("context.bootstrap_observation_count", "all")).toBe(3);
  });

  it("freezes real projection keys and stamps deterministic versions/time", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents.push({
      id: "hook_metric_batch",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      scope: "project",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "PostToolUse",
      decision: "record",
      reason: "metric batch fixture",
      createdAt: NOW,
      metadata: { bypass: { bypassKind: "external-mcp" } }
    } satisfies HookEventRecord);
    dataset.receipts.push({
      id: "receipt_metric_batch",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      toolName: "hub_invoke_tool",
      riskLevel: "read",
      inputHash: "metric-batch-input",
      status: "executed",
      startedAt: NOW,
      completedAt: NOW,
      metadata: { surface: "codex" }
    } satisfies ToolCallReceipt);
    const store = new InMemoryHubStore(dataset);
    const batch = buildMetricSnapshotBatch(store, SCOPE, {
      codeVersion: "abc123",
      tuningVersion: "tune-4",
      runRef: "run-9",
      // The tagged-bypass proxy is stored only over a window proven complete.
      windowAuthorityCounts: countHydratedLedgerWindow(dataset, SCOPE, Date.parse(NOW) - 7 * 24 * 60 * 60 * 1000, Date.parse(NOW))
    });
    const keys = new Set(batch.rows.map((row) => row.metricKey));
    expect(keys).toContain("scratchpad.open");
    expect(keys).toContain("roi.executed_rate");
    expect(batch.rows.find((row) => row.metricKey === "hub.bypass_rate")?.window).toBe("7d");
    expect(batch.rows.find((row) => row.metricKey === "roi.executed_rate")?.window).toBe("point");
    expect(batch.rows.find((row) => row.metricKey === "scratchpad.open")?.window).toBe("point");
    expect(batch.rows.every((row) => row.recordedAt === NOW)).toBe(true);
    expect(batch.rows.every((row) => row.codeVersion === "abc123" && row.tuningVersion === "tune-4" && row.runRef === "run-9")).toBe(true);
  });

  it.each([
    { enabled: false, expected: "off" },
    { enabled: true, expected: "on" }
  ] as const)(
    "bounds scratchpad.open dimensions and stamps testingStage=$expected",
    ({ enabled, expected }) => {
      const dataset = createDemoDataset();
      const profile = dataset.harnessProfiles.find((candidate) =>
        candidate.workspaceId === SCOPE.workspaceId &&
        candidate.projectId === SCOPE.projectId &&
        candidate.surface === "all"
      );
      if (!profile) throw new Error("Expected the demo project harness profile.");
      profile.rules.testingStage = { enabled };
      dataset.scratchpadNotes.push({
        id: "note_dims_vocab", workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, scope: "project",
        ownerId: "owner_dims", createdBy: "agent_codex", surface: "codex", runtimeFamily: "coding-agent",
        kind: "bug", severity: "high", status: "open", title: "Canonical-labelled tool issue",
        body: "Dimension-bound regression fixture.", area: "tool:github.push_branch",
        labels: ["performance", "component:approvals"], sourceReceiptIds: [],
        createdAt: "2026-07-09T00:00:00.000Z", updatedAt: "2026-07-09T00:00:00.000Z"
      });
      const store = new InMemoryHubStore(dataset);
      const batch = buildMetricSnapshotBatch(store, SCOPE, { codeVersion: "abc123" });
      const rows = batch.rows.filter((row) => row.metricKey === "scratchpad.open");
      expect(rows.some((row) => row.dims?.face === "tool-issue")).toBe(true);
      expect(rows.some((row) => row.dims?.face === "scratchpad")).toBe(true);
      expect(rows.some((row) => row.dims?.label === "performance")).toBe(true);
      // A namespaced/non-vocabulary label must never mint a metric dimension.
      expect(rows.some((row) => row.dims?.label === "component:approvals")).toBe(false);
      for (const row of rows) {
        expect(row.dims?.testingStage).toBe(expected);
        expect(Object.keys(row.dims ?? {}).every((key) =>
          key === "kind" || key === "face" || key === "label" || key === "testingStage"
        )).toBe(true);
        const label = row.dims?.label;
        if (typeof label === "string") {
          expect(SCRATCHPAD_LABEL_VOCABULARY.has(label)).toBe(true);
        }
      }
    }
  );

  it("freezes bench hub lift with bench source and adapter/battery/contrast dimensions", () => {
    const dataset = createDemoDataset();
    const benchEvents: BenchExperimentEventRecord[] = [
      {
        id: "bench-incumbent",
        at: "2026-07-09T00:00:00.000Z",
        completedAt: "2026-07-09T00:01:00.000Z",
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        runId: "core-20260709-claude",
        adapter: "claude",
        battery: "core-v1",
        codeVersion: "abc123",
        tuningVersion: "incumbent-v1",
        runStatus: "completed",
        expectedArmCells: 1,
        scenarioId: "task-a",
        arm: "hub-incumbent",
        scorerVersion: "checker-v1",
        metadata: { outcome: "success", success: true, rep: 0 }
      },
      {
        id: "bench-off",
        at: "2026-07-09T00:00:00.000Z",
        completedAt: "2026-07-09T00:01:00.000Z",
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        runId: "core-20260709-claude",
        adapter: "claude",
        battery: "core-v1",
        codeVersion: "abc123",
        tuningVersion: "off",
        runStatus: "completed",
        expectedArmCells: 1,
        scenarioId: "task-a",
        arm: "hub-off",
        scorerVersion: "checker-v1",
        metadata: { outcome: "failure", success: false, rep: 0 }
      }
    ];

    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(dataset), SCOPE, { now: NOW, benchEvents });
    expect(batch.rows).toContainEqual(expect.objectContaining({
      metricKey: "bench.hublift_pp",
      value: 100,
      window: "run",
      source: "bench",
      codeVersion: "abc123",
      tuningVersion: "treatment=incumbent-v1;baseline=off",
      runRef: "core-20260709-claude",
      dims: { adapter: "claude", battery: "core-v1", contrast: "hub-incumbent_vs_hub-off" }
    }));
  });

  it("does not duplicate a directly persisted run metric when the nightly projector catches up", () => {
    const dataset = createDemoDataset();
    dataset.metricSnapshots.push({
      id: "direct-l2-snapshot",
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      metricKey: "bench.hublift_pp",
      dims: {
        adapter: "claude",
        battery: "core-v1",
        contrast: "hub-incumbent_vs_hub-off",
        metricClass: "release"
      },
      value: 100,
      window: "run",
      source: "bench",
      recordedAt: "2026-07-09T00:01:00.000Z",
      runRef: "core-20260709-claude"
    });
    const benchEvents: BenchExperimentEventRecord[] = [
      {
        id: "direct-incumbent",
        at: "2026-07-09T00:00:00.000Z",
        completedAt: "2026-07-09T00:01:00.000Z",
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        runId: "core-20260709-claude",
        adapter: "claude",
        battery: "core-v1",
        codeVersion: "abc123",
        tuningVersion: "incumbent-v1",
        runStatus: "completed",
        expectedArmCells: 1,
        scenarioId: "task-a",
        arm: "hub-incumbent",
        scorerVersion: "checker-v1",
        metadata: { outcome: "success", success: true, rep: 0 }
      },
      {
        id: "direct-off",
        at: "2026-07-09T00:00:00.000Z",
        completedAt: "2026-07-09T00:01:00.000Z",
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        runId: "core-20260709-claude",
        adapter: "claude",
        battery: "core-v1",
        codeVersion: "abc123",
        tuningVersion: "off",
        runStatus: "completed",
        expectedArmCells: 1,
        scenarioId: "task-a",
        arm: "hub-off",
        scorerVersion: "checker-v1",
        metadata: { outcome: "failure", success: false, rep: 0 }
      }
    ];

    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(dataset), SCOPE, { now: NOW, benchEvents });
    expect(batch.rows.some((row) => row.metricKey === "bench.hublift_pp" && row.runRef === "core-20260709-claude")).toBe(false);
    expect(batch.skipped).toContainEqual(expect.objectContaining({
      metricKey: "bench.hublift_pp",
      reason: "completed run core-20260709-claude is already snapshotted"
    }));
  });

  it("skips missing projection signals with reasons instead of fabricating zeroes", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [];
    dataset.receipts = [];
    dataset.skillUsage = [];
    dataset.skillOutcomeEvents = [];
    dataset.skillAttributionEvents = [];
    dataset.retrievalReceipts = [];
    dataset.retrievalUsage = [];
    dataset.skillImprovements = [];
    dataset.runs = [];
    dataset.workflowTasks = [];
    dataset.delegationRecords = [];
    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(dataset), SCOPE);

    expect(batch.rows.some((row) => row.metricKey === "roi.executed_rate")).toBe(false);
    expect(batch.rows.some((row) => row.metricKey === "health.composite")).toBe(false);
    expect(batch.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ metricKey: "bench.hublift_pp", reason: expect.stringMatching(/no (?:completed )?bench experiment events/) }),
      expect.objectContaining({ metricKey: "roi.executed_rate", reason: expect.stringMatching(/no receipts/) }),
      expect.objectContaining({ metricKey: "health.composite", reason: expect.stringMatching(/insufficient data/) })
    ]));
  });
});

describe("hub-adoption completeness gate", () => {
  const bypassEvent = (id: string, createdAt: string): HookEventRecord => ({
    id,
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    eventName: "PostToolUse",
    decision: "record",
    reason: "completeness gate fixture",
    createdAt,
    toolName: "mcp__github__create_issue",
    metadata: { bypass: { bypassKind: "external-mcp", toolName: "mcp__github__create_issue" } }
  });
  const routedReceipt = (id: string, at: string): ToolCallReceipt => ({
    id,
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    actorId: "agent_codex",
    toolName: "hub_invoke_tool",
    riskLevel: "external",
    inputHash: `input-${id}`,
    status: "executed",
    startedAt: at,
    completedAt: at,
    metadata: { surface: "codex", invocationId: `inv-${id}`, finalizationStage: "final" }
  });
  // Two expressible direct calls and one governed call, with the PreToolUse category and the
  // before_execution attempt the classified ratio needs: 3 hook events, 2 receipts.
  const gateDataset = () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [
      bypassEvent("gate-bypass-1", "2026-07-09T00:00:00.000Z"),
      bypassEvent("gate-bypass-2", "2026-07-09T01:00:00.000Z"),
      {
        ...bypassEvent("gate-pretool", "2026-07-09T00:30:00.000Z"), eventName: "PreToolUse", decision: "needs_approval",
        metadata: { harnessDecisionCategory: "ungoverned-external" }
      }
    ];
    const routed = routedReceipt("gate-routed-1", "2026-07-09T02:00:00.000Z");
    dataset.receipts = [
      {
        ...routed, id: "gate-attempt-1", status: "planned", completedAt: undefined,
        metadata: { surface: "codex", invocationId: routed.metadata!.invocationId, attemptStage: "before_execution" }
      },
      routed
    ];
    return dataset;
  };
  const adoptionRow = (batch: ReturnType<typeof buildMetricSnapshotBatch>, metricKey: string, surface = "all") =>
    batch.rows.find((row) => row.metricKey === metricKey && row.dims?.surface === surface);

  it("regression (BASELINE.md caveat 2): refuses to freeze routed/bypass rates over a partially hydrated window", () => {
    // The hydrated snapshot carries 3 of 134 in-window hook events and 2 of 23 receipts —
    // the shape of the 2026-07 incident, where the frozen 7d hub.routed_rate (0.2609)
    // was computed over 17 of 134 actual bypass events while the ledger truth was 0.101.
    // Without an authoritative count the same slice is stored, labelled as a retained slice.
    const ungated = buildMetricSnapshotBatch(new InMemoryHubStore(gateDataset()), SCOPE, { now: NOW });
    expect(adoptionRow(ungated, "hub.routed_rate")).toMatchObject({ value: 0.3333, dims: { coverage: "retained-slice" } });

    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(gateDataset()), SCOPE, {
      now: NOW,
      windowAuthorityCounts: { hookEvents: 134, toolCallReceipts: 23 }
    });

    expect(batch.rows.some((row) => row.metricKey === "hub.routed_rate")).toBe(false);
    expect(batch.rows.some((row) => row.metricKey === "hub.bypass_rate")).toBe(false);
    expect(batch.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({
        metricKey: "hub.routed_rate",
        dims: { surface: "all" },
        reason: expect.stringMatching(/hook_events 3\/134, tool_call_receipts 2\/23.*refusing to freeze/)
      }),
      expect.objectContaining({ metricKey: "hub.bypass_rate", dims: { surface: "all" } })
    ]));
    expect(batch.hubAdoptionProvenance).toEqual({
      mode: "hydrated-incomplete",
      windowStart: "2026-07-03T00:00:00.000Z",
      windowEnd: NOW,
      windowDays: 7,
      hookEvents: { hydrated: 3, authoritative: 134 },
      toolCallReceipts: { hydrated: 2, authoritative: 23 }
    });
  });

  it("refusal is scoped to the adoption block: other metric families still freeze", () => {
    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(gateDataset()), SCOPE, {
      now: NOW,
      windowAuthorityCounts: { hookEvents: 134, toolCallReceipts: 23 }
    });
    expect(batch.rows.some((row) => row.metricKey === "scratchpad.open")).toBe(true);
  });

  it("freezes the hand-computed rates when the hydrated window provably matches the authority", () => {
    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(gateDataset()), SCOPE, {
      now: NOW,
      windowAuthorityCounts: { hookEvents: 3, toolCallReceipts: 2 }
    });

    // 1 successful governed invocation and 2 expressible direct calls: routed 1 / (1 + 2).
    // The two direct calls are also tagged, so the proxy is 2 / (2 + 1).
    expect(adoptionRow(batch, "hub.routed_rate")).toMatchObject({
      value: 0.3333,
      dims: { coverage: "complete-recorded-window", ratioBasis: "routed / (routed + declined)" }
    });
    expect(adoptionRow(batch, "hub.bypass_rate")?.value).toBe(0.6667);
    expect(batch.hubAdoptionProvenance).toMatchObject({
      mode: "hydrated-complete",
      hookEvents: { hydrated: 3, authoritative: 3 },
      toolCallReceipts: { hydrated: 2, authoritative: 2 }
    });
  });

  it("refuses to call a window complete when hydrated counts exceed the authoritative ledger", () => {
    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(gateDataset()), SCOPE, {
      now: NOW,
      windowAuthorityCounts: { hookEvents: 1, toolCallReceipts: 1 }
    });

    expect(batch.rows.some((row) => row.metricKey === "hub.routed_rate")).toBe(false);
    expect(batch.rows.some((row) => row.metricKey === "hub.bypass_rate")).toBe(false);
    expect(batch.hubAdoptionProvenance).toMatchObject({
      mode: "hydrated-incomplete",
      hookEvents: { hydrated: 3, authoritative: 1 },
      toolCallReceipts: { hydrated: 2, authoritative: 1 }
    });
  });

  it("records unverified provenance (null authority) when no authoritative counts are supplied", () => {
    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(gateDataset()), SCOPE, { now: NOW });
    expect(batch.rows.some((row) => row.metricKey === "hub.routed_rate")).toBe(true);
    expect(batch.hubAdoptionProvenance).toMatchObject({
      mode: "unverified",
      windowStart: "2026-07-03T00:00:00.000Z",
      windowEnd: NOW,
      hookEvents: { hydrated: 3, authoritative: null },
      toolCallReceipts: { hydrated: 2, authoritative: null }
    });
  });

  it("does not freeze a future bypass row after a complete zero-count window", () => {
    const dataset = gateDataset();
    dataset.hookEvents = [bypassEvent("future-bypass", "2026-07-10T00:00:00.001Z")];
    dataset.receipts = [];

    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(dataset), SCOPE, {
      now: NOW,
      windowAuthorityCounts: { hookEvents: 0, toolCallReceipts: 0 }
    });

    expect(batch.hubAdoptionProvenance.mode).toBe("hydrated-complete");
    expect(batch.rows.some((row) => row.metricKey === "hub.routed_rate" || row.metricKey === "hub.bypass_rate"))
      .toBe(false);
  });

  it("uses receipt startedAt for both completeness and adoption projection", () => {
    const dataset = gateDataset();
    dataset.hookEvents = [];
    dataset.receipts = [{
      ...routedReceipt("cross-boundary-receipt", "2026-07-02T23:59:59.999Z"),
      completedAt: "2026-07-09T00:00:00.000Z"
    }];

    const batch = buildMetricSnapshotBatch(new InMemoryHubStore(dataset), SCOPE, {
      now: NOW,
      windowAuthorityCounts: { hookEvents: 0, toolCallReceipts: 0 }
    });

    expect(batch.hubAdoptionProvenance.mode).toBe("hydrated-complete");
    expect(batch.rows.some((row) => row.metricKey === "hub.routed_rate" || row.metricKey === "hub.bypass_rate"))
      .toBe(false);
  });
});

describe("hub adoption snapshot freezes the readout's own figures", () => {
  const AT = "2026-07-09T00:00:00.000Z";
  const hook = (id: string, extra: Partial<HookEventRecord> = {}): HookEventRecord => ({
    id, workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, scope: "project", actorId: "agent_codex", surface: "codex",
    eventName: "PostToolUse", toolName: "Read", decision: "record", reason: "snapshot parity fixture", createdAt: AT, ...extra
  });
  const governed = (id: string, extra: Partial<ToolCallReceipt> = {}): ToolCallReceipt[] => [
    {
      id: `${id}-attempt`, workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, actorId: "agent_codex",
      toolName: "hub_invoke_tool", riskLevel: "external", inputHash: `${id}-attempt`, status: "planned", startedAt: AT,
      metadata: { invocationId: id, attemptStage: "before_execution", surface: "codex" }, ...extra
    },
    {
      id: `${id}-final`, workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId, actorId: "agent_codex",
      toolName: "hub_invoke_tool", riskLevel: "external", inputHash: `${id}-final`, status: "executed", startedAt: AT, completedAt: AT,
      metadata: { invocationId: id, finalizationStage: "final", surface: "codex" }, ...extra
    }
  ];
  // Expressible direct calls WITHOUT a bypass tag: the catalog names a governed equivalent.
  const untagged = (id: string) => hook(id, { toolName: "mcp__github__create_issue" });
  const population = (direct: HookEventRecord[], receipts = governed("parity-routed")) => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [
      hook("parity-pretool", { eventName: "PreToolUse", metadata: { harnessDecisionCategory: "ungoverned-external" } }),
      ...direct
    ];
    dataset.receipts = receipts;
    return dataset;
  };
  const freeze = (dataset: ReturnType<typeof createDemoDataset>) => {
    const options = {
      now: NOW, windowDays: 7,
      windowAuthorityCounts: { hookEvents: dataset.hookEvents.length, toolCallReceipts: dataset.receipts.length }
    };
    return {
      batch: buildMetricSnapshotBatch({ snapshot: () => dataset }, SCOPE, options),
      readout: computeHubAdoption(dataset, SCOPE, options)
    };
  };
  const stored = (batch: ReturnType<typeof buildMetricSnapshotBatch>, metricKey: string, surface: string) =>
    batch.rows.find((row) => row.metricKey === metricKey && row.dims?.surface === surface);
  const refusal = (batch: ReturnType<typeof buildMetricSnapshotBatch>, metricKey: string, surface: string) =>
    batch.skipped.find((item) => item.metricKey === metricKey && item.dims.surface === surface)?.reason;

  it("stores routed / (routed + declined), not the tagged-bypass proxy, when direct calls carry no bypass tag", () => {
    const { batch, readout } = freeze(population([untagged("direct-1"), untagged("direct-2"), untagged("direct-3")]));
    expect(readout.total).toMatchObject({ routedRate: 0.25, bypassEvents: 0 });
    expect(stored(batch, "hub.routed_rate", "all")).toMatchObject({
      value: readout.total.routedRate,
      dims: {
        surface: "all", interpretationVersion: "hub-adoption-interpretation-v1",
        ratioBasis: "routed / (routed + declined)", coverage: "complete-recorded-window"
      }
    });
    expect(stored(batch, "hub.routed_rate", "codex")?.value).toBe(readout.byActorSurface[0]!.routedRate);
    // The proxy is still stored, under a basis that cannot pass for the classified ratio.
    expect(stored(batch, "hub.bypass_rate", "all")).toMatchObject({
      value: readout.total.bypassRate, dims: { ratioBasis: expect.stringMatching(/^tagged-bypass-proxy/) }
    });
    expect(batch.rows.filter((row) => row.metricKey === "hub.bypass_rate" && row.dims?.kind !== undefined)
      .every((row) => String(row.dims?.ratioBasis).startsWith("tagged-bypass-proxy"))).toBe(true);
  });

  it("records the refusal instead of 100% routed for a cohort that has receipts and no hooks", () => {
    const dataset = population([untagged("direct-1")], [
      ...governed("parity-routed"),
      ...governed("receipt-only", { actorId: "agent_claude" }).map((row) => ({ ...row, metadata: { ...row.metadata, surface: "claude-code" } }))
    ]);
    const { batch, readout } = freeze(dataset);
    expect(readout.total.routedRate).toBeNull();
    expect(stored(batch, "hub.routed_rate", "all")).toBeUndefined();
    expect(refusal(batch, "hub.routed_rate", "all")).toMatch(/hook coverage cannot be borrowed/);
    expect(stored(batch, "hub.routed_rate", "claude-code")).toBeUndefined();
    expect(refusal(batch, "hub.routed_rate", "claude-code")).toMatch(/no direct PostToolUse evidence/);
    // Negative control: the cohort with its own hooks and receipts is still stored.
    expect(stored(batch, "hub.routed_rate", "codex")?.value).toBe(0.5);
  });

  it("records the refusal instead of a rate for an unknown-heavy window", () => {
    const unknown = (id: string) => hook(id, { toolName: "Bash" });
    const { batch, readout } = freeze(population([untagged("direct-1"), unknown("u-1"), unknown("u-2"), unknown("u-3")]));
    expect(readout.total.routedRate).toBeNull();
    expect(readout.total.classCounts).toMatchObject({ routed: 1, declined: 1, unknown: 3 });
    expect(batch.rows.some((row) => row.metricKey === "hub.routed_rate")).toBe(false);
    expect(refusal(batch, "hub.routed_rate", "all")).toMatch(/unknown\/unclassifiable calls \(3\) exceed/);
  });

  it("aggregates a surface from the same rate function when several actors share it", () => {
    const dataset = population([untagged("direct-1")], [
      ...governed("parity-routed"),
      ...governed("second-actor", { actorId: "agent_claude" })
    ]);
    dataset.hookEvents.push(hook("second-direct", { actorId: "agent_claude", toolName: "mcp__github__create_issue" }));
    const { batch, readout } = freeze(dataset);
    expect(readout.byActorSurface.map((row) => row.routedRate)).toEqual([0.5, 0.5]);
    expect(stored(batch, "hub.routed_rate", "codex")?.value).toBe(0.5);
    expect(stored(batch, "hub.routed_rate", "all")?.value).toBe(readout.total.routedRate);
  });
});

describe("countHydratedLedgerWindow / countLedgerWindow", () => {
  const windowStartMs = Date.parse("2026-07-03T00:00:00.000Z");
  const nowMs = Date.parse(NOW);

  it("counts every scoped row inside the inclusive window on the hydration timestamp columns", async () => {
    const dataset = createDemoDataset();
    const hookEvent = (id: string, createdAt: string, overrides: Partial<HookEventRecord> = {}): HookEventRecord => ({
      id,
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      scope: "project",
      actorId: "agent_codex",
      surface: "codex",
      eventName: "SessionStart",
      decision: "allow",
      reason: "count fixture",
      createdAt,
      ...overrides
    });
    dataset.hookEvents = [
      // Counted: ANY scoped hook event — not just bypass-relevant ones — so the number is
      // apples-to-apples with a store-side COUNT(*).
      hookEvent("count-session", "2026-07-09T00:00:00.000Z"),
      hookEvent("count-at-since", "2026-07-03T00:00:00.000Z"),
      hookEvent("count-at-until", NOW),
      hookEvent("count-global", "2026-07-09T00:00:00.000Z", { projectId: undefined, scope: "global" }),
      // Excluded: outside the window or outside the scope.
      hookEvent("count-before", "2026-07-02T23:59:59.999Z"),
      hookEvent("count-after", "2026-07-10T00:00:00.001Z"),
      hookEvent("count-other-project", "2026-07-09T00:00:00.000Z", { projectId: "proj_other" }),
      hookEvent("count-other-workspace", "2026-07-09T00:00:00.000Z", { workspaceId: "ws_other" })
    ];
    dataset.receipts = [
      {
        id: "count-receipt-in",
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        actorId: "agent_codex",
        toolName: "hub_record_memory",
        riskLevel: "write",
        inputHash: "count-receipt-in",
        status: "executed",
        startedAt: "2026-07-09T00:00:00.000Z",
        completedAt: "2026-07-09T00:00:01.000Z"
      },
      {
        id: "count-receipt-before",
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        actorId: "agent_codex",
        toolName: "hub_record_memory",
        riskLevel: "write",
        inputHash: "count-receipt-before",
        status: "executed",
        startedAt: "2026-06-01T00:00:00.000Z"
      }
    ];

    const direct = countHydratedLedgerWindow(dataset, SCOPE, windowStartMs, nowMs);
    expect(direct).toEqual({ hookEvents: 4, toolCallReceipts: 1 });

    const store = new InMemoryHubStore(dataset);
    await expect(store.countLedgerWindow({
      ...SCOPE,
      since: "2026-07-03T00:00:00.000Z",
      until: NOW
    })).resolves.toEqual({ hookEvents: 4, toolCallReceipts: 1 });
  });

  it("rejects unparseable window bounds", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    await expect(store.countLedgerWindow({ ...SCOPE, since: "not-a-date" }))
      .rejects.toThrow(/countLedgerWindow: unparseable since: not-a-date/);
    await expect(store.countLedgerWindow({ ...SCOPE, since: NOW, until: "later" }))
      .rejects.toThrow(/countLedgerWindow: unparseable until: later/);
  });
});

describe("scheduled metric-snapshot freeze provenance", () => {
  const scheduleFixtures = (store: InMemoryHubStore) => store.createWorkflowSchedule({
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    actorId: "agent_codex",
    surface: "codex",
    name: "Nightly gated metric snapshot",
    targetKind: "metric-snapshot",
    toolInput: { windowDays: 7 },
    intervalMinutes: 24 * 60,
    nextRunAt: NOW,
    now: NOW
  });
  const runInput = (scheduleId: string, idempotencyKey: string) => ({
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    actorId: "agent_codex",
    surface: "codex" as const,
    scheduleId,
    dueAt: NOW,
    idempotencyKey,
    now: NOW
  });

  it("stamps freeze provenance on the sync-path receipt (unverified: no authority counts)", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = scheduleFixtures(store);
    const result = store.runWorkflowScheduleNow(runInput(created.schedule.id, "gated-sync-fire"));
    expect(result.receipt?.metadata).toEqual(expect.objectContaining({
      hubAdoptionProvenance: expect.objectContaining({
        mode: "unverified",
        windowDays: 7,
        windowEnd: NOW,
        hookEvents: expect.objectContaining({ authoritative: null })
      })
    }));
  });

  it("the async path refuses to freeze over a lagging cache and records the refusal in the receipt", async () => {
    // Models the production failure: the durable ledger holds far more in-window rows than the
    // hydrated snapshot (cache syncedAt lagged 2+ days), so the authoritative count outnumbers
    // the local one and the freeze must refuse instead of persisting a wrong ratio.
    class LaggingHydrationStore extends InMemoryHubStore {
      override async countLedgerWindow(): Promise<LedgerWindowCounts> {
        return { hookEvents: 134, toolCallReceipts: 23 };
      }
    }
    const store = new LaggingHydrationStore(createDemoDataset());
    const created = scheduleFixtures(store);
    const input = runInput(created.schedule.id, "gated-async-fire");
    const plan = planWorkflowScheduleRun(store.snapshot(), input);
    if (plan.kind !== "claim") throw new Error(`expected a claim plan; got ${plan.kind}`);
    const claimed = store.appendWorkflowSchedule(plan.claimedSchedule);

    const result = await materializeClaimedWorkflowScheduleRunViaStore(store, input, claimed, plan.key, plan.now);

    const persisted = store.snapshot().metricSnapshots.filter((row) => row.runRef === plan.key);
    expect(persisted.length).toBeGreaterThan(0);
    expect(persisted.some((row) => row.metricKey === "hub.routed_rate" || row.metricKey === "hub.bypass_rate")).toBe(false);
    expect(result.receipt?.metadata).toEqual(expect.objectContaining({
      hubAdoptionProvenance: expect.objectContaining({
        mode: "hydrated-incomplete",
        hookEvents: expect.objectContaining({ authoritative: 134 }),
        toolCallReceipts: expect.objectContaining({ authoritative: 23 })
      })
    }));
  });

  it("keeps a pause written while an async schedule run is in flight", async () => {
    let releaseCount!: (counts: LedgerWindowCounts) => void;
    let markCountStarted!: () => void;
    const countStarted = new Promise<void>((resolve) => {
      markCountStarted = resolve;
    });
    const counts = new Promise<LedgerWindowCounts>((resolve) => {
      releaseCount = resolve;
    });
    class PausableHydrationStore extends InMemoryHubStore {
      override async countLedgerWindow(): Promise<LedgerWindowCounts> {
        markCountStarted();
        return counts;
      }
    }
    const store = new PausableHydrationStore(createDemoDataset());
    const created = scheduleFixtures(store);
    const input = runInput(created.schedule.id, "pause-in-flight");
    const plan = planWorkflowScheduleRun(store.snapshot(), input);
    if (plan.kind !== "claim") throw new Error(`expected a claim plan; got ${plan.kind}`);
    const claimed = store.appendWorkflowSchedule(plan.claimedSchedule);
    const run = materializeClaimedWorkflowScheduleRunViaStore(store, input, claimed, plan.key, plan.now);
    await countStarted;

    store.pauseWorkflowSchedule({
      ...runInput(created.schedule.id, "unused-after-pause"),
      paused: true
    });
    releaseCount({ hookEvents: 0, toolCallReceipts: 0 });
    await run;

    const persisted = store.snapshot().workflowSchedules.find((item) => item.id === created.schedule.id);
    expect(persisted?.status).toBe("paused");
    expect(persisted?.pausedAt).toBe(NOW);
    expect(persisted?.metadata?.pauseReceiptId).toEqual(expect.any(String));
    expect(persisted?.claimToken).toBeUndefined();
    // The run that was in flight is still recorded once, and the paused row does not fire again.
    expect(persisted?.lastRunAt).toBe(NOW);
    expect(persisted?.nextRunAt).toBe("2026-07-11T00:00:00.000Z");
    expect(persisted?.metadata?.activeRunClaim).toBeUndefined();
    expect(persisted?.version).toBeGreaterThan(claimed.version ?? 1);
    const receiptsAfterRun = store.snapshot().receipts.length;
    const later = "2026-07-12T00:00:00.000Z";
    const refire = await store.runWorkflowScheduleNow({
      ...runInput(created.schedule.id, "after-pause"),
      dueAt: "2026-07-11T00:00:00.000Z",
      now: later
    });
    expect(refire.skipped).toBe(true);
    expect(store.snapshot().receipts).toHaveLength(receiptsAfterRun);
    expect(store.snapshot().workflowSchedules.find((item) => item.id === created.schedule.id)?.status).toBe("paused");
  });

  it("finishes a one-shot schedule that is paused while its only run is in flight", async () => {
    let releaseCount!: (counts: LedgerWindowCounts) => void;
    let markCountStarted!: () => void;
    const countStarted = new Promise<void>((resolve) => {
      markCountStarted = resolve;
    });
    const counts = new Promise<LedgerWindowCounts>((resolve) => {
      releaseCount = resolve;
    });
    class PausableHydrationStore extends InMemoryHubStore {
      override async countLedgerWindow(): Promise<LedgerWindowCounts> {
        markCountStarted();
        return counts;
      }
    }
    const store = new PausableHydrationStore(createDemoDataset());
    const created = store.createWorkflowSchedule({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      surface: "codex",
      name: "One-shot gated metric snapshot",
      targetKind: "metric-snapshot",
      toolInput: { windowDays: 7 },
      nextRunAt: NOW,
      now: NOW
    });
    const input = runInput(created.schedule.id, "one-shot-pause-in-flight");
    const plan = planWorkflowScheduleRun(store.snapshot(), input);
    if (plan.kind !== "claim") throw new Error(`expected a claim plan; got ${plan.kind}`);
    const claimed = store.appendWorkflowSchedule(plan.claimedSchedule);
    const run = materializeClaimedWorkflowScheduleRunViaStore(store, input, claimed, plan.key, plan.now);
    await countStarted;

    store.pauseWorkflowSchedule({
      ...runInput(created.schedule.id, "unused-after-pause"),
      paused: true
    });
    releaseCount({ hookEvents: 0, toolCallReceipts: 0 });
    await run;

    // The only run has materialized, so the schedule is terminal: a row left paused here would keep
    // its due slot and be picked up again as a due one-shot the moment someone resumed it.
    const persisted = store.snapshot().workflowSchedules.find((item) => item.id === created.schedule.id);
    expect(persisted?.status).toBe("archived");
    expect(persisted?.archivedAt).toBe(NOW);
    expect(persisted?.metadata?.oneShotCompletedAt).toBe(NOW);
    expect(persisted?.metadata?.pauseReceiptId).toEqual(expect.any(String));
    expect(persisted?.claimToken).toBeUndefined();
    expect(persisted?.metadata?.activeRunClaim).toBeUndefined();
  });
});

describe("metric snapshot regression guard", () => {
  it.each([
    { metricKey: "bench.hublift_pp", previous: 50, current: 39.9, expected: true, threshold: 10 },
    { metricKey: "bench.hublift_pp", previous: 50, current: 40, expected: false, threshold: 10 },
    { metricKey: "health.composite", previous: 0.9, current: 0.84, expected: true, threshold: 0.05 },
    { metricKey: "health.retrieval", previous: 0.9, current: 0.85, expected: false, threshold: 0.05 },
    { metricKey: "hub.routed_rate", previous: 0.9, current: 0.1, expected: false, threshold: undefined }
  ])("checks $metricKey drop $previous -> $current against its default threshold", ({ metricKey, previous, current, expected, threshold }) => {
    const store = new InMemoryHubStore(createDemoDataset());
    appendMetricSnapshots(store, SCOPE, [
      { id: `${metricKey}-old`, metricKey, dims: { surface: "all" }, value: previous, window: "7d", recordedAt: "2026-07-08T00:00:00.000Z" },
      { id: `${metricKey}-new`, metricKey, dims: { surface: "all" }, value: current, window: "7d", recordedAt: "2026-07-09T00:00:00.000Z" }
    ]);

    const regressions = evaluateMetricSnapshotRegressions(store.snapshot().metricSnapshots);
    expect(regressions.length > 0).toBe(expected);
    if (expected) expect(regressions[0]).toMatchObject({ metricKey, previous, current, threshold });
  });

  it("supports exact/prefix threshold overrides and does not alarm without a previous snapshot", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    appendMetricSnapshots(store, SCOPE, [
      { id: "single-bench", metricKey: "bench.hublift_pp", dims: { adapter: "codex" }, value: -100, window: "7d", recordedAt: NOW },
      { id: "health-old", metricKey: "health.composite", dims: {}, value: 0.9, window: "point", recordedAt: "2026-07-08T00:00:00.000Z" },
      { id: "health-new", metricKey: "health.composite", dims: {}, value: 0.7, window: "point", recordedAt: "2026-07-09T00:00:00.000Z" }
    ]);

    expect(evaluateMetricSnapshotRegressions(store.snapshot().metricSnapshots, {
      overrides: { "health.*": 0.25 }
    })).toEqual([]);
    expect(evaluateMetricSnapshotRegressions(store.snapshot().metricSnapshots, {
      overrides: { "health.composite": 0.1 }
    })).toEqual([expect.objectContaining({ metricKey: "health.composite", drop: 0.2, threshold: 0.1 })]);
  });

  it("compares regression history only within the same metric window", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    appendMetricSnapshots(store, SCOPE, [
      { id: "health-7d-old", metricKey: "health.composite", dims: {}, value: 0.9, window: "7d", recordedAt: "2026-07-07T00:00:00.000Z" },
      { id: "health-30d-old", metricKey: "health.composite", dims: {}, value: 0.9, window: "30d", recordedAt: "2026-07-08T00:00:00.000Z" },
      { id: "health-7d-new", metricKey: "health.composite", dims: {}, value: 0.8, window: "7d", recordedAt: "2026-07-09T00:00:00.000Z" },
      { id: "health-30d-new", metricKey: "health.composite", dims: {}, value: 0.8, window: "30d", recordedAt: "2026-07-10T00:00:00.000Z" }
    ]);

    expect(evaluateMetricSnapshotRegressions(store.snapshot().metricSnapshots)).toEqual([
      expect.objectContaining({ metricKey: "health.composite", window: "30d", previous: 0.9, current: 0.8, drop: 0.1 }),
      expect.objectContaining({ metricKey: "health.composite", window: "7d", previous: 0.9, current: 0.8, drop: 0.1 })
    ]);
  });
});

describe("metric snapshot scheduler target", () => {
  it("hydrates the metric series for trends and projection evidence for snapshots/scheduled fires", () => {
    expect(hydrationSectionsForCliCommand("metrics:trend")).toEqual(["kernel", "metrics"]);
    expect(hydrationSectionsForCliCommand("metrics:snapshot")).toEqual(expect.arrayContaining([
      "kernel", "metrics", "host", "receipts", "skills", "skillUsage", "retrieval", "execution"
    ]));
    expect(hydrationSectionsForCliCommand("schedules:due")).toEqual(expect.arrayContaining([
      "metrics", "host", "skills", "skillUsage", "retrieval"
    ]));
  });

  it("executes the collector when due, advances nightly cadence, and is idempotent by fire key", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    appendMetricSnapshots(store, SCOPE, [{
      id: "metric_previous_nightly_health",
      metricKey: "health.governance",
      dims: {},
      value: 1.01,
      window: "point",
      recordedAt: "2026-07-09T00:00:00.000Z"
    }]);
    const created = store.createWorkflowSchedule({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      surface: "codex",
      name: "Nightly metric snapshot",
      targetKind: "metric-snapshot",
      toolInput: { windowDays: 7, codeVersion: "scheduled-sha", tuningVersion: "scheduled-tuning" },
      intervalMinutes: 24 * 60,
      nextRunAt: NOW,
      now: NOW
    });

    const input = {
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      surface: "codex" as const,
      scheduleId: created.schedule.id,
      dueAt: NOW,
      idempotencyKey: "nightly-metric-fire",
      now: NOW
    };
    const healthSnapshotCountBefore = store.snapshot().healthScoreSnapshots.length;
    const first = store.runWorkflowScheduleNow(input);
    const firstRows = store.snapshot().metricSnapshots.filter((row) => row.runRef === "nightly-metric-fire");
    expect(firstRows.length).toBeGreaterThan(0);
    expect(firstRows.every((row) => row.codeVersion === "scheduled-sha" && row.tuningVersion === "scheduled-tuning")).toBe(true);
    expect(first.receipt).toMatchObject({ toolName: "hub_metrics_snapshot", status: "executed" });
    const scheduledHealthSnapshots = store.snapshot().healthScoreSnapshots.slice(healthSnapshotCountBefore);
    expect(scheduledHealthSnapshots).toEqual([
      expect.objectContaining({
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        scope: "project",
        computedAt: NOW,
        createdAt: NOW
      })
    ]);
    expect(first.receipt?.metadata).toEqual(expect.objectContaining({
      healthScoreSnapshotId: scheduledHealthSnapshots[0]!.id,
      healthScoreSnapshotRecovered: false
    }));
    expect(first.regressions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        metricKey: "health.governance",
        previous: 1.01,
        threshold: 0.05
      })
    ]));
    expect(first.receipt?.metadata).toEqual(expect.objectContaining({
      regressionCount: expect.any(Number),
      regressions: first.regressions
    }));
    expect(first.schedule.metadata).toEqual(expect.objectContaining({
      lastMetricRegressionCount: expect.any(Number),
      lastMetricRegressions: first.regressions
    }));
    expect(first.schedule.nextRunAt).toBe("2026-07-11T00:00:00.000Z");

    const retried = store.runWorkflowScheduleNow(input);
    expect(retried.existing).toBe(true);
    expect(store.snapshot().metricSnapshots.filter((row) => row.runRef === "nightly-metric-fire")).toHaveLength(firstRows.length);
    expect(retried.schedule.nextRunAt).toBe(first.schedule.nextRunAt);
    expect(store.snapshot().healthScoreSnapshots).toHaveLength(healthSnapshotCountBefore + 1);
  });

  it("fills a partially persisted fire before creating its receipt and advancing the cadence", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.createWorkflowSchedule({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      surface: "codex",
      name: "Recoverable nightly metric snapshot",
      targetKind: "metric-snapshot",
      toolInput: { windowDays: 7, codeVersion: "recovery-sha", tuningVersion: "recovery-tuning" },
      intervalMinutes: 24 * 60,
      nextRunAt: NOW,
      now: NOW
    });
    const runRef = "partially-persisted-metric-fire";
    const expected = buildMetricSnapshotBatch(store, SCOPE, {
      now: NOW,
      windowDays: 7,
      codeVersion: "recovery-sha",
      tuningVersion: "recovery-tuning",
      runRef,
      source: "projection"
    });
    expect(expected.rows.length).toBeGreaterThan(1);
    appendMetricSnapshots(store, SCOPE, [{ ...expected.rows[0]!, id: "metric_partial_fire_row" }]);

    const input = {
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      surface: "codex" as const,
      scheduleId: created.schedule.id,
      dueAt: NOW,
      idempotencyKey: runRef,
      now: NOW
    };
    const recovered = store.runWorkflowScheduleNow(input);
    const rows = store.snapshot().metricSnapshots.filter((row) => row.runRef === runRef);
    const seriesKeys = rows.map((row) => JSON.stringify([
      row.metricKey,
      Object.entries(row.dims).sort(([left], [right]) => left.localeCompare(right)),
      row.window
    ]));

    expect(recovered.receipt).toMatchObject({
      toolName: "hub_metrics_snapshot",
      status: "executed",
      metadata: expect.objectContaining({
        rowCount: expected.rows.length,
        recoveredRowCount: 1,
        appendedRowCount: expected.rows.length - 1
      })
    });
    expect(rows).toHaveLength(expected.rows.length);
    expect(new Set(seriesKeys).size).toBe(expected.rows.length);
    expect(recovered.schedule.nextRunAt).toBe("2026-07-11T00:00:00.000Z");

    const replayed = store.runWorkflowScheduleNow(input);
    expect(replayed.existing).toBe(true);
    expect(replayed.schedule.nextRunAt).toBe(recovered.schedule.nextRunAt);
    expect(store.snapshot().metricSnapshots.filter((row) => row.runRef === runRef)).toHaveLength(expected.rows.length);
  });

  it("recovers a health snapshot persisted before its receipt without duplicating it", () => {
    class MetricReceiptFailureStore extends InMemoryHubStore {
      private failMetricReceipt = true;

      override appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt {
        if (this.failMetricReceipt && receipt.toolName === "hub_metrics_snapshot") {
          this.failMetricReceipt = false;
          throw new Error("simulated metric snapshot receipt failure");
        }
        return super.appendReceipt(receipt);
      }
    }

    const store = new MetricReceiptFailureStore(createDemoDataset());
    const created = store.createWorkflowSchedule({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      surface: "codex",
      name: "Retryable nightly health snapshot",
      targetKind: "metric-snapshot",
      intervalMinutes: 24 * 60,
      nextRunAt: NOW,
      now: NOW
    });
    const input = {
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      surface: "codex" as const,
      scheduleId: created.schedule.id,
      dueAt: NOW,
      idempotencyKey: "health-before-receipt-fire",
      now: NOW
    };
    const plan = planWorkflowScheduleRun(store.snapshot(), input);
    if (plan.kind !== "claim") throw new Error(`expected a claim plan; got ${plan.kind}`);
    const claimed = store.appendWorkflowSchedule(plan.claimedSchedule);

    expect(() => materializeClaimedWorkflowScheduleRunOnStore(
      store,
      input,
      claimed,
      plan.key,
      plan.now
    )).toThrow(/^simulated metric snapshot receipt failure$/);

    const persistedBeforeRetry = [...store.snapshot().healthScoreSnapshots];
    expect(persistedBeforeRetry).toHaveLength(1);
    expect(persistedBeforeRetry[0]).toMatchObject({ computedAt: NOW, createdAt: NOW });

    const recovered = materializeClaimedWorkflowScheduleRunOnStore(
      store,
      { ...input, now: "2026-07-10T00:01:00.000Z" },
      claimed,
      plan.key,
      "2026-07-10T00:01:00.000Z"
    );

    expect(store.snapshot().healthScoreSnapshots).toEqual(persistedBeforeRetry);
    expect(recovered.receipt).toMatchObject({
      toolName: "hub_metrics_snapshot",
      status: "executed",
      metadata: expect.objectContaining({
        healthScoreSnapshotId: persistedBeforeRetry[0]!.id,
        healthScoreSnapshotRecovered: true
      })
    });
  });

  it("advances a fire whose receipt landed before its schedule update", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const created = store.createWorkflowSchedule({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      surface: "codex",
      name: "Receipt-first metric snapshot",
      targetKind: "metric-snapshot",
      intervalMinutes: 24 * 60,
      nextRunAt: NOW,
      now: NOW
    });
    const runRef = "receipt-first-metric-fire";
    const existingReceipt = store.appendReceipt(createReceipt({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      toolName: "hub_metrics_snapshot",
      riskLevel: "write",
      status: "executed",
      idempotencyKey: `${runRef}:metric-snapshot`,
      outputHash: sha256({ runRef }),
      input: { scheduleId: created.schedule.id }
    }));
    appendMetricSnapshots(store, SCOPE, [{
      id: "metric_receipt_first_row",
      metricKey: "health.composite",
      value: 0.8,
      window: "point",
      runRef,
      recordedAt: NOW
    }]);

    const recovered = store.runWorkflowScheduleNow({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: "agent_codex",
      surface: "codex",
      scheduleId: created.schedule.id,
      dueAt: NOW,
      idempotencyKey: runRef,
      now: NOW
    });

    expect(recovered).toMatchObject({
      existing: true,
      receipt: { id: existingReceipt.id },
      schedule: {
        nextRunAt: "2026-07-11T00:00:00.000Z",
        lastRunAt: NOW,
        metadata: expect.objectContaining({ lastMetricSnapshotRunRef: runRef })
      }
    });
  });
});
