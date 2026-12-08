import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { buildMetricSnapshotBatch } from "../src/metric-snapshots.js";
import { computeHubAdoption } from "../src/roi.js";
import { HUB_ADOPTION_READOUT_SDK_IMPACT } from "../src/sdk-evolution.js";
import { InMemoryHubStore } from "../src/store.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import type { HookEventRecord, ToolCallReceipt } from "../src/types.js";

const NOW = new Date("2026-07-16T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

let sequence = 0;

function agoDays(days: number): string {
  return new Date(NOW.getTime() - days * DAY_MS).toISOString();
}

function agoHours(hours: number): string {
  return new Date(NOW.getTime() - hours * 60 * 60 * 1000).toISOString();
}

function hookEvent(overrides: Partial<HookEventRecord> = {}): HookEventRecord {
  sequence += 1;
  return {
    id: `adoption_hook_${sequence}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    eventName: "PostToolUse",
    toolName: "Bash",
    decision: "record",
    reason: "recorded",
    createdAt: agoDays(1),
    ...overrides
  };
}

function bypassEvent(createdAt: string): HookEventRecord {
  return hookEvent({
    createdAt,
    metadata: { bypass: { bypassKind: "credential-bash", commandHead: "credential-helper" } }
  });
}

function declinedEvent(createdAt: string): HookEventRecord {
  return hookEvent({
    createdAt,
    toolName: "mcp__github__create_issue",
    metadata: { bypass: { bypassKind: "external-mcp", toolName: "mcp__github__create_issue" } }
  });
}

function nudgeEvent(createdAt: string): HookEventRecord {
  return hookEvent({
    createdAt,
    eventName: "PreToolUse",
    toolName: "mcp__github__create_issue",
    decision: "needs_approval",
    metadata: { harnessDecisionCategory: "ungoverned-external" }
  });
}

function routedAttemptReceipt(startedAt: string, invocationId: string): ToolCallReceipt {
  sequence += 1;
  return {
    id: `adoption_receipt_${sequence}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    toolName: "hub_invoke_tool",
    riskLevel: "external",
    inputHash: `adoption_input_${sequence}`,
    status: "planned",
    startedAt,
    metadata: {
      invocationId,
      attemptStage: "before_execution",
      targetToolName: "provider.safe_call",
      surface: "codex"
    }
  };
}

function routedReceipt(completedAt: string): ToolCallReceipt {
  sequence += 1;
  return {
    id: `adoption_receipt_${sequence}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    toolName: "hub_invoke_tool",
    riskLevel: "external",
    inputHash: `adoption_input_${sequence}`,
    status: "executed",
    startedAt: completedAt,
    completedAt,
    metadata: {
      invocationId: `adoption_invocation_${sequence}`,
      finalizationStage: "final",
      targetToolName: "provider.safe_call",
      surface: "codex"
    }
  };
}

describe("computeHubAdoption honest snapshot windows", () => {
  beforeEach(() => {
    sequence = 0;
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("ignores dense non-tool hook traffic before capping and preserves the sound routed/declined split", () => {
    const dataset = createDemoDataset();
    const directEvents = [declinedEvent(agoDays(6)), declinedEvent(agoHours(1))];
    const offered = nudgeEvent(agoHours(2));
    const unrelatedLifecycleEvents = Array.from({ length: 12 }, (_unused, index) => hookEvent({
      id: `unrelated_lifecycle_${index}`,
      createdAt: agoHours((index + 1) / 10),
      eventName: "SessionStart",
      metadata: { ordinaryTelemetry: true }
    }));
    dataset.hookEvents = [...directEvents, offered, ...unrelatedLifecycleEvents];
    const routed = routedReceipt(agoDays(5));
    dataset.receipts = [routedAttemptReceipt(agoDays(5), routed.metadata!.invocationId as string), routed];

    const readout = computeHubAdoption(
      dataset,
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      {
        windowDays: 7,
        snapshotEventCap: 3,
        windowAuthorityCounts: { hookEvents: dataset.hookEvents.length, toolCallReceipts: dataset.receipts.length }
      }
    );

    expect(readout.total.hubRoutedCalls).toBe(1);
    expect(readout.total.bypassEvents).toBe(2);
    expect(readout.total.classCounts.declined).toBe(2);
    expect(readout.total.classCounts.inexpressible).toBe(0);
    expect(readout.total.routedRate).toBeCloseTo(1 / 3);
    expect(readout.total.declinedRate).toBeCloseTo(2 / 3);
    expect(readout.total.bypassRate).toBeCloseTo(2 / 3);
    expect(readout.measurementGaps).toEqual([]);
    expect(readout.coverage).toEqual({
      rows: 5,
      window: { start: agoDays(7), end: NOW.toISOString(), days: 7 },
      observedSpan: { oldest: agoDays(6), newest: agoHours(1) },
      complete: true
    });
    expect(readout.windowCoverage.hookEvents).toMatchObject({
      available: unrelatedLifecycleEvents.length + directEvents.length + 1,
      eligible: directEvents.length + 1,
      considered: directEvents.length + 1,
      truncated: false
    });
    expect(readout.windowCoverage.effectiveWindowStart).toBe(readout.windowStart);
  });

  it("caps relevant families independently and exposes each family's real effective window", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [bypassEvent(agoDays(3)), bypassEvent(agoDays(2)), bypassEvent(agoDays(1))];
    dataset.receipts = [routedReceipt(agoDays(6)), routedReceipt(agoDays(5)), routedReceipt(agoDays(4))];

    const readout = computeHubAdoption(
      dataset,
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      {
        windowDays: 7,
        snapshotEventCap: 2,
        windowAuthorityCounts: { hookEvents: dataset.hookEvents.length, toolCallReceipts: dataset.receipts.length }
      }
    );

    expect(readout.windowCoverage.truncated).toBe(true);
    expect(readout.windowCoverage.hookEvents).toMatchObject({
      available: 3,
      eligible: 3,
      considered: 2,
      truncated: true,
      effectiveWindowStart: agoDays(2),
      effectiveWindowDays: 2
    });
    expect(readout.windowCoverage.receipts).toMatchObject({
      available: 3,
      eligible: 3,
      considered: 2,
      truncated: true,
      effectiveWindowStart: agoDays(5),
      effectiveWindowDays: 5
    });
    expect(readout.windowCoverage.hookEvents.effectiveWindowKnown).toBe(true);
    expect(readout.windowCoverage.receipts.effectiveWindowKnown).toBe(true);
    expect(Date.parse(readout.windowCoverage.hookEvents.oldestConsideredAt!)).toBeLessThanOrEqual(
      Date.parse(readout.windowCoverage.hookEvents.newestConsideredAt!)
    );
    expect(Date.parse(readout.windowCoverage.receipts.oldestConsideredAt!)).toBeLessThanOrEqual(
      Date.parse(readout.windowCoverage.receipts.newestConsideredAt!)
    );
    expect(Date.parse(readout.windowCoverage.receipts.effectiveWindowStart)).toBeLessThan(
      Date.parse(readout.windowCoverage.hookEvents.effectiveWindowStart)
    );
    expect(readout.windowCoverage.effectiveWindowStart).toBe(agoDays(2));
    expect(readout.windowCoverage.effectiveWindowDays).toBe(2);
    expect(readout.total.hubRoutedCalls).toBe(2);
    expect(readout.total.bypassEvents).toBe(2);
    expect(readout.total.classCounts.inexpressible).toBe(2);
    expect(readout.total.routedRate).toBeNull();
    expect(readout.total.declinedRate).toBeNull();
    expect(readout.total.bypassRate).toBeNull();
    expect(readout.measurementGaps.some((gap) => gap.startsWith("coverage: source coverage is truncated"))).toBe(true);
    expect(readout.windowCoverage.note).toContain("measured independently");
  });

  it("answers from the bounded hydrated slice while marking incomplete ledger coverage", () => {
    const dataset = createDemoDataset();
    const routed = routedReceipt(agoHours(1));
    dataset.hookEvents = [declinedEvent(agoHours(2)), nudgeEvent(agoHours(3))];
    dataset.receipts = [
      routedAttemptReceipt(agoHours(1), routed.metadata!.invocationId as string),
      routed
    ];

    const readout = computeHubAdoption(
      dataset,
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      {
        windowDays: 7,
        windowAuthorityCounts: { hookEvents: 57_000, toolCallReceipts: 57_000 }
      }
    );

    expect(readout.total.routedRate).toBe(0.5);
    expect(readout.total.declinedRate).toBe(0.5);
    expect(readout.coverage).toEqual({
      rows: 4,
      window: { start: agoDays(7), end: NOW.toISOString(), days: 7 },
      observedSpan: { oldest: agoHours(3), newest: agoHours(1) },
      complete: false
    });
    expect(readout.windowCoverage).toMatchObject({
      truncated: true,
      hookEvents: { hydratedWindow: 2, authoritativeWindow: 57_000 },
      receipts: { hydratedWindow: 2, authoritativeWindow: 57_000 }
    });
    expect(readout.measurementGaps).toEqual(expect.arrayContaining([
      expect.stringMatching(/^coverage: source hydration is incomplete/)
    ]));
    expect(readout.measurementGaps.some((gap) => gap.startsWith("adoptionRatio: source hydration"))).toBe(false);
  });

  it("uses the unknown third state when zero activity has no completeness proof", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [];
    dataset.receipts = [];

    const readout = computeHubAdoption(
      dataset,
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      { windowDays: 7 }
    );

    expect(readout.total.hubRoutedCalls).toBe(0);
    expect(readout.total.bypassEvents).toBe(0);
    expect(readout.total.classifiedToolCalls).toBe(0);
    expect(readout.total.classCounts).toEqual({
      routed: 0,
      declined: 0,
      inexpressible: 0,
      local: 0,
      "destructive-local": 0,
      unknown: 0,
      "failed-attempt": 0
    });
    expect(readout.total.routedRate).toBeNull();
    expect(readout.total.declinedRate).toBeNull();
    expect(readout.total.bypassRate).toBeNull();
    expect(readout.total.funnel.observedDirect).toBeNull();
    expect(readout.total.funnel.succeeded).toBeNull();
    expect(readout.windowCoverage.truncated).toBe("unknown");
    expect(readout.windowCoverage.hookEvents.truncated).toBe("unknown");
    expect(readout.windowCoverage.receipts.truncated).toBe("unknown");
    expect(readout.windowCoverage.note).toContain("cannot be proven complete");
    expect(readout.windowCoverage.effectiveWindowStart).toBe(readout.windowStart);
    expect(readout.coverage.observedSpan).toEqual({ oldest: null, newest: null });
    expect(readout.windowCoverage.effectiveWindowDays).toBe(7);
  });

  it("classifies the public adoption readout as runtime-only SDK state", () => {
    expect(HUB_ADOPTION_READOUT_SDK_IMPACT.ownerCapabilities).toEqual(["harness", "metricSnapshots"]);
    expect(HUB_ADOPTION_READOUT_SDK_IMPACT.publicReadout.disposition).toBe("runtime-only");
    expect(HUB_ADOPTION_READOUT_SDK_IMPACT.publicReadout.reason).toContain("coverage");
    expect(HUB_ADOPTION_READOUT_SDK_IMPACT.capabilityGapCounts.disposition).toBe("runtime-only");
    expect(HUB_ADOPTION_READOUT_SDK_IMPACT.capabilityGapCounts.reason).toMatch(/fixed count-only/i);
    expect(HUB_ADOPTION_READOUT_SDK_IMPACT.capabilityGapCounts.reason).toMatch(/commands, environment values, credentials/i);
    expect(HUB_ADOPTION_READOUT_SDK_IMPACT.cliSurface.disposition).toBe("runtime-only");
    expect(HUB_ADOPTION_READOUT_SDK_IMPACT.cliSurface.reason).toContain("no durable resource kind");
  });

  it("keeps the tagged bypass proxy for a window in which the agent routed nothing", () => {
    const dataset = createDemoDataset();
    const older = routedReceipt(agoDays(20));
    dataset.hookEvents = [bypassEvent(agoDays(2)), bypassEvent(agoDays(1))];
    dataset.receipts = [routedAttemptReceipt(agoDays(20), older.metadata!.invocationId as string), older];
    // The ledger count for the window is authoritative and matches: zero receipts is a measured zero.
    const options = { now: NOW, windowDays: 7, windowAuthorityCounts: { hookEvents: 2, toolCallReceipts: 0 } };

    const readout = computeHubAdoption(dataset, { workspaceId: "ws_demo", projectId: "proj_serai" }, options);

    expect(readout.windowCoverage.truncated).toBe(false);
    expect(readout.windowCoverage.receipts).toMatchObject({
      available: 2, eligible: 0, ignored: 2, considered: 0, hydratedWindow: 0, authoritativeWindow: 0, truncated: false
    });
    expect(readout.total.bypassEvents).toBe(2);
    expect(readout.total.bypassRate).toBe(1);
    expect(readout.byActorSurface[0]).toMatchObject({ surface: "codex", bypassRate: 1 });
    expect(readout.measurementGaps.some((gap) => gap.includes("receipts.available=0"))).toBe(false);
    // The classified ratio stays refused for its own reason: no governed attempt inside the window.
    expect(readout.total.routedRate).toBeNull();
    expect(readout.measurementGaps.filter((gap) => gap.startsWith("adoptionRatio:"))[0])
      .toBe("adoptionRatio: no successful governed invocations or verified expressible direct calls are present");

    const batch = buildMetricSnapshotBatch({ snapshot: () => dataset }, { workspaceId: "ws_demo", projectId: "proj_serai" }, options);
    expect(batch.hubAdoptionProvenance.mode).toBe("hydrated-complete");
    expect(batch.rows.find((row) => row.metricKey === "hub.bypass_rate" && row.dims?.surface === "all")?.value).toBe(1);

    // Negative control: with no governed receipt retained at all, a degraded receipt read cannot be
    // told from an agent that never routed, so the proxy stays withheld.
    dataset.receipts = [];
    const unretained = computeHubAdoption(dataset, { workspaceId: "ws_demo", projectId: "proj_serai" }, options);
    expect(unretained.total.bypassRate).toBeNull();
    expect(unretained.measurementGaps.some((gap) => gap.includes("receipts.available=0"))).toBe(true);
    const refused = buildMetricSnapshotBatch({ snapshot: () => dataset }, { workspaceId: "ws_demo", projectId: "proj_serai" }, options);
    expect(refused.rows.some((row) => row.metricKey === "hub.bypass_rate" && row.dims?.surface === "all")).toBe(false);
  });

  it("freezes the bypass proxy for a real store whose window holds only direct calls", async () => {
    const seed = createDemoDataset();
    seed.hookEvents = [];
    seed.receipts = [];
    const store = new InMemoryHubStore(seed);
    const actor = {
      workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const,
      sessionId: "session_all_bypass"
    };
    // Three weeks ago the agent routed one call: the router writes its attempt and final receipts.
    vi.setSystemTime(new Date(NOW.getTime() - 20 * DAY_MS));
    const governed = await invokeToolThroughHub({
      store, ...actor, toolName: "hub.get_context", toolInput: { task: "older governed call" }
    });
    expect(governed.decision).toBe("executed");
    // Inside the window it only calls tools directly; the hook evaluator tags them as bypasses.
    vi.setSystemTime(new Date(NOW.getTime() - DAY_MS));
    for (const command of ["curl https://example.com/a", "curl https://example.com/b"]) {
      store.appendHookEvent(evaluateHookEvent(store.snapshot(), {
        ...actor, eventName: "PostToolUse", toolName: "Bash", toolInput: { command }
      }).event);
    }
    vi.setSystemTime(NOW);
    const scope = { workspaceId: actor.workspaceId, projectId: actor.projectId };
    const windowAuthorityCounts = await store.countLedgerWindow({ ...scope, since: agoDays(7), until: NOW.toISOString() });
    expect(windowAuthorityCounts).toEqual({ hookEvents: 2, toolCallReceipts: 0 });

    const batch = buildMetricSnapshotBatch(store, scope, { now: NOW, windowDays: 7, windowAuthorityCounts });

    expect(batch.hubAdoptionProvenance.mode).toBe("hydrated-complete");
    expect(batch.rows.find((row) => row.metricKey === "hub.bypass_rate" && row.dims?.surface === "all")?.value).toBe(1);
    expect(batch.skipped.some((item) => item.metricKey === "hub.bypass_rate" && item.dims.surface === "all")).toBe(false);
  });

  it("refuses a ratio when bypass events exist but the complete receipt window is empty", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [bypassEvent(agoDays(1))];
    dataset.receipts = [];

    const readout = computeHubAdoption(
      dataset,
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      {
        windowDays: 7,
        windowAuthorityCounts: { hookEvents: 1, toolCallReceipts: 0 }
      }
    );

    expect(readout.windowCoverage.truncated).toBe(false);
    expect(readout.total.bypassEvents).toBe(1);
    expect(readout.total.bypassRate).toBeNull();
    expect(readout.total.routedRate).toBeNull();
    expect(readout.measurementGaps).toContain(
      "adoptionRatio: receipts.available=0 while bypass/hook events exist — hydration incomplete or store degraded; ratio not computable"
    );
  });
});
