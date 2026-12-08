import { authenticateMcpRequest } from "../auth.js";
import { loadAgentHandoff, openAgentHandoffOnStore, type AgentSurface } from "@serai/core";
import { z } from "zod";
import {
  agentSurfaceSchema,
  authInputSchema,
  jsonResponse,
  registerTool,
} from "../server-context.js";

/** handoffs domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerHandoffsTools(): void {


registerTool(
  "hub_open_handoff",
  "Open a portable cross-agent handoff envelope with receipt, memory, file, approval, and blocker references.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    sourceActorId: z.string().optional(),
    sessionId: z.string().optional(),
    targetActorId: z.string().optional(),
    targetSurface: agentSurfaceSchema.optional(),
    task: z.string(),
    summary: z.string().optional(),
    receiptIds: z.array(z.string()).optional(),
    memoryIds: z.array(z.string()).optional(),
    fileRefs: z.array(z.string()).optional(),
    pendingApprovalIds: z.array(z.string()).optional(),
    skillIds: z.array(z.string()).optional(),
    blockers: z.array(z.string()).optional(),
    ttlMinutes: z.number().int().positive().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest({ workspaceId: input.workspaceId, actorId: input.sourceActorId, hubToken: input.hubToken });
    if (!auth.actorId) {
      throw new Error("hub_open_handoff requires sourceActorId or a hub token bound to an actor.");
    }
    const result = await openAgentHandoffOnStore(handlerContext.store, {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      sourceActorId: auth.actorId,
      sessionId: input.sessionId,
      targetActorId: input.targetActorId,
      targetSurface: input.targetSurface as AgentSurface | undefined,
      task: input.task,
      summary: input.summary,
      receiptIds: input.receiptIds,
      memoryIds: input.memoryIds,
      fileRefs: input.fileRefs,
      pendingApprovalIds: input.pendingApprovalIds,
      skillIds: input.skillIds,
      blockers: input.blockers,
      ttlMinutes: input.ttlMinutes
    });
    return jsonResponse(result);
  }
);


registerTool(
  "hub_load_handoff",
  "Load a portable handoff envelope for the current agent and mark it consumed by that actor.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    sessionId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    handoffId: z.string(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    if (!auth.actorId) throw new Error("hub_load_handoff requires an actor (pass actorId or a hub token bound to an actor).");
    const result = loadAgentHandoff({
      dataset: handlerContext.store.snapshot(),
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      actorId: auth.actorId,
      sessionId: input.sessionId,
      surface: input.surface as AgentSurface,
      handoffId: input.handoffId
    });
    result.receipt = handlerContext.store.appendReceipt(result.receipt);
    if (result.handoff && !result.blocked) handlerContext.store.markHandoffLoaded(result.handoff.id, auth.actorId);
    return jsonResponse(result);
  }
);

}
