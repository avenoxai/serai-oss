import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeGovernanceRoi, computeHubAdoption, scopeReceipts } from "../src/roi.js";
import { createDemoDataset } from "../src/fixtures.js";
import type { HookEventRecord, ToolCallReceipt } from "../src/types.js";

// Receipt-native governance ROI is a pure, deterministic read-side projection over
// the real ToolCallReceipt fields. These tests pin the rollup over typed fixtures
// (explicit timestamps → no clock dependence) and prove the honesty contract: it
// never fakes the not-yet-emitted dimensions, and reported cost is 0 until usage
// is reported.

let seq = 0;
function receipt(overrides: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
  seq += 1;
  return {
    id: `rcpt_${seq}`,
    workspaceId: "ws_demo",
    actorId: "agent_codex",
    toolName: "demo.tool",
    riskLevel: "read",
    inputHash: `in_${seq}`,
    status: "executed",
    startedAt: "2026-06-26T00:00:00.000Z",
    ...overrides
  };
}

let eventSeq = 0;
function hookEvent(overrides: Partial<HookEventRecord> = {}): HookEventRecord {
  eventSeq += 1;
  return {
    id: `hook_${eventSeq}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    eventName: "PostToolUse",
    toolName: "Bash",
    decision: "record",
    reason: "recorded",
    createdAt: "2026-06-26T00:00:00.000Z",
    ...overrides
  };
}

describe("computeGovernanceRoi", () => {
  it("returns a well-formed empty rollup for no receipts (no fabricated signal)", () => {
    const roi = computeGovernanceRoi([]);
    expect(roi.receiptCount).toBe(0);
    expect(roi.rates).toEqual({ executed: 0, blocked: 0, failed: 0 });
    expect(roi.byStatus).toEqual({ planned: 0, blocked: 0, executed: 0, failed: 0 });
    expect(roi.byRisk).toEqual({ read: 0, write: 0, external: 0, destructive: 0 });
    expect(roi.latencyMs).toEqual({ measuredCount: 0, p50: null, p95: null, max: null });
    expect(roi.reportedCost.receiptsWithUsage).toBe(0);
    expect(roi.visibleSequenceAdjacency).toBe(true); // vacuously true
    expect(roi.chainContiguousByScope).toBe(true); // deprecated alias mirrors it
    expect(roi.gaps.length).toBeGreaterThanOrEqual(3);
    expect(roi.gaps.some((g) => g.startsWith("chain_verification:"))).toBe(true);
  });

  it("counts status + risk, derives rates, and isolates external/destructive executions", () => {
    const receipts = [
      receipt({ status: "executed", riskLevel: "read" }),
      receipt({ status: "blocked", riskLevel: "external" }), // blocked → NOT a governed external execution
      receipt({ status: "executed", riskLevel: "external" }),
      receipt({ status: "executed", riskLevel: "destructive" }),
      receipt({ status: "failed", riskLevel: "write" })
    ];
    const roi = computeGovernanceRoi(receipts);
    expect(roi.receiptCount).toBe(5);
    expect(roi.byStatus).toEqual({ planned: 0, blocked: 1, executed: 3, failed: 1 });
    expect(roi.byRisk).toEqual({ read: 1, write: 1, external: 2, destructive: 1 });
    expect(roi.rates.executed).toBeCloseTo(3 / 5);
    expect(roi.rates.blocked).toBeCloseTo(1 / 5);
    expect(roi.rates.failed).toBeCloseTo(1 / 5);
    expect(roi.governedExternalExecuted).toBe(2); // executed external + executed destructive
  });

  it("measures real latency (startedAt→completedAt) with nearest-rank p50/p95", () => {
    const base = "2026-06-26T00:00:00.000Z";
    const at = (ms: number) => new Date(new Date(base).getTime() + ms).toISOString();
    const receipts = [100, 200, 300, 400].map((ms) =>
      receipt({ startedAt: base, completedAt: at(ms) })
    );
    receipts.push(receipt({ startedAt: base })); // no completedAt → excluded from latency
    const roi = computeGovernanceRoi(receipts);
    expect(roi.latencyMs.measuredCount).toBe(4);
    expect(roi.latencyMs.p50).toBe(200);
    expect(roi.latencyMs.p95).toBe(400);
    expect(roi.latencyMs.max).toBe(400);
    expect(roi.window.earliest).toBe(base);
    expect(roi.window.latest).toBe(at(400));
  });

  it("counts approval-gated calls", () => {
    const roi = computeGovernanceRoi([
      receipt({ approvalId: "appr_1" }),
      receipt({ approvalId: "appr_2" }),
      receipt({})
    ]);
    expect(roi.approval.gatedCount).toBe(2);
    expect(roi.approval.gatedRate).toBeCloseTo(2 / 3);
  });

  it("rolls up reported cost from metadata.usage, tolerating field aliases", () => {
    const receipts = [
      receipt({ metadata: { usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.01 } } }),
      receipt({ metadata: { usage: { tokensIn: 200, tokensOut: 80, cachedTokens: 30, usd: 0.02 } } }),
      receipt({ metadata: { note: "no usage here" } }),
      receipt({})
    ];
    const roi = computeGovernanceRoi(receipts);
    expect(roi.reportedCost.receiptsWithUsage).toBe(2);
    expect(roi.reportedCost.inputTokens).toBe(300);
    expect(roi.reportedCost.outputTokens).toBe(130);
    expect(roi.reportedCost.cachedInputTokens).toBe(30);
    expect(roi.reportedCost.usd).toBeCloseTo(0.03);
    expect(roi.gaps.some((g) => g.startsWith("reported_cost: partial"))).toBe(true);
  });

  it("flags zero-cost honestly when no receipt reports usage", () => {
    const roi = computeGovernanceRoi([receipt({}), receipt({})]);
    expect(roi.reportedCost.usd).toBe(0);
    expect(roi.gaps.some((g) => g.startsWith("reported_cost: 0 receipts"))).toBe(true);
  });

  describe("visibleSequenceAdjacency (NOT chain integrity)", () => {
    it("is true when every visible per-ledger sequence run is adjacent", () => {
      const roi = computeGovernanceRoi([
        receipt({ sessionId: "s1", sequence: 0 }),
        receipt({ sessionId: "s1", sequence: 1 }),
        receipt({ sessionId: "s1", sequence: 2 }),
        receipt({ sessionId: "s2", sequence: 0 }), // independent ledger
        receipt({ sessionId: "s2", sequence: 1 })
      ]);
      expect(roi.visibleSequenceAdjacency).toBe(true);
    });

    it("is false when a visible ledger run has a sequence gap (loss/window smell)", () => {
      const roi = computeGovernanceRoi([
        receipt({ sessionId: "s1", sequence: 0 }),
        receipt({ sessionId: "s1", sequence: 2 }) // missing 1
      ]);
      expect(roi.visibleSequenceAdjacency).toBe(false);
    });

    it("keeps chainContiguousByScope as a value-identical deprecated alias", () => {
      const adjacent = computeGovernanceRoi([
        receipt({ sessionId: "s1", sequence: 0 }),
        receipt({ sessionId: "s1", sequence: 1 })
      ]);
      expect(adjacent.chainContiguousByScope).toBe(adjacent.visibleSequenceAdjacency);
      expect(adjacent.chainContiguousByScope).toBe(true);

      const gapped = computeGovernanceRoi([
        receipt({ sessionId: "s1", sequence: 0 }),
        receipt({ sessionId: "s1", sequence: 5 })
      ]);
      expect(gapped.chainContiguousByScope).toBe(gapped.visibleSequenceAdjacency);
      expect(gapped.chainContiguousByScope).toBe(false);
    });

    // The honest-semantics pins: what the metric provably CANNOT see. Each of these
    // reports `true`, which is exactly why it may not be scored as integrity evidence.
    it("reports true for a windowed suffix that never includes genesis", () => {
      // A hydration window (REFRESH_EVENT_WINDOW) shows only the tail of a long ledger.
      const roi = computeGovernanceRoi([
        receipt({ sessionId: "s1", sequence: 1998 }),
        receipt({ sessionId: "s1", sequence: 1999 })
      ]);
      expect(roi.visibleSequenceAdjacency).toBe(true);
    });

    it("reports true for a one-row-per-ledger slice, whatever the sequence", () => {
      const roi = computeGovernanceRoi([
        receipt({ sessionId: "s1", sequence: 41 }),
        receipt({ sessionId: "s2", sequence: 7 }),
        receipt({ sessionId: "s3", sequence: 900 })
      ]);
      expect(roi.visibleSequenceAdjacency).toBe(true);
    });

    it("reports true when the hash links are broken but the sequences stay adjacent", () => {
      // No hash is read or recomputed: a rewritten predecessor hash is invisible here.
      const roi = computeGovernanceRoi([
        receipt({ sessionId: "s1", sequence: 0, receiptHash: "a".repeat(64) }),
        receipt({ sessionId: "s1", sequence: 1, receiptHash: "b".repeat(64), previousReceiptHash: "f".repeat(64) })
      ]);
      expect(roi.visibleSequenceAdjacency).toBe(true);
    });

    it("ignores receipts with no sequence instead of treating them as a gap", () => {
      const roi = computeGovernanceRoi([
        receipt({ sessionId: "s1", sequence: 0 }),
        receipt({ sessionId: "s1" }),
        receipt({ sessionId: "s1", sequence: 1 })
      ]);
      expect(roi.visibleSequenceAdjacency).toBe(true);
    });
  });
});

describe("scopeReceipts", () => {
  const all = [
    receipt({ workspaceId: "ws_a", projectId: "proj_1" }),
    receipt({ workspaceId: "ws_a", projectId: "proj_2" }),
    receipt({ workspaceId: "ws_b", projectId: "proj_1" }),
    receipt({ workspaceId: "ws_a" })
  ];

  it("filters by workspace only when no project is given", () => {
    expect(scopeReceipts(all, { workspaceId: "ws_a" })).toHaveLength(3);
  });

  it("filters by workspace and project when a project is given", () => {
    const scoped = scopeReceipts(all, { workspaceId: "ws_a", projectId: "proj_1" });
    expect(scoped).toHaveLength(1);
    expect(scoped[0]!.projectId).toBe("proj_1");
  });
});

describe("computeHubAdoption", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-27T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("projects capability-gap metadata as bounded typed counts without raw evidence", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [
      hookEvent({
        id: "gap_absent",
        createdAt: "2026-06-26T00:00:03.000Z",
        metadata: {
          capabilityGap: {
            kind: "route_absent",
            evidence: ["credential_exposure: [REDACTED]"],
            command: "do-not-project-command",
            environment: { TOKEN: "do-not-project-secret" }
          }
        }
      }),
      hookEvent({
        id: "gap_disabled",
        createdAt: "2026-06-26T00:00:02.000Z",
        metadata: {
          capabilityGap: {
            kind: "route_disabled",
            route: "db-q-v1",
            gate: "host-command.profile.scope",
            reason: "request-oversize",
            evidence: ["egress: database.example"]
          }
        }
      }),
      hookEvent({
        id: "gap_malformed",
        createdAt: "2026-06-26T00:00:01.000Z",
        metadata: {
          capabilityGap: {
            kind: "route_disabled",
            route: "operator-supplied-command",
            gate: "environment.TOKEN",
            reason: "do-not-project-secret"
          }
        }
      })
    ];
    dataset.receipts = [];

    const readout = computeHubAdoption(
      dataset,
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      {
        now: "2026-06-27T00:00:00.000Z",
        snapshotEventCap: 3,
        windowAuthorityCounts: { hookEvents: 3, toolCallReceipts: 0 }
      }
    );

    expect(readout.capabilityGaps).toEqual({
      eventCount: 2,
      byKind: { route_absent: 1, route_disabled: 1 },
      byGate: {
        "workspace.allowHostExecution": 0,
        "host-command.runtime": 0,
        "host-command.secure-config": 0,
        "host-command.profile.enabled": 0,
        "host-command.profile.absent": 0,
        "host-command.profile.allowRawIndexDefinitions": 0,
        "host-command.profile.scope": 1
      },
      byScopeReason: {
        "ambiguous-profiles": 0,
        "credential-slot-unresolvable": 0,
        "request-oversize": 1,
        "profile-grammar": 0
      }
    });
    expect(readout.capabilityGaps.eventCount).toBeLessThanOrEqual(readout.windowCoverage.hookEvents.considered);
    const serialized = JSON.stringify(readout.capabilityGaps);
    expect(serialized).not.toContain("do-not-project");
    expect(serialized).not.toContain("credential_exposure");
    expect(serialized).not.toContain("database.example");
    expect(serialized).not.toContain("db-q-v1");
  });

  it("breaks equal-timestamp snapshot-cap ties by event id independent of input order", () => {
    const createdAt = "2026-06-26T00:00:00.000Z";
    const events = [
      hookEvent({
        id: "gap_a_absent",
        createdAt,
        metadata: { capabilityGap: { kind: "route_absent" } }
      }),
      hookEvent({
        id: "gap_b_disabled",
        createdAt,
        metadata: {
          capabilityGap: {
            kind: "route_disabled",
            route: "db-q-v1",
            gate: "host-command.profile.absent"
          }
        }
      })
    ];
    const project = (hookEvents: HookEventRecord[]) => {
      const dataset = createDemoDataset();
      dataset.hookEvents = hookEvents;
      dataset.receipts = [];
      return computeHubAdoption(
        dataset,
        { workspaceId: "ws_demo", projectId: "proj_serai" },
        {
          now: "2026-06-27T00:00:00.000Z",
          snapshotEventCap: 1,
          windowAuthorityCounts: { hookEvents: 2, toolCallReceipts: 0 }
        }
      );
    };

    const forward = project(events);
    const reverse = project([...events].reverse());

    expect(forward.capabilityGaps.byKind).toEqual({ route_absent: 1, route_disabled: 0 });
    expect(forward.capabilityGaps.byGate).toEqual({
      "workspace.allowHostExecution": 0,
      "host-command.runtime": 0,
      "host-command.secure-config": 0,
      "host-command.profile.enabled": 0,
      "host-command.profile.absent": 0,
      "host-command.profile.allowRawIndexDefinitions": 0,
      "host-command.profile.scope": 0
    });
    expect(reverse.capabilityGaps).toEqual(forward.capabilityGaps);
    expect(reverse).toEqual(forward);
  });

  it.each([
    ["duplicate", "gap_duplicate"],
    ["empty", ""]
  ])("breaks equal-timestamp snapshot-cap ties for %s event ids by bounded gap key", (
    _case,
    id
  ) => {
    const createdAt = "2026-06-26T00:00:00.000Z";
    const events = [
      hookEvent({
        id,
        createdAt,
        metadata: { capabilityGap: { kind: "route_absent" } }
      }),
      hookEvent({
        id,
        createdAt,
        metadata: {
          capabilityGap: {
            kind: "route_disabled",
            route: "db-q-v1",
            gate: "host-command.profile.absent"
          }
        }
      })
    ];
    const project = (hookEvents: HookEventRecord[]) => {
      const dataset = createDemoDataset();
      dataset.hookEvents = hookEvents;
      dataset.receipts = [];
      return computeHubAdoption(
        dataset,
        { workspaceId: "ws_demo", projectId: "proj_serai" },
        {
          now: "2026-06-27T00:00:00.000Z",
          snapshotEventCap: 1,
          windowAuthorityCounts: { hookEvents: 2, toolCallReceipts: 0 }
        }
      );
    };

    const forward = project(events);
    const reverse = project([...events].reverse());

    expect(forward.capabilityGaps.byKind).toEqual({ route_absent: 1, route_disabled: 0 });
    expect(forward.capabilityGaps.byGate["host-command.profile.absent"]).toBe(0);
    expect(reverse.capabilityGaps).toEqual(forward.capabilityGaps);
    expect(reverse).toEqual(forward);
  });

  it("uses only routed plus declined calls in the ratio and keeps every excluded class separately countable", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [
      hookEvent({ metadata: { bypass: { bypassKind: "external-mcp", toolName: "mcp__github__create_issue" }, bypassNudgeShown: true } }),
      hookEvent({ metadata: { bypass: { bypassKind: "external-mcp", toolName: "mcp__github__create_issue" } } }),
      hookEvent({ metadata: { bypass: { bypassKind: "external-mcp", toolName: "mcp__slack__post_message" }, bypassNudgeShown: true } }),
      hookEvent({ metadata: { bypass: { bypassKind: "credential-bash", commandHead: "credential-helper" } } }),
      hookEvent({ metadata: { bypass: { bypassKind: "destructive-bash", commandHead: "rm" } } }),
      hookEvent({ toolName: "Read", metadata: { ordinaryTelemetry: true } }),
      hookEvent({ toolName: "Bash", metadata: { ordinaryTelemetry: true } }),
      ...Array.from({ length: 3 }, (_unused, index) => hookEvent({
        id: `offer_${index}`,
        eventName: "PreToolUse",
        toolName: "mcp__github__create_issue",
        decision: "needs_approval",
        metadata: { harnessDecisionCategory: "ungoverned-external" }
      }))
    ];
    dataset.receipts = [
      receipt({
        toolName: "hub_invoke_tool",
        status: "planned",
        metadata: { invocationId: "invoke_success", attemptStage: "before_execution", targetToolName: "github.create_issue", surface: "codex" }
      }),
      receipt({
        toolName: "hub_invoke_tool",
        status: "executed",
        completedAt: "2026-06-26T00:00:01.000Z",
        metadata: { invocationId: "invoke_success", finalizationStage: "final", executorOutcome: "executed", targetToolName: "github.create_issue", surface: "codex" }
      }),
      receipt({
        toolName: "hub_invoke_tool",
        status: "planned",
        metadata: { invocationId: "invoke_failed", attemptStage: "before_execution", targetToolName: "github.create_issue", surface: "codex" }
      }),
      receipt({
        toolName: "hub_invoke_tool",
        status: "failed",
        completedAt: "2026-06-26T00:00:02.000Z",
        metadata: { invocationId: "invoke_failed", finalizationStage: "final", executorOutcome: "failed", targetToolName: "github.create_issue", surface: "codex" }
      })
    ];

    const readout = computeHubAdoption(dataset, { workspaceId: "ws_demo", projectId: "proj_serai" }, {
      now: "2026-06-27T00:00:00.000Z",
      topN: 2,
      windowAuthorityCounts: { hookEvents: dataset.hookEvents.length, toolCallReceipts: dataset.receipts.length }
    });
    expect(readout.version).toBe("hub-adoption-v1");
    expect(readout.funnelVersion).toBe("honest-funnel-v1");
    expect(readout.total.funnel).toEqual({
      observedDirect: 7,
      bypassNudgesShown: 2,
      nudgeOffered: 3,
      routeAttempted: 2,
      policyAllowed: 2,
      dispatched: 2,
      succeeded: 1
    });
    expect(readout.total.missBuckets).toEqual({ inexpressible: 2, declined: 2, unknown: 1 });
    expect(readout.total.classCounts).toEqual({
      routed: 1,
      declined: 2,
      inexpressible: 2,
      local: 1,
      "destructive-local": 1,
      unknown: 1,
      "failed-attempt": 1
    });
    expect(Object.values(readout.total.classCounts).reduce((sum, count) => sum + count, 0))
      .toBe(readout.total.classifiedToolCalls);
    expect(readout.total.classifiedToolCalls).toBe(9);
    expect(readout.total.hubRoutedCalls).toBe(1);
    expect(readout.total.bypassEvents).toBe(5);
    expect(readout.total.routedRate).toBeCloseTo(1 / 3);
    expect(readout.total.declinedRate).toBeCloseTo(2 / 3);
    expect(readout.total.bypassRate).toBeCloseTo(5 / 6);
    expect(readout.total.topBypassTools).toEqual([
      { toolName: "mcp__github__create_issue", count: 2 },
      { toolName: "mcp__slack__post_message", count: 1 }
    ]);
    const oldConflatingRoutedRate = readout.total.hubRoutedCalls /
      (readout.total.hubRoutedCalls + readout.total.bypassEvents);
    expect(readout.total.routedRate).not.toBeCloseTo(oldConflatingRoutedRate);
    expect(readout.measurementGaps).toEqual([]);
  });

  it("classifies verified non-catalog egress without disturbing existing direct-call classes", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [
      hookEvent({ toolName: "mcp__uncatalogued__post_message", metadata: { ordinaryTelemetry: true } }),
      hookEvent({ metadata: { bypass: { bypassKind: "external-mcp" } } }),
      hookEvent({ metadata: { bypass: { bypassKind: "external-mcp", toolName: "mcp__github__create_issue" } } }),
      hookEvent({ metadata: { bypass: { bypassKind: "destructive-bash", commandHead: "rm" } } }),
      hookEvent({ toolName: "Read", metadata: { ordinaryTelemetry: true } })
    ];
    dataset.receipts = [];

    const readout = computeHubAdoption(dataset, { workspaceId: "ws_demo", projectId: "proj_serai" }, {
      now: "2026-06-27T00:00:00.000Z",
      windowAuthorityCounts: { hookEvents: dataset.hookEvents.length, toolCallReceipts: 0 }
    });

    expect(readout.total.classCounts).toMatchObject({
      inexpressible: 1,
      unknown: 1,
      declined: 1,
      "destructive-local": 1,
      local: 1
    });
    expect(readout.total.missBuckets).toEqual({ inexpressible: 1, declined: 1, unknown: 1 });
    expect(Object.values(readout.total.classCounts).reduce((sum, count) => sum + count, 0))
      .toBe(readout.total.classifiedToolCalls);
    expect(readout.total.classifiedToolCalls).toBe(readout.total.observedToolCalls);
  });

  it.each([
    [
      "credential bash with exact governed evidence",
      hookEvent({
        toolName: "Bash",
        metadata: {
          bypass: {
            bypassKind: "credential-bash",
            toolName: "Bash",
            governedRewrite: { tool: "hub_invoke_host_command", exact: true }
          }
        }
      }),
      "declined"
    ],
    [
      "credential bash without governed evidence",
      hookEvent({
        toolName: "Bash",
        metadata: { bypass: { bypassKind: "credential-bash", toolName: "Bash" } }
      }),
      "inexpressible"
    ],
    [
      "egress bash with exact governed evidence",
      hookEvent({
        toolName: "Bash",
        metadata: {
          bypass: {
            bypassKind: "egress-bash",
            toolName: "Bash",
            governedRewrite: { tool: "hub_invoke_tool", exact: true }
          }
        }
      }),
      "declined"
    ],
    [
      "egress bash without governed evidence",
      hookEvent({
        toolName: "Bash",
        metadata: { bypass: { bypassKind: "egress-bash", toolName: "Bash" } }
      }),
      "inexpressible"
    ],
    [
      "direct mem0 recall with exact scoped rewrite",
      hookEvent({
        toolName: "mcp__mem0__search_memories",
        metadata: { governedRewrite: { tool: "hub_search_external_memory", exact: true } }
      }),
      "declined"
    ],
    [
      "dotted mem0 recall with exact scoped rewrite",
      hookEvent({
        toolName: "mem0.get_memories",
        metadata: { governedRewrite: { tool: "hub_search_external_memory", exact: true } }
      }),
      "declined"
    ],
    [
      "destructive bash",
      hookEvent({
        toolName: "Bash",
        metadata: { bypass: { bypassKind: "destructive-bash", toolName: "Bash" } }
      }),
      "destructive-local"
    ],
    ["untagged bash", hookEvent({ toolName: "Bash", metadata: { ordinaryTelemetry: true } }), "unknown"],
    ["catalog MCP", hookEvent({ toolName: "mcp__github__create_issue", metadata: { ordinaryTelemetry: true } }), "declined"],
    ["non-catalog MCP", hookEvent({ toolName: "mcp__uncatalogued__post_message", metadata: { ordinaryTelemetry: true } }), "inexpressible"],
    ["local tool", hookEvent({ toolName: "Read", metadata: { ordinaryTelemetry: true } }), "local"],
    ["native shell without evidence", hookEvent({ toolName: "terminal", metadata: { ordinaryTelemetry: true } }), "unknown"]
  ] as const)("classifies %s from governed-equivalence evidence", (_label, event, expectedClass) => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [event];
    dataset.receipts = [];

    const readout = computeHubAdoption(
      dataset,
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      {
        now: "2026-06-27T00:00:00.000Z",
        windowAuthorityCounts: { hookEvents: 1, toolCallReceipts: 0 }
      }
    );

    expect(readout.total.classCounts[expectedClass]).toBe(1);
    expect(readout.total.classifiedToolCalls).toBe(1);
  });

  it.each([
    ["observedDirect", []],
    ["bypassNudgesShown", []],
    ["nudgeOffered", [hookEvent({ eventName: "PostToolUse", metadata: { bypass: { bypassKind: "external-mcp", toolName: "mcp__github__create_issue" } } })]],
    ["routeAttempted", []],
    ["policyAllowed", []],
    ["dispatched", []],
    ["succeeded", []]
  ] as const)("returns an honest null when %s has no stored signal", (stage, hookEvents) => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [...hookEvents];
    dataset.receipts = [];
    const readout = computeHubAdoption(dataset, { workspaceId: "ws_demo", projectId: "proj_serai" }, { now: "2026-06-27T00:00:00.000Z" });
    expect(readout.total.funnel[stage]).toBeNull();
    expect(readout.measurementGaps.some((gap) => gap.startsWith(`${stage}:`))).toBe(true);
    expect(readout.total.routedRate).toBeNull();
    expect(readout.total.declinedRate).toBeNull();
    expect(readout.measurementGaps).toContain("adoptionRatio: funnel measurement gaps make the governed denominator underivable");
  });

  it("returns an honest null when unknown calls dominate the adoption population", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [
      ...Array.from({ length: 3 }, () =>
        hookEvent({ metadata: { bypass: { bypassKind: "external-mcp" } } })
      ),
      hookEvent({ metadata: { bypass: { bypassKind: "external-mcp", toolName: "mcp__github__create_issue" } } }),
      hookEvent({
        eventName: "PreToolUse",
        toolName: "mcp__github__create_issue",
        metadata: { harnessDecisionCategory: "ungoverned-external" }
      })
    ];
    dataset.receipts = [
      receipt({
        toolName: "hub_invoke_tool",
        status: "planned",
        metadata: { invocationId: "unknown_dominance", attemptStage: "before_execution", targetToolName: "github.create_issue", surface: "codex" }
      }),
      receipt({
        toolName: "hub_invoke_tool",
        status: "executed",
        completedAt: "2026-06-26T00:00:01.000Z",
        metadata: { invocationId: "unknown_dominance", finalizationStage: "final", targetToolName: "github.create_issue", surface: "codex" }
      })
    ];

    const readout = computeHubAdoption(
      dataset,
      { workspaceId: "ws_demo", projectId: "proj_serai" },
      { now: "2026-06-27T00:00:00.000Z" }
    );

    expect(readout.total.classCounts.unknown).toBe(3);
    expect(readout.total.classCounts.declined).toBe(1);
    expect(readout.total.classCounts.routed).toBe(1);
    expect(readout.total.routedRate).toBeNull();
    expect(readout.total.declinedRate).toBeNull();
    expect(readout.measurementGaps).toContain(
      "adoptionRatio: unknown/unclassifiable calls (3) exceed classified governed/external calls (2)"
    );
  });

  it("reports truncation for both source families and measures their effective windows independently", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = ["22:00", "23:00", "23:45"].map((time, index) => hookEvent({
      id: `hook_cap_${index}`,
      createdAt: `2026-06-26T${time}:00.000Z`,
      metadata: { bypass: { bypassKind: "external-mcp", toolName: "mcp__github__create_issue" } }
    }));
    dataset.receipts = ["21:30", "22:30", "23:30"].map((time, index) => receipt({
      id: `receipt_cap_${index}`,
      toolName: "hub_invoke_tool",
      startedAt: `2026-06-26T${time}:00.000Z`,
      completedAt: `2026-06-26T${time}:00.000Z`,
      metadata: { invocationId: `cap_${index}`, finalizationStage: "final", targetToolName: "github.create_issue", surface: "codex" }
    }));

    const readout = computeHubAdoption(dataset, { workspaceId: "ws_demo", projectId: "proj_serai" }, {
      now: "2026-06-27T00:00:00.000Z",
      snapshotEventCap: 2
    });
    expect(readout.windowCoverage.truncated).toBe(true);
    expect(readout.windowCoverage.hookEvents).toMatchObject({ available: 3, considered: 2, cap: 2, truncated: true });
    expect(readout.windowCoverage.receipts).toMatchObject({ available: 3, considered: 2, cap: 2, truncated: true });
    expect(readout.windowCoverage.hookEvents.effectiveWindowStart).toBe("2026-06-26T23:00:00.000Z");
    expect(readout.windowCoverage.receipts.effectiveWindowStart).toBe("2026-06-26T22:30:00.000Z");
    expect(readout.windowCoverage.effectiveWindowStart).toBe("2026-06-26T23:00:00.000Z");
    expect(readout.total.funnel.observedDirect).toBe(2);
    expect(readout.total.funnel.succeeded).toBe(2);
    expect(readout.total.routedRate).toBeNull();
    expect(readout.total.declinedRate).toBeNull();
    expect(readout.measurementGaps.some((gap) => gap.startsWith("coverage: source coverage is truncated"))).toBe(true);
    expect(readout.windowCoverage.note).toContain("hook_events hit the 2-row cap");
    expect(readout.windowCoverage.note).toContain("receipts hit the 2-row cap");
  });

  it("applies snapshot caps after scope and receipt-family filtering", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [
      hookEvent({
        id: "target_hook",
        createdAt: "2026-06-26T20:00:00.000Z",
        metadata: { bypass: { bypassKind: "external-mcp", toolName: "mcp__github__create_issue" } }
      }),
      ...Array.from({ length: 3 }, (_unused, index) => hookEvent({
        id: `foreign_hook_${index}`,
        workspaceId: "ws_other",
        createdAt: `2026-06-26T23:0${index}:00.000Z`,
        metadata: { bypass: { bypassKind: "external-mcp", toolName: "mcp__foreign__call" } }
      }))
    ];
    dataset.receipts = [
      receipt({
        id: "target_receipt",
        projectId: "proj_serai",
        toolName: "hub_invoke_tool",
        completedAt: "2026-06-26T20:00:00.000Z",
        metadata: { invocationId: "target", finalizationStage: "final", targetToolName: "github.create_issue", surface: "codex" }
      }),
      ...Array.from({ length: 3 }, (_unused, index) => receipt({
        id: `foreign_receipt_${index}`,
        workspaceId: "ws_other",
        toolName: "hub_invoke_tool",
        completedAt: `2026-06-26T23:1${index}:00.000Z`,
        metadata: { invocationId: `foreign_${index}`, finalizationStage: "final", targetToolName: "foreign.call", surface: "codex" }
      })),
      receipt({
        id: "target_unrelated_receipt",
        projectId: "proj_serai",
        toolName: "hub_record_memory",
        completedAt: "2026-06-26T23:59:00.000Z"
      })
    ];

    const readout = computeHubAdoption(dataset, { workspaceId: "ws_demo", projectId: "proj_serai" }, {
      now: "2026-06-27T00:00:00.000Z",
      snapshotEventCap: 1,
      windowAuthorityCounts: { hookEvents: 1, toolCallReceipts: 2 }
    });

    expect(readout.windowCoverage.hookEvents).toMatchObject({ available: 1, considered: 1, truncated: false });
    expect(readout.windowCoverage.receipts).toMatchObject({ available: 1, considered: 1, truncated: false });
    expect(readout.total.funnel.observedDirect).toBe(1);
    expect(readout.total.funnel.succeeded).toBe(1);
    expect(readout.total.bypassEvents).toBe(1);
  });
});
