import type {
  GoalStatus,
  ResourceAudience,
  RetrievalSourceKind,
  RunEventKind,
  RunEventStatus,
  RunStatus,
  SeatRole,
  SensitivityLevel,
  SharePermission,
  ShareableResourceKind,
  WarRoomEventType,
  WorkflowLiveKind,
  WorkflowLiveStatus
} from "../../types.js";
import type { ToolExecutionInput } from "../../tool-executors.js";
import { warRoomEventTypes, workflowLiveKinds, workflowLiveStatuses } from "../../war-room.js";
import {
  agentSurfaceField,
  booleanField,
  numberField,
  optionalRecordField,
  requireStringField,
  requiredEnumField,
  riskLevelField,
  stringArrayField,
  stringField
} from "../field-parsers.js";
import { getNativeStore, requireProjectId } from "../native-context.js";

function explicitShareTtlField(record: Record<string, unknown>, key: "ttlMs" | "ttlMinutes", toolName: string): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${toolName} ${key} must be a positive, finite number when provided.`);
  }
  return value;
}

export async function handleSharingRuns(input: ToolExecutionInput, toolInput: Record<string, unknown>): Promise<unknown | undefined> {
  switch (input.tool.name) {
    case "hub.promote_resource": {
      const store = getNativeStore(input);
      return store.promoteResource({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        resourceKind: requireStringField(toolInput, "resourceKind", input.tool.name) as ShareableResourceKind,
        resourceId: requireStringField(toolInput, "resourceId", input.tool.name),
        toAudience: requireStringField(toolInput, "toAudience", input.tool.name) as ResourceAudience,
        crewId: stringField(toolInput, "crewId"),
        reason: stringField(toolInput, "reason")
      });
    }
    case "hub.approve_resource_promotion": {
      const store = getNativeStore(input);
      return store.approveResourcePromotion({
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        promotionId: requireStringField(toolInput, "promotionId", input.tool.name),
        reason: stringField(toolInput, "reason")
      });
    }
    case "hub.grant_resource_share": {
      const store = getNativeStore(input);
      // An explicit TTL that is not a positive finite number is refused here. numberField()
      // maps a string, null, NaN or Infinity to "absent", which would silently turn a
      // malformed explicit lifetime into the default-duration grant.
      const ttlMs = explicitShareTtlField(toolInput, "ttlMs", input.tool.name);
      const ttlMinutes = explicitShareTtlField(toolInput, "ttlMinutes", input.tool.name);
      return store.grantResourceShare({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        resourceKind: requireStringField(toolInput, "resourceKind", input.tool.name) as ShareableResourceKind,
        resourceId: requireStringField(toolInput, "resourceId", input.tool.name),
        granteeWorkspaceId: requireStringField(toolInput, "granteeWorkspaceId", input.tool.name),
        granteeOwnerId: stringField(toolInput, "granteeOwnerId"),
        permission: (stringField(toolInput, "permission") as SharePermission | undefined) ?? "read",
        ttlMs: ttlMs ?? (ttlMinutes === undefined ? undefined : ttlMinutes * 60 * 1000)
      });
    }
    case "hub.revoke_resource_share": {
      const store = getNativeStore(input);
      return store.revokeResourceShare({
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        grantId: requireStringField(toolInput, "grantId", input.tool.name),
        reason: stringField(toolInput, "reason")
      });
    }
    case "hub.create_resource_crew": {
      const store = getNativeStore(input);
      return store.createResourceCrew({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        name: requireStringField(toolInput, "name", input.tool.name),
        slug: stringField(toolInput, "slug"),
        description: stringField(toolInput, "description")
      });
    }
    case "hub.add_resource_crew_member": {
      const store = getNativeStore(input);
      return store.addResourceCrewMember({
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        crewId: requireStringField(toolInput, "crewId", input.tool.name),
        ownerId: requireStringField(toolInput, "ownerId", input.tool.name),
        memberId: stringField(toolInput, "memberId"),
        role: stringField(toolInput, "role") as SeatRole | undefined
      });
    }
    case "hub.create_goal": {
      const store = getNativeStore(input);
      return store.createGoalProfile({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        name: requireStringField(toolInput, "name", input.tool.name),
        description: stringField(toolInput, "description"),
        anchors: stringArrayField(toolInput, "anchors"),
        sourceWeightOverrides: optionalRecordField(toolInput, "sourceWeightOverrides") as Partial<Record<RetrievalSourceKind, number>> | undefined,
        toolBoosts: optionalRecordField(toolInput, "toolBoosts") as Record<string, number> | undefined,
        skillBoosts: optionalRecordField(toolInput, "skillBoosts") as Record<string, number> | undefined,
        status: stringField(toolInput, "status") as GoalStatus | undefined,
        sourceReceiptIds: stringArrayField(toolInput, "sourceReceiptIds"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.update_goal": {
      const store = getNativeStore(input);
      return store.updateGoalProfile({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        goalId: requireStringField(toolInput, "goalId", input.tool.name),
        name: stringField(toolInput, "name"),
        description: stringField(toolInput, "description"),
        anchors: stringArrayField(toolInput, "anchors"),
        mergeAnchors: booleanField(toolInput, "mergeAnchors"),
        sourceWeightOverrides: optionalRecordField(toolInput, "sourceWeightOverrides") as Partial<Record<RetrievalSourceKind, number>> | undefined,
        toolBoosts: optionalRecordField(toolInput, "toolBoosts") as Record<string, number> | undefined,
        skillBoosts: optionalRecordField(toolInput, "skillBoosts") as Record<string, number> | undefined,
        status: stringField(toolInput, "status") as GoalStatus | undefined,
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.link_resource_to_goal": {
      const store = getNativeStore(input);
      return store.linkResourceToGoal({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        goalId: requireStringField(toolInput, "goalId", input.tool.name),
        resourceKind: requireStringField(toolInput, "resourceKind", input.tool.name),
        resourceId: requireStringField(toolInput, "resourceId", input.tool.name),
        boost: numberField(toolInput, "boost"),
        source: "agent",
        sourceReceiptIds: stringArrayField(toolInput, "sourceReceiptIds"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.unlink_resource_from_goal": {
      const store = getNativeStore(input);
      return store.unlinkResourceFromGoal({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        goalId: requireStringField(toolInput, "goalId", input.tool.name),
        resourceKind: requireStringField(toolInput, "resourceKind", input.tool.name),
        resourceId: requireStringField(toolInput, "resourceId", input.tool.name)
      });
    }
    case "hub.start_run": {
      const store = getNativeStore(input);
      return store.startRun({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        sessionId: stringField(toolInput, "sessionId") ?? input.sessionId,
        title: stringField(toolInput, "title"),
        task: stringField(toolInput, "task"),
        idempotencyKey: stringField(toolInput, "idempotencyKey"),
        safeSummary: optionalRecordField(toolInput, "safeSummary"),
        contextSnapshotId: stringField(toolInput, "contextSnapshotId"),
        contractHash: stringField(toolInput, "contractHash"),
        stateHash: stringField(toolInput, "stateHash"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.append_run_event": {
      const store = getNativeStore(input);
      return {
        event: store.recordRunEvent({
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          runId: requireStringField(toolInput, "runId", input.tool.name),
          actorId: input.actorId,
          surface: agentSurfaceField(toolInput, "surface", input.surface),
          sessionId: stringField(toolInput, "sessionId") ?? input.sessionId,
          eventType: requireStringField(toolInput, "eventType", input.tool.name) as RunEventKind,
          status: stringField(toolInput, "status") as RunEventStatus | undefined,
          title: stringField(toolInput, "title"),
          safePayload: optionalRecordField(toolInput, "safePayload"),
          payloadRef: stringField(toolInput, "payloadRef"),
          risk: riskLevelField(toolInput, "risk"),
          sensitivity: stringField(toolInput, "sensitivity") as SensitivityLevel | undefined,
          toolName: stringField(toolInput, "toolName"),
          receiptId: stringField(toolInput, "receiptId"),
          approvalId: stringField(toolInput, "approvalId"),
          policyDecisionEventId: stringField(toolInput, "policyDecisionEventId"),
          hookEventId: stringField(toolInput, "hookEventId"),
          warRoomEventId: stringField(toolInput, "warRoomEventId"),
          contextSnapshotId: stringField(toolInput, "contextSnapshotId"),
          contractHash: stringField(toolInput, "contractHash"),
          stateHash: stringField(toolInput, "stateHash"),
          idempotencyKey: stringField(toolInput, "idempotencyKey"),
          metadata: optionalRecordField(toolInput, "metadata")
        })
      };
    }
    case "hub.finish_run": {
      const store = getNativeStore(input);
      const status = (stringField(toolInput, "status") as Extract<RunStatus, "succeeded" | "failed" | "cancelled"> | undefined) ?? "succeeded";
      const payload = {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        runId: requireStringField(toolInput, "runId", input.tool.name),
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        sessionId: stringField(toolInput, "sessionId") ?? input.sessionId,
        summary: stringField(toolInput, "summary"),
        safeSummary: optionalRecordField(toolInput, "safeSummary"),
        receiptId: stringField(toolInput, "receiptId"),
        approvalId: stringField(toolInput, "approvalId"),
        contextSnapshotId: stringField(toolInput, "contextSnapshotId"),
        contractHash: stringField(toolInput, "contractHash"),
        stateHash: stringField(toolInput, "stateHash"),
        idempotencyKey: stringField(toolInput, "idempotencyKey"),
        metadata: optionalRecordField(toolInput, "metadata")
      };
      if (status === "failed") return store.failRun(payload);
      if (status === "cancelled") return store.cancelRun(payload);
      if (status !== "succeeded") throw new Error(`${input.tool.name} status must be succeeded, failed, or cancelled.`);
      return store.finishRun(payload);
    }
    case "hub.diagnostics": {
      const store = getNativeStore(input);
      const redactionPolicy = stringField(toolInput, "redactionPolicy");
      if (redactionPolicy !== undefined && redactionPolicy !== "support_safe") {
        throw new Error(`${input.tool.name} redactionPolicy must be support_safe.`);
      }
      return store.createDiagnosticsBundle({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        runId: stringField(toolInput, "runId"),
        actorId: stringField(toolInput, "actorId"),
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        sessionId: stringField(toolInput, "sessionId") ?? input.sessionId,
        createdBy: input.actorId,
        redactionPolicy: redactionPolicy ?? "support_safe",
        limit: numberField(toolInput, "limit")
      });
    }
    case "hub.emit_war_room_event": {
      const store = getNativeStore(input);
      const projectId = requireProjectId(input);
      const actor = store.snapshot().actors.find((item) => item.workspaceId === input.workspaceId && item.id === input.actorId);
      const liveItem =
        stringField(toolInput, "liveItemKind") && stringField(toolInput, "liveItemStatus")
          ? {
              id: stringField(toolInput, "liveItemId"),
              kind: requiredEnumField(toolInput, "liveItemKind", input.tool.name, workflowLiveKinds) as WorkflowLiveKind,
              status: requiredEnumField(toolInput, "liveItemStatus", input.tool.name, workflowLiveStatuses) as WorkflowLiveStatus,
              title: stringField(toolInput, "title") ?? requireStringField(toolInput, "title", input.tool.name)
            }
          : undefined;
      return store.emitWarRoomEvent({
        workspaceId: input.workspaceId,
        projectId,
        actorId: input.actorId,
        sessionId: stringField(toolInput, "sessionId") ?? input.sessionId,
        eventType: requiredEnumField(toolInput, "eventType", input.tool.name, warRoomEventTypes) as WarRoomEventType,
        surface: actor?.surface ?? input.surface,
        title: requireStringField(toolInput, "title", input.tool.name),
        safePayload: optionalRecordField(toolInput, "safePayload"),
        risk: riskLevelField(toolInput, "risk"),
        sensitivity: stringField(toolInput, "sensitivity") as SensitivityLevel | undefined,
        approvalId: stringField(toolInput, "approvalId"),
        receiptId: stringField(toolInput, "receiptId"),
        handoffId: stringField(toolInput, "handoffId"),
        payloadRef: stringField(toolInput, "payloadRef"),
        idempotencyKey: stringField(toolInput, "idempotencyKey"),
        liveItem
      });
    }
    default:
      return undefined;
  }
}
