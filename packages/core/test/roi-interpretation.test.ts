import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { buildMetricSnapshotBatch, evaluateMetricSnapshotRegressions, type MetricSnapshot } from "../src/metric-snapshots.js";
import { compareHubAdoption, computeGovernanceRoi, computeHubAdoption } from "../src/roi.js";
import { InMemoryHubStore } from "../src/store.js";
import { setDatasetHydrationDiagnostics } from "../src/store/hydration.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import { finalizeHostExecution } from "../src/transport-tickets.js";
import type { HookEventRecord, HubDataset, McpConnection, ToolCallReceipt, ToolCatalogEntry } from "../src/types.js";

const NOW = "2026-10-10T12:00:00.000Z";
const DAY = 86_400_000;
const PREVIOUS = new Date(Date.parse(NOW) - 7 * DAY - 1).toISOString();
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };

function receipt(id: string, extra: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
  return {
    id, ...SCOPE, actorId: "agent_codex", sessionId: "session-a", toolName: "hub_invoke_tool",
    riskLevel: "external", inputHash: id, status: "executed", startedAt: NOW, ...extra
  };
}

function population(input: { routed?: number; declined?: number; unknown?: number; inexpressible?: number; now?: string } = {}): HubDataset {
  const dataset = createDemoDataset();
  const at = new Date(Date.parse(input.now ?? NOW) - 6 * 60 * 60 * 1000).toISOString();
  const event = (id: string, extra: Partial<HookEventRecord> = {}): HookEventRecord => ({
    id: `${at}-${id}`, ...SCOPE, scope: "project", actorId: "agent_codex", surface: "codex",
    eventName: "PostToolUse", toolName: "Read", decision: "record", reason: "fixture", createdAt: at, ...extra
  });
  dataset.hookEvents = [
    event("local"),
    event("pre", { eventName: "PreToolUse", metadata: { harnessDecisionCategory: "ungoverned-external" } }),
    ...Array.from({ length: input.declined ?? 1 }, (_, i) => event(`declined-${i}`, {
      toolName: "mcp__github__create_issue", metadata: { bypass: { bypassKind: "external-mcp", toolName: "mcp__github__create_issue" } }
    })),
    ...Array.from({ length: input.unknown ?? 0 }, (_, i) => event(`unknown-${i}`, { toolName: "Bash" })),
    ...Array.from({ length: input.inexpressible ?? 0 }, (_, i) => event(`inexpressible-${i}`, { toolName: "mcp__missing__action" }))
  ];
  dataset.receipts = Array.from({ length: input.routed ?? 1 }, (_, i) => [
    receipt(`${at}-attempt-${i}`, {
      startedAt: at, status: "planned", metadata: { invocationId: `invocation-${i}`, attemptStage: "before_execution", surface: "codex" }
    }),
    receipt(`${at}-final-${i}`, {
      startedAt: at, completedAt: at, metadata: { invocationId: `invocation-${i}`, finalizationStage: "final", surface: "codex" }
    })
  ]).flat();
  return dataset;
}

function project(dataset: HubDataset, now = NOW, options: Parameters<typeof computeHubAdoption>[2] = {}) {
  return computeHubAdoption(dataset, SCOPE, {
    now, windowDays: 7,
    windowAuthorityCounts: { hookEvents: dataset.hookEvents.length, toolCallReceipts: dataset.receipts.length },
    ...options
  });
}

const CODEX = { ...SCOPE, actorId: "agent_codex", surface: "codex" as const };

