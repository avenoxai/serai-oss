import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildContextBundle,
  computeHubAdoption,
  createDemoDataset,
  evaluateHookEventFromBundle,
  InMemoryHubStore,
  resolveSessionStartHubAdoptionWindowAuthorityCounts,
  type ContextBundle,
  type HookEventRecord,
  type HubDataset,
  type LedgerWindowCountQuery,
  type ToolCallReceipt
} from "@serai/core";
import { buildHarnessContextInjection } from "../src/harness-hook.js";

const NOW = new Date("2026-08-01T12:00:00.000Z");
const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" } as const;

function bypassEvent(): HookEventRecord {
  return {
    id: "adoption_banner_bypass",
    ...SCOPE,
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    eventName: "PostToolUse",
    toolName: "Bash",
    decision: "record",
    reason: "recorded",
    createdAt: "2026-07-31T12:00:00.000Z",
    metadata: { bypass: { bypassKind: "egress-bash", commandHead: "curl" } }
  };
}

function declinedEvent(id: string): HookEventRecord {
  return {
    id,
    ...SCOPE,
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    eventName: "PostToolUse",
    toolName: "mcp__github__create_issue",
    decision: "record",
    reason: "recorded",
    createdAt: "2026-07-31T12:00:00.000Z",
    metadata: { bypass: { bypassKind: "external-mcp", toolName: "mcp__github__create_issue" } }
  };
}

function nudgeEvent(): HookEventRecord {
  return {
    id: "adoption_banner_nudge",
    ...SCOPE,
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    eventName: "PreToolUse",
    toolName: "mcp__github__create_issue",
    decision: "needs_approval",
    reason: "route through the hub",
    createdAt: "2026-07-31T12:30:00.000Z",
    metadata: { harnessDecisionCategory: "ungoverned-external" }
  };
}

function routedAttemptReceipt(): ToolCallReceipt {
  return {
    id: "adoption_banner_attempt",
    ...SCOPE,
    actorId: "agent_codex",
    toolName: "hub_invoke_tool",
    riskLevel: "external",
    inputHash: "adoption_banner_attempt_input",
    status: "planned",
    startedAt: "2026-07-31T13:00:00.000Z",
    metadata: {
      invocationId: "adoption_banner_invocation",
      attemptStage: "before_execution",
      targetToolName: "provider.safe_call",
      surface: "codex"
    }
  };
}

function routedReceipt(): ToolCallReceipt {
  return {
    id: "adoption_banner_receipt",
    ...SCOPE,
    actorId: "agent_codex",
    toolName: "hub_invoke_tool",
    riskLevel: "external",
    inputHash: "adoption_banner_input",
    status: "executed",
    startedAt: "2026-07-31T13:00:00.000Z",
    completedAt: "2026-07-31T13:00:01.000Z",
    metadata: {
      invocationId: "adoption_banner_invocation",
      finalizationStage: "final",
      targetToolName: "provider.safe_call",
      surface: "codex"
    }
  };
}

function bannerContext(dataset: HubDataset, authority?: { hookEvents: number; toolCallReceipts: number }): ContextBundle {
  const context = buildContextBundle(dataset, {
    ...SCOPE,
    actorId: "agent_codex",
    surface: "codex",
    lifecycle: "session-start"
  });
  context.hubAdoption = computeHubAdoption(dataset, SCOPE, {
    now: NOW,
    windowDays: 7,
    windowAuthorityCounts: authority
  });
  return context;
}

async function evaluatedBannerContext(
  dataset: HubDataset,
  authorityStore: unknown
): Promise<{
  context: ContextBundle;
  counts: Awaited<ReturnType<typeof resolveSessionStartHubAdoptionWindowAuthorityCounts>>;
}> {
  const counts = await resolveSessionStartHubAdoptionWindowAuthorityCounts(authorityStore, SCOPE, {
    now: NOW,
    timeoutMs: 50
  });
  const context = buildContextBundle(dataset, {
    ...SCOPE,
    actorId: "agent_codex",
    surface: "codex",
    lifecycle: "session-start"
  });
  const evaluation = evaluateHookEventFromBundle(dataset, {
    ...SCOPE,
    actorId: "agent_codex",
    surface: "codex",
    eventName: "SessionStart"
  }, context, {
    hubAdoptionNow: NOW,
    ...(counts ? { windowAuthorityCounts: counts } : {})
  });
  if (!evaluation.context) throw new Error("SessionStart evaluation did not return its context bundle");
  return { context: evaluation.context, counts };
}

