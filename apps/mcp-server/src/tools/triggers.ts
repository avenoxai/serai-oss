import { authenticateMcpRequest } from "../auth.js";
import { inboundEventOutcomeTrail, listInboundEvents, listTriggerRegistrations } from "@serai/core";
import { z } from "zod";
import {
  agentSurfaceSchema,
  authInputSchema,
  governedInvocationInputSchema,
  inboundEventStatusSchema,
  invokeGovernedMcpTool,
  jsonResponse,
  registerTool,
  triggerKindSchema,
  triggerManagedBySchema,
  triggerStatusSchema
} from "../server-context.js";

function governedTriggerIdentity(input: {
  workspaceId?: string;
  actorId?: string;
  hubToken?: string;
}): { workspaceId: string; actorId: string } {
  const auth = authenticateMcpRequest(input);
  const actorId = auth.actorId;
  if (!actorId) throw new Error("actorId is required for governed trigger mutations.");
  return { workspaceId: auth.workspaceId, actorId };
}

/** triggers domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerTriggersTools(): void {


registerTool(
  "hub_list_triggers",
  "List trigger registrations for a workspace/project, with provider, event, status, kind, and owner filters.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    sourceProvider: z.string().optional(),
    sourceEvent: z.string().optional(),
    status: triggerStatusSchema.optional(),
    managedBy: triggerManagedBySchema.optional(),
    kind: triggerKindSchema.optional(),
    limit: z.number().int().positive().max(200).optional(),
    actorId: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const triggers = listTriggerRegistrations(handlerContext.store.snapshot(), {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      sourceProvider: input.sourceProvider,
      sourceEvent: input.sourceEvent,
      status: input.status,
      managedBy: input.managedBy,
      kind: input.kind,
      limit: input.limit
    });
    return jsonResponse({ triggers });
  }
);


registerTool(
  "hub_register_trigger",
  "Register a code- or UI-managed trigger without vendoring app-specific runtime code.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    kind: triggerKindSchema.default("webhook"),
    managedBy: triggerManagedBySchema.default("code"),
    status: triggerStatusSchema.optional(),
    name: z.string(),
    displayName: z.string().optional(),
    description: z.string().optional(),
    sourceProvider: z.string(),
    sourceEvent: z.string(),
    codePath: z.string().optional(),
    codeSymbol: z.string().optional(),
    codeVersion: z.string().optional(),
    targetToolName: z.string().optional(),
    safeConfig: z.record(z.unknown()).optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedTriggerIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.register_trigger", {
      projectId: input.projectId,
      surface: input.surface,
      kind: input.kind,
      managedBy: input.managedBy,
      status: input.status,
      name: input.name,
      displayName: input.displayName,
      description: input.description,
      sourceProvider: input.sourceProvider,
      sourceEvent: input.sourceEvent,
      codePath: input.codePath,
      codeSymbol: input.codeSymbol,
      codeVersion: input.codeVersion,
      targetToolName: input.targetToolName,
      safeConfig: input.safeConfig,
      metadata: { source: "serai-mcp", ...input.metadata }
    });
  }
);


registerTool(
  "hub_list_inbound_events",
  "List persisted inbound events captured before dispatch so agents can inspect replays, orphans, and delivery state.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    triggerId: z.string().optional(),
    sourceProvider: z.string().optional(),
    sourceEvent: z.string().optional(),
    status: inboundEventStatusSchema.optional(),
    orphaned: z.boolean().optional(),
    limit: z.number().int().positive().max(500).optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const inboundEvents = listInboundEvents(handlerContext.store.snapshot(), {
      workspaceId: auth.workspaceId,
      projectId: input.projectId,
      triggerId: input.triggerId,
      sourceProvider: input.sourceProvider,
      sourceEvent: input.sourceEvent,
      status: input.status,
      orphaned: input.orphaned,
      limit: input.limit
    });
    return jsonResponse({ inboundEvents, outcomeTrail: inboundEventOutcomeTrail(handlerContext.store.snapshot(), inboundEvents, { actorId: auth.actorId }) });
  }
);


registerTool(
  "hub_record_inbound_event",
  "Record a replay-safe inbound event from Hermes, OpenClaw, a webhook, or a connector before dispatch.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    triggerId: z.string().optional(),
    sourceProvider: z.string(),
    sourceEvent: z.string(),
    externalEventId: z.string().optional(),
    payload: z.unknown().optional(),
    payloadRef: z.string().optional(),
    safePayload: z.record(z.unknown()).optional(),
    status: inboundEventStatusSchema.optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedTriggerIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.record_inbound_event", {
      projectId: input.projectId,
      surface: input.surface,
      triggerId: input.triggerId,
      sourceProvider: input.sourceProvider,
      sourceEvent: input.sourceEvent,
      externalEventId: input.externalEventId,
      idempotencyKey: input.idempotencyKey,
      payload: input.payload,
      payloadRef: input.payloadRef,
      safePayload: input.safePayload,
      status: input.status,
      metadata: { source: "serai-mcp", ...input.metadata }
    });
  }
);


registerTool(
  "hub_record_inbound_event_and_dispatch",
  "Record an inbound event AND materialize its trigger's declared target as a claimable waiting_agent task (P4.R1). The hub LINKS and STORES — it never executes the target tool/workflow; the connected agent pulls the task (hub_list_workflow_tasks) and acts. Replays recover the original work; drift and unavailable evidence stay explicitly unresolved. Dispatch and task success are separate outcomes.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    surface: agentSurfaceSchema.default("mcp"),
    triggerId: z.string().optional(),
    sourceProvider: z.string(),
    sourceEvent: z.string(),
    externalEventId: z.string().optional(),
    payload: z.unknown().optional(),
    payloadRef: z.string().optional(),
    safePayload: z.record(z.unknown()).optional(),
    status: inboundEventStatusSchema.optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedTriggerIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.record_inbound_event_and_dispatch", {
      projectId: input.projectId,
      surface: input.surface,
      triggerId: input.triggerId,
      sourceProvider: input.sourceProvider,
      sourceEvent: input.sourceEvent,
      externalEventId: input.externalEventId,
      idempotencyKey: input.idempotencyKey,
      payload: input.payload,
      payloadRef: input.payloadRef,
      safePayload: input.safePayload,
      status: input.status,
      metadata: { source: "serai-mcp", ...input.metadata }
    });
  }
);

}
