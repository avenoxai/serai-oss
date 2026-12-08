import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { buildPolicyTimeline } from "../src/policy-timeline.js";
import { createReceipt, sha256 } from "../src/receipt.js";
import type { ApprovalRequest, HookEventRecord, PolicyDecisionEvent, RunEventRecord, WarRoomEvent } from "../src/types.js";

const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  sessionId: "session_policy",
  runId: "run_policy",
  surface: "codex" as const
};

const occurredAt = "2026-06-21T12:00:00.000Z";

function projectScope() {
  return {
    workspaceId: scope.workspaceId,
    scope: "project" as const,
    projectId: scope.projectId
  };
}

function receiptTimelineDataset(rows: readonly { id: string; at: string }[]) {
  const dataset = createDemoDataset();
  dataset.hookEvents = [];
  dataset.policyDecisionEvents = [];
  dataset.approvals = [];
  dataset.runEvents = [];
  dataset.warRoomEvents = [];
  dataset.receipts = rows.map(({ id, at }) => ({
    ...createReceipt({ ...scope, toolName: "hub_policy_tail", riskLevel: "read", status: "executed", input: {} }),
    id,
    startedAt: at,
    completedAt: at
  }));
  return dataset;
}

const timelineInput = {
  workspaceId: scope.workspaceId,
  projectId: scope.projectId,
  sessionId: scope.sessionId,
  now: new Date("2026-06-21T12:30:00.000Z")
};

