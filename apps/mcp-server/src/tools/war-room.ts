import { authenticateMcpRequest } from "../auth.js";
import { buildWarRoomSnapshot, redactWarRoomSnapshotForViewer, resolveResourceViewer } from "@serai/core";
import { z } from "zod";
import {
  authInputSchema,
  governedInvocationInputSchema,
  invokeGovernedMcpTool,
  jsonResponse,
  registerTool,
  warRoomEventTypeSchema,
  workflowLiveKindSchema,
  workflowLiveStatusSchema
} from "../server-context.js";

function governedWarRoomIdentity(input: {
  workspaceId?: string;
  actorId?: string;
  hubToken?: string;
}): { workspaceId: string; actorId: string } {
  const auth = authenticateMcpRequest(input);
  const actorId = auth.actorId;
  if (!actorId) throw new Error("actorId is required for governed war-room mutations.");
  return { workspaceId: auth.workspaceId, actorId };
}

/** war-room domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerWarRoomTools(): void {


registerTool(
  "hub_emit_war_room_event",
  "Emit a war room live event (and optionally upsert a live workflow item) onto the private per-project channel. The broadcast carries only the safe envelope; raw input/output stays behind a payload ref.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    eventType: warRoomEventTypeSchema,
    title: z.string(),
    safePayload: z.record(z.any()).optional(),
    risk: z.enum(["read", "write", "external", "destructive"]).optional(),
    sensitivity: z.enum(["public", "internal", "sensitive", "secret"]).optional(),
    receiptId: z.string().optional(),
    handoffId: z.string().optional(),
    payloadRef: z.string().optional(),
    liveItemId: z.string().optional(),
    liveItemKind: workflowLiveKindSchema.optional(),
    liveItemStatus: workflowLiveStatusSchema.optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedWarRoomIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.emit_war_room_event", {
      projectId: input.projectId,
      sessionId: input.sessionId,
      eventType: input.eventType,
      title: input.title,
      safePayload: input.safePayload,
      risk: input.risk,
      sensitivity: input.sensitivity,
      approvalId: input.approvalId,
      receiptId: input.receiptId,
      handoffId: input.handoffId,
      payloadRef: input.payloadRef,
      idempotencyKey: input.idempotencyKey,
      liveItemId: input.liveItemId,
      liveItemKind: input.liveItemKind,
      liveItemStatus: input.liveItemStatus
    });
  }
);


registerTool(
  "hub_war_room_snapshot",
  "Reconnect snapshot for the war room: active live items plus the bounded recent event stream (last 250 events or 60 minutes). Events are redacted per viewer — cross-seat callers see the safe envelope only.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    sinceSequence: z.number().int().nonnegative().optional(),
    maxEvents: z.number().int().positive().max(1000).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const dataset = handlerContext.store.snapshot();
    const snapshot = buildWarRoomSnapshot(dataset, {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      sinceSequence: input.sinceSequence,
      maxEvents: input.maxEvents
    });
    const viewer = resolveResourceViewer(dataset, auth.workspaceId, auth.actorId, { projectId: input.projectId });
    const redacted = redactWarRoomSnapshotForViewer(snapshot, viewer, { grants: dataset.resourceShareGrants });
    return jsonResponse(redacted);
  }
);

}
