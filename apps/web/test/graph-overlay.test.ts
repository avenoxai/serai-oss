import { describe, expect, it } from "vitest";
import type { WarRoomEventType, WarRoomEventView } from "@serai/core";
import {
  applyGraphOverlayEvent,
  initGraphOverlay,
  reduceGraphOverlay,
  toolCallKey
} from "../lib/graph/overlay";

let seq = 0;
function ev(
  eventType: WarRoomEventType,
  overrides: Partial<WarRoomEventView> = {}
): WarRoomEventView {
  seq += 1;
  return {
    id: `evt_${seq}`,
    sequence: overrides.sequence ?? seq,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    surface: "codex",
    eventType,
    sensitivity: "internal",
    safeTitle: `${eventType}`,
    safePayload: {},
    occurredAt: "2026-05-21T12:00:00.000Z",
    redacted: true,
    ...overrides
  };
}

describe("applyGraphOverlayEvent — maps all 8 war-room event types", () => {
  it("agent_presence_changed sets agent live status", () => {
    const state = applyGraphOverlayEvent(initGraphOverlay(), ev("agent_presence_changed", { actorId: "agent_codex", safePayload: { status: "online" } }));
    expect(state.agentStatus.agent_codex).toBe("online");
  });

  it("workflow_state_changed sets agent working status", () => {
    const state = applyGraphOverlayEvent(initGraphOverlay(), ev("workflow_state_changed", { actorId: "agent_codex" }));
    expect(state.agentStatus.agent_codex).toBe("working");
  });

  it("tool_call_started marks the agent→tool edge running", () => {
    const state = applyGraphOverlayEvent(
      initGraphOverlay(),
      ev("tool_call_started", { actorId: "agent_codex", safePayload: { toolName: "github.push_branch" } })
    );
    expect(state.toolCallStatus[toolCallKey("agent_codex", "github.push_branch")]).toBe("running");
    expect(state.agentStatus.agent_codex).toBe("running");
  });

  it("tool_call_finished resolves the edge to succeeded by default", () => {
    const state = applyGraphOverlayEvent(
      initGraphOverlay(),
      ev("tool_call_finished", { actorId: "agent_codex", safePayload: { toolName: "github.push_branch" } })
    );
    expect(state.toolCallStatus[toolCallKey("agent_codex", "github.push_branch")]).toBe("succeeded");
  });

  it("tool_call_finished reflects a failed/blocked outcome", () => {
    const failed = applyGraphOverlayEvent(
      initGraphOverlay(),
      ev("tool_call_finished", { actorId: "agent_codex", safePayload: { toolName: "t", status: "failed" } })
    );
    expect(failed.toolCallStatus[toolCallKey("agent_codex", "t")]).toBe("failed");
    const blocked = applyGraphOverlayEvent(
      initGraphOverlay(),
      ev("tool_call_finished", { actorId: "agent_codex", safePayload: { toolName: "t", status: "blocked" } })
    );
    expect(blocked.toolCallStatus[toolCallKey("agent_codex", "t")]).toBe("blocked");
  });

  it("approval_requested and approval_decided track the approval node", () => {
    let state = applyGraphOverlayEvent(initGraphOverlay(), ev("approval_requested", { approvalId: "approval_1" }));
    expect(state.approvalStatus.approval_1).toBe("pending");
    state = applyGraphOverlayEvent(state, ev("approval_decided", { approvalId: "approval_1", safePayload: { decision: "approved" } }));
    expect(state.approvalStatus.approval_1).toBe("approved");
  });

  it("handoff_offered flags the source agent", () => {
    const state = applyGraphOverlayEvent(initGraphOverlay(), ev("handoff_offered", { actorId: "agent_codex" }));
    expect(state.agentStatus.agent_codex).toBe("handoff");
  });

  it("receipt_committed defaults an unseen agent to idle without clobbering live status", () => {
    let state = applyGraphOverlayEvent(initGraphOverlay(), ev("tool_call_started", { actorId: "agent_codex", safePayload: { toolName: "t" } }));
    expect(state.agentStatus.agent_codex).toBe("running");
    state = applyGraphOverlayEvent(state, ev("receipt_committed", { actorId: "agent_codex" }));
    // running is preserved (receipt_committed only fills an empty status)
    expect(state.agentStatus.agent_codex).toBe("running");
    const fresh = applyGraphOverlayEvent(initGraphOverlay(), ev("receipt_committed", { actorId: "agent_other" }));
    expect(fresh.agentStatus.agent_other).toBe("idle");
  });
});

describe("overlay sequencing", () => {
  it("a hub tool call goes running → succeeded across two events", () => {
    const started = ev("tool_call_started", { sequence: 10, actorId: "agent_codex", safePayload: { toolName: "github.push_branch" } });
    const finished = ev("tool_call_finished", { sequence: 11, actorId: "agent_codex", safePayload: { toolName: "github.push_branch", status: "success" } });
    const state = reduceGraphOverlay([started, finished], initGraphOverlay());
    expect(state.toolCallStatus[toolCallKey("agent_codex", "github.push_branch")]).toBe("succeeded");
    expect(state.lastSequence).toBe(11);
  });

  it("ignores events at or below the last applied sequence", () => {
    const state = reduceGraphOverlay(
      [ev("workflow_state_changed", { sequence: 5, actorId: "a" })],
      initGraphOverlay(7)
    );
    expect(state.agentStatus.a).toBeUndefined();
    expect(state.lastSequence).toBe(7);
  });
});
