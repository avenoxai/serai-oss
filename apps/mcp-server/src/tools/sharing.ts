import { authenticateMcpRequest } from "../auth.js";
import { z } from "zod";
import {
  audienceSchema,
  authInputSchema,
  crewRoleSchema,
  governedInvocationInputSchema,
  invokeGovernedMcpTool,
  registerTool,
  sharePermissionSchema,
  shareableKindSchema
} from "../server-context.js";

function governedSharingIdentity(input: {
  workspaceId?: string;
  actorId?: string;
  hubToken?: string;
}): { workspaceId: string; actorId: string } {
  const auth = authenticateMcpRequest(input);
  const actorId = auth.actorId;
  if (!actorId) throw new Error("actorId is required for governed sharing mutations.");
  return { workspaceId: auth.workspaceId, actorId };
}

/** sharing domain tools — registerTool() calls extracted verbatim from the pre-split index.ts. */
export function registerSharingTools(): void {


registerTool(
  "hub_promote_resource",
  "Promote a resource to a broader audience (seat-private → seat-crew → project-shared → workspace-shared). Policy-gated; writes a receipt.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    resourceKind: shareableKindSchema,
    resourceId: z.string(),
    toAudience: audienceSchema,
    crewId: z.string().optional(),
    reason: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSharingIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.promote_resource", {
      projectId: input.projectId,
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      toAudience: input.toAudience,
      crewId: input.crewId,
      reason: input.reason
    });
  }
);


registerTool(
  "hub_approve_resource_promotion",
  "Approve a pending resource promotion (e.g. a non-admin's workspace-shared request) and apply the new audience.",
  {
    workspaceId: z.string().optional(),
    actorId: z.string().optional(),
    promotionId: z.string(),
    reason: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSharingIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.approve_resource_promotion", {
      promotionId: input.promotionId,
      reason: input.reason
    });
  }
);


registerTool(
  "hub_grant_resource_share",
  "Grant another workspace or seat time-boxed access to a resource. Cross-org TTL overlay (read/use/write 7d, raw-io 24h, max 30d).",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    resourceKind: shareableKindSchema,
    resourceId: z.string(),
    granteeWorkspaceId: z.string(),
    granteeOwnerId: z.string().optional(),
    permission: sharePermissionSchema.default("read"),
    ttlMinutes: z.number().finite().positive().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSharingIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.grant_resource_share", {
      projectId: input.projectId,
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      granteeWorkspaceId: input.granteeWorkspaceId,
      granteeOwnerId: input.granteeOwnerId,
      permission: input.permission,
      ttlMinutes: input.ttlMinutes
    });
  }
);


registerTool(
  "hub_revoke_resource_share",
  "Revoke a previously granted resource share and write a receipt.",
  {
    workspaceId: z.string().optional(),
    actorId: z.string().optional(),
    grantId: z.string(),
    reason: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSharingIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.revoke_resource_share", {
      grantId: input.grantId,
      reason: input.reason
    });
  }
);


registerTool(
  "hub_create_resource_crew",
  "Create a named crew (group of seats) so resources can be shared with the seat-crew audience.",
  {
    workspaceId: z.string().optional(),
    projectId: z.string().optional(),
    actorId: z.string().optional(),
    name: z.string(),
    slug: z.string().optional(),
    description: z.string().optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSharingIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.create_resource_crew", {
      projectId: input.projectId,
      name: input.name,
      slug: input.slug,
      description: input.description
    });
  }
);


registerTool(
  "hub_add_resource_crew_member",
  "Add a seat (human owner) to a resource crew so they can read its seat-crew resources.",
  {
    workspaceId: z.string().optional(),
    actorId: z.string().optional(),
    crewId: z.string(),
    ownerId: z.string(),
    memberId: z.string().optional(),
    role: crewRoleSchema.optional(),
    ...governedInvocationInputSchema,
    ...authInputSchema
  },
  async (input, handlerContext) => {
    const auth = governedSharingIdentity(input);
    return invokeGovernedMcpTool({ ...input, ...auth }, "hub.add_resource_crew_member", {
      crewId: input.crewId,
      ownerId: input.ownerId,
      memberId: input.memberId,
      role: input.role
    });
  }
);

}
