import { describe, expect, it } from "vitest";
import {
  liveItemStatusForDecision,
  projectToolCallToWarRoom,
  recordInspectionRunEvent,
  recordInvocationResultRunEvents,
  recordInvocationRunEvent,
  runEventStatusForDecision
} from "../src/tool-router/run-events-projection.js";
import { invokeToolThroughHub } from "../src/tool-router.js";
import { sha256 } from "../src/receipt.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import { classifyWarRoomExecutionLogLevel, workflowLiveStatuses } from "../src/war-room.js";
import type { AppendRunEventInput } from "../src/run-events.js";
import type {
  RunEventStatus,
  ToolCallReceipt,
  ToolInspectionSignal,
  ToolInspectionTrace,
  WorkflowLiveStatus
} from "../src/index.js";
import type {
  EnrichedToolInvocationResult,
  ToolInvocationDecision,
  ToolInvocationInput
} from "../src/tool-router/types.js";

class CapturingStore {
  readonly events: AppendRunEventInput[] = [];

  recordRunEvent(input: AppendRunEventInput) {
    this.events.push(input);
    return input as never;
  }
}

function invocation(store: CapturingStore, runId: string | undefined = "run_projection"): ToolInvocationInput {
  return {
    store: store as unknown as ToolInvocationInput["store"],
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "codex",
    sessionId: "session_projection",
    runId,
    toolName: "hub.get_context"
  };
}

function inspection(recommendedAction: ToolInspectionSignal): ToolInspectionTrace {
  return {
    id: "inspection_projection",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    actorId: "agent_codex",
    surface: "codex",
    sessionId: "session_projection",
    runId: "run_projection",
    toolName: "hub.get_context",
    inputHash: "input_hash",
    results: [
      {
        id: "inspection_result_1",
        inspector: "destructive_shell",
        severity: "high",
        confidence: 0.91,
        reason: "destructive command detected",
        redactedEvidence: ["rm -rf <redacted>"],
        signal: recommendedAction,
        remediationHint: "Use a dry run first.",
        createdAt: "2026-07-05T02:21:00.000Z"
      }
    ],
    summary: {
      maxSeverity: "high",
      recommendedAction,
      resultCount: 1,
      hasCredentialExposure: false,
      hasUnknownEgress: false,
      hasDestructiveShell: true,
      hasPromptInjection: false,
      hasRepetition: false,
      hasInspectorError: false,
      hasGitHistory: false
    },
    createdAt: "2026-07-05T02:21:00.000Z"
  };
}

function receipt(overrides: Partial<ToolCallReceipt> = {}): ToolCallReceipt {
  return {
    id: "receipt_projection",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    sessionId: "session_projection",
    toolName: "hub.get_context",
    riskLevel: "write",
    inputHash: "input_hash",
    outputHash: "output_hash",
    approvalId: "approval_projection",
    status: "executed",
    startedAt: "2026-07-05T02:21:00.000Z",
    completedAt: "2026-07-05T02:21:01.000Z",
    receiptHash: "receipt_hash",
    metadata: {
      executorBackend: "direct",
      executorOutcome: "executed",
      executorDurationMs: 123,
      entityRefs: [{ kind: "memory", id: "memory_projection" }]
    },
    ...overrides
  };
}

function result(overrides: Partial<EnrichedToolInvocationResult> = {}): EnrichedToolInvocationResult {
  const trace = inspection("needs_approval");
  const baseReceipt = receipt();
  return {
    decision: "executed",
    reason: "completed",
    inputHash: "input_hash",
    output: { ok: true },
    receipt: baseReceipt,
    enrichment: {} as EnrichedToolInvocationResult["enrichment"],
    inspection: trace,
    ...overrides
  };
}

/**
 * JEVFIX-FU7. Declared as a `Record` over the decision union, so the matrix below is exhaustive by
 * COMPILATION: a sixth `ToolInvocationDecision` cannot be added without naming the run-event
 * status it renders, and therefore cannot silently inherit `blocked` from a fallthrough the way
 * `host_execution_ticket` did. The expectations are the same ones `liveItemStatusForDecision`
 * already makes — a ticket is the success-path handoff of an approved command, not a stop.
 */