describe("SessionStart hub-adoption banner honesty", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders the honest null and gap reason when the complete window has zero receipts", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [bypassEvent()];
    dataset.receipts = [];

    const text = buildHarnessContextInjection(bannerContext(dataset, { hookEvents: 1, toolCallReceipts: 0 }));

    expect(text).toContain("hub adoption 7d: measurement gap (receipts.available=0 while bypass/hook events exist — hydration incomplete or store degraded)");
    expect(text).not.toContain("routed 0% · bypass 100%");
    expect(text).not.toMatch(/hub adoption 7d: routed \d+% · (?:bypass|declined) \d+%/);
  });

  it("renders honest routed and declined rates when authority counts make them measurable", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [
      declinedEvent("adoption_banner_declined_1"),
      declinedEvent("adoption_banner_declined_2"),
      nudgeEvent()
    ];
    dataset.receipts = [routedAttemptReceipt(), routedReceipt()];

    const context = bannerContext(dataset, { hookEvents: 3, toolCallReceipts: 2 });
    const text = buildHarnessContextInjection(context);

    expect(context.hubAdoption?.total.routedRate).toBeCloseTo(1 / 3);
    expect(context.hubAdoption?.total.declinedRate).toBeCloseTo(2 / 3);
    expect(text).toContain("hub adoption 7d: routed 33% · declined 67% · top miss: external-mcp");
    expect(text).not.toContain("routed 33% · bypass 67%");
  });

  it("renders the gap when coverage is sound but no call is classified (routedRate null, bypassRate non-null)", () => {
    // Regression pin for the exact class that blocked the original lane: a gate keyed on
    // coverage.truncated alone goes green here and prints an arithmetic lie from the
    // deprecated counters. Coverage is COMPLETE ({1,1}), yet routedRate is null because a
    // bypass event is not a classified routed/declined call — the banner must refuse.
    const dataset = createDemoDataset();
    dataset.hookEvents = [bypassEvent()];
    dataset.receipts = [routedReceipt()];

    const context = bannerContext(dataset, { hookEvents: 1, toolCallReceipts: 1 });
    const text = buildHarnessContextInjection(context);

    expect(context.hubAdoption?.total.routedRate).toBeNull();
    expect(text).toContain("hub adoption 7d: measurement gap");
    expect(text).not.toMatch(/hub adoption 7d: routed \d+% · (?:bypass|declined) \d+%/);
  });

  it("renders partial hydration as incomplete instead of a percentage", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [declinedEvent("adoption_banner_partial_declined"), nudgeEvent()];
    dataset.receipts = [routedAttemptReceipt(), routedReceipt()];

    const context = bannerContext(dataset, { hookEvents: 200, toolCallReceipts: 200 });
    const text = buildHarnessContextInjection(context);

    expect(context.hubAdoption?.total.routedRate).toBe(0.5);
    expect(context.hubAdoption?.coverage.complete).toBe(false);
    expect(context.hubAdoption?.measurementGaps.every((gap) => !gap.startsWith("adoptionRatio:"))).toBe(true);
    expect(text).toContain("hub adoption 7d: measurement gap (source hydration is incomplete (hook_events 2/200, receipts 2/200))");
    expect(text).not.toMatch(/hub adoption 7d: routed \d+% · (?:bypass|declined) \d+%/);
  });

  it("renders unverified hydration as unknown instead of a percentage", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [declinedEvent("adoption_banner_unknown_declined"), nudgeEvent()];
    dataset.receipts = [routedAttemptReceipt(), routedReceipt()];

    const context = bannerContext(dataset);
    const text = buildHarnessContextInjection(context);

    expect(context.hubAdoption?.total.routedRate).toBe(0.5);
    expect(context.hubAdoption?.coverage.complete).toBe(false);
    expect(context.hubAdoption?.measurementGaps.every((gap) => !gap.startsWith("adoptionRatio:"))).toBe(true);
    expect(text).toContain("hub adoption 7d: measurement gap (source completeness is unknown (hook_events 2/?, receipts 2/?))");
    expect(text).not.toMatch(/hub adoption 7d: routed \d+% · (?:bypass|declined) \d+%/);
  });

  it("threads authoritative store counts through normal SessionStart and renders qualified coverage", async () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [
      declinedEvent("adoption_banner_session_declined_1"),
      declinedEvent("adoption_banner_session_declined_2"),
      nudgeEvent()
    ];
    dataset.receipts = [routedAttemptReceipt(), routedReceipt()];

    const { context, counts } = await evaluatedBannerContext(dataset, new InMemoryHubStore(dataset));
    const text = buildHarnessContextInjection(context);

    expect(counts).toEqual({ hookEvents: 3, toolCallReceipts: 2 });
    expect(context.hubAdoption?.total.routedRate).toBeCloseTo(1 / 3);
    expect(context.hubAdoption?.coverage.complete).toBe(true);
    expect(context.hubAdoption?.windowCoverage).toMatchObject({
      truncated: false,
      hookEvents: { hydratedWindow: 3, authoritativeWindow: 3, truncated: false },
      receipts: { hydratedWindow: 2, authoritativeWindow: 2, truncated: false }
    });
    expect(text).toContain("hub adoption 7d: routed 33% · declined 67% · top miss: external-mcp");
  });

  it("keeps the honest SessionStart measurement gap when the store cannot supply counts", async () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [declinedEvent("adoption_banner_unavailable_declined"), nudgeEvent()];
    dataset.receipts = [routedAttemptReceipt(), routedReceipt()];

    const { context, counts } = await evaluatedBannerContext(dataset, {});
    const text = buildHarnessContextInjection(context);

    expect(counts).toBeUndefined();
    expect(context.hubAdoption?.coverage.complete).toBe(false);
    expect(context.hubAdoption?.windowCoverage.truncated).toBe("unknown");
    expect(text).toContain("hub adoption 7d: measurement gap (source completeness is unknown (hook_events 2/?, receipts 2/?))");
    expect(text).not.toMatch(/hub adoption 7d: routed \d+% · (?:bypass|declined) \d+%/);
  });

  it("uses the exact seven-day ledger window and accepts authoritative zero-count boundaries", async () => {
    let query: LedgerWindowCountQuery | undefined;
    const counts = await resolveSessionStartHubAdoptionWindowAuthorityCounts({
      async countLedgerWindow(input: LedgerWindowCountQuery) {
        query = input;
        return { hookEvents: 0, toolCallReceipts: 0 };
      }
    }, SCOPE, { now: NOW, timeoutMs: 50 });

    expect(counts).toEqual({ hookEvents: 0, toolCallReceipts: 0 });
    expect(query).toEqual({
      ...SCOPE,
      since: "2026-07-25T12:00:00.000Z",
      until: NOW.toISOString(),
      signal: expect.any(AbortSignal)
    });
  });

  it("degrades missing stores or scope, malformed counts, thrown reads, and timed-out reads to unavailable", async () => {
    await expect(resolveSessionStartHubAdoptionWindowAuthorityCounts(
      null,
      SCOPE,
      { now: NOW, timeoutMs: 50 }
    )).resolves.toBeUndefined();

    let called = false;
    const validCounter = {
      async countLedgerWindow() {
        called = true;
        return { hookEvents: 0, toolCallReceipts: 0 };
      }
    };
    await expect(resolveSessionStartHubAdoptionWindowAuthorityCounts(
      validCounter,
      { workspaceId: "", projectId: SCOPE.projectId },
      { now: NOW, timeoutMs: 50 }
    )).resolves.toBeUndefined();
    await expect(resolveSessionStartHubAdoptionWindowAuthorityCounts(
      validCounter,
      SCOPE,
      { now: "not-a-date", timeoutMs: 50 }
    )).resolves.toBeUndefined();
    expect(called).toBe(false);

    await expect(resolveSessionStartHubAdoptionWindowAuthorityCounts({
      async countLedgerWindow() {
        return { hookEvents: -1, toolCallReceipts: 1.5 };
      }
    }, SCOPE, { now: NOW, timeoutMs: 50 })).resolves.toBeUndefined();

    await expect(resolveSessionStartHubAdoptionWindowAuthorityCounts({
      async countLedgerWindow(): Promise<never> {
        throw new Error("authoritative count unavailable");
      }
    }, SCOPE, { now: NOW, timeoutMs: 50 })).resolves.toBeUndefined();

    const timedOut = resolveSessionStartHubAdoptionWindowAuthorityCounts({
      async countLedgerWindow(): Promise<never> {
        return await new Promise<never>(() => {});
      }
    }, SCOPE, { now: NOW, timeoutMs: 25 });
    await vi.advanceTimersByTimeAsync(25);
    await expect(timedOut).resolves.toBeUndefined();
  });
});