/** A store whose hooks and receipts come from the hub's own writers, with a host-transport tool. */
function governedStore(): InMemoryHubStore {
  const dataset = createDemoDataset();
  dataset.hookEvents = [];
  dataset.receipts = [];
  dataset.mcpConnections.push({
    id: "mcp_adoption_transport", ...SCOPE, ownerId: "user_avenox", scope: "project", name: "adoption-transport",
    transport: "http", endpoint: "https://mcp.example.test", enabled: true, createdAt: "2026-07-13T00:00:00.000Z"
  } satisfies McpConnection);
  dataset.tools.push({
    id: "tool_adoption_transport", ...SCOPE, scope: "project", connectionId: "mcp_adoption_transport", provider: "mcp",
    providerToolSlug: "echo.host", name: "transport.echo", namespace: "transport", description: "Host transport fixture.",
    riskLevel: "read", requiresApproval: false, inputSchema: { type: "object" }, executorBackend: "local-mcp", status: "active"
  } satisfies ToolCatalogEntry);
  const store = new InMemoryHubStore(dataset);
  // The PreToolUse category stamp lives in the CLI hook core; this one row carries its shape.
  store.appendHookEvent({
    id: "adoption-pretool", ...CODEX, scope: "project", sessionId: "session-a", eventName: "PreToolUse",
    toolName: "mcp__github__create_issue", decision: "needs_approval", reason: "fixture", createdAt: NOW,
    metadata: { harnessDecisionCategory: "ungoverned-external" }
  });
  for (const [toolName, toolInput] of [["Read", { file_path: "/tmp/notes.md" }], ["mcp__github__create_issue", { title: "direct" }]] as const) {
    store.appendHookEvent(evaluateHookEvent(store.snapshot(), {
      ...CODEX, sessionId: "session-a", eventName: "PostToolUse", toolName, toolInput
    }).event);
  }
  return store;
}

async function routeThroughHostTransport(store: InMemoryHubStore, sessions: { invoke?: string; finalize?: string }) {
  const offered = await invokeToolThroughHub({
    store, ...CODEX, sessionId: sessions.invoke, toolName: "transport.echo", toolInput: { message: "host me" },
    hostTransport: "offer", enrichment: false
  });
  const ticket = offered.hostExecutionTicket!;
  const finalized = await finalizeHostExecution({
    store, ...SCOPE, actorId: CODEX.actorId, sessionId: sessions.finalize, ticketId: ticket.ticketId,
    inputHash: ticket.inputHash, output: { ok: true }, durationMs: 5
  });
  expect(finalized.status).toBe("finalized");
  return finalized.receipt;
}

async function projectStore(store: InMemoryHubStore, dataset = store.snapshot()) {
  const since = new Date(Date.parse(NOW) - 7 * DAY).toISOString();
  const windowAuthorityCounts = await store.countLedgerWindow({ ...SCOPE, since, until: NOW });
  return computeHubAdoption(dataset, SCOPE, { now: NOW, windowDays: 7, windowAuthorityCounts });
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(NOW)); });
afterEach(() => { vi.useRealTimers(); });