describe("buildPolicyTimeline", () => {
  it("keeps precise newest instants before applying the tail limit", () => {
    const rows = [
      { id: "receipt_old", at: "2026-06-21T12:30:00+02:00" },
      { id: "receipt_z", at: "2026-06-21T15:00:00.000400001+03:00" },
      { id: "receipt_A", at: "2026-06-21T12:00:00.000400002Z" }
    ];
    for (const ordered of [rows, [...rows].reverse()]) {
      const dataset = receiptTimelineDataset(ordered);
      const complete = buildPolicyTimeline(dataset, timelineInput);
      expect(complete.items.map((item) => item.id)).toEqual(["receipt_old", "receipt_z", "receipt_A"]);
      const tail = buildPolicyTimeline(dataset, { ...timelineInput, limit: 1 });
      expect(tail.items.map((item) => item.id)).toEqual(["receipt_A"]);
      expect(tail.items[0]?.occurredAt).toBe("2026-06-21T12:00:00.000400002Z");
      expect(tail.counts.receipt).toBe(3);
      expect(tail.truncated).toBe(true);
    }
  });

  it("uses source, sequence, then binary ID for truly equal instants", () => {
    const dataset = receiptTimelineDataset([
      { id: "receipt_a", at: "2026-06-21T12:00:00Z" },
      { id: "receipt_A", at: "2026-06-21T15:00:00+03:00" }
    ]);
    const hook: HookEventRecord = {
      ...projectScope(), id: "hook_z", actorId: scope.actorId, surface: scope.surface,
      sessionId: scope.sessionId, eventName: "PreToolUse", decision: "allow", reason: "read",
      payloadHash: "payload", createdAt: "2026-06-21T15:00:00+03:00"
    };
    const event: RunEventRecord = {
      ...projectScope(), id: "run_z", runId: scope.runId, sequence: 1, sessionId: scope.sessionId,
      actorId: scope.actorId, surface: scope.surface, eventType: "ToolRequested", status: "running",
      title: "Requested", safePayload: {}, risk: "read", occurredAt: "2026-06-21T12:00:00Z"
    };
    dataset.hookEvents = [hook];
    dataset.runEvents = [
      { ...event, id: "run_first", sequence: 0, occurredAt: "2026-06-21T15:00:00+03:00" },
      { ...event, id: "run_a" },
      { ...event, id: "run_A", occurredAt: "2026-06-21T15:00:00+03:00" }
    ];
    for (let permutation = 0; permutation < 2; permutation += 1) {
      const timeline = buildPolicyTimeline(dataset, timelineInput);
      expect(timeline.items.map((item) => item.id)).toEqual([
        "hook_z", "run_first", "run_A", "run_a", "receipt_A", "receipt_a"
      ]);
      dataset.runEvents.reverse();
      dataset.receipts.reverse();
    }
  });

  it("keeps unavailable timestamps separate from genuine pre-epoch instants", () => {
    const rows = [
      { id: "receipt_a", at: "a-invalid" },
      { id: "receipt_A", at: "z-invalid" },
      { id: "receipt_historic", at: "1960-01-01T00:00:00Z" }
    ];
    for (const ordered of [rows, [...rows].reverse()]) {
      const dataset = receiptTimelineDataset(ordered);
      const timeline = buildPolicyTimeline(dataset, timelineInput);
      expect(timeline.items.map((item) => item.id)).toEqual(["receipt_A", "receipt_a", "receipt_historic"]);
      expect(timeline.items.map((item) => item.occurredAt)).toEqual([
        "z-invalid", "a-invalid", "1960-01-01T00:00:00Z"
      ]);
      expect(buildPolicyTimeline(dataset, { ...timelineInput, limit: 1 }).items[0]?.id).toBe("receipt_historic");
    }
  });

  it.each([NaN, Infinity, -Infinity, "1" as unknown as number])(
    "defaults invalid limit %s to a bounded 200-item tail",
    (limit) => {
      const rows = Array.from({ length: 205 }, (_, index) => ({
        id: `receipt_${index}`, at: new Date(Date.UTC(2026, 5, 21, 12, 0, index)).toISOString()
      }));
      const timeline = buildPolicyTimeline(receiptTimelineDataset(rows), { ...timelineInput, limit });
      expect(timeline.items.map((item) => item.id)).toEqual(rows.slice(5).map((row) => row.id));
      expect(timeline.counts.receipt).toBe(205);
      expect(timeline.truncated).toBe(true);
    }
  );

  it.each([[0, []], [-1, []], [1.5, ["receipt_1", "receipt_2"]]] as const)(
    "preserves finite limit %s semantics",
    (limit, expected) => {
      const dataset = receiptTimelineDataset([0, 1, 2].map((index) => ({
        id: `receipt_${index}`, at: `2026-06-21T12:00:0${index}Z`
      })));
      const timeline = buildPolicyTimeline(dataset, { ...timelineInput, limit });
      expect(timeline.items.map((item) => item.id)).toEqual(expected);
      expect(timeline.counts.receipt).toBe(3);
      expect(timeline.truncated).toBe(true);
    }
  );

  it("refuses an unavailable observation clock instead of manufacturing generatedAt", () => {
    expect(() => buildPolicyTimeline(receiptTimelineDataset([]), {
      ...timelineInput, now: new Date(NaN)
    })).toThrow(RangeError);
  });

  it("orders linked run policy artifacts by time/source and redacts safe payload metadata", () => {
    const dataset = createDemoDataset();
    const receipt = {
      ...createReceipt({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        sessionId: scope.sessionId,
        toolName: "github.push_branch",
        riskLevel: "write",
        status: "planned",
        input: { branch: "main" },
        outputHash: "hash_output",
        metadata: { apiKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" }
      }),
      id: "receipt_policy",
      startedAt: occurredAt
    };
    const hook: HookEventRecord = {
      ...projectScope(),
      id: "hook_policy",
      actorId: scope.actorId,
      surface: scope.surface,
      sessionId: scope.sessionId,
      runId: scope.runId,
      eventName: "PreToolUse",
      toolName: "github.push_branch",
      decision: "needs_approval",
      reason: "write risk",
      receiptId: receipt.id,
      approvalId: "approval_policy",
      payloadHash: "hash_payload",
      createdAt: occurredAt,
      metadata: { bearer: "Bearer abcdefghijklmnopqrstuvwxyz1234567890" }
    };
    const policy: PolicyDecisionEvent = {
      ...projectScope(),
      id: "policy_decision",
      actorId: scope.actorId,
      sessionId: scope.sessionId,
      bundleKey: "tool-routing",
      bundleVersion: "v1",
      decision: "needs_approval",
      resourceKind: "Tool",
      resourceId: "github.push_branch",
      actionFamily: "execute",
      riskLevel: "write",
      matchedPolicyIds: ["policy_write_requires_approval"],
      slicedPolicyIds: ["policy_write_requires_approval"],
      evaluationMs: 2,
      inputHash: sha256({ branch: "main" }),
      createdAt: occurredAt,
      expiresAt: "2026-06-21T12:05:00.000Z",
      metadata: { privateKey: "-----BEGIN PRIVATE KEY-----not-real" }
    };
    const approval: ApprovalRequest = {
      id: "approval_policy",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      actorId: scope.actorId,
      toolName: "github.push_branch",
      reason: "write risk",
      details: "needs human",
      riskLevel: "write",
      status: "pending",
      surface: scope.surface,
      sessionId: scope.sessionId,
      runId: scope.runId,
      policyDecisionEventId: policy.id,
      requestReceiptId: receipt.id,
      requestHash: "hash_request",
      requestedAt: occurredAt,
      metadata: { refreshToken: "test-token" }
    };
    const runEvent: RunEventRecord = {
      ...projectScope(),
      id: "run_event_policy",
      runId: scope.runId,
      sequence: 1,
      sessionId: scope.sessionId,
      actorId: scope.actorId,
      surface: scope.surface,
      eventType: "ToolRequested",
      status: "waiting_approval",
      title: "github.push_branch requested",
      safePayload: { branch: "main", token: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" },
      risk: "write",
      toolName: "github.push_branch",
      receiptId: receipt.id,
      approvalId: approval.id,
      policyDecisionEventId: policy.id,
      hookEventId: hook.id,
      occurredAt
    };
    const harnessReport: WarRoomEvent = {
      id: "war_room_harness",
      sequence: 1,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      actorId: scope.actorId,
      surface: scope.surface,
      eventType: "tool_call_finished",
      risk: "write",
      sensitivity: "internal",
      safeTitle: "Harness report",
      safePayload: { schemaVersion: "harness-run-report.v1", status: "passed", apiKey: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx" },
      receiptId: receipt.id,
      occurredAt
    };
    const warRoomEvent: WarRoomEvent = {
      id: "war_room_policy",
      sequence: 2,
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      actorId: scope.actorId,
      surface: scope.surface,
      eventType: "tool_call_started",
      risk: "write",
      sensitivity: "internal",
      safeTitle: "Tool started",
      safePayload: { status: "started" },
      receiptId: receipt.id,
      occurredAt
    };
    dataset.hookEvents = [hook];
    dataset.policyDecisionEvents = [policy];
    dataset.approvals = [approval];
    dataset.receipts = [receipt];
    dataset.runEvents = [runEvent];
    dataset.warRoomEvents = [
      harnessReport,
      warRoomEvent,
      { ...warRoomEvent, id: "war_room_unlinked", receiptId: undefined, approvalId: undefined }
    ];

    const timeline = buildPolicyTimeline(dataset, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      runId: scope.runId,
      sessionId: scope.sessionId,
      actorId: scope.actorId,
      surface: scope.surface,
      now: new Date("2026-06-21T12:30:00.000Z")
    });

    expect(timeline.generatedAt).toBe("2026-06-21T12:30:00.000Z");
    expect(timeline.items.map((item) => item.source)).toEqual([
      "hook_event",
      "run_event",
      "policy_decision",
      "approval",
      "receipt",
      "harness_report",
      "war_room_event"
    ]);
    expect(timeline.items.map((item) => item.id)).not.toContain("war_room_unlinked");
    expect(timeline.counts).toMatchObject({
      hook_event: 1,
      run_event: 1,
      policy_decision: 1,
      approval: 1,
      receipt: 1,
      harness_report: 1,
      war_room_event: 1
    });
    expect(timeline.truncated).toBe(false);
    expect(timeline.items.find((item) => item.id === hook.id)?.safePayload).toMatchObject({
      payloadHash: "hash_payload",
      metadata: { bearer: "[redacted]" }
    });
    expect(timeline.items.find((item) => item.id === runEvent.id)?.safePayload).toEqual({
      branch: "main",
      token: "[redacted]"
    });
    expect(timeline.items.find((item) => item.id === receipt.id)?.safePayload).toMatchObject({
      metadata: { apiKey: "[redacted]" }
    });
    expect(timeline.items.find((item) => item.id === harnessReport.id)?.source).toBe("harness_report");
    expect(JSON.stringify(timeline.items)).not.toContain("sk-FAKE_TEST_TOKEN");
  });

  it("keeps the newest sorted items when a limit truncates the timeline", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [];
    dataset.policyDecisionEvents = [];
    dataset.approvals = [];
    dataset.runEvents = [];
    dataset.warRoomEvents = [];
    dataset.receipts = Array.from({ length: 5 }, (_, index) => ({
      ...createReceipt({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        actorId: scope.actorId,
        toolName: "hub_policy_tail",
        riskLevel: "read",
        status: "executed",
        input: { index }
      }),
      id: `receipt_tail_${index}`,
      startedAt: `2026-06-21T12:00:0${index}.000Z`,
      completedAt: `2026-06-21T12:00:0${index}.000Z`
    }));

    const timeline = buildPolicyTimeline(dataset, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      limit: 3,
      now: new Date("2026-06-21T12:30:00.000Z")
    });

    expect(timeline.truncated).toBe(true);
    expect(timeline.items.map((item) => item.id)).toEqual(["receipt_tail_2", "receipt_tail_3", "receipt_tail_4"]);
    expect(timeline.counts.receipt).toBe(5);
  });

  it("includes only the planned and final receipts from the exact requested session", () => {
    const dataset = createDemoDataset();
    dataset.hookEvents = [];
    dataset.policyDecisionEvents = [];
    dataset.approvals = [];
    dataset.runEvents = [];
    dataset.warRoomEvents = [];
    dataset.receipts = [
      {
        ...createReceipt({ ...scope, toolName: "hub_invoke_tool", riskLevel: "read", status: "planned", input: {} }),
        id: "receipt_exact_planned",
        startedAt: "2026-06-21T12:00:00.000Z"
      },
      {
        ...createReceipt({ ...scope, toolName: "hub_invoke_tool", riskLevel: "read", status: "executed", input: {} }),
        id: "receipt_exact_final",
        startedAt: "2026-06-21T12:00:01.000Z",
        completedAt: "2026-06-21T12:00:01.000Z"
      },
      {
        ...createReceipt({ ...scope, sessionId: "session_other", toolName: "hub_invoke_tool", riskLevel: "read", status: "executed", input: {} }),
        id: "receipt_other_session",
        startedAt: "2026-06-21T12:00:02.000Z",
        completedAt: "2026-06-21T12:00:02.000Z"
      }
    ];

    const timeline = buildPolicyTimeline(dataset, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      now: new Date("2026-06-21T12:30:00.000Z")
    });

    expect(timeline.items.map((item) => item.id)).toEqual([
      "receipt_exact_planned",
      "receipt_exact_final"
    ]);
    expect(timeline.counts.receipt).toBe(2);
  });
});
