import type { WarRoomEventView } from "@serai/core";

// Live overlay reducer for the derived graph (Logic Graph PRD, Batch 9). War-room
// events (delivered by the Batch 8 patch protocol) are folded into a small status map
// the canvas reads to colour agent nodes, agent→tool edges, and approval nodes. It is
// PURE and graph-agnostic — keyed by domain ids (actorId, toolName, approvalId), so the
// client maps them onto node/edge ids. This lets every one of the 8 war-room event types
// be exercised in a CI-safe unit test without a live channel.

export interface GraphOverlayState {
  agentStatus: Record<string, string>; // actorId -> live status
  toolCallStatus: Record<string, string>; // `${actorId}::${toolName}` -> running|succeeded|failed|blocked
  approvalStatus: Record<string, string>; // approvalId -> live status
  lastSequence: number;
}

export function initGraphOverlay(latestSequence = 0): GraphOverlayState {
  return { agentStatus: {}, toolCallStatus: {}, approvalStatus: {}, lastSequence: Math.max(0, latestSequence) };
}

export function toolCallKey(actorId: string, toolName: string): string {
  return `${actorId}::${toolName}`;
}

function payloadString(event: WarRoomEventView, key: string): string | undefined {
  const value = event.safePayload?.[key];
  return typeof value === "string" ? value : undefined;
}

export function applyGraphOverlayEvent(state: GraphOverlayState, event: WarRoomEventView): GraphOverlayState {
  if (!Number.isFinite(event.sequence) || event.sequence <= state.lastSequence) return state;
  const next: GraphOverlayState = {
    agentStatus: { ...state.agentStatus },
    toolCallStatus: { ...state.toolCallStatus },
    approvalStatus: { ...state.approvalStatus },
    lastSequence: event.sequence
  };
  const actorId = event.actorId;
  // The tool name rides the safe payload (toolName) for tool-call events.
  const toolName = payloadString(event, "toolName");

  switch (event.eventType) {
    case "agent_presence_changed":
      if (actorId) next.agentStatus[actorId] = payloadString(event, "status") ?? "online";
      break;
    case "workflow_state_changed":
      if (actorId) next.agentStatus[actorId] = payloadString(event, "status") ?? "working";
      break;
    case "tool_call_started":
      if (actorId) {
        next.agentStatus[actorId] = "running";
        if (toolName) next.toolCallStatus[toolCallKey(actorId, toolName)] = "running";
      }
      break;
    case "tool_call_finished":
      if (actorId) {
        next.agentStatus[actorId] = "idle";
        if (toolName) {
          const outcome = payloadString(event, "status");
          next.toolCallStatus[toolCallKey(actorId, toolName)] =
            outcome === "failed" || outcome === "blocked" ? outcome : "succeeded";
        }
      }
      break;
    case "approval_requested":
      if (event.approvalId) next.approvalStatus[event.approvalId] = "pending";
      break;
    case "approval_decided":
      if (event.approvalId) next.approvalStatus[event.approvalId] = payloadString(event, "decision") ?? "decided";
      break;
    case "handoff_offered":
      if (actorId) next.agentStatus[actorId] = "handoff";
      break;
    case "receipt_committed":
      // A committed receipt is a pulse; keep an existing live status, default to idle.
      if (actorId && !next.agentStatus[actorId]) next.agentStatus[actorId] = "idle";
      break;
  }
  return next;
}

export function reduceGraphOverlay(
  events: WarRoomEventView[],
  initial: GraphOverlayState = initGraphOverlay()
): GraphOverlayState {
  return events.reduce((state, event) => applyGraphOverlayEvent(state, event), initial);
}