describe("governance ROI evidence interpretation", () => {
  it("keeps missing dollar reports distinct from explicit zero and from token coverage", () => {
    const absent = computeGovernanceRoi([receipt("none"), receipt("tokens", { metadata: { usage: { inputTokens: 120 } } })]);
    expect(absent.reportedCost.usd).toBe(0); // compatibility sum, not a reported zero
    expect(absent.interpretation.capturedUsage.usd).toEqual({ reportedReceipts: 0, eligibleReceipts: 2, coverage: 0, captured: null });
    expect(absent.interpretation.capturedUsage.inputTokens).toEqual({ reportedReceipts: 1, eligibleReceipts: 2, coverage: 0.5, captured: 120 });
    const zero = computeGovernanceRoi([receipt("zero", { metadata: { usage: { usd: 0, tokensOut: 0 } } })]);
    expect(zero.interpretation.capturedUsage.usd).toEqual({ reportedReceipts: 1, eligibleReceipts: 1, coverage: 1, captured: 0 });
    expect(zero.interpretation.capturedUsage.outputTokens.captured).toBe(0);
    expect(zero.interpretation.capturedUsage.inputTokens.captured).toBeNull();
    expect(zero.interpretation.capturedUsage.totalCostUsd).toBeNull();
    expect(zero.interpretation.capturedUsage.savingsUsd).toBeNull();
  });

  it("reports field coverage for valid usage only and never promotes refusals into saved money", () => {
    const roi = computeGovernanceRoi([
      receipt("usd", { metadata: { usage: { costUsd: 0.2 } } }),
      receipt("invalid", { metadata: { usage: { costUsd: -1, inputTokens: Infinity } } }),
      receipt("blocked", { status: "blocked", riskLevel: "destructive", approvalId: "approval-ref" })
    ]);
    expect(roi.interpretation.capturedUsage.usd).toMatchObject({ reportedReceipts: 1, eligibleReceipts: 3, captured: 0.2 });
    expect(roi.interpretation.observedOutcomes).toMatchObject({
      blockedReceipts: 1, harmfulActionsAvoided: null, moneySavedUsd: null, taskBenefit: "UNKNOWN", authorizationCorrectness: "UNKNOWN"
    });
    expect(roi.interpretation.observableBurden.approvalReferencedReceipts).toBe(1);
    expect(roi.interpretation.capturedUsage.aggregation).toBe("receipt-reports-without-billing-deduplication");
  });

  it("labels sampled receipt duration without attributing executor time or overlapping intervals to hub overhead", () => {
    const roi = computeGovernanceRoi([
      receipt("timed", { completedAt: "2026-10-10T12:00:00.125Z" }),
      receipt("missing"),
      receipt("negative", { completedAt: "2026-10-10T11:59:00.000Z" })
    ]);
    expect(roi.interpretation.observableBurden.receiptElapsedMs).toEqual({
      measuredReceipts: 1, eligibleReceipts: 3, coverage: 0.3333, sum: 125, attribution: "receipt-elapsed-including-executor"
    });
    expect(roi.interpretation.observableBurden.incrementalGovernanceOverheadMs).toBeNull();
    expect(roi.interpretation.observableBurden.operatorTimeMs).toBeNull();
  });

  it("reports the actual time span when receipt timestamps use different UTC offsets", () => {
    const roi = computeGovernanceRoi([
      receipt("early", { startedAt: "2026-10-10T13:00:00+03:00", completedAt: "2026-10-10T13:01:00+03:00" }),
      receipt("late", { startedAt: "2026-10-10T12:00:00Z", completedAt: "2026-10-10T12:01:00Z" })
    ]);
    expect(roi.window).toEqual({ earliest: "2026-10-10T10:00:00.000Z", latest: "2026-10-10T12:01:00.000Z" });
  });

  it("does not freeze a fabricated zero-dollar metric from token-only reports", () => {
    const dataset = createDemoDataset();
    dataset.receipts = [receipt("tokens", { metadata: { usage: { inputTokens: 200 } } })];
    const batch = buildMetricSnapshotBatch({ snapshot: () => dataset }, SCOPE, { now: NOW });
    expect(batch.rows.find((row) => row.metricKey === "roi.reported_usd")).toBeUndefined();
    expect(batch.skipped).toContainEqual(expect.objectContaining({ metricKey: "roi.reported_usd", reason: expect.stringMatching(/USD/) }));
    dataset.receipts = [receipt("zero", { metadata: { usage: { costUsd: 0 } } })];
    const zero = buildMetricSnapshotBatch({ snapshot: () => dataset }, SCOPE, { now: NOW });
    expect(zero.rows.find((row) => row.metricKey === "roi.reported_usd")?.value).toBe(0);
  });

  it("keeps captured-cost snapshot histories separate when dollar-reporting coverage changes", () => {
    const dataset = createDemoDataset();
    dataset.receipts = [receipt("reported", { metadata: { usage: { costUsd: 10 } } }), receipt("missing")];
    const first = buildMetricSnapshotBatch({ snapshot: () => dataset }, SCOPE, { now: NOW }).rows.find((row) => row.metricKey === "roi.reported_usd")!;
    dataset.receipts[0]!.metadata = { usage: { costUsd: 1 } };
    dataset.receipts[1]!.metadata = { usage: { costUsd: 1 } };
    const second = buildMetricSnapshotBatch({ snapshot: () => dataset }, SCOPE, { now: NOW }).rows.find((row) => row.metricKey === "roi.reported_usd")!;
    expect(first.dims).toMatchObject({ reportedReceipts: 1, eligibleReceipts: 2, aggregation: "receipt-reports-without-billing-deduplication" });
    expect(second.dims).toMatchObject({ reportedReceipts: 2, eligibleReceipts: 2 });
    expect(second.dims).not.toEqual(first.dims);
    const history: MetricSnapshot[] = [
      { ...first, ...SCOPE, id: "previous", dims: first.dims ?? {}, source: "projection", recordedAt: PREVIOUS },
      { ...second, ...SCOPE, id: "current", dims: second.dims ?? {}, source: "projection", recordedAt: NOW }
    ];
    expect(evaluateMetricSnapshotRegressions(history, { overrides: { "roi.reported_usd": 0 } })).toEqual([]);
    expect(evaluateMetricSnapshotRegressions(history.map((row) => ({ ...row, dims: {} })), { overrides: { "roi.reported_usd": 0 } })).toHaveLength(1);
  });
});

