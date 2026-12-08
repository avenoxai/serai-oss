import { authenticateMcpRequest } from "../auth.js";
import { listGoalProfilesForScope, listReadableGoalResourceLinksForScope } from "@serai/core";
import { z } from "zod";
import {
  authInputSchema,
  goalStatusSchema,
  governedInvocationInputSchema,
  invokeGovernedMcpTool,
  jsonResponse,
  registerTool,
  retrievalSourceWeightSchema,
} from "../server-context.js";

function governedGoalIdentity(input: {
  workspaceId?: string;
  actorId?: string;
  hubToken?: string;
}): { workspaceId: string; actorId: string } {
  const auth = authenticateMcpRequest(input);
  const actorId = auth.actorId;
  if (!actorId) throw new Error("actorId is required for governed goal mutations.");
  return { workspaceId: auth.workspaceId, actorId };
}

/** goals domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerGoalsTools(): void {


registerTool(
  "hub_list_goals",
  "List authored goal context lenses for a workspace/project.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    status: goalStatusSchema.optional(),
    limit: z.number().int().positive().max(100).optional().default(50),
    includeLinksForGoalId: z.string().optional(),
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = authenticateMcpRequest(input);
    const goals = listGoalProfilesForScope(handlerContext.store.snapshot(), auth.workspaceId, input.projectId)
      .filter((goal) => !input.status || goal.status === input.status)
      .slice(0, input.limit);
    const links = input.includeLinksForGoalId
      ? listReadableGoalResourceLinksForScope(handlerContext.store.snapshot(), {
        workspaceId: auth.workspaceId,
        projectId: input.projectId,
        actorId: auth.actorId,
        goalId: input.includeLinksForGoalId
      })
        .slice(0, input.limit)
      : undefined;
    return jsonResponse({ goals, links });
  }
);


registerTool(
  "hub_create_goal",
  "Create a governed, versioned goal profile used as a soft context lens.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    name: z.string(),
    description: z.string().optional(),
    anchors: z.array(z.string()).optional(),
    sourceWeightOverrides: retrievalSourceWeightSchema.optional(),
    toolBoosts: z.record(z.number()).optional(),
    skillBoosts: z.record(z.number()).optional(),
    status: goalStatusSchema.optional().default("active"),
    sourceReceiptIds: z.array(z.string()).optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedGoalIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.create_goal", {
      projectId: input.projectId,
      name: input.name,
      description: input.description,
      anchors: input.anchors,
      sourceWeightOverrides: input.sourceWeightOverrides,
      toolBoosts: input.toolBoosts,
      skillBoosts: input.skillBoosts,
      status: input.status,
      sourceReceiptIds: input.sourceReceiptIds,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_update_goal",
  "Update a governed goal profile without making it a permission boundary.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    goalId: z.string(),
    name: z.string().optional(),
    description: z.string().optional(),
    anchors: z.array(z.string()).optional(),
    mergeAnchors: z.boolean().optional().default(true),
    sourceWeightOverrides: retrievalSourceWeightSchema.optional(),
    toolBoosts: z.record(z.number()).optional(),
    skillBoosts: z.record(z.number()).optional(),
    status: goalStatusSchema.optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedGoalIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.update_goal", {
      projectId: input.projectId,
      goalId: input.goalId,
      name: input.name,
      description: input.description,
      anchors: input.anchors,
      mergeAnchors: input.mergeAnchors,
      sourceWeightOverrides: input.sourceWeightOverrides,
      toolBoosts: input.toolBoosts,
      skillBoosts: input.skillBoosts,
      status: input.status,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_link_resource_to_goal",
  "Attach an explicit resource boost to a goal. This never grants access to that resource.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    goalId: z.string(),
    resourceKind: z.string(),
    resourceId: z.string(),
    boost: z.number().positive().max(5).optional(),
    sourceReceiptIds: z.array(z.string()).optional(),
    metadata: z.record(z.unknown()).optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedGoalIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.link_resource_to_goal", {
      projectId: input.projectId,
      goalId: input.goalId,
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      boost: input.boost,
      sourceReceiptIds: input.sourceReceiptIds,
      metadata: input.metadata
    });
  }
);


registerTool(
  "hub_unlink_resource_from_goal",
  "Archive an explicit goal/resource boost link.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    goalId: z.string(),
    resourceKind: z.string(),
    resourceId: z.string(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedGoalIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.unlink_resource_from_goal", {
      projectId: input.projectId,
      goalId: input.goalId,
      resourceKind: input.resourceKind,
      resourceId: input.resourceId
    });
  }
);

}