const RUN_EVENT_STATUS_BY_DECISION: Record<ToolInvocationDecision, RunEventStatus> = {
  executed: "succeeded",
  needs_approval: "waiting_approval",
  failed: "failed",
  blocked: "blocked",
  host_execution_ticket: "running"
};

describe("tool-router run-event projection helpers", () => {
  it.each(Object.entries(RUN_EVENT_STATUS_BY_DECISION) as Array<[ToolInvocationDecision, RunEventStatus]>)(
    "maps %s decisions to %s run-event status",
    (decision, status) => {
      expect(runEventStatusForDecision(decision)).toBe(status);
    }
  );

  it("reserves the blocked run-event status for the blocked decision alone", () => {
    // The badge is not cosmetic: `apps/web/app/app/activity/run-history.tsx` renders `blocked`
    // with the destructive tone, so any decision that wears it is reported to the operator as a
    // stopped, human-needing call.
    const blocked = (Object.keys(RUN_EVENT_STATUS_BY_DECISION) as ToolInvocationDecision[])
      .filter((decision) => runEventStatusForDecision(decision) === "blocked");
    expect(blocked).toEqual(["blocked"]);
  });

  it("stamps invocation scope on explicit run events and no-ops without a run id", () => {
    const store = new CapturingStore();
    recordInvocationRunEvent(invocation(store, ""), {
      eventType: "ToolResult",
      title: "no run"
    });
    expect(store.events).toEqual([]);

    recordInvocationRunEvent(invocation(store), {
      eventType: "ToolResult",
      title: "with run",
      safePayload: { ok: true }
    });

    expect(store.events).toEqual([
      expect.objectContaining({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        runId: "run_projection",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_projection",
        eventType: "ToolResult",
        safePayload: { ok: true }
      })
    ]);
  });

  it.each([
    ["allow", "running"],
    ["needs_approval", "waiting_approval"],
    ["block", "blocked"]
  ] as Array<[ToolInspectionSignal, AppendRunEventInput["status"]]>)(
    "projects inspection %s recommendations as %s events",
    (recommendedAction, status) => {
      const store = new CapturingStore();
      recordInspectionRunEvent({ ...invocation(store), idempotencyKey: "idem_projection" }, inspection(recommendedAction));

      expect(store.events).toHaveLength(1);
      expect(store.events[0]).toMatchObject({
        eventType: "ToolInspectionCompleted",
        status,
        title: "hub.get_context inspected",
        toolName: "hub.get_context",
        idempotencyKey: "idem_projection:ToolInspectionCompleted",
        safePayload: {
          toolName: "hub.get_context",
          inputHash: "input_hash",
          results: [
            {
              inspector: "destructive_shell",
              severity: "high",
              confidence: 0.91,
              reason: "destructive command detected",
              redactedEvidence: ["rm -rf <redacted>"],
              signal: recommendedAction,
              remediationHint: "Use a dry run first."
            }
          ]
        }
      });
    }
  );

  it("projects executed results into receipt-written and tool-result events with executor metadata", () => {
    const store = new CapturingStore();

    recordInvocationResultRunEvents(invocation(store), result());

    expect(store.events).toHaveLength(2);
    expect(store.events[0]).toMatchObject({
      eventType: "ReceiptWritten",
      status: "succeeded",
      receiptId: "receipt_projection",
      approvalId: "approval_projection",
      idempotencyKey: "receipt_projection:ReceiptWritten",
      safePayload: {
        toolName: "hub.get_context",
        receiptStatus: "executed",
        receiptHash: "receipt_hash",
        inputHash: "input_hash",
        executorBackend: "direct",
        executorOutcome: "executed",
        durationMs: 123
      }
    });
    expect(store.events[1]).toMatchObject({
      eventType: "ToolResult",
      status: "succeeded",
      idempotencyKey: "receipt_projection:ToolResult",
      safePayload: {
        toolName: "hub.get_context",
        decision: "executed",
        reason: "completed",
        inputHash: "input_hash",
        executorBackend: "direct",
        executorOutcome: "executed",
        durationMs: 123,
        entityRefs: [{ kind: "memory", id: "memory_projection" }]
      }
    });
  });

  describe("projectToolCallToWarRoom live-item status", () => {
    // Drives the real emitter against a real store: no hand-built war-room payloads, so the
    // assertions cover what the war room actually renders for a governed call.
    function project(decision: ToolInvocationDecision) {
      const store = new InMemoryHubStore(createDemoDataset(), { clone: false });
      const input: ToolInvocationInput = {
        store,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_projection",
        toolName: "host.run_command"
      };
      projectToolCallToWarRoom(input, result({ decision, receipt: receipt({ status: "executed" }) }));
      const snapshot = store.snapshot();
      const events = (snapshot.warRoomEvents ?? []).filter((event) => event.sessionId === "session_projection");
      // projectToolCallToWarRoom swallows its own failures, so pin the shape it must have
      // produced: a started event and exactly one terminal event sharing one live item.
      expect(events).toHaveLength(2);
      const finished = events[1]!;
      const liveItem = (snapshot.workflowLiveItems ?? []).find((item) => item.id === finished.liveItemId);
      expect(liveItem, "terminal event must carry the started call's live item").toBeDefined();
      expect(liveItem!.id).toBe(events[0]!.liveItemId);
      return { finished, liveItem: liveItem! };
    }

    it.each([
      ["executed", "succeeded"],
      ["needs_approval", "waiting_approval"],
      ["failed", "failed"],
      ["blocked", "blocked"],
      // Pre-fix this arm produced "blocked": the ternary named four decisions and swept the
      // approved-and-in-flight host ticket into its trailing else.
      ["host_execution_ticket", "running"]
    ] as Array<[ToolInvocationDecision, WorkflowLiveStatus]>)(
      "gives a %s decision the %s live item",
      (decision, status) => {
        const { liveItem } = project(decision);
        expect(liveItem.status).toBe(status);
        expect(workflowLiveStatuses).toContain(liveItem.status);
      }
    );

    it("never labels an approved host-execution ticket as blocked", () => {
      const { liveItem, finished } = project("host_execution_ticket");
      expect(liveItem.status).not.toBe("blocked");
      expect(liveItem.kind).toBe("tool_call");
      // The decision still reaches the war room verbatim; only the live-item status changed.
      expect(finished.safePayload).toMatchObject({ toolName: "host.run_command", decision: "host_execution_ticket" });
    });

    it("keeps the ticket's log level at info while a blocked call stays warn and a failed one error", () => {
      // Orchestrator ruling (jevfix-0919 L4): a ticket is the success-path handoff of an
      // already-approved command, so it must NOT shout in the log even though its live item
      // is now `running`. The level table is untouched by this lane.
      expect(classifyWarRoomExecutionLogLevel(project("host_execution_ticket").finished)).toBe("info");
      expect(classifyWarRoomExecutionLogLevel(project("executed").finished)).toBe("info");
      expect(classifyWarRoomExecutionLogLevel(project("blocked").finished)).toBe("warn");
      expect(classifyWarRoomExecutionLogLevel(project("needs_approval").finished)).toBe("warn");
      expect(classifyWarRoomExecutionLogLevel(project("failed").finished)).toBe("error");
    });

    it("maps every ToolInvocationDecision onto a status the live-item type already has", () => {
      const decisions: ToolInvocationDecision[] = [
        "executed",
        "needs_approval",
        "blocked",
        "failed",
        "host_execution_ticket"
      ];
      for (const decision of decisions) {
        expect(workflowLiveStatuses, decision).toContain(liveItemStatusForDecision(decision));
      }
      // No type was widened for the ticket, and `blocked` is the only decision that may
      // still wear the blocked badge.
      expect(decisions.filter((decision) => liveItemStatusForDecision(decision) === "blocked")).toEqual(["blocked"]);
    });

    it("routes only needs_approval to the approval_requested event type", () => {
      expect(project("needs_approval").finished.eventType).toBe("approval_requested");
      for (const decision of ["executed", "blocked", "failed", "host_execution_ticket"] as ToolInvocationDecision[]) {
        expect(project(decision).finished.eventType, decision).toBe("tool_call_finished");
      }
    });
  });

  it("adds an approval-required event before result events for needs-approval decisions", () => {
    const store = new CapturingStore();

    recordInvocationResultRunEvents(
      invocation(store),
      result({
        decision: "needs_approval",
        reason: "approval required",
        approval: { id: "approval_from_result" } as EnrichedToolInvocationResult["approval"],
        approvalReceipt: { id: "receipt_approval_request" } as EnrichedToolInvocationResult["approvalReceipt"],
        receipt: receipt({ status: "blocked" })
      })
    );

    expect(store.events.map((event) => event.eventType)).toEqual([
      "ApprovalRequired",
      "ReceiptWritten",
      "ToolResult"
    ]);
    expect(store.events[0]).toMatchObject({
      status: "waiting_approval",
      receiptId: "receipt_approval_request",
      approvalId: "approval_from_result",
      idempotencyKey: "receipt_approval_request:ApprovalRequired",
      safePayload: {
        reason: "approval required",
        inputHash: "input_hash",
        inspection: {
          reasons: [
            {
              inspector: "destructive_shell",
              severity: "high",
              reason: "destructive command detected",
              signal: "needs_approval",
              remediationHint: "Use a dry run first."
            }
          ]
        }
      }
    });
    expect(store.events.slice(1).every((event) => event.status === "waiting_approval")).toBe(true);
  });

  it("leaves the run itself running when an approved host command is handed to the host runner", () => {
    // Not only a badge: `recordRunEventOnStore` flips the whole RUN to `blocked` when a ToolResult
    // event arrives with `status: "blocked"` (run-events.ts), so the fallthrough marked a run that
    // is proceeding normally as stopped. Driven against the real store and the real run-event
    // writer — a capturing double could not observe the run projection.
    const store = new InMemoryHubStore(createDemoDataset(), { clone: false });
    const started = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_projection",
      title: "host command run"
    });

    recordInvocationResultRunEvents(
      { ...invocation(store as unknown as CapturingStore), runId: started.run.id },
      result({ decision: "host_execution_ticket", reason: "ticketed", receipt: receipt({ status: "executed" }) })
    );

    const events = store.snapshot().runEvents.filter((event) => event.runId === started.run.id);
    const toolResult = events.find((event) => event.eventType === "ToolResult");
    expect(toolResult?.status).toBe("running");
    expect(store.snapshot().runs.find((run) => run.id === started.run.id)?.status).toBe("running");
  });

  it("still stops the run when the decision really is blocked", () => {
    const store = new InMemoryHubStore(createDemoDataset(), { clone: false });
    const started = store.startRun({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      sessionId: "session_projection",
      title: "blocked run"
    });

    recordInvocationResultRunEvents(
      { ...invocation(store as unknown as CapturingStore), runId: started.run.id },
      result({ decision: "blocked", reason: "policy refused", receipt: receipt({ status: "blocked" }) })
    );

    expect(store.snapshot().runs.find((run) => run.id === started.run.id)?.status).toBe("blocked");
  });
});


