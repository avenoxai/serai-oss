import { loadAgentHandoff, openAgentHandoffOnStore } from "../../handoff.js";
import type { ToolExecutionInput } from "../../tool-executors.js";
import { agentSurfaceField, numberField, requireStringField, stringArrayField, stringField } from "../field-parsers.js";
import { getNativeStore } from "../native-context.js";

export async function handleHandoffs(input: ToolExecutionInput, toolInput: Record<string, unknown>): Promise<unknown | undefined> {
  switch (input.tool.name) {
    case "hub.open_handoff": {
      const store = getNativeStore(input);
      const targetSurface = stringField(toolInput, "targetSurface")
        ? agentSurfaceField(toolInput, "targetSurface", input.surface)
        : undefined;
      const result = await openAgentHandoffOnStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        sourceActorId: input.actorId,
        sessionId: stringField(toolInput, "sessionId") ?? input.sessionId,
        targetActorId: stringField(toolInput, "targetActorId"),
        targetSurface,
        task: requireStringField(toolInput, "task", input.tool.name),
        summary: stringField(toolInput, "summary"),
        receiptIds: stringArrayField(toolInput, "receiptIds"),
        memoryIds: stringArrayField(toolInput, "memoryIds"),
        fileRefs: stringArrayField(toolInput, "fileRefs"),
        pendingApprovalIds: stringArrayField(toolInput, "pendingApprovalIds"),
        skillIds: stringArrayField(toolInput, "skillIds"),
        blockers: stringArrayField(toolInput, "blockers"),
        ttlMinutes: numberField(toolInput, "ttlMinutes")
      });
      return result;
    }
    case "hub.load_handoff": {
      const store = getNativeStore(input);
      const result = loadAgentHandoff({
        dataset: store.snapshot(),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        sessionId: stringField(toolInput, "sessionId") ?? input.sessionId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        handoffId: requireStringField(toolInput, "handoffId", input.tool.name)
      });
      result.receipt = store.appendReceipt(result.receipt);
      if (result.handoff && !result.blocked) store.markHandoffLoaded(result.handoff.id, input.actorId);
      return result;
    }
    default:
      return undefined;
  }
}