describe("adoption coverage and comparable observations", () => {
  it("shows the denominator, every excluded class and retained-unknown sensitivity beside the ratio", () => {
    const result = project(population({ routed: 2, declined: 2, unknown: 1, inexpressible: 1 }));
    expect(result.total.routedRate).toBe(0.5);
    expect(result.interpretation.ratio).toMatchObject({
      status: "complete-recorded-window", numerator: 2, denominator: 4, contract: "routed / (routed + declined)",
      potentiallyRelevantCalls: 6, classificationCoverage: 0.8333, denominatorCoverage: 0.6667, unknownShare: 0.1667,
      retainedUnknownSensitivity: { lower: 0.4, upper: 0.5 }, excluded: { routed: 0, declined: 0, unknown: 1, inexpressible: 1, local: 1 }
    });
    expect(result.interpretation.observation).toMatchObject({ hookInstallationCoverage: "UNKNOWN", uncapturedActivity: "UNKNOWN" });
    expect(result.interpretation.governanceBenefit).toBe("UNKNOWN");
  });

  it("refuses a ratio for unknown-heavy observations while preserving classified counts", () => {
    const result = project(population({ routed: 1, declined: 1, unknown: 3 }));
    expect(result.total.routedRate).toBeNull();
    expect(result.interpretation.ratio.status).toBe("unavailable");
    expect(result.interpretation.ratio).toMatchObject({ numerator: 1, denominator: 2, unknownShare: 0.6 });
  });

  it("does not borrow another surface's direct hooks to claim that a receipt-only cohort is fully routed", () => {
    const dataset = population();
    dataset.receipts.push(...dataset.receipts.map((row) => ({
      ...row, id: `second-${row.id}`, actorId: "agent_claude", metadata: { ...row.metadata, surface: "claude-code" }
    })));
    const result = project(dataset);
    expect(result.total.routedRate).toBeNull();
    const second = result.byActorSurface.find((row) => row.actorId === "agent_claude")!;
    expect(second.funnel.observedDirect).toBeNull();
    expect(second.routedRate).toBeNull();
    expect(result.interpretation.observation).toMatchObject({ actorSurfaceCohorts: 2, cohortsWithDirectHooks: 1, routedCohortsWithoutDirectHooks: 1 });
    expect(result.measurementGaps.some((gap) => gap.includes("hook coverage cannot be borrowed"))).toBe(true);
  });

  it("keeps a host-transport invocation in its own cohort when the final receipt carries no surface", async () => {
    const store = governedStore();
    const direct = await invokeToolThroughHub({
      store, ...CODEX, sessionId: "session-a", toolName: "hub.get_context", toolInput: { task: "governed" }
    });
    expect(direct.decision).toBe("executed");
    const final = await routeThroughHostTransport(store, { invoke: "session-a", finalize: "session-a" });
    // The writer under test: the hub's own finalization stamps no surface on this receipt.
    expect(final.toolName).toBe("hub_invoke_tool");
    expect(final.metadata?.surface).toBeUndefined();

    const result = await projectStore(store);

    expect(result.coverage.complete).toBe(true);
    expect(result.byActorSurface.map((row) => row.surface)).toEqual(["codex"]);
    expect(result.byActorSurface[0]!.classCounts).toMatchObject({ routed: 2, declined: 1, "failed-attempt": 0 });
    expect(result.total.routedRate).toBe(0.6667);
    expect(result.byActorSurface[0]!.routedRate).toBe(0.6667);
    expect(result.interpretation.observation).toMatchObject({ actorSurfaceCohorts: 1, routedCohortsWithoutDirectHooks: 0 });
    expect(result.measurementGaps.filter((gap) => gap.startsWith("adoptionRatio:"))).toEqual([]);
  });

  it("counts a host-transport invocation once when the finalizer runs under another session", async () => {
    const store = governedStore();
    await routeThroughHostTransport(store, { finalize: "session-finalizer" });

    const result = await projectStore(store);

    expect(result.total.classCounts).toMatchObject({ routed: 1, declined: 1, "failed-attempt": 0 });
    expect(result.total.funnel).toMatchObject({ routeAttempted: 1, succeeded: 1 });
    expect(result.total.routedRate).toBe(0.5);
  });

  it("reports a surface-less governed receipt it cannot place under its own gap, not as a hook-less surface", async () => {
    const store = governedStore();
    const final = await routeThroughHostTransport(store, { invoke: "session-a", finalize: "session-a" });
    // Negative control: the attempt receipt fell out of retention, so nothing names a surface.
    const snapshot = store.snapshot();
    const dataset = { ...snapshot, receipts: snapshot.receipts.filter((row) => row.id !== final.metadata?.toolInvocationAttemptId) };

    const result = computeHubAdoption(dataset, SCOPE, { now: NOW, windowDays: 7 });

    expect(result.total.routedRate).toBeNull();
    const gaps = result.measurementGaps.filter((gap) => gap.startsWith("adoptionRatio:"));
    expect(gaps.some((gap) => gap.includes("1 governed invocations carry no surface"))).toBe(true);
    expect(gaps.some((gap) => gap.includes("hook coverage cannot be borrowed"))).toBe(false);
    expect(result.interpretation.observation.routedCohortsWithoutDirectHooks).toBe(0);
    expect(result.interpretation.ratio.retainedUnknownSensitivity).toEqual({ lower: null, upper: null });
  });

  it("refuses the hook-less cohort and the total, and keeps the cohort that has its own evidence", () => {
    const dataset = population();
    dataset.receipts.push(...dataset.receipts.map((row) => ({
      ...row, id: `second-${row.id}`, actorId: "agent_claude", metadata: { ...row.metadata, surface: "claude-code" }
    })));
    const result = project(dataset);
    const cohort = (surface: string) => result.byActorSurface.find((row) => row.surface === surface)!;
    expect(result.total.routedRate).toBeNull();
    expect(cohort("claude-code")).toMatchObject({ routedRate: null, declinedRate: null });
    // Codex has its own hooks and receipts; another cohort's missing hooks say nothing about it.
    expect(cohort("codex")).toMatchObject({ routedRate: 0.5, declinedRate: 0.5 });
    expect(cohort("codex").classCounts).toMatchObject({ routed: 1, declined: 1 });
  });

  it("withholds every cohort of an actor whose governed call cannot be placed, and no other actor's", () => {
    const dataset = population();
    const second = population();
    dataset.hookEvents.push(...second.hookEvents.map((row) => ({ ...row, id: `second-${row.id}`, actorId: "agent_claude", surface: "claude-code" as const })));
    dataset.receipts.push(...second.receipts.map((row) => ({
      ...row, id: `second-${row.id}`, actorId: "agent_claude", metadata: { ...row.metadata, surface: "claude-code" }
    })));
    dataset.receipts.push(receipt("unplaced-final", { completedAt: NOW, metadata: { invocationId: "unplaced" } }));
    const result = project(dataset);
    const cohort = (surface: string) => result.byActorSurface.find((row) => row.surface === surface)!;
    expect(result.total.routedRate).toBeNull();
    // The unplaced call may belong to codex, so codex's numerator is not established.
    expect(cohort("codex").routedRate).toBeNull();
    expect(cohort("unknown").routedRate).toBeNull();
    expect(cohort("claude-code").routedRate).toBe(0.5);
  });

  it("does not restate a refused ratio as a retained-unknown sensitivity range", () => {
    const dataset = population();
    dataset.receipts.push(...dataset.receipts.map((row) => ({
      ...row, id: `second-${row.id}`, actorId: "agent_claude", metadata: { ...row.metadata, surface: "claude-code" }
    })));
    const hookless = project(dataset);
    expect(hookless.total.routedRate).toBeNull();
    // This refusal is about missing hook coverage. Retained unknown calls cannot bound that,
    // so the range must not hand back the very ratio that was withheld.
    expect(hookless.interpretation.ratio).toMatchObject({
      status: "unavailable", numerator: 2, denominator: 3, retainedUnknownSensitivity: { lower: null, upper: null }
    });

    const receiptOnly = population();
    receiptOnly.hookEvents = [];
    const noHooks = project(receiptOnly);
    expect(noHooks.total.routedRate).toBeNull();
    expect(noHooks.interpretation.ratio).toMatchObject({
      status: "unavailable", numerator: 1, denominator: 1, retainedUnknownSensitivity: { lower: null, upper: null }
    });

    // Unknown direct calls are the one uncertainty the range does describe; it survives that refusal.
    const unknownHeavy = project(population({ routed: 1, declined: 1, unknown: 3 }));
    expect(unknownHeavy.total.routedRate).toBeNull();
    expect(unknownHeavy.interpretation.ratio.retainedUnknownSensitivity).toEqual({ lower: 0.2, upper: 0.5 });
  });

  it("does not report coverage shares of a direct-call population that was never observed", () => {
    const receiptOnly = population();
    receiptOnly.hookEvents = [];
    const noHooks = project(receiptOnly);
    // Counts of retained records stay; a 0% unknown share of calls nobody recorded does not.
    expect(noHooks.interpretation.ratio).toMatchObject({
      status: "unavailable", numerator: 1, denominator: 1,
      classificationCoverage: null, denominatorCoverage: null, unknownShare: null
    });
    // Negative control: an unknown-heavy refusal observed its population, so the shares stand.
    expect(project(population({ routed: 1, declined: 1, unknown: 3 })).interpretation.ratio).toMatchObject({
      status: "unavailable", classificationCoverage: 0.4, denominatorCoverage: 0.4, unknownShare: 0.6
    });
  });

  it("keeps invocation ids scoped to their session instead of collapsing coincidental reuse", () => {
    const dataset = population();
    dataset.receipts.push(...dataset.receipts.map((row) => ({ ...row, id: `later-${row.id}`, sessionId: "session-b" })));
    const result = project(dataset);
    expect(result.total.classCounts.routed).toBe(2);
    expect(result.total.funnel.routeAttempted).toBe(2);
    expect(result.total.classCounts["failed-attempt"]).toBe(0);
  });

  it("caps each requested window before newer activity can crowd a complete historical window out", () => {
    const old = population({ now: PREVIOUS });
    const recent = population({ routed: 10, declined: 10 });
    const dataset = { ...old, hookEvents: [...old.hookEvents, ...recent.hookEvents], receipts: [...old.receipts, ...recent.receipts] };
    const result = project(dataset, PREVIOUS, {
      snapshotEventCap: 3, windowAuthorityCounts: { hookEvents: old.hookEvents.length, toolCallReceipts: old.receipts.length }
    });
    expect(result.coverage.complete).toBe(true);
    expect(result.total.routedRate).toBe(0.5);
    expect(result.coverage.rows).toBe(5);
  });

  it("makes an equal-window observed trend available through the existing compute API", () => {
    const previous = project(population({ now: PREVIOUS, routed: 1, declined: 3 }), PREVIOUS);
    const result = project(population({ routed: 3, declined: 1 }), NOW, { comparisonBaseline: previous });
    expect(result.trend).toMatchObject({ status: "comparable-observations", breaks: [], routedRateDeltaPercentagePoints: 50, governanceBenefit: "UNKNOWN" });
    expect(result.trend!.countChanges).toMatchObject({ routed: 2, declined: -2 });
    expect(result.trend!.overlappingWindows).toBe(false);
  });

  it("computes the trend from counts before rounding the display rates", () => {
    const previous = project(population({ now: PREVIOUS, routed: 1, declined: 2 }), PREVIOUS);
    const current = project(population({ routed: 2, declined: 1 }));
    expect(compareHubAdoption(previous, current).routedRateDeltaPercentagePoints).toBe(33.3333);
  });

  it("refuses catalog-driven denominator changes rather than calling a changed interpretation a trend", () => {
    const previous = project(population({ now: PREVIOUS }), PREVIOUS);
    const dataset = population();
    dataset.tools = [];
    const current = project(dataset);
    const trend = compareHubAdoption(previous, current);
    expect(previous.total.routedRate).toBe(0.5);
    expect(current.total.routedRate).toBe(1);
    expect(trend.status).toBe("incomparable");
    expect(trend.breaks).toContain("catalog-changed");
    expect(trend.breaks).toContain("denominator-coverage-changed");
    expect(trend.routedRateDeltaPercentagePoints).toBeNull();
  });

  it("keeps an unhydrated catalog outside the read diet and refuses catalog-dependent claims", () => {
    const dataset = population({ inexpressible: 1 });
    Object.defineProperty(dataset, "tools", { get: () => { throw new Error("catalog was not hydrated"); } });
    const current = project(dataset, NOW, { catalogAvailable: false });
    expect(current.total.classCounts).toMatchObject({ routed: 1, declined: 0, inexpressible: 0, unknown: 2 });
    expect(current.interpretation.catalogIdentity).toBeNull();
    expect(current.total.routedRate).toBeNull();
    const previous = project(population({ now: PREVIOUS }), PREVIOUS);
    const trend = compareHubAdoption(previous, current);
    expect(trend).toMatchObject({ status: "incomparable", routedRateDeltaPercentagePoints: null });
    expect(trend.breaks).toContain("catalog-unavailable");
    // An authoritative catalog still supports the original classification and comparison.
    expect(project(population()).interpretation.catalogIdentity).toMatch(/^[a-f0-9]{64}$/);
    expect(project(population()).total.routedRate).toBe(0.5);
  });

  it("requires complete catalog hydration even when a caller claims availability", () => {
    const dataset = population({ inexpressible: 1 });
    for (const diagnostics of [
      { degraded: false, tables: [] },
      { degraded: false, tables: [{ table: "tool_catalog_entries", status: "windowed" as const, returned: 1, window: 1 }] },
      { degraded: true, degradedFacets: ["capabilities" as const], tables: [{ table: "tool_catalog_entries", status: "complete" as const, returned: dataset.tools.length }] }
    ]) {
      setDatasetHydrationDiagnostics(dataset, { source: "supabase", generatedAt: NOW, ...diagnostics });
      const result = project(dataset, NOW, { catalogAvailable: true });
      expect(result.interpretation.catalogIdentity).toBeNull();
      expect(result.total).toMatchObject({ classCounts: { routed: 1, declined: 0, inexpressible: 0, unknown: 2 }, routedRate: null });
    }
    setDatasetHydrationDiagnostics(dataset, {
      source: "supabase", generatedAt: NOW, degraded: false,
      tables: [{ table: "tool_catalog_entries", status: "complete", returned: dataset.tools.length }]
    });
    expect(project(dataset).total).toMatchObject({ classCounts: { declined: 1, inexpressible: 1, unknown: 0 }, routedRate: 0.5 });
    dataset.tools = [];
    setDatasetHydrationDiagnostics(dataset, {
      source: "supabase", generatedAt: NOW, degraded: false,
      tables: [{ table: "tool_catalog_entries", status: "empty", returned: 0 }]
    });
    expect(project(dataset).interpretation.catalogIdentity).toMatch(/^[a-f0-9]{64}$/);
    expect(project(dataset).total).toMatchObject({ classCounts: { declined: 0, inexpressible: 2, unknown: 0 }, routedRate: 1 });
  });

  it("refuses the ratio when a missing catalog leaves an external miss unclassified, even below the unknown-heavy gate", () => {
    // Two routed calls and one catalog-matched direct call: 2/3 with the catalog. Without it the
    // miss is unknown (1 of 3, not dominant); publishing 2/2 would report a higher share.
    const dataset = population({ routed: 2, declined: 1 });
    expect(project(dataset).total).toMatchObject({ classCounts: { routed: 2, declined: 1, unknown: 0 } });
    expect(project(dataset).total.routedRate).toBeCloseTo(2 / 3);
    Object.defineProperty(dataset, "tools", { get: () => { throw new Error("catalog was not hydrated"); } });
    const current = project(dataset, NOW, { catalogAvailable: false });
    expect(current.total.classCounts).toMatchObject({ routed: 2, declined: 0, inexpressible: 0, unknown: 1 });
    expect(current.total.routedRate).toBeNull();
    expect(current.total.declinedRate).toBeNull();
    expect(current.measurementGaps).toContain(
      "adoptionRatio: the tool catalog was not hydrated, so 1 external calls cannot be classified as declined or inexpressible"
    );
    expect(current.byActorSurface.length).toBeGreaterThan(0);
    for (const row of current.byActorSurface) expect(row.routedRate).toBeNull();
    // Exact governed rewrite evidence needs no catalog, so it still classifies and publishes.
    const rewritten = population({ routed: 2, declined: 1 });
    for (const event of rewritten.hookEvents) {
      if (event.toolName === "mcp__github__create_issue") {
        event.metadata = { ...event.metadata, governedRewrite: { tool: "hub_invoke_tool", confidence: "exact", input: {} } };
      }
    }
    Object.defineProperty(rewritten, "tools", { get: () => { throw new Error("catalog was not hydrated"); } });
    const exact = project(rewritten, NOW, { catalogAvailable: false });
    expect(exact.total.classCounts).toMatchObject({ routed: 2, declined: 1, unknown: 0 });
    expect(exact.total.routedRate).toBeCloseTo(2 / 3);
    expect(exact.measurementGaps.some((gap) => gap.includes("tool catalog was not hydrated"))).toBe(false);
  });

  it("refuses a rising ratio caused by misses moving into unknown even below the unknown-heavy gate", () => {
    const previous = project(population({ now: PREVIOUS, routed: 1, declined: 2, unknown: 1 }), PREVIOUS);
    const current = project(population({ routed: 1, declined: 1, unknown: 2 }));
    expect(current.total.routedRate!).toBeGreaterThan(previous.total.routedRate!);
    const trend = compareHubAdoption(previous, current);
    expect(trend.breaks).toContain("classification-coverage-changed");
    expect(trend.routedRateDeltaPercentagePoints).toBeNull();
    expect(trend.countChanges).toMatchObject({ routed: 0, declined: -1, unknown: 1 });
  });

  it("keeps partial-slice rates visible but refuses comparison to a complete recorded window", () => {
    const previous = project(population({ now: PREVIOUS }), PREVIOUS);
    const current = project(population(), NOW, { windowAuthorityCounts: { hookEvents: 57_000, toolCallReceipts: 57_000 } });
    expect(current.total.routedRate).toBe(0.5);
    expect(current.interpretation.ratio.status).toBe("retained-slice");
    expect(compareHubAdoption(previous, current)).toMatchObject({
      status: "incomparable", routedRateDeltaPercentagePoints: null, breaks: expect.arrayContaining(["incomplete-recorded-window"])
    });
  });

  it("refuses unequal windows, changed actor cohorts and missing historical interpretation", () => {
    const previous = project(population({ now: PREVIOUS }), PREVIOUS);
    const changedWindow = project(population(), NOW, { windowDays: 14 });
    expect(compareHubAdoption(previous, changedWindow).breaks).toContain("window-duration-changed");
    const dataset = population();
    dataset.hookEvents = dataset.hookEvents.map((row) => ({ ...row, actorId: "different-actor" }));
    dataset.receipts = dataset.receipts.map((row) => ({ ...row, actorId: "different-actor" }));
    expect(compareHubAdoption(previous, project(dataset)).breaks).toContain("cohort-changed");
    const legacy = { ...previous };
    delete (legacy as Partial<typeof legacy>).interpretation;
    expect(compareHubAdoption(legacy, project(population())).breaks).toContain("interpretation-unavailable");
  });

  it("uses stable count-only identities independent of source order without exposing catalog contents", () => {
    const dataset = population();
    const original = project(dataset);
    dataset.tools.reverse(); dataset.hookEvents.reverse(); dataset.receipts.reverse();
    const reversed = project(dataset);
    expect(reversed.interpretation).toEqual(original.interpretation);
    expect(reversed.interpretation.catalogIdentity).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(reversed.interpretation)).not.toContain("github.create_issue");
  });
});
