import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendMetricSnapshots,
  computeHubAdoption,
  createDemoDataset,
  evaluateHookEvent,
  InMemoryHubStore,
  invokeToolThroughHub,
  type HookEventRecord,
  type HubAdoptionFreezeProvenance,
  type LedgerWindowCounts,
  type MetricSnapshot,
  type SkippedMetricSnapshot,
  type ToolCallReceipt
} from "@serai/core";
import { handleMetricsCommand, renderHubAdoptionProvenanceLine } from "../src/handlers/metrics.js";
import { recordHookBudgetExceeded } from "../src/hook-budgets.js";
import {
  claudeProjectTranscriptDir,
  HOOK_LATENCY_BUDGET_EXCEEDED_METRIC,
  HOOK_LATENCY_WALL_METRIC
} from "../src/hook-latency.js";

const SCOPE = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex"
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-07-10T00:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("metrics snapshot CLI handler", () => {
  it("returns a dry-run batch without mutating rows or receipts", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const beforeReceipts = store.snapshot().receipts.length;
    const result = await handleMetricsCommand({
      command: "metrics:snapshot",
      flags: { dryRun: true, codeVersion: "test-sha", now: "2026-07-10T00:00:00.000Z" },
      runtimeStore: store,
      ...SCOPE
    });

    expect(result).toMatchObject({ command: "metrics:snapshot", dryRun: true });
    expect((result.rows as unknown[]).length).toBeGreaterThan(0);
    expect(store.snapshot().metricSnapshots).toEqual([]);
    expect(store.snapshot().receipts).toHaveLength(beforeReceipts);
  });

  it("lists a seeded trend newest-first with delta versus the previous reading", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    appendMetricSnapshots(store, SCOPE, [
      { id: "trend_old", metricKey: "hub.bypass_rate", dims: { surface: "codex" }, value: 0.4, window: "7d", recordedAt: "2026-07-08T00:00:00.000Z" },
      { id: "trend_new", metricKey: "hub.bypass_rate", dims: { surface: "codex" }, value: 0.25, window: "7d", recordedAt: "2026-07-09T00:00:00.000Z" }
    ]);
    const result = await handleMetricsCommand({
      command: "metrics:trend",
      flags: { metric: "hub.bypass_rate", dim: ["surface=codex"], window: "7d", limit: 10 },
      runtimeStore: store,
      ...SCOPE
    });

    expect(result.series).toEqual([
      expect.objectContaining({ id: "trend_new", value: 0.25, delta: -0.15 }),
      expect.objectContaining({ id: "trend_old", value: 0.4, delta: null })
    ]);
  });

  it("freezes verified hub-adoption rates with provenance on the snapshot receipt", async () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [
      {
        id: "cli-gate-bypass-1",
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        scope: "project",
        actorId: SCOPE.actorId,
        surface: "codex",
        eventName: "PostToolUse",
        decision: "record",
        reason: "cli gate fixture",
        createdAt: "2026-07-09T00:00:00.000Z",
        toolName: "mcp__github__create_issue",
        metadata: { bypass: { bypassKind: "external-mcp", toolName: "mcp__github__create_issue" } }
      } satisfies HookEventRecord,
      {
        id: "cli-gate-pretool",
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        scope: "project",
        actorId: SCOPE.actorId,
        surface: "codex",
        eventName: "PreToolUse",
        toolName: "mcp__github__create_issue",
        decision: "needs_approval",
        reason: "cli gate fixture",
        createdAt: "2026-07-09T00:30:00.000Z",
        metadata: { harnessDecisionCategory: "ungoverned-external" }
      } satisfies HookEventRecord,
      {
        id: "cli-gate-bypass-2",
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        scope: "project",
        actorId: SCOPE.actorId,
        surface: "codex",
        eventName: "PostToolUse",
        decision: "record",
        reason: "cli gate fixture",
        createdAt: "2026-07-09T01:00:00.000Z",
        toolName: "mcp__github__create_issue",
        metadata: { bypass: { bypassKind: "external-mcp", toolName: "mcp__github__create_issue" } }
      } satisfies HookEventRecord
    ];
    dataset.receipts = [
      {
        id: "cli-gate-attempt-1",
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        actorId: SCOPE.actorId,
        toolName: "hub_invoke_tool",
        riskLevel: "external",
        inputHash: "cli-gate-attempt-1",
        status: "planned",
        startedAt: "2026-07-09T02:00:00.000Z",
        metadata: { surface: "codex", invocationId: "cli-gate-inv-1", attemptStage: "before_execution" }
      } satisfies ToolCallReceipt,
      {
        id: "cli-gate-routed-1",
        workspaceId: SCOPE.workspaceId,
        projectId: SCOPE.projectId,
        actorId: SCOPE.actorId,
        toolName: "hub_invoke_tool",
        riskLevel: "external",
        inputHash: "cli-gate-routed-1",
        status: "executed",
        startedAt: "2026-07-09T02:00:00.000Z",
        completedAt: "2026-07-09T02:00:01.000Z",
        metadata: { surface: "codex", invocationId: "cli-gate-inv-1", finalizationStage: "final" }
      } satisfies ToolCallReceipt
    ];
    const store = new InMemoryHubStore(dataset);

    const result = await handleMetricsCommand({
      command: "metrics:snapshot",
      flags: { codeVersion: "gate-sha", now: "2026-07-10T00:00:00.000Z" },
      runtimeStore: store,
      ...SCOPE
    });

    // 1 successful governed invocation vs 2 expressible direct calls = routed 1 / (1 + 2), verified
    // complete because the in-memory dataset IS the ledger (hydrated == authoritative).
    const rows = result.rows as MetricSnapshot[];
    expect(rows.find((row) => row.metricKey === "hub.routed_rate" && row.dims?.surface === "all")).toMatchObject({
      value: 0.3333,
      dims: { ratioBasis: "routed / (routed + declined)", coverage: "complete-recorded-window" }
    });
    const provenance = result.hubAdoptionProvenance as HubAdoptionFreezeProvenance;
    expect(provenance).toEqual({
      mode: "hydrated-complete",
      windowStart: "2026-07-03T00:00:00.000Z",
      windowEnd: "2026-07-10T00:00:00.000Z",
      windowDays: 7,
      hookEvents: { hydrated: 3, authoritative: 3 },
      toolCallReceipts: { hydrated: 2, authoritative: 2 }
    });
    const receipt = result.receipt as ToolCallReceipt;
    expect(receipt.metadata).toEqual(expect.objectContaining({ hubAdoptionProvenance: provenance }));
    expect((result.humanLines as string[]).some((line) => line.includes("frozen over a complete window"))).toBe(true);
  });

  it("persists the adoption ratio the readout reports, from receipts and hooks the hub itself wrote", async () => {
    const seed = createDemoDataset();
    seed.hookEvents = [];
    seed.receipts = [];
    const store = new InMemoryHubStore(seed);
    const codex = { ...SCOPE, surface: "codex" as const, sessionId: "session_snapshot_parity" };
    // The PreToolUse category stamp lives in the hook core; this one row carries its shape.
    store.appendHookEvent({
      id: "parity-pretool", ...codex, scope: "project", eventName: "PreToolUse", toolName: "mcp__github__create_issue",
      decision: "needs_approval", reason: "fixture", createdAt: "2026-07-10T00:00:00.000Z",
      metadata: { harnessDecisionCategory: "ungoverned-external" }
    } satisfies HookEventRecord);
    // Three direct calls to a tool the catalog can express, recorded by the hook evaluator.
    for (const title of ["a", "b", "c"]) {
      store.appendHookEvent(evaluateHookEvent(store.snapshot(), {
        ...codex, eventName: "PostToolUse", toolName: "mcp__github__create_issue", toolInput: { title }
      }).event);
    }
    // One governed call: the router writes its attempt and final receipts.
    const governed = await invokeToolThroughHub({ store, ...codex, toolName: "hub.get_context", toolInput: { task: "parity" } });
    expect(governed.decision).toBe("executed");
    const flags = { codeVersion: "parity-sha", now: "2026-07-10T00:00:00.000Z" };
    const scope = { workspaceId: SCOPE.workspaceId, projectId: SCOPE.projectId };
    const readoutNow = async () => computeHubAdoption(store.snapshot(), scope, {
      now: flags.now, windowDays: 7,
      windowAuthorityCounts: await store.countLedgerWindow({ ...scope, since: "2026-07-03T00:00:00.000Z", until: flags.now })
    });
    const persisted = (metricKey: string, surface: string, runRef: string) => store.snapshot().metricSnapshots
      .find((row) => row.metricKey === metricKey && row.dims.surface === surface && row.runRef === runRef);

    const readout = await readoutNow();
    await handleMetricsCommand({ command: "metrics:snapshot", flags: { ...flags, runId: "first" }, runtimeStore: store, ...SCOPE });

    expect(readout.total.routedRate).toBe(0.25);
    expect(persisted("hub.routed_rate", "all", "first")).toMatchObject({
      value: readout.total.routedRate,
      dims: {
        interpretationVersion: readout.interpretation.version, ratioBasis: readout.interpretation.ratio.contract,
        coverage: "complete-recorded-window"
      }
    });
    expect(persisted("hub.bypass_rate", "all", "first")).toMatchObject({
      value: readout.total.bypassRate, dims: { ratioBasis: expect.stringMatching(/^tagged-bypass-proxy/) }
    });

    // Negative control: a second surface routes through the hub and has no hooks. The readout
    // refuses the total, and so does the publisher; the surface with its own evidence is kept.
    const mcpOnly = await invokeToolThroughHub({
      store, ...codex, surface: "mcp", sessionId: "session_mcp_only", toolName: "hub.get_context", toolInput: { task: "mcp only" }
    });
    expect(mcpOnly.decision).toBe("executed");
    const refused = await readoutNow();
    const second = await handleMetricsCommand({
      command: "metrics:snapshot", flags: { ...flags, runId: "second" }, runtimeStore: store, ...SCOPE
    });

    expect(refused.total.routedRate).toBeNull();
    expect(persisted("hub.routed_rate", "all", "second")).toBeUndefined();
    expect(second.skipped as SkippedMetricSnapshot[]).toContainEqual(expect.objectContaining({
      metricKey: "hub.routed_rate",
      dims: expect.objectContaining({ surface: "all" }),
      reason: expect.stringMatching(/hook coverage cannot be borrowed/)
    }));
    expect(persisted("hub.routed_rate", "codex", "second")?.value).toBe(0.25);
  });

  it("regression: refuses to freeze the routed rate when the durable ledger outcounts the hydrated snapshot", async () => {
    // Models BASELINE.md caveat 2: the runtime cache lagged the durable ledger, so the frozen
    // hub.routed_rate (26.1%) was computed over 17 of 134 in-window bypass events while the
    // ledger recompute gave 10.1%. The store-side authoritative count now exposes the lag and
    // the CLI must refuse the freeze instead of persisting the wrong number.
    class LaggingHydrationStore extends InMemoryHubStore {
      override async countLedgerWindow(): Promise<LedgerWindowCounts> {
        return { hookEvents: 134, toolCallReceipts: 23 };
      }
    }
    const store = new LaggingHydrationStore(createDemoDataset());

    const result = await handleMetricsCommand({
      command: "metrics:snapshot",
      flags: { codeVersion: "gate-sha", now: "2026-07-10T00:00:00.000Z" },
      runtimeStore: store,
      ...SCOPE
    });

    const persisted = store.snapshot().metricSnapshots;
    expect(persisted.length).toBeGreaterThan(0);
    expect(persisted.some((row) => row.metricKey === "hub.routed_rate" || row.metricKey === "hub.bypass_rate")).toBe(false);
    const skipped = result.skipped as SkippedMetricSnapshot[];
    expect(skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({
        metricKey: "hub.routed_rate",
        reason: expect.stringMatching(/incompletely hydrated.*refusing to freeze/)
      })
    ]));
    expect((result.hubAdoptionProvenance as HubAdoptionFreezeProvenance).mode).toBe("hydrated-incomplete");
    const receipt = result.receipt as ToolCallReceipt;
    expect(receipt.metadata).toEqual(expect.objectContaining({
      hubAdoptionProvenance: expect.objectContaining({ mode: "hydrated-incomplete" })
    }));
    expect((result.humanLines as string[]).some((line) => line.includes("REFUSED"))).toBe(true);
  });

  it("normalizes a sub-day --days to the 7d default for the count window and provenance", async () => {
    // Before the gate, `--days 0.5` floored to a 0-day bench/count window while the projection
    // silently used 7d — the provenance now pins that all three windows agree.
    const store = new InMemoryHubStore(createDemoDataset());
    const result = await handleMetricsCommand({
      command: "metrics:snapshot",
      flags: { dryRun: true, days: 0.5, now: "2026-07-10T00:00:00.000Z" },
      runtimeStore: store,
      ...SCOPE
    });
    const provenance = result.hubAdoptionProvenance as HubAdoptionFreezeProvenance;
    expect(provenance.windowDays).toBe(7);
    expect(provenance.windowStart).toBe("2026-07-03T00:00:00.000Z");
  });

  it.each([
    { mode: "hydrated-complete" as const, expected: /frozen over a complete window/ },
    { mode: "hydrated-incomplete" as const, expected: /REFUSED — window incompletely hydrated/ },
    { mode: "unverified" as const, expected: /completeness unverified/ }
  ])("renders the $mode provenance verdict", ({ mode, expected }) => {
    const line = renderHubAdoptionProvenanceLine({
      mode,
      windowStart: "2026-07-03T00:00:00.000Z",
      windowEnd: "2026-07-10T00:00:00.000Z",
      windowDays: 7,
      hookEvents: { hydrated: 17, authoritative: mode === "unverified" ? null : 134 },
      toolCallReceipts: { hydrated: 6, authoritative: mode === "unverified" ? null : 23 }
    });
    expect(line).toMatch(expected);
    expect(line).toContain("hook_events=17/");
    expect(line).toContain("[7d 2026-07-03T00:00:00.000Z..2026-07-10T00:00:00.000Z]");
  });

  it("renders and records each regression window explicitly", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    appendMetricSnapshots(store, SCOPE, [
      { id: "guard-7d-old", metricKey: "health.composite", value: 0.9, window: "7d", recordedAt: "2026-07-07T00:00:00.000Z" },
      { id: "guard-30d-old", metricKey: "health.composite", value: 0.9, window: "30d", recordedAt: "2026-07-08T00:00:00.000Z" },
      { id: "guard-7d-new", metricKey: "health.composite", value: 0.8, window: "7d", recordedAt: "2026-07-09T00:00:00.000Z" },
      { id: "guard-30d-new", metricKey: "health.composite", value: 0.8, window: "30d", recordedAt: "2026-07-10T00:00:00.000Z" }
    ]);
    const previousExitCode = process.exitCode;

    try {
      const result = await handleMetricsCommand({
        command: "metrics:guard",
        flags: { surface: "codex" },
        runtimeStore: store,
        ...SCOPE
      });
      const regressions = result.regressions as Array<{ window: string }>;
      const humanLines = result.humanLines as string[];
      const scratchpad = result.scratchpad as { note: { body: string } };

      expect(regressions.map((item) => item.window)).toEqual(["30d", "7d"]);
      expect(humanLines[1]).toContain("window");
      expect(humanLines.some((line) => line.includes("30d"))).toBe(true);
      expect(humanLines.some((line) => line.includes("7d"))).toBe(true);
      expect(scratchpad.note.body).toContain("health.composite [30d]");
      expect(scratchpad.note.body).toContain("health.composite [7d]");
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});