describe("invocation failure run history", () => {
  it.each(["ToolRequested", "ToolResult"] as const)("does not mask the original snapshot failure when recording %s also fails", async (failedEvent) => {
    const failure = new Error("fixture snapshot unavailable");
    const attemptedEvents: string[] = [];
    class UnavailableStore extends CapturingStore {
      snapshot(): never { throw failure; }
      override recordRunEvent(input: AppendRunEventInput) {
        attemptedEvents.push(input.eventType);
        if (input.eventType === failedEvent) throw new Error("fixture event recording unavailable");
        return super.recordRunEvent(input);
      }
    }
    await expect(invokeToolThroughHub(invocation(new UnavailableStore()))).rejects.toBe(failure);
    expect(attemptedEvents).toEqual(["ToolRequested", "ToolResult"]);
  });

  it.each([
    [new Error("fixture store unavailable"), "fixture store unavailable"],
    ["fixture non-Error failure", "fixture non-Error failure"]
  ])("preserves the thrown value and records the requested input hash (%s)", async (failure, reason) => {
    class UnavailableStore extends CapturingStore {
      snapshot(): never { throw failure; }
    }
    const store = new UnavailableStore();
    const toolInput = { topic: "fixture request" };
    await expect(invokeToolThroughHub({ ...invocation(store), toolInput })).rejects.toBe(failure);
    expect(store.events).toHaveLength(2);
    expect(store.events[0]).toMatchObject({
      eventType: "ToolRequested", status: "running",
      safePayload: { toolName: "hub.get_context", inputHash: sha256(toolInput) }
    });
    expect(store.events[1]).toMatchObject({
      eventType: "ToolResult", status: "failed",
      safePayload: { toolName: "hub.get_context", inputHash: sha256(toolInput), reason }
    });
  });
});