// HOOK-LATENCY-METRIC (GPT0916-36-D1): hook wall latency is a published metric that may go red.
// `metrics snapshot` maps the doctor readout (Claude Code transcripts on this host + the deadline
// ledger) into metric rows. No new flag and no new top-level key: only extra rows.
describe("metrics snapshot publishes hook wall latency", () => {
  const NOW = "2026-07-10T00:00:00.000Z";
  const PROJECT_ROOT = "/fixture/serai-repo";
  const SNAPSHOT_KEYS = ["command", "dryRun", "rows", "skipped", "hubAdoptionProvenance", "receipt", "humanLines"].sort();
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "serai-metrics-hook-latency-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function hookLine(event: string, durationMs: number, type = "hook_success"): string {
    return JSON.stringify({
      type: "attachment",
      timestamp: "2026-07-09T10:00:00.000Z",
      attachment: {
        type,
        hookName: event,
        hookEvent: event,
        command: event === "SessionStart" ? "hub session-start --surface claude-code --harness" : "hub-hook hook-prompt --surface claude-code --harness",
        durationMs,
        exitCode: 0
      }
    });
  }

  function writeTranscript(lines: string[]): void {
    const dir = claudeProjectTranscriptDir(PROJECT_ROOT, home);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "session.jsonl");
    writeFileSync(path, `${lines.join("\n")}\n`);
    const mtime = Date.parse("2026-07-09T12:00:00.000Z") / 1000;
    utimesSync(path, mtime, mtime);
  }

  async function snapshot(store: InMemoryHubStore, flags: Record<string, unknown> = {}) {
    return handleMetricsCommand({
      command: "metrics:snapshot",
      flags: { codeVersion: "hook-sha", now: NOW, runId: "run-hook-latency", ...flags },
      runtimeStore: store,
      ...SCOPE,
      hookLatencyRoots: { projectRoot: PROJECT_ROOT, homeDir: home }
    });
  }

  const hookRows = (rows: unknown): MetricSnapshot[] =>
    (rows as MetricSnapshot[]).filter((row) => row.metricKey.startsWith("hook.latency."));

  it("maps per-event p50/p95 and deadline hits into dry-run rows, skipping a censored p95", async () => {
    writeTranscript([
      ...[100, 200, 300, 400, 500, 600, 700, 800, 900, 1_000].map((ms) => hookLine("SessionStart", ms)),
      // Only failed prompt runs carry durations here, so the row is censored and its p95 unjudged.
      hookLine("UserPromptSubmit", 1_200, "hook_non_blocking_error"),
      hookLine("UserPromptSubmit", 2_400, "hook_non_blocking_error")
    ]);
    recordHookBudgetExceeded(home, { at: "2026-07-09T11:00:00.000Z", event: "PreToolUse", command: "hook-pretool", surface: "codex", budgetMs: 20_000 });
    const store = new InMemoryHubStore(createDemoDataset());

    const result = await snapshot(store, { dryRun: true });

    expect(Object.keys(result).sort()).toEqual(SNAPSHOT_KEYS);
    const rows = hookRows(result.rows);
    const shape = rows.map((row) => ({ metricKey: row.metricKey, dims: row.dims, value: row.value, window: row.window, source: row.source }));
    expect(shape).toEqual(expect.arrayContaining([
      { metricKey: HOOK_LATENCY_WALL_METRIC, dims: { event: "SessionStart", quantile: "p50", surface: "claude-code", censored: false }, value: 500, window: "7d", source: "bench" },
      { metricKey: HOOK_LATENCY_WALL_METRIC, dims: { event: "SessionStart", quantile: "p95", surface: "claude-code", censored: false }, value: 1_000, window: "7d", source: "bench" },
      { metricKey: HOOK_LATENCY_WALL_METRIC, dims: { event: "UserPromptSubmit", quantile: "p50", surface: "claude-code", censored: true }, value: 1_200, window: "7d", source: "bench" },
      { metricKey: HOOK_LATENCY_BUDGET_EXCEEDED_METRIC, dims: { event: "SessionStart", surface: "all" }, value: 0, window: "7d", source: "bench" },
      { metricKey: HOOK_LATENCY_BUDGET_EXCEEDED_METRIC, dims: { event: "UserPromptSubmit", surface: "all" }, value: 0, window: "7d", source: "bench" },
      { metricKey: HOOK_LATENCY_BUDGET_EXCEEDED_METRIC, dims: { event: "PreToolUse", surface: "all" }, value: 1, window: "7d", source: "bench" }
    ]));
    expect(rows).toHaveLength(6);
    expect(rows.some((row) => row.dims.event === "UserPromptSubmit" && row.dims.quantile === "p95")).toBe(false);
    // Same provenance as the projection rows frozen in this batch.
    expect(rows.every((row) => row.recordedAt === NOW && row.codeVersion === "hook-sha" && row.runRef === "run-hook-latency" && typeof row.tuningVersion === "string")).toBe(true);
    expect(store.snapshot().metricSnapshots).toEqual([]);
  });

  it("persists the hook rows with the batch and counts them on the receipt", async () => {
    writeTranscript([hookLine("SessionStart", 4_000), hookLine("SessionStart", 6_000)]);
    const store = new InMemoryHubStore(createDemoDataset());

    const result = await snapshot(store);

    const persisted = store.snapshot().metricSnapshots ?? [];
    expect(hookRows(persisted).map((row) => [row.metricKey, row.dims.quantile ?? null, row.value])).toEqual([
      [HOOK_LATENCY_WALL_METRIC, "p50", 4_000],
      [HOOK_LATENCY_WALL_METRIC, "p95", 6_000],
      [HOOK_LATENCY_BUDGET_EXCEEDED_METRIC, null, 0]
    ]);
    expect(hookRows(persisted).every((row) => row.workspaceId === SCOPE.workspaceId && row.projectId === SCOPE.projectId)).toBe(true);
    expect((result.receipt as ToolCallReceipt).metadata).toMatchObject({ rowCount: persisted.length });
    expect((result.rows as unknown[]).length).toBe(persisted.length);
  });

  it("adds no hook rows when the transcript directory is empty or missing", async () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const missing = await snapshot(store, { dryRun: true });
    mkdirSync(claudeProjectTranscriptDir(PROJECT_ROOT, home), { recursive: true });
    const empty = await snapshot(store, { dryRun: true });

    for (const result of [missing, empty]) {
      expect(Object.keys(result).sort()).toEqual(SNAPSHOT_KEYS);
      expect(hookRows(result.rows)).toEqual([]);
      expect((result.rows as unknown[]).length).toBeGreaterThan(0);
    }
  });

  it("ignores transcript runs older than the snapshot window", async () => {
    writeTranscript([JSON.stringify({ ...JSON.parse(hookLine("SessionStart", 900)), timestamp: "2026-06-01T00:00:00.000Z" })]);
    const store = new InMemoryHubStore(createDemoDataset());
    expect(hookRows((await snapshot(store, { dryRun: true })).rows)).toEqual([]);
  });
});
